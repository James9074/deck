// The launcher, driven as a real process with tiny fake releases in temp dirs. No network, no real ptyd, no real claude.

import { pidAlive } from '../../server/alive.ts';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // dozens of real processes, and the machine may be busy

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LAUNCHER = path.join(ROOT, 'scripts/launcher.mjs');
interface Mod {
  VERSION: number;
  LOADER: string;
  parseEnvFile(t: string): Record<string, string>;
  searchDirs(env: NodeJS.ProcessEnv, home: string, exists?: (d: string) => boolean): string[];
  findNode(env: NodeJS.ProcessEnv, dirs: string[], argv0?: string, execPath?: string): string;
  findClaude(env: NodeJS.ProcessEnv, dirs: string[], home: string): string;
  childEnv(env: NodeJS.ProcessEnv, home: string): { env: NodeJS.ProcessEnv; node: string; claude: string };
  healthTarget(env: NodeJS.ProcessEnv): { host: string; port: number };
  errorLine(file: string, from: number): string;
  renderService(t: string, v: Record<string, string>, esc?: (s: string) => string): string;
  takeLock(file: string, me?: { pid: number; start: string; at: number }): { pid: number } | null;
  procStart(pid: number): string;
  askPtyd(socket: string, ms?: number): Promise<number>;
}
const mod = (await import(pathToFileURL(LAUNCHER).href)) as Mod;

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);

const SERVER = `
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url)), sha = path.basename(path.resolve(dir, '../..')), data = process.env.DECK_DATA;
const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8').trim();
fs.appendFileSync(path.join(data, 'runs.log'), sha + ' ' + process.pid + '\\n');
fs.writeFileSync(path.join(data, 'env.json'), JSON.stringify(process.env));
if (mode === 'crash') { console.error('Error: boom in ' + sha.slice(0, 3)); process.exit(1); }
if (mode === 'crash-once' && !fs.existsSync(path.join(data, 'crashed'))) { fs.writeFileSync(path.join(data, 'crashed'), '1'); process.exit(1); }
process.on('SIGTERM', () => { if (mode !== 'stubborn') process.exit(Number(process.exitCode ?? 0)); });
const hang = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); // nothing runs any more, signal handlers included
if (mode.startsWith('life')) setTimeout(() => process.exit(1), Number(mode.split(' ')[1]));
if (mode === 'silent') setInterval(() => {}, 1000);
else http.createServer((q, r) => {
  if (q.url === '/hang') { r.end('bye'); setTimeout(hang, 20); return; }
  if (mode === 'hang') setTimeout(hang, 60);
  if (q.url.startsWith('/exit')) { r.end('bye'); setTimeout(() => process.exit(Number(q.url.split('=')[1])), 10); return; }
  if (mode === 'sick') { r.statusCode = 500; r.end('no'); return; }
  r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, sha: mode === 'impostor' ? 'f'.repeat(40) : sha, pid: process.pid }));
}).listen(Number(process.env.DECK_PORT), '127.0.0.1');
`;

// Says hello on its socket the way ptyd does, refuses to be a second one, and stays on SIGTERM while <data>/shells exists.
const PTYD = `
import fs from 'node:fs'; import net from 'node:net'; import path from 'node:path';
const data = process.argv[process.argv.indexOf('--data') + 1], sock = path.join(data, 'ptyd/ptyd.sock');
fs.mkdirSync(path.dirname(sock), { recursive: true });
const serve = () => {
  const s = net.createServer(c => { c.on('error', () => {}); c.on('data', () => { const b = Buffer.from(JSON.stringify({ t: 'hello', magic: 'deck-ptyd', v: 1, min: 1, ok: true, pid: process.pid, startedAt: 1, shells: [] })), h = Buffer.alloc(5); h[0] = 1; h.writeUInt32BE(b.length, 1); c.write(Buffer.concat([h, b])); }); });
  s.listen(sock, () => fs.appendFileSync(path.join(data, 'ptyd.log'), process.pid + '\\n'));
};
process.on('SIGTERM', () => { if (!fs.existsSync(path.join(data, 'shells'))) process.exit(0); });
setInterval(() => { if (fs.existsSync(path.join(data, 'ptyd-die'))) { fs.rmSync(path.join(data, 'ptyd-die')); process.exit(1); } }, 20);
const c = net.connect(sock);
c.on('connect', () => process.exit(3));
c.on('error', () => { fs.rmSync(sock, { force: true }); serve(); });
`;

const made: string[] = [];
const procs = new Set<ChildProcess>();
/** A test that failed half way leaves its launcher to be killed, and what that had started with it. Only processes run from `dir`. */
function reap(dir: string): void {
  const seen = new Set<number>();
  try { const s = JSON.parse(fs.readFileSync(path.join(dir, 'd/launcher.json'), 'utf8')) as { server?: { pid: number }; ptyd?: { pid: number } }; for (const x of [s.server?.pid, s.ptyd?.pid]) if (x) seen.add(x); } catch { /* none */ }
  for (const f of ['runs.log', 'ptyd.log']) try { for (const m of fs.readFileSync(path.join(dir, 'd', f), 'utf8').matchAll(/\b(\d+)$/gm)) seen.add(Number(m[1])); } catch { /* none */ }
  for (const pid of seen) if (spawnSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.includes(dir)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}

afterAll(() => {
  for (const p of procs) try { p.kill('SIGKILL'); } catch { /* gone */ }
  for (const d of made) reap(d);
  for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until<T>(what: string, f: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    let v: T | undefined;
    try { v = await f(); } catch { v = undefined; }
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
interface Ran { status: number | null; stdout: string; stderr: string }
const alive = pidAlive;
const freePort = (): Promise<number> => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });

interface Health { ok: boolean; sha: string; pid: number }

class Rig {
  dir: string; data: string; port = 0; out = '';
  constructor() {
    this.dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'chl-'));
    made.push(this.dir);
    this.data = path.join(this.dir, 'd');
    fs.mkdirSync(this.data, { recursive: true });
  }
  mode(sha: string, mode: string): this { fs.writeFileSync(path.join(this.data, 'releases', sha, 'dist/server/mode'), mode); return this; }
  release(sha: string, mode = 'ok', ptyd = true): this {
    const d = path.join(this.data, 'releases', sha, 'dist/server');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(d, 'main.js'), SERVER);
    fs.writeFileSync(path.join(d, 'mode'), mode);
    if (ptyd) fs.writeFileSync(path.join(d, 'ptyd.js'), PTYD);
    return this;
  }
  write(name: string, v: unknown): this { fs.writeFileSync(path.join(this.data, name), typeof v === 'string' ? v : JSON.stringify(v)); return this; }
  text(name: string): string { try { return fs.readFileSync(path.join(this.data, name), 'utf8').trim(); } catch { return ''; } }
  json<T>(name: string): T | null { try { return JSON.parse(this.text(name)) as T; } catch { return null; } }
  runs(): string[] { return this.text('runs.log').split('\n').filter(Boolean).map(l => l.split(' ')[0]!); }
  ptyds(): number[] { return this.text('ptyd.log').split('\n').filter(Boolean).map(Number); }
  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      PATH: '/usr/bin:/bin', HOME: this.dir, DECK_CONFIG: path.join(this.dir, 'c'), DECK_PORT: String(this.port),
      DECK_LAUNCHER_POLL_MS: '25', DECK_LAUNCHER_HEALTH_MS: '8000', DECK_LAUNCHER_TRIAL_MS: '300', DECK_LAUNCHER_BACKOFF_MS: '40',
      DECK_LAUNCHER_BACKOFF_MAX_MS: '200', DECK_LAUNCHER_STEADY_MS: '400', DECK_LAUNCHER_STOP_MS: '1500', DECK_LAUNCHER_PTYD_STOP_MS: '600',
      DECK_LAUNCHER_IDLE_MS: '50', DECK_LAUNCHER_PROBE_MS: '50', DECK_LAUNCHER_WATCH_MS: '300', DECK_LAUNCHER_ANSWER_MS: '1500', DECK_LAUNCHER_SILENT_MS: '8000',
      DECK_LAUNCHER_WEDGED_MS: '8000', ...extra,
    };
  }
  async start(extra: NodeJS.ProcessEnv = {}, launcher = LAUNCHER): Promise<ChildProcess> {
    this.port ||= await freePort();
    const p = spawn(process.execPath, [launcher, 'run', '--data', this.data], { env: this.env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    procs.add(p);
    const take = (d: Buffer): void => { this.out += d.toString(); };
    p.stdout!.on('data', take);
    p.stderr!.on('data', take);
    p.once('exit', () => procs.delete(p));
    return p;
  }
  cli(args: string[], extra: NodeJS.ProcessEnv = {}): Promise<Ran> {
    return new Promise(resolve => {
      const p = spawn(process.execPath, [LAUNCHER, ...args, '--data', this.data], { env: this.env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
      procs.add(p);
      let stdout = '', stderr = '';
      p.stdout.on('data', d => { stdout += d; });
      p.stderr.on('data', d => { stderr += d; });
      p.once('close', status => { procs.delete(p); resolve({ status, stdout, stderr }); });
    });
  }
  get(url: string): Promise<string> {
    return new Promise((res, rej) => {
      http.get({ host: '127.0.0.1', port: this.port, path: url, agent: false, timeout: 2000 }, r => { let b = ''; r.on('data', d => { b += d; }); r.on('end', () => res(b)); }).on('error', rej);
    });
  }
  async health(sha: string): Promise<Health> {
    return until(`${sha.slice(0, 3)} to answer\n${this.out}`, async () => { const h = JSON.parse(await this.get('/healthz')) as Health; return h.sha === sha ? h : null; });
  }
  async switchTo(sha: string): Promise<void> { this.write('next', `${sha}\n`); await this.get('/exit?code=75').catch(() => ''); }
  confirmed(sha: string): Promise<boolean> { return until(`${sha.slice(0, 3)} to be confirmed\n${this.out}`, () => this.text('current') === sha && !fs.existsSync(path.join(this.data, 'trial.json'))); }
  async stop(p: ChildProcess): Promise<number | null> {
    const done = new Promise<number | null>(r => { if (p.exitCode !== null) r(p.exitCode); else p.once('exit', c => r(c)); });
    p.kill('SIGTERM');
    return done;
  }
}
interface Status { pid: number; server: { sha: string; pid: number; healthy?: boolean } | null; ptyd: { sha: string; pid: number } | null }

/* ------------------------------------------------------------ the process */

describe.concurrent('running', () => {
  it('runs the current release with ptyd beside it, and only once', async () => {
    const r = new Rig().release(A).write('current', A);
    const p = await r.start();
    const h = await r.health(A);
    await until('ptyd', () => r.ptyds().length === 1);
    await until('status', () => r.json<Status>('launcher.json')?.server?.healthy);
    expect(r.json<Status>('launcher.json')).toMatchObject({ pid: p.pid, server: { sha: A, pid: h.pid }, ptyd: { sha: A, pid: r.ptyds()[0] } });
    // In a process group of its own: Ctrl-C and launchd's cleanup reach the launcher's group, never the shells.
    expect(Number(spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(r.ptyds()[0])], { encoding: 'utf8' }).stdout)).toBe(r.ptyds()[0]);

    const second = await r.cli(['run']);
    expect(second.status).toBe(3);
    expect(second.stdout).toContain(`already running for ${r.data} (pid ${p.pid})`);
    expect((await r.health(A)).pid).toBe(h.pid);

    const s = await r.cli(['status']);
    expect(s.status).toBe(0);
    expect(JSON.parse(s.stdout)).toMatchObject({ running: true, current: A, server: { sha: A } });
    await r.stop(p);
    expect((await r.cli(['status'])).status).toBe(1);
  });

  it('restarts a crashed server and keeps the ptyd process', async () => {
    const r = new Rig().release(A).write('current', A);
    const p = await r.start();
    const before = await r.health(A);
    await until('ptyd', () => r.ptyds().length === 1);
    for (let i = 0; i < 3; i++) {
      const h = await r.health(A);
      process.kill(h.pid, 'SIGKILL');
      await until('a new server', async () => (await r.health(A)).pid !== h.pid);
    }
    expect((await r.health(A)).pid).not.toBe(before.pid);
    expect(r.ptyds()).toHaveLength(1);
    expect(alive(r.ptyds()[0]!)).toBe(true);
    expect(fs.existsSync(path.join(r.data, 'rollback.json'))).toBe(false); // a crash of the settled release is not a rollback
    await r.stop(p);
  });

  it('starts a settled server again when it hangs, and not when it is only slow for a moment', async () => {
    const r = new Rig().release(A).write('current', A);
    const p = await r.start({ DECK_LAUNCHER_WEDGED_MS: '1800', DECK_LAUNCHER_WATCH_MS: '50', DECK_LAUNCHER_ANSWER_MS: '200', DECK_LAUNCHER_STOP_MS: '200' });
    const h = await r.health(A);
    await until('ptyd', () => r.ptyds().length === 1);
    process.kill(h.pid, 'SIGSTOP');
    await sleep(700);
    process.kill(h.pid, 'SIGCONT');
    await sleep(1400);
    expect((await r.health(A)).pid).toBe(h.pid);

    await r.get('/hang').catch(() => '');
    await until('a new server', async () => (await r.health(A)).pid !== h.pid);
    expect(alive(h.pid)).toBe(false);
    expect(r.out).toContain('server aaaaaaaaaaaa stopped answering');
    expect(r.ptyds()).toHaveLength(1);
    expect(fs.existsSync(path.join(r.data, 'rollback.json'))).toBe(false); // it had proved itself; only a person or a new release moves it
    // The new one may hang before it has answered even once.
    r.mode(A, 'silent');
    const again = await r.health(A);
    const n = r.runs().length;
    process.kill(again.pid, 'SIGKILL');
    await until('two more starts', () => r.runs().length >= n + 2);
    r.mode(A, 'ok');
    await r.health(A);
    await r.stop(p);
  });

  it('starts ptyd again when it dies, without touching the server', async () => {
    const r = new Rig().release(A).write('current', A);
    const p = await r.start();
    const h = await r.health(A);
    await until('ptyd', () => r.ptyds().length === 1);
    r.write('ptyd-die', '1');
    await until('a second ptyd', () => r.ptyds().length === 2);
    expect((await r.health(A)).pid).toBe(h.pid);
    await r.stop(p);
  });

  it('follows a ptyd the server started first', async () => {
    const r = new Rig().release(A).write('current', A);
    const own = spawn(process.execPath, [path.join(r.data, 'releases', A, 'dist/server/ptyd.js'), '--data', r.data], { stdio: 'ignore' });
    procs.add(own);
    await until('the first ptyd', () => r.ptyds().length === 1);
    const p = await r.start();
    await r.health(A);
    await until('adoption', () => r.json<Status>('launcher.json')?.ptyd?.pid === own.pid);
    await sleep(300);
    expect(r.ptyds()).toEqual([own.pid]);
    await r.stop(p);
  });

  it('forwards SIGTERM: server and empty ptyd end, the lock goes, exit 0', async () => {
    const r = new Rig().release(A).write('current', A);
    const p = await r.start();
    const h = await r.health(A);
    await until('ptyd', () => r.ptyds().length === 1);
    expect(await r.stop(p)).toBe(0);
    expect(alive(h.pid)).toBe(false);
    expect(alive(r.ptyds()[0]!)).toBe(false);
    expect(fs.existsSync(path.join(r.data, 'launcher.lock'))).toBe(false);
  });

  it('kills a server that ignores SIGTERM', async () => {
    const r = new Rig().release(A, 'stubborn').write('current', A);
    const p = await r.start({ DECK_LAUNCHER_STOP_MS: '300' });
    const h = await r.health(A);
    expect(await r.stop(p)).toBe(0);
    await until('the server to be gone', () => !alive(h.pid));
  });

  it('leaves a ptyd with shells running, and the next launcher finds it', async () => {
    const r = new Rig().release(A).write('current', A).write('shells', '1');
    const first = await r.start();
    await r.health(A);
    const [pid] = await until('ptyd', () => (r.ptyds().length === 1 ? r.ptyds() : null));
    expect(await r.stop(first)).toBe(0);
    expect(alive(pid!)).toBe(true);
    const second = await r.start();
    await r.health(A);
    expect(r.out).toContain(`keeping ptyd (pid ${pid})`);
    expect(r.json<Status>('launcher.json')?.ptyd?.pid).toBe(pid);
    await sleep(300);
    expect(r.ptyds()).toEqual([pid]);
    // An adopted ptyd that dies is noticed too.
    fs.rmSync(path.join(r.data, 'shells'));
    process.kill(pid!, 'SIGKILL');
    await until('a new ptyd', () => r.ptyds().length === 2);
    await r.stop(second);
  });

  it('recovers from its own sudden death: the old server goes, the old ptyd stays', async () => {
    const r = new Rig().release(A).write('current', A);
    const first = await r.start();
    const h = await r.health(A);
    const [pid] = await until('ptyd', () => (r.ptyds().length === 1 ? r.ptyds() : null));
    first.kill('SIGKILL');
    await until('the launcher to be gone', () => !alive(first.pid!));
    expect(alive(h.pid)).toBe(true);
    const second = await r.start();
    await until('a new server', async () => (await r.health(A)).pid !== h.pid);
    expect(alive(h.pid)).toBe(false);
    expect(r.ptyds()).toEqual([pid]);
    await r.stop(second);
  });

  it('waits for a first release instead of failing', async () => {
    const r = new Rig();
    const p = await r.start();
    await until('the hint', () => r.out.includes('run "launcher.mjs install"'));
    r.write('wanted', 'nothing-like-that'); // does not make it spin
    await until('it to be dropped', () => !fs.existsSync(path.join(r.data, 'wanted')));
    expect(p.exitCode).toBeNull();
    r.release(A);
    await r.health(A);
    await r.stop(p);
  });
});

/* --------------------------------------------------------------- updates */

describe.concurrent('switching', () => {
  it('a good update: new server, same ptyd, recorded once it has run for a while', async () => {
    const r = new Rig().release(A).release(B).write('current', A);
    const p = await r.start();
    await r.health(A);
    await until('ptyd', () => r.ptyds().length === 1);
    await r.switchTo(B);
    await r.health(B);
    expect(fs.existsSync(path.join(r.data, 'next'))).toBe(false);
    await r.confirmed(B);
    expect(r.text('previous')).toBe(A);
    expect(r.ptyds()).toHaveLength(1);
    expect(alive(r.ptyds()[0]!)).toBe(true);
    expect(fs.existsSync(path.join(r.data, 'rollback.json'))).toBe(false);
    expect(r.json<Status>('launcher.json')?.ptyd?.sha).toBe(A); // so that its release is not pruned
    await r.stop(p);
  });

  it('a release that never answers is rolled back', async () => {
    const r = new Rig().release(A).release(B, 'silent').write('current', A);
    const p = await r.start({ DECK_LAUNCHER_HEALTH_MS: '900' });
    await r.health(A);
    await until('ptyd', () => r.ptyds().length === 1);
    await r.switchTo(B);
    await until('B to have run', () => r.runs().includes(B));
    await r.health(A);
    const rb = r.json<{ sha: string; to: string; reason: string; at: number }>('rollback.json')!;
    expect(rb).toMatchObject({ sha: B, to: A });
    expect(rb.reason).toMatch(/did not answer http:\/\/127\.0\.0\.1:\d+\/healthz within/);
    expect(Math.abs(Date.now() - rb.at)).toBeLessThan(20_000);
    expect(r.text('current')).toBe(A);
    expect(fs.existsSync(path.join(r.data, 'trial.json'))).toBe(false);
    expect(r.ptyds()).toHaveLength(1);
    await r.stop(p);
  });

  it('a release that answers with an error, or as another one, is rolled back', async () => {
    const r = new Rig().release(A).release(B, 'sick').release(C, 'impostor').write('current', A);
    const p = await r.start({ DECK_LAUNCHER_HEALTH_MS: '900' });
    await r.health(A);
    await r.switchTo(B);
    await until('rollback of B', () => r.json<{ sha: string }>('rollback.json')?.sha === B);
    expect(r.json<{ reason: string }>('rollback.json')!.reason).toContain('answered 500');
    await r.health(A);
    await r.switchTo(C);
    await until('rollback of C', () => r.json<{ sha: string }>('rollback.json')?.sha === C);
    const rb = r.json<{ reason: string; earlier: { sha: string }[] }>('rollback.json')!;
    expect(rb.reason).toContain('a different release');
    expect(rb.earlier.map(e => e.sha)).toEqual([B]); // the older one stays pinned
    await r.health(A);
    await r.stop(p);
  });

  it('a crash loop is rolled back after the second crash, with the error in the reason', async () => {
    const r = new Rig().release(A).release(B, 'crash').write('current', A);
    const p = await r.start();
    await r.health(A);
    await r.switchTo(B);
    await until('rollback', () => fs.existsSync(path.join(r.data, 'rollback.json')));
    await r.health(A);
    expect(r.runs().filter(x => x === B)).toHaveLength(2);
    expect(r.json<{ reason: string }>('rollback.json')!.reason).toBe('crashed twice before it had run for a minute: exited with code 1 (Error: boom in bbb)');
    await r.stop(p);
  });

  it('one crash on trial is forgiven', async () => {
    const r = new Rig().release(A).release(B, 'crash-once').write('current', A);
    const p = await r.start();
    await r.health(A);
    await r.switchTo(B);
    await r.health(B);
    await r.confirmed(B);
    expect(fs.existsSync(path.join(r.data, 'rollback.json'))).toBe(false);
    await r.stop(p);
  });

  it('a bad release during a trial falls back to the one on trial, and from there to the last proven one', async () => {
    const r = new Rig().release(A).release(B).release(C, 'crash').write('current', A);
    const p = await r.start({ DECK_LAUNCHER_TRIAL_MS: '60000' });
    await r.health(A);
    await r.switchTo(B);
    await r.health(B);
    await until('B to count as healthy', () => r.json<Status>('launcher.json')?.server?.healthy);
    await r.switchTo(C);
    await until('rollback', () => fs.existsSync(path.join(r.data, 'rollback.json')));
    const h = await r.health(B);
    expect(r.json<{ sha: string; to: string }>('rollback.json')).toMatchObject({ sha: C, to: B });
    expect(r.json('trial.json')).toMatchObject({ sha: B, from: A, via: '' }); // it still has to prove itself
    expect(r.text('current')).toBe(A);
    fs.writeFileSync(path.join(r.data, 'releases', B, 'dist/server/mode'), 'crash');
    process.kill(h.pid, 'SIGKILL');
    await r.health(A);
    expect(r.json<{ sha: string; to: string; earlier: { sha: string }[] }>('rollback.json')).toMatchObject({ sha: B, to: A, earlier: [{ sha: C }] });
    await r.stop(p);
  });

  it('a release on trial that has already crashed is not something to fall back to', async () => {
    const r = new Rig().release(A).release(B, 'crash-once').release(C, 'crash').write('current', A);
    const p = await r.start({ DECK_LAUNCHER_TRIAL_MS: '60000' });
    await r.health(A);
    await r.switchTo(B);
    await r.health(B);
    await until('B to count as healthy', () => r.json<Status>('launcher.json')?.server?.healthy);
    await r.switchTo(C);
    await until('rollback', () => fs.existsSync(path.join(r.data, 'rollback.json')));
    await r.health(A);
    expect(r.json<{ sha: string; to: string }>('rollback.json')).toMatchObject({ sha: C, to: A });
    await r.stop(p);
  });

  it('a release that answers and then hangs is rolled back, even when the hang comes after most of its trial', async () => {
    const r = new Rig().release(A).release(B, 'hang').release(C).write('current', A);
    const p = await r.start({ DECK_LAUNCHER_SILENT_MS: '700', DECK_LAUNCHER_ANSWER_MS: '150', DECK_LAUNCHER_STOP_MS: '200', DECK_LAUNCHER_TRIAL_MS: '1200' });
    await r.health(A);
    await r.switchTo(B);
    await until('B to have answered', () => r.out.includes('server bbbbbbbbbbbb is healthy'));
    const bad = r.json<Status>('launcher.json')!.server!.pid;
    await until('a decision', () => fs.existsSync(path.join(r.data, 'rollback.json')) || r.text('current') === B);
    expect(r.text('current')).toBe(A);
    expect(r.json<{ sha: string; to: string; reason: string }>('rollback.json')).toMatchObject({ sha: B, to: A, reason: expect.stringMatching(/^stopped answering http:\/\/127\.0\.0\.1:\d+\/healthz \(no answer in/) as string });
    await r.health(A);
    expect(alive(bad)).toBe(false); // it could not act on SIGTERM
    expect(r.ptyds()).toHaveLength(1);

    // Hanging shortly before it would have been confirmed: the good answers of long ago do not count.
    await r.switchTo(C);
    await r.health(C);
    await sleep(500);
    await r.get('/hang').catch(() => '');
    await until('the end of C', () => r.json<{ sha: string }>('rollback.json')?.sha === C || r.text('current') === C);
    expect(r.text('current')).toBe(A);
    await r.stop(p);
  });

  it('a release that always crashes shortly before its minute is over is rolled back', async () => {
    const r = new Rig().release(A).release(B, 'life 900').write('current', A);
    const p = await r.start({ DECK_LAUNCHER_TRIAL_MS: '1500', DECK_LAUNCHER_STEADY_MS: '1500' });
    await r.health(A);
    await r.switchTo(B);
    await until('a decision', () => fs.existsSync(path.join(r.data, 'rollback.json')) || r.text('current') === B);
    expect(r.text('current')).toBe(A);
    expect(r.json<{ reason: string }>('rollback.json')!.reason).toMatch(/^crashed twice before it had run for a minute: exited with code 1/);
    expect(r.runs().filter(x => x === B)).toHaveLength(2);
    await r.health(A);
    await r.stop(p);
  });

  it('a later good release settles an earlier rollback', async () => {
    const r = new Rig().release(A).release(B, 'crash').release(C).write('current', A);
    const p = await r.start();
    await r.health(A);
    await r.switchTo(B);
    await until('rollback', () => fs.existsSync(path.join(r.data, 'rollback.json')));
    await r.health(A);
    await r.switchTo(C);
    await r.confirmed(C);
    expect(r.json<{ sha: string; resolvedAt?: number }>('rollback.json')).toMatchObject({ sha: B, resolvedAt: expect.any(Number) as number });
    await r.stop(p);
  });

  it('takes a waiting release when the server crashes before it could ask', async () => {
    const r = new Rig().release(A).release(B).write('current', A);
    const p = await r.start();
    const h = await r.health(A);
    r.write('next', B);
    process.kill(h.pid, 'SIGKILL');
    await r.health(B);
    await r.stop(p);
  });

  it('exit 75 without a usable next just starts the same release again', async () => {
    const r = new Rig().release(A).write('current', A);
    const p = await r.start();
    for (const next of ['', '../../../../etc', 'nothere', A, `${'x'.repeat(200)}`]) {
      const h = await r.health(A);
      if (next) r.write('next', next);
      await r.get('/exit?code=75').catch(() => '');
      await until('a new server', async () => (await r.health(A)).pid !== h.pid);
      expect(fs.existsSync(path.join(r.data, 'next'))).toBe(false);
    }
    expect(fs.existsSync(path.join(r.data, 'rollback.json'))).toBe(false);
    await r.stop(p);
  });

  it('keeps trying when there is nothing to go back to', async () => {
    const r = new Rig().release(A, 'crash').write('current', A);
    const p = await r.start();
    await until('several attempts', () => r.runs().length >= 4);
    expect(p.exitCode).toBeNull();
    r.release(A, 'ok');
    await r.health(A);
    await r.stop(p);
  });
});

describe.concurrent('after a power cut', () => {
  it('continues a trial, and gives up on one that never gets through', async () => {
    const r = new Rig().release(A).release(B).write('current', A).write('trial.json', { sha: B, from: A, at: 1, crashes: 0, boots: 1 });
    const p = await r.start();
    await r.health(B);
    await r.confirmed(B);
    await r.stop(p);

    const s = new Rig().release(A).release(B).write('current', A).write('trial.json', { sha: B, from: A, at: 1, crashes: 0, boots: 3 });
    const q = await s.start();
    await s.health(A);
    expect(s.json<{ reason: string }>('rollback.json')!.reason).toContain('restarted three times');
    await s.stop(q);
  });

  it('restarting the service on purpose does not count against a trial', async () => {
    const r = new Rig().release(A).release(B).write('current', A).write('next', B);
    for (let i = 0; i < 4; i++) {
      const p = await r.start({ DECK_LAUNCHER_TRIAL_MS: '60000' });
      await r.health(B);
      expect(await r.stop(p)).toBe(0);
    }
    expect(r.text('rollback.json')).toBe('');
    expect(r.json('trial.json')).toMatchObject({ sha: B, from: A });
  });

  it('a rollback by hand while the service was stopped in the middle of a trial wins over the trial', async () => {
    const r = new Rig().release(A).release(B).write('current', A).write('next', B);
    const p = await r.start({ DECK_LAUNCHER_TRIAL_MS: '60000' });
    await r.health(B);
    await r.stop(p);
    expect(r.json('trial.json')).toMatchObject({ sha: B, from: A });
    const rb = await r.cli(['rollback']), n = r.runs().length;
    const q = await r.start();
    await r.health(A);
    await r.confirmed(A);
    expect(r.runs().slice(n)).toEqual([A]);
    expect(r.json<{ sha: string }>('rollback.json')!.sha).toBe(B);
    for (const f of ['next', 'wanted', 'trial.json']) expect(fs.existsSync(path.join(r.data, f))).toBe(false);
    expect(rb.status).toBe(0);
    expect(rb.stdout).toContain('next time the service starts');
    await r.stop(q);
  });

  it('a newer release that was ready takes the place of an unfinished trial, with the same way back', async () => {
    const r = new Rig().release(A).release(B).release(C, 'crash').write('current', A).write('trial.json', { sha: B, from: A, at: 1, crashes: 0, boots: 1 }).write('next', C);
    const p = await r.start();
    await r.health(A);
    expect(r.runs()).toEqual([C, C, A]);
    expect(r.json<{ sha: string; to: string }>('rollback.json')).toMatchObject({ sha: C, to: A });
    await r.stop(p);
  });

  it('a log that nobody reads any more does not end it', async () => {
    const r = new Rig().release(A).write('current', A);
    const p = await r.start();
    await r.health(A);
    p.stdout!.destroy();
    p.stderr!.destroy();
    for (let i = 0; i < 2; i++) {
      const h = await r.health(A);
      process.kill(h.pid, 'SIGKILL'); // makes it log
      await until('a new server', async () => (await r.health(A)).pid !== h.pid);
    }
    expect(p.exitCode).toBeNull();
    await r.stop(p);
  });

  it('starts a release that was ready', async () => {
    const r = new Rig().release(A).release(B).write('current', A).write('next', B);
    const p = await r.start();
    await r.health(B);
    expect(r.runs()).not.toContain(A);
    await r.confirmed(B);
    await r.stop(p);
  });

  it('a current release that is gone gives way to the previous one, then to whatever is on disk', async () => {
    const r = new Rig().release(B).release(C).write('current', A).write('previous', C);
    const p = await r.start();
    await r.health(C);
    expect(r.text('current')).toBe(C);
    await r.stop(p);
    const s = new Rig().release(B).write('current', 'garbage/..').write('trial.json', '{"sha":"../x"');
    const q = await s.start();
    await s.health(B);
    await s.stop(q);
  });
});

describe.concurrent('commands', () => {
  it('rollback by hand goes back and pins what it left', async () => {
    const r = new Rig().release(A).release(B).write('current', A);
    const p = await r.start();
    await r.health(A);
    expect((await r.cli(['rollback'])).status).toBe(1); // nothing to go back to yet
    await r.switchTo(B);
    await r.confirmed(B);
    const done = await r.cli(['rollback']);
    expect(done.stdout).toContain(A);
    expect(r.json<Status>('launcher.json')!.server!.sha).toBe(A); // it has happened by the time it says so
    await r.health(A);
    await r.confirmed(A);
    const rb = r.json<{ sha: string; to: string; reason: string; resolvedAt?: number }>('rollback.json')!;
    expect(rb).toMatchObject({ sha: B, to: A, reason: 'rolled back by hand' });
    expect(rb.resolvedAt).toBeUndefined();
    await r.stop(p);
  });

  it('rollback by hand during a trial goes to the release before it, and stays there', async () => {
    const r = new Rig().release(A).release(B).release(C).write('current', A).write('previous', C);
    const p = await r.start({ DECK_LAUNCHER_TRIAL_MS: '60000' });
    await r.health(A);
    await r.switchTo(B);
    await r.health(B);
    expect((await r.cli(['rollback'])).stdout).toContain(A);
    await r.health(A);
    expect((await r.cli(['rollback', 'nope'])).status).toBe(1);
    expect((await r.cli(['rollback', '../../x'])).status).toBe(1);
    expect(r.json<{ sha: string; to: string }>('rollback.json')).toMatchObject({ sha: B, to: A });
    await r.stop(p);
  });

  it('rollback by hand works on a server that hangs, and says so only once it is done', async () => {
    const r = new Rig().release(A).release(B).write('current', A);
    const p = await r.start();
    await r.health(A);
    await r.switchTo(B);
    await r.confirmed(B);
    const { pid } = await r.health(B);
    await r.get('/hang').catch(() => '');
    const done = await r.cli(['rollback']);
    expect(done).toMatchObject({ status: 0, stderr: '' });
    expect(alive(pid)).toBe(false);
    expect(r.json<Status>('launcher.json')!.server!.sha).toBe(A);
    await r.health(A);
    expect(r.json<{ sha: string; to: string }>('rollback.json')).toMatchObject({ sha: B, to: A });
    await r.stop(p);
  });

  it('rollback by hand does not wait out the pause between two crashes', async () => {
    const r = new Rig().release(A).release(B, 'crash').write('current', B).write('previous', A);
    const p = await r.start({ DECK_LAUNCHER_BACKOFF_MS: '60000', DECK_LAUNCHER_BACKOFF_MAX_MS: '60000' });
    await until('the crash', () => r.out.includes('exited with code 1'));
    expect((await r.cli(['rollback'])).status).toBe(0);
    await r.health(A);
    expect(r.runs()).toEqual([B, A]);
    await r.stop(p);
  });

  it('a rollback by hand wins over an update that is ready at the same moment', async () => {
    const r = new Rig().release(A).release(B).release(C).write('current', B).write('previous', A);
    const p = await r.start();
    await r.health(B);
    r.write('next', C);
    expect((await r.cli(['rollback'])).stdout).toContain(A);
    await r.health(A);
    await r.confirmed(A);
    expect(r.runs()).toEqual([B, A]);
    expect(fs.existsSync(path.join(r.data, 'next'))).toBe(false);
    await r.stop(p);
  });

  it('works with the bare environment launchd and systemd give', async () => {
    const r = new Rig().release(A).write('current', A);
    fs.mkdirSync(path.join(r.dir, '.local/bin'), { recursive: true });
    const claude = path.join(r.dir, '.local/bin/claude');
    fs.writeFileSync(claude, '#!/bin/sh\necho 1\n', { mode: 0o755 });
    fs.mkdirSync(path.join(r.dir, 'c'), { recursive: true });
    const p1 = await freePort();
    r.port = p1;
    fs.writeFileSync(path.join(r.dir, 'c/env'), `# settings\nexport DECK_HOST_NAME="Test box"\nDECK_PORT=${p1}\n`);
    const p = spawn(process.execPath, [LAUNCHER, '--data', r.data], {
      cwd: '/', stdio: 'ignore', env: { HOME: r.dir, DECK_CONFIG: path.join(r.dir, 'c'), CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', ANTHROPIC_BASE_URL: 'x', DECK_LAUNCHER_POLL_MS: '25' },
    });
    procs.add(p);
    await r.health(A);
    const env = r.json<Record<string, string>>('env.json')!;
    expect(env.DECK_CLAUDE_BIN).toBe(claude);
    expect(env.PATH!.split(':')).toEqual(expect.arrayContaining([path.join(r.dir, '.local/bin'), '/usr/bin', '/bin']));
    expect(fs.existsSync(env.DECK_NODE!)).toBe(true);
    expect(env).toMatchObject({ DECK_HOST_NAME: 'Test box', DECK_LAUNCHER: String(p.pid), DECK_RELEASE: A, DECK_DATA: r.data, HOME: r.dir });
    expect(env.LANG).toMatch(/UTF-8/);
    for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_BASE_URL', 'DECK_LAUNCHER_POLL_MS']) expect(env[k]).toBeUndefined();
    await r.stop(p);
  });

  it('install builds the first release from a checkout, copies itself and writes the service file', async () => {
    const r = new Rig();
    const repo = path.join(r.dir, 'checkout'), service = path.join(r.dir, 'svc');
    for (const d of ['scripts', 'deploy']) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.copyFileSync(LAUNCHER, path.join(repo, 'scripts/launcher.mjs'));
    for (const f of ['launchd.plist.template', 'deck.service.template']) fs.copyFileSync(path.join(ROOT, 'deploy', f), path.join(repo, 'deploy', f));
    fs.writeFileSync(path.join(repo, 'server.js'), SERVER);
    fs.writeFileSync(path.join(repo, 'scripts/build.mjs'), `import fs from 'node:fs'; fs.mkdirSync('dist/server', { recursive: true }); fs.copyFileSync('server.js', 'dist/server/main.js'); fs.writeFileSync('dist/server/package.json', '{"type":"module"}'); fs.writeFileSync('dist/server/mode', 'ok'); fs.writeFileSync('dist/build.json', JSON.stringify({ sha: process.argv[process.argv.indexOf('--sha') + 1] }));`);
    fs.writeFileSync(path.join(repo, 'scripts/smoke.mjs'), `import fs from 'node:fs'; fs.writeFileSync('smoked', '1');`);
    const env = { ...r.env(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const git = (...a: string[]): string => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env }).trim();
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    git('remote', 'add', 'origin', 'https://me:secret@example.invalid/x.git');
    fs.writeFileSync(path.join(repo, 'server.js'), 'not committed, must not be used');
    const sha = git('rev-parse', 'HEAD');

    const install = (...a: string[]): Promise<Ran> => new Promise(resolve => {
      const c = spawn(process.execPath, [path.join(repo, 'scripts/launcher.mjs'), 'install', ...a, '--data', r.data, '--service-dir', service], { env: { ...env, DECK_PORT: String(r.port) }, stdio: ['ignore', 'pipe', 'pipe'] });
      procs.add(c);
      let stdout = '', stderr = '';
      c.stdout.on('data', d => { stdout += d; });
      c.stderr.on('data', d => { stderr += d; });
      c.once('close', status => { procs.delete(c); resolve({ status, stdout, stderr }); });
    });
    const out = await install();
    expect(out.stderr).toBe('');
    expect(out.status).toBe(0);
    expect(out.stdout).not.toContain('secret');
    expect(r.text('current')).toBe(sha);
    expect(r.text('remote')).toBe('https://me:secret@example.invalid/x.git');
    expect(fs.statSync(path.join(r.data, 'remote')).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(r.data, 'releases', sha, 'smoked'))).toBe(true);
    expect(fs.readdirSync(path.join(r.data, 'releases'))).toEqual([sha]);
    expect(fs.readFileSync(path.join(r.data, 'launcher.mjs'), 'utf8')).toBe(mod.LOADER);
    expect(fs.readFileSync(path.join(r.data, 'launcher-current.mjs'), 'utf8')).toBe(fs.readFileSync(LAUNCHER, 'utf8'));
    const file = path.join(service, process.platform === 'darwin' ? 'deck.plist' : 'deck.service');
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(path.join(r.data, 'launcher.mjs'));
    expect(text).not.toMatch(/@[A-Z]+@/);
    if (process.platform === 'darwin') expect(spawnSync('/usr/bin/plutil', ['-lint', file]).status).toBe(0);

    // Again: nothing is rebuilt.
    const again = await install();
    expect(again.status).toBe(0);
    expect(again.stdout).not.toContain('> build');
    const p = await r.start({}, path.join(r.data, 'launcher.mjs'));
    await r.health(sha);

    // Asked to, it builds the checked out commit beside what is there and switches to it: the way out of a release that cannot update itself.
    fs.writeFileSync(path.join(repo, 'server.js'), `${SERVER}\n// fixed\n`);
    git('commit', '-q', '-a', '-m', 'second');
    const fixed = git('rev-parse', 'HEAD'), { pid } = await r.health(sha);
    await r.get('/hang').catch(() => '');
    const built = await install('--build');
    expect(built).toMatchObject({ status: 0, stderr: '' });
    expect(built.stdout).toContain('> build');
    expect(alive(pid)).toBe(false);
    await r.health(fixed);
    await r.confirmed(fixed);
    expect(r.text('previous')).toBe(sha);
    expect((await install('--build')).stdout).not.toContain('> build'); // that is what runs already
    expect((await r.health(fixed)).sha).toBe(fixed);
    await r.stop(p);

    // Without a running launcher it takes effect at the next start.
    fs.writeFileSync(path.join(repo, 'server.js'), `${SERVER}\n// more\n`);
    git('commit', '-q', '-a', '-m', 'third');
    const third = git('rev-parse', 'HEAD');
    expect((await install('--build')).status).toBe(0);
    const q = await r.start({}, path.join(r.data, 'launcher.mjs'));
    await r.health(third);
    await r.confirmed(third);
    await r.stop(q);
  });
});

/* ------------------------------------------------- the launcher's own file */

describe.concurrent('its own copy in the data dir', () => {
  const text = fs.readFileSync(LAUNCHER, 'utf8');
  /** What install leaves behind. */
  const installed = (r: Rig): { loader: string; now: () => string; put: (sha: string, t: string) => void; has: (n: string) => boolean } => {
    fs.writeFileSync(path.join(r.data, 'launcher.mjs'), mod.LOADER);
    fs.writeFileSync(path.join(r.data, 'launcher-current.mjs'), text);
    return {
      loader: path.join(r.data, 'launcher.mjs'),
      now: () => fs.readFileSync(path.join(r.data, 'launcher-current.mjs'), 'utf8'),
      put: (sha, t) => { const d = path.join(r.data, 'releases', sha, 'scripts'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'launcher.mjs'), t); },
      has: n => fs.existsSync(path.join(r.data, n)),
    };
  };
  const ended = (p: ChildProcess): Promise<number | null> => new Promise(done => { if (p.exitCode !== null) done(p.exitCode); else p.once('exit', done); });

  it('follows the releases, and is proven by running', async () => {
    const r = new Rig().release(A).release(B).release(C).write('current', A);
    const own = installed(r);
    own.put(B, `${text}\n// newer\n`);
    const p = await r.start({}, own.loader);
    await r.health(A);
    await r.switchTo(B);
    await r.confirmed(B);
    await until('the copy', () => own.now().endsWith('// newer\n'));
    expect(own.has('launcher-trial')).toBe(true);
    expect(r.text('launcher-previous.mjs')).toBe(text.trim());
    // One that does not even start is refused.
    own.put(C, 'this is not javascript');
    await r.switchTo(C);
    await r.confirmed(C);
    await until('the refusal', () => r.out.includes('the new launcher does not run'));
    expect(own.now().endsWith('// newer\n')).toBe(true);
    await r.stop(p);
    expect(own.has('launcher-trial')).toBe(true); // what ran until now was the old one

    const q = await r.start({}, own.loader);
    await r.health(C);
    await until('it to be proven', () => !own.has('launcher-trial'));
    expect(own.now().endsWith('// newer\n')).toBe(true);
    await r.stop(q);
  });

  it('a new one that does not come up gives way to the one before it, and is not taken again', async () => {
    const r = new Rig().release(A).release(B).release(C).write('current', A);
    const own = installed(r), broken = text.replace('const held = takeLock(', 'const held = takeLok('); // answers --version, and dies as soon as it runs
    expect(broken).not.toBe(text);
    own.put(B, broken);
    own.put(C, broken);
    const p = await r.start({}, own.loader);
    await r.health(A);
    await r.switchTo(B);
    await r.confirmed(B);
    await until('the copy', () => own.now() === broken);
    await r.stop(p);

    // What launchd and systemd do with it: start it again and again.
    const codes: (number | null)[] = [];
    for (let i = 0; i < 2; i++) codes.push(await ended(await r.start({}, own.loader)));
    expect(codes).toEqual([1, 1]);
    const q = await r.start({}, own.loader);
    await r.health(B);
    expect(own.now()).toBe(text);
    expect(own.has('launcher-trial')).toBe(false);
    await r.switchTo(C);
    await r.confirmed(C);
    await sleep(200);
    expect(own.now()).toBe(text);
    await r.stop(q);
  });

  it('one that cannot even be loaded gives way at once', async () => {
    const r = new Rig().release(A).write('current', A);
    const own = installed(r);
    r.write('launcher-previous.mjs', text).write('launcher-trial', '0').write('launcher-current.mjs', 'this is not javascript');
    const p = await r.start({}, own.loader);
    await r.health(A);
    expect(own.now()).toBe(text);
    await r.stop(p);
    // Nor one that lacks what the loader calls; and without an earlier one the error is simply shown.
    r.write('launcher-previous.mjs', text).write('launcher-current.mjs', 'export const nothing = 1;');
    const q = await r.start({}, own.loader);
    await r.health(A);
    await r.stop(q);
    r.write('launcher-current.mjs', 'export const nothing = 1;');
    r.out = '';
    expect(await ended(await r.start({}, own.loader))).toBe(1);
    expect(r.out).toContain('has no start()');
  });

  it('stopping the service, or starting it twice, does not count against a new one', async () => {
    const r = new Rig().release(A).write('current', A);
    const own = installed(r);
    r.write('launcher-previous.mjs', '// the one before').write('launcher-trial', '0');
    for (let i = 0; i < 3; i++) {
      const p = await r.start({ DECK_LAUNCHER_TRIAL_MS: '60000' }, own.loader);
      await r.health(A);
      expect(await ended(await r.start({}, own.loader))).toBe(3); // a second one, refused
      await r.stop(p);
    }
    expect(own.now()).toBe(text);
    expect(r.text('launcher-trial')).toBe('0');
  });

  it('takes commands through the loader, and does not count them as starts', async () => {
    const r = new Rig().release(A).write('current', A);
    const own = installed(r);
    r.write('launcher-previous.mjs', '// the one before').write('launcher-trial', '1');
    const cli = (...a: string[]): { status: number | null; stdout: string; stderr: string } => spawnSync(process.execPath, [own.loader, ...a, '--data', r.data], { encoding: 'utf8', env: r.env() });
    for (let i = 0; i < 3; i++) expect(cli('status')).toMatchObject({ status: 1, stdout: expect.stringContaining(`"current": "${A}"`) as string });
    expect(cli('install')).toMatchObject({ status: 2, stderr: expect.stringContaining('from a checkout') as string });
    expect(cli('--version').stdout.trim()).toBe(String(mod.VERSION));
    expect(r.text('launcher-trial')).toBe('1');
    expect(own.now()).toBe(text);
  });
});

/* ----------------------------------------------------------------- pieces */

describe('pieces', () => {
  const tmp = (): string => { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'chp-')); made.push(d); return d; };
  const exe = (f: string): string => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 }); return f; };

  it('reads an env file', () => {
    expect(mod.parseEnvFile('# c\nA=1\n export B = "two words" \nC=\'x=y\'\n  #D=4\nnot a line\nE=\n')).toEqual({ A: '1', B: 'two words', C: 'x=y', E: '' });
  });

  it('looks for programs in the person\'s places, theirs first, each once', () => {
    const dirs = mod.searchDirs({ DECK_PATH: '/mine', PATH: '/usr/bin:relative::/bin:/usr/bin' }, '/h', () => true);
    expect(dirs.slice(0, 3)).toEqual(['/mine', '/usr/bin', '/bin']);
    expect(dirs).toContain('/h/.local/bin');
    expect(dirs).toContain('/opt/homebrew/bin');
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(dirs.every(d => path.isAbsolute(d))).toBe(true);
    expect(mod.searchDirs({ PATH: '/nope' }, '/h', d => d === '/bin')).toEqual(['/bin']);
  });

  it('prefers a node path that survives an upgrade', () => {
    const d = tmp(), cellar = exe(path.join(d, 'Cellar/node/23/bin/node')), brew = path.join(d, 'brew');
    fs.mkdirSync(brew);
    fs.symlinkSync(cellar, path.join(brew, 'node'));
    const other = exe(path.join(d, 'other/node'));
    expect(mod.findNode({}, [path.dirname(other), brew], 'node', cellar)).toBe(path.join(brew, 'node'));
    expect(mod.findNode({}, [], path.join(brew, 'node'), cellar)).toBe(path.join(brew, 'node'));
    expect(mod.findNode({}, [], 'node', cellar)).toBe(cellar);
    expect(mod.findNode({ DECK_NODE: other }, [brew], 'node', cellar)).toBe(other);
    expect(mod.findNode({ DECK_NODE: '/gone' }, [path.dirname(other)], 'node', '/also/gone')).toBe(other);
  });

  it('finds claude', () => {
    const d = tmp(), claude = exe(path.join(d, 'bin/claude')), local = exe(path.join(d, 'h/.claude/local/claude'));
    expect(mod.findClaude({}, [path.dirname(claude)], path.join(d, 'h'))).toBe(claude);
    expect(mod.findClaude({}, [], path.join(d, 'h'))).toBe(local);
    expect(mod.findClaude({ DECK_CLAUDE_BIN: '/x/claude' }, [path.dirname(claude)], d)).toBe('/x/claude');
    expect(mod.findClaude({}, [], d)).toBe('');
  });

  it('keeps a CLAUDE_CONFIG_DIR the person set, unless it came from a session', () => {
    expect(mod.childEnv({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/x' }, '/h').env.CLAUDE_CONFIG_DIR).toBe('/x');
    expect(mod.childEnv({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/x', CLAUDECODE: '1' }, '/h').env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('checks health where the server always listens', () => {
    expect(mod.healthTarget({})).toEqual({ host: '127.0.0.1', port: 7433 });
    expect(mod.healthTarget({ DECK_BIND: '100.64.0.1', DECK_PORT: '9' })).toEqual({ host: '127.0.0.1', port: 9 });
    expect(mod.healthTarget({ DECK_BIND: '0.0.0.0' }).host).toBe('127.0.0.1');
    expect(mod.healthTarget({ DECK_BIND: '::' }).host).toBe('::1');
    expect(mod.healthTarget({ DECK_BIND: '100.64.0.1, 127.0.0.2' }).host).toBe('127.0.0.2');
  });

  it('picks the telling line of a crash', () => {
    const f = path.join(tmp(), 'log');
    fs.writeFileSync(f, 'older Error: not this one\n');
    const from = fs.statSync(f).size;
    fs.appendFileSync(f, 'starting\n/x/main.js:3\n  throw e;\n  ^\n\n\x1b[31mError: Cannot find module "ws"\x1b[0m\n    at foo (bar.js:1:2)\n  code: 1\n}\n\nNode.js v23.10.0\n');
    expect(mod.errorLine(f, from)).toBe('Error: Cannot find module "ws"');
    expect(mod.errorLine(f, 1e9)).toContain('Error');
    expect(mod.errorLine('/nope', 0)).toBe('');
  });

  it('fills the service templates with awkward paths', () => {
    const values = { NODE: '/opt/a&b/node', LAUNCHER: '/Users/x y/launcher.mjs', DATA: '/Users/x y', CONFIG: '/c', HOME: '/h', PATH: '/a%b:/c', LOG: '/l' };
    const plist = mod.renderService(fs.readFileSync(path.join(ROOT, 'deploy/launchd.plist.template'), 'utf8'), values, s => s.replace(/&/g, '&amp;'));
    expect(plist).toContain('<string>/opt/a&amp;b/node</string>');
    expect(plist).not.toMatch(/@[A-Z]+@/);
    const unit = mod.renderService(fs.readFileSync(path.join(ROOT, 'deploy/deck.service.template'), 'utf8'), values, s => s.replace(/%/g, '%%'));
    expect(unit).toContain('"/Users/x y/launcher.mjs"');
    expect(unit).toContain('/a%%b:/c');
    expect(unit).not.toMatch(/@[A-Z]+@/);
    // Stopping or restarting the service must not take Claude's own background sessions with it.
    expect(unit).toMatch(/^KillMode=process$/m);
    expect(unit).toMatch(/^OOMPolicy=continue$/m);
    expect(plist).toContain('<key>AbandonProcessGroup</key>');
  });

  it('the lock: ours, held, stale, reused pid, half written', () => {
    const f = path.join(tmp(), 'lock');
    const other = spawn('/bin/sleep', ['20'], { stdio: 'ignore' });
    procs.add(other);
    const me = { pid: process.pid, start: mod.procStart(process.pid), at: 1 };
    expect(me.start).not.toBe('');
    expect(mod.takeLock(f, me)).toBeNull();
    expect(mod.takeLock(f, me)).toBeNull();
    fs.writeFileSync(f, JSON.stringify({ pid: other.pid, start: mod.procStart(other.pid!) }));
    expect(mod.takeLock(f, me)).toMatchObject({ pid: other.pid });
    fs.writeFileSync(f, JSON.stringify({ pid: other.pid, start: 'another boot' })); // the pid lives, but it is someone else
    expect(mod.takeLock(f, me)).toBeNull();
    fs.writeFileSync(f, JSON.stringify({ pid: 999_999_9, start: 'x' }));
    expect(mod.takeLock(f, me)).toBeNull();
    fs.writeFileSync(f, '');
    fs.utimesSync(f, 1, 1);
    expect(mod.takeLock(f, me)).toBeNull();
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toMatchObject({ pid: process.pid });
    expect(mod.takeLock('/nonexistent-dir/lock', me)).toBeNull(); // a disk that cannot be written to does not keep the deck down
  });

  it('asks a socket who is there', async () => {
    const d = tmp(), sock = path.join(d, 's');
    expect(await mod.askPtyd(sock)).toBe(0);
    const s = net.createServer(c => { c.on('error', () => {}); c.on('data', () => c.write('not a frame at all, only text')); });
    await new Promise<void>(r => { s.listen(sock, r); });
    expect(await mod.askPtyd(sock, 200)).toBe(0);
    await new Promise<void>(r => { s.close(() => r()); });
  });
});
