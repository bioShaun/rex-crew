import { describe, it, expect } from 'bun:test';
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
    fakeRex.setBlockProgramStatus(sessionRes.blockId, {
      state: 'working',
      msg: 'Running integration check',
      app: 'pi',
    });
    await tick(50);
    const frame3 = lastFrame() || '';
    expect(frame3).toContain('Running integration check');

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

  it('CLI crew tui 在任务不存在时返回错误退出码 1', async () => {
    const code = await main(['tui', 'non-existent-mission-id-999999']);
    expect(code).toBe(1);
  });
});
