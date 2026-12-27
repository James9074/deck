import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createArchive, createOpened, createPins, registerArchive } from '../../server/claude/archive.ts';
import { api } from '../../client/src/lib/api.ts';
import { archivedFor, isArchived, isPinned, listedFor, pinnedFor, sessionOf, sessionsFor, setArchived, setPinned, useDeck, withMarks } from '../../client/src/lib/store.ts';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-arch-')); });
afterEach(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });
const log = { info() {}, warn() {}, error() {} };
const notes = () => { const got: [string, unknown][] = []; return { got, annotate: (sid: string, p: object) => { got.push([sid, (p as { archivedAt?: number }).archivedAt]); } }; };

describe('the archive', () => {
  it('keeps what was put away, over a restart', () => {
    const r = notes(), a = createArchive(dir, r, log, () => 1000);
    a.set('s1', true); a.set('s1', true); a.set('s2', true); a.set('s2', false);
    expect(r.got).toEqual([['s1', 1000], ['s2', 1000], ['s2', undefined]]);
    expect(JSON.parse(readFileSync(join(dir, 'archived.json'), 'utf8'))).toEqual({ s1: 1000 });
    const again = notes(); createArchive(dir, again, log);
    expect(again.got).toEqual([['s1', 1000]]);
  });
  it('starts empty with a damaged file', () => { writeFileSync(join(dir, 'archived.json'), '{"a":"x","b":'); const r = notes(); expect(createArchive(dir, r, log).at('a')).toBeUndefined(); expect(r.got).toEqual([]); });
  it.skipIf(process.getuid?.() === 0)('says so when it cannot be kept, and changes nothing', () => {
    const r = notes(), a = createArchive(dir, r, log); chmodSync(dir, 0o500);
    expect(() => a.set('s1', true)).toThrow(/saved/); expect(a.at('s1')).toBeUndefined(); expect(r.got).toEqual([]);
  });
  it('answers for sessions it knows, in the list or put away', async () => {
    const hs: Record<string, any> = {}; const r = { ...notes(), get: (sid: string) => (sid === 's1' ? {} : undefined) };
    registerArchive({ on: (_m: string, p: string, f: any) => { hs[p] = f; } } as any, { registry: r, config: { dataDir: dir } } as any, log);
    const call = (sid: string, archived: unknown) => hs['sessions/:sid/archive']({ params: { sid }, json: async () => ({ archived }) });
    expect(await call('s1', true)).toMatchObject({ ok: true }); expect(await call('s1', false)).toEqual({ ok: true, archivedAt: undefined, pinnedAt: undefined });
    await expect(call('s9', true)).rejects.toMatchObject({ status: 404 }); await expect(call('s1', 'yes')).rejects.toMatchObject({ status: 400 });
  });
});

describe('pins', () => {
  const pinNotes = () => { const got: [string, string][] = []; return { got, annotate: (sid: string, p: object) => { got.push([sid, JSON.stringify(p)]); } }; };
  it('are kept over a restart, in the order they were made', () => {
    let t = 1000; const a = createPins(dir, pinNotes(), log, () => t++);
    a.set('b', true); a.set('a', true); a.set('b', true);
    expect(JSON.parse(readFileSync(join(dir, 'pinned.json'), 'utf8'))).toEqual({ b: 1000, a: 1001 });
    const r = pinNotes(), again = createPins(dir, r, log); expect(r.got).toEqual([['b', '{"pinnedAt":1000}'], ['a', '{"pinnedAt":1001}']]); expect(again.at('b')).toBe(1000);
  });
  it('go along when the conversation goes on as another session', () => {
    const a = createPins(dir, pinNotes(), log, () => 7); a.set('old', true);
    expect([a.carry('old', 'new'), a.at('new'), a.carry('old', 'new'), a.carry('none', 'x'), a.carry('old', 'old')]).toEqual([true, 7, false, false, false]);
  });
  it('and the archive exclude each other', async () => {
    const hs: Record<string, any> = {}, r = { ...pinNotes(), get: (sid: string) => (sid === 's1' ? {} : undefined) };
    const { archive, pins } = registerArchive({ on: (_m: string, p: string, f: any) => { hs[p] = f; } } as any, { registry: r, config: { dataDir: dir } } as any, log);
    const call = (path: string, sid: string, b: object) => hs[`sessions/:sid/${path}`]({ params: { sid }, json: async () => b });
    expect((await call('pin', 's1', { pinned: true })).pinnedAt).toBeGreaterThan(0);
    await call('archive', 's1', { archived: true }); expect([pins.at('s1'), !!archive.at('s1')]).toEqual([undefined, true]);
    await call('pin', 's1', { pinned: true }); expect([!!pins.at('s1'), archive.at('s1')]).toEqual([true, undefined]);
    await call('pin', 's1', { pinned: false }); expect([pins.at('s1'), archive.at('s1')]).toEqual([undefined, undefined]);
    await expect(call('pin', 's9', { pinned: true })).rejects.toMatchObject({ status: 404 }); await expect(call('pin', 's1', { pinned: 1 })).rejects.toMatchObject({ status: 400 });
  });
});

describe('when a session was opened', () => {
  const HOUR = 3_600_000, all = () => { const got: [string, string][] = []; return { got, annotate: (sid: string, p: object) => { got.push([sid, JSON.stringify(p)]); } }; };
  it('is kept over a restart, the last time counts, and not for ever', () => {
    let t = 1000; const r = all(), a = createOpened(dir, r, log, () => t);
    a.again('s1'); t = 2000; expect(a.again('s1')).toBe(2000);
    expect(r.got).toEqual([['s1', '{"openedAt":1000}'], ['s1', '{"openedAt":2000}']]);
    t = 24 * HOUR; a.again('s2'); const again = all(); createOpened(dir, again, log, () => t);
    expect(again.got).toEqual([['s1', '{"openedAt":2000}'], ['s2', `{"openedAt":${24 * HOUR}}`]]);
    t = 49 * HOUR; const late = all(), b = createOpened(dir, late, log, () => t); expect(late.got.map(x => x[0])).toEqual(['s2']);
    b.again('s3'); expect(Object.keys(JSON.parse(readFileSync(join(dir, 'opened.json'), 'utf8')))).toEqual(['s2', 's3']);
  });
  it('is said about sessions that are here', async () => {
    const hs: Record<string, any> = {}, r = { ...all(), get: (sid: string) => (sid === 's1' ? {} : undefined) };
    registerArchive({ on: (_m: string, p: string, f: any) => { hs[p] = f; } } as any, { registry: r, config: { dataDir: dir } } as any, log);
    const call = (sid: string) => hs['sessions/:sid/opened']({ params: { sid }, json: async () => ({}) });
    const one = await call('s1'); expect(one.ok).toBe(true); expect(r.got).toEqual([['s1', JSON.stringify({ openedAt: one.openedAt })]]);
    await expect(call('s9')).rejects.toMatchObject({ status: 404 });
  });
});

describe('pinned on the page', () => {
  const s = (o: object = {}) => ({ sid: 's1', host: 'h', name: 's1', state: 'idle', updatedAt: 1, ...o }) as any, now = () => sessionOf(useDeck.getState(), 'h', 's1')!;
  const list = (o: object = {}) => useDeck.setState({ hosts: [{ id: 'h', sessions: withMarks('h', [s(o)]) }] as any }); // the server sends one
  let answer: (ok: boolean) => void = () => {};
  beforeEach(() => { vi.useFakeTimers(); useDeck.setState({ hosts: [{ id: 'h', sessions: [s()] }] as any, notices: [] } as any); for (const k of ['pin', 'archive'] as const) vi.spyOn(api, k).mockImplementation(() => new Promise((y, n) => { answer = ok => (ok ? y({ ok: true }) : n(new Error('No'))); })); });
  afterEach(() => { vi.advanceTimersByTime(60_000); list(); vi.useRealTimers(); vi.restoreAllMocks(); });
  it('stays there while the lists that were on their way come in', async () => {
    const p = setPinned(s(), true); expect(isPinned(now())).toBe(true);
    list(); expect(isPinned(now())).toBe(true);
    answer(true); await p; list(); expect(isPinned(now())).toBe(true);
    list({ pinnedAt: 77 }); expect(now().pinnedAt).toBe(77); // the server has it
    list(); expect(isPinned(now())).toBe(false); // and whoever unpins it elsewhere is believed
  });
  it('is not held for ever against what the server says', async () => {
    const p = setPinned(s(), true); answer(true); await p; list(); expect(isPinned(now())).toBe(true);
    vi.advanceTimersByTime(16_000); list(); expect(isPinned(now())).toBe(false);
  });
  it('goes back when it was not done, unless it was changed again', async () => {
    const p = setPinned(s(), true); answer(false); await p; expect(isPinned(now())).toBe(false); list(); expect(isPinned(now())).toBe(false);
    const one = setPinned(s(), true), no = answer, two = setArchived(s(), true, true); no(false); await one; expect(isArchived(now())).toBe(true);
    answer(true); await two; list({ pinnedAt: 5 }); expect([isArchived(now()), isPinned(now())]).toEqual([true, false]);
  });
});

describe('the lists', () => {
  it('have what is pinned in the order it was pinned, whatever it does, unless it was put away', () => {
    const s = (sid: string, state: string, pinnedAt?: number, archivedAt?: number) => ({ sid, host: 'h', name: sid, state, pinnedAt, archivedAt, updatedAt: 1 }) as any;
    useDeck.setState({ hosts: [{ id: 'h', sessions: [s('a', 'done', 9), s('b', 'working', 5), s('c', 'needs', 7), s('d', 'idle'), s('e', 'done', 1, 2)] }] as any });
    expect(pinnedFor(useDeck.getState(), 'all').map(x => x.sid)).toEqual(['b', 'c', 'a']);
    expect([isPinned(s('x', 'idle', 1)), isPinned(s('x', 'idle')), isPinned(s('x', 'idle', 1, 2))]).toEqual([true, false, false]);
  });
  it('stand still: the newest session first, whatever anyone does', () => {
    const HOUR = 3_600_000, now = 100 * HOUR;
    const s = (sid: string, state: string, startedAt: number, quiet: number, more: object = {}) => ({ sid, host: 'h', name: sid, state, startedAt, updatedAt: now - quiet, ...more }) as any;
    const list = (...rows: any[]) => { useDeck.setState({ hosts: [{ id: 'h', sessions: rows }] as any }); const l = listedFor(useDeck.getState(), 'all', now); return [l.needs, l.active, l.earlier].map(g => g.map(x => x.sid).join('')); };
    const a = s('a', 'working', 1, 0), b = s('b', 'working', 2, 60_000), c = s('c', 'working', 3, 5 * HOUR), d = s('d', 'done', 4, HOUR + 1), e = s('e', 'idle', 5, HOUR - 1);
    expect(list(a, b, c, d, e)).toEqual(['', 'ecba', 'd']); // at work, or quiet for less than an hour
    expect(list(e, { ...b, updatedAt: now }, d, { ...a, state: 'done' }, { ...c, state: 'failed', updatedAt: now - 5 })).toEqual(['', 'ecba', 'd']); // a turn that ends or begins moves nothing
    expect(list(a, { ...b, state: 'needs' }, c, d, e)).toEqual(['b', 'eca', 'd']);
    expect(list(a, b, c, { ...d, state: 'working' }, e)).toEqual(['', 'edcba', '']);
    expect(list(s('y', 'idle', 1, 0), s('x', 'idle', 1, 9), s('p', 'working', 9, 0, { pinnedAt: 1 }), s('z', 'working', 9, 0, { archivedAt: 1 }), s('n', 'needs', 1, 2 * HOUR, { archivedAt: 1 }))).toEqual(['n', 'xy', '']);
  });
  it('leave out what was put away, unless it needs you', () => {
    const s = (sid: string, state: string, archivedAt?: number) => ({ sid, host: 'h', name: sid, state, archivedAt, updatedAt: 1 }) as any;
    useDeck.setState({ hosts: [{ id: 'h', sessions: [s('a', 'idle'), s('b', 'done', 5), s('c', 'needs', 6), s('d', 'working', 9)] }] as any });
    const d = useDeck.getState();
    expect(sessionsFor(d, 'all').map(x => x.sid)).toEqual(['c', 'a']);
    expect(archivedFor(d, 'all').map(x => x.sid)).toEqual(['d', 'b']);
    expect(isArchived(s('e', 'needs', 1))).toBe(false);
  });
});
