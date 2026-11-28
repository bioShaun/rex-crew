import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { main } from '../src/cli/cli-impl.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

describe('M5 交付项 3: crew --help 与各子命令 --help 完整覆盖 (design.md §10, §12)', () => {
  let originalLog: typeof console.log;
  let originalError: typeof console.error;
  let stdoutLogs: string[] = [];
  let stderrLogs: string[] = [];

  beforeEach(() => {
    originalLog = console.log;
    originalError = console.error;
    stdoutLogs = [];
    stderrLogs = [];
    console.log = (...args: any[]) => {
      stdoutLogs.push(args.map(String).join(' '));
    };
    console.error = (...args: any[]) => {
      stderrLogs.push(args.map(String).join(' '));
    };
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
  });

  test('根命令 crew --help 与 -h 均返回 0 并打印总览帮助', async () => {
    const code1 = await main(['--help']);
    expect(code1).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage:');
    expect(stdoutLogs.join('\n')).toContain('crew mission');
    expect(stdoutLogs.join('\n')).toContain('Bare crew reuses the active mission');

    stdoutLogs = [];
    const code2 = await main(['-h']);
    expect(code2).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage:');
  });

  test('crew mission --help 与各 mission 二级子命令帮助', async () => {
    // crew mission --help
    const codeMission = await main(['mission', '--help']);
    expect(codeMission).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew mission');
    expect(stdoutLogs.join('\n')).toContain('start');
    expect(stdoutLogs.join('\n')).toContain('ls');

    // crew mission start --help
    stdoutLogs = [];
    const codeStart = await main(['mission', 'start', '--help']);
    expect(codeStart).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew mission start');
    expect(stdoutLogs.join('\n')).toContain('--crew');
    expect(stdoutLogs.join('\n')).toContain('--title');

    // crew mission ls --help
    stdoutLogs = [];
    const codeLs = await main(['mission', 'ls', '--help']);
    expect(codeLs).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew mission ls');

    // crew mission show --help
    stdoutLogs = [];
    const codeShow = await main(['mission', 'show', '--help']);
    expect(codeShow).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew mission show');

    // crew mission stop --help
    stdoutLogs = [];
    const codeStop = await main(['mission', 'stop', '--help']);
    expect(codeStop).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew mission stop');

    // crew mission attach --help
    stdoutLogs = [];
    const codeAttach = await main(['mission', 'attach', '--help']);
    expect(codeAttach).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew mission attach');
  });

  test('crew msg --help 与 msg post/read 二级帮助', async () => {
    // crew msg --help
    const codeMsg = await main(['msg', '--help']);
    expect(codeMsg).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew msg');
    expect(stdoutLogs.join('\n')).toContain('post');
    expect(stdoutLogs.join('\n')).toContain('read');

    // crew msg post --help
    stdoutLogs = [];
    const codePost = await main(['msg', 'post', '--help']);
    expect(codePost).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew msg post');
    expect(stdoutLogs.join('\n')).toContain('--to');

    // crew msg read --help
    stdoutLogs = [];
    const codeRead = await main(['msg', 'read', '--help']);
    expect(codeRead).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew msg read');
    expect(stdoutLogs.join('\n')).toContain('--all');
  });

  test('crew ask 与 crew answer --help', async () => {
    const codeAsk = await main(['ask', '--help']);
    expect(codeAsk).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew ask');
    expect(stdoutLogs.join('\n')).toContain('--choice');

    stdoutLogs = [];
    const codeAnswer = await main(['answer', '--help']);
    expect(codeAnswer).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew answer');
  });

  test('crew brief 与 crew roster --help', async () => {
    const codeBrief = await main(['brief', '--help']);
    expect(codeBrief).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew brief');

    stdoutLogs = [];
    const codeRoster = await main(['roster', '--help']);
    expect(codeRoster).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew roster');
  });

  test('crew crew --help 与 crew role --help 及其二级命令帮助', async () => {
    const codeCrew = await main(['crew', '--help']);
    expect(codeCrew).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew crew');

    stdoutLogs = [];
    const codeCrewLs = await main(['crew', 'ls', '--help']);
    expect(codeCrewLs).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew crew ls');

    stdoutLogs = [];
    const codeCrewShow = await main(['crew', 'show', '--help']);
    expect(codeCrewShow).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew crew show');

    stdoutLogs = [];
    const codeCrewCheck = await main(['crew', 'check', '--help']);
    expect(codeCrewCheck).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew crew check');

    stdoutLogs = [];
    const codeRole = await main(['role', '--help']);
    expect(codeRole).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew role');

    stdoutLogs = [];
    const codeRoleLs = await main(['role', 'ls', '--help']);
    expect(codeRoleLs).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew role ls');

    stdoutLogs = [];
    const codeRoleShow = await main(['role', 'show', '--help']);
    expect(codeRoleShow).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew role show');
  });

  test('crew daemon 与 crew tui --help', async () => {
    const codeDaemon = await main(['daemon', '--help']);
    expect(codeDaemon).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew daemon');

    stdoutLogs = [];
    const codeTui = await main(['tui', '--help']);
    expect(codeTui).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew tui');
  });
});
