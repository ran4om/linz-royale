import * as THREE from 'three';
import type { AbilityId, WeaponId } from '../shared/types';
export type WeaponSoundId = WeaponId;
export type FootstepSurface = 'concrete' | 'grass' | 'water';
export type AbilitySoundId = AbilityId;
interface Voice { osc: OscillatorNode; gain: GainNode; pan?: StereoPannerNode; }
/** Zero-asset WebAudio tactical sound palette. Call unlock from a pointer/key gesture. */
export class AudioEngine {
  private context?: AudioContext; private master?: GainNode; private muted = false; private voices: Voice[] = [];
  async unlock() { if (!this.context) { const Ctx = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext; this.context = new Ctx(); this.master = this.context.createGain(); this.master.gain.value = 0.62; this.master.connect(this.context.destination); } if (this.context.state === 'suspended') await this.context.resume(); }
  setMuted(muted: boolean) { this.muted = muted; if (this.master) this.master.gain.value = muted ? 0 : 0.62; }
  setMasterVolume(volume: number) { if (this.master) this.master.gain.value = this.muted ? 0 : THREE.MathUtils.clamp(volume, 0, 1); }
  private tone(frequency: number, duration: number, type: OscillatorType, gainValue: number, when = 0, endFrequency = frequency, pan = 0) { if (!this.context || !this.master || this.muted) return; const now = this.context.currentTime + when; const osc = this.context.createOscillator(); const gain = this.context.createGain(); const panner = this.context.createStereoPanner(); osc.type = type; osc.frequency.setValueAtTime(frequency, now); osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFrequency), now + duration); gain.gain.setValueAtTime(0.0001, now); gain.gain.exponentialRampToValueAtTime(gainValue, now + 0.004); gain.gain.exponentialRampToValueAtTime(0.0001, now + duration); panner.pan.value = pan; osc.connect(gain).connect(panner).connect(this.master); osc.start(now); osc.stop(now + duration + 0.02); this.voices.push({ osc, gain, pan: panner }); }
  private noise(duration: number, gainValue: number, filterFrequency: number, when = 0) { if (!this.context || !this.master || this.muted) return; const now = this.context.currentTime + when; const buffer = this.context.createBuffer(1, Math.max(1, this.context.sampleRate * duration), this.context.sampleRate); const channel = buffer.getChannelData(0); for (let i = 0; i < channel.length; i += 1) channel[i] = Math.random() * 2 - 1; const src = this.context.createBufferSource(); const filter = this.context.createBiquadFilter(); const gain = this.context.createGain(); filter.type = 'bandpass'; filter.frequency.value = filterFrequency; filter.Q.value = 0.7; gain.gain.setValueAtTime(gainValue, now); gain.gain.exponentialRampToValueAtTime(0.0001, now + duration); src.buffer = buffer; src.connect(filter).connect(gain).connect(this.master); src.start(now); src.stop(now + duration); }
  playWeaponFire(weapon: WeaponSoundId) { const base: Record<WeaponSoundId, number> = { compiler_ar: 115, race_smg: 155, stacktrace_dmr: 85, gc_shotgun: 62, hotfix_pistol: 130 }; const f = base[weapon]; this.noise(0.055, weapon === 'stacktrace_dmr' ? 0.52 : 0.38, 1900); this.tone(f, 0.12, 'sawtooth', 0.42, 0, f * 0.42); this.tone(f * 2.2, 0.045, 'square', 0.14, 0.01, f * 1.1); this.tone(920, 0.03, 'triangle', 0.18, 0.07, 270); }
  playDryFire() { this.tone(210, 0.045, 'square', 0.13, 0, 120); this.tone(90, 0.08, 'triangle', 0.08, 0.02, 45); }
  playReload(stage: 'mag_out' | 'mag_in' | 'bolt') { const f = stage === 'mag_out' ? 110 : stage === 'mag_in' ? 180 : 260; this.tone(f, 0.08, 'square', 0.13, 0, f * 0.6); if (stage === 'bolt') this.noise(0.06, 0.1, 1500); }
  playHitmarker(headshot = false) { this.tone(headshot ? 1280 : 860, 0.065, 'square', 0.18, 0, headshot ? 860 : 520); if (headshot) this.noise(0.035, 0.15, 3200); }
  playShieldBreak() { this.noise(0.18, 0.2, 2400); this.tone(620, 0.25, 'sine', 0.18, 0, 95); }
  playFootstep(surface: FootstepSurface) { const freq = surface === 'concrete' ? 120 : surface === 'grass' ? 78 : 240; this.noise(surface === 'water' ? 0.18 : 0.07, surface === 'water' ? 0.12 : 0.08, freq * 4); this.tone(freq, 0.08, 'triangle', 0.12, 0, freq * 0.6); }
  playAbility(id: AbilitySoundId) { if (id === 'swarm') { this.tone(260, 0.5, 'sawtooth', 0.1, 0, 70); this.tone(980, 0.1, 'sine', 0.12, 0.2, 1280); } else if (id === 'fork_bomb') { this.tone(180, 0.32, 'square', 0.14, 0, 920); this.noise(0.06, 0.12, 3400); } else if (id === 'kernel_shield') { this.tone(75, 0.8, 'sine', 0.16, 0, 130); this.tone(440, 0.28, 'sine', 0.11, 0.1, 740); } else { this.noise(0.16, 0.18, 1100); this.tone(430, 0.24, 'sine', 0.13, 0, 90); } }
  playHackKey() { this.tone(880 + Math.random() * 260, 0.025, 'square', 0.035, 0, 420); }
  playCompileSuccess() { [523, 659, 784, 1047].forEach((f, i) => this.tone(f, 0.3, 'sine', 0.12, i * 0.07, f * 1.02)); }
  playSyntaxError() { this.tone(180, 0.28, 'sawtooth', 0.2, 0, 70); }
  playVictory() { [392, 494, 587, 784].forEach((f, i) => this.tone(f, 0.65, 'triangle', 0.14, i * 0.12, f * 1.01)); }
  playStorm() { this.noise(1.3, 0.08, 110); this.tone(42, 1.2, 'sine', 0.08, 0, 30); }
}
