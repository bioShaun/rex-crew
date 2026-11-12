import React from 'react';
import { Box, Text } from 'ink';
import type { FeedItem } from './types.js';

export const hhmm = (d: Date | string) => {
  const date = typeof d === 'string' ? new Date(d) : d;
  return date.toTimeString().slice(0, 5);
};

export const who = (h: string) => (h === 'human' ? '你' : h === 'crew' ? '·' : `@${h}`);

export function FeedLine({ f }: { f: FeedItem }) {
  const timeStr = hhmm(f.ts);
  const head = `${timeStr} ${who(f.from)}${
    f.to.length ? ' → ' + f.to.map(who).join(' ') : f.kind === 'message' ? ' → 全员' : ''
  }`;

  if (f.kind === 'system') {
    return <Text dimColor>{`${timeStr} ${f.body}`}</Text>;
  }

  if (f.kind === 'warning') {
    return <Text color="red">{`${timeStr} ⚠ ${f.body}`}</Text>;
  }

  if (f.kind === 'question') {
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={f.answered ? 'gray' : 'magenta'}
        paddingX={1}
        flexShrink={0}
      >
        <Text color="magenta">{`${head}  ❓ 问你`}</Text>
        <Text>{f.body}</Text>
        {f.choices && f.choices.length > 0 && (
          <Text>{f.choices.map((c, i) => `[${i + 1}] ${c}`).join('   ')}</Text>
        )}
        <Text dimColor>
          {f.answered ? `已回答：${f.answered}` : '输入 /a <序号> [附注] 回答'}
        </Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text color={f.from === 'human' ? 'cyan' : 'blue'} bold>
        {head}
      </Text>
      <Box paddingLeft={2}>
        <Text>{f.body}</Text>
      </Box>
    </Box>
  );
}

export interface FeedProps {
  feed: FeedItem[];
  focus: string;
  top?: number;
  height?: number;
  viewRef?: any;
  contentRef?: any;
}

export function Feed({ feed, focus, top = 0, height, viewRef, contentRef }: FeedProps) {
  return (
    <Box
      ref={viewRef}
      height={height}
      overflow="hidden"
      contentOffsetY={top}
      flexDirection="column"
      borderStyle="round"
      borderColor={focus === 'feed' ? 'cyan' : 'gray'}
    >
      <Box ref={contentRef} flexDirection="column" flexShrink={0} paddingX={1}>
        {feed.map((f) => (
          <FeedLine key={f.id} f={f} />
        ))}
      </Box>
    </Box>
  );
}
