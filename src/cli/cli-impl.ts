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
} from '../core/mission.js';
import type { RexAdapter } from '../rex/adapter.js';
import { CliRexAdapter } from '../rex/cli.js';
import { appendEvent, readEvents } from '../core/events.js';
import { parseRecipients } from '../core/address.js';
import { projectInbox } from '../core/inbox.js';
import { runDaemon } from '../daemon/daemon.js';

export async function main(args: string[], rexAdapter?: RexAdapter): Promise<number> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    return 0;
  }

  const sub = args[0];
  const rex = rexAdapter || new CliRexAdapter();

  try {
    switch (sub) {
      case 'crew':
        return await handleCrew(args.slice(1));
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
      case 'mission':
        return await handleMission(args.slice(1), rex);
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
    return 1;
  }
}

function printHelp() {
  console.log(`crew - Rex-based multi-agent collaboration console

Usage:
  crew mission start --crew <name> --title <t> (--goal-file <p> | --goal <text>) [--cwd <dir>] [--json]
  crew mission ls [--json]
  crew mission show <id> [--json]
  crew mission stop <id>
  crew mission attach <id>
  crew msg post [--to <handle>]... [--file <path>] [--report <path>] [text]
  crew msg read [--all] [--since <seq>] [--from <handle>]
  crew ask "question" --choice <A> --choice <B> ...
  crew answer <qid> <choice> [--note <text>]
  crew brief
  crew roster
  crew crew ls | show <name> | check <name>
  crew role ls | show <name>
  crew daemon <id>
  crew tui <id>
`);
}

// ------------------- crew crew ... -------------------
async function handleCrew(args: string[]): Promise<number> {
  const op = args[0];
  if (!op || op === '--help' || op === '-h') {
    console.log(`Usage: crew crew <subcommand> [options]

Subcommands:
  ls                  List available crew templates
  show <name>         Show configuration of a crew template
  check <name>        Validate a crew configuration
`);
    return 0;
  }
  const bundle = loadConfig();

  if (op === 'ls') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('Usage: crew crew ls');
      return 0;
    }
    for (const [name, cfg] of bundle.crews.entries()) {
      console.log(`${name.padEnd(16)} ${cfg.description || ''}`);
    }
    return 0;
  }

  if (op === 'show') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log('Usage: crew crew show <name>');
      return 0;
    }
    const name = args[1];
    if (!name) {
      console.error('Usage: crew crew show <name>');
      return 2;
    }
    const crew = bundle.crews.get(name);
    if (!crew) {
      console.error(`Crew "${name}" not found.`);
      return 1;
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
      console.log('Usage: crew crew check <name>');
      return 0;
    }
    const name = args[1];
    if (!name) {
      console.error('Usage: crew crew check <name>');
      return 2;
    }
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
    const name = args[1];
    if (!name) {
      console.error('Usage: crew role show <name>');
      return 2;
    }
    const role = bundle.roles.get(name);
    if (!role) {
      console.error(`Role "${name}" not found.`);
      return 1;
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
  const missionFlagIdx = args.indexOf('--mission');
  const missionId = missionFlagIdx !== -1 ? args[missionFlagIdx + 1] : undefined;
  const ctx = findMission({ missionId });

  if (!fs.existsSync(ctx.rosterPath)) {
    console.error(`Roster not found at ${ctx.rosterPath}`);
    return 1;
  }

  const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
  const currentHandle = process.env.CREW_HANDLE;

  console.log(`Mission: ${ctx.id} (${ctx.title})`);
  console.log('Roster:');
  for (const m of roster.members) {
    const isCurrent = m.handle === currentHandle ? ' (you)' : '';
    console.log(`  @${m.handle}${isCurrent} - ${m.role} [${m.runtime}]`);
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
  const missionFlagIdx = args.indexOf('--mission');
  const missionId = missionFlagIdx !== -1 ? args[missionFlagIdx + 1] : undefined;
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
  let missionId: string | undefined;
  let reportPath: string | undefined;
  let filePath: string | undefined;
  const explicitTo: string[] = [];
  const textParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--mission') {
      missionId = args[++i];
    } else if (arg === '--to') {
      explicitTo.push(args[++i]);
    } else if (arg === '--report') {
      reportPath = args[++i];
    } else if (arg === '--file') {
      filePath = args[++i];
    } else {
      textParts.push(arg);
    }
  }

  let body = textParts.join(' ').trim();
  if (filePath) {
    if (!fs.existsSync(filePath)) {
      console.error(`File not found: ${filePath}`);
      return 2;
    }
    body = fs.readFileSync(filePath, 'utf-8').trim();
  }

  if (!body) {
    console.error('Error: Empty message body.');
    return 2;
  }

  const ctx = findMission({ missionId });
  let knownHandles: string[] = [];
  if (fs.existsSync(ctx.rosterPath)) {
    try {
      const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
      knownHandles = roster.members.map((m: any) => m.handle);
    } catch {}
  }

  let recipients: string[];
  try {
    recipients = parseRecipients(body, explicitTo.length > 0 ? explicitTo : undefined, knownHandles);
  } catch (err: any) {
    console.error(`Error: ${err.message}`);
    return 2;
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
    body,
    attrs: Object.keys(attrs).length > 0 ? attrs : undefined,
  });

  const dest = recipients.length > 0 ? recipients.map((r) => `@${r}`).join(', ') : 'all';
  console.log(`[#${event.seq}] @${from} -> ${dest}: ${body.slice(0, 80)}`);
  return 0;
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
  let isAll = false;
  let sinceSeq: number | undefined;
  let fromHandle: string | undefined;
  let missionId: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all') {
      isAll = true;
    } else if (arg === '--since') {
      sinceSeq = parseInt(args[++i], 10);
    } else if (arg === '--from') {
      fromHandle = args[++i];
    } else if (arg === '--mission') {
      missionId = args[++i];
    }
  }

  const ctx = findMission({ missionId });
  const handle = process.env.CREW_HANDLE || 'human';
  const events = readEvents(ctx.eventsPath);

  let joinedSeq = 0;
  if (fs.existsSync(ctx.rosterPath)) {
    try {
      const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
      const me = roster.members.find((m: any) => m.handle === handle);
      if (me && typeof me.joined_seq === 'number') {
        joinedSeq = me.joined_seq;
      }
    } catch {}
  }

  // §5.3: --since / --from 只用于查看，不确认
  if (sinceSeq !== undefined || fromHandle !== undefined) {
    let filtered = events.filter((e) => e.type === 'message' || e.type === 'answer');
    if (sinceSeq !== undefined) {
      filtered = filtered.filter((e) => e.seq >= sinceSeq!);
    }
    if (fromHandle !== undefined) {
      filtered = filtered.filter((e) => e.from === fromHandle);
    }

    if (filtered.length === 0) {
      console.log('No messages matching filter.');
      return 0;
    }

    for (const e of filtered) {
      const toStr = (e as any).to?.length ? (e as any).to.map((t: string) => `@${t}`).join(', ') : 'all';
      console.log(`[#${e.seq}] ${e.ts} @${e.from} -> ${toStr}\n  ${(e as any).body || ''}`);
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

    for (const msg of proj.allInboxMessages) {
      const toStr = msg.to.length ? msg.to.map((t) => `@${t}`).join(', ') : 'all';
      console.log(`[#${msg.seq}] @${msg.from} -> ${toStr}\n  ${msg.body}`);
      if (msg.attrs?.report) {
        console.log(`  Report: ${msg.attrs.report}`);
      }
    }

    const lastSeq = proj.allInboxMessages[proj.allInboxMessages.length - 1].seq;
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

  for (const msg of proj.unread) {
    const toStr = msg.to.length ? msg.to.map((t) => `@${t}`).join(', ') : 'all';
    console.log(`[#${msg.seq}] @${msg.from} -> ${toStr}\n  ${msg.body}`);
    if (msg.attrs?.report) {
      console.log(`  Report: ${msg.attrs.report}`);
    }
  }

  if (proj.otherMessages.length > 0) {
    console.log('\n--- Recent messages between other members ---');
    for (const other of proj.otherMessages) {
      console.log(`  [#${other.seq}] @${other.from} -> ${other.to.map((t) => `@${t}`).join(', ')}: ${other.preview}`);
    }
  }

  // Flush stdout before confirming read
  const lastUnreadSeq = proj.unread[proj.unread.length - 1].seq;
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
  let missionId: string | undefined;
  const choices: string[] = [];
  const textParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--choice') {
      choices.push(args[++i]);
    } else if (arg === '--mission') {
      missionId = args[++i];
    } else {
      textParts.push(arg);
    }
  }

  const question = textParts.join(' ').trim();
  if (!question) {
    console.error('Usage: crew ask "question" --choice <A> --choice <B> ...');
    return 2;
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
  let missionId: string | undefined;
  let note: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--note') {
      note = args[++i];
    } else if (arg === '--mission') {
      missionId = args[++i];
    } else {
      positional.push(arg);
    }
  }

  if (positional.length < 2) {
    console.error('Usage: crew answer <qid> <choice> [--note <text>]');
    return 2;
  }

  const qid = parseInt(positional[0], 10);
  const choiceInput = positional[1];

  const ctx = findMission({ missionId });
  const events = readEvents(ctx.eventsPath);
  const questionEvent = events.find((e) => e.type === 'question' && (e.qid === qid || e.seq === qid));

  if (!questionEvent) {
    console.error(`Question #${qid} not found.`);
    return 1;
  }

  // Resolve choice (by 1-based index or matching text)
  let resolvedChoice = choiceInput;
  const choices = (questionEvent as any).choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const num = parseInt(choiceInput, 10);
    if (!isNaN(num) && num >= 1 && num <= choices.length) {
      resolvedChoice = choices[num - 1];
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

// ------------------- crew mission ... -------------------
async function handleMission(args: string[], rex: RexAdapter): Promise<number> {
  const op = args[0];
  if (!op || op === '--help' || op === '-h') {
    console.log(`Usage: crew mission <subcommand> [options]

Subcommands:
  start     Start a new mission
  ls        List all missions
  show      Show mission details and recent warnings
  stop      Stop a mission
  attach    Focus to mission console in Rex
`);
    return 0;
  }

  if (op === 'start') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew mission start --crew <name> --title <t> (--goal-file <p> | --goal <text>) [--cwd <dir>] [--json]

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
    let crewName = '';
    let title = '';
    let goal = '';
    let cwd = process.cwd();
    let asJson = false;

    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--crew' && args[i + 1]) {
        crewName = args[++i];
      } else if (args[i] === '--title' && args[i + 1]) {
        title = args[++i];
      } else if (args[i] === '--goal' && args[i + 1]) {
        goal = args[++i];
      } else if (args[i] === '--goal-file' && args[i + 1]) {
        const p = args[++i];
        goal = fs.readFileSync(p, 'utf-8');
      } else if (args[i] === '--cwd' && args[i + 1]) {
        cwd = args[++i];
      } else if (args[i] === '--json') {
        asJson = true;
      }
    }

    if (!crewName || !title || !goal) {
      console.error('Usage: crew mission start --crew <name> --title <t> (--goal-file <p> | --goal <text>) [--cwd <dir>] [--json]');
      return 2;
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
      console.log(`Usage: crew mission ls [--json]

Options:
  --json              Output list as JSON
`);
      return 0;
    }
    const asJson = args.includes('--json');
    const missions = await listMissions({ rex });
    if (asJson) {
      console.log(JSON.stringify(missions, null, 2));
    } else {
      for (const m of missions) {
        console.log(`${m.id.padEnd(28)} ${m.status.padEnd(8)} ${m.title}`);
      }
    }
    return 0;
  }

  if (op === 'show') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew mission show <id> [--json]

Options:
  --json              Output mission details as JSON
`);
      return 0;
    }
    const id = args[1];
    const asJson = args.includes('--json');
    const detail = await showMission(id, { rex });
    if (asJson) {
      console.log(JSON.stringify(detail, null, 2));
    } else {
      console.log(`Mission: ${detail.id}`);
      console.log(`Title:   ${detail.title}`);
      console.log(`Status:  ${detail.status}`);
      console.log(`CWD:     ${detail.cwd}`);
      console.log(`Rex:     ${detail.rexSessionId}`);
      console.log('Members:');
      for (const m of detail.roster) {
        console.log(`  - @${m.handle} (${m.role}, ${m.runtime}) block: ${m.block_id || '(none)'}`);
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
    return 0;
  }

  if (op === 'stop') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew mission stop <id>

Arguments:
  <id>                Mission ID to stop
`);
      return 0;
    }
    const id = args[1];
    if (!id) {
      console.error('Usage: crew mission stop <id>');
      return 2;
    }
    await stopMission(id, rex);
    console.log(`Mission stopped: ${id}`);
    return 0;
  }

  if (op === 'attach') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`Usage: crew mission attach <id>

Arguments:
  <id>                Mission ID to attach
`);
      return 0;
    }
    const id = args[1];
    if (!id) {
      console.error('Usage: crew mission attach <id>');
      return 2;
    }
    await attachMission(id, rex);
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
  const missionId = args[0];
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
  const missionId = args[0];
  try {
    const { runTui } = await import('../tui/runner.js');
    return await runTui({ missionId, rex: rexAdapter });
  } catch (err: any) {
    console.error(`Error running TUI: ${err?.message || err}`);
    return 1;
  }
}

