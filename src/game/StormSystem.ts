import type { MatchDurationPreset, NavData, PlayerState, StormPhaseSpec, StormState, Vec2 } from '../shared/types';
import { STORM_DEMO, STORM_STANDARD } from '../shared/constants';
import { VfxSystem } from './VfxSystem';

export interface StormOptions { nav: NavData; duration?: MatchDurationPreset; seed?: number; vfx?: VfxSystem; now?: () => number; onDamage?: (player: PlayerState, damage: number) => void; }

/** Storm controller anchored to the canonical JKU landmark IDs from jku-nav.json. */
export class StormSystem {
  readonly state: StormState;
  private readonly phases: StormPhaseSpec[];
  private readonly nav: NavData;
  private readonly vfx?: VfxSystem;
  private readonly now: () => number;
  private readonly onDamage?: (player: PlayerState, damage: number) => void;
  private readonly rng: () => number;
  private readonly stormLandmarks: Array<{ x: number; z: number }>;

  constructor(options: StormOptions) {
    this.nav = options.nav;
    this.vfx = options.vfx;
    this.now = options.now ?? (() => Date.now());
    this.onDamage = options.onDamage;
    this.phases = options.duration === 'standard' ? STORM_STANDARD : STORM_DEMO;
    this.rng = seeded(options.seed ?? 1);
    this.stormLandmarks = options.nav.landmarks
      .filter((landmark) => isStormLandmark(landmark.id, landmark.name))
      .map((landmark) => ({ x: landmark.x, z: landmark.z }));

    const heart = campusHeart(this.stormLandmarks, options.nav);
    // A compact opening ring keeps the demo match in the dense JKU core.
    const radius = 220;
    const now = this.now();
    this.state = {
      phaseIndex: -1,
      stage: 'hold',
      center: [heart[0], heart[1]],
      radius,
      targetCenter: [heart[0], heart[1]],
      targetRadius: radius,
      stageEndsAt: now + 10_000,
      dps: 1,
      matchEndsAt: now + (options.duration === 'standard' ? 480 : 240) * 1000,
    };
  }

  update(dt: number, players: PlayerState[]): StormState {
    const now = this.now();
    if (now >= this.state.stageEndsAt && this.state.phaseIndex < this.phases.length - 1) {
      this.state.phaseIndex += 1;
      const phase = this.phases[this.state.phaseIndex];
      this.state.stage = 'shrink';
      this.state.stageEndsAt = now + phase.shrinkTime * 1000;
      this.state.targetRadius = this.state.radius * phase.radiusScale;
      const landmark = this.stormLandmarks.length ? this.stormLandmarks[this.state.phaseIndex % this.stormLandmarks.length] : undefined;
      this.state.targetCenter = landmark
        ? [landmark.x, landmark.z]
        : [this.state.center[0] + (this.rng() - 0.5) * this.state.radius, this.state.center[1] + (this.rng() - 0.5) * this.state.radius];
      this.state.dps = phase.dps;
    }

    if (this.state.stage === 'shrink') {
      const phase = this.phases[this.state.phaseIndex];
      const duration = Math.max(0.01, phase.shrinkTime * 1000);
      const t = 1 - Math.max(0, this.state.stageEndsAt - now) / duration;
      const k = Math.min(1, t);
      this.state.center[0] += (this.state.targetCenter[0] - this.state.center[0]) * k;
      this.state.center[1] += (this.state.targetCenter[1] - this.state.center[1]) * k;
      this.state.radius += (this.state.targetRadius - this.state.radius) * k;
      if (now >= this.state.stageEndsAt) {
        this.state.stage = 'hold';
        this.state.stageEndsAt = now + (this.phases[this.state.phaseIndex + 1]?.holdTime ?? 9999) * 1000;
      }
    }
    if (this.state.phaseIndex >= this.phases.length - 1 && now >= this.state.stageEndsAt) this.state.stage = 'final';

    for (const player of players) {
      if (!player.alive) continue;
      const dx = player.position[0] - this.state.center[0];
      const dz = player.position[2] - this.state.center[1];
      if (Math.hypot(dx, dz) > this.state.radius) this.onDamage?.(player, this.state.dps * dt);
    }
    this.vfx?.updateStorm(this.state.center, this.state.radius);
    return this.state;
  }

  stormEdgeDistance(position: [number, number, number]): number {
    return Math.hypot(position[0] - this.state.center[0], position[2] - this.state.center[1]) - this.state.radius;
  }
}

function isStormLandmark(id: string, name: string): boolean {
  const canonical = new Set([
    'science-park-1', 'science-park-2', 'science-park-3', 'science-park-4', 'science-park-5',
    'kepler-building', 'kepler-hall', 'learning-center', 'mensa', 'jku-teich',
  ]);
  return canonical.has(id) || /science park [1-5]|kepler|learning|library|mensa|teich/i.test(name);
}

function campusHeart(points: Array<{ x: number; z: number }>, nav: NavData): Vec2 {
  if (!points.length) return [0, 0];
  // The heart is the centroid of the canonical inner-campus landmarks, which avoids the remote
  // TNF and Schloss outliers while still covering the Teichwerk / Kepler / Mensa routes.
  return [
    points.reduce((sum, point) => sum + point.x, 0) / points.length,
    points.reduce((sum, point) => sum + point.z, 0) / points.length,
  ];
}

function seeded(seed: number): () => number {
  let x = seed >>> 0;
  return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 0x100000000; };
}
