import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  loadConfig,
  validateCrew,
  resolveRoleMember,
  type ResolvedCrew,
  type ResolvedMember,
} from './config.js';
import {
  appendEvent,
  readEvents,
  type CrewEvent,
  type MessageEvent,
  type QuestionEvent,
  type AnswerEvent,
} from './events.js';
import {
  resolveCrewBootstrap,
  type CrewBootstrap,
  type CrewBootstrapInput,
} from './bootstrap.js';
import type { RexAdapter, NewSessionResult } from '../rex/adapter.js';
import { formatKillBlockArgs } from '../rex/cli.js';

export class CrewCliError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number = 1
  ) {
    super(message);
    this.name = 'CrewCliError';
  }
}

export function buildMemberBriefContent(params: {
  member: Pick<ResolvedMember, 'handle' | 'role' | 'runtime' | 'promptContent'>;
  crewName: string;
  conventionsContent: string;
  rosterSummary: string;
  goal: string;
  missionDir: string;
  artifactsDir: string;
  task?: string;
}): string {
  const parts = [
    `# Role: ${params.member.role} (@${params.member.handle})`,
    params.member.promptContent.trim(),
    '',
    `# Conventions: ${params.crewName}`,
    params.conventionsContent.trim(),
    '',
    '# Roster',
    params.rosterSummary,
    '',
    '# Goal',
    params.goal.trim(),
    '',
    '# Paths',
    `Mission dir: ${params.missionDir}`,
    `Artifacts: ${params.artifactsDir}`,
    `CREW_ARTIFACTS: ${params.artifactsDir}`,
    '',
  ];

  if (params.task?.trim()) {
    parts.push('# Task', params.task.trim(), '');
  }

  parts.push(
    '# Protocol',
    '1. 看到 `[crew] ... run: crew msg read` 就运行 `crew msg read`。',
    '2. 只有通过 `crew msg post` 发出的消息才会被人和其他成员在控制台看到；直接输出在终端里的文本人和其他成员看不到，因此回复人或向队友发消息时必须调用 `crew msg post`（向队友可用 `--to <handle>`，回复人用广播 `crew msg post "..."` 或 `--to human`）。',
    '3. 完成一项任务或别人在等的交接时，用 `crew msg post` 发一条结果：做了什么、关键验证、还需要谁做什么，然后结束本轮。',
    '4. 在等队友且没有独立工作时，直接结束本轮；daemon 会在有新消息时唤醒你。',
    '5. 只发有内容的消息；"收到""待命"这类回执由 `msg read` 的确认替代。',
    '6. 要人做决定用 `crew ask`；不要冒充其他成员。',
    ''
  );

  return parts.join('\n');
}

export interface MissionContext {
  id: string;
  title: string;
  cwd: string;
  missionDir: string;
  eventsPath: string;
  rosterPath: string;
  missionJsonPath: string;
  goalPath: string;
  daemonLockPath: string;
  membersDir: string;
  artifactsDir: string;
}

export function generateMissionId(title?: string): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const slug = (title || 'mission')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 16) || 'mission';
  return `${yyyy}${mm}${dd}-${hh}${min}-${slug}`;
}

export function allocateUniqueMissionId(title: string | undefined, crewHome: string): string {
  const base = generateMissionId(title);
  const missionsDir = path.join(crewHome, 'missions');
  fs.mkdirSync(missionsDir, { recursive: true });

  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    try {
      fs.mkdirSync(path.join(missionsDir, candidate));
      return candidate;
    } catch (err: any) {
      if (err?.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`Unable to allocate unique mission id for "${base}"`);
}


function ensureCrewHomeGitExcluded(cwd: string, crewHome: string): void {
  try {
    const rootRes = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8' });
    if (rootRes.status !== 0) return;
    const repoRoot = rootRes.stdout.trim();
    if (!repoRoot) return;

    const rel = path.relative(repoRoot, crewHome);
    if (!rel || rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return;

    const gitDirRes = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-dir'], { encoding: 'utf-8' });
    if (gitDirRes.status !== 0) return;
    const gitDirRaw = gitDirRes.stdout.trim();
    if (!gitDirRaw) return;
    const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(repoRoot, gitDirRaw);
    const infoDir = path.join(gitDir, 'info');
    const excludePath = path.join(infoDir, 'exclude');
    const relPosix = rel.split(path.sep).join('/');
    const pattern = relPosix + '/';
    const ignoreRes = spawnSync('git', ['-C', cwd, 'check-ignore', '-q', relPosix], { encoding: 'utf-8' });
    if (ignoreRes.status === 0) return;

    fs.mkdirSync(infoDir, { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : '';
    if (!existing.split(/\r?\n/).includes(pattern)) {
      fs.appendFileSync(excludePath, (existing && !existing.endsWith('\n') ? '\n' : '') + pattern + '\n');
    }
  } catch {
    // Git metadata is a convenience integration; mission creation must not depend on it.
  }
}

export function createMissionDir(options: {
  id?: string;
  title: string;
  crewName: string;
  goal: string;
  cwd?: string;
  crewHome?: string;
  rexSessionId?: string;
  skipMemberJoinedEvents?: boolean;
  resolvedCrew?: ResolvedCrew;
}): MissionContext {
  // mission.json 中的 cwd 是后续 findMission/add-role/daemon 的事实来源（N1），
  // 因此创建时统一存绝对路径，避免相对路径在跨 cwd 复用 CREW_HOME 时失真。
  const cwd = path.resolve(options.cwd || process.cwd());
  const crewHome = options.crewHome || process.env.CREW_HOME || path.join(cwd, '.crew');
  const resolvedCrew = options.resolvedCrew || validateCrew(options.crewName, loadConfig({ cwd }));
  const id = options.id || allocateUniqueMissionId(options.title, crewHome);
  const missionDir = path.join(crewHome, 'missions', id);
  if (options.id && fs.existsSync(missionDir)) {
    throw new Error(`Mission directory already exists for id "${id}": ${missionDir}`);
  }

  const membersDir = path.join(missionDir, 'members');
  const artifactsDir = path.join(missionDir, 'artifacts');
  fs.mkdirSync(membersDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  ensureCrewHomeGitExcluded(cwd, crewHome);

  const eventsPath = path.join(missionDir, 'events.ndjson');
  const rosterPath = path.join(missionDir, 'roster.json');
  const missionJsonPath = path.join(missionDir, 'mission.json');
  const goalPath = path.join(missionDir, 'goal.md');
  const daemonLockPath = path.join(missionDir, 'daemon.lock');

  // Write goal.md
  fs.writeFileSync(goalPath, options.goal);

  // Write daemon.lock
  fs.writeFileSync(daemonLockPath, '');

  // Write initial events: mission_started
  appendEvent(eventsPath, {
    type: 'mission_started',
    title: options.title,
    crew: options.crewName,
    goal_path: goalPath,
  });

  const rosterMembers: any[] = [];

  if (!options.skipMemberJoinedEvents) {
    // For each member, append member_joined and record joined_seq
    for (const m of resolvedCrew.members) {
      const joinedEvent = appendEvent(eventsPath, {
        type: 'member_joined',
        handle: m.handle,
        role: m.role,
        runtime: m.runtime,
        block_id: '',
      });

      rosterMembers.push({
        handle: m.handle,
        role: m.role,
        runtime: m.runtime,
        command: m.command,
        args: m.args,
        block_id: '',
        window_id: '',
        joined_seq: joinedEvent.seq,
      });
    }
  }

  // Write roster.json / mission.json via atomic replacement. JSON files are read
  // concurrently by console/daemon/CLI; a failed or interrupted write must never
  // expose a half-written object (B6/#16).
  writeJsonAtomic(rosterPath, { members: rosterMembers });

  writeJsonAtomic(missionJsonPath, {
    id,
    title: options.title,
    cwd,
    crew: resolvedCrew,
    rex_session_id: options.rexSessionId || '',
    created_at: new Date().toISOString(),
  });

  // Write members/<handle>/brief.md for each member
  const rosterSummary = formatRosterSummary(resolvedCrew.members);

  for (const m of resolvedCrew.members) {
    const memberBriefDir = path.join(membersDir, m.handle);
    fs.mkdirSync(memberBriefDir, { recursive: true });
    const briefContent = buildMemberBriefContent({
      member: m,
      crewName: resolvedCrew.name,
      conventionsContent: resolvedCrew.conventionsContent || '',
      rosterSummary,
      goal: options.goal,
      missionDir,
      artifactsDir,
    });

    fs.writeFileSync(path.join(memberBriefDir, 'brief.md'), briefContent);
  }

  return {
    id,
    title: options.title,
    cwd,
    missionDir,
    eventsPath,
    rosterPath,
    missionJsonPath,
    goalPath,
    daemonLockPath,
    membersDir,
    artifactsDir,
  };
}

export function findMission(options?: {
  missionId?: string;
  crewHome?: string;
  cwd?: string;
}): MissionContext & { rexSessionId: string } {
  const callerCwd = options?.cwd || process.cwd();
  const crewHome = options?.crewHome || process.env.CREW_HOME || path.join(callerCwd, '.crew');
  const missionsDir = path.join(crewHome, 'missions');

  let id = options?.missionId || process.env.CREW_MISSION;

  if (!id) {
    if (!fs.existsSync(missionsDir)) {
      throw new CrewCliError(`No missions found in ${missionsDir}`, 2);
    }
    const entries = fs.readdirSync(missionsDir).sort().reverse();
    if (entries.length === 0) {
      throw new CrewCliError(`No missions found in ${missionsDir}`, 2);
    }
    id = entries[0];
  }

  const missionDir = path.join(missionsDir, id);
  if (!fs.existsSync(missionDir)) {
    throw new CrewCliError(`Mission not found: ${id} at ${missionDir}`, 2);
  }

  const missionJsonPath = path.join(missionDir, 'mission.json');
  let title = id;
  let missionCwd: string | undefined;
  let rexSessionId = '';
  if (fs.existsSync(missionJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(missionJsonPath, 'utf-8'));
      if (parsed.title) title = parsed.title;
      if (typeof parsed.cwd === 'string' && parsed.cwd.length > 0) {
        missionCwd = parsed.cwd;
      }
      if (typeof parsed.rex_session_id === 'string') rexSessionId = parsed.rex_session_id;
    } catch {}
  }

  return {
    id,
    title,
    // N1：mission 的工作区以 mission.json 为准。调用者可能从另一个 cwd
    // 通过共享 CREW_HOME 操作该 mission；add-role/daemon/TUI 都依赖这个
    // cwd 做配置查找和 Rex block 启动目录。
    cwd: missionCwd || callerCwd,
    rexSessionId,
    missionDir,
    eventsPath: path.join(missionDir, 'events.ndjson'),
    rosterPath: path.join(missionDir, 'roster.json'),
    missionJsonPath,
    goalPath: path.join(missionDir, 'goal.md'),
    daemonLockPath: path.join(missionDir, 'daemon.lock'),
    membersDir: path.join(missionDir, 'members'),
    artifactsDir: path.join(missionDir, 'artifacts'),
  };
}

export interface StartMissionOptions {
  id?: string;
  title: string;
  crewName: string;
  goal: string;
  cwd?: string;
  crewHome?: string;
  /** 覆盖 crew 自举检测输入（测试/嵌入用）；缺省按当前进程自动检测（design §6/§10，D2） */
  bootstrapInput?: CrewBootstrapInput;
}

export interface StartMissionResult {
  context: MissionContext;
  sessionLabel: string;
  sessionId: string;
}

export async function startMission(
  options: StartMissionOptions,
  rex: RexAdapter
): Promise<StartMissionResult> {
  const cwd = path.resolve(options.cwd || process.cwd());
  const crewHome = options.crewHome || process.env.CREW_HOME || path.join(cwd, '.crew');

  // 0. 解析 crew 自举方式（design §6/§10，D2）：编译二进制用 process.execPath 自举
  // console/daemon 并把其目录前置到子进程 PATH；源码模式要求 crew 在 PATH。
  // 必须在创建任何 mission 产物之前完成，源码模式缺 crew 时 fail-fast 不留半成品。
  const bootstrap = resolveCrewBootstrap(options.bootstrapInput);

  // 1. 校验 crew
  const resolvedCrew = validateCrew(options.crewName, loadConfig({ cwd }));

  // 2. 建目录，写 mission.json、goal.md、各成员 brief.md
  const context = createMissionDir({
    id: options.id,
    title: options.title,
    crewName: options.crewName,
    goal: options.goal,
    cwd,
    crewHome,
    skipMemberJoinedEvents: true,
    resolvedCrew,
  });
  const id = context.id;
  const sessionLabel = `crew-${id}`;

  let sessionRes: NewSessionResult | undefined;
  try {
    // 3. rex new crew-<id> --window console -c <cwd> -- <crewCommand> tui <id>
    //    编译模式下 crewCommand 为 process.execPath 绝对路径，不依赖 PATH 查找
    sessionRes = await rex.newSession(sessionLabel, {
      window: 'console',
      cwd,
      env: {
        CREW_HOME: crewHome,
        CREW_MISSION: id,
        PATH: bootstrap.childPath,
      },
      command: [bootstrap.crewCommand, 'tui', id],
    });
    const sessionTarget = sessionRes.sessionId || sessionLabel;

    // 4. rex run -s <session> --label crewd --focus=false -- <crewCommand> daemon <id>
    await rex.runBlock(sessionTarget, {
      label: 'crewd',
      focus: false,
      cwd,
      env: {
        CREW_HOME: crewHome,
        CREW_MISSION: id,
        PATH: bootstrap.childPath,
      },
      command: [bootstrap.crewCommand, 'daemon', id],
    });

    // 5. 对每个 slot 执行 rex run -s <session> --label <handle> --focus=false -c <cwd> -- env CREW_...=... <command> <args...>
    const rosterMembers: any[] = [];
    for (const m of resolvedCrew.members) {
      const env = buildMemberBlockEnv(crewHome, id, m.handle, bootstrap);

      const blockRes = await rex.runBlock(sessionTarget, {
        label: m.handle,
        focus: false,
        cwd,
        env,
        command: [m.command, ...m.args],
      });

      const joinedEvent = appendEvent(context.eventsPath, {
        type: 'member_joined',
        handle: m.handle,
        role: m.role,
        runtime: m.runtime,
        block_id: blockRes.blockId,
      });

      rosterMembers.push({
        handle: m.handle,
        role: m.role,
        runtime: m.runtime,
        command: m.command,
        args: m.args,
        block_id: blockRes.blockId,
        window_id: blockRes.windowId || '',
        joined_seq: joinedEvent.seq,
        composer_rows: m.composerRows,
        context_management: m.contextManagement,
      });
    }

    // 更新 roster.json
    writeJsonAtomic(context.rosterPath, { members: rosterMembers });

    // 更新 mission.json 中的 rex_session_id
    const missionJson = JSON.parse(fs.readFileSync(context.missionJsonPath, 'utf-8'));
    missionJson.rex_session_id = sessionRes.sessionId;
    writeJsonAtomic(context.missionJsonPath, missionJson);

  } catch (err) {
    if (sessionRes) {
      try {
        await rex.killSession(sessionRes.sessionId || sessionLabel);
      } catch {}
    }
    // D11/#17：mission start 失败不保留半成品 mission。context 只有在本函数
    // 成功创建新目录后才会存在；显式 id 撞已有目录会在 createMissionDir 阶段
    // 直接抛出，不进入这个 catch，因此不会误删用户已有目录。
    try {
      fs.rmSync(context.missionDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }

  return {
    context,
    sessionLabel,
    sessionId: sessionRes!.sessionId,
  };
}

export interface MissionSummary {
  id: string;
  title: string;
  cwd: string;
  crew: string;
  createdAt: string;
  rexSessionId: string;
  status: 'active' | 'ended' | 'unknown';
}


function processCwd(info: any): string | undefined {
  const cwd = info?.child?.cwd || info?.foreground?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : undefined;
}

async function discoverActiveMissionFromSession(
  rex: RexAdapter,
  session: { sessionId: string; label: string }
): Promise<MissionSummary | undefined> {
  if (!session.label.startsWith('crew-')) return undefined;
  const id = session.label.slice('crew-'.length);
  if (!id) return undefined;

  try {
    const inspect = await rex.inspectSession(session.sessionId);
    const blocks = inspect.windows.flatMap((w) => w.blocks || []);
    const crewd = blocks.find((b) => b.label === 'crewd');
    if (!crewd) return undefined;
    const ordered = [crewd, ...blocks.filter((b) => b.blockId !== crewd.blockId)];

    let firstCwd: string | undefined;
    for (const block of ordered) {
      try {
        const proc = await rex.callBlock(session.sessionId, block.blockId, 'process');
        const blockCwd = processCwd(proc);
        if (!blockCwd) continue;
        firstCwd ||= blockCwd;
        const missionJsonPath = path.join(blockCwd, '.crew', 'missions', id, 'mission.json');
        if (!fs.existsSync(missionJsonPath)) continue;
        const data = JSON.parse(fs.readFileSync(missionJsonPath, 'utf-8'));
        return {
          id,
          title: data.title || id,
          cwd: data.cwd || blockCwd,
          crew: data.crew?.name || '',
          createdAt: data.created_at || '',
          rexSessionId: data.rex_session_id || session.sessionId,
          status: 'active',
        };
      } catch {
        // Try the next block; process inspection is best-effort discovery.
      }
    }

    return {
      id,
      title: id,
      cwd: firstCwd || '',
      crew: '',
      createdAt: '',
      rexSessionId: session.sessionId,
      status: 'active',
    };
  } catch {
    return undefined;
  }
}

export async function listMissions(options?: {
  crewHome?: string;
  cwd?: string;
  rex?: RexAdapter;
  /** Rex 状态探针失败时回调；本地 mission 数据仍照常返回（D7） */
  onRexError?: (error: unknown) => void;
}): Promise<MissionSummary[]> {
  const cwd = options?.cwd || process.cwd();
  const crewHome = options?.crewHome || process.env.CREW_HOME || path.join(cwd, '.crew');
  const missionsDir = path.join(crewHome, 'missions');

  let activeSessions: { ids: Set<string>; labels: Set<string> } | undefined;
  let rexSessions: Array<{ sessionId: string; label: string }> | undefined;
  if (options?.rex) {
    try {
      rexSessions = await options.rex.listSessions();
      activeSessions = {
        ids: new Set(rexSessions.map((s) => s.sessionId)),
        labels: new Set(rexSessions.map((s) => s.label)),
      };
    } catch (err) {
      options?.onRexError?.(err);
    }
  }

  const result: MissionSummary[] = [];
  const entries = fs.existsSync(missionsDir) ? fs.readdirSync(missionsDir).sort().reverse() : [];

  for (const id of entries) {
    const mDir = path.join(missionsDir, id);
    const jsonPath = path.join(mDir, 'mission.json');
    if (!fs.existsSync(jsonPath)) continue;

    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
      const rexSessionId = data.rex_session_id || '';
      let status: 'active' | 'ended' | 'unknown' = 'unknown';
      if (activeSessions) {
        const isActive = rexSessionId
          ? activeSessions.ids.has(rexSessionId)
          : activeSessions.labels.has(`crew-${id}`);
        status = isActive ? 'active' : 'ended';
      }

      result.push({
        id,
        title: data.title || id,
        cwd: data.cwd || cwd,
        crew: data.crew?.name || '',
        createdAt: data.created_at || '',
        rexSessionId,
        status,
      });
    } catch {}
  }

  if (options?.rex && rexSessions) {
    for (const session of rexSessions) {
      const discovered = await discoverActiveMissionFromSession(options.rex, session);
      if (!discovered) continue;
      const duplicate = result.some((m) => {
        if (m.rexSessionId && m.rexSessionId === discovered.rexSessionId) return true;
        return m.id === discovered.id && discovered.cwd && path.resolve(m.cwd) === path.resolve(discovered.cwd);
      });
      if (!duplicate) result.push(discovered);
    }
    result.sort((a, b) => b.id.localeCompare(a.id));
  }

  return result;
}

export interface MemberStatusSummary {
  state: string;
  msg?: string;
  ts: string;
  seq: number;
}

export interface MissionDetail {
  id: string;
  title: string;
  cwd: string;
  crew: ResolvedCrew;
  createdAt: string;
  rexSessionId: string;
  status: 'active' | 'ended' | 'unknown';
  roster: any[];
  recentEvents: any[];
  warnings?: MissionWarning[];
  missionState?: string;
  memberStatuses: Record<string, MemberStatusSummary>;
}

export async function showMission(
  missionId?: string,
  options?: {
    crewHome?: string;
    cwd?: string;
    rex?: RexAdapter;
    /** Rex 状态探针失败时回调；本地 mission 数据仍照常返回（D7） */
    onRexError?: (error: unknown) => void;
  }
): Promise<MissionDetail> {
  const ctx = findMission({
    missionId,
    crewHome: options?.crewHome,
    cwd: options?.cwd,
  });

  const missionData = JSON.parse(fs.readFileSync(ctx.missionJsonPath, 'utf-8'));
  const events = readEvents(ctx.eventsPath);
  const rosterData = mergeRosterLeftEvents(
    JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8')),
    events
  );

  let status: 'active' | 'ended' | 'unknown' = 'unknown';
  if (options?.rex) {
    try {
      const list = await options.rex.listSessions();
      const active = list.some(
        (s) => missionData.rex_session_id
          ? s.sessionId === missionData.rex_session_id
          : s.label === `crew-${ctx.id}`
      );
      status = active ? 'active' : 'ended';
    } catch (err) {
      options?.onRexError?.(err);
    }
  }

  const warnings = extractMissionWarnings(events);

  let missionState: string | undefined;
  const memberStatuses: Record<string, MemberStatusSummary> = {};

  for (const ev of events) {
    if (ev.type === 'mission_state') {
      missionState = ev.state;
    } else if (ev.type === 'member_status' && ev.handle) {
      memberStatuses[ev.handle] = {
        state: ev.state,
        msg: ev.msg,
        ts: ev.ts,
        seq: ev.seq,
      };
    }
  }

  return {
    id: ctx.id,
    title: ctx.title,
    cwd: ctx.cwd,
    crew: missionData.crew,
    createdAt: missionData.created_at,
    rexSessionId: missionData.rex_session_id,
    status,
    roster: rosterData.members || [],
    recentEvents: events.slice(-10),
    warnings,
    missionState,
    memberStatuses,
  };
}

export async function stopMission(
  missionId: string,
  rex: RexAdapter,
  options?: { crewHome?: string; cwd?: string }
): Promise<void> {
  const ctx = findMission({
    missionId,
    crewHome: options?.crewHome,
    cwd: options?.cwd,
  });

  await rex.killSession(ctx.rexSessionId || `crew-${ctx.id}`);
}

export async function attachMission(
  missionId: string,
  rex: RexAdapter,
  options?: { crewHome?: string; cwd?: string }
): Promise<void> {
  const ctx = findMission({
    missionId,
    crewHome: options?.crewHome,
    cwd: options?.cwd,
  });

  const sessionTarget = ctx.rexSessionId || `crew-${ctx.id}`;
  const blocks = await rex.listBlocks(sessionTarget);
  const consoleBlock = blocks.find((b) => b.label === 'console') || blocks[0];
  if (consoleBlock) {
    await rex.focus(sessionTarget, consoleBlock.blockId);
  } else {
    await rex.focus(sessionTarget);
  }
}

export interface MissionWarning {
  seq?: number;
  ts?: string;
  handle?: string;
  type: string;
  message: string;
  details?: any;
}

export function extractMissionWarnings(events: any[]): MissionWarning[] {
  const warnings: MissionWarning[] = [];

  for (const ev of events) {
    if (ev.type === 'delivery') {
      if (ev.state === 'unsubmitted') {
        warnings.push({
          seq: ev.seq,
          ts: ev.ts,
          handle: ev.handle,
          type: 'unsubmitted',
          message: 'Notice unsubmitted (leftover in composer, enter retry needed)',
          details: ev,
        });
      } else if (ev.state === 'stuck') {
        warnings.push({
          seq: ev.seq,
          ts: ev.ts,
          handle: ev.handle,
          type: 'stuck',
          message: ev.reason ? `Delivery stuck: ${ev.reason}` : 'Delivery stuck (unread message hold timeout)',
          details: ev,
        });
      } else if (ev.state === 'leftover') {
        warnings.push({
          seq: ev.seq,
          ts: ev.ts,
          handle: ev.handle,
          type: 'leftover',
          message: 'Input draft or leftover detected in composer',
          details: ev,
        });
      } else if (ev.state === 'unverified') {
        warnings.push({
          seq: ev.seq,
          ts: ev.ts,
          handle: ev.handle,
          type: 'unverified',
          message: 'Delivery unverified (confirmation timeout)',
          details: ev,
        });
      }
    } else if (ev.type === 'member_status') {
      if (ev.state === 'failed') {
        warnings.push({
          seq: ev.seq,
          ts: ev.ts,
          handle: ev.handle,
          type: 'member_failed',
          message: ev.msg || 'Member process crashed or failed',
          details: ev,
        });
      }
    }
  }

  return warnings;
}

export interface FeedFilterOptions {
  types?: string[];
  from?: string;
  since?: number;
}

export function filterFeedEvents(events: CrewEvent[], options?: FeedFilterOptions): CrewEvent[] {
  let list = events;
  if (options?.types && options.types.length > 0) {
    const typeSet = new Set(options.types);
    list = list.filter((ev) => typeSet.has(ev.type));
  }
  if (options?.from) {
    list = list.filter(
      (ev) => (ev as any).from === options.from || (ev as any).handle === options.from
    );
  }
  if (typeof options?.since === 'number') {
    list = list.filter((ev) => ev.seq >= options.since!);
  }
  return list;
}

export function formatFeedEventLine(ev: CrewEvent): string {
  switch (ev.type) {
    case 'message': {
      const msg = ev as MessageEvent;
      const toStr = !msg.to || msg.to.length === 0 ? '全员' : msg.to.map((t) => `@${t}`).join(', ');
      return `@${msg.from} → ${toStr}: ${msg.body}`;
    }
    case 'question': {
      const q = ev as QuestionEvent;
      const choices = q.choices?.length ? ` [${q.choices.join(' / ')}]` : '';
      return `❓ @${q.from} (#${q.qid || q.seq}): ${q.body}${choices}`;
    }
    case 'answer': {
      const a = ev as AnswerEvent;
      return `✔ human 回答 #${a.qid}: ${a.choice}${a.note ? ` (${a.note})` : ''}`;
    }
    case 'member_status': {
      const s = ev as any;
      return `[status] @${s.handle}: ${s.state}${s.msg ? ` - ${s.msg}` : ''}`;
    }
    case 'mission_state': {
      const s = ev as any;
      return `[mission_state] ${s.state}`;
    }
    case 'member_joined': {
      const j = ev as any;
      return `[joined] @${j.handle} (${j.role}, ${j.runtime})`;
    }
    case 'member_left': {
      const l = ev as any;
      return `[left] @${l.handle}${l.reason ? ` (${l.reason})` : ''}`;
    }
    case 'delivery': {
      const d = ev as any;
      return `[delivery] @${d.handle}: ${d.state}${d.reason ? ` (${d.reason})` : ''}`;
    }
    case 'inbox_read': {
      const r = ev as any;
      return `[inbox_read] @${r.from} up to #${r.up_to}`;
    }
    case 'mission_started': {
      return `[mission_started] ${ev.title || ''}`;
    }
    default:
      return `[${ev.type}] ${JSON.stringify(ev)}`;
  }
}

export interface FollowFeedOptions extends FeedFilterOptions {
  pollIntervalMs?: number;
  signal?: AbortSignal;
  onEvent: (ev: CrewEvent) => void;
}

function formatRosterSummary(members: Array<{ handle: string; role: string; runtime: string }>): string {
  return members.map((m) => `- @${m.handle} (${m.role}, ${m.runtime})`).join('\n');
}

function buildMemberBlockEnv(
  crewHome: string,
  missionId: string,
  handle: string,
  bootstrap?: CrewBootstrap
): Record<string, string> {
  const env: Record<string, string> = {
    CREW_HOME: crewHome,
    CREW_MISSION: missionId,
    CREW_HANDLE: handle,
    CREW_ARTIFACTS: path.join(crewHome, 'missions', missionId, 'artifacts'),
  };
  if (process.env.TCUNI_API_KEY) env.TCUNI_API_KEY = process.env.TCUNI_API_KEY;
  // design §6：PATH 前置 crew 的 bin 目录（编译模式为 dirname(process.execPath)，
  // 源码模式下 crew 已在 PATH 中、原样继承），保证成员块内可运行 `crew`。
  const childPath = bootstrap ? bootstrap.childPath : process.env.PATH;
  if (childPath) env.PATH = childPath;
  return env;
}

function assertHumanOperator(callerHandle: string | undefined, action: 'add' | 'remove'): void {
  const caller = callerHandle !== undefined ? callerHandle : process.env.CREW_HANDLE;
  if (caller && caller !== 'human') {
    throw new CrewCliError(
      `Permission denied: only human can ${action} roles ${action === 'add' ? 'to' : 'from'} mission. Crew members should ask human via crew ask.`,
      1
    );
  }
}

let jsonAtomicWriteCounter = 0;

/**
 * 原子写 JSON 文件：先写同目录唯一临时文件，再 rename 替换目标。
 * 任一阶段失败都清理临时文件；目标要么保持旧完整版本，要么一次性换成新完整版本，
 * 不会让并发读取方看到半个 JSON（B6/#16）。
 */
export function writeJsonAtomic(filePath: string, data: any): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${jsonAtomicWriteCounter++}`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
    fs.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    }
  }
}

function latestMemberLeftEvents(events: CrewEvent[]): Map<string, CrewEvent> {
  const latest = new Map<string, CrewEvent>();
  for (const ev of events) {
    if (ev.type === 'member_left' && ev.handle) {
      latest.set(ev.handle, ev);
    }
  }
  return latest;
}

export function mergeRosterLeftEvents(rosterData: any, events: CrewEvent[]): any {
  const leftEvents = latestMemberLeftEvents(events);
  const members = Array.isArray(rosterData?.members) ? rosterData.members : [];
  return {
    ...rosterData,
    members: members.map((member: any) => {
      const normalized = { ...member };
      delete normalized.left;
      delete normalized.left_seq;
      delete normalized.left_at;
      delete normalized.removing;

      const leftEv = leftEvents.get(member?.handle);
      if (!leftEv) return normalized;
      return {
        ...normalized,
        left: true,
        left_seq: leftEv.seq,
        left_at: leftEv.ts,
      };
    }),
  };
}

function latestMemberLeftEvent(events: CrewEvent[], handle: string): CrewEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type === 'member_left' && ev.handle === handle) return ev;
  }
  return undefined;
}

function formatManualKillBlockCommand(sessionTarget: string, blockId: string): string {
  return `rex ${formatKillBlockArgs(sessionTarget, blockId).join(' ')}`;
}

function removedMemberBlockWarning(sessionTarget: string, blockId: string): string {
  return `成员已移出 mission，但 block \`${blockId}\` 可能仍存活；如需手动关闭，请运行：${formatManualKillBlockCommand(sessionTarget, blockId)}`;
}

function removeRoleCommittedError(
  sessionTarget: string,
  blockId: string,
  exitCode: number,
  err: unknown
): CrewCliError {
  const detail = err instanceof Error && err.message ? `关闭 block 失败：${err.message}\n` : '';
  return new CrewCliError(
    `${detail}${removedMemberBlockWarning(sessionTarget, blockId)}`,
    exitCode
  );
}

function errorText(err: any): string {
  return [err?.message, err?.stderr, err?.stdout]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');
}

function isKillBlockTargetNotFound(err: any): boolean {
  const text = errorText(err);
  return (
    /block target\s+["']?[^\s"']+["']?\s+not found/i.test(text) ||
    /session target\s+["']?[^\s"']+["']?\s+not found/i.test(text) ||
    /session scope:\s*session\s+["']?[^\s"']+["']?\s+not found/i.test(text)
  );
}

export async function followMissionFeed(
  eventsPath: string,
  options: FollowFeedOptions
): Promise<void> {
  let lastSeq = 0;

  const emitNew = () => {
    let allEvents: CrewEvent[];
    try {
      allEvents = readEvents(eventsPath);
    } catch {
      return;
    }
    const newEvents = lastSeq === 0 ? allEvents : allEvents.filter((ev) => ev.seq > lastSeq);
    if (newEvents.length === 0) return;
    lastSeq = allEvents.at(-1)?.seq ?? lastSeq;
    const filtered = filterFeedEvents(newEvents, options);
    for (const ev of filtered) {
      options.onEvent(ev);
    }
  };

  emitNew();

  if (options.signal?.aborted) return;

  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setInterval> | null = null;
    let watcher: fs.FSWatcher | null = null;
    const eventsBase = path.basename(eventsPath);

    const cleanup = () => {
      if (timer) clearInterval(timer);
      if (watcher) {
        try {
          watcher.close();
        } catch {}
      }
      resolve();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', cleanup, { once: true });
    }

    const checkNew = () => {
      if (options.signal?.aborted) {
        cleanup();
        return;
      }
      emitNew();
    };

    try {
      const dir = path.dirname(eventsPath);
      watcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && filename !== eventsBase) return;
        checkNew();
      });
    } catch {}

    timer = setInterval(checkNew, options.pollIntervalMs ?? 300);
  });
}

export interface AddRoleOptions {
  missionId: string;
  role: string;
  handle?: string;
  runtime?: string;
  args?: string[];
  task?: string;
  callerHandle?: string; // 默认读 process.env.CREW_HANDLE
  crewHome?: string;
  cwd?: string;
  /** 覆盖 crew 自举检测输入（测试/嵌入用）；缺省按当前进程自动检测（design §6，D2） */
  bootstrapInput?: CrewBootstrapInput;
}

export interface AddRoleResult {
  missionId: string;
  member: {
    handle: string;
    role: string;
    runtime: string;
    command: string;
    args: string[];
    block_id: string;
    window_id: string;
    joined_seq: number;
  };
}

export async function addRoleToMission(
  options: AddRoleOptions,
  rex: RexAdapter
): Promise<AddRoleResult> {
  assertHumanOperator(options.callerHandle, 'add');

  // 与 startMission 相同：新成员块内要能运行 crew，源码模式缺 crew 时
  // 在写 brief / 起 block 之前 fail-fast（design §6，D2）
  const bootstrap = resolveCrewBootstrap(options.bootstrapInput);

  const ctx = findMission({
    missionId: options.missionId,
    crewHome: options.crewHome,
    cwd: options.cwd,
  });

  const missionData = JSON.parse(fs.readFileSync(ctx.missionJsonPath, 'utf-8'));
  const rosterData = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
  const events = readEvents(ctx.eventsPath);
  const rosterLeftView = mergeRosterLeftEvents(rosterData, events);

  // 解析并校验 role / handle
  const config = loadConfig({ cwd: ctx.cwd });
  let resolved: ResolvedMember;
  try {
    resolved = resolveRoleMember(
      {
        roleName: options.role,
        handle: options.handle,
        runtime: options.runtime,
        args: options.args,
        conventionsContent: missionData.crew?.conventionsContent || '',
      },
      config
    );
  } catch (err: any) {
    throw new CrewCliError(err.message, 2);
  }

  // Handle 不可复用校验（检查 roster.members 全量含 left: true + events 中历史 member_joined）
  const existingRosterMember = (rosterData.members || []).find(
    (m: any) => m.handle === resolved.handle
  );
  const existingJoinedEvent = events.find(
    (e) => e.type === 'member_joined' && e.handle === resolved.handle
  );
  if (existingRosterMember || existingJoinedEvent) {
    throw new CrewCliError(
      `Handle "${resolved.handle}" has already been used in this mission and cannot be reused.`,
      1
    );
  }

  // 生成 brief.md
  const activeMembers = (rosterLeftView.members || []).filter((m: any) => !m.left);
  const rosterSummary = formatRosterSummary([...activeMembers, resolved]);

  let goal = '';
  try {
    goal = fs.readFileSync(ctx.goalPath, 'utf-8');
  } catch {}

  const briefContent = buildMemberBriefContent({
    member: resolved,
    crewName: missionData.crew?.name || 'crew',
    conventionsContent: missionData.crew?.conventionsContent || '',
    rosterSummary,
    goal,
    missionDir: ctx.missionDir,
    artifactsDir: ctx.artifactsDir,
    task: options.task,
  });

  const memberDir = path.join(ctx.membersDir, resolved.handle);
  const dirExisted = fs.existsSync(memberDir);
  fs.mkdirSync(memberDir, { recursive: true });
  const briefPath = path.join(memberDir, 'brief.md');
  fs.writeFileSync(briefPath, briefContent);

  // 启动 Rex block
  const sessionTarget = missionData.rex_session_id || `crew-${ctx.id}`;
  const crewHome = options.crewHome || process.env.CREW_HOME || path.dirname(path.dirname(ctx.missionDir));
  let runResult;
  try {
    runResult = await rex.runBlock(sessionTarget, {
      label: resolved.handle,
      focus: false,
      cwd: ctx.cwd,
      env: buildMemberBlockEnv(crewHome, ctx.id, resolved.handle, bootstrap),
      command: [resolved.command, ...resolved.args],
    });
  } catch (err: any) {
    try {
      if (!dirExisted) {
        fs.rmSync(memberDir, { recursive: true, force: true });
      } else {
        fs.unlinkSync(briefPath);
      }
    } catch {}
    if (err?.exitCode === 3 || err?.code === 3) {
      throw new CrewCliError(err.message || 'Rex server unreachable', 3);
    }
    throw err;
  }

  // 追加 member_joined 事件
  const joinedEv = appendEvent(ctx.eventsPath, {
    type: 'member_joined',
    handle: resolved.handle,
    role: resolved.role,
    runtime: resolved.runtime,
    command: resolved.command,
    args: resolved.args,
    block_id: runResult.blockId,
    window_id: runResult.windowId || '',
  });

  // 原子写 roster.json
  const newMemberRecord = {
    handle: resolved.handle,
    role: resolved.role,
    runtime: resolved.runtime,
    command: resolved.command,
    args: resolved.args,
    block_id: runResult.blockId,
    window_id: runResult.windowId || '',
    joined_seq: joinedEv.seq,
    composer_rows: resolved.composerRows,
    context_management: resolved.contextManagement,
  };
  rosterData.members = rosterData.members || [];
  rosterData.members.push(newMemberRecord);
  writeJsonAtomic(ctx.rosterPath, rosterData);

  return {
    missionId: ctx.id,
    member: {
      handle: resolved.handle,
      role: resolved.role,
      runtime: resolved.runtime,
      command: resolved.command,
      args: resolved.args,
      block_id: runResult.blockId,
      window_id: runResult.windowId || '',
      joined_seq: joinedEv.seq,
    },
  };
}

export interface RemoveRoleOptions {
  missionId: string;
  handle: string;
  callerHandle?: string; // 默认读 process.env.CREW_HANDLE
  crewHome?: string;
  cwd?: string;
}

export interface RemoveRoleResult {
  missionId: string;
  handle: string;
  block_id: string;
  left_seq: number;
}

export async function removeRoleFromMission(
  options: RemoveRoleOptions,
  rex: RexAdapter
): Promise<RemoveRoleResult> {
  assertHumanOperator(options.callerHandle, 'remove');

  const ctx = findMission({
    missionId: options.missionId,
    crewHome: options.crewHome,
    cwd: options.cwd,
  });

  const rosterData = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
  const events = readEvents(ctx.eventsPath);
  const member = (rosterData.members || []).find((m: any) => m.handle === options.handle);
  if (!member) {
    throw new CrewCliError(`Member "${options.handle}" not found in mission`, 2);
  }

  const sessionTarget = ctx.rexSessionId || `crew-${ctx.id}`;
  const blockId = member.block_id || '';
  if (latestMemberLeftEvent(events, options.handle)) {
    throw new CrewCliError(
      `Member "${options.handle}" has already left the mission.\n${removedMemberBlockWarning(sessionTarget, blockId)}`,
      1
    );
  }

  const leftEv = appendEvent(ctx.eventsPath, {
    type: 'member_left',
    handle: member.handle,
    block_id: blockId,
    reason: 'removed',
  });

  const freshRosterData = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
  const freshMembers = Array.isArray(freshRosterData.members) ? freshRosterData.members : [];
  const freshMember = freshMembers.find((m: any) => m.handle === options.handle);
  if (freshMember) {
    const updatedMember = { ...freshMember };
    delete updatedMember.removing;
    updatedMember.left = true;
    updatedMember.left_seq = leftEv.seq;
    updatedMember.left_at = leftEv.ts;
    freshRosterData.members = freshMembers.map((m: any) =>
      m.handle === options.handle ? updatedMember : m
    );
    writeJsonAtomic(ctx.rosterPath, freshRosterData);
  }

  if (blockId) {
    try {
      await rex.killBlock(sessionTarget, blockId);
    } catch (err: any) {
      if (isKillBlockTargetNotFound(err)) {
        return {
          missionId: ctx.id,
          handle: member.handle,
          block_id: blockId,
          left_seq: leftEv.seq,
        };
      }
      const exitCode = err?.exitCode === 3 || err?.code === 3 ? 3 : 1;
      throw removeRoleCommittedError(sessionTarget, blockId, exitCode, err);
    }
  }

  return {
    missionId: ctx.id,
    handle: member.handle,
    block_id: blockId,
    left_seq: leftEv.seq,
  };
}

