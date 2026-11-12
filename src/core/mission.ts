import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig, validateCrew, type ResolvedCrew, type ResolvedMember } from './config.js';
import { appendEvent } from './events.js';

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
  const rosterSummary = rosterMembers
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
