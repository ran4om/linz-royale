/**
 * City hacking — JKU Wi-Fi towers, security turrets, the Linz AG tram grid and
 * Science Park server crates.
 *
 * Owns node state (idle → hacking → owned → cooldown → idle; crates end 'disabled'),
 * proximity lookup, the 3D meshes (WorldProps.createHackNodeModel + a state beacon),
 * and every node effect. Gameplay results leave through typed callbacks so GameEngine
 * (damage, reveal, loot) and NetworkManager (hack_update broadcast) stay in charge.
 *
 * Authority: on the host (or solo) run with `authority: true`. Clients run
 * `authority: false`, call `applyRemoteNode()` for each `hack_update`, and still get meshes/VFX.
 */
import * as THREE from 'three';
import type {
  ContextPrompt,
  HackNode,
  HackNodeState,
  HackNodeType,
  LootItem,
  Millis,
  NavHackNode,
  PlayerId,
  ToastMessage,
  Vec3,
} from '../shared/types';
import { HACK_NODES, PALETTE, PLAYER, WEAPONS, WEAPON_ORDER } from '../shared/constants';
import { createHackNodeModel } from '../assets/WorldProps';
import { PATCH_CHIP_TEMPLATES } from '../scripting/PatchEngine';

export type HackMethod = 'exploit' | 'bruteforce';

/** Minimal player view the system needs each frame. PlayerState satisfies it. */
export interface HackPlayerView {
  id: PlayerId;
  position: Vec3;
  alive: boolean;
  callsign?: string;
}

export interface RevealEnemiesEvent {
  nodeId: string;
  ownerId: PlayerId;
  center: Vec3;
  radius: number;
  durationSec: number;
  enemyIds: PlayerId[];
  /** Host-clock ms until which those players are revealed (write into PlayerState.revealedUntil). */
  until: Millis;
}

export interface TurretShotEvent {
  nodeId: string;
  ownerId: PlayerId;
  targetId: PlayerId;
  from: Vec3;
  to: Vec3;
  damage: number;
}

export interface TramOverloadEvent {
  nodeId: string;
  ownerId: PlayerId;
  center: Vec3;
  radius: number;
  damage: number;
  /** Movement multiplier applied to victims for `slowSec`. */
  slowMul: number;
  slowSec: number;
  victims: Array<{ id: PlayerId; distance: number }>;
}

export interface CrateLootEvent {
  nodeId: string;
  ownerId: PlayerId;
  position: Vec3;
  items: LootItem[];
  /** Everyone within this radius "hears" the alarm (show a minimap ping / sound). */
  alertRadius: number;
}

export type HackSoundCue = 'hack_start' | 'hack_complete' | 'exploit_complete' | 'turret_fire' | 'tram_arc' | 'crate_alarm' | 'wifi_pulse';

export interface CityHackCallbacks {
  onRevealEnemies?(e: RevealEnemiesEvent): void;
  onTurretShot?(e: TurretShotEvent): void;
  onTramOverload?(e: TramOverloadEvent): void;
  onSpawnCrateLoot?(e: CrateLootEvent): void;
  onToast?(t: ToastMessage): void;
  /** Any state/progress change — host broadcasts `{ type: 'hack_update', node }`. Throttled for progress. */
  onNodeChanged?(node: HackNode): void;
  onHackStarted?(e: { node: HackNode; playerId: PlayerId }): void;
  onHackCancelled?(e: { node: HackNode; playerId: PlayerId; reason: string }): void;
  onHackCompleted?(e: { node: HackNode; playerId: PlayerId; method: HackMethod }): void;
  onSound?(cue: HackSoundCue, position: Vec3): void;
  /** Optional LOS test for turrets (e.g. raycast against colliders). Default: always clear. */
  hasLineOfSight?(from: Vec3, to: Vec3): boolean;
  /** Display name for toasts. */
  getCallsign?(id: PlayerId): string | undefined;
}

export interface CityHackSystemOptions {
  /** Parent for node meshes and VFX (scene or a world group). Omit for headless (host sim / tests). */
  scene?: THREE.Object3D;
  /** `NavData.hackNodes` from jku-nav.json. */
  nodes: NavHackNode[];
  localPlayerId?: PlayerId;
  authority?: boolean;
  callbacks?: CityHackCallbacks;
  /** Host clock in ms (default Date.now). */
  now?: () => Millis;
  /** Seeded RNG for loot rolls (default Math.random). */
  random?: () => number;
  /** Visual effects (beacons, tracer, arcs). Default true when `scene` is given. */
  vfx?: boolean;
}

export interface NearbyNodeInfo {
  node: HackNode;
  distance: number;
  available: boolean;
  /** Why it can't be hacked right now (shown in the prompt). */
  reason?: string;
}

/** Exploit (programmer fast-track) bonus: effect lasts this much longer. */
export const EXPLOIT_EFFECT_BONUS = 1.25;
const TURRET_FIRE_INTERVAL = 0.25;
const TURRET_DAMAGE = 8;
const TRAM_DAMAGE = 45;
const TRAM_SLOW_MUL = 0.55;
const TRAM_SLOW_SEC = 2.5;
const CRATE_ALERT_RADIUS = 60;
const PROGRESS_BROADCAST_STEP = 0.1;

const COLOR = {
  idle: new THREE.Color(PALETTE.signal),
  hacking: new THREE.Color(PALETTE.signal),
  owned: new THREE.Color(PALETTE.intel),
  hostile: new THREE.Color(PALETTE.harm),
  cooldown: new THREE.Color('#6b675f'),
  arc: new THREE.Color('#d6ecff'),
};

interface NodeRuntime {
  node: HackNode;
  spec: (typeof HACK_NODES)[HackNodeType];
  group?: THREE.Group;
  model?: THREE.Group;
  beacon?: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  ring?: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  beam?: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>;
  effectUntil: Millis;
  effectStartedAt: Millis;
  turretAccum: number;
  turretYaw: number;
  turretTargetYaw: number;
  lastBroadcastProgress: number;
  method?: HackMethod;
}

interface Vfx {
  obj: THREE.Object3D;
  until: number;
  update?(t: number, life: number): void;
  dispose(): void;
}

const dist3 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const distXZ = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[2] - b[2]);

export class CityHackSystem {
  private readonly nodes = new Map<string, NodeRuntime>();
  private readonly cb: CityHackCallbacks;
  private readonly scene?: THREE.Object3D;
  private readonly now: () => Millis;
  private readonly rand: () => number;
  private readonly authority: boolean;
  private readonly vfxOn: boolean;
  private players: HackPlayerView[] = [];
  private vfx: Vfx[] = [];
  private time = 0;
  private lootSerial = 0;
  localPlayerId?: PlayerId;

  constructor(opts: CityHackSystemOptions) {
    this.cb = opts.callbacks ?? {};
    this.scene = opts.scene;
    this.now = opts.now ?? Date.now;
    this.rand = opts.random ?? Math.random;
    this.authority = opts.authority ?? true;
    this.vfxOn = opts.vfx ?? !!opts.scene;
    this.localPlayerId = opts.localPlayerId;
    for (const nav of opts.nodes) this.addNode(nav);
  }

  // ─────────────────────────────────────────── setup

  private addNode(nav: NavHackNode): void {
    const spec = HACK_NODES[nav.type];
    const node: HackNode = {
      id: nav.id,
      type: nav.type,
      name: nav.name || spec.label,
      position: [nav.x, nav.y, nav.z],
      radius: spec.radius,
      hackTime: spec.hackTime,
      state: 'idle',
      progress: 0,
      effectRadius: spec.effectRadius,
      landmark: nav.landmark,
    };
    const rt: NodeRuntime = {
      node,
      spec,
      effectUntil: 0,
      effectStartedAt: 0,
      turretAccum: 0,
      turretYaw: 0,
      turretTargetYaw: 0,
      lastBroadcastProgress: 0,
    };
    if (this.scene) this.buildMesh(rt);
    this.nodes.set(node.id, rt);
  }

  private buildMesh(rt: NodeRuntime): void {
    const g = new THREE.Group();
    g.name = `hacknode:${rt.node.id}`;
    g.position.set(...rt.node.position);
    const model = createHackNodeModel(rt.node.type);
    // The props are modelled small; scale to read at battle-royale distances.
    const scale = rt.node.type === 'wifi_tower' ? 2.6 : rt.node.type === 'turret' ? 2.2 : rt.node.type === 'tram_grid' ? 2.4 : 1.8;
    model.scale.setScalar(scale);
    g.add(model);
    g.userData.hackNodeId = rt.node.id;
    rt.model = model;
    rt.group = g;

    if (this.vfxOn) {
      const topY = (rt.node.type === 'wifi_tower' ? 1.45 : rt.node.type === 'turret' ? 0.55 : rt.node.type === 'tram_grid' ? 0.85 : 0.7) * scale + 0.35;
      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(0.11, 12, 8),
        new THREE.MeshBasicMaterial({ color: COLOR.idle, transparent: true, opacity: 0.95, toneMapped: false }),
      );
      beacon.position.y = topY;
      g.add(beacon);
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(rt.node.radius - 0.08, rt.node.radius, 48),
        new THREE.MeshBasicMaterial({ color: COLOR.idle, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.04;
      g.add(ring);
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(0.05, 0.05, 14, 6, 1, true),
        new THREE.MeshBasicMaterial({ color: COLOR.idle, transparent: true, opacity: 0.12, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
      );
      beam.position.y = topY + 7;
      g.add(beam);
      rt.beacon = beacon;
      rt.ring = ring;
      rt.beam = beam;
    }
    this.scene!.add(g);
  }

  // ─────────────────────────────────────────── queries

  getNodes(): HackNode[] {
    return [...this.nodes.values()].map((r) => ({ ...r.node, position: [...r.node.position] as Vec3 }));
  }

  getNode(id: string): HackNode | undefined {
    const n = this.nodes.get(id)?.node;
    return n ? { ...n } : undefined;
  }

  getNodeObject(id: string): THREE.Object3D | undefined {
    return this.nodes.get(id)?.group;
  }

  /** Seconds the owner's effect keeps running (0 if none). */
  getEffectRemaining(id: string): number {
    const rt = this.nodes.get(id);
    return rt ? Math.max(0, (rt.effectUntil - this.now()) / 1000) : 0;
  }

  /** Nearest node within interaction range of `pos` (node radius + PLAYER.interactRange slack). */
  findNearbyNode(pos: Vec3, playerId: PlayerId | undefined = this.localPlayerId): NearbyNodeInfo | null {
    let best: NearbyNodeInfo | null = null;
    for (const rt of this.nodes.values()) {
      const d = distXZ(pos, rt.node.position);
      if (Math.abs(pos[1] - rt.node.position[1]) > 4) continue;
      if (d > rt.node.radius + PLAYER.interactRange * 0.5) continue;
      if (best && best.distance <= d) continue;
      const { available, reason } = this.availability(rt.node, playerId);
      best = { node: { ...rt.node }, distance: d, available, reason };
    }
    return best;
  }

  private availability(n: HackNode, playerId?: PlayerId): { available: boolean; reason?: string } {
    const t = this.now();
    switch (n.state) {
      case 'idle':
        return { available: true };
      case 'hacking':
        return n.hackerId === playerId ? { available: true } : { available: false, reason: 'Someone is already in this node' };
      case 'owned':
        if (n.ownerId === playerId) return { available: false, reason: `Yours · ${Math.ceil(Math.max(0, ((this.nodes.get(n.id)?.effectUntil ?? t) - t) / 1000))}s left` };
        // Turrets can be stolen back; other effects are one-shot.
        return n.type === 'turret' ? { available: true } : { available: false, reason: 'Effect running' };
      case 'cooldown':
        return { available: false, reason: `Rebooting · ${Math.ceil(Math.max(0, ((n.cooldownUntil ?? t) - t) / 1000))}s` };
      case 'disabled':
        return { available: false, reason: 'Already decrypted' };
    }
  }

  /** HUD prompt for a nearby node. */
  getPrompt(info: NearbyNodeInfo): ContextPrompt {
    const spec = HACK_NODES[info.node.type];
    return {
      kind: 'hack',
      key: 'E',
      verb: info.available ? spec.verb : info.reason ?? 'Locked',
      subject: info.node.name,
      progress: info.node.state === 'hacking' ? info.node.progress : undefined,
    };
  }

  // ─────────────────────────────────────────── hack lifecycle

  startHack(nodeId: string, playerId: PlayerId): boolean {
    const rt = this.nodes.get(nodeId);
    if (!rt) return false;
    const { available } = this.availability(rt.node, playerId);
    if (!available) return false;
    const n = rt.node;
    if (n.state === 'hacking' && n.hackerId === playerId) return true;
    n.state = 'hacking';
    n.hackerId = playerId;
    n.progress = 0;
    rt.lastBroadcastProgress = 0;
    this.cb.onHackStarted?.({ node: { ...n }, playerId });
    this.cb.onSound?.('hack_start', n.position);
    this.changed(rt);
    return true;
  }

  /** Brute-force progress from the terminal (0–1). Completes at 1. */
  setHackProgress(nodeId: string, playerId: PlayerId, progress: number): void {
    const rt = this.nodes.get(nodeId);
    if (!rt || rt.node.state !== 'hacking' || rt.node.hackerId !== playerId) return;
    rt.node.progress = Math.min(1, Math.max(0, progress));
    if (rt.node.progress >= 1) {
      this.completeHack(nodeId, playerId, 'bruteforce');
      return;
    }
    if (Math.abs(rt.node.progress - rt.lastBroadcastProgress) >= PROGRESS_BROADCAST_STEP) {
      rt.lastBroadcastProgress = rt.node.progress;
      this.changed(rt);
    }
  }

  cancelHack(nodeId: string, playerId: PlayerId, reason = 'cancelled'): void {
    const rt = this.nodes.get(nodeId);
    if (!rt || rt.node.state !== 'hacking' || rt.node.hackerId !== playerId) return;
    const n = rt.node;
    // A stolen turret attempt returns to its owner; everything else back to idle.
    n.state = n.ownerId && n.type === 'turret' && rt.effectUntil > this.now() ? 'owned' : 'idle';
    n.hackerId = undefined;
    n.progress = 0;
    this.cb.onHackCancelled?.({ node: { ...n }, playerId, reason });
    this.changed(rt);
  }

  /**
   * Finish a hack. On the host this triggers the node effect immediately.
   * On clients it only reports `onHackCompleted` (forward it to the host).
   */
  completeHack(nodeId: string, playerId: PlayerId, method: HackMethod): boolean {
    const rt = this.nodes.get(nodeId);
    if (!rt) return false;
    const n = rt.node;
    if (n.state !== 'hacking' || n.hackerId !== playerId) {
      if (!this.startHack(nodeId, playerId)) return false;
    }
    n.progress = 1;
    n.hackerId = undefined;
    rt.method = method;
    this.cb.onHackCompleted?.({ node: { ...n }, playerId, method });
    this.cb.onSound?.(method === 'exploit' ? 'exploit_complete' : 'hack_complete', n.position);
    if (!this.authority) {
      this.changed(rt);
      return true;
    }
    this.applyEffect(rt, playerId, method);
    this.changed(rt);
    return true;
  }

  /** Client: mirror the host's node state. */
  applyRemoteNode(remote: HackNode): void {
    const rt = this.nodes.get(remote.id);
    if (!rt) return;
    const prev = rt.node.state;
    rt.node = { ...rt.node, ...remote, position: rt.node.position };
    if (remote.state === 'owned' && prev !== 'owned') {
      rt.effectStartedAt = this.now();
      rt.effectUntil = this.now() + rt.spec.effectDuration * 1000;
      if (remote.type === 'tram_grid') this.spawnTramArc(rt, []);
      if (remote.type === 'wifi_tower') this.spawnPulse(rt, rt.node.effectRadius, COLOR.owned, 1.4);
    }
  }

  /** Feed latest players (positions/alive) — used by reveal, turret and tram targeting. */
  setPlayers(players: ReadonlyArray<HackPlayerView>): void {
    this.players = players as HackPlayerView[];
  }

  // ─────────────────────────────────────────── effects

  private applyEffect(rt: NodeRuntime, ownerId: PlayerId, method: HackMethod): void {
    const n = rt.node;
    const t = this.now();
    const bonus = method === 'exploit' ? EXPLOIT_EFFECT_BONUS : 1;
    const owner = this.name(ownerId);
    const isLocal = ownerId === this.localPlayerId;
    n.ownerId = ownerId;
    rt.effectStartedAt = t;

    switch (n.type) {
      case 'wifi_tower': {
        const durationSec = Math.round(rt.spec.effectDuration * bonus * 10) / 10;
        const enemyIds = this.players
          .filter((p) => p.alive && p.id !== ownerId && dist3(p.position, n.position) <= n.effectRadius)
          .map((p) => p.id);
        n.state = 'owned';
        rt.effectUntil = t + durationSec * 1000;
        this.cb.onRevealEnemies?.({ nodeId: n.id, ownerId, center: n.position, radius: n.effectRadius, durationSec, enemyIds, until: rt.effectUntil });
        this.cb.onSound?.('wifi_pulse', n.position);
        this.spawnPulse(rt, n.effectRadius, COLOR.owned, 1.4);
        if (isLocal) this.toast({ tone: 'hack', title: 'Wi-Fi tower rooted', body: `${enemyIds.length} device${enemyIds.length === 1 ? '' : 's'} revealed within ${n.effectRadius} m for ${durationSec}s${method === 'exploit' ? ' · clean exploit bonus' : ''}.` });
        else if (this.localPlayerId && enemyIds.includes(this.localPlayerId)) this.toast({ tone: 'warning', title: 'You’ve been pinged', body: `${owner} hacked ${n.name}. You’re visible for ${durationSec}s.` });
        break;
      }
      case 'turret': {
        const durationSec = rt.spec.effectDuration * bonus;
        n.state = 'owned';
        rt.effectUntil = t + durationSec * 1000;
        rt.turretAccum = 0;
        if (isLocal) this.toast({ tone: 'hack', title: 'Turret is yours', body: `Engages enemies within ${n.effectRadius} m for ${Math.round(durationSec)}s.` });
        break;
      }
      case 'tram_grid': {
        n.state = 'owned';
        rt.effectUntil = t + rt.spec.effectDuration * 1000;
        const victims = this.players
          .filter((p) => p.alive && p.id !== ownerId)
          .map((p) => ({ id: p.id, distance: dist3(p.position, n.position) }))
          .filter((v) => v.distance <= n.effectRadius);
        this.cb.onTramOverload?.({
          nodeId: n.id,
          ownerId,
          center: n.position,
          radius: n.effectRadius,
          damage: TRAM_DAMAGE,
          slowMul: TRAM_SLOW_MUL,
          slowSec: TRAM_SLOW_SEC,
          victims,
        });
        this.cb.onSound?.('tram_arc', n.position);
        this.spawnTramArc(rt, victims.map((v) => this.players.find((p) => p.id === v.id)!.position));
        if (isLocal) this.toast({ tone: 'hack', title: 'Tram grid overloaded', body: victims.length ? `Arc hit ${victims.length} target${victims.length > 1 ? 's' : ''} for ${TRAM_DAMAGE}.` : 'Arc fired — nobody near the tracks.' });
        else if (this.localPlayerId && victims.some((v) => v.id === this.localPlayerId)) this.toast({ tone: 'danger', title: 'Overhead line arc!', body: `${owner} overloaded the Linz AG grid.` });
        break;
      }
      case 'server_crate': {
        const items = this.rollCrateLoot(n, method);
        n.state = 'disabled';
        rt.effectUntil = 0;
        n.cooldownUntil = undefined;
        this.cb.onSpawnCrateLoot?.({ nodeId: n.id, ownerId, position: n.position, items, alertRadius: CRATE_ALERT_RADIUS });
        this.cb.onSound?.('crate_alarm', n.position);
        this.spawnPulse(rt, CRATE_ALERT_RADIUS * 0.25, COLOR.hacking, 1.0);
        if (isLocal) this.toast({ tone: 'hack', title: 'Crate decrypted', body: `${items.map((i) => i.label).join(' · ')}. Loud — everyone within ${CRATE_ALERT_RADIUS} m heard it.` });
        else if (this.localPlayerId) {
          const me = this.players.find((p) => p.id === this.localPlayerId);
          if (me && dist3(me.position, n.position) <= CRATE_ALERT_RADIUS) this.toast({ tone: 'warning', title: 'Server crate alarm', body: `Someone cracked ${n.name} nearby.` });
        }
        break;
      }
    }
  }

  private rollCrateLoot(n: HackNode, method: HackMethod): LootItem[] {
    const weapons = WEAPON_ORDER.filter((w) => w !== 'hotfix_pistol');
    const weaponId = weapons[Math.floor(this.rand() * weapons.length)]!;
    const w = WEAPONS[weaponId];
    const chips = Object.values(PATCH_CHIP_TEMPLATES).filter((c) => (method === 'exploit' ? c.rarity !== 'rare' : c.rarity !== 'legendary'));
    const chip = chips[Math.floor(this.rand() * chips.length)]!;
    const at = (dx: number, dz: number): Vec3 => [n.position[0] + dx, n.position[1] + 0.2, n.position[2] + dz];
    const id = () => `crate-${n.id}-${++this.lootSerial}`;
    return [
      { id: id(), kind: 'weapon', rarity: 'epic', position: at(0.9, 0), weaponId, amount: 1, label: `${w.codename} ${w.class.toUpperCase()}` },
      { id: id(), kind: 'ammo', rarity: 'common', position: at(0.9, 0.7), ammoClass: w.class, amount: w.magazine * 2, label: `${w.class.toUpperCase()} ammo ×${w.magazine * 2}` },
      { id: id(), kind: 'patch_chip', rarity: chip.rarity === 'legendary' ? 'legendary' : chip.rarity === 'epic' ? 'epic' : 'rare', position: at(-0.9, 0), amount: 1, patchTemplate: chip.id, label: `Patch chip · ${chip.title}` },
      { id: id(), kind: 'shield_cell', rarity: 'rare', position: at(0, 0.9), amount: 2, label: 'Shield Cell ×2' },
    ];
  }

  // ─────────────────────────────────────────── per-frame

  /**
   * Call every frame. `players` is optional if you call setPlayers() yourself.
   * Runs turrets and state timers (authority only) and animates meshes/VFX.
   */
  update(dt: number, players?: ReadonlyArray<HackPlayerView>): void {
    if (players) this.setPlayers(players);
    this.time += dt;
    const t = this.now();
    for (const rt of this.nodes.values()) {
      const n = rt.node;
      if (this.authority) {
        if (n.state === 'owned' && t >= rt.effectUntil) {
          n.state = 'cooldown';
          n.cooldownUntil = t + rt.spec.cooldown * 1000;
          n.progress = 0;
          if (n.type === 'turret' && n.ownerId === this.localPlayerId) this.toast({ tone: 'info', title: 'Turret released', body: `${n.name} is rebooting.` });
          n.ownerId = undefined;
          this.changed(rt);
        } else if (n.state === 'cooldown' && t >= (n.cooldownUntil ?? 0)) {
          n.state = 'idle';
          n.cooldownUntil = undefined;
          this.changed(rt);
        } else if (n.state === 'hacking' && n.hackerId) {
          const hacker = this.players.find((p) => p.id === n.hackerId);
          if (hacker && (!hacker.alive || distXZ(hacker.position, n.position) > n.radius + PLAYER.interactRange)) {
            this.cancelHack(n.id, n.hackerId, hacker.alive ? 'moved away' : 'eliminated');
          }
        }
        if (n.type === 'turret' && n.state === 'owned' && n.ownerId) this.runTurret(rt, dt);
      } else if (n.type === 'turret' && n.state === 'owned') {
        this.aimTurretVisual(rt);
      }
      this.animateNode(rt, dt);
    }
    this.updateVfx();
  }

  private runTurret(rt: NodeRuntime, dt: number): void {
    const n = rt.node;
    const muzzle: Vec3 = [n.position[0], n.position[1] + 1.0, n.position[2]];
    const target = this.nearestEnemy(n, muzzle);
    if (target) {
      rt.turretTargetYaw = Math.atan2(-(target.position[0] - n.position[0]), -(target.position[2] - n.position[2]));
    }
    rt.turretAccum += dt;
    while (rt.turretAccum >= TURRET_FIRE_INTERVAL) {
      rt.turretAccum -= TURRET_FIRE_INTERVAL;
      if (!target) continue;
      const to: Vec3 = [target.position[0], target.position[1] + 1.2, target.position[2]];
      this.cb.onTurretShot?.({ nodeId: n.id, ownerId: n.ownerId!, targetId: target.id, from: muzzle, to, damage: TURRET_DAMAGE });
      this.cb.onSound?.('turret_fire', muzzle);
      this.spawnTracer(muzzle, to);
    }
  }

  private aimTurretVisual(rt: NodeRuntime): void {
    const n = rt.node;
    const target = this.nearestEnemy(n, [n.position[0], n.position[1] + 1, n.position[2]]);
    if (target) rt.turretTargetYaw = Math.atan2(-(target.position[0] - n.position[0]), -(target.position[2] - n.position[2]));
  }

  private nearestEnemy(n: HackNode, from: Vec3): HackPlayerView | null {
    let best: HackPlayerView | null = null;
    let bestD = Infinity;
    for (const p of this.players) {
      if (!p.alive || p.id === n.ownerId) continue;
      const d = dist3(p.position, n.position);
      if (d > n.effectRadius || d >= bestD) continue;
      const to: Vec3 = [p.position[0], p.position[1] + 1.2, p.position[2]];
      if (this.cb.hasLineOfSight && !this.cb.hasLineOfSight(from, to)) continue;
      best = p;
      bestD = d;
    }
    return best;
  }

  private animateNode(rt: NodeRuntime, dt: number): void {
    if (!rt.group) return;
    const n = rt.node;
    if (rt.model && n.type === 'turret') {
      const diff = Math.atan2(Math.sin(rt.turretTargetYaw - rt.turretYaw), Math.cos(rt.turretTargetYaw - rt.turretYaw));
      rt.turretYaw += diff * Math.min(1, dt * 10);
      if (n.state !== 'owned') rt.turretYaw += dt * 0.25; // idle sweep
      rt.model.rotation.y = rt.turretYaw;
    }
    if (!rt.beacon || !rt.ring || !rt.beam) return;
    const local = this.localPlayerId;
    let color = COLOR.idle;
    let pulse = 0.5 + 0.5 * Math.sin(this.time * 2.2);
    let beamOpacity = 0.1;
    switch (n.state) {
      case 'idle':
        color = COLOR.idle;
        break;
      case 'hacking':
        color = COLOR.hacking;
        pulse = Math.sin(this.time * 18) > 0 ? 1 : 0.2; // fast blink
        beamOpacity = 0.18 + 0.2 * n.progress;
        break;
      case 'owned':
        color = n.ownerId && local && n.ownerId !== local && n.type === 'turret' ? COLOR.hostile : COLOR.owned;
        pulse = 0.5 + 0.5 * Math.sin(this.time * 6);
        beamOpacity = 0.22;
        break;
      case 'cooldown':
        color = COLOR.cooldown;
        pulse = 0.15;
        beamOpacity = 0.03;
        break;
      case 'disabled':
        color = COLOR.cooldown;
        pulse = 0;
        beamOpacity = 0;
        break;
    }
    rt.beacon.material.color.copy(color);
    rt.beacon.material.opacity = 0.35 + 0.65 * pulse;
    rt.beacon.scale.setScalar(0.85 + 0.45 * pulse);
    rt.ring.material.color.copy(color);
    rt.ring.material.opacity = n.state === 'hacking' ? 0.25 + 0.5 * n.progress : 0.12 + 0.22 * pulse;
    rt.beam.material.color.copy(color);
    rt.beam.material.opacity = beamOpacity;
    rt.beam.visible = beamOpacity > 0.005;
    const ud = rt.model?.userData as { update?: (dt: number, t: number) => void } | undefined;
    ud?.update?.(dt, this.time);
  }

  // ─────────────────────────────────────────── VFX

  private spawnTracer(from: Vec3, to: Vec3): void {
    if (!this.scene || !this.vfxOn) return;
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...from), new THREE.Vector3(...to)]);
    const mat = new THREE.LineBasicMaterial({ color: PALETTE.intel, transparent: true, opacity: 0.9, toneMapped: false });
    const line = new THREE.Line(geo, mat);
    this.addVfx(line, 70, (_t, life) => (mat.opacity = 0.9 * (1 - life)), () => {
      geo.dispose();
      mat.dispose();
    });
  }

  private spawnPulse(rt: NodeRuntime, radius: number, color: THREE.Color, seconds: number): void {
    if (!this.scene || !this.vfxOn) return;
    const geo = new THREE.RingGeometry(0.92, 1, 96);
    const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false, toneMapped: false });
    const ring = new THREE.Mesh(geo, mat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(rt.node.position[0], rt.node.position[1] + 0.15, rt.node.position[2]);
    this.addVfx(ring, seconds * 1000, (_t, life) => {
      const s = Math.max(0.01, radius * (1 - Math.pow(1 - life, 3)));
      ring.scale.set(s, s, s);
      mat.opacity = 0.6 * (1 - life);
    }, () => {
      geo.dispose();
      mat.dispose();
    });
  }

  /** Blue-white electric arcs from the grid box to victims (or random points if none). */
  private spawnTramArc(rt: NodeRuntime, targets: Vec3[]): void {
    if (!this.scene || !this.vfxOn) return;
    const n = rt.node;
    const origin = new THREE.Vector3(n.position[0], n.position[1] + 2.0, n.position[2]);
    const ends: THREE.Vector3[] = targets.map((p) => new THREE.Vector3(p[0], p[1] + 1.1, p[2]));
    for (let i = ends.length; i < 6; i += 1) {
      const a = this.rand() * Math.PI * 2;
      const r = n.effectRadius * (0.35 + 0.65 * this.rand());
      ends.push(new THREE.Vector3(n.position[0] + Math.cos(a) * r, n.position[1] + 0.1, n.position[2] + Math.sin(a) * r));
    }
    const group = new THREE.Group();
    const segs = 10;
    const mats: THREE.LineBasicMaterial[] = [];
    const geos: THREE.BufferGeometry[] = [];
    const lines = ends.map((end) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((segs + 1) * 3), 3));
      const mat = new THREE.LineBasicMaterial({ color: COLOR.arc, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, toneMapped: false });
      const line = new THREE.Line(geo, mat);
      group.add(line);
      mats.push(mat);
      geos.push(geo);
      return { line, end, geo };
    });
    const flashGeo = new THREE.SphereGeometry(1, 16, 10);
    const flashMat = new THREE.MeshBasicMaterial({ color: '#9fd4ff', transparent: true, opacity: 0.6, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const flash = new THREE.Mesh(flashGeo, flashMat);
    flash.position.copy(origin);
    group.add(flash);
    const jitter = () => {
      for (const { end, geo } of lines) {
        const arr = geo.getAttribute('position') as THREE.BufferAttribute;
        for (let s = 0; s <= segs; s += 1) {
          const k = s / segs;
          const p = origin.clone().lerp(end, k);
          const amp = Math.sin(k * Math.PI) * 0.9;
          p.x += (this.rand() - 0.5) * amp;
          p.y += (this.rand() - 0.5) * amp + Math.sin(k * Math.PI) * 1.2;
          p.z += (this.rand() - 0.5) * amp;
          arr.setXYZ(s, p.x, p.y, p.z);
        }
        arr.needsUpdate = true;
      }
    };
    jitter();
    let lastJ = 0;
    this.addVfx(group, 650, (t, life) => {
      if (t - lastJ > 40) {
        jitter();
        lastJ = t;
      }
      const flicker = this.rand() > 0.2 ? 1 : 0.25;
      mats.forEach((m) => (m.opacity = (1 - life) * flicker));
      flash.scale.setScalar(1 + life * n.effectRadius * 0.25);
      flashMat.opacity = 0.6 * (1 - life);
    }, () => {
      geos.forEach((g) => g.dispose());
      mats.forEach((m) => m.dispose());
      flashGeo.dispose();
      flashMat.dispose();
    });
    this.spawnPulse(rt, n.effectRadius, COLOR.arc, 0.7);
  }

  private addVfx(obj: THREE.Object3D, ms: number, update: (t: number, life: number) => void, dispose: () => void): void {
    const start = performance.now();
    this.scene!.add(obj);
    const v: Vfx = { obj, until: start + ms, update: (t) => update(t, Math.min(1, (t - start) / ms)), dispose };
    this.vfx.push(v);
  }

  private updateVfx(): void {
    if (!this.vfx.length) return;
    const t = performance.now();
    this.vfx = this.vfx.filter((v) => {
      if (t >= v.until) {
        v.obj.removeFromParent();
        v.dispose();
        return false;
      }
      v.update?.(t, 0);
      return true;
    });
  }

  // ─────────────────────────────────────────── misc

  private changed(rt: NodeRuntime): void {
    this.cb.onNodeChanged?.({ ...rt.node, position: [...rt.node.position] as Vec3 });
  }

  private toast(t: ToastMessage): void {
    this.cb.onToast?.(t);
  }

  private name(id: PlayerId): string {
    return this.cb.getCallsign?.(id) ?? this.players.find((p) => p.id === id)?.callsign ?? 'Someone';
  }

  /** Reset every node for a new match. */
  reset(): void {
    for (const rt of this.nodes.values()) {
      const n = rt.node;
      n.state = 'idle' as HackNodeState;
      n.ownerId = undefined;
      n.hackerId = undefined;
      n.progress = 0;
      n.cooldownUntil = undefined;
      rt.effectUntil = 0;
      this.changed(rt);
    }
  }

  dispose(): void {
    for (const v of this.vfx) {
      v.obj.removeFromParent();
      v.dispose();
    }
    this.vfx = [];
    for (const rt of this.nodes.values()) {
      rt.group?.removeFromParent();
      for (const m of [rt.beacon, rt.ring, rt.beam]) {
        if (!m) continue;
        m.geometry.dispose();
        m.material.dispose();
      }
    }
    this.nodes.clear();
  }
}

export { HACK_NODES };
