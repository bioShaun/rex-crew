import { describe, it, expect, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  loadConfig,
  validateCrew,
  validateHandleSyntax,
  resolveRoleMember,
} from '../src/core/config.js';

const TEST_DIR = path.resolve(process.cwd(), '.tmp-test', 'config-test');

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

describe('config.ts (§4 Configuration & Validation)', () => {
  it('default crew pair resolves and validates cleanly', () => {
    const bundle = loadConfig();
    expect(bundle.crews.has('pair')).toBe(true);
    expect(bundle.roles.has('planner')).toBe(true);
    expect(bundle.roles.has('executor')).toBe(true);
    expect(bundle.runtimes['pi']).toBeDefined();
    expect(bundle.runtimes['devin']).toBeDefined();
    expect(bundle.runtimes['claude']).toBeDefined();

    const resolved = validateCrew('pair', bundle);
    expect(resolved.name).toBe('pair');
    expect(resolved.members.length).toBe(2);
    expect(resolved.members[0].handle).toBe('planner');
    expect(resolved.members[1].handle).toBe('executor');
  });

  it('override order: cwd/.crew/config > ~/.config/crew > defaults', () => {
    const homeConfigDir = path.join(TEST_DIR, 'home-config');
    const cwdConfigDir = path.join(TEST_DIR, '.crew', 'config');
    fs.mkdirSync(path.join(homeConfigDir, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(cwdConfigDir, 'roles'), { recursive: true });

    // Home overrides planner name
    fs.writeFileSync(
      path.join(homeConfigDir, 'roles', 'planner.toml'),
      'name = "Planner Home"\nhandle = "planner"\nruntime = "pi"\nprompt = "planner.md"\n'
    );
    fs.writeFileSync(path.join(homeConfigDir, 'roles', 'planner.md'), 'Home prompt');

    let bundle = loadConfig({ homeConfigDir });
    expect(bundle.roles.get('planner')?.name).toBe('Planner Home');

    // CWD overrides home
    fs.writeFileSync(
      path.join(cwdConfigDir, 'roles', 'planner.toml'),
      'name = "Planner CWD"\nhandle = "planner"\nruntime = "pi"\nprompt = "planner.md"\n'
    );
    fs.writeFileSync(path.join(cwdConfigDir, 'roles', 'planner.md'), 'CWD prompt');

    bundle = loadConfig({ homeConfigDir, cwd: TEST_DIR });
    expect(bundle.roles.get('planner')?.name).toBe('Planner CWD');
  });

  it('slot override: slot overrides role handle, runtime, and args', () => {
    const bundle = loadConfig();
    bundle.crews.set('custom', {
      name: 'custom',
      description: 'test slot override',
      conventions: 'pair.md',
      slot: [
        {
          role: 'planner',
          handle: 'lead_planner',
          runtime: 'claude',
          args: ['--custom-flag'],
        },
      ],
    });

    const resolved = validateCrew('custom', bundle);
    expect(resolved.members.length).toBe(1);
    expect(resolved.members[0].handle).toBe('lead_planner');
    expect(resolved.members[0].runtime).toBe('claude');
    expect(resolved.members[0].args).toEqual(['--custom-flag']);
  });

  describe('validation failures produce readable error messages', () => {
    it('fails when crew has 0 slots', () => {
      const bundle = loadConfig();
      bundle.crews.set('empty', {
        name: 'empty',
        description: 'empty crew',
        conventions: '',
        slot: [],
      });
      expect(() => validateCrew('empty', bundle)).toThrow(/at least 1 slot/i);
    });

    it('fails when handles are duplicate', () => {
      const bundle = loadConfig();
      bundle.crews.set('dupe', {
        name: 'dupe',
        description: 'duplicate handles',
        conventions: '',
        slot: [
          { role: 'planner', handle: 'worker' },
          { role: 'executor', handle: 'worker' },
        ],
      });
      expect(() => validateCrew('dupe', bundle)).toThrow(/Duplicate handle "worker"/i);
    });

    it('fails when handle has invalid format', () => {
      const bundle = loadConfig();
      bundle.crews.set('invalid_handle', {
        name: 'invalid_handle',
        description: 'invalid format',
        conventions: '',
        slot: [{ role: 'planner', handle: 'Bad_Handle!' }],
      });
      expect(() => validateCrew('invalid_handle', bundle)).toThrow(/Invalid handle "Bad_Handle!"/i);
    });

    it('fails when handle uses reserved words: human, all, crew', () => {
      const bundle = loadConfig();
      for (const reserved of ['human', 'all', 'crew']) {
        bundle.crews.set(`res_${reserved}`, {
          name: `res_${reserved}`,
          description: 'reserved word',
          conventions: '',
          slot: [{ role: 'planner', handle: reserved }],
        });
        expect(() => validateCrew(`res_${reserved}`, bundle)).toThrow(/reserved word/i);
      }
    });

    it('fails when role cannot be resolved', () => {
      const bundle = loadConfig();
      bundle.crews.set('missing_role', {
        name: 'missing_role',
        description: 'missing role',
        conventions: '',
        slot: [{ role: 'non_existent_role_xyz' }],
      });
      expect(() => validateCrew('missing_role', bundle)).toThrow(/Role "non_existent_role_xyz" not found/i);
    });

    it('fails when runtime cannot be resolved', () => {
      const bundle = loadConfig();
      bundle.crews.set('missing_runtime', {
        name: 'missing_runtime',
        description: 'missing runtime',
        conventions: '',
        slot: [{ role: 'planner', runtime: 'non_existent_runtime_xyz' }],
      });
      expect(() => validateCrew('missing_runtime', bundle)).toThrow(/Runtime "non_existent_runtime_xyz" not found/i);
    });

    it('fails when runtime command is not in PATH', () => {
      const bundle = loadConfig();
      bundle.runtimes['broken_bin'] = { command: 'completely_nonexistent_binary_xyz_123' };
      bundle.crews.set('broken_runtime_cmd', {
        name: 'broken_runtime_cmd',
        description: 'runtime command not in PATH',
        conventions: '',
        slot: [{ role: 'planner', runtime: 'broken_bin' }],
      });
      expect(() => validateCrew('broken_runtime_cmd', bundle)).toThrow(/not found in PATH/i);
    });
  });

  describe('Todo 1 & S5 additions (validateHandleSyntax, resolveRoleMember, composer_rows, queues_input_mid_turn)', () => {
    it('validateHandleSyntax validates correct syntax and rejects invalid or reserved handles', () => {
      expect(() => validateHandleSyntax('worker')).not.toThrow();
      expect(() => validateHandleSyntax('sub_agent-1')).not.toThrow();

      expect(() => validateHandleSyntax('')).toThrow(/Invalid handle/);
      expect(() => validateHandleSyntax('-bad')).toThrow(/Invalid handle/);
      expect(() => validateHandleSyntax('BadCase')).toThrow(/Invalid handle/);
      expect(() => validateHandleSyntax('worker@bad')).toThrow(/Invalid handle/);

      expect(() => validateHandleSyntax('human')).toThrow(/reserved word/);
      expect(() => validateHandleSyntax('all')).toThrow(/reserved word/);
      expect(() => validateHandleSyntax('crew')).toThrow(/reserved word/);
    });

    it('resolveRoleMember resolves single role and passes composerRows / queuesInputMidTurn', () => {
      const bundle = loadConfig();
      bundle.runtimes['pi'].composer_rows = 2;
      bundle.runtimes['pi'].queues_input_mid_turn = true;

      const member = resolveRoleMember(
        {
          roleName: 'planner',
          handle: 'lead_planner',
          conventionsContent: 'custom convention',
        },
        bundle
      );

      expect(member.handle).toBe('lead_planner');
      expect(member.role).toBe('Planner');
      expect(member.runtime).toBe('pi');
      expect(member.composerRows).toBe(2);
      expect(member.queuesInputMidTurn).toBe(true);
      expect(member.conventionsContent).toBe('custom convention');
    });

    it('loadConfig loads composer_rows and queues_input_mid_turn from runtimes.toml', () => {
      const cwdConfigDir = path.join(TEST_DIR, '.crew', 'config');
      fs.mkdirSync(cwdConfigDir, { recursive: true });
      fs.writeFileSync(
        path.join(cwdConfigDir, 'runtimes.toml'),
        '[custom_rt]\ncommand = "bash"\ncomposer_rows = 4\nqueues_input_mid_turn = true\n'
      );

      const bundle = loadConfig({ cwd: TEST_DIR });
      expect(bundle.runtimes['custom_rt']).toBeDefined();
      expect(bundle.runtimes['custom_rt'].composer_rows).toBe(4);
      expect(bundle.runtimes['custom_rt'].queues_input_mid_turn).toBe(true);
    });
  });
});
