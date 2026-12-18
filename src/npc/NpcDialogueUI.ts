/**
 * NpcDialogueUI — the right-side drawer for campus NPC conversations.
 *
 *   const talk = new NpcDialogueUI({ bridge: npcs });
 *   // on [E]:   if (!talk.isOpen()) talk.tryOpenNearby(playerPos);
 *   // per frame: talk.update(dt);
 *
 * Closes on Esc, when the player walks away (the bridge reports it), or on death.
 * Keys while open and not typing: 1–4 quick asks, Enter focuses the text box, T toggles live voice.
 */

import type { NpcId } from '../../packages/npc-kit/src/index';
import type { PatchTip } from '../scripting/PatchEngine';
import type { Vec3 } from '../shared/types';
import {
  NPC_QUICK_ASKS,
  type NpcBridge,
  type NpcConnectionBadge,
  type NpcInfo,
  type QuickAsk,
} from './NpcBridge';

export interface NpcDialogueAudio {
  playUiClick?(): void;
  playUiOpen?(): void;
  playUiClose?(): void;
}

export interface NpcDialogueOptions {
  bridge: NpcBridge;
  parent?: HTMLElement;
  /** Release pointer lock on open so the mouse can click buttons. Default false (keys work). */
  releasePointerLock?: boolean;
  /** Hold-to-talk key. Default 'KeyT'. */
  pushToTalkKey?: string;
  audio?: NpcDialogueAudio;
  onOpenChange?(open: boolean, npcId: NpcId | null): void;
  /** "Open in Patch Deck" on a tip card. */
  onOpenPatchDeck?(tip: PatchTip): void;
}

const STYLE_ID = 'lr-npcdrawer-styles';
const ASK_ORDER: QuickAsk[] = ['tip', 'weather', 'action', 'supplies'];
const ASK_LABEL: Record<QuickAsk, string> = {
  tip: 'Ask for Coding Tip',
  weather: 'In-game Weather?',
  action: "Where's the action?",
  supplies: 'Need supplies',
};

const CSS = `
.npd{--npd-accent:var(--intel,#4FB7B0);position:fixed;top:72px;right:16px;bottom:96px;width:384px;max-width:calc(100vw - 32px);
  display:flex;flex-direction:column;z-index:60;color:var(--paper,#ECE6DA);font-family:var(--f-body,'Barlow',sans-serif);
  background:var(--panel-strong,rgba(14,16,18,.86));border:1px solid var(--line-strong,rgba(236,230,218,.28));
  clip-path:polygon(var(--cut,12px) 0,100% 0,100% calc(100% - var(--cut,12px)),calc(100% - var(--cut,12px)) 100%,0 100%,0 var(--cut,12px));
  backdrop-filter:blur(10px) saturate(1.1);-webkit-backdrop-filter:blur(10px) saturate(1.1);
  transform:translateX(calc(100% + 24px));opacity:0;transition:transform .22s cubic-bezier(.2,.8,.2,1),opacity .18s;pointer-events:none}
.npd.is-open{transform:none;opacity:1;pointer-events:auto}
.npd::before{content:'';position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--npd-accent)}
.npd *{box-sizing:border-box}
.npd-head{display:grid;grid-template-columns:auto 1fr auto;gap:12px;align-items:center;padding:14px 14px 10px 16px;border-bottom:1px solid var(--line,rgba(236,230,218,.16))}
.npd-mono{width:46px;height:46px;display:grid;place-items:center;font-family:var(--f-display,'Barlow Condensed',sans-serif);font-weight:700;font-size:22px;letter-spacing:.02em;
  color:var(--ink,#0E1012);background:var(--npd-accent);clip-path:polygon(8px 0,100% 0,100% calc(100% - 8px),calc(100% - 8px) 100%,0 100%,0 8px);position:relative}
.npd-mono.is-talking{animation:npd-talk .5s ease-in-out infinite alternate}
@keyframes npd-talk{from{filter:brightness(1)}to{filter:brightness(1.35)}}
.npd-name{font-family:var(--f-display,'Barlow Condensed',sans-serif);font-weight:700;font-size:22px;line-height:1;text-transform:uppercase;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.npd-role{font-family:var(--f-mono,'JetBrains Mono',monospace);font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--npd-accent);margin-top:4px}
.npd-close{all:unset;cursor:pointer;font-family:var(--f-mono,monospace);font-size:11px;color:var(--paper-dim,rgba(236,230,218,.7));padding:4px 6px;border:1px solid var(--line,rgba(236,230,218,.16))}
.npd-close:hover{color:var(--paper,#ECE6DA);border-color:var(--line-strong,rgba(236,230,218,.28))}
.npd-meta{display:flex;flex-wrap:wrap;gap:6px;padding:8px 14px 0 16px}
.npd-chip{font-family:var(--f-mono,monospace);font-size:10px;letter-spacing:.06em;text-transform:uppercase;padding:3px 7px;border:1px solid currentColor;line-height:1.3;display:inline-flex;gap:6px;align-items:center}
.npd-chip .dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.npd-chip.live{color:var(--intel,#4FB7B0)}.npd-chip.live .dot{animation:npd-pulse 1.2s infinite}
.npd-chip.local{color:var(--signal,#F2A33A)}
.npd-chip.pending{color:var(--paper-dim,rgba(236,230,218,.7))}
.npd-chip.cool{color:var(--cpu,#C8B560)}
.npd-chip.ready{color:var(--intel,#4FB7B0);background:rgba(79,183,176,.12)}
@keyframes npd-pulse{50%{opacity:.25}}
.npd-weather{margin:8px 14px 0 16px;padding:8px 10px;border:1px solid var(--line,rgba(236,230,218,.16));background:rgba(236,230,218,.03);display:grid;grid-template-columns:1fr auto;gap:2px 10px}
.npd-weather .w-cond{font-family:var(--f-display,'Barlow Condensed',sans-serif);font-weight:600;font-size:16px;text-transform:uppercase;letter-spacing:.03em}
.npd-weather .w-nums{font-family:var(--f-mono,monospace);font-size:11px;color:var(--paper-dim,rgba(236,230,218,.7));text-align:right;align-self:center}
.npd-weather .w-flavor{grid-column:1/-1;font-size:12.5px;color:var(--paper-dim,rgba(236,230,218,.7))}
.npd-weather .w-tag{grid-column:1/-1;font-family:var(--f-mono,monospace);font-size:9.5px;letter-spacing:.08em;color:var(--paper-faint,rgba(236,230,218,.45));text-transform:uppercase}
.npd-weather.storm{border-color:var(--signal,#F2A33A)}
.npd-log{flex:1;min-height:80px;overflow-y:auto;padding:12px 14px 8px 16px;display:flex;flex-direction:column;gap:8px;scrollbar-width:thin}
.npd-msg{max-width:92%;font-size:14.5px;line-height:1.38;padding:7px 10px;animation:npd-in .18s ease-out}
@keyframes npd-in{from{opacity:0;transform:translateY(4px)}}
.npd-msg.npc{align-self:flex-start;background:rgba(236,230,218,.07);border-left:2px solid var(--npd-accent)}
.npd-msg.me{align-self:flex-end;background:rgba(79,183,176,.14);color:var(--paper,#ECE6DA)}
.npd-msg.sys{align-self:center;font-family:var(--f-mono,monospace);font-size:11px;color:var(--paper-faint,rgba(236,230,218,.45));padding:2px 0;text-align:center}
.npd-msg.refuse{border-left-color:var(--cpu,#C8B560)}
.npd-msg .who{display:block;font-family:var(--f-mono,monospace);font-size:9.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--paper-faint,rgba(236,230,218,.45));margin-bottom:2px}
.npd-typing{align-self:flex-start;display:flex;gap:4px;padding:8px 10px;background:rgba(236,230,218,.05)}
.npd-typing i{width:5px;height:5px;border-radius:50%;background:var(--npd-accent);animation:npd-dot 1s infinite}
.npd-typing i:nth-child(2){animation-delay:.15s}.npd-typing i:nth-child(3){animation-delay:.3s}
@keyframes npd-dot{50%{opacity:.2;transform:translateY(-2px)}}
.npd-tip{align-self:stretch;border:1px solid var(--intel,#4FB7B0);background:rgba(79,183,176,.07);padding:8px 10px;animation:npd-in .2s ease-out}
.npd-tip .t-head{display:flex;justify-content:space-between;gap:8px;font-family:var(--f-mono,monospace);font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--intel,#4FB7B0)}
.npd-tip .t-title{font-family:var(--f-display,'Barlow Condensed',sans-serif);font-weight:700;font-size:17px;text-transform:uppercase;margin:3px 0 6px}
.npd-tip pre{margin:0;padding:7px 8px;background:rgba(0,0,0,.35);font-family:var(--f-mono,monospace);font-size:11.5px;line-height:1.45;white-space:pre-wrap;color:var(--paper,#ECE6DA);max-height:132px;overflow:auto}
.npd-tip button{all:unset;cursor:pointer;margin-top:7px;font-family:var(--f-mono,monospace);font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--ink,#0E1012);background:var(--intel,#4FB7B0);padding:4px 8px}
.npd-asks{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:8px 14px 0 16px}
.npd-ask{all:unset;cursor:pointer;display:flex;gap:7px;align-items:center;padding:7px 8px;font-size:13px;font-weight:600;border:1px solid var(--line,rgba(236,230,218,.16));background:rgba(236,230,218,.03);transition:border-color .12s,background .12s,transform .08s}
.npd-ask:hover,.npd-ask:focus-visible{border-color:var(--npd-accent);background:rgba(236,230,218,.07)}
.npd-ask:active,.npd-ask.flash{transform:translateY(1px);background:rgba(236,230,218,.12)}
.npd-ask kbd{font-family:var(--f-mono,monospace);font-size:10px;color:var(--npd-accent);border:1px solid currentColor;padding:0 4px;line-height:1.5}
.npd-ask[aria-disabled=true]{opacity:.55}
.npd-ask .sub{margin-left:auto;font-family:var(--f-mono,monospace);font-size:10px;color:var(--cpu,#C8B560);font-weight:400}
.npd-input{display:grid;grid-template-columns:1fr auto auto;gap:6px;padding:8px 14px 0 16px}
.npd-input input{all:unset;min-width:0;padding:8px 10px;font-size:14px;border:1px solid var(--line,rgba(236,230,218,.16));background:rgba(0,0,0,.25);color:var(--paper,#ECE6DA)}
.npd-input input:focus{border-color:var(--npd-accent)}
.npd-input input::placeholder{color:var(--paper-faint,rgba(236,230,218,.45))}
.npd-btn{all:unset;cursor:pointer;padding:0 11px;display:grid;place-items:center;font-family:var(--f-mono,monospace);font-size:11px;letter-spacing:.06em;text-transform:uppercase;border:1px solid var(--line-strong,rgba(236,230,218,.28))}
.npd-btn.send{background:var(--npd-accent);color:var(--ink,#0E1012);border-color:transparent;font-weight:700}
.npd-btn.mic{min-width:44px}
.npd-btn.mic.is-live{border-color:var(--harm,#E5484D);color:var(--harm,#E5484D);animation:npd-pulse 1s infinite}
.npd-btn.mic.is-off{opacity:.6}
.npd-foot{display:flex;justify-content:space-between;gap:8px;padding:8px 14px 10px 16px;font-family:var(--f-mono,monospace);font-size:10px;letter-spacing:.05em;color:var(--paper-faint,rgba(236,230,218,.45));text-transform:uppercase}
@media (max-width:560px){.npd{top:auto;bottom:12px;right:12px;left:12px;width:auto;max-width:none;height:min(72vh,560px)}}
@media (prefers-reduced-motion:reduce){.npd,.npd-msg,.npd-tip{transition:none;animation:none}}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Microphone → 24 kHz mono PCM16 base64 chunks (~100 ms each). */
class PushToTalkCapture {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: ScriptProcessorNode | null = null;
  private src: MediaStreamAudioSourceNode | null = null;
  private pending: number[] = [];
  active = false;

  constructor(private readonly onChunk: (b64: string) => void) {}

  async start(): Promise<boolean> {
    if (this.active) return true;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return false;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch {
      return false;
    }
    this.ctx = new AudioContext();
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    const ratio = this.ctx.sampleRate / 24000;
    this.node.onaudioprocess = (ev) => {
      if (!this.active) return;
      const input = ev.inputBuffer.getChannelData(0);
      // Box-filter downsample to 24 kHz.
      for (let pos = 0; pos + ratio <= input.length; pos += ratio) {
        const a = Math.floor(pos);
        const b = Math.min(input.length, Math.floor(pos + ratio));
        let sum = 0;
        for (let i = a; i < b; i++) sum += input[i]!;
        this.pending.push(sum / Math.max(1, b - a));
      }
      if (this.pending.length >= 2400) this.flush();
    };
    this.src.connect(this.node);
    this.node.connect(this.ctx.destination);
    this.active = true;
    return true;
  }

  private flush(): void {
    if (this.pending.length === 0) return;
    const n = this.pending.length;
    const bytes = new Uint8Array(n * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, this.pending[i]!));
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    this.pending = [];
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    this.onChunk(btoa(bin));
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.flush();
    this.node?.disconnect();
    this.src?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close();
    this.node = null;
    this.src = null;
    this.stream = null;
    this.ctx = null;
  }
}

export class NpcDialogueUI {
  private readonly bridge: NpcBridge;
  private readonly opts: NpcDialogueOptions;
  private readonly root: HTMLElement;
  private readonly mono: HTMLElement;
  private readonly nameEl: HTMLElement;
  private readonly roleEl: HTMLElement;
  private readonly connChip: HTMLElement;
  private readonly cdChip: HTMLElement;
  private readonly weatherEl: HTMLElement;
  private readonly log: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly micBtn: HTMLButtonElement;
  private readonly askBtns = new Map<QuickAsk, HTMLButtonElement>();
  private readonly tipSub: HTMLElement;
  private readonly unsubs: Array<() => void> = [];
  private readonly ptt: PushToTalkCapture;
  private typingEl: HTMLElement | null = null;
  private npc: NpcInfo | null = null;
  private open_ = false;
  private refreshTimer = 0;
  private pttHeld = false;
  private liveTranscript: HTMLElement | null = null;

  constructor(opts: NpcDialogueOptions) {
    this.opts = opts;
    this.bridge = opts.bridge;
    injectStyles();

    this.root = el('aside', 'npd');
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-label', 'NPC conversation');
    this.root.setAttribute('aria-hidden', 'true');

    const head = el('div', 'npd-head');
    this.mono = el('div', 'npd-mono', '?');
    const titles = el('div');
    this.nameEl = el('div', 'npd-name', '');
    this.roleEl = el('div', 'npd-role', '');
    titles.append(this.nameEl, this.roleEl);
    const close = el('button', 'npd-close', 'ESC ✕') as HTMLButtonElement;
    close.type = 'button';
    close.addEventListener('click', () => this.close());
    head.append(this.mono, titles, close);

    const meta = el('div', 'npd-meta');
    this.connChip = el('span', 'npd-chip local');
    this.cdChip = el('span', 'npd-chip cool');
    meta.append(this.connChip, this.cdChip);

    this.weatherEl = el('div', 'npd-weather');
    this.log = el('div', 'npd-log');
    this.log.setAttribute('aria-live', 'polite');

    const asks = el('div', 'npd-asks');
    ASK_ORDER.forEach((k, i) => {
      const b = el('button', 'npd-ask') as HTMLButtonElement;
      b.type = 'button';
      b.append(el('kbd', undefined, String(i + 1)), el('span', undefined, ASK_LABEL[k]));
      b.addEventListener('click', () => this.quickAsk(k));
      this.askBtns.set(k, b);
      asks.append(b);
    });
    this.tipSub = el('span', 'sub');
    this.askBtns.get('tip')!.append(this.tipSub);

    const row = el('div', 'npd-input');
    this.input = el('input') as HTMLInputElement;
    this.input.type = 'text';
    this.input.maxLength = 300;
    this.input.placeholder = 'Say something… (Enter)';
    this.input.autocomplete = 'off';
    this.input.spellcheck = false;
    const send = el('button', 'npd-btn send', 'Send') as HTMLButtonElement;
    send.type = 'button';
    send.addEventListener('click', () => this.submit());
    this.micBtn = el('button', 'npd-btn mic', '🎙') as HTMLButtonElement;
    this.micBtn.type = 'button';
    this.micBtn.title = 'Hold to talk (T)';
    this.micBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      void this.pttStart();
    });
    row.append(this.input, send, this.micBtn);

    const foot = el('div', 'npd-foot');
    foot.append(el('span', undefined, '1–4 ask · Enter type · hold T talk'), el('span', undefined, 'Esc / walk away to leave'));

    this.root.append(head, meta, this.weatherEl, this.log, asks, row, foot);
    (opts.parent ?? document.body).append(this.root);

    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        this.submit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (this.input.value) this.input.value = '';
        else this.input.blur();
      }
    });
    this.input.addEventListener('keyup', (e) => e.stopPropagation());

    this.ptt = new PushToTalkCapture((b64) => this.bridge.sendAudioChunk(b64));

    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);

    this.unsubs.push(
      this.bridge.on('speak', (e) => {
        if (!this.open_ || e.npcId !== this.npc?.id) return;
        this.hideTyping();
        const msg = this.addMsg('npc', e.text, this.npc.shortName);
        if (e.source === 'game' && e.emotion === 'smug') msg.classList.add('refuse');
        this.pulseMono();
      }),
      this.bridge.on('player_line', (e) => {
        if (this.open_ && e.npcId === this.npc?.id) this.addMsg('me', e.text, 'You');
      }),
      this.bridge.on('thinking', (e) => {
        if (!this.open_ || e.npcId !== this.npc?.id) return;
        if (e.thinking) this.showTyping();
        else this.hideTyping();
      }),
      this.bridge.on('voice_transcript', (e) => {
        if (!this.open_ || e.npcId !== this.npc?.id) return;
        if (e.done) { this.liveTranscript?.remove(); this.liveTranscript = null; this.hideTyping(); this.addMsg('npc', e.text, this.npc.shortName); this.pulseMono(); }
        else {
          this.hideTyping();
          if (!this.liveTranscript) { this.liveTranscript = this.addMsg('npc', '', this.npc.shortName); }
          this.liveTranscript.lastChild?.remove(); this.liveTranscript.append(document.createTextNode(e.text));
          this.log.scrollTop = this.log.scrollHeight;
        }
      }),
      this.bridge.on('tip', (e) => {
        if (this.open_) this.addTipCard(e.tip);
        this.refresh();
      }),
      this.bridge.on('supply', (e) => {
        if (this.open_ && e.granted) this.addMsg('sys', `+ ${e.item.replace(/_/g, ' ')} added`);
      }),
      this.bridge.on('ping', (e) => {
        if (this.open_) this.addMsg('sys', `📍 Map ping: ${e.label}`);
      }),
      this.bridge.on('status', (b) => this.renderConn(b)),
      this.bridge.on('weather', () => this.renderWeather()),
      this.bridge.on('conversation', (e) => {
        if (e.npcId === null && this.open_) this.close(e.reason === 'walked_away' ? 'walked_away' : 'closed', false);
      }),
    );
    this.renderConn(this.bridge.getStatus());
  }

  isOpen(): boolean {
    return this.open_;
  }

  getNpcId(): NpcId | null {
    return this.open_ ? (this.npc?.id ?? null) : null;
  }

  /** Convenience for the [E] handler. Returns true if a conversation opened. */
  tryOpenNearby(playerPos: Vec3 | { x: number; y: number; z: number }): boolean {
    if (this.open_) return false;
    const pos: Vec3 = Array.isArray(playerPos) ? playerPos : [playerPos.x, playerPos.y, playerPos.z];
    const near = this.bridge.findNearbyNpc(pos);
    if (!near) return false;
    this.open(near.npc.id);
    return true;
  }

  open(npcId: NpcId): void {
    const npc = this.bridge.getNpc(npcId);
    if (!npc) return;
    if (this.open_ && this.npc?.id === npcId) return;
    this.npc = npc;
    this.open_ = true;
    this.log.replaceChildren();
    this.typingEl = null;
    this.root.style.setProperty('--npd-accent', npc.accent);
    this.mono.textContent = npc.monogram;
    this.nameEl.textContent = npc.name;
    this.roleEl.textContent = npc.roleLabel;
    this.addMsg('sys', npc.tagline);
    this.root.classList.add('is-open');
    this.root.setAttribute('aria-hidden', 'false');
    this.refresh();
    if (this.opts.releasePointerLock && document.pointerLockElement) document.exitPointerLock();
    this.opts.audio?.playUiOpen?.();
    this.opts.onOpenChange?.(true, npcId);
    void this.bridge.startConversation(npcId);
  }

  close(reason: 'closed' | 'walked_away' = 'closed', notifyBridge = true): void {
    if (!this.open_) return;
    const id = this.npc?.id ?? null;
    this.open_ = false;
    this.bridge.stopLiveVoice();
    this.pttStop();
    this.input.blur();
    this.input.value = '';
    this.root.classList.remove('is-open');
    this.root.setAttribute('aria-hidden', 'true');
    this.opts.audio?.playUiClose?.();
    if (notifyBridge && this.bridge.activeNpcId) void this.bridge.endConversation(reason);
    this.opts.onOpenChange?.(false, id);
  }

  /** Per frame: keeps the cooldown and weather readouts live. */
  update(dt: number): void {
    if (!this.open_) return;
    this.refreshTimer -= dt;
    if (this.refreshTimer <= 0) {
      this.refreshTimer = 0.25;
      this.refresh();
    }
  }

  destroy(): void {
    this.close('closed');
    this.ptt.stop();
    window.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    this.unsubs.forEach((u) => u());
    this.root.remove();
  }

  // ─────────────────────────────────────────── input

  private isTyping(): boolean {
    return document.activeElement === this.input;
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!this.open_ || this.isTyping()) return;
    const t = e.target as HTMLElement | null;
    if (t && t !== document.body && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.code === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    const digit = /^(Digit|Numpad)([1-4])$/.exec(e.code);
    if (digit) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) this.quickAsk(ASK_ORDER[Number(digit[2]) - 1]!);
      return;
    }
    if (e.code === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      this.input.focus();
      return;
    }
    if (e.code === (this.opts.pushToTalkKey ?? 'KeyT')) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) void this.pttStart();
    }
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (!this.open_) return;
    if (e.code === (this.opts.pushToTalkKey ?? 'KeyT') && this.pttHeld) {
      e.stopPropagation();
      this.pttStop();
    }
  };

  private quickAsk(kind: QuickAsk): void {
    if (!this.npc) return;
    const b = this.askBtns.get(kind);
    b?.classList.add('flash');
    setTimeout(() => b?.classList.remove('flash'), 140);
    this.opts.audio?.playUiClick?.();
    void this.bridge.sendMessage(NPC_QUICK_ASKS[kind], this.npc.id);
  }

  private submit(): void {
    const text = this.input.value.trim();
    if (!text || !this.npc) return;
    this.input.value = '';
    this.opts.audio?.playUiClick?.();
    void this.bridge.sendMessage(text, this.npc.id);
  }

  private async pttStart(): Promise<void> {
    if (!this.open_ || !this.npc) return;
    if (this.bridge.isVoiceActive()) { this.bridge.stopLiveVoice(); this.micBtn.classList.remove('is-live'); this.micBtn.textContent = '🎙'; return; }
    if (!this.bridge.supportsVoiceInput) {
      this.addMsg('sys', 'Starting live voice…');
    }
    this.pttHeld = true;
    this.micBtn.classList.add('is-live');
    const ok = await this.bridge.startLiveVoice(this.npc.id);
    if (!ok) {
      this.pttHeld = false;
      this.micBtn.classList.remove('is-live');
      this.addMsg('sys', 'Microphone blocked or unavailable. Type instead.');
      return;
    }
    this.micBtn.textContent = '■';
    this.micBtn.title = 'Stop live voice';
  }

  private pttStop(): void {
    this.ptt.stop();
  }

  // ─────────────────────────────────────────── rendering

  private refresh(): void {
    this.renderCooldown();
    this.renderWeather();
  }

  private renderConn(b: NpcConnectionBadge): void {
    this.connChip.className = `npd-chip ${b.live ? 'live' : b.label === 'CONNECTING…' ? 'pending' : b.mode === 'remote-mock' ? 'live' : 'local'}`;
    this.connChip.replaceChildren(el('span', 'dot'), document.createTextNode(b.label));
    this.connChip.title = b.url ? `NPC server: ${b.url} (${b.status})` : 'No ?npcUrl= set: built-in campus NPCs';
    this.micBtn.classList.toggle('is-off', !b.voiceInput);
    this.micBtn.title = this.bridge.isVoiceActive() ? 'Stop live voice' : 'Live Voice (T)';
  }

  private renderCooldown(): void {
    const cd = this.bridge.getTipCooldown();
    const isProf = this.npc?.id === 'prof_compiler';
    if (cd.unlocked >= cd.total) {
      this.cdChip.className = 'npd-chip ready';
      this.cdChip.textContent = `LECTURES ${cd.unlocked}/${cd.total} · COMPLETE`;
    } else if (cd.allowed) {
      this.cdChip.className = 'npd-chip ready';
      this.cdChip.textContent = `LECTURE READY · ${cd.unlocked}/${cd.total}`;
    } else {
      this.cdChip.className = 'npd-chip cool';
      this.cdChip.textContent = `NEXT LECTURE ${cd.label} · ${cd.unlocked}/${cd.total}`;
    }
    this.cdChip.style.display = isProf || !cd.allowed ? '' : 'none';
    const tipBtn = this.askBtns.get('tip')!;
    this.tipSub.textContent = cd.allowed || cd.unlocked >= cd.total ? '' : cd.label;
    tipBtn.setAttribute('aria-disabled', String(isProf && !cd.allowed));
  }

  private lastWeatherKey = '';
  private renderWeather(): void {
    const w = this.bridge.getWeather();
    const key = `${w.condition}|${w.temperatureC}|${w.windKmh}|${w.visibilityM}`;
    if (key === this.lastWeatherKey) return;
    this.lastWeatherKey = key;
    this.weatherEl.classList.toggle('storm', w.condition === 'syntax_storm_amber');
    this.weatherEl.replaceChildren(
      el('div', 'w-cond', this.bridge.getWeatherLabel()),
      el('div', 'w-nums', `${w.temperatureC}°C · ${w.windKmh} km/h · ${w.visibilityM} m`),
      el('div', 'w-flavor', w.flavorText),
      el('div', 'w-tag', 'In-game Linz weather · not a real forecast'),
    );
  }

  private addMsg(kind: 'npc' | 'me' | 'sys', text: string, who?: string): HTMLElement {
    const m = el('div', `npd-msg ${kind}`);
    if (who && kind !== 'sys') m.append(el('span', 'who', who));
    m.append(document.createTextNode(text));
    if (this.typingEl) this.log.insertBefore(m, this.typingEl);
    else this.log.append(m);
    while (this.log.childElementCount > 60) this.log.firstElementChild?.remove();
    this.log.scrollTop = this.log.scrollHeight;
    return m;
  }

  private addTipCard(tip: PatchTip): void {
    const card = el('div', 'npd-tip');
    const head = el('div', 't-head');
    head.append(el('span', undefined, 'Patch tip unlocked'), el('span', undefined, 'added to deck [C]'));
    const pre = el('pre', undefined, tip.codeSnippet);
    card.append(head, el('div', 't-title', tip.title), pre);
    if (this.opts.onOpenPatchDeck) {
      const b = el('button', undefined, 'Open in Patch Deck') as HTMLButtonElement;
      b.type = 'button';
      b.addEventListener('click', () => {
        this.close();
        this.opts.onOpenPatchDeck?.(tip);
      });
      card.append(b);
    }
    this.log.append(card);
    this.log.scrollTop = this.log.scrollHeight;
  }

  private showTyping(): void {
    if (this.typingEl) return;
    this.typingEl = el('div', 'npd-typing');
    this.typingEl.append(el('i'), el('i'), el('i'));
    this.log.append(this.typingEl);
    this.log.scrollTop = this.log.scrollHeight;
    this.mono.classList.add('is-talking');
  }

  private hideTyping(): void {
    this.typingEl?.remove();
    this.typingEl = null;
    this.mono.classList.remove('is-talking');
  }

  private pulseMono(): void {
    this.mono.classList.add('is-talking');
    setTimeout(() => {
      if (!this.typingEl) this.mono.classList.remove('is-talking');
    }, 1400);
  }
}

function injectStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  document.head.append(s);
}
