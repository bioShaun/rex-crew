import { dlopen, FFIType } from 'bun:ffi';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Bun does not have a native fs.flock API. We use bun:ffi to call libc flock(2).
// This provides reliable, kernel-level cross-process mutual exclusion with zero polling.
const libc = dlopen('libc.so.6', {
  flock: {
    args: [FFIType.i32, FFIType.i32],
    returns: FFIType.i32,
  },
});

const LOCK_EX = 2;
const LOCK_UN = 8;

export type EventType =
  | 'mission_started'
  | 'member_joined'
  | 'member_left'
  | 'message'
  | 'question'
  | 'answer'
  | 'inbox_read'
  | 'delivery'
  | 'member_status'
  | 'mission_state';

export interface BaseEvent {
  seq: number;
  ts: string;
  type: EventType;
  [key: string]: any;
}

export interface MessageEvent extends BaseEvent {
  type: 'message';
  from: string;
  to: string[];
  body: string;
  attrs?: {
    report?: string;
    [key: string]: any;
  };
}

export interface QuestionEvent extends BaseEvent {
  type: 'question';
  from: string;
  qid: number;
  body: string;
  choices: string[];
}

export interface AnswerEvent extends BaseEvent {
  type: 'answer';
  from: 'human';
  qid: number;
  choice: string;
  note?: string;
}

export interface InboxReadEvent extends BaseEvent {
  type: 'inbox_read';
  from: string;
  up_to: number;
}

export interface MemberStatusEvent extends BaseEvent {
  type: 'member_status';
  handle: string;
  state: string;
  msg?: string;
  source: 'rex_event' | 'poll';
}

export interface MissionStateEvent extends BaseEvent {
  type: 'mission_state';
  state: string;
}

export interface MemberLeftEvent extends BaseEvent {
  type: 'member_left';
  handle: string;
  block_id?: string;
  reason?: string;
}

export type CrewEvent = BaseEvent;

export function appendEvent(
  eventsPath: string,
  eventInit: Omit<BaseEvent, 'seq' | 'ts'> & { ts?: string }
): CrewEvent {
  fs.mkdirSync(path.dirname(eventsPath), { recursive: true });

  const fd = fs.openSync(eventsPath, 'a+');
  try {
    const lockRet = libc.symbols.flock(fd, LOCK_EX);
    if (lockRet !== 0) {
      throw new Error(`flock failed with code ${lockRet}`);
    }

    let stat = fs.fstatSync(fd);
    let size = stat.size;
    let buf = Buffer.alloc(size);

    if (size > 0) {
      fs.readSync(fd, buf, 0, size, 0);

      // §5.2: repair incomplete trailing line (truncate to last newline)
      if (buf[size - 1] !== 0x0a) {
        const lastNl = buf.lastIndexOf(0x0a);
        const newSize = lastNl === -1 ? 0 : lastNl + 1;
        fs.ftruncateSync(fd, newSize);
        size = newSize;
        buf = buf.subarray(0, size);
      }
    }

    // Determine last seq from valid lines
    let lastSeq = 0;
    if (size > 0) {
      const content = buf.toString('utf-8');
      const lines = content.trimEnd().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed.seq === 'number') {
            lastSeq = parsed.seq;
            break;
          }
        } catch {
          // ignore malformed line
        }
      }
    }

    const seq = lastSeq + 1;
    const ts = eventInit.ts || new Date().toISOString();
    const event: CrewEvent = {
      type: eventInit.type,
      seq,
      ts,
      ...eventInit,
      ...(eventInit.type === 'question' ? { qid: seq } : {}),
    };

    const lineBytes = Buffer.from(JSON.stringify(event) + '\n');
    let written = 0;
    while (written < lineBytes.length) {
      const bytesWritten = fs.writeSync(fd, lineBytes, written, lineBytes.length - written, size + written);
      if (bytesWritten === 0) {
        throw new Error(`writeSync made no progress while appending to ${eventsPath}`);
      }
      written += bytesWritten;
    }

    return event;
  } finally {
    libc.symbols.flock(fd, LOCK_UN);
    fs.closeSync(fd);
  }
}

export function readEvents(eventsPath: string): CrewEvent[] {
  if (!fs.existsSync(eventsPath)) {
    return [];
  }

  const content = fs.readFileSync(eventsPath, 'utf-8');
  // §5.2: a record is not committed until its terminating LF is present.
  const lines = content.slice(0, content.lastIndexOf('\n') + 1).split('\n');
  const events: CrewEvent[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null && typeof parsed.seq === 'number') {
        events.push(parsed as CrewEvent);
      }
    } catch {
      // §5.2: skip malformed complete line
    }
  }

  return events;
}
