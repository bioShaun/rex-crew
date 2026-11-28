import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as missionCore from '../src/core/mission.js';
import { startMission } from '../src/core/mission.js';
import { loadConfig, validateCrew } from '../src/core/config.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

const PROJECT_ROOT = path.resolve(import.meta.dir, '..');
const TEST_ROOT = path.join(PROJECT_ROOT, '.tmp-test', 'b6-config-persistence');

function mkdirp(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function writeFile(filePath: string, content: string): void {
  mkdirp(path.dirname(filePath));
  fs.writeFileSync(filePath, content);
}

function listMissionIds(crewHome: string): string[] {
  const missionsDir = path.join(crewHome, 'missions');
  if (!fs.existsSync(missionsDir)) return [];
  return fs.readdirSync(missionsDir).filter((entry) => !entry.startsWith('.')).sort();
}

function makeIsolatedConfigDirs(prefix: string): { cwd: string; homeConfigDir: string } {
  const cwd = path.join(TEST_ROOT, `${prefix}-cwd`);
  const homeConfigDir = path.join(TEST_ROOT, `${prefix}-home-config`);
  mkdirp(cwd);
  mkdirp(homeConfigDir);
  return { cwd, homeConfigDir };
}

describe('B6 配置与持久化（review-decisions #16-#19, D11）', () => {
  beforeEach(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    mkdirp(TEST_ROOT);
  });

  afterEach(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  test('writeJsonAtomic 写入失败时保留目标文件原字节且不残留临时文件', () => {
    const writeJsonAtomic = (missionCore as any).writeJsonAtomic;
    expect(typeof writeJsonAtomic).toBe('function');

    // Linux NAME_MAX 通常为 255 字节：目标名刚好可创建，但任何 .tmp 后缀都会超限，
    // 因而无需 mock fs 即可确定性地模拟“写临时文件失败”。本项目声明仅支持 Linux。
    const dir = path.join(TEST_ROOT, 'atomic-write');
    mkdirp(dir);
    const fileName = `${'x'.repeat(250)}.json`;
    expect(Buffer.byteLength(fileName, 'utf8')).toBe(255);
    const target = path.join(dir, fileName);
    const originalBytes = '{"ok":true,"original":"must-survive"}';
    fs.writeFileSync(target, originalBytes);

    expect(() => writeJsonAtomic(target, { ok: false })).toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe(originalBytes);
    expect(fs.readdirSync(dir).filter((entry) => entry.includes('.tmp'))).toEqual([]);
  });

  test('startMission 更新 mission.json 时使用原子替换：硬链接视角保留启动前版本', async () => {
    const crewHome = path.join(TEST_ROOT, '.crew-atomic-start');
    const missionId = 'b6-atomic-update';
    const missionDir = path.join(crewHome, 'missions', missionId);
    const missionJsonBeforeLink = path.join(TEST_ROOT, 'mission-json-before-hardlink.json');
    const fakeRex = new FakeRexAdapter();
    const originalRunBlock = fakeRex.runBlock.bind(fakeRex);
    let linked = false;

    fakeRex.runBlock = async (session: string, options: any) => {
      const missionJsonPath = path.join(missionDir, 'mission.json');
      if (!linked && fs.existsSync(missionJsonPath)) {
        // hard link 与原文件共享 inode；若后续直接覆盖写，链接内容也会变。
        // 原子 rename 替换则会让链接保留启动前版本。
        fs.linkSync(missionJsonPath, missionJsonBeforeLink);
        linked = true;
      }
      return originalRunBlock(session, options);
    };

    const res = await startMission(
      {
        id: missionId,
        title: 'Atomic Mission JSON',
        crewName: 'pair',
        goal: 'Verify atomic mission.json replacement',
        cwd: TEST_ROOT,
        crewHome,
      },
      fakeRex
    );

    expect(linked).toBe(true);
    const before = JSON.parse(fs.readFileSync(missionJsonBeforeLink, 'utf8'));
    const current = JSON.parse(fs.readFileSync(res.context.missionJsonPath, 'utf8'));
    expect(before.rex_session_id).toBe('');
    expect(current.rex_session_id).toBe(res.sessionId);
    expect(fs.readdirSync(res.context.missionDir).filter((entry) => entry.includes('.tmp'))).toEqual([]);
  });

  test('mission start 在成员 block 启动失败后删除本次新建的 mission 目录，missions/ 下无残留', async () => {
    const crewHome = path.join(TEST_ROOT, '.crew-start-failure');
    const missionId = 'b6-start-failure-cleanup';
    const fakeRex = new FakeRexAdapter();
    const originalRunBlock = fakeRex.runBlock.bind(fakeRex);
    fakeRex.runBlock = async (session: string, options: any) => {
      if (options.label === 'executor') {
        throw new Error('simulated executor start failure');
      }
      return originalRunBlock(session, options);
    };

    await expect(
      startMission(
        {
          id: missionId,
          title: 'Cleanup On Start Failure',
          crewName: 'pair',
          goal: 'Verify startup failure cleanup',
          cwd: TEST_ROOT,
          crewHome,
        },
        fakeRex
      )
    ).rejects.toThrow('simulated executor start failure');

    expect((await fakeRex.listSessions()).length).toBe(0);
    expect(listMissionIds(crewHome)).toEqual([]);
    expect(fs.existsSync(path.join(crewHome, 'missions', missionId))).toBe(false);
  });

  test('mission start 失败清理不得误删用户已有目录：显式 id 冲突时原目录与内容保留', async () => {
    const crewHome = path.join(TEST_ROOT, '.crew-existing-dir');
    const missionId = 'b6-existing-user-dir';
    const existingDir = path.join(crewHome, 'missions', missionId);
    mkdirp(existingDir);
    fs.writeFileSync(path.join(existingDir, 'user-file.txt'), 'do not delete');
    const fakeRex = new FakeRexAdapter();

    await expect(
      startMission(
        {
          id: missionId,
          title: 'Existing Directory Must Survive',
          crewName: 'pair',
          goal: 'Verify cleanup ownership',
          cwd: TEST_ROOT,
          crewHome,
        },
        fakeRex
      )
    ).rejects.toThrow(/already exists/);

    expect(fs.readFileSync(path.join(existingDir, 'user-file.txt'), 'utf8')).toBe('do not delete');
    expect(fakeRex.calls).toEqual([]);
  });

  test('源码模式 loadConfig 在模拟无可用 defaults 目录时仍加载嵌入的内置 pair', () => {
    const { cwd, homeConfigDir } = makeIsolatedConfigDirs('embedded-source');
    const emptyDefaultsDir = path.join(TEST_ROOT, 'empty-defaults');
    mkdirp(emptyDefaultsDir);

    const bundle = loadConfig({ cwd, homeConfigDir, defaultsDir: emptyDefaultsDir });
    expect(bundle.crews.has('pair')).toBe(true);
    expect(bundle.roles.get('planner')?.promptContent).toContain('你是这个 crew 的 Planner');
    expect(bundle.roles.get('executor')?.promptContent).toContain('你是这个 crew 的 Executor');
    expect(bundle.roles.get('executor')?.args).toEqual([
      '--permission-mode',
      'dangerous',
      '--model',
      'swe-2',
      '--respect-workspace-trust',
      'false',
    ]);
    expect(bundle.crews.get('pair')?.conventionsContent).toContain('Planner 与 Executor');
  });

  test('bun build --compile 单二进制在无 defaults 目录环境下使用编译时嵌入的 defaults 内容', () => {
    const copyRoot = path.join(TEST_ROOT, 'embedded-compile-copy');
    mkdirp(copyRoot);
    for (const entry of ['src', 'scripts', 'defaults']) {
      fs.cpSync(path.join(PROJECT_ROOT, entry), path.join(copyRoot, entry), { recursive: true });
    }
    for (const entry of ['package.json', 'tsconfig.json', 'bunfig.toml']) {
      fs.copyFileSync(path.join(PROJECT_ROOT, entry), path.join(copyRoot, entry));
    }
    fs.symlinkSync(path.join(PROJECT_ROOT, 'node_modules'), path.join(copyRoot, 'node_modules'));

    const sentinel = '--b6-embedded-defaults-sentinel';
    const executorTomlPath = path.join(copyRoot, 'defaults', 'roles', 'executor.toml');
    const originalToml = fs.readFileSync(executorTomlPath, 'utf8');
    const updatedToml = originalToml.replace(
      '"--respect-workspace-trust", "false"]',
      `"--respect-workspace-trust", "false", "${sentinel}"]`
    );
    expect(updatedToml).not.toBe(originalToml);
    fs.writeFileSync(executorTomlPath, updatedToml);

    const buildTmp = path.join(TEST_ROOT, 'build-tmp');
    mkdirp(buildTmp);
    const build = spawnSync(process.execPath, ['run', 'scripts/build.ts'], {
      cwd: copyRoot,
      env: { ...process.env, TMPDIR: buildTmp },
      encoding: 'utf8',
    });
    expect(build.status).toBe(0);

    // 编译完成后移除整个 defaults 目录：若二进制仍输出 sentinel，证明内容已在编译时嵌入。
    fs.renameSync(path.join(copyRoot, 'defaults'), path.join(copyRoot, 'defaults.removed'));

    const runCwd = path.join(TEST_ROOT, 'compiled-run-cwd');
    const runHome = path.join(TEST_ROOT, 'compiled-run-home');
    mkdirp(runCwd);
    mkdirp(runHome);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: runHome,
      PATH: '/usr/bin:/bin',
      TMPDIR: buildTmp,
    };
    delete env.CREW_HOME;
    delete env.CREW_MISSION;
    delete env.CREW_HANDLE;

    const result = spawnSync(path.join(copyRoot, 'dist', 'crew'), ['role', 'show', 'executor'], {
      cwd: runCwd,
      env,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(sentinel);
    expect(result.stderr).toBe('');
  }, 20000);

  test('validateCrew 对被引用 role 的缺失 prompt 文件 fail-fast', () => {
    const { cwd, homeConfigDir } = makeIsolatedConfigDirs('missing-prompt');
    writeFile(
      path.join(homeConfigDir, 'roles', 'solo.toml'),
      'name = "Solo"\nhandle = "solo"\nruntime = "pi"\nprompt = "missing-prompt.md"\n'
    );
    writeFile(
      path.join(homeConfigDir, 'crews', 'solo.toml'),
      'name = "solo"\ndescription = "missing prompt test"\nconventions = "solo.md"\n\n[[slot]]\nrole = "solo"\n'
    );
    writeFile(path.join(homeConfigDir, 'crews', 'solo.md'), 'conventions exist');

    const bundle = loadConfig({ cwd, homeConfigDir });
    expect(() => validateCrew('solo', bundle)).toThrow(/missing prompt|prompt file .*not found|prompt.*missing/i);
  });

  test('validateCrew 对被引用 crew 的缺失 conventions 文件 fail-fast', () => {
    const { cwd, homeConfigDir } = makeIsolatedConfigDirs('missing-conventions');
    writeFile(
      path.join(homeConfigDir, 'roles', 'solo.toml'),
      'name = "Solo"\nhandle = "solo"\nruntime = "pi"\nprompt = "solo.md"\n'
    );
    writeFile(path.join(homeConfigDir, 'roles', 'solo.md'), 'prompt exists');
    writeFile(
      path.join(homeConfigDir, 'crews', 'solo.toml'),
      'name = "solo"\ndescription = "missing conventions test"\nconventions = "missing-conventions.md"\n\n[[slot]]\nrole = "solo"\n'
    );

    const bundle = loadConfig({ cwd, homeConfigDir });
    expect(() => validateCrew('solo', bundle)).toThrow(/missing conventions|conventions file .*not found|conventions.*missing/i);
  });

  test('未被引用的缺失 prompt 配置只 warning，不阻断合法 pair 校验', () => {
    const { cwd, homeConfigDir } = makeIsolatedConfigDirs('unreferenced-broken');
    writeFile(
      path.join(homeConfigDir, 'roles', 'broken_unused.toml'),
      'name = "Broken Unused"\nhandle = "broken_unused"\nruntime = "pi"\nprompt = "missing-unused-prompt.md"\n'
    );

    const warnings: string[] = [];
    const originalError = console.error;
    console.error = (...args: any[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const bundle = loadConfig({ cwd, homeConfigDir });
      expect(() => validateCrew('pair', bundle)).not.toThrow();
    } finally {
      console.error = originalError;
    }

    expect(warnings.join('\n')).toMatch(/missing.*prompt|prompt.*missing|not found/i);
  });

  test('design §4.2/§4.3 与 defaults 一致：executor 默认保留 --respect-workspace-trust false', () => {
    const design = fs.readFileSync(path.join(PROJECT_ROOT, 'docs', 'design.md'), 'utf8');
    expect(design).toContain(
      'args = ["--permission-mode", "dangerous", "--model", "swe-2", "--respect-workspace-trust", "false"]'
    );
    expect(design).toContain(
      'executor `devin --permission-mode dangerous --model swe-2 --respect-workspace-trust false`'
    );
  });
});
