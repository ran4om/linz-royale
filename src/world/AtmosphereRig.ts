import * as THREE from 'three';
import { LIGHTING, PALETTE } from '../shared/constants';
import type { NavData, NavWaterZone, Vec2 } from '../shared/types';

/**
 * AtmosphereRig — sky, sun, fog, distant Mühlviertel horizon and JKU Teich water.
 *
 * Pure three.js (no baked assets). One call builds everything into a single group:
 *   const atmosphere = buildAtmosphereRig(scene, renderer, nav);
 *   // per frame
 *   atmosphere.update(dt, elapsed, camera.position);
 *
 * World convention (see shared/types.ts): +X east, +Y up, +Z south, 1 unit = 1 m.
 * Sun azimuth is a compass bearing (0 = north, clockwise), so north = -Z.
 */

export interface AtmosphereHandle {
  group: THREE.Group;
  sunLight: THREE.DirectionalLight;
  update(dt: number, elapsed: number, cameraPos?: THREE.Vector3): void;
  setWeather?(condition: string): void;
  dispose(): void;
}

// ───────────────────────────────────────────────────────────── tuning

const SKY_RADIUS = 1600;
const SKIRT_OUTER = 1550;
/** How far the skirt tucks under the campus ground edge (ground is y=0 over nav.bounds). */
const SKIRT_TUCK = 12;
const SHADOW_HALF_EXTENT = 150;
const SHADOW_MAP_SIZE = 2048;
const SUN_DISTANCE = 520;

interface WeatherPreset {
  zenith: string;
  mid: string;
  horizon: string;
  fog: string;
  fogDensity: number;
  sunColor: string;
  sunIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  rimIntensity: number;
  cloudCover: number;
  /** Cloud drift speed multiplier, also drives water ripple strength. */
  wind: number;
  /** Solar disc brightness (HDR). */
  sunDisc: number;
}

const WEATHER: Record<string, WeatherPreset> = {
  sunny_linz: {
    zenith: '#2E5E99', mid: '#75A4CF', horizon: '#EAD4B7', fog: '#C4D3E0', fogDensity: 0.00095,
    sunColor: '#FFE7C2', sunIntensity: 2.9, hemiSky: '#8FBBE6', hemiGround: '#6D6252', hemiIntensity: 0.95,
    rimIntensity: 0.45, cloudCover: 0.36, wind: 1, sunDisc: 26,
  },
  afternoon_wind: {
    zenith: '#2B5C9A', mid: '#6E9FCD', horizon: '#E4D3BC', fog: '#C0D0DE', fogDensity: 0.0008,
    sunColor: '#FFE4BA', sunIntensity: 2.75, hemiSky: '#8CB8E4', hemiGround: '#6A6050', hemiIntensity: 0.98,
    rimIntensity: 0.48, cloudCover: 0.5, wind: 2.8, sunDisc: 24,
  },
  danube_fog: {
    zenith: '#6A8197', mid: '#9EB0BF', horizon: '#D6D5CF', fog: '#C9CFD3', fogDensity: 0.0026,
    sunColor: '#F4E6D0', sunIntensity: 1.75, hemiSky: '#A7BACB', hemiGround: '#6E675C', hemiIntensity: 1.15,
    rimIntensity: 0.55, cloudCover: 0.72, wind: 0.45, sunDisc: 7,
  },
  syntax_storm_amber: {
    zenith: '#34374A', mid: '#86694D', horizon: '#E3A35C', fog: '#B99470', fogDensity: 0.0017,
    sunColor: '#FFB46E', sunIntensity: 2.15, hemiSky: '#9A8C80', hemiGround: '#5E4E3C', hemiIntensity: 1.0,
    rimIntensity: 0.5, cloudCover: 0.8, wind: 4.2, sunDisc: 14,
  },
};

// ───────────────────────────────────────────────────────────── shared GLSL

const NOISE_GLSL = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    v += a * vnoise(p);
    p = rot * p * 2.03 + vec2(17.1, 9.2);
    a *= 0.5;
  }
  return v;
}
`;

/** Clear-sky radiance for a view direction. Shared by the dome, the PMREM bake and water reflections. */
const SKY_GRADIENT_GLSL = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uZenith;
uniform vec3 uMid;
uniform vec3 uHorizon;
uniform vec3 uFogTint;
uniform vec3 uSunColor;

vec3 skyGradient(vec3 d) {
  float y = d.y;
  float hy = max(y, 0.0);
  float cosTheta = dot(d, uSunDir);

  // Rayleigh-style body: warm horizon band -> azure -> deep alpine zenith.
  vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.28, pow(hy, 0.75)));
  col = mix(col, uZenith, smoothstep(0.22, 0.95, hy));
  float rayleigh = 0.75 * (1.0 + cosTheta * cosTheta);
  col *= mix(1.0, rayleigh, 0.22);

  // Mie forward-scatter halo around the sun (Henyey-Greenstein, g = 0.78), strongest low in the sky.
  float g = 0.78;
  float mie = (1.0 - g * g) / (12.566 * pow(max(1.0 + g * g - 2.0 * g * cosTheta, 1e-4), 1.5));
  float lowSky = 1.0 - 0.65 * smoothstep(0.0, 0.6, hy);
  col += uSunColor * mie * 0.55 * lowSky;
  // Broad warm glow along the horizon on the sun side.
  float sunSide = pow(max(dot(normalize(vec3(d.x, 0.0, d.z) + 1e-5), normalize(vec3(uSunDir.x, 0.0, uSunDir.z))), 0.0), 3.0);
  col += uSunColor * 0.12 * sunSide * (1.0 - smoothstep(0.0, 0.25, hy));

  // Distance haze: the last few degrees above the horizon melt into the fog colour,
  // so fogged hills and the dome meet without a seam.
  col = mix(col, uFogTint, 0.75 * (1.0 - smoothstep(0.0, 0.09, y)));
  // Below the horizon: hazy valley floor.
  col = mix(col, uFogTint * 0.86, smoothstep(0.0, -0.2, y));
  return col;
}
`;

const SKY_VERTEX = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  // Pin to the far plane: never clipped by camera.far, always behind everything.
  gl_Position = clip.xyww;
}
`;

const SKY_FRAGMENT = /* glsl */ `
${NOISE_GLSL}
${SKY_GRADIENT_GLSL}
uniform vec2 uCloudOffset;
uniform float uCloudCover;
uniform float uSunDisc;
uniform float uCloudStrength;
varying vec3 vDir;

void main() {
  vec3 d = normalize(vDir);
  vec3 col = skyGradient(d);
  float cosTheta = dot(d, uSunDir);

  // High-altitude cirrus / alto-cumulus wisps projected onto a cloud plane.
  float cloud = 0.0;
  if (d.y > 0.0 && uCloudStrength > 0.0) {
    vec2 uv = d.xz / (d.y + 0.12) * 1.15;
    vec2 p = vec2(uv.x * 0.55, uv.y * 1.1) + uCloudOffset;
    float n = fbm(p + 0.35 * vec2(fbm(p * 0.7 + 3.1), fbm(p * 0.7 - 7.4)));
    float threshold = mix(0.78, 0.38, uCloudCover);
    cloud = smoothstep(threshold, threshold + 0.32, n);
    cloud *= smoothstep(0.015, 0.16, d.y);
    // Self-shadow: sample toward the sun; the denser it is there, the darker the underside here.
    float nSun = fbm(p + uSunDir.xz * 0.09 + 0.35 * vec2(fbm(p * 0.7 + 3.1), fbm(p * 0.7 - 7.4)));
    float lit = clamp(0.62 + (n - nSun) * 3.2, 0.0, 1.0);
    vec3 shadowCol = mix(uMid * 0.72, uFogTint * 0.8, 0.45);
    vec3 litCol = mix(vec3(1.0, 0.97, 0.93), uSunColor * 1.12, 0.35);
    vec3 cloudCol = mix(shadowCol, litCol, lit);
    // Golden undersides and silver lining toward the low sun.
    cloudCol += uSunColor * vec3(1.0, 0.78, 0.5) * pow(max(cosTheta, 0.0), 6.0) * 0.9 * (1.0 - lit * 0.4);
    cloudCol = mix(cloudCol, uFogTint, 0.55 * (1.0 - smoothstep(0.04, 0.3, d.y)));
    col = mix(col, cloudCol, cloud * 0.85 * uCloudStrength);
  }

  // Solar disc with a soft limb.
  float disc = smoothstep(0.99990, 0.99996, cosTheta);
  float corona = pow(max(cosTheta, 0.0), 1800.0) * 0.18;
  col += uSunColor * (disc + corona) * uSunDisc * (1.0 - cloud * 0.85);

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const WATER_VERTEX = /* glsl */ `
attribute float aShore;
varying vec3 vWorld;
varying float vShore;
#include <fog_pars_vertex>
void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vWorld = worldPos.xyz;
  vShore = aShore;
  vec4 mvPosition = viewMatrix * worldPos;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const WATER_FRAGMENT = /* glsl */ `
${NOISE_GLSL}
${SKY_GRADIENT_GLSL}
uniform float uTime;
uniform float uWind;
uniform float uSunIntensity;
uniform vec3 uDeep;
uniform vec3 uShallow;
uniform vec3 uBank;
varying vec3 vWorld;
varying float vShore;
#include <fog_pars_fragment>

vec2 waveGrad(vec2 p, vec2 dir, float freq, float speed, float amp) {
  float ph = dot(dir, p) * freq + uTime * speed;
  return dir * (amp * freq * cos(ph));
}

void main() {
  vec2 p = vWorld.xz;
  float w = 0.55 + 0.45 * uWind;
  float viewDist = length(cameraPosition - vWorld);
  // Fade fine ripples with distance so they never alias into sparkle noise.
  float detail = 1.0 - smoothstep(12.0, 70.0, viewDist);

  // Multi-directional wind ripples (analytic sine gradients) + fine noise chop.
  vec2 grad = vec2(0.0);
  grad += waveGrad(p, normalize(vec2(0.82, 0.57)), 0.62, 1.35, 0.020 * w);
  grad += waveGrad(p, normalize(vec2(-0.34, 0.94)), 0.95, 1.9, 0.014 * w);
  grad += waveGrad(p, normalize(vec2(0.97, -0.24)), 1.7, 2.6, 0.007 * w * (0.4 + 0.6 * detail));
  grad += waveGrad(p, normalize(vec2(-0.71, -0.70)), 2.9, 3.4, 0.004 * w * detail);
  vec2 q = p * 1.6 + vec2(uTime * 0.35, uTime * 0.22) * w;
  float e = 0.08;
  float n0 = fbm(q);
  grad += vec2(fbm(q + vec2(e, 0.0)) - n0, fbm(q + vec2(0.0, e)) - n0) / e * 0.022 * w * detail;
  vec3 V = normalize(cameraPosition - vWorld);
  // Grazing views see a calmer, mirror-like surface.
  grad *= mix(0.35, 1.0, smoothstep(0.02, 0.25, V.y));
  vec3 N = normalize(vec3(-grad.x, 1.0, -grad.y));

  float NdV = max(dot(N, V), 0.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);

  vec3 R = reflect(-V, N);
  R.y = abs(R.y);
  R = normalize(R);
  vec3 reflection = skyGradient(R);
  // No screen-space reflections: the low band of the reflection would be banks, trees and
  // buildings, not bright open sky. Darken it toward a shaded shoreline tone.
  vec3 surround = mix(uBank * 1.6, uFogTint * 0.45, 0.35);
  reflection = mix(surround, reflection, smoothstep(0.03, 0.22, R.y));

  // Body colour: emerald-slate depths, lighter toward the banks.
  float depth = smoothstep(0.0, 6.0, vShore);
  vec3 body = mix(uShallow, uDeep, depth);
  body *= 0.55 + 0.45 * max(dot(vec3(0.0, 1.0, 0.0), uSunDir), 0.0) + 0.25;

  vec3 col = mix(body, reflection, clamp(fresnel, 0.0, 0.82));

  // Shimmering sun glints.
  vec3 H = normalize(uSunDir + V);
  float spec = pow(max(dot(N, H), 0.0), 900.0) * 9.0 + pow(max(dot(R, uSunDir), 0.0), 120.0) * 0.6;
  float sparkle = smoothstep(0.62, 0.9, vnoise(p * 7.0 + uTime * 1.7)) * detail;
  col += uSunColor * uSunIntensity * 0.35 * spec * (0.6 + 0.8 * sparkle);

  // Shoreline: wet darkening band, then a thin broken foam line at the edge.
  float bank = 1.0 - smoothstep(0.0, 2.2, vShore);
  col = mix(col, uBank, bank * 0.45);
  float foamNoise = vnoise(p * 2.4 + vec2(uTime * 0.6, -uTime * 0.4));
  float foam = (1.0 - smoothstep(0.0, 0.7, vShore)) * smoothstep(0.35, 0.75, foamNoise);
  col = mix(col, vec3(0.86, 0.88, 0.84), foam * 0.35);

  float alpha = mix(0.62, 0.95, smoothstep(0.0, 1.8, vShore));
  alpha = max(alpha, min(fresnel, 0.95));
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

// ───────────────────────────────────────────────────────────── CPU noise (horizon generation)

function hash2(x: number, z: number, seed = 0): number {
  const s = Math.sin(x * 127.1 + z * 311.7 + seed * 74.7) * 43758.5453123;
  return s - Math.floor(s);
}

function valueNoise(x: number, z: number, seed = 0): number {
  const ix = Math.floor(x); const iz = Math.floor(z);
  const fx = x - ix; const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx); const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed); const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed); const d = hash2(ix + 1, iz + 1, seed);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm2(x: number, z: number, octaves = 5, seed = 0): number {
  let v = 0; let amp = 0.5; let px = x; let pz = z;
  for (let i = 0; i < octaves; i++) {
    v += amp * valueNoise(px, pz, seed + i * 13);
    const nx = 0.8 * px - 0.6 * pz; const nz = 0.6 * px + 0.8 * pz;
    px = nx * 2.03 + 17.1; pz = nz * 2.03 + 9.2;
    amp *= 0.5;
  }
  return v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function sunDirection(): THREE.Vector3 {
  const el = THREE.MathUtils.degToRad(LIGHTING.sunElevation);
  const az = THREE.MathUtils.degToRad(LIGHTING.sunAzimuth);
  // Compass bearing -> world: north = -Z, east = +X.
  return new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
}

// ───────────────────────────────────────────────────────────── builders

interface Bounds { cx: number; cz: number; hx: number; hz: number }

function campusBounds(nav: NavData): Bounds {
  const b = nav.bounds ?? { minX: -420, maxX: 420, minZ: -340, maxZ: 340 };
  return { cx: (b.minX + b.maxX) / 2, cz: (b.minZ + b.maxZ) / 2, hx: (b.maxX - b.minX) / 2, hz: (b.maxZ - b.minZ) / 2 };
}

/** Distance from the campus centre to the bounds rectangle edge along angle θ. */
function rectRadius(b: Bounds, theta: number): number {
  const c = Math.abs(Math.cos(theta)); const s = Math.abs(Math.sin(theta));
  return Math.min(c > 1e-6 ? b.hx / c : Infinity, s > 1e-6 ? b.hz / s : Infinity);
}

/** Danube centre line (z as a function of x), well south of campus. */
function danubeZ(x: number): number {
  return 1080 + 110 * Math.sin(x * 0.0016 + 0.7) + 40 * Math.sin(x * 0.0041);
}

interface HorizonSample { height: number; forest: number; urban: number; river: number }

/** Shared terrain function for the skirt mesh and the instanced forest/rooftops. */
function sampleHorizon(b: Bounds, x: number, z: number): HorizonSample {
  const dx = x - b.cx; const dz = z - b.cz;
  const r = Math.hypot(dx, dz);
  const theta = Math.atan2(dz, dx);
  const rIn = rectRadius(b, theta);
  const edge = smoothstep(rIn + 15, rIn + 170, r);
  const far = smoothstep(rIn, SKIRT_OUTER, r);

  // Mühlviertel uplands rise to the north/east (+X, -Z); Danube valley stays low to the south/west.
  const dirX = dx / (r || 1); const dirZ = dz / (r || 1);
  const ne = dirX * 0.7071 - dirZ * 0.7071;
  const upland = THREE.MathUtils.lerp(0.1, 1.0, smoothstep(-0.55, 0.75, ne));

  const rolling = fbm2(x * 0.0021, z * 0.0021, 5, 3);
  const ridges = 1 - Math.abs(fbm2(x * 0.0011 + 40, z * 0.0011 - 12, 4, 7) * 2 - 1);
  let height = edge * upland * ((25 + 175 * far) * (0.35 + rolling) + 55 * ridges * far);
  // Gentle valley undulation so the south/west is not a dead-flat plate.
  height += edge * (1 - upland) * 10 * rolling;
  // Far rim always lifts a little so the horizon line is a land silhouette, never a cut edge.
  height += 32 * smoothstep(0.75, 1.0, far) * (0.6 + rolling);

  // Danube: flatten into a broad valley floor and a water ribbon.
  const riverDist = Math.abs(z - danubeZ(x));
  const riverMask = z > b.cz + b.hz + 200 ? 1 - smoothstep(55, 220, riverDist) : 0;
  height = THREE.MathUtils.lerp(height, -1.5, riverMask);
  const river = z > b.cz + b.hz + 200 ? 1 - smoothstep(38, 58, riverDist) : 0;

  const forestNoise = fbm2(x * 0.006 + 11, z * 0.006 - 4, 4, 11);
  const forest = edge * smoothstep(0.42, 0.62, forestNoise + upland * 0.18 + far * 0.08) * (1 - riverMask);

  // Linz urban fabric: south-west sector, between campus and the river.
  const sw = -ne;
  const urbanNoise = fbm2(x * 0.004 - 8, z * 0.004 + 21, 3, 17);
  const urban = smoothstep(0.25, 0.7, sw) * smoothstep(rIn + 90, rIn + 220, r) * (1 - smoothstep(950, 1250, r))
    * smoothstep(0.38, 0.55, urbanNoise) * (1 - riverMask);

  return { height, forest, urban, river };
}

function buildHorizonSkirt(b: Bounds): { mesh: THREE.Mesh; forest: THREE.InstancedMesh; city: THREE.InstancedMesh } {
  const angular = 384;
  const radial = 96;
  const positions = new Float32Array((angular + 1) * (radial + 1) * 3);
  const colors = new Float32Array((angular + 1) * (radial + 1) * 3);
  const indices: number[] = [];

  const meadow = new THREE.Color(PALETTE.lawn);
  const meadowDry = new THREE.Color(PALETTE.lawnDry);
  const fieldsA = new THREE.Color('#A7894F');
  const fieldsB = new THREE.Color('#7F8C4C');
  const fieldsC = new THREE.Color('#B9A06A');
  const woods = new THREE.Color('#2E4A2C');
  const woodsAutumn = new THREE.Color('#7B5D2F');
  const urban = new THREE.Color('#8E837A');
  const urbanRoof = new THREE.Color('#9B5C46');
  const riverCol = new THREE.Color('#5C7682');
  const tmp = new THREE.Color();

  let vi = 0;
  for (let i = 0; i <= angular; i++) {
    const theta = (i / angular) * Math.PI * 2;
    const rIn = rectRadius(b, theta) - SKIRT_TUCK;
    const cos = Math.cos(theta); const sin = Math.sin(theta);
    for (let j = 0; j <= radial; j++) {
      const s = j / radial;
      const r = rIn + (SKIRT_OUTER - rIn) * Math.pow(s, 1.55);
      const x = b.cx + cos * r; const z = b.cz + sin * r;
      const h = sampleHorizon(b, x, z);
      // Inner rows sit just under the campus ground (y = 0) so the seam is hidden.
      // Rows still inside the campus rectangle tuck under the ground (y = 0) so they can never z-fight it.
      const y = r < rIn + SKIRT_TUCK + 1 ? -0.12 : h.height;
      positions[vi * 3] = x; positions[vi * 3 + 1] = y; positions[vi * 3 + 2] = z;

      // Agricultural quilt: hash per ~90 m cell, rotated a little so it does not read as a grid.
      const fx = (x * 0.94 + z * 0.34) / 90; const fz = (z * 0.94 - x * 0.34) / 70;
      const patch = hash2(Math.floor(fx), Math.floor(fz), 5);
      if (patch < 0.33) tmp.copy(fieldsA); else if (patch < 0.62) tmp.copy(fieldsB); else if (patch < 0.8) tmp.copy(fieldsC); else tmp.copy(meadowDry);
      // Near campus: continue the lawn so the edge of the playable ground is invisible.
      tmp.lerp(meadow, 1 - smoothstep(rIn + 20, rIn + 160, r));
      const autumn = smoothstep(0.55, 0.75, fbm2(x * 0.01, z * 0.01, 3, 29));
      const forestCol = woods.clone().lerp(woodsAutumn, autumn * 0.3);
      tmp.lerp(forestCol, h.forest * 0.92);
      if (h.urban > 0) tmp.lerp(hash2(Math.floor(x / 26), Math.floor(z / 26), 9) > 0.55 ? urbanRoof : urban, h.urban * 0.9);
      tmp.lerp(riverCol, h.river);
      // Valley AO: lower ground is slightly darker, crests catch light.
      const shade = 0.88 + 0.12 * smoothstep(0, 120, h.height);
      colors[vi * 3] = tmp.r * shade; colors[vi * 3 + 1] = tmp.g * shade; colors[vi * 3 + 2] = tmp.b * shade;
      vi++;
    }
  }
  for (let i = 0; i < angular; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * (radial + 1) + j; const c = (i + 1) * (radial + 1) + j;
      indices.push(a, a + 1, c, c, a + 1, c + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  // Winding: make sure faces point up.
  const nrm = geometry.getAttribute('normal');
  if (nrm.getY(radial + 2) < 0) {
    const idx = geometry.getIndex()!;
    for (let k = 0; k < idx.count; k += 3) { const t = idx.getX(k + 1); idx.setX(k + 1, idx.getX(k + 2)); idx.setX(k + 2, t); }
    geometry.computeVertexNormals();
  }
  geometry.computeBoundingSphere();

  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0, envMapIntensity: 0.35 });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'atmosphere-horizon-skirt';
  mesh.receiveShadow = true;
  mesh.castShadow = false;

  // Canopy clumps on the wooded hills: silhouettes break up the skyline.
  const rng = mulberry32(0x4a4b55);
  const canopyGeo = new THREE.IcosahedronGeometry(1, 1);
  const canopyMat = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, envMapIntensity: 0.2 });
  const forestMax = 7000;
  const forest = new THREE.InstancedMesh(canopyGeo, canopyMat, forestMax);
  forest.name = 'atmosphere-horizon-forest';
  const m = new THREE.Matrix4(); const q = new THREE.Quaternion(); const pos = new THREE.Vector3(); const scl = new THREE.Vector3();
  // Mostly deep mixed-woodland greens, a sprinkle of muted late-season olive and rust.
  const green = ['#253F22', '#2C4A28', '#33522D', '#203820', '#3B5831', '#2A4426', '#4E5A2C', '#5E4A2A'].map((c) => new THREE.Color(c));
  let placed = 0;
  for (let attempt = 0; attempt < forestMax * 8 && placed < forestMax; attempt++) {
    const theta = rng() * Math.PI * 2;
    const rIn = rectRadius(b, theta);
    const r = rIn + 120 + (SKIRT_OUTER - 40 - rIn - 120) * Math.pow(rng(), 0.8);
    const x = b.cx + Math.cos(theta) * r; const z = b.cz + Math.sin(theta) * r;
    const h = sampleHorizon(b, x, z);
    if (rng() > h.forest * 0.95) continue;
    const size = 3.2 + rng() * 2.8 + r * 0.0028;
    const tall = 1.05 + rng() * 0.5;
    pos.set(x, h.height + size * tall * 0.55, z);
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rng() * Math.PI);
    scl.set(size * (0.85 + rng() * 0.3), size * tall, size * (0.85 + rng() * 0.3));
    forest.setMatrixAt(placed, m.compose(pos, q, scl));
    const pick = rng() < 0.84 ? Math.floor(rng() * 6) : 6 + Math.floor(rng() * 2);
    forest.setColorAt(placed, green[pick]);
    placed++;
  }
  forest.count = placed;
  forest.instanceMatrix.needsUpdate = true;
  if (forest.instanceColor) forest.instanceColor.needsUpdate = true;
  forest.frustumCulled = false;

  // Distant Linz rooftops: low blocks with a few taller slabs.
  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  boxGeo.translate(0, 0.5, 0);
  const cityMat = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0.02, envMapIntensity: 0.35 });
  const cityMax = 520;
  const city = new THREE.InstancedMesh(boxGeo, cityMat, cityMax);
  city.name = 'atmosphere-horizon-city';
  const walls = ['#A39B90', '#948C82', '#ADA497', '#7C4E40', '#8B8782', '#6F6C68'].map((c) => new THREE.Color(c));
  let built = 0;
  for (let attempt = 0; attempt < cityMax * 10 && built < cityMax; attempt++) {
    const theta = rng() * Math.PI * 2;
    const rIn = rectRadius(b, theta);
    const r = rIn + 110 + rng() * (1150 - rIn - 110);
    const x = b.cx + Math.cos(theta) * r; const z = b.cz + Math.sin(theta) * r;
    const h = sampleHorizon(b, x, z);
    if (h.urban < 0.35 || rng() > h.urban) continue;
    const tall = rng() < 0.08;
    const w = 14 + rng() * 22; const d = 12 + rng() * 18;
    const ht = tall ? 26 + rng() * 26 : 8 + rng() * 11;
    pos.set(x, h.height - 0.5, z);
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.round(rng() * 3) * 0.5 + (rng() - 0.5) * 0.2);
    scl.set(w, ht, d);
    city.setMatrixAt(built, m.compose(pos, q, scl));
    city.setColorAt(built, walls[Math.floor(rng() * walls.length)]);
    built++;
  }
  city.count = built;
  city.instanceMatrix.needsUpdate = true;
  if (city.instanceColor) city.instanceColor.needsUpdate = true;
  city.frustumCulled = false;

  return { mesh, forest, city };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Triangulates a water polygon and subdivides it so the shoreline distance can be interpolated per vertex. */
function buildWaterGeometry(zone: NavWaterZone): THREE.BufferGeometry | null {
  // Chaikin-rounded so OSM/nav corners read as natural banks; cuts stay inside the nav polygon.
  const poly = chaikin(cleanPolygon(zone.polygon), 2);
  if (poly.length < 3) return null;
  const contour = poly.map(([x, z]) => new THREE.Vector2(x, z));
  if (THREE.ShapeUtils.isClockWise(contour)) contour.reverse();
  const tris = THREE.ShapeUtils.triangulateShape(contour, []);
  const out: number[] = [];
  const maxEdge = 3.5;

  const push = (a: THREE.Vector2, b: THREE.Vector2, c: THREE.Vector2, depth: number): void => {
    const lab = a.distanceTo(b); const lbc = b.distanceTo(c); const lca = c.distanceTo(a);
    if (depth >= 7 || Math.max(lab, lbc, lca) <= maxEdge) { out.push(a.x, a.y, b.x, b.y, c.x, c.y); return; }
    const ab = a.clone().add(b).multiplyScalar(0.5);
    const bc = b.clone().add(c).multiplyScalar(0.5);
    const ca = c.clone().add(a).multiplyScalar(0.5);
    push(a, ab, ca, depth + 1); push(ab, b, bc, depth + 1); push(ca, bc, c, depth + 1); push(ab, bc, ca, depth + 1);
  };
  for (const [i, j, k] of tris) push(contour[i], contour[j], contour[k], 0);

  const count = out.length / 2;
  const positions = new Float32Array(count * 3);
  const shore = new Float32Array(count);
  const normals = new Float32Array(count * 3);
  for (let v = 0; v < count; v++) {
    const x = out[v * 2]; const z = out[v * 2 + 1];
    positions[v * 3] = x; positions[v * 3 + 1] = 0; positions[v * 3 + 2] = z;
    normals[v * 3 + 1] = 1;
    shore[v] = distanceToPolygon(x, z, poly);
  }
  // Make every triangle face up (+Y) after mapping (x, y) -> (x, z).
  for (let t = 0; t < count; t += 3) {
    const ax = positions[t * 3]; const az = positions[t * 3 + 2];
    const bx = positions[t * 3 + 3]; const bz = positions[t * 3 + 5];
    const cx = positions[t * 3 + 6]; const cz = positions[t * 3 + 8];
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    if (ny < 0) {
      for (let k = 0; k < 3; k++) { const tmp = positions[(t + 1) * 3 + k]; positions[(t + 1) * 3 + k] = positions[(t + 2) * 3 + k]; positions[(t + 2) * 3 + k] = tmp; }
      const s = shore[t + 1]; shore[t + 1] = shore[t + 2]; shore[t + 2] = s;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('aShore', new THREE.BufferAttribute(shore, 1));
  geometry.computeBoundingSphere();
  return geometry;
}

function chaikin(poly: Vec2[], iterations: number): Vec2[] {
  let pts = poly;
  for (let it = 0; it < iterations && pts.length >= 3; it++) {
    const next: Vec2[] = [];
    for (let i = 0; i < pts.length; i++) {
      const [ax, az] = pts[i]; const [bx, bz] = pts[(i + 1) % pts.length];
      const len = Math.hypot(bx - ax, bz - az);
      // Cut at most ~6 m into each corner so long straight banks stay straight.
      const t = len > 0 ? Math.min(0.25, 6 / len) : 0.25;
      next.push([ax + (bx - ax) * t, az + (bz - az) * t], [ax + (bx - ax) * (1 - t), az + (bz - az) * (1 - t)]);
    }
    pts = next;
  }
  return pts;
}

function cleanPolygon(polygon: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of polygon ?? []) {
    if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const last = out[out.length - 1];
    if (last && Math.hypot(last[0] - p[0], last[1] - p[1]) < 0.05) continue;
    out.push([p[0], p[1]]);
  }
  if (out.length > 2 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < 0.05) out.pop();
  return out;
}

function distanceToPolygon(x: number, z: number, poly: Vec2[]): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, az] = poly[j]; const [bx, bz] = poly[i];
    const ex = bx - ax; const ez = bz - az;
    const len2 = ex * ex + ez * ez || 1e-9;
    const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / len2));
    const d = Math.hypot(x - (ax + ex * t), z - (az + ez * t));
    if (d < best) best = d;
  }
  return best;
}

// ───────────────────────────────────────────────────────────── main entry

export function buildAtmosphereRig(scene: THREE.Scene, renderer: THREE.WebGLRenderer | null, nav: NavData): AtmosphereHandle {
  const group = new THREE.Group();
  group.name = 'atmosphere-rig';
  const sunDir = sunDirection();
  const bounds = campusBounds(nav);

  const initial = WEATHER.sunny_linz;
  // Live (blended) state and the target we ease toward.
  const live = {
    zenith: new THREE.Color(initial.zenith), mid: new THREE.Color(initial.mid), horizon: new THREE.Color(initial.horizon),
    fog: new THREE.Color(initial.fog), fogDensity: initial.fogDensity, sunColor: new THREE.Color(initial.sunColor),
    sunIntensity: initial.sunIntensity, hemiSky: new THREE.Color(initial.hemiSky), hemiGround: new THREE.Color(initial.hemiGround),
    hemiIntensity: initial.hemiIntensity, rimIntensity: initial.rimIntensity, cloudCover: initial.cloudCover,
    wind: initial.wind, sunDisc: initial.sunDisc,
  };
  let target: WeatherPreset = initial;
  let weatherBlend = 1;

  // ── shared sky uniforms (dome, PMREM bake and water all read the same objects)
  const skyUniforms = {
    uSunDir: { value: sunDir.clone() },
    uZenith: { value: live.zenith },
    uMid: { value: live.mid },
    uHorizon: { value: live.horizon },
    uFogTint: { value: live.fog },
    uSunColor: { value: live.sunColor },
  };

  // ── 1. sky dome
  const cloudOffset = new THREE.Vector2(0, 0);
  const domeUniforms = {
    ...skyUniforms,
    uCloudOffset: { value: cloudOffset },
    uCloudCover: { value: live.cloudCover },
    uSunDisc: { value: live.sunDisc },
    uCloudStrength: { value: 1 },
  };
  const domeMaterial = new THREE.ShaderMaterial({
    name: 'AtmosphereSkyDome',
    uniforms: domeUniforms,
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_FRAGMENT,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  const dome = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 64, 32), domeMaterial);
  dome.name = 'atmosphere-sky-dome';
  dome.frustumCulled = false;
  dome.renderOrder = -1000;
  group.add(dome);

  // ── 2. horizon skirt
  const horizon = buildHorizonSkirt(bounds);
  group.add(horizon.mesh, horizon.forest, horizon.city);

  // ── 3. water
  const waterUniforms = THREE.UniformsUtils.merge([THREE.UniformsLib.fog]) as Record<string, THREE.IUniform>;
  Object.assign(waterUniforms, skyUniforms, {
    uTime: { value: 0 },
    uWind: { value: live.wind },
    uSunIntensity: { value: live.sunIntensity },
    uDeep: { value: new THREE.Color('#233E42') },
    uShallow: { value: new THREE.Color('#3F6660') },
    uBank: { value: new THREE.Color('#1B2A26') },
  });
  const waterMaterial = new THREE.ShaderMaterial({
    name: 'AtmosphereTeichWater',
    uniforms: waterUniforms,
    vertexShader: WATER_VERTEX,
    fragmentShader: WATER_FRAGMENT,
    transparent: true,
    depthWrite: false,
    fog: true,
  });
  const waterMeshes: THREE.Mesh[] = [];
  for (const zone of nav.waterZones ?? []) {
    const geometry = buildWaterGeometry(zone);
    if (!geometry) continue;
    const mesh = new THREE.Mesh(geometry, waterMaterial);
    mesh.name = `atmosphere-water-${zone.id}`;
    mesh.position.y = Number.isFinite(zone.y) ? zone.y : 0.08;
    mesh.renderOrder = 2;
    waterMeshes.push(mesh);
    group.add(mesh);
  }

  // ── 4. lighting
  const sunLight = new THREE.DirectionalLight(live.sunColor.clone(), live.sunIntensity);
  sunLight.name = 'atmosphere-sun';
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
  sunLight.shadow.bias = -0.0004;
  sunLight.shadow.normalBias = 0.04;
  sunLight.shadow.radius = 2.5;
  const shadowCam = sunLight.shadow.camera;
  shadowCam.near = 1;
  shadowCam.far = SUN_DISTANCE * 2.2;
  const setShadowExtent = (half: number): void => {
    shadowCam.left = -half; shadowCam.right = half; shadowCam.top = half; shadowCam.bottom = -half;
    shadowCam.updateProjectionMatrix();
  };
  // Until a camera position arrives, cover the whole campus; then tighten and follow the player.
  setShadowExtent(Math.hypot(bounds.hx, bounds.hz) + 10);
  let followingCamera = false;
  group.add(sunLight, sunLight.target);

  const hemi = new THREE.HemisphereLight(live.hemiSky.clone(), live.hemiGround.clone(), live.hemiIntensity);
  hemi.name = 'atmosphere-hemi';
  group.add(hemi);

  const rim = new THREE.DirectionalLight('#9DC0E6', live.rimIntensity);
  rim.name = 'atmosphere-rim';
  const rimDir = new THREE.Vector3(-sunDir.x, 0, -sunDir.z).normalize();
  rim.position.copy(rimDir).multiplyScalar(Math.cos(THREE.MathUtils.degToRad(35))).setY(Math.sin(THREE.MathUtils.degToRad(35))).multiplyScalar(300);
  group.add(rim);

  const placeSun = (center: THREE.Vector3): void => {
    sunLight.target.position.copy(center);
    sunLight.position.copy(center).addScaledVector(sunDir, SUN_DISTANCE);
    sunLight.target.updateMatrixWorld();
    sunLight.updateMatrixWorld();
  };
  placeSun(new THREE.Vector3(bounds.cx, 0, bounds.cz));

  // Light-space basis for texel snapping (stops shadow shimmer while the player moves).
  const lightBasis = new THREE.Matrix4().lookAt(new THREE.Vector3(), sunDir.clone().negate(), new THREE.Vector3(0, 1, 0));
  const lightBasisInv = lightBasis.clone().invert();
  const texel = (SHADOW_HALF_EXTENT * 2) / SHADOW_MAP_SIZE;
  const snapped = new THREE.Vector3();

  // ── fog + scene globals
  const previousFog = scene.fog;
  const previousBackground = scene.background;
  const previousEnvironment = scene.environment;
  const fog = new THREE.FogExp2(live.fog.clone(), live.fogDensity);
  scene.fog = fog;
  // The dome covers the frame; background colour is only a fallback if the dome is ever hidden.
  scene.background = live.fog.clone();

  if (renderer) {
    renderer.shadowMap.enabled = true;
    // r187 removed PCFSoftShadowMap (it silently falls back to PCF with a warning); PCF + shadow.radius is the soft path now.
    if (renderer.shadowMap.type === THREE.PCFSoftShadowMap) renderer.shadowMap.type = THREE.PCFShadowMap;
  }

  // ── PMREM environment from the same sky (sun disc toned down to avoid specular fireflies)
  let envTexture: THREE.Texture | null = null;
  const pmrem = renderer ? new THREE.PMREMGenerator(renderer) : null;
  const bakeUniforms = { ...domeUniforms, uSunDisc: { value: 3 }, uCloudStrength: { value: 0.6 } };
  const bakeMaterial = new THREE.ShaderMaterial({
    name: 'AtmosphereSkyBake', uniforms: bakeUniforms, vertexShader: SKY_VERTEX, fragmentShader: SKY_FRAGMENT,
    side: THREE.BackSide, depthWrite: false, fog: false,
  });
  const bakeScene = new THREE.Scene();
  const bakeDome = new THREE.Mesh(new THREE.SphereGeometry(50, 48, 24), bakeMaterial);
  bakeDome.frustumCulled = false;
  bakeScene.add(bakeDome);
  const bakeEnvironment = (): void => {
    if (!pmrem) return;
    bakeUniforms.uSunDisc.value = Math.min(3, live.sunDisc * 0.12);
    const next = pmrem.fromScene(bakeScene, 0, 0.1, 200).texture;
    envTexture?.dispose();
    envTexture = next;
    scene.environment = envTexture;
  };
  try { bakeEnvironment(); } catch (error) { console.warn('AtmosphereRig: PMREM bake failed; continuing without environment map.', error); }
  let envDirty = false;
  let envCooldown = 0;

  scene.add(group);

  // ── legacy GLB water: MapLoader's own `water` mesh sits at the same y; hide it so ours never z-fights.
  let legacyWaterScan = 0;
  let legacyWaterScansLeft = 30;
  let legacyWaterFound = false;
  const hideLegacyWater = (): void => {
    scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || obj.parent === group || obj === group) return;
      if (obj.name.toLowerCase() === 'water' || /(^|[-_\s])water($|[-_\s])/i.test(obj.name)) {
        if (waterMeshes.length > 0) obj.visible = false;
        legacyWaterFound = true;
      }
    });
  };

  // ── weather
  const applyLive = (): void => {
    fog.color.copy(live.fog);
    fog.density = live.fogDensity;
    if (scene.background instanceof THREE.Color) scene.background.copy(live.fog);
    sunLight.color.copy(live.sunColor);
    sunLight.intensity = live.sunIntensity;
    hemi.color.copy(live.hemiSky);
    hemi.groundColor.copy(live.hemiGround);
    hemi.intensity = live.hemiIntensity;
    rim.intensity = live.rimIntensity;
    domeUniforms.uCloudCover.value = live.cloudCover;
    domeUniforms.uSunDisc.value = live.sunDisc;
    waterUniforms.uWind.value = live.wind;
    waterUniforms.uSunIntensity.value = live.sunIntensity;
  };
  applyLive();

  const targetColors = {
    zenith: new THREE.Color(), mid: new THREE.Color(), horizon: new THREE.Color(), fog: new THREE.Color(),
    sunColor: new THREE.Color(), hemiSky: new THREE.Color(), hemiGround: new THREE.Color(),
  };
  const loadTarget = (preset: WeatherPreset): void => {
    target = preset;
    targetColors.zenith.set(preset.zenith); targetColors.mid.set(preset.mid); targetColors.horizon.set(preset.horizon);
    targetColors.fog.set(preset.fog); targetColors.sunColor.set(preset.sunColor);
    targetColors.hemiSky.set(preset.hemiSky); targetColors.hemiGround.set(preset.hemiGround);
  };
  loadTarget(initial);

  const stepWeather = (dt: number): void => {
    if (weatherBlend >= 1) return;
    const k = 1 - Math.exp(-dt * 0.45);
    live.zenith.lerp(targetColors.zenith, k); live.mid.lerp(targetColors.mid, k); live.horizon.lerp(targetColors.horizon, k);
    live.fog.lerp(targetColors.fog, k); live.sunColor.lerp(targetColors.sunColor, k);
    live.hemiSky.lerp(targetColors.hemiSky, k); live.hemiGround.lerp(targetColors.hemiGround, k);
    const lerp = THREE.MathUtils.lerp;
    // Fog density eases in log space so thick fog arrives as gradually as it clears.
    live.fogDensity = Math.exp(lerp(Math.log(live.fogDensity), Math.log(target.fogDensity), k));
    live.sunIntensity = lerp(live.sunIntensity, target.sunIntensity, k);
    live.hemiIntensity = lerp(live.hemiIntensity, target.hemiIntensity, k);
    live.rimIntensity = lerp(live.rimIntensity, target.rimIntensity, k);
    live.cloudCover = lerp(live.cloudCover, target.cloudCover, k);
    live.wind = lerp(live.wind, target.wind, k);
    live.sunDisc = lerp(live.sunDisc, target.sunDisc, k);
    weatherBlend = Math.min(1, weatherBlend + k * (1 - weatherBlend) + dt * 0.02);
    if (Math.abs(live.fogDensity - target.fogDensity) < target.fogDensity * 0.01 && Math.abs(live.sunIntensity - target.sunIntensity) < 0.01) weatherBlend = 1;
    applyLive();
    envDirty = true;
  };

  const handle: AtmosphereHandle = {
    group,
    sunLight,

    update(dt: number, elapsed: number, cameraPos?: THREE.Vector3): void {
      const step = Math.max(0, Math.min(dt, 0.25));
      waterUniforms.uTime.value = elapsed;

      // Clouds drift ENE on the prevailing westerly, faster in wind/storm.
      cloudOffset.x += step * 0.0045 * live.wind;
      cloudOffset.y -= step * 0.0016 * live.wind;

      stepWeather(step);

      if (cameraPos) {
        dome.position.copy(cameraPos);
        if (!followingCamera) { followingCamera = true; setShadowExtent(SHADOW_HALF_EXTENT); }
        // Shadow frustum follows the camera, snapped to whole shadow texels so edges do not shimmer.
        snapped.set(cameraPos.x, 0, cameraPos.z).applyMatrix4(lightBasisInv);
        snapped.x = Math.round(snapped.x / texel) * texel;
        snapped.y = Math.round(snapped.y / texel) * texel;
        snapped.applyMatrix4(lightBasis);
        placeSun(snapped);
      }

      // Rebake reflections once a weather transition has (mostly) settled, throttled.
      envCooldown = Math.max(0, envCooldown - step);
      if (envDirty && envCooldown === 0) {
        envDirty = false;
        envCooldown = weatherBlend >= 1 ? 0 : 4;
        try { bakeEnvironment(); } catch { /* keep the previous environment */ }
      }

      if (!legacyWaterFound && legacyWaterScansLeft > 0 && waterMeshes.length > 0) {
        legacyWaterScan -= step;
        if (legacyWaterScan <= 0) { legacyWaterScan = 1; legacyWaterScansLeft--; hideLegacyWater(); }
      }
    },

    setWeather(condition: string): void {
      const preset = WEATHER[condition] ?? WEATHER.sunny_linz;
      if (preset === target) return;
      loadTarget(preset);
      weatherBlend = 0;
    },

    dispose(): void {
      scene.remove(group);
      group.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) mesh.geometry.dispose();
      });
      domeMaterial.dispose(); bakeMaterial.dispose(); waterMaterial.dispose();
      (horizon.mesh.material as THREE.Material).dispose();
      (horizon.forest.material as THREE.Material).dispose();
      (horizon.city.material as THREE.Material).dispose();
      horizon.forest.dispose(); horizon.city.dispose();
      bakeDome.geometry.dispose();
      sunLight.dispose(); rim.dispose(); hemi.dispose();
      if (scene.environment === envTexture) scene.environment = previousEnvironment;
      envTexture?.dispose(); envTexture = null;
      pmrem?.dispose();
      if (scene.fog === fog) scene.fog = previousFog;
      scene.background = previousBackground;
    },
  };
  return handle;
}
