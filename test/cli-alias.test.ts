import { describe, test, expect } from 'bun:test';
import { main } from '../src/cli/cli-impl.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

async function runCli(args: string[], rex?: FakeRexAdapter) {
  const stdoutLogs: string[] = [];
  const stderrLogs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...values: any[]) => stdoutLogs.push(values.map(String).join(' '));
  console.error = (...values: any[]) => stderrLogs.push(values.map(String).join(' '));
  try {
    const code = await main(args, rex);
    return { code, stdout: stdoutLogs.join('\n'), stderr: stderrLogs.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe('CLI high-frequency aliases', () => {
  test('root help advertises short mission commands and crew check', async () => {
    const res = await runCli(['--help']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('crew start ');
    expect(res.stdout).toContain('crew ls ');
    expect(res.stdout).toContain('crew show ');
    expect(res.stdout).toContain('crew stop ');
    expect(res.stdout).toContain('crew attach ');
    expect(res.stdout).toContain('crew feed ');
    expect(res.stdout).toContain('crew check <name>');
    expect(res.stdout).toContain('crew mission add-role');
    expect(res.stdout).toContain('crew mission remove-role');
    expect(res.stdout).toContain('crew crew ls | show <name> | check <name>');
    expect(res.stdout).toContain('crew daemon <id>');
    expect(res.stdout).toContain('internal');
  });

  test('crew check <name> validates a crew template', async () => {
    const res = await runCli(['check', 'pair']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('OK: Crew "pair" is valid');
  });

  test('mission aliases forward help to the corresponding mission subcommands', async () => {
    const cases: Array<[string, string]> = [
      ['start', 'Usage: crew mission start'],
      ['ls', 'Usage: crew mission ls'],
      ['show', 'Usage: crew mission show'],
      ['stop', 'Usage: crew mission stop'],
      ['attach', 'Usage: crew mission attach'],
      ['feed', 'Usage: crew mission feed'],
    ];

    for (const [alias, usage] of cases) {
      const res = await runCli([alias, '--help']);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(usage);
    }
  });

  test('crew ls executes through mission ls', async () => {
    const rex = new FakeRexAdapter();
    const res = await runCli(['ls'], rex);
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain('Unknown command');
  });
});
