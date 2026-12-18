/**
 * RemoteNpcBridgeClient — what the game instantiates.
 *
 *   const npc = RemoteNpcBridgeClient.fromLocation();   // reads ?npcUrl=wss://...
 *   await npc.connect({ clientId: localPlayerId });
 *   npc.onAction((a) => world.applyNpcAction(a));
 *
 * - With `?npcUrl=` it talks JSON over WebSocket to a relay (see examples/realtime-relay-server.mjs).
 * - Without it, or while the socket is down, it routes everything to `LocalFallbackProvider`,
 *   so NPCs always answer.
 * - Heartbeat (ping/pong), exponential-backoff reconnect, and a `window.JKU_NPC_BRIDGE` debug handle.
 * - Every inbound action is validated with `sanitizeNpcAction` before the game sees it.
 *
 * Browser-safe: uses the global `WebSocket` (also present in Node ≥ 22).
 */

import {
  NPC_PROTOCOL,
  NPC_PROTOCOL_VERSION,
  parseServerMessage,
  type ClientToServerMessage,
  type NpcAction,
  type NpcAudioChunk,
  type NpcId,
  type NpcProvider,
  type NpcProviderConfig,
  type Unsubscribe,
  type WorldContextSnapshot,
} from './contracts.js';
import { LocalFallbackProvider } from './localFallbackProvider.js';

export type BridgeStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'fallback' | 'closed';

/** Minimal WebSocket shape so tests and Node can inject an implementation. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}
export type WebSocketFactory = (url: string) => WebSocketLike;

export interface RemoteNpcBridgeOptions {
  /** ws:// or wss:// (http(s) is converted). Null/undefined = local fallback only. */
  url?: string | null;
  fallback?: NpcProvider;
  /** Ping interval. Default 10 000 ms. Dead after 2.5× without a pong. */
  heartbeatMs?: number;
  /** Reconnect backoff. Defaults: 1 000 ms doubling to 15 000 ms, unlimited attempts. */
  reconnect?: { initialMs?: number; maxMs?: number; maxAttempts?: number };
  /** How long `connect()` waits for the socket before resolving in fallback. Default 4 000 ms. */
  connectTimeoutMs?: number;
  /** Throttle for world snapshots sent to the server. Default 1 000 ms. */
  snapshotMinIntervalMs?: number;
  createSocket?: WebSocketFactory;
  /** Install `window.JKU_NPC_BRIDGE`. Default true in browsers. */
  exposeDebug?: boolean;
  logger?: Pick<Console, 'info' | 'warn'> | null;
}

const WS_OPEN = 1;

/** Read and normalise `?npcUrl=` from a query string. Returns null when absent or invalid. */
export function resolveNpcUrl(search: string = typeof location !== 'undefined' ? location.search : ''): string | null {
  const raw = new URLSearchParams(search).get('npcUrl');
  if (!raw) return null;
  return normaliseNpcUrl(raw);
}

export function normaliseNpcUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol === 'http:') u.protocol = 'ws:';
  else if (u.protocol === 'https:') u.protocol = 'wss:';
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
  return u.toString();
}

const randomId = () => `npc_${Math.random().toString(36).slice(2, 10)}`;

export class RemoteNpcBridgeClient implements NpcProvider {
  readonly url: string | null;
  readonly fallback: NpcProvider;
  private readonly opts: Required<Omit<RemoteNpcBridgeOptions, 'url' | 'fallback' | 'reconnect' | 'createSocket' | 'logger'>> & {
    reconnect: { initialMs: number; maxMs: number; maxAttempts: number };
  };
  private readonly createSocket: WebSocketFactory | null;
  private readonly log: Pick<Console, 'info' | 'warn'> | null;

  private ws: WebSocketLike | null = null;
  private _status: BridgeStatus = 'idle';
  private serverMode: 'realtime' | 'mock' | null = null;
  private config: NpcProviderConfig = {};
  private wantConnected = false;
  private forcedFallback = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  private lastSnapshot: WorldContextSnapshot | null = null;
  private lastSnapshotSentAt = 0;
  private pendingSnapshotTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly actionHandlers = new Set<(a: NpcAction) => void>();
  private readonly audioHandlers = new Set<(c: NpcAudioChunk) => void>();
  private readonly statusHandlers = new Set<(s: BridgeStatus) => void>();
  private readonly recentActions: Array<{ at: number; source: 'remote' | 'fallback'; action: NpcAction }> = [];
  private readonly recentErrors: Array<{ at: number; code: string; message: string }> = [];

  constructor(opts: RemoteNpcBridgeOptions = {}) {
    this.url = opts.url ? normaliseNpcUrl(opts.url) : null;
    this.fallback = opts.fallback ?? new LocalFallbackProvider();
    this.opts = {
      heartbeatMs: opts.heartbeatMs ?? 10_000,
      connectTimeoutMs: opts.connectTimeoutMs ?? 4_000,
      snapshotMinIntervalMs: opts.snapshotMinIntervalMs ?? 1_000,
      exposeDebug: opts.exposeDebug ?? typeof window !== 'undefined',
      reconnect: {
        initialMs: opts.reconnect?.initialMs ?? 1_000,
        maxMs: opts.reconnect?.maxMs ?? 15_000,
        maxAttempts: opts.reconnect?.maxAttempts ?? Infinity,
      },
    };
    this.log = opts.logger === undefined ? console : opts.logger;
    this.createSocket =
      opts.createSocket ??
      (typeof WebSocket !== 'undefined' ? (url: string) => new WebSocket(url) as unknown as WebSocketLike : null);

    if (opts.url && !this.url) this.log?.warn(`[npc-bridge] ignoring invalid npcUrl "${opts.url}"`);
    this.fallback.onAction((a) => this.deliver(a, 'fallback'));
    this.fallback.onAudioChunk?.((c) => this.deliverAudio(c));
  }

  /** Build from the page URL: `?npcUrl=wss://...` or local fallback. */
  static fromLocation(opts: Omit<RemoteNpcBridgeOptions, 'url'> = {}): RemoteNpcBridgeClient {
    return new RemoteNpcBridgeClient({ ...opts, url: resolveNpcUrl() });
  }

  get status(): BridgeStatus {
    return this._status;
  }

  /** True when replies come from the remote server right now. */
  get isRemote(): boolean {
    return !this.forcedFallback && this.ws?.readyState === WS_OPEN;
  }

  get mode(): 'remote-realtime' | 'remote-mock' | 'local-fallback' {
    if (!this.isRemote) return 'local-fallback';
    return this.serverMode === 'realtime' ? 'remote-realtime' : 'remote-mock';
  }

  onStatus(handler: (s: BridgeStatus) => void): Unsubscribe {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onAction(handler: (action: NpcAction) => void): Unsubscribe {
    this.actionHandlers.add(handler);
    return () => this.actionHandlers.delete(handler);
  }

  onAudioChunk(handler: (chunk: NpcAudioChunk) => void): Unsubscribe {
    this.audioHandlers.add(handler);
    return () => this.audioHandlers.delete(handler);
  }

  // ───────────────────────────────────────────── lifecycle

  async connect(config: NpcProviderConfig = {}): Promise<void> {
    this.config = { ...config, clientId: config.clientId ?? this.config.clientId ?? randomId() };
    this.wantConnected = true;
    await this.fallback.connect(this.config);
    this.installDebug();
    if (!this.url || !this.createSocket) {
      if (this.url && !this.createSocket) this.log?.warn('[npc-bridge] no WebSocket available; using local fallback');
      this.setStatus('fallback');
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const unsub = this.onStatus((s) => {
        if (s === 'open' || s === 'reconnecting' || s === 'closed') {
          unsub();
          done();
        }
      });
      setTimeout(() => {
        unsub();
        done();
      }, this.opts.connectTimeoutMs);
      this.openSocket();
    });
  }

  async disconnect(): Promise<void> {
    this.wantConnected = false;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      try {
        ws.close(1000, 'client disconnect');
      } catch {
        /* already closed */
      }
    }
    await this.fallback.disconnect();
    this.setStatus('closed');
  }

  /** Drop the current socket and reconnect now (debug helper). */
  reconnectNow(): void {
    if (!this.url) return;
    this.attempts = 0;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      try {
        ws.close(4000, 'manual reconnect');
      } catch {
        /* ignore */
      }
    }
    this.openSocket();
  }

  /** Force local replies even while the socket is open (debug / demo safety switch). */
  setForceFallback(on: boolean): void {
    this.forcedFallback = on;
    this.setStatus(on ? 'fallback' : this.ws?.readyState === WS_OPEN ? 'open' : this.url ? 'reconnecting' : 'fallback');
  }

  // ───────────────────────────────────────────── provider API

  pushWorldSnapshot(snapshot: WorldContextSnapshot): void {
    this.lastSnapshot = snapshot;
    this.fallback.pushWorldSnapshot(snapshot);
    if (!this.isRemote) return;
    const since = Date.now() - this.lastSnapshotSentAt;
    if (since >= this.opts.snapshotMinIntervalMs) {
      this.flushSnapshot();
    } else if (!this.pendingSnapshotTimer) {
      this.pendingSnapshotTimer = setTimeout(() => {
        this.pendingSnapshotTimer = null;
        this.flushSnapshot();
      }, this.opts.snapshotMinIntervalMs - since);
    }
  }

  async startConversation(npcId: NpcId, playerId: string, snapshot: WorldContextSnapshot): Promise<void> {
    this.lastSnapshot = snapshot;
    if (this.sendIfRemote({ v: NPC_PROTOCOL_VERSION, kind: 'start_conversation', npcId, playerId, snapshot })) return;
    await this.fallback.startConversation(npcId, playerId, snapshot);
  }

  async sendPlayerMessage(npcId: NpcId, text: string, snapshot: WorldContextSnapshot): Promise<void> {
    this.lastSnapshot = snapshot;
    const clean = text.trim().slice(0, 500);
    if (!clean) return;
    const msg: ClientToServerMessage = {
      v: NPC_PROTOCOL_VERSION,
      kind: 'player_message',
      npcId,
      playerId: snapshot.player.id,
      text: clean,
      snapshot,
    };
    if (this.sendIfRemote(msg)) return;
    await this.fallback.sendPlayerMessage(npcId, clean, snapshot);
  }

  sendPlayerAudioChunk(npcId: NpcId, pcm16Base64: string): void {
    const playerId = this.lastSnapshot?.player.id ?? this.config.clientId ?? 'player';
    // The local fallback can't understand audio; the game should fall back to typed chat.
    this.sendIfRemote({ v: NPC_PROTOCOL_VERSION, kind: 'player_audio_chunk', npcId, playerId, pcm16Base64 });
  }

  commitPlayerAudio(npcId: NpcId): void {
    const playerId = this.lastSnapshot?.player.id ?? this.config.clientId ?? 'player';
    this.sendIfRemote({ v: NPC_PROTOCOL_VERSION, kind: 'player_audio_commit', npcId, playerId });
  }

  async endConversation(npcId: NpcId, playerId: string): Promise<void> {
    if (this.sendIfRemote({ v: NPC_PROTOCOL_VERSION, kind: 'end_conversation', npcId, playerId })) return;
    await this.fallback.endConversation?.(npcId, playerId);
  }

  /** Voice input only works against a remote server. */
  get supportsVoiceInput(): boolean {
    return this.isRemote && this.serverMode === 'realtime';
  }

  // ───────────────────────────────────────────── socket internals

  private openSocket(): void {
    if (!this.url || !this.createSocket || !this.wantConnected) return;
    if (typeof location !== 'undefined' && location.protocol === 'https:' && this.url.startsWith('ws:')) {
      this.log?.warn('[npc-bridge] https pages can only open wss:// sockets; this connection will be blocked');
    }
    this.setStatus(this.attempts === 0 ? 'connecting' : 'reconnecting');
    let ws: WebSocketLike;
    try {
      ws = this.createSocket(this.url);
    } catch (err) {
      this.pushError('socket_create_failed', String(err));
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempts = 0;
      this.lastPongAt = Date.now();
      this.sendRaw({
        v: NPC_PROTOCOL_VERSION,
        kind: 'hello',
        clientId: this.config.clientId ?? randomId(),
        protocol: NPC_PROTOCOL,
        ...(this.config.gameVersion ? { gameVersion: this.config.gameVersion } : {}),
      });
      if (this.lastSnapshot) this.flushSnapshot();
      this.startHeartbeat();
      this.setStatus(this.forcedFallback ? 'fallback' : 'open');
      this.log?.info(`[npc-bridge] connected to ${this.url}`);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.handleMessage(typeof ev.data === 'string' ? ev.data : String(ev.data));
    };
    ws.onerror = () => {
      /* onclose follows and handles reconnect */
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.serverMode = null;
      this.stopHeartbeat();
      if (this.wantConnected) this.scheduleReconnect();
      else this.setStatus('closed');
    };
  }

  private scheduleReconnect(): void {
    const r = this.opts.reconnect;
    if (this.attempts >= r.maxAttempts) {
      this.setStatus('fallback');
      this.log?.warn('[npc-bridge] giving up on remote NPC server; staying on local fallback');
      return;
    }
    const delay = Math.min(r.maxMs, r.initialMs * 2 ** this.attempts) * (0.85 + Math.random() * 0.3);
    this.attempts += 1;
    this.setStatus('reconnecting');
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WS_OPEN) return;
      if (Date.now() - this.lastPongAt > this.opts.heartbeatMs * 2.5) {
        this.pushError('heartbeat_timeout', 'no pong from NPC server; reconnecting');
        ws.close(4001, 'heartbeat timeout');
        return;
      }
      this.sendRaw({ v: NPC_PROTOCOL_VERSION, kind: 'ping', t: Date.now() });
    }, this.opts.heartbeatMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pendingSnapshotTimer) clearTimeout(this.pendingSnapshotTimer);
    this.reconnectTimer = null;
    this.pendingSnapshotTimer = null;
  }

  private handleMessage(raw: string): void {
    const msg = parseServerMessage(raw);
    if (!msg) {
      this.pushError('bad_message', raw.slice(0, 200));
      return;
    }
    switch (msg.kind) {
      case 'welcome':
        this.serverMode = msg.mode;
        this.log?.info(`[npc-bridge] server "${msg.server}" (${msg.mode}) offers ${msg.npcs.join(', ')}`);
        return;
      case 'action':
        if (!this.forcedFallback) this.deliver(msg.action, 'remote');
        return;
      case 'audio_chunk':
        if (!this.forcedFallback) this.deliverAudio(msg.chunk);
        return;
      case 'pong':
        this.lastPongAt = Date.now();
        return;
      case 'error':
        this.pushError(msg.code, msg.message);
        return;
    }
  }

  private flushSnapshot(): void {
    if (!this.lastSnapshot) return;
    this.lastSnapshotSentAt = Date.now();
    this.sendRaw({ v: NPC_PROTOCOL_VERSION, kind: 'world_snapshot', snapshot: this.lastSnapshot });
  }

  private sendIfRemote(msg: ClientToServerMessage): boolean {
    if (!this.isRemote) return false;
    return this.sendRaw(msg);
  }

  private sendRaw(msg: ClientToServerMessage): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      this.pushError('send_failed', String(err));
      return false;
    }
  }

  private deliver(action: NpcAction, source: 'remote' | 'fallback'): void {
    this.recentActions.push({ at: Date.now(), source, action });
    if (this.recentActions.length > 25) this.recentActions.shift();
    for (const h of this.actionHandlers) {
      try {
        h(action);
      } catch (err) {
        this.log?.warn('[npc-bridge] action handler threw', err);
      }
    }
  }

  private deliverAudio(chunk: NpcAudioChunk): void {
    for (const h of this.audioHandlers) {
      try {
        h(chunk);
      } catch (err) {
        this.log?.warn('[npc-bridge] audio handler threw', err);
      }
    }
  }

  private pushError(code: string, message: string): void {
    this.recentErrors.push({ at: Date.now(), code, message });
    if (this.recentErrors.length > 15) this.recentErrors.shift();
    this.log?.warn(`[npc-bridge] ${code}: ${message}`);
  }

  private setStatus(s: BridgeStatus): void {
    if (this._status === s) return;
    this._status = s;
    for (const h of this.statusHandlers) h(s);
  }

  // ───────────────────────────────────────────── debug handle

  /** Plain-object view for logs and the debug console. */
  debugState() {
    return {
      status: this._status,
      mode: this.mode,
      url: this.url,
      reconnectAttempts: this.attempts,
      lastPongMsAgo: this.lastPongAt ? Date.now() - this.lastPongAt : null,
      recentActions: [...this.recentActions],
      recentErrors: [...this.recentErrors],
    };
  }

  private installDebug(): void {
    if (!this.opts.exposeDebug || typeof window === 'undefined') return;
    const target = window as unknown as { JKU_NPC_BRIDGE?: unknown };
    target.JKU_NPC_BRIDGE = {
      client: this,
      state: () => this.debugState(),
      /** `JKU_NPC_BRIDGE.say('prof_compiler', 'give me a tip')` */
      say: (npcId: NpcId, text: string) => {
        if (!this.lastSnapshot) return 'push a world snapshot first';
        void this.sendPlayerMessage(npcId, text, this.lastSnapshot);
        return 'sent';
      },
      greet: (npcId: NpcId) => {
        if (!this.lastSnapshot) return 'push a world snapshot first';
        void this.startConversation(npcId, this.lastSnapshot.player.id, this.lastSnapshot);
        return 'sent';
      },
      forceFallback: (on = true) => this.setForceFallback(on),
      reconnect: () => this.reconnectNow(),
      snapshot: () => this.lastSnapshot,
    };
  }
}
