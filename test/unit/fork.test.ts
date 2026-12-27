import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerAt, forkName, registerFork } from '../../server/claude/fork.ts';
import { placeIn, turnEnds } from '../../client/src/lib/transcript.ts';
import type { Ctx, Handler, Router } from '../../server/services.ts';
import type { Item } from '../../shared/types.ts';

const U = (n: number): string => `0000000${n}-1111-4222-8333-444455556666`;
let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-fork-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (name: string, ...l: unknown[]): string => { const f = join(dir, name); writeFileSync(f, l.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n') + '\n'); return f; };
const user = (n: number, o: object = {}) => ({ parentUuid: null, type: 'user', uuid: U(n), message: { content: 'x' }, ...o }), says = (n: number, o: object = {}) => ({ parentUuid: U(n - 1), type: 'assistant', uuid: U(n), message: { model: 'm', content: [{ type: 'text', text: 'y' }] }, ...o });

describe('the place to fork at', () => {
  it('is the last answer up to a record', async () => {
    const f = put('a', user(1), says(2), { type: 'system', subtype: 'turn_duration', uuid: U(3), parentUuid: U(2) }, user(4), says(5), says(6), { type: 'system', uuid: U(7) }, user(8));
    expect(await Promise.all([U(3), U(2), U(4), U(5), `${U(6)}.2`, U(7), U(8), undefined].map(at => answerAt([f], at)))).toEqual([U(2), U(2), U(2), U(5), U(6), U(6), U(6), U(6)]); expect(await answerAt([f], U(1))).toBeUndefined(); expect(await answerAt([f], U(9))).toBeUndefined();
  });
  it('is none of an agent’s, and none that Claude Code made up', async () => {
    const f = put('a', user(1), says(2), says(3, { isSidechain: true }), says(4, { message: { model: '<synthetic>', content: [] } }), 'not json "type":"assistant"', { type: 'system', uuid: U(5) }); expect(await answerAt([f], U(5))).toBe(U(2)); expect(await answerAt([f], U(3))).toBeUndefined(); expect(await answerAt([], undefined)).toBeUndefined(); expect(await answerAt([put('b', user(1))], undefined)).toBeUndefined();
  });
  it('is not mistaken for one that only names it', async () => { const f = put('a', user(1), says(2), { type: 'user', uuid: U(3), parentUuid: U(2), toolUseResult: { uuid: U(6) } }, says(4), { type: 'system', uuid: U(6) }); expect(await answerAt([f], U(6))).toBe(U(4)); });
  it('is found across files', async () => { expect(await answerAt([put('a', user(1), says(2)), put('b', user(3), says(4), { type: 'system', uuid: U(5) })], U(3))).toBe(U(2)); });
  it('has a name of its own', () => { expect(forkName('Tide Maps', () => false)).toBe('Tide Maps (fork)'); expect(forkName('Tide Maps (fork)', n => n === 'Tide Maps (fork)')).toBe('Tide Maps (fork 2)'); expect(forkName('Maps (fork 7)', n => /\(fork( 2)?\)$/.test(n))).toBe('Maps (fork 3)'); expect(forkName('x'.repeat(200), () => true).length).toBeLessThan(80); });
});

describe('the route', () => {
  const set = (o: { fork?: unknown; answer?: boolean } = {}) => { let h!: Handler; const asked: unknown[] = []; const f = put('a', user(1), ...(o.answer === false ? [] : [says(2)]), user(3)); registerFork({ on: (_m: string, _p: string, x: Handler) => { h = x; } } as unknown as Router, { registry: { get: (s: string) => (s === 's1' ? { sid: 's1', name: 'chat' } : undefined), list: () => [{ name: 'chat (fork)' }] } as never, spawn: { fork: async (...a: unknown[]) => { asked.push(a); return o.fork ?? { ok: true, sid: 's2', shortId: 'abcdef01' }; } } as never, files: async () => [f] }); return { asked, call: (b: unknown, sid = 's1') => h({ params: { sid }, json: async () => b } as unknown as Ctx) as Promise<unknown> }; };
  it('forks at an item, or at the end', async () => { const t = set(); expect(await t.call({ at: U(3) })).toEqual({ ok: true, sid: 's2', shortId: 'abcdef01' }); await t.call({}); await t.call(null); expect(t.asked).toEqual([['s1', U(2), 'chat (fork 2)'], ['s1', U(2), 'chat (fork 2)'], ['s1', U(2), 'chat (fork 2)']]); });
  it('not where there is nothing', async () => {
    const t = set(); await expect(t.call({}, 'nobody')).rejects.toMatchObject({ status: 404 }); for (const at of ['', 'x', '--bg', `${U(1)} x`, 7, 'model:' + U(1), 'at:12']) await expect(t.call({ at }), String(at)).rejects.toMatchObject({ status: 400 }); await expect(t.call({ at: U(9) })).rejects.toMatchObject({ status: 409 }); await expect(t.call({ at: U(1) })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('no answer up to there') }); expect(t.asked).toEqual([]);
    await expect(set({ answer: false }).call({})).rejects.toMatchObject({ status: 409, message: expect.stringContaining('no answer yet') }); await expect(set({ fork: { ok: false, message: 'why' } }).call({})).rejects.toMatchObject({ status: 409, code: 'not-forked', message: 'why' });
  });
});

describe('in the chat', () => {
  const I = (id: string, k: string, o: object = {}) => ({ id, k, ts: 0, ...o }) as unknown as Item;
  it('each message knows where the turn before it ended', () => {
    const items = [I(U(1), 'user'), I(U(2), 'say'), I(U(3), 'turn'), I(U(4), 'user'), I(U(5), 'user'), I(`${U(6)}.1`, 'say'), I('model:x', 'event'), I(U(7), 'user'), I('at:12', 'event'), I(U(8), 'user'), I(U(9), 'say'), I('q', 'user', { queued: true })];
    expect([...turnEnds(items)]).toEqual([[U(4), U(3)], [U(7), `${U(6)}.1`]]); expect([...turnEnds([])]).toEqual([]); expect([...turnEnds([I(U(1), 'say'), I(U(2), 'user')])]).toEqual([[U(2), U(1)]]); expect(placeIn([I(U(1), 'user')])).toBeUndefined();
  });
});
