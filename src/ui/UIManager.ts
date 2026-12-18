import type { MatchPhase, ToastMessage } from '../shared/types';
import { EndScreenUI, type EndScreenCallbacks, type EndScreenResult } from './EndScreenUI';
import { HudUI } from './HudUI';
import { LobbyUI, type LobbyCallbacks } from './LobbyUI';
import { el, escapeHtml, q } from './dom';
import '../styles/main.css';

export interface UICallbacks extends LobbyCallbacks, EndScreenCallbacks {
  /** User clicked "Resume" (or the canvas) — main.ts should request pointer lock. */
  onResume?: () => void;
  /** User chose to leave a live match from the pause overlay. */
  onQuitToLobby?: () => void;
}

type Screen = 'lobby' | 'match' | 'end' | 'none';

const CONTROLS: Array<[string[], string]> = [
  [['WASD'], 'Move'],
  [['Shift'], 'Sprint'],
  [['Ctrl'], 'Slide'],
  [['Space'], 'Jump'],
  [['LMB'], 'Fire'],
  [['RMB'], 'Aim'],
  [['R'], 'Reload'],
  [['1–3'], 'Weapons'],
  [['Q'], 'Ability'],
  [['E'], 'Use'],
  [['C'], 'Patch'],
  [['V'], 'Camera'],
  [['N'], 'Map'],
  [['M'], 'Mute'],
];

/**
 * Facade over every DOM screen. main.ts creates one of these, passes callbacks,
 * and drives it with `setPhase`, `hud.update(frame)`, `toast()` and `showEnd()`.
 *
 *   const ui = new UIManager(document.getElementById('ui-root')!, { onPlaySolo, onCreateRoom, ... });
 *   ui.bindPointerLock(renderer.domElement);
 */
export class UIManager {
  readonly root: HTMLElement;
  readonly lobby: LobbyUI;
  readonly hud: HudUI;
  readonly end: EndScreenUI;

  private cb: UICallbacks;
  private phase: MatchPhase = 'lobby';
  private screen: Screen = 'lobby';
  private toastsEl: HTMLElement;
  private pauseEl: HTMLElement;
  private countdownEl: HTMLElement;
  private lockTarget: HTMLElement | null = null;
  private suppressPauseUntil = 0;

  constructor(root: HTMLElement = document.getElementById('ui-root')!, callbacks: UICallbacks = {}) {
    this.root = root;
    this.cb = callbacks;

    this.hud = new HudUI(root);
    this.lobby = new LobbyUI(root, callbacks);
    this.end = new EndScreenUI(root, {
      ...callbacks,
      onSpectate: () => {
        this.hud.show();
        callbacks.onSpectate?.();
      },
    });

    this.countdownEl = el('div', 'countdown');
    this.countdownEl.hidden = true;
    root.appendChild(this.countdownEl);

    this.pauseEl = el('div', 'pause ui-interactive');
    this.pauseEl.hidden = true;
    this.pauseEl.innerHTML = `
      <div class="pause__box" role="dialog" aria-modal="true" aria-labelledby="lr-pause-title">
        <button class="pause__resume" data-resume>
          <span class="pause__title" id="lr-pause-title">Click to resume</span>
          <span class="pause__note">The match keeps running while you're away.</span>
        </button>
        <dl class="keys">
          ${CONTROLS.map(([keys, what]) => `<div><dt>${keys.map((k) => `<span class="lr-key">${escapeHtml(k)}</span>`).join('')}</dt><dd>${escapeHtml(what)}</dd></div>`).join('')}
        </dl>
        <div class="pause__actions">
          <button class="lr-btn lr-btn--ghost lr-btn--sm" data-quit>Leave match</button>
        </div>
      </div>`;
    root.appendChild(this.pauseEl);
    q(this.pauseEl, '[data-resume]').addEventListener('click', () => this.resume());
    q(this.pauseEl, '[data-quit]').addEventListener('click', () => {
      this.hidePause();
      this.cb.onQuitToLobby?.();
    });

    this.toastsEl = el('div', 'toasts');
    this.toastsEl.setAttribute('aria-live', 'polite');
    root.appendChild(this.toastsEl);

    window.addEventListener('keydown', (e) => {
      if (!this.pauseEl.hidden && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        this.resume();
      }
      if (e.key === 'Tab' && this.phase === 'eliminated' && this.end.visible) {
        e.preventDefault();
        this.cb.onSpectateNext?.();
      }
    });

    this.setPhase('lobby');
  }

  /** Merge in callbacks after construction (e.g. once net/game modules exist). */
  setCallbacks(cb: UICallbacks): void {
    this.cb = { ...this.cb, ...cb };
    this.lobby.setCallbacks(cb);
    this.end.setCallbacks({ ...cb, onSpectate: () => {
      this.hud.show();
      this.cb.onSpectate?.();
    } });
  }

  get currentPhase(): MatchPhase {
    return this.phase;
  }

  /** Drive screens from the match phase. 'victory'/'eliminated' expect `showEnd()` too. */
  setPhase(phase: MatchPhase): void {
    this.phase = phase;
    switch (phase) {
      case 'lobby':
        this.setScreen('lobby');
        this.hud.reset();
        this.hideCountdown();
        break;
      case 'countdown':
      case 'playing':
        this.setScreen('match');
        if (phase === 'playing') this.hideCountdown();
        break;
      case 'victory':
      case 'eliminated':
        this.hideCountdown();
        this.hidePause();
        break;
    }
  }

  private setScreen(screen: Screen): void {
    this.screen = screen;
    if (screen === 'lobby') this.lobby.show();
    else this.lobby.hide();
    if (screen === 'match') this.hud.show();
    else if (screen !== 'end') this.hud.hide();
    if (screen !== 'end') this.end.hide();
    if (screen !== 'match') this.hidePause();
  }

  /** Big pre-match countdown. Call each second (5,4,3…), then setPhase('playing'). */
  showCountdown(seconds: number, label = 'Dropping into JKU campus'): void {
    this.countdownEl.hidden = false;
    const n = String(Math.max(0, Math.ceil(seconds)));
    const numEl = this.countdownEl.firstElementChild as HTMLElement | null;
    if (numEl?.textContent === n) return;
    this.countdownEl.innerHTML = `<div class="countdown__n">${n}</div><div class="countdown__label">${escapeHtml(label)}</div>`;
  }

  hideCountdown(): void {
    this.countdownEl.hidden = true;
  }

  showEnd(result: EndScreenResult): void {
    this.phase = result.victory ? 'victory' : 'eliminated';
    this.screen = 'end';
    this.hidePause();
    this.releasePointerLock();
    this.hud.hide();
    this.hud.setMapExpanded(false);
    // let the death/kill beat land on the HUD before the curtain
    window.setTimeout(() => this.end.show(result), result.victory ? 500 : 900);
  }

  // ───────────────────────────────────────────── toasts

  toast(msg: ToastMessage): void {
    const node = el('div', 'toast');
    node.dataset.tone = msg.tone;
    node.innerHTML = `<span class="toast__title">${escapeHtml(msg.title)}</span>${msg.body ? `<span class="toast__body">${escapeHtml(msg.body)}</span>` : ''}`;
    this.toastsEl.prepend(node);
    while (this.toastsEl.childElementCount > 4) this.toastsEl.lastElementChild?.remove();
    window.setTimeout(() => {
      node.classList.add('is-leaving');
      window.setTimeout(() => node.remove(), 280);
    }, msg.duration ?? 3200);
  }

  // ───────────────────────────────────────────── pointer lock & pause

  /**
   * Wires pointer lock to the game canvas: clicking the canvas during a match locks;
   * losing lock mid-match (Esc, alt-tab) opens the pause overlay.
   */
  bindPointerLock(target: HTMLElement): void {
    this.lockTarget = target;
    target.addEventListener('click', () => {
      if (this.screen === 'match' && document.pointerLockElement !== target) this.resume();
    });
    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === target;
      if (locked) this.hidePause();
      else if (this.screen === 'match' && this.phase === 'playing' && performance.now() > this.suppressPauseUntil) this.showPause();
    });
    document.addEventListener('pointerlockerror', () => {
      this.toast({ tone: 'warning', title: 'Mouse capture blocked', body: 'Click the game view to capture the mouse.' });
    });
  }

  /** Request pointer lock (must run inside a user gesture). */
  resume(): void {
    this.hidePause();
    const t = this.lockTarget;
    if (t && document.pointerLockElement !== t) {
      try {
        const p = t.requestPointerLock() as unknown as Promise<void> | undefined;
        p?.catch?.(() => undefined);
      } catch {
        /* touch devices / iframes without permission */
      }
    }
    this.cb.onResume?.();
  }

  /** Release lock without opening the pause overlay (end screen, Patch Deck, NPC chat). */
  releasePointerLock(): void {
    this.suppressPauseUntil = performance.now() + 400;
    if (document.pointerLockElement) document.exitPointerLock();
  }

  showPause(): void {
    this.pauseEl.hidden = false;
  }

  hidePause(): void {
    this.pauseEl.hidden = true;
  }

  get paused(): boolean {
    return !this.pauseEl.hidden;
  }
}

export { LobbyUI, HudUI, EndScreenUI };
export type { LobbyCallbacks, EndScreenCallbacks, EndScreenResult };
