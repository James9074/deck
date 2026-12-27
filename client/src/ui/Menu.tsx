import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { useBack } from '../lib/back.ts';
import { touchFirst } from '../lib/touch.ts';
import { usePhone } from '../lib/viewport.ts';

export interface MenuItem { label: string; hint?: string; icon?: ReactNode; run?: () => void; disabled?: boolean; danger?: boolean; checked?: boolean; divider?: boolean }
const useMenu = create<{ at: { x: number; y: number } | null; items: MenuItem[]; title: string; back: HTMLElement | null }>(() => ({ at: null, items: [], title: '', back: null }));

/** `title`: what it is about. A sheet says so, as it is nowhere near it. */
export function openMenu(x: number, y: number, items: MenuItem[], title = ''): void { useMenu.setState({ at: { x, y }, items, title, back: document.activeElement as HTMLElement | null }); }
export function openMenuFor(el: HTMLElement, items: MenuItem[], title = ''): void { const r = el.getBoundingClientRect(); openMenu(r.right, r.bottom + 4, items, title); }
const close = () => { const b = useMenu.getState().back; useMenu.setState({ at: null, items: [], back: null }); b?.focus?.({ preventScroll: true }); };
export const closeMenu = (): void => { if (useMenu.getState().at) close(); };

export function MenuHost() {
  const { at, items, title } = useMenu();
  const ref = useRef<HTMLDivElement>(null), sheet = usePhone(), pressed = useRef(false);
  useEffect(() => { pressed.current = false; }, [at]);
  useBack(!!at, close);
  useLayoutEffect(() => {
    if (!at || !ref.current) return;
    if (sheet) { ref.current.removeAttribute('style'); ref.current.focus({ preventScroll: true }); return; }
    const el = ref.current, w = el.offsetWidth, h = el.offsetHeight, m = 8;
    el.style.left = `${Math.max(m, Math.min(innerWidth - w - m, at.x + w > innerWidth - m ? at.x - w : at.x))}px`;
    el.style.top = `${Math.max(m, Math.min(innerHeight - h - m, at.y))}px`;
    el.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
  }, [at, sheet]);
  useEffect(() => { if (!at) return; const f = () => close(); addEventListener('resize', f); return () => removeEventListener('resize', f); }, [at]);
  if (!at) return null;
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    const b = [...ref.current!.querySelectorAll<HTMLElement>('button:not(:disabled)')], i = b.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); b[(i + 1) % b.length]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); b[(i - 1 + b.length) % b.length]?.focus(); }
    if (e.key === 'Tab') { e.preventDefault(); close(); }
  };
  return createPortal(
    <div className={`menu-back${sheet ? ' sheet' : ''}`} onPointerDownCapture={() => { pressed.current = true; }}
      onClickCapture={e => { if (e.detail && !pressed.current) e.stopPropagation(); /* the finger that held a row until this opened */ }} onClick={e => { if (e.target === e.currentTarget) close(); }} onContextMenu={e => { e.preventDefault(); close(); }}>
      <div className="menu" role="menu" ref={ref} tabIndex={-1} aria-label={title || undefined} onKeyDown={key}>
        {sheet && title && <div className="menu-t ellipsis">{title}</div>}
        {items.map((it, i) => (it.divider ? <hr key={i} /> : (
          <button key={i} role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={it.checked} disabled={it.disabled} className={it.danger ? 'bad' : ''} onClick={() => { close(); it.run?.(); }}>
            {it.icon}<span>{it.label}</span>{it.checked ? <small>On</small> : it.hint && !(touchFirst() && it.hint.length === 1) /* a key */ ? <small>{it.hint}</small> : null}
          </button>
        )))}
      </div>
    </div>, document.body);
}
