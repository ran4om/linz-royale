/**
 * OpenAI Realtime API glue: `session.update` builder, tool (function) definitions, and a
 * dispatcher that turns the model's function calls into typed `NpcAction`s while enforcing
 * game rules (5-minute Teacher cooldown, supply rate limits, per-NPC permissions).
 *
 * Event names follow the GA Realtime API (checked against OpenAI's docs, Dec 2026):
 *   client: session.update, conversation.item.create, response.create, input_audio_buffer.append/commit
 *   server: response.output_audio.delta, response.output_audio_transcript.done,
 *           response.output_text.done, response.function_call_arguments.done, response.done
 */

import type {
  CampusFlavorAction,
  CampusFlavorEffect,
  NpcAction,
  NpcEmote,
  NpcEmotion,
  NpcId,
  SupplyItem,
  WorldContextSnapshot,
} from './contracts.js';
import { CAMPUS_FLAVOR_EFFECTS, NPC_EMOTES, NPC_EMOTIONS, SUPPLY_ITEMS } from './contracts.js';
import { CAMPUS_LANDMARKS, resolveLandmark } from './campus.js';
import { buildPersonaInstructions, getPersona, type RealtimeVoice } from './personas.js';
import { type TeacherCooldownGate, formatMmSs } from './teacherCurriculum.js';
import { compactSnapshotForTool } from './world.js';

export const DEFAULT_REALTIME_MODEL = 'gpt-realtime-2.1';
export const REALTIME_WS_URL = 'wss://api.openai.com/v1/realtime';
/** PCM16 mono at 24 kHz both ways. */
export const REALTIME_AUDIO_FORMAT = { type: 'audio/pcm', rate: 24000 } as const;

export type RealtimeToolName =
  | 'get_world_context'
  | 'ping_campus_landmark'
  | 'grant_player_supply'
  | 'teach_programming_tip'
  | 'trigger_campus_flavor'
  | 'npc_emote';

export interface RealtimeFunctionTool {
  type: 'function';
  name: RealtimeToolName;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
}

const LANDMARK_IDS = CAMPUS_LANDMARKS.map((l) => l.id);

export const REALTIME_TOOLS: Readonly<Record<RealtimeToolName, RealtimeFunctionTool>> = {
  get_world_context: {
    type: 'function',
    name: 'get_world_context',
    description:
      'Get the live in-game state: match clock, IN-GAME weather, storm timer and safe zone, the player’s HP, weapon, CPU and patches, nearby events, hack nodes, and the Prof. Compiler tip cooldown. Call before answering questions about any of these.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  ping_campus_landmark: {
    type: 'function',
    name: 'ping_campus_landmark',
    description: 'Put a temporary marker on the player’s map and compass at a campus landmark, to give directions.',
    parameters: {
      type: 'object',
      properties: {
        landmark: { type: 'string', description: `Landmark id or name. Known ids: ${LANDMARK_IDS.join(', ')}.` },
        label: { type: 'string', description: 'Short marker text, max 40 characters, e.g. "Safe zone this way".' },
        duration_sec: { type: 'number', description: 'How long the marker stays, 5 to 30 seconds. Default 12.' },
      },
      required: ['landmark', 'label'],
      additionalProperties: false,
    },
  },
  grant_player_supply: {
    type: 'function',
    name: 'grant_player_supply',
    description:
      'Hand the player one supply item. Rate-limited by the game; the result says whether it worked. Only offer items you are allowed to give.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', enum: [...SUPPLY_ITEMS] },
        reason: { type: 'string', description: 'In-character reason, max 100 characters.' },
      },
      required: ['item', 'reason'],
      additionalProperties: false,
    },
  },
  teach_programming_tip: {
    type: 'function',
    name: 'teach_programming_tip',
    description:
      'Unlock the player’s next patchlang tip card. Allowed once every 5 minutes per player. If refused, the result includes the remaining time and an in-character excuse; say it, do not teach the tip yourself.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  trigger_campus_flavor: {
    type: 'function',
    name: 'trigger_campus_flavor',
    description: 'Fire a harmless campus effect for atmosphere (PA announcement, flickering streetlights, tram bell, confetti).',
    parameters: {
      type: 'object',
      properties: {
        effect: { type: 'string', enum: [...CAMPUS_FLAVOR_EFFECTS] },
        landmark: { type: 'string', description: `Where it happens. Known ids: ${LANDMARK_IDS.join(', ')}.` },
        message: { type: 'string', description: 'Text for pa_announcement, max 120 characters.' },
      },
      required: ['effect', 'landmark'],
      additionalProperties: false,
    },
  },
  npc_emote: {
    type: 'function',
    name: 'npc_emote',
    description: 'Play a body animation on yourself. Use it to punctuate a line, not on every reply.',
    parameters: {
      type: 'object',
      properties: {
        emote: { type: 'string', enum: [...NPC_EMOTES] },
        emotion: { type: 'string', enum: [...NPC_EMOTIONS], description: 'Optional tone for your next line.' },
      },
      required: ['emote'],
      additionalProperties: false,
    },
  },
};

/** Tools each NPC may call (derived from its persona). */
export function toolsForNpc(npcId: NpcId): RealtimeFunctionTool[] {
  const p = getPersona(npcId);
  const names: RealtimeToolName[] = ['get_world_context', 'ping_campus_landmark', 'trigger_campus_flavor', 'npc_emote'];
  if (p && p.supplies.length > 0) names.push('grant_player_supply');
  if (p?.allowedActions.includes('unlock_patch_tip')) names.push('teach_programming_tip');
  return names.map((n) => {
    const tool = REALTIME_TOOLS[n];
    if (n === 'grant_player_supply' && p) {
      return {
        ...tool,
        parameters: {
          ...tool.parameters,
          properties: { ...tool.parameters.properties, item: { type: 'string', enum: [...p.supplies] } },
        },
      };
    }
    return tool;
  });
}

// ───────────────────────────────────────────────────────────── session.update

export interface RealtimeSessionOptions {
  /** Only needed if your transport doesn't put the model in the URL (`?model=`). */
  model?: string;
  voice?: RealtimeVoice;
  /** 'audio' (voice NPCs, default) or 'text' (cheap, captions only). */
  outputModality?: 'audio' | 'text';
  /** 'semantic_vad' (hands-free), 'server_vad', or null for push-to-talk. Default null. */
  turnDetection?: 'semantic_vad' | 'server_vad' | null;
  /** Extra instructions appended after the persona (e.g. event-specific). */
  extraInstructions?: string;
}

export interface RealtimeSessionUpdateEvent {
  type: 'session.update';
  session: {
    type: 'realtime';
    model?: string;
    instructions: string;
    output_modalities: ['audio'] | ['text'];
    audio: {
      input: {
        format: typeof REALTIME_AUDIO_FORMAT;
        turn_detection: { type: 'semantic_vad' | 'server_vad' } | null;
      };
      output: { format: typeof REALTIME_AUDIO_FORMAT; voice: RealtimeVoice };
    };
    tools: RealtimeFunctionTool[];
    tool_choice: 'auto';
  };
}

/** WebSocket URL for one Realtime session (server-side; never expose your API key to browsers). */
export function realtimeUrl(model: string = DEFAULT_REALTIME_MODEL, baseUrl: string = REALTIME_WS_URL): string {
  const u = new URL(baseUrl);
  u.searchParams.set('model', model);
  return u.toString();
}

/**
 * Build the first `session.update` for an NPC. Send it right after the Realtime socket opens.
 * The voice locks once the model has spoken, so pick it here.
 */
export function buildRealtimeSessionConfig(
  npcId: NpcId,
  worldSnapshot: WorldContextSnapshot,
  opts: RealtimeSessionOptions = {},
): RealtimeSessionUpdateEvent {
  const persona = getPersona(npcId);
  if (!persona) throw new Error(`Unknown NPC "${npcId}"`);
  const instructions = [buildPersonaInstructions(npcId, worldSnapshot), opts.extraInstructions]
    .filter(Boolean)
    .join('\n\n');
  const turn = opts.turnDetection === undefined ? null : opts.turnDetection;
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      ...(opts.model ? { model: opts.model } : {}),
      instructions,
      output_modalities: opts.outputModality === 'text' ? ['text'] : ['audio'],
      audio: {
        input: { format: REALTIME_AUDIO_FORMAT, turn_detection: turn ? { type: turn } : null },
        output: { format: REALTIME_AUDIO_FORMAT, voice: opts.voice ?? persona.voice },
      },
      tools: toolsForNpc(npcId),
      tool_choice: 'auto',
    },
  };
}

/** Refresh only the instructions (e.g. new world summary). Voice is left untouched. */
export function buildInstructionsUpdate(npcId: NpcId, snapshot: WorldContextSnapshot, extra?: string) {
  return {
    type: 'session.update' as const,
    session: {
      type: 'realtime' as const,
      instructions: [buildPersonaInstructions(npcId, snapshot), extra].filter(Boolean).join('\n\n'),
    },
  };
}

/** A user text turn plus the request for a reply. */
export function buildUserTextEvents(text: string) {
  return [
    {
      type: 'conversation.item.create' as const,
      item: { type: 'message' as const, role: 'user' as const, content: [{ type: 'input_text' as const, text }] },
    },
    { type: 'response.create' as const },
  ];
}

/** Return a tool result to the model, then ask it to continue speaking. */
export function buildFunctionCallOutputEvents(callId: string, output: unknown) {
  return [
    {
      type: 'conversation.item.create' as const,
      item: { type: 'function_call_output' as const, call_id: callId, output: JSON.stringify(output) },
    },
    { type: 'response.create' as const },
  ];
}

// ───────────────────────────────────────────────────────────── supply rate limiting

export interface SupplyRateLimiterOptions {
  /** Minimum seconds between grants from the same NPC to the same player. Default 90. */
  perNpcCooldownSec?: number;
  /** Max grants per player per match from all NPCs. Default 4. */
  perPlayerMatchCap?: number;
  now?: () => number;
}

/** Server-side mirror of the game's supply limits. The game stays authoritative. */
export class SupplyRateLimiter {
  private readonly last = new Map<string, number>();
  private readonly counts = new Map<string, number>();
  readonly perNpcCooldownSec: number;
  readonly perPlayerMatchCap: number;
  private readonly now: () => number;

  constructor(opts: SupplyRateLimiterOptions = {}) {
    this.perNpcCooldownSec = opts.perNpcCooldownSec ?? 90;
    this.perPlayerMatchCap = opts.perPlayerMatchCap ?? 4;
    this.now = opts.now ?? (() => Date.now() / 1000);
  }

  check(npcId: NpcId, playerId: string, nowSec: number = this.now()): { ok: true } | { ok: false; reason: string; retryInSec: number } {
    const count = this.counts.get(playerId) ?? 0;
    if (count >= this.perPlayerMatchCap) {
      return { ok: false, reason: 'match_cap_reached', retryInSec: Infinity };
    }
    const lastAt = this.last.get(`${npcId}:${playerId}`);
    if (lastAt !== undefined && nowSec - lastAt < this.perNpcCooldownSec) {
      return { ok: false, reason: 'cooldown', retryInSec: Math.ceil(this.perNpcCooldownSec - (nowSec - lastAt)) };
    }
    return { ok: true };
  }

  consume(npcId: NpcId, playerId: string, nowSec: number = this.now()): void {
    this.last.set(`${npcId}:${playerId}`, nowSec);
    this.counts.set(playerId, (this.counts.get(playerId) ?? 0) + 1);
  }

  reset(): void {
    this.last.clear();
    this.counts.clear();
  }
}

// ───────────────────────────────────────────────────────────── dispatcher

export interface RealtimeToolCall {
  name: string;
  /** JSON string, exactly as the model sent it. */
  arguments: string;
  call_id: string;
}

export interface ToolCallContext {
  npcId: NpcId;
  playerId: string;
  snapshot: WorldContextSnapshot;
  teacherGate: TeacherCooldownGate;
  supplyLimiter: SupplyRateLimiter;
  /** Seconds, same clock as the gate and limiter. Defaults to their own clocks. */
  nowSec?: number;
}

export interface ToolCallResult {
  callId: string;
  /** What to send back to the model as function_call_output (JSON-serialisable). */
  output: Record<string, unknown>;
  /** World actions for the game. Empty when the call was refused. */
  actions: NpcAction[];
  ok: boolean;
}

const clampStr = (v: unknown, max: number, fallback = ''): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : fallback;

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Execute one Realtime function call. Never throws for bad model input: refusals come back
 * as `{ ok: false, output: { ok: false, error, ... } }` so the model can explain them.
 */
export function handleRealtimeToolCall(call: RealtimeToolCall, ctx: ToolCallContext): ToolCallResult {
  const args = parseArgs(call.arguments);
  const persona = getPersona(ctx.npcId);
  const done = (ok: boolean, output: Record<string, unknown>, actions: NpcAction[] = []): ToolCallResult => ({
    callId: call.call_id,
    ok,
    output: { ok, ...output },
    actions,
  });
  const allowed = (type: NpcAction['type']) => !persona || persona.allowedActions.includes(type);

  switch (call.name as RealtimeToolName) {
    case 'get_world_context':
      return done(true, { world: compactSnapshotForTool(ctx.snapshot) });

    case 'ping_campus_landmark': {
      if (!allowed('ping_map')) return done(false, { error: 'not_allowed_for_this_npc' });
      const lm = resolveLandmark(clampStr(args.landmark, 64));
      if (!lm) return done(false, { error: 'unknown_landmark', knownLandmarks: LANDMARK_IDS });
      const label = clampStr(args.label, 40, lm.name) || lm.name;
      const dur = typeof args.duration_sec === 'number' && Number.isFinite(args.duration_sec) ? args.duration_sec : 12;
      const durationSec = Math.min(30, Math.max(5, dur));
      return done(true, { pinned: lm.name, durationSec }, [
        { type: 'ping_map', landmark: lm.id, x: lm.xz[0], z: lm.xz[1], label, durationSec },
      ]);
    }

    case 'grant_player_supply': {
      if (!allowed('grant_supply') || !persona || persona.supplies.length === 0) {
        return done(false, { error: 'not_allowed_for_this_npc' });
      }
      const item = args.item as SupplyItem;
      if (!persona.supplies.includes(item)) {
        return done(false, { error: 'item_not_offered', youCanGive: persona.supplies });
      }
      const check = ctx.supplyLimiter.check(ctx.npcId, ctx.playerId, ctx.nowSec);
      if (!check.ok) {
        return done(false, {
          error: 'rate_limited',
          reason: check.reason,
          retryIn: Number.isFinite(check.retryInSec) ? formatMmSs(check.retryInSec) : 'next match',
        });
      }
      ctx.supplyLimiter.consume(ctx.npcId, ctx.playerId, ctx.nowSec);
      const reason = clampStr(args.reason, 100, 'NPC generosity') || 'NPC generosity';
      return done(true, { granted: item }, [
        { type: 'grant_supply', targetPlayerId: ctx.playerId, item, reason },
      ]);
    }

    case 'teach_programming_tip': {
      if (!allowed('unlock_patch_tip')) return done(false, { error: 'not_allowed_for_this_npc' });
      const res = ctx.teacherGate.tryUnlock(ctx.playerId, ctx.nowSec);
      if (!res.ok) {
        return done(false, {
          error: res.reason,
          remainingSec: Math.ceil(res.remainingSec),
          remaining: formatMmSs(res.remainingSec),
          sayInCharacter: res.excuse,
          unlockedTipCount: res.status.unlockedTipCount,
          totalTips: res.status.totalTips,
        });
      }
      const t = res.tip;
      return done(
        true,
        {
          tipTitle: t.title,
          concept: t.concept,
          codeSnippet: t.codeSnippet,
          summaryToSay: t.explanation,
          nextTipIn: formatMmSs(res.status.remainingSec),
          unlockedTipCount: res.status.unlockedTipCount,
          totalTips: res.status.totalTips,
        },
        [
          {
            type: 'unlock_patch_tip',
            targetPlayerId: ctx.playerId,
            tipId: t.id,
            title: t.title,
            codeSnippet: t.codeSnippet,
            explanation: t.explanation,
          },
        ],
      );
    }

    case 'trigger_campus_flavor': {
      if (!allowed('trigger_campus_flavor')) return done(false, { error: 'not_allowed_for_this_npc' });
      const effect = args.effect as CampusFlavorEffect;
      if (!CAMPUS_FLAVOR_EFFECTS.includes(effect)) {
        return done(false, { error: 'unknown_effect', effects: CAMPUS_FLAVOR_EFFECTS });
      }
      const lm = resolveLandmark(clampStr(args.landmark, 64));
      const action: CampusFlavorAction = { type: 'trigger_campus_flavor', effect, landmark: lm?.id ?? 'campus' };
      const message = clampStr(args.message, 120);
      if (message) action.message = message;
      return done(true, { effect, at: lm?.name ?? 'whole campus' }, [action]);
    }

    case 'npc_emote': {
      const emote = args.emote as NpcEmote;
      if (!NPC_EMOTES.includes(emote)) return done(false, { error: 'unknown_emote', emotes: NPC_EMOTES });
      const emotion = NPC_EMOTIONS.includes(args.emotion as NpcEmotion) ? (args.emotion as NpcEmotion) : undefined;
      return done(true, { emote, ...(emotion ? { emotion } : {}) }, [{ type: 'emote', npcId: ctx.npcId, emote }]);
    }

    default:
      return done(false, { error: 'unknown_tool', tool: call.name });
  }
}
