import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubNode, Me } from '../../shared/types.ts';
import { boot, refreshMe } from '../../client/src/lib/deck.ts';
import { focusedPlace, openSpawn, useOverlay } from '../../client/src/app/overlays.ts';
import { dropPanes, installHub, isGone, marked, moveServer, nextAsk, withNodes } from '../../client/src/lib/hub.ts';
import { NEW, startOn } from '../../client/src/dialogs/ask.ts';
import { resetDrafts, writeDraft } from '../../client/src/lib/drafts.ts';
import { arrival, clock, codeText, endsAt, ensureInvite, joinCommand, newInvite, setupCommand, useInvite } from '../../client/src/lib/invite.ts';
import * as L from '../../client/src/lib/layout.ts';
import { comeBack, keepPlace } from '../../client/src/lib/signin.ts';
import { homeHost, isHere, isOnline, tabsOf, useDeck, type HostEntry } from '../../client/src/lib/store.ts';
import { tidyNode } from '../../client/src/settings/node.ts';

const MIN = 60_000;
const entry = (id: string, o: Partial<HostEntry> & { state?: HostEntry['link']['state']; since?: number; attempts?: number } = {}): HostEntry => {
  const { state = 'open', since = 0, attempts = 0, ...rest } = o;
  return { id, name: id, self: false, link: { state, since, restarting: false, attempts }, sessions: [], loaded: true, shells: [], ...rest };
};
const node = (id: string, o: Partial<HubNode> = {}): HubNode => ({ id, name: id, joinedAt: 1, keyAt: 1, online: true, ...o });

describe('what shows of a server on a hub', () => {
  it('is away after ten seconds, so a restart is nothing', () => {
    const h = entry('mac', { state: 'retrying', since: 1000 });
    expect(isGone(h, 10_900)).toBe(false);
    expect(isGone(h, 11_000)).toBe(true);
    expect(isGone(entry('mac'), 99_000)).toBe(false);
  });
  it('is away after three tries, when it has not been heard from: an update may be under way', () => {
    expect(isGone(entry('mac', { loaded: false, state: 'connecting' }), 9000)).toBe(false);
    for (const [attempts, gone] of [[1, false], [2, false], [3, true]] as const) expect(isGone(entry('mac', { loaded: false, state: 'retrying', since: 8000, attempts }), 9000)).toBe(gone);
    expect(isGone(entry('mac', { loaded: false, state: 'retrying', since: 0, attempts: 1 }), 11_000)).toBe(true);
  });
  it('can be used until then', () => {
    const h = marked(entry('mac', { state: 'retrying', since: 1000 }), 9000); expect([isOnline(h), isHere(h)]).toEqual([false, true]); expect(isHere(marked(h, 11_000))).toBe(false);
    expect([isHere(entry('mac')), isHere(entry('mac', { state: 'retrying' }))]).toEqual([true, false]); // a page of its own server
  });
  it('says since when, from what the hub knows, and nothing changes the second time', () => {
    const h = entry('mac', { state: 'retrying', attempts: 3, loaded: false, node: node('mac', { online: false, lastSeen: 77 }) }), m = marked(h, 9000);
    expect(m).toMatchObject({ gone: true, info: { id: 'mac', status: 'offline', lastSeen: 77 } });
    expect(marked(m, 9000)).toBe(m);
    const up = { ...m, link: { ...m.link, state: 'open' as const }, info: { id: 'mac', name: 'mac', status: 'online' as const } };
    expect(isOnline(marked(up, 9001))).toBe(true);
    expect(marked(up, 9001).gone).toBe(false);
  });
  it('keeps what it last knew of one the hub can reach again but this page cannot yet', () => {
    const h = entry('mac', { state: 'retrying', since: 0, node: node('mac'), info: { id: 'mac', name: 'mac', status: 'online', os: 'macOS 26.3' } });
    expect(marked(h, 9000).info!.status).toBe('online');
  });
  it('puts them in the order of the hub, and leaves alone what has not changed', () => {
    const a = entry('a', { node: node('a', { joinedAt: 5, lastSeen: 1 }) }), b = entry('b'), c = entry('c');
    const out = withNodes([a, b, c, entry('new')], [node('b', { joinedAt: 9 }), node('a', { joinedAt: 5, lastSeen: 2 }), node('c', { joinedAt: 2 })]);
    expect(out.map(h => h.id)).toEqual(['b', 'a', 'c', 'new']);
    expect(out[1]).toBe(a); // one that is here is seen all the time
    expect(withNodes([a, b], []).map(h => h.id)).toEqual(['a', 'b']);
  });
  it('asks while something is away or about to come, and otherwise rarely', () => {
    const on = entry('a'), off = entry('b', { state: 'retrying', since: 0 });
    expect(nextAsk([on], 0, false, 9000)).toBe(30_000);
    expect(nextAsk([on, off], 0, false, 9000)).toBe(1000);
    expect(nextAsk([on, off], 0, false, 11_000)).toBe(2500);
    expect(nextAsk([on, off], 0, false, 2 * MIN)).toBe(10_000);
    expect(nextAsk([on], 5, false, 9000)).toBe(2500);
    expect(nextAsk([on], 0, true, 9000)).toBe(2500);
    expect(nextAsk([], 0, false, 9000)).toBe(2500);
  });
});

describe('without a server of its own', () => {
  it('has All first on a hub, also with one server or none', () => {
    expect(tabsOf({ hub: true, hosts: [] })).toEqual(['all']);
    expect(tabsOf({ hub: true, hosts: [entry('a')] })).toEqual(['all', 'a']);
    expect(tabsOf({ hub: false, hosts: [entry('a')] })).toEqual(['a']);
    expect(tabsOf({ hub: false, hosts: [entry('a'), entry('b')] })).toEqual(['all', 'a', 'b']);
  });
  it('starts where the page is from, else at the first that is there', () => {
    expect(homeHost({ hosts: [entry('a'), entry('b', { self: true, state: 'retrying' })] })).toBe('b');
    expect(homeHost({ hosts: [entry('a', { state: 'retrying' }), entry('b')] })).toBe('b');
    expect(homeHost({ hosts: [entry('a', { state: 'retrying' })] })).toBe('a');
    expect(homeHost({ hosts: [] })).toBeUndefined();
  });
  it('takes the panes of one that left, and no others', () => {
    const chat = (host: string): L.Content => ({ type: 'chat', host, sid: 's' });
    useDeck.setState({ layouts: { all: L.split('row', L.leaf(chat('a'), 'p1'), L.leaf(chat('b'), 'p2')), a: L.leaf(chat('a'), 'p3'), b: L.leaf(chat('b'), 'p4') } });
    dropPanes('a');
    expect(useDeck.getState().layouts).toEqual({ all: L.leaf(chat('b'), 'p2'), b: L.leaf(chat('b'), 'p4') });
  });
});

describe('a server says which hub it joined', () => {
  const raw = (hub?: unknown) => tidyNode({ settings: { name: 'x' }, about: { hostId: 'x', hub } })!.about.hub;
  it('reads it, and what it does not know is not connected', () => {
    expect(raw({ url: 'https://h', status: 'online' })).toEqual({ url: 'https://h', status: 'online', error: undefined });
    expect(raw({ url: 'https://h', status: 'refused', error: 'why' })).toEqual({ url: 'https://h', status: 'refused', error: 'why' });
    expect(raw({ url: 'https://h', status: 'on fire' })!.status).toBe('off');
    expect(raw()).toBeUndefined();
    expect(raw({ status: 'off' })).toBeUndefined();
  });
});

/* -------------------------------------------------------- with a hub there */

let hub: { me: Me; nodes: HubNode[]; fail: boolean; status: number; asked: string[] };
let offs: (() => void)[] = [];
const answer = (method: string, url: string): unknown => {
  if (url === '/api/me') return hub.me;
  if (url === '/api/hub/nodes') return hub.nodes;
  if (url === '/api/hub/invites') return { code: 'ABCDE-12345', expiresAt: Date.now() + 10 * MIN, hub: 'https://deck.example' };
  if (method === 'DELETE') return { ok: true };
  throw new Error(url);
};
class FakeWs {
  static all: FakeWs[] = [];
  url: string; readyState = 0; onopen?: () => void; onmessage?: (e: unknown) => void; onclose?: (e: unknown) => void;
  constructor(url: string) { this.url = url; FakeWs.all.push(this); }
  send(raw: string): void { const m = JSON.parse(raw); if (m.t === 'ping') this.onmessage?.({ data: JSON.stringify({ t: 'pong', at: m.at }) }); }
  close(code = 1000): void { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code }); }
  open(): void { this.readyState = 1; this.onopen?.(); }
}
const last = (id: string): FakeWs => FakeWs.all.filter(w => w.url.endsWith(`/ws/h/${id}`)).at(-1)!;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const page = { hash: '', pathname: '/', search: '', protocol: 'https:', host: 'deck.example', origin: 'https://deck.example' };
const kept = new Map<string, string>(), counts = (url: string): number => hub.asked.filter(x => x === url).length;
const host = (id: string): HostEntry => useDeck.getState().hosts.find(h => h.id === id)!;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  FakeWs.all = []; kept.clear(); page.hash = '';
  hub = { me: { authed: true, host: 'hub', mode: 'hub', signIn: { gitea: true, token: true }, hosts: [{ id: 'mac', name: 'mac', self: false }], build: { sha: 'a', builtAt: 1, client: 'a', protocol: 1 } }, nodes: [node('mac')], fail: false, status: 200, asked: [] };
  vi.stubGlobal('WebSocket', FakeWs);
  vi.stubGlobal('location', page);
  vi.stubGlobal('history', { state: null, replaceState: (_s: unknown, _t: string, url: string) => { page.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } });
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal('addEventListener', () => {});
  vi.stubGlobal('removeEventListener', () => {});
  vi.stubGlobal('fetch', async (url: string, o: { method: string }) => {
    hub.asked.push(url);
    if (hub.fail) throw new TypeError('Failed to fetch');
    if (hub.status !== 200) return { status: hub.status, ok: false, text: async () => '404 page not found' };
    const body = answer(o.method, url);
    return { status: 200, ok: true, text: async () => JSON.stringify(body) };
  });
  useDeck.setState({ authed: null, hub: false, hosts: [], tab: 'all', lost: 0, refused: '', notices: [], layouts: {} });
  useInvite.setState({ at: null, busy: false, error: '', renewed: 0 });
});
afterEach(async () => {
  for (const f of offs) f();
  offs = [];
  hub.me = { ...hub.me, hosts: [] };
  await refreshMe(); // ends the sockets
  vi.useRealTimers(); vi.unstubAllGlobals();
});
const start = async () => { await refreshMe(); offs.push(installHub()); await tick(); };

describe('the page of a hub', () => {
  it('knows it is one, before and after signing in', async () => {
    hub.me = { ...hub.me, authed: false, hosts: [] };
    await refreshMe();
    expect(useDeck.getState()).toMatchObject({ authed: false, hub: true, signIn: { gitea: true, token: true } });
    hub.me = { ...hub.me, authed: true, hosts: [{ id: 'mac', name: 'mac', self: false }] };
    await refreshMe();
    expect(useDeck.getState()).toMatchObject({ authed: true, hub: true, build: { sha: 'a' }, hosts: [{ id: 'mac', self: false }] });
  });
  it('calls a server what the hub calls it, whatever it says of itself, and asks the hub when that changes', async () => {
    await refreshMe();
    hub.me.hosts[0]!.name = 'Mac mini';
    await refreshMe();
    expect(host('mac').name).toBe('Mac mini');
    last('mac').open();
    const says = (name: string): void => last('mac').onmessage!({ data: JSON.stringify({ t: 'host', info: { id: 'other', name, named: true, status: 'online' } }) });
    says('Mac mini');
    says('Desktop\u202e');
    expect(host('mac')).toMatchObject({ name: 'Mac mini', info: { id: 'mac', name: 'Desktop' } });
    hub.me.hosts[0]!.name = 'Desktop (mac)'; // another one is called that
    await tick(11_000);
    expect(host('mac').name).toBe('Desktop (mac)');
  });
  it('leaves out a server whose id every object has something under', async () => {
    hub.me.hosts.push({ id: 'constructor', name: 'x', self: false }, { id: '__proto__', name: 'y', self: false });
    hub.nodes.push(node('constructor'), node('__proto__'));
    await start();
    expect(useDeck.getState().hosts.map(h => h.id)).toEqual(['mac']);
    expect(counts('/api/me')).toBe(1); // and does not ask for it again and again
  });
  it('on a node nothing is asked and names stay', async () => {
    hub.me = { authed: true, host: 'mac', hosts: [{ id: 'mac', name: 'mac', self: true }, { id: 'pi', name: 'pi', self: false }], build: hub.me.build };
    await refreshMe();
    hub.me.hosts[1]!.name = 'other';
    await refreshMe();
    expect(host('pi').name).toBe('pi');
    expect(useDeck.getState().hub).toBe(false);
    await tick(5 * MIN);
    expect(new Set(hub.asked)).toEqual(new Set(['/api/me']));
  });
  it('asks rarely while everything is connected, and soon when something is away', async () => {
    await start();
    last('mac').open();
    await tick(3000);
    const n = counts('/api/hub/nodes');
    await tick(2 * MIN);
    expect(counts('/api/hub/nodes') - n).toBe(4);
    last('mac').close(1006);
    await tick(1100);
    expect(counts('/api/hub/nodes') - n).toBe(5);
  });
  it('shows a server that joined with a code from another browser', async () => {
    await start();
    last('mac').open();
    await tick(3000);
    hub.me = { ...hub.me, hosts: [...hub.me.hosts, { id: 'pi', name: 'Pi', self: false }] }; hub.nodes = [node('mac'), node('pi', { name: 'Pi', joinedAt: 9 })];
    await tick(30_000);
    expect(useDeck.getState().hosts.map(h => h.name)).toEqual(['mac', 'Pi']);
  });
  it('puts a server in another place, where the hub keeps it', async () => {
    const order = (): string[] => useDeck.getState().hosts.map(h => h.id), sent: unknown[] = [];
    hub.me = { ...hub.me, hosts: ['mac', 'desktop', 'pc'].map(id => ({ id, name: id, self: false })) }; hub.nodes = ['mac', 'desktop', 'pc'].map(id => node(id));
    const ask = fetch;
    vi.stubGlobal('fetch', async (url: string, o: { method: string; body?: string }) => {
      if (o.method === 'POST' && url === '/api/hub/nodes') { const ids: string[] = JSON.parse(o.body!).order; sent.push(ids); hub.nodes.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); hub.me = { ...hub.me, hosts: ids.map(id => ({ id, name: id, self: false })) }; return { status: 200, ok: true, text: async () => JSON.stringify(hub.nodes) }; }
      return ask(url, o);
    });
    await start();
    await moveServer('desktop', -1);
    expect([order(), sent]).toEqual([['desktop', 'mac', 'pc'], [['desktop', 'mac', 'pc']]]);
    await moveServer('desktop', -1); await moveServer('pc', 1); await moveServer('nobody', 1); // there is no such place
    expect(sent).toHaveLength(1);
    await refreshMe(); await tick(31_000);
    expect(order()).toEqual(['desktop', 'mac', 'pc']);
    hub.fail = true; vi.stubGlobal('fetch', ask);
    await moveServer('pc', -1);
    expect([order(), useDeck.getState().notices.map(n => n.text)]).toEqual([['desktop', 'mac', 'pc'], [expect.stringContaining('Couldn’t move pc')]]);
    hub.fail = false;
  });
  it('a new session starts on the server of the tab; with all in view on the first that is there, whatever is in focus', async () => {
    const starts = (): string => { openSpawn(); const at = useOverlay.getState().at; useOverlay.setState({ at: null }); return startOn(useDeck.getState().hosts, at?.k === 'spawn' ? at.host : 'none', 'mac'); };
    useDeck.setState({ hub: true, hosts: [entry('desktop'), entry('pc'), entry('mac')], layouts: { all: L.leaf({ type: 'chat', host: 'mac', sid: 's' }, 'p1') }, focusBy: { all: 'p1' } });
    expect([useDeck.getState().focused().content?.host, focusedPlace()?.host, starts()]).toEqual(['mac', 'mac', 'desktop']); // shells and files stay with what is in focus
    writeDraft('pc', NEW, { text: 'Not sent yet', attachments: [], caret: 0 });
    expect(starts()).toBe('pc'); // what was typed is not lost
    useDeck.setState({ tab: 'mac' });
    expect(starts()).toBe('mac');
    resetDrafts();
    useDeck.setState({ tab: 'all', hosts: [entry('desktop', { state: 'retrying' }), entry('pc'), entry('mac')] });
    expect(starts()).toBe('pc');
    useDeck.setState({ tab: 'desktop' });
    expect(starts()).toBe('pc');
  });
  it('tries again at once when the hub has a server back', async () => {
    hub.nodes = [node('mac', { online: false })];
    await start();
    last('mac').close(1006);
    for (let i = 0; i < 8; i++) { await tick(16_000); last('mac').close(1006); }
    const n = FakeWs.all.length;
    await tick(100);
    hub.nodes = [node('mac')];
    await tick(10_500);
    expect(FakeWs.all.length).toBeGreaterThan(n);
  });
  it('shows a server that joined elsewhere, and lets go of one that was removed', async () => {
    hub.me = { ...hub.me, hosts: [] }; hub.nodes = [];
    await start();
    hub.me = { ...hub.me, hosts: [{ id: 'mac', name: 'mac', self: false }] }; hub.nodes = [node('mac')];
    await tick(2600);
    expect(host('mac').node).toMatchObject({ online: true });
    useDeck.setState({ tab: 'mac' });
    last('mac').close(4001);
    hub.me = { ...hub.me, hosts: [] }; hub.nodes = [];
    await tick(2600);
    expect(useDeck.getState()).toMatchObject({ hosts: [], tab: 'all' });
  });
  it('notices that the hub itself is gone, and since when', async () => {
    await start();
    last('mac').open();
    await tick(1000);
    const t = Date.now();
    hub.fail = true;
    last('mac').close(1012);
    await tick(2600);
    expect(useDeck.getState().lost).toBe(t);
    hub.fail = false;
    await tick(2600);
    expect(useDeck.getState().lost).toBe(0);
    last('mac').open();
    await tick(1000);
    hub.status = 404; // the proxy, while the image is replaced
    last('mac').close(1006);
    await tick(2600);
    expect(useDeck.getState().lost).toBeGreaterThan(0);
    hub.status = 200;
    await tick(2600);
    expect(useDeck.getState().lost).toBe(0);
    await tick(MIN); // the look for a new version that follows a reconnect
  });
  it('a server that is away is not the hub being gone', async () => {
    await start();
    hub.nodes = [node('mac', { online: false, lastSeen: 5 })];
    last('mac').close(1006);
    await tick(11_000);
    expect(useDeck.getState().lost).toBe(0);
    expect(host('mac')).toMatchObject({ gone: true, info: { status: 'offline', lastSeen: 5 } });
  });
  it('looks for a new version after a reconnect, once a minute at most', async () => {
    await start();
    last('mac').open();
    const n = counts('/api/me');
    for (let i = 0; i < 5; i++) { last('mac').close(1012); await tick(400); last('mac').open(); await tick(400); }
    expect(counts('/api/me')).toBe(n);
    await tick(MIN);
    expect(counts('/api/me')).toBe(n + 1);
    await tick(5 * MIN);
    expect(counts('/api/me')).toBe(n + 1);
  });
});

describe('a code', () => {
  it('is shown the same way, however the hub wrote it', () => {
    expect(codeText('abcde12345')).toBe('ABCDE-12345');
    expect(codeText('ABCDE-12345')).toBe('ABCDE-12345');
    expect(codeText('short')).toBe('short');
  });
  it('counts down', () => {
    expect([600_000, 581_001, 59_000, 1, 0, -5].map(clock)).toEqual(['10:00', '9:42', '0:59', '0:01', '0:00', '0:00']);
  });
  it('lasts ten minutes when the clocks disagree', () => {
    expect(endsAt(10 * MIN, 0)).toBe(10 * MIN);
    expect(endsAt(7 * MIN, 0)).toBe(7 * MIN);
    expect(endsAt(-3 * MIN, 0)).toBe(10 * MIN);
    expect(endsAt(90 * MIN, 0)).toBe(10 * MIN);
  });
  it('makes the commands', () => {
    const i = { code: 'ABCDE12345', hub: 'https://deck.example', madeAt: 0, expiresAt: 0 };
    expect(joinCommand(i)).toBe('node ~/.local/share/deck/launcher.mjs join https://deck.example ABCDE-12345');
    expect(setupCommand(i).split('\n')).toEqual([expect.stringMatching(/^git clone \S+ && cd deck$/), 'node scripts/launcher.mjs install', joinCommand(i)]);
    expect(joinCommand({ ...i, hub: '' })).toContain(' join https://deck.example ');
  });
  it('is kept while it is good, replaced when it is not, and the old one ends', async () => {
    useDeck.setState({ hosts: [entry('mac', { node: node('mac') })] });
    ensureInvite(); await tick();
    const first = useInvite.getState().at!;
    ensureInvite(); await tick();
    expect(useInvite.getState().at).toBe(first);
    await newInvite(); await tick();
    expect(hub.asked).toEqual(['/api/hub/invites', '/api/hub/invites/ABCDE-12345', '/api/hub/invites']);
    await tick(9 * MIN + 1);
    ensureInvite(); await tick();
    expect(counts('/api/hub/invites')).toBe(3);
  });
  it('counts those nobody asked for', async () => {
    await newInvite(); await newInvite(true); await newInvite(true);
    expect(useInvite.getState().renewed).toBe(2);
    await newInvite();
    expect(useInvite.getState().renewed).toBe(0);
  });
  it('says why there is none', async () => {
    hub.fail = true;
    await newInvite();
    expect(useInvite.getState()).toMatchObject({ at: null, busy: false, error: expect.stringMatching(/reach/) });
  });
  it('knows the server that came with it', () => {
    const i = { code: '', hub: '', madeAt: 50, expiresAt: 0, until: 0 };
    const mac = entry('mac', { node: node('mac') }), pi = entry('pi', { node: node('pi', { online: false }) });
    expect(arrival(i, [mac, pi])).toBeUndefined();
    expect(arrival(i, [mac, pi, entry('new', { node: node('new', { online: false, keyAt: 50 }) })])!.id).toBe('new');
    expect(arrival(i, [mac, entry('pi', { node: node('pi') })])).toBeUndefined(); // it woke up, nothing more
    expect(arrival(i, [entry('mac', { node: node('mac', { keyAt: 51 }) }), pi])!.id).toBe('mac'); // it was here, and joined again
    expect(arrival(i, [mac, entry('new')])).toBeUndefined();
    expect(arrival(null, [mac])).toBeUndefined();
  });
});

describe('signing in through Gitea', () => {
  it('comes back to where a link led', () => {
    page.hash = '#/mac/s1&tab=mac';
    keepPlace();
    page.hash = '';
    comeBack();
    expect(page.hash).toBe('#/mac/s1&tab=mac');
    page.hash = '';
    comeBack();
    expect(page.hash).toBe('');
  });
  it('keeps nothing that is not a place, and an address of its own wins', () => {
    page.hash = '#token=secret';
    keepPlace();
    expect(kept.size).toBe(0);
    kept.set('deck.goto', 'javascript:alert(1)'); page.hash = '';
    comeBack();
    expect(page.hash).toBe('');
    kept.set('deck.goto', '#/mac/s1'); page.hash = '#/mac/s2';
    comeBack();
    expect(page.hash).toBe('#/mac/s2');
  });
  it('says why it did not work, once, and only what it knows', async () => {
    hub.me = { ...hub.me, authed: false, hosts: [] };
    page.hash = '#signin=denied';
    await boot();
    expect(useDeck.getState().refused).toMatch(/not allowed/);
    expect(page.hash).toBe('');
    useDeck.setState({ refused: '' });
    page.hash = '#signin=constructor';
    await boot();
    expect(useDeck.getState().refused).toBe('');
  });
});
