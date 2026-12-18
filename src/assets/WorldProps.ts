import * as THREE from 'three';
import { getPbrMaterial, getGlowMaterial, MATERIAL_SWATCHES } from './PbrMaterials';
import { bakeStatic, buildHumanFigure, loftGeometry, mat, part, rbox, shade, solveArmIK, solveLegIK, strut, BODY, type HumanOutfit, type V3 } from './HumanFigure';
import { PALETTE } from '../shared/constants';
import type { HackNodeType as CanonicalHackNodeType } from '../shared/types';
export type HackNodeType = CanonicalHackNodeType;
export type LootTier = 'common' | 'rare' | 'epic';
/** NPC personas. `prof_compiler` is kept as an alias of `teacher` for older callers. */
export type NpcAvatarRole = 'prof_compiler' | 'teacher' | 'barista' | 'sysadmin' | 'local' | 'engineer';

const led = (color: THREE.ColorRepresentation, intensity = 1) => getPbrMaterial('optic', { color, emissive: color, emissiveIntensity: intensity });
function mesh(g: THREE.Object3D, geo: THREE.BufferGeometry, m: THREE.Material, p: V3 = [0, 0, 0]) { return part(g, geo, m, p); }
function keep<T extends THREE.Object3D>(o: T, name?: string): T { o.userData.keep = true; if (name) o.name = name; return o; }

const screenCache = new Map<string, THREE.MeshStandardMaterial>();
/** Canvas-driven emissive display (cached by key). */
function screenMaterial(key: string, draw: (x: CanvasRenderingContext2D, w: number, h: number) => void, w = 128, h = 80, glow = 1.25): THREE.MeshStandardMaterial {
  // glow > 0 → self-lit display; glow = 0 → printed decal lit by the scene.
  const cached = screenCache.get(key);
  if (cached) return cached;
  let map: THREE.CanvasTexture | null = null;
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d');
    if (x) { draw(x, w, h); map = new THREE.CanvasTexture(c); map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = 4; }
  }
  const m = new THREE.MeshStandardMaterial({ color: glow > 0 ? 0x0b1214 : 0xffffff, map, emissive: map ? 0xffffff : PALETTE.intel, emissiveMap: map, emissiveIntensity: map ? glow : 0.6, roughness: glow > 0 ? 0.3 : 0.6, metalness: 0 });
  screenCache.set(key, m);
  return m;
}
const font = (size: number, weight = 600) => `${weight} ${size}px "Barlow Condensed", "Arial Narrow", sans-serif`;

// ───────────────────────────────────────────── SWARM.EXE drone
export function createSwarmDroneModel() {
  const g = new THREE.Group(); g.name = 'SWARM.EXE';
  const carbon = getPbrMaterial('carbon', { color: '#3a4047' });
  const shell = getPbrMaterial('paint', { color: '#59626b', roughness: 0.42 });
  const metal = getPbrMaterial('gunmetal');
  const rubber = getPbrMaterial('rubber');
  mesh(g, rbox(0.16, 0.06, 0.26, 0.025), carbon, [0, 0, 0]);
  part(g, new THREE.SphereGeometry(1, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2), shell, [0, 0.02, -0.01], [0, 0, 0], [0.085, 0.045, 0.13]);
  mesh(g, rbox(0.09, 0.012, 0.03, 0.005), getGlowMaterial(PALETTE.swarm, 1.4), [0, 0.035, 0.12]);
  const rotors: THREE.Object3D[] = [];
  for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
    const tip: V3 = [x * 0.2, 0.035, z * 0.2];
    strut(g, [x * 0.05, 0.0, z * 0.08], tip, 0.012, carbon, 0.01, 8);
    mesh(g, new THREE.CylinderGeometry(0.026, 0.03, 0.04, 14), metal, [tip[0], tip[1] + 0.015, tip[2]]);
    strut(g, [tip[0], tip[1] - 0.005, tip[2]], [tip[0] * 1.05, -0.09, tip[2] * 1.05], 0.006, rubber, 0.005, 6); // landing leg
    const rotor = keep(new THREE.Group(), 'rotor'); rotor.position.set(tip[0], tip[1] + 0.04, tip[2]); g.add(rotor);
    part(rotor, new THREE.CylinderGeometry(0.008, 0.008, 0.012, 8), metal);
    for (const a of [0, Math.PI]) part(rotor, rbox(0.085, 0.004, 0.018, 0.002), carbon, [Math.cos(a) * 0.045, 0.004, Math.sin(a) * 0.045], [0.12, -a, 0]);
    const blur = keep(part(rotor, new THREE.CylinderGeometry(0.095, 0.095, 0.002, 28), new THREE.MeshBasicMaterial({ color: 0xbfd6dc, transparent: true, opacity: 0.12, depthWrite: false }), [0, 0.004, 0]));
    blur.castShadow = false;
    rotors.push(rotor);
    mesh(g, new THREE.SphereGeometry(0.009, 8, 6), led(z < 0 ? PALETTE.swarm : PALETTE.harm, 1.6), [tip[0], tip[1] - 0.008, tip[2]]);
  }
  // underside gimbal camera + optical scan emitter
  const gimbal = keep(new THREE.Group(), 'gimbal'); gimbal.position.set(0, -0.045, -0.08); g.add(gimbal);
  part(gimbal, rbox(0.05, 0.03, 0.04, 0.01), carbon, [0, 0, 0]);
  part(gimbal, new THREE.SphereGeometry(0.028, 16, 12), shell, [0, -0.03, 0]);
  part(gimbal, new THREE.CylinderGeometry(0.014, 0.016, 0.02, 16), led('#7ec5d5', 1.2), [0, -0.035, -0.022], [Math.PI / 2, 0, 0]);
  const scan = keep(part(g, new THREE.ConeGeometry(0.5, 1.4, 24, 1, true), new THREE.MeshBasicMaterial({ color: PALETTE.swarm, transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }), [0, -0.78, -0.08]), 'scanCone');
  scan.castShadow = false;
  const laser = new THREE.Object3D(); laser.name = 'tacticalLaserEmitter'; laser.position.set(0, -0.08, -0.1); g.add(laser);
  bakeStatic(g);
  let t = 0;
  g.userData.update = (dt: number) => { t += dt; rotors.forEach((r, i) => { r.rotation.y += dt * (i % 2 ? -42 : 42); }); gimbal.rotation.y = Math.sin(t * 0.9) * 0.6; (scan.material as THREE.MeshBasicMaterial).opacity = 0.05 + Math.max(0, Math.sin(t * 3)) * 0.05; };
  return g;
}

// ───────────────────────────────────────────── KERNEL_SHIELD dome
function hexGeodesicLines(radius: number): THREE.BufferGeometry {
  // Goldberg-style hex/pent lattice: connect centroids of adjacent geodesic triangles (upper hemisphere only).
  const ico = new THREE.IcosahedronGeometry(1, 3);
  const pos = ico.attributes.position as THREE.BufferAttribute;
  const key = (i: number) => `${pos.getX(i).toFixed(4)},${pos.getY(i).toFixed(4)},${pos.getZ(i).toFixed(4)}`;
  const edges = new Map<string, number[]>();
  const centroids: THREE.Vector3[] = [];
  for (let f = 0; f < pos.count / 3; f += 1) {
    const ids = [f * 3, f * 3 + 1, f * 3 + 2];
    centroids.push(new THREE.Vector3().fromBufferAttribute(pos, ids[0]).add(new THREE.Vector3().fromBufferAttribute(pos, ids[1])).add(new THREE.Vector3().fromBufferAttribute(pos, ids[2])).normalize().multiplyScalar(radius));
    for (let e = 0; e < 3; e += 1) { const a = key(ids[e]), b = key(ids[(e + 1) % 3]); const k = a < b ? `${a}|${b}` : `${b}|${a}`; const list = edges.get(k) ?? []; list.push(f); edges.set(k, list); }
  }
  const out: number[] = [];
  for (const faces of edges.values()) if (faces.length === 2) { const a = centroids[faces[0]], b = centroids[faces[1]]; if (a.y > -0.02 && b.y > -0.02) out.push(a.x, Math.max(0, a.y), a.z, b.x, Math.max(0, b.y), b.z); }
  ico.dispose();
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  return g;
}
export function createFirewallDomeModel(radius: number) {
  const g = new THREE.Group(); g.name = 'KERNEL_SHIELD';
  const blue = PALETTE.kernelShield;
  const metal = getPbrMaterial('gunmetal');
  const polymer = getPbrMaterial('polymer');
  mesh(g, new THREE.CylinderGeometry(0.24, 0.28, 0.07, 28), polymer, [0, 0.035, 0]);
  mesh(g, new THREE.CylinderGeometry(0.19, 0.22, 0.05, 28), metal, [0, 0.095, 0]);
  for (let i = 0; i < 6; i += 1) { const a = (i / 6) * Math.PI * 2; mesh(g, rbox(0.04, 0.03, 0.08, 0.008), metal, [Math.cos(a) * 0.25, 0.03, Math.sin(a) * 0.25]).rotation.y = -a; }
  const ring = keep(part(g, new THREE.TorusGeometry(0.2, 0.012, 10, 40), getGlowMaterial(blue, 2.2), [0, 0.122, 0], [Math.PI / 2, 0, 0]), 'emitterRing');
  mesh(g, new THREE.CylinderGeometry(0.05, 0.07, 0.04, 20), led(blue, 2), [0, 0.135, 0]);
  const groundRing = keep(part(g, new THREE.RingGeometry(radius * 0.985, radius, 96), new THREE.MeshBasicMaterial({ color: blue, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }), [0, 0.02, 0], [-Math.PI / 2, 0, 0]));
  groundRing.castShadow = false;
  const lattice = keep(new THREE.LineSegments(hexGeodesicLines(radius), new THREE.LineBasicMaterial({ color: blue, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending })), 'hexLattice');
  lattice.position.y = 0.02; g.add(lattice);
  const dome = new THREE.Mesh(new THREE.SphereGeometry(radius, 48, 24, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshPhysicalMaterial({
    color: 0x9fd0f2, emissive: blue, emissiveIntensity: 0.12, transparent: true, opacity: 0.16, transmission: 0.55, ior: 1.33, thickness: 0.4,
    roughness: 0.12, metalness: 0, iridescence: 0.6, iridescenceIOR: 1.3, side: THREE.DoubleSide, depthWrite: false,
  }));
  dome.name = 'domeShell'; dome.position.y = 0.02; g.add(dome);
  bakeStatic(g);
  let t = 0;
  g.userData.update = (dt: number) => { t += dt; lattice.rotation.y += dt * 0.08; (lattice.material as THREE.LineBasicMaterial).opacity = 0.42 + Math.sin(t * 2.4) * 0.13; ring.scale.setScalar(1 + Math.sin(t * 4) * 0.04); };
  return g;
}

// ───────────────────────────────────────────── loot
export function createLootCrateModel(tier: LootTier = 'common') {
  const g = new THREE.Group(); g.name = `loot-${tier}`;
  const colors = { common: 0x81909a, rare: 0x3d91a4, epic: 0xb48b47 };
  const casing = getPbrMaterial('polymer', { color: colors[tier] });
  mesh(g, rbox(0.62, 0.32, 0.42, 0.03), casing, [0, 0.18, 0]);
  mesh(g, rbox(0.54, 0.035, 0.36, 0.01), getPbrMaterial('stencil'), [0, 0.36, 0]);
  for (const x of [-0.23, 0.23]) mesh(g, rbox(0.035, 0.08, 0.07, 0.008), getPbrMaterial('titanium'), [x, 0.18, -0.23]);
  mesh(g, new THREE.BoxGeometry(0.1, 0.025, 0.015), led(colors[tier], 1), [0, 0.25, -0.222]);
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.12, 1.8, 8, 1, true), new THREE.MeshBasicMaterial({ color: colors[tier], transparent: true, opacity: 0.08, depthWrite: false }));
  beam.position.y = 1.18; g.add(beam);
  return g;
}

// ───────────────────────────────────────────── hack nodes
export function createHackNodeModel(type: HackNodeType) {
  const g = new THREE.Group(); g.name = type;
  const update = type === 'wifi_tower' ? buildWifiTower(g) : type === 'turret' ? buildTurret(g) : type === 'tram_grid' ? buildTramCabinet(g) : buildServerCrate(g);
  bakeStatic(g);
  g.userData.update = update;
  return g;
}

function buildWifiTower(g: THREE.Group) {
  const concrete = getPbrMaterial('concrete');
  const steel = getPbrMaterial('paint', { color: '#a9b0b4', metalness: 0.55, roughness: 0.45 });
  const metal = getPbrMaterial('gunmetal');
  const panel = getPbrMaterial('paint', { color: '#e2e0da', roughness: 0.55 });
  mesh(g, rbox(0.78, 0.26, 0.78, 0.03), concrete, [0, 0.13, 0]);
  mesh(g, rbox(0.42, 0.04, 0.42, 0.01), metal, [0, 0.28, 0]);
  for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) mesh(g, new THREE.CylinderGeometry(0.018, 0.018, 0.05, 8), metal, [x * 0.17, 0.31, z * 0.17]);
  // triangular lattice mast 0.3 → 3.4 m
  const top = 3.4, base = 0.3, r0 = 0.2, r1 = 0.13;
  const corner = (i: number, y: number): V3 => { const r = THREE.MathUtils.lerp(r0, r1, (y - base) / (top - base)); const a = (i / 3) * Math.PI * 2 + Math.PI / 6; return [Math.cos(a) * r, y, Math.sin(a) * r]; };
  for (let i = 0; i < 3; i += 1) strut(g, corner(i, base), corner(i, top), 0.022, steel, 0.018, 8);
  const levels = 10;
  for (let l = 0; l < levels; l += 1) {
    const y0 = base + ((top - base) * l) / levels, y1 = base + ((top - base) * (l + 1)) / levels;
    for (let i = 0; i < 3; i += 1) {
      const j = (i + 1) % 3;
      strut(g, corner(i, y0), corner(j, y1), 0.008, steel, 0.008, 5);
      strut(g, corner(j, y0), corner(i, y1), 0.008, steel, 0.008, 5);
      strut(g, corner(i, y1), corner(j, y1), 0.009, steel, 0.009, 5);
    }
  }
  // three sector antennas + mounting pipes
  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * Math.PI * 2 + Math.PI / 6 + Math.PI / 3, rx = Math.cos(a), rz = Math.sin(a);
    const arm = new THREE.Group(); arm.position.set(rx * 0.26, 2.95, rz * 0.26); arm.rotation.y = -a + Math.PI / 2; g.add(arm);
    strut(g, [rx * 0.12, 2.95, rz * 0.12], [rx * 0.26, 2.95, rz * 0.26], 0.012, metal, 0.012, 6);
    part(arm, new THREE.CylinderGeometry(0.02, 0.02, 0.9, 8), metal, [0, 0, 0]);
    part(arm, rbox(0.16, 0.74, 0.07, 0.025), panel, [0, 0, 0.055], [-0.06, 0, 0]);
    part(arm, rbox(0.12, 0.03, 0.03, 0.008), metal, [0, -0.3, 0.02]);
    part(arm, rbox(0.12, 0.03, 0.03, 0.008), metal, [0, 0.3, 0.02]);
    part(arm, rbox(0.04, 0.018, 0.004, 0.002), getGlowMaterial(PALETTE.intel, 1.4), [0, -0.32, 0.093]);
  }
  // cable box + conduit
  mesh(g, rbox(0.34, 0.46, 0.18, 0.02), getPbrMaterial('paint', { color: '#8f979b' }), [0, 1.25, -0.27]);
  mesh(g, rbox(0.1, 0.06, 0.006, 0.003), screenMaterial('wifi-label', (x, w, h) => { x.fillStyle = '#0b1214'; x.fillRect(0, 0, w, h); x.fillStyle = PALETTE.intel; x.font = font(28); x.fillText('5G·JKU', 8, 40); }, 128, 64, 1), [0, 1.36, -0.364]);
  strut(g, [0, 1.02, -0.27], [0, 0.27, -0.27], 0.022, getPbrMaterial('polymer'), 0.022, 8);
  strut(g, [0.06, 1.48, -0.22], [0.08, 2.9, -0.1], 0.012, getPbrMaterial('polymer'), 0.012, 6);
  // cap + lightning rod + beacon
  mesh(g, new THREE.CylinderGeometry(0.16, 0.16, 0.04, 12), metal, [0, top + 0.02, 0]);
  strut(g, [0, top + 0.04, 0], [0, 3.6, 0], 0.012, metal, 0.006, 6);
  const beacon = keep(mesh(g, new THREE.SphereGeometry(0.04, 14, 10), getGlowMaterial(PALETTE.signal, 2.2), [0.1, top + 0.08, 0]), 'beacon');
  const beacon2 = keep(mesh(g, new THREE.SphereGeometry(0.03, 12, 8), getGlowMaterial(PALETTE.intel, 2), [-0.1, top + 0.07, 0]), 'beacon2');
  let t = 0;
  return (dt: number) => { t += dt; beacon.visible = Math.sin(t * 4) > -0.2; beacon2.visible = Math.sin(t * 4 + 2.4) > 0.3; };
}

function buildTurret(g: THREE.Group) {
  const metal = getPbrMaterial('gunmetal');
  const olive = getPbrMaterial('paint', { color: '#5d6452', roughness: 0.55 });
  const polymer = getPbrMaterial('polymer');
  const rubber = getPbrMaterial('rubber');
  // tripod: three legs from ground (y = 0) to the hub at 1.15 m
  const hubY = 1.15;
  mesh(g, new THREE.CylinderGeometry(0.075, 0.09, 0.14, 16), metal, [0, hubY - 0.05, 0]);
  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * Math.PI * 2 + Math.PI / 2, fx = Math.cos(a) * 0.62, fz = Math.sin(a) * 0.62;
    strut(g, [Math.cos(a) * 0.06, hubY - 0.08, Math.sin(a) * 0.06], [fx, 0.035, fz], 0.022, metal, 0.016, 10);
    strut(g, [Math.cos(a) * 0.04, 0.62, Math.sin(a) * 0.04], [fx * 0.48, 0.55, fz * 0.48], 0.008, metal, 0.008, 6); // spreader
    mesh(g, new THREE.CylinderGeometry(0.05, 0.055, 0.035, 12), rubber, [fx, 0.0175, fz]);
    mesh(g, rbox(0.04, 0.06, 0.04, 0.01), polymer, [Math.cos(a) * 0.33, 0.6, Math.sin(a) * 0.33]); // leg lock
  }
  strut(g, [0, 0.58, 0], [0, hubY - 0.1, 0], 0.028, metal, 0.03, 12); // centre column
  mesh(g, rbox(0.16, 0.1, 0.12, 0.02), olive, [0, 0.5, 0]); // battery pack
  // rotating servo neck + pod (pod centred at 1.35 m)
  const head = keep(new THREE.Group(), 'turretHead'); head.position.y = hubY + 0.02; g.add(head);
  part(head, new THREE.CylinderGeometry(0.07, 0.08, 0.1, 18), metal, [0, 0.05, 0]);
  part(head, new THREE.CylinderGeometry(0.09, 0.09, 0.02, 18), polymer, [0, 0.105, 0]);
  const pitch = keep(new THREE.Group(), 'turretPitch'); pitch.position.y = 0.2; head.add(pitch);
  for (const s of [-1, 1]) part(head, rbox(0.03, 0.14, 0.08, 0.01), metal, [s * 0.16, 0.17, 0]); // yoke
  part(pitch, rbox(0.28, 0.17, 0.3, 0.04), olive, [0, 0, 0]);
  part(pitch, rbox(0.3, 0.03, 0.26, 0.012), polymer, [0, 0.095, 0.01]);
  for (const s of [-1, 1]) {
    part(pitch, new THREE.CylinderGeometry(0.042, 0.046, 0.05, 20), polymer, [s * 0.065, 0.03, -0.16], [Math.PI / 2, 0, 0]);
    part(pitch, new THREE.CylinderGeometry(0.03, 0.03, 0.006, 20), led(s < 0 ? PALETTE.harm : PALETTE.intel, 1.6), [s * 0.065, 0.03, -0.187], [Math.PI / 2, 0, 0]);
    part(pitch, new THREE.CylinderGeometry(0.018, 0.02, 0.44, 12), metal, [s * 0.05, -0.05, -0.33], [Math.PI / 2, 0, 0]);
    part(pitch, new THREE.CylinderGeometry(0.024, 0.024, 0.06, 12), polymer, [s * 0.05, -0.05, -0.53], [Math.PI / 2, 0, 0]);
  }
  part(pitch, rbox(0.1, 0.12, 0.16, 0.015), olive, [0.19, -0.02, 0.02]); // ammo box
  part(pitch, rbox(0.06, 0.02, 0.004, 0.002), screenMaterial('turret-tag', (x, w, h) => { x.fillStyle = '#0b1214'; x.fillRect(0, 0, w, h); x.fillStyle = PALETTE.harm; x.font = font(30); x.fillText('SEC-04', 10, 44); }, 128, 64, 1), [0, -0.06, -0.152]);
  const beacon = keep(part(pitch, new THREE.SphereGeometry(0.022, 12, 8), getGlowMaterial(PALETTE.harm, 2.4), [0, 0.13, 0.08]), 'statusBeacon');
  part(pitch, new THREE.CylinderGeometry(0.03, 0.03, 0.02, 12), polymer, [0, 0.115, 0.08]);
  strut(g, [0.12, hubY + 0.2, 0.12], [0.06, 0.52, 0.04], 0.008, polymer, 0.008, 6); // power cable
  let t = 0;
  return (dt: number) => { t += dt; head.rotation.y = Math.sin(t * 0.45) * 0.9; pitch.rotation.x = Math.sin(t * 0.7) * 0.08; beacon.visible = Math.sin(t * 5) > -0.3; };
}

function buildTramCabinet(g: THREE.Group) {
  const concrete = getPbrMaterial('concrete');
  const steel = getPbrMaterial('paint', { color: '#a9aea6', metalness: 0.35, roughness: 0.52 });
  const steelDark = getPbrMaterial('paint', { color: '#7d837c', metalness: 0.35, roughness: 0.55 });
  const metal = getPbrMaterial('gunmetal');
  const polymer = getPbrMaterial('polymer');
  mesh(g, rbox(1.12, 0.14, 0.74, 0.02), concrete, [0, 0.07, 0]);
  mesh(g, rbox(0.98, 0.05, 0.62, 0.01), steelDark, [0, 0.165, 0]);
  const H = 1.6, W = 0.9, D = 0.55, y0 = 0.19;
  mesh(g, rbox(W, H, D, 0.025), steel, [0, y0 + H / 2, 0]);
  mesh(g, rbox(W + 0.06, 0.04, D + 0.07, 0.012), steelDark, [0, y0 + H + 0.02, -0.005]); // roof overhang
  mesh(g, rbox(0.006, H - 0.08, 0.006, 0.002), polymer, [0, y0 + H / 2, -D / 2 - 0.002]); // door seam
  for (const s of [-1, 1]) {
    for (let i = 0; i < 6; i += 1) {
      mesh(g, rbox(0.3, 0.012, 0.012, 0.004), steelDark, [s * 0.22, y0 + 0.12 + i * 0.03, -D / 2 - 0.004]);
      mesh(g, rbox(0.3, 0.012, 0.012, 0.004), steelDark, [s * 0.22, y0 + H - 0.28 + i * 0.03, -D / 2 - 0.004]);
    }
    mesh(g, rbox(0.024, 0.14, 0.03, 0.008), metal, [s * 0.05, y0 + 0.82, -D / 2 - 0.016]); // handles
    for (const y of [0.25, H - 0.25]) mesh(g, new THREE.CylinderGeometry(0.012, 0.012, 0.05, 8), metal, [s * (W / 2 - 0.01), y0 + y, -D / 2 + 0.02]); // hinges
  }
  // high-voltage warning decal
  const decal = screenMaterial('hv-decal', (x, w, h) => {
    x.fillStyle = '#a9aea6'; x.fillRect(0, 0, w, h);
    x.fillStyle = '#f2c230'; x.beginPath(); x.moveTo(w / 2, 8); x.lineTo(w - 8, h - 10); x.lineTo(8, h - 10); x.closePath(); x.fill();
    x.lineWidth = 6; x.strokeStyle = '#15181b'; x.stroke();
    x.fillStyle = '#15181b'; x.beginPath(); x.moveTo(w * 0.55, h * 0.3); x.lineTo(w * 0.4, h * 0.62); x.lineTo(w * 0.52, h * 0.6); x.lineTo(w * 0.44, h * 0.86); x.lineTo(w * 0.62, h * 0.52); x.lineTo(w * 0.5, h * 0.54); x.closePath(); x.fill();
  }, 128, 112, 0.0);
  keep(part(g, new THREE.PlaneGeometry(0.16, 0.14), decal, [-0.22, y0 + 1.1, -D / 2 - 0.003], [0, Math.PI, 0]));
  const label = screenMaterial('tram-label', (x, w, h) => { x.fillStyle = '#e8e4da'; x.fillRect(0, 0, w, h); x.fillStyle = '#15181b'; x.font = font(30, 700); x.fillText('STROM · TRAM 1 / 2', 10, 34); x.font = font(20); x.fillText('JKU / UNIVERSITÄT  ·  GS-07', 10, 60); }, 256, 72, 0);
  keep(part(g, new THREE.PlaneGeometry(0.34, 0.095), label, [0.22, y0 + 1.27, -D / 2 - 0.003], [0, Math.PI, 0]));
  // glowing terminal in a recessed hatch
  mesh(g, rbox(0.3, 0.22, 0.03, 0.01), polymer, [0.22, y0 + 1.04, -D / 2 - 0.01]);
  keep(part(g, new THREE.PlaneGeometry(0.25, 0.16), screenMaterial('tram-screen', (x, w, h) => {
    x.fillStyle = '#071214'; x.fillRect(0, 0, w, h);
    x.fillStyle = PALETTE.intel; x.font = font(22, 700); x.fillText('GRID 1/2 · 600 V DC', 10, 26);
    x.font = '14px monospace'; x.globalAlpha = 0.8; ['feeder A  OK', 'feeder B  OK', 'track ctl  LOCKED'].forEach((s, i) => x.fillText(s, 10, 52 + i * 20));
    x.globalAlpha = 1; x.fillStyle = PALETTE.signal; x.fillRect(10, h - 18, (w - 20) * 0.62, 8);
  }, 192, 128, 1.3), [0.22, y0 + 1.04, -D / 2 - 0.027], [0, Math.PI, 0]), 'terminal');
  const status = keep(mesh(g, new THREE.SphereGeometry(0.016, 10, 8), getGlowMaterial(PALETTE.signal, 2.2), [0.39, y0 + H - 0.06, -D / 2 - 0.006]), 'statusLed');
  // conduit pipes into the ground + along the side
  for (const x of [-0.3, -0.18, 0.3]) strut(g, [x, 0.0, D / 2 + 0.06], [x, 0.34, D / 2 + 0.06], 0.035, polymer, 0.035, 12);
  for (const x of [-0.3, -0.18, 0.3]) strut(g, [x, 0.34, D / 2 + 0.06], [x, 0.4, D / 2 - 0.02], 0.035, polymer, 0.035, 12);
  const curve = new THREE.CatmullRomCurve3([new THREE.Vector3(W / 2 + 0.05, 0.02, 0.1), new THREE.Vector3(W / 2 + 0.07, 0.4, 0.1), new THREE.Vector3(W / 2 + 0.05, 1.3, 0.08), new THREE.Vector3(W / 2 - 0.02, 1.5, 0.08)]);
  mesh(g, new THREE.TubeGeometry(curve, 20, 0.02, 8, false), steelDark);
  let t = 0;
  return (dt: number) => { t += dt; status.visible = Math.sin(t * 3) > -0.5; };
}

function buildServerCrate(g: THREE.Group) {
  const W = 1.0, H = 0.85, D = 0.75, lift = 0.04;
  const shellMat = getPbrMaterial('polymer', { color: '#4e5546', roughness: 0.62 });
  const alu = getPbrMaterial('titanium', { color: '#b7bcbf' });
  const metal = getPbrMaterial('gunmetal');
  const rubber = getPbrMaterial('rubber');
  const blade = getPbrMaterial('paint', { color: '#3a3f45', roughness: 0.5, metalness: 0.4 });
  const cy = lift + H / 2;
  mesh(g, rbox(W - 0.02, H - 0.02, D - 0.02, 0.02), shellMat, [0, cy, 0]);
  // aluminium edge extrusions
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) mesh(g, rbox(0.03, H - 0.1, 0.03, 0.006), alu, [sx * (W / 2 - 0.012), cy, sz * (D / 2 - 0.012)]);
  for (const sy of [-1, 1]) for (const sz of [-1, 1]) mesh(g, rbox(W - 0.1, 0.03, 0.03, 0.006), alu, [0, cy + sy * (H / 2 - 0.012), sz * (D / 2 - 0.012)]);
  for (const sy of [-1, 1]) for (const sx of [-1, 1]) mesh(g, rbox(0.03, 0.03, D - 0.1, 0.006), alu, [sx * (W / 2 - 0.012), cy + sy * (H / 2 - 0.012), 0]);
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) mesh(g, rbox(0.075, 0.075, 0.075, 0.018), metal, [sx * (W / 2 - 0.03), cy + sy * (H / 2 - 0.03), sz * (D / 2 - 0.03)]);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) mesh(g, new THREE.CylinderGeometry(0.035, 0.04, lift, 12), rubber, [sx * (W / 2 - 0.07), lift / 2, sz * (D / 2 - 0.07)]); // feet
  // butterfly latches + side handles
  for (const sz of [-1, 1]) for (const sx of [-0.3, 0.3]) { mesh(g, rbox(0.08, 0.06, 0.02, 0.006), metal, [sx, cy + 0.3, sz * (D / 2 + 0.006)]); mesh(g, rbox(0.05, 0.02, 0.025, 0.006), alu, [sx, cy + 0.29, sz * (D / 2 + 0.015)]); }
  for (const sx of [-1, 1]) { mesh(g, rbox(0.03, 0.06, 0.2, 0.01), metal, [sx * (W / 2 + 0.01), cy + 0.12, 0]); mesh(g, rbox(0.025, 0.02, 0.16, 0.008), rubber, [sx * (W / 2 + 0.03), cy + 0.08, 0]); }
  // open front bay with rack blades + LEDs
  const bayW = W - 0.18, bayH = H - 0.3;
  mesh(g, rbox(bayW + 0.02, bayH + 0.02, 0.03, 0.006), rubber, [0, cy - 0.06, -D / 2 + 0.01]);
  const ledColors = [PALETTE.intel, PALETTE.intel, PALETTE.signal, PALETTE.intel, PALETTE.harm, PALETTE.intel];
  for (let i = 0; i < 6; i += 1) {
    const y = cy - 0.06 - bayH / 2 + 0.045 + i * (bayH / 6);
    mesh(g, rbox(bayW - 0.02, bayH / 6 - 0.012, 0.03, 0.004), blade, [0, y, -D / 2 - 0.006]);
    for (let j = 0; j < 4; j += 1) mesh(g, rbox(0.03, 0.008, 0.004, 0.002), getGlowMaterial(ledColors[(i + j) % ledColors.length], 1.8), [-bayW / 2 + 0.06 + j * 0.045, y, -D / 2 - 0.023]);
    mesh(g, rbox(0.25, 0.02, 0.004, 0.002), metal, [bayW / 2 - 0.2, y, -D / 2 - 0.023]);
  }
  // stencil side + top display
  keep(part(g, new THREE.PlaneGeometry(0.5, 0.32), getPbrMaterial('stencil', { color: '#cfcab9' }), [W / 2 + 0.002, cy - 0.06, 0], [0, Math.PI / 2, 0]));
  mesh(g, rbox(0.36, 0.03, 0.22, 0.01), getPbrMaterial('polymer'), [0, lift + H + 0.015, -0.1]);
  const display = keep(part(g, new THREE.PlaneGeometry(0.3, 0.17), screenMaterial('crate-display', (x, w, h) => {
    x.fillStyle = '#071214'; x.fillRect(0, 0, w, h);
    x.fillStyle = PALETTE.signal; x.font = font(26, 700); x.fillText('RACK 07 · SEALED', 10, 30);
    x.fillStyle = PALETTE.intel; x.font = '14px monospace'; ['epic.loot   1', 'patch.chip  1', 'decrypt     06.0s'].forEach((s, i) => x.fillText(s, 10, 56 + i * 18));
  }, 192, 112, 1.3), [0, lift + H + 0.031, -0.1], [-Math.PI / 2, 0, 0]), 'topDisplay');
  void display;
  const blink = keep(mesh(g, new THREE.SphereGeometry(0.014, 10, 8), getGlowMaterial(PALETTE.signal, 2.4), [0.15, lift + H + 0.035, 0.02]), 'crateLed');
  let t = 0;
  return (dt: number) => { t += dt; blink.visible = Math.sin(t * 6) > 0; };
}

// ───────────────────────────────────────────── campus NPCs
interface NpcSetup { outfit: HumanOutfit; extras(fig: ReturnType<typeof buildHumanFigure>): { left: THREE.Vector3; right: THREE.Vector3; leftN: THREE.Vector3; rightN: THREE.Vector3; prop?: THREE.Object3D }; idle: 'tablet' | 'sip' | 'headset' | 'nod'; }

function tabletScreen() {
  return screenMaterial('prof-tablet', (x, w, h) => {
    x.fillStyle = '#0a1316'; x.fillRect(0, 0, w, h);
    x.fillStyle = PALETTE.cpu; x.font = font(20, 700); x.fillText('VO 2.1 · COMPILERBAU', 8, 22);
    x.font = '12px monospace'; x.fillStyle = PALETTE.intel;
    ['S → E ;', 'E → E + T | T', 'T → T * F | F', 'F → ( E ) | id'].forEach((s, i) => x.fillText(s, 10, 46 + i * 16));
    x.fillStyle = PALETTE.signal; x.fillRect(8, h - 12, w * 0.4, 4);
  }, 160, 120, 1.15);
}

/** Costume cues sit on the articulated joints, so head turns and gestures carry them. */
function dressCampusRole(role: keyof typeof NPCS, fig: ReturnType<typeof buildHumanFigure>) {
  const {face, chest} = fig;
  const fabric = (color: string) => mat('fabric', color);
  const gold = getPbrMaterial('gunmetal', {color:'#ffc542', metalness:0.35});
  const dark = fabric('#101421');
  const label = (name:string, text:string, color:string, x:number, y:number, z:number, w:number) => {
    const panel = screenMaterial(name, (ctx, width, height) => {
      ctx.fillStyle = '#101723'; ctx.fillRect(0,0,width,height);
      ctx.fillStyle = color; ctx.font = font(43,700); ctx.textAlign='center';
      ctx.fillText(text,width/2,50,width-10);
    },192,64,0.65);
    keep(part(chest,new THREE.PlaneGeometry(w,w/3),panel,[x,y,z],[0,Math.PI,0]));
  };
  if(role==='teacher'){
    // Academic hood, mortarboard and a brass tassel.
    part(face,new THREE.CylinderGeometry(.098,.093,.062,24),dark,[0,.108,0]);
    part(face,rbox(.266,.016,.266,.005),dark,[0,.145,0],[0,.44,0]);
    strut(face,[0,.157,0],[.143,.156,-.023],.004,gold);
    strut(face,[.143,.156,-.023],[.143,.034,-.023],.003,gold);
    part(face,new THREE.ConeGeometry(.014,.059,10),gold,[.143,.025,-.023]);
    for(const side of [-1,1]){
      part(chest,rbox(.055,.34,.016,.006),fabric('#952039'),[side*.113,.014,-.134],[0,0,-side*.12]);
      part(chest,rbox(.055,.012,.018,.003),gold,[side*.096,-.115,-.136]);
    }
  }else if(role==='barista'){
    const leather=fabric('#bb693c');
    for(const side of [-1,1]){
      strut(chest,[side*.072,.187,-.079],[side*.115,.045,-.157],.013,leather);
      part(chest,new THREE.SphereGeometry(.012,10,8),gold,[side*.115,.045,-.166]);
      part(face,rbox(.044,.018,.015,.006),fabric('#49332a'),[side*.018,-.047,-.103],[0,0,-side*.21]);
    }
    part(face,rbox(.182,.013,.114,.006),leather,[0,.049,-.103],[-.12,0,0]);
    label('sepp-cafe','KAFFEE','#ffd498',0,-.045,-.168,.205);
  }else if(role==='sysadmin'){
    const blue=getGlowMaterial('#4ecaff',1.25);
    for(const side of [-1,1]){
      part(face,rbox(.047,.094,.084,.016),dark,[side*.109,0,0]);
      part(face,rbox(.008,.066,.087,.003),blue,[side*.113,0,-.003]);
      strut(chest,[side*.086,.16,-.107],[side*.028,-.074,-.173],.009,blue);
    }
    part(chest,rbox(.109,.13,.012,.007),fabric('#cedee5'),[0,-.115,-.175]);
    label('heli-id','IT OPS','#68eaff',0,-.095,-.183,.101);
    for(let i=0;i<6;i++)part(chest,rbox(.006,.026,.004,.001),dark,[-.035+i*.014,-.146,-.183]);
    strut(face,[-.106,-.025,-.033],[-.048,-.059,-.119],.005,dark);
    part(face,rbox(.045,.018,.021,.007),dark,[-.037,-.059,-.119]);
  }else{
    // One ear on the cue track, one hand riding the mixer.
    const pink=getGlowMaterial('#ff37b9',1.6), cyan=getGlowMaterial('#40eaff',1.3);
    const lens=getPbrMaterial('gunmetal',{color:'#100b26',roughness:.18});
    part(face,new THREE.TorusGeometry(.117,.012,8,32,Math.PI),pink,[0,.018,0]);
    for(const side of [-1,1]){
      part(face,rbox(.063,.14,.123,.028),dark,[side*.113,0,0]);
      part(face,rbox(.022,.114,.128,.01),pink,[side*.125,0,-.004]);
      part(face,rbox(.08,.05,.024,.011),lens,[side*.043,.012,-.103],[0,-side*.15,0]);
      part(face,rbox(.064,.005,.006,.002),cyan,[side*.043,.028,-.117],[0,-side*.15,0]);
      strut(chest,[side*.092,.173,-.088],[0,-.023,-.163],.007,gold);
    }
    part(face,rbox(.035,.008,.01,.003),dark,[0,.021,-.11]);
    part(chest,new THREE.TorusGeometry(.031,.007,8,24),gold,[0,-.05,-.17]);
    label('dj-live','DJ // LIVE','#fa80e4',0,-.142,-.168,.242);
  }
}

const NPCS: Record<'teacher' | 'barista' | 'sysadmin' | 'local', NpcSetup> = {
  teacher: {
    outfit: { skin: MATERIAL_SWATCHES.skin[2], hair: '#9a958c', hairStyle: 'grey', top: 'blazer', topColor: '#3b4458', shirtColor: '#e9e6df', tieColor: '#7a2e2b', trousers: '#4a4a4c', trouserKind: 'slacks', shoes: 'loafer', glasses: 'reading', scale: 0.985, build: 0.96 },
    idle: 'tablet',
    extras(fig) {
      const tablet = new THREE.Group(); tablet.name = 'tablet'; tablet.position.set(-0.02, -0.03, -0.3); tablet.rotation.set(-0.95, 0.25, 0); fig.chest.add(tablet);
      part(tablet, rbox(0.2, 0.27, 0.012, 0.012), getPbrMaterial('gunmetal', { color: '#5a6068' }), [0, 0, 0]);
      keep(part(tablet, new THREE.PlaneGeometry(0.18, 0.25), tabletScreen(), [0, 0, 0.0065]));
      strut(fig.arms.right.hand, [0, -0.06, 0.02], [0.0, -0.17, 0.05], 0.004, getPbrMaterial('titanium'), 0.002, 6); // stylus
      return { left: new THREE.Vector3(-0.08, -0.08, -0.3), right: new THREE.Vector3(0.03, -0.02, -0.26), leftN: new THREE.Vector3(0.2, 1, 0.3), rightN: new THREE.Vector3(-0.3, -0.6, 0.6) };
    },
  },
  barista: {
    outfit: { skin: MATERIAL_SWATCHES.skin[1], hair: '#8c8a86', hairStyle: 'cap', hatColor: '#ad4422', top: 'shirt', topColor: '#d9d3c4', rolledSleeves: true, trousers: '#3a3633', trouserKind: 'slacks', shoes: 'sneaker', shoeColor: '#3b3e42', moustache: true, glasses: 'none', scale: 0.975, build: 1.05 },
    idle: 'sip',
    extras(fig) {
      const apron = getPbrMaterial('fabric', { color: '#145045', roughness: 0.9 });
      part(fig.chest, rbox(0.3, 0.36, 0.014, 0.01), apron, [0, -0.06, -fig.torsoRadius(0).rz - 0.022]);
      part(fig.hips, rbox(0.34, 0.42, 0.014, 0.01), apron, [0, -0.15, -0.118], [0.04, 0, 0]);
      part(fig.chest, new THREE.TorusGeometry(0.085, 0.006, 6, 24, Math.PI), apron, [0, 0.19, -0.04], [-0.9, 0, 0], [1, 1.3, 1]);
      part(fig.hips, new THREE.TorusGeometry(0.165, 0.007, 6, 32), apron, [0, 0.06, 0], [Math.PI / 2, 0, 0], [1, 0.66, 1]);
      keep(part(fig.chest, new THREE.PlaneGeometry(0.1, 0.03), screenMaterial('mensa-tag', (x, w, h) => { x.fillStyle = '#2f2a27'; x.fillRect(0, 0, w, h); x.fillStyle = PALETTE.signal; x.font = font(30, 700); x.fillText('MENSA', 10, 32); }, 128, 40, 0), [0.07, 0.04, -fig.torsoRadius(0).rz - 0.03], [0, Math.PI, 0]));
      const cup = new THREE.Group(); cup.name = 'espresso'; fig.arms.right.hand.add(cup); cup.position.set(0, -0.07, 0.07); cup.rotation.set(Math.PI / 2, 0, 0);
      const ceramic = getPbrMaterial('paint', { color: '#efece6', roughness: 0.3, metalness: 0 });
      part(cup, new THREE.CylinderGeometry(0.032, 0.026, 0.055, 18), ceramic, [0, 0.03, 0]);
      part(cup, new THREE.CylinderGeometry(0.029, 0.029, 0.004, 18), getPbrMaterial('leather', { color: '#3a2417', roughness: 0.2 }), [0, 0.055, 0]);
      part(cup, new THREE.TorusGeometry(0.015, 0.004, 6, 12), ceramic, [0.035, 0.032, 0], [0, 0, 0]);
      part(cup, new THREE.CylinderGeometry(0.06, 0.05, 0.008, 22), ceramic, [0, 0.0, 0]);
      return { left: new THREE.Vector3(-0.1, -0.33, -0.08), right: new THREE.Vector3(0.07, -0.08, -0.3), leftN: new THREE.Vector3(1, 0, 0), rightN: new THREE.Vector3(0, 1, 0) };
    },
  },
  sysadmin: {
    outfit: { skin: MATERIAL_SWATCHES.skin[3], hair: '#1d1d1f', hairStyle: 'bun', top: 'hoodie', topColor: '#105589', trousers: MATERIAL_SWATCHES.trousers[0], trouserKind: 'cargo', shoes: 'boot', shoeColor: '#3d3a36', glasses: 'smart', headset: true, scale: 0.97, build: 0.95 },
    idle: 'headset',
    extras(fig) {
      const vest = getPbrMaterial('nylon', { color: '#5a5f4e' });
      const vs = (y: number) => { const r = fig.torsoRadius(y); return { y, rx: r.rx + 0.012, rz: r.rz + 0.012, p: 2.8 }; };
      part(fig.chest, loftGeometry([vs(-0.2), vs(-0.08), vs(0.04), vs(0.12)], 30, false), vest);
      for (const s of [-1, 1]) {
        part(fig.chest, rbox(0.06, 0.02, 0.24, 0.008), vest, [s * 0.11, 0.17, 0.0], [0, 0, -s * 0.5]);
        for (const y of [-0.13, -0.03]) part(fig.chest, rbox(0.08, 0.075, 0.03, 0.01), vest, [s * 0.085, y, -fig.torsoRadius(y).rz - 0.03]);
      }
      const strap = mat('fabric', PALETTE.intel, { roughness: 0.7 });
      for (const s of [-1, 1]) part(fig.chest, new THREE.TubeGeometry(new THREE.CatmullRomCurve3([new THREE.Vector3(s * 0.065, 0.225, 0), new THREE.Vector3(s * 0.065, 0.19, -0.09), new THREE.Vector3(s * 0.035, 0.12, -0.14), new THREE.Vector3(s * 0.008, 0.07, -0.152)]), 12, 0.005, 5), strap);
      part(fig.chest, rbox(0.054, 0.08, 0.004, 0.004), getPbrMaterial('fabric', { color: '#ece6da' }), [0, 0.03, -0.156]);
      part(fig.chest, rbox(0.054, 0.02, 0.005, 0.002), getPbrMaterial('fabric', { color: PALETTE.intel }), [0, 0.06, -0.157]);
      part(fig.chest, rbox(0.012, 0.01, 0.006, 0.002), getGlowMaterial(PALETTE.intel, 1.6), [0.015, 0.0, -0.159]); // keycard chip
      part(fig.hips, rbox(0.11, 0.03, 0.06, 0.01), getPbrMaterial('polymer'), [0.17, 0.0, -0.02]); // pager / multitool
      return { left: new THREE.Vector3(-0.11, 0.33, -0.05), right: new THREE.Vector3(0.2, -0.33, 0.06), leftN: new THREE.Vector3(1, 0, 0.2), rightN: new THREE.Vector3(-1, 0, 0.3) };
    },
  },
  local: {
    outfit: { skin: MATERIAL_SWATCHES.skin[0], hair: '#6b4b2e', hairStyle: 'swept', top: 'streetwear', topColor: '#592393', trousers: '#3a414a', trouserKind: 'denim', shoes: 'sneaker', shoeColor: '#e3ded4', headphones: true, glasses: 'none', scale: 0.99, build: 1.0 },
    idle: 'nod',
    extras(fig) {
      const stripe = getPbrMaterial('fabric', { color: '#e6e1d6' });
      for (const arm of [fig.arms.left, fig.arms.right]) for (const dz of [0.03, 0.045]) part(arm.upper, rbox(0.008, BODY.upperArm - 0.04, 0.006, 0.002), stripe, [0, -BODY.upperArm / 2, dz + 0.01]);
      part(fig.chest, rbox(0.1, 0.06, 0.006, 0.004), screenMaterial('dj-tag', (x, w, h) => { x.fillStyle = '#2f4a4f'; x.fillRect(0, 0, w, h); x.fillStyle = PALETTE.signal; x.font = font(26, 700); x.fillText('DONAU//WELLE', 6, 40); }, 160, 64, 0), [-0.08, 0.08, -fig.torsoRadius(0.08).rz - 0.012]);
      return { left: new THREE.Vector3(-0.13, 0.38, -0.02), right: new THREE.Vector3(0.2, -0.36, 0.0), leftN: new THREE.Vector3(1, 0, 0), rightN: new THREE.Vector3(-1, 0, 0.3) };
    },
  },
};

export function createNpcAvatarModel(role: NpcAvatarRole | (string & {}) = 'sysadmin') {
  const key: keyof typeof NPCS = role === 'prof_compiler' || role === 'teacher' ? 'teacher' : role === 'barista' ? 'barista' : role === 'local' ? 'local' : 'sysadmin';
  const setup = NPCS[key];
  const g = new THREE.Group(); g.name = role;
  const fig = buildHumanFigure(setup.outfit);
  g.add(fig.root);
  const targets = setup.extras(fig);
  dressCampusRole(key, fig);
  const poleL = new THREE.Vector3(-0.6, -0.8, 0.3), poleR = new THREE.Vector3(0.6, -0.8, 0.3);
  bakeStatic(fig.root);
  const footL = new THREE.Vector3(-0.1, BODY.ankle - BODY.hipY, -0.05), footR = new THREE.Vector3(0.11, BODY.ankle - BODY.hipY, 0.06);
  const indicator = keep(mesh(g, new THREE.OctahedronGeometry(0.05, 0), getGlowMaterial(PALETTE.intel, 1.6), [0, 2.0, 0]), 'talkIndicator');
  indicator.scale.set(1, 1.5, 1); indicator.castShadow = false;
  const L = new THREE.Vector3(), R = new THREE.Vector3();
  let t = Math.random() * 10;
  const pose = (dt: number) => {
    t += dt;
    const breathe = Math.sin(t * 1.5);
    fig.spine.rotation.x = -0.02 + breathe * 0.008;
    fig.hips.position.x = Math.sin(t * 0.35) * 0.015;
    fig.hips.position.y = BODY.hipY - 0.01 + breathe * 0.002;
    solveLegIK(fig.legs.left, L.copy(footL).add(new THREE.Vector3(-fig.hips.position.x, BODY.hipY - fig.hips.position.y, 0)));
    solveLegIK(fig.legs.right, R.copy(footR).add(new THREE.Vector3(-fig.hips.position.x, BODY.hipY - fig.hips.position.y, 0)));
    L.copy(targets.left); R.copy(targets.right);
    let headX = 0, headY = Math.sin(t * 0.4) * 0.25, headZ = 0;
    if (setup.idle === 'tablet') { R.y += Math.max(0, Math.sin(t * 5)) * 0.012; headX = -0.32; headY *= 0.3; }
    if (setup.idle === 'sip') { const lift = Math.max(0, Math.sin(t * 0.5)) ** 6; R.add(new THREE.Vector3(-0.04, 0.17, 0.12).multiplyScalar(lift)); headX = lift * 0.15; }
    if (setup.idle === 'headset') { headZ = 0.12; headY = -0.2 + Math.sin(t * 0.7) * 0.1; }
    if (setup.idle === 'nod') { R.x += Math.sin(t * 4.2) * 0.055; R.y += Math.sin(t * 8.4) * 0.025; headX = Math.abs(Math.sin(t * 4.2)) * -0.12; fig.chest.rotation.z = Math.sin(t * 2.1) * 0.03; }
    fig.head.rotation.set(headX, headY, headZ);
    solveArmIK(fig.arms.left, L, poleL, targets.leftN.clone().normalize());
    solveArmIK(fig.arms.right, R, poleR, targets.rightN.clone().normalize());
  };
  pose(0);
  g.userData.update = (dt: number, time?: number) => { pose(dt); const tt = time ?? t; indicator.position.y = 2.0 + Math.sin(tt * 2) * 0.03; indicator.rotation.y += dt * 1.2; };
  return g;
}
