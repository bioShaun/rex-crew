import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FakeClock } from '../src/daemon/clock.js';
import { MissionDaemon } from '../src/daemon/daemon.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import { startMission, type StartMissionResult } from '../src/core/mission.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { CliRexAdapter } from '../src/rex/cli.js';

const EXPECTED_REDELIVERY_INTERVAL = 30_000;
const EXPECTED_REDELIVERY_BACKOFF = 120_000;

interface B4Harness {
  missionRes: StartMissionResult;
  eventsPath: string;
  executor: any;
  daemon: MissionDaemon;
  member: any;
}

interface DeliveryRecordCall {
  handle: string;
  state: string;
  reason?: string;
  at: number;
}

async function createB4Harness(
  fakeRex: FakeRexAdapter,
  clock: FakeClock,
  testRoot: string,
  crewHome: string,
  title: string,
  initialCapture: string
): Promise<B4Harness> {
  const missionRes = await startMission(
    {
      title,
      crewName: 'pair',
      goal: `B4 harness: ${title}`,
      cwd: testRoot,
      crewHome,
    },
    fakeRex
  );

  const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
  const executor = roster.members.find((m: any) => m.handle === 'executor');

  // executor 先保持 working，避免 daemon.start() 的初始 tick 抢先投递 brief。
  // 启动后直接置 hasDeliveredBriefNotice，把测试聚焦在“未读 notice”语义上。
  fakeRex.setBlockProgramStatus(executor.block_id, { records: [{ state: 'working' }] });
  fakeRex.setBlockCapture(executor.block_id, initialCapture);

  const daemon = new MissionDaemon({
    missionId: missionRes.context.id,
    cwd: testRoot,
    crewHome,
    rex: fakeRex,
    clock,
  });
  await daemon.start();

  const member = (daemon as any).members.get('executor');
  if (!member) {
    throw new Error('executor member was not initialized');
  }
  member.hasDeliveredBriefNotice = true;

  return {
    missionRes,
    eventsPath: missionRes.context.eventsPath,
    executor,
    daemon,
    member,
  };
}

function instrumentRecordDelivery(daemon: MissionDaemon, clock: FakeClock): DeliveryRecordCall[] {
  const records: DeliveryRecordCall[] = [];
  const original = (daemon as any).recordDelivery.bind(daemon);
  (daemon as any).recordDelivery = (handle: string, state: string, reason?: string) => {
    records.push({ handle, state, reason, at: clock.now() });
    return original(handle, state, reason);
  };
  return records;
}

async function waitForDeliveryRecord(
  clock: FakeClock,
  records: DeliveryRecordCall[],
  handle: string,
  state: string,
  maxMs = 5_000
): Promise<DeliveryRecordCall> {
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 25) {
    const found = records.find((r) => r.handle === handle && r.state === state);
    if (found) return found;
    await clock.advanceAsync(25);
  }
  throw new Error(`timed out waiting for delivery ${state} for ${handle}`);
}

function executorSendTextCount(fakeRex: FakeRexAdapter, blockId: string): number {
  return fakeRex.calls.filter((c) => c.method === 'sendText' && c.args.blockId === blockId).length;
}

function postUnreadAndBecomeIdle(harness: B4Harness, fakeRex: FakeRexAdapter, body: string) {
  const msg = appendEvent(harness.eventsPath, {
    type: 'message',
    from: 'planner',
    to: ['executor'],
    body,
  });
  fakeRex.setBlockProgramStatus(harness.executor.block_id, { records: [{ state: 'idle' }] });
  return msg;
}

describe('B4 投递语义（D4/D5，design §7.3）', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', `b4-delivery-${Date.now()}`);
  const crewHome = path.join(testRoot, '.crew');

  beforeEach(() => {
    fs.mkdirSync(crewHome, { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {}
  });

  test('unverified 后 120s REDELIVERY_BACKOFF 内不重投，到期后才重试', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'unverified backoff',
      'stable but ambiguous screen'
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    try {
      postUnreadAndBecomeIdle(harness, fakeRex, 'first unread');
      const firstUnverified = await waitForDeliveryRecord(
        clock,
        deliveryRecords,
        'executor',
        'unverified'
      );
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const beforeBackoffEnd = firstUnverified.at + EXPECTED_REDELIVERY_BACKOFF - 1_000;
      if (clock.now() < beforeBackoffEnd) {
        await clock.advanceAsync(beforeBackoffEnd - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const afterBackoffEnd = firstUnverified.at + EXPECTED_REDELIVERY_BACKOFF + 1_000;
      if (clock.now() < afterBackoffEnd) {
        await clock.advanceAsync(afterBackoffEnd - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('unverified 退避期间收到 idle 事件仍可提前重试', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'idle resets backoff',
      'stable but ambiguous screen'
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    try {
      postUnreadAndBecomeIdle(harness, fakeRex, 'first unread');
      const firstUnverified = await waitForDeliveryRecord(
        clock,
        deliveryRecords,
        'executor',
        'unverified'
      );
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const backoffMiddle = firstUnverified.at + 10_000;
      if (clock.now() < backoffMiddle) {
        await clock.advanceAsync(backoffMiddle - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      // 即使状态值仍是 idle，新的 idle program_status_changed 事件也应清掉 unverified 退避。
      fakeRex.setBlockProgramStatus(harness.executor.block_id, { records: [{ state: 'idle' }] });
      await clock.advanceAsync(1_000);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('unverified 退避期间新增未读仍清零退避并可提前重试', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'new unread resets backoff',
      'stable but ambiguous screen'
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    try {
      postUnreadAndBecomeIdle(harness, fakeRex, 'first unread');
      const firstUnverified = await waitForDeliveryRecord(
        clock,
        deliveryRecords,
        'executor',
        'unverified'
      );
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const backoffMiddle = firstUnverified.at + 10_000;
      if (clock.now() < backoffMiddle) {
        await clock.advanceAsync(backoffMiddle - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      appendEvent(harness.eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'second unread arrives during backoff',
      });
      await clock.advanceAsync(1_000);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('H1: confirmed interval 中“读 A、收 B”同批且数量不变时，新批不受旧批冷却', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'confirmed batch replacement',
      '> '
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    const originalSendKey = fakeRex.sendKey.bind(fakeRex);
    fakeRex.sendKey = async (session: string, blockId: string | undefined, key: string) => {
      await originalSendKey(session, blockId, key);
      if (blockId === harness.executor.block_id && key === 'enter') {
        fakeRex.setBlockProgramStatus(blockId!, { records: [{ state: 'working' }] });
        fakeRex.setBlockCapture(blockId!, 'Running crew msg read...');
      }
    };

    try {
      const msgA = postUnreadAndBecomeIdle(harness, fakeRex, 'batch A');
      await waitForDeliveryRecord(clock, deliveryRecords, 'executor', 'confirmed');
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      // 两次 append 在同一同步调用栈内完成，daemon 下一批读取时同时看到：
      // A 的 inbox_read 与同数量的新消息 B。投影数量仍是 1，但批次已经替换。
      appendEvent(harness.eventsPath, {
        type: 'inbox_read',
        from: 'executor',
        up_to: msgA.seq,
      });
      appendEvent(harness.eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'batch B replaces read batch A',
      });

      // 成员仍在 working，先让 daemon 的下一批 events 投影吸收“读 A、收 B”。
      await clock.advanceAsync(600);
      fakeRex.setBlockCapture(harness.executor.block_id, '> ');
      fakeRex.setBlockProgramStatus(harness.executor.block_id, { records: [{ state: 'idle' }] });
      await clock.advanceAsync(1_000);

      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('H1: unverified backoff 中“读 A、收 B”同批且数量不变时清零退避', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'unverified batch replacement',
      'stable but ambiguous screen'
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    try {
      const msgA = postUnreadAndBecomeIdle(harness, fakeRex, 'batch A');
      await waitForDeliveryRecord(clock, deliveryRecords, 'executor', 'unverified');
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      appendEvent(harness.eventsPath, {
        type: 'inbox_read',
        from: 'executor',
        up_to: msgA.seq,
      });
      appendEvent(harness.eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'batch B replaces read batch A during backoff',
      });

      await clock.advanceAsync(1_000);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('H1: confirmation window 内新增未读时，unverified 结果不得恢复 120s backoff', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'new unread during confirmation window',
      'stable but ambiguous screen'
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    let injectedDuringConfirm = false;
    const originalSendKey = fakeRex.sendKey.bind(fakeRex);
    fakeRex.sendKey = async (session: string, blockId: string | undefined, key: string) => {
      await originalSendKey(session, blockId, key);
      if (blockId === harness.executor.block_id && key === 'enter' && !injectedDuringConfirm) {
        injectedDuringConfirm = true;
        appendEvent(harness.eventsPath, {
          type: 'message',
          from: 'planner',
          to: ['executor'],
          body: 'batch B arrives while batch A notice is being confirmed',
        });
      }
    };

    try {
      postUnreadAndBecomeIdle(harness, fakeRex, 'batch A');
      await waitForDeliveryRecord(clock, deliveryRecords, 'executor', 'unverified');
      expect(injectedDuringConfirm).toBe(true);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      await clock.advanceAsync(1_000);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('confirmed 后仍未读时 30s REDELIVERY_INTERVAL 内不因回 idle 重投', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'confirmed redelivery interval',
      '> '
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    const originalSendKey = fakeRex.sendKey.bind(fakeRex);
    fakeRex.sendKey = async (session: string, blockId: string | undefined, key: string) => {
      await originalSendKey(session, blockId, key);
      if (blockId === harness.executor.block_id && key === 'enter') {
        fakeRex.setBlockProgramStatus(blockId!, { records: [{ state: 'working' }] });
        fakeRex.setBlockCapture(blockId!, 'Running crew msg read...');
      }
    };

    try {
      postUnreadAndBecomeIdle(harness, fakeRex, 'unread requiring one confirmed notice');
      const confirmed = await waitForDeliveryRecord(
        clock,
        deliveryRecords,
        'executor',
        'confirmed'
      );
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      // 成员没有执行 msg read（未读仍非 0），只是很快回到 idle。
      // idle 事件本身不得绕过 confirmed 后的 30s 最小重投间隔。
      fakeRex.setBlockCapture(harness.executor.block_id, '> ');
      fakeRex.setBlockProgramStatus(harness.executor.block_id, { records: [{ state: 'idle' }] });
      await clock.advanceAsync(1_000);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const beforeIntervalEnd = confirmed.at + EXPECTED_REDELIVERY_INTERVAL - 1_000;
      if (clock.now() < beforeIntervalEnd) {
        await clock.advanceAsync(beforeIntervalEnd - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const afterIntervalEnd = confirmed.at + EXPECTED_REDELIVERY_INTERVAL + 1_000;
      if (clock.now() < afterIntervalEnd) {
        await clock.advanceAsync(afterIntervalEnd - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('leftover 补回车 confirmed 后仍未读同样适用 30s 重投间隔', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'leftover confirmed redelivery interval',
      '> '
    );
    const deliveryRecords = instrumentRecordDelivery(harness.daemon, clock);

    const originalSendText = fakeRex.sendText.bind(fakeRex);
    fakeRex.sendText = async (session: string, blockId: string | undefined, text: string) => {
      await originalSendText(session, blockId, text);
      if (blockId === harness.executor.block_id) {
        // notice 留在 composer，促成第一次投递的 unsubmitted/leftover。
        fakeRex.setBlockCapture(blockId!, `> ${text}`);
      }
    };

    let enterCount = 0;
    const originalSendKey = fakeRex.sendKey.bind(fakeRex);
    fakeRex.sendKey = async (session: string, blockId: string | undefined, key: string) => {
      await originalSendKey(session, blockId, key);
      if (blockId === harness.executor.block_id && key === 'enter') {
        enterCount++;
        // 1=首次 submit，2=§7.3 内补发；第 3 次是 leftover 补回车，模拟此时终于提交。
        if (enterCount >= 3) {
          fakeRex.setBlockProgramStatus(blockId!, { records: [{ state: 'working' }] });
          fakeRex.setBlockCapture(blockId!, 'Processing crew msg read...');
        }
      }
    };

    try {
      postUnreadAndBecomeIdle(harness, fakeRex, 'unread notice initially left in composer');
      await waitForDeliveryRecord(clock, deliveryRecords, 'executor', 'unsubmitted');
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const confirmed = await waitForDeliveryRecord(
        clock,
        deliveryRecords,
        'executor',
        'confirmed'
      );

      fakeRex.setBlockCapture(harness.executor.block_id, '> ');
      fakeRex.setBlockProgramStatus(harness.executor.block_id, { records: [{ state: 'idle' }] });
      await clock.advanceAsync(1_000);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const beforeIntervalEnd = confirmed.at + EXPECTED_REDELIVERY_INTERVAL - 1_000;
      if (clock.now() < beforeIntervalEnd) {
        await clock.advanceAsync(beforeIntervalEnd - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(1);

      const afterIntervalEnd = confirmed.at + EXPECTED_REDELIVERY_INTERVAL + 1_000;
      if (clock.now() < afterIntervalEnd) {
        await clock.advanceAsync(afterIntervalEnd - clock.now());
      }
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(2);
    } finally {
      await harness.daemon.stop();
    }
  });

  test('sendText 前重读 inbox：未读已清零则放弃投递且不写 delivery 结果', async () => {
    const fakeRex = new FakeRexAdapter();
    const clock = new FakeClock(1000);
    const harness = await createB4Harness(
      fakeRex,
      clock,
      testRoot,
      crewHome,
      'pre-send inbox reread',
      '> '
    );

    let msgSeq = 0;
    let interceptPending = true;
    const originalCapture = fakeRex.capture.bind(fakeRex);
    fakeRex.capture = async (
      session: string,
      blockId?: string,
      options?: { trim?: boolean }
    ): Promise<string> => {
      const screen = await originalCapture(session, blockId, options);
      // 在 capture 与 sendText 的竞态窗口中，成员已经自己读完消息。
      if (interceptPending && blockId === harness.executor.block_id && msgSeq > 0) {
        interceptPending = false;
        appendEvent(harness.eventsPath, {
          type: 'inbox_read',
          from: 'executor',
          up_to: msgSeq,
        });
      }
      return screen;
    };

    try {
      const msg = appendEvent(harness.eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'read by member before notice is sent',
      });
      msgSeq = msg.seq;
      fakeRex.setBlockProgramStatus(harness.executor.block_id, { records: [{ state: 'idle' }] });

      await clock.advanceAsync(2_500);
      expect(executorSendTextCount(fakeRex, harness.executor.block_id)).toBe(0);
      expect(
        readEvents(harness.eventsPath).some((e) => e.type === 'delivery' && e.handle === 'executor')
      ).toBe(false);
    } finally {
      await harness.daemon.stop();
    }
  });
});

describe('B4 Rex CLI 调用超时（D10）', () => {
  test('CliRexAdapter 的 spawnSync 带 timeout，rex 卡住时不无限阻塞', async () => {
    const timeoutFixtureDir = path.join(
      process.cwd(),
      '.tmp-test',
      `b4-rex-timeout-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    fs.mkdirSync(timeoutFixtureDir, { recursive: true });
    const fakeRexPath = path.join(timeoutFixtureDir, 'fake-rex');
    fs.writeFileSync(
      fakeRexPath,
      "#!/bin/sh\nsleep 1\nprintf '{\"sessions\":[]}\\n'\n"
    );
    fs.chmodSync(fakeRexPath, 0o755);

    try {
      // 第二个构造参数注入短 timeout，避免测试等待生产默认 10s；
      // fake rex 固定 sleep 1s，必然覆盖 spawnSync 超时路径。
      const cli = new CliRexAdapter(fakeRexPath, 50);
      const startedAt = Date.now();
      await expect(cli.listSessions()).rejects.toThrow(/timeout|timed out|ETIMEDOUT/i);
      expect(Date.now() - startedAt).toBeLessThan(900);
    } finally {
      fs.rmSync(timeoutFixtureDir, { recursive: true, force: true });
    }
  });
});
