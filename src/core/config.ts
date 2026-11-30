import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { embeddedDefaultTexts } from './embedded-defaults.js';

export interface RoleConfig {
  name: string;
  handle: string;
  runtime: string;
  args?: string[];
  prompt: string;
  promptContent?: string;
  /** prompt 配置存在但引用文件缺失时的解析路径；仅在使用该 role 时 fail-fast */
  missingPromptPath?: string;
  sourceDir?: string;
}

export interface CrewSlot {
  role: string;
  handle?: string;
  runtime?: string;
  args?: string[];
}

export interface CrewConfig {
  name: string;
  description: string;
  conventions: string;
  conventionsContent?: string;
  /** conventions 配置存在但引用文件缺失时的解析路径；仅在使用该 crew 时 fail-fast */
  missingConventionsPath?: string;
  slot: CrewSlot[];
  sourceDir?: string;
}

export interface RuntimeContextManagement {
  clear_command?: string;
  clear_confirm?: string;
  clear_success?: string;
  compact_command?: string;
  compact_confirm?: string;
  context_command?: string;
  context_probe?: string;
}

export interface RuntimeConfig {
  command: string;
  composer_rows?: number;
  clear_command?: string;
  clear_confirm?: string;
  clear_success?: string;
  compact_command?: string;
  compact_confirm?: string;
  context_command?: string;
  context_probe?: string;
  [key: string]: any;
}

export type RuntimesMap = Record<string, RuntimeConfig>;

export interface ResolvedMember {
  handle: string;
  role: string;
  runtime: string;
  command: string;
  args: string[];
  promptContent: string;
  conventionsContent: string;
  composerRows?: number;
  contextManagement?: RuntimeContextManagement;
}

export interface ResolvedCrew {
  name: string;
  description: string;
  conventionsContent: string;
  members: ResolvedMember[];
}

export interface ConfigBundle {
  roles: Map<string, RoleConfig>;
  crews: Map<string, CrewConfig>;
  runtimes: RuntimesMap;
}

function loadDir(dir: string, bundle: ConfigBundle) {
  if (!fs.existsSync(dir)) return;

  // Load runtimes.toml
  const runtimesPath = path.join(dir, 'runtimes.toml');
  if (fs.existsSync(runtimesPath)) {
    try {
      const content = fs.readFileSync(runtimesPath, 'utf-8');
      const parsed = Bun.TOML.parse(content) as RuntimesMap;
      for (const [k, v] of Object.entries(parsed)) {
        bundle.runtimes[k] = v;
      }
    } catch (err) {
      console.error(`Warning: Failed to parse ${runtimesPath}:`, err);
    }
  }

  // Load roles/
  const rolesDir = path.join(dir, 'roles');
  if (fs.existsSync(rolesDir)) {
    for (const file of fs.readdirSync(rolesDir)) {
      if (file.endsWith('.toml')) {
        const roleName = file.slice(0, -5);
        const tomlPath = path.join(rolesDir, file);
        try {
          const content = fs.readFileSync(tomlPath, 'utf-8');
          const parsed = Bun.TOML.parse(content) as any;
          let promptContent = '';
          let missingPromptPath: string | undefined;
          if (parsed.prompt) {
            const promptPath = path.resolve(rolesDir, parsed.prompt);
            if (fs.existsSync(promptPath)) {
              promptContent = fs.readFileSync(promptPath, 'utf-8');
            } else {
              missingPromptPath = promptPath;
              console.error(`Warning: Role ${tomlPath} references missing prompt file: ${promptPath}`);
            }
          }
          bundle.roles.set(roleName, {
            ...parsed,
            promptContent,
            ...(missingPromptPath ? { missingPromptPath } : {}),
            sourceDir: rolesDir,
          });
        } catch (err) {
          console.error(`Warning: Failed to parse role ${tomlPath}:`, err);
        }
      }
    }
  }

  // Load crews/
  const crewsDir = path.join(dir, 'crews');
  if (fs.existsSync(crewsDir)) {
    for (const file of fs.readdirSync(crewsDir)) {
      if (file.endsWith('.toml')) {
        const crewName = file.slice(0, -5);
        const tomlPath = path.join(crewsDir, file);
        try {
          const content = fs.readFileSync(tomlPath, 'utf-8');
          const parsed = Bun.TOML.parse(content) as any;
          let conventionsContent = '';
          let missingConventionsPath: string | undefined;
          if (parsed.conventions) {
            const convPath = path.resolve(crewsDir, parsed.conventions);
            if (fs.existsSync(convPath)) {
              conventionsContent = fs.readFileSync(convPath, 'utf-8');
            } else {
              missingConventionsPath = convPath;
              console.error(`Warning: Crew ${tomlPath} references missing conventions file: ${convPath}`);
            }
          }
          bundle.crews.set(crewName, {
            ...parsed,
            conventionsContent,
            ...(missingConventionsPath ? { missingConventionsPath } : {}),
            sourceDir: crewsDir,
          });
        } catch (err) {
          console.error(`Warning: Failed to parse crew ${tomlPath}:`, err);
        }
      }
    }
  }
}

function parseEmbeddedToml<T>(content: string, label: string): T | undefined {
  try {
    return Bun.TOML.parse(content) as T;
  } catch (err) {
    // 内置配置随仓库/二进制发布；正常不会损坏。若损坏，按配置加载的统一
    // 约定 warning 并跳过该条，而不是让其他用户配置层失去加载机会。
    console.error(`Warning: Failed to parse embedded defaults/${label}:`, err);
    return undefined;
  }
}

/**
 * 加载编译时嵌入的内置 defaults（最低优先级）。
 * 文件系统里的 defaults/ 若存在，会在其后加载并继续按名称覆盖这一层；
 * 不存在（尤其是单二进制分发）时仍能得到同一份内置 pair，无需手写兜底。
 */
function loadEmbeddedDefaults(bundle: ConfigBundle): void {
  const runtimes = parseEmbeddedToml<RuntimesMap>(embeddedDefaultTexts.runtimesToml, 'runtimes.toml');
  if (runtimes) {
    for (const [name, runtime] of Object.entries(runtimes)) {
      bundle.runtimes[name] = runtime;
    }
  }

  const planner = parseEmbeddedToml<any>(embeddedDefaultTexts.plannerToml, 'roles/planner.toml');
  if (planner) {
    bundle.roles.set('planner', {
      ...planner,
      promptContent: embeddedDefaultTexts.plannerPrompt,
      sourceDir: 'embedded:defaults/roles',
    });
  }

  const executor = parseEmbeddedToml<any>(embeddedDefaultTexts.executorToml, 'roles/executor.toml');
  if (executor) {
    bundle.roles.set('executor', {
      ...executor,
      promptContent: embeddedDefaultTexts.executorPrompt,
      sourceDir: 'embedded:defaults/roles',
    });
  }

  const pair = parseEmbeddedToml<any>(embeddedDefaultTexts.pairToml, 'crews/pair.toml');
  if (pair) {
    bundle.crews.set('pair', {
      ...pair,
      conventionsContent: embeddedDefaultTexts.pairConventions,
      sourceDir: 'embedded:defaults/crews',
    });
  }
}

export function findDefaultsDir(options?: { defaultsDir?: string }): string | undefined {
  if (options?.defaultsDir && fs.existsSync(options.defaultsDir)) {
    return options.defaultsDir;
  }
  const candidates = [
    path.resolve(import.meta.dir, '../../defaults'),
    path.resolve(path.dirname(process.execPath), '../defaults'),
    path.resolve(path.dirname(process.execPath), 'defaults'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isDirectory()) {
        return c;
      }
    } catch {}
  }
  return undefined;
}

export function loadConfig(options?: {
  cwd?: string;
  homeConfigDir?: string;
  defaultsDir?: string;
}): ConfigBundle {
  const bundle: ConfigBundle = {
    roles: new Map(),
    crews: new Map(),
    runtimes: {},
  };

  // 1. 内置 defaults：编译时嵌入副本是最低优先级；若文件系统 defaults/
  //    存在，再按名称覆盖它（源码仓库/带外部 defaults 的部署）。
  loadEmbeddedDefaults(bundle);
  const defaultsDir = findDefaultsDir(options);
  if (defaultsDir) {
    loadDir(defaultsDir, bundle);
  }

  // 2. ~/.config/crew/
  const homeConfigDir =
    options?.homeConfigDir ||
    path.join(os.homedir(), '.config', 'crew');
  loadDir(homeConfigDir, bundle);

  // 3. <cwd>/.crew/config/
  const cwd = options?.cwd || process.cwd();
  const cwdConfigDir = path.join(cwd, '.crew', 'config');
  loadDir(cwdConfigDir, bundle);

  return bundle;
}

export const RESERVED_HANDLES = ['human', 'all', 'crew'] as const;

export function validateHandleSyntax(handle: string): void {
  if (!handle || !/^[a-z0-9][a-z0-9_-]*$/.test(handle)) {
    throw new Error(`Invalid handle "${handle}": must match ^[a-z0-9][a-z0-9_-]*$`);
  }
  if ((RESERVED_HANDLES as readonly string[]).includes(handle)) {
    throw new Error(`Handle "${handle}" is a reserved word (reserved: ${RESERVED_HANDLES.join(', ')})`);
  }
}

export interface ResolveSingleRoleOptions {
  roleName: string;
  handle?: string;
  runtime?: string;
  args?: string[];
  conventionsContent?: string;
}

export function resolveRoleMember(
  options: ResolveSingleRoleOptions,
  bundle?: ConfigBundle
): ResolvedMember {
  const cfg = bundle || loadConfig();
  const role = cfg.roles.get(options.roleName);
  if (!role) {
    throw new Error(`Role "${options.roleName}" not found for slot "${options.handle || options.roleName}"`);
  }
  if (role.missingPromptPath) {
    throw new Error(
      `Role "${options.roleName}" references missing prompt file "${role.prompt}" (expected at ${role.missingPromptPath})`
    );
  }

  const handle = options.handle || role.handle;
  validateHandleSyntax(handle);

  const runtimeName = options.runtime || role.runtime;
  const runtime = cfg.runtimes[runtimeName];
  if (!runtime) {
    throw new Error(`Runtime "${runtimeName}" not found for slot "${handle}"`);
  }

  const command = runtime.command;
  if (!Bun.which(command)) {
    throw new Error(`Runtime command "${command}" for runtime "${runtimeName}" not found in PATH`);
  }

  const args = options.args !== undefined ? options.args : (role.args || []);

  const contextManagement: RuntimeContextManagement = {};
  for (const key of [
    'clear_command',
    'clear_confirm',
    'clear_success',
    'compact_command',
    'compact_confirm',
    'context_command',
    'context_probe',
  ] as const) {
    if (typeof runtime[key] === 'string') contextManagement[key] = runtime[key];
  }

  return {
    handle,
    role: role.name,
    runtime: runtimeName,
    command,
    args,
    promptContent: role.promptContent || '',
    conventionsContent: options.conventionsContent || '',
    composerRows: runtime.composer_rows,
    contextManagement,
  };
}

export function validateCrew(
  crewName: string,
  bundle?: ConfigBundle
): ResolvedCrew {
  const cfg = bundle || loadConfig();
  const crew = cfg.crews.get(crewName);
  if (!crew) {
    throw new Error(`Crew "${crewName}" not found. Available crews: ${Array.from(cfg.crews.keys()).join(', ')}`);
  }
  if (crew.missingConventionsPath) {
    throw new Error(
      `Crew "${crewName}" references missing conventions file "${crew.conventions}" (expected at ${crew.missingConventionsPath})`
    );
  }

  // 1. 至少 1 个 slot
  if (!crew.slot || crew.slot.length === 0) {
    throw new Error(`Crew "${crewName}" must have at least 1 slot`);
  }

  const handles = new Set<string>();
  const members: ResolvedMember[] = [];

  for (const slot of crew.slot) {
    const member = resolveRoleMember(
      {
        roleName: slot.role,
        handle: slot.handle,
        runtime: slot.runtime,
        args: slot.args,
        conventionsContent: crew.conventionsContent || '',
      },
      cfg
    );

    // 2. handle 唯一
    if (handles.has(member.handle)) {
      throw new Error(`Duplicate handle "${member.handle}" in crew "${crewName}"`);
    }

    handles.add(member.handle);
    members.push(member);
  }

  return {
    name: crew.name,
    description: crew.description,
    conventionsContent: crew.conventionsContent || '',
    members,
  };
}
