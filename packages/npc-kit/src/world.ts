/**
 * Helpers that turn a `WorldContextSnapshot` into something an NPC can talk about,
 * plus in-game weather presets and a demo snapshot for tests and offline development.
 */

import type { InGameWeather, WorldContextSnapshot } from './contracts.js';
import { CAMPUS_LANDMARKS, compassDirection, distanceXZ } from './campus.js';
import { formatMmSs } from './teacherCurriculum.js';

/** In-game weather presets. The game picks one per match (or per storm phase). */
export const IN_GAME_WEATHER_PRESETS: Readonly<Record<InGameWeather['condition'], InGameWeather>> = {
  sunny_linz: {
    condition: 'sunny_linz',
    temperatureC: 24,
    windKmh: 6,
    visibilityM: 900,
    flavorText: 'Clear skies over the campus. Snipers on the TNF tower are delighted.',
  },
  danube_fog: {
    condition: 'danube_fog',
    temperatureC: 9,
    windKmh: 4,
    visibilityM: 140,
    flavorText: 'Fog rolling up from the Danube. Footsteps carry further than sightlines.',
  },
  afternoon_wind: {
    condition: 'afternoon_wind',
    temperatureC: 17,
    windKmh: 38,
    visibilityM: 650,
    flavorText: 'Gusty afternoon wind across the Science Park lawns. Grenades drift.',
  },
  syntax_storm_amber: {
    condition: 'syntax_storm_amber',
    temperatureC: 14,
    windKmh: 55,
    visibilityM: 260,
    flavorText: 'Amber syntax-storm warning. The sky is throwing compile errors.',
  },
  overcast: {
    condition: 'overcast',
    temperatureC: 12,
    windKmh: 14,
    visibilityM: 500,
    flavorText: 'Grey Linz overcast. Flat light, no shadows to hide in.',
  },
};

const CONDITION_LABEL: Record<InGameWeather['condition'], string> = {
  sunny_linz: 'sunny',
  danube_fog: 'Danube fog',
  afternoon_wind: 'windy',
  syntax_storm_amber: 'amber syntax-storm warning',
  overcast: 'overcast',
};

export function weatherLabel(w: InGameWeather): string {
  return CONDITION_LABEL[w.condition] ?? w.condition;
}

/** One sentence of in-game weather. */
export function weatherSentence(w: InGameWeather): string {
  return `${weatherLabel(w)}, ${Math.round(w.temperatureC)}°C, wind ${Math.round(w.windKmh)} km/h, visibility ${Math.round(w.visibilityM)} m. ${w.flavorText}`;
}

function nearestLandmarkName(xz: [number, number]): string {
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

/** Plain-text world summary for NPC instructions (kept under ~900 chars). */
export function describeWorldForNpc(s: WorldContextSnapshot): string {
  const p = s.player;
  const st = s.storm;
  const playerXZ: [number, number] = [p.position[0], p.position[2]];
  const distToSafe = Math.max(0, distanceXZ(playerXZ, st.safeCenter) - st.safeRadiusM);
  const stormLine = st.shrinking
    ? `Storm phase ${st.phase} is SHRINKING now`
    : `Storm phase ${st.phase} holds, next shrink in ${formatMmSs(st.nextShrinkSec)}`;
  const safeLine = `safe zone centred near ${nearestLandmarkName(st.safeCenter)} (radius ${Math.round(st.safeRadiusM)} m)`;
  const playerStorm = st.playerInStorm
    ? `PLAYER IS IN THE STORM, ${Math.round(distToSafe)} m outside, go ${compassDirection(playerXZ, st.safeCenter)}`
    : 'player is inside the safe zone';
  const events = s.nearbyEvents
    .slice(-4)
    .map((e) => `[${formatMmSs(e.timeSec)}] ${e.type} at ${e.landmark}: ${e.summary}`)
    .join('; ');
  const hacked = s.campusNodes.filter((n) => n.hackedBy).map((n) => `${n.name} (by ${n.hackedBy})`);
  const tc = s.teacherCooldown;
  const teacher =
    tc.unlockedTipCount >= tc.totalTips
      ? 'Prof. Compiler curriculum complete'
      : tc.remainingSec > 0
        ? `Prof. Compiler next tip in ${formatMmSs(tc.remainingSec)}`
        : 'Prof. Compiler tip available now';

  return [
    `Match ${formatMmSs(s.matchTimeSec)} / ${formatMmSs(s.maxMatchSec)}, ${s.aliveCount} alive.`,
    `In-game weather: ${weatherSentence(s.weather)}`,
    `${stormLine}; ${safeLine}; ${playerStorm}.`,
    `Player "${p.callsign}": ${Math.round(p.hp)} HP, ${Math.round(p.shield)} shield, near ${p.nearestLandmark}, weapon ${p.activeWeapon}, ability ${p.selectedAbility}, CPU ${p.cpuBudgetUsed}/${p.cpuBudgetMax}, ${p.activePatches.length} patches active, ${p.hacksCompleted} hacks, ${p.kills} kills.`,
    events ? `Recent nearby: ${events}.` : 'Recent nearby: quiet.',
    hacked.length ? `Hacked nodes: ${hacked.slice(0, 5).join(', ')}.` : 'No campus nodes hacked yet.',
    `${teacher} (${tc.unlockedTipCount}/${tc.totalTips} unlocked).`,
  ].join('\n');
}

/** Trimmed JSON for the `get_world_context` tool result. */
export function compactSnapshotForTool(s: WorldContextSnapshot): Record<string, unknown> {
  return {
    matchTime: formatMmSs(s.matchTimeSec),
    matchRemaining: formatMmSs(Math.max(0, s.maxMatchSec - s.matchTimeSec)),
    aliveCount: s.aliveCount,
    inGameWeather: { ...s.weather, label: weatherLabel(s.weather) },
    storm: {
      ...s.storm,
      nextShrinkIn: formatMmSs(s.storm.nextShrinkSec),
      safeCenterNear: nearestLandmarkName(s.storm.safeCenter),
      directionToSafe: compassDirection([s.player.position[0], s.player.position[2]], s.storm.safeCenter),
    },
    player: s.player,
    nearbyEvents: s.nearbyEvents.slice(-6),
    campusNodes: s.campusNodes.slice(0, 14),
    teacherCooldown: { ...s.teacherCooldown, remaining: formatMmSs(s.teacherCooldown.remainingSec) },
  };
}

type Patch<T> = { [K in keyof T]?: T[K] extends unknown[] ? T[K] : T[K] extends object ? Partial<T[K]> : T[K] };

/** A believable mid-match snapshot for tests, the mock relay and offline development. */
export function createDemoSnapshot(patch: Patch<WorldContextSnapshot> = {}): WorldContextSnapshot {
  const base: WorldContextSnapshot = {
    matchTimeSec: 192,
    maxMatchSec: 480,
    aliveCount: 9,
    weather: IN_GAME_WEATHER_PRESETS.danube_fog,
    storm: {
      phase: 1,
      shrinking: false,
      nextShrinkSec: 38,
      safeCenter: [40, 30],
      safeRadiusM: 190,
      playerInStorm: false,
    },
    player: {
      id: 'player_local',
      callsign: 'rubber_duck',
      hp: 62,
      shield: 25,
      position: [-70, 0, 8],
      nearestLandmark: 'Kepler Gebäude',
      activeWeapon: 'compiler_ar',
      selectedAbility: 'symlink_blink',
      cpuBudgetUsed: 46,
      cpuBudgetMax: 100,
      activePatches: ['blink_reload_on_arrive'],
      hacksCompleted: 1,
      kills: 2,
    },
    nearbyEvents: [
      { timeSec: 171, type: 'gunfight', landmark: 'TNF Turm', summary: 'DMR duel, two players trading shots' },
      { timeSec: 184, type: 'hack', landmark: 'Kepler Gebäude', summary: 'Kepler Plaza Defense turret taken over' },
      { timeSec: 189, type: 'elimination', landmark: 'Mensa', summary: 'null_ptr eliminated by heisenbug' },
    ],
    campusNodes: [
      { id: 'turret_kepler', type: 'turret', name: 'Kepler Plaza Defense', landmark: 'Kepler Gebäude', hackedBy: 'rubber_duck' },
      { id: 'wifi_sp1', type: 'wifi_tower', name: 'SP1 Campus Wi-Fi Array', landmark: 'Science Park' },
      { id: 'server_mensa', type: 'server_crate', name: 'Mensa Server Crate', landmark: 'Mensa' },
      { id: 'tram_altenberger', type: 'tram_grid', name: 'Altenberger Straße Tram Grid', landmark: 'Altenberger Straße Tram Stop' },
    ],
    teacherCooldown: { nextTipAvailableAtSec: 0, remainingSec: 0, unlockedTipCount: 0, totalTips: 6 },
  };
  return {
    ...base,
    ...patch,
    weather: { ...base.weather, ...patch.weather },
    storm: { ...base.storm, ...patch.storm },
    player: { ...base.player, ...patch.player },
    teacherCooldown: { ...base.teacherCooldown, ...patch.teacherCooldown },
    nearbyEvents: patch.nearbyEvents ?? base.nearbyEvents,
    campusNodes: patch.campusNodes ?? base.campusNodes,
  };
}
