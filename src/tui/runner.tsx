import * as fs from 'node:fs';
import React, { useState, useEffect, useRef } from 'react';
import { render } from 'ink';
import type { RexAdapter, RexSubscription } from '../rex/adapter.js';
import { CliRexAdapter } from '../rex/cli.js';
import { findMission, type MissionContext } from '../core/mission.js';
import { readEvents, appendEvent, type CrewEvent } from '../core/events.js';
import { projectInbox } from '../core/inbox.js';
import { App } from './App.js';
import type { Member, FeedItem, RunState, Delivery } from './types.js';
import {
  createMouseStdinWrapper,
  SGR_MOUSE_ENABLE,
  SGR_MOUSE_DISABLE,
  type MouseEmitter,
} from './mouse.js';
import { writeOsc52 } from './clipboard.js';

export interface MissionAppProps {
  context: MissionContext;
  rex?: RexAdapter;
  onExit?: () => void;
  mouseEmitter?: MouseEmitter;
  onCopy?: (text: string) => void | Promise<void>;
  onToggleMouse?: (enabled: boolean) => void;
  onBell?: () => void;
}

function getFileSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'ENOENT';
    return `err:${Date.now()}`;
  }
}

function readRosterFile(rosterPath: string): any[] {
  try {
    const r = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
    return Array.isArray(r.members) ? r.members : [];
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.error(`Failed to read roster at ${rosterPath}:`, err);
    }
    return [];
  }
}

export function MissionApp({
  context,
  rex,
  onExit,
  mouseEmitter,
  onCopy,
  onToggleMouse,
  onBell,
}: MissionAppProps) {
  const adapter = useRef<RexAdapter>(rex || new CliRexAdapter()).current;

  // Read initial mission.json & roster.json
  const missionData = useRef(
    (() => {
      try {
        return JSON.parse(fs.readFileSync(context.missionJsonPath, 'utf-8'));
      } catch {
        return {};
      }
    })()
  ).current;

  const rexSessionId = missionData.rex_session_id || `crew-${context.id}`;

  const lastProcessedSeq = useRef<number>(0);
  const ephemeralIdRef = useRef<number>(-1);
  const questionMap = useRef<Map<number, FeedItem>>(new Map());
  const liveStatusRef = useRef<Map<string, { state?: RunState; msg?: string; runtime?: string }>>(new Map());

  const initialEventsSig = useRef<string>(getFileSignature(context.eventsPath)).current;
  const initialRoster = useRef<any[]>(readRosterFile(context.rosterPath)).current;
  const initialRosterSig = useRef<string>(getFileSignature(context.rosterPath)).current;
  const initialEvents = useRef<CrewEvent[]>(readEvents(context.eventsPath)).current;
  const lastMissionStateRef = useRef<string | undefined>(
    (() => {
      for (let i = initialEvents.length - 1; i >= 0; i--) {
        const e = initialEvents[i];
        if (e.type === 'mission_state') return e.state;
      }
      return undefined;
    })()
  );
  const [missionState, setMissionState] = useState<string | undefined>(lastMissionStateRef.current);

  // Function to convert raw events into feed items and update state
  const parseEventsToFeed = (events: CrewEvent[]): FeedItem[] => {
    const items: FeedItem[] = [];
    const qMap = questionMap.current;

    for (const e of events) {
      if (e.seq <= lastProcessedSeq.current) continue;
      lastProcessedSeq.current = Math.max(lastProcessedSeq.current, e.seq);

      if (e.type === 'mission_state') {
        if (e.state !== lastMissionStateRef.current) {
          lastMissionStateRef.current = e.state;
          setMissionState(e.state);
        }
      } else if (e.type === 'message') {
        items.push({
          id: e.seq,
          ts: new Date(e.ts),
          kind: 'message',
          from: e.from,
          to: e.to || [],
          body: e.body,
        });
      } else if (e.type === 'question') {
        const item: FeedItem = {
          id: e.seq,
          ts: new Date(e.ts),
          kind: 'question',
          from: e.from,
          to: [],
          body: e.body,
          choices: e.choices,
        };
        qMap.set(e.qid || e.seq, item);
        items.push(item);
      } else if (e.type === 'answer') {
        const q = qMap.get(e.qid);
        const answeredText = `${e.choice}${e.note ? `（${e.note}）` : ''}`;
        if (q) {
          q.answered = answeredText;
        }
        items.push({
          id: e.seq,
          ts: new Date(e.ts),
          kind: 'answer',
          from: 'human',
          to: q ? [q.from] : [],
          body: `回答：${answeredText}`,
        });
      } else if (e.type === 'inbox_read') {
        items.push({
          id: e.seq,
          ts: new Date(e.ts),
          kind: 'system',
          from: 'crew',
          to: [],
          body: `@${e.from} 已读收件箱 (inbox_read)`,
        });
      } else if (e.type === 'delivery') {
        if (e.state === 'unsubmitted') {
          items.push({
            id: e.seq,
            ts: new Date(e.ts),
            kind: 'warning',
            from: 'crew',
            to: [],
            body: `@${e.handle} 的收件提示仍在输入框里未提交 — 选中卡片 Enter 跳过去按回车`,
          });
        }
      }
    }
    return items;
  };

  const buildMembersSnapshot = (
    events: CrewEvent[],
    prevMembers: Member[] = [],
    rosterListInput?: any[]
  ): Member[] => {
    const rosterList = rosterListInput ?? readRosterFile(context.rosterPath);
    const prevByHandle = new Map(prevMembers.map((m) => [m.handle, m]));

    // Fallback: if roster.json has no members yet, build from member_joined events
    const baseList: any[] =
      rosterList.length > 0
        ? rosterList
        : events
            .filter((e): e is Extract<CrewEvent, { type: 'member_joined' }> => e.type === 'member_joined')
            .map((e) => ({
              handle: e.handle,
              role: e.role,
              runtime: e.runtime,
              block_id: e.block_id,
              joined_seq: e.seq,
            }));

    const leftEventHandles = new Set<string>();
    const latestDelivery = new Map<string, Delivery>();
    const latestStatus = new Map<string, { state?: RunState; msg?: string; exitEvidence?: string }>();
    const deliveryFromEventState = (state: unknown): Delivery => {
      if (state === 'confirmed') return 'idle';
      if (state === 'unverified') return 'confirming';
      if (state === 'unsubmitted' || state === 'held_draft' || state === 'stuck' || state === 'queued_busy') {
        return state;
      }
      return 'idle';
    };
    for (const e of events) {
      if (e.type === 'member_left' && e.handle) {
        leftEventHandles.add(e.handle);
      } else if (e.type === 'delivery' && e.handle) {
        latestDelivery.set(e.handle, deliveryFromEventState(e.state));
      } else if (e.type === 'member_status' && e.handle) {
        const cur = latestStatus.get(e.handle) || {};
        if (e.state) cur.state = e.state as RunState;
        if (e.msg !== undefined) cur.msg = e.msg;
        if (typeof e.exit_evidence === 'string') cur.exitEvidence = e.exit_evidence;
        latestStatus.set(e.handle, cur);
      }
    }

    return baseList.map((rm) => {
      const prev = prevByHandle.get(rm.handle);
      const blockId = rm.block_id || prev?.block || '';
      const isLeft = leftEventHandles.has(rm.handle);
      const proj = isLeft ? null : projectInbox(events, rm.handle, rm.joined_seq || 0);
      const st = latestStatus.get(rm.handle);
      const currentState: RunState = st?.state || prev?.state || 'starting';
      const currentMsg = st?.msg !== undefined ? st.msg : (prev?.msg || '');
      const currentDelivery: Delivery = isLeft ? 'idle' : (latestDelivery.get(rm.handle) || prev?.delivery || 'idle');

      const live = !isLeft && blockId ? liveStatusRef.current.get(blockId) : undefined;
      // daemon 带 exit_evidence 的 failed 是最终判定，优先于订阅中残留的
      // stale live idle/done；普通 live 状态仍用于更及时地展示 runtime 状态。
      const daemonFailed = st?.state === 'failed' && typeof st?.exitEvidence === 'string';
      const preferLive = !daemonFailed && live?.state;
      return {
        handle: rm.handle,
        role: rm.role,
        runtime: live?.runtime || rm.runtime,
        block: blockId,
        state: isLeft ? 'stopped' : (preferLive || currentState),
        msg: preferLive && live?.msg !== undefined ? live.msg : currentMsg,
        unread: proj ? proj.unread.length : 0,
        delivery: currentDelivery,
        joinedSeq: rm.joined_seq || 0,
        left: isLeft || undefined,
      } as Member;
    });
  };

  const [members, setMembers] = useState<Member[]>(() =>
    buildMembersSnapshot(initialEvents, [], initialRoster)
  );
  const [feed, setFeed] = useState<FeedItem[]>(() => parseEventsToFeed(initialEvents));

  // Function to process events and update feed & members
  const processNewEvents = (events: CrewEvent[], rosterList?: any[]) => {
    const newItems = parseEventsToFeed(events);

    if (newItems.length > 0) {
      setFeed((prev) => [...prev, ...newItems]);
    }

    setMembers((prevMembers) => buildMembersSnapshot(events, prevMembers, rosterList));
  };

  useEffect(() => {
    let lastEventsSig = initialEventsSig;
    let lastRosterSig = initialRosterSig;
    let cachedEvents = initialEvents;

    // 1. Poll/watch events file & roster changes (only re-read when signature changed)
    const interval = setInterval(() => {
      const eventsSig = getFileSignature(context.eventsPath);
      const rosterSig = getFileSignature(context.rosterPath);
      if (eventsSig === lastEventsSig && rosterSig === lastRosterSig) {
        return;
      }
      const eventsChanged = eventsSig !== lastEventsSig;
      const rosterChanged = rosterSig !== lastRosterSig;
      lastEventsSig = eventsSig;
      lastRosterSig = rosterSig;

      const currentEvents = eventsChanged ? readEvents(context.eventsPath) : cachedEvents;
      cachedEvents = currentEvents;
      const rosterList = readRosterFile(context.rosterPath);
      const latestSeq = currentEvents.length > 0 ? currentEvents[currentEvents.length - 1].seq : 0;

      if (latestSeq > lastProcessedSeq.current || rosterChanged) {
        processNewEvents(currentEvents, rosterList);
      }
    }, 300);

    // 2. Rex events subscription
    let subscription: RexSubscription | undefined;
    if (rexSessionId && typeof adapter.subscribeEvents === 'function') {
      try {
        subscription = adapter.subscribeEvents(rexSessionId, (event: any) => {
          const be = event?.payload?.event ?? event;
          const eventPayload = be?.payload || {};
          const eventName = eventPayload.name || be?.name;
          const blockId = eventPayload.block_id || be?.block_id;

          if (
            blockId &&
            ((be?.type === 'block_event' &&
              (eventName === 'program_status_removed' || eventName === 'child_exited')) ||
              be?.type === 'block_closed')
          ) {
            // live 状态只是即时提示；状态记录被移除、进程退出或 block 关闭后，
            // 不能再让 stale idle/done 覆盖 daemon 写出的 failed/unknown。
            liveStatusRef.current.delete(blockId);
            setMembers((prev) =>
              prev.map((m) =>
                m.block === blockId && !m.left && m.state !== 'failed'
                  ? { ...m, state: 'unknown', msg: '' }
                  : m
              )
            );
            return;
          }

          if (be?.type === 'block_event' && eventName === 'program_status_changed') {
            const rec = eventPayload.payload?.record || {};
            const liveState = rec.state as RunState | undefined;
            const liveMsg = rec.msg as string | undefined;
            const liveRuntime = rec.app as string | undefined;
            liveStatusRef.current.set(blockId, {
              state: liveState,
              msg: liveMsg,
              runtime: liveRuntime,
            });
            setMembers((prev) =>
              prev.map((m) => {
                if (m.block === blockId && !m.left && m.state !== 'failed') {
                  return {
                    ...m,
                    state: liveState || m.state,
                    msg: liveMsg !== undefined ? liveMsg : m.msg,
                    runtime: liveRuntime || m.runtime,
                  };
                }
                return m;
              })
            );
            const ephId = ephemeralIdRef.current--;
            setFeed((prev) => [
              ...prev,
              {
                id: ephId,
                ts: new Date(),
                kind: 'system',
                from: 'crew',
                to: [],
                body: `…${blockId.slice(-4)} → ${rec.state || '?'} ${rec.msg || ''}`,
              },
            ]);
          }
        });
      } catch (err: unknown) {
        console.error('Failed to subscribe Rex events:', err);
      }
    }

    return () => {
      clearInterval(interval);
      if (subscription) {
        subscription.unsubscribe();
      }
    };
  }, [context.eventsPath, context.rosterPath, rexSessionId]);

  const handleSend = (to: string[], body: string) => {
    appendEvent(context.eventsPath, {
      type: 'message',
      from: 'human',
      to,
      body,
    });
  };

  const handleAnswer = (qid: number, choice: string, note?: string) => {
    appendEvent(context.eventsPath, {
      type: 'answer',
      from: 'human',
      qid,
      choice,
      note,
    });
  };

  const handleJump = async (m: Member): Promise<string | void> => {
    if (!m?.block || !rexSessionId) return '未找到对应 block 或 session';
    try {
      await adapter.focus(rexSessionId, m.block);
      if (adapter.lastFocusOutcome && !adapter.lastFocusOutcome.clientSelected) {
        return adapter.lastFocusOutcome.reason === 'no_app_client'
          ? '未检测到在线 Rex.app 客户端（仅切换后台焦点）'
          : '未匹配到当前会话的 Rex.app 客户端';
      }
    } catch (err: unknown) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  return (
    <App
      title={context.title}
      missionId={context.id}
      sessionId={rexSessionId}
      members={members}
      feed={feed}
      missionState={missionState}
      onSend={handleSend}
      onAnswer={handleAnswer}
      onJump={handleJump}
      onQuit={onExit}
      onCopy={onCopy}
      onToggleMouse={onToggleMouse}
      onBell={onBell}
      mouseEmitter={mouseEmitter}
    />
  );
}

export interface RunTuiOptions {
  missionId?: string;
  rex?: RexAdapter;
  crewHome?: string;
  cwd?: string;
}

export async function runTui(options?: RunTuiOptions): Promise<number> {
  const ctx = findMission({
    missionId: options?.missionId,
    crewHome: options?.crewHome,
    cwd: options?.cwd,
  });

  const rex = options?.rex || new CliRexAdapter();
  const mouseWrapper = createMouseStdinWrapper(process.stdin);

  // Enter alternate screen buffer & enable SGR mouse tracking
  process.stdout.write(`\x1b[?1049h\x1b[H${SGR_MOUSE_ENABLE}`);

  const toggleMouse = (enabled: boolean) => {
    process.stdout.write(enabled ? SGR_MOUSE_ENABLE : SGR_MOUSE_DISABLE);
  };

  return new Promise<number>((resolve) => {
    let resolved = false;
    let inkApp: ReturnType<typeof render>;
    let onSignal: () => void;

    const cleanup = (code: number = 0) => {
      if (resolved) return;
      resolved = true;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.stdout.write(`${SGR_MOUSE_DISABLE}\x1b[?1049l`);
      mouseWrapper.cleanup();
      resolve(code);
    };

    onSignal = () => {
      inkApp.unmount();
      cleanup(0);
    };

    inkApp = render(
      <MissionApp
        context={ctx}
        rex={rex}
        mouseEmitter={mouseWrapper.mouseEmitter}
        onCopy={(t) => writeOsc52(t)}
        onToggleMouse={toggleMouse}
        onBell={() => {
          if (typeof process !== 'undefined' && process.stdout?.write) {
            process.stdout.write('\x07');
          }
        }}
        onExit={() => {
          inkApp.unmount();
          cleanup(0);
        }}
      />,
      { stdin: mouseWrapper.stdin, exitOnCtrlC: false }
    );

    inkApp.waitUntilExit().then(() => cleanup(0));

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });
}
