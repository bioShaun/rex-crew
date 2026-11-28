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

function questionQid(item: FeedItem): number {
  return item.qid ?? item.id;
}

// D9：提示 `/a #<qid>` 定址形式；无 choices 的问题（N8）提示自由文本回答。
function formatQuestionStatus(item: FeedItem): string {
  if (item.answered) return `已回答：${item.answered}`;
  const hasChoices = Array.isArray(item.choices) && item.choices.length > 0;
  return hasChoices ? '输入 /a [#qid] <序号> [附注] 回答' : '输入 /a [#qid] <回答> 回答';
}

function formatQuestionTitle(item: FeedItem, head: string, selected?: boolean): string {
  return `${selected ? '▸ ' : ''}${head}  ❓ 问你 (#${questionQid(item)})`;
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
    const parts = [formatQuestionTitle(item, head), item.body];
    const choicesLine = formatQuestionChoices(item.choices);
    if (choicesLine) parts.push(choicesLine);
    parts.push(formatQuestionStatus(item));
    return parts.join('\n');
  }

  return `${head}\n${item.body}`;
}

export function formatFeedAllPlainText(feed: FeedItem[]): string {
  return feed.map(formatFeedItemPlainText).join('\n\n');
}

function feedLineBarProps(f: FeedItem, selected?: boolean) {
  const borderLeftColor = selected
    ? 'cyan'
    : f.kind === 'warning'
      ? 'red'
      : f.kind === 'system'
        ? 'gray'
        : f.from === 'human'
          ? 'cyan'
          : 'blue';
  return {
    borderStyle: (selected ? 'bold' : 'single') as 'bold' | 'single',
    borderTop: false,
    borderBottom: false,
    borderRight: false,
    borderLeftColor,
    paddingLeft: 1,
  };
}

export function FeedLine({ f, selected }: { f: FeedItem; selected?: boolean }) {
  const timeStr = hhmm(f.ts);
  const prefix = selected ? <Text color="cyan" bold>{'▸ '}</Text> : null;

  const head = formatFeedHead(f);
  if (f.kind === 'question') {
    const qTitle = formatQuestionTitle(f, head, selected);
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
        <Text dimColor>{formatQuestionStatus(f)}</Text>
      </Box>
    );
  }

  const bar = feedLineBarProps(f, selected);

  if (f.kind === 'system') {
    return (
      <Box flexDirection="column" flexShrink={0} {...bar}>
        <Text dimColor>
          {prefix}
          {`${timeStr} ${f.body}`}
        </Text>
      </Box>
    );
  }

  if (f.kind === 'warning') {
    return (
      <Box flexDirection="column" flexShrink={0} {...bar}>
        <Text color="red" bold>
          {prefix}
          {`${timeStr} ⚠ ${f.body}`}
        </Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" flexShrink={0} {...bar}>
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
      {feed.length === 0 ? (
        <Box
          ref={contentRef}
          flexDirection="column"
          flexShrink={0}
          paddingX={1}
          paddingY={1}
        >
          <Text dimColor bold>
            {'◆ 暂无消息'}
          </Text>
          <Text dimColor>{'· 在下方输入框输入消息，回车发送给全员'}</Text>
          <Text dimColor>{'· 开头加 @成员 可定向发送，例如 @planner 你好'}</Text>
          <Text dimColor>{'· Tab 在 输入框 / 成员列表 / 消息区 之间切换焦点'}</Text>
        </Box>
      ) : (
        <Box ref={contentRef} flexDirection="column" flexShrink={0} paddingX={1}>
          {feed.map((f, i) => (
            <React.Fragment key={f.id}>
              {i > 0 ? <Box height={1} /> : null}
              <MeasuredBox index={i} onMeasure={onMeasureItem}>
                <FeedLine f={f} selected={focus === 'feed' && i === selectedIndex} />
              </MeasuredBox>
            </React.Fragment>
          ))}
        </Box>
      )}
    </Box>
  );
}
