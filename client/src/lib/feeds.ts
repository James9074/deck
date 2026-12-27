// Small hooks over the socket channels.
import { useEffect, useMemo, useState } from 'react';
import { create } from 'zustand';
import type { AgentSummary, AgentsFeed, LiveState, MadeFeed, WorkflowSummary } from '@shared/types.ts';
import { api } from './api.ts';
import { useChannel } from './deck.ts';

const NO_AGENTS: AgentsFeed = { sid: '', rev: -1, agents: [], workflows: [] };
const NO_MADE: MadeFeed = { sid: '', rev: -1, media: [], files: [] };

/* A feed leaves out what is old. All of it, when something asked for it. */
interface Older { agents: ReadonlyMap<string, AgentSummary>; workflows: ReadonlyMap<string, WorkflowSummary>; at: number }
const useOlder = create<Record<string, Older>>(() => ({}));
const asking = new Set<string>(), failed = new Map<string, number>(), AGAIN_MS = 30_000, TRIES = 8;
/** For what a feed does not have because it is too old for it. A request that fails is sent again, at growing distances. */
export function loadOlder(host: string, sid: string): void {
  const key = `${host}/${sid}`, o = useOlder.getState()[key];
  if (asking.has(key) || (o && Date.now() - o.at < AGAIN_MS)) return;
  asking.add(key);
  api.agents(host, sid).then(f => {
    asking.delete(key); failed.delete(key);
    const all = useOlder.getState(), keep = Object.keys(all).length > 6 ? {} : all; // big ones: not many at a time
    useOlder.setState({ ...keep, [key]: { agents: new Map(f.agents.map(x => [x.id, x])), workflows: new Map(f.workflows.map(w => [w.id, w])), at: Date.now() } }, true);
  }, () => { // what is there stays, and what is missing is not said to be gone
    const n = (failed.get(key) ?? 0) + 1;
    failed.set(key, n);
    setTimeout(() => { asking.delete(key); if (n < TRIES) loadOlder(host, sid); else failed.delete(key); }, Math.min(60_000, 1500 * 2 ** n));
  });
}
/** What runs is always in the feed: something older that ran when it was asked for has ended since. */
export const merged = <T extends { id: string; status: string }>(old: ReadonlyMap<string, T>, now: readonly T[]): T[] => { const here = new Set(now.map(x => x.id)); return [...[...old.values()].filter(x => !here.has(x.id)).map(x => (x.status === 'running' || x.status === 'queued' ? { ...x, status: 'done' } : x)), ...now]; };
const byStart = (a: { startedAt?: number }, b: { startedAt?: number }): number => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity);

/** Something has left the feed since all of it was asked for, or ran then and is not in it now. */
export const isBehind = (f: AgentsFeed, o: Pick<Older, 'agents' | 'workflows'>): boolean => {
  if (!f.older) return false;
  const a = new Set(f.agents.map(x => x.id)), w = new Set(f.workflows.map(x => x.id)), ran = (s: string): boolean => s === 'running' || s === 'queued';
  let na = a.size, nw = w.size;
  for (const x of o.agents.values()) if (!a.has(x.id)) { na++; if (ran(x.status)) return true; }
  for (const x of o.workflows.values()) if (!w.has(x.id)) { nw++; if (ran(x.status)) return true; }
  return na < f.agents.length + f.older.agents || nw < f.workflows.length + f.older.workflows;
};
export function useAgents(host: string, sid: string): AgentsFeed & { loaded: boolean } {
  const [f, set] = useState<AgentsFeed>(NO_AGENTS), old = useOlder(s => s[`${host}/${sid}`]);
  useChannel(host, { c: 'agents', sid }, m => { if (m.t === 'agents') set(m.feed); });
  const behind = useMemo(() => !!old && isBehind(f, old), [f, old]);
  useEffect(() => {
    if (!behind) return;
    loadOlder(host, sid);
    const t = setInterval(() => loadOlder(host, sid), 5000);
    return () => clearInterval(t);
  }, [behind, host, sid]);
  return useMemo(() => (f.older && old ? { ...f, older: undefined, agents: merged(old.agents, f.agents).sort(byStart), workflows: merged(old.workflows, f.workflows).sort(byStart), loaded: true } : { ...f, loaded: f.rev >= 0 }), [f, old]);
}

export function useMade(host: string, sid: string): MadeFeed & { loaded: boolean } {
  const [f, set] = useState<MadeFeed>(NO_MADE);
  useChannel(host, { c: 'made', sid }, m => { if (m.t === 'made') set(m.feed); });
  return { ...f, loaded: f.rev >= 0 };
}

/**
 * Live state of a session's terminal. Subscribing keeps an attachment warm, so pass `on` only for a session that is already running:
 * attaching to a dark session would wake it, and looking must never do that.
 */
export function useLive(host: string, sid: string, on: boolean): LiveState | null {
  const [s, set] = useState<LiveState | null>(null);
  useChannel(host, on ? { c: 'live', sid } : null, m => { if (m.t === 'live') set(m.live); });
  return on ? s : null;
}
