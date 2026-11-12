import { describe, it, expect, beforeEach } from 'bun:test';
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
