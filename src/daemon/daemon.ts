import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RexAdapter, RexSubscription, BlockInfo } from '../rex/adapter.js';
import { CliRexAdapter } from '../rex/cli.js';
import { type Clock, SystemClock } from './clock.js';
import { acquireDaemonLock, type DaemonLock } from './lock.js';
import { determineReadiness } from './readiness.js';
import {
  executeDelivery,
  retryLeftoverEnter,
  getBlockStatusDetail,
  type DeliveryContext,
} from './delivery.js';
import { computeMissionState, type MissionState } from './status.js';
import { findMission, type MissionContext } from '../core/mission.js';
import { appendEvent, readEvents, type CrewEvent } from '../core/events.js';
import { projectInbox } from '../core/inbox.js';
import { loadConfig, type ConfigBundle } from '../core/config.js';

/** design §7.3：confirmed 的未读 notice 仍未被读取时，两次文本 notice 的最小间隔。 */
export const REDELIVERY_INTERVAL = 30_000;
/** design §7.3：unverified 后同一积压两次投递尝试的最小间隔。 */
export const REDELIVERY_BACKOFF = 120_000;

export interface DaemonOptions {
  missionId?: string;
  cwd?: string;
  crewHome?: string;
  rex?: RexAdapter;
  clock?: Clock;
  config?: ConfigBundle;
}

type ExitEvidence = 'block_missing' | 'process_last_exit' | 'child_exited';

interface PendingExitEvidence {
  exitCode?: number;
  error?: string;
}

interface MemberTrackState {
  handle: string;
  role: string;
  runtime: string;
  blockId: string;
  joinedSeq: number;
  composerRows: number;
  left: boolean;

  hasSeenIdle: boolean;
  startTime: number;
  lastOutputTime: number;
  rexStatus?: string;
  isBlockAlive: boolean;
  failed: boolean;
  processExited: boolean;
  pendingExitEvidence?: PendingExitEvidence;
  statusEpoch: number;

  isLeftover: boolean;
  leftoverNoticeText?: string;
  leftoverRequiresUnread: boolean;
  leftoverBatchMaxSeq: number | null;
  enterRetryCount: number;

  unreadCount: number;
  unreadMaxSeq: number | null;
  unreadSince: number | null;
  stuckWarned: boolean;

  hasDeliveredBriefNotice: boolean;
  isDelivering: boolean;
  unverifiedRetryAfter: number;
  unverifiedBatchMaxSeq: number | null;
  confirmedRedeliveryAfter: number;
  confirmedBatchMaxSeq: number | null;

  lastRecordedStatus?: string;
  lastRecordedStatusMsg?: string;
  lastStatusEventAt: number;
}

/** sendText 前最后一次 inbox 投影捕获到的批次上界；仅作内存态，不落盘。 */
interface InboxBatchProbe {
  maxUnreadSeqAtSend?: number | null;
}

export class MissionDaemon {
  public readonly missionId: string;
  public readonly context: MissionContext;
  private rex: RexAdapter;
  private clock: Clock;
  private lock: DaemonLock | null = null;
  private sessionLabel: string;

  private members: Map<string, MemberTrackState> = new Map();
  private lastDeliveryState: Map<string, string> = new Map();
  private lastMissionState: MissionState | null = null;
  private allMembersIdleSince: number | null = null;
  private lastMessageSeq: number = 0;
  private config: ConfigBundle;

  private eventsWatcher: fs.FSWatcher | null = null;
  private rexSub: RexSubscription | null = null;
  private pollTimerId: any = null;
  private reconcileTimerId: any = null;
  private stopped = false;
  private eventsRefreshRunning = false;
  private eventsRefreshPending = false;

  constructor(options: DaemonOptions) {
    this.context = findMission({
      missionId: options.missionId,
      crewHome: options.crewHome,
      cwd: options.cwd,
    });
    this.missionId = this.context.id;
    this.rex = options.rex || new CliRexAdapter();
    this.clock = options.clock || new SystemClock();
    this.config = options.config || loadConfig({ cwd: this.context.cwd });

    // Determine Rex session label
    let session = `crew-${this.missionId}`;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.context.missionJsonPath, 'utf-8'));
      if (parsed.sessionLabel) session = parsed.sessionLabel;
      else if (parsed.rex_session_id) session = parsed.rex_session_id;
      else if (parsed.rexSessionId) session = parsed.rexSessionId;
    } catch {}
    this.sessionLabel = session;
  }

  async start(): Promise<void> {
    // 1. 获取单实例锁 (daemon.lock)
    this.lock = acquireDaemonLock(this.context.daemonLockPath);

    // 2. 加载成员名册与历史事件，恢复积压与状态
    const events = readEvents(this.context.eventsPath);
    await this.initMembersFromRoster(events);
    this.recomputeInboxUnread(events);

    // 3. 初始查询各成员 Rex program_status 快照，并立即做一次存活对账；
    //    keep-open/快速失败留下的 stale idle 不能绕过 process.last_exit 证据。
    await this.refreshBlockStatuses();
    await this.reconcileBlocks();

    // 4. 订阅 Rex events
    if (this.rex.subscribeEvents) {
      this.rexSub = this.rex.subscribeEvents(this.sessionLabel, (ev: any) => {
        this.handleRexEvent(ev);
      });
    }

    // 5. 日志尾随 (fs.watch + 500ms 兜底)
    try {
      this.eventsWatcher = fs.watch(path.dirname(this.context.eventsPath), (_eventType, filename) => {
        if (!filename || filename === 'events.ndjson') {
          void this.onEventsFileChanged();
        }
      });
    } catch {}

    // 定时轮询 (500ms) 驱动投递检查与兜底；30s reconcile 复核 block/process 存活
    this.scheduleNextTick();
    this.scheduleNextReconcile();

    // 立即执行一次投递判定
    await this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimerId !== null) {
      this.clock.clearTimeout(this.pollTimerId);
      this.pollTimerId = null;
    }
    if (this.reconcileTimerId !== null) {
      this.clock.clearTimeout(this.reconcileTimerId);
      this.reconcileTimerId = null;
    }
    if (this.eventsWatcher) {
      this.eventsWatcher.close();
      this.eventsWatcher = null;
    }
    if (this.rexSub) {
      this.rexSub.unsubscribe();
      this.rexSub = null;
    }
    if (this.lock) {
      this.lock.release();
      this.lock = null;
    }
  }

  private scheduleNextTick(): void {
    if (this.stopped) return;
    this.pollTimerId = this.clock.setTimeout(async () => {
      if (this.stopped) return;
      await this.tick();
      this.scheduleNextTick();
    }, 500);
  }

  private scheduleNextReconcile(): void {
    if (this.stopped) return;
    this.reconcileTimerId = this.clock.setTimeout(() => {
      this.reconcileTimerId = null;
      void (async () => {
        try {
          if (!this.stopped) {
            await this.reconcileBlocks();
          }
        } catch {
          // Rex 临时不可达/竞态不判死；下一次 reconcile 再试。
        } finally {
          this.scheduleNextReconcile();
        }
      })();
    }, 30000);
  }

  private normalizeExitDetails(raw: any): PendingExitEvidence {
    if (!raw || typeof raw !== 'object') return {};
    const exitCode =
      typeof raw.exit_code === 'number'
        ? raw.exit_code
        : typeof raw.exitCode === 'number'
          ? raw.exitCode
          : undefined;
    return {
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    };
  }

  private markMemberProcessGone(
    member: MemberTrackState,
    evidence: ExitEvidence,
    details: PendingExitEvidence = {}
  ): void {
    if (member.left || member.processExited) return;

    member.statusEpoch++;
    member.processExited = true;
    member.failed = true;
    member.isBlockAlive = false;
    member.rexStatus = 'failed';
    member.pendingExitEvidence = undefined;
    this.clearLeftoverState(member);

    const exitParts: string[] = [];
    if (details.exitCode !== undefined) exitParts.push(`exit_code=${details.exitCode}`);
    if (details.error) exitParts.push(details.error);
    const exitSuffix = exitParts.length > 0 ? ` (${exitParts.join(' ')})` : '';
    const msg =
      evidence === 'block_missing'
        ? 'Member block is missing from Rex session'
        : `Member process exited; evidence=${evidence}${exitSuffix}`;

    this.maybeRecordMemberStatus(member, 'failed', msg, 'poll', {
      exit_evidence: evidence,
      ...(details.exitCode !== undefined ? { exit_code: details.exitCode } : {}),
      ...(details.error ? { error: details.error } : {}),
    });
  }

  /**
   * design §7.1 定时对账：以 listBlocks 为基础，结合 process.last_exit
   * 与已收到的 child_exited 证据判定进程消失。保守原则：block 存在且没有
   * 明确退出证据时，即使 program_status 缺失/stale 也绝不能判死。
   */
  private async reconcileBlocks(): Promise<void> {
    if (this.stopped) return;

    // 缺失证据只适用于请求前已知的 block；快照中存在的 block 仍可查进程。
    const knownBlockIds = new Set(
      Array.from(this.members.values(), (member) => member.blockId).filter(Boolean)
    );
    let blocks: BlockInfo[];
    try {
      blocks = await this.rex.listBlocks(this.sessionLabel);
    } catch {
      // listBlocks 失败不是成员退出证据。
      return;
    }

    // 先吸收最新 member_left（尤其 remove-role），确保 remove-role 的 left 除外。
    const events = readEvents(this.context.eventsPath);
    await this.initMembersFromRoster(events);

    const presentBlockIds = new Set(blocks.map((b) => b.blockId));
    const candidates = Array.from(this.members.values()).filter(
      (member) => member.blockId && !member.left && !member.processExited
    );

    const processByHandle = new Map<string, any>();
    await Promise.all(
      candidates.map(async (member) => {
        if (!presentBlockIds.has(member.blockId) || member.pendingExitEvidence) {
          return;
        }
        try {
          const processInfo = await this.rex.callBlock(this.sessionLabel, member.blockId, 'process');
          processByHandle.set(member.handle, processInfo);
        } catch {
          // process 查询失败本身也不是退出证据。
        }
      })
    );

    if (this.stopped) return;

    // 判死前再吸收一次 member_left，覆盖 process 查询期间由另一进程完成的
    // remove-role/kill 交错；第一次读用于 block_missing，第二次读覆盖这段 await 窗口。
    const eventsBeforeJudgement = readEvents(this.context.eventsPath);
    await this.initMembersFromRoster(eventsBeforeJudgement);

    let changed = false;
    for (const member of candidates) {
      if (member.left || member.processExited) continue;
      let evidence: ExitEvidence | undefined;
      let details: PendingExitEvidence = {};

      if (!presentBlockIds.has(member.blockId)) {
        if (!knownBlockIds.has(member.blockId)) continue;
        evidence = 'block_missing';
      } else if (member.pendingExitEvidence) {
        evidence = 'child_exited';
        details = member.pendingExitEvidence;
      } else {
        const processInfo = processByHandle.get(member.handle);
        if (processInfo?.last_exit != null) {
          evidence = 'process_last_exit';
          details = this.normalizeExitDetails(processInfo.last_exit);
        }
      }

      if (!evidence) continue;
      this.markMemberProcessGone(member, evidence, details);
      changed = true;
    }

    if (changed && !this.stopped) {
      this.updateMissionState();
    }
  }

  private async initMembersFromRoster(events: CrewEvent[]): Promise<void> {
    try {
      const rosterRaw = JSON.parse(fs.readFileSync(this.context.rosterPath, 'utf-8'));
      const membersList = rosterRaw.members || [];
      const now = this.clock.now();

      const leftHandles = new Set<string>();
      const latestMemberStatus = new Map<string, CrewEvent>();
      for (const ev of events) {
        if (ev.type === 'member_left' && ev.handle) {
          leftHandles.add(ev.handle);
        } else if (ev.type === 'member_status' && ev.handle) {
          latestMemberStatus.set(ev.handle, ev);
        }
      }

      const positiveRows = (val: unknown): number | undefined =>
        typeof val === 'number' && val > 0 ? val : undefined;

      for (const m of membersList) {
        if (!m.handle) continue;
        const isLeft = leftHandles.has(m.handle);
        const cfgRows = this.config.runtimes[m.runtime || '']?.composer_rows;
        const resolvedRows = positiveRows(m.composer_rows) ?? positiveRows(cfgRows) ?? 3;
        const lastStatus = latestMemberStatus.get(m.handle);
        // 只有带 exit_evidence 的 failed 才是进程退出失败；普通 runtime
        // failed 不在重启后粘滞，当前 program_status 快照会重新判定。
        const hadRecordedProcessExit =
          lastStatus?.state === 'failed' && typeof lastStatus?.exit_evidence === 'string';

        if (this.members.has(m.handle)) {
          const existing = this.members.get(m.handle)!;
          if (!existing.blockId && m.block_id) {
            existing.blockId = m.block_id;
          }
          if (existing.left !== isLeft) {
            existing.statusEpoch++;
          }
          existing.left = isLeft;
          existing.failed = existing.failed || hadRecordedProcessExit;
          existing.processExited = existing.processExited || hadRecordedProcessExit;
          if (existing.processExited) {
            existing.isBlockAlive = false;
            existing.rexStatus = 'failed';
          } else {
            existing.isBlockAlive = !isLeft && existing.isBlockAlive;
          }
          existing.lastRecordedStatus = lastStatus?.state ?? existing.lastRecordedStatus;
          existing.lastRecordedStatusMsg = lastStatus?.msg ?? existing.lastRecordedStatusMsg;
          existing.composerRows = resolvedRows;
          continue;
        }

        const state: MemberTrackState = {
          handle: m.handle,
          role: m.role || '',
          runtime: m.runtime || '',
          blockId: m.block_id || '',
          joinedSeq: m.joined_seq || 0,
          composerRows: resolvedRows,
          left: isLeft,
          hasSeenIdle: false,
          startTime: now,
          lastOutputTime: now,
          rexStatus: hadRecordedProcessExit ? 'failed' : undefined,
          isBlockAlive: !isLeft && !hadRecordedProcessExit,
          failed: hadRecordedProcessExit,
          processExited: hadRecordedProcessExit,
          pendingExitEvidence: undefined,
          statusEpoch: 0,
          isLeftover: false,
          leftoverRequiresUnread: false,
          leftoverBatchMaxSeq: null,
          enterRetryCount: 0,
          unreadCount: 0,
          unreadMaxSeq: null,
          unreadSince: null,
          stuckWarned: false,
          hasDeliveredBriefNotice: false,
          isDelivering: false,
          unverifiedRetryAfter: 0,
          unverifiedBatchMaxSeq: null,
          confirmedRedeliveryAfter: 0,
          confirmedBatchMaxSeq: null,
          lastRecordedStatus: lastStatus?.state,
          lastRecordedStatusMsg: lastStatus?.msg,
          lastStatusEventAt: 0,
        };
        this.members.set(m.handle, state);
      }
    } catch {}
  }

  private maybeRecordMemberStatus(
    member: MemberTrackState,
    state: string,
    msg: string | undefined,
    source: 'rex_event' | 'poll',
    extra?: Record<string, any>
  ): void {
    if (this.stopped || member.left) return;
    if (
      state === member.lastRecordedStatus &&
      (msg ?? '') === (member.lastRecordedStatusMsg ?? '')
    ) {
      return;
    }

    const now = this.clock.now();
    const isKeyStatus =
      state === 'failed' || state === 'needs_you' || state === 'stopped';
    const isTransition = state !== member.lastRecordedStatus;

    if (!isKeyStatus && !isTransition) {
      if (now - member.lastStatusEventAt < 5000) {
        return;
      }
    }

    appendEvent(this.context.eventsPath, {
      type: 'member_status',
      handle: member.handle,
      state,
      msg,
      source,
      ...(extra || {}),
    });

    member.lastRecordedStatus = state;
    member.lastRecordedStatusMsg = msg;
    member.lastStatusEventAt = now;
  }

  private async refreshBlockStatuses(): Promise<void> {
    const activeMembers = Array.from(this.members.values()).filter(
      (member) => member.blockId && !member.left && !member.processExited && !member.pendingExitEvidence
    );
    const queryEpochs = activeMembers.map((member) => member.statusEpoch);
    const details = await Promise.all(
      activeMembers.map((member) =>
        getBlockStatusDetail(this.rex, this.sessionLabel, member.blockId)
      )
    );
    try {
      await this.initMembersFromRoster(readEvents(this.context.eventsPath));
    } catch {}
    for (let i = 0; i < activeMembers.length; i++) {
      const member = activeMembers[i];
      const detail = details[i];
      if (
        this.stopped ||
        member.statusEpoch !== queryEpochs[i] ||
        member.left ||
        member.processExited ||
        member.pendingExitEvidence
      ) {
        continue;
      }
      if (!detail) {
        // 查询失败（含 Rex 临时错误/目标缺失）时，旧状态只能作为展示用
        // lastKnown，不得继续参与 readiness/allIdle。这里不使用旧值。
        member.rexStatus = undefined;
        continue;
      }
      if (!detail.state) {
        // program_status 查询成功但 records 为空：状态变为未知。
        // 这不是退出证据（B0/F13/F14），但不能继续沿用 stale idle/working。
        member.rexStatus = undefined;
        continue;
      }
      member.rexStatus = detail.state;
      if (detail.state === 'idle' || detail.state === 'done') {
        member.hasSeenIdle = true;
      }
      this.maybeRecordMemberStatus(member, detail.state, detail.msg, 'poll');
    }
  }

  private async onEventsFileChanged(): Promise<void> {
    if (this.stopped) return;
    if (this.eventsRefreshRunning) {
      this.eventsRefreshPending = true;
      return;
    }
    this.eventsRefreshRunning = true;
    try {
      do {
        this.eventsRefreshPending = false;
        if (this.stopped) return;
        const events = readEvents(this.context.eventsPath);
        await this.initMembersFromRoster(events);
        this.recomputeInboxUnread(events);
        this.updateMissionState(events);
        await this.checkAndDeliver();
      } while (this.eventsRefreshPending && !this.stopped);
    } finally {
      this.eventsRefreshRunning = false;
    }
  }

  private recomputeInboxUnread(events: CrewEvent[]): void {
    const now = this.clock.now();

    for (const member of this.members.values()) {
      if (member.left) {
        member.unreadCount = 0;
        member.unreadMaxSeq = null;
        member.unreadSince = null;
        this.clearUnverifiedBackoff(member);
        this.clearConfirmedRedelivery(member);
        continue;
      }
      const projection = projectInbox(events, member.handle, member.joinedSeq);
      const prevUnread = member.unreadCount;
      member.unreadCount = projection.unread.length;
      member.unreadMaxSeq = projection.unread.length
        ? projection.unread[projection.unread.length - 1].seq
        : null;

      // 数量增加是“新增未读”的快捷信号；同数量替换则必须通过
      // 批次 seq / currentWatermark 判定（例如“读 A、收 B”同批到达）。
      if (member.unreadCount > prevUnread) {
        this.clearUnverifiedBackoff(member);
      }

      if (member.unverifiedBatchMaxSeq !== null) {
        const batchRead = projection.currentWatermark >= member.unverifiedBatchMaxSeq;
        const hasNewerUnread = projection.unread.some(
          (msg) => msg.seq > member.unverifiedBatchMaxSeq!
        );
        if (batchRead || hasNewerUnread) {
          this.clearUnverifiedBackoff(member);
        }
      }

      if (
        member.confirmedBatchMaxSeq !== null &&
        projection.currentWatermark >= member.confirmedBatchMaxSeq
      ) {
        this.clearConfirmedRedelivery(member);
      }

      if (member.unreadCount > 0) {
        if (member.unreadSince === null) {
          member.unreadSince = now;
        }
      } else {
        // §7.4: 成员 msg read 清空积压后取消等待中的尝试；连续未读适用的
        // confirmed 重投间隔也随之结束，下一条新消息可以立即提醒。
        member.unreadSince = null;
        this.clearLeftoverState(member);
        member.stuckWarned = false;
        this.clearConfirmedRedelivery(member);
      }
    }

    // 检查历史 delivery 事件，防止重复投递已确认项
    for (const ev of events) {
      if (ev.type === 'delivery') {
        this.lastDeliveryState.set(ev.handle, ev.state);
        if (ev.state === 'confirmed') {
          const m = this.members.get(ev.handle);
          if (m) m.hasDeliveredBriefNotice = true;
        }
      }
    }
  }

  private handleRexEvent(ev: any): void {
    // rex events 的 session_event 包装与 probe 中直接导出的 block_event 都接受。
    const blockEv = ev?.payload?.event ?? ev;
    const evName = blockEv?.payload?.name || blockEv?.name;
    if (blockEv?.type !== 'block_event') {
      return;
    }

    const blockId = blockEv.payload?.block_id || blockEv.block_id;
    if (!blockId) {
      return;
    }
    const member = Array.from(this.members.values()).find((m) => m.blockId === blockId);
    if (!member || member.left || member.processExited) {
      return;
    }

    const eventPayload = blockEv.payload?.payload || {};

    if (evName === 'program_status_removed') {
      // 状态被移除只代表“现在未知”，本身不是进程退出证据。
      member.statusEpoch++;
      member.rexStatus = undefined;
      member.lastOutputTime = this.clock.now();
      if (eventPayload.reason === 'child_exited') {
        member.pendingExitEvidence = this.normalizeExitDetails(eventPayload);
      }
      this.updateMissionState();
      return;
    }

    if (evName === 'child_exited') {
      // 明确退出证据先记账，最终失败判定由 reconcile 在吸收最新 member_left 后执行。
      // 但从这一刻起即进入 exit-suspected：stale idle/done 不得继续参与
      // ready/allIdle，也不得补 enter；只是尚未最终判定 failed。
      member.statusEpoch++;
      member.pendingExitEvidence = this.normalizeExitDetails(eventPayload);
      member.rexStatus = undefined;
      member.lastOutputTime = this.clock.now();
      this.updateMissionState();
      return;
    }

    if (evName !== 'program_status_changed') {
      return;
    }

    member.statusEpoch++;
    if (member.pendingExitEvidence) {
      // exit-suspected 期间收到的 stale program_status 不再恢复可用状态。
      return;
    }

    const record = eventPayload.record;
    if (!record?.state) {
      return;
    }
    member.rexStatus = record.state;
    if (record.state === 'idle' || record.state === 'done') {
      member.hasSeenIdle = true;
      this.clearUnverifiedBackoff(member);
    }
    member.lastOutputTime = this.clock.now();
    this.maybeRecordMemberStatus(member, record.state, record.msg, 'rex_event');
    void this.checkAndDeliver();
    this.updateMissionState();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const events = readEvents(this.context.eventsPath);
    await this.initMembersFromRoster(events);
    if (this.stopped) return;
    this.recomputeInboxUnread(events);
    await this.refreshBlockStatuses();
    if (this.stopped) return;
    await this.checkAndDeliver();
    if (this.stopped) return;
    this.updateMissionState(events);
  }

  private buildDeliveryContext(
    member: MemberTrackState,
    options: { requireUnread?: boolean; batchProbe?: InboxBatchProbe } = {}
  ): DeliveryContext {
    return {
      session: this.sessionLabel,
      blockId: member.blockId,
      handle: member.handle,
      missionId: this.missionId,
      rex: this.rex,
      clock: this.clock,
      composerRows: member.composerRows,
      requireUnread: options.requireUnread === true,
      getUnreadCount: () => {
        const events = readEvents(this.context.eventsPath);
        // member_left 是 left 的唯一提交点；若它在 capture 期间先于 daemon
        // 状态刷新落盘，sendText 前的最后一次读取也必须把该成员视为不可投递。
        if (events.some((ev) => ev.type === 'member_left' && ev.handle === member.handle)) {
          if (options.batchProbe) options.batchProbe.maxUnreadSeqAtSend = null;
          return 0;
        }
        const projection = projectInbox(events, member.handle, member.joinedSeq);
        if (options.batchProbe) {
          options.batchProbe.maxUnreadSeqAtSend = projection.unread.length
            ? projection.unread[projection.unread.length - 1].seq
            : null;
        }
        return projection.unread.length;
      },
    };
  }

  private clearLeftoverState(member: MemberTrackState): void {
    member.isLeftover = false;
    member.enterRetryCount = 0;
    member.leftoverNoticeText = undefined;
    member.leftoverRequiresUnread = false;
    member.leftoverBatchMaxSeq = null;
  }

  private hasCommittedMemberLeft(handle: string): boolean {
    try {
      return readEvents(this.context.eventsPath).some(
        (ev) => ev.type === 'member_left' && ev.handle === handle
      );
    } catch {
      return false;
    }
  }

  private shouldDiscardDeliveryOutcome(member: MemberTrackState): boolean {
    return Boolean(
      member.left ||
        member.processExited ||
        member.pendingExitEvidence ||
        this.hasCommittedMemberLeft(member.handle)
    );
  }

  private clearUnverifiedBackoff(member: MemberTrackState): void {
    member.unverifiedRetryAfter = 0;
    member.unverifiedBatchMaxSeq = null;
  }

  private clearConfirmedRedelivery(member: MemberTrackState): void {
    member.confirmedRedeliveryAfter = 0;
    member.confirmedBatchMaxSeq = null;
  }

  /**
   * 用事件 seq 与已读水位判断某个已尝试投递的未读批次是否仍适用冷却。
   * 数量快照不足以区分“读 A、收 B”的同数量替换；读取失败时保守保留冷却。
   */
  private inspectDeliveryBatch(
    member: MemberTrackState,
    batchMaxSeq: number | null
  ): { batchRead: boolean; hasNewerUnread: boolean } {
    if (batchMaxSeq === null) {
      return { batchRead: false, hasNewerUnread: false };
    }
    try {
      const events = readEvents(this.context.eventsPath);
      const projection = projectInbox(events, member.handle, member.joinedSeq);
      return {
        batchRead: projection.currentWatermark >= batchMaxSeq,
        hasNewerUnread: projection.unread.some((msg) => msg.seq > batchMaxSeq),
      };
    } catch {
      return { batchRead: false, hasNewerUnread: false };
    }
  }

  private applyConfirmedRedelivery(member: MemberTrackState, batchMaxSeq: number | null): void {
    const batch = this.inspectDeliveryBatch(member, batchMaxSeq);
    if (batch.batchRead) {
      this.clearConfirmedRedelivery(member);
      return;
    }
    member.confirmedRedeliveryAfter = this.clock.now() + REDELIVERY_INTERVAL;
    member.confirmedBatchMaxSeq = batchMaxSeq;
  }

  private applyUnverifiedBackoff(member: MemberTrackState, batchMaxSeq: number | null): void {
    const batch = this.inspectDeliveryBatch(member, batchMaxSeq);
    // 本批已被读，或确认窗口内已有更新批次到达：结果虽是 unverified，
    // 也不能把旧批次/旧快照的 120s backoff 套到新消息上。
    if (batch.batchRead || batch.hasNewerUnread) {
      this.clearUnverifiedBackoff(member);
      return;
    }
    member.unverifiedRetryAfter = this.clock.now() + REDELIVERY_BACKOFF;
    member.unverifiedBatchMaxSeq = batchMaxSeq;
  }

  private async checkAndDeliver(): Promise<void> {
    if (this.stopped) return;
    const now = this.clock.now();

    for (const member of this.members.values()) {
      if (member.left || member.isDelivering || member.processExited || member.pendingExitEvidence) {
        continue;
      }

      // 判定 readiness
      const readiness = determineReadiness(
        {
          hasSeenIdle: member.hasSeenIdle,
          startTime: member.startTime,
          lastOutputTime: member.lastOutputTime,
          rexStatus: member.rexStatus,
          isBlockAlive: member.isBlockAlive,
          isLeftover: member.isLeftover,
          lastNoticeText: member.leftoverNoticeText,
        },
        now
      );

      if (readiness === 'gone') {
        continue;
      }

      // 处理 leftover 补回车 (§7.4)
      if (member.isLeftover) {
        // §7.4: 只在 ready 时补回车，且每条 notice 合计最多补 2 次
        if (
          !member.pendingExitEvidence &&
          !member.processExited &&
          (member.rexStatus === 'idle' || member.rexStatus === 'done') &&
          member.enterRetryCount < 2 &&
          member.leftoverNoticeText
        ) {
          member.isDelivering = true;
          void this.runLeftoverTask(member, this.buildDeliveryContext(member));
        }
        // leftover 期间绝对不敲新文本
        continue;
      }

      const needsBrief = !member.hasDeliveredBriefNotice;
      const needsUnread = member.unreadCount > 0;
      if (!needsBrief && !needsUnread) {
        continue;
      }

      // 有积压超时告警 (§7.3 HOLD_WARN_AFTER 120s) - 仅在有未读消息积压时
      if (
        needsUnread &&
        member.unreadSince !== null &&
        now - member.unreadSince >= 120000 &&
        !member.stuckWarned
      ) {
        this.recordDelivery(member.handle, 'stuck', 'Unread message hold timeout');
        member.stuckWarned = true;
      }

      const isUnreadNotice = !needsBrief && needsUnread;

      // 只有在 ready 且未处于冷却期内才投递文本：
      // - unverified 使用 REDELIVERY_BACKOFF；
      // - confirmed 的未读 notice 在未读仍未清时使用 REDELIVERY_INTERVAL。
      if (
        readiness !== 'ready' ||
        now < member.unverifiedRetryAfter ||
        (isUnreadNotice && now < member.confirmedRedeliveryAfter)
      ) {
        continue;
      }

      // 构造 notice 文本
      const noticeText = needsBrief
        ? `[crew] you are @${member.handle} in mission ${this.missionId} - run: crew brief`
        : `[crew] ${member.unreadCount} new messages - run: crew msg read`;

      const batchProbe: InboxBatchProbe = {};
      member.isDelivering = true;
      void this.runDeliveryTask(
        member,
        noticeText,
        this.buildDeliveryContext(member, { requireUnread: isUnreadNotice, batchProbe }),
        batchProbe
      );
    }
  }

  private async runLeftoverTask(member: MemberTrackState, ctx: DeliveryContext): Promise<void> {
    try {
      const res = await retryLeftoverEnter(member.leftoverNoticeText!, ctx);
      if (this.stopped || this.shouldDiscardDeliveryOutcome(member)) return;
      if (res.result === 'confirmed') {
        const requiresUnread = member.leftoverRequiresUnread;
        const batchMaxSeq = member.leftoverBatchMaxSeq;
        this.clearLeftoverState(member);
        if (requiresUnread) {
          this.applyConfirmedRedelivery(member, batchMaxSeq);
        }
        this.recordDelivery(member.handle, 'confirmed');
      } else {
        member.enterRetryCount++;
      }
    } catch {
      if (!this.stopped && !this.shouldDiscardDeliveryOutcome(member)) {
        member.enterRetryCount++;
      }
    } finally {
      member.isDelivering = false;
    }
  }

  private async runDeliveryTask(
    member: MemberTrackState,
    noticeText: string,
    ctx: DeliveryContext,
    batchProbe?: InboxBatchProbe
  ): Promise<void> {
    const fallbackBatchMaxSeq = ctx.requireUnread ? member.unreadMaxSeq : null;
    const deliveryBatchMaxSeq = () =>
      ctx.requireUnread ? (batchProbe?.maxUnreadSeqAtSend ?? fallbackBatchMaxSeq) : null;
    try {
      const res = await executeDelivery(noticeText, ctx);
      if (this.stopped || this.shouldDiscardDeliveryOutcome(member)) return;

      if (res.result === 'aborted') {
        // sendText 前重读发现未读已经清零：这不是一次投递结果，不写 delivery、不进退避。
        return;
      }

      if (res.result === 'confirmed') {
        member.hasDeliveredBriefNotice = true;
        this.clearLeftoverState(member);
        if (ctx.requireUnread) {
          this.applyConfirmedRedelivery(member, deliveryBatchMaxSeq());
        }
        this.recordDelivery(member.handle, 'confirmed');
      } else if (res.result === 'unsubmitted') {
        member.hasDeliveredBriefNotice = true;
        member.isLeftover = true;
        member.enterRetryCount = 1;
        member.leftoverNoticeText = noticeText;
        member.leftoverRequiresUnread = ctx.requireUnread === true;
        member.leftoverBatchMaxSeq = deliveryBatchMaxSeq();
        this.recordDelivery(member.handle, 'unsubmitted');
      } else {
        // unverified: 保留积压；但若确认窗口内批次已被读或已有更新批次，
        // applyUnverifiedBackoff 会按 seq/水位放弃本次 120s backoff。
        this.applyUnverifiedBackoff(member, deliveryBatchMaxSeq());
        this.recordDelivery(member.handle, 'unverified');
      }
    } catch (err: any) {
      if (!this.stopped && !this.shouldDiscardDeliveryOutcome(member)) {
        this.applyUnverifiedBackoff(member, deliveryBatchMaxSeq());
        this.recordDelivery(member.handle, 'unverified', err?.message || String(err));
      }
    } finally {
      member.isDelivering = false;
    }
  }

  private recordDelivery(handle: string, state: string, reason?: string): void {
    if (this.stopped) return;
    const prevState = this.lastDeliveryState.get(handle);
    if (prevState === state) {
      return; // §5.2 daemon 只在状态变化时写
    }
    this.lastDeliveryState.set(handle, state);

    appendEvent(this.context.eventsPath, {
      type: 'delivery',
      handle,
      state,
      ...(reason ? { reason } : {}),
    });
  }

  private updateMissionState(eventsInput?: CrewEvent[]): void {
    const events = eventsInput ?? readEvents(this.context.eventsPath);
    const now = this.clock.now();

    // 检查是否有未回答问题，并检测是否有任何新消息到达
    const questions = new Set<number>();
    const answers = new Set<number>();
    let maxMessageSeq = 0;

    for (const ev of events) {
      if (ev.type === 'message' || ev.type === 'question' || ev.type === 'answer') {
        if (ev.seq > maxMessageSeq) {
          maxMessageSeq = ev.seq;
        }
      }
      if (ev.type === 'question') {
        questions.add(ev.seq);
      } else if (ev.type === 'answer') {
        answers.add((ev as any).qid);
      }
    }
    const hasUnansweredQuestions = Array.from(questions).some((qid) => !answers.has(qid));

    // 如果观测到新的消息/问题/回答到达，打破空闲计时并重置起点
    if (this.lastMessageSeq > 0 && maxMessageSeq > this.lastMessageSeq) {
      this.allMembersIdleSince = null;
    }
    this.lastMessageSeq = maxMessageSeq;

    let hasBusyMembers = false;
    let hasFailedMembers = false;
    let hasUnreadMessages = false;
    let hasMemberNeedsYou = false;
    let anyRunning = false;
    let allIdle = true;

    for (const m of this.members.values()) {
      // left 成员不参与当前 mission 聚合；尤其 transient runtime failed
      // 不得在所有成员移除后把 ended 卡成 failed。
      if (m.left) continue;
      if (m.failed || m.processExited || m.rexStatus === 'failed') {
        hasFailedMembers = true;
      }

      if (m.isBlockAlive && !m.processExited) {
        anyRunning = true;
      }
      if (m.rexStatus === 'needs_you') {
        hasMemberNeedsYou = true;
      }
      if (m.rexStatus === 'working') {
        hasBusyMembers = true;
      }

      // D3：只有明确的 idle/done 才算空闲。缺失、未知、needs_you、
      // working、error 以及进程已退出都不得进入 allIdle/settled。
      const isIdle =
        m.isBlockAlive &&
        !m.processExited &&
        !m.pendingExitEvidence &&
        (m.rexStatus === 'idle' || m.rexStatus === 'done');
      if (!isIdle) {
        allIdle = false;
      }

      if (m.unreadCount > 0) {
        hasUnreadMessages = true;
        allIdle = false;
      }
    }

    if (allIdle && anyRunning && !hasUnansweredQuestions && !hasUnreadMessages) {
      if (this.allMembersIdleSince === null) {
        this.allMembersIdleSince = now;
      }
    } else {
      this.allMembersIdleSince = null;
    }

    const state = computeMissionState({
      hasUnansweredQuestions,
      hasWaitingApprovals: hasMemberNeedsYou,
      hasFailedMembers,
      hasBusyMembers,
      hasUnreadMessages,
      allMembersIdleSince: this.allMembersIdleSince,
      hasRunningMembers: anyRunning,
      now,
    });

    if (state !== this.lastMissionState && !this.stopped) {
      this.lastMissionState = state;
      appendEvent(this.context.eventsPath, {
        type: 'mission_state',
        state,
      });
    }
  }
}

export async function runDaemon(missionId?: string): Promise<number> {
  const daemon = new MissionDaemon({ missionId });
  await daemon.start();

  return new Promise<number>((resolve) => {
    const shutdown = async () => {
      await daemon.stop();
      resolve(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  });
}
