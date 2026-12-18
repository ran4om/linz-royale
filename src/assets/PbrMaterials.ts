import * as THREE from 'three';

/**
 * Cached procedural PBR library for the "Linz at 16:40" daylight look.
 *
 * Every detail map is luminance-neutral (≈0.9 mean): the hue lives in `material.color`,
 * so a caller's colour is what you actually see in sunlight. Earlier versions multiplied the
 * colour by a dark texture, which crushed everything to near-black glossy blobs.
 */
export type PbrKind =
  | 'gunmetal' | 'polymer' | 'techwear' | 'carbon' | 'titanium' | 'optic' | 'stencil'
  | 'skin' | 'fabric' | 'denim' | 'nylon' | 'leather' | 'rubber' | 'hair' | 'screen' | 'paint' | 'concrete';

export interface PbrMaterialOptions {
  color?: THREE.ColorRepresentation;
  metalness?: number;
  roughness?: number;
  emissive?: THREE.ColorRepresentation;
  emissiveIntensity?: number;
  transparent?: boolean;
  opacity?: number;
  /** Optional overrides (additive, all default to the kind's tuned value). */
  envMapIntensity?: number;
  side?: THREE.Side;
}

/** Real-world daylight albedo swatches used by the character and prop builders. */
export const MATERIAL_SWATCHES = {
  jackets: ['#3e4a56', '#4b5643', '#7c6c56', '#353a40', '#2e3d4f'],
  skin: ['#d9a888', '#c68b67', '#e2baa0', '#8d5e42'],
  trousers: ['#3a414a', '#4c4840'],
  bootSole: '#26282b',
  bootUpper: '#5a5148',
  vest: '#2c3138',
  lanyard: '#ece6da',
  badge: '#f2a33a',
  gunmetal: '#4a525c',
  polymer: '#2d3238',
  glove: '#33373c',
  hair: ['#2b211b', '#4a3526', '#6b4b2e', '#1d1d1f', '#8a6a45'],
  lens: '#7fc4d6',
  deck: '#4fb7b0',
} as const;

interface KindSpec { floor?: number; color: string; metalness: number; roughness: number; env: number; sheen?: number; clearcoat?: number; normal: number; detail: number; roughVar: number; }
const KIND: Record<PbrKind, KindSpec> = {
  gunmetal: { floor: 0.055, color: MATERIAL_SWATCHES.gunmetal, metalness: 0.75, roughness: 0.38, env: 1.0, normal: 0.35, detail: 0.08, roughVar: 0.16 },
  titanium: { color: '#8b949b', metalness: 0.8, roughness: 0.35, env: 1.0, clearcoat: 0.2, normal: 0.3, detail: 0.07, roughVar: 0.14 },
  carbon: { floor: 0.03, color: '#30353b', metalness: 0.25, roughness: 0.45, env: 0.8, clearcoat: 0.35, normal: 0.5, detail: 0.14, roughVar: 0.08 },
  polymer: { floor: 0.026, color: MATERIAL_SWATCHES.polymer, metalness: 0.04, roughness: 0.68, env: 0.6, normal: 0.45, detail: 0.06, roughVar: 0.1 },
  stencil: { color: '#b9b4a6', metalness: 0.05, roughness: 0.7, env: 0.5, normal: 0.35, detail: 0.06, roughVar: 0.1 },
  techwear: { color: MATERIAL_SWATCHES.jackets[0], metalness: 0, roughness: 0.84, env: 0.75, sheen: 0.35, normal: 0.7, detail: 0.1, roughVar: 0.08 },
  nylon: { color: MATERIAL_SWATCHES.vest, metalness: 0, roughness: 0.8, env: 0.7, sheen: 0.25, normal: 0.8, detail: 0.1, roughVar: 0.08 },
  fabric: { color: '#d8d4cc', metalness: 0, roughness: 0.88, env: 0.4, sheen: 0.45, normal: 0.6, detail: 0.08, roughVar: 0.06 },
  denim: { color: MATERIAL_SWATCHES.trousers[0], metalness: 0, roughness: 0.9, env: 0.7, sheen: 0.3, normal: 0.9, detail: 0.16, roughVar: 0.06 },
  leather: { color: MATERIAL_SWATCHES.bootUpper, metalness: 0, roughness: 0.62, env: 0.55, clearcoat: 0.1, normal: 0.8, detail: 0.12, roughVar: 0.18 },
  rubber: { color: MATERIAL_SWATCHES.bootSole, metalness: 0, roughness: 0.9, env: 0.35, normal: 0.6, detail: 0.06, roughVar: 0.05 },
  skin: { color: MATERIAL_SWATCHES.skin[0], metalness: 0, roughness: 0.75, env: 0.55, sheen: 0.2, normal: 0.25, detail: 0.05, roughVar: 0.1 },
  hair: { color: MATERIAL_SWATCHES.hair[0], metalness: 0, roughness: 0.7, env: 0.45, sheen: 0.6, normal: 0.9, detail: 0.2, roughVar: 0.12 },
  paint: { color: '#9aa1a3', metalness: 0.15, roughness: 0.5, env: 0.7, clearcoat: 0.15, normal: 0.2, detail: 0.05, roughVar: 0.14 },
  concrete: { color: '#b8b2a8', metalness: 0, roughness: 0.92, env: 0.35, normal: 0.9, detail: 0.14, roughVar: 0.06 },
  optic: { color: MATERIAL_SWATCHES.lens, metalness: 0.1, roughness: 0.08, env: 1.2, clearcoat: 0.6, normal: 0, detail: 0, roughVar: 0 },
  screen: { color: '#0e1a1d', metalness: 0, roughness: 0.18, env: 0.9, clearcoat: 0.5, normal: 0, detail: 0.05, roughVar: 0.02 },
};
const EMISSIVE_KINDS = new Set<PbrKind>(['optic', 'screen']);

const materialCache = new Map<string, THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial>();
const textureCache = new Map<string, THREE.CanvasTexture | THREE.DataTexture>();
let environmentTexture: THREE.Texture | null | undefined;

// ───────────────────────────────────────────── deterministic noise helpers
function hash(x: number, y: number, seed: number) {
  let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function valueNoise(x: number, y: number, cell: number, seed: number, size: number) {
  const gx = x / cell, gy = y / cell, x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0;
  const wrap = Math.max(1, Math.round(size / cell));
  const s = (ix: number, iy: number) => hash(((ix % wrap) + wrap) % wrap, ((iy % wrap) + wrap) % wrap, seed);
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(s(x0, y0), s(x0 + 1, y0), ux), THREE.MathUtils.lerp(s(x0, y0 + 1), s(x0 + 1, y0 + 1), ux), uy);
}

/** Tileable height field (0..1) describing the micro-surface of each material kind. */
function heightField(kind: PbrKind, size: number): Float32Array {
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const n1 = valueNoise(x, y, 16, 3, size), n2 = valueNoise(x, y, 4, 7, size), grain = hash(x, y, 11);
      let v = 0.5;
      switch (kind) {
        case 'techwear': case 'nylon': { // ripstop: plain weave + reinforcement grid
          const weave = ((x + (y % 2)) % 2) * 0.5 + ((y + (x % 2)) % 2) * 0.5;
          const rip = x % 16 === 0 || y % 16 === 0 ? 0.35 : 0;
          v = 0.35 + weave * 0.25 + rip + n1 * 0.15 + grain * 0.08; break;
        }
        case 'fabric': v = 0.4 + (((x + y) % 4) < 2 ? 0.18 : 0) + n2 * 0.2 + grain * 0.1; break; // cotton twill
        case 'denim': v = 0.3 + (((x + y * 2) % 6) < 3 ? 0.35 : 0) + valueNoise(x, 0, 2, 5, size) * 0.2 + grain * 0.1; break;
        case 'leather': v = 0.4 + Math.abs(valueNoise(x, y, 6, 9, size) - 0.5) * 0.9 + n1 * 0.2; break;
        case 'rubber': case 'polymer': case 'stencil': v = 0.45 + n2 * 0.3 + grain * 0.25; break;
        case 'skin': v = 0.5 + n1 * 0.2 + (grain > 0.93 ? -0.25 : 0); break;
        case 'hair': v = 0.3 + valueNoise(x, y, 1.5, 13, size) * 0.2 + valueNoise(x * 0.15, y * 3, 1, 17, size) * 0.5; break;
        case 'gunmetal': case 'titanium': v = 0.5 + valueNoise(x * 0.06, y, 1, 21, size) * 0.35 + grain * 0.1; break; // brushed
        case 'carbon': { const tw = (Math.floor(x / 4) + Math.floor(y / 4)) % 2; v = 0.4 + tw * 0.3 + (tw ? (x % 4) : (y % 4)) * 0.05; break; }
        case 'paint': v = 0.5 + n2 * 0.12 + n1 * 0.08; break;
        case 'concrete': v = 0.45 + n1 * 0.25 + n2 * 0.2 + (grain > 0.97 ? -0.35 : 0) + grain * 0.1; break;
        default: v = 0.5;
      }
      h[y * size + x] = v;
    }
  }
  return h;
}

function makeTexture(kind: PbrKind, channel: 'color' | 'roughness' | 'normal'): THREE.CanvasTexture | THREE.DataTexture {
  const key = `${kind}:${channel}`;
  const cached = textureCache.get(key);
  if (cached) return cached;
  const size = kind === 'stencil' ? 256 : 128;
  if (typeof document === 'undefined') {
    const flat = channel === 'normal' ? [128, 128, 255, 255] : [235, 235, 235, 255];
    const texture = new THREE.DataTexture(new Uint8Array(flat), 1, 1, THREE.RGBAFormat);
    texture.colorSpace = channel === 'color' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.needsUpdate = true;
    textureCache.set(key, texture);
    return texture;
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D context unavailable');
  const spec = KIND[kind];
  const h = heightField(kind, size);
  const image = context.createImageData(size, size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 4, v = h[y * size + x];
      if (channel === 'normal') {
        const l = h[y * size + ((x + size - 1) % size)], r = h[y * size + ((x + 1) % size)];
        const u = h[((y + size - 1) % size) * size + x], d = h[((y + 1) % size) * size + x];
        const nx = (l - r) * spec.normal, ny = (u - d) * spec.normal, len = Math.hypot(nx, ny, 1);
        image.data[i] = 128 + (nx / len) * 127; image.data[i + 1] = 128 + (ny / len) * 127; image.data[i + 2] = 128 + (1 / len) * 127;
      } else if (channel === 'roughness') {
        // roughnessMap multiplies material.roughness — keep it near 1 so the tuned value holds.
        const g = THREE.MathUtils.clamp(0.93 + (v - 0.5) * spec.roughVar * 2, 0.6, 1) * 255;
        image.data[i] = image.data[i + 1] = image.data[i + 2] = g;
      } else {
        const g = THREE.MathUtils.clamp(0.9 + (v - 0.5) * spec.detail * 2, 0.55, 1) * 255;
        image.data[i] = image.data[i + 1] = image.data[i + 2] = g;
      }
      image.data[i + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  if (kind === 'stencil' && channel === 'color') {
    context.globalAlpha = 0.55;
    context.font = 'bold 22px "Barlow Condensed", "Arial Narrow", sans-serif';
    context.fillStyle = '#2a2d2a';
    context.fillText('JKU // OPS', 18, 70);
    context.fillText('CAMPUS 26', 18, 98);
    context.fillRect(18, 112, 120, 3);
    context.font = '12px monospace';
    context.fillText('LNZ-SCI-PARK  RACK 07', 18, 134);
  }
  if (kind === 'screen' && channel === 'color') {
    context.globalAlpha = 0.18;
    context.fillStyle = '#000';
    for (let y = 0; y < size; y += 3) context.fillRect(0, y, size, 1);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 4;
  texture.colorSpace = channel === 'color' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.needsUpdate = true;
  textureCache.set(key, texture);
  return texture;
}

/**
 * Low-res equirect sky/ground used as a reflection + ambient fill so metals and dark fabrics
 * read in daylight even when the scene has no `scene.environment` (PALETTE skyZenith → skyHorizon → ground).
 */
export function getDaylightEnvironment(): THREE.Texture | null {
  if (environmentTexture !== undefined) return environmentTexture;
  if (typeof document === 'undefined') return (environmentTexture = null);
  const w = 128, hgt = 64, canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = hgt;
  const ctx = canvas.getContext('2d');
  if (!ctx) return (environmentTexture = null);
  const sky = ctx.createLinearGradient(0, 0, 0, hgt);
  sky.addColorStop(0, '#5f85ad');
  sky.addColorStop(0.32, '#8fb0cc');
  sky.addColorStop(0.49, '#e8cba6');
  sky.addColorStop(0.52, '#a39a8b');
  sky.addColorStop(0.7, '#6a5f4e');
  sky.addColorStop(1, '#4a453d');
  ctx.fillStyle = sky; ctx.fillRect(0, 0, w, hgt);
  const glow = ctx.createRadialGradient(w * 0.2, hgt * 0.4, 0, w * 0.2, hgt * 0.4, 26);
  glow.addColorStop(0, 'rgba(255,226,180,0.85)'); glow.addColorStop(1, 'rgba(255,215,161,0)');
  ctx.fillStyle = glow; ctx.fillRect(0, 0, w, hgt);
  const texture = new THREE.CanvasTexture(canvas);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return (environmentTexture = texture);
}

/** Real materials never go below ~3% linear albedo; this keeps near-black inputs readable in sun. */
function daylightAlbedo(input: THREE.ColorRepresentation, floor = 0.032): THREE.Color {
  const c = new THREE.Color(input);
  const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  if (lum > 0 && lum < floor) c.multiplyScalar(floor / lum);
  else if (lum === 0) c.setScalar(floor);
  return c;
}

export function getPbrMaterial(kind: PbrKind, options: PbrMaterialOptions = {}): THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial {
  const key = `${kind}:${JSON.stringify(options)}`;
  const cached = materialCache.get(key);
  if (cached) return cached;
  const spec = KIND[kind] ?? KIND.polymer;
  const glowing = EMISSIVE_KINDS.has(kind);
  const isOptic = kind === 'optic';
  const color = glowing ? new THREE.Color(options.color ?? spec.color) : daylightAlbedo(options.color ?? spec.color, spec.floor);
  const material = new THREE.MeshPhysicalMaterial({
    color,
    map: makeTexture(kind, 'color'),
    roughnessMap: spec.roughVar > 0 ? makeTexture(kind, 'roughness') : null,
    normalMap: spec.normal > 0 ? makeTexture(kind, 'normal') : null,
    metalness: options.metalness ?? spec.metalness,
    roughness: options.roughness ?? spec.roughness,
    emissive: options.emissive ?? 0x000000,
    emissiveIntensity: options.emissiveIntensity ?? 0,
    transparent: options.transparent ?? isOptic,
    opacity: options.opacity ?? (isOptic ? 0.62 : 1),
    envMap: getDaylightEnvironment(),
    envMapIntensity: options.envMapIntensity ?? spec.env,
    clearcoat: spec.clearcoat ?? 0,
    clearcoatRoughness: 0.25,
    sheen: spec.sheen ?? 0,
    sheenRoughness: 0.8,
    sheenColor: spec.sheen ? new THREE.Color(color).lerp(new THREE.Color(0xffffff), 0.45) : new THREE.Color(0x000000),
    side: options.side ?? THREE.FrontSide,
  });
  if (material.normalMap) material.normalScale.set(0.6, 0.6);
  if (isOptic) material.depthWrite = false;
  materialCache.set(key, material);
  return material;
}

/** Emissive helper for LEDs, lenses and screens. */
export function getGlowMaterial(color: THREE.ColorRepresentation, intensity = 1, kind: 'optic' | 'screen' = 'screen') {
  return getPbrMaterial(kind, { color, emissive: color, emissiveIntensity: intensity, transparent: false, opacity: 1 });
}

export function createTacticalMaterials() {
  return {
    gunmetal: getPbrMaterial('gunmetal'),
    polymer: getPbrMaterial('polymer'),
    techwear: getPbrMaterial('techwear'),
    carbon: getPbrMaterial('carbon'),
    titanium: getPbrMaterial('titanium'),
    optic: getPbrMaterial('optic', { color: 0x78a9c5, emissive: 0x18394a, emissiveIntensity: 0.4 }),
    stencil: getPbrMaterial('stencil'),
    skin: getPbrMaterial('skin'),
    fabric: getPbrMaterial('fabric'),
    denim: getPbrMaterial('denim'),
    nylon: getPbrMaterial('nylon'),
    leather: getPbrMaterial('leather'),
    rubber: getPbrMaterial('rubber'),
    hair: getPbrMaterial('hair'),
    paint: getPbrMaterial('paint'),
    concrete: getPbrMaterial('concrete'),
    screen: getGlowMaterial(MATERIAL_SWATCHES.deck, 1.2),
  };
}

export function clearPbrMaterialCaches() {
  materialCache.forEach((material) => material.dispose());
  textureCache.forEach((texture) => texture.dispose());
  materialCache.clear();
  textureCache.clear();
  environmentTexture?.dispose();
  environmentTexture = undefined;
}
