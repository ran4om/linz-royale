import { MAX_PLAYERS, NET, NET_PROTOCOL_VERSION } from '../shared/constants';
import type {
  AbilityId, ConnectionStatus, HackNode, HitEvent, KillFeedEntry, LobbyPlayer, LootItem,
  MatchSettings, NetworkMessage, NpcDialogueEvent, PatchProgram, PlayerId, PlayerInputFrame,
  PlayerState, RemotePlayerSnapshot, RoomCode, RoomLobbyState, StormState, ToastMessage,
} from '../shared/types';
import { buildJoinUrl, generateRoomCode, getRoomCodeFromUrl, updateUrlRoomParam } from './RoomQR';
import { PeerTransport, type TransportPreference } from './PeerTransport';
import { RemoteInterpolator } from './RemoteInterpolator';

export type NetworkMode = 'solo' | 'host' | 'client';
export interface NetworkManagerOptions {
  playerId?: PlayerId;
  callsign?: string;
  ability?: AbilityId;
  mode?: NetworkMode;
  transport?: TransportPreference;
  settings?: Partial<MatchSettings>;
}
export interface SnapshotEvent { t: number; players: RemotePlayerSnapshot[]; storm: StormState | null; alive: number; }
export type Unsubscribe = () => void;
type LobbyListener = (lobby: RoomLobbyState) => void;
type StartListener = (message: Extract<NetworkMessage, { type: 'match_start' }>) => void;
type EndListener = (message: Extract<NetworkMessage, { type: 'match_end' }>) => void;
type SnapshotListener = (snapshot: SnapshotEvent) => void;
type ClientMessageListener = (peerId: PlayerId, message: NetworkMessage) => void;

const newId = () => `player-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36).slice(-4)}`;
const defaultSettings = (): MatchSettings => ({ duration: 'demo', botFill: 0, seed: Math.floor(Math.random() * 0x7fffffff) });
const noop = () => undefined;

/** High-level lobby, lifecycle and gameplay message coordinator. */
export class NetworkManager {
  readonly localPlayerId: PlayerId;
  readonly interpolator = new RemoteInterpolator();
  readonly mode: NetworkMode;
  private readonly callsign: string;
  private readonly ability: AbilityId;
  private readonly transport: PeerTransport;
  private readonly settingsDefaults: MatchSettings;
  private lobbyState: RoomLobbyState | null = null;
  private roomCode: RoomCode | null = null;
  private pingTimer: number | ReturnType<typeof setInterval> | null = null;
  private disconnectTimers = new Map<PlayerId, ReturnType<typeof setTimeout>>();
  private closed = false;
  private readonly lobbyListeners = new Set<LobbyListener>();
  private readonly matchStartListeners = new Set<StartListener>();
  private readonly matchEndListeners = new Set<EndListener>();
  private readonly snapshotListeners = new Set<SnapshotListener>();
  private readonly hitListeners = new Set<(event: HitEvent) => void>();
  private readonly killFeedListeners = new Set<(event: KillFeedEntry) => void>();
  private readonly lootListeners = new Set<(loot: LootItem[], removed?: string[]) => void>();
  private readonly hackListeners = new Set<(node: HackNode) => void>();
  private readonly npcListeners = new Set<(event: NpcDialogueEvent) => void>();
  private readonly toastListeners = new Set<(toast: ToastMessage) => void>();
  private readonly clientMessageListeners = new Set<ClientMessageListener>();

  constructor(options: NetworkManagerOptions = {}) {
    this.localPlayerId = options.playerId ?? newId();
    this.callsign = options.callsign?.trim().slice(0, 24) || `PLAYER-${this.localPlayerId.slice(-4).toUpperCase()}`;
    this.ability = options.ability ?? 'swarm';
    this.mode = options.mode ?? 'solo';
    this.settingsDefaults = { ...defaultSettings(), ...options.settings };
    this.transport = new PeerTransport({ localId: this.localPlayerId, preference: options.transport ?? 'auto' });
    this.transport.onMessage((peerId, message) => this.receive(peerId, message));
    this.transport.onPeerConnected((peerId) => this.peerConnected(peerId));
    this.transport.onPeerDisconnected((peerId) => this.peerDisconnected(peerId));
    this.transport.onStatusChange((status, detail) => this.transportStatus(status, detail));
    if (this.mode === 'solo') this.startSolo();
  }

  get room(): RoomCode | null { return this.roomCode; }
  get lobby(): RoomLobbyState | null { return this.lobbyState; }
  get isHost(): boolean { return this.mode === 'host'; }
  get transportKind() { return this.transport.transport; }

  private subscribe<T>(set: Set<T>, cb: T): Unsubscribe { set.add(cb); return () => set.delete(cb); }
  onLobbyChange(cb: LobbyListener): Unsubscribe { return this.subscribe(this.lobbyListeners, cb); }
  onMatchStart(cb: StartListener): Unsubscribe { return this.subscribe(this.matchStartListeners, cb); }
  onMatchEnd(cb: EndListener): Unsubscribe { return this.subscribe(this.matchEndListeners, cb); }
  onSnapshot(cb: SnapshotListener): Unsubscribe { return this.subscribe(this.snapshotListeners, cb); }
  onHit(cb: (event: HitEvent) => void): Unsubscribe { return this.subscribe(this.hitListeners, cb); }
  onKillFeed(cb: (event: KillFeedEntry) => void): Unsubscribe { return this.subscribe(this.killFeedListeners, cb); }
  onLootUpdate(cb: (loot: LootItem[], removed?: string[]) => void): Unsubscribe { return this.subscribe(this.lootListeners, cb); }
  onHackUpdate(cb: (node: HackNode) => void): Unsubscribe { return this.subscribe(this.hackListeners, cb); }
  onNpcDialogue(cb: (event: NpcDialogueEvent) => void): Unsubscribe { return this.subscribe(this.npcListeners, cb); }
  onToast(cb: (toast: ToastMessage) => void): Unsubscribe { return this.subscribe(this.toastListeners, cb); }
  onClientMessage(cb: ClientMessageListener): Unsubscribe { return this.subscribe(this.clientMessageListeners, cb); }

  startSolo(): void {
    this.roomCode = null;
    this.lobbyState = null;
    this.stopPingLoop();
    this.emitToast({ tone: 'info', title: 'Solo session ready' });
  }

  async hostRoom(roomCode = generateRoomCode()): Promise<RoomLobbyState> {
    if (this.mode !== 'host') throw new Error('NetworkManager was not created in host mode');
    this.roomCode = roomCode.toUpperCase() as RoomCode;
    updateUrlRoomParam(this.roomCode);
    this.lobbyState = {
      code: this.roomCode,
      hostId: this.localPlayerId,
      players: [this.localLobbyPlayer(true)],
      settings: { ...this.settingsDefaults },
      status: 'connecting',
      transport: 'peerjs',
      joinUrl: buildJoinUrl(this.roomCode),
      createdAt: Date.now(),
    };
    this.emitLobby();
    try {
      await this.transport.hostRoom(this.roomCode);
      this.lobbyState.transport = this.transport.transport === 'local-sse' ? 'local-sse' : 'peerjs';
      this.lobbyState.status = 'host';
      this.emitLobby();
      this.startPingLoop();
      return this.lobbyState;
    } catch (error) {
      this.lobbyState.status = 'error';
      this.lobbyState.error = error instanceof Error ? error.message : String(error);
      this.emitLobby();
      throw error;
    }
  }

  async joinRoom(roomCode = getRoomCodeFromUrl()): Promise<RoomLobbyState> {
    if (this.mode !== 'client') throw new Error('NetworkManager was not created in client mode');
    if (!roomCode) throw new Error('A four-character room code is required');
    this.roomCode = roomCode.toUpperCase() as RoomCode;
    updateUrlRoomParam(this.roomCode);
    this.lobbyState = {
      code: this.roomCode,
      hostId: '',
      players: [],
      settings: { ...this.settingsDefaults },
      status: 'connecting',
      transport: 'peerjs',
      joinUrl: buildJoinUrl(this.roomCode),
      createdAt: Date.now(),
    };
    this.emitLobby();
    try {
      await this.transport.joinRoom(this.roomCode);
      this.lobbyState.transport = this.transport.transport === 'local-sse' ? 'local-sse' : 'peerjs';
      this.lobbyState.status = 'connecting';
      this.transport.sendToHost({ type: 'hello', playerId: this.localPlayerId, callsign: this.callsign, ability: this.ability, version: NET_PROTOCOL_VERSION });
      this.startPingLoop();
      return this.lobbyState;
    } catch (error) {
      this.lobbyState.status = 'error';
      this.lobbyState.error = error instanceof Error ? error.message : String(error);
      this.emitLobby();
      throw error;
    }
  }

  /** Host starts the authoritative match and sends the initial world state. */
  updateSettings(settings: MatchSettings): void {
    if (this.mode !== 'host' || !this.lobbyState) return;
    this.lobbyState.settings = { ...this.lobbyState.settings, ...settings };
    this.emitLobby();
    this.transport.broadcast({ type: 'lobby', lobby: this.lobbyState });
  }

  startMatch(players: PlayerState[], loot: LootItem[], hackNodes: HackNode[], settings?: MatchSettings, startsAt = Date.now() + NET.countdownSeconds * 1000): void {
    if (this.mode !== 'host' || !this.lobbyState) throw new Error('Only a host can start a match');
    this.lobbyState.status = 'host';
    this.emitLobby();
    const message: Extract<NetworkMessage, { type: 'match_start' }> = { type: 'match_start', settings: settings ?? this.lobbyState.settings, startsAt, players, loot, hackNodes };
    this.transport.broadcast(message);
    this.emitStart(message);
  }
  endMatch(winnerId: PlayerId | null, placements: Array<{ id: PlayerId; placement: number }>): void {
    const message: Extract<NetworkMessage, { type: 'match_end' }> = { type: 'match_end', winnerId, placements };
    if (this.mode === 'host') this.transport.broadcast(message);
    this.emitEnd(message);
  }
  broadcastSnapshot(snapshot: SnapshotEvent): void {
    if (this.mode !== 'host') return;
    this.transport.broadcast({ type: 'snapshot', ...snapshot });
  }
  broadcastMessage(message: NetworkMessage, excludePeerId?: PlayerId): void { if (this.mode === 'host') this.transport.broadcast(message, excludePeerId); }
  sendInput(frame: PlayerInputFrame): void { if (this.mode === 'client') this.transport.sendToHost({ type: 'input', frame }); }
  sendMessage(message: NetworkMessage): void { if (this.mode === 'client') this.transport.sendToHost(message); else if (this.mode === 'host') this.transport.broadcast(message); }

  private localLobbyPlayer(isHost: boolean): LobbyPlayer {
    return { id: this.localPlayerId, callsign: this.callsign, ability: this.ability, ready: isHost, isHost, isBot: false, colorIndex: 0 };
  }
  private peerConnected(peerId: PlayerId): void {
    const timer = this.disconnectTimers.get(peerId);
    if (timer) { clearTimeout(timer); this.disconnectTimers.delete(peerId); }
  }
  private peerDisconnected(peerId: PlayerId): void {
    if (this.mode === 'client' && this.lobbyState?.hostId === peerId) {
      this.lobbyState.status = 'reconnecting';
      this.emitLobby();
      this.emitToast({ tone: 'danger', title: 'Host disconnected', body: 'Return to the lobby and rejoin the room.' });
      return;
    }
    if (this.mode !== 'host' || !this.lobbyState) return;
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(peerId);
      if (!this.lobbyState) return;
      this.lobbyState.players = this.lobbyState.players.filter((player) => player.id !== peerId);
      this.emitLobby();
      this.transport.broadcast({ type: 'lobby', lobby: this.lobbyState });
    }, NET.disconnectTimeoutMs);
    this.disconnectTimers.set(peerId, timer);
  }

  private transportStatus(status: ConnectionStatus, detail?: string): void {
    if (!this.lobbyState || this.closed) return;
    if (this.mode === 'host' && status === 'host') this.lobbyState.status = 'host';
    else if (this.mode === 'client' && (status === 'connected' || status === 'connecting' || status === 'reconnecting')) this.lobbyState.status = status;
    if (detail && status === 'error') this.lobbyState.error = detail;
    this.emitLobby();
  }

  private receive(peerId: PlayerId, message: NetworkMessage): void {
    if (message.type === 'hello') { this.receiveHello(peerId, message); return; }
    if (this.mode === 'host') { this.receiveHostMessage(peerId, message); return; }
    switch (message.type) {
      case 'welcome':
        if (this.lobbyState) { this.lobbyState.hostId = peerId; this.lobbyState.players = message.lobby.players; this.lobbyState.settings = message.lobby.settings; this.lobbyState.status = 'connected'; this.emitLobby(); }
        break;
      case 'lobby': this.lobbyState = message.lobby; this.emitLobby(); break;
      case 'match_start': this.emitStart(message); break;
      case 'match_end': this.emitEnd(message); break;
      case 'snapshot': this.interpolator.pushMany(message.players); this.emitSnapshot(message); break;
      case 'hit': this.emitSet(this.hitListeners, message.hit); break;
      case 'killfeed': this.emitSet(this.killFeedListeners, message.entry); break;
      case 'loot_update': this.emitLoot(message.loot, message.removed); break;
      case 'hack_update': this.emitSet(this.hackListeners, message.node); break;
      case 'npc_dialogue': this.emitSet(this.npcListeners, message.event); break;
      case 'toast': this.emitToast(message.toast); break;
      case 'ping': this.transport.sendTo(peerId, { type: 'pong', t: message.t, hostTime: Date.now() }); break;
      case 'pong': this.updatePing(message.t); break;
      default: break;
    }
  }

  private receiveHello(peerId: PlayerId, message: Extract<NetworkMessage, { type: 'hello' }>): void {
    if (this.mode !== 'host' || !this.lobbyState) return;
    if (message.version !== NET_PROTOCOL_VERSION) { this.transport.sendTo(peerId, { type: 'kick', reason: `Protocol mismatch. Host=${NET_PROTOCOL_VERSION}, client=${message.version}` }); return; }
    const existing = this.lobbyState.players.find((player) => player.id === message.playerId);
    if (!existing && this.lobbyState.players.filter((player) => !player.isBot).length >= MAX_PLAYERS) { this.transport.sendTo(peerId, { type: 'kick', reason: 'Room is full' }); return; }
    const player: LobbyPlayer = existing ?? { id: message.playerId, callsign: message.callsign, ability: message.ability, ready: false, isHost: false, isBot: false, colorIndex: this.lobbyState.players.length % 8 };
    player.callsign = message.callsign; player.ability = message.ability;
    if (!existing) this.lobbyState.players.push(player);
    this.lobbyState.status = 'host';
    const welcome: Extract<NetworkMessage, { type: 'welcome' }> = { type: 'welcome', playerId: message.playerId, lobby: this.lobbyState, hostTime: Date.now() };
    this.transport.sendTo(peerId, welcome);
    this.transport.broadcast({ type: 'lobby', lobby: this.lobbyState }, peerId);
    this.emitLobby();
  }

  private receiveHostMessage(peerId: PlayerId, message: NetworkMessage): void {
    if (message.type === 'ping') { this.transport.sendTo(peerId, { type: 'pong', t: message.t, hostTime: Date.now() }); return; }
    if (message.type === 'pong') { this.updatePingForPeer(peerId, message.t); return; }
    if (message.type === 'lobby_update' && this.lobbyState) {
      const player = this.lobbyState.players.find((candidate) => candidate.id === peerId);
      if (player) { if (message.callsign !== undefined) player.callsign = message.callsign; if (message.ability !== undefined) player.ability = message.ability; if (message.ready !== undefined) player.ready = message.ready; this.emitLobby(); this.transport.broadcast({ type: 'lobby', lobby: this.lobbyState }); }
      return;
    }
    for (const cb of this.clientMessageListeners) cb(peerId, message);
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      switch (this.mode) {
        case 'host':
          for (const player of this.lobbyState?.players ?? []) if (!player.isHost && !player.isBot) this.transport.sendTo(player.id, { type: 'ping', t: Date.now() });
          break;
        case 'client':
          this.transport.sendToHost({ type: 'ping', t: Date.now() });
          break;
      }
    }, NET.pingIntervalMs);
  }
  private stopPingLoop(): void { if (this.pingTimer !== null) clearInterval(this.pingTimer); this.pingTimer = null; }
  private updatePing(sentAt: number): void {
    if (!this.lobbyState) return;
    const ping = Math.max(0, Date.now() - sentAt);
    const player = this.lobbyState.players.find((candidate) => candidate.id === this.localPlayerId);
    if (player) player.ping = ping;
    if (this.mode === 'host') { const remote = this.lobbyState.players.find((candidate) => candidate.id !== this.localPlayerId); if (remote) remote.ping = ping; this.emitLobby(); }
  }
  private updatePingForPeer(peerId: PlayerId, sentAt: number): void {
    if (!this.lobbyState) return;
    const ping = Math.max(0, Date.now() - sentAt);
    const player = this.lobbyState.players.find((candidate) => candidate.id === peerId);
    if (player) { player.ping = ping; this.emitLobby(); }
  }

  private emitSet<T>(set: Set<(value: T) => void>, value: T): void { for (const cb of set) cb(value); }
  private emitLobby(): void { if (this.lobbyState) for (const cb of this.lobbyListeners) cb(this.lobbyState); }
  private emitStart(message: Extract<NetworkMessage, { type: 'match_start' }>): void { for (const cb of this.matchStartListeners) cb(message); }
  private emitEnd(message: Extract<NetworkMessage, { type: 'match_end' }>): void { for (const cb of this.matchEndListeners) cb(message); }
  private emitSnapshot(message: Extract<NetworkMessage, { type: 'snapshot' }>): void { for (const cb of this.snapshotListeners) cb(message); }
  private emitLoot(loot: LootItem[], removed?: string[]): void { for (const cb of this.lootListeners) cb(loot, removed); }
  private emitToast(toast: ToastMessage): void { for (const cb of this.toastListeners) cb(toast); }

  close(): void {
    this.closed = true;
    this.stopPingLoop();
    for (const timer of this.disconnectTimers.values()) clearTimeout(timer);
    this.disconnectTimers.clear();
    this.transport.close();
  }
}

export { noop };
