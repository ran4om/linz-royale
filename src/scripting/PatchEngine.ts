/**
 * LINZ PatchLang — a safe, zero-`eval` live-patching language for the Patch Deck (key C).
 *
 * Two syntaxes compile to the same rules:
 *
 *   Pipeline (fast to type mid-fight)          JS-like (the ability starter patches)
 *   ─────────────────────────────────          ─────────────────────────────────────
 *   PIPE gun.fire -> dmg(+20%) | reload(-15%)  on('targetFound', (target) => {
 *   IF hp < 50 -> regen(shield, 4)               reveal(target, 4);
 *   IF ads -> spread(-30%) ELSE speed(+5%)       if (target.distance < 25) mark(target, 'priority');
 *   ON arrive -> reload() WHEN me.inCover      });
 *   ON kill -> speed(+15%, 4s) | reload()      if (ads) { dmg(+15%); }
 *   SET drones = 5; SET radius = 60;           set('drones', 5);
 *   const RANGE = 28                           const RANGE = 28;
 *
 * CPU model (budget = CPU_BUDGET, max MAX_ACTIVE_PATCHES live patches):
 *   - Always-on (PIPE / top-level calls) pay full price.
 *   - Conditional (IF / if) and event-scoped (ON / on) rules pay 40% less — the programmer
 *     advantage. onTick hooks fire constantly, so they only get a 15% discount.
 *   - Trade-offs refund CPU: `rate(+15%) | spread(+20%)` pays for the rate with worse spread.
 *   - SET knobs cost `cpuPerStep` per step away from the ability default (negative refunds).
 */
import type {
  AbilityHookPoint,
  AbilityId,
  AbilitySpec,
  PatchDiagnostic,
  PatchEffectModifiers,
  PatchProgram,
  PlayerId,
} from '../shared/types';
import { ABILITIES, CPU_BUDGET, CPU_OVERHEAT_LOCKOUT, MAX_ACTIVE_PATCHES } from '../shared/constants';

// ───────────────────────────────────────────────────────────── public types

/** Every hook a patch can bind to: ability hook points plus universal game events. */
export type PatchHook =
  | AbilityHookPoint
  | 'onKill'
  | 'onReload'
  | 'onHackComplete'
  | 'onShieldBreak'
  | 'onWeaponHit';

/** Hooks every ability fires (the engine raises them regardless of the selected ability). */
export const UNIVERSAL_HOOKS: readonly PatchHook[] = [
  'onTick',
  'onDamageTaken',
  'onKill',
  'onReload',
  'onHackComplete',
  'onShieldBreak',
  'onWeaponHit',
];

/** Live player facts that IF conditions and hook bodies can read. All optional. */
export interface PatchRuntimeContext {
  hp: number;
  maxHp?: number;
  shield: number;
  shieldMax?: number;
  ads?: boolean;
  moving?: boolean;
  sprinting?: boolean;
  crouching?: boolean;
  sliding?: boolean;
  airborne?: boolean;
  reloading?: boolean;
  inCover?: boolean;
  inStorm?: boolean;
  /** Distance (m) to the current aim target / nearest visible enemy. Infinity if none. */
  dist?: number;
  /** Enemies within ~40 m. */
  enemiesNear?: number;
  /** Ammo in magazine as a fraction 0–1. */
  ammo?: number;
  /** Rounds in magazine. */
  mag?: number;
  kills?: number;
  weapon?: string;
  abilityReady?: boolean;
  /** Match time in seconds. */
  time?: number;
}

export type PatchRuntimeAction =
  | { kind: 'reveal'; targetId?: string; seconds: number }
  | { kind: 'mark'; targetId?: string; tag: string }
  | { kind: 'fork'; count: number; spread: number }
  | { kind: 'regenShield'; scope: 'self' | 'inside'; amount: number }
  | { kind: 'heal'; amount: number }
  | { kind: 'reload'; free: true; weapon?: string }
  | { kind: 'bonusDamage'; targetId?: string; amount: number }
  | { kind: 'log'; text: string };

export interface PatchTimedBuff {
  key: string;
  patchId: string;
  modifiers: PatchEffectModifiers;
  until: number;
  label: string;
}

export interface HookResult {
  hook: PatchHook;
  actions: PatchRuntimeAction[];
  buffs: PatchTimedBuff[];
  logs: string[];
  /** Number of rules that ran. */
  fired: number;
}

/** A per-line CPU breakdown entry for the Patch Deck readout. */
export interface CpuLine {
  line: number;
  label: string;
  /** Final cost after discounts (negative = refund). */
  cost: number;
  /** Cost before the conditional/event discount. */
  baseCost: number;
  scope: 'passive' | 'conditional' | 'event' | 'knob';
}

export interface CompileResult {
  ok: boolean;
  program: PatchProgram;
  cpuLines: CpuLine[];
  /** CPU the conditional/event discount saved versus brute-force always-on. */
  savings: number;
  /** Ability param overrides from SET / set(). */
  params: Record<string, number>;
  hooks: PatchHook[];
  /** Human-readable summary lines ("+20% damage", "ON kill → reload"). */
  summary: string[];
}

export interface DeployResult {
  ok: boolean;
  program: PatchProgram;
  reason?: string;
  totalCpu: number;
  /** Set when this deploy pushed the CPU over budget. */
  overheated?: boolean;
}

/** A Prof. Compiler tip or any other unlockable snippet the Patch Deck can show. */
export interface PatchTip {
  id: string;
  title: string;
  codeSnippet: string;
  explanation: string;
  source?: 'prof_compiler' | 'remote_npc' | 'loot' | 'recipe';
  unlockedAt?: number;
}

export interface PatchRecipe {
  id: string;
  label: string;
  /** 'starter' = visual chip for first-timers, 'pro' = smart conditional/event builds. */
  tier: 'starter' | 'pro';
  category: 'gun' | 'move' | 'defense' | 'intel' | 'ability' | 'hack';
  description: string;
  code: string;
  /** Only shown for this ability. */
  abilityId?: AbilityId;
}

export interface PatchChipTemplate {
  id: string;
  title: string;
  rarity: 'rare' | 'epic' | 'legendary';
  blurb: string;
  code: string;
}

// ───────────────────────────────────────────────────────────── constants & tables

type StatKey = 'damage' | 'rate' | 'reload' | 'spread' | 'speed' | 'cooldown' | 'duration' | 'radius' | 'hack';
type MulField =
  | 'damageMul'
  | 'fireRateMul'
  | 'reloadMul'
  | 'spreadMul'
  | 'moveSpeedMul'
  | 'abilityCooldownMul'
  | 'abilityDurationMul'
  | 'abilityRadiusMul'
  | 'hackSpeedMul';

const STATS: Record<StatKey, { field: MulField; good: 1 | -1; weight: number; label: string }> = {
  damage: { field: 'damageMul', good: 1, weight: 1.1, label: 'damage' },
  rate: { field: 'fireRateMul', good: 1, weight: 1.0, label: 'fire rate' },
  reload: { field: 'reloadMul', good: -1, weight: 0.5, label: 'reload time' },
  spread: { field: 'spreadMul', good: -1, weight: 0.4, label: 'spread' },
  speed: { field: 'moveSpeedMul', good: 1, weight: 1.2, label: 'move speed' },
  cooldown: { field: 'abilityCooldownMul', good: -1, weight: 0.7, label: 'ability cooldown' },
  duration: { field: 'abilityDurationMul', good: 1, weight: 0.5, label: 'ability duration' },
  radius: { field: 'abilityRadiusMul', good: 1, weight: 0.4, label: 'ability radius' },
  hack: { field: 'hackSpeedMul', good: 1, weight: 0.35, label: 'hack speed' },
};

const STAT_ALIASES: Record<string, StatKey> = {
  dmg: 'damage',
  damage: 'damage',
  rate: 'rate',
  firerate: 'rate',
  fireRate: 'rate',
  rof: 'rate',
  reload: 'reload',
  spread: 'spread',
  speed: 'speed',
  move: 'speed',
  cooldown: 'cooldown',
  cd: 'cooldown',
  duration: 'duration',
  radius: 'radius',
  hack: 'hack',
  hackSpeed: 'hack',
};

/** Merged-modifier safety rails so no build breaks the match. */
const MUL_CLAMP: Record<MulField, [number, number]> = {
  damageMul: [0.6, 1.5],
  fireRateMul: [0.6, 1.45],
  reloadMul: [0.5, 1.5],
  spreadMul: [0.4, 1.6],
  moveSpeedMul: [0.75, 1.3],
  abilityCooldownMul: [0.5, 1.5],
  abilityDurationMul: [0.6, 1.6],
  abilityRadiusMul: [0.6, 1.6],
  hackSpeedMul: [0.5, 2],
};
const MAX_SHIELD_REGEN = 8;
const MAX_HEALTH_REGEN = 5;
const MIN_PING_INTERVAL = 4;
const MAX_EFFECT_PCT = 50;

const SMART_DISCOUNT = 0.6; // conditional & event rules cost 40% less
const TICK_DISCOUNT = 0.85; // onTick runs constantly
const NESTED_IF_DISCOUNT = 0.9;
const COND_NODE_COST = 0.25;

const HOOK_ALIASES: Record<string, PatchHook> = {
  cast: 'onCast',
  tick: 'onTick',
  hit: 'onHit',
  expire: 'onExpire',
  damagetaken: 'onDamageTaken',
  damage: 'onDamageTaken',
  hurt: 'onDamageTaken',
  blocked: 'onDamageTaken',
  targetfound: 'onTargetFound',
  target: 'onTargetFound',
  arrive: 'onArrive',
  land: 'onArrive',
  kill: 'onKill',
  reload: 'onReload',
  hackcomplete: 'onHackComplete',
  hack: 'onHackComplete',
  hacked: 'onHackComplete',
  shieldbreak: 'onShieldBreak',
  weaponhit: 'onWeaponHit',
  shothit: 'onWeaponHit',
  shot: 'onWeaponHit',
};

const HOOK_DEFAULT_PARAM: Record<PatchHook, string> = {
  onCast: 'me',
  onTick: 'me',
  onHit: 'surface',
  onExpire: 'me',
  onDamageTaken: 'hit',
  onTargetFound: 'target',
  onArrive: 'me',
  onKill: 'victim',
  onReload: 'weapon',
  onHackComplete: 'node',
  onShieldBreak: 'hit',
  onWeaponHit: 'target',
};

const PIPE_CHANNELS = new Set([
  'gun',
  'gun.fire',
  'gun.reload',
  'gun.aim',
  'move',
  'ability',
  'ability.cast',
  'hack',
  'shield',
  'hp',
  'radar',
  'net',
]);

/** Function catalogue — drives validation, CPU cost and the deck's autocomplete docs. */
export const PATCH_BUILTINS: ReadonlyArray<{ name: string; kind: 'stat' | 'action' | 'query' | 'knob'; signature: string; doc: string }> = [
  { name: 'dmg', kind: 'stat', signature: 'dmg(+N%)', doc: 'Weapon damage. 1.1 CPU per %.' },
  { name: 'rate', kind: 'stat', signature: 'rate(+N%)', doc: 'Fire rate. 1.0 CPU per %.' },
  { name: 'reload', kind: 'stat', signature: 'reload(-N%) | reload()', doc: 'Reload time (negative = faster). As an action inside ON: free instant reload.' },
  { name: 'spread', kind: 'stat', signature: 'spread(-N%)', doc: 'Bullet spread (negative = tighter).' },
  { name: 'speed', kind: 'stat', signature: 'speed(+N%)', doc: 'Movement speed. 1.2 CPU per %.' },
  { name: 'cooldown', kind: 'stat', signature: 'cooldown(-N%)', doc: 'Ability cooldown (negative = faster).' },
  { name: 'duration', kind: 'stat', signature: 'duration(+N%)', doc: 'Ability duration.' },
  { name: 'radius', kind: 'stat', signature: 'radius(+N%)', doc: 'Ability radius.' },
  { name: 'hack', kind: 'stat', signature: 'hack(+N%)', doc: 'City-hack speed.' },
  { name: 'boost', kind: 'stat', signature: "boost('damage', 15)", doc: 'JS-style alias for any stat effect.' },
  { name: 'regen', kind: 'stat', signature: 'regen(shield|hp, perSec)', doc: 'Regenerate shield (6 CPU per 1/s) or health (8 CPU per 1/s).' },
  { name: 'ping', kind: 'stat', signature: 'ping(Ns)', doc: 'Reveal nearby enemies on the minimap every N seconds.' },
  { name: 'set', kind: 'knob', signature: "set('drones', 5)", doc: 'Ability knob, same as SET drones = 5.' },
  { name: 'reveal', kind: 'action', signature: 'reveal(target, seconds)', doc: 'Outline a target through walls.' },
  { name: 'mark', kind: 'action', signature: "mark(target, 'priority')", doc: 'Tag a target on the minimap.' },
  { name: 'fork', kind: 'action', signature: 'fork(n, { spread })', doc: 'FORK_BOMB: split into n child charges.' },
  { name: 'regenShield', kind: 'action', signature: 'regenShield(inside() | self(), amount)', doc: 'Instant shield regen.' },
  { name: 'heal', kind: 'action', signature: 'heal(amount)', doc: 'Instant health (max 20 per fire).' },
  { name: 'burst', kind: 'action', signature: 'burst(amount)', doc: 'Extra damage on the hit target (max 15).' },
  { name: 'log', kind: 'action', signature: "log('text')", doc: 'Print to the Patch Deck console. Free.' },
  { name: 'inside', kind: 'query', signature: 'inside()', doc: 'Everyone inside your KERNEL_SHIELD dome.' },
  { name: 'self', kind: 'query', signature: 'self()', doc: 'Just you.' },
  { name: 'min', kind: 'query', signature: 'min(a, b)', doc: 'Smaller value.' },
  { name: 'max', kind: 'query', signature: 'max(a, b)', doc: 'Larger value.' },
  { name: 'clamp', kind: 'query', signature: 'clamp(x, lo, hi)', doc: 'Clamp a value.' },
  { name: 'abs', kind: 'query', signature: 'abs(x)', doc: 'Absolute value.' },
  { name: 'round', kind: 'query', signature: 'round(x)', doc: 'Round to integer.' },
];

const ACTION_FNS = new Set(['reveal', 'mark', 'tag', 'fork', 'regenShield', 'heal', 'burst', 'bonusDamage', 'log']);
const QUERY_FNS = new Set(['inside', 'self', 'min', 'max', 'clamp', 'abs', 'round', 'floor', 'ceil']);
const STAT_FNS = new Set([...Object.keys(STAT_ALIASES), 'boost', 'regen', 'ping']);

/** Identifiers the runtime context provides. */
const CONTEXT_GLOBALS = new Set([
  'hp',
  'maxHp',
  'shield',
  'shieldMax',
  'ads',
  'moving',
  'sprinting',
  'crouching',
  'sliding',
  'airborne',
  'reloading',
  'inCover',
  'inStorm',
  'dist',
  'enemies',
  'enemiesNear',
  'ammo',
  'mag',
  'kills',
  'weapon',
  'abilityReady',
  'time',
  'me',
  'event',
  'cpu',
]);

// ───────────────────────────────────────────────────────────── tokenizer

type TokKind = 'num' | 'str' | 'id' | 'op' | 'nl' | 'eof';
interface Tok {
  k: TokKind;
  v: string;
  n?: number;
  pct?: boolean;
  line: number;
  col: number;
}

const OPS = [
  '===', '!==', '->', '=>', '==', '!=', '<=', '>=', '&&', '||',
  '(', ')', '{', '}', '[', ']', ',', ';', '.', '|', '!', '<', '>', '+', '-', '*', '/', '%', '?', ':', '=',
];

function tokenize(src: string, diags: PatchDiagnostic[]): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const adv = (n = 1) => {
    for (let j = 0; j < n; j += 1) {
      if (src[i] === '\n') {
        line += 1;
        col = 1;
      } else col += 1;
      i += 1;
    }
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n') {
      out.push({ k: 'nl', v: '\n', line, col });
      adv();
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      adv();
      continue;
    }
    if ((c === '/' && src[i + 1] === '/') || c === '#') {
      while (i < src.length && src[i] !== '\n') adv();
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const sl = line;
      const sc = col;
      adv(2);
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) adv();
      if (i >= src.length) diags.push({ line: sl, column: sc, severity: 'error', message: 'Unclosed /* comment.' });
      else adv(2);
      continue;
    }
    const sl = line;
    const sc = col;
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      let s = '';
      while (i < src.length && /[0-9_]/.test(src[i]!)) {
        s += src[i];
        adv();
      }
      if (src[i] === '.' && /[0-9]/.test(src[i + 1] ?? '')) {
        s += '.';
        adv();
        while (i < src.length && /[0-9]/.test(src[i]!)) {
          s += src[i];
          adv();
        }
      }
      const tok: Tok = { k: 'num', v: s, n: Number(s.replace(/_/g, '')), line: sl, col: sc };
      if (src[i] === '%') {
        tok.pct = true;
        adv();
      } else if ((src[i] === 's' || src[i] === 'm') && !/[A-Za-z0-9_$]/.test(src[i + 1] ?? '')) {
        adv(); // unit suffix: 8s, 25m
      }
      out.push(tok);
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      adv();
      let s = '';
      let closed = false;
      while (i < src.length) {
        const d = src[i]!;
        if (d === '\\' && i + 1 < src.length) {
          const e = src[i + 1]!;
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          adv(2);
          continue;
        }
        if (d === q) {
          closed = true;
          adv();
          break;
        }
        if (d === '\n' && q !== '`') break;
        s += d;
        adv();
      }
      if (!closed) diags.push({ line: sl, column: sc, severity: 'error', message: `Unclosed string — add a closing ${q}.` });
      out.push({ k: 'str', v: s, line: sl, col: sc });
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let s = '';
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i]!)) {
        s += src[i];
        adv();
      }
      out.push({ k: 'id', v: s, line: sl, col: sc });
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      out.push({ k: 'op', v: op, line: sl, col: sc });
      adv(op.length);
      continue;
    }
    diags.push({ line: sl, column: sc, severity: 'error', message: `Unexpected character "${c}".` });
    adv();
  }
  out.push({ k: 'eof', v: '', line, col });
  // Newlines only separate statements at bracket depth 0; drop them inside (), [], {}.
  const filtered: Tok[] = [];
  let depth = 0;
  for (const t of out) {
    if (t.k === 'op' && (t.v === '(' || t.v === '[' || t.v === '{')) depth += 1;
    if (t.k === 'op' && (t.v === ')' || t.v === ']' || t.v === '}')) depth = Math.max(0, depth - 1);
    if (t.k === 'nl' && depth > 0) continue;
    filtered.push(t);
  }
  return filtered;
}

// ───────────────────────────────────────────────────────────── AST

type Expr =
  | { k: 'num'; v: number; pct: boolean; line: number }
  | { k: 'str'; v: string; line: number }
  | { k: 'bool'; v: boolean; line: number }
  | { k: 'null'; line: number }
  | { k: 'id'; name: string; line: number; col: number }
  | { k: 'mem'; obj: Expr; prop: string; line: number }
  | { k: 'call'; name: string; args: Expr[]; line: number; col: number }
  | { k: 'un'; op: string; e: Expr; line: number }
  | { k: 'bin'; op: string; l: Expr; r: Expr; line: number }
  | { k: 'tern'; c: Expr; a: Expr; b: Expr; line: number }
  | { k: 'obj'; props: Array<{ key: string; value: Expr }>; line: number };

type CallExpr = Extract<Expr, { k: 'call' }>;

type Stmt =
  | { k: 'call'; call: CallExpr }
  | { k: 'if'; cond: Expr; then: Stmt[]; else: Stmt[]; line: number }
  | { k: 'let'; name: string; value: Expr; line: number }
  | { k: 'return'; line: number };

type RuleKind = 'passive' | 'cond' | 'event' | 'set' | 'const';
interface Rule {
  kind: RuleKind;
  line: number;
  hook?: PatchHook;
  hookRaw?: string;
  params: string[];
  cond?: Expr;
  body: Stmt[];
  elseBody: Stmt[];
  channel?: string;
  setKey?: string;
  setValue?: Expr;
  constName?: string;
}

class ParseError extends Error {
  constructor(
    message: string,
    public line: number,
    public col: number,
  ) {
    super(message);
  }
}

const BIN_PREC: Record<string, number> = {
  '||': 2,
  '&&': 3,
  '==': 4,
  '!=': 4,
  '===': 4,
  '!==': 4,
  '<': 5,
  '>': 5,
  '<=': 5,
  '>=': 5,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
  '%': 7,
};
const WORD_OPS: Record<string, string> = { and: '&&', AND: '&&', or: '||', OR: '||' };

class Parser {
  private p = 0;
  constructor(
    private toks: Tok[],
    private diags: PatchDiagnostic[],
  ) {}

  private peek(o = 0): Tok {
    return this.toks[Math.min(this.p + o, this.toks.length - 1)]!;
  }
  private next(): Tok {
    const t = this.peek();
    if (t.k !== 'eof') this.p += 1;
    return t;
  }
  private isOp(v: string, o = 0): boolean {
    const t = this.peek(o);
    return t.k === 'op' && t.v === v;
  }
  private isId(v: string | string[], o = 0): boolean {
    const t = this.peek(o);
    return t.k === 'id' && (Array.isArray(v) ? v.includes(t.v) : t.v === v);
  }
  private expectOp(v: string, hint?: string): Tok {
    const t = this.peek();
    if (t.k === 'op' && t.v === v) return this.next();
    throw new ParseError(hint ?? `Expected "${v}" but found ${describeTok(t)}.`, t.line, t.col);
  }
  private expectId(hint: string): Tok {
    const t = this.peek();
    if (t.k === 'id') return this.next();
    throw new ParseError(`${hint} Found ${describeTok(t)}.`, t.line, t.col);
  }
  private skipNl(): void {
    while (this.peek().k === 'nl' || this.isOp(';')) this.next();
  }
  private endStmt(): void {
    const t = this.peek();
    if (t.k === 'eof' || t.k === 'nl' || this.isOp('}')) return;
    if (this.isOp(';')) {
      this.next();
      return;
    }
    throw new ParseError(`Expected end of line but found ${describeTok(t)}.`, t.line, t.col);
  }

  parseProgram(): Rule[] {
    const rules: Rule[] = [];
    for (;;) {
      this.skipNl();
      if (this.peek().k === 'eof') break;
      const start = this.p;
      try {
        rules.push(...this.parseTop());
      } catch (err) {
        if (!(err instanceof ParseError)) throw err;
        this.diags.push({ line: err.line, column: err.col, severity: 'error', message: err.message });
        this.recover(start);
      }
    }
    return rules;
  }

  private recover(start: number): void {
    this.p = start;
    let depth = 0;
    let moved = false;
    for (;;) {
      const t = this.peek();
      if (t.k === 'eof') return;
      if (t.k === 'op' && (t.v === '(' || t.v === '{' || t.v === '[')) depth += 1;
      if (t.k === 'op' && (t.v === ')' || t.v === '}' || t.v === ']')) depth -= 1;
      if (moved && depth <= 0 && (t.k === 'nl' || (t.k === 'op' && t.v === ';'))) return;
      this.next();
      moved = true;
    }
  }

  private parseTop(): Rule[] {
    const t = this.peek();
    if (t.k === 'id') {
      switch (t.v) {
        case 'PIPE':
        case 'pipe':
          return [this.parsePipe()];
        case 'SET':
          return [this.parseSet()];
        case 'set':
          if (!this.isOp('(', 1)) return [this.parseSet()];
          break;
        case 'IF':
        case 'if':
          return [this.parseIf()];
        case 'ON':
        case 'on':
          return [this.isOp('(', 1) && this.peek(2).k === 'str' ? this.parseJsOn() : this.parsePipelineOn()];
        case 'const':
        case 'let':
        case 'var':
        case 'CONST':
          return [this.parseConst()];
        case 'ELSE':
        case 'else':
          throw new ParseError('ELSE without a matching IF on the line before.', t.line, t.col);
      }
    }
    const e = this.parseExpr();
    if (e.k !== 'call') {
      throw new ParseError('Expected a rule (PIPE / IF / ON / SET) or a call like dmg(+10%).', t.line, t.col);
    }
    this.endStmt();
    if (e.name === 'set') return [{ kind: 'set', line: e.line, params: [], body: [], elseBody: [], setKey: argName(e.args[0]), setValue: e.args[1] }];
    return [{ kind: 'passive', line: e.line, params: [], body: [{ k: 'call', call: e }], elseBody: [] }];
  }

  private parsePipe(): Rule {
    const kw = this.next();
    let channel = this.expectId('PIPE needs a channel, e.g. PIPE gun.fire -> dmg(+10%).').v;
    while (this.isOp('.')) {
      this.next();
      channel += '.' + this.expectId('Expected a channel name after ".".').v;
    }
    this.expectOp('->', 'Expected "->" after the PIPE channel, e.g. PIPE gun.fire -> dmg(+10%).');
    const chain = this.parseChain();
    let cond: Expr | undefined;
    if (this.isId(['WHEN', 'when'])) {
      this.next();
      cond = this.parseExpr();
    }
    this.endStmt();
    return { kind: cond ? 'cond' : 'passive', line: kw.line, channel, cond, params: [], body: chain, elseBody: [] };
  }

  private parseSet(): Rule {
    const kw = this.next();
    let key = this.expectId('SET needs a knob name, e.g. SET drones = 5.').v;
    while (this.isOp('.')) {
      this.next();
      key = this.expectId('Expected a knob name after ".".').v; // `SET swarm.drones = 5` → drones
    }
    if (this.isOp('=') || this.isOp('->')) this.next();
    else throw new ParseError('Expected "=" in SET, e.g. SET drones = 5.', this.peek().line, this.peek().col);
    const value = this.parseExpr();
    this.endStmt();
    return { kind: 'set', line: kw.line, params: [], body: [], elseBody: [], setKey: key, setValue: value };
  }

  private parseConst(): Rule {
    const kw = this.next();
    const name = this.expectId('Expected a constant name.').v;
    this.expectOp('=', `Expected "=" after ${name}.`);
    const value = this.parseExpr();
    this.endStmt();
    return { kind: 'const', line: kw.line, params: [], body: [], elseBody: [], constName: name, setValue: value };
  }

  private parseIf(): Rule {
    const kw = this.next();
    const cond = this.parseExpr();
    if (this.isOp('->') || this.isId(['THEN', 'then'])) {
      this.next();
      const chain = this.parseChain();
      let elseChain: Stmt[] = [];
      if (this.isId(['ELSE', 'else'])) {
        this.next();
        if (this.isOp('->')) this.next();
        elseChain = this.parseChain();
      }
      this.endStmt();
      return { kind: 'cond', line: kw.line, cond, params: [], body: chain, elseBody: elseChain };
    }
    const then = this.parseJsBody();
    let elseBody: Stmt[] = [];
    const save = this.p;
    while (this.peek().k === 'nl') this.next();
    if (this.isId('else')) {
      this.next();
      elseBody = this.parseJsBody();
    } else this.p = save;
    return { kind: 'cond', line: kw.line, cond, params: [], body: then, elseBody };
  }

  private parseJsOn(): Rule {
    const kw = this.next();
    this.expectOp('(');
    const nameTok = this.next();
    const hook = normalizeHook(nameTok.v);
    this.expectOp(',', "Expected \",\" after the hook name, e.g. on('kill', (victim) => { ... }).");
    const params: string[] = [];
    let body: Stmt[];
    if (this.isId('function')) {
      this.next();
      if (this.peek().k === 'id') this.next();
      this.parseParamList(params);
      body = this.parseJsBlock();
    } else {
      if (this.peek().k === 'id' && this.isOp('=>', 1)) params.push(this.next().v);
      else this.parseParamList(params);
      this.expectOp('=>', 'Expected "=>" in the hook callback.');
      body = this.isOp('{') ? this.parseJsBlock() : [this.parseJsStmt()];
    }
    this.expectOp(')', 'Expected ")" to close on(...).');
    this.endStmt();
    return { kind: 'event', line: kw.line, hook: hook ?? undefined, hookRaw: nameTok.v, params, body, elseBody: [] };
  }

  private parsePipelineOn(): Rule {
    const kw = this.next();
    const nameTok = this.expectId('ON needs an event name, e.g. ON kill -> reload().');
    const params: string[] = [];
    if (this.isOp('(')) this.parseParamList(params);
    this.expectOp('->', `Expected "->" after ON ${nameTok.v}.`);
    let body = this.parseChain();
    if (this.isId(['WHEN', 'when'])) {
      this.next();
      const cond = this.parseExpr();
      body = [{ k: 'if', cond, then: body, else: [], line: kw.line }];
    }
    this.endStmt();
    return { kind: 'event', line: kw.line, hook: normalizeHook(nameTok.v) ?? undefined, hookRaw: nameTok.v, params, body, elseBody: [] };
  }

  private parseParamList(into: string[]): void {
    this.expectOp('(');
    while (!this.isOp(')')) {
      into.push(this.expectId('Expected a parameter name.').v);
      if (this.isOp(',')) this.next();
      else break;
    }
    this.expectOp(')');
  }

  private parseChain(): Stmt[] {
    const out: Stmt[] = [];
    for (;;) {
      const t = this.expectId('Expected an effect like dmg(+10%) or reload().');
      let args: Expr[] = [];
      if (this.isOp('(')) args = this.parseArgs();
      out.push({ k: 'call', call: { k: 'call', name: t.v, args, line: t.line, col: t.col } });
      // allow a chain to continue on the next line if it starts with "|"
      let o = 0;
      while (this.peek(o).k === 'nl') o += 1;
      if (o > 0 && this.peek(o).k === 'op' && this.peek(o).v === '|') this.p += o;
      if (this.isOp('|') || this.isOp('->')) {
        this.next();
        continue;
      }
      return out;
    }
  }

  private parseArgs(): Expr[] {
    this.expectOp('(');
    const args: Expr[] = [];
    while (!this.isOp(')')) {
      args.push(this.parseExpr());
      if (this.isOp(',')) this.next();
      else break;
    }
    this.expectOp(')', 'Expected ")" to close the argument list.');
    return args;
  }

  private parseJsBlock(): Stmt[] {
    this.expectOp('{');
    const out: Stmt[] = [];
    while (!this.isOp('}')) {
      if (this.peek().k === 'eof') throw new ParseError('Missing "}" to close the block.', this.peek().line, this.peek().col);
      if (this.isOp(';')) {
        this.next();
        continue;
      }
      out.push(this.parseJsStmt());
    }
    this.expectOp('}');
    return out;
  }

  private parseJsBody(): Stmt[] {
    return this.isOp('{') ? this.parseJsBlock() : [this.parseJsStmt()];
  }

  private parseJsStmt(): Stmt {
    const t = this.peek();
    if (this.isId('if')) {
      this.next();
      const cond = this.parseExpr();
      const then = this.parseJsBody();
      let els: Stmt[] = [];
      if (this.isId('else')) {
        this.next();
        els = this.parseJsBody();
      }
      return { k: 'if', cond, then, else: els, line: t.line };
    }
    if (this.isId(['const', 'let', 'var'])) {
      this.next();
      const name = this.expectId('Expected a variable name.').v;
      this.expectOp('=');
      const value = this.parseExpr();
      if (this.isOp(';')) this.next();
      return { k: 'let', name, value, line: t.line };
    }
    if (this.isId('return')) {
      this.next();
      if (!this.isOp(';') && !this.isOp('}')) this.parseExpr();
      if (this.isOp(';')) this.next();
      return { k: 'return', line: t.line };
    }
    const e = this.parseExpr();
    if (e.k !== 'call') throw new ParseError('Only calls, if/else, const and return are allowed inside a hook.', t.line, t.col);
    if (this.isOp(';')) this.next();
    return { k: 'call', call: e };
  }

  parseExpr(minPrec = 0): Expr {
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      let op: string | null = null;
      if (t.k === 'op' && BIN_PREC[t.v] !== undefined) op = t.v;
      else if (t.k === 'id' && WORD_OPS[t.v]) op = WORD_OPS[t.v]!;
      if (!op) break;
      const prec = BIN_PREC[op]!;
      if (prec < minPrec) break;
      this.next();
      const right = this.parseExpr(prec + 1);
      left = { k: 'bin', op, l: left, r: right, line: t.line };
    }
    if (minPrec === 0 && this.isOp('?')) {
      const q = this.next();
      const a = this.parseExpr();
      this.expectOp(':', 'Expected ":" in the ternary (cond ? a : b).');
      const b = this.parseExpr();
      left = { k: 'tern', c: left, a, b, line: q.line };
    }
    return left;
  }

  private parseUnary(): Expr {
    const t = this.peek();
    if ((t.k === 'op' && (t.v === '!' || t.v === '-' || t.v === '+')) || (t.k === 'id' && (t.v === 'not' || t.v === 'NOT'))) {
      this.next();
      const op = t.v === 'not' || t.v === 'NOT' ? '!' : t.v;
      const e = this.parseUnary();
      if (op === '+') return e;
      if (op === '-' && e.k === 'num') return { ...e, v: -e.v };
      return { k: 'un', op, e, line: t.line };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let e = this.parsePrimary();
    for (;;) {
      if (this.isOp('.')) {
        this.next();
        const prop = this.expectId('Expected a property name after ".".');
        e = { k: 'mem', obj: e, prop: prop.v, line: prop.line };
        continue;
      }
      if (this.isOp('(') && (e.k === 'id' || e.k === 'mem')) {
        const name = dotted(e);
        if (!name) throw new ParseError('Only named functions can be called.', this.peek().line, this.peek().col);
        const args = this.parseArgs();
        const fn = name.startsWith('Math.') ? name.slice(5) : name;
        e = { k: 'call', name: fn, args, line: e.line, col: e.k === 'id' ? e.col : 1 };
        continue;
      }
      return e;
    }
  }

  private parsePrimary(): Expr {
    const t = this.next();
    if (t.k === 'num') return { k: 'num', v: t.n ?? 0, pct: !!t.pct, line: t.line };
    if (t.k === 'str') return { k: 'str', v: t.v, line: t.line };
    if (t.k === 'id') {
      if (t.v === 'true' || t.v === 'false') return { k: 'bool', v: t.v === 'true', line: t.line };
      if (t.v === 'null' || t.v === 'undefined') return { k: 'null', line: t.line };
      return { k: 'id', name: t.v, line: t.line, col: t.col };
    }
    if (t.k === 'op' && t.v === '(') {
      const e = this.parseExpr();
      this.expectOp(')', 'Expected ")".');
      return e;
    }
    if (t.k === 'op' && t.v === '{') {
      const props: Array<{ key: string; value: Expr }> = [];
      while (!this.isOp('}')) {
        const k = this.next();
        if (k.k !== 'id' && k.k !== 'str') throw new ParseError('Expected a property key.', k.line, k.col);
        this.expectOp(':', 'Expected ":" after the property key.');
        props.push({ key: k.v, value: this.parseExpr() });
        if (this.isOp(',')) this.next();
        else break;
      }
      this.expectOp('}', 'Expected "}" to close the object.');
      return { k: 'obj', props, line: t.line };
    }
    throw new ParseError(`Unexpected ${describeTok(t)}.`, t.line, t.col);
  }
}

function describeTok(t: Tok): string {
  if (t.k === 'eof') return 'end of patch';
  if (t.k === 'nl') return 'end of line';
  if (t.k === 'str') return `string "${t.v}"`;
  return `"${t.v}"`;
}

function dotted(e: Expr): string | null {
  if (e.k === 'id') return e.name;
  if (e.k === 'mem') {
    const base = dotted(e.obj);
    return base ? `${base}.${e.prop}` : null;
  }
  return null;
}

function argName(e: Expr | undefined): string | undefined {
  if (!e) return undefined;
  if (e.k === 'str') return e.v;
  if (e.k === 'id') return e.name;
  return undefined;
}

export function normalizeHook(raw: string): PatchHook | null {
  let s = raw.trim();
  if (/^on[A-Z]/.test(s)) s = s.slice(2);
  return HOOK_ALIASES[s.toLowerCase()] ?? null;
}

// ───────────────────────────────────────────────────────────── static helpers

type ConstEnv = Map<string, unknown>;

function hasPct(e: Expr): boolean {
  switch (e.k) {
    case 'num':
      return e.pct;
    case 'un':
      return hasPct(e.e);
    case 'bin':
      return hasPct(e.l) || hasPct(e.r);
    case 'tern':
      return hasPct(e.a) || hasPct(e.b);
    default:
      return false;
  }
}

/** Constant-fold an expression. Unknown runtime values → undefined. Ternaries with unknown conditions take the larger branch (conservative CPU). */
function constEval(e: Expr, consts: ConstEnv): unknown {
  switch (e.k) {
    case 'num':
      return e.pct ? e.v / 100 : e.v;
    case 'str':
      return e.v;
    case 'bool':
      return e.v;
    case 'null':
      return null;
    case 'id':
      return consts.has(e.name) ? consts.get(e.name) : undefined;
    case 'un': {
      const v = constEval(e.e, consts);
      if (v === undefined) return undefined;
      return e.op === '!' ? !v : -toNum(v);
    }
    case 'bin': {
      const l = constEval(e.l, consts);
      const r = constEval(e.r, consts);
      if (l === undefined || r === undefined) return undefined;
      return binop(e.op, l, r);
    }
    case 'tern': {
      const c = constEval(e.c, consts);
      if (c !== undefined) return constEval(c ? e.a : e.b, consts);
      const a = constEval(e.a, consts);
      const b = constEval(e.b, consts);
      if (typeof a === 'number' && typeof b === 'number') return Math.max(a, b);
      return a ?? b;
    }
    case 'call': {
      const args = e.args.map((a) => constEval(a, consts));
      if (args.some((a) => a === undefined)) return undefined;
      return mathCall(e.name, args);
    }
    default:
      return undefined;
  }
}

function mathCall(name: string, args: unknown[]): unknown {
  const n = args.map(toNum);
  switch (name) {
    case 'min':
      return n.length ? Math.min(...n) : 0;
    case 'max':
      return n.length ? Math.max(...n) : 0;
    case 'clamp':
      return Math.min(Math.max(n[0] ?? 0, n[1] ?? 0), n[2] ?? 0);
    case 'abs':
      return Math.abs(n[0] ?? 0);
    case 'round':
      return Math.round(n[0] ?? 0);
    case 'floor':
      return Math.floor(n[0] ?? 0);
    case 'ceil':
      return Math.ceil(n[0] ?? 0);
    default:
      return undefined;
  }
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : v > 0 ? 1e9 : -1e9;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const f = parseFloat(v);
    return Number.isFinite(f) ? f : 0;
  }
  return 0;
}

function binop(op: string, l: unknown, r: unknown): unknown {
  switch (op) {
    case '&&':
      return l ? r : l;
    case '||':
      return l ? l : r;
    case '+':
      return typeof l === 'string' || typeof r === 'string' ? String(l) + String(r) : toNum(l) + toNum(r);
    case '-':
      return toNum(l) - toNum(r);
    case '*':
      return toNum(l) * toNum(r);
    case '/': {
      const d = toNum(r);
      return d === 0 ? 0 : toNum(l) / d;
    }
    case '%': {
      const d = toNum(r);
      return d === 0 ? 0 : toNum(l) % d;
    }
    case '<':
      return typeof l === 'string' && typeof r === 'string' ? l < r : toNum(l) < toNum(r);
    case '>':
      return typeof l === 'string' && typeof r === 'string' ? l > r : toNum(l) > toNum(r);
    case '<=':
      return typeof l === 'string' && typeof r === 'string' ? l <= r : toNum(l) <= toNum(r);
    case '>=':
      return typeof l === 'string' && typeof r === 'string' ? l >= r : toNum(l) >= toNum(r);
    case '==':
    case '===':
      return looseEq(l, r, op === '===');
    case '!=':
    case '!==':
      return !looseEq(l, r, op === '!==');
    default:
      return undefined;
  }
}

function looseEq(l: unknown, r: unknown, strict: boolean): boolean {
  if (strict) return l === r;
  if ((l === null || l === undefined) && (r === null || r === undefined)) return true;
  if (typeof l === 'object' || typeof r === 'object') return l === r;
  if (typeof l === typeof r) return l === r;
  return toNum(l) === toNum(r);
}

function countNodes(e: Expr): number {
  switch (e.k) {
    case 'un':
      return 1 + countNodes(e.e);
    case 'bin':
      return 1 + countNodes(e.l) + countNodes(e.r);
    case 'tern':
      return 1 + countNodes(e.c) + countNodes(e.a) + countNodes(e.b);
    case 'mem':
      return 1 + countNodes(e.obj);
    case 'call':
      return 1 + e.args.reduce((s, a) => s + countNodes(a), 0);
    case 'obj':
      return 1 + e.props.reduce((s, p) => s + countNodes(p.value), 0);
    default:
      return 1;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ───────────────────────────────────────────────────────────── modifiers

export const NEUTRAL_MODIFIERS: Readonly<Required<Omit<PatchEffectModifiers, 'abilityParams'>>> = {
  damageMul: 1,
  fireRateMul: 1,
  reloadMul: 1,
  spreadMul: 1,
  moveSpeedMul: 1,
  abilityCooldownMul: 1,
  abilityDurationMul: 1,
  abilityRadiusMul: 1,
  shieldRegenPerSec: 0,
  healthRegenPerSec: 0,
  hackSpeedMul: 1,
  pingIntervalSec: 0,
};

/** Combine modifier sets: multipliers multiply, regen adds, ping takes the shortest non-zero interval. */
export function mergeModifiers(...sets: Array<PatchEffectModifiers | undefined>): PatchEffectModifiers {
  const out: PatchEffectModifiers = {};
  for (const m of sets) {
    if (!m) continue;
    for (const field of Object.values(STATS).map((s) => s.field)) {
      const v = m[field];
      if (v !== undefined) out[field] = (out[field] ?? 1) * v;
    }
    if (m.shieldRegenPerSec) out.shieldRegenPerSec = (out.shieldRegenPerSec ?? 0) + m.shieldRegenPerSec;
    if (m.healthRegenPerSec) out.healthRegenPerSec = (out.healthRegenPerSec ?? 0) + m.healthRegenPerSec;
    if (m.pingIntervalSec && m.pingIntervalSec > 0) {
      out.pingIntervalSec = out.pingIntervalSec ? Math.min(out.pingIntervalSec, m.pingIntervalSec) : m.pingIntervalSec;
    }
    if (m.abilityParams) out.abilityParams = { ...(out.abilityParams ?? {}), ...m.abilityParams };
  }
  return out;
}

/** Apply the safety rails. Always returns every numeric field filled in. */
export function clampModifiers(m: PatchEffectModifiers): PatchEffectModifiers {
  const out: PatchEffectModifiers = { ...NEUTRAL_MODIFIERS };
  for (const field of Object.keys(MUL_CLAMP) as MulField[]) {
    const [lo, hi] = MUL_CLAMP[field];
    out[field] = round3(Math.min(hi, Math.max(lo, m[field] ?? 1)));
  }
  out.shieldRegenPerSec = round3(Math.min(MAX_SHIELD_REGEN, Math.max(0, m.shieldRegenPerSec ?? 0)));
  out.healthRegenPerSec = round3(Math.min(MAX_HEALTH_REGEN, Math.max(0, m.healthRegenPerSec ?? 0)));
  out.pingIntervalSec = m.pingIntervalSec ? Math.max(MIN_PING_INTERVAL, m.pingIntervalSec) : 0;
  if (m.abilityParams && Object.keys(m.abilityParams).length) out.abilityParams = { ...m.abilityParams };
  return out;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** "+20% damage", "-15% reload time", "+3 shield/s", "ping every 8s". */
export function describeModifiers(m: PatchEffectModifiers): string[] {
  const out: string[] = [];
  for (const key of Object.keys(STATS) as StatKey[]) {
    const s = STATS[key];
    const v = m[s.field];
    if (v === undefined || Math.abs(v - 1) < 0.0005) continue;
    const pct = Math.round((v - 1) * 100);
    out.push(`${pct > 0 ? '+' : ''}${pct}% ${s.label}`);
  }
  if (m.shieldRegenPerSec) out.push(`+${round1(m.shieldRegenPerSec)} shield/s`);
  if (m.healthRegenPerSec) out.push(`+${round1(m.healthRegenPerSec)} hp/s`);
  if (m.pingIntervalSec) out.push(`radar ping every ${round1(m.pingIntervalSec)}s`);
  for (const [k, v] of Object.entries(m.abilityParams ?? {})) out.push(`${k} = ${v}`);
  return out;
}

// ───────────────────────────────────────────────────────────── semantic analysis

interface StatEffect {
  stat: StatKey | 'regenShield' | 'regenHp' | 'ping';
  /** % for StatKey, per-second for regen, seconds for ping. */
  value: number;
  /** For event-scoped stat buffs. */
  seconds?: number;
}

interface CompiledArtifacts {
  rules: Rule[];
  consts: ConstEnv;
}

interface Analyzer {
  diags: PatchDiagnostic[];
  consts: ConstEnv;
  ability?: AbilitySpec;
  cpuLines: CpuLine[];
  hooks: Set<PatchHook>;
  summary: string[];
}

/** Resolve a call into a stat effect, or null if it isn't one (reload() action etc.). Pushes diagnostics. */
function resolveStatCall(call: CallExpr, an: Analyzer, inEvent: boolean): StatEffect | null {
  const name = call.name;
  const diag = (severity: PatchDiagnostic['severity'], message: string) =>
    an.diags.push({ line: call.line, column: call.col, severity, message });

  if (name === 'regen') {
    const which = argName(call.args[0]);
    const kind = which === 'shield' || which === 'armor' ? 'regenShield' : which === 'hp' || which === 'health' ? 'regenHp' : null;
    if (!kind) {
      diag('error', 'regen() needs shield or hp first, e.g. regen(shield, 3).');
      return null;
    }
    const v = call.args[1] ? constEval(call.args[1], an.consts) : 2;
    if (typeof v !== 'number') {
      diag('error', 'regen() needs a constant amount per second, e.g. regen(shield, 3).');
      return null;
    }
    const cap = kind === 'regenShield' ? MAX_SHIELD_REGEN : MAX_HEALTH_REGEN;
    if (v <= 0 || v > cap) diag('warning', `regen amount clamped to 0.5–${cap}/s.`);
    const seconds = inEvent ? durationArg(call.args[2], an, call) : undefined;
    return { stat: kind, value: Math.min(cap, Math.max(0.5, v)), seconds };
  }
  if (name === 'ping') {
    const v = call.args[0] ? constEval(call.args[0], an.consts) : 10;
    if (typeof v !== 'number') {
      diag('error', 'ping() needs a constant interval, e.g. ping(10s).');
      return null;
    }
    if (v < MIN_PING_INTERVAL) diag('warning', `ping interval raised to the ${MIN_PING_INTERVAL}s minimum.`);
    const seconds = inEvent ? durationArg(call.args[1], an, call) : undefined;
    return { stat: 'ping', value: Math.max(MIN_PING_INTERVAL, v), seconds };
  }

  let statName: string | undefined = name;
  let pctArg = call.args[0];
  let durArg = call.args[1];
  if (name === 'boost') {
    statName = argName(call.args[0]);
    pctArg = call.args[1];
    durArg = call.args[2];
  }
  const stat = statName ? STAT_ALIASES[statName] : undefined;
  if (!stat) {
    diag('error', `boost() doesn't know "${statName ?? '?'}". Try: ${Object.keys(STATS).join(', ')}.`);
    return null;
  }
  if (name === 'reload' && (!pctArg || (typeof constEval(pctArg, an.consts) !== 'number' && !hasPct(pctArg)))) return null; // action form
  if (!pctArg) {
    diag('error', `${name}() needs a percentage, e.g. ${name}(${STATS[stat].good > 0 ? '+' : '-'}15%).`);
    return null;
  }
  const raw = constEval(pctArg, an.consts);
  if (typeof raw !== 'number') {
    diag('error', `${name}() needs a constant percentage like +15% (runtime values can't be priced in CPU).`);
    return null;
  }
  let pct = hasPct(pctArg) ? raw * 100 : raw;
  if (!hasPct(pctArg) && Math.abs(pct) > 0 && Math.abs(pct) < 2) {
    diag('info', `${name}(${raw}) means ${raw > 0 ? '+' : ''}${raw}%. Did you mean ${name}(${raw > 0 ? '+' : ''}${Math.round(raw * 100 - 100) || Math.round(raw * 100)}%)?`);
  }
  if (Math.abs(pct) > MAX_EFFECT_PCT) {
    diag('warning', `${name}() clamped to ±${MAX_EFFECT_PCT}%.`);
    pct = Math.sign(pct) * MAX_EFFECT_PCT;
  }
  pct = round1(pct);
  if (pct === 0) diag('info', `${name}(0%) does nothing.`);
  const seconds = inEvent ? durationArg(durArg, an, call) : undefined;
  return { stat, value: pct, seconds };
}

function durationArg(e: Expr | undefined, an: Analyzer, call: CallExpr): number {
  if (!e) return 3;
  const v = constEval(e, an.consts);
  if (typeof v !== 'number') {
    an.diags.push({ line: call.line, severity: 'error', message: `${call.name}(): the buff duration must be a constant like 4s.` });
    return 3;
  }
  if (v < 1 || v > 8) an.diags.push({ line: call.line, severity: 'warning', message: 'Event buffs last 1–8 s; clamped.' });
  return Math.min(8, Math.max(1, v));
}

function statCost(fx: StatEffect): number {
  if (fx.stat === 'regenShield') return fx.value * 6;
  if (fx.stat === 'regenHp') return fx.value * 8;
  if (fx.stat === 'ping') return 140 / fx.value;
  const s = STATS[fx.stat];
  const improving = Math.sign(fx.value) === s.good;
  return improving ? Math.abs(fx.value) * s.weight : -0.5 * Math.abs(fx.value) * s.weight;
}

function statToModifiers(fx: StatEffect): PatchEffectModifiers {
  if (fx.stat === 'regenShield') return { shieldRegenPerSec: fx.value };
  if (fx.stat === 'regenHp') return { healthRegenPerSec: fx.value };
  if (fx.stat === 'ping') return { pingIntervalSec: fx.value };
  return { [STATS[fx.stat].field]: 1 + fx.value / 100 };
}

function statLabel(fx: StatEffect): string {
  if (fx.stat === 'regenShield') return `regen shield ${fx.value}/s`;
  if (fx.stat === 'regenHp') return `regen hp ${fx.value}/s`;
  if (fx.stat === 'ping') return `ping every ${fx.value}s`;
  return `${fx.value > 0 ? '+' : ''}${fx.value}% ${STATS[fx.stat].label}`;
}

function actionCost(call: CallExpr, consts: ConstEnv): number {
  const n = (i: number, d: number) => {
    const v = call.args[i] ? constEval(call.args[i]!, consts) : d;
    return typeof v === 'number' ? v : d;
  };
  switch (call.name) {
    case 'reveal':
      return 3 + 1.2 * Math.min(8, n(1, 4));
    case 'mark':
    case 'tag':
      return 4;
    case 'fork':
      return 5 * Math.min(5, Math.max(1, n(0, 2)));
    case 'regenShield':
      return 3 + 0.6 * Math.min(25, n(1, 10));
    case 'heal':
      return 4 + 0.7 * Math.min(20, n(0, 10));
    case 'reload':
      return 9;
    case 'burst':
    case 'bonusDamage':
      return 2 + 0.6 * Math.min(15, n(0, 8));
    default:
      return 0;
  }
}

const KNOWN_FNS = new Set([...STAT_FNS, ...ACTION_FNS, ...QUERY_FNS, 'set']);

/** Validate expressions: unknown functions, statements in expression position, unknown identifiers. */
function checkExpr(e: Expr, an: Analyzer, scope: Set<string>): void {
  switch (e.k) {
    case 'id':
      if (!scope.has(e.name) && !an.consts.has(e.name) && !CONTEXT_GLOBALS.has(e.name)) {
        an.diags.push({
          line: e.line,
          column: e.col,
          severity: 'warning',
          message: `Unknown name "${e.name}" (reads as 0). Known: hp, shield, ads, dist, moving, enemies, ammo, inCover, me…`,
        });
      }
      return;
    case 'mem':
      checkExpr(e.obj, an, scope);
      return;
    case 'un':
      checkExpr(e.e, an, scope);
      return;
    case 'bin':
      checkExpr(e.l, an, scope);
      checkExpr(e.r, an, scope);
      return;
    case 'tern':
      checkExpr(e.c, an, scope);
      checkExpr(e.a, an, scope);
      checkExpr(e.b, an, scope);
      return;
    case 'obj':
      e.props.forEach((p) => checkExpr(p.value, an, scope));
      return;
    case 'call':
      if (!QUERY_FNS.has(e.name)) {
        an.diags.push({
          line: e.line,
          column: e.col,
          severity: 'error',
          message: KNOWN_FNS.has(e.name)
            ? `${e.name}() is an effect — use it as its own statement, not inside an expression.`
            : `Unknown function ${e.name}().`,
        });
      }
      e.args.forEach((a) => checkExpr(a, an, scope));
      return;
    default:
      return;
  }
}

/** Walk statements: validate + price. Returns base cost (before the rule-level discount). */
function analyzeStmts(
  stmts: Stmt[],
  an: Analyzer,
  mode: 'passive' | 'cond' | 'event',
  scope: Set<string>,
  out: { passive: PatchEffectModifiers[]; labels: string[] },
  nestedMul = 1,
): number {
  let cost = 0;
  for (const s of stmts) {
    if (s.k === 'return') continue;
    if (s.k === 'let') {
      checkExpr(s.value, an, scope);
      scope.add(s.name);
      continue;
    }
    if (s.k === 'if') {
      checkExpr(s.cond, an, scope);
      const condCost = countNodes(s.cond) * COND_NODE_COST;
      const inner = analyzeStmts(s.then, an, mode, scope, out, nestedMul * NESTED_IF_DISCOUNT) +
        analyzeStmts(s.else, an, mode, scope, out, nestedMul * NESTED_IF_DISCOUNT);
      cost += condCost + inner;
      if (mode === 'passive') {
        an.diags.push({ line: s.line, severity: 'error', message: 'Internal: nested if in passive context.' });
      }
      continue;
    }
    const call = s.call;
    call.args.forEach((a, i) => {
      const symbolArg = i === 0 && a.k === 'id' && (call.name === 'regen' || call.name === 'boost');
      if (!symbolArg) checkExpr(a, an, scope);
    });
    if (call.name === 'set') {
      an.diags.push({ line: call.line, severity: 'error', message: 'set() is a static knob — put it on its own line, outside IF/ON.' });
      continue;
    }
    if (STAT_FNS.has(call.name)) {
      const fx = resolveStatCall(call, an, mode === 'event');
      if (fx) {
        const c = statCost(fx) * nestedMul;
        cost += c;
        const label = statLabel(fx) + (fx.seconds ? ` for ${fx.seconds}s` : '');
        out.labels.push(label);
        if (mode === 'passive') out.passive.push(statToModifiers(fx));
        continue;
      }
      if (call.name !== 'reload') continue; // error already reported
    }
    if (ACTION_FNS.has(call.name) || call.name === 'reload') {
      if (mode !== 'event') {
        an.diags.push({
          line: call.line,
          column: call.col,
          severity: 'error',
          message: `${call.name}() is an action — bind it to an event, e.g. ON ${call.name === 'reload' ? 'arrive' : 'kill'} -> ${call.name}(${call.name === 'reload' ? '' : '…'})${mode === 'cond' ? ' WHEN <your condition>' : ''}.`,
        });
        continue;
      }
      if (call.name === 'fork' && an.ability && an.ability.id !== 'fork_bomb') {
        an.diags.push({ line: call.line, severity: 'warning', message: 'fork() only does something with FORK_BOMB equipped.' });
      }
      if (call.name === 'regenShield' && call.args[0] && call.args[0].k === 'call' && call.args[0].name === 'inside' && an.ability && an.ability.id !== 'kernel_shield') {
        an.diags.push({ line: call.line, severity: 'info', message: 'inside() means "inside your KERNEL_SHIELD dome"; without it, it targets just you.' });
      }
      cost += actionCost(call, an.consts) * nestedMul;
      out.labels.push(`${call.name}()`);
      continue;
    }
    if (QUERY_FNS.has(call.name)) {
      an.diags.push({ line: call.line, severity: 'warning', message: `${call.name}() returns a value but it's unused here.` });
      continue;
    }
    an.diags.push({ line: call.line, column: call.col, severity: 'error', message: unknownFnMessage(call.name) });
  }
  return cost;
}

function unknownFnMessage(name: string): string {
  const all = [...KNOWN_FNS];
  const close = all.find((f) => levenshtein(f.toLowerCase(), name.toLowerCase()) <= 2);
  return close ? `Unknown function ${name}(). Did you mean ${close}()?` : `Unknown function ${name}().`;
}

const CANONICAL_EVENTS = ['kill', 'arrive', 'hit', 'damageTaken', 'targetFound', 'weaponHit', 'reload', 'hackComplete', 'shieldBreak', 'cast', 'expire', 'tick'];

function unknownHookMessage(raw: string): string {
  const close = CANONICAL_EVENTS.find((f) => levenshtein(f.toLowerCase(), raw.toLowerCase()) <= 2);
  return `Unknown event "${raw}".${close ? ` Did you mean ${close}?` : ''} Events: ${CANONICAL_EVENTS.join(', ')}.`;
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i += 1)
    for (let j = 1; j <= b.length; j += 1)
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length]![b.length]!;
}

/** CPU cost of moving an ability knob from its default to `value` (negative = refund). */
export function estimateParamCpu(abilityId: AbilityId, key: string, value: number): number {
  const p = ABILITIES[abilityId].params.find((x) => x.key === key);
  if (!p) return 0;
  const steps = Math.round((value - p.value) / p.step);
  return steps * p.cpuPerStep;
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export interface CompileOptions {
  abilityId?: AbilityId;
  ownerId?: PlayerId;
  title?: string;
  id?: string;
  now?: number;
}

const artifactCache = new Map<string, CompiledArtifacts>();

/**
 * Pure compile: parse, validate, price and summarise a PatchLang source.
 * Deterministic for (source, abilityId) — the host can recompile a client's patch to verify CPU.
 */
export function compilePatch(source: string, opts: CompileOptions = {}): CompileResult {
  const diags: PatchDiagnostic[] = [];
  const toks = tokenize(source, diags);
  const rules = new Parser(toks, diags).parseProgram();
  const ability = opts.abilityId ? ABILITIES[opts.abilityId] : undefined;
  const an: Analyzer = { diags, consts: new Map(), ability, cpuLines: [], hooks: new Set(), summary: [] };
  const passiveMods: PatchEffectModifiers[] = [];
  const params: Record<string, number> = {};
  let savings = 0;

  for (const rule of rules) {
    if (rule.kind === 'const') {
      const v = rule.setValue ? constEval(rule.setValue, an.consts) : undefined;
      if (v === undefined) diags.push({ line: rule.line, severity: 'error', message: `const ${rule.constName} must be a constant value.` });
      else an.consts.set(rule.constName!, v);
      continue;
    }
    if (rule.kind === 'set') {
      const key = rule.setKey;
      if (!key) {
        diags.push({ line: rule.line, severity: 'error', message: 'SET needs a knob name.' });
        continue;
      }
      if (!ability) {
        diags.push({ line: rule.line, severity: 'error', message: 'SET needs an equipped ability.' });
        continue;
      }
      const spec = ability.params.find((p) => p.key === key || p.key.toLowerCase() === key.toLowerCase());
      if (!spec) {
        diags.push({
          line: rule.line,
          severity: 'error',
          message: `${ability.name} has no knob "${key}". Knobs: ${ability.params.map((p) => p.key).join(', ')}.`,
        });
        continue;
      }
      const raw = rule.setValue ? constEval(rule.setValue, an.consts) : undefined;
      if (typeof raw !== 'number') {
        diags.push({ line: rule.line, severity: 'error', message: `SET ${spec.key} needs a number.` });
        continue;
      }
      let v = Math.min(spec.max, Math.max(spec.min, raw));
      if (v !== raw) diags.push({ line: rule.line, severity: 'warning', message: `${spec.key} clamped to ${spec.min}–${spec.max}${spec.unit}.` });
      const snapped = Math.round(v / spec.step) * spec.step;
      if (Math.abs(snapped - v) > 1e-6) diags.push({ line: rule.line, severity: 'info', message: `${spec.key} snapped to step ${spec.step}: ${round3(snapped)}.` });
      v = round3(snapped);
      if (params[spec.key] !== undefined) diags.push({ line: rule.line, severity: 'warning', message: `${spec.key} is set twice; the last one wins.` });
      params[spec.key] = v;
      continue;
    }

    const scope = new Set<string>();
    if (rule.kind === 'passive' && rule.channel && !PIPE_CHANNELS.has(rule.channel)) {
      diags.push({ line: rule.line, severity: 'warning', message: `Unknown channel "${rule.channel}" (still applies globally). Try gun.fire, gun.reload, move, ability, hack, radar.` });
    }
    const labels: string[] = [];
    const sink = { passive: passiveMods, labels };
    let base = 0;
    let mul = 1;
    let scopeLabel: CpuLine['scope'] = 'passive';
    let header = '';

    if (rule.kind === 'passive') {
      base = analyzeStmts(rule.body, an, 'passive', scope, sink);
      header = rule.channel ? `PIPE ${rule.channel}` : 'always-on';
    } else if (rule.kind === 'cond') {
      checkExpr(rule.cond!, an, scope);
      const sinkC = { passive: [] as PatchEffectModifiers[], labels };
      base = countNodes(rule.cond!) * COND_NODE_COST +
        analyzeStmts(rule.body, an, 'cond', scope, sinkC) +
        analyzeStmts(rule.elseBody, an, 'cond', scope, sinkC);
      mul = SMART_DISCOUNT;
      scopeLabel = 'conditional';
      header = 'IF';
    } else if (rule.kind === 'event') {
      if (!rule.hook) {
        diags.push({
          line: rule.line,
          severity: 'error',
          message: unknownHookMessage(rule.hookRaw ?? '?'),
        });
        continue;
      }
      an.hooks.add(rule.hook);
      if (ability && !UNIVERSAL_HOOKS.includes(rule.hook) && !ability.hooks.includes(rule.hook as AbilityHookPoint)) {
        diags.push({
          line: rule.line,
          severity: 'warning',
          message: `${ability.name} never fires ${rule.hook}. Its hooks: ${ability.hooks.join(', ')} (+ universal: kill, damageTaken, weaponHit, reload, hackComplete).`,
        });
      }
      const pname = rule.params[0] ?? HOOK_DEFAULT_PARAM[rule.hook];
      scope.add(pname);
      rule.params.forEach((p) => scope.add(p));
      base = 2 + analyzeStmts(rule.body, an, 'event', scope, sink);
      mul = rule.hook === 'onTick' ? TICK_DISCOUNT : SMART_DISCOUNT;
      scopeLabel = 'event';
      header = `ON ${rule.hook.replace(/^on/, '').replace(/^./, (c) => c.toLowerCase())}`;
    }

    if (!labels.length) continue; // nothing priced (errors already reported)
    const cost = base > 0 ? base * mul : base; // refunds aren't discounted
    if (base > 0) savings += base - cost;
    const label = `${header}${labels.length ? ' → ' + labels.join(' | ') : ''}`;
    an.cpuLines.push({ line: rule.line, label, cost: round1(cost), baseCost: round1(base), scope: scopeLabel });
    an.summary.push(label);
  }

  // knob costs
  if (ability) {
    for (const [key, value] of Object.entries(params)) {
      const c = estimateParamCpu(ability.id, key, value);
      const p = ability.params.find((x) => x.key === key)!;
      const line = rules.find((r) => r.kind === 'set' && (r.setKey === key || r.setKey?.toLowerCase() === key.toLowerCase()))?.line ?? 1;
      an.cpuLines.push({ line, label: `SET ${key} = ${value}${p.unit} (default ${p.value})`, cost: c, baseCost: c, scope: 'knob' });
      an.summary.push(`${p.label}: ${p.value} → ${value}${p.unit}`);
    }
  }

  const rawCost = an.cpuLines.reduce((s, l) => s + l.cost, 0);
  const hasContent = an.cpuLines.length > 0;
  const cpuCost = hasContent ? Math.max(1, Math.round(rawCost)) : 0;
  if (!hasContent && !diags.some((d) => d.severity === 'error')) {
    diags.push({ line: 1, severity: 'info', message: 'Empty patch. Click a recipe chip or type e.g.  IF ads -> spread(-30%)' });
  }
  if (cpuCost > CPU_BUDGET) {
    diags.push({ line: 1, severity: 'error', message: `This patch alone needs ${cpuCost} CPU — the budget is ${CPU_BUDGET}. Make effects conditional (IF/ON) to save 40%.` });
  }

  const modifiers = clampModifiers(mergeModifiers(...passiveMods));
  if (Object.keys(params).length) modifiers.abilityParams = { ...params };
  const errors = diags.some((d) => d.severity === 'error');
  diags.sort((a, b) => a.line - b.line || sevRank(a.severity) - sevRank(b.severity));

  const firstHook = rules.find((r) => r.kind === 'event' && r.hook)?.hook;
  const target: PatchProgram['target'] =
    firstHook && !(['onKill', 'onReload', 'onHackComplete', 'onShieldBreak', 'onWeaponHit'] as PatchHook[]).includes(firstHook)
      ? (firstHook as AbilityHookPoint)
      : 'passive';
  const hash = fnv1a(`${opts.abilityId ?? ''}|${source}`);
  const program: PatchProgram = {
    id: opts.id ?? `patch-${hash}`,
    ownerId: opts.ownerId ?? 'local',
    target,
    abilityId: opts.abilityId,
    title: opts.title?.trim() || deriveTitle(source, an.summary),
    source,
    status: errors ? 'error' : 'draft',
    cpuCost,
    modifiers,
    diagnostics: diags,
    compiledAt: opts.now ?? Date.now(),
  };
  if (!errors) artifactCache.set(hash, { rules, consts: an.consts });
  if (artifactCache.size > 64) artifactCache.delete(artifactCache.keys().next().value!);

  return {
    ok: !errors,
    program,
    cpuLines: an.cpuLines,
    savings: round1(savings),
    params,
    hooks: [...an.hooks],
    summary: an.summary,
  };
}

function sevRank(s: PatchDiagnostic['severity']): number {
  return s === 'error' ? 0 : s === 'warning' ? 1 : 2;
}

function deriveTitle(source: string, summary: string[]): string {
  const comment = source.split('\n').find((l) => /^\s*(\/\/|#)/.test(l));
  if (comment) return comment.replace(/^\s*(\/\/|#)\s*/, '').slice(0, 40) || 'Untitled patch';
  return (summary[0] ?? 'Untitled patch').slice(0, 40);
}

function getArtifacts(program: PatchProgram): CompiledArtifacts | null {
  const hash = fnv1a(`${program.abilityId ?? ''}|${program.source}`);
  const hit = artifactCache.get(hash);
  if (hit) return hit;
  const res = compilePatch(program.source, { abilityId: program.abilityId });
  return res.ok ? artifactCache.get(hash) ?? null : null;
}

// ───────────────────────────────────────────────────────────── runtime interpreter

class EvalBudgetError extends Error {}

interface RunState {
  budget: number;
  mods: PatchEffectModifiers[];
  actions: PatchRuntimeAction[];
  buffs: Array<{ fx: StatEffect; key: string }>;
  logs: string[];
  returned: boolean;
}

type Scope = Map<string, unknown>;

function lookup(name: string, scopes: Scope[]): unknown {
  for (let i = scopes.length - 1; i >= 0; i -= 1) if (scopes[i]!.has(name)) return scopes[i]!.get(name);
  return 0;
}

function evalExpr(e: Expr, scopes: Scope[], st: RunState): unknown {
  if ((st.budget -= 1) < 0) throw new EvalBudgetError();
  switch (e.k) {
    case 'num':
      return e.pct ? e.v / 100 : e.v;
    case 'str':
      return e.v;
    case 'bool':
      return e.v;
    case 'null':
      return null;
    case 'id':
      return lookup(e.name, scopes);
    case 'mem': {
      const o = evalExpr(e.obj, scopes, st);
      if (typeof o === 'string' && e.prop === 'length') return o.length;
      if (o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, e.prop)) {
        const v = (o as Record<string, unknown>)[e.prop];
        return typeof v === 'function' ? undefined : v;
      }
      return undefined;
    }
    case 'un': {
      const v = evalExpr(e.e, scopes, st);
      return e.op === '!' ? !v : -toNum(v);
    }
    case 'bin': {
      if (e.op === '&&') {
        const l = evalExpr(e.l, scopes, st);
        return l ? evalExpr(e.r, scopes, st) : l;
      }
      if (e.op === '||') {
        const l = evalExpr(e.l, scopes, st);
        return l ? l : evalExpr(e.r, scopes, st);
      }
      return binop(e.op, evalExpr(e.l, scopes, st), evalExpr(e.r, scopes, st));
    }
    case 'tern':
      return evalExpr(e.c, scopes, st) ? evalExpr(e.a, scopes, st) : evalExpr(e.b, scopes, st);
    case 'obj': {
      const o: Record<string, unknown> = {};
      for (const p of e.props) o[p.key] = evalExpr(p.value, scopes, st);
      return o;
    }
    case 'call': {
      if (e.name === 'inside') return { __scope: 'inside' };
      if (e.name === 'self') return { __scope: 'self' };
      return mathCall(e.name, e.args.map((a) => evalExpr(a, scopes, st)));
    }
  }
}

function targetIdOf(v: unknown): string | undefined {
  if (v && typeof v === 'object' && 'id' in v) {
    const id = (v as { id: unknown }).id;
    return typeof id === 'string' ? id : undefined;
  }
  return typeof v === 'string' ? v : undefined;
}

function execStmts(
  stmts: Stmt[],
  scopes: Scope[],
  st: RunState,
  mode: 'cond' | 'event',
  consts: ConstEnv,
  keyPrefix: string,
): void {
  for (let i = 0; i < stmts.length && !st.returned; i += 1) {
    const s = stmts[i]!;
    if (s.k === 'return') {
      st.returned = true;
      return;
    }
    if (s.k === 'let') {
      scopes[scopes.length - 1]!.set(s.name, evalExpr(s.value, scopes, st));
      continue;
    }
    if (s.k === 'if') {
      const branch = evalExpr(s.cond, scopes, st) ? s.then : s.else;
      scopes.push(new Map());
      execStmts(branch, scopes, st, mode, consts, `${keyPrefix}.${i}`);
      scopes.pop();
      continue;
    }
    const call = s.call;
    if (STAT_FNS.has(call.name)) {
      const an: Analyzer = { diags: [], consts, cpuLines: [], hooks: new Set(), summary: [] };
      const fx = resolveStatCall(call, an, mode === 'event');
      if (fx) {
        if (mode === 'cond') st.mods.push(statToModifiers(fx));
        else st.buffs.push({ fx, key: `${keyPrefix}.${i}:${fx.stat}` });
        continue;
      }
      if (call.name !== 'reload') continue;
    }
    if (mode !== 'event') continue;
    const args = call.args.map((a) => evalExpr(a, scopes, st));
    switch (call.name) {
      case 'reveal':
        st.actions.push({ kind: 'reveal', targetId: targetIdOf(args[0]), seconds: clamp(toNum(args[1] ?? 4), 1, 8) });
        break;
      case 'mark':
      case 'tag':
        st.actions.push({ kind: 'mark', targetId: targetIdOf(args[0]), tag: String(args[1] ?? 'priority').slice(0, 24) });
        break;
      case 'fork': {
        const opt = args[1] && typeof args[1] === 'object' ? (args[1] as Record<string, unknown>) : {};
        st.actions.push({ kind: 'fork', count: Math.round(clamp(toNum(args[0] ?? 2), 1, 5)), spread: clamp(toNum(opt.spread ?? 2), 0.5, 8) });
        break;
      }
      case 'regenShield': {
        const scope = args[0] && typeof args[0] === 'object' && (args[0] as { __scope?: string }).__scope === 'inside' ? 'inside' : 'self';
        st.actions.push({ kind: 'regenShield', scope, amount: clamp(toNum(args[1] ?? 10), 0, 25) });
        break;
      }
      case 'heal':
        st.actions.push({ kind: 'heal', amount: clamp(toNum(args[0] ?? 10), 0, 20) });
        break;
      case 'reload':
        st.actions.push({ kind: 'reload', free: true, weapon: typeof args[0] === 'string' ? args[0] : undefined });
        break;
      case 'burst':
      case 'bonusDamage':
        st.actions.push({ kind: 'bonusDamage', targetId: undefined, amount: clamp(toNum(args[0] ?? 8), 0, 15) });
        break;
      case 'log':
        st.logs.push(args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ').slice(0, 160));
        break;
    }
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function contextScope(ctx: PatchRuntimeContext | undefined): Scope {
  const c = ctx ?? { hp: 100, shield: 0 };
  const me: Record<string, unknown> = {
    hp: c.hp,
    maxHp: c.maxHp ?? 100,
    shield: c.shield,
    shieldMax: c.shieldMax ?? 0,
    ads: !!c.ads,
    moving: !!c.moving,
    sprinting: !!c.sprinting,
    crouching: !!c.crouching,
    sliding: !!c.sliding,
    airborne: !!c.airborne,
    reloading: !!c.reloading,
    inCover: !!c.inCover,
    inStorm: !!c.inStorm,
    dist: c.dist ?? Infinity,
    enemies: c.enemiesNear ?? 0,
    enemiesNear: c.enemiesNear ?? 0,
    ammo: c.ammo ?? 1,
    mag: c.mag ?? 0,
    kills: c.kills ?? 0,
    weapon: c.weapon ?? '',
    abilityReady: !!c.abilityReady,
    time: c.time ?? 0,
  };
  const scope: Scope = new Map(Object.entries(me));
  scope.set('me', me);
  return scope;
}

// ───────────────────────────────────────────────────────────── PatchEngine

interface ActiveEntry {
  program: PatchProgram;
  art: CompiledArtifacts;
}

const ACTION_THROTTLE_MS: Partial<Record<PatchRuntimeAction['kind'], number>> = {
  reload: 2500,
  heal: 1000,
  regenShield: 500,
  bonusDamage: 120,
  fork: 400,
};

export interface PatchEngineOptions {
  ownerId: PlayerId;
  abilityId: AbilityId;
  /** Clock in ms (default performance.now). */
  now?: () => number;
}

export type PatchEngineEvent =
  | { type: 'deployed'; program: PatchProgram }
  | { type: 'reverted'; patchId: string }
  | { type: 'overheat'; until: number }
  | { type: 'recovered' }
  | { type: 'ability'; abilityId: AbilityId }
  | { type: 'buff'; buff: PatchTimedBuff };

/**
 * Owns the player's live patches: deploy/revert, CPU budget & overheat lockout,
 * aggregated modifiers for GameEngine/CombatSystem/AbilitySystem, and runtime hooks.
 */
export class PatchEngine {
  readonly ownerId: PlayerId;
  private abilityId: AbilityId;
  private readonly now: () => number;
  private active: ActiveEntry[] = [];
  private buffs = new Map<string, PatchTimedBuff>();
  private overheatUntil = 0;
  private wasOverheated = false;
  private lastFire = new Map<string, number>();
  private listeners = new Set<(e: PatchEngineEvent) => void>();
  private serial = 0;
  compiledCount = 0;

  constructor(opts: PatchEngineOptions) {
    this.ownerId = opts.ownerId;
    this.abilityId = opts.abilityId;
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  }

  getAbility(): AbilityId {
    return this.abilityId;
  }

  /** Switching ability reverts patches that were compiled for another ability. */
  setAbility(id: AbilityId): void {
    if (id === this.abilityId) return;
    this.abilityId = id;
    for (const e of [...this.active]) if (e.program.abilityId && e.program.abilityId !== id) this.revert(e.program.id);
    this.emit({ type: 'ability', abilityId: id });
  }

  onChange(fn: (e: PatchEngineEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: PatchEngineEvent): void {
    this.listeners.forEach((fn) => fn(e));
  }

  compile(source: string, title?: string): CompileResult {
    return compilePatch(source, { abilityId: this.abilityId, ownerId: this.ownerId, title, now: Date.now() });
  }

  /**
   * Compile (if needed) and activate a patch. `replaceId` swaps an existing slot.
   * Going over CPU_BUDGET triggers the overheat lockout and the new patch is rejected.
   */
  deploy(input: string | CompileResult, opts: { title?: string; replaceId?: string; expiresInSec?: number } = {}): DeployResult {
    const res = typeof input === 'string' ? this.compile(input, opts.title) : input;
    const program: PatchProgram = { ...res.program, ownerId: this.ownerId };
    const others = this.active.filter((e) => e.program.id !== opts.replaceId);
    const totalOthers = others.reduce((s, e) => s + e.program.cpuCost, 0);
    const fail = (reason: string, status: PatchProgram['status'] = 'error'): DeployResult => ({
      ok: false,
      program: { ...program, status, diagnostics: [...program.diagnostics, { line: 1, severity: 'error', message: reason }] },
      reason,
      totalCpu: this.getCpuLoad(),
    });

    if (!res.ok) return { ok: false, program, reason: 'Fix the errors first.', totalCpu: this.getCpuLoad() };
    if (program.cpuCost === 0) return fail('Nothing to deploy yet.');
    if (this.isOverheated()) return fail(`CPU overheated — cooling down for ${Math.ceil(this.overheatRemaining())}s.`, 'overheated');
    if (others.length >= MAX_ACTIVE_PATCHES) return fail(`${MAX_ACTIVE_PATCHES}/${MAX_ACTIVE_PATCHES} patch slots busy — revert one first.`);
    for (const key of Object.keys(res.params)) {
      const clash = others.find((e) => e.program.modifiers.abilityParams && key in e.program.modifiers.abilityParams);
      if (clash) return fail(`Knob "${key}" is already patched by "${clash.program.title}" — revert it first.`);
    }
    const total = totalOthers + program.cpuCost;
    if (total > CPU_BUDGET) {
      this.overheatUntil = this.now() + CPU_OVERHEAT_LOCKOUT * 1000;
      this.wasOverheated = true;
      this.emit({ type: 'overheat', until: this.overheatUntil });
      const r = fail(`OVERHEAT: ${total}/${CPU_BUDGET} CPU. All patches suspended for ${CPU_OVERHEAT_LOCKOUT}s.`, 'overheated');
      return { ...r, overheated: true, totalCpu: total };
    }
    const art = getArtifacts(program);
    if (!art) return fail('Internal compile cache miss — recompile.');

    this.serial += 1;
    const live: PatchProgram = {
      ...program,
      id: opts.replaceId ?? `${program.id}-${this.ownerId}-${this.serial}`,
      status: 'active',
      compiledAt: Date.now(),
      expiresAt: opts.expiresInSec ? Date.now() + opts.expiresInSec * 1000 : undefined,
    };
    if (opts.replaceId) this.dropBuffs(opts.replaceId);
    this.active = [...others, { program: live, art }];
    this.compiledCount += 1;
    this.emit({ type: 'deployed', program: live });
    return { ok: true, program: live, totalCpu: total };
  }

  revert(patchId: string): boolean {
    const before = this.active.length;
    this.active = this.active.filter((e) => e.program.id !== patchId);
    this.dropBuffs(patchId);
    if (this.active.length !== before) {
      this.emit({ type: 'reverted', patchId });
      return true;
    }
    return false;
  }

  revertAll(): void {
    for (const e of [...this.active]) this.revert(e.program.id);
  }

  private dropBuffs(patchId: string): void {
    for (const [k, b] of this.buffs) if (b.patchId === patchId) this.buffs.delete(k);
  }

  getActivePatches(): PatchProgram[] {
    const suspended = this.isOverheated();
    return this.active.map((e) => ({ ...e.program, status: suspended ? 'overheated' : e.program.status }));
  }

  getActivePatchIds(): string[] {
    return this.active.map((e) => e.program.id);
  }

  getCpuLoad(): number {
    return this.active.reduce((s, e) => s + e.program.cpuCost, 0);
  }

  isOverheated(): boolean {
    return this.now() < this.overheatUntil;
  }

  overheatRemaining(): number {
    return Math.max(0, (this.overheatUntil - this.now()) / 1000);
  }

  getActiveBuffs(): PatchTimedBuff[] {
    return [...this.buffs.values()];
  }

  /** Call every frame: expires buffs, time-limited patches, and the overheat lockout. */
  tick(_dt: number): void {
    const t = this.now();
    for (const [k, b] of this.buffs) if (b.until <= t) this.buffs.delete(k);
    const wall = Date.now();
    for (const e of [...this.active]) if (e.program.expiresAt && e.program.expiresAt <= wall) this.revert(e.program.id);
    if (this.wasOverheated && !this.isOverheated()) {
      this.wasOverheated = false;
      this.emit({ type: 'recovered' });
    }
  }

  /** Always-on part only (passive rules + knobs), no runtime conditions. */
  getStaticModifiers(): PatchEffectModifiers {
    if (this.isOverheated()) return clampModifiers({});
    return clampModifiers(mergeModifiers(...this.active.map((e) => e.program.modifiers)));
  }

  /**
   * Everything that applies right now: passive + IF rules whose condition holds for `ctx`
   * + timed event buffs. Clamped and fully populated; feed directly into combat/movement.
   */
  getModifiers(ctx?: PatchRuntimeContext): PatchEffectModifiers {
    if (this.isOverheated()) return clampModifiers({});
    const sets: PatchEffectModifiers[] = this.active.map((e) => e.program.modifiers);
    if (ctx) {
      const base = contextScope(ctx);
      for (const e of this.active) {
        for (const rule of e.art.rules) {
          if (rule.kind !== 'cond' || !rule.cond) continue;
          const st: RunState = { budget: 400, mods: [], actions: [], buffs: [], logs: [], returned: false };
          try {
            const scopes: Scope[] = [new Map(e.art.consts), base, new Map()];
            const branch = evalExpr(rule.cond, scopes, st) ? rule.body : rule.elseBody;
            execStmts(branch, scopes, st, 'cond', e.art.consts, `${e.program.id}:${rule.line}`);
          } catch {
            continue;
          }
          sets.push(...st.mods);
        }
      }
    }
    for (const b of this.buffs.values()) sets.push(b.modifiers);
    return clampModifiers(mergeModifiers(...sets));
  }

  /** Ability params with patch overrides applied over the AbilitySpec defaults. */
  getAbilityParams(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const p of ABILITIES[this.abilityId].params) out[p.key] = p.value;
    if (this.isOverheated()) return out;
    for (const e of this.active) Object.assign(out, e.program.modifiers.abilityParams ?? {});
    return out;
  }

  /**
   * Fire a runtime hook (e.g. 'onArrive' after a blink, 'onDamageTaken' when the dome blocks,
   * 'onKill', 'onWeaponHit'). Returns actions for the game to apply; stat effects become timed buffs
   * that `getModifiers()` picks up automatically.
   */
  evaluateHook(hook: PatchHook, ctx?: PatchRuntimeContext, payload?: Record<string, unknown>): HookResult {
    const result: HookResult = { hook, actions: [], buffs: [], logs: [], fired: 0 };
    if (this.isOverheated()) return result;
    const t = this.now();
    const base = contextScope(ctx);
    for (const e of this.active) {
      e.art.rules.forEach((rule, ri) => {
        if (rule.kind !== 'event' || rule.hook !== hook) return;
        const ruleKey = `${e.program.id}#${ri}`;
        if (hook === 'onTick') {
          const last = this.lastFire.get(ruleKey) ?? -Infinity;
          if (t - last < 250) return;
          this.lastFire.set(ruleKey, t);
        }
        const local: Scope = new Map();
        const pname = rule.params[0] ?? HOOK_DEFAULT_PARAM[hook];
        const pv = payload ?? (base.get('me') as Record<string, unknown>);
        local.set(pname, pv);
        local.set('event', pv);
        const st: RunState = { budget: 800, mods: [], actions: [], buffs: [], logs: [], returned: false };
        try {
          execStmts(rule.body, [new Map(e.art.consts), base, local], st, 'event', e.art.consts, ruleKey);
        } catch {
          result.logs.push(`${e.program.title}: rule on line ${rule.line} hit the eval budget.`);
          return;
        }
        result.fired += 1;
        result.logs.push(...st.logs);
        for (const a of st.actions) {
          const gap = ACTION_THROTTLE_MS[a.kind];
          if (gap) {
            const k = `${ruleKey}:${a.kind}`;
            if (t - (this.lastFire.get(k) ?? -Infinity) < gap) continue;
            this.lastFire.set(k, t);
          }
          if (a.kind === 'bonusDamage' && payload) a.targetId = targetIdOf(payload);
          result.actions.push(a);
        }
        for (const { fx, key } of st.buffs) {
          const buff: PatchTimedBuff = {
            key,
            patchId: e.program.id,
            modifiers: statToModifiers(fx),
            until: t + (fx.seconds ?? 3) * 1000,
            label: `${statLabel(fx)} (${fx.seconds ?? 3}s)`,
          };
          this.buffs.set(key, buff); // re-fire refreshes instead of stacking
          result.buffs.push(buff);
          this.emit({ type: 'buff', buff });
        }
      });
    }
    return result;
  }

  /** Host-side: recompile a client's patch and trust only our own numbers. */
  verifyRemotePatch(patch: PatchProgram): PatchProgram {
    const res = compilePatch(patch.source, { abilityId: patch.abilityId, ownerId: patch.ownerId, title: patch.title, id: patch.id });
    return { ...res.program, id: patch.id, status: res.ok && res.program.cpuCost <= CPU_BUDGET ? 'active' : 'error' };
  }
}

// ───────────────────────────────────────────────────────────── recipes, chips, editing helpers

/** Visual recipe chips. Clicking one inserts the real code so beginners learn the syntax. */
export const PATCH_RECIPES: PatchRecipe[] = [
  { id: 'steady_aim', label: 'Steady Aim', tier: 'starter', category: 'gun', description: 'Tighter spread while aiming down sights.', code: 'IF ads -> spread(-30%)' },
  { id: 'long_punch', label: 'Long-Range Punch', tier: 'starter', category: 'gun', description: 'More damage past 25 m.', code: 'IF dist > 25 -> dmg(+15%)' },
  { id: 'quick_hands', label: 'Quick Hands', tier: 'starter', category: 'gun', description: 'Always-on faster reloads.', code: 'PIPE gun.reload -> reload(-15%)' },
  { id: 'sprint_boots', label: 'Sprint Boots', tier: 'starter', category: 'move', description: 'Always-on move speed.', code: 'PIPE move -> speed(+8%)' },
  { id: 'shield_trickle', label: 'Shield Trickle', tier: 'starter', category: 'defense', description: 'Regenerate shield when it is low.', code: 'IF shield < 25 -> regen(shield, 3)' },
  { id: 'last_stand', label: 'Last Stand', tier: 'starter', category: 'defense', description: 'Heal and run when you are hurt.', code: 'IF hp < 40 -> regen(hp, 2) | speed(+10%)' },
  { id: 'radar', label: 'Radar Ping', tier: 'starter', category: 'intel', description: 'Minimap ping every 10 s.', code: 'PIPE radar -> ping(10s)' },
  { id: 'hack_turbo', label: 'Hack Turbo', tier: 'starter', category: 'hack', description: 'Crack campus nodes faster.', code: 'PIPE hack -> hack(+30%)' },
  { id: 'kill_rush', label: 'Kill Rush', tier: 'pro', category: 'move', description: 'Speed burst + free reload on every elimination.', code: 'ON kill -> speed(+15%, 4s) | reload()' },
  { id: 'clutch', label: 'Clutch Mode', tier: 'pro', category: 'gun', description: 'Outnumbered and hurt? Hit harder, reload faster.', code: 'IF enemies >= 2 && hp < 60 -> dmg(+12%) | reload(-20%)' },
  { id: 'overclock', label: 'Overclock Trade', tier: 'pro', category: 'gun', description: 'Pay for fire rate with hip-fire spread, then win it back on ADS.', code: 'PIPE gun.fire -> rate(+15%) | spread(+20%)\nIF ads -> spread(-25%)' },
  { id: 'tag_bag', label: 'Tag & Bag', tier: 'pro', category: 'intel', description: 'Long-range hits mark the target for your squad.', code: "ON weaponHit(target) -> mark(target, 'priority') WHEN target.distance > 30" },
  { id: 'hurt_heal', label: 'Pain Compiler', tier: 'pro', category: 'defense', description: 'Turn incoming damage into shield when low.', code: 'ON damageTaken(hit) -> regenShield(self(), 10) WHEN hp < 50' },
  { id: 'blink_reload', label: 'Blink Reload', tier: 'pro', category: 'ability', abilityId: 'symlink_blink', description: 'Free reload when you blink into cover.', code: 'ON arrive -> reload() WHEN me.inCover' },
  { id: 'blink_dash', label: 'Blink Dash', tier: 'pro', category: 'ability', abilityId: 'symlink_blink', description: 'Speed burst after each blink.', code: 'ON arrive -> speed(+20%, 2s)' },
  { id: 'big_swarm', label: 'Bigger Swarm', tier: 'starter', category: 'ability', abilityId: 'swarm', description: 'More agents, wider sweep.', code: 'SET drones = 5\nSET radius = 50' },
  { id: 'swarm_hunt', label: 'Swarm Hunter', tier: 'pro', category: 'ability', abilityId: 'swarm', description: 'Close finds get marked and you hit harder briefly.', code: "ON targetFound(target) -> mark(target, 'priority') | dmg(+10%, 4s) WHEN target.distance < 30" },
  { id: 'wide_fork', label: 'Wide Fork', tier: 'pro', category: 'ability', abilityId: 'fork_bomb', description: 'Walls split into 4 forks.', code: 'ON hit(surface) -> fork(surface.isWall ? 4 : 2, { spread: 4 })' },
  { id: 'fork_more', label: 'More Forks', tier: 'starter', category: 'ability', abilityId: 'fork_bomb', description: 'One extra fork, bigger blast.', code: 'SET forks = 4\nSET blastRadius = 6' },
  { id: 'dome_siphon', label: 'Dome Siphon', tier: 'pro', category: 'ability', abilityId: 'kernel_shield', description: 'Blocked damage refills shields inside the dome.', code: 'ON damageTaken(hit) -> regenShield(inside(), hit.amount * 0.15) WHEN hit.blocked' },
  { id: 'thick_dome', label: 'Thick Dome', tier: 'starter', category: 'ability', abilityId: 'kernel_shield', description: 'More integrity.', code: 'SET integrity = 600' },
];

/** Loot `patch_chip` templates (LootItem.patchTemplate). Server crates drop the rare ones. */
export const PATCH_CHIP_TEMPLATES: Record<string, PatchChipTemplate> = {
  chip_ghost_protocol: {
    id: 'chip_ghost_protocol',
    title: 'Ghost Protocol',
    rarity: 'rare',
    blurb: 'Crouch-walkers move faster and ping the area.',
    code: '// Ghost Protocol\nIF crouching -> speed(+12%)\nIF crouching && !moving -> ping(6s)',
  },
  chip_garbage_day: {
    id: 'chip_garbage_day',
    title: 'Garbage Day',
    rarity: 'rare',
    blurb: 'Kills free memory: instant reload and shield.',
    code: '// Garbage Day\nON kill -> reload() | regenShield(self(), 20)',
  },
  chip_race_winner: {
    id: 'chip_race_winner',
    title: 'Race Winner',
    rarity: 'epic',
    blurb: 'Close range? Fire first.',
    code: '// Race Winner\nIF dist < 12 -> rate(+14%) | dmg(+6%)',
  },
  chip_root_access: {
    id: 'chip_root_access',
    title: 'Root Access',
    rarity: 'epic',
    blurb: 'Hack fast, then sprint off with a radar ping.',
    code: '// Root Access\nPIPE hack -> hack(+40%)\nON hackComplete -> speed(+15%, 5s) | ping(5s, 5s)',
  },
  chip_hotfix_friday: {
    id: 'chip_hotfix_friday',
    title: 'Hotfix Friday',
    rarity: 'legendary',
    blurb: 'Shield breaks trigger a last-second patch.',
    code: '// Hotfix Friday\nON shieldBreak -> heal(15) | speed(+20%, 3s)\nIF hp < 35 -> spread(-25%)',
  },
};

export function getPatchTemplate(id: string | undefined): PatchChipTemplate | undefined {
  return id ? PATCH_CHIP_TEMPLATES[id] : undefined;
}

export function recipesFor(abilityId: AbilityId): PatchRecipe[] {
  return PATCH_RECIPES.filter((r) => !r.abilityId || r.abilityId === abilityId);
}

/** Append a recipe's code (skips lines already present). Returns the new source + inserted line range. */
export function insertRecipe(source: string, recipe: Pick<PatchRecipe, 'code' | 'label'>): { source: string; fromLine: number; toLine: number } {
  const existing = new Set(source.split('\n').map((l) => l.trim()));
  const add = recipe.code.split('\n').filter((l) => !existing.has(l.trim()));
  if (!add.length) {
    const idx = source.split('\n').findIndex((l) => l.trim() === recipe.code.split('\n')[0]!.trim());
    return { source, fromLine: idx + 1, toLine: idx + recipe.code.split('\n').length };
  }
  const trimmed = source.replace(/\s+$/, '');
  const prefix = trimmed ? `${trimmed}\n` : '';
  const fromLine = prefix ? prefix.split('\n').length : 1;
  return { source: `${prefix}${add.join('\n')}\n`, fromLine, toLine: fromLine + add.length - 1 };
}

/** Insert, update or (when `value` is null / the default) remove a `SET key = value` line. */
export function upsertSetLine(source: string, key: string, value: number | null): string {
  const lines = source.split('\n');
  const re = new RegExp(`^\\s*(SET|set)\\s+(?:[A-Za-z_]\\w*\\.)?${key}\\s*=`);
  const jsRe = new RegExp(`^\\s*set\\(\\s*['"]${key}['"]`);
  const idx = lines.findIndex((l) => re.test(l) || jsRe.test(l));
  if (value === null) {
    if (idx >= 0) lines.splice(idx, 1);
    return lines.join('\n');
  }
  const text = `SET ${key} = ${round3(value)}`;
  if (idx >= 0) lines[idx] = text;
  else {
    // keep knobs grouped at the top, after leading comments
    let at = 0;
    while (at < lines.length && (/^\s*(\/\/|#)/.test(lines[at]!) || /^\s*SET\s/.test(lines[at]!))) at += 1;
    lines.splice(at, 0, text);
  }
  return lines.join('\n');
}

// ───────────────────────────────────────────────────────────── syntax highlighting (display only)

const HL_KEYWORDS = new Set(['PIPE', 'IF', 'ON', 'SET', 'ELSE', 'WHEN', 'THEN', 'on', 'if', 'else', 'const', 'let', 'var', 'return', 'function', 'and', 'or', 'not', 'AND', 'OR', 'NOT', 'pipe']);

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Tokenises PatchLang (and the JS-like form) into escaped HTML spans: pk-com/str/key/num/fn/op/id/glob. */
export function highlightPatchLang(src: string): string {
  const re =
    /(\/\/[^\n]*|#[^\n]*)|('[^'\n]*'?|"[^"\n]*"?|`[^`]*`?)|([+-]?\d+(?:\.\d+)?(?:%|s\b|m\b)?)|(->|=>|\|\||&&|[|]|===|!==|==|!=|<=|>=|[<>!?:=])|([A-Za-z_$][\w$]*)(\s*\()?/g;
  let out = '';
  let last = 0;
  for (const m of src.matchAll(re)) {
    const i = m.index ?? 0;
    out += esc(src.slice(last, i));
    const [tok, com, str, num, op, id, paren] = m;
    if (com) out += `<span class="pk-com">${esc(tok)}</span>`;
    else if (str) out += `<span class="pk-str">${esc(tok)}</span>`;
    else if (num) out += `<span class="pk-num">${esc(tok)}</span>`;
    else if (op) out += `<span class="pk-op">${esc(tok)}</span>`;
    else if (id) {
      const cls = HL_KEYWORDS.has(id) ? 'pk-key' : paren ? 'pk-fn' : CONTEXT_GLOBALS.has(id) ? 'pk-glob' : 'pk-id';
      out += `<span class="${cls}">${esc(id)}</span>${paren ? esc(paren) : ''}`;
    } else out += esc(tok);
    last = i + tok.length;
  }
  return out + esc(src.slice(last));
}
