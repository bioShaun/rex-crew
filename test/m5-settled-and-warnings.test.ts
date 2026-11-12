import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FakeClock } from '../src/daemon/clock.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { MissionDaemon } from '../src/daemon/daemon.js';
import {
  createMissionDir,
  startMission,
  showMission,
  extractMissionWarnings,
  type MissionWarning,
} from '../src/core/mission.js';
import { appendEvent, readEvents, type CrewEvent } from '../src/core/events.js';
import { main } from '../src/cli/cli-impl.js';

describe('M5 交付项 1 & 2: Settled 状态与 RECENT WARNINGS (design.md §8.2, §12)', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', 'm5-test-' + Date.now());
  const crewHome = path.join(testRoot, '.crew');

  beforeEach(() => {
    fs.mkdirSync(crewHome, { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {}
  });

  describe('1. Mission 状态计算与 settled 机制 (时钟驱动)', () => {
    test('全员空闲 30s 后出现 settled，任何新消息都会打破它', async () => {
      const clock = new FakeClock(1000);
      const fakeRex = new FakeRexAdapter();

      // 启动 pair mission (planner + executor)
      const missionRes = await startMission(
        {
          title: 'Settled Test',
          crewName: 'pair',
          goal: 'Verify settled state and wakeups',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      const eventsPath = missionRes.context.eventsPath;
      const roster = JSON.parse(fs.readFileSync(missionRes.context.rosterPath, 'utf-8'));
      const plannerMember = roster.members.find((m: any) => m.handle === 'planner');
      const executorMember = roster.members.find((m: any) => m.handle === 'executor');

      // 初始化两位成员在 Rex 中均处于空闲状态 (idle)
      fakeRex.setBlockProgramStatus(plannerMember.block_id, { records: [{ state: 'idle' }] });
      fakeRex.setBlockCapture(plannerMember.block_id, '> ');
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

      // 1. 初始 tick: 全员刚刚 idle，空闲未满 30s，状态应为 working
      const eventsInitial = readEvents(eventsPath);
      const initialStates = eventsInitial.filter((e) => e.type === 'mission_state');
      expect(initialStates[initialStates.length - 1]?.state).toBe('working');

      // 2. 推进 15s (未满 30s)，状态仍然保持 working
      await clock.advanceAsync(15000);
      const events15s = readEvents(eventsPath);
      const state15s = events15s.filter((e) => e.type === 'mission_state');
      expect(state15s[state15s.length - 1]?.state).toBe('working');

      // 3. 再推进 15s (累计满 30s 空闲)，daemon 自动切入 settled
      await clock.advanceAsync(15000);
      const events30s = readEvents(eventsPath);
      const state30s = events30s.filter((e) => e.type === 'mission_state');
      expect(state30s[state30s.length - 1]?.state).toBe('settled');

      // 4. 在 settled 状态下，追加一条新消息 (打破 settled)
      const newMsg = appendEvent(eventsPath, {
        type: 'message',
        from: 'human',
        to: ['executor'],
        body: 'New task for executor',
      });

      // 时钟推进 500ms 触发轮询检测
      await clock.advanceAsync(500);

      // 验证 settled 被新消息打破，状态切回 working
      const eventsAfterMsg = readEvents(eventsPath);
      const stateAfterMsg = eventsAfterMsg.filter((e) => e.type === 'mission_state');
      expect(stateAfterMsg[stateAfterMsg.length - 1]?.state).toBe('working');

      // 5. executor 读取消息，未读积压清空
      appendEvent(eventsPath, {
        type: 'inbox_read',
        from: 'executor',
        up_to: newMsg.seq,
      });

      await clock.advanceAsync(500);

      // 全员再次进入 idle，但空闲时间必须重新累计 30s！推进 20s 仍然不能是 settled
      await clock.advanceAsync(20000);
      const events20sAfterRead = readEvents(eventsPath);
      const state20s = events20sAfterRead.filter((e) => e.type === 'mission_state');
      expect(state20s[state20s.length - 1]?.state).toBe('working');

      // 再推进 12s (读完投递对账后累计满 30s 空闲)，重新进入 settled
      await clock.advanceAsync(12000);
      const eventsSettledAgain = readEvents(eventsPath);
      const stateSettledAgain = eventsSettledAgain.filter((e) => e.type === 'mission_state');
      expect(stateSettledAgain[stateSettledAgain.length - 1]?.state).toBe('settled');

      // 6. 追加提问 (question) 同样打破 settled 并进入 needs_you
      appendEvent(eventsPath, {
        type: 'question',
        from: 'executor',
        body: 'Need approval on plan',
        choices: ['Approve', 'Reject'],
      });

      await clock.advanceAsync(500);

      const eventsQuestion = readEvents(eventsPath);
      const stateQuestion = eventsQuestion.filter((e) => e.type === 'mission_state');
      expect(stateQuestion[stateQuestion.length - 1]?.state).toBe('needs_you');

      await daemon.stop();
    });
  });

  describe('2. mission show 显示 RECENT WARNINGS (从事件日志汇总)', () => {
    test('extractMissionWarnings 从事件日志汇总各类告警 (unsubmitted, stuck, leftover, failed)', () => {
      const mockEvents: any[] = [
        { seq: 1, ts: '2026-11-13T01:00:00.000Z', type: 'mission_started' },
        { seq: 2, ts: '2026-11-13T01:00:01.000Z', type: 'delivery', handle: 'executor', state: 'confirmed' },
        { seq: 3, ts: '2026-11-13T01:00:05.000Z', type: 'delivery', handle: 'executor', state: 'unsubmitted' },
        { seq: 4, ts: '2026-11-13T01:00:10.000Z', type: 'delivery', handle: 'planner', state: 'stuck', reason: 'Unread message hold timeout' },
        { seq: 5, ts: '2026-11-13T01:00:15.000Z', type: 'member_status', handle: 'executor', state: 'failed', msg: 'Process crashed with exit code 1' },
      ];

      const warnings = extractMissionWarnings(mockEvents);
      expect(warnings.length).toBe(3);

      // 检查 unsubmitted 警告
      const unsubmittedWarn = warnings.find((w) => w.handle === 'executor' && w.type === 'unsubmitted');
      expect(unsubmittedWarn).toBeDefined();
      expect(unsubmittedWarn?.message).toContain('unsubmitted');

      // 检查 stuck 警告
      const stuckWarn = warnings.find((w) => w.handle === 'planner' && w.type === 'stuck');
      expect(stuckWarn).toBeDefined();
      expect(stuckWarn?.message).toContain('Unread message hold timeout');

      // 检查 failed 成员状态警告
      const failedWarn = warnings.find((w) => w.handle === 'executor' && w.type === 'member_failed');
      expect(failedWarn).toBeDefined();
      expect(failedWarn?.message).toContain('Process crashed');
    });

    test('showMission 返回的 detail 包含 warnings 汇总', async () => {
      const missionRes = createMissionDir({
        title: 'Warning Detail Test',
        crewName: 'pair',
        goal: 'test warnings',
        cwd: testRoot,
        crewHome,
      });

      appendEvent(missionRes.eventsPath, {
        type: 'delivery',
        handle: 'executor',
        state: 'unsubmitted',
      });
      appendEvent(missionRes.eventsPath, {
        type: 'delivery',
        handle: 'planner',
        state: 'stuck',
        reason: 'Hold timeout',
      });

      const detail = await showMission(missionRes.id, { crewHome, cwd: testRoot });
      expect(detail.warnings).toBeDefined();
      expect(detail.warnings!.length).toBe(2);
      expect(detail.warnings![0].handle).toBe('executor');
      expect(detail.warnings![1].handle).toBe('planner');
    });

    test('CLI crew mission show 在控制台友好展示 RECENT WARNINGS 区块', async () => {
      const fakeRex = new FakeRexAdapter();
      const missionRes = await startMission(
        {
          title: 'CLI Show Warnings Test',
          crewName: 'pair',
          goal: 'test cli output for warnings',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      appendEvent(missionRes.context.eventsPath, {
        type: 'delivery',
        handle: 'executor',
        state: 'unsubmitted',
      });
      appendEvent(missionRes.context.eventsPath, {
        type: 'delivery',
        handle: 'planner',
        state: 'stuck',
        reason: 'Unread message hold timeout',
      });

      let logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: any[]) => logs.push(args.map(String).join(' '));

      try {
        process.env.CREW_HOME = crewHome;
        const code = await main(['mission', 'show', missionRes.context.id], fakeRex);
        expect(code).toBe(0);

        const output = logs.join('\n');
        expect(output).toContain('RECENT WARNINGS:');
        expect(output).toContain('@executor');
        expect(output).toContain('unsubmitted');
        expect(output).toContain('@planner');
        expect(output).toContain('stuck');
      } finally {
        console.log = origLog;
        delete process.env.CREW_HOME;
      }
    });

    test('CLI crew mission show 当无警告时友好提示 (None)', async () => {
      const fakeRex = new FakeRexAdapter();
      const missionRes = await startMission(
        {
          title: 'Clean Mission Test',
          crewName: 'pair',
          goal: 'no warnings',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      );

      let logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: any[]) => logs.push(args.map(String).join(' '));

      try {
        process.env.CREW_HOME = crewHome;
        const code = await main(['mission', 'show', missionRes.context.id], fakeRex);
        expect(code).toBe(0);

        const output = logs.join('\n');
        expect(output).toContain('RECENT WARNINGS:');
        expect(output).toContain('None');
      } finally {
        console.log = origLog;
        delete process.env.CREW_HOME;
      }
    });
  });
});
