// The dot beside a session's name: Claude said something, and the session was not open since.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../client/src/lib/api.ts';
import { cleanSessions } from '../../client/src/lib/clean.ts';
import { isUnread, newsAt, sessionOf, useDeck } from '../../client/src/lib/store.ts';

const MIN = 60_000, HOUR = 60 * MIN, NOW = Date.UTC(2026, 11, 6, 12);
const session = (o: object = {}) => ({ host: 'mac', sid: 's1', state: 'done' as const, updatedAt: NOW - 10 * MIN, saidAt: NOW - 30 * MIN, ...o });

describe('the dot', () => {
  const unread = (o: object, d: { seen?: number; opened?: number } = {}): boolean => isUnread({ seen: d.seen ? { 'mac/s1': d.seen } : {}, opened: d.opened ? { 'mac/s1': d.opened } : {} }, session(o), NOW);
  it('is there until the session was opened: here, or on another device', () => {
    expect(unread({})).toBe(true);
    expect(unread({}, { opened: NOW - 31 * MIN })).toBe(true); expect(unread({}, { opened: NOW - 29 * MIN })).toBe(false);
    expect(unread({ openedAt: NOW - 31 * MIN })).toBe(true); expect(unread({ openedAt: NOW - 29 * MIN })).toBe(false);
  });
  it('a server from before does not keep that: then what was looked at in this browser counts', () => { expect(unread({}, { seen: NOW - 29 * MIN })).toBe(false); });
  it('does not come back for what Claude Code writes down afterwards', () => { expect(unread({ updatedAt: NOW, openedAt: NOW - 29 * MIN })).toBe(false); });
  it('comes back when Claude says something else', () => { expect(unread({ saidAt: NOW - 5 * MIN, openedAt: NOW - 29 * MIN })).toBe(true); });
  it('is not there while Claude works, nor after a day', () => {
    expect(unread({ state: 'working' })).toBe(false);
    expect(unread({ saidAt: NOW - 25 * HOUR, updatedAt: NOW })).toBe(false);
  });
  it('a server from before does not say when Claude spoke: then any change counts', () => {
    expect(newsAt(session({ saidAt: undefined }))).toBe(NOW - 10 * MIN);
    expect(unread({ saidAt: undefined, openedAt: NOW - 29 * MIN })).toBe(true);
  });
  it('what a server says about it is checked', () => {
    const said = (v: unknown) => { const x = cleanSessions([{ sid: 'abcdef01-0000-4000-8000-000000000000', saidAt: v, openedAt: v, updatedAt: 7 }], 'mac')![0]!; return [x.saidAt, x.openedAt]; };
    expect([said(5), said('5'), said(undefined)]).toEqual([[5, 5], [undefined, undefined], [undefined, undefined]]);
  });
});

describe('a session on the screen', () => {
  const on: Record<string, ((e: object) => void)[]> = {}, page = { visibilityState: 'visible', hasFocus: () => true, addEventListener: (t: string, f: (e: object) => void) => { (on[t] ??= []).push(f); } };
  let onScreen: (host: string, sid: string) => () => void, told: string[] = [];
  const does = (type: string, o: object = {}) => { for (const f of on[type] ?? []) f({ type, ...o }); };
  const list = (o: object = {}) => useDeck.setState({ hosts: [{ id: 'mac', sessions: [session(o)] }] as any });
  const dot = () => isUnread(useDeck.getState(), sessionOf(useDeck.getState(), 'mac', 's1')!, Date.now());
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  beforeEach(async () => {
    vi.useFakeTimers({ now: NOW }); told = [];
    Object.assign(page, { visibilityState: 'visible', hasFocus: () => true });
    vi.stubGlobal('document', page); vi.stubGlobal('addEventListener', page.addEventListener);
    vi.spyOn(api, 'opened').mockImplementation(async (host, sid) => { told.push(`${host}/${sid}`); return { ok: true, openedAt: Date.now() }; });
    useDeck.setState({ seen: {}, opened: {} }); list();
    ({ onScreen } = await import('../../client/src/lib/opened.ts')); // listens from the first time on
    does('keydown');
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useDeck.setState({ hosts: [], opened: {} }); });

  it('is read at once, however soon it is left, and its server is told once', () => {
    expect(dot()).toBe(true);
    const leave = onScreen('mac', 's1'); expect(dot()).toBe(false); later(50); leave();
    expect(dot()).toBe(false); expect(told).toEqual(['mac/s1']);
  });
  it('is read also when the clock of its server is ahead', () => { list({ saidAt: NOW + 5 * MIN }); onScreen('mac', 's1')(); expect(dot()).toBe(false); });
  it('is read in this browser when the server does not take it', async () => {
    vi.mocked(api.opened).mockRejectedValue(new Error('404')); onScreen('mac', 's1')(); await Promise.resolve(); expect(dot()).toBe(false);
  });
  it('what Claude says there is read as it comes, while somebody is there', () => {
    const leave = onScreen('mac', 's1'); later(30_000); list({ saidAt: Date.now() }); expect(dot()).toBe(false); expect(told).toHaveLength(2);
    later(10_000); list({ saidAt: Date.now(), state: 'working' }); expect(told).toHaveLength(2); // there is more to come
    list({ saidAt: Date.now() }); expect(told).toHaveLength(3); leave();
  });
  it('but not when nobody is: after a minute without a touch, or with another window in front', () => {
    const leave = onScreen('mac', 's1'); later(61_000); list({ saidAt: Date.now() }); expect(dot()).toBe(true); expect(told).toHaveLength(1);
    does('pointermove', { screenX: 5, screenY: 5 }); expect(dot()).toBe(false); expect(told).toHaveLength(2); // back at the desk
    later(61_000); list({ saidAt: Date.now() }); does('pointermove', { screenX: 5, screenY: 5 }); expect(dot()).toBe(true); // the page moved, not the mouse
    does('keydown'); expect(dot()).toBe(false);
    page.hasFocus = () => false; later(1000); list({ saidAt: Date.now() }); expect(dot()).toBe(true);
    page.hasFocus = () => true; does('focus'); expect(dot()).toBe(false); leave();
  });
  it('is not read by a page that loads where nobody sees it', () => {
    page.visibilityState = 'hidden'; const leave = onScreen('mac', 's1'); expect(dot()).toBe(true); expect(told).toEqual([]);
    page.visibilityState = 'visible'; does('visibilitychange'); expect(dot()).toBe(false); leave();
  });
  it('is read to the end when it is left, however long nothing was touched', () => {
    const leave = onScreen('mac', 's1'); later(5 * MIN); list({ saidAt: Date.now() - 1000 }); expect(dot()).toBe(true); leave(); expect(dot()).toBe(false); expect(told).toHaveLength(2);
  });
  it('once it was left, nothing there is read any more', () => {
    onScreen('mac', 's1')(); later(5000); list({ saidAt: Date.now() }); does('keydown'); expect(dot()).toBe(true);
  });
});
