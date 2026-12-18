import { toString as qrToString } from 'qrcode';
import type {
  AbilityId,
  ConnectionStatus,
  MatchDurationPreset,
  MatchSettings,
  RoomLobbyState,
  RoomCode,
} from '../shared/types';
import {
  ABILITIES,
  ABILITY_ORDER,
  DEFAULT_SETTINGS,
  MATCH_DURATION,
  MAX_PLAYERS,
  PALETTE,
  PLAYER_COLORS,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
} from '../shared/constants';
import { el, escapeHtml, q, safeStorage, setText, toggle } from './dom';

export interface LobbyProfile {
  callsign: string;
  ability: AbilityId;
}

export interface LobbyCallbacks {
  onCreateRoom?: (profile: LobbyProfile, settings: MatchSettings) => void;
  onJoinRoom?: (code: RoomCode, profile: LobbyProfile) => void;
  onLeaveRoom?: () => void;
  /** Host only. */
  onStartMatch?: (settings: MatchSettings) => void;
  onPlaySolo?: (profile: LobbyProfile, settings: MatchSettings) => void;
  /** Fired (debounced) when callsign or ability changes, so net can broadcast lobby_update. */
  onProfileChange?: (profile: LobbyProfile) => void;
  /** Host only: bot fill / duration changed. */
  onSettingsChange?: (settings: MatchSettings) => void;
}

const STORAGE_KEY = 'linz-royale.profile';

/** Short, scannable status chip text. Errors carry their detail in the alert line below. */
const STATUS_LABEL: Record<ConnectionStatus, string> = {
  offline: 'Offline',
  connecting: 'Connecting…',
  host: 'Live',
  connected: 'Live',
  reconnecting: 'Reconnecting…',
  error: 'Not connected',
};

const CROWN =
  '<svg class="roster__crown" viewBox="0 0 16 12" width="14" height="11" aria-label="Host"><path fill="currentColor" d="M1 3l3.6 3L8 1l3.4 5L15 3l-1.6 8H2.6z"/></svg>';

/** Reads `?room=XXXX` (or `#XXXX`) from the current URL. */
export function readRoomFromUrl(): RoomCode | null {
  try {
    const url = new URL(window.location.href);
    const raw = url.searchParams.get('room') ?? url.hash.replace(/^#/, '');
    const code = sanitizeCode(raw);
    return code.length === ROOM_CODE_LENGTH ? code : null;
  } catch {
    return null;
  }
}

export function sanitizeCode(raw: string | null | undefined): string {
  return (raw ?? '')
    .toUpperCase()
    .split('')
    .filter((c) => ROOM_CODE_ALPHABET.includes(c))
    .join('')
    .slice(0, ROOM_CODE_LENGTH);
}

export function buildJoinUrl(code: RoomCode): string {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', code);
  return url.toString();
}

/**
 * Pre-match screen: one card over the live campus flyover.
 * Home view → Play solo / Host / Join. Room view → QR ticket, roster, host controls.
 * Pure view: it never talks to the network itself — callbacks out, `setRoom`/`setStatus` in.
 */
export class LobbyUI {
  readonly root: HTMLElement;
  /** Room code from `?room=` on first load (opens straight into the room view). */
  readonly initialRoomCode: RoomCode | null;

  private cb: LobbyCallbacks;
  private profile: LobbyProfile;
  private settings: MatchSettings;
  private room: RoomLobbyState | null = null;
  private localId: string | null = null;
  /** Code we are trying to join before the network has reported a room. */
  private pendingCode: RoomCode | null;
  private status: ConnectionStatus = 'offline';
  private profileTimer = 0;
  private launchTimer = 0;
  private qrFor = '';

  // refs
  private card!: HTMLElement;
  private callsignInput!: HTMLInputElement;
  private pickerEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private joinInput!: HTMLInputElement;
  private joinBtn!: HTMLButtonElement;
  private hostBtn!: HTMLButtonElement;
  private soloBtn!: HTMLButtonElement;
  private ticketEl!: HTMLElement;
  private rosterEl!: HTMLOListElement;
  private rosterCount!: HTMLElement;
  private settingsEl!: HTMLElement;
  private botsOut!: HTMLOutputElement;
  private durationSeg!: HTMLElement;
  private primaryBtn!: HTMLButtonElement;
  private leaveBtn!: HTMLButtonElement;

  constructor(parent: HTMLElement, callbacks: LobbyCallbacks = {}) {
    this.cb = callbacks;
    this.initialRoomCode = readRoomFromUrl();
    this.pendingCode = this.initialRoomCode;
    // main.ts auto-joins an invite on load, so start in the connecting state.
    if (this.initialRoomCode) this.status = 'connecting';
    this.profile = this.loadProfile();
    this.settings = { duration: DEFAULT_SETTINGS.duration, botFill: DEFAULT_SETTINGS.botFill, seed: Math.floor(Math.random() * 2 ** 31) };

    this.root = el('section', 'lobby ui-interactive');
    this.root.setAttribute('aria-label', 'Match lobby');
    this.root.innerHTML = this.template();
    parent.appendChild(this.root);
    this.bind();
    if (this.initialRoomCode) this.joinInput.value = this.initialRoomCode;
    this.renderPicker();
    this.applyAccent();
    this.renderRoom();
    this.setStatus(this.status);
  }

  setCallbacks(cb: LobbyCallbacks): void {
    this.cb = { ...this.cb, ...cb };
  }

  show(): void {
    this.root.hidden = false;
    this.endLaunch();
  }

  hide(): void {
    this.root.hidden = true;
    this.endLaunch();
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  getProfile(): LobbyProfile {
    return { ...this.profile, callsign: this.profile.callsign || this.fallbackCallsign() };
  }

  getSettings(): MatchSettings {
    return { ...this.settings };
  }

  /** Pass the current room (or null when not in one) and the local player's id. */
  setRoom(room: RoomLobbyState | null, localPlayerId?: string): void {
    this.room = room;
    if (localPlayerId) this.localId = localPlayerId;
    if (room) {
      this.settings = { ...room.settings };
      this.status = room.status;
      this.pendingCode = null;
    } else {
      this.pendingCode = null;
      if (this.status !== 'error') this.status = 'offline';
    }
    this.renderRoom();
    this.setStatus(room?.status ?? this.status, room?.error);
  }

  setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status;
    this.statusEl.dataset.status = status;
    const transport = this.room?.transport === 'local-sse' ? ' · LAN' : this.room?.transport === 'peerjs' ? ' · WebRTC' : '';
    setText(this.statusEl, STATUS_LABEL[status] + (status === 'host' || status === 'connected' ? transport : ''));
    this.statusEl.hidden = status === 'offline' && !this.inRoomView();
    this.setError(status === 'error' ? friendlyError(detail) : null);
    this.renderActions();
  }

  setError(message: string | null): void {
    this.errorEl.hidden = !message;
    if (message) this.errorEl.textContent = message;
  }

  destroy(): void {
    window.clearTimeout(this.profileTimer);
    window.clearTimeout(this.launchTimer);
    this.root.remove();
  }

  // ───────────────────────────────────────────── template

  private template(): string {
    return `
      <div class="lobby__card" data-view="home">
        <header class="lb-head">
          <div class="lb-brand">
            <h1 class="lb-mark" aria-label="Linz Royale">Linz<span class="lb-mark__sep" aria-hidden="true">//</span>Royale</h1>
            <p class="lb-sub">JKU Campus · Battle Royale</p>
          </div>
          <span class="lr-status" role="status" aria-live="polite"></span>
        </header>

        <div class="lb-profile">
          <label class="lb-field">
            <span class="lb-label">Callsign</span>
            <input id="lr-callsign" class="lr-input" maxlength="16" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(this.fallbackCallsign())}" />
          </label>
          <div class="lb-field">
            <span class="lb-label" id="lr-class-label">Pick your ability</span>
            <div class="picker" role="radiogroup" aria-labelledby="lr-class-label"></div>
          </div>
        </div>

        <div class="lobby__error" role="alert" hidden></div>

        <div class="lb-home">
          <button class="lr-btn lr-btn--primary lr-btn--xl" data-solo>
            <span class="lr-btn__label">Play solo + bots</span>
          </button>
          <div class="lb-home__row">
            <button class="lr-btn" data-host>Host room (QR)</button>
            <div class="lb-join">
              <input class="lr-input lb-join__input" data-join-input maxlength="${ROOM_CODE_LENGTH}" placeholder="CODE" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Room code" />
              <button class="lr-btn" data-join>Join</button>
            </div>
          </div>
        </div>

        <div class="lb-ticket" aria-label="Room invite"></div>

        <div class="lb-players">
          <div class="lb-players__head"><span class="lb-label">Players</span><span class="lb-count"></span></div>
          <ol class="roster" aria-label="Players"></ol>
          <div class="settings-grid">
            <div class="lb-setting">
              <span class="lb-label">Bots</span>
              <div class="lr-stepper">
                <button data-bots="-1" aria-label="Fewer bots">−</button>
                <output data-bots-out>0</output>
                <button data-bots="1" aria-label="More bots">+</button>
              </div>
            </div>
            <div class="lb-setting">
              <span class="lb-label">Round</span>
              <div class="lr-seg" data-duration>
                <button data-d="demo">4m Demo</button>
                <button data-d="standard">8m Full</button>
              </div>
            </div>
          </div>
        </div>

        <div class="lb-room-actions">
          <button class="lr-btn lr-btn--ghost" data-leave>Leave room</button>
          <button class="lr-btn lr-btn--primary lr-btn--xl" data-primary></button>
        </div>
      </div>
    `;
  }

  private bind(): void {
    const r = this.root;
    this.card = q(r, '.lobby__card');
    this.callsignInput = q<HTMLInputElement>(r, '#lr-callsign');
    this.pickerEl = q(r, '.picker');
    this.statusEl = q(r, '.lr-status');
    this.errorEl = q(r, '.lobby__error');
    this.joinInput = q<HTMLInputElement>(r, '[data-join-input]');
    this.joinBtn = q<HTMLButtonElement>(r, '[data-join]');
    this.hostBtn = q<HTMLButtonElement>(r, '[data-host]');
    this.soloBtn = q<HTMLButtonElement>(r, '[data-solo]');
    this.ticketEl = q(r, '.lb-ticket');
    this.rosterEl = q<HTMLOListElement>(r, '.roster');
    this.rosterCount = q(r, '.lb-count');
    this.settingsEl = q(r, '.settings-grid');
    this.botsOut = q<HTMLOutputElement>(r, '[data-bots-out]');
    this.durationSeg = q(r, '[data-duration]');
    this.primaryBtn = q<HTMLButtonElement>(r, '[data-primary]');
    this.leaveBtn = q<HTMLButtonElement>(r, '[data-leave]');

    this.callsignInput.value = this.profile.callsign;
    this.callsignInput.addEventListener('input', () => {
      this.profile.callsign = this.callsignInput.value.replace(/[^\w\-. ]/g, '').slice(0, 16);
      if (this.callsignInput.value !== this.profile.callsign) this.callsignInput.value = this.profile.callsign;
      this.profileChanged();
      this.renderRoster();
    });

    // keep game hotkeys from firing while typing
    for (const input of [this.callsignInput, this.joinInput]) {
      input.addEventListener('keydown', (e) => e.stopPropagation());
    }

    this.pickerEl.addEventListener('click', (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>('[data-ability]');
      if (card) this.selectAbility(card.dataset.ability as AbilityId);
    });
    this.pickerEl.addEventListener('keydown', (e) => {
      const i = ABILITY_ORDER.indexOf(this.profile.ability);
      const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const next = ABILITY_ORDER[(i + d + ABILITY_ORDER.length) % ABILITY_ORDER.length];
      this.selectAbility(next);
      this.pickerEl.querySelector<HTMLElement>(`[data-ability="${next}"]`)?.focus();
    });

    this.joinInput.addEventListener('input', () => {
      const v = sanitizeCode(this.joinInput.value);
      if (v !== this.joinInput.value) this.joinInput.value = v;
      if (this.status === 'error' && !this.room) this.setStatus('offline');
      this.renderActions();
    });
    this.joinInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.doJoin();
    });
    this.joinBtn.addEventListener('click', () => this.doJoin());

    this.hostBtn.addEventListener('click', () => {
      this.saveProfile();
      this.cb.onCreateRoom?.(this.getProfile(), this.getSettings());
    });

    this.soloBtn.addEventListener('click', () => {
      if (this.soloBtn.classList.contains('is-launching')) return;
      this.saveProfile();
      this.beginLaunch();
      this.cb.onPlaySolo?.(this.getProfile(), this.getSettings());
    });

    this.settingsEl.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('button');
      if (!b || !this.canEditSettings()) return;
      if (b.dataset.bots) {
        const humans = this.room?.players.filter((p) => !p.isBot).length ?? 1;
        const max = MAX_PLAYERS - humans;
        this.settings.botFill = Math.max(0, Math.min(max, this.settings.botFill + Number(b.dataset.bots)));
      } else if (b.dataset.d) {
        this.settings.duration = b.dataset.d as MatchDurationPreset;
      }
      this.renderSettings();
      this.renderRoster();
      this.renderActions();
      this.cb.onSettingsChange?.(this.getSettings());
    });

    this.primaryBtn.addEventListener('click', () => {
      const room = this.room;
      if (room && this.isHost() && room.status !== 'error') {
        this.cb.onStartMatch?.(this.getSettings());
      } else if (room && this.status === 'error') {
        // retry the same intent
        if (room.hostId && room.hostId === this.localId) this.cb.onCreateRoom?.(this.getProfile(), this.getSettings());
        else this.cb.onJoinRoom?.(room.code, this.getProfile());
      } else if (!room && this.pendingCode) {
        this.cb.onJoinRoom?.(this.pendingCode, this.getProfile());
      }
    });
    this.leaveBtn.addEventListener('click', () => {
      if (this.room) this.cb.onLeaveRoom?.();
      else {
        // cancel a pending invite join that never produced a room
        this.pendingCode = null;
        this.setStatus('offline');
        this.renderRoom();
      }
    });
  }

  // ───────────────────────────────────────────── ability picker

  private renderPicker(): void {
    this.pickerEl.innerHTML = ABILITY_ORDER.map((id) => {
      const a = ABILITIES[id];
      return `
        <button class="picker__card" role="radio" data-ability="${id}" style="--accent:${PALETTE[a.accent]}" title="${escapeHtml(a.description)}">
          <span class="picker__name">${escapeHtml(a.name)}</span>
          <span class="picker__role">${escapeHtml(a.role)}</span>
          <span class="picker__tag">${escapeHtml(a.tagline)}</span>
        </button>`;
    }).join('');
    this.syncPicker();
  }

  private syncPicker(): void {
    for (const card of this.pickerEl.querySelectorAll<HTMLElement>('[data-ability]')) {
      const on = card.dataset.ability === this.profile.ability;
      card.setAttribute('aria-checked', String(on));
      card.tabIndex = on ? 0 : -1;
    }
  }

  private selectAbility(id: AbilityId): void {
    if (id === this.profile.ability) return;
    this.profile.ability = id;
    this.syncPicker();
    this.applyAccent();
    this.profileChanged();
    this.renderRoster();
  }

  private applyAccent(): void {
    this.root.style.setProperty('--accent', PALETTE[ABILITIES[this.profile.ability].accent]);
  }

  // ───────────────────────────────────────────── solo launch feedback

  /** The drop button stays in its pending state until the lobby actually hides. */
  private beginLaunch(): void {
    this.soloBtn.classList.add('is-launching');
    setText(q(this.soloBtn, '.lr-btn__label'), 'Dropping in…');
    window.clearTimeout(this.launchTimer);
    this.launchTimer = window.setTimeout(() => this.endLaunch(), 8000);
  }

  private endLaunch(): void {
    window.clearTimeout(this.launchTimer);
    if (!this.soloBtn?.classList.contains('is-launching')) return;
    this.soloBtn.classList.remove('is-launching');
    setText(q(this.soloBtn, '.lr-btn__label'), 'Play solo + bots');
  }

  // ───────────────────────────────────────────── room panel

  private isHost(): boolean {
    return !!this.room && !!this.localId && this.room.hostId === this.localId;
  }

  private canEditSettings(): boolean {
    return !this.room || this.isHost();
  }

  private inRoomView(): boolean {
    return !!this.room || !!this.pendingCode;
  }

  private doJoin(): void {
    const code = sanitizeCode(this.joinInput.value);
    if (code.length !== ROOM_CODE_LENGTH) {
      this.setError(`Room codes have ${ROOM_CODE_LENGTH} letters. Check the host's screen.`);
      this.joinInput.focus();
      return;
    }
    this.setError(null);
    this.saveProfile();
    this.pendingCode = code;
    this.status = 'connecting';
    this.renderRoom();
    this.setStatus('connecting');
    this.cb.onJoinRoom?.(code, this.getProfile());
  }

  private renderRoom(): void {
    const view = this.inRoomView() ? 'room' : 'home';
    if (this.card.dataset.view !== view) this.card.dataset.view = view;
    toggle(this.card, 'is-host', this.isHost());
    this.renderTicket();
    this.renderRoster();
    this.renderSettings();
    this.renderActions();
  }

  private renderTicket(): void {
    const code = this.room?.code ?? this.pendingCode;
    if (!code) {
      this.qrFor = '';
      this.ticketEl.innerHTML = '';
      return;
    }
    // Guests don't need a QR of a room they're already in, but sharing onward is handy — keep it.
    const url = this.room?.joinUrl || buildJoinUrl(code);
    if (this.qrFor === url) return;
    this.qrFor = url;
    this.ticketEl.innerHTML = `
      <div class="ticket">
        <div class="ticket__qr" aria-hidden="true"><span class="ticket__qr-empty">…</span></div>
        <div class="ticket__meta">
          <span class="lb-label">Room code</span>
          <div class="ticket__code" aria-label="Room code ${code.split('').join(' ')}">${escapeHtml(code)}</div>
          <p class="ticket__hint ticket__hint--host">Scan with a phone camera, or type the code into Join room.</p>
          <p class="ticket__hint ticket__hint--guest">Share the code so friends can join this room.</p>
          <button class="lr-btn lr-btn--ghost lr-btn--sm ticket__copy">Copy link</button>
        </div>
      </div>`;
    const copyBtn = q<HTMLButtonElement>(this.ticketEl, '.ticket__copy');
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
        copyBtn.dataset.copied = 'true';
        copyBtn.textContent = 'Link copied';
      } catch {
        copyBtn.textContent = url.replace(/^https?:\/\//, '');
      }
      window.setTimeout(() => {
        copyBtn.dataset.copied = 'false';
        copyBtn.textContent = 'Copy link';
      }, 1800);
    });
    const qrSlot = q(this.ticketEl, '.ticket__qr');
    qrToString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0E1115', light: '#00000000' } })
      .then((svg) => {
        if (this.qrFor === url) qrSlot.innerHTML = svg;
      })
      .catch(() => {
        qrSlot.innerHTML = `<span class="ticket__qr-empty">Use the code</span>`;
      });
  }

  private renderRoster(): void {
    const room = this.room;
    const players = room?.players ?? [];
    const rows: string[] = [];
    for (const p of players) {
      if (p.isBot) continue;
      const ability = ABILITIES[p.ability];
      const you = p.id === this.localId;
      const name = you ? this.getProfile().callsign : p.callsign;
      const ping = p.isHost ? '' : p.ping != null ? `${Math.round(p.ping)} ms` : '';
      rows.push(`<li class="${you ? 'is-you' : ''}">
        <span class="roster__swatch" style="--c:${PLAYER_COLORS[p.colorIndex % PLAYER_COLORS.length]}"></span>
        <span class="roster__name">${escapeHtml(name)}${you ? '<small>you</small>' : ''}${p.isHost ? CROWN : ''}</span>
        <span class="roster__ability" style="--a:${PALETTE[ability.accent]}">${escapeHtml(ability.name)}</span>
        <span class="roster__ping">${ping}</span>
      </li>`);
    }
    const humans = rows.length;
    if (!humans) {
      rows.push(`<li class="is-empty"><span class="roster__swatch"></span><span class="roster__name">${this.status === 'error' ? 'Not connected to the host' : 'Waiting for the host…'}</span></li>`);
    }
    const bots = Math.max(0, Math.min(this.settings.botFill, MAX_PLAYERS - Math.max(1, humans)));
    if (bots > 0) {
      rows.push(`<li class="is-bot"><span class="roster__swatch"></span><span class="roster__name">${bots} ${bots === 1 ? 'bot fills' : 'bots fill'} the lobby</span></li>`);
    }
    this.rosterEl.innerHTML = rows.join('');
    setText(this.rosterCount, `${humans + bots} / ${MAX_PLAYERS}`);
  }

  private renderSettings(): void {
    const editable = this.canEditSettings();
    setText(this.botsOut, this.settings.botFill);
    for (const b of this.settingsEl.querySelectorAll<HTMLButtonElement>('button')) b.disabled = !editable;
    for (const b of this.durationSeg.querySelectorAll<HTMLButtonElement>('[data-d]')) {
      b.setAttribute('aria-pressed', String(b.dataset.d === this.settings.duration));
    }
    toggle(this.settingsEl, 'is-readonly', !editable);
    this.settingsEl.title = editable ? '' : 'The host sets bots and round length';
  }

  private renderActions(): void {
    if (!this.primaryBtn) return;
    const room = this.room;
    const busy = this.status === 'connecting' || this.status === 'reconnecting';
    const failed = this.status === 'error';

    // home
    this.hostBtn.disabled = busy;
    this.hostBtn.textContent = busy && !this.inRoomView() ? 'Opening room…' : 'Host room (QR)';
    this.joinBtn.disabled = busy || sanitizeCode(this.joinInput?.value).length !== ROOM_CODE_LENGTH;

    // room
    this.leaveBtn.textContent = room ? 'Leave room' : 'Cancel';
    if (failed) {
      this.primaryBtn.innerHTML = 'Try again';
      this.primaryBtn.disabled = false;
    } else if (room && this.isHost()) {
      const humans = room.players.filter((p) => !p.isBot).length;
      const bots = Math.min(this.settings.botFill, MAX_PLAYERS - humans);
      this.primaryBtn.innerHTML = `Start match <span class="lr-btn__sub">${humans + bots} on campus · ${MATCH_DURATION[this.settings.duration] / 60} min</span>`;
      this.primaryBtn.disabled = busy && room.status !== 'host';
    } else if (room && room.hostId && room.players.some((p) => p.id === this.localId)) {
      this.primaryBtn.innerHTML = `You're in <span class="lr-btn__sub">the host starts the match</span>`;
      this.primaryBtn.disabled = true;
    } else if (room && this.status === 'connected') {
      this.primaryBtn.innerHTML = 'Waiting for the host…';
      this.primaryBtn.disabled = true;
    } else {
      this.primaryBtn.innerHTML = `Joining ${escapeHtml(room?.code ?? this.pendingCode ?? '')}…`;
      this.primaryBtn.disabled = true;
    }
    toggle(this.primaryBtn, 'is-waiting', this.primaryBtn.disabled);
  }

  // ───────────────────────────────────────────── profile persistence

  private profileChanged(): void {
    window.clearTimeout(this.profileTimer);
    this.profileTimer = window.setTimeout(() => {
      this.saveProfile();
      this.cb.onProfileChange?.(this.getProfile());
    }, 220);
  }

  private fallbackCallsign(): string {
    const store = safeStorage();
    let tag = store?.getItem(`${STORAGE_KEY}.tag`);
    if (!tag) {
      tag = String(Math.floor(100 + Math.random() * 900));
      store?.setItem(`${STORAGE_KEY}.tag`, tag);
    }
    return `dev_${tag}`;
  }

  private loadProfile(): LobbyProfile {
    const fallback: LobbyProfile = { callsign: '', ability: 'swarm' };
    try {
      const raw = safeStorage()?.getItem(STORAGE_KEY);
      if (!raw) return fallback;
      const p = JSON.parse(raw) as Partial<LobbyProfile>;
      return {
        callsign: typeof p.callsign === 'string' ? p.callsign.slice(0, 16) : '',
        ability: p.ability && p.ability in ABILITIES ? p.ability : 'swarm',
      };
    } catch {
      return fallback;
    }
  }

  private saveProfile(): void {
    try {
      safeStorage()?.setItem(STORAGE_KEY, JSON.stringify(this.profile));
    } catch {
      /* private mode */
    }
  }
}

/** Turns transport errors into one sentence that says what to do next. */
function friendlyError(detail?: string): string {
  const d = (detail ?? '').toLowerCase();
  if (d.includes('could not connect to peer') || d.includes('peer-unavailable') || d.includes('unavailable-id')) {
    return 'No room with that code is open. Check the code on the host screen.';
  }
  if (d.includes('network') || d.includes('server') || d.includes('signal')) {
    return 'The matchmaking server is unreachable. Check the Wi-Fi, then try again.';
  }
  return detail ? `Connection failed: ${detail}` : 'Connection failed. Check the code and try again.';
}
