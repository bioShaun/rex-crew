import { describe, it, expect } from 'bun:test';
import { projectInbox } from '../src/core/inbox.js';
import type { CrewEvent, MessageEvent, QuestionEvent, AnswerEvent, InboxReadEvent } from '../src/core/events.js';

describe('inbox.ts (§5.3 Inbox Projection Rules)', () => {
  it('broadcast does NOT enter sender inbox', () => {
    const events: CrewEvent[] = [
      { seq: 1, ts: '2026-11-12T00:00:01Z', type: 'message', from: 'planner', to: [], body: 'broadcast from planner' } as MessageEvent,
      { seq: 2, ts: '2026-11-12T00:00:02Z', type: 'message', from: 'executor', to: [], body: 'broadcast from executor' } as MessageEvent,
    ];

    // For planner: should NOT see seq 1, but should see seq 2
    const plannerInbox = projectInbox(events, 'planner');
    expect(plannerInbox.unread.map((m) => m.seq)).toEqual([2]);

    // For executor: should NOT see seq 2, but should see seq 1
    const executorInbox = projectInbox(events, 'executor');
    expect(executorInbox.unread.map((m) => m.seq)).toEqual([1]);
  });

  it('expired / lower up_to does not rollback watermark', () => {
    const events: CrewEvent[] = [
      { seq: 1, ts: '2026-11-12T00:00:01Z', type: 'message', from: 'human', to: ['planner'], body: 'm1' } as MessageEvent,
      { seq: 2, ts: '2026-11-12T00:00:02Z', type: 'message', from: 'human', to: ['planner'], body: 'm2' } as MessageEvent,
      { seq: 3, ts: '2026-11-12T00:00:03Z', type: 'inbox_read', from: 'planner', up_to: 2 } as InboxReadEvent,
      { seq: 4, ts: '2026-11-12T00:00:04Z', type: 'inbox_read', from: 'planner', up_to: 1 } as InboxReadEvent, // expired up_to
      { seq: 5, ts: '2026-11-12T00:00:05Z', type: 'message', from: 'human', to: ['planner'], body: 'm3' } as MessageEvent,
    ];

    const proj = projectInbox(events, 'planner');
    expect(proj.currentWatermark).toBe(2);
    expect(proj.unread.map((m) => m.seq)).toEqual([5]);
  });

  it.each([
    { kind: 'same-seq', upTo: 4 },
    { kind: 'future', upTo: 100 },
    { kind: 'fractional', upTo: 3.5 },
  ])('ignores $kind up_to and keeps unacknowledged messages unread', ({ upTo }) => {
    const events: CrewEvent[] = [
      { seq: 1, ts: '2026-11-12T00:00:01Z', type: 'message', from: 'human', to: ['planner'], body: 'already read' } as MessageEvent,
      { seq: 2, ts: '2026-11-12T00:00:02Z', type: 'inbox_read', from: 'planner', up_to: 1 } as InboxReadEvent,
      { seq: 3, ts: '2026-11-12T00:00:03Z', type: 'message', from: 'human', to: ['planner'], body: 'unread before invalid ack' } as MessageEvent,
      { seq: 4, ts: '2026-11-12T00:00:04Z', type: 'inbox_read', from: 'planner', up_to: upTo } as InboxReadEvent,
      { seq: 5, ts: '2026-11-12T00:00:05Z', type: 'message', from: 'human', to: ['planner'], body: 'unread after invalid ack' } as MessageEvent,
    ];

    const proj = projectInbox(events, 'planner');
    expect(proj.unread.map((m) => m.seq)).toEqual([3, 5]);
    expect(proj.currentWatermark).toBe(1);
  });

  it('reading snapshot: new messages arriving after read snapshot remain unread', () => {
    const initialEvents: CrewEvent[] = [
      { seq: 1, ts: '2026-11-12T00:00:01Z', type: 'message', from: 'human', to: ['planner'], body: 'm1' } as MessageEvent,
      { seq: 2, ts: '2026-11-12T00:00:02Z', type: 'message', from: 'human', to: ['planner'], body: 'm2' } as MessageEvent,
    ];

    // Snapshot at seq 2
    const readUpTo = 2;
    const eventsAfterRead: CrewEvent[] = [
      ...initialEvents,
      { seq: 3, ts: '2026-11-12T00:00:03Z', type: 'inbox_read', from: 'planner', up_to: readUpTo } as InboxReadEvent,
      { seq: 4, ts: '2026-11-12T00:00:04Z', type: 'message', from: 'human', to: ['planner'], body: 'm3 arrived concurrently' } as MessageEvent,
    ];

    const proj = projectInbox(eventsAfterRead, 'planner');
    expect(proj.currentWatermark).toBe(2);
    expect(proj.unread.map((m) => m.seq)).toEqual([4]);
  });

  it('answer enters questioner inbox', () => {
    const events: CrewEvent[] = [
      { seq: 1, ts: '2026-11-12T00:00:01Z', type: 'question', from: 'planner', qid: 1, body: 'Which way?', choices: ['A', 'B'] } as QuestionEvent,
      { seq: 2, ts: '2026-11-12T00:00:02Z', type: 'answer', from: 'human', qid: 1, choice: 'A', note: 'Go with A' } as AnswerEvent,
    ];

    // Planner asked seq 1, answer seq 2 should enter planner's inbox
    const plannerProj = projectInbox(events, 'planner');
    expect(plannerProj.unread.length).toBe(1);
    expect(plannerProj.unread[0].seq).toBe(2);
    expect(plannerProj.unread[0].body).toContain('A');

    // Executor did not ask seq 1, answer seq 2 should NOT enter executor's inbox
    const executorProj = projectInbox(events, 'executor');
    expect(executorProj.unread.length).toBe(0);
  });

  it('member joining midway only receives messages after joined_seq', () => {
    const events: CrewEvent[] = [
      { seq: 1, ts: '2026-11-12T00:00:01Z', type: 'message', from: 'planner', to: [], body: 'early broadcast' } as MessageEvent,
      { seq: 2, ts: '2026-11-12T00:00:02Z', type: 'message', from: 'planner', to: [], body: 'later broadcast' } as MessageEvent,
    ];

    // Joined at seq 1
    const lateJoinProj = projectInbox(events, 'late_member', 1);
    expect(lateJoinProj.unread.map((m) => m.seq)).toEqual([2]);
  });
});
