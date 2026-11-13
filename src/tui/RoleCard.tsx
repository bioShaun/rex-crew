import React from 'react';
import { Box, Text } from 'ink';
import type { Member } from './types.js';
import { STATE_COLOR, DELIVERY_TEXT } from './types.js';
import { MeasuredBox, type BoxMetricsRect } from './Feed.js';

export function estimateRoleCardHeight(m: Member): number {
  return m.last ? 7 : 6;
}

export function hitTestRoleCard(
  relY: number,
  members: Member[],
  measured?: Map<number, BoxMetricsRect>
): number {
  if (members.length === 0 || relY < 0) return -1;
  let currentTop = 0;
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    const mBox = measured?.get(i);
    const top = mBox ? mBox.top : currentTop;
    const h = mBox ? mBox.height : estimateRoleCardHeight(m);
    if (relY >= top && relY < top + h) {
      return i;
    }
    currentTop = top + h;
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
  onMeasureCard,
}: {
  members: Member[];
  selIndex: number;
  focus: string;
  width?: number;
  onMeasureCard?: (index: number, metrics: BoxMetricsRect) => void;
}) {
  return (
    <Box
      flexDirection="column"
      width={width}
      borderStyle="round"
      borderColor={focus === 'roles' ? 'cyan' : 'gray'}
      paddingX={0}
    >
      <Text bold>{' Roles'}</Text>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
        {members.map((m, i) => (
          <MeasuredBox key={m.handle} index={i} onMeasure={onMeasureCard}>
            <RoleCard m={m} selected={focus === 'roles' && i === selIndex} />
          </MeasuredBox>
        ))}
      </Box>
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
  );
}
