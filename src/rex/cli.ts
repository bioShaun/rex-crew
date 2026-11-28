import { spawn, spawnSync } from 'node:child_process';
import {
  inferPreferredFocusClientId,
  performFocusClientSelection,
  resolveFocusSelection,
  type RexAdapter,
  type NewSessionResult,
  type RunBlockResult,
  type BlockInfo,
  type RexClientInfo,
  type SessionInspectResult,
  type RexSubscription,
  type FocusOutcome,
} from './adapter.js';

/** design §7.1：单次 rex 控制命令的最长阻塞时间；events 长订阅不适用。 */
export const REX_COMMAND_TIMEOUT = 10_000;

/**
 * rex events 订阅断线重连退避（#21，design §7.1）：
 * 首次 1s（与初版固定间隔一致），每次立即失败指数翻倍，封顶 30s；
 * 连接存活 ≥10s 后的断线视为健康连接丢失，退避重置回 1s。
 */
export const REX_EVENTS_RECONNECT_INITIAL_MS = 1_000;
export const REX_EVENTS_RECONNECT_MAX_MS = 30_000;
export const REX_EVENTS_RECONNECT_RESET_AFTER_MS = 10_000;

/**
 * 订阅重连计时所需的最小时钟接口。与 daemon 的 Clock 结构兼容
 * （rex 层不反向依赖 daemon 层）；生产默认用真实定时器，测试注入 FakeClock。
 */
export interface RexSubscriptionClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): any;
  clearTimeout(id: any): void;
}

const systemSubscriptionClock: RexSubscriptionClock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (id) => clearTimeout(id),
};

export interface CliRexAdapterOptions {
  /** events 订阅重连计时；缺省用真实定时器 */
  clock?: RexSubscriptionClock;
  /** 子进程创建实现；缺省 node:child_process spawn。仅测试注入。 */
  spawnImpl?: typeof spawn;
}

export function formatKillBlockArgs(session: string, blockId: string): string[] {
  return ['block', 'close', '-s', session, blockId];
}

export function parseClientsJson(raw: string): RexClientInfo[] {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rawList = Array.isArray(parsed) ? parsed : parsed?.clients || [];
  return rawList.map((c: any) => {
    const rawIds = c.session_ids ?? c.attached_session_ids ?? c.attachedSessionIds;
    const attachedSessionIds: string[] = Array.isArray(rawIds)
      ? rawIds
      : (c.attached_session_id || c.attachedSessionId)
        ? [c.attached_session_id || c.attachedSessionId]
        : [];
    const attachedSessionId =
      c.attached_session_id || c.attachedSessionId || attachedSessionIds[0];
    const kind = c.info?.kind || c.kind || '';
    const clientId = c.client_id || c.id || c.clientId || '';
    const clientName = c.info?.client_name || c.info?.name || c.name;
    return {
      clientId,
      kind,
      attachedSessionId,
      attachedSessionIds,
      ...(clientName ? { clientName } : {}),
    };
  });
}

export function formatFocusClientArgs(
  clientId: string,
  action: string,
  params?: Record<string, string>
): string[] {
  const paramArgs = Object.entries(params || {}).map(([k, v]) => `${k}=${v}`);
  return ['-C', clientId, 'do', action, ...paramArgs];
}

function extractOwner(raw: any): string | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') return raw.client_id || raw.id || raw.clientId;
  return undefined;
}

export class CliRexAdapter implements RexAdapter {
  private rexBin: string;
  private commandTimeout: number;
  private subscriptionClock: RexSubscriptionClock;
  private spawnImpl: typeof spawn;
  public lastFocusOutcome?: FocusOutcome;

  constructor(
    rexBin = 'rex',
    commandTimeout = REX_COMMAND_TIMEOUT,
    options: CliRexAdapterOptions = {}
  ) {
    this.rexBin = rexBin;
    this.commandTimeout = commandTimeout;
    this.subscriptionClock = options.clock || systemSubscriptionClock;
    this.spawnImpl = options.spawnImpl || spawn;
  }

  private run(args: string[], input?: string): string {
    const res = spawnSync(this.rexBin, args, {
      encoding: 'utf-8',
      input,
      maxBuffer: 10 * 1024 * 1024,
      timeout: this.commandTimeout,
    });

    if (res.error) {
      throw new Error(`Failed to execute rex: ${res.error.message}`);
    }

    if (res.status !== 0) {
      const errOut = (res.stderr || res.stdout || '').trim();
      if (errOut.includes('failed to connect') || errOut.includes('server unreachable')) {
        const err = new Error(`Rex server unreachable: ${errOut}`);
        (err as any).exitCode = 3;
        throw err;
      }
      throw new Error(`rex ${args[0]} failed (exit ${res.status}): ${errOut}`);
    }

    return res.stdout || '';
  }

  private prependEnv(command: string[], env?: Record<string, string>): string[] {
    if (!env || Object.keys(env).length === 0) {
      return command;
    }
    const entries = Object.entries(env).map(([k, v]) => `${k}=${v}`);
    return ['env', ...entries, ...command];
  }

  formatRunArgs(session: string, options: {
    label?: string;
    focus?: boolean;
    cwd?: string;
    env?: Record<string, string>;
    command: string[];
    keepOpen?: boolean;
  }): string[] {
    const args: string[] = ['run', '-s', session];

    if (options.label) {
      args.push('--label', options.label);
    }
    if (options.focus !== undefined) {
      args.push(`--focus=${options.focus}`);
    }
    if (options.cwd) {
      args.push('-c', options.cwd);
    }
    if (options.keepOpen) {
      args.push('--keep-open');
    }
    args.push('--json');
    args.push('--', ...this.prependEnv(options.command, options.env));

    return args;
  }

  async newSession(label: string, options: {
    window?: string;
    cwd?: string;
    env?: Record<string, string>;
    command: string[];
    keepOpen?: boolean;
  }): Promise<NewSessionResult> {
    const args = ['new', label];
    if (options.window) {
      args.push('--window', options.window);
    }
    if (options.cwd) {
      args.push('-c', options.cwd);
    }
    if (options.keepOpen) {
      args.push('--keep-open');
    }
    args.push('--json');
    args.push('--', ...this.prependEnv(options.command, options.env));

    const out = this.run(args);
    const parsed = JSON.parse(out);

    const sessionId = parsed.session_id;
    const initialWin = parsed.initial_windows?.[0];
    const windowId = initialWin?.window_id || '';
    const blockId = initialWin?.block_ids?.[0] || '';

    return { sessionId, windowId, blockId };
  }

  async runBlock(session: string, options: {
    label?: string;
    focus?: boolean;
    cwd?: string;
    env?: Record<string, string>;
    command: string[];
    keepOpen?: boolean;
  }): Promise<RunBlockResult> {
    const args = this.formatRunArgs(session, options);
    const out = this.run(args);
    const parsed = JSON.parse(out);

    const windowId = parsed.window_id;
    const blockId = parsed.block_ids?.[0] || '';

    return { blockId, windowId };
  }

  async listBlocks(session: string): Promise<BlockInfo[]> {
    const out = this.run(['block', 'ls', '-s', session, '--json']);
    const parsed = JSON.parse(out);
    return (parsed.blocks || []).map((b: any) => ({
      blockId: b.block_id,
      label: b.label || '',
      windowId: b.window_id,
      flavor: b.flavor,
    }));
  }

  async inspectSession(session: string): Promise<SessionInspectResult> {
    const out = this.run(['session', 'inspect', session, '--json']);
    const parsed = JSON.parse(out);

    const windows = (parsed.windows || []).map((w: any) => {
      const blocks: BlockInfo[] = [];
      for (const layer of w.layers || []) {
        for (const b of layer.blocks || []) {
          blocks.push({
            blockId: b.block_id,
            label: b.label || '',
            windowId: w.window_id,
            flavor: b.flavor,
            owner: extractOwner(b.owner),
          });
        }
      }
      return {
        windowId: w.window_id,
        label: w.label,
        focusedBlockId: w.focused_block_id,
        blocks,
      };
    });

    return {
      sessionId: parsed.session_id || session,
      label: parsed.label || session,
      windows,
    };
  }

  async callBlock(session: string, blockId: string, method: string, params?: any): Promise<any> {
    const args = ['block', 'call', '-s', session, '-b', blockId, method];
    let input: string | undefined;
    if (params !== undefined) {
      input = typeof params === 'string' ? params : JSON.stringify(params);
      args.push('-');
    }
    const out = this.run(args, input);
    try {
      return JSON.parse(out);
    } catch {
      return out;
    }
  }

  async capture(session: string, blockId?: string, options?: { trim?: boolean }): Promise<string> {
    const args = ['capture', '-s', session];
    if (blockId) {
      args.push('-b', blockId);
    }
    if (options?.trim) {
      args.push('--trim');
    }
    return this.run(args);
  }

  async sendText(session: string, blockId: string | undefined, text: string): Promise<void> {
    const args = ['send', '-s', session];
    if (blockId) {
      args.push('-b', blockId);
    }
    args.push(text);
    this.run(args);
  }

  async sendKey(session: string, blockId: string | undefined, key: string): Promise<void> {
    const args = ['send-key', '-s', session];
    if (blockId) {
      args.push('-b', blockId);
    }
    args.push(key);
    this.run(args);
  }

  async focus(session: string, target?: string): Promise<void> {
    const args = ['focus', '-s', session];
    if (target) {
      args.push(target);
    }
    this.run(args);

    if (!target) {
      this.lastFocusOutcome = { sessionFocused: true, clientSelected: false };
      return;
    }

    let inspect: SessionInspectResult;
    try {
      inspect = await this.inspectSession(session);
    } catch {
      this.lastFocusOutcome = { sessionFocused: true, clientSelected: false, reason: 'inspect_failed' };
      return;
    }

    let clients: RexClientInfo[] = [];
    try {
      clients = await this.listClients();
    } catch {
      this.lastFocusOutcome = { sessionFocused: true, clientSelected: false, reason: 'list_clients_failed' };
      return;
    }

    const preferredClientId = await inferPreferredFocusClientId(this);
    const selection = resolveFocusSelection(inspect, clients, target, { preferredClientId });
    this.lastFocusOutcome = selection.outcome;

    const selectedClientId = await performFocusClientSelection(selection, (clientId, action, params) =>
      this.performClientAction(clientId, action, params)
    );
    if (selectedClientId) {
      this.lastFocusOutcome = {
        sessionFocused: true,
        clientSelected: true,
        selectedClientId,
      };
    }
  }

  async listClients(): Promise<RexClientInfo[]> {
    const out = this.run(['client', 'ls', '--json']);
    return parseClientsJson(out);
  }

  async killBlock(session: string, blockId: string): Promise<void> {
    this.run(formatKillBlockArgs(session, blockId));
  }

  async performClientAction(
    clientId: string,
    action: string,
    params?: Record<string, string>
  ): Promise<void> {
    const args = formatFocusClientArgs(clientId, action, params);
    this.run(args);
  }

  async killSession(session: string): Promise<void> {
    this.run(['kill', session]);
  }

  async listSessions(): Promise<Array<{ sessionId: string; label: string }>> {
    const out = this.run(['ls', '--json']);
    const parsed = JSON.parse(out);
    return (parsed.sessions || []).map((s: any) => ({
      sessionId: s.session_id,
      label: s.label || '',
    }));
  }

  subscribeEvents(
    session: string,
    onEvent: (event: any) => void,
    onError?: (err: any) => void
  ): RexSubscription {
    const clock = this.subscriptionClock;
    let killed = false;
    let child: ReturnType<typeof spawn> | null = null;
    let buf = '';
    let reconnectAttempt = 0;
    let reconnectTimer: any = null;
    let spawnedAt = 0;

    const startProcess = () => {
      if (killed) return;
      spawnedAt = clock.now();
      child = this.spawnImpl(this.rexBin, ['events', '-s', session, '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      child.stdout?.on('data', (data: Buffer) => {
        buf += data.toString('utf-8');
        let nlIdx: number;
        while ((nlIdx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nlIdx).trim();
          buf = buf.slice(nlIdx + 1);
          if (line) {
            try {
              const parsed = JSON.parse(line);
              onEvent(parsed);
            } catch {}
          }
        }
      });

      child.stderr?.on('data', () => {});

      child.on('error', (err) => {
        if (!killed) {
          onError?.(err);
        }
      });

      child.on('exit', () => {
        if (killed) return;
        // 断线自动重连 (§7.1)，capped exponential backoff (#21)：
        // rex server 不可达时 rex events 会立即退出，固定 1s 间隔的重连
        // 会形成永不停止的热循环；改为 1s 起步指数翻倍、30s 封顶。
        // 存活 ≥10s 的连接说明 rex 曾经正常工作，断线后从 1s 重新算起。
        if (clock.now() - spawnedAt >= REX_EVENTS_RECONNECT_RESET_AFTER_MS) {
          reconnectAttempt = 0;
        }
        const delay = Math.min(
          REX_EVENTS_RECONNECT_MAX_MS,
          REX_EVENTS_RECONNECT_INITIAL_MS * 2 ** reconnectAttempt
        );
        reconnectAttempt++;
        reconnectTimer = clock.setTimeout(() => {
          reconnectTimer = null;
          startProcess();
        }, delay);
      });
    };

    startProcess();

    return {
      unsubscribe: () => {
        killed = true;
        if (reconnectTimer !== null) {
          clock.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (child) {
          child.kill('SIGTERM');
        }
      },
    };
  }
}
