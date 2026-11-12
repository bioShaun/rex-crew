import React from 'react';
import { Box, Text } from 'ink';
import type { Member } from './types.js';
import { STATE_COLOR, DELIVERY_TEXT } from './types.js';

export function RoleCard({ m, selected }: { m: Member; selected: boolean }) {
  const isWorking = m.state === 'working';
  const dot = isWorking ? '● ' : '○ ';
  const stateColor = STATE_COLOR[m.state] || 'gray';
  const deliveryText = DELIVERY_TEXT[m.delivery] || '';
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
      <Text>
        <Text color={stateColor}>{dot}</Text>
        <Text bold>{m.handle}</Text>
        <Text dimColor>{'  ' + m.runtime}</Text>
      </Text>
      <Text dimColor wrap="truncate-end">
        {m.role}
      </Text>
      <Text wrap="truncate-end">
        <Text color={stateColor}>{m.state}</Text>
        {m.msg ? ` · ${m.msg}` : ''}
      </Text>
      <Text wrap="truncate-end">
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
}: {
  members: Member[];
  selIndex: number;
  focus: string;
  width?: number;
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
          <RoleCard key={m.handle} m={m} selected={focus === 'roles' && i === selIndex} />
        ))}
      </Box>
      <Text dimColor wrap="truncate-end">
        {' ↑↓ 选择 · Enter 跳到 pane'}
      </Text>
    </Box>
  );
}
