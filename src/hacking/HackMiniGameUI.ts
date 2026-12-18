/**
 * City Hack Terminal — opened with [E] at a HackNode.
 *
 * Two paths run side by side:
 *   1. SMART EXPLOIT — a 5-second CS micro-puzzle for the node type. Right answer = instant
 *      root (plus the CityHackSystem exploit bonus). Wrong answer trips the IDS: the exploit
 *      window closes and brute force loses 10%.
 *   2. BRUTE FORCE — auto-cracks over `hackTime / hackSpeedMul` seconds, so nobody gets stuck.
 *
 * Keys 1–4 answer (captured so they don't switch weapons), Esc cancels, walking away cancels.
 * Pointer lock is kept by default so players can keep looking around while they crack.
 */
import type { HackNode, HackNodeType, Vec3 } from '../shared/types';
import { HACK_NODES, PLAYER } from '../shared/constants';
import type { CityHackSystem, HackMethod } from './CityHackSystem';

export interface HackPuzzle {
  topic: string;
  prompt: string;
  code?: string;
  options: string[];
  answer: number;
  explain: string;
}

export interface HackMiniGameOptions {
  system: CityHackSystem;
  localPlayerId: string;
  parent?: HTMLElement;
  /** Patch Deck `hackSpeedMul` (PatchEngine.getModifiers().hackSpeedMul). */
  getHackSpeedMul?: () => number;
  /** Seconds the exploit stays answerable. Default 5. */
  exploitWindowSec?: number;
  /** Release pointer lock while open so the mouse can click answers (default false: keys 1–4). */
  releasePointerLock?: boolean;
  audio?: { playHackKey?(): void; playCompileSuccess?(): void; playSyntaxError?(): void };
  random?: () => number;
  onOpenChange?(open: boolean): void;
  onComplete?(node: HackNode, method: HackMethod): void;
  onCancel?(node: HackNode, reason: string): void;
}

const STYLE_ID = 'lr-hackterm-styles';
const IDS_PENALTY = 0.1;

// ───────────────────────────────────────────────────────────── puzzles

type Rand = () => number;
const pick = <T,>(r: Rand, list: readonly T[]): T => list[Math.floor(r() * list.length)]!;
const int = (r: Rand, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

function shuffleOptions(r: Rand, correct: string, wrong: string[]): { options: string[]; answer: number } {
  const uniq = [...new Set(wrong.filter((w) => w !== correct))].slice(0, 3);
  const all = [correct, ...uniq];
  for (let i = all.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return { options: all, answer: all.indexOf(correct) };
}

const bin4 = (n: number) => `0b${n.toString(2).padStart(4, '0')}`;

const PUZZLES: Record<HackNodeType, Array<(r: Rand) => HackPuzzle>> = {
  wifi_tower: [
    (r) => {
      const a = int(r, 20, 220);
      const x = int(r, 1, 250);
      const y = int(r, 2, 250);
      const { options, answer } = shuffleOptions(r, `10.${a}.${x}.${y}`, [`10.${a + 1}.${x}.${y}`, `10.${a - 1}.${y}.${x}`, `11.${a}.${x}.${y}`]);
      return { topic: 'subnet mask', prompt: `Which client sits inside JKU-NET 10.${a}.0.0/16?`, options, answer, explain: '/16 = the first two octets must match.' };
    },
    (r) => {
      const n = int(r, 1, 5);
      const { options, answer } = shuffleOptions(r, '/^JKU-SP\\d$/', ['/^jku-sp\\d$/', '/^JKU-SP\\D$/', '/^JKU-SP\\d\\d$/']);
      return { topic: 'regex', prompt: `Pick the regex that matches SSID "JKU-SP${n}" (case-sensitive).`, options, answer, explain: '\\d is one digit; ^…$ anchors the whole SSID.' };
    },
    (r) => {
      const a = int(r, 3, 15);
      const b = int(r, 3, 15);
      const c = a & b;
      const { options, answer } = shuffleOptions(r, bin4(c), [bin4(a | b), bin4(a ^ b), bin4((c + 1) & 15), bin4(~c & 15)]);
      return { topic: 'bitmask', prompt: 'Apply the channel mask:', code: `${bin4(a)} & ${bin4(b)}`, options, answer, explain: 'AND keeps a bit only where both are 1.' };
    },
  ],
  turret: [
    (r) => {
      const { options, answer } = shuffleOptions(r, '!==', ['==', '>=', '=']);
      return {
        topic: 'targeting bug',
        prompt: 'The turret shoots its own team. Replace the operator:',
        code: 'if (target.team ___ me.team) fire(target);',
        options,
        answer,
        explain: 'Fire only when the teams differ.',
      };
    },
    (r) => {
      const { options, answer } = shuffleOptions(r, '<=', ['>', '>=', '!==']);
      return { topic: 'range check', prompt: 'It fires at everyone OUT of range. Fix it:', code: 'if (dist ___ range) fire(target);', options, answer, explain: 'In range means dist ≤ range.' };
    },
    (r) => {
      const { options, answer } = shuffleOptions(r, 'i < targets.length', ['i <= targets.length', 'i < targets.length - 1', 'i <= targets.length + 1']);
      return { topic: 'off-by-one', prompt: 'The scan loop crashes on the last tick. Correct bound:', code: 'for (let i = 0; ___; i++) track(targets[i]);', options, answer, explain: 'Indices run 0 … length − 1.' };
    },
  ],
  tram_grid: [
    (r) => {
      const { options, answer } = shuffleOptions(r, 'await lock(); await cut(); unlock();', [
        'cut(); await lock(); unlock();',
        'lock(); cut(); unlock();',
        'await cut(); await lock(); unlock();',
      ]);
      return { topic: 'race condition', prompt: 'Overload the Linz AG line without racing the safety relay:', options, answer, explain: 'Take the lock first, await each step, release last.' };
    },
    (r) => {
      const { options, answer } = shuffleOptions(r, 'await Promise.all([a(), b()]); arc();', [
        'await Promise.race([a(), b()]); arc();',
        'a(); b(); arc();',
        'await a(); arc(); await b();',
      ]);
      return { topic: 'async', prompt: 'Both relays must be open before the arc fires:', options, answer, explain: 'Promise.all waits for every relay.' };
    },
  ],
  server_crate: [
    (r) => {
      const words = ['JKU', 'LINZ', 'DONAU', 'TEICH', 'MENSA', 'KEPLER'];
      const w = pick(r, words);
      const hex = [...w].map((c) => `0x${c.charCodeAt(0).toString(16).toUpperCase()}`).join(' ');
      const { options, answer } = shuffleOptions(r, w, words.filter((x) => x !== w && x.length === w.length).concat(words.filter((x) => x !== w)).slice(0, 3));
      return { topic: 'hex → ASCII', prompt: 'Decode the crate passphrase:', code: hex, options, answer, explain: '0x41 = "A", count up from there.' };
    },
    (r) => {
      const a = int(r, 2, 9);
      const b = int(r, 2, 9);
      const c = int(r, 2, 5);
      const v = (a + b) * c;
      const { options, answer } = shuffleOptions(r, String(v), [String(a + b * c), String(a * b + c), String(v + c), String(v - 1)]);
      return { topic: 'stack machine', prompt: 'What is left on the stack?', code: `push ${a}\npush ${b}\nadd\npush ${c}\nmul`, options, answer, explain: `(${a} + ${b}) × ${c} = ${v}` };
    },
    (r) => {
      const n = int(r, 5, 15);
      const { options, answer } = shuffleOptions(r, String(n), [String(n + 1), String(n - 2), String(n * 2), String(15 - n + 1)]);
      return { topic: 'binary', prompt: 'Crate PIN digit — decimal value of:', code: bin4(n), options, answer, explain: '8 + 4 + 2 + 1 place values.' };
    },
  ],
};

/** Generate a fresh micro-puzzle for a node type. */
export function generateHackPuzzle(type: HackNodeType, random: Rand = Math.random): HackPuzzle {
  return pick(random, PUZZLES[type])(random);
}

// ───────────────────────────────────────────────────────────── UI

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

const NODE_GLYPH: Record<HackNodeType, string> = { wifi_tower: 'WI', turret: 'TU', tram_grid: 'TR', server_crate: 'SC' };

export class HackMiniGameUI {
  private readonly opts: HackMiniGameOptions;
  private readonly root: HTMLDivElement;
  private nodeId: string | null = null;
  private node: HackNode | null = null;
  private puzzle: HackPuzzle | null = null;
  private exploitLeft = 0;
  private exploitState: 'open' | 'solved' | 'tripped' | 'expired' = 'open';
  private progress = 0;
  private finishing = 0;
  private streamAcc = 0;
  private rand: Rand;

  private elTitle!: HTMLDivElement;
  private elSub!: HTMLDivElement;
  private elGlyph!: HTMLSpanElement;
  private elTimer!: HTMLDivElement;
  private elTimerText!: HTMLSpanElement;
  private elTopic!: HTMLSpanElement;
  private elPrompt!: HTMLParagraphElement;
  private elCode!: HTMLPreElement;
  private elOptions!: HTMLDivElement;
  private elExplain!: HTMLDivElement;
  private elBar!: HTMLDivElement;
  private elPct!: HTMLSpanElement;
  private elEta!: HTMLSpanElement;
  private elStream!: HTMLPreElement;
  private elStatus!: HTMLDivElement;

  constructor(opts: HackMiniGameOptions) {
    this.opts = opts;
    this.rand = opts.random ?? Math.random;
    injectStyles();
    this.root = h('div', 'htm');
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-label', 'City hack terminal');
    this.root.setAttribute('aria-hidden', 'true');
    this.build();
    (opts.parent ?? document.getElementById('ui-root') ?? document.body).appendChild(this.root);
    window.addEventListener('keydown', this.onKey, true);
  }

  isOpen(): boolean {
    return this.nodeId !== null;
  }

  getNodeId(): string | null {
    return this.nodeId;
  }

  /** Open the terminal for a node. Returns false if the node can't be hacked right now. */
  open(nodeId: string): boolean {
    if (this.nodeId) return this.nodeId === nodeId;
    const sys = this.opts.system;
    if (!sys.startHack(nodeId, this.opts.localPlayerId)) return false;
    const node = sys.getNode(nodeId);
    if (!node) return false;
    this.nodeId = nodeId;
    this.node = node;
    this.progress = 0;
    this.finishing = 0;
    this.exploitState = 'open';
    this.exploitLeft = this.opts.exploitWindowSec ?? 5;
    this.puzzle = generateHackPuzzle(node.type, this.rand);
    this.render();
    this.root.classList.remove('is-done', 'is-tripped');
    this.root.classList.add('is-open');
    this.root.setAttribute('aria-hidden', 'false');
    if (this.opts.releasePointerLock && document.pointerLockElement) document.exitPointerLock?.();
    this.opts.onOpenChange?.(true);
    return true;
  }

  /** Cancel the hack (Esc, walked away, died, interrupted). */
  close(reason = 'cancelled'): void {
    if (!this.nodeId) return;
    const id = this.nodeId;
    const node = this.node!;
    if (!this.finishing) {
      this.opts.system.cancelHack(id, this.opts.localPlayerId, reason);
      this.opts.onCancel?.(node, reason);
    }
    this.hide();
  }

  private hide(): void {
    this.nodeId = null;
    this.node = null;
    this.puzzle = null;
    this.root.classList.remove('is-open');
    this.root.setAttribute('aria-hidden', 'true');
    this.opts.onOpenChange?.(false);
  }

  /** Call every frame with the local player's position. */
  update(dt: number, playerPos: Vec3): void {
    if (!this.nodeId || !this.node) return;
    if (this.finishing) {
      this.finishing -= dt;
      if (this.finishing <= 0) this.hide();
      return;
    }
    const live = this.opts.system.getNode(this.nodeId);
    if (!live || live.state !== 'hacking' || live.hackerId !== this.opts.localPlayerId) {
      if (live && live.progress >= 1) return this.finish('bruteforce', false);
      this.close('interrupted');
      return;
    }
    const d = Math.hypot(playerPos[0] - live.position[0], playerPos[2] - live.position[2]);
    if (d > live.radius + PLAYER.interactRange) {
      this.close('moved away');
      return;
    }

    // exploit window
    if (this.exploitState === 'open') {
      this.exploitLeft -= dt;
      if (this.exploitLeft <= 0) {
        this.exploitState = 'expired';
        this.renderExploitState();
      }
      const total = this.opts.exploitWindowSec ?? 5;
      this.elTimer.style.setProperty('--t', `${Math.max(0, this.exploitLeft / total) * 100}%`);
      this.elTimerText.textContent = `${Math.max(0, this.exploitLeft).toFixed(1)}s`;
    }

    // brute force
    const mul = Math.max(0.25, this.opts.getHackSpeedMul?.() ?? 1);
    const rate = mul / Math.max(0.5, live.hackTime);
    this.progress = Math.min(1, this.progress + dt * rate);
    this.elBar.style.setProperty('--p', `${this.progress * 100}%`);
    this.elPct.textContent = `${Math.floor(this.progress * 100)}%`;
    this.elEta.textContent = `ETA ${Math.max(0, (1 - this.progress) / rate).toFixed(1)}s${mul !== 1 ? ` · patch ×${mul.toFixed(2)}` : ''}`;
    this.streamAcc += dt;
    if (this.streamAcc > 0.07) {
      this.streamAcc = 0;
      this.pushStream();
    }
    if (this.progress >= 1) {
      this.finish('bruteforce', true);
      return;
    }
    this.opts.system.setHackProgress(this.nodeId, this.opts.localPlayerId, this.progress);
  }

  destroy(): void {
    window.removeEventListener('keydown', this.onKey, true);
    this.root.remove();
  }

  // ─────────────────────────────────────────── internals

  private finish(method: HackMethod, report: boolean): void {
    if (!this.nodeId || !this.node) return;
    const id = this.nodeId;
    if (report) this.opts.system.completeHack(id, this.opts.localPlayerId, method);
    this.finishing = 0.75;
    this.root.classList.add('is-done');
    this.elStatus.textContent = method === 'exploit' ? 'ROOT ACCESS · clean exploit · effect +25%' : 'ROOT ACCESS · brute force complete';
    this.elBar.style.setProperty('--p', '100%');
    this.opts.audio?.playCompileSuccess?.();
    this.opts.onComplete?.(this.opts.system.getNode(id) ?? this.node, method);
  }

  private answer(i: number): void {
    if (!this.puzzle || this.exploitState !== 'open' || this.finishing) return;
    const buttons = this.elOptions.querySelectorAll<HTMLButtonElement>('button');
    if (i === this.puzzle.answer) {
      this.exploitState = 'solved';
      buttons[i]?.classList.add('is-right');
      this.renderExploitState();
      this.finish('exploit', true);
    } else {
      this.exploitState = 'tripped';
      buttons[i]?.classList.add('is-wrong');
      buttons[this.puzzle.answer]?.classList.add('is-right');
      this.progress = Math.max(0, this.progress - IDS_PENALTY);
      this.root.classList.remove('is-tripped');
      void this.root.offsetWidth;
      this.root.classList.add('is-tripped');
      this.opts.audio?.playSyntaxError?.();
      this.renderExploitState();
    }
  }

  private onKey = (e: KeyboardEvent): void => {
    if (!this.nodeId) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close('cancelled');
      return;
    }
    const m = /^(?:Digit|Numpad)([1-4])$/.exec(e.code);
    if (m) {
      e.preventDefault();
      e.stopPropagation(); // don't switch weapons
      if (!e.repeat) this.answer(Number(m[1]) - 1);
    }
  };

  private build(): void {
    const panel = h('div', 'htm__panel');
    const head = h('header', 'htm__head');
    this.elGlyph = h('span', 'htm__glyph');
    const titles = h('div', 'htm__titles');
    this.elTitle = h('div', 'htm__title');
    this.elSub = h('div', 'htm__sub');
    titles.append(this.elTitle, this.elSub);
    const esc = h('button', 'htm__esc');
    esc.type = 'button';
    esc.innerHTML = '<span class="htm__kbd">Esc</span> abort';
    esc.addEventListener('click', () => this.close('cancelled'));
    head.append(this.elGlyph, titles, esc);

    const cols = h('div', 'htm__cols');
    // exploit
    const ex = h('section', 'htm__col htm__col--exploit');
    const exHead = h('div', 'htm__colhead');
    exHead.append(h('span', 'htm__label', 'Smart exploit'), h('span', 'htm__tag', 'instant root'));
    this.elTimer = h('div', 'htm__timer');
    this.elTimerText = h('span', 'htm__timer-text');
    this.elTimer.append(this.elTimerText);
    this.elTopic = h('span', 'htm__topic');
    this.elPrompt = h('p', 'htm__prompt');
    this.elCode = h('pre', 'htm__code');
    this.elOptions = h('div', 'htm__options');
    this.elExplain = h('div', 'htm__explain');
    ex.append(exHead, this.elTimer, this.elTopic, this.elPrompt, this.elCode, this.elOptions, this.elExplain);
    // brute
    const bf = h('section', 'htm__col htm__col--brute');
    const bfHead = h('div', 'htm__colhead');
    bfHead.append(h('span', 'htm__label', 'Brute force'), h('span', 'htm__tag htm__tag--dim', 'auto-crack'));
    const barWrap = h('div', 'htm__bar');
    this.elBar = barWrap;
    const barRow = h('div', 'htm__barrow');
    this.elPct = h('span', 'htm__pct', '0%');
    this.elEta = h('span', 'htm__eta');
    barRow.append(this.elPct, this.elEta);
    this.elStream = h('pre', 'htm__stream');
    const hint = h('p', 'htm__hint', 'Keep cracking — stay close. You are exposed while the terminal is open.');
    bf.append(bfHead, barWrap, barRow, this.elStream, hint);
    cols.append(ex, bf);
    this.elStatus = h('div', 'htm__status');
    panel.append(head, cols, this.elStatus);
    this.root.append(panel);
  }

  private render(): void {
    const node = this.node!;
    const spec = HACK_NODES[node.type];
    const p = this.puzzle!;
    this.root.dataset.type = node.type;
    this.elGlyph.textContent = NODE_GLYPH[node.type];
    this.elTitle.textContent = `${spec.verb} · ${node.name}`;
    this.elSub.textContent = spec.effect;
    this.elTopic.textContent = p.topic;
    this.elPrompt.textContent = p.prompt;
    this.elCode.textContent = p.code ?? '';
    this.elCode.hidden = !p.code;
    this.elOptions.innerHTML = '';
    p.options.forEach((opt, i) => {
      const b = h('button', 'htm__opt');
      b.type = 'button';
      b.append(h('span', 'htm__kbd', String(i + 1)), h('code', undefined, opt));
      b.addEventListener('click', () => this.answer(i));
      this.elOptions.append(b);
    });
    this.elExplain.textContent = '';
    this.elStream.textContent = '';
    this.elStatus.textContent = `Answer with 1–4 for instant root, or let brute force finish (${(node.hackTime / Math.max(0.25, this.opts.getHackSpeedMul?.() ?? 1)).toFixed(1)}s).`;
    this.elBar.style.setProperty('--p', '0%');
    this.elTimer.style.setProperty('--t', '100%');
    this.renderExploitState();
  }

  private renderExploitState(): void {
    const s = this.exploitState;
    this.root.dataset.exploit = s;
    if (!this.puzzle) return;
    if (s === 'tripped') {
      this.elExplain.textContent = `IDS tripped · −${IDS_PENALTY * 100}% · ${this.puzzle.explain}`;
      this.elTimerText.textContent = 'locked';
      this.elStatus.textContent = 'Exploit burned. Brute force keeps going.';
    } else if (s === 'expired') {
      this.elExplain.textContent = `Window closed · ${this.puzzle.explain}`;
      this.elTimerText.textContent = 'closed';
      this.elTimer.style.setProperty('--t', '0%');
    } else if (s === 'solved') {
      this.elExplain.textContent = `✓ ${this.puzzle.explain}`;
    }
    this.elOptions.querySelectorAll('button').forEach((b) => ((b as HTMLButtonElement).disabled = s !== 'open'));
  }

  private pushStream(): void {
    const hex = () => Math.floor(this.rand() * 0xffff).toString(16).padStart(4, '0');
    const words = ['AUTH', 'SYN', 'ACK', 'KEY', 'RST', 'XOR', 'NONCE', 'HASH'];
    const line = `${hex()}:${hex()} ${pick(this.rand, words).padEnd(5)} ${hex()}${hex()} ${this.progress >= 0.98 ? 'MATCH' : '....'}`;
    const lines = (this.elStream.textContent ?? '').split('\n').filter(Boolean);
    lines.push(line);
    while (lines.length > 6) lines.shift();
    this.elStream.textContent = lines.join('\n');
    if (this.rand() < 0.35) this.opts.audio?.playHackKey?.();
  }
}

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
.htm{--h-paper:var(--paper,#ece6da);--h-dim:var(--paper-dim,#a59f94);--h-faint:var(--paper-faint,#6b675f);--h-line:var(--line,rgba(236,230,218,.16));--h-line2:var(--line-strong,rgba(236,230,218,.34));--h-signal:var(--signal,#f2a33a);--h-intel:var(--intel,#4fb7b0);--h-harm:var(--harm,#e5484d);--h-mono:var(--f-mono,'JetBrains Mono',ui-monospace,monospace);--h-disp:var(--f-display,'Barlow Condensed','Arial Narrow',sans-serif);
  position:fixed;left:50%;bottom:clamp(90px,14vh,150px);z-index:55;width:min(780px,calc(100vw - 32px));transform:translate(-50%,12px);opacity:0;pointer-events:none;transition:opacity 140ms ease,transform 180ms cubic-bezier(.2,.8,.2,1);color:var(--h-paper);font-family:var(--f-body,'Barlow',system-ui,sans-serif)}
.htm.is-open{opacity:1;transform:translate(-50%,0);pointer-events:auto}
.htm__panel{background:linear-gradient(180deg,rgba(14,22,22,.95),rgba(12,14,15,.95));border:1px solid rgba(79,183,176,.5);box-shadow:0 18px 60px rgba(0,0,0,.5),inset 0 0 0 1px rgba(79,183,176,.08);clip-path:polygon(0 0,calc(100% - 12px) 0,100% 12px,100% 100%,12px 100%,0 calc(100% - 12px))}
.htm.is-tripped .htm__panel{animation:htm-shake .35s ease-out;border-color:var(--h-harm)}
.htm.is-done .htm__panel{border-color:var(--h-intel);box-shadow:0 0 0 1px var(--h-intel),0 0 40px rgba(79,183,176,.35)}
.htm__head{display:flex;align-items:center;gap:12px;padding:9px 14px;border-bottom:1px solid var(--h-line)}
.htm__glyph{display:inline-grid;place-items:center;width:32px;height:32px;border:1px solid var(--h-intel);color:var(--h-intel);font-family:var(--h-mono);font-weight:700;font-size:12px;flex:none}
.htm__titles{flex:1;min-width:0}
.htm__title{font-family:var(--h-disp);font-weight:700;font-size:18px;letter-spacing:.08em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.htm__sub{font-size:12px;color:var(--h-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.htm__esc{background:transparent;border:0;color:var(--h-dim);font-family:var(--h-disp);font-weight:600;letter-spacing:.1em;text-transform:uppercase;font-size:12px;cursor:pointer;display:flex;gap:6px;align-items:center}
.htm__kbd{display:inline-grid;place-items:center;min-width:20px;height:20px;padding:0 5px;border:1px solid var(--h-line2);border-bottom-width:2px;border-radius:3px;font-family:var(--h-mono);font-size:11px;font-weight:700;color:var(--h-paper);flex:none}
.htm__cols{display:grid;grid-template-columns:1.25fr 1fr}
.htm__col{padding:10px 14px 12px;display:flex;flex-direction:column;gap:6px;min-width:0}
.htm__col--brute{border-left:1px solid var(--h-line)}
.htm__colhead{display:flex;justify-content:space-between;align-items:baseline}
.htm__label{font-family:var(--h-disp);font-weight:700;font-size:14px;letter-spacing:.14em;text-transform:uppercase}
.htm__col--exploit .htm__label{color:var(--h-signal)}
.htm__tag{font-family:var(--h-mono);font-size:10px;color:var(--h-signal);border:1px solid rgba(242,163,58,.45);padding:1px 6px}
.htm__tag--dim{color:var(--h-dim);border-color:var(--h-line)}
.htm__timer{position:relative;height:6px;background:rgba(236,230,218,.08)}
.htm__timer::before{content:'';position:absolute;inset:0 auto 0 0;width:var(--t,100%);background:var(--h-signal);transition:width 90ms linear}
.htm__timer-text{position:absolute;right:0;top:8px;font-family:var(--h-mono);font-size:10px;color:var(--h-dim)}
.htm[data-exploit=tripped] .htm__timer::before{background:var(--h-harm)}
.htm__topic{font-family:var(--h-mono);font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:var(--h-intel);margin-top:4px}
.htm__prompt{margin:0;font-size:14px;line-height:1.35}
.htm__code{margin:0;padding:6px 9px;background:rgba(0,0,0,.35);border-left:2px solid var(--h-signal);font-family:var(--h-mono);font-size:13px;white-space:pre-wrap;color:#f2cf9a}
.htm__options{display:grid;grid-template-columns:1fr 1fr;gap:5px}
.htm__opt{display:flex;align-items:center;gap:8px;text-align:left;padding:6px 8px;background:rgba(236,230,218,.04);border:1px solid var(--h-line);color:var(--h-paper);cursor:pointer;min-height:34px}
.htm__opt code{font-family:var(--h-mono);font-size:12px;overflow-wrap:anywhere}
.htm__opt:hover:not(:disabled){border-color:var(--h-signal);background:rgba(242,163,58,.08)}
.htm__opt:disabled{cursor:default;opacity:.55}
.htm__opt.is-right{opacity:1;border-color:var(--h-intel);background:rgba(79,183,176,.16)}
.htm__opt.is-wrong{opacity:1;border-color:var(--h-harm);background:rgba(229,72,77,.16)}
.htm__explain{font-size:12px;color:var(--h-dim);min-height:16px}
.htm[data-exploit=tripped] .htm__explain{color:#f3b3b5}
.htm__bar{position:relative;height:14px;background:rgba(236,230,218,.07);overflow:hidden}
.htm__bar::before{content:'';position:absolute;inset:0 auto 0 0;width:var(--p,0%);background:repeating-linear-gradient(90deg,var(--h-intel) 0 8px,rgba(79,183,176,.6) 8px 10px)}
.htm__barrow{display:flex;justify-content:space-between;font-family:var(--h-mono);font-size:11px;color:var(--h-dim)}
.htm__pct{color:var(--h-paper);font-weight:700}
.htm__stream{margin:0;height:84px;overflow:hidden;font-family:var(--h-mono);font-size:11px;line-height:14px;color:rgba(79,183,176,.75)}
.htm__hint{margin:0;font-size:11px;color:var(--h-faint)}
.htm__status{padding:6px 14px;border-top:1px solid var(--h-line);font-family:var(--h-mono);font-size:11px;color:var(--h-dim)}
.htm.is-done .htm__status{color:var(--h-intel);font-weight:700}
@keyframes htm-shake{25%{transform:translateX(-6px)}50%{transform:translateX(5px)}75%{transform:translateX(-3px)}}
@media (max-width:640px){.htm__cols{grid-template-columns:1fr}.htm__col--brute{border-left:0;border-top:1px solid var(--h-line)}.htm__stream{height:42px}.htm__options{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){.htm,.htm__timer::before{transition:none}.htm.is-tripped .htm__panel{animation:none}}
`;
  document.head.appendChild(s);
}
