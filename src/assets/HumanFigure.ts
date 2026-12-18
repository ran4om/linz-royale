import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { getPbrMaterial, MATERIAL_SWATCHES, type PbrKind } from './PbrMaterials';

/**
 * Shared anatomical human builder for operators (CharacterRig) and campus NPCs (WorldProps).
 *
 * Convention: +Y up, the figure faces −Z, its right side is +X, feet rest on y = 0.
 * Bones point down their local −Y. Arms and legs are posed with analytic two-bone IK, so
 * hands land on weapon grips and soles stay flat on the ground in every state.
 */
type C = THREE.ColorRepresentation;
export type V3 = [number, number, number];

// ───────────────────────────────────────────── proportions (1.78 m adult)
export const BODY = {
  hipY: 0.96,
  hipJoint: [0.092, -0.06, 0] as V3, // thigh pivot, hips-local
  thigh: 0.42,
  shin: 0.41,
  ankle: 0.085,
  spine: [0, 0.08, 0] as V3, // spine pivot (waist), hips-local
  chest: [0, 0.22, 0] as V3, // chest pivot, spine-local → world ≈ 1.26
  shoulder: [0.182, 0.155, 0.012] as V3, // chest-local
  upperArm: 0.31,
  forearm: 0.265,
  palm: 0.065,
  neck: [0, 0.195, 0.012] as V3, // chest-local → world ≈ 1.455
  headPivot: [0, 0.085, -0.004] as V3, // neck-local → world ≈ 1.54
  skull: [0, 0.12, -0.008] as V3, // head-local skull centre → world ≈ 1.66
} as const;

// ───────────────────────────────────────────── geometry helpers
export function part(parent: THREE.Object3D, geo: THREE.BufferGeometry, material: THREE.Material, pos: V3 = [0, 0, 0], rot: V3 = [0, 0, 0], scale?: V3 | number): THREE.Mesh {
  const m = new THREE.Mesh(geo, material);
  m.position.set(...pos);
  m.rotation.set(...rot);
  if (scale !== undefined) { if (typeof scale === 'number') m.scale.setScalar(scale); else m.scale.set(...scale); }
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

export function rbox(w: number, h: number, d: number, r = 0.01, seg = 2): THREE.BufferGeometry {
  return new RoundedBoxGeometry(w, h, d, seg, Math.max(0.0005, Math.min(r, w / 2 - 1e-4, h / 2 - 1e-4, d / 2 - 1e-4)));
}

/** Tapered cylinder spanning a → b (radiusA at a, radiusB at b). */
export function strut(parent: THREE.Object3D, a: V3, b: V3, radiusA: number, material: THREE.Material, radiusB = radiusA, radial = 8): THREE.Mesh {
  const A = new THREE.Vector3(...a), B = new THREE.Vector3(...b);
  const m = part(parent, new THREE.CylinderGeometry(radiusB, radiusA, Math.max(1e-4, A.distanceTo(B)), radial), material);
  m.position.copy(A).add(B).multiplyScalar(0.5);
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), B.sub(A).normalize());
  return m;
}

export interface LoftSection { y: number; rx: number; rz: number; x?: number; z?: number; p?: number; }
/** Superellipse loft along +Y — used for torsos, pelvis, vests and cabinets. Seam sits at the back (+Z). */
export function loftGeometry(sections: LoftSection[], radial = 28, caps = true): THREE.BufferGeometry {
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  const ring = radial + 1;
  const point = (s: LoftSection, i: number): V3 => {
    const e = 2 / (s.p ?? 2.6), t = (i / radial) * Math.PI * 2 + Math.PI / 2, c = Math.cos(t), sn = Math.sin(t);
    return [(s.x ?? 0) + s.rx * Math.sign(c) * Math.abs(c) ** e, s.y, (s.z ?? 0) + s.rz * Math.sign(sn) * Math.abs(sn) ** e];
  };
  sections.forEach((s, j) => { for (let i = 0; i <= radial; i += 1) { pos.push(...point(s, i)); uv.push(i / radial, j / Math.max(1, sections.length - 1)); } });
  for (let j = 0; j < sections.length - 1; j += 1) for (let i = 0; i < radial; i += 1) { const a = j * ring + i, b = a + ring; idx.push(a, b, a + 1, b, b + 1, a + 1); }
  if (caps) {
    for (const [s, top] of [[sections[0], false], [sections[sections.length - 1], true]] as const) {
      const centre = pos.length / 3;
      pos.push(s.x ?? 0, s.y, s.z ?? 0); uv.push(0.5, 0.5);
      for (let i = 0; i <= radial; i += 1) { pos.push(...point(s, i)); uv.push(0.5 + Math.cos(i / radial * 6.283) * 0.5, 0.5 + Math.sin(i / radial * 6.283) * 0.5); }
      for (let i = 0; i < radial; i += 1) { const a = centre + 1 + i; if (top) idx.push(centre, a + 1, a); else idx.push(centre, a, a + 1); }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  const n = g.attributes.normal as THREE.BufferAttribute;
  for (let j = 0; j < sections.length; j += 1) { // weld the seam normals
    const a = j * ring, b = a + radial;
    const v = new THREE.Vector3(n.getX(a) + n.getX(b), n.getY(a) + n.getY(b), n.getZ(a) + n.getZ(b)).normalize();
    n.setXYZ(a, v.x, v.y, v.z); n.setXYZ(b, v.x, v.y, v.z);
  }
  return g;
}

/** Sculpted skull: tapered oval cranium, jaw narrowing to a chin, flatter face plane, brow ridge. */
export function headGeometry(): THREE.BufferGeometry {
  let g: THREE.BufferGeometry = new THREE.SphereGeometry(1, 40, 30);
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  g = mergeVertices(g);
  const p = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i += 1) {
    let X = p.getX(i), Y = p.getY(i), Z = p.getZ(i);
    if (Y < 0) { const t = -Y; X *= 1 - 0.34 * t * t; Z *= Z > 0 ? 1 - 0.55 * t * t : 1 - 0.1 * t * t; }
    if (Y < -0.55 && Z < 0) Z -= 0.1 * ((-Y - 0.55) / 0.45) * Math.max(0, 1 - Math.abs(X) * 3.2); // chin
    if (Z < -0.55) Z = -0.55 - (-Z - 0.55) * 0.72; // face plane
    if (Z > 0 && Y > -0.25) Z *= 1.07; // occiput
    const brow = Math.exp(-(((Y - 0.2) / 0.11) ** 2)) * Math.max(0, -Z) * Math.max(0, 1 - Math.abs(X) * 1.5);
    Z -= brow * 0.07;
    const cheek = Math.exp(-(((Y + 0.15) / 0.2) ** 2)) * Math.max(0, -Z) * Math.exp(-(((Math.abs(X) - 0.55) / 0.2) ** 2));
    X += Math.sign(X) * cheek * 0.04;
    p.setXYZ(i, X * 0.079, Y * 0.119, Z * 0.1);
  }
  const uv: number[] = [];
  for (let i = 0; i < p.count; i += 1) uv.push(0.5 + Math.atan2(p.getX(i), -p.getZ(i)) / 6.283, 0.5 + p.getY(i) * 4);
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.computeVertexNormals();
  return g;
}

/** Merge static sibling meshes that share a material — keeps a ~120-part figure at ~35 draw calls. */
export function bakeStatic(root: THREE.Object3D): void {
  const parents: THREE.Object3D[] = [];
  root.traverse((o) => parents.push(o));
  for (const parent of parents) {
    const buckets = new Map<THREE.Material, THREE.Mesh[]>();
    for (const child of parent.children) {
      const m = child as THREE.Mesh;
      if (!m.isMesh || m.children.length || m.userData.keep || Array.isArray(m.material) || m.name) continue;
      const list = buckets.get(m.material as THREE.Material) ?? [];
      list.push(m);
      buckets.set(m.material as THREE.Material, list);
    }
    for (const [material, list] of buckets) {
      if (list.length < 2) continue;
      const hasUv = list.every((m) => !!m.geometry.attributes.uv);
      const geos = list.map((m) => {
        m.updateMatrix();
        const g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone();
        for (const key of Object.keys(g.attributes)) if (key !== 'position' && key !== 'normal' && !(hasUv && key === 'uv')) g.deleteAttribute(key);
        g.morphAttributes = {};
        g.clearGroups();
        g.applyMatrix4(m.matrix);
        return g;
      });
      const merged = mergeGeometries(geos, false);
      geos.forEach((g) => g.dispose());
      if (!merged) continue;
      for (const m of list) { parent.remove(m); m.geometry.dispose(); }
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = list.some((m) => m.castShadow);
      mesh.receiveShadow = true;
      parent.add(mesh);
    }
  }
}

export function shade(color: C, factor: number): THREE.Color { return new THREE.Color(color).multiplyScalar(factor); }
export function mat(kind: PbrKind, color?: C, extra: { roughness?: number; metalness?: number; side?: THREE.Side } = {}) {
  return getPbrMaterial(kind, { ...(color !== undefined ? { color: `#${new THREE.Color(color).getHexString()}` } : {}), ...extra });
}

// ───────────────────────────────────────────── outfit
export type HairStyle = 'short' | 'swept' | 'buzz' | 'bun' | 'grey' | 'beanie' | 'cap';
export type TopStyle = 'hoodie' | 'blazer' | 'shirt' | 'streetwear';
export interface HumanOutfit {
  skin: C;
  hair: C;
  hairStyle: HairStyle;
  hatColor?: C;
  top: TopStyle;
  topColor: C;
  shirtColor?: C;
  tieColor?: C;
  rolledSleeves?: boolean;
  trousers: C;
  trouserKind?: 'denim' | 'cargo' | 'slacks';
  shoes: 'boot' | 'sneaker' | 'loafer';
  shoeColor?: C;
  gloves?: C | null;
  glasses?: 'smart' | 'reading' | 'none';
  headset?: boolean;
  headphones?: boolean;
  moustache?: boolean;
  /** Overall height scale (1 = 1.78 m). */
  scale?: number;
  /** Shoulder / chest width scale. */
  build?: number;
}

export interface ArmChain { side: 1 | -1; upper: THREE.Group; fore: THREE.Group; hand: THREE.Group; shoulder: THREE.Vector3; L1: number; L2: number; palm: number; }
export interface LegChain { side: 1 | -1; thigh: THREE.Group; shin: THREE.Group; foot: THREE.Group; hip: THREE.Vector3; L1: number; L2: number; }
export interface HumanFigure {
  root: THREE.Group; hips: THREE.Group; spine: THREE.Group; chest: THREE.Group; neck: THREE.Group; head: THREE.Group; face: THREE.Group;
  arms: { left: ArmChain; right: ArmChain };
  legs: { left: LegChain; right: LegChain };
  materials: { top: THREE.Material; skin: THREE.Material; trousers: THREE.Material; hair: THREE.Material; glove: THREE.Material };
  torsoRadius(y: number): { rx: number; rz: number };
}

function group(parent: THREE.Object3D, name: string, pos: V3): THREE.Group { const g = new THREE.Group(); g.name = name; g.position.set(...pos); parent.add(g); return g; }

export function buildHumanFigure(outfit: HumanOutfit): HumanFigure {
  const build = outfit.build ?? 1;
  const skin = mat('skin', outfit.skin, { roughness: 0.75 });
  const lip = mat('skin', shade(outfit.skin, 0.8), { roughness: 0.6 });
  const top = mat(outfit.top === 'blazer' ? 'fabric' : 'techwear', outfit.topColor, { roughness: outfit.top === 'blazer' ? 0.9 : 0.84 });
  const topTrim = mat('techwear', shade(outfit.topColor, 0.72), { roughness: 0.88 });
  const topInner = mat('techwear', shade(outfit.topColor, 0.55), { roughness: 0.9, side: THREE.DoubleSide });
  const trousers = mat(outfit.trouserKind === 'slacks' ? 'fabric' : 'denim', outfit.trousers, { roughness: 0.88 });
  const hair = mat('hair', outfit.hair, { roughness: 0.68 });
  const glove = outfit.gloves ? mat('polymer', outfit.gloves, { roughness: 0.72 }) : skin;
  const dark = mat('polymer', '#1f2226', { roughness: 0.5 });

  const root = new THREE.Group(); root.name = 'figure';
  root.scale.setScalar(outfit.scale ?? 1);
  const hips = group(root, 'hips', [0, BODY.hipY, 0]);
  const spine = group(hips, 'spine', BODY.spine);
  const chest = group(spine, 'chest', BODY.chest);

  // ── pelvis + trousers seat
  part(hips, loftGeometry([
    { y: -0.15, rx: 0.135, rz: 0.092, p: 2.4 }, { y: -0.1, rx: 0.157, rz: 0.1, p: 2.6 },
    { y: 0.0, rx: 0.163, rz: 0.104, p: 2.7 }, { y: 0.08, rx: 0.158, rz: 0.102, p: 2.7 },
  ]), trousers);

  // ── torso: ribcage tapering to a narrower waist, sloped trapezius into the collar
  const torsoSections: LoftSection[] = [
    { y: -0.235, rx: 0.158, rz: 0.104 }, { y: -0.17, rx: 0.15, rz: 0.098 }, { y: -0.08, rx: 0.158, rz: 0.106, z: -0.004 },
    { y: 0.02, rx: 0.175, rz: 0.118, z: -0.008 }, { y: 0.1, rx: 0.186, rz: 0.118, z: -0.006 }, { y: 0.15, rx: 0.184, rz: 0.108 },
    { y: 0.185, rx: 0.158, rz: 0.092, z: 0.004 }, { y: 0.205, rx: 0.105, rz: 0.078, z: 0.008 }, { y: 0.215, rx: 0.07, rz: 0.062, z: 0.01 },
  ].map((s) => ({ ...s, rx: s.rx * build, p: 2.8 }));
  part(chest, loftGeometry(torsoSections, 32), top);
  const torsoRadius = (y: number) => {
    for (let i = 0; i < torsoSections.length - 1; i += 1) {
      const a = torsoSections[i], b = torsoSections[i + 1];
      if (y >= a.y && y <= b.y) { const t = (y - a.y) / (b.y - a.y); return { rx: THREE.MathUtils.lerp(a.rx, b.rx, t), rz: THREE.MathUtils.lerp(a.rz, b.rz, t) }; }
    }
    return { rx: torsoSections[0].rx, rz: torsoSections[0].rz };
  };
  // hem band
  part(chest, loftGeometry([{ y: -0.245, rx: 0.163 * build, rz: 0.108 }, { y: -0.205, rx: 0.158 * build, rz: 0.104 }], 28, false), topTrim);

  // ── neck + head
  const neck = group(chest, 'neck', BODY.neck);
  part(neck, new THREE.CylinderGeometry(0.05, 0.058, 0.13, 16), skin, [0, 0.03, 0.004]);
  part(neck, new THREE.SphereGeometry(0.03, 10, 8), skin, [0, 0.035, -0.035], [0, 0, 0], [1.1, 1.4, 0.8]); // larynx / jaw line fill
  const head = group(neck, 'head', BODY.headPivot);
  const face = group(head, 'face', BODY.skull);
  part(face, headGeometry(), skin);
  buildFace(face, outfit, skin, lip, hair);

  // ── collar treatments
  if (outfit.top === 'hoodie') {
    part(chest, new THREE.CylinderGeometry(0.074, 0.09, 0.08, 22, 1, true), topInner, [0, 0.235, 0.008]);
    part(chest, new THREE.TorusGeometry(0.076, 0.012, 8, 24), topTrim, [0, 0.274, 0.008], [Math.PI / 2, 0, 0]);
    const hood = part(chest, new THREE.SphereGeometry(1, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.5), topTrim, [0, 0.17, 0.112], [-1.25, 0, 0], [0.14 * build, 0.1, 0.07]);
    hood.name = '';
    part(chest, rbox(0.012, 0.09, 0.008, 0.003), mat('gunmetal'), [0, 0.215, -0.08], [-0.35, 0, 0]); // zipper pull track
    const cord = mat('fabric', '#e4e0d6');
    for (const x of [-0.032, 0.032]) { part(chest, new THREE.CylinderGeometry(0.004, 0.004, 0.13, 5), cord, [x, 0.15, -0.105], [0.15, 0, 0]); part(chest, new THREE.CylinderGeometry(0.007, 0.007, 0.018, 6), dark, [x, 0.08, -0.115]); }
  } else if (outfit.top === 'blazer') {
    const shirt = mat('fabric', outfit.shirtColor ?? '#e9e6df', { roughness: 0.82 });
    part(chest, new THREE.CylinderGeometry(0.06, 0.066, 0.05, 20, 1, true), shirt, [0, 0.235, 0.008]);
    part(chest, rbox(0.085, 0.2, 0.012, 0.004), shirt, [0, 0.11, -0.112], [-0.28, 0, 0]);
    for (const s of [-1, 1]) {
      part(chest, rbox(0.05, 0.035, 0.008, 0.003), shirt, [s * 0.03, 0.225, -0.06], [-0.5, 0, s * 0.6]); // collar points
      part(chest, rbox(0.06, 0.24, 0.014, 0.006), top, [s * 0.056, 0.085, -0.118], [-0.12, s * 0.12, -s * 0.36]); // lapels
    }
    if (outfit.tieColor) part(chest, rbox(0.032, 0.2, 0.008, 0.004), mat('fabric', outfit.tieColor, { roughness: 0.6 }), [0, 0.1, -0.122], [-0.22, 0, 0]);
    const button = mat('polymer', '#2a2420', { roughness: 0.4 });
    for (const y of [-0.06, -0.14]) part(chest, new THREE.CylinderGeometry(0.008, 0.008, 0.006, 10), button, [0.02, y, -0.108], [Math.PI / 2, 0, 0]);
    // tailored skirt below the waist
    part(chest, loftGeometry([{ y: -0.34, rx: 0.172 * build, rz: 0.118 }, { y: -0.24, rx: 0.16 * build, rz: 0.106 }], 28, false), top);
    part(chest, rbox(0.07, 0.012, 0.03, 0.004), topTrim, [0.1 * build, -0.18, -0.098]); // pocket flap
  } else if (outfit.top === 'shirt') {
    const collar = mat('fabric', outfit.topColor, { roughness: 0.85 });
    part(chest, new THREE.CylinderGeometry(0.06, 0.066, 0.045, 20, 1, true), collar, [0, 0.235, 0.008]);
    for (const s of [-1, 1]) part(chest, rbox(0.055, 0.04, 0.008, 0.003), collar, [s * 0.035, 0.222, -0.062], [-0.5, 0, s * 0.55]);
    part(chest, rbox(0.022, 0.38, 0.006, 0.002), topTrim, [0, 0.0, -0.118], [0.04, 0, 0]);
  } else {
    part(chest, new THREE.CylinderGeometry(0.07, 0.082, 0.09, 22, 1, true), topTrim, [0, 0.24, 0.008]);
    part(chest, new THREE.TorusGeometry(0.072, 0.01, 6, 24), topTrim, [0, 0.284, 0.008], [Math.PI / 2, 0, 0]);
    part(chest, rbox(0.012, 0.4, 0.006, 0.002), mat('titanium', '#c9cbc8'), [0, 0.02, -0.12], [0.05, 0, 0]);
  }

  // ── arms
  const makeArm = (side: 1 | -1): ArmChain => {
    const shoulder = new THREE.Vector3(BODY.shoulder[0] * side * build, BODY.shoulder[1], BODY.shoulder[2]);
    const upper = group(chest, side > 0 ? 'rightUpperArm' : 'leftUpperArm', shoulder.toArray() as V3);
    part(upper, new THREE.SphereGeometry(0.06, 16, 12), top, [side * 0.004, -0.012, 0], [0, 0, 0], [1, 1.08, 1.05]); // deltoid
    part(upper, new THREE.CylinderGeometry(0.054, 0.044, BODY.upperArm, 14), top, [0, -BODY.upperArm / 2, 0]);
    const fore = group(upper, side > 0 ? 'rightForearm' : 'leftForearm', [0, -BODY.upperArm, 0]);
    part(fore, new THREE.SphereGeometry(0.045, 12, 10), top, [0, 0, 0]);
    if (outfit.rolledSleeves) {
      part(fore, new THREE.CylinderGeometry(0.05, 0.048, 0.055, 14), topTrim, [0, -0.03, 0]);
      part(fore, new THREE.CylinderGeometry(0.04, 0.03, BODY.forearm - 0.03, 14), skin, [0, -BODY.forearm / 2 - 0.015, 0]);
    } else {
      part(fore, new THREE.CylinderGeometry(0.045, 0.036, BODY.forearm - 0.02, 14), top, [0, -BODY.forearm / 2 + 0.01, 0]);
      part(fore, new THREE.CylinderGeometry(0.038, 0.037, 0.035, 14), topTrim, [0, -BODY.forearm + 0.03, 0]);
    }
    part(fore, new THREE.CylinderGeometry(0.028, 0.03, 0.04, 10), outfit.gloves ? glove : skin, [0, -BODY.forearm, 0]);
    const hand = group(fore, side > 0 ? 'rightHand' : 'leftHand', [0, -BODY.forearm, 0]);
    buildHand(hand, side, glove);
    return { side, upper, fore, hand, shoulder, L1: BODY.upperArm, L2: BODY.forearm, palm: BODY.palm };
  };

  // ── legs
  const shoeUpper = outfit.shoes === 'loafer' ? mat('leather', outfit.shoeColor ?? '#4a3426', { roughness: 0.45 }) : outfit.shoes === 'boot' ? mat('leather', outfit.shoeColor ?? MATERIAL_SWATCHES.bootUpper) : mat('fabric', outfit.shoeColor ?? '#55595e', { roughness: 0.8 });
  const sole = outfit.shoes === 'sneaker' ? mat('rubber', '#d6d2c8', { roughness: 0.8 }) : mat('rubber', MATERIAL_SWATCHES.bootSole);
  const makeLeg = (side: 1 | -1): LegChain => {
    const hip = new THREE.Vector3(BODY.hipJoint[0] * side, BODY.hipJoint[1], BODY.hipJoint[2]);
    const thigh = group(hips, side > 0 ? 'rightThigh' : 'leftThigh', hip.toArray() as V3);
    part(thigh, new THREE.CylinderGeometry(0.086, 0.06, BODY.thigh, 16), trousers, [0, -BODY.thigh / 2, 0], [0, 0, 0], [1, 1, 1.06]);
    part(thigh, new THREE.SphereGeometry(0.085, 14, 10), trousers, [side * -0.005, -0.01, 0.005], [0, 0, 0], [1, 0.8, 1.1]); // glute / hip fill
    const shin = group(thigh, side > 0 ? 'rightShin' : 'leftShin', [0, -BODY.thigh, 0]);
    part(shin, new THREE.SphereGeometry(0.061, 14, 10), trousers, [0, 0, -0.004]);
    part(shin, new THREE.CylinderGeometry(0.058, 0.046, BODY.shin, 14), trousers, [0, -BODY.shin / 2, 0]);
    part(shin, new THREE.SphereGeometry(1, 12, 10), trousers, [0, -0.13, 0.016], [0, 0, 0], [0.052, 0.11, 0.05]); // calf
    part(shin, new THREE.CylinderGeometry(0.054, 0.058, 0.05, 14), trousers, [0, -BODY.shin + 0.06, 0]); // hem break
    const foot = group(shin, side > 0 ? 'rightFoot' : 'leftFoot', [0, -BODY.shin, 0]);
    buildShoe(foot, outfit.shoes, shoeUpper, sole);
    return { side, thigh, shin, foot, hip, L1: BODY.thigh, L2: BODY.shin };
  };

  const fig: HumanFigure = {
    root, hips, spine, chest, neck, head, face,
    arms: { left: makeArm(-1), right: makeArm(1) },
    legs: { left: makeLeg(-1), right: makeLeg(1) },
    materials: { top, skin, trousers, hair, glove },
    torsoRadius,
  };
  // neutral standing pose
  solveLegIK(fig.legs.left, new THREE.Vector3(-BODY.hipJoint[0], BODY.ankle - BODY.hipY, -0.02));
  solveLegIK(fig.legs.right, new THREE.Vector3(BODY.hipJoint[0], BODY.ankle - BODY.hipY, 0.03));
  for (const arm of [fig.arms.left, fig.arms.right]) solveArmIK(arm, new THREE.Vector3(arm.side * 0.215 * build, -0.47, 0.02), new THREE.Vector3(arm.side * 0.2, 0, 1), new THREE.Vector3(-arm.side, 0, 0));
  return fig;
}

function buildHand(hand: THREE.Group, side: 1 | -1, glove: THREE.Material) {
  // fingers point down local −Y, palm faces local +Z
  part(hand, rbox(0.08, 0.092, 0.032, 0.013), glove, [0, -0.048, 0]);
  part(hand, rbox(0.076, 0.052, 0.03, 0.012), glove, [0, -0.096, 0.024], [-1.15, 0, 0]);
  part(hand, rbox(0.026, 0.058, 0.025, 0.011), glove, [-side * 0.044, -0.042, 0.022], [-0.55, 0, side * 0.45]);
  part(hand, rbox(0.07, 0.012, 0.03, 0.005), glove, [0, -0.002, 0], [0, 0, 0], [1.05, 1, 1.05]); // cuff seam
}

function buildShoe(foot: THREE.Group, kind: HumanOutfit['shoes'], upper: THREE.Material, sole: THREE.Material) {
  const lace = mat('fabric', kind === 'sneaker' ? '#e7e3da' : '#2a2724', { roughness: 0.9 });
  const soleH = kind === 'loafer' ? 0.018 : kind === 'sneaker' ? 0.032 : 0.03;
  part(foot, rbox(0.1, soleH, 0.27, 0.012), sole, [0, -BODY.ankle + soleH / 2, -0.055]);
  part(foot, rbox(0.094, 0.07, 0.215, 0.032), upper, [0, -BODY.ankle + soleH + 0.03, -0.058]);
  part(foot, new THREE.SphereGeometry(1, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2), upper, [0, -BODY.ankle + soleH + 0.012, -0.135], [0, 0, 0], [0.047, 0.045, 0.06]); // toe box
  const collarH = kind === 'boot' ? 0.12 : kind === 'sneaker' ? 0.07 : 0.035;
  part(foot, new THREE.CylinderGeometry(0.05, 0.054, collarH, 14), upper, [0, -BODY.ankle + soleH + collarH / 2 + 0.02, 0.012]);
  if (kind !== 'loafer') for (let i = 0; i < 4; i += 1) part(foot, rbox(0.05, 0.006, 0.008, 0.002), lace, [0, -BODY.ankle + soleH + 0.068 - i * 0.008 + (kind === 'boot' ? 0.012 : 0), -0.02 - i * 0.03], [0.3, 0, 0]);
  if (kind === 'boot') part(foot, rbox(0.104, 0.018, 0.08, 0.006), sole, [0, -BODY.ankle + soleH + 0.01, 0.045]); // heel counter
}

function buildFace(face: THREE.Group, outfit: HumanOutfit, skin: THREE.Material, lip: THREE.Material, hair: THREE.Material) {
  const eye = mat('polymer', '#221b17', { roughness: 0.22 });
  const white = mat('fabric', '#e8e3da', { roughness: 0.4 });
  for (const s of [-1, 1]) {
    part(face, new THREE.SphereGeometry(0.0115, 10, 8), white, [s * 0.031, 0.012, -0.079]);
    part(face, new THREE.SphereGeometry(0.0062, 8, 6), eye, [s * 0.031, 0.012, -0.089]);
    part(face, rbox(0.03, 0.007, 0.01, 0.003), hair, [s * 0.031, 0.033, -0.09], [0, 0, s * -0.12]); // brows
    part(face, new THREE.SphereGeometry(1, 10, 8), skin, [s * 0.079, -0.004, 0.008], [0, 0, 0], [0.012, 0.03, 0.019]); // ears
  }
  part(face, new THREE.ConeGeometry(0.017, 0.048, 6), skin, [0, -0.016, -0.094], [-Math.PI / 2 - 0.32, 0, 0], [0.85, 1, 1]); // nose
  part(face, new THREE.SphereGeometry(1, 10, 6), skin, [0, -0.034, -0.1], [0, 0, 0], [0.013, 0.01, 0.011]); // nose tip
  part(face, rbox(0.034, 0.008, 0.01, 0.003), lip, [0, -0.06, -0.09]);
  if (outfit.moustache) part(face, rbox(0.046, 0.012, 0.014, 0.005), hair, [0, -0.047, -0.096]);

  // hair / headwear
  const tilt = group(face, 'hairline', [0, 0.008, 0.004]);
  const style = outfit.hairStyle;
  if (style === 'beanie') {
    const knit = mat('techwear', outfit.hatColor ?? '#3a3f45', { roughness: 0.95 });
    tilt.rotation.x = 0.22;
    part(tilt, new THREE.SphereGeometry(1, 28, 14, 0, Math.PI * 2, 0, Math.PI * 0.53), knit, [0, 0.012, 0], [0, 0, 0], [0.088, 0.13, 0.108]);
    part(tilt, new THREE.TorusGeometry(1, 0.11, 8, 28), knit, [0, 0.008, 0], [Math.PI / 2, 0, 0], [0.09, 0.11, 0.028]);
    part(face, new THREE.SphereGeometry(1, 16, 10), hair, [0, -0.02, 0.04], [0, 0, 0], [0.082, 0.07, 0.07]); // hair at the nape
  } else if (style === 'cap') {
    const cap = mat('techwear', outfit.hatColor ?? '#2f3439', { roughness: 0.9 });
    tilt.rotation.x = 0.12;
    part(tilt, new THREE.SphereGeometry(1, 28, 12, 0, Math.PI * 2, 0, Math.PI * 0.5), cap, [0, 0.03, 0], [0, 0, 0], [0.087, 0.1, 0.108]);
    part(tilt, new THREE.CylinderGeometry(1, 1, 0.007, 24, 1, false, Math.PI / 2, Math.PI), cap, [0, 0.032, -0.07], [-0.12, 0, 0], [0.085, 1, 0.09]);
    part(tilt, new THREE.SphereGeometry(0.008, 8, 6), cap, [0, 0.13, 0]);
    part(face, new THREE.SphereGeometry(1, 16, 10), hair, [0, 0.0, 0.03], [0, 0, 0], [0.083, 0.085, 0.085]);
  } else {
    const grey = style === 'grey';
    tilt.rotation.x = grey ? 0.45 : style === 'buzz' ? 0.32 : 0.28;
    const k = style === 'buzz' ? 1.02 : 1.06;
    part(tilt, new THREE.SphereGeometry(1, 28, 14, 0, Math.PI * 2, 0, Math.PI * 0.52), hair, [0, 0.004, 0], [0, 0, 0], [0.079 * k, 0.119 * k, 0.1 * k]);
    part(face, new THREE.SphereGeometry(1, 16, 10, -0.35, Math.PI + 0.7, Math.PI * 0.3, Math.PI * 0.42), hair, [0, 0.0, 0.012], [0, 0, 0], [0.082, 0.11, 0.098]); // sides & back
    if (style === 'swept') part(tilt, new THREE.SphereGeometry(1, 16, 10), hair, [0.012, 0.1, -0.045], [0.3, 0, 0.2], [0.06, 0.03, 0.05]);
    if (style === 'bun') part(face, new THREE.SphereGeometry(0.034, 14, 10), hair, [0, 0.07, 0.1]);
    if (style === 'short') part(tilt, rbox(0.1, 0.022, 0.05, 0.01), hair, [0, 0.112, -0.055], [0.35, 0, 0]);
    if (grey) for (const s of [-1, 1]) part(face, rbox(0.012, 0.05, 0.05, 0.006), hair, [s * 0.078, 0.02, 0.005]); // temples
  }

  if (outfit.glasses && outfit.glasses !== 'none') {
    const smart = outfit.glasses === 'smart';
    const frame = mat('polymer', smart ? '#2a2f35' : '#5a3b28', { roughness: 0.35 });
    const lens = getPbrMaterial('optic', smart ? { color: MATERIAL_SWATCHES.lens, emissive: '#2a8fa0', emissiveIntensity: 0.55, opacity: 0.55 } : { color: '#dfe9ee', emissive: '#000000', emissiveIntensity: 0, opacity: 0.25 });
    const g = group(face, 'glasses', [0, 0.012, -0.1]);
    for (const s of [-1, 1]) {
      const lm = smart ? part(g, rbox(0.04, 0.024, 0.004, 0.006), lens, [s * 0.032, 0, 0]) : part(g, new THREE.CylinderGeometry(0.016, 0.016, 0.003, 18), lens, [s * 0.031, 0, 0], [Math.PI / 2, 0, 0], [1.15, 1, 1]);
      lm.userData.keep = true;
      part(g, smart ? rbox(0.044, 0.005, 0.006, 0.002) : new THREE.TorusGeometry(0.0175, 0.0022, 5, 20), frame, smart ? [s * 0.032, 0.013, 0] : [s * 0.031, 0, 0], [0, 0, 0], smart ? 1 : [1.15, 1, 1]);
      part(g, rbox(0.004, 0.004, 0.1, 0.0015), frame, [s * 0.075, 0.006, 0.05], [0, s * 0.06, 0]); // temple arms
    }
    part(g, rbox(0.016, 0.004, 0.005, 0.0015), frame, [0, 0.006, 0]);
  }
  if (outfit.headset || outfit.headphones) {
    const big = !!outfit.headphones;
    const shell = mat('polymer', big ? '#2b2e33' : '#32373d', { roughness: 0.55 });
    const pad = mat('leather', '#1e2023', { roughness: 0.7 });
    part(face, new THREE.TorusGeometry(1, big ? 0.075 : 0.05, 8, 28, Math.PI), shell, [0, big ? -0.002 : -0.006, 0.006], [0, 0, 0], [big ? 0.099 : 0.092, big ? 0.142 : 0.138, big ? 0.16 : 0.12]);
    for (const s of [-1, 1]) {
      if (!big && s > 0) { part(face, new THREE.CylinderGeometry(0.018, 0.018, 0.012, 14), shell, [s * 0.088, -0.006, 0.006], [0, 0, Math.PI / 2]); continue; }
      part(face, new THREE.CylinderGeometry(big ? 0.046 : 0.034, big ? 0.046 : 0.034, big ? 0.032 : 0.022, 20), shell, [s * (big ? 0.1 : 0.092), -0.008, 0.006], [0, 0, Math.PI / 2]);
      part(face, new THREE.TorusGeometry(big ? 0.036 : 0.026, 0.009, 8, 18), pad, [s * (big ? 0.084 : 0.08), -0.008, 0.006], [0, Math.PI / 2, 0]);
    }
    if (!big) { // boom mic from the left cup to the mouth corner
      strut(face, [-0.098, -0.016, -0.004], [-0.05, -0.062, -0.085], 0.0035, shell, 0.003);
      part(face, new THREE.CapsuleGeometry(0.008, 0.012, 4, 8), pad, [-0.045, -0.064, -0.09], [0, 0, Math.PI / 2 + 0.5]);
    }
  }
}

// ───────────────────────────────────────────── IK
const _dir = new THREE.Vector3(), _perp = new THREE.Vector3(), _elbow = new THREE.Vector3(), _wrist = new THREE.Vector3(), _y = new THREE.Vector3(), _x = new THREE.Vector3(), _z = new THREE.Vector3();
const RIGHT = new THREE.Vector3(1, 0, 0), LEFT = new THREE.Vector3(-1, 0, 0);
const _m = new THREE.Matrix4(), _qU = new THREE.Quaternion(), _qF = new THREE.Quaternion();
function basisQuat(yAxis: THREE.Vector3, zHint: THREE.Vector3, out: THREE.Quaternion) {
  _y.copy(yAxis).normalize();
  _x.crossVectors(_y, zHint);
  if (_x.lengthSq() < 1e-6) _x.crossVectors(_y, Math.abs(_y.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0));
  _x.normalize();
  _z.crossVectors(_x, _y);
  return out.setFromRotationMatrix(_m.makeBasis(_x, _y, _z));
}

/** Place the palm centre on `target` (chest-local). `pole` picks the elbow side, `palmNormal` turns the hand. */
export function solveArmIK(arm: ArmChain, target: THREE.Vector3, pole: THREE.Vector3, palmNormal: THREE.Vector3) {
  const S = arm.shoulder, L1 = arm.L1, L2 = arm.L2 + arm.palm;
  _dir.subVectors(target, S);
  const raw = _dir.length() || 1e-4;
  _dir.divideScalar(raw);
  const d = THREE.MathUtils.clamp(raw, Math.abs(L1 - L2) + 0.02, L1 + L2 - 0.003);
  const cosA = THREE.MathUtils.clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1), sinA = Math.sqrt(1 - cosA * cosA);
  _perp.copy(pole).addScaledVector(_dir, -pole.dot(_dir));
  if (_perp.lengthSq() < 1e-6) _perp.set(0, 0, 1).addScaledVector(_dir, -_dir.z);
  _perp.normalize();
  _elbow.copy(S).addScaledVector(_dir, L1 * cosA).addScaledVector(_perp, L1 * sinA);
  _wrist.copy(S).addScaledVector(_dir, d);
  basisQuat(_y.subVectors(S, _elbow), arm.side > 0 ? RIGHT : LEFT, _qU);
  basisQuat(_y.subVectors(_elbow, _wrist), palmNormal, _qF);
  arm.upper.quaternion.copy(_qU);
  arm.fore.quaternion.copy(_qU.invert().multiply(_qF));
}

/** Sagittal-plane leg IK: ankle target in hips-local space. The sole is kept level (+ optional toe pitch). */
export function solveLegIK(leg: LegChain, ankle: THREE.Vector3, footPitch = 0) {
  const vy = ankle.y - leg.hip.y, vz = ankle.z - leg.hip.z;
  const base = Math.atan2(-vz, -vy);
  const d = THREE.MathUtils.clamp(Math.hypot(vy, vz), 0.12, leg.L1 + leg.L2 - 0.001);
  const a = Math.acos(THREE.MathUtils.clamp((leg.L1 ** 2 + d * d - leg.L2 ** 2) / (2 * leg.L1 * d), -1, 1));
  const b = Math.acos(THREE.MathUtils.clamp((leg.L1 ** 2 + leg.L2 ** 2 - d * d) / (2 * leg.L1 * leg.L2), -1, 1));
  leg.thigh.rotation.set(base + a, 0, leg.side * 0.02);
  leg.shin.rotation.set(-(Math.PI - b), 0, 0);
  leg.foot.rotation.set(-(base + a) + (Math.PI - b) + footPitch, 0, -leg.side * 0.02);
}
