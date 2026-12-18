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
import { el, escapeHtml, highlightPatch, q, safeStorage, setText, toggle } from './dom';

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

type Tab = 'host' | 'join';

const STORAGE_KEY = 'linz-royale.profile';
const STATUS_LABEL: Record<ConnectionStatus, string> = {
  offline: 'Offline · solo ready',
  connecting: 'Connecting…',
  host: 'Hosting · P2P open',
  connected: 'Connected to host',
  reconnecting: 'Reconnecting…',
  error: 'Connection failed',
};

const prefersReducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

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
 * Pre-match screen over the live campus flyover.
 * Pure view: it never talks to the network itself — callbacks out, `setRoom`/`setStatus` in.
 */
export class LobbyUI {
  readonly root: HTMLElement;
  /** Room code from `?room=` on first load (auto-selects the Join tab). */
  readonly initialRoomCode: RoomCode | null;

  private cb: LobbyCallbacks;
  private profile: LobbyProfile;
  private settings: MatchSettings;
  private room: RoomLobbyState | null = null;
  private localId: string | null = null;
  private tab: Tab;
  private status: ConnectionStatus = 'offline';
  private typingTimer = 0;
  private profileTimer = 0;
  private qrFor = '';

  // refs
  private callsignInput!: HTMLInputElement;
  private pickerEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private codeEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private tabsEl!: HTMLElement;
  private hostPane!: HTMLElement;
  private joinPane!: HTMLElement;
  private joinInput!: HTMLInputElement;
  private ticketSlot!: HTMLElement;
  private rosterEl!: HTMLOListElement;
  private settingsEl!: HTMLElement;
  private botsOut!: HTMLOutputElement;
  private durationSeg!: HTMLElement;
  private primaryBtn!: HTMLButtonElement;
  private soloBtn!: HTMLButtonElement;
  private leaveBtn!: HTMLButtonElement;
  private errorEl!: HTMLElement;

  constructor(parent: HTMLElement, callbacks: LobbyCallbacks = {}) {
    this.cb = callbacks;
    this.initialRoomCode = readRoomFromUrl();
    this.tab = this.initialRoomCode ? 'join' : 'host';
    this.profile = this.loadProfile();
    this.settings = { duration: DEFAULT_SETTINGS.duration, botFill: DEFAULT_SETTINGS.botFill, seed: Math.floor(Math.random() * 2 ** 31) };

    this.root = el('section', `lobby ui-interactive${this.initialRoomCode ? ' has-invite' : ''}`);
    this.root.setAttribute('aria-label', 'Match lobby');
    this.root.innerHTML = this.template();
    parent.appendChild(this.root);
    this.bind();
    if (this.initialRoomCode) this.joinInput.value = this.initialRoomCode;
    this.renderPicker();
    this.renderDetail(false);
    this.renderRoom();
    this.setStatus('offline');
  }

  setCallbacks(cb: LobbyCallbacks): void {
    this.cb = { ...this.cb, ...cb };
  }

  show(): void {
    this.root.hidden = false;
  }

  hide(): void {
    this.root.hidden = true;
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
      this.tab = this.isHost() ? 'host' : 'join';
    }
    this.renderRoom();
    this.setStatus(room?.status ?? this.status, room?.error);
  }

  setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status;
    this.statusEl.dataset.status = status;
    const transport = this.room?.transport === 'local-sse' ? ' · LAN relay' : this.room?.transport === 'peerjs' ? ' · WebRTC' : '';
    setText(this.statusEl, STATUS_LABEL[status] + (status === 'host' || status === 'connected' ? transport : ''));
    this.setError(status === 'error' ? detail ?? 'Could not reach the room. Check the code or try again.' : null);
    this.renderActions();
  }

  setError(message: string | null): void {
    this.errorEl.hidden = !message;
    if (message) this.errorEl.textContent = message;
  }

  destroy(): void {
    window.clearTimeout(this.typingTimer);
    window.clearTimeout(this.profileTimer);
    this.root.remove();
  }

  // ───────────────────────────────────────────── template

  private template(): string {
    const controls: Array<[string, string]> = [
      ['WASD', 'Move'],
      ['Shift', 'Sprint'],
      ['Ctrl', 'Slide'],
      ['Q', 'Ability'],
      ['C', 'Patch deck'],
      ['E', 'Hack / loot'],
      ['V', '1st / 3rd'],
    ];
    return `
      <div class="lobby__left">
        <header class="lobby__brand">
          <div class="lobby__eyebrow"><span>JKU Linz</span><span>Science Park</span><span>48.336° N 14.320° E</span></div>
          <h1 class="lobby__title">Linz<em>://</em><br/>Royale</h1>
          <p class="lobby__lede">Eight programmers. One campus. Eight minutes before the network goes dark.
          Loot the Science Park, hack the city, patch your ability while you fight. Last process running wins.</p>
        </header>

        <div class="lobby__field">
          <div class="lobby__field-row">
            <label class="lr-label" for="lr-callsign">Callsign</label>
            <span class="lr-mono lobby__hint">shown in the kill feed</span>
          </div>
          <input id="lr-callsign" class="lr-input" maxlength="16" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(this.fallbackCallsign())}" />
        </div>

        <div class="lobby__field">
          <div class="lobby__field-row">
            <span class="lr-label" id="lr-class-label">Ability</span>
            <span class="lr-mono lobby__hint">[Q] in match · patch it live with [C]</span>
          </div>
          <div class="picker" role="radiogroup" aria-labelledby="lr-class-label"></div>
        </div>

        <div class="ability-detail">
          <div class="ability-detail__copy"></div>
          <div>
            <pre class="code" aria-label="Starter patch"></pre>
          </div>
        </div>

        <div class="lobby__controls">
          ${controls.map(([k, v]) => `<span>${k.split(' ').map((p) => `<span class="lr-key">${p}</span>`).join('')}${v}</span>`).join('')}
        </div>
      </div>

      <aside class="lobby__right" aria-label="Room">
        <div class="lobby__footer" style="padding:0">
          <span class="lr-label">Room</span>
          <span class="lr-status" role="status" aria-live="polite"></span>
        </div>

        <div class="room-tabs" role="tablist">
          <button role="tab" data-tab="host">Host</button>
          <button role="tab" data-tab="join">Join</button>
        </div>

        <div class="lobby__error" role="alert" hidden></div>

        <div data-pane="host">
          <div class="ticket-slot"></div>
        </div>
        <div data-pane="join">
          <div class="join-row">
            <input class="lr-input" data-join-input maxlength="${ROOM_CODE_LENGTH}" placeholder="CODE" autocomplete="off" spellcheck="false" inputmode="text" aria-label="Room code" />
          </div>
        </div>

        <ol class="roster" aria-label="Players"></ol>

        <div class="settings-grid">
          <span class="lr-label">Bot fill</span>
          <div class="lr-stepper">
            <button data-bots="-1" aria-label="Fewer bots">−</button>
            <output data-bots-out>0</output>
            <button data-bots="1" aria-label="More bots">+</button>
          </div>
          <span class="lr-label">Match length</span>
          <div class="lr-seg" data-duration>
            <button data-d="demo">4 min · Demo</button>
            <button data-d="standard">8 min</button>
          </div>
        </div>

        <div class="lobby__actions">
          <button class="lr-btn lr-btn--primary" data-primary></button>
          <button class="lr-btn" data-solo>Play solo + bots</button>
          <button class="lr-btn lr-btn--ghost" data-leave hidden>Leave room</button>
        </div>
      </aside>
    `;
  }

  private bind(): void {
    const r = this.root;
    this.callsignInput = q<HTMLInputElement>(r, '#lr-callsign');
    this.pickerEl = q(r, '.picker');
    this.detailEl = q(r, '.ability-detail__copy');
    this.codeEl = q(r, '.code');
    this.statusEl = q(r, '.lr-status');
    this.tabsEl = q(r, '.room-tabs');
    this.hostPane = q(r, '[data-pane="host"]');
    this.joinPane = q(r, '[data-pane="join"]');
    this.joinInput = q<HTMLInputElement>(r, '[data-join-input]');
    this.ticketSlot = q(r, '.ticket-slot');
    this.rosterEl = q<HTMLOListElement>(r, '.roster');
    this.settingsEl = q(r, '.settings-grid');
    this.botsOut = q<HTMLOutputElement>(r, '[data-bots-out]');
    this.durationSeg = q(r, '[data-duration]');
    this.primaryBtn = q<HTMLButtonElement>(r, '[data-primary]');
    this.soloBtn = q<HTMLButtonElement>(r, '[data-solo]');
    this.leaveBtn = q<HTMLButtonElement>(r, '[data-leave]');
    this.errorEl = q(r, '.lobby__error');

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

    this.tabsEl.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]');
      if (!t || this.room) return;
      this.tab = t.dataset.tab as Tab;
      this.renderRoom();
      if (this.tab === 'join') this.joinInput.focus();
    });

    this.joinInput.addEventListener('input', () => {
      const v = sanitizeCode(this.joinInput.value);
      if (v !== this.joinInput.value) this.joinInput.value = v;
      this.renderActions();
    });
    this.joinInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.doJoin();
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
      this.cb.onSettingsChange?.(this.getSettings());
    });

    this.primaryBtn.addEventListener('click', () => {
      if (this.room && this.isHost()) this.cb.onStartMatch?.(this.getSettings());
      else if (!this.room && this.tab === 'host') {
        this.saveProfile();
        this.cb.onCreateRoom?.(this.getProfile(), this.getSettings());
      } else if (!this.room && this.tab === 'join') this.doJoin();
    });
    this.soloBtn.addEventListener('click', () => {
      this.saveProfile();
      this.cb.onPlaySolo?.(this.getProfile(), this.getSettings());
    });
    this.leaveBtn.addEventListener('click', () => this.cb.onLeaveRoom?.());
  }

  // ───────────────────────────────────────────── ability picker

  private renderPicker(): void {
    this.pickerEl.innerHTML = ABILITY_ORDER.map((id) => {
      const a = ABILITIES[id];
      return `
        <button class="picker__card" role="radio" data-ability="${id}" style="--accent:${PALETTE[a.accent]}">
          <span class="picker__glyph">${a.glyph}</span>
          <span class="picker__name">${a.name}</span>
          <span class="picker__role">${a.role}</span>
          <span class="picker__cd">cd ${a.cooldown}s${a.charges > 1 ? ` · ×${a.charges}` : ''}</span>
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
    this.renderDetail(true);
    this.profileChanged();
    this.renderRoster();
  }

  private renderDetail(animate: boolean): void {
    const a = ABILITIES[this.profile.ability];
    const accent = PALETTE[a.accent];
    this.root.style.setProperty('--accent', accent);
    this.detailEl.innerHTML = `
      <h3>${escapeHtml(a.tagline)}</h3>
      <p>${escapeHtml(a.description)}</p>
      <dl class="ability-detail__stats">
        <dt>Cooldown</dt><dd>${a.cooldown}s${a.charges > 1 ? ` · ${a.charges} charges` : ''}</dd>
        <dt>Duration</dt><dd>${a.duration}s</dd>
        ${a.params.map((p) => `<dt>${escapeHtml(p.label)}</dt><dd>${p.value}${p.unit ? ` ${p.unit}` : ''} <span class="lr-mono" style="color:var(--paper-faint)">${p.min}–${p.max}</span></dd>`).join('')}
      </dl>
      <div class="ability-detail__hooks">${a.hooks.map((h) => `<span class="hook-chip">${h}</span>`).join('')}</div>`;

    window.clearTimeout(this.typingTimer);
    const src = a.starterPatch;
    if (!animate || prefersReducedMotion()) {
      this.codeEl.innerHTML = highlightPatch(src);
      return;
    }
    // "Loadout as code": the starter patch types itself in, ~240ms total, so switching stays snappy.
    let n = 0;
    const step = Math.max(4, Math.ceil(src.length / 14));
    const tick = () => {
      n = Math.min(src.length, n + step);
      this.codeEl.innerHTML = highlightPatch(src.slice(0, n)) + (n < src.length ? '<span class="c-caret"></span>' : '');
      if (n < src.length) this.typingTimer = window.setTimeout(tick, 16);
    };
    tick();
  }

  // ───────────────────────────────────────────── room panel

  private isHost(): boolean {
    return !!this.room && !!this.localId && this.room.hostId === this.localId;
  }

  private canEditSettings(): boolean {
    return !this.room || this.isHost();
  }

  private doJoin(): void {
    const code = sanitizeCode(this.joinInput.value);
    if (code.length !== ROOM_CODE_LENGTH) {
      this.setError(`Room codes are ${ROOM_CODE_LENGTH} letters — check the host's screen.`);
      this.joinInput.focus();
      return;
    }
    this.setError(null);
    this.saveProfile();
    this.cb.onJoinRoom?.(code, this.getProfile());
  }

  private renderRoom(): void {
    for (const b of this.tabsEl.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
      b.setAttribute('aria-selected', String(b.dataset.tab === this.tab));
      b.disabled = !!this.room && b.dataset.tab !== this.tab;
    }
    this.hostPane.hidden = this.tab !== 'host' && !this.room;
    this.joinPane.hidden = this.tab !== 'join' || !!this.room;
    if (this.room) this.hostPane.hidden = false;
    // Before joining, the roster and match settings belong to the host — hide them on the Join tab.
    const joining = !this.room && this.tab === 'join';
    this.rosterEl.hidden = joining;
    this.settingsEl.hidden = joining;
    this.renderTicket();
    this.renderRoster();
    this.renderSettings();
    this.renderActions();
  }

  private renderTicket(): void {
    if (!this.room) {
      this.qrFor = '';
      this.ticketSlot.innerHTML =
        this.tab === 'host'
          ? `<p class="lr-mono" style="margin:0;color:var(--paper-dim)">Open a room and everyone in the hall scans one code. Phones and laptops join over peer-to-peer WebRTC — no accounts.</p>`
          : '';
      return;
    }
    const { code, joinUrl } = this.room;
    const url = joinUrl || buildJoinUrl(code);
    if (this.qrFor === url) return;
    this.qrFor = url;
    this.ticketSlot.innerHTML = `
      <div class="ticket" role="group" aria-label="Join ticket for room ${code}">
        <div class="ticket__main">
          <div class="ticket__line"><b>1</b><b>2</b><span>JKU · Universität</span></div>
          <div class="ticket__code" aria-label="Room code">${code}</div>
          <div class="ticket__route">Scan or open link · max ${MAX_PLAYERS} players</div>
          <div class="ticket__link"><code>${escapeHtml(url.replace(/^https?:\/\//, ''))}</code><button class="ticket__copy">Copy</button></div>
        </div>
        <div class="ticket__qr"><span class="ticket__qr-empty">rendering…</span></div>
      </div>`;
    const copyBtn = q<HTMLButtonElement>(this.ticketSlot, '.ticket__copy');
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
        copyBtn.dataset.copied = 'true';
        copyBtn.textContent = 'Copied';
      } catch {
        copyBtn.textContent = 'Select ↑';
      }
      window.setTimeout(() => {
        copyBtn.dataset.copied = 'false';
        copyBtn.textContent = 'Copy';
      }, 1600);
    });
    const qrSlot = q(this.ticketSlot, '.ticket__qr');
    qrToString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0E1012', light: '#00000000' } })
      .then((svg) => {
        if (this.qrFor === url) qrSlot.innerHTML = svg;
      })
      .catch(() => {
        qrSlot.innerHTML = `<span class="ticket__qr-empty">QR unavailable<br/>use the code</span>`;
      });
  }

  private renderRoster(): void {
    const rows: string[] = [];
    const players = this.room?.players ?? [
      { id: 'local', callsign: this.getProfile().callsign, ability: this.profile.ability, ready: true, isHost: true, isBot: false, colorIndex: 0 },
    ];
    for (const p of players) {
      const ability = ABILITIES[p.ability];
      const you = p.id === this.localId || (!this.room && p.id === 'local');
      const tag = p.isHost ? '<span class="roster__tag roster__tag--host">HOST</span>' : p.isBot ? '<span class="roster__tag">BOT</span>' : `<span class="roster__tag">${escapeHtml(ability.name)}</span>`;
      const ping = p.isHost || p.isBot ? '' : p.ping != null ? `${Math.round(p.ping)} ms` : '…';
      rows.push(`<li class="${p.isBot ? 'is-bot' : ''}">
        <span class="roster__swatch" style="--c:${PLAYER_COLORS[p.colorIndex % PLAYER_COLORS.length]}"></span>
        <span class="roster__name">${escapeHtml(p.callsign)}${you ? ' <span class="roster__tag">(you)</span>' : ''}</span>
        ${tag}
        <span class="roster__ping">${ping}</span>
      </li>`);
    }
    const humanBots = players.filter((p) => p.isBot).length;
    const pendingBots = Math.max(0, Math.min(this.settings.botFill - humanBots, MAX_PLAYERS - players.length));
    for (let i = 0; i < pendingBots; i++) {
      rows.push(`<li class="is-bot"><span class="roster__swatch" style="--c:${PALETTE.paperFaint}"></span><span class="roster__name">bot</span><span class="roster__tag">AUTO</span><span class="roster__ping"></span></li>`);
    }
    for (let i = players.length + pendingBots; i < MAX_PLAYERS; i++) {
      rows.push(`<li class="is-empty"><span class="roster__swatch"></span><span class="roster__name">open slot</span><span></span><span class="roster__ping"></span></li>`);
    }
    this.rosterEl.innerHTML = rows.join('');
  }

  private renderSettings(): void {
    const editable = this.canEditSettings();
    setText(this.botsOut, this.settings.botFill);
    for (const b of this.settingsEl.querySelectorAll<HTMLButtonElement>('button')) b.disabled = !editable;
    for (const b of this.durationSeg.querySelectorAll<HTMLButtonElement>('[data-d]')) {
      b.setAttribute('aria-pressed', String(b.dataset.d === this.settings.duration));
    }
    toggle(this.settingsEl, 'is-readonly', !editable);
    this.settingsEl.title = editable ? '' : 'Only the host can change match settings';
  }

  private renderActions(): void {
    if (!this.primaryBtn) return;
    const room = this.room;
    const busy = this.status === 'connecting' || this.status === 'reconnecting';
    this.leaveBtn.hidden = !room;
    this.soloBtn.hidden = !!room && !this.isHost();
    if (room && this.isHost()) {
      const humans = room.players.filter((p) => !p.isBot).length;
      const bots = Math.min(this.settings.botFill, MAX_PLAYERS - humans);
      this.primaryBtn.innerHTML = `Start match <span class="lr-btn__sub">${humans} ${humans === 1 ? 'player' : 'players'} + ${bots} bots · ${MATCH_DURATION[this.settings.duration] / 60} min</span>`;
      this.primaryBtn.disabled = false;
      this.soloBtn.hidden = true;
    } else if (room) {
      this.primaryBtn.innerHTML = `Waiting for host <span class="lr-btn__sub">${escapeHtml(room.code)}</span>`;
      this.primaryBtn.disabled = true;
    } else if (this.tab === 'join') {
      this.primaryBtn.innerHTML = busy ? 'Joining…' : 'Join room';
      this.primaryBtn.disabled = busy || sanitizeCode(this.joinInput?.value).length !== ROOM_CODE_LENGTH;
    } else {
      this.primaryBtn.innerHTML = busy ? 'Opening room…' : 'Create room <span class="lr-btn__sub">QR + 4-letter code</span>';
      this.primaryBtn.disabled = busy;
    }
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
