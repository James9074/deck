// Dropping files on the pane, and room for the box in a short pane.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { chatUnit, onSizes, unit } from '../lib/prefs.ts';
import { GRACE_MS, hostOf, isHere, useDeck } from '../lib/store.ts';

const hasFiles = (e: DragEvent): boolean => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');

// a file dropped beside a pane must not make the browser leave the deck
if (typeof window !== 'undefined') {
  addEventListener('dragover', e => { if (!e.defaultPrevented && hasFiles(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'none'; } });
  addEventListener('drop', e => { if (!e.defaultPrevented && hasFiles(e)) e.preventDefault(); });
}

/** Files dropped anywhere on the pane that holds `ref`. Returns the pane while something hangs over it. */
export function useFileDrop(ref: RefObject<HTMLElement | null>, on: boolean, take: (files: File[], folders: string[]) => void): HTMLElement | null {
  const [over, setOver] = useState<HTMLElement | null>(null);
  const cb = useRef(take); cb.current = take;
  useEffect(() => {
    const pane = ref.current?.closest<HTMLElement>('.pane') ?? ref.current?.parentElement;
    if (!pane || !on) { setOver(null); return; }
    let depth = 0, quiet: ReturnType<typeof setTimeout> | undefined;
    const mine = (e: DragEvent): boolean => hasFiles(e) && !!ref.current?.getClientRects().length; // hidden behind a terminal: not ours
    const clear = () => { depth = 0; clearTimeout(quiet); setOver(null); };
    const enter = (e: DragEvent) => { if (!mine(e)) return; e.preventDefault(); depth++; setOver(pane); };
    const move = (e: DragEvent) => {
      if (!mine(e)) return;
      e.preventDefault(); e.dataTransfer!.dropEffect = 'copy';
      clearTimeout(quiet); quiet = setTimeout(clear, 1200); // some browsers never say that the drag left the window
    };
    const leave = (e: DragEvent) => { if (hasFiles(e) && --depth <= 0) clear(); };
    const drop = (e: DragEvent) => {
      if (!mine(e)) { clear(); return; }
      e.preventDefault(); clear();
      const files: File[] = [], folders: string[] = [];
      for (const it of e.dataTransfer!.items) {
        if (it.kind !== 'file') continue;
        const dir = it.webkitGetAsEntry?.()?.isDirectory, f = it.getAsFile();
        if (f) { if (dir) folders.push(f.name); else files.push(f); }
      }
      cb.current(files, folders);
    };
    pane.addEventListener('dragenter', enter); pane.addEventListener('dragover', move); pane.addEventListener('dragleave', leave); pane.addEventListener('drop', drop);
    return () => { clearTimeout(quiet); pane.removeEventListener('dragenter', enter); pane.removeEventListener('dragover', move); pane.removeEventListener('dragleave', leave); pane.removeEventListener('drop', drop); };
  }, [ref, on]);
  return over;
}

/** The field grows to 160 px, less in a short pane, so the conversation never disappears behind it. */
export function useRoom(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current, pane = el?.closest<HTMLElement>('.pane') ?? el?.parentElement;
    if (!el || !pane || typeof ResizeObserver === 'undefined') return;
    const set = () => {
      const h = pane.clientHeight, field = el.querySelector<HTMLElement>('.cf'), u = unit(), t = chatUnit();
      if (!h) return;
      const strip = el.parentElement?.querySelector<HTMLElement>(':scope > .tl')?.offsetHeight ?? 0;
      const room = h - (62 + 40) * u - Math.min(strip, 50 * u), other = el.offsetHeight - (field?.offsetHeight ?? 0); // header, a strip of the conversation, and the line of the list
      el.style.setProperty('--field-max', `${Math.round(Math.max(28 * t, Math.min(160 * t, room - other)))}px`);
      el.style.setProperty('--comp-max', `${Math.round(Math.max(120 * u, h - (62 + 20) * u))}px`);
      el.style.setProperty('--menu-max', `${Math.round(Math.max(84 * u, Math.min(264 * u, h - el.offsetHeight - 20 * u)))}px`);
    };
    set();
    const ro = new ResizeObserver(set);
    ro.observe(pane); ro.observe(el);
    const mo = new MutationObserver(set); // the list comes and goes
    if (el.parentElement) mo.observe(el.parentElement, { childList: true });
    const off = onSizes(set);
    return () => { ro.disconnect(); mo.disconnect(); off(); };
  }, [ref]);
}

/** Whether the host can be reached, and for how long it has not been. */
export function useOnline(host: string): { online: boolean; downMs: number } {
  const online = useDeck(s => { const h = hostOf(s, host); return !!h && isHere(h); });
  const since = useDeck(s => hostOf(s, host)?.link.since ?? 0);
  const status = useDeck(s => hostOf(s, host)?.info?.status);
  const asleep = status === 'offline' || status === 'unauthorized';
  const [, tick] = useState(0);
  const left = online || asleep ? 0 : since + GRACE_MS - Date.now();
  useEffect(() => { if (left <= 0) return; const t = setTimeout(() => tick(n => n + 1), left + 20); return () => clearTimeout(t); }, [left > 0, since]);
  return { online, downMs: online ? 0 : asleep ? Infinity : Date.now() - since };
}
