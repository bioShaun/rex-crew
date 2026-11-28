export type MemberReadiness = 'starting' | 'busy' | 'leftover' | 'ready' | 'gone';

export interface ReadinessInput {
  hasSeenIdle: boolean;
  startTime: number;
  lastOutputTime: number;
  rexStatus?: 'idle' | 'working' | 'done' | string;
  isBlockAlive: boolean;
  isLeftover: boolean;
  composerContent?: string;
  lastNoticeText?: string;
}

/**
 * design.md §7.4:
 * 判断 notice 是否残留只看屏幕底部 composer_rows 行（默认 3 行）。
 * 聊天记录历史区回显的同一行文字不能算残留。
 */
export function checkNoticeResidual(
  captureText: string,
  noticeText: string,
  composerRows = 3
): boolean {
  if (!captureText || !noticeText) {
    return false;
  }

  const lines = captureText.split('\n');
  const bottomLines = lines.slice(-composerRows);
  const bottomSection = bottomLines.join('\n');

  if (bottomSection.includes(noticeText)) {
    return true;
  }

  // Terminal UIs may soft-wrap the notice inside the composer. Treat whitespace
  // introduced by wrapping as insignificant, but do not treat any unrelated
  // `[crew]` draft as our residual notice.
  const compactBottom = bottomSection.replace(/\s+/g, '');
  const compactNotice = noticeText.replace(/\s+/g, '');
  return compactNotice.length > 0 && compactBottom.includes(compactNotice);
}

/**
 * design.md §7.2:
 * 判定成员 readiness: starting, busy, leftover, ready, gone
 */
export function determineReadiness(
  input: ReadinessInput,
  now: number
): MemberReadiness {
  // 1. block 不存在或进程退出
  if (!input.isBlockAlive) {
    return 'gone';
  }

  // 2. 状态为 working
  if (input.rexStatus === 'working') {
    return 'busy';
  }

  // 3. 上一条 notice 仍留在输入框里
  if (input.isLeftover) {
    return 'leftover';
  }
  if (input.lastNoticeText && input.composerContent) {
    if (checkNoticeResidual(input.composerContent, input.lastNoticeText)) {
      return 'leftover';
    }
  }

  // 4. 刚启动，未见过 idle，且未超过 10 s 宽限加 2 s 安静
  if (!input.hasSeenIdle) {
    const elapsed = now - input.startTime;
    const quietElapsed = now - input.lastOutputTime;
    if (elapsed < 10000 || quietElapsed < 2000) {
      return 'starting';
    }
  }

  // 5. Rex 状态 idle/done
  if (input.rexStatus === 'idle' || input.rexStatus === 'done') {
    return 'ready';
  }

  // 6. 没有 Rex 状态的 runtime 输出安静 ≥ 3 s
  if (!input.rexStatus) {
    const quietElapsed = now - input.lastOutputTime;
    if (quietElapsed >= 3000) {
      return 'ready';
    }
    return input.hasSeenIdle ? 'busy' : 'starting';
  }

  return 'busy';
}
