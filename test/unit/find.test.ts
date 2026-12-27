import { describe, expect, it } from 'vitest';
import type { HostSample } from '@shared/types.ts';
import { fuzzy, group, match, runs, search, strong, type FindItem } from '../../client/src/dialogs/find.ts';
import { merge } from '../../client/src/dialogs/talk.ts';
import { claudeCommand, folderFor, parseKept, recentFor, splitTyped, startedIn, toDisplay, toPath } from '../../client/src/dialogs/spawn.ts';
import { MIN, clip, nearest, segments, stateAt, stats, ticks, upFor, withLive } from '../../client/src/dialogs/hostData.ts';

const item = (name: string, o: Partial<FindItem> = {}): FindItem => ({ id: name, kind: 'session', name, ...o });
const names = (q: string, list: FindItem[]) => search(q, list).map(h => h.item.name);

describe('fuzzy', () => {
  it('wants every letter in order', () => {
    expect(fuzzy('xyz', 'synth-4')).toBeNull();
    expect(fuzzy('htnys', 'synth-4')).toBeNull();
    expect(fuzzy('', 'synth')).toEqual({ score: 0, at: [] });
    expect(fuzzy('longer than it', 'short')).toBeNull();
  });
  it('marks what matched', () => {
    expect(fuzzy('mix', 'synth-4-audio-mixer')!.at).toEqual([14, 15, 16]);
    expect(fuzzy('sam', 'synth-4-audio-mixer')!.at).toEqual([0, 8, 14]);
  });
  it('takes the best placement, not the first', () => expect(fuzzy('am', 'a_x_audio_mixer')!.at).toEqual([4, 10]));
  it('sees capitals as word starts', () => { expect(fuzzy('cv', 'CodeView.tsx')!.at).toEqual([0, 4]); expect(fuzzy('view', 'CodeView.tsx')!.score).toBeGreaterThan(fuzzy('view', 'Overviewed.ts')!.score); });
  it('ranks runs over scattered letters', () => {
    expect(fuzzy('mix', 'mixer')!.score).toBeGreaterThan(fuzzy('mix', 'audio-mixer')!.score);
    expect(fuzzy('mix', 'audio-mixer')!.score).toBeGreaterThan(fuzzy('mix', 'remixer')!.score);
    expect(fuzzy('mix', 'remixer')!.score).toBeGreaterThan(fuzzy('mix', 'm-i-x')!.score);
    expect(fuzzy('main.c', 'main.c')!.score).toBeGreaterThan(fuzzy('main.c', 'main.cpp')!.score);
  });
  it('drops letters strewn about', () => expect(fuzzy('hukr', 'the quick brown dog')).toBeNull());
  it('handles long text and special characters', () => {
    expect(fuzzy('(', 'a (b)')!.at).toEqual([2]);
    expect(fuzzy('end', `${'x'.repeat(5000)}end`)!.at[0]).toBe(5000);
    expect(fuzzy('zq', 'z'.repeat(3000))).toBeNull();
  });
});

describe('match', () => {
  it('needs every word, anywhere', () => {
    const x = item('synth-4-audio-mixer', { note: 'desktop', also: '~/dev/synth synth-4 Building presets' });
    expect(match('mixer desktop', x)).not.toBeNull();
    expect(match('presets', x)).not.toBeNull();
    expect(match('mixer macbook', x)).toBeNull();
    expect(match('  ', x)).toEqual({ score: 0, at: [] });
  });
  it('prefers the name over what is searched with it', () => expect(names('harbor', [item('one', { also: 'harbor' }), item('harbor-api')])).toEqual(['harbor-api', 'one']));
  it('only takes whole runs outside the name', () => expect(match('hrb', item('one', { also: 'harbor' }))).toBeNull());
});

describe('search', () => {
  it('keeps the order of equals', () => expect(names('', [item('b'), item('a'), item('c')])).toEqual(['b', 'a', 'c']));
  it('lifts what is likely', () => expect(names('synth', [item('synth-3'), item('synth-4', { boost: 9 })])).toEqual(['synth-4', 'synth-3']));
  it('is quick over thousands', () => {
    const many = Array.from({ length: 4000 }, (_, i) => item(`renders/level-${i}/overview-tile-${i * 7}.png`, { also: `/home/me/dev/atlas-map/renders/level-${i}` }));
    const t = performance.now();
    for (const q of ['o', 'ov', 'over', 'overt', 'ovtile 77', 'rlvl']) search(q, many);
    expect(performance.now() - t).toBeLessThan(3000); // six keystrokes, about 60 ms on an idle machine
  });
});

describe('what was said', () => {
  const hit = (sid: string, score: number) => ({ sid, name: sid, listed: true, updatedAt: 1, cwdDisplay: '~', count: 1, score, parts: [] });
  it('joins from every server, the best first', () => {
    const a = new Map([['mac', { key: 'x', r: { hits: [hit('a', 1), hit('b', 3)], total: 9, left: 5 } }], ['desktop', { key: 'x', r: { hits: [hit('c', 2)], total: 1, reading: { done: 3, total: 10 } } }], ['gone', { key: 'x', r: { hits: [hit('d', 9)], total: 1 } }], ['old', { key: 'x', old: true as const }]]);
    expect(merge(a, ['mac', 'desktop', 'old'])).toMatchObject({ hits: [{ sid: 'b', host: 'mac' }, { sid: 'c', host: 'desktop' }, { sid: 'a', host: 'mac' }], total: 10, reading: 7, left: 5 }); expect(merge(new Map(), ['mac'])).toEqual({ hits: [], total: 0, reading: 0 }); expect(merge(a, ['mac'], 'x').hits.map(h => h.fresh)).toEqual([true, true]); expect(merge(a, ['mac'], 'y').hits.map(h => h.fresh)).toEqual([false, false]);
  });
  it('goes after sessions and actions that are called that, before everything else', () => {
    const g = (q: string, ...l: FindItem[]) => group(q, l).map(x => [x.kind, strong(x, q)]);
    expect(g('mixer', item('synth-4-audio-mixer'), item('mixer.c', { kind: 'file' }))).toEqual([['file', false], ['session', true]]); expect(g('hdr', item('header'), item('Use dark theme', { kind: 'action' }))).toEqual([['session', false]]); expect(g('', item('a'))).toEqual([['session', true]]);
  });
});

describe('group', () => {
  const list: FindItem[] = [item('mixer-session'), item('Mixer', { id: 'a', kind: 'agent' }), item('mixer.c', { id: 'f', kind: 'file' }), ...Array.from({ length: 30 }, (_, i) => item(`mix-${i}.png`, { id: `i${i}`, kind: 'image' })), item('New session', { id: 'x', kind: 'action' })];
  it('orders groups by their best hit', () => { const g = group('mixer', list); expect(g[0]!.kind).toBe('agent'); expect(g.map(x => x.kind)).not.toContain('action'); });
  it('keeps its order with nothing typed', () => expect(group('', list).map(g => g.kind)).toEqual(['session', 'agent', 'file', 'image', 'action']));
  it('limits each group, unless it is alone', () => {
    expect(group('mix', list).find(g => g.kind === 'image')!.hits).toHaveLength(6);
    expect(group('mix-', list.filter(x => x.kind === 'image'))[0]!.hits).toHaveLength(30);
  });
  it('can come up empty', () => expect(group('qqqq', list)).toEqual([]));
});

describe('runs', () => {
  it('cuts a name into matched and plain', () => {
    expect(runs('abcde', [1, 2, 4])).toEqual([{ t: 'a', on: false }, { t: 'bc', on: true }, { t: 'd', on: false }, { t: 'e', on: true }]);
    expect(runs('abc', [])).toEqual([{ t: 'abc', on: false }]);
    expect(runs('', [])).toEqual([]);
  });
});

/* --------------------------------------------------------- new session */

describe('the command', () => {
  it('is what will run', () => {
    expect(claudeCommand({ cwd: '/x', prompt: 'fix it', model: 'fakemodel', effort: 'xhigh', permissionMode: 'auto', name: 'synth 4', worktree: true })).toBe("claude --bg --worktree --model fakemodel --effort xhigh --permission-mode auto --name 'synth 4' -- 'fix it'");
    expect(claudeCommand({ cwd: '/x', prompt: 'go' })).toBe('claude --bg -- go');
  });
  it('has the arguments the server builds', async () => {
    const { spawnArgs } = await import('../../server/claude/spawn.ts');
    /** The words a shell would see, for the quoting used here. */
    const words = (s: string): string[] => {
      const out: string[] = [];
      let cur = '', on = false, any = false;
      for (let i = 0; i < s.length; i++) {
        const c = s[i]!;
        if (on) { if (c === "'") on = false; else cur += c; }
        else if (c === "'") { on = true; any = true; }
        else if (c === '\\') { cur += s[++i]; any = true; }
        else if (c === ' ') { if (cur || any) out.push(cur); cur = ''; any = false; }
        else cur += c;
      }
      return cur || any ? [...out, cur] : out;
    };
    for (const r of [{ cwd: '/x', prompt: 'fix it' }, { cwd: '/x', prompt: '--help', name: '--odd name', worktree: true }, { cwd: '/x', prompt: "it's\nhere", model: 'a', effort: 'high', permissionMode: 'plan', worktree: true }, { cwd: '/x', prompt: '' }]) {
      const args = spawnArgs(r);
      expect(Array.isArray(args)).toBe(true);
      expect(words(claudeCommand(r)).slice(1)).toEqual(args);
    }
  });
  it('cannot be broken out of', () => {
    expect(claudeCommand({ cwd: '/x', prompt: "it's $(rm -rf ~); `x`" })).toBe("claude --bg -- 'it'\\''s $(rm -rf ~); `x`'");
    expect(claudeCommand({ cwd: '/x', prompt: '' })).toBe('claude --bg');
  });
  it('never gives the prompt to --worktree as a name', () => expect(claudeCommand({ cwd: '/x', prompt: 'go on', worktree: true })).toBe("claude --bg --worktree -- 'go on'"));
});

describe('what is kept', () => {
  it('survives anything in storage', () => {
    expect(parseKept(null)).toEqual({ byHost: {}, draft: '', name: '' });
    expect(parseKept('{')).toEqual({ byHost: {}, draft: '', name: '' });
    expect(parseKept('{"byHost":{"a":null,"b":{"model":4,"worktree":"yes","cwd":"/x"}},"draft":7}')).toEqual({ byHost: { b: { cwd: '/x' } }, draft: '', name: '' });
  });
  it('lets go of manual permissions that were saved without being picked, once', () => {
    const k = (v?: number) => parseKept(JSON.stringify({ ...(v ? { v } : {}), byHost: { mac: { mode: 'manual' }, two: { mode: 'plan' } } })).byHost;
    expect([k().mac!.mode, k().two!.mode, k(2).mac!.mode]).toEqual([undefined, 'plan', 'manual']);
  });
  it('is not the folder: a session starts in the one of its server, until another is picked', () => {
    const dirs = [{ path: '/h/old', display: '~/old', lastUsed: 1 }, { path: '/h/last', display: '~/last', lastUsed: 2 }], o = { start: '/h/dev', dirs };
    expect([folderFor(undefined, o, '/h'), folderFor({ cwd: '/h/x' }, o, '/h'), folderFor({ cwd: '/h' }, o, '/h'), folderFor(undefined, o, undefined)]).toEqual(['~/dev', '~/x', '~/dev', '/h/dev']);
    expect([startedIn({ model: 'm', cwd: '/h/x' }, o, '/h/x'), startedIn({ model: 'm' }, o, undefined)]).toEqual([{ model: 'm' }, { model: 'm' }]);
    // a server that has none, or is older
    expect([folderFor(undefined, { dirs }, '/h'), folderFor({ cwd: '/h' }, { dirs }, '/h'), folderFor(undefined, { dirs: [] }, '/h'), folderFor(undefined, undefined, '/h'), folderFor({ cwd: '/h/x' }, undefined, '/h')]).toEqual(['~/last', '~', '', '', '~/x']);
    expect([startedIn({ model: 'm' }, { }, '/h/x'), startedIn({ cwd: '/h/x' }, undefined, undefined)]).toEqual([{ model: 'm', cwd: '/h/x' }, { cwd: '/h/x' }]);
  });
  it('comes back as it was', () => { const k = { host: 'mac', byHost: { mac: { cwd: '/x', model: 'm', effort: 'high', mode: 'auto', worktree: true } }, draft: 'do it', name: 'n' }; expect(parseKept(JSON.stringify(k))).toEqual(k); });
});

describe('folders', () => {
  it('become absolute', () => {
    expect(toPath('~/dev/x/', '/home/me')).toBe('/home/me/dev/x');
    expect(toPath('~', '/home/me')).toBe('/home/me');
    expect(toPath('/a//b', undefined)).toBe('/a/b');
    expect(toPath('/', undefined)).toBe('/');
    expect(toPath('~/x', undefined)).toBeNull();
    expect(toPath('dev', '/home/me')).toBeNull();
  });
  it('are shown from home', () => { expect(toDisplay('/home/me/x', '/home/me')).toBe('~/x'); expect(toDisplay('/home/me', '/home/me')).toBe('~'); expect(toDisplay('/home/me2', '/home/me')).toBe('/home/me2'); });
  it('complete from what is typed', () => {
    expect(splitTyped('~/dev/ha', '/home/me')).toEqual({ dir: '/home/me/dev', start: 'ha' });
    expect(splitTyped('/e', undefined)).toEqual({ dir: '/', start: 'e' });
    expect(splitTyped('~/', '/home/me')).toEqual({ dir: '/home/me', start: '' });
    expect(splitTyped('harbor', '/home/me')).toBeNull();
  });
  it('offer recent ones, best first', () => {
    const d = [{ path: '/h/dev/harbor', display: '~/dev/harbor', lastUsed: 1 }, { path: '/h/dev/atlas-map', display: '~/dev/atlas-map', lastUsed: 9 }, { path: '/h/harbor-old', display: '~/harbor-old', lastUsed: 5 }];
    expect(recentFor('', d).map(x => x.display)).toEqual(['~/dev/atlas-map', '~/harbor-old', '~/dev/harbor']);
    expect(recentFor('harbor', d).map(x => x.display)).toEqual(['~/harbor-old', '~/dev/harbor']);
    expect(recentFor('~/dev/harbor/', d)[0]!.display).toBe('~/dev/harbor');
    expect(recentFor('zzz', d)).toEqual([]);
  });
});

/* ----------------------------------------------------------------- host */

const T = 1_700_000_000_000 - (1_700_000_000_000 % (30 * MIN));
const s = (min: number, cpu: number): HostSample => ({ t: T + min * MIN, cpu, mem: 50 });

describe('host history', () => {
  it('leaves holes open', () => expect(segments([s(0, 1), s(1, 2), s(2, 3), s(40, 4), s(41, 5)]).map(r => r.length)).toEqual([3, 2]));
  it('adds the live minutes after the kept ones', () => {
    const out = withLive([s(0, 10), s(1, 20)], [s(1, 99), { t: T + 2 * MIN + 1000, cpu: 30, mem: 1 }, { t: T + 2 * MIN + 3000, cpu: 50, mem: 1 }], T + 3 * MIN);
    expect(out.map(x => x.cpu)).toEqual([10, 20, 40]);
  });
  it('keeps the GPU in it, where there is one', () => { const g = (m: number, gpu?: number) => ({ t: T + m * MIN, cpu: 1, mem: 1, ...(gpu === undefined ? {} : { gpu, vram: gpu / 2 }) }); expect(withLive([g(0, 10)], [g(2, 40), { ...g(2, 60), t: T + 2 * MIN + 1000 }, g(3)], T + 3 * MIN).map(x => [x.gpu, x.vram])).toEqual([[10, 5], [50, 25], [undefined, undefined]]); });
  it('drops what is older than the window', () => expect(withLive([s(-400, 1), s(-10, 2)], [], T).map(x => x.cpu)).toEqual([2]));
  it('finds the sample at a moment, or none', () => { const l = [s(0, 1), s(1, 2), s(60, 3)]; expect(nearest(l, T + 0.6 * MIN)!.cpu).toBe(2); expect(nearest(l, T + 30 * MIN)).toBeUndefined(); expect(nearest([], T)).toBeUndefined(); });
  it('has ticks on the clock', () => { const t = ticks(T + 5 * MIN, T + 125 * MIN, 30); expect(t).toEqual([30, 60, 90, 120].map(m => T + m * MIN)); });
  it('knows now, the peak and the middle', () => { const x = stats([s(0, 10), s(1, 90), s(2, 20)]); expect([x.now!.cpu, x.peak!.cpu, x.avg]).toEqual([20, 90, 40]); expect(stats([]).peak).toBeUndefined(); });
  it('cuts spans to the window and joins what touches', () => {
    const l = clip([{ start: T - 5 * MIN, end: T + 1 * MIN, state: 'working' }, { start: T + 1.2 * MIN, end: T + 4 * MIN, state: 'working' }, { start: T + 4 * MIN, end: T + 5 * MIN, state: 'waiting' }, { start: T + 50 * MIN, end: T + 60 * MIN, state: 'working' }], T, T + 10 * MIN, MIN);
    expect(l).toEqual([{ start: T, end: T + 4 * MIN, state: 'working' }, { start: T + 4 * MIN, end: T + 5 * MIN, state: 'waiting' }]);
    expect(stateAt(l, T + 4.5 * MIN)).toBe('waiting');
    expect(stateAt(l, T + 9 * MIN)).toBeUndefined();
  });
  it('says how long it has been up', () => { expect(upFor(59)).toBe('0 m'); expect(upFor(3700)).toBe('1 h 1 m'); expect(upFor(86400 * 3 + 7200)).toBe('3 d 2 h'); });
});
