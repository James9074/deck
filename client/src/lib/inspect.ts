// The Inspector: one panel, as deep as there is detail. Opening from the chat starts a trail; opening inside adds a crumb; Back drops one.
//
// Every open is a browser history entry and a URL. Each entry carries a mark: how many Inspector entries sit under it (`depth`), and how
// many of those are exactly its own parents (`chain`). With that, Back, a crumb and Close are real history moves, so browser Back, the
// phone's back gesture, Esc and the Back button can never disagree, and Close leaves no trail of dead entries behind.

import { create } from 'zustand';
import { unit } from './prefs.ts';
import * as L from './layout.ts';
import { address, currentId, setInspectorPart, stamp } from './nav.ts';
import { isPhone, useDeck } from './store.ts';

export type InspectTab = 'summary' | 'turns' | 'steps' | 'agents' | 'changes' | 'images' | 'todo' | 'files' | 'log';
export const TAB_ORDER: readonly InspectTab[] = ['summary', 'turns', 'steps', 'agents', 'changes', 'images', 'todo', 'files', 'log'];

export type Target =
  | { k: 'session'; tab?: InspectTab }
  | { k: 'turn'; id: string; tab?: InspectTab } // id of the user item that starts it
  | { k: 'steps'; ids: string[]; agentId?: string } // an activity group
  | { k: 'step'; id: string; agentId?: string }
  | { k: 'command'; id: string; agentId?: string } // the person's ! command
  | { k: 'agent'; agentId: string; tab?: InspectTab }
  | { k: 'agents'; ids?: string[]; filter?: 'failed' }
  | { k: 'workflow'; workflowId: string; tab?: InspectTab; phase?: string; filter?: 'failed' | 'running' | 'done' }
  | { k: 'changes'; agentId?: string; workflowId?: string }
  | { k: 'file'; path: string; tab?: 'diff' | 'file' }
  | { k: 'images'; agentId?: string; workflowId?: string }
  | { k: 'files'; path?: string }
  | { k: 'model' }
  | { k: 'prompt' };

export interface Trail { leafId: string; host: string; sid: string; trail: Target[] }

interface State { at: Trail | null; last: Trail | null /* what `i` reopens */ }
export const useInspector = create<State>(() => ({ at: null, last: null }));

/** What opened the Inspector, so closing can give focus back, and how many times it has been opened. */
export const opener: { el: HTMLElement | null; n: number } = { el: null, n: 0 };
function noteOpener(): void {
  opener.n++;
  const el = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null);
  if (!el?.closest?.('[data-inspector]')) opener.el = el;
}

/* --------------------------------------------------------------- identity */

const canon = (t: Target): string => { const o = t as unknown as Record<string, unknown>; return JSON.stringify(Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => [k, o[k]])); };
export const same = (a: Target, b: Target): boolean => canon(a) === canon(b);
/** The thing itself, whatever tab or filter it is showing. */
export function idOf(t: Target): string {
  const { tab: _t, filter: _f, phase: _p, ...rest } = t as Target & { tab?: string; filter?: string; phase?: string };
  return canon(rest as Target);
}
const plain = (t: Target): boolean => !('tab' in t && t.tab) && !('filter' in t && t.filter) && !('phase' in t && t.phase);
const sameTrail = (a: Trail | null, b: Trail | null): boolean =>
  a === b || (!!a && !!b && a.leafId === b.leafId && a.host === b.host && a.sid === b.sid && a.trail.length === b.trail.length && a.trail.every((t, i) => same(t, b.trail[i]!)));

/* ---------------------------------------------------------------- history */

interface Mark { depth: number; chain: number }
const NONE: Mark = { depth: 0, chain: 0 };
const hist = (): History | null => (typeof history === 'undefined' ? null : history);
function markOf(state: unknown): Mark | null {
  const s = state as { deckInspect?: unknown; depth?: unknown; chain?: unknown } | null;
  if (!s || s.deckInspect !== true) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
  return { depth: n(s.depth), chain: n(s.chain) };
}
const mark = (): Mark => markOf(hist()?.state) ?? NONE;

function write(how: 'push' | 'replace', at: Trail | null, m: Mark): void {
  const h = hist();
  if (!h) return;
  // closing in place keeps whatever state the entry had, such as the phone's pane marker
  const state = at ? { deckInspect: true, ...m } : markOf(h.state) ? null : h.state;
  try { if (how === 'push') h.pushState(stamp(state), '', url(at)); else h.replaceState(stamp(state), '', url(at)); } catch { /* Safari limits how often; the panel still works */ }
}
function commit(how: 'push' | 'replace', at: Trail | null, m: Mark): void {
  write(how, at, m);
  ours = true;
  useInspector.setState(s => ({ at, last: at ?? s.at ?? s.last }));
  ours = false;
}
let ours = false; // this module is changing the state, so the address is already right

// history.go answers later, with a popstate. Anything asked for meanwhile waits its turn, so two quick Esc never run past the start.
let moving = false, expects: ((at: Trail | null) => boolean) | null = null, instead = () => {};
let timer: ReturnType<typeof setTimeout> | undefined;
const waiting: (() => void)[] = [];
const later = (fn: () => void): void => { if (moving) waiting.push(fn); else fn(); };
function settle(): void {
  clearTimeout(timer);
  moving = false; expects = null;
  while (!moving && waiting.length) waiting.shift()!();
}
function go(n: number, expect: (at: Trail | null) => boolean, otherwise: () => void): void {
  const h = hist();
  if (!h || typeof h.go !== 'function' || !installed) { otherwise(); return; }
  moving = true; expects = expect; instead = otherwise;
  timer = setTimeout(() => { otherwise(); settle(); }, 700); // no answer: do it in place
  h.go(-n);
}
let installed = false;

/* ---------------------------------------------------------------- opening */

/** From the chat: a new trail. Clicking the thing that is already open closes it. */
export function inspect(leafId: string, host: string, sid: string, t: Target): void {
  later(() => {
    const cur = useInspector.getState().at;
    if (cur && cur.leafId === leafId && cur.host === host && cur.sid === sid && cur.trail.length === 1) {
      const open = cur.trail[0]!;
      if (same(open, t) || (idOf(open) === idOf(t) && plain(t))) { closeInspector(); return; }
      if (idOf(open) === idOf(t)) { inspectReplace(t); return; }
    }
    noteOpener();
    commit('push', { leafId, host, sid, trail: [t] }, { depth: mark().depth + 1, chain: 0 });
  });
}
/** From inside: one level deeper. */
export function inspectDeeper(t: Target): void {
  later(() => {
    const cur = useInspector.getState().at;
    if (!cur) return;
    const m = mark();
    commit('push', { ...cur, trail: [...cur.trail, t] }, { depth: m.depth + 1, chain: m.chain + 1 });
  });
}
/** Same level, another thing: previous/next sibling or another tab. Not a new history entry. */
export function inspectReplace(t: Target): void {
  later(() => {
    const cur = useInspector.getState().at;
    if (cur) commit('replace', { ...cur, trail: [...cur.trail.slice(0, -1), t] }, mark());
  });
}
/** Back to a level of the trail, 0 being the first. */
export function inspectTo(depth: number): void {
  later(() => {
    const cur = useInspector.getState().at;
    if (!cur || depth < 0 || depth >= cur.trail.length - 1) return;
    const n = cur.trail.length - 1 - depth, m = mark();
    const inPlace = () => commit('replace', { ...cur, trail: cur.trail.slice(0, depth + 1) }, { depth: m.depth, chain: 0 });
    if (m.chain >= n) go(n, t => t?.trail.length === depth + 1, inPlace); else inPlace();
  });
}
/** One level up; from the first level, back to the chat. */
export function inspectBack(): void {
  later(() => {
    const cur = useInspector.getState().at;
    if (!cur) return;
    if (cur.trail.length > 1) inspectTo(cur.trail.length - 2); else closeInspector();
  });
}
/** Back to the chat from any depth. `then` runs once the address has settled, so it may open something else. */
export function closeInspector(then?: () => void): void {
  later(() => {
    if (!useInspector.getState().at) { then?.(); return; }
    const m = mark(), inPlace = () => commit('replace', null, NONE);
    if (then) waiting.unshift(then);
    if (m.depth > 0) go(m.depth, t => t === null, inPlace); else inPlace();
    if (!moving) settle();
  });
}
/** `i`: the last thing the Inspector showed. */
export function reopenInspector(): void {
  later(() => {
    const { at, last } = useInspector.getState();
    if (at || !last) return;
    noteOpener();
    commit('push', last, { depth: mark().depth + 1, chain: 0 });
  });
}

/** It belongs to a pane that is not on screen: on another server's tab, or beside the one that is shown alone. It is there again when that is. */
export const offScreen = (at: Trail, s = useDeck.getState()): boolean => !L.findLeaf(s.layout(), at.leafId) || (s.zen && !isPhone() && s.focused().id !== at.leafId);

/* -------------------------------------------------------------- addresses */

const b64 = (s: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s: string): string => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));

/** A filter is never remembered, so it is not part of an address. */
export function encodeTarget(t: Target): string {
  const { filter: _f, phase: _p, ...rest } = t as Target & { filter?: string; phase?: string };
  return b64(JSON.stringify(rest));
}
export function decodeTarget(s: string): Target | null {
  if (s.length > 200_000) return null;
  try { return clean(JSON.parse(unb64(s))); } catch { return null; }
}

/** An address is untrusted: keep the known fields of a known kind, drop the rest. */
function clean(v: unknown): Target | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const str = (k: string): string | undefined => (typeof o[k] === 'string' && o[k] !== '' ? (o[k] as string) : undefined);
  const tab = TAB_ORDER.includes(o.tab as InspectTab) ? { tab: o.tab as InspectTab } : {};
  const agent = str('agentId') ? { agentId: str('agentId')! } : {}, flow = str('workflowId') ? { workflowId: str('workflowId')! } : {};
  const ids = Array.isArray(o.ids) && o.ids.length > 0 && o.ids.every(x => typeof x === 'string') ? (o.ids as string[]) : undefined;
  const id = str('id'), path = str('path');
  switch (o.k) {
    case 'session': return { k: 'session', ...tab };
    case 'turn': return id ? { k: 'turn', id, ...tab } : null;
    case 'steps': return ids ? { k: 'steps', ids, ...agent } : null;
    case 'step': return id ? { k: 'step', id, ...agent } : null;
    case 'command': return id ? { k: 'command', id, ...agent } : null;
    case 'agent': return 'agentId' in agent ? { k: 'agent', agentId: agent.agentId!, ...tab } : null;
    case 'agents': return { k: 'agents', ...(ids ? { ids } : {}) };
    case 'workflow': return 'workflowId' in flow ? { k: 'workflow', workflowId: flow.workflowId!, ...tab } : null;
    case 'changes': return { k: 'changes', ...agent, ...flow };
    case 'images': return { k: 'images', ...agent, ...flow };
    case 'file': return path ? { k: 'file', path, ...(o.tab === 'diff' || o.tab === 'file' ? { tab: o.tab } : {}) } : null;
    case 'files': return { k: 'files', ...(path ? { path } : {}) };
    case 'model': return { k: 'model' };
    case 'prompt': return { k: 'prompt' };
    default: return null;
  }
}

const part = (s: string): string => encodeURIComponent(s).replace(/~/g, '%7E');
function unpart(s: string): string | null { try { return decodeURIComponent(s); } catch { return null; } }

const trailPart = (at: Trail | null): string => (at ? encodeURIComponent([part(at.leafId), part(at.host), part(at.sid), ...at.trail.map(encodeTarget)].join('~')) : '');
setInspectorPart(() => trailPart(useInspector.getState().at));
const url = (at: Trail | null): string => address(trailPart(at));
export const trailUrl = url;

export function parseHash(hash: string): Trail | null {
  const m = new URLSearchParams(hash.replace(/^#/, '')).get('i');
  if (!m) return null;
  const [l, h, s, ...rest] = m.split('~');
  const leafId = l && unpart(l), host = h && unpart(h), sid = s && unpart(s);
  if (!leafId || !host || !sid || !rest.length || rest.length > 64) return null;
  const trail: Target[] = [];
  for (const r of rest) { const t = decodeTarget(r); if (!t) break; trail.push(t); } // past a bad crumb nothing can be trusted to follow
  return trail.length ? { leafId, host: currentId(host), sid, trail } : null;
}

/** A link opened elsewhere names a pane that is not there: use the one with the same session. */
function rebind(t: Trail | null): Trail | null {
  const all = t ? L.leaves(useDeck.getState().layout()) : [];
  if (!t || all.some(l => l.id === t.leafId)) return t;
  const l = all.find(x => x.content && 'sid' in x.content && x.content.host === t.host && x.content.sid === t.sid);
  return l ? { ...t, leafId: l.id } : t;
}

function enterPane(leafId: string): void { const s = useDeck.getState(); s.focusLeaf(leafId); useDeck.setState({ view: 'pane' }); }

/** Keep the filter of a level that is still the same thing; the address does not carry it. */
function carry(from: Trail | null, to: Trail): Trail {
  if (!from || from.sid !== to.sid) return to;
  return { ...to, trail: to.trail.map((t, i) => { const f = from.trail[i]; return f && encodeTarget(f) === encodeTarget(t) ? f : t; }) };
}

/** Entries that belong on top of a phone's pane: the pane itself, the Inspector, an overlay, the shell sheet. */
const staysInPane = (state: unknown): boolean => { const s = state as Record<string, unknown> | null; return !!s && (!!s.pane || !!s.deckInspect || !!s.deckOverlay || !!s.deckShell); };

/**
 * Listens for history moves. Call once, while the panes are on screen, before anything else listens.
 *
 * App.tsx takes any popstate on a phone as "leave the pane". A move that lands on the pane, or on something over it, must not do that.
 * Listeners on the window run in the order they were added, so this one notes where the move lands, and if App then leaves the pane in
 * the same event, puts it back before React hears of it.
 */
export function installInspectorHistory(o: { phone: () => boolean; enterPane: (leafId: string) => void } = { phone: isPhone, enterPane }): () => void {
  installed = true;
  const sync = (e?: PopStateEvent) => {
    const before = useInspector.getState().at, after = rebind(parseHash(location.hash)), moved = !sameTrail(before, after);
    ours = true;
    if (moved) useInspector.setState(s => ({ at: after ? carry(before, after) : null, last: after ?? before ?? s.last }));
    ours = false;
    // another entry was pushed while this one was on its way: the move landed short, so finish it in place
    if (e && moving && expects && !expects(after)) instead();
    if (e) settle();
  };
  const first = rebind(parseHash(location.hash));
  let cancel = () => {};
  if (first && o.phone() && !markOf(hist()?.state)) {
    // A link, on a phone: put the pane back under the Inspector, so Back leads to the chat and then to the list.
    write('replace', null, NONE);
    o.enterPane(first.leafId);
    let tries = 0, stop = false;
    const put = () => {
      if (stop) return;
      if (!(hist()?.state as { pane?: unknown } | null)?.pane && tries++ < 20) { setTimeout(put, 16); return; }
      commit('push', first, { depth: 1, chain: 0 });
    };
    cancel = () => { stop = true; };
    put();
  } else sync();
  // someone set the state directly: give it an entry, so Back closes it
  const unsub = useInspector.subscribe((s, p) => { if (!ours && s.at && !p.at && !sameTrail(s.at, parseHash(location.hash))) write('push', s.at, { depth: mark().depth + 1, chain: 0 }); });
  let landed: Event | null = null;
  const hold = useDeck.subscribe((s, p) => { if (landed && p.view === 'pane' && s.view === 'list' && (globalThis as { event?: Event }).event === landed) useDeck.setState({ view: 'pane' }); });
  const on = (e: Event) => { landed = staysInPane((e as PopStateEvent).state) ? e : null; sync(e as PopStateEvent); };
  addEventListener('popstate', on, { capture: true });
  return () => { cancel(); unsub(); hold(); installed = false; clearTimeout(timer); moving = false; expects = null; waiting.length = 0; removeEventListener('popstate', on, { capture: true }); };
}

/* --------------------------------------------------------------- placement */

export interface Box { left: number; top: number; width: number; height: number; kind: 'beside' | 'margin' | 'cover' }
const GAP = 8; // the gutter between panes stays visible and usable

/** Where the Inspector goes: cover a neighbour, else the pane's right margin, else everything. Never resizes a pane. */
export function place(area: { w: number; h: number }, pane: { x: number; w: number } | undefined, phone: boolean): Box {
  const all: Box = { left: 0, top: 0, width: area.w, height: area.h, kind: 'cover' };
  const u = unit(), gap = Math.round(GAP * u);
  if (phone || area.w < 720 * u || !pane) return all;
  const right = area.w - (pane.x + pane.w), left = pane.x;
  if (right >= 400 * u) { const w = Math.min(640 * u, right - gap); return { left: pane.x + pane.w + gap, top: 0, width: w, height: area.h, kind: 'beside' }; }
  if (left >= 400 * u) { const w = Math.min(640 * u, left - gap); return { left: pane.x - gap - w, top: 0, width: w, height: area.h, kind: 'beside' }; }
  if (pane.w >= 1134 * u) { const w = Math.min(440 * u, pane.w - 774 * u); return { left: pane.x + pane.w - w, top: 0, width: w, height: area.h, kind: 'margin' }; }
  return all;
}
/** The chat column: four fifths of its pane, never less than 770, centered. `aside` is what the Inspector covers of this pane's right side. shell.css does the same. */
export const columnWidth = (w: number, aside = 0, u = unit()): number => Math.max(770 * u, Math.min(w * 0.8, w - aside));
export const columnLeft = (w: number, aside = 0, u = unit()): number => Math.max(0, Math.min((w - columnWidth(w, aside, u)) / 2, w - columnWidth(w, aside, u) - aside));
