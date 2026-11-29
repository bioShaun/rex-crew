import type { CrewEvent, MessageEvent, QuestionEvent, AnswerEvent, InboxReadEvent } from './events.js';

export interface InboxMessage {
  event: CrewEvent;
  seq: number;
  from: string;
  to: string[];
  body: string;
  ts: string;
  attrs?: any;
}

export interface OtherMessageSummary {
  seq: number;
  from: string;
  to: string[];
  preview: string;
}

export interface InboxProjection {
  currentWatermark: number;
  unread: InboxMessage[];
  allInboxMessages: InboxMessage[];
  otherMessages: OtherMessageSummary[];
}

export function projectInbox(
  events: CrewEvent[],
  handle: string,
  joinedSeq: number = 0
): InboxProjection {
  let currentWatermark = joinedSeq;
  const questionMap = new Map<number, QuestionEvent>();

  // Track questions and find the watermark
  for (const event of events) {
    if (event.type === 'question') {
      questionMap.set(event.seq, event as QuestionEvent);
    } else if (event.type === 'inbox_read') {
      const readEvent = event as InboxReadEvent;
      // §5.3: 只确认读记录之前的事件，且已读水位只前进不后退
      if (
        readEvent.from === handle &&
        Number.isSafeInteger(readEvent.up_to) &&
        readEvent.up_to < readEvent.seq &&
        readEvent.up_to > currentWatermark
      ) {
        currentWatermark = readEvent.up_to;
      }
    }
  }

  const allInboxMessages: InboxMessage[] = [];
  const otherMessages: OtherMessageSummary[] = [];

  for (const event of events) {
    if (event.seq <= joinedSeq) {
      continue;
    }

    if (event.type === 'message') {
      const msg = event as MessageEvent;
      const isFromSelf = msg.from === handle;
      const isBroadcast = !msg.to || msg.to.length === 0;
      const isAddressedToSelf = Array.isArray(msg.to) && msg.to.includes(handle);

      if (isFromSelf) {
        // §5.3: 自己发的广播不进自己的收件箱
        continue;
      }

      if (isBroadcast || isAddressedToSelf) {
        allInboxMessages.push({
          event: msg,
          seq: msg.seq,
          from: msg.from,
          to: msg.to || [],
          body: msg.body,
          ts: msg.ts,
          attrs: msg.attrs,
        });
      } else {
        // Message between other members
        otherMessages.push({
          seq: msg.seq,
          from: msg.from,
          to: msg.to || [],
          preview: msg.body.length > 60 ? msg.body.slice(0, 57) + '...' : msg.body,
        });
      }
    } else if (event.type === 'answer') {
      const ans = event as AnswerEvent;
      const q = questionMap.get(ans.qid);
      const isQuestioner = q && q.from === handle;

      if (isQuestioner) {
        // Enters questioner's inbox as a message
        const noteStr = ans.note ? ` (${ans.note})` : '';
        const body = `[Answer to Q#${ans.qid}] ${ans.choice}${noteStr}`;
        allInboxMessages.push({
          event: ans,
          seq: ans.seq,
          from: ans.from,
          to: [handle],
          body,
          ts: ans.ts,
          attrs: { qid: ans.qid, choice: ans.choice, note: ans.note },
        });
      } else if (q) {
        otherMessages.push({
          seq: ans.seq,
          from: ans.from,
          to: [q.from],
          preview: `[Answer to Q#${ans.qid}] ${ans.choice}`,
        });
      }
    }
  }

  const unread = allInboxMessages.filter((m) => m.seq > currentWatermark);
  const recentOther = otherMessages.slice(-10);

  return {
    currentWatermark,
    unread,
    allInboxMessages,
    otherMessages: recentOther,
  };
}
