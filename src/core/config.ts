import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface RoleConfig {
  name: string;
  handle: string;
  runtime: string;
  args?: string[];
  prompt: string;
  promptContent?: string;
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
  slot: CrewSlot[];
  sourceDir?: string;
}

export interface RuntimeConfig {
  command: string;
  composer_rows?: number;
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
          if (parsed.prompt) {
            const promptPath = path.resolve(rolesDir, parsed.prompt);
            if (fs.existsSync(promptPath)) {
              promptContent = fs.readFileSync(promptPath, 'utf-8');
            }
          }
          bundle.roles.set(roleName, {
            ...parsed,
            promptContent,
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
          if (parsed.conventions) {
            const convPath = path.resolve(crewsDir, parsed.conventions);
            if (fs.existsSync(convPath)) {
              conventionsContent = fs.readFileSync(convPath, 'utf-8');
            }
          }
          bundle.crews.set(crewName, {
            ...parsed,
            conventionsContent,
            sourceDir: crewsDir,
          });
        } catch (err) {
          console.error(`Warning: Failed to parse crew ${tomlPath}:`, err);
        }
      }
    }
  }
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

  // 1. Defaults directory
  const defaultsDir =
    options?.defaultsDir ||
    path.resolve(import.meta.dir, '../../defaults');
  loadDir(defaultsDir, bundle);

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

export function validateCrew(
  crewName: string,
  bundle?: ConfigBundle
): ResolvedCrew {
  const cfg = bundle || loadConfig();
  const crew = cfg.crews.get(crewName);
  if (!crew) {
    throw new Error(`Crew "${crewName}" not found. Available crews: ${Array.from(cfg.crews.keys()).join(', ')}`);
  }

  // 1. 至少 1 个 slot
  if (!crew.slot || crew.slot.length === 0) {
    throw new Error(`Crew "${crewName}" must have at least 1 slot`);
  }

  const handles = new Set<string>();
  const members: ResolvedMember[] = [];
  const reservedWords = ['human', 'all', 'crew'];

  for (const slot of crew.slot) {
    // 5. role 可解析
    const role = cfg.roles.get(slot.role);
    if (!role) {
      throw new Error(`Role "${slot.role}" not found for slot "${slot.handle || slot.role}"`);
    }

    // Determine handle (slot overrides role)
    const handle = slot.handle || role.handle;

    // 2. handle 唯一
    if (handles.has(handle)) {
      throw new Error(`Duplicate handle "${handle}" in crew "${crewName}"`);
    }
    handles.add(handle);

    // 3. handle 合法
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(handle)) {
      throw new Error(`Invalid handle "${handle}": must match ^[a-z0-9][a-z0-9_-]*$`);
    }

    // 4. handle 不用保留字
    if (reservedWords.includes(handle)) {
      throw new Error(`Handle "${handle}" is a reserved word (reserved: ${reservedWords.join(', ')})`);
    }

    // Determine runtime (slot overrides role)
    const runtimeName = slot.runtime || role.runtime;
    const runtime = cfg.runtimes[runtimeName];
    // 6. runtime 可解析
    if (!runtime) {
      throw new Error(`Runtime "${runtimeName}" not found for slot "${handle}"`);
    }

    // 7. runtime 命令在 PATH 中
    const command = runtime.command;
    if (!Bun.which(command)) {
      throw new Error(`Runtime command "${command}" for runtime "${runtimeName}" not found in PATH`);
    }

    const args = slot.args !== undefined ? slot.args : (role.args || []);

    members.push({
      handle,
      role: role.name,
      runtime: runtimeName,
      command,
      args,
      promptContent: role.promptContent || '',
      conventionsContent: crew.conventionsContent || '',
    });
  }

  return {
    name: crew.name,
    description: crew.description,
    conventionsContent: crew.conventionsContent || '',
    members,
  };
}
