import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig, validateCrew } from '../core/config.js';
import {
  findMission,
  startMission,
  listMissions,
  showMission,
  stopMission,
  attachMission,
  filterFeedEvents,
  formatFeedEventLine,
  followMissionFeed,
  addRoleToMission,
  removeRoleFromMission,
  mergeRosterLeftEvents,
} from '../core/mission.js';
import type { RexAdapter } from '../rex/adapter.js';
import { CliRexAdapter } from '../rex/cli.js';
import {
  appendEvent,
  readEvents,
  type AnswerEvent,
  type CrewEvent,
  type QuestionEvent,
} from '../core/events.js';
import { parseRecipients, parseLeadingMentions } from '../core/address.js';
import { projectInbox } from '../core/inbox.js';
import { runDaemon } from '../daemon/daemon.js';

class CliUsageError extends Error {
  readonly exitCode = 2;

  constructor(message: string, usage?: string) {
    super(usage ? `${message}\n${usage}` : message);
    this.name = 'CliUsageError';
  }
}

function throwUsage(message: string, usage?: string): never {
  throw new CliUsageError(message, usage);
}

function isFlagLike(arg: string): boolean {
  return arg.startsWith('-') && arg !== '-';
}

function unknownArgument(arg: string, usage?: string): never {
  if (isFlagLike(arg)) {
    return throwUsage(`Unknown flag: ${arg}`, usage);
  }
  return throwUsage(`Unexpected argument: ${arg}`, usage);
}

function readValue(args: string[], index: number, flag: string, usage?: string): string {
  if (index + 1 >= args.length) {
    throwUsage(`Error: ${flag} requires a value.`, usage);
  }
  return args[index + 1];
}

function parseIntegerValue(raw: string, label: string, options?: { min?: number; usage?: string }): number {
  if (!/^[+-]?\d+$/.test(raw)) {
    throwUsage(`Error: ${label} must be an integer.`, options?.usage);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throwUsage(`Error: ${label} must be an integer.`, options?.usage);
  }
  if (options?.min !== undefined && value < options.min) {
    throwUsage(`Error: ${label} must be >= ${options.min}.`, options?.usage);
  }
  return value;
}

function readIntValue(
  args: string[],
  index: number,
  flag: string,
  options?: { min?: number; usage?: string }
): number {
  return parseIntegerValue(readValue(args, index, flag, options?.usage), flag, options);
}

function validateMissionFlagValue(missionId: string | undefined, usage?: string): void {
  if (missionId !== undefined && missionId.trim() === '') {
    throwUsage('Error: --mission requires a non-empty mission id.', usage);
  }
}

function requireWriteMissionContext(
  explicitMissionId: string | undefined,
  command: string,
  usage?: string
): void {
  validateMissionFlagValue(explicitMissionId, usage);
  if (!process.env.CREW_MISSION && explicitMissionId === undefined) {
    throwUsage(
      `Error: ${command} is a write command. Run inside a mission (CREW_MISSION) or pass --mission <id>; refusing to select the latest mission implicitly.`,
      usage
    );
  }
}

function normalizeWorkspacePath(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function readTextFileForFlag(filePath: string, flag: string, usage?: string): string {
  if (!fs.existsSync(filePath)) {
    throwUsage(`Error: file not found for ${flag}: ${filePath}`, usage);
  }
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (err: any) {
    throwUsage(`Error: cannot read ${flag} file ${filePath}: ${err?.message || err}`, usage);
  }
}

function formatErrorDetail(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function warnRexUnreachable(err: unknown): void {
  const detail = formatErrorDetail(err);
  console.error(`Warning: Rex server unreachable; showing local mission data only.${detail ? ` (${detail})` : ''}`);
}

function parseMissionOnlyArgs(args: string[], usage: string): string | undefined {
  let missionId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--mission') {
      missionId = readValue(args, i, arg, usage);
      i++;
    } else {
      unknownArgument(arg, usage);
    }
  }
  validateMissionFlagValue(missionId, usage);
  return missionId;
}

function rejectAllArgs(args: string[], usage: string): void {
  if (args.length > 0) unknownArgument(args[0], usage);
}

function parseExactlyOnePositional(args: string[], usage: string, label: string): string {
  if (args.length !== 1) {
    throwUsage(`Error: expected exactly one ${label}.`, usage);
  }
  const value = args[0];
  if (isFlagLike(value)) unknownArgument(value, usage);
  if (value.trim() === '') {
    throwUsage(`Error: ${label} must not be empty.`, usage);
  }
  return value;
}

export async function main(args: string[], rexAdapter?: RexAdapter): Promise<number> {
  if (args[0] === '--help' || args[0] === '-h') {
    printHelp();
    return 0;
  }

  const sub = args[0];
  const rex = rexAdapter || new CliRexAdapter();

  try {
    if (args.length === 0 || sub.startsWith('--')) {
      return await handleQuickStart(args, rex);
    }

    switch (sub) {
      case 'check':
        return await handleCrew(['check', ...args.slice(1)]);
      case 'templates':
        return await handleCrew(['ls', ...args.slice(1)]);
      case 'template':
        return await handleCrew(['show', ...args.slice(1)]);
      case 'start':
      case 'ls':
      case 'show':
      case 'stop':
      case 'attach':
      case 'feed':
      case 'add-role':
      case 'remove-role':
        return await handleMission([sub, ...args.slice(1)], rex);
      case 'role':
        return await handleRole(args.slice(1));
      case 'roster':
        return await handleRoster(args.slice(1));
      case 'brief':
        return await handleBrief(args.slice(1));
      case 'msg':
        return await handleMsg(args.slice(1));
      case 'ask':
        return await handleAsk(args.slice(1));
      case 'answer':
        return await handleAnswer(args.slice(1));
      case 'daemon':
        return await handleDaemon(args.slice(1));
      case 'tui':
        return await handleTui(args.slice(1), rex);
      default:
        console.error(`Unknown command: ${sub}`);
        printHelp();
        return 2;
    }
  } catch (err: any) {
    console.error(err.message || String(err));
    if (typeof err?.exitCode === 'number') {
      return err.exitCode;
    }
    return 1;
  }
}

const QUICK_START_DEFAULT_GOAL = `目标尚未在启动命令中填写。
第一阶段目标：等待 human 在 console 中发送的第一条任务消息；收到后把它作为正式 Goal，更新 artifacts/plan.md，再按 crew 流程执行。
在收到该消息前不要自行扩展任务。如果该消息不是明确任务，继续等待 human 补充。`;

interface QuickStartArgs {
  crewName: string;
  title?: string;
  goal?: string;
  goalFile?: string;
  cwd: string;
  forceNew: boolean;
  asJson: boolean;
  hasStartupOverrides: boolean;
}

function quickStartUsage(): string {
  return 'Usage: crew [--crew <name>] [--title <t>] [--goal <text> | --goal-file <p>] [--cwd <dir>] [--new] [--json]';
}

function printQuickStartHelp() {
  console.log(`${quickStartUsage()}

Quick start:
  Without startup options, reuse the newest active mission in the current workspace.
  If there is no active mission, start the default pair crew immediately.
  Startup options (--crew/--title/--goal/--goal-file) or --new always create a new mission.

Options:
  --crew <name>       Crew template name (default: pair)
  --title <text>      Mission title (default: current directory name)
  --goal <text>       Mission goal text
  --goal-file <path>  Read mission goal from markdown file
  --cwd <dir>         Working directory (default: current directory)
  --new               Force starting a new mission even if one is active
  --json              Output result as JSON
`);
}

function parseQuickStartArgs(args: string[]): QuickStartArgs {
  const parsed: QuickStartArgs = {
    crewName: 'pair',
    cwd: process.cwd(),
    forceNew: false,
    asJson: false,
    hasStartupOverrides: false,
  };
  const usage = quickStartUsage();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--crew') {
      parsed.crewName = readValue(args, i, arg, usage);
      i++;
      parsed.hasStartupOverrides = true;
    } else if (arg === '--title') {
      parsed.title = readValue(args, i, arg, usage);
      i++;
      parsed.hasStartupOverrides = true;
    } else if (arg === '--goal') {
      parsed.goal = readValue(args, i, arg, usage);
      i++;
      parsed.hasStartupOverrides = true;
    } else if (arg === '--goal-file') {
      parsed.goalFile = readValue(args, i, arg, usage);
      i++;
      parsed.hasStartupOverrides = true;
    } else if (arg === '--cwd') {
      parsed.cwd = readValue(args, i, arg, usage);
      i++;
    } else if (arg === '--new') {
      parsed.forceNew = true;
    } else if (arg === '--json') {
      parsed.asJson = true;
    } else {
      unknownArgument(arg, usage);
    }
  }

  if (parsed.goal !== undefined && parsed.goalFile !== undefined) {
    throwUsage('Error: use either --goal or --goal-file, not both.', usage);
  }

  return parsed;
}

function defaultQuickStartTitle(cwd: string): string {
  const base = path.basename(path.resolve(cwd)) || 'crew';
  return `${base} 协作`;
}

async function handleQuickStart(args: string[], rex: RexAdapter): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    printQuickStartHelp();
    return 0;
  }

  const parsed = parseQuickStartArgs(args);
  const usage = quickStartUsage();

  if (parsed.goalFile) {
    parsed.goal = readTextFileForFlag(parsed.goalFile, '--goal-file', usage);
  }

  if (parsed.title !== undefined && parsed.title.trim() === '') {
    throwUsage('Error: --title must not be empty.', usage);
  }
  if (parsed.goal !== undefined && parsed.goal.trim() === '') {
    throwUsage('Error: mission goal must not be empty.', usage);
  }

  parsed.cwd = normalizeWorkspacePath(parsed.cwd);
  if (!fs.existsSync(parsed.cwd) || !fs.statSync(parsed.cwd).isDirectory()) {
    throwUsage(`Working directory not found: ${parsed.cwd}`, usage);
  }

  const shouldStartNew = parsed.forceNew || parsed.hasStartupOverrides;

  if (!shouldStartNew) {
    const missions = await listMissions({ cwd: parsed.cwd, rex });
    const currentWorkspace = normalizeWorkspacePath(parsed.cwd);
    const active = missions.find(
      (m) => m.status === 'active' && normalizeWorkspacePath(m.cwd) === currentWorkspace
    );
    if (active) {
      await attachMission(active.id, rex, { cwd: parsed.cwd });
      if (parsed.asJson) {
        console.log(JSON.stringify({
          reused: true,
          id: active.id,
          title: active.title,
          cwd: active.cwd,
          status: active.status,
        }, null, 2));
      } else {
        console.log(`Mission already running: ${active.id} (${active.title})`);
      }
      return 0;
    }
  }

  const title = parsed.title || defaultQuickStartTitle(parsed.cwd);
  const goal = parsed.goal || QUICK_START_DEFAULT_GOAL;
  const res = await startMission(
    {
      crewName: parsed.crewName,
      title,
      goal,
      cwd: parsed.cwd,
    },
    rex
  );

  try {
    await attachMission(res.context.id, rex, { cwd: parsed.cwd });
  } catch (err: any) {
    console.error(`Warning: mission started but failed to focus console: ${err?.message || err}`);
  }

  if (parsed.asJson) {
    console.log(JSON.stringify({
      reused: false,
      id: res.context.id,
      title,
      crew: parsed.crewName,
      cwd: parsed.cwd,
      sessionLabel: res.sessionLabel,
      sessionId: res.sessionId,
    }, null, 2));
  } else {
    console.log(`Mission started: ${res.context.id} (${res.sessionLabel})`);
    if (!parsed.goal) {
      console.log('Type the first task in the Rex console composer.');
    }
  }
  return 0;
}

function printHelp() {
  console.log(`crew - Rex-based multi-agent collaboration console

Usage:
  crew [--crew <name>] [--title <t>] [--goal <text> | --goal-file <p>] [--cwd <dir>] [--new] [--json]
  crew start --crew <name> --title <t> (--goal-file <p> | --goal <text>) [--cwd <dir>] [--json]
  crew ls [--json]
  crew show [<id>] [--json]
  crew stop <id>
  crew attach <id>
  crew feed [<id>] [--follow] [--types <t1,t2>] [--from <handle>] [--since <seq>] [--json]
  crew add-role <role> [--handle <h>] [--runtime <r>] [--task <text>] [--mission <id>]
  crew remove-role <handle> [--mission <id>]
  crew check <name>
  crew msg post [--to <handle>]... [--file <path>] [--report <path>] [text]
  crew msg read [--all] [--since <seq>] [--from <handle>]
  crew ask "question" --choice <A> --choice <B> ...
  crew answer <qid> <choice> [--note <text>]
  crew brief
  crew roster
  crew templates
  crew template <name>
  crew role ls | show <name>
  crew tui <id>
  crew daemon <id>          # internal; normally started by crew start

Bare crew reuses the active mission in the current workspace, or starts the default pair crew if none is running.
Use "crew --new" to force a new mission.
`);
}

// ------------------- crew template helpers ... -------------------
async function handleCrew(args: string[]): Promise<number> {
  const op = args[0];
  if (!op || op === '--help' || op === '-h') {
    console.log(`Usage: crew templates | crew template <name> | crew check <name>
`);
    return 0;
  }
  const bundle = loadConfig();

  if (op === 'ls') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('Usage: crew templates');
      return 0;
    }
    rejectAllArgs(args.slice(1), 'Usage: crew templates');
    for (const [name, cfg] of bundle.crews.entries()) {
      console.log(`${name.padEnd(16)} ${cfg.description || ''}`);
    }
    return 0;
  }

  if (op === 'show') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('Usage: crew template <name>');
      return 0;
    }
    const name = parseExactlyOnePositional(args.slice(1), 'Usage: crew template <name>', 'crew name');
    const crew = bundle.crews.get(name);
    if (!crew) {
      console.error(`Crew "${name}" not found.`);
      return 2;
    }
    console.log(`Name:        ${crew.name}`);
    console.log(`Description: ${crew.description}`);
    console.log(`Conventions: ${crew.conventions}`);
    console.log('Slots:');
    for (const slot of crew.slot) {
      console.log(`  - role: ${slot.role}, handle: ${slot.handle || '(default)'}, runtime: ${slot.runtime || '(default)'}`);
      if (slot.args) console.log(`    args: ${slot.args.join(' ')}`);
    }
    return 0;
  }

  if (op === 'check') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('Usage: crew check <name>');
      return 0;
    }
    const name = parseExactlyOnePositional(args.slice(1), 'Usage: crew check <name>', 'crew name');
    try {
      const resolved = validateCrew(name, bundle);
      console.log(`OK: Crew "${resolved.name}" is valid (${resolved.members.length} members).`);
      return 0;
    } catch (err: any) {
      console.error(`Error: ${err.message}`);
      return 1;
    }
  }

  console.error(`Unknown crew subcommand: ${op}`);
  return 2;
}

// ------------------- crew role ... -------------------
async function handleRole(args: string[]): Promise<number> {
  const op = args[0];
  if (!op || op === '--help' || op === '-h') {
    console.log(`Usage: crew role <subcommand> [options]

Subcommands:
  ls                  List available role templates
  show <name>         Show configuration of a role template
`);
    return 0;
  }
  const bundle = loadConfig();

  if (op === 'ls') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('Usage: crew role ls');
      return 0;
    }
    rejectAllArgs(args.slice(1), 'Usage: crew role ls');
    for (const [name, cfg] of bundle.roles.entries()) {
      console.log(`${name.padEnd(16)} (runtime: ${cfg.runtime}, default handle: ${cfg.handle})`);
    }
    return 0;
  }

  if (op === 'show') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('Usage: crew role show <name>');
      return 0;
    }
    const name = parseExactlyOnePositional(args.slice(1), 'Usage: crew role show <name>', 'role name');
    const role = bundle.roles.get(name);
    if (!role) {
      console.error(`Role "${name}" not found.`);
      return 2;
    }
    console.log(`Name:    ${role.name}`);
    console.log(`Handle:  ${role.handle}`);
    console.log(`Runtime: ${role.runtime}`);
    console.log(`Args:    ${(role.args || []).join(' ')}`);
    console.log(`Prompt:  ${role.prompt}`);
    return 0;
  }

  console.error(`Unknown role subcommand: ${op}`);
  return 2;
}

// ------------------- crew roster -------------------
async function handleRoster(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew roster [--mission <id>]

Options:
  --mission <id>      Target mission ID (if outside mission context)
`);
    return 0;
  }
  const usage = 'Usage: crew roster [--mission <id>]';
  const missionId = parseMissionOnlyArgs(args, usage);
  const ctx = findMission({ missionId });

  if (!fs.existsSync(ctx.rosterPath)) {
    console.error(`Roster not found at ${ctx.rosterPath}`);
    return 1;
  }

  const roster = mergeRosterLeftEvents(
    JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8')),
    readEvents(ctx.eventsPath)
  );
  const currentHandle = process.env.CREW_HANDLE;

  console.log(`Mission: ${ctx.id} (${ctx.title})`);
  console.log('Roster:');
  for (const m of roster.members) {
    const isCurrent = m.handle === currentHandle ? ' (you)' : '';
    const leftPart = m.left ? ' [left]' : '';
    console.log(`  @${m.handle}${isCurrent} - ${m.role} [${m.runtime}]${leftPart}`);
  }
  return 0;
}

// ------------------- crew brief -------------------
async function handleBrief(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew brief [--mission <id>]

Options:
  --mission <id>      Target mission ID (if outside mission context)
`);
    return 0;
  }
  const usage = 'Usage: crew brief [--mission <id>]';
  const missionId = parseMissionOnlyArgs(args, usage);
  const ctx = findMission({ missionId });
  const handle = process.env.CREW_HANDLE;

  if (handle) {
    const briefPath = path.join(ctx.membersDir, handle, 'brief.md');
    if (fs.existsSync(briefPath)) {
      console.log(fs.readFileSync(briefPath, 'utf-8'));
      return 0;
    }
  }

  // Fallback: show goal and roster
  console.log(`Mission: ${ctx.id} (${ctx.title})`);
  if (fs.existsSync(ctx.goalPath)) {
    console.log('\n--- Goal ---\n' + fs.readFileSync(ctx.goalPath, 'utf-8'));
  }
  return 0;
}

// ------------------- crew msg ... -------------------
async function handleMsg(args: string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    console.log(`Usage: crew msg <subcommand> [options]

Subcommands:
  post      Post a message to crew members or human
  read      Read unread messages from your inbox
`);
    return 0;
  }
  if (sub === 'post') {
    return await handleMsgPost(args.slice(1));
  } else if (sub === 'read') {
    return await handleMsgRead(args.slice(1));
  } else {
    console.error(`Unknown msg subcommand: ${sub}`);
    return 2;
  }
}

async function handleMsgPost(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew msg post [--to <handle>]... [--file <path>] [--report <path>] [--mission <id>] [text]

Options:
  --to <handle>       Recipient handle(s); if omitted, addressed by leading @handle or broadcast
  --file <path>       Read message body from file
  --report <path>     Attach a report artifact path
  --mission <id>      Target mission ID (if outside mission context)
`);
    return 0;
  }
  const usage = 'Usage: crew msg post [--to <handle>]... [--file <path>] [--report <path>] [--mission <id>] [text]';
  let missionId: string | undefined;
  let reportPath: string | undefined;
  let filePath: string | undefined;
  const explicitTo: string[] = [];
  const textParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--mission') {
      missionId = readValue(args, i, arg, usage);
      i++;
    } else if (arg === '--to') {
      const value = readValue(args, i, arg, usage);
      if (value.trim() === '') throwUsage('Error: --to requires a non-empty handle.', usage);
      explicitTo.push(value);
      i++;
    } else if (arg === '--report') {
      reportPath = readValue(args, i, arg, usage);
      i++;
    } else if (arg === '--file') {
      filePath = readValue(args, i, arg, usage);
      i++;
    } else if (isFlagLike(arg)) {
      unknownArgument(arg, usage);
    } else {
      textParts.push(arg);
    }
  }

  requireWriteMissionContext(missionId, 'crew msg post', usage);

  let body = textParts.join(' ').trim();
  if (filePath !== undefined) {
    body = readTextFileForFlag(filePath, '--file', usage).trim();
  }

  if (!body) {
    throwUsage('Error: Empty message body.', usage);
  }

  const ctx = findMission({ missionId });
  const knownHandles = readRosterMembers(ctx.rosterPath, ctx.eventsPath)
    .filter((m) => !m.left && m.handle)
    .map((m) => m.handle);

  const allowedHandles = [...knownHandles, 'human'];
  let recipients: string[];
  try {
    recipients = parseRecipients(body, explicitTo.length > 0 ? explicitTo : undefined, allowedHandles);
  } catch (err: any) {
    console.error(`Error: ${err.message}`);
    return 2;
  }

  // D8：仅当收件人来自句首 @mention 时，body 剥离这些 mention；
  // 显式 --to 或无 mention（广播）时保持原文。
  let eventBody = body;
  if (explicitTo.length === 0) {
    eventBody = parseLeadingMentions(body).body;
    if (!eventBody) {
      throwUsage('Error: message body is empty after removing leading @mentions.', usage);
    }
  }

  const from = process.env.CREW_HANDLE || 'human';
  const attrs: any = {};
  if (reportPath) {
    attrs.report = reportPath;
  }

  const event = appendEvent(ctx.eventsPath, {
    type: 'message',
    from,
    to: recipients,
    body: eventBody,
    attrs: Object.keys(attrs).length > 0 ? attrs : undefined,
  });

  const dest = recipients.length > 0 ? recipients.map((r) => `@${r}`).join(', ') : 'all';
  console.log(`[#${event.seq}] @${from} -> ${dest}: ${eventBody.slice(0, 80)}`);
  return 0;
}

function writeMsgReadOutput(text: string): Promise<void> {
  const stdout = process.stdout;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onError = (error: unknown) => {
      if (settled) return;
      settled = true;
      // A failed write can emit 'error' immediately after calling back with an error.
      setImmediate(() => stdout.off('error', onError));
      const err = error as NodeJS.ErrnoException | undefined;
      reject(new Error(`stdout write failed; messages not acknowledged: ${err?.code || err?.message || String(error)}`));
    };

    stdout.on('error', onError);
    try {
      stdout.write(text, (error) => {
        if (settled) return;
        if (error) {
          onError(error);
          return;
        }
        settled = true;
        stdout.off('error', onError);
        resolve();
      });
    } catch (error) {
      onError(error);
    }
  });
}

async function handleMsgRead(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew msg read [--all] [--since <seq>] [--from <handle>] [--mission <id>]

Options:
  --all               Print all inbox messages since joining (confirms read)
  --since <seq>       Inspect messages since seq (does NOT confirm read)
  --from <handle>     Inspect messages from handle (does NOT confirm read)
  --mission <id>      Target mission ID (if outside mission context)
`);
    return 0;
  }
  const usage = 'Usage: crew msg read [--all] [--since <seq>] [--from <handle>] [--mission <id>]';
  let isAll = false;
  let sinceSeq: number | undefined;
  let fromHandle: string | undefined;
  let missionId: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all') {
      isAll = true;
    } else if (arg === '--since') {
      sinceSeq = readIntValue(args, i, arg, { min: 0, usage });
      i++;
    } else if (arg === '--from') {
      fromHandle = readValue(args, i, arg, usage);
      if (fromHandle.trim() === '') throwUsage('Error: --from requires a non-empty handle.', usage);
      i++;
    } else if (arg === '--mission') {
      missionId = readValue(args, i, arg, usage);
      i++;
    } else {
      unknownArgument(arg, usage);
    }
  }
  validateMissionFlagValue(missionId, usage);

  const ctx = findMission({ missionId });
  const handle = process.env.CREW_HANDLE || 'human';
  const events = readEvents(ctx.eventsPath);

  const me = readRosterMembers(ctx.rosterPath).find((m) => m.handle === handle);
  const joinedSeq = me && typeof me.joined_seq === 'number' ? me.joined_seq : 0;

  // §5.3: --since / --from 只用于查看，不确认
  if (sinceSeq !== undefined || fromHandle !== undefined) {
    const filtered = events.filter(
      (e) =>
        (e.type === 'message' || e.type === 'answer') &&
        (sinceSeq === undefined || e.seq >= sinceSeq) &&
        (fromHandle === undefined || e.from === fromHandle)
    );

    if (filtered.length === 0) {
      console.log('No messages matching filter.');
    } else {
      for (const e of filtered) {
        const toStr = (e as any).to?.length ? (e as any).to.map((t: string) => `@${t}`).join(', ') : 'all';
        console.log(`[#${e.seq}] ${e.ts} @${e.from} -> ${toStr}\n  ${(e as any).body || ''}`);
      }
    }

    const proj = projectInbox(events, handle, joinedSeq);
    if (proj.unread.length > 0) {
      console.error(
        `Note: ${proj.unread.length} unread message(s) remain. Run "crew msg read" without --since/--from to read and acknowledge them.`
      );
    }
    return 0;
  }

  const proj = projectInbox(events, handle, joinedSeq);

  if (isAll) {
    // --all: 打印加入以来全部 crew 消息，同样只确认已打印的收件
    if (proj.allInboxMessages.length === 0) {
      console.log('No messages.');
      return 0;
    }

    const lines: string[] = [];
    for (const msg of proj.allInboxMessages) {
      const toStr = msg.to.length ? msg.to.map((t) => `@${t}`).join(', ') : 'all';
      lines.push(`[#${msg.seq}] @${msg.from} -> ${toStr}\n  ${msg.body}`);
      if (msg.attrs?.report) {
        lines.push(`  Report: ${msg.attrs.report}`);
      }
    }

    const lastSeq = proj.allInboxMessages[proj.allInboxMessages.length - 1].seq;
    await writeMsgReadOutput(lines.join('\n') + '\n');
    appendEvent(ctx.eventsPath, {
      type: 'inbox_read',
      from: handle,
      up_to: lastSeq,
    });
    return 0;
  }

  // Default: unread messages
  if (proj.unread.length === 0) {
    console.log('No unread messages.');
    if (proj.otherMessages.length > 0) {
      console.log('\n--- Recent messages between other members ---');
      for (const other of proj.otherMessages) {
        console.log(`  [#${other.seq}] @${other.from} -> ${other.to.map((t) => `@${t}`).join(', ')}: ${other.preview}`);
      }
    }
    return 0;
  }

  const lines: string[] = [];
  for (const msg of proj.unread) {
    const toStr = msg.to.length ? msg.to.map((t) => `@${t}`).join(', ') : 'all';
    lines.push(`[#${msg.seq}] @${msg.from} -> ${toStr}\n  ${msg.body}`);
    if (msg.attrs?.report) {
      lines.push(`  Report: ${msg.attrs.report}`);
    }
  }

  if (proj.otherMessages.length > 0) {
    lines.push('\n--- Recent messages between other members ---');
    for (const other of proj.otherMessages) {
      lines.push(`  [#${other.seq}] @${other.from} -> ${other.to.map((t) => `@${t}`).join(', ')}: ${other.preview}`);
    }
  }

  const lastUnreadSeq = proj.unread[proj.unread.length - 1].seq;
  await writeMsgReadOutput(lines.join('\n') + '\n');
  appendEvent(ctx.eventsPath, {
    type: 'inbox_read',
    from: handle,
    up_to: lastUnreadSeq,
  });

  return 0;
}

// ------------------- crew ask -------------------
async function handleAsk(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew ask "question" --choice <A> --choice <B> ... [--mission <id>]

Options:
  --choice <text>     Available choice for human to select
  --mission <id>      Target mission ID (if outside mission context)
`);
    return 0;
  }
  const usage = 'Usage: crew ask "question" --choice <A> --choice <B> ... [--mission <id>]';
  let missionId: string | undefined;
  const choices: string[] = [];
  const textParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--choice') {
      const value = readValue(args, i, arg, usage);
      if (value.trim() === '') throwUsage('Error: --choice requires a non-empty value.', usage);
      choices.push(value);
      i++;
    } else if (arg === '--mission') {
      missionId = readValue(args, i, arg, usage);
      i++;
    } else if (isFlagLike(arg)) {
      unknownArgument(arg, usage);
    } else {
      textParts.push(arg);
    }
  }

  requireWriteMissionContext(missionId, 'crew ask', usage);

  const question = textParts.join(' ').trim();
  if (!question) {
    throwUsage('Error: empty question.', usage);
  }

  const ctx = findMission({ missionId });
  const from = process.env.CREW_HANDLE || 'human';

  const event = appendEvent(ctx.eventsPath, {
    type: 'question',
    from,
    body: question,
    choices,
  });

  console.log(`[#${event.seq}] Question #${event.qid} posted: "${question}"`);
  if (choices.length > 0) {
    console.log(`Choices: ${choices.map((c, idx) => `[${idx + 1}] ${c}`).join('  ')}`);
  }
  return 0;
}

function readRosterMembers(
  rosterPath: string,
  eventsPath?: string
): Array<{ handle: string; left?: boolean; joined_seq?: number }> {
  try {
    const roster = JSON.parse(fs.readFileSync(rosterPath, 'utf-8'));
    if (!eventsPath) {
      return Array.isArray(roster?.members) ? roster.members : [];
    }
    const merged = mergeRosterLeftEvents(roster, readEvents(eventsPath));
    return Array.isArray(merged?.members) ? merged.members : [];
  } catch {
    return [];
  }
}

function summarizeQuestions(events: CrewEvent[]): {
  questions: QuestionEvent[];
  answeredQids: Set<number>;
  pending: QuestionEvent[];
} {
  const questions: QuestionEvent[] = [];
  const answeredQids = new Set<number>();
  for (const ev of events) {
    if (ev.type === 'question') {
      questions.push(ev as QuestionEvent);
    } else if (ev.type === 'answer') {
      answeredQids.add((ev as AnswerEvent).qid);
    }
  }
  const pending = questions.filter((q) => !answeredQids.has(q.qid || q.seq));
  return { questions, answeredQids, pending };
}

function formatPendingQuestions(pending: QuestionEvent[]): string {
  if (pending.length === 0) {
    return 'No pending questions.';
  }
  return pending
    .map((q) => {
      const qid = q.qid || q.seq;
      const choicesStr = q.choices?.length ? ` [${q.choices.join(' / ')}]` : '';
      return `  #${qid} (@${q.from}): ${q.body}${choicesStr}`;
    })
    .join('\n');
}

// ------------------- crew answer -------------------
async function handleAnswer(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew answer <qid> <choice> [--note <text>] [--mission <id>]

Arguments:
  <qid>               Question seq / ID to answer
  <choice>            Selected choice text or 1-based index

Options:
  --note <text>       Optional note / reason
  --mission <id>      Target mission ID (if outside mission context)
`);
    return 0;
  }
  const usage = 'Usage: crew answer <qid> <choice> [--note <text>] [--mission <id>]';
  let missionId: string | undefined;
  let note: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--note') {
      note = readValue(args, i, arg, usage);
      i++;
    } else if (arg === '--mission') {
      missionId = readValue(args, i, arg, usage);
      i++;
    } else if (isFlagLike(arg)) {
      unknownArgument(arg, usage);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 2) {
    throwUsage('Error: answer requires exactly <qid> and <choice>.', usage);
  }

  requireWriteMissionContext(missionId, 'crew answer', usage);

  const qid = parseIntegerValue(positional[0], '<qid>', { min: 1, usage });
  const choiceInput = positional[1];

  const ctx = findMission({ missionId });
  const events = readEvents(ctx.eventsPath);
  const { questions, answeredQids, pending } = summarizeQuestions(events);
  const questionEvent = questions.find((q) => q.qid === qid || q.seq === qid);

  const failWithPending = (reason: string): number => {
    console.error(reason);
    console.error('Pending questions:\n' + formatPendingQuestions(pending));
    return 1;
  };

  if (!questionEvent) {
    return failWithPending(`Question #${qid} not found.`);
  }
  if (answeredQids.has(qid)) {
    return failWithPending(`Question #${qid} is already answered.`);
  }

  // Resolve choice (by 1-based index or matching text)
  let resolvedChoice = choiceInput;
  const choices = questionEvent.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const index = /^[+-]?\d+$/.test(choiceInput) ? Number(choiceInput) : NaN;
    if (index >= 1 && index <= choices.length) {
      resolvedChoice = choices[index - 1];
    } else if (!choices.includes(choiceInput)) {
      console.error(`Invalid choice "${choiceInput}". Available: ${choices.map((c, i) => `[${i + 1}] ${c}`).join(', ')}`);
      return 2;
    }
  }

  appendEvent(ctx.eventsPath, {
    type: 'answer',
    from: 'human',
    qid,
    choice: resolvedChoice,
    note,
  });

  console.log(`Answered Question #${qid} with: "${resolvedChoice}"${note ? ` (${note})` : ''}`);
  return 0;
}

// ------------------- mission commands ... -------------------
async function handleMission(args: string[], rex: RexAdapter): Promise<number> {
  const op = args[0];
  if (!op || op === '--help' || op === '-h') {
    console.log(`Usage: crew start | ls | show | stop | attach | feed | add-role | remove-role
`);
    return 0;
  }

  if (op === 'start') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew start --crew <name> --title <t> (--goal-file <p> | --goal <text>) [--cwd <dir>] [--json]

Options:
  --crew <name>       Crew template name (e.g. pair)
  --title <text>      Mission title
  --goal <text>       Mission goal text
  --goal-file <path>  Path to mission goal markdown file
  --cwd <dir>         Working directory (default: current directory)
  --json              Output result as JSON
`);
      return 0;
    }
    const usage = 'Usage: crew start --crew <name> --title <t> (--goal-file <p> | --goal <text>) [--cwd <dir>] [--json]';
    let crewName = '';
    let title = '';
    let goal = '';
    let goalProvided = false;
    let goalFile: string | undefined;
    let cwd = process.cwd();
    let asJson = false;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--crew') {
        crewName = readValue(args, i, arg, usage);
        i++;
      } else if (arg === '--title') {
        title = readValue(args, i, arg, usage);
        i++;
      } else if (arg === '--goal') {
        goal = readValue(args, i, arg, usage);
        goalProvided = true;
        i++;
      } else if (arg === '--goal-file') {
        goalFile = readValue(args, i, arg, usage);
        i++;
      } else if (arg === '--cwd') {
        cwd = readValue(args, i, arg, usage);
        if (cwd.trim() === '') throwUsage('Error: --cwd requires a non-empty directory.', usage);
        i++;
      } else if (arg === '--json') {
        asJson = true;
      } else {
        unknownArgument(arg, usage);
      }
    }

    if (goalProvided && goalFile !== undefined) {
      throwUsage('Error: use either --goal or --goal-file, not both.', usage);
    }
    if (goalFile !== undefined) {
      goal = readTextFileForFlag(goalFile, '--goal-file', usage);
    }

    if (!crewName.trim() || !title.trim() || !goal.trim()) {
      throwUsage('Error: mission start requires non-empty --crew, --title, and (--goal or --goal-file).', usage);
    }

    const res = await startMission({ crewName, title, goal, cwd }, rex);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Mission started: ${res.context.id} (${res.sessionLabel})`);
    }
    return 0;
  }

  if (op === 'ls') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew ls [--json]

Options:
  --json              Output list as JSON
`);
      return 0;
    }
    const usage = 'Usage: crew ls [--json]';
    let asJson = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--json') {
        asJson = true;
      } else {
        unknownArgument(arg, usage);
      }
    }

    let rexProbeError: unknown;
    let rexProbeFailed = false;
    const missions = await listMissions({
      rex,
      onRexError: (err) => {
        rexProbeFailed = true;
        rexProbeError = err;
      },
    });
    if (asJson) {
      console.log(JSON.stringify(missions, null, 2));
    } else {
      const showCwd = new Set(missions.map((m) => path.resolve(m.cwd || process.cwd()))).size > 1;
      for (const m of missions) {
        const suffix = showCwd && m.cwd ? ` — ${m.cwd}` : '';
        console.log(`${m.id.padEnd(28)} ${m.status.padEnd(8)} ${m.title}${suffix}`);
      }
      if (missions.length === 0) {
        console.log(`No missions found. Active missions are discovered through Rex; local history is read from ${path.join(process.cwd(), '.crew')}.`);
      }
    }
    if (rexProbeFailed) {
      warnRexUnreachable(rexProbeError);
      return 3;
    }
    return 0;
  }

  if (op === 'show') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew show [<id>] [--json]

Options:
  --json              Output mission details as JSON
`);
      return 0;
    }
    const usage = 'Usage: crew show [<id>] [--json]';
    let asJson = false;
    const positional: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--json') {
        asJson = true;
      } else if (isFlagLike(arg)) {
        unknownArgument(arg, usage);
      } else {
        positional.push(arg);
      }
    }
    if (positional.length > 1) {
      throwUsage(`Unexpected argument: ${positional[1]}`, usage);
    }
    const id = positional[0];

    let rexProbeError: unknown;
    let rexProbeFailed = false;
    const detail = await showMission(id, {
      rex,
      onRexError: (err) => {
        rexProbeFailed = true;
        rexProbeError = err;
      },
    });
    if (asJson) {
      console.log(JSON.stringify(detail, null, 2));
    } else {
      console.log(`Mission: ${detail.id}`);
      console.log(`Title:   ${detail.title}`);
      console.log(`Status:  ${detail.status}`);
      console.log(`State:   ${detail.missionState || 'unknown'}`);
      console.log(`CWD:     ${detail.cwd}`);
      console.log(`Rex:     ${detail.rexSessionId}`);
      console.log('Members:');
      for (const m of detail.roster) {
        const st = detail.memberStatuses[m.handle];
        let stPart = 'unknown';
        if (m.left) {
          stPart = 'left';
        } else if (st) {
          stPart = st.msg ? `${st.state} (${st.msg})` : st.state;
        }
        console.log(`  - @${m.handle} (${m.role}, ${m.runtime}) [${stPart}] block: ${m.block_id || '(none)'}`);
      }
      console.log('\nRECENT WARNINGS:');
      if (detail.warnings && detail.warnings.length > 0) {
        for (const w of detail.warnings) {
          const time = w.ts ? `[${w.ts.slice(11, 19)}] ` : '';
          const target = w.handle ? `@${w.handle}: ` : '';
          console.log(`  - ${time}${target}${w.message}`);
        }
      } else {
        console.log('  None');
      }
    }
    if (rexProbeFailed) {
      warnRexUnreachable(rexProbeError);
      return 3;
    }
    return 0;
  }

  if (op === 'stop') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew stop <id>

Arguments:
  <id>                Mission ID to stop
`);
      return 0;
    }
    const usage = 'Usage: crew stop <id>';
    const id = parseExactlyOnePositional(args.slice(1), usage, 'mission id');
    await stopMission(id, rex);
    console.log(`Mission stopped: ${id}`);
    return 0;
  }

  if (op === 'attach') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew attach <id>

Arguments:
  <id>                Mission ID to attach
`);
      return 0;
    }
    const usage = 'Usage: crew attach <id>';
    const id = parseExactlyOnePositional(args.slice(1), usage, 'mission id');
    await attachMission(id, rex);
    return 0;
  }

  if (op === 'feed') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew feed [<id>] [--mission <id>] [--follow] [--types <t1,t2>] [--from <handle>] [--since <seq>] [--json]

Options:
  --mission <id>      Target mission ID
  --follow            Follow feed in real time
  --types <t1,t2>     Filter event types (comma-separated)
  --from <handle>     Filter events from specific handle
  --since <seq>       Filter events since seq (inclusive)
  --json              Output raw NDJSON
`);
      return 0;
    }
    const usage = 'Usage: crew feed [<id>] [--mission <id>] [--follow] [--types <t1,t2>] [--from <handle>] [--since <seq>] [--json]';
    let missionId: string | undefined;
    let follow = false;
    let types: string[] | undefined;
    let from: string | undefined;
    let since: number | undefined;
    let asJson = false;
    const positional: string[] = [];

    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--mission') {
        missionId = readValue(args, i, a, usage);
        i++;
      } else if (a === '--follow') {
        follow = true;
      } else if (a === '--types') {
        const rawTypes = readValue(args, i, a, usage);
        types = rawTypes.split(',').map((s) => s.trim()).filter(Boolean);
        if (types.length === 0) {
          throwUsage('Error: --types requires a comma-separated list of types.', usage);
        }
        i++;
      } else if (a === '--from') {
        const rawFrom = readValue(args, i, a, usage);
        from = rawFrom.replace(/^@/, '');
        if (!from) throwUsage('Error: --from requires a non-empty handle.', usage);
        i++;
      } else if (a === '--since') {
        since = readIntValue(args, i, a, { min: 0, usage });
        i++;
      } else if (a === '--json') {
        asJson = true;
      } else if (isFlagLike(a)) {
        unknownArgument(a, usage);
      } else {
        positional.push(a);
      }
    }

    validateMissionFlagValue(missionId, usage);
    if (positional.length > 1) {
      throwUsage(`Unexpected argument: ${positional[1]}`, usage);
    }
    if (missionId && positional.length === 1) {
      throwUsage('Error: use either positional mission id or --mission, not both.', usage);
    }
    if (!missionId && positional.length > 0) {
      missionId = positional[0];
    }

    const ctx = findMission({ missionId });
    if (!fs.existsSync(ctx.eventsPath)) {
      console.error(`Events not found at ${ctx.eventsPath}`);
      return 1;
    }

    const printFeedEvent = (ev: CrewEvent): void => {
      if (asJson) {
        console.log(JSON.stringify(ev));
      } else {
        console.log(`[#${ev.seq}] ${ev.ts.slice(11, 19)} ${formatFeedEventLine(ev)}`);
      }
    };

    if (follow) {
      const controller = new AbortController();
      const shutdown = () => controller.abort();
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      try {
        await followMissionFeed(ctx.eventsPath, {
          types,
          from,
          since,
          signal: controller.signal,
          onEvent: printFeedEvent,
        });
      } finally {
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
      }
      return 0;
    }

    const events = readEvents(ctx.eventsPath);
    const filtered = filterFeedEvents(events, { types, from, since });
    for (const ev of filtered) {
      printFeedEvent(ev);
    }
    return 0;
  }

  const resolvePositionalTarget = (
    positional: string[],
    flagMissionId: string | undefined,
    flagTarget: string,
    usage: string
  ): { missionId: string | undefined; target: string } => {
    if (flagTarget && positional.length > 0) {
      throwUsage(`Unexpected argument: ${positional[0]}`, usage);
    }
    if (positional.length === 0) {
      return { missionId: flagMissionId, target: flagTarget };
    }
    if (positional.length === 1) {
      return { missionId: flagMissionId, target: positional[0] };
    }
    if (positional.length === 2 && !flagMissionId) {
      // 兼容旧的 “<mission> <target>” 形式；在 mission 外仍不会被接受，
      // 因为写命令必须显式 --mission（D6）。
      return { missionId: positional[0], target: positional[1] };
    }
    throwUsage(`Unexpected argument: ${positional[flagMissionId ? 1 : 2] || positional[0]}`, usage);
  };

  if (op === 'add-role') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew add-role <role> [--mission <id>] [--handle <h>] [--runtime <r>] [--task <text>] [--arg <arg>]...

Arguments:
  <role>              Role name to add

Options:
  --mission <id>      Target mission ID
  --handle <h>        Explicit handle (default: role name)
  --runtime <r>       Runtime override
  --task <text>       Initial task description for this role
  --arg <arg>         Extra command argument (repeatable)
  --args <a,b...>     Extra arguments comma-separated
`);
      return 0;
    }

    const usage = 'Usage: crew add-role <role> [--mission <id>] [--handle <h>] [--runtime <r>] [--task <text>] [--arg <arg>]...';
    let explicitMissionId: string | undefined;
    let missionId: string | undefined;
    let role = '';
    let handle: string | undefined;
    let runtime: string | undefined;
    let task: string | undefined;
    const extraArgs: string[] = [];
    const positional: string[] = [];

    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--mission') {
        explicitMissionId = readValue(args, i, a, usage);
        missionId = explicitMissionId;
        i++;
      } else if (a === '--role') {
        role = readValue(args, i, a, usage);
        i++;
      } else if (a === '--handle') {
        handle = readValue(args, i, a, usage);
        i++;
      } else if (a === '--runtime') {
        runtime = readValue(args, i, a, usage);
        i++;
      } else if (a === '--task') {
        task = readValue(args, i, a, usage);
        i++;
      } else if (a === '--arg') {
        extraArgs.push(readValue(args, i, a, usage));
        i++;
      } else if (a === '--args') {
        const rawArgs = readValue(args, i, a, usage);
        if (rawArgs.trim() === '') throwUsage('Error: --args requires a non-empty comma-separated list.', usage);
        extraArgs.push(...rawArgs.split(','));
        i++;
      } else if (isFlagLike(a)) {
        unknownArgument(a, usage);
      } else {
        positional.push(a);
      }
    }

    requireWriteMissionContext(explicitMissionId, 'crew add-role', usage);
    ({ missionId, target: role } = resolvePositionalTarget(positional, missionId, role, usage));

    if (!role) {
      throwUsage('Error: mission add-role requires a role name.', usage);
    }

    const res = await addRoleToMission(
      {
        missionId: missionId || '',
        role,
        handle,
        runtime,
        args: extraArgs.length > 0 ? extraArgs : undefined,
        task,
      },
      rex
    );
    console.log(`Added @${res.member.handle} (${res.member.role}, ${res.member.runtime}) to mission ${res.missionId}`);
    return 0;
  }

  if (op === 'remove-role') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew remove-role <handle> [--mission <id>]

Arguments:
  <handle>            Handle of the member to remove

Options:
  --mission <id>      Target mission ID
`);
      return 0;
    }

    const usage = 'Usage: crew remove-role <handle> [--mission <id>]';
    let explicitMissionId: string | undefined;
    let missionId: string | undefined;
    let targetHandle = '';
    const positional: string[] = [];

    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--mission') {
        explicitMissionId = readValue(args, i, a, usage);
        missionId = explicitMissionId;
        i++;
      } else if (a === '--handle') {
        targetHandle = readValue(args, i, a, usage);
        i++;
      } else if (isFlagLike(a)) {
        unknownArgument(a, usage);
      } else {
        positional.push(a);
      }
    }

    requireWriteMissionContext(explicitMissionId, 'crew remove-role', usage);
    ({ missionId, target: targetHandle } = resolvePositionalTarget(positional, missionId, targetHandle, usage));

    if (!targetHandle) {
      throwUsage('Error: mission remove-role requires a handle.', usage);
    }

    const res = await removeRoleFromMission(
      {
        missionId: missionId || '',
        handle: targetHandle.replace(/^@/, ''),
      },
      rex
    );
    console.log(`Removed @${res.handle} from mission ${res.missionId}`);
    return 0;
  }

  console.error(`Unknown mission command: ${op}`);
  return 2;
}

async function handleDaemon(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew daemon <mission-id>

Arguments:
  <mission-id>        Mission ID to run the daemon for
`);
    return 0;
  }
  const missionId = parseExactlyOnePositional(args, 'Usage: crew daemon <mission-id>', 'mission id');
  return await runDaemon(missionId);
}

async function handleTui(args: string[], rexAdapter?: RexAdapter): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: crew tui <mission-id>

Arguments:
  <mission-id>        Mission ID to attach interactive TUI
`);
    return 0;
  }
  const missionId = parseExactlyOnePositional(args, 'Usage: crew tui <mission-id>', 'mission id');
  try {
    const { runTui } = await import('../tui/runner.js');
    return await runTui({ missionId, rex: rexAdapter });
  } catch (err: any) {
    if (typeof err?.exitCode === 'number') {
      throw err;
    }
    console.error(`Error running TUI: ${err?.message || err}`);
    return 1;
  }
}

