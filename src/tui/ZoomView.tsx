import React, { useRef, useEffect } from 'react';
import { Box, Text, useBoxMetrics } from 'ink';

export type ZoomMode = 'none' | 'item' | 'all';

export function getZoomBodyHeight(rows: number): number {
  return Math.max(1, rows - 2);
}

export interface ZoomViewProps {
  title: string;
  content: string;
  columns: number;
  rows: number;
  scrollTop: number;
  toast?: string;
  onContentHeight?: (height: number) => void;
}

export function ZoomView({
  title,
  content,
  columns,
  rows,
  scrollTop,
  toast,
  onContentHeight,
}: ZoomViewProps) {
  const contentInnerRef = useRef(null);
  const metrics = useBoxMetrics(contentInnerRef);

  useEffect(() => {
    if (metrics && metrics.height > 0 && onContentHeight) {
      onContentHeight(metrics.height);
    }
  }, [metrics?.height, onContentHeight]);

  const bodyH = getZoomBodyHeight(rows);

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      {/* 顶部 1 行状态条（无边框）：显示视图标题与操作提示 */}
      <Box height={1} width={columns} flexDirection="row" justifyContent="space-between">
        <Text bold color="cyan">
          {title}
        </Text>
        <Text dimColor>
          {'拖拽自由选字 · y 复制全文 · v/Tab 切换单条/全量 · Esc/q 退出'}
        </Text>
      </Box>

      {/* 中间正文区：直接输出无左缩进/无边框的纯文本内容 */}
      <Box
        height={bodyH}
        width={columns}
        overflow="hidden"
        contentOffsetY={scrollTop}
        flexDirection="column"
      >
        <Box ref={contentInnerRef} flexDirection="column">
          <Text>{content}</Text>
        </Box>
      </Box>

      {/* 底部 1 行 Footer：显示 toast 或滚动状态提示 */}
      <Box height={1} width={columns} flexDirection="row" justifyContent="space-between">
        <Text color={toast ? 'yellow' : undefined} dimColor={!toast}>
          {toast || ''}
        </Text>
        <Text dimColor>{`行偏移: ${scrollTop}`}</Text>
      </Box>
    </Box>
  );
}
