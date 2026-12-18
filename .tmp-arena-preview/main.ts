import * as THREE from 'three';
import { buildTacticalArenaLayer } from '../src/world/TacticalArenaLayer';
import type { NavData } from '../src/shared/types';
const nav: NavData = await (await fetch('/public/assets/map/jku-nav.json')).json();
const renderer = new THREE.WebGLRenderer({ canvas: document.getElementById('c') as HTMLCanvasElement, antialias: true, preserveDrawingBuffer: true });
renderer.setSize(1280, 720, false);
const scene = new THREE.Scene(); scene.background = new THREE.Color('#9fb7c9'); scene.fog = new THREE.Fog('#9fb7c9', 150, 520);
scene.add(new THREE.HemisphereLight('#dfefff', '#3c4a32', 1.3));
const sun = new THREE.DirectionalLight('#fff3dd', 2.4); sun.position.set(-120, 200, 80); scene.add(sun);
scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2000, 2000).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: '#5b7a43' })));
const bm = new THREE.MeshStandardMaterial({ color: '#c9c4ba' });
for (const c of nav.colliders) {
  if (c.kind !== 'building') continue;
  const h = Math.min(c.maxY ?? 14, 30);
  const m = new THREE.Mesh(new THREE.BoxGeometry(c.maxX - c.minX, h, c.maxZ - c.minZ), bm);
  m.position.set((c.minX + c.maxX) / 2, h / 2, (c.minZ + c.maxZ) / 2); scene.add(m);
}
for (const w of nav.waterZones) {
  const sh = new THREE.Shape(w.polygon.map(([x, z]) => new THREE.Vector2(x, -z)));
  const m = new THREE.Mesh(new THREE.ShapeGeometry(sh).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: '#2f5f86' }));
  m.position.y = 0.05; scene.add(m);
}
const arena = buildTacticalArenaLayer(nav);
scene.add(arena.group);
const cam = new THREE.PerspectiveCamera(55, 1280 / 720, 0.5, 2000);
(window as any).shot = async (px: number, py: number, pz: number, tx: number, ty: number, tz: number) => {
  await document.fonts.ready;
  cam.position.set(px, py, pz); cam.lookAt(tx, ty, tz);
  arena.update(0.016, 3.2);
  renderer.render(scene, cam);
  return { calls: renderer.info.render.calls, tris: renderer.info.render.triangles };
};
(window as any).info = { stats: arena.stats, zones: arena.zones, stage: arena.zones[0], children: arena.group.children.length };
(window as any).ready = true;
