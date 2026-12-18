import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LIGHTING, NAV_DATA_URL, PALETTE } from '../shared/constants';
import type { LandmarkId, NavData, Vec3 } from '../shared/types';
import type { WorldCollider, WorldRayHit } from '../game/WorldQuery';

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
  private waterMaterials: Array<{ material: THREE.ShaderMaterial; time: { value: number } }> = [];
  private readonly raycaster = new THREE.Raycaster();
  private readonly gltfLoader = new GLTFLoader();
  private readonly renderer?: THREE.WebGLRenderer;

  constructor(scene = new THREE.Scene(), navUrl = NAV_DATA_URL, renderer?: THREE.WebGLRenderer) {
    this.scene = scene;
    this.navUrl = navUrl;
    this.renderer = renderer;
    this.configureLighting();
    if (renderer) this.addPmremSky(renderer);
  }

  async load(): Promise<this> {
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
    this.addRuntimeCampusDetails();
    this.scene.add(gltf);
    return this;
  }

  /** Allows a host to provide already-fetched nav data in tests or offline mode. */
  setNavData(nav: NavData): this { this.navData = nav; return this; }

  update(dt: number): void {
    for (const water of this.waterMaterials) water.time.value += Math.max(0, dt);
  }

  getGroundHeight(_x: number, _z: number): number { return 0; }

  resolveCircleCollision(x: number, z: number, radius: number, _playerY = 0): { x: number; z: number; collided: boolean } {
    let px = x; let pz = z; let collided = false;
    for (const collider of this.navData.colliders) {
      if (collider.kind !== 'building' && collider.kind !== 'wall' && collider.kind !== 'prop') continue;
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
    for (const c of this.navData.colliders) {
      const hit = this.rayAabb(o, d, c.minX, c.maxX, c.minY, c.maxY, c.minZ, c.maxZ, maxDist);
      if (hit && (!best || hit.distance < best.distance)) best = { ...hit, colliderId: c.id };
    }
    return best;
  }

  isInWater(x: number, z: number): boolean {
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

  private configureLighting(): void {
    this.scene.background = new THREE.Color('#8EB7DC');
    this.scene.fog = new THREE.FogExp2('#C8D4DE', 0.0011);
    this.scene.add(new THREE.HemisphereLight('#9CC2E8', '#5A5246', 0.95));
    const sun = new THREE.DirectionalLight('#FFF0D4', 2.8);
    const elevation = THREE.MathUtils.degToRad(LIGHTING.sunElevation);
    const azimuth = THREE.MathUtils.degToRad(LIGHTING.sunAzimuth);
    sun.position.set(Math.sin(azimuth) * Math.cos(elevation) * 260, Math.sin(elevation) * 260, Math.cos(azimuth) * Math.cos(elevation) * 260);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1; sun.shadow.camera.far = 900;
    this.scene.add(sun);
    this.addSkyDome();
  }

  private addSkyDome(): void {
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(900, 48, 24),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        uniforms: {
          zenith: { value: new THREE.Color('#3E6EA8') },
          mid: { value: new THREE.Color('#8EB7DC') },
          horizon: { value: new THREE.Color('#E8D3B8') },
          sunDirection: { value: new THREE.Vector3(-0.45, 0.35, 0.82).normalize() },
        },
        vertexShader: 'varying vec3 vWorld; void main(){vWorld=(modelMatrix*vec4(position,1.0)).xyz; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
        fragmentShader: `uniform vec3 zenith; uniform vec3 mid; uniform vec3 horizon; uniform vec3 sunDirection; varying vec3 vWorld;
          void main(){vec3 direction=normalize(vWorld); float h=clamp(direction.y*0.5+0.5,0.0,1.0); vec3 color=mix(horizon,mid,smoothstep(0.0,0.42,h)); color=mix(color,zenith,smoothstep(0.42,1.0,h)); float sun=pow(max(dot(direction,sunDirection),0.0),420.0); color+=vec3(1.0,0.74,0.42)*sun*0.75; gl_FragColor=vec4(color,1.0);}`,
      }),
    );
    dome.renderOrder = -1000;
    this.scene.add(dome);
  }

  private addPmremSky(renderer: THREE.WebGLRenderer): void {
    const sky = new THREE.Scene();
    sky.background = new THREE.Color('#8EB7DC');
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(900, 32, 16),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        uniforms: { zenith: { value: new THREE.Color('#3E6EA8') }, mid: { value: new THREE.Color('#8EB7DC') }, horizon: { value: new THREE.Color('#E8D3B8') } },
        vertexShader: 'varying vec3 vWorld; void main(){vWorld=(modelMatrix*vec4(position,1.0)).xyz; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
        fragmentShader: 'uniform vec3 zenith; uniform vec3 mid; uniform vec3 horizon; varying vec3 vWorld; void main(){float t=clamp(normalize(vWorld).y*.5+.5,0.0,1.0); vec3 c=mix(horizon,mid,smoothstep(0.0,.42,t)); c=mix(c,zenith,smoothstep(.42,1.0,t)); gl_FragColor=vec4(c,1.0);}',
      }),
    );
    sky.add(dome);
    const pmrem = new THREE.PMREMGenerator(renderer);
    const environment = pmrem.fromScene(sky).texture;
    this.scene.environment = environment;
    pmrem.dispose();
  }

  private prepareMaterials(root: THREE.Object3D): void {
    root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true; mesh.receiveShadow = true;
      const material = mesh.material as THREE.MeshStandardMaterial;
      if (!material || !material.isMeshStandardMaterial) return;
      if (mesh.name.toLowerCase().includes('water')) {
        const shaderMaterial = new THREE.ShaderMaterial({
          uniforms: { time: { value: 0 }, tint: { value: new THREE.Color('#2B7681') } },
          vertexShader: 'uniform float time; varying vec2 vUv; void main(){vUv=uv; vec3 p=position; p.y += sin(p.x*0.16 + time*1.6)*0.035 + cos(p.z*0.12 + time)*0.025; gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.0);}',
          fragmentShader: 'uniform float time; uniform vec3 tint; varying vec2 vUv; void main(){float ripple=.5+.5*sin(vUv.x*42.0+time*1.4)+.25*sin(vUv.y*31.0-time); vec3 color=mix(tint,vec3(.11,.42,.49),clamp(ripple*.22,0.0,.32)); gl_FragColor=vec4(color,.84);}',
          transparent: true, depthWrite: false,
        });
        mesh.material = shaderMaterial;
        this.waterMaterials.push({ material: shaderMaterial, time: shaderMaterial.uniforms.time });
      }
    });
  }

  private addRuntimeCampusDetails(): void {
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(.13, .2, 2.6, 8), new THREE.MeshStandardMaterial({ color: '#50351f', roughness: .95 }));
    const crown = new THREE.Mesh(new THREE.IcosahedronGeometry(1.45, 1), new THREE.MeshStandardMaterial({ color: '#315f2b', roughness: .9 }));
    const points = this.navData.spawnPoints.filter((point, index) => index % 3 === 0 && !this.navData.waterZones.some((zone) => this.pointInPolygon(point.x, point.z, zone.polygon)) && !this.navData.colliders.some((collider) => collider.kind === 'building' && point.x > collider.minX - 2 && point.x < collider.maxX + 2 && point.z > collider.minZ - 2 && point.z < collider.maxZ + 2)).slice(0, 18);
    const trunks = new THREE.InstancedMesh(trunk.geometry, trunk.material, points.length);
    const crowns = [0.82, 1.0, 0.74].map((scale) => new THREE.InstancedMesh(crown.geometry, (crown.material as THREE.MeshStandardMaterial).clone(), points.length));
    (crowns[0].material as THREE.MeshStandardMaterial).color.set('#396f32');
    (crowns[1].material as THREE.MeshStandardMaterial).color.set('#2f642c');
    (crowns[2].material as THREE.MeshStandardMaterial).color.set('#4b7f36');
    const matrix = new THREE.Matrix4();
    points.forEach((point, index) => {
      const scale = 0.8 + (index % 3) * .12;
      matrix.compose(new THREE.Vector3(point.x, 1.3 * scale, point.z), new THREE.Quaternion(), new THREE.Vector3(scale, scale, scale)); trunks.setMatrixAt(index, matrix);
      crowns.forEach((mesh, crownIndex) => { const crownScale = scale * [0.82, 1.0, 0.74][crownIndex]; matrix.compose(new THREE.Vector3(point.x, (2.65 + crownIndex * 1.02) * scale, point.z), new THREE.Quaternion(), new THREE.Vector3(crownScale, crownScale, crownScale)); mesh.setMatrixAt(index, matrix); });
    });
    trunks.instanceMatrix.needsUpdate = true; crowns.forEach((mesh) => { mesh.instanceMatrix.needsUpdate = true; mesh.castShadow = true; });
    trunks.castShadow = true; this.scene.add(trunks, ...crowns);
  }

  private rayAabb(o: THREE.Vector3, d: THREE.Vector3, minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number, maxDist: number): WorldRayHit | null {
    let tmin = 0; let tmax = maxDist;
    for (const [origin, direction, min, max] of [[o.x, d.x, minX, maxX], [o.y, d.y, minY, maxY], [o.z, d.z, minZ, maxZ]] as Array<[number, number, number, number]>) {
      if (Math.abs(direction) < 1e-8) { if (origin < min || origin > max) return null; continue; }
      let a = (min - origin) / direction; let b = (max - origin) / direction; if (a > b) [a, b] = [b, a]; tmin = Math.max(tmin, a); tmax = Math.min(tmax, b); if (tmin > tmax) return null;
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
