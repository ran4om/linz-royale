#!/usr/bin/env node
/**
 * JKU Battle Royale NPC relay:  browser game  <->  this server  <->  OpenAI Realtime API
 *
 *   npm run relay:mock          # no API key needed, uses the local fallback brain
 *   npm run relay               # live: needs OPENAI_API_KEY in .env
 *   node examples/realtime-relay-server.mjs --port 9000 --mock
 *
 * Then open the game with  ?npcUrl=ws://localhost:8787/npc
 *
 * Why a relay: the OpenAI key must never reach the browser. The game speaks the small
 * `jku-npc/1` JSON protocol (see src/contracts.ts); this server opens one Realtime session
 * per (client, NPC), runs tool calls through `handleRealtimeToolCall` (which enforces the
 * 5-minute Teacher cooldown and supply limits) and streams actions and audio back.
 */

import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  CORE_NPC_IDS,
  LocalFallbackProvider,
  NPC_PROTOCOL_VERSION,
  SupplyRateLimiter,
  TeacherCooldownGate,
  buildFunctionCallOutputEvents,
  buildInstructionsUpdate,
  buildRealtimeSessionConfig,
  buildUserTextEvents,
  createDemoSnapshot,
  getPersona,
  handleRealtimeToolCall,
  realtimeUrl,
  DEFAULT_REALTIME_MODEL,
} from '../dist/index.js';

// ───────────────────────────────────────────── config

for (const f of [new URL('../.env', import.meta.url), '.env']) {
  try {
    process.loadEnvFile(f);
    break;
  } catch {
    /* no .env here */
  }
}

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const PORT = Number(opt('port', process.env.PORT ?? 8787));
const API_KEY = process.env.OPENAI_API_KEY ?? '';
const MODEL = opt('model', process.env.OPENAI_REALTIME_MODEL ?? DEFAULT_REALTIME_MODEL);
// Override only for proxies or tests; defaults to wss://api.openai.com/v1/realtime.
const REALTIME_BASE = process.env.OPENAI_REALTIME_URL || undefined;
const MOCK = flag('mock') || !API_KEY;
const OUTPUT = opt('output', 'audio') === 'text' ? 'text' : 'audio';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const LIMITS = {
  maxPayloadBytes: 512 * 1024,
  maxSessionsPerClient: 2,
  minMessageGapMs: 800,
  sessionIdleMs: 90_000,
  instructionsRefreshMs: 10_000,
};

if (!flag('mock') && !API_KEY) {
  console.warn('[relay] OPENAI_API_KEY is not set, starting in --mock mode.');
}

// Shared across all clients so reconnecting doesn't reset a player's cooldown.
const now = () => Date.now() / 1000;
const teacherGate = new TeacherCooldownGate({ now });
const supplyLimiter = new SupplyRateLimiter({ now });

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ───────────────────────────────────────────── one Realtime session (one NPC for one client)

class RealtimeNpcSession {
  constructor(client, npcId, playerId) {
    this.client = client;
    this.npcId = npcId;
    this.playerId = playerId;
    this.queue = [];
    this.followUpPending = false;
    this.lastActivity = Date.now();
    this.lastInstructionsAt = Date.now();
    this.closed = false;

    this.ws = new WebSocket(realtimeUrl(MODEL, REALTIME_BASE), {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    this.ws.on('open', () => {
      this.rawSend(buildRealtimeSessionConfig(npcId, client.snapshot, { outputModality: OUTPUT, turnDetection: null }));
      for (const ev of this.queue.splice(0)) this.rawSend(ev);
      log(`[realtime] ${client.id} <-> ${npcId} session open`);
    });
    this.ws.on('message', (data) => this.onEvent(data));
    this.ws.on('close', (code) => {
      this.closed = true;
      client.sessions.delete(npcId);
      log(`[realtime] ${client.id} <-> ${npcId} closed (${code})`);
    });
    this.ws.on('error', (err) => {
      client.send({ kind: 'error', code: 'realtime_error', message: String(err.message ?? err), npcId });
    });
  }

  rawSend(ev) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(ev));
    else if (this.ws.readyState === WebSocket.CONNECTING) this.queue.push(ev);
  }

  send(...events) {
    this.lastActivity = Date.now();
    for (const ev of events) this.rawSend(ev);
  }

  refreshInstructionsIfStale() {
    if (Date.now() - this.lastInstructionsAt < LIMITS.instructionsRefreshMs) return;
    this.lastInstructionsAt = Date.now();
    this.send(buildInstructionsUpdate(this.npcId, this.client.snapshot));
  }

  onEvent(data) {
    let ev;
    try {
      ev = JSON.parse(String(data));
    } catch {
      return;
    }
    const npcId = this.npcId;
    switch (ev.type) {
      case 'response.output_audio.delta':
        this.client.send({ kind: 'audio_chunk', chunk: { npcId, pcm16Base64: ev.delta, responseId: ev.response_id } });
        break;
      case 'response.output_audio.done':
        this.client.send({ kind: 'audio_chunk', chunk: { npcId, pcm16Base64: '', responseId: ev.response_id, final: true } });
        break;
      case 'response.output_audio_transcript.done':
        if (ev.transcript) this.client.send({ kind: 'action', action: { type: 'speak', npcId, text: ev.transcript } });
        break;
      case 'response.output_text.done':
        if (ev.text) this.client.send({ kind: 'action', action: { type: 'speak', npcId, text: ev.text } });
        break;
      case 'response.function_call_arguments.done': {
        const result = handleRealtimeToolCall(
          { name: ev.name, arguments: ev.arguments ?? '{}', call_id: ev.call_id },
          {
            npcId,
            playerId: this.playerId,
            snapshot: this.client.snapshot,
            teacherGate,
            supplyLimiter,
          },
        );
        for (const action of result.actions) this.client.send({ kind: 'action', action });
        log(`[tool] ${npcId}.${ev.name} -> ${result.ok ? 'ok' : `refused (${result.output.error})`}`);
        // Return the output now; ask for the follow-up reply once this response is done.
        const [outputItem] = buildFunctionCallOutputEvents(ev.call_id, result.output);
        this.send(outputItem);
        this.followUpPending = true;
        break;
      }
      case 'response.done':
        if (this.followUpPending) {
          this.followUpPending = false;
          this.send({ type: 'response.create' });
        }
        break;
      case 'error':
        this.client.send({
          kind: 'error',
          code: ev.error?.code ?? 'realtime_error',
          message: ev.error?.message ?? 'Realtime API error',
          npcId,
        });
        break;
      default:
        break;
    }
  }

  close() {
    if (!this.closed) this.ws.close(1000);
  }
}

// ───────────────────────────────────────────── one game client

let clientSeq = 0;

class GameClient {
  constructor(ws, ip) {
    this.ws = ws;
    this.id = `c${++clientSeq}`;
    this.ip = ip;
    this.snapshot = createDemoSnapshot();
    this.sessions = new Map();
    this.lastMessageAt = 0;
    this.mock = MOCK
      ? new LocalFallbackProvider({ latencyMs: 150, now, teacherGate, supplyLimiter })
      : null;
    this.mock?.onAction((action) => this.send({ kind: 'action', action }));
    this.idleTimer = setInterval(() => this.reapIdleSessions(), 15_000);
  }

  send(msg) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ v: NPC_PROTOCOL_VERSION, ...msg }));
  }

  session(npcId, playerId) {
    let s = this.sessions.get(npcId);
    if (s && !s.closed) return s;
    if (this.sessions.size >= LIMITS.maxSessionsPerClient) {
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastActivity - b.lastActivity)[0];
      oldest?.close();
      if (oldest) this.sessions.delete(oldest.npcId);
    }
    s = new RealtimeNpcSession(this, npcId, playerId);
    this.sessions.set(npcId, s);
    return s;
  }

  reapIdleSessions() {
    for (const s of this.sessions.values()) {
      if (Date.now() - s.lastActivity > LIMITS.sessionIdleMs) s.close();
    }
  }

  tooFast() {
    const t = Date.now();
    if (t - this.lastMessageAt < LIMITS.minMessageGapMs) return true;
    this.lastMessageAt = t;
    return false;
  }

  async handle(msg) {
    if (!msg || msg.v !== NPC_PROTOCOL_VERSION || typeof msg.kind !== 'string') {
      this.send({ kind: 'error', code: 'bad_message', message: 'expected { v: 1, kind, ... }' });
      return;
    }
    const npcOk = typeof msg.npcId !== 'string' || getPersona(msg.npcId);
    if (!npcOk) {
      this.send({ kind: 'error', code: 'unknown_npc', message: `unknown npc ${msg.npcId}`, npcId: msg.npcId });
      return;
    }
    if (msg.snapshot && typeof msg.snapshot === 'object') this.snapshot = msg.snapshot;

    switch (msg.kind) {
      case 'hello':
        log(`[client] ${this.id} hello from ${msg.clientId ?? '?'} (${msg.gameVersion ?? 'unknown build'})`);
        this.send({ kind: 'welcome', server: 'jku-br-npc-relay', mode: MOCK ? 'mock' : 'realtime', npcs: [...CORE_NPC_IDS] });
        return;
      case 'ping':
        this.send({ kind: 'pong', t: msg.t ?? Date.now() });
        return;
      case 'world_snapshot':
        return;
      case 'start_conversation':
        if (this.mock) return this.mock.startConversation(msg.npcId, msg.playerId, this.snapshot);
        this.session(msg.npcId, msg.playerId).send(
          ...buildUserTextEvents('[The player walks up to you. Greet them in one short line, in character.]'),
        );
        return;
      case 'player_message': {
        if (this.tooFast()) {
          this.send({ kind: 'error', code: 'rate_limited', message: 'slow down', npcId: msg.npcId });
          return;
        }
        const text = String(msg.text ?? '').slice(0, 500);
        if (!text.trim()) return;
        if (this.mock) return this.mock.sendPlayerMessage(msg.npcId, text, this.snapshot);
        const s = this.session(msg.npcId, msg.playerId);
        s.refreshInstructionsIfStale();
        s.send(...buildUserTextEvents(text));
        return;
      }
      case 'player_audio_chunk':
        if (this.mock) return;
        if (typeof msg.pcm16Base64 === 'string' && msg.pcm16Base64.length < LIMITS.maxPayloadBytes) {
          this.session(msg.npcId, msg.playerId).send({ type: 'input_audio_buffer.append', audio: msg.pcm16Base64 });
        }
        return;
      case 'player_audio_commit':
        if (this.mock) {
          this.send({ kind: 'error', code: 'voice_unavailable', message: 'mock mode has no speech input; type instead', npcId: msg.npcId });
          return;
        }
        this.session(msg.npcId, msg.playerId).send({ type: 'input_audio_buffer.commit' }, { type: 'response.create' });
        return;
      case 'end_conversation':
        if (this.mock) return this.mock.endConversation(msg.npcId, msg.playerId);
        this.sessions.get(msg.npcId)?.close();
        return;
      default:
        this.send({ kind: 'error', code: 'unknown_kind', message: `unknown kind ${msg.kind}` });
    }
  }

  close() {
    clearInterval(this.idleTimer);
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}

// ───────────────────────────────────────────── servers

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ ok: true, mode: MOCK ? 'mock' : 'realtime', model: MOCK ? null : MODEL, npcs: CORE_NPC_IDS }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('JKU Battle Royale NPC relay. Connect a WebSocket to /npc. Health: /health\n');
});

const wss = new WebSocketServer({
  server,
  maxPayload: LIMITS.maxPayloadBytes,
  verifyClient: ({ origin, req }) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path !== '/npc' && path !== '/') return false;
    if (ALLOWED_ORIGINS.length === 0 || !origin) return true;
    return ALLOWED_ORIGINS.includes(origin);
  },
});

wss.on('connection', (ws, req) => {
  const client = new GameClient(ws, req.socket.remoteAddress);
  log(`[client] ${client.id} connected (${client.ip}), mode=${MOCK ? 'mock' : 'realtime'}`);
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      client.send({ kind: 'error', code: 'bad_json', message: 'invalid JSON' });
      return;
    }
    Promise.resolve(client.handle(msg)).catch((err) =>
      client.send({ kind: 'error', code: 'server_error', message: String(err?.message ?? err) }),
    );
  });
  ws.on('close', () => {
    client.close();
    log(`[client] ${client.id} disconnected`);
  });
});

server.listen(PORT, () => {
  log(`[relay] listening on ws://localhost:${PORT}/npc  (mode: ${MOCK ? 'MOCK, no API key used' : `REALTIME ${MODEL}`})`);
  log(`[relay] game URL: http://localhost:5173/?npcUrl=ws://localhost:${PORT}/npc`);
  if (ALLOWED_ORIGINS.length) log(`[relay] allowed origins: ${ALLOWED_ORIGINS.join(', ')}`);
});

const shutdown = () => {
  log('[relay] shutting down');
  for (const ws of wss.clients) ws.close(1001, 'server shutdown');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
