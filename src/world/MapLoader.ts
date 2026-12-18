import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { NAV_DATA_URL } from '../shared/constants';
import type { LandmarkId, NavCollider, NavData, Vec3 } from '../shared/types';
import type { WorldCollider, WorldRayHit } from '../game/WorldQuery';
import { buildAtmosphereRig, type AtmosphereHandle } from './AtmosphereRig';
import { buildHeroBuildingsLayer, type HeroBuildingsHandle } from './HeroBuildingsLayer';
import { buildCampusDetailLayer, type CampusDetailHandle, type CampusAabb } from './CampusDetailLayer';
import { buildTacticalArenaLayer, type TacticalArenaHandle } from './TacticalArenaLayer';

const EMPTY_NAV = {
  origin: { lat: 48.3364, lon: 14.3212 },
  bounds: { minX: -420, maxX: 420, minZ: -340, maxZ: 340 },
  landmarks: [], colliders: [], waterZones: [], spawnPoints: [], lootSpawns: [], hackNodes: [], npcSpawns: [],
} as unknown as NavData;

/** Loads the generated JKU scene and exposes gameplay queries over jku-nav.json. */
export class MapLoader implements WorldCollider {
  readonly scene: THREE.Scene;
  readonly navUrl: string;
  private navData: NavData = EMPTY_NAV;
  private root?: THREE.Object3D;
  private atmosphere?: AtmosphereHandle;
  private hero?: HeroBuildingsHandle;
  private detail?: CampusDetailHandle;
  private arena?: TacticalArenaHandle;
  private elapsed = 0;
  private readonly raycaster = new THREE.Raycaster();
  private readonly gltfLoader = new GLTFLoader();
  private readonly renderer?: THREE.WebGLRenderer;
  private readonly gridCellSize = 24;
  private readonly colliderGrid = new Map<number, NavCollider[]>();
  private colliderIndices = new Map<NavCollider, number>();
  private visited = new Uint32Array(0);
  private visitStamp = 1;
  private readonly candidateScratch: NavCollider[] = [];

  constructor(scene = new THREE.Scene(), navUrl = NAV_DATA_URL, renderer?: THREE.WebGLRenderer) {
    this.scene = scene;
    this.navUrl = navUrl;
    this.renderer = renderer;
  }

  async load(): Promise<this> {
    this.dispose();
    const [nav, gltf] = await Promise.all([
      fetch(this.navUrl).then(async (response) => {
        if (!response.ok) throw new Error(`Unable to load navigation data (${response.status})`);
        return response.json() as Promise<NavData>;
      }),
      new Promise<THREE.Group>((resolve, reject) => this.gltfLoader.load('/assets/map/jku-campus.glb', (result) => resolve(result.scene), undefined, reject)),
    ]);

    this.navData = nav;
    this.root = gltf;
    this.prepareMaterials(gltf);
    this.scene.add(gltf);

    // The rig owns the only sky, fog, sun, hemi light, rim light and water implementation.
    this.atmosphere = buildAtmosphereRig(this.scene, this.renderer ?? null, nav);

    // Let the browser paint the GLB and sky before generating the procedural layers.
    await new Promise<void>((resolve) => {
      const raf = globalThis.requestAnimationFrame;
      if (raf) raf(() => resolve()); else setTimeout(resolve, 0);
    });

    // Hero buildings go first so their extra colliders protect canopies, steps and roofs.
    this.hero = buildHeroBuildingsLayer(nav, gltf);
    this.scene.add(this.hero.group);
    nav.colliders.push(...this.hero.extraColliders);

    // Campus detail is planned against the original nav plus hero footprints.
    this.detail = buildCampusDetailLayer(nav);

    // Arena planning avoids detail footprints. It also hides instanced props that would z-fight
    // with containers and stage pieces before those detail colliders are committed to nav.
    this.arena = buildTacticalArenaLayer(nav, { avoid: this.detail.extraColliders });
    this.scene.add(this.arena.group);
    const keptDetailColliders = this.arena.clearOverlaps(this.detail.group, this.detail.extraColliders);
    this.detail.extraColliders.splice(0, this.detail.extraColliders.length, ...keptDetailColliders);
    this.scene.add(this.detail.group);
    nav.colliders.push(...this.detail.extraColliders.map((c, i) => this.toNavCollider(c, `detail_${i}`, 'prop', 'Campus detail')));
    nav.colliders.push(...this.arena.toNavColliders());
    this.buildSpatialGrid();

    this.elapsed = 0;
    return this;
  }

  /** Allows a host to provide already-fetched nav data in tests or offline mode. */
  setNavData(nav: NavData): this { this.navData = nav; return this; }

  /** Smoothly changes the atmosphere preset, for example `sunny_linz` or `danube_fog`. */
  setWeather(condition: string): void { this.atmosphere?.setWeather?.(condition); }

  /** Per-frame world animation. The camera argument is optional for existing callers. */
  update(dt: number, cameraPos?: THREE.Vector3): void {
    const step = Math.max(0, dt);
    this.elapsed += step;
    this.atmosphere?.update(step, this.elapsed, cameraPos);
    this.hero?.update(step, this.elapsed);
    this.detail?.update(step, this.elapsed);
    this.arena?.update(step, this.elapsed);
  }

  dispose(): void {
    this.atmosphere?.dispose(); this.atmosphere = undefined;
    this.hero?.dispose(); this.hero = undefined;
    this.detail?.dispose(); this.detail = undefined;
    this.arena?.dispose(); this.arena = undefined;
    if (this.root) { this.root.removeFromParent(); this.root = undefined; }
    this.elapsed = 0;
    this.colliderGrid.clear(); this.colliderIndices.clear(); this.visited = new Uint32Array(0);
  }

  getGroundHeight(x: number, z: number): number {
    return this.arena?.groundHeightAt(x, z) ?? 0;
  }

  resolveCircleCollision(x: number, z: number, radius: number, playerY = 0): { x: number; z: number; collided: boolean } {
    let px = x; let pz = z; let collided = false;
    const candidates = this.queryGrid(px, pz, radius + 1);
    for (const collider of candidates) {
      if (collider.kind !== 'building' && collider.kind !== 'wall' && collider.kind !== 'prop' && collider.kind !== 'vehicle') continue;
      if (playerY >= collider.maxY - 0.5 || playerY + 1.8 <= collider.minY) continue;
      const cx = Math.max(collider.minX, Math.min(px, collider.maxX));
      const cz = Math.max(collider.minZ, Math.min(pz, collider.maxZ));
      const dx = px - cx; const dz = pz - cz; const d2 = dx * dx + dz * dz;
      if (d2 >= radius * radius) continue;
      collided = true;
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2); const push = (radius - d) / d;
        px += dx * push; pz += dz * push;
      } else {
        const left = Math.abs(px - collider.minX); const right = Math.abs(collider.maxX - px);
        const front = Math.abs(pz - collider.minZ); const back = Math.abs(collider.maxZ - pz);
        const nearest = Math.min(left, right, front, back);
        if (nearest === left) px = collider.minX - radius;
        else if (nearest === right) px = collider.maxX + radius;
        else if (nearest === front) pz = collider.minZ - radius;
        else pz = collider.maxZ + radius;
      }
    }
    return { x: px, z: pz, collided };
  }

  raycastWorld(origin: THREE.Vector3 | Vec3, dir: THREE.Vector3 | Vec3, maxDist: number): WorldRayHit | null {
    const o = origin instanceof THREE.Vector3 ? origin : new THREE.Vector3(origin[0], origin[1], origin[2]);
    const d = dir instanceof THREE.Vector3 ? dir.clone() : new THREE.Vector3(dir[0], dir[1], dir[2]);
    if (d.lengthSq() < 1e-10) return null;
    d.normalize();
    let best: WorldRayHit | null = null;
    const candidates = this.rayGridCandidates(o, d, maxDist);
    for (const c of candidates) {
      const hit = this.rayAabb(o, d, c.minX, c.maxX, c.minY, c.maxY, c.minZ, c.maxZ, maxDist);
      if (hit && (!best || hit.distance < best.distance)) best = { ...hit, colliderId: c.id };
    }
    if (best) return best;
    this.raycaster.set(o, d);
    this.raycaster.far = maxDist;
    const hits = this.raycaster.intersectObject(this.scene, true);
    const hit = hits[0];
    return hit ? { distance: hit.distance, point: hit.point, normal: hit.face?.normal } : null;
  }

  isInWater(x: number, z: number): boolean {
    // The Teichwerk deck and pier are intentionally walkable, even though they overlap the pond polygon.
    if (x >= -44 && x <= -28 && z >= -47.5 && z <= -38.5) return false;
    return this.navData.waterZones.some((zone) => this.pointInPolygon(x, z, zone.polygon));
  }

  getLandmarkAt(x: number, z: number): LandmarkId | undefined {
    let nearest: { id: LandmarkId; distance: number } | undefined;
    for (const landmark of this.navData.landmarks) {
      const distance = Math.hypot(landmark.x - x, landmark.z - z);
      if (distance <= landmark.radius && (!nearest || distance < nearest.distance)) nearest = { id: landmark.id, distance };
    }
    return nearest?.id;
  }

  getNavData(): NavData { return this.navData; }

  private prepareMaterials(root: THREE.Object3D): void {
    root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true; mesh.receiveShadow = true;
      const material = mesh.material as THREE.MeshStandardMaterial;
      if (!material || !material.isMeshStandardMaterial) return;
      const name = mesh.name.toLowerCase();
      if (name === 'ground' || name === 'ground_apron' || name.includes('terrain')) this.installGroundDetailShader(material);
    });
  }

  private installGroundDetailShader(material: THREE.MeshStandardMaterial): void {
    if (material.userData.jkuGroundDetail) return;
    material.userData.jkuGroundDetail = true;
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'varying vec3 vJkuGroundWorldPos;\nvoid main() {')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\n  vJkuGroundWorldPos = worldPosition.xyz;');
      const detail = /* glsl */ `
        varying vec3 vJkuGroundWorldPos;
        float jkuHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float jkuNoise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float a = jkuHash(i), b = jkuHash(i + vec2(1.0, 0.0));
          float c = jkuHash(i + vec2(0.0, 1.0)), d = jkuHash(i + vec2(1.0, 1.0));
          return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
        }
        void jkuGroundDetail(inout vec4 color) {
          vec2 p = vJkuGroundWorldPos.xz;
          float luma = dot(color.rgb, vec3(0.299, 0.587, 0.114));
          float sat = max(color.r, max(color.g, color.b)) - min(color.r, min(color.g, color.b));
          float grass = smoothstep(0.0, 0.09, color.g - color.r * 1.03) * smoothstep(0.0, 0.09, color.g - color.b * 1.06);
          float asphalt = (1.0 - grass) * (1.0 - smoothstep(0.30, 0.42, luma)) * (1.0 - smoothstep(0.08, 0.22, sat));
          float paver = max(0.0, 1.0 - grass - asphalt);
          float fade = 1.0 - smoothstep(4.0, 65.0, distance(cameraPosition.xz, p));
          float grain = jkuNoise(p * 4.5) * 0.5 + jkuNoise(p * 17.0) * 0.3 + jkuNoise(p * 64.0) * 0.2;
          float blades = 0.5 + 0.5 * sin(p.x * 31.0 + sin(p.y * 3.7) * 2.0) * sin(p.y * 27.0);
          vec3 grassCol = color.rgb * (0.78 + 0.28 * grain + 0.08 * blades);
          float aggregate = smoothstep(0.52, 0.72, jkuNoise(p * 15.0) + 0.22 * jkuNoise(p * 46.0));
          vec3 asphaltCol = color.rgb * (0.78 + 0.24 * grain) + vec3(0.14) * aggregate;
          vec2 tile = p * 0.92;
          vec2 f = fract(tile);
          float edge = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
          float grout = 1.0 - smoothstep(0.025, 0.075, edge);
          vec3 stoneCol = color.rgb * (0.86 + 0.22 * grain) * (1.0 - 0.16 * grout) + vec3(0.04) * grout;
          vec3 detailed = grassCol * grass + asphaltCol * asphalt + stoneCol * paver;
          color.rgb = mix(color.rgb, detailed, clamp(fade * 0.72, 0.0, 1.0));
        }
      `;
      const detailGlobal = detail;
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', detailGlobal + '\nvoid main() {')
        .replace('#include <map_fragment>', '#include <map_fragment>\n  jkuGroundDetail(diffuseColor);');
    };
    material.needsUpdate = true;
  }

  private toNavCollider(c: CampusAabb, id: string, kind: NavCollider['kind'], name: string): NavCollider {
    return { id, kind, name, minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY, minZ: c.minZ, maxZ: c.maxZ };
  }

  private gridKey(ix: number, iz: number): number { return (ix + 32768) * 65536 + (iz + 32768); }
  private buildSpatialGrid(): void {
    this.colliderGrid.clear(); this.colliderIndices.clear();
    this.visited = new Uint32Array(this.navData.colliders.length);
    this.navData.colliders.forEach((c, i) => {
      this.colliderIndices.set(c, i);
      const minX = Math.floor(c.minX / this.gridCellSize), maxX = Math.floor(c.maxX / this.gridCellSize);
      const minZ = Math.floor(c.minZ / this.gridCellSize), maxZ = Math.floor(c.maxZ / this.gridCellSize);
      for (let ix = minX; ix <= maxX; ix++) for (let iz = minZ; iz <= maxZ; iz++) {
        const key = this.gridKey(ix, iz); let bucket = this.colliderGrid.get(key);
        if (!bucket) this.colliderGrid.set(key, bucket = []); bucket.push(c);
      }
    });
  }
  private queryGrid(x: number, z: number, extent: number): NavCollider[] {
    const out = this.candidateScratch; out.length = 0; const stamp = ++this.visitStamp;
    const minX = Math.floor((x - extent) / this.gridCellSize), maxX = Math.floor((x + extent) / this.gridCellSize);
    const minZ = Math.floor((z - extent) / this.gridCellSize), maxZ = Math.floor((z + extent) / this.gridCellSize);
    for (let ix = minX; ix <= maxX; ix++) for (let iz = minZ; iz <= maxZ; iz++) {
      const bucket = this.colliderGrid.get(this.gridKey(ix, iz)); if (!bucket) continue;
      for (const c of bucket) { const i = this.colliderIndices.get(c)!; if (this.visited[i] !== stamp) { this.visited[i] = stamp; out.push(c); } }
    }
    return out;
  }
  private rayGridCandidates(o: THREE.Vector3, d: THREE.Vector3, maxDist: number): NavCollider[] {
    const out = this.candidateScratch; out.length = 0; const stamp = ++this.visitStamp;
    const steps = Math.max(1, Math.ceil(maxDist / (this.gridCellSize * 0.7)));
    for (let i = 0; i <= steps; i++) {
      const t = maxDist * i / steps; const bucket = this.colliderGrid.get(this.gridKey(Math.floor((o.x + d.x * t) / this.gridCellSize), Math.floor((o.z + d.z * t) / this.gridCellSize)));
      if (!bucket) continue;
      for (const c of bucket) { const n = this.colliderIndices.get(c)!; if (this.visited[n] !== stamp) { this.visited[n] = stamp; out.push(c); } }
    }
    return out;
  }

  private rayAabb(o: THREE.Vector3, d: THREE.Vector3, minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number, maxDist: number): WorldRayHit | null {
    let tmin = 0; let tmax = maxDist;
    for (const [origin, direction, min, max] of [[o.x, d.x, minX, maxX], [o.y, d.y, minY, maxY], [o.z, d.z, minZ, maxZ]] as Array<[number, number, number, number]>) {
      if (Math.abs(direction) < 1e-8) { if (origin < min || origin > max) return null; continue; }
      let a = (min - origin) / direction; let b = (max - origin) / direction;
      if (a > b) [a, b] = [b, a];
      tmin = Math.max(tmin, a); tmax = Math.min(tmax, b);
      if (tmin > tmax) return null;
    }
    const point = o.clone().addScaledVector(d, tmin);
    return { distance: tmin, point, normal: undefined };
  }

  private pointInPolygon(x: number, z: number, polygon: Array<[number, number]>): boolean {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const [xi, zi] = polygon[i]; const [xj, zj] = polygon[j];
      if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / ((zj - zi) || 1e-9) + xi) inside = !inside;
    }
    return inside;
  }
}

export async function loadMap(scene: THREE.Scene, navUrl = NAV_DATA_URL, renderer?: THREE.WebGLRenderer): Promise<MapLoader> {
  return new MapLoader(scene, navUrl, renderer).load();
}
