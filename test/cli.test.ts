import { describe, it, expect, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../src/cli/cli-impl.js';
import { createMissionDir } from '../src/core/mission.js';
import { readEvents } from '../src/core/events.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

const TEST_DIR = path.resolve(process.cwd(), '.tmp-test', 'cli-test');

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

describe('CLI Commands (§6, §10)', () => {
  it('crew crew ls / show / check', async () => {
    // crew crew ls
    let logs: string[] = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      const exitLs = await main(['crew', 'ls']);
      expect(exitLs).toBe(0);
      expect(logs.some((l) => l.includes('pair'))).toBe(true);

      logs = [];
      const exitShow = await main(['crew', 'show', 'pair']);
      expect(exitShow).toBe(0);
      expect(logs.some((l) => l.includes('planner'))).toBe(true);

      logs = [];
      const exitCheck = await main(['crew', 'check', 'pair']);
      expect(exitCheck).toBe(0);
      expect(logs.some((l) => l.includes('OK'))).toBe(true);
    } finally {
      console.log = origLog;
    }
  });

  it('crew role ls / show', async () => {
    let logs: string[] = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      const exitLs = await main(['role', 'ls']);
      expect(exitLs).toBe(0);
      expect(logs.some((l) => l.includes('planner'))).toBe(true);
      expect(logs.some((l) => l.includes('executor'))).toBe(true);

      logs = [];
      const exitShow = await main(['role', 'show', 'planner']);
      expect(exitShow).toBe(0);
      expect(logs.some((l) => l.includes('pi'))).toBe(true);
    } finally {
      console.log = origLog;
    }
  });

  it('mission commands: post, read, ask, answer, brief, roster', async () => {
    const crewHome = path.join(TEST_DIR, '.crew');
    const ctx = createMissionDir({
      id: '20261112-cli-test',
      title: 'CLI Test Mission',
      crewName: 'pair',
      goal: 'Test all CLI subcommands',
      crewHome,
      cwd: TEST_DIR,
    });

    const origEnv = { ...process.env };
    process.env.CREW_HOME = crewHome;
    process.env.CREW_MISSION = ctx.id;

    let logs: string[] = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));

    try {
      // 1. roster
      logs = [];
      const codeRoster = await main(['roster']);
      expect(codeRoster).toBe(0);
      expect(logs.some((l) => l.includes('planner')) && logs.some((l) => l.includes('executor'))).toBe(true);

      // 2. brief as planner
      process.env.CREW_HANDLE = 'planner';
      logs = [];
      const codeBrief = await main(['brief']);
      expect(codeBrief).toBe(0);
      expect(logs.some((l) => l.includes('Planner'))).toBe(true);

      // 3. post from human to planner
      process.env.CREW_HANDLE = 'human';
      const codePost1 = await main(['msg', 'post', '--to', 'planner', 'Task for planner']);
      expect(codePost1).toBe(0);

      // 4. read as planner
      process.env.CREW_HANDLE = 'planner';
      logs = [];
      const codeRead1 = await main(['msg', 'read']);
      expect(codeRead1).toBe(0);
      expect(logs.some((l) => l.includes('Task for planner'))).toBe(true);

      // Events should now contain inbox_read up to the message seq
      let events = readEvents(ctx.eventsPath);
      const readEventsList = events.filter((e) => e.type === 'inbox_read' && e.from === 'planner');
      expect(readEventsList.length).toBe(1);
      const watermark1 = readEventsList[0].up_to;

      // 5. post from planner to executor with --report
      const reportFile = path.join(TEST_DIR, 'report.md');
      fs.writeFileSync(reportFile, 'Report content');
      process.env.CREW_HANDLE = 'planner';
      const codePost2 = await main(['msg', 'post', '--to', 'executor', '--report', reportFile, 'Task for executor']);
      expect(codePost2).toBe(0);

      // 6. post broadcast
      process.env.CREW_HANDLE = 'executor';
      const codePost3 = await main(['msg', 'post', 'All hands notice']);
      expect(codePost3).toBe(0);

      // 7. read as executor using --since (MUST NOT acknowledge)
      process.env.CREW_HANDLE = 'executor';
      logs = [];
      const codeReadSince = await main(['msg', 'read', '--since', '1']);
      expect(codeReadSince).toBe(0);
      events = readEvents(ctx.eventsPath);
      const executorReads = events.filter((e) => e.type === 'inbox_read' && e.from === 'executor');
      expect(executorReads.length).toBe(0); // --since does NOT acknowledge!

      // 8. read as executor with --all (MUST acknowledge)
      logs = [];
      const codeReadAll = await main(['msg', 'read', '--all']);
      expect(codeReadAll).toBe(0);
      expect(logs.some((l) => l.includes('Task for executor'))).toBe(true);
      events = readEvents(ctx.eventsPath);
      const executorReadsAfter = events.filter((e) => e.type === 'inbox_read' && e.from === 'executor');
      expect(executorReadsAfter.length).toBe(1);

      // 9. ask as planner
      process.env.CREW_HANDLE = 'planner';
      const codeAsk = await main(['ask', 'Which architecture?', '--choice', 'ArchA', '--choice', 'ArchB']);
      expect(codeAsk).toBe(0);

      events = readEvents(ctx.eventsPath);
      const questions = events.filter((e) => e.type === 'question');
      expect(questions.length).toBe(1);
      const qid = questions[0].qid;

      // 10. answer as human
      process.env.CREW_HANDLE = 'human';
      const codeAnswer = await main(['answer', String(qid), '1', '--note', 'Selected ArchA']);
      expect(codeAnswer).toBe(0);

      // 11. read answer as planner
      process.env.CREW_HANDLE = 'planner';
      logs = [];
      const codeReadAnswer = await main(['msg', 'read']);
      expect(codeReadAnswer).toBe(0);
      expect(logs.some((l) => l.includes('ArchA'))).toBe(true);

      // 12. post with unknown handle should return exit code 2
      const codePostBad = await main(['msg', 'post', '--to', 'stranger', 'hello stranger']);
      expect(codePostBad).toBe(2);
    } finally {
      console.log = origLog;
      process.env = origEnv;
    }
  });

  it('crew mission start / ls / show / stop / attach CLI commands', async () => {
    const crewHome = path.join(TEST_DIR, '.crew');
    const fakeRex = new FakeRexAdapter();
    const origEnv = { ...process.env };
    process.env.CREW_HOME = crewHome;

    let logs: string[] = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));

    try {
      // 1. mission start
      logs = [];
      const codeStart = await main(
        [
          'mission',
          'start',
          '--crew',
          'pair',
          '--title',
          'CLI Lifecycle',
          '--goal',
          'CLI lifecycle test goal',
          '--cwd',
          TEST_DIR,
          '--json',
        ],
        fakeRex
      );
      expect(codeStart).toBe(0);
      const startOut = JSON.parse(logs.join('\n'));
      expect(startOut.context.id).toBeDefined();
      const missionId = startOut.context.id;

      // 2. mission ls
      logs = [];
      const codeLs = await main(['mission', 'ls'], fakeRex);
      expect(codeLs).toBe(0);
      expect(logs.some((l) => l.includes(missionId))).toBe(true);

      // 3. mission show
      logs = [];
      const codeShow = await main(['mission', 'show', missionId, '--json'], fakeRex);
      expect(codeShow).toBe(0);
      const showOut = JSON.parse(logs.join('\n'));
      expect(showOut.id).toBe(missionId);
      expect(showOut.status).toBe('active');

      // 4. mission attach
      const codeAttach = await main(['mission', 'attach', missionId], fakeRex);
      expect(codeAttach).toBe(0);

      // 5. mission stop
      const codeStop = await main(['mission', 'stop', missionId], fakeRex);
      expect(codeStop).toBe(0);

      // Verify mission is stopped
      logs = [];
      await main(['mission', 'show', missionId, '--json'], fakeRex);
      const showOutAfter = JSON.parse(logs.join('\n'));
      expect(showOutAfter.status).toBe('ended');
    } finally {
      console.log = origLog;
      process.env = origEnv;
    }
  });
});

