import * as THREE from 'three';
import { MapLoader } from './world/MapLoader';
import { createNpcAvatarModel, createSwarmDroneModel } from './assets/WorldProps';
import type { NavData } from './shared/types';

const app = document.querySelector<HTMLDivElement>('#app')!;
const loading = document.querySelector<HTMLDivElement>('#loading')!;
const readout = document.querySelector<HTMLDivElement>('#readout')!;
const dock = document.querySelector<HTMLDivElement>('#dock')!;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera( sixty(), 1, 0.1, 2000 );
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.05; renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, window.innerWidth < 768 ? 1 : 1.35)); renderer.setSize(window.innerWidth, window.innerHeight, false); renderer.domElement.tabIndex = 0; renderer.domElement.setAttribute('aria-label', 'JKU Linz drone view'); app.append(renderer.domElement);
function sixty() { return 68; }

const mapLoader = new MapLoader(scene, '/assets/map/jku-nav.json', renderer);
const keys = new Set<string>(); const velocity = new THREE.Vector3(); const targetVelocity = new THREE.Vector3();
let yaw = 0.82, pitch = -0.26, speed = 14, chase = false, tour = false, tourIndex = 0, drag = false, lastX = 0, lastY = 0;
const drone = createSwarmDroneModel(); scene.add(drone); drone.visible = false;
const npcs: THREE.Object3D[] = [];
const landmarks = [
  { name:'Campus Overview', x:0, z:0, y:38, lookX:0, lookZ:0 },
  { name:'Science Park 1–5', x:185.42, z:90.77, y:32, lookX:185.42, lookZ:90.77 },
  { name:'TNF-Turm + Somnium', x:-347.05, z:-145.39, y:42, lookX:-347.05, lookZ:-145.39 },
  { name:'Teichwerk & Pond', x:-121.37, z:-73.23, y:28, lookX:-121.37, lookZ:-73.23 },
  { name:'Learning Center', x:-3.45, z:-183.15, y:30, lookX:-3.45, lookZ:-183.15 },
  { name:'Schloss Auhof', x:110.24, z:-119.27, y:35, lookX:110.24, lookZ:-119.27 },
  { name:'Linz AG Tram & Arena', x:-132.56, z:32.24, y:30, lookX:-132.56, lookZ:32.24 },
];
landmarks.forEach((landmark, i) => { const b = document.createElement('button'); b.textContent = String(i + 1); b.title = landmark.name; b.dataset.index = String(i); b.onclick = () => flyTo(i); dock.append(b); });

function resize() { camera.aspect = window.innerWidth / window.innerHeight; camera.updateProjectionMatrix(); renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, window.innerWidth < 768 ? 1 : 1.35)); renderer.setSize(window.innerWidth, window.innerHeight, false); }
window.addEventListener('resize', resize);
function lookDirection() { return new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)); }
function setView(x: number, y: number, z: number, lx: number, lz: number) { camera.position.set(x, y, z); camera.lookAt(lx, 0, lz); yaw = Math.atan2(lx - x, lz - z); pitch = Math.atan2(-y, Math.hypot(lx-x, lz)); }
function flyTo(i: number) { const p = landmarks[i]; tour = false; setView(p.x + 82, p.y, p.z + 82, p.lookX, p.lookZ); }
function toggleTour() { tour = !tour; tourIndex = 0; if (tour) flyTo(0); }
function toggleChase() { chase = !chase; drone.visible = chase; }

document.querySelector<HTMLButtonElement>('#tour')!.onclick = toggleTour;
document.querySelector<HTMLButtonElement>('#chase')!.onclick = toggleChase;
document.querySelector<HTMLSelectElement>('#weather')!.onchange = (e) => mapLoader.setWeather((e.target as HTMLSelectElement).value);
window.addEventListener('keydown', (e) => { keys.add(e.code); if (['KeyW','KeyA','KeyS','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Space','KeyQ','KeyC','ShiftLeft','ShiftRight'].includes(e.code)) { e.preventDefault(); tour = false; } if (e.code === 'KeyV') toggleChase(); if (e.code === 'KeyT') toggleTour(); if (/^Digit[1-7]$/.test(e.code)) flyTo(Number(e.code.slice(-1)) - 1); });
window.addEventListener('keyup', (e) => keys.delete(e.code));
renderer.domElement.addEventListener('click', () => { renderer.domElement.focus(); if (document.pointerLockElement !== renderer.domElement) renderer.domElement.requestPointerLock?.().catch(() => undefined); });
document.addEventListener('mousemove', (e) => { if (document.pointerLockElement === renderer.domElement) { yaw -= e.movementX * 0.0022; pitch = THREE.MathUtils.clamp(pitch - e.movementY * 0.0022, -1.35, 0.9); } else if (drag) { yaw -= (e.clientX-lastX)*0.004; pitch = THREE.MathUtils.clamp(pitch - (e.clientY-lastY)*0.004, -1.35, 0.9); lastX=e.clientX; lastY=e.clientY; } });
renderer.domElement.addEventListener('pointerdown', e => { drag=true; lastX=e.clientX; lastY=e.clientY; }); window.addEventListener('pointerup', () => drag=false);
renderer.domElement.addEventListener('wheel', e => { speed = THREE.MathUtils.clamp(speed * Math.exp(e.deltaY * 0.0007), 3, 70); }, { passive:true });

function update(dt: number) {
  const forward = lookDirection(); forward.y = 0; forward.normalize(); const right = new THREE.Vector3(forward.z, 0, -forward.x);
  const input = new THREE.Vector3(); if (keys.has('KeyW') || keys.has('ArrowUp')) input.add(forward); if (keys.has('KeyS') || keys.has('ArrowDown')) input.sub(forward); if (keys.has('KeyD') || keys.has('ArrowRight')) input.add(right); if (keys.has('KeyA') || keys.has('ArrowLeft')) input.sub(right); if (keys.has('Space') || keys.has('KeyE')) input.y += 1; if (keys.has('KeyQ') || keys.has('KeyC') || keys.has('ControlLeft')) input.y -= 1; if (input.lengthSq()) input.normalize(); const boost = keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1; targetVelocity.copy(input).multiplyScalar(speed * boost); velocity.lerp(targetVelocity, 1 - Math.exp(-dt * 7)); camera.position.addScaledVector(velocity, dt); camera.position.y = Math.max(1.6, camera.position.y);
  if (tour && !input.lengthSq()) { const p = landmarks[tourIndex % landmarks.length]; const desired = new THREE.Vector3(p.x + 82, p.y, p.z + 82); camera.position.lerp(desired, 1 - Math.exp(-dt * .55)); camera.lookAt(p.lookX, 0, p.lookZ); if (camera.position.distanceTo(desired) < 3) tourIndex++; }
  else camera.rotation.set(pitch, yaw, 0, 'YXZ');
  if (chase) { drone.position.copy(camera.position).addScaledVector(forward, 1.8); drone.position.y -= .4; drone.rotation.z = -velocity.x * .015; drone.rotation.x = velocity.z * .015; }
  npcs.forEach(n => (n.userData.update as ((dt:number,time:number)=>void)|undefined)?.(dt, performance.now()/1000)); mapLoader.update(dt, camera.position);
  const nearest = mapLoader.getNavData().landmarks.reduce<{name:string;d:number}>((best, l) => { const d=Math.hypot(l.x-camera.position.x,l.z-camera.position.z); return d<best.d?{name:l.name,d}:{...best}; }, {name:'Campus',d:Infinity}); readout.textContent = `${nearest.name} · ALT ${Math.round(camera.position.y)} m · ${Math.round(velocity.length())} m/s · ${Math.round(1/Math.max(dt,.001))} FPS`;
}

(async () => { try { const nav = await mapLoader.load(); const data = nav.getNavData() as NavData; data.npcSpawns.forEach(spawn => { const model = createNpcAvatarModel(spawn.role); model.position.set(spawn.x, spawn.y, spawn.z); scene.add(model); npcs.push(model); }); setView(105, 92, 130, 0, 0); loading.style.opacity='0'; setTimeout(() => loading.remove(), 500); } catch (error) { console.error(error); loading.querySelector('.load-label')!.textContent='Unable to load JKU campus'; } })();
let last = performance.now(); function frame(now: number) { const dt = Math.min(.05, (now-last)/1000); last=now; update(dt); renderer.render(scene,camera); requestAnimationFrame(frame); } requestAnimationFrame(frame);
