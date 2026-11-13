import React, { useRef, useEffect } from 'react';
import { Box, Text, useBoxMetrics } from 'ink';
import type { FeedItem } from './types.js';

export interface BoxMetricsRect {
  top: number;
  height: number;
}

export function MeasuredBox({
  index,
  onMeasure,
  children,
}: {
  index: number;
  onMeasure?: (index: number, metrics: BoxMetricsRect) => void;
  children: React.ReactNode;
}) {
  const ref = useRef(null);
  const metrics = useBoxMetrics(ref);

  useEffect(() => {
    if (metrics && metrics.height > 0 && onMeasure) {
      onMeasure(index, { top: metrics.top, height: metrics.height });
    }
  }, [metrics?.top, metrics?.height, index, onMeasure]);

  return (
    <Box ref={ref} flexDirection="column">
      {children}
    </Box>
  );
}

export const hhmm = (d: Date | string) => {
  const date = typeof d === 'string' ? new Date(d) : d;
  return date.toTimeString().slice(0, 5);
};

export const who = (h: string) => (h === 'human' ? '你' : h === 'crew' ? '·' : `@${h}`);

function formatFeedHead(item: FeedItem): string {
  const timeStr = hhmm(item.ts);
  let target = '';
  if (item.to.length > 0) {
    target = ' → ' + item.to.map(who).join(' ');
  } else if (item.kind === 'message') {
    target = ' → 全员';
  }
  return `${timeStr} ${who(item.from)}${target}`;
}

function formatQuestionChoices(choices?: string[]): string | null {
  if (!choices || choices.length === 0) return null;
  return choices.map((c, i) => `[${i + 1}] ${c}`).join('   ');
}

function formatQuestionStatus(answered?: string): string {
  return answered ? `已回答：${answered}` : '输入 /a <序号> [附注] 回答';
}

export function formatFeedItemPlainText(item: FeedItem): string {
  const timeStr = hhmm(item.ts);
  if (item.kind === 'system') {
    return `${timeStr} ${item.body}`;
  }
  if (item.kind === 'warning') {
    return `${timeStr} ⚠ ${item.body}`;
  }

  const head = formatFeedHead(item);
  if (item.kind === 'question') {
    const parts = [`${head}  ❓ 问你`, item.body];
    const choicesLine = formatQuestionChoices(item.choices);
    if (choicesLine) parts.push(choicesLine);
    parts.push(formatQuestionStatus(item.answered));
    return parts.join('\n');
  }

  return `${head}\n${item.body}`;
}

export function formatFeedAllPlainText(feed: FeedItem[]): string {
  return feed.map(formatFeedItemPlainText).join('\n\n');
}

export function FeedLine({ f, selected }: { f: FeedItem; selected?: boolean }) {
  const timeStr = hhmm(f.ts);
  const prefix = selected ? <Text color="cyan" bold>{'▸ '}</Text> : null;

  if (f.kind === 'system') {
    return (
      <Text dimColor>
        {prefix}
        {`${timeStr} ${f.body}`}
      </Text>
    );
  }

  if (f.kind === 'warning') {
    return (
      <Text color="red">
        {prefix}
        {`${timeStr} ⚠ ${f.body}`}
      </Text>
    );
  }

  const head = formatFeedHead(f);
  if (f.kind === 'question') {
    const qTitle = `${selected ? '▸ ' : ''}${head}  ❓ 问你`;
    const choicesLine = formatQuestionChoices(f.choices);
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={selected ? 'cyan' : (f.answered ? 'gray' : 'magenta')}
        paddingX={1}
        flexShrink={0}
      >
        <Text color={selected ? 'cyan' : 'magenta'}>{qTitle}</Text>
        <Text>{f.body}</Text>
        {choicesLine && <Text>{choicesLine}</Text>}
        <Text dimColor>{formatQuestionStatus(f.answered)}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text color={f.from === 'human' ? 'cyan' : 'blue'} bold>
        {prefix}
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
  selectedIndex?: number;
  top?: number;
  height?: number;
  viewRef?: any;
  contentRef?: any;
  onMeasureItem?: (index: number, metrics: BoxMetricsRect) => void;
}

export function Feed({
  feed,
  focus,
  selectedIndex,
  top = 0,
  height,
  viewRef,
  contentRef,
  onMeasureItem,
}: FeedProps) {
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
        {feed.map((f, i) => (
          <MeasuredBox key={f.id} index={i} onMeasure={onMeasureItem}>
            <FeedLine f={f} selected={focus === 'feed' && i === selectedIndex} />
          </MeasuredBox>
        ))}
      </Box>
    </Box>
  );
}
