import * as THREE from 'three';
import { PALETTE } from '../shared/constants';
import { vectorFrom } from './WorldQuery';

interface Effect { object: THREE.Object3D; life: number; maxLife: number; kind: string; velocity?: THREE.Vector3; }

/** Pooled, scene-owned tactical effects. Call update once per render tick. */
export class VfxSystem {
  readonly root = new THREE.Group();
  private readonly effects: Effect[] = [];
  private readonly tracerPool: THREE.Line[] = [];
  private storm?: THREE.Mesh;
  constructor(private readonly scene?: THREE.Scene, poolSize = 96) {
    this.root.name = 'LINZ://ROYALE_VFX';
    scene?.add(this.root);
    for (let i = 0; i < poolSize; i += 1) {
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), new THREE.LineBasicMaterial({ color: 0xffd18a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending }));
      line.visible = false; this.root.add(line); this.tracerPool.push(line);
    }
  }
  private addEffect(object: THREE.Object3D, life: number, kind: string, velocity?: THREE.Vector3): void { object.visible = true; this.root.add(object); this.effects.push({ object, life, maxLife: life, kind, velocity }); }
  spawnTracer(from: THREE.Vector3 | [number, number, number], to: THREE.Vector3 | [number, number, number], color = 0xffd18a): void {
    const a = vectorFrom(from); const b = vectorFrom(to); const line = this.tracerPool.find((candidate) => !candidate.visible);
    if (!line) return;
    const geometry = line.geometry as THREE.BufferGeometry; const attr = geometry.getAttribute('position') as THREE.BufferAttribute; attr.setXYZ(0, a.x, a.y, a.z); attr.setXYZ(1, b.x, b.y, b.z); attr.needsUpdate = true;
    const material = line.material as THREE.LineBasicMaterial; material.color.set(color); material.opacity = 0.95; line.visible = true;
    this.effects.push({ object: line, life: 0.09, maxLife: 0.09, kind: 'tracer' });
  }
  spawnImpact(point: THREE.Vector3 | [number, number, number], surface: 'concrete' | 'metal' = 'concrete'): void {
    const p = vectorFrom(point); const group = new THREE.Group(); group.position.copy(p);
    const color = surface === 'metal' ? 0xffcf6e : 0xd9c2a4;
    for (let i = 0; i < 7; i += 1) { const spark = new THREE.Mesh(new THREE.SphereGeometry(0.018, 4, 4), new THREE.MeshBasicMaterial({ color, transparent: true })); spark.userData.velocity = new THREE.Vector3((Math.random() - 0.5) * 4, Math.random() * 3, (Math.random() - 0.5) * 4); group.add(spark); }
    const dust = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 6), new THREE.MeshBasicMaterial({ color: 0xa39a8b, transparent: true, opacity: 0.22, depthWrite: false })); group.add(dust); this.addEffect(group, 0.42, 'impact');
  }
  spawnMuzzleFlash(position: THREE.Vector3 | [number, number, number], direction = new THREE.Vector3(0, 0, -1), color = 0xffc56e): void {
    const flash = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6), new THREE.MeshBasicMaterial({ color, transparent: true, blending: THREE.AdditiveBlending })); flash.position.copy(vectorFrom(position)); flash.scale.set(0.55, 0.55, 1.8); flash.lookAt(flash.position.clone().add(direction)); this.addEffect(flash, 0.055, 'muzzle');
  }
  spawnShockwave(position: THREE.Vector3 | [number, number, number], radius = 5, color = PALETTE.forkBomb): void {
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.2, 0.3, 32), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.8, side: THREE.DoubleSide, blending: THREE.AdditiveBlending })); ring.rotation.x = -Math.PI / 2; ring.position.copy(vectorFrom(position)); ring.userData.radius = radius; this.addEffect(ring, 0.55, 'shockwave');
    for (let i = 0; i < 9; i += 1) this.spawnImpact(vectorFrom(position).add(new THREE.Vector3((Math.random() - 0.5) * radius, 0.05, (Math.random() - 0.5) * radius)), 'metal');
  }
  spawnBlinkMarker(position: THREE.Vector3 | [number, number, number], duration = 4): THREE.Object3D {
    const marker = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.035, 8, 24), new THREE.MeshBasicMaterial({ color: PALETTE.symlinkBlink, transparent: true, blending: THREE.AdditiveBlending })); marker.position.copy(vectorFrom(position)); marker.rotation.x = -Math.PI / 2; this.addEffect(marker, duration, 'blink'); return marker;
  }
  spawnPhaseStreak(from: THREE.Vector3 | [number, number, number], to: THREE.Vector3 | [number, number, number]): void { this.spawnTracer(from, to, 0xc8b560); }
  spawnDroneLaser(from: THREE.Vector3 | [number, number, number], to: THREE.Vector3 | [number, number, number]): void { this.spawnTracer(from, to, 0x4fb7b0); }
  updateStorm(center: [number, number], radius: number, height = 80): void {
    if (!this.storm) { this.storm = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, height, 64, 1, true), new THREE.MeshBasicMaterial({ color: PALETTE.storm, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending })); this.root.add(this.storm); }
    this.storm.position.set(center[0], height / 2, center[1]); this.storm.scale.set(radius, 1, radius); const mat = this.storm.material as THREE.MeshBasicMaterial; mat.opacity = 0.055 + Math.sin(performance.now() * 0.004) * 0.012;
  }
  update(dt: number): void {
    for (let i = this.effects.length - 1; i >= 0; i -= 1) { const e = this.effects[i]; e.life -= dt; const t = Math.max(0, e.life / e.maxLife); if (e.velocity) e.object.position.addScaledVector(e.velocity, dt); if (e.kind === 'tracer') { (e.object as THREE.Line).visible = e.life > 0; ((e.object as THREE.Line).material as THREE.LineBasicMaterial).opacity = t; } else if (e.kind === 'shockwave') { const r = (e.object.userData.radius as number | undefined) ?? 5; e.object.scale.setScalar(1 + (1 - t) * r); ((e.object as THREE.Mesh).material as THREE.Material & { opacity: number }).opacity = t * 0.8; } else { e.object.scale.multiplyScalar(1 + dt * 0.2); const material = (e.object as THREE.Mesh).material as THREE.Material & { opacity?: number }; if (material.opacity !== undefined) material.opacity = t; }
      if (e.object.userData.update) e.object.userData.update(dt);
      if (e.life <= 0) { this.root.remove(e.object); if (e.kind === 'tracer') e.object.visible = false; e.object.traverse((child) => { const m = child as THREE.Mesh; if (m.geometry && e.kind !== 'tracer') m.geometry.dispose(); }); this.effects.splice(i, 1); }
    }
  }
  dispose(): void { this.effects.length = 0; this.root.traverse((o) => { const m = o as THREE.Mesh; if (m.geometry) m.geometry.dispose(); if (Array.isArray(m.material)) m.material.forEach((v) => v.dispose()); else if (m.material) m.material.dispose(); }); this.scene?.remove(this.root); }
}
