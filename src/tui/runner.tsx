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

export interface MissionAppProps {
  context: MissionContext;
  rex?: RexAdapter;
  onExit?: () => void;
}

export function MissionApp({ context, rex, onExit }: MissionAppProps) {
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

  const rosterMembers = useRef<any[]>(
    (() => {
      try {
        const r = JSON.parse(fs.readFileSync(context.rosterPath, 'utf-8'));
        return r.members || [];
      } catch {
        return [];
      }
    })()
  ).current;

  const lastProcessedSeq = useRef<number>(0);
  const questionMap = useRef<Map<number, FeedItem>>(new Map());

  // Function to convert raw events into feed items and update state
  const parseEventsToFeed = (events: CrewEvent[]): FeedItem[] => {
    const items: FeedItem[] = [];
    const qMap = questionMap.current;

    for (const e of events) {
      if (e.seq <= lastProcessedSeq.current) continue;
      lastProcessedSeq.current = Math.max(lastProcessedSeq.current, e.seq);

      if (e.type === 'message') {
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

  const initialEvents = useRef<CrewEvent[]>(readEvents(context.eventsPath)).current;

  // Build initial members
  const [members, setMembers] = useState<Member[]>(() =>
    rosterMembers.map((rm) => {
      const proj = projectInbox(initialEvents, rm.handle, rm.joined_seq || 0);
      let currentDelivery: Delivery = 'idle';
      let currentState: RunState = 'idle';
      let currentMsg = '';

      for (const e of initialEvents) {
        if (e.type === 'delivery' && e.handle === rm.handle) {
          currentDelivery = e.state as Delivery;
        } else if (e.type === 'member_status' && e.handle === rm.handle) {
          if (e.state) currentState = e.state as RunState;
          if (e.msg !== undefined) currentMsg = e.msg;
        }
      }

      return {
        handle: rm.handle,
        role: rm.role,
        runtime: rm.runtime,
        block: rm.block_id,
        state: currentState,
        msg: currentMsg,
        unread: proj.unread.length,
        delivery: currentDelivery,
        joinedSeq: rm.joined_seq || 0,
      };
    })
  );

  const [feed, setFeed] = useState<FeedItem[]>(() => parseEventsToFeed(initialEvents));

  // Function to process events and update feed & members
  const processNewEvents = (events: CrewEvent[]) => {
    const newItems = parseEventsToFeed(events);

    if (newItems.length > 0) {
      setFeed((prev) => [...prev, ...newItems]);
    }

    // Recompute members' unread counts and latest delivery states
    setMembers((prevMembers) => {
      return prevMembers.map((m) => {
        const proj = projectInbox(events, m.handle, (m as any).joinedSeq || 0);
        let currentDelivery = m.delivery;
        let currentState = m.state;
        let currentMsg = m.msg;

        for (const e of events) {
          if (e.type === 'delivery' && e.handle === m.handle) {
            currentDelivery = e.state as Delivery;
          } else if (e.type === 'member_status' && e.handle === m.handle) {
            if (e.state) currentState = e.state as RunState;
            if (e.msg !== undefined) currentMsg = e.msg;
          }
        }

        return {
          ...m,
          unread: proj.unread.length,
          delivery: currentDelivery,
          state: currentState,
          msg: currentMsg,
        };
      });
    });
  };

  useEffect(() => {
    // 1. Initial read
    const initialEvents = readEvents(context.eventsPath);
    processNewEvents(initialEvents);

    // 2. Poll/watch events file
    const interval = setInterval(() => {
      const currentEvents = readEvents(context.eventsPath);
      if (currentEvents.length > 0 && currentEvents[currentEvents.length - 1].seq > lastProcessedSeq.current) {
        processNewEvents(currentEvents);
      }
    }, 300);

    // 3. Rex events subscription
    let subscription: RexSubscription | undefined;
    if (rexSessionId && typeof adapter.subscribeEvents === 'function') {
      try {
        subscription = adapter.subscribeEvents(rexSessionId, (event: any) => {
          const be = event?.payload?.event;
          if (be?.type === 'block_event' && be.payload?.name === 'program_status_changed') {
            const blockId = be.payload.block_id;
            const rec = be.payload.payload?.record || {};
            setMembers((prev) =>
              prev.map((m) => {
                if (m.block === blockId) {
                  return {
                    ...m,
                    state: (rec.state as RunState) || m.state,
                    msg: rec.msg !== undefined ? rec.msg : m.msg,
                    runtime: rec.app || m.runtime,
                  };
                }
                return m;
              })
            );
            setFeed((prev) => [
              ...prev,
              {
                id: ++lastProcessedSeq.current,
                ts: new Date(),
                kind: 'system',
                from: 'crew',
                to: [],
                body: `…${blockId.slice(-4)} → ${rec.state || '?'} ${rec.msg || ''}`,
              },
            ]);
          }
        });
      } catch {}
    }

    return () => {
      clearInterval(interval);
      if (subscription) {
        subscription.unsubscribe();
      }
    };
  }, [context.eventsPath, rexSessionId]);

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

  const handleJump = async (m: Member) => {
    if (!m?.block || !rexSessionId) return;
    try {
      await adapter.focus(rexSessionId, m.block);
    } catch {}
  };

  return (
    <App
      title={context.title}
      missionId={context.id}
      sessionId={rexSessionId}
      members={members}
      feed={feed}
      onSend={handleSend}
      onAnswer={handleAnswer}
      onJump={handleJump}
      onQuit={onExit}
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

  // Enter alternate screen buffer
  process.stdout.write('\x1b[?1049h\x1b[H');

  return new Promise<number>((resolve) => {
    let resolved = false;
    const cleanup = (code: number = 0) => {
      if (resolved) return;
      resolved = true;
      process.stdout.write('\x1b[?1049l');
      resolve(code);
    };

    const inkApp = render(
      <MissionApp
        context={ctx}
        rex={rex}
        onExit={() => {
          inkApp.unmount();
          cleanup(0);
        }}
      />,
      { exitOnCtrlC: false }
    );

    inkApp.waitUntilExit().then(() => cleanup(0));

    process.on('SIGINT', () => {
      inkApp.unmount();
      cleanup(0);
    });
    process.on('SIGTERM', () => {
      inkApp.unmount();
      cleanup(0);
    });
  });
}
