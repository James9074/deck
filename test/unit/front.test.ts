// The front page: what was asked there, who lists it, and where the deck opens.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '../../shared/types.ts';
import { createQuick, registerQuick } from '../../server/claude/quick.ts';
import { api } from '../../client/src/lib/api.ts';
import { cleanSessions } from '../../client/src/lib/clean.ts';
import * as L from '../../client/src/lib/layout.ts';
import { parsePlace, placeText, restorePlace } from '../../client/src/lib/nav.ts';
import { PREFS } from '../../client/src/lib/prefs.ts';
import { holdNew, isAsk, listedFor, needsCount, sessionOf, sessionsFor, setKept, useDeck } from '../../client/src/lib/store.ts';
import { asksIn, askHost, clearAsk, frontBack, frontMark, goFront, installFront, keepAsk, layAsk, leaveFront, newsIn, openAsk, toFront, toggleFront, useFront, waitingOf } from '../../client/src/front/front.ts';

const log = { info() {}, warn() {}, error() {} }, MIN = 60_000, NOW = Date.now();
const S = (sid: string, o: Partial<SessionSummary> = {}): SessionSummary => ({ sid, host: 'desktop', kind: 'background', name: sid, cwd: '/home/me/dev', cwdDisplay: '~/dev', state: 'idle', line: '', startedAt: NOW - 5 * MIN, updatedAt: NOW - 5 * MIN, saidAt: NOW - 5 * MIN, openedAt: NOW, agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, ...o });
const Q = (sid: string, o: Partial<SessionSummary> = {}, ago = 5): SessionSummary => S(sid, { quick: { text: `Asked ${sid}`, at: NOW - ago * MIN }, ...o });
const host = (id: string, sessions: SessionSummary[], o: object = {}) => ({ id, name: id, link: { state: 'open', attempts: 0 }, info: { id, name: id, status: 'online' }, loaded: true, sessions, shells: [], ...o });
const put = (...hosts: object[]): void => useDeck.setState({ tab: 'all', layouts: {}, focusBy: {}, view: 'list', zen: false, seen: {}, opened: {}, notices: [], prefs: PREFS, hosts: hosts as never });
const ids = (l: readonly SessionSummary[]): string[] => l.map(x => x.sid), D = () => useDeck.getState();
const on = (): unknown => D().tab === 'front' && (D().focused().content as { sid?: string } | null)?.sid;
beforeEach(() => { put(); useFront.setState({ page: 'home', starting: [], showing: '', typing: false, from: 'all', left: 0 }); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
beforeEach(() => { vi.stubGlobal('document', { querySelector: () => null }); });

describe('what the server keeps', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-quick-')); });
  afterEach(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
  const notes = () => { const got: [string, unknown][] = []; return { got, annotate: (sid: string, p: object) => { got.push([sid, (p as { quick?: unknown }).quick]); } }; };
  it('is there after a restart', () => {
    const r = notes(), q = createQuick(dir, r, log, () => 1000);
    expect(q.add('s1', '  Is it warm?\n')).toBe(true); q.add('s2', 'And now?'); q.keep('s2', true); q.keep('s2', true); q.keep('s9', true);
    expect(r.got).toEqual([['s1', { text: 'Is it warm?', at: 1000 }], ['s2', { text: 'And now?', at: 1000 }], ['s2', { text: 'And now?', at: 1000, kept: true }]]);
    const again = notes(); createQuick(dir, again, log);
    expect(Object.fromEntries(again.got)).toEqual({ s1: { text: 'Is it warm?', at: 1000 }, s2: { text: 'And now?', at: 1000, kept: true } });
  });
  it('goes along when the conversation goes on as another session', () => {
    const q = createQuick(dir, notes(), log, () => 1000); q.add('s1', 'x');
    expect([q.carry('s1', 's2'), q.carry('s1', 's2'), q.carry('s1', 's1'), q.carry('s9', 's3')]).toEqual([true, false, false, false]); expect(q.of('s2')).toEqual({ text: 'x', at: 1000 });
  });
  it('is nothing in a damaged file', () => {
    writeFileSync(join(dir, 'quick.json'), '{"a":'); expect(createQuick(dir, notes(), log).of('a')).toBeUndefined();
    writeFileSync(join(dir, 'quick.json'), '{"a":{"text":5,"at":1},"b":null,"c":{"text":"x","at":1,"kept":"yes"}}'); const q = createQuick(dir, notes(), log); expect([q.of('a'), q.of('b'), q.of('c')]).toEqual([undefined, undefined, { text: 'x', at: 1 }]);
  });
  it.skipIf(process.getuid?.() === 0)('is not marked when it cannot be kept', () => { const r = notes(), q = createQuick(dir, r, log); chmodSync(dir, 0o500); expect(q.add('s1', 'x')).toBe(false); expect(q.of('s1')).toBeUndefined(); expect(r.got).toEqual([]); });
  it('a page can make it a session, and take that back', async () => {
    const hs: Record<string, any> = {}, q = createQuick(dir, notes(), log, () => 1000); q.add('s1', 'x');
    registerQuick({ on: (_m: string, p: string, f: any) => { hs[p] = f; } } as any, q);
    const call = (sid: string, kept: unknown) => hs['sessions/:sid/quick']({ params: { sid }, json: async () => ({ kept }) });
    expect(await call('s1', true)).toEqual({ ok: true, quick: { text: 'x', at: 1000, kept: true } }); expect(await call('s1', false)).toEqual({ ok: true, quick: { text: 'x', at: 1000 } });
    await expect(call('s9', true)).rejects.toMatchObject({ status: 404 }); await expect(call('s1', 'yes')).rejects.toMatchObject({ status: 400 });
    expect(JSON.parse(readFileSync(join(dir, 'quick.json'), 'utf8'))).toEqual({ s1: { text: 'x', at: 1000 } });
  });
  it('and what it says is checked', () => {
    const said = (quick: unknown) => cleanSessions([{ sid: 'abcdef01-0000-4000-8000-000000000000', quick }], 'mac')![0]!.quick;
    expect([said({ text: 'x', at: 1, kept: true, more: 1 }), said({ text: 'x', at: 1, kept: 1 }), said({ text: 1, at: 1 }), said({ text: 'x' }), said('x'), said(undefined)]).toEqual([{ text: 'x', at: 1, kept: true }, { text: 'x', at: 1 }, undefined, undefined, undefined, undefined]);
  });
});

describe('who lists it', () => {
  it('only the front page, until it is a session like the rest', () => {
    put(host('desktop', [S('s1'), Q('q1', { state: 'needs' }), Q('q2', { quick: { text: 'x', at: NOW, kept: true } })]));
    expect(ids(sessionsFor(D(), 'all')).sort()).toEqual(['q2', 's1']); expect(ids(Object.values(listedFor(D(), 'desktop', NOW)).flat()).sort()).toEqual(['q2', 's1']);
    expect(needsCount(D(), 'all')).toBe(0); expect(ids(asksIn(D().hosts))).toEqual(['q2', 'q1']);
  });
  it('not even before its server has said what it is', () => {
    put(host('desktop', [S('s1')])); const release = holdNew('desktop', '/home/me/dev');
    const fresh = S('new'); put(host('desktop', [S('s1'), fresh, S('else', { cwd: '/home/me/dev/x' })]));
    expect(ids(sessionsFor(D(), 'all')).sort()).toEqual(['else', 's1']); release(); expect(ids(sessionsFor(D(), 'all')).sort()).toEqual(['else', 'new', 's1']); expect(isAsk(fresh)).toBe(false);
  });
  it('says it is a session at once, and takes it back when the server does not agree', async () => {
    put(host('desktop', [Q('q1')])); const no = vi.spyOn(api, 'quick').mockRejectedValue(new Error('No')), p = setKept(sessionOf(D(), 'desktop', 'q1')!, true);
    expect(sessionOf(D(), 'desktop', 'q1')!.quick!.kept).toBe(true); expect(await p).toBe(false); expect(sessionOf(D(), 'desktop', 'q1')!.quick!.kept).toBeUndefined(); expect(no).toHaveBeenCalledWith('desktop', 'q1', true);
  });
  it('what waits for a person is first, then what was answered, then what is being done', () => {
    put(host('desktop', [Q('seen'), Q('works', { state: 'working' }, 1), Q('new', { openedAt: NOW - 60 * MIN }, 9), Q('asks', { state: 'needs' }, 30), Q('gone', { state: 'needs', archivedAt: 1 }), Q('kept', { state: 'needs', quick: { text: 'x', at: NOW, kept: true } })]));
    expect(ids(waitingOf(D(), NOW))).toEqual(['asks', 'new', 'works']); expect(frontMark(D(), NOW)).toEqual({ needs: 1, fresh: 1, working: true });
  });
  it('a machine that is away has no mark: nobody can answer there', () => { put(host('desktop', [Q('asks', { state: 'needs' })], { gone: true })); expect(frontMark(D(), NOW).needs).toBe(0); });
  it('is done on the first machine that is there', () => { const a = host('desktop', [], { info: { status: 'offline' } }) as never, b = host('mac', []) as never, c = host('mini', []) as never; expect([askHost([b, c]), askHost([a, c]), askHost([a]), askHost([])]).toEqual(['mac', 'mini', 'desktop', '']); });
});

describe('there and back', () => {
  it('whatever opens it opens it on its page, and a session like the rest opens elsewhere', () => {
    put(host('desktop', [S('s1'), Q('q1')])); openAsk({ host: 'desktop', sid: 'q1' }); expect(on()).toBe('q1');
    D().setTab('all'); D().open({ type: 'chat', host: 'desktop', sid: 'q1' }); expect(on()).toBe('q1');
    D().open({ type: 'chat', host: 'desktop', sid: 's1' }); expect(D().tab).not.toBe('front');
  });
  it('one step at a time: to the field, then to where one was', () => {
    put(host('desktop', [Q('q1')])); D().setTab('desktop'); goFront(); openAsk({ host: 'desktop', sid: 'q1' }); frontBack(); expect(D().tab).toBe('front'); expect(D().focused().content).toBeNull(); frontBack(); expect(D().tab).toBe('desktop');
    goFront(); put(host('mac', [])); useDeck.setState({ tab: 'front' }); leaveFront(); expect(D().tab).toBe('all'); // that machine is gone
  });
  describe('as it was left', () => {
    let off = (): void => {};
    beforeEach(() => { vi.useFakeTimers({ now: NOW }); off = installFront(); put(host('desktop', [S('s1'), Q('q1'), Q('q2')])); openAsk({ host: 'desktop', sid: 'q1' }); });
    afterEach(() => { off(); vi.useRealTimers(); });
    const away = (min: number): void => { D().setTab('all'); vi.setSystemTime(Date.now() + min * MIN); };
    it('for half an hour, then its field', () => {
      away(29); toFront(); expect(on()).toBe('q1'); away(29); toggleFront(); expect(on()).toBe('q1'); // counted from when it was left last
      away(31); toFront(); expect(on()).toBeUndefined(); expect(D().tab).toBe('front'); expect(D().focused().content).toBeNull();
    });
    it('a session that is opened is elsewhere too', () => { D().open({ type: 'chat', host: 'desktop', sid: 's1' }); expect(D().tab).toBe('all'); toFront(); expect(on()).toBe('q1'); });
    it('whoever is there already gets the field, and finds the field again', () => { toFront(); expect(D().focused().content).toBeNull(); away(1); toFront(); expect(D().focused().content).toBeNull(); });
    it('not with what was cleared, was made a session, or is gone', () => {
      for (const l of [[Q('q1', { archivedAt: NOW })], [Q('q1', { quick: { text: 'x', at: NOW, kept: true } })], []]) { put(host('desktop', [Q('q1')])); openAsk({ host: 'desktop', sid: 'q1' }); away(1); D().patchHost('desktop', { sessions: l }); toFront(); expect(D().tab).toBe('front'); expect(D().focused().content).toBeNull(); }
    });
    it('with one whose machine has not been heard from yet', () => { away(1); D().patchHost('desktop', { sessions: [], loaded: false }); toFront(); expect(on()).toBe('q1'); });
    it('with what was starting, and has started since', () => {
      useFront.setState({ starting: [{ id: 'n1', host: 'desktop', text: 'Warm?', at: NOW, said: { text: 'Warm?', attachments: [] } }], showing: 'n1' }); away(1); toFront(); expect(D().tab).toBe('front'); expect(useFront.getState().showing).toBe('n1');
      away(1); useFront.setState({ starting: [] }); layAsk({ host: 'desktop', sid: 'q2' }); expect(D().tab).toBe('all'); toFront(); expect(on()).toBe('q2'); expect(useFront.getState().showing).toBe('');
    });
    it('also when the deck is opened, on it or elsewhere', () => {
      const open = (opens: 'all' | 'front'): unknown => { vi.stubGlobal('history', { state: null }); vi.stubGlobal('location', { hash: '', pathname: '/', search: '' }); useDeck.setState({ tab: opens === 'all' ? 'front' : 'all', prefs: { ...PREFS, opens } }); restorePlace(); if (opens === 'all') { expect(D().tab).toBe('all'); toFront(); } return on(); };
      away(29); expect(open('front')).toBe('q1'); away(29); expect(open('all')).toBe('q1');
      away(31); expect(open('all')).toBeUndefined(); openAsk({ host: 'desktop', sid: 'q1' }); away(31); expect(open('front')).toBeUndefined();
    });
  });
  it('made a session, it leaves the page', () => {
    vi.spyOn(api, 'quick').mockResolvedValue({ ok: true } as never); put(host('desktop', [Q('q1')])); openAsk({ host: 'desktop', sid: 'q1' }); keepAsk(sessionOf(D(), 'desktop', 'q1')!);
    expect(D().tab).toBe('all'); expect((D().focused().content as { sid: string }).sid).toBe('q1'); goFront(); expect(D().focused().content).toBeNull();
  });
  it('cleared, it leads to the field, and Undo brings it back', () => {
    vi.spyOn(api, 'archive').mockResolvedValue({ ok: true } as never); put(host('desktop', [Q('q1')])); openAsk({ host: 'desktop', sid: 'q1' }); clearAsk(sessionOf(D(), 'desktop', 'q1')!);
    expect(D().focused().content).toBeNull(); expect(ids(asksIn(D().hosts))).toEqual([]);
    D().notices.find(n => n.text === 'Cleared')!.action!.run(); expect(on()).toBe('q1'); expect(ids(asksIn(D().hosts))).toEqual(['q1']);
  });
  it('has an address of its own, with nothing on it too', () => {
    const empty = L.leaf(null), p = placeText({ tab: 'front', layout: empty, focus: empty.id }); expect(p).toBe('/-&tab=front'); expect(parsePlace(`#${p}`)).toMatchObject({ tab: 'front' }); expect(parsePlace('#/-')).toBeNull();
  });
});

describe('what the deck opens on', () => {
  const opened = (opens: 'all' | 'front' | 'last', tab: string, hash = '', state: unknown = null): string => { vi.stubGlobal('history', { state }); vi.stubGlobal('location', { hash, pathname: '/', search: '' }); useDeck.setState({ tab, prefs: { ...PREFS, opens } }); restorePlace(); return D().tab; };
  beforeEach(() => put(host('desktop', [])));
  it('is All, unless somebody wants something else', () => { expect(PREFS.opens).toBe('all'); expect([opened('all', 'desktop'), opened('all', 'front'), opened('front', 'desktop'), opened('last', 'desktop'), opened('last', 'front')]).toEqual(['all', 'all', 'front', 'desktop', 'front']); });
  it('a link, and a page that is loaded again, lead where they did', () => { expect(opened('front', 'all', '#/desktop/s1&tab=desktop')).toBe('desktop'); expect(opened('all', 'all', '', { deck: { tab: 'front', layout: L.leaf(null), focus: '', view: 'list' } })).toBe('front'); });
});

describe('news from elsewhere', () => {
  const H = (...l: SessionSummary[]) => [host('desktop', l)] as never;
  it('is what came to something: not what was done before, and not a session', () => {
    const was = H(Q('a', { state: 'working' }), Q('b', { state: 'working' }), Q('c', { state: 'working' }), Q('d'), S('s', { state: 'working' }), Q('e', { state: 'working' })), now = H(Q('a', { state: 'done' }), Q('b', { state: 'needs' }), Q('c', { state: 'failed' }), Q('d'), S('s'), Q('e', { state: 'stopped' }), Q('new', { state: 'done' }));
    expect(newsIn(was, now).map(n => [n.x.sid, n.what])).toEqual([['a', 'done'], ['b', 'needs'], ['c', 'failed']]);
    expect(newsIn([host('desktop', [], { loaded: false })] as never, now)).toEqual([]); expect(newsIn([], now)).toEqual([]);
  });
  it('is told wherever one is, except on the page itself', () => {
    const off = installFront(); put(host('desktop', [Q('a', { state: 'working' })])); D().patchHost('desktop', { sessions: [Q('a', { state: 'done' })] });
    expect(D().notices.map(n => n.text)).toEqual(['Answered: Asked a']); D().notices[0]!.action!.run(); expect(on()).toBe('a');
    put(host('desktop', [Q('a', { state: 'working' })])); goFront(); D().patchHost('desktop', { sessions: [Q('a', { state: 'done' })] }); expect(D().notices).toEqual([]); off();
  });
});
