import { describe, it, expect, mock } from 'bun:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { FeedLine, Feed } from '../src/tui/Feed.js';
import { RoleCard, RolesList } from '../src/tui/RoleCard.js';
import { Composer } from '../src/tui/Composer.js';
import { App } from '../src/tui/App.js';
import type { FeedItem, Member } from '../src/tui/types.js';

// Helper to wait for ink event processing
const tick = (ms: number = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('M4 Console TUI 组件测试 (design.md §9, §12)', () => {
  describe('1. 消息定址显示 (FeedLine)', () => {
    it('广播消息显示: 格式包含发送者与 "→ 全员"', () => {
      const item: FeedItem = {
        id: 1,
        ts: new Date('2026-11-13T10:00:00Z'),
        kind: 'message',
        from: 'planner',
        to: [],
        body: '这是发给所有人的全员广播通知',
      };
      const { lastFrame } = render(<FeedLine f={item} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('@planner');
      expect(frame).toContain('→ 全员');
      expect(frame).toContain('这是发给所有人的全员广播通知');
    });

    it('定向消息显示: 包含具体目标 "@receiver"', () => {
      const item: FeedItem = {
        id: 2,
        ts: new Date('2026-11-13T10:01:00Z'),
        kind: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'r001 工单已就绪',
      };
      const { lastFrame } = render(<FeedLine f={item} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('@planner');
      expect(frame).toContain('→ @executor');
      expect(frame).toContain('r001 工单已就绪');
    });

    it('人类发出的消息显示 "你"', () => {
      const item: FeedItem = {
        id: 3,
        ts: new Date('2026-11-13T10:02:00Z'),
        kind: 'message',
        from: 'human',
        to: ['planner'],
        body: '请优先核对基线',
      };
      const { lastFrame } = render(<FeedLine f={item} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('你');
      expect(frame).toContain('→ @planner');
      expect(frame).toContain('请优先核对基线');
    });

    it('系统消息与告警消息显示', () => {
      const sysItem: FeedItem = {
        id: 4,
        ts: new Date('2026-11-13T10:03:00Z'),
        kind: 'system',
        from: 'crew',
        to: [],
        body: '@executor 已读收件箱 (inbox_read)',
      };
      const warnItem: FeedItem = {
        id: 5,
        ts: new Date('2026-11-13T10:04:00Z'),
        kind: 'warning',
        from: 'crew',
        to: [],
        body: '@planner 的收件提示仍在输入框里未提交',
      };

      const sysFrame = render(<FeedLine f={sysItem} />).lastFrame() || '';
      expect(sysFrame).toContain('@executor 已读收件箱 (inbox_read)');

      const warnFrame = render(<FeedLine f={warnItem} />).lastFrame() || '';
      expect(warnFrame).toContain('⚠');
      expect(warnFrame).toContain('@planner 的收件提示仍在输入框里未提交');
    });
  });

  describe('2. 问题卡片的未答和已答状态 (Question Card)', () => {
    it('未答问题卡片: 显示 "❓ 问你"、问题内容、选项及回答提示', () => {
      const qItem: FeedItem = {
        id: 10,
        ts: new Date('2026-11-13T10:10:00Z'),
        kind: 'question',
        from: 'planner',
        to: [],
        body: '是否使用 unsafe 快速模式？',
        choices: ['是', '否'],
      };
      const { lastFrame } = render(<FeedLine f={qItem} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('❓ 问你');
      expect(frame).toContain('是否使用 unsafe 快速模式？');
      expect(frame).toContain('[1] 是');
      expect(frame).toContain('[2] 否');
      expect(frame).toContain('输入 /a <序号> [附注] 回答');
    });

    it('已答问题卡片: 显示已回答的选项内容，不再提示未答', () => {
      const qItem: FeedItem = {
        id: 11,
        ts: new Date('2026-11-13T10:11:00Z'),
        kind: 'question',
        from: 'planner',
        to: [],
        body: '会话超时时间？',
        choices: ['30 分钟', '15 分钟'],
        answered: '30 分钟（沿用历史配置）',
      };
      const { lastFrame } = render(<FeedLine f={qItem} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('❓ 问你');
      expect(frame).toContain('会话超时时间？');
      expect(frame).toContain('已回答：30 分钟（沿用历史配置）');
      expect(frame).not.toContain('输入 /a <序号> [附注] 回答');
    });
  });

  describe('3. 投递告警显示 (Delivery Warnings in RoleCard)', () => {
    it('角色有投递告警时展示对应的警示文案', () => {
      const memberUnsubmitted: Member = {
        handle: 'planner',
        role: '规划与验收',
        runtime: 'pi',
        state: 'done',
        msg: 'idle',
        unread: 1,
        delivery: 'unsubmitted',
      };
      const { lastFrame: frame1 } = render(<RoleCard m={memberUnsubmitted} selected={false} />);
      expect(frame1() || '').toContain('⚠ 未提交');

      const memberHeld: Member = {
        handle: 'executor',
        role: '实施',
        runtime: 'devin',
        state: 'done',
        msg: 'idle',
        unread: 2,
        delivery: 'held_draft',
      };
      const { lastFrame: frame2 } = render(<RoleCard m={memberHeld} selected={false} />);
      expect(frame2() || '').toContain('⚠ 草稿占用');
    });

    it('忙碌排队与投递中状态展示', () => {
      const memberQueued: Member = {
        handle: 'executor',
        role: '实施',
        runtime: 'devin',
        state: 'working',
        msg: 'Thinking',
        unread: 1,
        delivery: 'queued_busy',
      };
      const { lastFrame } = render(<RoleCard m={memberQueued} selected={false} />);
      expect(lastFrame() || '').toContain('排队(忙)');
    });
  });

  describe('4. 角色卡片状态颜色与忙闲 (RoleCard Status & Selection)', () => {
    it('忙碌状态 (working) 显示实心圆点 ●', () => {
      const m: Member = {
        handle: 'devin-worker',
        role: '执行任务',
        runtime: 'devin',
        state: 'working',
        msg: 'Compiling code',
        unread: 0,
        delivery: 'idle',
      };
      const { lastFrame } = render(<RoleCard m={m} selected={false} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('●');
      expect(frame).toContain('devin-worker');
      expect(frame).toContain('devin');
      expect(frame).toContain('working');
      expect(frame).toContain('Compiling code');
    });

    it('空闲状态 (idle / done) 显示空心圆点 ○', () => {
      const m: Member = {
        handle: 'pi-lead',
        role: '架构规划',
        runtime: 'pi',
        state: 'idle',
        msg: 'waiting for next round',
        unread: 0,
        delivery: 'idle',
      };
      const { lastFrame } = render(<RoleCard m={m} selected={false} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('○');
      expect(frame).toContain('pi-lead');
      expect(frame).toContain('idle');
    });

    it('选中角色卡片高亮显示', () => {
      const m: Member = {
        handle: 'planner',
        role: '规划',
        runtime: 'pi',
        state: 'idle',
        msg: 'ready',
        unread: 0,
        delivery: 'idle',
      };
      const { lastFrame: normalFrame } = render(<RoleCard m={m} selected={false} />);
      const { lastFrame: selectedFrame } = render(<RoleCard m={m} selected={true} />);
      expect(selectedFrame()).not.toEqual(normalFrame());
    });
  });

  describe('5. 键盘快捷键与焦点切换 (App Keyboard & Focus)', () => {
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

    it('Tab / Shift+Tab 在 composer -> roles -> feed 之间循环切换焦点', async () => {
      const { stdin, lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
        />
      );

      // 默认焦点为 composer
      expect(lastFrame() || '').toContain('焦点:composer');

      // 按 Tab -> 切换到 roles
      stdin.write('\t');
      await tick();
      expect(lastFrame() || '').toContain('焦点:roles');

      // 再按 Tab -> 切换到 feed
      stdin.write('\t');
      await tick();
      expect(lastFrame() || '').toContain('焦点:feed');

      // 再按 Tab -> 循环回 composer
      stdin.write('\t');
      await tick();
      expect(lastFrame() || '').toContain('焦点:composer');

      // Shift+Tab 逆向切换 -> feed
      // ANSI escape sequence for Shift+Tab is typically \x1b[Z
      stdin.write('\x1b[Z');
      await tick();
      expect(lastFrame() || '').toContain('焦点:feed');
    });

    it('Composer 中 @ 补全: 光标在 @ 前缀时按 Tab 补全 handle 而不切焦点', async () => {
      const { stdin, lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
        />
      );

      expect(lastFrame() || '').toContain('焦点:composer');

      // 输入 @plan
      stdin.write('@plan');
      await tick();
      expect(lastFrame() || '').toContain('@plan');

      // 按 Tab 补全
      stdin.write('\t');
      await tick();

      // 焦点仍然在 composer
      expect(lastFrame() || '').toContain('焦点:composer');
      // 输入框已被补全为 @planner 加上空格
      expect(lastFrame() || '').toContain('@planner ');
    });

    it('Composer 中 /a 回答问题并提交', async () => {
      const onAnswer = mock((_qid: number, _choice: string, _note?: string) => {});
      const pendingQuestion: FeedItem = {
        id: 42,
        ts: new Date(),
        kind: 'question',
        from: 'planner',
        to: [],
        body: '是否确认变更？',
        choices: ['确认', '放弃'],
      };

      const { stdin, lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[pendingQuestion]}
          onAnswer={onAnswer}
        />
      );

      expect(lastFrame() || '').toContain('是否确认变更？');

      // 输入 /a 1 没问题 并按回车
      stdin.write('/a 1 没问题\r');
      await tick();

      // 断言 onAnswer 被调用
      expect(onAnswer).toHaveBeenCalled();
      const calls = onAnswer.mock.calls;
      expect(calls[0][0]).toBe(42);
      expect(calls[0][1]).toBe('确认');
      expect(calls[0][2]).toBe('没问题');

      // Feed 中问题状态已变为已回答
      const frame = lastFrame() || '';
      expect(frame).toContain('已回答：确认（没问题）');
    });

    it('Roles 视图下上下箭头选择成员，Enter 执行跳转 (onJump)', async () => {
      const onJump = mock((_member: Member) => {});
      const { stdin, lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
          onJump={onJump}
        />
      );

      // 切到 roles
      stdin.write('\t');
      await tick();
      expect(lastFrame() || '').toContain('焦点:roles');

      // 按下箭头选择第 2 个成员 (executor)
      stdin.write('\u001b[B'); // down arrow
      await tick();

      // 按 Enter 跳转
      stdin.write('\r');
      await tick();

      expect(onJump).toHaveBeenCalled();
      expect(onJump.mock.calls[0][0].handle).toBe('executor');
    });
  });
});
