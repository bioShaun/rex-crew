import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig, validateCrew } from '../src/core/config.js';
import { startMission } from '../src/core/mission.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

describe('P2 runtime context management capabilities', () => {
  const testRoot = path.join(process.cwd(), '.tmp-test', 'context-p2-' + Date.now());
  const crewHome = path.join(testRoot, '.crew');
  beforeEach(() => fs.mkdirSync(crewHome, { recursive: true }));
  afterEach(() => fs.rmSync(testRoot, { recursive: true, force: true }));

  test('defaults declare probed pi and devin context capabilities', () => {
    const bundle = loadConfig();
    expect(bundle.runtimes.pi.clear_command).toBe('/new');
    expect(bundle.runtimes.pi.compact_command).toBe('/compact');
    expect(bundle.runtimes.pi.context_probe).toBe('header');
    expect(bundle.runtimes.devin.clear_command).toBe('/clear');
    expect(bundle.runtimes.devin.context_command).toBe('/context');
    expect(bundle.runtimes.devin.compact_command).toBe('/compact');
  });

  test('resolved members carry typed context capabilities', () => {
    const crew = validateCrew('pair', loadConfig());
    const planner = crew.members.find((m) => m.handle === 'planner');
    const executor = crew.members.find((m) => m.handle === 'executor');
    expect(planner?.contextManagement?.clear_command).toBe('/new');
    expect(planner?.contextManagement?.clear_confirm).toBe('Start a new session');
    expect(executor?.contextManagement?.clear_command).toBe('/clear');
    expect(executor?.contextManagement?.clear_confirm).toBe('Clear conversation history');
  });

  test('roster snapshots context capabilities without daemon automation', async () => {
    const fakeRex = new FakeRexAdapter();
    const res = await startMission(
      { title: 'Context caps', crewName: 'pair', goal: 'Snapshot capabilities', cwd: testRoot, crewHome },
      fakeRex
    );
    const roster = JSON.parse(fs.readFileSync(res.context.rosterPath, 'utf-8'));
    const planner = roster.members.find((m: any) => m.handle === 'planner');
    const executor = roster.members.find((m: any) => m.handle === 'executor');
    expect(planner.context_management.clear_command).toBe('/new');
    expect(executor.context_management.context_command).toBe('/context');
  });
});
