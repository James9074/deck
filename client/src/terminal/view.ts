// The xterm side of a terminal: look, keys, copy and paste, links, touch and fitting. Everything printed in it is hostile input.

import { FitAddon } from '@xterm/addon-fit';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Terminal, type IBufferLine, type ILink, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { sanitizePaste } from '@shared/composer.ts';
import { PREFS, onSizes, reducedMotion, termSize } from '../lib/prefs.ts';
import { clampSize, type TermSize } from './link.ts';
import { clipboardKey, editsLine, findUrls, fontFor, keySequence, lineKey, pace, pastedFiles, reservedKey, safeUrl, type SpecialKey } from './text.ts';

const IS_MAC = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
// A prompt full of symbols (powerlevel10k and the like) needs a patched font: one that is installed, else the deck's own icons.
const FAMILY = '"JetBrains Mono", "Symbols Nerd Font Mono", "MesloLGS NF", "JetBrainsMono Nerd Font Mono", "JetBrainsMono NFM", "Hack Nerd Font Mono", "Deck Icons", ui-monospace, Menlo, "Deck Symbols", monospace';
const SYMBOLS = (): Promise<unknown> => Promise.all([document.fonts.load('13px "Deck Symbols"', '⏵⎿↻'), document.fonts.load('13px "Deck Icons"', '\ue0b0')]); // one of each file; the other icons come when they are used
const SMALLEST = 8, PHONE = 12;
/** The size asked for in Settings. Left alone, a phone's is a little smaller, so that more of a line fits. */
const baseSize = (phone: boolean): number => (phone && termSize() === PREFS.term ? PHONE : termSize());
const FIT_MS = 80;
const SCROLLBAR = 15; // what the fit addon sets aside for it

let fonts: Promise<unknown> | undefined;
/** The type must be there before xterm measures a cell. A slow or missing font costs a second and a half at most. */
export function fontsReady(): Promise<unknown> {
  return (fonts ??= Promise.race([
    Promise.all([...['400', '700'].map(w => document.fonts.load(`${w} 13px "JetBrains Mono"`, 'Mg─│')), SYMBOLS()]).catch(() => undefined),
    new Promise(r => setTimeout(r, 1500)),
  ]));
}

/** On screen with a usable size. A pane behind the phone's session list has its size but is not visible. */
export const isShowing = (el: HTMLElement): boolean => el.clientWidth > 60 && el.clientHeight > 30 && document.visibilityState !== 'hidden' && getComputedStyle(el).visibility !== 'hidden';

export interface ViewOptions {
  pan: HTMLElement; // pans sideways when the terminal is wider than its box
  host: HTMLElement; // holds xterm
  label: string;
  onInput(data: string | Uint8Array): void;
  onFit(size: TermSize): void;
  onFiles(files: File[]): void;
  onLink(url: string | null): void; // the address under the pointer
  /** A key this terminal wants as something else. Undefined leaves it alone. */
  remap?(e: KeyboardEvent): string | undefined;
  /** A shell: keys that move in a line do so where a line is edited, not in a program that has the whole screen. */
  lineKeys?: boolean;
}

export interface FitRules { minCols: number; phone: boolean }

export interface View {
  readonly term: Terminal;
  write(data: Uint8Array | string, first: boolean, done?: () => void): void;
  serverSize(cols: number, rows: number): void;
  setRules(r: FitRules): void;
  setLabel(label: string): void;
  fit(): void;
  /** The same, soon: what decides the size may have changed. */
  poke(): void;
  /** Ask for this view's own size again: another viewer may have changed it. */
  claim(): void;
  focus(): void;
  paste(text: string): void;
  key(k: SpecialKey, ctrl: boolean): void;
  screen(): { data: string; cols: number; rows: number } | null;
  dispose(): void;
}

export function createView(o: ViewOptions): View {
  let rules: FitRules = { minCols: 0, phone: false };
  let disposed = false;
  const offs: (() => void)[] = [];
  const on = <K extends keyof HTMLElementEventMap>(el: HTMLElement | Document, type: K | string, fn: (e: never) => void, opts?: AddEventListenerOptions | boolean): void => {
    el.addEventListener(type, fn as EventListener, opts);
    offs.push(() => el.removeEventListener(type, fn as EventListener, opts));
  };

  const term = new Terminal({
    fontFamily: FAMILY, fontSize: termSize(), lineHeight: 1, fontWeight: 400, fontWeightBold: 700,
    scrollback: 5000, cursorBlink: false, cursorStyle: 'block', cursorInactiveStyle: 'outline',
    macOptionClickForcesSelection: true, rightClickSelectsWord: false, minimumContrastRatio: 4.5, theme: readTheme(o.pan),
    // Links a program declares itself. The address shown on hover is the real one, whatever the text says.
    linkHandler: { activate: (_e, url) => openLink(url), hover: (_e, url) => o.onLink(safeUrl(url)), leave: () => o.onLink(null) },
  });
  const fitter = new FitAddon(), saver = new SerializeAddon();
  term.loadAddon(fitter);
  term.loadAddon(saver);

  // A program must not reach the clipboard, and it cannot name or move our window. xterm refuses the rest by default.
  term.parser.registerOscHandler(52, () => true);

  const openLink = (raw: string): void => {
    const url = safeUrl(raw);
    if (url && !term.hasSelection()) window.open(url, '_blank', 'noopener,noreferrer');
  };
  const links = term.registerLinkProvider({ provideLinks: (y, cb) => cb(linksAt(term, y, openLink, o.onLink)) });
  offs.push(() => links.dispose());

  /* ---- input */

  term.onData(d => { o.onInput(d); follow(); });
  term.onBinary(d => o.onInput(Uint8Array.from(d, c => c.charCodeAt(0) & 0xff)));

  term.attachCustomKeyEventHandler(e => {
    if (reservedKey(e)) return false;
    if (e.type !== 'keydown') return true;
    const mapped = o.remap?.(e) ?? (o.lineKeys && editsLine({ alternate: term.buffer.active.type !== 'normal', app: term.modes.applicationCursorKeysMode, bracketed: term.modes.bracketedPasteMode }) ? lineKey(e, IS_MAC) : undefined);
    if (mapped !== undefined) { e.preventDefault(); o.onInput(mapped); term.scrollToBottom(); return false; }
    if (IS_MAC) return !e.metaKey || e.key.toLowerCase() === 'a'; // Cmd+C copies, Cmd+V pastes, Cmd+K finds
    const clip = clipboardKey(e, false, term.hasSelection());
    if (clip === 'paste') return false; // the browser pastes, and the program does not get a Ctrl+V as well
    if (clip === 'copy') { e.preventDefault(); copySelection(); if (!e.shiftKey) term.clearSelection(); return false; } // the next Ctrl+C is the program's again
    if (e.key === 'Insert' && e.ctrlKey && !e.shiftKey) { e.preventDefault(); copySelection(); return false; }
    if (e.key === 'Insert' && e.shiftKey && !e.ctrlKey) return false;
    return true;
  });

  // Every other key is the program's alone: not the deck's shortcuts, not the browser Back of an open panel.
  on(o.pan, 'keydown', (e: KeyboardEvent) => { if (!reservedKey(e) && !e.metaKey) e.stopPropagation(); });

  /* ---- copy and paste */

  const copySelection = (): void => { const s = term.getSelection(); if (s) void navigator.clipboard?.writeText(s).catch(() => { /* not allowed: Cmd+C still works */ }); };
  let dragged = false, mouse = false;
  const sel = term.onSelectionChange(() => { dragged = true; });
  offs.push(() => sel.dispose());
  on(o.pan, 'pointerdown', (e: PointerEvent) => { mouse = e.pointerType === 'mouse'; dragged = false; }, true);
  on(document, 'mouseup', () => { if (!mouse) return; setTimeout(() => { if (!disposed && dragged && term.hasSelection()) copySelection(); dragged = false; }, 0); });

  const paste = (text: string): void => {
    const clean = sanitizePaste(text); // no escape can end the paste early, whatever was on the clipboard
    if (clean) term.paste(clean);
  };
  on(o.pan, 'paste', (e: ClipboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const text = e.clipboardData?.getData('text/plain') ?? '', files = pastedFiles([...(e.clipboardData?.files ?? [])], text);
    if (files.length) o.onFiles(files); else paste(text);
  }, true);
  on(o.pan, 'contextmenu', (e: MouseEvent) => {
    if (IS_MAC || !mouse || !navigator.clipboard?.readText) return; // there the browser's own menu has Paste
    e.preventDefault();
    e.stopPropagation();
    void navigator.clipboard.readText().then(t => { if (!disposed) { paste(t); term.focus(); } }, () => { /* refused */ });
  }, true);

  /* ---- touch: one finger pans sideways, or turns the wheel with a little momentum */

  let touch: { x: number; y: number; px: number; py: number; axis: '' | 'x' | 'y'; t: number; v: number } | null = null, spin = 0;
  const wheel = (dy: number, x: number, y: number) => term.element?.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, deltaMode: 0, clientX: x, clientY: y, bubbles: false, cancelable: true }));
  on(o.pan, 'touchstart', (e: TouchEvent) => {
    cancelAnimationFrame(spin);
    const p = e.touches[0]!;
    touch = e.touches.length === 1 ? { x: p.clientX, y: p.clientY, px: p.clientX, py: p.clientY, axis: '', t: e.timeStamp, v: 0 } : null;
  }, { capture: true, passive: true });
  on(o.pan, 'touchmove', (e: TouchEvent) => {
    e.stopPropagation(); // xterm would cancel the sideways pan
    const p = e.touches[0];
    if (!touch || !p || e.touches.length > 1) return;
    const dx = p.clientX - touch.x, dy = p.clientY - touch.y;
    if (!touch.axis) { if (Math.hypot(dx, dy) < 6) return; touch.axis = Math.abs(dx) > Math.abs(dy) && o.pan.scrollWidth > o.pan.clientWidth + 1 ? 'x' : 'y'; }
    if (touch.axis === 'x') return;
    if (e.cancelable) e.preventDefault();
    const step = touch.py - p.clientY, dt = Math.max(1, e.timeStamp - touch.t);
    touch.v = 0.7 * (step / dt) + 0.3 * touch.v;
    touch.py = p.clientY;
    touch.t = e.timeStamp;
    wheel(step, p.clientX, p.clientY);
  }, { capture: true, passive: false });
  on(o.pan, 'touchend', (e: TouchEvent) => {
    const t = touch;
    touch = null;
    if (!t || t.axis !== 'y' || e.timeStamp - t.t > 60 || Math.abs(t.v) < 0.3 || reducedMotion()) return;
    let v = Math.max(-3, Math.min(3, t.v)), last = performance.now();
    const roll = (now: number) => {
      const dt = Math.min(40, now - last);
      last = now;
      v *= 0.995 ** dt;
      if (disposed || Math.abs(v) < 0.05) return;
      wheel(v * dt, t.px, t.py);
      spin = requestAnimationFrame(roll);
    };
    spin = requestAnimationFrame(roll);
  }, { capture: true, passive: true });

  /* ---- open and look */

  const ready = document.fonts.check('13px "JetBrains Mono"');
  term.open(o.host);
  // Slow fonts: measure the cells again when they arrive. Only a change of the option makes xterm do that.
  let other = false;
  const remeasure = (): void => { if (disposed) return; other = !other; term.options.fontFamily = other ? `${FAMILY}, serif` : FAMILY; paced.poke(); };
  if (!ready) void Promise.all([document.fonts.load('13px "JetBrains Mono"'), SYMBOLS()]).then(remeasure, () => undefined);
  // An icon that is used for the first time was measured as whatever stood in for it.
  on(document.fonts as unknown as Document, 'loadingdone', (e: FontFaceSetLoadEvent) => { if (e.fontfaces.some(f => f.family.includes('Deck Icons'))) remeasure(); });
  const setLabel = (label: string): void => { term.textarea?.setAttribute('aria-label', label); };
  setLabel(o.label);
  term.textarea?.setAttribute('data-focus-target', '');
  const repaint = (): void => { term.options.theme = readTheme(o.pan); };
  const seen = new MutationObserver(repaint);
  seen.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-tone'] });
  offs.push(() => seen.disconnect());

  /* ---- size */

  const inner = (): { w: number; h: number } => {
    const s = getComputedStyle(o.pan);
    return { w: o.pan.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight), h: o.pan.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom) };
  };
  const screen = (): DOMRect | undefined => o.host.querySelector<HTMLElement>('.xterm-screen')?.getBoundingClientRect();
  const cellWidth = (): number => (screen()?.width ?? 0) / Math.max(1, term.cols);

  let own: TermSize | null = null; // the size this view would pick
  const fit = (): void => {
    if (disposed || !isShowing(o.pan)) return; // hidden: keep the size it has
    o.host.style.height = o.pan.style.overflowY = '';
    const { w } = inner();
    const base = baseSize(rules.phone), perPx = cellWidth() / (term.options.fontSize ?? base);
    const size = fontFor(w - SCROLLBAR, { minCols: rules.minCols, perPx, base, floor: rules.phone ? base : Math.max(SMALLEST, base * 0.8) }); // a fifth smaller at most to fit 80 columns, then it pans
    if (size !== term.options.fontSize) term.options.fontSize = size;
    const need = rules.minCols ? Math.ceil(rules.minCols * cellWidth() + SCROLLBAR) : 0;
    o.host.style.width = need > w ? `${need}px` : '';
    const d = fitter.proposeDimensions();
    if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return;
    own = clampSize(Math.max(rules.minCols, d.cols), d.rows);
    if (own.cols !== term.cols || own.rows !== term.rows) term.resize(own.cols, own.rows);
    o.onFit(own);
  };
  const paced = pace(() => fit(), FIT_MS);
  offs.push(() => paced.cancel());
  offs.push(onSizes(() => paced.poke())); // the type's size, or the room around it
  const ro = new ResizeObserver(() => paced.poke());
  ro.observe(o.pan, { box: 'border-box' }); // not its inside: a scrollbar that comes with another viewer's size must not start a tug of war
  offs.push(() => ro.disconnect());
  on(document, 'visibilitychange', () => { if (document.visibilityState === 'visible') paced.poke(); });

  /** While typing in a terminal wider than its box, keep the cursor in sight. */
  const follow = (): void => {
    if (o.pan.scrollWidth <= o.pan.clientWidth + 1) return;
    const x = term.buffer.active.cursorX * cellWidth(), w = o.pan.clientWidth;
    if (x < o.pan.scrollLeft + 16 || x > o.pan.scrollLeft + w - 48) o.pan.scrollLeft = Math.max(0, x - w * 0.6);
  };

  const claim = (): void => {
    if (own && (own.cols !== term.cols || own.rows !== term.rows)) fit();
  };
  // Whoever uses it decides. Not on its output: a program's questions are answered from here too, and that is nobody's hand.
  if (term.textarea) on(term.textarea, 'focus', claim);
  on(o.pan, 'pointerdown', claim, true);
  const typing = term.onKey(claim);
  offs.push(() => typing.dispose());

  return {
    term,
    write(data, first, done) {
      if (disposed) return;
      const b = term.buffer.active, up = first ? b.baseY - b.viewportY : 0; // a new connection must not throw the reader back to the end
      term.write(data, () => { if (up > 0 && !disposed) term.scrollToLine(Math.max(0, term.buffer.active.baseY - up)); done?.(); });
    },
    serverSize(cols, rows) {
      term.write('', () => {
        if (disposed || (cols === term.cols && rows === term.rows)) return;
        term.resize(cols, rows);
        // Someone else's size. What does not fit can be panned to, and the end, where the cursor is, shows first.
        const box = inner(), s = screen(), w = Math.ceil((s?.width ?? 0) + SCROLLBAR), h = Math.ceil(s?.height ?? 0);
        o.host.style.width = w > box.w ? `${w}px` : '';
        o.host.style.height = h > box.h + 1 ? `${h}px` : '';
        o.pan.style.overflowY = h > box.h + 1 ? 'auto' : '';
        if (h > box.h + 1) o.pan.scrollTop = o.pan.scrollHeight;
      });
    },
    setRules(r) { if (r.minCols === rules.minCols && r.phone === rules.phone) return; rules = r; paced.poke(); },
    setLabel,
    fit: () => fit(),
    poke: () => paced.poke(),
    claim,
    focus: () => term.focus(),
    paste,
    key(k, ctrl) { o.onInput(keySequence(k, { app: term.modes.applicationCursorKeysMode, ctrl })); term.scrollToBottom(); follow(); },
    screen() {
      try { return { data: saver.serialize({ scrollback: 200, excludeModes: true }), cols: term.cols, rows: term.rows }; } catch { return null; }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(spin);
      for (const f of offs.splice(0)) f();
      // xterm has timers and frames of its own in flight that read what dispose takes away. Ours come after them.
      requestAnimationFrame(() => setTimeout(() => term.dispose(), 0));
    },
  };
}

/* -------------------------------------------------------------------- theme */

const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;

/** Colors come from the tokens, so light and dark and any later change of palette reach the terminal too. */
function readTheme(el: HTMLElement): ITheme {
  const s = getComputedStyle(el), v = (n: string): string | undefined => s.getPropertyValue(n).trim() || undefined;
  const t: Record<string, string | undefined> = {
    background: v('--term-bg'), foreground: v('--term-ink'), cursor: v('--tm-cursor') ?? v('--term-ink'), cursorAccent: v('--term-bg'),
    selectionBackground: v('--tm-select'), selectionInactiveBackground: v('--tm-select-off'),
  };
  for (const n of ANSI) { t[n] = v(`--tm-${n}`); t[`bright${n[0]!.toUpperCase()}${n.slice(1)}`] = v(`--tm-bright-${n}`); }
  return t as ITheme;
}

/* -------------------------------------------------------------------- links */

/** http and https addresses on a line, including ones wrapped over several rows. */
function linksAt(term: Terminal, y: number, open: (url: string) => void, hover: (url: string | null) => void): ILink[] | undefined {
  const buf = term.buffer.active;
  let top = y - 1, end = y - 1;
  while (top > 0 && buf.getLine(top)?.isWrapped && y - top < 24) top--;
  while (buf.getLine(end + 1)?.isWrapped && end - y < 24) end++;
  let text = '';
  const at: { x: number; y: number; w: number }[] = []; // where each code unit sits
  for (let row = top; row <= end; row++) {
    const line: IBufferLine | undefined = buf.getLine(row);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      const c = line.getCell(x);
      if (!c) break;
      const w = c.getWidth();
      if (!w) continue; // right half of a wide character
      const chars = c.getChars() || ' ';
      for (let i = 0; i < chars.length; i++) at.push({ x, y: row, w });
      text += chars;
    }
  }
  const found = findUrls(text);
  if (!found.length) return undefined;
  return found.map(f => {
    const a = at[f.start]!, b = at[f.end - 1]!;
    return {
      text: f.url,
      range: { start: { x: a.x + 1, y: a.y + 1 }, end: { x: b.x + b.w, y: b.y + 1 } },
      activate: () => open(f.url),
      hover: () => hover(f.url),
      leave: () => hover(null),
    };
  });
}
