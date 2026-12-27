// Wires the sockets to the store, and decides when a refresh is worth mentioning.

import { useEffect, useRef } from 'react';
import type { BuildId, Channel, ServerMsg, SessionSummary } from '@shared/types.ts';
import { PROTOCOL } from '@shared/types.ts';
import { api, setSoonBack, setUnauthorizedHandler } from './api.ts';
import { adoptIds } from './adopt.ts';
import { restorePlace } from './nav.ts';
import { comeBack, takeRefusal } from './signin.ts';
import { HostSocket, socketUrl } from './socket.ts';
import { usableId } from './clean.ts';
import { hostOf, useDeck, withMarks, withoutTests } from './store.ts';
import { touchFirst } from './touch.ts';

/** The build this page was served from. The server writes it into index.html; absent in development. */
export function ownBuild(): BuildId | null {
  try { const raw = document.querySelector<HTMLMetaElement>('meta[name="deck-build"]')?.content; return raw ? (JSON.parse(raw) as BuildId) : null; } catch { return null; }
}

const sockets = new Map<string, HostSocket>();
export const socketFor = (host: string): HostSocket | undefined => sockets.get(host);

export async function boot(): Promise<void> {
  setUnauthorizedHandler(() => { if (useDeck.getState().authed) useDeck.setState({ authed: false }); });
  const hash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (hash) { history.replaceState(null, '', location.pathname); try { await api.login(hash); } catch { /* the login page will say why */ } }
  else takeRefusal();
  await refreshMe();
}

export async function refreshMe(): Promise<void> {
  try { await takeMe(); } catch { setTimeout(() => void refreshMe(), 2000); } // the server may be restarting
}

/** Signed out, and looked at again: the sign-in may have happened in another window of this browser. */
export function lookIn(): void { if (useDeck.getState().authed === false && Date.now() - looked > 1000) void takeMe().catch(() => { /* the next look */ }); }

async function takeMe(): Promise<void> {
  const got = await api.me(), hub = got.mode === 'hub', me = { ...got, hosts: got.hosts.filter(h => usableId(h.id)) };
  looked = Date.now();
  if (!me.authed) { useDeck.setState({ authed: false, hub, signIn: me.signIn }); return; }
  if (!useDeck.getState().authed) { adoptIds(me.hosts); comeBack(); restorePlace(); }
  const s = useDeck.getState(), known = (id: string) => s.hosts.find(x => x.id === id);
  useDeck.setState({
    authed: true, hub, voice: me.voice === true, build: me.build, refused: '',
    hosts: me.hosts.map(h => {
      const k = known(h.id);
      return k ? (hub && k.name !== h.name ? { ...k, name: h.name } : k) : { id: h.id, name: h.name, self: h.self, link: { state: 'connecting', since: Date.now(), restarting: false, attempts: 0 }, sessions: [], loaded: false, shells: [] };
    }),
    tab: s.tab === 'all' || s.tab === 'front' || me.hosts.some(h => h.id === s.tab) ? s.tab : 'all',
  });
  for (const h of me.hosts) connect(h.id);
  for (const [id, sock] of sockets) if (!me.hosts.some(h => h.id === id)) { sock.stop(); sockets.delete(id); lists.delete(id); }
  if (hub) checkBuild(me.build);
}

const NAMED_MS = 11_000; // the hub asks its servers every ten seconds
/** A server has another name now. */
function lookSoon(): void { setTimeout(() => { void takeMe().catch(() => { /* the next look */ }); }, NAMED_MS); }

const LOOK_MS = 60_000;
let looked = 0, look: ReturnType<typeof setTimeout> | undefined;
/** On a hub no socket is the hub's own, so it has to be asked whether it was updated. Once a minute at most; what comes sooner waits. */
export function lookAgain(): void {
  if (!useDeck.getState().hub || look) return;
  look = setTimeout(() => { look = undefined; void takeMe().catch(() => { /* it is restarting: the next reconnect asks again */ }); }, Math.max(0, looked + LOOK_MS - Date.now()));
}

const lists = new Map<string, SessionSummary[]>(); // as the servers have them
useDeck.subscribe((s, was) => { if (s.prefs.tests !== was.prefs.tests) for (const [id, l] of lists) s.patchHost(id, { sessions: withMarks(id, withoutTests(l, s.prefs.tests)) }); });

const BACK_MS = 20_000;
setSoonBack(id => { const h = hostOf(useDeck.getState(), id); return !!h && (h.link.state === 'open' || (h.loaded && Date.now() - h.link.since < BACK_MS)); });

function connect(id: string): void {
  if (sockets.has(id)) return;
  const s = new HostSocket(id, socketUrl(id));
  sockets.set(id, s);
  const patch = useDeck.getState().patchHost;
  s.onLink(link => patch(id, { link }));
  s.onHello(build => { patch(id, { build }); if (hostOf(useDeck.getState(), id)?.self) checkBuild(build); }); // others can run another release; only who served this page counts
  s.subscribe({ c: 'sessions' }, m => { if (m.t === 'sessions') { lists.set(id, m.sessions); patch(id, { sessions: withMarks(id, withoutTests(m.sessions)), loaded: true }); } });
  s.subscribe({ c: 'host' }, m => {
    if (m.t !== 'host') return;
    const { hosts, hub } = useDeck.getState(), h = hosts.find(x => x.id === id);
    // On a hub the hub says what its servers are called: two that read the same would have someone type into the wrong one.
    patch(id, { info: m.info.sessions ? { ...m.info, sessions: withoutTests(m.info.sessions) } : m.info, ...(!hub && (m.info.named || h?.self) ? { name: m.info.name } : {}) });
    if (hub && m.info.named && h?.info && h.info.name !== m.info.name) lookSoon();
  });
  s.subscribe({ c: 'shells' }, m => { if (m.t === 'shells') patch(id, { shells: m.shells }); });
  s.subscribe({ c: 'update' }, m => { if (m.t === 'update') patch(id, { update: m.state }); });
  s.start();
}

/** Subscribe a component to a channel for as long as it is mounted. */
export function useChannel(host: string | undefined, ch: Channel | null, onMsg: (m: Exclude<ServerMsg, { t: 'hello' } | { t: 'pong' }>) => void): void {
  const cb = useRef(onMsg); cb.current = onMsg;
  const key = ch ? JSON.stringify(ch) : '';
  useEffect(() => {
    if (!host || !key) return;
    return sockets.get(host)?.subscribe(JSON.parse(key) as Channel, m => cb.current(m));
  }, [host, key]);
}

/* ------------------------------------------------------------------ updates */

let pending: { build: BuildId; must: boolean } | null = null;
const mine = typeof document === 'undefined' ? null : ownBuild();

/** Things that must not be interrupted by a reload: each returns true while it is busy. */
export const reloadGuards = new Set<() => boolean>();

function checkBuild(build: BuildId): void {
  if (!mine || mine.dev || build.dev) return;
  if (build.client === mine.client && build.protocol === PROTOCOL) { if (pending) { pending = null; useDeck.getState().dismiss('refresh'); } return; }
  pending = { build, must: build.protocol !== PROTOCOL };
  useDeck.getState().notify({
    id: 'refresh', sticky: true, tone: pending.must ? 'bad' : 'info', // said above the session list (Sidebar.tsx)
    text: pending.must ? 'The deck was updated. Refresh to continue.' : 'New version ready',
    action: { label: 'Refresh', run: () => location.reload() },
  });
}

/** A newer page than this one is there. */
export const refreshWaits = (s: { notices: readonly { id: string }[] }): boolean => s.notices.some(n => n.id === 'refresh');

let hiddenSince = 0;
const TICK_MS = 2000, JUMP_MS = 4000, REST_MS = 20_000;
if (typeof document !== 'undefined') {
  const visible = (): boolean => document.visibilityState === 'visible';
  const wake = (): void => { for (const s of sockets.values()) s.wake(); };
  // a page nobody looks at is told nothing it would only draw: on a computer the tab's title still counts, on a phone only notifications do
  const keep = (ch: Channel): boolean => ch.c === 'sessions' && (useDeck.getState().prefs.notify || !touchFirst());
  let resting: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener('visibilitychange', () => {
    hiddenSince = visible() ? 0 : Date.now();
    clearTimeout(resting);
    if (hiddenSince) { resting = setTimeout(() => { for (const s of sockets.values()) s.rest(keep); }, REST_MS); clearInterval(ticking); } else { watch(); wake(); }
  });
  document.addEventListener('resume', wake);
  addEventListener('online', wake);
  addEventListener('pageshow', wake);
  const net = (navigator as { connection?: EventTarget & { type?: string } } | undefined)?.connection;
  let type = net?.type;
  net?.addEventListener?.('change', () => { if (net.type !== type) { type = net.type; wake(); } }); // its estimates change all the time
  // A laptop that is opened again may tell the page nothing at all.
  let tick = 0, ticking: ReturnType<typeof setInterval> | undefined;
  const watch = (): void => { clearInterval(ticking); tick = Date.now(); ticking = setInterval(() => { const now = Date.now(), slept = now - tick > TICK_MS + JUMP_MS; tick = now; if (slept && visible()) wake(); }, TICK_MS); };
  watch();
  // reload by itself only when nobody is looking and nothing is in flight; drafts and layout are restored
  setInterval(() => {
    if (pending && hiddenSince && Date.now() - hiddenSince > 60_000 && ![...reloadGuards].some(g => g())) location.reload();
  }, 15_000);
}
