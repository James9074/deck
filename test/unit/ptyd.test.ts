import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Terminal } from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PtyHost, isTerminalReport, loginShell, openEscape, parseOsc7, sanitizeTitle, shellArgs, shellEnv, utf8Cut } from '../../server/ptyd/main.ts';
import type { PtyHostOptions } from '../../server/ptyd/main.ts';
import {
  CHUNK, FRAME, FrameDecoder, HEADER, MAX_FRAME, PTYD_EXIT, PTYD_MAGIC, PTYD_PROTOCOL, ProtocolError, clampCols, clampRows, cleanEnv, compatible,
  encodeBytes, encodeCtrl, encodeFrame, ensurePrivateDir, parseCtrl, ptydPaths, readHello,
} from '../../server/ptyd/protocol.ts';
import type { Frame, ShellRecord } from '../../server/ptyd/protocol.ts';
import { ptydCommand } from '../../server/shells.ts';

const load = createRequire(import.meta.url);
const { Terminal: Headless } = load('@xterm/headless') as typeof import('@xterm/headless');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until<T>(what: string, f: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}

/* ----------------------------------------------------------------- frames */

describe('frames', () => {
  const frames: [1 | 2 | 3, Buffer][] = [
    [FRAME.ctrl, Buffer.from('{"t":"x"}')], [FRAME.data, Buffer.from('hé€🙂')], [FRAME.data, Buffer.alloc(0)], [FRAME.snap, Buffer.alloc(300_000, 7)], [FRAME.data, Buffer.from([0, 255, 1, 2, 3])],
  ];
  const wire = Buffer.concat(frames.map(([t, p]) => encodeFrame(t, p)));
  const check = (got: Frame[]): void => {
    expect(got.map(f => f.type)).toEqual(frames.map(f => f[0]));
    got.forEach((f, i) => expect(f.payload.equals(frames[i]![1])).toBe(true));
  };

  it('decodes merged frames', () => check(new FrameDecoder().push(wire)));

  it('decodes frames split at every byte', () => {
    const d = new FrameDecoder(), got: Frame[] = [];
    for (const b of wire.subarray(0, 60)) got.push(...d.push(Buffer.from([b])));
    got.push(...d.push(wire.subarray(60)));
    check(got);
    expect(d.pending).toBe(0);
  });

  it('decodes frames split anywhere', () => {
    const r = rng(42);
    for (let round = 0; round < 40; round++) {
      const d = new FrameDecoder(), got: Frame[] = [];
      for (let at = 0; at < wire.length;) {
        const n = 1 + Math.floor(r() * (r() < 0.2 ? 70_000 : 400));
        got.push(...d.push(Buffer.from(wire.subarray(at, at + n))));
        at += n;
      }
      check(got);
    }
  });

  it('keeps an incomplete frame for later', () => {
    const d = new FrameDecoder();
    expect(d.push(wire.subarray(0, 3))).toEqual([]);
    expect(d.pending).toBe(3);
    expect(d.push(Buffer.alloc(0))).toEqual([]);
  });

  it('refuses garbage and stays broken', () => {
    const d = new FrameDecoder();
    expect(() => d.push(Buffer.from('GET / HTTP/1.1\r\n'))).toThrow(ProtocolError);
    expect(() => d.push(wire)).toThrow(ProtocolError);
    expect(d.pending).toBe(0);
  });

  it('refuses an oversized frame from its header alone', () => {
    const head = Buffer.alloc(HEADER);
    head[0] = FRAME.data;
    head.writeUInt32BE(MAX_FRAME + 1, 1);
    expect(() => new FrameDecoder().push(head)).toThrow(/too large/);
    head.writeUInt32BE(0xffffffff, 1);
    expect(() => new FrameDecoder().push(head)).toThrow(/too large/);
    expect(() => encodeFrame(FRAME.data, Buffer.alloc(MAX_FRAME + 1))).toThrow(ProtocolError);
  });

  it('never misbehaves on random bytes', () => {
    const r = rng(7);
    for (let round = 0; round < 500; round++) {
      const d = new FrameDecoder();
      try {
        for (let i = 0; i < 20; i++) {
          d.push(Buffer.from(Array.from({ length: Math.floor(r() * 40) }, () => Math.floor(r() * (r() < 0.5 ? 4 : 256)))));
          expect(d.pending).toBeLessThanOrEqual(MAX_FRAME + HEADER);
        }
      } catch (e) { expect(e).toBeInstanceOf(ProtocolError); }
    }
  });

  it('splits long output into chunks', () => {
    const bytes = Buffer.from(Array.from({ length: CHUNK * 2 + 5 }, (_, i) => i % 251));
    const got = new FrameDecoder().push(encodeBytes(FRAME.data, bytes));
    expect(got.map(f => f.payload.length)).toEqual([CHUNK, CHUNK, 5]);
    expect(Buffer.concat(got.map(f => f.payload)).equals(bytes)).toBe(true);
    expect(encodeBytes(FRAME.data, Buffer.alloc(0)).length).toBe(0);
  });

  it('reads control frames and nothing else', () => {
    expect(parseCtrl(Buffer.from('{"t":"watch","x":1}'))).toEqual({ t: 'watch', x: 1 });
    for (const bad of ['', 'null', '[]', '"t"', '{"t":1}', '{}', '{"t":"x"', '\u0000']) expect(() => parseCtrl(Buffer.from(bad))).toThrow(ProtocolError);
  });

  it('knows a hello', () => {
    const hello = { t: 'hello', magic: PTYD_MAGIC, v: 1, min: 1 };
    expect(readHello(hello)).toEqual(hello);
    for (const bad of [{ ...hello, t: 'hi' }, { ...hello, magic: 'x' }, { ...hello, v: '1' }, { ...hello, min: undefined }, { t: 'hello' }]) expect(readHello(bad)).toBeNull();
  });

  it('is compatible when each side reaches the other', () => {
    expect(compatible({ v: 1, min: 1 }, { v: 1, min: 1 })).toBe(true);
    expect(compatible({ v: 3, min: 1 }, { v: 1, min: 1 })).toBe(true);
    expect(compatible({ v: 3, min: 2 }, { v: 1, min: 1 })).toBe(false);
    expect(compatible({ v: 1, min: 1 }, { v: 3, min: 2 })).toBe(false);
  });
});

/* ------------------------------------------------------------------- rules */

describe('shared rules', () => {
  let dir: string;
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'ptyd-'))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('clamps sizes', () => {
    expect([clampCols(1), clampCols(80.9), clampCols(9999), clampCols(Number.NaN, 90), clampCols('80', 91), clampCols(Infinity, 92)]).toEqual([20, 80, 400, 90, 91, 92]);
    expect([clampRows(0), clampRows(-3), clampRows(24), clampRows(1e9), clampRows(undefined)]).toEqual([5, 5, 24, 200, 40]);
  });

  it('refuses a path the kernel would cut short', () => {
    expect(ptydPaths('/data').socket).toBe('/data/ptyd/ptyd.sock');
    expect(() => ptydPaths(`/${'x'.repeat(120)}`)).toThrow(/too long/);
  });

  it('keeps the socket directory private', () => {
    const d = join(dir, 'a', 'ptyd');
    ensurePrivateDir(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    chmodSync(d, 0o755);
    ensurePrivateDir(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    symlinkSync(d, join(dir, 'link'));
    expect(() => ensurePrivateDir(join(dir, 'link'))).toThrow(/not a directory/);
    writeFileSync(join(dir, 'file'), '');
    expect(() => ensurePrivateDir(join(dir, 'file'))).toThrow();
  });

  it('cleans the environment', () => {
    const env = cleanEnv({
      HOME: '/h', EDITOR: 'vim', LANG: 'de_DE.UTF-8', SSH_AUTH_SOCK: '/s', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', DECK_TOKEN: 'secret', ANTHROPIC_API_KEY: 'k',
      AI_AGENT: 'x', TERM_PROGRAM: 'Apple_Terminal', TERM_SESSION_ID: 't', TMUX: 'x', npm_lifecycle_event: 'dev', NODE_ENV: 'production', NOTIFY_SOCKET: '/run/x', UNSET: undefined, MY_CLAUDE: 'stays',
      PATH: '/r/node_modules/.bin:/usr/bin',
    });
    expect(env).toEqual({ HOME: '/h', EDITOR: 'vim', LANG: 'de_DE.UTF-8', SSH_AUTH_SOCK: '/s', MY_CLAUDE: 'stays', PATH: '/r/node_modules/.bin:/usr/bin' });
    expect(cleanEnv({ PATH: '/r/node_modules/.bin:/x/node-gyp-bin:/usr/bin', npm_execpath: '/npm' }).PATH).toBe('/usr/bin');
  });

  it('gives a shell the variables it needs', () => {
    const env = shellEnv({ CLAUDE_X: '1', TERM: 'dumb', LANG: 'fr_FR.UTF-8', HOME: '/h' }, '/bin/sh');
    expect(env).toMatchObject({ TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'fr_FR.UTF-8', HOME: '/h', SHELL: '/bin/sh' });
    expect(env.CLAUDE_X).toBeUndefined();
    expect(env.USER && env.LOGNAME && env.PATH).toBeTruthy();
    expect(shellEnv({}, '/bin/sh').LANG).toMatch(/UTF-8$/);
    expect(shellEnv({ LC_ALL: 'C' }, '/bin/sh').LANG).toBeUndefined();
  });

  it('picks the login shell', () => {
    expect(loginShell('/bin/sh')).toBe('/bin/sh');
    expect(loginShell('/does/not/exist').startsWith('/')).toBe(true);
    expect(loginShell('relative/sh')).not.toBe('relative/sh');
  });

  it('runs commands through the login shell, quoted', () => {
    expect(shellArgs('/bin/zsh')).toEqual({ file: '/bin/zsh', args: ['-l'] });
    expect(shellArgs('/bin/zsh', ['echo', "it's", '$HOME'])).toEqual({ file: '/bin/zsh', args: ['-l', '-i', '-c', "exec 'echo' 'it'\\''s' '$HOME'"] });
    expect(shellArgs('/opt/bin/nu', ['x']).file).toBe('/bin/sh');
  });
});

/* ------------------------------------------------------------ byte helpers */

describe('utf8Cut', () => {
  it('never splits a character', () => {
    for (const s of ['aé', 'a€', 'a🙂', 'é', '🙂🙂']) {
      const b = Buffer.from(s);
      for (let n = 0; n <= b.length; n++) {
        const cut = utf8Cut(b.subarray(0, n));
        expect(b.subarray(0, cut).toString('utf8')).not.toContain('\ufffd');
        expect(n - cut).toBeLessThan(4);
      }
      expect(utf8Cut(b)).toBe(b.length);
    }
  });
  it('does not hold back bytes that can never become a character', () => {
    for (const bad of [[0x80], [0x80, 0x80, 0x80, 0x80], [0x41, 0xbf], [0xc3, 0x41]]) expect(utf8Cut(Buffer.from(bad))).toBe(bad.length);
  });
});

describe('openEscape', () => {
  const open = (...parts: string[]): string => parts.reduce<Buffer>((t, p) => openEscape(t, Buffer.from(p, 'latin1')), Buffer.alloc(0)).toString('latin1');
  it('finds what has begun and not ended', () => {
    expect(open('plain')).toBe('');
    expect(open('\x1b[31mred')).toBe('');
    expect(open('x\x1b')).toBe('\x1b');
    expect(open('x\x1b[3')).toBe('\x1b[3');
    expect(open('x\x1b[3', '1')).toBe('\x1b[31');
    expect(open('x\x1b[3', '1mred')).toBe('');
    expect(open('\x1b[1m\x1b]0;ti')).toBe('\x1b]0;ti');
    expect(open('\x1b]0;ti', 'tle\x07after')).toBe('');
    expect(open('\x1b]0;title\x1b')).toBe('\x1b');
    expect(open('\x1b]0;title\x1b\\')).toBe('');
    expect(open('\x1bP1$r', 'abc')).toBe('\x1bP1$rabc');
    expect(open('\x1bPabc\x07')).toBe('\x1bPabc\x07'); // BEL does not end a DCS
    expect(open('\x1b(')).toBe('\x1b(');
    expect(open('\x1b(B')).toBe('');
    expect(open('\x1b7')).toBe('');
    expect(open('\x1b[3\x18')).toBe(''); // cancelled
    expect(open('\x1b]0;a\xc2\x9c')).toBe('');
  });
  it('gives up on an endless one', () => {
    expect(openEscape(Buffer.from('\x1b]0;'), Buffer.alloc(80_000, 0x61)).length).toBe(0);
  });
});

describe('isTerminalReport', () => {
  it('knows what terminals answer', () => {
    for (const s of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[12;40R', '\x1b[?12;40R', '\x1b[0n', '\x1b[?2026;2$y', '\x1b[8;24;80t', '\x1b]11;rgb:1a1a/1a1a/1a1a\x1b\\', '\x1b]10;rgb:ff/ff/ff\x07', '\x1bP1$r0m\x1b\\', '\x1bP>|xterm.js(5.5)\x1b\\', '\x1b[?1;2c\x1b[0n', '\x1b[1;1R', '\x1b[1;17R', '\x1b[2;5R', '\x1b[?1;5R']) {
      expect(isTerminalReport(Buffer.from(s)), JSON.stringify(s)).toBe(true);
    }
  });
  it('lets everything a person types through', () => {
    for (const s of ['', 'a', 'ls\r', '\x1b', '\x1b[A', '\x1bOP', '\x1b[1;5C', '\x1b[3~', '\x1b[200~text\x1b[201~', '\x1b[<0;10;5M', '\x1b[I', '\x03', '1;2c', '\x1b[?1;2c\r', '\x1b[1;2R', '\x1b[1;5R', '\x1b[1;8R', '\x1b[1;16R', '\x1b[0n\x1b[1;5R']) {
      expect(isTerminalReport(Buffer.from(s)), JSON.stringify(s)).toBe(false);
    }
  });
});

describe('titles and folders', () => {
  it('cleans titles', () => {
    expect(sanitizeTitle('  vim\tmain.ts  ')).toBe('vim main.ts');
    expect(sanitizeTitle('a\u0000\u001b[31m\u009b\nb')).toBe('a [31m b');
    expect(sanitizeTitle('safe\u202egpj.exe\u2066x\u200b\ufeff')).toBe('safegpj.exex');
    expect(sanitizeTitle('\ud83d')).toBe('');
    expect(Array.from(sanitizeTitle('🙂'.repeat(500)))).toHaveLength(120);
    expect(sanitizeTitle('\u0007\u0008')).toBe('');
    expect(sanitizeTitle('a'.repeat(10_000_000))).toHaveLength(120);
  });
  it('reads OSC 7', () => {
    expect(parseOsc7('file:///x')).toBe('/x');
    const full = hostname(), short = full.split('.')[0]!;
    for (const host of ['', 'localhost', full, short, full.toUpperCase(), `${short}.other.test`]) expect(parseOsc7(`file://${host}/Users/a%20b`), host).toBe('/Users/a b');
    for (const bad of ['', '/x', 'http:///x', 'file://', 'file:///%0a', 'file:///%zz', `file:///${'x'.repeat(2000)}`]) expect(parseOsc7(bad)).toBeNull();
    expect(parseOsc7(`file://not-${short}/etc/secret`)).toBeNull(); // another machine, over ssh
    for (const unseen of ['%E2%80%AE', '%E2%80%8B', '%E2%81%A6', '\u202e']) expect(parseOsc7(`file:///tmp/a${unseen}gnp`)).toBeNull();
  });
});

function make(cols: number, rows: number): { term: Terminal; write(s: string | Uint8Array): Promise<void> } {
  const term = new Headless({ cols, rows, scrollback: 5000, allowProposedApi: true, logLevel: 'off' });
  return { term, write: s => new Promise(r => { term.write(s, r); }) };
}
/* -------------------------------------------------------------------- host */

class Raw {
  readonly msgs: { t: string; [k: string]: unknown }[] = [];
  out = Buffer.alloc(0); // data after the last snapshot
  snap = Buffer.alloc(0);
  snaps = 0;
  closed = false;
  private rid = 100;
  private readonly d = new FrameDecoder();
  readonly s: net.Socket;
  readonly chunks: Buffer[] = [];
  private snapParts: Buffer[] = [];
  constructor(path: string) {
    this.s = net.connect(path);
    this.s.on('error', () => {});
    this.s.on('close', () => { this.closed = true; });
    this.s.on('data', c => {
      for (const f of this.d.push(c as Buffer)) {
        if (f.type === FRAME.data) { this.chunks.push(f.payload); this.out = Buffer.concat([this.out, f.payload]); } else if (f.type === FRAME.snap) this.snapParts.push(f.payload);
        else {
          const m = parseCtrl(f.payload);
          if (m.t === 'snap-end') { this.snap = Buffer.concat(this.snapParts); this.snapParts = []; this.snaps++; this.out = Buffer.alloc(0); }
          this.msgs.push(m);
        }
      }
    });
  }
  send(m: unknown): void { this.s.write(encodeCtrl(m as Parameters<typeof encodeCtrl>[0])); }
  type(s: string | Buffer): void { this.s.write(encodeBytes(FRAME.data, Buffer.from(s as string))); }
  async next(t: string): Promise<{ t: string; [k: string]: unknown }> { return until(`message ${t}`, () => { const i = this.msgs.findIndex(m => m.t === t); return i < 0 ? null : this.msgs.splice(i, 1)[0]!; }); }
  async ask(m: Record<string, unknown>): Promise<{ t: string; [k: string]: unknown }> {
    const rid = ++this.rid;
    this.send({ ...m, rid });
    return until(`answer to ${String(m.t)}`, () => { const i = this.msgs.findIndex(x => (x.t === 'ok' || x.t === 'err') && x.rid === rid); return i < 0 ? null : this.msgs.splice(i, 1)[0]!; });
  }
  async hello(v = PTYD_PROTOCOL, min = 1): Promise<{ t: string; [k: string]: unknown }> { this.send({ t: 'hello', magic: PTYD_MAGIC, v, min }); return this.next('hello'); }
  async sees(text: string | RegExp, ms?: number): Promise<string> {
    return until(`output ${String(text)}`, () => { const s = Buffer.concat([this.snap, this.out]).toString('utf8'); return (typeof text === 'string' ? s.includes(text) : text.test(s)) ? s : ''; }, ms);
  }
  end(): void { this.s.destroy(); }
}

describe('host', () => {
  let dir: string, home: string, host: PtyHost, raws: Raw[], ended: string[];
  const boot = async (o: Partial<PtyHostOptions> = {}): Promise<PtyHost> => {
    host = new PtyHost({
      dataDir: dir, onShutdown: w => ended.push(w),
      env: { PATH: process.env.PATH, HOME: home, DECK_SHELL: '/bin/sh', PS1: '$ ', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'no', LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' }, ...o,
    });
    expect(await host.start()).toBe('started');
    return host;
  };
  const raw = async (): Promise<Raw> => {
    const r = new Raw(host.paths.socket);
    raws.push(r);
    await r.hello();
    return r;
  };
  const create = async (c: Raw, o: Record<string, unknown> = {}): Promise<ShellRecord> => {
    const r = await c.ask({ t: 'create', cols: 80, rows: 24, ...o });
    expect(r, JSON.stringify(r)).toMatchObject({ t: 'ok' });
    return r.shell as ShellRecord;
  };
  const script = (c: Raw, body: string, o: Record<string, unknown> = {}): Promise<ShellRecord> => create(c, { command: ['/bin/sh', '-c', body], ...o });
  const attach = async (id: string, cols = 80, rows = 24): Promise<Raw> => {
    const r = await raw();
    expect(await r.ask({ t: 'attach', id, cols, rows })).toMatchObject({ t: 'ok' });
    await until('snapshot', () => r.snaps > 0);
    return r;
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ptyd-')));
    home = join(dir, 'home');
    mkdirSync(home);
    raws = [];
    ended = [];
  });
  afterEach(async () => {
    for (const r of raws) r.end();
    for (const s of host?.shells.values() ?? []) if (s.alive) { try { process.kill(s.pid, 'SIGKILL'); } catch { /* gone */ } }
    await until('shells to end', () => !host?.liveCount()).catch(() => {});
    host?.shutdown('test over');
    rmSync(dir, { recursive: true, force: true });
  });

  it('listens on a private socket', async () => {
    const umask = process.umask();
    await boot();
    expect(statSync(host.paths.socket).mode & 0o777).toBe(0o600);
    expect(statSync(host.paths.dir).mode & 0o777).toBe(0o700);
    expect(process.umask()).toBe(umask);
  });

  it('wants a hello first and drops everything else', async () => {
    await boot();
    for (const bytes of ['GET / HTTP/1.1\r\n\r\n', encodeCtrl({ t: 'watch' }), encodeBytes(FRAME.data, Buffer.from('x')), encodeCtrl({ t: 'hello', magic: 'x', v: 1, min: 1 })]) {
      const r = new Raw(host.paths.socket);
      raws.push(r);
      r.s.write(bytes);
      await until('drop', () => r.closed);
      expect(r.msgs).toEqual([]);
    }
    const r = await raw();
    r.s.write(Buffer.from([9, 9, 9, 9, 9, 9]));
    await until('drop', () => r.closed);
    expect((await (await raw()).ask({ t: 'nonsense' })).code).toBe('bad-request');
  });

  it('refuses a second instance and replaces a dead socket', async () => {
    await boot();
    const second = new PtyHost({ dataDir: dir });
    expect(await second.start()).toBe('running');
    const c = await raw();
    expect((await c.ask({ t: 'kill', id: 'x' })).code).toBe('not-found'); // the first one still answers

    // A socket file without a listener, as after a crash.
    const other = join(dir, 'other');
    mkdirSync(join(other, 'ptyd'), { recursive: true });
    const p = ptydPaths(other);
    const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(p.socket)}, () => process.stdout.write('up'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise(r => { child.stdout.once('data', r); });
    child.kill('SIGKILL');
    await new Promise(r => { child.once('exit', r); });
    expect(existsSync(p.socket)).toBe(true);
    const starters = [new PtyHost({ dataDir: other }), new PtyHost({ dataDir: other }), new PtyHost({ dataDir: other })];
    const results = await Promise.all(starters.map(s => s.start()));
    expect(results.filter(x => x === 'started')).toHaveLength(1);
    expect(results.filter(x => x === 'running')).toHaveLength(2);
    starters[results.indexOf('started')]!.shutdown('test');
  });

  it('puts its socket back when someone tidies it away', async () => {
    await boot({ limits: { tickMs: 30 } });
    const c = await raw();
    const sh = await create(c);
    rmSync(host.paths.dir, { recursive: true });
    await until('socket', () => existsSync(host.paths.socket));
    expect(statSync(host.paths.dir).mode & 0o777).toBe(0o700);
    const a = await attach(sh.id);
    a.type('echo he""re\r');
    await a.sees('here');
  });

  it('leaves with its data directory when it holds nothing, and not before', async () => {
    const data = join(dir, 'data');
    mkdirSync(data);
    await boot({ dataDir: data, limits: { tickMs: 30 } });
    const c = await raw();
    const sh = await create(c);
    rmSync(data, { recursive: true });
    await until('socket', () => existsSync(host.paths.socket));
    expect(ended).toEqual([]);
    await c.ask({ t: 'kill', id: sh.id });
    await until('gone', () => !host.liveCount());
    rmSync(data, { recursive: true });
    await until('end', () => ended.length);
    expect(existsSync(data)).toBe(false);
  });

  it('gives way to another one when it holds nothing', async () => {
    await boot({ limits: { tickMs: 30 } });
    renameSync(host.paths.socket, `${host.paths.socket}.gone`);
    await sleep(5); // told apart by process and start, and these two share a process
    const other = new PtyHost({ dataDir: dir });
    // Whoever binds first wins; if this host was faster, it simply kept its place.
    const r = await other.start();
    if (r === 'started') {
      await until('the first one to stop', () => ended.length > 0);
      expect(existsSync(host.paths.socket)).toBe(true);
    }
    other.shutdown('test');
  });

  it('keeps its ended shells when only the time of its socket file changes', async () => {
    await boot({ limits: { tickMs: 30 } });
    const c = await raw();
    const sh = await script(c, 'exit 7');
    await until('ended', () => host.records()[0]?.alive === false);
    for (const t of [1000, 2_000_000_000]) {
      utimesSync(host.paths.socket, t, t);
      await sleep(200);
      expect(ended).toEqual([]);
      expect(host.records()[0]).toMatchObject({ id: sh.id, exitCode: 7 });
    }
    expect((await attach(sh.id)).snaps).toBe(1);
  });

  it('runs a login shell in the person\'s environment', async () => {
    writeFileSync(join(home, '.profile'), 'export FROM_PROFILE=yes\n');
    await boot();
    const c = await raw();
    const sh = await create(c, { cols: 90, rows: 30 });
    expect(sh).toMatchObject({ cwd: home, title: 'sh', alive: true, cols: 90, rows: 30 });
    const a = await attach(sh.id, 90, 30);
    a.type('env > env.txt; stty size > size.txt; umask > umask.txt; tty > tty.txt; echo do""ne\r');
    await a.sees('done');
    const env = Object.fromEntries(readFileSync(join(home, 'env.txt'), 'utf8').split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    expect(env).toMatchObject({ TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8', HOME: home, SHELL: '/bin/sh', FROM_PROFILE: 'yes' });
    expect(Object.keys(env).filter(k => /^(CLAUDE|ANTHROPIC|AI_AGENT)/.test(k))).toEqual([]);
    expect(readFileSync(join(home, 'size.txt'), 'utf8').trim()).toBe('30 90');
    expect(readFileSync(join(home, 'tty.txt'), 'utf8')).toMatch(/^\/dev\//);
    expect(Number.parseInt(readFileSync(join(home, 'umask.txt'), 'utf8'), 8)).toBe(process.umask());
  });

  it('starts where it is told', async () => {
    mkdirSync(join(home, 'a b'));
    await boot();
    const c = await raw();
    for (const [cwd, want] of [['~', home], ['~/a b', join(home, 'a b')], [join(home, 'a b'), join(home, 'a b')], ['a b', join(home, 'a b')], ['/', '/']] as const) {
      const sh = await script(c, `printf '<%s>' "$PWD"; sleep 5`, { cwd });
      expect(sh.cwd).toBe(want);
      await (await attach(sh.id)).sees(`<${want}>`);
    }
    for (const cwd of ['/does/not/exist', '/etc/hosts', 'x\u0000y']) expect((await c.ask({ t: 'create', cols: 80, rows: 24, cwd })).code).toBe('bad-cwd');
    expect((await c.ask({ t: 'create', cols: 80, rows: 24, cwd: 5 })).code).toBe('bad-request');
    for (const command of [[], 'ls', [1], ['a\u0000b']]) expect((await c.ask({ t: 'create', cols: 80, rows: 24, command })).code).toBe('bad-request');
  });

  it('passes input bytes through untouched', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, 'stty raw -echo; echo ready; head -c 256 | od -An -v -tx1 | tr -d " \\n"; echo; echo end');
    const a = await attach(sh.id);
    await a.sees('ready');
    a.type(Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
    const s = await a.sees('end');
    expect(s).toContain(Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0')).join(''));
  });

  it('survives unicode split across reads, for viewers who were there and who join halfway', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, "stty -echo; printf 'go'; for i in 1 2 3; do read x; printf '\\342'; read x; printf '\\202'; read x; printf '\\254\\360\\237'; read x; printf '\\231\\202'; done; read x");
    const a = await attach(sh.id);
    await a.sees('go');
    const late: Raw[] = [];
    for (let i = 0; i < 12; i++) {
      a.type('\r');
      await sleep(40);
      late.push(await attach(sh.id));
    }
    await a.sees('€🙂€🙂€🙂');
    for (const r of [a, ...late]) {
      const t = make(80, 24);
      for (const part of [r.snap, r.out]) await t.write(part);
      expect(t.term.buffer.active.getLine(0)!.translateToString(true).replace(/[\r\n]/g, '')).toContain('€🙂€🙂€🙂');
      for (const chunk of r.chunks) expect(chunk.toString('utf8')).not.toContain('\ufffd');
    }
  });

  it('lets a viewer join in the middle of an escape sequence', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, "stty -echo; printf 'A\\033[3'; read x; printf '1mred\\033]0;half a ti'; read x; printf 'tle\\007B'; read x");
    const a = await attach(sh.id);
    await a.sees('A');
    const mid = await attach(sh.id);
    a.type('\r');
    await a.sees('red');
    await sleep(30);
    const mid2 = await attach(sh.id);
    a.type('\r');
    await a.sees('B');
    for (const r of [a, mid, mid2]) {
      const t = make(80, 24);
      await t.write(r.snap);
      await until('B', () => r.snap.includes('B') || r.out.includes('B'));
      await t.write(r.out);
      const line = t.term.buffer.active.getLine(0)!;
      expect(line.translateToString(true).replace(/\s+/g, '')).toBe('AredB');
      expect(line.getCell(1)!.getFgColor()).toBe(1);
    }
    await until('title', () => host.records()[0]!.title === 'half a title');
  });

  it('tracks titles and folders, cleaned up', async () => {
    await boot();
    const c = await raw();
    c.send({ t: 'watch' });
    const sh = await script(c, "printf '\\033]0;one\\007'; read x; printf '\\033]2;two  \\342\\200\\256x\\033\\134'; read x; printf '\\033]7;file:///tmp/a%%20b\\007\\033]7;file://elsewhere.test/tmp/not\\007'; read x; printf '\\033]0;\\007'; read x");
    expect(sh.title).toBe('sh');
    const now = (): ShellRecord => host.records()[0]!;
    await until('title', () => now().title === 'one');
    const a = await attach(sh.id);
    a.type('\r');
    await until('title', () => now().title === 'two x');
    a.type('\r');
    await until('cwd', () => now().cwd === '/tmp/a b');
    a.type('\r');
    await until('default title', () => now().title === 'sh');
    await until('announced', () => { const m = c.msgs.filter(x => x.t === 'shells').at(-1); return (m?.shells as ShellRecord[] | undefined)?.[0]?.cwd === '/tmp/a b'; });
  });

  it('batches list announcements', async () => {
    await boot();
    const c = await raw();
    c.send({ t: 'watch' });
    await script(c, "i=0; while [ $i -lt 2000 ]; do printf '\\033]0;t%s\\007' $i; i=$((i+1)); done; sleep 5");
    await until('last title', () => host.records()[0]!.title === 't1999');
    await sleep(80);
    expect(c.msgs.filter(m => m.t === 'shells').length).toBeLessThan(60);
  });

  it('keeps the exit code and the last screen until the client removes the shell', async () => {
    await boot();
    const c = await raw();
    c.send({ t: 'watch' });
    const sh = await script(c, 'echo last words; read x; exit 7');
    const a = await attach(sh.id);
    await a.sees('last words');
    a.type('\r');
    expect(await a.next('exit')).toMatchObject({ code: 7 });
    expect(host.records()[0]).toMatchObject({ alive: false, exitCode: 7 });
    expect(a.closed).toBe(false);
    const b = await attach(sh.id, 60, 20);
    expect(b.snap.toString()).toContain('last words');
    expect(await b.next('exit')).toMatchObject({ code: 7 });
    b.type('ignored\r');
    expect(await c.ask({ t: 'kill', id: sh.id })).toMatchObject({ t: 'ok' });
    expect(host.records()).toEqual([]);
    await until('viewers let go', () => a.closed && b.closed);
    expect((await c.ask({ t: 'kill', id: sh.id })).code).toBe('not-found');
    expect((await (await raw()).ask({ t: 'attach', id: sh.id, cols: 80, rows: 24 })).code).toBe('not-found');
  });

  it('sends everything a program printed before it ended', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, 'read x; i=0; while [ $i -lt 400 ]; do echo "row $i"; i=$((i+1)); done; printf END; exit 3');
    const a = await attach(sh.id);
    a.type('\r');
    expect(await a.next('exit')).toMatchObject({ code: 3 });
    const s = a.out.toString();
    expect(s).toContain('row 399');
    expect(s.trimEnd().endsWith('END')).toBe(true);
  });

  it('reports a signal as 128 plus its number', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, 'sleep 60');
    await sleep(100);
    process.kill(sh.pid, 'SIGKILL');
    await until('exit', () => host.records()[0]?.exitCode === 137);
  });

  it('keeps only so many ended shells', async () => {
    await boot({ limits: { maxEnded: 3 } });
    const c = await raw();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await script(c, `exit ${i}`)).id);
      await until('exit', () => host.records().every(r => !r.alive));
    }
    expect(host.records().map(r => r.id)).toEqual(ids.slice(2));
  });

  it('limits live shells', async () => {
    await boot({ limits: { maxLive: 2 } });
    const c = await raw();
    await create(c);
    await create(c);
    expect((await c.ask({ t: 'create', cols: 80, rows: 24 })).code).toBe('limit');
  });

  it('ends a shell, also one that ignores the hangup', async () => {
    await boot({ limits: { killMs: 150 } });
    const c = await raw();
    const polite = await create(c);
    const rude = await script(c, "trap '' HUP TERM INT; echo stubborn; while :; do sleep 1; done");
    const a = await attach(rude.id);
    await a.sees('stubborn');
    await c.ask({ t: 'kill', id: polite.id });
    await c.ask({ t: 'kill', id: rude.id });
    await until('both gone', () => host.records().length === 0);
    expect((await a.next('exit')).code).toBe(137);
    for (const s of [polite, rude]) expect(() => process.kill(s.pid, 0)).toThrow();
  });

  it('shuts down only when asked and empty', async () => {
    await boot();
    const c = await raw();
    const sh = await create(c);
    expect(await c.ask({ t: 'shutdown' })).toMatchObject({ t: 'err', code: 'busy', message: '1 shell is still running.' });
    expect(ended).toEqual([]);
    await c.ask({ t: 'kill', id: sh.id });
    await until('gone', () => !host.liveCount());
    expect(await c.ask({ t: 'shutdown' })).toMatchObject({ t: 'ok' });
    await until('closed', () => c.closed);
    expect(ended).toEqual(['asked to']);
    expect(existsSync(host.paths.socket)).toBe(false);
  });

  it('speaks the stable part with a client it does not otherwise understand', async () => {
    await boot({ version: 5, minVersion: 5 });
    const old = new Raw(host.paths.socket);
    raws.push(old);
    expect(await old.hello(1, 1)).toMatchObject({ ok: false, v: 5, min: 5, pid: process.pid, shells: [] });
    const same = new Raw(host.paths.socket);
    raws.push(same);
    expect(await same.hello(6, 5)).toMatchObject({ ok: true });
    const sh = await create(same);
    old.send({ t: 'watch' });
    expect(((await old.next('shells')).shells as ShellRecord[])[0]).toMatchObject({ id: sh.id, alive: true });
    expect((await old.ask({ t: 'create', cols: 80, rows: 24 })).code).toBe('version');
    expect((await old.ask({ t: 'attach', id: sh.id, cols: 80, rows: 24 })).code).toBe('version');
    expect((await old.ask({ t: 'shutdown' })).code).toBe('busy');
    expect((await old.ask({ t: 'kill', id: sh.id })).t).toBe('ok');
    await until('gone', () => !host.records().length);
    expect((await old.ask({ t: 'shutdown' })).t).toBe('ok');
  });

  it('gives the shell the size asked for last and tells everyone', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, "trap 'stty size' WINCH; echo up; while :; do sleep 0.02; done");
    const a = await attach(sh.id, 100, 30);
    await a.sees('up');
    expect(host.records()[0]).toMatchObject({ cols: 100, rows: 30 });
    const b = await attach(sh.id, 50, 15);
    expect(await a.next('size')).toMatchObject({ cols: 50, rows: 15 });
    await b.sees('15 50');
    expect(b.msgs.filter(m => m.t === 'size')).toEqual([]); // it was told by the answer to its attach
    a.send({ t: 'resize', cols: 9999, rows: 1 });
    expect(await a.next('size')).toMatchObject({ cols: 400, rows: 5 });
    expect(await b.next('size')).toMatchObject({ cols: 400, rows: 5 });
    b.send({ t: 'resize', cols: 60, rows: 20 });
    expect(await a.next('size')).toMatchObject({ cols: 60, rows: 20 });
    await a.sees('20 60');
    b.send({ t: 'resize', cols: 'x', rows: null }); // nonsense keeps the size
    b.end();
    // The viewer whose size it was is gone: back to the one who is still here.
    expect(await a.next('size')).toMatchObject({ cols: 400, rows: 5 });
    a.end();
    await until('detached', () => host.shells.get(sh.id)!.viewers.size === 0);
    expect(host.records()[0]).toMatchObject({ alive: true, cols: 400, rows: 5 });
  });

  it('gives a faithful snapshot of the scrollback, at any time', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, 'i=0; while [ $i -lt 6000 ]; do echo "line $i"; i=$((i+1)); done; echo all; read x; printf "\\033[?1049h\\033[2J\\033[Hfull screen"; read x');
    const a = await attach(sh.id);
    await a.sees('all\r\n', 15_000);
    const b = await attach(sh.id);
    const lines = b.snap.toString().split('\r\n');
    expect(lines.filter(l => /line \d+$/.test(l)).length).toBeGreaterThanOrEqual(5000);
    expect(b.snap.toString()).toContain('line 5999');
    expect(b.snap.toString()).not.toContain('line 100\r');
    a.type('\r');
    await a.sees('full screen');
    const before = a.snaps;
    a.send({ t: 'snapshot', rid: 1 });
    a.send({ t: 'snapshot', rid: 2 }); // asked for while the first is being made
    await until('both', () => a.snaps === before + 2);
    expect(a.msgs.filter(m => m.t === 'snap-end').map(m => m.rid).slice(-2)).toEqual([1, 2]);
    const t = make(80, 24);
    await t.write(a.snap);
    expect(t.term.buffer.active.type).toBe('alternate');
    expect(t.term.buffer.active.getLine(0)!.translateToString(true)).toBe('full screen');
    expect(t.term.buffer.normal.length).toBeGreaterThan(5000);
  });

  it('holds the shell up for a slow viewer, then skips that viewer ahead instead of freezing the shell', async () => {
    await boot({ limits: { viewerHigh: 64 * 1024, stallMs: 400 } });
    const c = await raw();
    const sh = await script(c, 'i=0; read x; while :; do echo "$i this line goes on for a while so that the flood is worth the name"; i=$((i+1)); done');
    const slow = await attach(sh.id);
    const shell = host.shells.get(sh.id)!;
    slow.s.pause();
    slow.type('\r');
    const conn = [...shell.viewers][0]!.conn;
    const count = (): number => shell.term.buffer.active.baseY + shell.term.buffer.active.cursorY;
    let most = 0;
    const watch = setInterval(() => { most = Math.max(most, conn.socket.writableLength); }, 2);
    await until('behind', () => conn.socket.writableLength > 64 * 1024);
    const last = (): string => shell.term.buffer.active.getLine(shell.term.buffer.active.baseY + 5)?.translateToString(true) ?? '';
    await sleep(100);
    const at = last();
    await sleep(100);
    expect(last()).toBe(at); // held up
    await until('moving on', () => last() !== at, 3000);
    const later = last();
    await sleep(100);
    expect(last()).not.toBe(later); // and it keeps going
    expect(count()).toBeGreaterThan(0);
    clearInterval(watch);
    expect(most).toBeLessThan(64 * 1024 + 1024 * 1024);
    // The viewer wakes up: what it was still owed, then a full repaint, then live output again.
    slow.s.resume();
    await until('resync', () => slow.out.includes('\x1bc'));
    const from = slow.out.lastIndexOf('\x1bc');
    await until('live', () => slow.out.length > from + 200_000 || slow.out.subarray(from).includes('goes on'));
    slow.type('\x03');
    expect((await slow.next('exit')).t).toBe('exit');
  });

  it('repaints a slow viewer once, not for as long as it is slow', async () => {
    await boot({ limits: { viewerHigh: 64 * 1024, stallMs: 150 } });
    const c = await raw();
    const line = 'goes on for a while so that it takes some time to get there';
    const sh = await script(c, `stty -echo; read x; i=0; while [ $i -lt 5000 ]; do printf "\\033[3$((i%8))mline $i ${line}\\033[0m\\r\\n"; i=$((i+1)); done; echo THE END; read x; while read x; do echo "<$x>"; done`);
    const slow = await attach(sh.id);
    const { term } = host.shells.get(sh.id)!, { socket } = [...host.shells.get(sh.id)!.viewers][0]!.conn;
    slow.s.pause();
    slow.type('\r');
    const drawn = (): boolean => Array.from({ length: 24 }, (_, y) => term.buffer.active.getLine(term.buffer.active.baseY + y)!.translateToString(true)).includes('THE END');
    await until('everything printed', drawn, 30_000);
    // One read every ten milliseconds: a repaint with the whole scrollback is not through before the patience is over.
    let slowly = true;
    slow.s.on('data', () => { if (slowly) { slow.s.pause(); setTimeout(() => slow.s.resume(), 10); } });
    slow.s.resume();
    const resets = (): number => slow.out.toString('latin1').split('\x1bc').length - 1;
    await slow.sees('THE END', 20_000);
    await until('idle', () => socket.writableLength === 0, 10_000);
    await sleep(1000);
    expect(resets()).toBe(1);
    expect(slow.out.length - slow.out.lastIndexOf('\x1bc')).toBeLessThan(100_000); // the screen and a little more
    const at = slow.out.length;
    slow.type('\rhello\r');
    await slow.sees('<hello>', 2000);
    expect(slow.out.length - at).toBeLessThan(100);
    slowly = false;
  }, 60_000);

  it('does not hold the program up for a snapshot that is on its way', async () => {
    await boot({ limits: { viewerHigh: 64 * 1024, stallMs: 60_000 } });
    const c = await raw();
    const line = 'a line with a color for every word is several times as long as it looks'.split(' ').map((w, i) => `\\033[3${1 + i % 6}m${w}`).join(' '); // more than any socket holds
    const sh = await script(c, `stty -echo; i=0; while [ $i -lt 4000 ]; do printf "${line}\\r\\n"; i=$((i+1)); done; echo up; while read x; do echo "<$x>"; done`);
    const quick = await attach(sh.id);
    await quick.sees('up\r', 30_000);
    const slow = await raw();
    slow.s.pause();
    slow.send({ t: 'attach', rid: 1, id: sh.id, cols: 80, rows: 24 });
    const viewer = await until('viewer', () => [...host.shells.get(sh.id)!.viewers][1]);
    await until('snapshot', () => viewer.live);
    expect(viewer.conn.socket.writableLength).toBeGreaterThan(128 * 1024);
    expect(viewer.holdsBack).toBe(false);
    quick.type('one\r');
    await quick.sees('<one>', 2000);
    expect(slow.snaps).toBe(0);
    slow.s.resume();
    await slow.sees('<one>');
  }, 60_000);

  it('does not repaint a viewer that was slow and missed nothing', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, 'stty -echo; echo up; while read x; do echo "<$x>"; done; exit 2');
    const slow = await attach(sh.id), other = await attach(sh.id);
    await slow.sees('up');
    const viewer = [...host.shells.get(sh.id)!.viewers][0]!;
    const { socket } = viewer.conn;
    const skip = (): void => {
      const v = viewer as unknown as { behind: boolean; stalled(): void };
      v.behind = true;
      v.stalled();
      expect([viewer.live, viewer.holdsBack]).toEqual([false, false]);
    };
    const resets = (): number => slow.out.toString('latin1').split('\x1bc').length - 1;
    skip();
    other.send({ t: 'resize', cols: 60, rows: 20 });
    await other.next('size');
    socket.emit('drain');
    expect(viewer.live).toBe(true);
    expect(await slow.next('size')).toMatchObject({ cols: 60, rows: 20 });
    other.type('one\r');
    await slow.sees('<one>');
    expect(resets()).toBe(0);

    skip();
    other.type('two\r');
    await other.sees('<two>');
    socket.emit('drain');
    await slow.sees('<two>');
    expect(resets()).toBe(1);

    skip();
    other.type('\x04');
    await other.next('exit');
    expect(slow.msgs.some(m => m.t === 'exit')).toBe(false);
    socket.emit('drain');
    expect(await slow.next('exit')).toMatchObject({ code: 2 });
  });

  it('waits less for a viewer that does not keep up, so that the program can go on', async () => {
    await boot({ limits: { viewerHigh: 64 * 1024, stallMs: 1000 } });
    const c = await raw();
    const sh = await script(c, 'read x; while :; do echo "a line of output that is repeated for as long as nobody stops it, however slow the viewer"; done');
    const slow = await attach(sh.id);
    slow.s.pause();
    slow.type('\r');
    const viewer = [...host.shells.get(sh.id)!.viewers][0]!;
    const waits: number[] = [];
    for (let round = 0; round < 4; round++) {
      await until('held up', () => viewer.holdsBack);
      const t = Date.now();
      await until('skipped', () => !viewer.holdsBack && !viewer.live);
      waits.push(Date.now() - t);
      slow.s.resume();
      await until('caught up', () => viewer.live || viewer.holdsBack);
      slow.s.pause();
    }
    expect(waits[0]).toBeGreaterThan(700);
    expect(waits.slice(2).every(w => w < 650), String(waits)).toBe(true);
    slow.s.resume();
    slow.type('\x03');
    await slow.next('exit');
  });

  it('tells a viewer that was skipped ahead about the size first', async () => {
    await boot({ limits: { viewerHigh: 64 * 1024, stallMs: 80 } });
    const c = await raw();
    const sh = await script(c, "stty -echo; read x; trap 'break' INT; while :; do echo 'a line that goes on for a while so that the flood is worth the name'; done; echo calm; read x");
    const slow = await attach(sh.id);
    slow.s.pause();
    slow.type('\r');
    const viewer = [...host.shells.get(sh.id)!.viewers][0]!;
    await until('lagging', () => !viewer.live && !viewer.holdsBack);
    const other = await attach(sh.id, 60, 20);
    other.type('\x03');
    await other.sees('calm');
    expect(slow.msgs.filter(m => m.t === 'size')).toEqual([]);
    slow.s.resume();
    expect(await slow.next('size')).toMatchObject({ cols: 60, rows: 20 });
    await until('repainted', () => slow.out.subarray(slow.out.lastIndexOf('\x1bc')).includes('calm'));
  });

  it('keeps its own memory bounded under a flood nobody watches', async () => {
    await boot();
    const c = await raw();
    await script(c, 'yes 0123456789012345678901234567890123456789');
    const shell = [...host.shells.values()][0]! as unknown as { backlog: number };
    let most = 0;
    for (let i = 0; i < 60; i++) { await sleep(10); most = Math.max(most, shell.backlog); }
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThan(4 << 20);
  });

  it('can be opened soon, however slow what it prints is to draw', async () => {
    writeFileSync(join(home, 'slow.txt'), '\x1bc\x1b[2J\x1b#8'.repeat(20_000));
    await boot();
    const c = await raw();
    const sh = await script(c, `stty raw -echo; while :; do cat ${join(home, 'slow.txt')}; done`, { cols: 200, rows: 60 });
    const shell = host.shells.get(sh.id)! as unknown as { backlog: number };
    await until('behind', () => shell.backlog > 0);
    const t = Date.now();
    for (let i = 0; i < 2; i++) (await attach(sh.id, 200, 60)).end();
    expect(Date.now() - t).toBeLessThan(8000); // a megabyte of it takes as long as that alone
    await sleep(500);
    expect(shell.backlog).toBeLessThan(160 * 1024);
  }, 60_000);

  it('stops taking input from a client whose program does not read', async () => {
    await boot({ limits: { inputHigh: 256 * 1024 } });
    const c = await raw();
    const sh = await script(c, 'stty raw -echo; echo up; sleep 60');
    const a = await attach(sh.id);
    await a.sees('up');
    const shell = host.shells.get(sh.id)!;
    const conn = [...shell.viewers][0]!.conn;
    for (let i = 0; i < 64; i++) a.type(Buffer.alloc(64 * 1024, 0x61));
    await until('paused', () => conn.socket.isPaused());
    const queued = (shell as unknown as { inputSize: number }).inputSize;
    expect(queued).toBeLessThan(1 << 20);
    const cpu = process.cpuUsage();
    await sleep(300);
    const used = process.cpuUsage(cpu);
    expect((used.user + used.system) / 1000).toBeLessThan(200); // waiting, not spinning
    await c.ask({ t: 'kill', id: sh.id });
    await until('gone', () => !host.records().length);
  });

  it('answers a program that asks the terminal something while nobody watches', async () => {
    await boot();
    const c = await raw();
    const ask = "stty raw -echo min 0 time 20; printf '\\033[6n'; head -c 6 | od -An -c | tr -d ' ' > answer.txt; echo ok >> answer.txt";
    await script(c, ask);
    await until('answer', () => existsSync(join(home, 'answer.txt')) && readFileSync(join(home, 'answer.txt'), 'utf8').includes('ok'));
    expect(readFileSync(join(home, 'answer.txt'), 'utf8').split('\n').filter(Boolean)).toEqual(['033[1;1R', 'ok']);
  });

  it('does not pile up answers for a program that asks and does not read', async () => {
    writeFileSync(join(home, 'ask.txt'), '\x1b[c'.repeat(50_000));
    await boot();
    const c = await raw();
    const sh = await script(c, `stty raw -echo; while :; do cat ${join(home, 'ask.txt')}; done`);
    const shell = host.shells.get(sh.id)! as unknown as { inputSize: number; input: Buffer[] };
    let most = 0;
    for (let i = 0; i < 50; i++) { await sleep(10); most = Math.max(most, shell.inputSize); }
    expect(most).toBeGreaterThan(100);
    expect(most).toBeLessThan(8192);
  });

  it('takes a whole character back on Backspace', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, "stty -a | tr ' ' '\\n' | grep iutf8; head -1 | od -An -tx1; echo end");
    const a = await attach(sh.id);
    await a.sees('iutf8');
    a.type('é');
    await sleep(30);
    a.type('\x7f');
    await sleep(30);
    a.type('x\r');
    const s = await a.sees('end');
    expect(s).not.toContain('-iutf8');
    expect(s).toMatch(/\s78\s+0a\s/);
    expect(s).not.toContain('c3');
  });

  it.runIf(process.platform === 'darwin')('gives everything back when a shell ends', async () => {
    await boot();
    const c = await raw();
    const open = (): number => readdirSync('/dev/fd').length;
    const round = async (): Promise<void> => {
      const sh = await create(c);
      const a = await attach(sh.id);
      a.type('echo he""re\r');
      await a.sees('here');
      await c.ask({ t: 'kill', id: sh.id });
      await until('gone', () => a.closed && !host.shells.has(sh.id));
    };
    await round(); // what is opened once
    await sleep(50);
    const before = open();
    for (let i = 0; i < 20; i++) await round();
    await until('closed', () => open() <= before);
  }, 60_000);

  // On Linux the stream ends by itself once no process has the terminal open; what follows makes macOS do the same.
  it.skipIf(process.platform === 'linux')('never touches the descriptor of a terminal that is gone, and shows its shell as ended', async () => {
    await boot({ limits: { goneMs: 150 } });
    const c = await raw();
    const sh = await script(c, "trap '' HUP; exec sleep 300 </dev/null >/dev/null 2>&1");
    const a = await attach(sh.id);
    await sleep(200);
    const shell = host.shells.get(sh.id)!;
    interface Inner { proc: { pty: { fd: number; _socket: { destroy(e: Error): void } } }; exited: boolean }
    const { pty } = (shell as unknown as Inner).proc, fd = pty.fd;
    // What the stream does on Linux once no process has the terminal open. macOS keeps it open inside node-pty until the process ends.
    pty._socket.destroy(Object.assign(new Error('read EIO'), { code: 'EIO' }));
    a.type('typed at once\r'); // before anyone was told
    const taken = join(home, 'taken.txt');
    await sleep(20);
    const reused: number[] = [];
    for (let i = 0; i < 40 && reused.at(-1) !== fd; i++) reused.push(openSync(taken, 'a')); // the number belongs to something else now
    expect(reused).toContain(fd);
    a.type('a password\r');
    a.send({ t: 'resize', cols: 61, rows: 11 });
    expect(await a.next('exit')).toMatchObject({ code: null });
    a.type('more\r');
    await sleep(50);
    expect(readFileSync(taken, 'utf8')).toBe('');
    for (const n of reused) closeSync(n);
    expect(host.records()[0]).toMatchObject({ alive: false });
    expect(host.records()[0]!.exitCode).toBeUndefined();
    expect(host.liveCount()).toBe(0);
    process.kill(sh.pid, 0); // its own business
    process.kill(sh.pid, 'SIGKILL');
    await until('its end', () => host.records()[0]?.exitCode === 137);
    await c.ask({ t: 'kill', id: sh.id });
    expect(host.records()).toEqual([]);
  });

  it.runIf(process.platform === 'linux')('shows a shell whose program let go of its terminal as ended, and lets it run on', async () => {
    await boot({ limits: { goneMs: 150 } });
    const c = await raw();
    const sh = await script(c, "trap '' HUP; sleep 0.5; exec sleep 300 </dev/null >/dev/null 2>&1");
    const a = await attach(sh.id);
    a.type('typed\r');
    expect(await a.next('exit')).toMatchObject({ code: null });
    expect(host.records()[0]).toMatchObject({ alive: false });
    process.kill(sh.pid, 0); // its own business
    process.kill(sh.pid, 'SIGKILL');
    await until('its end', () => host.records()[0]?.exitCode === 137);
    await c.ask({ t: 'kill', id: sh.id });
    expect(host.records()).toEqual([]);
  });

  it.skipIf(process.platform === 'linux')('ends a shell that it was asked to end after its terminal was gone', async () => {
    await boot({ limits: { goneMs: 100, killMs: 60_000 } });
    const c = await raw();
    const sh = await script(c, "trap '' HUP; exec sleep 300 </dev/null >/dev/null 2>&1");
    await sleep(200);
    await c.ask({ t: 'kill', id: sh.id });
    (host.shells.get(sh.id) as unknown as { proc: { pty: { _socket: { destroy(): void } } } }).proc.pty._socket.destroy();
    await until('gone', () => host.records().length === 0);
    await until('dead', () => { try { process.kill(sh.pid, 0); return false; } catch { return true; } });
  });

  it('gets out of a screen model that hangs, with its scrollback, and no other shell notices for long', async () => {
    const said: string[] = [];
    await boot({ limits: { hangMs: 200 }, log: l => said.push(l) });
    const c = await raw();
    const bad = await script(c, "i=0; while [ $i -lt 300 ]; do echo \"line $i\"; i=$((i+1)); done; read x; printf 'before\\033[9zafter'; while read x; do echo \"got $x\"; done");
    const good = await script(c, 'while read x; do echo "got $x"; done');
    const a = await attach(bad.id), b = await attach(good.id);
    await a.sees('line 299');
    const first = host.shells.get(bad.id)!.term;
    first.parser.registerCsiHandler({ final: 'z' }, () => { for (;;); });
    a.type('\r');
    await a.sees('after'); // a viewer gets the bytes themselves
    const t = Date.now();
    b.type('one\r');
    await b.sees('got one');
    expect(Date.now() - t).toBeLessThan(5000);
    await until('replaced', () => host.shells.get(bad.id)!.term !== first);
    expect(said.join('\n')).toMatch(/broken and has been replaced: .*timed out/);
    a.type('two\r');
    await a.sees('got two');
    const late = await attach(bad.id);
    await late.sees('got two');
    expect(late.snap.toString()).toContain('line 5\r\n');
  });

  it('stops drawing for a while when the screen model breaks again and again', async () => {
    const said: string[] = [];
    await boot({ limits: { hangMs: 100 }, log: l => said.push(l) });
    const c = await raw();
    const bad = await script(c, "stty -echo; read x; trap 'echo over; exit 0' INT; while :; do printf 'loop\\033[9z\\r\\n'; done");
    const good = await script(c, 'stty -echo; while read x; do echo "got $x"; done');
    const a = await attach(bad.id), b = await attach(good.id);
    const shell = host.shells.get(bad.id)! as unknown as { makeTerm(): void; term: Terminal };
    const make = shell.makeTerm.bind(shell);
    shell.makeTerm = () => { make(); shell.term.parser.registerCsiHandler({ final: 'z' }, () => { for (;;); }); };
    shell.makeTerm();
    a.type('\r');
    await until('two in a row', () => said.filter(l => l.includes('has been replaced')).length === 2);
    const t = Date.now();
    for (let i = 0; i < 20; i++) { b.type(`${i}\r`); await b.sees(`got ${i}\r`); }
    expect(Date.now() - t).toBeLessThan(5000);
    expect(said.filter(l => l.includes('has been replaced'))).toHaveLength(2);
    const n = a.out.length;
    await until('output goes on', () => a.out.length > n);
    a.type('\x03');
    await a.sees('over');
    expect((await attach(bad.id)).snaps).toBe(1);
  });

  it('lets only one of several viewers answer', async () => {
    await boot();
    const c = await raw();
    const sh = await script(c, 'stty raw -echo; echo up; head -c 12 | od -An -c | tr -d " \\n"; echo; echo end');
    const a = await attach(sh.id), b = await attach(sh.id);
    await a.sees('up');
    b.type('\x1b[2;2R'); // nobody has typed yet: the first one here answers
    await sleep(30);
    b.type('y'); // the one who types is the one who answers
    await sleep(30);
    a.type('\x1b[3;3R');
    await sleep(30);
    b.type('\x1b[1;1R');
    await sleep(30);
    b.end();
    await until('b left', () => host.shells.get(sh.id)!.viewers.size === 1);
    a.type('zzzzz');
    expect(await a.sees('end')).toContain('y033[1;1Rzzzzz');
  });

  it('recovers when the screen model stops', async () => {
    await boot({ limits: { tickMs: 20 } });
    const c = await raw();
    const sh = await script(c, "trap 'echo redrawn' WINCH; echo up; while :; do if read x; then echo \"got $x\"; else sleep 0.05; fi; done"); // dash gives up a read when a trap runs
    const a = await attach(sh.id);
    await a.sees('up');
    const shell = host.shells.get(sh.id)! as unknown as { term: Terminal; progressAt: number; backlog: number };
    await until('idle', () => shell.backlog === 0);
    const broken = shell.term;
    (broken as unknown as { write: unknown }).write = () => { /* the parser is gone */ };
    a.type('one\r');
    await until('stuck', () => shell.backlog > 0);
    const joining = await raw(); // attaches while it is stuck
    expect(await joining.ask({ t: 'attach', id: sh.id, cols: 80, rows: 24 })).toMatchObject({ t: 'ok' });
    expect(joining.snaps).toBe(0);
    shell.progressAt = Date.now() - 60_000;
    await until('replaced', () => shell.term !== broken);
    await until('the snapshot it asked for', () => joining.snaps === 1);
    await a.sees('\x1bc');
    a.type('two\r');
    await a.sees('got two');
    expect((await attach(sh.id)).snap.toString()).toContain('got two');
  });
});

/* ----------------------------------------------------------------- process */

describe('process', () => {
  let dir: string, kids: ChildProcess[], pids: number[];
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ptyd-')));
    mkdirSync(join(dir, 'home'));
    kids = [];
    pids = [];
  });
  afterEach(() => {
    for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    for (const k of kids) k.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  const env = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: join(dir, 'home'), DECK_SHELL: '/bin/sh' });
  const start = (args: string[]): { child: ChildProcess; exit: Promise<number | null> } => {
    const child = spawn(process.execPath, args, { stdio: 'ignore', env: env() });
    kids.push(child);
    return { child, exit: new Promise(r => { child.once('exit', code => r(code)); }) };
  };
  const ptyd = (): ReturnType<typeof start> => start([...ptydCommand()!.args, '--data', dir]);
  const connect = async (): Promise<Raw> => {
    const r = await until('connection', async () => {
      if (!existsSync(ptydPaths(dir).socket)) return null;
      const c = new Raw(ptydPaths(dir).socket);
      await sleep(30);
      return c.closed ? null : c;
    });
    await r.hello();
    return r;
  };

  it('runs on its own: refuses a second one, ignores signals while a shell lives, ends when empty', async () => {
    const first = ptyd();
    const c = await connect();
    expect(await ptyd().exit).toBe(PTYD_EXIT.alreadyRunning);
    const r = await c.ask({ t: 'create', cols: 80, rows: 24 });
    const sh = r.shell as ShellRecord;
    pids.push(sh.pid);
    for (const s of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) first.child.kill(s);
    await sleep(200);
    expect(first.child.exitCode).toBeNull();
    expect((await c.ask({ t: 'shutdown' })).code).toBe('busy');
    await c.ask({ t: 'kill', id: sh.id });
    await until('gone', async () => (await c.ask({ t: 'shutdown' })).t === 'ok');
    expect(await first.exit).toBe(PTYD_EXIT.ok);
    expect(existsSync(ptydPaths(dir).socket)).toBe(false);
    expect(readFileSync(ptydPaths(dir).log, 'utf8')).toMatch(/started, protocol 2[\s\S]*SIGTERM ignored[\s\S]*stopping/);

    const second = ptyd();
    (await connect()).end();
    second.child.kill('SIGTERM');
    expect(await second.exit).toBe(PTYD_EXIT.ok);
  });

  it('fails clearly when it cannot listen', async () => {
    writeFileSync(join(dir, 'ptyd'), 'a file in the way');
    expect(await ptyd().exit).toBe(PTYD_EXIT.failed);
    expect(await start([...ptydCommand()!.args, '--data', join(dir, 'missing')]).exit).toBe(PTYD_EXIT.failed);
    expect(existsSync(join(dir, 'missing'))).toBe(false);
  });

  it('does not grow under a flood', async () => {
    const p = ptyd();
    const c = await connect();
    const sh = (await c.ask({ t: 'create', cols: 120, rows: 40, command: ['yes', 'a line that keeps coming and coming and coming'] })).shell as ShellRecord;
    pids.push(sh.pid);
    const viewer = await connect();
    await viewer.ask({ t: 'attach', id: sh.id, cols: 120, rows: 40 });
    viewer.s.pause();
    const rss = async (): Promise<number> => {
      const ps = spawn('ps', ['-o', 'rss=', '-p', String(p.child.pid)], { stdio: ['ignore', 'pipe', 'ignore'] });
      let s = '';
      ps.stdout.on('data', d => { s += String(d); });
      await new Promise(r => { ps.once('close', r); });
      return Number(s.trim()) / 1024;
    };
    await sleep(600);
    const early = await rss();
    let most = early;
    for (let i = 0; i < 5; i++) { await sleep(300); most = Math.max(most, await rss()); }
    expect(early).toBeGreaterThan(10);
    expect(most).toBeLessThan(early + 120);
    expect(most).toBeLessThan(400);
    await c.ask({ t: 'kill', id: sh.id });
    viewer.end();
    c.end();
  });

  it('goes on answering and does not grow, whatever a shell prints', async () => {
    const files: Record<string, string> = {
      marks: `a${'\u0301'.repeat(200_000)}`,
      links: Array.from({ length: 60_000 }, (_, i) => `\x1b]8;;http://a.test/${i}\x1b\\x\r`).join(''),
      asks: '\x1b[c'.repeat(50_000),
      colors: `\x1b]4;${'1;?;'.repeat(100_000)}\x07`,
      clears: '\x1bc\x1b[2J\x1b[999999L\x1b#8'.repeat(5000),
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const p = ptyd();
    const c = await connect();
    const good = (await c.ask({ t: 'create', cols: 80, rows: 24, command: ['/bin/sh', '-c', 'stty -echo; while read x; do echo "<$x>"; done'] })).shell as ShellRecord;
    pids.push(good.pid);
    const v = await connect();
    await v.ask({ t: 'attach', id: good.id, cols: 80, rows: 24 });
    let n = 0, slowest = 0;
    const answers = async (): Promise<void> => {
      const t = Date.now();
      v.type(`${++n}\r`);
      await v.sees(`<${n}>`, 15_000);
      slowest = Math.max(slowest, Date.now() - t);
    };
    // A count no terminal needs, one shell each. Any of them kept the whole process busy for at least ten minutes.
    for (const seq of ['2147483647L', '2147483647M', '2147483647S', '2147483647T', '2147483647b', '20C\\033[2147483647Z', '2147483647I', '2147483647@', '2147483647P', '2147483647X', '2147483647 @', '2147483647 A', "2147483647'\\''}", "2147483647'\\''~"]) {
      const r = await c.ask({ t: 'create', cols: 200, rows: 60, command: ['/bin/sh', '-c', `printf 'a\\033[${seq}'; sleep 60`] });
      pids.push((r.shell as ShellRecord).pid);
      await answers();
    }
    expect(slowest).toBeLessThan(3000);
    for (const name of Object.keys(files)) {
      const r = await c.ask({ t: 'create', cols: 120, rows: 40, command: ['/bin/sh', '-c', `stty raw -echo; while :; do cat ${join(dir, name)}; done`] });
      pids.push((r.shell as ShellRecord).pid);
    }
    let most = 0;
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      await answers();
      most = Math.max(most, Number(spawnSync('ps', ['-o', 'rss=', '-p', String(p.child.pid)], { encoding: 'utf8' }).stdout.trim()) / 1024);
    }
    expect(slowest).toBeLessThan(5000);
    expect(most).toBeGreaterThan(10);
    expect(most).toBeLessThan(450);
    expect(p.child.exitCode).toBeNull();
    const list = (await c.ask({ t: 'kill', id: good.id })).t;
    expect(list).toBe('ok');
  }, 90_000);

  it.runIf(process.platform === 'darwin')('does not show its environment in a process list', async () => {
    const child = spawn(process.execPath, [...ptydCommand()!.args, '--data', dir], { stdio: 'ignore', env: { ...env(), NOT_FOR_OTHERS: 'value-that-must-not-show' } });
    kids.push(child);
    (await connect()).end();
    const seen = spawnSync('pgrep', ['-fl', '-P', String(process.pid), '.'], { encoding: 'utf8' }).stdout;
    expect(seen.includes(`${child.pid} `)).toBe(true); // only yes or no: a failure must not print what is in there
    expect(seen.includes('value-that-must-not-show')).toBe(false);
  });

  it('runs as a bundle, and still opens shells after its release was removed', async () => {
    const release = join(dir, 'release');
    const { build } = load('esbuild') as typeof import('esbuild');
    await build({
      absWorkingDir: root, entryPoints: [{ in: 'server/ptyd/main.ts', out: 'ptyd' }], outdir: join(release, 'dist/server'),
      bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', logLevel: 'silent',
    });
    const real = (name: string): string => dirname(load.resolve(`${name}/package.json`));
    for (const name of ['node-pty', '@xterm/headless']) {
      cpSync(real(name), join(release, 'node_modules', name), { recursive: true, filter: s => !/win32|node-pty\/(src|deps|third_party|scripts)$/.test(s) && basename(s) !== 'conpty' });
    }
    start([join(release, 'dist/server/ptyd.js'), '--data', dir]);
    const c = await connect();
    const a = (await c.ask({ t: 'create', cols: 80, rows: 24 })).shell as ShellRecord;
    pids.push(a.pid);
    rmSync(release, { recursive: true });
    const r = await c.ask({ t: 'create', cols: 80, rows: 24, command: ['/bin/sh', '-c', 'echo from a removed rel""ease; sleep 5'] });
    expect(r, JSON.stringify(r)).toMatchObject({ t: 'ok' });
    const b = r.shell as ShellRecord;
    pids.push(b.pid);
    const v = await connect();
    await v.ask({ t: 'attach', id: b.id, cols: 80, rows: 24 });
    await v.sees('from a removed release');
    v.end();
    c.end();
  });
});
