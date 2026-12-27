import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dollars } from '../../client/src/lib/format.ts';
import { isOld, newest, outrun } from '../../client/src/usage/limits.ts';
import { addSum, price } from '../../client/src/usage/sums.tsx';
import { createLimits, parseUsage, resetTime } from '../../server/claude/limits.ts';
import { priceOf } from '../../server/claude/prices.ts';
import { createTokens, dayOf } from '../../server/claude/tokens.ts';

const log = { info() {}, warn() {}, error() {} };
const ZONE = 'America/Chicago', at = (s: string) => Date.parse(s);

describe('when limits reset', () => {
  const now = at('2026-11-23T06:30:00Z'); // 12:30 AM in Chicago
  it('reads a date and a time', () => {
    expect(resetTime('Nov 28 at 3am', ZONE, now)).toBe(at('2026-11-28T09:00:00Z'));
    expect(resetTime('Dec 1, 11:59pm', ZONE, now)).toBe(at('2026-12-02T05:59:00Z'));
    expect(resetTime('Jan 2 at 12pm', ZONE, at('2026-12-30T12:00:00Z'))).toBe(at('2027-01-02T18:00:00Z'));
  });
  it('takes a time alone as the next one', () => { expect(resetTime('3am', ZONE, now)).toBe(at('2026-11-23T09:00:00Z')); expect(resetTime('12am', ZONE, now)).toBe(at('2026-11-24T06:00:00Z')); });
  it('knows daylight saving time', () => { expect(resetTime('Jul 4 at 9am', ZONE, at('2026-07-01T00:00:00Z'))).toBe(at('2026-07-04T14:00:00Z')); });
  it('is nothing when it cannot be read', () => { for (const x of ['soon', 'Foo 3 at 3am', '', '25:00']) expect(resetTime(x, ZONE, now), x).toBeUndefined(); expect(resetTime('3am', 'Not/AZone', now)).toBeUndefined(); });
});

describe('the report', () => {
  const now = at('2026-11-23T06:30:00Z');
  const report = ['You are currently using your subscription to power your Claude Code usage', '', 'Current session: 12% used · resets 3am (America/Chicago)', 'Current week (all models): 64% used · resets Nov 28 at 3am (America/Chicago)', 'Current week (Fable): 0% used · resets Nov 28 at 3am (America/Chicago)', '', "What's contributing to your usage?", '  80%  Save workflows for big tasks'].join('\n');
  it('gives each limit its name, number and time', () => {
    expect(parseUsage(report, now)).toEqual([
      { id: 'session', name: '5 hours', pct: 12, resets: '3am', resetsAt: at('2026-11-23T09:00:00Z') },
      { id: 'week (all models)', name: 'Weekly, all models', pct: 64, resets: 'Nov 28 at 3am', resetsAt: at('2026-11-28T09:00:00Z') },
      { id: 'week (Fable)', name: 'Weekly, Fable', pct: 0, resets: 'Nov 28 at 3am', resetsAt: at('2026-11-28T09:00:00Z') },
    ]);
  });
  it('as 2.1.336 writes it: the day of the week between, and no line for 5 hours at 0%', () => {
    const now2 = at('2026-12-04T01:50:00Z'), r336 = ['You are currently using your subscription to power your Claude Code usage', '', 'Current week (all models): 27% used · day 6 of 7 · resets Dec 5 at 2:59am (America/Chicago)', 'Current week (Fable): 0% used · resets Dec 5 at 3am (America/Chicago)', '', "What's contributing to your usage?", 'Last 24h · 40 requests · 3 sessions', '  100%  Start fresh when you switch tasks · run /clear'].join('\n');
    expect(parseUsage(r336, now2)).toEqual([
      { id: 'week (all models)', name: 'Weekly, all models', pct: 27, resets: 'Dec 5 at 2:59am', resetsAt: at('2026-12-05T08:59:00Z') },
      { id: 'week (Fable)', name: 'Weekly, Fable', pct: 0, resets: 'Dec 5 at 3am', resetsAt: at('2026-12-05T09:00:00Z') },
    ]);
    expect(parseUsage('Current session: 4% used · resets soon · something new', now2)).toEqual([{ id: 'session', name: '5 hours', pct: 4 }]); // what cannot be read is left out, the number stays
    expect(parseUsage('Current session: 4% used · day 6 of 7 · resets 3am (America/Chicago) · more', now2)).toMatchObject([{ pct: 4, resets: '3am' }]);
  });
  it('asks once for everyone, and not again for a while', async () => {
    let n = 0, t = now; const l = createLimits({} as any, log, { run: async () => { n++; return report; }, now: () => t });
    const [a, b] = await Promise.all([l.get(), l.get()]); expect(a).toBe(b); expect(n).toBe(1);
    t += 100_000; await l.get(); expect(n).toBe(1); await l.get(true); expect(n).toBe(2); t += 200_000; await l.get(); expect(n).toBe(3);
  });
  it('keeps the last numbers when it fails, and says so', async () => {
    let t = now, ok = true; const l = createLimits({} as any, log, { run: async () => { if (!ok) throw new Error('no'); return report; }, now: () => t });
    await l.get(); ok = false; t += 200_000;
    expect(await l.get()).toMatchObject({ stale: true, error: expect.any(String), limits: [{ pct: 12 }, { pct: 64 }, { pct: 0 }] });
  });
  it('says when there are none, never 0%', async () => { const l = createLimits({} as any, log, { run: async () => 'Estimated cost: $0.0000' }); expect(await l.get()).toMatchObject({ limits: [], error: expect.any(String) }); });
});

describe('tokens', () => {
  const S = '7c1e40b2-1111-4222-8333-444455556666', S2 = '9a0b1c2d-1111-4222-8333-444455556666';
  let dir = ''; const config = () => ({ claudeDir: join(dir, 'claude'), dataDir: dir });
  const main = (s = S) => join(dir, 'claude/projects/-work', `${s}.jsonl`), agent = (n: string) => join(dir, 'claude/projects/-work', S, 'subagents', n);
  const rec = (id: string, u: [number, number, number, number], o: object = {}) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-22T20:00:00Z', message: { id, model: 'claude-opus-5-5', usage: { input_tokens: u[0], output_tokens: u[1], cache_read_input_tokens: u[2], cache_creation_input_tokens: u[3] }, content: [] }, ...o }) + '\n';
  const put = (p: string, s: string) => { mkdirSync(dirname(p), { recursive: true }); appendFileSync(p, s); };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-tok-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('counts a message once, however many records it takes', async () => {
    put(main(), rec('m1', [10, 5, 100, 7]) + '{"type":"user","message":{"content":"\\"usage\\":{ not really"}}\n' + rec('m1', [10, 9, 100, 7]) + rec('m2', [1, 1, 1, 1]) + 'broken "usage":{\n' + rec('m3', [5, 5, 5, 5], { message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 9 } } }));
    expect((await createTokens(config(), log).session(S)).total).toEqual({ input: 11, output: 10, cacheRead: 101, cacheWrite: 8, messages: 2, usd: 0.0003 });
  });
  it('tells the main thread from its agents and workflows, and the models apart', async () => {
    put(main(), rec('m1', [10, 10, 0, 0])); put(agent('agent-a.jsonl'), rec('a1', [1, 2, 3, 4]).replace('opus-5-5', 'haiku-5-5')); put(agent('workflows/wf_1/agent-b.jsonl'), rec('b1', [100, 0, 0, 0])); put(agent('notes.jsonl'), rec('z', [999, 0, 0, 0]));
    const t = await createTokens(config(), log, { model: id => ({ id, label: id.includes('opus') ? 'Opus 5.5' : 'Haiku 5.5' }) }).session(S);
    expect(t).toMatchObject({ agentCount: 2, main: { input: 10 }, agents: { input: 101, output: 2, cacheRead: 3, cacheWrite: 4 }, total: { input: 111, messages: 3 } });
    expect(t.models.map(m => [m.model.label, m.sum.input])).toEqual([['Opus 5.5', 110], ['Haiku 5.5', 1]]);
  });
  it('finds what a session left in the folder it was in before', async () => {
    put(main(), rec('m1', [10, 0, 0, 0])); put(join(dir, 'claude/projects/-older', S, 'subagents/workflows/wf_2/agent-c.jsonl'), rec('c1', [7, 0, 0, 0]));
    expect(await createTokens(config(), log).session(S)).toMatchObject({ agentCount: 1, total: { input: 17 } });
  });
  it('reads only what is new, also after a restart, and a line that was not finished', async () => {
    const one = rec('m1', [10, 0, 0, 0]), two = rec('m2', [5, 0, 0, 0]); put(main(), one + two.slice(0, 40));
    const t = createTokens(config(), log); expect((await t.session(S)).total.input).toBe(10); t.stop();
    put(main(), two.slice(40) + rec('m2', [6, 0, 0, 0])); // the same message goes on
    const again = createTokens(config(), log); expect((await again.session(S)).total).toMatchObject({ input: 16, messages: 2 });
    again.stop(); expect(JSON.parse(readFileSync(join(dir, 'tokens.json'), 'utf8')).v).toBe(2);
  });
  it('starts over with a file that was rewritten', async () => { put(main(), rec('m1', [10, 0, 0, 0]) + rec('m2', [10, 0, 0, 0])); const t = createTokens(config(), log); await t.session(S); writeFileSync(main(), rec('m9', [3, 0, 0, 0])); expect((await t.session(S)).total.input).toBe(3); });
  it('ranks sessions by what they used lately', async () => {
    const now = at('2026-11-23T12:00:00Z'); put(main(), rec('m1', [10, 0, 0, 0])); put(main(S2), rec('x', [500, 0, 0, 0], { timestamp: '2026-11-10T00:00:00Z' }) + rec('y', [20, 0, 999, 0]));
    const l = await createTokens(config(), log, { now: () => now }).list(7, [{ sid: S, name: 'one' } as any]);
    expect(l.sessions.map(s => [s.sid, s.name, s.listed, s.sum.input])).toEqual([[S2, '', false, 20], [S, 'one', true, 10]]); expect(l.total).toMatchObject({ input: 30, cacheRead: 999 });
  });
  it('counts what was kept before again: the price needs more than was counted then', async () => {
    put(main(), rec('m1', [10, 0, 0, 0])); writeFileSync(join(dir, 'tokens.json'), JSON.stringify({ v: 1, files: { [main()]: { size: 0, mtimeMs: 0, end: 9999, days: { '2026-11-22': { 'claude-opus-5-5': [7, 0, 0, 0, 1] } }, tail: [] } } }));
    expect((await createTokens(config(), log).session(S)).total).toMatchObject({ input: 10, usd: expect.any(Number) });
  });

  describe('at API prices', () => {
    const msg = (id: string, model: string, u: object): string => JSON.stringify({ type: 'assistant', timestamp: '2026-11-22T20:00:00Z', message: { id, model, usage: u, content: [] } }) + '\n';
    const M = 1_000_000, usd = async (s: string): Promise<number | undefined> => { put(main(), s); return (await createTokens(config(), log).session(S)).total.usd; };
    it('are those of each part, of each model', async () => {
      put(main(), msg('m1', 'claude-opus-5-5', { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: 2 * M, cache_creation: { ephemeral_5m_input_tokens: M, ephemeral_1h_input_tokens: M } }));
      put(agent('agent-a.jsonl'), msg('a1', 'claude-sonnet-5-5', { input_tokens: M, output_tokens: M }));
      const t = await createTokens(config(), log, { now: () => at('2026-11-23T12:00:00Z') }).session(S);
      expect([t.main.usd, t.agents.usd, t.total.usd]).toEqual([4 + 20 + 0.2 + 5 + 8, 2 + 10, 49.2]);
      expect(t.models.map(m => [m.model.id, m.sum.usd])).toEqual([['claude-opus-5-5', 37.2], ['claude-sonnet-5-5', 12]]); expect(t.days.map(d => d.sum.usd)).toEqual([49.2]); expect(t.total).not.toHaveProperty('unpriced');
      expect((await createTokens(config(), log, { now: () => at('2026-11-23T12:00:00Z') }).list(7, [])).sessions[0]!.sum.usd).toBe(49.2);
    });
    it('what was written to the cache is for five minutes unless it says otherwise', async () => { expect(await usd(msg('m1', 'claude-opus-5-5', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: M }))).toBe(5); });
    it('know a long prompt, with what came from the cache, also one that becomes long', async () => {
      const u = (read: number) => msg('m1', 'claude-haiku-5-5', { input_tokens: 0, output_tokens: 100_000, cache_read_input_tokens: read });
      expect(await usd(u(100_000))).toBe(0.051);
      put(main(), u(100_001) + msg('m2', 'claude-opus-5-5', { input_tokens: 0, output_tokens: M, cache_read_input_tokens: 500_000 }));
      const t = await createTokens(config(), log).session(S);
      expect(t.total).toMatchObject({ messages: 2, usd: 0.255 + 20.1 }); expect(t.models.map(m => [m.model.id, m.sum.usd, m.sum.messages])).toEqual([['claude-opus-5-5', 20.1, 1], ['claude-haiku-5-5', 0.255, 1]]);
    });
    it('know the fast mode', async () => { expect(await usd(msg('m1', 'claude-opus-5-5', { input_tokens: M, output_tokens: 0, speed: 'standard' }) + msg('m2', 'claude-opus-5-5', { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, speed: 'fast' }))).toBe(4 + 8 + 40 + 0.4); });
    it('say what they leave out', async () => {
      put(main(), msg('m1', 'claude-opus-5-5', { input_tokens: M, output_tokens: 0 }) + msg('m2', 'claude-something-9', { input_tokens: M, output_tokens: 0 }));
      const t = await createTokens(config(), log).session(S);
      expect(t.total).toMatchObject({ input: 2 * M, usd: 4, unpriced: 1 }); expect(t.models[1]!.sum).toEqual({ input: M, output: 0, cacheRead: 0, cacheWrite: 0, messages: 1, unpriced: 1 });
    });
  });

  it('of a model of this machine have no price, and none is missing', async () => {
    const msg = (id: string, model: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-22T20:00:00Z', message: { id, model, usage: { input_tokens: 1_000_000, output_tokens: 0 }, content: [] } }) + '\n';
    put(main(), msg('m1', 'local') + msg('m2', 'claude-opus-5-5')); put(main(S2), msg('x1', 'local'));
    const t = createTokens(config(), log, { own: id => id === 'local', now: () => at('2026-11-23T12:00:00Z') }), s = await t.session(S);
    expect(s.total).toEqual({ input: 2_000_000, output: 0, cacheRead: 0, cacheWrite: 0, messages: 2, usd: 4 }); expect(price(s.models.find(m => m.model.id === 'local')!.sum)).toBe('–');
    expect((await t.session(S2)).total).toEqual({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, messages: 1 }); expect((await t.list(7, [])).total).toMatchObject({ usd: 4, messages: 3 }); expect((await t.list(7, [])).total).not.toHaveProperty('unpriced');
  });

  it('at OpenRouter cost what it lists', async () => {
    const msg = (id: string, model: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-22T20:00:00Z', message: { id, model, usage: { input_tokens: 1_000_000, output_tokens: 2_000_000, cache_read_input_tokens: 10 }, content: [] } }) + '\n';
    put(main(), msg('m1', 'z-ai/glm-5.3') + msg('m2', 'claude-opus-5-5') + msg('m3', 'z-ai/gone'));
    const asked: unknown[] = [], t = createTokens(config(), log, { price: (id, s) => { asked.push([id, s]); return id === 'z-ai/glm-5.3' ? (s.input + s.output) / 1e6 : undefined; }, now: () => at('2026-11-23T12:00:00Z') }), s = await t.session(S);
    expect(s.total).toMatchObject({ messages: 3, usd: 3 + 44, unpriced: 1 }); expect(s.models.find(m => m.model.id === 'z-ai/glm-5.3')!.sum.usd).toBe(3); expect(asked).toContainEqual(['z-ai/glm-5.3', { input: 1_000_000, output: 2_000_000, cacheRead: 10, cacheWrite: 0, hour: 0 }]); expect((await t.list(7, [])).total).toMatchObject({ usd: 47, unpriced: 1 });
  });

  it('knows no session it was not asked for properly', async () => { const t = createTokens(config(), log); await expect(t.session('../../etc')).rejects.toMatchObject({ status: 404 }); await expect(t.session(S)).rejects.toMatchObject({ status: 404 }); });
  it('days are the machine’s own', () => { expect(dayOf(new Date(2026, 0, 5, 23, 59).getTime())).toBe('2026-01-05'); });
});

describe('prices', () => {
  const one = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, hour: 0 }, all = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 2_000_000, hour: 1_000_000 };
  it('are those of the page of 2026-11-24', () => {
    for (const [id, i, o, read, five, hour] of [
      ['claude-fable-5-2', 8, 40, 0.2, 10, 16], ['claude-fable-5-1', 10, 50, 0.25, 12.5, 20], ['claude-fable-5', 10, 50, 1, 12.5, 20], ['claude-opus-5-5', 4, 20, 0.2, 5, 8], ['claude-opus-5', 5, 25, 0.5, 6.25, 10], ['claude-opus-4-5', 5, 25, 0.5, 6.25, 10], ['claude-opus-4-1', 15, 75, 1.5, 18.75, 30],
      ['claude-sonnet-5-5', 2, 10, 0.1, 2.5, 4], ['claude-sonnet-5', 2, 10, 0.2, 2.5, 4], ['claude-sonnet-4-6', 3, 15, 0.3, 3.75, 6], ['claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125, 0.2], ['claude-haiku-4-5', 1, 5, 0.1, 1.25, 2],
    ] as [string, number, number, number, number, number][]) expect(priceOf(id, all), id).toBeCloseTo(i + o + read + five + hour, 9);
    expect(priceOf('claude-haiku-5-5', all, { long: true })).toBeCloseTo(0.5 + 2.5 + 0.05 + 0.625 + 1, 9);
  });
  it('are found for a model with a date, an option or a provider', () => { for (const id of ['claude-opus-4-5-20251101', 'claude-opus-4-5[1m]', 'us.anthropic.claude-opus-4-5-20251101-v1:0', 'claude-opus-4-5@20251101']) expect(priceOf(id, one), id).toBe(5); });
  it('are not made up', () => { expect([priceOf('claude-opus-9', one), priceOf('', one), priceOf('constructor', one), priceOf('claude-opus-4-7', one, { fast: true })]).toEqual([undefined, undefined, undefined, undefined]); });

  const s = (o: object = {}) => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, messages: 2, ...o });
  it('read as dollars', () => { expect([0, 0.001, 0.005, 12.3, 99.99, 99.996, 100.4, 1204.4, 12345.6].map(dollars)).toEqual(['$0.00', '<$0.01', '$0.01', '$12.30', '$99.99', '$100', '$100', '$1,204', '$12,346']); });
  it('are a dash where nothing has one, and a plus where some has none', () => { expect([price(s()), price(s({ unpriced: 2 })), price(s({ usd: 3 })), price(s({ usd: 3, unpriced: 1 }))]).toEqual(['–', '–', '$3.00', '$3.00+']); });
  it('add up, and say so when a server gave none', () => {
    const t = s({ usd: 1 }); addSum(t, s({ usd: 2 })); expect(t).toEqual({ input: 2, output: 2, cacheRead: 2, cacheWrite: 2, messages: 4, usd: 3 });
    addSum(t, s()); addSum(t, s({ usd: 1, unpriced: 1 })); expect(t).toMatchObject({ messages: 8, usd: 4, unpriced: 3 });
  });
});

describe('the numbers of the account', () => {
  const read = (at: number, pct: number, o: object = {}) => ({ at, report: '', limits: [{ id: 'week (all models)', name: 'Weekly, all models', pct, resetsAt: 900_000 }], ...o });
  it('are the newest, wherever they were read and however far apart they are', () => {
    expect(newest({ mac: read(2000, 1), desktop: read(1000, 99) }, ['mac', 'desktop'])!.limits[0]!.pct).toBe(1); // right after a reset
    expect(newest({ mac: read(1000, 99), desktop: read(2000, 1) }, ['mac', 'desktop'])!.limits[0]!.pct).toBe(1);
    expect(newest({ gone: read(9000, 50), mac: read(1000, 3) }, ['mac'])!.limits[0]!.pct).toBe(3); // only of servers that are here
  });
  it('that were really read: not those a server could not read again, nor of one without any', () => {
    expect(newest({ mac: read(5000, 99, { stale: true }), desktop: read(1000, 1) }, ['mac', 'desktop'])!.limits[0]!.pct).toBe(1);
    expect(newest({ mac: read(5000, 99, { stale: true }) }, ['mac'])!.limits[0]!.pct).toBe(99);
    expect(newest({ mac: { at: 9, limits: [], report: '' } }, ['mac'])).toBeUndefined();
  });
  it('are old as soon as a limit was reset', () => {
    const l = read(800_000, 99);
    expect([outrun(l, 899_999), outrun(l, 900_000), isOld(l, 899_999), isOld(l, 900_001), outrun(read(950_000, 1), 960_000)]).toEqual([false, true, false, true, false]);
  });
  it('a server that could not read them again says how old they are, and does not try at every look', async () => {
    let t = 1_000_000, fail = false, runs = 0;
    const l = createLimits({} as any, log, { now: () => t, run: async () => { runs++; if (fail) throw new Error('x'); return 'Current week (all models): 12% used · resets Nov 28 at 3am (America/Chicago)'; } });
    expect(await l.get()).toMatchObject({ at: 1_000_000 });
    fail = true; t += 200_000; expect(await l.get()).toMatchObject({ at: 1_000_000, stale: true, limits: [{ pct: 12 }] });
    t += 60_000; await l.get(); expect(runs).toBe(2);
    fail = false; t += 200_000; const again = await l.get(); expect(again).toMatchObject({ at: t }); expect(again).not.toHaveProperty('stale');
  });
});
