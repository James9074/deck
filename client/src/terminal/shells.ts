// The shell sheet's state, and everything that can be done to a shell. Shells live on their hosts; only what is on screen is kept here.

import { create } from 'zustand';
import type { ShellInfo } from '@shared/types.ts';
import { focusedPlace } from '../app/overlays.ts';
import { api } from '../lib/api.ts';
import * as L from '../lib/layout.ts';
import { termSize, unit } from '../lib/prefs.ts';
import { hostOf, isPhone, roomIn, useDeck, type DeckState } from '../lib/store.ts';
import { dropScreen, screenKey } from './screens.ts';

export interface OpenShell {
  host?: string;
  cwd?: string;
  command?: string; // put at the prompt, not run
  run?: boolean; // press Enter too. Only for a command the person has just written themselves, or pressed a button for
}

interface Sheet {
  open: boolean;
  share: number | null; // of the work area's height; null: the default
  active: string | null; // `${host}/${id}`
  starting: number;
  error: { text: string; again: OpenShell } | null;
  closing: Record<string, true>;
  typed: Record<string, { text: string; run: boolean }>; // waiting for a prompt to be typed at
  focus: number; // goes up when the terminal should take focus
  quiet: boolean; // leave focus where it is: after a reload, and while moving along the tabs
}

const KEY = 'deck.shell.v1';
function load(): Pick<Sheet, 'open' | 'share' | 'active'> {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    return { open: o.open === true, share: typeof o.share === 'number' && o.share > 0 && o.share <= 1 ? o.share : null, active: typeof o.active === 'string' ? o.active : null };
  } catch { return { open: false, share: null, active: null }; }
}

export const useSheet = create<Sheet>(() => ({ ...load(), starting: 0, error: null, closing: {}, typed: {}, focus: 0, quiet: true }));
useSheet.subscribe(({ open, share, active }) => { try { localStorage.setItem(KEY, JSON.stringify({ open, share, active })); } catch { /* private window */ } });

export const shellKey = (host: string, id: string): string => `${host}/${id}`;

/* ------------------------------------------------------------ what is there */

export interface ShellTab { key: string; host: string; hostName: string; shell: ShellInfo }

/** Every shell on every host, oldest first, except those that have a pane of their own in this layout. */
export function sheetTabs(s: DeckState, closing: Record<string, true>): ShellTab[] {
  const inPane = new Set(L.leaves(s.layout()).map(l => (l.content?.type === 'shell' ? shellKey(l.content.host, l.content.id) : '')));
  return s.hosts
    .flatMap(h => h.shells.map(shell => ({ key: shellKey(h.id, shell.id), host: h.id, hostName: h.name, shell })))
    .filter(t => !inPane.has(t.key) && !closing[t.key])
    .sort((a, b) => a.shell.startedAt - b.shell.startedAt || (a.key < b.key ? -1 : 1));
}

/* ----------------------------------------------------------- open and close */

let back: HTMLElement | null = null;
function show(): void {
  if (useSheet.getState().open) { useSheet.setState({ quiet: false }); return; }
  back = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null);
  useSheet.setState({ open: true, quiet: false });
}

/** Opens the sheet. With a folder, a shell there: one that already sits in it, or a new one. With a command, always a new one. */
export function openShellSheet(o: OpenShell = {}): void {
  show();
  const s = useDeck.getState(), { closing } = useSheet.getState(), tabs = sheetTabs(s, closing);
  const place = o.host ?? o.cwd ? { host: o.host ?? focusedPlace()?.host, cwd: o.cwd } : null;
  if (!o.command) {
    const alive = tabs.filter(t => t.shell.alive);
    const there = place ? (place.cwd ? alive.filter(t => t.host === place.host && t.shell.cwd === place.cwd) : []) : tabs;
    const pick = there.find(t => t.key === useSheet.getState().active) ?? there.at(-1);
    if (pick) { useSheet.setState(x => ({ active: pick.key, focus: x.focus + 1 })); return; }
  }
  void startShell(place ? { ...o, host: place.host } : { ...(focusedPlace() ?? {}), ...o });
}

export function closeShellSheet(): void {
  if (!useSheet.getState().open) return;
  if (typeof history !== 'undefined' && history.state?.deckShell) { history.back(); return; } // popstate closes it
  hideShellSheet();
}
/** When it has really gone: closing is a history move. */
export async function closed(): Promise<void> { for (let i = 0; i < 20 && useSheet.getState().open; i++) await new Promise(f => setTimeout(f, 50)); }
export function hideShellSheet(): void {
  useSheet.setState({ open: false });
  const b = back;
  back = null;
  if (b?.isConnected && b !== document.body) b.focus({ preventScroll: true });
}

/** A new shell in which a command runs. Its key. */
export async function runInSheet(o: OpenShell & { host: string; command: string }): Promise<string | null> { show(); return startShell({ ...o, run: true }); }
export function showShell(key: string): void { show(); useSheet.setState(x => ({ active: key, focus: x.focus + 1 })); }

/** Where a first shell would start: the folder of whatever is focused. */
export function toggleShellSheet(place: Pick<OpenShell, 'host' | 'cwd'> = {}): void {
  if (useSheet.getState().open) { closeShellSheet(); return; }
  show();
  const tabs = sheetTabs(useDeck.getState(), useSheet.getState().closing);
  if (tabs.length) useSheet.setState(s => ({ active: tabs.some(t => t.key === s.active) ? s.active : tabs.at(-1)!.key, focus: s.focus + 1 }));
  else if (useDeck.getState().hosts.some(h => h.loaded)) void startShell(place.host ? place : focusedPlace() ?? {});
}

/* --------------------------------------------------------------- one shell */

const cell = { w: 0.6, h: 1.32 }; // of the type's size
function guess(): { cols: number; rows: number } {
  const { w, h } = useDeck.getState().area, t = termSize(), u = unit();
  return { cols: Math.min(400, Math.max(20, Math.floor((w - 40 * u) / (cell.w * t)))), rows: Math.min(200, Math.max(5, Math.floor((h * 0.4 - 60 * u) / (cell.h * t)))) };
}

async function makeShell(host: string, cwd?: string): Promise<ShellInfo> {
  const sh = await api.createShell(host, { cwd, ...guess() });
  const h = hostOf(useDeck.getState(), host);
  // the list follows over the socket; the tab should not wait for it
  if (h && !h.shells.some(x => x.id === sh.id)) useDeck.getState().patchHost(host, { shells: [...h.shells, sh] });
  return sh;
}

let pending = '';
export async function startShell(o: OpenShell): Promise<string | null> {
  const host = o.host ?? focusedPlace()?.host;
  if (!host) return null;
  const same = JSON.stringify([host, o.cwd, o.command]);
  if (pending === same) return null; // a double click is one shell
  pending = same;
  useSheet.setState(s => ({ starting: s.starting + 1, error: null }));
  try {
    const sh = await makeShell(host, o.cwd), key = shellKey(host, sh.id);
    useSheet.setState(s => ({ active: key, quiet: false, focus: s.focus + 1, typed: o.command ? { ...s.typed, [key]: { text: o.command, run: !!o.run } } : s.typed }));
    return key;
  } catch (e) {
    useSheet.setState({ error: { text: (e as Error).message, again: { ...o, host } } });
    return null;
  } finally {
    pending = '';
    useSheet.setState(s => ({ starting: s.starting - 1 }));
  }
}

/** Text that was to be typed at a new shell's prompt. Kept until it has been. */
export const typedFor = (key: string): { text: string; run: boolean } | undefined => useSheet.getState().typed[key];
export function typedDone(key: string): void { useSheet.setState(s => { const { [key]: _done, ...typed } = s.typed; return { typed }; }); }

/** Ends the shell. Nothing is asked: what runs in it ends with it. */
export async function closeShell(host: string, id: string): Promise<boolean> {
  const key = shellKey(host, id), s = useDeck.getState(), st = useSheet.getState();
  const tabs = sheetTabs(s, st.closing), i = tabs.findIndex(t => t.key === key), next = tabs[i + 1] ?? tabs[i - 1];
  useSheet.setState(x => ({ closing: { ...x.closing, [key]: true }, active: x.active === key ? next?.key ?? null : x.active, focus: x.active === key && next ? x.focus + 1 : x.focus }));
  if (st.open && i >= 0 && !next) closeShellSheet();
  const reopen = () => useSheet.setState(x => { const { [key]: _gone, ...closing } = x.closing; return { closing }; });
  try {
    await api.killShell(host, id);
    dropScreen(screenKey('shell', host, id));
    const h = hostOf(useDeck.getState(), host);
    if (h) useDeck.getState().patchHost(host, { shells: h.shells.filter(x => x.id !== id) });
    setTimeout(reopen, 5000); // by then the host's own list no longer has it
    return true;
  } catch (e) {
    reopen();
    useDeck.getState().notify({ tone: 'bad', text: (e as Error).message });
    return false;
  }
}

/** A new shell in the same folder, in place of one that ended. Returns its key. */
export async function restartShell(host: string, old: ShellInfo): Promise<ShellInfo | null> {
  try {
    const sh = await makeShell(host, old.cwd), was = useSheet.getState().active === shellKey(host, old.id);
    void closeShell(host, old.id);
    if (was) useSheet.setState(s => ({ active: shellKey(host, sh.id), focus: s.focus + 1 }));
    return sh;
  } catch (e) {
    useDeck.getState().notify({ tone: 'bad', text: (e as Error).message });
    return null;
  }
}

/** True when a pane for it would fit. An empty focused pane always does. */
export function roomForPane(s: DeckState): boolean {
  return !isPhone() && (!s.focused().content || !!roomIn(s, 'col'));
}

/** Moves a shell out of the sheet and into the layout. */
export function shellToPane(host: string, id: string): void {
  const s = useDeck.getState();
  if (!roomForPane(s)) { s.notify({ tone: 'info', text: 'No room for another pane' }); return; }
  back = null;
  closeShellSheet();
  s.open({ type: 'shell', host, id }, 'below');
}
