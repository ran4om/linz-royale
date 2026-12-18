/** Small pure helpers over NavData (jku-nav.json). Safe to use from any module. */
import type { NavData, NavLandmark, Vec2, Vec3 } from './types';

export function landmarkByName(nav: NavData, name: string | undefined): NavLandmark | undefined {
  if (!name) return undefined;
  return nav.landmarks.find((l) => l.name === name);
}

export function landmarkById(nav: NavData, id: string): NavLandmark | undefined {
  return nav.landmarks.find((l) => l.id === id);
}

export function nearestLandmark(nav: NavData, x: number, z: number): { landmark: NavLandmark; distance: number } | null {
  let best: NavLandmark | null = null;
  let bestD = Infinity;
  for (const l of nav.landmarks) {
    const d = Math.hypot(l.x - x, l.z - z);
    if (d < bestD) {
      bestD = d;
      best = l;
    }
  }
  return best ? { landmark: best, distance: bestD } : null;
}

export function toVec3(p: { x: number; y: number; z: number }): Vec3 {
  return [p.x, p.y, p.z];
}

export function toVec2(p: { x: number; z: number }): Vec2 {
  return [p.x, p.z];
}

/** Compass bearing in degrees (0 = north/−Z, 90 = east/+X) from a to b on the ground plane. */
export function bearingTo(ax: number, az: number, bx: number, bz: number): number {
  const deg = (Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI;
  return (deg + 360) % 360;
}

/** Compass bearing of a three.js yaw (yaw 0 = looking −Z). */
export function yawToBearing(yaw: number): number {
  return ((((-yaw * 180) / Math.PI) % 360) + 360) % 360;
}

/** Centre of the playable bounds. */
export function boundsCenter(nav: NavData): Vec2 {
  return [(nav.bounds.minX + nav.bounds.maxX) / 2, (nav.bounds.minZ + nav.bounds.maxZ) / 2];
}
