import { describe, it, expect, beforeEach, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendEvent, readEvents } from '../src/core/events.js';

const TEST_DIR = path.resolve(process.cwd(), '.tmp-test', 'events-test');

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

describe('events.ts', () => {
  it('concurrent append: 2 processes each append 200 items -> 400 lines parseable, seq 1..400 no dupes', async () => {
    const eventsPath = path.join(TEST_DIR, `events-concurrent-${Date.now()}.ndjson`);
    const workerScript = path.resolve(process.cwd(), 'test/helpers/append-worker.ts');

    // Spawn 2 separate OS processes
    const p1 = Bun.spawn(['bun', workerScript, eventsPath, 'worker1', '200'], {
      stdout: 'inherit',
      stderr: 'inherit',
    });
    const p2 = Bun.spawn(['bun', workerScript, eventsPath, 'worker2', '200'], {
      stdout: 'inherit',
      stderr: 'inherit',
    });

    const exit1 = await p1.exited;
    const exit2 = await p2.exited;

    expect(exit1).toBe(0);
    expect(exit2).toBe(0);

    const raw = fs.readFileSync(eventsPath, 'utf-8');
    const lines = raw.trim().split('\n').filter(Boolean);
    expect(lines.length).toBe(400);

    const events = readEvents(eventsPath);
    expect(events.length).toBe(400);

    const seqs = events.map((e) => e.seq);
    const expectedSeqs = Array.from({ length: 400 }, (_, i) => i + 1);
    expect(seqs).toEqual(expectedSeqs);
  });

  it('incomplete trailing line: repairing partial line before append', () => {
    const eventsPath = path.join(TEST_DIR, `events-partial-${Date.now()}.ndjson`);
    const firstEvent = { seq: 1, ts: '2026-11-12T00:00:00Z', type: 'message', from: 'test', to: [], body: 'ok' };
    fs.writeFileSync(eventsPath, JSON.stringify(firstEvent) + '\n{"seq":2,"from":"broken"'); // partial line without newline

    const appended = appendEvent(eventsPath, {
      type: 'message',
      from: 'repaired',
      to: [],
      body: 'fixed',
    });

    expect(appended.seq).toBe(2);

    const events = readEvents(eventsPath);
    expect(events.length).toBe(2);
    expect(events[0].seq).toBe(1);
    expect(events[1].seq).toBe(2);
    expect(events[1].from).toBe('repaired');
  });

  it('readEvents hides valid JSON without LF so tailing can see the reused seq', () => {
    const eventsPath = path.join(TEST_DIR, 'events-uncommitted.ndjson');
    const firstEvent = appendEvent(eventsPath, { type: 'message', body: 'committed' });
    const uncommitted = { ...firstEvent, seq: firstEvent.seq + 1, body: 'no LF' };
    fs.appendFileSync(eventsPath, JSON.stringify(uncommitted));

    const before = readEvents(eventsPath);
    expect(before).toEqual([firstEvent]);
    const lastSeenSeq = before.at(-1)?.seq ?? 0;

    const appended = appendEvent(eventsPath, { type: 'message', body: 'replacement' });
    expect(appended.seq).toBe(uncommitted.seq);
    expect(readEvents(eventsPath).filter((event) => event.seq > lastSeenSeq)).toEqual([appended]);
  });

  it('appendEvent finishes a short write before returning success', () => {
    const eventsPath = path.join(TEST_DIR, 'events-short-write.ndjson');
    const firstEvent = appendEvent(eventsPath, { type: 'message', body: 'committed' });
    const writeSync = fs.writeSync;
    const writeSpy = spyOn(fs, 'writeSync').mockImplementationOnce((
      fd: number,
      buffer: NodeJS.ArrayBufferView | string,
      offset?: number | null,
      length?: number | BufferEncoding | null,
      position?: number | null,
    ) => {
      if (typeof buffer === 'string' || typeof length !== 'number') {
        throw new Error('Expected a buffer write with explicit length');
      }
      return writeSync(fd, buffer, offset, length - 1, position); // Leave out only the LF.
    });

    try {
      const appended = appendEvent(eventsPath, { type: 'message', body: '短写' });
      expect(fs.readFileSync(eventsPath, 'utf-8')).toBe(`${JSON.stringify(firstEvent)}\n${JSON.stringify(appended)}\n`);
      expect(writeSpy).toHaveBeenCalledTimes(2);
      expect(readEvents(eventsPath)).toEqual([firstEvent, appended]);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('appendEvent throws if writeSync makes no progress', () => {
    const eventsPath = path.join(TEST_DIR, 'events-zero-write.ndjson');
    const writeSpy = spyOn(fs, 'writeSync').mockReturnValueOnce(0);

    try {
      expect(() => appendEvent(eventsPath, { type: 'message', body: 'not written' })).toThrow();
      expect(readEvents(eventsPath)).toEqual([]);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('readEvents skips malformed complete lines', () => {
    const eventsPath = path.join(TEST_DIR, `events-malformed-${Date.now()}.ndjson`);
    const line1 = JSON.stringify({ seq: 1, ts: '2026-11-12T00:00:00Z', type: 'message', from: 'a', to: [], body: '1' });
    const malformed = 'INVALID JSON LINE';
    const line2 = JSON.stringify({ seq: 2, ts: '2026-11-12T00:00:01Z', type: 'message', from: 'b', to: [], body: '2' });
    fs.writeFileSync(eventsPath, `${line1}\n${malformed}\n${line2}\n`);

    const events = readEvents(eventsPath);
    expect(events.length).toBe(2);
    expect(events[0].seq).toBe(1);
    expect(events[1].seq).toBe(2);
  });
});
