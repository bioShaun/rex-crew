import { describe, it, expect, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createMissionDir,
  findMission,
  buildMemberBriefContent,
  filterFeedEvents,
  formatFeedEventLine,
  followMissionFeed,
  addRoleToMission,
  removeRoleFromMission,
  showMission,
} from '../src/core/mission.js';
import { appendEvent, readEvents, type CrewEvent } from '../src/core/events.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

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
    expect(plannerBrief).toContain('直接输出在终端里的文本人和其他成员看不到');
    expect(plannerBrief).toContain('回复人或向队友发消息时必须调用 `crew msg post`');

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

  describe('Todo 3 additions (brief content, feed filtering, dynamic add/remove role, showMission)', () => {
    it('buildMemberBriefContent formats brief with optional task section', () => {
      const brief = buildMemberBriefContent({
        member: {
          handle: 'reviewer',
          role: 'Reviewer',
          runtime: 'pi',
          promptContent: 'You review code carefully.',
        },
        crewName: 'pair',
        conventionsContent: 'Two-person review loop.',
        rosterSummary: '- @reviewer (Reviewer, pi)',
        goal: 'Review recent PR',
        missionDir: '/mission/dir',
        artifactsDir: '/mission/dir/artifacts',
        task: 'Focus on security flaws in auth module',
      });

      expect(brief).toContain('# Role: Reviewer (@reviewer)');
      expect(brief).toContain('You review code carefully.');
      expect(brief).toContain('# Conventions: pair');
      expect(brief).toContain('# Roster');
      expect(brief).toContain('- @reviewer (Reviewer, pi)');
      expect(brief).toContain('# Goal\nReview recent PR');
      expect(brief).toContain('# Task\nFocus on security flaws in auth module');
      expect(brief).toContain('# Protocol');
    });

    it('filterFeedEvents and formatFeedEventLine correctly filter and format events', () => {
      const events: CrewEvent[] = [
        { seq: 1, ts: '2026-11-13T10:00:00Z', type: 'mission_started', title: 'Test' },
        { seq: 2, ts: '2026-11-13T10:01:00Z', type: 'message', from: 'planner', to: ['executor'], body: 'Hello' } as any,
        { seq: 3, ts: '2026-11-13T10:02:00Z', type: 'question', from: 'executor', qid: 1, body: 'Approve?', choices: ['Y', 'N'] } as any,
        { seq: 4, ts: '2026-11-13T10:03:00Z', type: 'answer', from: 'human', qid: 1, choice: 'Y' } as any,
        { seq: 5, ts: '2026-11-13T10:04:00Z', type: 'member_status', handle: 'planner', state: 'working', msg: 'running test' } as any,
        { seq: 6, ts: '2026-11-13T10:05:00Z', type: 'member_left', handle: 'executor', reason: 'removed' } as any,
      ];

      // Test filtering
      expect(filterFeedEvents(events, { types: ['message', 'answer'] }).length).toBe(2);
      expect(filterFeedEvents(events, { from: 'planner' }).length).toBe(2);
      expect(filterFeedEvents(events, { since: 4 }).length).toBe(3);

      // Test formatting
      expect(formatFeedEventLine(events[1])).toBe('@planner → @executor: Hello');
      expect(formatFeedEventLine(events[2])).toContain('❓ @executor (#1): Approve? [Y / N]');
      expect(formatFeedEventLine(events[3])).toBe('✔ human 回答 #1: Y');
      expect(formatFeedEventLine(events[4])).toBe('[status] @planner: working - running test');
      expect(formatFeedEventLine(events[5])).toBe('[left] @executor (removed)');
    });

    it('followMissionFeed streams initial and newly appended events until aborted', async () => {
      const ctx = createMissionDir({
        title: 'Feed Mission',
        crewName: 'pair',
        goal: 'Test Feed',
        crewHome: path.join(TEST_DIR, '.crew-feed'),
        cwd: TEST_DIR,
      });

      const received: CrewEvent[] = [];
      const controller = new AbortController();

      const followPromise = followMissionFeed(ctx.eventsPath, {
        pollIntervalMs: 50,
        signal: controller.signal,
        onEvent: (ev) => received.push(ev),
      });

      // Initially received 3 events (mission_started + 2x member_joined)
      await new Promise((r) => setTimeout(r, 100));
      expect(received.length).toBe(3);

      // Append new event
      appendEvent(ctx.eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['all'],
        body: 'New stream event',
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(received.length).toBe(4);
      expect(received[3].type).toBe('message');

      controller.abort();
      await followPromise;
    });

    it('addRoleToMission and removeRoleFromMission manage dynamic members with consistency', async () => {
      const fakeRex = new FakeRexAdapter();
      await fakeRex.newSession('crew-20261113-test-roles', {
        window: 'console',
        command: ['bash'],
      });
      const crewHome = path.join(TEST_DIR, '.crew-roles');
      const ctx = createMissionDir({
        id: '20261113-test-roles',
        title: 'Roles Mission',
        crewName: 'pair',
        goal: 'Dynamic roles test',
        crewHome,
        cwd: TEST_DIR,
      });

      // 1. Permission check: callerHandle !== 'human' is rejected with exitCode 1
      await expect(
        addRoleToMission(
          {
            missionId: ctx.id,
            role: 'planner',
            handle: 'new_worker',
            callerHandle: 'planner',
            crewHome,
            cwd: TEST_DIR,
          },
          fakeRex
        )
      ).rejects.toMatchObject({ exitCode: 1 });

      // 2. Add role successfully
      const addRes = await addRoleToMission(
        {
          missionId: ctx.id,
          role: 'planner',
          handle: 'second_planner',
          task: 'Assist leading planner',
          callerHandle: 'human',
          crewHome,
          cwd: TEST_DIR,
        },
        fakeRex
      );

      expect(addRes.member.handle).toBe('second_planner');
      expect(addRes.member.block_id).toBeDefined();

      const rosterAfterAdd = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
      expect(rosterAfterAdd.members.some((m: any) => m.handle === 'second_planner')).toBe(true);

      const briefPath = path.join(ctx.membersDir, 'second_planner', 'brief.md');
      expect(fs.existsSync(briefPath)).toBe(true);
      expect(fs.readFileSync(briefPath, 'utf-8')).toContain('# Task\nAssist leading planner');

      // 3. Duplicate handle cannot be reused (even after removal)
      await expect(
        addRoleToMission(
          {
            missionId: ctx.id,
            role: 'planner',
            handle: 'second_planner',
            callerHandle: 'human',
            crewHome,
            cwd: TEST_DIR,
          },
          fakeRex
        )
      ).rejects.toMatchObject({ exitCode: 1 });

      // 4. Remove role permission check
      await expect(
        removeRoleFromMission(
          {
            missionId: ctx.id,
            handle: 'second_planner',
            callerHandle: 'planner',
            crewHome,
            cwd: TEST_DIR,
          },
          fakeRex
        )
      ).rejects.toMatchObject({ exitCode: 1 });

      // 5. Remove role successfully
      const removeRes = await removeRoleFromMission(
        {
          missionId: ctx.id,
          handle: 'second_planner',
          callerHandle: 'human',
          crewHome,
          cwd: TEST_DIR,
        },
        fakeRex
      );

      expect(removeRes.handle).toBe('second_planner');
      expect(fakeRex.calls.some((c) => c.method === 'killBlock' && c.args.blockId === addRes.member.block_id)).toBe(true);

      const rosterAfterRemove = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
      const removedMember = rosterAfterRemove.members.find((m: any) => m.handle === 'second_planner');
      expect(removedMember.left).toBe(true);
      expect(removedMember.left_seq).toBeDefined();

      // 6. Removing already left member is rejected with exitCode 1
      await expect(
        removeRoleFromMission(
          {
            missionId: ctx.id,
            handle: 'second_planner',
            callerHandle: 'human',
            crewHome,
            cwd: TEST_DIR,
          },
          fakeRex
        )
      ).rejects.toMatchObject({ exitCode: 1 });

      // 7. Removing non-existent handle is rejected with exitCode 2
      await expect(
        removeRoleFromMission(
          {
            missionId: ctx.id,
            handle: 'ghost_handle',
            callerHandle: 'human',
            crewHome,
            cwd: TEST_DIR,
          },
          fakeRex
        )
      ).rejects.toMatchObject({ exitCode: 2 });
    });

    it('showMission returns missionState and memberStatuses from events', async () => {
      const crewHome = path.join(TEST_DIR, '.crew-show');
      const ctx = createMissionDir({
        title: 'Show Mission',
        crewName: 'pair',
        goal: 'Show test',
        crewHome,
        cwd: TEST_DIR,
      });

      appendEvent(ctx.eventsPath, {
        type: 'member_status',
        handle: 'planner',
        state: 'working',
        msg: 'doing stuff',
        source: 'poll',
      });
      appendEvent(ctx.eventsPath, {
        type: 'mission_state',
        state: 'needs_you',
      });

      const detail = await showMission(ctx.id, { crewHome, cwd: TEST_DIR });
      expect(detail.missionState).toBe('needs_you');
      expect(detail.memberStatuses['planner']).toEqual(
        expect.objectContaining({
          state: 'working',
          msg: 'doing stuff',
        })
      );
    });
  });

  describe('审计回归: mission 目录保护', () => {
    it('显式 id 已存在时拒绝覆盖原 mission', () => {
      const crewHome = path.join(TEST_DIR, '.crew-conflict');
      const opts = {
        id: 'fixed-mission-id',
        title: 'Original',
        crewName: 'pair',
        goal: 'Original goal',
        crewHome,
        cwd: TEST_DIR,
      };
      createMissionDir(opts);
      expect(() => createMissionDir({ ...opts, goal: 'Overwritten goal' })).toThrow(/already exists/);

      const missionDir = path.join(crewHome, 'missions', 'fixed-mission-id');
      expect(fs.readFileSync(path.join(missionDir, 'goal.md'), 'utf-8')).toBe('Original goal');
    });
  });


  describe('审计回归: git exclude', () => {
    it('在 git 工作区创建 mission 时把 crewHome 写入 .git/info/exclude', () => {
      const repoDir = path.join(TEST_DIR, 'repo-with-crew');
      fs.mkdirSync(repoDir, { recursive: true });
      const init = spawnSync('git', ['init', '-q'], { cwd: repoDir, encoding: 'utf-8' });
      expect(init.status).toBe(0);

      createMissionDir({
        id: 'git-exclude-test',
        title: 'Git Exclude',
        crewName: 'pair',
        goal: 'Test git exclude',
        cwd: repoDir,
      });

      const exclude = fs.readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf-8');
      expect(exclude.split(/\r?\n/)).toContain('.crew/');
    });
  });

});
