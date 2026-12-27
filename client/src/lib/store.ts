import { create } from 'zustand';
import type { BuildId, HostInfo, HubNode, Me, SessionState, SessionSummary, ShellInfo, UpdateState } from '@shared/types.ts';
import { api } from './api.ts';
import * as L from './layout.ts';
import type { Content, Edge, Node, Zone } from './layout.ts';
import { PREFS, applyPrefs, isCoarse, onSizes, parsePrefs, unit, type Prefs } from './prefs.ts';
import type { LinkInfo } from './socket.ts';

export interface HostEntry {
  id: string; name: string; self: boolean;
  link: LinkInfo;
  build?: BuildId;
  info?: HostInfo;
  sessions: SessionSummary[]; loaded: boolean;
  shells: ShellInfo[];
  update?: UpdateState;
  node?: HubNode; // what the hub knows of it
  gone?: boolean; // on a hub only (lib/hub.ts): away for long enough to say so
}
export type Tab = 'all' | 'front' /* the front page: one pane, with what was asked there, or none */ | (string & {});
export type Theme = 'system' | 'light' | 'dark';
export type Where = 'focus' | 'beside' | 'below' | { leaf: string; zone: Zone };
export interface Notice { id: string; text: string; tone: 'info' | 'good' | 'bad'; action?: { label: string; run: () => void }; sticky?: boolean }

/** What Settings changes: one copy for all tabs of this browser. */
export interface Look { theme: Theme; sideW: number /* in design pixels: it grows with the interface */; prefs: Prefs }
interface Persisted extends Look {
  tab: Tab; layouts: Record<string, Node>; focusBy: Record<string, string>; sideOpen: boolean;
  seen: Record<string, number>; // `${host}/${sid}` -> last time the person had it open
}
export interface DeckState extends Persisted {
  authed: boolean | null; // null: not known yet
  hosts: HostEntry[];
  hub: boolean; // served by a hub: no host is `self`
  voice: boolean; // one can dictate here
  build?: BuildId; // of whoever served this page
  signIn?: Me['signIn']; refused: string; // how one signs in here, and why it did not work
  lost: number; // on a hub: since when it does not answer
  area: { w: number; h: number }; spare: number; // the panes, and the width they get when the list slides over them
  view: 'list' | 'pane'; // phone only
  opened: Record<string, number>; // as `seen`, until the server's list says so
  zen: boolean; // only the pane in focus, over the whole window
  notices: Notice[];
  drag: DragState | null;

  patchHost(id: string, p: Partial<HostEntry>): void;
  setTab(t: Tab): void;
  layout(): Node;
  focused(): L.Leaf;
  open(c: Content, where?: Where): void;
  closeLeaf(id: string): void;
  moveLeaf(from: string, to: string, zone: Zone): void;
  setRatio(splitId: string, ratio: number): void;
  focusLeaf(leafId: string): void;
  setContent(leafId: string, c: Content | null): void;
  /** A session goes on somewhere else: every pane of it, on every tab. */
  follow(from: { host: string; sid: string }, to: { host: string; sid: string }): void;
  set(p: Partial<DeckState>): void;
  setPrefs(p: Partial<Prefs>): void;
  notify(n: Omit<Notice, 'id'> & { id?: string }): string;
  dismiss(id: string): void;
  markSeen(host: string, sid: string): void;
}
/** Where letting go in the list pins a card, or takes it out again. Not `over`: shown, but the pointer is not on it yet. */
export interface PinSpot { act: 'pin' | 'unpin'; box: L.Rect; over: boolean; strip?: true /* over what is there */ }
export interface DragState { kind: 'session' | 'pane'; content: Content; from?: string; label: string; x: number; y: number; over?: { leaf: string; zone: Zone }; pin?: PinSpot /* in the list itself */ }

export const KEY = 'deck.ui.v1', LOOK_KEY = 'deck.look.v1';
const blank = (): Persisted => ({ tab: 'all', layouts: {}, focusBy: {}, sideW: 288, sideOpen: true, theme: 'system', prefs: { ...PREFS }, seen: {} });

export function load(raw: string | null): Persisted {
  const d = blank();
  if (!raw) return d;
  try {
    const o = JSON.parse(raw);
    if (typeof o.tab === 'string') d.tab = o.tab;
    if (o.layouts && typeof o.layouts === 'object') for (const [k, v] of Object.entries(o.layouts)) { const n = L.parse(v); if (n) d.layouts[k] = L.unique(n); }
    if (o.focusBy && typeof o.focusBy === 'object') for (const [k, v] of Object.entries(o.focusBy)) if (typeof v === 'string') d.focusBy[k] = v;
    if (typeof o.sideOpen === 'boolean') d.sideOpen = o.sideOpen;
    Object.assign(d, parseLook(raw, d)); // where it was before it had a place of its own
    if (o.seen && typeof o.seen === 'object') for (const [k, v] of Object.entries(o.seen)) if (Number.isFinite(v)) d.seen[k] = v as number;
  } catch { /* a corrupt save is not worth a crash */ }
  return d;
}
export function parseLook(raw: string | null, base: Look): Look {
  const d: Look = lookOf(base);
  try {
    const o = JSON.parse(raw ?? '{}');
    if (Number.isFinite(o.sideW)) d.sideW = Math.min(480, Math.max(200, o.sideW));
    if (['system', 'light', 'dark'].includes(o.theme)) d.theme = o.theme;
    d.prefs = parsePrefs(o.prefs, base.prefs);
  } catch { /* the same */ }
  return d;
}
const lookOf = (s: Look): Look => ({ theme: s.theme, sideW: s.sideW, prefs: s.prefs });
const read = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };

const first = load(read(KEY));
Object.assign(first, parseLook(read(LOOK_KEY), first));

export const useDeck = create<DeckState>()((set, get) => {
  const edit = (fn: (n: Node) => Node, focus?: (n: Node) => string | undefined) => {
    const s = get(), tab = s.tab, before = s.layout(), after = fn(before);
    const f = focus?.(after);
    const layouts = after === before && s.layouts[tab] ? s.layouts : { ...s.layouts, [tab]: after };
    set({ layouts, focusBy: f ? { ...s.focusBy, [tab]: f } : s.focusBy });
  };
  return {
    ...first,
    authed: null, hosts: [], hub: false, voice: false, refused: '', lost: 0, area: { w: Math.min(1100, globalThis.document?.documentElement?.clientWidth || 1100), h: 800 }, spare: 0, view: 'list', opened: {}, zen: false, notices: [], drag: null,

    patchHost: (id, p) => set(s => ({ hosts: s.hosts.map(h => (h.id === id ? { ...h, ...p } : h)) })),
    setTab: t => { set({ tab: t, view: 'list' }); },
    layout: () => { const s = get(); return s.layouts[s.tab] ?? EMPTY; },
    focused: () => { const s = get(), n = s.layout(), all = L.leaves(n); return all.find(l => l.id === s.focusBy[s.tab]) ?? all[0]!; },

    open: (c, where = 'focus') => {
      const x = c.type === 'chat' && where === 'focus' ? sessionOf(get(), c.host, c.sid) : undefined;
      if (x?.quick && !x.quick.kept) set({ tab: 'front', zen: false });
      else if (get().tab !== 'all' && c.host !== get().tab) set({ tab: 'all' });
      set({ view: 'pane' });
      const s = get(), n = s.layout(), already = L.findContent(n, c);
      if (typeof where === 'object') {
        if (already) {
          if (already.id === where.leaf) { edit(x => x, () => already.id); return; }
          edit(x => (where.zone === 'center' ? L.move(x, already.id, where.leaf, 'center') : L.move(x, already.id, where.leaf, where.zone)), () => already.id);
        } else if (where.zone === 'center') edit(x => L.setContent(x, where.leaf, c), () => where.leaf);
        else { const id = L.newId(); edit(x => L.splitLeaf(x, where.leaf, where.zone as Edge, c, id), x => (L.findLeaf(x, id) ? id : undefined)); if (s.zen) set({ zen: false }); }
        return;
      }
      if (already) { edit(x => (c.type === 'chat' && already.content?.type === 'chat' && already.content.agentId !== c.agentId ? L.setContent(x, already.id, c) : x), () => already.id); return; } // it may show one of its agents
      const focus = get().focused();
      if (where === 'focus' || !focus.content) { edit(x => L.setContent(x, focus.id, c), () => focus.id); return; }
      const room = roomIn(s, where === 'below' ? 'col' : 'row');
      if (room) { const id = L.newId(); edit(x => L.splitLeaf(x, room.leafId, room.edge, c, id), () => id); if (s.zen) set({ zen: false }); return; } // two are to be seen
      const other = L.leaves(n).find(l => l.id !== focus.id) ?? focus; // no room: replace the pane you are not in
      edit(x => L.setContent(x, other.id, c), () => other.id);
    },
    closeLeaf: id => { edit(n => L.close(n, id), n => (L.findLeaf(n, get().focusBy[get().tab] ?? '') ? undefined : L.leaves(n)[0]?.id)); if (get().zen && !get().focused().content) set({ zen: false }); },
    moveLeaf: (from, to, zone) => edit(n => L.move(n, from, to, zone), () => from),
    setRatio: (id, r) => edit(n => L.setRatio(n, id, r)),
    focusLeaf: id => { const s = get(); if (s.focusBy[s.tab] !== id) set({ focusBy: { ...s.focusBy, [s.tab]: id } }); },
    setContent: (id, c) => edit(n => L.setContent(n, id, c)),
    follow: (from, to) => set(s => {
      const is = (c: Content | null | undefined): boolean => !!c && 'sid' in c && c.host === from.host && c.sid === from.sid;
      const layouts = { ...s.layouts };
      for (const [tab, n] of Object.entries(s.layouts)) for (const l of L.leaves(n)) if (is(l.content)) layouts[tab] = L.setContent(layouts[tab]!, l.id, tab === from.host ? null /* a tab shows its own machine */ : { ...l.content!, host: to.host, sid: to.sid } as Content);
      const was = s.seen[`${from.host}/${from.sid}`];
      return { layouts, ...(was !== undefined ? { seen: { ...s.seen, [`${to.host}/${to.sid}`]: Math.max(was, Date.now()) } } : {}) };
    }),
    set: p => set(p),
    setPrefs: p => set(s => ({ prefs: parsePrefs(p, s.prefs) })),
    notify: n => { const id = n.id ?? L.newId(); set(s => ({ notices: [...s.notices.filter(x => x.id !== id), { ...n, id }].slice(-4) })); if (!n.sticky) setTimeout(() => get().dismiss(id), n.action ? 9000 : 5000); return id; },
    dismiss: id => set(s => ({ notices: s.notices.filter(x => x.id !== id) })),
    markSeen: (host, sid) => set(s => ({ seen: { ...s.seen, [`${host}/${sid}`]: Date.now() } })),
  };
});
const EMPTY = L.leaf(null, 'empty');
/** Where one more pane fits: beside the list, else with the list sliding over the panes. */
export function roomIn(s: DeckState, prefer: 'row' | 'col'): ReturnType<typeof L.roomFor> {
  const n = s.layout(), id = s.focused().id, at = (w: number) => L.roomFor(n, { x: 0, y: 0, w, h: s.area.h }, prefer, id);
  return at(s.area.w) ?? (s.spare > 0 ? at(s.area.w + s.spare) : undefined);
}

/* sizes and the rest take effect before anything is drawn, and again on every change */
const scale = (): void => L.setScale(unit(), isCoarse());
onSizes(scale);
let applied = useDeck.getState().prefs;
applyPrefs(applied);
scale();
useDeck.subscribe(s => { if (s.prefs !== applied) { applied = s.prefs; applyPrefs(applied); } });

/* persist, at most every 300 ms, and once more on the way out */
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function save(): void {
  const { tab, layouts, focusBy, sideOpen, seen } = useDeck.getState();
  const recent = Object.fromEntries(Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 400));
  try { localStorage.setItem(KEY, JSON.stringify({ tab, layouts, focusBy, sideOpen, seen: recent })); } catch { /* private window */ }
  saveLook();
}
useDeck.subscribe(() => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = undefined; save(); }, 300); });

/* what Settings changes: this tab writes what it changed itself, and takes over what another tab did */
let agreed = lookOf(useDeck.getState());
const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
/** `now` against `was`, on top of `on`. */
export function withChanges(on: Look, was: Look, now: Look): Look {
  const out = { ...on, prefs: { ...on.prefs } };
  const put = <T extends object>(to: T, a: T, b: T): void => { for (const k of Object.keys(b) as (keyof T)[]) if (k !== 'prefs' && differs(a[k], b[k])) to[k] = b[k]; };
  put(out, was, now);
  put(out.prefs, was.prefs, now.prefs);
  return out;
}
function meet(write: boolean): void {
  const mine = lookOf(useDeck.getState()), stored = parseLook(read(LOOK_KEY), agreed), next = withChanges(stored, agreed, mine);
  if (write && differs(next, stored)) try { localStorage.setItem(LOOK_KEY, JSON.stringify(next)); } catch { /* private window */ }
  agreed = write ? next : stored;
  if (differs(next, mine)) useDeck.setState({ ...next, prefs: differs(next.prefs, mine.prefs) ? next.prefs : mine.prefs });
}
function saveLook(): void { if (differs(lookOf(useDeck.getState()), agreed)) meet(true); }
if (typeof addEventListener !== 'undefined') {
  if (read(LOOK_KEY) === null) try { localStorage.setItem(LOOK_KEY, JSON.stringify(agreed)); } catch { /* private window */ }
  addEventListener('pagehide', save);
  addEventListener('storage', e => { if (e.key === LOOK_KEY && e.newValue !== null) meet(false); });
  addEventListener('pageshow', e => { if (e.persisted) meet(false); });
}

/* ---------------------------------------------------------------- selectors */

export const ORDER: Record<SessionState, number> = { needs: 0, working: 1, idle: 2, failed: 3, done: 4, stopped: 5 };
export const STATE_NAME: Record<SessionState, string> = { needs: 'Needs you', working: 'Working', idle: 'Idle', done: 'Finished', failed: 'Failed', stopped: 'Stopped' };
export const isOnline = (h: HostEntry): boolean => h.link.state === 'open' && h.info?.status !== 'offline' && h.info?.status !== 'unauthorized';
/** When something last came of it that can be read. A server from before does not say. */
export const newsAt = (s: Pick<SessionSummary, 'saidAt' | 'updatedAt'>): number => s.saidAt ?? s.updatedAt;
/** When it was last open, on any device. A server from before does not keep that; then it is what was looked at in this browser. */
export const readAt = (d: Pick<DeckState, 'seen' | 'opened'>, s: Pick<SessionSummary, 'host' | 'sid' | 'openedAt'>): number => { const k = `${s.host}/${s.sid}`; return Math.max(s.openedAt ?? 0, d.opened[k] ?? 0, d.seen[k] ?? 0); };
/** Claude said something, is done with it, and it was not open since (lib/opened.ts). */
export const isUnread = (d: Pick<DeckState, 'seen' | 'opened'>, s: Pick<SessionSummary, 'host' | 'sid' | 'state' | 'saidAt' | 'updatedAt' | 'openedAt'>, now: number): boolean => s.state !== 'working' && newsAt(s) > readAt(d, s) && now - newsAt(s) < 86_400_000;
/** Restarts and updates are routine, and over by then: nothing is said about them. */
export const GRACE_MS = 10_000;
/** It can be used: it is there, or left only a moment ago, and then what is asked of it waits (lib/api.ts). */
export const isHere = (h: HostEntry): boolean => isOnline(h) || h.gone === false;
/** It cannot be reached, and has not been for long enough to say so: restarts are routine. On a hub lib/hub.ts decides. */
export const isAway = (h: HostEntry): boolean => h.gone ?? (h.info?.status === 'offline' || h.info?.status === 'unauthorized' || (h.link.state !== 'open' && !h.link.restarting && h.link.attempts >= (h.loaded ? 5 : 1)));
export const tabsOf = (s: Pick<DeckState, 'hub' | 'hosts'>): Tab[] => (s.hub || s.hosts.length > 1 ? ['all', ...s.hosts.map(h => h.id)] : s.hosts.map(h => h.id));
/** Where things happen when nothing says otherwise. */
export const homeHost = (s: Pick<DeckState, 'hosts'>): string | undefined => (s.hosts.find(h => h.self) ?? s.hosts.find(isOnline) ?? s.hosts[0])?.id;
export const hostOf = (s: DeckState, id: string): HostEntry | undefined => s.hosts.find(h => h.id === id);
export const sessionOf = (s: DeckState, host: string, sid: string): SessionSummary | undefined => hostOf(s, host)?.sessions?.find(x => x.sid === sid);
const all = (s: DeckState, tab: Tab): SessionSummary[] => s.hosts.filter(h => tab === 'all' || tab === 'front' || h.id === tab).flatMap(h => h.sessions);
/** What the front page is starting: a new session of that folder is one of its own before its server says so. */
const holds = new Set<{ host: string; cwd: string; before: Set<string> }>();
export function holdNew(host: string, cwd: string): () => void {
  const h = { host, cwd, before: new Set(hostOf(useDeck.getState(), host)?.sessions.map(x => x.sid)) };
  holds.add(h);
  return () => { if (holds.delete(h)) useDeck.setState(s => ({ hosts: [...s.hosts] })); };
}
/** Asked on the front page, and listed only there. */
export const isAsk = (x: SessionSummary): boolean => (x.quick ? !x.quick.kept : holds.size > 0 && x.kind === 'background' && [...holds].some(h => h.host === x.host && h.cwd === x.cwd && !h.before.has(x.sid)));
const listed = (s: DeckState, tab: Tab): SessionSummary[] => all(s, tab).filter(x => !isAsk(x));
/** Put away, and not waiting for an answer: that is never missed. */
export const isArchived = (x: SessionSummary): boolean => x.archivedAt !== undefined && x.state !== 'needs';
export const archivedFor = (s: DeckState, tab: Tab): SessionSummary[] => all(s, tab).filter(x => isArchived(x) || (x.archivedAt !== undefined && isAsk(x))).sort((a, b) => b.archivedAt! - a.archivedAt!);
export const isPinned = (x: SessionSummary): boolean => x.pinnedAt !== undefined && !isArchived(x);
/** In the order they were pinned, whatever they do: it never moves by itself. */
export const pinnedFor = (s: DeckState, tab: Tab): SessionSummary[] => listed(s, tab).filter(isPinned).sort((a, b) => a.pinnedAt! - b.pinnedAt! || (a.sid < b.sid ? -1 : 1));
export function sessionsFor(s: DeckState, tab: Tab): SessionSummary[] {
  return listed(s, tab).filter(x => !isArchived(x)).sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.updatedAt - a.updatedAt);
}
/** A session of this folder that was not there when this was called. */
export function newHere(host: string, cwd: string): (name?: string) => SessionSummary | undefined {
  const all = (): SessionSummary[] => hostOf(useDeck.getState(), host)?.sessions ?? [], before = new Set(all().map(x => x.sid));
  return name => all().find(x => x.kind === 'background' && !before.has(x.sid) && (!name || x.name === name) && (x.cwd === cwd || x.cwd.startsWith(`${cwd}/.claude/worktrees/`)));
}
/** A test that comes and goes is nobody's session: one whose name begins with zz-, unless the settings say otherwise. */
export const withoutTests = <T extends { name: string }>(list: T[], show = useDeck.getState().prefs.tests): T[] => (show || !list.some(x => x.name.startsWith('zz-')) ? list : list.filter(x => !x.name.startsWith('zz-')));
const ACTIVE_MS = 3_600_000;
export interface Listed { needs: SessionSummary[]; active: SessionSummary[]; earlier: SessionSummary[] }
/** The list, without what is pinned. A row keeps its place: the newest session first, whatever anyone does, and what it is at is on the row.
 *  It moves when it needs you, and when it has been quiet for an hour or is no longer. */
export function listedFor(s: DeckState, tab: Tab, now: number): Listed {
  const rows = listed(s, tab).filter(x => !isArchived(x) && !isPinned(x)).sort((a, b) => b.startedAt - a.startedAt || (a.sid < b.sid ? -1 : 1));
  const active = (x: SessionSummary): boolean => x.state === 'working' || now - x.updatedAt < ACTIVE_MS;
  return { needs: rows.filter(x => x.state === 'needs'), active: rows.filter(x => x.state !== 'needs' && active(x)), earlier: rows.filter(x => x.state !== 'needs' && !active(x)) };
}
/** Nobody can answer on a server that is away. */
export const needsCount = (s: DeckState, tab: Tab): number => s.hosts.filter(h => (tab === 'all' || h.id === tab) && !isAway(h)).reduce((n, h) => n + h.sessions.filter(x => x.state === 'needs' && !isAsk(x)).length, 0);

/** Pinned or put away here, and the server's list may not have it yet: one that was on its way does not take it back. */
interface Mark { pinnedAt?: number; archivedAt?: number; until: number }
const marks = new Map<string, Mark>(), MARK_MS = 15_000;
export const withMarks = (host: string, list: SessionSummary[]): SessionSummary[] => (!marks.size ? list : list.map(x => {
  const key = `${host}/${x.sid}`, m = marks.get(key);
  if (!m) return x;
  const has = (x.pinnedAt === undefined) === (m.pinnedAt === undefined) && (x.archivedAt === undefined) === (m.archivedAt === undefined);
  if (Date.now() > m.until || (has && m.until !== Infinity)) marks.delete(key);
  return has || Date.now() > m.until ? x : { ...x, pinnedAt: m.pinnedAt, archivedAt: m.archivedAt };
}));
async function mark(x: SessionSummary, want: (now: SessionSummary) => Pick<Mark, 'pinnedAt' | 'archivedAt'>, ask: () => Promise<unknown>): Promise<boolean> {
  const was = sessionOf(useDeck.getState(), x.host, x.sid) ?? x, key = `${x.host}/${x.sid}`, m: Mark = { ...want(was), until: Infinity };
  const put = ({ pinnedAt, archivedAt }: Pick<Mark, 'pinnedAt' | 'archivedAt'>): void => { const s = useDeck.getState(), h = hostOf(s, x.host); if (h) s.patchHost(x.host, { sessions: h.sessions.map(y => (y.sid === x.sid ? { ...y, pinnedAt, archivedAt } : y)) }); };
  marks.set(key, m); put(m);
  try { await ask(); m.until = Date.now() + MARK_MS; return true; } catch (e) {
    if (marks.get(key) === m) { marks.delete(key); put(was); } // it was not changed again meanwhile
    useDeck.getState().notify({ tone: 'bad', text: (e as Error).message });
    return false;
  }
}
export async function setArchived(x: SessionSummary, on: boolean, quiet = false): Promise<void> {
  const done = await mark(x, y => (on ? { archivedAt: Date.now() } : { pinnedAt: y.pinnedAt }), () => api.archive(x.host, x.sid, on));
  if (done && on && !quiet) useDeck.getState().notify({ id: `arch-${x.sid}`, tone: 'info', text: x.state === 'needs' ? `${x.name} goes to the archive once it has its answer` : `${x.name} is in the archive`, action: { label: 'Undo', run: () => void setArchived(x, false, true) } });
}
/** Of the front page's: a session like the rest, and back. */
export async function setKept(x: SessionSummary, on: boolean): Promise<boolean> {
  const put = (kept: boolean): void => { const s = useDeck.getState(), h = hostOf(s, x.host); if (h) s.patchHost(x.host, { sessions: h.sessions.map(y => (y.sid === x.sid && y.quick ? { ...y, quick: { text: y.quick.text, at: y.quick.at, ...(kept ? { kept: true as const } : {}) } } : y)) }); };
  put(on);
  try { await api.quick(x.host, x.sid, on); return true; } catch (e) { put(!on); useDeck.getState().notify({ tone: 'bad', text: (e as Error).message }); return false; }
}
export async function setPinned(x: SessionSummary, on: boolean): Promise<void> { await mark(x, y => (on ? { pinnedAt: Date.now() } : { archivedAt: y.archivedAt }), () => api.pin(x.host, x.sid, on)); }

/** First layout for a tab: the two sessions most worth seeing. */
export function seedLayout(s: DeckState): Node | null {
  if (s.tab === 'front') return null;
  if (s.layouts[s.tab] && L.leaves(s.layouts[s.tab]!).some(l => l.content)) return null;
  const pick = sessionsFor(s, s.tab).slice(0, 2).map(x => ({ type: 'chat' as const, host: x.host, sid: x.sid }));
  if (!pick.length) return null;
  const a = L.leaf(pick[0]!);
  return pick[1] && s.area.w >= L.MIN_W * 2 + L.GUTTER + 40 ? L.split('row', a, L.leaf(pick[1])) : a;
}

export const isPhone = (): boolean => typeof matchMedia !== 'undefined' && matchMedia('(max-width: 719px)').matches;
