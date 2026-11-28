import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  startMission,
  createMissionDir,
  addRoleToMission,
} from '../src/core/mission.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

/**
 * B1 自举（review-decisions #2/N2，决策 D2；design §6/§10）：
 * - 编译二进制模式：console/daemon 用 process.execPath 自举，dirname(execPath) 前置到子进程 PATH，
 *   即使 PATH 中没有 crew 也能让成员运行 `crew`。
 * - 源码模式（bun src/cli/main.ts）：仍要求 crew 在 PATH；mission start fail-fast，
 *   且失败发生在创建半成品 mission 之前。
 *
 * 测试通过 bootstrapInput 注入模拟编译/源码模式与 PATH，避免依赖宿主环境。
 */
describe('B1 crew 自举 (review-decisions #2/N2, D2; design §6/§10)', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', 'bootstrap-test');
  const crewHome = path.join(testRoot, '.crew');
  let fakeRex: FakeRexAdapter;

  beforeEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
    fs.mkdirSync(crewHome, { recursive: true });
    fakeRex = new FakeRexAdapter();
  });

  afterEach(() => {
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {}
  });

  function makeFakeCrewBin(): string {
    const binDir = path.join(testRoot, 'fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const crewPath = path.join(binDir, 'crew');
    fs.writeFileSync(crewPath, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(crewPath, 0o755);
    return binDir;
  }

  test('编译模式：console/daemon 用 execPath 自举，dirname(execPath) 前置到 console/daemon/成员 PATH（PATH 中无 crew 也可）', async () => {
    const execPath = '/opt/crew-dist/crew';
    const res = await startMission(
      {
        title: 'Compiled Bootstrap',
        crewName: 'pair',
        goal: 'Verify compiled self-bootstrap',
        cwd: testRoot,
        crewHome,
        bootstrapInput: {
          compiled: true,
          execPath,
          //  deliberately 不含 crew 的 PATH
          pathEnv: '/usr/bin:/bin',
        },
      },
      fakeRex
    );

    // console：rex new -- <execPath> tui <id>
    const newSessionCall = fakeRex.calls.find((c) => c.method === 'newSession');
    expect(newSessionCall).toBeDefined();
    expect(newSessionCall?.args.command).toEqual([execPath, 'tui', res.context.id]);
    expect(newSessionCall?.args.env.PATH).toBe(`/opt/crew-dist:/usr/bin:/bin`);

    // daemon：rex run --label crewd -- <execPath> daemon <id>
    const crewdCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'crewd'
    );
    expect(crewdCall).toBeDefined();
    expect(crewdCall?.args.command).toEqual([execPath, 'daemon', res.context.id]);
    expect(crewdCall?.args.env.PATH).toBe(`/opt/crew-dist:/usr/bin:/bin`);

    // 成员：命令仍是 runtime 本身，PATH 前置 dirname(execPath)
    for (const handle of ['planner', 'executor']) {
      const memberCall = fakeRex.calls.find(
        (c) => c.method === 'runBlock' && c.args.label === handle
      );
      expect(memberCall).toBeDefined();
      expect(memberCall?.args.env.PATH).toBe(`/opt/crew-dist:/usr/bin:/bin`);
      expect(memberCall?.args.env.PATH?.split(':')[0]).toBe('/opt/crew-dist');
      expect(memberCall?.args.env.CREW_HANDLE).toBe(handle);
    }
    const plannerCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'planner'
    );
    expect(plannerCall?.args.command[0]).toBe('pi');
  });

  test('编译模式：PATH 为空时成员 PATH 仅剩 dirname(execPath)', async () => {
    await startMission(
      {
        title: 'Compiled Empty PATH',
        crewName: 'pair',
        goal: 'Verify compiled bootstrap with empty PATH',
        cwd: testRoot,
        crewHome,
        bootstrapInput: {
          compiled: true,
          execPath: '/opt/crew-dist/crew',
          pathEnv: '',
        },
      },
      fakeRex
    );

    const plannerCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'planner'
    );
    expect(plannerCall?.args.env.PATH).toBe('/opt/crew-dist');
  });

  test('源码模式：PATH 无 crew 时 fail-fast，且不创建 mission 目录、不触碰 Rex', async () => {
    await expect(
      startMission(
        {
          title: 'Source Fail Fast',
          crewName: 'pair',
          goal: 'Verify fail-fast before mission creation',
          cwd: testRoot,
          crewHome,
          bootstrapInput: {
            compiled: false,
            pathEnv: '/nonexistent-crewless-bin',
          },
        },
        fakeRex
      )
    ).rejects.toMatchObject({ exitCode: 1 });

    // 不创建半成品 mission 目录
    const missionsDir = path.join(crewHome, 'missions');
    const created = fs.existsSync(missionsDir)
      ? fs.readdirSync(missionsDir).filter((e) => !e.startsWith('.'))
      : [];
    expect(created).toEqual([]);

    // 未向 Rex 发起任何调用
    expect(fakeRex.calls).toEqual([]);
  });

  test('源码模式：crew 在 PATH 时 console/daemon 用 crew 命令，成员 PATH 原样继承（不前置）', async () => {
    const binDir = makeFakeCrewBin();
    const pathEnv = `${binDir}:/usr/bin`;
    const res = await startMission(
      {
        title: 'Source Mode OK',
        crewName: 'pair',
        goal: 'Verify source mode uses crew from PATH',
        cwd: testRoot,
        crewHome,
        bootstrapInput: {
          compiled: false,
          pathEnv,
        },
      },
      fakeRex
    );

    const newSessionCall = fakeRex.calls.find((c) => c.method === 'newSession');
    expect(newSessionCall?.args.command).toEqual(['crew', 'tui', res.context.id]);
    const crewdCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'crewd'
    );
    expect(crewdCall?.args.command).toEqual(['crew', 'daemon', res.context.id]);

    // crew 已在 PATH 中，无需前置：成员 PATH 原样继承
    const plannerCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'planner'
    );
    expect(plannerCall?.args.env.PATH).toBe(pathEnv);
  });

  test('add-role：编译模式新成员 PATH 同样前置 dirname(execPath)', async () => {
    const bootstrapInput = {
      compiled: true,
      execPath: '/opt/crew-dist/crew',
      pathEnv: '/usr/bin:/bin',
    };
    await fakeRex.newSession('crew-20261128-bootstrap-add', {
      window: 'console',
      command: ['bash'],
    });
    const ctx = createMissionDir({
      id: '20261128-bootstrap-add',
      title: 'Add Role Bootstrap',
      crewName: 'pair',
      goal: 'Verify add-role member PATH',
      crewHome,
      cwd: testRoot,
    });
    fakeRex.calls.length = 0;

    await addRoleToMission(
      {
        missionId: ctx.id,
        role: 'planner',
        handle: 'second_planner',
        callerHandle: 'human',
        crewHome,
        cwd: testRoot,
        bootstrapInput,
      },
      fakeRex
    );

    const memberCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'second_planner'
    );
    expect(memberCall).toBeDefined();
    expect(memberCall?.args.env.PATH).toBe('/opt/crew-dist:/usr/bin:/bin');
  });

  test('add-role：源码模式 PATH 无 crew 时 fail-fast，且不写 brief、不起 block', async () => {
    await fakeRex.newSession('crew-20261128-bootstrap-addff', {
      window: 'console',
      command: ['bash'],
    });
    const ctx = createMissionDir({
      id: '20261128-bootstrap-addff',
      title: 'Add Role Fail Fast',
      crewName: 'pair',
      goal: 'Verify add-role fail-fast',
      crewHome,
      cwd: testRoot,
    });
    fakeRex.calls.length = 0;

    await expect(
      addRoleToMission(
        {
          missionId: ctx.id,
          role: 'planner',
          handle: 'second_planner',
          callerHandle: 'human',
          crewHome,
          cwd: testRoot,
          bootstrapInput: {
            compiled: false,
            pathEnv: '/nonexistent-crewless-bin',
          },
        },
        fakeRex
      )
    ).rejects.toMatchObject({ exitCode: 1 });

    expect(fakeRex.calls).toEqual([]);
    expect(fs.existsSync(path.join(ctx.membersDir, 'second_planner'))).toBe(false);
  });
});
