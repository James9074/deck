// A small panel at the thing that opened it; on a phone a sheet at the bottom. Outside every pane, so nothing cuts it off.

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { unit } from '../lib/prefs.ts';
import { useBack } from '../lib/back.ts';
import { usePhone } from '../lib/viewport.ts';
import { touchFirst } from './edit.ts';
import './pop.css';

export interface PopProps {
  anchor: HTMLElement; label: string; onClose: () => void; children: ReactNode;
  kind?: 'menu' | 'dialog'; // in a menu the arrow keys move, in a dialog Tab does
  side?: 'above' | 'below'; align?: 'start' | 'end'; className?: string;
  sheet?: boolean; // also where there is no phone
  over?: boolean; // over a dialog: that one keeps its own focus, and the click beside this only closes this
}

const ROWS = '[role^="menuitem"]:not(:disabled)', STOPS = 'button:not(:disabled), input:not(:disabled), a[href]';

export function Pop({ anchor, label, onClose, children, kind = 'menu', side = 'above', align = 'start', className = '', sheet: always, over }: PopProps) {
  const box = useRef<HTMLDivElement>(null), close = useRef(onClose), phone = usePhone(), sheet = always ?? phone;
  close.current = onClose;
  useBack(true, onClose);

  useLayoutEffect(() => {
    const el = box.current!;
    if (sheet) return;
    const put = () => {
      const r = anchor.getBoundingClientRect(), gap = 6 * unit(), m = 8;
      if (!r.width && !r.height) return; // hidden for a moment: stay where it was
      const w = el.offsetWidth, left = Math.max(m, Math.min(innerWidth - w - m, align === 'start' ? r.left : r.right - w));
      el.style.left = `${Math.round(left)}px`;
      if (side === 'above') { el.style.bottom = `${Math.round(innerHeight - r.top + gap)}px`; el.style.maxHeight = `${Math.max(120, Math.round(r.top - gap - m))}px`; }
      else { el.style.top = `${Math.round(r.bottom + gap)}px`; el.style.maxHeight = `${Math.max(120, Math.round(innerHeight - r.bottom - gap - m))}px`; }
    };
    put();
    const ro = new ResizeObserver(put);
    ro.observe(el); ro.observe(anchor);
    addEventListener('resize', put);
    return () => { ro.disconnect(); removeEventListener('resize', put); el.removeAttribute('style'); };
  }, [anchor, side, align, sheet]);

  useLayoutEffect(() => { // in, and back to where you were
    const back = document.activeElement as HTMLElement | null, el = box.current!;
    const first = el.querySelector<HTMLElement>('[data-first]:not(:disabled)') ?? (kind === 'menu' ? el.querySelector<HTMLElement>(`[aria-checked="true"]:not(:disabled)`) ?? el.querySelector<HTMLElement>(ROWS) : null);
    (first && !(touchFirst() && first.tagName === 'INPUT') ? first : el).focus({ preventScroll: true });
    return () => {
      const at = document.activeElement;
      if (at && at !== document.body && !el.contains(at)) return; // the click that closed it put the focus somewhere
      (back?.isConnected && back !== document.body ? back : anchor).focus({ preventScroll: true });
    };
  }, [anchor, kind]);

  useEffect(() => {
    const out = (e: PointerEvent) => { const t = e.target as Node; if (!box.current?.contains(t) && !anchor.contains(t)) close.current(); };
    const gone = () => close.current();
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape' && !box.current?.contains(e.target as Node)) { e.preventDefault(); e.stopPropagation(); close.current(); } }; // what had the focus in it is gone
    addEventListener('pointerdown', out, true); addEventListener('popstate', gone); addEventListener('keydown', esc, true);
    return () => { removeEventListener('pointerdown', out, true); removeEventListener('popstate', gone); removeEventListener('keydown', esc, true); };
  }, [anchor]);

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (!e.metaKey && !e.ctrlKey) e.stopPropagation(); // the deck's own letters stay out of it
    if (e.key === 'Escape') { e.preventDefault(); close.current(); return; }
    const el = box.current!, at = document.activeElement as HTMLElement | null, field = at?.tagName === 'INPUT';
    const by = e.key === 'ArrowDown' || (e.key === 'ArrowRight' && !field) ? 1 : e.key === 'ArrowUp' || (e.key === 'ArrowLeft' && !field) ? -1 : 0;
    const go = (all: HTMLElement[], i: number) => { e.preventDefault(); all[(i + all.length) % all.length]?.focus({ preventScroll: false }); };
    if (kind === 'menu' && (by || e.key === 'Home' || e.key === 'End')) { const all = [...el.querySelectorAll<HTMLElement>(ROWS)], i = all.indexOf(at!); go(all, e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : i < 0 ? (by > 0 ? 0 : all.length - 1) : i + by); }
    else if (e.key === 'Tab') { if (kind === 'menu') { e.preventDefault(); close.current(); return; } const all = [...el.querySelectorAll<HTMLElement>(STOPS)], i = all.indexOf(at!); if (e.shiftKey ? i <= 0 : i === all.length - 1) go(all, e.shiftKey ? all.length - 1 : 0); }
  };

  return createPortal(
    <>
      {(sheet || over) && <div className={`pop-back${sheet ? '' : ' clear'}`} data-over={over ? '' : undefined} aria-hidden="true" onClick={() => close.current()} />}
      <div className={`pop scroll${sheet ? ' sheet' : ''}${className ? ` ${className}` : ''}`} ref={box} role={kind} data-over={over ? '' : undefined} aria-label={label} tabIndex={-1} onKeyDown={key}>{children}</div>
    </>, document.body);
}
