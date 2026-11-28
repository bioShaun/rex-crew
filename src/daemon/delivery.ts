import type { RexAdapter } from '../rex/adapter.js';
import type { Clock } from './clock.js';
import { checkNoticeResidual } from './readiness.js';

export type DeliveryResult = 'confirmed' | 'unsubmitted' | 'unverified';
/** executeDelivery 内部结果；aborted 只表示 sendText 前放弃，不是可写入日志的投递状态。 */
export type DeliveryExecutionResult = DeliveryResult | 'aborted';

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
  /**
   * 未读 notice 才设置为 true；brief notice 不依赖 inbox 是否有未读。
   * getUnreadCount 由 daemon 注入，executeDelivery 只在 sendText 前调用一次，
   * 避免 capture 期间成员自己已经 msg read 后仍敲入过期 notice。
   */
  requireUnread?: boolean;
  getUnreadCount?: () => number | Promise<number>;
}

export interface BlockStatusDetail {
  state?: string;
  msg?: string;
}

export async function getBlockStatusDetail(
  rex: RexAdapter,
  session: string,
  blockId: string
): Promise<BlockStatusDetail | undefined> {
  try {
    const res = await rex.callBlock(session, blockId, 'program_status');
    const rec = Array.isArray(res?.records) ? res.records[0] : res;
    if (Array.isArray(res?.records) && res.records.length === 0) {
      // 查询成功但 records 为空：这是“状态缺失”，调用方必须清掉旧状态，
      // 不能把 records 容器本身误当成一条 record（B0/F13）。
      return {};
    }
    if (!rec || typeof rec !== 'object') return undefined;
    return {
      state: rec.state,
      msg: rec.msg,
    };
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
): Promise<{ result: DeliveryExecutionResult; enterRetried: boolean }> {
  const composerRows = ctx.composerRows ?? 3;
  const submitDelay = ctx.submitDelay ?? 300;
  const confirmWindow = ctx.confirmWindow ?? 1500;

  // 1. 记录投递前快照
  const preCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });

  // 2. 对未读 notice，在 sendText 前最后重读一次 inbox。capture 可能耗时，
  //    这期间成员自己执行 msg read 后，旧 notice 必须放弃；这不是可取消投递，
  //    一旦 sendText 发出就不再尝试撤回。
  if (ctx.requireUnread) {
    if (!ctx.getUnreadCount) {
      throw new Error('executeDelivery requires getUnreadCount when requireUnread is true');
    }
    const unreadCount = await ctx.getUnreadCount();
    if (unreadCount <= 0) {
      return { result: 'aborted', enterRetried: false };
    }
  }

  // 3. 发送一行 ASCII 文本
  await ctx.rex.sendText(ctx.session, ctx.blockId, noticeText);

  // 4. 等待 SUBMIT_DELAY 再发送 enter
  await ctx.clock.sleep(submitDelay);
  await ctx.rex.sendKey(ctx.session, ctx.blockId, 'enter');

  // 5. 在 CONFIRM_WINDOW 内收集证据
  // 定期轮询检查是否已 confirmed
  const startTime = ctx.clock.now();
  let lastHasResidual: boolean | undefined;

  while (ctx.clock.now() - startTime < confirmWindow) {
    await ctx.clock.sleep(100);

    const currentStatus = (await getBlockStatusDetail(ctx.rex, ctx.session, ctx.blockId))?.state;
    if (currentStatus === 'working') {
      return { result: 'confirmed', enterRetried: false };
    }

    const currentCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
    lastHasResidual = checkNoticeResidual(currentCapture, noticeText, composerRows);

    if (!lastHasResidual && currentCapture !== preCapture) {
      // notice 从底部区域消失且屏幕有更新
      return { result: 'confirmed', enterRetried: false };
    }
  }

  // 确认窗口结束，做最终判定（仅在循环未执行时兜底采集一次）
  let hasResidual = lastHasResidual;
  if (hasResidual === undefined) {
    const endStatus = (await getBlockStatusDetail(ctx.rex, ctx.session, ctx.blockId))?.state;
    if (endStatus === 'working') {
      return { result: 'confirmed', enterRetried: false };
    }
    const endCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
    hasResidual = checkNoticeResidual(endCapture, noticeText, composerRows);
  }

  if (hasResidual) {
    // notice 仍在底部输入区域、状态没变 -> 立即补发一次 enter
    await ctx.rex.sendKey(ctx.session, ctx.blockId, 'enter');

    // 补发后短暂停留复核
    await ctx.clock.sleep(200);
    const postStatus = (await getBlockStatusDetail(ctx.rex, ctx.session, ctx.blockId))?.state;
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
  let checkedInLoop = false;
  while (ctx.clock.now() - startTime < confirmWindow) {
    await ctx.clock.sleep(100);
    checkedInLoop = true;

    const currentStatus = (await getBlockStatusDetail(ctx.rex, ctx.session, ctx.blockId))?.state;
    if (currentStatus === 'working') {
      return { result: 'confirmed' };
    }

    const currentCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
    if (!checkNoticeResidual(currentCapture, noticeText, composerRows)) {
      return { result: 'confirmed' };
    }
  }

  if (!checkedInLoop) {
    const endStatus = (await getBlockStatusDetail(ctx.rex, ctx.session, ctx.blockId))?.state;
    if (endStatus === 'working') {
      return { result: 'confirmed' };
    }

    const endCapture = await ctx.rex.capture(ctx.session, ctx.blockId, { trim: true });
    if (!checkNoticeResidual(endCapture, noticeText, composerRows)) {
      return { result: 'unverified' };
    }
  }

  return { result: 'unsubmitted' };
}
