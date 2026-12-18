/**
 * Adapters between the game's own types (`src/shared/types.ts` in LINZ://ROYALE) and the kit.
 *
 * The kit must not import the game, so these use STRUCTURAL types that match the fields the
 * game already has (`GameWorldSnapshot`, `NpcDialogueEvent`). Pass the game objects straight in.
 */

import type {
  CampusNodeContext,
  InGameWeather,
  NearbyEvent,
  NpcAction,
  TeacherCooldownContext,
  WorldContextSnapshot,
} from './contracts.js';
import { CAMPUS_LANDMARKS, distanceXZ } from './campus.js';
import { getPersona } from './personas.js';
import { GAME_CPU_BUDGET, PATCH_TIPS } from './teacherCurriculum.js';
import { IN_GAME_WEATHER_PRESETS } from './world.js';

type V3 = [number, number, number];
type V2 = [number, number];

/** The subset of the game's `GameWorldSnapshot` the kit reads. */
export interface GameWorldLike {
  /** Host clock, ms. */
  t: number;
  localPlayerId: string;
  players: Array<{
    id: string;
    callsign: string;
    health: number;
    shield: number;
    position: V3;
    ability: string;
    weapons: ReadonlyArray<{ weaponId: string } | null>;
    activeSlot: number;
    cpuLoad: number;
    activePatches: string[];
    hacks: number;
    kills: number;
  }>;
  aliveCount: number;
  storm: {
    phaseIndex: number;
    stage: 'hold' | 'shrink' | 'final';
    center: V2;
    radius: number;
    targetCenter: V2;
    targetRadius: number;
    /** Host clock ms. */
    stageEndsAt: number;
  } | null;
  hackNodes: Array<{ id: string; type: string; name: string; position: V3; ownerId?: string }>;
  killFeed: Array<{ t: number; killerName?: string; victimName: string; cause?: string }>;
  nearestLandmark?: { id: string; name: string; distance: number };
  elapsed: number;
  remaining: number;
}

export interface GameAdapterExtras {
  weather?: InGameWeather;
  teacherCooldown?: TeacherCooldownContext;
  /** Extra events the game tracks (gunfights, abilities). Kill-feed eliminations are added automatically. */
  nearbyEvents?: NearbyEvent[];
  cpuBudgetMax?: number;
  /** Bounds for the default safe circle before the storm exists. */
  defaultSafeRadiusM?: number;
}

function nearestLandmarkName(xz: V2): string {
  let best = CAMPUS_LANDMARKS[0]!;
  let bestD = Infinity;
  for (const lm of CAMPUS_LANDMARKS) {
    const d = distanceXZ(xz, lm.xz);
    if (d < bestD) {
      bestD = d;
      best = lm;
    }
  }
  return best.name;
}

/** Build the NPC snapshot from the game's per-tick world digest. */
export function snapshotFromGameWorld(world: GameWorldLike, extras: GameAdapterExtras = {}): WorldContextSnapshot {
  const me = world.players.find((p) => p.id === world.localPlayerId) ?? world.players[0];
  const pos: V3 = me ? me.position : [0, 0, 0];
  const xz: V2 = [pos[0], pos[2]];
  const callsignOf = (id?: string) => world.players.find((p) => p.id === id)?.callsign ?? id;
  const matchStartMs = world.t - world.elapsed * 1000;
  const st = world.storm;

  const storm: WorldContextSnapshot['storm'] = st
    ? {
        phase: Math.max(0, st.phaseIndex),
        shrinking: st.stage !== 'hold',
        nextShrinkSec: st.stage === 'hold' ? Math.max(0, (st.stageEndsAt - world.t) / 1000) : 0,
        safeCenter: st.targetCenter,
        safeRadiusM: st.targetRadius,
        playerInStorm: distanceXZ(xz, st.center) > st.radius,
      }
    : {
        phase: 0,
        shrinking: false,
        nextShrinkSec: 0,
        safeCenter: [0, 0],
        safeRadiusM: extras.defaultSafeRadiusM ?? 400,
        playerInStorm: false,
      };

  const eliminations: NearbyEvent[] = world.killFeed.slice(-5).map((k) => ({
    timeSec: Math.max(0, (k.t - matchStartMs) / 1000),
    type: 'elimination',
    landmark: 'campus',
    summary: k.killerName ? `${k.victimName} eliminated by ${k.killerName}` : `${k.victimName} eliminated`,
  }));

  const campusNodes: CampusNodeContext[] = world.hackNodes.map((n) => {
    const node: CampusNodeContext = {
      id: n.id,
      type: n.type,
      name: n.name,
      landmark: nearestLandmarkName([n.position[0], n.position[2]]),
    };
    const by = callsignOf(n.ownerId);
    if (by) node.hackedBy = by;
    return node;
  });

  const weaponId = me ? (me.weapons[me.activeSlot]?.weaponId ?? 'unarmed') : 'unarmed';

  return {
    matchTimeSec: world.elapsed,
    maxMatchSec: world.elapsed + world.remaining,
    aliveCount: world.aliveCount,
    weather: extras.weather ?? IN_GAME_WEATHER_PRESETS.overcast,
    storm,
    player: {
      id: me?.id ?? world.localPlayerId,
      callsign: me?.callsign ?? 'player',
      hp: me?.health ?? 0,
      shield: me?.shield ?? 0,
      position: pos,
      nearestLandmark: world.nearestLandmark?.name ?? nearestLandmarkName(xz),
      activeWeapon: weaponId,
      selectedAbility: me?.ability ?? 'none',
      cpuBudgetUsed: me?.cpuLoad ?? 0,
      cpuBudgetMax: extras.cpuBudgetMax ?? GAME_CPU_BUDGET,
      activePatches: me?.activePatches ?? [],
      hacksCompleted: me?.hacks ?? 0,
      kills: me?.kills ?? 0,
    },
    nearbyEvents: [...(extras.nearbyEvents ?? []), ...eliminations].sort((a, b) => a.timeSec - b.timeSec).slice(-8),
    campusNodes,
    teacherCooldown: extras.teacherCooldown ?? {
      nextTipAvailableAtSec: 0,
      remainingSec: 0,
      unlockedTipCount: 0,
      totalTips: PATCH_TIPS.length,
    },
  };
}

/** Same shape as the game's `NpcDialogueEvent`. */
export interface DialogueEventLike {
  id: string;
  npcId: string;
  npcKey: string;
  npcName: string;
  playerId: string;
  kind: 'greeting' | 'player_speech' | 'npc_speech' | 'hint' | 'quest' | 'end';
  text: string;
  final: boolean;
  t: number;
  grant?: { kind: 'reveal' | 'patch_chip' | 'loot' | 'hint'; payload?: string };
}

let dialogueSeq = 0;

/**
 * Turn an NPC action into a dialogue/HUD event for the game's existing `npc_dialogue`
 * network message. Returns null for actions that have no dialogue (emotes, pings, effects).
 * `npcId` is used for actions that don't carry one (grant_supply, unlock_patch_tip).
 */
export function npcActionToDialogueEvent(
  action: NpcAction,
  ctx: { npcId: string; playerId: string; nowMs?: number },
): DialogueEventLike | null {
  const npcId = 'npcId' in action ? action.npcId : ctx.npcId;
  const persona = getPersona(npcId);
  const base = {
    id: `npcdlg_${Date.now().toString(36)}_${(dialogueSeq++).toString(36)}`,
    npcId,
    npcKey: npcId,
    npcName: persona?.shortName ?? npcId,
    playerId: ctx.playerId,
    final: true,
    t: ctx.nowMs ?? Date.now(),
  };
  switch (action.type) {
    case 'speak':
      return { ...base, kind: 'npc_speech', text: action.text };
    case 'unlock_patch_tip':
      return {
        ...base,
        kind: 'hint',
        text: `${action.title}\n${action.codeSnippet}\n${action.explanation}`,
        grant: { kind: 'patch_chip', payload: action.tipId },
      };
    case 'grant_supply':
      return { ...base, kind: 'npc_speech', text: action.reason, grant: { kind: 'loot', payload: action.item } };
    default:
      return null;
  }
}
