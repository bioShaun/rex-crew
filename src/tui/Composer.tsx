import React from 'react';
import { Box, Text, useCursor } from 'ink';
import stringWidth from 'string-width';

export interface ComposerProps {
  text: string;
  cursor: number;
  focus: boolean;
  prompt?: string;
  rows?: number;
}

export function Composer({
  text,
  cursor,
  focus,
  prompt = '› ',
  rows = 24,
}: ComposerProps) {
  try {
    const { setCursorPosition } = useCursor();
    const composerRow = rows - 3;
    setCursorPosition(
      focus
        ? {
            x: 1 + stringWidth(prompt + text.slice(0, cursor)),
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
