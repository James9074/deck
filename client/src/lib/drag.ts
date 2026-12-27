// Dragging sessions out of the sidebar and panes by their header. Pointer events, so mouse, pen and touch behave the same.

import { useRef, type PointerEvent as RPointerEvent } from 'react';
import type { Content, Geometry, Rect } from './layout.ts';
import { zoneAt, zonesFor } from './layout.ts';
import { reducedMotion } from './prefs.ts';
import { isPhone, useDeck, type PinSpot } from './store.ts';

/** PaneArea keeps this current so hit testing does not touch the DOM for every pane. */
export const stage: { el: HTMLElement | null; geo: Geometry | null } = { el: null, geo: null };

const START = 6, HOLD = 350;
let suppressClickUntil = 0;
/** True right after a drag, so the click that follows a drop is not taken as "open". */
export const justDragged = (): boolean => Date.now() < suppressClickUntil;

function hit(x: number, y: number, moving: boolean, from?: string): { leaf: string; zone: ReturnType<typeof zoneAt> } | undefined {
  if (!stage.el || !stage.geo) return undefined;
  const b = stage.el.getBoundingClientRect(), px = x - b.left, py = y - b.top;
  for (const [id, r] of stage.geo.panes) {
    if (px < r.x || py < r.y || px > r.x + r.w || py > r.y + r.h) continue;
    if (moving && id === from) return undefined;
    return { leaf: id, zone: zoneAt(r, px, py, zonesFor(r, stage.geo.panes.size, moving)) };
  }
  return undefined;
}
export const paneRect = (leafId: string): Rect | undefined => stage.geo?.panes.get(leafId);

const SHOWN = 36 /* of a place to let go, or it gets a strip */, STRIP = 48, NEAR = 96, MEANT = 20;
/** A card dragged inside the list: onto the Pinned group pins it, out of it unpins it. `list` is what is seen of it, `group` the whole group, wherever it is scrolled to.
 *  Where too little is seen of the place, a strip lies over that end of the list: nothing in it moves. `dy`: how far down from where it was taken. */
export function pinSpot(pinned: boolean, x: number, y: number, dy: number, list: Rect, group: Rect | undefined): PinSpot | undefined {
  const end = list.y + list.h;
  if (x < list.x || x > list.x + list.w || y < list.y || y > end) return undefined;
  const top = group ? Math.max(list.y, group.y) : list.y, bottom = group ? Math.min(end, Math.max(list.y, group.y + group.h)) : list.y, meant = Math.abs(dy) >= MEANT;
  const spot = (from: number, to: number, over: boolean, strip?: true): PinSpot => ({ act: pinned ? 'unpin' : 'pin', box: { x: list.x + 4, y: from + 2, w: list.w - 8, h: to - from - 4 }, over, ...(strip ? { strip } : {}) });
  if (!pinned) {
    if (bottom - top >= SHOWN) return meant && y <= bottom ? spot(top, bottom, true) : undefined;
    const over = meant && y <= list.y + STRIP;
    return over || (dy <= -MEANT && y <= list.y + NEAR * 2) || (meant && y <= list.y + NEAR) ? spot(list.y, list.y + STRIP, over, true) : undefined;
  }
  if (end - bottom >= SHOWN) return meant && y > bottom ? spot(bottom, end, true) : undefined;
  const over = meant && y >= end - STRIP;
  return over || (dy >= MEANT && y >= end - NEAR) ? spot(end - STRIP, end, over, true) : undefined;
}
const rectOf = (e: Element | null | undefined): Rect | undefined => { const r = e?.getBoundingClientRect(); return r && r.width > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : undefined; };

interface Opts { kind: 'session' | 'pane'; content: Content | null; label: string; from?: string; onHold?: (x: number, y: number) => void /* on a phone the menu it opens goes away again when the finger moves on */; offHold?: () => void; list?: { pinned: boolean; set: (on: boolean) => void } /* a card of the list */ }

export function useDrag({ kind, content, label, from, onHold, offHold, list }: Opts) {
  const live = useRef<{ cleanup: () => void } | null>(null);
  return {
    onPointerDown(e: RPointerEvent<HTMLElement>) {
      if (e.button !== 0 || !content || live.current) return;
      const t = e.target as HTMLElement;
      if (t.closest('button, a, input, textarea, select, [data-nodrag]') && t.closest('button, a, input, textarea, select, [data-nodrag]') !== e.currentTarget) return;
      const touch = e.pointerType !== 'mouse', sx = e.clientX, sy = e.clientY, id = e.pointerId;
      let started = false, held = false, moved = false, menu = false, at = { x: sx, y: sy };
      const place = (x: number, y: number): { over?: ReturnType<typeof hit>; pin?: PinSpot } => {
        at = { x, y };
        const side = list && rectOf(document.getElementById('side')), inside = side && x >= side.x && x <= side.x + side.w && y >= side.y && y <= side.y + side.h;
        if (!inside) return { over: list && isPhone() ? undefined : hit(x, y, kind === 'pane', from), pin: undefined };
        const el = document.querySelector('#side .list'), seen = rectOf(el); // the panes may lie under it
        return { over: undefined, pin: seen && pinSpot(list.pinned, x, y, y - sy, seen, rectOf(el!.querySelector('[data-pinned]'))) };
      };
      const begin = (x: number, y: number) => {
        started = true;
        useDeck.setState({ drag: { kind, content, from, label, x, y, ...place(x, y) } });
        document.body.classList.add('dragging');
        getSelection()?.removeAllRanges();
      };
      const hold = touch ? setTimeout(() => {
        held = true;
        if (isPhone()) { onHold?.(sx, sy); suppressClickUntil = Date.now() + 700; menu = true; if (!list) end(false); } else { navigator.vibrate?.(8); begin(sx, sy); }
      }, HOLD) : undefined;
      const mv = (v: PointerEvent) => {
        if (v.pointerId !== id) return;
        const far = Math.hypot(v.clientX - sx, v.clientY - sy) > START;
        if (!started) {
          if (!far) return;
          if (touch && !held) { end(false); return; } // it is a scroll
          if (menu) offHold?.();
          begin(v.clientX, v.clientY);
        }
        moved ||= far;
        const d = useDeck.getState().drag;
        if (d) useDeck.setState({ drag: { ...d, x: v.clientX, y: v.clientY, ...place(v.clientX, v.clientY) } });
      };
      const up = (v: PointerEvent) => {
        if (v.pointerId !== id) return;
        const only = touch && started && !moved && !menu; // held, and let go where it was
        end(!only);
        if (only) onHold?.(sx, sy);
      };
      const cancel = (v: PointerEvent) => { if (v.pointerId === id && !(touch && started)) end(false); };
      const key = (k: KeyboardEvent) => { if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); end(false); } };
      const still = (t: TouchEvent) => { if (started || held) t.preventDefault(); }; // stop the browser turning a held drag into a scroll
      const lost = () => end(false);
      const scrolled = () => { const d = useDeck.getState().drag; if (started && d) useDeck.setState({ drag: { ...d, ...place(at.x, at.y) } }); }; // by a wheel
      const end = (drop: boolean) => {
        clearTimeout(hold);
        removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel);
        removeEventListener('keydown', key, true); removeEventListener('blur', lost); document.removeEventListener('touchmove', still); document.removeEventListener('scroll', scrolled, true);
        document.body.classList.remove('dragging');
        live.current = null;
        if (!started) return;
        suppressClickUntil = Date.now() + 350;
        const s = useDeck.getState(), d = s.drag;
        useDeck.setState({ drag: null });
        if (drop && d?.pin?.over) { list?.set(d.pin.act === 'pin'); return; }
        if (!drop || !d?.over) return;
        if (kind === 'pane' && from) s.moveLeaf(from, d.over.leaf, d.over.zone); else s.open(content, d.over);
      };
      live.current = { cleanup: () => end(false) };
      addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', cancel);
      addEventListener('keydown', key, true); addEventListener('blur', lost); document.addEventListener('touchmove', still, { passive: false }); if (list) document.addEventListener('scroll', scrolled, { capture: true, passive: true });
    },
  };
}

const SWIPE_START = 10, SWIPE = 88;
/** Where a finger that went `dx` to the left has a row of this width, and whether letting go there does it. Past the mark it follows slowly. */
export function swiped(dx: number, width: number): { x: number; done: boolean } {
  const mark = Math.min(SWIPE, width * 0.4), x = Math.max(0, dx);
  return { x: Math.round(x <= mark ? x : mark + (x - mark) * 0.35), done: x >= mark };
}
/** A finger pulls a row to the left: letting go past the mark acts. A scroll, a hold and a tap stay what they are. The row draws what is under it from --sx. */
export function useSwipe(act: () => void) {
  const now = useRef(act);
  now.current = act;
  return (e: RPointerEvent<HTMLElement>): void => {
    if (e.pointerType === 'mouse' || e.button !== 0 || (e.target as HTMLElement).closest('input, textarea')) return;
    const el = e.currentTarget, id = e.pointerId, sx = e.clientX, sy = e.clientY, t0 = Date.now(), width = el.offsetWidth;
    let on = false, at = { x: 0, done: false };
    const mv = (v: PointerEvent): void => {
      if (v.pointerId !== id) return;
      const dx = sx - v.clientX, dy = Math.abs(v.clientY - sy);
      if (!on) {
        if (Math.hypot(dx, dy) < SWIPE_START) return;
        if (dx < dy * 1.5 || Date.now() - t0 > HOLD) { end(false); return; }
        on = true;
        el.classList.add('swipe');
      }
      at = swiped(dx - SWIPE_START, width);
      el.style.setProperty('--sx', `${at.x}px`);
      el.classList.toggle('ready', at.done);
    };
    const end = (act: boolean): void => {
      removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', off);
      if (!on) return;
      suppressClickUntil = Date.now() + 350;
      el.classList.remove('swipe', 'ready');
      el.style.removeProperty('--sx');
      if (act && at.done) now.current(); else if (!reducedMotion()) el.animate([{ transform: `translateX(${-at.x}px)` }, { transform: 'none' }], { duration: 140, easing: 'ease-out' });
    };
    const up = (v: PointerEvent): void => { if (v.pointerId === id) end(true); };
    const off = (v: PointerEvent): void => { if (v.pointerId === id) end(false); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', off);
  };
}

/** A splitter handle: reports the pointer position until release. Double-click resets. */
export function dragHandle(onMove: (x: number, y: number) => void, onEnd?: () => void) {
  return (e: RPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const id = e.pointerId, el = e.currentTarget;
    el.setPointerCapture(id);
    document.body.classList.add('resizing');
    let raf = 0, x = e.clientX, y = e.clientY;
    const mv = (v: PointerEvent) => { if (v.pointerId !== id) return; x = v.clientX; y = v.clientY; if (!raf) raf = requestAnimationFrame(() => { raf = 0; onMove(x, y); }); };
    const up = (v: PointerEvent) => {
      if (v.pointerId !== id) return;
      cancelAnimationFrame(raf);
      el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
      document.body.classList.remove('resizing');
      onMove(v.clientX || x, v.clientY || y);
      onEnd?.();
    };
    el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  };
}
