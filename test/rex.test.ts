import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { FakeRexAdapter } from '../src/rex/fake.js';
import {
  CliRexAdapter,
  formatFocusClientArgs,
  formatKillBlockArgs,
  parseClientsJson,
} from '../src/rex/cli.js';

describe('FakeRexAdapter (M2 Rex Adapter Layer)', () => {
  let fake: FakeRexAdapter;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    fake = new FakeRexAdapter();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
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

  test('focus 优先选择 block owner 对应的 app client 触发 performClientAction', async () => {
    const res = await fake.newSession('crew-jump-test', {
      window: 'planner',
      command: ['pi'],
    });
    fake.setBlockOwner(res.blockId, 'client:app-owner');
    fake.setClients([
      { clientId: 'client:app-other', kind: 'app', attachedSessionId: res.sessionId },
      { clientId: 'client:app-owner', kind: 'app', attachedSessionId: res.sessionId },
    ]);

    await fake.focus('crew-jump-test', res.blockId);

    const selectCalls = fake.calls.filter(
      (c) => c.method === 'performClientAction' && c.args.action === 'session.select'
    );
    expect(selectCalls.length).toBe(1);
    expect(selectCalls[0].args.clientId).toBe('client:app-owner');
    expect(selectCalls[0].args.params).toEqual({
      session_id: res.sessionId,
      window_id: res.windowId,
    });
  });

  test('focus 若无 block owner 则选择 attachedSessionId 匹配的 app client', async () => {
    const res = await fake.newSession('crew-jump-test-2', {
      window: 'executor',
      command: ['pi'],
    });
    fake.setClients([
      { clientId: 'client:cli-1', kind: 'cli', attachedSessionId: res.sessionId },
      { clientId: 'client:app-matched', kind: 'app', attachedSessionId: res.sessionId },
    ]);

    await fake.focus('crew-jump-test-2', res.blockId);

    const selectCalls = fake.calls.filter(
      (c) => c.method === 'performClientAction' && c.args.action === 'session.select'
    );
    expect(selectCalls.length).toBe(1);
    expect(selectCalls[0].args.clientId).toBe('client:app-matched');
  });

  test('focus 在无 app client 时静默兼容不报错并写入 lastFocusOutcome', async () => {
    const res = await fake.newSession('crew-jump-test-3', {
      window: 'executor',
      command: ['pi'],
    });
    fake.setClients([{ clientId: 'client:cli-only', kind: 'cli', attachedSessionId: res.sessionId }]);

    await expect(fake.focus('crew-jump-test-3', res.blockId)).resolves.toBeUndefined();
    const selectCalls = fake.calls.filter((c) => c.method === 'performClientAction');
    expect(selectCalls.length).toBe(0);
    expect(fake.lastFocusOutcome).toEqual({
      sessionFocused: true,
      clientSelected: false,
      reason: 'no_app_client',
    });
  });

  test('focus 优先级: REX_CLIENT_ID > consoleBlockOwner > targetBlockOwner', async () => {
    const res = await fake.newSession('crew-jump-test-prio', {
      window: 'console',
      command: ['bash'],
    });
    const plannerRes = await fake.runBlock('crew-jump-test-prio', {
      label: 'planner',
      command: ['pi'],
    });

    fake.setBlockOwner(res.blockId, 'client:mac-console');
    fake.setBlockOwner(plannerRes.blockId, 'client:mac-planner');

    fake.setClients([
      { clientId: 'client:env-client', kind: 'app', attachedSessionId: res.sessionId },
      { clientId: 'client:mac-console', kind: 'app', attachedSessionId: res.sessionId },
      { clientId: 'client:mac-planner', kind: 'app', attachedSessionId: res.sessionId },
    ]);

    // 1. consoleBlockOwner 优先于 targetBlockOwner
    await fake.focus('crew-jump-test-prio', plannerRes.blockId);
    expect(fake.lastFocusOutcome?.selectedClientId).toBe('client:mac-console');

    // 2. REX_CLIENT_ID 优先级最高
    process.env.REX_CLIENT_ID = 'client:env-client';
    await fake.focus('crew-jump-test-prio', plannerRes.blockId);
    expect(fake.lastFocusOutcome?.selectedClientId).toBe('client:env-client');
  });

  test('focus 多 app client 时优先使用发起终端 owner', async () => {
    const target = await fake.newSession('crew-focus-origin-target', {
      window: 'console',
      command: ['bash'],
    });
    const origin = await fake.newSession('crew-focus-origin-shell', {
      window: 'shell',
      command: ['bash'],
    });
    fake.setBlockOwner(origin.blockId, 'client:macbook-pro');
    fake.setClients([
      { clientId: 'client:mac-mini', kind: 'app', attachedSessionId: target.sessionId },
      { clientId: 'client:macbook-pro', kind: 'app', attachedSessionId: target.sessionId },
    ]);

    delete process.env.REX_CLIENT_ID;
    delete process.env.REX_CLIENT;
    process.env.REX_SESSION = origin.sessionId;
    process.env.REX_BLOCK = origin.blockId;

    await fake.focus('crew-focus-origin-target', target.blockId);

    expect(fake.lastFocusOutcome?.selectedClientId).toBe('client:macbook-pro');
  });

  test('focus 在首选 app client 拒绝远程动作时尝试下一个候选 client', async () => {
    const res = await fake.newSession('crew-focus-retry', {
      window: 'console',
      command: ['bash'],
    });
    fake.setClients([
      { clientId: 'client:mac-mini', kind: 'app', attachedSessionId: res.sessionId },
      { clientId: 'client:macbook-pro', kind: 'app', attachedSessionId: res.sessionId },
    ]);

    fake.performClientAction = async (clientId: string, action: string, params?: Record<string, string>) => {
      fake.calls.push({ method: 'performClientAction', args: { clientId, action, params } });
      if (clientId === 'client:mac-mini') {
        throw new Error('rex -C failed (exit 1): Error: Rex.app is not accepting actions. Turn on Remote Control in its Settings under General.');
      }
    };

    await expect(fake.focus('crew-focus-retry', res.blockId)).resolves.toBeUndefined();

    const selectCalls = fake.calls.filter(
      (c) => c.method === 'performClientAction' && c.args.action === 'session.select'
    );
    expect(selectCalls.map((c) => c.args.clientId)).toEqual([
      'client:mac-mini',
      'client:macbook-pro',
    ]);
    expect(fake.lastFocusOutcome?.selectedClientId).toBe('client:macbook-pro');
  });

  test('killBlock 移除 block 并同步更新 window blockIds', async () => {
    const res = await fake.newSession('crew-kill-block', {
      window: 'main',
      command: ['bash'],
    });
    const block2 = await fake.runBlock('crew-kill-block', {
      label: 'worker',
      command: ['pi'],
    });

    let blocks = await fake.listBlocks('crew-kill-block');
    expect(blocks.length).toBe(2);

    await fake.killBlock('crew-kill-block', block2.blockId);

    blocks = await fake.listBlocks('crew-kill-block');
    expect(blocks.length).toBe(1);
    expect(blocks[0].blockId).toBe(res.blockId);
    expect(fake.calls.some((c) => c.method === 'killBlock' && c.args.blockId === block2.blockId)).toBe(true);
  });
});


  test('setBlockProgramStatus 对同一订阅只触发一次事件', async () => {
    const fake = new FakeRexAdapter();
    const res = await fake.newSession('crew-event-dedupe', {
      window: 'console',
      command: ['bash'],
    });
    let count = 0;
    const sub = fake.subscribeEvents('crew-event-dedupe', () => {
      count++;
    });

    fake.setBlockProgramStatus(res.blockId, { state: 'idle' });
    sub.unsubscribe();

    expect(count).toBe(1);
  });

describe('CliRexAdapter command construction and validation', () => {
  test('formatFocusClientArgs 构造正确的 session.select 参数', () => {
    expect(
      formatFocusClientArgs('client:app-1', 'session.select', {
        session_id: 'session:1',
        window_id: 'window:1',
      })
    ).toEqual([
      '-C',
      'client:app-1',
      'do',
      'session.select',
      'session_id=session:1',
      'window_id=window:1',
    ]);
  });

  test('formatKillBlockArgs 构造正确的 block close 参数', () => {
    expect(formatKillBlockArgs('crew-1', 'block:123')).toEqual([
      'block',
      'close',
      '-s',
      'crew-1',
      'block:123',
    ]);
  });

  test('parseClientsJson 兼容解析真实 rex client ls --json 载荷', () => {
    const rawPayload = JSON.stringify([
      {
        client_id: 'client:app-mac',
        info: { kind: 'app', client_name: 'Work MacBook' },
        session_ids: ['session:1', 'session:2'],
      },
      {
        id: 'client:cli-tool',
        kind: 'cli',
        attached_session_id: 'session:1',
      },
    ]);

    const clients = parseClientsJson(rawPayload);
    expect(clients.length).toBe(2);
    expect(clients[0]).toEqual({
      clientId: 'client:app-mac',
      kind: 'app',
      clientName: 'Work MacBook',
      attachedSessionId: 'session:1',
      attachedSessionIds: ['session:1', 'session:2'],
    });
    expect(clients[1]).toEqual({
      clientId: 'client:cli-tool',
      kind: 'cli',
      attachedSessionId: 'session:1',
      attachedSessionIds: ['session:1'],
    });

    expect(parseClientsJson('not a json')).toEqual([]);
  });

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
