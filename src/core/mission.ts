import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig, validateCrew, type ResolvedCrew, type ResolvedMember } from './config.js';
import { appendEvent, readEvents } from './events.js';
import type { RexAdapter } from '../rex/adapter.js';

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

export function createMissionDir(options: {
  id?: string;
  title: string;
  crewName: string;
  goal: string;
  cwd?: string;
  crewHome?: string;
  rexSessionId?: string;
  skipMemberJoinedEvents?: boolean;
}): MissionContext {
  const cwd = options.cwd || process.cwd();
  const crewHome = options.crewHome || process.env.CREW_HOME || path.join(cwd, '.crew');
  const id = options.id || generateMissionId(options.title);
  const missionDir = path.join(crewHome, 'missions', id);

  const membersDir = path.join(missionDir, 'members');
  const artifactsDir = path.join(missionDir, 'artifacts');
  fs.mkdirSync(membersDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });

  const eventsPath = path.join(missionDir, 'events.ndjson');
  const rosterPath = path.join(missionDir, 'roster.json');
  const missionJsonPath = path.join(missionDir, 'mission.json');
  const goalPath = path.join(missionDir, 'goal.md');
  const daemonLockPath = path.join(missionDir, 'daemon.lock');

  // Load and validate crew
  const resolvedCrew = validateCrew(options.crewName);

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

  // Write roster.json
  fs.writeFileSync(rosterPath, JSON.stringify({ members: rosterMembers }, null, 2));

  // Write mission.json
  fs.writeFileSync(
    missionJsonPath,
    JSON.stringify(
      {
        id,
        title: options.title,
        cwd,
        crew: resolvedCrew,
        rex_session_id: options.rexSessionId || '',
        created_at: new Date().toISOString(),
      },
      null,
      2
    )
  );

  // Write members/<handle>/brief.md for each member
  const rosterSummary = resolvedCrew.members
    .map((m) => `- @${m.handle} (${m.role}, ${m.runtime})`)
    .join('\n');

  for (const m of resolvedCrew.members) {
    const memberBriefDir = path.join(membersDir, m.handle);
    fs.mkdirSync(memberBriefDir, { recursive: true });
    const briefContent = [
      `# Role: ${m.role} (@${m.handle})`,
      m.promptContent.trim(),
      '',
      `# Conventions: ${resolvedCrew.name}`,
      resolvedCrew.conventionsContent.trim(),
      '',
      '# Roster',
      rosterSummary,
      '',
      '# Goal',
      options.goal.trim(),
      '',
      '# Protocol',
      '1. 看到 `[crew] ... run: crew msg read` 就运行 `crew msg read`。',
      '2. 完成一项任务或别人在等的交接时，用 `crew msg post` 发一条结果：做了什么、关键验证、还需要谁做什么，然后结束本轮。',
      '3. 在等队友且没有独立工作时，直接结束本轮；daemon 会在有新消息时唤醒你。',
      '4. 只发有内容的消息；"收到""待命"这类回执由 `msg read` 的确认替代。',
      '5. 要人做决定用 `crew ask`；不要冒充其他成员。',
      '',
    ].join('\n');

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
}): MissionContext {
  const cwd = options?.cwd || process.cwd();
  const crewHome = options?.crewHome || process.env.CREW_HOME || path.join(cwd, '.crew');
  const missionsDir = path.join(crewHome, 'missions');

  let id = options?.missionId || process.env.CREW_MISSION;

  if (!id) {
    if (!fs.existsSync(missionsDir)) {
      throw new Error(`No missions found in ${missionsDir}`);
    }
    const entries = fs.readdirSync(missionsDir).sort().reverse();
    if (entries.length === 0) {
      throw new Error(`No missions found in ${missionsDir}`);
    }
    id = entries[0];
  }

  const missionDir = path.join(missionsDir, id);
  if (!fs.existsSync(missionDir)) {
    throw new Error(`Mission not found: ${id} at ${missionDir}`);
  }

  const missionJsonPath = path.join(missionDir, 'mission.json');
  let title = id;
  if (fs.existsSync(missionJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(missionJsonPath, 'utf-8'));
      if (parsed.title) title = parsed.title;
    } catch {}
  }

  return {
    id,
    title,
    cwd,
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
  const cwd = options.cwd || process.cwd();
  const crewHome = options.crewHome || process.env.CREW_HOME || path.join(cwd, '.crew');
  const id = options.id || generateMissionId(options.title);
  const sessionLabel = `crew-${id}`;

  // 1. 校验 crew
  const resolvedCrew = validateCrew(options.crewName);

  // 2. 建目录，写 mission.json、goal.md、各成员 brief.md
  const context = createMissionDir({
    id,
    title: options.title,
    crewName: options.crewName,
    goal: options.goal,
    cwd,
    crewHome,
    skipMemberJoinedEvents: true,
  });

  // 3. rex new crew-<id> --window console -c <cwd> -- crew tui <id>
  const sessionRes = await rex.newSession(sessionLabel, {
    window: 'console',
    cwd,
    env: {
      CREW_HOME: crewHome,
      CREW_MISSION: id,
      PATH: process.env.PATH || '',
    },
    command: ['crew', 'tui', id],
  });

  // 4. rex run -s <session> --label crewd --focus=false -- crew daemon <id>
  await rex.runBlock(sessionLabel, {
    label: 'crewd',
    focus: false,
    cwd,
    env: {
      CREW_HOME: crewHome,
      CREW_MISSION: id,
      PATH: process.env.PATH || '',
    },
    command: ['crew', 'daemon', id],
  });

  // 5. 对每个 slot 执行 rex run -s <session> --label <handle> --focus=false -c <cwd> -- env CREW_...=... <command> <args...>
  const rosterMembers: any[] = [];
  for (const m of resolvedCrew.members) {
    const env: Record<string, string> = {
      CREW_HOME: crewHome,
      CREW_MISSION: id,
      CREW_HANDLE: m.handle,
    };
    if (process.env.TCUNI_API_KEY) env.TCUNI_API_KEY = process.env.TCUNI_API_KEY;
    if (process.env.PATH) env.PATH = process.env.PATH;

    const blockRes = await rex.runBlock(sessionLabel, {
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
    });
  }

  // 更新 roster.json
  fs.writeFileSync(context.rosterPath, JSON.stringify({ members: rosterMembers }, null, 2));

  // 更新 mission.json 中的 rex_session_id
  const missionJson = JSON.parse(fs.readFileSync(context.missionJsonPath, 'utf-8'));
  missionJson.rex_session_id = sessionRes.sessionId;
  fs.writeFileSync(context.missionJsonPath, JSON.stringify(missionJson, null, 2));

  return {
    context,
    sessionLabel,
    sessionId: sessionRes.sessionId,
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

export async function listMissions(options?: {
  crewHome?: string;
  cwd?: string;
  rex?: RexAdapter;
}): Promise<MissionSummary[]> {
  const cwd = options?.cwd || process.cwd();
  const crewHome = options?.crewHome || process.env.CREW_HOME || path.join(cwd, '.crew');
  const missionsDir = path.join(crewHome, 'missions');

  if (!fs.existsSync(missionsDir)) {
    return [];
  }

  let activeSessions: Set<string> | undefined;
  if (options?.rex) {
    try {
      const list = await options.rex.listSessions();
      activeSessions = new Set();
      for (const s of list) {
        activeSessions.add(s.sessionId);
        activeSessions.add(s.label);
      }
    } catch {}
  }

  const entries = fs.readdirSync(missionsDir).sort().reverse();
  const result: MissionSummary[] = [];

  for (const id of entries) {
    const mDir = path.join(missionsDir, id);
    const jsonPath = path.join(mDir, 'mission.json');
    if (!fs.existsSync(jsonPath)) continue;

    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
      let status: 'active' | 'ended' | 'unknown' = 'unknown';
      if (activeSessions) {
        const sessionLabel = `crew-${id}`;
        const isActive =
          activeSessions.has(sessionLabel) ||
          (data.rex_session_id && activeSessions.has(data.rex_session_id));
        status = isActive ? 'active' : 'ended';
      }

      result.push({
        id,
        title: data.title || id,
        cwd: data.cwd || cwd,
        crew: data.crew?.name || '',
        createdAt: data.created_at || '',
        rexSessionId: data.rex_session_id || '',
        status,
      });
    } catch {}
  }

  return result;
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
}

export async function showMission(
  missionId?: string,
  options?: { crewHome?: string; cwd?: string; rex?: RexAdapter }
): Promise<MissionDetail> {
  const ctx = findMission({
    missionId,
    crewHome: options?.crewHome,
    cwd: options?.cwd,
  });

  const missionData = JSON.parse(fs.readFileSync(ctx.missionJsonPath, 'utf-8'));
  const rosterData = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
  const events = readEvents(ctx.eventsPath);

  let status: 'active' | 'ended' | 'unknown' = 'unknown';
  if (options?.rex) {
    try {
      const list = await options.rex.listSessions();
      const active = list.some(
        (s) => s.label === `crew-${ctx.id}` || s.sessionId === missionData.rex_session_id
      );
      status = active ? 'active' : 'ended';
    } catch {}
  }

  const warnings = extractMissionWarnings(events);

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

  const sessionLabel = `crew-${ctx.id}`;
  await rex.killSession(sessionLabel);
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

  const sessionLabel = `crew-${ctx.id}`;
  const blocks = await rex.listBlocks(sessionLabel);
  const consoleBlock = blocks.find((b) => b.label === 'console') || blocks[0];
  if (consoleBlock) {
    await rex.focus(sessionLabel, consoleBlock.blockId);
  } else {
    await rex.focus(sessionLabel);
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

