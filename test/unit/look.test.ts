import { describe, expect, it } from 'vitest';
import type { HostEntry, Look } from '../../client/src/lib/store.ts';
import { isAway, load, needsCount, parseLook, withChanges } from '../../client/src/lib/store.ts';
import { PREFS } from '../../client/src/lib/prefs.ts';

const base: Look = { theme: 'system', sideW: 288, prefs: { ...PREFS } };
const link = (state: HostEntry['link']['state'], attempts = 0, restarting = false): HostEntry['link'] => ({ state, since: 0, restarting, attempts });
const host = (p: Partial<HostEntry>): HostEntry => ({ id: 'mac', name: 'mac', self: false, link: link('open'), sessions: [], loaded: true, shells: [], ...p });

describe('what Settings changes, in several tabs', () => {
  it('a tab puts in only what it changed itself', () => {
    const stored: Look = { ...base, theme: 'dark', prefs: { ...PREFS, enter: 'newline' } };
    expect(withChanges(stored, base, { ...base, sideW: 320, prefs: { ...PREFS, chat: 120 } })).toEqual({ ...stored, sideW: 320, prefs: { ...PREFS, enter: 'newline', chat: 120 } });
    expect(withChanges(stored, base, base)).toEqual(stored);
  });
  it('takes nothing that makes no sense, and keeps what it had', () => {
    expect(parseLook('{"theme":"pink","sideW":9000,"gone":true,"prefs":{"enter":"newline"}}', base)).toEqual({ ...base, sideW: 480, prefs: { ...PREFS, enter: 'newline' } });
    expect(parseLook('{', base)).toEqual(base);
    expect(parseLook(null, { ...base, theme: 'dark' }).theme).toBe('dark');
  });
  it('is found where it was kept before', () => { expect(load(JSON.stringify({ theme: 'dark', sideW: 300, prefs: { chat: 110 } }))).toMatchObject({ theme: 'dark', sideW: 300, prefs: { chat: 110 } }); });
});

describe('a server that cannot be reached', () => {
  it('is away once that is certain, and not while it restarts', () => {
    expect(isAway(host({}))).toBe(false);
    expect(isAway(host({ link: link('retrying', 2) }))).toBe(false);
    expect(isAway(host({ link: link('retrying', 9, true) }))).toBe(false);
    expect(isAway(host({ link: link('retrying', 5) }))).toBe(true);
    expect(isAway(host({ link: link('connecting'), loaded: false }))).toBe(false);
    expect(isAway(host({ link: link('retrying', 1), loaded: false }))).toBe(true);
    expect(isAway(host({ info: { id: 'mac', name: 'mac', status: 'offline' } }))).toBe(true);
    expect(isAway(host({ gone: false, link: link('retrying', 9) }))).toBe(false); // the hub says
    expect(isAway(host({ gone: true }))).toBe(true);
  });
  it('counts for nothing that can be answered', () => {
    const sessions = [{ sid: 'a', host: 'mac', state: 'needs' }] as HostEntry['sessions'];
    const s = (p: Partial<HostEntry>) => ({ hosts: [host({ sessions, ...p })] }) as Parameters<typeof needsCount>[0];
    expect(needsCount(s({}), 'all')).toBe(1);
    expect(needsCount(s({ gone: true }), 'all')).toBe(0);
  });
});
