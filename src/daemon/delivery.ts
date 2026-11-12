import type { RexAdapter } from '../rex/adapter.js';
import type { Clock } from './clock.js';
import { checkNoticeResidual } from './readiness.js';

export type DeliveryResult = 'confirmed' | 'unsubmitted' | 'unverified';

export interface DeliveryContext {
  session: string;
  blockId: string;
  handle: string;
  missionId: string;
  rex: RexAdapter;
  clock: Clock;
  composerRows?: number;
  submitDelay?: number;
  confirmWindow?: number;
}

export async function getBlockStatus(
  rex: RexAdapter,
  session: string,
  blockId: string
): Promise<string | undefined> {
  try {
    const res = await rex.callBlock(session, blockId, 'program_status');
    const rec = res?.records?.[0] || res;
    return rec?.state;
  } catch {
    return undefined;
  }
}

/**
 * design.md §7.3 一次投递
 */
export async function executeDelivery(
  noticeText: string,
  ctx: DeliveryContext
): Promise<{ result: DeliveryResult; enterRetried: boolean }> {
  const composerRows = ctx.composerRows ?? 3;
  const submitDelay = ctx.submitDelay ?? 300;
  const confirmWindow = ctx.confirmWindow ?? 1500;

  // 1. 记录投递前快照
  const preCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
  const preStatus = await getBlockStatus(ctx.rex, ctx.session, ctx.blockId);

  // 2. 发送一行 ASCII 文本
  await ctx.rex.sendText(ctx.session, ctx.blockId, noticeText);

  // 3. 等待 SUBMIT_DELAY 再发送 enter
  await ctx.clock.sleep(submitDelay);
  await ctx.rex.sendKey(ctx.session, ctx.blockId, 'enter');

  // 4. 在 CONFIRM_WINDOW 内收集证据
  // 定期轮询检查是否已 confirmed
  const startTime = ctx.clock.now();
  let confirmed = false;
  let enterRetried = false;

  while (ctx.clock.now() - startTime < confirmWindow) {
    await ctx.clock.sleep(100);

    const currentStatus = await getBlockStatus(ctx.rex, ctx.session, ctx.blockId);
    if (currentStatus === 'working') {
      return { result: 'confirmed', enterRetried: false };
    }

    const currentCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
    const isResidual = checkNoticeResidual(currentCapture, noticeText, composerRows);

    if (!isResidual && currentCapture !== preCapture) {
      // notice 从底部区域消失且屏幕有更新
      return { result: 'confirmed', enterRetried: false };
    }
  }

  // 确认窗口结束，做最终判定
  const endStatus = await getBlockStatus(ctx.rex, ctx.session, ctx.blockId);
  if (endStatus === 'working') {
    return { result: 'confirmed', enterRetried: false };
  }

  const endCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
  const hasResidual = checkNoticeResidual(endCapture, noticeText, composerRows);

  if (hasResidual) {
    // notice 仍在底部输入区域、状态没变 -> 立即补发一次 enter
    enterRetried = true;
    await ctx.rex.sendKey(ctx.session, ctx.blockId, 'enter');

    // 补发后短暂停留复核
    await ctx.clock.sleep(200);
    const postStatus = await getBlockStatus(ctx.rex, ctx.session, ctx.blockId);
    if (postStatus === 'working') {
      return { result: 'confirmed', enterRetried: true };
    }

    const postCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
    if (!checkNoticeResidual(postCapture, noticeText, composerRows)) {
      return { result: 'confirmed', enterRetried: true };
    }

    // 仍残留就进入 leftover
    return { result: 'unsubmitted', enterRetried: true };
  }

  // 既没有 working，但 notice 也不在底部残留（证据不明确）
  return { result: 'unverified', enterRetried: false };
}

/**
 * design.md §7.4 残留与重试 (只补回车)
 */
export async function retryLeftoverEnter(
  noticeText: string,
  ctx: DeliveryContext
): Promise<{ result: DeliveryResult }> {
  const composerRows = ctx.composerRows ?? 3;
  const confirmWindow = ctx.confirmWindow ?? 1500;

  // 补发回车
  await ctx.rex.sendKey(ctx.session, ctx.blockId, 'enter');

  const startTime = ctx.clock.now();
  while (ctx.clock.now() - startTime < confirmWindow) {
    await ctx.clock.sleep(100);

    const currentStatus = await getBlockStatus(ctx.rex, ctx.session, ctx.blockId);
    if (currentStatus === 'working') {
      return { result: 'confirmed' };
    }

    const currentCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
    if (!checkNoticeResidual(currentCapture, noticeText, composerRows)) {
      return { result: 'confirmed' };
    }
  }

  const endStatus = await getBlockStatus(ctx.rex, ctx.session, ctx.blockId);
  if (endStatus === 'working') {
    return { result: 'confirmed' };
  }

  const endCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
  if (checkNoticeResidual(endCapture, noticeText, composerRows)) {
    return { result: 'unsubmitted' };
  }

  return { result: 'unverified' };
}
