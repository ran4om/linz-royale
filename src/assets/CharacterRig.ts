import * as THREE from 'three';
import { getPbrMaterial, getGlowMaterial, MATERIAL_SWATCHES } from './PbrMaterials';
import { createWeaponModel, WeaponId, WeaponVisual } from './WeaponModels';
import { PLAYER_COLORS } from '../shared/constants';
import { BODY, bakeStatic, buildHumanFigure, loftGeometry, mat, part, rbox, shade, solveArmIK, solveLegIK, strut, type HairStyle, type HumanFigure } from './HumanFigure';

export type CharacterState = 'idle' | 'walk' | 'run' | 'sprint' | 'crouch' | 'slide' | 'jump' | 'fall' | 'aim' | 'fire' | 'reload' | 'hack' | 'eliminated';
export interface CharacterRigOptions {
  callsign?: string;
  teamColor?: THREE.ColorRepresentation;
  skinTone?: THREE.ColorRepresentation;
  showHealthplate?: boolean;
  weaponId?: WeaponId;
  /** Optional (additive): PlayerState.colorIndex → shoulder patch / nameplate accent when no teamColor is given. */
  colorIndex?: number;
  /** Optional (additive): override the jacket colour picked from the callsign. */
  jacketColor?: THREE.ColorRepresentation;
}

const NAMEPLATE_Y = 2.02;
/** Non-uniform: length, height, width — slims the chunky shared weapon blocks to real receiver proportions. */
const THIRD_PERSON_WEAPON_SCALE: [number, number, number] = [0.8, 0.72, 0.6];

function hashString(text: string) { let h = 2166136261; for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

function labelSprite(text: string, color: THREE.ColorRepresentation) {
  const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
  if (!canvas) return new THREE.Object3D();
  canvas.width = 512; canvas.height = 96;
  const ctx = canvas.getContext('2d')!;
  const [name, hp] = text.split('//').map((s) => s.trim());
  ctx.fillStyle = 'rgba(14,16,18,0.72)';
  ctx.beginPath(); ctx.roundRect(4, 10, 504, 76, 10); ctx.fill();
  ctx.fillStyle = new THREE.Color(color).getStyle();
  ctx.fillRect(4, 10, 8, 76);
  ctx.font = '600 44px "Barlow Condensed", "Arial Narrow", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ECE6DA';
  ctx.fillText(name ?? text, 32, 49, 360);
  if (hp) { ctx.textAlign = 'right'; ctx.fillStyle = '#A59F94'; ctx.font = '500 34px "Barlow Condensed", "Arial Narrow", sans-serif'; ctx.fillText(hp, 490, 50); }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false }));
  sprite.scale.set(1.0, 0.1875, 1);
  sprite.renderOrder = 10;
  return sprite;
}

function badgeTexture(callsign: string) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas'); c.width = 128; c.height = 192;
  const x = c.getContext('2d')!;
  x.fillStyle = MATERIAL_SWATCHES.lanyard; x.fillRect(0, 0, 128, 192);
  x.fillStyle = MATERIAL_SWATCHES.badge; x.fillRect(0, 0, 128, 44);
  x.fillStyle = '#15181b'; x.font = '700 26px "Barlow Condensed", "Arial Narrow", sans-serif'; x.fillText('JKU LINZ', 10, 31);
  x.font = '600 15px "Barlow Condensed", "Arial Narrow", sans-serif'; x.fillStyle = '#6b675f'; x.fillText('HACKATHON 26 · PARTICIPANT', 10, 66);
  x.fillStyle = '#15181b'; x.font = '700 28px "Barlow Condensed", "Arial Narrow", sans-serif'; x.fillText(callsign.slice(0, 9).toUpperCase(), 10, 100, 108);
  for (let i = 0; i < 36; i += 1) if ((hashString(callsign + i) & 3) !== 0) x.fillRect(12 + (i % 6) * 9, 118 + Math.floor(i / 6) * 9, 8, 8); // QR-ish block
  x.fillStyle = MATERIAL_SWATCHES.badge; x.fillRect(80, 118, 36, 54);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

let deckScreenMaterial: THREE.MeshStandardMaterial | undefined;
function getDeckScreenMaterial() {
  if (deckScreenMaterial) return deckScreenMaterial;
  let map: THREE.CanvasTexture | null = null;
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas'); c.width = 64; c.height = 96;
    const x = c.getContext('2d')!;
    x.fillStyle = '#071214'; x.fillRect(0, 0, 64, 96);
    x.fillStyle = '#4FB7B0'; x.fillRect(4, 4, 56, 10);
    const widths = [40, 28, 46, 20, 34, 44, 16, 30];
    widths.forEach((w, i) => { x.globalAlpha = i === 3 ? 1 : 0.65; x.fillStyle = i === 3 ? '#C8B560' : '#4FB7B0'; x.fillRect(6 + (i % 3) * 4, 22 + i * 8.5, w, 4); });
    map = new THREE.CanvasTexture(c); map.colorSpace = THREE.SRGBColorSpace;
  }
  deckScreenMaterial = new THREE.MeshStandardMaterial({ color: 0x0b1416, map, emissive: 0xffffff, emissiveMap: map, emissiveIntensity: map ? 1.3 : 0, roughness: 0.25, metalness: 0 });
  if (!map) deckScreenMaterial.emissive.set(MATERIAL_SWATCHES.deck);
  return deckScreenMaterial;
}

// ───────────────────────────────────────────── weapon handling data (weapon-local, unscaled)
interface GripData { right: THREE.Vector3; rightN: THREE.Vector3; left: THREE.Vector3; leftN: THREE.Vector3; mag: THREE.Vector3; }
const WEAPON_LENGTH: Record<WeaponId, number> = { compiler_ar: 1.02, race_smg: 0.68, stacktrace_dmr: 1.28, gc_shotgun: 0.96, hotfix_pistol: 0.38 };
function gripData(id: WeaponId): GripData {
  const L = WEAPON_LENGTH[id] ?? 1.02;
  const right = new THREE.Vector3(-L * 0.22 + 0.012, -0.135, 0.05);
  const up = new THREE.Vector3(0, 1, 0);
  const left = id === 'hotfix_pistol' ? new THREE.Vector3(-L * 0.22 + 0.004, -0.165, -0.05)
    : id === 'race_smg' ? new THREE.Vector3(0.18, -0.205, -0.005)
      : id === 'gc_shotgun' ? new THREE.Vector3(0.21, -0.165, -0.004)
        : new THREE.Vector3(Math.min(0.3, L * 0.24), -0.045, -0.012);
  return { right, rightN: new THREE.Vector3(0, 0, -1), left, leftN: id === 'hotfix_pistol' ? new THREE.Vector3(0, 0, 1) : up, mag: new THREE.Vector3(-L * 0.08, -0.24, -0.04) };
}

// ───────────────────────────────────────────── poses
interface Pose { hipY: number; lean: number; twist: number; px: number; py: number; pz: number; rx: number; ry: number; rz: number; stride: number; cadence: number; headPitch: number; headRoll: number; lz: number; rzF: number; lY: number; rY: number; }
const BASE: Pose = { hipY: BODY.hipY - 0.005, lean: -0.03, twist: -0.3, px: 0.06, py: -0.02, pz: -0.36, rx: -0.32, ry: 0, rz: 0, stride: 0, cadence: 6, headPitch: 0, headRoll: 0, lz: -0.09, rzF: 0.07, lY: BODY.ankle, rY: BODY.ankle };
const POSES: Record<CharacterState, Partial<Pose>> = {
  idle: {},
  walk: { hipY: 0.94, lean: -0.05, stride: 0.2, cadence: 6.6, lz: -0.01, rzF: 0.01 },
  run: { hipY: 0.925, lean: -0.11, stride: 0.3, cadence: 8.8, rx: -0.2, lz: 0, rzF: 0 },
  sprint: { hipY: 0.905, lean: -0.22, twist: -0.08, px: 0.0, py: 0.05, pz: -0.3, rx: 0.85, ry: 0.6, rz: 0.35, stride: 0.38, cadence: 10.8, lz: 0, rzF: 0 },
  crouch: { hipY: 0.6, lean: -0.3, twist: -0.32, px: 0.1, py: 0.12, pz: -0.38, rx: -0.05, lz: -0.2, rzF: 0.17, headPitch: 0.1 },
  slide: { hipY: 0.44, lean: 0.38, twist: -0.18, px: 0.08, py: 0.1, pz: -0.34, rx: 0.12, lz: -0.6, rzF: 0.05, lY: 0.1, rY: 0.1, headPitch: -0.25 },
  jump: { lean: -0.08, rx: -0.1, lz: -0.1, rzF: 0.1, lY: 0.33, rY: 0.24 },
  fall: { lean: 0.02, rx: -0.15, lz: -0.14, rzF: 0.12, lY: 0.2, rY: 0.12 },
  aim: { hipY: 0.945, lean: -0.06, twist: -0.32, px: 0.11, py: 0.2, pz: -0.38, rx: 0, headPitch: -0.08, headRoll: -0.1 },
  fire: { hipY: 0.945, lean: -0.07, twist: -0.32, px: 0.11, py: 0.2, pz: -0.38, rx: 0, headPitch: -0.08, headRoll: -0.1 },
  reload: { twist: -0.28, px: 0.05, py: 0.02, pz: -0.34, rx: 0.05, ry: 0.3, rz: 0.45, headPitch: -0.22 },
  hack: { twist: -0.05, px: 0.12, py: -0.2, pz: -0.2, rx: -1.25, ry: 0.3, rz: 0.25, headPitch: -0.45, lz: -0.03, rzF: 0.05 },
  eliminated: { hipY: 0.9, lean: 0.1, twist: 0, px: 0.15, py: -0.25, pz: -0.15, rx: -1.4 },
};

const smooth = (t: number) => t * t * (3 - 2 * t);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

export class CharacterRig extends THREE.Group {
  readonly height = 1.78; readonly root: THREE.Group; readonly weaponSocket: THREE.Object3D;
  private readonly joints: Record<string, THREE.Object3D> = {};
  private readonly figure: HumanFigure;
  private weapon?: WeaponVisual; private grips?: GripData;
  private state: CharacterState = 'idle'; private time = 0; private recoil = 0; private hitFlash = 0; private healthplate?: THREE.Object3D;
  private readonly pose: Pose = { ...BASE };
  private phase = 0; private reloadClock = 0;
  private readonly handL = new THREE.Vector3(); private readonly handR = new THREE.Vector3();
  private readonly poleL = new THREE.Vector3(-0.5, -0.85, 0.05); private readonly poleR = new THREE.Vector3(0.6, -0.75, 0.3);
  private readonly palmL = new THREE.Vector3(0, 1, 0); private readonly palmR = new THREE.Vector3(-1, 0, 0);
  private handsInit = false;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(options: CharacterRigOptions = {}) {
    super();
    this.name = options.callsign ? `operator-${options.callsign}` : 'operator';
    const seed = hashString(options.callsign ?? 'operator');
    const team = new THREE.Color(options.teamColor ?? (options.colorIndex !== undefined ? PLAYER_COLORS[options.colorIndex % PLAYER_COLORS.length] : PLAYER_COLORS[1 + (seed % (PLAYER_COLORS.length - 1))]));
    const hairStyles: HairStyle[] = ['short', 'beanie', 'cap', 'swept', 'buzz', 'bun'];
    const hairStyle = hairStyles[(seed >>> 5) % hairStyles.length];
    this.figure = buildHumanFigure({
      skin: options.skinTone ?? MATERIAL_SWATCHES.skin[(seed >>> 3) % MATERIAL_SWATCHES.skin.length],
      hair: MATERIAL_SWATCHES.hair[(seed >>> 8) % MATERIAL_SWATCHES.hair.length],
      hairStyle,
      hatColor: MATERIAL_SWATCHES.jackets[(seed >>> 15) % MATERIAL_SWATCHES.jackets.length],
      top: 'hoodie',
      topColor: options.jacketColor ?? MATERIAL_SWATCHES.jackets[seed % MATERIAL_SWATCHES.jackets.length],
      trousers: MATERIAL_SWATCHES.trousers[(seed >>> 11) % MATERIAL_SWATCHES.trousers.length],
      trouserKind: 'cargo',
      shoes: (seed >>> 13) % 2 ? 'boot' : 'sneaker',
      gloves: MATERIAL_SWATCHES.glove,
      glasses: 'smart',
      headset: true,
      build: 0.97,
    });
    this.root = this.figure.root;
    this.add(this.root);
    const f = this.figure;
    this.joints.head = f.head; this.joints.neck = f.neck; this.joints.chest = f.chest; this.joints.spine = f.spine; this.joints.hips = f.hips;
    this.joints.leftUpper = f.arms.left.upper; this.joints.leftFore = f.arms.left.fore; this.joints.rightUpper = f.arms.right.upper; this.joints.rightFore = f.arms.right.fore;
    this.joints.leftThigh = f.legs.left.thigh; this.joints.leftShin = f.legs.left.shin; this.joints.rightThigh = f.legs.right.thigh; this.joints.rightShin = f.legs.right.shin;

    this.buildTacticalGear(team, options.callsign ?? 'OPERATOR');
    bakeStatic(this.root);

    this.weaponSocket = new THREE.Object3D();
    this.weaponSocket.name = 'weaponMountSocket';
    f.chest.add(this.weaponSocket);

    if (options.showHealthplate !== false && options.callsign) {
      this.healthplate = labelSprite(`${options.callsign}  //  100`, team);
      this.healthplate.position.y = NAMEPLATE_Y;
      this.add(this.healthplate);
    }
    if (options.weaponId) this.attachWeapon(options.weaponId);
    this.update(0, 'idle');
  }

  private buildTacticalGear(team: THREE.Color, callsign: string) {
    const f = this.figure, chest = f.chest, hips = f.hips;
    const nylon = getPbrMaterial('nylon', { color: MATERIAL_SWATCHES.vest });
    const nylonDark = mat('nylon', shade(MATERIAL_SWATCHES.vest, 0.78));
    const webbing = mat('nylon', '#3b4148', { roughness: 0.75 });
    const metal = getPbrMaterial('gunmetal');
    const polymer = getPbrMaterial('polymer');
    const patch = mat('fabric', team, { roughness: 0.7 });
    const front = f.torsoRadius(0.0).rz + 0.008 + 0.016;

    // plate carrier
    part(chest, rbox(0.29, 0.27, 0.045, 0.016), nylon, [0, 0.0, -front - 0.012]);
    part(chest, rbox(0.3, 0.29, 0.045, 0.016), nylon, [0, 0.01, 0.128]);
    const cb = (y: number) => { const r = f.torsoRadius(y); return { y, rx: r.rx + 0.016, rz: r.rz + 0.016 }; };
    part(chest, loftGeometry([cb(-0.15), cb(-0.1), cb(-0.04)].map((s) => ({ ...s, p: 2.9 })), 30, false), nylonDark);
    for (const s of [-1, 1]) part(chest, rbox(0.065, 0.024, 0.27, 0.01), webbing, [s * 0.108, 0.206, 0.004], [0, 0, -s * 0.34]);
    const pz = -front - 0.012 - 0.042;
    for (const x of [-0.074, 0, 0.074]) {
      part(chest, rbox(0.066, 0.1, 0.042, 0.012), nylon, [x, -0.075, pz]);
      part(chest, rbox(0.07, 0.026, 0.048, 0.008), nylonDark, [x, -0.022, pz - 0.002]);
      part(chest, rbox(0.018, 0.012, 0.006, 0.003), webbing, [x, -0.04, pz - 0.026]);
    }
    // radio + antenna on left strap, cable up to the headset
    part(chest, rbox(0.048, 0.085, 0.032, 0.01), polymer, [-0.105, 0.11, -0.12], [0.2, 0, 0.15]);
    strut(chest, [-0.115, 0.15, -0.12], [-0.125, 0.27, -0.112], 0.004, polymer, 0.0025, 5);
    strut(chest, [-0.09, 0.15, -0.12], [-0.06, 0.26, -0.06], 0.0035, polymer, 0.0035, 5);

    // JKU hackathon lanyard + ID badge (amber strap, paper card)
    const strap = mat('fabric', MATERIAL_SWATCHES.badge, { roughness: 0.75 });
    for (const s of [-1, 1]) {
      const curve = new THREE.CatmullRomCurve3([new THREE.Vector3(s * 0.07, 0.235, 0.0), new THREE.Vector3(s * 0.075, 0.205, -0.075), new THREE.Vector3(s * 0.05, 0.155, -0.15), new THREE.Vector3(s * 0.012, 0.105, -front - 0.04)]);
      part(chest, new THREE.TubeGeometry(curve, 14, 0.0055, 5, false), strap);
    }
    part(chest, rbox(0.018, 0.016, 0.01, 0.003), metal, [0, 0.1, -front - 0.04]);
    part(chest, rbox(0.058, 0.086, 0.004, 0.004), mat('fabric', MATERIAL_SWATCHES.lanyard, { roughness: 0.5 }), [0, 0.052, -front - 0.042]);
    const badgeMap = badgeTexture(callsign);
    if (badgeMap) {
      const badgeMat = new THREE.MeshStandardMaterial({ map: badgeMap, roughness: 0.45, metalness: 0 });
      this.disposables.push(badgeMap, badgeMat);
      const card = part(chest, new THREE.PlaneGeometry(0.054, 0.081), badgeMat, [0, 0.052, -front - 0.0445], [0, Math.PI, 0]);
      card.userData.keep = true;
    }

    // colour-coded shoulder patches (upper-arm local +Z = lateral)
    for (const arm of [f.arms.left, f.arms.right]) {
      part(arm.upper, rbox(0.05, 0.058, 0.008, 0.006), patch, [0, -0.075, 0.052]);
      part(arm.upper, rbox(0.03, 0.006, 0.004, 0.002), getGlowMaterial(team, 0.5), [0, -0.058, 0.057]);
    }

    // Patch-Deck mini terminal on the back of the left wrist (forearm local −Z = back of hand)
    const L = f.arms.left;
    part(L.fore, rbox(0.06, 0.084, 0.018, 0.006), polymer, [0, -0.19, -0.044]);
    const screen = part(L.fore, new THREE.PlaneGeometry(0.048, 0.068), getDeckScreenMaterial(), [0, -0.19, -0.0535], [0, Math.PI, 0]);
    screen.userData.keep = true;
    for (const y of [-0.155, -0.225]) part(L.fore, new THREE.CylinderGeometry(0.041, 0.039, 0.014, 14), webbing, [0, y, -0.004]);

    // belt + pouches
    part(hips, loftGeometry([{ y: 0.04, rx: 0.17, rz: 0.11, p: 2.8 }, { y: 0.085, rx: 0.168, rz: 0.108, p: 2.8 }], 28, false), webbing);
    part(hips, rbox(0.05, 0.04, 0.012, 0.004), metal, [0, 0.062, -0.114]);
    for (const s of [-1, 1]) part(hips, rbox(0.06, 0.085, 0.045, 0.012), nylon, [s * 0.155, 0.02, -0.055], [0, s * -0.6, 0]);
    part(hips, rbox(0.1, 0.07, 0.04, 0.012), nylon, [0.04, 0.02, 0.115]);

    // cargo pockets + knee pads
    for (const leg of [f.legs.left, f.legs.right]) {
      part(leg.thigh, rbox(0.03, 0.13, 0.11, 0.01), f.materials.trousers, [leg.side * 0.072, -0.22, 0.004]);
      part(leg.thigh, rbox(0.034, 0.03, 0.114, 0.008), f.materials.trousers, [leg.side * 0.074, -0.15, 0.004]);
      part(leg.shin, rbox(0.092, 0.115, 0.045, 0.018), polymer, [0, -0.035, -0.052], [0.08, 0, 0]);
      part(leg.shin, new THREE.CylinderGeometry(0.06, 0.058, 0.02, 14), webbing, [0, -0.07, 0]);
    }
  }

  attachWeapon(weaponId: WeaponId) {
    if (this.weapon) { this.weaponSocket.remove(this.weapon.group); this.weapon.dispose(); }
    this.weapon = createWeaponModel(weaponId, 'third_person');
    this.weapon.group.scale.set(...THIRD_PERSON_WEAPON_SCALE);
    this.weapon.group.rotation.set(0, Math.PI / 2, 0); // weapon +X (muzzle) → figure forward (−Z)
    this.weapon.group.position.set(0, 0, 0);
    this.weapon.group.updateMatrix();
    this.weaponSocket.add(this.weapon.group);
    this.grips = gripData(weaponId);
  }
  triggerFireRecoil() { this.recoil = 1; this.weapon?.animateFire(0.07); }
  triggerReload() { this.state = 'reload'; this.reloadClock = 0; }
  triggerHitFlash() { this.hitFlash = 1; }
  setVisible(visible: boolean) { this.visible = visible; }

  update(dt: number, state: CharacterState = this.state) {
    if (state === 'reload' && this.state !== 'reload') this.reloadClock = 0;
    this.state = state; this.time += dt;
    const f = this.figure, p = this.pose, target = { ...BASE, ...POSES[state] };
    const k = dt > 0 ? 1 - Math.exp(-10 * dt) : 1;
    for (const key of Object.keys(p) as (keyof Pose)[]) p[key] += (target[key] - p[key]) * k;
    if (!this.weapon) { p.twist *= 0.2; }

    // ── gait
    this.phase += dt * p.cadence * Math.min(1, p.stride * 6);
    const s = Math.sin(this.phase), c = Math.cos(this.phase);
    const bob = p.stride * 0.1 * (c * c - 0.5);
    const hipYaw = s * p.stride * 0.35;
    f.hips.position.y = p.hipY + bob;
    f.hips.position.x = s * p.stride * 0.04;
    f.hips.rotation.y = hipYaw;
    const breathe = Math.sin(this.time * 1.6) * 0.006;
    f.spine.rotation.set(p.lean + this.hitFlash * 0.14 + breathe, -hipYaw * 1.25, 0);
    f.chest.rotation.set(0, p.twist, 0);

    const lift = p.stride * 0.4;
    const footL = new THREE.Vector3(-0.1, p.lY + Math.max(0, c) * lift, p.lz - p.stride * s);
    const footR = new THREE.Vector3(0.11, p.rY + Math.max(0, -c) * lift, p.rzF + p.stride * s);
    for (const [leg, foot, pitch] of [[f.legs.left, footL, -Math.max(0, c) * p.stride * 0.6], [f.legs.right, footR, -Math.max(0, -c) * p.stride * 0.6]] as const) {
      foot.sub(f.hips.position).applyAxisAngle(Y_AXIS, -hipYaw);
      solveLegIK(leg, foot, pitch);
    }

    // ── weapon socket (pose authored in the un-twisted chest frame)
    const sock = this.weaponSocket;
    sock.position.set(p.px, p.py + Math.sin(this.phase * 2) * p.stride * 0.012, p.pz).applyAxisAngle(Y_AXIS, -p.twist);
    sock.quaternion.setFromAxisAngle(Y_AXIS, -p.twist).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(p.rx + this.recoil * 0.1, p.ry, p.rz)));
    sock.translateZ(this.recoil * 0.05);
    sock.updateMatrix();

    // ── hands
    const desiredL = new THREE.Vector3(), desiredR = new THREE.Vector3();
    const nL = new THREE.Vector3(), nR = new THREE.Vector3();
    const toChest = (v: THREE.Vector3) => (this.weapon ? v.applyMatrix4(this.weapon.group.matrix).applyMatrix4(sock.matrix) : v);
    const dirToChest = (v: THREE.Vector3) => (this.weapon ? v.applyQuaternion(this.weapon.group.quaternion).applyQuaternion(sock.quaternion) : v);
    const swing = s * p.stride * 0.9;
    const hang = (side: 1 | -1, out: THREE.Vector3, n: THREE.Vector3) => { out.set(side * 0.215, -0.47 + Math.abs(swing) * 0.05, 0.02 - side * swing * 0.35).applyAxisAngle(Y_AXIS, -p.twist); n.set(-side, 0, 0.3); };

    if (this.weapon && this.grips && state !== 'eliminated') {
      if (state === 'hack') {
        const tap = Math.sin(this.time * 14) * 0.012;
        desiredL.set(-0.04, -0.02, -0.33); nL.set(0.15, -1, 0.1);
        desiredR.set(-0.03, 0.035 + Math.max(0, tap), -0.26); nR.set(-0.2, -1, -0.2);
        this.poleL.lerp(new THREE.Vector3(-0.9, -0.5, 0.2), k); this.poleR.lerp(new THREE.Vector3(0.8, -0.5, 0.2), k);
      } else {
        desiredR.copy(this.grips.right); toChest(desiredR); nR.copy(this.grips.rightN); dirToChest(nR);
        desiredL.copy(this.grips.left); toChest(desiredL); nL.copy(this.grips.leftN); dirToChest(nL);
        if (state === 'reload' || this.reloadClock > 0) {
          this.reloadClock += dt / 1.7;
          const u = this.reloadClock % 1;
          if (state !== 'reload' && this.reloadClock >= 1) this.reloadClock = 0;
          const mag = toChest(this.grips.mag.clone());
          const pouch = new THREE.Vector3(-0.15, -0.3, -0.12).applyAxisAngle(Y_AXIS, -p.twist);
          const seg = (a: THREE.Vector3, b: THREE.Vector3, t0: number, t1: number) => desiredL.copy(a).lerp(b, smooth(THREE.MathUtils.clamp((u - t0) / (t1 - t0), 0, 1)));
          const grip = desiredL.clone();
          if (u < 0.2) seg(grip, mag, 0, 0.2); else if (u < 0.4) seg(mag, pouch, 0.2, 0.4); else if (u < 0.55) desiredL.copy(pouch); else if (u < 0.75) seg(pouch, mag, 0.55, 0.75); else if (u < 0.85) desiredL.copy(mag); else seg(mag, grip, 0.85, 1);
          if (u > 0.15 && u < 0.85) nL.set(0.6, 0.2, -0.3);
          this.weapon.animateReload(u < 0.5 ? u * 2 : (1 - u) * 2);
        }
        const aiming = state === 'aim' || state === 'fire';
        this.poleR.lerp(aiming ? new THREE.Vector3(0.95, -0.35, 0.25) : new THREE.Vector3(0.6, -0.75, 0.3), k);
        this.poleL.lerp(new THREE.Vector3(-0.45, -0.9, 0.05), k);
      }
    } else {
      hang(-1, desiredL, nL); hang(1, desiredR, nR);
      this.poleL.lerp(new THREE.Vector3(-0.2, 0, 1), k); this.poleR.lerp(new THREE.Vector3(0.2, 0, 1), k);
    }
    const hk = !this.handsInit || dt <= 0 ? 1 : 1 - Math.exp(-28 * dt);
    this.handL.lerp(desiredL, hk); this.handR.lerp(desiredR, hk);
    this.palmL.lerp(nL.normalize(), hk).normalize(); this.palmR.lerp(nR.normalize(), hk).normalize();
    this.handsInit = true;
    solveArmIK(f.arms.left, this.handL, this.poleL, this.palmL);
    solveArmIK(f.arms.right, this.handR, this.poleR, this.palmR);

    // ── head: keep eyes level and forward, small idle scan
    const scan = state === 'idle' ? Math.sin(this.time * 0.6) * 0.18 : Math.sin(this.time * 0.8) * 0.05;
    f.head.rotation.set(-p.lean * 0.75 + p.headPitch, -p.twist * 0.9 + hipYaw * 1.25 + scan, p.headRoll);

    // ── fall-over + timers
    this.root.position.y = 0;
    this.root.rotation.x = 0;
    this.root.rotation.z = THREE.MathUtils.damp(this.root.rotation.z, state === 'eliminated' ? -1.4 : 0, 4, dt);
    this.recoil = THREE.MathUtils.damp(this.recoil, 0, 16, dt);
    this.hitFlash = THREE.MathUtils.damp(this.hitFlash, 0, 10, dt);
  }

  dispose() {
    this.weapon?.dispose();
    this.traverse((o) => { const m = o as THREE.Mesh; if (m.geometry) m.geometry.dispose(); });
    this.disposables.forEach((d) => d.dispose());
    if (this.healthplate instanceof THREE.Sprite) { this.healthplate.material.map?.dispose(); this.healthplate.material.dispose(); }
  }
}
export function createCharacterRig(options: CharacterRigOptions = {}) { return new CharacterRig(options); }
