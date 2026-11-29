import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { main } from '../src/cli/cli-impl.js';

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
    expect(stdoutLogs.join('\n')).toContain('crew start');
    expect(stdoutLogs.join('\n')).toContain('crew check');
    expect(stdoutLogs.join('\n')).toContain('Bare crew reuses the active mission');

    stdoutLogs = [];
    const code2 = await main(['-h']);
    expect(code2).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage:');
  });

  test('高频 mission 命令均有独立 --help', async () => {
    const cases: Array<[string, string]> = [
      ['start', 'Usage: crew start'],
      ['ls', 'Usage: crew ls'],
      ['show', 'Usage: crew show'],
      ['stop', 'Usage: crew stop'],
      ['attach', 'Usage: crew attach'],
      ['feed', 'Usage: crew feed'],
      ['add-role', 'Usage: crew add-role'],
      ['remove-role', 'Usage: crew remove-role'],
    ];

    for (const [command, usage] of cases) {
      stdoutLogs = [];
      const code = await main([command, '--help']);
      expect(code).toBe(0);
      expect(stdoutLogs.join('\n')).toContain(usage);
    }
  });

  test('crew msg --help 与 msg post/read 二级帮助', async () => {
    const codeMsg = await main(['msg', '--help']);
    expect(codeMsg).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew msg');
    expect(stdoutLogs.join('\n')).toContain('post');
    expect(stdoutLogs.join('\n')).toContain('read');

    stdoutLogs = [];
    const codePost = await main(['msg', 'post', '--help']);
    expect(codePost).toBe(0);
    expect(stdoutLogs.join('\n')).toContain('Usage: crew msg post');
    expect(stdoutLogs.join('\n')).toContain('--to');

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

  test('crew template 与 crew role 帮助', async () => {
    const cases: Array<[string[], string]> = [
      [['templates', '--help'], 'Usage: crew templates'],
      [['template', '--help'], 'Usage: crew template <name>'],
      [['check', '--help'], 'Usage: crew check <name>'],
      [['role', '--help'], 'Usage: crew role'],
      [['role', 'ls', '--help'], 'Usage: crew role ls'],
      [['role', 'show', '--help'], 'Usage: crew role show'],
    ];

    for (const [args, usage] of cases) {
      stdoutLogs = [];
      const code = await main(args);
      expect(code).toBe(0);
      expect(stdoutLogs.join('\n')).toContain(usage);
    }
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
