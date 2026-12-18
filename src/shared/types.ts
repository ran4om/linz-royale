/**
 * LINZ://ROYALE — canonical contracts.
 *
 * Every module (world, assets, game, net, scripting, hacking, npc, ui) speaks these types.
 * Add fields as optional when extending; never rename without updating DESIGN.md.
 *
 * World convention (matches three.js):
 *   +X = east, +Y = up, +Z = south. 1 unit = 1 metre.
 *   Origin (0,0,0) sits at `NavData.origin` (lat/lon) on the JKU campus, ground level.
 *   Yaw 0 looks toward -Z (north); positive yaw turns toward -X (west), as in three.js.
 *   Compass bearing (deg) = ((-yaw * 180/PI) % 360 + 360) % 360  -> 0 = N, 90 = E.
 */

// ───────────────────────────────────────────────────────────── primitives

/** [x, y, z] metres. Tuples keep JSON and network payloads compact. */
export type Vec3 = [number, number, number];
/** [x, z] metres on the ground plane (minimap / footprints). */
export type Vec2 = [number, number];
/** Hex colour string, e.g. "#e8a33d". */
export type HexColor = `#${string}`;

export type PlayerId = string;
export type RoomCode = string; // 4 letters, A–Z without I/O, e.g. "KEPL"
export type Millis = number;
export type Seconds = number;

// ───────────────────────────────────────────────────────────── ids

export type AbilityId = 'swarm' | 'fork_bomb' | 'kernel_shield' | 'symlink_blink';
export type WeaponId = 'compiler_ar' | 'race_smg' | 'stacktrace_dmr' | 'gc_shotgun' | 'hotfix_pistol';
export type HackNodeType = 'wifi_tower' | 'turret' | 'tram_grid' | 'server_crate';
export type MatchPhase = 'lobby' | 'countdown' | 'playing' | 'victory' | 'eliminated';
export type FireMode = 'auto' | 'burst' | 'semi' | 'pump';
export type WeaponClass = 'ar' | 'smg' | 'dmr' | 'shotgun' | 'pistol';
export type WeaponSlot = 0 | 1 | 2; // keys 1 / 2 / 3
export type CameraMode = 'first' | 'third';
export type MatchDurationPreset = 'demo' | 'standard';
export type LandmarkId =
  | 'science-park-1'
  | 'science-park-2'
  | 'science-park-3'
  | 'science-park-4'
  | 'science-park-5'
  | 'kepler-building'
  | 'tnf-tower'
  | 'learning-center'
  | 'mensa'
  | 'jku-teich'
  | (string & {});

// ───────────────────────────────────────────────────────────── weapons

export interface WeaponSpec {
  id: WeaponId;
  /** Programmer codename shown big in HUD, e.g. "Compiler". */
  codename: string;
  /** Real-world reference model, shown small, e.g. "SIG 556". */
  model: string;
  class: WeaponClass;
  slot: WeaponSlot;
  fireModes: FireMode[];
  /** Body-shot damage per pellet/bullet at close range. */
  damage: number;
  headshotMultiplier: number;
  /** Damage scaling: full until falloffStart, linear to `minDamageScale` at falloffEnd. */
  falloffStart: number;
  falloffEnd: number;
  minDamageScale: number;
  /** Rounds per minute. */
  rpm: number;
  /** Bullets per burst (burst mode only). */
  burstCount?: number;
  pellets: number;
  magazine: number;
  reserveMax: number;
  reloadTime: Seconds;
  /** Full-empty reload (chamber empty). */
  reloadEmptyTime: Seconds;
  /** Spread cone half-angles in degrees. */
  spreadHip: number;
  spreadAds: number;
  spreadMove: number;
  /** Added spread per shot, recovered at `spreadRecovery` deg/s. */
  spreadPerShot: number;
  spreadMax: number;
  spreadRecovery: number;
  /** Camera kick per shot in degrees (pitch up, yaw random ±). */
  recoilPitch: number;
  recoilYaw: number;
  adsFov: number;
  adsTime: Seconds;
  /** m/s; hitscan when Infinity. */
  muzzleVelocity: number;
  /** Movement speed multiplier while equipped. */
  mobility: number;
  equipTime: Seconds;
  /** Short flavour line for lobby/loot cards. */
  flavor: string;
  /** Key into the assets module's model registry (Astra-Assets). */
  modelKey: string;
  /** Audio cue key, see DESIGN.md §Sound. */
  soundKey: string;
}

// ───────────────────────────────────────────────────────────── abilities & scripting

/** Named moments an ability exposes to the Patch Deck (live code patching). */
export type AbilityHookPoint =
  | 'onCast'
  | 'onTick'
  | 'onHit'
  | 'onExpire'
  | 'onDamageTaken'
  | 'onTargetFound'
  | 'onArrive';

/** A tunable parameter a patch may change, with legal bounds. */
export interface AbilityParam {
  key: string;
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  /** CPU cost per +1 step above default (negative steps refund). */
  cpuPerStep: number;
  step: number;
}

export interface AbilitySpec {
  id: AbilityId;
  /** Display name, e.g. "SWARM.EXE". */
  name: string;
  /** Role label for the lobby picker, e.g. "Recon". */
  role: string;
  tagline: string;
  description: string;
  cooldown: Seconds;
  duration: Seconds;
  /** Charges held at once. */
  charges: number;
  /** Seconds to cast (0 = instant). */
  castTime: Seconds;
  hooks: AbilityHookPoint[];
  params: AbilityParam[];
  /** Default patch source preloaded in the Patch Deck. */
  starterPatch: string;
  /** Accent token key from PALETTE used for this class's UI. */
  accent: import('./constants').PaletteKey;
  /** Single-letter or glyph mark used in compact UI (2 chars max). */
  glyph: string;
}

/** Numeric modifiers a compiled patch applies. Multipliers default to 1, adds to 0. */
export interface PatchEffectModifiers {
  damageMul?: number;
  fireRateMul?: number;
  reloadMul?: number;
  spreadMul?: number;
  moveSpeedMul?: number;
  abilityCooldownMul?: number;
  abilityDurationMul?: number;
  abilityRadiusMul?: number;
  shieldRegenPerSec?: number;
  healthRegenPerSec?: number;
  hackSpeedMul?: number;
  /** Revealing nearby enemies on the minimap every N seconds (0 = off). */
  pingIntervalSec?: number;
  /** Extra ability-specific param overrides keyed by AbilityParam.key. */
  abilityParams?: Record<string, number>;
}

export type PatchStatus = 'draft' | 'compiling' | 'active' | 'error' | 'overheated' | 'reverted';

export interface PatchDiagnostic {
  line: number;
  column?: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

/** A player-authored live code patch (Patch Deck, key C). */
export interface PatchProgram {
  id: string;
  ownerId: PlayerId;
  /** Hook the patch binds to, or 'passive' for always-on stat patches. */
  target: AbilityHookPoint | 'passive';
  abilityId?: AbilityId;
  title: string;
  source: string;
  status: PatchStatus;
  /** CPU load 0–100 this patch costs while active. Sum across patches must stay ≤ 100. */
  cpuCost: number;
  modifiers: PatchEffectModifiers;
  diagnostics: PatchDiagnostic[];
  compiledAt?: Millis;
  /** Auto-revert time if the patch is time-limited. */
  expiresAt?: Millis;
}

// ───────────────────────────────────────────────────────────── players & combat

export interface WeaponInventoryEntry {
  weaponId: WeaponId;
  ammoInMag: number;
  ammoReserve: number;
  fireMode: FireMode;
}

/** Authoritative per-player state (host simulates; local player predicts). */
export interface PlayerState {
  id: PlayerId;
  callsign: string;
  isBot: boolean;
  isLocal: boolean;
  /** Team/colour index (0–7) for nameplates and minimap. */
  colorIndex: number;
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  pitch: number;
  health: number; // 0–100
  maxHealth: number;
  shield: number; // 0–shieldMax (armor)
  shieldMax: number; // 0 | 50 | 75 | 100 depending on armor tier
  stamina: number; // 0–1
  alive: boolean;
  crouching: boolean;
  sliding: boolean;
  sprinting: boolean;
  ads: boolean;
  grounded: boolean;
  cameraMode: CameraMode;
  ability: AbilityId;
  abilityCooldownLeft: Seconds;
  abilityCharges: number;
  abilityActiveUntil?: Millis;
  weapons: [WeaponInventoryEntry | null, WeaponInventoryEntry | null, WeaponInventoryEntry | null];
  activeSlot: WeaponSlot;
  reloading: boolean;
  reloadEndsAt?: Millis;
  /** Total CPU load from active patches (0–100). */
  cpuLoad: number;
  activePatches: string[]; // PatchProgram ids
  kills: number;
  damageDealt: number;
  hacks: number;
  patchesCompiled: number;
  spawnedAt: Millis;
  eliminatedAt?: Millis;
  eliminatedBy?: PlayerId;
  placement?: number;
  /** Marked (visible to all) until this time — from Wi-Fi hacks / SWARM pings. */
  revealedUntil?: Millis;
}

/** Compact remote-player state for interpolation (sent ~20 Hz). */
export interface RemotePlayerSnapshot {
  id: PlayerId;
  t: Millis; // host clock
  p: Vec3;
  v: Vec3;
  yaw: number;
  pitch: number;
  hp: number;
  sh: number;
  alive: boolean;
  /** Bit flags: 1 crouch, 2 slide, 4 sprint, 8 ads, 16 reloading, 32 firing, 64 grounded, 128 shielded */
  flags: number;
  weapon: WeaponId | null;
  ability: AbilityId;
  /** Ability visually active (shield dome, swarm drones, etc.). */
  abilityActive: boolean;
}

export interface ProjectileState {
  id: string;
  ownerId: PlayerId;
  kind: 'bullet' | 'fork_bomb' | 'swarm_drone' | 'turret_round' | 'tracer';
  weaponId?: WeaponId;
  position: Vec3;
  velocity: Vec3;
  spawnedAt: Millis;
  /** Lifetime in ms before auto-despawn. */
  ttl: Millis;
  damage: number;
  radius?: number; // explosive radius
}

export interface HitEvent {
  shooterId: PlayerId;
  targetId: PlayerId;
  weaponId?: WeaponId;
  abilityId?: AbilityId;
  damage: number;
  headshot: boolean;
  shieldBroken: boolean;
  killed: boolean;
  /** World position of the impact (for floating damage numbers). */
  point: Vec3;
  /** Shooter origin (for directional damage indicator). */
  from: Vec3;
  t: Millis;
}

export type KillCause =
  | { kind: 'weapon'; weaponId: WeaponId; headshot: boolean; distance: number }
  | { kind: 'ability'; abilityId: AbilityId }
  | { kind: 'hack'; nodeType: HackNodeType }
  | { kind: 'storm' }
  | { kind: 'fall' };

export interface KillFeedEntry {
  id: string;
  t: Millis;
  killerId?: PlayerId;
  killerName?: string;
  victimId: PlayerId;
  victimName: string;
  cause: KillCause;
  /** Highlight when the local player is involved. */
  involvesLocal?: boolean;
}

// ───────────────────────────────────────────────────────────── loot

export type LootKind = 'weapon' | 'ammo' | 'shield_cell' | 'medkit' | 'armor' | 'patch_chip';
export type LootRarity = 'common' | 'rare' | 'epic' | 'legendary';
export type ArmorTier = 1 | 2 | 3;

export interface LootItem {
  id: string;
  kind: LootKind;
  rarity: LootRarity;
  position: Vec3;
  weaponId?: WeaponId;
  ammoClass?: WeaponClass;
  amount: number;
  armorTier?: ArmorTier;
  /** For patch_chip: preloaded patch template id. */
  patchTemplate?: string;
  /** Display label, e.g. "StackTrace DMR", "Shield Cell ×2". */
  label: string;
  takenBy?: PlayerId;
}

// ───────────────────────────────────────────────────────────── hacking

export type HackNodeState = 'idle' | 'hacking' | 'owned' | 'cooldown' | 'disabled';

export interface HackNode {
  id: string;
  type: HackNodeType;
  /** Diegetic label: "JKU Wi-Fi Tower — Science Park 3". */
  name: string;
  position: Vec3;
  /** Interaction radius (m). */
  radius: number;
  /** Seconds of uninterrupted hold [E] to capture. */
  hackTime: Seconds;
  state: HackNodeState;
  ownerId?: PlayerId;
  progress: number; // 0–1 while hacking
  hackerId?: PlayerId;
  cooldownUntil?: Millis;
  /** Effect radius once owned (reveal / turret range / tram power area). */
  effectRadius: number;
  landmark?: LandmarkId;
}

// ───────────────────────────────────────────────────────────── storm

export interface StormPhaseSpec {
  index: number;
  /** Seconds the circle holds still before closing ("deploy window"). */
  holdTime: Seconds;
  /** Seconds to shrink to the next circle. */
  shrinkTime: Seconds;
  /** Fraction of the previous radius the next circle keeps. */
  radiusScale: number;
  /** Damage per second outside the safe zone during this phase. */
  dps: number;
  label: string;
}

export interface StormState {
  phaseIndex: number; // −1 before first phase
  stage: 'hold' | 'shrink' | 'final';
  /** Current (closing) circle. */
  center: Vec2;
  radius: number;
  /** Next safe circle. */
  targetCenter: Vec2;
  targetRadius: number;
  /** Host clock time the current stage ends. */
  stageEndsAt: Millis;
  dps: number;
  matchEndsAt: Millis;
}

// ───────────────────────────────────────────────────────────── map / nav (jku-nav.json)
//
// Mirrors the file Astra-Map's tools/map-builder emits. Positions are flat x/y/z (metres,
// world convention above). `landmark` fields on spawns/nodes are the landmark's display NAME
// (e.g. "Science Park 1"), not its id. Use helpers in src/shared/nav.ts to convert.

export interface NavLandmark {
  id: LandmarkId; // "science-park-1", "kepler-building", "tnf-tower", "jku-teich", "mensa", ...
  name: string; // "Science Park 1"
  x: number;
  y: number;
  z: number;
  /** Rough footprint radius in metres. */
  radius: number;
}

/** Axis-aligned box collider with the source footprint polygon ([x, z] pairs) for minimap drawing. */
export interface NavCollider {
  id: string;
  kind: 'building' | 'wall' | 'prop' | 'tree' | 'vehicle' | 'terrain' | (string & {});
  name: string;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  polygon?: Vec2[];
}

export interface NavWaterZone {
  id: string;
  name: string; // "JKU Teich"
  polygon: Vec2[];
  /** Water surface height. */
  y: number;
}

export interface NavSpawnPoint {
  x: number;
  y: number;
  z: number;
  landmark?: string;
}

export interface NavLootSpawn {
  x: number;
  y: number;
  z: number;
  tier: LootRarity;
}

export interface NavHackNode {
  id: string;
  type: HackNodeType;
  name: string; // "SP1 Campus Wi-Fi Array"
  x: number;
  y: number;
  z: number;
  landmark?: string;
}

export interface NavNpcSpawn {
  /** Also the personality key for Alex's Realtime NPC bridge, e.g. "prof_compiler". */
  id: string;
  role: 'teacher' | 'engineer' | (string & {});
  name: string; // "Prof. Dr. Compiler"
  x: number;
  y: number;
  z: number;
  landmark?: string;
}

/** Schema of `public/assets/map/jku-nav.json`. */
export interface NavData {
  origin: { lat: number; lon: number };
  /** Playable bounds in world metres. */
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  landmarks: NavLandmark[];
  colliders: NavCollider[];
  waterZones: NavWaterZone[];
  spawnPoints: NavSpawnPoint[];
  lootSpawns: NavLootSpawn[];
  hackNodes: NavHackNode[];
  npcSpawns: NavNpcSpawn[];
}

// ───────────────────────────────────────────────────────────── NPC bridge

export interface NpcDialogueEvent {
  id: string;
  npcId: string;
  npcKey: string;
  npcName: string;
  playerId: PlayerId;
  kind: 'greeting' | 'player_speech' | 'npc_speech' | 'hint' | 'quest' | 'end';
  text: string;
  /** Streaming partial transcript; final=false while the Realtime API is still speaking. */
  final: boolean;
  t: Millis;
  /** Optional gameplay side-effect the NPC grants (e.g. reveal, patch chip). */
  grant?: { kind: 'reveal' | 'patch_chip' | 'loot' | 'hint'; payload?: string };
}

/** Read-only world digest for Alex's NPC bridge and for the HUD. Built once per frame/tick. */
export interface GameWorldSnapshot {
  t: Millis;
  phase: MatchPhase;
  roomCode?: RoomCode;
  localPlayerId: PlayerId;
  players: PlayerState[];
  aliveCount: number;
  totalPlayers: number;
  storm: StormState | null;
  hackNodes: HackNode[];
  loot: LootItem[];
  projectiles: ProjectileState[];
  killFeed: KillFeedEntry[];
  /** Nearest landmark to the local player (for NPC context and compass). */
  nearestLandmark?: { id: LandmarkId; name: string; distance: number };
  /** Elapsed / remaining match time. */
  elapsed: Seconds;
  remaining: Seconds;
}

// ───────────────────────────────────────────────────────────── lobby & networking

export interface LobbyPlayer {
  id: PlayerId;
  callsign: string;
  ability: AbilityId;
  ready: boolean;
  isHost: boolean;
  isBot: boolean;
  /** Round-trip ms to host (undefined for host itself). */
  ping?: number;
  colorIndex: number;
}

export type ConnectionStatus = 'offline' | 'connecting' | 'host' | 'connected' | 'reconnecting' | 'error';

export interface MatchSettings {
  duration: MatchDurationPreset;
  /** Number of bots to fill (0–7); total players capped at MAX_PLAYERS. */
  botFill: number;
  seed: number;
}

export interface RoomLobbyState {
  code: RoomCode;
  hostId: PlayerId;
  players: LobbyPlayer[];
  settings: MatchSettings;
  status: ConnectionStatus;
  /** Which transport is carrying signaling. */
  transport: 'peerjs' | 'local-sse' | 'solo';
  joinUrl: string;
  createdAt: Millis;
  error?: string;
}

/** Envelope for the local Vite `/api/signal` fallback. */
export interface SignalEnvelope {
  room: RoomCode;
  from: PlayerId;
  to?: PlayerId;
  kind: 'offer' | 'answer' | 'ice' | 'hello' | 'bye';
  payload?: unknown;
}

/** Client → host input, sent every frame (or batched at 30 Hz). */
export interface PlayerInputFrame {
  seq: number;
  t: Millis;
  move: Vec2; // x = strafe right, y(z) = forward
  yaw: number;
  pitch: number;
  /** Bit flags: 1 jump, 2 crouch, 4 sprint, 8 fire, 16 ads, 32 reload, 64 interact, 128 ability */
  buttons: number;
  slot: WeaponSlot;
}

/** All WebRTC host <-> client messages. Discriminated on `type`. */
export type NetworkMessage =
  // handshake & lobby
  | { type: 'hello'; playerId: PlayerId; callsign: string; ability: AbilityId; version: number }
  | { type: 'welcome'; playerId: PlayerId; lobby: RoomLobbyState; hostTime: Millis }
  | { type: 'lobby'; lobby: RoomLobbyState }
  | { type: 'lobby_update'; callsign?: string; ability?: AbilityId; ready?: boolean }
  | { type: 'kick'; reason: string }
  | { type: 'ping'; t: Millis }
  | { type: 'pong'; t: Millis; hostTime: Millis }
  // match lifecycle
  | { type: 'match_start'; settings: MatchSettings; startsAt: Millis; players: PlayerState[]; loot: LootItem[]; hackNodes: HackNode[] }
  | { type: 'match_end'; winnerId: PlayerId | null; placements: Array<{ id: PlayerId; placement: number }> }
  // gameplay (client -> host)
  | { type: 'input'; frame: PlayerInputFrame }
  | { type: 'fire'; weaponId: WeaponId; origin: Vec3; dir: Vec3; t: Millis; seed: number }
  | { type: 'ability_cast'; abilityId: AbilityId; target?: Vec3; t: Millis }
  | { type: 'pickup'; lootId: string }
  | { type: 'hack_start'; nodeId: string }
  | { type: 'hack_cancel'; nodeId: string }
  | { type: 'patch_apply'; patch: PatchProgram }
  | { type: 'patch_revert'; patchId: string }
  | { type: 'npc_talk'; npcId: string; text?: string }
  // gameplay (host -> clients)
  | { type: 'snapshot'; t: Millis; players: RemotePlayerSnapshot[]; storm: StormState | null; alive: number }
  | { type: 'state'; player: PlayerState }
  | { type: 'hit'; hit: HitEvent }
  | { type: 'projectile'; projectile: ProjectileState }
  | { type: 'loot_update'; loot: LootItem[]; removed?: string[] }
  | { type: 'hack_update'; node: HackNode }
  | { type: 'killfeed'; entry: KillFeedEntry }
  | { type: 'npc_dialogue'; event: NpcDialogueEvent }
  | { type: 'toast'; toast: ToastMessage };

export type NetworkMessageType = NetworkMessage['type'];

// ───────────────────────────────────────────────────────────── UI-facing models

export type ToastTone = 'info' | 'success' | 'warning' | 'danger' | 'hack' | 'patch';

export interface ToastMessage {
  id?: string;
  tone: ToastTone;
  title: string;
  body?: string;
  /** ms visible; default 3200. */
  duration?: number;
}

export type PromptKind = 'pickup' | 'hack' | 'talk' | 'revive' | 'door' | 'generic';

export interface ContextPrompt {
  kind: PromptKind;
  key: string; // "E"
  verb: string; // "Pick up", "Hack", "Talk to"
  subject: string; // "StackTrace DMR", "JKU Wi-Fi Tower"
  /** Hold progress 0–1 for hold-to-interact. */
  progress?: number;
  rarity?: LootRarity;
}

export interface MinimapPing {
  id: string;
  position: Vec2;
  kind: 'enemy' | 'loot' | 'hack' | 'npc' | 'marker' | 'death';
  /** Expires at host clock ms. */
  until: Millis;
  label?: string;
}

/** Per-frame HUD data pushed by main.ts / game loop. Everything optional except core vitals. */
export interface HudFrame {
  /** Same clock as StormState/MinimapPing times (host-synced ms). */
  t: Millis;
  health: number;
  maxHealth: number;
  shield: number;
  shieldMax: number;
  stamina: number;
  sliding: boolean;
  cpuLoad: number;
  activePatchCount: number;
  weapon: {
    id: WeaponId;
    ammoInMag: number;
    ammoReserve: number;
    fireMode: FireMode;
    reloading: boolean;
    reloadProgress?: number;
  } | null;
  slots: [WeaponId | null, WeaponId | null, WeaponId | null];
  activeSlot: WeaponSlot;
  ability: AbilityId;
  abilityCooldownLeft: Seconds;
  abilityCharges: number;
  abilityActive: boolean;
  /** Current crosshair spread in degrees (drives crosshair gap). */
  spread: number;
  /** Current vertical camera FOV in degrees (defaults to PLAYER.baseFov / weapon adsFov). */
  fov?: number;
  ads: boolean;
  cameraMode: CameraMode;
  /** Player position (x, z) and heading yaw for minimap/compass. */
  position: Vec2;
  yaw: number;
  aliveCount: number;
  kills: number;
  storm: StormState | null;
  /** Distance outside the safe zone (≤ 0 = inside). */
  stormEdgeDistance: number;
  prompt: ContextPrompt | null;
  fps?: number;
  pingMs?: number;
}

export interface MatchStats {
  placement: number;
  totalPlayers: number;
  kills: number;
  damageDealt: number;
  hacks: number;
  patchesCompiled: number;
  survivalTime: Seconds;
  headshots?: number;
  longestShot?: number;
  eliminatedBy?: string;
  eliminatedWith?: string;
  winnerName?: string;
}
