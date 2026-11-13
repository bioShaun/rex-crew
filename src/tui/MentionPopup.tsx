import React from 'react';
import { Box, Text } from 'ink';
import type { Member } from './types.js';
import { STATE_COLOR } from './types.js';

export interface MentionPopupProps {
  members: Member[];
  selectedIndex: number;
  width: number;
  maxItems?: number;
}

export function getMentionMaxItems(feedH: number): number {
  return Math.max(2, Math.min(6, feedH - 2));
}

export function getMentionPopupWindow(
  total: number,
  selectedIndex: number,
  width: number,
  maxItems = 5
): { popupWidth: number; limit: number; winStart: number; visibleCount: number } {
  const popupWidth = Math.min(width, 56);
  const limit = Math.max(1, maxItems);
  const winStart =
    total > limit && selectedIndex >= limit
      ? Math.min(selectedIndex - limit + 1, total - limit)
      : 0;
  return { popupWidth, limit, winStart, visibleCount: Math.min(total, limit) };
}

export function hitTestMentionPopup(
  x: number,
  y: number,
  leftWidth: number,
  feedH: number,
  total: number,
  selectedIndex: number
): { inside: boolean; memberIndex: number } {
  const { popupWidth, winStart, visibleCount } = getMentionPopupWindow(
    total,
    selectedIndex,
    leftWidth,
    getMentionMaxItems(feedH)
  );
  const popupH = visibleCount + 2;
  const popupTop = feedH + 1 - popupH;
  if (x < 0 || x >= popupWidth || y < popupTop || y > feedH) {
    return { inside: false, memberIndex: -1 };
  }
  const rowInPopup = y - popupTop - 1;
  const memberIndex =
    rowInPopup >= 0 && rowInPopup < visibleCount ? winStart + rowInPopup : -1;
  return { inside: true, memberIndex };
}

export function MentionPopup({
  members,
  selectedIndex,
  width,
  maxItems = 5,
}: MentionPopupProps) {
  if (members.length === 0) return null;

  const { popupWidth, limit, winStart } = getMentionPopupWindow(
    members.length,
    selectedIndex,
    width,
    maxItems
  );
  const visible = members.slice(winStart, winStart + limit);

  return (
    <Box
      position="absolute"
      bottom={3}
      left={0}
      width={popupWidth}
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
    >
      {visible.map((m, idx) => {
        const actualIndex = winStart + idx;
        const isSelected = actualIndex === selectedIndex;
        const color = STATE_COLOR[m.state] || 'gray';
        return (
          <Box key={m.handle} flexDirection="row" justifyContent="space-between">
            <Text wrap="truncate-end">
              <Text color={isSelected ? 'cyan' : undefined} bold={isSelected}>
                {isSelected ? '▸ ' : '  '}@{m.handle}
              </Text>
              <Text dimColor>{m.role ? ` · ${m.role}` : ''}</Text>
            </Text>
            <Text wrap="truncate-end">
              <Text dimColor>{m.runtime ? `${m.runtime} ` : ''}</Text>
              <Text color={color}>{m.state}</Text>
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
