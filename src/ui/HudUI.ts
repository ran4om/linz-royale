import type {
  HackNode,
  HudFrame,
  KillFeedEntry,
  MinimapPing,
  NavData,
  NpcDialogueEvent,
  Vec3,
  WeaponClass,
  WeaponId,
} from '../shared/types';
import {
  ABILITIES,
  COMPASS_LANDMARKS,
  HACK_NODES,
  PALETTE,
  PLAYER,
  RARITY_COLOR,
  STORM_STANDARD,
  WEAPONS,
} from '../shared/constants';
import { bearingTo, landmarkById, yawToBearing } from '../shared/nav';
import { el, escapeHtml, formatClock, q, replay, setStyle, setText, toggle } from './dom';

/** Side-profile silhouettes, viewBox 0 0 120 36, filled with currentColor. */
const SILHOUETTE: Record<WeaponClass, string> = {
  ar: 'M2 12l18-1 2 3v1h22V6h18v4h20l2 3h20v2h14v2h-14v2H82l-8 2H64l-1 11-7 1-4-12h-4l-6 8-6-1 2-8H22v1L6 24l-4-2z',
  smg: 'M14 12h8l2-2h40l2 3h18v2h10v2H84v3H66l-4 2-1 11-7 1-1-12h-5l-5 9-6-1 3-10H26l-2 2H14l-2-4h-6l-2-3h6z',
  dmr: 'M2 13l20-2 2 3h20V9h-2V5h30v4h-2v4h14l2 2h32v2H86l-2 2H66l-2 1-1 9-7 1-2-9h-4l-6 7-6-1 2-7H24l-2 2-18 2-2-2z',
  shotgun: 'M2 14l22-3 2 3h58l2-2h34v3H86v3h20v3H84l-2 2H56l-10 7-6-1 6-8H26l-4 2L4 23 2 21z',
  pistol: 'M34 10h48l2 3v5H66l-3 2-2 12-11 1 1-13h-6l-2 3h-6l-1-4h-4v-9z',
};

const MAP_VIEW_METRES = 230;
const STATIC_PX_PER_M = 2;
const FEED_TTL = 7000;
const MAX_FEED = 5;

interface Hud3DProjector {
  (world: Vec3): { x: number; y: number; visible: boolean } | null;
}

/**
 * In-match HUD. Feed it a `HudFrame` every rendered frame via `update()`, plus
 * event calls (hitmarker, damageNumber, pushKill…) as things happen.
 */
export class HudUI {
  readonly root: HTMLElement;

  private nav: NavData | null = null;
  private staticMap: HTMLCanvasElement | null = null;
  private staticOrigin = { x: 0, z: 0 };
  private hackNodes: HackNode[] = [];
  private pings: MinimapPing[] = [];
  private mapOpen = false;
  private last: HudFrame | null = null;
  private lastAbilityCd = 0;
  private lastShield = 0;
  private lastKills = 0;
  /** Damage trail: the ghost holds briefly at the pre-hit value, then drains. */
  private ghostK = 1;
  private ghostHoldUntil = 0;
  private ghostT = 0;
  private feed: Array<{ entry: KillFeedEntry; node: HTMLElement; born: number }> = [];
  private subtitleTimer = 0;
  private projector: Hud3DProjector | null = null;

  // refs
  private xhair!: HTMLElement;
  private hitEl!: HTMLElement;
  private dmgLayer!: HTMLElement;
  private dirLayer!: HTMLElement;
  private killEl!: HTMLElement;
  private fxLow!: HTMLElement;
  private fxStorm!: HTMLElement;
  private fxHit!: HTMLElement;
  private stormWarn!: HTMLElement;
  private compassStrip!: HTMLElement;
  private compassPins!: HTMLElement;
  private bearingEl!: HTMLElement;
  private aliveEl!: HTMLElement;
  private killsEl!: HTMLElement;
  private stormBox!: HTMLElement;
  private stormK!: HTMLElement;
  private stormV!: HTMLElement;
  private minimap!: HTMLCanvasElement;
  private minimapMeta!: HTMLElement;
  private roomBadge!: HTMLElement;
  private fpsEl!: HTMLElement;
  private pingEl!: HTMLElement;
  private feedEl!: HTMLElement;
  private hpNum!: HTMLElement;
  private shieldNum!: HTMLElement;
  private hpBar!: HTMLElement;
  private hpFill!: HTMLElement;
  private hpGhost!: HTMLElement;
  private shieldCells!: HTMLElement;
  private stamina!: HTMLElement;
  private cpuBadge!: HTMLElement;
  private abilityCard!: HTMLElement;
  private abilityProg!: SVGCircleElement;
  private abilityCd!: HTMLElement;
  private abilityGlyph!: HTMLElement;
  private abilityName!: HTMLElement;
  private abilityCharges!: HTMLElement;
  private weaponSil!: HTMLElement;
  private weaponName!: HTMLElement;
  private weaponModel!: HTMLElement;
  private weaponMode!: HTMLElement;
  private magEl!: HTMLElement;
  private reserveEl!: HTMLElement;
  private reloadBar!: HTMLElement;
  private slotsEl!: HTMLElement;
  private viewHint!: HTMLElement;
  private prompt!: HTMLElement;
  private promptVerb!: HTMLElement;
  private promptSubject!: HTMLElement;
  private promptKey!: HTMLElement;
  private promptProg!: HTMLElement;
  private subtitle!: HTMLElement;
  private landmarkPins: Array<{ id: string; short: string; x: number; z: number; node: HTMLElement; dist: HTMLElement }> = [];

  constructor(parent: HTMLElement) {
    this.root = el('section', 'hud');
    this.root.setAttribute('aria-label', 'Match HUD');
    this.root.innerHTML = this.template();
    parent.appendChild(this.root);
    this.bind();
    this.buildCompass();
    this.hide();
  }

  // ───────────────────────────────────────────── public API

  show(): void {
    this.root.hidden = false;
  }

  hide(): void {
    this.root.hidden = true;
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  setNavData(nav: NavData): void {
    this.nav = nav;
    this.buildStaticMap();
    this.buildLandmarkPins();
  }

  setHackNodes(nodes: HackNode[]): void {
    this.hackNodes = nodes;
  }

  /** Enemy reveals (Wi-Fi hack, SWARM), markers, deaths. Expired pings are dropped automatically. */
  setPings(pings: MinimapPing[]): void {
    this.pings = pings;
  }

  addPing(ping: MinimapPing): void {
    this.pings = this.pings.filter((p) => p.id !== ping.id).concat(ping);
  }

  setMapExpanded(open: boolean): void {
    this.mapOpen = open;
    toggle(this.root, 'is-map-open', open);
  }

  toggleMap(): void {
    this.setMapExpanded(!this.mapOpen);
  }

  setRoomCode(code: string | null): void {
    this.roomBadge.hidden = !code;
    if (code) setText(this.roomBadge, code);
  }

  /** Optional: lets the HUD place floating numbers from world positions itself. */
  setProjector(fn: Hud3DProjector | null): void {
    this.projector = fn;
  }

  /** Per-frame update. Cheap: only touches DOM that changed. */
  update(f: HudFrame): void {
    const prev = this.last;
    this.last = f;
    this.updateCrosshair(f);
    this.updateVitals(f, prev);
    this.updateLoadout(f);
    this.updateCompass(f);
    this.updateMatchStrip(f);
    this.updatePrompt(f);
    this.updateEffects(f);
    this.drawMinimap(f);
    this.updateFeed(performance.now());
    if (f.fps != null) setText(this.fpsEl, `${Math.round(f.fps)} fps`);
    if (f.pingMs != null) setText(this.pingEl, `${Math.round(f.pingMs)} ms`);
    this.pingEl.hidden = f.pingMs == null;
    this.lastKills = f.kills;
  }

  /** Outgoing hit confirmation at the crosshair. */
  hitmarker(kind: 'body' | 'head' | 'kill' = 'body'): void {
    toggle(this.hitEl, 'is-head', kind === 'head');
    toggle(this.hitEl, 'is-kill', kind === 'kill');
    replay(this.hitEl);
  }

  /**
   * Floating damage number. Pass screen pixels, or a world point when a projector is set.
   * `shield` colours it blue (damage absorbed by armor); `broke` adds a SHIELD BROKEN tag.
   */
  damageNumber(
    at: { x: number; y: number } | Vec3,
    amount: number,
    opts: { headshot?: boolean; shield?: boolean; broke?: boolean } = {},
  ): void {
    let pos: { x: number; y: number } | null = null;
    if (Array.isArray(at)) {
      const p = this.projector?.(at);
      if (!p || !p.visible) return;
      pos = p;
    } else pos = at;
    const spawn = (text: string, cls: string, dy = 0) => {
      const n = el('span', `dmg ${cls}`, text);
      n.style.setProperty('--x', `${pos!.x + (Math.random() * 16 - 8)}px`);
      n.style.setProperty('--y', `${pos!.y - 18 + dy}px`);
      n.style.setProperty('--dx', `${Math.random() * 24 - 12}px`);
      n.addEventListener('animationend', () => n.remove(), { once: true });
      this.dmgLayer.appendChild(n);
      if (this.dmgLayer.childElementCount > 24) this.dmgLayer.firstElementChild?.remove();
    };
    spawn(String(Math.round(amount)), opts.headshot ? 'is-head' : opts.shield ? 'is-shield' : '');
    if (opts.broke) spawn('SHIELD BROKEN', 'is-break', -18);
  }

  /** Incoming damage from a world position (uses last frame's player pose). */
  damageFromWorld(from: Vec3): void {
    const f = this.last;
    if (!f) return this.damageDirection(0);
    const b = bearingTo(f.position[0], f.position[1], from[0], from[2]);
    const rel = ((b - yawToBearing(f.yaw) + 540) % 360) - 180;
    this.damageDirection((rel * Math.PI) / 180);
  }

  /** Incoming damage arc; angle in radians relative to view (0 = front, +π/2 = right). */
  damageDirection(angle: number): void {
    const arc = el('i', 'dmg-dir__arc');
    arc.style.transform = `rotate(${(angle * 180) / Math.PI}deg)`;
    arc.addEventListener('animationend', () => arc.remove(), { once: true });
    this.dirLayer.appendChild(arc);
    if (this.dirLayer.childElementCount > 6) this.dirLayer.firstElementChild?.remove();
    replay(this.fxHit);
  }

  /**
   * The signature beat: every elimination is a build that passed.
   * Shows under the crosshair for ~1.9s.
   */
  killConfirm(victimName: string, detail?: { headshot?: boolean; distance?: number; weaponId?: WeaponId }): void {
    const n = (this.last?.kills ?? this.lastKills) || 1;
    const bits = [`✓ build #${n} passed`];
    if (detail?.distance != null) bits.push(`${Math.round(detail.distance)} m`);
    if (detail?.headshot) bits.push('headshot');
    this.killEl.innerHTML = `<span class="kill-confirm__build">${escapeHtml(bits.join(' · '))}</span><span class="kill-confirm__name">${escapeHtml(victimName)}</span>`;
    replay(this.killEl);
    this.hitmarker('kill');
  }

  pushKill(entry: KillFeedEntry): void {
    const li = el('li');
    if (entry.involvesLocal) li.classList.add('is-local');
    const c = entry.cause;
    let how = '';
    let headCls = '';
    switch (c.kind) {
      case 'weapon':
        how = `${WEAPONS[c.weaponId].codename}${c.headshot ? ' ◎' : ''} ${Math.round(c.distance)}m`;
        headCls = c.headshot ? ' is-head' : '';
        break;
      case 'ability':
        how = ABILITIES[c.abilityId].name;
        break;
      case 'hack':
        how = HACK_NODES[c.nodeType].label;
        break;
      case 'storm':
        how = 'lost to the outage';
        break;
      case 'fall':
        how = 'gravity.exe';
        break;
    }
    li.innerHTML = entry.killerName
      ? `<span>${escapeHtml(entry.killerName)}</span><span class="killfeed__how${headCls}">${escapeHtml(how)}</span><span class="killfeed__victim">${escapeHtml(entry.victimName)}</span>`
      : `<span class="killfeed__victim">${escapeHtml(entry.victimName)}</span><span class="killfeed__how">${escapeHtml(how)}</span>`;
    this.feedEl.prepend(li);
    this.feed.unshift({ entry, node: li, born: performance.now() });
    while (this.feed.length > MAX_FEED) this.feed.pop()!.node.remove();
  }

  /** NPC / player speech captions (Realtime NPC bridge). */
  showSubtitle(ev: NpcDialogueEvent): void {
    window.clearTimeout(this.subtitleTimer);
    const isPlayer = ev.kind === 'player_speech';
    toggle(this.subtitle, 'is-player', isPlayer);
    this.subtitle.innerHTML = `<span class="subtitle__who">${escapeHtml(isPlayer ? 'You' : ev.npcName)}</span>${escapeHtml(ev.text)}`;
    toggle(this.subtitle, 'is-on', true);
    if (ev.final || ev.kind === 'end') {
      const ms = Math.min(7000, 1800 + ev.text.length * 45);
      this.subtitleTimer = window.setTimeout(() => toggle(this.subtitle, 'is-on', false), ms);
    }
  }

  hideSubtitle(): void {
    toggle(this.subtitle, 'is-on', false);
  }

  reset(): void {
    this.feed.forEach((f) => f.node.remove());
    this.feed = [];
    this.pings = [];
    this.dmgLayer.innerHTML = '';
    this.dirLayer.innerHTML = '';
    this.last = null;
    this.lastAbilityCd = 0;
    this.lastKills = 0;
    this.ghostK = 1;
    this.setMapExpanded(false);
    this.hideSubtitle();
  }

  // ───────────────────────────────────────────── template

  private template(): string {
    const C = 2 * Math.PI * 26;
    return `
      <div class="fx fx--storm"></div>
      <div class="fx fx--lowhp"></div>
      <div class="fx fx--hitflash"></div>

      <div class="dmg-layer"></div>
      <div class="dmg-dir"></div>

      <div class="xhair">
        <i class="xhair__arm xhair__arm--t"></i><i class="xhair__arm xhair__arm--b"></i>
        <i class="xhair__arm xhair__arm--l"></i><i class="xhair__arm xhair__arm--r"></i>
        <i class="xhair__dot"></i>
      </div>
      <div class="hitmarker" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
      <div class="kill-confirm" role="status" aria-live="polite"></div>

      <div class="compass" aria-hidden="true">
        <div class="compass__tape">
          <div class="compass__strip"></div>
          <div class="compass__pins" style="position:absolute;inset:0;left:50%"></div>
          <i class="compass__needle"></i>
        </div>
        <div class="compass__readout">
          <span class="compass__bearing lr-num">000</span>
        </div>
        <div class="match-strip">
          <div><span class="match-strip__k">Alive</span><span class="match-strip__v" data-alive>8</span></div>
          <div class="match-strip__storm"><span class="match-strip__k" data-storm-k>Deploy window</span><span class="match-strip__v" data-storm-v>0:00</span></div>
          <div><span class="match-strip__k">Elims</span><span class="match-strip__v" data-kills>0</span></div>
        </div>
      </div>
      <div class="storm-warning" hidden></div>

      <div class="hud__corner hud__tl">
        <div class="minimap">
          <canvas></canvas>
          <span class="minimap__north">N</span>
          <span class="minimap__meta"></span>
        </div>
      </div>

      <div class="hud__corner hud__tr">
        <div class="hud__meta">
          <span class="room-badge" hidden></span>
          <span class="fps"></span>
          <span class="ping" hidden></span>
        </div>
        <ul class="killfeed" aria-label="Kill feed"></ul>
      </div>

      <div class="hud__corner hud__bl">
        <div class="vitals">
          <div class="vitals__head">
            <span class="vitals__hp"><span data-hp>100</span><small>HP</small></span>
            <span class="vitals__shield-num" data-shield>0</span>
          </div>
          <div class="shield-cells"></div>
          <div class="bar bar--health"><i class="bar__ghost"></i><i class="bar__fill"></i></div>
          <div class="stamina"><i></i></div>
          <div class="vitals__tags">
            <span class="cpu-badge" title="Live patch CPU load"><span>CPU</span><span class="cpu-badge__meter"><i></i></span><span data-cpu>0%</span></span>
          </div>
        </div>
      </div>

      <div class="hud__corner hud__br">
        <div class="loadout">
          <div class="ability-card">
            <span class="ability-card__charges"></span>
            <div class="ability-card__ring">
              <svg viewBox="0 0 58 58" width="58" height="58" aria-hidden="true">
                <circle class="track" cx="29" cy="29" r="26"/>
                <circle class="prog" cx="29" cy="29" r="26" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="0"/>
              </svg>
              <span class="ability-card__glyph"></span>
              <span class="ability-card__cd"></span>
            </div>
            <span class="ability-card__name"><span class="lr-key">Q</span> <span data-ability-name></span></span>
          </div>
          <div class="weapon">
            <span class="weapon__sil" style="width:120px;height:36px;color:var(--paper);opacity:.9"></span>
            <div class="weapon__ammo"><span class="weapon__mag">0</span><span class="weapon__reserve">/ 0</span></div>
            <div class="weapon__name"><span data-wname>Hotfix</span><span class="weapon__model"></span><span class="weapon__mode">semi</span></div>
            <div class="weapon__reload"><i></i></div>
            <div class="slots"></div>
            <div class="hints">
              <span><span class="lr-key">C</span>Patch deck</span>
              <span><span class="lr-key">M</span>Map</span>
              <span data-view-hint><span class="lr-key">V</span>3rd person</span>
            </div>
          </div>
        </div>
      </div>

      <div class="prompt" aria-live="polite">
        <div class="prompt__row"><span class="lr-key">E</span><span class="prompt__verb"></span><span class="prompt__subject"></span></div>
        <div class="prompt__progress" hidden><i></i></div>
      </div>

      <div class="subtitle" aria-live="polite"></div>
    `;
  }

  private bind(): void {
    const r = this.root;
    this.xhair = q(r, '.xhair');
    this.hitEl = q(r, '.hitmarker');
    this.dmgLayer = q(r, '.dmg-layer');
    this.dirLayer = q(r, '.dmg-dir');
    this.killEl = q(r, '.kill-confirm');
    this.fxLow = q(r, '.fx--lowhp');
    this.fxStorm = q(r, '.fx--storm');
    this.fxHit = q(r, '.fx--hitflash');
    this.stormWarn = q(r, '.storm-warning');
    this.compassStrip = q(r, '.compass__strip');
    this.compassPins = q(r, '.compass__pins');
    this.bearingEl = q(r, '.compass__bearing');
    this.aliveEl = q(r, '[data-alive]');
    this.killsEl = q(r, '[data-kills]');
    this.stormBox = q(r, '.match-strip__storm');
    this.stormK = q(r, '[data-storm-k]');
    this.stormV = q(r, '[data-storm-v]');
    this.minimap = q<HTMLCanvasElement>(r, '.minimap canvas');
    this.minimapMeta = q(r, '.minimap__meta');
    this.roomBadge = q(r, '.room-badge');
    this.fpsEl = q(r, '.fps');
    this.pingEl = q(r, '.ping');
    this.feedEl = q(r, '.killfeed');
    this.hpNum = q(r, '[data-hp]');
    this.shieldNum = q(r, '[data-shield]');
    this.hpBar = q(r, '.bar--health');
    this.hpFill = q(r, '.bar--health .bar__fill');
    this.hpGhost = q(r, '.bar--health .bar__ghost');
    this.shieldCells = q(r, '.shield-cells');
    this.stamina = q(r, '.stamina');
    this.cpuBadge = q(r, '.cpu-badge');
    this.abilityCard = q(r, '.ability-card');
    this.abilityProg = q<SVGCircleElement>(r, '.ability-card .prog');
    this.abilityCd = q(r, '.ability-card__cd');
    this.abilityGlyph = q(r, '.ability-card__glyph');
    this.abilityName = q(r, '[data-ability-name]');
    this.abilityCharges = q(r, '.ability-card__charges');
    this.weaponSil = q(r, '.weapon__sil');
    this.weaponName = q(r, '[data-wname]');
    this.weaponModel = q(r, '.weapon__model');
    this.weaponMode = q(r, '.weapon__mode');
    this.magEl = q(r, '.weapon__mag');
    this.reserveEl = q(r, '.weapon__reserve');
    this.reloadBar = q(r, '.weapon__reload');
    this.slotsEl = q(r, '.slots');
    this.viewHint = q(r, '[data-view-hint]');
    this.prompt = q(r, '.prompt');
    this.promptVerb = q(r, '.prompt__verb');
    this.promptSubject = q(r, '.prompt__subject');
    this.promptKey = q(r, '.prompt .lr-key');
    this.promptProg = q(r, '.prompt__progress');
    this.subtitle = q(r, '.subtitle');
    this.slotsEl.innerHTML = [0, 1, 2]
      .map((i) => `<span class="slots__slot" data-slot="${i}"><b>${i + 1}</b><span>—</span></span>`)
      .join('');
  }

  // ───────────────────────────────────────────── crosshair

  private updateCrosshair(f: HudFrame): void {
    const fovDeg = f.fov ?? (f.ads && f.weapon ? WEAPONS[f.weapon.id].adsFov : PLAYER.baseFov);
    const halfH = window.innerHeight / 2;
    const gap = (Math.tan((f.spread * Math.PI) / 180) / Math.tan((fovDeg * Math.PI) / 360)) * halfH;
    setStyle(this.xhair, '--gap', `${Math.max(3, Math.min(70, gap)).toFixed(1)}px`);
    const dmr = f.weapon && WEAPONS[f.weapon.id].class === 'dmr';
    toggle(this.xhair, 'is-ads', f.ads && !!dmr);
  }

  // ───────────────────────────────────────────── vitals

  private updateVitals(f: HudFrame, prev: HudFrame | null): void {
    const hp = Math.max(0, Math.ceil(f.health));
    setText(this.hpNum, hp);
    const hpK = Math.max(0, Math.min(1, f.health / f.maxHealth));
    setStyle(this.hpFill, 'transform', `scaleX(${hpK.toFixed(3)})`);
    const now = performance.now();
    const dt = this.ghostT ? Math.min(0.1, (now - this.ghostT) / 1000) : 0;
    this.ghostT = now;
    if (hpK >= this.ghostK) this.ghostK = hpK;
    else if (prev && f.health < prev.health - 0.5) this.ghostHoldUntil = now + 380;
    else if (now > this.ghostHoldUntil) this.ghostK = Math.max(hpK, this.ghostK - dt * 0.9);
    setStyle(this.hpGhost, 'transform', `scaleX(${this.ghostK.toFixed(3)})`);
    toggle(this.hpBar, 'is-low', hpK < 0.35);

    setText(this.shieldNum, f.shieldMax > 0 ? Math.ceil(f.shield) : '');
    const cells = Math.max(0, Math.round(f.shieldMax / 25));
    if (this.shieldCells.childElementCount !== cells) {
      this.shieldCells.innerHTML = '<i></i>'.repeat(cells);
    }
    const kids = this.shieldCells.children;
    for (let i = 0; i < kids.length; i++) {
      const fill = Math.max(0, Math.min(1, (f.shield - i * 25) / 25));
      setStyle(kids[i] as HTMLElement, '--f', fill.toFixed(3));
    }
    if (prev && this.lastShield > 0 && f.shield <= 0 && f.shieldMax > 0) replay(this.shieldCells, 'is-broken');
    this.lastShield = f.shield;

    setStyle(this.stamina.firstElementChild as HTMLElement, 'transform', `scaleX(${Math.max(0, Math.min(1, f.stamina)).toFixed(3)})`);
    toggle(this.stamina, 'is-slide', f.sliding);

    const cpu = Math.round(f.cpuLoad);
    setText(q(this.cpuBadge, '[data-cpu]'), `${cpu}%${f.activePatchCount ? ` · ${f.activePatchCount} patch${f.activePatchCount > 1 ? 'es' : ''}` : ''}`);
    setStyle(q(this.cpuBadge, '.cpu-badge__meter i'), 'transform', `scaleX(${Math.min(1, cpu / 100).toFixed(3)})`);
    toggle(this.cpuBadge, 'is-hot', cpu >= 85);
  }

  // ───────────────────────────────────────────── weapon + ability

  private updateLoadout(f: HudFrame): void {
    const a = ABILITIES[f.ability];
    setStyle(this.abilityCard, '--accent', PALETTE[a.accent]);
    setText(this.abilityGlyph, a.glyph);
    setText(this.abilityName, a.name);
    const C = 2 * Math.PI * 26;
    const k = f.abilityCooldownLeft > 0 ? Math.min(1, f.abilityCooldownLeft / a.cooldown) : 0;
    setStyle(this.abilityProg as unknown as HTMLElement, 'stroke-dashoffset', (C * k).toFixed(2));
    setText(this.abilityCd, f.abilityCooldownLeft > 0 && f.abilityCharges === 0 ? Math.ceil(f.abilityCooldownLeft) : '');
    toggle(this.abilityCard, 'is-cooling', f.abilityCooldownLeft > 0 && f.abilityCharges === 0);
    toggle(this.abilityCard, 'is-active', f.abilityActive);
    setText(this.abilityCharges, a.charges > 1 ? `×${f.abilityCharges}` : '');
    if (this.lastAbilityCd > 0 && f.abilityCooldownLeft <= 0) replay(this.abilityCard, 'is-ready');
    this.lastAbilityCd = f.abilityCooldownLeft;

    const w = f.weapon;
    if (w) {
      const spec = WEAPONS[w.id];
      if (this.weaponSil.dataset.cls !== spec.class) {
        this.weaponSil.dataset.cls = spec.class;
        this.weaponSil.innerHTML = `<svg viewBox="0 0 120 36" width="120" height="36" aria-hidden="true"><path fill="currentColor" d="${SILHOUETTE[spec.class]}"/></svg>`;
      }
      setText(this.weaponName, spec.codename);
      setText(this.weaponModel, spec.model);
      setText(this.weaponMode, w.fireMode);
      setText(this.magEl, w.ammoInMag);
      setText(this.reserveEl, `/ ${w.ammoReserve}`);
      toggle(this.magEl, 'is-empty', w.ammoInMag === 0);
      toggle(this.magEl, 'is-low', w.ammoInMag > 0 && w.ammoInMag <= Math.ceil(spec.magazine * 0.25));
      toggle(this.reloadBar, 'is-on', w.reloading);
      if (w.reloading) setStyle(this.reloadBar.firstElementChild as HTMLElement, 'transform', `scaleX(${(w.reloadProgress ?? 0).toFixed(3)})`);
    } else {
      setText(this.weaponName, 'Unarmed');
      setText(this.weaponModel, '');
      setText(this.magEl, '–');
      setText(this.reserveEl, '');
      this.weaponSil.innerHTML = '';
      this.weaponSil.dataset.cls = '';
    }

    const slots = this.slotsEl.children;
    for (let i = 0; i < 3; i++) {
      const s = slots[i] as HTMLElement;
      const id = f.slots[i];
      setText(s.lastElementChild as HTMLElement, id ? WEAPONS[id].codename : '—');
      toggle(s, 'is-filled', !!id);
      toggle(s, 'is-active', f.activeSlot === i);
    }
    this.viewHint.lastChild!.textContent = f.cameraMode === 'first' ? '3rd person' : '1st person';
  }

  // ───────────────────────────────────────────── compass

  private static readonly PPD = 3; // pixels per degree

  private buildCompass(): void {
    const PPD = HudUI.PPD;
    const parts: string[] = [];
    const cards: Record<number, string> = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
    for (let d = -180; d <= 540; d += 5) {
      const b = ((d % 360) + 360) % 360;
      const x = d * PPD;
      if (cards[b] !== undefined) {
        const minor = b % 90 !== 0;
        parts.push(`<span class="compass__card${minor ? ' is-minor' : ''}${b === 0 ? ' is-north' : ''}" style="left:${x}px">${cards[b]}</span>`);
      } else {
        parts.push(`<i class="compass__tick${b % 15 === 0 ? ' is-major' : ''}" style="left:${x}px"></i>`);
      }
    }
    this.compassStrip.innerHTML = parts.join('');
  }

  private buildLandmarkPins(): void {
    this.compassPins.innerHTML = '';
    this.landmarkPins = [];
    if (!this.nav) return;
    for (const c of COMPASS_LANDMARKS) {
      const lm = landmarkById(this.nav, c.id);
      if (!lm) continue;
      const node = el('span', 'compass__pin', `${c.short}<small></small>`);
      this.compassPins.appendChild(node);
      this.landmarkPins.push({ id: c.id, short: c.short, x: lm.x, z: lm.z, node, dist: node.querySelector('small')! });
    }
  }

  private updateCompass(f: HudFrame): void {
    const bearing = yawToBearing(f.yaw);
    setStyle(this.compassStrip, 'transform', `translateX(${(-bearing * HudUI.PPD).toFixed(1)}px)`);
    setText(this.bearingEl, String(Math.round(bearing) % 360).padStart(3, '0'));
    const halfSpan = (this.compassStrip.parentElement!.clientWidth / 2 / HudUI.PPD) * 0.86;
    for (const p of this.landmarkPins) {
      const b = bearingTo(f.position[0], f.position[1], p.x, p.z);
      const rel = ((b - bearing + 540) % 360) - 180;
      const d = Math.hypot(p.x - f.position[0], p.z - f.position[1]);
      const visible = Math.abs(rel) < halfSpan && d > 25;
      setStyle(p.node, 'opacity', visible ? '1' : '0');
      if (visible) {
        setStyle(p.node, 'transform', `translateX(calc(-50% + ${(rel * HudUI.PPD).toFixed(1)}px))`);
        setText(p.dist, `${Math.round(d)}m`);
      }
    }
  }

  // ───────────────────────────────────────────── match strip

  private updateMatchStrip(f: HudFrame): void {
    setText(this.aliveEl, f.aliveCount);
    setText(this.killsEl, f.kills);
    const s = f.storm;
    if (!s) {
      setText(this.stormK, 'Match');
      setText(this.stormV, '—');
      return;
    }
    const left = (s.stageEndsAt - f.t) / 1000;
    const label = STORM_STANDARD[s.phaseIndex]?.label.split('·')[0]?.trim() ?? 'Build';
    toggle(this.stormBox, 'is-shrinking', s.stage === 'shrink');
    toggle(this.stormBox, 'is-final', s.stage === 'final');
    if (s.stage === 'final') {
      setText(this.stormK, 'Final collapse');
      setText(this.stormV, formatClock((s.matchEndsAt - f.t) / 1000));
    } else if (s.stage === 'shrink') {
      setText(this.stormK, `${label} · closing`);
      setText(this.stormV, formatClock(left));
    } else {
      setText(this.stormK, s.phaseIndex <= 0 ? 'Deploy window' : `${label} · holds`);
      setText(this.stormV, formatClock(left));
    }
  }

  // ───────────────────────────────────────────── prompt & effects

  private updatePrompt(f: HudFrame): void {
    const p = f.prompt;
    toggle(this.prompt, 'is-on', !!p);
    if (!p) return;
    setText(this.promptKey, p.key);
    setText(this.promptVerb, p.verb);
    setText(this.promptSubject, p.subject);
    const color = p.rarity ? RARITY_COLOR[p.rarity] : p.kind === 'hack' ? PALETTE.intel : p.kind === 'talk' ? PALETTE.signal : PALETTE.paper;
    setStyle(this.prompt, '--pc', color);
    this.promptProg.hidden = p.progress == null;
    if (p.progress != null) setStyle(this.promptProg.firstElementChild as HTMLElement, 'transform', `scaleX(${p.progress.toFixed(3)})`);
  }

  private updateEffects(f: HudFrame): void {
    const k = f.health / f.maxHealth;
    setStyle(this.fxLow, 'opacity', k < 0.35 ? ((1 - k / 0.35) * 0.9 + 0.1).toFixed(2) : '0');
    const outside = f.stormEdgeDistance > 0;
    setStyle(this.fxStorm, 'opacity', outside ? '1' : '0');
    this.stormWarn.hidden = !outside;
    if (outside) {
      setText(this.stormWarn, `Outside the network · −${f.storm?.dps ?? 0} HP/s · ${Math.ceil(f.stormEdgeDistance)} m to signal`);
    }
  }

  private updateFeed(now: number): void {
    for (const item of this.feed) {
      const age = now - item.born;
      if (age > FEED_TTL) toggle(item.node, 'is-fading', true);
    }
    while (this.feed.length && now - this.feed[this.feed.length - 1].born > FEED_TTL + 500) this.feed.pop()!.node.remove();
  }

  // ───────────────────────────────────────────── minimap

  private buildStaticMap(): void {
    const nav = this.nav;
    if (!nav) return;
    const { minX, maxX, minZ, maxZ } = nav.bounds;
    const pad = 40;
    const w = Math.min(4096, Math.ceil((maxX - minX + pad * 2) * STATIC_PX_PER_M));
    const h = Math.min(4096, Math.ceil((maxZ - minZ + pad * 2) * STATIC_PX_PER_M));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d')!;
    this.staticOrigin = { x: minX - pad, z: minZ - pad };
    const S = STATIC_PX_PER_M;
    const tx = (x: number) => (x - this.staticOrigin.x) * S;
    const tz = (z: number) => (z - this.staticOrigin.z) * S;

    // ground: muted late-afternoon lawn under a graphite wash
    g.fillStyle = '#2a2d27';
    g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(108, 125, 70, 0.22)';
    g.fillRect(tx(minX), tz(minZ), (maxX - minX) * S, (maxZ - minZ) * S);
    // survey grid every 50 m
    g.strokeStyle = 'rgba(236, 230, 218, 0.05)';
    g.lineWidth = 1;
    for (let x = Math.ceil(minX / 50) * 50; x <= maxX; x += 50) {
      g.beginPath();
      g.moveTo(tx(x), 0);
      g.lineTo(tx(x), h);
      g.stroke();
    }
    for (let z = Math.ceil(minZ / 50) * 50; z <= maxZ; z += 50) {
      g.beginPath();
      g.moveTo(0, tz(z));
      g.lineTo(w, tz(z));
      g.stroke();
    }

    // water
    g.fillStyle = '#35585d';
    g.strokeStyle = 'rgba(79, 183, 176, 0.45)';
    for (const wz of nav.waterZones) {
      if (wz.polygon.length < 3) continue;
      g.beginPath();
      wz.polygon.forEach(([x, z], i) => (i ? g.lineTo(tx(x), tz(z)) : g.moveTo(tx(x), tz(z))));
      g.closePath();
      g.fill();
      g.stroke();
    }

    // buildings: taller = lighter
    for (const col of nav.colliders) {
      const height = col.maxY - col.minY;
      const shade = Math.min(1, height / 30);
      g.fillStyle = `rgba(${Math.round(150 + 60 * shade)}, ${Math.round(144 + 56 * shade)}, ${Math.round(134 + 50 * shade)}, 0.78)`;
      g.strokeStyle = 'rgba(14, 16, 18, 0.7)';
      g.lineWidth = 1.5;
      g.beginPath();
      if (col.polygon && col.polygon.length >= 3) {
        col.polygon.forEach(([x, z], i) => (i ? g.lineTo(tx(x), tz(z)) : g.moveTo(tx(x), tz(z))));
        g.closePath();
      } else {
        g.rect(tx(col.minX), tz(col.minZ), (col.maxX - col.minX) * S, (col.maxZ - col.minZ) * S);
      }
      g.fill();
      g.stroke();
    }

    // landmark labels
    g.font = `600 ${11 * S}px "Barlow Condensed", "Arial Narrow", sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const lm of nav.landmarks) {
      const label = lm.name.replace('Learning Center / Library', 'Library').toUpperCase();
      g.lineWidth = 4;
      g.strokeStyle = 'rgba(14, 16, 18, 0.85)';
      g.strokeText(label, tx(lm.x), tz(lm.z));
      g.fillStyle = 'rgba(236, 230, 218, 0.92)';
      g.fillText(label, tx(lm.x), tz(lm.z));
    }
    this.staticMap = c;
  }

  private drawMinimap(f: HudFrame): void {
    const canvas = this.minimap;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = canvas.clientWidth || 200;
    const W = Math.round(cssW * dpr);
    if (canvas.width !== W) {
      canvas.width = W;
      canvas.height = W;
    }
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#1b1d1a';
    g.fillRect(0, 0, W, W);

    const nav = this.nav;
    // world → screen
    let cx = f.position[0];
    let cz = f.position[1];
    let span = MAP_VIEW_METRES;
    if (this.mapOpen && nav) {
      const b = nav.bounds;
      cx = (b.minX + b.maxX) / 2;
      cz = (b.minZ + b.maxZ) / 2;
      span = Math.max(b.maxX - b.minX, b.maxZ - b.minZ) + 40;
    }
    const k = W / span; // px per metre
    const sx = (x: number) => (x - cx) * k + W / 2;
    const sz = (z: number) => (z - cz) * k + W / 2;

    if (this.staticMap) {
      const S = STATIC_PX_PER_M;
      const srcX = (cx - span / 2 - this.staticOrigin.x) * S;
      const srcY = (cz - span / 2 - this.staticOrigin.z) * S;
      g.imageSmoothingEnabled = true;
      g.drawImage(this.staticMap, srcX, srcY, span * S, span * S, 0, 0, W, W);
    }

    // storm: cobalt outside the current circle, white ring for the next safe zone
    const s = f.storm;
    if (s) {
      g.save();
      g.beginPath();
      g.rect(0, 0, W, W);
      g.arc(sx(s.center[0]), sz(s.center[1]), s.radius * k, 0, Math.PI * 2, true);
      g.fillStyle = 'rgba(108, 134, 168, 0.42)';
      g.fill('evenodd');
      g.lineWidth = 2 * dpr;
      g.strokeStyle = 'rgba(108, 134, 168, 0.95)';
      g.beginPath();
      g.arc(sx(s.center[0]), sz(s.center[1]), s.radius * k, 0, Math.PI * 2);
      g.stroke();
      g.setLineDash([5 * dpr, 4 * dpr]);
      g.strokeStyle = 'rgba(236, 230, 218, 0.9)';
      g.lineWidth = 1.5 * dpr;
      g.beginPath();
      g.arc(sx(s.targetCenter[0]), sz(s.targetCenter[1]), s.targetRadius * k, 0, Math.PI * 2);
      g.stroke();
      g.restore();
    }

    // hack nodes
    for (const n of this.hackNodes) {
      const x = sx(n.position[0]);
      const y = sz(n.position[2]);
      if (x < -10 || y < -10 || x > W + 10 || y > W + 10) continue;
      const r = 4.5 * dpr;
      g.save();
      g.translate(x, y);
      g.rotate(Math.PI / 4);
      g.lineWidth = 1.5 * dpr;
      g.strokeStyle = n.state === 'disabled' || n.state === 'cooldown' ? 'rgba(165,159,148,0.6)' : PALETTE.intel;
      g.fillStyle = n.state === 'owned' ? (n.ownerId && n.ownerId === this.localOwnerHint ? PALETTE.intel : PALETTE.harm) : 'rgba(14,16,18,0.8)';
      g.fillRect(-r, -r, r * 2, r * 2);
      g.strokeRect(-r, -r, r * 2, r * 2);
      g.restore();
      if (n.state === 'hacking') {
        g.strokeStyle = PALETTE.intel;
        g.lineWidth = 2 * dpr;
        g.beginPath();
        g.arc(x, y, r * 2, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * n.progress);
        g.stroke();
      }
    }

    // pings
    const now = f.t;
    this.pings = this.pings.filter((p) => p.until > now);
    for (const p of this.pings) {
      const x = sx(p.position[0]);
      const y = sz(p.position[1]);
      const pulse = 0.5 + 0.5 * Math.sin(now / 140);
      if (p.kind === 'enemy') {
        g.fillStyle = PALETTE.harm;
        g.beginPath();
        g.arc(x, y, 3.6 * dpr, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = `rgba(229,72,77,${0.25 + 0.5 * pulse})`;
        g.lineWidth = 1.2 * dpr;
        g.beginPath();
        g.arc(x, y, (6 + 4 * pulse) * dpr, 0, Math.PI * 2);
        g.stroke();
      } else if (p.kind === 'death') {
        g.strokeStyle = PALETTE.paperDim;
        g.lineWidth = 1.5 * dpr;
        const r = 3.5 * dpr;
        g.beginPath();
        g.moveTo(x - r, y - r);
        g.lineTo(x + r, y + r);
        g.moveTo(x + r, y - r);
        g.lineTo(x - r, y + r);
        g.stroke();
      } else {
        g.fillStyle = p.kind === 'loot' ? PALETTE.legendary : p.kind === 'npc' ? PALETTE.signal : p.kind === 'hack' ? PALETTE.intel : PALETTE.paper;
        g.beginPath();
        g.arc(x, y, 3 * dpr, 0, Math.PI * 2);
        g.fill();
      }
    }

    // player arrow
    const px = sx(f.position[0]);
    const py = sz(f.position[1]);
    const bearing = (yawToBearing(f.yaw) * Math.PI) / 180;
    g.save();
    g.translate(px, py);
    // view cone
    g.rotate(bearing);
    const cone = g.createRadialGradient(0, 0, 0, 0, 0, 46 * dpr);
    cone.addColorStop(0, 'rgba(236,230,218,0.28)');
    cone.addColorStop(1, 'rgba(236,230,218,0)');
    g.fillStyle = cone;
    g.beginPath();
    g.moveTo(0, 0);
    g.arc(0, 0, 46 * dpr, -Math.PI / 2 - 0.55, -Math.PI / 2 + 0.55);
    g.closePath();
    g.fill();
    const a = 7 * dpr;
    g.fillStyle = PALETTE.signal;
    g.strokeStyle = PALETTE.ink;
    g.lineWidth = 1.5 * dpr;
    g.beginPath();
    g.moveTo(0, -a);
    g.lineTo(a * 0.72, a * 0.8);
    g.lineTo(0, a * 0.38);
    g.lineTo(-a * 0.72, a * 0.8);
    g.closePath();
    g.fill();
    g.stroke();
    g.restore();

    setText(this.minimapMeta, this.mapOpen ? 'JKU CAMPUS · M to close' : `${Math.round(f.position[0])}, ${Math.round(f.position[1])}`);
  }

  /** Set the local player id so owned hack nodes draw teal (yours) vs red (theirs). */
  localOwnerHint: string | null = null;
}
