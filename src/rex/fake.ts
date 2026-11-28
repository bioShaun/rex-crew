import {
  inferPreferredFocusClientId,
  performFocusClientSelection,
  resolveFocusSelection,
  type RexAdapter,
  type NewSessionResult,
  type RunBlockResult,
  type BlockInfo,
  type RexClientInfo,
  type SessionInspectResult,
  type RexSubscription,
  type FocusOutcome,
} from './adapter.js';

export interface FakeCallRecord {
  method: string;
  args: any;
}

interface FakeBlock {
  blockId: string;
  label: string;
  windowId: string;
  captureText?: string;
  programStatus?: any;
  owner?: string;
}

interface FakeWindow {
  windowId: string;
  label?: string;
  blockIds: string[];
}

interface FakeSession {
  sessionId: string;
  label: string;
  windows: Map<string, FakeWindow>;
  blocks: Map<string, FakeBlock>;
}

export class FakeRexAdapter implements RexAdapter {
  public calls: FakeCallRecord[] = [];
  public sessions: Map<string, FakeSession> = new Map();
  public clients: RexClientInfo[] = [];
  public lastFocusOutcome?: FocusOutcome;
  private idCounter = 1;
  private eventListeners: Map<string, Set<(event: any) => void>> = new Map();

  setClients(clients: RexClientInfo[]): void {
    this.clients = clients;
  }

  setBlockOwner(blockId: string, owner: string): void {
    for (const session of this.sessions.values()) {
      const b = session.blocks.get(blockId);
      if (b) {
        b.owner = owner;
        return;
      }
    }
  }

  private generateId(prefix: string): string {
    const hex = (this.idCounter++).toString(16).padStart(8, '0');
    return `${prefix}:fake-0000-0000-${hex}`;
  }

  private findSession(sessionOrLabel: string): FakeSession | undefined {
    if (this.sessions.has(sessionOrLabel)) {
      return this.sessions.get(sessionOrLabel);
    }
    for (const s of this.sessions.values()) {
      if (s.label === sessionOrLabel || s.sessionId === sessionOrLabel) {
        return s;
      }
    }
    return undefined;
  }

  async newSession(label: string, options: {
    window?: string;
    cwd?: string;
    env?: Record<string, string>;
    command: string[];
    keepOpen?: boolean;
  }): Promise<NewSessionResult> {
    this.calls.push({ method: 'newSession', args: { label, ...options } });

    const sessionId = this.generateId('session');
    const windowId = this.generateId('window');
    const blockId = this.generateId('block');

    const block: FakeBlock = {
      blockId,
      label: options.window || 'shell',
      windowId,
    };

    const win: FakeWindow = {
      windowId,
      label: options.window,
      blockIds: [blockId],
    };

    const session: FakeSession = {
      sessionId,
      label,
      windows: new Map([[windowId, win]]),
      blocks: new Map([[blockId, block]]),
    };

    this.sessions.set(label, session);

    return { sessionId, windowId, blockId };
  }

  async runBlock(sessionName: string, options: {
    label?: string;
    focus?: boolean;
    cwd?: string;
    env?: Record<string, string>;
    command: string[];
    keepOpen?: boolean;
  }): Promise<RunBlockResult> {
    this.calls.push({ method: 'runBlock', args: { session: sessionName, ...options } });

    const session = this.findSession(sessionName);
    if (!session) {
      throw new Error(`Session not found: ${sessionName}`);
    }

    const windowId = this.generateId('window');
    const blockId = this.generateId('block');

    const block: FakeBlock = {
      blockId,
      label: options.label || 'shell',
      windowId,
    };

    const win: FakeWindow = {
      windowId,
      label: options.label,
      blockIds: [blockId],
    };

    session.windows.set(windowId, win);
    session.blocks.set(blockId, block);

    return { blockId, windowId };
  }

  async listBlocks(sessionName: string): Promise<BlockInfo[]> {
    this.calls.push({ method: 'listBlocks', args: { session: sessionName } });
    const session = this.findSession(sessionName);
    if (!session) {
      return [];
    }
    return Array.from(session.blocks.values()).map((b) => ({
      blockId: b.blockId,
      label: b.label,
      windowId: b.windowId,
    }));
  }

  async inspectSession(sessionName: string): Promise<SessionInspectResult> {
    this.calls.push({ method: 'inspectSession', args: { session: sessionName } });
    const session = this.findSession(sessionName);
    if (!session) {
      throw new Error(`Session not found: ${sessionName}`);
    }

    const windows = Array.from(session.windows.values()).map((w) => ({
      windowId: w.windowId,
      label: w.label,
      focusedBlockId: w.blockIds[0],
      blocks: w.blockIds.map((id) => {
        const b = session.blocks.get(id)!;
        return {
          blockId: b.blockId,
          label: b.label,
          windowId: b.windowId,
          owner: b.owner,
        };
      }),
    }));

    return {
      sessionId: session.sessionId,
      label: session.label,
      windows,
    };
  }

  async callBlock(sessionName: string, blockId: string, method: string, params?: any): Promise<any> {
    this.calls.push({ method: 'callBlock', args: { session: sessionName, blockId, method, params } });
    const session = this.findSession(sessionName);
    const block = session?.blocks.get(blockId);
    if (method === 'program_status') {
      return block?.programStatus || { records: [] };
    }
    return {};
  }

  async capture(sessionName: string, blockId?: string, options?: { trim?: boolean; lines?: number }): Promise<string> {
    this.calls.push({ method: 'capture', args: { session: sessionName, blockId, options } });
    const session = this.findSession(sessionName);
    if (!session) return '';
    let b: FakeBlock | undefined;
    if (blockId) {
      b = session.blocks.get(blockId);
    } else {
      b = session.blocks.values().next().value;
    }
    const text = b?.captureText || '';
    return options?.trim ? text.trim() : text;
  }

  async sendText(sessionName: string, blockId: string | undefined, text: string): Promise<void> {
    this.calls.push({ method: 'sendText', args: { session: sessionName, blockId, text } });
  }

  async sendKey(sessionName: string, blockId: string | undefined, key: string): Promise<void> {
    this.calls.push({ method: 'sendKey', args: { session: sessionName, blockId, key } });
  }

  async focus(sessionName: string, target?: string): Promise<void> {
    this.calls.push({ method: 'focus', args: { session: sessionName, target } });
    if (!target) {
      this.lastFocusOutcome = { sessionFocused: true, clientSelected: false };
      return;
    }

    const session = this.findSession(sessionName);
    if (!session) {
      this.lastFocusOutcome = { sessionFocused: false, clientSelected: false, reason: 'session_not_found' };
      return;
    }

    const inspect = await this.inspectSession(sessionName);
    const preferredClientId = await inferPreferredFocusClientId(this);
    const selection = resolveFocusSelection(inspect, this.clients, target, { preferredClientId });
    this.lastFocusOutcome = selection.outcome;

    const selectedClientId = await performFocusClientSelection(selection, (clientId, action, params) =>
      this.performClientAction(clientId, action, params)
    );
    if (selectedClientId) {
      this.lastFocusOutcome = {
        sessionFocused: true,
        clientSelected: true,
        selectedClientId,
      };
    }
  }

  async killBlock(sessionName: string, blockId: string): Promise<void> {
    this.calls.push({ method: 'killBlock', args: { session: sessionName, blockId } });
    const session = this.findSession(sessionName);
    if (!session) return;
    session.blocks.delete(blockId);
    for (const win of session.windows.values()) {
      win.blockIds = win.blockIds.filter((id) => id !== blockId);
    }
  }

  async listClients(): Promise<RexClientInfo[]> {
    this.calls.push({ method: 'listClients', args: {} });
    return [...this.clients];
  }

  async performClientAction(
    clientId: string,
    action: string,
    params?: Record<string, string>
  ): Promise<void> {
    this.calls.push({ method: 'performClientAction', args: { clientId, action, params } });
  }

  async killSession(sessionName: string): Promise<void> {
    this.calls.push({ method: 'killSession', args: { session: sessionName } });
    const session = this.findSession(sessionName);
    if (session) {
      this.sessions.delete(session.label);
      this.sessions.delete(session.sessionId);
    }
  }

  async listSessions(): Promise<Array<{ sessionId: string; label: string }>> {
    this.calls.push({ method: 'listSessions', args: {} });
    const seen = new Set<string>();
    const result: Array<{ sessionId: string; label: string }> = [];
    for (const s of this.sessions.values()) {
      if (!seen.has(s.sessionId)) {
        seen.add(s.sessionId);
        result.push({ sessionId: s.sessionId, label: s.label });
      }
    }
    return result;
  }

  setBlockCapture(blockId: string, text: string): void {
    for (const session of this.sessions.values()) {
      const b = session.blocks.get(blockId);
      if (b) {
        b.captureText = text;
        return;
      }
    }
  }

  setBlockProgramStatus(blockId: string, status: any): void {
    for (const session of this.sessions.values()) {
      const b = session.blocks.get(blockId);
      if (b) {
        b.programStatus = status;
        this.emitSessionEvent(session.label, {
          type: 'session_event',
          payload: {
            session_id: session.sessionId,
            event: {
              type: 'block_event',
              payload: {
                block_id: blockId,
                name: 'program_status_changed',
                payload: {
                  record: status.records?.[0] || status,
                  reason: 'report',
                },
              },
            },
          },
        });
        return;
      }
    }
  }

  subscribeEvents(sessionName: string, onEvent: (event: any) => void): RexSubscription {
    this.calls.push({ method: 'subscribeEvents', args: { session: sessionName } });
    if (!this.eventListeners.has(sessionName)) {
      this.eventListeners.set(sessionName, new Set());
    }
    const set = this.eventListeners.get(sessionName)!;
    set.add(onEvent);
    return {
      unsubscribe: () => {
        set.delete(onEvent);
      },
    };
  }

  emitEvent(event: any): void {
    for (const set of this.eventListeners.values()) {
      for (const listener of Array.from(set)) {
        listener(event);
      }
    }
  }

  emitSessionEvent(sessionName: string, event: any): void {
    const session = this.findSession(sessionName);
    const keys = [sessionName];
    if (session) {
      keys.push(session.sessionId);
      keys.push(session.label);
    }
    for (const key of keys) {
      const listeners = this.eventListeners.get(key);
      if (listeners) {
        for (const listener of Array.from(listeners)) {
          listener(event);
        }
      }
    }
  }
}
