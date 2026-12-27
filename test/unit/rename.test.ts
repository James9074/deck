import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNames } from '../../server/claude/names.ts';
import { cleanName, MAX_NAME, registerRename } from '../../server/claude/rename.ts';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-names-')); for (const f of Object.values(log)) f.mockClear(); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const flush = () => new Promise(f => setTimeout(f, 5));

describe('names', () => {
  it('is one clean line of limited length', () => {
    expect(cleanName('  two\n words\t here ')).toBe('two words here');
    expect(cleanName('a\x1b[2Jb‮c​')).toBe('a [2Jb c');
    expect(cleanName('x'.repeat(500))).toHaveLength(MAX_NAME);
    expect(cleanName('  \n ')).toBeNull();
    expect(cleanName(5)).toBeNull();
  });
});

describe('a name given in the deck', () => {
  let t = 1000;
  const make = () => createNames(dir, log, () => t), typed = (name: string, ts: number) => ({ name, ts });
  beforeEach(() => { t = 1000; });

  it('is shown whatever Claude calls it, also after a restart', () => {
    const n = make();
    expect(n.show('s', 'auto name')).toBe('auto name');
    n.set('s', 'Mine');
    expect([n.show('s', 'auto name'), n.show('s', 'another auto name'), n.show('s', 'an old title, written again'), n.of('s'), n.show('t', 'other')]).toEqual(['Mine', 'Mine', 'Mine', 'Mine', 'other']);
    expect(make().show('s', 'whatever')).toBe('Mine');
    expect(statSync(join(dir, 'names.json')).mode & 0o777).toBe(0o600);
  });
  it('gives way to a /rename in Claude afterwards, the first as well as any other, also one that was typed while the deck was down', () => {
    const n = make(); n.set('s', 'Mine');
    expect(n.show('s', 'Typed', typed('Typed', 900))).toBe('Mine'); // before it
    expect(n.show('s', 'Typed', typed('Typed', 1100))).toBe('Typed');
    expect(make().of('s')).toBeUndefined();
    t = 1200; make().set('s', 'Mine again'); expect(make().show('s', 'Typed', typed('Typed', 1100))).toBe('Mine again');
    expect(make().show('s', 'Later', typed('Later', 1300))).toBe('Later');
  });
  it('does not give way to what the deck told Claude itself, however late that is taken, nor after it was taken back', () => {
    const n = make();
    n.set('s', 'B'); n.tell('s', 'B'); t = 1100; n.set('s', 'C'); n.tell('s', 'C');
    for (const [name, ts] of [['B', 1200], ['C', 1300], ['B', 1400]] as const) expect(n.show('s', name, typed(name, ts))).toBe('C');
    t = 1500; n.set('s', null); expect(n.show('s', 'A')).toBe('A');
    t = 1600; n.set('s', 'D'); expect(n.show('s', 'C', typed('C', 1700))).toBe('D');
    expect(make().show('s', 'C', typed('C', 1700))).toBe('D');
  });
  it('a name only the deck had wins when it is typed in Claude', () => {
    const n = make(); n.set('s', 'One'); t = 1100; n.set('s', 'Two'); // Claude was told neither
    expect(n.show('s', 'One', typed('One', 1200))).toBe('One');
  });
  it('goes when it is taken back', () => {
    const n = make(); n.set('s', 'Mine'); n.set('s', null);
    expect(n.show('s', 'A')).toBe('A'); expect(make().of('s')).toBeUndefined();
    expect(() => make().set('never', null)).not.toThrow();
  });
  it('goes along when the conversation goes on as another session, and does not replace a name there', () => {
    const n = make(); n.set('s', 'Mine');
    expect([n.carry('s', 'to'), n.show('to', 'Old'), n.carry('s', 'to'), n.carry('none', 'x'), n.carry('s', 's')]).toEqual([true, 'Mine', false, false, false]);
    n.set('own', 'Its own'); expect([n.carry('s', 'own'), n.of('own')]).toEqual([false, 'Its own']);
    n.set('gone', null); n.set('to', null); expect(n.carry('s', 'to')).toBe(false); // it was taken back there
  });
  it('is not given when it cannot be kept', () => {
    const n = createNames(join(dir, 'missing'), log);
    expect(() => n.set('s', 'Mine')).toThrow(/saved/); expect(n.of('s')).toBeUndefined();
  });
  it('starts over from a file it cannot read, and holds odd ids', () => {
    for (const bad of ['', 'null', '[]', '{"s":5,"u":{"name":"U","at":"x"},"v":{"name":"V","at":1,"told":[1,"a"]}}']) { writeFileSync(join(dir, 'names.json'), bad); expect(() => make()).not.toThrow(); }
    expect([make().of('s'), make().of('u'), make().of('v')]).toEqual([undefined, undefined, 'V']);
    make().set('__proto__', 'Odd'); expect([make().of('__proto__'), make().of('v')]).toEqual(['Odd', 'V']);
  });
});

const setup = (over: Record<string, unknown> = {}, sendResult: any = { ok: true, queued: false, numbers: {} }) => {
  const names = createNames(dir, log), session: any = { sid: 's1', kind: 'background', name: 'old', pid: 1, ...over };
  let handler: any;
  const send = vi.fn(async (_sid: string, _r: any, _o?: any) => { if (sendResult instanceof Error) throw sendResult; return sendResult; });
  const registry = { get: (id: string) => (id === 's1' ? { ...session, name: names.show('s1', session.name), ...(names.of('s1') ? { claudeName: session.name } : {}) } : undefined), annotate: vi.fn() };
  registerRename({ on: (_m: string, _p: string, h: any) => { handler = h; } } as any, { registry, live: { send }, names, log } as any);
  return { send, registry, names, call: (name: unknown, sid = 's1') => handler({ params: { sid }, json: async () => ({ name }) }) };
};

describe('renaming', () => {
  it('holds at once, and tells Claude', async () => {
    const t = setup();
    expect(await t.call('New: one & two')).toEqual({ ok: true, name: 'New: one & two' });
    expect(t.names.of('s1')).toBe('New: one & two'); expect(t.registry.annotate).toHaveBeenCalled();
    expect(t.send.mock.calls[0]![1]).toMatchObject({ mode: 'message', segments: [{ t: 'text', text: '/rename New: one & two' }] });
    expect(t.send.mock.calls[0]![2]).toEqual({ wake: false }); // it may have stopped until it is its turn
  });
  it('cannot smuggle a second line or a key into the terminal', async () => {
    const t = setup(); await t.call('a\n/exit\r\x1b');
    expect(t.send.mock.calls[0]![1].segments[0].text).toBe('/rename a /exit');
  });
  it.each([['interactive', { kind: 'interactive' }], ['ended', { kind: 'ended', pid: undefined }], ['not running', { pid: undefined }]])('of one that is %s tells nobody and wakes nothing', async (_what, over) => {
    const t = setup(over);
    expect(await t.call('Mine')).toEqual({ ok: true, name: 'Mine' });
    expect(t.send).not.toHaveBeenCalled(); expect(t.names.of('s1')).toBe('Mine');
  });
  it.each([['does not know the command', { ok: false, error: 'failed', message: '/rename is not a command in this session.' }], ['waits for an answer', { ok: false, error: 'blocked', message: '' }], ['cannot be reached', new Error('gone')]])('holds when Claude %s', async (_what, result) => {
    const t = setup({}, result);
    expect(await t.call('Mine')).toEqual({ ok: true, name: 'Mine' });
    await flush();
    expect(t.names.of('s1')).toBe('Mine'); expect(log.info).toHaveBeenCalled();
  });
  it('keeps the name Claude happens to have, so that it stays, and does nothing for the same name twice', async () => {
    const t = setup({}, { ok: false, error: 'blocked', message: '' });
    await t.call('old'); expect(t.send).not.toHaveBeenCalled(); expect(t.names.of('s1')).toBe('old');
    t.names.set('s1', null);
    await t.call('Mine'); await t.call('Mine'); expect(t.send).toHaveBeenCalledTimes(1);
    await t.call('Other'); expect(t.send).toHaveBeenCalledTimes(2); expect(t.names.of('s1')).toBe('Other');
  });
  it('straight back to the old name is kept too, whatever the list still says, and Claude is told', async () => {
    const t = setup({ pid: 1 }); await t.call('Mine'); await t.call('old');
    expect(t.send.mock.calls.map(c => c[1].segments[0].text)).toEqual(['/rename Mine', '/rename old']); expect(t.names.of('s1')).toBe('old');
  });
  it('an empty name is Claude’s own again', async () => {
    const t = setup(); await t.call('Mine');
    expect(await t.call('  ')).toEqual({ ok: true, name: 'old' }); expect(t.names.of('s1')).toBeUndefined();
  });
  it('refuses what is no name, and strangers', async () => {
    await expect(setup().call(5)).rejects.toMatchObject({ status: 400 });
    await expect(setup().call(undefined)).rejects.toMatchObject({ status: 400 });
    await expect(setup().call('x', 'nope')).rejects.toMatchObject({ status: 404 });
  });
  it('is kept in a file of its own', async () => { await setup().call('Mine'); expect(JSON.parse(readFileSync(join(dir, 'names.json'), 'utf8')).s1).toMatchObject({ name: 'Mine', told: ['Mine'] }); });
});
