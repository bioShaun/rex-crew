import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startMission } from '../src/core/mission.js';
import { loadConfig } from '../src/core/config.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

describe('P0 pair context management recoverability', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', 'context-p0-' + Date.now());
  const crewHome = path.join(testRoot, '.crew');

  beforeEach(() => {
    fs.mkdirSync(crewHome, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  test('member blocks receive CREW_ARTIFACTS and briefs contain mission paths', async () => {
    const fakeRex = new FakeRexAdapter();
    const res = await startMission(
      {
        title: 'Context recovery',
        crewName: 'pair',
        goal: 'Verify context recovery paths',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    for (const handle of ['planner', 'executor']) {
      const call = fakeRex.calls.find(
        (c) => c.method === 'runBlock' && c.args.label === handle
      );
      expect(call?.args.env.CREW_ARTIFACTS).toBe(res.context.artifactsDir);

      const brief = fs.readFileSync(
        path.join(res.context.membersDir, handle, 'brief.md'),
        'utf-8'
      );
      expect(brief).toContain('# Paths');
      expect(brief).toContain(`Mission dir: ${res.context.missionDir}`);
      expect(brief).toContain(`Artifacts: ${res.context.artifactsDir}`);
    }
  });

  test('default pair prompts define context checkpoint and recovery rules', () => {
    const bundle = loadConfig();
    const planner = bundle.roles.get('planner')?.promptContent || '';
    const executor = bundle.roles.get('executor')?.promptContent || '';
    const conventions = bundle.crews.get('pair')?.conventionsContent || '';

    expect(planner).toContain('plan.md 是压缩、清空或换会话后的权威记忆');
    expect(planner).toContain('约 70%');
    expect(planner).toContain('约 85%');
    expect(planner).toContain('context-handoff.md');
    expect(planner).toContain('Next step');

    expect(executor).toContain('约 70%');
    expect(executor).toContain('约 85%');
    expect(executor).toContain('context-handoff.md');
    expect(executor).toContain('report');

    expect(conventions).toContain('不依赖自动压缩后的记忆');
    expect(conventions).toContain('context-handoff.md');
  });
});
