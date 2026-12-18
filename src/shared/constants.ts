/**
 * LINZ://ROYALE — tuning constants, palette and schedules.
 * Balance rationale lives in DESIGN.md §Balance. Change numbers here, never inline.
 */
import type {
  AbilityId,
  AbilitySpec,
  HackNodeType,
  LandmarkId,
  MatchDurationPreset,
  StormPhaseSpec,
  WeaponId,
  WeaponSpec,
  LootRarity,
  ArmorTier,
} from './types';

// ───────────────────────────────────────────────────────────── identity

export const GAME_TITLE = 'LINZ://ROYALE';
export const GAME_SUBTITLE = 'JKU Campus · Science Park · Linz';
export const NET_PROTOCOL_VERSION = 1;
export const MAX_PLAYERS = 8;
/** No I / O to keep codes readable aloud and on a projector. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 4;
/** PeerJS ids are namespaced so public-broker collisions are unlikely. */
export const PEER_ID_PREFIX = 'linzroyale-v1-';
export const NAV_DATA_URL = '/assets/map/jku-nav.json';

// ───────────────────────────────────────────────────────────── palette

/**
 * Late-afternoon Linz, ~16:40 in October: low sun from the south-west over the Danube,
 * warm concrete, cool glass, long shadows. The HUD is warm graphite + paper white with a
 * single signal-amber accent; teal is reserved for hacking/intel, red for harm.
 */
export const PALETTE = {
  // world / lighting
  sun: '#FFD7A1',
  sunLow: '#F4B477',
  skyZenith: '#6F93B8',
  skyHorizon: '#E8CBA6',
  haze: '#CDBAA3',
  shadowTint: '#3B4A5C',
  concrete: '#B8B2A8',
  concreteDark: '#7F7A72',
  glass: '#5B7084',
  glassSun: '#E9C38F',
  lawn: '#6C7D46',
  lawnDry: '#9A9358',
  pond: '#3E5A5B',
  asphalt: '#47484A',
  tramRed: '#C8312D',

  // HUD neutrals (tinted warm graphite)
  ink: '#0E1012',
  panel: 'rgba(14, 16, 18, 0.62)',
  panelSolid: '#15181B',
  line: 'rgba(236, 230, 218, 0.16)',
  lineStrong: 'rgba(236, 230, 218, 0.34)',
  paper: '#ECE6DA',
  paperDim: '#A59F94',
  paperFaint: '#6B675F',

  // HUD signals
  signal: '#F2A33A', // primary accent: objective, selection, storm timer
  intel: '#4FB7B0', // hacking, pings, friendly
  harm: '#E5484D', // damage, low health
  storm: '#6C86A8', // the outage: cold cobalt haze outside the safe zone
  headshot: '#FF4D3A',
  health: '#E9E3D5',
  shield: '#5AA9E6',
  stamina: '#D8D1C2',
  cpu: '#C8B560',
  victory: '#F2C14E',

  // ability accents
  swarm: '#4FB7B0',
  forkBomb: '#E8783A',
  kernelShield: '#5AA9E6',
  symlinkBlink: '#C8B560',

  // rarity (loot only)
  common: '#B8B2A8',
  rare: '#4C9BE8',
  epic: '#A884D8',
  legendary: '#E8B64C',
} as const;

export type PaletteKey = keyof typeof PALETTE;

/** Player nameplate / minimap colours, index = PlayerState.colorIndex. */
export const PLAYER_COLORS = [
  '#F2A33A',
  '#4FB7B0',
  '#E5484D',
  '#5AA9E6',
  '#C8B560',
  '#E8783A',
  '#9FC27A',
  '#D98BB0',
] as const;

export const RARITY_COLOR: Record<LootRarity, string> = {
  common: PALETTE.common,
  rare: PALETTE.rare,
  epic: PALETTE.epic,
  legendary: PALETTE.legendary,
};

/** Scene lighting presets for world/ (Astra-Map may override per landmark). */
export const LIGHTING = {
  /** Sun elevation/azimuth in degrees (azimuth 0 = north, clockwise). Low SW sun. */
  sunElevation: 17,
  sunAzimuth: 238,
  sunIntensity: 3.1,
  hemiSky: PALETTE.skyZenith,
  hemiGround: '#6A5F4E',
  hemiIntensity: 0.65,
  fogColor: PALETTE.haze,
  fogNear: 140,
  fogFar: 820,
  exposure: 1.0,
  /** THREE.ACESFilmicToneMapping recommended. */
  toneMapping: 'aces' as const,
} as const;

// ───────────────────────────────────────────────────────────── player tuning

export const PLAYER = {
  maxHealth: 100,
  spawnShield: 50,
  height: 1.78,
  eyeHeight: 1.64,
  crouchEyeHeight: 1.12,
  radius: 0.38,
  walkSpeed: 4.6,
  sprintSpeed: 7.1,
  crouchSpeed: 2.4,
  adsSpeedMul: 0.62,
  slideSpeed: 10.2,
  slideDuration: 0.75,
  slideCooldown: 0.9,
  jumpVelocity: 5.4,
  gravity: 19.6,
  airControl: 0.35,
  staminaDrainPerSec: 0.16,
  staminaRegenPerSec: 0.22,
  staminaSlideCost: 0.2,
  fallDamageMinHeight: 7,
  fallDamagePerMetre: 6,
  baseFov: 78,
  thirdPersonOffset: [0.65, 0.35, 2.8] as const,
  interactRange: 2.6,
} as const;

export const ARMOR_SHIELD: Record<ArmorTier, number> = { 1: 50, 2: 75, 3: 100 };
export const HEAL = {
  medkit: { amount: 100, useTime: 5 },
  shieldCell: { amount: 25, useTime: 2.5 },
} as const;

/** Total live-patch CPU budget. Over budget = "overheated": patches suspend for 6s. */
export const CPU_BUDGET = 100;
export const CPU_OVERHEAT_LOCKOUT = 6;
export const MAX_ACTIVE_PATCHES = 3;

// ───────────────────────────────────────────────────────────── network tuning

export const NET = {
  snapshotHz: 20,
  inputHz: 30,
  interpolationDelayMs: 100,
  pingIntervalMs: 2000,
  disconnectTimeoutMs: 8000,
  countdownSeconds: 5,
} as const;

// ───────────────────────────────────────────────────────────── weapons

/**
 * Effective HP at spawn = 100 health + 50 shield = 150; max = 200 with T3 armor.
 * Target body-shot TTK at 150 EHP: SMG ≈ 0.65s close, AR ≈ 0.73s mid, DMR 4 taps / 0.8s,
 * shotgun one-pump ≤ 6 m with good spread, pistol ≈ 1.0s. Headshots shave ~30%.
 */
export const WEAPONS: Record<WeaponId, WeaponSpec> = {
  compiler_ar: {
    id: 'compiler_ar',
    codename: 'Compiler',
    model: 'SIG 556',
    class: 'ar',
    slot: 0,
    fireModes: ['auto', 'burst'],
    damage: 18,
    headshotMultiplier: 1.75,
    falloffStart: 35,
    falloffEnd: 90,
    minDamageScale: 0.72,
    rpm: 660,
    burstCount: 3,
    pellets: 1,
    magazine: 30,
    reserveMax: 150,
    reloadTime: 2.2,
    reloadEmptyTime: 2.8,
    spreadHip: 2.4,
    spreadAds: 0.35,
    spreadMove: 1.6,
    spreadPerShot: 0.32,
    spreadMax: 5.5,
    spreadRecovery: 9,
    recoilPitch: 0.55,
    recoilYaw: 0.22,
    adsFov: 56,
    adsTime: 0.24,
    muzzleVelocity: Infinity,
    mobility: 0.97,
    equipTime: 0.45,
    flavor: 'Turns intent into output. Reliable at every range that matters.',
    modelKey: 'weapon_compiler_ar',
    soundKey: 'shot_ar',
  },
  race_smg: {
    id: 'race_smg',
    codename: 'RaceCondition',
    model: 'MP9',
    class: 'smg',
    slot: 0,
    fireModes: ['auto'],
    damage: 13,
    headshotMultiplier: 1.5,
    falloffStart: 12,
    falloffEnd: 38,
    minDamageScale: 0.55,
    rpm: 950,
    pellets: 1,
    magazine: 30,
    reserveMax: 180,
    reloadTime: 1.8,
    reloadEmptyTime: 2.2,
    spreadHip: 2.0,
    spreadAds: 0.7,
    spreadMove: 0.8,
    spreadPerShot: 0.22,
    spreadMax: 5,
    spreadRecovery: 12,
    recoilPitch: 0.32,
    recoilYaw: 0.3,
    adsFov: 66,
    adsTime: 0.16,
    muzzleVelocity: Infinity,
    mobility: 1.08,
    equipTime: 0.32,
    flavor: 'Whoever writes first wins. Lethal through a doorway, wild past 30 m.',
    modelKey: 'weapon_race_smg',
    soundKey: 'shot_smg',
  },
  stacktrace_dmr: {
    id: 'stacktrace_dmr',
    codename: 'StackTrace',
    model: 'M14 EBR',
    class: 'dmr',
    slot: 1,
    fireModes: ['semi'],
    damage: 42,
    headshotMultiplier: 2.0,
    falloffStart: 70,
    falloffEnd: 160,
    minDamageScale: 0.8,
    rpm: 300,
    pellets: 1,
    magazine: 15,
    reserveMax: 60,
    reloadTime: 2.6,
    reloadEmptyTime: 3.1,
    spreadHip: 3.4,
    spreadAds: 0.05,
    spreadMove: 2.4,
    spreadPerShot: 0.9,
    spreadMax: 6,
    spreadRecovery: 7,
    recoilPitch: 1.6,
    recoilYaw: 0.35,
    adsFov: 30,
    adsTime: 0.32,
    muzzleVelocity: 840,
    mobility: 0.92,
    equipTime: 0.6,
    flavor: 'Follows the error to its source. Two to the head across the pond.',
    modelKey: 'weapon_stacktrace_dmr',
    soundKey: 'shot_dmr',
  },
  gc_shotgun: {
    id: 'gc_shotgun',
    codename: 'GarbageCollector',
    model: 'M870',
    class: 'shotgun',
    slot: 1,
    fireModes: ['pump'],
    damage: 11,
    headshotMultiplier: 1.5,
    falloffStart: 6,
    falloffEnd: 18,
    minDamageScale: 0.25,
    rpm: 70,
    pellets: 9,
    magazine: 6,
    reserveMax: 30,
    reloadTime: 2.9,
    reloadEmptyTime: 3.4,
    spreadHip: 5.2,
    spreadAds: 3.8,
    spreadMove: 0.6,
    spreadPerShot: 0,
    spreadMax: 6,
    spreadRecovery: 20,
    recoilPitch: 3.2,
    recoilYaw: 0.6,
    adsFov: 68,
    adsTime: 0.2,
    muzzleVelocity: Infinity,
    mobility: 0.96,
    equipTime: 0.5,
    flavor: 'Frees everything still referenced in the room.',
    modelKey: 'weapon_gc_shotgun',
    soundKey: 'shot_shotgun',
  },
  hotfix_pistol: {
    id: 'hotfix_pistol',
    codename: 'Hotfix',
    model: 'P226',
    class: 'pistol',
    slot: 2,
    fireModes: ['semi'],
    damage: 22,
    headshotMultiplier: 1.8,
    falloffStart: 15,
    falloffEnd: 45,
    minDamageScale: 0.6,
    rpm: 400,
    pellets: 1,
    magazine: 15,
    reserveMax: 60,
    reloadTime: 1.5,
    reloadEmptyTime: 1.8,
    spreadHip: 1.6,
    spreadAds: 0.4,
    spreadMove: 0.7,
    spreadPerShot: 0.6,
    spreadMax: 4,
    spreadRecovery: 14,
    recoilPitch: 1.1,
    recoilYaw: 0.25,
    adsFov: 70,
    adsTime: 0.14,
    muzzleVelocity: Infinity,
    mobility: 1.05,
    equipTime: 0.25,
    flavor: 'Shipped on Friday. Works until it doesn’t — you spawn with it.',
    modelKey: 'weapon_hotfix_pistol',
    soundKey: 'shot_pistol',
  },
};

export const WEAPON_ORDER: WeaponId[] = ['compiler_ar', 'race_smg', 'stacktrace_dmr', 'gc_shotgun', 'hotfix_pistol'];
export const STARTING_WEAPON: WeaponId = 'hotfix_pistol';

/** Damage per pellet after range falloff (no headshot multiplier). */
export function damageAtRange(spec: WeaponSpec, distance: number): number {
  if (distance <= spec.falloffStart) return spec.damage;
  if (distance >= spec.falloffEnd) return spec.damage * spec.minDamageScale;
  const k = (distance - spec.falloffStart) / (spec.falloffEnd - spec.falloffStart);
  return spec.damage * (1 - k * (1 - spec.minDamageScale));
}

export function fireIntervalMs(spec: WeaponSpec): number {
  return 60_000 / spec.rpm;
}

// ───────────────────────────────────────────────────────────── abilities

export const ABILITIES: Record<AbilityId, AbilitySpec> = {
  swarm: {
    id: 'swarm',
    name: 'SWARM.EXE',
    role: 'Recon',
    tagline: 'Spawn agents. Let them find people.',
    description:
      'Launch micro-drone agents that sweep the area ahead. Every enemy they find is revealed on your minimap and outlined through walls.',
    cooldown: 25,
    duration: 6,
    charges: 1,
    castTime: 0.3,
    hooks: ['onCast', 'onTargetFound', 'onExpire'],
    params: [
      { key: 'drones', label: 'Agents', value: 3, min: 1, max: 6, unit: '', cpuPerStep: 8, step: 1 },
      { key: 'radius', label: 'Sweep radius', value: 40, min: 20, max: 80, unit: 'm', cpuPerStep: 4, step: 5 },
      { key: 'reveal', label: 'Reveal time', value: 4, min: 2, max: 8, unit: 's', cpuPerStep: 6, step: 1 },
    ],
    starterPatch: `// SWARM.EXE · onTargetFound
// Agents ping your squad and mark the closest target longer.
on('targetFound', (target) => {
  reveal(target, 4);
  if (target.distance < 25) mark(target, 'priority');
});`,
    accent: 'swarm',
    glyph: 'SW',
  },
  fork_bomb: {
    id: 'fork_bomb',
    name: 'FORK_BOMB',
    role: 'Assault',
    tagline: 'One process becomes three.',
    description:
      'Throw a charge that splits into child charges on impact. Each fork detonates after a short fuse, flushing enemies out of cover.',
    cooldown: 20,
    duration: 1.4,
    charges: 1,
    castTime: 0.4,
    hooks: ['onCast', 'onHit', 'onExpire'],
    params: [
      { key: 'forks', label: 'Forks', value: 3, min: 1, max: 5, unit: '', cpuPerStep: 10, step: 1 },
      { key: 'blastRadius', label: 'Blast radius', value: 5, min: 3, max: 8, unit: 'm', cpuPerStep: 6, step: 0.5 },
      { key: 'fuse', label: 'Fuse', value: 1.2, min: 0.6, max: 2.4, unit: 's', cpuPerStep: -3, step: 0.2 },
    ],
    starterPatch: `// FORK_BOMB · onHit
// Split wider when thrown at a wall, tighter on the floor.
on('hit', (surface) => {
  fork(surface.isWall ? 3 : 2, { spread: surface.isWall ? 4 : 2 });
});`,
    accent: 'forkBomb',
    glyph: 'FB',
  },
  kernel_shield: {
    id: 'kernel_shield',
    name: 'KERNEL_SHIELD',
    role: 'Defense',
    tagline: 'Ring 0. Nothing gets through.',
    description:
      'Deploy a protected-mode dome that blocks incoming fire. Teammates and you can shoot out; it collapses when its integrity runs out.',
    cooldown: 30,
    duration: 7,
    charges: 1,
    castTime: 0.5,
    hooks: ['onCast', 'onDamageTaken', 'onExpire'],
    params: [
      { key: 'radius', label: 'Dome radius', value: 4.5, min: 3, max: 7, unit: 'm', cpuPerStep: 6, step: 0.5 },
      { key: 'integrity', label: 'Integrity', value: 450, min: 200, max: 800, unit: 'hp', cpuPerStep: 5, step: 50 },
      { key: 'duration', label: 'Duration', value: 7, min: 4, max: 12, unit: 's', cpuPerStep: 6, step: 1 },
    ],
    starterPatch: `// KERNEL_SHIELD · onDamageTaken
// Convert blocked damage into shield regen for whoever is inside.
on('damageTaken', (hit) => {
  regenShield(inside(), hit.amount * 0.15);
});`,
    accent: 'kernelShield',
    glyph: 'KS',
  },
  symlink_blink: {
    id: 'symlink_blink',
    name: 'SYMLINK_BLINK',
    role: 'Mobility',
    tagline: 'Be in two places. Choose later.',
    description:
      'Blink forward along your aim and leave a link behind. Press again within the window to snap back to where you were.',
    cooldown: 12,
    duration: 4,
    charges: 2,
    castTime: 0,
    hooks: ['onCast', 'onArrive', 'onExpire'],
    params: [
      { key: 'distance', label: 'Blink distance', value: 12, min: 6, max: 20, unit: 'm', cpuPerStep: 5, step: 1 },
      { key: 'linkWindow', label: 'Return window', value: 4, min: 2, max: 8, unit: 's', cpuPerStep: 4, step: 1 },
      { key: 'charges', label: 'Charges', value: 2, min: 1, max: 3, unit: '', cpuPerStep: 18, step: 1 },
    ],
    starterPatch: `// SYMLINK_BLINK · onArrive
// Reload for free when you land behind cover.
on('arrive', (me) => {
  if (me.inCover) reload(me.weapon);
});`,
    accent: 'symlinkBlink',
    glyph: 'SL',
  },
};

export const ABILITY_ORDER: AbilityId[] = ['swarm', 'fork_bomb', 'kernel_shield', 'symlink_blink'];

// ───────────────────────────────────────────────────────────── hacking

export interface HackNodeSpec {
  type: HackNodeType;
  label: string;
  verb: string;
  hackTime: number;
  radius: number;
  effectRadius: number;
  /** Seconds the owner keeps the effect before it reboots. */
  effectDuration: number;
  cooldown: number;
  effect: string;
}

export const HACK_NODES: Record<HackNodeType, HackNodeSpec> = {
  wifi_tower: {
    type: 'wifi_tower',
    label: 'JKU Wi-Fi Tower',
    verb: 'Hack',
    hackTime: 3.5,
    radius: 2.5,
    effectRadius: 90,
    effectDuration: 8,
    cooldown: 45,
    effect: 'Reveals every device on the network inside 90 m for 8 s.',
  },
  turret: {
    type: 'turret',
    label: 'Security Turret',
    verb: 'Take over',
    hackTime: 4.5,
    radius: 2.2,
    effectRadius: 35,
    effectDuration: 25,
    cooldown: 60,
    effect: 'Turret fights for you for 25 s (8 dmg / 0.25 s).',
  },
  tram_grid: {
    type: 'tram_grid',
    label: 'Linz AG Tram Grid',
    verb: 'Overload',
    hackTime: 5,
    radius: 3,
    effectRadius: 18,
    effectDuration: 3,
    cooldown: 75,
    effect: 'Arcs the overhead line: 45 dmg + slow to anyone near the tracks.',
  },
  server_crate: {
    type: 'server_crate',
    label: 'Science Park Server Crate',
    verb: 'Decrypt',
    hackTime: 6,
    radius: 2,
    effectRadius: 0,
    effectDuration: 0,
    cooldown: 999,
    effect: 'Drops epic loot and a patch chip. Loud — everyone within 60 m hears it.',
  },
};

// ───────────────────────────────────────────────────────────── storm / pacing

/** Standard: 480 s total. Final stage closes to zero by the hard end. */
export const STORM_STANDARD: StormPhaseSpec[] = [
  { index: 0, holdTime: 60, shrinkTime: 60, radiusScale: 0.62, dps: 2, label: 'Build 1 · Deploy window' },
  { index: 1, holdTime: 45, shrinkTime: 50, radiusScale: 0.55, dps: 4, label: 'Build 2 · Integration' },
  { index: 2, holdTime: 40, shrinkTime: 45, radiusScale: 0.5, dps: 7, label: 'Build 3 · Code freeze' },
  { index: 3, holdTime: 30, shrinkTime: 40, radiusScale: 0.38, dps: 11, label: 'Build 4 · Release' },
];

/** Demo: 240 s total for live stage demos. */
export const STORM_DEMO: StormPhaseSpec[] = [
  { index: 0, holdTime: 30, shrinkTime: 30, radiusScale: 0.6, dps: 3, label: 'Build 1 · Deploy window' },
  { index: 1, holdTime: 22, shrinkTime: 25, radiusScale: 0.52, dps: 6, label: 'Build 2 · Integration' },
  { index: 2, holdTime: 18, shrinkTime: 22, radiusScale: 0.48, dps: 9, label: 'Build 3 · Code freeze' },
  { index: 3, holdTime: 15, shrinkTime: 20, radiusScale: 0.35, dps: 14, label: 'Build 4 · Release' },
];

export const MATCH_DURATION: Record<MatchDurationPreset, number> = { demo: 240, standard: 480 };
export const STORM_SCHEDULE: Record<MatchDurationPreset, StormPhaseSpec[]> = {
  demo: STORM_DEMO,
  standard: STORM_STANDARD,
};
/** Final collapse DPS after the last scheduled phase (sudden death). */
export const STORM_FINAL_DPS = 20;
/** Initial safe radius as a fraction of the playable bounds' half-diagonal. */
export const STORM_INITIAL_RADIUS_FRACTION = 0.92;

export function stormScheduleLength(phases: StormPhaseSpec[]): number {
  return phases.reduce((s, p) => s + p.holdTime + p.shrinkTime, 0);
}

// ───────────────────────────────────────────────────────────── landmarks for compass

/** Landmarks always shown on the compass, in priority order (others hidden to avoid clutter). */
export const COMPASS_LANDMARKS: Array<{ id: LandmarkId; short: string }> = [
  { id: 'science-park-2', short: 'SCI PARK' },
  { id: 'kepler-building', short: 'KEPLER' },
  { id: 'tnf-tower', short: 'TNF' },
  { id: 'jku-teich', short: 'POND' },
  { id: 'mensa', short: 'MENSA' },
];

// ───────────────────────────────────────────────────────────── bots

export const BOT_CALLSIGNS = [
  'segfault',
  'null_ptr',
  'heisenbug',
  'off_by_one',
  'deadlock',
  'rubber_duck',
  'tabs_v_spaces',
  'leaky_abstraction',
  'git_blame',
  'yak_shaver',
] as const;

export const DEFAULT_SETTINGS = {
  duration: 'standard' as MatchDurationPreset,
  botFill: 5,
};
