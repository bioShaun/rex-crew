import { describe, test, expect, beforeEach } from 'bun:test';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { CliRexAdapter } from '../src/rex/cli.js';

describe('FakeRexAdapter (M2 Rex Adapter Layer)', () => {
  let fake: FakeRexAdapter;

  beforeEach(() => {
    fake = new FakeRexAdapter();
  });

  test('newSession creates session, window and block with proper ids', async () => {
    const res = await fake.newSession('crew-test-1', {
      window: 'console',
      cwd: '/project/test',
      command: ['crew', 'tui', 'test-1'],
    });

    expect(res.sessionId).toBeDefined();
    expect(res.windowId).toBeDefined();
    expect(res.blockId).toBeDefined();
    expect(res.sessionId.startsWith('session:')).toBe(true);

    const blocks = await fake.listBlocks('crew-test-1');
    expect(blocks.length).toBe(1);
    expect(blocks[0].blockId).toBe(res.blockId);
    expect(blocks[0].label).toBe('console');
  });

  test('runBlock creates block and optional window in existing session', async () => {
    await fake.newSession('crew-test-1', {
      window: 'console',
      cwd: '/project/test',
      command: ['crew', 'tui', 'test-1'],
    });

    const runRes = await fake.runBlock('crew-test-1', {
      label: 'executor',
      focus: false,
      cwd: '/project/test',
      env: { CREW_HANDLE: 'executor' },
      command: ['devin'],
    });

    expect(runRes.blockId).toBeDefined();
    expect(runRes.windowId).toBeDefined();

    const blocks = await fake.listBlocks('crew-test-1');
    expect(blocks.length).toBe(2);
    const execBlock = blocks.find((b) => b.label === 'executor');
    expect(execBlock).toBeDefined();
    expect(execBlock?.blockId).toBe(runRes.blockId);
  });

  test('inspectSession returns windows and blocks structure', async () => {
    await fake.newSession('crew-test-1', {
      window: 'console',
      cwd: '/project/test',
      command: ['crew', 'tui', 'test-1'],
    });
    await fake.runBlock('crew-test-1', {
      label: 'crewd',
      focus: false,
      command: ['crew', 'daemon', 'test-1'],
    });

    const inspected = await fake.inspectSession('crew-test-1');
    expect(inspected.label).toBe('crew-test-1');
    expect(inspected.windows.length).toBeGreaterThanOrEqual(1);
  });

  test('callBlock, capture, sendText, sendKey and focus operate on blocks', async () => {
    const newRes = await fake.newSession('crew-test-1', {
      window: 'console',
      cwd: '/project/test',
      command: ['crew', 'tui', 'test-1'],
    });

    // set mock capture text
    fake.setBlockCapture(newRes.blockId, 'hello console screen\n');
    const cap = await fake.capture('crew-test-1', newRes.blockId, { trim: true });
    expect(cap.trim()).toBe('hello console screen');

    // set mock program_status
    fake.setBlockProgramStatus(newRes.blockId, {
      records: [{ state: 'idle', app: 'pi' }],
    });
    const status = await fake.callBlock('crew-test-1', newRes.blockId, 'program_status');
    expect(status.records[0].state).toBe('idle');

    await fake.sendText('crew-test-1', newRes.blockId, 'echo 123');
    await fake.sendKey('crew-test-1', newRes.blockId, 'enter');
    await fake.focus('crew-test-1', newRes.blockId);

    // calls history record
    expect(fake.calls.some((c) => c.method === 'sendText')).toBe(true);
    expect(fake.calls.some((c) => c.method === 'sendKey')).toBe(true);
    expect(fake.calls.some((c) => c.method === 'focus')).toBe(true);
  });

  test('killSession removes session and its blocks', async () => {
    await fake.newSession('crew-test-kill', {
      window: 'console',
      command: ['bash'],
    });

    const before = await fake.listSessions();
    expect(before.some((s) => s.label === 'crew-test-kill')).toBe(true);

    await fake.killSession('crew-test-kill');

    const after = await fake.listSessions();
    expect(after.some((s) => s.label === 'crew-test-kill')).toBe(false);
  });
});

describe('CliRexAdapter command construction and validation', () => {
  test('CliRexAdapter formats command arguments correctly', () => {
    const cli = new CliRexAdapter();
    const cmd = cli.formatRunArgs('crew-test', {
      label: 'planner',
      focus: false,
      cwd: '/my/cwd',
      env: { FOO: 'bar', CREW_HANDLE: 'planner' },
      command: ['pi', '--model', 'gpt-6.1'],
    });

    expect(cmd).toEqual([
      'run',
      '-s',
      'crew-test',
      '--label',
      'planner',
      '--focus=false',
      '-c',
      '/my/cwd',
      '--json',
      '--',
      'env',
      'FOO=bar',
      'CREW_HANDLE=planner',
      'pi',
      '--model',
      'gpt-6.1',
    ]);
  });
});
