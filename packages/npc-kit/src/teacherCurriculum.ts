/**
 * Prof. Dr. Compiler's curriculum and the 5-minute (300 s) Teacher cooldown.
 *
 * Contract: Prof. Compiler unlocks ONE patch tip per player, then refuses further
 * programming lessons until `cooldownSec` has passed. Small talk, weather, storm and
 * directions are always allowed; only tips are gated.
 *
 * The gate is clock-agnostic: pass `nowSec` explicitly (match time or wall-clock seconds),
 * or inject `now` once. The relay server uses wall-clock seconds so a client can't fake it;
 * the game can mirror the same gate locally for its HUD timer.
 */

import type { TeacherCooldownContext } from './contracts.js';

/** Mirrors `src/shared/constants.ts` in the game. */
export const GAME_CPU_BUDGET = 100;
export const GAME_CPU_OVERHEAT_LOCKOUT_SEC = 6;
export const GAME_MAX_ACTIVE_PATCHES = 3;

export const TEACHER_COOLDOWN_SEC = 300;

export interface PatchTip {
  id: string;
  /** 1-based teaching order. */
  order: number;
  title: string;
  /** The idea in four words or fewer, for the HUD chip. */
  concept: string;
  /** Patchlang shorthand shown on the tip card. */
  codeSnippet: string;
  /**
   * The same idea in the Patch Deck's JS-style syntax (`on('hit', ...)`, as in the game's
   * `ABILITIES[*].starterPatch`). Present only where the Deck API already covers it.
   */
  deckSnippet?: string;
  explanation: string;
  /** Rough CPU cost of the snippet while active (budget is 100). */
  cpuCost: number;
  /** Ability the tip is most useful with, if any. */
  ability?: 'swarm' | 'fork_bomb' | 'kernel_shield' | 'symlink_blink';
}

export const PATCH_TIPS: readonly PatchTip[] = [
  {
    id: 'tip_on_hit',
    order: 1,
    title: 'Lecture 1: Event hooks',
    concept: 'ON hit',
    codeSnippet: 'ON hit -> reveal(target, 3)',
    deckSnippet: "on('hit', (target) => {\n  reveal(target, 3);\n});",
    explanation:
      'Every patch starts with a hook. ON hit runs your line the moment a shot or fork lands, so the target stays outlined for 3 s even after they dive behind the Mensa. Hooks only cost CPU when they fire, so this one is almost free.',
    cpuCost: 6,
  },
  {
    id: 'tip_if_dist',
    order: 2,
    title: 'Lecture 2: Guards',
    concept: 'IF dist > 25',
    codeSnippet: 'ON targetFound\n  IF dist > 25 -> reveal(target, 6)\n  ELSE         -> reveal(target, 3)',
    deckSnippet: "on('targetFound', (target) => {\n  reveal(target, target.distance > 25 ? 6 : 3);\n});",
    explanation:
      'A guard decides whether the rest of the line runs. Far targets get a longer reveal because you need time to line up the Stacktrace DMR; close ones you can already see. Guards that skip work also skip CPU cycles.',
    cpuCost: 8,
    ability: 'swarm',
  },
  {
    id: 'tip_pipe',
    order: 3,
    title: 'Lecture 3: Pipes',
    concept: 'PIPE gun.fire',
    codeSnippet: 'PIPE gun.fire -> burst(3) -> recoil(0.6)',
    explanation:
      'PIPE passes every shot through each stage, left to right, like a Unix pipe. Here each trigger pull becomes a 3-round burst with 40% less kick. Order matters: put the cheap, filtering stages first so the expensive ones see fewer shots.',
    cpuCost: 14,
  },
  {
    id: 'tip_reload_drone',
    order: 4,
    title: 'Lecture 4: Side effects on reload',
    concept: 'ON reload -> spawn',
    codeSnippet: 'ON reload -> spawn(drone)',
    explanation:
      'Reloading is your most vulnerable second, so make it useful. With SWARM.EXE this launches one scout drone every reload, and it reveals anyone flanking you while your mag is out. One drone per reload keeps the cost flat.',
    cpuCost: 16,
    ability: 'swarm',
  },
  {
    id: 'tip_panic_blink',
    order: 5,
    title: 'Lecture 5: The panic button',
    concept: 'IF hp < 40 -> blink',
    codeSnippet: 'ON damageTaken\n  IF hp < 40 -> blink(cover, 8)',
    explanation:
      'Automate the decision you always make too late. When a hit drops you under 40 HP, SYMLINK_BLINK jumps you 8 m toward the nearest cover. Keep a charge in reserve, or the guard fires with nothing to spend.',
    cpuCost: 18,
    ability: 'symlink_blink',
  },
  {
    id: 'tip_cpu_budget',
    order: 6,
    title: 'Lecture 6: CPU cycle optimisation',
    concept: 'Cheap guards first',
    codeSnippet:
      '// 34 CPU: runs every frame\nON tick -> scan(radius 80)\n\n// 9 CPU: twice a second, cheap guard first\nON tick EVERY 0.5s\n  IF enemiesNear > 0 -> scan(radius 40)',
    explanation:
      'You have 100 CPU and at most 3 active patches. Go over budget and everything overheats for 6 s, mid-fight. Prefer events over ON tick, throttle with EVERY, put the cheapest check first, and turn radius and count params down: every step costs cycles.',
    cpuCost: 9,
  },
];

// ───────────────────────────────────────────────────────────── excuses (in character)

/** `{t}` is replaced with the remaining time, e.g. "4:12". */
export const COOLDOWN_EXCUSES: readonly string[] = [
  'One lecture block every 5 minutes! Even at JKU we have ECTS credit limits. Go test that patch on someone first! Next lecture in {t}.',
  'Na, na, na. Office hours open again in {t}. Until then: compile, deploy, survive.',
  'I already gave you a tip. Another one now would be plagiarising my own lecture. Come back in {t}.',
  'Bitte! The exam board allows one hint per 5 minutes. Rules are rules, even in a battle royale. {t} to go.',
  'My lecture notes are still cooling down, like your CPU should be. {t}.',
  'You want the next chapter? Prove you read this one. Use it on somebody at the Science Park and come back in {t}.',
  'Servus, eager student! The study plan requires {t} of self-study first. I will be right here, judging your recoil control.',
];

export const CURRICULUM_COMPLETE_LINES: readonly string[] = [
  'You have finished my entire curriculum. Congratulations, Diplom-Ingenieur of Violence. Now go and apply it.',
  'Six lectures, zero absences. I have nothing left to teach you, except humility, which the storm will handle.',
];

export function formatMmSs(totalSec: number): string {
  const s = Math.max(0, Math.ceil(totalSec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function cooldownExcuse(remainingSec: number, random: () => number = Math.random): string {
  const i = Math.floor(random() * COOLDOWN_EXCUSES.length) % COOLDOWN_EXCUSES.length;
  return (COOLDOWN_EXCUSES[i] ?? COOLDOWN_EXCUSES[0]!).replace('{t}', formatMmSs(remainingSec));
}

// ───────────────────────────────────────────────────────────── the gate

export interface TeacherCooldownGateOptions {
  cooldownSec?: number;
  tips?: readonly PatchTip[];
  /** Default clock in seconds. Defaults to wall-clock. */
  now?: () => number;
  random?: () => number;
}

export interface TeacherGateStatus extends TeacherCooldownContext {
  allowed: boolean;
}

export type TipUnlockResult =
  | { ok: true; tip: PatchTip; status: TeacherGateStatus }
  | {
      ok: false;
      reason: 'cooldown' | 'curriculum_complete';
      remainingSec: number;
      /** In-character refusal line, ready to speak. */
      excuse: string;
      status: TeacherGateStatus;
    };

interface PlayerTipState {
  lastTipAtSec: number | null;
  unlocked: string[];
}

export class TeacherCooldownGate {
  readonly cooldownSec: number;
  readonly tips: readonly PatchTip[];
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly players = new Map<string, PlayerTipState>();

  constructor(opts: TeacherCooldownGateOptions = {}) {
    this.cooldownSec = opts.cooldownSec ?? TEACHER_COOLDOWN_SEC;
    this.tips = [...(opts.tips ?? PATCH_TIPS)].sort((a, b) => a.order - b.order);
    this.now = opts.now ?? (() => Date.now() / 1000);
    this.random = opts.random ?? Math.random;
  }

  private state(playerId: string): PlayerTipState {
    let s = this.players.get(playerId);
    if (!s) this.players.set(playerId, (s = { lastTipAtSec: null, unlocked: [] }));
    return s;
  }

  /** The next tip this player would get, or null when the curriculum is done. */
  nextTip(playerId: string): PatchTip | null {
    const done = new Set(this.state(playerId).unlocked);
    return this.tips.find((t) => !done.has(t.id)) ?? null;
  }

  status(playerId: string, nowSec: number = this.now()): TeacherGateStatus {
    const s = this.state(playerId);
    const nextAt = s.lastTipAtSec === null ? nowSec : s.lastTipAtSec + this.cooldownSec;
    const remainingSec = Math.max(0, nextAt - nowSec);
    return {
      nextTipAvailableAtSec: nextAt,
      remainingSec,
      unlockedTipCount: s.unlocked.length,
      totalTips: this.tips.length,
      allowed: remainingSec <= 0 && s.unlocked.length < this.tips.length,
    };
  }

  /** Check without consuming. */
  canUnlock(playerId: string, nowSec: number = this.now()): boolean {
    return this.status(playerId, nowSec).allowed;
  }

  /** Unlock the next tip if the cooldown allows it. Consumes the cooldown on success. */
  tryUnlock(playerId: string, nowSec: number = this.now()): TipUnlockResult {
    const before = this.status(playerId, nowSec);
    const tip = this.nextTip(playerId);
    if (!tip) {
      const i = Math.floor(this.random() * CURRICULUM_COMPLETE_LINES.length) % CURRICULUM_COMPLETE_LINES.length;
      return {
        ok: false,
        reason: 'curriculum_complete',
        remainingSec: 0,
        excuse: CURRICULUM_COMPLETE_LINES[i] ?? CURRICULUM_COMPLETE_LINES[0]!,
        status: before,
      };
    }
    if (before.remainingSec > 0) {
      return {
        ok: false,
        reason: 'cooldown',
        remainingSec: before.remainingSec,
        excuse: cooldownExcuse(before.remainingSec, this.random),
        status: before,
      };
    }
    const s = this.state(playerId);
    s.lastTipAtSec = nowSec;
    s.unlocked.push(tip.id);
    return { ok: true, tip, status: this.status(playerId, nowSec) };
  }

  /**
   * Adopt the game's view of the cooldown (e.g. after a reconnect). The stricter of the two
   * wins, so a client can only make the cooldown longer, never shorter.
   */
  syncFromSnapshot(playerId: string, ctx: TeacherCooldownContext, nowSec: number = this.now()): void {
    const s = this.state(playerId);
    if (ctx.remainingSec > 0) {
      const impliedLast = nowSec + ctx.remainingSec - this.cooldownSec;
      if (s.lastTipAtSec === null || impliedLast > s.lastTipAtSec) s.lastTipAtSec = impliedLast;
    }
    while (s.unlocked.length < Math.min(ctx.unlockedTipCount, this.tips.length)) {
      const next = this.nextTip(playerId);
      if (!next) break;
      s.unlocked.push(next.id);
    }
  }

  unlockedTips(playerId: string): PatchTip[] {
    const ids = new Set(this.state(playerId).unlocked);
    return this.tips.filter((t) => ids.has(t.id));
  }

  reset(playerId?: string): void {
    if (playerId === undefined) this.players.clear();
    else this.players.delete(playerId);
  }
}
