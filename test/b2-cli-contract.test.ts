import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../src/cli/cli-impl.js';
import {
  addRoleToMission,
  createMissionDir,
  findMission,
  startMission,
  type MissionContext,
} from '../src/core/mission.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-test', 'b2-cli-contract');
const CREW_ENV_KEYS = ['CREW_HOME', 'CREW_MISSION', 'CREW_HANDLE'] as const;
const ORIGINAL_ENV = new Map<string, string | undefined>(
  CREW_ENV_KEYS.map((key): [string, string | undefined] => [key, process.env[key]])
);

class UnreachableRexAdapter extends FakeRexAdapter {
  async listSessions(): Promise<Array<{ sessionId: string; label: string }>> {
    const err = new Error('Rex server unreachable: failed to connect');
    (err as any).exitCode = 3;
    throw err;
  }
}

function restoreCrewEnv() {
  for (const key of CREW_ENV_KEYS) {
    const value = ORIGINAL_ENV.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function runCli(
  args: string[],
  options?: {
    rex?: FakeRexAdapter;
    env?: Partial<Record<(typeof CREW_ENV_KEYS)[number], string>>;
  }
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWrite = process.stdout.write;
  const previousEnv = new Map<string, string | undefined>();

  for (const key of CREW_ENV_KEYS) {
    previousEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(options?.env || {})) {
    if (value !== undefined) process.env[key] = value;
  }

  console.log = (...parts: any[]) => out.push(parts.map(String).join(' '));
  console.error = (...parts: any[]) => err.push(parts.map(String).join(' '));
  process.stdout.write = (chunk, encodingOrCallback, callback?: (error?: Error | null) => void) => {
    out.push(...String(chunk).replace(/\n$/, '').split('\n'));
    const cb = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    queueMicrotask(() => cb?.());
    return true;
  };

  try {
    const code = await main(args, options?.rex);
    return { code, out, err };
  } finally {
    process.stdout.write = originalWrite;
    console.log = originalLog;
    console.error = originalError;
    for (const key of CREW_ENV_KEYS) {
      const value = previousEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function makeWorkspace(name: string): string {
  const dir = path.join(TEST_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function createPairMission(id: string, cwd: string, crewHome: string): MissionContext {
  return createMissionDir({
    id,
    title: `B2 ${id}`,
    crewName: 'pair',
    goal: 'B2 CLI contract test mission',
    crewHome,
    cwd,
  });
}

beforeEach(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  for (const key of CREW_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  restoreCrewEnv();
});

describe('B2 CLI contract: mission targeting, argument validation, Rex availability, cwd', () => {
  const writeCases: Array<{ name: string; args: string[] }> = [
    { name: 'msg post', args: ['msg', 'post', 'hello outside mission'] },
    { name: 'ask', args: ['ask', 'Need a decision outside mission?'] },
    { name: 'answer', args: ['answer', '1', 'yes'] },
    { name: 'add-role', args: ['add-role', 'planner', '--handle', 'outside_planner'] },
    { name: 'remove-role', args: ['remove-role', 'planner'] },
  ];

  for (const writeCase of writeCases) {
    it(`write command outside mission exits 2 instead of selecting latest: ${writeCase.name}`, async () => {
      const workspace = makeWorkspace(`write-${writeCase.name.replace(/\s+/g, '-')}`);
      const crewHome = path.join(TEST_ROOT, `${writeCase.name.replace(/\s+/g, '-')}-home`);
      const ctx = createPairMission('20261128-b2-write-target', workspace, crewHome);
      const beforeEvents = readEvents(ctx.eventsPath).length;

      const res = await runCli(writeCase.args, {
        rex: new FakeRexAdapter(),
        env: { CREW_HOME: crewHome },
      });

      expect(res.code).toBe(2);
      expect(res.err.join('\n')).toMatch(/CREW_MISSION|--mission/);
      expect(readEvents(ctx.eventsPath).length).toBe(beforeEvents);
    });
  }

  it('write command outside mission succeeds when --mission is explicit', async () => {
    const workspace = makeWorkspace('write-explicit-workspace');
    const crewHome = path.join(TEST_ROOT, 'write-explicit-home');
    const ctx = createPairMission('20261128-b2-write-explicit', workspace, crewHome);

    const res = await runCli(['msg', 'post', '--mission', ctx.id, 'explicit mission write'], {
      env: { CREW_HOME: crewHome, CREW_HANDLE: 'human' },
    });

    expect(res.code).toBe(0);
    expect(readEvents(ctx.eventsPath).some((ev) => ev.type === 'message' && (ev as any).body === 'explicit mission write')).toBe(true);
  });

  it('read command outside mission may still default to the latest mission', async () => {
    const workspace = makeWorkspace('read-default-workspace');
    const crewHome = path.join(TEST_ROOT, 'read-default-home');
    const ctx = createPairMission('20261128-b2-read-default', workspace, crewHome);
    appendEvent(ctx.eventsPath, {
      type: 'message',
      from: 'executor',
      to: [],
      body: 'latest mission broadcast',
    });

    const res = await runCli(['msg', 'read'], {
      env: { CREW_HOME: crewHome, CREW_HANDLE: 'planner' },
    });

    expect(res.code).toBe(0);
    expect(res.out.join('\n')).toContain('latest mission broadcast');
  });

  it('missing value for a value flag exits 2 with a usage error', async () => {
    const workspace = makeWorkspace('missing-value-workspace');
    const crewHome = path.join(TEST_ROOT, 'missing-value-home');
    const ctx = createPairMission('20261128-b2-missing-value', workspace, crewHome);
    const beforeEvents = readEvents(ctx.eventsPath).length;

    const res = await runCli(['msg', 'post', 'hello', '--to'], {
      env: { CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' },
    });

    expect(res.code).toBe(2);
    expect(res.err.join('\n')).toContain('--to requires a value');
    expect(readEvents(ctx.eventsPath).length).toBe(beforeEvents);
  });

  it('msg post rejects an unknown flag instead of concatenating it into the body', async () => {
    const workspace = makeWorkspace('post-unknown-flag-workspace');
    const crewHome = path.join(TEST_ROOT, 'post-unknown-flag-home');
    const ctx = createPairMission('20261128-b2-post-unknown', workspace, crewHome);

    const res = await runCli(['msg', 'post', '--definitely-unknown', 'hello'], {
      env: { CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' },
    });

    expect(res.code).toBe(2);
    expect(res.err.join('\n')).toContain('Unknown flag');
    expect(readEvents(ctx.eventsPath).some((ev) => ev.type === 'message')).toBe(false);
  });

  it('ask rejects an unknown flag instead of concatenating it into the question', async () => {
    const workspace = makeWorkspace('ask-unknown-flag-workspace');
    const crewHome = path.join(TEST_ROOT, 'ask-unknown-flag-home');
    const ctx = createPairMission('20261128-b2-ask-unknown', workspace, crewHome);

    const res = await runCli(['ask', 'Deploy?', '--definitely-unknown'], {
      env: { CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'planner' },
    });

    expect(res.code).toBe(2);
    expect(res.err.join('\n')).toContain('Unknown flag');
    expect(readEvents(ctx.eventsPath).some((ev) => ev.type === 'question')).toBe(false);
  });

  it('NaN for --since exits 2 instead of silently ignoring the filter', async () => {
    const workspace = makeWorkspace('nan-since-workspace');
    const crewHome = path.join(TEST_ROOT, 'nan-since-home');
    const ctx = createPairMission('20261128-b2-nan-since', workspace, crewHome);

    const res = await runCli(['msg', 'read', '--since', 'not-a-number'], {
      env: { CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'planner' },
    });

    expect(res.code).toBe(2);
    expect(res.err.join('\n')).toContain('--since');
  });

  it('NaN qid for answer exits 2 as a usage error', async () => {
    const workspace = makeWorkspace('nan-answer-workspace');
    const crewHome = path.join(TEST_ROOT, 'nan-answer-home');
    const ctx = createPairMission('20261128-b2-nan-answer', workspace, crewHome);

    const res = await runCli(['answer', 'not-a-number', 'yes'], {
      env: { CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' },
    });

    expect(res.code).toBe(2);
    expect(res.err.join('\n')).toContain('qid');
  });

  it('unknown explicit mission id exits 2 as a reference error', async () => {
    const workspace = makeWorkspace('unknown-mission-workspace');
    const crewHome = path.join(TEST_ROOT, 'unknown-mission-home');
    createPairMission('20261128-b2-known-mission', workspace, crewHome);

    const res = await runCli(['msg', 'read', '--mission', '20261128-no-such-mission'], {
      env: { CREW_HOME: crewHome, CREW_HANDLE: 'planner' },
    });

    expect(res.code).toBe(2);
    expect(res.err.join('\n')).toContain('Mission not found');
  });

  for (const op of ['stop', 'attach']) {
    it(`mission ${op} rejects an empty explicit id without calling Rex`, async () => {
      const workspace = makeWorkspace(`empty-id-${op}-workspace`);
      const crewHome = path.join(workspace, '.crew');
      const ctx = createPairMission('empty-id-latest', workspace, crewHome);
      const fakeRex = new FakeRexAdapter();
      await fakeRex.newSession(`crew-${ctx.id}`, { window: 'console', command: ['bash'] });
      fakeRex.calls.length = 0;

      const res = await runCli([op, ''], { rex: fakeRex, env: { CREW_HOME: crewHome } });

      expect(res.code).toBe(2);
      expect(res.err.join('\n')).toContain('mission id must not be empty');
      expect(fakeRex.calls).toEqual([]);
    });
  }

  it('mission ls prints local JSON but exits 3 and warns when Rex is unreachable', async () => {
    const workspace = makeWorkspace('rex-ls-workspace');
    const crewHome = path.join(TEST_ROOT, 'rex-ls-home');
    const ctx = createPairMission('20261128-b2-rex-ls', workspace, crewHome);

    const res = await runCli(['ls', '--json'], {
      rex: new UnreachableRexAdapter(),
      env: { CREW_HOME: crewHome },
    });

    expect(res.code).toBe(3);
    expect(res.err.join('\n')).toMatch(/Rex server unreachable/i);
    const parsed = JSON.parse(res.out.join('\n'));
    expect(Array.isArray(parsed)).toBe(true);
    const row = parsed.find((m: any) => m.id === ctx.id);
    expect(row).toBeDefined();
    expect(Object.keys(row).sort()).toEqual([
      'createdAt',
      'crew',
      'cwd',
      'id',
      'rexSessionId',
      'status',
      'title',
    ]);
    expect(row.status).toBe('unknown');
  });

  it('mission show prints local JSON but exits 3 and warns when Rex is unreachable', async () => {
    const workspace = makeWorkspace('rex-show-workspace');
    const crewHome = path.join(TEST_ROOT, 'rex-show-home');
    const ctx = createPairMission('20261128-b2-rex-show', workspace, crewHome);

    const res = await runCli(['show', ctx.id, '--json'], {
      rex: new UnreachableRexAdapter(),
      env: { CREW_HOME: crewHome },
    });

    expect(res.code).toBe(3);
    expect(res.err.join('\n')).toMatch(/Rex server unreachable/i);
    const parsed = JSON.parse(res.out.join('\n'));
    expect(parsed.id).toBe(ctx.id);
    expect(parsed.status).toBe('unknown');
    expect(Object.prototype.hasOwnProperty.call(parsed, 'rexError')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed, 'error')).toBe(false);
  });

  it('quick-start does not reuse an active mission whose cwd does not match the current workspace', async () => {
    const workspaceA = makeWorkspace('quick-start-workspace-a');
    const workspaceB = makeWorkspace('quick-start-workspace-b');
    const crewHome = path.join(TEST_ROOT, 'quick-start-shared-home');
    const fakeRex = new FakeRexAdapter();
    const first = await startMission(
      {
        title: 'Workspace A mission',
        crewName: 'pair',
        goal: 'Workspace A goal',
        cwd: workspaceA,
        crewHome,
      },
      fakeRex
    );
    expect((await fakeRex.listSessions()).length).toBe(1);

    const res = await runCli(['--cwd', workspaceB, '--json'], {
      rex: fakeRex,
      env: { CREW_HOME: crewHome },
    });

    expect(res.code).toBe(0);
    const payload = JSON.parse(res.out.join('\n'));
    expect(payload.reused).toBe(false);
    expect(payload.id).not.toBe(first.context.id);
    expect(path.resolve(payload.cwd)).toBe(path.resolve(workspaceB));
    expect((await fakeRex.listSessions()).length).toBe(2);
  });

  it('quick-start normalizes cwd spelling before matching an active mission', async () => {
    const workspace = makeWorkspace('quick-start-normalized-workspace');
    fs.mkdirSync(path.join(workspace, 'nested'), { recursive: true });
    const crewHome = path.join(TEST_ROOT, 'quick-start-normalized-home');
    const fakeRex = new FakeRexAdapter();
    const first = await startMission(
      {
        title: 'Normalized cwd mission',
        crewName: 'pair',
        goal: 'Normalized cwd goal',
        cwd: workspace,
        crewHome,
      },
      fakeRex
    );
    const unnormalized = path.join(workspace, 'nested', '..');

    const res = await runCli(['--cwd', unnormalized, '--json'], {
      rex: fakeRex,
      env: { CREW_HOME: crewHome },
    });

    expect(res.code).toBe(0);
    const payload = JSON.parse(res.out.join('\n'));
    expect(payload.reused).toBe(true);
    expect(payload.id).toBe(first.context.id);
    expect((await fakeRex.listSessions()).length).toBe(1);
  });

  it('findMission returns the cwd recorded in mission.json rather than the caller cwd', () => {
    const missionWorkspace = makeWorkspace('find-mission-cwd-workspace');
    const callerWorkspace = makeWorkspace('find-mission-caller-workspace');
    const crewHome = path.join(TEST_ROOT, 'find-mission-cwd-home');
    const ctx = createPairMission('20261128-b2-find-cwd', missionWorkspace, crewHome);

    const found = findMission({ missionId: ctx.id, crewHome, cwd: callerWorkspace });

    expect(found.cwd).toBe(missionWorkspace);
  });

  it('addRoleToMission uses mission cwd for config lookup and for the member block cwd', async () => {
    const missionWorkspace = makeWorkspace('add-role-mission-workspace');
    const callerWorkspace = makeWorkspace('add-role-caller-workspace');
    const crewHome = path.join(TEST_ROOT, 'add-role-cwd-home');
    const configDir = path.join(missionWorkspace, '.crew', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'runtimes.toml'), '[pi]\ncommand = "bash"\n');
    const callerConfigDir = path.join(callerWorkspace, '.crew', 'config');
    fs.mkdirSync(callerConfigDir, { recursive: true });
    fs.writeFileSync(path.join(callerConfigDir, 'runtimes.toml'), '[pi]\ncommand = "sh"\n');

    const ctx = createPairMission('20261128-b2-add-cwd', missionWorkspace, crewHome);
    const fakeRex = new FakeRexAdapter();
    await fakeRex.newSession(`crew-${ctx.id}`, {
      window: 'console',
      command: ['bash'],
    });

    await addRoleToMission(
      {
        missionId: ctx.id,
        role: 'planner',
        handle: 'cwd_check_planner',
        callerHandle: 'human',
        crewHome,
        cwd: callerWorkspace,
        bootstrapInput: {
          compiled: true,
          execPath: '/opt/crew-dist/crew',
          pathEnv: '/usr/bin:/bin',
        },
      },
      fakeRex
    );

    const memberCall = fakeRex.calls.find(
      (call) => call.method === 'runBlock' && call.args.label === 'cwd_check_planner'
    );
    expect(memberCall).toBeDefined();
    expect(memberCall?.args.cwd).toBe(missionWorkspace);
    expect(memberCall?.args.command[0]).toBe('bash');
  });

  it('mission start with a nonexistent --goal-file exits 2 as a usage/reference error', async () => {
    const missingGoal = path.join(TEST_ROOT, 'missing-goal.md');
    const res = await runCli([
      'start',
      '--crew',
      'pair',
      '--title',
      'Missing goal file',
      '--goal-file',
      missingGoal,
    ], {
      rex: new FakeRexAdapter(),
      env: {},
    });

    expect(res.code).toBe(2);
    expect(res.err.join('\n')).toMatch(/goal-file|not found|No such file/i);
  });
});
