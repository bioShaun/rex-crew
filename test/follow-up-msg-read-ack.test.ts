import { expect, it } from 'bun:test';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../src/cli/cli-impl.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import { projectInbox } from '../src/core/inbox.js';
import { createMissionDir } from '../src/core/mission.js';

const reader = 'planner';
const inboxBody = '收件 A\nsecond line';
const otherBody = 'Other message O';
const report = 'reports/a.md';
type WriteCallback = (error?: Error | null) => void;

async function withInboxFixture<T>(
  run: (fixture: ReturnType<typeof createInboxFixture>) => Promise<T>,
  includeInbox = true
): Promise<T> {
  const tmp = path.resolve('.tmp-test');
  fs.mkdirSync(tmp, { recursive: true });
  const root = fs.mkdtempSync(path.join(tmp, 'msg-read-ack-'));
  try {
    return await run(createInboxFixture(root, includeInbox));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function createInboxFixture(root: string, includeInbox: boolean) {
  const crewHome = path.join(root, '.crew');
  const ctx = createMissionDir({
    id: '20261128-msg-read-ack', title: 'Read ACK', crewName: 'pair', goal: 'Test read ACK', crewHome, cwd: root,
  });
  const a = includeInbox ? appendEvent(ctx.eventsPath, {
    type: 'message', from: 'human', to: [reader], body: inboxBody, attrs: { report },
  }) : undefined;
  const o = appendEvent(ctx.eventsPath, { type: 'message', from: 'human', to: ['executor'], body: otherBody });
  const events = () => readEvents(ctx.eventsPath);
  return {
    ctx, a, o, events,
    env: { CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: reader },
    acks: () => events().filter((event) => event.type === 'inbox_read'),
    unread: () => projectInbox(events(), reader).unread.map(({ seq }) => seq),
    summary: `\n--- Recent messages between other members ---\n  [#${o.seq}] @human -> @executor: ${otherBody}\n`,
  };
}

async function withCapturedRead<T>(
  env: Record<string, string>,
  write: (cb: WriteCallback) => boolean,
  run: (capture: { output: () => string; errors: string[]; chunks: string[] }) => Promise<T>
): Promise<T> {
  const stdout = process.stdout;
  const originalWrite = stdout.write;
  const originalLog = console.log;
  const originalError = console.error;
  const previousEnv = { ...process.env };
  const errorListeners = stdout.listenerCount('error');
  const output: string[] = [];
  const errors: string[] = [];
  const chunks: string[] = [];

  Object.assign(process.env, env);
  console.log = (...args) => output.push(`${args.join(' ')}\n`);
  console.error = (...args) => errors.push(args.join(' '));
  stdout.write = (chunk, encodingOrCallback, callback?: WriteCallback) => {
    chunks.push(String(chunk));
    output.push(String(chunk));
    const cb = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    if (!cb) throw new Error('expected stdout write callback');
    return write(cb);
  };
  try {
    return await run({ output: () => output.join(''), errors, chunks });
  } finally {
    stdout.write = originalWrite;
    console.log = originalLog;
    console.error = originalError;
    process.env = previousEnv;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stdout.listenerCount('error')).toBe(errorListeners);
  }
}

const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });

for (const mode of ['default', '--all']) {
  const args = ['msg', 'read', ...(mode === '--all' ? [mode] : [])];

  it(`msg read ${mode} waits for the stdout callback and ACKs only the snapshot`, async () => {
    await withInboxFixture(async ({ ctx, env, a, o, acks, unread, summary }) => {
      const before = acks();
      let release: WriteCallback | undefined;
      await withCapturedRead(env, (cb) => {
        release = cb;
        return false;
      }, async ({ output, errors, chunks }) => {
        const read = main(args);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const beforeCallback = acks();
        const b = appendEvent(ctx.eventsPath, { type: 'message', from: 'human', to: [reader], body: 'New message B' });
        release?.();
        const code = await read;

        expect(beforeCallback).toEqual(before);
        expect(code).toBe(0);
        expect(errors).toEqual([]);
        const expected = `[#${a!.seq}] @human -> @planner\n  ${inboxBody}\n  Report: ${report}\n`
          + (mode === 'default' ? summary : '');
        expect(chunks).toEqual([expected]);
        expect(output()).toBe(expected);
        const added = acks().slice(before.length);
        expect(added).toMatchObject([{ from: reader, up_to: a!.seq }]);
        expect(added[0].up_to).not.toBe(o.seq);
        expect(added[0].up_to).not.toBe(b.seq);
        expect(unread()).toEqual([b.seq]);
      });
    });
  });

  const failures = [
    { name: 'synchronous throw', fail: () => { throw epipe; } },
    { name: 'callback error then stream error', fail: (cb: WriteCallback) => {
      cb(epipe);
      process.stdout.emit('error', epipe);
    } },
    { name: 'stream error then successful callback', fail: (cb: WriteCallback) => {
      process.stdout.emit('error', epipe);
      cb();
    } },
  ];

  for (const { name, fail } of failures) {
    it(`msg read ${mode} does not ACK on ${name}`, async () => {
      await withInboxFixture(async ({ env, a, acks, unread }) => {
        const before = acks();
        let notificationsDelivered = false;
        await withCapturedRead(env, (cb) => {
          fail(cb);
          notificationsDelivered = true;
          return false;
        }, async ({ errors }) => {
          const code = await main(args);
          expect(acks()).toEqual(before);
          expect(unread()).toEqual([a!.seq]);
          expect(code).toBe(1);
          expect(errors).toEqual(['stdout write failed; messages not acknowledged: EPIPE']);
          // A missing error listener could make emit() throw inside write(), where main would not see it.
          expect(notificationsDelivered).toBe(name !== 'synchronous throw');
        });
      });
    });
  }
}

it.each([
  { args: [], label: 'default without unread', output: (summary: string) => `No unread messages.\n${summary}` },
  { args: ['--all'], label: '--all without inbox', output: () => 'No messages.\n' },
])('msg read keeps output and does not ACK: $label', async ({ args, output: expected }) => {
  await withInboxFixture(async ({ env, acks, summary }) => {
    const before = acks();
    await withCapturedRead(env, () => { throw new Error('unexpected direct write'); }, async ({ output, errors }) => {
      expect(await main(['msg', 'read', ...args])).toBe(0);
      expect(output()).toBe(expected(summary));
      expect(errors).toEqual([]);
      expect(acks()).toEqual(before);
    });
  }, false);
});

it.each([['--since', '1'], ['--from', 'human']] as const)('msg read %s %s displays messages without ACK', async (flag, value) => {
  await withInboxFixture(async ({ env, a, o, acks, unread }) => {
    const before = acks();
    await withCapturedRead(env, () => { throw new Error('unexpected direct write'); }, async ({ output, errors }) => {
      expect(await main(['msg', 'read', flag, value])).toBe(0);
      expect(output()).toBe(`[#${a!.seq}] ${a!.ts} @human -> @planner\n  ${inboxBody}\n`
        + `[#${o.seq}] ${o.ts} @human -> @executor\n  ${otherBody}\n`);
      expect(errors).toEqual([
        'Note: 1 unread message(s) remain. Run "crew msg read" without --since/--from to read and acknowledge them.',
      ]);
      expect(acks()).toEqual(before);
      expect(unread()).toEqual([a!.seq]);
    });
  });
});

const libc = dlopen('libc.so.6', {
  pipe: { args: [FFIType.ptr], returns: FFIType.i32 },
});

function closePipeFd(fd: number) {
  try {
    fs.closeSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EBADF') throw error;
  }
}

function spawnRead(env: Record<string, string>, stdout: 'pipe' | number) {
  return Bun.spawn([process.execPath, 'src/cli/main.ts', 'msg', 'read'], {
    env: { ...process.env, ...env }, stdin: 'ignore', stdout, stderr: 'pipe',
  });
}

function spawnReadWithClosedPipe(env: Record<string, string>) {
  const fds = new Int32Array(2);
  if (libc.symbols.pipe(ptr(fds)) !== 0) throw new Error('pipe(2) failed');
  const [readFd, writeFd] = fds;
  try {
    closePipeFd(readFd);
    return spawnRead(env, writeFd);
  } finally {
    closePipeFd(writeFd);
  }
}

async function collectRead(child: ReturnType<typeof spawnRead>, label: string) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const stdoutText = typeof child.stdout === 'number' ? '' : new Response(child.stdout).text();
    const [code, stdout, stderr] = await Promise.race([
      Promise.all([child.exited, stdoutText, new Response(child.stderr).text()]),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label}: timeout after 10 seconds`)), 10_000);
      }),
    ]);
    return { code, signal: child.signalCode, stdout, stderr };
  } finally {
    clearTimeout(timeout);
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } finally {
      await child.exited;
    }
  }
}

it('msg read leaves the inbox unread on a real closed pipe in three independent rounds', async () => {
  for (let round = 1; round <= 3; round++) {
    await withInboxFixture(async ({ env, a, acks }) => {
      const before = acks();
      const label = `closed pipe round ${round} positive control (fixture/build)`;
      const result = await collectRead(spawnRead(env, 'pipe'), label);
      expect(result, label).toMatchObject({ code: 0, signal: null, stdout: expect.stringContaining(inboxBody) });
      const added = acks().slice(before.length);
      expect(added, label).toMatchObject([{ from: reader, up_to: a!.seq }]);
      console.log(`${label}: exit=${result.code} ACK up_to=${added[0].up_to}; read A`);
    });

    await withInboxFixture(async ({ env, a, acks, unread }) => {
      const before = acks();
      const label = `closed pipe round ${round}`;
      const result = await collectRead(spawnReadWithClosedPipe(env), label);
      const added = acks().slice(before.length);
      const unreadSeqs = unread();
      const evidence = `${label}: exit=${result.code} signal=${result.signal} stderr=${JSON.stringify(result.stderr)}`
        + ` ACKs added=${JSON.stringify(added)} unread=${JSON.stringify(unreadSeqs)} A.seq=${a!.seq}`;
      console.log(evidence);
      expect(result.signal === 'SIGPIPE'
        || (result.signal === null && result.code === 1 && /stdout write failed/.test(result.stderr)), evidence).toBe(true);
      expect(added, evidence).toEqual([]);
      expect(unreadSeqs, evidence).toEqual([a!.seq]);
    });
  }
}, 65_000);
