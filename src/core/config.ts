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
  queues_input_mid_turn?: boolean;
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
  queuesInputMidTurn?: boolean;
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

  // 1. Defaults directory
  const defaultsDir = findDefaultsDir(options);
  if (defaultsDir) {
    loadDir(defaultsDir, bundle);
  } else {
    // 内置兜底
    bundle.runtimes = {
      pi: { command: 'pi' },
      devin: { command: 'devin' },
      claude: { command: 'claude' },
    };
    bundle.roles.set('planner', {
      name: 'Planner',
      handle: 'planner',
      runtime: 'pi',
      args: ['--model', 'tcuni/gpt-6.1-terra'],
      prompt: 'planner.md',
      promptContent: `你是这个 crew 的 Planner，负责把人的目标变成可验收的轮次，并对最终交付负责。
- 先读 \`crew brief\` 和目标原文；在 \`artifacts/plan.md\` 写下 Goal（人的原话）、Non-goals、Decided、Acceptance、Rounds、Open questions。
- 每轮写 \`artifacts/<轮次>/contract.md\`：单一可衡量的目标、Scope（edit / create / readonly / forbidden）、验收命令与预期输出、report 路径。然后 \`crew msg post --to executor\` 发一行，指向 contract 路径。
- executor 回报后做独立验收：记录基线、核对 scope（readonly 文件按 SHA256）、亲自重跑验收命令、检查红灯证据。通知和状态都不算证据。
- 业务口径不清或需要扩大范围时，用 \`crew ask\` 给人选项和你的建议，然后结束本轮。
- 只有你验收通过后，才向人发完成消息（广播）。`,
    });
    bundle.roles.set('executor', {
      name: 'Executor',
      handle: 'executor',
      runtime: 'devin',
      args: ['--permission-mode', 'dangerous', '--model', 'swe-2', '--respect-workspace-trust', 'false'],
      prompt: 'executor.md',
      promptContent: `你是这个 crew 的 Executor，只在 contract 规定的范围内实施。
- 开工前核对 contract 里的 plan 版本和 Scope；与 plan 冲突时停下，\`crew msg post --to planner\` 说明冲突。
- 行为变更先只写测试并运行，保留因缺少目标行为而失败的红灯，再实现并保存绿灯。
- 完成或阻塞时，把 report 写到 contract 指定的路径（改动、命令、cwd、退出码、证据路径、未完成项），然后 \`crew msg post --to planner --report <路径>\` 发一条结果并结束本轮。
- 需要越界、接口缺失或口径不清时，停下并报告，不自行扩权；不提交、不推送，除非 contract 明确授权。`,
    });
    bundle.crews.set('pair', {
      name: 'pair',
      description: 'Planner 规划与独立验收，Executor 在工单范围内实施',
      conventions: 'pair.md',
      conventionsContent: '这个 crew 是 Planner 与 Executor 的两人循环。crew 消息是协调和验收的记录。Planner 派单，Executor 实施并回报，Planner 独立验收；不通过就收窄下一轮。同一时间同一 cwd 只有一个写入者：Executor 实施期间 Planner 只读。所有改动留在工作区，除非目标明确授权 git 操作。人的消息优先：收到后先回复人，再继续。重活按本机 slot 规则提交，临时文件不放 `/tmp`。',
      slot: [
        { role: 'planner' },
        { role: 'executor' },
      ],
    });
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

  return {
    handle,
    role: role.name,
    runtime: runtimeName,
    command,
    args,
    promptContent: role.promptContent || '',
    conventionsContent: options.conventionsContent || '',
    composerRows: runtime.composer_rows,
    queuesInputMidTurn: runtime.queues_input_mid_turn,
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
