import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  startMission,
  listMissions,
  showMission,
  stopMission,
  attachMission,
  addRoleToMission,
  removeRoleFromMission,
} from '../src/core/mission.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { readEvents } from '../src/core/events.js';

describe('Mission Lifecycle (§10, §12 M2)', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', 'lifecycle-' + Date.now());
  const crewHome = path.join(testRoot, '.crew');
  let fakeRex: FakeRexAdapter;

  beforeEach(() => {
    fs.mkdirSync(crewHome, { recursive: true });
    fakeRex = new FakeRexAdapter();
  });

  afterEach(() => {
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {}
  });

  test('startMission creates layout, initializes session & blocks, records roster & events', async () => {
    const res = await startMission(
      {
        title: 'Fix auth bug',
        crewName: 'pair',
        goal: 'Fix the authentication token expiration bug',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    expect(res.sessionLabel).toMatch(/^crew-/);
    expect(res.sessionId.startsWith('session:')).toBe(true);

    // 1. Session created with console window
    const newSessionCall = fakeRex.calls.find((c) => c.method === 'newSession');
    expect(newSessionCall).toBeDefined();
    expect(newSessionCall?.args.window).toBe('console');
    expect(newSessionCall?.args.command).toEqual(['crew', 'tui', res.context.id]);

    // 2. crewd block created
    const crewdCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'crewd'
    );
    expect(crewdCall).toBeDefined();
    expect(crewdCall?.args.focus).toBe(false);
    expect(crewdCall?.args.command).toEqual(['crew', 'daemon', res.context.id]);

    // 3. Member blocks created for pair (planner and executor)
    const plannerCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'planner'
    );
    const executorCall = fakeRex.calls.find(
      (c) => c.method === 'runBlock' && c.args.label === 'executor'
    );
    expect(plannerCall).toBeDefined();
    expect(executorCall).toBeDefined();
    expect(plannerCall?.args.env.CREW_HANDLE).toBe('planner');
    expect(plannerCall?.args.env.CREW_MISSION).toBe(res.context.id);
    expect(executorCall?.args.env.CREW_HANDLE).toBe('executor');
    expect(executorCall?.args.env.CREW_MISSION).toBe(res.context.id);
    expect(fakeRex.calls.filter((c) => c.method === 'runBlock').map((c) => c.args.session))
      .toEqual([res.sessionId, res.sessionId, res.sessionId]);

    // 4. roster.json contains block_ids
    const roster = JSON.parse(fs.readFileSync(res.context.rosterPath, 'utf-8'));
    expect(roster.members.length).toBe(2);
    expect(roster.members[0].block_id).toBeDefined();
    expect(roster.members[0].block_id.length).toBeGreaterThan(0);
    expect(roster.members[1].block_id).toBeDefined();
    expect(roster.members[1].block_id.length).toBeGreaterThan(0);

    // 5. mission.json contains rex_session_id
    const missionJson = JSON.parse(fs.readFileSync(res.context.missionJsonPath, 'utf-8'));
    expect(missionJson.rex_session_id).toBe(res.sessionId);

    // 6. events.ndjson contains mission_started and member_joined with block_id
    const events = readEvents(res.context.eventsPath);
    expect(events.some((e) => e.type === 'mission_started')).toBe(true);
    const joinedEvents = events.filter((e) => e.type === 'member_joined');
    expect(joinedEvents.length).toBe(2);
    expect((joinedEvents[0] as any).block_id).toBeDefined();
    expect((joinedEvents[0] as any).block_id.length).toBeGreaterThan(0);
  });

  test('listMissions lists all missions with active/ended status based on session', async () => {
    // Start mission 1
    const m1 = await startMission(
      {
        title: 'Mission 1',
        crewName: 'pair',
        goal: 'Goal 1',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    // Start mission 2
    const m2 = await startMission(
      {
        title: 'Mission 2',
        crewName: 'pair',
        goal: 'Goal 2',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    // Kill session for m1 in fakeRex (simulate ended)
    await fakeRex.killSession(m1.sessionLabel);

    const list = await listMissions({ crewHome, cwd: testRoot, rex: fakeRex });
    expect(list.length).toBe(2);

    const item1 = list.find((m) => m.id === m1.context.id);
    const item2 = list.find((m) => m.id === m2.context.id);

    expect(item1?.status).toBe('ended');
    expect(item2?.status).toBe('active');
  });

  test('showMission returns complete detail and roster', async () => {
    const res = await startMission(
      {
        title: 'Show Test',
        crewName: 'pair',
        goal: 'Test Show',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    const detail = await showMission(res.context.id, { crewHome, cwd: testRoot, rex: fakeRex });
    expect(detail.id).toBe(res.context.id);
    expect(detail.title).toBe('Show Test');
    expect(detail.status).toBe('active');
    expect(detail.roster.length).toBe(2);
  });

  test('stopMission kills rex session but preserves mission directory and events', async () => {
    const res = await startMission(
      {
        title: 'Stop Test',
        crewName: 'pair',
        goal: 'Test Stop',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    // Stop mission
    await stopMission(res.context.id, fakeRex, { crewHome, cwd: testRoot });

    // Session is killed
    const sessions = await fakeRex.listSessions();
    expect(sessions.some((s) => s.label === res.sessionLabel)).toBe(false);

    // Directory, mission.json and events.ndjson are preserved
    expect(fs.existsSync(res.context.missionDir)).toBe(true);
    expect(fs.existsSync(res.context.missionJsonPath)).toBe(true);
    expect(fs.existsSync(res.context.eventsPath)).toBe(true);
  });

  test('attachMission focuses console block', async () => {
    const res = await startMission(
      {
        title: 'Attach Test',
        crewName: 'pair',
        goal: 'Test Attach',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    await attachMission(res.context.id, fakeRex, { crewHome, cwd: testRoot });

    const focusCalls = fakeRex.calls.filter((c) => c.method === 'focus');
    expect(focusCalls.length).toBeGreaterThan(0);
  });

  test('stored session ID isolates mission operations from a reused label in another workspace', async () => {
    const workspaceA = { cwd: testRoot, crewHome };
    const cwdB = path.join(testRoot, 'workspace-b');
    fs.mkdirSync(cwdB);
    const workspaceB = { cwd: cwdB, crewHome: path.join(cwdB, '.crew') };
    const mission = { id: 'reused-mission', title: 'Reused mission', crewName: 'pair', goal: 'Test session identity' };
    const a = await startMission({ ...mission, ...workspaceA }, fakeRex);
    await stopMission(mission.id, fakeRex, workspaceA);
    const b = await startMission({ ...mission, ...workspaceB }, fakeRex);
    expect(b.sessionLabel).toBe(a.sessionLabel);
    expect(b.sessionId).not.toBe(a.sessionId);

    expect((await listMissions({ ...workspaceA, rex: fakeRex }))[0]?.status).toBe('ended');
    expect((await showMission(mission.id, { ...workspaceA, rex: fakeRex })).status).toBe('ended');
    expect((await listMissions({ ...workspaceB, rex: fakeRex }))[0]?.status).toBe('active');
    expect((await showMission(mission.id, { ...workspaceB, rex: fakeRex })).status).toBe('active');

    const add = { missionId: mission.id, role: 'planner', handle: 'extra_planner', callerHandle: 'human' };
    const remove = { missionId: mission.id, handle: 'planner', callerHandle: 'human' };
    const bBlocks = await fakeRex.listBlocks(b.sessionId);
    const firstOldCall = fakeRex.calls.length;
    await attachMission(mission.id, fakeRex, workspaceA);
    await expect(addRoleToMission({ ...add, ...workspaceA }, fakeRex)).rejects.toThrow('Session not found');
    await removeRoleFromMission({ ...remove, ...workspaceA }, fakeRex);
    await stopMission(mission.id, fakeRex, workspaceA);
    expect(fakeRex.calls.slice(firstOldCall).map((c) => [c.method, c.args.session])).toEqual([
      ['listBlocks', a.sessionId], ['focus', a.sessionId], ['runBlock', a.sessionId],
      ['killBlock', a.sessionId], ['killSession', a.sessionId],
    ]);
    expect(readEvents(a.context.eventsPath).some((e) => e.type === 'member_left' && e.handle === 'planner')).toBe(true);
    expect(await fakeRex.listBlocks(b.sessionId)).toEqual(bBlocks);

    await attachMission(mission.id, fakeRex, workspaceB);
    expect(fakeRex.calls.findLast((c) => c.method === 'focus')?.args).toEqual({
      session: b.sessionId, target: bBlocks.find((block) => block.label === 'console')?.blockId,
    });
    const joined = await addRoleToMission({ ...add, ...workspaceB }, fakeRex);
    expect((await fakeRex.listBlocks(b.sessionId)).some((block) => block.blockId === joined.member.block_id)).toBe(true);
    const left = await removeRoleFromMission({ ...remove, ...workspaceB }, fakeRex);
    expect((await fakeRex.listBlocks(b.sessionId)).some((block) => block.blockId === left.block_id)).toBe(false);
    await stopMission(mission.id, fakeRex, workspaceB);
    expect(await fakeRex.listSessions()).toEqual([]);
  });

  test('startMission uses cwd config and stores runtime delivery capabilities in initial roster', async () => {
    const configDir = path.join(testRoot, '.crew', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'runtimes.toml'),
      '[pi]\ncommand = "bash"\ncomposer_rows = 7\n'
    );

    const res = await startMission(
      {
        title: 'Capability Roster',
        crewName: 'pair',
        goal: 'Test capability snapshot',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    const roster = JSON.parse(fs.readFileSync(res.context.rosterPath, 'utf-8'));
    const planner = roster.members.find((m: any) => m.handle === 'planner');
    expect(planner.composer_rows).toBe(7);
  });


  test('startMission cleans up the Rex session if a later block fails to start', async () => {
    const originalNewSession = fakeRex.newSession.bind(fakeRex);
    let createdSessionId: string | undefined;
    fakeRex.newSession = async (label, options) => {
      const session = await originalNewSession(label, options);
      createdSessionId = session.sessionId;
      return session;
    };
    const originalRunBlock = fakeRex.runBlock.bind(fakeRex);
    fakeRex.runBlock = async (session: string, options: any) => {
      if (options.label === 'executor') {
        throw new Error('simulated executor start failure');
      }
      return originalRunBlock(session, options);
    };

    await expect(
      startMission(
        {
          title: 'Rollback Mission',
          crewName: 'pair',
          goal: 'Test rollback',
          cwd: testRoot,
          crewHome,
        },
        fakeRex
      )
    ).rejects.toThrow('simulated executor start failure');

    expect((await fakeRex.listSessions()).length).toBe(0);
    expect(fakeRex.calls.find((c) => c.method === 'killSession')?.args.session).toBe(createdSessionId);
  });

});
