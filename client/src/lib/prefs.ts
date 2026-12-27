// How the deck looks and behaves in this browser. The store keeps these (store.ts); here they are checked and put into effect.
//
// Sizes: the stylesheets multiply every length by variables set here (scripts/scale-css.ts), and code that has to know a size in
// pixels reads the same numbers from `unit`, `codeUnit` and `useUnit`. Nothing reloads: a change is on screen before the next frame.

import { useSyncExternalStore } from 'react';
import type { Tone } from './tones.ts';

export type Face = 'literata' | 'hanken' | 'system';
export type Spacing = 'tight' | 'normal' | 'airy';
export type Density = 'comfortable' | 'compact' | 'minimal';
export type Motion = 'system' | 'reduce' | 'full';
const TONES = ['graphite', 'harbor', 'sand', 'midnight', 'spruce'] as const satisfies readonly Tone[];

export interface Prefs {
  scale: number; // interface size, percent
  chat: number; // chat text, percent
  code: number; // code text, percent
  term: number; // terminal text, px
  face: Face;
  spacing: Spacing;
  density: Density; // of the session list
  opens: 'all' | 'front' | 'last'; // what the deck shows when it is opened: every session, the front page, or the tab it was left on
  motion: Motion;
  light: Tone; dark: Tone; // the colors of either
  enter: 'send' | 'newline'; // newline: Cmd or Ctrl and Enter sends
  focusBox: boolean; // the message box takes the caret when a session opens
  images: number; // per line of a conversation, 0 to 3
  times: 'all' | 'last'; // under your messages: each, or the last of a few in a row
  rows: 'auto' | 'compact' | 'roomy'; // around a conversation: name, status, message box. auto: compact where there is little height
  pictures: 'beside' | 'large'; // earlier ones beside the text where a pane is wide, or each over the width
  router: 'used' | 'always' | 'never'; // OpenRouter beside the week. used: while something was spent there in the last week
  notify: boolean;
  tests: boolean; // sessions whose name begins with zz- are in the list
  voice: 'whisper-small' | 'parakeet'; // who writes down what is dictated
  voiceWords: string; // names it should know, one on a line
}

export const PREFS: Readonly<Prefs> = {
  scale: 100, chat: 100, code: 100, term: 12.5, face: 'literata', spacing: 'normal', density: 'comfortable', opens: 'all', motion: 'system', light: 'graphite', dark: 'graphite',
  enter: 'send', focusBox: true, images: 3, times: 'last', rows: 'auto', pictures: 'beside', router: 'used', notify: false, tests: false, voice: 'whisper-small', voiceWords: 'Claude Code\nOpus\nSonnet\nHaiku\nGitHub\nOpenRouter\nTailscale\nVitest\nPlaywright\nTypeScript',
};

export interface Range { min: number; max: number; step: number }
export const RANGES = {
  scale: { min: 80, max: 150, step: 5 }, chat: { min: 80, max: 160, step: 5 }, code: { min: 80, max: 150, step: 5 }, term: { min: 8, max: 24, step: 0.5 }, images: { min: 0, max: 3, step: 1 },
} as const satisfies Partial<Record<keyof Prefs, Range>>;
const WORDS = {
  face: ['literata', 'hanken', 'system'], spacing: ['tight', 'normal', 'airy'], density: ['comfortable', 'compact', 'minimal'], opens: ['all', 'front', 'last'], motion: ['system', 'reduce', 'full'], light: TONES, dark: TONES, enter: ['send', 'newline'], voice: ['whisper-small', 'parakeet'], times: ['all', 'last'], rows: ['auto', 'compact', 'roomy'], pictures: ['beside', 'large'], router: ['used', 'always', 'never'],
} as const;
const SWITCHES = ['focusBox', 'notify', 'tests'] as const;

/** Inside its range and on a step. Null when it is not a number at all. */
export function fitRange(v: unknown, r: Range): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = r.min + Math.round((Math.min(r.max, Math.max(r.min, v)) - r.min) / r.step) * r.step;
  return Math.round(n * 100) / 100;
}

/** What was saved, or what someone asks for. Anything that makes no sense is left as it is in `base`. */
export function parsePrefs(raw: unknown, base: Readonly<Prefs> = PREFS): Prefs {
  const out: Record<string, unknown> = { ...base };
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    for (const [k, r] of Object.entries(RANGES)) { const n = fitRange(o[k], r); if (n !== null) out[k] = n; }
    for (const [k, list] of Object.entries(WORDS)) if ((list as readonly unknown[]).includes(o[k])) out[k] = o[k];
    for (const k of SWITCHES) if (typeof o[k] === 'boolean') out[k] = o[k];
    if (typeof o.voiceWords === 'string') out.voiceWords = o.voiceWords.slice(0, 4000);
  }
  return out as unknown as Prefs;
}

/* ------------------------------------------------------------------ effect */

interface Sizes { u: number; type: number; chat: number; code: number; term: number }
/** On a touch screen a smaller interface means smaller type; targets keep their size. */
export function sizesFor(p: Pick<Prefs, 'scale' | 'chat' | 'code' | 'term'>, coarse: boolean): Sizes {
  const s = p.scale / 100;
  return { u: coarse ? Math.max(1, s) : s, type: coarse ? Math.min(1, s) : 1, chat: p.chat / 100, code: p.code / 100, term: p.term };
}

let now: Sizes = sizesFor(PREFS, false), motion: Motion = 'system', last: Prefs | null = null, rev = 0;
const readers = new Set<() => void>(), laidOut = new Set<() => void>();
const subscribe = (cb: () => void): (() => void) => { readers.add(cb); return () => { readers.delete(cb); }; };

/** What one pixel of the design is on screen. */
export const unit = (): number => now.u;
export const useUnit = (): number => useSyncExternalStore(subscribe, unit, unit);
/** The same for code, which has a size of its own. */
export const codeUnit = (): number => now.u * now.type * now.code;
export const useCodeUnit = (): number => useSyncExternalStore(subscribe, codeUnit, codeUnit);
/** And for the conversation and the message box. */
export const chatUnit = (): number => now.u * now.type * now.chat;
export const termSize = (): number => now.term;
export const onSizes = subscribe;
/** Goes up whenever what is on screen may have taken another size. */
export const sizesRev = (): number => rev;
/** Called when a change of size has been laid out and nothing is painted yet: the moment to hold a scroll position. */
export const onLaidOut = (cb: () => void): (() => void) => { laidOut.add(cb); return () => { laidOut.delete(cb); }; };

const media = (q: string): MediaQueryList | null => (typeof matchMedia === 'undefined' ? null : matchMedia(q));
export const reducedMotion = (): boolean => motion === 'reduce' || (motion === 'system' && !!media('(prefers-reduced-motion: reduce)')?.matches);

export const isCoarse = (): boolean => !!media('(pointer: coarse)')?.matches;

export function applyPrefs(p: Prefs): void {
  const was = now, old = last, root = typeof document === 'undefined' ? null : document.documentElement ?? null;
  now = sizesFor(p, isCoarse());
  motion = p.motion;
  last = p;
  const sized = was.u !== now.u || was.type !== now.type || was.chat !== now.chat || was.code !== now.code || was.term !== now.term;
  if (!root) { if (sized) for (const r of [...readers]) r(); return; }
  if (old && !sized && old.face === p.face && old.spacing === p.spacing && old.density === p.density && old.motion === p.motion) return;
  const back = old ? holdScroll(was.u) : null;
  rev++;
  for (const [k, v] of [['--u', now.u], ['--k-type', now.type], ['--k-chat', now.chat], ['--k-code', now.code]] as const) root.style.setProperty(k, String(v));
  root.dataset.face = p.face;
  root.dataset.spacing = p.spacing;
  root.dataset.density = p.density;
  root.dataset.motion = p.motion;
  if (sized) for (const r of [...readers]) r();
  if (back) { for (const f of [...laidOut]) f(); back(); }
}
// a mouse plugged into a tablet, or the other way round
media('(pointer: coarse)')?.addEventListener('change', () => { if (last) applyPrefs({ ...last }); });

/* ----------------------------------------------------------- scroll places */

interface Place { el: HTMLElement; row: HTMLElement | null; into: number; gap: number; top: number; tall: number; left: number; wide: number; u: number }
let held: Place[] | null = null;

/** The first thing showing at the top of a scroller, as deep as it is worth going. */
function topRow(el: HTMLElement): HTMLElement | null {
  const top = el.getBoundingClientRect().top + 1;
  let at: HTMLElement = el, found: HTMLElement | null = null;
  for (let depth = 0; depth < 12; depth++) {
    let next: HTMLElement | null = null;
    for (const k of at.children) { const r = k.getBoundingClientRect(); if (r.height > 0 && r.bottom > top) { next = k as HTMLElement; break; } }
    if (!next) break;
    found = next;
    if (next.getBoundingClientRect().top >= top) break; // all of it is on screen
    at = next;
  }
  return found;
}

/** Every scrolled list keeps what is at its top. A conversation sees to itself (chat/stick.ts), and so does a terminal. */
function holdScroll(u: number): () => void {
  const fresh = !held;
  held ??= [...document.querySelectorAll<HTMLElement>('.scroll, [data-scroll], .md-code pre, .i-out-x, textarea')]
    .filter(el => (el.scrollTop > 0 || el.scrollLeft > 0) && !el.matches('.cx-stream, .vw-strip'))
    .map(el => {
      const row = el.scrollTop > 0 ? topRow(el) : null, r = row?.getBoundingClientRect(), d = r ? el.getBoundingClientRect().top - r.top : 0;
      return {
        el, row, into: r && d > 0 ? d / r.height : 0, gap: Math.max(0, -d), top: el.scrollTop, tall: el.scrollHeight, left: el.scrollLeft, wide: el.scrollWidth, u,
      };
    });
  const put = (): void => {
    for (const p of held ?? []) {
      if (!p.el.isConnected || !p.el.clientHeight) continue;
      if (p.left && p.wide) p.el.scrollLeft = (p.left * p.el.scrollWidth) / p.wide;
      if (!p.top) continue;
      if (!p.row?.isConnected) { p.el.scrollTop = (p.top * p.el.scrollHeight) / Math.max(1, p.tall); continue; }
      const r = p.row.getBoundingClientRect();
      p.el.scrollTop += r.top + p.into * r.height - p.el.getBoundingClientRect().top - (p.gap * now.u) / p.u;
    }
  };
  // once now, and once more when React has drawn what depends on a size
  if (fresh) requestAnimationFrame(() => { put(); held = null; });
  return put;
}
