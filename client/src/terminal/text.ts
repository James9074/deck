// Pure helpers for what goes into and comes out of a terminal: keys, links, titles, sizes. No DOM.

import { safePath, sanitizePaste, shellQuote } from '@shared/composer.ts';

/* -------------------------------------------------------------------- keys */

interface KeyLike { key: string; code: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }

/** The only keys a terminal gives up: Ctrl+backtick (shell) and Ctrl+Shift+backtick (terminal or chat). */
export function reservedKey(e: KeyLike): 'shell' | 'swap' | null {
  if (!e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.code !== 'Backquote' && e.key !== '`' && e.key !== '~') return null;
  return e.shiftKey ? 'swap' : 'shell';
}

export type SpecialKey = 'esc' | 'tab' | 'enter' | 'up' | 'down' | 'left' | 'right';
const ARROW = { up: 'A', down: 'B', right: 'C', left: 'D' } as const;

/** What a key on the phone's key row sends. Arrows follow the program's cursor key mode, and change shape with Ctrl. */
export function keySequence(k: SpecialKey, o: { app?: boolean; ctrl?: boolean } = {}): string {
  if (k === 'esc') return '\x1b';
  if (k === 'tab') return '\t';
  if (k === 'enter') return '\r';
  const a = ARROW[k];
  return o.ctrl ? `\x1b[1;5${a}` : o.app ? `\x1bO${a}` : `\x1b[${a}`;
}

/**
 * Moving and deleting in a line, as people know it from their own system, in what every shell and readline know without any setup:
 * Home and End, a word with Ctrl or Alt (Option), the line's ends with Cmd. Xterm's own sequences for these are often not bound.
 */
export function lineKey(e: KeyLike, mac: boolean): string | undefined {
  const { ctrlKey: c, altKey: a, metaKey: m } = e;
  if (e.shiftKey) return undefined; // selecting, in programs that do that
  const bare = !c && !a && !m, word = c !== a && !m, cmd = mac && m && !c && !a; // Ctrl+Alt together is AltGr on Windows
  switch (e.key) {
    case 'Home': return bare ? '\x01' : undefined;
    case 'End': return bare ? '\x05' : undefined;
    case 'ArrowLeft': return cmd ? '\x01' : word ? '\x1bb' : undefined;
    case 'ArrowRight': return cmd ? '\x05' : word ? '\x1bf' : undefined;
    case 'Backspace': return cmd ? '\x15' : word ? (c && !mac ? '\x17' : '\x1b\x7f') : undefined;
    case 'Delete': return word ? '\x1bd' : undefined;
    default: return undefined;
  }
}

/** A line is being edited: on the screen's own side, a pager such as less takes application cursor keys, and shells that do so have bracketed paste on while they read one. */
export const editsLine = (t: { alternate: boolean; app: boolean; bracketed: boolean }): boolean => !t.alternate && (!t.app || t.bracketed);

/** What Ctrl and a letter does where the browser runs on Windows or Linux: copy with a selection, paste always, as their terminals do. */
export function clipboardKey(e: KeyLike, mac: boolean, selected: boolean): 'copy' | 'paste' | null {
  if (mac || !e.ctrlKey || e.altKey || e.metaKey) return null;
  const l = e.key.toLowerCase(), k = l.length === 1 && l > '\x7f' ? (e.code === 'KeyC' ? 'c' : e.code === 'KeyV' ? 'v' : l) : l; // where the key is, only on a layout without Latin letters
  if (k === 'v') return 'paste'; // with Shift or without
  if (k === 'c' && (e.shiftKey || selected)) return 'copy'; // without a selection it is Ctrl+C for the program
  return null;
}

/** The control character for a typed one, or null when there is none. */
export function controlOf(ch: string): string | null {
  if (ch.length !== 1) return null;
  const c = ch.toUpperCase().charCodeAt(0);
  if (c >= 0x40 && c <= 0x5f) return String.fromCharCode(c & 0x1f); // @ A-Z [ \ ] ^ _
  if (ch === ' ') return '\x00';
  if (ch === '/') return '\x1f';
  if (ch === '?') return '\x7f';
  return null;
}

/* ------------------------------------------------------------------- links */

export interface FoundUrl { start: number; end: number; url: string }

const URL_RE = /https?:\/\/[^\s<>"'`{}|\\^\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gi;

/** A link is worth opening only when it is http or https and parses. Returns the address as the browser understands it. */
export function safeUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? u.href : null;
  } catch { return null; }
}

const count = (s: string, ch: string): number => s.split(ch).length - 1;

export function findUrls(line: string): FoundUrl[] {
  const out: FoundUrl[] = [];
  for (const m of line.matchAll(URL_RE)) {
    let s = m[0];
    for (;;) { // punctuation that belongs to the sentence, and brackets that were opened before the link
      const last = s[s.length - 1]!;
      if (/[.,;:!?…]/.test(last) || (last === ')' && count(s, ')') > count(s, '(')) || (last === ']' && count(s, ']') > count(s, '['))) s = s.slice(0, -1);
      else break;
    }
    const url = safeUrl(s);
    if (url) out.push({ start: m.index, end: m.index + s.length, url });
  }
  return out;
}

/* ------------------------------------------------------------------ titles */

/** A title comes from whatever a program prints. Keep it one short line that cannot reorder or hide the text around it. */
export function cleanTitle(s: string, max = 80): string {
  const flat = s
    .replace(/\p{Surrogate}/gu, '')
    .replace(/[\u00ad\u200b-\u200f\u061c\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

/** What to call a shell: what its program says it is doing, else the folder it sits in. */
export function shellName(s: { title: string; cwd: string }, home?: string): string {
  const t = cleanTitle(s.title);
  if (t && !/^-?(?:\/\S*\/)?(?:zsh|bash|sh|fish|dash|ksh)$/.test(t)) return t;
  return s.cwd === home || s.cwd === '~' ? '~' : cleanTitle(s.cwd.split('/').filter(Boolean).pop() ?? '') || t || '/';
}

/* ------------------------------------------------------------------- sizes */

/**
 * The type size that lets `minCols` columns fit in `width`, between `floor` and `base`, in quarter pixels.
 * `perPx` is the width of one cell per pixel of type size.
 */
export function fontFor(width: number, o: { minCols: number; perPx: number; base: number; floor: number }): number {
  if (!o.minCols || !(o.perPx > 0)) return o.base;
  const exact = width / (o.minCols * o.perPx);
  return Math.min(o.base, Math.max(o.floor, Math.floor(exact * 4) / 4));
}

/** Run `fn` at most once per `ms`, at once when it has been quiet, and always once after the last call. */
export function pace(fn: () => void, ms: number, d: { now?: () => number; setTimer?: (f: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void } = {}): { poke(): void; cancel(): void } {
  const now = d.now ?? Date.now, setTimer = d.setTimer ?? ((f, t) => setTimeout(f, t)), clearTimer = d.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>));
  let last = -Infinity, timer: unknown;
  const fire = () => { timer = undefined; last = now(); fn(); };
  return {
    poke() { if (timer !== undefined) return; const wait = last + ms - now(); if (wait <= 0) fire(); else timer = setTimer(fire, wait); },
    cancel() { if (timer !== undefined) clearTimer(timer); timer = undefined; },
  };
}

/* ------------------------------------------------------------- paste, files */

/** Files win over text only when the text is nothing but their names, as it is when they were copied in a file manager. */
export function pastedFiles<T extends { name: string }>(files: readonly T[], text: string): T[] {
  if (!files.length) return [];
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return !lines.length || lines.every(l => files.some(f => f.name && (l === f.name || l.endsWith(`/${f.name}`)))) ? [...files] : [];
}

interface ImageLike { id: string; path?: string; mime: string; ts: number }

/** Images in time order, one per content: the same path again is a newer version of it. `shown` is the newest of them. */
export function newestImages<T extends ImageLike>(media: readonly T[], most: number): { items: T[]; shown: T[] } {
  const last = new Map<string, T>();
  for (const m of media) {
    if (!m.mime.startsWith('image/')) continue;
    const k = m.path ?? m.id, old = last.get(k);
    if (!old || m.ts >= old.ts) last.set(k, m);
  }
  const items = [...last.values()].sort((a, b) => a.ts - b.ts);
  return { items, shown: items.slice(-most) };
}

const CLAUDE_IMAGES =/^image\/(png|jpe?g|gif|webp)$/;

/**
 * What to type so an uploaded file reaches the program. A bracketed paste of an image path becomes [Image #N] in Claude's box, other
 * files are mentioned, and a shell gets a quoted path. Null for a path that could act as keys.
 */
export function mention(kind: 'attach' | 'shell', path: string, mime: string): string | null {
  const p = safePath(path);
  if (!p) return null;
  if (kind === 'shell') return `${shellQuote(p)} `;
  return CLAUDE_IMAGES.test(mime) ? `\x1b[200~${p}\x1b[201~` : `@${p} `;
}

/** A command put at a shell's prompt, never run by itself: without bracketed paste a line break would be Enter. */
export function promptText(command: string, bracketed: boolean): string {
  const s = sanitizePaste(command).replace(/\s+$/, '');
  return bracketed ? s : s.replace(/[ \t]*\n[ \t\n]*/g, '; ');
}
