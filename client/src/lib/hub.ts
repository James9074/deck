// On a hub no server is this page's own. What a node learns from its own socket is asked for here: which servers there are, which of
// them the hub can reach, and whether the hub itself still answers. It asks often while something is away or about to come, else rarely.

import type { HubNode } from '@shared/types.ts';
import { api, ApiError } from './api.ts';
import { usableId } from './clean.ts';
import { lookAgain, refreshMe, socketFor } from './deck.ts';
import { isLive, useInvite } from './invite.ts';
import * as L from './layout.ts';
import { quietly } from './nav.ts';
import { GRACE_MS, isOnline, useDeck, type HostEntry } from './store.ts';

const QUICK_MS = 1000, SOON_MS = 2500, CALM_MS = 10_000, RARE_MS = 30_000, RECENT_MS = 60_000;

/** Away for long enough to say so. One that has not been heard from yet is, after a few tries. */
export const isGone = (h: HostEntry, now: number): boolean => !isOnline(h) && (now - h.link.since >= GRACE_MS || (!h.loaded && h.link.attempts >= 3));

/** When to ask next. */
export function nextAsk(hosts: readonly HostEntry[], lost: number, invited: boolean, now: number): number {
  const down = hosts.filter(h => h.link.state !== 'open');
  if (lost || invited || !hosts.length) return SOON_MS;
  if (!down.length) return RARE_MS; // one may join with a code from another browser
  const ago = now - Math.max(...down.map(h => h.link.since));
  return ago < GRACE_MS ? QUICK_MS : ago < RECENT_MS ? SOON_MS : CALM_MS;
}

const told = (n: HubNode | undefined): string => JSON.stringify(n?.online ? { ...n, lastSeen: 0 } : n ?? null); // one that is here is seen all the time
/** What the hub said, on the servers that are there. In its order. */
export function withNodes(hosts: readonly HostEntry[], nodes: readonly HubNode[]): HostEntry[] {
  const by = new Map(nodes.map(n => [n.id, n])), place = new Map(nodes.map((n, i) => [n.id, i])), at = (h: HostEntry): number => place.get(h.id) ?? nodes.length;
  return hosts.map(h => { const n = by.get(h.id); return told(h.node) === told(n) ? h : { ...h, node: n, name: n?.name ?? h.name }; }).sort((a, b) => at(a) - at(b));
}
/** What shows of a server. The ones the hub cannot reach have no socket to say since when. */
export function marked(h: HostEntry, now: number): HostEntry {
  const gone = isGone(h, now), n = h.node;
  const away = gone && n && !n.online && h.link.state !== 'open' && (h.info?.status !== 'offline' || h.info.lastSeen !== n.lastSeen);
  return gone === h.gone && !away ? h : { ...h, gone, ...(away ? { info: { ...(h.info ?? { id: h.id, name: h.name }), status: 'offline' as const, lastSeen: n.lastSeen } } : {}) };
}
const moved = (a: readonly HostEntry[], b: readonly HostEntry[]): boolean => a.length !== b.length || a.some((x, i) => x !== b[i]);

export function installHub(): () => void {
  let ended = false, asking = false, timer: ReturnType<typeof setTimeout> | undefined, grace: ReturnType<typeof setTimeout> | undefined;
  const state = useDeck.getState, visible = () => document.visibilityState === 'visible';

  const mark = (): void => {
    const now = Date.now(), { hosts } = state(), next = hosts.map(h => marked(h, now));
    clearTimeout(grace);
    const left = next.filter(h => !h.gone && !isOnline(h)).map(h => h.link.since + GRACE_MS - now);
    if (left.length) grace = setTimeout(mark, Math.max(0, Math.min(...left)) + 20);
    if (moved(hosts, next)) useDeck.setState({ hosts: next });
  };
  const plan = (): void => {
    clearTimeout(timer);
    const ms = ended || asking || !visible() ? null : nextAsk(state().hosts, state().lost, isLive(useInvite.getState().at), Date.now());
    if (ms !== null) timer = setTimeout(() => void ask(), ms);
  };
  const ask = async (): Promise<void> => {
    if (asking || ended) return;
    asking = true;
    try {
      const nodes = (await api.nodes()).filter(n => usableId(n.id));
      if (ended) return;
      const { hosts } = state();
      if (nodes.length !== hosts.length || nodes.some(n => !hosts.some(h => h.id === n.id))) await refreshMe();
      const next = withNodes(state().hosts, nodes);
      useDeck.setState({ lost: 0, ...(moved(state().hosts, next) ? { hosts: next } : {}) });
      for (const h of next) if (h.node?.online && h.link.state === 'retrying') socketFor(h.id)?.nudge();
    } catch (e) {
      const gone = e instanceof ApiError && (e.status === 0 || e.status === 404 || e.status >= 500); // 404: a proxy that has nothing behind it
      if (gone && !ended && !state().lost) useDeck.setState({ lost: Math.max(0, ...state().hosts.filter(h => h.link.state !== 'open').map(h => h.link.since)) || Date.now() });
    } finally { asking = false; plan(); }
  };

  const unsub = useDeck.subscribe((s, was) => {
    if (s.hosts === was.hosts) return;
    mark();
    const links = s.hosts.map(h => [h.link.state, was.hosts.find(x => x.id === h.id)?.link.state]);
    if (links.some(([now, then]) => now === 'open' && then === 'retrying')) lookAgain();
    if (links.some(([now, then]) => now !== then)) plan();
  });
  const unsubInvite = useInvite.subscribe((s, was) => { if (s.at !== was.at) plan(); });
  const looked = (): void => { if (visible()) { lookAgain(); void ask(); } else clearTimeout(timer); };
  document.addEventListener('visibilitychange', looked);
  addEventListener('online', looked);
  mark();
  void ask();
  return () => { ended = true; unsub(); unsubInvite(); clearTimeout(timer); clearTimeout(grace); document.removeEventListener('visibilitychange', looked); removeEventListener('online', looked); };
}

/** A server one place to the left or to the right, in every browser. The first one is where things start. */
export async function moveServer(id: string, by: -1 | 1): Promise<void> {
  const { hosts, notify } = useDeck.getState(), ids = hosts.map(h => h.id), i = ids.indexOf(id), to = i + by;
  if (i < 0 || to < 0 || to >= ids.length) return;
  [ids[i], ids[to]] = [ids[to]!, ids[i]!];
  try {
    const nodes = (await api.orderNodes(ids)).filter(n => usableId(n.id)), now = useDeck.getState().hosts, next = withNodes(now, nodes);
    if (moved(now, next)) useDeck.setState({ hosts: next });
  } catch (e) { notify({ tone: 'bad', text: `Couldn’t move ${hosts[i]!.name}: ${(e as Error).message}` }); }
}

/** A server that left the hub takes its panes with it. */
export function dropPanes(host: string): void {
  const { layouts } = useDeck.getState();
  quietly(() => useDeck.setState({ layouts: Object.fromEntries(Object.entries(layouts).filter(([tab]) => tab !== host).map(([tab, n]) => [tab, L.leaves(n).reduce((x, l) => (l.content?.host === host ? L.close(x, l.id) : x), n)])) }));
}
