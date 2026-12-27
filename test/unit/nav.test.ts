import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as L from '../../client/src/lib/layout.ts';
import { closeInspector, inspect, installInspectorHistory, offScreen, parseHash, useInspector } from '../../client/src/lib/inspect.ts';
import { agentMove, here, installNav, leaveAgent, leavePane, parsePlace, placeText, present, quietly, restorePlace, sameShape, stamp, toPhone, toggleZen } from '../../client/src/lib/nav.ts';
import { useDeck } from '../../client/src/lib/store.ts';

const A = '7c1e40b2-1111-4222-8333-444455556666', B = '9a0b1c2d-1111-4222-8333-444455556666', C = 'c0ffee00-1111-4222-8333-444455556666';
const chat = (sid: string, host = 'mac'): L.Content => ({ type: 'chat', host, sid });

/** A browser's session history, with popstate that arrives later. */
class FakeHistory {
  entries: { state: any; url: string }[] = [{ state: null, url: '/' }];
  at = 0; left = false;
  listeners: { t: string; fn: (e: any) => void }[] = [];
  get state() { return this.entries[this.at]!.state; }
  private put(url: string | undefined) { return url ?? this.entries[this.at]!.url; }
  pushState(state: unknown, _t: string, url?: string) { this.entries = [...this.entries.slice(0, this.at + 1), { state: structuredClone(state), url: this.put(url) }]; this.at++; }
  replaceState(state: unknown, _t: string, url?: string) { this.entries[this.at] = { state: structuredClone(state), url: this.put(url) }; }
  go(n: number) { setTimeout(() => { const to = this.at + n; if (to < 0 || to >= this.entries.length) { this.left ||= to < 0; return; } this.at = to; this.fire('popstate', { state: this.state }); }, 5); }
  back() { this.go(-1); }
  fire(t: string, more: object) {
    let stopped = false;
    const e = { type: t, ...more, stopImmediatePropagation: () => { stopped = true; } };
    (globalThis as any).event = e;
    for (const l of this.listeners.filter(x => x.t === t)) { if (stopped) break; l.fn(e); }
    (globalThis as any).event = undefined;
    return stopped;
  }
}
let h: FakeHistory, offs: (() => void)[] = [], phone = false;
function browser(url = '/', state: unknown = null): void {
  h = new FakeHistory();
  h.entries[0] = { state, url };
  vi.stubGlobal('history', h);
  vi.stubGlobal('location', { get hash() { const u = h.entries[h.at]!.url; return u.includes('#') ? u.slice(u.indexOf('#')) : ''; }, pathname: '/', search: '' });
  vi.stubGlobal('addEventListener', (t: string, fn: any) => h.listeners.push({ t, fn }));
  vi.stubGlobal('removeEventListener', (_t: string, fn: any) => { h.listeners = h.listeners.filter(l => l.fn !== fn); });
}
function start(url?: string, state?: unknown): void { browser(url, state); restorePlace(); offs = [installNav({ phone: () => phone }), installInspectorHistory({ phone: () => phone, enterPane: () => useDeck.setState({ view: 'pane' }) })]; }
function stop(): void { for (const f of offs.reverse()) f(); offs = []; }
const tick = (ms = 20) => vi.advanceTimersByTimeAsync(ms);
const back = async (n = -1) => { h.go(n); await tick(); };
const shown = (): (string | null)[] => L.leaves(useDeck.getState().layout()).map(l => (l.content && 'sid' in l.content ? l.content.sid[0]! + (l.content.type === 'term' ? '!' : '') : null));
const open = async (c: L.Content, where?: any) => { useDeck.getState().open(c, where); await tick(1); };

beforeEach(() => { vi.useFakeTimers(); phone = false; present.clear(); useInspector.setState({ at: null, last: null }); useDeck.setState({ tab: 'all', layouts: {}, focusBy: {}, view: 'list', hosts: [{ id: 'mac' }, { id: 'desktop' }] as any, area: { w: 1400, h: 900 } }); });
afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('addresses', () => {
  const round = (layout: L.Node, tab = 'all', focus = L.leaves(layout)[0]!.id) => { const p = parsePlace('#' + placeText({ tab, layout, focus }))!; return { text: placeText({ tab, layout, focus }), p }; };
  const contents = (n: L.Node) => L.leaves(n).map(l => l.content);
  it('is readable for one session', () => { expect(placeText({ tab: 'all', layout: L.leaf(chat(A)), focus: '' })).toBe(`/mac/${A}`); });
  it('survives a round trip, whatever is in the panes', () => {
    const n = L.split('row', L.split('col', L.leaf(chat(A)), L.leaf({ type: 'term', host: 'mac', sid: B }), 0.3), L.split('col', L.leaf({ type: 'file', host: 'my,box(1)', path: "/a b/(x),y;z&i=1#/~'%é.ts" }), L.split('row', L.leaf({ type: 'shell', host: 'mac', id: 's/1' }), L.leaf({ type: 'inspect', host: 'mac', sid: C, ref: 'eyJr_-' }))), 0.62);
    const { p } = round(n, 'my box', L.leaves(n)[2]!.id);
    expect(contents(p.layout)).toEqual(contents(n));
    expect(p.tab).toBe('my box');
    expect(L.leaves(p.layout).findIndex(l => l.id === p.focus)).toBe(2);
    expect((p.layout as L.Split).ratio).toBe(0.62);
    expect(((p.layout as L.Split).a as L.Split)).toMatchObject({ dir: 'col', ratio: 0.3 });
  });
  it('keeps an empty pane empty', () => { expect(contents(round(L.split('row', L.leaf(chat(A)), L.leaf(null))).p.layout)).toEqual([chat(A), null]); });
  it('takes nothing that is not a place', () => {
    for (const x of ['', '#', '#/', '#/-', '#/mac', '#/mac/', '#/(mac/a', '#/(mac/a,mac/b)x', '#/(mac/a|mac/b)', '#/mac/a/b/c/d/e', '#/mac/a/other', '#/%E0%A4%A/x', '#i=abc', '#token=x', '#/' + '('.repeat(400), `#/(${Array(9).fill('(mac/a').join(',')}`, '#/' + 'x'.repeat(30_000), '#/(mac/a,(mac/b,(mac/c,(mac/d,(mac/e,(mac/f,mac/g))))))']) expect(parsePlace(x), x).toBeNull();
  });
  it('shows nothing twice, and the terminal of a session beside its chat is not the same', () => {
    const p = parsePlace(`#/(mac/${A},(mac/${A};mac/${B}))&f=3`)!;
    expect(contents(p.layout)).toEqual([chat(A), chat(B)]); expect(p.focus).toBe(L.leaves(p.layout)[1]!.id);
    expect(parsePlace(`#/(mac/${A},mac/${A})&f=2`)).toMatchObject({ layout: { kind: 'leaf', content: chat(A) } });
    expect(L.leaves(parsePlace(`#/(mac/${A},mac/${A}/terminal)`)!.layout)).toHaveLength(2);
    expect(parsePlace(`#/(mac/${A},-)&f=2`)).toMatchObject({ layout: { kind: 'split' } });
  });
  it('leaves the Inspector its part', async () => {
    start(); await open(chat(A)); const leaf = here().focus;
    inspect(leaf, 'mac', A, { k: 'session' }); await tick();
    expect(parsePlace(location.hash)).toMatchObject({ layout: { content: chat(A) } });
    expect(parseHash(location.hash)).toMatchObject({ leafId: leaf, sid: A, trail: [{ k: 'session' }] });
  });
});

describe('back and forward', () => {
  it('goes through the sessions one pane has shown', async () => {
    start(); await open(chat(A)); await open(chat(B)); await open(chat(C));
    await back(); expect(shown()).toEqual(['9']);
    await back(); expect(shown()).toEqual(['7']);
    await back(1); await back(1); expect(shown()).toEqual(['c']);
    expect(location.hash).toBe(`#/mac/${C}`);
  });
  it('undoes a split, a close, a swap and the terminal, one at a time', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside');
    const [l, r] = L.leaves(useDeck.getState().layout()); useDeck.getState().moveLeaf(l!.id, r!.id, 'center'); await tick(1); expect(shown()).toEqual(['9', '7']);
    useDeck.getState().setContent(l!.id, { type: 'term', host: 'mac', sid: A }); await tick(1); expect(shown()).toEqual(['9', '7!']);
    useDeck.getState().closeLeaf(l!.id); await tick(1); expect(shown()).toEqual(['9']);
    await back(); expect(shown()).toEqual(['9', '7!']);
    await back(); expect(shown()).toEqual(['9', '7']);
    await back(); expect(shown()).toEqual(['7', '9']);
    await back(); expect(shown()).toEqual(['7']);
    await back(1); expect(shown()).toEqual(['7', '9']);
  });
  it('one click is one entry, even when it changes the tab as well', async () => {
    start(); useDeck.getState().setTab('mac'); await tick(1); await open(chat(A)); const n = h.entries.length;
    await open(chat(B, 'desktop')); expect(h.entries.length).toBe(n + 1); expect(useDeck.getState().tab).toBe('all');
    await back(); expect(useDeck.getState().tab).toBe('mac'); expect(shown()).toEqual(['7']);
  });
  it('focus and sizes are not moves, and Back does not undo them', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside'); const n = h.entries.length, [l, r] = L.leaves(useDeck.getState().layout());
    useDeck.getState().focusLeaf(l!.id); useDeck.getState().setRatio(useDeck.getState().layout().id, 0.7); await tick(500);
    expect(h.entries.length).toBe(n);
    useDeck.getState().setContent(r!.id, chat(C)); await tick(1); await back();
    expect(shown()).toEqual(['7', '9']); expect((useDeck.getState().layout() as L.Split).ratio).toBe(0.7);
  });
  it('coming back to a place gives back the pane that had the focus', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside'); const [l] = L.leaves(useDeck.getState().layout());
    useDeck.getState().focusLeaf(l!.id); await tick(1); // and at once:
    useDeck.getState().closeLeaf(l!.id); await tick(1); await back();
    expect(useDeck.getState().focused().id).toBe(l!.id);
  });
  it('what nobody asked for is not a move', async () => {
    start(); quietly(() => useDeck.getState().open(chat(A))); await tick(1);
    expect(h.entries.length).toBe(1); expect(location.hash).toBe(`#/mac/${A}`);
  });
  it('closing what was opened over an empty pane keeps the first sessions', async () => {
    start(); h.pushState(stamp({ deckOverlay: true }), ''); quietly(() => useDeck.setState({ layouts: { all: L.split('row', L.leaf(chat(A)), L.leaf(chat(B))) } })); await tick(1);
    expect(shown()).toEqual(['7', '9']); await back(); expect(shown()).toEqual(['7', '9']);
    expect(h.state.deck.layout.kind).toBe('split'); expect(location.hash).toBe(`#/(mac/${A},mac/${B})`);
    await open(chat(C)); await back(); expect(shown()).toEqual(['7', '9']);
  });
  it('panes are not mounted anew', async () => { start(); await open(chat(A)); const id = here().focus; await open(chat(B)); await back(); expect(here().focus).toBe(id); });
  it('a server that is gone is not gone back to', async () => {
    start(); useDeck.getState().setTab('desktop'); await tick(1); await open(chat(A, 'desktop')); useDeck.getState().setTab('all'); await tick(1);
    useDeck.setState({ hosts: [{ id: 'mac' }] as any }); await back(); expect(useDeck.getState().tab).toBe('all');
  });
});

describe('with the Inspector', () => {
  it('another session is a move on top of it, and Back opens it again', async () => {
    start(); await open(chat(A)); const leaf = here().focus; inspect(leaf, 'mac', A, { k: 'session' }); await tick();
    await open(chat(B)); closeInspector(); await tick(); // what InspectorLayer does when its session goes
    expect(useInspector.getState().at).toBeNull(); expect(shown()).toEqual(['9']);
    await back(); expect(shown()).toEqual(['7']); expect(useInspector.getState().at?.trail).toEqual([{ k: 'session' }]);
    await back(); expect(shown()).toEqual(['7']); expect(useInspector.getState().at).toBeNull();
    await back(1); await back(1); expect(shown()).toEqual(['9']); expect(useInspector.getState().at).toBeNull();
  });
  it('closing it never undoes what was done to the panes meanwhile', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside'); const [l, r] = L.leaves(useDeck.getState().layout());
    inspect(l!.id, 'mac', A, { k: 'session' }); await tick(); useDeck.getState().focusLeaf(r!.id); useDeck.getState().setRatio(useDeck.getState().layout().id, 0.35); await tick(500);
    closeInspector(); await tick();
    expect(useDeck.getState().focused().id).toBe(r!.id); expect((useDeck.getState().layout() as L.Split).ratio).toBe(0.35);
  });
  it('a split keeps it open, and it still closes', async () => {
    start(); await open(chat(A)); const leaf = here().focus; inspect(leaf, 'mac', A, { k: 'session' }); await tick();
    await open(chat(B), 'beside'); expect(useInspector.getState().at).not.toBeNull(); expect(parseHash(location.hash)).not.toBeNull();
    closeInspector(); await tick(); expect(useInspector.getState().at).toBeNull(); expect(shown()).toEqual(['7', '9']); expect(parseHash(location.hash)).toBeNull();
  });
});

describe('links and reloads', () => {
  it('a link opens what it names', () => { start(`/#/(mac/${A},mac/${B})40&f=2`); expect(shown()).toEqual(['7', '9']); expect((useDeck.getState().layout() as L.Split).ratio).toBe(0.4); expect(here().focus).toBe(L.leaves(here().layout)[1]!.id); });
  it('a link with a detail finds the pane with that session', async () => {
    start(); await open(chat(A)); inspect(here().focus, 'mac', A, { k: 'agents' }); await tick(); const url = h.entries[h.at]!.url; stop();
    useInspector.setState({ at: null, last: null }); useDeck.setState({ layouts: {}, focusBy: {} }); start(url);
    expect(useInspector.getState().at).toMatchObject({ leafId: here().focus, sid: A, trail: [{ k: 'agents' }] });
  });
  it('a reload gives back this tab, whatever another tab saved last', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside'); const { state, url } = h.entries[h.at]!, before = here(); stop();
    useDeck.setState({ layouts: { all: L.leaf(chat(C)) }, focusBy: {} }); start(url, state);
    expect(sameShape(here().layout, before.layout)).toBe(true);
  });
  it('without either, the panes stay as they were saved', () => { useDeck.setState({ layouts: { all: L.leaf(chat(C)) } }); start('/'); expect(shown()).toEqual(['c']); expect(location.hash).toBe(`#/mac/${C}`); });
  it('an address typed over the old one is followed', async () => {
    start(); await open(chat(A)); h.pushState(null, '', `/#/mac/${B}`); h.fire('popstate', { state: null }); await tick();
    expect(shown()).toEqual(['9']); expect(h.state.deck).toBeTruthy(); await back(); expect(shown()).toEqual(['7']);
  });
  it('a server that is not there opens under all', () => { present.add('mac'); start(`/#/(mac/${A},mac/${B})&tab=gone`); expect(useDeck.getState().tab).toBe('all'); expect(shown()).toEqual(['7', '9']); expect(Object.keys(useDeck.getState().layouts)).toEqual(['all']); });
  it('takes nothing malformed from an entry', () => { start('/', { deck: { tab: 'all', layout: { kind: 'leaf', id: 'x', content: { type: 'chat', host: 5 } } } }); expect(shown()).toEqual([null]); });
});

describe('on a phone', () => {
  beforeEach(() => { phone = true; });
  it('Back leaves the pane for the list, and the list for the app', async () => {
    start(); await open(chat(A)); expect(useDeck.getState().view).toBe('pane'); expect(h.entries.length).toBe(2); expect(h.state.pane).toBe(1);
    await back(); expect(useDeck.getState().view).toBe('list'); await back(); expect(h.left).toBe(true);
  });
  it('Forward goes into the pane again', async () => { start(); await open(chat(A)); await back(); await back(1); expect(useDeck.getState().view).toBe('pane'); expect(shown()).toEqual(['7']); });
  it('another session in the pane takes its place: one Back is the list', async () => { start(); await open(chat(A)); await open(chat(B)); expect(h.entries.length).toBe(2); expect(h.state.pane).toBe(1); await back(); expect(useDeck.getState().view).toBe('list'); });
  it('Back closes a detail, then the pane', async () => {
    start(); await open(chat(A)); inspect(here().focus, 'mac', A, { k: 'session' }); await tick();
    await back(); expect(useInspector.getState().at).toBeNull(); expect(useDeck.getState().view).toBe('pane');
    await back(); expect(useDeck.getState().view).toBe('list');
  });
  it('a link has the list under it', async () => { start(`/#/mac/${A}`); await tick(); expect(useDeck.getState().view).toBe('pane'); expect(h.state.pane).toBe(1); await back(); expect(useDeck.getState().view).toBe('list'); });
  it('a link with a detail has the pane and the list under it', async () => {
    phone = false; start(); await open(chat(A)); inspect(here().focus, 'mac', A, { k: 'agents' }); await tick(); const url = h.entries[h.at]!.url; stop();
    phone = true; useInspector.setState({ at: null, last: null }); useDeck.setState({ layouts: {}, focusBy: {}, view: 'list' }); start(url); await tick(500);
    expect(useInspector.getState().at).toMatchObject({ sid: A, trail: [{ k: 'agents' }] }); expect(useDeck.getState().view).toBe('pane'); expect(h.entries.length).toBe(3);
    await back(); expect(useInspector.getState().at).toBeNull(); expect(useDeck.getState().view).toBe('pane'); expect(h.state.pane).toBe(1);
    await back(); expect(useInspector.getState().at).toBeNull(); expect(useDeck.getState().view).toBe('list'); expect(parseHash(location.hash)).toBeNull();
    await back(); expect(h.left).toBe(true);
  });
  it('another session while a detail is open stays, one Back from where it was', async () => {
    start(); await open(chat(A)); inspect(here().focus, 'mac', A, { k: 'session' }); await tick();
    await open(chat(B)); closeInspector(); await tick(); expect(shown()).toEqual(['9']); expect(h.state.pane).toBe(1); expect(parseHash(location.hash)).toBeNull();
    await back(); expect(shown()).toEqual(['7']); expect(useInspector.getState().at?.sid).toBe(A); expect(useDeck.getState().view).toBe('pane');
  });
  it('another session while the shell is up stays too', async () => {
    start(); await open(chat(A)); h.pushState({ ...h.state, deckShell: true }, ''); await open(chat(B));
    expect(h.state).toMatchObject({ pane: 1 }); expect(h.state.deckShell).toBeUndefined(); expect(shown()).toEqual(['9']);
  });
  it('a pane reached from another tab goes back to that list', async () => {
    start(); useDeck.getState().setTab('mac'); await tick(1); await open(chat(A, 'desktop')); expect(useDeck.getState()).toMatchObject({ tab: 'all', view: 'pane' }); expect(h.state.pane).toBe(1);
    leavePane(); await tick(); expect(useDeck.getState()).toMatchObject({ tab: 'mac', view: 'list' });
  });
  it('a reload inside a detail adds nothing', async () => {
    start(); await open(chat(A)); inspect(here().focus, 'mac', A, { k: 'session' }); await tick(); const { state, url } = h.entries[h.at]!; stop();
    useInspector.setState({ at: null, last: null }); useDeck.setState({ view: 'list' }); start(url, state); await tick(500);
    expect(h.entries.length).toBe(1); expect(useInspector.getState().at).not.toBeNull(); expect(useDeck.getState().view).toBe('pane');
  });
});

describe('folding and unfolding', () => {
  it('closed, a pane opened while open has the list under it', async () => {
    start(); await open(chat(A)); await open(chat(B)); const n = h.entries.length;
    phone = true; toPhone('pane'); expect(useDeck.getState().view).toBe('pane'); expect(h.state.pane).toBe(1); expect(h.entries.length).toBe(n + 1);
    await back(); expect(useDeck.getState().view).toBe('list'); expect(shown()).toEqual(['9']);
    await back(1); expect(useDeck.getState().view).toBe('pane');
  });
  it('once: folding again and again adds nothing', async () => {
    start(); await open(chat(A)); phone = true; toPhone('pane'); const n = h.entries.length;
    for (let i = 0; i < 3; i++) { phone = false; await tick(); phone = true; toPhone('pane'); await tick(); }
    expect(h.entries.length).toBe(n);
  });
  it('the list stays the list, and adds nothing', async () => { start(); await open(chat(A)); const n = h.entries.length; phone = true; toPhone('list'); expect(useDeck.getState().view).toBe('list'); expect(h.entries.length).toBe(n); });
  it('with a detail open: Back closes it, then the pane', async () => {
    start(); await open(chat(A)); inspect(here().focus, 'mac', A, { k: 'session' }); await tick();
    phone = true; toPhone('pane'); expect(useInspector.getState().at).not.toBeNull();
    await back(); expect(useInspector.getState().at).toBeNull(); expect(useDeck.getState().view).toBe('pane'); expect(parseHash(location.hash)).toBeNull();
    await back(); expect(useDeck.getState().view).toBe('list'); expect(shown()).toEqual(['7']);
  });
  it('open again, Back undoes what one can see: the list under a pane is no step', async () => {
    start(); await open(chat(A)); await open(chat(B)); phone = true; toPhone('pane'); phone = false;
    await back(); await tick(); expect(shown()).toEqual(['7']);
  });
  it('an entry made while open leads to its pane, not to the list', async () => {
    start(); await open(chat(A)); await open(chat(B)); phone = true; toPhone('pane'); await back(); await back(); expect(shown()).toEqual(['7']); expect(useDeck.getState().view).toBe('pane');
  });
});

describe('an agent in the place of its session', () => {
  const agent = (id: string, sid = A): L.Content => ({ type: 'chat', host: 'mac', sid, agentId: id });
  const what = () => L.leaves(useDeck.getState().layout()).map(l => (l.content?.type === 'chat' ? l.content.sid[0]! + (l.content.agentId ? `/${l.content.agentId}` : '') : null));
  const into = async (id: string, leaf = here().focus) => { useDeck.getState().setContent(leaf, agent(id)); await tick(1); };
  it('has an address of its own', () => {
    const t = placeText({ tab: 'all', layout: L.leaf(agent('a 1/x')), focus: '' });
    expect(t).toBe(`/mac/${A}/agent/a%201%2Fx`); expect(parsePlace('#' + t)!.layout).toMatchObject({ content: agent('a 1/x') });
    expect(parsePlace(`#/mac/${A}/agent`)).toBeNull(); expect(L.leaves(parsePlace(`#/(mac/${A}/agent/a1,mac/${A})`)!.layout)).toHaveLength(1); // the same session twice is one pane
    expect(L.parse(JSON.parse(JSON.stringify(L.leaf(agent('a1'), 'x'))))).toEqual(L.leaf(agent('a1'), 'x')); expect(L.parse({ kind: 'leaf', id: 'x', content: { type: 'chat', host: 'h', sid: 's', agentId: 5 } })).toEqual(L.leaf({ type: 'chat', host: 'h', sid: 's' }, 'x'));
  });
  it('is one step: Back leads to the session, also after other agents', async () => {
    start(); await open(chat(A)); const n = h.entries.length;
    await into('a1'); expect(h.entries.length).toBe(n + 1); await into('a2'); await into('a3'); expect(h.entries.length).toBe(n + 1); expect(location.hash).toBe(`#/mac/${A}/agent/a3`);
    await back(); expect(what()).toEqual(['7']); await back(1); expect(what()).toEqual(['7/a3']);
  });
  it('its own way back is Back, where that leads there, and a step where it does not', async () => {
    start(); await open(chat(A)); await into('a1'); const n = h.entries.length;
    leaveAgent(here().focus); await tick(); expect(what()).toEqual(['7']); expect(h.entries.length).toBe(n); expect(h.at).toBe(n - 2);
    await into('a2'); await open(chat(B), 'beside'); const [l] = L.leaves(useDeck.getState().layout()); expect(what()).toEqual(['7/a2', '9']);
    leaveAgent(l!.id); await tick(); expect(what()).toEqual(['7', '9']); // Back would have taken the other pane away
    leaveAgent(l!.id); await tick(); expect(what()).toEqual(['7', '9']);
  });
  it('on a phone as well', async () => {
    phone = true; start(); await open(chat(A)); await into('a1'); await into('a2');
    leaveAgent(here().focus); await tick(); expect([what(), useDeck.getState().view]).toEqual([['7'], 'pane']);
    await into('a1'); await back(); expect([what(), useDeck.getState().view]).toEqual([['7'], 'pane']); await back(); expect(useDeck.getState().view).toBe('list');
  });
  it('a link to one leads to the session from there', async () => {
    start(`/#/mac/${A}/agent/a1`); expect(what()).toEqual(['7/a1']); leaveAgent(here().focus); await tick(1); expect(what()).toEqual(['7']);
  });
  it('opening the session shows the session, in the pane it is in', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside'); const [l, r] = L.leaves(useDeck.getState().layout()); await into('a1', l!.id); useDeck.getState().focusLeaf(r!.id);
    await open(chat(A)); expect(what()).toEqual(['7', '9']); expect(here().focus).toBe(l!.id);
    await open(agent('a9')); expect(what()).toEqual(['7/a9', '9']);
  });
  it('with a detail over it, the next agent does not take the detail\'s entry: closing it stays there', async () => {
    start(); await open(chat(A)); await into('a1'); inspect(here().focus, 'mac', A, { k: 'agent', agentId: 'a1' }); await tick();
    await into('a2'); expect(what()).toEqual(['7/a2']); closeInspector(); await tick(800);
    expect([what(), useInspector.getState().at, parseHash(location.hash)]).toEqual([['7/a2'], null, null]);
  });
  it('on a phone, opening its session in place of it takes its entry away: one Back is the list', async () => {
    phone = true; start(); await open(chat(A)); const n = h.entries.length; await into('a1');
    await open(chat(A)); await tick(); expect([what(), h.at, location.hash]).toEqual([['7'], n - 1, `#/mac/${A}`]);
    await back(); expect(useDeck.getState().view).toBe('list');
  });
  it('and so does another session, or one after the other', async () => {
    phone = true; start(); await open(chat(A)); const n = h.entries.length; await into('a1');
    await open(chat(B)); await tick(); expect([what(), h.at, location.hash]).toEqual([['9'], n - 1, `#/mac/${B}`]);
    await back(); expect(useDeck.getState().view).toBe('list');
    stop(); useDeck.setState({ layouts: {}, focusBy: {}, view: 'list' }); start(); await open(chat(A)); await into('a1');
    useDeck.getState().open(chat(B)); await tick(1); useDeck.getState().open(chat(C)); await tick(); expect(what()).toEqual(['c']);
    await back(); expect(useDeck.getState().view).toBe('list');
  });
  it('Forward to the agent after that, and its way back leads to its session', async () => {
    phone = true; start(); await open(chat(A)); await into('a1'); await open(chat(B)); await tick();
    await back(1); expect(what()).toEqual(['7/a1']);
    leaveAgent(here().focus); await tick(); expect([what(), location.hash]).toEqual([['7'], `#/mac/${A}`]);
    await back(); expect(useDeck.getState().view).toBe('list');
  });
  it('a Back that never arrives leaves the place in the address all the same', async () => {
    phone = true; start(); await open(chat(A)); await into('a1'); h.go = () => {};
    await open(chat(A)); await tick(800); expect([what(), location.hash]).toEqual([['7'], `#/mac/${A}`]);
  });
  it('is told from any other move', () => {
    const one = (c: L.Content | null, id = 'x') => L.leaf(c, id), two = (a: L.Content, b: L.Content) => L.split('row', one(a, 'x'), one(b, 'y'), 0.5, 's');
    expect(agentMove(one(chat(A)), one(agent('a')))).toEqual({ leaf: 'x', how: 'in' }); expect(agentMove(one(agent('a')), one(agent('b')))).toEqual({ leaf: 'x', how: 'over' }); expect(agentMove(one(agent('a')), one(chat(A)))).toEqual({ leaf: 'x', how: 'out' });
    expect(agentMove(two(chat(B), chat(A)), two(chat(B), agent('a')))).toEqual({ leaf: 'y', how: 'in' });
    for (const [a, b] of [[one(chat(A)), one(chat(B))], [one(chat(A)), one(agent('a', B))], [one(chat(A)), one(null)], [one(null), one(agent('a'))], [one(chat(A)), one(chat(A))], [one(chat(A)), one(agent('a'), 'z')], [one(chat(A)), two(chat(A), chat(B))], [two(chat(A), chat(B)), two(agent('a'), agent('b', B))], [one({ type: 'term', host: 'mac', sid: A }), one(agent('a'))]] as const) expect(agentMove(a, b)).toBeNull();
  });
});

describe('only the pane in focus', () => {
  const zen = () => useDeck.getState().zen, z = async () => { toggleZen(); await tick(); };
  beforeEach(() => { useDeck.setState({ zen: false }); });
  it('is a step with an address of its own, and leaving it is Back', async () => {
    start(); await open(chat(A)); const n = h.entries.length, at = h.at;
    await z(); expect([zen(), h.entries.length, location.hash]).toEqual([true, n + 1, `#/mac/${A}&zen`]);
    await z(); expect([zen(), h.entries.length, h.at, location.hash]).toEqual([false, n + 1, at, `#/mac/${A}`]);
    await back(1); expect(zen()).toBe(true); await back(); expect(zen()).toBe(false);
    expect(parsePlace(`#/mac/${A}&zen`)).toMatchObject({ zen: true }); expect(parsePlace(`#/mac/${A}`)!.zen).toBeUndefined();
  });
  it('stays while one goes to other sessions, and one Back undoes one thing', async () => {
    start(); await open(chat(A)); await z(); await open(chat(B)); expect([zen(), shown(), location.hash]).toEqual([true, ['9'], `#/mac/${B}&zen`]);
    const n = h.entries.length; await z(); expect([zen(), shown(), h.entries.length]).toEqual([false, ['9'], n + 1]); // Back would be the session before
    await back(); expect([zen(), shown()]).toEqual([true, ['9']]); await back(); expect([zen(), shown()]).toEqual([true, ['7']]); await back(); expect([zen(), shown()]).toEqual([false, ['7']]);
  });
  it('leaves what one has gone on to, and not what was there when it was entered', async () => {
    const agent = () => (L.leaves(useDeck.getState().layout())[0]!.content as { agentId?: string }).agentId, to = async (id: string) => { useDeck.getState().setContent(here().focus, { type: 'chat', host: 'mac', sid: A, agentId: id }); await tick(1); };
    start(); await open(chat(A)); await to('a1'); await z(); await to('a2'); expect([zen(), agent()]).toEqual([true, 'a2']);
    await z(); expect([zen(), agent()]).toEqual([false, 'a2']);
    await back(); expect([zen(), agent()]).toEqual([true, 'a2']); await back(); expect([zen(), agent()]).toEqual([false, 'a1']); await back(); expect([zen(), agent()]).toEqual([false, undefined]);
  });
  it('a detail that was closed in it stays closed', async () => {
    start(); await open(chat(A)); inspect(here().focus, 'mac', A, { k: 'session' }); await tick();
    await z(); expect([zen(), !!useInspector.getState().at]).toEqual([true, true]);
    closeInspector(); await tick(800); expect([zen(), useInspector.getState().at]).toEqual([true, null]);
    await z(); await tick(800); expect([zen(), useInspector.getState().at, shown()]).toEqual([false, null, ['7']]);
    inspect(here().focus, 'mac', A, { k: 'session' }); await tick(); await z(); await z(); await z(); closeInspector(); await tick(800); // in, out and in again with one open
    await z(); await tick(800); expect([zen(), useInspector.getState().at]).toEqual([false, null]);
  });
  it('pressed again before the browser has gone back, it goes back once', async () => {
    start(); await open(chat(A)); await open(chat(B)); await z(); toggleZen(); toggleZen(); toggleZen(); await tick(800);
    expect([zen(), shown(), h.left]).toEqual([false, ['9'], false]); await z(); expect(zen()).toBe(true);
    stop(); useDeck.setState({ layouts: {}, focusBy: {}, zen: false }); start(`/#/mac/${A}`); await z(); toggleZen(); toggleZen(); await tick(800); expect([zen(), shown(), h.left]).toEqual([false, ['7'], false]);
  });
  it('a detail of another pane is not on screen while one is alone', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside'); const [l, r] = L.leaves(useDeck.getState().layout());
    inspect(l!.id, 'mac', A, { k: 'session' }); await tick(); const at = useInspector.getState().at!;
    useDeck.getState().focusLeaf(r!.id); expect(offScreen(at)).toBe(false);
    await z(); expect([offScreen(at), useInspector.getState().at]).toEqual([true, at]);
    useDeck.getState().focusLeaf(l!.id); expect(offScreen(at)).toBe(false);
    await z(); expect(offScreen(at)).toBe(false);
    useDeck.setState(s => ({ layouts: { ...s.layouts, desktop: L.leaf(chat(C, 'desktop')) } })); useDeck.getState().setTab('desktop'); expect(offScreen(at)).toBe(true);
  });
  it('shows the pane in focus, keeps the others, and the next one is one key away', async () => {
    start(); await open(chat(A)); await open(chat(B), 'beside'); await z(); const n = h.entries.length;
    const [l] = L.leaves(useDeck.getState().layout()); useDeck.getState().focusLeaf(l!.id); await tick(500);
    expect([zen(), shown(), h.entries.length, here().focus]).toEqual([true, ['7', '9'], n, l!.id]);
    await z(); expect([zen(), shown(), here().focus]).toEqual([false, ['7', '9'], l!.id]);
  });
  it('ends with a second pane that is opened beside it, as one step', async () => {
    start(); await open(chat(A)); await z(); const n = h.entries.length;
    await open(chat(B), 'beside'); expect([zen(), shown(), h.entries.length]).toEqual([false, ['7', '9'], n + 1]);
    await back(); expect([zen(), shown()]).toEqual([true, ['7']]);
  });
  it('ends when there is nothing left to show', async () => {
    start(); await open(chat(A)); await z(); useDeck.getState().closeLeaf(here().focus); await tick(); expect([zen(), shown()]).toEqual([false, [null]]);
    await z(); expect(zen()).toBe(false);
  });
  it('with a detail open: in and out, and the detail stays', async () => {
    start(); await open(chat(A)); await z(); inspect(here().focus, 'mac', A, { k: 'session' }); await tick();
    await z(); expect([zen(), !!useInspector.getState().at]).toEqual([false, true]);
    closeInspector(); await tick(800); expect([zen(), useInspector.getState().at, shown()]).toEqual([false, null, ['7']]);
  });
  it('a reload keeps it, and a link has it', async () => {
    start(); await open(chat(A)); await z(); const { state, url } = h.entries[h.at]!; stop(); useDeck.setState({ layouts: {}, focusBy: {}, zen: false });
    start(url, state); expect([zen(), shown()]).toEqual([true, ['7']]); stop(); useDeck.setState({ layouts: {}, focusBy: {}, zen: false });
    start(`/#/mac/${A}&zen`); expect([zen(), shown()]).toEqual([true, ['7']]); await z(); expect([zen(), shown()]).toEqual([false, ['7']]);
  });
  it('is nothing on a phone, and is there again when it is unfolded', async () => {
    phone = true; start(); await open(chat(A)); await z(); expect(zen()).toBe(false); expect(location.hash).toBe(`#/mac/${A}`);
    phone = false; await z(); expect(zen()).toBe(true); phone = true; expect(here().zen).toBeUndefined(); phone = false; expect(here().zen).toBe(true);
  });
});

describe('the mouse', () => {
  it('side buttons reach nothing in the page; the others do', () => {
    start();
    for (const t of ['pointerdown', 'mousedown', 'mouseup', 'auxclick']) { expect(h.fire(t, { button: 3 })).toBe(true); expect(h.fire(t, { button: 4 })).toBe(true); expect(h.fire(t, { button: 0 })).toBe(false); expect(h.fire(t, { button: 1 })).toBe(false); }
  });
});
