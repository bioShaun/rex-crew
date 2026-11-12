// PROTOTYPE — throwaway. Not production code; no tests, minimal error handling.
// Question it answers:
//   1. Does the crew console layout (feed + composer on the left, role cards on the right)
//      feel right inside Rex.app, including Chinese IME input and scrolling?
//   2. Can Rex `program_status_changed` events drive the role cards live?
//
// Run (from this directory):
//   bun install
//   bun tui-proto.tsx                      # scripted fake mission, default crew "pair" (planner + executor)
//   bun tui-proto.tsx --crew trio          # scripted fake mission, a custom 3-role crew (later-phase example)
//   bun tui-proto.tsx --rex <session>      # live: one card per block of a Rex session, status from Rex events
//
// Keys: Tab / Shift+Tab switch focus (composer → roles → feed); in composer, Tab after "@pre" completes a handle.
//       Composer: Enter send · "@h1 @h2 text" addresses members · "/a <n> [note]" answers the pending question.
//       Roles: ↑↓ select · Enter jump to the member's pane (rex focus).  Feed: ↑↓ PgUp PgDn End.  Ctrl+C quit.
// Nothing is persisted. In --rex mode nothing is typed into any agent; jump is the only Rex write.

import {spawn, spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {useEffect, useMemo, useRef, useState} from 'react';
import {Box, Text, render, useApp, useBoxMetrics, useCursor, useInput, useWindowSize} from 'ink';
import stringWidth from 'string-width';

type RunState = 'starting' | 'working' | 'done' | 'idle' | 'needs_you' | 'stopped' | 'unknown'; // Rex reports working / idle / done
type Delivery = 'idle' | 'queued_busy' | 'confirming' | 'unsubmitted' | 'held_draft';

interface Member {
	handle: string;
	role: string; // human-readable role name from the crew definition
	runtime: string; // agent binary, e.g. claude / codex / droid
	block?: string; // Rex block id
	state: RunState;
	msg: string;
	unread: number;
	delivery: Delivery;
	last?: string;
}

interface FeedItem {
	id: number;
	ts: Date;
	kind: 'message' | 'question' | 'answer' | 'system' | 'warning';
	from: string; // 'human' | handle | 'crew'
	to: string[]; // [] = broadcast
	body: string;
	choices?: string[];
	answered?: string;
}

// Identities are only: the human (this console) and agent members. Roles are user-defined;
// "pair" (planner + executor) is the phase-1 default crew, "trio" shows a later custom combination.
const CREWS: Record<string, {title: string; members: Pick<Member, 'handle' | 'role' | 'runtime'>[]}> = {
	pair: {
		title: '修复登录超时 bug',
		members: [
			{handle: 'planner', role: '规划、派工单、独立验收', runtime: 'pi'},
			{handle: 'executor', role: '在工单范围内实施', runtime: 'devin'},
		],
	},
	trio: {
		title: '探针 panel v2 交付整理',
		members: [
			{handle: 'architect', role: '拆分任务、定口径', runtime: 'claude'},
			{handle: 'analyst', role: '跑分析、出表', runtime: 'codex'},
			{handle: 'qa', role: '复算关键统计，只读', runtime: 'droid'},
		],
	},
};

const args = process.argv.slice(2);
const argOf = (flag: string) => {
	const i = args.indexOf(flag);
	return i >= 0 ? args[i + 1] : undefined;
};
const REX_SESSION = argOf('--rex');
const CREW = CREWS[argOf('--crew') ?? 'pair'] ?? CREWS.pair;

let nextId = 1;
const item = (p: Omit<FeedItem, 'id' | 'ts'>): FeedItem => ({id: nextId++, ts: new Date(), ...p});

// Runner addressing rule: consecutive leading @handles address the message; none = broadcast.
function parseAddress(text: string, handles: string[]) {
	const to: string[] = [];
	let rest = text.trimStart();
	for (;;) {
		const m = rest.match(/^@([a-z0-9][a-z0-9_-]*)[,:]?\s+/);
		if (!m || !handles.includes(m[1])) break;
		to.push(m[1]);
		rest = rest.slice(m[0].length);
	}
	return {to, body: rest};
}

function missionState(members: Member[], feed: FeedItem[]) {
	if (feed.some(f => f.kind === 'question' && !f.answered) || members.some(m => m.state === 'needs_you')) return 'NEEDS YOU';
	if (members.some(m => m.state === 'working' || m.state === 'starting')) return 'WORKING';
	if (members.some(m => m.unread > 0)) return 'WORKING';
	return 'SETTLED';
}

// ---------- data sources ----------

type Dispatch = {
	setMembers: (f: (m: Member[]) => Member[]) => void;
	push: (i: FeedItem) => void;
};

const patch = (handle: string, p: Partial<Member>) => (ms: Member[]) => ms.map(m => (m.handle === handle ? {...m, ...p} : m));

function runFakeScript({setMembers, push}: Dispatch, h: string[]) {
	const [lead, worker, third] = h;
	const steps: [number, () => void][] = [
		[800, () => setMembers(ms => ms.map(m => ({...m, state: 'done', msg: 'idle'})))],
		[1200, () => {
			push(item({kind: 'message', from: 'human', to: [lead], body: `目标：${CREW.title}。范围、验收见 brief.md；不提交、不推送。`}));
			setMembers(patch(lead, {unread: 1, delivery: 'confirming'}));
		}],
		[1800, () => {
			push(item({kind: 'system', from: 'crew', to: [], body: `@${lead} 已读收件箱 (inbox_read)`}));
			setMembers(patch(lead, {unread: 0, delivery: 'idle', state: 'working', msg: 'Thinking'}));
		}],
		[3500, () => {
			push(item({kind: 'message', from: lead, to: [worker], body: 'r001 工单：/project/demo/.crew/m01/r001/contract.md（先写测试，贴红灯）'}));
			setMembers(ms => patch(worker, {unread: 1, delivery: 'confirming'})(patch(lead, {state: 'done', msg: 'idle', last: `r001 → @${worker}`})(ms)));
		}],
		[1500, () => setMembers(patch(worker, {unread: 0, delivery: 'idle', state: 'working', msg: 'Running tools'}))],
		[2500, () => push(item({kind: 'question', from: lead, to: [], body: '需要你决定：会话超时按 30 分钟还是沿用 15 分钟？', choices: ['30 分钟', '15 分钟']}))],
		...(third
			? ([
					[2000, () => {
						push(item({kind: 'message', from: lead, to: [third], body: `等 @${worker} 交接后复算第 3 节统计，不改文件。`}));
						setMembers(patch(third, {unread: 1, delivery: 'idle'}));
					}],
					[1200, () => setMembers(patch(third, {unread: 0, state: 'working', msg: 'Reading'}))],
					[2500, () => setMembers(patch(third, {state: 'done', msg: 'idle · 等待交接'}))],
				] as [number, () => void][])
			: []),
		[2000, () => {
			push(item({kind: 'message', from: 'human', to: [worker], body: '只改 src/session/ 下的文件。'}));
			setMembers(patch(worker, {unread: 1, delivery: 'queued_busy'}));
			push(item({kind: 'system', from: 'crew', to: [], body: `@${worker} 正在工作，消息排队，turn 结束后投递`}));
		}],
		[4000, () => {
			setMembers(patch(worker, {state: 'done', msg: 'idle', delivery: 'confirming'}));
		}],
		[1200, () => setMembers(patch(worker, {unread: 0, delivery: 'idle', state: 'working', msg: 'Thinking'}))],
		[3000, () => {
			push(item({kind: 'message', from: worker, to: [lead], body: 'r001 ready：report=/project/demo/.crew/m01/r001/report.md；12 passed，红灯证据见 report §2'}));
			setMembers(ms => patch(lead, {unread: 1, delivery: 'unsubmitted'})(patch(worker, {state: 'done', msg: 'idle', last: `r001 ready → @${lead}`})(ms)));
			push(item({kind: 'warning', from: 'crew', to: [], body: `@${lead} 的收件提示仍在输入框里未提交 — 选中它的卡片 Enter 跳过去按回车`}));
		}],
	];
	let t = 0;
	const timers = steps.map(([d, f]) => setTimeout(f, (t += d)));
	return () => timers.forEach(clearTimeout);
}

function startRex(session: string, {setMembers, push}: Dispatch) {
	const ls = spawnSync('rex', ['block', 'ls', '-s', session, '--json'], {encoding: 'utf8'});
	if (ls.status !== 0) {
		push(item({kind: 'warning', from: 'crew', to: [], body: `rex block ls 失败：${ls.stderr.trim()}`}));
		return () => {};
	}
	const blocks: {block_id: string; label: string; flavor?: string}[] = JSON.parse(ls.stdout).blocks;
	const members: Member[] = blocks
		.filter(b => (b.flavor ?? '').includes('terminal'))
		.map((b, i) => {
			const ps = spawnSync('rex', ['block', 'call', '-s', session, '-b', b.block_id, 'program_status'], {encoding: 'utf8'});
			const rec = ps.status === 0 ? JSON.parse(ps.stdout).records?.[0] : undefined;
			return {
				handle: `${b.label}-${b.block_id.slice(-4)}`,
				role: '(rex block)',
				runtime: rec?.app ?? '?',
				block: b.block_id,
				state: (rec?.state as RunState) ?? 'unknown',
				msg: rec?.msg ?? '',
				unread: 0,
				delivery: 'idle',
			};
		});
	setMembers(() => members);
	push(item({kind: 'system', from: 'crew', to: [], body: `rex 模式：${members.length} 个 terminal block；监听 rex events -s ${session}（原型不向 agent 投递）`}));

	const ev = spawn('rex', ['events', '-s', session, '--json'], {stdio: ['ignore', 'pipe', 'ignore']});
	createInterface({input: ev.stdout}).on('line', line => {
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			return;
		}
		const be = e?.payload?.event;
		if (be?.type !== 'block_event' || be.payload?.name !== 'program_status_changed') return;
		const {block_id} = be.payload;
		const rec = be.payload.payload?.record ?? {};
		setMembers(ms =>
			ms.map(m => (m.block === block_id ? {...m, state: (rec.state as RunState) ?? 'unknown', msg: rec.msg ?? '', runtime: rec.app ?? m.runtime} : m)),
		);
		push(item({kind: 'system', from: 'crew', to: [], body: `…${block_id.slice(-4)} → ${rec.state ?? '?'} ${rec.msg ?? ''}`}));
	});
	return () => ev.kill();
}

// ---------- view ----------

const STATE_COLOR: Record<RunState, string> = {
	starting: 'gray', working: 'yellow', done: 'green', idle: 'green', needs_you: 'magenta', stopped: 'gray', unknown: 'gray',
};
const DELIVERY_TEXT: Record<Delivery, string> = {
	idle: '', queued_busy: '排队(忙)', confirming: '投递中', unsubmitted: '⚠ 未提交', held_draft: '⚠ 草稿占用',
};
const hhmm = (d: Date) => d.toTimeString().slice(0, 5);
const who = (h: string) => (h === 'human' ? '你' : h === 'crew' ? '·' : `@${h}`);

function FeedLine({f}: {f: FeedItem}) {
	const head = `${hhmm(f.ts)} ${who(f.from)}${f.to.length ? ' → ' + f.to.map(who).join(' ') : f.kind === 'message' ? ' → 全员' : ''}`;
	if (f.kind === 'system') return <Text dimColor>{`${hhmm(f.ts)} ${f.body}`}</Text>;
	if (f.kind === 'warning') return <Text color="red">{`${hhmm(f.ts)} ⚠ ${f.body}`}</Text>;
	if (f.kind === 'question')
		return (
			<Box flexDirection="column" borderStyle="round" borderColor={f.answered ? 'gray' : 'magenta'} paddingX={1} flexShrink={0}>
				<Text color="magenta">{`${head}  ❓ 问你`}</Text>
				<Text>{f.body}</Text>
				<Text>{f.choices?.map((c, i) => `[${i + 1}] ${c}`).join('   ')}</Text>
				<Text dimColor>{f.answered ? `已回答：${f.answered}` : '输入 /a <序号> [附注] 回答'}</Text>
			</Box>
		);
	return (
		<Box flexDirection="column" flexShrink={0}>
			<Text color={f.from === 'human' ? 'cyan' : 'blue'} bold>{head}</Text>
			<Box paddingLeft={2}>
				<Text>{f.body}</Text>
			</Box>
		</Box>
	);
}

function RoleCard({m, selected}: {m: Member; selected: boolean}) {
	return (
		<Box flexDirection="column" borderStyle={selected ? 'double' : 'round'} borderColor={selected ? 'cyan' : 'gray'} paddingX={1} flexShrink={0}>
			<Text>
				<Text color={STATE_COLOR[m.state]}>{m.state === 'working' ? '● ' : '○ '}</Text>
				<Text bold>{m.handle}</Text>
				<Text dimColor>{'  ' + m.runtime}</Text>
			</Text>
			<Text dimColor wrap="truncate-end">{m.role}</Text>
			<Text wrap="truncate-end">
				<Text color={STATE_COLOR[m.state]}>{m.state}</Text>
				{m.msg ? ` · ${m.msg}` : ''}
			</Text>
			<Text wrap="truncate-end">
				{`未读 ${m.unread}`}
				<Text color={m.delivery === 'unsubmitted' || m.delivery === 'held_draft' ? 'red' : 'yellow'}>
					{DELIVERY_TEXT[m.delivery] ? ' · ' + DELIVERY_TEXT[m.delivery] : ''}
				</Text>
			</Text>
			{m.last ? <Text dimColor wrap="truncate-end">{'最近 ' + m.last}</Text> : null}
		</Box>
	);
}

type Focus = 'composer' | 'roles' | 'feed';
const ROLES_W = 36;

function App() {
	const {exit} = useApp();
	const {columns, rows} = useWindowSize();
	const [members, setMembersState] = useState<Member[]>(() =>
		REX_SESSION ? [] : CREW.members.map(m => ({...m, block: `block:fake-${m.handle}`, state: 'starting', msg: '启动中', unread: 0, delivery: 'idle'})),
	);
	const [feed, setFeed] = useState<FeedItem[]>(() => [
		item({kind: 'system', from: 'crew', to: [], body: REX_SESSION ? `原型 · rex 模式 · session ${REX_SESSION}` : `原型 · 模拟任务 · crew 成员 ${CREW.members.map(m => '@' + m.handle).join(' ')}`}),
	]);
	const [focus, setFocus] = useState<Focus>('composer');
	const [sel, setSel] = useState(0);
	const [text, setText] = useState('');
	const [cur, setCur] = useState(0);
	const [toast, setToast] = useState('');
	const [scrollTop, setScrollTop] = useState<number | null>(null); // null = follow bottom

	const dispatch: Dispatch = useMemo(
		() => ({setMembers: f => setMembersState(f), push: i => setFeed(fs => [...fs, i])}),
		[],
	);
	useEffect(() => (REX_SESSION ? startRex(REX_SESSION, dispatch) : runFakeScript(dispatch, CREW.members.map(m => m.handle))), []);

	const handles = members.map(m => m.handle);
	const state = missionState(members, feed);

	// feed scrolling (Ink 8 contentOffsetY pattern)
	const viewRef = useRef(null);
	const contentRef = useRef(null);
	const view = useBoxMetrics(viewRef);
	const content = useBoxMetrics(contentRef);
	const maxTop = Math.max(0, content.height - view.clientHeight);
	const top = scrollTop === null ? maxTop : Math.min(scrollTop, maxTop);
	const scrollBy = (d: number) => {
		const n = Math.max(0, Math.min(maxTop, top + d));
		setScrollTop(n >= maxTop ? null : n);
	};

	// IME: park the real cursor at the composer caret. Layout rows: header(1) + feed(H) + composer box(3) + status(1).
	const {setCursorPosition} = useCursor();
	const prompt = '› ';
	const composerRow = rows - 3; // text row inside the composer border
	setCursorPosition(focus === 'composer' ? {x: 1 + stringWidth(prompt + text.slice(0, cur)), y: composerRow} : undefined);

	const flash = (s: string) => {
		setToast(s);
		setTimeout(() => setToast(t => (t === s ? '' : t)), 4000);
	};

	function submit() {
		const raw = text.trim();
		setText('');
		setCur(0);
		if (!raw) return;
		const ans = raw.match(/^\/a\s+(\d+)\s*(.*)$/);
		if (ans) {
			const q = [...feed].reverse().find(f => f.kind === 'question' && !f.answered);
			const choice = q?.choices?.[Number(ans[1]) - 1];
			if (!q || !choice) return flash('没有待回答的问题，或序号无效');
			const answered = choice + (ans[2] ? `（${ans[2]}）` : '');
			setFeed(fs => [...fs.map(f => (f.id === q.id ? {...f, answered} : f)), item({kind: 'answer', from: 'human', to: [q.from], body: `回答：${answered}`})]);
			setMembersState(patch(q.from, {unread: 1, delivery: 'confirming'}));
			return;
		}
		const {to, body} = parseAddress(raw, handles);
		setFeed(fs => [...fs, item({kind: 'message', from: 'human', to, body})]);
		const targets = to.length ? to : handles;
		setMembersState(ms => ms.map(m => (targets.includes(m.handle) ? {...m, unread: m.unread + 1, delivery: m.state === 'working' ? 'queued_busy' : 'confirming'} : m)));
		setScrollTop(null);
	}

	function completeMention() {
		const before = text.slice(0, cur);
		const m = before.match(/@([a-z0-9_-]*)$/);
		if (!m) return false;
		const hit = handles.find(h => h.startsWith(m[1]) && h !== m[1]);
		if (!hit) return true;
		const next = before.slice(0, before.length - m[1].length) + hit + ' ' + text.slice(cur);
		setText(next);
		setCur(before.length - m[1].length + hit.length + 1);
		return true;
	}

	function jump(m: Member) {
		if (!m?.block) return;
		const cmd = ['focus', '-s', REX_SESSION ?? '<mission-session>', m.block];
		if (!REX_SESSION) return flash(`原型：将执行 rex ${cmd.join(' ')}`);
		const r = spawnSync('rex', cmd, {encoding: 'utf8'});
		flash(r.status === 0 ? `已跳到 ${m.handle}` : `rex focus 失败：${r.stderr.trim()}`);
	}

	useInput((input, key) => {
		if (key.ctrl && input === 'c') return exit();
		if (key.tab) {
			if (focus === 'composer' && !key.shift && completeMention()) return;
			const order: Focus[] = ['composer', 'roles', 'feed'];
			const i = order.indexOf(focus);
			return setFocus(order[(i + (key.shift ? order.length - 1 : 1)) % order.length]);
		}
		if (key.pageUp) return scrollBy(-(view.clientHeight - 1));
		if (key.pageDown) return scrollBy(view.clientHeight - 1);

		if (focus === 'feed') {
			if (key.upArrow) scrollBy(-1);
			else if (key.downArrow) scrollBy(1);
			else if (key.end) setScrollTop(null);
			return;
		}
		if (focus === 'roles') {
			if (key.upArrow) setSel(s => Math.max(0, s - 1));
			else if (key.downArrow) setSel(s => Math.min(members.length - 1, s + 1));
			else if (key.return) jump(members[sel]);
			return;
		}
		// composer
		if (key.return) return submit();
		if (key.leftArrow) return setCur(c => Math.max(0, c - 1));
		if (key.rightArrow) return setCur(c => Math.min(text.length, c + 1));
		if (key.ctrl && input === 'a') return setCur(0);
		if (key.ctrl && input === 'e') return setCur(text.length);
		if (key.ctrl && input === 'u') return (setText(text.slice(cur)), setCur(0));
		if (key.backspace || key.delete) {
			if (cur === 0) return;
			setText(text.slice(0, cur - 1) + text.slice(cur));
			return setCur(cur - 1);
		}
		if (input && !key.ctrl && !key.meta && !key.escape) {
			setText(text.slice(0, cur) + input + text.slice(cur));
			setCur(cur + input.length);
		}
	});

	const feedH = Math.max(3, rows - 1 - 3 - 1);
	const leftW = Math.max(30, columns - ROLES_W);
	const stateColor = state === 'NEEDS YOU' ? 'magenta' : state === 'WORKING' ? 'yellow' : 'green';

	return (
		<Box flexDirection="column" width={columns} height={rows}>
			<Box height={1}>
				<Text wrap="truncate-end">
					<Text bold>{' crew · ' + (REX_SESSION ? `rex:${REX_SESSION}` : CREW.title)}</Text>
					{'  '}
					<Text color={stateColor} bold>{state}</Text>
					<Text dimColor>{`  · ${members.length} 名成员 · PROTOTYPE`}</Text>
				</Text>
			</Box>
			<Box flexDirection="row" height={rows - 2}>
				<Box flexDirection="column" width={leftW}>
					<Box
						ref={viewRef}
						height={feedH}
						overflow="hidden"
						contentOffsetY={top}
						flexDirection="column"
						borderStyle="round"
						borderColor={focus === 'feed' ? 'cyan' : 'gray'}
					>
						<Box ref={contentRef} flexDirection="column" flexShrink={0} paddingX={1}>
							{feed.map(f => (
								<FeedLine key={f.id} f={f} />
							))}
						</Box>
					</Box>
					<Box height={3} borderStyle="round" borderColor={focus === 'composer' ? 'cyan' : 'gray'}>
						{text ? (
							<Text wrap="truncate-start">{prompt + text}</Text>
						) : (
							<Text wrap="truncate-end">
								{prompt}
								<Text dimColor>{focus === 'composer' ? '@成员 消息… 无 @ 则发给全员；/a 1 回答问题' : ''}</Text>
							</Text>
						)}
					</Box>
				</Box>
				<Box flexDirection="column" width={ROLES_W} borderStyle="round" borderColor={focus === 'roles' ? 'cyan' : 'gray'} paddingX={0}>
					<Text bold>{' Roles'}</Text>
					<Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
						{members.map((m, i) => (
							<RoleCard key={m.handle} m={m} selected={focus === 'roles' && i === sel} />
						))}
					</Box>
					<Text dimColor wrap="truncate-end">{' ↑↓ 选择 · Enter 跳到 pane'}</Text>
				</Box>
			</Box>
			<Box height={1}>
				<Text wrap="truncate-end" color={toast ? 'yellow' : undefined} dimColor={!toast}>
					{toast || ` 焦点:${focus} · Tab 切换 · PgUp/PgDn 滚动${scrollTop === null ? '' : '（已暂停跟随，End 回到底部）'} · Ctrl+C 退出`}
				</Text>
			</Box>
		</Box>
	);
}

process.stdout.write('\x1b[?1049h\x1b[H');
const app = render(<App />, {exitOnCtrlC: false, incrementalRendering: true});
app.waitUntilExit().then(() => {
	process.stdout.write('\x1b[?1049l');
	process.exit(0);
});
