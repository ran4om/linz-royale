import * as THREE from 'three';
import type { LandmarkId, NavData, Vec3 } from '../shared/types';

export interface WorldRayHit {
  distance: number;
  point?: THREE.Vector3 | Vec3;
  normal?: THREE.Vector3 | Vec3;
  colliderId?: string;
}

/** Minimal world surface used by gameplay. MapLoader can satisfy this structurally. */
export interface WorldCollider {
  getGroundHeight(x: number, z: number): number;
  resolveCircleCollision(x: number, z: number, radius: number, playerY?: number): { x: number; z: number; collided?: boolean } | Vec3 | null;
  raycastWorld(origin: THREE.Vector3 | Vec3, dir: THREE.Vector3 | Vec3, maxDist: number): WorldRayHit | null;
  isInWater(x: number, z: number): boolean;
  getLandmarkAt(x: number, z: number): LandmarkId | undefined;
  getNavData(): NavData;
}

export function vectorFrom(value: THREE.Vector3 | Vec3 | undefined, fallback = new THREE.Vector3()): THREE.Vector3 {
  if (!value) return fallback.clone();
  return value instanceof THREE.Vector3 ? value.clone() : new THREE.Vector3(value[0], value[1], value[2]);
}

export function resolvePosition(result: ReturnType<WorldCollider['resolveCircleCollision']>, x: number, z: number): { x: number; z: number } {
  if (!result) return { x, z };
  if (Array.isArray(result)) return { x: result[0], z: result[2] };
  return { x: result.x, z: result.z };
}
