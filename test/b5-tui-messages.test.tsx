import { describe, it, expect, mock, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import React from 'react';
import { render, cleanup } from 'ink-testing-library';
import { App } from '../src/tui/App.js';
import { MissionApp } from '../src/tui/runner.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import { createMissionDir } from '../src/core/mission.js';
import { main } from '../src/cli/cli-impl.js';
import type { FeedItem, Member } from '../src/tui/types.js';
import type { MissionContext } from '../src/core/mission.js';

const tick = (ms: number = 25) => new Promise((resolve) => setTimeout(resolve, ms));

const testMembers: Member[] = [
  {
    handle: 'planner',
    role: '规划任务',
    runtime: 'pi',
    block: 'block-001',
    state: 'idle',
    msg: 'ready',
    unread: 0,
    delivery: 'idle',
  },
  {
    handle: 'executor',
    role: '工单实施',
    runtime: 'devin',
    block: 'block-002',
    state: 'working',
    msg: 'Thinking',
    unread: 0,
    delivery: 'idle',
  },
];

afterEach(() => {
  cleanup();
});

async function withTempMissionFixture(
  prefix: string,
  opts: {
    id: string;
    title: string;
    rexSessionId: string;
    members: Array<{ handle: string; role: string; runtime: string; block_id: string; left?: boolean }>;
    initialEventsJsonl?: string;
  },
  fn: (ctx: MissionContext) => Promise<void>
): Promise<void> {
  const testDir = path.join(process.cwd(), '.tmp-test', `${prefix}-${Date.now()}-${Math.floor(Math.random() * 100000)}`);
  fs.mkdirSync(testDir, { recursive: true });
  const missionJsonPath = path.join(testDir, 'mission.json');
  const rosterPath = path.join(testDir, 'roster.json');
  const eventsPath = path.join(testDir, 'events.ndjson');
  fs.writeFileSync(
    missionJsonPath,
    JSON.stringify({ id: opts.id, title: opts.title, rex_session_id: opts.rexSessionId })
  );
  fs.writeFileSync(rosterPath, JSON.stringify({ members: opts.members }));
  fs.writeFileSync(eventsPath, opts.initialEventsJsonl ?? '');

  const ctx: MissionContext = {
    id: opts.id,
    missionDir: testDir,
    missionJsonPath,
    rosterPath,
    eventsPath,
    daemonLockPath: path.join(testDir, 'daemon.lock'),
    goalPath: path.join(testDir, 'goal.md'),
    membersDir: path.join(testDir, 'members'),
    artifactsDir: path.join(testDir, 'artifacts'),
    title: opts.title,
    cwd: testDir,
  };

  try {
    await fn(ctx);
  } finally {
    cleanup();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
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

describe('B5 TUI/消息小修 (#9, #11, #25, N8; D8, D9)', () => {
  describe('A. 状态事件不进 Feed (#25)', () => {
    it('inbox_read 事件（初始与追加）不进入 Feed', async () => {
      const fakeRex = new FakeRexAdapter();
      const sessionRes = await fakeRex.newSession('sess-b5-inbox', { window: 'main', command: ['bash'] });

      await withTempMissionFixture(
        'b5-inbox-read',
        {
          id: 'b5-inbox-m1',
          title: '信号事件过滤',
          rexSessionId: 'sess-b5-inbox',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: sessionRes.blockId }],
        },
        async (ctx) => {
          // 挂载前已存在的 inbox_read
          appendEvent(ctx.eventsPath, {
            type: 'message',
            from: 'planner',
            to: [],
            body: '一条真实消息',
          });
          appendEvent(ctx.eventsPath, {
            type: 'inbox_read',
            from: 'planner',
            up_to: 1,
          });

          const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
          try {
            await tick(60);
            let frame = lastFrame() || '';
            expect(frame).toContain('一条真实消息');
            expect(frame).not.toContain('已读收件箱');
            expect(frame).not.toContain('inbox_read');

            // 挂载后追加的 inbox_read 同样不进 Feed
            appendEvent(ctx.eventsPath, {
              type: 'inbox_read',
              from: 'planner',
              up_to: 2,
            });
            await tick(400);
            frame = lastFrame() || '';
            expect(frame).not.toContain('已读收件箱');
            expect(frame).not.toContain('inbox_read');
          } finally {
            unmount();
          }
        }
      );
    });

    it('program_status_changed 不产生临时 feed 行，但成员卡片仍实时更新', async () => {
      const fakeRex = new FakeRexAdapter();
      const sessionRes = await fakeRex.newSession('sess-b5-psc', { window: 'main', command: ['bash'] });
      const blockId = sessionRes.blockId;

      await withTempMissionFixture(
        'b5-psc-feed',
        {
          id: 'b5-psc-m1',
          title: 'program_status 过滤',
          rexSessionId: 'sess-b5-psc',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: blockId }],
        },
        async (ctx) => {
          const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
          try {
            await tick(60);

            fakeRex.setBlockProgramStatus(blockId, {
              state: 'working',
              msg: 'Step-X-live',
              app: 'pi',
            });
            await tick(60);

            const frame = lastFrame() || '';
            // 成员卡片仍展示实时状态（保留 live 更新）
            expect(frame).toContain('Step-X-live');
            // 但不产生 “…<block 尾4位> → state msg” 临时 feed 行
            expect(frame).not.toContain(`…${blockId.slice(-4)} →`);
          } finally {
            unmount();
          }
        }
      );
    });

    it('已 left 成员 block 的 program_status_changed 不产生临时 feed 行（#25 一并修复）', async () => {
      const fakeRex = new FakeRexAdapter();
      const sessionRes = await fakeRex.newSession('sess-b5-left-psc', { window: 'main', command: ['bash'] });
      const blockId = sessionRes.blockId;

      await withTempMissionFixture(
        'b5-left-psc-feed',
        {
          id: 'b5-left-psc-m1',
          title: 'left 成员状态事件',
          rexSessionId: 'sess-b5-left-psc',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: blockId }],
        },
        async (ctx) => {
          // 成员已 left（remove-role 提交点）
          appendEvent(ctx.eventsPath, {
            type: 'member_left',
            handle: 'planner',
            block_id: blockId,
            reason: 'removed',
          });

          const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
          try {
            await tick(60);
            // 孤儿 block 仍可能上报状态
            fakeRex.setBlockProgramStatus(blockId, {
              state: 'working',
              msg: 'orphan-status',
              app: 'pi',
            });
            await tick(60);

            const frame = lastFrame() || '';
            expect(frame).not.toContain(`…${blockId.slice(-4)} →`);
            // left 成员卡片不接收 live 状态
            expect(frame).not.toContain('orphan-status');
          } finally {
            unmount();
          }
        }
      );
    });

    it('delivery unsubmitted 告警仍然进入 Feed（防过度删除）', async () => {
      const fakeRex = new FakeRexAdapter();
      const sessionRes = await fakeRex.newSession('sess-b5-unsub', { window: 'main', command: ['bash'] });

      await withTempMissionFixture(
        'b5-unsub-feed',
        {
          id: 'b5-unsub-m1',
          title: 'unsubmitted 告警保留',
          rexSessionId: 'sess-b5-unsub',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: sessionRes.blockId }],
        },
        async (ctx) => {
          const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
          try {
            await tick(60);
            appendEvent(ctx.eventsPath, {
              type: 'delivery',
              handle: 'planner',
              state: 'unsubmitted',
              reason: 'draft occupied',
            });
            await tick(400);
            const frame = lastFrame() || '';
            expect(frame).toContain('未提交');
          } finally {
            unmount();
          }
        }
      );
    });
  });

  describe('B. /a 回答语法 (D9, N8)', () => {
    const q1: FeedItem = {
      id: 10,
      ts: new Date(),
      kind: 'question',
      from: 'planner',
      to: [],
      body: '第一题：选哪个方案？',
      choices: ['方案甲', '方案乙'],
    };
    const q2: FeedItem = {
      id: 20,
      ts: new Date(),
      kind: 'question',
      from: 'executor',
      to: [],
      body: '第二题：是否合并？',
      choices: ['合并', '放弃'],
    };

    it('/a #<qid> <n> [附注] 回答指定问题而非最近一题', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1, q2]} onAnswer={onAnswer} />
      );

      stdin.write('/a #10 2 选乙因为快\r');
      await tick();

      expect(onAnswer).toHaveBeenCalled();
      const calls = onAnswer.mock.calls;
      expect(calls[0][0]).toBe(10);
      expect(calls[0][1]).toBe('方案乙');
      expect(calls[0][2]).toBe('选乙因为快');

      const frame = lastFrame() || '';
      expect(frame).toContain('已回答：方案乙（选乙因为快）');
      // 第二题保持未答
      expect(frame).not.toContain('已回答：合并');
      expect(frame).not.toContain('已回答：放弃');
    });

    it('/a <n> 仍回答最近一个未答问题（保留旧行为）', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const { stdin } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1, q2]} onAnswer={onAnswer} />
      );

      stdin.write('/a 1 备注\r');
      await tick();

      expect(onAnswer).toHaveBeenCalled();
      expect(onAnswer.mock.calls[0][0]).toBe(20);
      expect(onAnswer.mock.calls[0][1]).toBe('合并');
      expect(onAnswer.mock.calls[0][2]).toBe('备注');
    });

    it('无 choices 问题可用 /a #<qid> <自由文本> 作答（N8）', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const openQ: FeedItem = {
        id: 30,
        ts: new Date(),
        kind: 'question',
        from: 'planner',
        to: [],
        body: '开放题：请描述验收标准',
      };
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[openQ]} onAnswer={onAnswer} />
      );

      stdin.write('/a #30 我认为可以 但要看情况\r');
      await tick();

      expect(onAnswer).toHaveBeenCalled();
      expect(onAnswer.mock.calls[0][0]).toBe(30);
      expect(onAnswer.mock.calls[0][1]).toBe('我认为可以 但要看情况');
      expect(onAnswer.mock.calls[0][2]).toBeUndefined();

      const frame = lastFrame() || '';
      expect(frame).toContain('已回答：我认为可以 但要看情况');
    });

    it('无 choices 问题可用 /a <自由文本> 回答最近一题（N8）', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const openQ: FeedItem = {
        id: 31,
        ts: new Date(),
        kind: 'question',
        from: 'planner',
        to: [],
        body: '开放题：下一步做什么？',
      };
      const { stdin } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[openQ]} onAnswer={onAnswer} />
      );

      stdin.write('/a 先做回归测试\r');
      await tick();

      expect(onAnswer).toHaveBeenCalled();
      expect(onAnswer.mock.calls[0][0]).toBe(31);
      expect(onAnswer.mock.calls[0][1]).toBe('先做回归测试');
    });

    it('未知 qid 明确报错且不调用 onAnswer', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1]} onAnswer={onAnswer} onSend={onSend} />
      );

      stdin.write('/a #999 1\r');
      await tick();

      expect(onAnswer).not.toHaveBeenCalled();
      // 不得静默降级为广播消息
      expect(onSend).not.toHaveBeenCalled();
      const frame = lastFrame() || '';
      expect(frame).toContain('未找到问题');
      expect(frame).toContain('#999');
    });

    it('已回答的问题再次回答时明确报错', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const onSend = mock((_to: string[], _body: string) => {});
      const answeredQ: FeedItem = { ...q1, answered: '方案甲' };
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[answeredQ]} onAnswer={onAnswer} onSend={onSend} />
      );

      stdin.write('/a #10 2\r');
      await tick();

      expect(onAnswer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(lastFrame() || '').toContain('已回答过');
    });

    it('序号越界明确报错且不调用 onAnswer', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1]} onAnswer={onAnswer} onSend={onSend} />
      );

      stdin.write('/a 5\r');
      await tick();

      expect(onAnswer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      const frame = lastFrame() || '';
      // 报错需提示有效范围，不能用笼统文案静默带过
      expect(frame).toContain('1-2');
      expect(frame).not.toContain('已回答：');
    });

    it('非数字序号明确报错且不调用 onAnswer', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1]} onAnswer={onAnswer} onSend={onSend} />
      );

      stdin.write('/a abc\r');
      await tick();

      expect(onAnswer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      // 有可见错误提示（toast 非空），且不是卡片自带提示文案
      expect(lastFrame() || '').toMatch(/无效序号|序号无效/);
    });

    it('有 choices 问题缺序号时明确报错', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1]} onAnswer={onAnswer} onSend={onSend} />
      );

      stdin.write('/a #10\r');
      await tick();

      expect(onAnswer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(lastFrame() || '').toMatch(/序号/);
    });

    it('无 choices 问题缺回答文本时明确报错', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const onSend = mock((_to: string[], _body: string) => {});
      const openQ: FeedItem = {
        id: 32,
        ts: new Date(),
        kind: 'question',
        from: 'planner',
        to: [],
        body: '开放题',
      };
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[openQ]} onAnswer={onAnswer} onSend={onSend} />
      );

      stdin.write('/a #32\r');
      await tick();

      expect(onAnswer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(lastFrame() || '').toContain('回答文本');
    });

    it('没有待回答问题时 /a <n> 明确报错', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[]} onAnswer={onAnswer} />
      );

      stdin.write('/a 1\r');
      await tick();

      expect(onAnswer).not.toHaveBeenCalled();
      expect(lastFrame() || '').toContain('没有待回答的问题');
    });

    it('裸 /a 与格式错误不静默降级为广播消息', async () => {
      const onSend = mock((_to: string[], _body: string) => {});
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1]} onSend={onSend} onAnswer={onAnswer} />
      );

      stdin.write('/a\r');
      await tick();
      expect(onSend).not.toHaveBeenCalled();
      expect(onAnswer).not.toHaveBeenCalled();
      expect(lastFrame() || '').toMatch(/用法|格式|序号|回答/);
    });

    it('/a #abc 非法 qid 格式不静默降级为广播消息', async () => {
      const onSend = mock((_to: string[], _body: string) => {});
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[q1]} onSend={onSend} onAnswer={onAnswer} />
      );

      stdin.write('/a #abc 1\r');
      await tick();
      expect(onSend).not.toHaveBeenCalled();
      expect(onAnswer).not.toHaveBeenCalled();
      expect(lastFrame() || '').toMatch(/qid|格式|无效/);
    });
  });

  describe('C. CLI 与 TUI body 规范一致 (D8)', () => {
    const cliTestDir = path.join(process.cwd(), '.tmp-test', 'b5-cli-body');

    async function withCliMission(fn: (ctx: MissionContext, crewHome: string) => Promise<void>) {
      fs.rmSync(cliTestDir, { recursive: true, force: true });
      fs.mkdirSync(cliTestDir, { recursive: true });
      const crewHome = path.join(cliTestDir, '.crew');
      const ctx = createMissionDir({
        id: 'b5-body-test',
        title: 'Body Test',
        crewName: 'pair',
        goal: 'test body consistency',
        crewHome,
        cwd: cliTestDir,
      });
      try {
        await fn(ctx, crewHome);
      } finally {
        fs.rmSync(cliTestDir, { recursive: true, force: true });
      }
    }

    function lastMessageBody(ctx: MissionContext): string | undefined {
      const events = readEvents(ctx.eventsPath);
      const msgs = events.filter((e) => e.type === 'message');
      return msgs.length > 0 ? (msgs[msgs.length - 1] as any).body : undefined;
    }

    it('CLI 句首 @mention 定址时 body 剥离 mention 前缀', async () => {
      await withCliMission(async (ctx, crewHome) => {
        await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' }, async () => {
          const code = await main(['msg', 'post', '@planner 请核对基线数据']);
          expect(code).toBe(0);
          expect(lastMessageBody(ctx)).toBe('请核对基线数据');
        });
      });
    });

    it('CLI 显式 --to 保持 body 原文（含 @mention）', async () => {
      await withCliMission(async (ctx, crewHome) => {
        await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' }, async () => {
          const code = await main(['msg', 'post', '--to', 'planner', '@planner 请核对基线数据']);
          expect(code).toBe(0);
          expect(lastMessageBody(ctx)).toBe('@planner 请核对基线数据');
        });
      });
    });

    it('CLI 输入仅含 mention 无正文时拒绝发送（退出码 2，不写事件）', async () => {
      await withCliMission(async (ctx, crewHome) => {
        await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' }, async (cap) => {
          const before = readEvents(ctx.eventsPath).filter((e) => e.type === 'message').length;
          const code = await main(['msg', 'post', '@planner']);
          expect(code).toBe(2);
          const after = readEvents(ctx.eventsPath).filter((e) => e.type === 'message').length;
          expect(after).toBe(before);
          expect(cap.err.some((l) => l.length > 0)).toBe(true);
        });
      });
    });

    it('CLI --file 内容的句首 mention 同样剥离', async () => {
      await withCliMission(async (ctx, crewHome) => {
        const filePath = path.join(cliTestDir, 'msg.md');
        fs.writeFileSync(filePath, '@planner 文件里的任务内容');
        await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' }, async () => {
          const code = await main(['msg', 'post', '--file', filePath]);
          expect(code).toBe(0);
          expect(lastMessageBody(ctx)).toBe('文件里的任务内容');
        });
      });
    });

    it('TUI 输入仅含 mention 无正文时拒绝发送（错误提示，onSend 不调用）', async () => {
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[]} onSend={onSend} />
      );

      stdin.write('@planner\r');
      await tick();

      expect(onSend).not.toHaveBeenCalled();
      expect(lastFrame() || '').toMatch(/正文为空|内容为空|空消息/);
    });

    it('TUI 句首 @mention 定址时 body 剥离 mention 前缀', async () => {
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin } = render(
        <App title="t" initialMembers={testMembers} initialFeed={[]} onSend={onSend} />
      );

      stdin.write('@planner 请核对基线数据\r');
      await tick();

      expect(onSend).toHaveBeenCalled();
      expect(onSend.mock.calls[0][0]).toEqual(['planner']);
      expect(onSend.mock.calls[0][1]).toBe('请核对基线数据');
    });

    it('CLI 与 TUI 对同一输入写出相同 body 与 recipients', async () => {
      const inputs: Array<{ input: string; to: string[] }> = [
        { input: '@planner hello world', to: ['planner'] },
        { input: '@planner @executor: hi team', to: ['planner', 'executor'] },
        { input: '@executor, 带逗号定址', to: ['executor'] },
        { input: 'plain broadcast text', to: [] },
        { input: 'hello @planner 句中不算定址', to: [] },
      ];

      for (const { input, to } of inputs) {
        // CLI 侧：真实写事件
        let cliBody: string | undefined;
        let cliTo: string[] | undefined;
        await withCliMission(async (ctx, crewHome) => {
          await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' }, async () => {
            const code = await main(['msg', 'post', input]);
            expect(code).toBe(0);
            cliBody = lastMessageBody(ctx);
            const events = readEvents(ctx.eventsPath);
            const msgs = events.filter((e) => e.type === 'message');
            cliTo = (msgs[msgs.length - 1] as any)?.to ?? [];
          });
        });

        // TUI 侧：composer 输入
        const onSend = mock((_t: string[], _b: string) => {});
        const r = render(<App title="t" initialMembers={testMembers} initialFeed={[]} onSend={onSend} />);
        r.stdin.write(`${input}\r`);
        await tick();
        expect(onSend).toHaveBeenCalled();
        const tuiTo = onSend.mock.calls[0][0];
        const tuiBody = onSend.mock.calls[0][1];
        cleanup();

        expect({ input, body: tuiBody, to: tuiTo }).toEqual({ input, body: cliBody!, to: cliTo! });
        expect(tuiTo).toEqual(to);
      }
    });

    it('MissionApp 端到端：composer 输入句首 mention 后写入的事件 body 已剥离', async () => {
      const fakeRex = new FakeRexAdapter();
      const sessionRes = await fakeRex.newSession('sess-b5-e2e', { window: 'main', command: ['bash'] });

      await withTempMissionFixture(
        'b5-e2e-strip',
        {
          id: 'b5-e2e-m1',
          title: '端到端剥离',
          rexSessionId: 'sess-b5-e2e',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: sessionRes.blockId }],
        },
        async (ctx) => {
          const { stdin, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
          try {
            await tick(60);
            stdin.write('@planner 端到端任务\r');
            await tick(80);

            const events = readEvents(ctx.eventsPath);
            const msgs = events.filter((e) => e.type === 'message' && e.from === 'human');
            expect(msgs.length).toBe(1);
            expect((msgs[0] as any).body).toBe('端到端任务');
            expect((msgs[0] as any).to).toEqual(['planner']);
          } finally {
            unmount();
          }
        }
      );
    });
  });
});
