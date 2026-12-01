import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { startMission, listMissions } from '../src/core/mission.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

describe('crew ls cross-workspace active discovery', () => {
  const root = path.join(process.cwd(), '.tmp-test', 'list-all-' + Date.now());
  beforeEach(() => fs.mkdirSync(root, { recursive: true }));
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('listMissions includes an active mission started in another cwd', async () => {
    const workspaceA = path.join(root, 'workspace-a');
    const workspaceB = path.join(root, 'workspace-b');
    const homeA = path.join(workspaceA, '.crew');
    const homeB = path.join(workspaceB, '.crew');
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });
    const fakeRex = new FakeRexAdapter();

    const started = await startMission(
      { title: 'Remote Active', crewName: 'pair', goal: 'Visible everywhere', cwd: workspaceA, crewHome: homeA },
      fakeRex
    );

    const list = await listMissions({ cwd: workspaceB, crewHome: homeB, rex: fakeRex });
    const found = list.find((m) => m.id === started.context.id);
    expect(found).toBeDefined();
    expect(found?.status).toBe('active');
    expect(found?.cwd).toBe(workspaceA);
    expect(found?.title).toBe('Remote Active');
  });
});
