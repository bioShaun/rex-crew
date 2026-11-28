import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FakeClock } from '../src/daemon/clock.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import {
  determineReadiness,
  checkNoticeResidual,
  type ReadinessInput,
} from '../src/daemon/readiness.js';
import {
  executeDelivery,
  retryLeftoverEnter,
  type DeliveryContext,
} from '../src/daemon/delivery.js';
import { acquireDaemonLock } from '../src/daemon/lock.js';
import { computeMissionState } from '../src/daemon/status.js';
import { MissionDaemon } from '../src/daemon/daemon.js';
import { createMissionDir, startMission } from '../src/core/mission.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import type { ConfigBundle } from '../src/core/config.js';

function emitProgramStatus(
  fakeRex: FakeRexAdapter,
  blockId: string,
  record: { state: string; msg?: string }
): void {
  fakeRex.emitEvent({
    payload: {
      event: {
        type: 'block_event',
        payload: {
          name: 'program_status_changed',
          block_id: blockId,
          payload: { record },
        },
      },
    },
  });
}

describe('Daemon投递与状态机制 (design.md §7, §12 M3)', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', 'daemon-test-' + Date.now());
  const crewHome = path.join(testRoot, '.crew');

  beforeEach(() => {
    fs.mkdirSync(crewHome, { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {}
  });

  describe('§7.2 就绪判定 (Readiness)', () => {
    test('readiness: starting - 刚启动未见过 idle 且在宽限与安静期内', () => {
      const now = 1000;
      const input: ReadinessInput = {
        hasSeenIdle: false,
        startTime: 500, // 启动 500ms
        lastOutputTime: 600, // 输出安静 400ms (< 2s)
        rexStatus: undefined,
        isBlockAlive: true,
        isLeftover: false,
      };
      const readiness = determineReadiness(input, now);
      expect(readiness).toBe('starting');
    });

    test('readiness: busy - Rex 状态为 working', () => {
      const now = 50000;
      const input: ReadinessInput = {
        hasSeenIdle: true,
        startTime: 1000,
        lastOutputTime: 49000,
        rexStatus: 'working',
        isBlockAlive: true,
        isLeftover: false,
      };
      const readiness = determineReadiness(input, now);
      expect(readiness).toBe('busy');
    });

    test('readiness: leftover - 上一条 notice 仍留在输入框底部', () => {
      const now = 50000;
      const input: ReadinessInput = {
        hasSeenIdle: true,
        startTime: 1000,
        lastOutputTime: 45000,
        rexStatus: 'idle',
        isBlockAlive: true,
        isLeftover: true,
      };
      const readiness = determineReadiness(input, now);
      expect(readiness).toBe('leftover');
    });

    test('readiness: ready - Rex 状态为 idle 或 done', () => {
      const now = 50000;
      const input1: ReadinessInput = {
        hasSeenIdle: true,
        startTime: 1000,
        lastOutputTime: 45000,
        rexStatus: 'idle',
        isBlockAlive: true,
        isLeftover: false,
      };
      expect(determineReadiness(input1, now)).toBe('ready');

      const input2: ReadinessInput = {
        hasSeenIdle: true,
        startTime: 1000,
        lastOutputTime: 45000,
        rexStatus: 'done',
        isBlockAlive: true,
        isLeftover: false,
      };
      expect(determineReadiness(input2, now)).toBe('ready');
    });

    test('readiness: 无 Rex 状态时不按输出安静兜底为 ready（本阶段仅支持上报 program_status 的 runtime）', () => {
      const now = 50000;
      const neverIdle: ReadinessInput = {
        hasSeenIdle: false,
        startTime: 1000,
        lastOutputTime: 1000,
        rexStatus: undefined,
        isBlockAlive: true,
        isLeftover: false,
      };
      expect(determineReadiness(neverIdle, now)).toBe('starting');

      const previouslyIdle: ReadinessInput = {
        hasSeenIdle: true,
        startTime: 1000,
        lastOutputTime: 46000,
        rexStatus: undefined,
        isBlockAlive: true,
        isLeftover: false,
      };
      expect(determineReadiness(previouslyIdle, now)).toBe('busy');
    });

    test('readiness: gone - block 不存在或进程已退出', () => {
      const now = 50000;
      const input: ReadinessInput = {
        hasSeenIdle: true,
        startTime: 1000,
        lastOutputTime: 45000,
        rexStatus: 'idle',
        isBlockAlive: false, // block gone
        isLeftover: false,
      };
      expect(determineReadiness(input, now)).toBe('gone');
    });

    test('checkNoticeResidual: 仅检查屏幕底部 composer_rows 行，忽略历史消息行', () => {
      const notice = '[crew] 2 new messages - run: crew msg read';
      // 场景 1: notice 出现在历史滚动区（上方），底部是清空的输入行
      const screenWithHistoryNotice = [
        'User: hello',
        `Agent: echoing ${notice}`,
        'Command finished.',
        '> ',
        '',
        '',
      ].join('\n');
      expect(checkNoticeResidual(screenWithHistoryNotice, notice, 3)).toBe(false);

      // 场景 2: notice 残留在底部输入行
      const screenWithResidual = [
        'User: hello',
        'Command finished.',
        '> ' + notice,
        '',
      ].join('\n');
      expect(checkNoticeResidual(screenWithResidual, notice, 3)).toBe(true);
    });
  });

  describe('§7.3 一次投递与三种结果 (confirmed, unsubmitted, unverified)', () => {
    test('executeDelivery: confirmed - 投递后状态变为 working 或 notice 从输入区消失', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);
      const session = 'session:1';
      const blockId = 'block:1';
      await fakeRex.newSession('crew-test', { command: ['sh'] });
      const b = await fakeRex.runBlock('crew-test', { command: ['sh'] });

      fakeRex.setBlockProgramStatus(b.blockId, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(b.blockId, '> ');

      const ctx: DeliveryContext = {
        session: 'crew-test',
        blockId: b.blockId,
        handle: 'executor',
        missionId: 'test-mission',
        rex: fakeRex,
        clock,
        submitDelay: 300,
        confirmWindow: 1500,
      };

      const notice = '[crew] 1 new messages - run: crew msg read';
      // 模拟投递后状态转变为 working
      const deliveryPromise = executeDelivery(notice, ctx);
      await clock.advanceAsync(300); // submitDelay: 发回车

      // 模拟目标 agent 收到回车并进入 working 状态
      fakeRex.setBlockProgramStatus(b.blockId, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(b.blockId, 'Running crew msg read...');

      await clock.advanceAsync(500); // 确认窗口内
      const res = await deliveryPromise;
      expect(res.result).toBe('confirmed');
    });

    test('executeDelivery: unsubmitted - notice 仍在输入框补发一次 enter，仍残留则进入 leftover', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);
      await fakeRex.newSession('crew-test', { command: ['sh'] });
      const b = await fakeRex.runBlock('crew-test', { command: ['sh'] });

      const notice = '[crew] 2 new messages - run: crew msg read';
      fakeRex.setBlockProgramStatus(b.blockId, { records: [{ state: 'idle' }] });
      // 投递前输入框为空，投递后残留 notice 且状态不变
      fakeRex.setBlockCapture(b.blockId, '> ' + notice);

      const ctx: DeliveryContext = {
        session: 'crew-test',
        blockId: b.blockId,
        handle: 'executor',
        missionId: 'test-mission',
        rex: fakeRex,
        clock,
        submitDelay: 300,
        confirmWindow: 1500,
      };

      const deliveryPromise = executeDelivery(notice, ctx);
      await clock.advanceAsync(300); // 发初回车
      await clock.advanceAsync(1500); // 确认窗口结束，发现残留，立即补发一次 enter
      await clock.advanceAsync(300); // 补发回车后的复核时间
      // 仍然残留
      const res = await deliveryPromise;
      expect(res.result).toBe('unsubmitted');
      expect(res.enterRetried).toBe(true);

      // 验证至少发了一次文本和两次 enter
      const sendKeyCalls = fakeRex.calls.filter((c) => c.method === 'sendKey' && c.args.key === 'enter');
      expect(sendKeyCalls.length).toBeGreaterThanOrEqual(2);
    });

    test('executeDelivery: unverified - 证据不明确保留积压等待下一次重试', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);
      await fakeRex.newSession('crew-test', { command: ['sh'] });
      const b = await fakeRex.runBlock('crew-test', { command: ['sh'] });

      fakeRex.setBlockProgramStatus(b.blockId, { records: [{ state: 'idle' }] });
      // 屏幕 capture 输出杂乱但没有明确 confirmed 也未残留 notice
      fakeRex.setBlockCapture(b.blockId, 'some random unparseable screen content');

      const ctx: DeliveryContext = {
        session: 'crew-test',
        blockId: b.blockId,
        handle: 'executor',
        missionId: 'test-mission',
        rex: fakeRex,
        clock,
        submitDelay: 300,
        confirmWindow: 1500,
      };

      const notice = '[crew] 3 new messages - run: crew msg read';
      const deliveryPromise = executeDelivery(notice, ctx);
      await clock.advanceAsync(300);
      await clock.advanceAsync(1500);

      const res = await deliveryPromise;
      expect(res.result).toBe('unverified');
    });
  });

  describe('§7.4 残留与重试 (Leftover & Retry)', () => {
    test('retryLeftoverEnter: leftover 期间只补回车且成功后转为 confirmed', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);
      await fakeRex.newSession('crew-test', { command: ['sh'] });
      const b = await fakeRex.runBlock('crew-test', { command: ['sh'] });

      const notice = '[crew] 1 new messages - run: crew msg read';
      fakeRex.setBlockProgramStatus(b.blockId, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(b.blockId, '> ' + notice);

      const ctx: DeliveryContext = {
        session: 'crew-test',
        blockId: b.blockId,
        handle: 'planner',
        missionId: 'test-mission',
        rex: fakeRex,
        clock,
        confirmWindow: 1500,
      };

      const retryPromise = retryLeftoverEnter(notice, ctx);
      // 模拟补回车后屏幕清理并进入 working
      fakeRex.setBlockProgramStatus(b.blockId, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(b.blockId, 'Processing read...');
      await clock.advanceAsync(500);

      const res = await retryPromise;
      expect(res.result).toBe('confirmed');
    });
  });

  describe('单实例锁与生命周期治理', () => {
    test('单实例锁: daemon.lock 防止第二个 daemon 启动', () => {
      const lockPath = path.join(testRoot, 'daemon.lock');
      fs.writeFileSync(lockPath, '');

      const lock1 = acquireDaemonLock(lockPath);
      expect(lock1).toBeDefined();

      // 第二个进程尝试获取同一个 lock 必须抛出错误
      expect(() => {
        acquireDaemonLock(lockPath);
      }).toThrow();

      // 释放后可再次获取
      lock1.release();
      const lock2 = acquireDaemonLock(lockPath);
      expect(lock2).toBeDefined();
      lock2.release();
    });

    test('成员 busy 时到达的消息在 idle 后投递恰好一次 (断言 send 次数)', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Busy Test',
          crewName: 'pair',
          goal: 'Test busy delivery queue',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const missionDir = missionRes.context.missionDir;
      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 初始设置 executor 为 busy
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(executorMember.block_id, 'Working on task...');

      // 模拟已完成初始 brief 投递的运行中成员
      appendEvent(eventsPath, {
        type: 'delivery',
        handle: 'executor',
        state: 'confirmed',
      });

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();

      // 1. 发送一条消息给 executor（此时 executor 为 working 状态）
      appendEvent(eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'Please do task A',
      });

      // 推进时间，daemon 轮询检测
      await clock.advanceAsync(600);

      // executor 此时处于 working 状态，不得调用 sendText 投递
      const sendTextBeforeIdle = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(sendTextBeforeIdle.length).toBe(0);

      // 2. executor 变为 idle 状态
      fakeRex.setBlockCapture(executorMember.block_id, '> ');
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });

      // 触发/推进时间让 daemon 捕获到状态变化并投递
      await clock.advanceAsync(1000);

      // 模拟回车确认
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(executorMember.block_id, 'Starting read...');
      await clock.advanceAsync(1000);

      const sendTextAfterIdle = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      // 断言 sendText 恰好调用了一次
      expect(sendTextAfterIdle.length).toBe(1);
      expect(sendTextAfterIdle[0].args.text).toContain('[crew]');

      await daemon.stop();
    });

    test('leftover 期间不敲第二条文本', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Leftover Test',
          crewName: 'pair',
          goal: 'Test leftover blocking text',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const missionDir = missionRes.context.missionDir;
      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 设置为 idle，准备投递
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(executorMember.block_id, '> ');

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();

      // 发送第 1 条消息
      appendEvent(eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'Message 1',
      });

      await clock.advanceAsync(600); // 触发第 1 次投递

      // 保持残留：屏幕底部始终存在 notice，状态依然为 idle
      const noticeText = fakeRex.calls.find((c) => c.method === 'sendText')?.args.text || '[crew]';
      fakeRex.setBlockCapture(executorMember.block_id, `> ${noticeText}`);

      await clock.advanceAsync(2000); // confirm 窗口结束，发现残留未提交，补发回车并标记 leftover

      // 此时又来了一条新消息
      appendEvent(eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'Message 2',
      });

      await clock.advanceAsync(3000);

      // leftover 期间不得发送第 2 条文本！
      const allSendTexts = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(allSendTexts.length).toBe(1);

      await daemon.stop();
    });

    test('msg read 清空积压后取消等待中的尝试', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Cancel Wait Test',
          crewName: 'pair',
          goal: 'Test inbox_read cancelling pending attempts',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 成员 busy
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(executorMember.block_id, 'Working...');

      // 模拟已完成初始 brief 投递的运行中成员
      appendEvent(eventsPath, {
        type: 'delivery',
        handle: 'executor',
        state: 'confirmed',
      });

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();

      const msg = appendEvent(eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'Task waiting for read',
      });

      await clock.advanceAsync(600);

      // 在 executor 转为 idle 之前，成员自己执行了 msg read，产生了 inbox_read 事件
      appendEvent(eventsPath, {
        type: 'inbox_read',
        from: 'executor',
        up_to: msg.seq,
      });

      await clock.advanceAsync(600);

      // executor 终于转为 idle
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(executorMember.block_id, '> ');

      await clock.advanceAsync(1000);

      // 因为积压已经被成员自己 read 清空，daemon 放弃投递，sendText 次数为 0
      const sendTexts = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(sendTexts.length).toBe(0);

      await daemon.stop();
    });

    test('daemon 重启后从日志恢复积压 (杀掉并重启 daemon 实例)', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Restart Recovery Test',
          crewName: 'pair',
          goal: 'Test daemon backlog recovery after restart',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 成员 busy
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(executorMember.block_id, 'Thinking...');

      // 模拟已完成初始 brief 投递
      appendEvent(eventsPath, {
        type: 'delivery',
        handle: 'executor',
        state: 'confirmed',
      });

      const daemon1 = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon1.start();

      // 发送消息
      appendEvent(eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'Pending message before crash',
      });

      await clock.advanceAsync(500);

      // 突然停止（模拟进程被杀死）
      await daemon1.stop();

      // 启动第二个 daemon 实例（模拟重启）
      const daemon2 = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon2.start();

      // 此时 executor 变成 idle，daemon2 应该能从事件日志恢复未读积压，并立即向 executor 投递 notice！
      fakeRex.setBlockCapture(executorMember.block_id, '> ');
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });

      await clock.advanceAsync(1000);

      const sendTexts = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(sendTexts.length).toBe(1);
      expect(sendTexts[0].args.text).toContain('[crew]');

      await daemon2.stop();
    });

    test('首次 ready (无未读消息) 投递 brief notice 且仅投递一次', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Brief Test',
          crewName: 'pair',
          goal: 'Test brief notice delivery',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(executorMember.block_id, '> ');

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();
      await clock.advanceAsync(600);

      const sendTexts = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(sendTexts.length).toBe(1);
      expect(sendTexts[0].args.text).toBe(
        `[crew] you are @executor in mission ${missionRes.context.id} - run: crew brief`
      );

      // 模拟已确认并返回 idle
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      await clock.advanceAsync(1000);
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(executorMember.block_id, '> ');
      await clock.advanceAsync(2000);

      const sendTextsAfter = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(sendTextsAfter.length).toBe(1); // 不会重复投递

      await daemon.stop();
    });

    test('首次 ready 且已有未读消息时，先投递 brief notice，确认后下一次 ready 投递未读 notice', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Brief and Unread Test',
          crewName: 'pair',
          goal: 'Test brief then unread',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 成员 busy 且有未读消息
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(executorMember.block_id, 'Working...');

      appendEvent(eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'Pending task',
      });

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();
      await clock.advanceAsync(600);

      // 首次变为 idle
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(executorMember.block_id, '> ');
      await clock.advanceAsync(350);

      // 第一条应当是 brief notice
      const calls1 = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(calls1.length).toBe(1);
      expect(calls1[0].args.text).toContain('run: crew brief');

      // 模拟 brief 确认并执行
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      await clock.advanceAsync(1000);

      // 成员读完 brief 重新 idle
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(executorMember.block_id, '> ');
      await clock.advanceAsync(1000);

      // 第二条应当是未读消息提示
      const calls2 = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(calls2.length).toBe(2);
      expect(calls2[1].args.text).toBe('[crew] 1 new messages - run: crew msg read');

      await daemon.stop();
    });

    test('events.ndjson 已有 delivery: confirmed 时重启 daemon 不重复投递 brief notice', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Restart Dedupe Test',
          crewName: 'pair',
          goal: 'Test deduplication on restart',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 预写入 confirmed delivery
      appendEvent(eventsPath, {
        type: 'delivery',
        handle: 'executor',
        state: 'confirmed',
      });

      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(executorMember.block_id, '> ');

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();
      await clock.advanceAsync(1000);

      const sendTexts = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(sendTexts.length).toBe(0);

      await daemon.stop();
    });

    test('program_status_changed 真实载荷格式能触发 handleRexEvent 实时刷新状态', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Event Payload Test',
          crewName: 'pair',
          goal: 'Test real Rex event payload parsing',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 初始为 working
      fakeRex.setBlockProgramStatus(executorMember.block_id, { records: [{ state: 'working' }] });
      fakeRex.setBlockCapture(executorMember.block_id, 'Running...');

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();
      await clock.advanceAsync(500);

      // 模拟真实 Rex 事件结构：ev.payload.event.payload.name === 'program_status_changed'
      emitProgramStatus(fakeRex, executorMember.block_id, { state: 'idle' });

      await clock.advanceAsync(500);

      const sendTexts = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(sendTexts.length).toBe(1);
      expect(sendTexts[0].args.text).toContain('run: crew brief');

      await daemon.stop();
    });
  });

  describe('Todo 4 additions (member_status throttling, composer_rows, left member isolation)', () => {
    test('member_status 写入、去重与 5000ms msg 节流规则', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Status Throttle Test',
          crewName: 'pair',
          goal: 'Test member_status persistence and throttling',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const plannerMember = roster.members.find((m: any) => m.handle === 'planner');

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();

      // 1. 触发 program_status_changed: working, msg: 'step 1' -> 立即写入
      emitProgramStatus(fakeRex, plannerMember.block_id, { state: 'working', msg: 'step 1' });

      let events = readEvents(eventsPath);
      let statusEvs = events.filter((e) => e.type === 'member_status');
      expect(statusEvs.length).toBe(1);
      expect(statusEvs[0].state).toBe('working');
      expect(statusEvs[0].msg).toBe('step 1');

      // 2. 2000ms 后同状态不同 msg (step 2) -> 处于 5000ms 节流窗口内，不写入
      await clock.advanceAsync(2000);
      emitProgramStatus(fakeRex, plannerMember.block_id, { state: 'working', msg: 'step 2' });

      events = readEvents(eventsPath);
      statusEvs = events.filter((e) => e.type === 'member_status');
      expect(statusEvs.length).toBe(1);

      // 3. 超过 5000ms (再推进 4000ms，总计 6000ms)，同状态不同 msg (step 3) -> 写入
      await clock.advanceAsync(4000);
      emitProgramStatus(fakeRex, plannerMember.block_id, { state: 'working', msg: 'step 3' });

      events = readEvents(eventsPath);
      statusEvs = events.filter((e) => e.type === 'member_status');
      expect(statusEvs.length).toBe(2);
      expect(statusEvs[1].msg).toBe('step 3');

      // 4. state: 'failed' 关键状态 -> 立即写入无需等待节流
      emitProgramStatus(fakeRex, plannerMember.block_id, { state: 'failed', msg: 'Process crashed' });

      events = readEvents(eventsPath);
      statusEvs = events.filter((e) => e.type === 'member_status');
      expect(statusEvs.length).toBe(3);
      expect(statusEvs[2].state).toBe('failed');

      await daemon.stop();
    });

    test('daemon 从 ConfigBundle.runtimes 读取 composer_rows', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Config Rows Test',
          crewName: 'pair',
          goal: 'Test custom composer_rows in daemon',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const configBundle: ConfigBundle = {
        roles: new Map(),
        crews: new Map(),
        runtimes: {
          pi: { command: 'bash', composer_rows: 2, queues_input_mid_turn: true },
          devin: { command: 'bash', composer_rows: 4 },
        },
      };

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
        config: configBundle,
      });

      await daemon.start();

      const internalMembers = (daemon as any).members as Map<string, any>;
      const planner = internalMembers.get('planner');
      expect(planner.composerRows).toBe(2);

      await daemon.stop();
    });

    test('daemon 跳过 left 成员不再投递消息且不阻塞 mission_state 计算', async () => {
      const fakeRex = new FakeRexAdapter();
      const clock = new FakeClock(1000);

      const missionRes = await startMission(
        {
          title: 'Left Member Test',
          crewName: 'pair',
          goal: 'Test left member skipping',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const eventsPath = missionRes.context.eventsPath;
      const rosterPath = missionRes.context.rosterPath;
      const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');
      const plannerMember = roster.members.find((m: any) => m.handle === 'planner');

      // 设置 planner 为 idle
      fakeRex.setBlockProgramStatus(plannerMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(plannerMember.block_id, '> ');

      // 设置 executor 已离开 (写入 member_left 事件并在 roster 中标记 left: true)
      appendEvent(eventsPath, {
        type: 'member_left',
        handle: 'executor',
        block_id: executorMember.block_id,
        reason: 'removed',
      });
      executorMember.left = true;
      fs.writeFileSync(rosterPath, JSON.stringify(roster, null, 2));

      const daemon = new MissionDaemon({
        missionId: missionRes.context.id,
        cwd: testRoot,
        crewHome,
        rex: fakeRex,
        clock,
      });

      await daemon.start();

      // 向已离开的 executor 发送一条消息
      appendEvent(eventsPath, {
        type: 'message',
        from: 'human',
        to: ['executor'],
        body: 'Message to departed member',
      });

      await clock.advanceAsync(35000);

      // daemon 不得向 executor 发起任何投递
      const executorSends = fakeRex.calls.filter(
        (c) => c.method === 'sendText' && c.args.blockId === executorMember.block_id
      );
      expect(executorSends.length).toBe(0);

      // 全员 idle 30s 后 (跳过了 executor 的未读)，应当正常流转至 settled
      const latestEvents = readEvents(eventsPath);
      const stateEvs = latestEvents.filter((e) => e.type === 'mission_state');
      expect(stateEvs.some((e) => e.state === 'settled')).toBe(true);

      await daemon.stop();
    });
  });

  describe('§8.2 Mission 状态计算', () => {
    test('computeMissionState 优先级规则: needs_you > failed > working > settled > ended', () => {
      const now = 100000;

      // 1. 有未回答 question -> needs_you
      expect(
        computeMissionState({
          hasUnansweredQuestions: true,
          hasWaitingApprovals: false,
          hasFailedMembers: true,
          hasBusyMembers: true,
          hasUnreadMessages: true,
          allMembersIdleSince: null,
          hasRunningMembers: true,
          now,
        })
      ).toBe('needs_you');

      // 2. 无 question 但有成员挂掉 -> failed
      expect(
        computeMissionState({
          hasUnansweredQuestions: false,
          hasWaitingApprovals: false,
          hasFailedMembers: true,
          hasBusyMembers: true,
          hasUnreadMessages: true,
          allMembersIdleSince: null,
          hasRunningMembers: true,
          now,
        })
      ).toBe('failed');

      // 3. 有成员 busy 或有未读 -> working
      expect(
        computeMissionState({
          hasUnansweredQuestions: false,
          hasWaitingApprovals: false,
          hasFailedMembers: false,
          hasBusyMembers: true,
          hasUnreadMessages: false,
          allMembersIdleSince: null,
          hasRunningMembers: true,
          now,
        })
      ).toBe('working');

      expect(
        computeMissionState({
          hasUnansweredQuestions: false,
          hasWaitingApprovals: false,
          hasFailedMembers: false,
          hasBusyMembers: false,
          hasUnreadMessages: true,
          allMembersIdleSince: null,
          hasRunningMembers: true,
          now,
        })
      ).toBe('working');

      // 4. 全员 idle 满 30s 且无未读无 question -> settled
      expect(
        computeMissionState({
          hasUnansweredQuestions: false,
          hasWaitingApprovals: false,
          hasFailedMembers: false,
          hasBusyMembers: false,
          hasUnreadMessages: false,
          allMembersIdleSince: now - 31000,
          hasRunningMembers: true,
          now,
        })
      ).toBe('settled');

      // 5. 没有运行中的成员 -> ended
      expect(
        computeMissionState({
          hasUnansweredQuestions: false,
          hasWaitingApprovals: false,
          hasFailedMembers: false,
          hasBusyMembers: false,
          hasUnreadMessages: false,
          allMembersIdleSince: null,
          hasRunningMembers: false,
          now,
        })
      ).toBe('ended');
    });
  });

  describe('审计回归: notice 残留识别', () => {
    test('底部输入框里的无关 [crew] 草稿不算上一条 notice 残留', () => {
      const notice = '[crew] 2 new messages - run: crew msg read';
      const screen = [
        'previous output',
        '> [crew] 这是人正在输入的无关草稿',
        '',
        '',
      ].join('\n');
      expect(checkNoticeResidual(screen, notice, 3)).toBe(false);
    });

    test('notice 在终端软换行后仍能识别为残留', () => {
      const notice = '[crew] 2 new messages - run: crew msg read';
      const screen = [
        'previous output',
        '> [crew] 2 new messages - run: crew',
        ' msg read',
        '',
      ].join('\n');
      expect(checkNoticeResidual(screen, notice, 3)).toBe(true);
    });
  });

});
