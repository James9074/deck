// The installed app: the browser's offer to install it, the worker with the page for when the deck cannot be reached (public/sw.js), and
// what a shortcut or another app's Share opened it with.

import { create } from 'zustand';
import { openPalette, openSpawn, useOverlay } from '../app/overlays.ts';
import { leave } from '../dialogs/leave.ts';

interface Offer extends Event { prompt(): Promise<unknown> }
let held: Offer | null = null;
export const useInstall = create<{ offer: boolean }>(() => ({ offer: false }));
export function installApp(): void {
  const o = held;
  held = null;
  useInstall.setState({ offer: false }); // good for one answer
  void o?.prompt().catch(() => { /* the browser changed its mind */ });
}

/* ----------------------------------------------------------- what it is opened with */

export interface Launch { open: 'new' | 'find'; text?: string }
const SHARED = ['share_title', 'share_text', 'share_url'] as const, MOST = 20_000;
/** From an address. What another app shared counts only where one can share to it. */
export function launchOf(search: string, standalone: boolean): Launch | null {
  const q = new URLSearchParams(search), open = q.get('open');
  if (standalone && SHARED.some(k => q.has(k))) {
    const words: string[] = [];
    for (const k of SHARED) { const v = q.get(k)?.trim(); if (v && !words.some(w => w.includes(v))) words.push(v); }
    return { open: 'new', text: words.join('\n').slice(0, MOST) };
  }
  return open === 'new' || open === 'find' ? { open } : null;
}

const KEY = 'deck.launch.v1';
const keep = (l: Launch): void => { try { sessionStorage.setItem(KEY, JSON.stringify(l)); } catch { /* private window */ } };
const standalone = (): boolean => !matchMedia('(display-mode: browser)').matches;
let opened = '', ready = false;

/** Out of the address, so that a reload does not do it again. It waits in this tab until someone is signed in. */
export function takeLaunch(): void {
  opened = location.href;
  if (!location.search) return;
  const l = launchOf(location.search, standalone());
  if (l) keep(l);
  history.replaceState(history.state, '', location.pathname + location.hash);
}
/** Once the deck is on screen. */
export function runLaunch(): () => void {
  ready = true;
  let l: Launch | null = null;
  try { l = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Launch | null; sessionStorage.removeItem(KEY); } catch { /* the same */ }
  if (l) go(l);
  return () => { ready = false; };
}
function go(l: Launch): void {
  if (l.open === 'find') { openPalette(); return; }
  if (!l.text) { openSpawn(); return; }
  openSpawn({ prompt: l.text }); // what was being written stays
}

type Launches = { setConsumer(f: (p: { targetURL?: string }) => void): void };
export function installPwa(): void {
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); held = e as Offer; useInstall.setState({ offer: true }); });
  addEventListener('appinstalled', () => { held = null; useInstall.setState({ offer: false }); });
  // opened again while it is open: the window that is there comes to the front, and is told
  (window as { launchQueue?: Launches }).launchQueue?.setConsumer(p => {
    if (!p.targetURL || p.targetURL === opened) { opened = ''; return; } // the address it was loaded from
    const l = launchOf(new URL(p.targetURL).search, true);
    if (!l) return;
    if (!ready) keep(l); else if (useOverlay.getState().at) leave(() => void go(l)); else void go(l);
  });
  if (import.meta.env.PROD && isSecureContext && 'serviceWorker' in navigator) addEventListener('load', () => { void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => { /* not allowed here: nothing depends on it */ }); });
}
