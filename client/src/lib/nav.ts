// The address bar, Back and Forward. Every visible move (another session in a pane, a split, a close, a swap, another server's tab) is a
// history entry that holds the panes as they were, with an address that leads to the same place. Focus and sizes are not moves: they
// only update the entry they happen in. The Inspector (inspect.ts) and the overlays (dialogs/leave.ts) put entries of their own on top;
// those carry the panes too, so one Back undoes exactly one thing. On a phone, going from the list into a pane is the move, and another
// session in the pane takes its place, unless something is open on top of it.

import { openOverlay, useOverlay, type Overlay } from '../app/overlays.ts';
import { dropOld } from '../front/front.ts';
import * as L from './layout.ts';
import { isPhone, useDeck } from './store.ts';

export interface Place { tab: string; layout: L.Node; focus: string; view: 'list' | 'pane'; zen?: true /* only the pane in focus */ }

/* -------------------------------------------------------------- addresses */

/** Server ids that have changed: old entries and links still lead somewhere. And the ids there are. Both filled in by adopt.ts. */
export const aliases = new Map<string, string>();
export const present = new Set<string>();
export const currentId = (id: string): string => aliases.get(id) ?? id;

const part = (s: string): string => encodeURIComponent(s).replace(/[()!'*~]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const un = (s: string): string => { const v = decodeURIComponent(s); if (!v) throw new Error('empty'); return v; };

function leafText(c: L.Content | null): string {
  if (!c) return '-';
  const h = part(c.host);
  switch (c.type) {
    case 'chat': return `${h}/${part(c.sid)}${c.agentId ? `/agent/${part(c.agentId)}` : ''}`;
    case 'term': return `${h}/${part(c.sid)}/terminal`;
    case 'inspect': return `${h}/${part(c.sid)}/detail/${part(c.ref)}`;
    case 'shell': return `${h}/shell/${part(c.id)}`;
    case 'file': return `${h}/file/${part(c.path)}`;
  }
}
function leafOf(s: string): L.Content | null {
  if (s === '-') return null;
  const [a, b, c, d, ...more] = s.split('/');
  if (!a || !b || more.length) throw new Error('not a pane');
  const host = currentId(un(a));
  if (c === undefined) return { type: 'chat', host, sid: un(b) };
  if (d === undefined) {
    if (b === 'shell') return { type: 'shell', host, id: un(c) };
    if (b === 'file') return { type: 'file', host, path: un(c) };
    if (c === 'terminal') return { type: 'term', host, sid: un(b) };
  } else if (c === 'agent') return { type: 'chat', host, sid: un(b), agentId: un(d) };
  else if (c === 'detail') return { type: 'inspect', host, sid: un(b), ref: un(d) };
  throw new Error('not a pane');
}
/** One pane: `macbook/<session>`. Two side by side: `(a,b)`; one above the other: `(a;b)`; a size other than half follows it. */
const nodeText = (n: L.Node): string => (n.kind === 'leaf' ? leafText(n.content) : `(${nodeText(n.a)}${n.dir === 'row' ? ',' : ';'}${nodeText(n.b)})${Math.round(n.ratio * 100) === 50 ? '' : Math.round(n.ratio * 100)}`);
function nodeOf(s: string): L.Node {
  let i = 0, panes = 0;
  const read = (depth: number): L.Node => {
    if (depth > 8) throw new Error('too deep');
    if (s[i] !== '(') {
      const m = /^[^(),;]+/.exec(s.slice(i));
      if (!m || ++panes > L.MAX_PANES) throw new Error('not a layout');
      i += m[0].length;
      return L.leaf(leafOf(m[0]));
    }
    i++;
    const a = read(depth + 1), dir = s[i] === ',' ? 'row' : s[i] === ';' ? 'col' : null;
    if (!dir) throw new Error('not a split');
    i++;
    const b = read(depth + 1);
    if (s[i++] !== ')') throw new Error('not closed');
    const r = /^\d{1,2}/.exec(s.slice(i));
    if (r) i += r[0].length;
    return L.split(dir, a, b, r ? Math.min(0.95, Math.max(0.05, Number(r[0]) / 100)) : 0.5);
  };
  const n = read(0);
  if (i !== s.length) throw new Error('something after it');
  return n;
}

/** The part of the address after `#`. */
export function placeText(p: Pick<Place, 'tab' | 'layout' | 'focus' | 'zen'>): string {
  const all = L.leaves(p.layout), f = all.findIndex(l => l.id === p.focus);
  return `/${nodeText(p.layout)}${p.tab === 'all' ? '' : `&tab=${part(p.tab)}`}${f > 0 ? `&f=${f + 1}` : ''}${p.zen ? '&zen' : ''}`;
}
/** An address is untrusted: anything that does not read as a place is no place. */
export function parsePlace(hash: string): Place | null {
  const [where, ...rest] = hash.replace(/^#/, '').split('&');
  if (!where?.startsWith('/') || where.length < 2 || where.length > 20_000) return null;
  try {
    const named = nodeOf(where.slice(1)), layout = L.unique(named), all = L.leaves(layout);
    const get = (k: string): string | undefined => rest.find(x => x.startsWith(`${k}=`))?.slice(k.length + 1);
    if (!all.some(l => l.content) && get('tab') !== 'front') return null; // the front page may have nothing on it
    const tab = get('tab'), f = L.leaves(named)[Number(get('f') ?? 1) - 1], focus = f && (L.findLeaf(layout, f.id) ?? (f.content && L.findContent(layout, f.content)));
    return { tab: tab ? currentId(un(tab)) : 'all', layout, focus: (focus ?? all[0]!).id, view: 'pane', ...(rest.includes('zen') ? { zen: true as const } : {}) };
  } catch { return null; }
}

/* ------------------------------------------------------------------ state */

export function here(): Place {
  const s = useDeck.getState();
  return { tab: s.tab, layout: s.layout(), focus: s.focused().id, view: phone() ? s.view : 'pane', ...(s.zen && !phone() ? { zen: true as const } : {}) };
}
/** The same panes with the same things in them, whatever their sizes. */
export function sameShape(a: L.Node, b: L.Node): boolean {
  if (a === b) return true;
  if (a.id !== b.id) return false;
  if (a.kind === 'leaf' || b.kind === 'leaf') return a.kind === 'leaf' && b.kind === 'leaf' && a.content?.type === b.content?.type && (a.content === b.content || L.sameView(a.content, b.content));
  return a.dir === b.dir && sameShape(a.a, b.a) && sameShape(a.b, b.b);
}
const renamed = (n: L.Node): L.Node => (!aliases.size ? n : n.kind === 'leaf' ? (n.content && aliases.has(n.content.host) ? { ...n, content: { ...n.content, host: currentId(n.content.host) } } : n) : { ...n, a: renamed(n.a), b: renamed(n.b) });
function placeOf(state: unknown): Place | null {
  const d = (state as { deck?: Partial<Place> } | null)?.deck;
  if (!d || typeof d !== 'object' || typeof d.tab !== 'string') return null;
  const layout = L.parse(d.layout);
  return layout && { tab: currentId(d.tab), layout: L.unique(renamed(layout)), focus: typeof d.focus === 'string' ? d.focus : '', view: d.view === 'pane' ? 'pane' : 'list', ...(d.zen === true ? { zen: true as const } : {}) };
}
/** Sizes are not a move: a pane that was resized since keeps its size. */
function keepSizes(to: L.Node, now: L.Node): L.Node {
  const sizes = new Map<string, number>();
  const note = (n: L.Node): void => { if (n.kind === 'split') { sizes.set(n.id, n.ratio); note(n.a); note(n.b); } };
  note(now);
  const put = (n: L.Node): L.Node => (n.kind === 'leaf' ? n : { ...n, ratio: sizes.get(n.id) ?? n.ratio, a: put(n.a), b: put(n.b) });
  return put(to);
}

let phone: () => boolean = isPhone;
let installed = false, applying = false, quiet = 0, burst = false;
let replaced: { tab: string; was: L.Node } | null = null; // by a change nobody asked for: an entry below may still hold it
let cur: Place | null = null; // what the current entry holds
let left = false; // it has the list under it
let timer: ReturnType<typeof setTimeout> | undefined;
let inspector: () => string = () => '';
/** The Inspector's part of the address. */
export const setInspectorPart = (fn: () => string): void => { inspector = fn; };

/** The address of what is on screen, or will be with this Inspector part. */
export function address(i = inspector(), p: Place = here()): string {
  const base = location.pathname + (location.search ?? ''), rest = [installed ? placeText(p) : '', i ? `i=${i}` : ''].filter(Boolean).join('&');
  return rest ? `${base}#${rest}` : base;
}
/** Any entry this page adds carries the panes. */
export const stamp = (state: object | null): object | null => (installed ? { ...state, deck: here() } : state);

function write(how: 'push' | 'replace', p: Place, i = inspector(), fresh = how === 'push', more: object = {}): void {
  const { pane: _p, zen: _z, ...kept } = (history.state ?? {}) as Record<string, unknown>;
  const mark = phone() && p.view === 'pane' && (fresh || _p) ? { pane: 1 } : {}; // there is a list to go back to
  const held = how === 'replace' && _z && p.zen ? placeOf(kept) : null, same = held && held.tab === p.tab && sameShape(held.layout, p.layout);
  const state = how === 'push' ? { ...mark, ...more, deck: p } : { ...kept, ...mark, ...(same ? { zen: 1 } : {}), deck: p }; // Back is the way out of focus mode only while it would bring the same panes
  try { if (how === 'push') history.pushState(state, '', address(i, p)); else history.replaceState(state, '', address(i, p)); left = marked(history.state); } catch { /* Safari limits how often */ }
}

function apply(to: Place): void {
  const s = useDeck.getState();
  if (to.tab !== 'all' && to.tab !== 'front' && s.hosts.length && !s.hosts.some(h => h.id === to.tab)) return; // that server is gone
  const now = s.layouts[to.tab], patch: Partial<Pick<typeof s, 'tab' | 'layouts' | 'focusBy' | 'view' | 'zen'>> = {};
  if (to.tab !== s.tab) patch.tab = to.tab;
  if (!now || !sameShape(now, to.layout)) {
    const layout = now ? keepSizes(to.layout, now) : to.layout;
    patch.layouts = { ...s.layouts, [to.tab]: layout };
    patch.focusBy = { ...s.focusBy, [to.tab]: L.findLeaf(layout, to.focus)?.id ?? L.leaves(layout)[0]!.id };
  }
  if (phone() && to.view !== s.view) patch.view = to.view;
  if (!phone() && !!to.zen !== s.zen) patch.zen = !!to.zen;
  if (!Object.keys(patch).length) return;
  applying = true;
  try { useDeck.setState(patch); } finally { applying = false; }
}

const KINDS: readonly Overlay['k'][] = ['spawn', 'host', 'palette', 'keys', 'settings', 'files', 'lightbox', 'add', 'usage', 'sent', 'downloads'];
function reopen(state: unknown): void {
  const s = state as { deckOverlay?: unknown; overlay?: Overlay } | null;
  if (!s?.deckOverlay || !s.overlay || !KINDS.includes(s.overlay.k) || useOverlay.getState().at) return;
  const o = s.overlay;
  openOverlay('host' in o && o.host ? { ...o, host: currentId(o.host) } : o.k === 'settings' && o.at?.startsWith('host:') ? { ...o, at: `host:${currentId(o.at.slice(5))}` } : o);
}
/** The Inspector's part of this entry's address, before it has read it. */
const detailHere = (): string => encodeURIComponent(new URLSearchParams(location.hash.slice(1)).get('i') ?? '');
/** Something lies over the pane and has an entry of its own. */
const covered = (state: unknown): boolean => { const s = state as Record<string, unknown> | null; return !!s && (!!s.deckInspect || !!s.deckShell || !!s.deckOverlay); };
/** A pane's own Back on a phone: to the list it was opened from. */
/** The one pane where another conversation of the same session has come, when that is all that happened. */
export function agentMove(a: L.Node, b: L.Node): { leaf: string; how: 'in' | 'over' | 'out' } | null {
  const x = L.leaves(a), y = L.leaves(b);
  let out: { leaf: string; how: 'in' | 'over' | 'out' } | null = null;
  if (x.length !== y.length) return null;
  for (let i = 0; i < x.length; i++) {
    const p = x[i]!.content, q = y[i]!.content;
    if (x[i]!.id !== y[i]!.id) return null;
    if (p === q || L.sameView(p, q)) continue;
    if (out || p?.type !== 'chat' || q?.type !== 'chat' || !L.sameContent(p, q)) return null;
    out = { leaf: y[i]!.id, how: !p.agentId ? 'in' : q.agentId ? 'over' : 'out' };
  }
  return out;
}
/** From an agent back to its session. Where Back leads there, this is Back. */
export function leaveAgent(leafId: string): void {
  const s = useDeck.getState(), c = L.findLeaf(s.layout(), leafId)?.content;
  if (c?.type !== 'chat' || !c.agentId) return;
  if (installed && !phone() && (history.state as { agent?: string } | null)?.agent === leafId && !covered(history.state)) { history.back(); return; } // on a phone another session may lie there by now: see `landing`
  s.setContent(leafId, { type: 'chat', host: c.host, sid: c.sid });
}
/** Only the pane in focus, over the whole window, and back to everything. Where Back leads out of it, this is Back. */
let leaving: ReturnType<typeof setTimeout> | undefined; // Back answers later
export function toggleZen(): void {
  const s = useDeck.getState();
  if (phone() || leaving) return; // on a phone it is all there is
  if (!s.zen) { if (s.focused().content) useDeck.setState({ zen: true }); return; }
  if (installed && (history.state as { zen?: number } | null)?.zen && !covered(history.state)) { leaving = setTimeout(() => { leaving = undefined; }, 700); history.back(); return; }
  useDeck.setState({ zen: false });
}
export function leavePane(): void { if (marked(history.state)) history.back(); else useDeck.setState({ view: 'list' }); }

const marked = (state: unknown): boolean => !!(state as { pane?: number } | null)?.pane;
/** On a phone, a pane that was not opened from the list gets it underneath: Back leads there, and not out of the deck. */
function layUnder(): void {
  if (!installed || !phone() || useDeck.getState().view !== 'pane' || marked(history.state) || covered(history.state)) return;
  const at = here(), detail = detailHere(); // as this entry has it: the Inspector may not have read it yet
  write('replace', { ...at, view: 'list' }, '');
  write('push', cur = at, detail);
}
/** The window has become a phone's: it shows `view`. */
export function toPhone(view: Place['view']): void {
  quietly(() => useDeck.setState({ view }));
  layUnder();
}

/** A change nobody asked for, such as the first sessions put on screen: not a move. */
export function quietly(fn: () => void): void { quiet++; try { fn(); } finally { quiet--; } }

/** Before anything is drawn: what this entry held (a reload), else what the address says (a link). True when it came from a link. */
let linked = false;
export function restorePlace(): void {
  if (typeof history === 'undefined' || installed) return;
  const kept = placeOf(history.state), link = kept ? null : parsePlace(location.hash);
  const fit = (p: Place): Place => (p.tab === 'all' || p.tab === 'front' || !present.size || present.has(p.tab) ? p : { ...p, tab: 'all' }); // no such server here
  linked = !!link;
  if (!kept) dropOld();
  if (kept) apply(fit(kept));
  else if (link) apply({ ...fit(link), view: 'list' });
  else { const { prefs, tab } = useDeck.getState(), to = prefs.opens === 'last' ? tab : prefs.opens; if (to !== tab) useDeck.setState({ tab: to }); } // the deck is opened, not gone back to
}

/** Call once, before installInspectorHistory: the panes must be back before the Inspector looks for its own. */
export function installNav(o: { phone?: () => boolean } = {}): () => void {
  phone = o.phone ?? isPhone;
  installed = true;
  cur = here();
  const detail = detailHere(), under = linked && phone();
  linked = false;
  write('replace', cur, under ? '' : detail);
  reopen(history.state);

  const later = (): void => { if (!timer) timer = setTimeout(() => { timer = undefined; write('replace', cur = here()); }, 400); };
  const flush = (): void => { if (timer) { clearTimeout(timer); timer = undefined; if (cur) write('replace', cur); } };
  let landing: ReturnType<typeof setTimeout> | undefined;
  const unsub = useDeck.subscribe((s, p) => {
    if (applying || (s.tab === p.tab && s.layouts === p.layouts && s.focusBy === p.focusBy && s.view === p.view && s.zen === p.zen)) return;
    const was = cur!, now = here(), small = phone();
    const tab = was.tab !== now.tab, shape = tab || !sameShape(was.layout, now.layout), enter = small && was.view === 'list' && now.view === 'pane', exit = small && was.view === 'pane' && now.view === 'list', zen = !!was.zen !== !!now.zen;
    if (!shape && !enter && !exit && !zen) { cur = now; later(); return; }
    if (landing) { cur = now; return; } // written when that Back has arrived
    const hop = shape && !tab ? agentMove(was.layout, now.layout) : null, over = covered(history.state); // what lies over the pane has this entry: it is not the agent's to take
    if (hop?.how === 'over' && !over && !zen) { write('replace', now); cur = now; return; } // from one agent to the next: Back leads to the session, not through all of them
    const move = zen ? true : hop ? hop.how !== 'out' || !small || over : small ? tab || enter || (shape && !exit && over) : shape;
    if (small && shape && !move && !exit && !quiet && !burst && (history.state as { agent?: string } | null)?.agent) { // off a phone's agent: its entry goes, and not only what is in it
      clearTimeout(timer); timer = undefined; cur = now;
      landing = setTimeout(() => { landing = undefined; write('replace', cur = here()); }, 700); // no answer: in place
      history.back();
      return;
    }
    if (quiet && shape) replaced = { tab: was.tab, was: was.layout };
    if (move && !quiet && !burst) {
      flush(); // the entry being left keeps its last focus and sizes
      write('push', now, inspector(), true, { ...(hop?.how === 'in' ? { agent: hop.leaf } : {}), ...(zen && now.zen && !shape && !over && !inspector() ? { zen: 1 } : {}) });
      burst = true; // the rest of what one click does belongs to the same move
      setTimeout(() => { burst = false; }, 0);
    } else write('replace', now, inspector(), burst);
    cur = now;
  });
  const pop = (e: PopStateEvent): void => {
    clearTimeout(timer); timer = undefined; clearTimeout(leaving); leaving = undefined;
    if (landing) { clearTimeout(landing); landing = undefined; left = marked(e.state); write('replace', cur = here()); return; }
    const to = placeOf(e.state) ?? parsePlace(location.hash), old = !!to && to.tab === replaced?.tab && sameShape(to.layout, replaced.was);
    const under = left && !marked(e.state) && !phone() && !!to && to.view === 'list' && to.tab === cur?.tab && sameShape(to.layout, cur.layout);
    left = marked(e.state);
    if (under) { history.back(); return; } // a phone's list under a pane: a wide screen shows both, so this would undo nothing
    if (to) apply(old ? { ...to, layout: useDeck.getState().layouts[to.tab] ?? to.layout } : to);
    cur = here();
    if (old) write('replace', cur, detailHere());
    reopen(e.state);
    layUnder();
    if (!placeOf(e.state)) setTimeout(() => { if (installed && !placeOf(history.state)) write('replace', cur = here()); }, 0); // typed into the address bar: the Inspector reads it first
  };
  // side buttons are Back and Forward everywhere: no pane, and no terminal that tracks the mouse, gets to see them
  const side = (e: MouseEvent): void => { if (e.button === 3 || e.button === 4) e.stopImmediatePropagation(); };
  const SIDE = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'auxclick'] as const;
  addEventListener('popstate', pop, { capture: true });
  for (const t of SIDE) addEventListener(t, side, { capture: true });
  if (under) { useDeck.setState({ view: 'pane' }); write('replace', cur, detail); } // a link: the list goes under it, a detail on top
  return () => {
    unsub(); clearTimeout(timer); timer = undefined; clearTimeout(landing); landing = undefined; clearTimeout(leaving); leaving = undefined; installed = false; cur = null; burst = false; replaced = null;
    removeEventListener('popstate', pop, { capture: true });
    for (const t of SIDE) removeEventListener(t, side, { capture: true });
  };
}
