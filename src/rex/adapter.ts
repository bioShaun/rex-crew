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
  owner?: string;
}

export interface RexClientInfo {
  clientId: string;
  kind: string; // 例如 "app" | "cli"
  attachedSessionId?: string;
  attachedSessionIds?: string[];
  clientName?: string;
}

export interface FocusOutcome {
  sessionFocused: boolean;
  clientSelected: boolean;
  selectedClientId?: string;
  reason?: string;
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

  lastFocusOutcome?: FocusOutcome;

  killBlock(session: string, blockId: string): Promise<void>;

  killSession(session: string): Promise<void>;

  listSessions(): Promise<Array<{ sessionId: string; label: string }>>;

  listClients?(): Promise<RexClientInfo[]>;

  performClientAction?(
    clientId: string,
    action: string,
    params?: Record<string, string>
  ): Promise<void>;

  subscribeEvents?(
    session: string,
    onEvent: (event: any) => void,
    onError?: (err: any) => void
  ): RexSubscription;
}

export interface FocusSelectionResult {
  sessionId: string;
  windowId?: string;
  client?: RexClientInfo;
  outcome: FocusOutcome;
}

/**
 * Resolve target window and preferred Rex.app client for focusing a block or window.
 * Shared between CliRexAdapter and FakeRexAdapter so selection priority stays identical.
 */
export function resolveFocusSelection(
  inspect: SessionInspectResult,
  clients: RexClientInfo[],
  target: string,
  env?: { currentBlockId?: string; preferredClientId?: string }
): FocusSelectionResult {
  const sessionId = inspect.sessionId;
  const currentBlockId = env?.currentBlockId ?? (process.env.REX_BLOCK || process.env.REX_BLOCK_ID);
  const preferredClientId = env?.preferredClientId ?? process.env.REX_CLIENT_ID;

  let targetWindowId: string | undefined;
  let targetBlockOwner: string | undefined;
  let currentBlockOwner: string | undefined;
  let fallbackConsoleOwner: string | undefined;

  for (const w of inspect.windows) {
    if (!targetWindowId && w.windowId === target) {
      targetWindowId = w.windowId;
    }
    for (const b of w.blocks || []) {
      if (!targetWindowId && (b.blockId === target || b.label === target)) {
        targetWindowId = w.windowId;
        targetBlockOwner = b.owner;
      }
      if (currentBlockId && b.blockId === currentBlockId) {
        currentBlockOwner = b.owner;
      } else if (!fallbackConsoleOwner && b.label === 'console') {
        fallbackConsoleOwner = b.owner;
      }
    }
  }

  if (!targetWindowId) {
    return {
      sessionId,
      outcome: { sessionFocused: true, clientSelected: false, reason: 'target_not_found' },
    };
  }

  const appClients = clients.filter((c) => c.kind === 'app' && c.clientId);
  if (appClients.length === 0) {
    return {
      sessionId,
      windowId: targetWindowId,
      outcome: { sessionFocused: true, clientSelected: false, reason: 'no_app_client' },
    };
  }

  const consoleBlockOwner = currentBlockOwner ?? fallbackConsoleOwner;
  const candidateIds = [preferredClientId, consoleBlockOwner, targetBlockOwner];
  let targetClient: RexClientInfo | undefined;
  for (const cid of candidateIds) {
    if (!cid) continue;
    targetClient = appClients.find((c) => c.clientId === cid);
    if (targetClient) break;
  }

  if (!targetClient) {
    targetClient = appClients.find(
      (c) => c.attachedSessionId === sessionId || c.attachedSessionIds?.includes(sessionId)
    );
  }

  if (!targetClient) {
    return {
      sessionId,
      windowId: targetWindowId,
      outcome: { sessionFocused: true, clientSelected: false, reason: 'no_matching_app_client' },
    };
  }

  return {
    sessionId,
    windowId: targetWindowId,
    client: targetClient,
    outcome: {
      sessionFocused: true,
      clientSelected: true,
      selectedClientId: targetClient.clientId,
    },
  };
}
