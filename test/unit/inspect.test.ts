import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, FileTouch, Item, MediaRef, WorkflowSummary } from '../../shared/types.ts';
import { light } from '../../client/src/inspector/code.tsx';
import * as X from '../../client/src/inspector/logic.ts';
import { useDeck } from '../../client/src/lib/store.ts';
import {
  closeInspector, columnLeft, columnWidth, decodeTarget, encodeTarget, idOf, inspect, inspectBack, inspectDeeper, inspectReplace, inspectTo,
  installInspectorHistory, opener, parseHash, place, reopenInspector, same, useInspector, type Target,
} from '../../client/src/lib/inspect.ts';

const HOST = 'desktop', SID = '7c1e40b2-1111-4222-8333-444455556666', LEAF = 'p1';
const agent: Target = { k: 'agent', agentId: 'ag-1' }, flow: Target = { k: 'workflow', workflowId: 'wf_1' }, step: Target = { k: 'step', id: 's1', agentId: 'ag-1' };
const trail = (): Target[] | undefined => useInspector.getState().at?.trail;
const reset = () => { useInspector.setState({ at: null, last: null }); opener.el = null; };

/**
 * A browser's session history: entries, a cursor, and popstate that arrives later. As in Chrome, listeners on the window run in the
 * order they were added, capturing or not.
 */
class FakeHistory {
  entries: { state: unknown; url: string }[] = [{ state: null, url: '/' }];
  at = 0;
  deaf = false; // traversals that never answer
  listeners: { fn: (e: any) => void }[] = [];
  get state() { return this.entries[this.at]!.state; }
  get length() { return this.entries.length; }
  private put(url: string | undefined) { return url ?? this.entries[this.at]!.url; }
  pushState(state: unknown, _t: string, url?: string) { this.entries = [...this.entries.slice(0, this.at + 1), { state: structuredClone(state), url: this.put(url) }]; this.at++; }
  replaceState(state: unknown, _t: string, url?: string) { this.entries[this.at] = { state: structuredClone(state), url: this.put(url) }; }
  go(n: number) { if (this.deaf) return; setTimeout(() => { const to = this.at + n; if (to < 0 || to >= this.entries.length) { this.left = to < 0; return; } this.at = to; this.fire(); }, 5); }
  back() { this.go(-1); }
  left = false; // ran off the start: the app was left
  fire() {
    let stopped = false;
    const e = { type: 'popstate', state: this.state, stopImmediatePropagation: () => { stopped = true; } };
    (globalThis as any).event = e;
    for (const l of [...this.listeners]) { if (stopped) break; l.fn(e); }
    (globalThis as any).event = undefined;
  }
}
let h: FakeHistory;
function browser(url = '/'): FakeHistory {
  h = new FakeHistory();
  h.entries[0]!.url = url;
  vi.stubGlobal('history', h);
  vi.stubGlobal('location', { get hash() { const u = h.entries[h.at]!.url; return u.includes('#') ? u.slice(u.indexOf('#')) : ''; }, get pathname() { return '/'; }, search: '' });
  vi.stubGlobal('addEventListener', (_t: string, fn: any) => h.listeners.push({ fn }));
  vi.stubGlobal('removeEventListener', (_t: string, fn: any) => { h.listeners = h.listeners.filter(l => l.fn !== fn); });
  return h;
}
const tick = (ms = 20) => vi.advanceTimersByTimeAsync(ms);

describe('targets', () => {
  it('compares whatever the key order, and ignores undefined', () => {
    expect(same({ k: 'step', id: 'a', agentId: 'b' }, { agentId: 'b', id: 'a', k: 'step' } as Target)).toBe(true);
    expect(same({ k: 'step', id: 'a', agentId: undefined }, { k: 'step', id: 'a' })).toBe(true);
    expect(same({ k: 'step', id: 'a' }, { k: 'step', id: 'b' })).toBe(false);
  });
  it('identity leaves out tab, filter and phase', () => {
    expect(idOf({ k: 'workflow', workflowId: 'w', tab: 'images', filter: 'failed', phase: 'Draw' })).toBe(idOf({ k: 'workflow', workflowId: 'w' }));
    expect(idOf({ k: 'workflow', workflowId: 'w' })).not.toBe(idOf({ k: 'workflow', workflowId: 'x' }));
  });
  it('round trips every kind', () => {
    const all: Target[] = [
      { k: 'session', tab: 'images' }, { k: 'turn', id: 'u1', tab: 'steps' }, { k: 'steps', ids: ['a', 'b'], agentId: 'x' }, step, { k: 'command', id: 'c' }, { k: 'agent', agentId: 'a', tab: 'changes' },
      { k: 'agents', ids: ['a'] }, { k: 'agents' }, flow, { k: 'changes', agentId: 'a' }, { k: 'file', path: '/tmp/naïve 文件.c', tab: 'file' }, { k: 'images', workflowId: 'w' }, { k: 'files', path: '/' }, { k: 'files' }, { k: 'model' }, { k: 'prompt' },
    ];
    for (const t of all) { const s = encodeTarget(t); expect(s).toMatch(/^[A-Za-z0-9_-]+$/); expect(decodeTarget(s)).toEqual(t); }
  });
  it('never remembers a filter', () => {
    expect(decodeTarget(encodeTarget({ k: 'agents', filter: 'failed' }))).toEqual({ k: 'agents' });
    expect(decodeTarget(encodeTarget({ k: 'workflow', workflowId: 'w', phase: 'Draw', filter: 'failed' }))).toEqual({ k: 'workflow', workflowId: 'w' });
  });
  it('refuses nonsense and drops unknown fields', () => {
    const enc = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    for (const bad of [null, 1, 'x', [], {}, { k: 'nope' }, { k: 'step' }, { k: 'step', id: '' }, { k: 'step', id: 7 }, { k: 'steps', ids: 'a' }, { k: 'steps', ids: [] }, { k: 'steps', ids: [1] }, { k: 'agent' }, { k: 'workflow', workflowId: {} }, { k: 'file' }, { k: 'turn', id: null }]) expect(decodeTarget(enc(bad))).toBeNull();
    expect(decodeTarget('%%%')).toBeNull();
    expect(decodeTarget('')).toBeNull();
    expect(decodeTarget(enc({ k: 'agent', agentId: 'a', tab: 'evil', __proto__: 1, onclick: 'x' }))).toEqual({ k: 'agent', agentId: 'a' });
    expect(decodeTarget(enc({ k: 'file', path: '/a', tab: 'steps' }))).toEqual({ k: 'file', path: '/a' });
  });
});

describe('addresses', () => {
  it('parses what it writes, odd characters included', async () => {
    vi.useFakeTimers(); browser(); reset();
    const off = installInspectorHistory();
    inspect('p~1', 'my host/é', 'sid~x', agent);
    inspectDeeper({ k: 'file', path: '/a b/~c#?&%.txt' });
    expect(parseHash(location.hash)).toEqual({ leafId: 'p~1', host: 'my host/é', sid: 'sid~x', trail: [agent, { k: 'file', path: '/a b/~c#?&%.txt' }] });
    off(); vi.useRealTimers(); vi.unstubAllGlobals();
  });
  it('is null for anything else', () => {
    for (const x of ['', '#', '#token=abc', '#i=', '#i=a~b', '#i=a~b~c', '#i=a~b~c~zzz', '#i=%E0%A4%A~b~c~d']) expect(parseHash(x)).toBeNull();
  });
  it('keeps the good part of a trail with a bad crumb', () => {
    expect(parseHash(`#i=${encodeURIComponent(['l', 'h', 's', encodeTarget(agent), 'bad!', encodeTarget(step)].join('~'))}`)).toEqual({ leafId: 'l', host: 'h', sid: 's', trail: [agent] });
  });
});

describe('without a browser history', () => {
  beforeEach(reset);
  it('opens, goes deeper, comes back one level at a time and closes', () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent); inspectDeeper(step);
    expect(trail()).toEqual([flow, agent, step]);
    inspectBack(); expect(trail()).toEqual([flow, agent]);
    inspectBack(); expect(trail()).toEqual([flow]);
    inspectBack(); expect(trail()).toBeUndefined();
    inspectBack(); expect(trail()).toBeUndefined();
  });
  it('runs what comes after a close, also when nothing was open', () => {
    const after = vi.fn();
    inspect(LEAF, HOST, SID, flow); closeInspector(after); expect(after).toHaveBeenCalledTimes(1);
    closeInspector(after); expect(after).toHaveBeenCalledTimes(2);
  });
});

describe('with a browser history', () => {
  let off: () => void;
  beforeEach(() => { vi.useFakeTimers(); browser(); reset(); off = installInspectorHistory(); });
  afterEach(() => { off(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('each open is one entry; browser Back walks up and out', async () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent); inspectDeeper(step);
    expect(h.length).toBe(4);
    h.back(); await tick(); expect(trail()).toEqual([flow, agent]);
    h.back(); await tick(); expect(trail()).toEqual([flow]);
    h.back(); await tick(); expect(trail()).toBeUndefined();
    expect(h.at).toBe(0);
    h.go(1); await tick(); expect(trail()).toEqual([flow]);
  });
  it('Back and browser Back are the same move', async () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent);
    inspectBack(); await tick();
    expect(trail()).toEqual([flow]); expect(h.at).toBe(1);
    inspectBack(); await tick();
    expect(trail()).toBeUndefined(); expect(h.at).toBe(0);
  });
  it('two quick Esc go up two levels and never past the start', async () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent);
    inspectBack(); inspectBack(); inspectBack(); inspectBack();
    await tick(100);
    expect(trail()).toBeUndefined(); expect(h.at).toBe(0); expect(h.left).toBe(false);
  });
  it('Close returns to where the Inspector was opened, however deep', async () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent); inspectDeeper(step);
    closeInspector(); await tick();
    expect(trail()).toBeUndefined(); expect(h.at).toBe(0); expect(location.hash).toBe('');
  });
  it('waits for the close before doing the next thing', async () => {
    const after = vi.fn(() => expect(location.hash).toBe(''));
    inspect(LEAF, HOST, SID, flow); closeInspector(after);
    expect(after).not.toHaveBeenCalled();
    await tick(); expect(after).toHaveBeenCalledTimes(1);
  });
  it('siblings and tabs replace, so Back still leaves the level', async () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent);
    inspectReplace({ k: 'agent', agentId: 'ag-2' }); inspectReplace({ k: 'agent', agentId: 'ag-2', tab: 'images' });
    expect(h.length).toBe(3); expect(trail()).toEqual([flow, { k: 'agent', agentId: 'ag-2', tab: 'images' }]);
    inspectBack(); await tick();
    expect(trail()).toEqual([flow]);
  });
  it('a crumb goes straight back to its level', async () => {
    inspect(LEAF, HOST, SID, { k: 'session' }); inspectDeeper(flow); inspectDeeper(agent); inspectDeeper(step);
    inspectTo(0); await tick();
    expect(trail()).toEqual([{ k: 'session' }]); expect(h.at).toBe(1);
    inspectTo(0); inspectTo(5); inspectTo(-1); await tick(); expect(trail()).toEqual([{ k: 'session' }]);
  });
  it('opening another thing from the chat starts a new trail', async () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent); inspect(LEAF, HOST, SID, { k: 'turn', id: 'u' });
    expect(trail()).toEqual([{ k: 'turn', id: 'u' }]);
    inspectBack(); await tick(); expect(trail()).toBeUndefined(); expect(h.at).toBe(0);
  });
  it('browser Back returns to the trail before it', async () => {
    inspect(LEAF, HOST, SID, flow); inspect(LEAF, HOST, SID, { k: 'turn', id: 'u' });
    h.back(); await tick(); expect(trail()).toEqual([flow]);
  });
  it('clicking what is open closes it, whatever tab it shows; a filter applies instead', async () => {
    inspect(LEAF, HOST, SID, flow); inspectReplace({ ...flow, tab: 'images' } as Target);
    inspect(LEAF, HOST, SID, flow); await tick(); expect(trail()).toBeUndefined();
    inspect(LEAF, HOST, SID, flow); inspect(LEAF, HOST, SID, { ...flow, filter: 'failed' } as Target);
    expect(trail()).toEqual([{ ...flow, filter: 'failed' }]); expect(h.length).toBe(2);
    inspect(LEAF, HOST, SID, { ...flow, filter: 'failed' } as Target); await tick(); expect(trail()).toBeUndefined();
  });
  it('the same thing opened from another pane is another place', () => {
    inspect(LEAF, HOST, SID, flow); inspect('p2', HOST, SID, flow);
    expect(useInspector.getState().at?.leafId).toBe('p2');
  });
  it('a filter survives going deeper and back, and is not in the address', async () => {
    inspect(LEAF, HOST, SID, { ...flow, filter: 'failed' } as Target); inspectDeeper(agent);
    inspectBack(); await tick();
    expect(trail()).toEqual([{ ...flow, filter: 'failed' }]);
    expect(parseHash(location.hash)?.trail).toEqual([flow]);
  });
  it('reopens what it last showed', async () => {
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent); closeInspector(); await tick();
    reopenInspector(); expect(trail()).toEqual([flow, agent]);
    inspectBack(); await tick(); expect(trail()).toEqual([flow]); // in place: the parent was not its own entry this time
    inspectBack(); await tick(); expect(trail()).toBeUndefined(); expect(h.at).toBe(0);
  });
  it('does it in place when the browser never answers', async () => {
    inspect(LEAF, HOST, SID, flow); h.deaf = true;
    closeInspector(); await tick(1000);
    expect(trail()).toBeUndefined(); expect(location.hash).toBe('');
    inspect(LEAF, HOST, SID, agent); expect(trail()).toEqual([agent]);
  });
  it('state set from outside gets an entry too, so Back closes it', async () => {
    useInspector.setState({ at: { leafId: LEAF, host: HOST, sid: SID, trail: [flow, agent] } });
    expect(h.length).toBe(2); expect(parseHash(location.hash)?.trail).toEqual([flow, agent]);
    h.back(); await tick(); expect(trail()).toBeUndefined();
  });
  it('an overlay with its own entry on top does not disturb it', async () => {
    inspect(LEAF, HOST, SID, flow);
    h.pushState({ deckOverlay: true }, '');
    const other = vi.fn(); addEventListener('popstate', other);
    h.back(); await tick();
    expect(other).toHaveBeenCalledTimes(1); expect(trail()).toEqual([flow]);
    inspectBack(); await tick(); expect(trail()).toBeUndefined(); expect(h.at).toBe(0);
  });
  it('survives a history that refuses entries', () => {
    h.pushState = () => { throw new Error('SecurityError'); };
    inspect(LEAF, HOST, SID, flow); expect(trail()).toEqual([flow]);
  });
});

describe('reload and links', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const hash = (...t: Target[]) => `/#i=${encodeURIComponent([LEAF, HOST, SID, ...t.map(encodeTarget)].join('~'))}`;
  it('restores the trail and stays silent about it', () => {
    browser(hash(flow, agent)); reset();
    const off = installInspectorHistory();
    expect(trail()).toEqual([flow, agent]); expect(h.length).toBe(1);
    off();
  });
  it('Back and Close work from a pasted link, without leaving the app', async () => {
    vi.useFakeTimers(); browser(hash(flow, agent)); reset();
    const off = installInspectorHistory();
    inspectBack(); await tick(); expect(trail()).toEqual([flow]); expect(h.left).toBe(false); expect(h.length).toBe(1);
    closeInspector(); await tick(); expect(trail()).toBeUndefined(); expect(location.hash).toBe(''); expect(h.left).toBe(false);
    off();
  });
  it('after a reload the marks in the entries still lead home', async () => {
    vi.useFakeTimers(); browser(); reset();
    let off = installInspectorHistory();
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent);
    off(); reset(); off = installInspectorHistory();
    expect(trail()).toEqual([flow, agent]);
    closeInspector(); await tick(); expect(h.at).toBe(0); expect(trail()).toBeUndefined();
    off();
  });
  it('stops listening when removed', () => {
    browser(); reset();
    installInspectorHistory()();
    expect(h.listeners).toHaveLength(0);
  });
});

describe('on a phone, with the pane back handling of App.tsx', () => {
  let off: () => void, offApp: () => void, seen: string[] = [];
  // what App.tsx does: entering a pane pushes a marker, and any popstate leaves the pane
  const app = () => {
    let offPane = () => {}, was = 'list';
    const effect = (s: { view: string }) => {
      if (s.view === was) return;
      was = s.view; seen.push(was); offPane(); offPane = () => {};
      if (was !== 'pane') return;
      history.pushState({ pane: 1 }, '');
      const pop = () => useDeck.setState({ view: 'list' });
      addEventListener('popstate', pop);
      offPane = () => removeEventListener('popstate', pop);
    };
    const unsub = useDeck.subscribe(effect);
    effect(useDeck.getState()); // a reload can have entered the pane already
    return () => { unsub(); offPane(); };
  };
  const view = () => useDeck.getState().view, enter = () => useDeck.setState({ view: 'pane' });
  const start = (url = '/') => { browser(url); reset(); useDeck.setState({ view: 'list' }); seen = []; off = installInspectorHistory({ phone: () => true, enterPane: enter }); offApp = app(); };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { off(); offApp(); useDeck.setState({ view: 'list' }); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('back gesture: step, agent, workflow, chat, list, in that order', async () => {
    start(); enter();
    inspect(LEAF, HOST, SID, flow); inspectDeeper(agent); inspectDeeper(step);
    h.back(); await tick(); expect(trail()).toEqual([flow, agent]); expect(view()).toBe('pane');
    h.back(); await tick(); expect(trail()).toEqual([flow]); expect(view()).toBe('pane');
    h.back(); await tick(); expect(trail()).toBeUndefined(); expect(view()).toBe('pane');
    h.back(); await tick(); expect(view()).toBe('list'); expect(h.left).toBe(false);
  });
  it('Close lands in the chat, not in the list', async () => {
    start(); enter(); inspect(LEAF, HOST, SID, flow); inspectDeeper(agent);
    closeInspector(); await tick(); expect(view()).toBe('pane'); expect(trail()).toBeUndefined();
    h.back(); await tick(); expect(view()).toBe('list');
  });
  it('opened from the list, back returns to the list', async () => {
    start(); inspect(LEAF, HOST, SID, { k: 'agents' });
    h.back(); await tick(); expect(trail()).toBeUndefined(); expect(view()).toBe('list'); expect(h.at).toBe(0);
  });
  it('closing first, then entering a pane, leaves a clean history', async () => {
    start(); inspect(LEAF, HOST, SID, { k: 'agents' });
    closeInspector(enter); await tick();
    expect(view()).toBe('pane'); expect(location.hash).toBe('');
    h.back(); await tick(); expect(view()).toBe('list'); expect(trail()).toBeUndefined();
  });
  it('a pane entered while the close is under way does not bring the Inspector back', async () => {
    start(); inspect(LEAF, HOST, SID, { k: 'agents' });
    closeInspector(); enter(); await tick();
    expect(trail()).toBeUndefined(); expect(view()).toBe('pane'); expect(location.hash).toBe('');
    h.back(); await tick(); expect(view()).toBe('list'); expect(h.left).toBe(false);
  });
  it('a jump past everything still reaches the list', async () => {
    start(); enter(); inspect(LEAF, HOST, SID, flow); inspectDeeper(agent);
    h.go(-3); await tick(); expect(trail()).toBeUndefined(); expect(view()).toBe('list');
  });
  it('Back from an overlay over the Inspector leaves the pane alone, and pushes nothing', async () => {
    start(); enter(); inspect(LEAF, HOST, SID, flow);
    h.pushState({ deckOverlay: true }, '');
    const overlay = vi.fn(); addEventListener('popstate', overlay);
    const n = h.length; seen = [];
    h.back(); await tick(); expect(overlay).toHaveBeenCalledTimes(1); expect(view()).toBe('pane'); expect(trail()).toEqual([flow]); expect(h.length).toBe(n); expect(seen).not.toContain('list');
    h.back(); await tick(); expect(trail()).toBeUndefined(); expect(view()).toBe('pane');
    h.back(); await tick(); expect(view()).toBe('list');
  });
  it('Back from an overlay over the chat leaves the pane alone too', async () => {
    start(); enter(); h.pushState({ deckOverlay: true }, '');
    h.back(); await tick(); expect(view()).toBe('pane');
    h.back(); await tick(); expect(view()).toBe('list');
  });
  it('leaving the pane by its own button is not held back', () => {
    start(); enter(); useDeck.setState({ view: 'list' }); expect(view()).toBe('list');
  });
  it('a pop that is not ours is left to the pane', async () => {
    start(); enter(); h.back(); await tick(); expect(view()).toBe('list');
  });
  it('reloaded inside the Inspector, back goes to the chat and then the list', async () => {
    start(`/#i=${encodeURIComponent([LEAF, HOST, SID, encodeTarget(flow), encodeTarget(agent)].join('~'))}`);
    await tick(400);
    expect(trail()).toEqual([flow, agent]); expect(view()).toBe('pane');
    closeInspector(); await tick(); expect(trail()).toBeUndefined(); expect(view()).toBe('pane'); expect(location.hash).toBe('');
    h.back(); await tick(); expect(view()).toBe('list');
  });
});

describe('placement', () => {
  const area = { w: 1138, h: 836 };
  it('covers a neighbour, right side first', () => {
    expect(place(area, { x: 0, w: 565 }, false)).toEqual({ left: 573, top: 0, width: 565, height: 836, kind: 'beside' });
    expect(place(area, { x: 573, w: 565 }, false)).toEqual({ left: 0, top: 0, width: 565, height: 836, kind: 'beside' });
  });
  it('is at most 640 wide and hugs the clicked pane', () => {
    expect(place({ w: 2000, h: 900 }, { x: 0, w: 500 }, false)).toMatchObject({ left: 508, width: 640 });
    expect(place({ w: 2000, h: 900 }, { x: 1500, w: 500 }, false)).toMatchObject({ left: 852, width: 640 });
    expect(place({ w: 2000, h: 900 }, { x: 700, w: 600 }, false)).toMatchObject({ left: 1308, width: 640 });
  });
  it('uses the free right margin of a wide pane', () => {
    expect(place(area, { x: 0, w: 1138 }, false)).toEqual({ left: 774, top: 0, width: 364, height: 836, kind: 'margin' });
    expect(place({ w: 1500, h: 800 }, { x: 0, w: 1500 }, false)).toMatchObject({ left: 1060, width: 440, kind: 'margin' });
  });
  it('else covers the work area, and always on a phone or a narrow one', () => {
    for (const b of [place({ w: 742, h: 694 }, { x: 0, w: 742 }, false), place({ w: 700, h: 900 }, { x: 0, w: 300 }, false), place(area, { x: 0, w: 565 }, true), place(area, undefined, false)]) expect(b).toMatchObject({ left: 0, top: 0, kind: 'cover' });
  });
  it('never leaves the area and never gets unusably narrow', () => {
    for (let w = 320; w <= 2600; w += 13) for (let x = 0; x < w; x += 97) for (const pw of [340, 565, 900, 1104, 1500]) {
      if (x + pw > w) continue;
      const b = place({ w, h: 800 }, { x, w: pw }, false);
      expect(b.left).toBeGreaterThanOrEqual(0); expect(b.left + b.width).toBeLessThanOrEqual(w);
      expect(b.width).toBeGreaterThanOrEqual(b.kind === 'cover' ? w : 392);
      if (b.kind === 'beside') expect(b.left >= x + pw || b.left + b.width <= x).toBe(true); // the clicked pane stays whole
      if (b.kind === 'margin') expect(b.left - x).toBeGreaterThanOrEqual(columnLeft(pw, b.width) + columnWidth(pw, b.width) - 1e-9); // and its text column stays clear
    }
  });
  it('keeps the chat column clear of a margin Inspector', () => {
    expect([400, 770, 900, 962, 1104, 1400, 2000].map(w => columnWidth(w))).toEqual([770, 770, 770, 770, 883.2, 1120, 1600]); // a tenth on each side, and never less than it was
    expect(columnLeft(770)).toBe(0); expect(columnLeft(400)).toBe(0); expect(columnLeft(900)).toBe(65); expect(columnLeft(1104)).toBeCloseTo(110.4); expect(columnLeft(1400)).toBe(140); expect(columnLeft(2000)).toBe(200); // centered
    expect([columnWidth(1174, 400), columnLeft(1174, 400)]).toEqual([774, 0]); expect([columnWidth(1400, 440), columnLeft(1400, 440)]).toEqual([960, 0]); // narrower only as far as needed
    expect([columnWidth(2400, 440), columnLeft(2400, 440)]).toEqual([1920, 40]); // it moves aside where that is enough
  });
});

/* ------------------------------------------------------------ reading data */

const opus = { id: 'claude-opus-5-5', label: 'Opus 5.5' }, fakemodel = { id: 'fakemodel', label: 'fakemodel' };
const user = (id: string, ts: number, text = 'hi'): Item => ({ k: 'user', id, ts, text, media: [] });
const say = (id: string, ts: number, md = 'words', model = opus): Item => ({ k: 'say', id, ts, md, model });
const tool = (id: string, ts: number, o: Partial<Extract<Item, { k: 'tool' }>> = {}): Extract<Item, { k: 'tool' }> => ({ k: 'tool', id, ts, tool: 'Bash', title: 'Ran make', arg: 'make', status: 'ok', durMs: 100, inputHead: '', outputHead: '', outputLines: 0, truncated: false, media: [], files: [], ...o });
const ag = (id: string, o: Partial<AgentSummary> = {}): AgentSummary => ({ id, sid: 's', kind: 'subagent', label: id, depth: 1, status: 'done', toolCalls: 1, line: '', made: { images: 0, files: 0 }, ...o });
const img = (id: string, ts: number, o: Partial<MediaRef> = {}): MediaRef => ({ id, origin: 'block', name: `${id}.png`, mime: 'image/png', ts, source: { sid: 's' }, how: 'written', itemId: `i-${id}`, ...o });
const touch = (path: string, o: Partial<FileTouch> = {}): FileTouch => ({ path, display: path, op: 'edit', add: 1, del: 0, count: 1, firstTs: 1, lastTs: 1, sources: [{ sid: 's' }], itemIds: ['i'], ...o });

describe('turns', () => {
  const items: Item[] = [tool('lost', 1), user('u1', 10), user('u1b', 12), say('a', 20, 'x', fakemodel), tool('t1', 30, { durMs: 5000 }), say('b', 40), { k: 'turn', id: 'e1', ts: 50, durMs: 40 }, user('u2', 60), tool('t2', 70, { status: 'running', durMs: undefined })];
  const turns = X.turnsOf(items);
  it('joins messages sent together and leaves out work whose message is on an earlier page', () => {
    expect(turns.map(t => [t.id, t.heads.map(h => h.id), t.steps.map(s => s.id), t.ended])).toEqual([['u1', ['u1', 'u1b'], ['t1'], true], ['u2', ['u2'], ['t2'], false]]);
  });
  it('is found by any of its messages, or by any item in it', () => {
    expect(X.findTurn(turns, 'u1b')).toBe(0); expect(X.findTurn(turns, 'zz')).toBe(-1); expect(X.turnWith(turns, 't2')?.id).toBe('u2'); expect(X.turnWith(turns, 'lost')).toBeUndefined();
  });
  it('knows who answered and how long it took', () => { expect(turns[0]!.models.map(m => m.id)).toEqual(['fakemodel', 'claude-opus-5-5']); expect(turns[0]!.end).toBe(5030); expect(turns[0]!.durMs).toBe(40); });
  it('adds up its steps', () => {
    const d = { path: '/a', display: 'a', add: 3, del: 1, hunks: [] };
    expect(X.tally([tool('a', 1, { diff: d }), tool('b', 2, { diff: d, status: 'error' }), tool('c', 3, { agentId: 'x', media: [img('m', 1)] })])).toEqual({ add: 6, del: 2, files: 1, images: 1, failed: 1, agents: ['x'], workflows: [] });
  });
});

describe('trace', () => {
  it('puts calls that overlap in different lanes and shares the last free one when there are too many', () => {
    const m = X.marksOf([tool('a', 0, { durMs: 100 }), tool('b', 10, { durMs: 100 }), tool('c', 20, { durMs: 100 }), tool('d', 30, { durMs: 10 }), tool('e', 200, { durMs: 5 })], 1000);
    expect(m.map(x => [x.id, x.lane, x.over])).toEqual([['a', 0, false], ['b', 1, false], ['c', 2, false], ['d', 0, true], ['e', 0, false]]);
  });
  it('a running call reaches now; an agent keeps its own length', () => {
    const m = X.marksOf([tool('a', 0, { status: 'running', durMs: undefined }), tool('b', 5, { agentId: 'x', durMs: 1 })], 900, new Map([['x', ag('x', { startedAt: 5, endedAt: 400 })]]));
    expect(m.map(x => [x.start, x.end, x.open])).toEqual([[0, 900, true], [5, 400, false]]);
  });
  it('kinds', () => { expect([tool('a', 1), tool('a', 1, { tool: 'Edit' }), tool('a', 1, { tool: 'Grep' }), tool('a', 1, { tool: 'Task' }), tool('a', 1, { workflowId: 'w', tool: 'x' })].map(X.kindOf)).toEqual(['command', 'edit', 'read', 'agent', 'agent']); });
  it('while it grows, the end moves in steps', () => {
    const m = X.marksOf([tool('a', 0, { durMs: 1000 })], 0), ends = new Set(Array.from({ length: 60 }, (_, i) => X.spanOf(m, 0, i * 1000, true).end));
    expect(ends.size).toBeLessThan(12); for (let t = 0; t < 1e8; t = t * 1.3 + 900) expect(X.spanOf(m, 0, t, true).end).toBeGreaterThanOrEqual(t);
    expect(X.spanOf(m, 0, 5000, false)).toEqual({ start: 0, end: 5000 });
  });
  it('never draws more than it can show, and keeps a failure visible', () => {
    const steps = Array.from({ length: 3000 }, (_, i) => tool(`t${i}`, i * 3000, { tool: ['Read', 'Bash', 'Edit'][i % 3]!, durMs: 2900, status: i === 1500 ? 'error' : 'ok' })), m = X.marksOf(steps, 9e6);
    const out = X.mergeMarks(m, X.spanOf(m, 0, 9e6, false));
    expect(out.length).toBeLessThan(320); expect(out.some(x => x.failed && x.id === 't1500')).toBe(true);
    expect(X.mergeMarks(m.slice(0, 20), X.spanOf(m, 0, 9e6, false))).toHaveLength(20);
  });
});

describe('agents', () => {
  it('start order, with what has not started last', () => expect(X.inStartOrder([ag('q'), ag('b', { startedAt: 2 }), ag('a', { startedAt: 1 }), ag('r')]).map(a => a.id)).toEqual(['a', 'b', 'q', 'r']));
  it('finds what is inside at any depth, and survives a loop', () => {
    const all = [ag('a'), ag('b', { parentAgentId: 'a' }), ag('c', { parentAgentId: 'b' }), ag('x', { parentAgentId: 'y' }), ag('y', { parentAgentId: 'x' })];
    expect(X.insideOf(all, 'a').map(a => a.id)).toEqual(['b', 'c']); expect(X.insideOf(all, 'x').map(a => a.id)).toEqual(['y']);
    expect(X.insideCounts(all).get('a')).toBe(2);
  });
  const flow: WorkflowSummary = { id: 'w', sid: 's', name: 'W', status: 'running', phases: [{ title: 'Draw', agentIds: ['a', 'b', 'ghost'] }, { title: 'Check', agentIds: [] }], agentIds: ['a', 'b', 'c'], totals: { agents: 3, running: 1, done: 2, failed: 0 }, logs: [] };
  it('phases keep their plan, and stray agents get a place at the end', () => {
    const p = X.phasesOf(flow, [ag('b', { startedAt: 1, workflowId: 'w' }), ag('a', { startedAt: 2, workflowId: 'w' }), ag('c', { workflowId: 'w' }), ag('d', { workflowId: 'w' }), ag('e')]);
    expect(p.map(x => [x.title, x.agents.map(a => a.id)])).toEqual([['Draw', ['b', 'a']], ['Check', []], ['Other agents', ['c', 'd']]]);
  });
  it('says 2 of 3 phases only when the total is known', () => {
    expect(X.phaseProgress(flow)).toBe('1 of 2 phases');
    expect(X.phaseProgress({ ...flow, phases: [{ title: 'a', agentIds: ['1'] }, { title: 'b', agentIds: ['2'] }] })).toBeUndefined();
    expect(X.phaseProgress({ ...flow, phases: flow.phases.slice(0, 1) })).toBeUndefined();
  });
  it('folds all but the last eight steps, with the words that introduce them', () => {
    const items = [...Array.from({ length: 12 }, (_, i) => [say(`s${i}`, i), tool(`t${i}`, i)]).flat()];
    const f = X.foldAt(items); expect(items[f.from]!.id).toBe('s4'); expect(f.hidden).toBe(4);
    expect(X.foldAt(items.slice(0, 10))).toEqual({ from: 0, hidden: 0 }); expect(X.foldAt([])).toEqual({ from: 0, hidden: 0 });
  });
  it('finds the failing call and the result', () => {
    expect(X.failingStep([tool('a', 1, { status: 'error' }), tool('b', 2), say('c', 3)])?.id).toBe('a'); expect(X.failingStep([tool('a', 1), tool('b', 2)])?.id).toBe('b'); expect(X.failingStep([say('a', 1)])).toBeUndefined();
    expect(X.resultOf([say('a', 1), tool('b', 2), say('c', 3)])?.id).toBe('c'); expect(X.resultOf([say('a', 1), tool('b', 2)])).toBeUndefined(); expect(X.resultOf([say('a', 1), tool('b', 2, { tool: 'StructuredOutput' })])?.id).toBe('a');
  });
});

describe('images', () => {
  it('one cell per file at its newest version', () => {
    const c = X.cellsOf([img('1', 1, { path: '/a.png' }), img('2', 2, { path: '/b.png' }), img('3', 3, { path: '/a.png' }), img('4', 4)]);
    expect(c.map(x => [x.media.id, x.versions])).toEqual([['3', 2], ['2', 1], ['4', 1]]);
  });
  it('over twenty from one call is one cell', () => {
    const many = Array.from({ length: 21 }, (_, i) => img(`m${i}`, i, { itemId: 'call', path: `/out/tiles/${i}.png` }));
    expect(X.cellsOf(many)).toMatchObject([{ folder: 'tiles', batch: { length: 21 } }]); expect(X.cellsOf(many.slice(0, 20))).toHaveLength(20);
  });
  it('groups by who made them; what is new goes last whatever its maker', () => {
    const ms = [img('p', 1, { how: 'pasted' }), img('s', 2), img('a', 3, { source: { sid: 's', agentId: 'x' } }), img('d', 4, { how: 'seen', itemId: undefined }), img('g', 5, { source: { sid: 's', agentId: 'gone' } }), img('n', 9, { source: { sid: 's', agentId: 'x' } }), img('t', 1, { mime: 'text/plain' })];
    const r = X.groupImages(ms, [ag('x', { startedAt: 1 })], m => m.ts > 8);
    expect(r.groups.map(g => [g.how, g.agentId, g.cells.map(c => c.media.id)])).toEqual([['you', undefined, ['p']], ['session', undefined, ['s']], ['agent', 'x', ['a']], ['agent', 'gone', ['g']], ['seen', undefined, ['d']]]);
    expect(r.fresh.map(c => c.media.id)).toEqual(['n']);
  });
  it('scopes', () => {
    const all = [ag('a'), ag('b', { parentAgentId: 'a' }), ag('w1', { workflowId: 'w' })];
    expect([...X.scopeIds({ agentId: 'a' }, all)!]).toEqual(['a', 'b']); expect([...X.scopeIds({ workflowId: 'w' }, all)!]).toEqual(['w1']); expect(X.scopeIds({}, all)).toBeNull();
    expect(X.inScope(null, undefined)).toBe(true); expect(X.inScope(new Set(['a']), undefined)).toBe(false);
  });
});

describe('changes', () => {
  const net = [{ path: '/r/a.c', display: 'a.c', add: 5, del: 2, hunks: [] }];
  const files = [touch('/r/a.c'), touch('/r/b.c'), touch('/else/c.c', { sources: [{ sid: 's', agentId: 'x' }] }), touch('/r/read.c', { op: 'read' })];
  it('net first, then what git calls clean, then what only the record knows', () => {
    const c = X.changeSet({ net, gitRoot: '/r', files, scope: null });
    expect([c.net, c.clean, c.recorded].map(x => x.map(r => r.path))).toEqual([['/r/a.c'], ['/r/b.c'], ['/else/c.c']]); expect([c.basis, c.add, c.del]).toEqual(['git', 5, 2]);
  });
  it('without git everything is from the record', () => {
    const c = X.changeSet({ net: [], gitRoot: undefined, files, scope: null });
    expect(c.basis).toBe('recorded'); expect(c.recorded.map(r => r.path)).toEqual(['/r/a.c', '/r/b.c', '/else/c.c']); expect(c.clean).toEqual([]);
    expect(X.changeSet({ files, scope: null }).basis).toBe('recorded');
  });
  it('by agent, by the session itself, and by a part of it', () => {
    expect(X.changeSet({ net, gitRoot: '/r', files, scope: new Set(['x']) })).toMatchObject({ net: [], clean: [], recorded: [{ path: '/else/c.c' }] });
    expect(X.changeSet({ net, gitRoot: '/r', files, scope: null, only: '' }).recorded).toEqual([]);
    expect(X.changeSet({ net: [...net, { path: '/r/z.c', display: 'z.c', add: 1, del: 1, hunks: [] }], gitRoot: '/r', files, scope: null, touchedOnly: true }).net.map(r => r.path)).toEqual(['/r/a.c']);
  });
  it('a folder is not inside one whose name it starts with', () => { expect(X.within('/r2/a', '/r')).toBe(false); expect(X.within('/r/a', '/r/')).toBe(true); expect(X.within('/anything', '/')).toBe(true); });
  it('numbers both sides of a hunk', () => {
    expect(X.diffLines({ oldStart: 4, newStart: 7, lines: [' a', '-b', '+c', '+d', ' e'] }).map(l => [l.c, l.text, l.old, l.new])).toEqual([[' ', 'a', 4, 7], ['-', 'b', 5, undefined], ['+', 'c', undefined, 8], ['+', 'd', undefined, 9], [' ', 'e', 6, 10]]);
  });
});

describe('text', () => {
  it('output loses its terminal controls and keeps the last of an overwritten line', () => {
    expect(X.plainOutput('\x1b[31mred\x1b[0m\r\nnext\x07\x1b]0;title\x07!')).toBe('red\nnext!');
    expect(X.plainOutput('10%\r50%\r100%\ndone')).toBe('100%\ndone');
  });
  it('previews the first lines and counts the rest', () => { expect(X.preview('a\nb\nc\nd\n', 2)).toEqual({ lines: ['a', 'b'], more: 2 }); expect(X.preview('', 6)).toEqual({ lines: [], more: 0 }); expect(X.preview('x'.repeat(900), 6).lines[0]!.length).toBe(400); });
  it('follows web links only', () => { expect(X.webUrl('https://git.example/pr/1')).toBe('https://git.example/pr/1'); for (const u of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '//x', '', undefined]) expect(X.webUrl(u)).toBeUndefined(); });
  it('labels a call\u2019s input', () => {
    expect(X.inputParts('Bash', { command: 'ls', description: 'List', timeout: 5, none: '' })).toEqual([{ k: 'block', name: 'command', text: 'ls', lang: 'bash' }, { k: 'line', name: 'description', value: 'List' }, { k: 'line', name: 'timeout', value: '5' }]);
    expect(X.inputParts('X', 'plain')).toEqual([{ k: 'block', name: '', text: 'plain' }]); expect(X.inputParts('X', null)).toEqual([]);
  });
  it('splits a message into words and code, fences inside fences included', () => {
    expect(X.splitFences('one\n\n```ts\nlet a = 1;\n```\ntwo\n~~~\n```\nx\n~~~')).toEqual([{ k: 'md', text: 'one' }, { k: 'code', text: 'let a = 1;', lang: 'ts' }, { k: 'md', text: 'two' }, { k: 'code', text: '```\nx', lang: undefined }]);
    expect(X.splitFences('a\n```js\nunclosed')).toEqual([{ k: 'md', text: 'a' }, { k: 'code', text: 'unclosed', lang: 'js' }]);
  });
  it('lengths for rows', () => expect([400, 9_000, 61_000, 3_540_000, 3_600_000, 3_900_000].map(X.brief)).toEqual(['<1 s', '9 s', '1 m', '59 m', '1 h', '1 h 5 m']));
  it('color never changes a character', () => {
    for (const l of ['int32_t s = 0; // a "b"', "x = 'it\\'s' # no", '<b onclick="x">', '  * not code', 'const a = `t${1}`', '0x1F + 1e9', 'ünï "çödé', '/* open', "don't"]) for (const lang of ['c', 'py', 'ts', 'html', 'css', 'sql', 'md', '', undefined]) expect(light(l, lang).map(t => t[0]).join('')).toBe(l);
    expect(light('return 1; // x', 'c')).toEqual([['return', 'hk'], [' '], ['1', 'hn'], ['; '], ['// x', 'hc']]);
  });
});
