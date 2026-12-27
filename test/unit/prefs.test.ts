import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeInfo, SessionSummary } from '../../shared/types.ts';
import { offered, parseKept, pickInto, withPicked } from '../../client/src/dialogs/spawn.ts';
import { columnLeft, place } from '../../client/src/lib/inspect.ts';
import * as L from '../../client/src/lib/layout.ts';
import { PREFS, RANGES, applyPrefs, codeUnit, fitRange, onSizes, parsePrefs, sizesFor, unit } from '../../client/src/lib/prefs.ts';
import { load, useDeck, withoutTests, type HostEntry } from '../../client/src/lib/store.ts';
import { listensOn, lockNote, lockedBy, parseKnown, plainTime, tidyNode } from '../../client/src/settings/node.ts';
import { newlyWaiting } from '../../client/src/settings/notify.ts';

afterEach(() => { useDeck.setState({ prefs: { ...PREFS } }); vi.unstubAllGlobals(); });

describe('test sessions', () => {
  it('are not in a list, unless the settings say so', () => {
    const l = [{ name: 'zz-probe' }, { name: 'Pizza' }, { name: 'a zz-top' }], plain = [{ name: 'a' }];
    expect([withoutTests(l).map(x => x.name), withoutTests(l, true), withoutTests(plain)]).toEqual([['Pizza', 'a zz-top'], l, plain]); expect(withoutTests(plain)).toBe(plain); // nothing to draw again
    expect([PREFS.router, parsePrefs({ router: 'never' }).router, parsePrefs({ router: 'x' }).router]).toEqual(['used', 'never', 'used']); useDeck.setState({ prefs: { ...PREFS, tests: true } }); expect(withoutTests(l)).toBe(l); expect([parsePrefs({ tests: true }).tests, parsePrefs({ tests: 'yes' }).tests]).toEqual([true, false]);
  });
});

describe('what is kept', () => {
  it('starts from the defaults', () => {
    expect(parsePrefs(undefined)).toEqual(PREFS);
    for (const junk of [null, 7, 'x', [], { scale: null }, { scale: '120' }, { scale: NaN }, { face: 'comic' }, { focusBox: 'yes' }, { images: {} }]) expect(parsePrefs(junk)).toEqual(PREFS);
  });
  it('keeps numbers inside their range and on a step', () => {
    for (const [k, r] of Object.entries(RANGES)) {
      expect(parsePrefs({ [k]: -1e9 })[k as keyof typeof RANGES]).toBe(r.min);
      expect(parsePrefs({ [k]: 1e9 })[k as keyof typeof RANGES]).toBe(r.max);
    }
    expect(parsePrefs({ scale: 101 }).scale).toBe(100);
    expect(parsePrefs({ scale: 103 }).scale).toBe(105);
    expect(parsePrefs({ term: 12.3 }).term).toBe(12.5);
    expect(parsePrefs({ images: 1.6 }).images).toBe(2);
    expect(fitRange('5', RANGES.scale)).toBeNull();
    expect(fitRange(Infinity, RANGES.scale)).toBeNull();
    expect(parsePrefs(PREFS)).toEqual(PREFS); // every default is on its own step
  });
  it('leaves the rest as it was when one part makes no sense', () => {
    const have = { ...PREFS, scale: 120, face: 'hanken' as const };
    expect(parsePrefs({ scale: 'big', face: 'system', enter: 1 }, have)).toEqual({ ...have, face: 'system' });
    expect(Object.keys(parsePrefs({ extra: 1 }))).toEqual(Object.keys(PREFS));
  });
  it('goes through the store and back', () => {
    const want = { ...PREFS, scale: 125, chat: 140, term: 15.5, spacing: 'airy' as const, density: 'minimal' as const, enter: 'newline' as const, focusBox: false, images: 0, notify: true, motion: 'reduce' as const, times: 'all' as const };
    expect(load(JSON.stringify({ prefs: want })).prefs).toEqual(want);
    expect(load(JSON.stringify({ theme: 'dark' })).prefs).toEqual(PREFS); // saved before there were any
    expect(load('{"prefs":{"scale":9000,"face":4}}').prefs).toEqual({ ...PREFS, scale: 150 });
    expect(load('not json').prefs).toEqual(PREFS);
  });
  it('checks what the page asks for too', () => {
    useDeck.getState().setPrefs({ scale: 400, density: 'huge' as never });
    expect(useDeck.getState().prefs).toEqual({ ...PREFS, scale: 150 });
  });
});

describe('sizes', () => {
  it('shrinks the type but not the targets on a touch screen', () => {
    expect(sizesFor({ ...PREFS, scale: 80 }, false)).toMatchObject({ u: 0.8, type: 1 });
    expect(sizesFor({ ...PREFS, scale: 80 }, true)).toMatchObject({ u: 1, type: 0.8 });
    expect(sizesFor({ ...PREFS, scale: 150 }, true)).toMatchObject({ u: 1.5, type: 1 });
    for (const scale of [80, 95, 100, 130]) { const t = sizesFor({ ...PREFS, scale }, true); expect(t.u * t.type).toBeCloseTo(scale / 100); expect(t.u).toBeGreaterThanOrEqual(1); }
  });
  it('reaches code that has to know a size, at once', () => {
    const heard: number[] = [], off = onSizes(() => heard.push(unit()));
    useDeck.getState().setPrefs({ scale: 150 });
    expect([unit(), L.MIN_W, L.MIN_H, L.GUTTER]).toEqual([1.5, 510, 360, 12]);
    expect(L.zonesFor({ x: 0, y: 0, w: 900, h: 900 }, 1)).toEqual(['center', 'top', 'bottom']); // too narrow to split at this size
    useDeck.getState().setPrefs({ code: 120 });
    expect(codeUnit()).toBeCloseTo(1.8);
    useDeck.getState().setPrefs({ scale: 100, code: 100 });
    expect([unit(), L.MIN_W, L.MIN_H, L.GUTTER, codeUnit()]).toEqual([1, 340, 240, 8, 1]);
    expect(L.zonesFor({ x: 0, y: 0, w: 900, h: 900 }, 1)).toContain('left');
    off();
    expect(heard).toEqual([1.5, 1.5, 1]);
  });
  it('moves the Inspector and the chat column with it', () => {
    const area = { w: 1600, h: 900 };
    expect(place(area, { x: 0, w: 1150 }, false).kind).toBe('beside');
    expect(columnLeft(900)).toBe(65);
    useDeck.getState().setPrefs({ scale: 150 });
    expect(place(area, { x: 0, w: 1150 }, false).kind).toBe('cover'); // 450 is not 400 any more
    expect(columnLeft(1400)).toBe(122.5); // 770 is 1155 now
  });
  it('tells nobody when nothing changed', () => {
    const heard = vi.fn(), off = onSizes(heard);
    applyPrefs({ ...PREFS });
    useDeck.getState().setPrefs({ enter: 'newline', theme: 'x' } as never);
    off();
    expect(heard).not.toHaveBeenCalled();
  });
  it('sets what the stylesheets read', () => {
    const style = new Map<string, string>(), dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { style: { setProperty: (k: string, v: string) => style.set(k, v) }, dataset }, querySelectorAll: () => [] });
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => { f(); return 0; });
    useDeck.getState().setPrefs({ scale: 90, chat: 130, code: 80, face: 'system', spacing: 'tight', density: 'compact', motion: 'full' });
    expect(Object.fromEntries(style)).toEqual({ '--u': '0.9', '--k-type': '1', '--k-chat': '1.3', '--k-code': '0.8' });
    expect(dataset).toEqual({ face: 'system', spacing: 'tight', density: 'compact', motion: 'full' });
  });
});

describe('notifications', () => {
  const s = (sid: string, state: SessionSummary['state']): SessionSummary => ({ sid, host: 'a', state, name: sid }) as SessionSummary;
  const h = (loaded: boolean, ...sessions: SessionSummary[]): HostEntry => ({ id: 'a', loaded, sessions }) as HostEntry;
  const names = (a: HostEntry[], b: HostEntry[]): string[] => newlyWaiting(a, b).map(x => x.sid);
  it('is for sessions that did not wait before', () => {
    expect(names([h(true, s('x', 'working'), s('y', 'needs'))], [h(true, s('x', 'needs'), s('y', 'needs'))])).toEqual(['x']);
    expect(names([h(true)], [h(true, s('new', 'needs'))])).toEqual(['new']);
    expect(names([h(true, s('x', 'needs'))], [h(true, s('x', 'idle'))])).toEqual([]);
  });
  it('is not for what was there when the page opened', () => {
    expect(names([], [h(true, s('x', 'needs'))])).toEqual([]);
    expect(names([h(false)], [h(true, s('x', 'needs'))])).toEqual([]);
    const same = h(true, s('x', 'needs'));
    expect(names([same], [{ ...same, name: 'renamed' }])).toEqual([]);
  });
});

describe('a server', () => {
  const info = { settings: { name: 'desktop', autoUpdate: true, spawn: { model: 'm', worktree: true }, shell: '/bin/zsh', attachIdleSec: 90, versionsMb: 1024, uploadsDays: 30, allowedHosts: ['deck.example'] }, defaults: { name: 'x' }, about: { hostId: 'desktop', build: { sha: 'abc', builtAt: 5 }, bind: ['127.0.0.1'], port: 7433, launcher: true, pid: 4, startedAt: 9 }, storage: { versions: 5 }, restartNeeded: ['allowedHosts'], locked: ['name', 'token'] };
  it('is read carefully: it may be older or newer than this page', () => {
    const n = tidyNode(info) as NodeInfo;
    expect(n.settings).toMatchObject({ name: 'desktop', spawn: { model: 'm', effort: undefined, worktree: true } });
    expect(n.storage).toEqual({ versions: 5, thumbs: 0, uploads: 0, releases: 0, total: 0 });
    expect(n.about).toMatchObject({ hostId: 'desktop', claudeBin: '', cliVersion: undefined, launcher: true });
    for (const bad of [null, 'x', {}, { settings: {} }, { about: {} }, []]) expect(tidyNode(bad)).toBeNull();
    expect(tidyNode({ ...info, locked: 'name', restartNeeded: [1, 'a'] })).toMatchObject({ locked: [], restartNeeded: ['a'] });
  });
  it('is remembered for when it is away', () => {
    expect(parseKnown(JSON.stringify({ desktop: { at: 7, info } }), 'desktop')).toMatchObject({ at: 7, info: { settings: { name: 'desktop' } } });
    for (const raw of [null, '', '{', '[]', '{"desktop":3}', JSON.stringify({ other: { at: 7, info } }), JSON.stringify({ desktop: { at: 0, info } }), JSON.stringify({ desktop: { at: 7, info: {} } })]) expect(parseKnown(raw, 'desktop')).toBeNull();
  });
  it('says which variable holds a setting', () => {
    expect(lockedBy(['name'], 'name')).toBe('DECK_HOST_NAME');
    expect(lockedBy(['token'], 'token')).toBe('DECK_TOKEN');
    expect(lockedBy(['shell=DECK_OTHER'], 'shell')).toBe('DECK_OTHER');
    expect(lockedBy(['DECK_UPDATE'], 'autoUpdate')).toBe('DECK_UPDATE');
    expect(lockedBy(['spawn'], 'spawn.model')).toBe('an environment variable');
    expect(lockedBy(['name'], 'names')).toBeNull();
    expect(lockedBy([], 'name')).toBeNull();
    expect(lockNote(['allowedHosts'], 'allowedHosts')).toBe('Held by DECK_ALLOWED_HOSTS on that machine. Change it there');
    expect(lockNote(['allowedHosts'], 'shell')).toBeUndefined();
  });
  it('speaks plainly', () => {
    expect([15, 90, 60, 120, 135, 300, 3600, 5400].map(plainTime)).toEqual(['15 seconds', '90 seconds', '1 minute', '2 minutes', '2 minutes 15 seconds', '5 minutes', '1 hour', '1 hour 30 minutes']);
    expect(listensOn(['127.0.0.1', '::1', '[::]'], 7433)).toEqual(['127.0.0.1:7433', '[::1]:7433', '[::]:7433']);
  });
  it('stands in for choices the person has not made', () => {
    const kept = (c: object, v?: number) => parseKept(JSON.stringify({ ...(v ? { v } : {}), byHost: { a: c } })).byHost.a, settings = { model: 'opus', effort: '', mode: 'auto', worktree: false };
    expect(withPicked(undefined, settings)).toEqual(settings);
    expect(withPicked(kept({ cwd: '/x', model: 'm', effort: '', mode: '', worktree: false, own: true }, 2), settings)).toEqual({ ...settings, model: 'm' }); // saved by a version that saved every field
    const p = pickInto({ cwd: '/x', model: 'm' }, { effort: 'low' }, settings);
    expect([p, withPicked(p, settings)]).toEqual([{ cwd: '/x', model: 'm', effort: 'low' }, { model: 'm', effort: 'low', mode: 'auto', worktree: false }]);
    expect(withPicked(p, { ...settings, mode: 'plan' }).mode).toBe('plan'); // Settings changed, nobody picked a mode
    expect(pickInto(p, { model: 'opus' }, settings)).toEqual({ cwd: '/x', effort: 'low' }); // what Settings say: follows them again
    expect(withPicked(kept(pickInto(p, { mode: '' }, settings), 3), settings).mode).toBe(''); // "Default" on purpose stays
    expect(offered({ cwd: '/x', model: 'gone', effort: 'max', mode: 'auto' }, { models: [{ id: 'opus' }], efforts: ['low'], permissionModes: [{ id: 'auto' }] })).toEqual({ cwd: '/x', mode: 'auto' });
  });
});
