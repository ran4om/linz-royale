import { Peer, type DataConnection } from 'peerjs';
import { PEER_ID_PREFIX } from '../shared/constants';
import type { ConnectionStatus, NetworkMessage, PlayerId, RoomCode, SignalEnvelope } from '../shared/types';

export type TransportKind = 'peerjs' | 'local-sse' | 'broadcast';
export type TransportPreference = 'auto' | 'peerjs' | 'local-sse';
export interface PeerTransportOptions {
  /** Stable client id is useful for reconnects and deterministic tests. */
  localId?: PlayerId;
  preference?: TransportPreference;
  signalPath?: string;
  /** Disable fallbacks when a caller wants failures surfaced immediately. */
  allowFallback?: boolean;
}
export type TransportMessageHandler = (peerId: PlayerId, message: NetworkMessage) => void;
export type TransportPeerHandler = (peerId: PlayerId) => void;
export type TransportStatusHandler = (status: ConnectionStatus, detail?: string) => void;

type RtcPeer = { pc: RTCPeerConnection; channel?: RTCDataChannel; pendingIce: RTCIceCandidateInit[]; connected: boolean };
const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
const asError = (error: unknown) => error instanceof Error ? error.message : String(error);
const makeId = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;

/**
 * Host-star data transport. Local Vite signaling uses the exact SSE/POST contract
 * declared in vite.config.ts. PeerJS is used for production by default.
 */
export class PeerTransport {
  readonly localId: PlayerId;
  readonly options: Required<Pick<PeerTransportOptions, 'signalPath' | 'allowFallback'>> & { preference: TransportPreference };
  private mode: TransportKind | null = null;
  private role: 'host' | 'client' | null = null;
  private roomCode: RoomCode | null = null;
  private eventSource: EventSource | null = null;
  private broadcastChannel: BroadcastChannel | null = null;
  private peer: Peer | null = null;
  private peerConnections = new Map<PlayerId, DataConnection>();
  /** Messages sent while PeerJS has opened the broker connection but the
   * peer-to-peer data channel is still negotiating. PeerJS drops those sends
   * when `DataConnection.open` is false, which used to lose the client's
   * initial lobby hello in production. */
  private pendingPeerMessages = new Map<PlayerId, NetworkMessage[]>();
  private rtcConnections = new Map<PlayerId, RtcPeer>();
  private connectedPeers = new Set<PlayerId>();
  private hostId: PlayerId | null = null;
  private messageHandlers = new Set<TransportMessageHandler>();
  private connectedHandlers = new Set<TransportPeerHandler>();
  private disconnectedHandlers = new Set<TransportPeerHandler>();
  private statusHandlers = new Set<TransportStatusHandler>();
  private closed = false;

  constructor(options: PeerTransportOptions = {}) {
    this.localId = options.localId ?? makeId('p-');
    const preference = options.preference ?? 'auto';
    this.options = { preference, signalPath: options.signalPath ?? '/api/signal', allowFallback: options.allowFallback ?? true };
  }

  get transport(): TransportKind | null { return this.mode; }
  get isHost(): boolean { return this.role === 'host'; }
  get peers(): readonly PlayerId[] { return [...this.connectedPeers]; }

  onMessage(cb: TransportMessageHandler): () => void { this.messageHandlers.add(cb); return () => this.messageHandlers.delete(cb); }
  onPeerConnected(cb: TransportPeerHandler): () => void { this.connectedHandlers.add(cb); return () => this.connectedHandlers.delete(cb); }
  onPeerDisconnected(cb: TransportPeerHandler): () => void { this.disconnectedHandlers.add(cb); return () => this.disconnectedHandlers.delete(cb); }
  onStatusChange(cb: TransportStatusHandler): () => void { this.statusHandlers.add(cb); return () => this.statusHandlers.delete(cb); }

  private status(status: ConnectionStatus, detail?: string): void { for (const cb of this.statusHandlers) cb(status, detail); }
  private connected(peerId: PlayerId): void {
    if (peerId === this.localId || this.connectedPeers.has(peerId)) return;
    this.connectedPeers.add(peerId);
    for (const cb of this.connectedHandlers) cb(peerId);
  }
  private disconnected(peerId: PlayerId): void {
    if (!this.connectedPeers.delete(peerId)) return;
    for (const cb of this.disconnectedHandlers) cb(peerId);
  }
  private deliver(peerId: PlayerId, message: NetworkMessage): void {
    if (this.closed) return;
    for (const cb of this.messageHandlers) cb(peerId, message);
  }

  async hostRoom(roomCode: RoomCode): Promise<void> {
    await this.start('host', roomCode);
  }
  async joinRoom(roomCode: RoomCode): Promise<void> {
    await this.start('client', roomCode);
  }

  private chooseTransport(): TransportKind {
    if (this.options.preference === 'peerjs') return 'peerjs';
    if (this.options.preference === 'local-sse') return 'local-sse';
    if (typeof window !== 'undefined') {
      const requested = new URLSearchParams(window.location.search).get('transport')?.toLowerCase();
      if (requested === 'local') return 'local-sse';
      if (requested === 'peerjs') return 'peerjs';
    }
    if (typeof window !== 'undefined' && /^(localhost|127\.0\.0\.1|::1)$/i.test(window.location.hostname)) return 'local-sse';
    return 'peerjs';
  }

  private async start(role: 'host' | 'client', roomCode: RoomCode): Promise<void> {
    this.close();
    this.closed = false;
    this.role = role;
    this.roomCode = roomCode.toUpperCase() as RoomCode;
    this.status('connecting');
    const preferred = this.chooseTransport();
    if (preferred === 'local-sse') {
      try {
        await this.startLocalSse(role, this.roomCode);
        return;
      } catch (error) {
        this.status('reconnecting', `Local signaling unavailable: ${asError(error)}`);
        if (!this.options.allowFallback) { this.status('error', asError(error)); throw error; }
        this.startBroadcast(role, this.roomCode);
        return;
      }
    }
    try {
      await this.startPeerJs(role, this.roomCode);
    } catch (error) {
      this.status('reconnecting', `PeerJS unavailable: ${asError(error)}`);
      // BroadcastChannel is scoped to one origin and cannot connect two
      // devices. Never report it as a production fallback on Vercel. The
      // in-process SSE broker remains useful only for local Vite playtests.
      const localOrigin = typeof window !== 'undefined' && /^(localhost|127\.0\.0\.1|::1)$/i.test(window.location.hostname);
      if (!this.options.allowFallback || typeof window === 'undefined' || !localOrigin) { this.status('error', asError(error)); throw error; }
      try {
        await this.startLocalSse(role, this.roomCode);
      } catch {
        this.startBroadcast(role, this.roomCode);
      }
    }
  }

  sendTo(peerId: PlayerId, message: NetworkMessage): void {
    if (this.mode === 'peerjs') {
      const connection = this.peerConnections.get(peerId);
      if (connection?.open) connection.send(message);
      else this.queuePeerMessage(peerId, message);
    }
    else if (this.mode === 'local-sse') {
      const channel = this.rtcConnections.get(peerId)?.channel;
      if (channel?.readyState === 'open') channel.send(JSON.stringify(message));
      else this.postSignal({ room: this.roomCode!, from: this.localId, to: peerId, kind: 'hello', payload: { message } });
    }
    else if (this.mode === 'broadcast') this.broadcastChannel?.postMessage({ kind: 'message', from: this.localId, to: peerId, message });
  }
  broadcast(message: NetworkMessage, excludePeerId?: PlayerId): void {
    const mode = this.mode;
    if (mode === 'peerjs') {
      for (const [peerId, conn] of this.peerConnections) {
        if (peerId === excludePeerId) continue;
        if (conn.open) conn.send(message);
        else this.queuePeerMessage(peerId, message);
      }
    } else if (mode === 'local-sse') {
      let deliveredOverRtc = false;
      for (const [peerId, state] of this.rtcConnections) {
        if (peerId !== excludePeerId && state.channel?.readyState === 'open') { state.channel.send(JSON.stringify(message)); deliveredOverRtc = true; }
      }
      if (!deliveredOverRtc) this.postSignal({ room: this.roomCode!, from: this.localId, kind: 'hello', payload: { message, excludePeerId } });
    } else if (mode === 'broadcast') {
      this.broadcastChannel?.postMessage({ kind: 'message', from: this.localId, message, excludePeerId });
    }
  }
  sendToHost(message: NetworkMessage): void {
    if (this.role === 'host') return;
    if (this.mode === 'peerjs') {
      const host = [...this.peerConnections.values()][0];
      if (host?.open) host.send(message);
      else if (host) this.queuePeerMessage(host.peer, message);
    } else if (this.mode === 'local-sse') {
      const host = this.hostId ? this.rtcConnections.get(this.hostId)?.channel : undefined;
      if (host?.readyState === 'open') host.send(JSON.stringify(message));
      else this.postSignal({ room: this.roomCode!, from: this.localId, to: this.hostPeerId(), kind: 'hello', payload: { message } });
    }
    else this.broadcastChannel?.postMessage({ kind: 'message', from: this.localId, to: 'host', message });
  }

  private hostPeerId(): string | undefined { return this.role === 'host' ? this.localId : this.hostId ?? undefined; }

  private async startPeerJs(role: 'host' | 'client', roomCode: RoomCode): Promise<void> {
    if (typeof Peer === 'undefined') throw new Error('PeerJS is unavailable in this browser');
    this.mode = 'peerjs';
    // Keep the broker explicit. PeerJS otherwise derives this from the
    // package defaults, which has changed across releases and can leave an
    // HTTPS deployment attempting an insecure websocket or the wrong path.
    const config = {
      host: '0.peerjs.com',
      port: 443,
      path: '/',
      secure: true,
      config: { iceServers: ICE_SERVERS },
    };
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timeout: ReturnType<typeof setTimeout>;
      // Reuse the app identity for clients so the host can address a connection
      // with the same id used in LobbyPlayer and NetworkMessage.
      const peer = role === 'host' ? new Peer(`${PEER_ID_PREFIX}${roomCode}`, config) : new Peer(this.localId, config);
      this.peer = peer;
      const fail = (error: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          peer.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
        this.status('error', asError(error));
      };
      timeout = setTimeout(() => fail(new Error('PeerJS broker timed out after 12 seconds')), 12_000);
      peer.on('open', () => {
        if (role === 'host') this.status('host'); else this.status('connected');
        if (!settled) { settled = true; clearTimeout(timeout); resolve(); }
        if (role === 'client') this.connectPeerJsHost(roomCode);
      });
      peer.on('error', (error) => {
        const type = (error as { type?: string }).type ?? '';
        if (type === 'unavailable-id' || type === 'peer-unavailable') fail(new Error(`PeerJS ${type}; room may already be in use`));
        else if (!settled) fail(error);
      });
      peer.on('disconnected', () => this.status('reconnecting', 'PeerJS broker disconnected'));
      peer.on('close', () => { if (!this.closed) this.status('offline'); });
      if (role === 'host') peer.on('connection', (conn) => this.attachPeerJsConnection(conn));
    });
  }

  private connectPeerJsHost(roomCode: RoomCode): void {
    const conn = this.peer?.connect(`${PEER_ID_PREFIX}${roomCode}`, { reliable: true, serialization: 'json' });
    if (conn) this.attachPeerJsConnection(conn);
  }
  private attachPeerJsConnection(conn: DataConnection): void {
    const peerId = conn.peer;
    const previous = this.peerConnections.get(peerId);
    if (previous && previous !== conn) previous.close();
    this.peerConnections.set(peerId, conn);
    conn.on('open', () => {
      this.connected(peerId);
      this.status(this.role === 'host' ? 'host' : 'connected');
      const queued = this.pendingPeerMessages.get(peerId);
      this.pendingPeerMessages.delete(peerId);
      for (const message of queued ?? []) if (conn.open) conn.send(message);
    });
    conn.on('data', (data) => this.receiveData(peerId, data));
    conn.on('close', () => {
      if (this.peerConnections.get(peerId) === conn) this.peerConnections.delete(peerId);
      this.disconnected(peerId);
    });
    conn.on('error', (error) => this.status('error', `Peer ${peerId}: ${asError(error)}`));
  }

  private queuePeerMessage(peerId: PlayerId, message: NetworkMessage): void {
    const queue = this.pendingPeerMessages.get(peerId) ?? [];
    // Keep the queue bounded during broker outages while preserving the most
    // recent state messages. The lobby hello is always the first item.
    queue.push(message);
    if (queue.length > 32) queue.splice(0, queue.length - 32);
    this.pendingPeerMessages.set(peerId, queue);
  }

  private signalUrl(room: RoomCode, peer?: PlayerId): string {
    const url = new URL(this.options.signalPath, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    url.searchParams.set('room', room);
    if (peer) url.searchParams.set('peer', peer);
    return url.toString();
  }
  private postSignal(envelope: SignalEnvelope): void {
    void fetch(this.options.signalPath, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope) }).catch((error) => this.status('reconnecting', `Signal POST failed: ${asError(error)}`));
  }
  private async startLocalSse(role: 'host' | 'client', roomCode: RoomCode): Promise<void> {
    if (typeof EventSource === 'undefined' || typeof fetch === 'undefined') throw new Error('SSE signaling is unavailable in this browser');
    if (typeof RTCPeerConnection === 'undefined') throw new Error('WebRTC is unavailable in this browser');
    this.mode = 'local-sse';
    // A GET without peer is the middleware's room probe. A non-404 response proves the route exists.
    const probe = await fetch(this.signalUrl(roomCode));
    if (!probe.ok) throw new Error(`Signal endpoint returned ${probe.status}`);
    const source = new EventSource(this.signalUrl(roomCode, this.localId));
    this.eventSource = source;
    source.onerror = () => this.status('reconnecting', 'SSE signaling connection lost');
    source.addEventListener('peers', (event) => {
      let peers: string[] = [];
      try { peers = JSON.parse((event as MessageEvent).data) as string[]; } catch { return; }
      if (role === 'client') for (const peer of peers) this.sendSignalHello(peer);
      this.status(role === 'host' ? 'host' : 'connected');
    });
    source.addEventListener('join', () => { /* the following hello carries the offer negotiation */ });
    source.addEventListener('leave', (event) => {
      try { this.disconnected((JSON.parse((event as MessageEvent).data) as { peer: string }).peer); } catch { /* malformed event */ }
    });
    source.addEventListener('signal', (event) => {
      try {
        void this.handleSignal(JSON.parse((event as MessageEvent).data) as SignalEnvelope)
          .catch((error) => this.status('reconnecting', `Signal negotiation failed: ${asError(error)}`));
      } catch (error) { this.status('reconnecting', `Malformed signal: ${asError(error)}`); }
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  private sendSignalHello(to: PlayerId): void {
    this.postSignal({ room: this.roomCode!, from: this.localId, to, kind: 'hello' });
  }

  private async handleSignal(env: SignalEnvelope): Promise<void> {
    if (env.room !== this.roomCode || env.from === this.localId) return;
    if (env.kind === 'hello') {
      const embedded = (env.payload as { message?: NetworkMessage } | undefined)?.message;
      if (embedded) {
        if (this.role === 'host' && embedded.type === 'hello') await this.createHostRtcOffer(env.from);
        this.deliver(env.from, embedded);
        return;
      }
      if (this.role === 'host') await this.createHostRtcOffer(env.from);
      return;
    }
    if (env.kind === 'offer' && this.role === 'client') await this.acceptRtcOffer(env.from, env.payload as RTCSessionDescriptionInit);
    else if (env.kind === 'answer' && this.role === 'host') await this.acceptRtcAnswer(env.from, env.payload as RTCSessionDescriptionInit);
    else if (env.kind === 'ice') await this.acceptRtcIce(env.from, env.payload as RTCIceCandidateInit);
    else if (env.kind === 'bye') this.disconnected(env.from);
  }

  private rtcConfig(): RTCConfiguration { return { iceServers: ICE_SERVERS }; }
  private ensureRtc(peerId: PlayerId): RtcPeer {
    let state = this.rtcConnections.get(peerId);
    if (state) return state;
    const pc = new RTCPeerConnection(this.rtcConfig());
    state = { pc, pendingIce: [], connected: false };
    this.rtcConnections.set(peerId, state);
    pc.onicecandidate = (event) => { if (event.candidate) this.postSignal({ room: this.roomCode!, from: this.localId, to: peerId, kind: 'ice', payload: event.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.disconnected(peerId);
        if (pc.connectionState === 'failed' && this.mode === 'local-sse' && this.options.allowFallback) this.switchToBroadcastFallback();
      }
    };
    pc.ondatachannel = (event) => this.attachRtcChannel(peerId, state!, event.channel);
    return state;
  }
  private attachRtcChannel(peerId: PlayerId, state: RtcPeer, channel: RTCDataChannel): void {
    state.channel = channel;
    channel.onopen = () => { state.connected = true; this.connected(peerId); this.status(this.role === 'host' ? 'host' : 'connected'); };
    channel.onmessage = (event) => this.receiveData(peerId, event.data);
    channel.onclose = () => { state.connected = false; this.disconnected(peerId); };
    channel.onerror = () => this.status('reconnecting', `Data channel to ${peerId} failed`);
  }
  private async createHostRtcOffer(peerId: PlayerId): Promise<void> {
    const state = this.ensureRtc(peerId);
    if (state.connected || state.pc.signalingState === 'have-local-offer') return;
    if (!state.channel) this.attachRtcChannel(peerId, state, state.pc.createDataChannel('linz-royale', { ordered: true }));
    const offer = await state.pc.createOffer();
    await state.pc.setLocalDescription(offer);
    this.postSignal({ room: this.roomCode!, from: this.localId, to: peerId, kind: 'offer', payload: state.pc.localDescription });
  }
  private async acceptRtcOffer(peerId: PlayerId, offer: RTCSessionDescriptionInit): Promise<void> {
    const state = this.ensureRtc(peerId);
    await state.pc.setRemoteDescription(offer);
    const answer = await state.pc.createAnswer();
    await state.pc.setLocalDescription(answer);
    this.postSignal({ room: this.roomCode!, from: this.localId, to: peerId, kind: 'answer', payload: state.pc.localDescription });
    await this.flushIce(peerId, state);
  }
  private async acceptRtcAnswer(peerId: PlayerId, answer: RTCSessionDescriptionInit): Promise<void> {
    const state = this.ensureRtc(peerId);
    await state.pc.setRemoteDescription(answer);
    await this.flushIce(peerId, state);
  }
  private async acceptRtcIce(peerId: PlayerId, candidate: RTCIceCandidateInit): Promise<void> {
    const state = this.ensureRtc(peerId);
    if (!state.pc.remoteDescription) { state.pendingIce.push(candidate); return; }
    try { await state.pc.addIceCandidate(candidate); } catch (error) { this.status('reconnecting', `ICE candidate rejected: ${asError(error)}`); }
  }
  private async flushIce(peerId: PlayerId, state: RtcPeer): Promise<void> {
    const pending = state.pendingIce.splice(0);
    for (const candidate of pending) await state.pc.addIceCandidate(candidate).catch(() => undefined);
  }

  private startBroadcast(role: 'host' | 'client', roomCode: RoomCode): void {
    if (typeof BroadcastChannel === 'undefined') throw new Error('BroadcastChannel is unavailable');
    this.mode = 'broadcast';
    this.broadcastChannel = new BroadcastChannel(`linz-royale-room-${roomCode}`);
    this.broadcastChannel.onmessage = (event) => {
      const packet = event.data as { kind?: string; from?: string; to?: string; message?: NetworkMessage; role?: string; excludePeerId?: string };
      if (!packet || packet.from === this.localId || (packet.to && packet.to !== this.localId && !(packet.to === 'host' && role === 'host'))) return;
      if (packet.excludePeerId === this.localId) return;
      if (packet.kind === 'hello' && role === 'host') { this.connected(packet.from!); this.broadcastChannel?.postMessage({ kind: 'ready', from: this.localId, to: packet.from }); }
      else if (packet.kind === 'ready' && role === 'client') { this.hostId = packet.from!; this.connected(packet.from!); }
      else if (packet.kind === 'message' && packet.message) this.deliver(packet.from!, packet.message);
      else if (packet.kind === 'bye') this.disconnected(packet.from!);
    };
    if (role === 'client') this.broadcastChannel.postMessage({ kind: 'hello', from: this.localId, role });
    this.status(role === 'host' ? 'host' : 'connected');
  }
  private receiveData(peerId: PlayerId, data: unknown): void {
    if (this.role === 'client') this.hostId = peerId;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { return; }
    }
    if (!data || typeof data !== 'object' || !('type' in data)) return;
    this.deliver(peerId, data as NetworkMessage);
  }

  close(): void {
    this.closed = true;
    if (this.roomCode && this.mode === 'local-sse') this.postSignal({ room: this.roomCode, from: this.localId, kind: 'bye' });
    if (this.mode === 'broadcast') this.broadcastChannel?.postMessage({ kind: 'bye', from: this.localId });
    this.eventSource?.close(); this.eventSource = null;
    this.broadcastChannel?.close(); this.broadcastChannel = null;
    for (const conn of this.peerConnections.values()) conn.close();
    this.peerConnections.clear();
    this.pendingPeerMessages.clear();
    for (const state of this.rtcConnections.values()) { state.channel?.close(); state.pc.close(); }
    this.rtcConnections.clear();
    this.peer?.destroy(); this.peer = null;
    for (const id of this.connectedPeers) this.disconnected(id);
    this.mode = null; this.role = null; this.roomCode = null;
    this.hostId = null;
  }

  private switchToBroadcastFallback(): void {
    if (!this.roomCode || !this.role || this.mode === 'broadcast') return;
    this.eventSource?.close();
    this.eventSource = null;
    for (const state of this.rtcConnections.values()) { state.channel?.close(); state.pc.close(); }
    this.rtcConnections.clear();
    this.startBroadcast(this.role, this.roomCode);
  }
}
