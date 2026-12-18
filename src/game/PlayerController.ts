import * as THREE from 'three';
import { PLAYER } from '../shared/constants';
import type { CameraMode, PlayerState, Vec2, Vec3 } from '../shared/types';
import { WorldCollider, resolvePosition } from './WorldQuery';

export interface PlayerControllerInput {
  move?: Vec2;
  sprint?: boolean;
  crouch?: boolean;
  jump?: boolean;
  ads?: boolean;
}

export interface PlayerControllerOptions {
  id?: string;
  callsign?: string;
  ability?: PlayerState['ability'];
  start?: Vec3;
  yaw?: number;
  cameraMode?: CameraMode;
  onFallDamage?: (damage: number) => void;
}

/** Local prediction, camera, locomotion and collision in one small deterministic controller. */
export class PlayerController {
  readonly state: PlayerState;
  readonly camera: THREE.PerspectiveCamera;
  readonly world: WorldCollider;
  private readonly onFallDamage?: (damage: number) => void;
  private input: Required<PlayerControllerInput> = { move: [0, 0], sprint: false, crouch: false, jump: false, ads: false };
  private verticalVelocity = 0;
  private fallStartY = 0;
  private wasGrounded = true;
  private slideLeft = 0;
  private slideCooldown = 0;
  private recoilPitch = 0;
  private recoilYaw = 0;
  private bobTime = 0;
  private landingDip = 0;
  private targetFov: number = PLAYER.baseFov;

  constructor(world: WorldCollider, camera: THREE.PerspectiveCamera, options: PlayerControllerOptions = {}) {
    this.world = world;
    this.camera = camera;
    this.onFallDamage = options.onFallDamage;
    const start = options.start ?? [0, world.getGroundHeight(0, 0), 0];
    this.state = {
      id: options.id ?? 'local', callsign: options.callsign ?? 'OPERATOR', isBot: false, isLocal: true,
      colorIndex: 0, position: [...start], velocity: [0, 0, 0], yaw: options.yaw ?? 0, pitch: 0,
      health: PLAYER.maxHealth, maxHealth: PLAYER.maxHealth, shield: PLAYER.spawnShield, shieldMax: PLAYER.spawnShield,
      stamina: 1, alive: true, crouching: false, sliding: false, sprinting: false, ads: false, grounded: true,
      cameraMode: options.cameraMode ?? 'first', ability: options.ability ?? 'swarm', abilityCooldownLeft: 0,
      abilityCharges: 1, weapons: [null, null, null], activeSlot: 2, reloading: false, cpuLoad: 0, activePatches: [],
      kills: 0, damageDealt: 0, hacks: 0, patchesCompiled: 0, spawnedAt: Date.now(),
    };
    this.camera.rotation.order = 'YXZ';
    this.updateCamera(0);
  }

  setInput(input: PlayerControllerInput): void {
    this.input = {
      move: input.move ?? this.input.move,
      sprint: input.sprint ?? this.input.sprint,
      crouch: input.crouch ?? this.input.crouch,
      jump: input.jump ?? false,
      ads: input.ads ?? this.input.ads,
    };
  }

  handlePointerMove(dx: number, dy: number, sensitivity = 0.0022): void {
    const adsScale = this.state.ads ? 0.58 : 1;
    this.state.yaw -= dx * sensitivity * adsScale;
    this.state.pitch = THREE.MathUtils.clamp(this.state.pitch - dy * sensitivity * adsScale, -THREE.MathUtils.degToRad(84), THREE.MathUtils.degToRad(84));
  }

  setCameraMode(mode: CameraMode): void { this.state.cameraMode = mode; }
  toggleCameraMode(): CameraMode { this.state.cameraMode = this.state.cameraMode === 'first' ? 'third' : 'first'; return this.state.cameraMode; }
  setRecoil(pitch: number, yaw = 0): void { this.recoilPitch += pitch; this.recoilYaw += yaw; }
  getPosition(): THREE.Vector3 { return new THREE.Vector3(...this.state.position); }
  getLookDirection(): THREE.Vector3 { return new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(this.state.pitch, this.state.yaw, 0, 'YXZ')).normalize(); }

  update(dt: number): PlayerState {
    if (!this.state.alive) return this.state;
    const p = this.state.position;
    const moveX = THREE.MathUtils.clamp(this.input.move[0], -1, 1);
    const moveZ = THREE.MathUtils.clamp(this.input.move[1], -1, 1);
    const moving = Math.hypot(moveX, moveZ) > 0.01;
    const canSprint = this.input.sprint && moving && !this.input.crouch && !this.state.ads && this.state.stamina > 0.02;
    const wantsSlide = this.input.crouch && canSprint;
    if (wantsSlide && this.slideCooldown <= 0) { this.slideLeft = PLAYER.slideDuration; this.slideCooldown = PLAYER.slideCooldown; this.state.sliding = true; this.state.stamina = Math.max(0, this.state.stamina - PLAYER.staminaSlideCost); }
    this.slideCooldown = Math.max(0, this.slideCooldown - dt);
    this.slideLeft = Math.max(0, this.slideLeft - dt);
    if (this.slideLeft <= 0) this.state.sliding = false;
    this.state.crouching = this.input.crouch && !this.state.sliding;
    this.state.sprinting = canSprint && !this.state.sliding;
    this.state.ads = this.input.ads;
    const speed = this.state.sliding ? PLAYER.slideSpeed : this.state.sprinting ? PLAYER.sprintSpeed : this.state.crouching ? PLAYER.crouchSpeed : PLAYER.walkSpeed;
    const mobility = this.state.weapons[this.state.activeSlot] ? 1 : 1;
    const adsMul = this.state.ads ? PLAYER.adsSpeedMul : 1;
    const local = new THREE.Vector3(moveX, 0, -moveZ);
    if (local.lengthSq() > 1) local.normalize();
    local.applyAxisAngle(new THREE.Vector3(0, 1, 0), this.state.yaw);
    const targetX = local.x * speed * mobility * adsMul;
    const targetZ = local.z * speed * mobility * adsMul;
    const accel = this.state.grounded ? 18 : 18 * PLAYER.airControl;
    this.state.velocity[0] = THREE.MathUtils.damp(this.state.velocity[0], targetX, accel, dt);
    this.state.velocity[2] = THREE.MathUtils.damp(this.state.velocity[2], targetZ, accel, dt);
    if (this.input.jump && this.state.grounded && !this.state.crouching && !this.state.sliding) { this.verticalVelocity = PLAYER.jumpVelocity; this.state.grounded = false; this.wasGrounded = false; }
    this.input.jump = false;
    if (!this.state.grounded) this.verticalVelocity -= PLAYER.gravity * dt;
    p[0] += this.state.velocity[0] * dt; p[2] += this.state.velocity[2] * dt; p[1] += this.verticalVelocity * dt;
    const resolved = resolvePosition(this.world.resolveCircleCollision(p[0], p[2], PLAYER.radius, p[1]), p[0], p[2]); p[0] = resolved.x; p[2] = resolved.z;
    const ground = this.world.getGroundHeight(p[0], p[2]);
    const wasAirborne = !this.state.grounded;
    if (p[1] <= ground) { p[1] = ground; if (wasAirborne && this.verticalVelocity < -1) { const fallHeight = Math.max(0, this.fallStartY - ground); if (fallHeight >= PLAYER.fallDamageMinHeight) this.onFallDamage?.((fallHeight - PLAYER.fallDamageMinHeight) * PLAYER.fallDamagePerMetre); this.landingDip = Math.min(0.18, Math.abs(this.verticalVelocity) * 0.008); } this.verticalVelocity = 0; this.state.grounded = true; } else { if (this.state.grounded) this.fallStartY = p[1]; this.state.grounded = false; }
    this.state.velocity[1] = this.verticalVelocity;
    this.state.stamina = THREE.MathUtils.clamp(this.state.stamina + (this.state.sprinting ? -PLAYER.staminaDrainPerSec : PLAYER.staminaRegenPerSec) * dt, 0, 1);
    this.updateCamera(dt);
    return this.state;
  }

  private updateCamera(dt: number): void {
    const p = new THREE.Vector3(...this.state.position);
    const eye = this.state.crouching || this.state.sliding ? PLAYER.crouchEyeHeight : PLAYER.eyeHeight;
    const bobAmount = this.state.grounded && Math.hypot(this.state.velocity[0], this.state.velocity[2]) > 0.2 ? (this.state.sprinting ? 0.028 : 0.014) : 0;
    this.bobTime += dt * (this.state.sprinting ? 11 : 7);
    this.landingDip = THREE.MathUtils.damp(this.landingDip, 0, 11, dt);
    this.recoilPitch = THREE.MathUtils.damp(this.recoilPitch, 0, 14, dt); this.recoilYaw = THREE.MathUtils.damp(this.recoilYaw, 0, 16, dt);
    this.targetFov = this.state.ads ? (this.state.weapons[this.state.activeSlot] ? 56 : 60) : PLAYER.baseFov;
    this.camera.fov = THREE.MathUtils.damp(this.camera.fov, this.targetFov, 12, Math.max(dt, 0.001)); this.camera.updateProjectionMatrix();
    const look = this.getLookDirection();
    if (this.state.cameraMode === 'first') {
      this.camera.position.copy(p).add(new THREE.Vector3(0, eye + Math.sin(this.bobTime) * bobAmount - this.landingDip, 0));
      this.camera.rotation.set(this.state.pitch + this.recoilPitch, this.state.yaw + this.recoilYaw, 0, 'YXZ');
    } else {
      const offset = new THREE.Vector3(PLAYER.thirdPersonOffset[0], PLAYER.thirdPersonOffset[1], PLAYER.thirdPersonOffset[2]).applyAxisAngle(new THREE.Vector3(0, 1, 0), this.state.yaw);
      const anchor = p.clone().add(new THREE.Vector3(0, eye * 0.85, 0));
      const desired = anchor.clone().add(offset);
      const ray = this.world.raycastWorld(anchor, desired.clone().sub(anchor).normalize(), offset.length());
      if (ray) desired.copy(anchor).add(desired.sub(anchor).normalize().multiplyScalar(Math.max(0.35, ray.distance - 0.2)));
      this.camera.position.lerp(desired, 1 - Math.exp(-12 * Math.max(dt, 0.016)));
      this.camera.lookAt(anchor.clone().add(look.multiplyScalar(8)));
    }
  }
}
