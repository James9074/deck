// What every dialog shares: a label, a focus trap, Esc, the scrim, and a full-height sheet on the phone. Focus goes back to where it
// came from in closeOverlay.

import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useOverlay } from '../app/overlays.ts';
import { Icon } from '../ui/Icon.tsx';

const CAN = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';
const seen = (x: HTMLElement): boolean => x.offsetParent !== null || x.getClientRects().length > 0;
const reach = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(CAN)].filter(x => x.tabIndex >= 0 && seen(x));
export const hasTouch = (): boolean => matchMedia('(pointer: coarse)').matches;

/** Keeps the keyboard inside `ref` while it is on top, and starts at [data-first]. Fields do not take focus by themselves on touch. */
export function useTrap(ref: RefObject<HTMLElement | null>, o: { touchFields?: boolean } = {}): (e: KeyboardEvent) => void {
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const want = root.querySelector<HTMLElement>('[data-first]'), field = want?.matches('input, textarea, select');
    (want && (!field || o.touchFields || !hasTouch()) ? want : root).focus({ preventScroll: true });
    const back = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (!useOverlay.getState().at || !t || root.contains(t) || t.closest('.menu-back, [data-over]')) return;
      if (root.closest('[inert], [hidden]')) return;
      (reach(root)[0] ?? root).focus({ preventScroll: true });
    };
    document.addEventListener('focusin', back);
    return () => document.removeEventListener('focusin', back);
  }, []);
  return e => {
    if (e.key !== 'Tab' || e.defaultPrevented || !ref.current) return;
    const all = reach(ref.current), first = all[0], last = all.at(-1);
    if (!first || !last) { e.preventDefault(); return; }
    const a = document.activeElement;
    if (e.shiftKey && (a === first || a === ref.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
  };
}

export interface DialogProps {
  label: string;
  title?: ReactNode; // shown; the label is read out
  className?: string;
  onClose: () => void;
  dirty?: boolean; // a click beside the dialog does not throw work away
  touchFields?: boolean;
  onKeyDown?: (e: KeyboardEvent) => void;
  head?: ReactNode; // between the title and Close
  children: ReactNode;
}
export function Dialog({ label, title, className = '', onClose, dirty, touchFields, onKeyDown, head, children }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const trap = useTrap(ref, { touchFields });
  const keys = (e: KeyboardEvent) => {
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    trap(e);
  };
  // closing on the click, not on the press: a finger's click would land on whatever the scrim was covering
  return (
    <>
      <div className="scrim" onPointerDown={e => e.preventDefault()} onClick={() => { if (!dirty) onClose(); }} aria-hidden="true" />
      <div ref={ref} className={`modal dlg ${className}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onKeyDown={keys}>
        {title !== undefined && <div className="mh"><h2>{title}</h2>{head}<button type="button" className="ib" aria-label="Close" onClick={onClose}><Icon name="x" /></button></div>}
        {children}
      </div>
    </>
  );
}

/** One of a few, as buttons in a row. Arrow keys move, as in a radio group. */
export interface Choice<T extends string> { v: T; label: ReactNode; off?: boolean }
export function Segments<T extends string>({ label, value, options, onPick, disabled, more }: { label: string; value: T; options: Choice<T>[]; onPick: (v: T) => void; disabled?: boolean; more?: { label: string; run: () => void } }) {
  const ref = useRef<HTMLDivElement>(null);
  const on = options.filter(o => !o.off);
  const move = (e: KeyboardEvent) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!d || !on.length) return;
    e.preventDefault();
    const i = on.findIndex(o => o.v === value), next = on[(i + d + on.length) % on.length]!;
    onPick(next.v);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  const has = on.some(o => o.v === value);
  return (
    <div className="seg" role="radiogroup" aria-label={label} ref={ref} onKeyDown={move}>
      {options.map((o, i) => (
        <button key={o.v} type="button" role="radio" aria-checked={o.v === value} tabIndex={o.v === value || (!has && i === 0) ? 0 : -1} disabled={o.off || disabled} onClick={() => onPick(o.v)}>{o.label}</button>
      ))}
      {more && <button type="button" className="num" onClick={more.run} disabled={disabled}>{more.label}</button>}
    </div>
  );
}
