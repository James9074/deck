import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { about, account, chosenOf, effortOf, groupsFor, hundred, isUsed, listedText, marks, meterOf, money, per100, price, prices, room, roomTip, scaleText, spending, three, trouble, wordsOf } from '../../client/src/openrouter/router.ts';
import { offered, parseKept, withPicked } from '../../client/src/dialogs/spawn.ts';
import type { RouterModel, RouterStatus } from '../../shared/types.ts';

const LIST = JSON.parse(readFileSync(new URL('../fake/openrouter.json', import.meta.url), 'utf8')) as RouterModel[];
const ids = (q: string): string[] => groupsFor(q, LIST).flatMap(g => g.models.map(m => m.id));
const S = (o: Partial<RouterStatus> = {}): RouterStatus => ({ state: 'ready', at: 0, models: LIST, ...o });

describe('finding a model', () => {
  it('with nothing typed shows what was picked, then the rest, each once', () => {
    const g = groupsFor('  ', LIST); expect(g.map(x => x.name)).toEqual(['Best', 'Budget', 'More GLM and Qwen']); expect(g[0]!.models[0]!.id).toBe('qwen/qwen4-max'); expect(g.flatMap(x => x.models)).toHaveLength(LIST.length); expect(groupsFor('', [])).toEqual([]);
  });
  it('takes words in any order, with or without what stands between them', () => {
    expect(ids('flash glm')).toEqual(ids('glm flash')); expect(ids('glm flash')).toEqual(['z-ai/glm-5.3-flashx', 'z-ai/glm-5.3-flash', 'z-ai/glm-5.3-flashx-legal', 'z-ai/glm-4.7-flash']);
    for (const q of ['glm5.3', 'GLM 5.3', 'glm-5.3', 'z-ai/glm-5.3', ' Z.ai glm 5.3 ']) expect(ids(q)[0], q).toBe('z-ai/glm-5.3'); // the one that is called so, before those that begin so
    expect(ids('qwen4')).toEqual(['qwen/qwen4-max']); expect(ids('muse')).toEqual(['meta/muse-ember']); expect(ids('zzz')).toEqual([]); expect(ids('glm zzz')).toEqual([]);
    for (const m of LIST) { expect(ids(m.id)[0], m.id).toBe(m.id); expect(ids(m.label), m.label).toContain(m.id); }
  });
  it('knows best, budget and free', () => { expect(ids('budget glm')).toEqual(['z-ai/glm-5.3-flash']); expect(ids('cheap')).toEqual(LIST.filter(m => m.pick === 'budget').map(m => m.id)); expect(groupsFor('free', [{ ...LIST[0]!, input: 0, output: 0 }, LIST[1]!])[0]!.models).toHaveLength(1); });
  it('says how many', () => { expect(groupsFor('qwen4', LIST)[0]!.name).toBe('1 model'); expect(groupsFor('glm flash', LIST)[0]!.name).toBe('4 models'); });
  it('marks what was typed, whatever it is', () => {
    expect(marks('GLM 5.3 Flash', 'flash glm')).toEqual(['', 'GLM', ' 5.3 ', 'Flash', '']); expect(marks('abc', '')).toEqual(['abc']); expect(marks('a.c(d', '.')).toEqual(['a', '.', 'c(d']); for (const q of ['(', '[', '\\', '*', '+?', '$^']) expect(marks('a(b[c', q).join(''), q).toBe('a(b[c'); expect(wordsOf(' z-ai/GLM 5.3, ')).toEqual(['zai', 'glm', '5.3']);
  });
  it('begins with what was chosen last, as long as there is that', () => { expect(chosenOf(LIST, 'qwen/qwen4-max')!.id).toBe('qwen/qwen4-max'); expect(chosenOf(LIST, 'gone/x')!.id).toBe('meta/muse-ember'); expect(chosenOf(LIST.slice(0, 1), undefined)!.id).toBe(LIST[0]!.id); expect(chosenOf([], 'x')).toBeUndefined(); });
});

describe('what it says', () => {
  it('a price', () => { expect([0, 0.0699, 1.425, 12, 0.004, 0.01].map(price)).toEqual(['Free', '$0.07', '$1.43', '$12.00', '$0.004', '$0.01']); expect(prices({ input: 0, output: 0 })).toBe('Free'); expect(prices({ input: 0.07, output: 1.4 })).toBe('$0.07 in, $1.40 out'); });
  it('what a hundred steps cost, which is the cache more than anything', () => {
    const glm = { input: 0.0699, cache: 0.0689, output: 1.4 }, muse = { input: 0.1, cache: 0.004, output: 0.5 }; expect(hundred(glm)).toBeCloseTo(0.635, 3); expect(hundred(muse)).toBeCloseTo(0.077, 4); expect([per100(glm), per100(muse), per100({ input: 0, output: 0 }), per100({ input: 1, output: 1 }), per100({ input: 1e-6, output: 1e-6 })]).toEqual(['$0.64', '$0.08', 'Free', '$8.25', '$0.001']);
    expect([three(glm), three({ input: 0, output: 0 }), three({ input: 1, output: 2 })]).toEqual(['$0.07 / $0.07 / $1.40', 'Free / Free / Free', '$1.00 / $1.00 / $2.00']);
  });
  it('an effort the model has', () => { const m = (efforts?: string[]) => ({ ...LIST[0]!, efforts }) as RouterModel; expect([effortOf(m(['low', 'high', 'max']), 'max'), effortOf(m(['low', 'high', 'max']), 'xhigh'), effortOf(m(['low', 'medium', 'xhigh']), undefined), effortOf(m(), 'max'), effortOf(undefined, 'max')]).toEqual(['max', 'high', 'medium', '', '']); });
  it('what is worth a word', () => { const m = LIST[0]!; expect(about(m)).toBe(''); expect(about({ ...m, until: +new Date(2026, 11, 31, 10) })).toBe('until Dec 31'); expect(about({ ...m, blind: true })).toBe('text only'); expect(about({ ...m, blind: true, until: +new Date(2026, 11, 31, 10) })).toBe('text only, until Dec 31'); });
  it('how much it can read', () => { expect([1_048_576, 1_000_000, 1_024_000, 2_097_152, 262_144, 204_800, 131_072].map(room)).toEqual(['1M', '1M', '1M', '2.1M', '262k', '205k', '131k']); expect(roomTip(1_048_576)).toBe('1M tokens of context. A session uses up to 200k of it'); expect(roomTip(131_072)).toBe('131k tokens of context'); });
  it('what may be spent, and when that is over', () => {
    expect(money(S({ budget: { limit: 20, left: 17.5, per: 'month' }, credit: 25 }))).toEqual({ text: '$17.50 of $20.00 left this month' }); expect(money(S({ budget: { limit: 20, left: 17.5, per: 'day' }, credit: 3 }))).toEqual({ text: '$3.00 credit left' }); expect(money(S({ credit: 3 }))).toEqual({ text: '$3.00 credit left' }); // what runs out first
    expect(money(S({ budget: { limit: 50, left: 45.8, per: 'week' }, credit: 25.8 }))).toEqual({ text: '$25.80 credit left' }); expect(spending({ a: { at: 1, status: S({ week: 4.2, budget: { limit: 50, left: 45.8, per: 'week' }, credit: 25.8 }) } })).toMatchObject({ week: '$4.20', left: '$25.80 left' });
    expect(meterOf(S({ week: 4.2, budget: { limit: 50, left: 45.8, per: 'week' }, credit: 25.8 }))).toEqual({ pct: 14, text: '$4.20', tone: '', tip: 'OpenRouter, $4.20 spent this week, $25.80 credit left' });
    expect(money(S({ budget: { limit: 20, left: 0, per: 'month', resets: Date.parse('2026-12-01T12:00:00Z') } }))).toEqual({ text: 'The key has spent its limit this month. New on Dec 1', bad: true }); expect(money(S({ budget: { limit: 20, left: 0, per: 'total' } }))).toMatchObject({ bad: true });
    expect(money(S({ budget: { limit: 20, left: 19, per: 'month' }, credit: 0 }))).toMatchObject({ bad: true, text: expect.stringContaining('no credit') }); for (const x of [undefined, S(), S({ state: 'late', credit: 0 })]) expect(money(x)).toBeUndefined();
  });
  it('what was spent this week, by whichever server said so last', () => {
    const B = { limit: 20, left: 18.5, per: 'month' as const }; expect(spending({})).toBeUndefined(); expect(spending({ a: { at: 1, status: S() }, b: { at: 1, none: true } })).toBeUndefined();
    expect(spending({ a: { at: 1, status: S({ at: 1, week: 9 }) }, b: { at: 1, status: S({ at: 2, week: 1.5, budget: B }) } })).toEqual({ week: '$1.50', left: '$18.50 left', tip: 'What the key spent this week, by OpenRouter. $18.50 of $20.00 left this month' }); expect(spending({ a: { at: 1, status: S({ week: 0, credit: 3 }) } })).toMatchObject({ week: '$0.00', left: '$3.00 left' });
    expect(spending({ a: { at: 1, status: S({ week: 0.06, budget: B, credit: 0 }) } })).toMatchObject({ week: '$0.06', left: 'No credit', bad: true }); expect(spending({ a: { at: 1, status: S({ week: 20, budget: { ...B, left: 0 } }) } })).toMatchObject({ left: 'Limit spent', bad: true }); expect(spending({ a: { at: 1, status: S({ state: 'late', week: 1 }) } })).toBeUndefined();
  });
  it('the bar beside the week', () => {
    const B = { limit: 50, left: 31.8, per: 'month' as const };
    expect(meterOf(S({ week: 18.2, budget: B, credit: 31.8 }))).toEqual({ pct: 36, text: '$18', tone: '', tip: 'OpenRouter, $18.20 of $50.00 spent this month, $18.20 this week' });
    expect(meterOf(S({ week: 3, budget: { ...B, left: 47.5 } }))).toMatchObject({ pct: 5, text: '$2.50' }); expect(meterOf(S({ week: 3, budget: { ...B, left: 9.9 } }))).toMatchObject({ pct: 80, text: '$40', tone: 'low' });
    expect(meterOf(S({ week: 3, budget: { ...B, left: 0 } }))).toMatchObject({ pct: 100, text: 'Spent', tone: 'bad', tip: expect.stringContaining('The key has spent its limit this month') });
    expect(meterOf(S({ week: 18, budget: B, credit: 2 }))).toMatchObject({ pct: 90, text: '$18', tone: 'low' }); expect(meterOf(S({ week: 18, budget: B, credit: 0 }))).toMatchObject({ pct: 100, text: 'Spent', tone: 'bad', tip: expect.stringContaining('no credit') }); // what the account has counts too
    expect(meterOf(S({ week: 4.2, credit: 12 }))).toEqual({ text: '$4.20', tone: '', tip: 'OpenRouter, $4.20 this week, $12.00 credit left' }); expect(meterOf(S({ week: 0, budget: { ...B, left: 50 } }))).toMatchObject({ pct: 0, text: '$0.00' }); expect(meterOf(S({ week: 9.999, credit: 12 })).text).toBe('$10');
  });
  it('is there when it was used, by what OpenRouter says of its week or by a session of the last seven days', () => {
    const now = Date.parse('2026-11-30T12:00:00Z'), day = 86_400_000; expect(isUsed(S({ week: 0.01 }), [], now)).toBe(true); expect(isUsed(S({ week: 0 }), [], now)).toBe(false); expect(isUsed(S({ week: 0 }), [{ via: 'openrouter', updatedAt: now - 3 * day }], now)).toBe(true);
    expect(isUsed(S({ week: 0 }), [{ via: 'openrouter', updatedAt: now - 8 * day }, { updatedAt: now }], now)).toBe(false); expect(isUsed(S(), [], now)).toBe(false);
    const last = S({ week: 1 }); expect(account({}, last)).toBe(last); expect(account({ a: { at: 1, none: true } }, last)).toBeUndefined(); expect(account({ a: { at: 1, none: true }, b: { at: 0, asking: true } }, last)).toBe(last); expect(account({ a: { at: 1, error: 'x' } }, last)).toBe(last);
    const s = S({ at: 5, week: 2 }); expect(account({ a: { at: 1, status: S({ at: 2 }) }, b: { at: 1, status: s } }, last)).toBe(s); expect(account({ a: { at: 1, status: S({ state: 'bad-key' }) } }, undefined)).toBeUndefined();
  });
  it('what is wrong', () => { expect(trouble(undefined)).toBeUndefined(); expect(trouble({ at: 0, status: S() })).toBeUndefined(); for (const s of ['no-key', 'bad-key', 'late'] as const) expect(trouble({ at: 0, status: S({ state: s }) }), s).toMatch(/key|answer/); expect(trouble({ at: 0, none: true })).toMatch('no OpenRouter key'); expect(trouble({ at: 0, error: 'x' })).toBe('x'); });
  it('how old the list is, and what the scores are worth', () => { expect(listedText(S({ listedAt: 1000 }), 2000)).toBe('Small: new / cached / out per million tokens, OpenRouter’s list'); expect(listedText(S({ listedAt: +new Date(2026, 10, 26, 10) }), +new Date(2026, 10, 26, 10, 30))).toMatch(/of 10:00 AM$/); expect(listedText(S({ listedAt: +new Date(2026, 10, 20, 10) }), +new Date(2026, 10, 26, 10, 30))).toMatch(/of Nov 20$/); expect(scaleText(S({ scale: [{ label: 'Haiku 5.5', score: 36.5 }] }))).toBe('Score by Artificial Analysis. Claude’s: Haiku 5.5 (37)'); expect(scaleText(S())).toBe(''); });
});

describe('New session', () => {
  it('remembers it for a server, and not together with the machine’s own', () => {
    const kept = (v: object) => parseKept(JSON.stringify({ v: 3, byHost: { h: v } })).byHost.h;
    expect(kept({ router: true, routerModel: 'qwen/qwen4-max', cwd: '/x' })).toEqual({ router: true, routerModel: 'qwen/qwen4-max', cwd: '/x' }); expect(kept({ router: true, local: true })).toEqual({ local: true }); for (const routerModel of [7, '', '../x', '--x', 'A b', 'x'.repeat(200)]) expect(kept({ routerModel }), String(routerModel)).toEqual({});
    const o = { models: [], efforts: [], permissionModes: [] }; expect(offered({ router: true, routerModel: 'a/b' }, o)).toEqual({ routerModel: 'a/b' }); expect(offered({ router: true }, { ...o, openrouter: {} })).toEqual({ router: true }); expect(offered({ router: true }, undefined)).toEqual({ router: true }); expect(kept({ routerEffort: 'max' })).toEqual({ routerEffort: 'max' }); for (const routerEffort of ['--x', 'a b', 7, '']) expect(kept({ routerEffort })).toEqual({});
    expect(withPicked({ router: true, routerModel: 'a/b', routerEffort: 'max', effort: 'high' }, { model: '', effort: '', mode: '', worktree: false })).toEqual({ model: '', effort: 'high', mode: '', worktree: false });
  });
});
