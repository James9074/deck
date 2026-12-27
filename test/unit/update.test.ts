// The updater against a real git remote in a temp dir, with tiny fake projects whose build and smoke scripts do as they are told.
// The last part runs it inside a fake server under the real launcher.

import { execFile as execFileCb, execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build as esbuild } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pidAlive } from '../../server/alive.ts';
import { readBuild } from '../../server/build.ts';
import { HttpError } from '../../server/services.ts';
import type { Ctx, Handler, Log, Services, UpdateService } from '../../server/services.ts';
import { createUpdate, gitEnv, redact, registerUpdate, tellingLine, toolEnv, usableRemote } from '../../server/update.ts';
import type { UpdateTuning } from '../../server/update.ts';
import { PROTOCOL } from '../../shared/types.ts';
import type { UpdateState } from '../../shared/types.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // git, node and builds are real processes, and the machine may be busy

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const made: string[] = [], procs = new Set<ChildProcess>(), services: UpdateService[] = [];
/** A test that failed half way leaves its launcher to be killed, and what that had started with it. Only processes run from `dir`. */
function reap(dir: string): void {
  const seen = new Set<number>();
  try { const s = JSON.parse(fs.readFileSync(path.join(dir, 'd/launcher.json'), 'utf8')) as { server?: { pid: number }; ptyd?: { pid: number } }; for (const x of [s.server?.pid, s.ptyd?.pid]) if (x) seen.add(x); } catch { /* none */ }
  for (const f of ['runs.log', 'ptyd.log']) try { for (const m of fs.readFileSync(path.join(dir, 'd', f), 'utf8').matchAll(/\b(\d+)$/gm)) seen.add(Number(m[1])); } catch { /* none */ }
  for (const pid of seen) if (spawnSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.includes(dir)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}

afterAll(() => {
  for (const s of services) s.stop();
  for (const p of procs) try { p.kill('SIGKILL'); } catch { /* gone */ }
  for (const d of made) reap(d);
  for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const tmp = (): string => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'chu-')); made.push(d); return d; };
const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until<T>(what: string | (() => string), f: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    let v: T | undefined;
    try { v = await f(); } catch { v = undefined; }
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === 'string' ? what : what()}`);
    await sleep(15);
  }
}
const freePort = (): Promise<number> => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });
const alive = pidAlive;

// What esbuild and build.mjs print for a comma left out: the source line, whatever it says.
const TYPO = `\u2718 [ERROR] Expected "]" but found "'disk-full'"\n\n    server/router.ts:82:67:\n      82 \u2502 ...a folder.'], ENOSPC: [507 'disk-full', 'No space left on device.'], EDQUOT: [507, 'disk-full'\n\nerror: server/router.ts:82: Expected "]" but found "'disk-full'"`;

// Behaves as the file "mode" in the commit says. Every run is noted next to the repository, outside any release.
const BUILD = `
import fs from 'node:fs'; import path from 'node:path';
const sha = process.argv[process.argv.indexOf('--sha') + 1], mode = fs.readFileSync('mode', 'utf8').trim(), notes = path.join(process.env.HOME, 'builds.log');
fs.appendFileSync(notes, sha + '\\n');
if (!process.argv.includes('--release')) throw new Error('not a release build');
if (mode === 'fail') { console.log('[step] client'); console.error('src/x.ts:3: error TS2304: Cannot find name "nope".'); process.exit(1); }
if (mode === 'network') { console.error('npm error code ENOTFOUND\\nnpm error syscall getaddrinfo\\nnpm error network request to https://registry.example/x failed, reason: getaddrinfo ENOTFOUND registry.example\\nerror: npm ci failed'); process.exit(69); }
if (mode === 'full') { console.error('Error: ENOSPC: no space left on device, write'); process.exit(74); }
if (mode === 'quotes') { console.error(${JSON.stringify(TYPO)}); process.exit(1); }
if (mode === 'crowded') { const f = path.join(process.env.HOME, 'crowded'); fs.writeFileSync(f, '1'); await new Promise(r => setTimeout(r, 400)); fs.rmSync(f); console.error('ld: write failed'); process.exit(1); }
if (mode === 'hang') { fs.writeFileSync(path.join(process.env.HOME, 'hang.pid'), String(process.pid)); await new Promise(r => setTimeout(r, 60000)); }
if (mode === 'slow') { fs.writeFileSync(path.join(process.env.HOME, 'slow'), '1'); for (let i = 0; i < 600 && !fs.existsSync(path.join(process.env.HOME, 'go')); i++) await new Promise(r => setTimeout(r, 15)); }
fs.mkdirSync('dist/server', { recursive: true });
fs.mkdirSync('dist/client/assets', { recursive: true });
if (mode !== 'empty') fs.writeFileSync('dist/server/main.js', fs.existsSync('main.js') ? fs.readFileSync('main.js') : '// server');
if (fs.existsSync('ptyd.js')) fs.copyFileSync('ptyd.js', 'dist/server/ptyd.js');
fs.writeFileSync('dist/server/package.json', '{"type":"module"}');
fs.writeFileSync('dist/client/assets/app-' + sha.slice(0, 8) + '.js', 'console.log(1)');
fs.writeFileSync('dist/client/assets/app-' + sha.slice(0, 8) + '.js.map', '{}');
fs.writeFileSync('dist/env.json', JSON.stringify(process.env));
fs.writeFileSync('dist/build.json', JSON.stringify({ sha, builtAt: Date.now(), client: 'c1', protocol: 1 }));
`;
const SMOKE = `
import fs from 'node:fs';
if (fs.readFileSync('mode', 'utf8').trim() === 'smoke') { console.error('error: the server ended (code 1): Error: boom'); process.exit(1); }
`;

const gitTestEnv = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

const execFile = promisify(execFileCb);
async function git(cwd: string, ...a: string[]): Promise<string> {
  return (await execFile('git', a, { cwd, encoding: 'utf8', env: { ...gitTestEnv, HOME: cwd } })).stdout.trim();
}

// One repository made once and copied for every test. It is both where commits are made and the remote they are fetched from.
let template = '';
async function makeTemplate(): Promise<void> {
  template = tmp();
  fs.mkdirSync(path.join(template, 'scripts'));
  fs.writeFileSync(path.join(template, 'scripts/build.mjs'), BUILD);
  fs.writeFileSync(path.join(template, 'scripts/smoke.mjs'), SMOKE);
  for (const f of ['mode', 'n']) fs.writeFileSync(path.join(template, f), '');
  await git(template, 'init', '-q', '-b', 'main');
  await git(template, 'add', '-A');
  await git(template, 'commit', '-q', '-m', 'start');
}

class Rig {
  dir = tmp(); data = path.join(this.dir, 'd'); remote = path.join(this.dir, 'work');
  exits: number[] = []; log: string[] = []; states: UpdateState[] = [];
  constructor() {
    fs.mkdirSync(this.data, { recursive: true });
    fs.cpSync(template, this.remote, { recursive: true });
  }
  git(...a: string[]): Promise<string> { return git(this.remote, ...a); }
  async commit(mode: string, subject = `make it ${mode}`): Promise<string> {
    fs.writeFileSync(path.join(this.remote, 'mode'), mode);
    fs.appendFileSync(path.join(this.remote, 'n'), 'x');
    await this.git('commit', '-q', '-a', '-m', subject);
    return fs.readFileSync(path.join(this.remote, '.git/refs/heads/main'), 'utf8').trim();
  }
  builds(): string[] { try { return fs.readFileSync(path.join(this.dir, 'builds.log'), 'utf8').trim().split('\n'); } catch { return []; } }
  at(...p: string[]): string { return path.join(this.data, ...p); }
  text(...p: string[]): string { try { return fs.readFileSync(this.at(...p), 'utf8').trim(); } catch { return ''; } }
  releases(): string[] { try { return fs.readdirSync(this.at('releases')).filter(n => !n.startsWith('_')).sort(); } catch { return []; } }
  /** A directory that looks like a finished release. */
  fake(sha: string, ageMs = 0): void {
    const d = this.at('releases', sha, 'dist');
    fs.mkdirSync(path.join(d, 'server'), { recursive: true });
    fs.writeFileSync(path.join(d, 'server/main.js'), '');
    fs.writeFileSync(path.join(d, 'build.json'), JSON.stringify({ sha }));
    fs.utimesSync(path.join(d, 'build.json'), (Date.now() - ageMs) / 1000, (Date.now() - ageMs) / 1000);
  }
  service(current: string, o: { env?: NodeJS.ProcessEnv; tuning?: Partial<UpdateTuning>; busy?: () => unknown; dev?: boolean; start?: boolean; root?: string } = {}): UpdateService {
    const log: Log = { info: m => { this.log.push(m); }, warn: (m, x) => { this.log.push(`warn ${m} ${String(x ?? '')}`); }, error: (m, x) => { this.log.push(`error ${m} ${String(x ?? '')}`); } };
    const s = createUpdate(
      { dataDir: this.data, build: { sha: current, builtAt: 1, client: 'c0', protocol: PROTOCOL, ...(o.dev ? { dev: true } : {}) } }, log, o.busy ?? (() => false),
      {
        exit: c => { this.exits.push(c); }, root: o.root ?? path.join(this.dir, 'no-root'),
        env: { HOME: this.dir, PATH: process.env.PATH, DECK_LAUNCHER: '1', DECK_REMOTE: this.remote, DECK_TOKEN: 'very-secret', ...o.env },
        tuning: { pollMs: 3600_000, firstCheckMs: 3600_000, busyPollMs: 10, busyMaxMs: 5000, freeBytes: async () => 1e12, ...o.tuning },
      },
    );
    services.push(s);
    s.onChange(x => { this.states.push(x); });
    if (o.start !== false) s.start();
    return s;
  }
  /** Until nothing is going on any more. */
  async settled(s: UpdateService): Promise<UpdateState> {
    await until(() => `the updater to settle, it is ${JSON.stringify(s.state())}\n${this.log.join('\n')}`, () => {
      const st = s.state();
      return this.exits.length > 0 || !(['checking', 'building', 'restarting'].includes(st.status) || (st.status === 'ready' && st.auto && !st.blockedBy));
    });
    await sleep(20);
    return s.state();
  }
  async check(s: UpdateService): Promise<UpdateState> { await s.act('check'); return this.settled(s); }
  seen(): string[] { return this.states.map(x => x.status).filter((x, i, a) => x !== a[i - 1]); }
}

beforeAll(makeTemplate);

/* ---------------------------------------------------------------- basics */

describe('availability', () => {
  it('is unavailable outside a release, without the launcher, without a remote, or when turned off', () => {
    const r = new Rig();
    const state = (o: Parameters<Rig['service']>[1]): UpdateState => r.service('x'.repeat(40), o).state();
    expect(state({ dev: true })).toMatchObject({ status: 'unavailable', error: expect.stringContaining('working copy') as string });
    expect(state({ env: { DECK_LAUNCHER: undefined } })).toMatchObject({ status: 'unavailable', error: expect.stringContaining('launcher') as string });
    expect(state({ env: { DECK_REMOTE: undefined } })).toMatchObject({ status: 'unavailable', error: expect.stringContaining('No remote') as string });
    expect(state({ env: { DECK_UPDATE: 'off' } }).status).toBe('unavailable');
    for (const bad of ['--upload-pack=touch x', 'ext::sh -c x', 'a\nb']) expect(state({ env: { DECK_REMOTE: bad } }).status).toBe('unavailable');
    expect(usableRemote('git@git.example:me/x.git')).toBe(true);
    expect(usableRemote('https://git.example/x.git')).toBe(true);
  });

  it('an unavailable updater never starts anything', async () => {
    const r = new Rig();
    await r.commit('ok');
    const s = r.service('x'.repeat(40), { dev: true });
    expect((await s.act('check')).status).toBe('unavailable');
    expect((await s.act('apply')).status).toBe('unavailable');
    await sleep(60);
    expect(r.builds()).toEqual([]);
    expect(fs.existsSync(r.at('repo'))).toBe(false);
    expect((await s.act('auto-off')).auto).toBe(false); // the choice is kept all the same
    expect(r.service('y'.repeat(40), { dev: true }).state().auto).toBe(false);
  });

  it('takes the remote from the install, or from the origin of the checkout it runs from', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    fs.writeFileSync(r.at('remote'), `${r.remote}\n`);
    expect((await r.check(r.service(a, { env: { DECK_REMOTE: undefined } }))).status).toBe('idle');
    fs.rmSync(r.at('remote'));
    await r.git('remote', 'add', 'origin', r.remote);
    const s = await r.check(r.service(a, { env: { DECK_REMOTE: undefined }, root: r.remote }));
    expect(s).toMatchObject({ status: 'idle', lastCheck: expect.any(Number) as number });
  });
});

describe.concurrent('a check', () => {
  it('finds nothing to do', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    const s = await r.check(r.service(a));
    expect(s).toMatchObject({ status: 'idle', auto: true, current: { sha: a } });
    expect(Date.now() - s.lastCheck!).toBeLessThan(10_000);
    expect(s.available).toBeUndefined();
    expect(s.error).toBeUndefined();
    expect(r.exits).toEqual([]);
  });

  it('happens by itself', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    r.service(a, { tuning: { firstCheckMs: 10 } });
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(b);
  });

  it('offline is said, not fatal, and goes away', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    fs.renameSync(r.remote, `${r.remote}.away`);
    const s = r.service(a);
    const off = await r.check(s);
    expect(off.status).toBe('idle');
    expect(off.error).toMatch(/^Cannot reach the remote: /);
    expect(off.lastCheck).toBeUndefined();
    fs.renameSync(`${r.remote}.away`, r.remote);
    expect(await r.check(s)).toMatchObject({ status: 'idle', lastCheck: expect.any(Number) as number });
    expect(s.state().error).toBeUndefined();
    const t = r.service(a, { env: { DECK_BRANCH: 'nope' } });
    expect((await r.check(t)).error).toBe('The remote has no branch nope');
  });

  it('never waits for anyone: no prompts, no terminal, no inherited git settings, and a hanging connection is cut', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    const ssh = path.join(r.dir, 'fake-ssh');
    fs.writeFileSync(ssh, `#!/bin/sh\nprintf '%s\\n' "$@" > ${r.dir}/ssh-args\nenv > ${r.dir}/ssh-env\n(echo x > /dev/tty) 2>/dev/null && echo tty > ${r.dir}/ssh-tty\nexec sleep 30\n`, { mode: 0o755 });
    const asked = path.join(r.dir, 'askpass');
    fs.writeFileSync(asked, `#!/bin/sh\ntouch ${r.dir}/asked\necho x\n`, { mode: 0o755 });
    const env = { DECK_REMOTE: 'git@git.invalid:me/x.git', DECK_GIT_SSH: ssh, GIT_ASKPASS: asked, SSH_ASKPASS: asked, GIT_DIR: '/nope', GIT_TRACE: '1', GIT_CONFIG_COUNT: '1' };
    const began = Date.now();
    const s = await r.check(r.service(a, { env, tuning: { lsRemoteMs: 3000 } }));
    expect(s.error).toBe('Cannot reach the remote: it took too long');
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(fs.readFileSync(path.join(r.dir, 'ssh-args'), 'utf8')).toContain('-oBatchMode=yes');
    const seen = fs.readFileSync(path.join(r.dir, 'ssh-env'), 'utf8');
    expect(seen).toContain('GIT_TERMINAL_PROMPT=0');
    expect(seen).not.toMatch(/very-secret|DECK|GIT_ASKPASS|SSH_ASKPASS=|GIT_TRACE|GIT_DIR=\/nope/);
    expect(fs.existsSync(path.join(r.dir, 'ssh-tty'))).toBe(false);

    // An https remote that wants a password.
    const server = http.createServer((_q, res) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); res.end(); });
    await new Promise<void>(ok => { server.listen(0, '127.0.0.1', ok); });
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/x.git`;
    const t = await r.check(r.service(a, { env: { ...env, DECK_REMOTE: url, DECK_GIT_SSH: undefined } }));
    expect(t.error).toMatch(/Cannot reach the remote: (?:could not read Username.*terminal prompts disabled|unable to get password from user)/);
    expect(fs.existsSync(path.join(r.dir, 'asked'))).toBe(false);
    server.close();
  });
});

/* ---------------------------------------------------------------- updating */

describe.concurrent('an update', () => {
  it('is built, smoke tested, announced and switched to', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('ok', 'in between');
    const b = await r.commit('ok', 'Faster lists \u001b[31m(#12)');
    const s = r.service(a);
    await s.act('check');
    await until('exit', () => r.exits.length);
    expect(r.exits).toEqual([75]);
    expect(r.text('next')).toBe(b);
    expect(r.releases()).toEqual([b]);
    expect(r.seen()).toEqual(['checking', 'building', 'ready', 'restarting']);
    expect(s.state().available).toMatchObject({ sha: b, commits: 2 });
    expect(s.state().available!.subject).toMatch(/^Faster lists .*\(#12\)$/);
    expect(s.state().available!.subject).not.toContain('\u001b');
    expect(Math.abs(Date.now() - s.state().available!.at)).toBeLessThan(60_000);
    expect(r.builds()).toEqual([b]); // only the newest, not the one in between

    const env = JSON.parse(fs.readFileSync(r.at('releases', b, 'dist/env.json'), 'utf8')) as Record<string, string>;
    expect(Object.values(env)).not.toContain('very-secret');
    expect(Object.keys(env).filter(k => /^(CLAUDE|GIT_)/.test(k))).toEqual([]);
    expect(env.PATH!.split(':')[0]).toBe(path.dirname(process.execPath));
    expect(fs.existsSync(r.at('update.lock'))).toBe(false);
    expect(fs.readFileSync(r.at('logs/update.log'), 'utf8')).toContain(`== `);
    // A tab that has not refreshed still finds its files, without their source maps.
    expect(fs.readdirSync(r.at('releases/_assets/dist/client/assets'))).toEqual([`app-${b.slice(0, 8)}.js`]);
  });

  it('waits for a quiet moment, but not forever', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    let busy: string | undefined = 'a message is being sent';
    const s = r.service(a, { busy: () => busy });
    await s.act('check');
    await until('waiting', () => s.state().blockedBy);
    expect(s.state()).toMatchObject({ status: 'ready', blockedBy: 'a message is being sent', available: { sha: b } });
    expect(r.text('next')).toBe(b); // a crash now would go straight to it
    await sleep(80);
    expect(r.exits).toEqual([]);
    busy = undefined;
    await until('exit', () => r.exits.length);
    expect(s.state().blockedBy).toBeUndefined();

    const q = new Rig();
    const c = await q.commit('ok');
    await q.commit('ok');
    const t = q.service(c, { busy: () => true, tuning: { busyMaxMs: 150 } });
    await t.act('check');
    await until('exit anyway', () => q.exits.length);
    expect(q.states.some(x => x.blockedBy === 'something is still being sent')).toBe(true);
  });

  it('turning it off while it waits calls it off', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('ok');
    const s = r.service(a, { busy: () => 'a file is being uploaded' });
    await s.act('check');
    await until('waiting', () => s.state().blockedBy);
    await s.act('auto-off');
    await until('call off', () => !s.state().blockedBy);
    expect(r.text('next')).toBe('');
    expect(s.state()).toMatchObject({ status: 'ready', auto: false });
    await sleep(50);
    expect(r.exits).toEqual([]);
  });

  it('leaves what is waiting to the launcher when it is told to stop', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    const s = r.service(a, { busy: () => 'a message is being sent' });
    await s.act('check');
    await until('waiting', () => s.state().blockedBy);
    s.stop(); // what main.ts does first on SIGTERM; it takes up to some seconds to leave
    await sleep(120);
    expect(r.text('next')).toBe(b);
    expect(r.exits).toEqual([]);
  });

  it('leaves alone what someone else has put into next while it waits', async () => {
    const other = 'f'.repeat(40);
    let busy: string | undefined = 'a message is being sent';
    const waiting = async (): Promise<{ r: Rig; s: UpdateService }> => {
      const r = new Rig();
      const a = await r.commit('ok');
      await r.commit('ok');
      const s = r.service(a, { busy: () => busy });
      await s.act('check');
      await until('waiting', () => s.state().blockedBy);
      fs.writeFileSync(r.at('next'), `${other}\n`);
      return { r, s };
    };
    const one = await waiting();
    one.s.stop();
    const two = await waiting();
    await two.s.act('auto-off');
    const three = await waiting();
    await sleep(150);
    busy = undefined;
    await sleep(150);
    for (const { r } of [one, two, three]) {
      expect(r.text('next')).toBe(other);
      expect(r.exits).toEqual([]);
    }
    expect(three.s.state()).toMatchObject({ status: 'idle' });
    expect(three.s.state().blockedBy).toBeUndefined();
  });

  it('does not restart while the launcher has been asked for another release', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('ok');
    let busy: string | undefined = 'a message is being sent';
    const s = r.service(a, { busy: () => busy });
    await s.act('check');
    await until('waiting', () => s.state().blockedBy);
    fs.writeFileSync(r.at('wanted'), 'f'.repeat(40));
    busy = undefined;
    await until('it to give up', () => s.state().status === 'idle');
    await sleep(100);
    expect(r.exits).toEqual([]);
  });

  it('auto off: says what is waiting, builds nothing, and applies when asked', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    const s = r.service(a);
    await s.act('auto-off');
    const b = await r.commit('ok', 'Something new');
    const st = await r.check(s);
    expect(st).toMatchObject({ status: 'idle', auto: false, available: { sha: b, subject: 'Something new', commits: 1 } });
    expect(r.builds()).toEqual([]);
    s.stop();

    const t = r.service(a); // after a restart
    expect(t.state().auto).toBe(false);
    expect(['checking', 'building']).toContain((await t.act('apply')).status);
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(b);
  });

  it('a commit that arrives while one is building takes its place', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('slow');
    const s = r.service(a);
    void s.act('check');
    await until('the slow build', () => fs.existsSync(path.join(r.dir, 'slow')));
    const c = await r.commit('ok');
    expect((await s.act('check')).status).toBe('building'); // a check during a build returns at once
    fs.writeFileSync(path.join(r.dir, 'go'), '1');
    await until('exit', () => r.exits.length);
    expect(r.exits).toEqual([75]);
    expect(r.text('next')).toBe(c);
    expect(r.builds()).toEqual([b, c]);
  });

  it('but a steady stream of merges cannot put it off for ever', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('slow');
    const s = r.service(a, { tuning: { supersede: 0 } });
    void s.act('check');
    await until('the slow build', () => fs.existsSync(path.join(r.dir, 'slow')));
    await r.commit('ok');
    fs.writeFileSync(path.join(r.dir, 'go'), '1');
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(b);
  });

  it('follows a force-push, forwards and back', async () => {
    const r = new Rig();
    await r.commit('ok');
    const b = await r.commit('ok');
    const s = r.service(b);
    await r.check(s);
    await r.git('checkout', '-q', '--orphan', 'other');
    await r.git('commit', '-q', '-m', 'unrelated');
    await r.git('branch', '-q', '-M', 'other', 'main');
    const c = await r.commit('ok', 'rewritten');
    await s.act('check');
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(c);
    s.stop();

    // Main goes back to an ancestor of what runs here.
    const q = new Rig();
    const d = await q.commit('ok'), e = await q.commit('ok');
    const t = q.service(e);
    await q.check(t);
    await q.git('reset', '-q', '--hard', d);
    await t.act('check');
    await until('exit', () => q.exits.length);
    expect(q.text('next')).toBe(d);
    expect(t.state().available).toMatchObject({ sha: d, commits: 0 });
  });

  it('uses a release that is already there', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('fail');
    r.fake(b);
    const s = r.service(a);
    await s.act('check');
    await until('exit', () => r.exits.length);
    expect(r.builds()).toEqual([]);
    expect(r.text('next')).toBe(b);
  });

  it('stops asking a launcher that does not switch', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    for (let i = 0; i < 2; i++) {
      r.exits = [];
      const s = r.service(a);
      await s.act('check');
      await until('exit', () => r.exits.length);
      s.stop();
    }
    r.exits = [];
    const s = r.service(a);
    expect(await r.check(s)).toMatchObject({ status: 'failed', error: 'The launcher did not switch to this version' });
    expect(r.exits).toEqual([]);
    await s.act('apply'); // the person may still insist
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(b);
  });
});

/* ---------------------------------------------------------------- failures */

describe.concurrent('when it goes wrong', () => {
  it('a broken build stays on the current release and is not tried again until something changes', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('fail');
    const s = r.service(a);
    expect(await r.check(s)).toMatchObject({ status: 'failed', error: 'Build failed: src/x.ts:3: error TS2304: Cannot find name "nope".', available: { sha: b } });
    expect(r.releases()).toEqual([]); // nothing half built is left
    for (let i = 0; i < 3; i++) expect((await r.check(s)).status).toBe('failed');
    s.stop();
    const t = r.service(a); // nor after a restart
    expect((await r.check(t)).status).toBe('failed');
    expect(r.builds()).toEqual([b]);
    await t.act('apply'); // asked to: once more
    await until('the second attempt', () => r.builds().length === 2);
    expect((await r.settled(t)).status).toBe('failed');
    expect(r.exits).toEqual([]);

    const c = await r.commit('ok'); // the fix
    await t.act('check');
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(c);
  });

  it('goes back to idle when main is put back to what runs here', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('fail');
    const s = r.service(a);
    expect((await r.check(s)).status).toBe('failed');
    await r.git('reset', '-q', '--hard', a);
    const st = await r.check(s);
    expect(st).toMatchObject({ status: 'idle' });
    expect(st.error).toBeUndefined();
    expect(st.available).toBeUndefined();
  });

  it.each([
    ['smoke', 'Smoke test failed: the server ended (code 1): Error: boom'],
    ['empty', 'Build failed: it produced no usable release'],
  ])('%s: the release is refused', async (mode, error) => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit(mode);
    const s = r.service(a);
    expect(await r.check(s)).toMatchObject({ status: 'failed', error });
    expect(r.releases()).toEqual([]);
    expect(r.exits).toEqual([]);
  });

  it('a commit without the scripts is refused', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    fs.rmSync(path.join(r.remote, 'scripts/smoke.mjs'));
    await r.commit('ok');
    expect(await r.check(r.service(a))).toMatchObject({ status: 'failed', error: 'This commit has no scripts/smoke.mjs' });
    expect(r.builds()).toEqual([]);
  });

  it('a network failure during the build is tried again later, a few times', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('network');
    const retryMs = [3600_000, 0];
    const s = r.service(a, { tuning: { retryMs } });
    expect(await r.check(s)).toMatchObject({ status: 'failed', error: 'Build failed: npm ci: network request to https://registry.example/x failed, reason: getaddrinfo ENOTFOUND registry.example' });
    await r.check(s);
    expect(r.builds()).toHaveLength(1); // not yet
    retryMs[0] = 0; // time passes
    await r.check(s);
    await r.check(s);
    expect(r.builds()).toHaveLength(3);
    for (let i = 0; i < 3; i++) await r.check(s);
    expect(r.builds()).toHaveLength(3); // that was enough
    expect(s.state().status).toBe('failed');
  });

  it('a full disk: says so, builds nothing, and goes on once there is room', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    let free = 200e6;
    const s = r.service(a, { tuning: { freeBytes: async () => free, retryMs: [0] } });
    expect(await r.check(s)).toMatchObject({ status: 'failed', error: 'Not enough disk space: 0.2 GB free, 1.0 GB needed' });
    await r.check(s);
    expect(r.builds()).toEqual([]);
    free = 50e9;
    await s.act('check');
    await until('exit', () => r.exits.length);
    expect(r.builds()).toEqual([b]);
  });

  it('a disk that fills up during the build is said, and tried again a few times', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('full');
    const s = r.service(a, { tuning: { retryMs: [0, 0] } });
    expect(await r.check(s)).toMatchObject({ status: 'failed', error: 'The disk is full' });
    expect(r.releases()).toEqual([]);
    for (let i = 0; i < 5; i++) await r.check(s);
    expect(r.builds()).toHaveLength(3);
    expect(s.state()).toMatchObject({ status: 'failed', error: 'The disk is full' });
  });

  it('a build that fails while there was no room is the disk\'s fault too, although it has tidied up since', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('crowded');
    const s = r.service(a, { tuning: { gaugeMs: 15, freeBytes: async () => (fs.existsSync(path.join(r.dir, 'crowded')) ? 1e6 : 1e12) } });
    expect(await r.check(s)).toMatchObject({ status: 'failed', error: 'The disk is full' });
  });

  it('a compile error in a line that says ENOSPC is a compile error', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('quotes');
    const s = r.service(a, { tuning: { retryMs: [0, 0, 0] } });
    expect(await r.check(s)).toMatchObject({ status: 'failed', error: 'Build failed: server/router.ts:82: Expected "]" but found "\'disk-full\'"' });
    for (let i = 0; i < 3; i++) await r.check(s);
    expect(r.builds()).toEqual([b]);
  });

  it('a build that hangs is ended, with everything it started', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('hang');
    const s = await r.check(r.service(a, { tuning: { buildMs: 900 } }));
    expect(s).toMatchObject({ status: 'failed', error: 'Build failed: it took too long' });
    const pid = Number(fs.readFileSync(path.join(r.dir, 'hang.pid'), 'utf8'));
    await until('it to be gone', () => !alive(pid));
  });

  it('stopping during a build ends it and reports nothing', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    await r.commit('hang');
    const s = r.service(a);
    void s.act('check');
    const pid = Number(await until('the build', () => fs.readFileSync(path.join(r.dir, 'hang.pid'), 'utf8')));
    s.stop();
    await until('it to be gone', () => !alive(pid));
    await until('the lock to go', () => !fs.existsSync(r.at('update.lock')));
    expect(r.text('update.json')).not.toContain('failed');
    expect(r.exits).toEqual([]);
    // What it left behind is cleared away by the next one.
    const c = await r.commit('ok');
    const t = r.service(a);
    await t.act('check');
    await until('exit', () => r.exits.length);
    expect(r.releases()).toEqual([c]);
  });

  it('a damaged private clone is made again', async () => {
    const r = new Rig();
    const a = await r.commit('ok');
    const s = r.service(a, { tuning: {} });
    await s.act('auto-off');
    await r.commit('ok');
    await r.check(s);
    fs.rmSync(r.at('repo/objects'), { recursive: true });
    fs.writeFileSync(r.at('repo/HEAD'), 'garbage');
    const c = await r.commit('ok');
    await s.act('apply');
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(c);
  });
});

describe.concurrent('rolled back', () => {
  const pin = (r: Rig, sha: string, extra: object = {}): void => { fs.writeFileSync(r.at('rollback.json'), JSON.stringify({ sha, to: 'x', reason: 'crashed twice in its first minute', at: 5, ...extra })); };

  it('a version that was rolled back is not put back by itself, however often it is found', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    r.fake(b);
    pin(r, b);
    const s = r.service(a);
    for (let i = 0; i < 3; i++) await r.check(s);
    expect(s.state()).toMatchObject({ status: 'idle', rolledBack: { sha: b, reason: 'crashed twice in its first minute', at: 5 }, blockedBy: expect.stringContaining('rolled back') as string, available: { sha: b } });
    expect(r.exits).toEqual([]);
    expect(r.builds()).toEqual([]);

    await s.act('apply'); // asked: built afresh, then tried again
    await until('exit', () => r.exits.length);
    expect(r.builds()).toEqual([b]);
    expect(r.text('next')).toBe(b);
  });

  it('earlier ones stay pinned, newer ones are free, and a settled one is no longer shown', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    pin(r, 'f'.repeat(40), { resolvedAt: 9, earlier: [{ sha: b, reason: 'x', at: 1 }] });
    const s = r.service(a);
    const st = await r.check(s);
    expect(st.rolledBack).toBeUndefined();
    expect(st.blockedBy).toContain('rolled back');
    const c = await r.commit('ok');
    await s.act('check');
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(c);
  });
});

describe.concurrent('sharing a data directory', () => {
  it('two updaters at once: one builds, the other uses what it built', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('slow');
    const s = r.service(a), t = r.service(a);
    void s.act('check');
    await until('the build', () => fs.existsSync(path.join(r.dir, 'slow')));
    expect(await r.check(t)).toMatchObject({ status: 'idle', blockedBy: 'another process is already building it' });
    fs.writeFileSync(path.join(r.dir, 'go'), '1');
    await until('the first', () => r.exits.length === 1);
    await t.act('check');
    await until('the second', () => r.exits.length === 2);
    expect(r.builds()).toEqual([b]);
    expect(t.state().blockedBy).toBeUndefined();
  });

  it('the lock of a live process holds, that of a dead one does not', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    const p = spawn('/bin/sleep', ['20'], { stdio: 'ignore' });
    procs.add(p);
    const lock = { pid: p.pid, host: os.hostname(), at: Date.now() };
    fs.writeFileSync(r.at('update.lock'), JSON.stringify(lock));
    const s = r.service(a);
    expect((await r.check(s)).blockedBy).toContain('another process');
    p.kill('SIGKILL');
    await until('it to be gone', () => !alive(p.pid!));
    await s.act('check');
    await until('exit', () => r.exits.length);
    expect(r.text('next')).toBe(b);
  });
});

describe('releases on disk', () => {
  it('keeps three, and whatever is still in use', async () => {
    const r = new Rig();
    const a = await r.commit('ok'), b = await r.commit('ok');
    const name = (c: string): string => c.repeat(40);
    for (const [i, c] of ['1', '2', '3', '4', '5', '6'].entries()) r.fake(name(c), (i + 1) * 3600_000);
    r.fake(a, 600_000);
    fs.writeFileSync(r.at('current'), a);
    fs.writeFileSync(r.at('previous'), name('4'));
    fs.writeFileSync(r.at('launcher.json'), JSON.stringify({ pid: 1, server: { sha: a }, ptyd: { sha: name('6') } }));
    fs.writeFileSync(r.at('trial.json'), JSON.stringify({ sha: a, from: name('5') }));
    const dead = spawnSync('/bin/sh', ['-c', 'echo $$']).stdout.toString().trim();
    fs.mkdirSync(r.at('releases', `.build-${name('9')}-${dead}`));
    fs.mkdirSync(r.at('releases', `.build-${name('9')}-${process.ppid}`)); // someone who is alive
    fs.mkdirSync(r.at('releases', '.trash-x-1-1'));
    const pool = r.at('releases/_assets/dist/client/assets');
    fs.mkdirSync(pool, { recursive: true });
    for (const n of ['old.js', 'recent.js']) fs.writeFileSync(path.join(pool, n), '1');
    fs.utimesSync(path.join(pool, 'old.js'), 1, 1);
    const s = r.service(a);
    await s.act('check');
    await until('exit', () => r.exits.length);
    // current a, previous 4, the way back 5 and ptyd's 6 are in use, b is new; the rest were older than the newest three.
    expect(r.releases()).toEqual([`.build-${name('9')}-${process.ppid}`, name('4'), name('5'), name('6'), a, b].sort());
    expect(fs.readdirSync(pool).sort()).toEqual([`app-${b.slice(0, 8)}.js`, 'recent.js'].sort());
  });
});

/* ------------------------------------------------------------------ pieces */

describe('pieces', () => {
  it('routes', async () => {
    const r = new Rig();
    const on = new Map<string, Handler>();
    const s = r.service('x'.repeat(40), { dev: true });
    registerUpdate({ on: (m, p, h) => { on.set(`${m} ${p}`, h); } }, { update: s } as Services);
    expect([...on.keys()]).toEqual(['GET update', 'POST update']);
    const post = (body: unknown): unknown => on.get('POST update')!({ json: async () => body } as unknown as Ctx);
    expect(await on.get('GET update')!({} as Ctx)).toMatchObject({ status: 'unavailable' });
    expect(await post({ action: 'auto-off' })).toMatchObject({ auto: false });
    for (const bad of [{}, null, { action: 'rm' }, { action: ['check'] }]) await expect(post(bad)).rejects.toBeInstanceOf(HttpError);
  });

  it('listeners come and go, and one that throws harms nobody', async () => {
    const r = new Rig();
    const s = r.service('x'.repeat(40), { dev: true });
    let n = 0;
    s.onChange(() => { throw new Error('x'); });
    const off = s.onChange(() => { n++; });
    await s.act('auto-off');
    await s.act('auto-off'); // no change, no call
    off();
    await s.act('auto-on');
    expect(n).toBe(1);
  });

  it('picks the line that says why', () => {
    expect(tellingLine('npm error code EUSAGE\nnpm error\nnpm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.\nnpm error A complete log of this run can be found in: /x\nerror: npm ci failed')).toBe('npm ci: `npm ci` can only install packages when your package.json and package-lock.json are in sync.');
    expect(tellingLine('[step] server\nError: Build failed with 1 error:\n    at x (y.js:1:1)\nerror: server/main.ts:1: Could not resolve "./x.ts"')).toBe('server/main.ts:1: Could not resolve "./x.ts"');
    expect(tellingLine('fatal: \u001b[31mrepository not found\u001b[0m')).toBe('repository not found');
    expect(tellingLine('only this')).toBe('only this');
    expect(tellingLine('')).toBe('');
    expect(tellingLine(`fatal: unable to access 'https://me:tok@git.example/x.git/': denied`)).not.toContain('tok');
  });

  it('keeps secrets out', () => {
    expect(redact('https://u:p@h/x ssh://git@h/y git@h:z')).toBe('https://h/x ssh://h/y git@h:z');
    const env = toolEnv({ PATH: '/a:/b:/a', HOME: '/h', DECK_TOKEN: 't', API_TOKEN: 'g', NODE_OPTIONS: '--x', npm_config_x: '1', SSH_AUTH_SOCK: '/s' }, '/n/node');
    expect(env).toEqual({ PATH: '/n:/a:/b', HOME: '/h', SSH_AUTH_SOCK: '/s' });
    expect(gitEnv({ GIT_SSH_COMMAND: 'evil', GIT_ASKPASS: 'x' }, '/n/node')).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: expect.stringMatching(/^ssh -oBatchMode=yes/) as string });
  });

  it('reads build.json, and is in dev mode without one', () => {
    const f = path.join(tmp(), 'build.json');
    expect(readBuild(f)).toMatchObject({ sha: 'dev', dev: true, protocol: PROTOCOL });
    fs.writeFileSync(f, '{"sha":"abc","builtAt":7,"client":"c","protocol":99}');
    expect(readBuild(f)).toEqual({ sha: 'abc', builtAt: 7, client: 'c', protocol: PROTOCOL });
    for (const bad of ['', '{', '[]', 'null', '{"sha":1}', '{"sha":"","client":"x"}']) { fs.writeFileSync(f, bad); expect(readBuild(f).dev).toBe(true); }
  });
});

interface BuildMod { npmTrouble(tail: string): string; clientHash(d: string): string; stampIndex(h: string, id: object): string; readProtocol(root: string): number; installSteps(root: string): { name: string; cmd: string; args: () => string[] | null }[] }

describe('scripts/build.mjs', async () => {
  const b = (await import(pathToFileURL(path.join(ROOT, 'scripts/build.mjs')).href)) as BuildMod;

  it('the client id changes with the client and with nothing else', () => {
    const make = (files: Record<string, string>): string => { const d = tmp(); for (const [n, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), v); } return b.clientHash(d); };
    const one = make({ 'index.html': '<head>', 'assets/a-1.js': 'x', 'assets/a-1.js.map': '{"a":1}' });
    expect(one).toMatch(/^[0-9a-f]{16}$/);
    expect(make({ 'assets/a-1.js': 'x', 'index.html': '<head>', 'assets/a-1.js.map': 'other', 'assets/b.css.map': '' })).toBe(one);
    expect(make({ 'index.html': '<head>', 'assets/a-1.js': 'y' })).not.toBe(one);
    expect(make({ 'index.html': '<head>', 'assets/a-2.js': 'x' })).not.toBe(one);
    expect(make({ 'index.html': '<head> ', 'assets/a-1.js': 'x' })).not.toBe(one);
  });

  it('stamps the page, and knows the protocol', () => {
    const id = { sha: 'a"<b&', builtAt: 1, client: 'c', protocol: 1 };
    const html = b.stampIndex('<!doctype html><html><head lang="x"><title>t</title></head></html>', id);
    const content = /<head lang="x">\n {4}<meta name="deck-build" content="([^"]*)"><title>/.exec(html)![1]!;
    expect(content).not.toMatch(/["<]/);
    expect(JSON.parse(content.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&amp;/g, '&'))).toEqual(id);
    expect(() => b.stampIndex('<p>', id)).toThrow();
    expect(b.readProtocol(ROOT)).toBe(PROTOCOL);
  });

  it('tells a full disk by error codes, not by what is printed', () => {
    const project = (vite: string, server: string): string => {
      const d = tmp();
      const files = {
        'scripts/build.mjs': fs.readFileSync(path.join(ROOT, 'scripts/build.mjs'), 'utf8'), 'shared/types.ts': 'export const PROTOCOL = 1;', 'package.json': '{"type":"module"}',
        'server/main.ts': server, 'server/ptyd/main.ts': '', 'node_modules/vite/package.json': '{"type":"module","exports":"./index.js"}',
        'node_modules/vite/index.js': `import fs from 'node:fs'; import path from 'node:path'; export async function build(c) { ${vite} fs.mkdirSync(c.build.outDir, { recursive: true }); fs.writeFileSync(path.join(c.build.outDir, 'index.html'), '<head></head>'); }`,
      };
      for (const [n, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), v); }
      fs.symlinkSync(path.join(ROOT, 'node_modules/esbuild'), path.join(d, 'node_modules/esbuild'));
      return d;
    };
    const run = (vite: string, server: string): { status: number | null; out: string } => {
      const r = spawnSync(process.execPath, ['scripts/build.mjs', '--sha', 'x'], { cwd: project(vite, server), encoding: 'utf8', env: { PATH: process.env.PATH } });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    expect(run('', 'console.log(1);').status).toBe(0);
    const typo = run('', `export const CODES = { ENOSPC: [507 'disk-full', 'No space left on device'] };`);
    expect(typo.status).toBe(1);
    expect(typo.out).toContain('ENOSPC'); // it is there, and means nothing
    expect(tellingLine(typo.out)).toMatch(/^server\/main\.ts:1: Expected "\]" but found/);
    expect(run(`throw new Error('a message about ENOSPC: no space left on device');`, '').status).toBe(1);
    for (const code of ['ENOSPC', 'EDQUOT']) {
      expect(run(`throw Object.assign(new Error('write'), { code: '${code}' });`, '').status).toBe(74);
      expect(run(`throw new Error('bundling', { cause: Object.assign(new Error('write'), { code: '${code}' }) });`, '').status).toBe(74);
    }
  });

  it('knows what npm was short of from npm\'s own code', () => {
    expect(b.npmTrouble('npm error code ENOSPC\nnpm error syscall write\nnpm error errno -28\nnpm error nospc ENOSPC: no space left on device, write\n')).toBe('disk');
    expect(b.npmTrouble('npm ERR! code EDQUOT\n')).toBe('disk');
    expect(b.npmTrouble('npm error code ENOTFOUND\nnpm error network request to https://r.example/x failed\n')).toBe('network');
    expect(b.npmTrouble('npm error code 1\nnpm error path /x/node-pty\nnpm error npm error code ENOSPC\nnpm error   82 | ENOSPC: No space left on device\n')).toBe('');
    expect(b.npmTrouble('')).toBe('');
  });

  it('installs without running anyone else\'s scripts', () => {
    const d = tmp();
    const steps = (): (string[] | null)[] => b.installSteps(d).map(s => s.args());
    expect(steps()[0]).toEqual(expect.arrayContaining(['ci', '--ignore-scripts']));
    expect(steps().slice(1)).toEqual([null, null]);
    for (const n of ['node-pty', 'sharp', 'evil']) { fs.mkdirSync(path.join(d, 'node_modules', n), { recursive: true }); fs.writeFileSync(path.join(d, 'node_modules', n, 'package.json'), '{}'); }
    fs.mkdirSync(path.join(d, 'scripts'));
    fs.writeFileSync(path.join(d, 'scripts/postinstall.mjs'), '');
    const [, rebuild, post] = steps();
    expect(rebuild!.filter(x => !x.startsWith('-'))).toEqual(['rebuild', 'node-pty', 'sharp']);
    expect(post).toEqual(['scripts/postinstall.mjs']);
  });

  it('really does: a dependency\'s install script stays out, the repo\'s own postinstall runs', () => {
    const d = path.join(tmp(), 'p');
    for (const n of ['dep', 'scripts', 'shared']) fs.mkdirSync(path.join(d, n), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts/build.mjs'), path.join(d, 'scripts/build.mjs'));
    fs.writeFileSync(path.join(d, 'dep/package.json'), JSON.stringify({ name: 'dep', version: '1.0.0', scripts: { install: 'touch ../evil ../../evil', postinstall: 'touch ../evil ../../evil' } }));
    fs.writeFileSync(path.join(d, 'scripts/postinstall.mjs'), `import fs from 'node:fs'; fs.writeFileSync('post', '1');`);
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', private: true, scripts: { postinstall: 'touch lifecycle' }, dependencies: { dep: 'file:dep' } }));
    fs.writeFileSync(path.join(d, 'package-lock.json'), JSON.stringify({ name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'x', version: '1.0.0', dependencies: { dep: 'file:dep' } }, dep: { version: '1.0.0', hasInstallScript: true }, 'node_modules/dep': { resolved: 'dep', link: true } } }));
    const r = spawnSync(process.execPath, ['scripts/build.mjs', '--release', '--sha', 'x'], { cwd: d, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: d, npm_config_offline: 'true' } });
    expect(r.status).toBe(1); // there is no vite here; everything before that has run
    expect(r.stdout).toContain('[step] client');
    expect(fs.existsSync(path.join(d, 'node_modules/dep/package.json'))).toBe(true);
    expect(fs.existsSync(path.join(d, 'post'))).toBe(true);
    for (const f of ['evil', 'lifecycle', '../evil']) expect(fs.existsSync(path.join(d, f)), `${f}\n${r.stdout}${r.stderr}`).toBe(false);
    expect(tellingLine(r.stdout + r.stderr)).toMatch(/vite/);
    expect(fs.existsSync(path.join(d, 'dist/build.json'))).toBe(false);
  });
});

/* ------------------------------------------------------------------- smoke */

describe.concurrent('scripts/smoke.mjs', () => {
  const launcher = fs.readFileSync(path.join(ROOT, 'scripts/launcher.mjs'), 'utf8');
  const server = (o: { open?: boolean; crash?: boolean; mute?: boolean; gullible?: boolean } = {}): string => `
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (${!!o.crash}) throw new Error('cannot load the thing');
fs.writeFileSync(path.join(dist, 'seen.json'), JSON.stringify({ data: process.env.DECK_DATA, home: process.env.HOME, token: process.env.DECK_TOKEN, argv: process.argv }));
if (!${!!o.mute}) http.createServer((q, r) => {
  if (q.url === '/healthz') { r.end(JSON.stringify({ ok: true, sha: JSON.parse(fs.readFileSync(path.join(dist, 'build.json'))).sha })); return; }
  if (q.url.startsWith('/api')) { r.statusCode = ${!!o.open} || (${!!o.gullible} && q.headers.authorization) ? 200 : 401; r.end('{}'); return; }
  const f = path.join(dist, 'client', q.url === '/' ? 'index.html' : q.url);
  if (!fs.existsSync(f)) { r.statusCode = 404; r.end(); return; }
  r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : 'text/javascript'); r.end(fs.readFileSync(f));
}).on('upgrade', (q, s) => s.end('HTTP/1.1 401 x\\r\\n\\r\\n')).listen(Number(process.env.DECK_PORT), '127.0.0.1');
else setInterval(() => {}, 1000);
process.on('SIGTERM', () => process.exit(0));
`;
  const PTYD = `import net from 'node:net'; import fs from 'node:fs'; import path from 'node:path';
const dir = path.join(process.env.DECK_DATA, 'ptyd'); fs.mkdirSync(dir);
const b = Buffer.from(JSON.stringify({ t: 'hello', magic: 'deck-ptyd', v: 1, min: 1, ok: true, pid: process.pid, startedAt: 1, shells: [] })), h = Buffer.alloc(5); h[0] = 1; h.writeUInt32BE(b.length, 1);
net.createServer(c => { c.on('error', () => {}); c.on('data', () => c.write(Buffer.concat([h, b]))); }).listen(path.join(dir, 'ptyd.sock'));`;
  const release = (over: Record<string, string | null> = {}): string => {
    const d = tmp();
    const files: Record<string, string | null> = {
      'package.json': '{"type":"module"}', 'dist/build.json': '{"sha":"abc","client":"c0ffee"}', 'dist/server/main.js': server(), 'dist/server/ptyd.js': PTYD,
      'dist/client/index.html': '<head><meta name="deck-build" content="c0ffee"><script type="module" src="/assets/a.js"></script></head>', 'dist/client/assets/a.js': '1',
      'scripts/launcher.mjs': launcher, ...over,
    };
    for (const [n, v] of Object.entries(files)) if (v !== null) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), v); }
    return d;
  };
  const run = (d: string, quick: boolean, ...a: string[]): Promise<{ code: number | null; out: string }> => new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(ROOT, 'scripts/smoke.mjs'), '--release', d, ...a], { env: { PATH: process.env.PATH, HOME: '/home/someone', DECK_TOKEN: 'the-real-token', DECK_SMOKE_BOOT_MS: quick ? '1500' : '15000' } });
    let out = '';
    p.stdout.on('data', x => { out += x; });
    p.stderr.on('data', x => { out += x; });
    p.on('close', code => resolve({ code, out }));
  });

  it('a good release passes, without seeing anything of the person\'s', async () => {
    const d = release();
    const r = await run(d, false, '--sha', 'abc');
    expect(r).toEqual({ code: 0, out: 'smoke ok abc client c0ffee\n' });
    const seen = JSON.parse(fs.readFileSync(path.join(d, 'dist/seen.json'), 'utf8')) as { data: string; home: string };
    expect(seen.home).not.toBe('/home/someone');
    expect(fs.existsSync(path.dirname(seen.data))).toBe(false); // cleaned up
    expect(fs.readdirSync(path.join(d, 'dist/server')).sort()).toEqual(['main.js', 'ptyd.js']);
  });

  it('guards the server it starts with a token nobody can know', async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 2; i++) {
      const d = release();
      expect((await run(d, false)).code).toBe(0);
      const seen = JSON.parse(fs.readFileSync(path.join(d, 'dist/seen.json'), 'utf8')) as { token: string; argv: string[] };
      expect(seen.token).toMatch(/^[\w-]{43}$/);
      expect(seen.token).not.toContain('smoke');
      expect(seen.argv.join(' ')).not.toContain(seen.token); // the command line is for everyone to read
      tokens.push(seen.token);
    }
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(fs.readFileSync(path.join(ROOT, 'scripts/smoke.mjs'), 'utf8')).not.toMatch(/DECK_TOKEN: ['"`]/);
  });

  it.each<[string, Record<string, string | null>, RegExp, string[]?]>([
    ['no build.json', { 'dist/build.json': null }, /build\.json is missing/],
    ['the wrong commit', {}, /expected zzz/, ['--sha', 'zzz']],
    ['no ptyd', { 'dist/server/ptyd.js': null }, /ptyd\.js is missing/],
    ['a ptyd that ends', { 'dist/server/ptyd.js': 'console.error("Error: no pty for you"); process.exit(1);' }, /ptyd ended \(code 1\): .*no pty for you/],
    ['a ptyd that does not answer', { 'dist/server/ptyd.js': 'setInterval(() => {}, 1000);' }, /ptyd does not answer/],
    ['a server that crashes', { 'dist/server/main.js': server({ crash: true }) }, /the server ended \(code 1\): .*cannot load the thing/],
    ['a server that never answers', { 'dist/server/main.js': server({ mute: true }) }, /no answer from \/healthz/],
    ['an API that lets anyone in', { 'dist/server/main.js': server({ open: true }) }, /answered 200 without a sign-in/],
    ['an API that takes any token', { 'dist/server/main.js': server({ gullible: true }) }, /answered 200 to a token that was made up/],
    ['a launcher that is missing', { 'scripts/launcher.mjs': null }, /scripts\/launcher\.mjs is missing/],
    ['a launcher that answers --version and dies when it runs', { 'scripts/launcher.mjs': launcher.replace('const held = takeLock(', 'const held = takeLok(') }, /the launcher ended \(code 1\): .*takeLok is not defined/],
    ['a launcher that cannot switch', { 'scripts/launcher.mjs': launcher.replace('export const SWITCH_CODE = 75;', 'export const SWITCH_CODE = 76;').replace('const next = this.moveOn(', 'const next = this.moveOff(') }, /the launcher (?:ended|did not)/],
    ['a launcher that starts no ptyd', { 'scripts/launcher.mjs': launcher.replace('this.ensurePtyd(sha);\n', '') }, /the launcher did not start ptyd/],
    ['a launcher that does not stop', { 'scripts/launcher.mjs': launcher.replace("void this.stop(s)", 'void 0') }, /the launcher did not stop/],
    ['a script that is missing', { 'dist/client/assets/a.js': null }, /\/assets\/a\.js answered 404/],
    ['a page without its id', { 'dist/client/index.html': '<head><script src="/assets/a.js"></script></head>' }, /does not carry its build id/],
    ['a page without a script', { 'dist/client/index.html': '<head>c0ffee</head>' }, /loads no script/],
    ['a native module that does not load', { 'package.json': '{"type":"module","dependencies":{"node-pty":"1"}}' }, /native modules do not load/],
  ])('%s is refused', async (what, files, why, args = []) => {
    const r = await run(release(files), /never answers|does not answer/.test(what), ...args);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(why);
  });
});

/* -------------------------------------------------------------- end to end */

describe('launcher and updater together', () => {
  let bundle = '';
  beforeAll(async () => {
    const out = await esbuild({
      stdin: {
        resolveDir: ROOT, loader: 'ts',
        contents: `
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { createUpdate } from './server/update.ts';
import { readBuild } from './server/build.ts';
const data = process.env.DECK_DATA!, build = readBuild(), mode = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../mode'), 'utf8').trim();
fs.appendFileSync(path.join(data, 'runs.log'), build.sha + '\\n');
if (mode === 'crash') { console.error('Error: this release is broken'); process.exit(1); }
const log = { info() {}, warn() {}, error() {} };
const up = createUpdate({ dataDir: data, build }, log, () => fs.existsSync(path.join(data, 'busy')) && 'a message is being sent', { tuning: { pollMs: 120, firstCheckMs: 60, busyPollMs: 20, freeBytes: async () => 1e12 } });
up.start();
process.on('SIGTERM', () => { up.stop(); setTimeout(() => process.exit(Number(process.exitCode ?? 0)), 300); }); // main.ts needs a moment too
if (mode !== 'silent') http.createServer(async (q, r) => {
  if (q.url === '/healthz') { r.end(JSON.stringify({ ok: true, sha: build.sha, pid: process.pid })); return; }
  if (q.url!.startsWith('/act/')) { r.end(JSON.stringify(await up.act(q.url!.slice(5) as 'check'))); return; }
  r.end(JSON.stringify(up.state()));
}).listen(Number(process.env.DECK_PORT), '127.0.0.1');
`,
      },
      bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', write: false,
    });
    bundle = out.outputFiles[0]!.text;
  });

  it('good update, bad release, pinned, next good one, broken build, shells untouched throughout', async () => {
    const r = new Rig();
    fs.writeFileSync(path.join(r.remote, 'main.js'), bundle);
    fs.writeFileSync(path.join(r.remote, 'ptyd.js'), `import fs from 'node:fs'; import path from 'node:path'; fs.appendFileSync(path.join(process.argv[process.argv.indexOf('--data') + 1], 'ptyd.log'), process.pid + '\\n'); setInterval(() => {}, 1000);`);
    await r.git('add', '-A');
    const a = await r.commit('ok');
    // The first release, the way install leaves it.
    const first = r.at('releases', a);
    fs.mkdirSync(r.at('releases'));
    fs.cpSync(r.remote, first, { recursive: true });
    fs.rmSync(path.join(first, '.git'), { recursive: true });
    execFileSync(process.execPath, ['scripts/build.mjs', '--release', '--sha', a], { cwd: first, env: { PATH: process.env.PATH, HOME: r.dir } });
    fs.writeFileSync(r.at('current'), a);
    fs.writeFileSync(r.at('remote'), r.remote);

    const port = await freePort();
    const get = <T>(url: string): Promise<T> => new Promise((res, rej) => { http.get({ host: '127.0.0.1', port, path: url, agent: false, timeout: 3000 }, m => { let b = ''; m.on('data', d => { b += d; }); m.on('end', () => { try { res(JSON.parse(b) as T); } catch (e) { rej(e as Error); } }); }).on('error', rej); });
    let out = '';
    const p = spawn(process.execPath, [path.join(ROOT, 'scripts/launcher.mjs'), '--data', r.data], {
      env: {
        PATH: '/usr/bin:/bin', HOME: r.dir, DECK_CONFIG: path.join(r.dir, 'c'), DECK_PORT: String(port),
        DECK_LAUNCHER_POLL_MS: '25', DECK_LAUNCHER_HEALTH_MS: '4000', DECK_LAUNCHER_TRIAL_MS: '400', DECK_LAUNCHER_BACKOFF_MS: '40', DECK_LAUNCHER_STOP_MS: '1500', DECK_LAUNCHER_PTYD_STOP_MS: '800',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.add(p);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    const why = (what: string) => (): string => `${what}\n${out}\n${r.text('logs/server.log')}\n${r.text('logs/update.log')}`;
    const running = (sha: string): Promise<{ pid: number }> => until(why(`${sha.slice(0, 7)} to run`), async () => { const h = await get<{ sha: string; pid: number }>('/healthz'); return h.sha === sha ? h : null; });
    const settled = (sha: string): Promise<boolean> => until(why('confirmation'), () => r.text('current') === sha && !fs.existsSync(r.at('trial.json')));
    const ptyds = (): number[] => r.text('ptyd.log').split('\n').filter(Boolean).map(Number);

    await running(a);
    await until('ptyd', () => ptyds().length === 1);

    // 1. A good one, held up for a moment by something in flight.
    fs.writeFileSync(r.at('busy'), '1');
    const b = await r.commit('ok', 'good');
    await until(why('it to wait'), async () => (await get<UpdateState>('/')).blockedBy === 'a message is being sent');
    expect((await get<{ sha: string }>('/healthz')).sha).toBe(a);
    fs.rmSync(r.at('busy'));
    await running(b);
    await settled(b);
    expect(r.text('previous')).toBe(a);

    // 2. One that builds and passes its smoke test, and then crashes for real.
    const c = await r.commit('crash', 'bad');
    await until(why('rollback'), () => (JSON.parse(r.text('rollback.json')) as { sha: string }).sha === c);
    await running(b);
    const st = await until(why('the reason'), async () => { const s = await get<UpdateState>('/'); return s.lastCheck && s.blockedBy ? s : null; });
    expect(st).toMatchObject({ status: 'idle', current: { sha: b }, rolledBack: { sha: c, reason: expect.stringContaining('Error: this release is broken') as string }, available: { sha: c, subject: 'bad' } });
    await sleep(500); // several polls
    expect(r.text('runs.log').split('\n').filter(x => x === c)).toHaveLength(2);
    expect((await get<{ sha: string }>('/healthz')).sha).toBe(b);

    // 3. Asked to, it tries that one again, and comes back again.
    await get('/act/apply');
    await until(why('the second try'), () => r.text('runs.log').split('\n').filter(x => x === c).length === 4);
    await running(b);

    // 4. The fix.
    const d = await r.commit('ok', 'fixed');
    await running(d);
    await settled(d);
    await until(why('the rollback to be settled'), async () => !(await get<UpdateState>('/')).rolledBack);

    // 5. One that never answers.
    const e = await r.commit('silent', 'mute');
    await until(why('rollback of the silent one'), () => (JSON.parse(r.text('rollback.json')) as { sha: string }).sha === e, 20_000);
    await running(d);

    // 6. One that does not build: nothing restarts.
    const pid = (await running(d)).pid;
    await r.commit('fail', 'broken');
    await until(why('the failure'), async () => (await get<UpdateState>('/')).status === 'failed');
    await sleep(300);
    expect((await get<{ pid: number }>('/healthz')).pid).toBe(pid);

    expect(ptyds()).toHaveLength(1); // the same shell host since the beginning
    expect(alive(ptyds()[0]!)).toBe(true);
    expect(fs.existsSync(r.at('releases', a))).toBe(true); // still there because ptyd came from it

    // 7. A rollback by hand while a newer commit is ready and waiting for a quiet moment: the person's word counts, not the updater's.
    fs.writeFileSync(r.at('busy'), '1');
    const f = await r.commit('ok', 'newer');
    await until(why('it to wait'), async () => (await get<UpdateState>('/')).blockedBy === 'a message is being sent');
    const back = r.text('previous'), runs = r.text('runs.log').split('\n').length;
    expect([a, b]).toContain(back);
    await execFile(process.execPath, [path.join(ROOT, 'scripts/launcher.mjs'), 'rollback', '--data', r.data], { env: { PATH: '/usr/bin:/bin', HOME: r.dir } });
    await running(back);
    expect(r.text('runs.log').split('\n').slice(runs)).toEqual([back]);
    const now = await until(why('it to wait again'), async () => { const st = await get<UpdateState>('/'); return st.blockedBy === 'a message is being sent' ? st : null; });
    expect(now).toMatchObject({ current: { sha: back }, rolledBack: { sha: d, reason: 'rolled back by hand' } });
    expect(r.text('next')).toBe(f); // the newer one is still welcome, when it is quiet

    const gone = new Promise(done => p.once('exit', done));
    p.kill('SIGTERM');
    expect(await gone).toBe(0);
  }, 60_000);
});
