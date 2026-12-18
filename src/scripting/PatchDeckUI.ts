/**
 * Patch Deck — the live-coding overlay (toggle C or Tab).
 *
 * Left: ability knobs (sliders with live CPU delta), recipe chips, Prof. Compiler tips and loot chips.
 * Right: the code editor (highlighted overlay + line numbers), live diagnostics, CPU meter, slots and
 * COMPILE & DEPLOY [Ctrl+Enter]. Both sides edit the same source: moving a knob rewrites its
 * `SET key = value` line; editing that line moves the knob.
 *
 * Styles are injected once under `.pdk` and only read the `:root` tokens from main.css.
 */
import type { AbilityId, PatchProgram, ToastMessage } from '../shared/types';
import { ABILITIES, CPU_BUDGET, MAX_ACTIVE_PATCHES, PALETTE } from '../shared/constants';
import {
  type CompileResult,
  type PatchChipTemplate,
  type PatchEngine,
  type PatchEngineEvent,
  type PatchRecipe,
  type PatchRuntimeContext,
  type PatchTip,
  compilePatch,
  describeModifiers,
  estimateParamCpu,
  getPatchTemplate,
  highlightPatchLang,
  insertRecipe,
  recipesFor,
  upsertSetLine,
} from './PatchEngine';

export interface PatchDeckOptions {
  engine: PatchEngine;
  /** Mount point. Defaults to #ui-root, then document.body. */
  parent?: HTMLElement;
  /** KeyboardEvent.code values that toggle the deck. Default ['KeyC', 'Tab']. */
  toggleKeys?: string[];
  /** Return false to block opening (e.g. while dead, in a hack terminal or NPC chat). */
  canOpen?: () => boolean;
  /** Release pointer lock while open (default true). */
  releasePointerLock?: boolean;
  audio?: { playCompileSuccess?(): void; playSyntaxError?(): void; playHackKey?(): void };
  onOpenChange?(open: boolean): void;
  /** Fired after a successful deploy — send `{ type: 'patch_apply', patch }` from here. */
  onDeploy?(program: PatchProgram): void;
  /** Fired after a revert — send `{ type: 'patch_revert', patchId }`. */
  onRevert?(patchId: string): void;
  onToast?(toast: ToastMessage): void;
  /** Live player context so the deck can show which IF rules are true right now. */
  getRuntimeContext?(): PatchRuntimeContext | undefined;
}

const STYLE_ID = 'lr-patchdeck-styles';
const isTyping = (t: EventTarget | null): boolean =>
  t instanceof HTMLElement && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function fmtCpu(n: number): string {
  const r = Math.round(n * 10) / 10;
  return `${r > 0 ? '+' : ''}${r}`;
}

export class PatchDeckUI {
  private readonly engine: PatchEngine;
  private readonly opts: PatchDeckOptions;
  private readonly root: HTMLDivElement;
  private open_ = false;
  private source = '';
  private title = '';
  private editingId: string | null = null;
  private result: CompileResult | null = null;
  private compileTimer = 0;
  private recipeTab: 'starter' | 'pro' = 'starter';
  private tips: PatchTip[] = [];
  private chips: PatchChipTemplate[] = [];
  private unseenIntel = 0;
  private flashRange: [number, number] | null = null;
  private flashUntil = 0;
  private logs: string[] = [];
  private chipCostCache = new Map<string, number>();
  private draggingKnob: string | null = null;
  private knobSetters = new Map<string, (v: number) => void>();
  private unsub: () => void;

  // elements
  private elAbility!: HTMLDivElement;
  private elKnobs!: HTMLDivElement;
  private elChips!: HTMLDivElement;
  private elTabs!: HTMLDivElement;
  private elIntel!: HTMLDivElement;
  private elIntelBadge!: HTMLSpanElement;
  private elSlots!: HTMLDivElement;
  private elTitle!: HTMLInputElement;
  private elGutter!: HTMLDivElement;
  private elHl!: HTMLPreElement;
  private elTa!: HTMLTextAreaElement;
  private elDiags!: HTMLUListElement;
  private elCpuOthers!: HTMLDivElement;
  private elCpuThis!: HTMLDivElement;
  private elCpuText!: HTMLDivElement;
  private elCpuNote!: HTMLDivElement;
  private elCpuWrap!: HTMLDivElement;
  private elBreakdown!: HTMLUListElement;
  private elDeploy!: HTMLButtonElement;
  private elMode!: HTMLSpanElement;
  private elConsole!: HTMLDivElement;
  private elLive!: HTMLDivElement;

  constructor(opts: PatchDeckOptions) {
    this.opts = opts;
    this.engine = opts.engine;
    injectStyles();
    this.root = h('div', 'pdk');
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-label', 'Patch Deck');
    this.root.setAttribute('aria-hidden', 'true');
    this.build();
    (opts.parent ?? document.getElementById('ui-root') ?? document.body).appendChild(this.root);
    window.addEventListener('keydown', this.onWindowKey);
    this.unsub = this.engine.onChange(this.onEngine);
    this.loadStarter();
  }

  // ─────────────────────────────────────────── public API

  isOpen(): boolean {
    return this.open_;
  }

  open(): void {
    if (this.open_ || (this.opts.canOpen && !this.opts.canOpen())) return;
    this.open_ = true;
    this.root.classList.add('is-open');
    this.root.setAttribute('aria-hidden', 'false');
    if (this.opts.releasePointerLock !== false && document.pointerLockElement) document.exitPointerLock?.();
    this.unseenIntel = 0;
    this.renderAll();
    requestAnimationFrame(() => this.elTa.focus({ preventScroll: true }));
    this.opts.onOpenChange?.(true);
  }

  close(): void {
    if (!this.open_) return;
    this.open_ = false;
    this.root.classList.remove('is-open');
    this.root.setAttribute('aria-hidden', 'true');
    if (this.root.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    this.opts.onOpenChange?.(false);
  }

  toggle(): void {
    if (this.open_) this.close();
    else this.open();
  }

  /** Ability changed (lobby pick / respawn). Reloads the starter patch if the editor was untouched. */
  setAbility(id: AbilityId): void {
    const wasStarter = this.source.trim() === ABILITIES[this.engine.getAbility()].starterPatch.trim() || !this.source.trim();
    this.engine.setAbility(id);
    this.chipCostCache.clear();
    if (wasStarter) this.loadStarter();
    else this.recompile();
    this.renderAll();
  }

  /** Load arbitrary source into the editor (as a new patch). */
  loadSource(source: string, title = ''): void {
    this.source = source;
    this.title = title;
    this.editingId = null;
    this.elTa.value = source;
    this.elTitle.value = title;
    this.recompile();
    this.renderAll();
  }

  /** Prof. Compiler (or a remote NPC) unlocked a tip. */
  addTip(tip: PatchTip): void {
    if (this.tips.some((t) => t.id === tip.id)) return;
    this.tips.unshift({ ...tip, unlockedAt: tip.unlockedAt ?? Date.now() });
    if (!this.open_) this.unseenIntel += 1;
    this.renderIntel();
    this.renderIntelBadge();
  }

  /** Picked up a loot patch_chip (LootItem.patchTemplate). */
  addChip(template: string | PatchChipTemplate): boolean {
    const t = typeof template === 'string' ? getPatchTemplate(template) : template;
    if (!t || this.chips.some((c) => c.id === t.id)) return false;
    this.chips.unshift(t);
    if (!this.open_) this.unseenIntel += 1;
    this.renderIntel();
    this.renderIntelBadge();
    return true;
  }

  getTips(): PatchTip[] {
    return [...this.tips];
  }

  /** Append a line to the deck console (hook logs, buffs). */
  pushLog(text: string): void {
    this.logs.push(text);
    if (this.logs.length > 6) this.logs.shift();
    this.renderConsole();
  }

  /** Call each frame (cheap when closed). */
  update(_dt: number): void {
    if (!this.open_) return;
    if (this.flashRange && performance.now() > this.flashUntil) {
      this.flashRange = null;
      this.renderEditor();
    }
    this.renderCpu();
    this.renderLiveRules();
  }

  destroy(): void {
    window.removeEventListener('keydown', this.onWindowKey);
    this.unsub();
    window.clearTimeout(this.compileTimer);
    this.root.remove();
  }

  // ─────────────────────────────────────────── build

  private build(): void {
    const panel = h('div', 'pdk__panel');
    // header
    const head = h('header', 'pdk__head');
    const brand = h('div', 'pdk__brand');
    brand.append(h('span', 'pdk__brand-mark', '{ }'), h('span', 'pdk__brand-name', 'Patch Deck'));
    this.elAbility = h('div', 'pdk__ability');
    this.elMode = h('span', 'pdk__mode');
    const close = h('button', 'pdk__close');
    close.type = 'button';
    close.innerHTML = '<span class="pdk__kbd">Esc</span> Close';
    close.addEventListener('click', () => this.close());
    head.append(brand, this.elAbility, this.elMode, close);

    const body = h('div', 'pdk__body');

    // ── left: visual side
    const left = h('section', 'pdk__left');
    left.setAttribute('aria-label', 'Visual patching');
    const knobHead = h('div', 'pdk__sec');
    knobHead.append(h('span', 'pdk__sec-title', 'Knobs'), h('span', 'pdk__sec-hint', 'writes SET lines'));
    this.elKnobs = h('div', 'pdk__knobs');
    const chipHead = h('div', 'pdk__sec');
    chipHead.append(h('span', 'pdk__sec-title', 'Recipe chips'));
    this.elTabs = h('div', 'pdk__tabs');
    for (const tab of ['starter', 'pro'] as const) {
      const b = h('button', 'pdk__tab', tab === 'starter' ? 'Starter' : 'Pro · conditional');
      b.type = 'button';
      b.dataset.tab = tab;
      b.addEventListener('click', () => {
        this.recipeTab = tab;
        this.renderChips();
      });
      this.elTabs.append(b);
    }
    chipHead.append(this.elTabs);
    this.elChips = h('div', 'pdk__chips');
    const intelHead = h('div', 'pdk__sec');
    this.elIntelBadge = h('span', 'pdk__badge');
    intelHead.append(h('span', 'pdk__sec-title', 'Intel · tips & loot chips'), this.elIntelBadge);
    this.elIntel = h('div', 'pdk__intel');
    left.append(knobHead, this.elKnobs, chipHead, this.elChips, intelHead, this.elIntel);

    // ── right: code side
    const right = h('section', 'pdk__right');
    right.setAttribute('aria-label', 'Code editor');
    this.elSlots = h('div', 'pdk__slots');
    const titleRow = h('div', 'pdk__titlerow');
    this.elTitle = h('input', 'pdk__title');
    this.elTitle.placeholder = 'Patch name (optional)';
    this.elTitle.maxLength = 40;
    this.elTitle.spellcheck = false;
    this.elTitle.addEventListener('input', () => {
      this.title = this.elTitle.value;
    });
    const newBtn = h('button', 'pdk__ghost', 'New');
    newBtn.type = 'button';
    newBtn.title = 'Start a fresh patch in a new slot';
    newBtn.addEventListener('click', () => this.loadSource('', ''));
    const starterBtn = h('button', 'pdk__ghost', 'Starter');
    starterBtn.type = 'button';
    starterBtn.title = 'Load this ability’s starter patch';
    starterBtn.addEventListener('click', () => this.loadStarter());
    titleRow.append(this.elTitle, newBtn, starterBtn);

    const editor = h('div', 'pdk__editor');
    this.elGutter = h('div', 'pdk__gutter');
    const code = h('div', 'pdk__code');
    this.elHl = h('pre', 'pdk__hl');
    this.elHl.setAttribute('aria-hidden', 'true');
    this.elTa = h('textarea', 'pdk__ta');
    this.elTa.spellcheck = false;
    this.elTa.autocapitalize = 'off';
    this.elTa.setAttribute('autocomplete', 'off');
    this.elTa.setAttribute('autocorrect', 'off');
    this.elTa.setAttribute('aria-label', 'PatchLang source');
    this.elTa.addEventListener('input', () => {
      this.source = this.elTa.value;
      this.renderEditor();
      this.opts.audio?.playHackKey?.();
      this.scheduleCompile();
    });
    this.elTa.addEventListener('scroll', () => this.syncScroll());
    code.append(this.elHl, this.elTa);
    editor.append(this.elGutter, code);

    this.elDiags = h('ul', 'pdk__diags');
    this.elDiags.setAttribute('aria-live', 'polite');

    const cpu = h('div', 'pdk__cpu');
    const cpuTop = h('div', 'pdk__cpu-top');
    cpuTop.append(h('span', 'pdk__sec-title', 'CPU load'));
    this.elCpuText = h('div', 'pdk__cpu-text');
    cpuTop.append(this.elCpuText);
    this.elCpuWrap = h('div', 'pdk__cpu-bar');
    this.elCpuOthers = h('div', 'pdk__cpu-seg pdk__cpu-seg--others');
    this.elCpuThis = h('div', 'pdk__cpu-seg pdk__cpu-seg--this');
    const ticks = h('div', 'pdk__cpu-ticks');
    for (let i = 1; i < 10; i += 1) ticks.append(h('i'));
    this.elCpuWrap.append(this.elCpuOthers, this.elCpuThis, ticks);
    this.elCpuNote = h('div', 'pdk__cpu-note');
    this.elBreakdown = h('ul', 'pdk__breakdown');
    this.elLive = h('div', 'pdk__live');
    cpu.append(cpuTop, this.elCpuWrap, this.elCpuNote, this.elBreakdown, this.elLive);

    const foot = h('div', 'pdk__foot');
    this.elDeploy = h('button', 'pdk__deploy');
    this.elDeploy.type = 'button';
    this.elDeploy.addEventListener('click', () => this.deploy());
    const revertAll = h('button', 'pdk__ghost', 'Revert all');
    revertAll.type = 'button';
    revertAll.addEventListener('click', () => {
      const ids = this.engine.getActivePatchIds();
      this.engine.revertAll();
      ids.forEach((id) => this.opts.onRevert?.(id));
    });
    foot.append(revertAll, this.elDeploy);
    this.elConsole = h('div', 'pdk__console');

    right.append(this.elSlots, titleRow, editor, this.elDiags, cpu, foot, this.elConsole);
    body.append(left, right);
    panel.append(head, body);
    this.root.append(panel);

    // keys inside the deck never reach the game
    this.root.addEventListener('keydown', this.onDeckKey);
    this.root.addEventListener('keyup', (e) => e.stopPropagation());
    this.root.addEventListener('mousedown', (e) => {
      if (e.target === this.root) this.close();
    });
  }

  // ─────────────────────────────────────────── keys

  private onWindowKey = (e: KeyboardEvent): void => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const keys = this.opts.toggleKeys ?? ['KeyC', 'Tab'];
    if (!keys.includes(e.code)) return;
    if (isTyping(e.target) && !this.root.contains(e.target as Node)) return;
    if (this.open_ && this.root.contains(e.target as Node)) return; // handled by onDeckKey
    e.preventDefault();
    this.toggle();
  };

  private onDeckKey = (e: KeyboardEvent): void => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.deploy();
      return;
    }
    const inEditor = e.target === this.elTa;
    if (e.key === 'Tab' && inEditor) {
      e.preventDefault();
      const ta = this.elTa;
      const s = ta.selectionStart;
      ta.setRangeText('  ', s, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input'));
      return;
    }
    if (!isTyping(e.target) && (e.code === 'KeyC' || e.code === 'Tab') && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      this.close();
    }
  };

  // ─────────────────────────────────────────── compile & deploy

  private loadStarter(): void {
    const spec = ABILITIES[this.engine.getAbility()];
    this.loadSource(spec.starterPatch, `${spec.name} starter`);
  }

  private scheduleCompile(): void {
    window.clearTimeout(this.compileTimer);
    this.compileTimer = window.setTimeout(() => {
      this.recompile();
      this.renderDiagnostics();
      this.renderEditor();
      this.renderCpu();
      this.syncKnobsFromSource();
    }, 110);
  }

  private recompile(): void {
    this.result = this.engine.compile(this.source, this.title || undefined);
  }

  private deploy(): void {
    window.clearTimeout(this.compileTimer);
    this.recompile();
    const res = this.result!;
    const replaceId = this.editingId && this.engine.getActivePatchIds().includes(this.editingId) ? this.editingId : undefined;
    const out = this.engine.deploy(res, { title: this.title || undefined, replaceId });
    if (out.ok) {
      this.editingId = out.program.id;
      this.opts.audio?.playCompileSuccess?.();
      this.flashDeploy('ok');
      this.pushLog(`deployed "${out.program.title}" · ${out.program.cpuCost} CPU · total ${out.totalCpu}/${CPU_BUDGET}`);
      this.opts.onDeploy?.(out.program);
      this.opts.onToast?.({ tone: 'patch', title: `Patch live · ${out.program.title}`, body: `${out.program.cpuCost} CPU · load ${out.totalCpu}/${CPU_BUDGET}` });
    } else {
      this.opts.audio?.playSyntaxError?.();
      this.flashDeploy(out.overheated ? 'overheat' : 'err');
      this.pushLog(`✗ ${out.reason ?? 'compile failed'}`);
      if (out.overheated) this.opts.onToast?.({ tone: 'danger', title: 'CPU OVERHEAT', body: out.reason });
      if (out.program.diagnostics.length) this.result = { ...res, program: out.program };
    }
    this.renderAll();
  }

  private flashDeploy(kind: 'ok' | 'err' | 'overheat'): void {
    const cls = `is-${kind}`;
    this.elDeploy.classList.remove('is-ok', 'is-err', 'is-overheat');
    void this.elDeploy.offsetWidth;
    this.elDeploy.classList.add(cls);
    window.setTimeout(() => this.elDeploy.classList.remove(cls), 900);
  }

  private onEngine = (e: PatchEngineEvent): void => {
    if (e.type === 'buff') this.pushLog(`buff ${e.buff.label}`);
    if (e.type === 'overheat') this.pushLog('CPU overheated — patches suspended');
    if (e.type === 'recovered') this.pushLog('CPU cooled — patches resumed');
    if (e.type === 'reverted' && this.editingId === e.patchId) this.editingId = null;
    if (this.open_) {
      this.renderSlots();
      this.renderCpu();
    }
  };

  // ─────────────────────────────────────────── rendering

  private renderAll(): void {
    if (!this.result) this.recompile();
    this.renderAbility();
    this.renderKnobs();
    this.renderChips();
    this.renderIntel();
    this.renderIntelBadge();
    this.renderSlots();
    this.renderEditor();
    this.renderDiagnostics();
    this.renderCpu();
    this.renderConsole();
  }

  private renderAbility(): void {
    const spec = ABILITIES[this.engine.getAbility()];
    const color = PALETTE[spec.accent];
    this.elAbility.innerHTML = '';
    const glyph = h('span', 'pdk__glyph', spec.glyph);
    glyph.style.setProperty('--acc', color);
    const txt = h('span', 'pdk__ability-txt');
    txt.append(h('strong', undefined, spec.name), h('span', undefined, ` · ${spec.role} · hooks ${spec.hooks.map((x) => x.replace(/^on/, '')).join(' / ')}`));
    this.elAbility.append(glyph, txt);
  }

  private renderKnobs(): void {
    const spec = ABILITIES[this.engine.getAbility()];
    const params = this.result?.params ?? {};
    this.elKnobs.innerHTML = '';
    this.knobSetters.clear();
    for (const p of spec.params) {
      const row = h('label', 'pdk__knob');
      const top = h('div', 'pdk__knob-top');
      const val = params[p.key] ?? p.value;
      const value = h('span', 'pdk__knob-val', `${val}${p.unit}`);
      const delta = h('span', 'pdk__knob-cpu');
      const setDelta = (v: number) => {
        const c = estimateParamCpu(spec.id, p.key, v);
        delta.textContent = c === 0 ? 'default' : `${fmtCpu(c)} CPU`;
        delta.classList.toggle('is-cost', c > 0);
        delta.classList.toggle('is-refund', c < 0);
      };
      setDelta(val);
      top.append(h('span', 'pdk__knob-label', p.label), value, delta);
      const range = h('input', 'pdk__range');
      range.type = 'range';
      range.min = String(p.min);
      range.max = String(p.max);
      range.step = String(p.step);
      range.value = String(val);
      range.dataset.key = p.key;
      range.setAttribute('aria-label', `${p.label} (${p.cpuPerStep >= 0 ? '+' : ''}${p.cpuPerStep} CPU per step)`);
      const pct = () => ((Number(range.value) - p.min) / (p.max - p.min)) * 100;
      range.style.setProperty('--fill', `${pct()}%`);
      this.knobSetters.set(p.key, (v: number) => {
        if (document.activeElement === range && this.draggingKnob === p.key) return;
        range.value = String(v);
        value.textContent = `${v}${p.unit}`;
        range.style.setProperty('--fill', `${pct()}%`);
        setDelta(v);
      });
      range.style.setProperty('--def', `${((p.value - p.min) / (p.max - p.min)) * 100}%`);
      range.addEventListener('pointerdown', () => (this.draggingKnob = p.key));
      range.addEventListener('pointerup', () => (this.draggingKnob = null));
      range.addEventListener('input', () => {
        const v = Number(range.value);
        value.textContent = `${v}${p.unit}`;
        range.style.setProperty('--fill', `${pct()}%`);
        setDelta(v);
        this.source = upsertSetLine(this.source, p.key, Math.abs(v - p.value) < 1e-9 ? null : v);
        this.elTa.value = this.source;
        const line = this.source.split('\n').findIndex((l) => new RegExp(`^\\s*SET\\s+${p.key}\\b`).test(l));
        if (line >= 0) this.flash(line + 1, line + 1);
        this.renderEditor();
        this.scheduleCompile();
      });
      const scale = h('div', 'pdk__knob-scale');
      scale.append(h('span', undefined, `${p.min}`), h('span', undefined, `${p.cpuPerStep >= 0 ? '+' : ''}${p.cpuPerStep}/step`), h('span', undefined, `${p.max}`));
      row.append(top, range, scale);
      this.elKnobs.append(row);
    }
  }

  private syncKnobsFromSource(): void {
    const spec = ABILITIES[this.engine.getAbility()];
    const params = this.result?.params ?? {};
    for (const p of spec.params) {
      if (p.key === this.draggingKnob) continue;
      this.knobSetters.get(p.key)?.(params[p.key] ?? p.value);
    }
  }

  private chipCost(code: string): number {
    const key = `${this.engine.getAbility()}|${code}`;
    let c = this.chipCostCache.get(key);
    if (c === undefined) {
      c = compilePatch(code, { abilityId: this.engine.getAbility() }).program.cpuCost;
      this.chipCostCache.set(key, c);
    }
    return c;
  }

  private renderChips(): void {
    this.elTabs.querySelectorAll<HTMLButtonElement>('.pdk__tab').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === this.recipeTab));
    this.elChips.innerHTML = '';
    const list = recipesFor(this.engine.getAbility()).filter((r) => r.tier === this.recipeTab);
    for (const r of list) this.elChips.append(this.chipButton(r));
  }

  private chipButton(r: PatchRecipe): HTMLButtonElement {
    const b = h('button', `pdk__chip pdk__chip--${r.category}`);
    b.type = 'button';
    b.title = `${r.description}\n\n${r.code}`;
    const name = h('span', 'pdk__chip-name', r.label);
    const cost = h('span', 'pdk__chip-cpu', `${this.chipCost(r.code)} CPU`);
    const code = h('code', 'pdk__chip-code', r.code.split('\n')[0]);
    b.append(name, cost, code);
    if (r.abilityId) b.classList.add('is-ability');
    b.addEventListener('click', () => {
      const ins = insertRecipe(this.source, r);
      this.source = ins.source;
      this.elTa.value = this.source;
      this.flash(ins.fromLine, ins.toLine);
      this.recompile();
      this.renderAll();
    });
    return b;
  }

  private renderIntel(): void {
    this.elIntel.innerHTML = '';
    if (!this.tips.length && !this.chips.length) {
      const empty = h('p', 'pdk__empty');
      empty.innerHTML =
        'Nothing yet. Ask <strong>Prof. Dr. Compiler</strong> for a tip (one every 5:00) or decrypt a <strong>Science Park server crate</strong> for patch chips.';
      this.elIntel.append(empty);
      return;
    }
    for (const t of this.tips) {
      const card = h('div', 'pdk__card pdk__card--tip');
      const head = h('div', 'pdk__card-head');
      head.append(h('span', 'pdk__card-kind', t.source === 'remote_npc' ? 'NPC tip' : 'Prof. tip'), h('strong', undefined, t.title));
      const pre = h('pre', 'pdk__card-code');
      pre.innerHTML = highlightPatchLang(t.codeSnippet);
      const p = h('p', 'pdk__card-text', t.explanation);
      const row = h('div', 'pdk__card-actions');
      row.append(
        this.actionBtn('Insert', () => this.insertSnippet(t.codeSnippet)),
        this.actionBtn('Load as new', () => this.loadSource(t.codeSnippet, t.title)),
      );
      card.append(head, pre, p, row);
      this.elIntel.append(card);
    }
    for (const c of this.chips) {
      const card = h('div', `pdk__card pdk__card--chip is-${c.rarity}`);
      const head = h('div', 'pdk__card-head');
      head.append(h('span', 'pdk__card-kind', `${c.rarity} chip`), h('strong', undefined, c.title), h('span', 'pdk__chip-cpu', `${this.chipCost(c.code)} CPU`));
      const p = h('p', 'pdk__card-text', c.blurb);
      const row = h('div', 'pdk__card-actions');
      row.append(
        this.actionBtn('Load', () => this.loadSource(c.code, c.title)),
        this.actionBtn('Insert', () => this.insertSnippet(c.code)),
      );
      card.append(head, p, row);
      this.elIntel.append(card);
    }
  }

  private renderIntelBadge(): void {
    this.elIntelBadge.textContent = this.unseenIntel ? `${this.unseenIntel} new` : `${this.tips.length + this.chips.length}`;
    this.elIntelBadge.classList.toggle('is-new', this.unseenIntel > 0);
  }

  private actionBtn(label: string, fn: () => void): HTMLButtonElement {
    const b = h('button', 'pdk__mini', label);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  }

  private insertSnippet(code: string): void {
    const ins = insertRecipe(this.source, { code, label: 'snippet' });
    this.source = ins.source;
    this.elTa.value = this.source;
    this.flash(ins.fromLine, ins.toLine);
    this.recompile();
    this.renderAll();
  }

  private renderSlots(): void {
    const active = this.engine.getActivePatches();
    this.elSlots.innerHTML = '';
    for (let i = 0; i < MAX_ACTIVE_PATCHES; i += 1) {
      const p = active[i];
      const slot = h('div', `pdk__slot${p ? ' is-full' : ''}${p && p.id === this.editingId ? ' is-editing' : ''}${p?.status === 'overheated' ? ' is-hot' : ''}`);
      if (!p) {
        slot.append(h('span', 'pdk__slot-idx', `0${i + 1}`), h('span', 'pdk__slot-empty', 'empty slot'));
      } else {
        const open = h('button', 'pdk__slot-main');
        open.type = 'button';
        open.title = 'Edit this patch (deploy replaces it)';
        open.append(h('span', 'pdk__slot-idx', `0${i + 1}`), h('span', 'pdk__slot-name', p.title), h('span', 'pdk__slot-cpu', `${p.cpuCost}`));
        open.addEventListener('click', () => {
          this.source = p.source;
          this.title = p.title;
          this.editingId = p.id;
          this.elTa.value = p.source;
          this.elTitle.value = p.title;
          this.recompile();
          this.renderAll();
        });
        const x = h('button', 'pdk__slot-x', '×');
        x.type = 'button';
        x.title = 'Revert patch';
        x.setAttribute('aria-label', `Revert ${p.title}`);
        x.addEventListener('click', () => {
          if (this.engine.revert(p.id)) this.opts.onRevert?.(p.id);
        });
        slot.append(open, x);
      }
      this.elSlots.append(slot);
    }
  }

  private flash(from: number, to: number): void {
    this.flashRange = [from, to];
    this.flashUntil = performance.now() + 1100;
  }

  private renderEditor(): void {
    const lines = this.source.split('\n');
    const diags = this.result?.program.diagnostics ?? [];
    const sev = new Map<number, string>();
    for (const d of diags) {
      const cur = sev.get(d.line);
      if (!cur || d.severity === 'error' || (d.severity === 'warning' && cur === 'info')) sev.set(d.line, d.severity);
    }
    const fr = this.flashRange;
    let hl = '';
    let gut = '';
    lines.forEach((ln, i) => {
      const n = i + 1;
      const fl = fr && n >= fr[0] && n <= fr[1] ? ' is-flash' : '';
      const s = sev.get(n);
      hl += `<span class="pdk-line${fl}${s ? ` is-${s}` : ''}">${highlightPatchLang(ln) || ' '}</span>\n`;
      gut += `<span class="${s ? `is-${s}` : ''}${fl}">${n}</span>`;
    });
    this.elHl.innerHTML = hl;
    this.elGutter.innerHTML = gut;
    this.syncScroll();
  }

  private syncScroll(): void {
    this.elHl.scrollTop = this.elTa.scrollTop;
    this.elHl.scrollLeft = this.elTa.scrollLeft;
    this.elGutter.scrollTop = this.elTa.scrollTop;
  }

  private renderDiagnostics(): void {
    const diags = this.result?.program.diagnostics ?? [];
    this.elDiags.innerHTML = '';
    if (!diags.length && this.result?.ok) {
      const li = h('li', 'pdk__diag is-ok');
      const mods = describeModifiers(this.result.program.modifiers);
      li.textContent = `✓ compiles${this.result.hooks.length ? ` · hooks ${this.result.hooks.join(', ')}` : ''}${mods.length ? ` · always-on: ${mods.join(', ')}` : ''}`;
      this.elDiags.append(li);
      return;
    }
    for (const d of diags.slice(0, 5)) {
      const li = h('li', `pdk__diag is-${d.severity}`);
      const at = h('button', 'pdk__diag-at', `L${d.line}${d.column ? `:${d.column}` : ''}`);
      at.type = 'button';
      at.addEventListener('click', () => this.gotoLine(d.line));
      li.append(at, h('span', undefined, d.message));
      this.elDiags.append(li);
    }
    if (diags.length > 5) this.elDiags.append(h('li', 'pdk__diag is-info', `+${diags.length - 5} more`));
  }

  private gotoLine(line: number): void {
    const lines = this.source.split('\n');
    let pos = 0;
    for (let i = 0; i < line - 1 && i < lines.length; i += 1) pos += lines[i]!.length + 1;
    this.elTa.focus();
    this.elTa.setSelectionRange(pos, pos + (lines[line - 1]?.length ?? 0));
  }

  private renderCpu(): void {
    const active = this.engine.getActivePatches();
    const others = active.filter((p) => p.id !== this.editingId).reduce((s, p) => s + p.cpuCost, 0);
    const mine = this.result?.program.cpuCost ?? 0;
    const editingLive = !!this.editingId && active.some((p) => p.id === this.editingId);
    const projected = others + mine;
    const over = projected > CPU_BUDGET;
    const hot = this.engine.isOverheated();
    this.elCpuOthers.style.width = `${Math.min(100, (others / CPU_BUDGET) * 100)}%`;
    this.elCpuThis.style.width = `${Math.max(0, Math.min(100 - (others / CPU_BUDGET) * 100, (mine / CPU_BUDGET) * 100))}%`;
    this.elCpuWrap.classList.toggle('is-over', over);
    this.elCpuWrap.classList.toggle('is-hot', hot);
    this.elCpuText.innerHTML = `<span class="pdk__num">${others}</span> live + <span class="pdk__num pdk__num--this">${mine}</span> this = <span class="pdk__num${over ? ' pdk__num--over' : ''}">${projected}</span> / ${CPU_BUDGET}`;
    const savings = this.result?.savings ?? 0;
    if (hot) this.elCpuNote.innerHTML = `<span class="pdk__warn">OVERHEATED</span> patches suspended · ${Math.ceil(this.engine.overheatRemaining())}s`;
    else if (over) this.elCpuNote.innerHTML = `<span class="pdk__warn">Overheat risk</span> deploying now suspends every patch for 6s. Make effects conditional (IF / ON) to save 40%.`;
    else if (savings > 0.4) this.elCpuNote.innerHTML = `Smart-code savings <span class="pdk__save">−${Math.round(savings)} CPU</span> from conditional / event rules`;
    else this.elCpuNote.textContent = 'Tip: IF and ON rules cost 40% less than always-on PIPE boosts.';
    // breakdown
    this.elBreakdown.innerHTML = '';
    for (const l of (this.result?.cpuLines ?? []).slice(0, 6)) {
      const li = h('li', `pdk__bd is-${l.scope}`);
      li.append(h('span', 'pdk__bd-line', `L${l.line}`), h('span', 'pdk__bd-label', l.label), h('span', 'pdk__bd-cost', `${fmtCpu(l.cost)}`));
      if (l.baseCost > l.cost + 0.05 && l.cost > 0) li.title = `Base ${l.baseCost} CPU → ${l.cost} after the ${l.scope} discount`;
      this.elBreakdown.append(li);
    }
    const busy = !editingLive && active.length >= MAX_ACTIVE_PATCHES;
    const label = editingLive ? 'Compile & hot-swap' : 'Compile & deploy';
    this.elDeploy.innerHTML = `${label} <span class="pdk__kbd">Ctrl</span><span class="pdk__kbd">Enter</span>`;
    this.elDeploy.disabled = hot || !this.result?.ok || mine === 0 || busy;
    this.elDeploy.title = busy ? `${MAX_ACTIVE_PATCHES}/${MAX_ACTIVE_PATCHES} slots busy — revert one` : '';
    this.elMode.textContent = hot ? `OVERHEAT ${Math.ceil(this.engine.overheatRemaining())}s` : `CPU ${this.engine.getCpuLoad()}/${CPU_BUDGET} · ${active.length}/${MAX_ACTIVE_PATCHES} slots`;
    this.elMode.classList.toggle('is-hot', hot);
  }

  private renderLiveRules(): void {
    const ctx = this.opts.getRuntimeContext?.();
    if (!ctx) {
      this.elLive.textContent = '';
      return;
    }
    const mods = describeModifiers(this.engine.getModifiers(ctx));
    const buffs = this.engine.getActiveBuffs();
    const text = mods.length ? `Live right now: ${mods.join(' · ')}` : 'Live right now: no effects active';
    const t = buffs.length ? `${text} · ${buffs.length} timed buff${buffs.length > 1 ? 's' : ''}` : text;
    if (this.elLive.textContent !== t) this.elLive.textContent = t;
  }

  private renderConsole(): void {
    this.elConsole.innerHTML = '';
    for (const l of this.logs) this.elConsole.append(h('div', l.startsWith('✗') ? 'is-err' : undefined, `> ${l}`));
  }
}

// ───────────────────────────────────────────────────────────── styles

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
.pdk{--pk-ink:var(--ink,#0e1012);--pk-panel:var(--panel-strong,rgba(14,16,18,.86));--pk-solid:var(--panel-solid,#15181b);--pk-line:var(--line,rgba(236,230,218,.16));--pk-line2:var(--line-strong,rgba(236,230,218,.34));--pk-paper:var(--paper,#ece6da);--pk-dim:var(--paper-dim,#a59f94);--pk-faint:var(--paper-faint,#6b675f);--pk-signal:var(--signal,#f2a33a);--pk-intel:var(--intel,#4fb7b0);--pk-harm:var(--harm,#e5484d);--pk-cpu:var(--cpu,#c8b560);--pk-mono:var(--f-mono,'JetBrains Mono',ui-monospace,monospace);--pk-disp:var(--f-display,'Barlow Condensed','Arial Narrow',sans-serif);--pk-body:var(--f-body,'Barlow',system-ui,sans-serif);
  position:fixed;inset:0;z-index:60;display:grid;place-items:center;padding:clamp(8px,2.4vw,28px);background:rgba(8,9,10,.46);backdrop-filter:blur(3px) saturate(.8);opacity:0;pointer-events:none;transition:opacity 140ms ease;color:var(--pk-paper);font-family:var(--pk-body)}
.pdk.is-open{opacity:1;pointer-events:auto}
.pdk__panel{width:min(1180px,100%);max-height:100%;display:flex;flex-direction:column;background:linear-gradient(180deg,rgba(21,24,27,.97),rgba(14,16,18,.97));border:1px solid var(--pk-line2);box-shadow:0 30px 80px rgba(0,0,0,.55);clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px));transform:translateY(8px) scale(.985);transition:transform 180ms cubic-bezier(.2,.8,.2,1)}
.pdk.is-open .pdk__panel{transform:none}
.pdk__head{display:flex;align-items:center;gap:16px;padding:10px 16px;border-bottom:1px solid var(--pk-line)}
.pdk__brand{display:flex;align-items:baseline;gap:8px;font-family:var(--pk-disp);font-weight:700;font-size:20px;letter-spacing:.12em;text-transform:uppercase}
.pdk__brand-mark{font-family:var(--pk-mono);color:var(--pk-signal);font-size:15px;letter-spacing:0}
.pdk__ability{display:flex;align-items:center;gap:10px;min-width:0;flex:1;color:var(--pk-dim);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pdk__ability strong{color:var(--pk-paper);font-family:var(--pk-disp);font-size:16px;letter-spacing:.08em}
.pdk__ability-txt{overflow:hidden;text-overflow:ellipsis}
.pdk__glyph{display:inline-grid;place-items:center;width:30px;height:30px;border:1px solid var(--acc);color:var(--acc);font-family:var(--pk-mono);font-weight:700;font-size:12px;flex:none}
.pdk__mode{font-family:var(--pk-mono);font-size:12px;color:var(--pk-cpu);white-space:nowrap}
.pdk__mode.is-hot{color:var(--pk-harm);animation:pdk-blink .6s steps(2) infinite}
.pdk__close,.pdk__ghost,.pdk__mini{background:transparent;border:1px solid transparent;color:var(--pk-dim);font-family:var(--pk-disp);font-weight:600;letter-spacing:.1em;text-transform:uppercase;font-size:13px;padding:6px 10px;cursor:pointer;display:inline-flex;gap:6px;align-items:center}
.pdk__close:hover,.pdk__ghost:hover,.pdk__mini:hover{color:var(--pk-paper);background:rgba(236,230,218,.06)}
.pdk__mini{border-color:var(--pk-line);font-size:12px;padding:4px 9px}
.pdk__kbd{display:inline-grid;place-items:center;min-width:20px;height:19px;padding:0 5px;border:1px solid var(--pk-line2);border-bottom-width:2px;border-radius:3px;font-family:var(--pk-mono);font-size:10px;font-weight:700;letter-spacing:0;text-transform:none;line-height:1}
.pdk__body{display:grid;grid-template-columns:minmax(280px,380px) 1fr;min-height:0;flex:1;overflow:hidden}
.pdk__left{border-right:1px solid var(--pk-line);padding:12px 14px 16px;overflow:auto;display:flex;flex-direction:column;gap:8px}
.pdk__right{padding:12px 16px 14px;display:flex;flex-direction:column;gap:9px;min-width:0;overflow:auto}
.pdk__sec{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px}
.pdk__sec-title{font-family:var(--pk-disp);font-weight:600;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--pk-dim)}
.pdk__sec-hint{font-family:var(--pk-mono);font-size:10px;color:var(--pk-faint)}
.pdk__badge{font-family:var(--pk-mono);font-size:10px;color:var(--pk-faint);padding:1px 6px;border:1px solid var(--pk-line)}
.pdk__badge.is-new{color:var(--pk-ink);background:var(--pk-intel);border-color:var(--pk-intel)}
.pdk__knobs{display:flex;flex-direction:column;gap:10px}
.pdk__knob{display:block;cursor:pointer}
.pdk__knob-top{display:flex;align-items:baseline;gap:8px;font-size:13px}
.pdk__knob-label{flex:1;color:var(--pk-paper)}
.pdk__knob-val{font-family:var(--pk-disp);font-weight:700;font-size:17px;font-variant-numeric:tabular-nums}
.pdk__knob-cpu{font-family:var(--pk-mono);font-size:11px;color:var(--pk-faint);min-width:64px;text-align:right}
.pdk__knob-cpu.is-cost{color:var(--pk-cpu)}.pdk__knob-cpu.is-refund{color:var(--pk-intel)}
.pdk__knob-scale{display:flex;justify-content:space-between;font-family:var(--pk-mono);font-size:10px;color:var(--pk-faint)}
.pdk__range{-webkit-appearance:none;appearance:none;width:100%;height:22px;background:transparent;margin:2px 0;cursor:pointer}
.pdk__range::-webkit-slider-runnable-track{height:4px;background:linear-gradient(90deg,var(--pk-signal) 0 var(--fill),rgba(236,230,218,.14) var(--fill) 100%)}
.pdk__range::-moz-range-track{height:4px;background:linear-gradient(90deg,var(--pk-signal) 0 var(--fill),rgba(236,230,218,.14) var(--fill) 100%)}
.pdk__range::-webkit-slider-thumb{-webkit-appearance:none;width:12px;height:18px;margin-top:-7px;background:var(--pk-paper);border:2px solid var(--pk-ink);box-shadow:0 0 0 1px var(--pk-signal)}
.pdk__range::-moz-range-thumb{width:10px;height:16px;border-radius:0;background:var(--pk-paper);border:2px solid var(--pk-ink)}
.pdk__range:focus-visible{outline:2px solid var(--pk-signal);outline-offset:2px}
.pdk__tabs{display:flex;gap:2px}
.pdk__tab{background:transparent;border:1px solid var(--pk-line);color:var(--pk-dim);font-family:var(--pk-disp);font-weight:600;font-size:11px;letter-spacing:.1em;text-transform:uppercase;padding:3px 8px;cursor:pointer}
.pdk__tab.is-on{color:var(--pk-ink);background:var(--pk-paper);border-color:var(--pk-paper)}
.pdk__chips{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px}
.pdk__chip{position:relative;display:grid;grid-template-columns:1fr auto;gap:2px 6px;text-align:left;padding:7px 9px 7px 11px;background:rgba(236,230,218,.04);border:1px solid var(--pk-line);color:var(--pk-paper);cursor:pointer;transition:background 120ms,border-color 120ms,transform 120ms}
.pdk__chip::before{content:'';position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--pk-signal)}
.pdk__chip--move::before{background:#9fc27a}.pdk__chip--defense::before{background:#5aa9e6}.pdk__chip--intel::before,.pdk__chip--hack::before{background:var(--pk-intel)}.pdk__chip--ability::before{background:var(--pk-cpu)}
.pdk__chip:hover{background:rgba(236,230,218,.09);border-color:var(--pk-line2)}
.pdk__chip:active{transform:translateY(1px)}
.pdk__chip-name{font-family:var(--pk-disp);font-weight:700;font-size:14px;letter-spacing:.04em}
.pdk__chip-cpu{font-family:var(--pk-mono);font-size:10px;color:var(--pk-cpu);align-self:center}
.pdk__chip-code{grid-column:1/-1;font-family:var(--pk-mono);font-size:10px;color:var(--pk-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pdk__intel{display:flex;flex-direction:column;gap:6px}
.pdk__empty{margin:0;font-size:12px;color:var(--pk-faint);line-height:1.45}
.pdk__empty strong{color:var(--pk-dim)}
.pdk__card{border:1px solid var(--pk-line);padding:8px 10px;background:rgba(79,183,176,.05)}
.pdk__card--chip{background:rgba(236,230,218,.03)}
.pdk__card--chip.is-rare{border-color:rgba(76,155,232,.5)}.pdk__card--chip.is-epic{border-color:rgba(168,132,216,.55)}.pdk__card--chip.is-legendary{border-color:rgba(232,182,76,.6)}
.pdk__card-head{display:flex;gap:8px;align-items:baseline}
.pdk__card-head strong{flex:1;font-family:var(--pk-disp);font-size:14px;letter-spacing:.04em}
.pdk__card-kind{font-family:var(--pk-mono);font-size:10px;text-transform:uppercase;color:var(--pk-intel)}
.pdk__card-code{margin:6px 0;font-family:var(--pk-mono);font-size:11px;white-space:pre-wrap;color:var(--pk-paper)}
.pdk__card-text{margin:4px 0;font-size:12px;color:var(--pk-dim);line-height:1.4}
.pdk__card-actions{display:flex;gap:6px}
.pdk__slots{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.pdk__slot{display:flex;align-items:stretch;min-height:34px;border:1px dashed var(--pk-line);font-family:var(--pk-mono);font-size:11px;color:var(--pk-faint)}
.pdk__slot.is-full{border-style:solid;border-color:var(--pk-line2);color:var(--pk-paper);background:rgba(242,163,58,.06)}
.pdk__slot.is-editing{border-color:var(--pk-signal);box-shadow:inset 0 0 0 1px var(--pk-signal)}
.pdk__slot.is-hot{border-color:var(--pk-harm);background:rgba(229,72,77,.1)}
.pdk__slot-main{flex:1;display:flex;align-items:center;gap:8px;min-width:0;background:transparent;border:0;color:inherit;font:inherit;padding:0 8px;cursor:pointer;text-align:left}
.pdk__slot>.pdk__slot-idx{padding:0 8px;align-self:center}
.pdk__slot-idx{color:var(--pk-faint)}
.pdk__slot-empty{align-self:center}
.pdk__slot-name{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--pk-body);font-size:12px}
.pdk__slot-cpu{color:var(--pk-cpu)}
.pdk__slot-x{background:transparent;border:0;border-left:1px solid var(--pk-line);color:var(--pk-dim);width:28px;cursor:pointer;font-size:16px}
.pdk__slot-x:hover{color:var(--pk-harm)}
.pdk__titlerow{display:flex;gap:6px;align-items:center}
.pdk__title{flex:1;min-width:0;height:32px;padding:0 10px;background:rgba(14,16,18,.6);border:1px solid var(--pk-line);color:var(--pk-paper);font-family:var(--pk-disp);font-weight:600;font-size:15px;letter-spacing:.05em;outline:none}
.pdk__title:focus{border-color:var(--pk-signal)}
.pdk__editor{display:flex;min-height:200px;height:clamp(200px,34vh,360px);border:1px solid var(--pk-line2);background:#0b0d0e;font-family:var(--pk-mono);font-size:13px;line-height:20px}
.pdk__gutter{flex:none;width:40px;padding:10px 0;overflow:hidden;text-align:right;color:var(--pk-faint);border-right:1px solid var(--pk-line);user-select:none;background:rgba(236,230,218,.02)}
.pdk__gutter span{display:block;padding-right:8px;height:20px}
.pdk__gutter .is-error{color:var(--pk-harm);box-shadow:inset 3px 0 0 var(--pk-harm)}
.pdk__gutter .is-warning{color:var(--pk-signal);box-shadow:inset 3px 0 0 var(--pk-signal)}
.pdk__gutter .is-flash{color:var(--pk-ink);background:var(--pk-intel)}
.pdk__code{position:relative;flex:1;min-width:0}
.pdk__hl,.pdk__ta{position:absolute;inset:0;margin:0;padding:10px 12px;font:inherit;line-height:inherit;white-space:pre;overflow:auto;tab-size:2;letter-spacing:0;border:0}
.pdk__hl{pointer-events:none;color:var(--pk-paper);overflow:hidden}
.pdk__ta{background:transparent;color:transparent;caret-color:var(--pk-signal);resize:none;outline:none;-webkit-text-fill-color:transparent}
.pdk__ta::selection{background:rgba(242,163,58,.28)}
.pdk-line{display:inline-block;min-width:100%}
.pdk-line.is-error{background:linear-gradient(90deg,rgba(229,72,77,.14),transparent 70%)}
.pdk-line.is-flash{animation:pdk-flash 1.1s ease-out}
.pk-com{color:#7d786e;font-style:italic}.pk-str{color:#9fc27a}.pk-num{color:#f2c14e}.pk-key{color:var(--pk-signal);font-weight:700}.pk-fn{color:var(--pk-intel)}.pk-op{color:#d98bb0}.pk-glob{color:#8fb8de}.pk-id{color:var(--pk-paper)}
.pdk__diags{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:3px;min-height:22px;font-size:12px}
.pdk__diag{display:flex;gap:8px;align-items:baseline;padding:3px 8px;border-left:3px solid var(--pk-faint);background:rgba(236,230,218,.03);color:var(--pk-dim)}
.pdk__diag.is-error{border-color:var(--pk-harm);color:#f3b3b5}
.pdk__diag.is-warning{border-color:var(--pk-signal);color:#f2cf9a}
.pdk__diag.is-ok{border-color:var(--pk-intel);color:#a9dcd8}
.pdk__diag-at{background:transparent;border:0;padding:0;color:inherit;font-family:var(--pk-mono);font-size:11px;cursor:pointer;opacity:.85;text-decoration:underline dotted}
.pdk__cpu{border:1px solid var(--pk-line);padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.pdk__cpu-top{display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.pdk__cpu-text{font-family:var(--pk-mono);font-size:12px;color:var(--pk-dim)}
.pdk__num{color:var(--pk-paper);font-weight:700}.pdk__num--this{color:var(--pk-cpu)}.pdk__num--over{color:var(--pk-harm)}
.pdk__cpu-bar{position:relative;height:12px;background:rgba(236,230,218,.07);display:flex;overflow:hidden}
.pdk__cpu-seg{height:100%;transition:width 180ms cubic-bezier(.2,.8,.2,1)}
.pdk__cpu-seg--others{background:var(--pk-cpu)}
.pdk__cpu-seg--this{background:repeating-linear-gradient(135deg,var(--pk-signal) 0 6px,rgba(242,163,58,.55) 6px 12px)}
.pdk__cpu-bar.is-over .pdk__cpu-seg--this{background:repeating-linear-gradient(135deg,var(--pk-harm) 0 6px,rgba(229,72,77,.55) 6px 12px);animation:pdk-blink .7s steps(2) infinite}
.pdk__cpu-bar.is-hot{box-shadow:0 0 0 1px var(--pk-harm),0 0 18px rgba(229,72,77,.45)}
.pdk__cpu-ticks{position:absolute;inset:0;display:grid;grid-template-columns:repeat(10,1fr);pointer-events:none}
.pdk__cpu-ticks i{border-right:1px solid rgba(14,16,18,.7)}
.pdk__cpu-note{font-size:12px;color:var(--pk-dim)}
.pdk__warn{font-family:var(--pk-disp);font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--pk-harm);margin-right:6px}
.pdk__save{font-family:var(--pk-mono);color:var(--pk-intel);font-weight:700}
.pdk__breakdown{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:1px;font-family:var(--pk-mono);font-size:11px}
.pdk__bd{display:grid;grid-template-columns:34px 1fr auto;gap:8px;color:var(--pk-dim)}
.pdk__bd-line{color:var(--pk-faint)}
.pdk__bd-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pdk__bd-cost{color:var(--pk-cpu)}
.pdk__bd.is-conditional .pdk__bd-cost,.pdk__bd.is-event .pdk__bd-cost{color:var(--pk-intel)}
.pdk__live{font-family:var(--pk-mono);font-size:11px;color:var(--pk-intel);min-height:14px}
.pdk__foot{display:flex;justify-content:flex-end;gap:8px;align-items:center}
.pdk__deploy{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 20px;background:var(--pk-signal);border:1px solid var(--pk-signal);color:var(--pk-ink);font-family:var(--pk-disp);font-weight:700;font-size:16px;letter-spacing:.1em;text-transform:uppercase;cursor:pointer;clip-path:polygon(0 0,calc(100% - 10px) 0,100% 10px,100% 100%,0 100%)}
.pdk__deploy .pdk__kbd{border-color:rgba(14,16,18,.45)}
.pdk__deploy:hover:not(:disabled){background:#ffb54f}
.pdk__deploy:disabled{opacity:.4;cursor:not-allowed}
.pdk__deploy.is-ok{animation:pdk-ok .9s ease-out}
.pdk__deploy.is-err{animation:pdk-shake .4s ease-out}
.pdk__deploy.is-overheat{animation:pdk-shake .4s ease-out;background:var(--pk-harm);border-color:var(--pk-harm)}
.pdk__console{font-family:var(--pk-mono);font-size:11px;color:var(--pk-faint);min-height:16px;max-height:72px;overflow:auto}
.pdk__console .is-err{color:#f3b3b5}
@keyframes pdk-flash{0%{background:rgba(79,183,176,.35)}100%{background:transparent}}
@keyframes pdk-blink{50%{opacity:.45}}
@keyframes pdk-ok{0%{box-shadow:0 0 0 0 rgba(79,183,176,.8);background:var(--pk-intel);border-color:var(--pk-intel)}100%{box-shadow:0 0 0 18px rgba(79,183,176,0)}}
@keyframes pdk-shake{20%{transform:translateX(-5px)}40%{transform:translateX(5px)}60%{transform:translateX(-3px)}80%{transform:translateX(2px)}}
@media (max-width:900px){.pdk__body{grid-template-columns:1fr;overflow:auto}.pdk__left{border-right:0;border-bottom:1px solid var(--pk-line);overflow:visible}.pdk__right{overflow:visible}.pdk__ability-txt span{display:none}.pdk__panel{height:100%}}
@media (prefers-reduced-motion:reduce){.pdk,.pdk__panel,.pdk__cpu-seg{transition:none}.pdk-line.is-flash,.pdk__deploy.is-ok,.pdk__deploy.is-err,.pdk__mode.is-hot,.pdk__cpu-bar.is-over .pdk__cpu-seg--this{animation:none}}
`;
  document.head.appendChild(s);
}
