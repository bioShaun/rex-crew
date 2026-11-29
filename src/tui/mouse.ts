import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export type MouseAction = 'press' | 'release' | 'wheel_up' | 'wheel_down' | 'move';
export type MouseButton = 'left' | 'middle' | 'right' | 'none';

export interface TuiMouseEvent {
  action: MouseAction;
  button: MouseButton;
  x: number; // 0-based 列坐标 (rawX - 1)
  y: number; // 0-based 行坐标 (rawY - 1)
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
}

export interface MouseEmitter {
  on(event: 'mouse', listener: (ev: TuiMouseEvent) => void): unknown;
  off(event: 'mouse', listener: (ev: TuiMouseEvent) => void): unknown;
}

export const SGR_MOUSE_ENABLE = '\x1b[?1000h\x1b[?1006h';
export const SGR_MOUSE_DISABLE = '\x1b[?1006l\x1b[?1000l';

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const SGR_BUTTONS: readonly MouseButton[] = ['left', 'middle', 'right', 'none'];
const SGR_MOUSE_REGEX = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;

interface TtyReadableStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  ref?: () => unknown;
  unref?: () => unknown;
}

function buildSgrMouseEvent(
  b: number,
  rawX: number,
  rawY: number,
  tail: string
): TuiMouseEvent {
  const shift = (b & 4) !== 0;
  const meta = (b & 8) !== 0;
  const ctrl = (b & 16) !== 0;
  const isWheel = (b & 64) !== 0;
  const isMove = !isWheel && (b & 32) !== 0;

  let action: MouseAction;
  let button: MouseButton = 'none';

  if (isWheel) {
    const wheelCode = b & 3;
    action = wheelCode === 0 ? 'wheel_up' : wheelCode === 1 ? 'wheel_down' : 'move';
  } else {
    action = isMove ? 'move' : tail === 'M' ? 'press' : 'release';
    button = SGR_BUTTONS[b & 3];
  }

  return {
    action,
    button,
    x: Math.max(0, rawX - 1),
    y: Math.max(0, rawY - 1),
    shift,
    meta,
    ctrl,
  };
}

/**
 * 解析完整 SGR 鼠标序列 \x1b[<b;x;yM 或 \x1b[<b;x;ym
 */
export function parseSgrMouse(seq: string): TuiMouseEvent | null {
  const m = seq.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/);
  if (!m) return null;
  return buildSgrMouseEvent(
    parseInt(m[1], 10),
    parseInt(m[2], 10),
    parseInt(m[3], 10),
    m[4]
  );
}

export interface MouseStdinWrapper {
  stdin: NodeJS.ReadStream;
  mouseEmitter: EventEmitter;
  cleanup: () => void;
}

/**
 * 包装 sourceStdin（通常为 process.stdin）：
 * - 分离并解析 SGR 鼠标事件到 mouseEmitter
 * - 将普通按键、方向键、Shift+Tab、UTF-8 与 bracketed paste 原样写入 PassThrough stdin 供 Ink 消费
 * - 代理 isTTY / setRawMode / ref / unref 到 sourceStdin，满足 Ink 8 getRawModeStream 要求
 */
export function createMouseStdinWrapper(
  sourceStdin: NodeJS.ReadableStream = process.stdin,
  flushDelayMs = 20
): MouseStdinWrapper {
  const ttySource = sourceStdin as TtyReadableStream;
  const passThrough = new PassThrough();
  const ptProxy = passThrough as PassThrough & TtyReadableStream;
  const mouseEmitter = new EventEmitter();
  const decoder = new StringDecoder('utf8');

  // 挂载/代理 ReadStream 特有方法供 Ink 8 识别
  Object.defineProperty(passThrough, 'isTTY', {
    get() {
      return ttySource.isTTY ?? false;
    },
    configurable: true,
  });

  ptProxy.setRawMode = (mode: boolean) => ttySource.setRawMode?.(mode);
  ptProxy.ref = () => ttySource.ref?.();
  ptProxy.unref = () => ttySource.unref?.();

  let pending = '';
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let inBracketedPaste = false;

  const clearTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const scheduleFlush = () => {
    clearTimer();
    if (pending.length > 0) {
      flushTimer = setTimeout(() => {
        if (pending.length > 0) {
          passThrough.write(pending);
          pending = '';
        }
      }, flushDelayMs);
    }
  };

  const processBracketedPaste = (): boolean => {
    const endPasteIdx = pending.indexOf(PASTE_END);
    if (endPasteIdx !== -1) {
      const endPos = endPasteIdx + PASTE_END.length;
      passThrough.write(pending.slice(0, endPos));
      pending = pending.slice(endPos);
      inBracketedPaste = false;
      return true;
    }
    // 检查末尾是否可能是被切断的 PASTE_END 前缀
    for (let i = 1; i < PASTE_END.length; i++) {
      if (pending.endsWith(PASTE_END.slice(0, i))) {
        const cutIdx = pending.length - i;
        passThrough.write(pending.slice(0, cutIdx));
        pending = pending.slice(cutIdx);
        scheduleFlush();
        return false;
      }
    }
    passThrough.write(pending);
    pending = '';
    return false;
  };

  const processPending = () => {
    clearTimer();

    while (pending.length > 0) {
      if (inBracketedPaste) {
        if (processBracketedPaste()) continue;
        return;
      }

      // 非 bracketed paste 模式
      const escIdx = pending.indexOf('\x1b');
      if (escIdx === -1) {
        // 全是普通字符，直接写出
        passThrough.write(pending);
        pending = '';
        return;
      }

      if (escIdx > 0) {
        // 写出 esc 之前的普通内容
        passThrough.write(pending.slice(0, escIdx));
        pending = pending.slice(escIdx);
      }

      // 现在 pending 以 \x1b 开头
      // 检查 bracketed paste 开始
      if (pending.startsWith(PASTE_START)) {
        inBracketedPaste = true;
        passThrough.write(PASTE_START);
        pending = pending.slice(PASTE_START.length);
        continue;
      }

      // 检查 SGR 鼠标序列 \x1b[<b;x;y[Mm]
      if (pending.startsWith('\x1b[<')) {
        const mouseMatch = pending.match(SGR_MOUSE_REGEX);
        if (mouseMatch) {
          mouseEmitter.emit(
            'mouse',
            buildSgrMouseEvent(
              parseInt(mouseMatch[1], 10),
              parseInt(mouseMatch[2], 10),
              parseInt(mouseMatch[3], 10),
              mouseMatch[4]
            )
          );
          pending = pending.slice(mouseMatch[0].length);
          continue;
        }

        // 检查是否仍是尚未接收完整的 \x1b[<[0-9;]* 前缀
        if (/^\x1b\[<[0-9;]*$/.test(pending)) {
          scheduleFlush();
          return;
        }
      }

      // 检查非鼠标的标准 ANSI escape 序列（方向键、功能键等）
      // CSI 序列: \x1b\[[0-9;?]*[A-Za-z~]
      const csiMatch = pending.match(/^\x1b\[[0-9;?]*[A-Za-z~]/);
      if (csiMatch) {
        passThrough.write(csiMatch[0]);
        pending = pending.slice(csiMatch[0].length);
        continue;
      }

      // SS3 序列: \x1bO[A-Za-z]
      const ss3Match = pending.match(/^\x1bO[A-Za-z]/);
      if (ss3Match) {
        passThrough.write(ss3Match[0]);
        pending = pending.slice(ss3Match[0].length);
        continue;
      }

      // 检查可能是不完整的 escape 前缀（例如单独的 \x1b、\x1b[、\x1bO、\x1b[0-9;?]*）
      if (
        pending === '\x1b' ||
        pending === '\x1b[' ||
        pending === '\x1bO' ||
        /^\x1b\[[0-9;?]*$/.test(pending)
      ) {
        scheduleFlush();
        return;
      }

      // 其余无法识别的 escape 组合：直接放行第 1 个字节
      passThrough.write(pending.slice(0, 1));
      pending = pending.slice(1);
    }
  };

  const onData = (chunk: Buffer | string) => {
    // An already-decoded string cannot continue an unfinished byte sequence.
    const text = typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk);
    if (!text) return;
    pending += text;
    processPending();
  };

  sourceStdin.on('data', onData);

  const cleanup = () => {
    clearTimer();
    sourceStdin.off('data', onData);
    decoder.end(); // Discard unfinished UTF-8, like unfinished escape sequences.
    passThrough.end();
  };

  return {
    stdin: passThrough as unknown as NodeJS.ReadStream,
    mouseEmitter,
    cleanup,
  };
}
