// What of the window there is to draw on: the on-screen keyboard, a height that is low enough to save on, and a fold.
//
// Most browsers make the page smaller for the keyboard (interactive-widget in index.html). Where it lies over the page instead, the app
// ends above it: --kb on the root. A root with [data-short] has little height left, with or without a keyboard; with [data-tight] someone
// types in it as well, and everything but the conversation and the box makes room.

import { useCallback, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import { isCoarse, onSizes, unit } from './prefs.ts';
import { touchFirst } from './touch.ts';

const SHORT = 480, KEYBOARD = 80;

/** Two halves with a fold between them. `row`: side by side. From and to are pixels from the window's left, or its top. */
export interface Fold { dir: 'row' | 'col'; from: number; to: number }
interface Seg { left: number; top: number; right: number; bottom: number }
export function foldOf(segs: readonly Seg[] | null | undefined): Fold | null {
  if (segs?.length !== 2) return null;
  const [a, b] = [...segs].sort((p, q) => p.left - q.left || p.top - q.top) as [Seg, Seg];
  return b.left >= a.right - 1 ? { dir: 'row', from: Math.round(a.right), to: Math.round(b.left) } : b.top >= a.bottom - 1 ? { dir: 'col', from: Math.round(a.bottom), to: Math.round(b.top) } : null;
}

/** How much of the page's bottom a keyboard covers, and whether what is left is little. */
export function seen(page: number, vv: { height: number; offsetTop: number; scale: number } | null, o: { typing: boolean; coarse: boolean; u: number }): { kb: number; short: boolean } {
  const zoomed = !!vv && vv.scale > 1.05; // what is covered then is the person's own choice
  const covered = !vv || zoomed || !o.typing ? 0 : Math.round(page - vv.offsetTop - vv.height), kb = covered > KEYBOARD ? covered : 0;
  return { kb, short: o.coarse && page - kb < SHORT * Math.max(1, o.u) };
}

export function useMedia(query: string): boolean {
  const sub = useCallback((cb: () => void) => { const m = matchMedia(query); m.addEventListener('change', cb); return () => m.removeEventListener('change', cb); }, [query]);
  return useSyncExternalStore(sub, () => matchMedia(query).matches);
}
export const usePhone = (): boolean => useMedia('(max-width: 719px)');
export const useCoarse = (): boolean => useMedia('(pointer: coarse)');

/** An element is at least so wide, or so high, in pixels of the design. Known before it is drawn; while it is hidden, as it was. */
export function useAtLeast(ref: RefObject<HTMLElement | null>, side: 'clientWidth' | 'clientHeight', px: number): boolean {
  const [is, set] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const look = (): void => { if (el[side]) set(el[side] >= px * unit()); };
    look();
    const ro = new ResizeObserver(look), off = onSizes(look);
    ro.observe(el);
    return () => { ro.disconnect(); off(); };
  }, [ref, side, px]);
  return is;
}

/**
 * What keeps the page clear of Android's navigation bar when Chrome stops saying it. An installed app with viewport-fit=cover is drawn behind
 * that bar and told its height in env(safe-area-inset-bottom). While a keyboard is up that is 0, rightly; afterwards Chrome sometimes leaves it
 * at 0 (seen in Chrome in late 2026), and the message box sits behind the buttons until the app starts again. So: what was seen at this very
 * size, with no keyboard up, is kept. Nothing at a size never seen with a bar, nor while the page is shorter than at its tallest.
 */
export interface Bottom { seen: Map<string, number>; tallest: Map<number, number> }
export const bottomMemory = (): Bottom => ({ seen: new Map(), tallest: new Map() });
export function keptBottom(m: Bottom, s: { w: number; h: number; inset: number }): number {
  const tall = Math.max(m.tallest.get(s.w) ?? 0, s.h);
  m.tallest.set(s.w, tall);
  if (s.h < tall - KEYBOARD) return 0; // a keyboard is up, and covers the bar
  const key = `${s.w}x${s.h}`;
  if (s.inset > 0) { m.seen.set(key, Math.max(m.seen.get(key) ?? 0, s.inset)); return 0; }
  return m.seen.get(key) ?? 0;
}

/**
 * Android's back arrow puts the keyboard away and leaves the field its focus. The next tap anywhere, also on a button that lets the caret be,
 * brought the keyboard up again, and what had just been opened was hidden to make room for typing. So a message box, or a terminal, is left
 * together with its keyboard. True: the page is as tall as it gets again, after it was shorter by a keyboard at this very width.
 */
export interface Keyboard { w: number; low: number; tallest: Map<number, number> }
export const keyboard = (): Keyboard => ({ w: 0, low: 0, tallest: new Map() });
const whole = (k: Keyboard, w: number, h: number): boolean => h >= (k.tallest.get(w) ?? 0) - 8; // the bar some keyboards leave while they listen is taller
export function keyboardLeft(k: Keyboard, w: number, h: number): boolean {
  if (k.w !== w) { k.w = w; k.low = h; }
  k.tallest.set(w, Math.max(k.tallest.get(w) ?? 0, h));
  k.low = Math.min(k.low, h);
  if (!whole(k, w, h) || h - k.low <= KEYBOARD) return false;
  k.low = h;
  return true;
}

let tight = false, fold: Fold | null = null;
const readers = new Set<() => void>();
const subscribe = (cb: () => void): (() => void) => { readers.add(cb); return () => { readers.delete(cb); }; };
export const isTight = (): boolean => tight;
export const useTight = (): boolean => useSyncExternalStore(subscribe, isTight, isTight);
export const foldNow = (): Fold | null => fold;
export const useFold = (): Fold | null => useSyncExternalStore(subscribe, foldNow, foldNow);

const same = (a: Fold | null, b: Fold | null): boolean => a?.dir === b?.dir && a?.from === b?.from && a?.to === b?.to;
type Segmented = { segments?: readonly Seg[] | null };

export function installViewport(): () => void {
  const root = document.documentElement, vv = window.visualViewport, w = window as Window & { viewport?: Segmented };
  const posture = (navigator as { devicePosture?: EventTarget }).devicePosture;
  const probe = document.createElement('div'), bottom = bottomMemory();
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:fixed;left:0;top:0;width:0;visibility:hidden;pointer-events:none;height:env(safe-area-inset-bottom,0px)';
  document.body.append(probe);
  let kept = -1;
  const guard = (): void => {
    const k = keptBottom(bottom, { w: root.clientWidth, h: root.clientHeight, inset: Math.round(parseFloat(getComputedStyle(probe).height) || 0) });
    if (k === kept) return;
    kept = k;
    if (k) root.style.setProperty('--safe-b-kept', `${k}px`); else root.style.removeProperty('--safe-b-kept');
  };
  const measure = (): void => {
    guard();
    const at = document.activeElement, typing = !!at?.closest('input:not([type="checkbox"], [type="range"], [type="file"]), textarea, [contenteditable="true"]');
    if (typing && vv && vv.offsetTop > 0 && root.clientHeight - vv.height > 120 && vv.scale < 1.05) scrollTo(0, 0); // Safari pushed the page up to show the caret
    const s = seen(root.clientHeight, vv, { typing, coarse: isCoarse(), u: unit() }), f = foldOf(w.viewport?.segments ?? (vv as Segmented | null)?.segments);
    root.style.setProperty('--kb', `${s.kb}px`);
    const close = s.short && typing && !at!.closest('#top');
    root.toggleAttribute('data-short', s.short);
    root.toggleAttribute('data-tight', close);
    if (close === tight && same(f, fold)) return;
    tight = close;
    if (!same(f, fold)) fold = f;
    for (const r of [...readers]) r();
  };
  /** The field that is typed in stays in sight when the keyboard comes. A terminal sees to its own. */
  let tall = root.clientHeight;
  const reveal = (): void => {
    const el = document.activeElement as HTMLElement | null, shrunk = root.clientHeight < tall;
    tall = root.clientHeight;
    if (shrunk && el?.matches('input, textarea') && !el.closest('.xterm')) requestAnimationFrame(() => requestAnimationFrame(() => { if (document.activeElement === el) el.scrollIntoView({ block: 'nearest' }); }));
  };
  const keys = keyboard(); // a field with a list of suggestions, and one-line fields, which keep what was typed when they are left, stay
  let left = false;
  const leave = (): void => {
    if (!left || document.visibilityState !== 'visible') return; // the app was put away, and the keyboard with it
    left = false;
    const el = document.activeElement;
    if (touchFirst() && el instanceof HTMLTextAreaElement && !el.hasAttribute('aria-activedescendant') && whole(keys, root.clientWidth, root.clientHeight)) el.blur();
  };
  const watch = (): void => { if (keyboardLeft(keys, root.clientWidth, root.clientHeight)) { left = true; setTimeout(leave, 200); } };
  const back = (): void => { if (left) setTimeout(leave, 800); }; // it may bring the keyboard back with it
  measure(); watch();
  const focus = (): void => { setTimeout(measure, 0); }; // a field that is left hands over first
  addEventListener('resize', measure);
  addEventListener('resize', reveal);
  addEventListener('resize', watch); document.addEventListener('visibilitychange', back);
  vv?.addEventListener('resize', measure); vv?.addEventListener('scroll', measure);
  posture?.addEventListener('change', measure);
  document.addEventListener('focusin', focus); document.addEventListener('focusout', focus);
  return () => {
    removeEventListener('resize', measure);
    removeEventListener('resize', reveal);
    removeEventListener('resize', watch); document.removeEventListener('visibilitychange', back);
    vv?.removeEventListener('resize', measure); vv?.removeEventListener('scroll', measure);
    posture?.removeEventListener('change', measure);
    document.removeEventListener('focusin', focus); document.removeEventListener('focusout', focus);
    probe.remove(); root.style.removeProperty('--safe-b-kept');
  };
}
