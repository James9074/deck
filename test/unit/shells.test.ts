import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pidAlive } from '../../server/alive.ts';
import type { ShellInfo } from '../../shared/types.ts';
import { silentLog } from '../../server/log.ts';
import { PtyHost } from '../../server/ptyd/main.ts';
import type { PtyHostOptions } from '../../server/ptyd/main.ts';
import { FRAME, FrameDecoder, HEADER, encodeCtrl, parseCtrl, ptydPaths } from '../../server/ptyd/protocol.ts';
import type { Handler, Router, Services } from '../../server/services.ts';
import { ShellError, createShells, ptydCommand, register } from '../../server/shells.ts';
import type { Shells, ShellsOptions } from '../../server/shells.ts';
import type { FlowTermHandle } from '../../server/term.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { Terminal: Headless } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');
const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until<T>(what: string, f: () => T | Promise<T>, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const alive = pidAlive;

let dir: string, home: string, all: Shells[], hosts: PtyHost[], kids: ChildProcess[], ptyds: Set<number>, launches: number;
const env = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: home, DECK_SHELL: '/bin/sh', PS1: '$ ', LANG: 'en_US.UTF-8' });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'sh-')));
  home = join(dir, 'home');
  mkdirSync(home);
  all = [];
  hosts = [];
  kids = [];
  ptyds = new Set();
  launches = 0;
});
afterEach(async () => {
  for (const s of all) { const pid = s.status().pid; if (pid && pid !== process.pid) ptyds.add(pid); }
  for (const k of kids) k.kill('SIGKILL');
  for (const s of all) s.stop();
  for (const h of hosts) {
    for (const s of h.shells.values()) if (s.alive) { try { process.kill(s.pid, 'SIGKILL'); } catch { /* gone */ } }
    await until('shells to end', () => !h.liveCount());
    h.shutdown('test over');
  }
  for (const p of ptyds) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  await until('processes to end', () => ![...ptyds].some(alive));
  // One that lost the race to start may still be coming up.
  await until('every ptyd to have settled', () => ptydLog().split(/started, protocol|another ptyd is running|could not start/).length > launches);
  for (const m of ptydLog().matchAll(/\[(\d+)\] started/g)) { const p = Number(m[1]); if (alive(p)) process.kill(p, 'SIGKILL'); }
  rmSync(dir, { recursive: true, force: true });
});

const ptydLog = (): string => (existsSync(ptydPaths(dir).log) ? readFileSync(ptydPaths(dir).log, 'utf8') : '');
const client = (o: ShellsOptions = {}): Shells => {
  const log = { ...silentLog, info: (m: string) => { if (m === 'starting ptyd' && !o.entry) launches++; } };
  const s = createShells({ dataDir: dir, hostId: 'mac' }, log, { env: env(), ...o });
  all.push(s);
  return s;
};
const hosted = async (o: Partial<PtyHostOptions> = {}): Promise<PtyHost> => {
  const h = new PtyHost({ dataDir: dir, env: env(), ...o });
  expect(await h.start()).toBe('started');
  hosts.push(h);
  return h;
};
const script = (s: Shells, body: string): Promise<ShellInfo> => s.create({ cols: 80, rows: 24, command: ['/bin/sh', '-c', body] });

interface Watch { h: FlowTermHandle; out: string; exit?: number | null; sizes: [number, number][]; screen(): Promise<string> }
async function watch(s: Shells, id: string, cols = 80, rows = 24): Promise<Watch> {
  const h = await s.open(id, cols, rows);
  const chunks: Buffer[] = [];
  const w: Watch = {
    h, sizes: [],
    get out() { return Buffer.concat(chunks).toString('utf8'); },
    async screen() {
      const t = new Headless({ cols: h.cols, rows: h.rows, scrollback: 5000, allowProposedApi: true, logLevel: 'off' });
      await new Promise<void>(r => { t.write(Buffer.concat(chunks), r); });
      return Array.from({ length: t.buffer.active.length }, (_, y) => t.buffer.active.getLine(y)!.translateToString(true)).join('\n').trimEnd();
    },
  };
  h.onData(d => { chunks.push(Buffer.from(d as Uint8Array)); });
  h.onExit(c => { w.exit = c; });
  h.onSize((c, r) => { w.sizes.push([c, r]); });
  chunks.push(Buffer.from(await h.snapshot()));
  return w;
}

describe('starting ptyd', () => {
  it('starts it when nobody else did, and leaves it running', async () => {
    const s = client();
    await s.start();
    expect(s.status()).toMatchObject({ state: 'ready' });
    const pid = s.status().pid!;
    ptyds.add(pid);
    expect(pid).not.toBe(process.pid);
    s.stop();
    expect(s.status().state).toBe('stopped');
    await sleep(100);
    expect(alive(pid)).toBe(true);
    const again = client();
    await again.start();
    expect(again.status().pid).toBe(pid);
  });

  it('starts only one when several servers start at once', async () => {
    const several = [client(), client(), client()];
    await Promise.all(several.map(s => s.start()));
    await until('all ready', () => several.every(s => s.status().state === 'ready'));
    expect(new Set(several.map(s => s.status().pid)).size).toBe(1);
    await until('the others to give up', () => ptydLog().split('another ptyd is running').length === launches);
    expect(ptydLog().match(/started, protocol/g)).toHaveLength(1);
    expect(alive(several[0]!.status().pid!)).toBe(true);
  });

  it('waits for the launcher first', async () => {
    const s = client({ graceMs: 60_000, readyMs: 300 });
    await s.start(); // gives up waiting without failing
    expect(s.status().state).toBe('connecting');
    await expect(s.create({ cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'unavailable' });
    await expect(s.open('x', 80, 24)).rejects.toMatchObject({ code: 'unavailable' });
    await expect(s.kill('x')).rejects.toMatchObject({ code: 'unavailable' });
    await hosted();
    await until('ready', () => s.status().state === 'ready');
  });

  it('does not start anything when told not to', async () => {
    const s = client({ autoStart: false, readyMs: 200 });
    await s.start();
    expect(existsSync(join(dir, 'ptyd'))).toBe(false);
  });

  it('leaves the server running when the data directory cannot hold a socket', async () => {
    const s = createShells({ dataDir: `/${'x'.repeat(120)}`, hostId: 'mac' }, silentLog, { env: env() });
    await s.start();
    expect(s.list()).toEqual([]);
    expect(s.status().error).toMatch(/too long/);
    await expect(s.create({ cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'unavailable' });
    s.stop();
  });

  it('says what is wrong when it cannot be started', async () => {
    const bad = join(dir, 'bad.js');
    writeFileSync(bad, 'process.exit(9)');
    const s = client({ entry: bad, readyMs: 300 });
    await s.start();
    await until('the reason', () => s.status().error);
    await expect(s.create({ cols: 80, rows: 24 })).rejects.toThrow(/exit code 9/);
    const none = client({ entry: join(dir, 'missing.js'), readyMs: 300 });
    await none.start();
    await expect(none.create({ cols: 80, rows: 24 })).rejects.toThrow(/not part of this build/);
  });

  it('starts a new one when ptyd dies, and drops the shells that died with it', async () => {
    const s = client();
    await s.start();
    const first = s.status().pid!;
    ptyds.add(first);
    const sh = await script(s, 'echo up; sleep 60');
    const w = await watch(s, sh.id);
    process.kill(first, 'SIGKILL');
    await until('new ptyd', () => s.status().state === 'ready' && s.status().pid !== first);
    ptyds.add(s.status().pid!);
    await until('empty list', () => s.list().length === 0);
    await until('exit', () => w.exit !== undefined);
    expect(w.exit).toBeNull();
    expect((await script(s, 'sleep 60')).alive).toBe(true);
  });

  it('finds ptyd in a working copy and in a release', () => {
    expect(ptydCommand()!.args).toEqual(['--import', expect.stringMatching(/^file:.*tsx/), join(root, 'server/ptyd/main.ts')]);
    const rel = join(dir, 'dist/server');
    mkdirSync(rel, { recursive: true });
    expect(ptydCommand(undefined, rel)).toBeNull();
    writeFileSync(join(rel, 'ptyd.js'), '');
    expect(ptydCommand(undefined, rel)!.args.at(-1)).toBe(join(rel, 'ptyd.js'));
    expect(ptydCommand(join(dir, 'nope.js'))).toBeNull();
  });
});

describe('a server that is killed', () => {
  it('finds its shells again, with their scrollback', async () => {
    // A server in a process of its own, as a real one: it starts ptyd, opens a shell, and is then killed the hard way.
    const file = join(dir, 'server.ts');
    writeFileSync(file, `
      const { createShells } = await import(${JSON.stringify(pathToFileURL(join(root, 'server/shells.ts')).href)});
      const log = { info() {}, warn() {}, error() {} };
      const s = createShells({ dataDir: ${JSON.stringify(dir)}, hostId: 'mac' }, log, { env: process.env });
      await s.start();
      const sh = await s.create({ cols: 100, rows: 30 });
      const h = await s.open(sh.id, 100, 30);
      let out = '';
      h.onData(d => {
        out += Buffer.from(d).toString('utf8');
        if (/counted 400[^]*pid is \\d+/.test(out)) process.stdout.write(JSON.stringify({ id: sh.id, ptyd: s.status().pid, out }) + '\\n');
      });
      await h.snapshot();
      h.write('MARK=still-h\\u00e9re; i=0; while [ $i -le 400 ]; do echo "counted $i"; i=$((i+1)); done; echo "pid is $$"; cd /\\r');
      setInterval(() => {}, 1000);
    `);
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    const server = spawn(process.execPath, ['--import', ptydCommand()!.args[1]!, file], { env: env(), stdio: ['ignore', 'pipe', 'inherit'] });
    kids.push(server);
    let text = '';
    server.stdout.on('data', d => { text += String(d); });
    const line = await until('the first server', () => text.split('\n').find(l => l.startsWith('{') && l.endsWith('}')), 15_000);
    const before = JSON.parse(line) as { id: string; ptyd: number; out: string };
    ptyds.add(before.ptyd);
    const pid = /counted 400[^]*pid is (\d+)/.exec(before.out)![1]!;

    server.kill('SIGKILL');
    await new Promise(r => { server.once('exit', r); });
    expect(alive(before.ptyd)).toBe(true);

    const s = client({ autoStart: false });
    await s.start();
    expect(s.status().pid).toBe(before.ptyd);
    expect(s.list()).toMatchObject([{ id: before.id, host: 'mac', alive: true, cols: 100, rows: 30 }]);
    const w = await watch(s, before.id, 100, 30);
    const screen = await w.screen();
    for (const n of [0, 1, 200, 400]) expect(screen).toContain(`counted ${n}\n`);
    expect(screen).toContain(`pid is ${pid}`);
    w.h.write('echo "$MARK $$ $PWD"\r');
    await until('the same shell', () => w.out.includes(`still-hére ${pid} /`));
  });
});

describe('shells', () => {
  it('creates, lists, opens and removes', async () => {
    await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const lists: number[] = [];
    const off = s.onChange(l => lists.push(l.length));
    const sh = await s.create({ cwd: '/', cols: 1000, rows: 1 });
    expect(sh).toEqual({ id: expect.stringMatching(/^[0-9a-f]{12}$/), host: 'mac', cwd: '/', title: 'sh', startedAt: expect.any(Number), alive: true, cols: 400, rows: 5 });
    expect(s.list()).toEqual([sh]);
    const w = await watch(s, sh.id);
    expect([w.h.cols, w.h.rows]).toEqual([80, 24]);
    w.h.write('echo out""put; exit 5\r');
    await until('exit', () => w.exit !== undefined);
    expect(w.exit).toBe(5);
    expect(await w.screen()).toContain('output');
    await until('listed', () => s.list()[0]?.alive === false);
    expect(s.list()[0]).toMatchObject({ exitCode: 5 });
    await s.kill(sh.id);
    expect(s.list()).toEqual([]);
    const live = await script(s, 'sleep 60');
    await s.kill(live.id);
    expect(s.list()).toEqual([]);
    off();
    expect(lists[0]).toBe(1);
    expect(lists.at(-1)).toBe(0);
    await expect(s.kill(sh.id)).rejects.toMatchObject({ code: 'not-found' });
    await expect(s.open(sh.id, 80, 24)).rejects.toMatchObject({ code: 'not-found' });
    await expect(s.create({ cwd: '/nope', cols: 80, rows: 24 })).rejects.toBeInstanceOf(ShellError);
  });

  it('closing a terminal detaches and nothing more', async () => {
    const host = await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'while read x; do echo "<$x>"; done');
    const a = await watch(s, sh.id);
    a.h.close();
    a.h.close();
    a.h.write('lost\r');
    await until('detached', () => host.shells.get(sh.id)!.viewers.size === 0);
    const b = await watch(s, sh.id);
    b.h.write('kept\r');
    await until('answer', () => b.out.includes('<kept>'));
    expect(b.out).not.toContain('lost');
    s.stop();
    await sleep(50);
    expect(host.liveCount()).toBe(1);
  });

  it('gives output in order after the snapshot, whenever one listens', async () => {
    await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'stty -echo; i=0; while [ $i -lt 3000 ]; do echo "n$i"; i=$((i+1)); done; echo over; read x');
    const h = await s.open(sh.id, 80, 24);
    await sleep(100); // output arrives, and nobody has asked for anything yet
    const snap = await h.snapshot();
    await sleep(50);
    let out = '';
    h.onData(d => { out += Buffer.from(d as Uint8Array).toString(); }); // late
    await until('over', () => (snap + out).includes('over'));
    const seen = [...(snap + out).matchAll(/n(\d+)/g)].map(m => Number(m[1]));
    expect(seen).toEqual(Array.from({ length: seen.length }, (_, i) => seen[0]! + i));
    expect(seen.at(-1)).toBe(2999);
  });

  it('takes another snapshot in the middle of the stream without losing or repeating anything', async () => {
    await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'stty -echo; i=0; while [ $i -lt 2000 ]; do echo "n$i"; i=$((i+1)); done; echo over; read x');
    const h = await s.open(sh.id, 80, 24);
    let out = '';
    h.onData(d => { out += Buffer.from(d as Uint8Array).toString(); });
    await h.snapshot();
    for (let i = 0; i < 5; i++) {
      await sleep(15);
      out = '';
      const [a, b] = await Promise.all([h.snapshot(), h.snapshot()]);
      expect(a).toBe(b);
      const first = /n(\d+)\r\n/.exec(out)?.[1];
      const lastInSnap = [...a.matchAll(/n(\d+)\r\n/g)].at(-1)?.[1];
      if (first && lastInSnap) expect(Number(first) - Number(lastInSnap)).toBeLessThanOrEqual(2);
    }
    await until('over', () => out.includes('over') || h.snapshot().then(x => x.includes('over')));
  });

  it('tells viewers about each other\'s sizes', async () => {
    await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'sleep 60');
    const a = await watch(s, sh.id, 100, 30);
    const b = await watch(s, sh.id, 60, 20);
    await until('a told', () => a.sizes.at(-1)?.[0] === 60);
    expect([a.h.cols, a.h.rows]).toEqual([60, 20]);
    a.h.resize(9999, 0);
    await until('b told', () => b.sizes.at(-1)?.[0] === 400);
    expect(b.sizes.at(-1)).toEqual([400, 5]);
    await until('list', () => s.list()[0]?.cols === 400);
  });

  it('reports an exit to someone who subscribes late, after held output', async () => {
    await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'echo before; sleep 0.1; echo final; exit 6');
    const h = await s.open(sh.id, 80, 24);
    await until('ended', () => s.list()[0]?.alive === false);
    const events: string[] = [];
    h.onExit(c => { events.push(`exit ${c}`); });
    const snap = await h.snapshot();
    h.onData(d => { events.push(Buffer.from(d as Uint8Array).toString().trim()); });
    await until('exit', () => events.some(e => e.startsWith('exit')));
    expect(`${snap}${events.join(' ')}`).toMatch(/before[\s\S]*final[\s\S]*exit 6$/);
  });

  it('does not let a handle that reads nothing grow', async () => {
    await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'yes something to fill the buffers with');
    const h = await s.open(sh.id, 80, 24);
    h.pause();
    const before = process.memoryUsage().arrayBuffers;
    await sleep(500);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 << 20);
    h.resume();
    let n = 0;
    h.onData(d => { n += d.length; });
    await h.snapshot();
    await until('flowing', () => n > 100_000);
  });

  it('attaches again by itself when only its connection fails', async () => {
    const host = await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'while read x; do echo "<$x>"; done');
    const w = await watch(s, sh.id);
    w.h.write('one\r');
    await until('one', () => w.out.includes('<one>'));
    [...host.shells.get(sh.id)!.viewers][0]!.conn.socket.destroy();
    await until('attached again', () => host.shells.get(sh.id)!.viewers.size === 1);
    await until('repainted', () => w.out.split('\x1bc').length === 3);
    w.h.write('two\r');
    await until('two', () => w.out.includes('<two>'));
    expect(await w.screen()).toBe('one\n<one>\ntwo\n<two>');
    expect(w.exit).toBeUndefined();
    await s.kill(sh.id);
    await until('exit', () => w.exit !== undefined);
  });

  it('loses nothing that is typed while it attaches again', async () => {
    const host = await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'stty -echo; while read x; do echo "<$x>"; done');
    const w = await watch(s, sh.id);
    w.h.write('one\r');
    await until('one', () => w.out.includes('<one>'));
    [...host.shells.get(sh.id)!.viewers][0]!.conn.socket.destroy();
    await sleep(5); // what was on its way at that moment is gone
    let most = 0;
    for (const k of 'echo abcdefghij\r') { w.h.write(k); most = Math.max(most, w.h.inputBacklog); await sleep(15); }
    await until('what was typed', () => w.out.includes('<echo abcdefghij>'));
    expect(most).toBeGreaterThan(0); // the bridge holds a browser back by this
    expect(w.h.inputBacklog).toBe(0);
  });

  it('asks for its own size when it attaches again', async () => {
    const host = await hosted();
    const s = client({ autoStart: false });
    await s.start();
    const sh = await script(s, 'sleep 60');
    const v = await watch(s, sh.id, 180, 50);
    const w = await watch(s, sh.id, 60, 20);
    await until('v told', () => v.h.cols === 60);
    const [first] = host.shells.get(sh.id)!.viewers;
    first!.conn.socket.destroy();
    await until('attached again', () => host.shells.get(sh.id)!.viewers.size === 2 && !host.shells.get(sh.id)!.viewers.has(first!));
    w.h.close();
    await until('its size', () => { const x = host.records()[0]!; return x.cols === 180 && x.rows === 50; });

    const [second] = host.shells.get(sh.id)!.viewers;
    second!.conn.socket.destroy();
    v.h.resize(90, 30); // nobody hears this one
    await until('the size it asked for meanwhile', () => { const x = host.records()[0]!; return x.cols === 90 && x.rows === 30; });
  });

  it('follows the list across a lost control connection', async () => {
    const host = await hosted();
    const s = client({ autoStart: false });
    await s.start();
    await script(s, 'sleep 60');
    const old = [...host.conns];
    for (const c of old) c.socket.destroy();
    await until('connected again', () => [...host.conns].some(c => c.watching && !old.includes(c)) && s.status().state === 'ready');
    const sh = await script(s, 'sleep 60');
    await until('both listed', () => s.list().length === 2);
    expect(s.list().some(x => x.id === sh.id)).toBe(true);
  });

  it('can be stopped and started again', async () => {
    const host = await hosted();
    const s = client({ autoStart: false });
    await s.start();
    s.stop();
    const started = s.start();
    s.stop();
    await started;
    await s.start();
    await sleep(150);
    expect([...host.conns].filter(c => c.watching).length).toBe(1);
    expect(s.status().state).toBe('ready');
  });

  it('drops a connection that talks nonsense, and does not connect into a directory others can write to', async () => {
    mkdirSync(join(dir, 'ptyd'), { mode: 0o700 });
    let connections = 0;
    const fake = net.createServer(sock => { connections++; sock.on('error', () => {}); sock.write('HTTP/1.1 400 Bad Request\r\n\r\n'); });
    await new Promise<void>(r => { fake.listen(ptydPaths(dir).socket, r); });
    const s = client({ autoStart: false, readyMs: 250 });
    await s.start();
    expect(s.status().state).toBe('connecting');
    expect(connections).toBeGreaterThan(0);
    s.stop();
    chmodSync(join(dir, 'ptyd'), 0o777);
    await sleep(30);
    connections = 0;
    const t = client({ autoStart: false, readyMs: 250 });
    await t.start();
    expect(connections).toBe(0);
    fake.close();
  });
});

describe('a ptyd from another release', () => {
  it('is replaced at once when it holds nothing', async () => {
    const stopped: string[] = [];
    await hosted({ version: 7, minVersion: 7, onShutdown: w => stopped.push(w) });
    const s = client();
    await s.start();
    await until('replaced', () => s.status().state === 'ready');
    expect(stopped).toEqual(['asked to']);
    expect(s.status().pid).not.toBe(process.pid);
  });

  it('is kept while it holds a shell, which can be seen and closed', async () => {
    const old = await hosted({ version: 7, minVersion: 7 });
    const theirs = client({ autoStart: false, version: 7, minVersion: 7 });
    await theirs.start();
    const sh = await script(theirs, 'sleep 60');
    const s = client();
    await s.start();
    expect(s.status().state).toBe('outdated');
    expect(s.list()).toMatchObject([{ id: sh.id, alive: true }]);
    await expect(s.create({ cols: 80, rows: 24 })).rejects.toThrow('The shell host is from another release and still holds 1 shell. Close it to update it.');
    await expect(s.open(sh.id, 80, 24)).rejects.toMatchObject({ code: 'version' });
    await sleep(100);
    expect(old.liveCount()).toBe(1);
    theirs.stop();
    await s.kill(sh.id);
    await until('replaced', () => s.status().state === 'ready');
    expect((await script(s, 'sleep 60')).alive).toBe(true);
  });

  it('is used as it is when the two still understand each other', async () => {
    await hosted({ version: 9, minVersion: 1 });
    const s = client({ autoStart: false });
    await s.start();
    expect(s.status()).toMatchObject({ state: 'ready', pid: process.pid });
  });

  it('keeps the stable messages as they are', async () => {
    // What a released client of any age relies on, spelled out. Do not adjust it to make a change pass.
    await hosted();
    const sock = net.connect(ptydPaths(dir).socket);
    const d = new FrameDecoder(), got: Record<string, unknown>[] = [];
    sock.on('data', c => { for (const f of d.push(c as Buffer)) got.push(parseCtrl(f.payload)); });
    const say = (m: unknown): void => { sock.write(encodeCtrl(m as Parameters<typeof encodeCtrl>[0])); };
    say({ t: 'hello', magic: 'deck-ptyd', v: 999, min: 999 });
    const hello = await until('hello', () => got.find(m => m.t === 'hello'));
    expect(hello).toEqual({ t: 'hello', magic: 'deck-ptyd', v: expect.any(Number), min: expect.any(Number), ok: false, pid: process.pid, startedAt: expect.any(Number), shells: [] });
    say({ t: 'watch' });
    expect(await until('shells', () => got.find(m => m.t === 'shells'))).toEqual({ t: 'shells', shells: [] });
    say({ t: 'kill', rid: 1, id: 'nope' });
    expect(await until('err', () => got.find(m => m.t === 'err'))).toEqual({ t: 'err', rid: 1, code: 'not-found', message: expect.any(String) });
    say({ t: 'shutdown', rid: 2 });
    expect(await until('ok', () => got.find(m => m.t === 'ok'))).toEqual({ t: 'ok', rid: 2 });
    expect([HEADER, FRAME.ctrl, FRAME.data, FRAME.snap]).toEqual([5, 1, 2, 3]);
    sock.destroy();
  });
});

describe('routes', () => {
  const build = (shells: Partial<Shells>): ((method: string, pattern: string, o?: { params?: Record<string, string>; body?: unknown }) => Promise<unknown>) => {
    const handlers = new Map<string, Handler>();
    const router: Router = { on: (m, p, h) => { handlers.set(`${m} ${p}`, h); } };
    register(router, { shells } as unknown as Services);
    expect([...handlers.keys()].sort()).toEqual(['DELETE shells/:id', 'GET shells', 'POST shells']);
    return async (m, p, o = {}) => handlers.get(`${m} ${p}`)!({ params: o.params ?? {}, json: async () => o.body } as unknown as Parameters<Handler>[0]);
  };
  const info: ShellInfo = { id: 'abcd1234', host: 'mac', cwd: '/', title: 'zsh', startedAt: 1, alive: true, cols: 80, rows: 24 };

  it('lists, creates and removes', async () => {
    const calls: unknown[] = [];
    const call = build({ list: () => [info], create: async o => { calls.push(o); return info; }, kill: async id => { calls.push(id); } });
    expect(await call('GET', 'shells')).toEqual([info]);
    expect(await call('POST', 'shells', { body: { cwd: '/tmp', cols: 80, rows: 24 } })).toEqual(info);
    expect(await call('POST', 'shells', { body: { cwd: '', cols: 'x', rows: 9999, command: ['rm'] } })).toEqual(info);
    expect(await call('DELETE', 'shells/:id', { params: { id: 'abcd1234' } })).toEqual({ ok: true });
    expect(calls).toEqual([{ cwd: '/tmp', cols: 80, rows: 24 }, { cwd: undefined, cols: 120, rows: 200 }, 'abcd1234']);
  });

  it('answers problems with the right status', async () => {
    const codes = { 'not-found': 404, 'bad-cwd': 400, limit: 409, 'spawn-failed': 500, version: 409, unavailable: 503 } as const;
    for (const [code, status] of Object.entries(codes)) {
      const call = build({ create: () => Promise.reject(new ShellError(code as keyof typeof codes, 'why')) });
      await expect(call('POST', 'shells', { body: {} })).rejects.toMatchObject({ status, code, message: 'why' });
    }
    const call = build({ kill: () => Promise.reject(new ShellError('not-found', 'gone')) });
    await expect(call('DELETE', 'shells/:id', { params: { id: 'abcd1234' } })).rejects.toMatchObject({ status: 404 });
    for (const id of ['../x', '', 'A B', 'x'.repeat(99)]) await expect(call('DELETE', 'shells/:id', { params: { id } })).rejects.toMatchObject({ status: 404, code: 'not-found' });
    for (const body of [null, 5, { cwd: 5 }]) await expect(call('POST', 'shells', { body })).rejects.toMatchObject({ status: 400 });
  });
});
