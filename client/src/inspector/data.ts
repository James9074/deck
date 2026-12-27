// Hooks over the socket feeds and the REST calls. Each one keeps what it already has while it asks again, and says when it could not.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AgentsFeed, AgentSummary, Diff, DirListing, FileContent, Item, ItemDetail, MadeFeed, SessionSummary, SourceRef, WorkflowSummary } from '@shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { loadOlder, useAgents, useMade } from '../lib/feeds.ts';
import { isHere, sessionOf, useDeck } from '../lib/store.ts';
import type { TranscriptState } from '../lib/transcript.ts';
import { isChange } from './logic.ts';
import { lookedBefore } from './since.ts';

export const useSession = (host: string, sid: string): SessionSummary | undefined => useDeck(s => sessionOf(s, host, sid));
export const useOnline = (host: string): boolean => useDeck(s => { const h = s.hosts.find(x => x.id === host); return !!h && isHere(h); });

/* One clock for everything that counts seconds; it stops when nothing does. */
let tick = Date.now(), ticking: ReturnType<typeof setInterval> | undefined;
const watchers = new Set<() => void>();
const onTick = (cb: () => void): (() => void) => {
  watchers.add(cb);
  if (!ticking) { tick = Date.now(); ticking = setInterval(() => { tick = Date.now(); for (const w of [...watchers]) w(); }, 1000); }
  return () => { watchers.delete(cb); if (!watchers.size) { clearInterval(ticking); ticking = undefined; } };
};
const never = (): (() => void) => () => {};
const readTick = (): number => tick;
const zero = (): number => 0;
/** Now, once a second, while `on`. Otherwise the time this was first shown. */
export function useNow(on: boolean): number {
  const [still] = useState(() => Date.now()), t = useSyncExternalStore(on ? onTick : never, on ? readTick : zero);
  return on ? Math.max(t, still) : still;
}

/** The latest value, changed at most every `ms`. */
export function useCalm<T>(value: T, ms = 250): T {
  const [shown, set] = useState(value), last = useRef(0), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), latest = useRef(value);
  latest.current = value;
  useEffect(() => {
    if (shown === value || timer.current) return;
    const run = () => { timer.current = undefined; last.current = Date.now(); set(() => latest.current); };
    const wait = ms - (Date.now() - last.current);
    if (wait <= 0) run(); else timer.current = setTimeout(run, wait);
  }, [value, shown, ms]);
  useEffect(() => () => { clearTimeout(timer.current); timer.current = undefined; }, []);
  return shown;
}

export interface Crew extends AgentsFeed { loaded: boolean; byId: ReadonlyMap<string, AgentSummary>; flowById: ReadonlyMap<string, WorkflowSummary> }
/** Agents and workflows of a session. A row keeps its identity while nothing it shows has changed, so it does not render again. */
export function useCrew(host: string, sid: string): Crew {
  const f = useAgents(host, sid), { agents, workflows, rev } = f, more = !!f.older, loaded = f.loaded && !more;
  useEffect(() => { if (more) loadOlder(host, sid); }, [more, host, sid]); // whoever looks into a session may look at anything in it
  const prev = useRef<ReadonlyMap<string, AgentSummary>>(new Map());
  const crew = useMemo<Crew>(() => {
    const old = prev.current, kept = agents.map(a => { const o = old.get(a.id); return o && sameAgent(o, a) ? o : a; });
    prev.current = new Map(kept.map(a => [a.id, a]));
    return { sid, rev, agents: kept, workflows, loaded, byId: prev.current, flowById: new Map(workflows.map(w => [w.id, w])) };
  }, [sid, agents, workflows, rev, loaded]);
  return useCalm(crew);
}
const sameAgent = (a: AgentSummary, b: AgentSummary): boolean =>
  a.status === b.status && a.line === b.line && a.label === b.label && a.startedAt === b.startedAt && a.endedAt === b.endedAt && a.toolCalls === b.toolCalls && a.tokens === b.tokens && a.error === b.error
  && a.latestMedia?.id === b.latestMedia?.id && a.model?.id === b.model?.id && a.made.images === b.made.images && a.made.files === b.made.files && a.phase === b.phase && a.parentAgentId === b.parentAgentId;

export interface Made extends MadeFeed { loaded: boolean }
export function useMadeCalm(host: string, sid: string): Made {
  const { media, files, rev, loaded } = useMade(host, sid);
  const now = useMemo<Made>(() => ({ sid, media, files, rev, loaded }), [sid, media, files, rev, loaded]);
  return useCalm(now, 500);
}

/** The given order the first time; after that everything keeps its place and what is new comes last. */
export function useSteady<T extends { id: string }>(xs: readonly T[]): readonly T[] {
  const order = useRef<Map<string, number>>(new Map());
  return useMemo(() => {
    const at = order.current;
    for (const x of xs) if (!at.has(x.id)) at.set(x.id, at.size);
    return [...xs].sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  }, [xs]);
}

/** Load earlier pages until something is found. Gives up at the beginning, on an error, or after a long way back. */
export function useUntil(t: TranscriptState & { loadEarlier: () => Promise<void> }, found: boolean): 'found' | 'looking' | 'gone' | 'failed' {
  const pages = useRef(0);
  const looking = !found && !t.error && t.hasEarlier && pages.current < 80;
  useEffect(() => { if (looking && !t.loading) { pages.current++; void t.loadEarlier(); } });
  return found ? 'found' : looking || t.loading ? 'looking' : t.error ? 'failed' : 'gone';
}

/* ------------------------------------------------------------------ calls */

export interface Asked<T> { data?: T; error?: string; code?: string; gone?: boolean; loading: boolean; again: () => void }
interface AskState<T> { key: string | null; data?: T; error?: string; code?: string; gone?: boolean; loading: boolean }
/**
 * One REST call, asked again when `key` changes or `again` is called. `same` says which keys are about the same thing: what was there
 * then stays until the answer replaces it.
 */
export function useAsk<T>(key: string | null, ask: (signal: AbortSignal) => Promise<T>, o: { seed?: T; same?: string } = {}): Asked<T> {
  const about = o.same ?? key;
  const [s, set] = useState<AskState<T> & { about: string | null }>({ key, about, data: o.seed, loading: key !== null && o.seed === undefined });
  const [n, setN] = useState(0), fn = useRef(ask), seed = useRef(o.seed);
  fn.current = ask; seed.current = o.seed;
  useEffect(() => {
    if (key === null) return;
    const c = new AbortController();
    set(old => (old.about === about ? { ...old, key, loading: true } : { key, about, data: seed.current, loading: true }));
    fn.current(c.signal).then(
      data => { if (!c.signal.aborted) set({ key, about, data, loading: false }); },
      (e: unknown) => { if (!c.signal.aborted) set(old => ({ ...old, key, about, loading: false, error: (e as Error).message, code: e instanceof ApiError ? e.code : undefined, gone: e instanceof ApiError && e.status === 404 })); },
    );
    return () => c.abort();
  }, [key, about, n]);
  const again = useCallback(() => setN(x => x + 1), []);
  const mine = s.about === about;
  return { data: mine ? s.data : o.seed, error: mine && !s.loading ? s.error : undefined, code: mine && !s.loading ? s.code : undefined, gone: mine && !s.loading ? s.gone : undefined, loading: mine ? s.loading : key !== null, again };
}

const kept = new Map<string, ItemDetail>(); // finished steps, so Back and Next are instant
const keep = (k: string, d: ItemDetail): void => { kept.delete(k); kept.set(k, d); if (kept.size > 80) kept.delete(kept.keys().next().value!); };
const done = (i: Item): boolean => (i.k === 'tool' ? i.status !== 'running' && i.status !== 'waiting' : i.k === 'shell' ? !i.running : true);
const itemKey = (host: string, src: SourceRef, id: string): string => `${host}\n${src.sid}\n${src.agentId ?? ''}\n${id}`;
/** A step in full. Asked again whenever the live record of it changes. */
export function useDetail(host: string, src: SourceRef, id: string | null, live?: Item): Asked<ItemDetail> {
  const base = itemKey(host, src, id ?? '');
  const stamp = !live ? '' : live.k === 'tool' ? `${live.status} ${live.outputLines} ${live.durMs ?? ''}` : live.k === 'shell' ? String(live.running) : '';
  return useAsk<ItemDetail>(id === null ? null : `${base}\n${stamp}`, async signal => {
    const d = await api.item(host, src, id!, signal);
    if (done(d.item)) keep(base, d);
    return d;
  }, { seed: kept.get(base), same: base });
}
/** A file knows the calls that touched it, but not which transcript each is in, so ask each in turn. */
export async function findItem(host: string, sources: readonly SourceRef[], id: string, signal: AbortSignal): Promise<{ detail: ItemDetail; src: SourceRef } | null> {
  for (const src of sources) { const have = kept.get(itemKey(host, src, id)); if (have) return { detail: have, src }; }
  for (const src of sources) {
    try { const detail = await api.item(host, src, id, signal); if (done(detail.item)) keep(itemKey(host, src, id), detail); return { detail, src }; }
    catch (e) { if (!(e instanceof ApiError) || e.status !== 404) throw e; }
  }
  return null;
}

export const useListing = (host: string, path: string | undefined, stamp: string | number = ''): Asked<DirListing> => useAsk(path === undefined ? null : `${host}\n${path}\n${stamp}`, s => api.list(host, path!, s), { same: `${host}\n${path}` });
export const useFile = (host: string, path: string | null, stamp: string | number = ''): Asked<FileContent> => useAsk(path === null ? null : `${host}\n${path}\n${stamp}`, s => api.read(host, path!, s), { same: `${host}\n${path}` });

/* ---------------------------------------------------------------- changes */

export interface Changes { net?: Diff[]; gitRoot?: string; at: number; loading: boolean; error?: string; checked: boolean }
class ChangesBox {
  state: Changes = { at: 0, loading: false, checked: false };
  cwd: string | undefined;
  home: string | undefined;
  private again = false;
  private subs = new Set<() => void>();
  private readonly host: string;
  private readonly sid: string;
  constructor(host: string, sid: string) { this.host = host; this.sid = sid; }
  get = (): Changes => this.state;
  subscribe = (cb: () => void): (() => void) => { this.subs.add(cb); return () => { this.subs.delete(cb); }; };
  private set(p: Partial<Changes>): void { this.state = { ...this.state, ...p }; for (const s of [...this.subs]) s(); }
  load = async (): Promise<void> => {
    if (this.state.loading) { this.again = true; return; } // something changed while this was being read
    this.set({ loading: true });
    // nothing is compared in the home folder, whatever repository it may be
    const root = this.cwd && this.cwd !== this.home ? api.list(this.host, this.cwd).then(l => l.git?.root, () => undefined) : Promise.resolve(undefined);
    try { const [net, gitRoot] = await Promise.all([api.changes(this.host, this.sid), root]); this.set({ net, gitRoot, at: Date.now(), loading: false, error: undefined, checked: true }); }
    catch (e) { this.set({ loading: false, error: (e as Error).message, checked: true }); }
    if (this.again) { this.again = false; setTimeout(() => void this.load(), 1500); }
  };
}
const boxes = new Map<string, ChangesBox>();
/** What git says about the session's folder, shared by everything that shows it, and asked again a moment after a file changes. */
export function useChanges(host: string, sid: string, cwd: string | undefined, files: MadeFeed['files'], on: boolean): Changes & { again: () => void } {
  const key = `${host}\n${sid}`;
  const box = useMemo(() => {
    let b = boxes.get(key);
    if (!b) { b = new ChangesBox(host, sid); boxes.set(key, b); if (boxes.size > 24) boxes.delete(boxes.keys().next().value!); }
    return b;
  }, [key, host, sid]);
  const home = useDeck(s => s.hosts.find(h => h.id === host)?.info?.home);
  if (cwd) { box.cwd = cwd; box.home = home; }
  const state = useSyncExternalStore(box.subscribe, box.get);
  const stamp = useMemo(() => files.reduce((n, f) => (isChange(f) ? Math.max(n, f.lastTs) : n), 0), [files]);
  const seen = useRef(stamp);
  useEffect(() => { if (on && cwd && Date.now() - box.state.at > 3000) void box.load(); }, [box, on, cwd]);
  useEffect(() => {
    if (!on || stamp === seen.current) return;
    seen.current = stamp;
    const t = setTimeout(() => void box.load(), 1500);
    return () => clearTimeout(t);
  }, [box, on, stamp]);
  return { ...state, again: () => void box.load() };
}

/** When this session was last looked at before now, as it was when the view opened. */
export function useSince(host: string, sid: string): { at: number; known: boolean } {
  const [since] = useState(() => { const t = lookedBefore(host, sid); return { at: t ?? Date.now(), known: t !== undefined }; });
  return since;
}
