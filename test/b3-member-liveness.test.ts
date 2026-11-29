import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FakeClock } from '../src/daemon/clock.js';
import { MissionDaemon } from '../src/daemon/daemon.js';
import { determineReadiness } from '../src/daemon/readiness.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import {
  addRoleToMission,
  removeRoleFromMission,
  startMission,
  writeJsonAtomic,
  type StartMissionResult,
} from '../src/core/mission.js';
import { main } from '../src/cli/cli-impl.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

interface PairHarness {
  missionRes: StartMissionResult;
  eventsPath: string;
  rosterPath: string;
  planner: any;
  executor: any;
}

async function createPairHarness(
  fakeRex: FakeRexAdapter,
  testRoot: string,
  crewHome: string,
  title: string
): Promise<PairHarness> {
  const missionRes = await startMission(
    {
      title,
      crewName: 'pair',
      goal: `B3 harness: ${title}`,
      cwd: testRoot,
      crewHome,
    },
    fakeRex
  );

  const eventsPath = missionRes.context.eventsPath;
  const rosterPath = missionRes.context.rosterPath;
  const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
  const planner = roster.members.find((m: any) => m.handle === 'planner');
  const executor = roster.members.find((m: any) => m.handle === 'executor');

  // 这些测试关注存活/聚合，不让初始 brief notice 投递干扰 sendText 计数。
  for (const handle of ['planner', 'executor']) {
    appendEvent(eventsPath, {
      type: 'delivery',
      handle,
      state: 'confirmed',
    });
  }

  return { missionRes, eventsPath, rosterPath, planner, executor };
}

function latestMissionState(eventsPath: string): string | undefined {
  const states = readEvents(eventsPath).filter((e) => e.type === 'mission_state');
  return states[states.length - 1]?.state;
}

function installProcessLastExit(
  fakeRex: FakeRexAdapter,
  blockId: string,
  lastExit: Record<string, unknown>
): void {
  const originalCallBlock = fakeRex.callBlock.bind(fakeRex);
  fakeRex.callBlock = async (session: string, id: string, method: string, params?: any) => {
    if (method === 'process' && id === blockId) {
      return { last_exit: lastExit, home: '/home/b3-test' };
    }
    return originalCallBlock(session, id, method, params);
  };
}

function emitChildExited(fakeRex: FakeRexAdapter, blockId: string, exitCode = 0): void {
  fakeRex.emitEvent({
    payload: {
      event: {
        type: 'block_event',
        payload: {
          name: 'child_exited',
          block_id: blockId,
          payload: { exit_code: exitCode },
        },
      },
    },
  });
}

function emitProgramStatusRemoved(fakeRex: FakeRexAdapter, blockId: string, reason = 'report'): void {
  fakeRex.removeBlockProgramStatus(blockId, reason);
}

async function withCliCapture(
  env: Record<string, string>,
  fn: (cap: { out: string[]; err: string[]; reset: () => void }) => Promise<void>
): Promise<void> {
  const origEnv = { ...process.env };
  const origLog = console.log;
  const origError = console.error;
  const cap = {
    out: [] as string[],
    err: [] as string[],
    reset() {
      this.out.length = 0;
      this.err.length = 0;
    },
  };
  Object.assign(process.env, env);
  console.log = (...args) => cap.out.push(args.join(' '));
  console.error = (...args) => cap.err.push(args.join(' '));
  try {
    await fn(cap);
  } finally {
    console.log = origLog;
    console.error = origError;
    process.env = origEnv;
  }
}

async function expectRemoveRejects(
  promise: Promise<unknown>,
  exitCode: number
): Promise<Error> {
  try {
    await promise;
  } catch (err: any) {
    expect(err?.exitCode).toBe(exitCode);
    return err as Error;
  }
  throw new Error(`expected remove-role to reject with exitCode ${exitCode}`);
}

describe('B3 成员存活与 mission 状态（D1/D3/D18，design §7/§8/§13 F11-F17）', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', `b3-member-liveness-${Date.now()}`);
  const crewHome = path.join(testRoot, '.crew');

  beforeEach(() => {
    fs.mkdirSync(crewHome, { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {}
  });

  test('D18 remove-role 顺序：member_left 与 roster 缓存在 killBlock 前完成，且不写 removing', async () => {
    const fakeRex = new FakeRexAdapter();
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'D18 remove order');
    const { missionRes, eventsPath, rosterPath, executor } = harness;

    const originalKillBlock = fakeRex.killBlock.bind(fakeRex);
    let observedLeftEvent = false;
    let observedRosterLeft = false;
    let observedRemoving: unknown = 'not-observed';
    fakeRex.killBlock = async (session: string, id: string) => {
      if (id === executor.block_id) {
        observedLeftEvent = readEvents(eventsPath).some(
          (e) => e.type === 'member_left' && e.handle === 'executor'
        );
        const rosterAtKill = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
        const memberAtKill = rosterAtKill.members.find((m: any) => m.handle === 'executor');
        observedRosterLeft = memberAtKill?.left === true;
        observedRemoving = memberAtKill?.removing;
      }
      await originalKillBlock(session, id);
    };

    const result = await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
      fakeRex
    );

    expect(result.left_seq).toBeGreaterThan(0);
    expect(observedLeftEvent).toBe(true);
    expect(observedRosterLeft).toBe(true);
    expect(observedRemoving).toBeUndefined();

    const finalRoster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
    const finalMember = finalRoster.members.find((m: any) => m.handle === 'executor');
    expect(finalMember.left).toBe(true);
    expect(finalMember.left_seq).toBe(result.left_seq);
    expect(finalMember.left_at).toBeTruthy();
    expect(finalMember.removing).toBeUndefined();
  });

  test('D18 崩溃缺口读取侧：events 有 member_left、roster 无 left 缓存时 CLI 全部以 events 为准', async () => {
    const fakeRex = new FakeRexAdapter();
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'D18 crash readers');
    const { missionRes, eventsPath, rosterPath, executor } = harness;

    appendEvent(eventsPath, {
      type: 'member_left',
      handle: 'executor',
      block_id: executor.block_id,
      reason: 'removed',
    });
    const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
    expect(roster.members.find((m: any) => m.handle === 'executor').left).toBeUndefined();

    await withCliCapture(
      { CREW_HOME: crewHome, CREW_MISSION: missionRes.context.id, CREW_HANDLE: 'human' },
      async (cap) => {
        const rosterCode = await main(['roster', '--mission', missionRes.context.id], fakeRex);
        const rosterOut = cap.out.join('\n');
        expect(rosterCode).toBe(0);
        expect(rosterOut).toContain('@executor');
        expect(rosterOut).toContain('[left]');

        cap.reset();
        const showTextCode = await main(['show', missionRes.context.id], fakeRex);
        const showText = cap.out.join('\n');
        expect(showTextCode).toBe(0);
        expect(showText).toContain('@executor');
        expect(showText).toContain('[left]');

        cap.reset();
        const showJsonCode = await main(['show', missionRes.context.id, '--json'], fakeRex);
        expect(showJsonCode).toBe(0);
        const parsed = JSON.parse(cap.out.join('\n'));
        expect(parsed.roster.find((m: any) => m.handle === 'executor')?.left).toBe(true);
        expect(parsed.roster.find((m: any) => m.handle === 'executor')?.left_seq).toBeGreaterThan(0);

        cap.reset();
        const postCode = await main(
          ['msg', 'post', '--to', 'executor', '--mission', missionRes.context.id, 'must be rejected'],
          fakeRex
        );
        expect(postCode).toBe(2);
        expect(cap.err.join('\n')).toContain('Unknown handle');
      }
    );
  });

  test('D18 崩溃缺口读取侧：重复 remove 不重试 kill，daemon 不判 failed 也不投递', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'D18 crash daemon');
    const { missionRes, eventsPath, executor } = harness;

    appendEvent(eventsPath, {
      type: 'member_left',
      handle: 'executor',
      block_id: executor.block_id,
      reason: 'removed',
    });

    const killCallsBefore = fakeRex.calls.filter((c) => c.method === 'killBlock').length;
    const err = await expectRemoveRejects(
      removeRoleFromMission(
        { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
        fakeRex
      ),
      1
    );
    expect(err.message).toContain(executor.block_id);
    expect(err.message).toContain('rex block close -s');
    expect(fakeRex.calls.filter((c) => c.method === 'killBlock').length).toBe(killCallsBefore);

    // 制造最危险的崩溃后形态：block 已消失，但 roster 仍无 left 缓存。
    await fakeRex.killBlock(missionRes.sessionLabel, executor.block_id);
    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'must not be delivered after committed left',
    });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();
    await clock.advanceAsync(30500);

    const events = readEvents(eventsPath);
    expect(
      events.some(
        (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed' && e.exit_evidence
      )
    ).toBe(false);
    expect(
      fakeRex.calls.some((c) => c.method === 'sendText' && c.args.blockId === executor.block_id)
    ).toBe(false);
    expect(latestMissionState(eventsPath)).not.toBe('failed');

    await daemon.stop();
  });

  test('D18 add-role brief 花名册以 events 的 member_left 为准', async () => {
    const fakeRex = new FakeRexAdapter();
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'D18 add brief left');
    const { missionRes, eventsPath, executor } = harness;

    appendEvent(eventsPath, {
      type: 'member_left',
      handle: 'executor',
      block_id: executor.block_id,
      reason: 'removed',
    });

    const added = await addRoleToMission(
      {
        missionId: missionRes.context.id,
        role: 'planner',
        handle: 'planner2',
        callerHandle: 'human',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );
    const brief = fs.readFileSync(
      path.join(missionRes.context.membersDir, added.member.handle, 'brief.md'),
      'utf-8'
    );
    expect(brief).toContain('@planner ');
    expect(brief).toContain('@planner2 ');
    expect(brief).not.toContain('@executor ');
  });

  test('D18 killBlock not-found（block/session）即使 exitCode 3 也视为成功', async () => {
    const fakeRex = new FakeRexAdapter();
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'D18 close not found');
    const { missionRes, eventsPath, rosterPath, planner, executor } = harness;

    fakeRex.killBlock = async (session: string, id: string) => {
      const detail =
        id === planner.block_id
          ? `rex block failed (exit 3): Error: block target "${id}" not found`
          : `rex block failed (exit 3): Error: block target "${id}" not found: session scope: session "${session}" not found`;
      const err = new Error(detail) as Error & { exitCode?: number };
      err.exitCode = 3;
      throw err;
    };

    await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'planner', cwd: testRoot, crewHome },
      fakeRex
    );
    await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
      fakeRex
    );

    const events = readEvents(eventsPath);
    expect(events.some((e) => e.type === 'member_left' && e.handle === 'planner')).toBe(true);
    expect(events.some((e) => e.type === 'member_left' && e.handle === 'executor')).toBe(true);
    const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
    expect(roster.members.find((m: any) => m.handle === 'planner').left).toBe(true);
    expect(roster.members.find((m: any) => m.handle === 'executor').left).toBe(true);
  });

  test('D18 killBlock 其他错误：已提交不回滚，退出码 1 且给出手动关闭命令', async () => {
    const fakeRex = new FakeRexAdapter();
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'D18 close other error');
    const { missionRes, eventsPath, rosterPath, executor } = harness;

    fakeRex.killBlock = async () => {
      throw new Error('injected close failure');
    };

    const err = await expectRemoveRejects(
      removeRoleFromMission(
        { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
        fakeRex
      ),
      1
    );
    expect(err.message).toContain('成员已移出 mission');
    expect(err.message).toContain(executor.block_id);
    expect(err.message).toContain(`rex block close -s ${missionRes.sessionId} ${executor.block_id}`);
    expect(readEvents(eventsPath).some((e) => e.type === 'member_left' && e.handle === 'executor')).toBe(true);
    const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
    expect(roster.members.find((m: any) => m.handle === 'executor').left).toBe(true);
  });

  test('D18 killBlock Rex 不可达：已提交不回滚，退出码 3，daemon 不投递也不判 failed', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'D18 close unreachable');
    const { missionRes, eventsPath, rosterPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const originalKillBlock = fakeRex.killBlock.bind(fakeRex);
    fakeRex.killBlock = async (session: string, id: string) => {
      if (id !== executor.block_id) return originalKillBlock(session, id);
      const err = new Error('Rex server unreachable: failed to connect') as Error & { exitCode?: number };
      err.exitCode = 3;
      throw err;
    };

    const err = await expectRemoveRejects(
      removeRoleFromMission(
        { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
        fakeRex
      ),
      3
    );
    expect(err.message).toContain('成员已移出 mission');
    expect(err.message).toContain(executor.block_id);
    expect(err.message).toContain(`rex block close -s ${missionRes.sessionId} ${executor.block_id}`);
    expect(readEvents(eventsPath).some((e) => e.type === 'member_left' && e.handle === 'executor')).toBe(true);
    const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
    expect(roster.members.find((m: any) => m.handle === 'executor').left).toBe(true);

    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'must not be delivered after unreachable close',
    });
    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();
    await clock.advanceAsync(30500);

    expect(
      fakeRex.calls.some((c) => c.method === 'sendText' && c.args.blockId === executor.block_id)
    ).toBe(false);
    const events = readEvents(eventsPath);
    expect(
      events.some(
        (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed' && e.exit_evidence
      )
    ).toBe(false);
    expect(latestMissionState(eventsPath)).not.toBe('failed');

    await daemon.stop();
  });

  test('killBlock/block 缺失：30s reconcile 后 readiness gone、mission failed 且不再投递', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 block missing');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    await fakeRex.killBlock(missionRes.sessionLabel, executor.block_id);
    await clock.advanceAsync(30500);

    const tracked = (daemon as any).members.get('executor');
    expect(tracked.isBlockAlive).toBe(false);
    expect(
      determineReadiness(
        {
          hasSeenIdle: tracked.hasSeenIdle,
          startTime: tracked.startTime,
          lastOutputTime: tracked.lastOutputTime,
          rexStatus: tracked.rexStatus,
          isBlockAlive: tracked.isBlockAlive,
          isLeftover: tracked.isLeftover,
        },
        clock.now()
      )
    ).toBe('gone');

    const events = readEvents(eventsPath);
    const failureStatus = events.find(
      (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed'
    );
    expect(failureStatus).toBeDefined();
    expect(failureStatus?.exit_evidence).toBe('block_missing');
    expect(latestMissionState(eventsPath)).toBe('failed');

    const sendCountBefore = fakeRex.calls.filter(
      (c) => c.method === 'sendText' && c.args.blockId === executor.block_id
    ).length;
    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'must not be delivered after gone',
    });
    await clock.advanceAsync(1500);
    const sendCountAfter = fakeRex.calls.filter(
      (c) => c.method === 'sendText' && c.args.blockId === executor.block_id
    ).length;
    expect(sendCountAfter).toBe(sendCountBefore);

    await daemon.stop();
  });

  test('保留 block 但 process.last_exit 非空：reconcile 判定进程退出并置 mission failed', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 retained last exit');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    installProcessLastExit(fakeRex, executor.block_id, {
      exit_code: 7,
      error: 'exit status 7',
    });
    await clock.advanceAsync(30500);

    const tracked = (daemon as any).members.get('executor');
    expect(tracked.isBlockAlive).toBe(false);
    const events = readEvents(eventsPath);
    const failureStatus = events.find(
      (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed'
    );
    expect(failureStatus).toBeDefined();
    expect(failureStatus?.exit_evidence).toBe('process_last_exit');
    expect(failureStatus?.exit_code).toBe(7);
    expect(latestMissionState(eventsPath)).toBe('failed');

    await daemon.stop();
  });

  test('child_exited 是明确退出证据：block 保留且有 stale idle 也判定 failed', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 child exited');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    // 刻意不提供 process.last_exit：只能由 child_exited 事件构成退出证据。
    emitChildExited(fakeRex, executor.block_id, 0);
    await clock.advanceAsync(30500);

    const events = readEvents(eventsPath);
    const failureStatus = events.find(
      (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed'
    );
    expect(failureStatus).toBeDefined();
    expect(failureStatus?.exit_evidence).toBe('child_exited');
    expect(latestMissionState(eventsPath)).toBe('failed');

    await daemon.stop();
  });

  test('保留 block 且无退出证据但有 stale idle：不得误判成员死亡', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 stale idle no evidence');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    await clock.advanceAsync(30500);

    const tracked = (daemon as any).members.get('executor');
    expect(tracked.isBlockAlive).toBe(true);
    const events = readEvents(eventsPath);
    expect(
      events.some(
        (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed' && e.exit_evidence
      )
    ).toBe(false);

    await daemon.stop();
  });

  test('program_status_removed 只把成员状态变为未知：不是退出证据，也不得计入 settled', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 status removed');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    emitProgramStatusRemoved(fakeRex, executor.block_id, 'report');
    await clock.advanceAsync(31000);

    const events = readEvents(eventsPath);
    expect(
      events.some(
        (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed' && e.exit_evidence
      )
    ).toBe(false);
    expect(events.some((e) => e.type === 'mission_state' && e.state === 'settled')).toBe(false);

    await daemon.stop();
  });

  test('缺失或未知 program_status 不算 idle：mission 不进入 settled', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 unknown not idle');
    const { missionRes, eventsPath, executor } = harness;

    // planner 保持 records 空（缺失）；executor 上报未知 state。二者都不得计 idle。
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'mystery' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    await clock.advanceAsync(31000);

    const events = readEvents(eventsPath);
    expect(events.some((e) => e.type === 'mission_state' && e.state === 'settled')).toBe(false);
    expect(latestMissionState(eventsPath)).toBe('working');

    await daemon.stop();
  });

  test('成员 Rex needs_you 聚合为 mission needs_you', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 needs you');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'needs_you', msg: 'approval required' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();
    await clock.advanceAsync(500);

    expect(latestMissionState(eventsPath)).toBe('needs_you');

    await daemon.stop();
  });

  test('历史 member_status=failed 但无退出证据时不粘滞为进程失败；当前 idle 可恢复 settled', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 non-exit failed restore');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    // 模拟 daemon 重启前曾看到 runtime 报 failed，但当前 Rex 快照已经恢复 idle。
    // 这种记录没有 exit_evidence，不是“成员进程异常退出”的证据。
    appendEvent(eventsPath, {
      type: 'member_status',
      handle: 'executor',
      state: 'failed',
      msg: 'runtime reported failed before restart',
      source: 'rex_event',
    });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();
    await clock.advanceAsync(31000);

    const events = readEvents(eventsPath);
    expect(
      events.some((e) => e.type === 'mission_state' && e.state === 'failed')
    ).toBe(false);
    expect(latestMissionState(eventsPath)).toBe('settled');

    await daemon.stop();
  });

  test('leftover 补回车也受 ready 约束：program_status 未知时不得补 enter', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 leftover unknown');
    const { missionRes, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'working' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    // leftover 只有在仍有未读积压时才会保留；否则 recomputeInboxUnread 会按 §7.4 正确取消它。
    appendEvent(harness.eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'unread while leftover is pending',
    });

    const tracked = (daemon as any).members.get('executor');
    tracked.isLeftover = true;
    tracked.enterRetryCount = 1;
    tracked.leftoverNoticeText = '[crew] 1 new messages - run: crew msg read';
    fakeRex.removeBlockProgramStatus(executor.block_id, 'report');
    tracked.rexStatus = undefined;

    const enterCountBefore = fakeRex.calls.filter(
      (c) => c.method === 'sendKey' && c.args.blockId === executor.block_id && c.args.key === 'enter'
    ).length;
    await clock.advanceAsync(1500);
    const enterCountAfter = fakeRex.calls.filter(
      (c) => c.method === 'sendKey' && c.args.blockId === executor.block_id && c.args.key === 'enter'
    ).length;
    expect(enterCountAfter).toBe(enterCountBefore);

    await daemon.stop();
  });

  test('exit-suspected：closeBlock:false + stale idle + unread，reconcile 前不得 sendText/sendKey/settled', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 exit suspected reverse');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    // keep-open 退出但保留 stale idle。child_exited 一到即应进入 exit-suspected，
    // 不得等 30s reconcile 才停止使用 stale idle。
    fakeRex.simulateProcessExit(executor.block_id, { closeBlock: false, exitCode: 0 });
    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'unread after suspected exit',
    });

    await clock.advanceAsync(5000); // 明显小于 30s reconcile

    expect(
      fakeRex.calls.some((c) => c.method === 'sendText' && c.args.blockId === executor.block_id)
    ).toBe(false);
    expect(
      fakeRex.calls.some((c) => c.method === 'sendKey' && c.args.blockId === executor.block_id)
    ).toBe(false);
    expect(readEvents(eventsPath).some((e) => e.type === 'mission_state' && e.state === 'settled')).toBe(false);

    await daemon.stop();
  });

  test('program_status_removed{reason:child_exited} 单独构成 reconcile 退出证据', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 removed child evidence');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'working' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    // 只发 program_status_removed{reason:child_exited}，不再发 child_exited。
    fakeRex.removeBlockProgramStatus(executor.block_id, 'child_exited');
    await clock.advanceAsync(30500);

    const failureStatus = readEvents(eventsPath).find(
      (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed'
    );
    expect(failureStatus).toBeDefined();
    expect(failureStatus?.exit_evidence).toBe('child_exited');
    expect(latestMissionState(eventsPath)).toBe('failed');

    await daemon.stop();
  });

  test('daemon 重启后根据带 exit_evidence 的 member_status 恢复 processExited/failed', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 exit evidence restart');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon1 = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon1.start();
    fakeRex.simulateProcessExit(executor.block_id, { closeBlock: false, exitCode: 9 });
    await clock.advanceAsync(30500);
    expect(latestMissionState(eventsPath)).toBe('failed');
    await daemon1.stop();

    const daemon2 = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon2.start();
    await clock.advanceAsync(500);

    const tracked = (daemon2 as any).members.get('executor');
    expect(tracked.processExited).toBe(true);
    expect(tracked.isBlockAlive).toBe(false);
    expect(latestMissionState(eventsPath)).toBe('failed');

    await daemon2.stop();
  });

  test('reconcile 读序：process await 期间提交 member_left/kill/child_exited 时不得判 failed', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 reconcile reread');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    // 固定 design §7.1 读序：listBlocks 快照与第一次 events 读取都发生在
    // member_left 之前；process 查询 await 期间另一进程提交 left、关闭 block，
    // 并由 kill 引发 child_exited。判死前第二次读 events 是避免误 failed 的唯一屏障。
    const originalCallBlock = fakeRex.callBlock.bind(fakeRex);
    let processQueryEntered = false;
    let releaseProcessQuery: () => void = () => {};
    fakeRex.callBlock = async (session: string, id: string, method: string, params?: any) => {
      if (method === 'process' && id === executor.block_id) {
        processQueryEntered = true;
        return await new Promise((resolve) => {
          releaseProcessQuery = () => resolve({ last_exit: null });
        });
      }
      return originalCallBlock(session, id, method, params);
    };

    const reconcilePromise = (daemon as any).reconcileBlocks();
    for (let i = 0; i < 50 && !processQueryEntered; i++) {
      await Promise.resolve();
    }
    expect(processQueryEntered).toBe(true);

    appendEvent(eventsPath, {
      type: 'member_left',
      handle: 'executor',
      block_id: executor.block_id,
      reason: 'removed',
    });
    await fakeRex.killBlock(missionRes.sessionLabel, executor.block_id);
    emitChildExited(fakeRex, executor.block_id, 0);

    releaseProcessQuery();
    await reconcilePromise;
    await clock.advanceAsync(500);

    const events = readEvents(eventsPath);
    expect(events.some((e) => e.type === 'member_left' && e.handle === 'executor')).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'member_status' && e.handle === 'executor' && e.state === 'failed' && e.exit_evidence
      )
    ).toBe(false);
    expect(latestMissionState(eventsPath)).not.toBe('failed');

    await daemon.stop();
  });

  test('reconcile 的旧 listBlocks 快照不判新加入成员退出，下一轮仍可投递 brief', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const { missionRes, eventsPath } = await createPairHarness(
      fakeRex, testRoot, crewHome, 'B3 reconcile stale blocks'
    );
    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    const originalListBlocks = fakeRex.listBlocks.bind(fakeRex);
    const snapshotTaken = Promise.withResolvers<Awaited<ReturnType<FakeRexAdapter['listBlocks']>>>();
    const releaseSnapshot = Promise.withResolvers<void>();
    fakeRex.listBlocks = async (session) => {
      fakeRex.listBlocks = originalListBlocks;
      const blocks = await originalListBlocks(session);
      snapshotTaken.resolve(blocks);
      await releaseSnapshot.promise;
      return blocks;
    };

    const reconcile = () => (daemon as any).reconcileBlocks() as Promise<void>;
    const staleReconcile = reconcile();
    try {
      const oldBlocks = await snapshotTaken.promise;
      const { member } = await addRoleToMission(
        {
          missionId: missionRes.context.id,
          role: 'planner',
          handle: 'planner2',
          callerHandle: 'human',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );
      expect(oldBlocks.some((block) => block.blockId === member.block_id)).toBe(false);

      releaseSnapshot.resolve();
      await staleReconcile;
      const expectNoExit = () => {
        const events = readEvents(eventsPath);
        expect(events.filter((event) =>
          event.type === 'member_status' && event.handle === member.handle &&
          (event.state === 'failed' || event.exit_evidence !== undefined)
        )).toEqual([]);
        expect(latestMissionState(eventsPath)).not.toBe('failed');
      };
      expectNoExit();

      await reconcile();
      fakeRex.setBlockProgramStatus(member.block_id, { records: [{ state: 'idle' }] });
      await clock.advanceAsync(1000);
      expect(fakeRex.calls.some((call) =>
        call.method === 'sendText' && call.args.blockId === member.block_id &&
        call.args.text === `[crew] you are @${member.handle} in mission ${missionRes.context.id} - run: crew brief`
      )).toBe(true);
      fakeRex.setBlockProgramStatus(member.block_id, { records: [{ state: 'working' }] });
      await clock.advanceAsync(500);
      expect(readEvents(eventsPath).some((event) =>
        event.type === 'delivery' && event.handle === member.handle && event.state === 'confirmed'
      )).toBe(true);
      expectNoExit();
    } finally {
      await daemon.stop();
      releaseSnapshot.resolve();
      await staleReconcile;
    }
  });

  test('首次 reconcile 检查快照内、稍后才写入 roster 的 block，快退成员不收 brief', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const { context } = await startMission({
      title: 'B3 reconcile late roster',
      crewName: 'pair',
      goal: 'Check process exit before the first delivery',
      cwd: testRoot,
      crewHome,
    }, fakeRex);
    const roster = JSON.parse(fs.readFileSync(context.rosterPath, 'utf-8'));
    const executor = roster.members.find((member: { handle: string }) => member.handle === 'executor');
    // 模拟启动先创建 block，后发布完整 roster；退出事件也发生在订阅之前。
    writeJsonAtomic(context.rosterPath, { members: [] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });
    fakeRex.simulateProcessExit(executor.block_id, { closeBlock: false, exitCode: 9 });

    const originalListBlocks = fakeRex.listBlocks.bind(fakeRex);
    const snapshotTaken = Promise.withResolvers<Awaited<ReturnType<FakeRexAdapter['listBlocks']>>>();
    const releaseSnapshot = Promise.withResolvers<void>();
    fakeRex.listBlocks = async (session) => {
      fakeRex.listBlocks = originalListBlocks;
      const blocks = await originalListBlocks(session);
      snapshotTaken.resolve(blocks);
      await releaseSnapshot.promise;
      return blocks;
    };

    const daemon = new MissionDaemon({ missionId: context.id, cwd: testRoot, crewHome, rex: fakeRex, clock });
    const starting = daemon.start();
    try {
      const blocks = await snapshotTaken.promise;
      expect(blocks.some((block) => block.blockId === executor.block_id)).toBe(true);
      writeJsonAtomic(context.rosterPath, roster);
      releaseSnapshot.resolve();
      await starting;

      const failure = readEvents(context.eventsPath).find((event) =>
        event.type === 'member_status' && event.handle === 'executor' && event.state === 'failed'
      );
      const noticeSent = fakeRex.calls.some((call) =>
        call.method === 'sendText' && call.args.blockId === executor.block_id
      );
      expect({ evidence: failure?.exit_evidence, exitCode: failure?.exit_code, noticeSent }).toEqual({
        evidence: 'process_last_exit', exitCode: 9, noticeSent: false,
      });
    } finally {
      releaseSnapshot.resolve();
      try {
        await starting;
      } finally {
        await daemon.stop();
      }
    }
  });

  test('program_status 查询失败使当前状态未知：reconcile 前不投递，持续失败不进 settled', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 query failure unknown');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    // 端到端负路径：block 消失后 program_status 查询失败。reconcile 前也不得沿用 stale idle 投递。
    await fakeRex.killBlock(missionRes.sessionLabel, executor.block_id);
    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'must wait while status query is failing',
    });
    await clock.advanceAsync(5000);
    expect(
      fakeRex.calls.some((c) => c.method === 'sendText' && c.args.blockId === executor.block_id)
    ).toBe(false);

    await daemon.stop();

    // 另一段：block 仍存在但 program_status 查询持续失败（这里用受控适配器错误模拟
    // Rex 临时错误），不得把旧 idle 计入 30s settled。
    const harness2 = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 query failure settled');
    const daemon2 = new MissionDaemon({
      missionId: harness2.missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    fakeRex.setBlockProgramStatus(harness2.planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(harness2.executor.block_id, { records: [{ state: 'idle' }] });
    await daemon2.start();

    const originalCallBlock = fakeRex.callBlock.bind(fakeRex);
    fakeRex.callBlock = async (session: string, id: string, method: string, params?: any) => {
      if (method === 'program_status' && id === harness2.executor.block_id) {
        throw new Error('injected program_status query failure');
      }
      return originalCallBlock(session, id, method, params);
    };
    await clock.advanceAsync(31000);

    expect(readEvents(harness2.eventsPath).some((e) => e.type === 'mission_state' && e.state === 'settled')).toBe(false);
    await daemon2.stop();
  });

  test('left 成员的 transient runtime failed 不阻止 all-left ended', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 left transient failed');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'failed', msg: 'transient runtime failure' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();
    await clock.advanceAsync(500);
    expect(latestMissionState(eventsPath)).toBe('failed');

    await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'planner', cwd: testRoot, crewHome },
      fakeRex
    );
    await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
      fakeRex
    );
    await clock.advanceAsync(1000);

    expect(latestMissionState(eventsPath)).toBe('ended');
    await daemon.stop();
  });

  test('in-flight program_status：child_exited 后返回 stale idle 不得写回，也不得触发投递/补 enter', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 in-flight child exited');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    const originalCallBlock = fakeRex.callBlock.bind(fakeRex);
    let statusQueryEntered = false;
    let releaseStatusQuery: () => void = () => {};
    fakeRex.callBlock = async (session: string, id: string, method: string, params?: any) => {
      if (method === 'program_status' && id === executor.block_id) {
        statusQueryEntered = true;
        return await new Promise((resolve) => {
          releaseStatusQuery = () => resolve({ records: [{ state: 'idle', msg: 'stale idle' }] });
        });
      }
      return originalCallBlock(session, id, method, params);
    };

    const refreshPromise = (daemon as any).refreshBlockStatuses();
    for (let i = 0; i < 50 && !statusQueryEntered; i++) {
      await Promise.resolve();
    }
    expect(statusQueryEntered).toBe(true);

    emitChildExited(fakeRex, executor.block_id, 0);
    releaseStatusQuery();
    await refreshPromise;
    fakeRex.callBlock = originalCallBlock;

    const tracked = (daemon as any).members.get('executor');
    expect(tracked.rexStatus).toBeUndefined();

    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'must not use stale in-flight idle',
    });
    await clock.advanceAsync(1500);

    expect(
      fakeRex.calls.some((c) => c.method === 'sendText' && c.args.blockId === executor.block_id)
    ).toBe(false);
    expect(
      fakeRex.calls.some((c) => c.method === 'sendKey' && c.args.blockId === executor.block_id)
    ).toBe(false);

    await daemon.stop();
  });

  test('in-flight program_status：查询期间 program_status_changed(working) 优先于晚返回的 stale idle', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 in-flight status changed');
    const { missionRes, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    const originalCallBlock = fakeRex.callBlock.bind(fakeRex);
    let statusQueryEntered = false;
    let releaseStatusQuery: () => void = () => {};
    fakeRex.callBlock = async (session: string, id: string, method: string, params?: any) => {
      if (method === 'program_status' && id === executor.block_id) {
        statusQueryEntered = true;
        return await new Promise((resolve) => {
          releaseStatusQuery = () => resolve({ records: [{ state: 'idle', msg: 'stale idle' }] });
        });
      }
      return originalCallBlock(session, id, method, params);
    };

    const refreshPromise = (daemon as any).refreshBlockStatuses();
    for (let i = 0; i < 50 && !statusQueryEntered; i++) {
      await Promise.resolve();
    }
    expect(statusQueryEntered).toBe(true);

    fakeRex.setBlockProgramStatus(executor.block_id, {
      records: [{ state: 'working', msg: 'live working' }],
    });
    releaseStatusQuery();
    await refreshPromise;
    fakeRex.callBlock = originalCallBlock;

    const tracked = (daemon as any).members.get('executor');
    expect(tracked.rexStatus).toBe('working');

    await daemon.stop();
  });

  test('in-flight program_status：查询期间提交 member_left，晚返回的 idle 不得写回', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 in-flight left committed');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'working' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    const originalCallBlock = fakeRex.callBlock.bind(fakeRex);
    let statusQueryEntered = false;
    let releaseStatusQuery: () => void = () => {};
    fakeRex.callBlock = async (session: string, id: string, method: string, params?: any) => {
      if (method === 'program_status' && id === executor.block_id) {
        statusQueryEntered = true;
        return await new Promise((resolve) => {
          releaseStatusQuery = () => resolve({ records: [{ state: 'idle', msg: 'stale idle' }] });
        });
      }
      return originalCallBlock(session, id, method, params);
    };

    const refreshPromise = (daemon as any).refreshBlockStatuses();
    for (let i = 0; i < 50 && !statusQueryEntered; i++) {
      await Promise.resolve();
    }
    expect(statusQueryEntered).toBe(true);

    appendEvent(eventsPath, {
      type: 'member_left',
      handle: 'executor',
      block_id: executor.block_id,
      reason: 'removed',
    });
    const leftSeq = readEvents(eventsPath).find(
      (e) => e.type === 'member_left' && e.handle === 'executor'
    )?.seq;

    releaseStatusQuery();
    await refreshPromise;
    fakeRex.callBlock = originalCallBlock;

    const tracked = (daemon as any).members.get('executor');
    expect(tracked.rexStatus).not.toBe('idle');
    expect(
      readEvents(eventsPath).some(
        (e) =>
          e.type === 'member_status' &&
          e.handle === 'executor' &&
          e.state === 'idle' &&
          e.seq > (leftSeq || 0)
      )
    ).toBe(false);

    await daemon.stop();
  });

  test('投递在途时成员 left：sendText 失败后只清 isDelivering，不写 delivery 事件', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 left during delivery');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    const originalSendText = fakeRex.sendText.bind(fakeRex);
    let sendTextEntered = false;
    let rejectSendText: (err: Error) => void = () => {};
    fakeRex.sendText = async (session: string, blockId: string | undefined, text: string) => {
      if (blockId !== executor.block_id) {
        return originalSendText(session, blockId, text);
      }
      sendTextEntered = true;
      await new Promise<void>((_resolve, reject) => {
        rejectSendText = reject;
      });
    };

    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'delivery is in flight when member leaves',
    });
    await clock.advanceAsync(500);
    expect(sendTextEntered).toBe(true);

    await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
      fakeRex
    );
    const leftSeq = readEvents(eventsPath).find(
      (e) => e.type === 'member_left' && e.handle === 'executor'
    )?.seq;
    expect(leftSeq).toBeGreaterThan(0);

    // member_left 已提交即生效；不等待 daemon 的 watcher/tick 吸收 events。
    // 这覆盖跨进程 remove 后、in-flight 投递先于 daemon 状态刷新失败的最短竞态窗口。
    rejectSendText(new Error('sendText failed after member_left'));
    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
    }

    const tracked = (daemon as any).members.get('executor');
    expect(tracked.isDelivering).toBe(false);
    expect(
      readEvents(eventsPath).some(
        (e) => e.type === 'delivery' && e.handle === 'executor' && e.seq > (leftSeq || 0)
      )
    ).toBe(false);

    await daemon.stop();
  });

  test('stop 后 in-flight delivery 不再写 post-stop delivery 事件', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 stop in flight');
    const { missionRes, eventsPath, planner, executor } = harness;

    fakeRex.setBlockProgramStatus(planner.block_id, { records: [{ state: 'idle' }] });
    fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'idle' }] });

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();

    const originalSendText = fakeRex.sendText.bind(fakeRex);
    let sendTextEntered = false;
    let rejectSendText: (err: Error) => void = () => {};
    fakeRex.sendText = async (session: string, blockId: string | undefined, text: string) => {
      if (blockId !== executor.block_id) {
        return originalSendText(session, blockId, text);
      }
      sendTextEntered = true;
      await new Promise<void>((_resolve, reject) => {
        rejectSendText = reject;
      });
    };

    appendEvent(eventsPath, {
      type: 'message',
      from: 'human',
      to: ['executor'],
      body: 'delivery is in flight when daemon stops',
    });
    await clock.advanceAsync(500);
    expect(sendTextEntered).toBe(true);

    const eventCountBeforeStop = readEvents(eventsPath).length;
    await daemon.stop();
    rejectSendText(new Error('in-flight sendText failed after stop'));
    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
    }

    expect(readEvents(eventsPath).length).toBe(eventCountBeforeStop);
  });

  test('remove-role 产生的 left 不按异常消失处理；全部移除后保持 ended', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createPairHarness(fakeRex, testRoot, crewHome, 'B3 remove role ended');
    const { missionRes, eventsPath } = harness;

    await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'planner', cwd: testRoot, crewHome },
      fakeRex
    );
    await removeRoleFromMission(
      { missionId: missionRes.context.id, handle: 'executor', cwd: testRoot, crewHome },
      fakeRex
    );

    const daemon = new MissionDaemon({
      missionId: missionRes.context.id,
      cwd: testRoot,
      crewHome,
      rex: fakeRex,
      clock,
    });
    await daemon.start();
    await clock.advanceAsync(30500);

    const events = readEvents(eventsPath);
    expect(
      events.some((e) => e.type === 'member_status' && e.state === 'failed' && e.exit_evidence)
    ).toBe(false);
    expect(latestMissionState(eventsPath)).toBe('ended');

    await daemon.stop();
  });
});
