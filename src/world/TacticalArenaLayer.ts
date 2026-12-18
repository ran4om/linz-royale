/**
 * TacticalArenaLayer — turns the empty lawns, lots and plazas of the real JKU Linz campus into a
 * dense battle-royale arena (pure three.js, procedural canvas textures, no external assets).
 *
 *  1. CODEX ARENA hub on the Kepler lawn: matte-black truss stage, LED wall, banner, floodlight
 *     masts, server racks, flight cases and a ring of sponsor booths, rack barricades and barriers.
 *  2. Compute yards: 20 ft containers (corrugated, stencilled) in L-shapes and herringbones, with
 *     timber ramps onto the roofs for height.
 *  3. Parked cars, delivery vans and the JKU e-shuttle along Altenberger Straße and in parking lots,
 *     plus Jersey-barrier checkpoint chicanes and safety bollards.
 *  4. Walkway canopies and kiosk pods every ~22 m on the main rotation routes.
 *  5. Orange/white perimeter beacon pylons marking the tightened arena ring.
 *  6. AABB colliders + walkable surfaces (roofs, ramps, stage) for verticality.
 *
 * Placement is seeded and deterministic, so every peer builds identical colliders.
 * World convention: +X east, +Z south, +Y up, metres, ground at y = 0.
 *
 * MapLoader integration (see `buildTacticalArenaLayer` docs at the bottom of this header):
 *   const campus = buildCampusDetailLayer(nav);
 *   const arena = buildTacticalArenaLayer(nav, { avoid: campus.extraColliders });
 *   const campusColliders = arena.clearOverlaps(campus.group, campus.extraColliders);
 *   scene.add(campus.group, arena.group);
 *   nav.colliders.push(...arena.toNavColliders());   // bullets + simple 2D collision
 *   getGroundHeight(x, z) → Math.max(0, arena.groundHeightAt(x, z, playerY))
 *   resolveCircleCollision(...) → run arena.resolveCircle(x, z, r, playerY) for height-aware cover
 *   update(dt) → arena.update(dt, elapsed)
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { NavCollider, NavData, NavSpawnPoint, Vec2 } from '../shared/types';

// ───────────────────────────────────────────────────────────── public API

export interface ArenaAabb { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }

export interface ArenaZone { id: string; name: string; x: number; z: number; radius: number }

export interface TacticalArenaOptions {
  /**
   * Boxes the arena must not build on (e.g. `CampusDetailHandle.extraColliders`). Large or long boxes
   * (tram stop, pavilion, seating walls, steles) are respected; small square ones (tree trunks, lamp
   * posts) are treated as clearable. Call `clearOverlaps` afterwards to hide those.
   */
  avoid?: ArenaAabb[];
  /** Override the arena ring. Defaults to the dense JKU core between Science Park, Teich, Kepler and TNF. */
  arena?: { centerX: number; centerZ: number; radius: number };
}

export interface TacticalArenaStats {
  drawCalls: number;
  colliders: number;
  surfaces: number;
  containers: number;
  vehicles: number;
  barriers: number;
  covers: number;
  pylons: number;
}

export interface TacticalArenaHandle {
  group: THREE.Group;
  /** Solid AABB colliders for cover structures (containers, vehicles, jersey barriers, booths) */
  extraColliders: ArenaAabb[];
  /** Tighter, action-packed spawn points concentrated in the dense central JKU arena core */
  arenaBounds: { centerX: number; centerZ: number; radius: number };
  /** Clear spawn points inside the arena ring, ≥ 2.5 m from every arena / building collider. */
  arenaSpawns: NavSpawnPoint[];
  /** Named tactical zones (for minimap labels / drop callouts). */
  zones: ArenaZone[];
  stats: TacticalArenaStats;
  /**
   * Height of the walkable arena surface under (x, z): container roofs, ramps, stage deck, barrier tops.
   * Returns 0 on open ground. Pass the player's current y to ignore surfaces more than a step above it.
   */
  groundHeightAt(x: number, z: number, currentY?: number): number;
  /** Height-aware circle push-out against arena colliders only (stand on cover you climbed onto). */
  resolveCircle(x: number, z: number, radius: number, playerY?: number): { x: number; z: number; collided: boolean };
  /** Arena colliders in jku-nav.json format (`kind: 'prop'`) for MapLoader's raycasts / collision. */
  toNavColliders(): NavCollider[];
  /**
   * Hides instanced props (trees, lamps, benches…) of another layer that stand inside arena structures,
   * and returns `colliders` without the boxes of what was hidden.
   */
  clearOverlaps(target: THREE.Object3D, colliders?: ArenaAabb[]): ArenaAabb[];
  update(dt: number, elapsed: number): void;
  dispose(): void;
}

// ───────────────────────────────────────────────────────────── constants

const DEG = Math.PI / 180;
/** ISO 20 ft container. */
const CL = 6.058;
const CW = 2.438;
const CH = 2.591;
const STEP_UP = 0.5;
const BODY_H = 1.8;
const CONTAINER_COLORS = ['#3A4E61', '#B56A2B', '#485A46', '#31373E'];
const CAR_COLORS = ['#E9EAEC', '#B9BDC2', '#5E6368', '#1E2226', '#2B3F5C', '#8E1F24', '#C9C2B3', '#3F5A4A', '#E9EAEC', '#B9BDC2'];
const VAN_COLORS = ['#ECEDEE', '#ECEDEE', '#F4C300', '#D9DCDF'];
const ACCENTS = ['#F2A33A', '#4FB7B0', '#E5484D', '#5AA9E6', '#C8B560'];
const JKU_TEAL = '#2FA39B';
const FONT_DISPLAY = '"Barlow Condensed", "Arial Narrow", sans-serif';
const FONT_MONO = '"JetBrains Mono", "IBM Plex Mono", ui-monospace, monospace';

/** Altenberger Straße centreline (same OSM chain CampusDetailLayer uses), world metres [x, z]. */
const ALTENBERGER: Vec2[] = [
  [-204.094, 296.734], [-199.728, 289.725], [-193.415, 280.418], [-188.406, 274.04], [-182.123, 266.501], [-178.667, 262.864],
  [-161.099, 245.675], [-137.73, 223.313], [-112.548, 199.215], [-103.993, 190.67], [-100.589, 187.012], [-97.326, 183.342],
  [-88.157, 172.818], [-86.899, 171.315], [-80.823, 164.075], [-75.784, 157.409], [-74.112, 155.209], [-64.388, 141.215],
  [-58.682, 133.101], [-56.966, 130.349], [-54.538, 126.657], [-42.395, 109.589], [-29.297, 92.522], [-26.263, 88.974],
  [-24.109, 86.708], [-20.069, 82.452], [-15.755, 77.997], [-12.173, 74.261], [-8.658, 71.166], [10.057, 54.706],
  [21.172, 46.814], [27.765, 42.403], [35.409, 37.948], [43.29, 33.604], [56.078, 27.281], [71.699, 20.162],
  [82.222, 14.857], [86.825, 11.618], [91.25, 7.649], [95.513, 2.697], [98.495, -0.995], [100.929, -4.61],
  [104.378, -10.501], [106.909, -15.365], [110.157, -24.352], [112.0, -31.548], [113.672, -41.508], [115.648, -55.336],
  [118.083, -69.264], [121.035, -84.254], [122.027, -89.283], [122.937, -94.158], [128.236, -120.942], [131.211, -129.962],
  [136.502, -138.241], [140.009, -141.303], [146.728, -145.128], [155.535, -146.941], [164.096, -147.571], [173.561, -146.432],
  [183.359, -144.089], [189.834, -141.944], [199.432, -138.186], [206.24, -134.439], [210.302, -132.062], [216.844, -128.271],
];
/** CampusDetailLayer's "JKU / Universität" tram stop stretch — kept clear of parked vehicles. */
const TRAM_STOP_A: Vec2 = [43.29, 33.604];
const TRAM_STOP_B: Vec2 = [82.222, 14.857];

// ───────────────────────────────────────────────────────────── small math

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function segDist(px: number, pz: number, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0]; const dz = b[1] - a[1];
  const l2 = dx * dx + dz * dz || 1e-9;
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2));
  return Math.hypot(px - a[0] - t * dx, pz - a[1] - t * dz);
}

function pointInPolygon(x: number, z: number, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]; const [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / ((zj - zi) || 1e-9) + xi) inside = !inside;
  }
  return inside;
}

/** Heading yaw so that local +X points along (dx, dz). */
function headingYaw(dx: number, dz: number): number { return Math.atan2(-dz, dx); }

/** Oriented rectangle on the ground: half extents along local X / Z, rotated by yaw (three.js Y rotation). */
interface Rect { x: number; z: number; hx: number; hz: number; yaw: number }

function toWorld(ax: number, az: number, yaw: number, lx: number, lz: number): Vec2 {
  const c = Math.cos(yaw); const s = Math.sin(yaw);
  return [ax + lx * c + lz * s, az - lx * s + lz * c];
}

function rectAabb(r: Rect): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const c = Math.abs(Math.cos(r.yaw)); const s = Math.abs(Math.sin(r.yaw));
  const ex = c * r.hx + s * r.hz; const ez = s * r.hx + c * r.hz;
  return { minX: r.x - ex, maxX: r.x + ex, minZ: r.z - ez, maxZ: r.z + ez };
}

function rectsOverlap(a: Rect, b: Rect, pad: number): boolean {
  const ca = Math.cos(a.yaw); const sa = Math.sin(a.yaw);
  const cb = Math.cos(b.yaw); const sb = Math.sin(b.yaw);
  const axes: Array<[number, number]> = [[ca, -sa], [sa, ca], [cb, -sb], [sb, cb]];
  const dx = b.x - a.x; const dz = b.z - a.z;
  for (const [nx, nz] of axes) {
    const d = Math.abs(dx * nx + dz * nz);
    const ra = a.hx * Math.abs(ca * nx - sa * nz) + a.hz * Math.abs(sa * nx + ca * nz);
    const rb = b.hx * Math.abs(cb * nx - sb * nz) + b.hz * Math.abs(sb * nx + cb * nz);
    if (d >= ra + rb + pad) return false;
  }
  return true;
}

function pointRectDist(px: number, pz: number, r: Rect): number {
  const c = Math.cos(r.yaw); const s = Math.sin(r.yaw);
  const dx = px - r.x; const dz = pz - r.z;
  const lx = dx * c - dz * s; const lz = dx * s + dz * c;
  return Math.hypot(Math.max(Math.abs(lx) - r.hx, 0), Math.max(Math.abs(lz) - r.hz, 0));
}

// ───────────────────────────────────────────────────────────── plan model (pure data)

type PropKind = 'barrier' | 'bollard' | 'booth' | 'rack' | 'rackLow' | 'cases' | 'canopy' | 'kiosk' | 'pylon' | 'mast' | 'sign' | 'desk';
type VehicleType = 0 | 1 | 2; // 0 car, 1 van, 2 JKU e-shuttle

interface PContainer { x: number; z: number; y: number; yaw: number; color: number }
interface PRamp { x: number; z: number; yaw: number; len: number; h: number }
interface PProp { kind: PropKind; x: number; z: number; y: number; yaw: number; n: number; v: number }
interface PVehicle { x: number; z: number; yaw: number; type: VehicleType; color: string }
interface PPad { x: number; z: number; yaw: number; kind: PadKind }
interface PStage { x: number; z: number; yaw: number }
interface Surface { x: number; z: number; c: number; s: number; hx: number; hz: number; h0: number; h1: number }

type PadKind = 'hub' | 'lot' | 'yard';
const PAD_SIZE: Record<PadKind, [number, number]> = { hub: [46, 40], lot: [36, 20], yard: [40, 30] };

interface Plan {
  arena: { centerX: number; centerZ: number; radius: number };
  containers: PContainer[];
  ramps: PRamp[];
  props: PProp[];
  vehicles: PVehicle[];
  pads: PPad[];
  stage: PStage | null;
  colliders: ArenaAabb[];
  surfaces: Surface[];
  zones: ArenaZone[];
  spawns: NavSpawnPoint[];
  /** Occupied footprints (for clearOverlaps + debug). */
  footprints: Rect[];
}

/** Prefab element in local coordinates (degrees for yaw). */
interface El {
  t: 'c' | 'r' | 'p' | 'v' | 's';
  x: number; z: number; yaw: number;
  /** container colour / vehicle type */
  col?: number;
  lvl?: number;
  k?: PropKind;
  n?: number;
  v?: number;
  y?: number;
  len?: number;
  h?: number;
  vt?: VehicleType;
  color?: string;
  id?: string;
  needs?: string;
  core?: boolean;
  /** skip the free-space test (parts of an already-validated structure). */
  sk?: boolean;
}

const C = (x: number, z: number, yaw: number, col: number, o: Partial<El> = {}): El => ({ t: 'c', x, z, yaw, col, ...o });
const R = (x: number, z: number, yaw: number, len: number, h: number, o: Partial<El> = {}): El => ({ t: 'r', x, z, yaw, len, h, ...o });
const P = (k: PropKind, x: number, z: number, yaw: number, o: Partial<El> = {}): El => ({ t: 'p', k, x, z, yaw, ...o });
const V = (x: number, z: number, yaw: number, vt: VehicleType, color: string, o: Partial<El> = {}): El => ({ t: 'v', x, z, yaw, vt, color, ...o });

const VEHICLE_DIM: Record<VehicleType, { hx: number; hz: number; h: number }> = {
  0: { hx: 2.33, hz: 0.92, h: 1.48 },
  1: { hx: 2.68, hz: 1.0, h: 2.32 },
  2: { hx: 3.02, hz: 1.05, h: 2.78 },
};

function propDims(k: PropKind, n: number): { hx: number; hz: number; h: number } {
  switch (k) {
    case 'barrier': return { hx: 1.5, hz: 0.3, h: 1.0 };
    case 'bollard': return { hx: 0.12, hz: 0.12, h: 1.0 };
    case 'booth': return { hx: 1.65, hz: 1.15, h: 2.7 };
    case 'rack': return { hx: n * 0.31, hz: 0.55, h: 2.0 };
    case 'rackLow': return { hx: n * 0.31, hz: 0.55, h: 1.15 };
    case 'cases': return { hx: 0.62, hz: 0.42, h: n * 0.8 };
    case 'canopy': return { hx: 3.1, hz: 1.4, h: 3.0 };
    case 'kiosk': return { hx: 1.4, hz: 1.4, h: 2.75 };
    case 'pylon': return { hx: 0.45, hz: 0.45, h: 9.9 };
    case 'mast': return { hx: 0.55, hz: 0.55, h: 11 };
    case 'sign': return { hx: 0.9, hz: 0.12, h: 2.6 };
    case 'desk': return { hx: 2.4, hz: 0.45, h: 1.05 };
  }
}

function elRect(e: El, ax: number, az: number, ayaw: number): Rect {
  const [x, z] = toWorld(ax, az, ayaw, e.x, e.z);
  const yaw = ayaw + e.yaw * DEG;
  switch (e.t) {
    case 'c': return { x, z, yaw, hx: CL / 2, hz: CW / 2 };
    case 'r': return { x, z, yaw, hx: (e.len ?? 6) / 2, hz: 1.2 };
    case 'v': { const d = VEHICLE_DIM[e.vt ?? 0]; return { x, z, yaw, hx: d.hx, hz: d.hz }; }
    case 's': { const [sx, sz] = toWorld(x, z, yaw, 0, 0.4); return { x: sx, z: sz, yaw, hx: 9.8, hz: 6.4 }; }
    case 'p': { const d = propDims(e.k ?? 'barrier', e.n ?? 1); return { x, z, yaw, hx: d.hx, hz: d.hz }; }
  }
}

interface FreeOpts { bld: number; water: number; road: number; occ: number; keep: number }
const OPEN: FreeOpts = { bld: 2.2, water: 2.5, road: 5.2, occ: 0.3, keep: 1 };

/** Uniform-grid spatial hash over ground-plane boxes. */
class SpatialHash<T> {
  private readonly cells = new Map<number, T[]>();
  private readonly size: number;
  constructor(size: number) { this.size = size; }
  private k(ix: number, iz: number): number { return (ix + 8192) * 16384 + (iz + 8192); }
  insert(minX: number, maxX: number, minZ: number, maxZ: number, item: T): void {
    const s = this.size;
    for (let ix = Math.floor(minX / s); ix <= Math.floor(maxX / s); ix++) for (let iz = Math.floor(minZ / s); iz <= Math.floor(maxZ / s); iz++) {
      const key = this.k(ix, iz); const list = this.cells.get(key);
      if (list) list.push(item); else this.cells.set(key, [item]);
    }
  }
  /** True if `fn` returns true for any item in cells touching the box (items may repeat). */
  some(minX: number, maxX: number, minZ: number, maxZ: number, fn: (item: T) => boolean): boolean {
    const s = this.size;
    for (let ix = Math.floor(minX / s); ix <= Math.floor(maxX / s); ix++) for (let iz = Math.floor(minZ / s); iz <= Math.floor(maxZ / s); iz++) {
      const list = this.cells.get(this.k(ix, iz));
      if (list) for (const it of list) if (fn(it)) return true;
    }
    return false;
  }
}

/** Free-space field over buildings, water, road, keep-outs (spawns/hack nodes/NPCs/loot) and placed cover. */
class Field {
  readonly occ: Rect[] = [];
  private readonly bldHash = new SpatialHash<Rect>(16);
  private readonly hardHash = new SpatialHash<Rect>(16);
  private readonly occHash = new SpatialHash<Rect>(12);
  private readonly keepHash = new SpatialHash<{ x: number; z: number; r: number }>(12);
  private readonly waterHash = new SpatialHash<Vec2>(8);
  private readonly roadHash = new SpatialHash<Vec2>(8);
  readonly blds: Rect[] = [];
  private readonly waterPolys: Vec2[][];
  constructor(nav: NavData, avoid: ArenaAabb[]) {
    for (const c of nav.colliders) {
      if (c.kind === 'tree') continue;
      const r: Rect = { x: (c.minX + c.maxX) / 2, z: (c.minZ + c.maxZ) / 2, hx: (c.maxX - c.minX) / 2, hz: (c.maxZ - c.minZ) / 2, yaw: 0 };
      this.blds.push(r);
      this.bldHash.insert(c.minX, c.maxX, c.minZ, c.maxZ, r);
    }
    for (const a of avoid) {
      const w = a.maxX - a.minX; const d = a.maxZ - a.minZ;
      const big = Math.max(w, d) >= 1.4 || Math.max(w, d) / Math.max(0.05, Math.min(w, d)) > 1.6;
      if (big) this.hardHash.insert(a.minX, a.maxX, a.minZ, a.maxZ, { x: (a.minX + a.maxX) / 2, z: (a.minZ + a.maxZ) / 2, hx: w / 2, hz: d / 2, yaw: 0 });
    }
    this.waterPolys = nav.waterZones.map((w) => w.polygon).filter((p) => p.length >= 3);
    for (const poly of this.waterPolys) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]; const b = poly[(i + 1) % poly.length];
        const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.5));
        for (let k = 0; k < n; k++) { const p: Vec2 = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]; this.waterHash.insert(p[0], p[0], p[1], p[1], p); }
      }
    }
    for (let i = 1; i < ALTENBERGER.length; i++) {
      const a = ALTENBERGER[i - 1]; const b = ALTENBERGER[i];
      const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.5));
      for (let k = 0; k < n; k++) { const p: Vec2 = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]; this.roadHash.insert(p[0], p[0], p[1], p[1], p); }
    }
    const keep = (x: number, z: number, r: number) => this.keepHash.insert(x - r, x + r, z - r, z + r, { x, z, r });
    for (const s of nav.spawnPoints) keep(s.x, s.z, 3.6);
    for (const h of nav.hackNodes) keep(h.x, h.z, 7);
    for (const n of nav.npcSpawns) keep(n.x, n.z, 4.5);
    for (const l of nav.lootSpawns) keep(l.x, l.z, 2.2);
  }

  inWater(x: number, z: number): boolean { return this.waterPolys.some((p) => pointInPolygon(x, z, p)); }

  roadDist(x: number, z: number): number {
    let best = Infinity;
    for (let i = 1; i < ALTENBERGER.length; i++) best = Math.min(best, segDist(x, z, ALTENBERGER[i - 1], ALTENBERGER[i]));
    return best;
  }

  addOcc(r: Rect): void {
    this.occ.push(r);
    const bb = rectAabb(r);
    this.occHash.insert(bb.minX, bb.maxX, bb.minZ, bb.maxZ, r);
  }

  free(r: Rect, o: FreeOpts): boolean {
    const bb = rectAabb(r);
    if (this.bldHash.some(bb.minX - o.bld, bb.maxX + o.bld, bb.minZ - o.bld, bb.maxZ + o.bld, (b) => rectsOverlap(r, b, o.bld))) return false;
    if (this.hardHash.some(bb.minX - 0.4, bb.maxX + 0.4, bb.minZ - 0.4, bb.maxZ + 0.4, (h) => rectsOverlap(r, h, 0.4))) return false;
    if (o.water >= 0) {
      const c = Math.cos(r.yaw); const s = Math.sin(r.yaw);
      for (const [lx, lz] of [[0, 0], [r.hx, r.hz], [-r.hx, r.hz], [r.hx, -r.hz], [-r.hx, -r.hz]]) {
        if (this.inWater(r.x + lx * c + lz * s, r.z - lx * s + lz * c)) return false;
      }
      const m = o.water + 0.8;
      if (this.waterHash.some(bb.minX - m, bb.maxX + m, bb.minZ - m, bb.maxZ + m, (p) => pointRectDist(p[0], p[1], r) < o.water)) return false;
    }
    if (o.road > 0) {
      const m = o.road + 0.8;
      if (this.roadHash.some(bb.minX - m, bb.maxX + m, bb.minZ - m, bb.maxZ + m, (p) => pointRectDist(p[0], p[1], r) < o.road)) return false;
    }
    if (o.keep > 0 && this.keepHash.some(bb.minX, bb.maxX, bb.minZ, bb.maxZ, (k) => pointRectDist(k.x, k.z, r) < k.r * o.keep)) return false;
    if (o.occ >= 0 && this.occHash.some(bb.minX - o.occ, bb.maxX + o.occ, bb.minZ - o.occ, bb.maxZ + o.occ, (q) => rectsOverlap(r, q, o.occ))) return false;
    return true;
  }

  /** Distance from (x, z) to the nearest placed footprint, searched up to `maxR` (Infinity beyond). */
  nearestOcc(x: number, z: number, maxR = 24): number {
    let best = Infinity;
    this.occHash.some(x - maxR, x + maxR, z - maxR, z + maxR, (q) => { const d = pointRectDist(x, z, q); if (d < best) best = d; return false; });
    return best <= maxR ? best : Infinity;
  }
}

class Planner {
  readonly plan: Plan;
  readonly field: Field;
  readonly rand: () => number;
  constructor(nav: NavData, opts: TacticalArenaOptions) {
    this.field = new Field(nav, opts.avoid ?? []);
    this.rand = mulberry32(0x4c494e5a); // "LINZ"
    this.plan = {
      arena: opts.arena ?? defaultArena(nav),
      containers: [], ramps: [], props: [], vehicles: [], pads: [], stage: null,
      colliders: [], surfaces: [], zones: [], spawns: [], footprints: [],
    };
  }

  // ── colliders & surfaces
  solidBox(x: number, z: number, yaw: number, hx: number, hz: number, y0: number, y1: number, walk: boolean): void {
    const c = Math.cos(yaw); const s = Math.sin(yaw);
    const aligned = Math.abs(s) < 0.09 || Math.abs(c) < 0.09; // within ~5° → one AABB
    if (aligned) {
      const bb = rectAabb({ x, z, hx, hz, yaw });
      this.plan.colliders.push({ minX: bb.minX, maxX: bb.maxX, minY: y0, maxY: y1, minZ: bb.minZ, maxZ: bb.maxZ });
    } else {
      const alongX = hx >= hz;
      const long = alongX ? hx : hz; const short = alongX ? hz : hx;
      const n = Math.max(1, Math.min(6, Math.ceil(long / Math.max(0.45, short * 1.6))));
      for (let i = 0; i < n; i++) {
        const t = -long + (2 * long * (i + 0.5)) / n;
        const [sx, sz] = alongX ? toWorld(x, z, yaw, t, 0) : toWorld(x, z, yaw, 0, t);
        const bb = rectAabb({ x: sx, z: sz, yaw, hx: alongX ? long / n : hx, hz: alongX ? hz : long / n });
        this.plan.colliders.push({ minX: bb.minX, maxX: bb.maxX, minY: y0, maxY: y1, minZ: bb.minZ, maxZ: bb.maxZ });
      }
    }
    if (walk) this.plan.surfaces.push({ x, z, c, s, hx, hz, h0: y1, h1: y1 });
  }

  /** Commit one element at world pose. */
  commit(e: El, r: Rect): void {
    const p = this.plan;
    const yaw = r.yaw;
    switch (e.t) {
      case 'c': {
        const y = (e.lvl ?? 0) * CH;
        p.containers.push({ x: r.x, z: r.z, y, yaw, color: e.col ?? 0 });
        this.solidBox(r.x, r.z, yaw, CL / 2, CW / 2, y, y + CH, true);
        break;
      }
      case 'r': {
        const len = e.len ?? 6; const h = e.h ?? CH;
        p.ramps.push({ x: r.x, z: r.z, yaw, len, h });
        p.surfaces.push({ x: r.x, z: r.z, c: Math.cos(yaw), s: Math.sin(yaw), hx: len / 2, hz: 1.12, h0: 0, h1: h });
        if (h > 1.3) for (const side of [-1, 1]) {
          const [rx, rz] = toWorld(r.x, r.z, yaw, len / 4, side * 1.16);
          this.solidBox(rx, rz, yaw, len / 4, 0.05, 0, h + 1.0, false);
        }
        break;
      }
      case 'v': {
        const d = VEHICLE_DIM[e.vt ?? 0];
        p.vehicles.push({ x: r.x, z: r.z, yaw, type: e.vt ?? 0, color: e.color ?? '#E9EAEC' });
        this.solidBox(r.x, r.z, yaw, d.hx, d.hz, 0, d.h, true);
        break;
      }
      case 's': {
        const [sx, sz] = toWorld(r.x, r.z, yaw, 0, -0.4);
        p.stage = { x: sx, z: sz, yaw };
        this.solidBox(sx, sz, yaw, 7, 4, 0, 1.2, true);
        const [wx, wz] = toWorld(sx, sz, yaw, 0, -4.3);
        this.solidBox(wx, wz, yaw, 6.2, 0.25, 0, 6.3, false);
        for (const [tx, tz] of [[-8, -4.6], [8, -4.6], [-8, 4.4], [8, 4.4]]) {
          const [qx, qz] = toWorld(sx, sz, yaw, tx, tz);
          this.solidBox(qx, qz, yaw, 0.3, 0.3, 0, 8.6, false);
        }
        break;
      }
      case 'p': {
        const k = e.k ?? 'barrier'; const n = e.n ?? 1; const y0 = e.y ?? 0;
        p.props.push({ kind: k, x: r.x, z: r.z, y: y0, yaw, n, v: e.v ?? 0 });
        const d = propDims(k, n);
        switch (k) {
          case 'booth': {
            const parts: Array<[number, number, number, number, number, boolean]> = [
              [0, -0.95, 1.5, 0.08, 2.5, false], [-1.5, -0.35, 0.06, 0.62, 2.5, false], [1.5, -0.35, 0.06, 0.62, 2.5, false], [0, 0.72, 1.3, 0.3, 1.08, true],
            ];
            for (const [lx, lz, hx, hz, h, walk] of parts) { const [bx, bz] = toWorld(r.x, r.z, yaw, lx, lz); this.solidBox(bx, bz, yaw, hx, hz, 0, h, walk); }
            break;
          }
          case 'canopy': {
            const [ax2, az2] = toWorld(r.x, r.z, yaw, 0, -1.1); this.solidBox(ax2, az2, yaw, 0.92, 0.12, 0, 2.25, false);
            for (const sx of [-2.2, 2.2]) { const [px2, pz2] = toWorld(r.x, r.z, yaw, sx, -1.1); this.solidBox(px2, pz2, yaw, 0.08, 0.08, 0, 3.0, false); }
            break;
          }
          case 'sign': { const [px2, pz2] = toWorld(r.x, r.z, yaw, 0, 0); this.solidBox(px2, pz2, yaw, 0.08, 0.08, 0, 2.6, false); break; }
          case 'bollard': this.solidBox(r.x, r.z, yaw, d.hx, d.hz, 0, d.h, false); break;
          case 'pylon': case 'mast': this.solidBox(r.x, r.z, yaw, d.hx, d.hz, 0, d.h, false); break;
          default: this.solidBox(r.x, r.z, yaw, d.hx, d.hz, y0, y0 + d.h, true);
        }
        break;
      }
    }
  }

  /** Score a prefab at a pose: weighted count of individually free elements, −1 if a core element is blocked. */
  score(els: El[], ax: number, az: number, ayaw: number, o: FreeOpts): number {
    let s = 0;
    for (const e of els) {
      if (e.sk || (e.lvl ?? 0) > 0) continue;
      const ok = this.field.free(elRect(e, ax, az, ayaw), e.t === 'v' ? { ...o, road: Math.min(o.road, 3.6) } : o);
      if (!ok && e.core) return -1;
      if (ok) s += e.t === 'c' || e.t === 's' ? 3 : e.t === 'r' ? 0.5 : 1;
    }
    return s;
  }

  place(els: El[], ax: number, az: number, ayaw: number, o: FreeOpts = OPEN): number {
    const placed = new Set<string>();
    let count = 0;
    for (const e of els) {
      if (e.needs && !placed.has(e.needs)) continue;
      const r = elRect(e, ax, az, ayaw);
      const stacked = (e.lvl ?? 0) > 0;
      if (!e.sk && !stacked && !this.field.free(r, e.t === 'v' ? { ...o, road: Math.min(o.road, 3.6) } : o)) continue;
      this.commit(e, r);
      if (!stacked) { this.field.addOcc(r); this.plan.footprints.push(r); }
      if (e.id) placed.add(e.id);
      count++;
    }
    return count;
  }

  /** Search a neighbourhood for the pose that fits the most of the prefab, then place it. */
  placeBest(els: El[], x: number, z: number, yaws: number[], search: number, step: number, o: FreeOpts = OPEN): { x: number; z: number; yaw: number } | null {
    let best: { x: number; z: number; yaw: number; s: number } | null = null;
    for (let dz = -search; dz <= search + 1e-6; dz += step) {
      for (let dx = -search; dx <= search + 1e-6; dx += step) {
        const cx = x + dx; const cz = z + dz;
        if (Math.hypot(cx - this.plan.arena.centerX, cz - this.plan.arena.centerZ) > this.plan.arena.radius - 6) continue;
        for (const yd of yaws) {
          const s = this.score(els, cx, cz, yd * DEG, o) - Math.hypot(dx, dz) * 0.02;
          if (s > 0 && (!best || s > best.s)) best = { x: cx, z: cz, yaw: yd * DEG, s };
        }
      }
    }
    if (!best) return null;
    this.place(els, best.x, best.z, best.yaw, o);
    return best;
  }

  pad(kind: PadKind, x: number, z: number, yaw: number): void {
    const [w, d] = PAD_SIZE[kind];
    const r: Rect = { x, z, yaw, hx: w / 2, hz: d / 2 };
    if (this.field.free(r, { bld: 0.6, water: 1, road: 4.2, occ: -1, keep: 0 })) this.plan.pads.push({ x, z, yaw, kind });
  }

  zone(id: string, name: string, x: number, z: number, radius: number): void { this.plan.zones.push({ id, name, x, z, radius }); }
}

/**
 * Arena ring = minimal enclosing circle of the dense campus core (Science Park 1/2/5, Kepler Gebäude/Hall,
 * JKU Teich, Learning Center, Mensa) + 20 m, clamped to 200–240 m. Outliers (TNF tower, SP3/4) sit on the rim.
 */
function defaultArena(nav: NavData): { centerX: number; centerZ: number; radius: number } {
  const core = nav.landmarks.filter((l) => /science park [125]\b|kepler|teich|learning|mensa/i.test(l.name));
  const pts: Vec2[] = (core.length >= 3 ? core : nav.landmarks).map((l) => [l.x, l.z]);
  if (pts.length < 2) {
    const b = nav.bounds;
    return { centerX: (b.minX + b.maxX) / 2, centerZ: (b.minZ + b.maxZ) / 2, radius: 220 };
  }
  // Bădoiu–Clarkson: walk the centre toward the farthest point with a shrinking step.
  let cx = pts.reduce((s2, p) => s2 + p[0], 0) / pts.length; let cz = pts.reduce((s2, p) => s2 + p[1], 0) / pts.length;
  for (let i = 1; i <= 400; i++) {
    let far = pts[0]; let fd = -1;
    for (const p of pts) { const d = Math.hypot(p[0] - cx, p[1] - cz); if (d > fd) { fd = d; far = p; } }
    cx += (far[0] - cx) / (i + 1); cz += (far[1] - cz) / (i + 1);
  }
  const r = Math.max(...pts.map((p) => Math.hypot(p[0] - cx, p[1] - cz)));
  return { centerX: Math.round(cx), centerZ: Math.round(cz), radius: Math.round(Math.min(240, Math.max(200, r + 20))) };
}

/** Coarse clearance map (metres to the nearest building / water / road / arena edge / claimed zone). */
class Clearance {
  readonly cell = 3;
  readonly nx: number; readonly nz: number; readonly x0: number; readonly z0: number;
  readonly blocked: Uint8Array;
  readonly d: Float32Array;
  constructor(field: Field, arena: { centerX: number; centerZ: number; radius: number }) {
    const R = arena.radius;
    this.x0 = arena.centerX - R; this.z0 = arena.centerZ - R;
    this.nx = Math.ceil((2 * R) / this.cell) + 1; this.nz = this.nx;
    this.blocked = new Uint8Array(this.nx * this.nz);
    this.d = new Float32Array(this.nx * this.nz);
    for (let iz = 0; iz < this.nz; iz++) for (let ix = 0; ix < this.nx; ix++) {
      const x = this.x0 + ix * this.cell; const z = this.z0 + iz * this.cell;
      const out = Math.hypot(x - arena.centerX, z - arena.centerZ) > R - 8 || field.inWater(x, z) || field.roadDist(x, z) < 6.5;
      if (out) this.blocked[iz * this.nx + ix] = 1;
    }
    for (const b of field.blds) this.blockRect(b.x - b.hx - 1.5, b.x + b.hx + 1.5, b.z - b.hz - 1.5, b.z + b.hz + 1.5);
    this.compute();
  }
  blockRect(minX: number, maxX: number, minZ: number, maxZ: number): void {
    const ix0 = Math.max(0, Math.floor((minX - this.x0) / this.cell)); const ix1 = Math.min(this.nx - 1, Math.ceil((maxX - this.x0) / this.cell));
    const iz0 = Math.max(0, Math.floor((minZ - this.z0) / this.cell)); const iz1 = Math.min(this.nz - 1, Math.ceil((maxZ - this.z0) / this.cell));
    for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) this.blocked[iz * this.nx + ix] = 1;
  }
  blockDisc(x: number, z: number, r: number): void {
    const ix0 = Math.max(0, Math.floor((x - r - this.x0) / this.cell)); const ix1 = Math.min(this.nx - 1, Math.ceil((x + r - this.x0) / this.cell));
    const iz0 = Math.max(0, Math.floor((z - r - this.z0) / this.cell)); const iz1 = Math.min(this.nz - 1, Math.ceil((z + r - this.z0) / this.cell));
    for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) {
      if (Math.hypot(this.x0 + ix * this.cell - x, this.z0 + iz * this.cell - z) <= r) this.blocked[iz * this.nx + ix] = 1;
    }
  }
  /** Two-pass chamfer distance transform. */
  compute(): void {
    const { nx, nz, d, blocked } = this;
    const BIG = 1e9; const D1 = this.cell; const D2 = this.cell * Math.SQRT2;
    for (let i = 0; i < d.length; i++) d[i] = blocked[i] ? 0 : BIG;
    for (let iz = 0; iz < nz; iz++) for (let ix = 0; ix < nx; ix++) {
      const i = iz * nx + ix; let v = d[i]; if (v === 0) continue;
      if (ix > 0) v = Math.min(v, d[i - 1] + D1);
      if (iz > 0) { v = Math.min(v, d[i - nx] + D1); if (ix > 0) v = Math.min(v, d[i - nx - 1] + D2); if (ix < nx - 1) v = Math.min(v, d[i - nx + 1] + D2); }
      d[i] = v;
    }
    for (let iz = nz - 1; iz >= 0; iz--) for (let ix = nx - 1; ix >= 0; ix--) {
      const i = iz * nx + ix; let v = d[i]; if (v === 0) continue;
      if (ix < nx - 1) v = Math.min(v, d[i + 1] + D1);
      if (iz < nz - 1) { v = Math.min(v, d[i + nx] + D1); if (ix < nx - 1) v = Math.min(v, d[i + nx + 1] + D2); if (ix > 0) v = Math.min(v, d[i + nx - 1] + D2); }
      d[i] = v;
    }
  }
  best(score: (x: number, z: number, clear: number) => number): { x: number; z: number; clear: number } | null {
    let best: { x: number; z: number; clear: number; s: number } | null = null;
    for (let iz = 0; iz < this.nz; iz++) for (let ix = 0; ix < this.nx; ix++) {
      const c = this.d[iz * this.nx + ix]; if (c <= 0) continue;
      const x = this.x0 + ix * this.cell; const z = this.z0 + iz * this.cell;
      const s2 = score(x, z, c);
      if (!best || s2 > best.s) best = { x, z, clear: c, s: s2 };
    }
    return best;
  }
}

// ── prefab blueprints (local metres, yaw in degrees)

/** L-shaped container compound with a sniper stack and two roof ramps. ~35 × 23 m. */
function yardA(): El[] {
  return [
    C(-9, -10, 0, 0, { id: 'A', core: true }), C(-2.94, -10, 0, 1, { id: 'B' }), C(-2.94, -10, 0, 3, { lvl: 1, needs: 'B' }),
    C(-13.25, -5.75, 90, 2), R(-8, -5.75, 90, 6, CH, { needs: 'A' }),
    C(9, -6, 25, 3), C(2, 3, 90, 1), C(12, 9, 0, 0, { id: 'F' }), R(5.95, 9, 0, 6, CH, { needs: 'F' }),
    P('barrier', -5, 5.5, -15), P('barrier', -11, 6.5, 20), P('cases', 16.5, -1, 0, { n: 2 }), P('cases', -17.5, 2, 10, { n: 3 }),
    P('rackLow', 6, -12, 0, { n: 4 }),
  ];
}

/** Herringbone container row with a stacked perch and a ramp. ~32 × 26 m. */
function yardB(): El[] {
  return [
    C(-10, -4, 30, 0, { core: true }), C(-1, 0, 30, 2, { id: 'M' }), R(1.11, 3.65, 120, 6, CH, { needs: 'M' }),
    C(8, 4, 30, 3, { id: 'T' }), C(8, 4, 30, 1, { lvl: 1, needs: 'T' }), C(-6, 9, -60, 1),
    P('barrier', 2, -8, 0), P('barrier', 5.6, -9.3, 30), P('cases', -15.5, 5, 0, { n: 2 }), P('rack', 13, -5, 30, { n: 4 }),
    P('barrier', -13, -11, -20),
  ];
}

/** Compact two-container cover cluster. ~14 × 12 m. */
function mini(): El[] {
  return [
    C(0, -2.5, 0, 1, { core: true }), C(-1.5, 2.6, 10, 3), P('barrier', 5.6, 3.9, -30), P('cases', -5.6, -3, 0, { n: 2 }), P('rackLow', 4.6, -5.1, 0, { n: 3 }),
  ];
}

/** Parking lot: two facing rows of cars/vans, wheel-stop barriers and end containers. ~36 × 20 m. */
function lot(rand: () => number, withShuttle: boolean): El[] {
  const els: El[] = [];
  for (const [row, z, yaw] of [[0, -4.6, 90], [1, 4.6, -90]] as Array<[number, number, number]>) {
    for (let i = 0; i < 9; i++) {
      if (rand() < 0.3) continue;
      const x = -10.4 + i * 2.6;
      const van = rand() < 0.2;
      els.push(V(x, z, yaw + (rand() - 0.5) * 6, van ? 1 : 0, van ? VAN_COLORS[Math.floor(rand() * VAN_COLORS.length)] : CAR_COLORS[Math.floor(rand() * CAR_COLORS.length)]));
    }
    for (const bx of [-6.5, 0, 6.5]) els.push(P('barrier', bx, row ? 8.3 : -8.3, 0));
  }
  els.unshift(C(14.2, 0, 90, Math.floor(rand() * 4), { core: true }), C(-14.2, 0.5, 90 + 8, Math.floor(rand() * 4)));
  if (withShuttle) els.push(V(3, 0.2, 4, 2, '#F1F2F0'));
  return els;
}

type PodKind = 'chevron' | 'container' | 'cases' | 'kiosk' | 'booth' | 'rack';
function pod(kind: PodKind, rand: () => number): El[] {
  switch (kind) {
    case 'chevron': return [P('barrier', -1.35, 0, 25, { core: true }), P('barrier', 1.35, 0, -25, { core: true })];
    case 'container': return [C(0, 0, 0, Math.floor(rand() * 4), { core: true }), P('barrier', 0.8, 2.7, 0)];
    case 'cases': return [P('cases', -1.2, 0, 0, { n: 2, core: true }), P('rackLow', 1.45, 0.4, 90, { n: 2 }), P('cases', -1.1, 1.2, 12, { n: 1 })];
    case 'kiosk': return [P('kiosk', 0, 0, 0, { core: true, v: Math.floor(rand() * 8) }), P('barrier', 3.3, 1, 60)];
    case 'booth': return [P('booth', 0, 0, 0, { core: true, v: Math.floor(rand() * 8) }), P('cases', 2.7, -0.5, 0, { n: 1 })];
    case 'rack': return [P('rack', 0, 0, 0, { n: 4, core: true }), P('rackLow', 0.3, 1.8, 0, { n: 2 })];
  }
}

/** Kepler-lawn CODEX ARENA hub: stage + masts + inner/outer cover rings around the anchor. */
function hub(rand: () => number): El[] {
  const els: El[] = [{ t: 's', x: 0, z: -8, yaw: 0, core: true }];
  // stage-mounted pieces (validated by the stage core)
  // deck centre = (0, −8); front edge z −4, west edge x −7
  els.push(R(-4.5, -2.7, 90, 2.6, 1.2, { sk: true }), R(4.5, -2.7, 90, 2.6, 1.2, { sk: true }), R(-8.3, -8, 0, 2.6, 1.2, { sk: true }));
  els.push(P('desk', 0, -8.5, 0, { y: 1.2, sk: true }), P('rack', -4.8, -11.2, 0, { n: 3, y: 1.2, sk: true }), P('rack', 4.8, -11.2, 0, { n: 3, y: 1.2, sk: true }));
  // floodlight masts
  for (const [mx, mz] of [[-16, -13], [16, -13], [-19, 15], [19, 15]]) els.push(P('mast', mx, mz, Math.atan2(-mx, -mz) / DEG));
  // flight cases flanking the stage
  els.push(P('cases', -11.6, -4.5, 0, { n: 2 }), P('cases', -12.2, -3.4, 18, { n: 1 }), P('cases', 11.8, -5, 0, { n: 3 }), P('cases', 11, -13.5, 15, { n: 1 }));
  // inner low-cover ring (south half, facing the stage)
  const inner: PodKind[] = ['cases', 'chevron', 'rack', 'chevron', 'cases'];
  inner.forEach((kind, i) => {
    const a = (25 + i * 32.5) * DEG; const r = 11.5;
    const cx = Math.cos(a) * r; const cz = 2 + Math.sin(a) * r;
    const yaw = Math.atan2(-Math.cos(a), -Math.sin(a)) / DEG;
    for (const e of kind === 'rack' ? [P('rackLow', 0, 0, 0, { n: 4 })] : pod(kind, rand)) {
      const [x, z] = toWorld(cx, cz, yaw * DEG, e.x, e.z);
      els.push({ ...e, core: false, x, z, yaw: e.yaw + yaw });
    }
  });
  // outer ring: booths, kiosks, containers and barricades with staggered radii (flank lanes between)
  const outer: PodKind[] = ['booth', 'chevron', 'container', 'rack', 'kiosk', 'chevron', 'booth', 'container', 'cases', 'booth', 'rack', 'chevron'];
  outer.forEach((kind, i) => {
    const a = (15 + i * 30) * DEG; const r = i % 2 ? 26 : 21.5;
    const cx = Math.cos(a) * r; const cz = 2 + Math.sin(a) * r;
    const yaw = Math.atan2(-Math.cos(a), -Math.sin(a)) / DEG + (kind === 'container' ? 18 : 0);
    for (const e of pod(kind, rand)) {
      const [x, z] = toWorld(cx, cz, yaw * DEG, e.x, e.z);
      els.push({ ...e, core: false, x, z, yaw: e.yaw + yaw });
    }
  });
  return els;
}

function polylineAt(line: Vec2[], s: number): { x: number; z: number; tx: number; tz: number } | null {
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]; const b = line[i];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (acc + len >= s) {
      const t = (s - acc) / (len || 1);
      return { x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t, tx: (b[0] - a[0]) / (len || 1), tz: (b[1] - a[1]) / (len || 1) };
    }
    acc += len;
  }
  return null;
}
function polylineLength(line: Vec2[]): number {
  let acc = 0; for (let i = 1; i < line.length; i++) acc += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]); return acc;
}

/** Pure, deterministic arena plan (no three.js objects). Exported for tooling / tests. */
export function planTacticalArena(nav: NavData, opts: TacticalArenaOptions = {}): Plan {
  const pl = new Planner(nav, opts);
  const { plan, field, rand } = pl;
  const A = plan.arena;
  const nearestName = (x: number, z: number) => nav.landmarks.reduce<{ name: string; d: number } | null>((bst, l) => {
    const d = Math.hypot(l.x - x, l.z - z); return !bst || d < bst.d ? { name: l.name, d } : bst;
  }, null)?.name ?? 'JKU';
  const slug = (t: string) => t.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const clr = new Clearance(field, A);

  // 1 ─ CODEX ARENA hub: the widest open lawn of the core (on the real campus: the Kepler lawn south of the Teich)
  const hubEls = hub(rand);
  let hubAt: { x: number; z: number; yaw: number } | null = null;
  for (let attempt = 0; attempt < 6 && !hubAt; attempt++) {
    const spot = clr.best((x, z, c) => Math.min(c, 30) - 0.05 * Math.hypot(x - A.centerX, z - A.centerZ));
    if (!spot || spot.clear < 12) break;
    // stage front (local +Z) faces the arena centre so the audience bowl opens toward the action
    const face = Math.atan2(A.centerX - spot.x, A.centerZ - spot.z) / DEG;
    hubAt = pl.placeBest(hubEls, spot.x, spot.z, [face, face + 20, face - 20, face + 45, face - 45], 9, 3, OPEN);
    if (!hubAt) { clr.blockDisc(spot.x, spot.z, 12); clr.compute(); }
  }
  if (hubAt) {
    const [px, pz] = toWorld(hubAt.x, hubAt.z, hubAt.yaw, 0, -2);
    pl.pad('hub', px, pz, hubAt.yaw);
    pl.zone('codex-stage', 'CODEX ARENA Stage', hubAt.x, hubAt.z, 30);
    clr.blockDisc(hubAt.x, hubAt.z, 34); clr.compute();
  }

  // 2 ─ compute yards, container stacks, parking lots and crate clusters in every remaining big gap
  {
    const big: Array<'yardA' | 'lot' | 'yardB'> = ['yardA', 'lot', 'yardB', 'yardA', 'yardB', 'lot'];
    let bigIdx = 0; let zonesMade = 0;
    for (let attempt = 0; attempt < 40 && zonesMade < 14; attempt++) {
      const spot = clr.best((x, z, c) => Math.min(c, 26) - 0.025 * Math.hypot(x - A.centerX, z - A.centerZ));
      if (!spot || spot.clear < 8) break;
      const nearRoad = field.roadDist(spot.x, spot.z) < 38;
      let kind: 'yardA' | 'lot' | 'yardB' | 'mini' = 'mini';
      if (spot.clear >= 13.5) {
        kind = big[bigIdx % big.length];
        if (kind === 'lot' && !nearRoad) kind = 'yardB';
      }
      const els = kind === 'yardA' ? yardA() : kind === 'yardB' ? yardB() : kind === 'lot' ? lot(rand, zonesMade % 2 === 0) : mini();
      const roadYaw = (() => {
        let bs = 0; let bd = Infinity;
        for (let i = 1; i < ALTENBERGER.length; i++) { const d = segDist(spot.x, spot.z, ALTENBERGER[i - 1], ALTENBERGER[i]); if (d < bd) { bd = d; bs = i; } }
        const a2 = ALTENBERGER[bs - 1] ?? ALTENBERGER[0]; const b2 = ALTENBERGER[bs] ?? ALTENBERGER[1];
        return headingYaw(b2[0] - a2[0], b2[1] - a2[1]) / DEG;
      })();
      const yaws = kind === 'lot' ? [roadYaw, roadYaw + 90, 0, 90] : [0, 30, 60, 90, 120, 150, roadYaw];
      const at = pl.placeBest(els, spot.x, spot.z, yaws, Math.min(6, Math.floor(spot.clear / 2)), 3, OPEN);
      if (!at) { clr.blockDisc(spot.x, spot.z, 7); clr.compute(); continue; }
      if (kind === 'mini') bigIdx += 0; else bigIdx++;
      if (kind !== 'mini') pl.pad(kind === 'lot' ? 'lot' : 'yard', at.x, at.z, at.yaw);
      const label = { yardA: 'Compute Yard', yardB: 'Container Stack', lot: 'Parking Lot', mini: 'Crate Cluster' }[kind];
      const name = `${label} · ${nearestName(at.x, at.z)}`;
      pl.zone(`${slug(name)}-${zonesMade}`, name, at.x, at.z, kind === 'mini' ? 12 : 22);
      zonesMade++;
      clr.blockDisc(at.x, at.z, kind === 'mini' ? 16 : 28); clr.compute();
    }
  }

  // 3 ─ Altenberger Straße: parked cars/vans/shuttle + two Jersey-barrier checkpoints
  const roadLen = polylineLength(ALTENBERGER);
  const tramA = TRAM_STOP_A; const tramB = TRAM_STOP_B;
  const nearTram = (x: number, z: number) => segDist(x, z, tramA, tramB) < 16;
  const inArena = (x: number, z: number, m = 0) => Math.hypot(x - A.centerX, z - A.centerZ) < A.radius - m;
  const checkpoints: number[] = [];
  {
    // pick checkpoint stations: closest road points to the hub and to Science Park north
    const sp = nav.landmarks.find((l) => /science park 1\b/i.test(l.name)) ?? nav.landmarks.find((l) => /science park/i.test(l.name));
    const targets: Vec2[] = [hubAt ? [hubAt.x, hubAt.z] : [A.centerX, A.centerZ], sp ? [sp.x, sp.z] : [A.centerX + 80, A.centerZ]];
    for (const t of targets) {
      let bestS = -1; let bestD = Infinity;
      for (let s = 0; s < roadLen; s += 2) { const p = polylineAt(ALTENBERGER, s); if (!p) continue; const d = Math.hypot(p.x - t[0], p.z - t[1]); if (d < bestD && !nearTram(p.x, p.z)) { bestD = d; bestS = s; } }
      if (bestS >= 0) checkpoints.push(bestS);
    }
  }
  const roadOpts: FreeOpts = { bld: 1.6, water: 1.5, road: -1, occ: 0.3, keep: 1 };
  for (const cs of checkpoints) {
    const c0 = polylineAt(ALTENBERGER, cs);
    if (!c0 || !inArena(c0.x, c0.z)) continue;
    for (let k = 0; k < 3; k++) {
      const p = polylineAt(ALTENBERGER, cs + (k - 1) * 8); if (!p) continue;
      const nx = -p.tz; const nz = p.tx; const lat = k % 2 ? 2.1 : -2.1; const yaw = headingYaw(p.tx, p.tz) / DEG;
      pl.place([P('barrier', p.x + nx * lat - p.tx * 1.6, p.z + nz * lat - p.tz * 1.6, yaw, { core: true }), P('barrier', p.x + nx * lat + p.tx * 1.6, p.z + nz * lat + p.tz * 1.6, yaw + 4)], 0, 0, 0, roadOpts);
    }
    for (const side of [-1, 1]) {
      const p = polylineAt(ALTENBERGER, cs - 15); if (!p) continue;
      const nx = -p.tz; const nz = p.tx;
      for (let b = 0; b < 4; b++) {
        const lat = side * (4.6 + b * 1.3);
        pl.place([P('bollard', p.x + nx * lat, p.z + nz * lat, 0)], 0, 0, 0, roadOpts);
      }
      const q = polylineAt(ALTENBERGER, cs + 15); if (!q) continue;
      const qx = -q.tz; const qz = q.tx;
      for (let b = 0; b < 4; b++) pl.place([P('bollard', q.x + qx * side * (4.6 + b * 1.3), q.z + qz * side * (4.6 + b * 1.3), 0)], 0, 0, 0, roadOpts);
    }
    const s0 = polylineAt(ALTENBERGER, cs - 6);
    if (s0) {
      const nx = -s0.tz; const nz = s0.tx;
      pl.place([P('sign', s0.x + nx * 5.6, s0.z + nz * 5.6, headingYaw(s0.tx, s0.tz) / DEG + 90, { v: 0 })], 0, 0, 0, roadOpts);
    }
    pl.zone(`checkpoint-${checkpoints.indexOf(cs) + 1}`, checkpoints.indexOf(cs) ? 'Science Park Checkpoint' : 'Altenberger Checkpoint', c0.x, c0.z, 16);
  }
  {
    let shuttles = 0;
    for (let s = 6; s < roadLen; s += 8 + rand() * 5) {
      const p = polylineAt(ALTENBERGER, s); if (!p) continue;
      if (!inArena(p.x, p.z, 4) || nearTram(p.x, p.z)) continue;
      if (checkpoints.some((cs) => Math.abs(cs - s) < 20)) continue;
      if (rand() < 0.38) continue;
      const side = rand() < 0.5 ? -1 : 1;
      const nx = -p.tz * side; const nz = p.tx * side;
      const roll = rand();
      const type: VehicleType = roll < 0.07 && shuttles < 2 ? 2 : roll < 0.3 ? 1 : 0;
      if (type === 2) shuttles++;
      const off = type === 0 ? 5.3 : 5.5;
      // drive on the right: right-hand side heads along the tangent, the other side against it
      const yaw = headingYaw(p.tx * side, p.tz * side) + (rand() - 0.5) * 0.05;
      const color = type === 2 ? '#F1F2F0' : type === 1 ? VAN_COLORS[Math.floor(rand() * VAN_COLORS.length)] : CAR_COLORS[Math.floor(rand() * CAR_COLORS.length)];
      pl.place([V(p.x + nx * off, p.z + nz * off, yaw / DEG, type, color)], 0, 0, 0, roadOpts);
    }
  }

  // 4 ─ covered walkways / kiosks along the main rotation routes
  const routes: Vec2[][] = [];
  {
    const zs = plan.zones.filter((z) => !z.id.startsWith('checkpoint'));
    const inTree = new Set<number>([0]);
    while (zs.length && inTree.size < zs.length) {
      let best: [number, number, number] | null = null;
      for (const i of inTree) for (let j = 0; j < zs.length; j++) {
        if (inTree.has(j)) continue;
        const d = Math.hypot(zs[i].x - zs[j].x, zs[i].z - zs[j].z);
        if (!best || d < best[2]) best = [i, j, d];
      }
      if (!best) break;
      inTree.add(best[1]);
      const a2 = zs[best[0]]; const b2 = zs[best[1]];
      const len = best[2];
      if (len < 150 && len > a2.radius + b2.radius + 10) {
        const ux = (b2.x - a2.x) / len; const uz = (b2.z - a2.z) / len;
        routes.push([[a2.x + ux * (a2.radius - 4), a2.z + uz * (a2.radius - 4)], [b2.x - ux * (b2.radius - 4), b2.z - uz * (b2.radius - 4)]]);
      }
    }
  }
  routes.forEach((route, ri) => {
    const len = polylineLength(route);
    let k = 0;
    for (let s = 10; s < len; s += 22, k++) {
      const p = polylineAt(route, s); if (!p) continue;
      const side = (k + ri) % 2 ? 1 : -1;
      const nx = -p.tz * side; const nz = p.tx * side;
      const kind: PodKind = (k + ri) % 3 === 2 ? 'kiosk' : 'booth';
      const yaw = headingYaw(p.tx, p.tz) / DEG + (side > 0 ? 180 : 0);
      const els: El[] = kind === 'kiosk' ? pod('kiosk', rand) : [P('canopy', 0, 0, 0, { core: true, v: Math.floor(rand() * 4) }), P('barrier', 0, 2.6, 8)];
      pl.placeBest(els, p.x + nx * 3.5, p.z + nz * 3.5, [yaw, yaw + 12, yaw - 12], 6, 2, OPEN);
    }
  });

  // 5 ─ fill every remaining gap so cover is never more than ~15–20 m away
  {
    const kinds: PodKind[] = ['chevron', 'container', 'cases', 'kiosk', 'rack', 'chevron', 'booth', 'container'];
    const step = 13;
    let k = 0;
    for (let z = A.centerZ - A.radius; z <= A.centerZ + A.radius; z += step) {
      for (let x = A.centerX - A.radius; x <= A.centerX + A.radius; x += step) {
        const jx = x + (rand() - 0.5) * 5; const jz = z + (rand() - 0.5) * 5;
        if (!inArena(jx, jz, 12)) continue;
        if (field.nearestOcc(jx, jz) < 10.5) continue;
        if (field.inWater(jx, jz)) continue;
        const kind = kinds[k++ % kinds.length];
        pl.placeBest(pod(kind, rand), jx, jz, [rand() * 180, rand() * 180, 0], 3, 1.5, OPEN);
      }
    }
  }

  // 6 ─ perimeter beacon pylons
  {
    const n = Math.round((2 * Math.PI * A.radius) / 15);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const x = A.centerX + Math.cos(a) * A.radius; const z = A.centerZ + Math.sin(a) * A.radius;
      pl.place([P('pylon', x, z, -a / DEG)], 0, 0, 0, { bld: 1.2, water: 1.2, road: 4.6, occ: 0.6, keep: 1 });
    }
  }

  // 7 ─ arena spawn points: open ground near the action, clear of every collider
  {
    const cand: Array<{ x: number; z: number; score: number }> = [];
    for (let z = A.centerZ - A.radius; z <= A.centerZ + A.radius; z += 7) {
      for (let x = A.centerX - A.radius; x <= A.centerX + A.radius; x += 7) {
        if (!inArena(x, z, A.radius * 0.12)) continue;
        const r: Rect = { x, z, hx: 0.1, hz: 0.1, yaw: 0 };
        if (!field.free(r, { bld: 3, water: 3, road: 4.5, occ: 2.6, keep: 0 })) continue;
        const clear = plan.colliders.every((c) => x < c.minX - 2.5 || x > c.maxX + 2.5 || z < c.minZ - 2.5 || z > c.maxZ + 2.5);
        if (!clear) continue;
        const occ = field.nearestOcc(x, z);
        const zoneD = Math.min(...plan.zones.map((zn) => Math.abs(Math.hypot(zn.x - x, zn.z - z) - zn.radius - 6)));
        cand.push({ x, z, score: zoneD + Math.max(0, occ - 8) * 0.5 + rand() * 4 });
      }
    }
    cand.sort((a, b) => a.score - b.score);
    for (const c of cand) {
      if (plan.spawns.length >= 32) break;
      if (plan.spawns.some((s) => Math.hypot(s.x - c.x, s.z - c.z) < 24)) continue;
      const near = nav.landmarks.reduce<{ name: string; d: number } | null>((b, l) => { const d = Math.hypot(l.x - c.x, l.z - c.z); return !b || d < b.d ? { name: l.name, d } : b; }, null);
      plan.spawns.push({ x: c.x, y: 0, z: c.z, landmark: near?.name });
    }
  }

  return plan;
}

// ───────────────────────────────────────────────────────────── geometry helpers (browser side)

type Geo = THREE.BufferGeometry;

function trs(x: number, y: number, z: number, yaw = 0, sx = 1, sy = sx, sz = sx, pitch = 0, roll = 0): THREE.Matrix4 {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ'));
  return new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sx, sy, sz));
}

/** Normalise to non-indexed position/normal/uv/color(rgba) so everything merges. Alpha = paint mask. */
function fin(g: Geo, color: THREE.ColorRepresentation = '#ffffff', mask = 0): Geo {
  let ng = g;
  if (g.index) { ng = g.toNonIndexed(); g.dispose(); }
  for (const name of Object.keys(ng.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'uv' && name !== 'color') ng.deleteAttribute(name);
  ng.morphAttributes = {};
  ng.clearGroups();
  const count = ng.attributes.position.count;
  if (!ng.attributes.normal) ng.computeVertexNormals();
  if (!ng.attributes.uv) ng.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(count * 2), 2));
  const existing = ng.attributes.color as THREE.BufferAttribute | undefined;
  if (!existing || existing.itemSize !== 4) {
    const c = new THREE.Color(color);
    const arr = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      arr[i * 4] = existing ? existing.getX(i) : c.r; arr[i * 4 + 1] = existing ? existing.getY(i) : c.g;
      arr[i * 4 + 2] = existing ? existing.getZ(i) : c.b; arr[i * 4 + 3] = mask;
    }
    ng.setAttribute('color', new THREE.Float32BufferAttribute(arr, 4));
  }
  return ng;
}

function box(w: number, h: number, d: number, color: THREE.ColorRepresentation, mask: number, x = 0, y = 0, z = 0, yaw = 0, pitch = 0, roll = 0): Geo {
  const g = fin(new THREE.BoxGeometry(w, h, d), color, mask);
  g.applyMatrix4(trs(x, y, z, yaw, 1, 1, 1, pitch, roll));
  return g;
}

/** Box whose UVs follow world metres (for tiling textures). */
function boxUv(w: number, h: number, d: number, color: THREE.ColorRepresentation, x = 0, y = 0, z = 0, yaw = 0, uvScale = 1): Geo {
  const b = new THREE.BoxGeometry(w, h, d);
  const uv = b.attributes.uv as THREE.BufferAttribute;
  const dims: Array<[number, number]> = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) for (let k = 0; k < 4; k++) { const i = f * 4 + k; uv.setXY(i, uv.getX(i) * dims[f][0] * uvScale, uv.getY(i) * dims[f][1] * uvScale); }
  const g = fin(b, color, 0);
  g.applyMatrix4(trs(x, y, z, yaw));
  return g;
}

function cyl(rt: number, rb: number, h: number, seg: number, color: THREE.ColorRepresentation, mask: number, x = 0, y = 0, z = 0, alongZ = false, alongX = false): Geo {
  const g = fin(new THREE.CylinderGeometry(rt, rb, h, seg), color, mask);
  if (alongZ) g.rotateX(Math.PI / 2);
  if (alongX) g.rotateZ(Math.PI / 2);
  g.translate(x, y, z);
  return g;
}

/** Box with the top face narrowed/shifted (car cabins, windscreens). */
function taperBox(w: number, h: number, d: number, topW: number, topD: number, topShift: number, color: THREE.ColorRepresentation, mask: number, x: number, y: number, z: number): Geo {
  const b = new THREE.BoxGeometry(w, h, d).toNonIndexed();
  const pos = b.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    if (pos.getY(i) > 0) pos.setXYZ(i, pos.getX(i) * (topW / w) + topShift, pos.getY(i), pos.getZ(i) * (topD / d));
  }
  b.computeVertexNormals();
  const g = fin(b, color, mask);
  g.translate(x, y + h / 2, z);
  return g;
}

interface UvRect { u0: number; v0: number; u1: number; v1: number }
function atlasRect(x: number, y: number, w: number, h: number, W: number, H: number): UvRect {
  return { u0: x / W, u1: (x + w) / W, v0: 1 - (y + h) / H, v1: 1 - y / H };
}

/** Vertical plane facing +Z with atlas UVs. */
function quad(w: number, h: number, r: UvRect): Geo {
  const g = new THREE.PlaneGeometry(w, h);
  const uv = g.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, r.u0 + uv.getX(i) * (r.u1 - r.u0), r.v0 + uv.getY(i) * (r.v1 - r.v0));
  return fin(g, '#ffffff', 0);
}

function mergeAll(parts: Geo[]): Geo {
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!merged) throw new Error('TacticalArenaLayer: geometry merge failed');
  return merged;
}

/** Collects static geometry per material and merges into one draw call each. */
class Batch {
  readonly parts: Geo[] = [];
  add(g: Geo, m?: THREE.Matrix4): void { if (m) g.applyMatrix4(m); this.parts.push(g); }
  addAll(list: Geo[], m: THREE.Matrix4): void { for (const g of list) this.add(g.clone(), m); }
  build(): Geo | null {
    if (!this.parts.length) return null;
    const merged = mergeAll(this.parts.splice(0));
    // static meshes are never instanced: alpha (paint mask) → 1 so opaque output stays opaque
    const col = merged.attributes.color as THREE.BufferAttribute | undefined;
    if (col && col.itemSize === 4) { for (let i = 0; i < col.count; i++) col.setW(i, 1); col.needsUpdate = true; }
    merged.computeBoundingSphere();
    return merged;
  }
}

// ── square box truss (F34-style), length along +X starting at origin
function trussGeo(len: number, color: string): Geo[] {
  const parts: Geo[] = [];
  const e = 0.145;
  for (const [y, z] of [[-e, -e], [-e, e], [e, -e], [e, e]]) parts.push(box(len, 0.048, 0.048, color, 0, len / 2, y, z));
  const n = Math.max(1, Math.round(len / 0.5));
  const seg = len / n;
  const diag = Math.hypot(seg, 2 * e);
  const ang = Math.atan2(2 * e, seg);
  for (let i = 0; i < n; i++) {
    const cx = seg * (i + 0.5); const flip = i % 2 ? 1 : -1;
    parts.push(box(diag, 0.022, 0.022, color, 0, cx, 0, -e, 0, 0, flip * ang)); // front face, in XY plane
    parts.push(box(diag, 0.022, 0.022, color, 0, cx, 0, e, 0, 0, -flip * ang));
    parts.push(box(diag, 0.022, 0.022, color, 0, cx, -e, 0, flip * ang)); // bottom face, in XZ plane
    parts.push(box(diag, 0.022, 0.022, color, 0, cx, e, 0, -flip * ang));
  }
  return parts;
}

// ── vehicles (local: +X forward, ground at y = 0). Paint mask 1 = takes the instance colour.
function wheelSet(xs: number[], r: number, track: number, w: number): Geo[] {
  const out: Geo[] = [];
  for (const x of xs) for (const s of [-1, 1]) {
    out.push(cyl(r, r, w, 16, '#141516', 0, x, r, s * track, true));
    out.push(cyl(r * 0.58, r * 0.58, w + 0.02, 10, '#9aa0a6', 0, x, r, s * track, true));
  }
  return out;
}
function plates(x: number, y: number, flipX: boolean): Geo[] {
  const sx = flipX ? -1 : 1;
  return [box(0.03, 0.11, 0.52, '#f2f2f2', 0, x, y, 0), box(0.035, 0.11, 0.05, '#1f4fa8', 0, x + sx * 0.002, y, -0.235), box(0.036, 0.02, 0.4, '#c8102e', 0, x + sx * 0.003, y + 0.035, 0.03)];
}

function carGeometry(): Geo {
  const p: Geo[] = [];
  p.push(box(4.5, 0.56, 1.78, '#ffffff', 1, 0, 0.62, 0));
  p.push(taperBox(4.2, 0.1, 1.74, 3.9, 1.7, 0, '#ffffff', 1, 0.05, 0.9, 0));
  p.push(taperBox(2.55, 0.5, 1.64, 1.45, 1.3, -0.22, '#1b242b', 0, -0.25, 0.98, 0));
  p.push(box(1.42, 0.05, 1.3, '#ffffff', 1, -0.47, 1.5, 0));
  p.push(box(0.26, 0.34, 1.76, '#1d1f21', 0, 2.24, 0.48, 0), box(0.26, 0.34, 1.76, '#1d1f21', 0, -2.24, 0.48, 0));
  p.push(box(0.05, 0.14, 0.7, '#18191a', 0, 2.27, 0.7, 0));
  for (const s of [-1, 1]) {
    p.push(box(0.06, 0.12, 0.42, '#eef2f5', 0, 2.26, 0.8, s * 0.6));
    p.push(box(0.06, 0.12, 0.4, '#b3121a', 0, -2.26, 0.82, s * 0.6));
    p.push(box(0.14, 0.08, 0.18, '#ffffff', 1, 0.72, 1.02, s * 0.98));
    p.push(box(3.0, 0.07, 0.02, '#2a2c2e', 0, 0, 0.37, s * 0.9));
    p.push(box(0.02, 0.5, 0.02, '#2a2c2e', 0, 0.1, 0.65, s * 0.9), box(0.02, 0.5, 0.02, '#2a2c2e', 0, -1.15, 0.65, s * 0.9));
    p.push(box(0.16, 0.03, 0.04, '#3a3c3e', 0, -0.2, 0.83, s * 0.9));
  }
  p.push(...plates(2.39, 0.46, false), ...plates(-2.39, 0.5, true));
  p.push(...wheelSet([1.42, -1.42], 0.33, 0.8, 0.24));
  return mergeAll(p);
}

function vanGeometry(): Geo {
  const p: Geo[] = [];
  p.push(box(4.0, 1.95, 1.96, '#ffffff', 1, -0.66, 1.33, 0));
  p.push(box(1.35, 0.98, 1.94, '#ffffff', 1, 2.0, 0.86, 0));
  p.push(taperBox(1.35, 0.9, 1.9, 0.5, 1.86, -0.42, '#1b242b', 0, 1.98, 1.35, 0));
  p.push(box(0.26, 0.36, 1.96, '#1d1f21', 0, 2.62, 0.52, 0), box(0.2, 0.3, 1.96, '#1d1f21', 0, -2.66, 0.5, 0));
  p.push(box(0.05, 0.22, 0.9, '#18191a', 0, 2.68, 0.9, 0));
  for (const s of [-1, 1]) {
    p.push(box(0.06, 0.16, 0.36, '#eef2f5', 0, 2.67, 1.08, s * 0.7));
    p.push(box(0.06, 0.34, 0.12, '#b3121a', 0, -2.67, 1.0, s * 0.88));
    p.push(box(0.14, 0.22, 0.1, '#202224', 0, 1.6, 1.45, s * 1.05));
    p.push(box(0.02, 1.6, 0.02, '#2a2c2e', 0, 0.2, 1.2, s * 0.985), box(2.6, 0.02, 0.02, '#2a2c2e', 0, -0.9, 1.92, s * 0.985));
    p.push(box(3.9, 0.1, 0.02, '#2a2c2e', 0, -0.66, 0.42, s * 0.985));
  }
  p.push(box(0.02, 1.7, 0.02, '#2a2c2e', 0, -2.665, 1.25, 0));
  p.push(...plates(2.76, 0.52, false), ...plates(-2.77, 0.5, true));
  p.push(...wheelSet([1.8, -1.65], 0.36, 0.86, 0.26));
  return mergeAll(p);
}

function shuttleGeometry(): Geo {
  const p: Geo[] = [];
  p.push(box(6.0, 1.0, 2.06, '#ffffff', 1, 0, 0.82, 0));
  p.push(box(5.86, 0.98, 2.0, '#16202a', 0, 0, 1.8, 0));
  for (let i = 0; i < 6; i++) p.push(box(0.12, 0.98, 2.04, '#ffffff', 1, -2.75 + i * 1.1, 1.8, 0));
  p.push(box(6.0, 0.46, 2.06, '#ffffff', 1, 0, 2.52, 0));
  p.push(box(3.4, 0.16, 1.6, '#d5d9dc', 0, -0.5, 2.83, 0));
  p.push(box(6.04, 0.16, 2.08, JKU_TEAL, 0, 0, 1.2, 0));
  p.push(box(6.04, 0.05, 2.08, JKU_TEAL, 0, 0, 2.3, 0));
  p.push(box(0.04, 0.2, 1.3, '#ffb347', 0, 3.02, 2.48, 0));
  p.push(box(0.2, 0.3, 2.06, '#1d1f21', 0, 3.0, 0.48, 0), box(0.2, 0.3, 2.06, '#1d1f21', 0, -3.0, 0.48, 0));
  for (const s of [-1, 1]) {
    p.push(box(0.05, 0.14, 0.4, '#eef2f5', 0, 3.02, 0.82, s * 0.72));
    p.push(box(0.05, 0.3, 0.14, '#b3121a', 0, -3.02, 0.9, s * 0.86));
    p.push(box(1.0, 1.9, 0.02, '#1c2630', 0, 1.6, 1.3, s * 1.035));
  }
  p.push(...plates(3.12, 0.5, false), ...plates(-3.12, 0.5, true));
  p.push(...wheelSet([2.1, -2.1], 0.4, 0.9, 0.28));
  return mergeAll(p);
}

// ── containers: body (corrugated, instance-tinted), frame (paint mask), stencils (decal)
function containerBodyGeometry(W: number, H: number): Geo {
  const g = new THREE.BoxGeometry(CL - 0.02, CH - 0.04, CW - 0.02);
  const uv = g.attributes.uv as THREE.BufferAttribute;
  const side = atlasRect(0, 0, 1024, 440, W, H);
  const door = atlasRect(0, 448, 256, 272, W, H);
  const blank = atlasRect(256, 448, 256, 272, W, H);
  const roof = atlasRect(512, 448, 512, 208, W, H);
  const faces = [door, blank, roof, roof, side, side];
  for (let f = 0; f < 6; f++) {
    const r = faces[f];
    for (let k = 0; k < 4; k++) { const i = f * 4 + k; uv.setXY(i, r.u0 + uv.getX(i) * (r.u1 - r.u0), r.v0 + uv.getY(i) * (r.v1 - r.v0)); }
  }
  const out = fin(g, '#ffffff', 1);
  out.translate(0, CH / 2, 0);
  return out;
}

function containerFrameGeometry(): Geo {
  const p: Geo[] = [];
  const hx = CL / 2; const hz = CW / 2;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    p.push(box(0.16, CH, 0.16, '#c4c4c4', 1, sx * (hx - 0.07), CH / 2, sz * (hz - 0.07)));
    for (const y of [0.07, CH - 0.07]) p.push(box(0.2, 0.13, 0.2, '#8a8a8a', 1, sx * (hx - 0.08), y, sz * (hz - 0.08)));
  }
  for (const sz of [-1, 1]) {
    p.push(box(CL, 0.17, 0.13, '#c9c9c9', 1, 0, 0.085, sz * (hz - 0.055)));
    p.push(box(CL, 0.12, 0.11, '#c9c9c9', 1, 0, CH - 0.06, sz * (hz - 0.045)));
    p.push(box(0.5, 0.12, 0.02, '#1a1a1a', 0, -1.2, 0.09, sz * (hz + 0.005)), box(0.5, 0.12, 0.02, '#1a1a1a', 0, 1.2, 0.09, sz * (hz + 0.005)));
  }
  for (const sx of [-1, 1]) {
    p.push(box(0.13, 0.2, CW, '#c9c9c9', 1, sx * (hx - 0.055), 0.1, 0));
    p.push(box(0.13, 0.24, CW, '#c9c9c9', 1, sx * (hx - 0.055), CH - 0.12, 0));
  }
  // door gear on +X
  for (const z of [-0.95, -0.3, 0.3, 0.95]) {
    p.push(cyl(0.024, 0.024, CH - 0.34, 6, '#9a9a9a', 1, hx + 0.035, CH / 2, z));
    p.push(box(0.05, 0.06, 0.22, '#7a7a7a', 1, hx + 0.05, 1.15, z + (z > 0 ? -0.1 : 0.1)));
    for (const y of [0.32, CH - 0.32]) p.push(box(0.05, 0.08, 0.08, '#7a7a7a', 1, hx + 0.03, y, z));
  }
  p.push(box(0.02, CH - 0.3, 0.03, '#2a2a2a', 0, hx + 0.012, CH / 2, 0));
  p.push(box(0.012, 0.18, 0.28, '#d8d2c0', 0, hx + 0.02, 1.55, -0.62));
  return mergeAll(p);
}

// ───────────────────────────────────────────────────────────── canvas textures

function makeCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('TacticalArenaLayer: 2D canvas unavailable');
  return { canvas, ctx };
}
function canvasTexture(canvas: HTMLCanvasElement, repeat: boolean, srgb = true): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(canvas);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  if (repeat) { t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.RepeatWrapping; }
  t.needsUpdate = true;
  return t;
}

function grain(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, rand: () => number, n: number, alpha: number, light = false): void {
  for (let i = 0; i < n; i++) {
    const v = light ? 255 : Math.floor(rand() * 60);
    ctx.fillStyle = `rgba(${v},${v},${v},${rand() * alpha})`;
    ctx.fillRect(x + rand() * w, y + rand() * h, 1 + rand() * 2, 1 + rand() * 2);
  }
}

/** Light-grey corrugated container atlas (tinted per instance). Same canvas drives the bump map. */
function drawContainerAtlas(ctx: CanvasRenderingContext2D, rand: () => number): void {
  ctx.fillStyle = '#d6d6d6'; ctx.fillRect(0, 0, 1024, 1024);
  const ribs = (x0: number, y0: number, w: number, h: number, pitch: number, vertical: boolean) => {
    const n = Math.round((vertical ? w : h) / pitch);
    for (let i = 0; i < n; i++) {
      const p0 = (vertical ? x0 : y0) + i * pitch;
      const g = vertical ? ctx.createLinearGradient(p0, 0, p0 + pitch, 0) : ctx.createLinearGradient(0, p0, 0, p0 + pitch);
      g.addColorStop(0, '#a9a9a9'); g.addColorStop(0.18, '#e6e6e6'); g.addColorStop(0.5, '#f0f0f0'); g.addColorStop(0.62, '#c4c4c4'); g.addColorStop(0.82, '#9c9c9c'); g.addColorStop(1, '#b4b4b4');
      ctx.fillStyle = g;
      if (vertical) ctx.fillRect(p0, y0, pitch, h); else ctx.fillRect(x0, p0, w, pitch);
    }
  };
  // side (1024×440): ~22 trapezoid ribs across 6 m
  ribs(0, 0, 1024, 440, 1024 / 22, true);
  // ends
  ribs(256, 448, 256, 272, 256 / 7, true);
  // doors (0,448,256,272): two leaves with vertical pressings
  ctx.fillStyle = '#cfcfcf'; ctx.fillRect(0, 448, 256, 272);
  for (const lx of [0, 128]) {
    for (let i = 0; i < 4; i++) {
      const x = lx + 10 + i * 29;
      const g = ctx.createLinearGradient(x, 0, x + 24, 0);
      g.addColorStop(0, '#b0b0b0'); g.addColorStop(0.5, '#ececec'); g.addColorStop(1, '#a8a8a8');
      ctx.fillStyle = g; ctx.fillRect(x, 470, 24, 228);
    }
  }
  ctx.fillStyle = '#7d7d7d'; ctx.fillRect(126, 448, 4, 272);
  // roof (512,448,512,208): low dents
  ctx.fillStyle = '#d0d0d0'; ctx.fillRect(512, 448, 512, 208);
  for (let i = 0; i < 9; i++) { ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.08)'; ctx.fillRect(512 + i * 57, 448, 30, 208); }
  // grime: bottom edge, rust streaks, scuffs
  for (const [x0, y0, w, h] of [[0, 0, 1024, 440], [0, 448, 512, 272]] as Array<[number, number, number, number]>) {
    const g = ctx.createLinearGradient(0, y0 + h * 0.65, 0, y0 + h);
    g.addColorStop(0, 'rgba(60,45,30,0)'); g.addColorStop(1, 'rgba(60,45,30,0.38)');
    ctx.fillStyle = g; ctx.fillRect(x0, y0 + h * 0.65, w, h * 0.35);
    for (let i = 0; i < 26; i++) {
      const x = x0 + rand() * w; const len = 20 + rand() * h * 0.6;
      ctx.fillStyle = `rgba(${90 + rand() * 40},${55 + rand() * 20},${30},${0.08 + rand() * 0.14})`;
      ctx.fillRect(x, y0 + rand() * 30, 2 + rand() * 4, len);
    }
    grain(ctx, x0, y0, w, h, rand, 2600, 0.12);
  }
  grain(ctx, 512, 448, 512, 208, rand, 900, 0.1);
}

const SPONSORS = ['COMPILE & CO', 'LINZ AI LAB', 'PATCH//DECK', 'KERNEL CAFÉ', 'LIT HACKERS', 'RAM & RAMEN', 'STACKTRACE', 'DANUBE DEVS'];
const POSTERS: Array<{ top: string; big: string; sub: string; accent: string }> = [
  { top: 'JKU LINZ · 2026', big: 'CODEX\nARENA', sub: 'DROP IN · PATCH · SURVIVE', accent: '#F2A33A' },
  { top: 'HACK NODES ONLINE', big: 'OWN\nTHE GRID', sub: 'WI-FI · TURRETS · TRAM', accent: '#4FB7B0' },
  { top: 'LIVE CODE PATCHING', big: 'SHIP\nIT HOT', sub: 'PATCH DECK · KEY C', accent: '#E5484D' },
  { top: 'SCIENCE PARK ↔ KEPLER', big: 'ROTATE\nFAST', sub: 'OUTAGE CLOSES IN 120 s', accent: '#5AA9E6' },
];

/** Decal atlas (2048²): banner, container stencils, sponsor fascias, posters, shuttle livery, signs. */
const DA = {
  W: 2048, H: 2048,
  banner: [0, 0, 2048, 256],
  stencil: [0, 256, 1024, 128],
  stencil2: [1024, 256, 1024, 128],
  sponsor: (i: number) => [(i % 4) * 512, 384 + Math.floor(i / 4) * 96, 512, 96] as const,
  poster: (i: number) => [i * 384, 576, 384, 480] as const,
  shuttle: [1536, 576, 512, 128],
  limit: [1536, 704, 512, 128],
  checkpoint: [1536, 832, 512, 192],
  door: [1536, 1024, 512, 64],
  floorLogo: [0, 1088, 1024, 512],
} as const;
type DaRect = readonly [number, number, number, number];
const daUv = (r: DaRect) => atlasRect(r[0], r[1], r[2], r[3], DA.W, DA.H);

function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number, weight: string, size: number, family: string): void {
  let s = size;
  ctx.font = `${weight} ${s}px ${family}`;
  while (ctx.measureText(text).width > maxW && s > 8) { s -= 2; ctx.font = `${weight} ${s}px ${family}`; }
}

function drawDecalAtlas(ctx: CanvasRenderingContext2D): void {
  ctx.clearRect(0, 0, DA.W, DA.H);
  ctx.textBaseline = 'middle';
  // ── stage banner
  {
    const [x, y, w, h] = DA.banner;
    ctx.fillStyle = '#0c0d0f'; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#F2A33A'; ctx.fillRect(x, y, w, 14); ctx.fillRect(x, y + h - 14, w, 14);
    for (let i = 0; i < 18; i++) { ctx.fillStyle = i % 2 ? '#F2A33A' : '#0c0d0f'; ctx.beginPath(); ctx.moveTo(x + i * 36, y + h - 14); ctx.lineTo(x + i * 36 + 24, y + 14); ctx.lineTo(x + i * 36 + 36, y + 14); ctx.lineTo(x + i * 36 + 12, y + h - 14); ctx.fill(); }
    ctx.fillStyle = '#ECE6DA'; fitText(ctx, 'LINZ // CODEX ARENA', 1180, '800', 168, FONT_DISPLAY);
    ctx.textAlign = 'center'; ctx.fillText('LINZ // CODEX ARENA', x + w / 2 + 20, y + h / 2 + 6);
    ctx.font = `600 40px ${FONT_DISPLAY}`; ctx.fillStyle = '#F2A33A'; ctx.textAlign = 'right';
    ctx.fillText('JKU PROGRAMMING CHAMPIONSHIP', x + w - 40, y + 64); ctx.fillStyle = '#4FB7B0'; ctx.fillText('BATTLE ROYALE HACKATHON', x + w - 40, y + h - 60);
    ctx.textAlign = 'left'; ctx.fillStyle = '#4FB7B0'; ctx.font = `700 54px ${FONT_MONO}`; ctx.fillText('</>', x + 700 - 600, y + h / 2);
  }
  // ── container stencils (white paint, worn)
  {
    const [x, y, w, h] = DA.stencil;
    ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(236,233,224,0.94)';
    fitText(ctx, 'JKU COMPUTE NODE', w - 40, '800', 92, FONT_DISPLAY); ctx.fillText('JKU COMPUTE NODE', x + 16, y + h / 2 + 4);
    const [x2, y2, w2, h2] = DA.stencil2;
    ctx.fillStyle = 'rgba(236,233,224,0.92)'; ctx.font = `600 52px ${FONT_MONO}`;
    ctx.fillText('LNZ 4040 22G1 · ARENA', x2 + 16, y2 + h2 / 2);
    ctx.strokeStyle = 'rgba(236,233,224,0.9)'; ctx.lineWidth = 6; ctx.strokeRect(x2 + w2 - 120, y2 + 18, 96, 92);
    ctx.font = `800 54px ${FONT_DISPLAY}`; ctx.textAlign = 'center'; ctx.fillText('JKU', x2 + w2 - 72, y2 + 66); ctx.textAlign = 'left';
    // wear: knock holes in the stencil paint
    ctx.globalCompositeOperation = 'destination-out';
    const rnd = mulberry32(77);
    for (let i = 0; i < 520; i++) { ctx.fillStyle = `rgba(0,0,0,${0.3 + rnd() * 0.7})`; ctx.fillRect(rnd() * 2048, 256 + rnd() * 128, 2 + rnd() * 5, 2 + rnd() * 4); }
    ctx.globalCompositeOperation = 'source-over';
  }
  // ── sponsor fascias
  SPONSORS.forEach((name, i) => {
    const [x, y, w, h] = DA.sponsor(i);
    const accent = ACCENTS[i % ACCENTS.length];
    ctx.fillStyle = '#121416'; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = accent; ctx.fillRect(x, y, 16, h); ctx.fillRect(x + w - 6, y, 6, h);
    ctx.fillStyle = '#ECE6DA'; ctx.textAlign = 'left'; fitText(ctx, name, w - 150, '800', 66, FONT_DISPLAY); ctx.fillText(name, x + 36, y + h / 2 + 3);
    ctx.fillStyle = accent; ctx.font = `600 22px ${FONT_MONO}`; ctx.textAlign = 'right'; ctx.fillText('SPONSOR', x + w - 20, y + 26); ctx.fillText(`#${(i + 1).toString().padStart(2, '0')}`, x + w - 20, y + h - 22);
  });
  // ── posters
  POSTERS.forEach((p, i) => {
    const [x, y, w, h] = DA.poster(i);
    const g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, '#16191c'); g.addColorStop(1, '#0b0c0e');
    ctx.fillStyle = g; ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = p.accent; ctx.lineWidth = 3;
    for (let k = 0; k < 9; k++) { ctx.globalAlpha = 0.12 + k * 0.02; ctx.beginPath(); ctx.arc(x + w * 0.72, y + h * 0.42, 40 + k * 22, 0, Math.PI * 2); ctx.stroke(); }
    ctx.globalAlpha = 1;
    ctx.fillStyle = p.accent; ctx.fillRect(x + 24, y + 24, 60, 8);
    ctx.textAlign = 'left'; ctx.fillStyle = p.accent; ctx.font = `600 22px ${FONT_MONO}`; ctx.fillText(p.top, x + 24, y + 60);
    ctx.fillStyle = '#ECE6DA';
    p.big.split('\n').forEach((line, li) => { fitText(ctx, line, w - 48, '800', 112, FONT_DISPLAY); ctx.fillText(line, x + 22, y + 170 + li * 104); });
    ctx.fillStyle = p.accent; ctx.fillRect(x + 24, y + h - 92, w - 48, 3);
    ctx.fillStyle = '#ECE6DA'; ctx.font = `600 24px ${FONT_DISPLAY}`; ctx.fillText(p.sub, x + 24, y + h - 60);
    ctx.fillStyle = '#A59F94'; ctx.font = `500 18px ${FONT_MONO}`; ctx.fillText('LINZ://ROYALE  ·  JKU', x + 24, y + h - 30);
  });
  // ── shuttle livery
  {
    const [x, y, w, h] = DA.shuttle;
    ctx.fillStyle = JKU_TEAL; ctx.textAlign = 'left'; fitText(ctx, 'JKU SHUTTLE', w - 150, '800', 88, FONT_DISPLAY); ctx.fillText('JKU SHUTTLE', x + 10, y + h / 2);
    ctx.fillStyle = '#5e666d'; ctx.font = `600 24px ${FONT_MONO}`; ctx.textAlign = 'right'; ctx.fillText('e-CAMPUS', x + w - 10, y + 36); ctx.fillText('LINE 77', x + w - 10, y + h - 30);
  }
  // ── arena limit plate
  {
    const [x, y, w, h] = DA.limit;
    ctx.fillStyle = '#121416'; ctx.fillRect(x, y, w, h);
    for (let i = 0; i < 12; i++) { ctx.fillStyle = i % 2 ? '#E8621C' : '#121416'; ctx.fillRect(x + i * 44, y, 44, 18); ctx.fillRect(x + i * 44, y + h - 18, 44, 18); }
    ctx.fillStyle = '#ECE6DA'; ctx.textAlign = 'center'; fitText(ctx, 'ARENA LIMIT · OUTAGE BEYOND', w - 30, '800', 50, FONT_DISPLAY); ctx.fillText('ARENA LIMIT · OUTAGE BEYOND', x + w / 2, y + h / 2 + 2);
  }
  // ── checkpoint sign
  {
    const [x, y, w, h] = DA.checkpoint;
    ctx.fillStyle = '#F4C300'; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#111'; ctx.fillRect(x + 10, y + 10, w - 20, h - 20);
    ctx.fillStyle = '#F4C300'; ctx.textAlign = 'center'; fitText(ctx, 'CHECKPOINT', w - 60, '800', 90, FONT_DISPLAY); ctx.fillText('CHECKPOINT', x + w / 2, y + 74);
    ctx.font = `600 30px ${FONT_MONO}`; ctx.fillStyle = '#ECE6DA'; ctx.fillText('ALTENBERGER STR. · ARENA', x + w / 2, y + 140);
  }
  // ── door stencil
  {
    const [x, y, w, h] = DA.door;
    ctx.fillStyle = 'rgba(236,233,224,0.9)'; ctx.textAlign = 'left'; ctx.font = `700 40px ${FONT_MONO}`; ctx.fillText('NODE 20FT  MGW 30480', x + 8, y + h / 2 + 2);
  }
  // ── hub floor logo (transparent paint on the rubber floor)
  {
    const [x, y, w, h] = DA.floorLogo;
    ctx.clearRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(242,163,58,0.85)'; ctx.lineWidth = 14; ctx.beginPath(); ctx.arc(x + w / 2, y + h / 2, h / 2 - 16, 0, Math.PI * 2); ctx.stroke();
    ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(x + w / 2, y + h / 2, h / 2 - 46, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = 'rgba(236,230,218,0.82)'; ctx.textAlign = 'center'; fitText(ctx, 'CODEX', 360, '800', 170, FONT_DISPLAY); ctx.fillText('CODEX', x + w / 2, y + h / 2 - 34);
    ctx.fillStyle = 'rgba(79,183,176,0.85)'; ctx.font = `700 46px ${FONT_MONO}`; ctx.fillText('ARENA://LNZ', x + w / 2, y + h / 2 + 76);
  }
  ctx.textAlign = 'left';
}

/** Ground pads (asphalt lots, compute yard, hub rubber floor) — one 2048² atlas, cells 1024². */
const PAD_CELL: Record<PadKind, [number, number]> = { hub: [0, 0], lot: [1024, 0], yard: [0, 1024] };
function drawPads(ctx: CanvasRenderingContext2D, rand: () => number): void {
  for (const kind of Object.keys(PAD_CELL) as PadKind[]) {
    const [cx, cy] = PAD_CELL[kind];
    const [w, d] = PAD_SIZE[kind];
    const s = 1024 / Math.max(w, d);
    const W = w * s; const H = d * s;
    const m = (v: number) => v * s;
    ctx.save(); ctx.translate(cx, cy);
    if (kind === 'hub') {
      ctx.fillStyle = '#2a2d30'; ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 2;
      for (let x = 0; x <= w; x += 2) { ctx.beginPath(); ctx.moveTo(m(x), 0); ctx.lineTo(m(x), H); ctx.stroke(); }
      for (let z = 0; z <= d; z += 2) { ctx.beginPath(); ctx.moveTo(0, m(z)); ctx.lineTo(W, m(z)); ctx.stroke(); }
      grain(ctx, 0, 0, W, H, rand, 5000, 0.16);
      grain(ctx, 0, 0, W, H, rand, 1500, 0.05, true);
      // hazard stripe in front of the stage (stage front edge ≈ local z −2.4 → pad z ≈ 17.6 m from top)
      const fy = m(d / 2 + 0.6); // just south of the stage stairs
      for (let i = 0; i < w * 2; i++) { ctx.fillStyle = i % 2 ? '#F2A33A' : '#151618'; ctx.beginPath(); ctx.moveTo(m(i * 0.5), fy); ctx.lineTo(m(i * 0.5 + 0.5), fy); ctx.lineTo(m(i * 0.5 + 0.9), fy + m(0.5)); ctx.lineTo(m(i * 0.5 + 0.4), fy + m(0.5)); ctx.fill(); }
      ctx.strokeStyle = 'rgba(79,183,176,0.7)'; ctx.lineWidth = m(0.18); ctx.strokeRect(m(0.6), m(0.6), W - m(1.2), H - m(1.2));
      ctx.setLineDash([m(1.2), m(0.8)]); ctx.strokeStyle = 'rgba(236,230,218,0.35)'; ctx.lineWidth = m(0.12);
      ctx.beginPath(); ctx.moveTo(W / 2, fy + m(1)); ctx.lineTo(W / 2, H - m(1)); ctx.stroke(); ctx.setLineDash([]);
    } else {
      // asphalt
      ctx.fillStyle = kind === 'lot' ? '#3c3e41' : '#4a4b4c'; ctx.fillRect(0, 0, W, H);
      grain(ctx, 0, 0, W, H, rand, 9000, 0.22);
      grain(ctx, 0, 0, W, H, rand, 3000, 0.06, true);
      for (let i = 0; i < 8; i++) { ctx.fillStyle = `rgba(20,18,16,${0.12 + rand() * 0.16})`; ctx.beginPath(); ctx.ellipse(rand() * W, rand() * H, 20 + rand() * 50, 12 + rand() * 30, rand() * 3, 0, Math.PI * 2); ctx.fill(); }
      // patch seams
      ctx.strokeStyle = 'rgba(15,15,15,0.45)'; ctx.lineWidth = 3;
      for (let i = 0; i < 5; i++) { ctx.beginPath(); let px = rand() * W; let py = 0; ctx.moveTo(px, py); while (py < H) { px += (rand() - 0.5) * 40; py += 30 + rand() * 40; ctx.lineTo(px, py); } ctx.stroke(); }
      ctx.fillStyle = '#E9E6DC'; ctx.strokeStyle = '#E9E6DC';
      if (kind === 'lot') {
        ctx.lineWidth = m(0.12);
        for (const row of [0, 1]) {
          const z0 = row ? d / 2 + 1.9 : d / 2 - 1.9 - 5.4; const z1 = z0 + 5.4;
          for (let i = 0; i <= 9; i++) { const x = w / 2 - 10.4 - 1.3 + i * 2.6; ctx.beginPath(); ctx.moveTo(m(x), m(z0)); ctx.lineTo(m(x), m(z1)); ctx.stroke(); }
          ctx.beginPath(); ctx.moveTo(m(w / 2 - 11.7), m(row ? z1 : z0)); ctx.lineTo(m(w / 2 + 11.7), m(row ? z1 : z0)); ctx.stroke();
        }
        ctx.font = `800 ${m(2.4)}px ${FONT_DISPLAY}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('P', m(3), m(d / 2)); ctx.fillText('P', m(w - 3), m(d / 2));
        ctx.save(); ctx.translate(m(w / 2), m(d / 2)); ctx.beginPath(); ctx.moveTo(m(-2), m(-0.3)); ctx.lineTo(m(1), m(-0.3)); ctx.lineTo(m(1), m(-0.8)); ctx.lineTo(m(2.2), 0); ctx.lineTo(m(1), m(0.8)); ctx.lineTo(m(1), m(0.3)); ctx.lineTo(m(-2), m(0.3)); ctx.fill(); ctx.restore();
        ctx.fillStyle = '#E3B92F'; ctx.fillRect(0, 0, W, m(0.25)); ctx.fillRect(0, H - m(0.25), W, m(0.25));
      } else {
        // yard: yellow container bays, hatch walkways, stencils
        ctx.strokeStyle = '#E3B92F'; ctx.lineWidth = m(0.15);
        for (let i = 0; i < 6; i++) { const x = m(3 + i * 6.2); ctx.strokeRect(x, m(2), m(6.1), m(2.6)); }
        ctx.save(); ctx.beginPath(); ctx.rect(m(2), H - m(5), W - m(4), m(2.4)); ctx.clip();
        for (let i = -10; i < w * 2; i++) { ctx.fillStyle = 'rgba(227,185,47,0.85)'; ctx.beginPath(); ctx.moveTo(m(i * 0.9), H - m(5)); ctx.lineTo(m(i * 0.9 + 0.45), H - m(5)); ctx.lineTo(m(i * 0.9 + 2.85), H - m(2.6)); ctx.lineTo(m(i * 0.9 + 2.4), H - m(2.6)); ctx.fill(); }
        ctx.restore();
        ctx.fillStyle = 'rgba(233,230,220,0.85)'; ctx.font = `800 ${m(2)}px ${FONT_DISPLAY}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText('COMPUTE YARD', m(3), m(d / 2)); ctx.font = `700 ${m(0.9)}px ${FONT_MONO}`; ctx.fillText('MAX STACK 2 · FORKLIFTS ONLY', m(3), m(d / 2 + 2));
        for (let i = 0; i < 6; i++) { ctx.strokeStyle = 'rgba(10,10,10,0.35)'; ctx.lineWidth = m(0.25); ctx.beginPath(); const y0 = rand() * H; ctx.moveTo(0, y0); ctx.bezierCurveTo(W * 0.3, y0 + (rand() - 0.5) * 200, W * 0.6, y0 + (rand() - 0.5) * 200, W, y0 + (rand() - 0.5) * 200); ctx.stroke(); }
      }
    }
    ctx.restore();
  }
}

function concreteTexture(rand: () => number): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(256, 256);
  ctx.fillStyle = '#c4beb2'; ctx.fillRect(0, 0, 256, 256);
  grain(ctx, 0, 0, 256, 256, rand, 5000, 0.16);
  grain(ctx, 0, 0, 256, 256, rand, 1400, 0.12, true);
  for (let i = 0; i < 10; i++) { ctx.fillStyle = `rgba(70,65,58,${rand() * 0.12})`; ctx.beginPath(); ctx.arc(rand() * 256, rand() * 256, 8 + rand() * 30, 0, Math.PI * 2); ctx.fill(); }
  return canvasTexture(canvas, true);
}

function timberTexture(rand: () => number): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(256, 256);
  for (let i = 0; i < 8; i++) {
    const tone = 120 + rand() * 40;
    ctx.fillStyle = `rgb(${tone + 30},${tone - 5},${tone - 45})`; ctx.fillRect(0, i * 32, 256, 32);
    for (let k = 0; k < 18; k++) { ctx.strokeStyle = `rgba(70,45,25,${0.1 + rand() * 0.2})`; ctx.lineWidth = 1; ctx.beginPath(); const y = i * 32 + rand() * 32; ctx.moveTo(0, y); ctx.bezierCurveTo(80, y + (rand() - 0.5) * 6, 170, y + (rand() - 0.5) * 6, 256, y + (rand() - 0.5) * 4); ctx.stroke(); }
    ctx.fillStyle = 'rgba(30,20,10,0.65)'; ctx.fillRect(0, i * 32, 256, 2);
    ctx.fillStyle = 'rgba(40,40,40,0.8)'; for (const x of [20, 236]) ctx.fillRect(x, i * 32 + 14, 3, 3);
  }
  return canvasTexture(canvas, true);
}

// ── animated LED wall / booth monitors
const SCREEN_W = 1024; const SCREEN_H = 512;
const LOG_LINES = [
  'patch apply kernel_shield --radius 6.5', 'compile ok  0 warnings  12ms', 'hack wifi_sp1 ... 78%', 'GC paused 3ms  heap 41MB',
  'node teich-07 online', 'deploy symlink_blink v2.1', 'race_smg reload 1.9s → 1.7s', 'TRAM GRID handshake ✓', 'merge conflict: kepler/main',
  'fork_bomb spawned 6 workers', 'zone shrink in 00:45', 'stacktrace_dmr hit 112m', 'swarm.exe ping 4 contacts', 'git push --force arena',
];
const TEAMS = ['KEPLER.EXE', 'TEICH_OPS', 'SCIENCE_PARK_5', 'TNF//ROOT', 'MENSA_DAEMONS', 'LIT_LAMBDA'];
function drawScreen(ctx: CanvasRenderingContext2D, t: number): void {
  ctx.fillStyle = '#05070a'; ctx.fillRect(0, 0, SCREEN_W, SCREEN_H);
  // main wall (0,0,1024,384)
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillStyle = '#F2A33A'; ctx.font = `800 54px ${FONT_DISPLAY}`; ctx.fillText('LINZ // CODEX ARENA', 28, 40);
  ctx.fillStyle = '#4FB7B0'; ctx.font = `600 20px ${FONT_MONO}`; ctx.fillText(`ROUND 0x0${1 + (Math.floor(t / 30) % 8)} · LIVE`, 30, 80);
  if (Math.floor(t * 2) % 2) { ctx.fillStyle = '#E5484D'; ctx.beginPath(); ctx.arc(312, 80, 7, 0, Math.PI * 2); ctx.fill(); }
  ctx.fillStyle = 'rgba(79,183,176,0.25)'; ctx.fillRect(28, 100, 470, 2);
  const scroll = Math.floor(t * 2.5);
  for (let i = 0; i < 10; i++) {
    const line = LOG_LINES[(scroll + i) % LOG_LINES.length];
    ctx.fillStyle = i === 9 ? '#ECE6DA' : `rgba(79,183,176,${0.35 + i * 0.06})`;
    ctx.font = `500 19px ${FONT_MONO}`; ctx.fillText(`$ ${line}`, 30, 122 + i * 25);
  }
  if (Math.floor(t * 3) % 2) { ctx.fillStyle = '#ECE6DA'; ctx.fillRect(30 + 14 * 26, 113 + 9 * 25, 11, 18); }
  ctx.fillStyle = '#ECE6DA'; ctx.font = `700 22px ${FONT_DISPLAY}`; ctx.fillText('LEADERBOARD', 540, 80);
  TEAMS.forEach((team, i) => {
    const v = 0.35 + 0.6 * (0.5 + 0.5 * Math.sin(t * 0.35 + i * 1.7)) * (1 - i * 0.07);
    const y = 110 + i * 42;
    ctx.fillStyle = '#A59F94'; ctx.font = `600 17px ${FONT_MONO}`; ctx.fillText(`${i + 1}. ${team}`, 540, y);
    ctx.fillStyle = 'rgba(236,230,218,0.08)'; ctx.fillRect(540, y + 12, 440, 10);
    ctx.fillStyle = ACCENTS[i % ACCENTS.length]; ctx.fillRect(540, y + 12, 440 * v, 10);
  });
  // ticker (0,384,1024,128) – used by booth monitors
  ctx.fillStyle = '#0c0e10'; ctx.fillRect(0, 384, SCREEN_W, 128);
  ctx.fillStyle = '#F2A33A'; ctx.fillRect(0, 384, SCREEN_W, 6);
  const msg = '  PATCH DROPS IN 00:42  ·  HACK NODES ONLINE  ·  SCIENCE PARK ↔ KEPLER ROTATION OPEN  ·  OUTAGE CLOSING  ·  ';
  ctx.font = `700 40px ${FONT_DISPLAY}`; ctx.fillStyle = '#ECE6DA';
  const tw = ctx.measureText(msg).width; const off = -((t * 120) % tw);
  ctx.fillText(msg, off, 430); ctx.fillText(msg, off + tw, 430);
  ctx.fillStyle = '#4FB7B0'; ctx.font = `600 22px ${FONT_MONO}`;
  ctx.fillText(`build #${(4096 + Math.floor(t * 0.5)).toString(16)}  ·  cpu ${(40 + 30 * Math.abs(Math.sin(t * 0.7))).toFixed(0)}%  ·  ping 9ms`, 20, 482);
}

// ───────────────────────────────────────────────────────────── materials

function paintMaterial(params: THREE.MeshStandardMaterialParameters, key: string): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ ...params, vertexColors: true });
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace('#include <color_vertex>', `
#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA ) || defined( USE_INSTANCING_COLOR ) || defined( USE_BATCHING_COLOR )
  vColor = vec4( 1.0 );
#endif
#ifdef USE_COLOR_ALPHA
  vColor.rgb = color.rgb;
  #ifdef USE_INSTANCING_COLOR
    vColor.rgb *= mix( vec3( 1.0 ), instanceColor.rgb, color.a );
  #endif
#else
  #ifdef USE_COLOR
    vColor.rgb *= color;
  #endif
  #ifdef USE_INSTANCING_COLOR
    vColor.rgb *= instanceColor.rgb;
  #endif
#endif`);
  };
  m.customProgramCacheKey = () => `tactical-paint-${key}`;
  return m;
}

// ───────────────────────────────────────────────────────────── builder

export function buildTacticalArenaLayer(nav: NavData, opts: TacticalArenaOptions = {}): TacticalArenaHandle {
  const plan = planTacticalArena(nav, opts);
  const group = new THREE.Group();
  group.name = 'TacticalArenaLayer';
  const disposables: Array<{ dispose(): void }> = [];
  const track = <T extends { dispose(): void }>(x: T): T => { disposables.push(x); return x; };
  const texRand = mulberry32(0x7a7a);

  // ── textures
  const cAtlas = makeCanvas(1024, 1024);
  drawContainerAtlas(cAtlas.ctx, texRand);
  const containerTex = track(canvasTexture(cAtlas.canvas, false));
  const containerBump = track(canvasTexture(cAtlas.canvas, false, false));
  const decal = makeCanvas(DA.W, DA.H);
  drawDecalAtlas(decal.ctx);
  const decalTex = track(canvasTexture(decal.canvas, false));
  const padCanvas = makeCanvas(2048, 2048);
  drawPads(padCanvas.ctx, texRand);
  const padTex = track(canvasTexture(padCanvas.canvas, false));
  const screen = makeCanvas(SCREEN_W, SCREEN_H);
  drawScreen(screen.ctx, 0);
  const screenTex = track(canvasTexture(screen.canvas, false));
  const concreteTex = track(concreteTexture(texRand));
  const timberTex = track(timberTexture(texRand));
  // Redraw text atlases once web fonts are ready (Barlow / JetBrains Mono may arrive late).
  let disposed = false;
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (disposed) return;
      drawDecalAtlas(decal.ctx); decalTex.needsUpdate = true;
      drawPads(padCanvas.ctx, mulberry32(0x7a7b)); padTex.needsUpdate = true;
    });
  }

  // ── materials
  const std = (name: string, p: THREE.MeshStandardMaterialParameters) => { const m = track(new THREE.MeshStandardMaterial(p)); m.name = name; return m; };
  const M = {
    container: (() => { const m = track(paintMaterial({ map: containerTex, bumpMap: containerBump, bumpScale: 1.5, roughness: 0.58, metalness: 0.38 }, 'container')); m.name = 'arena:container'; return m; })(),
    paint: (() => { const m = track(paintMaterial({ roughness: 0.5, metalness: 0.35 }, 'paint')); m.name = 'arena:paint'; return m; })(),
    concrete: std('arena:concrete', { map: concreteTex, vertexColors: true, roughness: 0.92 }),
    timber: std('arena:timber', { map: timberTex, vertexColors: true, roughness: 0.82 }),
    glass: std('arena:glass', { color: '#a9c4cf', metalness: 0.3, roughness: 0.06, transparent: true, opacity: 0.32, depthWrite: false, side: THREE.DoubleSide, envMapIntensity: 1.5 }),
    decal: std('arena:decals', { map: decalTex, alphaTest: 0.35, roughness: 0.7, metalness: 0.05, emissive: '#ffffff', emissiveMap: decalTex, emissiveIntensity: 0.12, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }),
    screen: std('arena:screens', { color: '#000000', emissive: '#ffffff', emissiveMap: screenTex, emissiveIntensity: 1.35, roughness: 0.35 }),
    pad: std('arena:pads', { map: padTex, roughness: 0.95, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
    glow: track(new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false })),
    beacon: track(new THREE.MeshBasicMaterial({ color: '#ff5a1f', toneMapped: false })),
  };
  M.glow.name = 'arena:glow'; M.beacon.name = 'arena:beacons';
  // decal + concrete + timber vertex colours are rgba(…, mask): fine, mask is ignored without instancing.

  const B = { paint: new Batch(), concrete: new Batch(), timber: new Batch(), glass: new Batch(), glow: new Batch(), beacon: new Batch(), decal: new Batch(), screen: new Batch(), pad: new Batch() };
  const dq = (r: DaRect, w: number, h: number) => quad(w, h, daUv(r));
  const screenUv = (x: number, y: number, w: number, h: number) => atlasRect(x, y, w, h, SCREEN_W, SCREEN_H);

  // ── ground pads
  for (const pad of plan.pads) {
    const [w, d] = PAD_SIZE[pad.kind];
    const [cx, cy] = PAD_CELL[pad.kind];
    const s = 1024 / Math.max(w, d);
    const g = quad(w, d, atlasRect(cx, cy, w * s, d * s, 2048, 2048));
    g.rotateX(-Math.PI / 2);
    B.pad.add(g, trs(pad.x, 0.035, pad.z, pad.yaw));
    if (pad.kind === 'hub') {
      const logo = dq(DA.floorLogo, 13, 6.5); logo.rotateX(-Math.PI / 2);
      const [lx, lz] = toWorld(pad.x, pad.z, pad.yaw, 0, 8.5);
      B.decal.add(logo, trs(lx, 0.05, lz, pad.yaw));
    }
  }

  // ── containers (instanced: body, frame, stencils)
  const nC = plan.containers.length;
  const containerBody = track(containerBodyGeometry(1024, 1024));
  const containerFrame = track(containerFrameGeometry());
  const stencilGeo = track(mergeAll([
    (() => { const g = dq(DA.stencil, 3.3, 0.41); g.translate(-0.9, 2.05, CW / 2 + 0.012); return g; })(),
    (() => { const g = dq(DA.stencil2, 2.6, 0.33); g.translate(-1.25, 1.6, CW / 2 + 0.012); return g; })(),
    (() => { const g = dq(DA.stencil, 3.3, 0.41); g.rotateY(Math.PI); g.translate(0.9, 2.05, -CW / 2 - 0.012); return g; })(),
    (() => { const g = dq(DA.stencil2, 2.6, 0.33); g.rotateY(Math.PI); g.translate(1.25, 1.6, -CW / 2 - 0.012); return g; })(),
    (() => { const g = dq(DA.door, 1.5, 0.19); g.rotateY(Math.PI / 2); g.translate(CL / 2 + 0.07, 2.25, 0); return g; })(),
  ]));
  const bodyMesh = new THREE.InstancedMesh(containerBody, M.container, Math.max(1, nC));
  const frameMesh = new THREE.InstancedMesh(containerFrame, M.paint, Math.max(1, nC));
  const stencilMesh = new THREE.InstancedMesh(stencilGeo, M.decal, Math.max(1, nC));
  bodyMesh.name = 'arena:containers'; frameMesh.name = 'arena:container-frames'; stencilMesh.name = 'arena:container-stencils';
  {
    const col = new THREE.Color(); const frameCol = new THREE.Color();
    plan.containers.forEach((c, i) => {
      // nudge every container 1-2 cm in y per index to avoid coplanar roofs flickering when stacked
      const m = trs(c.x, c.y + 0.004 * (i % 3), c.z, c.yaw);
      bodyMesh.setMatrixAt(i, m); frameMesh.setMatrixAt(i, m); stencilMesh.setMatrixAt(i, m);
      col.set(CONTAINER_COLORS[c.color % CONTAINER_COLORS.length]);
      bodyMesh.setColorAt(i, col);
      frameMesh.setColorAt(i, frameCol.copy(col).multiplyScalar(0.92));
    });
    bodyMesh.count = frameMesh.count = stencilMesh.count = nC;
  }

  // ── vehicles (instanced per type)
  const vehicleGeos = [track(carGeometry()), track(vanGeometry()), track(shuttleGeometry())];
  const vehicleMeshes = vehicleGeos.map((g, type) => {
    const list = plan.vehicles.filter((v) => v.type === type);
    const im = new THREE.InstancedMesh(g, M.paint, Math.max(1, list.length));
    im.name = `arena:vehicles-${['cars', 'vans', 'shuttles'][type]}`;
    const col = new THREE.Color();
    list.forEach((v, i) => { im.setMatrixAt(i, trs(v.x, 0, v.z, v.yaw)); im.setColorAt(i, col.set(v.color)); });
    im.count = list.length;
    return im;
  });
  for (const v of plan.vehicles) {
    if (v.type !== 2) continue;
    for (const side of [-1, 1]) {
      const g = dq(DA.shuttle, 2.6, 0.65);
      if (side < 0) g.rotateY(Math.PI);
      g.translate(0.4 * side, 0.68, side * 1.036);
      B.decal.add(g, trs(v.x, 0, v.z, v.yaw));
    }
    B.glow.add(box(0.03, 0.16, 1.2, '#ffb347', 0, 3.04, 2.48, 0), trs(v.x, 0, v.z, v.yaw));
  }

  // ── reusable static prop geometry (local), merged per material at each placement
  const barrierGeo = (() => {
    const shape = new THREE.Shape();
    const pts: Array<[number, number]> = [[-0.3, 0], [0.3, 0], [0.3, 0.08], [0.14, 0.33], [0.1, 1.0], [-0.1, 1.0], [-0.14, 0.33], [-0.3, 0.08]];
    shape.moveTo(pts[0][0], pts[0][1]); for (const p of pts.slice(1)) shape.lineTo(p[0], p[1]); shape.closePath();
    const g = new THREE.ExtrudeGeometry(shape, { depth: 2.96, bevelEnabled: true, bevelThickness: 0.02, bevelSize: 0.015, bevelSegments: 1 });
    g.translate(0, 0, -1.48); g.rotateY(Math.PI / 2);
    const uv = g.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 0.35, uv.getY(i) * 0.35);
    return fin(g, '#d2ccc0', 0);
  })();
  track(barrierGeo);
  const barrierTrim: Geo[] = [box(0.5, 0.1, 0.62, '#2a2622', 0, -0.9, 0.05, 0), box(0.5, 0.1, 0.62, '#2a2622', 0, 0.9, 0.05, 0),
    box(0.18, 0.08, 0.02, '#d42b25', 0, -1.1, 0.82, 0.108), box(0.18, 0.08, 0.02, '#f2f0ea', 0, -0.9, 0.82, 0.108), box(0.18, 0.08, 0.02, '#d42b25', 0, 1.1, 0.82, -0.108), box(0.18, 0.08, 0.02, '#f2f0ea', 0, 0.9, 0.82, -0.108)];
  const rackParts = (h: number, n: number, y0: number): { paint: Geo[]; glow: Geo[] } => {
    const paint: Geo[] = []; const glow: Geo[] = [];
    for (let i = 0; i < n; i++) {
      const x = -(n - 1) * 0.31 + i * 0.62;
      paint.push(box(0.6, h, 1.05, '#16181b', 0, x, y0 + h / 2, 0));
      paint.push(box(0.54, h - 0.12, 0.02, '#2d3237', 0, x, y0 + h / 2, 0.53), box(0.54, h - 0.12, 0.02, '#2d3237', 0, x, y0 + h / 2, -0.53));
      paint.push(box(0.04, h - 0.2, 0.03, '#8d949a', 0, x + 0.22, y0 + h / 2, 0.55));
      for (let k = 0; k < Math.floor(h / 0.18); k++) paint.push(box(0.5, 0.012, 0.01, '#3c4248', 0, x, y0 + 0.12 + k * 0.18, 0.545));
      glow.push(box(0.02, h * 0.66, 0.012, i % 2 ? '#4FB7B0' : '#F2A33A', 0, x - 0.2, y0 + h * 0.5, 0.546));
      for (let k = 0; k < 4; k++) glow.push(box(0.03, 0.02, 0.012, k % 3 ? '#4FB7B0' : '#7CFF6B', 0, x - 0.08 + k * 0.05, y0 + h - 0.18, 0.546));
    }
    return { paint, glow };
  };
  const casesParts = (n: number, seed: number): Geo[] => {
    const out: Geo[] = []; const rr = mulberry32(seed);
    for (let i = 0; i < n; i++) {
      const y = i * 0.8; const yaw = (rr() - 0.5) * 0.22; const dx = (rr() - 0.5) * 0.12;
      const parts: Geo[] = [box(1.2, 0.78, 0.8, '#1b1c1e', 0, 0, 0.39, 0)];
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) parts.push(box(0.045, 0.78, 0.045, '#b8bcc0', 0, sx * 0.6, 0.39, sz * 0.4));
      parts.push(box(1.22, 0.04, 0.82, '#9fa4a8', 0, 0, 0.78, 0), box(1.22, 0.04, 0.82, '#9fa4a8', 0, 0, 0.02, 0), box(1.22, 0.03, 0.82, '#9fa4a8', 0, 0, 0.5, 0));
      for (const sz of [-1, 1]) { parts.push(box(0.22, 0.05, 0.03, '#c8ccd0', 0, 0, 0.62, sz * 0.415)); parts.push(box(0.3, 0.12, 0.012, i % 2 ? '#F2A33A' : '#4FB7B0', 0, -0.32, 0.3, sz * 0.406)); }
      for (const g of parts) { g.applyMatrix4(trs(dx, y, 0, yaw)); out.push(g); }
    }
    return out;
  };

  // ── props
  let barrierCount = 0; let coverCount = 0; let pylonCount = 0;
  for (const p of plan.props) {
    const m = trs(p.x, p.y, p.z, p.yaw);
    switch (p.kind) {
      case 'barrier': {
        barrierCount++;
        B.concrete.add(barrierGeo.clone(), m);
        for (const g of barrierTrim) B.paint.add(g.clone(), m);
        break;
      }
      case 'bollard': {
        for (let k = 0; k < 5; k++) B.paint.add(cyl(0.1, 0.1, 0.2, 10, k % 2 ? '#141414' : '#F2C500', 0, 0, 0.1 + k * 0.2, 0), m);
        B.paint.add(cyl(0.11, 0.11, 0.03, 10, '#e8e8e8', 0, 0, 1.01, 0), m);
        break;
      }
      case 'rack': case 'rackLow': {
        coverCount++;
        const parts = rackParts(p.kind === 'rack' ? 2.0 : 1.15, p.n, 0);
        for (const g of parts.paint) B.paint.add(g, m);
        for (const g of parts.glow) B.glow.add(g, m);
        break;
      }
      case 'cases': { coverCount++; for (const g of casesParts(p.n, Math.floor(p.x * 13 + p.z * 7))) B.paint.add(g, m); break; }
      case 'desk': {
        B.paint.add(box(4.8, 1.05, 0.9, '#1f2226', 0, 0, 0.525, 0), m);
        B.glow.add(box(4.82, 0.04, 0.02, '#F2A33A', 0, 0, 0.9, 0.46), m);
        for (const x of [-1.5, 0, 1.5]) {
          B.paint.add(box(0.9, 0.55, 0.05, '#111214', 0, x, 1.42, -0.2, 0, -0.15), m);
          const sg = quad(0.82, 0.47, screenUv(x * 100 + 300, 120, 420, 240)); sg.applyMatrix4(trs(x, 1.42, -0.17, 0, 1, 1, 1, -0.15));
          B.screen.add(sg, m);
          B.paint.add(box(0.08, 0.3, 0.08, '#2a2d31', 0, x, 1.2, -0.25), m);
        }
        break;
      }
      case 'booth': {
        coverCount++;
        const acc = ACCENTS[p.v % ACCENTS.length];
        const parts: Geo[] = [
          box(3.2, 0.06, 2.2, '#2b2f33', 0, 0, 0.03, -0.05), box(3.0, 2.5, 0.12, '#e9e6df', 0, 0, 1.25, -0.95),
          box(0.1, 2.5, 1.2, '#e9e6df', 0, -1.5, 1.25, -0.35), box(0.1, 2.5, 1.2, '#e9e6df', 0, 1.5, 1.25, -0.35),
          box(3.3, 0.1, 2.3, '#1e2226', 0, 0, 2.6, -0.05), box(3.3, 0.45, 0.08, acc, 0, 0, 2.38, 1.12),
          box(2.6, 1.05, 0.6, '#25292d', 0, 0, 0.525, 0.72), box(2.7, 0.05, 0.7, acc, 0, 0, 1.075, 0.72), box(2.62, 0.12, 0.02, acc, 0, 0, 0.8, 1.03),
          box(0.5, 1.2, 0.7, '#15171a', 0, 1.0, 0.6, -0.5), box(0.08, 1.0, 0.08, '#2a2d31', 0, -0.75, 1.1, -0.85), box(0.08, 1.0, 0.08, '#2a2d31', 0, 0.75, 1.1, -0.85),
        ];
        for (const g of parts) B.paint.add(g, m);
        for (const x of [-0.75, 0.75]) { const sg = quad(1.1, 0.62, screenUv(x < 0 ? 0 : 512, 384, 512, 128)); sg.translate(x, 1.7, -0.885); B.screen.add(sg, m); }
        B.glow.add(box(0.02, 1.0, 0.02, acc, 0, 0.74, 0.6, -0.14), m);
        B.glow.add(box(3.0, 0.03, 0.04, '#fff1da', 0, 0, 2.53, 0.9), m);
        const sign = dq(DA.sponsor(p.v % SPONSORS.length), 3.0, 0.42); sign.translate(0, 2.38, 1.165); B.decal.add(sign, m);
        const back = dq(DA.sponsor((p.v + 3) % SPONSORS.length), 2.6, 0.36); back.rotateY(Math.PI); back.translate(0, 2.0, -1.015); B.decal.add(back, m);
        break;
      }
      case 'kiosk': {
        coverCount++;
        const acc = ACCENTS[(p.v + 1) % ACCENTS.length];
        B.concrete.add(boxUv(2.8, 0.12, 2.8, '#b8b2a8', 0, 0.06, 0), m);
        for (const g of [box(2.6, 2.5, 2.6, '#2a2e33', 0, 0, 1.37, 0), box(2.64, 0.12, 2.64, acc, 0, 0, 2.32, 0), box(2.9, 0.12, 2.9, '#1b1e21', 0, 0, 2.68, 0),
          box(1.3, 0.05, 0.5, acc, 0, 0, 2.05, 1.5, 0, 0.35), box(1.3, 0.9, 0.04, '#3b4046', 0, 0, 0.72, 1.31)]) B.paint.add(g, m);
        B.glass.add(box(2.66, 0.72, 2.66, '#ffffff', 0, 0, 1.62, 0), m);
        B.glow.add(box(1.2, 0.04, 0.04, '#fff1da', 0, 0, 1.98, 1.33), m);
        B.paint.add(box(2.5, 0.42, 0.05, '#151618', 0, 0, 2.92, 1.4), m);
        const sign = dq(DA.sponsor(p.v % SPONSORS.length), 2.4, 0.34); sign.translate(0, 2.92, 1.43); B.decal.add(sign, m);
        const poster = dq(DA.poster(p.v % 4), 1.0, 1.25); poster.rotateY(Math.PI / 2); poster.translate(1.305, 1.0, 0); B.decal.add(poster, m);
        break;
      }
      case 'canopy': {
        coverCount++;
        const steel = '#2a2e33';
        for (const g of [box(0.14, 2.95, 0.14, steel, 0, -2.2, 1.475, -1.1), box(0.14, 2.95, 0.14, steel, 0, 2.2, 1.475, -1.1),
          box(6.2, 0.16, 0.12, steel, 0, 0, 2.98, 1.35), box(6.2, 0.16, 0.12, steel, 0, 0, 2.98, -1.25), box(0.12, 0.16, 2.7, steel, 0, -3.05, 2.98, 0.05),
          box(0.12, 0.16, 2.7, steel, 0, 3.05, 2.98, 0.05), box(0.1, 0.12, 2.6, steel, 0, -2.2, 2.9, 0.05), box(0.1, 0.12, 2.6, steel, 0, 2.2, 2.9, 0.05),
          box(1.84, 2.15, 0.22, steel, 0, 0, 1.15, -1.1), box(2.4, 0.06, 0.45, '#8a6a46', 0, 1.6, 0.46, -0.55), box(0.06, 0.44, 0.4, steel, 0, 0.6, 0.22, -0.55), box(0.06, 0.44, 0.4, steel, 0, 2.6, 0.22, -0.55)]) B.paint.add(g, m);
        B.glass.add(box(6.0, 0.03, 2.6, '#ffffff', 0, 0, 3.08, 0.05, 0, 0.04), m);
        B.glass.add(box(0.02, 2.0, 1.4, '#ffffff', 0, -2.95, 1.15, -0.4), m);
        B.glow.add(box(5.8, 0.03, 0.05, '#4FB7B0', 0, 0, 2.88, 1.33), m);
        for (const side of [1, -1]) {
          const g = dq(DA.poster(p.v % 4), 1.6, 1.95 * 0.92);
          if (side < 0) g.rotateY(Math.PI);
          g.translate(0, 1.2, -1.1 + side * 0.115); B.decal.add(g, m);
        }
        break;
      }
      case 'pylon': {
        pylonCount++;
        B.concrete.add(boxUv(0.9, 0.5, 0.9, '#b8b2a8', 0, 0.25, 0), m);
        for (let k = 0; k < 10; k++) { const s = 1 - k * 0.035; B.paint.add(box(0.3 * s, 0.9, 0.3 * s, k % 2 ? '#F2F0EA' : '#E8621C', 0, 0, 0.95 + k * 0.9, 0), m); }
        B.paint.add(box(0.36, 0.06, 0.36, '#1d1f21', 0, 0, 9.92, 0), m);
        B.beacon.add(cyl(0.16, 0.18, 0.32, 12, '#ffffff', 0, 0, 9.74, 0), m);
        B.paint.add(box(0.06, 0.32, 0.92, '#1d1f21', 0, 0, 2.3, 0), m);
        for (const side of [-1, 1]) { const g = dq(DA.limit, 0.88, 0.22); g.rotateY(side * Math.PI / 2); g.translate(side * 0.032, 2.3, 0); B.decal.add(g, m); }
        break;
      }
      case 'mast': {
        B.concrete.add(boxUv(1.1, 0.45, 1.1, '#b8b2a8', 0, 0.225, 0), m);
        const t = trussGeo(10.4, '#17191c'); for (const g of t) { g.rotateZ(Math.PI / 2); g.translate(0, 0.4, 0); B.paint.add(g, m); }
        B.paint.add(box(2.6, 0.12, 0.3, '#17191c', 0, 0, 10.85, 0), m);
        for (const x of [-0.95, -0.32, 0.32, 0.95]) {
          B.paint.add(box(0.55, 0.48, 0.3, '#1b1d20', 0, x, 11.2, 0.1, 0, 0.45), m);
          B.glow.add(box(0.46, 0.38, 0.02, '#fff6e0', 0, x, 11.13, 0.26, 0, 0.45), m);
        }
        B.beacon.add(cyl(0.07, 0.07, 0.12, 8, '#ffffff', 0, 0, 11.5, 0), m);
        break;
      }
      case 'sign': {
        B.paint.add(box(0.12, 2.6, 0.12, '#2a2e33', 0, -0.7, 1.3, 0), m);
        B.paint.add(box(0.12, 2.6, 0.12, '#2a2e33', 0, 0.7, 1.3, 0), m);
        B.paint.add(box(1.8, 0.7, 0.06, '#151618', 0, 0, 2.15, 0), m);
        for (const side of [1, -1]) { const g = dq(DA.checkpoint, 1.7, 0.64); if (side < 0) g.rotateY(Math.PI); g.translate(0, 2.15, side * 0.035); B.decal.add(g, m); }
        break;
      }
    }
  }

  // ── ramps (timber deck, steel stringers, rails on the upper half)
  for (const r of plan.ramps) {
    const m = trs(r.x, 0, r.z, r.yaw);
    const deck = new THREE.BoxGeometry(r.len, 0.09, 2.2, 6, 1, 1).toNonIndexed();
    const pos = deck.attributes.position as THREE.BufferAttribute;
    const uv = deck.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i); const z = pos.getZ(i);
      const t = (x + r.len / 2) / r.len;
      pos.setY(i, pos.getY(i) + t * r.h - 0.045);
      uv.setXY(i, z * 0.45, x * 0.95);
    }
    deck.computeVertexNormals();
    B.timber.add(fin(deck, '#ffffff', 0), m);
    const slope = Math.atan2(r.h, r.len); const hyp = Math.hypot(r.len, r.h);
    for (const s of [-1, 1]) {
      B.paint.add(box(hyp, 0.2, 0.08, '#2a2e33', 0, 0, r.h / 2 - 0.12, s * 1.08, 0, 0, slope), m);
      const nLegs = Math.max(1, Math.round(r.len / 2));
      for (let k = 1; k <= nLegs; k++) {
        const x = -r.len / 2 + (k / nLegs) * r.len - 0.1; const h = ((x + r.len / 2) / r.len) * r.h;
        if (h > 0.25) B.paint.add(box(0.08, h, 0.08, '#2a2e33', 0, x, h / 2, s * 1.08), m);
      }
      if (r.h > 1.3) {
        for (const f of [0.5, 0.75, 1.0]) { const x = -r.len / 2 + f * r.len - 0.06; const y = f * r.h; B.paint.add(box(0.05, 1.0, 0.05, '#c9ccd0', 0, x, y + 0.5, s * 1.12), m); }
        const x0 = 0; const y0 = r.h * 0.5 + 1.0; const x1 = r.len / 2 - 0.06; const y1 = r.h + 1.0;
        const len = Math.hypot(x1 - x0, y1 - y0);
        B.paint.add(box(len, 0.05, 0.05, '#E8621C', 0, (x0 + x1) / 2, (y0 + y1) / 2, s * 1.12, 0, 0, Math.atan2(y1 - y0, x1 - x0)), m);
      }
    }
    // anti-slip strips
    for (let k = 1; k < Math.floor(r.len / 0.6); k++) {
      const x = -r.len / 2 + k * 0.6; const y = ((x + r.len / 2) / r.len) * r.h + 0.006;
      B.paint.add(box(0.05, 0.02, 2.0, '#F2C500', 0, x, y, 0, 0, 0, slope), m);
    }
  }

  // ── CODEX ARENA stage
  if (plan.stage) {
    const st = plan.stage;
    const m = trs(st.x, 0, st.z, st.yaw);
    const add = (g: Geo, b: Batch = B.paint) => b.add(g, m);
    add(box(14, 1.16, 8, '#141618', 0, 0, 0.58, 0));
    add(box(14.02, 0.05, 8.02, '#2a2d31', 0, 0, 1.185, 0));
    for (let k = 0; k < 13; k++) add(box(0.02, 1.0, 0.012, '#24272b', 0, -6.5 + k * (13 / 12), 0.55, 4.006));
    add(box(14.0, 0.05, 0.03, '#F2A33A', 0, 0, 1.1, 4.02), B.glow);
    // steps (stairs) – visual for the ramps the planner registered
    for (const sx of [-4.5, 4.5]) for (let k = 0; k < 4; k++) add(box(2.3, 0.3 * (k + 1), 0.65, '#1b1d20', 0, sx, 0.15 * (k + 1), 4 + 2.6 - 0.325 - k * 0.65));
    for (let k = 0; k < 4; k++) add(box(0.65, 0.3 * (k + 1), 2.3, '#1b1d20', 0, -7 - 2.6 + 0.325 + k * 0.65, 0.15 * (k + 1), 0));
    // truss towers + roof grid
    for (const [tx, tz] of [[-8, -4.6], [8, -4.6], [-8, 4.4], [8, 4.4]]) {
      add(box(0.9, 0.06, 0.9, '#1b1d20', 0, tx, 0.03, tz));
      for (const g of trussGeo(8.4, '#16181b')) { g.rotateZ(Math.PI / 2); g.translate(tx, 0.06, tz); add(g); }
    }
    for (const tz of [-4.6, 4.4]) for (const g of trussGeo(16, '#16181b')) { g.translate(-8, 8.3, tz); add(g); }
    for (const tx of [-8, 8]) for (const g of trussGeo(9, '#16181b')) { g.rotateY(Math.PI / 2); g.translate(tx, 8.3, 4.4); add(g); }
    add(box(17.2, 0.08, 10.2, '#121315', 0, 0, 8.72, -0.1, 0, 0.03));
    // front banner + back banner on the LED wall
    add(box(14.4, 1.95, 0.06, '#0b0c0e', 0, 0, 6.85, 4.62));
    { const g = dq(DA.banner, 14, 1.75); g.translate(0, 6.85, 4.66); add(g, B.decal); }
    // LED wall
    add(box(12.4, 6.3, 0.5, '#0e0f11', 0, 0, 3.15, -4.3));
    { const g = quad(11.4, 4.28, screenUv(0, 0, SCREEN_W, 384)); g.translate(0, 3.55, -4.04); add(g, B.screen); }
    { const g = dq(DA.banner, 12, 1.5); g.rotateY(Math.PI); g.translate(0, 4.4, -4.56); add(g, B.decal); }
    // moving heads under the front truss
    for (let k = 0; k < 8; k++) {
      const x = -7 + k * 2;
      add(box(0.32, 0.36, 0.32, '#111214', 0, x, 7.8, 4.4, 0, 0.5));
      add(cyl(0.11, 0.11, 0.03, 10, k % 2 ? '#4FB7B0' : '#fff1da', 0, x, 7.66, 4.58), B.glow);
    }
    // line arrays
    for (const sx of [-9.4, 9.4]) for (let k = 0; k < 6; k++) add(box(1.0, 0.3, 0.62, '#121314', 0, sx, 7.4 - k * 0.32, 3.6 + k * 0.03, 0, -k * 0.035));
    // floor monitors
    for (const x of [-3, 3]) add(box(0.9, 0.35, 0.5, '#111214', 0, x, 1.38, 3.4, 0, -0.5));
  }

  // ── merge static batches into meshes
  const meshes: THREE.Mesh[] = [];
  const addMesh = (b: Batch, mat: THREE.Material, name: string, cast: boolean, receive = true) => {
    const g = b.build(); if (!g) return;
    track(g);
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = name; mesh.castShadow = cast; mesh.receiveShadow = receive;
    meshes.push(mesh);
  };
  addMesh(B.pad, M.pad, 'arena:ground-pads', false);
  addMesh(B.paint, M.paint, 'arena:props', true);
  addMesh(B.concrete, M.concrete, 'arena:concrete', true);
  addMesh(B.timber, M.timber, 'arena:ramps', true);
  addMesh(B.decal, M.decal, 'arena:signage', false);
  addMesh(B.screen, M.screen, 'arena:screens', false);
  addMesh(B.glow, M.glow, 'arena:glow', false, false);
  addMesh(B.beacon, M.beacon, 'arena:beacons', false, false);
  addMesh(B.glass, M.glass, 'arena:glass', false, false);
  const glassMesh = meshes.find((x) => x.name === 'arena:glass'); if (glassMesh) glassMesh.renderOrder = 2;
  const padMesh = meshes.find((x) => x.name === 'arena:ground-pads'); if (padMesh) padMesh.renderOrder = -1;

  const instanced = [bodyMesh, frameMesh, stencilMesh, ...vehicleMeshes].filter((im) => im.count > 0);
  for (const im of instanced) {
    im.castShadow = im !== stencilMesh; im.receiveShadow = true;
    im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.computeBoundingSphere();
    group.add(im);
  }
  for (const im of [bodyMesh, frameMesh, stencilMesh, ...vehicleMeshes]) track({ dispose: () => im.dispose() });
  for (const mesh of meshes) group.add(mesh);

  // ── collision helpers (spatial hash)
  const CELL = 16;
  const key = (ix: number, iz: number) => (ix + 4096) * 8192 + (iz + 4096);
  const colGrid = new Map<number, number[]>();
  plan.colliders.forEach((c, i) => {
    for (let ix = Math.floor(c.minX / CELL); ix <= Math.floor(c.maxX / CELL); ix++) for (let iz = Math.floor(c.minZ / CELL); iz <= Math.floor(c.maxZ / CELL); iz++) {
      const k = key(ix, iz); const list = colGrid.get(k); if (list) list.push(i); else colGrid.set(k, [i]);
    }
  });
  const surfGrid = new Map<number, number[]>();
  plan.surfaces.forEach((s, i) => {
    const ex = Math.abs(s.c) * s.hx + Math.abs(s.s) * s.hz; const ez = Math.abs(s.s) * s.hx + Math.abs(s.c) * s.hz;
    for (let ix = Math.floor((s.x - ex) / CELL); ix <= Math.floor((s.x + ex) / CELL); ix++) for (let iz = Math.floor((s.z - ez) / CELL); iz <= Math.floor((s.z + ez) / CELL); iz++) {
      const k = key(ix, iz); const list = surfGrid.get(k); if (list) list.push(i); else surfGrid.set(k, [i]);
    }
  });

  const groundHeightAt = (x: number, z: number, currentY?: number): number => {
    const list = surfGrid.get(key(Math.floor(x / CELL), Math.floor(z / CELL)));
    if (!list) return 0;
    let best = 0;
    for (const i of list) {
      const s = plan.surfaces[i];
      const dx = x - s.x; const dz = z - s.z;
      const lx = dx * s.c - dz * s.s; const lz = dx * s.s + dz * s.c;
      if (Math.abs(lx) > s.hx || Math.abs(lz) > s.hz) continue;
      const h = s.h0 + ((lx + s.hx) / (2 * s.hx)) * (s.h1 - s.h0);
      if (currentY !== undefined && h > currentY + STEP_UP) continue;
      if (h > best) best = h;
    }
    return best;
  };

  const resolveCircle = (x: number, z: number, radius: number, playerY = 0) => {
    let px = x; let pz = z; let collided = false;
    const seen = new Set<number>();
    for (let ix = Math.floor((x - radius) / CELL); ix <= Math.floor((x + radius) / CELL); ix++) for (let iz = Math.floor((z - radius) / CELL); iz <= Math.floor((z + radius) / CELL); iz++) {
      const list = colGrid.get(key(ix, iz)); if (!list) continue;
      for (const i of list) {
        if (seen.has(i)) continue; seen.add(i);
        const c = plan.colliders[i];
        if (playerY >= c.maxY - STEP_UP || playerY + BODY_H <= c.minY) continue;
        const cx = Math.max(c.minX, Math.min(px, c.maxX)); const cz = Math.max(c.minZ, Math.min(pz, c.maxZ));
        const dx = px - cx; const dz = pz - cz; const d2 = dx * dx + dz * dz;
        if (d2 >= radius * radius) continue;
        collided = true;
        if (d2 > 1e-8) { const d = Math.sqrt(d2); const push = (radius - d) / d; px += dx * push; pz += dz * push; }
        else {
          const l = px - c.minX; const r = c.maxX - px; const f = pz - c.minZ; const b = c.maxZ - pz; const n = Math.min(l, r, f, b);
          if (n === l) px = c.minX - radius; else if (n === r) px = c.maxX + radius; else if (n === f) pz = c.minZ - radius; else pz = c.maxZ + radius;
        }
      }
    }
    return { x: px, z: pz, collided };
  };

  const toNavColliders = (): NavCollider[] => plan.colliders.map((c, i) => ({ id: `arena_${i}`, kind: 'prop', name: 'Arena cover', ...c }));

  const clearOverlaps = (target: THREE.Object3D, colliders: ArenaAabb[] = []): ArenaAabb[] => {
    const fps = plan.footprints.map((f) => ({ ...f, hx: f.hx + 1.6, hz: f.hz + 1.6 }));
    const hit = (x: number, z: number) => fps.some((f) => pointRectDist(x, z, f) === 0);
    const mtx = new THREE.Matrix4(); const pos = new THREE.Vector3(); const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    target.updateWorldMatrix(true, true);
    const ims: THREE.InstancedMesh[] = [];
    target.traverse((o) => {
      const im = o as THREE.InstancedMesh;
      if (!im.isInstancedMesh) return;
      for (let q: THREE.Object3D | null = o; q; q = q.parent) if (q === group) return;
      ims.push(im);
    });
    // pass 1: instances standing inside arena structures; pass 2: canopy pieces (crowns) above them
    const hidden: Vec2[] = [];
    const sweep = (test: (x: number, y: number, z: number) => boolean) => {
      for (const im of ims) {
        let changed = false;
        for (let i = 0; i < im.count; i++) {
          im.getMatrixAt(i, mtx); if (mtx.elements[0] === 0 && mtx.elements[5] === 0 && mtx.elements[10] === 0) continue;
          mtx.premultiply(im.matrixWorld); pos.setFromMatrixPosition(mtx);
          if (test(pos.x, pos.y, pos.z)) { im.setMatrixAt(i, zero); hidden.push([pos.x, pos.z]); changed = true; }
        }
        if (changed) { im.instanceMatrix.needsUpdate = true; im.computeBoundingSphere(); }
      }
    };
    sweep((x, _y, z) => hit(x, z));
    const trunks = hidden.slice();
    if (trunks.length) sweep((x, y, z) => y > 2 && trunks.some((t) => Math.hypot(t[0] - x, t[1] - z) < 2.6));
    return colliders.filter((c) => {
      const w = c.maxX - c.minX; const d = c.maxZ - c.minZ;
      const small = Math.max(w, d) < 1.4 && Math.max(w, d) / Math.max(0.05, Math.min(w, d)) <= 1.6;
      return !(small && hit((c.minX + c.maxX) / 2, (c.minZ + c.maxZ) / 2));
    });
  };

  // ── animation
  let screenAcc = 0;
  const beaconColor = new THREE.Color();
  const update = (dt: number, elapsed: number) => {
    screenAcc += dt;
    if (screenAcc >= 1 / 6) { screenAcc = 0; drawScreen(screen.ctx, elapsed); screenTex.needsUpdate = true; }
    const pulse = Math.pow(Math.max(0, Math.sin(elapsed * Math.PI * 0.9)), 8);
    const k = 0.28 + 0.95 * pulse;
    M.beacon.color.copy(beaconColor.setRGB(1.0 * k + 0.05, 0.34 * k + 0.02, 0.1 * k));
  };

  const drawCalls = group.children.length;
  group.updateMatrixWorld(true);
  group.traverse((o) => { if (o !== group) o.matrixAutoUpdate = false; });
  return {
    group,
    extraColliders: plan.colliders,
    arenaBounds: plan.arena,
    arenaSpawns: plan.spawns,
    zones: plan.zones,
    stats: {
      drawCalls,
      colliders: plan.colliders.length,
      surfaces: plan.surfaces.length,
      containers: plan.containers.length,
      vehicles: plan.vehicles.length,
      barriers: barrierCount,
      covers: coverCount,
      pylons: pylonCount,
    },
    groundHeightAt,
    resolveCircle,
    toNavColliders,
    clearOverlaps,
    update,
    dispose: () => {
      disposed = true;
      group.removeFromParent();
      for (const d of disposables) d.dispose();
      disposables.length = 0;
    },
  };
}
