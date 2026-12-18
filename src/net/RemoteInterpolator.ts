import { NET } from '../shared/constants';
import type { RemotePlayerSnapshot, Vec3 } from '../shared/types';

export interface InterpolatedRemotePlayer extends RemotePlayerSnapshot {
  /** Render-time interpolation alpha, useful for diagnostics. */
  interpolationAlpha?: number;
  crouch: boolean;
  slide: boolean;
  sprint: boolean;
  ads: boolean;
  reloading: boolean;
  firing: boolean;
  grounded: boolean;
  shielded: boolean;
}

const cloneVec = (v: Vec3): Vec3 => [v[0], v[1], v[2]];
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
function angleLerp(a: number, b: number, t: number): number {
  const twoPi = Math.PI * 2;
  let delta = (b - a) % twoPi;
  if (delta > Math.PI) delta -= twoPi;
  if (delta < -Math.PI) delta += twoPi;
  let value = a + delta * t;
  value = ((value + Math.PI) % twoPi + twoPi) % twoPi - Math.PI;
  return value;
}
function blend(a: RemotePlayerSnapshot, b: RemotePlayerSnapshot, t: number): InterpolatedRemotePlayer {
  const flags = t < 0.5 ? a.flags : b.flags;
  return {
    id: b.id,
    t: b.t,
    p: [lerp(a.p[0], b.p[0], t), lerp(a.p[1], b.p[1], t), lerp(a.p[2], b.p[2], t)],
    v: [lerp(a.v[0], b.v[0], t), lerp(a.v[1], b.v[1], t), lerp(a.v[2], b.v[2], t)],
    yaw: angleLerp(a.yaw, b.yaw, t),
    pitch: lerp(a.pitch, b.pitch, t),
    hp: lerp(a.hp, b.hp, t),
    sh: lerp(a.sh, b.sh, t),
    alive: t < 0.5 ? a.alive : b.alive,
    flags,
    weapon: t < 0.5 ? a.weapon : b.weapon,
    ability: t < 0.5 ? a.ability : b.ability,
    abilityActive: t < 0.5 ? a.abilityActive : b.abilityActive,
    interpolationAlpha: t,
    ...decodeFlags(flags),
  };
}

function decodeFlags(flags: number): Pick<InterpolatedRemotePlayer, 'crouch' | 'slide' | 'sprint' | 'ads' | 'reloading' | 'firing' | 'grounded' | 'shielded'> {
  return {
    crouch: (flags & 1) !== 0,
    slide: (flags & 2) !== 0,
    sprint: (flags & 4) !== 0,
    ads: (flags & 8) !== 0,
    reloading: (flags & 16) !== 0,
    firing: (flags & 32) !== 0,
    grounded: (flags & 64) !== 0,
    shielded: (flags & 128) !== 0,
  };
}

/** Timestamped 20 Hz snapshot buffer for smooth 60 FPS remote rendering. */
export class RemoteInterpolator {
  private readonly buffers = new Map<string, RemotePlayerSnapshot[]>();
  private readonly maxSamples: number;
  private readonly delayMs: number;

  constructor(delayMs = NET.interpolationDelayMs, maxSamples = 32) {
    this.delayMs = Math.max(0, delayMs);
    this.maxSamples = Math.max(2, maxSamples);
  }

  push(snapshot: RemotePlayerSnapshot): void {
    const item: RemotePlayerSnapshot = { ...snapshot, p: cloneVec(snapshot.p), v: cloneVec(snapshot.v) };
    const list = this.buffers.get(item.id) ?? [];
    const index = list.findIndex((s) => s.t > item.t);
    if (index < 0) list.push(item);
    else if (list[index].t === item.t) list[index] = item;
    else list.splice(index, 0, item);
    while (list.length > this.maxSamples) list.shift();
    this.buffers.set(item.id, list);
  }

  pushMany(snapshots: RemotePlayerSnapshot[]): void { snapshots.forEach((snapshot) => this.push(snapshot)); }

  remove(playerId: string): void { this.buffers.delete(playerId); }
  clear(): void { this.buffers.clear(); }
  has(playerId: string): boolean { return this.buffers.has(playerId); }

  get(playerId: string, now = Date.now()): InterpolatedRemotePlayer | null {
    const list = this.buffers.get(playerId);
    if (!list?.length) return null;
    const target = now - this.delayMs;
    if (list.length === 1 || target <= list[0].t) return { ...list[0], p: cloneVec(list[0].p), v: cloneVec(list[0].v), interpolationAlpha: 0, ...decodeFlags(list[0].flags) };
    for (let i = 1; i < list.length; i += 1) {
      const next = list[i];
      const previous = list[i - 1];
      if (target <= next.t) {
        const span = Math.max(1, next.t - previous.t);
        return blend(previous, next, clamp01((target - previous.t) / span));
      }
    }
    const latest = list[list.length - 1];
    return { ...latest, p: cloneVec(latest.p), v: cloneVec(latest.v), interpolationAlpha: 1, ...decodeFlags(latest.flags) };
  }

  sample(now = Date.now()): InterpolatedRemotePlayer[] {
    return [...this.buffers.keys()].map((id) => this.get(id, now)).filter((v): v is InterpolatedRemotePlayer => v !== null);
  }

  get size(): number { return this.buffers.size; }
}
