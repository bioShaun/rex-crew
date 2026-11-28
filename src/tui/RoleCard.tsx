import React from 'react';
import { Box, Text } from 'ink';
import type { Member } from './types.js';
import { STATE_COLOR, DELIVERY_TEXT } from './types.js';
import { MeasuredBox, type BoxMetricsRect } from './Feed.js';

const ROLES_PANEL_CHROME_HEIGHT = 4; // 外框上下边框 + 标题行 + 底部提示行

function extraNewlineRows(text: string | undefined): number {
  if (!text) return 0;
  return text.split('\n').length - 1;
}

/**
 * 估算 RoleCard 的实际行数。
 *
 * 卡片内所有文本都是 truncate-end，终端宽度不足不会产生额外行；但运行时
 * 状态消息等文本可能自带 `\n`，这些显式换行必须计入窗口化高度。
 */
export function estimateRoleCardHeight(m: Member): number {
  const headerRows = 1 + extraNewlineRows(m.handle) + extraNewlineRows(m.runtime);
  const roleRows = 1 + extraNewlineRows(m.role);
  const stateRows = 1 + extraNewlineRows(m.msg);
  const unreadRows = 1;
  const lastRows = m.last ? 1 + extraNewlineRows(m.last) : 0;
  return 2 + headerRows + roleRows + stateRows + unreadRows + lastRows;
}

export interface RoleCardLayout {
  tops: number[];
  heights: number[];
  totalHeight: number;
}

export interface RolesWindow {
  /** 逻辑卡片列表中的行偏移。 */
  scrollTop: number;
  /** 第一个与可视区相交的成员下标。 */
  startIndex: number;
  /** 最后一个与可视区相交的成员下标 + 1。 */
  endIndex: number;
  viewportHeight: number;
  totalHeight: number;
}

export type RoleCardMeasurements = ReadonlyMap<number, Pick<BoxMetricsRect, 'height'>>;

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function roleCardHeightAt(
  members: Member[],
  index: number,
  measured?: RoleCardMeasurements
): number {
  const measuredHeight = measured?.get(index)?.height;
  if (typeof measuredHeight === 'number' && Number.isFinite(measuredHeight) && measuredHeight > 0) {
    return Math.max(1, Math.floor(measuredHeight));
  }
  return estimateRoleCardHeight(members[index]);
}

/**
 * 计算所有角色卡在逻辑滚动内容中的垂直位置。
 *
 * measured 只采用 height：窗口化渲染后 MeasuredBox 的 top 是“当前切片内”的
 * 相对坐标，不能当作完整列表坐标；高度则可用于修正未来卡片行数变化。
 */
export function getRoleCardLayout(
  members: Member[],
  measured?: RoleCardMeasurements
): RoleCardLayout {
  const tops: number[] = [];
  const heights: number[] = [];
  let top = 0;
  for (let i = 0; i < members.length; i++) {
    const height = roleCardHeightAt(members, i, measured);
    tops.push(top);
    heights.push(height);
    top += height;
  }
  return { tops, heights, totalHeight: top };
}

/** Roles 外框内可用于卡片列表的行数（扣除边框、标题与底部提示）。 */
export function getRolesViewportHeight(panelHeight: number): number {
  return Math.max(0, nonNegativeInt(panelHeight) - ROLES_PANEL_CHROME_HEIGHT);
}

/**
 * 计算 Roles 列表的最小可视窗口。
 *
 * 滚动单位是逻辑内容行，而不是整张卡；startIndex/endIndex 只用于避免渲染
 * 完全在视口外的卡片。第一张相交卡可能只露出一部分，渲染层会用
 * scrollTop - tops[startIndex] 把它继续向上偏移。
 */
export function computeRolesWindow(
  members: Member[],
  viewportHeight: number,
  selectedIndex: number,
  scrollTop = 0,
  measured?: RoleCardMeasurements
): RolesWindow {
  const layout = getRoleCardLayout(members, measured);
  const viewport = nonNegativeInt(viewportHeight);
  const maxScrollTop = Math.max(0, layout.totalHeight - viewport);
  let nextScrollTop = Math.min(maxScrollTop, nonNegativeInt(scrollTop));

  const sel = Math.floor(selectedIndex);
  if (viewport > 0 && sel >= 0 && sel < members.length) {
    const selTop = layout.tops[sel];
    const selHeight = layout.heights[sel];
    if (selHeight >= viewport) {
      // 卡片比视口还高时无法完整显示；优先露出包含 handle/state 的顶部。
      nextScrollTop = selTop;
    } else if (selTop < nextScrollTop) {
      nextScrollTop = selTop;
    } else if (selTop + selHeight > nextScrollTop + viewport) {
      nextScrollTop = selTop + selHeight - viewport;
    }
    nextScrollTop = Math.max(0, Math.min(maxScrollTop, nextScrollTop));
  }

  let startIndex = 0;
  let endIndex = 0;
  if (members.length > 0 && viewport > 0 && layout.totalHeight > 0) {
    startIndex = layout.tops.findIndex((top, i) => top + layout.heights[i] > nextScrollTop);
    if (startIndex < 0) startIndex = members.length - 1;

    const bottom = nextScrollTop + viewport;
    endIndex = startIndex;
    while (endIndex < members.length && layout.tops[endIndex] < bottom) {
      endIndex++;
    }
  }

  return {
    scrollTop: nextScrollTop,
    startIndex,
    endIndex,
    viewportHeight: viewport,
    totalHeight: layout.totalHeight,
  };
}

export function hitTestRoleCard(
  relY: number,
  members: Member[],
  measured?: RoleCardMeasurements,
  scrollTop = 0,
  viewportHeight = Number.POSITIVE_INFINITY
): number {
  if (members.length === 0 || relY < 0) return -1;
  const viewport = Number.isFinite(viewportHeight) ? nonNegativeInt(viewportHeight) : Number.POSITIVE_INFINITY;
  if (relY >= viewport) return -1;

  const y = nonNegativeInt(relY) + nonNegativeInt(scrollTop);
  let currentTop = 0;
  for (let i = 0; i < members.length; i++) {
    const h = roleCardHeightAt(members, i, measured);
    if (y >= currentTop && y < currentTop + h) {
      return i;
    }
    currentTop += h;
  }
  return -1;
}

export function RoleCard({ m, selected }: { m: Member; selected: boolean }) {
  const isLeft = m.left === true;
  const isWorking = !isLeft && m.state === 'working';
  const dot = isWorking ? '● ' : '○ ';
  const stateColor = isLeft ? 'gray' : (STATE_COLOR[m.state] || 'gray');
  const deliveryText = isLeft ? '' : (DELIVERY_TEXT[m.delivery] || '');
  const deliveryColor =
    m.delivery === 'unsubmitted' || m.delivery === 'held_draft' || m.delivery === 'stuck'
      ? 'red'
      : 'yellow';

  return (
    <Box
      flexDirection="column"
      borderStyle={selected ? 'double' : 'round'}
      borderColor={selected ? 'cyan' : 'gray'}
      paddingX={1}
      flexShrink={0}
    >
      <Text wrap="truncate-end">
        <Text color={stateColor}>{dot}</Text>
        <Text bold dimColor={isLeft}>{m.handle}</Text>
        {isLeft ? <Text dimColor>{' (已离开)'}</Text> : null}
        <Text dimColor>{'  ' + m.runtime}</Text>
      </Text>
      <Text dimColor wrap="truncate-end">
        {m.role}
      </Text>
      <Text wrap="truncate-end" dimColor={isLeft}>
        <Text color={stateColor}>{isLeft ? 'stopped' : m.state}</Text>
        {m.msg ? ` · ${m.msg}` : ''}
      </Text>
      <Text wrap="truncate-end" dimColor={isLeft}>
        {`未读 ${m.unread}`}
        <Text color={deliveryColor}>
          {deliveryText ? ' · ' + deliveryText : ''}
        </Text>
      </Text>
      {m.last ? <Text dimColor wrap="truncate-end">{'最近 ' + m.last}</Text> : null}
    </Box>
  );
}

export function RolesList({
  members,
  selIndex,
  focus,
  width = 36,
  height,
  scrollTop = 0,
  measuredCards,
  onMeasureCard,
}: {
  members: Member[];
  selIndex: number;
  focus: string;
  width?: number;
  /** 外框总高；未传入时按内容自然高度渲染（主要用于独立组件测试）。 */
  height?: number;
  /** 逻辑角色列表中的行偏移。 */
  scrollTop?: number;
  measuredCards?: RoleCardMeasurements;
  onMeasureCard?: (index: number, metrics: BoxMetricsRect) => void;
}) {
  const layout = getRoleCardLayout(members, measuredCards);
  const panelHeight = nonNegativeInt(height ?? layout.totalHeight + ROLES_PANEL_CHROME_HEIGHT);
  const viewportHeight = getRolesViewportHeight(panelHeight);
  const window = computeRolesWindow(members, viewportHeight, selIndex, scrollTop, measuredCards);
  const firstVisibleTop = layout.tops[window.startIndex] ?? 0;
  const sliceOffset = Math.max(0, window.scrollTop - firstVisibleTop);

  const visibleEntries: Array<{ member: Member; index: number }> = [];
  for (let i = window.startIndex; i < window.endIndex; i++) {
    visibleEntries.push({ member: members[i], index: i });
  }

  return (
    <Box
      flexDirection="column"
      width={width}
      height={panelHeight}
      borderStyle="round"
      borderColor={focus === 'roles' ? 'cyan' : 'gray'}
      paddingX={0}
    >
      <Box height={1} flexShrink={0}>
        <Text bold>{' Roles'}</Text>
      </Box>
      <Box
        flexDirection="column"
        height={window.viewportHeight}
        flexShrink={0}
        overflow="hidden"
        contentOffsetY={sliceOffset}
      >
        <Box flexDirection="column" flexShrink={0}>
          {visibleEntries.map(({ member, index }) => (
            <MeasuredBox key={member.handle} index={index} onMeasure={onMeasureCard}>
              <RoleCard m={member} selected={focus === 'roles' && index === selIndex} />
            </MeasuredBox>
          ))}
        </Box>
      </Box>
      <Box height={1} flexShrink={0}>
        {focus === 'roles' ? (
          <Text color="cyan" wrap="truncate-end">
            {' ↑↓ 选择 · Enter/双击 跳 pane'}
          </Text>
        ) : (
          <Text dimColor wrap="truncate-end">
            {' Tab/点击切至此栏 · 双击跳 pane'}
          </Text>
        )}
      </Box>
    </Box>
  );
}
