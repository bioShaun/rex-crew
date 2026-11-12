export interface RunBlockResult {
  blockId: string;
  windowId?: string;
}

export interface NewSessionResult {
  sessionId: string;
  windowId: string;
  blockId: string;
}

export interface BlockInfo {
  blockId: string;
  label: string;
  windowId?: string;
  flavor?: string;
}

export interface SessionInspectResult {
  sessionId: string;
  label: string;
  windows: Array<{
    windowId: string;
    label?: string;
    focusedBlockId?: string;
    blocks?: BlockInfo[];
  }>;
}

export interface RexSubscription {
  unsubscribe: () => void;
}

export interface RexAdapter {
  newSession(label: string, options: {
    window?: string;
    cwd?: string;
    env?: Record<string, string>;
    command: string[];
    keepOpen?: boolean;
  }): Promise<NewSessionResult>;

  runBlock(session: string, options: {
    label?: string;
    focus?: boolean;
    cwd?: string;
    env?: Record<string, string>;
    command: string[];
    keepOpen?: boolean;
  }): Promise<RunBlockResult>;

  listBlocks(session: string): Promise<BlockInfo[]>;

  inspectSession(session: string): Promise<SessionInspectResult>;

  callBlock(session: string, blockId: string, method: string, params?: any): Promise<any>;

  capture(session: string, blockId?: string, options?: { trim?: boolean; lines?: number }): Promise<string>;

  sendText(session: string, blockId: string | undefined, text: string): Promise<void>;

  sendKey(session: string, blockId: string | undefined, key: string): Promise<void>;

  focus(session: string, target?: string): Promise<void>;

  killSession(session: string): Promise<void>;

  listSessions(): Promise<Array<{ sessionId: string; label: string }>>;

  subscribeEvents?(
    session: string,
    onEvent: (event: any) => void,
    onError?: (err: any) => void
  ): RexSubscription;
}
