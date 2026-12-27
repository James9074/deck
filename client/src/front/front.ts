// The front page: one field for whatever is to be done. What is asked there is a session of its own, on the first machine that is online, and only this page
// lists it until somebody makes it a session like the rest. It is a tab with one pane: empty, with the field in its place, or with one of them.

import { create } from 'zustand';
import type { SessionSummary } from '@shared/types.ts';
import type { Draft } from '../lib/drafts.ts';
import * as L from '../lib/layout.ts';
import { hostOf, isArchived, isAway, isHere, isPhone, isUnread, sessionOf, setArchived, setKept, useDeck, type DeckState, type HostEntry, type Tab } from '../lib/store.ts';

/** Asked, and its session is not there yet. */
export interface Starting { id: string; host: string; text: string; at: number; said: Pick<Draft, 'text' | 'attachments'>; error?: string }
interface FrontState {
  page: 'home' | 'earlier';
  starting: Starting[]; showing: string; // the one of them that is on the page
  typing: boolean; // on a phone: the field is at the top, over everything
  from: Tab; // where one came from
  left: number; // when one went elsewhere
}
const LEFT = 'deck.front.left', STAYS_MS = 30 * 60_000;
const leftAt = (): number => { try { return Number(localStorage.getItem(LEFT)) || 0; } catch { return 0; } };
export const useFront = create<FrontState>(() => ({ page: 'home', starting: [], showing: '', typing: false, from: 'all', left: leftAt() }));

/** The machine it is done on. */
export const askHost = (hosts: readonly HostEntry[]): string => (hosts.find(isHere) ?? hosts[0])?.id ?? '';

/* --------------------------------------------------------------- what was asked */

export const isKept = (x: SessionSummary): boolean => !!x.quick?.kept;
/** It stays away, even when it asks something. */
const cleared = (x: SessionSummary): boolean => (isKept(x) ? isArchived(x) : x.archivedAt !== undefined);
/** The newest first. With those that are sessions now, without what was cleared. */
export const asksIn = (hosts: readonly HostEntry[]): SessionSummary[] => hosts.flatMap(h => h.sessions).filter(x => x.quick && !cleared(x)).sort((a, b) => b.quick!.at - a.quick!.at);
type Read = Pick<DeckState, 'seen' | 'opened'>;
/** It is done with it, and nobody has looked. */
export const isFresh = (d: Read, x: SessionSummary, now: number): boolean => x.state !== 'needs' && isUnread(d, x, now);

/** What the page itself shows: what waits for a person, then what was answered, then what is being worked on. */
export function waitingOf(d: Read & Pick<DeckState, 'hosts'>, now: number): SessionSummary[] {
  const rank = (x: SessionSummary): number => (x.state === 'needs' ? 0 : isFresh(d, x, now) ? 1 : x.state === 'working' ? 2 : 3);
  return asksIn(d.hosts).filter(x => !isKept(x) && rank(x) < 3).sort((a, b) => rank(a) - rank(b) || b.quick!.at - a.quick!.at);
}
/** For the mark on its tab. Nobody can answer on a server that is away. */
export function frontMark(d: Read & Pick<DeckState, 'hosts'>, now: number): { needs: number; fresh: number; working: boolean } {
  const all = d.hosts.filter(h => !isAway(h)).flatMap(h => h.sessions).filter(x => x.quick && !isKept(x) && !cleared(x));
  return { needs: all.filter(x => x.state === 'needs').length, fresh: all.filter(x => isFresh(d, x, now)).length, working: all.some(x => x.state === 'working') };
}

/* ------------------------------------------------------------- there and back */

const emptied = (s: DeckState): Record<string, L.Node> => { const n = s.layouts.front; return n && L.leaves(n).some(l => l.content) ? { ...s.layouts, front: L.leaf(null, L.leaves(n)[0]!.id) } : s.layouts; };
/** To its field. */
export function goFront(): void {
  const s = useDeck.getState();
  useFront.setState({ page: 'home', showing: '', typing: false, ...(s.tab === 'front' ? {} : { from: s.tab }) });
  useDeck.setState({ tab: 'front', view: 'list', zen: false, layouts: emptied(s) });
  if (s.tab === 'front') document.querySelector<HTMLElement>("#front[data-at='home'] textarea")?.focus({ preventScroll: true });
}
const inTime = (): boolean => { const ago = Date.now() - useFront.getState().left; return ago >= 0 && ago < STAYS_MS; };
/** To it as it was left, for half an hour. After that, and for whoever is there already, to its field. On a phone Back has led through the field anyway. */
export function toFront(): void {
  const s = useDeck.getState(), f = useFront.getState(), c = s.layouts.front && L.leaves(s.layouts.front)[0]!.content;
  const x = c && 'sid' in c ? sessionOf(s, c.host, c.sid) : undefined, gone = x ? isKept(x) || cleared(x) : !!c && !!hostOf(s, c.host)?.loaded;
  const starts = f.starting.some(y => y.id === f.showing);
  if (s.tab === 'front' || isPhone() || !inTime() || !(starts || (c && !gone))) { goFront(); return; }
  useFront.setState({ typing: false, from: s.tab });
  useDeck.setState({ tab: 'front', view: starts ? 'list' : 'pane', zen: false });
}
/** The deck is opened: what was on it longer ago is not any more. */
export function dropOld(): void { if (!inTime()) useDeck.setState(s => ({ layouts: emptied(s) })); }
const noteLeft = (): void => { const left = Date.now(); useFront.setState({ left }); try { localStorage.setItem(LEFT, String(left)); } catch { /* until it is loaded again */ } };
export function leaveFront(): void {
  const s = useDeck.getState(), { from } = useFront.getState();
  s.setTab(from !== 'front' && s.hosts.some(h => h.id === from) ? from : 'all');
}
export const toggleFront = (): void => { if (useDeck.getState().tab === 'front') leaveFront(); else toFront(); };
/** One step back: to the field, and from there to where one was. */
export function frontBack(): void {
  const s = useDeck.getState(), f = useFront.getState();
  if (f.showing || f.page !== 'home' || s.focused().content) goFront(); else leaveFront();
}
export const openAsk = (x: Pick<SessionSummary, 'host' | 'sid'>): void => { useFront.setState({ showing: '', typing: false }); useDeck.getState().open({ type: 'chat', host: x.host, sid: x.sid }); };
/** It has started, and one is elsewhere by now: it is on the page when one comes back. */
export function layAsk(x: Pick<SessionSummary, 'host' | 'sid'>): void {
  useFront.setState({ showing: '' });
  useDeck.setState(s => ({ layouts: { ...s.layouts, front: L.leaf({ type: 'chat', host: x.host, sid: x.sid }, s.layouts.front && L.leaves(s.layouts.front)[0]!.id) } }));
}

/** It is a session like the rest now, and opens as one. */
export function keepAsk(x: SessionSummary): void {
  void setKept(x, true);
  useDeck.setState(s => ({ layouts: emptied(s) }));
  useDeck.getState().open({ type: 'chat', host: x.host, sid: x.sid });
}
export function clearAsk(x: SessionSummary): void {
  const s = useDeck.getState(), c = s.focused().content, here = s.tab === 'front' && c?.type === 'chat' && c.host === x.host && c.sid === x.sid && !(isPhone() && s.view === 'list');
  void setArchived(x, true, true);
  if (here) goFront();
  s.notify({ id: `ask-${x.sid}`, tone: 'info', text: 'Cleared', action: { label: 'Undo', run: () => { void setArchived(x, false, true); if (here) openAsk(x); } } });
}

/* --------------------------------------------------- it is done, or it asks something */

const SHOWN = 60, short = (t: string): string => { const l = t.trim().replace(/\s+/g, ' '); return l.length > SHOWN ? `${l.slice(0, SHOWN - 1).trimEnd()}…` : l; };
/** Those that came to something between one list and the next. A machine that has only just been heard from does not count. */
export function newsIn(before: readonly HostEntry[], after: readonly HostEntry[]): { x: SessionSummary; what: 'needs' | 'done' | 'failed' }[] {
  const out: ReturnType<typeof newsIn> = [];
  for (const h of after) {
    const was = before.find(b => b.id === h.id);
    if (!was?.loaded || was.sessions === h.sessions) continue;
    for (const x of h.sessions) {
      if (!x.quick || isKept(x) || x.archivedAt !== undefined) continue;
      const p = was.sessions.find(y => y.sid === x.sid)?.state;
      if (!p || p === x.state) continue;
      if (x.state === 'needs') out.push({ x, what: 'needs' });
      else if (p === 'working' && x.state !== 'stopped') out.push({ x, what: x.state === 'failed' ? 'failed' : 'done' });
    }
  }
  return out;
}
const SAYS = { needs: 'Needs you', done: 'Answered', failed: 'Failed' } as const;
/** Whoever is elsewhere in the deck is told. The page itself shows it. */
export function installFront(): () => void {
  const hid = (): void => { if (document.visibilityState === 'hidden' && useDeck.getState().tab === 'front') noteLeft(); }; // perhaps for good
  globalThis.document?.addEventListener?.('visibilitychange', hid);
  const off = useDeck.subscribe((s, was) => {
    if (was.tab === 'front' && s.tab !== 'front') noteLeft();
    if (s.hosts === was.hosts) return;
    const c = s.focused().content, small = isPhone() && s.view === 'pane';
    for (const { x, what } of newsIn(was.hosts, s.hosts)) {
      if (s.tab === 'front' && (!small || (c?.type === 'chat' && c.host === x.host && c.sid === x.sid))) continue;
      s.notify({ id: `ask-${x.sid}`, tone: what === 'failed' ? 'bad' : 'info', text: `${SAYS[what]}: ${short(x.quick!.text)}`, action: { label: 'Open', run: () => openAsk(x) } });
    }
  });
  return () => { off(); globalThis.document?.removeEventListener?.('visibilitychange', hid); };
}
