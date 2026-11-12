import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Box, Text, useApp, useInput, useStdin, useWindowSize, useBoxMetrics } from 'ink';
import type { Member, FeedItem, Focus, RunState } from './types.js';
import { Feed } from './Feed.js';
import { RolesList } from './RoleCard.js';
import { Composer } from './Composer.js';

export interface AppProps {
  title?: string;
  missionId?: string;
  sessionId?: string;
  members?: Member[];
  initialMembers?: Member[];
  feed?: FeedItem[];
  initialFeed?: FeedItem[];
  onSend?: (to: string[], body: string) => void;
  onAnswer?: (qid: number, choice: string, note?: string) => void;
  onJump?: (member: Member) => void;
  onQuit?: () => void;
}

let feedIdCounter = 100;

function parseAddress(text: string, handles: string[]) {
  const to: string[] = [];
  let rest = text.trimStart();
  for (;;) {
    const m = rest.match(/^@([a-z0-9][a-z0-9_-]*)[,:]?\s*/);
    if (!m || !handles.includes(m[1])) break;
    to.push(m[1]);
    rest = rest.slice(m[0].length);
  }
  return { to, body: rest };
}

function computeState(members: Member[], feed: FeedItem[]): string {
  if (feed.some((f) => f.kind === 'question' && !f.answered) || members.some((m) => m.state === 'needs_you')) {
    return 'NEEDS YOU';
  }
  if (members.some((m) => m.state === 'working' || m.state === 'starting')) {
    return 'WORKING';
  }
  if (members.some((m) => m.unread > 0)) {
    return 'WORKING';
  }
  return 'SETTLED';
}

export function App({
  title = 'crew',
  missionId,
  sessionId,
  members: membersProp,
  initialMembers = [],
  feed: feedProp,
  initialFeed = [],
  onSend,
  onAnswer,
  onJump,
  onQuit,
}: AppProps) {
  const { exit } = useApp();
  const { isRawModeSupported = true } = useStdin();
  const win = useWindowSize();
  const columns = win?.columns && win.columns > 0 ? win.columns : 80;
  const rows = win?.rows && win.rows > 0 ? win.rows : 24;

  const [members, setMembers] = useState<Member[]>(membersProp ?? initialMembers);
  const [feed, setFeed] = useState<FeedItem[]>(feedProp ?? initialFeed);

  useEffect(() => {
    if (feedProp !== undefined) {
      setFeed(feedProp);
    }
  }, [feedProp]);

  useEffect(() => {
    if (membersProp !== undefined) {
      setMembers(membersProp);
    }
  }, [membersProp]);
  const [focus, setFocus] = useState<Focus>('composer');
  const [sel, setSel] = useState<number>(0);
  const [text, setText] = useState<string>('');
  const [cur, setCur] = useState<number>(0);
  const [toast, setToast] = useState<string>('');
  const [scrollTop, setScrollTop] = useState<number | null>(null);

  const handles = useMemo(() => members.map((m) => m.handle), [members]);
  const state = computeState(members, feed);

  const viewRef = useRef(null);
  const contentRef = useRef(null);
  const view = useBoxMetrics(viewRef);
  const content = useBoxMetrics(contentRef);
  const clientH = view?.clientHeight || 15;
  const contentH = content?.height || 0;
  const maxTop = Math.max(0, contentH - clientH);
  const top = scrollTop === null ? maxTop : Math.min(scrollTop, maxTop);

  const scrollBy = (delta: number) => {
    const next = Math.max(0, Math.min(maxTop, top + delta));
    setScrollTop(next >= maxTop ? null : next);
  };

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((t) => (t === msg ? '' : t));
    }, 4000);
  };

  const completeMention = (): boolean => {
    const before = text.slice(0, cur);
    const m = before.match(/@([a-z0-9_-]*)$/);
    if (!m) return false;
    const prefix = m[1];
    const hit = handles.find((h) => h.startsWith(prefix) && h !== prefix);
    if (!hit) {
      // If exactly matches or no matches found, treat as handled if it is already @something
      return false;
    }
    const next = before.slice(0, before.length - prefix.length) + hit + ' ' + text.slice(cur);
    setText(next);
    setCur(before.length - prefix.length + hit.length + 1);
    return true;
  };

  const submit = (overrideText?: string) => {
    const raw = (overrideText !== undefined ? overrideText : text).trim();
    setText('');
    setCur(0);
    if (!raw) return;

    // Check /a command
    const ansMatch = raw.match(/^\/a\s+(\d+)\s*(.*)$/);
    if (ansMatch) {
      const qIndex = Number(ansMatch[1]) - 1;
      const q = [...feed].reverse().find((f) => f.kind === 'question' && !f.answered);
      const choice = q?.choices?.[qIndex];
      if (!q || !choice) {
        flash('没有待回答的问题，或序号无效');
        return;
      }
      const note = ansMatch[2]?.trim() || undefined;
      const answered = choice + (note ? `（${note}）` : '');

      setFeed((fs) => [
        ...fs.map((f) => (f.id === q.id ? { ...f, answered } : f)),
        {
          id: feedIdCounter++,
          ts: new Date(),
          kind: 'answer',
          from: 'human',
          to: [q.from],
          body: `回答：${answered}`,
        },
      ]);

      if (onAnswer) {
        onAnswer(q.id, choice, note);
      }

      setMembers((ms) =>
        ms.map((m) =>
          m.handle === q.from ? { ...m, unread: m.unread + 1, delivery: 'confirming' } : m
        )
      );
      return;
    }

    // Normal message
    const { to, body } = parseAddress(raw, handles);
    const messageBody = body.length > 0 ? body : raw;
    const newItem: FeedItem = {
      id: feedIdCounter++,
      ts: new Date(),
      kind: 'message',
      from: 'human',
      to,
      body: messageBody,
    };
    setFeed((fs) => [...fs, newItem]);

    if (onSend) {
      onSend(to, messageBody);
    }

    const targets = to.length > 0 ? to : handles;
    setMembers((ms) =>
      ms.map((m) =>
        targets.includes(m.handle)
          ? {
              ...m,
              unread: m.unread + 1,
              delivery: m.state === 'working' ? 'queued_busy' : 'confirming',
            }
          : m
      )
    );
    setScrollTop(null);
  };

  const handleJump = (m?: Member) => {
    if (!m) return;
    if (onJump) {
      onJump(m);
      return;
    }
    flash(`跳到成员 @${m.handle}`);
  };

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (onQuit) onQuit();
      return exit();
    }

    if (key.tab) {
      if (focus === 'composer' && !key.shift) {
        const completed = completeMention();
        if (completed) return;
      }

      const order: Focus[] = ['composer', 'roles', 'feed'];
      const currentIndex = order.indexOf(focus);
      if (key.shift) {
        const prevIndex = (currentIndex + order.length - 1) % order.length;
        setFocus(order[prevIndex]);
      } else {
        const nextIndex = (currentIndex + 1) % order.length;
        setFocus(order[nextIndex]);
      }
      return;
    }

    if (key.pageUp) {
      return scrollBy(-(clientH - 1));
    }
    if (key.pageDown) {
      return scrollBy(clientH - 1);
    }

    if (focus === 'feed') {
      if (key.upArrow) scrollBy(-1);
      else if (key.downArrow) scrollBy(1);
      else if (key.end) setScrollTop(null);
      return;
    }

    if (focus === 'roles') {
      if (key.upArrow) setSel((s) => Math.max(0, s - 1));
      else if (key.downArrow) setSel((s) => Math.min(members.length - 1, s + 1));
      else if (key.return) handleJump(members[sel]);
      return;
    }

    // composer
    if (key.return) {
      return submit();
    }
    if (input && (input.includes('\r') || input.includes('\n'))) {
      const cleanInput = input.replace(/[\r\n]/g, '');
      const full = text.slice(0, cur) + cleanInput + text.slice(cur);
      return submit(full);
    }
    if (key.leftArrow) {
      return setCur((c) => Math.max(0, c - 1));
    }
    if (key.rightArrow) {
      return setCur((c) => Math.min(text.length, c + 1));
    }
    if (key.ctrl && input === 'a') {
      return setCur(0);
    }
    if (key.ctrl && input === 'e') {
      return setCur(text.length);
    }
    if (key.ctrl && input === 'u') {
      setText(text.slice(cur));
      return setCur(0);
    }
    if (key.backspace || key.delete) {
      if (cur === 0) return;
      setText(text.slice(0, cur - 1) + text.slice(cur));
      return setCur(cur - 1);
    }
    if (input && !key.ctrl && !key.meta && !key.escape) {
      setText(text.slice(0, cur) + input + text.slice(cur));
      setCur(cur + input.length);
    }
  }, { isActive: isRawModeSupported });

  const rolesWidth = 36;
  const leftWidth = Math.max(30, columns - rolesWidth);
  const feedH = Math.max(3, rows - 1 - 3 - 1);
  const stateColor =
    state === 'NEEDS YOU' ? 'magenta' : state === 'WORKING' ? 'yellow' : 'green';

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      {/* Header */}
      <Box height={1}>
        <Text wrap="truncate-end">
          <Text bold>{` crew · ${title}`}</Text>
          {'  '}
          <Text color={stateColor} bold>
            {state}
          </Text>
          <Text dimColor>{`  · ${members.length} 名成员`}</Text>
        </Text>
      </Box>

      {/* Main Body */}
      <Box flexDirection="row" height={rows - 2}>
        {/* Left: Feed & Composer */}
        <Box flexDirection="column" width={leftWidth}>
          <Feed
            feed={feed}
            focus={focus}
            top={top}
            height={feedH}
            viewRef={viewRef}
            contentRef={contentRef}
          />
          <Composer text={text} cursor={cur} focus={focus === 'composer'} rows={rows} />
        </Box>

        {/* Right: Roles List */}
        <RolesList
          members={members}
          selIndex={sel}
          focus={focus}
          width={rolesWidth}
        />
      </Box>

      {/* Footer / Status bar */}
      <Box height={1}>
        <Text wrap="truncate-end" color={toast ? 'yellow' : undefined} dimColor={!toast}>
          {toast ||
            ` 焦点:${focus} · Tab 切换 · PgUp/PgDn 滚动${
              scrollTop === null ? '' : '（已暂停跟随，End 回到底部）'
            } · Ctrl+C 退出`}
        </Text>
      </Box>
    </Box>
  );
}
