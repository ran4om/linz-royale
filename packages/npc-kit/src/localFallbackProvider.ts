/**
 * Zero-API-key NPC brain. Keyword intents + persona lines + the same tool dispatcher the
 * Realtime relay uses, so the game behaves the same (cooldowns, supply limits, map pings)
 * before Alex's server exists, and whenever it is unreachable.
 *
 * Understands English and a bit of German: weather, storm, directions, weapons, hacking,
 * supplies, Prof. Compiler's tips and his 5-minute timer.
 */

import type {
  NpcAction,
  NpcId,
  NpcProvider,
  NpcProviderConfig,
  SpeakAction,
  NpcEmotion,
  Unsubscribe,
  WorldContextSnapshot,
} from './contracts.js';
import { CAMPUS_LANDMARKS, compassDirection, distanceXZ, findLandmarkInText, resolveLandmark } from './campus.js';
import { getPersona, PERSONAS } from './personas.js';
import { SupplyRateLimiter, handleRealtimeToolCall, type RealtimeToolName, type ToolCallContext } from './realtimeTools.js';
import { TeacherCooldownGate, formatMmSs } from './teacherCurriculum.js';
import { weatherSentence } from './world.js';

export interface LocalFallbackOptions {
  /** Simulated thinking time before actions are emitted. Default 250 ms; use 0 in tests. */
  latencyMs?: number;
  /** Seconds clock shared by the teacher gate and supply limiter. Default wall-clock. */
  now?: () => number;
  random?: () => number;
  teacherGate?: TeacherCooldownGate;
  supplyLimiter?: SupplyRateLimiter;
}

type Intent =
  | 'real_weather'
  | 'weather'
  | 'tip_timer'
  | 'tip'
  | 'storm'
  | 'supply'
  | 'hack'
  | 'weapon'
  | 'directions'
  | 'party'
  | 'thanks'
  | 'bye'
  | 'chat';

/**
 * Word matcher. Plain words match whole tokens, `word*` matches a prefix, and anything with a
 * space matches as a phrase. Avoids "tram" triggering "ram" or "multiple" triggering "tip".
 */
function matcher(text: string) {
  const lower = text.toLowerCase();
  const padded = ` ${lower.replace(/[^a-z0-9äöüß\- ]+/g, ' ').replace(/\s+/g, ' ')} `;
  const tokens = padded.trim().split(' ');
  return (words: readonly string[]) =>
    words.some((w) => {
      if (w.includes(' ')) return padded.includes(` ${w} `) || padded.includes(` ${w}`);
      if (w.endsWith('*')) return tokens.some((t) => t.startsWith(w.slice(0, -1)));
      return tokens.includes(w);
    });
}

const has = (text: string, words: readonly string[]) => matcher(text)(words);

const W = {
  weather: ['weather', 'wetter', 'rain*', 'regen*', 'fog*', 'nebel*', 'wind*', 'temperatur*', 'sunny', 'sonnig', 'cold', 'kalt', 'hot', 'warm', 'forecast', 'visibility', 'sicht'],
  real: ['real', 'irl', 'outside', 'actual*', 'tomorrow', 'morgen', 'in real life', 'right now in linz', 'echte*', 'wirklich*'],
  when: ['when', 'how long', 'wann', 'wie lange', 'timer', 'cooldown', 'next tip', 'nächste*', 'naechste*'],
  tipNoun: ['tip*', 'lesson*', 'lecture*', 'vorlesung*', 'cooldown', 'timer'],
  tip: ['tip*', 'teach*', 'lesson*', 'lecture*', 'vorlesung*', 'patchlang', 'program*', 'code', 'coding', 'syntax', 'script*', 'hint*'],
  storm: ['storm*', 'sturm*', 'zone', 'circle', 'kreis', 'safe', 'sicher*', 'outage', 'shrink*', 'bass drop'],
  supply: ['heal*', 'heil*', 'hurt', 'verletzt', 'espresso', 'coffee', 'kaffee', 'ammo', 'munition', 'shield*', 'schild*', 'ram', 'cpu', 'supply', 'supplies', 'item*', 'medkit', 'help me', 'hilfe', 'bandage'],
  where: ['where', 'wo', 'wohin', 'how do i get', 'direction*', 'richtung', 'way to', 'weg', 'find', 'map', 'karte'],
  hack: ['hack*', 'node*', 'turret*', 'wifi', 'wi-fi', 'tram grid', 'server*', 'crate*'],
  weapon: ['weapon*', 'gun*', 'waffe*', 'loadout', 'rifle', 'smg', 'dmr', 'shotgun', 'pistol', 'recoil'],
  party: ['party', 'music', 'musik', 'dance', 'tanz*', 'confetti', 'konfetti', 'song', 'track', 'beat*'],
  thanks: ['thank*', 'danke', 'thx', 'merci'],
  bye: ['bye', 'ciao', 'tschüss', 'tschuess', 'pfiat', 'later', 'see you'],
} as const;

export function detectIntent(text: string): Intent {
  const m = matcher(text);
  if (m(W.weather) && m(W.real)) return 'real_weather';
  if (m(W.when) && m(W.tipNoun)) return 'tip_timer';
  if (m(W.tip)) return 'tip';
  if (m(W.weather)) return 'weather';
  if (m(W.storm)) return 'storm';
  if (m(W.where) && findLandmarkInText(text)) return 'directions';
  if (m(W.supply)) return 'supply';
  if (m(W.hack)) return 'hack';
  if (m(W.weapon)) return 'weapon';
  if (m(W.where) || findLandmarkInText(text)) return 'directions';
  if (m(W.party)) return 'party';
  if (m(W.thanks)) return 'thanks';
  if (m(W.bye)) return 'bye';
  return 'chat';
}

const WEAPON_TALK: Record<string, string> = {
  compiler_ar: 'the Compiler AR: steady mid-range, burst mode past 35 metres',
  race_smg: 'the Race SMG: shreds up close, useless across the Teich',
  stacktrace_dmr: 'the Stacktrace DMR: four body taps, so find a high floor and be patient',
  gc_shotgun: 'the GC shotgun: garbage-collects anyone inside six metres',
  hotfix_pistol: 'the Hotfix pistol: a last resort, like a Friday deploy',
};

export class LocalFallbackProvider implements NpcProvider {
  readonly teacherGate: TeacherCooldownGate;
  readonly supplyLimiter: SupplyRateLimiter;
  private readonly handlers = new Set<(a: NpcAction) => void>();
  private readonly latencyMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private lastSnapshot: WorldContextSnapshot | null = null;
  private connected = false;

  constructor(opts: LocalFallbackOptions = {}) {
    this.latencyMs = opts.latencyMs ?? 250;
    this.now = opts.now ?? (() => Date.now() / 1000);
    this.random = opts.random ?? Math.random;
    this.teacherGate = opts.teacherGate ?? new TeacherCooldownGate({ now: this.now, random: this.random });
    this.supplyLimiter = opts.supplyLimiter ?? new SupplyRateLimiter({ now: this.now });
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async connect(_config: NpcProviderConfig = {}): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  pushWorldSnapshot(snapshot: WorldContextSnapshot): void {
    this.lastSnapshot = snapshot;
  }

  onAction(handler: (action: NpcAction) => void): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async startConversation(npcId: NpcId, playerId: string, snapshot: WorldContextSnapshot): Promise<void> {
    this.lastSnapshot = snapshot;
    const p = getPersona(npcId);
    const greet = p ? this.pick(p.lines.greetings) : `Hi, I'm ${npcId}. Ask me about the storm or the weather.`;
    const actions: NpcAction[] = [];
    if (npcId === 'prof_compiler') {
      const st = this.teacherGate.status(playerId);
      const extra = st.allowed
        ? ' A lecture is available right now.'
        : st.unlockedTipCount >= st.totalTips
          ? ' You have finished my curriculum, but I still take questions.'
          : ` Next lecture in ${formatMmSs(st.remainingSec)}.`;
      actions.push(this.speak(npcId, greet + extra, 'wise'));
    } else {
      actions.push(this.speak(npcId, greet, 'amused'));
    }
    actions.push({ type: 'emote', npcId, emote: npcId === 'mensa_sepp' ? 'coffee_sip' : 'wave' });
    await this.emit(actions);
  }

  async sendPlayerMessage(npcId: NpcId, text: string, snapshot: WorldContextSnapshot): Promise<void> {
    this.lastSnapshot = snapshot;
    await this.emit(this.respond(npcId, text, snapshot));
  }

  async endConversation(npcId: NpcId, _playerId: string): Promise<void> {
    const p = getPersona(npcId);
    if (p) await this.emit([this.speak(npcId, this.pick(p.lines.farewell), 'amused')]);
  }

  /** Pure reply logic (no emission). Exposed for tests and for servers that want mock replies. */
  respond(npcId: NpcId, text: string, s: WorldContextSnapshot): NpcAction[] {
    const intent = detectIntent(text);
    const playerId = s.player.id;
    const ctx: ToolCallContext = {
      npcId,
      playerId,
      snapshot: s,
      teacherGate: this.teacherGate,
      supplyLimiter: this.supplyLimiter,
      nowSec: this.now(),
    };
    const tool = (name: RealtimeToolName, args: Record<string, unknown> = {}) =>
      handleRealtimeToolCall({ name, arguments: JSON.stringify(args), call_id: `local_${name}` }, ctx);
    const persona = getPersona(npcId);

    switch (intent) {
      case 'real_weather':
        return [
          this.speak(npcId, `${this.realWeatherDodge(npcId)} On campus right now: ${weatherSentence(s.weather)}`, 'smug'),
        ];

      case 'weather':
        return [this.speak(npcId, this.weatherLine(npcId, s), 'wise')];

      case 'tip_timer': {
        const st = this.teacherGate.status(playerId);
        const self = npcId === 'prof_compiler';
        const line =
          st.unlockedTipCount >= st.totalTips
            ? self
              ? 'I have nothing left to teach you. Rare. Frightening.'
              : 'Prof. Compiler has nothing left to teach you. Rare. Frightening.'
            : st.allowed
              ? self
                ? 'A lecture is ready right now. Just ask, dear student.'
                : 'Prof. Compiler has a lecture ready right now. Kepler Plaza, chop chop.'
              : `${self ? 'My' : "Prof. Compiler's"} next lecture is in ${formatMmSs(st.remainingSec)}. ${st.unlockedTipCount}/${st.totalTips} done.`;
        return [this.speak(npcId, line, 'wise')];
      }

      case 'tip': {
        if (npcId !== 'prof_compiler') {
          const ping = tool('ping_campus_landmark', { landmark: 'kepler', label: 'Prof. Compiler' });
          const st = this.teacherGate.status(playerId);
          const when = st.allowed ? 'He has a lecture ready now.' : `His next lecture is in ${formatMmSs(st.remainingSec)}.`;
          return [
            this.speak(npcId, `Code tips? That is Prof. Compiler's department, at Kepler Plaza. ${when}`, 'amused'),
            ...ping.actions,
          ];
        }
        const res = tool('teach_programming_tip');
        if (res.ok) {
          const o = res.output as { tipTitle: string; summaryToSay: string; nextTipIn: string };
          return [
            this.speak(npcId, `${o.tipTitle}! ${firstSentence(o.summaryToSay)} The full card is in your Patch Deck. Next lecture in ${o.nextTipIn}.`, 'wise'),
            ...res.actions,
            { type: 'emote', npcId, emote: 'point' },
          ];
        }
        const o = res.output as { sayInCharacter?: string };
        return [
          this.speak(npcId, o.sayInCharacter ?? 'Not now, dear student.', 'smug'),
          { type: 'emote', npcId, emote: 'facepalm' },
        ];
      }

      case 'storm': {
        const st = s.storm;
        const xz: [number, number] = [s.player.position[0], s.player.position[2]];
        const dir = compassDirection(xz, st.safeCenter);
        const timing = st.shrinking ? 'It is shrinking right now' : `Next shrink in ${formatMmSs(st.nextShrinkSec)}`;
        const outM = Math.round(Math.max(0, distanceXZ(xz, st.safeCenter) - st.safeRadiusM));
        const where = st.playerInStorm
          ? outM > 5
            ? `You are IN the storm, ${outM} m out. Go ${dir}, now!`
            : `You are IN the storm, right at the edge. Go ${dir}, now!`
          : `You are safe for now. The zone centre is ${dir} of you.`;
        const flavour: Record<string, string> = {
          prof_compiler: 'The outage waits for no student.',
          mensa_sepp: 'That Nebel ate my lunch break once already.',
          sysadmin_heli: 'Scheduled outage. Nobody approved it.',
          pond_dj: 'The bass drop is coming!',
        };
        const actions: NpcAction[] = [
          this.speak(npcId, `${where} ${timing}. ${flavour[npcId] ?? ''}`.trim(), st.playerInStorm ? 'urgent' : 'wise'),
          { type: 'ping_map', landmark: 'safe_zone', x: st.safeCenter[0], z: st.safeCenter[1], label: 'Safe zone', durationSec: 12 },
          { type: 'emote', npcId, emote: 'point' },
        ];
        if (npcId === 'pond_dj' && !st.shrinking && st.nextShrinkSec <= 30) {
          actions.push({
            type: 'trigger_campus_flavor',
            effect: 'pa_announcement',
            landmark: 'teichwerk',
            message: `Storm shrinks in ${formatMmSs(st.nextShrinkSec)}. Move it, Linz!`,
          });
        }
        return actions;
      }

      case 'supply': {
        if (!persona || persona.supplies.length === 0) {
          const target = s.player.hp < 70 ? PERSONAS.mensa_sepp : PERSONAS.sysadmin_heli;
          const ping = tool('ping_campus_landmark', { landmark: target.spawn.landmark, label: target.shortName });
          return [
            this.speak(npcId, `I don't hand out gear, but ${target.shortName} does. ${target.spawn.note.split(',')[0]}. Marked it for you.`, 'amused'),
            ...ping.actions,
          ];
        }
        const item = this.chooseSupply(npcId, text, s);
        const res = tool('grant_player_supply', { item, reason: this.supplyReason(npcId, item) });
        if (res.ok) {
          return [
            this.speak(npcId, this.supplyLine(npcId, item), 'amused'),
            ...res.actions,
            { type: 'emote', npcId, emote: npcId === 'mensa_sepp' ? 'coffee_sip' : 'type_furiously' },
          ];
        }
        const retry = (res.output as { retryIn?: string }).retryIn ?? 'later';
        const refusal =
          npcId === 'mensa_sepp'
            ? `Management says one per customer. Come back in ${retry}.`
            : `Ticket closed: won't fix. Rate limit says ${retry}.`;
        return [this.speak(npcId, refusal, 'smug'), { type: 'emote', npcId, emote: 'facepalm' }];
      }

      case 'hack': {
        const open = s.campusNodes.filter((n) => !n.hackedBy);
        const node = open[0];
        if (!node) return [this.speak(npcId, 'Every node on campus is already hacked. Somebody was busy.', 'amused')];
        const ping = tool('ping_campus_landmark', { landmark: node.landmark, label: node.name.slice(0, 40) });
        const advice: Record<string, string> = {
          wifi_tower: 'Hold E on it to reveal everyone nearby.',
          turret: 'Take it over and it fights for you.',
          tram_grid: 'Overload it when someone walks the tracks.',
          server_crate: 'Decrypt it for epic loot, but it is loud.',
        };
        return [
          this.speak(npcId, `${node.name} at ${node.landmark} is still unclaimed. ${advice[node.type] ?? 'Hold E to hack it.'}`, 'urgent'),
          ...ping.actions,
        ];
      }

      case 'weapon': {
        const w = WEAPON_TALK[s.player.activeWeapon] ?? `your ${s.player.activeWeapon}`;
        const lines: Record<string, string> = {
          prof_compiler: `You carry ${w}. Grade: Gut. Recoil control: we will discuss.`,
          mensa_sepp: `${cap(w)}. In my day we fought with trays.`,
          sysadmin_heli: `Hardware audit: ${w}. Status: fine, operator: questionable.`,
          pond_dj: `Rocking ${w}! Make it sing!`,
        };
        return [this.speak(npcId, lines[npcId] ?? `You carry ${w}.`, 'amused')];
      }

      case 'directions': {
        const lm = findLandmarkInText(text) ?? resolveLandmark(text);
        if (!lm) {
          const names = CAMPUS_LANDMARKS.slice(0, 6).map((l) => l.name).join(', ');
          return [this.speak(npcId, `Where to? Try ${names}.`, 'wise')];
        }
        const xz: [number, number] = [s.player.position[0], s.player.position[2]];
        const d = Math.round(distanceXZ(xz, lm.xz));
        const ping = tool('ping_campus_landmark', { landmark: lm.id, label: lm.name.slice(0, 40) });
        return [
          this.speak(npcId, `${lm.name} is about ${d} m ${compassDirection(xz, lm.xz)}. ${lm.blurb}`, 'wise'),
          ...ping.actions,
          { type: 'emote', npcId, emote: 'point' },
        ];
      }

      case 'party': {
        if (npcId !== 'pond_dj') {
          return [this.speak(npcId, 'Music? Go see DJ Donauwelle at the Teichwerk. I have work to do.', 'smug')];
        }
        const fx = tool('trigger_campus_flavor', { effect: 'confetti_burst', landmark: 'teichwerk' });
        return [this.speak(npcId, 'Confetti for my favourite survivor! Linz, make some noise!', 'amused'), ...fx.actions];
      }

      case 'thanks':
        return [this.speak(npcId, persona ? this.pick(persona.lines.farewell) : 'Any time.', 'amused')];

      case 'bye':
        return [this.speak(npcId, persona ? this.pick(persona.lines.farewell) : 'Bye!', 'amused'), { type: 'emote', npcId, emote: 'wave' }];

      default: {
        const idle = persona ? this.pick(persona.lines.idle) : 'Interesting.';
        const hint =
          npcId === 'prof_compiler'
            ? 'Ask me for a tip, the storm, or the weather.'
            : npcId === 'mensa_sepp'
              ? 'Need an espresso? Hurt? Ask.'
              : npcId === 'sysadmin_heli'
                ? 'Ask about hack nodes, RAM or shields.'
                : 'Ask me where to go or what the storm is doing.';
        return [this.speak(npcId, `${idle} ${hint}`, 'amused')];
      }
    }
  }

  // ───────────────────────────────────────────── persona flavour

  private weatherLine(npcId: NpcId, s: WorldContextSnapshot): string {
    const w = weatherSentence(s.weather);
    switch (npcId) {
      case 'prof_compiler':
        return `Today's campus forecast: ${w} Adjust your aim accordingly.`;
      case 'mensa_sepp':
        return `Out on the terrace it's ${w} Perfect espresso weather. Everything is espresso weather.`;
      case 'sysadmin_heli':
        return `Environment report: ${w} Server room is 19 degrees, as it should be.`;
      case 'pond_dj':
        return `Weather check from the Teichwerk: ${w} Vibes: immaculate.`;
      default:
        return `Campus weather: ${w}`;
    }
  }

  private realWeatherDodge(npcId: NpcId): string {
    switch (npcId) {
      case 'prof_compiler':
        return 'The world outside this campus is not on the syllabus, dear student.';
      case 'mensa_sepp':
        return 'Outside the campus? No idea, I never leave the Mensa.';
      case 'sysadmin_heli':
        return 'External weather API: not my system. I only monitor the campus.';
      case 'pond_dj':
        return 'I only spin the campus forecast, superstar!';
      default:
        return 'I only know the campus forecast.';
    }
  }

  private chooseSupply(npcId: NpcId, text: string, s: WorldContextSnapshot) {
    const t = text;
    if (npcId === 'mensa_sepp') {
      if (has(t, ['ammo', 'munition', 'bullet*'])) return 'ammo_pack' as const;
      return s.player.hp < 100 || has(t, ['heal*', 'hurt', 'espresso', 'coffee', 'kaffee']) ? ('espresso_heal' as const) : ('ammo_pack' as const);
    }
    if (has(t, ['shield*', 'schild*'])) return 'shield_cell' as const;
    if (has(t, ['ram', 'cpu', 'patch*', 'memory'])) return 'ram_module' as const;
    return s.player.cpuBudgetUsed >= s.player.cpuBudgetMax * 0.6 ? ('ram_module' as const) : ('shield_cell' as const);
  }

  private supplyReason(npcId: NpcId, item: string): string {
    if (npcId === 'mensa_sepp') return item === 'espresso_heal' ? 'Doppio for the wounded' : 'Found it in the dishwasher';
    return item === 'ram_module' ? 'Spare DIMM from the SP4 rack' : 'Shield cell from the UPS room';
  }

  private supplyLine(npcId: NpcId, item: string): string {
    if (npcId === 'mensa_sepp') {
      return item === 'espresso_heal'
        ? 'Here, a doppio. Drink it, don’t admire it. You’ll feel your HP coming back.'
        : 'Ammo, found it in the dishwasher. Don’t ask.';
    }
    return item === 'ram_module'
      ? 'Spare RAM module. More headroom for your patches. Don’t overclock it.'
      : 'Shield cell. Have you tried turning your shield off and on again? No? Just use this.';
  }

  // ───────────────────────────────────────────── helpers

  private speak(npcId: NpcId, text: string, emotion: NpcEmotion): SpeakAction {
    return { type: 'speak', npcId, text, emotion };
  }

  private pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.random() * list.length) % list.length]!;
  }

  private emit(actions: NpcAction[]): Promise<void> {
    const deliver = () => {
      for (const a of actions) for (const h of this.handlers) h(a);
    };
    if (this.latencyMs <= 0) {
      return Promise.resolve().then(deliver);
    }
    return new Promise((resolve) =>
      setTimeout(() => {
        deliver();
        resolve();
      }, this.latencyMs),
    );
  }

  /** Last snapshot the game pushed (useful for debugging). */
  get snapshot(): WorldContextSnapshot | null {
    return this.lastSnapshot;
  }
}

function firstSentence(s: string): string {
  const m = /^.*?[.!?](\s|$)/.exec(s);
  return (m ? m[0] : s).trim();
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
