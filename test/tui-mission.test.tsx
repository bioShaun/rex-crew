import { describe, it, expect, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { MissionApp } from '../src/tui/runner.js';
import { createMissionDir } from '../src/core/mission.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { main } from '../src/cli/cli-impl.js';

const tick = (ms: number = 25) => new Promise((resolve) => setTimeout(resolve, ms));

describe('M4 Console TUI 真实 Mission 对接集成测试 (design.md §9, §12)', () => {
  const tmpRoot = path.join(process.cwd(), '.tmp-test', `tui-integ-${Date.now()}`);

  it('MissionApp 不因 Rex 状态更新重读挂载时的磁盘快照', async () => {
    const ctx = createMissionDir({
      title: 'Rex 状态刷新',
      crewName: 'pair',
      goal: '验证实时状态刷新不重复读盘',
      crewHome: tmpRoot,
    });
    const fakeRex = new FakeRexAdapter();
    const { blockId } = await fakeRex.newSession(`crew-${ctx.id}`, { command: ['sh'] });
    const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
    roster.members[0].block_id = blockId;
    fs.writeFileSync(ctx.rosterPath, JSON.stringify(roster));

    const readFile = spyOn(fs, 'readFileSync');
    const stat = spyOn(fs, 'statSync');
    const missionReads = () => readFile.mock.calls.map(([file]) => file).filter(
      (file) => file === ctx.missionJsonPath || file === ctx.rosterPath || file === ctx.eventsPath
    );
    const watchedStats = () => stat.mock.calls.map(([file]) => file).filter(
      (file) => file === ctx.eventsPath || file === ctx.rosterPath
    );

    try {
      const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
      try {
        expect(missionReads()).toEqual([ctx.missionJsonPath, ctx.rosterPath, ctx.eventsPath]);
        expect(watchedStats()).toEqual([ctx.eventsPath, ctx.rosterPath]);
        readFile.mockClear();
        stat.mockClear();

        const reactEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
        const previousActEnvironment = reactEnv.IS_REACT_ACT_ENVIRONMENT;
        reactEnv.IS_REACT_ACT_ENVIRONMENT = true;
        try {
          await React.act(() => {
            fakeRex.setBlockProgramStatus(blockId, { state: 'working', msg: 'live check', app: 'pi' });
          });
        } finally {
          if (previousActEnvironment === undefined) delete reactEnv.IS_REACT_ACT_ENVIRONMENT;
          else reactEnv.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
        }

        expect(lastFrame()).toContain('live check');
        expect({ reads: missionReads(), stats: watchedStats() }).toEqual({ reads: [], stats: [] });
      } finally {
        unmount();
      }
    } finally {
      stat.mockRestore();
      readFile.mockRestore();
    }
  });

  it('MissionApp 从磁盘读取 mission、roster 与 events 并支持双向事件同步', async () => {
    // 1. 初始化一个真实的 mission 目录
    const ctx = createMissionDir({
      title: 'TUI集成测试任务',
      crewName: 'pair',
      goal: '验证控制台与磁盘事件双向打通',
      crewHome: tmpRoot,
    });

    // 写入一个初始 question
    appendEvent(ctx.eventsPath, {
      type: 'question',
      from: 'planner',
      qid: 10,
      body: '请选择集成测试模式',
      choices: ['快速', '完整'],
    });

    const fakeRex = new FakeRexAdapter();
    const sessionRes = await fakeRex.newSession(`crew-${ctx.id}`, { command: ['sh'] });

    // 更新 roster 中的 block_id
    const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
    roster.members[0].block_id = sessionRes.blockId;
    fs.writeFileSync(ctx.rosterPath, JSON.stringify(roster, null, 2));

    // 2. 渲染 MissionApp
    const { stdin, lastFrame, unmount } = render(
      <MissionApp context={ctx} rex={fakeRex} />
    );

    await tick(50);
    const frame1 = lastFrame() || '';
    expect(frame1).toContain('TUI集成测试任务');
    expect(frame1).toContain('planner');
    expect(frame1).toContain('executor');
    expect(frame1).toContain('请选择集成测试模式');

    // 3. 模拟后台进程向 events.ndjson 追加新消息（测试日志尾随）
    appendEvent(ctx.eventsPath, {
      type: 'message',
      from: 'executor',
      to: ['planner'],
      body: '已收到工单，开始初始化',
    });

    // 等待轮询周期
    await tick(350);
    const frame2 = lastFrame() || '';
    expect(frame2).toContain('已收到工单，开始初始化');

    // 4. 模拟 Rex 状态变更事件推送 (program_status_changed)
    // #25 后状态事件不再产生临时 feed 行，实时状态只体现在成员卡片；
    // 卡片宽度有限会截断长 msg，这里用短消息断言卡片更新。
    fakeRex.setBlockProgramStatus(sessionRes.blockId, {
      state: 'working',
      msg: 'integration check',
      app: 'pi',
    });
    await tick(50);
    const frame3 = lastFrame() || '';
    expect(frame3).toContain('integration check');

    // 5. 模拟人类在控制台回答问题并写入 events.ndjson
    stdin.write('/a 1 附注测试');
    await tick(20);
    stdin.write('\r');
    await tick(50);

    // 验证 events.ndjson 中已写入 answer 事件
    const eventsAfter = readEvents(ctx.eventsPath);
    const answerEv = eventsAfter.find((e) => e.type === 'answer');
    expect(answerEv).toBeDefined();
    expect(answerEv?.choice).toBe('快速');
    expect(answerEv?.note).toBe('附注测试');

    // 6. 模拟人类在控制台向全员发送消息
    stdin.write('人类发送全员协同广播通知');
    await tick(20);
    stdin.write('\r');
    await tick(50);

    const eventsAfterMsg = readEvents(ctx.eventsPath);
    const humanMsg = eventsAfterMsg.find(
      (e) => e.type === 'message' && e.body === '人类发送全员协同广播通知'
    );
    expect(humanMsg).toBeDefined();
    expect(humanMsg?.from).toBe('human');

    unmount();
  });

  it('MissionApp 支持挂载后异步写入 roster.json 且 Rex 状态事件不阻塞后续日志消息', async () => {
    const ctx = createMissionDir({
      title: '异步花名册同步测试',
      crewName: 'pair',
      goal: '验证启动时序与 seq 隔离',
      crewHome: tmpRoot,
      skipMemberJoinedEvents: true,
    });

    // 模拟 mission start 第 3 步先拉起 TUI，此时 roster.json 为空
    fs.writeFileSync(ctx.rosterPath, JSON.stringify({ members: [] }, null, 2));

    const fakeRex = new FakeRexAdapter();
    const sessionRes = await fakeRex.newSession(`crew-${ctx.id}`, { command: ['sh'] });

    const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
    await tick(50);
    expect(lastFrame() || '').toContain('0 名成员');

    // 第 5 步：写入成员和 roster.json
    const blockPlanner = await fakeRex.runBlock(sessionRes.sessionId, { label: 'planner', command: ['pi'] });
    const blockExecutor = await fakeRex.runBlock(sessionRes.sessionId, { label: 'executor', command: ['devin'] });
    const ev1 = appendEvent(ctx.eventsPath, {
      type: 'member_joined',
      handle: 'planner',
      role: 'Planner',
      runtime: 'pi',
      block_id: blockPlanner.blockId,
    });
    const ev2 = appendEvent(ctx.eventsPath, {
      type: 'member_joined',
      handle: 'executor',
      role: 'Executor',
      runtime: 'devin',
      block_id: blockExecutor.blockId,
    });
    fs.writeFileSync(
      ctx.rosterPath,
      JSON.stringify(
        {
          members: [
            { handle: 'planner', role: 'Planner', runtime: 'pi', block_id: blockPlanner.blockId, joined_seq: ev1.seq },
            { handle: 'executor', role: 'Executor', runtime: 'devin', block_id: blockExecutor.blockId, joined_seq: ev2.seq },
          ],
        },
        null,
        2
      )
    );

    await tick(350);
    const frameSynced = lastFrame() || '';
    expect(frameSynced).toContain('2 名成员');
    expect(frameSynced).toContain('planner');
    expect(frameSynced).toContain('executor');

    // 连续推送多次 Rex 状态变化事件，不应污染 events.ndjson 的 lastProcessedSeq
    fakeRex.setBlockProgramStatus(blockPlanner.blockId, { state: 'working', msg: 'Step 1', app: 'pi' });
    fakeRex.setBlockProgramStatus(blockPlanner.blockId, { state: 'idle', msg: 'Ready 1', app: 'pi' });
    fakeRex.setBlockProgramStatus(blockExecutor.blockId, { state: 'working', msg: 'Step 2', app: 'devin' });
    await tick(50);

    // 随后写入一条真实的 events.ndjson 消息（seq 仅比 ev2 大 1）
    appendEvent(ctx.eventsPath, {
      type: 'message',
      from: 'planner',
      to: ['executor'],
      body: '不会被Rex事件顶掉的真实消息',
    });

    await tick(350);
    expect(lastFrame() || '').toContain('不会被Rex事件顶掉的真实消息');

    unmount();
  });

  it('MissionApp 中带 exit_evidence 的 daemon failed 优先于 stale live idle', async () => {
    const ctx = createMissionDir({
      title: 'TUI failed 优先级测试',
      crewName: 'pair',
      goal: '验证 stale live idle 不覆盖 daemon failed',
      crewHome: tmpRoot,
    });

    const fakeRex = new FakeRexAdapter();
    const sessionRes = await fakeRex.newSession(`crew-${ctx.id}`, { command: ['sh'] });
    const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
    roster.members[0].block_id = sessionRes.blockId;
    fs.writeFileSync(ctx.rosterPath, JSON.stringify(roster, null, 2));

    const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
    await tick(50);

    // 先收到 Rex live idle；随后 daemon 依据退出证据写 failed。失败态必须优先。
    fakeRex.setBlockProgramStatus(sessionRes.blockId, {
      state: 'idle',
      msg: 'stale live idle',
      app: 'pi',
    });
    await tick(50);
    expect(lastFrame() || '').toContain('stale live idle');

    appendEvent(ctx.eventsPath, {
      type: 'member_status',
      handle: 'planner',
      state: 'failed',
      msg: 'Member process exited; evidence=process_last_exit',
      source: 'poll',
      exit_evidence: 'process_last_exit',
      exit_code: 7,
    });
    await tick(350);

    const frame = lastFrame() || '';
    expect(frame).toContain('failed');
    // Feed 中可以保留历史 live 状态行；关键是 RoleCard 不得再显示 “idle · stale ...”。
    expect(frame).not.toContain('idle · stale live idle');

    unmount();
  });

  it('CLI crew tui 在任务不存在时返回引用错误退出码 2', async () => {
    const code = await main(['tui', 'non-existent-mission-id-999999']);
    expect(code).toBe(2);
  });
});
