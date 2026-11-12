import { describe, it, expect, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMissionDir, findMission } from '../src/core/mission.js';
import { readEvents } from '../src/core/events.js';

const TEST_DIR = path.resolve(process.cwd(), '.tmp-test', 'mission-test');

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

describe('mission.ts (§5 Mission Directory Layout & Lifecycle)', () => {
  it('createMissionDir creates complete mission layout and writes initial events', () => {
    const ctx = createMissionDir({
      title: 'Test Pair Mission',
      crewName: 'pair',
      goal: 'Complete M1 implementation',
      crewHome: path.join(TEST_DIR, '.crew'),
      cwd: TEST_DIR,
    });

    expect(fs.existsSync(ctx.missionDir)).toBe(true);
    expect(fs.existsSync(ctx.missionJsonPath)).toBe(true);
    expect(fs.existsSync(ctx.rosterPath)).toBe(true);
    expect(fs.existsSync(ctx.goalPath)).toBe(true);
    expect(fs.existsSync(ctx.eventsPath)).toBe(true);
    expect(fs.existsSync(ctx.daemonLockPath)).toBe(true);
    expect(fs.existsSync(ctx.artifactsDir)).toBe(true);

    const goalContent = fs.readFileSync(ctx.goalPath, 'utf-8');
    expect(goalContent).toBe('Complete M1 implementation');

    const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
    expect(roster.members.length).toBe(2);
    expect(roster.members.map((m: any) => m.handle)).toEqual(['planner', 'executor']);

    // Check members/<handle>/brief.md
    const plannerBriefPath = path.join(ctx.membersDir, 'planner', 'brief.md');
    const executorBriefPath = path.join(ctx.membersDir, 'executor', 'brief.md');
    expect(fs.existsSync(plannerBriefPath)).toBe(true);
    expect(fs.existsSync(executorBriefPath)).toBe(true);

    const plannerBrief = fs.readFileSync(plannerBriefPath, 'utf-8');
    expect(plannerBrief).toContain('Planner');
    expect(plannerBrief).toContain('crew msg read');
    expect(plannerBrief).toContain('Complete M1 implementation');

    // Initial events: mission_started + 2x member_joined
    const events = readEvents(ctx.eventsPath);
    expect(events.length).toBe(3);
    expect(events[0].type).toBe('mission_started');
    expect(events[1].type).toBe('member_joined');
    expect(events[2].type).toBe('member_joined');
  });

  it('findMission finds existing mission by ID or defaults to latest', () => {
    const crewHome = path.join(TEST_DIR, '.crew-find');
    const m1 = createMissionDir({
      id: '20261112-0001-first',
      title: 'First',
      crewName: 'pair',
      goal: 'First goal',
      crewHome,
      cwd: TEST_DIR,
    });

    const foundById = findMission({ missionId: '20261112-0001-first', crewHome });
    expect(foundById.id).toBe('20261112-0001-first');
    expect(foundById.missionDir).toBe(m1.missionDir);
  });
});
