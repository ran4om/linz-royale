/**
 * NpcBridge — the game-side owner of the four campus NPCs.
 *
 *   const npcs = new NpcBridge({ scene, localPlayerId, navSpawns: nav.npcSpawns, callbacks });
 *   await npcs.connect();                    // ?npcUrl=wss://… → Alex's Realtime relay, else local
 *   window.JKU_NPC_BRIDGE.connect('wss://…') // switch at runtime from the console
 *   npcs.update(dt, playerPos, worldSnapshot) // every frame
 *
 * Talks through `packages/npc-kit` (contracts, RemoteNpcBridgeClient, LocalFallbackProvider,
 * TeacherCooldownGate). The kit decides what NPCs say; this file decides what the GAME lets
 * them do: the game keeps its own strict 300 s teacher gate and its own supply limiter, so a
 * generous remote server can never hand out more than the rules allow.
 *
 * NPCs only ever discuss the IN-GAME Linz weather produced by `LinzWeatherCycle`.
 */

import * as THREE from 'three';
import {
  LocalFallbackProvider,
  PATCH_TIPS,
  PERSONAS,
  RemoteNpcBridgeClient,
  SupplyRateLimiter,
  TeacherCooldownGate,
  IN_GAME_WEATHER_PRESETS,
  cooldownExcuse,
  createDemoSnapshot,
  formatMmSs,
  normaliseNpcUrl,
  npcActionToDialogueEvent,
  resolveNpcUrl,
  snapshotFromGameWorld,
  weatherLabel,
  weatherSentence,
  type BridgeStatus,
  type CampusFlavorEffect,
  type CoreNpcId,
  type GameWorldLike,
  type InGameWeather,
  type NearbyEvent,
  type NearbyEventType,
  type NpcAction,
  type NpcEmote,
  type NpcEmotion,
  type NpcId,
  type NpcPersona,
  type SupplyItem,
  type TeacherGateStatus,
  type WorldContextSnapshot,
  handleRealtimeToolCall,
  toolsForNpc,
} from '../../packages/npc-kit/src/index';
import { createNpcAvatarModel } from '../assets/WorldProps';
import { CPU_BUDGET } from '../shared/constants';
import type { ContextPrompt, GameWorldSnapshot, KillCause, NavNpcSpawn, NpcDialogueEvent, ToastMessage, Vec3 } from '../shared/types';
import type { PatchTip } from '../scripting/PatchEngine';

// ───────────────────────────────────────────────────────────── types

export type NpcBridgeMode = 'remote-realtime' | 'remote-mock' | 'local-fallback';
export type WeatherCondition = InGameWeather['condition'];

export interface NpcConnectionBadge {
  /** True only when replies come from Alex's Realtime API relay. */
  live: boolean;
  label: 'REALTIME API LIVE' | 'NPC SERVER (MOCK)' | 'CONNECTING…' | 'LOCAL CAMPUS AI';
  mode: NpcBridgeMode;
  status: BridgeStatus;
  url: string | null;
  voiceInput: boolean;
}

export interface NpcInfo {
  id: NpcId;
  name: string;
  shortName: string;
  role: NpcPersona['role'];
  roleLabel: string;
  tagline: string;
  /** CSS colour for badges. */
  accent: string;
  /** Two-letter monogram for the avatar badge. */
  monogram: string;
  landmark: string;
  position: Vec3;
}

export interface NearbyNpcInfo {
  npc: NpcInfo;
  distance: number;
}

export interface TipCooldownInfo {
  allowed: boolean;
  remainingSec: number;
  /** "4:59" */
  label: string;
  unlocked: number;
  total: number;
}

export interface NpcSpeakEvent {
  npcId: NpcId;
  npcName: string;
  text: string;
  emotion?: NpcEmotion;
  source: 'remote' | 'local' | 'game';
}

export interface NpcBridgeEventMap {
  speak: NpcSpeakEvent;
  player_line: { npcId: NpcId; text: string; viaVoice?: boolean };
  emote: { npcId: NpcId; emote: NpcEmote };
  status: NpcConnectionBadge;
  weather: InGameWeather;
  conversation: { npcId: NpcId | null; reason?: 'opened' | 'closed' | 'walked_away' | 'died' };
  tip: { tip: PatchTip; npcId: NpcId };
  tip_refused: { npcId: NpcId; remainingSec: number; text: string };
  supply: { npcId: NpcId; item: SupplyItem; granted: boolean; reason: string };
  ping: { x: number; z: number; label: string; durationSec: number; landmark: string };
  flavor: { effect: CampusFlavorEffect; landmark: string; message?: string };
  thinking: { npcId: NpcId; thinking: boolean };
  voice_transcript: { npcId: NpcId; text: string; done: boolean };
}
export type NpcBridgeEvent = keyof NpcBridgeEventMap;

export interface NpcBridgeCallbacks {
  onSpeak?(e: NpcSpeakEvent): void;
  onEmote?(npcId: NpcId, emote: NpcEmote): void;
  onPingMap?(ping: NpcBridgeEventMap['ping']): void;
  /** Return false when the item could not be given (full inventory); the limiter is then not consumed. */
  onGrantSupply?(item: SupplyItem, reason: string, npcId: NpcId): boolean | void;
  /** A tip that already passed the game's 300 s gate. Feed it to `PatchDeckUI.addTip`. */
  onUnlockPatchTip?(tip: PatchTip, meta: { npcId: NpcId; ability?: string; shorthand?: string }): void;
  onCampusFlavor?(effect: CampusFlavorEffect, landmark: string, message?: string): void;
  onWeatherChange?(weather: InGameWeather, previous: InGameWeather | null): void;
  onStatusChange?(badge: NpcConnectionBadge): void;
  /** Same shape as the shared `npc_dialogue` net message, for host broadcast / HUD log. */
  onDialogueEvent?(e: NpcDialogueEvent): void;
  onToast?(toast: ToastMessage): void;
  /** Resolve a campus landmark id/name to world xz (e.g. from NavData). */
  resolveLandmark?(landmark: string): [number, number] | null;
}

export interface NpcBridgeOptions {
  scene?: THREE.Object3D;
  localPlayerId: string;
  /** `NavData.npcSpawns`. Matching ids (or role 'teacher' → Prof) override the persona spawn. */
  navSpawns?: readonly NavNpcSpawn[];
  /** Explicit URL; otherwise `?npcUrl=`. */
  url?: string | null;
  callbacks?: NpcBridgeCallbacks;
  /** Seconds clock. Default performance.now()/1000. */
  now?: () => number;
  random?: () => number;
  /** Ground height for placing avatars. */
  groundHeightAt?(x: number, z: number): number;
  /** Avatar scale (base model is ~1.14 m). Default 1.5. */
  avatarScale?: number;
  /** Distance to open a conversation. Default 3.4 m. */
  talkRange?: number;
  /** Distance at which an open conversation auto-closes. Default 5 m. */
  leaveRange?: number;
  /** Ambient bubbles when the player walks by. Default true. */
  ambientBarks?: boolean;
  /** Supply grants: min seconds per NPC per player (default 90) and per-match cap (default 4). */
  supplyCooldownSec?: number;
  supplyMatchCap?: number;
  /** Install `window.JKU_NPC_BRIDGE`. Default true in browsers. */
  exposeGlobal?: boolean;
  gameVersion?: string;
  /** Voice playback volume 0–1. Default 0.9. */
  voiceVolume?: number;
}

// ───────────────────────────────────────────────────────────── constants

const PERSONA_ACCENT: Record<CoreNpcId, string> = {
  prof_compiler: '#4FB7B0',
  mensa_sepp: '#F2A33A',
  sysadmin_heli: '#C8B560',
  pond_dj: '#E58AC8',
};

const ROLE_LABEL: Record<NpcPersona['role'], string> = {
  teacher: 'PatchLang Lecturer · Kepler',
  barista: 'Mensa Barista · Supplies',
  sysadmin: 'Root Admin · Science Park',
  local: 'Pond DJ · Teichwerk',
};

const AVATAR_ROLE: Record<NpcPersona['role'], 'prof_compiler' | 'barista' | 'sysadmin'> = {
  teacher: 'prof_compiler',
  barista: 'barista',
  sysadmin: 'sysadmin',
  local: 'sysadmin',
};

/**
 * Deploy-ready PatchLang for each lecture. The kit's `codeSnippet` is board shorthand; these
 * compile cleanly in `PatchEngine` (verified) so the tip can go straight into the editor.
 */
export const DECK_READY_TIPS: Readonly<Record<string, string>> = {
  tip_on_hit: "// Lecture 1: hooks fire only when the event happens\non('hit', (target) => {\n  reveal(target, 3);\n});",
  tip_if_dist:
    "// Lecture 2: guard the expensive branch\non('targetFound', (target) => {\n  reveal(target, target.distance > 25 ? 6 : 3);\n});",
  tip_pipe: '// Lecture 3: a pipeline runs on every shot\nPIPE gun.fire -> rate(+12%) | spread(-20%)',
  tip_reload_drone: '// Lecture 4: reload is your weakest second, so scout during it\nON reload -> reveal(enemies, 3)\nSET drones = 4',
  tip_panic_blink:
    '// Lecture 5: automate the panic decision\nON damageTaken(hit) -> speed(+25%, 2s) WHEN hp < 40\nON arrive -> reload() WHEN me.inCover',
  tip_cpu_budget:
    '// Lecture 6: brute force always runs (costs more)\n// PIPE radar -> ping(8s)\n// Smart: guard it, about 40% cheaper\nIF enemies > 0 -> ping(8s)',
};

/** The in-game Linz forecast over a match (fraction of match time → condition). */
export const LINZ_WEATHER_SCHEDULE: ReadonlyArray<{ at: number; condition: WeatherCondition }> = [
  { at: 0, condition: 'sunny_linz' },
  { at: 0.24, condition: 'afternoon_wind' },
  { at: 0.5, condition: 'danube_fog' },
  { at: 0.76, condition: 'syntax_storm_amber' },
];

const QUICK_ASKS = {
  tip: 'Can you teach me a PatchLang coding tip?',
  weather: "How's the weather on campus right now?",
  action: "Where's the action right now? Any open hack nodes?",
  supplies: 'I need supplies. Got any espresso or shield cells?',
} as const;
export type QuickAsk = keyof typeof QUICK_ASKS;
export const NPC_QUICK_ASKS: Readonly<Record<QuickAsk, string>> = QUICK_ASKS;

// ───────────────────────────────────────────────────────────── weather

/** Evolves the in-game Linz weather over the match. Pure; no real-world data, ever. */
export class LinzWeatherCycle {
  private schedule: ReadonlyArray<{ at: number; condition: WeatherCondition }>;
  private override: WeatherCondition | null = null;
  private current: InGameWeather;
  private condition: WeatherCondition;

  constructor(schedule: ReadonlyArray<{ at: number; condition: WeatherCondition }> = LINZ_WEATHER_SCHEDULE) {
    this.schedule = [...schedule].sort((a, b) => a.at - b.at);
    this.condition = this.schedule[0]?.condition ?? 'sunny_linz';
    this.current = { ...IN_GAME_WEATHER_PRESETS[this.condition] };
  }

  get(): InGameWeather {
    return this.current;
  }

  /** Force a condition (debug, or a host-synced value). Null returns to the schedule. */
  setOverride(condition: WeatherCondition | null): void {
    this.override = condition;
  }

  conditionAt(fraction: number): WeatherCondition {
    if (this.override) return this.override;
    let c = this.schedule[0]?.condition ?? 'sunny_linz';
    for (const step of this.schedule) if (fraction >= step.at) c = step.condition;
    return c;
  }

  /** Seconds until the next scheduled change, or null. */
  nextChangeInSec(elapsedSec: number, maxMatchSec: number): number | null {
    if (this.override || maxMatchSec <= 0) return null;
    const f = elapsedSec / maxMatchSec;
    const next = this.schedule.find((s) => s.at > f);
    return next ? Math.max(0, next.at * maxMatchSec - elapsedSec) : null;
  }

  /** Returns true when the condition changed. Values drift a little inside a condition. */
  update(elapsedSec: number, maxMatchSec: number): boolean {
    const fraction = maxMatchSec > 0 ? Math.min(1, Math.max(0, elapsedSec / maxMatchSec)) : 0;
    const cond = this.conditionAt(fraction);
    const changed = cond !== this.condition;
    this.condition = cond;
    const base = IN_GAME_WEATHER_PRESETS[cond];
    const wobble = Math.sin(elapsedSec * 0.05) * 0.5 + Math.sin(elapsedSec * 0.013) * 0.5;
    this.current = {
      condition: cond,
      temperatureC: Math.round(base.temperatureC + wobble * 1.5 - fraction * 2),
      windKmh: Math.max(0, Math.round(base.windKmh * (0.85 + 0.3 * (wobble * 0.5 + 0.5)))),
      visibilityM: Math.round(base.visibilityM * (cond === 'danube_fog' ? 1 - 0.25 * (wobble * 0.5 + 0.5) : 1)),
      flavorText: base.flavorText,
    };
    return changed;
  }
}

// ───────────────────────────────────────────────────────────── voice playback

/** Plays 24 kHz mono PCM16 (base64) clips and stream chunks back to back. */
export class NpcVoicePlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private playHead = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();
  volume: number;

  constructor(volume = 0.9) {
    this.volume = volume;
  }

  private ensure(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = typeof window !== 'undefined' ? window.AudioContext : undefined;
    if (!Ctor) return null;
    this.ctx = new Ctor();
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.volume;
    this.gain.connect(this.ctx.destination);
    return this.ctx;
  }

  /** Seconds of queued audio still to play. */
  get pendingSec(): number {
    return this.ctx ? Math.max(0, this.playHead - this.ctx.currentTime) : 0;
  }

  enqueue(pcm16Base64: string): number {
    if (!pcm16Base64) return 0;
    const ctx = this.ensure();
    if (!ctx || !this.gain) return 0;
    if (ctx.state === 'suspended') void ctx.resume();
    let bytes: Uint8Array;
    try {
      const bin = atob(pcm16Base64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch {
      return 0;
    }
    const n = bytes.length >> 1;
    if (n === 0) return 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
    const buf = ctx.createBuffer(1, n, 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    const at = Math.max(ctx.currentTime + 0.03, this.playHead);
    src.start(at);
    this.playHead = at + buf.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
    return buf.duration;
  }

  stop(): void {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.sources.clear();
    this.playHead = 0;
  }

  dispose(): void {
    this.stop();
    void this.ctx?.close();
    this.ctx = null;
    this.gain = null;
  }
}

// ───────────────────────────────────────────────────────────── avatar helpers

interface CanvasSprite {
  sprite: THREE.Sprite;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
}

function makeCanvasSprite(w: number, h: number, worldW: number): CanvasSprite | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, depthTest: true });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(worldW, (worldW * h) / w, 1);
  sprite.renderOrder = 20;
  return { sprite, canvas, ctx, texture };
}

function drawNameplate(cs: CanvasSprite, name: string, role: string, accent: string): void {
  const { ctx, canvas } = cs;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const w = canvas.width;
  ctx.fillStyle = 'rgba(14,16,18,0.78)';
  ctx.beginPath();
  ctx.moveTo(14, 0);
  ctx.lineTo(w, 0);
  ctx.lineTo(w - 14, 92);
  ctx.lineTo(0, 92);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = accent;
  ctx.fillRect(10, 86, w - 20, 6);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#ECE6DA';
  ctx.font = '700 40px "Barlow Condensed", "Arial Narrow", sans-serif';
  ctx.fillText(name.toUpperCase(), w / 2, 44, w - 40);
  ctx.fillStyle = accent;
  ctx.font = '600 22px "JetBrains Mono", monospace';
  ctx.fillText(role.toUpperCase(), w / 2, 74, w - 40);
  cs.texture.needsUpdate = true;
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxW && line) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    } else line = test;
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    lines[maxLines - 1] = `${lines[maxLines - 1]!.replace(/\s*\S*$/, '')}…`;
  }
  return lines;
}

function drawBubble(cs: CanvasSprite, text: string, accent: string): void {
  const { ctx, canvas } = cs;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = '500 30px "Barlow", "Arial", sans-serif';
  const lines = wrapLines(ctx, text, canvas.width - 60, 4);
  const h = 30 + lines.length * 38;
  const top = canvas.height - h - 26;
  ctx.fillStyle = 'rgba(236,230,218,0.94)';
  ctx.beginPath();
  ctx.moveTo(16, top);
  ctx.lineTo(canvas.width - 4, top);
  ctx.lineTo(canvas.width - 20, top + h);
  ctx.lineTo(canvas.width / 2 + 18, top + h);
  ctx.lineTo(canvas.width / 2, canvas.height - 4);
  ctx.lineTo(canvas.width / 2 - 8, top + h);
  ctx.lineTo(0, top + h);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = accent;
  ctx.fillRect(16, top, 8, h);
  ctx.fillStyle = '#0E1012';
  ctx.textAlign = 'left';
  lines.forEach((l, i) => ctx.fillText(l, 38, top + 40 + i * 38));
  cs.texture.needsUpdate = true;
}

interface NpcRuntime {
  info: NpcInfo;
  persona: NpcPersona;
  holder: THREE.Group;
  body: THREE.Group;
  model: THREE.Object3D;
  ring: THREE.Mesh;
  nameplate: CanvasSprite | null;
  bubble: CanvasSprite | null;
  baseYaw: number;
  yaw: number;
  emote: { kind: NpcEmote; t: number; dur: number } | null;
  bubbleUntil: number;
  speakingUntil: number;
  nextBarkAt: number;
  thinking: boolean;
}

const tmpV = new THREE.Vector3();

// ───────────────────────────────────────────────────────────── the bridge

type Listener<K extends NpcBridgeEvent> = (payload: NpcBridgeEventMap[K]) => void;

export class NpcBridge {
  readonly localPlayerId: string;
  readonly weather = new LinzWeatherCycle();
  readonly voice: NpcVoicePlayer;
  /** The game's authoritative 300 s gate (separate from whatever the provider keeps). */
  readonly teacherGate: TeacherCooldownGate;
  readonly supplyLimiter: SupplyRateLimiter;

  private client: RemoteNpcBridgeClient;
  private clientUnsubs: Array<() => void> = [];
  private readonly opts: NpcBridgeOptions;
  private readonly cb: NpcBridgeCallbacks;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly root = new THREE.Group();
  private readonly npcs = new Map<NpcId, NpcRuntime>();
  private readonly listeners = new Map<NpcBridgeEvent, Set<(p: unknown) => void>>();
  private readonly events: NearbyEvent[] = [];
  private world: GameWorldLike | null = null;
  private playerPos = new THREE.Vector3();
  private active: NpcId | null = null;
  private lastSpeaker: NpcId = 'prof_compiler';
  private lastWeather: InGameWeather | null = null;
  private elapsed = 0;
  private snapshotTimer = 0;
  private connected = false;
  private disposed = false;
  private livePc: RTCPeerConnection | null = null;
  private liveMic: MediaStream | null = null;
  private liveChannel: RTCDataChannel | null = null;
  private liveNpc: NpcId | null = null;
  private liveAudio: HTMLAudioElement | null = null;

  constructor(opts: NpcBridgeOptions) {
    this.opts = opts;
    this.cb = opts.callbacks ?? {};
    this.localPlayerId = opts.localPlayerId;
    this.now = opts.now ?? (() => performance.now() / 1000);
    this.random = opts.random ?? Math.random;
    this.voice = new NpcVoicePlayer(opts.voiceVolume ?? 0.9);
    this.teacherGate = new TeacherCooldownGate({ now: this.now, random: this.random });
    this.supplyLimiter = new SupplyRateLimiter({
      now: this.now,
      perNpcCooldownSec: opts.supplyCooldownSec ?? 90,
      perPlayerMatchCap: opts.supplyMatchCap ?? 4,
    });
    this.root.name = 'campus-npcs';
    this.spawnNpcs();
    opts.scene?.add(this.root);
    const url = opts.url !== undefined ? (opts.url ? normaliseNpcUrl(opts.url) : null) : resolveNpcUrl();
    this.client = this.createClient(url);
    this.lastWeather = this.weather.get();
    if (opts.exposeGlobal ?? typeof window !== 'undefined') this.installGlobal();
  }

  // ─────────────────────────────────────────── events

  on<K extends NpcBridgeEvent>(event: K, fn: Listener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn as (p: unknown) => void);
    return () => set!.delete(fn as (p: unknown) => void);
  }

  private emit<K extends NpcBridgeEvent>(event: K, payload: NpcBridgeEventMap[K]): void {
    this.listeners.get(event)?.forEach((fn) => {
      try {
        fn(payload);
      } catch (err) {
        console.warn('[npc-bridge] listener failed', err);
      }
    });
  }

  // ─────────────────────────────────────────── connection

  private createClient(url: string | null): RemoteNpcBridgeClient {
    // A fresh fallback per client, sharing nothing with the game's own gate except the clock.
    const fallback = new LocalFallbackProvider({ now: this.now, random: this.random, latencyMs: 380 });
    const client = new RemoteNpcBridgeClient({ url, fallback, exposeDebug: false, connectTimeoutMs: 4500 });
    this.clientUnsubs.forEach((u) => u());
    this.clientUnsubs = [
      client.onAction((a) => this.handleAction(a)),
      client.onAudioChunk((c) => {
        const dur = this.voice.enqueue(c.pcm16Base64);
        const npc = this.npcs.get(c.npcId);
        if (npc && dur > 0) npc.speakingUntil = Math.max(npc.speakingUntil, this.elapsed + this.voice.pendingSec);
      }),
      client.onStatus(() => this.announceStatus()),
    ];
    return client;
  }

  /** Connect to `url` (or the URL given at construction / `?npcUrl=`). Always resolves; falls back locally. */
  async connect(url?: string | null): Promise<NpcConnectionBadge> {
    if (url !== undefined) {
      const clean = url ? normaliseNpcUrl(url) : null;
      if (url && !clean) this.toast('warning', 'NPC SERVER URL INVALID', `"${url}" is not ws:// or wss://. Staying on local campus AI.`);
      if (clean !== this.client.url) {
        const old = this.client;
        this.client = this.createClient(clean);
        void old.disconnect();
      }
    }
    this.connected = true;
    await this.client.connect({ clientId: this.localPlayerId, gameVersion: this.opts.gameVersion ?? 'linz-royale' });
    this.client.pushWorldSnapshot(this.buildSnapshot());
    const badge = this.announceStatus();
    if (this.client.url && !badge.live && badge.mode === 'local-fallback') {
      this.toast('warning', 'NPC SERVER OFFLINE', 'Campus NPCs switched to the local campus AI. They will reconnect on their own.');
    } else if (badge.mode !== 'local-fallback') {
      this.toast('success', badge.label, 'Campus NPCs are talking through the NPC server.');
    }
    return badge;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    await this.client.disconnect();
    this.announceStatus();
  }

  /** Debug: force local replies even when the server is up. */
  setForceLocal(on: boolean): void {
    this.client.setForceFallback(on);
    this.announceStatus();
  }

  getStatus(): NpcConnectionBadge {
    const mode = this.client.mode;
    const status = this.client.status;
    const label: NpcConnectionBadge['label'] =
      mode === 'remote-realtime'
        ? 'REALTIME API LIVE'
        : mode === 'remote-mock'
          ? 'NPC SERVER (MOCK)'
          : status === 'connecting' && this.client.url
            ? 'CONNECTING…'
            : 'LOCAL CAMPUS AI';
    return {
      live: mode === 'remote-realtime',
      label,
      mode,
      status,
      url: this.client.url,
      voiceInput: this.client.supportsVoiceInput,
    };
  }

  get supportsVoiceInput(): boolean {
    return this.client.supportsVoiceInput;
  }

  private lastBadgeKey = '';
  private announceStatus(): NpcConnectionBadge {
    const badge = this.getStatus();
    const key = `${badge.label}|${badge.status}|${badge.voiceInput}`;
    if (key !== this.lastBadgeKey) {
      this.lastBadgeKey = key;
      this.emit('status', badge);
      this.cb.onStatusChange?.(badge);
    }
    return badge;
  }

  // ─────────────────────────────────────────── NPC setup

  private spawnNpcs(): void {
    const spawns = this.opts.navSpawns ?? [];
    const scale = this.opts.avatarScale ?? 1.5;
    for (const persona of Object.values(PERSONAS)) {
      const nav =
        spawns.find((s) => s.id === persona.id) ??
        (persona.role === 'teacher' ? spawns.find((s) => s.role === 'teacher') : undefined);
      const x = nav?.x ?? persona.spawn.position[0];
      const z = nav?.z ?? persona.spawn.position[2];
      const y = this.opts.groundHeightAt?.(x, z) ?? nav?.y ?? persona.spawn.position[1];
      const accent = PERSONA_ACCENT[persona.id];
      const info: NpcInfo = {
        id: persona.id,
        name: persona.displayName,
        shortName: persona.shortName,
        role: persona.role,
        roleLabel: ROLE_LABEL[persona.role],
        tagline: persona.tagline,
        accent,
        monogram: monogramOf(persona.shortName),
        landmark: nav?.landmark ?? persona.spawn.landmark,
        position: [x, y, z],
      };

      const holder = new THREE.Group();
      holder.name = `npc:${persona.id}`;
      holder.position.set(x, y, z);
      // facingDeg: 0 = north (-Z), 90 = east. three.js yaw 0 faces -Z; yaw = -deg.
      const baseYaw = -THREE.MathUtils.degToRad(persona.spawn.facingDeg);
      holder.userData.npcId = persona.id;

      const body = new THREE.Group();
      body.rotation.y = baseYaw;
      body.scale.setScalar(scale);
      holder.add(body);
      const model = createNpcAvatarModel(AVATAR_ROLE[persona.role]);
      body.add(model);
      if (persona.id === 'pond_dj') addHeadphones(body, accent);
      if (persona.id === 'prof_compiler') addMortarboard(body);

      const ringMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(accent),
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.92, 40), ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.04;
      holder.add(ring);

      const headY = 1.14 * scale;
      const nameplate = makeCanvasSprite(512, 96, 1.9);
      if (nameplate) {
        drawNameplate(nameplate, persona.shortName, persona.role === 'teacher' ? 'tips · 1 per 5:00' : ROLE_LABEL[persona.role].split(' · ')[0]!, accent);
        nameplate.sprite.position.set(0, headY + 0.45, 0);
        holder.add(nameplate.sprite);
      }
      const bubble = makeCanvasSprite(640, 260, 2.6);
      if (bubble) {
        bubble.sprite.position.set(0, headY + 1.3, 0);
        bubble.sprite.visible = false;
        holder.add(bubble.sprite);
      }

      this.root.add(holder);
      this.npcs.set(persona.id, {
        info,
        persona,
        holder,
        body,
        model,
        ring,
        nameplate,
        bubble,
        baseYaw,
        yaw: baseYaw,
        emote: null,
        bubbleUntil: 0,
        speakingUntil: 0,
        nextBarkAt: 6 + this.random() * 10,
        thinking: false,
      });
    }
  }

  getNpcs(): NpcInfo[] {
    return [...this.npcs.values()].map((n) => n.info);
  }

  getNpc(id: NpcId): NpcInfo | null {
    return this.npcs.get(id)?.info ?? null;
  }

  getNpcObject(id: NpcId): THREE.Object3D | null {
    return this.npcs.get(id)?.holder ?? null;
  }

  /** Root group holding all avatars (already added to `scene` if one was given). */
  get object(): THREE.Object3D {
    return this.root;
  }

  findNearbyNpc(pos: Vec3 | THREE.Vector3, range = this.opts.talkRange ?? 3.4): NearbyNpcInfo | null {
    const [px, pz] = Array.isArray(pos) ? [pos[0], pos[2]] : [pos.x, pos.z];
    let best: NearbyNpcInfo | null = null;
    for (const n of this.npcs.values()) {
      const d = Math.hypot(n.info.position[0] - px, n.info.position[2] - pz);
      if (d <= range && (!best || d < best.distance)) best = { npc: n.info, distance: d };
    }
    return best;
  }

  getPrompt(info: NearbyNpcInfo | null): ContextPrompt | null {
    if (!info) return null;
    return { kind: 'talk', key: 'E', verb: 'Talk to', subject: info.npc.shortName };
  }

  // ─────────────────────────────────────────── conversation

  get activeNpcId(): NpcId | null {
    return this.active;
  }

  async startConversation(npcId: NpcId): Promise<void> {
    if (!this.npcs.has(npcId)) return;
    if (this.active && this.active !== npcId) await this.endConversation('closed');
    this.active = npcId;
    this.lastSpeaker = npcId;
    this.emit('conversation', { npcId, reason: 'opened' });
    this.setThinking(npcId, true);
    this.syncProviderGate();
    await this.client.startConversation(npcId, this.localPlayerId, this.buildSnapshot());
  }

  async sendMessage(text: string, npcId: NpcId | null = this.active): Promise<void> {
    const clean = text.trim().slice(0, 500);
    if (!clean || !npcId) return;
    this.lastSpeaker = npcId;
    this.emit('player_line', { npcId, text: clean });
    this.cb.onDialogueEvent?.(this.dialogueEvent(npcId, 'player_speech', clean));
    this.setThinking(npcId, true);
    this.syncProviderGate();
    await this.client.sendPlayerMessage(npcId, clean, this.buildSnapshot());
  }

  ask(kind: QuickAsk, npcId: NpcId | null = this.active): Promise<void> {
    return this.sendMessage(QUICK_ASKS[kind], npcId);
  }

  /** Push-to-talk: 24 kHz mono PCM16 base64. Only reaches the remote Realtime server. */
  sendAudioChunk(pcm16Base64: string, npcId: NpcId | null = this.active): boolean {
    if (!npcId || !this.client.supportsVoiceInput) return false;
    this.client.sendPlayerAudioChunk(npcId, pcm16Base64);
    return true;
  }

  commitAudio(npcId: NpcId | null = this.active): boolean {
    if (!npcId || !this.client.supportsVoiceInput) return false;
    this.client.commitPlayerAudio(npcId);
    this.emit('player_line', { npcId, text: '🎙 (voice message)', viaVoice: true });
    this.setThinking(npcId, true);
    return true;
  }

  isVoiceActive(): boolean { return this.livePc !== null; }

  async startLiveVoice(npcId: NpcId = this.active ?? 'prof_compiler'): Promise<boolean> {
    if (this.livePc) return true;
    if (typeof window === 'undefined' || !navigator.mediaDevices?.getUserMedia) return false;
    try {
      const pc = new RTCPeerConnection();
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      this.livePc = pc; this.liveMic = mic; this.liveNpc = npcId;
      pc.addTrack(mic.getAudioTracks()[0]!, mic);
      this.liveAudio = new Audio();
      pc.ontrack = (e) => { if (this.liveAudio) { this.liveAudio.srcObject = e.streams[0]!; void this.liveAudio.play().catch(() => undefined); } };
      const ch = pc.createDataChannel('oai-events'); this.liveChannel = ch;
      ch.onmessage = (ev) => this.handleLiveEvent(ev.data);
      ch.onopen = () => this.sendLive({ type: 'session.update', session: { type: 'realtime', instructions: `You are ${this.npcs.get(npcId)?.info.name ?? npcId} at JKU Linz. Speak concise English about this game only.`, tools: toolsForNpc(npcId), audio: { input: { turn_detection: { type: 'server_vad', create_response: true, interrupt_response: false } } } } });
      const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
      const answer = await fetch('/api/realtime-session', { method: 'POST', headers: { 'Content-Type': 'application/sdp', 'X-Campus-NPC': npcId }, body: pc.localDescription?.sdp ?? '' });
      if (!answer.ok) throw new Error(`Realtime session failed (${answer.status})`);
      await pc.setRemoteDescription({ type: 'answer', sdp: await answer.text() });
      return true;
    } catch (err) { console.warn('[npc-bridge] live voice failed', err); this.stopLiveVoice(); return false; }
  }

  stopLiveVoice(): void { this.liveMic?.getTracks().forEach((t) => t.stop()); this.livePc?.close(); this.liveAudio?.pause(); if (this.liveAudio) this.liveAudio.srcObject = null; this.livePc = null; this.liveMic = null; this.liveChannel = null; this.liveAudio = null; this.liveNpc = null; }

  private sendLive(value: unknown): void { if (this.liveChannel?.readyState === 'open') this.liveChannel.send(JSON.stringify(value)); }
  private handleLiveEvent(raw: string): void {
    let m: any; try { m = JSON.parse(raw); } catch { return; }
    const npcId = this.liveNpc; if (!npcId) return;
    if (m.type === 'response.output_audio_transcript.delta') this.emit('voice_transcript', { npcId, text: String(m.delta ?? ''), done: false });
    if (m.type === 'response.output_audio_transcript.done') { this.emit('voice_transcript', { npcId, text: String(m.transcript ?? ''), done: true }); this.emit('speak', { npcId, npcName: this.npcs.get(npcId)?.info.shortName ?? npcId, text: String(m.transcript ?? ''), source: 'remote' }); }
    if (m.type === 'response.done') for (const call of (m.response?.output ?? []).filter((o: any) => o.type === 'function_call')) {
      const result = handleRealtimeToolCall({ name: call.name, arguments: call.arguments ?? '', call_id: call.call_id }, { npcId, playerId: this.localPlayerId, snapshot: this.buildSnapshot(), teacherGate: this.teacherGate, supplyLimiter: this.supplyLimiter });
      result.actions.forEach((a) => this.handleAction(a));
      this.sendLive({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result.output) } });
      this.sendLive({ type: 'response.create' });
    }
  }

  async endConversation(reason: 'closed' | 'walked_away' | 'died' = 'closed'): Promise<void> {
    const npcId = this.active;
    if (!npcId) return;
    this.active = null;
    this.setThinking(npcId, false);
    this.emit('conversation', { npcId: null, reason });
    await this.client.endConversation(npcId, this.localPlayerId);
  }

  getTipCooldown(): TipCooldownInfo {
    const s: TeacherGateStatus = this.teacherGate.status(this.localPlayerId);
    return {
      allowed: s.allowed,
      remainingSec: s.remainingSec,
      label: formatMmSs(s.remainingSec),
      unlocked: s.unlockedTipCount,
      total: s.totalTips,
    };
  }

  getWeather(): InGameWeather {
    return this.weather.get();
  }

  getWeatherLabel(): string {
    return weatherLabel(this.weather.get());
  }

  getWeatherSentence(): string {
    return weatherSentence(this.weather.get());
  }

  /** Debug / host sync. Null returns to the match schedule. */
  setWeather(condition: WeatherCondition | null): void {
    this.weather.setOverride(condition);
    this.weatherTick(true);
  }

  // ─────────────────────────────────────────── world context

  /** Feed the per-frame world digest (the shared `GameWorldSnapshot` works as-is). */
  setWorld(world: GameWorldSnapshot | GameWorldLike | null): void {
    this.world = toNpcWorld(world);
  }

  /** Record a nearby event (gunfight, hack, ability) so NPCs can talk about it. */
  reportEvent(type: NearbyEventType, landmark: string, summary: string): void {
    this.events.push({ timeSec: this.matchElapsed(), type, landmark, summary: summary.slice(0, 120) });
    if (this.events.length > 12) this.events.splice(0, this.events.length - 12);
  }

  private matchElapsed(): number {
    return this.world?.elapsed ?? this.elapsed;
  }

  buildSnapshot(): WorldContextSnapshot {
    const weather = this.weather.get();
    const teacherCooldown = this.teacherGate.status(this.localPlayerId);
    const t = this.matchElapsed();
    const recent = this.events.filter((e) => t - e.timeSec < 90);
    if (this.world) {
      return snapshotFromGameWorld(this.world, {
        weather,
        teacherCooldown,
        nearbyEvents: recent,
        cpuBudgetMax: CPU_BUDGET,
      });
    }
    const snap = createDemoSnapshot({ weather, teacherCooldown, nearbyEvents: recent, matchTimeSec: Math.round(t) });
    snap.player = {
      ...snap.player,
      id: this.localPlayerId,
      position: [this.playerPos.x, this.playerPos.y, this.playerPos.z],
    };
    return snap;
  }

  /** The provider's own gate may only get stricter from the game's view, never looser. */
  private syncProviderGate(): void {
    const fb = this.client.fallback;
    if (fb instanceof LocalFallbackProvider) {
      fb.teacherGate.syncFromSnapshot(this.localPlayerId, this.teacherGate.status(this.localPlayerId));
    }
  }

  // ─────────────────────────────────────────── actions

  private handleAction(a: NpcAction): void {
    if (this.disposed) return;
    const remote = this.client.isRemote;
    switch (a.type) {
      case 'speak': {
        const npc = this.npcs.get(a.npcId);
        this.lastSpeaker = a.npcId;
        this.setThinking(a.npcId, false);
        const e: NpcSpeakEvent = {
          npcId: a.npcId,
          npcName: npc?.info.shortName ?? a.npcId,
          text: a.text,
          emotion: a.emotion,
          source: remote ? 'remote' : 'local',
        };
        let dur = 0;
        if (a.audioBase64Pcm16) dur = this.voice.enqueue(a.audioBase64Pcm16);
        if (npc) {
          const readSec = Math.min(9, 2.2 + a.text.length / 16);
          npc.speakingUntil = this.elapsed + Math.max(dur, readSec * 0.6);
          this.showBubble(npc, a.text, readSec);
        }
        this.emit('speak', e);
        this.cb.onSpeak?.(e);
        this.cb.onDialogueEvent?.(this.dialogueEvent(a.npcId, 'npc_speech', a.text));
        return;
      }
      case 'emote':
        this.playEmote(a.npcId, a.emote);
        return;
      case 'ping_map': {
        const ping = { x: a.x, z: a.z, label: a.label, durationSec: a.durationSec, landmark: a.landmark };
        const resolved = this.cb.resolveLandmark?.(a.landmark);
        if (resolved && a.landmark !== 'safe_zone') {
          ping.x = resolved[0];
          ping.z = resolved[1];
        }
        this.emit('ping', ping);
        this.cb.onPingMap?.(ping);
        return;
      }
      case 'grant_supply':
        this.handleSupply(a.targetPlayerId, a.item, a.reason);
        return;
      case 'unlock_patch_tip':
        this.handleTip(a);
        return;
      case 'trigger_campus_flavor': {
        this.emit('flavor', { effect: a.effect, landmark: a.landmark, message: a.message });
        if (this.cb.onCampusFlavor) this.cb.onCampusFlavor(a.effect, a.landmark, a.message);
        else if (a.message) this.toast('info', flavorTitle(a.effect), a.message);
        return;
      }
    }
  }

  private handleSupply(targetPlayerId: string, item: SupplyItem, reason: string): void {
    if (targetPlayerId !== this.localPlayerId) return;
    const npcId = this.lastSpeaker;
    const check = this.supplyLimiter.check(npcId, this.localPlayerId);
    if (!check.ok) {
      this.emit('supply', { npcId, item, granted: false, reason: check.reason });
      this.gameSpeak(npcId, `Ah, the register says no: ${check.reason}. Try again in ${formatMmSs(check.retryInSec)}.`);
      return;
    }
    const given = this.cb.onGrantSupply?.(item, reason, npcId);
    if (given === false) {
      this.emit('supply', { npcId, item, granted: false, reason: 'inventory full' });
      return;
    }
    this.supplyLimiter.consume(npcId, this.localPlayerId);
    this.emit('supply', { npcId, item, granted: true, reason });
    this.toast('success', `+ ${supplyLabel(item)}`, `${this.npcs.get(npcId)?.info.shortName ?? npcId}: ${reason}`);
    const ev = this.dialogueEvent(npcId, 'npc_speech', reason);
    ev.grant = { kind: 'loot', payload: item };
    this.cb.onDialogueEvent?.(ev);
  }

  private handleTip(a: Extract<NpcAction, { type: 'unlock_patch_tip' }>): void {
    if (a.targetPlayerId !== this.localPlayerId) return;
    const npcId: NpcId = 'prof_compiler';
    const res = this.teacherGate.tryUnlock(this.localPlayerId);
    if (!res.ok) {
      // The server was more generous than the game allows. The game wins, with an exact countdown.
      const text =
        res.reason === 'cooldown'
          ? cooldownExcuse(res.remainingSec, this.random)
          : res.excuse;
      this.emit('tip_refused', { npcId, remainingSec: res.remainingSec, text });
      this.gameSpeak(npcId, text, 'smug');
      this.playEmote(npcId, 'facepalm');
      return;
    }
    const kitTip = PATCH_TIPS.find((t) => t.id === a.tipId);
    const deck = DECK_READY_TIPS[a.tipId] ?? kitTip?.deckSnippet ?? a.codeSnippet;
    const shorthand = a.codeSnippet.trim();
    const explanation =
      shorthand && !deck.includes(shorthand) ? `${a.explanation}\n\nBoard notation: ${shorthand}` : a.explanation;
    const tip: PatchTip = {
      id: a.tipId,
      title: a.title,
      codeSnippet: deck,
      explanation,
      source: this.client.isRemote ? 'remote_npc' : 'prof_compiler',
      unlockedAt: this.now(),
    };
    this.emit('tip', { tip, npcId });
    this.cb.onUnlockPatchTip?.(tip, { npcId, ability: kitTip?.ability, shorthand });
    this.toast('patch', `LECTURE UNLOCKED · ${a.title}`, `Snippet added to your Patch Deck [C]. Next lecture in ${formatMmSs(this.teacherGate.cooldownSec)}.`);
    const ev = this.dialogueEvent(npcId, 'hint', `${a.title}\n${deck}`);
    ev.grant = { kind: 'patch_chip', payload: a.tipId };
    this.cb.onDialogueEvent?.(ev);
  }

  /** A line the game itself puts in an NPC's mouth (refusals, weather news). */
  private gameSpeak(npcId: NpcId, text: string, emotion: NpcEmotion = 'amused'): void {
    const npc = this.npcs.get(npcId);
    const e: NpcSpeakEvent = { npcId, npcName: npc?.info.shortName ?? npcId, text, emotion, source: 'game' };
    if (npc) this.showBubble(npc, text, Math.min(9, 2.2 + text.length / 16));
    this.emit('speak', e);
    this.cb.onSpeak?.(e);
  }

  private dialogueEvent(npcId: NpcId, kind: NpcDialogueEvent['kind'], text: string): NpcDialogueEvent {
    const base = npcActionToDialogueEvent({ type: 'speak', npcId, text }, { npcId, playerId: this.localPlayerId });
    return {
      id: base?.id ?? `npcdlg_${Date.now().toString(36)}`,
      npcId,
      npcKey: npcId,
      npcName: this.npcs.get(npcId)?.info.shortName ?? npcId,
      playerId: this.localPlayerId,
      kind,
      text,
      final: true,
      t: Date.now(),
    };
  }

  private setThinking(npcId: NpcId, on: boolean): void {
    const npc = this.npcs.get(npcId);
    if (!npc || npc.thinking === on) return;
    npc.thinking = on;
    this.emit('thinking', { npcId, thinking: on });
    // Never leave the "typing…" dots up if a server swallows a request.
    if (on) setTimeout(() => this.setThinking(npcId, false), 12_000);
  }

  private toast(tone: ToastMessage['tone'], title: string, body?: string): void {
    this.cb.onToast?.({ tone, title, body, duration: 3600 });
  }

  // ─────────────────────────────────────────── visuals

  private showBubble(npc: NpcRuntime, text: string, seconds: number): void {
    if (!npc.bubble) return;
    drawBubble(npc.bubble, text, npc.info.accent);
    npc.bubble.sprite.visible = true;
    npc.bubbleUntil = this.elapsed + seconds;
  }

  playEmote(npcId: NpcId, emote: NpcEmote): void {
    const npc = this.npcs.get(npcId);
    if (!npc) return;
    const dur: Record<NpcEmote, number> = {
      wave: 1.6,
      point: 1.4,
      facepalm: 1.5,
      coffee_sip: 2,
      type_furiously: 2.2,
      duck_cover: 1.8,
    };
    npc.emote = { kind: emote, t: 0, dur: dur[emote] };
    this.emit('emote', { npcId, emote });
    this.cb.onEmote?.(npcId, emote);
  }

  private animate(npc: NpcRuntime, dt: number, time: number): void {
    const { body } = npc;
    (npc.model.userData.update as ((dt: number, time: number) => void) | undefined)?.(dt, time);

    // Face the player while they are close, otherwise ease back to the spawn heading.
    npc.holder.getWorldPosition(tmpV);
    const dx = this.playerPos.x - tmpV.x;
    const dz = this.playerPos.z - tmpV.z;
    const near = dx * dx + dz * dz < 14 * 14;
    const target = near || this.active === npc.info.id ? Math.atan2(-dx, -dz) : npc.baseYaw;
    let diff = target - npc.yaw;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    npc.yaw += diff * Math.min(1, dt * 4);
    body.rotation.y = npc.yaw;

    // Base idle + speaking bob.
    const speaking = this.elapsed < npc.speakingUntil;
    let y = Math.sin(time * 1.6 + npc.baseYaw) * 0.015;
    let tiltX = 0;
    let tiltZ = 0;
    let squash = 1;
    if (speaking) y += Math.abs(Math.sin(time * 9)) * 0.03;
    if (npc.thinking) tiltZ = Math.sin(time * 3) * 0.06;

    if (npc.emote) {
      npc.emote.t += dt;
      const k = Math.min(1, npc.emote.t / npc.emote.dur);
      const env = Math.sin(k * Math.PI);
      switch (npc.emote.kind) {
        case 'wave':
          tiltZ += Math.sin(npc.emote.t * 14) * 0.12 * env;
          break;
        case 'point':
          tiltX -= 0.18 * env;
          break;
        case 'facepalm':
          tiltX += 0.32 * env;
          break;
        case 'coffee_sip':
          tiltX -= 0.22 * env;
          y += 0.03 * env;
          break;
        case 'type_furiously':
          y += Math.abs(Math.sin(npc.emote.t * 28)) * 0.025 * env;
          tiltX += 0.1 * env;
          break;
        case 'duck_cover':
          squash = 1 - 0.35 * env;
          break;
      }
      if (k >= 1) npc.emote = null;
    }
    body.position.y = y;
    body.rotation.x = tiltX;
    body.rotation.z = tiltZ;
    const s = this.opts.avatarScale ?? 1.5;
    body.scale.set(s, s * squash, s);

    // Ring pulse: brighter when talkable or speaking.
    const ringMat = npc.ring.material as THREE.MeshBasicMaterial;
    const hot = this.active === npc.info.id || speaking;
    ringMat.opacity = (hot ? 0.75 : 0.35) + Math.sin(time * 3) * 0.12;
    npc.ring.scale.setScalar(1 + (hot ? Math.sin(time * 5) * 0.05 : 0));

    if (npc.bubble && npc.bubble.sprite.visible && this.elapsed > npc.bubbleUntil) npc.bubble.sprite.visible = false;
  }

  private maybeBark(npc: NpcRuntime): void {
    if (this.opts.ambientBarks === false || this.active || this.elapsed < npc.nextBarkAt) return;
    const d = Math.hypot(npc.info.position[0] - this.playerPos.x, npc.info.position[2] - this.playerPos.z);
    if (d > 16 || d < 1) return;
    npc.nextBarkAt = this.elapsed + 28 + this.random() * 24;
    let line: string;
    if (npc.info.id === 'prof_compiler') {
      const cd = this.getTipCooldown();
      line = cd.allowed
        ? 'Office hours are open! Press [E] for a PatchLang lecture.'
        : cd.unlocked >= cd.total
          ? 'Curriculum complete. Now go and compile some victories.'
          : `Next lecture in ${cd.label}. Until then: deploy what you learned.`;
    } else if (this.random() < 0.35) {
      line = `In-game forecast: ${this.getWeatherSentence()}`;
    } else {
      const idle = npc.persona.lines.idle;
      line = idle[Math.floor(this.random() * idle.length)] ?? npc.persona.tagline;
    }
    this.showBubble(npc, line, 4.5);
  }

  private weatherTick(force = false): void {
    const max = this.world ? this.world.elapsed + this.world.remaining : 480;
    const changed = this.weather.update(this.matchElapsed(), max);
    if (!changed && !force) return;
    const w = this.weather.get();
    if (this.lastWeather && w.condition === this.lastWeather.condition && !changed) return;
    const prev = this.lastWeather;
    this.lastWeather = w;
    this.emit('weather', w);
    this.cb.onWeatherChange?.(w, prev);
    this.toast(w.condition === 'syntax_storm_amber' ? 'warning' : 'info', `IN-GAME WEATHER · ${weatherLabel(w).toUpperCase()}`, w.flavorText);
    const dj = this.npcs.get('pond_dj');
    if (dj) this.showBubble(dj, `Weather drop on campus: ${weatherLabel(w)}! ${w.flavorText}`, 5);
  }

  // ─────────────────────────────────────────── per frame

  /**
   * Call every frame. `playerPos` drives facing, barks and walk-away; `world` (optional) refreshes
   * the context sent to the NPC provider (throttled to ~1 Hz).
   */
  update(dt: number, playerPos?: Vec3 | THREE.Vector3, world?: GameWorldSnapshot | GameWorldLike | null): void {
    if (this.disposed) return;
    this.elapsed += dt;
    if (world !== undefined) this.world = toNpcWorld(world);
    if (playerPos) {
      if (Array.isArray(playerPos)) this.playerPos.set(playerPos[0], playerPos[1], playerPos[2]);
      else this.playerPos.copy(playerPos);
    }
    const time = this.elapsed;
    for (const npc of this.npcs.values()) {
      this.animate(npc, dt, time);
      this.maybeBark(npc);
    }

    if (this.active) {
      const npc = this.npcs.get(this.active);
      const leave = this.opts.leaveRange ?? 5;
      if (npc && Math.hypot(npc.info.position[0] - this.playerPos.x, npc.info.position[2] - this.playerPos.z) > leave) {
        void this.endConversation('walked_away');
      }
      const me = this.world?.players.find((p) => p.id === this.localPlayerId);
      if (me && me.health <= 0) void this.endConversation('died');
    }

    this.weatherTick();
    this.snapshotTimer -= dt;
    if (this.snapshotTimer <= 0 && this.connected) {
      this.snapshotTimer = 1;
      this.client.pushWorldSnapshot(this.buildSnapshot());
      this.announceStatus();
    }
  }

  /** New match: reset cooldowns, supplies, weather and conversations. */
  reset(): void {
    void this.endConversation('closed');
    this.teacherGate.reset();
    this.supplyLimiter.reset();
    this.weather.setOverride(null);
    this.events.length = 0;
    this.elapsed = 0;
    this.lastWeather = null;
    this.weatherTick(true);
  }

  // ─────────────────────────────────────────── global debug handle

  private installGlobal(): void {
    const target = window as unknown as { JKU_NPC_BRIDGE?: unknown };
    target.JKU_NPC_BRIDGE = {
      bridge: this,
      /** `JKU_NPC_BRIDGE.connect('wss://alex-relay.example/npc')` */
      connect: (url?: string | null) => this.connect(url ?? null).then((b) => b.label),
      disconnect: () => this.disconnect(),
      status: () => this.getStatus(),
      say: (npcId: NpcId, text: string) => void this.sendMessage(text, npcId),
      greet: (npcId: NpcId) => void this.startConversation(npcId),
      forceLocal: (on = true) => this.setForceLocal(on),
      weather: (c?: WeatherCondition | null) => {
        if (c !== undefined) this.setWeather(c);
        return this.getWeather();
      },
      tipCooldown: () => this.getTipCooldown(),
      snapshot: () => this.buildSnapshot(),
      debug: () => this.client.debugState(),
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clientUnsubs.forEach((u) => u());
    void this.client.disconnect();
    this.stopLiveVoice();
    this.voice.dispose();
    this.root.removeFromParent();
    this.root.traverse((o) => {
      if (o instanceof THREE.Sprite) {
        o.material.map?.dispose();
        o.material.dispose();
      } else if (o instanceof THREE.Mesh && o.userData.npcOwned) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    for (const n of this.npcs.values()) {
      n.ring.geometry.dispose();
      (n.ring.material as THREE.Material).dispose();
    }
    this.listeners.clear();
    const target = typeof window !== 'undefined' ? (window as unknown as { JKU_NPC_BRIDGE?: { bridge?: unknown } }) : null;
    if (target?.JKU_NPC_BRIDGE?.bridge === this) delete target.JKU_NPC_BRIDGE;
  }
}

// ───────────────────────────────────────────────────────────── small helpers

function isGameSnapshot(w: GameWorldSnapshot | GameWorldLike): w is GameWorldSnapshot {
  return 'phase' in w && 'loot' in w;
}

function killCauseText(c: KillCause | string | undefined): string | undefined {
  if (c === undefined || typeof c === 'string') return c;
  switch (c.kind) {
    case 'weapon':
      return `${c.weaponId}${c.headshot ? ' headshot' : ''} at ${Math.round(c.distance)} m`;
    case 'ability':
      return c.abilityId;
    case 'hack':
      return `hacked ${c.nodeType}`;
    default:
      return c.kind;
  }
}

/** The shared `GameWorldSnapshot` is the kit's `GameWorldLike` except kill causes are objects. */
export function toNpcWorld(w: GameWorldSnapshot | GameWorldLike | null): GameWorldLike | null {
  if (!w || !isGameSnapshot(w)) return w;
  return {
    ...w,
    killFeed: w.killFeed.map((k) => ({ t: k.t, killerName: k.killerName, victimName: k.victimName, cause: killCauseText(k.cause) })),
  };
}

function monogramOf(name: string): string {
  const parts = name.replace(/[^A-Za-zÄÖÜäöü ]+/g, ' ').trim().split(/\s+/);
  const letters = parts.length >= 2 ? parts[0]![0]! + parts[parts.length - 1]![0]! : (parts[0] ?? '?').slice(0, 2);
  return letters.toUpperCase();
}

function supplyLabel(item: SupplyItem): string {
  return (
    {
      espresso_heal: 'MENSA ESPRESSO',
      ram_module: 'RAM MODULE',
      ammo_pack: 'AMMO PACK',
      shield_cell: 'SHIELD CELL',
    } as Record<SupplyItem, string>
  )[item];
}

function flavorTitle(effect: CampusFlavorEffect): string {
  return (
    {
      pa_announcement: 'CAMPUS PA',
      streetlight_flicker: 'STREETLIGHTS FLICKER',
      tram_bell: 'TRAM BELL',
      confetti_burst: 'CONFETTI',
    } as Record<CampusFlavorEffect, string>
  )[effect];
}

function addHeadphones(body: THREE.Group, accent: string): void {
  const mat = new THREE.MeshStandardMaterial({ color: 0x1b1d20, roughness: 0.5, metalness: 0.3 });
  const glow = new THREE.MeshBasicMaterial({ color: new THREE.Color(accent) });
  const band = new THREE.Mesh(new THREE.TorusGeometry(0.15, 0.018, 6, 18, Math.PI), mat);
  band.position.set(0, 1.02, 0);
  band.rotation.z = 0;
  band.userData.npcOwned = true;
  body.add(band);
  for (const sx of [-1, 1]) {
    const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.04, 12), sx < 0 ? mat : glow);
    cup.rotation.z = Math.PI / 2;
    cup.position.set(sx * 0.15, 1.0, 0);
    cup.userData.npcOwned = true;
    body.add(cup);
  }
}

function addMortarboard(body: THREE.Group): void {
  const mat = new THREE.MeshStandardMaterial({ color: 0x15181b, roughness: 0.7 });
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.13, 0.07, 12), mat);
  cap.position.set(0, 1.13, 0);
  cap.userData.npcOwned = true;
  const board = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.02, 0.34), mat);
  board.position.set(0, 1.175, 0);
  board.rotation.y = Math.PI / 4;
  board.userData.npcOwned = true;
  const tassel = new THREE.Mesh(
    new THREE.CylinderGeometry(0.008, 0.008, 0.12, 5),
    new THREE.MeshBasicMaterial({ color: 0xf2a33a }),
  );
  tassel.position.set(0.15, 1.12, 0.05);
  tassel.userData.npcOwned = true;
  body.add(cap, board, tassel);
}
