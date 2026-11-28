import React from 'react';
import { Box, Text, useCursor } from 'ink';
import stringWidth from 'string-width';

export interface ComposerProps {
  text: string;
  cursor: number;
  focus: boolean;
  prompt?: string;
  rows?: number;
  /** composer box 的总宽（含边框）；缺省不做截断换算（旧行为） */
  width?: number;
}

/**
 * B8/#24：计算 composer 光标在 box 内的 x 列（0 = box 左边框列，1 = 首个内部列）。
 * 文本以 truncate-start 渲染：超出内部宽度时头部被截掉，光标 x 必须按可见窗口
 * 换算，而不是从文本开头量——否则长文本下 x 会越出 box 甚至终端宽度。
 * 契约：返回值恒在 [1, contentWidth] 内（不落在边框或 box 之外）；
 * 光标位于被截掉的头部区域时夹到最左内部列；末端位置可合并到最右内部列。
 * 宽字符跨截断边界时最多差 1 列，精确观感属 M4 人工验收。
 */
export function computeComposerCursorX(
  prompt: string,
  text: string,
  cursor: number,
  contentWidth: number
): number {
  const width = Math.max(1, Math.floor(contentWidth));
  const beforeCursor = stringWidth(prompt + text.slice(0, cursor));
  const totalWidth = stringWidth(prompt + text);
  const hiddenCols = Math.max(0, totalWidth - width);
  const visibleCursor = beforeCursor - hiddenCols;
  return 1 + Math.min(Math.max(visibleCursor, 0), width - 1);
}

export function Composer({
  text,
  cursor,
  focus,
  prompt = '› ',
  rows = 24,
  width,
}: ComposerProps) {
  try {
    const { setCursorPosition } = useCursor();
    const composerRow = rows - 3;
    // #24：文本按 truncate-start 渲染，x 必须按可见窗口换算并夹在 box 内部；
    // 未传 width 时保持旧行为（不做截断换算）。
    const contentWidth =
      typeof width === 'number' && Number.isFinite(width) ? width - 2 : Number.POSITIVE_INFINITY;
    setCursorPosition(
      focus
        ? {
            x: computeComposerCursorX(prompt, text, cursor, contentWidth),
            y: composerRow,
          }
        : undefined
    );
  } catch {
    // Graceful fallback in non-tty or test environment
  }

  return (
    <Box height={3} borderStyle="round" borderColor={focus ? 'cyan' : 'gray'}>
      {text ? (
        <Text wrap="truncate-start">{prompt + text}</Text>
      ) : (
        <Text wrap="truncate-end">
          {prompt}
          <Text dimColor>
            {focus ? '@成员 消息… 无 @ 则发给全员；/a 1 回答问题' : ''}
          </Text>
        </Text>
      )}
    </Box>
  );
}
