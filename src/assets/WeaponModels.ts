import * as THREE from 'three';
import { getPbrMaterial } from './PbrMaterials';
import type { WeaponId as CanonicalWeaponId } from '../shared/types';

export type WeaponId = CanonicalWeaponId;
export type ViewMode = 'first_person' | 'third_person';
export interface WeaponVisual { group: THREE.Group; muzzlePoint: THREE.Object3D; ejectionPoint: THREE.Object3D; opticPoint: THREE.Object3D; magazineMesh: THREE.Object3D; boltMesh: THREE.Object3D; animateFire(kick?: number): void; animateReload(progress: number): void; dispose(): void; }

const specs: Record<WeaponId, { label: string; length: number; body: number; color: number; fireRate: number }> = {
  compiler_ar: { label: 'SIG-556 COMPILER', length: 1.02, body: 0.34, color: 0x252a30, fireRate: 7 },
  race_smg: { label: 'MP-9 RACECONDITION', length: 0.68, body: 0.29, color: 0x191f24, fireRate: 14 },
  stacktrace_dmr: { label: 'M14-EBR STACKTRACE', length: 1.28, body: 0.39, color: 0x4c5559, fireRate: 3 },
  gc_shotgun: { label: 'M870 GARBAGECOLLECTOR', length: 0.96, body: 0.42, color: 0x30363b, fireRate: 1.2 },
  hotfix_pistol: { label: 'P226 HOTFIX', length: 0.38, body: 0.2, color: 0x242a2e, fireRate: 5 },
};
function mesh(g: THREE.Group, geometry: THREE.BufferGeometry, material: THREE.Material, position: THREE.Vector3 | [number, number, number] = [0, 0, 0]) { const m = new THREE.Mesh(geometry, material); m.position.set(...(position instanceof THREE.Vector3 ? position.toArray() as [number, number, number] : position)); m.castShadow = true; m.receiveShadow = true; g.add(m); return m; }
function addCylinder(g: THREE.Group, radius: number, depth: number, material: THREE.Material, pos: [number, number, number], rotation: [number, number, number] = [0, 0, Math.PI / 2]) { return mesh(g, new THREE.CylinderGeometry(radius, radius * 0.96, depth, 12), material, pos).rotation.set(...rotation); }
function mountPoint(g: THREE.Group, name: string, pos: [number, number, number]) { const o = new THREE.Object3D(); o.name = name; o.position.set(...pos); g.add(o); return o; }

export function createWeaponModel(weaponId: WeaponId, viewMode: ViewMode = 'third_person'): WeaponVisual {
  const spec = specs[weaponId] ?? specs.compiler_ar;
  const group = new THREE.Group(); group.name = spec.label; group.userData.weaponId = weaponId; group.scale.setScalar(viewMode === 'first_person' ? 1.04 : 1);
  const gunmetal = getPbrMaterial('gunmetal', { color: spec.color }); const polymer = getPbrMaterial('polymer'); const carbon = getPbrMaterial('carbon'); const optic = getPbrMaterial('optic', { emissive: 0x113b53, emissiveIntensity: 0.8 }); const accent = getPbrMaterial('titanium', { color: 0x879399 });
  const body = mesh(group, new THREE.BoxGeometry(spec.body, 0.17, 0.16), gunmetal, [0, 0, 0]);
  const grip = mesh(group, new THREE.BoxGeometry(0.13, 0.30, 0.12), polymer, [-spec.length * 0.22, -0.21, 0]); grip.rotation.z = weaponId === 'hotfix_pistol' ? 0.1 : -0.18;
  const barrel = addCylinder(group, weaponId === 'gc_shotgun' ? 0.055 : 0.035, spec.length * 0.65, gunmetal, [spec.length * 0.43, 0.02, 0]);
  if (weaponId === 'stacktrace_dmr') { addCylinder(group, 0.07, 0.38, carbon, [-spec.length * 0.38, -0.02, 0]); }
  if (weaponId !== 'hotfix_pistol') {
    const mag = mesh(group, new THREE.BoxGeometry(0.12, weaponId === 'gc_shotgun' ? 0.12 : 0.31, 0.10), polymer, [-spec.length * 0.08, -0.22, 0]);
    mag.rotation.z = weaponId === 'race_smg' ? -0.08 : 0.12;
  }
  const rail = mesh(group, new THREE.BoxGeometry(spec.length * 0.52, 0.035, 0.11), carbon, [spec.length * 0.05, 0.13, 0]);
  const opticBody = mesh(group, new THREE.BoxGeometry(weaponId === 'stacktrace_dmr' ? 0.26 : 0.17, 0.09, 0.10), weaponId === 'stacktrace_dmr' ? gunmetal : polymer, [0.07, 0.22, 0]);
  mesh(group, new THREE.BoxGeometry(0.09, 0.012, 0.012), optic, [0.07, 0.27, -0.055]);
  if (weaponId === 'gc_shotgun') { addCylinder(group, 0.052, spec.length * 0.48, polymer, [0.13, -0.10, 0]); mesh(group, new THREE.BoxGeometry(0.22, 0.10, 0.17), polymer, [0.15, -0.01, 0]); }
  if (weaponId === 'race_smg') { addCylinder(group, 0.06, 0.22, carbon, [0.18, -0.13, 0]); }
  if (weaponId === 'hotfix_pistol') { mesh(group, new THREE.BoxGeometry(0.27, 0.06, 0.16), gunmetal, [0.08, 0.16, 0]); mesh(group, new THREE.BoxGeometry(0.11, 0.025, 0.09), accent, [0.18, -0.05, 0]); }
  const muzzlePoint = mountPoint(group, 'muzzlePoint', [spec.length * 0.78, 0.02, 0]);
  const ejectionPoint = mountPoint(group, 'ejectionPoint', [0.10, 0.13, -0.10]);
  const opticPoint = mountPoint(group, 'opticPoint', [0.07, 0.30, 0]);
  const magazineMesh = group.children.find((child) => child !== body && child.position.y < -0.15) ?? grip;
  const boltMesh = mesh(group, new THREE.BoxGeometry(0.12, 0.04, 0.04), accent, [0.02, 0.13, -0.09]);
  const baseZ = group.position.z;
  let recoil = 0;
  return { group, muzzlePoint, ejectionPoint, opticPoint, magazineMesh, boltMesh,
    animateFire(kick = 0.045) { recoil = Math.max(recoil, kick); },
    animateReload(progress) { const p = THREE.MathUtils.clamp(progress, 0, 1); boltMesh.position.x = 0.02 - Math.sin(p * Math.PI) * 0.08; magazineMesh.rotation.z = Math.sin(p * Math.PI) * 0.18; },
    dispose() { group.traverse((o) => { const m = o as THREE.Mesh; if (m.geometry) m.geometry.dispose(); }); },
  };
}

export class FirstPersonViewModel {
  readonly group: THREE.Group; weapon: WeaponVisual; private clock = 0; private ads = 0; private bob = 0; private targetAds = 0;
  constructor(private readonly camera: THREE.Camera, weaponId: WeaponId = 'compiler_ar') { this.group = new THREE.Group(); this.weapon = createWeaponModel(weaponId, 'first_person'); this.group.add(this.weapon.group); const sleeve = getPbrMaterial('techwear', { color: 0x222b30 }); const glove = getPbrMaterial('polymer', { color: 0x161b1f }); const leftArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.34, 4, 8), sleeve); leftArm.position.set(-0.15, -0.08, 0.03); leftArm.rotation.z = -0.45; const rightArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.34, 4, 8), sleeve); rightArm.position.set(0.16, -0.1, 0.02); rightArm.rotation.z = 0.4; const leftGlove = new THREE.Mesh(new THREE.SphereGeometry(0.075, 8, 6), glove); leftGlove.position.set(-0.08, -0.22, -0.2); const rightGlove = new THREE.Mesh(new THREE.SphereGeometry(0.075, 8, 6), glove); rightGlove.position.set(0.1, -0.2, -0.2); this.group.add(leftArm, rightArm, leftGlove, rightGlove); this.group.position.set(0.24, -0.28, -0.58); this.camera.add(this.group); }
  setWeapon(weaponId: WeaponId) { this.group.remove(this.weapon.group); const next = createWeaponModel(weaponId, 'first_person'); this.group.add(next.group); this.weapon = next; }
  setAim(aiming: boolean) { this.targetAds = aiming ? 1 : 0; }
  update(dt: number, movement = 0, sprinting = false) { this.clock += dt; this.ads = THREE.MathUtils.damp(this.ads, this.targetAds, 12, dt); this.bob += dt * (sprinting ? 11 : 7) * Math.max(0.15, movement); const sway = Math.sin(this.clock * 1.7) * 0.004; this.group.position.x = 0.24 + sway - this.ads * 0.11; this.group.position.y = -0.28 + Math.sin(this.bob) * 0.012 + Math.cos(this.clock * 2.2) * 0.004 + this.ads * 0.08; this.group.rotation.y = Math.sin(this.clock * 1.2) * 0.008; this.group.rotation.x = Math.cos(this.bob) * 0.012; }
  fire() { this.weapon.animateFire(0.055); }
  reload(progress: number) { this.weapon.animateReload(progress); }
  dispose() { this.camera.remove(this.group); this.weapon.dispose(); }
}
