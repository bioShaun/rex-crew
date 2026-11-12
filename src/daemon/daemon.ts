import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RexAdapter, RexSubscription } from '../rex/adapter.js';
import { CliRexAdapter } from '../rex/cli.js';
import { type Clock, SystemClock } from './clock.js';
import { acquireDaemonLock, type DaemonLock } from './lock.js';
import { determineReadiness, type MemberReadiness } from './readiness.js';
import {
  executeDelivery,
  retryLeftoverEnter,
  getBlockStatus,
  type DeliveryContext,
} from './delivery.js';
import { computeMissionState, type MissionState } from './status.js';
import { findMission, type MissionContext } from '../core/mission.js';
import { appendEvent, readEvents, type CrewEvent } from '../core/events.js';
import { projectInbox } from '../core/inbox.js';

export interface DaemonOptions {
  missionId?: string;
  cwd?: string;
  crewHome?: string;
  rex?: RexAdapter;
  clock?: Clock;
}

interface MemberTrackState {
  handle: string;
  role: string;
  runtime: string;
  blockId: string;
  joinedSeq: number;
  composerRows: number;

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
  lastDeliveryAttemptAt: number;
  stuckWarned: boolean;

  hasDeliveredBriefNotice: boolean;
  isDelivering: boolean;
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

  private eventsWatcher: fs.FSWatcher | null = null;
  private rexSub: RexSubscription | null = null;
  private pollTimerId: any = null;
  private reconcileTimerId: any = null;
  private stopped = false;

  constructor(options: DaemonOptions) {
    this.context = findMission({
      missionId: options.missionId,
      crewHome: options.crewHome,
      cwd: options.cwd,
    });
    this.missionId = this.context.id;
    this.rex = options.rex || new CliRexAdapter();
    this.clock = options.clock || new SystemClock();

    // Determine Rex session label
    let session = `crew-${this.missionId}`;
    if (fs.existsSync(this.context.missionJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.context.missionJsonPath, 'utf-8'));
        if (parsed.sessionLabel) session = parsed.sessionLabel;
        else if (parsed.rexSessionId) session = parsed.rexSessionId;
      } catch {}
    }
    this.sessionLabel = session;
  }

  async start(): Promise<void> {
    // 1. 获取单实例锁 (daemon.lock)
    this.lock = acquireDaemonLock(this.context.daemonLockPath);

    // 2. 加载成员名册与历史事件，恢复积压与状态
    await this.initMembersFromRoster();
    this.recomputeInboxUnread();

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
      this.eventsWatcher = fs.watch(path.dirname(this.context.eventsPath), (eventType, filename) => {
        if (!filename || filename === 'events.ndjson') {
          this.onEventsFileChanged();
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

  private async initMembersFromRoster(): Promise<void> {
    if (!fs.existsSync(this.context.rosterPath)) return;
    try {
      const rosterRaw = JSON.parse(fs.readFileSync(this.context.rosterPath, 'utf-8'));
      const membersList = rosterRaw.members || [];
      const now = this.clock.now();

      for (const m of membersList) {
        if (!m.handle) continue;
        if (this.members.has(m.handle)) {
          const existing = this.members.get(m.handle)!;
          if (!existing.blockId && m.block_id) {
            existing.blockId = m.block_id;
          }
          continue;
        }
        const state: MemberTrackState = {
          handle: m.handle,
          role: m.role || '',
          runtime: m.runtime || '',
          blockId: m.block_id || '',
          joinedSeq: m.joined_seq || 0,
          composerRows: 3,
          hasSeenIdle: false,
          startTime: now,
          lastOutputTime: now,
          rexStatus: undefined,
          isBlockAlive: true,
          isLeftover: false,
          enterRetryCount: 0,
          unreadCount: 0,
          unreadSince: null,
          lastDeliveryAttemptAt: 0,
          stuckWarned: false,
          hasDeliveredBriefNotice: false,
          isDelivering: false,
        };
        this.members.set(m.handle, state);
      }
    } catch {}
  }

  private async refreshBlockStatuses(): Promise<void> {
    for (const member of this.members.values()) {
      if (!member.blockId) continue;
      const status = await getBlockStatus(this.rex, this.sessionLabel, member.blockId);
      if (status) {
        member.rexStatus = status;
        if (status === 'idle' || status === 'done') {
          member.hasSeenIdle = true;
        }
      }
    }
  }

  private async onEventsFileChanged(): Promise<void> {
    await this.initMembersFromRoster();
    this.recomputeInboxUnread();
    this.updateMissionState();
    await this.checkAndDeliver();
  }

  private recomputeInboxUnread(): void {
    const events = readEvents(this.context.eventsPath);
    const now = this.clock.now();

    for (const member of this.members.values()) {
      const projection = projectInbox(events, member.handle, member.joinedSeq);
      const prevUnread = member.unreadCount;
      member.unreadCount = projection.unread.length;

      if (member.unreadCount > 0) {
        if (member.unreadSince === null) {
          member.unreadSince = now;
        }
      } else {
        // §7.4: 成员 msg read 清空积压后取消等待中的尝试
        member.unreadSince = null;
        member.isLeftover = false;
        member.enterRetryCount = 0;
        member.leftoverNoticeText = undefined;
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
    if (blockEv?.type === 'block_event' && blockEv?.name === 'program_status_changed') {
      const blockId = blockEv.payload?.block_id;
      const record = blockEv.payload?.payload?.record;
      if (blockId && record?.state) {
        for (const member of this.members.values()) {
          if (member.blockId === blockId) {
            member.rexStatus = record.state;
            if (record.state === 'idle' || record.state === 'done') {
              member.hasSeenIdle = true;
            }
            member.lastOutputTime = this.clock.now();
            this.checkAndDeliver();
            this.updateMissionState();
            break;
          }
        }
      }
    }
  }

  private async tick(): Promise<void> {
    await this.initMembersFromRoster();
    this.recomputeInboxUnread();
    this.updateMissionState();
    await this.refreshBlockStatuses();
    await this.checkAndDeliver();
    this.updateMissionState();
  }

  private async checkAndDeliver(): Promise<void> {
    const now = this.clock.now();

    for (const member of this.members.values()) {
      if (member.isDelivering) {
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

      // 处理 leftover 补回车 (§7.4)
      if (member.isLeftover) {
        // §7.4: 只在 ready 时补回车，且每条 notice 合计最多补 2 次
        if (
          (member.rexStatus === 'idle' || member.rexStatus === 'done' || !member.rexStatus) &&
          member.enterRetryCount < 2 &&
          member.leftoverNoticeText
        ) {
          member.isDelivering = true;
          const ctx: DeliveryContext = {
            session: this.sessionLabel,
            blockId: member.blockId,
            handle: member.handle,
            missionId: this.missionId,
            rex: this.rex,
            clock: this.clock,
            composerRows: member.composerRows,
          };

          try {
            const res = await retryLeftoverEnter(member.leftoverNoticeText, ctx);
            if (res.result === 'confirmed') {
              member.isLeftover = false;
              member.enterRetryCount = 0;
              member.leftoverNoticeText = undefined;
              this.recordDelivery(member.handle, 'confirmed');
            } else {
              member.enterRetryCount++;
            }
          } finally {
            member.isDelivering = false;
          }
        }
        // leftover 期间绝对不敲新文本
        continue;
      }

      // §7.3: 1. 重读未读数，为 0 则放弃
      const needsDelivery = member.unreadCount > 0;
      if (!needsDelivery) {
        continue;
      }

      // 有积压超时告警 (§7.3 HOLD_WARN_AFTER 120s)
      if (
        member.unreadSince !== null &&
        now - member.unreadSince >= 120000 &&
        !member.stuckWarned
      ) {
        this.recordDelivery(member.handle, 'stuck', 'Unread message hold timeout');
        member.stuckWarned = true;
      }

      // 只有在 ready 时才投递文本
      if (readiness !== 'ready') {
        continue;
      }

      // 构造 notice 文本
      const noticeText = `[crew] ${member.unreadCount} new messages - run: crew msg read`;

      member.isDelivering = true;
      const ctx: DeliveryContext = {
        session: this.sessionLabel,
        blockId: member.blockId,
        handle: member.handle,
        missionId: this.missionId,
        rex: this.rex,
        clock: this.clock,
        composerRows: member.composerRows,
      };

      try {
        const res = await executeDelivery(noticeText, ctx);
        member.lastDeliveryAttemptAt = now;

        if (res.result === 'confirmed') {
          member.hasDeliveredBriefNotice = true;
          member.isLeftover = false;
          member.enterRetryCount = 0;
          member.leftoverNoticeText = undefined;
          this.recordDelivery(member.handle, 'confirmed');
        } else if (res.result === 'unsubmitted') {
          member.hasDeliveredBriefNotice = true;
          member.isLeftover = true;
          member.enterRetryCount = 1;
          member.leftoverNoticeText = noticeText;
          this.recordDelivery(member.handle, 'unsubmitted');
        } else {
          // unverified: 保留积压，等下一次 idle 事件或退避
          member.lastDeliveryAttemptAt = now;
        }
      } finally {
        member.isDelivering = false;
      }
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

  private updateMissionState(): void {
    const events = readEvents(this.context.eventsPath);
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
