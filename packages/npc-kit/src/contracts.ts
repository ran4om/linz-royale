/**
 * jku-br-npc-kit — canonical contract between the JKU Battle Royale (LINZ://ROYALE) game
 * and any NPC engine (Alex's OpenAI Realtime relay, the local fallback, or a test double).
 *
 * Rules for changing this file:
 *   - Add fields as OPTIONAL. Never rename or remove a field without bumping
 *     `NPC_PROTOCOL_VERSION` and telling the game team.
 *   - Keep it dependency-free and browser-safe (no Node imports). The game imports it directly.
 *
 * World convention (same as the game, three.js): +X east, +Y up, +Z south, 1 unit = 1 m.
 */

// ───────────────────────────────────────────────────────────── ids

/** The four NPCs that ship with the kit. */
export type CoreNpcId = 'prof_compiler' | 'mensa_sepp' | 'sysadmin_heli' | 'pond_dj';
/** Extensible: any string works, the core ids autocomplete. */
export type NpcId = CoreNpcId | (string & {});

export type NpcRole = 'teacher' | 'barista' | 'sysadmin' | 'local';

export const CORE_NPC_IDS: readonly CoreNpcId[] = ['prof_compiler', 'mensa_sepp', 'sysadmin_heli', 'pond_dj'];

export function isCoreNpcId(id: string): id is CoreNpcId {
  return (CORE_NPC_IDS as readonly string[]).includes(id);
}

// ───────────────────────────────────────────────────────────── world snapshot

/** Weather INSIDE the game. NPCs must never talk about real-world weather. */
export interface InGameWeather {
  condition: 'sunny_linz' | 'danube_fog' | 'afternoon_wind' | 'syntax_storm_amber' | 'overcast';
  temperatureC: number;
  windKmh: number;
  visibilityM: number;
  /** One line the HUD and NPCs can quote, e.g. "Danube fog rolling over the Teich". */
  flavorText: string;
}

export interface StormContext {
  phase: number;
  shrinking: boolean;
  /** Seconds until the next shrink starts (0 while shrinking). */
  nextShrinkSec: number;
  /** [x, z] metres. */
  safeCenter: [number, number];
  safeRadiusM: number;
  playerInStorm: boolean;
}

export interface PlayerContext {
  id: string;
  callsign: string;
  hp: number;
  shield: number;
  /** [x, y, z] metres. */
  position: [number, number, number];
  nearestLandmark: string;
  activeWeapon: string;
  selectedAbility: string;
  cpuBudgetUsed: number;
  cpuBudgetMax: number;
  activePatches: string[];
  hacksCompleted: number;
  kills: number;
}

export type NearbyEventType = 'gunfight' | 'hack' | 'elimination' | 'ability' | 'storm_shift';

export interface NearbyEvent {
  timeSec: number;
  type: NearbyEventType;
  landmark: string;
  summary: string;
}

export interface CampusNodeContext {
  id: string;
  type: string;
  name: string;
  landmark: string;
  hackedBy?: string;
}

export interface TeacherCooldownContext {
  nextTipAvailableAtSec: number;
  remainingSec: number;
  unlockedTipCount: number;
  totalTips: number;
}

/** Complete read-only world state the game hands to NPCs. Cheap to build, safe to JSON. */
export interface WorldContextSnapshot {
  matchTimeSec: number;
  /** 480 in a standard match, 240 in demo mode. */
  maxMatchSec: number;
  aliveCount: number;
  weather: InGameWeather;
  storm: StormContext;
  player: PlayerContext;
  nearbyEvents: NearbyEvent[];
  campusNodes: CampusNodeContext[];
  teacherCooldown: TeacherCooldownContext;
}

// ───────────────────────────────────────────────────────────── actions NPCs can take

export type NpcEmotion = 'amused' | 'urgent' | 'smug' | 'panicked' | 'wise';
export type NpcEmote = 'wave' | 'point' | 'facepalm' | 'coffee_sip' | 'type_furiously' | 'duck_cover';
export type SupplyItem = 'espresso_heal' | 'ram_module' | 'ammo_pack' | 'shield_cell';
export type CampusFlavorEffect = 'pa_announcement' | 'streetlight_flicker' | 'tram_bell' | 'confetti_burst';

export interface SpeakAction {
  type: 'speak';
  npcId: NpcId;
  text: string;
  /** Whole clip, 24 kHz mono PCM16, base64. Streaming audio uses `NpcAudioChunk` instead. */
  audioBase64Pcm16?: string;
  emotion?: NpcEmotion;
}

export interface EmoteAction {
  type: 'emote';
  npcId: NpcId;
  emote: NpcEmote;
}

export interface PingMapAction {
  type: 'ping_map';
  landmark: string;
  x: number;
  z: number;
  label: string;
  durationSec: number;
}

/** The game engine rate-limits these. Treat as a request, not a command. */
export interface GrantSupplyAction {
  type: 'grant_supply';
  targetPlayerId: string;
  item: SupplyItem;
  reason: string;
}

/** Gated by the 300 s Teacher cooldown (see `TeacherCooldownGate`). */
export interface UnlockPatchTipAction {
  type: 'unlock_patch_tip';
  targetPlayerId: string;
  tipId: string;
  title: string;
  codeSnippet: string;
  explanation: string;
}

export interface CampusFlavorAction {
  type: 'trigger_campus_flavor';
  effect: CampusFlavorEffect;
  landmark: string;
  message?: string;
}

export type NpcAction =
  | SpeakAction
  | EmoteAction
  | PingMapAction
  | GrantSupplyAction
  | UnlockPatchTipAction
  | CampusFlavorAction;

export type NpcActionType = NpcAction['type'];

/** Streamed NPC voice audio (24 kHz mono PCM16, base64). Optional for providers. */
export interface NpcAudioChunk {
  npcId: NpcId;
  pcm16Base64: string;
  /** Groups chunks of one spoken reply. */
  responseId: string;
  /** True on the last (possibly empty) chunk of a reply. */
  final?: boolean;
}

// ───────────────────────────────────────────────────────────── provider interface

export interface NpcProviderConfig {
  /** Remote NPC server, e.g. "wss://alex-npc.example.dev/npc". Omit for the local fallback. */
  url?: string;
  /** Stable id for this game client (used by the server to keep per-player cooldowns). */
  clientId?: string;
  /** Free-form version string of the game build, for server logs. */
  gameVersion?: string;
}

export type Unsubscribe = () => void;

/**
 * What the game talks to. Implemented by `LocalFallbackProvider` (in-browser, no key),
 * `RemoteNpcBridgeClient` (WebSocket to a relay), or anything Alex writes.
 */
export interface NpcProvider {
  connect(config: NpcProviderConfig): Promise<void>;
  disconnect(): Promise<void>;
  /** Call at ~1 Hz (or on big changes). Providers may throttle. */
  pushWorldSnapshot(snapshot: WorldContextSnapshot): void;
  /** Player walked up and pressed [E]. The NPC should greet. */
  startConversation(npcId: NpcId, playerId: string, snapshot: WorldContextSnapshot): Promise<void>;
  /** Typed (or already transcribed) player line. */
  sendPlayerMessage(npcId: NpcId, text: string, snapshot: WorldContextSnapshot): Promise<void>;
  /** Push-to-talk microphone audio, 24 kHz mono PCM16, base64. */
  sendPlayerAudioChunk?(npcId: NpcId, pcm16Base64: string): void;
  /** Push-to-talk released: ask the NPC to answer the buffered audio. */
  commitPlayerAudio?(npcId: NpcId): void;
  /** Player walked away or the match ended. */
  endConversation?(npcId: NpcId, playerId: string): Promise<void>;
  onAction(handler: (action: NpcAction) => void): Unsubscribe;
  onAudioChunk?(handler: (chunk: NpcAudioChunk) => void): Unsubscribe;
}

// ───────────────────────────────────────────────────────────── wire protocol (WebSocket JSON)

export const NPC_PROTOCOL = 'jku-npc' as const;
export const NPC_PROTOCOL_VERSION = 1 as const;

interface Envelope {
  v: typeof NPC_PROTOCOL_VERSION;
}

/** Game → NPC server. */
export type ClientToServerMessage = Envelope &
  (
    | { kind: 'hello'; clientId: string; gameVersion?: string; protocol: typeof NPC_PROTOCOL }
    | { kind: 'world_snapshot'; snapshot: WorldContextSnapshot }
    | { kind: 'start_conversation'; npcId: NpcId; playerId: string; snapshot: WorldContextSnapshot }
    | { kind: 'player_message'; npcId: NpcId; playerId: string; text: string; snapshot: WorldContextSnapshot }
    | { kind: 'player_audio_chunk'; npcId: NpcId; playerId: string; pcm16Base64: string }
    | { kind: 'player_audio_commit'; npcId: NpcId; playerId: string }
    | { kind: 'end_conversation'; npcId: NpcId; playerId: string }
    | { kind: 'ping'; t: number }
  );

/** NPC server → game. */
export type ServerToClientMessage = Envelope &
  (
    | { kind: 'welcome'; server: string; mode: 'realtime' | 'mock'; npcs: NpcId[] }
    | { kind: 'action'; action: NpcAction }
    | { kind: 'audio_chunk'; chunk: NpcAudioChunk }
    | { kind: 'error'; code: string; message: string; npcId?: NpcId }
    | { kind: 'pong'; t: number }
  );

export type ClientMessageKind = ClientToServerMessage['kind'];
export type ServerMessageKind = ServerToClientMessage['kind'];

// ───────────────────────────────────────────────────────────── runtime validation

/** Hard caps so a misbehaving server can't flood the HUD. */
export const ACTION_LIMITS = {
  speakTextMax: 600,
  labelMax: 48,
  reasonMax: 160,
  tipTextMax: 900,
  pingDurationMaxSec: 30,
} as const;

const EMOTIONS: readonly NpcEmotion[] = ['amused', 'urgent', 'smug', 'panicked', 'wise'];
const EMOTES: readonly NpcEmote[] = ['wave', 'point', 'facepalm', 'coffee_sip', 'type_furiously', 'duck_cover'];
const SUPPLIES: readonly SupplyItem[] = ['espresso_heal', 'ram_module', 'ammo_pack', 'shield_cell'];
const FLAVORS: readonly CampusFlavorEffect[] = ['pa_announcement', 'streetlight_flicker', 'tram_bell', 'confetti_burst'];

export const NPC_EMOTIONS = EMOTIONS;
export const NPC_EMOTES = EMOTES;
export const SUPPLY_ITEMS = SUPPLIES;
export const CAMPUS_FLAVOR_EFFECTS = FLAVORS;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown, max: number): string | null =>
  typeof x === 'string' && x.trim().length > 0 ? x.trim().slice(0, max) : null;
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const oneOf = <T extends string>(x: unknown, list: readonly T[]): T | null =>
  typeof x === 'string' && (list as readonly string[]).includes(x) ? (x as T) : null;

/**
 * Validate and clamp an untrusted action (e.g. from a remote server).
 * Returns a clean copy, or null if it is malformed. The game should still apply its own
 * gameplay rules (supply rate limits, teacher cooldown) on top.
 */
export function sanitizeNpcAction(input: unknown): NpcAction | null {
  if (!isObj(input)) return null;
  const L = ACTION_LIMITS;
  switch (input.type) {
    case 'speak': {
      const npcId = str(input.npcId, 64);
      const text = str(input.text, L.speakTextMax);
      if (!npcId || !text) return null;
      const out: SpeakAction = { type: 'speak', npcId, text };
      const emotion = oneOf(input.emotion, EMOTIONS);
      if (emotion) out.emotion = emotion;
      if (typeof input.audioBase64Pcm16 === 'string' && input.audioBase64Pcm16.length > 0) {
        out.audioBase64Pcm16 = input.audioBase64Pcm16;
      }
      return out;
    }
    case 'emote': {
      const npcId = str(input.npcId, 64);
      const emote = oneOf(input.emote, EMOTES);
      return npcId && emote ? { type: 'emote', npcId, emote } : null;
    }
    case 'ping_map': {
      const landmark = str(input.landmark, 64);
      const x = num(input.x);
      const z = num(input.z);
      const label = str(input.label, L.labelMax);
      const durationSec = num(input.durationSec);
      if (!landmark || x === null || z === null || !label || durationSec === null) return null;
      return {
        type: 'ping_map',
        landmark,
        x,
        z,
        label,
        durationSec: Math.min(Math.max(durationSec, 1), L.pingDurationMaxSec),
      };
    }
    case 'grant_supply': {
      const targetPlayerId = str(input.targetPlayerId, 64);
      const item = oneOf(input.item, SUPPLIES);
      const reason = str(input.reason, L.reasonMax) ?? 'NPC generosity';
      return targetPlayerId && item ? { type: 'grant_supply', targetPlayerId, item, reason } : null;
    }
    case 'unlock_patch_tip': {
      const targetPlayerId = str(input.targetPlayerId, 64);
      const tipId = str(input.tipId, 64);
      const title = str(input.title, L.labelMax * 2);
      const codeSnippet = str(input.codeSnippet, L.tipTextMax);
      const explanation = str(input.explanation, L.tipTextMax);
      if (!targetPlayerId || !tipId || !title || !codeSnippet || !explanation) return null;
      return { type: 'unlock_patch_tip', targetPlayerId, tipId, title, codeSnippet, explanation };
    }
    case 'trigger_campus_flavor': {
      const effect = oneOf(input.effect, FLAVORS);
      const landmark = str(input.landmark, 64);
      if (!effect || !landmark) return null;
      const out: CampusFlavorAction = { type: 'trigger_campus_flavor', effect, landmark };
      const message = str(input.message, L.speakTextMax);
      if (message) out.message = message;
      return out;
    }
    default:
      return null;
  }
}

export function isNpcAction(input: unknown): input is NpcAction {
  return sanitizeNpcAction(input) !== null;
}

/** Parse one inbound server frame. Returns null for anything unknown or malformed. */
export function parseServerMessage(raw: string): ServerToClientMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(data) || data.v !== NPC_PROTOCOL_VERSION) return null;
  switch (data.kind) {
    case 'welcome':
      return {
        v: NPC_PROTOCOL_VERSION,
        kind: 'welcome',
        server: str(data.server, 120) ?? 'npc-server',
        mode: data.mode === 'realtime' ? 'realtime' : 'mock',
        npcs: Array.isArray(data.npcs) ? data.npcs.filter((n): n is string => typeof n === 'string') : [],
      };
    case 'action': {
      const action = sanitizeNpcAction(data.action);
      return action ? { v: NPC_PROTOCOL_VERSION, kind: 'action', action } : null;
    }
    case 'audio_chunk': {
      const c = data.chunk;
      if (!isObj(c) || typeof c.npcId !== 'string' || typeof c.pcm16Base64 !== 'string') return null;
      const chunk: NpcAudioChunk = {
        npcId: c.npcId,
        pcm16Base64: c.pcm16Base64,
        responseId: typeof c.responseId === 'string' ? c.responseId : 'unknown',
      };
      if (c.final === true) chunk.final = true;
      return { v: NPC_PROTOCOL_VERSION, kind: 'audio_chunk', chunk };
    }
    case 'error': {
      const msg: Extract<ServerToClientMessage, { kind: 'error' }> = {
        v: NPC_PROTOCOL_VERSION,
        kind: 'error',
        code: str(data.code, 64) ?? 'unknown',
        message: str(data.message, 400) ?? '',
      };
      if (typeof data.npcId === 'string') msg.npcId = data.npcId;
      return msg;
    }
    case 'pong':
      return { v: NPC_PROTOCOL_VERSION, kind: 'pong', t: num(data.t) ?? 0 };
    default:
      return null;
  }
}
