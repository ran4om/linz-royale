/** Tiny DOM helpers shared by the UI modules. No framework, no virtual DOM. */

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  html?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html !== undefined) node.innerHTML = html;
  return node;
}

export function q<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const found = root.querySelector<T>(selector as never);
  if (!found) throw new Error(`UI: missing ${selector}`);
  return found as T;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Writes textContent only when it changed — keeps per-frame HUD updates cheap. */
const textCache = new WeakMap<Node, string>();
export function setText(node: HTMLElement, value: string | number): void {
  const v = String(value);
  if (textCache.get(node) === v) return;
  textCache.set(node, v);
  node.textContent = v;
}

const styleCache = new WeakMap<HTMLElement, Map<string, string>>();
export function setStyle(node: HTMLElement, prop: string, value: string): void {
  let m = styleCache.get(node);
  if (!m) styleCache.set(node, (m = new Map()));
  if (m.get(prop) === value) return;
  m.set(prop, value);
  node.style.setProperty(prop, value);
}

export function toggle(node: Element, cls: string, on: boolean): void {
  if (node.classList.contains(cls) !== on) node.classList.toggle(cls, on);
}

/** Restart a CSS animation class (hitmarkers, flashes). */
export function replay(node: HTMLElement, cls = 'is-on'): void {
  node.classList.remove(cls);
  void node.offsetWidth;
  node.classList.add(cls);
}

export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function safeStorage(): Storage | null {
  try {
    const s = window.localStorage;
    const k = '__lr_probe';
    s.setItem(k, '1');
    s.removeItem(k);
    return s;
  } catch {
    return null;
  }
}

/** Minimal syntax colouring for patch snippets (display only). Tokenises raw text, escapes per token. */
export function highlightPatch(src: string): string {
  const re = /(\/\/[^\n]*)|('[^'\n]*'|"[^"\n]*"|`[^`]*`)|\b(on|if|else|const|let|return|true|false)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)(?=\()/g;
  let out = '';
  let last = 0;
  for (const m of src.matchAll(re)) {
    const i = m.index ?? 0;
    out += escapeHtml(src.slice(last, i));
    const [tok, com, str, key, num, fn] = m;
    const cls = com ? 'c-com' : str ? 'c-str' : key ? 'c-key' : num ? 'c-num' : fn ? 'c-fn' : '';
    out += cls ? `<span class="${cls}">${escapeHtml(tok)}</span>` : escapeHtml(tok);
    last = i + tok.length;
  }
  return out + escapeHtml(src.slice(last));
}
