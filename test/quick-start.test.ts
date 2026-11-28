import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../src/cli/cli-impl.js';
import { startMission } from '../src/core/mission.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

describe('Quick start root command', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', 'quick-start-test');
  const crewHome = path.join(testRoot, '.crew');
  let fakeRex: FakeRexAdapter;
  let originalCrewHome: string | undefined;
  let stdoutLogs: string[];
  let stderrLogs: string[];
  let originalLog: typeof console.log;
  let originalError: typeof console.error;

  beforeEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
    fs.mkdirSync(testRoot, { recursive: true });
    fakeRex = new FakeRexAdapter();
    originalCrewHome = process.env.CREW_HOME;
    process.env.CREW_HOME = crewHome;

    stdoutLogs = [];
    stderrLogs = [];
    originalLog = console.log;
    originalError = console.error;
    console.log = (...args: any[]) => {
      stdoutLogs.push(args.map(String).join(' '));
    };
    console.error = (...args: any[]) => {
      stderrLogs.push(args.map(String).join(' '));
    };
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
    if (originalCrewHome === undefined) {
      delete process.env.CREW_HOME;
    } else {
      process.env.CREW_HOME = originalCrewHome;
    }
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  function missionIds(): string[] {
    const missionsDir = path.join(crewHome, 'missions');
    if (!fs.existsSync(missionsDir)) return [];
    return fs.readdirSync(missionsDir).sort();
  }

  test('bare crew starts a default pair mission in the current workspace', async () => {
    const code = await main([], fakeRex);

    expect(code).toBe(0);
    expect(stderrLogs).toEqual([]);
    expect(stdoutLogs.join('\n')).toContain('Mission started:');

    const ids = missionIds();
    expect(ids).toHaveLength(1);

    const missionDir = path.join(crewHome, 'missions', ids[0]);
    const missionJson = JSON.parse(fs.readFileSync(path.join(missionDir, 'mission.json'), 'utf-8'));
    expect(missionJson.crew.name).toBe('pair');
    expect(typeof missionJson.title).toBe('string');
    expect(missionJson.title.length).toBeGreaterThan(0);

    const goal = fs.readFileSync(path.join(missionDir, 'goal.md'), 'utf-8');
    expect(goal).toContain('第一条任务消息');
    expect(goal).toContain('不要自行扩展任务');

    expect(fakeRex.calls.some((c) => c.method === 'newSession')).toBe(true);
    expect(fakeRex.calls.some((c) => c.method === 'runBlock' && c.args.label === 'crewd')).toBe(true);
    expect(fakeRex.calls.some((c) => c.method === 'runBlock' && c.args.label === 'planner')).toBe(true);
    expect(fakeRex.calls.some((c) => c.method === 'runBlock' && c.args.label === 'executor')).toBe(true);
    expect(fakeRex.calls.some((c) => c.method === 'focus')).toBe(true);
  });

  test('bare crew focuses the latest active mission instead of starting a duplicate', async () => {
    const started = await startMission(
      {
        title: 'Existing Mission',
        crewName: 'pair',
        goal: 'Existing goal',
        // B2：裸 crew 只复用“当前工作区”的 mission；这里 CREW_HOME 被测试显式共享，
        // 因此 mission cwd 必须与 bare crew 的 process.cwd() 一致。
        cwd: process.cwd(),
        crewHome,
      },
      fakeRex
    );
    expect((await fakeRex.listSessions()).length).toBe(1);

    fakeRex.calls = [];
    const code = await main([], fakeRex);

    expect(code).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Mission already running:');
    expect(stdoutLogs.join('\n')).toContain(started.context.id);
    expect(fakeRex.calls.some((c) => c.method === 'newSession')).toBe(false);
    expect(fakeRex.calls.some((c) => c.method === 'focus')).toBe(true);
    expect(missionIds()).toHaveLength(1);
  });

  test('crew --new starts another distinct mission instead of overwriting the same-minute default id', async () => {
    const firstCode = await main([], fakeRex);
    const secondCode = await main(['--new'], fakeRex);

    expect(firstCode).toBe(0);
    expect(secondCode).toBe(0);
    expect((await fakeRex.listSessions()).length).toBe(2);
    expect(missionIds()).toHaveLength(2);
  });

  test('crew --goal creates a new mission even when another mission is active', async () => {
    await startMission(
      {
        title: 'Existing Mission',
        crewName: 'pair',
        goal: 'Existing goal',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    const code = await main(['--goal', '新的任务'], fakeRex);

    expect(code).toBe(0);
    expect((await fakeRex.listSessions()).length).toBe(2);
    expect(missionIds()).toHaveLength(2);
  });

  test('crew --goal-file reads the goal from a file', async () => {
    const goalPath = path.join(testRoot, 'goal.md');
    fs.writeFileSync(goalPath, '来自文件的目标\n第二行');

    const code = await main(['--goal-file', goalPath], fakeRex);

    expect(code).toBe(0);
    const ids = missionIds();
    expect(ids).toHaveLength(1);
    const missionDir = path.join(crewHome, 'missions', ids[0]);
    expect(fs.readFileSync(path.join(missionDir, 'goal.md'), 'utf-8')).toBe('来自文件的目标\n第二行');
  });

  test('crew --goal/--title/--new starts a customized new mission', async () => {
    const code = await main(
      ['--goal', '修复登录态过期问题', '--title', '登录修复', '--new'],
      fakeRex
    );

    expect(code).toBe(0);
    const ids = missionIds();
    expect(ids).toHaveLength(1);

    const missionDir = path.join(crewHome, 'missions', ids[0]);
    const missionJson = JSON.parse(fs.readFileSync(path.join(missionDir, 'mission.json'), 'utf-8'));
    expect(missionJson.title).toBe('登录修复');
    expect(fs.readFileSync(path.join(missionDir, 'goal.md'), 'utf-8')).toBe('修复登录态过期问题');
  });
});
