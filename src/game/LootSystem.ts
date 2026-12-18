import * as THREE from 'three';
import { ARMOR_SHIELD, RARITY_COLOR, WEAPONS } from '../shared/constants';
import type { LootItem, LootKind, NavData, PlayerState, WeaponId } from '../shared/types';
import { createLootCrateModel } from '../assets/WorldProps';

export interface LootOptions { scene?: THREE.Scene; nav: NavData; seed?: number; }
export class LootSystem {
  readonly items: LootItem[] = []; private readonly scene?: THREE.Scene; private readonly meshes = new Map<string, THREE.Object3D>(); private readonly rng: () => number;
  constructor(options: LootOptions) { this.scene = options.scene; this.rng = seeded(options.seed ?? 1); this.spawnFromNav(options.nav); }
  private spawnFromNav(nav: NavData): void { nav.lootSpawns.forEach((spawn, index) => { const kindRoll = this.rng(); const kind: LootKind = kindRoll < 0.32 ? 'weapon' : kindRoll < 0.58 ? 'ammo' : kindRoll < 0.75 ? 'shield_cell' : kindRoll < 0.86 ? 'medkit' : kindRoll < 0.94 ? 'armor' : 'patch_chip'; const rarity = spawn.tier; const weaponId: WeaponId | undefined = kind === 'weapon' ? Object.keys(WEAPONS)[Math.floor(this.rng() * Object.keys(WEAPONS).length)] as WeaponId : undefined; const item: LootItem = { id: `loot-${index}`, kind, rarity, position: [spawn.x, spawn.y, spawn.z], weaponId, amount: kind === 'ammo' ? 45 : kind === 'shield_cell' ? 2 : 1, armorTier: kind === 'armor' ? (rarity === 'legendary' ? 3 : rarity === 'epic' ? 2 : 1) : undefined, label: weaponId ? WEAPONS[weaponId].codename : kind.replace('_', ' ') }; this.add(item); }); }
  add(item: LootItem): void { this.items.push(item); const mesh = createLootCrateModel(item.rarity === 'legendary' ? 'epic' : item.rarity === 'epic' ? 'epic' : item.rarity === 'rare' ? 'rare' : 'common'); mesh.position.set(...item.position); mesh.userData.lootId = item.id; mesh.userData.baseY = item.position[1]; this.scene?.add(mesh); this.meshes.set(item.id, mesh); }
  update(dt: number): void { for (const mesh of this.meshes.values()) { mesh.position.y = (mesh.userData.baseY as number) + Math.sin(performance.now() * 0.002 + mesh.uuid.length) * 0.045; mesh.rotation.y += dt * 0.15; } }
  findNearestInteractable(position: [number, number, number], range = 2.6): LootItem | undefined { const p = new THREE.Vector3(...position); return this.items.filter((item) => !item.takenBy).map((item) => ({ item, distance: p.distanceTo(new THREE.Vector3(...item.position)) })).filter((v) => v.distance <= range).sort((a, b) => a.distance - b.distance)[0]?.item; }
  pickupLoot(player: PlayerState, lootId: string): LootItem | undefined { const item = this.items.find((v) => v.id === lootId && !v.takenBy); if (!item || new THREE.Vector3(...player.position).distanceTo(new THREE.Vector3(...item.position)) > 2.6) return undefined; if (item.kind === 'weapon' && item.weaponId) { const empty = player.weapons.findIndex((v) => !v); const slot = empty >= 0 ? empty : player.activeSlot; player.weapons[slot as 0 | 1 | 2] = { weaponId: item.weaponId, ammoInMag: WEAPONS[item.weaponId].magazine, ammoReserve: WEAPONS[item.weaponId].reserveMax, fireMode: WEAPONS[item.weaponId].fireModes[0] }; }
    else if (item.kind === 'armor' && item.armorTier && ARMOR_SHIELD[item.armorTier] > player.shieldMax) { player.shieldMax = ARMOR_SHIELD[item.armorTier]; player.shield = player.shieldMax; }
    else if (item.kind === 'ammo') { for (const entry of player.weapons) if (entry) entry.ammoReserve = Math.min(WEAPONS[entry.weaponId].reserveMax, entry.ammoReserve + item.amount); }
    else if (item.kind === 'shield_cell') player.shield = Math.min(player.shieldMax, player.shield + 25 * item.amount);
    else if (item.kind === 'medkit') player.health = Math.min(player.maxHealth, player.health + 100);
    item.takenBy = player.id; const mesh = this.meshes.get(item.id); if (mesh) { this.scene?.remove(mesh); this.meshes.delete(item.id); } return item; }
}
function seeded(seed: number): () => number { let x = seed >>> 0; return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 0x100000000; }; }
