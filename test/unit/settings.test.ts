import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuth } from '../../server/auth.ts';
import type { Auth, Identity } from '../../server/auth.ts';
import { createLog, silentLog } from '../../server/log.ts';
import { HOP_HEADER, forwardHeaders } from '../../server/peers.ts';
import { createRouter } from '../../server/router.ts';
import { HttpError } from '../../server/services.ts';
import type { Config, Log, UpdateService } from '../../server/services.ts';
import { InvalidSetting, SETTING_KEYS, applyToConfig, createSettings, plainRemote, registerSettings } from '../../server/settings.ts';
import type { SettingsHooks, SettingsModule, SettingsPatch, TokenHolder } from '../../server/settings.ts';
import type { NodeInfo, NodeSettings, UpdateState } from '../../shared/types.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TOKEN = 'a-long-enough-test-token-0123456789';
const HOUR = 3_600_000;
const asRoot = process.getuid?.() === 0;

let dir: string, data: string, conf: string, made: SettingsModule[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'deck-settings-'));
  data = path.join(dir, 'data'); conf = path.join(dir, 'conf');
  for (const d of [data, conf]) fs.mkdirSync(d);
});
afterEach(async () => {
  for (const s of made) await s.stop();
  made = [];
  for (const d of [conf, data]) if (fs.existsSync(d)) fs.chmodSync(d, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

const config = (o: Partial<Config> = {}): Config => ({
  hostId: 'here', hostName: 'Mac', bind: '100.64.1.2', port: 7433, token: TOKEN, allowedHosts: ['localhost', '127.0.0.1', 'mac.local'],
  dataDir: data, configDir: conf, claudeDir: path.join(dir, '.claude'), claudeBin: 'claude', home: dir, peers: [], clientDir: path.join(dir, 'client'),
  build: { sha: 'abc', builtAt: 1, client: 'c1', protocol: 1 }, ...o,
});
function make(hooks: SettingsHooks = {}, o: { config?: Config; log?: Log } = {}): SettingsModule {
  const s = createSettings(o.config ?? config(), o.log ?? silentLog, { env: {}, ...hooks });
  made.push(s);
  return s;
}
const file = (): string => path.join(conf, 'settings.json');
const onDisk = (): any => JSON.parse(fs.readFileSync(file(), 'utf8'));
const modeOf = (f: string): number => fs.statSync(f).mode & 0o777;
const caught = async (f: () => unknown): Promise<any> => { try { await f(); } catch (e) { return e; } return undefined; };
const refused = async (s: SettingsModule, patch: unknown): Promise<[string, string] | undefined> => {
  const e = await caught(() => s.set(patch as SettingsPatch));
  if (e === undefined) return undefined;
  expect(e).toBeInstanceOf(InvalidSetting);
  expect([e.status, e.code]).toEqual([400, 'invalid']);
  return [e.field, e.message];
};
const put = (f: string, bytes: number | string = 10, mtime?: number): string => {
  const p = path.join(data, f);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof bytes === 'string' ? bytes : Buffer.alloc(bytes, 1));
  if (mtime !== undefined) fs.utimesSync(p, mtime / 1000, mtime / 1000);
  return p;
};
const recorder = (): { log: Log; lines: string[] } => { const lines: string[] = []; return { lines, log: createLog({ write: (_, l) => { lines.push(l); } }) }; };

/* -------------------------------------------------------------------- file */

describe('settings.json', () => {
  it('is not there until something is changed, and the defaults come from the configuration', async () => {
    const s = make();
    expect(s.get()).toEqual({ name: 'Mac', autoUpdate: true, spawn: { worktree: false }, shell: '', attachIdleSec: 90, versionsMb: 1024, uploadsDays: 30, allowedHosts: [] });
    const i = await s.info();
    expect(i.settings).toEqual(i.defaults);
    expect([i.locked, i.restartNeeded]).toEqual([[], []]);
    expect(fs.readdirSync(conf)).toEqual([]);
  });

  it('holds only what was changed, is private, and is written in one piece', async () => {
    const s = make(), umask = process.umask(0);
    try { await s.set({ name: '  Studio  ', attachIdleSec: 120 }); } finally { process.umask(umask); }
    expect(onDisk()).toEqual({ name: 'Studio', attachIdleSec: 120 });
    expect(modeOf(file())).toBe(0o600);
    expect(fs.readdirSync(conf)).toEqual(['settings.json']); // no temporary file left
    expect(s.get()).toMatchObject({ name: 'Studio', attachIdleSec: 120, uploadsDays: 30 });
    expect(make().get()).toEqual(s.get()); // after a restart
  });

  it('replaces the file and never writes into it, so a reader or a crash sees one version or the other', async () => {
    const s = make();
    await s.set({ name: 'One' });
    const fd = fs.openSync(file(), 'r');
    await s.set({ name: 'Two' });
    expect(JSON.parse(fs.readFileSync(fd, 'utf8'))).toEqual({ name: 'One' });
    fs.closeSync(fd);
    expect(onDisk()).toEqual({ name: 'Two' });
  });

  it('keeps what it does not know, and does not pass it on', async () => {
    fs.writeFileSync(file(), '{"name":"A","fromTheFuture":{"x":[1]},"spawn":{"model":"opus","worktree":true,"color":"red"},"__proto__":{"y":2}}', { mode: 0o600 });
    const s = make();
    expect(s.get().spawn).toEqual({ model: 'opus', worktree: true });
    await s.set({ spawn: { effort: 'high', worktree: false }, uploadsDays: 7 });
    expect(fs.readFileSync(file(), 'utf8')).toContain('"__proto__"');
    expect(onDisk()).toMatchObject({ name: 'A', fromTheFuture: { x: [1] }, spawn: { color: 'red', effort: 'high', worktree: false }, uploadsDays: 7 });
    expect(onDisk().spawn).not.toHaveProperty('model');
    expect(Object.keys((await s.info()).settings).sort()).toEqual([...SETTING_KEYS].sort());
    expect(({} as any).y).toBeUndefined();
  });

  it.each([['empty', ''], ['cut short', '{"name":"A"'], ['a list', '["name"]'], ['text', '"name"'], ['null', 'null'], ['binary', '\x00\x01\x02'], ['far too large', `{"name":"${'x'.repeat(1 << 20)}"}`]])('is kept aside when it is damaged: %s', async (_, text) => {
    fs.writeFileSync(file(), text, { mode: 0o600 });
    const { log, lines } = recorder(), s = make({}, { log });
    expect(s.get().name).toBe('Mac');
    s.get();
    const aside = fs.readdirSync(conf).filter(n => n !== 'settings.json'); // it stays until a good one is there
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(/^settings\.json\.corrupt-\d{4}-\d\d-\d\dT/);
    expect(fs.readFileSync(path.join(conf, aside[0]!), 'utf8')).toBe(text);
    expect(lines.join()).toContain('settings.json was damaged');
    await s.set({ name: 'B' });
    expect(onDisk()).toEqual({ name: 'B' });
    expect(fs.readdirSync(conf)).toHaveLength(2);
  });

  it('falls back field by field, and keeps what it could not use until it is set again', async () => {
    const bad = { name: 7, autoUpdate: 'yes', spawn: [], shell: 'zsh', attachIdleSec: 14, versionsMb: 1.5, uploadsDays: 0, allowedHosts: ['http://x'] };
    fs.writeFileSync(file(), JSON.stringify(bad), { mode: 0o600 });
    const { log, lines } = recorder(), s = make({}, { log });
    expect(s.get()).toEqual((await s.info()).defaults);
    expect(lines.filter(l => l.includes('cannot be used'))).toHaveLength(1);
    expect(lines.join()).not.toContain('http://x');
    await s.set({ uploadsDays: 3 });
    expect(onDisk()).toEqual({ ...bad, uploadsDays: 3 });
  });

  it('picks up what was written into it by hand when it is next saved', async () => {
    const s = make();
    await s.set({ name: 'A' });
    fs.writeFileSync(file(), '{"name":"By hand","uploadsDays":5}');
    const i = await s.set({ versionsMb: 10 });
    expect(i.settings).toMatchObject({ name: 'By hand', uploadsDays: 5, versionsMb: 10 });
  });

  it('is written anew from what is known when it was damaged meanwhile', async () => {
    const s = make();
    await s.set({ name: 'A', uploadsDays: 5 });
    fs.writeFileSync(file(), '{"name":');
    await s.set({ versionsMb: 10 });
    expect(onDisk()).toEqual({ name: 'A', uploadsDays: 5, versionsMb: 10 });
    expect(fs.readdirSync(conf).filter(f => f.includes('corrupt'))).toHaveLength(1);
  });

  it('is made private again when it was open to others', () => {
    fs.writeFileSync(file(), '{"name":"A"}');
    fs.chmodSync(file(), 0o644);
    expect(make().get().name).toBe('A');
    expect(modeOf(file())).toBe(0o600);
  });

  it('may be a link, which stays one', async () => {
    const real = path.join(dir, 'dotfiles.json');
    fs.writeFileSync(real, '{"name":"A","x":1}', { mode: 0o600 });
    fs.symlinkSync(real, file());
    await make().set({ name: 'B' });
    expect(fs.lstatSync(file()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ name: 'B', x: 1 });
  });

  it.skipIf(asRoot)('changes nothing when it cannot be saved', async () => {
    const s = make(), told: NodeSettings[] = [];
    s.onChange(x => told.push(x));
    await s.set({ name: 'A' });
    fs.chmodSync(conf, 0o500);
    expect(await caught(() => s.set({ name: 'B' }))).toMatchObject({ status: 500, code: 'not-saved', message: expect.stringContaining('EACCES') });
    expect([s.get().name, told.length]).toEqual(['A', 1]);
    fs.chmodSync(conf, 0o700);
    expect(onDisk()).toEqual({ name: 'A' });
    await s.set({ name: 'C' }); // and the next one is fine
    expect(onDisk()).toEqual({ name: 'C' });
  });

  it('is not overwritten when it cannot be read', async () => {
    fs.mkdirSync(file());
    const s = make();
    expect(s.get().name).toBe('Mac');
    expect(await caught(() => s.set({ name: 'B' }))).toMatchObject({ status: 500, code: 'not-saved' });
    expect(fs.statSync(file()).isDirectory()).toBe(true);
    expect(fs.readdirSync(conf)).toEqual(['settings.json']);
  });

  it('loses nothing when many changes arrive at once', async () => {
    const s = make();
    await Promise.all([s.set({ name: 'A' }), s.set({ uploadsDays: 5 }), s.set({ versionsMb: 0 }), s.set({ attachIdleSec: 15 }), caught(() => s.set({ attachIdleSec: 1 }))]);
    expect(onDisk()).toEqual({ name: 'A', uploadsDays: 5, versionsMb: 0, attachIdleSec: 15 });
  });
});

/* -------------------------------------------------------------- validation */

describe('validation', () => {
  it.each<[string, unknown, string]>([
    ['name', 7, 'must be text'], ['name', '', 'empty'], ['name', '   ', 'empty'], ['name', 'a\nb', 'control'], ['name', 'a\u0000', 'control'], ['name', '\u001b[31mred', 'control'],
    ['name', 'evil\u202ecod.exe', 'control'], ['name', 'a\u2028b', 'control'], ['name', '\ud800', 'control'], ['name', 'x'.repeat(81), '80 characters'], ['name', ['a'], 'must be text'], ['name', {}, 'must be text'],
    ['autoUpdate', 'true', 'on or off'], ['autoUpdate', 1, 'on or off'],
    ['spawn', 'opus', 'must be an object'], ['spawn', [], 'must be an object'], ['spawn', { worktree: false, prompt: 'x' }, '"prompt"'],
    ['shell', 7, 'must be text'], ['shell', 'zsh', 'full path'], ['shell', '~/bin/zsh', 'full path'], ['shell', './zsh', 'full path'], ['shell', '/bin/zsh\n-c', 'control'], ['shell', `/${'x'.repeat(1030)}`, 'too long'],
    ['shell', '/nope/never/zsh', 'no such program'], ['shell', os.tmpdir(), 'folder'], ['shell', '/dev/null', 'not a program'],
    ['attachIdleSec', 14, 'from 15 to 3600'], ['attachIdleSec', 3601, 'from 15 to 3600'], ['attachIdleSec', 20.5, 'whole number'], ['attachIdleSec', '90', 'whole number'], ['attachIdleSec', true, 'whole number'],
    ['versionsMb', -1, 'from 0 to 10000'], ['versionsMb', 10_001, 'from 0 to 10000'], ['versionsMb', Number.NaN, 'whole number'], ['versionsMb', Number.POSITIVE_INFINITY, 'whole number'],
    ['uploadsDays', 0, 'from 1 to 365'], ['uploadsDays', 366, 'from 1 to 365'],
    ['allowedHosts', 'deck.example', 'must be a list'], ['allowedHosts', { 0: 'a' }, 'must be a list'], ['allowedHosts', ['a', 7], 'Name 2 must be text'], ['allowedHosts', [''], 'empty'], ['allowedHosts', Array.from({ length: 51 }, (_, i) => `n${i}`), '50 entries'],
    ...['http://deck.example', 'deck.example:7433', 'deck.example/x', '*', '*.example', 'a b', 'user@deck.example', '[::1]', '::1', '-deck', 'deck-', 'a..b', '.deck', 'm\u00fcnchen.example', `${'a'.repeat(64)}.example`, Array(40).fill('abcdef').join('.'), '<b>'].map((h): [string, unknown, string] => ['allowedHosts', ['ok.example', h], 'not a plain host name']),
    ['allowedHosts', ['a\r\nX-Evil: 1'], 'control'],
  ])('refuses %s: %j', async (field, value, why) => {
    const s = make();
    const [at, message] = (await refused(s, { uploadsDays: 9, [field]: value }))!;
    expect([at, message]).toEqual([field, expect.stringContaining(why)]);
    expect(s.get().uploadsDays).toBe(30); // all or nothing
    expect(fs.existsSync(file())).toBe(false);
  });

  it.each([
    [{ model: '--dangerously-skip-permissions' }, 'spawn.model'], [{ effort: 'very high' }, 'spawn.effort'], [{ permissionMode: 'plan; rm' }, 'spawn.permissionMode'], [{ model: 7 }, 'spawn.model'],
    [{ model: 'a\u0007' }, 'spawn.model'], [{ worktree: 'yes' }, 'spawn.worktree'], [{ model: 'x'.repeat(121) }, 'spawn.model'], [{ model: '$(x)' }, 'spawn.model'],
  ])('names the part of the spawn defaults that is wrong: %j', async (v, field) => {
    expect((await refused(make(), { spawn: { worktree: false, ...v } }))![0]).toBe(field);
  });

  it('refuses settings there are none of, under any name', async () => {
    for (const k of ['nope', 'toString', 'constructor', '__proto__', 'token', 'port']) expect((await refused(make(), JSON.parse(`{"${k}":1}`)))![0]).toBe(k);
    expect((await refused(make(), { [`x\u001b${'y'.repeat(200)}`]: 1 }))![1]).not.toMatch(/\u001b|y{100}/);
  });

  it('refuses what is no object at all', async () => {
    for (const v of [null, 'x', 7, [], [{ name: 'a' }]]) expect(await caught(() => make().set(v as never))).toMatchObject({ status: 400, code: 'bad-request' });
  });

  it('tidies what it accepts', async () => {
    const s = make(), sh = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    const { settings } = await s.set({
      name: ' Cafe\u0301 \u{1F469}\u200d\u{1F4BB} ', autoUpdate: false, shell: ` ${sh} `, attachIdleSec: 15, versionsMb: 0, uploadsDays: 365,
      spawn: { model: 'claude-opus-5-5[1m]', effort: 'xhigh', permissionMode: 'acceptEdits', worktree: true }, allowedHosts: ['Deck.Example.', 'deck.example', 'my_box', '10.0.0.5'],
    });
    expect(settings).toEqual({
      name: 'Caf\u00e9 \u{1F469}\u200d\u{1F4BB}', autoUpdate: false, shell: sh, attachIdleSec: 15, versionsMb: 0, uploadsDays: 365,
      spawn: { model: 'claude-opus-5-5[1m]', effort: 'xhigh', permissionMode: 'acceptEdits', worktree: true }, allowedHosts: ['deck.example', 'my_box', '10.0.0.5'],
    });
  });

  it('takes one part of the spawn defaults, or names of a list, so that two browsers do not undo each other', async () => {
    const s = make();
    await s.set({ spawn: { model: 'opus', worktree: false }, allowedHosts: ['a.example'] });
    await s.set({ 'spawn.worktree': true });
    expect((await s.set({ 'spawn.permissionMode': 'acceptEdits', 'spawn.model': null })).settings.spawn).toEqual({ permissionMode: 'acceptEdits', worktree: true });
    await s.set({ 'allowedHosts.add': ['One.example.'] });
    expect((await s.set({ 'allowedHosts.add': ['two.example'], 'allowedHosts.remove': ['A.EXAMPLE'] })).settings.allowedHosts).toEqual(['one.example', 'two.example']);
    expect(onDisk()).toEqual({ spawn: { permissionMode: 'acceptEdits', worktree: true }, allowedHosts: ['one.example', 'two.example'] });
    fs.writeFileSync(file(), JSON.stringify({ ...onDisk(), allowedHosts: ['by-hand.example'] }));
    expect((await s.set({ 'allowedHosts.add': ['three.example'] })).settings.allowedHosts).toEqual(['by-hand.example', 'three.example']);
    expect((await refused(s, { 'spawn.effort': 'very high' }))![0]).toBe('spawn.effort');
    expect((await refused(s, { 'allowedHosts.add': ['http://x'] }))![0]).toBe('allowedHosts');
    expect((await refused(s, { 'allowedHosts.add': 'x' }))![0]).toBe('allowedHosts');
    for (const k of ['spawn.color', 'spawn.', 'allowedHosts.set', 'name.add', 'spawn.model.x', '.', '__proto__.x', 'constructor.add']) expect((await refused(s, { [k]: 'x' }))![1], k).toContain('There is no');
  });
  it('takes the spawn defaults as a whole, except that a missing worktree stays as it was', async () => {
    const s = make();
    await s.set({ spawn: { model: 'opus', effort: 'high', worktree: true } });
    expect((await s.set({ spawn: { model: 'sonnet' } as never })).settings.spawn).toEqual({ model: 'sonnet', worktree: true });
    expect((await s.set({ spawn: { model: '', effort: null, permissionMode: 'plan', worktree: false } as never })).settings.spawn).toEqual({ permissionMode: 'plan', worktree: false });
  });

  it('goes back to the default with null, and to the login shell with nothing', async () => {
    const s = make();
    await s.set({ name: 'A', uploadsDays: 5, shell: '/bin/sh' });
    expect((await s.set({ shell: '' })).settings.shell).toBe('');
    expect((await s.set({ name: null, uploadsDays: null })).settings).toMatchObject({ name: 'Mac', uploadsDays: 30 });
    expect(onDisk()).toEqual({ shell: '' });
  });

  it('takes all settings back as they were given out, and stores only what differs', async () => {
    const s = make({}, { config: config({ hostName: 'odd\u0007name' }) });
    const { settings } = await s.info();
    await s.set(settings);
    expect(fs.existsSync(file())).toBe(false);
    await s.set({ ...settings, uploadsDays: 8 });
    expect(onDisk()).toEqual({ uploadsDays: 8 });
  });

  it('checks the shell when it is set, not whenever the server starts', async () => {
    const mine = path.join(dir, 'mysh');
    fs.writeFileSync(mine, '#!/bin/sh\n');
    fs.chmodSync(mine, 0o600);
    const s = make();
    if (!asRoot) expect((await refused(s, { shell: mine }))![1]).toContain('cannot be run');
    fs.chmodSync(mine, 0o700);
    await s.set({ shell: mine });
    fs.rmSync(mine);
    expect(make().get().shell).toBe(mine); // a disk that is not mounted yet
    await s.set({ name: 'B', shell: mine }); // unchanged
    expect(s.get()).toMatchObject({ name: 'B', shell: mine });
  });

  it('does not take away the name the request came under', async () => {
    const s = make(), from = (host: string, localAddress = '127.0.0.1'): IncomingMessage => ({ headers: { host }, socket: { localAddress } }) as unknown as IncomingMessage;
    await s.set({ allowedHosts: ['deck.example', 'other.example', '10.1.1.1'] }, from('deck.example:7433'));
    for (const patch of [{ allowedHosts: ['other.example', '10.1.1.1'] }, { allowedHosts: [] }, { allowedHosts: null }]) {
      expect(await caught(() => s.set(patch, from('Deck.Example:7433')))).toMatchObject({ code: 'invalid', field: 'allowedHosts', message: expect.stringContaining('"deck.example"') });
    }
    await s.set({ allowedHosts: ['deck.example', '10.1.1.1'] }, from('deck.example')); // another one
    await s.set({ allowedHosts: ['deck.example'] }, from('10.1.1.1', '::ffff:10.1.1.1')); // an address it is on anyway
    await s.set({ allowedHosts: [] }, from('localhost:7433')); // always allowed
    expect(s.get().allowedHosts).toEqual([]);
  });
});

/* --------------------------------------------------- environment, listeners */

describe('environment variables', () => {
  it.each<[string, string, keyof NodeSettings, unknown, unknown]>([
    ['DECK_HOST_NAME', 'From env', 'name', 'From env', 'Other'],
    ['DECK_UPDATE', 'off', 'autoUpdate', false, true],
    ['DECK_SHELL', '/bin/sh', 'shell', '/bin/sh', '/bin/bash'],
  ])('%s locks its field', async (variable, value, key, fixed, other) => {
    fs.writeFileSync(file(), JSON.stringify({ [key]: other, uploadsDays: 9 }), { mode: 0o600 });
    const s = make({ env: { [variable]: value } }, { config: config(key === 'name' ? { hostName: value } : {}) });
    const i = await s.info();
    expect([i.settings[key], i.defaults[key], i.locked]).toEqual([fixed, fixed, [key]]);
    const [field, message] = (await refused(s, { [key]: other }))!;
    expect([field, message]).toEqual([key, `This is fixed by ${variable} on that machine.`]);
    await s.set({ [key]: fixed, uploadsDays: 10 }); // sent back as it was
    await s.set({ [key]: null });
    expect(onDisk()).toEqual({ [key]: other, uploadsDays: 10 }); // the stored one waits for the variable to go
    expect(make().get()[key]).toEqual(other);
  });

  it('DECK_ALLOWED_HOSTS adds names and locks nothing', async () => {
    fs.writeFileSync(file(), JSON.stringify({ allowedHosts: ['other.example'] }), { mode: 0o600 });
    const s = make({ env: { DECK_ALLOWED_HOSTS: 'deck.example' } });
    expect([s.get().allowedHosts, (await s.info()).locked]).toEqual([['other.example'], []]);
  });
  it('that are set to nothing lock nothing', async () => {
    const s = make({ env: { DECK_HOST_NAME: ' ', DECK_UPDATE: 'on', DECK_SHELL: '', DECK_ALLOWED_HOSTS: ',', DECK_TOKEN: ' ' } });
    expect((await s.info()).locked).toEqual([]);
  });

  it('lists the token as locked when it comes from one', async () => {
    expect((await make({ tokenFromEnv: true }).info()).locked).toEqual(['token']);
    expect((await make({ env: { DECK_TOKEN: TOKEN } }).info()).locked).toEqual(['token']);
  });
});

describe('those who follow the settings', () => {
  it('are told about real changes only, once each, and one that fails stops nobody', async () => {
    const { log, lines } = recorder(), s = make({}, { log }), told: string[] = [];
    s.onChange(() => { throw new Error('boom'); });
    const off = s.onChange(x => told.push(x.name));
    await s.set({ name: 'A' });
    await s.set({ name: 'A' });
    await s.set({});
    off();
    await s.set({ name: 'B' });
    expect(told).toEqual(['A']);
    expect(lines.some(l => l.includes('listener failed'))).toBe(true);
  });

  it('get a value nobody can change by accident', async () => {
    const s = make();
    expect(() => { s.get().allowedHosts.push('x'); }).toThrow(TypeError);
    expect(() => { (s.get().spawn as any).model = 'x'; }).toThrow(TypeError);
    const i = await s.info();
    i.settings.allowedHosts.push('x'); // a copy
    expect(s.get().allowedHosts).toEqual([]);
  });

  it('show the new name at once, where the modules read them from the config', async () => {
    const c = config();
    fs.writeFileSync(file(), '{"name":"Studio"}', { mode: 0o600 });
    const s = make({}, { config: c }), off = applyToConfig(c, s);
    expect(c.hostName).toBe('Studio');
    await s.set({ name: 'Desk' });
    expect(c.hostName).toBe('Desk');
    await s.set({ name: null }); // the default is the configuration's own
    expect(c.hostName).toBe('Mac');
    off();
    await s.set({ name: 'X' });
    expect(c.hostName).toBe('Mac');
  });

  it('can tell a chosen value from a default', async () => {
    const s = make();
    expect(s.chosen('name')).toBe(false);
    await s.set({ name: 'A' });
    expect([s.chosen('name'), s.chosen('shell')]).toEqual([true, false]);
    await s.set({ name: null });
    expect(s.chosen('name')).toBe(false);
    expect(make({ env: { DECK_HOST_NAME: 'Mac' } }).chosen('name')).toBe(true);
  });

  it('are waited for with a restart when they only look at the start', async () => {
    const s = make({ atStart: ['shell', 'uploadsDays'] });
    expect((await s.set({ name: 'A', uploadsDays: 5 })).restartNeeded).toEqual(['uploadsDays']);
    expect((await s.set({ uploadsDays: 30 })).restartNeeded).toEqual([]);
    expect((await s.set({ shell: '/bin/sh' })).restartNeeded).toEqual(['shell']);
    expect((await make({ atStart: ['shell'] }).info()).restartNeeded).toEqual([]); // started with it
  });
});

/* ----------------------------------------------------------------- updates */

function fakeUpdate(auto = true): UpdateService & { acts: string[]; flip(auto: boolean): void; patch(p: Partial<UpdateState>): void } {
  let state: UpdateState = { current: config().build, auto, status: 'idle' };
  const cbs = new Set<(s: UpdateState) => void>(), acts: string[] = [];
  const patch = (p: Partial<UpdateState>): void => { state = { ...state, ...p }; for (const cb of cbs) cb(state); };
  return {
    acts, patch, flip: a => patch({ auto: a }), start() {}, stop() {}, state: () => state, onChange(cb) { cbs.add(cb); return () => { cbs.delete(cb); }; },
    async act(a) { acts.push(a); if (a === 'auto-on' || a === 'auto-off') patch({ auto: a === 'auto-on' }); return state; },
  };
}

describe('automatic updates', () => {
  it('are one switch, whichever side it is flipped on', async () => {
    const u = fakeUpdate(), s = make(), told: boolean[] = [];
    s.connect({ update: u });
    s.start();
    s.onChange(x => told.push(x.autoUpdate));
    expect((await s.set({ autoUpdate: false })).settings.autoUpdate).toBe(false);
    expect([u.state().auto, u.acts]).toEqual([false, ['auto-off']]);
    u.flip(true); // POST update { action: 'auto-on' }
    expect(s.get().autoUpdate).toBe(true);
    await s.stop();
    expect(onDisk()).toEqual({ autoUpdate: true });
    expect([told, u.acts]).toEqual([[false, true], ['auto-off']]); // and nothing goes round in circles
  });

  it('follow what was chosen here when the server starts, else what the update service remembers', () => {
    fs.writeFileSync(file(), '{"autoUpdate":false}', { mode: 0o600 });
    const chosen = fakeUpdate(true), a = make();
    a.connect({ update: chosen });
    a.start();
    expect([chosen.acts, a.get().autoUpdate]).toEqual([['auto-off'], false]);
    fs.rmSync(file());
    const remembered = fakeUpdate(false), b = make();
    b.connect({ update: remembered });
    expect(b.get().autoUpdate).toBe(true); // not known before that
    b.start();
    expect([remembered.acts, b.get().autoUpdate]).toEqual([[], false]);
    remembered.flip(true);
    expect([b.get().autoUpdate, fs.existsSync(file())]).toEqual([true, false]);
  });

  it('go back to on with null', async () => {
    const u = fakeUpdate(), s = make();
    s.connect({ update: u });
    s.start();
    await s.set({ autoUpdate: false });
    const i = await s.set({ autoUpdate: null });
    expect([i.settings.autoUpdate, i.defaults.autoUpdate, u.state().auto, onDisk()]).toEqual([true, true, true, {}]);
  });

  it('are left alone when the environment turns them off', () => {
    const u = fakeUpdate(), s = make({ env: { DECK_UPDATE: 'off' } });
    s.connect({ update: u });
    s.start();
    u.flip(false); u.flip(true);
    expect([s.get().autoUpdate, u.acts, fs.existsSync(file())]).toEqual([false, [], false]);
  });

  it.skipIf(asRoot)('stay as they were flipped even when that cannot be written down', async () => {
    const u = fakeUpdate(), s = make();
    s.connect({ update: u });
    s.start();
    await s.set({ autoUpdate: true, name: 'A' });
    await s.set({ autoUpdate: false });
    fs.chmodSync(conf, 0o500);
    u.flip(true);
    await s.stop();
    expect([s.get().autoUpdate, u.state().auto, u.acts]).toEqual([true, true, ['auto-off']]);
  });
});

/* ----------------------------------------------------------------- storage */

describe('what the data directory holds', () => {
  it('is measured part by part, links left out', async () => {
    put('versions/a.png', 1000); put('versions/index.jsonl', 10);
    put('cache/thumbs/ab/x.webp', 200); put('cache/other', 5);
    put('uploads/2026-11-22/a-b.png', 3000);
    put(`releases/${'a'.repeat(40)}/dist/server/main.js`, 40_000); put('releases/_assets/dist/x.js', 7); put('releases/stray', 1);
    put('host-id', 4); put('media/index.jsonl', 50);
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'big'), Buffer.alloc(99_999));
    fs.symlinkSync(outside, path.join(data, 'uploads/link'));
    fs.symlinkSync(path.join(outside, 'big'), path.join(data, 'versions/link.png'));
    fs.symlinkSync(outside, path.join(data, 'elsewhere'));
    expect((await make().info()).storage).toEqual({ versions: 1010, thumbs: 200, uploads: 3000, releases: 40_008, total: 1010 + 200 + 5 + 3000 + 40_008 + 54 });
  });

  it('counts nothing for a part that is a link, and follows the data directory itself', async () => {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(path.join(outside, 'thumbs'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'thumbs/x'), 'xxxx');
    fs.writeFileSync(path.join(outside, 'x'), 'xxxx');
    fs.symlinkSync(outside, path.join(data, 'cache'));
    fs.symlinkSync(outside, path.join(data, 'uploads'));
    put('versions/a.png', 10);
    const link = path.join(dir, 'data-link');
    fs.symlinkSync(data, link);
    expect((await make({}, { config: config({ dataDir: link }) }).info()).storage).toEqual({ versions: 10, thumbs: 0, uploads: 0, releases: 0, total: 10 });
  });

  it('is all zero when nothing is there yet', async () => {
    expect((await make().info()).storage).toEqual({ versions: 0, thumbs: 0, uploads: 0, releases: 0, total: 0 });
    fs.rmSync(data, { recursive: true });
    expect((await make().info()).storage.total).toBe(0);
  });

  it('is kept for a minute, counted from when the measuring began', async () => {
    let t = 1_000_000;
    const s = make({ now: () => t });
    put('versions/a', 10);
    const first = s.info();
    t += 50;
    expect((await first).storage.versions).toBe(10);
    put('versions/b', 10);
    t += 59_949;
    expect((await s.info()).storage.versions).toBe(10);
    t += 1;
    expect((await s.info()).storage.versions).toBe(20);
  });

  it('is not waited for when something is saved, nor for long when it takes long', async () => {
    let t = 1_000_000;
    const s = make({ now: () => t, tuning: { storageWaitMs: 1 } });
    for (let i = 0; i < 400; i++) put(`versions/${i % 40}/${i}`, 10);
    await s.info();
    await until(async () => (await s.info()).storage.total === 4000); // what there is meanwhile, all of it in the end
    put('versions/more', 10);
    t += 60_001;
    expect((await s.set({ name: 'A' })).storage.total).toBe(4000);
    await until(async () => (await s.info(false)).storage.total === 4010);
  });

  it('lets other work through while it measures', async () => {
    for (let i = 0; i < 3000; i++) put(`versions/${i % 30}/${i}`, 1);
    let turns = 0, on = true;
    const turn = (): void => { turns++; if (on) setImmediate(turn); };
    setImmediate(turn);
    const n = (await make().info()).storage.versions;
    on = false;
    expect(n).toBe(3000);
    expect(turns).toBeGreaterThan(100); // a walk that blocks leaves room for one or two
  });

  it('stops counting at a limit', async () => {
    for (let i = 0; i < 300; i++) put(`versions/${i}`, 1);
    const n = (await make({ tuning: { maxEntries: 100 } }).info()).storage.versions;
    expect(n).toBe(100);
  });

  it('does not walk a finished release again', async () => {
    let t = 1_000_000;
    const s = make({ now: () => t }), sha = 'b'.repeat(40);
    const f = put(`releases/${sha}/dist/x.js`, 100);
    expect((await s.info()).storage.releases).toBe(100);
    fs.writeFileSync(f, Buffer.alloc(999)); // never happens to one
    put('releases/.build-x/y', 50);
    t += 60_001;
    expect((await s.info()).storage.releases).toBe(150);
    put('releases/.build-x/z', 50); // under way, so it is measured each time
    t += 60_001;
    expect((await s.info()).storage.releases).toBe(200);
    fs.rmSync(path.join(data, 'releases', sha), { recursive: true });
    t += 60_001;
    expect((await s.info()).storage.releases).toBe(100);
  });
});

async function until(f: () => unknown, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; ; await new Promise(r => setTimeout(r, 10))) {
    if (await f()) return;
    if (Date.now() > end) throw new Error('timed out');
  }
}

/* ------------------------------------------------------------------- clear */

describe('clearing', () => {
  const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory()).map(e => path.relative(data, path.join(e.parentPath, e.name))).sort();

  it('empties the kept image versions and tells their module', async () => {
    const told: string[] = [];
    put('versions/a.png', 1000); put('versions/index.jsonl', 10); put('uploads/2026-11-22/x', 5); put('cache/thumbs/ab/x.webp', 5);
    const s = make({ cleared: what => told.push(`${what}: ${fs.readdirSync(path.join(data, 'versions')).length}`) });
    expect((await s.info()).storage.versions).toBe(1010);
    const i = await s.clear('versions');
    expect([i.storage.versions, i.storage.uploads, i.storage.thumbs]).toEqual([0, 5, 5]); // measured again at once
    expect(told).toEqual(['versions: 0']);
  });

  it('empties the thumbnails and leaves their folders, which something may be about to write into', async () => {
    put('cache/thumbs/ab/x.webp'); put('cache/thumbs/cd/y.webp'); put('cache/other'); put('versions/a.png');
    put('cache/thumbs/ab/z.webp.1234abcd.tmp'); put('cache/thumbs/ab/old.webp.1234abcd.tmp', 1, Date.now() - 2 * HOUR);
    await make().clear('thumbs');
    expect(tree(data)).toEqual(['cache/other', 'cache/thumbs/ab/z.webp.1234abcd.tmp', 'versions/a.png']); // one is being written
    expect(fs.existsSync(path.join(data, 'cache/thumbs/cd'))).toBe(true);
  });

  it('never takes an upload younger than an hour', async () => {
    const t = Date.now();
    put('uploads/2026-11-22/new', 1, t); put('uploads/2026-11-22/59min', 1, t - HOUR + 60_000); put('uploads/2026-11-22/61min', 1, t - HOUR - 60_000);
    put('uploads/2026-11-21/old', 1, t - 30 * HOUR); put('uploads/2026-11-22/.x.part', 1, t); put('uploads/2026-11-22/from-the-future', 1, t + 5 * HOUR);
    const i = await make().clear('uploads');
    expect(tree(data)).toEqual(['uploads/2026-11-22/.x.part', 'uploads/2026-11-22/59min', 'uploads/2026-11-22/from-the-future', 'uploads/2026-11-22/new']);
    expect(i.storage.uploads).toBe(4);
  });

  it('does not follow links, neither those inside nor one in place of the folder', async () => {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(path.join(outside, 'thumbs'), { recursive: true });
    for (const f of ['a', 'thumbs/b']) { fs.writeFileSync(path.join(outside, f), 'precious'); fs.utimesSync(path.join(outside, f), 1, 1); }
    put('versions/mine');
    fs.symlinkSync(outside, path.join(data, 'versions/dir'));
    fs.symlinkSync(path.join(outside, 'a'), path.join(data, 'versions/file'));
    fs.linkSync(path.join(outside, 'a'), path.join(data, 'versions/hard')); // only a second name of it, which goes
    fs.symlinkSync(outside, path.join(data, 'uploads'));
    fs.symlinkSync(outside, path.join(data, 'cache'));
    const s = make();
    await s.clear('versions');
    expect(fs.readdirSync(path.join(data, 'versions')).sort()).toEqual(['dir', 'file']);
    for (const what of ['uploads', 'thumbs'] as const) expect(await caught(() => s.clear(what))).toMatchObject({ status: 409, code: 'linked' });
    expect([fs.readFileSync(path.join(outside, 'a'), 'utf8'), fs.readFileSync(path.join(outside, 'thumbs/b'), 'utf8')]).toEqual(['precious', 'precious']);
  });

  it('is fine with nothing to clear', async () => {
    for (const what of ['versions', 'thumbs', 'uploads'] as const) expect((await make().clear(what)).storage.total).toBe(0);
  });

  it('works when the data directory itself is reached through a link', async () => {
    const link = path.join(dir, 'data-link');
    fs.symlinkSync(data, link);
    put('versions/a.png');
    await make({}, { config: config({ dataDir: link }) }).clear('versions');
    expect(fs.readdirSync(path.join(data, 'versions'))).toEqual([]);
  });

  it.skipIf(asRoot)('says when something could not be deleted, and still deletes the rest', async () => {
    put('versions/locked/a'); put('versions/b');
    const told: string[] = [];
    fs.chmodSync(path.join(data, 'versions/locked'), 0o500);
    expect(await caught(() => make({ cleared: w => told.push(w) }).clear('versions'))).toMatchObject({ status: 500, code: 'not-cleared', message: '1 file could not be deleted.' });
    fs.chmodSync(path.join(data, 'versions/locked'), 0o700);
    expect([tree(data), told]).toEqual([['versions/locked/a'], ['versions']]);
  });

  it('survives a module that fails to forget', async () => {
    put('versions/a');
    const { log, lines } = recorder();
    await make({ cleared: () => { throw new Error('boom'); } }, { log }).clear('versions');
    expect(lines.some(l => l.includes('its module failed'))).toBe(true);
  });
});

/* ----------------------------------------------------------------- restart */

describe('restarting', () => {
  const ready = (o: SettingsHooks = {}): { s: SettingsModule; codes: number[] } => {
    const codes: number[] = [];
    return { codes, s: make({ underLauncher: () => true, exit: c => codes.push(c), startedAt: Date.now() - 10 * HOUR, tuning: { leaveMs: 40 }, ...o }) };
  };

  it('leaves with the code that makes the launcher start the same release again', async () => {
    const { s, codes } = ready();
    const leave = s.restart();
    expect(codes).toEqual([]); // the answer goes first
    leave(); leave();
    await new Promise(r => setTimeout(r, 80));
    expect(codes).toEqual([75]);
    expect(await caught(() => s.restart())).toMatchObject({ status: 409, code: 'restarting' });
  });

  it('leaves by itself when nobody says that the answer is out', async () => {
    const { s, codes } = ready();
    s.restart();
    await until(() => codes.length === 1);
  });

  it('is refused without a launcher, in plain words', async () => {
    const { s, codes } = ready({ underLauncher: () => false });
    expect(await caught(() => s.restart())).toMatchObject({ status: 409, code: 'no-launcher', message: expect.stringContaining('not started by its launcher') });
    for (const env of [{}, { DECK_LAUNCHER: '' }, { DECK_LAUNCHER: '1' }, { DECK_LAUNCHER: 'x' }, { DECK_LAUNCHER: String(process.pid) }]) { // inherited from somewhere, or a launcher that is gone
      const t = make({ env, exit: c => codes.push(c) });
      expect((await t.info()).about.launcher).toBe(false);
      expect(await caught(() => t.restart())).toMatchObject({ code: 'no-launcher' });
    }
    expect((await make({ env: { DECK_LAUNCHER: String(process.ppid) } }).info()).about.launcher).toBe(true);
    expect(codes).toEqual([]);
  });

  it('is refused while a message is being sent, a file is being uploaded or something else is under way', async () => {
    let sending = true, uploading = true, other: string | false = 'a session is being started';
    const { s, codes } = ready({ busy: () => other });
    s.connect({ live: { busy: () => sending } as never, uploads: { busy: () => uploading } as never });
    const why = async (): Promise<string> => { const e = await caught(() => s.restart()); expect([e?.status, e?.code]).toEqual([409, 'busy']); return e.message; };
    expect(await why()).toContain('a message is being sent');
    sending = false;
    expect(await why()).toContain('a file is being uploaded');
    uploading = false;
    expect(await why()).toContain('a session is being started');
    other = false;
    s.restart()();
    expect(codes).toEqual([75]);
  });

  it('is refused when an update is about to restart it into something else', async () => {
    const u = fakeUpdate(), { s } = ready();
    s.connect({ update: u });
    u.patch({ status: 'restarting' });
    expect(await caught(() => s.restart())).toMatchObject({ code: 'updating' });
    u.patch({ status: 'idle' });
    put('next', 'a'.repeat(40));
    expect(await caught(() => s.restart())).toMatchObject({ code: 'updating' });
    fs.rmSync(path.join(data, 'next'));
    s.restart()();
  });

  it('is refused right after a start, longer while the launcher still watches a new release', async () => {
    let t = 1_000_000;
    const at = (o: SettingsHooks = {}): Promise<any> => caught(() => ready({ now: () => t, startedAt: 1_000_000, ...o }).s.restart());
    t += 4000;
    expect(await at()).toMatchObject({ status: 409, code: 'just-started', message: expect.stringContaining('6 s') });
    t += 6000;
    expect(await at()).toBeUndefined();
    put('trial.json', '{}');
    expect(await at()).toMatchObject({ code: 'just-started', message: expect.stringContaining('50 s') });
    t += 50_000;
    expect(await at()).toBeUndefined();
  });

  it('really ends a process with code 75, through the orderly way out', async () => {
    const entry = path.join(dir, 'child.ts');
    fs.writeFileSync(entry, `
      import { createSettings } from ${JSON.stringify(path.join(ROOT, 'server/settings.ts'))};
      import { silentLog } from ${JSON.stringify(path.join(ROOT, 'server/log.ts'))};
      process.on('SIGTERM', () => { console.log('orderly'); process.exit(Number(process.exitCode ?? 0)); });
      setInterval(() => {}, 1000);
      const s = createSettings({ dataDir: ${JSON.stringify(data)}, configDir: ${JSON.stringify(conf)}, hostName: 'x', allowedHosts: [], bind: '127.0.0.1', token: 'x' }, silentLog, { startedAt: 0 });
      s.restart()();
    `);
    const child = spawn(process.execPath, ['--import', 'tsx', entry], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: dir, DECK_LAUNCHER: String(process.pid) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const code = await new Promise(r => child.once('close', r));
    expect([code, out.trim()]).toEqual([75, 'orderly']);
  });
});

/* ------------------------------------------------------------------- token */

/** A browser's request. Not from this machine, so that cookies are the ordinary kind. */
const req = (headers: IncomingHttpHeaders = {}, remoteAddress = '10.0.0.9'): IncomingMessage => ({ headers: { host: 'mac.local:7433', ...headers }, socket: { remoteAddress, localAddress: '10.0.0.1' } }) as unknown as IncomingMessage;
const cookieOf = (setCookie: string): string => setCookie.split(';')[0]!;

/** What auth.ts does with the hook: here a new one made from the same files and config, as after a restart. So the files must be right as well. */
function holder(c: Config, log: Log): TokenHolder & { auth: () => Auth; over: (string | undefined)[] } {
  let a = createAuth(c, log, { delayMs: 0 });
  const over: (string | undefined)[] = [];
  return {
    auth: () => a, over,
    identify: r => a.identify(r),
    replace(r, who, secrets) {
      expect(fs.readFileSync(path.join(conf, 'cookie.key'), 'utf8').trim()).toBe(secrets.cookieKey);
      expect(fs.readFileSync(path.join(conf, 'token'), 'utf8').trim()).toBe(secrets.token);
      c.token = secrets.token;
      a = createAuth(c, log, { delayMs: 0 });
      over.push(who.session);
      return a.renew(r, { ...who, issuedAt: 0 })!;
    },
  };
}

describe('replacing the token', () => {
  let c: Config, lines: string[], log: Log;
  beforeEach(() => {
    fs.writeFileSync(path.join(conf, 'token'), `${TOKEN}\n`, { mode: 0o600 });
    c = config();
    ({ log, lines } = recorder());
  });
  const start = (o: SettingsHooks = {}): { s: SettingsModule; h: ReturnType<typeof holder> } => {
    const h = holder(c, log);
    return { h, s: make({ auth: h, ...o }, { config: c, log }) };
  };
  const signIn = async (h: ReturnType<typeof holder>): Promise<string> => cookieOf(await h.auth().login(req(), c.token));
  const secretsOf = (): string[] => ['token', 'cookie.key'].map(f => fs.readFileSync(path.join(conf, f), 'utf8').trim());

  it('signs every other browser and every bearer out, and the caller back in', async () => {
    const { s, h } = start(), mine = await signIn(h), other = await signIn(h), [oldToken, oldKey] = secretsOf() as [string, string];
    const session = (h.identify(req({ cookie: mine })) as Identity).session;
    const r = await s.rotate(req({ cookie: mine }));
    const [token, key] = secretsOf() as [string, string];
    expect(r.token).toBe(token);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(key).toMatch(/^[\w-]{43}$/);
    expect(new Set([token, key, oldToken, oldKey]).size).toBe(4);
    expect(['token', 'cookie.key'].map(f => modeOf(path.join(conf, f)))).toEqual([0o600, 0o600]);
    expect(fs.readdirSync(conf).sort()).toEqual(['cookie.key', 'token']);

    expect(h.identify(req({ cookie: cookieOf(r.cookie) }))).toMatchObject({ via: 'cookie', session }); // the same browser still, so its sockets may stay
    expect(h.over).toEqual([session]);
    expect(r.cookie).toMatch(/HttpOnly; SameSite=Strict; Max-Age=\d{6,}/);
    for (const old of [mine, other]) expect(h.identify(req({ cookie: old }))).toBeNull();
    expect(h.identify(req({ authorization: `Bearer ${oldToken}` }))).toBeNull();
    expect(h.identify(req({ authorization: `Bearer ${token}` }))).toEqual({ via: 'bearer' });
    expect(await caught(() => h.auth().login(req(), oldToken))).toMatchObject({ status: 401 });
    await h.auth().login(req(), token);

    const again = createAuth({ ...c, token }, silentLog); // and after a restart
    expect(again.identify(req({ cookie: cookieOf(r.cookie) }))).not.toBeNull();
    expect(again.identify(req({ cookie: other }))).toBeNull();
  });

  it('needs both files replaced: an old cookie is not good again when someone puts the old token back', async () => {
    const { s, h } = start(), mine = await signIn(h);
    await s.rotate(req({ cookie: mine }));
    fs.writeFileSync(path.join(conf, 'token'), TOKEN);
    expect(createAuth({ ...c, token: TOKEN }, silentLog).identify(req({ cookie: mine }))).toBeNull();
  });

  it('is refused through another deck, and says why', async () => {
    const { s, h } = start(), mine = await signIn(h);
    const proxied = forwardHeaders(req({ cookie: mine }), TOKEN) as IncomingHttpHeaders; // what a hub makes of the browser's request
    expect(proxied).toMatchObject({ authorization: `Bearer ${TOKEN}`, [HOP_HEADER]: '1' });
    for (const headers of [proxied, { authorization: `Bearer ${TOKEN}` }, { cookie: mine, authorization: `Bearer ${TOKEN}` }, { cookie: mine, authorization: 'Basic x' }, { cookie: mine, [HOP_HEADER]: '1' }, {}, { cookie: `${mine}x` }]) {
      expect(await caught(() => s.rotate(req(headers)))).toMatchObject({ status: 403, code: 'not-direct', message: expect.stringMatching(/through another one.*cut that connection.*own address/) });
    }
    expect(secretsOf()[0]).toBe(TOKEN);
    await s.rotate(req({ cookie: mine }));
  });

  it('is refused when the token comes from the environment', async () => {
    for (const o of [{ tokenFromEnv: true }, { env: { DECK_TOKEN: TOKEN } }]) {
      const { s, h } = start(o);
      expect(await caught(async () => s.rotate(req({ cookie: await signIn(h) })))).toMatchObject({ status: 409, code: 'locked', message: expect.stringContaining('DECK_TOKEN') });
    }
    expect(secretsOf()[0]).toBe(TOKEN);
  });

  it('is refused when the file is not where the token came from', async () => {
    for (const arrange of [() => fs.writeFileSync(path.join(conf, 'token'), 'another-token-0123456789'), () => fs.rmSync(path.join(conf, 'token')), () => { fs.writeFileSync(path.join(dir, 't'), TOKEN); fs.symlinkSync(path.join(dir, 't'), path.join(conf, 'token')); }]) {
      const { s, h } = start(), mine = await signIn(h);
      arrange();
      expect(await caught(() => s.rotate(req({ cookie: mine })))).toMatchObject({ status: 409, code: 'locked' });
    }
    expect(fs.readFileSync(path.join(dir, 't'), 'utf8')).toBe(TOKEN);
  });

  it('is limited, and one at a time', async () => {
    let t = 1_000_000_000_000;
    const { s, h } = start({ now: () => t });
    let mine = await signIn(h);
    const both = await Promise.all([s.rotate(req({ cookie: mine })), caught(() => s.rotate(req({ cookie: mine })))]);
    expect(both[1]).toMatchObject({ status: 409, code: 'busy' });
    mine = cookieOf(both[0].cookie);
    for (let i = 0; i < 2; i++) mine = cookieOf((await s.rotate(req({ cookie: mine }))).cookie);
    const before = secretsOf();
    expect(await caught(() => s.rotate(req({ cookie: mine })))).toMatchObject({ status: 429, retryAfterSec: 3600 });
    expect(secretsOf()).toEqual(before);
    t += HOUR;
    await s.rotate(req({ cookie: mine }));
  });

  it.skipIf(asRoot)('leaves everything as it was when the new one cannot be saved', async () => {
    const { s, h } = start(), mine = await signIn(h), before = secretsOf();
    fs.chmodSync(conf, 0o500);
    expect(await caught(() => s.rotate(req({ cookie: mine })))).toMatchObject({ status: 500, code: 'not-saved', message: expect.stringContaining('old one still counts') });
    fs.chmodSync(conf, 0o700);
    expect([secretsOf(), h.over, c.token, fs.readdirSync(conf).sort()]).toEqual([before, [], TOKEN, ['cookie.key', 'token']]);
    expect(h.identify(req({ cookie: mine }))).not.toBeNull();
    await s.rotate(req({ cookie: mine }));
  });

  it('keeps the old one when only half of it could be saved', async () => {
    const { s, h } = start(), mine = await signIn(h), rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { if (path.basename(String(b)) === 'token') throw Object.assign(new Error('x'), { code: 'EIO' }); rename(a, b); });
    try { expect(await caught(() => s.rotate(req({ cookie: mine })))).toMatchObject({ status: 500, code: 'not-saved', message: expect.stringContaining('EIO') }); } finally { spy.mockRestore(); }
    expect([secretsOf()[0], c.token, h.over, fs.readdirSync(conf).sort()]).toEqual([TOKEN, TOKEN, [], ['cookie.key', 'token']]);
    expect(h.identify(req({ cookie: mine }))).not.toBeNull();
    await createAuth(c, silentLog, { delayMs: 0 }).login(req(), TOKEN); // and after a restart
    await s.rotate(req({ cookie: mine }));
  });

  it('is not there without the hook from auth', async () => {
    expect(await caught(() => make({}, { config: c }).rotate(req({ cookie: 'x' })))).toMatchObject({ status: 501, code: 'unavailable' });
  });

  it('never shows up in the log, and neither does anything else that is secret', async () => {
    const { s, h } = start({ env: { DECK_REMOTE: 'https://ada:hunter2secret@git.example/x.git?token=abc123secret' } }), old = secretsOf(), mine = await signIn(h);
    const r = await s.rotate(req({ cookie: mine }));
    await caught(() => s.rotate(req({ authorization: `Bearer ${r.token}` })));
    await caught(() => h.auth().login(req(), TOKEN));
    await s.set({ name: 'A name', allowedHosts: ['deck.example'] });
    if (!asRoot) { fs.chmodSync(conf, 0o500); await caught(() => s.rotate(req({ cookie: cookieOf(r.cookie) }))); await caught(() => s.set({ name: 'B' })); fs.chmodSync(conf, 0o700); }
    const i = await s.info(), all = lines.join('\n');
    expect(all).toContain('the sign-in token was replaced');
    for (const secret of [...old, ...secretsOf(), r.cookie, cookieOf(r.cookie).split('=')[1]!, mine, 'hunter2secret', 'abc123secret']) {
      expect(all).not.toContain(secret);
      expect(JSON.stringify(i)).not.toContain(secret);
    }
    expect(i.about.remote).toBe('https://git.example/x.git');
  });
});

it('the hub a server joined is told as it is now, and nothing is told of a server that joined none', async () => {
  let hub: NodeInfo['about']['hub'] = { url: 'https://hub.example', status: 'connecting', error: 'The hub is not running.' };
  const s = make({ hub: () => hub });
  expect((await s.info()).about.hub).toEqual(hub);
  hub = { url: 'https://hub.example', status: 'online' };
  expect((await s.info()).about.hub).toEqual(hub);
  hub = undefined;
  expect('hub' in (await s.info()).about).toBe(false);
});

describe('the remote, as it is shown', () => {
  it.each([
    ['git@git.example.net:ada/deck.git', 'git@git.example.net:ada/deck.git'], ['/srv/git/x.git', '/srv/git/x.git'], ['', undefined], ['a\nb', undefined],
    ['https://git.example/a/b.git', 'https://git.example/a/b.git'], ['https://u:p@git.example/a', 'https://git.example/a'], ['https://tokenonly@git.example/a?x=y#z', 'https://git.example/a'],
    ['https://u:p/w@git.example/a', 'https://'], ['ssh://git@git.example:2222/a', 'ssh://git@git.example:2222/a'], ['ssh://u:p@git.example/a', 'ssh://git.example/a'], ['https://u:p@ bad host/a', 'https://'],
  ])('%s', (raw, shown) => { expect(plainRemote(raw)).toBe(shown); });
});

/* ------------------------------------------------------------------ routes */

describe('the routes', () => {
  let server: Server, port: number, s: SettingsModule, codes: number[], sending: boolean;
  let cfg: Config;
  type Answer = { status: number; json: any; headers: IncomingHttpHeaders };
  const call = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const r = request({ host: '127.0.0.1', port, method, path: `/api/h/here/${p}`, agent: false, headers: { ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }), ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => { const t = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode!, json: t ? JSON.parse(t) : undefined, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(text);
  });
  beforeEach(async () => {
    codes = []; sending = false;
    fs.writeFileSync(path.join(conf, 'token'), TOKEN, { mode: 0o600 });
    cfg = config();
    const auth = holder(cfg, silentLog);
    s = make({ auth, exit: code => codes.push(code), underLauncher: () => true, startedAt: 0 }, { config: cfg });
    const router = createRouter(silentLog);
    registerSettings(router, { settings: s, live: { busy: () => sending } as never, uploads: { busy: () => false } as never, host: { info: () => ({ id: 'here', name: 'x', status: 'online', cliVersion: '2.1.0' }) } as never, update: fakeUpdate() });
    server = createServer((rq, rs) => { const url = new URL(`http://x${rq.url}`); void router.dispatch(rq, rs, url, url.pathname.replace('/api/h/here/', '')); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => { server.close(); server.closeAllConnections(); });

  it('tell all there is to know about the server', async () => {
    put('versions/a', 10); put('remote', 'git@git.example:x.git\n');
    const { status, json } = await call('GET', 'settings') as { status: number; json: NodeInfo };
    expect(status).toBe(200);
    expect(json.about).toEqual({
      hostId: 'here', build: { sha: 'abc', builtAt: 1, client: 'c1', protocol: 1 }, bind: ['127.0.0.1', '100.64.1.2'], port: 7433, dataDir: data, configDir: conf, claudeDir: path.join(dir, '.claude'), claudeBin: 'claude',
      cliVersion: '2.1.0', node: process.version, platform: process.platform, pid: process.pid, startedAt: 0, remote: 'git@git.example:x.git', launcher: true,
    });
    expect(json).toMatchObject({ storage: { versions: 10 }, locked: [], restartNeeded: [], settings: { name: 'Mac' }, defaults: { name: 'Mac' } });
    expect(JSON.stringify(json)).not.toContain(TOKEN);
  });

  it('change settings, and name the field that is wrong', async () => {
    expect((await call('POST', 'settings', { name: 'Desk' })).json.settings.name).toBe('Desk');
    const bad = await call('POST', 'settings', { name: 'X', uploadsDays: 0 });
    expect([bad.status, bad.json]).toEqual([400, { error: 'invalid', message: 'Use a whole number of days from 1 to 365.', field: 'uploadsDays' }]);
    expect((await call('GET', 'settings')).json.settings.name).toBe('Desk');
    expect((await call('POST', 'settings', { spawn: { model: '-x', worktree: false } })).json).toMatchObject({ error: 'invalid', field: 'spawn.model' });
    for (const b of ['{', '[]', 'null', '7']) expect((await call('POST', 'settings', b)).status).toBe(400);
    expect((await call('POST', 'settings', { name: 'x'.repeat(70_000) })).status).toBe(413);
    expect((await call('PUT', 'settings', {})).status).toBe(405);
  });

  it('keep the name a request came under', async () => {
    await call('POST', 'settings', { allowedHosts: ['deck.example'] });
    const r = await call('POST', 'settings', { allowedHosts: [] }, { host: 'deck.example:7433' });
    expect([r.status, r.json.field]).toEqual([400, 'allowedHosts']);
  });

  it('clear what can be cleared', async () => {
    put('versions/a', 10);
    expect((await call('POST', 'settings/clear', { what: 'versions' })).json.storage.versions).toBe(0);
    for (const b of [{}, { what: 'releases' }, { what: '../..' }, { what: ['versions'] }, null]) expect((await call('POST', 'settings/clear', b)).status).toBe(400);
  });

  it('answer before they restart, and not at all while a message is being sent', async () => {
    sending = true;
    const no = await call('POST', 'restart', {});
    expect([no.status, no.json.error, codes]).toEqual([409, 'busy', []]);
    sending = false;
    const yes = await call('POST', 'restart');
    expect([yes.status, yes.json]).toEqual([200, { ok: true }]);
    await until(() => codes.length);
    expect(codes).toEqual([75]);
    expect((await call('POST', 'restart')).json.error).toBe('restarting');
  });

  it('replace the token once for a browser, never for a bearer', async () => {
    const auth = createAuth(cfg, silentLog), cookie = cookieOf(await auth.login(req({}, '127.0.0.1'), TOKEN));
    const no = await call('POST', 'token/rotate', {}, { authorization: `Bearer ${TOKEN}` });
    expect([no.status, no.json.error, no.headers['set-cookie']]).toEqual([403, 'not-direct', undefined]);
    const yes = await call('POST', 'token/rotate', {}, { cookie });
    expect([yes.status, yes.json.ok, yes.headers['cache-control']]).toEqual([200, true, 'no-store']);
    expect(yes.json.token).toBe(fs.readFileSync(path.join(conf, 'token'), 'utf8').trim());
    expect(yes.headers['set-cookie']).toHaveLength(1);
    expect((await call('POST', 'token/rotate', {}, { cookie })).status).toBe(403); // that cookie is over
    const again = await call('POST', 'token/rotate', {}, { cookie: cookieOf(yes.headers['set-cookie']![0]!) });
    expect(again.status).toBe(200);
    expect(again.json.token).not.toBe(yes.json.token);
    const third = await call('POST', 'token/rotate', {}, { cookie: cookieOf(again.headers['set-cookie']![0]!) });
    const late = await call('POST', 'token/rotate', {}, { cookie: cookieOf(third.headers['set-cookie']![0]!) });
    expect([late.status, Number(late.headers['retry-after']) > 3000]).toEqual([429, true]);
  });

  it('turn unexpected errors into the usual answer', async () => {
    const e = await caught(() => { throw new HttpError(400, 'x', 'y'); });
    expect(e.code).toBe('x');
    fs.rmSync(conf, { recursive: true });
    const r = await call('POST', 'settings', { name: 'Z' });
    expect([r.status, r.json.error]).toEqual([500, 'not-saved']);
    fs.mkdirSync(conf);
  });
});
