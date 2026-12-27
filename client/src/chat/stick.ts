// Scrolling that never moves what is being read. At the end (within 60 px) it follows. Anywhere else the row at the top of the view
// stays where it is, whatever grows or shrinks around it: earlier turns, images, a resized pane. `open`: what is drawn does not go to the end of
// the conversation, so there is no end to follow.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { onLaidOut, sizesRev } from '../lib/prefs.ts';
import { touchFirst } from '../lib/touch.ts';

const NEAR = 60, STILL_MS = 140;

interface Anchor { el: HTMLElement; top: number; tall: number; flow: number }
/** Changes when the same words may take another height: the size of the type, the width of the pane. */
const flowOf = (el: HTMLElement): number => sizesRev() * 100_000 + ((el.firstElementChild as HTMLElement | null)?.clientWidth ?? el.clientWidth); // the column may change where the pane does not
export interface View { follow: boolean; block?: string; top?: number }

/* Where each chat was left, so a reload, or coming back to a session, lands on the same line. */
const KEY = 'deck.chat.view.v1';
const views = new Map<string, View>();
try {
  const o = JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as Record<string, View>;
  for (const [k, v] of Object.entries(o)) if (v && typeof v.follow === 'boolean') views.set(k, v);
} catch { /* no storage here */ }
if (typeof addEventListener !== 'undefined') addEventListener('pagehide', () => { try { sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...views].slice(-60)))); } catch { /* private window */ } });

export interface Stick {
  scroller: RefObject<HTMLDivElement | null>;
  column: RefObject<HTMLDivElement | null>;
  away: boolean; // scrolled up, so not following
  following(): boolean;
  saved: View | undefined; // where this chat was left, as it was when it opened
  settle(): void; // after a change to the rows
  toEnd(): void;
  letGo(): void; // what is drawn is about to be something else
  toRow(el: HTMLElement, gap?: number): void;
  still(): Promise<void>; // once the finger is up and the fling is over
}

/** Text in it is selected with a finger: the handles have to stay where they are for as long as it takes. */
function picking(el: HTMLElement): boolean {
  const s = touchFirst() ? getSelection() : null;
  return !!s && !s.isCollapsed && !!s.anchorNode && el.contains(s.anchorNode);
}

/** First child whose bottom is below `y`. Children are in order, so a binary search reads few boxes. */
function firstBelow(col: HTMLElement, y: number): number {
  const kids = col.children;
  let lo = 0, hi = kids.length;
  while (lo < hi) { const mid = (lo + hi) >> 1, k = kids[mid] as HTMLElement; if (k.offsetTop + k.offsetHeight > y) hi = mid; else lo = mid + 1; }
  return lo;
}

export function useStick(id: string, onScroll?: (top: number, far: number) => void, open?: { current: boolean }): Stick {
  const scroller = useRef<HTMLDivElement>(null), column = useRef<HTMLDivElement>(null);
  const [saved] = useState(() => views.get(id));
  const m = useRef({ follow: saved?.follow ?? true, last: 0, w: 0, h: 0, anchors: [] as Anchor[], moved: 0, touching: false, held: false, gone: false });
  const [away, setAway] = useState(!m.current.follow);
  const cb = useRef(onScroll);
  cb.current = onScroll;

  const capture = useCallback(() => {
    const el = scroller.current, col = column.current, s = m.current;
    if (!el || !col || !el.clientHeight) return;
    s.last = el.scrollTop;
    s.w = el.clientWidth; s.h = el.clientHeight;
    s.anchors = [];
    if (!s.follow) {
      const kids = col.children;
      for (let i = firstBelow(col, el.scrollTop + 1); i < kids.length && s.anchors.length < 4; i++) { const k = kids[i] as HTMLElement; if (k.dataset.b) s.anchors.push({ el: k, top: k.offsetTop - el.scrollTop, tall: k.offsetHeight, flow: flowOf(el) }); }
    }
    const a = s.anchors[0];
    views.delete(id);
    views.set(id, s.follow || !a ? { follow: true } : { follow: false, block: a.el.dataset.b, top: a.top });
  }, [id]);

  const settle = useCallback(() => {
    const el = scroller.current, s = m.current;
    if (!el) return;
    if (!el.clientHeight) { s.gone = true; return; } // hidden: keep what we know until it shows again
    const resized = s.w !== el.clientWidth || s.h !== el.clientHeight; // the browser takes scroll back when the view gets taller: nobody moved
    if (s.follow && !s.gone && !resized && el.scrollTop < s.last - 0.5 && el.scrollHeight - el.scrollTop - el.clientHeight > NEAR) return; // moved up just now: the scroll event is on its way
    s.gone = false;
    if (s.follow) {
      if (s.held || picking(el)) return; // selecting text: do not pull it away
      const end = el.scrollHeight - el.clientHeight;
      if (Math.abs(el.scrollTop - end) > 0.5) el.scrollTop = end;
      s.last = el.scrollTop;
      s.w = el.clientWidth; s.h = el.clientHeight;
      return;
    }
    for (const a of s.anchors) {
      if (!a.el.isConnected) continue;
      if (a.flow !== flowOf(el)) { const tall = a.el.offsetHeight; if (a.top < 0 && a.tall && tall) a.top *= tall / a.tall; a.tall = tall; a.flow = flowOf(el); } // a row cut by the top is cut at the same words
      const d = a.el.offsetTop - el.scrollTop - a.top;
      if (Math.abs(d) >= 1) { el.scrollTop += d; s.last = el.scrollTop; }
      return;
    }
  }, []);

  const setFollow = useCallback((on: boolean) => { m.current.follow = on; setAway(!on); }, []);

  useEffect(() => {
    const el = scroller.current, col = column.current, s = m.current;
    if (!el || !col) return;
    const scrolled = () => {
      if (!el.clientHeight) return;
      if (s.follow && (s.w !== el.clientWidth || s.h !== el.clientHeight)) { settle(); return; }
      const top = el.scrollTop, far = el.scrollHeight - top - el.clientHeight;
      s.moved = performance.now();
      if (far <= NEAR && !open?.current) { if (!s.follow) setFollow(true); } else if (top < s.last - 0.5 && s.follow) setFollow(false); // only a move up lets go: growth below never does
      capture();
      cb.current?.(top, far);
    };
    const down = () => { s.touching = true; }, up = () => { s.touching = false; s.moved = performance.now(); };
    el.addEventListener('scroll', scrolled, { passive: true });
    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchend', up, { passive: true });
    el.addEventListener('touchcancel', up, { passive: true });
    const press = (e: PointerEvent) => { if (e.pointerType === 'mouse' && e.button === 0) s.held = true; };
    const release = () => { if (s.held) { s.held = false; settle(); } };
    el.addEventListener('pointerdown', press);
    addEventListener('pointerup', release);
    addEventListener('blur', release);
    let picked = false;
    const pick = () => { const now = picking(el); if (picked && !now) settle(); picked = now; };
    document.addEventListener('selectionchange', pick);
    const ro = new ResizeObserver(settle);
    ro.observe(el);
    ro.observe(col);
    const resized = onLaidOut(settle);
    return () => { resized(); document.removeEventListener('selectionchange', pick); el.removeEventListener('scroll', scrolled); el.removeEventListener('touchstart', down); el.removeEventListener('touchend', up); el.removeEventListener('touchcancel', up); el.removeEventListener('pointerdown', press); removeEventListener('pointerup', release); removeEventListener('blur', release); ro.disconnect(); };
  }, [capture, settle, setFollow]);

  useLayoutEffect(settle); // the rows may have changed: correct before the browser paints

  const toEnd = useCallback(() => { setFollow(true); m.current.anchors = []; settle(); capture(); }, [settle, capture, setFollow]);
  const toRow = useCallback((row: HTMLElement, gap = 16) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = row.offsetTop - gap;
    setFollow(!open?.current && el.scrollHeight - el.scrollTop - el.clientHeight <= 1);
    capture();
  }, [capture, setFollow]);
  const still = useCallback(() => new Promise<void>(done => {
    const look = () => { const s = m.current; if (!s.touching && performance.now() - s.moved > STILL_MS) done(); else setTimeout(look, 50); };
    look();
  }), []);
  const following = useCallback(() => m.current.follow, []);
  const letGo = useCallback(() => { setFollow(false); m.current.anchors = []; }, [setFollow]);

  return useMemo(() => ({ scroller, column, away, following, saved, settle, toEnd, letGo, toRow, still }), [away, saved, following, settle, toEnd, letGo, toRow, still]);
}
