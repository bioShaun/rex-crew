import * as path from 'node:path';

/**
 * crew 自举（design §6/§10，review-decisions D2/#2/N2）。
 *
 * 两种运行模式：
 * - 编译二进制（`bun build --compile` 产物）：入口在 Bun 虚拟文件系统内
 *   （POSIX 为 `/$bunfs/root/...`，Windows 为 `<盘符>:\~BUN\...`），
 *   `process.execPath` 是二进制本身。console/daemon 直接用 execPath 自举，
 *   并把 `dirname(execPath)` 前置到子进程 PATH —— 二进制文件名即 `crew`，
 *   因此成员块内可以直接运行 `crew msg read` 等命令，即使宿主 PATH 中没有 crew。
 * - 源码模式（`bun src/cli/main.ts`）：无法自举，仍要求 `crew` 在 PATH 中；
 *   `mission start` 在创建 mission 目录之前用 `Bun.which('crew')` fail-fast。
 */

export interface CrewBootstrap {
  mode: 'compiled' | 'source';
  /** console/daemon 命令的 argv0（编译模式为 execPath 绝对路径，源码模式为 'crew'） */
  crewCommand: string;
  /** 注入子进程（console/daemon/成员 block）env 的 PATH */
  childPath: string;
}

export interface CrewBootstrapInput {
  /** 覆盖编译模式检测；缺省按当前进程自动检测 */
  compiled?: boolean;
  /** 覆盖二进制路径；缺省 process.execPath */
  execPath?: string;
  /** 覆盖基准 PATH；缺省 process.env.PATH。传空串表示无 PATH */
  pathEnv?: string;
}

export class CrewBootstrapError extends Error {
  readonly exitCode = 1;
  constructor(message: string) {
    super(message);
    this.name = 'CrewBootstrapError';
  }
}

/**
 * 判断当前是否运行在 `bun build --compile` 产物内。
 * 可靠信号：编译产物的入口脚本路径在 Bun 虚拟文件系统中（`/$bunfs/` 或 `~BUN`），
 * 而 `bun src/cli/main.ts` 源码模式下 `Bun.main` 是真实脚本路径。
 * （本项目仅支持 Linux；Windows 前缀检查只是顺带，不产生额外维护成本。）
 */
export function isCompiledBinary(): boolean {
  const main = Bun.main;
  return main.startsWith('/$bunfs/') || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
}

/**
 * 解析 crew 自举方式。源码模式且 PATH 中无 crew 时抛 CrewBootstrapError（exitCode 1）——
 * 调用方（startMission / addRoleToMission）在创建任何 mission 产物之前调用本函数，
 * 保证 fail-fast 不留下半成品。
 */
export function resolveCrewBootstrap(input?: CrewBootstrapInput): CrewBootstrap {
  const compiled = input?.compiled ?? isCompiledBinary();
  const execPath = input?.execPath ?? process.execPath;
  const pathEnv = input?.pathEnv ?? process.env.PATH;

  if (compiled) {
    const binDir = path.dirname(execPath);
    const childPath = pathEnv ? `${binDir}${path.delimiter}${pathEnv}` : binDir;
    return { mode: 'compiled', crewCommand: execPath, childPath };
  }

  // 源码模式：console/daemon/成员都依赖 PATH 中的 crew，必须在创建 mission 前确认它存在
  if (!Bun.which('crew', { PATH: pathEnv ?? '' })) {
    throw new CrewBootstrapError(
      'crew executable not found in PATH. Running from source (bun src/cli/main.ts) requires `crew` in PATH: ' +
        'build it with `bun run build` and add the output directory to PATH, or run the compiled binary directly.'
    );
  }

  // crew 已在 PATH 中，其子进程原样继承即可解析到 crew，无需前置
  return { mode: 'source', crewCommand: 'crew', childPath: pathEnv ?? '' };
}
