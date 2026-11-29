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

describe('CLI simple command surface', () => {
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
    expect(res.stdout).toContain('crew add-role');
    expect(res.stdout).toContain('crew remove-role');
    expect(res.stdout).toContain('crew templates');
    expect(res.stdout).toContain('crew template <name>');
    expect(res.stdout).toContain('crew daemon <id>');
    expect(res.stdout).toContain('internal');
  });

  test('crew check <name> validates a crew template', async () => {
    const res = await runCli(['check', 'pair']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('OK: Crew "pair" is valid');
  });

  test('simple mission commands print their own help', async () => {
    const cases: Array<[string, string]> = [
      ['start', 'Usage: crew start'],
      ['ls', 'Usage: crew ls'],
      ['show', 'Usage: crew show'],
      ['stop', 'Usage: crew stop'],
      ['attach', 'Usage: crew attach'],
      ['feed', 'Usage: crew feed'],
    ];

    for (const [command, usage] of cases) {
      const res = await runCli([command, '--help']);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(usage);
    }
  });

  test('crew ls executes the mission list command', async () => {
    const rex = new FakeRexAdapter();
    const res = await runCli(['ls'], rex);
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain('Unknown command');
  });

  test('legacy mission and crew command groups are rejected', async () => {
    const missionLs = await runCli(['mission', 'ls'], new FakeRexAdapter());
    expect(missionLs.code).toBe(2);
    expect(missionLs.stderr).toContain('Unknown command');

    const crewCheck = await runCli(['crew', 'check', 'pair']);
    expect(crewCheck.code).toBe(2);
    expect(crewCheck.stderr).toContain('Unknown command');
  });

  test('simple roster and template commands are available', async () => {
    const addRoleHelp = await runCli(['add-role', '--help']);
    expect(addRoleHelp.code).toBe(0);
    expect(addRoleHelp.stdout).toContain('Usage: crew add-role');

    const removeRoleHelp = await runCli(['remove-role', '--help']);
    expect(removeRoleHelp.code).toBe(0);
    expect(removeRoleHelp.stdout).toContain('Usage: crew remove-role');

    const templates = await runCli(['templates']);
    expect(templates.code).toBe(0);
    expect(templates.stdout).toContain('pair');

    const template = await runCli(['template', 'pair']);
    expect(template.code).toBe(0);
    expect(template.stdout).toContain('planner');
  });
});
