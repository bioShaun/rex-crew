import type { MissionState } from '../daemon/status.js';

export type RunState = 'starting' | 'working' | 'done' | 'idle' | 'needs_you' | 'failed' | 'stopped' | 'unknown';
export type Delivery = 'idle' | 'queued_busy' | 'confirming' | 'unsubmitted' | 'held_draft' | 'stuck';

export const BELL_STATES: ReadonlySet<MissionState> = new Set([
  'needs_you',
  'failed',
  'settled',
]);

export interface Member {
  handle: string;
  role: string;
  runtime: string;
  block?: string;
  state: RunState;
  msg: string;
  unread: number;
  delivery: Delivery;
  last?: string;
  left?: boolean;
}

export interface FeedItem {
  id: number;
  ts: Date;
  kind: 'message' | 'question' | 'answer' | 'system' | 'warning';
  from: string; // 'human' | handle | 'crew'
  to: string[]; // [] = broadcast
  body: string;
  choices?: string[];
  answered?: string;
  /** question 的 qid（= 事件 seq），用于 /a #<qid> 定址与卡片展示 */
  qid?: number;
}

export type Focus = 'composer' | 'roles' | 'feed';

export const STATE_COLOR: Record<RunState, string> = {
  starting: 'gray',
  working: 'yellow',
  done: 'green',
  idle: 'green',
  needs_you: 'magenta',
  failed: 'red',
  stopped: 'gray',
  unknown: 'gray',
};

export const DELIVERY_TEXT: Record<Delivery, string> = {
  idle: '',
  queued_busy: '排队(忙)',
  confirming: '投递中',
  unsubmitted: '⚠ 未提交',
  held_draft: '⚠ 草稿占用',
  stuck: '⚠ 卡住',
};
