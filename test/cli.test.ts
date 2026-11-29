import { describe, it, expect, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { main } from '../src/cli/cli-impl.js';
import { createMissionDir } from '../src/core/mission.js';
import { appendEvent, readEvents } from '../src/core/events.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

const TEST_DIR = path.resolve(process.cwd(), '.tmp-test', 'cli-test');

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

describe('CLI Commands (§6, §10)', () => {
  it('crew templates / template / check', async () => {
    // crew templates
    let logs: string[] = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      const exitLs = await main(['templates']);
      expect(exitLs).toBe(0);
      expect(logs.some((l) => l.includes('pair'))).toBe(true);

      logs = [];
      const exitShow = await main(['template', 'pair']);
      expect(exitShow).toBe(0);
      expect(logs.some((l) => l.includes('planner'))).toBe(true);

      logs = [];
      const exitCheck = await main(['check', 'pair']);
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
    const origWrite = process.stdout.write;
    console.log = (...args) => logs.push(args.join(' '));
    process.stdout.write = (chunk, encodingOrCallback, callback?: (error?: Error | null) => void) => {
      logs.push(...String(chunk).replace(/\n$/, '').split('\n'));
      const cb = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
      queueMicrotask(() => cb?.());
      return true;
    };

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

      // 13. post with --to human should succeed (exit code 0)
      const codePostHuman = await main(['msg', 'post', '--to', 'human', 'hello human']);
      expect(codePostHuman).toBe(0);

      // 14. post with @human prefix should succeed (exit code 0)
      const codePostAtHuman = await main(['msg', 'post', '@human hello from agent']);
      expect(codePostAtHuman).toBe(0);
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
      process.env = origEnv;
    }
  });

  it('crew start / ls / show / stop / attach CLI commands', async () => {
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
      const codeLs = await main(['ls'], fakeRex);
      expect(codeLs).toBe(0);
      expect(logs.some((l) => l.includes(missionId))).toBe(true);

      // 3. mission show
      logs = [];
      const codeShow = await main(['show', missionId, '--json'], fakeRex);
      expect(codeShow).toBe(0);
      const showOut = JSON.parse(logs.join('\n'));
      expect(showOut.id).toBe(missionId);
      expect(showOut.status).toBe('active');

      // 4. mission attach
      const codeAttach = await main(['attach', missionId], fakeRex);
      expect(codeAttach).toBe(0);

      // 5. mission stop
      const codeStop = await main(['stop', missionId], fakeRex);
      expect(codeStop).toBe(0);

      // Verify mission is stopped
      logs = [];
      await main(['show', missionId, '--json'], fakeRex);
      const showOutAfter = JSON.parse(logs.join('\n'));
      expect(showOutAfter.status).toBe('ended');
    } finally {
      console.log = origLog;
      process.env = origEnv;
    }
  });

  describe('Todo 5 & 6 CLI additions (feed, add/remove-role, unread note, answer pending list, show state)', () => {
    async function withCliCapture(
      env: Record<string, string>,
      fn: (cap: { out: string[]; err: string[]; reset: () => void }) => Promise<void>
    ): Promise<void> {
      const origEnv = { ...process.env };
      const origLog = console.log;
      const origError = console.error;
      const origWrite = process.stdout.write;
      const cap = {
        out: [] as string[],
        err: [] as string[],
        reset() {
          this.out.length = 0;
          this.err.length = 0;
        },
      };
      Object.assign(process.env, env);
      console.log = (...args) => cap.out.push(args.join(' '));
      console.error = (...args) => cap.err.push(args.join(' '));
      process.stdout.write = (chunk, encodingOrCallback, callback?: (error?: Error | null) => void) => {
        cap.out.push(...String(chunk).replace(/\n$/, '').split('\n'));
        const cb = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
        queueMicrotask(() => cb?.());
        return true;
      };
      try {
        await fn(cap);
      } finally {
        process.stdout.write = origWrite;
        console.log = origLog;
        console.error = origError;
        process.env = origEnv;
      }
    }

    it('msg post validates recipients with an empty active roster', async () => {
      const crewHome = path.join(TEST_DIR, '.crew');
      const ctx = createMissionDir({
        id: '20261113-all-left',
        title: 'All Members Left',
        crewName: 'pair',
        goal: 'Validate message addressing after all members leave',
        crewHome,
        cwd: TEST_DIR,
      });

      // D18: member_left is authoritative even without the roster cache update.
      for (const event of readEvents(ctx.eventsPath)) {
        if (event.type === 'member_joined') {
          appendEvent(ctx.eventsPath, {
            type: 'member_left',
            handle: event.handle,
            block_id: event.block_id,
            reason: 'removed',
          });
        }
      }
      const eventLog = fs.readFileSync(ctx.eventsPath, 'utf8');

      await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' }, async (cap) => {
        for (const handle of ['stranger', 'executor']) {
          for (const args of [['--to', handle, 'Reject this'], [`@${handle} Reject this`]]) {
            cap.reset();
            expect(await main(['msg', 'post', ...args])).toBe(2);
            expect(cap.err.join('\n')).toContain(`Unknown handle: "${handle}"`);
            expect(fs.readFileSync(ctx.eventsPath, 'utf8')).toBe(eventLog);
          }
        }

        expect(await main(['msg', 'post', '--to', 'human', 'Explicit human'])).toBe(0);
        expect(await main(['msg', 'post', '@human Mention human'])).toBe(0);
        expect(await main(['msg', 'post', 'Broadcast'])).toBe(0);
        const messages = readEvents(ctx.eventsPath).filter((event) => event.type === 'message');
        expect(messages.map(({ to, body }) => ({ to, body }))).toEqual([
          { to: ['human'], body: 'Explicit human' },
          { to: ['human'], body: 'Mention human' },
          { to: [], body: 'Broadcast' },
        ]);
      });
    });

    it('msg read --since outputs unread reminder to stderr when unread messages remain', async () => {
      const crewHome = path.join(TEST_DIR, '.crew-read-note');
      const ctx = createMissionDir({
        id: '20261113-read-note',
        title: 'Read Note Test',
        crewName: 'pair',
        goal: 'Test unread reminder in msg read',
        crewHome,
        cwd: TEST_DIR,
      });

      await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id }, async (cap) => {
        // Human sends 2 messages to planner
        process.env.CREW_HANDLE = 'human';
        await main(['msg', 'post', '--to', 'planner', 'Msg 1']);
        await main(['msg', 'post', '--to', 'planner', 'Msg 2']);

        // Planner reads with --since 1
        process.env.CREW_HANDLE = 'planner';
        cap.reset();
        const code = await main(['msg', 'read', '--since', '1']);
        expect(code).toBe(0);
        expect(cap.out.some((l) => l.includes('Msg 1'))).toBe(true);
        expect(cap.err.some((l) => l.includes('2 unread message(s) remain'))).toBe(true);

        // Planner acknowledges via normal msg read
        cap.reset();
        await main(['msg', 'read']);
        // Planner reads again with --since
        cap.reset();
        await main(['msg', 'read', '--since', '1']);
        expect(cap.err.some((l) => l.includes('unread message(s) remain'))).toBe(false);
      });
    });

    it.each([
      { input: '1 天后删除', choice: '1 天后删除' },
      { input: '1oops', choice: null },
      { input: '1', choice: '保留' },
    ])('answer resolves choice $input without accepting a numeric prefix as an index', async ({ input, choice }) => {
      const crewHome = path.join(TEST_DIR, '.crew-answer-choice');
      const ctx = createMissionDir({
        id: '20261113-answer-choice',
        title: 'Answer Choice Test',
        crewName: 'pair',
        goal: 'Test text and index selection in answer command',
        crewHome,
        cwd: TEST_DIR,
      });
      const { seq: qid } = appendEvent(ctx.eventsPath, {
        type: 'question',
        from: 'planner',
        body: '何时删除？',
        choices: ['保留', '1 天后删除'],
      });
      const eventsBefore = fs.readFileSync(ctx.eventsPath, 'utf8');

      await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id, CREW_HANDLE: 'human' }, async () => {
        expect(await main(['answer', String(qid), input])).toBe(choice === null ? 2 : 0);
        if (choice === null) {
          expect(fs.readFileSync(ctx.eventsPath, 'utf8')).toBe(eventsBefore);
        } else {
          const answers = readEvents(ctx.eventsPath).filter((event) => event.type === 'answer');
          expect(answers).toMatchObject([{ qid, choice }]);
        }
      });
    });

    it('answer lists pending questions when qid not found or already answered', async () => {
      const crewHome = path.join(TEST_DIR, '.crew-answer-list');
      const ctx = createMissionDir({
        id: '20261113-answer-list',
        title: 'Answer List Test',
        crewName: 'pair',
        goal: 'Test pending questions output in answer command',
        crewHome,
        cwd: TEST_DIR,
      });

      await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id }, async (cap) => {
        // Planner asks a question
        process.env.CREW_HANDLE = 'planner';
        await main(['ask', 'Deploy now?', '--choice', 'Yes', '--choice', 'No']);

        // Human tries answering non-existent question #999 -> exitCode 1
        process.env.CREW_HANDLE = 'human';
        cap.reset();
        const codeNotFound = await main(['answer', '999', 'Yes']);
        expect(codeNotFound).toBe(1);
        expect(cap.err.some((l) => l.includes('Question #999 not found'))).toBe(true);
        expect(cap.err.some((l) => l.includes('Deploy now?'))).toBe(true);

        // Human answers question #4 successfully
        const codeOk = await main(['answer', '4', 'Yes']);
        expect(codeOk).toBe(0);

        // Human attempts answering question #4 again -> exitCode 1
        cap.reset();
        const codeDupe = await main(['answer', '4', 'Yes']);
        expect(codeDupe).toBe(1);
        expect(cap.err.some((l) => l.includes('is already answered'))).toBe(true);
      });
    });

    it('mission show prints State: and member status', async () => {
      const crewHome = path.join(TEST_DIR, '.crew-show-state');
      const fakeRex = new FakeRexAdapter();
      const ctx = createMissionDir({
        id: '20261113-show-state',
        title: 'Show State Test',
        crewName: 'pair',
        goal: 'Test State: line in mission show',
        crewHome,
        cwd: TEST_DIR,
      });

      appendEvent(ctx.eventsPath, {
        type: 'member_status',
        handle: 'planner',
        state: 'working',
        msg: 'synthesizing',
        source: 'poll',
      });
      appendEvent(ctx.eventsPath, {
        type: 'mission_state',
        state: 'working',
      });

      await withCliCapture({ CREW_HOME: crewHome }, async (cap) => {
        const code = await main(['show', ctx.id], fakeRex);
        expect(code).toBe(0);
        expect(cap.out.some((l) => l.includes('State:   working'))).toBe(true);
        expect(cap.out.some((l) => l.includes('@planner') && l.includes('[working (synthesizing)]'))).toBe(true);
      });
    });

    it('mission feed prints formatted events and supports --json and filters', async () => {
      const crewHome = path.join(TEST_DIR, '.crew-feed-cli');
      const fakeRex = new FakeRexAdapter();
      const ctx = createMissionDir({
        id: '20261113-feed-cli',
        title: 'Feed CLI Test',
        crewName: 'pair',
        goal: 'Test mission feed CLI',
        crewHome,
        cwd: TEST_DIR,
      });

      appendEvent(ctx.eventsPath, {
        type: 'message',
        from: 'planner',
        to: ['executor'],
        body: 'Planner message',
      });

      await withCliCapture({ CREW_HOME: crewHome }, async (cap) => {
        // 1. Text format
        cap.reset();
        const codeText = await main(['feed', ctx.id, '--from', 'planner'], fakeRex);
        expect(codeText).toBe(0);
        expect(cap.out.some((l) => l.includes('Planner message'))).toBe(true);

        // 2. JSON format
        cap.reset();
        const codeJson = await main(['feed', ctx.id, '--json'], fakeRex);
        expect(codeJson).toBe(0);
        const parsedLines = cap.out.map((l) => JSON.parse(l));
        expect(parsedLines.length).toBeGreaterThanOrEqual(4);

        // 3. Invalid --since argument returns 2
        const codeBadSince = await main(['feed', ctx.id, '--since', 'abc'], fakeRex);
        expect(codeBadSince).toBe(2);
      });
    });

    it('add-role and remove-role with permission and roster updates', async () => {
      const crewHome = path.join(TEST_DIR, '.crew-add-remove');
      const fakeRex = new FakeRexAdapter();
      await fakeRex.newSession('crew-20261113-roles-cli', {
        window: 'console',
        command: ['bash'],
      });

      const ctx = createMissionDir({
        id: '20261113-roles-cli',
        title: 'Add Remove CLI Test',
        crewName: 'pair',
        goal: 'Test CLI add/remove role',
        crewHome,
        cwd: TEST_DIR,
      });

      await withCliCapture({ CREW_HOME: crewHome, CREW_MISSION: ctx.id }, async (cap) => {
        // 1. Permission check: planner cannot add-role (exitCode 1)
        process.env.CREW_HANDLE = 'planner';
        const codeDenied = await main(
          ['add-role', 'planner', '--handle', 'second_planner', '--mission', ctx.id],
          fakeRex
        );
        expect(codeDenied).toBe(1);

        // 2. Human adds role successfully
        process.env.CREW_HANDLE = 'human';
        const codeAdd = await main(
          ['add-role', 'planner', '--handle', 'second_planner', '--mission', ctx.id, '--task', 'Review PR'],
          fakeRex
        );
        expect(codeAdd).toBe(0);

        // 3. Post message to second_planner succeeds
        const codePost = await main(['msg', 'post', '--to', 'second_planner', 'Welcome second planner']);
        expect(codePost).toBe(0);

        // 4. Human removes role
        const codeRemove = await main(['remove-role', 'second_planner', '--mission', ctx.id], fakeRex);
        expect(codeRemove).toBe(0);

        // 5. Roster outputs [left]
        cap.reset();
        await main(['roster', '--mission', ctx.id]);
        expect(cap.out.some((l) => l.includes('@second_planner') && l.includes('[left]'))).toBe(true);

        // 6. Post to second_planner is now rejected (stranger / left) -> exitCode 2
        const codePostLeft = await main(['msg', 'post', '--to', 'second_planner', 'Message to departed']);
        expect(codePostLeft).toBe(2);
      });
    });
  });
});

