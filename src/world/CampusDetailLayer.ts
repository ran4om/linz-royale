/**
 * CampusDetailLayer — eye-level life for the JKU Linz campus (pure three.js, no external assets).
 *
 *  - ~300 instanced trees: broadleaf park oaks/maples (pond, Kepler park, Altenberger avenue, campus lawns)
 *    and Mühlviertel spruces (northern/eastern edges, Science Park slopes). GPU wind sway.
 *  - Hero landmarks: Teichwerk-style lakeside pavilion + pier on the JKU Teich east shore,
 *    the "JKU / Universität" tram stop with catenary and a parked red-and-white articulated tram,
 *    and JKU wayfinding steles with live bearings/distances to the other landmarks.
 *  - Street-level cover: 1.15 m concrete seating walls, planters, lamps, benches, bike shelters.
 *
 * Placement is fully deterministic (seeded) so every peer builds identical colliders.
 * World convention: +X east, +Z south, +Y up, metres. Ground is y = 0.
 */
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { PALETTE } from '../shared/constants';
import type { NavData, Vec2 } from '../shared/types';

export interface CampusAabb { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }

export interface CampusDetailHandle {
  group: THREE.Group;
  extraColliders: CampusAabb[];
  update(dt: number, elapsed: number): void;
  dispose(): void;
}

// ───────────────────────────────────────────────────────────── source geometry

/** Altenberger Straße centreline (OSM tertiary ways, chained west → east), world metres [x, z]. */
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
/** Straight stretch of Altenberger Straße used for the "JKU / Universität" stop (open plaza, 25 m+ from buildings). */
const TRAM_STOP_A: Vec2 = [43.29, 33.604];
const TRAM_STOP_B: Vec2 = [82.222, 14.857];

const FONT_DISPLAY = '"Barlow Condensed", "Arial Narrow", sans-serif';
const FONT_BODY = '"Barlow", "Helvetica Neue", Arial, sans-serif';
const JKU_TEAL = '#4FB7B0';
const JKU_AMBER = PALETTE.signal;
const TRAM_RED = PALETTE.tramRed;

// ───────────────────────────────────────────────────────────── small utils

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

/** Deterministic smooth-ish 3D hash noise in [-1, 1] for organic vertex displacement. */
function hashNoise(x: number, y: number, z: number): number {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
}
function smoothNoise(x: number, y: number, z: number): number {
  return (Math.sin(x * 2.1 + y * 1.3) * Math.cos(z * 1.7 - x * 0.9) + Math.sin(y * 3.1 + z * 2.3) * 0.5 + hashNoise(x, y, z) * 0.25) / 1.75;
}

function segDist(px: number, pz: number, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0]; const dz = b[1] - a[1];
  const l2 = dx * dx + dz * dz || 1e-9;
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2));
  return Math.hypot(px - a[0] - t * dx, pz - a[1] - t * dz);
}
function polyEdgeDist(x: number, z: number, poly: Vec2[]): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) best = Math.min(best, segDist(x, z, poly[j], poly[i]));
  return best;
}
function pointInPolygon(x: number, z: number, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]; const [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / ((zj - zi) || 1e-9) + xi) inside = !inside;
  }
  return inside;
}
/** Yaw that maps local +X onto the world direction (dx, dz). */
function yawFor(dx: number, dz: number): number { return Math.atan2(-dz, dx); }
/** Yaw that turns a plane's front (local +Z normal) toward the world direction (dx, dz). */
function faceYaw(dx: number, dz: number): number { return Math.atan2(dx, dz); }
/** Yaw for furniture whose sitter looks along local -Z, so they look toward (dx, dz). */
function lookYaw(dx: number, dz: number): number { return Math.atan2(-dx, -dz); }

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const UP = new THREE.Vector3(0, 1, 0);
function trs(x: number, y: number, z: number, yaw = 0, sx = 1, sy = sx, sz = sx, pitch = 0, roll = 0): THREE.Matrix4 {
  _e.set(pitch, yaw, roll, 'YXZ');
  return _m.compose(_p.set(x, y, z), _q.setFromEuler(_e), _s.set(sx, sy, sz)).clone();
}

/** Box with UVs scaled to world metres (texel density = 1 / uvScale m). */
function box(w: number, h: number, d: number, uvScale = 1): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  const uv = g.getAttribute('uv') as THREE.BufferAttribute;
  // Face order: +x, -x, +y, -y, +z, -z (4 verts each).
  const dims: Array<[number, number]> = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) for (let v = 0; v < 4; v++) {
    const i = f * 4 + v;
    uv.setXY(i, uv.getX(i) * dims[f][0] / uvScale, uv.getY(i) * dims[f][1] / uvScale);
  }
  return g;
}

/** Normalise geometries so `mergeGeometries` accepts any mix (non-indexed, position/normal/uv only). */
function normalizeGeo(g: THREE.BufferGeometry, keepColor = false): THREE.BufferGeometry {
  let out = g.index ? g.toNonIndexed() : g.clone();
  if (out !== g && g.index) g.dispose();
  if (!out.getAttribute('normal')) out.computeVertexNormals();
  if (!out.getAttribute('uv')) {
    const n = out.getAttribute('position').count;
    out.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(n * 2), 2));
  }
  for (const name of Object.keys(out.attributes)) {
    if (name === 'position' || name === 'normal' || name === 'uv') continue;
    if (keepColor && name === 'color') continue;
    out.deleteAttribute(name);
  }
  if (keepColor && !out.getAttribute('color')) {
    const n = out.getAttribute('position').count;
    out.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(1), 3));
  }
  out.clearGroups();
  out = out.index ? out.toNonIndexed() : out;
  return out;
}

function paint(g: THREE.BufferGeometry, color: THREE.ColorRepresentation): THREE.BufferGeometry {
  const c = new THREE.Color(color);
  const n = g.getAttribute('position').count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.Float32BufferAttribute(arr, 3));
  return g;
}

/** Merge parts into a single geometry; `groups` = one material group per part list (for multi-material instancing). */
function mergeParts(partLists: THREE.BufferGeometry[][], keepColor = false): THREE.BufferGeometry {
  const perGroup = partLists.map((parts) => {
    const merged = mergeGeometries(parts.map((p) => normalizeGeo(p, keepColor)), false);
    if (!merged) throw new Error('CampusDetailLayer: merge failed');
    return merged;
  });
  if (perGroup.length === 1) return perGroup[0];
  const all = mergeGeometries(perGroup, true);
  if (!all) throw new Error('CampusDetailLayer: group merge failed');
  return all;
}

function placed(g: THREE.BufferGeometry, m: THREE.Matrix4): THREE.BufferGeometry { return g.applyMatrix4(m); }

/** Collects unique (non-instanced) hero geometry per material and merges it into one mesh per material. */
class StaticBatcher {
  private readonly parts = new Map<THREE.Material, THREE.BufferGeometry[]>();
  private readonly flags = new Map<THREE.Material, { cast: boolean; receive: boolean; order?: number }>();
  add(material: THREE.Material, geo: THREE.BufferGeometry, matrix?: THREE.Matrix4, cast = true, receive = true): void {
    if (matrix) geo.applyMatrix4(matrix);
    const list = this.parts.get(material) ?? [];
    list.push(normalizeGeo(geo));
    this.parts.set(material, list);
    const f = this.flags.get(material);
    this.flags.set(material, { cast: (f?.cast ?? false) || cast, receive: (f?.receive ?? false) || receive });
  }
  build(group: THREE.Group, name: string): THREE.Mesh[] {
    const meshes: THREE.Mesh[] = [];
    for (const [material, list] of this.parts) {
      const merged = mergeGeometries(list, false);
      list.forEach((g) => g.dispose());
      if (!merged) continue;
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, material);
      const f = this.flags.get(material);
      mesh.castShadow = !!f?.cast && !(material as THREE.MeshStandardMaterial).transparent;
      mesh.receiveShadow = !!f?.receive;
      mesh.name = `${name}:${material.name || 'mat'}`;
      if ((material as THREE.MeshStandardMaterial).transparent) mesh.renderOrder = 2;
      group.add(mesh);
      meshes.push(mesh);
    }
    this.parts.clear();
    return meshes;
  }
}

// ───────────────────────────────────────────────────────────── canvas textures

function makeCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  return { canvas, ctx };
}
function canvasTexture(canvas: HTMLCanvasElement, repeat = true, srgb = true): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(canvas);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) { t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.RepeatWrapping; }
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

function concreteTexture(rand: () => number): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(256, 256);
  ctx.fillStyle = '#c9c3b8'; ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 5200; i++) {
    const v = 150 + Math.floor(rand() * 80);
    ctx.fillStyle = `rgba(${v},${v - 4},${v - 10},${0.18 + rand() * 0.25})`;
    const s = rand() < 0.92 ? 1 : 2 + rand() * 2;
    ctx.fillRect(rand() * 256, rand() * 256, s, s);
  }
  // board-formed seams + weathering streaks
  ctx.strokeStyle = 'rgba(70,66,60,0.22)'; ctx.lineWidth = 1.5;
  for (const y of [0, 128]) { ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(256, y + 0.5); ctx.stroke(); }
  for (let i = 0; i < 14; i++) {
    const x = rand() * 256; const g = ctx.createLinearGradient(x, 0, x, 256);
    g.addColorStop(0, 'rgba(60,58,52,0.10)'); g.addColorStop(1, 'rgba(60,58,52,0)');
    ctx.fillStyle = g; ctx.fillRect(x, 0, 2 + rand() * 6, 256);
  }
  for (let i = 0; i < 6; i++) { ctx.fillStyle = 'rgba(80,76,70,0.5)'; ctx.beginPath(); ctx.arc(rand() * 256, rand() * 256, 1.6, 0, Math.PI * 2); ctx.fill(); }
  return canvasTexture(canvas);
}

function timberTexture(rand: () => number, base: string): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(256, 256);
  ctx.fillStyle = base; ctx.fillRect(0, 0, 256, 256);
  const boards = 8;
  for (let b = 0; b < boards; b++) {
    const y = (b * 256) / boards;
    const shade = (rand() - 0.5) * 34;
    ctx.fillStyle = `rgba(${shade > 0 ? 255 : 0},${shade > 0 ? 230 : 0},${shade > 0 ? 190 : 0},${Math.abs(shade) / 255})`;
    ctx.fillRect(0, y, 256, 256 / boards);
    for (let k = 0; k < 9; k++) {
      ctx.strokeStyle = `rgba(60,36,18,${0.08 + rand() * 0.12})`; ctx.lineWidth = 0.8 + rand();
      ctx.beginPath();
      const yy = y + 2 + rand() * (256 / boards - 4);
      ctx.moveTo(0, yy);
      for (let x = 0; x <= 256; x += 32) ctx.lineTo(x, yy + Math.sin(x * 0.05 + k) * 1.2);
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(30,18,8,0.55)'; ctx.fillRect(0, y, 256, 1.6);
  }
  return canvasTexture(canvas);
}

function barkTexture(rand: () => number): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(128, 256);
  ctx.fillStyle = '#4a3726'; ctx.fillRect(0, 0, 128, 256);
  for (let i = 0; i < 220; i++) {
    const x = rand() * 128; const w = 1 + rand() * 4; const h = 18 + rand() * 70; const y = rand() * 256;
    const v = rand();
    ctx.fillStyle = v < 0.5 ? `rgba(28,20,13,${0.35 + rand() * 0.35})` : `rgba(120,102,82,${0.12 + rand() * 0.2})`;
    ctx.fillRect(x, y, w, h); ctx.fillRect(x, y - 256, w, h);
  }
  for (let i = 0; i < 40; i++) { ctx.fillStyle = `rgba(96,110,70,${rand() * 0.18})`; ctx.fillRect(rand() * 128, rand() * 256, 6, 10); }
  return canvasTexture(canvas);
}

function glowTexture(): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(128, 128);
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,214,160,0.85)'); g.addColorStop(0.45, 'rgba(255,190,120,0.28)'); g.addColorStop(1, 'rgba(255,170,90,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  return canvasTexture(canvas, false);
}

// ───────────────────────────────────────────────────────────── sign atlas (steles, tram header, "H")

const ATLAS_W = 2048; const ATLAS_H = 2048;
const CELL_W = 256; const CELL_H = 768;
interface UvRect { u0: number; v0: number; u1: number; v1: number }
function atlasRect(x: number, y: number, w: number, h: number): UvRect {
  return { u0: x / ATLAS_W, u1: (x + w) / ATLAS_W, v0: 1 - (y + h) / ATLAS_H, v1: 1 - y / ATLAS_H };
}
function cellRect(index: number): UvRect { return atlasRect((index % 8) * CELL_W, Math.floor(index / 8) * CELL_H, CELL_W, CELL_H); }
const HEADER_RECT = atlasRect(0, 1536, 2048, 128);
const H_SIGN_RECT = atlasRect(0, 1664, 256, 256);
const INFO_RECT = atlasRect(256, 1664, 512, 256);
function plane(w: number, h: number, r: UvRect): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(w, h);
  const uv = g.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, r.u0 + uv.getX(i) * (r.u1 - r.u0), r.v0 + uv.getY(i) * (r.v1 - r.v0));
  return g;
}

interface SteleSpec {
  key: string; title: string[]; subtitle: string; x: number; z: number; yaw: number;
}
interface Destination { label: string; x: number; z: number }

function drawArrow(ctx: CanvasRenderingContext2D, cx: number, cy: number, angle: number, size: number, color: string): void {
  ctx.save(); ctx.translate(cx, cy); ctx.rotate(angle);
  ctx.fillStyle = color; ctx.beginPath();
  ctx.moveTo(0, -size); ctx.lineTo(size * 0.72, -size * 0.05); ctx.lineTo(size * 0.24, -size * 0.05);
  ctx.lineTo(size * 0.24, size); ctx.lineTo(-size * 0.24, size); ctx.lineTo(-size * 0.24, -size * 0.05); ctx.lineTo(-size * 0.72, -size * 0.05);
  ctx.closePath(); ctx.fill(); ctx.restore();
}

function drawSteleFace(ctx: CanvasRenderingContext2D, ox: number, oy: number, spec: SteleSpec, faceYaw: number, dests: Destination[]): void {
  const W = CELL_W; const H = CELL_H;
  ctx.save(); ctx.translate(ox, oy);
  ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
  // anthracite body with subtle vertical sheen
  const bg = ctx.createLinearGradient(0, 0, W, 0);
  bg.addColorStop(0, '#24272a'); bg.addColorStop(0.5, '#2d3134'); bg.addColorStop(1, '#222528');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  // teal top band with JKU wordmark (plain type, no logo reproduction)
  ctx.fillStyle = JKU_TEAL; ctx.fillRect(0, 0, W, 86);
  ctx.fillStyle = '#0f1417'; ctx.font = `700 52px ${FONT_DISPLAY}`; ctx.textBaseline = 'middle';
  ctx.fillText('JKU', 20, 46);
  ctx.font = `500 15px ${FONT_BODY}`; ctx.fillText('JOHANNES KEPLER', 112, 36); ctx.fillText('UNIVERSITÄT LINZ', 112, 56);
  // title
  ctx.fillStyle = '#f1ede4'; ctx.textBaseline = 'alphabetic';
  let y = 160;
  for (const line of spec.title) {
    let size = 50; ctx.font = `700 ${size}px ${FONT_DISPLAY}`;
    while (ctx.measureText(line).width > W - 40 && size > 26) { size -= 2; ctx.font = `700 ${size}px ${FONT_DISPLAY}`; }
    ctx.fillText(line, 20, y); y += size + 4;
  }
  ctx.fillStyle = JKU_AMBER; ctx.fillRect(20, y - 16, 56, 6);
  ctx.fillStyle = '#a59f94'; ctx.font = `500 19px ${FONT_BODY}`; ctx.fillText(spec.subtitle, 20, y + 18);
  // directions with true bearings relative to the viewer standing in front of this face
  y += 64;
  const fx = Math.sin(faceYaw) * -1; const fz = Math.cos(faceYaw) * -1; // viewer forward = -face normal
  const rx = -fz; const rz = fx;
  ctx.strokeStyle = 'rgba(241,237,228,0.12)'; ctx.lineWidth = 2;
  for (const d of dests) {
    const tx = d.x - spec.x; const tz = d.z - spec.z; const dist = Math.hypot(tx, tz);
    const angle = Math.atan2(tx * rx + tz * rz, tx * fx + tz * fz);
    ctx.beginPath(); ctx.moveTo(20, y - 34); ctx.lineTo(W - 20, y - 34); ctx.stroke();
    drawArrow(ctx, 40, y - 8, angle, 15, JKU_AMBER);
    ctx.fillStyle = '#ece6da'; ctx.font = `600 24px ${FONT_DISPLAY}`;
    let label = d.label;
    while (ctx.measureText(label).width > 140 && label.length > 4) label = label.slice(0, -1);
    ctx.fillText(label, 66, y);
    ctx.fillStyle = '#8f897f'; ctx.font = `500 17px ${FONT_BODY}`;
    const m = `${Math.max(10, Math.round(dist / 10) * 10)} m`;
    ctx.fillText(m, W - 20 - ctx.measureText(m).width, y);
    y += 58;
    if (y > H - 80) break;
  }
  // footer
  ctx.fillStyle = '#1a1c1e'; ctx.fillRect(0, H - 54, W, 54);
  ctx.fillStyle = '#6b675f'; ctx.font = `500 15px ${FONT_BODY}`;
  ctx.fillText('CAMPUS · ALTENBERGER STRASSE 69', 20, H - 22);
  ctx.restore();
}

function drawHeaderStrip(ctx: CanvasRenderingContext2D): void {
  const y0 = 1536;
  ctx.fillStyle = '#f4f2ee'; ctx.fillRect(0, y0, 2048, 128);
  ctx.fillStyle = TRAM_RED; ctx.fillRect(0, y0, 2048, 22); ctx.fillRect(0, y0 + 106, 2048, 22);
  ctx.fillStyle = TRAM_RED; ctx.fillRect(40, y0 + 32, 64, 64);
  ctx.fillStyle = '#ffffff'; ctx.font = `700 54px ${FONT_DISPLAY}`; ctx.textBaseline = 'middle';
  ctx.fillText('H', 56, y0 + 66);
  ctx.fillStyle = '#16181a'; ctx.font = `700 70px ${FONT_DISPLAY}`;
  ctx.fillText('JKU / Universität', 130, y0 + 66);
  ctx.font = `600 40px ${FONT_DISPLAY}`; ctx.fillStyle = '#5a5650';
  ctx.fillText('Linz AG Linien  ·  Straßenbahn', 760, y0 + 68);
  // line badges
  const badge = (x: number, n: string) => { ctx.fillStyle = TRAM_RED; ctx.fillRect(x, y0 + 34, 74, 62); ctx.fillStyle = '#fff'; ctx.font = `700 50px ${FONT_DISPLAY}`; ctx.fillText(n, x + 24, y0 + 67); };
  badge(1560, '1'); badge(1650, '2');
  ctx.textBaseline = 'alphabetic';
}

function drawHSign(ctx: CanvasRenderingContext2D): void {
  const x0 = 0; const y0 = 1664;
  ctx.clearRect(x0, y0, 256, 256);
  ctx.fillStyle = '#1f6f3a'; ctx.beginPath(); ctx.arc(x0 + 128, y0 + 128, 124, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#f5d33b'; ctx.beginPath(); ctx.arc(x0 + 128, y0 + 128, 108, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#1f6f3a'; ctx.font = `700 170px ${FONT_DISPLAY}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('H', x0 + 128, y0 + 136); ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
}

function drawInfoPanel(ctx: CanvasRenderingContext2D): void {
  const x0 = 256; const y0 = 1664;
  ctx.fillStyle = '#f2efe8'; ctx.fillRect(x0, y0, 512, 256);
  ctx.fillStyle = TRAM_RED; ctx.fillRect(x0, y0, 512, 40);
  ctx.fillStyle = '#fff'; ctx.font = `700 28px ${FONT_DISPLAY}`; ctx.fillText('FAHRPLAN  ·  JKU / Universität', x0 + 14, y0 + 30);
  ctx.fillStyle = '#1b1d1f'; ctx.font = `600 20px ${FONT_BODY}`;
  const rows = [['1', 'Auwiesen'], ['2', 'solarCity'], ['1', 'Hauptbahnhof'], ['2', 'Simonystraße']];
  rows.forEach(([line, dest], i) => {
    const y = y0 + 74 + i * 42;
    ctx.fillStyle = TRAM_RED; ctx.fillRect(x0 + 14, y - 22, 34, 30);
    ctx.fillStyle = '#fff'; ctx.font = `700 24px ${FONT_DISPLAY}`; ctx.fillText(line, x0 + 25, y);
    ctx.fillStyle = '#1b1d1f'; ctx.font = `600 20px ${FONT_BODY}`; ctx.fillText(dest, x0 + 60, y);
    ctx.fillStyle = '#6b675f'; ctx.font = `500 17px ${FONT_BODY}`;
    let minutes = ''; for (let k = 0; k < 6; k++) minutes += `${String((i * 3 + k * 10) % 60).padStart(2, '0')}  `;
    ctx.fillText(minutes, x0 + 220, y);
  });
}

// ───────────────────────────────────────────────────────────── placement field

interface Circle { x: number; z: number; r: number }
interface Building { minX: number; maxX: number; minZ: number; maxZ: number; poly?: Vec2[] }
interface FreeOpts {
  building?: number; water?: number; road?: number; spawn?: number; loot?: number; poi?: number; spacing?: number; edge?: number;
  /** Allow being inside water (reeds). */
  allowWater?: boolean;
}

class PlacementField {
  private readonly buildings: Building[];
  private readonly water: Vec2[][];
  private readonly spawns: Vec2[];
  private readonly loot: Vec2[];
  private readonly pois: Vec2[];
  private readonly reserved = new Map<string, Circle[]>();
  private static readonly CELL = 16;
  constructor(readonly nav: NavData) {
    this.buildings = nav.colliders
      .filter((c) => c.kind === 'building' || c.kind === 'wall' || c.kind === 'prop' || c.kind === 'vehicle' || c.kind === 'terrain')
      .map((c) => ({ minX: c.minX, maxX: c.maxX, minZ: c.minZ, maxZ: c.maxZ, poly: c.polygon && c.polygon.length >= 3 ? c.polygon : undefined }));
    this.water = nav.waterZones.map((w) => w.polygon).filter((p) => p.length >= 3);
    this.spawns = nav.spawnPoints.map((p) => [p.x, p.z] as Vec2);
    this.loot = nav.lootSpawns.map((p) => [p.x, p.z] as Vec2);
    this.pois = [...nav.hackNodes.map((p) => [p.x, p.z] as Vec2), ...nav.npcSpawns.map((p) => [p.x, p.z] as Vec2)];
  }

  buildingDist(x: number, z: number, cap = 40): number {
    let best = cap;
    for (const b of this.buildings) {
      if (x < b.minX - best || x > b.maxX + best || z < b.minZ - best || z > b.maxZ + best) continue;
      let d: number;
      if (b.poly) d = pointInPolygon(x, z, b.poly) ? 0 : polyEdgeDist(x, z, b.poly);
      else { const dx = Math.max(b.minX - x, 0, x - b.maxX); const dz = Math.max(b.minZ - z, 0, z - b.maxZ); d = Math.hypot(dx, dz); }
      if (d < best) best = d;
      if (best === 0) return 0;
    }
    return best;
  }
  inWater(x: number, z: number): boolean { return this.water.some((p) => pointInPolygon(x, z, p)); }
  waterDist(x: number, z: number): number { let b = Infinity; for (const p of this.water) b = Math.min(b, polyEdgeDist(x, z, p)); return b; }
  roadDist(x: number, z: number): number {
    let b = Infinity;
    for (let i = 1; i < ALTENBERGER.length; i++) b = Math.min(b, segDist(x, z, ALTENBERGER[i - 1], ALTENBERGER[i]));
    return b;
  }
  private nearest(list: Vec2[], x: number, z: number): number { let b = Infinity; for (const p of list) b = Math.min(b, Math.hypot(p[0] - x, p[1] - z)); return b; }
  private key(cx: number, cz: number): string { return `${cx},${cz}`; }
  reserve(x: number, z: number, r: number): void {
    const C = PlacementField.CELL; const k = this.key(Math.floor(x / C), Math.floor(z / C));
    const list = this.reserved.get(k) ?? []; list.push({ x, z, r }); this.reserved.set(k, list);
  }
  reservedClear(x: number, z: number, r: number): boolean {
    const C = PlacementField.CELL; const cx = Math.floor(x / C); const cz = Math.floor(z / C);
    const reach = Math.ceil((r + 14) / C);
    for (let i = -reach; i <= reach; i++) for (let j = -reach; j <= reach; j++) {
      const list = this.reserved.get(this.key(cx + i, cz + j)); if (!list) continue;
      for (const c of list) if (Math.hypot(c.x - x, c.z - z) < c.r + r) return false;
    }
    return true;
  }
  isFree(x: number, z: number, o: FreeOpts): boolean {
    const b = this.nav.bounds; const edge = o.edge ?? 4;
    if (x < b.minX + edge || x > b.maxX - edge || z < b.minZ + edge || z > b.maxZ - edge) return false;
    if (!this.reservedClear(x, z, o.spacing ?? 0)) return false;
    if (!o.allowWater) {
      if (this.inWater(x, z)) return false;
      if (o.water !== undefined && this.waterDist(x, z) < o.water) return false;
    }
    if (o.road !== undefined && this.roadDist(x, z) < o.road) return false;
    if (o.spawn !== undefined && this.nearest(this.spawns, x, z) < o.spawn) return false;
    if (o.loot !== undefined && this.nearest(this.loot, x, z) < o.loot) return false;
    if (o.poi !== undefined && this.nearest(this.pois, x, z) < o.poi) return false;
    if (o.building !== undefined && this.buildingDist(x, z, o.building + 1) < o.building) return false;
    return true;
  }
  /** Spiral search outward from (x, z) for the first free point. */
  findNear(x: number, z: number, o: FreeOpts, maxR = 40, step = 2.5): Vec2 | null {
    if (this.isFree(x, z, o)) return [x, z];
    for (let r = step; r <= maxR; r += step) {
      const n = Math.max(8, Math.floor((Math.PI * 2 * r) / step));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const px = x + Math.cos(a) * r; const pz = z + Math.sin(a) * r;
        if (this.isFree(px, pz, o)) return [px, pz];
      }
    }
    return null;
  }
}

// ───────────────────────────────────────────────────────────── vegetation geometry

function addHeightShade(g: THREE.BufferGeometry, dark: number, light: number): THREE.BufferGeometry {
  g.computeBoundingBox();
  const bb = g.boundingBox as THREE.Box3;
  const pos = g.getAttribute('position');
  const arr = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getY(i) - bb.min.y) / Math.max(1e-6, bb.max.y - bb.min.y);
    const side = 0.5 + 0.5 * pos.getX(i) / Math.max(1e-6, bb.max.x);
    const v = THREE.MathUtils.lerp(dark, light, Math.pow(t, 0.8)) * (0.94 + side * 0.08);
    arr[i * 3] = v; arr[i * 3 + 1] = v; arr[i * 3 + 2] = v * 0.97;
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(arr, 3));
  return g;
}

function crownBlobGeometry(): THREE.BufferGeometry {
  let g: THREE.BufferGeometry = new THREE.IcosahedronGeometry(1, 0);
  g.deleteAttribute('normal'); g.deleteAttribute('uv');
  g = mergeVertices(g, 1e-4);
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i); const y = pos.getY(i); const z = pos.getZ(i);
    // clumpy leaf masses: low-frequency lobes + fine jitter, slightly flattened underside
    const lobes = smoothNoise(x * 1.6, y * 1.6, z * 1.6) * 0.16 + hashNoise(x * 7, y * 7, z * 7) * 0.05;
    const r = 1 + lobes;
    const flatten = y < -0.2 ? 0.78 : 0.92;
    pos.setXYZ(i, x * r, y * r * flatten, z * r);
  }
  g.computeVertexNormals();
  return addHeightShade(g, 0.66, 1.12);
}

function coniferTierGeometry(): THREE.BufferGeometry {
  let g: THREE.BufferGeometry = new THREE.ConeGeometry(1, 1, 8, 2, false);
  g.deleteAttribute('normal'); g.deleteAttribute('uv');
  g = mergeVertices(g, 1e-4);
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i); let y = pos.getY(i); const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    const a = Math.atan2(z, x);
    // drooping, ragged bough tips at the skirt
    const skirt = THREE.MathUtils.smoothstep(-y, -0.1, 0.5);
    const rag = 1 + (Math.sin(a * 7) * 0.08 + hashNoise(a * 3, y * 5, 1) * 0.07) * (0.4 + skirt);
    y -= skirt * (0.08 + 0.06 * Math.sin(a * 5 + 1.3)) * r;
    pos.setXYZ(i, x * rag, y, z * rag);
  }
  g.translate(0, 0.5, 0);
  g.computeVertexNormals();
  return addHeightShade(g, 0.58, 1.1);
}

function trunkGeometry(): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(0.5, 1, 1, 6, 2, true);
  g.translate(0, 0.5, 0);
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i); const y = pos.getY(i); const z = pos.getZ(i);
    const flare = y < 0.12 ? 1 + (0.12 - y) * 3.2 : 1;
    const bend = y * y * 0.18;
    const gnarl = 1 + hashNoise(Math.round(x * 10), Math.round(y * 10), Math.round(z * 10)) * 0.05;
    pos.setXYZ(i, x * flare * gnarl + bend, y, z * flare * gnarl);
  }
  g.computeVertexNormals();
  return g;
}

function reedClusterGeometry(rand: () => number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 14; i++) {
    const h = 0.9 + rand() * 1.1;
    const blade = new THREE.ConeGeometry(0.025, h, 3, 1, true);
    blade.translate(0, h / 2, 0);
    const a = rand() * Math.PI * 2; const r = rand() * 0.55;
    blade.applyMatrix4(trs(Math.cos(a) * r, 0, Math.sin(a) * r, rand() * 6, 1, 1, 1, (rand() - 0.5) * 0.35, (rand() - 0.5) * 0.35));
    paint(blade, rand() < 0.25 ? '#a89a5a' : rand() < 0.5 ? '#6f7d3f' : '#5b6b34');
    parts.push(blade);
    if (rand() < 0.35) { // cattail head
      const head = new THREE.CylinderGeometry(0.035, 0.035, 0.18, 5);
      head.applyMatrix4(trs(Math.cos(a) * r, h * 0.85, Math.sin(a) * r));
      paint(head, '#4a3322'); parts.push(head);
    }
  }
  return mergeParts([parts], true);
}

function bikeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const wheel = (x: number) => { const t = new THREE.TorusGeometry(0.33, 0.025, 5, 18); t.translate(x, 0.35, 0); return paint(t, '#151617'); };
  parts.push(wheel(-0.52), wheel(0.52));
  const tube = (x0: number, y0: number, x1: number, y1: number, r = 0.02) => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const c = new THREE.CylinderGeometry(r, r, len, 5);
    c.applyMatrix4(trs((x0 + x1) / 2, (y0 + y1) / 2, 0, 0, 1, 1, 1, 0, -Math.atan2(x1 - x0, y1 - y0)));
    return paint(c, '#ffffff');
  };
  parts.push(tube(-0.52, 0.35, -0.05, 0.38), tube(-0.05, 0.38, 0.42, 0.78), tube(-0.05, 0.38, -0.18, 0.82), tube(-0.18, 0.82, 0.42, 0.78), tube(-0.52, 0.35, -0.18, 0.82), tube(0.52, 0.35, 0.42, 0.78), tube(0.42, 0.78, 0.38, 0.98));
  const bar = new THREE.CylinderGeometry(0.016, 0.016, 0.5, 5); bar.applyMatrix4(trs(0.38, 0.98, 0, 0, 1, 1, 1, Math.PI / 2)); parts.push(paint(bar, '#1c1d1e'));
  const saddle = new THREE.BoxGeometry(0.24, 0.05, 0.12); saddle.translate(-0.2, 0.86, 0); parts.push(paint(saddle, '#1c1d1e'));
  return mergeParts([parts], true);
}

// ───────────────────────────────────────────────────────────── main builder

export function buildCampusDetailLayer(nav: NavData): CampusDetailHandle {
  const group = new THREE.Group();
  group.name = 'CampusDetailLayer';
  const colliders: CampusAabb[] = [];
  const disposables: Array<{ dispose(): void }> = [];
  const field = new PlacementField(nav);
  const rand = mulberry32(0x4a4b55); // "JKU"
  const texRand = mulberry32(0x1e1e);
  const windTime = { value: 0 };
  const track = <T extends { dispose(): void }>(x: T): T => { disposables.push(x); return x; };

  // ── materials
  const concreteMap = track(concreteTexture(texRand));
  const timberMap = track(timberTexture(texRand, '#a77a4c'));
  const deckMap = track(timberTexture(texRand, '#8a6440'));
  const barkMap = track(barkTexture(texRand));
  const glowMap = track(glowTexture());
  const std = (name: string, p: THREE.MeshStandardMaterialParameters) => { const m = track(new THREE.MeshStandardMaterial(p)); m.name = name; return m; };
  const M = {
    concrete: std('concrete', { color: '#cfc8bc', map: concreteMap, roughness: 0.93 }),
    soil: std('soil', { color: '#3a2c20', roughness: 1 }),
    timber: std('timber', { color: '#c49a6c', map: timberMap, roughness: 0.72 }),
    deck: std('deck', { color: '#b08a62', map: deckMap, roughness: 0.82 }),
    steel: std('steel', { color: '#b9bec2', metalness: 0.85, roughness: 0.32 }),
    anthracite: std('anthracite', { color: '#2c3034', metalness: 0.55, roughness: 0.48 }),
    glass: std('glass', { color: '#a8c3cf', metalness: 0.25, roughness: 0.04, transparent: true, opacity: 0.26, depthWrite: false, side: THREE.DoubleSide, envMapIntensity: 1.6 }),
    tramGlass: std('tramGlass', { color: '#1a2429', metalness: 0.6, roughness: 0.12, envMapIntensity: 1.4 }),
    white: std('tramWhite', { color: '#efeee9', metalness: 0.15, roughness: 0.34 }),
    red: std('tramRed', { color: TRAM_RED, metalness: 0.15, roughness: 0.38 }),
    rubber: std('rubber', { color: '#18191b', roughness: 0.9 }),
    trackBed: std('trackBed', { color: '#3c3d3f', roughness: 0.95, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
    warmGlow: std('warmGlow', { color: '#fff1da', emissive: '#ffc98a', emissiveIntensity: 2.4, roughness: 0.5 }),
    interior: std('interior', { color: '#d9a46b', emissive: '#e08f45', emissiveIntensity: 0.75, roughness: 0.8, map: timberMap }),
    bark: std('bark', { color: '#8a7462', map: barkMap, roughness: 0.96 }),
    foliage: std('foliage', { color: '#ffffff', vertexColors: true, roughness: 0.86, emissive: '#26331a', emissiveIntensity: 0.55 }),
    conifer: std('conifer', { color: '#ffffff', vertexColors: true, roughness: 0.9, emissive: '#16241a', emissiveIntensity: 0.5 }),
    reed: std('reed', { color: '#ffffff', vertexColors: true, roughness: 0.85, side: THREE.DoubleSide }),
    bike: std('bike', { color: '#ffffff', vertexColors: true, metalness: 0.4, roughness: 0.5 }),
    teal: std('jkuTeal', { color: JKU_TEAL, roughness: 0.45, metalness: 0.2 }),
    polycarb: std('polycarb', { color: '#d9e6ea', metalness: 0.1, roughness: 0.3, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide }),
  };
  const lightPool = track(new THREE.MeshBasicMaterial({ map: glowMap, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.55, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }));
  lightPool.name = 'lightPool';

  // sign atlas (canvas, redrawn once web fonts are ready)
  const atlas = makeCanvas(ATLAS_W, ATLAS_H);
  const atlasTex = track(canvasTexture(atlas.canvas, false));
  const signMat = std('signs', { color: '#ffffff', map: atlasTex, emissive: '#ffffff', emissiveMap: atlasTex, emissiveIntensity: 0.28, roughness: 0.55, metalness: 0.1 });
  // screens canvas: tram LED destination (top 512×64) + illuminated timetable (below)
  const screens = makeCanvas(512, 256);
  const screenTex = track(canvasTexture(screens.canvas, false));
  const screenMat = std('screens', { color: '#ffffff', map: screenTex, emissive: '#ffffff', emissiveMap: screenTex, emissiveIntensity: 1.15, roughness: 0.4 });

  // GPU wind sway for foliage (shared clock).
  const addSway = (mat: THREE.MeshStandardMaterial, amount: number) => {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = windTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uWindTime;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
#ifdef USE_INSTANCING
  vec3 iOrigin = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
  float wPhase = iOrigin.x * 0.137 + iOrigin.z * 0.093;
  float wH = max(iOrigin.y + position.y, 0.0);
  float gust = 0.65 + 0.35 * sin(uWindTime * 0.23 + iOrigin.x * 0.011);
  float wx = (sin(uWindTime * 1.05 + wPhase) * 0.7 + sin(uWindTime * 2.7 + wPhase * 2.1 + position.y * 1.7) * 0.3) * gust;
  float wz = cos(uWindTime * 0.83 + wPhase * 1.3) * 0.5 * gust;
  transformed.x += wx * ${amount.toFixed(4)} * wH;
  transformed.z += wz * ${amount.toFixed(4)} * wH;
#endif`);
    };
    mat.customProgramCacheKey = () => `campus-sway-${amount}`;
  };
  addSway(M.foliage, 0.0065);
  addSway(M.conifer, 0.0032);
  addSway(M.reed, 0.05);

  const statics = new StaticBatcher();
  const addCollider = (minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number) =>
    colliders.push({ minX: Math.min(minX, maxX), maxX: Math.max(minX, maxX), minY, maxY, minZ: Math.min(minZ, maxZ), maxZ: Math.max(minZ, maxZ) });
  /** Oriented box (length along yaw-local X) as several AABB slices so tight diagonal objects stay walkable around. */
  const addOrientedCollider = (cx: number, cz: number, yaw: number, length: number, width: number, minY: number, maxY: number, slices: number) => {
    const ux = Math.cos(yaw); const uz = -Math.sin(yaw);
    const vx = -uz; const vz = ux;
    const seg = length / slices;
    for (let i = 0; i < slices; i++) {
      const t = -length / 2 + seg * (i + 0.5);
      const sx = cx + ux * t; const sz = cz + uz * t;
      const hx = Math.abs(ux) * seg / 2 + Math.abs(vx) * width / 2;
      const hz = Math.abs(uz) * seg / 2 + Math.abs(vz) * width / 2;
      addCollider(sx - hx, sx + hx, minY, maxY, sz - hz, sz + hz);
    }
  };

  // instance collections
  interface Inst { m: THREE.Matrix4; c?: THREE.Color }
  const benches: Inst[] = [];
  const lamps: Inst[] = [];
  const planters: Inst[] = [];
  const walls: Inst[] = [];
  const shrubs: Inst[] = [];
  const reeds: Inst[] = [];
  const bikes: Inst[] = [];
  const lightPools: Inst[] = [];
  const addBench = (x: number, z: number, yaw: number, y = 0) => { benches.push({ m: trs(x, y, z, yaw) }); field.reserve(x, z, 1.4); };
  const addLamp = (x: number, z: number, yaw: number) => {
    lamps.push({ m: trs(x, 0, z, yaw) });
    field.reserve(x, z, 1.2);
  };

  // ════════════════════════════════════════════ 1. Teichwerk pavilion + pier (JKU Teich east shore)
  const pond = nav.waterZones.find((w) => w.id === 'jku-teich-canonical')
    ?? nav.waterZones.slice().sort((a, b) => {
      const ca = a.polygon.reduce((s, p) => [s[0] + p[0] / a.polygon.length, s[1] + p[1] / a.polygon.length], [0, 0]);
      const cb = b.polygon.reduce((s, p) => [s[0] + p[0] / b.polygon.length, s[1] + p[1] / b.polygon.length], [0, 0]);
      return Math.hypot(ca[0] + 66, ca[1] + 42) - Math.hypot(cb[0] + 66, cb[1] + 42);
    })[0];
  let pavilionAnchor: Vec2 = [-24, -42];
  if (pond) {
    const xs = pond.polygon.map((p) => p[0]); const zs = pond.polygon.map((p) => p[1]);
    const eastX = Math.max(...xs); const midZ = (Math.min(...zs) + Math.max(...zs)) / 2;
    const waterY = pond.y ?? 0.08;
    // pavilion box on land, just east of the shoreline; deck runs west over the water
    const px = eastX + 5.5; const pz = midZ - 2;
    pavilionAnchor = [px, pz];
    const PW = 9; const PD = 15; const PH = 3.5; // x-size, z-size, glass height
    const deckTop = 0.16;
    // land deck around pavilion + pier onto water
    statics.add(M.deck, box(PW + 4, deckTop, PD + 4, 2), trs(px, deckTop / 2, pz));
    const pierLen = 14; const pierW = 9; const pierX = eastX - pierLen / 2 + 1.2;
    const pierTop = Math.max(deckTop, waterY + 0.18);
    statics.add(M.deck, box(pierLen + 2.4, 0.18, pierW, 2), trs(pierX, pierTop - 0.09, pz + 1));
    for (let i = 0; i <= 4; i++) for (const side of [-1, 1]) { // posts into the pond
      const x = eastX - i * (pierLen / 4) + 0.8; const z = pz + 1 + side * (pierW / 2 - 0.25);
      statics.add(M.timber, box(0.22, 1.2, 0.22, 1), trs(x, pierTop - 0.7, z));
    }
    // pier railing (steel posts + timber handrail) on the three water sides
    const railY = pierTop + 1.0;
    const railRuns: Array<[number, number, number, number]> = [
      [eastX - pierLen + 0.1, pz + 1 - pierW / 2, eastX - pierLen + 0.1, pz + 1 + pierW / 2],
      [eastX - pierLen + 0.1, pz + 1 - pierW / 2, eastX - 0.5, pz + 1 - pierW / 2],
      [eastX - pierLen + 0.1, pz + 1 + pierW / 2, eastX - 0.5, pz + 1 + pierW / 2],
    ];
    for (const [x0, z0, x1, z1] of railRuns) {
      const len = Math.hypot(x1 - x0, z1 - z0); const yaw = yawFor(x1 - x0, z1 - z0);
      statics.add(M.timber, box(len, 0.07, 0.12, 1), trs((x0 + x1) / 2, railY, (z0 + z1) / 2, yaw));
      statics.add(M.steel, box(len, 0.025, 0.025, 1), trs((x0 + x1) / 2, railY - 0.45, (z0 + z1) / 2, yaw));
      const n = Math.max(2, Math.round(len / 1.6));
      for (let i = 0; i <= n; i++) {
        const t = i / n; statics.add(M.steel, box(0.045, 1.0, 0.045, 1), trs(x0 + (x1 - x0) * t, pierTop + 0.5, z0 + (z1 - z0) * t));
      }
    }
    // glass pavilion: floor, glass skin, slim mullions, deep timber roof with overhang
    statics.add(M.timber, box(PW, 0.12, PD, 2), trs(px, deckTop + 0.06, pz));
    const y0 = deckTop + 0.12;
    statics.add(M.glass, box(0.03, PH, PD - 0.2, 4), trs(px - PW / 2, y0 + PH / 2, pz), false);
    statics.add(M.glass, box(PW - 0.2, PH, 0.03, 4), trs(px, y0 + PH / 2, pz - PD / 2), false);
    statics.add(M.glass, box(PW - 0.2, PH, 0.03, 4), trs(px, y0 + PH / 2, pz + PD / 2), false);
    // east (land) façade: vertical larch fins over a warm-lit back wall, with an entrance gap
    statics.add(M.interior, box(0.12, PH, PD - 1.2, 2), trs(px + PW / 2 - 0.5, y0 + PH / 2, pz));
    for (let i = 0; i < 26; i++) {
      const z = pz - PD / 2 + 0.3 + i * ((PD - 0.6) / 25);
      if (Math.abs(z - pz) < 1.1) continue; // door
      statics.add(M.timber, box(0.32, PH, 0.07, 1), trs(px + PW / 2, y0 + PH / 2, z));
    }
    for (let i = 0; i <= 10; i++) {
      const z = pz - PD / 2 + i * (PD / 10);
      statics.add(M.anthracite, box(0.08, PH, 0.08, 1), trs(px - PW / 2, y0 + PH / 2, z));
    }
    for (let i = 0; i <= 6; i++) {
      const x = px - PW / 2 + i * (PW / 6);
      statics.add(M.anthracite, box(0.08, PH, 0.08, 1), trs(x, y0 + PH / 2, pz - PD / 2));
      statics.add(M.anthracite, box(0.08, PH, 0.08, 1), trs(x, y0 + PH / 2, pz + PD / 2));
    }
    const roofY = y0 + PH + 0.22;
    statics.add(M.timber, box(PW + 3.2, 0.44, PD + 2.6, 2), trs(px - 0.6, roofY, pz));
    statics.add(M.anthracite, box(PW + 3.3, 0.12, PD + 2.7, 2), trs(px - 0.6, roofY + 0.27, pz));
    // warm recessed downlight strips under the soffit + pendant globes inside
    for (let i = 0; i < 5; i++) statics.add(M.warmGlow, box(0.14, 0.03, PD - 1.5, 1), trs(px - PW / 2 + 1 + i * 1.7, roofY - 0.235, pz), false);
    statics.add(M.warmGlow, box(0.1, 0.03, PD + 1.8, 1), trs(px - PW / 2 - 1.4, roofY - 0.235, pz), false);
    for (let i = 0; i < 6; i++) {
      const g = new THREE.SphereGeometry(0.17, 12, 8);
      statics.add(M.warmGlow, g, trs(px - 1.6 + (i % 2) * 2.4, roofY - 1.2, pz - 5 + Math.floor(i / 2) * 5), false);
      statics.add(M.anthracite, box(0.012, 0.95, 0.012, 1), trs(px - 1.6 + (i % 2) * 2.4, roofY - 0.7, pz - 5 + Math.floor(i / 2) * 5), false);
    }
    // café interior: long bar counter, tables, stools
    statics.add(M.timber, box(1.0, 1.05, PD - 4, 1), trs(px + PW / 2 - 1.8, y0 + 0.525, pz));
    statics.add(M.anthracite, box(1.1, 0.05, PD - 3.8, 1), trs(px + PW / 2 - 1.8, y0 + 1.07, pz));
    for (let i = 0; i < 6; i++) {
      const tx = px - PW / 2 + 1.5 + (i % 2) * 2.6; const tz = pz - 5.4 + Math.floor(i / 2) * 5.2;
      statics.add(M.timber, box(1.1, 0.05, 0.75, 1), trs(tx, y0 + 0.74, tz));
      statics.add(M.anthracite, box(0.06, 0.72, 0.06, 1), trs(tx, y0 + 0.36, tz));
      for (const s of [-1, 1]) statics.add(M.anthracite, box(0.4, 0.45, 0.4, 1), trs(tx, y0 + 0.225, tz + s * 0.7));
    }
    // warm light spilling onto the deck & pier
    for (let i = 0; i < 4; i++) lightPools.push({ m: trs(px - PW / 2 - 1.8, pierTop + 0.012, pz - 5.5 + i * 3.6, 0, 3.8, 3.8, 1, -Math.PI / 2) });
    // lakeside benches on the pier, looking west over the pond
    for (let i = 0; i < 3; i++) addBench(eastX - pierLen + 2.4, pz + 1 - 3 + i * 3, lookYaw(-1, 0), pierTop);
    for (let i = 0; i < 2; i++) addBench(eastX - 5.5 - i * 4.2, pz + 1 - pierW / 2 + 1.0, lookYaw(0, -1), pierTop);
    // pavilion is solid; the pier is walkable
    addCollider(px - PW / 2, px + PW / 2, 0, roofY + 0.33, pz - PD / 2, pz + PD / 2);
    field.reserve(px, pz, 11);
    field.reserve(pierX, pz + 1, 9);
    // shoreline reeds around the pond edge (in the shallows), avoiding the pier
    const poly = pond.polygon;
    let perim = 0; const segLens: number[] = [];
    for (let i = 0; i < poly.length; i++) { const a = poly[i]; const b = poly[(i + 1) % poly.length]; const l = Math.hypot(b[0] - a[0], b[1] - a[1]); segLens.push(l); perim += l; }
    const reedCount = Math.min(70, Math.floor(perim / 3.2));
    for (let k = 0; k < reedCount; k++) {
      let d = (k / reedCount) * perim + rand() * 2;
      let i = 0; while (i < segLens.length - 1 && d > segLens[i]) { d -= segLens[i]; i++; }
      const a = poly[i]; const b = poly[(i + 1) % poly.length]; const t = d / (segLens[i] || 1);
      const ex = a[0] + (b[0] - a[0]) * t; const ez = a[1] + (b[1] - a[1]) * t;
      // nudge inward (toward polygon centroid) so reeds stand in the shallows
      const cx = xs.reduce((s, v) => s + v, 0) / xs.length; const cz = zs.reduce((s, v) => s + v, 0) / zs.length;
      const dl = Math.hypot(cx - ex, cz - ez) || 1; const inset = 0.6 + rand() * 1.6;
      const rx = ex + ((cx - ex) / dl) * inset; const rz = ez + ((cz - ez) / dl) * inset;
      if (Math.abs(rz - (pz + 1)) < pierW / 2 + 1.5 && rx > eastX - pierLen - 1.5) continue;
      if (rand() < 0.22) continue; // natural gaps
      const s = 0.8 + rand() * 0.6;
      reeds.push({ m: trs(rx, waterY - 0.05, rz, rand() * 6, s, s * (0.85 + rand() * 0.4), s) });
    }
  }

  // ════════════════════════════════════════════ 2. Tram: track, catenary, "JKU / Universität" stop, Cityrunner
  {
    // rails along the whole Altenberger Straße
    for (let i = 1; i < ALTENBERGER.length; i++) {
      const a = ALTENBERGER[i - 1]; const b = ALTENBERGER[i];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 0.2) continue;
      const yaw = yawFor(b[0] - a[0], b[1] - a[1]);
      const mx = (a[0] + b[0]) / 2; const mz = (a[1] + b[1]) / 2;
      for (const off of [-0.72, 0.72]) {
        const ox = -Math.sin(yaw) * off; const oz = -Math.cos(yaw) * off;
        statics.add(M.steel, box(len + 0.25, 0.05, 0.075, 1), trs(mx + ox, 0.025, mz + oz, yaw), false, false);
      }
    }
    // catenary: side masts with cantilever arms every ~34 m, contact wire at 5.8 m
    let acc = 0; let nextMast = 6; let mastSide = 1;
    for (let i = 1; i < ALTENBERGER.length; i++) {
      const a = ALTENBERGER[i - 1]; const b = ALTENBERGER[i];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 0.2) continue;
      const yaw = yawFor(b[0] - a[0], b[1] - a[1]);
      statics.add(M.anthracite, box(len + 0.4, 0.035, 0.035, 1), trs((a[0] + b[0]) / 2, 5.8, (a[1] + b[1]) / 2, yaw), false, false);
      statics.add(M.anthracite, box(len + 0.4, 0.025, 0.025, 1), trs((a[0] + b[0]) / 2, 6.55, (a[1] + b[1]) / 2, yaw), false, false);
      while (nextMast <= acc + len) {
        const t = (nextMast - acc) / len;
        const cx = a[0] + (b[0] - a[0]) * t; const cz = a[1] + (b[1] - a[1]) * t;
        const nx = -Math.sin(yaw) * mastSide; const nz = -Math.cos(yaw) * mastSide;
        const mx = cx + nx * 4.4; const mz = cz + nz * 4.4;
        if (field.buildingDist(mx, mz, 3) >= 1.5 && !field.inWater(mx, mz)) {
          statics.add(M.anthracite, new THREE.CylinderGeometry(0.11, 0.16, 7.2, 10), trs(mx, 3.6, mz));
          statics.add(M.concrete, new THREE.CylinderGeometry(0.32, 0.36, 0.35, 10), trs(mx, 0.175, mz));
          const armLen = 4.5; const ayaw = yawFor(-nx, -nz);
          statics.add(M.anthracite, box(armLen, 0.07, 0.07, 1), trs(mx - nx * armLen / 2, 6.6, mz - nz * armLen / 2, ayaw));
          statics.add(M.anthracite, box(armLen * 0.95, 0.05, 0.05, 1), trs(mx - nx * armLen / 2, 6.05, mz - nz * armLen / 2, ayaw, 1, 1, 1, 0, 0.12));
          statics.add(M.anthracite, box(0.04, 0.8, 0.04, 1), trs(cx, 6.2, cz));
          addCollider(mx - 0.18, mx + 0.18, 0, 7.2, mz - 0.18, mz + 0.18);
          field.reserve(mx, mz, 1.2);
          mastSide = -mastSide;
        }
        nextMast += 34;
      }
      acc += len;
    }

    // stop geometry: paved track slab only along the stop (elsewhere the rails run on grass/asphalt from the ground layer)
    {
      const len = Math.hypot(TRAM_STOP_B[0] - TRAM_STOP_A[0], TRAM_STOP_B[1] - TRAM_STOP_A[1]);
      statics.add(M.trackBed, box(len, 0.012, 3.0, 2), trs((TRAM_STOP_A[0] + TRAM_STOP_B[0]) / 2, 0.006, (TRAM_STOP_A[1] + TRAM_STOP_B[1]) / 2, yawFor(TRAM_STOP_B[0] - TRAM_STOP_A[0], TRAM_STOP_B[1] - TRAM_STOP_A[1])), false, true);
    }
    const dx = TRAM_STOP_B[0] - TRAM_STOP_A[0]; const dz = TRAM_STOP_B[1] - TRAM_STOP_A[1];
    const stretch = Math.hypot(dx, dz);
    const yaw = yawFor(dx, dz);
    const ux = dx / stretch; const uz = dz / stretch;
    // pick the platform side facing the campus (towards Learning Center / Mensa)
    let nx = -uz; let nz = ux;
    const lc = nav.landmarks.find((l) => /learning/i.test(l.name)) ?? { x: 35, z: 91 };
    const cx = (TRAM_STOP_A[0] + TRAM_STOP_B[0]) / 2; const cz = (TRAM_STOP_A[1] + TRAM_STOP_B[1]) / 2;
    if ((lc.x - cx) * nx + (lc.z - cz) * nz < 0) { nx = -nx; nz = -nz; }
    const sideYaw = yawFor(nx, nz); // local +X → platform normal
    // platform slab (low curb so the walk-on stays smooth)
    const platW = 3.4; const platL = 38;
    const pcx = cx + nx * (1.6 + platW / 2); const pcz = cz + nz * (1.6 + platW / 2);
    statics.add(M.concrete, box(platL, 0.14, platW, 2), trs(pcx, 0.07, pcz, yaw));
    statics.add(M.steel, box(platL, 0.02, 0.12, 1), trs(cx + nx * 1.66, 0.145, cz + nz * 1.66, yaw), false);
    statics.add(std('tactile', { color: '#e5d9a8', roughness: 0.8 }), box(platL - 1, 0.01, 0.35, 1), trs(cx + nx * 2.2, 0.145, cz + nz * 2.2, yaw), false);
    field.reserve(pcx, pcz, 6); field.reserve(pcx + ux * 12, pcz + uz * 12, 6); field.reserve(pcx - ux * 12, pcz - uz * 12, 6);

    // shelter: brushed-steel frame, glass back & sides, glass canopy, red/white header with name
    const SL = 8.2; const SD = 1.9; const SH = 2.75;
    const scx = cx + nx * (1.6 + platW - 0.35 - SD / 2) + ux * 3; const scz = cz + nz * (1.6 + platW - 0.35 - SD / 2) + uz * 3;
    const local = (lx: number, ly: number, lz: number) => new THREE.Vector3(scx + ux * lx + nx * lz, ly, scz + uz * lx + nz * lz);
    const sAdd = (mat: THREE.Material, g: THREE.BufferGeometry, lx: number, ly: number, lz: number, cast = true) => {
      const p = local(lx, ly, lz); statics.add(mat, g, trs(p.x, p.y, p.z, yaw), cast);
    };
    for (const lx of [-SL / 2 + 0.1, 0, SL / 2 - 0.1]) sAdd(M.steel, box(0.1, SH, 0.1, 1), lx, SH / 2 + 0.14, SD / 2 - 0.08);
    for (const lx of [-SL / 2 + 0.1, SL / 2 - 0.1]) sAdd(M.steel, box(0.08, SH, 0.08, 1), lx, SH / 2 + 0.14, -SD / 2 + 0.25);
    sAdd(M.glass, box(SL - 0.2, SH - 0.35, 0.025, 4), 0, (SH - 0.35) / 2 + 0.3, SD / 2 - 0.08, false);
    for (const lx of [-SL / 2 + 0.1, SL / 2 - 0.1]) sAdd(M.glass, box(0.025, SH - 0.35, SD - 0.4, 4), lx, (SH - 0.35) / 2 + 0.3, 0.1, false);
    sAdd(M.glass, box(SL + 0.4, 0.04, SD + 0.5, 4), 0, SH + 0.2, -0.05, false);
    sAdd(M.steel, box(SL + 0.5, 0.12, 0.08, 1), 0, SH + 0.16, SD / 2 + 0.2);
    sAdd(M.steel, box(SL + 0.5, 0.12, 0.08, 1), 0, SH + 0.16, -SD / 2 - 0.3);
    for (const lx of [-SL / 2 - 0.2, SL / 2 + 0.2]) sAdd(M.steel, box(0.08, 0.12, SD + 0.5, 1), lx, SH + 0.16, -0.05);
    // header bar (front fascia) facing the track; the atlas strip carries the stop name
    sAdd(M.white, box(SL + 0.5, 0.42, 0.12, 1), 0, SH + 0.47, -SD / 2 - 0.3);
    {
      const p = local(0, SH + 0.47, -SD / 2 - 0.365);
      statics.add(signMat, plane(SL + 0.4, 0.36, HEADER_RECT), trs(p.x, p.y, p.z, faceYaw(-nx, -nz)), false);
      const q = local(0, SH + 0.47, -SD / 2 - 0.235);
      statics.add(signMat, plane(SL + 0.4, 0.36, HEADER_RECT), trs(q.x, q.y, q.z, faceYaw(nx, nz)), false);
    }
    // illuminated timetable / map panel on the back glass (lit side faces the platform)
    {
      sAdd(M.anthracite, box(1.3, 1.9, 0.08, 1), -2.2, 1.4, SD / 2 - 0.14);
      const p = local(-2.2, 1.45, SD / 2 - 0.185);
      const g = new THREE.PlaneGeometry(1.15, 1.6);
      const uv = g.getAttribute('uv') as THREE.BufferAttribute;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i), 0.75 * uv.getY(i)); // lower 3/4 = timetable
      statics.add(screenMat, g, trs(p.x, p.y, p.z, faceYaw(-nx, -nz)), false);
    }
    // bench inside the shelter + "H" pole at the platform end
    { const bp = local(1.4, 0, SD / 2 - 0.55); benches.push({ m: trs(bp.x, 0.14, bp.z, lookYaw(-nx, -nz)) }); }
    {
      const hp = local(SL / 2 + 3.2, 0, -0.2);
      statics.add(M.steel, new THREE.CylinderGeometry(0.045, 0.05, 3.1, 10), trs(hp.x, 1.69, hp.z));
      // round "H" disc readable from both approach directions along the track
      statics.add(signMat, plane(0.62, 0.62, H_SIGN_RECT), trs(hp.x + ux * 0.03, 2.85, hp.z + uz * 0.03, faceYaw(ux, uz)), false);
      statics.add(signMat, plane(0.62, 0.62, H_SIGN_RECT), trs(hp.x - ux * 0.03, 2.85, hp.z - uz * 0.03, faceYaw(-ux, -uz)), false);
      statics.add(M.anthracite, box(1.06, 0.56, 0.04, 1), trs(hp.x + nx * 0.07, 1.75, hp.z + nz * 0.07, faceYaw(nx, nz)));
      statics.add(signMat, plane(1.0, 0.5, INFO_RECT), trs(hp.x + nx * 0.095, 1.75, hp.z + nz * 0.095, faceYaw(nx, nz)), false);
      addCollider(hp.x - 0.08, hp.x + 0.08, 0, 3.2, hp.z - 0.08, hp.z + 0.08);
    }
    // shelter back panel is hard cover
    { const p = local(0, 0, SD / 2 - 0.08); addOrientedCollider(p.x, p.z, yaw, SL, 0.2, 0, SH + 0.3, 4); }
    // platform lighting & a bench pair
    for (const t of [-14, 14]) addLamp(pcx + ux * t + nx * 1.0, pcz + uz * t + nz * 1.0, sideYaw + Math.PI);
    addBench(pcx - ux * 7 + nx * 0.8, pcz - uz * 7 + nz * 0.8, lookYaw(-nx, -nz), 0.14);

    // ── articulated Cityrunner-style tram, parked at the stop (local +X = direction of travel)
    // parked tram is baked straight into the shared per-material batches (no extra draw calls)
    const tcx = cx + ux * 1.5; const tcz = cz + uz * 1.5;
    const tramWorld = trs(tcx, 0.05, tcz, yaw);
    const tram = { add: (mat: THREE.Material, g: THREE.BufferGeometry, m: THREE.Matrix4, cast = true) => statics.add(mat, g, tramWorld.clone().multiply(m), cast) };
    const tramParts = (mat: THREE.Material, g: THREE.BufferGeometry, lx: number, ly: number, lz: number, ryaw = 0, cast = true) =>
      tram.add(mat, g, trs(lx, ly, lz, ryaw), cast);
    const W = 2.3; const sections = [9.4, 6.6, 6.6, 9.4]; const gap = 0.7;
    const total = sections.reduce((s, v) => s + v, 0) + gap * (sections.length - 1);
    let x = -total / 2;
    const bodyBottom = 0.38; const beltTop = 1.08; const winTop = 2.55; const roof = 3.2;
    sections.forEach((L, si) => {
      const mx = x + L / 2;
      const isFront = si === 0; const isBack = si === sections.length - 1;
      const bodyL = L - (isFront || isBack ? 1.4 : 0);
      const bx = isFront ? mx + 0.7 : isBack ? mx - 0.7 : mx;
      tramParts(M.red, box(bodyL, beltTop - bodyBottom, W, 1), bx, (bodyBottom + beltTop) / 2, 0);
      tramParts(M.white, box(bodyL, roof - beltTop, W, 1), bx, (beltTop + roof) / 2, 0);
      tramParts(M.tramGlass, box(bodyL - 0.2, winTop - 1.25, W + 0.02, 1), bx, (1.25 + winTop) / 2, 0);
      // window pillars
      const nPill = Math.max(2, Math.round(bodyL / 1.55));
      for (let p = 0; p <= nPill; p++) tramParts(M.white, box(0.12, winTop - 1.25, W + 0.04, 1), bx - bodyL / 2 + 0.1 + p * ((bodyL - 0.2) / nPill), (1.25 + winTop) / 2, 0);
      // red roof-line stripe + roof equipment
      tramParts(M.red, box(bodyL, 0.12, W + 0.01, 1), bx, roof - 0.3, 0);
      tramParts(M.white, box(bodyL - 0.3, 0.1, W - 0.2, 1), bx, roof + 0.05, 0);
      if (si === 1 || si === 2) tramParts(M.steel, box(2.6, 0.38, 1.6, 1), bx, roof + 0.29, 0);
      // doors: two double doors on each side, glazed with red frames
      const doorXs = isFront ? [bx - 1.5] : isBack ? [bx + 1.5] : [bx];
      for (const dxd of doorXs) for (const s of [-1, 1]) {
        tramParts(M.red, box(1.36, 2.2, 0.03, 1), dxd, 1.5, s * (W / 2 + 0.02));
        tramParts(M.tramGlass, box(0.58, 1.9, 0.04, 1), dxd - 0.31, 1.55, s * (W / 2 + 0.025));
        tramParts(M.tramGlass, box(0.58, 1.9, 0.04, 1), dxd + 0.31, 1.55, s * (W / 2 + 0.025));
      }
      // bogie with wheels under long sections
      if (si === 0 || si === 3 || si === 1) {
        tramParts(M.rubber, box(2.4, 0.34, W - 0.3, 1), bx, 0.22, 0);
        for (const wx of [-0.75, 0.75]) for (const s of [-1, 1]) {
          const wh = new THREE.CylinderGeometry(0.34, 0.34, 0.1, 14); wh.rotateX(Math.PI / 2);
          tramParts(M.steel, wh, bx + wx, 0.34, s * 0.72);
        }
      }
      // sloped nose cab at the two ends
      if (isFront || isBack) {
        const dir = isFront ? -1 : 1;
        const shape = new THREE.Shape();
        shape.moveTo(0, bodyBottom); shape.lineTo(0.9, bodyBottom); shape.lineTo(1.4, 0.95);
        shape.lineTo(1.32, 1.3); shape.lineTo(0.92, 2.75); shape.lineTo(0.5, roof); shape.lineTo(0, roof); shape.closePath();
        const nose = new THREE.ExtrudeGeometry(shape, { depth: W, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 2, steps: 1 });
        nose.translate(0, 0, -W / 2);
        const noseX = isFront ? x + 1.4 : x + L - 1.4;
        tram.add(M.white, nose, trs(noseX, 0, 0, isFront ? Math.PI : 0));
        // red lower nose wrap + black windscreen + headlights + LED destination
        const tip = noseX + dir * 0.0;
        tramParts(M.red, box(1.25, 0.6, W + 0.03, 1), tip + dir * 0.62, 0.68, 0);
        const ws = box(0.04, 1.45, W - 0.2, 1);
        tram.add(M.tramGlass, ws, trs(tip + dir * 1.13, 2.03, 0, 0, 1, 1, 1, 0, dir * 0.27));
        for (const s of [-1, 1]) tramParts(M.warmGlow, box(0.05, 0.1, 0.32, 1), tip + dir * 1.41, 0.95, s * 0.78, 0, false);
        const led = new THREE.PlaneGeometry(1.5, 0.24);
        const uv = led.getAttribute('uv') as THREE.BufferAttribute;
        for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i), 0.75 + 0.25 * uv.getY(i));
        tram.add(screenMat, led, trs(tip + dir * 0.78, 2.98, 0, isFront ? -Math.PI / 2 : Math.PI / 2, 1, 1, 1, 0, 0), false);
        // side LED (route number) behind the cab door
      }
      x += L;
      if (si < sections.length - 1) {
        tramParts(M.rubber, box(gap + 0.1, 2.6, W - 0.2, 1), x + gap / 2, 1.75, 0);
        x += gap;
      }
    });
    // pantograph on section 2 rising to the contact wire
    {
      const px = -total / 2 + sections[0] + gap + sections[1] / 2;
      tramParts(M.anthracite, box(0.9, 0.08, 1.1, 1), px, roof + 0.5, 0);
      const armA = box(0.05, 1.6, 0.05, 1); tram.add(M.anthracite, armA, trs(px - 0.35, roof + 1.2, 0, 0, 1, 1, 1, 0, -0.62));
      const armB = box(0.05, 1.6, 0.05, 1); tram.add(M.anthracite, armB, trs(px - 0.35, roof + 2.35, 0, 0, 1, 1, 1, 0, 0.62));
      tramParts(M.steel, box(0.12, 0.05, 1.6, 1), px - 0.02, 5.77, 0);
    }
    addOrientedCollider(tcx, tcz, yaw, total + 1.6, W + 0.1, 0, roof + 0.4, 9);
    field.reserve(tcx, tcz, 10); field.reserve(tcx + ux * 12, tcz + uz * 12, 7); field.reserve(tcx - ux * 12, tcz - uz * 12, 7);
  }

  // ════════════════════════════════════════════ 3. Wayfinding steles
  const lm = (re: RegExp) => nav.landmarks.find((l) => re.test(l.name));
  const spLand = nav.landmarks.filter((l) => /science park/i.test(l.name));
  const spCentre: Vec2 = spLand.length ? [spLand.reduce((s, l) => s + l.x, 0) / spLand.length, spLand.reduce((s, l) => s + l.z, 0) / spLand.length] : [196, 0];
  const destinations: Destination[] = [
    { label: 'SCIENCE PARK', x: spCentre[0], z: spCentre[1] },
    ...([['KEPLER', /kepler/i], ['TNF TURM', /tnf/i], ['MENSA', /mensa/i], ['BIBLIOTHEK', /learning|library/i]] as Array<[string, RegExp]>)
      .map(([label, re]) => { const l = lm(re); return l ? { label, x: l.x, z: l.z } : null; })
      .filter((d): d is Destination => !!d),
    { label: 'TEICHWERK', x: pavilionAnchor[0], z: pavilionAnchor[1] },
    { label: 'STRASSENBAHN', x: (TRAM_STOP_A[0] + TRAM_STOP_B[0]) / 2, z: (TRAM_STOP_A[1] + TRAM_STOP_B[1]) / 2 },
  ];
  const steleDefs: Array<{ key: string; title: string[]; subtitle: string; at: Vec2; dest: string }> = [];
  const sp1 = lm(/science park 1/i);
  steleDefs.push({ key: 'sp', title: ['SCIENCE', 'PARK 1–5'], subtitle: 'Mechatronik · LIT · IT', at: sp1 ? [sp1.x - 30, sp1.z - 6] : [100, 10], dest: 'SCIENCE PARK' });
  const kep = lm(/kepler/i); if (kep) steleDefs.push({ key: 'kepler', title: ['KEPLER', 'GEBÄUDE'], subtitle: 'Hörsäle · Audimax', at: [kep.x + 6, kep.z + 4], dest: 'KEPLER' });
  const tnf = lm(/tnf/i); if (tnf) steleDefs.push({ key: 'tnf', title: ['TNF TURM'], subtitle: 'Technik & Naturwiss.', at: [tnf.x + 10, tnf.z + 6], dest: 'TNF TURM' });
  const mensa = lm(/mensa/i); if (mensa) steleDefs.push({ key: 'mensa', title: ['MENSA'], subtitle: 'Mittagstisch · Café', at: [mensa.x - 18, mensa.z - 20], dest: 'MENSA' });
  steleDefs.push({ key: 'teich', title: ['JKU TEICH'], subtitle: 'Teichwerk · Café', at: [pavilionAnchor[0] + 10, pavilionAnchor[1] + 10], dest: 'TEICHWERK' });
  const lib = lm(/learning|library/i); if (lib) steleDefs.push({ key: 'lc', title: ['LEARNING', 'CENTER'], subtitle: 'Bibliothek · Lernzonen', at: [lib.x - 2, lib.z - 22], dest: 'BIBLIOTHEK' });

  const steleSpecs: SteleSpec[] = [];
  for (const def of steleDefs) {
    const spot = field.findNear(def.at[0], def.at[1], { building: 3, water: 2, road: 4.5, spawn: 3, loot: 2, poi: 3, spacing: 1.5 }, 30, 1.5);
    if (!spot) continue;
    const target = destinations.find((d) => d.label === def.dest);
    // face the open approach: front normal points away from the landmark it names
    const ax = spot[0] - (target?.x ?? spot[0] - 1); const az = spot[1] - (target?.z ?? spot[1]);
    const faceYaw = Math.atan2(ax, az); // local +Z (front) → (ax, az)
    steleSpecs.push({ key: def.key, title: def.title, subtitle: def.subtitle, x: spot[0], z: spot[1], yaw: faceYaw });
    field.reserve(spot[0], spot[1], 2.5);
  }
  const drawAtlas = () => {
    const ctx = atlas.ctx;
    ctx.clearRect(0, 0, ATLAS_W, ATLAS_H);
    steleSpecs.forEach((s, i) => {
      const dests = destinations
        .filter((d) => !s.title.join(' ').toUpperCase().includes(d.label.split(' ')[0]) && !(s.key === 'teich' && d.label === 'TEICHWERK') && !(s.key === 'lc' && d.label === 'BIBLIOTHEK'))
        .sort((a, b) => Math.hypot(a.x - s.x, a.z - s.z) - Math.hypot(b.x - s.x, b.z - s.z))
        .slice(0, 6);
      for (const face of [0, 1] as const) {
        const cell = i * 2 + face;
        drawSteleFace(ctx, (cell % 8) * CELL_W, Math.floor(cell / 8) * CELL_H, s, s.yaw + face * Math.PI, dests);
      }
    });
    drawHeaderStrip(ctx); drawHSign(ctx); drawInfoPanel(ctx);
    atlasTex.needsUpdate = true;
  };
  drawAtlas();
  steleSpecs.forEach((s, i) => {
    statics.add(M.concrete, box(1.0, 0.12, 0.45, 1), trs(s.x, 0.06, s.z, s.yaw));
    statics.add(M.anthracite, box(0.8, 2.45, 0.22, 1), trs(s.x, 0.12 + 1.225, s.z, s.yaw));
    statics.add(M.teal, box(0.82, 0.06, 0.24, 1), trs(s.x, 2.6, s.z, s.yaw));
    const fx = Math.sin(s.yaw); const fz = Math.cos(s.yaw);
    statics.add(signMat, plane(0.75, 2.25, cellRect(i * 2)), trs(s.x + fx * 0.113, 1.38, s.z + fz * 0.113, s.yaw), false);
    statics.add(signMat, plane(0.75, 2.25, cellRect(i * 2 + 1)), trs(s.x - fx * 0.113, 1.38, s.z - fz * 0.113, s.yaw + Math.PI), false);
    const hx = Math.abs(Math.cos(s.yaw)) * 0.4 + Math.abs(Math.sin(s.yaw)) * 0.11;
    const hz = Math.abs(Math.sin(s.yaw)) * 0.4 + Math.abs(Math.cos(s.yaw)) * 0.11;
    addCollider(s.x - hx, s.x + hx, 0, 2.65, s.z - hz, s.z + hz);
  });

  // ════════════════════════════════════════════ 4. Street lamps along Altenberger Straße
  {
    let acc = 0; let next = 12; let side = 1;
    for (let i = 1; i < ALTENBERGER.length; i++) {
      const a = ALTENBERGER[i - 1]; const b = ALTENBERGER[i];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 0.2) { acc += len; continue; }
      const yaw = yawFor(b[0] - a[0], b[1] - a[1]);
      while (next <= acc + len) {
        const t = (next - acc) / len;
        const cx = a[0] + (b[0] - a[0]) * t; const cz = a[1] + (b[1] - a[1]) * t;
        const nx = -Math.sin(yaw) * side; const nz = -Math.cos(yaw) * side;
        const lx = cx + nx * 5.6; const lz = cz + nz * 5.6;
        if (field.isFree(lx, lz, { building: 1.5, water: 1, spawn: 2.5, loot: 1.5, poi: 2, spacing: 1.5 })) addLamp(lx, lz, yawFor(-nx, -nz));
        side = -side; next += 23;
      }
      acc += len;
    }
  }

  // ════════════════════════════════════════════ 5. Pond promenade + plaza furniture
  if (pond) {
    const xs = pond.polygon.map((p) => p[0]); const zs = pond.polygon.map((p) => p[1]);
    const minX = Math.min(...xs); const maxX = Math.max(...xs); const maxZ = Math.max(...zs); const minZ = Math.min(...zs);
    // south promenade (z > pond): lamps + benches facing the water (north)
    for (let x = minX + 6; x < maxX - 4; x += 14) {
      const lz = maxZ + 4.2;
      if (field.isFree(x, lz, { building: 2, spawn: 3, loot: 1.5, poi: 2.5, spacing: 0.5 })) addLamp(x, lz, Math.PI / 2);
      const bx = x + 7; const bz = maxZ + 2.6;
      if (bx < maxX - 2 && field.isFree(bx, bz, { building: 2, spawn: 3, loot: 1.8, poi: 2.5, spacing: 0.5 })) addBench(bx, bz, 0);
    }
    // north shore benches facing south
    for (let x = minX + 8; x < maxX - 6; x += 16) {
      const bz = minZ - 2.6;
      if (field.isFree(x, bz, { building: 2, spawn: 3, loot: 1.8, poi: 2.5, spacing: 0.5 })) addBench(x, bz, Math.PI);
    }
  }

  // ════════════════════════════════════════════ 6. Tactical cover clusters (walls 1.15 m, planters, benches, lamps)
  type Piece = { kind: 'wall' | 'planter' | 'bench' | 'lamp'; x: number; z: number; rot: 0 | 1 };
  const patterns: Piece[][] = [
    // staggered pair + planters (classic peek lane)
    [{ kind: 'wall', x: -3.5, z: -2.5, rot: 0 }, { kind: 'wall', x: 3.5, z: 2.5, rot: 0 }, { kind: 'planter', x: 0, z: 0, rot: 1 }, { kind: 'bench', x: -3.5, z: -1.4, rot: 0 }],
    // L-corner with a planter end-cap
    [{ kind: 'wall', x: 0, z: 0, rot: 0 }, { kind: 'wall', x: -2.0, z: 2.0, rot: 1 }, { kind: 'planter', x: 3.2, z: 2.4, rot: 0 }, { kind: 'lamp', x: 4.5, z: -1.6, rot: 0 }],
    // zig-zag seating terrace
    [{ kind: 'wall', x: -4, z: 0, rot: 0 }, { kind: 'wall', x: 0, z: 3, rot: 0 }, { kind: 'wall', x: 4, z: 0, rot: 0 }, { kind: 'planter', x: 0, z: -2.4, rot: 0 }],
    // planter avenue
    [{ kind: 'planter', x: -4.5, z: 0, rot: 0 }, { kind: 'planter', x: 0, z: 0, rot: 0 }, { kind: 'planter', x: 4.5, z: 0, rot: 0 }, { kind: 'bench', x: -2.25, z: 1.2, rot: 0 }, { kind: 'bench', x: 2.25, z: 1.2, rot: 0 }],
    // U-shaped seating nook
    [{ kind: 'wall', x: 0, z: -1.6, rot: 0 }, { kind: 'wall', x: -2.2, z: 0.4, rot: 1 }, { kind: 'wall', x: 2.2, z: 0.4, rot: 1 }, { kind: 'bench', x: 0, z: 0.2, rot: 0 }, { kind: 'lamp', x: 0, z: 3.2, rot: 0 }],
  ];
  const WALL_L = 3.6; const WALL_T = 0.45; const WALL_H = 1.15;
  const PLANTER_L = 2.4; const PLANTER_W = 1.2; const PLANTER_H = 0.78;
  const pieceFree = (p: Piece, x: number, z: number): boolean => {
    const r = p.kind === 'wall' ? 2.0 : p.kind === 'planter' ? 1.4 : 1.1;
    if (!field.isFree(x, z, { building: 2.6, water: 1.5, road: 5.0, spawn: 4.5, loot: 2.2, poi: 3.5, spacing: r })) return false;
    if (p.kind === 'wall' || p.kind === 'planter') { // check wall ends too
      const half = (p.kind === 'wall' ? WALL_L : PLANTER_L) / 2;
      const ex = p.rot ? 0 : half; const ez = p.rot ? half : 0;
      return field.isFree(x + ex, z + ez, { building: 2.2, water: 1.2, road: 4.5, spawn: 4, loot: 2, poi: 3 }) && field.isFree(x - ex, z - ez, { building: 2.2, water: 1.2, road: 4.5, spawn: 4, loot: 2, poi: 3 });
    }
    return true;
  };
  const placeCluster = (ax: number, az: number, patternIndex: number, flip: boolean, rotate: boolean): number => {
    let n = 0;
    const pat = patterns[patternIndex % patterns.length];
    const placedHere: Array<{ p: Piece; x: number; z: number }> = [];
    for (const p0 of pat) {
      let lx = flip ? -p0.x : p0.x; let lz = p0.z; let rot = p0.rot;
      if (rotate) { const t = lx; lx = -lz; lz = t; rot = (rot ? 0 : 1) as 0 | 1; }
      const x = ax + lx; const z = az + lz; const p = { ...p0, rot };
      if (!pieceFree(p, x, z)) continue;
      placedHere.push({ p, x, z });
    }
    for (const { p, x, z } of placedHere) {
      const yaw = p.rot ? Math.PI / 2 : 0;
      if (p.kind === 'wall') {
        walls.push({ m: trs(x, 0, z, yaw) });
        const hx = p.rot ? WALL_T / 2 + 0.03 : WALL_L / 2; const hz = p.rot ? WALL_L / 2 : WALL_T / 2 + 0.03;
        addCollider(x - hx, x + hx, 0, WALL_H, z - hz, z + hz);
        field.reserve(x, z, 2.0); n++;
      } else if (p.kind === 'planter') {
        planters.push({ m: trs(x, 0, z, yaw) });
        const hx = p.rot ? PLANTER_W / 2 : PLANTER_L / 2; const hz = p.rot ? PLANTER_L / 2 : PLANTER_W / 2;
        addCollider(x - hx, x + hx, 0, PLANTER_H + 0.55, z - hz, z + hz);
        for (let s = 0; s < 3; s++) {
          const off = (s - 1) * 0.72; const sx = x + (p.rot ? 0 : off); const sz = z + (p.rot ? off : 0);
          const sc = 0.42 + rand() * 0.16;
          shrubs.push({ m: trs(sx, PLANTER_H + 0.12, sz, rand() * 6, sc, sc * 0.9, sc), c: new THREE.Color(['#3E552D', '#4B6436', '#5C7540'][Math.floor(rand() * 3)]) });
        }
        field.reserve(x, z, 1.6); n++;
      } else if (p.kind === 'bench') {
        addBench(x, z, yaw);
      } else {
        addLamp(x, z, yaw + Math.PI / 2);
      }
    }
    return n;
  };
  {
    // anchors: every landmark forecourt first, then a coarse grid over open campus (pseudo-random pattern choice)
    const anchors: Vec2[] = [];
    for (const l of nav.landmarks) {
      for (let k = 0; k < 3; k++) {
        const a = (k / 3) * Math.PI * 2 + rand() * 0.8;
        anchors.push([l.x + Math.cos(a) * (l.radius * 0.55 + 10), l.z + Math.sin(a) * (l.radius * 0.55 + 10)]);
      }
    }
    for (const s of nav.spawnPoints) anchors.push([s.x + (rand() - 0.5) * 22, s.z + (rand() < 0.5 ? -1 : 1) * (9 + rand() * 6)]);
    const b = nav.bounds;
    for (let gx = b.minX + 30; gx < b.maxX - 20; gx += 46) for (let gz = b.minZ + 30; gz < b.maxZ - 20; gz += 46) anchors.push([gx + (rand() - 0.5) * 18, gz + (rand() - 0.5) * 18]);
    let pieces = 0; let pi = 0;
    for (const [ax, az] of anchors) {
      if (pieces > 150) break;
      // only build clusters where there is real open space around the anchor
      const spot = field.findNear(ax, az, { building: 6, water: 4, road: 8, spawn: 6, loot: 3, poi: 4, spacing: 5 }, 10, 2.5);
      if (!spot) continue;
      pieces += placeCluster(spot[0], spot[1], pi++, rand() < 0.5, rand() < 0.5);
    }
  }

  // ════════════════════════════════════════════ 7. Bicycle shelters near Science Park & Kepler
  const bikeShelters: Array<{ x: number; z: number; rot: 0 | 1 }> = [];
  for (const [label, at] of [['sp', sp1 ? [sp1.x - 20, sp1.z + 18] : [110, 30]], ['sp5', [spCentre[0] + 4, spCentre[1] - 70]], ['kepler', kep ? [kep.x - 14, kep.z + 18] : [-46, 50]]] as Array<[string, Vec2]>) {
    void label;
    for (const rot of [0, 1] as const) {
      const spot = field.findNear(at[0], at[1], { building: 3.5, water: 3, road: 5.5, spawn: 5, loot: 2.5, poi: 3, spacing: 5.5 }, 26, 2);
      if (!spot) continue;
      // verify the full 10×3 m footprint
      const half = 5; const ex = rot ? 0 : half; const ez = rot ? half : 0;
      const ok = field.isFree(spot[0] + ex, spot[1] + ez, { building: 2, water: 2, road: 5, spawn: 4, loot: 2 }) && field.isFree(spot[0] - ex, spot[1] - ez, { building: 2, water: 2, road: 5, spawn: 4, loot: 2 });
      if (!ok) continue;
      bikeShelters.push({ x: spot[0], z: spot[1], rot });
      field.reserve(spot[0], spot[1], 6.5);
      break;
    }
  }
  for (const s of bikeShelters) {
    const yaw = s.rot ? Math.PI / 2 : 0;
    const L = 10; const D = 2.8; const H = 2.35;
    const c = Math.cos(yaw); const sn = Math.sin(yaw);
    const at = (lx: number, lz: number): Vec2 => [s.x + lx * c + lz * sn, s.z - lx * sn + lz * c];
    for (let i = 0; i <= 4; i++) {
      const lx = -L / 2 + 0.2 + i * ((L - 0.4) / 4);
      const [bx, bz] = at(lx, D / 2 - 0.1); statics.add(M.anthracite, box(0.09, H, 0.09, 1), trs(bx, H / 2, bz, yaw));
      const [fx, fz] = at(lx, -D / 2 + 0.6); statics.add(M.anthracite, box(0.07, H - 0.25, 0.07, 1), trs(fx, (H - 0.25) / 2, fz, yaw));
    }
    const [rx, rz] = at(0, 0.1);
    statics.add(M.polycarb, box(L + 0.4, 0.03, D + 0.4, 3), trs(rx, H - 0.1, rz, yaw, 1, 1, 1, 0.1), false);
    const [bx, bz] = at(0, D / 2 - 0.1);
    statics.add(M.polycarb, box(L - 0.3, 1.6, 0.02, 3), trs(bx, 1.1, bz, yaw), false);
    statics.add(M.anthracite, box(L + 0.4, 0.14, 0.1, 1), trs(at(0, -D / 2 - 0.05)[0], H - 0.25, at(0, -D / 2 - 0.05)[1], yaw));
    statics.add(M.teal, box(0.6, 0.6, 0.04, 1), trs(at(-L / 2 - 0.2, -D / 2 - 0.05)[0], H - 0.05, at(-L / 2 - 0.2, -D / 2 - 0.05)[1], yaw), false);
    // racks (steel hoops) + parked bikes (≈70 % occupancy)
    for (let i = 0; i < 8; i++) {
      const lx = -L / 2 + 0.85 + i * 1.18;
      const [hx, hz] = at(lx, 0.15);
      const hoop = new THREE.TorusGeometry(0.38, 0.025, 6, 16, Math.PI);
      statics.add(M.steel, hoop, trs(hx, 0.02, hz, yaw + Math.PI / 2));
      if (rand() < 0.72) {
        const [kx, kz] = at(lx + 0.18, 0.15 + (rand() - 0.5) * 0.15);
        bikes.push({ m: trs(kx, 0, kz, yaw + Math.PI / 2 + (rand() - 0.5) * 0.12), c: new THREE.Color(['#2b3a4a', '#7a1f1f', '#d8d4cc', '#1e2326', '#3f5a3a', '#b5772d'][Math.floor(rand() * 6)]) });
      }
    }
    // back panel = cover
    const hxC = s.rot ? 0.12 : L / 2; const hzC = s.rot ? L / 2 : 0.12;
    addCollider(bx - hxC, bx + hxC, 0, 1.9, bz - hzC, bz + hzC);
  }

  // ════════════════════════════════════════════ 8. Trees
  interface TreeSpec { x: number; z: number; kind: 'broad' | 'conifer'; h: number }
  const trees: TreeSpec[] = [];
  const MAX_TREES = 180;
  const tryTree = (x: number, z: number, kind: 'broad' | 'conifer', extra?: Partial<FreeOpts>): boolean => {
    if (trees.length >= MAX_TREES) return false;
    const spacing = kind === 'broad' ? 3.4 : 2.4;
    const o: FreeOpts = { building: kind === 'broad' ? 4.5 : 3.5, water: 3, road: 6.5, spawn: 9, loot: 3.5, poi: 5, spacing, edge: 3, ...extra };
    if (!field.isFree(x, z, o)) return false;
    const h = kind === 'broad' ? 7.5 + rand() * 5.5 : 10 + rand() * 7;
    trees.push({ x, z, kind, h });
    field.reserve(x, z, spacing);
    return true;
  };
  const scatterRing = (cx: number, cz: number, r0: number, r1: number, n: number, kind: 'broad' | 'conifer', attempts = 6) => {
    let placedN = 0;
    for (let i = 0; i < n * attempts && placedN < n; i++) {
      const a = rand() * Math.PI * 2; const r = r0 + Math.sqrt(rand()) * (r1 - r0);
      if (tryTree(cx + Math.cos(a) * r, cz + Math.sin(a) * r, kind)) placedN++;
    }
    return placedN;
  };
  // (a) pond banks: broadleaf ring
  for (const w of nav.waterZones) {
    const poly = w.polygon; if (poly.length < 3) continue;
    let perim = 0; for (let i = 0; i < poly.length; i++) { const p = poly[i]; const q = poly[(i + 1) % poly.length]; perim += Math.hypot(q[0] - p[0], q[1] - p[1]); }
    const count = Math.min(46, Math.floor(perim / 6));
    const cx = poly.reduce((s, p) => s + p[0], 0) / poly.length; const cz = poly.reduce((s, p) => s + p[1], 0) / poly.length;
    for (let k = 0; k < count * 4 && count > 0; k++) {
      const i = Math.floor(rand() * poly.length); const p = poly[i]; const q = poly[(i + 1) % poly.length]; const t = rand();
      const ex = p[0] + (q[0] - p[0]) * t; const ez = p[1] + (q[1] - p[1]) * t;
      const dl = Math.hypot(ex - cx, ez - cz) || 1; const out = 5 + rand() * 12;
      tryTree(ex + ((ex - cx) / dl) * out, ez + ((ez - cz) / dl) * out, 'broad');
    }
  }
  // (b) Kepler park, Mensa / Learning Center lawns, TNF forecourt
  if (kep) scatterRing(kep.x, kep.z, 8, 46, 34, 'broad');
  if (mensa) scatterRing(mensa.x, mensa.z, 14, 44, 16, 'broad');
  if (lib) scatterRing(lib.x, lib.z, 14, 40, 14, 'broad');
  if (tnf) scatterRing(tnf.x, tnf.z, 14, 42, 14, 'broad');
  // (c) Altenberger Straße avenue trees, both sides
  {
    let acc = 0; let next = 8;
    for (let i = 1; i < ALTENBERGER.length; i++) {
      const a = ALTENBERGER[i - 1]; const b = ALTENBERGER[i];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const yaw = yawFor(b[0] - a[0], b[1] - a[1]);
      while (next <= acc + len) {
        const t = (next - acc) / len; const cx = a[0] + (b[0] - a[0]) * t; const cz = a[1] + (b[1] - a[1]) * t;
        for (const side of [-1, 1]) {
          const off = 9 + rand() * 1.5; const nx = -Math.sin(yaw) * side; const nz = -Math.cos(yaw) * side;
          tryTree(cx + nx * off, cz + nz * off, 'broad', { road: 7.5 });
        }
        next += 15 + rand() * 3;
      }
      acc += len;
    }
  }
  // (d) Mühlviertel conifers: northern belt, eastern edge, Science Park slopes, western edge
  const b = nav.bounds;
  const band = (x0: number, x1: number, z0: number, z1: number, n: number) => {
    let placedN = 0;
    for (let i = 0; i < n * 6 && placedN < n; i++) if (tryTree(x0 + rand() * (x1 - x0), z0 + rand() * (z1 - z0), 'conifer')) placedN++;
  };
  band(b.minX + 4, b.maxX - 4, b.minZ + 3, b.minZ + 42, 52);
  band(b.maxX - 70, b.maxX - 4, b.minZ + 40, b.maxZ - 30, 34);
  band(255, 340, -150, 70, 22);
  band(b.minX + 3, b.minX + 34, -200, 200, 14);
  // (e) fill campus lawns until we hit the target density
  const TARGET = MAX_TREES;
  for (let i = 0; i < 4000 && trees.length < TARGET; i++) {
    const x = b.minX + 6 + rand() * (b.maxX - b.minX - 12); const z = b.minZ + 6 + rand() * (b.maxZ - b.minZ - 12);
    const coniferZone = z < b.minZ + 70 || x > b.maxX - 90 || (x > 250 && z < 60);
    tryTree(x, z, coniferZone && rand() < 0.8 ? 'conifer' : 'broad');
  }

  // build tree instances
  const broad = trees.filter((t) => t.kind === 'broad');
  const conif = trees.filter((t) => t.kind === 'conifer');
  const trunkGeo = track(trunkGeometry());
  const crownGeo = track(crownBlobGeometry());
  const tierGeo = track(coniferTierGeometry());
  const trunks = new THREE.InstancedMesh(trunkGeo, M.bark, trees.length);
  trunks.name = 'trees:trunks';
  const crownCount = broad.length * 4 + shrubs.length;
  const crowns = new THREE.InstancedMesh(crownGeo, M.foliage, Math.max(1, crownCount));
  crowns.name = 'trees:broadleaf-crowns+shrubs';
  const tiers = new THREE.InstancedMesh(tierGeo, M.conifer, Math.max(1, conif.length * 4));
  tiers.name = 'trees:conifer-tiers';
  const broadGreens = ['#4B6436', '#5C7540', '#3E552D', '#4B6436', '#566E3B'].map((c) => new THREE.Color(c));
  const highlight = new THREE.Color('#7D8442');
  const spruce = ['#2E4732', '#38523A', '#33503A'].map((c) => new THREE.Color(c));
  let ti = 0; let ci = 0; let ki = 0;
  const tmpColor = new THREE.Color();
  for (const t of broad) {
    const trunkH = t.h * 0.48; const trunkR = 0.2 + t.h * 0.017;
    const lean = (rand() - 0.5) * 0.06;
    trunks.setMatrixAt(ti++, trs(t.x, 0, t.z, rand() * Math.PI * 2, trunkR, trunkH, trunkR, lean, lean * 0.5));
    addCollider(t.x - trunkR * 1.15, t.x + trunkR * 1.15, 0, trunkH, t.z - trunkR * 1.15, t.z + trunkR * 1.15);
    const crownR = t.h * 0.3;
    const base = broadGreens[Math.floor(rand() * broadGreens.length)];
    const blobs: Array<[number, number, number, number]> = [[0, t.h - crownR * 0.95, 0, crownR]];
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * Math.PI * 2 + rand() * 1.2; const r = crownR * (0.66 + rand() * 0.24);
      blobs.push([Math.cos(a) * r, t.h - crownR * (1.05 + rand() * 0.35), Math.sin(a) * r, crownR * (0.62 + rand() * 0.16)]);
    }
    for (const [bx, by, bz, br] of blobs) {
      crowns.setMatrixAt(ci, trs(t.x + bx, by, t.z + bz, rand() * 6, br * (1 + rand() * 0.12), br * (0.82 + rand() * 0.12), br * (1 + rand() * 0.12)));
      tmpColor.copy(base).offsetHSL((rand() - 0.5) * 0.025, (rand() - 0.5) * 0.06, (rand() - 0.5) * 0.05);
      if (by > t.h - crownR && rand() < 0.35) tmpColor.lerp(highlight, 0.35 + rand() * 0.25); // sunlit golden-olive tops
      crowns.setColorAt(ci, tmpColor); ci++;
    }
  }
  for (const s of shrubs) { crowns.setMatrixAt(ci, s.m); crowns.setColorAt(ci, s.c ?? broadGreens[0]); ci++; }
  for (const t of conif) {
    const trunkR = 0.14 + t.h * 0.012;
    trunks.setMatrixAt(ti++, trs(t.x, 0, t.z, rand() * 6, trunkR, t.h * 0.78, trunkR));
    addCollider(t.x - trunkR * 1.2, t.x + trunkR * 1.2, 0, t.h * 0.5, t.z - trunkR * 1.2, t.z + trunkR * 1.2);
    const baseR = t.h * (0.2 + rand() * 0.05);
    const c0 = spruce[Math.floor(rand() * spruce.length)];
    const tiersN = 4;
    for (let k = 0; k < tiersN; k++) {
      const f = k / tiersN;
      const r = baseR * (1 - f * 0.72);
      const h = t.h * (0.4 - f * 0.1);
      const y = t.h * (0.18 + f * 0.5);
      tiers.setMatrixAt(ki, trs(t.x, y, t.z, rand() * 6, r, h, r));
      tmpColor.copy(c0).offsetHSL(0, (rand() - 0.5) * 0.05, (k - 1.5) * 0.012 + (rand() - 0.5) * 0.02);
      tiers.setColorAt(ki, tmpColor); ki++;
    }
  }
  for (const im of [trunks, crowns, tiers]) {
    im.count = im === trunks ? ti : im === crowns ? ci : ki;
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    // Vegetation is fill-rate heavy and contributes little to the shadow map.
    im.castShadow = false; im.receiveShadow = true;
    im.computeBoundingSphere();
    group.add(im);
  }

  // ════════════════════════════════════════════ 9. Instanced furniture meshes
  const disposeGeos: THREE.BufferGeometry[] = [trunkGeo, crownGeo, tierGeo];
  const instanced = (name: string, geo: THREE.BufferGeometry, mat: THREE.Material | THREE.Material[], list: Inst[], cast = false) => {
    disposeGeos.push(geo);
    if (!list.length) return;
    const im = new THREE.InstancedMesh(geo, mat, list.length);
    im.name = name;
    list.forEach((it, i) => { im.setMatrixAt(i, it.m); if (it.c) im.setColorAt(i, it.c); });
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.castShadow = cast; im.receiveShadow = true;
    im.computeBoundingSphere();
    group.add(im);
  };
  // concrete seating wall (1.07 m body + 8 cm cap = 1.15 m), slight chamfered cap overhang
  {
    const body = box(WALL_L, WALL_H - 0.08, WALL_T, 1.5); body.translate(0, (WALL_H - 0.08) / 2, 0);
    const cap = box(WALL_L + 0.06, 0.08, WALL_T + 0.1, 1.5); cap.translate(0, WALL_H - 0.04, 0);
    const kick = box(WALL_L - 0.1, 0.08, WALL_T + 0.04, 1.5); kick.translate(0, 0.04, 0);
    instanced('cover:walls', mergeParts([[body, cap, kick]]), M.concrete, walls);
  }
  {
    const shell = box(PLANTER_L, PLANTER_H, PLANTER_W, 1.2); shell.translate(0, PLANTER_H / 2, 0);
    const soil = box(PLANTER_L - 0.2, 0.04, PLANTER_W - 0.2, 1); soil.translate(0, PLANTER_H + 0.005, 0);
    instanced('cover:planters', mergeParts([[shell], [soil]]), [M.concrete, M.soil], planters);
  }
  {
    // bench: three timber slats + backrest on two anthracite steel frames
    const timber: THREE.BufferGeometry[] = []; const steel: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 3; i++) { const s = box(1.8, 0.04, 0.11, 1); s.translate(0, 0.45, -0.17 + i * 0.13); timber.push(s); }
    for (let i = 0; i < 2; i++) { const s = box(1.8, 0.1, 0.035, 1); s.applyMatrix4(trs(0, 0.62 + i * 0.13, 0.27, 0, 1, 1, 1, -0.18)); timber.push(s); }
    for (const x of [-0.72, 0.72]) {
      const leg = box(0.05, 0.45, 0.05, 1); leg.translate(x, 0.225, -0.18); steel.push(leg);
      const leg2 = box(0.05, 0.45, 0.05, 1); leg2.translate(x, 0.225, 0.2); steel.push(leg2);
      const rail = box(0.05, 0.05, 0.5, 1); rail.translate(x, 0.42, 0.02); steel.push(rail);
      const back = box(0.05, 0.4, 0.04, 1); back.applyMatrix4(trs(x, 0.66, 0.29, 0, 1, 1, 1, -0.18)); steel.push(back);
    }
    instanced('furniture:benches', mergeParts([timber, steel]), [M.timber, M.anthracite], benches);
  }
  {
    // campus street lamp: slim tapered pole, cranked arm, flat LED luminaire with a warm glowing lens
    const pole = new THREE.CylinderGeometry(0.055, 0.09, 5.2, 10); pole.translate(0, 2.6, 0);
    const foot = new THREE.CylinderGeometry(0.16, 0.18, 0.3, 10); foot.translate(0, 0.15, 0);
    const arm = box(0.95, 0.06, 0.06, 1); arm.translate(0.45, 5.15, 0);
    const head = box(0.7, 0.09, 0.26, 1); head.translate(0.95, 5.12, 0);
    const lens = box(0.62, 0.02, 0.2, 1); lens.translate(0.95, 5.065, 0);
    instanced('furniture:lamps', mergeParts([[pole, foot, arm, head], [lens]]), [M.anthracite, M.warmGlow], lamps);
  }
  {
    const glowPlane = new THREE.PlaneGeometry(1, 1);
    instanced('fx:light-pools', glowPlane, lightPool, lightPools, false);
  }
  instanced('pond:reeds', reedClusterGeometry(rand), M.reed, reeds, false);
  instanced('furniture:bikes', bikeGeometry(), M.bike, bikes);

  // merge all unique hero geometry (pavilion, stop, catenary, steles, shelters)
  statics.build(group, 'campus');
  group.traverse((o) => { o.matrixAutoUpdate = o === group; });
  group.updateMatrixWorld(true);

  // ════════════════════════════════════════════ screens (tram LED + timetable)
  const LED_LINES: Array<[string, string]> = [['1', 'JKU / Universität'], ['1', 'Auwiesen'], ['2', 'solarCity']];
  let ledIndex = 0;
  const drawLed = (index: number) => {
    const ctx = screens.ctx;
    ctx.fillStyle = '#0b0b0a'; ctx.fillRect(0, 0, 512, 64);
    ctx.fillStyle = '#ffb547'; ctx.textBaseline = 'middle';
    const [line, dest] = LED_LINES[((index % LED_LINES.length) + LED_LINES.length) % LED_LINES.length];
    ctx.font = `700 46px ${FONT_DISPLAY}`; ctx.fillText(line, 16, 34);
    ctx.font = `600 40px ${FONT_DISPLAY}`; ctx.fillText(dest, 70, 34);
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; for (let y = 0; y < 64; y += 3) ctx.fillRect(0, y, 512, 1); // dot-matrix rows
    ctx.textBaseline = 'alphabetic';
    screenTex.needsUpdate = true;
  };
  const drawTimetable = () => {
    const ctx = screens.ctx;
    ctx.fillStyle = '#f4f1ea'; ctx.fillRect(0, 64, 512, 192);
    ctx.fillStyle = TRAM_RED; ctx.fillRect(0, 64, 512, 30);
    ctx.fillStyle = '#fff'; ctx.font = `700 22px ${FONT_DISPLAY}`; ctx.fillText('JKU / UNIVERSITÄT  ·  ABFAHRT', 12, 87);
    const rows: Array<[string, string, string]> = [['1', 'Auwiesen', '2 min'], ['2', 'solarCity', '6 min'], ['1', 'Auwiesen', '12 min'], ['2', 'solarCity', '16 min']];
    rows.forEach(([l, d, m], i) => {
      const y = 128 + i * 32;
      ctx.fillStyle = TRAM_RED; ctx.fillRect(12, y - 21, 30, 26);
      ctx.fillStyle = '#fff'; ctx.font = `700 22px ${FONT_DISPLAY}`; ctx.fillText(l, 21, y);
      ctx.fillStyle = '#16181a'; ctx.font = `600 22px ${FONT_BODY}`; ctx.fillText(d, 54, y);
      ctx.fillStyle = '#5a5650'; ctx.fillText(m, 512 - 12 - ctx.measureText(m).width, y);
    });
    screenTex.needsUpdate = true;
  };
  drawTimetable(); drawLed(0);
  // canvas text is drawn before web fonts may be ready: redraw once Barlow has loaded
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    void document.fonts.ready.then(() => { drawAtlas(); drawTimetable(); drawLed(ledIndex); }).catch(() => undefined);
  }

  // ════════════════════════════════════════════ handle
  let ledClock = 0;
  return {
    group,
    extraColliders: colliders,
    update(dt: number, elapsed: number) {
      windTime.value = elapsed;
      ledClock += Math.max(0, dt);
      if (ledClock > 3.2) { ledClock = 0; ledIndex = (ledIndex + 1) % LED_LINES.length; drawLed(ledIndex); }
      // gentle candle-like breathing of the pavilion glow
      M.interior.emissiveIntensity = 0.72 + Math.sin(elapsed * 0.7) * 0.04;
      lightPool.opacity = 0.52 + Math.sin(elapsed * 0.9 + 1.3) * 0.03;
    },
    dispose() {
      group.traverse((o) => { const mesh = o as THREE.Mesh; if (mesh.isMesh) mesh.geometry.dispose(); });
      for (const g of disposeGeos) g.dispose();
      for (const d of disposables) d.dispose();
      group.removeFromParent();
      group.clear();
    },
  };
}
