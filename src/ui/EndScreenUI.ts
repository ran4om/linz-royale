import type { MatchStats } from '../shared/types';
import { el, escapeHtml, formatClock, q } from './dom';

export interface EndScreenCallbacks {
  onSpectate?: () => void;
  onStopSpectating?: () => void;
  /** Next spectate target (Tab / button). */
  onSpectateNext?: () => void;
  onPlayAgain?: () => void;
  onReturnToLobby?: () => void;
}

export interface EndScreenResult {
  victory: boolean;
  stats: MatchStats;
  /** Players still alive when you were eliminated — spectating only makes sense if > 0. */
  aliveRemaining?: number;
  /** Whether you are the host / solo (Play Again restarts immediately). */
  canRestart?: boolean;
}

const prefersReducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * One concrete thing to try next round, derived from what actually happened.
 * Never shame; always actionable.
 */
function lessonFor(r: EndScreenResult): string {
  const s = r.stats;
  if (r.victory) {
    if (s.hacks === 0) return 'You won without touching the network. Next round, hack a Wi-Fi tower before Build 3 and watch the last circle light up.';
    if (s.patchesCompiled === 0) return 'Clean win on stock abilities. Open the Patch Deck with C mid-fight — a +1 agent patch costs 8 CPU.';
    return 'Root access, with patches and hacks in play. Defend the title: same room, Play Again.';
  }
  const by = (s.eliminatedWith ?? '').toLowerCase();
  if (by.includes('outage') || by.includes('storm')) return 'The outage caught you. Start rotating when the hold timer hits 0:15, not when the ring starts moving.';
  if (by.includes('stacktrace') || (s.longestShot ?? 0) > 70) return 'Long-range pick. Break line of sight across the pond and Kepler plaza — the DMR needs four clean taps.';
  if (by.includes('garbage') || by.includes('shotgun')) return 'Close quarters lost. Keep RaceCondition or a blink charge for doorways in the Science Park.';
  if (s.hacks === 0) return 'No hacks this round. A Wi-Fi tower reveals everyone within 90 m for 8 s — take one before you take a fight.';
  if (s.patchesCompiled === 0) return 'Your ability ran stock. Press C and ship one patch early; most cost under 20 CPU.';
  if (s.damageDealt > 0 && s.kills === 0) return `You dealt ${Math.round(s.damageDealt)} damage without a finish. Swap to the Hotfix when the primary runs dry instead of reloading in the open.`;
  return 'Land somewhere quieter than Science Park, loot armor first, then go find them.';
}

/** Victory / elimination screen with stats, one lesson, spectate and replay. */
export class EndScreenUI {
  readonly root: HTMLElement;
  private cb: EndScreenCallbacks;
  private spectateBar: HTMLElement;
  private countTimers: number[] = [];

  constructor(parent: HTMLElement, callbacks: EndScreenCallbacks = {}) {
    this.cb = callbacks;
    this.root = el('section', 'end ui-interactive');
    this.root.setAttribute('aria-live', 'assertive');
    this.root.hidden = true;
    parent.appendChild(this.root);

    this.spectateBar = el('div', 'spectate-bar ui-interactive');
    this.spectateBar.hidden = true;
    this.spectateBar.innerHTML = `
      <span class="spectate-bar__who"><small>spectating</small><span data-who>—</span></span>
      <button class="lr-btn lr-btn--ghost lr-btn--sm" data-next><span class="lr-key">Tab</span> Next</button>
      <button class="lr-btn lr-btn--ghost lr-btn--sm" data-results>Results</button>
      <button class="lr-btn lr-btn--ghost lr-btn--sm" data-lobby>Lobby</button>`;
    parent.appendChild(this.spectateBar);
    q(this.spectateBar, '[data-next]').addEventListener('click', () => this.cb.onSpectateNext?.());
    q(this.spectateBar, '[data-results]').addEventListener('click', () => {
      this.cb.onStopSpectating?.();
      this.spectateBar.hidden = true;
      this.root.hidden = false;
    });
    q(this.spectateBar, '[data-lobby]').addEventListener('click', () => this.cb.onReturnToLobby?.());
  }

  setCallbacks(cb: EndScreenCallbacks): void {
    this.cb = { ...this.cb, ...cb };
  }

  get visible(): boolean {
    return !this.root.hidden || !this.spectateBar.hidden;
  }

  show(result: EndScreenResult): void {
    this.clearTimers();
    const { victory, stats: s } = result;
    this.root.className = `end ui-interactive ${victory ? 'is-victory' : 'is-elim'}`;
    const canSpectate = !victory && (result.aliveRemaining ?? 1) > 1;
    const cause = s.eliminatedBy
      ? `by <b>${escapeHtml(s.eliminatedBy)}</b>${s.eliminatedWith ? ` · ${escapeHtml(s.eliminatedWith)}` : ''}`
      : s.eliminatedWith
        ? escapeHtml(s.eliminatedWith)
        : '';

    const stats: Array<[string, number, (n: number) => string]> = [
      ['Kills', s.kills, (n) => String(Math.round(n))],
      ['Damage', s.damageDealt, (n) => String(Math.round(n))],
      ['Hacks', s.hacks, (n) => String(Math.round(n))],
      ['Survived', s.survivalTime, (n) => formatClock(n)],
    ];

    this.root.innerHTML = `
      <div class="end__card" role="dialog" aria-modal="true" aria-labelledby="lr-end-title">
        <h1 class="end__title" id="lr-end-title">${victory ? 'Victory' : 'Eliminated'}</h1>
        <p class="end__sub">${
          victory
            ? '<b>#1</b> Linz champion'
            : `<b>#${Math.max(1, s.placement)}</b> of ${s.totalPlayers}${cause ? ` · ${cause}` : ''}`
        }</p>
        <dl class="stats">
          ${stats.map(([k], i) => `<div><dt>${k}</dt><dd data-stat="${i}">0</dd></div>`).join('')}
        </dl>
        <p class="end__lesson">${escapeHtml(lessonFor(result))}</p>
        <div class="end__actions">
          ${canSpectate ? '<button class="lr-btn" data-spectate>Spectate</button>' : ''}
          <button class="lr-btn lr-btn--primary" data-again>${result.canRestart === false ? 'Ready for next match' : 'Play again'}</button>
          <button class="lr-btn lr-btn--ghost" data-lobby>Lobby</button>
        </div>
      </div>`;

    q(this.root, '[data-again]').addEventListener('click', () => this.cb.onPlayAgain?.());
    q(this.root, '[data-lobby]').addEventListener('click', () => this.cb.onReturnToLobby?.());
    this.root.querySelector('[data-spectate]')?.addEventListener('click', () => this.spectate());

    this.spectateBar.hidden = true;
    this.root.hidden = false;
    q<HTMLButtonElement>(this.root, '[data-again]').focus({ preventScroll: true });

    // count the numbers up so the stats land as a beat, not a table
    stats.forEach(([, value, fmt], i) => {
      const node = q(this.root, `[data-stat="${i}"]`);
      if (prefersReducedMotion() || value <= 0) {
        node.textContent = fmt(value);
        return;
      }
      const start = performance.now() + 220 + i * 80;
      const dur = 650;
      const tick = () => {
        const t = Math.min(1, Math.max(0, (performance.now() - start) / dur));
        const e = 1 - Math.pow(1 - t, 3);
        node.textContent = fmt(value * e);
        if (t < 1) this.countTimers.push(requestAnimationFrame(tick));
      };
      this.countTimers.push(requestAnimationFrame(tick));
    });
  }

  /** Switch to the minimal spectator bar. Call `setSpectateTarget` as the camera changes. */
  spectate(): void {
    this.root.hidden = true;
    this.spectateBar.hidden = false;
    this.cb.onSpectate?.();
  }

  setSpectateTarget(callsign: string, detail?: string): void {
    q(this.spectateBar, '[data-who]').textContent = callsign;
    const small = this.spectateBar.querySelector('small');
    if (small) small.textContent = detail ?? 'spectating';
  }

  hide(): void {
    this.clearTimers();
    this.root.hidden = true;
    this.spectateBar.hidden = true;
  }

  private clearTimers(): void {
    this.countTimers.forEach((id) => cancelAnimationFrame(id));
    this.countTimers = [];
  }
}
