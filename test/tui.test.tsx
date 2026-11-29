import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, mock, afterEach } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import React from 'react';
import { Box } from 'ink';
import { render, cleanup } from 'ink-testing-library';
import { Feed, FeedLine } from '../src/tui/Feed.js';
import { RoleCard, RolesList, estimateRoleCardHeight, hitTestRoleCard } from '../src/tui/RoleCard.js';
import { MentionPopup } from '../src/tui/MentionPopup.js';
import { App } from '../src/tui/App.js';
import { MissionApp } from '../src/tui/runner.js';
import { formatOsc52, writeOsc52 } from '../src/tui/clipboard.js';
import { parseSgrMouse, createMouseStdinWrapper, type TuiMouseEvent } from '../src/tui/mouse.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { appendEvent } from '../src/core/events.js';
import type { FeedItem, Member } from '../src/tui/types.js';
import type { MissionContext } from '../src/core/mission.js';

// Helper to wait for ink event processing
const tick = (ms: number = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('M4 Console TUI 组件测试 (design.md §9, §12)', () => {
  afterEach(() => {
    cleanup();
  });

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
      expect(frame).toContain('输入 /a [#qid] <序号> [附注] 回答');
      // D9：卡片展示 qid，供 /a #<qid> 定址
      expect(frame).toContain('(#10)');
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
      expect(frame).not.toContain('输入 /a [#qid] <序号> [附注] 回答');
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

  describe('6. MentionPopup 与 @ 角色选择菜单', () => {
    it('MentionPopup 独立组件渲染正确高亮当前选中项', () => {
      const { lastFrame } = render(
        <Box width={60} height={10} position="relative">
          <MentionPopup members={testMembers} selectedIndex={0} width={40} />
        </Box>
      );
      const frame = lastFrame() || '';
      expect(frame).toContain('▸ @planner');
      expect(frame).toContain('@executor');
    });

    it('Composer 中输入 @ 触发下拉，↓/↑ 切换选中，Enter 补全选中项', async () => {
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
          onSend={onSend}
        />
      );

      // 输入 @ 触发下拉
      stdin.write('@');
      await tick();
      let frame = lastFrame() || '';
      expect(frame).toContain('@planner');
      expect(frame).toContain('@executor');

      // 按下箭头选择 executor
      stdin.write('\u001b[B');
      await tick();

      // 按 Enter 补全
      stdin.write('\r');
      await tick();
      frame = lastFrame() || '';
      expect(frame).toContain('@executor ');
      expect(onSend).not.toHaveBeenCalled(); // 补全时不直接提交
    });

    it('Composer 中输入 @ 后按 Esc 关闭弹窗，随后按 Enter 正常提交', async () => {
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
          onSend={onSend}
        />
      );

      stdin.write('@');
      await tick();
      expect(lastFrame() || '').toContain('▸ @planner');

      // 按 Esc (27 / \x1b)
      stdin.write('\x1b');
      await tick(40);

      // 再按回车提交
      stdin.write('\r');
      await tick();

      expect(onSend).toHaveBeenCalled();
      expect(onSend.mock.calls[0][1]).toBe('@');
    });
  });

  describe('7. SGR 鼠标协议与 createMouseStdinWrapper', () => {
    function setupMouseWrapper(flushDelayMs = 20) {
      const source = new PassThrough();
      const wrapper = createMouseStdinWrapper(source, flushDelayMs);
      const mouseEvents: TuiMouseEvent[] = [];
      const received: string[] = [];
      wrapper.mouseEmitter.on('mouse', (ev: TuiMouseEvent) => mouseEvents.push(ev));
      wrapper.stdin.on('data', (d) => received.push(d.toString()));
      return { source, wrapper, mouseEvents, received };
    }

    it('parseSgrMouse 正确解析点击、释放、滚轮与修饰键', () => {
      // 左键按下
      const evPress = parseSgrMouse('\x1b[<0;15;25M');
      expect(evPress).toEqual({
        action: 'press',
        button: 'left',
        x: 14,
        y: 24,
        shift: false,
        meta: false,
        ctrl: false,
      });

      // 左键释放
      const evRel = parseSgrMouse('\x1b[<0;15;25m');
      expect(evRel?.action).toBe('release');
      expect(evRel?.button).toBe('left');

      // 滚轮向上
      const evWheelUp = parseSgrMouse('\x1b[<64;10;5M');
      expect(evWheelUp?.action).toBe('wheel_up');
      expect(evWheelUp?.button).toBe('none');

      // 滚轮向下
      const evWheelDown = parseSgrMouse('\x1b[<65;10;5M');
      expect(evWheelDown?.action).toBe('wheel_down');

      // 带 Shift 修饰键 (b & 4)
      const evShift = parseSgrMouse('\x1b[<4;10;5M');
      expect(evShift?.shift).toBe(true);

      // 非法格式返回 null
      expect(parseSgrMouse('not-a-mouse-seq')).toBeNull();
    });

    it('createMouseStdinWrapper 过滤 SGR 鼠标事件并透传普通按键', async () => {
      const { source, wrapper, mouseEvents, received } = setupMouseWrapper(20);
      try {
        // 写入鼠标序列与普通按键
        source.write('hello');
        source.write('\x1b[<0;20;10M');
        source.write(' world');

        await tick(40);

        expect(mouseEvents.length).toBe(1);
        expect(mouseEvents[0].x).toBe(19);
        expect(mouseEvents[0].y).toBe(9);
        expect(received.join('')).toBe('hello world');
      } finally {
        wrapper.cleanup();
      }
    });

    it('createMouseStdinWrapper 支持分片接收 SGR 序列并在 Esc 超时后透传独立 Esc', async () => {
      const { source, wrapper, mouseEvents, received } = setupMouseWrapper(20);
      try {
        // 分片写入 SGR 序列
        source.write('\x1b[<0;5');
        await tick(10);
        source.write(';8M');
        await tick(30);

        expect(mouseEvents.length).toBe(1);
        expect(mouseEvents[0].x).toBe(4);
        expect(mouseEvents[0].y).toBe(7);

        // 独立按下 Esc 键，超过 20ms 后透传给 stdin
        source.write('\x1b');
        await tick(40);
        expect(received).toContain('\x1b');
      } finally {
        wrapper.cleanup();
      }
    });

    it('createMouseStdinWrapper 透传 bracketed paste，不做鼠标解析', async () => {
      const { source, wrapper, mouseEvents, received } = setupMouseWrapper(20);
      try {
        // 粘贴内容中包含类似鼠标序列的文本
        const pasteData = '\x1b[200~hello \x1b[<0;1;1M paste\x1b[201~';
        source.write(pasteData);
        await tick(30);

        expect(mouseEvents.length).toBe(0);
        expect(received.join('')).toBe(pasteData);
      } finally {
        wrapper.cleanup();
      }
    });

    it.each([
      ['普通输入', '', ''],
      ['bracketed paste', '\x1b[200~', '\x1b[201~'],
    ])('createMouseStdinWrapper 无损透传分片 UTF-8：%s', (_mode, prefix, suffix) => {
      const { source, wrapper, mouseEvents, received } = setupMouseWrapper();
      const chinese = Buffer.from('你');
      const emoji = Buffer.from('😀');
      try {
        source.write(Buffer.concat([Buffer.from(prefix + 'a'), chinese.subarray(0, 1)]));
        source.write(Buffer.concat([chinese.subarray(1), emoji.subarray(0, 2)]));
        source.write(Buffer.concat([emoji.subarray(2), Buffer.from('b' + suffix)]));

        expect(received.join('')).toBe(`${prefix}a你😀b${suffix}`);
        expect(mouseEvents).toEqual([]);
      } finally {
        wrapper.cleanup();
      }
    });

    it('estimateRoleCardHeight 与 hitTestRoleCard 确定性高度与命中计算', () => {
      const m1: Member = {
        handle: 'planner',
        role: '规划',
        runtime: 'pi',
        state: 'idle',
        msg: '',
        unread: 0,
        delivery: 'idle',
      };
      const m2: Member = {
        handle: 'executor',
        role: '实施',
        runtime: 'devin',
        state: 'working',
        msg: '',
        unread: 0,
        delivery: 'idle',
        last: '刚刚',
      };

      expect(estimateRoleCardHeight(m1)).toBe(6);
      expect(estimateRoleCardHeight(m2)).toBe(7);

      const members = [m1, m2];
      // 0..5 属于 m1
      expect(hitTestRoleCard(0, members)).toBe(0);
      expect(hitTestRoleCard(5, members)).toBe(0);
      // 6..12 属于 m2
      expect(hitTestRoleCard(6, members)).toBe(1);
      expect(hitTestRoleCard(12, members)).toBe(1);
      // 超出范围
      expect(hitTestRoleCard(13, members)).toBe(-1);
      expect(hitTestRoleCard(-1, members)).toBe(-1);
    });
  });

  describe('8. 鼠标与双击跳转交互 (Mouse Interaction & Jump)', () => {
    it('鼠标点击切换 Feed / Composer / Roles 焦点', async () => {
      const mouseEmitter = new EventEmitter();
      const { lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
          mouseEmitter={mouseEmitter}
        />
      );

      expect(lastFrame() || '').toContain('焦点:composer');

      // 点击左侧 Feed 区 (x = 10, y = 5)
      mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 10, y: 5 });
      await tick();
      expect(lastFrame() || '').toContain('焦点:feed');

      // 点击左侧 Composer 区 (x = 10, y = 20)
      mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 10, y: 20 });
      await tick();
      expect(lastFrame() || '').toContain('焦点:composer');

      // 点击右侧 Roles 区 (x = 70, y = 4)
      mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 70, y: 4 });
      await tick();
      expect(lastFrame() || '').toContain('焦点:roles');
    });

    it('400ms 内双击同一 RoleCard 触发 onJump', async () => {
      const onJump = mock((_m: Member) => {});
      const mouseEmitter = new EventEmitter();
      let fakeNow = 10000;

      render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
          mouseEmitter={mouseEmitter}
          onJump={onJump}
          now={() => fakeNow}
        />
      );

      // 第 1 次点击 Roles 区卡片 0 (relY = 4 - 3 = 1 -> planner)
      mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 70, y: 4 });
      await tick();
      expect(onJump).not.toHaveBeenCalled();

      // 200ms 后第 2 次点击同一张卡片（双击）
      fakeNow += 200;
      mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 70, y: 4 });
      await tick();

      expect(onJump).toHaveBeenCalled();
      expect(onJump.mock.calls[0][0].handle).toBe('planner');
    });

    it('onJump 返回错误消息或抛出异常时展示 toast 失败提示', async () => {
      const onJumpFail = mock((_m: Member) => {
        return Promise.reject(new Error('Rex client unreachable'));
      });
      const mouseEmitter = new EventEmitter();
      let fakeNow = 20000;

      const { lastFrame } = render(
        <App
          title="测试任务"
          initialMembers={testMembers}
          initialFeed={[]}
          mouseEmitter={mouseEmitter}
          onJump={onJumpFail}
          now={() => fakeNow}
        />
      );

      // 双击触发 jump
      mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 70, y: 4 });
      await tick();
      fakeNow += 150;
      mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 70, y: 4 });
      await tick(50);

      const frame = lastFrame() || '';
      expect(frame).toContain('跳转失败: Rex client unreachable');
    });
  });

  describe('9. OSC 52 与剪贴板工具 (formatOsc52 & writeOsc52)', () => {
    it('formatOsc52("hello") 输出精确序列 \\x1b]52;c;aGVsbG8=\\x07', () => {
      expect(formatOsc52('hello')).toBe('\x1b]52;c;aGVsbG8=\x07');
    });

    it('formatOsc52 支持中文 UTF-8 编码', () => {
      const b64 = Buffer.from('你好世界', 'utf-8').toString('base64');
      expect(formatOsc52('你好世界')).toBe(`\x1b]52;c;${b64}\x07`);
    });

    it('writeOsc52 输出到自定义 writeFn', () => {
      let output = '';
      writeOsc52('test text', (s) => {
        output += s;
      });
      expect(output).toBe('\x1b]52;c;dGVzdCB0ZXh0\x07');
    });
  });

  describe('10. UI-1: Feed 选中高亮、消息复制与纯文本放大视图', () => {
    const sampleFeed: FeedItem[] = [
      {
        id: 1,
        ts: new Date('2026-11-13T10:00:00Z'),
        kind: 'message',
        from: 'planner',
        to: [],
        body: '消息 1：第一步完成',
      },
      {
        id: 2,
        ts: new Date('2026-11-13T10:01:00Z'),
        kind: 'message',
        from: 'executor',
        to: ['planner'],
        body: '消息 2：收到指令开始执行',
      },
      {
        id: 3,
        ts: new Date('2026-11-13T10:02:00Z'),
        kind: 'question',
        from: 'reviewer',
        to: [],
        body: '消息 3：是否确认合并？',
        choices: ['确认', '拒绝'],
      },
    ];

    async function focusFeed(stdin: { write: (data: string) => void }) {
      stdin.write('\t');
      await tick();
      stdin.write('\t');
      await tick();
    }

    it('focus === "feed" 时按 ↑/↓ 移动选中项并触发 ▸ 高亮', async () => {
      const { lastFrame, stdin } = render(
        <App
          title="测试 Feed 选择"
          initialMembers={testMembers}
          initialFeed={sampleFeed}
        />
      );

      await focusFeed(stdin);
      expect(lastFrame() || '').toContain('焦点:feed');

      // 默认选中最后一条（消息 3，question）
      let frame = lastFrame() || '';
      expect(frame).toContain('▸');
      expect(frame).toContain('是否确认合并？');

      // 按 ↑ 移动到消息 2
      stdin.write('\u001b[A'); // Up
      await tick();
      frame = lastFrame() || '';
      expect(frame).toContain('▸');
      expect(frame).toContain('消息 2：收到指令开始执行');

      // 按 ↑ 移动到消息 1
      stdin.write('\u001b[A'); // Up
      await tick();
      frame = lastFrame() || '';
      expect(frame).toContain('▸');
      expect(frame).toContain('消息 1：第一步完成');

      // 按 ↓ 移动回消息 2
      stdin.write('\u001b[B'); // Down
      await tick();
      frame = lastFrame() || '';
      expect(frame).toContain('▸');
      expect(frame).toContain('消息 2：收到指令开始执行');
    });

    it('focus === "feed" 时按 y 复制选中消息正文并展示 toast', async () => {
      const onCopy = mock((_t: string) => {});
      const { lastFrame, stdin } = render(
        <App
          title="测试消息复制"
          initialMembers={testMembers}
          initialFeed={sampleFeed}
          onCopy={onCopy}
        />
      );

      await focusFeed(stdin);

      // 选中最后一条（消息 3）按 ↑ 选到消息 2
      stdin.write('\u001b[A');
      await tick();

      // 按 y 复制
      stdin.write('y');
      await tick();

      expect(onCopy).toHaveBeenCalledWith('消息 2：收到指令开始执行');
      const frame = lastFrame() || '';
      expect(frame).toContain('已复制选中消息');
    });

    it('PgUp / PgDn / End 滚动不破坏选中状态', async () => {
      const { lastFrame, stdin } = render(
        <App
          title="测试滚动与选中"
          initialMembers={testMembers}
          initialFeed={sampleFeed}
        />
      );

      await focusFeed(stdin);

      // 选到第 1 条（消息 2）
      stdin.write('\u001b[A');
      await tick();
      expect(lastFrame() || '').toContain('消息 2：收到指令开始执行');

      // 按 PgUp
      stdin.write('\u001b[5~');
      await tick();
      expect(lastFrame() || '').toContain('消息 2：收到指令开始执行');

      // 按 End 设回最后一条
      stdin.write('\u001b[F');
      await tick();
      expect(lastFrame() || '').toContain('是否确认合并？');
    });

    it('按 v / Enter 进入单条纯文本视图，按 y 复制全文，按 Esc 退出并触发鼠标追踪切换', async () => {
      const onCopy = mock((_t: string) => {});
      const onToggleMouse = mock((_enabled: boolean) => {});

      const { lastFrame, stdin } = render(
        <App
          title="测试单条纯文本视图"
          initialMembers={testMembers}
          initialFeed={sampleFeed}
          onCopy={onCopy}
          onToggleMouse={onToggleMouse}
        />
      );

      await focusFeed(stdin);

      // 选到消息 2
      stdin.write('\u001b[A');
      await tick();

      // 按 v 进入单条纯文本视图
      stdin.write('v');
      await tick();

      expect(onToggleMouse).toHaveBeenCalledWith(false);

      let frame = lastFrame() || '';
      expect(frame).toContain('纯文本视图 [单条]');
      expect(frame).toContain('消息 2：收到指令开始执行');
      // 严禁渲染右侧 Roles 列表
      expect(frame).not.toContain(' Roles');
      // 严禁渲染竖线边框 │
      expect(frame).not.toContain('│');

      // 按 y 复制全文
      stdin.write('y');
      await tick();
      expect(onCopy).toHaveBeenCalledWith('消息 2：收到指令开始执行');
      expect(lastFrame() || '').toContain('已复制全文到剪贴板');

      // 按 Esc 退出
      stdin.write('\u001b');
      await tick();

      expect(onToggleMouse).toHaveBeenCalledWith(true);
      expect(lastFrame() || '').toContain('Roles');
    });

    it('按 V 进入全量纯文本视图，支持 v/Tab 切换与 q 退出', async () => {
      const onCopy = mock((_t: string) => {});
      const onToggleMouse = mock((_enabled: boolean) => {});

      const { lastFrame, stdin } = render(
        <App
          title="测试全量纯文本视图"
          initialMembers={testMembers}
          initialFeed={sampleFeed}
          onCopy={onCopy}
          onToggleMouse={onToggleMouse}
        />
      );

      await focusFeed(stdin);

      // 按 V 进入全量视图
      stdin.write('V');
      await tick();

      expect(onToggleMouse).toHaveBeenCalledWith(false);

      let frame = lastFrame() || '';
      expect(frame).toContain('纯文本视图 [全量]');
      expect(frame).toContain('消息 1：第一步完成');
      expect(frame).toContain('消息 2：收到指令开始执行');
      expect(frame).not.toContain(' Roles');
      expect(frame).not.toContain('│');

      // 按 y 复制全量文本
      stdin.write('y');
      await tick();
      expect(onCopy).toHaveBeenCalledTimes(1);
      const copiedAll = onCopy.mock.calls[0][0];
      expect(copiedAll).toContain('@planner → 全员');
      expect(copiedAll).toContain('消息 1：第一步完成');
      expect(copiedAll).toContain('@executor → @planner');
      expect(copiedAll).toContain('消息 2：收到指令开始执行');
      expect(copiedAll).toContain('消息 3：是否确认合并？');
      expect(copiedAll).toContain('[1] 确认   [2] 拒绝');
      expect(lastFrame() || '').toContain('已复制全文到剪贴板');

      // 按 v 切换到单条模式
      stdin.write('v');
      await tick();
      expect(lastFrame() || '').toContain('纯文本视图 [单条]');

      // 按 Tab 切换回全量模式
      stdin.write('\t');
      await tick();
      expect(lastFrame() || '').toContain('纯文本视图 [全量]');

      // 按 q 退出
      stdin.write('q');
      await tick();

      expect(onToggleMouse).toHaveBeenCalledWith(true);
      expect(lastFrame() || '').toContain('Roles');
    });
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
    const testDir = path.join(process.cwd(), '.tmp-test', `${prefix}-${Date.now()}`);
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

  describe('11. UI-2: RolesList 底部引导与无在线 app client 时 handleJump 提示', () => {
    it('RolesList 底部提示文案根据 focus 状态切换', () => {
      const { lastFrame: unfocusedFrame } = render(
        <RolesList members={testMembers} selIndex={0} focus="composer" />
      );
      expect(unfocusedFrame() || '').toContain('Tab/点击切至此栏 · 双击跳 pane');

      const { lastFrame: focusedFrame } = render(
        <RolesList members={testMembers} selIndex={0} focus="roles" />
      );
      expect(focusedFrame() || '').toContain('↑↓ 选择 · Enter/双击 跳 pane');
    });

    it('无在线 app client 时 handleJump 返回错误信息并展示 toast 失败提示', async () => {
      const fakeRex = new FakeRexAdapter();
      const { blockId } = await fakeRex.newSession('sess-jump', { window: 'main', command: ['bash'] });

      await withTempMissionFixture(
        'tui-jump',
        {
          id: 'jump-m1',
          title: '跳端测试',
          rexSessionId: 'sess-jump',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: blockId }],
        },
        async (ctx) => {
          const { lastFrame, stdin, unmount } = render(
            <MissionApp context={ctx} rex={fakeRex} />
          );
          try {
            await tick(50);

            // 切到 roles 并按 Enter
            stdin.write('\t');
            await tick();
            expect(lastFrame() || '').toContain('焦点:roles');

            stdin.write('\r');
            await tick(50);

            const frame = lastFrame() || '';
            expect(frame).toContain('未检测到在线 Rex.app 客户端');
            expect(frame).not.toContain('已跳到成员 @planner');
          } finally {
            unmount();
          }
        }
      );
    });
  });

  describe('12. S5 Bell 机制 (MissionState 迁移触发 onBell)', () => {
    it('App 独立传入 missionState 迁移至 needs_you / failed / settled 时触发 onBell', async () => {
      const onBell = mock(() => {});
      const bellApp = (state: string) => (
        <App
          title="测试 Bell"
          initialMembers={testMembers}
          initialFeed={[]}
          missionState={state}
          onBell={onBell}
        />
      );
      const { rerender } = render(bellApp('needs_you'));

      // 初始挂载时不响铃
      expect(onBell).not.toHaveBeenCalled();

      // 迁移至 working 不响铃
      rerender(bellApp('working'));
      await tick();
      expect(onBell).not.toHaveBeenCalled();

      // 迁移至 failed 响铃 1 次
      rerender(bellApp('failed'));
      await tick();
      expect(onBell).toHaveBeenCalledTimes(1);

      // 迁移至 settled 响铃 2 次
      rerender(bellApp('settled'));
      await tick();
      expect(onBell).toHaveBeenCalledTimes(2);
    });

    it('MissionApp 从事件历史加载时不响铃，新事件迁移至 needs_you 时触发 onBell', async () => {
      const fakeRex = new FakeRexAdapter();
      const onBell = mock(() => {});

      await withTempMissionFixture(
        'tui-bell',
        {
          id: 'bell-m1',
          title: 'Bell测试',
          rexSessionId: 'sess-bell',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: 'blk-bell-1' }],
          initialEventsJsonl:
            JSON.stringify({ seq: 1, ts: new Date().toISOString(), type: 'mission_state', state: 'needs_you' }) + '\n',
        },
        async (ctx) => {
          const { unmount } = render(
            <MissionApp context={ctx} rex={fakeRex} onBell={onBell} />
          );
          try {
            await tick(50);
            expect(onBell).not.toHaveBeenCalled();

            // 追加 working 状态事件（不响铃）
            appendEvent(ctx.eventsPath, { type: 'mission_state', state: 'working' });
            await tick(400);
            expect(onBell).not.toHaveBeenCalled();

            // 追加 needs_you 状态事件（新迁移，触发响铃）
            appendEvent(ctx.eventsPath, { type: 'mission_state', state: 'needs_you' });
            await tick(400);
            expect(onBell).toHaveBeenCalledTimes(1);
          } finally {
            unmount();
          }
        }
      );
    });
  });

  describe('13. S2 成员状态 (left 成员渲染)', () => {
    it('m.left === true 成员在 RoleCard 中渲染 (已离开) 且状态为 stopped', () => {
      const leftMember: Member = {
        handle: 'oldmember',
        role: '前任专家',
        runtime: 'pi',
        state: 'stopped',
        msg: 'left mission',
        unread: 0,
        delivery: 'idle',
        left: true,
      };

      const { lastFrame } = render(<RoleCard m={leftMember} selected={false} />);
      const frame = lastFrame() || '';
      expect(frame).toContain('oldmember');
      expect(frame).toContain('(已离开)');
      expect(frame).toContain('stopped');
    });
  });

  describe('14. r001: Feed 消息区 UI 优化 (空状态与视觉层次)', () => {
    const r001Item = (
      id: number,
      kind: FeedItem['kind'],
      from: string,
      to: string[],
      body: string,
      extra?: Partial<FeedItem>
    ): FeedItem => ({
      id,
      ts: new Date('2026-11-28T10:00:00Z'),
      kind,
      from,
      to,
      body,
      ...extra,
    });

    it('空 Feed 渲染中文空状态，说明可输入消息与 @ 定向发送', () => {
      const { lastFrame } = render(<Feed feed={[]} focus="composer" />);
      const frame = lastFrame() || '';
      expect(frame).toContain('暂无消息');
      expect(frame).toContain('回车发送给全员');
      expect(frame).toContain('@成员');
      expect(frame).toContain('定向发送');
    });

    it('App 集成: initialFeed 为空时消息区显示空状态提示', () => {
      const { lastFrame } = render(
        <App title="空消息区" initialMembers={testMembers} initialFeed={[]} />
      );
      expect(lastFrame() || '').toContain('暂无消息');
    });

    it('普通消息每一行都带左侧竖线栏，正文缩进在竖线之内', () => {
      const item = r001Item(1, 'message', 'planner', [], '第一条消息的正文');
      const frame = render(<FeedLine f={item} />).lastFrame() || '';
      const lines = frame.split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        expect(line.startsWith('│')).toBe(true);
      }
      expect(lines[0]).toContain('@planner → 全员');
      expect(lines[1]).toContain('第一条消息的正文');
    });

    it('告警消息带左侧竖线栏并保留 ⚠ 标识，系统行同样带栏', () => {
      const warn = r001Item(2, 'warning', 'crew', [], '收件提示仍在输入框里未提交');
      const warnFrame = render(<FeedLine f={warn} />).lastFrame() || '';
      expect(warnFrame.startsWith('│')).toBe(true);
      expect(warnFrame).toContain('⚠');
      expect(warnFrame).toContain('收件提示仍在输入框里未提交');

      const sys = r001Item(3, 'system', 'crew', [], '@executor 已读收件箱');
      const sysFrame = render(<FeedLine f={sys} />).lastFrame() || '';
      expect(sysFrame.startsWith('│')).toBe(true);
      expect(sysFrame).toContain('@executor 已读收件箱');
    });

    it('选中项使用粗线左边栏 ┃ 且保留 ▸，与普通细线栏区分', () => {
      const item = r001Item(4, 'message', 'executor', ['planner'], '被选中的回复');
      const normal = render(<FeedLine f={item} selected={false} />).lastFrame() || '';
      const selected = render(<FeedLine f={item} selected={true} />).lastFrame() || '';
      expect(normal).toContain('│');
      expect(normal).not.toContain('┃');
      expect(selected).toContain('┃');
      expect(selected).toContain('▸');
      expect(selected).not.toEqual(normal);
    });

    it('相邻两条消息之间有一行空白分隔', () => {
      const feed: FeedItem[] = [
        r001Item(1, 'message', 'planner', [], '消息一'),
        r001Item(2, 'message', 'executor', ['planner'], '消息二'),
      ];
      const frame = render(<Feed feed={feed} focus="composer" />).lastFrame() || '';
      const lines = frame.split('\n');
      const iBody1 = lines.findIndex((l) => l.includes('消息一'));
      const iHead2 = lines.findIndex((l) => l.includes('@executor → @planner'));
      expect(iBody1).toBeGreaterThanOrEqual(0);
      expect(iHead2).toBeGreaterThan(iBody1);
      // 分隔行除去边框字符后应为空白（Feed 边框在右侧留下 │）
      expect(
        lines.slice(iBody1 + 1, iHead2).some((l) => l.replace(/[│┃]/g, '').trim() === '')
      ).toBe(true);
    });

    it('问题卡片仍渲染为圆角卡片且含 ❓ 问你 (回归)', () => {
      const q = r001Item(5, 'question', 'reviewer', [], '是否确认合并？', {
        choices: ['确认', '拒绝'],
      });
      const frame = render(<FeedLine f={q} />).lastFrame() || '';
      expect(frame).toContain('❓ 问你');
      expect(frame).toContain('╭');
      expect(frame).toContain('╰');
      expect(frame).toContain('[1] 确认');
    });
  });

  describe('15. B3/D18 Rex 生命周期事件降级与 left 渲染', () => {
    it('member_left 已提交但 roster 无 left 缓存时，MissionApp 卡片显示已离开', async () => {
      const fakeRex = new FakeRexAdapter();
      const sessionRes = await fakeRex.newSession('sess-left-event', { window: 'main', command: ['bash'] });

      await withTempMissionFixture(
        'tui-left-event',
        {
          id: 'left-event-m1',
          title: 'left event 渲染',
          rexSessionId: 'sess-left-event',
          members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: sessionRes.blockId }],
        },
        async (ctx) => {
          const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
          try {
            await tick(50);
            expect(lastFrame() || '').not.toContain('(已离开)');

            appendEvent(ctx.eventsPath, {
              type: 'member_left',
              handle: 'planner',
              block_id: sessionRes.blockId,
              reason: 'removed',
            });
            await tick(350);

            const frame = lastFrame() || '';
            expect(frame).toContain('planner');
            expect(frame).toContain('(已离开)');
            expect(frame).toContain('stopped');
          } finally {
            unmount();
          }
        }
      );
    });

    it('roster 只有 left 缓存、events 无 member_left 时，MissionApp 不把缓存当权威', async () => {
      const fakeRex = new FakeRexAdapter();
      const sessionRes = await fakeRex.newSession('sess-left-cache-only', { window: 'main', command: ['bash'] });

      await withTempMissionFixture(
        'tui-left-cache-only',
        {
          id: 'left-cache-only-m1',
          title: 'left cache 非权威',
          rexSessionId: 'sess-left-cache-only',
          members: [
            {
              handle: 'planner',
              role: 'Planner',
              runtime: 'agent',
              block_id: sessionRes.blockId,
              left: true,
            },
          ],
        },
        async (ctx) => {
          const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
          try {
            await tick(50);
            const frame = lastFrame() || '';
            expect(frame).toContain('planner');
            expect(frame).not.toContain('(已离开)');
            expect(frame).not.toContain('stopped');
          } finally {
            unmount();
          }
        }
      );
    });

    const lifecycleCases = ['program_status_removed', 'child_exited', 'block_closed'] as const;
    for (const eventName of lifecycleCases) {
      for (const wrapped of [true, false]) {
        it(`${eventName} ${wrapped ? 'session_event 包装' : '裸 block_event'}：清 live、卡片 unknown、不覆盖 daemon failed`, async () => {
          const fakeRex = new FakeRexAdapter();
          const sessionRes = await fakeRex.newSession(`sess-${eventName}-${wrapped}`, { window: 'main', command: ['bash'] });
          const blockId = sessionRes.blockId;
          const makeLifecycleEvent = () => {
            const bare =
              eventName === 'block_closed'
                ? { type: 'block_closed', payload: { block_id: blockId } }
                : {
                    type: 'block_event',
                    payload: {
                      block_id: blockId,
                      name: eventName,
                      payload:
                        eventName === 'program_status_removed'
                          ? { ids: [''], reason: 'child_exited' }
                          : { exit_code: 0 },
                    },
                  };
            return wrapped
              ? {
                  type: 'session_event',
                  payload: { session_id: sessionRes.sessionId, event: bare },
                }
              : bare;
          };

          await withTempMissionFixture(
            `tui-${eventName}-${wrapped}`,
            {
              id: `rex-${eventName}-${wrapped}`,
              title: 'Rex lifecycle degradation',
              rexSessionId: `sess-${eventName}-${wrapped}`,
              members: [{ handle: 'planner', role: 'Planner', runtime: 'agent', block_id: blockId }],
            },
            async (ctx) => {
              const { lastFrame, unmount } = render(<MissionApp context={ctx} rex={fakeRex} />);
              try {
                await tick(50);
                fakeRex.setBlockProgramStatus(blockId, {
                  state: 'idle',
                  msg: 'live idle',
                  app: 'pi',
                });
                await tick(50);
                expect(lastFrame() || '').toContain('idle · live idle');

                fakeRex.emitEvent(makeLifecycleEvent());
                await tick(50);
                let frame = lastFrame() || '';
                expect(frame).toContain('unknown');
                expect(frame).not.toContain('idle · live idle');

                appendEvent(ctx.eventsPath, {
                  type: 'member_status',
                  handle: 'planner',
                  state: 'failed',
                  msg: 'terminal failed',
                  source: 'poll',
                  exit_evidence: 'child_exited',
                });
                await tick(350);
                frame = lastFrame() || '';
                expect(frame).toContain('failed');
                expect(frame).toContain('terminal failed');

                fakeRex.emitEvent(makeLifecycleEvent());
                await tick(50);
                frame = lastFrame() || '';
                expect(frame).toContain('failed');
                expect(frame).toContain('terminal failed');
                expect(frame).not.toContain('unknown');
              } finally {
                unmount();
              }
            }
          );
        });
      }
    }
  });

  describe('16. 审计回归: mission_state 标题与未知 handle', () => {
    it('标题栏优先展示 daemon 写入的 mission_state', () => {
      const { lastFrame } = render(
        <App
          title="测试 mission_state"
          initialMembers={testMembers}
          initialFeed={[]}
          missionState="failed"
        />
      );
      expect(lastFrame() || '').toContain('FAILED');
    });

    it('无 mission_state 时标题栏显示 STARTING，不从成员快照误导性推导 SETTLED', () => {
      const idleOnlyMembers: Member[] = [
        {
          handle: 'planner',
          role: '规划任务',
          runtime: 'pi',
          block: 'block-starting',
          state: 'idle',
          msg: 'ready',
          unread: 0,
          delivery: 'idle',
        },
      ];
      const { lastFrame } = render(
        <App
          title="测试 mission_state fallback"
          initialMembers={idleOnlyMembers}
          initialFeed={[]}
        />
      );
      const frame = lastFrame() || '';
      expect(frame).toContain('STARTING');
      expect(frame).not.toContain('SETTLED');
    });

    it('composer 输入未知开头 @handle 时拒绝发送且不静默广播', async () => {
      const onSend = mock((_to: string[], _body: string) => {});
      const { stdin, lastFrame } = render(
        <App
          title="测试未知 handle"
          initialMembers={testMembers}
          initialFeed={[]}
          onSend={onSend}
        />
      );

      stdin.write('@ghost hello\r');
      await tick();

      expect(onSend).not.toHaveBeenCalled();
      expect(lastFrame() || '').toContain('Unknown handle: @ghost');
    });
  });

});
