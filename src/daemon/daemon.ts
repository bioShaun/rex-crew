import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RexAdapter, RexSubscription } from '../rex/adapter.js';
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

export interface DaemonOptions {
  missionId?: string;
  cwd?: string;
  crewHome?: string;
  rex?: RexAdapter;
  clock?: Clock;
  config?: ConfigBundle;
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

  isLeftover: boolean;
  leftoverNoticeText?: string;
  enterRetryCount: number;

  unreadCount: number;
  unreadSince: number | null;
  stuckWarned: boolean;

  hasDeliveredBriefNotice: boolean;
  isDelivering: boolean;
  unverifiedRetryAfter: number;

  lastRecordedStatus?: string;
  lastRecordedStatusMsg?: string;
  lastStatusEventAt: number;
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

    // 3. 初始查询各成员 Rex program_status 快照
    await this.refreshBlockStatuses();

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

    // 定时轮询 (500ms) 驱动投递检查与兜底
    this.scheduleNextTick();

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

  private async initMembersFromRoster(events: CrewEvent[]): Promise<void> {
    try {
      const rosterRaw = JSON.parse(fs.readFileSync(this.context.rosterPath, 'utf-8'));
      const membersList = rosterRaw.members || [];
      const now = this.clock.now();

      const leftHandles = new Set<string>();
      for (const ev of events) {
        if (ev.type === 'member_left' && ev.handle) {
          leftHandles.add(ev.handle);
        }
      }

      const positiveRows = (val: unknown): number | undefined =>
        typeof val === 'number' && val > 0 ? val : undefined;

      for (const m of membersList) {
        if (!m.handle) continue;
        const isLeft = Boolean(m.left || leftHandles.has(m.handle));
        const cfgRows = this.config.runtimes[m.runtime || '']?.composer_rows;
        const resolvedRows = positiveRows(m.composer_rows) ?? positiveRows(cfgRows) ?? 3;

        if (this.members.has(m.handle)) {
          const existing = this.members.get(m.handle)!;
          if (!existing.blockId && m.block_id) {
            existing.blockId = m.block_id;
          }
          existing.left = isLeft;
          existing.isBlockAlive = !isLeft && existing.isBlockAlive;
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
          rexStatus: undefined,
          isBlockAlive: !isLeft,
          isLeftover: false,
          enterRetryCount: 0,
          unreadCount: 0,
          unreadSince: null,
          stuckWarned: false,
          hasDeliveredBriefNotice: false,
          isDelivering: false,
          unverifiedRetryAfter: 0,
          lastRecordedStatus: undefined,
          lastRecordedStatusMsg: undefined,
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
    source: 'rex_event' | 'poll'
  ): void {
    if (member.left) return;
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
    });

    member.lastRecordedStatus = state;
    member.lastRecordedStatusMsg = msg;
    member.lastStatusEventAt = now;
  }

  private async refreshBlockStatuses(): Promise<void> {
    const activeMembers = Array.from(this.members.values()).filter(
      (member) => member.blockId && !member.left
    );
    const details = await Promise.all(
      activeMembers.map((member) =>
        getBlockStatusDetail(this.rex, this.sessionLabel, member.blockId)
      )
    );
    for (let i = 0; i < activeMembers.length; i++) {
      const member = activeMembers[i];
      const detail = details[i];
      if (!detail?.state) continue;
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
        member.unreadSince = null;
        continue;
      }
      const projection = projectInbox(events, member.handle, member.joinedSeq);
      const prevUnread = member.unreadCount;
      member.unreadCount = projection.unread.length;

      if (member.unreadCount > prevUnread) {
        member.unverifiedRetryAfter = 0;
      }

      if (member.unreadCount > 0) {
        if (member.unreadSince === null) {
          member.unreadSince = now;
        }
      } else {
        // §7.4: 成员 msg read 清空积压后取消等待中的尝试
        member.unreadSince = null;
        this.clearLeftoverState(member);
        member.stuckWarned = false;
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
    // 处理 program_status_changed
    const blockEv = ev?.payload?.event;
    const evName = blockEv?.payload?.name || blockEv?.name;
    if (blockEv?.type !== 'block_event' || evName !== 'program_status_changed') {
      return;
    }
    const blockId = blockEv.payload?.block_id || blockEv.block_id;
    const record = blockEv.payload?.payload?.record;
    if (!blockId || !record?.state) {
      return;
    }
    for (const member of this.members.values()) {
      if (member.blockId !== blockId) continue;
      if (member.left) break;
      member.rexStatus = record.state;
      if (record.state === 'idle' || record.state === 'done') {
        member.hasSeenIdle = true;
        member.unverifiedRetryAfter = 0;
      }
      member.lastOutputTime = this.clock.now();
      this.maybeRecordMemberStatus(member, record.state, record.msg, 'rex_event');
      void this.checkAndDeliver();
      this.updateMissionState();
      break;
    }
  }

  private async tick(): Promise<void> {
    const events = readEvents(this.context.eventsPath);
    await this.initMembersFromRoster(events);
    this.recomputeInboxUnread(events);
    await this.refreshBlockStatuses();
    await this.checkAndDeliver();
    this.updateMissionState(events);
  }

  private buildDeliveryContext(member: MemberTrackState): DeliveryContext {
    return {
      session: this.sessionLabel,
      blockId: member.blockId,
      handle: member.handle,
      missionId: this.missionId,
      rex: this.rex,
      clock: this.clock,
      composerRows: member.composerRows,
    };
  }

  private clearLeftoverState(member: MemberTrackState): void {
    member.isLeftover = false;
    member.enterRetryCount = 0;
    member.leftoverNoticeText = undefined;
  }

  private async checkAndDeliver(): Promise<void> {
    const now = this.clock.now();

    for (const member of this.members.values()) {
      if (member.left || member.isDelivering) {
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
          (member.rexStatus === 'idle' || member.rexStatus === 'done' || !member.rexStatus) &&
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

      // 只有在 ready 且未处于 unverified 退避冷却期内才投递文本
      if (readiness !== 'ready' || now < member.unverifiedRetryAfter) {
        continue;
      }

      // 构造 notice 文本
      const noticeText = needsBrief
        ? `[crew] you are @${member.handle} in mission ${this.missionId} - run: crew brief`
        : `[crew] ${member.unreadCount} new messages - run: crew msg read`;

      member.isDelivering = true;
      void this.runDeliveryTask(member, noticeText, this.buildDeliveryContext(member));
    }
  }

  private async runLeftoverTask(member: MemberTrackState, ctx: DeliveryContext): Promise<void> {
    try {
      const res = await retryLeftoverEnter(member.leftoverNoticeText!, ctx);
      if (this.stopped) return;
      if (res.result === 'confirmed') {
        this.clearLeftoverState(member);
        this.recordDelivery(member.handle, 'confirmed');
      } else {
        member.enterRetryCount++;
      }
    } catch {
      member.enterRetryCount++;
    } finally {
      member.isDelivering = false;
    }
  }

  private async runDeliveryTask(
    member: MemberTrackState,
    noticeText: string,
    ctx: DeliveryContext
  ): Promise<void> {
    try {
      const res = await executeDelivery(noticeText, ctx);
      if (this.stopped) return;

      if (res.result === 'confirmed') {
        member.hasDeliveredBriefNotice = true;
        this.clearLeftoverState(member);
        this.recordDelivery(member.handle, 'confirmed');
      } else if (res.result === 'unsubmitted') {
        member.hasDeliveredBriefNotice = true;
        member.isLeftover = true;
        member.enterRetryCount = 1;
        member.leftoverNoticeText = noticeText;
        this.recordDelivery(member.handle, 'unsubmitted');
      } else {
        // unverified: 保留积压，等下一次 idle 事件或 30s 退避
        member.unverifiedRetryAfter = this.clock.now() + 30000;
        this.recordDelivery(member.handle, 'unverified');
      }
    } catch (err: any) {
      member.unverifiedRetryAfter = this.clock.now() + 30000;
      this.recordDelivery(member.handle, 'unverified', err?.message || String(err));
    } finally {
      member.isDelivering = false;
    }
  }

  private recordDelivery(handle: string, state: string, reason?: string): void {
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
    let anyRunning = false;
    let allIdle = true;

    for (const m of this.members.values()) {
      if (m.left) continue;
      if (m.isBlockAlive) {
        anyRunning = true;
      }
      if (m.rexStatus === 'working') {
        hasBusyMembers = true;
        allIdle = false;
      } else if (m.rexStatus === 'failed') {
        hasFailedMembers = true;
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
      hasWaitingApprovals: false,
      hasFailedMembers,
      hasBusyMembers,
      hasUnreadMessages,
      allMembersIdleSince: this.allMembersIdleSince,
      hasRunningMembers: anyRunning,
      now,
    });

    if (state !== this.lastMissionState) {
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
