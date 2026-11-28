import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Box, Text, useApp, useInput, useStdin, useWindowSize, useBoxMetrics } from 'ink';
import { BELL_STATES, type Member, type FeedItem, type Focus } from './types.js';
import type { MissionState } from '../daemon/status.js';
import { parseLeadingMentions } from '../core/address.js';
import { Feed, formatFeedAllPlainText, type BoxMetricsRect } from './Feed.js';
import {
  RolesList,
  computeRolesWindow,
  getRolesViewportHeight,
  hitTestRoleCard,
} from './RoleCard.js';
import { Composer } from './Composer.js';
import { MentionPopup, getMentionMaxItems, hitTestMentionPopup } from './MentionPopup.js';
import { ZoomView, getZoomBodyHeight, type ZoomMode } from './ZoomView.js';
import { writeOsc52 } from './clipboard.js';
import type { MouseEmitter, TuiMouseEvent } from './mouse.js';

export interface AppProps {
  title?: string;
  missionId?: string;
  sessionId?: string;
  members?: Member[];
  initialMembers?: Member[];
  feed?: FeedItem[];
  initialFeed?: FeedItem[];
  missionState?: string;
  onSend?: (to: string[], body: string) => void;
  onAnswer?: (qid: number, choice: string, note?: string) => void;
  onJump?: (member: Member) => void | string | Promise<void | string>;
  onQuit?: () => void;
  onCopy?: (text: string) => void | Promise<void>;
  onToggleMouse?: (enabled: boolean) => void;
  onBell?: () => void;
  mouseEmitter?: MouseEmitter;
  now?: () => number;
}

let feedIdCounter = 100;

function useMeasuredMap(): {
  ref: React.MutableRefObject<Map<number, BoxMetricsRect>>;
  onMeasure: (idx: number, metrics: BoxMetricsRect) => void;
} {
  const ref = useRef<Map<number, BoxMetricsRect>>(new Map());
  const onMeasure = useCallback((idx: number, metrics: BoxMetricsRect) => {
    const existing = ref.current.get(idx);
    if (existing && existing.top === metrics.top && existing.height === metrics.height) {
      return;
    }
    ref.current.set(idx, metrics);
  }, []);
  return { ref, onMeasure };
}

function formatMissionStateLabel(state: string): string {
  return state.replace(/_/g, ' ').toUpperCase();
}

export function App({
  title = 'crew',
  missionId,
  sessionId,
  members: membersProp,
  initialMembers = [],
  feed: feedProp,
  initialFeed = [],
  missionState,
  onSend,
  onAnswer,
  onJump,
  onQuit,
  onCopy,
  onToggleMouse,
  onBell,
  mouseEmitter,
  now: nowProp,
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
  const [rolesScrollTop, setRolesScrollTop] = useState<number>(0);
  const [text, setText] = useState<string>('');
  const [cur, setCur] = useState<number>(0);
  const [toast, setToast] = useState<string>('');
  const [scrollTop, setScrollTop] = useState<number | null>(null);

  // Feed 选中与放大视图状态
  const [feedSel, setFeedSel] = useState<number>(() => Math.max(-1, (feedProp ?? initialFeed).length - 1));
  const [zoomMode, setZoomMode] = useState<ZoomMode>('none');
  const [zoomScrollTop, setZoomScrollTop] = useState<number>(0);
  const [zoomContentHeight, setZoomContentHeight] = useState<number>(0);
  const { ref: measuredFeedItemsRef, onMeasure: handleMeasureFeedItem } = useMeasuredMap();

  // 独立 App 响铃追踪
  const prevMissionStateRef = useRef<string | undefined>(missionState);
  useEffect(() => {
    if (missionState !== undefined && missionState !== prevMissionStateRef.current) {
      if (
        prevMissionStateRef.current !== undefined &&
        BELL_STATES.has(missionState as MissionState)
      ) {
        onBell?.();
      }
      prevMissionStateRef.current = missionState;
    }
  }, [missionState, onBell]);

  // MentionPopup 状态
  const [mentionSel, setMentionSel] = useState<number>(0);
  const [mentionDismissed, setMentionDismissed] = useState<boolean>(false);
  const lastMentionAnchorRef = useRef<number | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRoleClickRef = useRef<{ index: number; time: number } | null>(null);
  const getNow = nowProp ?? Date.now;

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const activeMembers = useMemo(() => members.filter((m) => !m.left), [members]);
  const handles = useMemo(() => activeMembers.map((m) => m.handle), [activeMembers]);
  const state = useMemo(
    () => (missionState ? formatMissionStateLabel(missionState) : 'STARTING'),
    [missionState]
  );

  const viewRef = useRef(null);
  const contentRef = useRef(null);
  const view = useBoxMetrics(viewRef);
  const content = useBoxMetrics(contentRef);
  const clientH = view?.clientHeight || 15;
  const contentH = content?.height || 0;
  const maxTop = Math.max(0, contentH - clientH);
  const top = scrollTop === null ? maxTop : Math.min(scrollTop, maxTop);

  // Feed 选中项自动跟随
  const prevFeedLengthRef = useRef(feed.length);
  useEffect(() => {
    if (feed.length > prevFeedLengthRef.current) {
      if (scrollTop === null) {
        setFeedSel(feed.length - 1);
      }
    } else if (feed.length === 0) {
      setFeedSel(-1);
    } else if (feedSel >= feed.length) {
      setFeedSel(feed.length - 1);
    }
    prevFeedLengthRef.current = feed.length;
  }, [feed.length, scrollTop, feedSel]);

  const ensureFeedItemVisible = useCallback(
    (idx: number) => {
      const m = measuredFeedItemsRef.current.get(idx);
      if (!m || m.height <= 0) return;
      const currentTop = scrollTop === null ? maxTop : Math.min(scrollTop, maxTop);
      if (m.top < currentTop) {
        setScrollTop(m.top);
      } else if (m.top + m.height > currentTop + clientH) {
        const next = m.top + m.height - clientH;
        setScrollTop(next >= maxTop ? null : next);
      }
    },
    [measuredFeedItemsRef, scrollTop, maxTop, clientH]
  );

  const scrollBy = (delta: number) => {
    const next = Math.max(0, Math.min(maxTop, top + delta));
    setScrollTop(next >= maxTop ? null : next);
  };

  const flash = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToast((t) => (t === msg ? '' : t));
      toastTimerRef.current = null;
    }, 4000);
  };

  const copyFn = useCallback(
    async (txt: string) => {
      if (onCopy) {
        await onCopy(txt);
      } else if (typeof process !== 'undefined' && process.stdout?.isTTY) {
        writeOsc52(txt);
      }
    },
    [onCopy]
  );

  const copyWithToast = (txt: string, successMsg: string) => {
    flash(successMsg);
    void copyFn(txt).catch((err: unknown) => {
      flash(`复制失败: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  // Mention 计算与过滤
  const before = text.slice(0, cur);
  const mentionMatch = focus === 'composer' ? before.match(/(?:^|[\s,:])@([a-z0-9_-]*)$/) : null;
  const mentionPrefix = mentionMatch ? mentionMatch[1] : null;
  const mentionAnchor =
    mentionMatch && mentionPrefix !== null ? cur - mentionPrefix.length - 1 : null;

  useEffect(() => {
    if (mentionAnchor !== lastMentionAnchorRef.current) {
      lastMentionAnchorRef.current = mentionAnchor;
      setMentionDismissed(false);
      setMentionSel(0);
    }
  }, [mentionAnchor]);

  const mentionMatches = useMemo(
    () => (mentionPrefix === null ? [] : activeMembers.filter((m) => m.handle.startsWith(mentionPrefix))),
    [activeMembers, mentionPrefix]
  );

  const isMentionOpen =
    focus === 'composer' && !mentionDismissed && mentionPrefix !== null && mentionMatches.length > 0;

  useEffect(() => {
    if (mentionMatches.length > 0 && mentionSel >= mentionMatches.length) {
      setMentionSel(Math.max(0, mentionMatches.length - 1));
    }
  }, [mentionMatches.length, mentionSel]);

  const applyMention = (targetHandle: string) => {
    const prefix = mentionPrefix ?? '';
    const newBefore = before.slice(0, before.length - prefix.length) + targetHandle + ' ';
    const newAfter = text.slice(cur);
    setText(newBefore + newAfter);
    setCur(newBefore.length);
    setMentionDismissed(false);
    setMentionSel(0);
  };

  const submit = (overrideText?: string) => {
    const raw = (overrideText !== undefined ? overrideText : text).trim();
    if (!raw) {
      setText('');
      setCur(0);
      return;
    }

    const clearComposer = () => {
      setText('');
      setCur(0);
    };

    // /a 回答命令（D9）：/a #<qid> <n> [附注]、/a <n> [附注]；
    // 无 choices 的问题（N8）用 /a [#<qid>] <回答文本> 作答。
    // 以 /a 开头（后接空白或结尾）一律按回答命令解析：
    // 未知 qid、越界、格式错误都必须明确报错，不得静默降级为广播消息。
    const ansCmd = raw.match(/^\/a(?:\s+(.*))?$/);
    if (ansCmd) {
      const rest = (ansCmd[1] ?? '').trimStart();
      let qid: number | undefined;
      let remainder = rest;
      if (rest.startsWith('#')) {
        const qidMatch = rest.match(/^#(\d+)(?:\s+|$)/);
        if (!qidMatch) {
          flash('无效 qid 格式，用法：/a #<qid> <序号|回答> [附注]');
          return;
        }
        qid = Number(qidMatch[1]);
        remainder = rest.slice(qidMatch[0].length);
      }

      let q: FeedItem | undefined;
      if (qid !== undefined) {
        q = feed.find((f) => f.kind === 'question' && (f.qid ?? f.id) === qid);
        if (!q) {
          flash(`未找到问题 #${qid}`);
          return;
        }
        if (q.answered) {
          flash(`问题 #${qid} 已回答过`);
          return;
        }
      } else {
        q = feed.findLast((f) => f.kind === 'question' && !f.answered);
        if (!q) {
          flash('没有待回答的问题');
          return;
        }
      }

      const choices = q.choices ?? [];
      let choice: string;
      let note: string | undefined;
      if (choices.length > 0) {
        const tokenMatch = remainder.match(/^(\S+)(?:\s+([\s\S]*))?$/);
        const token = tokenMatch?.[1] ?? '';
        if (!token) {
          flash(`请给出选项序号（1-${choices.length}）`);
          return;
        }
        if (!/^\d+$/.test(token)) {
          flash(`无效序号 "${token}"：请输入 1-${choices.length}`);
          return;
        }
        const idx = Number(token);
        if (idx < 1 || idx > choices.length) {
          flash(`序号 ${idx} 超出范围（1-${choices.length}）`);
          return;
        }
        choice = choices[idx - 1];
        note = tokenMatch?.[2]?.trim() || undefined;
      } else {
        // N8：无 choices 的问题，/a 之后的全部文本即回答正文
        const textAnswer = remainder.trim();
        if (!textAnswer) {
          flash('请给出回答文本');
          return;
        }
        choice = textAnswer;
        note = undefined;
      }

      const answered = choice + (note ? `（${note}）` : '');

      clearComposer();
      setFeed((fs) => [
        ...fs.map((f) => (f.id === q!.id ? { ...f, answered } : f)),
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
        onAnswer(q.qid ?? q.id, choice, note);
      }

      setMembers((ms) =>
        ms.map((m) =>
          m.handle === q.from ? { ...m, unread: m.unread + 1, delivery: 'confirming' } : m
        )
      );
      return;
    }

    // Normal message. Unknown leading handles must not silently turn into a broadcast.
    // D8：仅在收件人来自句首 @mention 时剥离这些 mention（与 CLI 共用同一实现）。
    const { handles: mentioned, body: stripped } = parseLeadingMentions(raw);
    const unknown = mentioned.filter((h) => !handles.includes(h));
    if (unknown.length > 0) {
      flash(`Unknown handle: ${unknown.map((h) => '@' + h).join(', ')}`);
      return;
    }
    if (mentioned.length > 0 && stripped.length === 0) {
      flash('消息正文为空：@成员 后需要输入内容');
      return;
    }
    const to = mentioned;
    const messageBody = stripped;
    const newItem: FeedItem = {
      id: feedIdCounter++,
      ts: new Date(),
      kind: 'message',
      from: 'human',
      to,
      body: messageBody,
    };
    clearComposer();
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

  const handleJump = async (m?: Member) => {
    if (!m) return;
    if (onJump) {
      try {
        const res = await onJump(m);
        if (typeof res === 'string' && res) {
          flash(`跳转失败: ${res}`);
        } else {
          flash(`已跳到成员 @${m.handle}`);
        }
      } catch (err: unknown) {
        flash(`跳转失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    flash(`跳到成员 @${m.handle}`);
  };

  const currentFeedItem = feedSel >= 0 && feedSel < feed.length ? feed[feedSel] : undefined;
  const allPlainText = useMemo(
    () => (zoomMode === 'all' ? formatFeedAllPlainText(feed) : ''),
    [zoomMode, feed]
  );
  const zoomTitle = zoomMode === 'item' ? ' 纯文本视图 [单条]' : ' 纯文本视图 [全量]';
  const zoomContent = zoomMode === 'item' ? (currentFeedItem ? currentFeedItem.body : '') : allPlainText;
  const zoomClientH = getZoomBodyHeight(rows);
  const zoomMaxTop = Math.max(0, zoomContentHeight - zoomClientH);

  const scrollZoomBy = (delta: number) => {
    setZoomScrollTop((t) => Math.max(0, Math.min(zoomMaxTop, t + delta)));
  };

  useInput(
    (input, key) => {
      if (key.ctrl && input === 'c') {
        if (onQuit) onQuit();
        return exit();
      }

      // 纯文本放大视图模式（拦截一切其他按键与焦点切换）
      if (zoomMode !== 'none') {
        if (key.escape || input === 'q') {
          setZoomMode('none');
          onToggleMouse?.(true);
          return;
        }
        if (input === 'y') {
          copyWithToast(zoomContent, '已复制全文到剪贴板');
          return;
        }
        if (input === 'v' || (key.tab && !key.shift)) {
          if (zoomMode === 'item') {
            setZoomMode('all');
            setZoomScrollTop(0);
          } else if (currentFeedItem) {
            setZoomMode('item');
            setZoomScrollTop(0);
          }
          return;
        }
        if (key.upArrow) return scrollZoomBy(-1);
        if (key.downArrow) return scrollZoomBy(1);
        if (key.pageUp) return scrollZoomBy(-(zoomClientH - 1));
        if (key.pageDown) return scrollZoomBy(zoomClientH - 1);
        if (key.end) {
          setZoomScrollTop(zoomMaxTop);
          return;
        }
        return;
      }

      // Mention popup 拦截键盘事件
      if (focus === 'composer' && isMentionOpen) {
        if (key.upArrow) {
          setMentionSel((s) => Math.max(0, s - 1));
          return;
        }
        if (key.downArrow) {
          setMentionSel((s) => Math.min(mentionMatches.length - 1, s + 1));
          return;
        }
        if (key.escape) {
          setMentionDismissed(true);
          return;
        }
        if (key.return) {
          const picked = mentionMatches[Math.min(mentionSel, mentionMatches.length - 1)];
          if (picked) {
            applyMention(picked.handle);
            return;
          }
        }
        if (key.tab && !key.shift) {
          const picked = mentionMatches[Math.min(mentionSel, mentionMatches.length - 1)];
          if (picked) {
            const isIncomplete = picked.handle !== mentionPrefix || mentionMatches.length > 1;
            if (isIncomplete) {
              applyMention(picked.handle);
              return;
            }
          }
        }
      }

      if (key.tab) {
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
        if (key.upArrow) {
          if (feed.length > 0) {
            const next = Math.max(0, feedSel - 1);
            setFeedSel(next);
            ensureFeedItemVisible(next);
          }
          return;
        }
        if (key.downArrow) {
          if (feed.length > 0) {
            const next = Math.min(feed.length - 1, feedSel + 1);
            setFeedSel(next);
            ensureFeedItemVisible(next);
            const m = measuredFeedItemsRef.current.get(next);
            if (next === feed.length - 1 && m && m.top + m.height >= contentH) {
              setScrollTop(null);
            }
          }
          return;
        }
        if (key.end) {
          setScrollTop(null);
          if (feed.length > 0) {
            setFeedSel(feed.length - 1);
          }
          return;
        }
        if (input === 'y') {
          if (currentFeedItem) {
            copyWithToast(currentFeedItem.body, `已复制选中消息 (${currentFeedItem.body.length} 字符)`);
          } else {
            flash('暂无消息可复制');
          }
          return;
        }
        if (input === 'v' || key.return) {
          if (currentFeedItem) {
            setZoomMode('item');
            setZoomScrollTop(0);
            onToggleMouse?.(false);
          }
          return;
        }
        if (input === 'V') {
          if (feed.length > 0) {
            setZoomMode('all');
            setZoomScrollTop(0);
            onToggleMouse?.(false);
          }
          return;
        }
        return;
      }

      if (focus === 'roles') {
        if (key.upArrow) setSel((s) => Math.max(0, s - 1));
        else if (key.downArrow) setSel((s) => Math.min(members.length - 1, s + 1));
        else if (key.return) void handleJump(members[sel]);
        return;
      }

      // composer
      if (key.return) {
        return submit();
      }
      if (input && (input.includes('\r') || input.includes('\n'))) {
        // D13：不支持多行草稿；粘贴/块输入中的换行替换为空格（连续换行折叠为一个），
        // 而不是直接删除粘连前后单词。草稿仍单行化后按既有流程提交。
        const cleanInput = input.replace(/[\r\n]+/g, ' ');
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
    },
    { isActive: isRawModeSupported }
  );

  const rolesWidth = 36;
  const leftWidth = Math.max(30, columns - rolesWidth);
  const feedH = Math.max(3, rows - 1 - 3 - 1);
  const rolesPanelHeight = Math.max(0, rows - 2);
  const rolesViewportHeight = getRolesViewportHeight(rolesPanelHeight);
  const rolesWindow = computeRolesWindow(members, rolesViewportHeight, sel, rolesScrollTop);

  useEffect(() => {
    if (rolesScrollTop !== rolesWindow.scrollTop) {
      setRolesScrollTop(rolesWindow.scrollTop);
    }
  }, [rolesScrollTop, rolesWindow.scrollTop]);

  const stateColor =
    state === 'NEEDS YOU'
      ? 'magenta'
      : state === 'FAILED'
        ? 'red'
        : state === 'WORKING'
          ? 'yellow'
          : state === 'STARTING' || state === 'ENDED'
            ? 'gray'
            : 'green';

  // 鼠标交互事件监听（handler 保持最新引用，避免每次渲染重建订阅）
  const mouseHandlerRef = useRef<(ev: TuiMouseEvent) => void>(() => {});
  mouseHandlerRef.current = (ev: TuiMouseEvent) => {
    // 放大视图下完全屏蔽鼠标事件
    if (zoomMode !== 'none') return;

    if (ev.action === 'wheel_up') {
      scrollBy(-3);
      return;
    }
    if (ev.action === 'wheel_down') {
      scrollBy(3);
      return;
    }
    if (ev.action !== 'press' || ev.button !== 'left') return;

    const { x, y } = ev;
    if (y <= 0 || y >= rows - 1) return;

    // 若 isMentionOpen 且点击落在 @ 菜单弹窗区域内
    if (isMentionOpen) {
      const hit = hitTestMentionPopup(x, y, leftWidth, feedH, mentionMatches.length, mentionSel);
      if (hit.inside) {
        if (hit.memberIndex >= 0 && mentionMatches[hit.memberIndex]) {
          applyMention(mentionMatches[hit.memberIndex].handle);
        }
        return;
      }
      setMentionDismissed(true);
    }

    // 左侧区域 (x < leftWidth)
    if (x < leftWidth) {
      if (y >= 1 && y <= feedH) {
        setFocus('feed');
      } else if (y >= feedH + 1 && y <= rows - 2) {
        setFocus('composer');
      }
      return;
    }

    // 右侧 Roles 区域
    if (x >= leftWidth + rolesWidth) return;
    setFocus('roles');
    const relY = y - 3;
    if (relY < 0) return;

    const idx = hitTestRoleCard(
      relY,
      members,
      undefined,
      rolesWindow.scrollTop,
      rolesWindow.viewportHeight
    );
    if (idx < 0 || idx >= members.length) return;

    setSel(idx);
    const currentTime = getNow();
    const prevClick = lastRoleClickRef.current;
    if (prevClick && prevClick.index === idx && currentTime - prevClick.time <= 400) {
      lastRoleClickRef.current = null;
      void handleJump(members[idx]);
    } else {
      lastRoleClickRef.current = { index: idx, time: currentTime };
    }
  };

  useEffect(() => {
    if (!mouseEmitter) return;
    const listener = (ev: TuiMouseEvent) => mouseHandlerRef.current(ev);
    mouseEmitter.on('mouse', listener);
    return () => {
      mouseEmitter.off('mouse', listener);
    };
  }, [mouseEmitter]);

  if (zoomMode !== 'none') {
    return (
      <ZoomView
        title={zoomTitle}
        content={zoomContent}
        columns={columns}
        rows={rows}
        scrollTop={zoomScrollTop}
        toast={toast}
        onContentHeight={setZoomContentHeight}
      />
    );
  }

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
        <Box flexDirection="column" width={leftWidth} position="relative">
          <Feed
            feed={feed}
            focus={focus}
            selectedIndex={feedSel}
            top={top}
            height={feedH}
            viewRef={viewRef}
            contentRef={contentRef}
            onMeasureItem={handleMeasureFeedItem}
          />
          <Composer text={text} cursor={cur} focus={focus === 'composer'} rows={rows} width={leftWidth} />
          {isMentionOpen ? (
            <MentionPopup
              members={mentionMatches}
              selectedIndex={mentionSel}
              width={leftWidth}
              maxItems={getMentionMaxItems(feedH)}
            />
          ) : null}
        </Box>

        {/* Right: Roles List */}
        <RolesList
          members={members}
          selIndex={sel}
          focus={focus}
          width={rolesWidth}
          height={rolesPanelHeight}
          scrollTop={rolesWindow.scrollTop}
        />
      </Box>

      {/* Footer / Status bar */}
      <Box height={1}>
        <Text wrap="truncate-end" color={toast ? 'yellow' : undefined} dimColor={!toast}>
          {toast ||
            (focus === 'feed'
              ? ` 焦点:feed · ↑↓ 选择 · Enter/v 纯文本(单条) · V 纯文本(全量) · y 复制 · Tab 切换 · Ctrl+C 退出`
              : ` 焦点:${focus} · Tab 切换 · PgUp/PgDn 滚动${
                  scrollTop === null ? '' : '（已暂停跟随，End 回到底部）'
                } · Ctrl+C 退出`)}
        </Text>
      </Box>
    </Box>
  );
}
