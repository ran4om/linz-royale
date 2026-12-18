import * as THREE from 'three';
import { damageAtRange, fireIntervalMs, WEAPONS } from '../shared/constants';
import type { FireMode, HitEvent, PatchEffectModifiers, PlayerId, PlayerState, WeaponId, WeaponInventoryEntry, WeaponSlot } from '../shared/types';
import { WorldCollider, vectorFrom } from './WorldQuery';
import { VfxSystem } from './VfxSystem';

export interface CombatTarget { state: PlayerState; radius?: number; headHeight?: number; }
export interface CombatOptions { world: WorldCollider; vfx?: VfxSystem; now?: () => number; onHit?: (event: HitEvent) => void; onShot?: (weapon: WeaponId) => void; }

export class CombatSystem {
  private readonly world: WorldCollider; private readonly vfx?: VfxSystem; private readonly now: () => number; private readonly onHit?: (event: HitEvent) => void; private readonly onShot?: (weapon: WeaponId) => void;
  private readonly modifiers = new Map<PlayerId, PatchEffectModifiers>(); private readonly lastShot = new Map<PlayerId, number>(); private readonly bloom = new Map<PlayerId, number>();
  constructor(options: CombatOptions) { this.world = options.world; this.vfx = options.vfx; this.now = options.now ?? (() => Date.now()); this.onHit = options.onHit; this.onShot = options.onShot; }
  applyPatchModifiers(id: PlayerId, mods: PatchEffectModifiers): void { this.modifiers.set(id, mods); }
  getSpread(player: PlayerState, ads = player.ads): number { const spec = WEAPONS[player.weapons[player.activeSlot]?.weaponId ?? 'hotfix_pistol']; const move = Math.hypot(player.velocity[0], player.velocity[2]) > 0.3 ? spec.spreadMove : 0; const b = this.bloom.get(player.id) ?? 0; return (ads ? spec.spreadAds : spec.spreadHip) + move + b * (this.modifiers.get(player.id)?.spreadMul ?? 1); }
  update(dt: number): void { for (const [id, value] of this.bloom) { const weaponId = [...this.lastShot.keys()].includes(id) ? undefined : undefined; this.bloom.set(id, Math.max(0, value - dt * (weaponId ? 5 : 10))); } }
  canFire(player: PlayerState, t = this.now()): boolean { const entry = player.weapons[player.activeSlot]; if (!entry || player.reloading || !player.alive || entry.ammoInMag <= 0) return false; const spec = WEAPONS[entry.weaponId]; const mod = this.modifiers.get(player.id); return t - (this.lastShot.get(player.id) ?? -Infinity) >= fireIntervalMs(spec) / (mod?.fireRateMul ?? 1); }
  fire(player: PlayerState, origin: THREE.Vector3 | [number, number, number], direction: THREE.Vector3 | [number, number, number], targets: CombatTarget[], t = this.now()): HitEvent[] {
    const entry = player.weapons[player.activeSlot]; if (!entry || !this.canFire(player, t)) return [];
    const spec = WEAPONS[entry.weaponId]; const mod = this.modifiers.get(player.id); const pellets = spec.pellets; entry.ammoInMag -= 1; this.lastShot.set(player.id, t); this.bloom.set(player.id, Math.min(spec.spreadMax, (this.bloom.get(player.id) ?? 0) + spec.spreadPerShot)); this.onShot?.(spec.id);
    this.vfx?.spawnMuzzleFlash(vectorFrom(origin), vectorFrom(direction));
    const results: HitEvent[] = []; const baseDir = vectorFrom(direction).normalize();
    for (let i = 0; i < pellets; i += 1) { const spread = THREE.MathUtils.degToRad(this.getSpread(player) * (mod?.spreadMul ?? 1)); const dir = baseDir.clone(); if (spread > 0) { const yaw = (Math.random() - 0.5) * spread; const pitch = (Math.random() - 0.5) * spread; dir.applyEuler(new THREE.Euler(pitch, yaw, 0)); }
      const worldHit = this.world.raycastWorld(vectorFrom(origin), dir, spec.falloffEnd + 30); let nearest = worldHit?.distance ?? Infinity; let hitTarget: CombatTarget | undefined; let hitPoint = worldHit?.point ? vectorFrom(worldHit.point) : vectorFrom(origin).addScaledVector(dir, nearest);
      for (const target of targets) { if (!target.state.alive || target.state.id === player.id) continue; const center = new THREE.Vector3(...target.state.position).add(new THREE.Vector3(0, 0.9, 0)); const radius = target.radius ?? 0.42; const to = center.clone().sub(vectorFrom(origin)); const along = to.dot(dir); if (along < 0 || along > nearest) continue; const closest = vectorFrom(origin).addScaledVector(dir, along); if (closest.distanceToSquared(center) <= radius * radius) { nearest = along; hitTarget = target; hitPoint = closest; } }
      if (!hitTarget) { if (Number.isFinite(nearest)) this.vfx?.spawnTracer(origin instanceof THREE.Vector3 ? origin : new THREE.Vector3(...origin), hitPoint); continue; }
      const dist = nearest; const bodyCenter = new THREE.Vector3(...hitTarget.state.position).add(new THREE.Vector3(0, 0.92, 0)); const headshot = hitPoint.y > hitTarget.state.position[1] + (targetHeadHeight(hitTarget)); const raw = damageAtRange(spec, dist) * (mod?.damageMul ?? 1) * (headshot ? spec.headshotMultiplier : 1); const blocked = this.isBlockedByDome(player, hitPoint, targets); if (blocked) continue; const wasShield = hitTarget.state.shield; const shieldDamage = Math.min(hitTarget.state.shield, raw); hitTarget.state.shield -= shieldDamage; hitTarget.state.health = Math.max(0, hitTarget.state.health - Math.max(0, raw - shieldDamage)); const shieldBroken = wasShield > 0 && hitTarget.state.shield <= 0; const killed = hitTarget.state.health <= 0; const event: HitEvent = { shooterId: player.id, targetId: hitTarget.state.id, weaponId: spec.id, damage: raw, headshot, shieldBroken, killed, point: [hitPoint.x, hitPoint.y, hitPoint.z], from: player.position, t };
      this.onHit?.(event); this.vfx?.spawnTracer(origin instanceof THREE.Vector3 ? origin : new THREE.Vector3(...origin), hitPoint); results.push(event);
    }
    return results;
  }
  reload(player: PlayerState, tactical = true, t = this.now()): boolean { const entry = player.weapons[player.activeSlot]; if (!entry || player.reloading || entry.ammoInMag >= WEAPONS[entry.weaponId].magazine || entry.ammoReserve <= 0) return false; const spec = WEAPONS[entry.weaponId]; const mod = this.modifiers.get(player.id); player.reloading = true; player.reloadEndsAt = t + (tactical && entry.ammoInMag > 0 ? spec.reloadTime : spec.reloadEmptyTime) * 1000 / (mod?.reloadMul ?? 1); return true; }
  updateReload(player: PlayerState, t = this.now()): boolean { if (!player.reloading || !player.reloadEndsAt || t < player.reloadEndsAt) return false; const entry = player.weapons[player.activeSlot]; if (!entry) return false; const spec = WEAPONS[entry.weaponId]; const need = spec.magazine - entry.ammoInMag; const loaded = Math.min(need, entry.ammoReserve); entry.ammoInMag += loaded; entry.ammoReserve -= loaded; player.reloading = false; player.reloadEndsAt = undefined; return true; }
  switchSlot(player: PlayerState, slot: WeaponSlot): boolean { if (!player.weapons[slot] || player.reloading) return false; player.activeSlot = slot; return true; }
  private isBlockedByDome(shooter: PlayerState, point: THREE.Vector3, targets: CombatTarget[]): boolean { return targets.some((target) => target.state.ability === 'kernel_shield' && target.state.abilityActiveUntil && target.state.abilityActiveUntil > this.now() && new THREE.Vector3(...target.state.position).distanceTo(point) < 4.5 && target.state.id !== shooter.id); }
}
function targetHeadHeight(target: CombatTarget): number { return target.headHeight ?? 1.48; }

export function createWeaponInventory(weaponId: WeaponId): WeaponInventoryEntry { const spec = WEAPONS[weaponId]; return { weaponId, ammoInMag: spec.magazine, ammoReserve: spec.reserveMax, fireMode: spec.fireModes[0] as FireMode }; }
