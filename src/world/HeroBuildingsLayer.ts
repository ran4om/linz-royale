/**
 * HeroBuildingsLayer — real-life JKU Linz hero architecture, sculpted in pure three.js + canvas PBR.
 *
 * Every hero is anchored to its exact OSM footprint polygon read from `jku-nav.json`
 * (looked up by OSM way id first, name second, so map rebuilds never misplace them):
 *
 *  1. TNF-Turm (+ Kopfgebäude) — 1970s concrete rib tower with recessed bronze glazing,
 *     a louvred mechanical crown band, and the "Somnium" steel space-frame viewing crown
 *     (decks, stairs, railings, climbing-plant trellises, warm uplights, aviation beacon).
 *  2. Schloss Auhof — cream Baroque plaster, rusticated plinth, white-framed window axes with
 *     straight piano-nobile pediments, quoins, cornice, terracotta mansard with round dormers.
 *  3. Hauptbibliothek + Learning Center — dark 1980s plinth carrying two stacked, slightly
 *     rotated glass reading volumes on 14 spun-concrete columns, beige textile screens, and the
 *     "Spanish Steps" seating stair.
 *  4. Science Park 1–5 — DOMICO silver bands, glass atrium slices, vertical louvre fins,
 *     cantilevered entrance canopies on slender columns, sedum planters and ridge skylights.
 *  5. Keplergebäude — mid-century window grid, glazed south portico, tilted PV arrays.
 *  6. LIT Open Innovation Center (on the JKU Technikum footprint beside the TNF Tower, where
 *     the real OIC stands; OSM has no separate OIC way) — red concrete base with workshop
 *     glazing, larch slat facade, dark steel frame, PV sawtooth roof.
 *     Mensa / Uni-Center — sandstone facade, dark-glass annex and cantilevered pond terrace.
 *
 * Shells wrap each GLB footprint 0.18 m outward (GLB parapet sits at +0.08), so there is no
 * z-fighting and the gameplay colliders (strip boxes of the same polygons) stay truthful.
 * Anything that leaves a footprint or rises above its collider is returned in `extraColliders`.
 * When `glbRoot` is given, the generic GLB rooftop plant (penthouses, HVAC, skylights, masts)
 * inside hero footprints is hidden so the hero roofs read cleanly; dispose() restores it.
 *
 * World convention: +X east, +Z south, +Y up, metres. Ground is y = 0.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { NavCollider, NavData, Vec2 } from '../shared/types';

export interface HeroBuildingsHandle {
  group: THREE.Group;
  /** Building names/prefixes whose generic GLB meshes can optionally be hidden or kept as structural core */
  replacedBuildingNames: string[];
  /** Solid volumes added outside or above the nav footprints (Spanish Steps, portico, canopy columns, raised LIT OIC, mansard). */
  extraColliders: NavCollider[];
  update(dt: number, elapsed: number): void;
  dispose(): void;
}

type V3 = [number, number, number];
interface Tile { tw: number; th: number; bay: number }
interface Aabb { minX: number; maxX: number; minZ: number; maxZ: number; maxY: number }
interface Footprint { id: string; name: string; poly: Vec2[]; top: number; roof: number; slices: NavCollider[] }
interface Obb { cx: number; cz: number; ux: number; uz: number; vx: number; vz: number; hl: number; hw: number }

const CLAD = 0.18;
const FONT = '"Barlow Condensed", "Arial Narrow", "Helvetica Neue", Arial, sans-serif';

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
const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
const yawOf = (ux: number, uz: number): number => Math.atan2(-uz, ux);
const rgb = (r: number, g: number, b: number): string => `rgb(${clamp(Math.round(r), 0, 255)},${clamp(Math.round(g), 0, 255)},${clamp(Math.round(b), 0, 255)})`;
const gray = (v: number): string => rgb(v, v, v);

// ───────────────────────────────────────────────────────────── polygon helpers

function area2(p: Vec2[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) { const a = p[i]; const b = p[(i + 1) % p.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return s;
}
/** Drops closing/duplicate points and orients the ring so area2 > 0 (outward normal = (dz, -dx)). */
function normalizePoly(src: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const q of src) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(q[0] - last[0], q[1] - last[1]) > 0.05) out.push([q[0], q[1]]);
  }
  if (out.length > 2 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= 0.05) out.pop();
  return area2(out) < 0 ? out.reverse() : out;
}
function edgeNormal(a: Vec2, b: Vec2): Vec2 {
  const dx = b[0] - a[0]; const dz = b[1] - a[1]; const l = Math.hypot(dx, dz) || 1;
  return [dz / l, -dx / l];
}
/** Mitred offset; d > 0 grows outward, d < 0 shrinks. */
function offsetPoly(p: Vec2[], d: number): Vec2[] {
  const n = p.length;
  return p.map((v, i) => {
    const n0 = edgeNormal(p[(i - 1 + n) % n], v);
    const n1 = edgeNormal(v, p[(i + 1) % n]);
    const k = 1 + n0[0] * n1[0] + n0[1] * n1[1];
    if (k < 0.2) return [v[0] + n1[0] * d, v[1] + n1[1] * d] as Vec2;
    let mx = (n0[0] + n1[0]) * (d / k); let mz = (n0[1] + n1[1]) * (d / k);
    const ml = Math.hypot(mx, mz); const lim = Math.abs(d) * 3;
    if (ml > lim) { mx *= lim / ml; mz *= lim / ml; }
    return [v[0] + mx, v[1] + mz] as Vec2;
  });
}
function pointInPoly(x: number, z: number, p: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, zi] = p[i]; const [xj, zj] = p[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / ((zj - zi) || 1e-9) + xi) inside = !inside;
  }
  return inside;
}
function distToEdges(x: number, z: number, p: Vec2[]): number {
  let best = Infinity;
  for (let i = 0; i < p.length; i++) {
    const a = p[i]; const b = p[(i + 1) % p.length];
    const dx = b[0] - a[0]; const dz = b[1] - a[1]; const l2 = dx * dx + dz * dz || 1e-9;
    const t = clamp(((x - a[0]) * dx + (z - a[1]) * dz) / l2, 0, 1);
    best = Math.min(best, Math.hypot(x - a[0] - t * dx, z - a[1] - t * dz));
  }
  return best;
}
/** Minimum-area oriented box over edge directions; u is the long axis, v = (-uz, ux). */
function obbOf(p: Vec2[]): Obb {
  let best: Obb | null = null; let bestArea = Infinity;
  for (let i = 0; i < p.length; i++) {
    const a = p[i]; const b = p[(i + 1) % p.length];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l < 0.5) continue;
    let ux = (b[0] - a[0]) / l; let uz = (b[1] - a[1]) / l;
    let u0 = Infinity; let u1 = -Infinity; let v0 = Infinity; let v1 = -Infinity;
    for (const q of p) { const pu = q[0] * ux + q[1] * uz; const pv = -q[0] * uz + q[1] * ux; u0 = Math.min(u0, pu); u1 = Math.max(u1, pu); v0 = Math.min(v0, pv); v1 = Math.max(v1, pv); }
    const area = (u1 - u0) * (v1 - v0); if (area >= bestArea) continue;
    bestArea = area;
    const cu = (u0 + u1) / 2; const cv = (v0 + v1) / 2; let hl = (u1 - u0) / 2; let hw = (v1 - v0) / 2;
    const cx = ux * cu - uz * cv; const cz = uz * cu + ux * cv;
    if (hw > hl) { const nx = -uz; const nz = ux; ux = nx; uz = nz; [hl, hw] = [hw, hl]; }
    best = { cx, cz, ux, uz, vx: -uz, vz: ux, hl, hw };
  }
  return best ?? { cx: p[0][0], cz: p[0][1], ux: 1, uz: 0, vx: 0, vz: 1, hl: 1, hw: 1 };
}
/** Grid samples inside the polygon (aligned to the obb), at least `margin` from every edge. */
function samplePoly(p: Vec2[], o: Obb, su: number, sv: number, margin: number): Vec2[] {
  const out: Vec2[] = [];
  for (let a = -o.hl + su / 2; a <= o.hl; a += su) {
    for (let b = -o.hw + sv / 2; b <= o.hw; b += sv) {
      const x = o.cx + o.ux * a + o.vx * b; const z = o.cz + o.uz * a + o.vz * b;
      if (pointInPoly(x, z, p) && distToEdges(x, z, p) >= margin) out.push([x, z]);
    }
  }
  return out;
}
function nearestEdgeDir(x: number, z: number, p: Vec2[]): Vec2 {
  let best = Infinity; let dir: Vec2 = [1, 0];
  for (let i = 0; i < p.length; i++) {
    const a = p[i]; const b = p[(i + 1) % p.length];
    const dx = b[0] - a[0]; const dz = b[1] - a[1]; const l = Math.hypot(dx, dz); if (l < 2) continue;
    const t = clamp(((x - a[0]) * dx + (z - a[1]) * dz) / (l * l), 0, 1);
    const d = Math.hypot(x - a[0] - t * dx, z - a[1] - t * dz);
    if (d < best) { best = d; dir = [dx / l, dz / l]; }
  }
  return dir;
}
/** Rotated rectangle → list of axis-aligned slices (keeps collision honest for skewed volumes). */
function rectBoxes(cx: number, cz: number, ux: number, uz: number, hl: number, hw: number, maxY: number, step = 2): Aabb[] {
  const n = Math.max(1, Math.ceil((2 * hl) / step)); const vx = -uz; const vz = ux; const out: Aabb[] = [];
  for (let s = 0; s < n; s++) {
    const a = -hl + (2 * hl * s) / n; const b = -hl + (2 * hl * (s + 1)) / n;
    const xs: number[] = []; const zs: number[] = [];
    for (const [l, w] of [[a, -hw], [b, -hw], [b, hw], [a, hw]]) { xs.push(cx + ux * l + vx * w); zs.push(cz + uz * l + vz * w); }
    out.push({ minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs), maxY });
  }
  return out;
}

// ───────────────────────────────────────────────────────────── geometry batching

class Batch {
  readonly p: number[] = []; readonly n: number[] = []; readonly t: number[] = [];
  tri(a: V3, b: V3, c: V3, ta: Vec2, tb: Vec2, tc: Vec2): void {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz); if (l < 1e-10) return;
    nx /= l; ny /= l; nz /= l;
    this.p.push(...a, ...b, ...c); this.n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz); this.t.push(...ta, ...tb, ...tc);
  }
  /** Quad a-b-c-d; when `facing` is given the winding is fixed so the front face points that way. */
  quad(a: V3, b: V3, c: V3, d: V3, ta: Vec2, tb: Vec2, tc: Vec2, td: Vec2, facing?: V3): void {
    if (facing) {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (Math.hypot(nx, ny, nz) < 1e-10) {
        const wx = d[0] - a[0], wy = d[1] - a[1], wz = d[2] - a[2];
        nx = vy * wz - vz * wy; ny = vz * wx - vx * wz; nz = vx * wy - vy * wx;
      }
      if (nx * facing[0] + ny * facing[1] + nz * facing[2] < 0) { this.tri(a, d, c, ta, td, tc); this.tri(a, c, b, ta, tc, tb); return; }
    }
    this.tri(a, b, c, ta, tb, tc); this.tri(a, c, d, ta, tc, td);
  }
  addGeometry(src: THREE.BufferGeometry, m?: THREE.Matrix4): void {
    const g = (src.index ? src.toNonIndexed() : src.clone());
    if (m) g.applyMatrix4(m);
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const pos = g.getAttribute('position'); const nor = g.getAttribute('normal'); const uv = g.getAttribute('uv');
    for (let i = 0; i < pos.count; i++) {
      this.p.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      this.n.push(nor.getX(i), nor.getY(i), nor.getZ(i));
      this.t.push(uv ? uv.getX(i) : 0, uv ? uv.getY(i) : 0);
    }
    g.dispose();
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.t, 2));
    g.computeBoundingSphere();
    return g;
  }
}

interface InstGroup { geo: THREE.BufferGeometry; mat: string; list: THREE.Matrix4[]; shadow: boolean }

class Kit {
  readonly batches = new Map<string, Batch>();
  readonly inst = new Map<string, InstGroup>();
  b(key: string): Batch { let b = this.batches.get(key); if (!b) { b = new Batch(); this.batches.set(key, b); } return b; }
  defInst(name: string, geo: THREE.BufferGeometry, mat: string, shadow = true): void { this.inst.set(name, { geo, mat, list: [], shadow }); }
  put(name: string, m: THREE.Matrix4): void { this.inst.get(name)?.list.push(m); }

  /** Vertical facade band around a polygon at `off` metres outside it. */
  shell(key: string, poly: Vec2[], y0: number, y1: number, off: number, tile: Tile, vBase = 0,
    filter?: (n: Vec2, len: number, i: number) => boolean, inward = false): void {
    const P = offsetPoly(poly, off); const B = this.b(key); const N = poly.length;
    const v0 = (y0 - vBase) / tile.th; const v1 = (y1 - vBase) / tile.th;
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N; const a = P[i]; const c = P[j];
      const len = Math.hypot(c[0] - a[0], c[1] - a[1]); if (len < 0.04) continue;
      const nrm = edgeNormal(poly[i], poly[j]);
      if (filter && !filter(nrm, len, i)) continue;
      const bays = Math.max(1, Math.round(len / tile.bay));
      const span = (Math.abs(len - bays * tile.bay) / (bays * tile.bay) <= 0.2 ? bays * tile.bay : len) / tile.tw;
      const f: V3 = inward ? [-nrm[0], 0, -nrm[1]] : [nrm[0], 0, nrm[1]];
      // u runs b → a so textures read left-to-right from outside
      B.quad([a[0], y0, a[1]], [c[0], y0, c[1]], [c[0], y1, c[1]], [a[0], y1, a[1]], [span, v0], [0, v0], [0, v1], [span, v1], f);
    }
  }
  /** Horizontal ring between two offsets (top or underside of a band). */
  ring(key: string, poly: Vec2[], offA: number, offB: number, y: number, up = true, filter?: (i: number) => boolean): void {
    const A = offsetPoly(poly, offA); const Bp = offsetPoly(poly, offB); const B = this.b(key); const N = poly.length;
    for (let i = 0; i < N; i++) {
      if (filter && !filter(i)) continue;
      const j = (i + 1) % N; const L = Math.hypot(A[j][0] - A[i][0], A[j][1] - A[i][1]); const w = Math.abs(offA - offB);
      B.quad([A[i][0], y, A[i][1]], [A[j][0], y, A[j][1]], [Bp[j][0], y, Bp[j][1]], [Bp[i][0], y, Bp[i][1]], [0, 0], [L, 0], [L, w], [0, w], [0, up ? 1 : -1, 0]);
    }
  }
  /** Projecting band: outer face + top + underside. */
  band(key: string, poly: Vec2[], y0: number, y1: number, out: number, base = CLAD, tile: Tile = { tw: 2, th: 2, bay: 2 }): void {
    this.shell(key, poly, y0, y1, out, tile, y0);
    this.ring(key, poly, out, base, y1, true);
    this.ring(key, poly, out, base, y0, false);
  }
  coping(key: string, poly: Vec2[], top: number, outOff = CLAD + 0.07, inOff = -0.5, t = 0.16): void {
    this.shell(key, poly, top - 0.02, top + t, outOff, { tw: 2, th: 2, bay: 2 }, top);
    this.ring(key, poly, outOff, inOff, top + t, true);
    this.shell(key, poly, top - 0.02, top + t, inOff, { tw: 2, th: 2, bay: 2 }, top, undefined, true);
  }
  cap(key: string, poly: Vec2[], y: number, tw: number, yaw = 0): void {
    const shape = new THREE.Shape(poly.map(([x, z]) => new THREE.Vector2(x, -z)));
    const g = new THREE.ShapeGeometry(shape); g.rotateX(-Math.PI / 2); g.translate(0, y, 0);
    const ng = g.toNonIndexed(); g.dispose();
    const pos = ng.getAttribute('position'); const uv = ng.getAttribute('uv') as THREE.BufferAttribute;
    const c = Math.cos(yaw); const s = Math.sin(yaw);
    for (let i = 0; i < pos.count; i++) { const x = pos.getX(i); const z = pos.getZ(i); uv.setXY(i, (x * c - z * s) / tw, (x * s + z * c) / tw); }
    this.b(key).addGeometry(ng); ng.dispose();
  }
  /** Oriented box (yaw about +Y), UVs in metres / (tw, th). */
  box(key: string, cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, yaw = 0, tw = 1, th = 1, topKey?: string): void {
    const c = Math.cos(yaw); const s = Math.sin(yaw);
    const X: V3 = [c, 0, -s]; const Z: V3 = [s, 0, c];
    const hx = sx / 2; const hy = sy / 2; const hz = sz / 2;
    const P = (lx: number, ly: number, lz: number): V3 => [cx + X[0] * lx + Z[0] * lz, cy + ly, cz + X[2] * lx + Z[2] * lz];
    const B = this.b(key); const T = this.b(topKey ?? key);
    const uv = (w: number, h: number): [Vec2, Vec2, Vec2, Vec2] => [[0, 0], [w / tw, 0], [w / tw, h / th], [0, h / th]];
    let q = uv(sz, sy); B.quad(P(hx, -hy, hz), P(hx, -hy, -hz), P(hx, hy, -hz), P(hx, hy, hz), ...q, X);
    B.quad(P(-hx, -hy, -hz), P(-hx, -hy, hz), P(-hx, hy, hz), P(-hx, hy, -hz), ...q, [-X[0], 0, -X[2]]);
    q = uv(sx, sy); B.quad(P(-hx, -hy, hz), P(hx, -hy, hz), P(hx, hy, hz), P(-hx, hy, hz), ...q, Z);
    B.quad(P(hx, -hy, -hz), P(-hx, -hy, -hz), P(-hx, hy, -hz), P(hx, hy, -hz), ...q, [-Z[0], 0, -Z[2]]);
    q = uv(sx, sz); T.quad(P(-hx, hy, hz), P(hx, hy, hz), P(hx, hy, -hz), P(-hx, hy, -hz), ...q, [0, 1, 0]);
    B.quad(P(-hx, -hy, -hz), P(hx, -hy, -hz), P(hx, -hy, hz), P(-hx, -hy, hz), ...q, [0, -1, 0]);
  }
}

// ───────────────────────────────────────────────────────────── canvas PBR painter

interface PaintBase { c: string | null; r: number; b: number }
interface TexSet { map: THREE.CanvasTexture; rough: THREE.CanvasTexture; bump: THREE.CanvasTexture; emit: THREE.CanvasTexture | null }

function canvas(w: number, h: number): { cv: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  return { cv, ctx: cv.getContext('2d') as CanvasRenderingContext2D };
}
function tex(cv: HTMLCanvasElement, srgb: boolean): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** Paints colour, roughness, height and (optionally) emissive layers together, in metres (origin bottom-left). */
class Painter {
  readonly W: number; readonly H: number; readonly sx: number; readonly sy: number; readonly rnd: () => number;
  readonly c: CanvasRenderingContext2D; readonly r: CanvasRenderingContext2D; readonly b: CanvasRenderingContext2D; readonly e: CanvasRenderingContext2D | null;
  private readonly cv: HTMLCanvasElement[] = [];
  constructor(readonly tw: number, readonly th: number, W: number, seed: number, base: PaintBase, emissive = false) {
    this.W = W; this.H = Math.max(16, Math.round((W * th) / tw)); this.sx = this.W / tw; this.sy = this.H / th; this.rnd = mulberry32(seed);
    const mk = (fill: string | null): CanvasRenderingContext2D => {
      const { cv, ctx } = canvas(this.W, this.H); this.cv.push(cv);
      if (fill) { ctx.fillStyle = fill; ctx.fillRect(0, 0, this.W, this.H); }
      return ctx;
    };
    this.c = mk(base.c); this.r = mk(gray(base.r)); this.b = mk(gray(base.b)); this.e = emissive ? mk('#000') : null;
  }
  px(x0: number, y0: number, x1: number, y1: number): [number, number, number, number] {
    return [x0 * this.sx, this.H - y1 * this.sy, (x1 - x0) * this.sx, (y1 - y0) * this.sy];
  }
  R(x0: number, y0: number, x1: number, y1: number, c?: string | null, r?: number | null, b?: number | null, e?: string | null): void {
    const [x, y, w, h] = this.px(x0, y0, x1, y1);
    if (c) { this.c.fillStyle = c; this.c.fillRect(x, y, w, h); }
    if (r != null) { this.r.fillStyle = gray(r); this.r.fillRect(x, y, w, h); }
    if (b != null) { this.b.fillStyle = gray(b); this.b.fillRect(x, y, w, h); }
    if (e && this.e) { this.e.fillStyle = e; this.e.fillRect(x, y, w, h); }
  }
  grad(x0: number, y0: number, x1: number, y1: number, top: string, bottom: string, layer: 'c' | 'e' = 'c'): void {
    const ctx = layer === 'c' ? this.c : this.e; if (!ctx) return;
    const [x, y, w, h] = this.px(x0, y0, x1, y1);
    const g = ctx.createLinearGradient(0, y, 0, y + h); g.addColorStop(0, top); g.addColorStop(1, bottom);
    ctx.fillStyle = g; ctx.fillRect(x, y, w, h);
  }
  speckle(n: number, x0: number, y0: number, x1: number, y1: number, color: () => string, size: number, bump?: () => number): void {
    for (let i = 0; i < n; i++) {
      const x = x0 + this.rnd() * (x1 - x0); const y = y0 + this.rnd() * (y1 - y0); const s = size * (0.5 + this.rnd());
      const [px, py, w, h] = this.px(x, y, x + s, y + s);
      this.c.fillStyle = color(); this.c.fillRect(px, py, Math.max(1, w), Math.max(1, h));
      if (bump) { this.b.fillStyle = gray(bump()); this.b.fillRect(px, py, Math.max(1, w), Math.max(1, h)); }
    }
  }
  textures(): TexSet {
    return { map: tex(this.cv[0], true), rough: tex(this.cv[1], false), bump: tex(this.cv[2], false), emit: this.e ? tex(this.cv[3], true) : null };
  }
}

/** Reflective glazing pane with optional interior glow / blinds. */
function glass(P: Painter, x0: number, y0: number, x1: number, y1: number, tint: V3, lit: number, warm = true, blinds = 0.25): void {
  const [r, g, b] = tint;
  P.grad(x0, y0, x1, y1, rgb(r * 1.7 + 38, g * 1.7 + 42, b * 1.7 + 50), rgb(r, g, b));
  P.R(x0, y0, x1, y1, null, 26, 60);
  const [x, y, w, h] = P.px(x0, y0, x1, y1);
  P.c.save(); P.c.beginPath(); P.c.rect(x, y, w, h); P.c.clip();
  P.c.fillStyle = 'rgba(255,255,255,0.07)';
  const k = P.rnd() * w; P.c.beginPath(); P.c.moveTo(x + k, y); P.c.lineTo(x + k + w * 0.35, y); P.c.lineTo(x + k - w * 0.2, y + h); P.c.lineTo(x + k - w * 0.55, y + h); P.c.fill();
  P.c.restore();
  const on = P.rnd() < lit;
  if (on) {
    const a = 0.55 + P.rnd() * 0.45;
    P.grad(x0, y0, x1, y1, warm ? `rgba(255,214,150,${a})` : `rgba(220,234,255,${a})`, warm ? `rgba(255,168,92,${a * 0.75})` : `rgba(170,200,240,${a * 0.75})`, 'e');
  }
  if (P.rnd() < blinds) {
    const yb = y1 - (y1 - y0) * (0.18 + P.rnd() * 0.5);
    P.R(x0, yb, x1, y1, '#cdc4b1', 205, 95, on ? '#5a4128' : null);
    for (let yy = yb; yy < y1; yy += 0.09) P.R(x0, yy, x1, yy + 0.015, '#a99f8c', null, 70);
  }
}

// ───────────────────────────────────────────────────────────── facade textures

function paintTnf(): TexSet {
  const P = new Painter(10.8, 6.8, 512, 11, { c: '#cbc6bb', r: 215, b: 150 }, true);
  P.speckle(2600, 0, 0, 10.8, 6.8, () => gray(170 + P.rnd() * 50), 0.02, () => 130 + P.rnd() * 40);
  for (let f = 0; f < 2; f++) {
    const y = f * 3.4;
    for (let yy = y + 0.3; yy < y + 0.9; yy += 0.3) P.R(0, yy, 10.8, yy + 0.012, '#b3ada1', null, 128);
    for (let k = 0; k < 4; k++) {
      const x = k * 2.7;
      P.R(x + 0.3, y + 0.88, x + 2.4, y + 0.97, '#dcd7cd', 190, 185);
      P.R(x + 0.32, y + 0.97, x + 2.38, y + 3.14, '#3f3a33', 200, 40);
      glass(P, x + 0.4, y + 1.02, x + 2.3, y + 3.06, [40, 34, 28], 0.32, true, 0.3);
      P.R(x + 1.32, y + 1.02, x + 1.38, y + 3.06, '#7b6447', 95, 75);
      P.R(x + 0.4, y + 2.43, x + 2.3, y + 2.48, '#7b6447', 95, 75);
      P.R(x + 0.32, y + 3.06, x + 2.38, y + 3.14, '#2a2622', null, 30);
      P.R(x, y, x + 0.2, y + 3.4, '#dad5ca', 205, 250);
      P.R(x + 2.5, y, x + 2.7, y + 3.4, '#dad5ca', 205, 250);
      P.R(x + 0.2, y, x + 0.26, y + 3.4, '#9e998e', null, 95);
      P.R(x + 2.44, y, x + 2.5, y + 3.4, '#a9a498', null, 110);
    }
  }
  return P.textures();
}
function paintTnfMech(): TexSet {
  const P = new Painter(2.7, 3.4, 256, 12, { c: '#5c6062', r: 120, b: 120 });
  P.R(0, 0, 2.7, 0.35, '#cfcac0', 210, 200); P.R(0, 3.05, 2.7, 3.4, '#cfcac0', 210, 200);
  for (let y = 0.4; y < 3.0; y += 0.16) { P.grad(0, y, 2.7, y + 0.13, '#a3a8aa', '#3a3e41'); P.R(0, y, 2.7, y + 0.13, null, 110, 210); P.R(0, y + 0.13, 2.7, y + 0.16, '#1d2022', 150, 30); }
  P.R(0, 0.35, 0.12, 3.05, '#cfcac0', 210, 240); P.R(2.58, 0.35, 2.7, 3.05, '#cfcac0', 210, 240);
  return P.textures();
}
function paintAuhofPlinth(): TexSet {
  const P = new Painter(7.6, 3.6, 512, 21, { c: '#bcae92', r: 232, b: 150 }, true);
  P.speckle(3000, 0, 0, 7.6, 3.6, () => rgb(160 + P.rnd() * 45, 148 + P.rnd() * 40, 120 + P.rnd() * 30), 0.025);
  P.R(0, 0, 7.6, 0.45, '#8c8475', 235, 175);
  for (let i = 0, y = 0.45; y < 3.6; i++, y += 0.45) {
    P.R(0, y, 7.6, y + 0.045, '#7f735f', null, 40);
    for (let x = (i % 2) * 0.55; x < 7.6; x += 1.1) P.R(x, y, x + 0.03, y + 0.45, '#8a7e69', null, 60);
  }
  for (let k = 0; k < 2; k++) {
    const cx = k * 3.8 + 1.9;
    P.R(cx - 0.74, 0.74, cx + 0.74, 2.8, '#d8ccb2', 220, 205);
    glass(P, cx - 0.55, 0.9, cx + 0.55, 2.6, [30, 38, 36], 0.25, true, 0.15);
    P.R(cx - 0.03, 0.9, cx + 0.03, 2.6, '#f1ede4', 200, 190); P.R(cx - 0.55, 1.98, cx + 0.55, 2.03, '#f1ede4', 200, 190);
    for (let gx = cx - 0.48; gx < cx + 0.55; gx += 0.16) P.R(gx, 0.9, gx + 0.022, 1.9, '#23211e', 150, 230);
    P.R(cx - 0.16, 2.6, cx + 0.16, 2.98, '#e2d7bf', 215, 240);
  }
  return P.textures();
}
function paintAuhofUpper(): TexSet {
  const P = new Painter(7.6, 7.2, 512, 22, { c: '#e6d9be', r: 238, b: 128 }, true);
  P.speckle(2400, 0, 0, 7.6, 7.2, () => `rgba(${180 + P.rnd() * 40},${165 + P.rnd() * 35},${130 + P.rnd() * 30},0.35)`, 0.05);
  for (let k = 0; k <= 2; k++) P.R(k * 3.8 - 0.2, 0, k * 3.8 + 0.2, 7.2, '#ede3cc', 236, 160);
  for (let k = 0; k < 2; k++) {
    const cx = k * 3.8 + 1.9;
    // piano nobile — straight pediment
    P.R(cx - 0.9, 0.48, cx + 0.9, 0.62, '#f4f0e6', 220, 205);
    P.R(cx - 0.78, 0.62, cx + 0.78, 3.0, '#f4f0e6', 220, 200);
    glass(P, cx - 0.6, 0.76, cx + 0.6, 2.86, [32, 40, 40], 0.35, true, 0.3);
    P.R(cx - 0.025, 0.76, cx + 0.025, 2.86, '#f7f4ec', 210, 190); P.R(cx - 0.6, 2.2, cx + 0.6, 2.25, '#f7f4ec', 210, 190);
    P.R(cx - 0.92, 3.0, cx + 0.92, 3.05, '#b8aa8c', null, 90);
    P.R(cx - 0.92, 3.05, cx + 0.92, 3.2, '#f4f0e6', 220, 215);
    P.R(cx - 1.0, 3.2, cx + 1.0, 3.34, '#faf7f0', 220, 245);
    P.R(cx - 1.0, 3.34, cx + 1.0, 3.38, '#c7b998', null, 100);
    // second floor — eared frame
    P.R(cx - 0.8, 4.0, cx + 0.8, 4.12, '#f4f0e6', 220, 205);
    P.R(cx - 0.7, 4.12, cx + 0.7, 6.3, '#f4f0e6', 220, 200);
    P.R(cx - 0.84, 6.08, cx + 0.84, 6.3, '#f4f0e6', 220, 205);
    glass(P, cx - 0.55, 4.25, cx + 0.55, 6.15, [32, 40, 40], 0.28, true, 0.3);
    P.R(cx - 0.025, 4.25, cx + 0.025, 6.15, '#f7f4ec', 210, 190); P.R(cx - 0.55, 5.55, cx + 0.55, 5.6, '#f7f4ec', 210, 190);
  }
  return P.textures();
}
function paintLibrary(): TexSet {
  const P = new Painter(12, 6.8, 512, 31, { c: '#5e544b', r: 225, b: 140 }, true);
  P.speckle(4200, 0, 0, 12, 6.8, () => rgb(70 + P.rnd() * 50, 62 + P.rnd() * 44, 54 + P.rnd() * 40), 0.025, () => 110 + P.rnd() * 60);
  for (let f = 0; f < 2; f++) {
    const y = f * 3.4;
    P.R(0, y + 0.95, 12, y + 1.05, '#4a423b', null, 90);
    P.R(0, y + 1.05, 12, y + 2.65, '#2a2723', 200, 50);
    for (let x = 0; x < 12; x += 1.5) glass(P, x + 0.06, y + 1.1, x + 1.44, y + 2.6, [26, 30, 34], 0.45, true, 0.35);
    P.R(0, y + 2.65, 12, y + 2.8, '#6f655b', 220, 200);
    P.R(0, y + 0.4, 12, y + 0.45, '#463e37', null, 100);
  }
  for (let x = 0; x < 12; x += 3) P.R(x, 0, x + 0.04, 6.8, '#3c352f', null, 80);
  return P.textures();
}
function paintCurtain(): TexSet {
  const P = new Painter(6, 4.4, 512, 41, { c: '#3a4850', r: 30, b: 120 }, true);
  P.R(0, 0, 6, 0.34, '#e8e6e0', 210, 220);
  for (let x = 0; x < 6; x += 1.5) {
    glass(P, x, 0.34, x + 1.5, 4.4, [56, 72, 82], 0.9, true, 0.1);
    for (let s = 0; s < 3; s++) { const yy = 0.6 + s * 0.42; P.R(x + 0.15 + P.rnd() * 0.3, yy, x + 0.9 + P.rnd() * 0.5, yy + 0.3, `rgba(40,34,28,0.55)`, null, null, 'rgba(90,60,30,1)'); }
    P.R(x + 0.1, 4.08, x + 1.4, 4.13, null, null, null, 'rgba(255,240,215,1)');
    P.R(x, 0.34, x + 0.06, 4.4, '#d6d9da', 70, 210);
  }
  P.R(0, 2.6, 6, 2.64, '#cfd3d5', 70, 190);
  return P.textures();
}
function paintScreen(): TexSet {
  const P = new Painter(6, 4.4, 512, 42, { c: null, r: 230, b: 128 });
  for (let x = 0; x < 6; x += 1.5) {
    const deploy = P.rnd() < 0.72 ? 1 : 0.25 + P.rnd() * 0.5;
    const yb = 4.4 - 4.1 * deploy;
    for (let s = x + 0.04; s < x + 1.46; s += 0.2) { P.grad(s, yb, s + 0.12, 4.3, '#e4d5b4', '#c9b68e'); }
    P.R(x, 4.28, x + 1.5, 4.4, '#c8ccce', 100, 200); P.R(x, yb - 0.05, x + 1.5, yb, '#c8ccce', 100, 200);
  }
  return P.textures();
}
function paintScience(): TexSet {
  const P = new Painter(12.8, 6.8, 512, 51, { c: '#b9c0c4', r: 95, b: 190 }, true);
  for (let f = 0; f < 2; f++) {
    const y = f * 3.4;
    P.grad(0, y, 12.8, y + 1.15, '#cfd5d8', '#a9b1b6');
    for (let x = 0; x < 12.8; x += 1.6) P.R(x, y, x + 0.02, y + 1.15, '#7d868c', null, 90);
    P.R(0, y + 0.56, 12.8, y + 0.58, '#9aa3a8', null, 150);
    P.R(0, y + 1.15, 12.8, y + 1.22, '#2a3136', 180, 40);
    for (let x = 0; x < 12.8; x += 1.6) glass(P, x + 0.03, y + 1.22, x + 1.57, y + 3.36, [38, 56, 70], 0.3, false, 0.3);
    for (let x = 0; x < 12.8; x += 1.6) P.R(x, y + 1.22, x + 0.05, y + 3.4, '#9ea6ab', 90, 200);
    P.R(0, y + 3.36, 12.8, y + 3.4, '#8f989d', 90, 200);
  }
  return P.textures();
}
function paintScienceGlass(): TexSet {
  const P = new Painter(1.6, 3.4, 256, 52, { c: '#1e3c58', r: 25, b: 110 }, true);
  glass(P, 0, 0.18, 1.6, 3.4, [26, 58, 92], 0.65, false, 0);
  P.R(0, 0, 1.6, 0.18, '#2b3338', 150, 160); P.R(0, 0, 0.05, 3.4, '#b6bec3', 80, 220); P.R(0.78, 0, 0.82, 3.4, '#b6bec3', 80, 220);
  return P.textures();
}
function paintKepler(): TexSet {
  const P = new Painter(12, 6.8, 512, 61, { c: '#d3cdc0', r: 220, b: 170 }, true);
  P.speckle(2000, 0, 0, 12, 6.8, () => gray(180 + P.rnd() * 40), 0.02);
  for (let f = 0; f < 2; f++) {
    const y = f * 3.4;
    P.R(0, y, 12, y + 0.15, '#c9c3b6', 215, 200);
    for (let k = 0; k < 4; k++) {
      const x = k * 3;
      P.R(x + 0.25, y + 0.2, x + 2.75, y + 0.88, '#7c8b8a', 120, 120);
      P.R(x + 0.25, y + 0.88, x + 2.75, y + 0.95, '#d9d4c8', 200, 180);
      glass(P, x + 0.25, y + 0.95, x + 2.75, y + 3.08, [36, 44, 46], 0.35, true, 0.35);
      for (const mx of [x + 1.06, x + 1.94]) P.R(mx - 0.025, y + 0.95, mx + 0.025, y + 3.08, '#5d6466', 100, 170);
      P.R(x + 0.25, y + 2.53, x + 2.75, y + 2.58, '#5d6466', 100, 170);
      P.R(x, y, x + 0.25, y + 3.4, '#ddd8cc', 220, 225);
    }
  }
  return P.textures();
}
function paintOicBase(): TexSet {
  const P = new Painter(12, 4.8, 512, 71, { c: '#9c4f3e', r: 222, b: 140 }, true);
  P.speckle(3200, 0, 0, 12, 4.8, () => rgb(130 + P.rnd() * 50, 62 + P.rnd() * 26, 48 + P.rnd() * 20), 0.025, () => 120 + P.rnd() * 50);
  for (let k = 0; k < 2; k++) {
    const x = k * 6;
    P.R(x + 0.7, 0, x + 6, 0.16, '#2a2d30', 150, 150);
    for (let s = 0; s < 4; s++) glass(P, x + 0.7 + s * 1.325, 0.16, x + 0.7 + (s + 1) * 1.325, 4.3, [40, 48, 52], 0.7, false, 0.05);
    for (let s = 0; s <= 4; s++) { const mx = x + 0.7 + s * 1.325; P.R(mx - 0.035, 0.16, mx + 0.035, 4.3, '#2a2d30', 120, 200); }
    P.R(x + 0.7, 3.18, x + 6, 3.24, '#2a2d30', 120, 200);
    P.R(x + 0.7, 4.3, x + 6, 4.36, '#6e3427', null, 70);
    P.R(x + 0.66, 0, x + 0.7, 4.3, '#6e3427', null, 80);
  }
  return P.textures();
}
function paintOicTimber(): TexSet {
  const P = new Painter(4.8, 6.4, 512, 72, { c: '#1e2224', r: 40, b: 40 }, true);
  for (let f = 0; f < 2; f++) {
    const y = f * 3.2;
    for (let k = 0; k < 2; k++) {
      const x = k * 2.4; const open = P.rnd() < 0.3;
      glass(P, x, y + 0.28, x + 2.4, y + 3.2, [30, 34, 36], 0.4, true, 0.1);
      for (let s = x + 0.02; s < x + 2.4; s += 0.16) {
        if (open && s > x + 0.6 && s < x + 1.8) continue;
        const t = P.rnd(); const col = t < 0.4 ? rgb(164 + P.rnd() * 14, 122 + P.rnd() * 10, 78) : t < 0.8 ? rgb(140, 106 + P.rnd() * 8, 71) : rgb(154, 143, 128);
        P.R(s, y + 0.28, s + 0.075, y + 3.2, col, 200, 215);
        P.R(s + 0.06, y + 0.28, s + 0.075, y + 3.2, 'rgba(0,0,0,0.25)', null, 150);
      }
    }
    P.R(0, y, 4.8, y + 0.28, '#2b2e31', 120, 200);
  }
  return P.textures();
}
function paintMensa(): TexSet {
  const P = new Painter(7.2, 6.8, 512, 81, { c: '#d8c6a0', r: 230, b: 150 }, true);
  P.speckle(3000, 0, 0, 7.2, 6.8, () => rgb(190 + P.rnd() * 35, 172 + P.rnd() * 30, 132 + P.rnd() * 26), 0.03, () => 130 + P.rnd() * 40);
  for (let y = 0; y < 6.8; y += 0.85) P.R(0, y, 7.2, y + 0.02, '#a8966f', null, 90);
  for (let x = 0; x < 7.2; x += 1.8) P.R(x, 0, x + 0.02, 6.8, '#a8966f', null, 90);
  for (let f = 0; f < 2; f++) for (let k = 0; k < 2; k++) {
    const x = k * 3.6; const y = f * 3.4;
    P.R(x + 0.52, y + 0.62, x + 3.08, y + 3.18, '#9c8b6c', 210, 60);
    glass(P, x + 0.6, y + 0.7, x + 3.0, y + 3.1, [30, 36, 38], 0.4, true, 0.25);
    P.R(x + 1.78, y + 0.7, x + 1.82, y + 3.1, '#2a2a28', 120, 120);
  }
  return P.textures();
}
function paintMensaGlass(): TexSet {
  const P = new Painter(8, 3.4, 512, 82, { c: '#1f2a2e', r: 25, b: 110 }, true);
  for (let x = 0; x < 8; x += 2) {
    glass(P, x, 0, x + 2, 3.4, [24, 32, 36], 0.85, true, 0.05);
    P.grad(x, 0, x + 2, 1.2, 'rgba(255,190,120,0.0)', 'rgba(255,190,120,0.55)', 'e');
    P.R(x, 0, x + 0.05, 3.4, '#121516', 120, 200);
  }
  P.R(0, 2.7, 8, 2.75, '#121516', 120, 200);
  return P.textures();
}

// roofs & small surfaces
function paintSedum(): TexSet {
  const P = new Painter(4, 4, 512, 91, { c: '#5e7a35', r: 245, b: 120 });
  const cols = ['#7f9a3f', '#4f6b2b', '#a04f3a', '#8c6a3a', '#c9b25a', '#6d8a3c'];
  P.speckle(9000, 0, 0, 4, 4, () => cols[Math.floor(P.rnd() * cols.length)], 0.025, () => 90 + P.rnd() * 120);
  return P.textures();
}
function paintGravel(): TexSet {
  const P = new Painter(4, 4, 512, 92, { c: '#8e8b86', r: 245, b: 128 });
  P.speckle(10000, 0, 0, 4, 4, () => gray(100 + P.rnd() * 90), 0.02, () => 60 + P.rnd() * 160);
  return P.textures();
}
function paintPaver(): TexSet {
  const P = new Painter(2.4, 2.4, 512, 93, { c: '#b9b5ac', r: 230, b: 160 });
  P.speckle(3000, 0, 0, 2.4, 2.4, () => gray(160 + P.rnd() * 50), 0.012);
  for (let i = 0; i <= 4; i++) { P.R(i * 0.6 - 0.01, 0, i * 0.6 + 0.01, 2.4, '#7e7a72', null, 60); P.R(0, i * 0.6 - 0.01, 2.4, i * 0.6 + 0.01, '#7e7a72', null, 60); }
  return P.textures();
}
function paintTerracotta(): TexSet {
  const P = new Painter(2, 2, 512, 94, { c: '#7d3421', r: 180, b: 60 });
  for (let row = 0, y = 2; y > -0.2; row++, y -= 0.16) {
    for (let x = (row % 2) * 0.09 - 0.09; x < 2; x += 0.18) {
      const t = P.rnd(); const col = t < 0.33 ? '#a5452c' : t < 0.66 ? '#b4553a' : '#93402a';
      const [px, py, w, h] = P.px(x + 0.008, y - 0.25, x + 0.172, y);
      P.c.fillStyle = col; P.b.fillStyle = gray(150 + P.rnd() * 60);
      for (const ctx of [P.c, P.b]) { ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px + w, py); ctx.lineTo(px + w, py + h - w / 2); ctx.arc(px + w / 2, py + h - w / 2, w / 2, 0, Math.PI); ctx.closePath(); ctx.fill(); }
      P.R(x + 0.008, y - 0.25, x + 0.172, y - 0.23, 'rgba(40,14,8,0.35)', null, 70);
    }
  }
  return P.textures();
}
function paintDeck(): TexSet {
  const P = new Painter(2, 2, 512, 95, { c: '#2a2018', r: 210, b: 40 });
  for (let y = 0; y < 2; y += 0.145) { const t = P.rnd(); P.R(0, y + 0.012, 2, y + 0.145, rgb(150 + t * 30, 112 + t * 22, 74 + t * 14), 205, 190); }
  P.speckle(1500, 0, 0, 2, 2, () => 'rgba(70,50,30,0.25)', 0.02);
  return P.textures();
}
function paintConcrete(): TexSet {
  const P = new Painter(4, 4, 512, 96, { c: '#c9c6bf', r: 200, b: 140 });
  P.speckle(5000, 0, 0, 4, 4, () => gray(170 + P.rnd() * 50), 0.015, () => 120 + P.rnd() * 40);
  for (const x of [0.5, 1.5, 2.5, 3.5]) for (const y of [0.6, 1.8, 3.0]) P.R(x - 0.015, y - 0.015, x + 0.015, y + 0.015, '#8a867f', null, 60);
  P.R(0, 0, 4, 0.01, '#a19d95', null, 100); P.R(0, 0, 0.01, 4, '#a19d95', null, 100);
  return P.textures();
}
function paintPv(): TexSet {
  const P = new Painter(1, 1.7, 256, 97, { c: '#1b2847', r: 40, b: 120 });
  P.R(0, 0, 1, 0.03, '#b8bec2', 90, 200); P.R(0, 1.67, 1, 1.7, '#b8bec2', 90, 200); P.R(0, 0, 0.03, 1.7, '#b8bec2', 90, 200); P.R(0.97, 0, 1, 1.7, '#b8bec2', 90, 200);
  for (let i = 0; i < 6; i++) for (let j = 0; j < 10; j++) {
    const x = 0.04 + i * 0.153; const y = 0.04 + j * 0.162;
    P.grad(x, y, x + 0.147, y + 0.156, '#2b3c62', '#17223d');
    P.R(x + 0.05, y, x + 0.054, y + 0.156, '#6c7d96', 60, null); P.R(x + 0.1, y, x + 0.104, y + 0.156, '#6c7d96', 60, null);
  }
  return P.textures();
}
function paintLeaves(): HTMLCanvasElement {
  const { cv, ctx } = canvas(512, 512); const rnd = mulberry32(98);
  ctx.strokeStyle = 'rgba(70,58,34,0.9)'; ctx.lineWidth = 3;
  for (let i = 0; i < 9; i++) { ctx.beginPath(); let x = rnd() * 512; ctx.moveTo(x, 512); for (let y = 512; y > 0; y -= 40) { x += (rnd() - 0.5) * 50; ctx.lineTo(x, y); } ctx.stroke(); }
  const greens = ['#3f6b2a', '#4f7f31', '#2f5a24', '#6a9a3c', '#557a2e'];
  for (let i = 0; i < 1700; i++) {
    const x = rnd() * 512; const y = rnd() * 512; const r = 6 + rnd() * 11;
    if (rnd() < 0.18 && y < 200) continue;
    ctx.fillStyle = greens[Math.floor(rnd() * greens.length)];
    ctx.beginPath(); ctx.ellipse(x, y, r, r * 0.55, rnd() * Math.PI, 0, Math.PI * 2); ctx.fill();
  }
  return cv;
}
function paintGlow(): HTMLCanvasElement {
  const { cv, ctx } = canvas(64, 256);
  const g = ctx.createLinearGradient(0, 256, 0, 0); g.addColorStop(0, 'rgba(255,214,150,1)'); g.addColorStop(0.35, 'rgba(255,196,120,0.45)'); g.addColorStop(1, 'rgba(255,180,100,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 64, 256);
  const h = ctx.createLinearGradient(0, 0, 64, 0); h.addColorStop(0, 'rgba(0,0,0,1)'); h.addColorStop(0.5, 'rgba(0,0,0,0)'); h.addColorStop(1, 'rgba(0,0,0,1)');
  ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = h; ctx.fillRect(0, 0, 64, 256);
  return cv;
}

const SIGNS: Array<{ key: string; text: string; bg: string; fg: string }> = [
  { key: 'kepler', text: 'KEPLERGEBÄUDE', bg: '#2e3236', fg: '#f3f1ea' },
  { key: 'oic', text: 'LIT  OPEN INNOVATION CENTER', bg: '#141516', fg: '#f3f1ea' },
  { key: 'mensa', text: 'MENSA · UNI-CENTER', bg: '#cbb88f', fg: '#2a2620' },
  { key: 'lc', text: 'LEARNING CENTER', bg: '#eeece6', fg: '#24282c' },
  { key: 'sp1', text: 'SCIENCE PARK 1', bg: '#c9ced1', fg: '#1f2a33' },
  { key: 'sp2', text: 'SCIENCE PARK 2', bg: '#c9ced1', fg: '#1f2a33' },
  { key: 'sp3', text: 'SCIENCE PARK 3', bg: '#c9ced1', fg: '#1f2a33' },
  { key: 'sp4', text: 'SCIENCE PARK 4', bg: '#c9ced1', fg: '#1f2a33' },
  { key: 'sp5', text: 'SCIENCE PARK 5', bg: '#c9ced1', fg: '#1f2a33' },
  { key: 'tnf', text: 'TNF', bg: '#cbc6bb', fg: '#2b2723' },
];
const SIGN_ROW = 64;
function paintSigns(): { map: THREE.CanvasTexture; emit: THREE.CanvasTexture } {
  const W = 1024; const H = SIGN_ROW * SIGNS.length;
  const a = canvas(W, H); const e = canvas(W, H); e.ctx.fillStyle = '#000'; e.ctx.fillRect(0, 0, W, H);
  SIGNS.forEach((s, i) => {
    const y = i * SIGN_ROW;
    a.ctx.fillStyle = s.bg; a.ctx.fillRect(0, y, W, SIGN_ROW);
    for (const [ctx, col] of [[a.ctx, s.fg], [e.ctx, '#fff4dc']] as Array<[CanvasRenderingContext2D, string]>) {
      ctx.save(); ctx.font = `700 46px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = col;
      const w = ctx.measureText(s.text).width; const k = Math.min(1, (W - 60) / Math.max(1, w));
      ctx.translate(W / 2, y + SIGN_ROW / 2 + 2); ctx.scale(k, 1); ctx.fillText(s.text, 0, 0); ctx.restore();
    }
  });
  return { map: tex(a.cv, true), emit: tex(e.cv, true) };
}

// ───────────────────────────────────────────────────────────── materials

const TILES = {
  tnf: { tw: 10.8, th: 6.8, bay: 2.7 }, tnfMech: { tw: 2.7, th: 3.4, bay: 2.7 },
  auhofPlinth: { tw: 7.6, th: 3.6, bay: 3.8 }, auhofUpper: { tw: 7.6, th: 7.2, bay: 3.8 },
  library: { tw: 12, th: 6.8, bay: 3 }, curtain: { tw: 6, th: 4.4, bay: 1.5 }, screen: { tw: 6, th: 4.4, bay: 1.5 },
  science: { tw: 12.8, th: 6.8, bay: 3.2 }, kepler: { tw: 12, th: 6.8, bay: 3 },
  oicBase: { tw: 12, th: 4.8, bay: 6 }, oicTimber: { tw: 4.8, th: 6.4, bay: 2.4 },
  mensa: { tw: 7.2, th: 6.8, bay: 3.6 }, mensaGlass: { tw: 8, th: 3.4, bay: 2 },
} satisfies Record<string, Tile>;

function buildMaterials(): { mats: Map<string, THREE.Material>; textures: THREE.Texture[]; glow: THREE.MeshBasicMaterial; beacon: THREE.MeshBasicMaterial; uplight: THREE.MeshBasicMaterial } {
  const mats = new Map<string, THREE.Material>(); const textures: THREE.Texture[] = [];
  const pbr = (key: string, t: TexSet, o: { metal?: number; bump?: number; emit?: number; env?: number; color?: string } = {}): void => {
    textures.push(t.map, t.rough, t.bump); if (t.emit) textures.push(t.emit);
    mats.set(key, new THREE.MeshStandardMaterial({
      name: `hero_${key}`, map: t.map, roughnessMap: t.rough, roughness: 1, metalness: o.metal ?? 0.05,
      bumpMap: t.bump, bumpScale: o.bump ?? 1.2, color: o.color ?? '#ffffff', envMapIntensity: o.env ?? 1,
      emissiveMap: t.emit ?? null, emissive: t.emit ? '#ffffff' : '#000000', emissiveIntensity: t.emit ? (o.emit ?? 0.55) : 0,
    }));
  };
  const plain = (key: string, color: string, rough: number, metal: number, extra: THREE.MeshStandardMaterialParameters = {}): void => {
    mats.set(key, new THREE.MeshStandardMaterial({ name: `hero_${key}`, color, roughness: rough, metalness: metal, ...extra }));
  };
  pbr('tnf', paintTnf(), { bump: 1.6 }); pbr('tnfMech', paintTnfMech(), { metal: 0.45, bump: 1.4 });
  pbr('auhofPlinth', paintAuhofPlinth(), { bump: 1.8 }); pbr('auhofUpper', paintAuhofUpper(), { bump: 1.1 });
  pbr('library', paintLibrary(), { bump: 1.4 }); pbr('curtain', paintCurtain(), { metal: 0.35, emit: 0.8, env: 1.3 });
  pbr('science', paintScience(), { metal: 0.5, bump: 1.0, env: 1.2 }); pbr('spGlass', paintScienceGlass(), { metal: 0.45, emit: 0.7, env: 1.4 });
  pbr('kepler', paintKepler(), { bump: 1.3 }); pbr('oicBase', paintOicBase(), { bump: 1.5, emit: 0.7 });
  pbr('oicTimber', paintOicTimber(), { bump: 2.0, emit: 0.5 }); pbr('mensa', paintMensa(), { bump: 1.3 });
  pbr('mensaGlass', paintMensaGlass(), { metal: 0.4, emit: 0.85, env: 1.3 });
  pbr('sedum', paintSedum(), { bump: 2.2 }); pbr('gravel', paintGravel(), { bump: 2.0 }); pbr('paver', paintPaver(), { bump: 1.2 });
  pbr('terracotta', paintTerracotta(), { bump: 2.4 }); pbr('deck', paintDeck(), { bump: 1.6 }); pbr('concrete', paintConcrete(), { bump: 0.9 });
  pbr('pv', paintPv(), { metal: 0.6, bump: 0.6, env: 1.3 });
  const scr = paintScreen(); textures.push(scr.map, scr.rough, scr.bump);
  mats.set('screen', new THREE.MeshStandardMaterial({ name: 'hero_screen', map: scr.map, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.9, metalness: 0 }));
  const leaves = tex(paintLeaves(), true); textures.push(leaves);
  mats.set('leaves', new THREE.MeshStandardMaterial({ name: 'hero_leaves', map: leaves, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.85, metalness: 0 }));
  const signs = paintSigns(); textures.push(signs.map, signs.emit);
  mats.set('signs', new THREE.MeshStandardMaterial({ name: 'hero_signs', map: signs.map, emissiveMap: signs.emit, emissive: '#ffffff', emissiveIntensity: 0.6, roughness: 0.55, metalness: 0.1 }));
  plain('aluminium', '#c4cacd', 0.32, 0.85); plain('darkSteel', '#2b2e31', 0.45, 0.7); plain('somnium', '#cfd3d6', 0.36, 0.6);
  plain('trim', '#f2ede2', 0.78, 0); plain('zinc', '#5b6265', 0.5, 0.6);
  plain('skylight', '#9fbccb', 0.08, 0.7, { emissive: '#bcd6ff', emissiveIntensity: 0.12, envMapIntensity: 1.5 });
  plain('windowDark', '#1f2629', 0.12, 0.6, { emissive: '#ffb873', emissiveIntensity: 0.35 });
  const glowTex = tex(paintGlow(), true); textures.push(glowTex);
  const glow = new THREE.MeshBasicMaterial({ name: 'hero_glow', map: glowTex, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
  const uplight = new THREE.MeshBasicMaterial({ name: 'hero_uplight', color: '#ffd9a0', toneMapped: false });
  const beacon = new THREE.MeshBasicMaterial({ name: 'hero_beacon', color: '#ff2a1a', toneMapped: false });
  mats.set('glow', glow); mats.set('uplight', uplight); mats.set('beacon', beacon);
  return { mats, textures, glow, beacon, uplight };
}

// ───────────────────────────────────────────────────────────── nav lookup & placement checks

function collectFootprints(nav: NavData): Map<string, Footprint> {
  const out = new Map<string, Footprint>();
  for (const c of nav.colliders ?? []) {
    if (c.kind !== 'building') continue;
    const base = c.id.split('#')[0];
    let fp = out.get(base);
    if (!fp) { fp = { id: base, name: c.name, poly: [], top: 0, roof: 0, slices: [] }; out.set(base, fp); }
    fp.slices.push(c); fp.top = Math.max(fp.top, c.maxY);
    if (!fp.poly.length && c.polygon && c.polygon.length >= 3) fp.poly = normalizePoly(c.polygon);
  }
  for (const [k, fp] of out) {
    if (fp.poly.length < 3) {
      const xs = fp.slices.flatMap((s) => [s.minX, s.maxX]); const zs = fp.slices.flatMap((s) => [s.minZ, s.maxZ]);
      if (fp.slices.length !== 1) { out.delete(k); continue; }
      fp.poly = normalizePoly([[Math.min(...xs), Math.min(...zs)], [Math.max(...xs), Math.min(...zs)], [Math.max(...xs), Math.max(...zs)], [Math.min(...xs), Math.max(...zs)]]);
    }
    fp.roof = fp.top - 0.55;
  }
  return out;
}
function findFp(map: Map<string, Footprint>, ids: string[], name: RegExp): Footprint | undefined {
  for (const id of ids) { const f = map.get(id); if (f) return f; }
  let best: Footprint | undefined; let bestA = 0;
  for (const f of map.values()) if (name.test(f.name)) { const a = Math.abs(area2(f.poly)); if (a > bestA) { bestA = a; best = f; } }
  return best;
}

class Site {
  private readonly pts: Vec2[];
  constructor(private readonly nav: NavData) {
    this.pts = [
      ...(nav.spawnPoints ?? []), ...(nav.lootSpawns ?? []), ...(nav.npcSpawns ?? []), ...(nav.hackNodes ?? []),
    ].map((p) => [p.x, p.z] as Vec2);
  }
  /** True when no gameplay point sits in `solid` (+1.2 m) and nothing in `solid`/`overhead` hits another building. */
  clear(solid: Aabb[], overhead: Aabb[], own: Set<string>): boolean {
    for (const b of solid) for (const [x, z] of this.pts) if (x > b.minX - 1.2 && x < b.maxX + 1.2 && z > b.minZ - 1.2 && z < b.maxZ + 1.2) return false;
    for (const b of [...solid, ...overhead]) {
      for (const c of this.nav.colliders) {
        if (own.has(c.id.split('#')[0])) continue;
        if (b.minX < c.maxX - 0.05 && b.maxX > c.minX + 0.05 && b.minZ < c.maxZ - 0.05 && b.maxZ > c.minZ + 0.05) return false;
      }
    }
    return true;
  }
}

// ───────────────────────────────────────────────────────────── GLB roof plant stripping

function stripGlbRooftops(root: THREE.Object3D, zones: Array<{ poly: Vec2[]; roof: number }>): () => void {
  root.updateMatrixWorld(true);
  const restores: Array<() => void> = [];
  const bbs = zones.map((z) => {
    const xs = z.poly.map((q) => q[0]); const zs = z.poly.map((q) => q[1]);
    return { ...z, x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
  });
  const v = new THREE.Vector3();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || Array.isArray(mesh.material)) return;
    const tag = `${mesh.name} ${(mesh.material as THREE.Material).name}`.toLowerCase();
    if (!/rooftop_plant|fan_grille|skylight_glass|parapet|facade_/.test(tag)) return;
    const geo = mesh.geometry; const pos = geo.getAttribute('position'); const index = geo.getIndex();
    if (!pos || !index) return;
    const wx = new Float32Array(pos.count); const wy = new Float32Array(pos.count); const wz = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld); wx[i] = v.x; wy[i] = v.y; wz[i] = v.z; }
    const src = index.array; const keep: number[] = []; let dropped = 0;
    for (let t = 0; t < src.length; t += 3) {
      const a = src[t]; const b = src[t + 1]; const c = src[t + 2];
      const cx = (wx[a] + wx[b] + wx[c]) / 3; const cz = (wz[a] + wz[b] + wz[c]) / 3;
      const minY = Math.min(wy[a], wy[b], wy[c]); const maxY = Math.max(wy[a], wy[b], wy[c]);
      let drop = false;
      for (const z of bbs) {
        if (cx < z.x0 || cx > z.x1 || cz < z.z0 || cz > z.z1) continue;
        if (minY < z.roof - 0.05 || maxY <= z.roof + 0.05 || maxY > z.roof + 14) continue;
        if (pointInPoly(cx, cz, z.poly) && distToEdges(cx, cz, z.poly) > 0.6) { drop = true; break; }
      }
      if (drop) dropped++; else keep.push(a, b, c);
    }
    if (!dropped) return;
    geo.setIndex(keep);
    restores.push(() => geo.setIndex(index));
  });
  return () => { for (const r of restores) r(); };
}

// ───────────────────────────────────────────────────────────── signs

function sign(kit: Kit, key: string, cx: number, cy: number, cz: number, n: Vec2, width: number): void {
  const row = SIGNS.findIndex((s) => s.key === key); if (row < 0) return;
  const H = SIGN_ROW * SIGNS.length; const vt = 1 - (row * SIGN_ROW) / H; const vb = 1 - ((row + 1) * SIGN_ROW) / H;
  const h = width / 16; const rx = n[1]; const rz = -n[0];
  const p = (s: number, t: number): V3 => [cx + rx * s * width / 2, cy + t * h / 2, cz + rz * s * width / 2];
  kit.b('signs').quad(p(-1, -1), p(1, -1), p(1, 1), p(-1, 1), [0, vb], [1, vb], [1, vt], [0, vt], [n[0], 0, n[1]]);
}

// ───────────────────────────────────────────────────────────── heroes

function buildTnf(kit: Kit, tnf: Footprint, kopf: Footprint | undefined): void {
  for (const fp of kopf ? [tnf, kopf] : [tnf]) {
    const bandBase = fp.roof - 2.85;
    kit.shell('tnf', fp.poly, -0.25, bandBase, CLAD, TILES.tnf);
    kit.shell('tnfMech', fp.poly, bandBase, fp.top + 0.02, CLAD, TILES.tnfMech, bandBase);
    kit.band('concrete', fp.poly, bandBase - 0.25, bandBase, CLAD + 0.14);
    kit.coping('aluminium', fp.poly, fp.top);
  }
  // signage high on the longest south-ish edge
  const P = tnf.poly; let bi = 0; let bs = -Infinity;
  for (let i = 0; i < P.length; i++) { const a = P[i]; const b = P[(i + 1) % P.length]; const n = edgeNormal(a, b); const l = Math.hypot(b[0] - a[0], b[1] - a[1]); const s = l * (0.5 + n[1]); if (s > bs) { bs = s; bi = i; } }
  { const a = P[bi]; const b = P[(bi + 1) % P.length]; const n = edgeNormal(a, b); const l = Math.hypot(b[0] - a[0], b[1] - a[1]); const w = Math.min(10, l * 0.6);
    sign(kit, 'tnf', (a[0] + b[0]) / 2 + n[0] * (CLAD + 0.06), tnf.roof - 4.6, (a[1] + b[1]) / 2 + n[1] * (CLAD + 0.06), n, w); }
}

/** The Somnium: orthogonal steel space-frame crown with decks, stairs, plants and uplights. */
function buildSomnium(kit: Kit, fp: Footprint): { beaconPos: THREE.Vector3[] } {
  const poly = fp.poly; const o = obbOf(poly);
  // pole of inaccessibility → centre of the thickest part of the tower roof
  let cx = o.cx; let cz = o.cz; let bestD = -1;
  for (let a = -o.hl; a <= o.hl; a += 1) for (let b = -o.hw; b <= o.hw; b += 1) {
    const x = o.cx + o.ux * a + o.vx * b; const z = o.cz + o.uz * a + o.vz * b;
    if (!pointInPoly(x, z, poly)) continue; const d = distToEdges(x, z, poly); if (d > bestD) { bestD = d; cx = x; cz = z; }
  }
  const C = 2; // cell size (m)
  let nx = 8; let nz = 6;
  const fits = (hx: number, hz: number): boolean => [[1, 1], [1, -1], [-1, 1], [-1, -1]].every(([s, t]) => {
    const x = cx + o.ux * s * hx + o.vx * t * hz; const z = cz + o.uz * s * hx + o.vz * t * hz;
    return pointInPoly(x, z, poly) && distToEdges(x, z, poly) > 0.9;
  });
  for (const [a, b] of [[8, 6], [7, 6], [6, 6], [6, 5], [6, 4], [5, 4], [4, 4]]) { if (fits(a, b)) { nx = a; nz = b; break; } }
  const hx = nx; const hz = nz; // half extents in metres (cells of 2 m → n*2/2)
  const yaw = yawOf(o.ux, o.uz); const y0 = fp.roof + 0.3; const LV = 6; const LH = 2; const topY = LV * LH;
  const base = new THREE.Matrix4().compose(new THREE.Vector3(cx, y0, cz), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1));
  const W = (lx: number, ly: number, lz: number): V3 => {
    const v = new THREE.Vector3(lx, ly, lz).applyMatrix4(base); return [v.x, v.y, v.z];
  };
  const member = (x0: number, y0_: number, z0: number, x1: number, y1: number, z1: number, t: number): void => {
    const m = new THREE.Matrix4().compose(new THREE.Vector3((x0 + x1) / 2, (y0_ + y1) / 2, (z0 + z1) / 2), new THREE.Quaternion(),
      new THREE.Vector3(Math.abs(x1 - x0) || t, Math.abs(y1 - y0_) || t, Math.abs(z1 - z0) || t));
    kit.put('member', base.clone().multiply(m));
  };
  const X = (i: number): number => -hx + i * C; const Z = (k: number): number => -hz + k * C;
  const prim = (i: number, n: number): boolean => i === 0 || i === n || i % 2 === 0;
  // columns
  for (let i = 0; i <= nx; i++) for (let k = 0; k <= nz; k++) {
    const edge = i === 0 || i === nx || k === 0 || k === nz;
    if (!edge && (i % 2 || k % 2)) continue;
    member(X(i), -0.3, Z(k), X(i), topY, Z(k), prim(i, nx) && prim(k, nz) ? 0.24 : 0.14);
  }
  // beams along x and z at every level
  for (let l = 0; l <= LV; l++) {
    const y = l * LH; const major = l % 2 === 0;
    for (let k = 0; k <= nz; k++) { if (!major && k !== 0 && k !== nz) continue; member(-hx, y, Z(k), hx, y, Z(k), k % 2 === 0 ? 0.22 : 0.13); }
    for (let i = 0; i <= nx; i++) { if (!major && i !== 0 && i !== nx) continue; member(X(i), y, -hz, X(i), y, hz, i % 2 === 0 ? 0.22 : 0.13); }
  }
  // decks: A at 4 m (+x half), B at 8 m (full, with stair opening)
  const deck = (lx0: number, lx1: number, lz0: number, lz1: number, y: number): void => {
    const c = W((lx0 + lx1) / 2, y + 0.06, (lz0 + lz1) / 2);
    kit.box('deck', c[0], c[1], c[2], lx1 - lx0, 0.12, lz1 - lz0, yaw, 2, 2);
    kit.box('somnium', c[0], c[1] - 0.16, c[2], lx1 - lx0, 0.2, lz1 - lz0, yaw, 2, 2);
  };
  const sz0 = -hz + 0.4; const sz1 = sz0 + 1.2;
  deck(0, hx, -hz, hz, 4);
  deck(-hx, hx, sz1, hz, 8); deck(-hx, 0, -hz, sz1, 8); deck(Math.min(hx, 6), hx, -hz, sz1, 8);
  // stairs (timber treads on steel stringers)
  const flight = (xa: number, xb: number, ya: number, yb: number): void => {
    const n = 12;
    for (let s = 0; s < n; s++) {
      const t = (s + 0.5) / n; const c = W(xa + (xb - xa) * t, ya + (yb - ya) * (s + 1) / n - 0.04, (sz0 + sz1) / 2);
      kit.box('deck', c[0], c[1], c[2], Math.abs(xb - xa) / n + 0.04, 0.07, 1.1, yaw, 2, 2);
    }
    for (const zz of [sz0, sz1]) {
      const a = W(xa, ya, zz); const b = W(xb, yb, zz);
      const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      const m = new THREE.Matrix4().lookAt(new THREE.Vector3(...a), new THREE.Vector3(...b), new THREE.Vector3(0, 1, 0));
      m.setPosition((a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 0.1, (a[2] + b[2]) / 2);
      kit.put('member', m.multiply(new THREE.Matrix4().makeScale(0.06, 0.22, len)));
    }
  };
  flight(-6, 0, 0, 4);
  flight(Math.min(hx, 6), 0, 4, 8);
  // railings around deck B and the open edges of deck A
  const rail = (ax: number, az: number, bx: number, bz: number, y: number): void => {
    const len = Math.hypot(bx - ax, bz - az); const n = Math.max(1, Math.round(len / 1.0));
    for (let s = 0; s <= n; s++) { const x = ax + (bx - ax) * s / n; const z = az + (bz - az) * s / n; member(x, y, z, x, y + 1.1, z, 0.05); }
    for (const h of [0.55, 1.1]) member(ax, y + h, az, bx, y + h, bz, 0.055);
  };
  const ri = 0.25;
  rail(-hx + ri, -hz + ri, hx - ri, -hz + ri, 8); rail(-hx + ri, hz - ri, hx - ri, hz - ri, 8);
  rail(-hx + ri, -hz + ri, -hx + ri, hz - ri, 8); rail(hx - ri, -hz + ri, hx - ri, hz - ri, 8);
  rail(0.2, sz1 + 0.1, hx - ri, sz1 + 0.1, 4);
  rail(hx - ri, -hz + ri, hx - ri, hz - ri, 4);
  // climbing plants on trellis bays + planters
  const rnd = mulberry32(77);
  const leafQuad = (lx0: number, lx1: number, lz0: number, lz1: number, ya: number, yb: number): void => {
    const a = W(lx0, ya, lz0); const b = W(lx1, ya, lz1); const c = W(lx1, yb, lz1); const d = W(lx0, yb, lz0);
    const w = Math.hypot(lx1 - lx0, lz1 - lz0) / 2; const h = (yb - ya) / 2;
    kit.b('leaves').quad(a, b, c, d, [0, 0], [w, 0], [w, h], [0, h]);
  };
  const sides: Array<[number, number, number, number, number]> = [
    [-hx, hx, -hz - 0.12, -hz - 0.12, nx], [-hx, hx, hz + 0.12, hz + 0.12, nx], [-hx - 0.12, -hx - 0.12, -hz, hz, nz], [hx + 0.12, hx + 0.12, -hz, hz, nz],
  ];
  for (const [x0, x1, z0, z1, n] of sides) {
    for (let s = 0; s < n; s++) {
      if (rnd() < 0.35) continue;
      const t0 = s / n; const t1 = (s + 1) / n; const top = rnd() < 0.3 ? 4 + rnd() * 4 : 1.6 + rnd() * 2.2;
      const ax = x0 + (x1 - x0) * t0; const bx = x0 + (x1 - x0) * t1; const az = z0 + (z1 - z0) * t0; const bz = z0 + (z1 - z0) * t1;
      leafQuad(ax, bx, az, bz, -0.2, top);
      const c = W((ax + bx) / 2, 0.15, (az + bz) / 2);
      kit.box('darkSteel', c[0], c[1], c[2], Math.max(0.5, Math.abs(bx - ax)) * 0.9, 0.5, Math.max(0.5, Math.abs(bz - az)) * 0.9, yaw);
    }
  }
  // hanging greenery off deck B
  for (let s = 0; s < 6; s++) { const x = -hx + 1 + s * (2 * hx - 2) / 5; leafQuad(x - 0.7, x + 0.7, hz + 0.05, hz + 0.05, 6.4, 8); }
  // warm architectural uplights at the perimeter columns
  for (let i = 0; i <= nx; i += 2) for (const k of [0, nz]) addUplight(X(i), Z(k), k === 0 ? [0, -1] : [0, 1]);
  for (let k = 2; k < nz; k += 2) for (const i of [0, nx]) addUplight(X(i), Z(k), i === 0 ? [-1, 0] : [1, 0]);
  function addUplight(lx: number, lz: number, dir: Vec2): void {
    const c = W(lx + dir[0] * 0.25, 0.05, lz + dir[1] * 0.25);
    kit.put('uplight', new THREE.Matrix4().compose(new THREE.Vector3(...c), new THREE.Quaternion(), new THREE.Vector3(0.3, 0.12, 0.3)));
    const px = -dir[1]; const pz = dir[0]; const off = 0.32;
    const a = W(lx + dir[0] * off - px * 0.55, -0.1, lz + dir[1] * off - pz * 0.55); const b = W(lx + dir[0] * off + px * 0.55, -0.1, lz + dir[1] * off + pz * 0.55);
    const ct = W(lx + dir[0] * off + px * 0.55, 7.5, lz + dir[1] * off + pz * 0.55); const d = W(lx + dir[0] * off - px * 0.55, 7.5, lz + dir[1] * off - pz * 0.55);
    kit.b('glow').quad(a, b, ct, d, [0, 0], [1, 0], [1, 1], [0, 1]);
  }
  // soffit light lines under deck B
  for (const [ax, az, bx, bz] of [[-hx, -hz + 0.3, hx, -hz + 0.3], [-hx, hz - 0.3, hx, hz - 0.3]] as Array<[number, number, number, number]>) {
    const c = W((ax + bx) / 2, 7.66, (az + bz) / 2); kit.box('uplightStrip', c[0], c[1], c[2], Math.abs(bx - ax) - 0.6, 0.05, 0.08, yaw);
  }
  return { beaconPos: [new THREE.Vector3(...W(hx, topY + 0.35, hz)), new THREE.Vector3(...W(-hx, topY + 0.35, -hz))] };
}

function buildAuhof(kit: Kit, fp: Footprint): { roofTop: number } {
  const P = fp.poly; const h = fp.roof; // 3 × 3.6 m
  kit.shell('auhofPlinth', P, -0.25, 3.6, CLAD, TILES.auhofPlinth);
  kit.shell('auhofUpper', P, 3.6, h - 0.3, CLAD, TILES.auhofUpper, 3.6);
  kit.band('trim', P, 3.52, 3.82, CLAD + 0.14);
  kit.band('trim', P, h - 0.55, h - 0.3, CLAD + 0.1);
  kit.band('trim', P, h - 0.3, h + 0.25, CLAD + 0.27);
  // quoins on convex corners
  const N = P.length;
  for (let i = 0; i < N; i++) {
    const a = P[(i - 1 + N) % N]; const v = P[i]; const b = P[(i + 1) % N];
    const d0: Vec2 = [v[0] - a[0], v[1] - a[1]]; const d1: Vec2 = [b[0] - v[0], b[1] - v[1]];
    if (d0[0] * d1[1] - d0[1] * d1[0] <= 0) continue;
    const l0 = Math.hypot(...d0); const l1 = Math.hypot(...d1); if (l0 < 3 || l1 < 3) continue;
    const pv = offsetPoly([a, v, b], 0.25)[1];
    const e1: Vec2 = [d1[0] / l1, d1[1] / l1]; const e0: Vec2 = [-d0[0] / l0, -d0[1] / l0];
    for (let k = 0, y = 3.9; y + 0.5 < h - 0.6; k++, y += 0.56) {
      for (const [e, long] of [[e1, k % 2 === 0], [e0, k % 2 === 1]] as Array<[Vec2, boolean]>) {
        const L = long ? 0.95 : 0.6;
        kit.box('trim', pv[0] + e[0] * L / 2, y + 0.25, pv[1] + e[1] * L / 2, L, 0.5, 0.16, yawOf(e[0], e[1]));
      }
    }
  }
  // mansard: steep lower slope + shallow upper slope + zinc flat, via mitred insets
  let inset = 1; let M: Vec2[] = []; let T: Vec2[] = [];
  for (; inset > 0.3; inset -= 0.15) {
    M = offsetPoly(P, -1.3 * inset); T = offsetPoly(P, -2.7 * inset);
    if (area2(T) > 0 && T.every((q) => pointInPoly(q[0], q[1], P))) break;
  }
  const ye = h + 0.25; const ym = h + 3.3; const yt = h + 3.95;
  const E = offsetPoly(P, CLAD + 0.27);
  const slope = (A: Vec2[], B: Vec2[], ya: number, yb: number): void => {
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N; const n = edgeNormal(P[i], P[j]);
      const L = Math.hypot(A[j][0] - A[i][0], A[j][1] - A[i][1]) / 2; const s = Math.hypot(Math.hypot(A[i][0] - B[i][0], A[i][1] - B[i][1]), yb - ya) / 2;
      kit.b('terracotta').quad([A[i][0], ya, A[i][1]], [A[j][0], ya, A[j][1]], [B[j][0], yb, B[j][1]], [B[i][0], yb, B[i][1]], [0, 0], [L, 0], [L, s], [0, s], [n[0], 0.6, n[1]]);
    }
  };
  slope(E, M, ye, ym); slope(M, T, ym, yt);
  kit.cap('zinc', T, yt, 2);
  kit.ring('trim', P, CLAD + 0.27, CLAD, ye, false);
  // round-topped dormers on every window axis
  const kLow = (ym - ye) / (CLAD + 0.27 + 1.3 * inset);
  for (let i = 0; i < N; i++) {
    const a = P[i]; const b = P[(i + 1) % N]; const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 5) continue;
    const n = edgeNormal(a, b); const e: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    const bays = Math.max(1, Math.round(len / 3.8)); const bw = len / bays;
    const yawD = Math.atan2(n[0], n[1]);
    for (let k = 0; k < bays; k++) {
      const t = (k + 0.5) * bw; if (t < 2.2 || len - t < 2.2) continue;
      const fo = -0.25; const baseY = ye + (CLAD + 0.27 - fo) * kLow - 0.45;
      const pos = new THREE.Vector3(a[0] + e[0] * t + n[0] * fo, baseY, a[1] + e[1] * t + n[1] * fo);
      const m = new THREE.Matrix4().compose(pos, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yawD), new THREE.Vector3(1, 1, 1));
      kit.put('dormerBody', m); kit.put('dormerCap', m); kit.put('dormerWin', m);
    }
  }
  // chimneys
  const o = obbOf(T);
  samplePoly(T, o, Math.max(6, o.hl * 0.55), Math.max(3, o.hw), 0.9).slice(0, 5).forEach(([x, z]) => {
    kit.box('trim', x, yt + 0.6, z, 0.7, 1.5, 0.95, yawOf(o.ux, o.uz));
    kit.box('zinc', x, yt + 1.4, z, 0.9, 0.1, 1.15, yawOf(o.ux, o.uz));
  });
  // stone entrance portal centred on the longest edge
  let bi = 0; let bl = 0;
  for (let i = 0; i < N; i++) { const l = Math.hypot(P[(i + 1) % N][0] - P[i][0], P[(i + 1) % N][1] - P[i][1]); if (l > bl) { bl = l; bi = i; } }
  { const a = P[bi]; const b = P[(bi + 1) % N]; const n = edgeNormal(a, b); const e: Vec2 = [(b[0] - a[0]) / bl, (b[1] - a[1]) / bl];
    const mx = (a[0] + b[0]) / 2 + n[0] * (CLAD + 0.12); const mz = (a[1] + b[1]) / 2 + n[1] * (CLAD + 0.12); const yw = yawOf(e[0], e[1]);
    for (const s of [-1, 1]) kit.box('trim', mx + e[0] * s * 1.15, 1.7, mz + e[1] * s * 1.15, 0.45, 3.4, 0.3, yw);
    kit.box('trim', mx, 3.55, mz, 2.9, 0.4, 0.36, yw);
    kit.box('darkSteel', mx - n[0] * 0.1, 1.45, mz - n[1] * 0.1, 1.85, 2.9, 0.08, yw);
  }
  return { roofTop: yt };
}

function buildLibrary(kit: Kit, fp: Footprint, site: Site, extra: Aabb[]): void {
  const P = fp.poly; const h = fp.roof;
  kit.shell('library', P, -0.25, fp.top + 0.02, CLAD, TILES.library);
  kit.band('concrete', P, h - 0.6, h - 0.3, CLAD + 0.12);
  kit.coping('concrete', P, fp.top);
  const inner = offsetPoly(P, -0.5);
  if (area2(inner) > 0) kit.cap('paver', inner, h + 0.04, 2.4);
  // Learning Center — two stacked, slightly rotated glass reading volumes on 14 spun-concrete columns
  const o = obbOf(P); const baseYaw = yawOf(o.ux, o.uz);
  const vols = [
    { L: Math.min(2 * o.hl - 9, 46), W: Math.min(2 * o.hw - 9, 30), y0: h + 3.0, y1: h + 7.4, yaw: baseYaw + 0.028, du: -0.8, dv: 0.4 },
    { L: Math.min(2 * o.hl - 9, 46) * 0.84, W: Math.min(2 * o.hw - 9, 30) * 0.84, y0: h + 7.85, y1: h + 12.25, yaw: baseYaw - 0.05, du: 2.2, dv: -1.1 },
  ];
  vols.forEach((V, vi) => {
    const cx = o.cx + o.ux * V.du + o.vx * V.dv; const cz = o.cz + o.uz * V.du + o.vz * V.dv;
    const c = Math.cos(V.yaw); const s = Math.sin(V.yaw); const ux = c; const uz = -s; const vx = s; const vz = c;
    const rect = normalizePoly([[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [cx + ux * a * V.L / 2 + vx * b * V.W / 2, cz + uz * a * V.L / 2 + vz * b * V.W / 2] as Vec2));
    kit.box('concrete', cx, V.y0 - 0.26, cz, V.L + 1.0, 0.52, V.W + 1.0, V.yaw, 4, 4);
    kit.box('concrete', cx, V.y1 + 0.22, cz, V.L + 0.7, 0.44, V.W + 0.7, V.yaw, 4, 4);
    kit.shell('curtain', rect, V.y0, V.y1, 0, TILES.curtain, V.y0);
    kit.shell('screen', rect, V.y0 + 0.1, V.y1 - 0.05, 0.75, TILES.screen, V.y0, (n) => n[1] > -0.35);
    kit.shell('aluminium', rect, V.y1 - 0.08, V.y1, 0.78, { tw: 2, th: 2, bay: 2 }, 0, (n) => n[1] > -0.35);
    if (vi === 0) {
      // 14 Schleuderbetonstützen: 7 per long side, standing on the library roof
      for (const side of [-1, 1]) for (let k = 0; k < 7; k++) {
        const a = -V.L / 2 + 3 + k * (V.L - 6) / 6; const b = side * (V.W / 2 - 2.6);
        const x = cx + ux * a + vx * b; const z = cz + uz * a + vz * b; const ht = V.y0 - 0.52 - h;
        kit.put('column', new THREE.Matrix4().compose(new THREE.Vector3(x, h + ht / 2, z), new THREE.Quaternion(), new THREE.Vector3(0.62, ht, 0.62)));
      }
      // sign on the slab fascia facing south
      const n: Vec2 = vz > 0 ? [vx, vz] : [-vx, -vz];
      sign(kit, 'lc', cx + n[0] * (V.W / 2 + 0.52), V.y0 - 0.26, cz + n[1] * (V.W / 2 + 0.52), n, Math.min(16, V.L * 0.45));
    }
  });
  // "Spanish Steps" seating stair rising to the roof terrace on the plaza (south) side
  let bi = -1; let bs = -Infinity;
  for (let i = 0; i < P.length; i++) { const a = P[i]; const b = P[(i + 1) % P.length]; const n = edgeNormal(a, b); const l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l > 20 && n[1] > bs) { bs = n[1]; bi = i; } }
  if (bi < 0) return;
  const a = P[bi]; const b = P[(bi + 1) % P.length]; const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = edgeNormal(a, b); const e: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  const steps = Math.max(8, Math.round(h / 0.5)); const rise = h / steps; const tread = 0.8; const width = Math.min(14, len - 4);
  const yaw = yawOf(e[0], e[1]);
  for (const t of [0.3, 0.42, 0.18, 0.55, 0.68, 0.8]) {
    const mid = t * len; if (mid - width / 2 < 1 || mid + width / 2 > len - 1) continue;
    const solid: Aabb[] = [];
    for (let g = 0; g < steps; g += 5) {
      const d0 = CLAD + g * tread; const d1 = CLAD + Math.min(steps, g + 5) * tread; const dm = (d0 + d1) / 2;
      const ccx = a[0] + e[0] * mid + n[0] * dm; const ccz = a[1] + e[1] * mid + n[1] * dm;
      solid.push(...rectBoxes(ccx, ccz, e[0], e[1], width / 2, (d1 - d0) / 2, h - g * rise, 3.5));
    }
    if (!site.clear(solid, [], new Set([fp.id]))) continue;
    extra.push(...solid);
    for (let j = 0; j < steps; j++) {
      const top = h - j * rise; const d = CLAD + (j + 0.5) * tread;
      const x = a[0] + e[0] * mid + n[0] * d; const z = a[1] + e[1] * mid + n[1] * d;
      kit.box('concrete', x, top / 2, z, width, top, tread, yaw, 4, 4);
      if (j % 2 === 1 && j < steps - 1) kit.box('deck', x + n[0] * 0.1, top + 0.03, z + n[1] * 0.1, width * 0.62, 0.06, tread * 0.55, yaw, 2, 2);
    }
    for (const s of [-1, 1]) { // slim steel handrails on the cheeks
      const x0 = a[0] + e[0] * (mid + s * (width / 2 - 0.3)); const z0 = a[1] + e[1] * (mid + s * (width / 2 - 0.3));
      const p0 = new THREE.Vector3(x0 + n[0] * (CLAD + steps * tread - 0.4), 1.0 + rise, z0 + n[1] * (CLAD + steps * tread - 0.4));
      const p1 = new THREE.Vector3(x0 + n[0] * (CLAD + 0.4), h + 1.0, z0 + n[1] * (CLAD + 0.4));
      const m = new THREE.Matrix4().lookAt(p0, p1, new THREE.Vector3(0, 1, 0)); m.setPosition(p0.clone().add(p1).multiplyScalar(0.5));
      kit.put('post', m.multiply(new THREE.Matrix4().makeScale(0.06, 0.06, p0.distanceTo(p1))));
    }
    break;
  }
}

function buildScience(kit: Kit, fp: Footprint, num: number, site: Site, extra: Aabb[]): void {
  const P = fp.poly; const h = fp.roof; const N = P.length;
  kit.shell('science', P, -0.25, fp.top + 0.02, CLAD, TILES.science);
  for (let y = 3.4; y < h - 0.5; y += 3.4) kit.band('aluminium', P, y - 0.1, y + 0.12, CLAD + 0.12);
  kit.coping('aluminium', P, fp.top, CLAD + 0.12);
  // vertical glass atrium slices on the two longest facades
  const order = P.map((_, i) => i).sort((i, j) => {
    const li = Math.hypot(P[(i + 1) % N][0] - P[i][0], P[(i + 1) % N][1] - P[i][1]);
    const lj = Math.hypot(P[(j + 1) % N][0] - P[j][0], P[(j + 1) % N][1] - P[j][1]); return lj - li;
  });
  const slices: Array<{ i: number; t0: number; t1: number }> = [];
  for (const i of order.slice(0, 2)) {
    const a = P[i]; const b = P[(i + 1) % N]; const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 18) continue;
    const n = edgeNormal(a, b); const e: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]; const t = len * (num % 2 ? 0.38 : 0.62);
    const w = 4.4; const d = CLAD + 0.22;
    kit.box('spGlass', a[0] + e[0] * t + n[0] * d, (fp.top + 0.6) / 2 - 0.1, a[1] + e[1] * t + n[1] * d, w, fp.top + 0.8, 0.44, yawOf(e[0], e[1]), 1.6, 3.4);
    kit.box('aluminium', a[0] + e[0] * t + n[0] * d, fp.top + 0.75, a[1] + e[1] * t + n[1] * d, w + 0.3, 0.12, 0.6, yawOf(e[0], e[1]));
    slices.push({ i, t0: t - w / 2 - 0.4, t1: t + w / 2 + 0.4 });
  }
  // rhythmic vertical solar louvre fins (not on north faces)
  for (let i = 0; i < N; i++) {
    const a = P[i]; const b = P[(i + 1) % N]; const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 6) continue;
    const n = edgeNormal(a, b); if (n[1] < -0.62) continue;
    const e: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]; const yaw = yawOf(e[0], e[1]);
    const count = Math.floor((len - 2.4) / 1.6);
    const s0 = (len - count * 1.6) / 2;
    for (let k = 0; k <= count; k++) {
      const t = s0 + k * 1.6; if (slices.some((s) => s.i === i && t > s.t0 && t < s.t1)) continue;
      const hgt = fp.top - 3.6; const d = CLAD + 0.12 + 0.32;
      kit.put('fin', new THREE.Matrix4().compose(new THREE.Vector3(a[0] + e[0] * t + n[0] * d, 3.6 + hgt / 2, a[1] + e[1] * t + n[1] * d),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(0.07, hgt, 0.6)));
    }
  }
  // cantilevered entrance canopy on slender columns
  let best = -1; let bestScore = -Infinity;
  for (let i = 0; i < N; i++) { const a = P[i]; const b = P[(i + 1) % N]; const l = Math.hypot(b[0] - a[0], b[1] - a[1]); const n = edgeNormal(a, b); if (l < 16 || n[1] < -0.5) continue; const sc = l + n[1] * 10; if (sc > bestScore) { bestScore = sc; best = i; } }
  if (best >= 0) {
    const a = P[best]; const b = P[(best + 1) % N]; const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = edgeNormal(a, b); const e: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]; const yaw = yawOf(e[0], e[1]);
    const W = 11; const D = 4.8;
    for (const t of [0.5, 0.35, 0.65, 0.22, 0.78]) {
      const mid = len * t; if (mid < W / 2 + 1 || len - mid < W / 2 + 1) continue;
      if (slices.some((s) => s.i === best && mid + W / 2 > s.t0 && mid - W / 2 < s.t1)) continue;
      const cx = a[0] + e[0] * mid + n[0] * (CLAD + D / 2); const cz = a[1] + e[1] * mid + n[1] * (CLAD + D / 2);
      const cols: Vec2[] = [-1, 1].map((s) => [a[0] + e[0] * (mid + s * (W / 2 - 0.8)) + n[0] * (CLAD + D - 0.6), a[1] + e[1] * (mid + s * (W / 2 - 0.8)) + n[1] * (CLAD + D - 0.6)] as Vec2);
      const solid: Aabb[] = cols.map(([x, z]) => ({ minX: x - 0.22, maxX: x + 0.22, minZ: z - 0.22, maxZ: z + 0.22, maxY: 3.7 }));
      const over = rectBoxes(cx, cz, e[0], e[1], W / 2, D / 2, 4, 3);
      if (!site.clear(solid, over, new Set([fp.id]))) continue;
      extra.push(...solid);
      kit.box('concrete', cx, 3.86, cz, W, 0.36, D, yaw, 4, 4);
      kit.box('aluminium', cx + n[0] * (D / 2 + 0.03), 3.86, cz + n[1] * (D / 2 + 0.03), W + 0.04, 0.42, 0.06, yaw);
      for (const [x, z] of cols) kit.put('column', new THREE.Matrix4().compose(new THREE.Vector3(x, 1.84, z), new THREE.Quaternion(), new THREE.Vector3(0.3, 3.68, 0.3)));
      sign(kit, `sp${num}`, cx + n[0] * (D / 2 + 0.07), 3.86, cz + n[1] * (D / 2 + 0.07), n, 6.4);
      break;
    }
  }
  // roof: sedum planter strips + glass ridge skylights aligned to the local wing
  const o = obbOf(P);
  samplePoly(P, o, 7, 5, 3.2).forEach(([x, z], k) => {
    const d = nearestEdgeDir(x, z, P); const yaw = yawOf(d[0], d[1]);
    if (k % 3 === 1) kit.put('skylight', new THREE.Matrix4().compose(new THREE.Vector3(x, h + 0.05, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(4.6, 1, 1.5)));
    else kit.box('aluminium', x, h + 0.2, z, 5.2, 0.4, 1.7, yaw, 4, 4, 'sedum');
  });
}

function buildKepler(kit: Kit, fp: Footprint, site: Site, extra: Aabb[]): void {
  const P = fp.poly; const h = fp.roof; const N = P.length;
  kit.shell('kepler', P, -0.25, fp.top + 0.02, CLAD, TILES.kepler);
  kit.band('concrete', P, fp.top - 0.42, fp.top + 0.02, CLAD + 0.22);
  kit.coping('aluminium', P, fp.top + 0.02, CLAD + 0.25);
  // PV arrays tilted south
  const o = obbOf(P); let ux = o.ux; let uz = o.uz; if (ux < 0) { ux = -ux; uz = -uz; }
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yawOf(ux, uz)).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(24)));
  for (const [x, z] of samplePoly(P, o, 1.12, 2.9, 1.9)) kit.put('pv', new THREE.Matrix4().compose(new THREE.Vector3(x, h + 0.62, z), q, new THREE.Vector3(1, 1, 1)));
  // glazed main-entrance portico facing the plaza (south)
  let bi = -1; let bs = -Infinity;
  for (let i = 0; i < N; i++) { const a = P[i]; const b = P[(i + 1) % N]; const n = edgeNormal(a, b); const l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l > 40 && n[1] > bs) { bs = n[1]; bi = i; } }
  if (bi < 0) return;
  const a = P[bi]; const b = P[(bi + 1) % N]; const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = edgeNormal(a, b); const e: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]; const yaw = yawOf(e[0], e[1]);
  const W = 22; const D = 4.2; const CW = 27; const CD = 7; const H = 5.2;
  for (const t of [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82]) {
    const mid = len * t; if (mid < CW / 2 + 2 || len - mid < CW / 2 + 2) continue;
    const gcx = a[0] + e[0] * mid + n[0] * (CLAD + D / 2); const gcz = a[1] + e[1] * mid + n[1] * (CLAD + D / 2);
    const cols: Vec2[] = [-1, -0.5, 0.5, 1].map((s) => [a[0] + e[0] * (mid + s * (CW / 2 - 0.6)) + n[0] * (CLAD + CD - 0.6), a[1] + e[1] * (mid + s * (CW / 2 - 0.6)) + n[1] * (CLAD + CD - 0.6)] as Vec2);
    const solid: Aabb[] = [...rectBoxes(gcx, gcz, e[0], e[1], W / 2, D / 2, H, 2), ...cols.map(([x, z]) => ({ minX: x - 0.25, maxX: x + 0.25, minZ: z - 0.25, maxZ: z + 0.25, maxY: H }))];
    const ccx = a[0] + e[0] * mid + n[0] * (CLAD + CD / 2); const ccz = a[1] + e[1] * mid + n[1] * (CLAD + CD / 2);
    if (!site.clear(solid, rectBoxes(ccx, ccz, e[0], e[1], CW / 2, CD / 2, H, 3), new Set([fp.id]))) continue;
    extra.push(...solid);
    const rect = normalizePoly([[-W / 2, 0], [W / 2, 0], [W / 2, D], [-W / 2, D]].map(([s, d]) => [a[0] + e[0] * (mid + s) + n[0] * (CLAD + d), a[1] + e[1] * (mid + s) + n[1] * (CLAD + d)] as Vec2));
    kit.shell('curtain', rect, 0, H, 0, TILES.curtain, 0, (nn) => nn[0] * n[0] + nn[1] * n[1] > -0.9);
    kit.box('concrete', ccx, H + 0.25, ccz, CW, 0.5, CD, yaw, 4, 4);
    kit.box('aluminium', ccx + n[0] * (CD / 2 + 0.03), H + 0.25, ccz + n[1] * (CD / 2 + 0.03), CW + 0.06, 0.56, 0.06, yaw);
    for (const [x, z] of cols) kit.put('steelCol', new THREE.Matrix4().compose(new THREE.Vector3(x, H / 2, z), new THREE.Quaternion(), new THREE.Vector3(0.32, H, 0.32)));
    sign(kit, 'kepler', ccx + n[0] * (CD / 2 + 0.07), H + 0.25, ccz + n[1] * (CD / 2 + 0.07), n, 8.6);
    break;
  }
}

function buildOic(kit: Kit, fp: Footprint, extra: Aabb[]): void {
  const P = fp.poly; const roofY = 14.4; const topY = roofY + 0.55; const N = P.length;
  kit.shell('oicBase', P, -0.25, 4.8, CLAD, TILES.oicBase);
  kit.shell('oicTimber', P, 4.8, topY + 0.02, CLAD, TILES.oicTimber, 4.8);
  for (const y of [4.8, 8.0, 11.2]) kit.band('darkSteel', P, y - 0.14, y + 0.14, CLAD + 0.14);
  kit.coping('darkSteel', P, topY, CLAD + 0.16, -0.5, 0.22);
  const inner = offsetPoly(P, -0.3); if (area2(inner) > 0) kit.cap('gravel', inner, roofY, 4);
  kit.shell('darkSteel', P, roofY, topY + 0.02, -0.3, { tw: 2, th: 2, bay: 2 }, roofY, undefined, true);
  // exposed dark-steel frame posts
  for (let i = 0; i < N; i++) {
    const a = P[i]; const b = P[(i + 1) % N]; const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 1) continue;
    const n = edgeNormal(a, b); const e: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]; const k = Math.max(1, Math.round(len / 6));
    for (let s = 0; s <= k; s++) {
      if (s === k && len > 1) continue;
      const t = (len * s) / k; const d = CLAD + 0.16;
      kit.put('post', new THREE.Matrix4().compose(new THREE.Vector3(a[0] + e[0] * t + n[0] * d, 4.8 + (topY - 4.8) / 2, a[1] + e[1] * t + n[1] * d),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yawOf(e[0], e[1])), new THREE.Vector3(0.32, topY - 4.8, 0.32)));
    }
  }
  // sawtooth / clerestory roof: vertical glazing faces north, PV on the south slopes
  const o = obbOf(P); let ux = o.ux; let uz = o.uz; if (uz > 0) { ux = -ux; uz = -uz; } // +u points north-ish
  const vx = -uz; const vz = ux; const half = o.hw - 2.2; const run = 3.6; const rise = 2.0;
  for (let a0 = -o.hl + 2.4; a0 + run <= o.hl - 1.6; a0 += 4.4) {
    const pt = (a: number, b: number, y: number): V3 => [o.cx + ux * a + vx * b, y, o.cz + uz * a + vz * b];
    const g0 = pt(a0 + run, -half, roofY); const g1 = pt(a0 + run, half, roofY); const g2 = pt(a0 + run, half, roofY + rise); const g3 = pt(a0 + run, -half, roofY + rise);
    kit.b('skylight').quad(g0, g1, g2, g3, [0, 0], [1, 0], [1, 1], [0, 1], [ux, 0, uz]);
    const s0 = pt(a0, -half, roofY); const s1 = pt(a0, half, roofY);
    const slopeLen = Math.hypot(run, rise);
    kit.b('pv').quad(s0, s1, g2, g3, [0, 0], [2 * half, 0], [2 * half, slopeLen / 1.7], [0, slopeLen / 1.7], [-ux * 0.5, 1, -uz * 0.5]);
    for (const b of [-half, half]) {
      const p0 = pt(a0, b, roofY); const p1 = pt(a0 + run, b, roofY); const p2 = pt(a0 + run, b, roofY + rise);
      kit.b('darkSteel').tri(p0, p1, p2, [0, 0], [1, 0], [1, 1]); kit.b('darkSteel').tri(p0, p2, p1, [0, 0], [1, 1], [1, 0]);
    }
  }
  // signage over the workshop glazing on the longest edge
  let bi = 0; let bl = 0;
  for (let i = 0; i < N; i++) { const l = Math.hypot(P[(i + 1) % N][0] - P[i][0], P[(i + 1) % N][1] - P[i][1]); if (l > bl) { bl = l; bi = i; } }
  { const a = P[bi]; const b = P[(bi + 1) % N]; const n = edgeNormal(a, b);
    sign(kit, 'oic', (a[0] + b[0]) / 2 + n[0] * (CLAD + 0.08), 4.48, (a[1] + b[1]) / 2 + n[1] * (CLAD + 0.08), n, Math.min(14, bl * 0.6)); }
  // raised volume must stay solid for bullets and players
  for (const s of fp.slices) extra.push({ minX: s.minX, maxX: s.maxX, minZ: s.minZ, maxZ: s.maxZ, maxY: topY });
}

function buildMensa(kit: Kit, main: Footprint | undefined, annex: Footprint | undefined, pond: Vec2, site: Site): void {
  if (main) {
    const P = main.poly;
    kit.shell('mensa', P, -0.25, main.top + 0.02, CLAD, TILES.mensa);
    kit.band('concrete', P, main.top - 0.5, main.top - 0.2, CLAD + 0.1);
    kit.coping('concrete', P, main.top);
    const o = obbOf(P);
    samplePoly(P, o, 9, 9, 4).slice(0, 10).forEach(([x, z]) => {
      const d = nearestEdgeDir(x, z, P); const yaw = yawOf(d[0], d[1]);
      kit.box('darkSteel', x, main.roof + 0.25, z, 3.4, 0.5, 3.4, yaw);
      kit.put('skylight', new THREE.Matrix4().compose(new THREE.Vector3(x, main.roof + 0.5, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(3.0, 1.1, 2.8)));
    });
    // sign on the edge facing the pond
    let bi = 0; let bs = -Infinity; const cxm = o.cx; const czm = o.cz; const dl = Math.hypot(pond[0] - cxm, pond[1] - czm) || 1;
    for (let i = 0; i < P.length; i++) { const a = P[i]; const b = P[(i + 1) % P.length]; const n = edgeNormal(a, b); const l = Math.hypot(b[0] - a[0], b[1] - a[1]); const s = (n[0] * (pond[0] - cxm) + n[1] * (pond[1] - czm)) / dl * 20 + Math.min(l, 30); if (l > 10 && s > bs) { bs = s; bi = i; } }
    const a = P[bi]; const b = P[(bi + 1) % P.length]; const n = edgeNormal(a, b); const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    sign(kit, 'mensa', (a[0] + b[0]) / 2 + n[0] * (CLAD + 0.08), main.top - 1.4, (a[1] + b[1]) / 2 + n[1] * (CLAD + 0.08), n, Math.min(12, l * 0.7));
  }
  if (annex) {
    const P = annex.poly; const N = P.length; const h = annex.roof;
    kit.shell('mensaGlass', P, -0.25, h, CLAD, TILES.mensaGlass);
    kit.shell('mensa', P, h, annex.top + 0.25, CLAD + 0.12, TILES.mensa, h);
    kit.ring('mensa', P, CLAD + 0.12, -0.4, annex.top + 0.25, true);
    // sweeping cantilevered terrace roof + timber deck on the pond side
    const o = obbOf(P); const dl = Math.hypot(pond[0] - o.cx, pond[1] - o.cz) || 1; const dir: Vec2 = [(pond[0] - o.cx) / dl, (pond[1] - o.cz) / dl];
    const own = new Set([annex.id, ...(main ? [main.id] : [])]);
    const D = 4.6; const IN = CLAD + 0.12; const OUT = offsetPoly(P, D); const INR = offsetPoly(P, IN); const DK = offsetPoly(P, CLAD);
    const ok: boolean[] = [];
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N; const n = edgeNormal(P[i], P[j]);
      if (n[0] * dir[0] + n[1] * dir[1] < 0.15) { ok.push(false); continue; }
      const xs = [OUT[i][0], OUT[j][0], INR[i][0], INR[j][0]]; const zs = [OUT[i][1], OUT[j][1], INR[i][1], INR[j][1]];
      ok.push(site.clear([], [{ minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs), maxY: 4 }], own));
    }
    const yb = h + 0.15; const yt = h + 0.7;
    for (let i = 0; i < N; i++) {
      if (!ok[i]) continue; const j = (i + 1) % N; const n = edgeNormal(P[i], P[j]);
      const L = Math.hypot(OUT[j][0] - OUT[i][0], OUT[j][1] - OUT[i][1]);
      kit.b('mensa').quad([OUT[i][0], yt, OUT[i][1]], [OUT[j][0], yt, OUT[j][1]], [INR[j][0], yt, INR[j][1]], [INR[i][0], yt, INR[i][1]], [0, 0], [L / 7.2, 0], [L / 7.2, 0.6], [0, 0.6], [0, 1, 0]);
      kit.b('deck').quad([OUT[i][0], yb, OUT[i][1]], [OUT[j][0], yb, OUT[j][1]], [INR[j][0], yb, INR[j][1]], [INR[i][0], yb, INR[i][1]], [0, 0], [L / 2, 0], [L / 2, D / 2], [0, D / 2], [0, -1, 0]);
      kit.b('mensa').quad([OUT[i][0], yb, OUT[i][1]], [OUT[j][0], yb, OUT[j][1]], [OUT[j][0], yt, OUT[j][1]], [OUT[i][0], yt, OUT[i][1]], [L / 7.2, 0], [0, 0], [0, 0.08], [L / 7.2, 0.08], [n[0], 0, n[1]]);
      kit.b('uplightStrip').quad([OUT[i][0] - n[0] * 0.25, yb - 0.01, OUT[i][1] - n[1] * 0.25], [OUT[j][0] - n[0] * 0.25, yb - 0.01, OUT[j][1] - n[1] * 0.25], [OUT[j][0] - n[0] * 0.33, yb - 0.01, OUT[j][1] - n[1] * 0.33], [OUT[i][0] - n[0] * 0.33, yb - 0.01, OUT[i][1] - n[1] * 0.33], [0, 0], [1, 0], [1, 1], [0, 1], [0, -1, 0]);
      kit.b('deck').quad([OUT[i][0], 0.05, OUT[i][1]], [OUT[j][0], 0.05, OUT[j][1]], [DK[j][0], 0.05, DK[j][1]], [DK[i][0], 0.05, DK[i][1]], [0, 0], [L / 2, 0], [L / 2, D / 2], [0, D / 2], [0, 1, 0]);
      // close the ends of a run
      for (const [k, prev] of [[i, (i - 1 + N) % N], [j, j]] as Array<[number, number]>) {
        if (k === i ? ok[prev] : ok[j % N]) continue;
        const nn = k === i ? [-(P[j][0] - P[i][0]), -(P[j][1] - P[i][1])] : [P[j][0] - P[i][0], P[j][1] - P[i][1]];
        kit.b('mensa').quad([INR[k][0], yb, INR[k][1]], [OUT[k][0], yb, OUT[k][1]], [OUT[k][0], yt, OUT[k][1]], [INR[k][0], yt, INR[k][1]], [0, 0], [0.6, 0], [0.6, 0.08], [0, 0.08], [nn[0], 0, nn[1]]);
      }
    }
  }
}

// ───────────────────────────────────────────────────────────── entry point

export function buildHeroBuildingsLayer(nav: NavData, glbRoot?: THREE.Object3D): HeroBuildingsHandle {
  const group = new THREE.Group(); group.name = 'HeroBuildingsLayer';
  const fps = collectFootprints(nav); const site = new Site(nav); const kit = new Kit(); const extra: Aabb[] = [];
  const { mats, textures, glow, beacon, uplight } = buildMaterials();
  mats.set('uplightStrip', uplight);

  // shared instanced geometry
  kit.defInst('fin', new THREE.BoxGeometry(1, 1, 1), 'aluminium');
  kit.defInst('post', new THREE.BoxGeometry(1, 1, 1), 'darkSteel');
  kit.defInst('member', new THREE.BoxGeometry(1, 1, 1), 'somnium');
  kit.defInst('column', new THREE.CylinderGeometry(0.5, 0.5, 1, 20), 'concrete');
  kit.defInst('steelCol', new THREE.CylinderGeometry(0.5, 0.5, 1, 14), 'aluminium');
  kit.defInst('pv', new THREE.BoxGeometry(1.0, 0.045, 1.68), 'pv');
  kit.defInst('uplight', new THREE.BoxGeometry(1, 1, 1), 'uplight', false);
  const ridge = new THREE.CylinderGeometry(0.5, 0.5, 1, 3, 1); ridge.rotateZ(Math.PI / 2); ridge.rotateX(-Math.PI / 2); ridge.translate(0, 0.25, 0);
  kit.defInst('skylight', ridge, 'skylight');
  const dBody = new THREE.BoxGeometry(1.3, 1.25, 1.7); dBody.translate(0, 0.625, -0.85);
  const dCap = new THREE.CylinderGeometry(0.72, 0.72, 1.75, 16, 1, false, Math.PI / 2, Math.PI); dCap.rotateX(Math.PI / 2); dCap.translate(0, 1.25, -0.85);
  const wShape = new THREE.Shape(); wShape.moveTo(-0.4, 0.5); wShape.lineTo(0.4, 0.5); wShape.lineTo(0.4, 1.0); wShape.absarc(0, 1.0, 0.4, 0, Math.PI, false); wShape.lineTo(-0.4, 0.5);
  const dWin = new THREE.ShapeGeometry(wShape, 8); dWin.translate(0, 0, 0.015);
  kit.defInst('dormerBody', dBody, 'trim'); kit.defInst('dormerCap', dCap, 'terracotta'); kit.defInst('dormerWin', dWin, 'windowDark', false);

  const found: string[] = []; const zones: Array<{ poly: Vec2[]; roof: number }> = [];
  const use = (fp: Footprint | undefined): fp is Footprint => { if (!fp) return false; found.push(fp.name); zones.push({ poly: fp.poly, roof: fp.roof }); return true; };

  // 1 · TNF-Turm + Somnium
  const tnf = findFp(fps, ['bldg_28666228'], /tnf/i); const kopf = findFp(fps, ['bldg_28666229'], /kopfgeb/i);
  const beacons: THREE.Vector3[] = [];
  if (use(tnf)) { use(kopf); buildTnf(kit, tnf, kopf); beacons.push(...buildSomnium(kit, tnf).beaconPos); }
  // 2 · Schloss Auhof
  const auhof = findFp(fps, ['bldg_23693706'], /schloss auhof/i);
  if (use(auhof)) { const { roofTop } = buildAuhof(kit, auhof); for (const s of auhof.slices) extra.push({ minX: s.minX, maxX: s.maxX, minZ: s.minZ, maxZ: s.maxZ, maxY: roofTop - 0.6 }); }
  // 3 · Hauptbibliothek + Learning Center
  const lib = findFp(fps, ['bldg_22982686'], /hauptbibliothek|bibliothek/i);
  if (use(lib)) buildLibrary(kit, lib, site, extra);
  // 4 · Science Park 1–5
  const spIds: Record<number, string> = { 1: 'bldg_49991785', 2: 'bldg_134925700', 3: 'bldg_134925701', 4: 'bldg_798310987', 5: 'bldg_798310986' };
  for (let k = 1; k <= 5; k++) { const sp = findFp(fps, [spIds[k]], new RegExp(`^science park ${k}\\b`, 'i')); if (use(sp)) buildScience(kit, sp, k, site, extra); }
  // 5 · Keplergebäude
  const kepler = findFp(fps, ['bldg_28666239'], /^kepler ?geb|kepler building/i);
  if (use(kepler)) buildKepler(kit, kepler, site, extra);
  // 6 · LIT Open Innovation Center (beside the TNF Tower) + Mensa
  const oic = findFp(fps, ['bldg_388778862'], /lit|open innovation|technikum/i);
  if (use(oic)) buildOic(kit, oic, extra);
  const mensa = findFp(fps, ['bldg_22982687'], /mensa/i); const annex = findFp(fps, ['bldg_544504756'], /^$/);
  const teich = nav.waterZones?.find((w) => /teich/i.test(w.name));
  const pond: Vec2 = teich ? [teich.polygon.reduce((s, q) => s + q[0], 0) / teich.polygon.length, teich.polygon.reduce((s, q) => s + q[1], 0) / teich.polygon.length]
    : (() => { const l = nav.landmarks?.find((m) => /teich/i.test(m.name)); return l ? [l.x, l.z] as Vec2 : [-120, -70] as Vec2; })();
  use(mensa); use(annex); if (mensa || annex) buildMensa(kit, mensa, annex, pond, site);

  // assemble: one mesh per material batch, one InstancedMesh per repeated element
  const geos: THREE.BufferGeometry[] = [];
  const NO_SHADOW = new Set(['glow', 'uplightStrip', 'signs', 'screen']);
  for (const [key, batch] of kit.batches) {
    if (!batch.p.length) continue;
    const mat = mats.get(key); if (!mat) continue;
    const g = batch.geometry(); geos.push(g);
    const mesh = new THREE.Mesh(g, mat); mesh.name = `hero:${key}`;
    mesh.castShadow = !NO_SHADOW.has(key); mesh.receiveShadow = key !== 'glow';
    if (key === 'glow') mesh.renderOrder = 10;
    group.add(mesh);
  }
  for (const [name, ig] of kit.inst) {
    geos.push(ig.geo);
    if (!ig.list.length) continue;
    const mat = mats.get(ig.mat); if (!mat) continue;
    const im = new THREE.InstancedMesh(ig.geo, mat, ig.list.length); im.name = `hero:${name}`;
    ig.list.forEach((m, i) => im.setMatrixAt(i, m)); im.instanceMatrix.needsUpdate = true;
    im.castShadow = ig.shadow; im.receiveShadow = true; im.computeBoundingSphere();
    group.add(im);
  }
  if (beacons.length) {
    const bg = mergeGeometries(beacons.map((p) => new THREE.SphereGeometry(0.28, 12, 8).translate(p.x, p.y, p.z)));
    if (bg) { geos.push(bg); const bm = new THREE.Mesh(bg, beacon); bm.name = 'hero:beacon'; group.add(bm); }
  }

  const restore = glbRoot && zones.length ? stripGlbRooftops(glbRoot, zones) : () => undefined;

  const extraColliders: NavCollider[] = extra.map((b, i) => ({
    id: `hero_${i}`, kind: 'building', name: 'Hero architecture', minX: b.minX, maxX: b.maxX, minY: 0, maxY: b.maxY, minZ: b.minZ, maxZ: b.maxZ,
  }));
  group.updateMatrixWorld(true);
  group.traverse((o) => { if (o !== group) o.matrixAutoUpdate = false; });
  const beaconOn = new THREE.Color('#ff2a1a'); const beaconOff = new THREE.Color('#3a0805');
  let disposed = false;
  return {
    group,
    replacedBuildingNames: found,
    extraColliders,
    update(_dt: number, elapsed: number): void {
      glow.opacity = 0.5 + 0.08 * Math.sin(elapsed * 0.8) + 0.04 * Math.sin(elapsed * 2.3);
      const phase = elapsed % 2.4; beacon.color.copy(phase < 0.35 ? beaconOn : beaconOff);
      uplight.color.setRGB(1, 0.85 + 0.03 * Math.sin(elapsed * 1.7), 0.63);
    },
    dispose(): void {
      if (disposed) return; disposed = true;
      restore();
      group.removeFromParent();
      for (const g of geos) g.dispose();
      for (const m of mats.values()) m.dispose();
      for (const t of textures) t.dispose();
    },
  };
}
