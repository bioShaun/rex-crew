import { describe, it, expect, mock, afterEach } from 'bun:test';
import { EventEmitter } from 'node:events';
import React from 'react';
import { render, cleanup } from 'ink-testing-library';
import { App } from '../src/tui/App.js';
import {
  RolesList,
  computeRolesWindow,
  estimateRoleCardHeight,
  hitTestRoleCard,
} from '../src/tui/RoleCard.js';
import type { Member } from '../src/tui/types.js';

const tick = (ms: number = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function makeMember(index: number): Member {
  return {
    handle: `member${index}`,
    role: `角色 ${index}`,
    runtime: 'pi',
    state: 'idle',
    msg: 'ready',
    unread: 0,
    delivery: 'idle',
  };
}

function makeMembers(count: number): Member[] {
  return Array.from({ length: count }, (_, i) => makeMember(i));
}

describe('Roles 成员列表滚动/窗口化 (#23)', () => {
  afterEach(() => {
    cleanup();
  });

  it('computeRolesWindow 用行偏移计算可视窗口，并保持选中卡可见', () => {
    const members = makeMembers(6); // 每张卡 6 行，总高 36 行
    const window = computeRolesWindow(members, 18, 4, 0);
    expect(window.totalHeight).toBe(36);
    expect(window.viewportHeight).toBe(18);
    // member4 覆盖逻辑行 24..29；18 行视口底对齐后 scrollTop = 30 - 18 = 12
    expect(window.scrollTop).toBe(12);
    // endIndex 为开区间：可视行 [12,30) 恰好只包含 member2/3/4
    expect(window.startIndex).toBe(2);
    expect(window.endIndex).toBe(5);

    // 选中项已经在视口内时保留原滚动位置，避免每次选择都跳动
    const steady = computeRolesWindow(members, 18, 2, 6);
    expect(steady.scrollTop).toBe(6);

    // 向上选中视口外成员时滚动到其顶部
    const up = computeRolesWindow(members, 18, 0, 12);
    expect(up.scrollTop).toBe(0);

    // 视口比一张卡还矮时优先显示选中卡顶部（handle/state 在上方）
    const tiny = computeRolesWindow(members, 4, 2, 0);
    expect(tiny.scrollTop).toBe(12);
    expect(tiny.startIndex).toBe(2);
    expect(tiny.endIndex).toBe(3);
  });

  it('hitTestRoleCard 命中测试加上滚动偏移，并忽略视口外的点击', () => {
    const members = makeMembers(6);

    // scrollTop=12 时，视口第 0 行是 member2 的第 0 行
    expect(hitTestRoleCard(0, members, undefined, 12, 18)).toBe(2);
    expect(hitTestRoleCard(17, members, undefined, 12, 18)).toBe(4);
    // 视口高 18 行，relY=18 已经在视口外；不得命中逻辑上的 member5
    expect(hitTestRoleCard(18, members, undefined, 12, 18)).toBe(-1);
  });

  it('estimateRoleCardHeight 计入卡片文本中的换行，窗口无需猜测实际高度', () => {
    const multiline = {
      ...makeMember(0),
      msg: 'line1\nline2\nline3',
    };
    expect(estimateRoleCardHeight(multiline)).toBe(8);

    const multilineLast = {
      ...makeMember(1),
      last: 'recent1\nrecent2',
    };
    expect(estimateRoleCardHeight(multilineLast)).toBe(8);
  });

  it('窗口与命中计算支持可变高度卡片落在视口边界的部分可见情况', () => {
    const members = makeMembers(6).map((m, i) =>
      i % 2 === 1 ? { ...m, last: `recent-${i}` } : m
    );
    // 高度依次为 6/7/6/7/6/7，tops 为 0/6/13/19/26/32。
    const window = computeRolesWindow(members, 18, 5, 0);
    expect(window.scrollTop).toBe(21);
    expect(window.startIndex).toBe(3);
    expect(window.endIndex).toBe(6);

    // scrollTop=21 落在 member3（19..25）内：视口第一行命中部分可见的 member3。
    expect(hitTestRoleCard(0, members, undefined, 21, 18)).toBe(3);
    expect(hitTestRoleCard(17, members, undefined, 21, 18)).toBe(5);
  });

  it('RolesList 只挂载与滚动视口相交的卡片', async () => {
    const members = makeMembers(6);
    const measuredIndexes = new Set<number>();
    const { lastFrame } = render(
      <RolesList
        members={members}
        selIndex={4}
        focus="roles"
        height={22}
        scrollTop={12}
        onMeasureCard={(index) => {
          measuredIndexes.add(index);
        }}
      />
    );
    await tick(40);

    expect([...measuredIndexes].sort((a, b) => a - b)).toEqual([2, 3, 4]);
    const frame = lastFrame() || '';
    expect(frame).toContain('member4');
    expect(frame).not.toContain('member0');
    expect(frame).not.toContain('member5');
  });

  it('roles focus 下多次按 ↓ 后，选中成员卡片在默认高度终端中可见', async () => {
    const members = makeMembers(6);
    const { stdin, lastFrame } = render(
      <App title="Roles 窗口" initialMembers={members} initialFeed={[]} />
    );

    stdin.write('\t');
    await tick();
    expect(lastFrame() || '').toContain('焦点:roles');

    for (let i = 0; i < 4; i++) {
      stdin.write('\u001b[B');
      await tick();
    }

    const frame = lastFrame() || '';
    expect(frame).toContain('member4');
    // 完全滚出视口的成员不再占用可视行。
    expect(frame).not.toContain('member0');
    expect(frame).not.toContain('member1');
  });

  it('终端高度不足时选中成员仍可见，且输出不超出终端行数', async () => {
    const members = makeMembers(6);
    const view = render(
      <App title="小终端 Roles" initialMembers={members} initialFeed={[]} />
    );

    Object.defineProperty(view.stdout, 'rows', { value: 12, configurable: true });
    view.stdout.emit('resize');
    await tick(40);

    view.stdin.write('\t');
    await tick();
    for (let i = 0; i < 2; i++) {
      view.stdin.write('\u001b[B');
      await tick();
    }

    const frame = view.lastFrame() || '';
    expect(frame).toContain(' Roles');
    expect(frame).toContain('member2');
    expect(frame).toContain('↑↓ 选择 · Enter/双击 跳 pane');
    expect(frame).not.toContain('member5');
    const lines = frame.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    expect(lines.length).toBeLessThanOrEqual(12);
  });

  it('滚动后点击可视窗口内的卡片会选中实际看到的成员', async () => {
    const members = makeMembers(6);
    const onJump = mock((_member: Member) => {});
    const mouseEmitter = new EventEmitter();
    const { stdin } = render(
      <App
        title="Roles 鼠标命中"
        initialMembers={members}
        initialFeed={[]}
        mouseEmitter={mouseEmitter}
        onJump={onJump}
      />
    );

    stdin.write('\t');
    await tick();
    for (let i = 0; i < 4; i++) {
      stdin.write('\u001b[B');
      await tick();
    }

    // 默认 24 行终端下 member4 底对齐后 scrollTop=12；视口第一行是 member2。
    // Roles 视口从终端 y=3 开始，因此 y=4 命中 member2 的第 1 行。
    mouseEmitter.emit('mouse', { action: 'press', button: 'left', x: 70, y: 4 });
    await tick();
    stdin.write('\r');
    await tick();

    expect(onJump).toHaveBeenCalled();
    expect(onJump.mock.calls[0][0].handle).toBe('member2');
  });
});
