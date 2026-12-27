// What is open on top of the panes. One overlay at a time; opening another replaces it.
import { create } from 'zustand';
import type { MediaRef } from '@shared/types.ts';
import { leaves } from '../lib/layout.ts';
import { homeHost, sessionsFor, useDeck } from '../lib/store.ts';

export type Overlay =
  | { k: 'spawn'; host?: string; cwd?: string; prompt?: string; carry?: File[] }
  | { k: 'host'; host?: string }
  | { k: 'palette'; within?: { host: string; sid: string } /* only that conversation */ }
  | { k: 'keys' }
  | { k: 'settings'; at?: string /* section; none: the list on a narrow screen, else the first */ }
  | { k: 'files'; host: string; path: string }
  | { k: 'lightbox'; host: string; items: MediaRef[]; index: number }
  | { k: 'usage' }
  | { k: 'downloads' } // what Claude sent, in every session
  | { k: 'sent'; host: string; sid: string } // what was sent in a session
  | { k: 'move'; host: string; sid: string; to?: string } // a session to another machine
  | { k: 'archive'; host: string; sid: string } // or back from there
  | { k: 'add'; host?: string } // a server, on a hub; host: one that is here already joins again
  | { k: 'remove'; host: string };

export const useOverlay = create<{ at: Overlay | null; back: HTMLElement | null }>(() => ({ at: null, back: null }));
export const openOverlay = (o: Overlay): void => useOverlay.setState(s => ({ at: o, back: s.at ? s.back : (document.activeElement as HTMLElement | null) }));
export const closeOverlay = (): void => { const b = useOverlay.getState().back; useOverlay.setState({ at: null, back: null }); if (b?.isConnected) b.focus({ preventScroll: true }); };

const tabHost = (): string | undefined => { const { tab } = useDeck.getState(); return tab !== 'all' && tab !== 'front' ? tab : undefined; };
const here = (): string | undefined => tabHost() ?? homeHost(useDeck.getState());
/** With all servers in view it starts on none in particular, whatever is in focus: the dialog picks one (startOn). */
export const openSpawn = (o: { host?: string; cwd?: string; prompt?: string; carry?: File[] } = {}): void => openOverlay(useDeck.getState().hosts.length ? { k: 'spawn', host: o.host ?? tabHost(), cwd: o.cwd, prompt: o.prompt, ...(o.carry ? { carry: o.carry } : {}) } : { k: 'add' });
export const openAdd = (): void => openOverlay({ k: 'add' });
export const openJoin = (host: string): void => openOverlay({ k: 'add', host });
export const openRemove = (host: string): void => openOverlay({ k: 'remove', host });
export const openHost = (host?: string): void => openOverlay({ k: 'host', host });
export const openUsage = (): void => openOverlay({ k: 'usage' });
export const openDownloads = (): void => openOverlay({ k: 'downloads' });
export const openSent = (host: string, sid: string): void => openOverlay({ k: 'sent', host, sid });
export const openArchive = (host: string, sid: string): void => openOverlay({ k: 'archive', host, sid });
export const openPalette = (): void => openOverlay({ k: 'palette' });
export const openFindIn = (host: string, sid: string): void => openOverlay({ k: 'palette', within: { host, sid } });
/** A section of this browser, or `host:` and the id of a server. */
export const openSettings = (at?: string): void => openOverlay({ k: 'settings', at });
export const openLightbox = (host: string, items: MediaRef[], index: number): void => openOverlay({ k: 'lightbox', host, items, index });

/** The folder of whatever is focused, so shells and files open where the person is looking. */
export function focusedPlace(): { host: string; cwd: string } | null {
  const s = useDeck.getState(), c = s.focused().content;
  const host = c?.host ?? here();
  if (!host) return null;
  const h = s.hosts.find(x => x.id === host);
  const sess = c && 'sid' in c ? h?.sessions.find(x => x.sid === c.sid) : undefined;
  const shell = c?.type === 'shell' ? h?.shells.find(x => x.id === c.id) : undefined;
  return { host, cwd: sess?.cwd ?? shell?.cwd ?? (c?.type === 'file' ? c.path.replace(/\/[^/]*$/, '') : undefined) ?? h?.info?.home ?? '~' };
}
export function openFiles(): void { const p = focusedPlace(); if (p) openOverlay({ k: 'files', host: p.host, path: p.cwd }); }

/** The shell sheet is loaded on first use. */
export function openShell(o: { host?: string; cwd?: string; command?: string } = {}): void { const p = focusedPlace(); void import('../terminal/ShellSheet.tsx').then(m => m.openShellSheet({ host: o.host ?? p?.host, cwd: o.cwd ?? (o.host && o.host !== p?.host ? undefined : p?.cwd), command: o.command })); }
export function toggleShell(): void { const p = focusedPlace(); void import('../terminal/ShellSheet.tsx').then(m => m.toggleShellSheet({ host: p?.host, cwd: p?.cwd })); }

/** Split: the most recent session that is not already open, beside this one. */
export function splitNext(): void {
  const s = useDeck.getState(), open = new Set(leaves(s.layout()).map(l => (l.content && 'sid' in l.content ? l.content.sid : '')));
  const next = sessionsFor(s, s.tab).find(x => !open.has(x.sid));
  if (!next) return;
  const before = leaves(s.layout()).length;
  s.open({ type: 'chat', host: next.host, sid: next.sid }, 'beside');
  if (leaves(useDeck.getState().layout()).length === before) s.notify({ tone: 'info', text: 'No room for another pane' });
}
