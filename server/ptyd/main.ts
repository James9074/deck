// ptyd: the process that owns the shells. It outlives the server, so an update or a crash never costs a shell.
//
//   node main.js [--data DIR]        (or DECK_DATA; default ~/.local/share/deck)
//
// It listens on DIR/ptyd/ptyd.sock and ends only when a client asks for it and no shell is alive. Exit code 3: another one is running.
// Nothing outside this file may import it (the server bundle must not contain it); shared rules live in protocol.ts.

import { randomBytes } from 'node:crypto';
import {
  accessSync, appendFileSync, chmodSync, constants, copyFileSync, existsSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Terminal } from '@xterm/headless';
import {
  FRAME, FrameDecoder, PTYD_EXIT, PTYD_MAGIC, PTYD_MIN, PTYD_PROTOCOL, ProtocolError, SCROLLBACK, SNAPSHOT_BYTES, clampCols, clampRows, cleanEnv,
  compatible, encodeBytes, encodeCtrl, ensurePrivateDir, parseCtrl, ptydPaths, readHello,
} from './protocol.ts';
import { guardTerminal, preparePty, repaint, spawnPty } from '../term.ts';
import type { ErrCode, Frame, FromPtyd, HelloReply, PtydPaths, ShellRecord } from './protocol.ts';
import type { PtyProcess, RepaintOptions } from '../term.ts';

// These are CommonJS, and what an ESM import of them looks like differs between tsx, vitest and plain Node.
const load = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = load('@xterm/headless') as typeof import('@xterm/headless');
preparePty(); // now, while the release this was started from is still there

export interface Limits {
  viewerHigh: number; // bytes waiting in one viewer's socket before the shell is paused for it
  stallMs: number; // how long one viewer may hold a shell up before it is skipped ahead, and less every time that happens again
  termHigh: number; // bytes the screen model may be behind
  termMs: number; // and for how long it may take to draw them: whoever opens the shell waits for that
  inputHigh: number; // bytes waiting to be read by the program
  replyHigh: number; // the same, for answers of the screen model
  maxLive: number; maxEnded: number;
  killMs: number; // SIGHUP, then SIGKILL after this long
  goneMs: number; // a process that lives on without its terminal counts as ended after this long
  tickMs: number;
  hangMs: number; // drawing a few bytes for this long means that it will not end
  maxSnapshot: number; // bytes
  skipLines: number; skipBytes: number; // scrollback that comes with a repaint for a viewer that was skipped ahead
}
const LIMITS: Limits = {
  viewerHigh: 256 * 1024, stallMs: 3000, termHigh: 1 << 20, termMs: 1000, inputHigh: 1 << 20, replyHigh: 4096,
  maxLive: 64, maxEnded: 24, killMs: 2000, goneMs: 1500, tickMs: 3000, hangMs: 3000, maxSnapshot: SNAPSHOT_BYTES, skipLines: 300, skipBytes: 64 * 1024,
};
const MIN_STALL = 50;
const RENEW_MS = 30_000, REST_MS = 60_000;
const DRAW = 32 * 1024, SPEED = 64, SPEED_MS = 100; // bytes per ms, as long as nothing else is known

const EMPTY = Buffer.alloc(0);
const ESC = 0x1b;

/* ------------------------------------------------------------ byte helpers */

/** Where to cut so that no UTF-8 character is split. Invalid bytes are never held back. */
export function utf8Cut(b: Uint8Array): number {
  for (let i = b.length - 1, back = 1; i >= 0 && back <= 3; i--, back++) {
    const c = b[i]!;
    if (c < 0x80) break;
    if (c >= 0xc0) {
      const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : 2;
      return need > back ? i : b.length;
    }
  }
  return b.length;
}

/** True when an escape sequence that starts at b[0] is finished within b. */
function escapeDone(b: Uint8Array): boolean {
  if (b.length < 2) return false;
  const kind = b[1]!;
  if (kind === 0x5b) { // CSI
    for (let i = 2; i < b.length; i++) { const c = b[i]!; if ((c >= 0x40 && c <= 0x7e) || c === 0x18 || c === 0x1a) return true; }
    return false;
  }
  if (kind === 0x5d || kind === 0x50 || kind === 0x58 || kind === 0x5e || kind === 0x5f) { // OSC, DCS, SOS, PM, APC
    for (let i = 2; i < b.length; i++) {
      const c = b[i]!;
      if (c === 0x18 || c === 0x1a || (c === 0x07 && kind === 0x5d) || (c === 0x9c && b[i - 1] === 0xc2)) return true;
    }
    return false; // ESC \ also ends them, but then that ESC is the last one and this is not called with the opening one
  }
  if (kind >= 0x20 && kind <= 0x2f) {
    for (let i = 2; i < b.length; i++) if (b[i]! >= 0x30 && b[i]! <= 0x7e) return true;
    return false;
  }
  return true;
}

const MAX_OPEN = 64 * 1024;

/**
 * The bytes of an escape sequence that has begun but not ended, after `data` follows `prev` (the previous result).
 * A viewer that joins in the middle of one gets them after its snapshot; otherwise it would print the rest as text.
 */
export function openEscape(prev: Buffer, data: Buffer): Buffer {
  const last = data.lastIndexOf(ESC);
  if (last < 0 && !prev.length) return EMPTY;
  const from = last < 0 ? Buffer.concat([prev, data]) : data.subarray(last);
  if (from.length > MAX_OPEN || escapeDone(from)) return EMPTY;
  return Buffer.from(from); // a copy, so a few bytes do not keep a large chunk alive
}

// Answers a terminal sends by itself: device attributes, cursor position, modes, settings, colors, version. The cursor in the first row
// at column 2 to 16 looks like F3 with Shift, Alt, Ctrl or Meta, which somebody typed.
const REPORT = new RegExp('^(?:' + [
  '\\x1b\\[[?>=]?[\\d;]*c', '\\x1b\\[(?!1;(?:[2-9]|1[0-6])R)\\??\\d+;[\\d;]*R', '\\x1b\\[\\??[\\d;]*n', '\\x1b\\[\\??[\\d;]+\\$y', '\\x1b\\[[\\d;]+t',
  '\\x1bP[01]\\$r[^\\x1b]*\\x1b\\\\', '\\x1bP>\\|[^\\x1b]*\\x1b\\\\', '\\x1b\\](?:4;\\d+|1[0-2]);rgb:[0-9a-fA-F/]+(?:\\x07|\\x1b\\\\)',
].join('|') + ')+$');
export const isTerminalReport = (b: Buffer): boolean => b.length >= 3 && b.length <= 512 && b[0] === ESC && REPORT.test(b.toString('latin1'));

const UNSEEN = /[\u200b\u200e\u200f\u061c\u2028-\u202e\u2060\u2066-\u2069\ufeff]/g;

/** A title comes from whatever the shell prints. Keep it one short line that cannot reorder or hide text around it. */
export function sanitizeTitle(s: string): string {
  const flat = s.slice(0, 4096)
    .replace(/\p{Surrogate}/gu, '')
    .replace(UNSEEN, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
  return Array.from(flat).slice(0, 120).join('');
}

const names = new Set<string>(); // of this machine. A network can give it another one while a shell goes on with the old one.
const shortName = (host: string): string => host.toLowerCase().split('.')[0]!;
function isHere(host: string): boolean {
  names.add(shortName(hostname()));
  return !host || host.toLowerCase() === 'localhost' || names.has(shortName(host));
}

/** OSC 7: file://host/percent-encoded/path. Over ssh it names a folder of another machine. */
export function parseOsc7(s: string): string | null {
  if (s.length > 4096) return null;
  const m = /^file:\/\/([^/]*)(\/.*)$/.exec(s);
  if (!m || !isHere(m[1]!)) return null;
  try {
    const p = decodeURIComponent(m[2]!);
    return p.length <= 1024 && !/[\u0000-\u001f\u007f-\u009f]/.test(p) && p.search(UNSEEN) < 0 ? p : null;
  } catch { return null; }
}

/* ------------------------------------------------------------- environment */

const runnable = (p: string | undefined | null): p is string => {
  if (!p || !isAbsolute(p)) return false;
  try { accessSync(p, constants.X_OK); return true; } catch { return false; }
};

function whoami(): { username: string; homedir: string; shell: string | null } {
  try { return userInfo(); } catch { return { username: process.env.USER ?? '', homedir: homedir(), shell: null }; }
}

export function loginShell(override?: string): string {
  return [override, whoami().shell, process.env.SHELL, '/bin/zsh', '/bin/bash'].find(runnable) ?? '/bin/sh';
}

export function shellEnv(env: NodeJS.ProcessEnv, shell: string): Record<string, string> {
  const me = whoami(), out = cleanEnv(env);
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  if (!out.LANG && !out.LC_ALL) out.LANG = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  out.HOME ||= me.homedir;
  out.USER ||= me.username;
  out.LOGNAME ||= me.username;
  out.PATH ||= '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  out.SHELL = shell;
  return out;
}

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** A command runs through the interactive login shell, so it is found on the same PATH the person has in a terminal. */
export function shellArgs(shell: string, command?: string[]): { file: string; args: string[] } {
  if (!command?.length) return { file: shell, args: ['-l'] };
  const file = ['zsh', 'bash', 'sh', 'dash', 'ksh', 'fish'].includes(basename(shell)) ? shell : '/bin/sh';
  return { file, args: ['-l', '-i', '-c', `exec ${command.map(quote).join(' ')}`] };
}

function resolveCwd(cwd: string | undefined, home: string): string | null {
  const p = !cwd ? home : cwd === '~' ? home : cwd.startsWith('~/') ? join(home, cwd.slice(2)) : resolve(home, cwd);
  if (/[\u0000]/.test(p)) return null;
  try { return statSync(p).isDirectory() ? p : null; } catch { return null; }
}

/**
 * On macOS node-pty starts a small helper program from its own package for every new shell. ptyd outlives the release it was started
 * from, so keep a copy for the day that release is pruned.
 */
function keepSpawnHelper(dir: string): void {
  if (process.platform !== 'darwin') return;
  const copy = join(dir, 'spawn-helper');
  try {
    const native = (load('node-pty/lib/utils') as { loadNativeModule(n: string): { dir: string; module: { fork: (...a: unknown[]) => unknown } } }).loadNativeModule('pty');
    const original = resolve(load.resolve('node-pty/lib/utils'), '..', native.dir, 'spawn-helper');
    rmSync(copy, { force: true }); // macOS distrusts a program file that was overwritten in place
    copyFileSync(original, copy);
    chmodSync(copy, 0o700);
    const fork = native.module.fork;
    native.module.fork = (...a) => {
      const at = a.findIndex(x => typeof x === 'string' && x.endsWith('/spawn-helper'));
      if (at > 0 && !existsSync(a[at] as string)) a[at] = copy;
      return fork(...a);
    };
  } catch { /* node-pty changed inside: new shells then need the release directory to exist */ }
}

/* ------------------------------------------------------------------- shell */

class Shell {
  readonly id = randomBytes(6).toString('hex');
  readonly startedAt = Date.now();
  readonly viewers = new Set<Viewer>();
  readonly pid: number;
  alive = true;
  exitCode?: number;
  title: string;
  removeOnExit = false;
  private disposed = false;
  term!: Terminal;
  private generation = 0;
  private cursorStyle = 0;
  private readonly defaultTitle: string;
  private readonly proc: PtyProcess;
  private batch: Buffer[] = [];
  private scheduled = false;
  private carry: Buffer = EMPTY;
  /** The unfinished escape sequence at the end of what has been read so far. */
  tail: Buffer = EMPTY;
  private todo: Buffer[] = []; // read, and not yet given to the screen model
  private giving = 0; // writes the screen model has not finished
  private backlog = 0; // bytes it has not drawn, those in todo included
  private speed = SPEED;
  private drawn = 0;
  private drawnSince = 0;
  private progressAt = Date.now();
  private strikes = 0;
  private termFull = false;
  private paused = false;
  private input: Buffer[] = [];
  private inputSize = 0;
  private inputTimer?: NodeJS.Timeout;
  private killTimer?: NodeJS.Timeout;
  private goneTimer?: NodeJS.Timeout;
  private exited = false;
  private renewedAt = 0;
  private restUntil = 0;
  private primary?: Viewer;
  cwd: string;
  cols: number;
  rows: number;
  private readonly host: PtyHost;

  constructor(host: PtyHost, o: { file: string; args: string[]; env: Record<string, string>; cwd: string; cols: number; rows: number; title: string }) {
    this.host = host;
    this.cwd = o.cwd;
    this.cols = o.cols;
    this.rows = o.rows;
    this.title = this.defaultTitle = o.title;
    this.proc = spawnPty(o.file, o.args, { name: 'xterm-256color', cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env, encoding: null }, true);
    this.pid = this.proc.pty.pid;
    this.makeTerm();
    this.proc.pty.onData(d => this.read(d as unknown as Buffer));
    this.proc.pty.onExit(e => this.ended(e.exitCode, e.signal));
    this.proc.onClosed(() => this.closed());
  }

  /** The program has a terminal. What is done to the descriptor of one that is gone could reach another shell. */
  private get open(): boolean { return this.alive && this.proc.isOpen(); }

  get limits(): Limits { return this.host.limits; }

  record(): ShellRecord {
    return {
      id: this.id, pid: this.pid, cwd: this.cwd, title: this.title, startedAt: this.startedAt, alive: this.alive,
      ...(this.exitCode === undefined ? {} : { exitCode: this.exitCode }), cols: this.cols, rows: this.rows,
    };
  }

  private makeTerm(): void {
    const term = new HeadlessTerminal({ cols: this.cols, rows: this.rows, scrollback: SCROLLBACK, allowProposedApi: true, logLevel: 'off' });
    guardTerminal(term, {
      hangMs: this.limits.hangMs,
      onBroken: why => { if (term === this.term && !this.disposed) this.renew(why.message); },
    });
    term.onTitleChange(t => this.setTitle(sanitizeTitle(t) || this.defaultTitle));
    term.parser.registerOscHandler(7, s => {
      const p = parseOsc7(s);
      if (p && p !== this.cwd) { this.cwd = p; this.host.changed(); }
      return true;
    });
    term.parser.registerCsiHandler({ intermediates: ' ', final: 'q' }, p => { this.cursorStyle = Number(p[0]) || 0; return false; });
    term.parser.registerEscHandler({ final: 'c' }, () => { this.cursorStyle = 0; return false; });
    // A program may ask the terminal a question. Attached browsers answer; with nobody watching, this does, so programs do not hang.
    // One that asks without reading the answers gets a few of them.
    term.onData(s => { if (this.inputSize < this.limits.replyHigh && ![...this.viewers].some(v => v.live)) this.feed(Buffer.from(s, 'utf8')); });
    this.term = term;
    this.generation++;
  }

  private setTitle(t: string): void {
    if (t === this.title) return;
    this.title = t;
    this.host.changed();
  }

  /* ---- output */

  private read(d: Buffer): void {
    this.batch.push(d);
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => this.flush());
  }

  /** Hand everything read so far to the screen model and to the viewers, cut at a character boundary. */
  flush(): void {
    this.scheduled = false;
    if (!this.batch.length) return;
    const all = Buffer.concat(this.carry.length ? [this.carry, ...this.batch] : this.batch);
    this.batch = [];
    const cut = this.alive ? utf8Cut(all) : all.length;
    this.carry = cut === all.length ? EMPTY : Buffer.from(all.subarray(cut));
    if (!cut) return;
    const data = all.subarray(0, cut);
    this.tail = openEscape(this.tail, data);
    if (Date.now() >= this.restUntil) this.draw(data);
    if (this.viewers.size) {
      const frames = encodeBytes(FRAME.data, data);
      for (const v of this.viewers) v.output(frames);
    }
    this.flow();
  }

  private draw(data: Buffer): void {
    if (!this.backlog) { this.progressAt = this.drawnSince = Date.now(); this.drawn = 0; }
    this.backlog += data.length;
    this.todo.push(data);
    if (!this.giving) this.give();
  }

  /** What has gathered, in one piece. A program writes in tiny ones, and every write costs something, whatever its size. */
  private give(): void {
    const gen = this.generation, part = Buffer.concat(this.todo);
    this.todo = [];
    for (let at = 0; at < part.length; at += DRAW) {
      const n = Math.min(DRAW, part.length - at);
      this.giving++;
      this.term.write(part.subarray(at, at + n), () => { if (gen === this.generation) this.drew(n); });
    }
  }

  /** Call back once the screen model has drawn everything read so far, and nothing later. */
  whenDrawn(cb: (term: Terminal) => void): void {
    this.flush();
    this.give();
    const { term } = this;
    term.write('', () => { if (term === this.term && !this.disposed) cb(term); });
  }

  private drew(n: number): void {
    const now = Date.now();
    this.giving--;
    this.backlog -= n;
    this.drawn += n;
    this.progressAt = now;
    this.strikes = 0;
    if (this.todo.length && !this.giving) this.give();
    if (!this.backlog) this.speed = Math.max(this.speed, SPEED);
    else if (now - this.drawnSince >= SPEED_MS) {
      this.speed = this.drawn / (now - this.drawnSince);
      this.drawn = 0;
      this.drawnSince = now;
    }
    this.flow();
  }

  /** Stop reading from the program while the screen model or a viewer that still counts is too far behind. */
  flow(): void {
    if (!this.open) return;
    // Some output takes a thousand times longer to draw than it takes to print. In bytes alone it would be behind by minutes.
    const { termHigh, termMs } = this.host.limits, high = Math.min(termHigh, Math.max(DRAW / 2, this.speed * termMs));
    if (this.backlog > high) this.termFull = true;
    else if (this.backlog < high / 4) this.termFull = false;
    const want = this.termFull || [...this.viewers].some(v => v.holdsBack);
    if (want === this.paused) return;
    this.paused = want;
    if (want) this.proc.pty.pause(); else this.proc.pty.resume();
  }

  repaint(skipped = false): string {
    const { limits } = this.host;
    const o: RepaintOptions = { cursorStyle: this.cursorStyle, maxBytes: limits.maxSnapshot };
    if (skipped) { o.scrollback = limits.skipLines; o.scrollbackBytes = limits.skipBytes; }
    try { return repaint(this.term, o); } catch (e) {
      this.host.log(`snapshot of ${this.id} failed: ${(e as Error).message}`);
      return '\x1bc';
    }
  }

  /** A screen model that does not go on would keep the shell paused for good. */
  checkStuck(): void {
    if (!this.backlog || Date.now() - this.progressAt < 30_000) { this.strikes = 0; return; }
    if (++this.strikes < 3) return;
    this.strikes = 0;
    this.renew('no progress');
  }

  /** Go on with a fresh screen model, from what can still be read off the old one, and have the program redraw. */
  private renew(why: string): void {
    this.host.log(`screen model of ${this.id} is broken and has been replaced: ${why}`);
    const now = Date.now(), again = now - this.renewedAt < RENEW_MS;
    const last = again ? '' : this.repaint();
    this.renewedAt = now;
    // Whatever breaks it is still coming, and every time costs all shells a moment. Those who watch get the output all the same.
    if (again) this.restUntil = now + REST_MS;
    try { this.term.dispose(); } catch { /* it is broken anyway */ }
    this.todo = [];
    this.giving = this.backlog = 0;
    this.speed = SPEED;
    this.tail = EMPTY;
    this.makeTerm();
    if (last) this.term.write(last);
    for (const v of this.viewers) v.resync();
    this.flow();
    if (this.open) {
      const { pty } = this.proc;
      try { pty.resize(this.cols, Math.max(1, this.rows - 1)); pty.resize(this.cols, this.rows); } catch { /* just ended */ }
    }
  }

  private ended(code: number, signal?: number): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = signal ? 128 + signal : code;
    clearTimeout(this.killTimer);
    if (this.alive) this.finish(); else this.host.changed();
  }

  /**
   * The terminal is gone. Usually so is the program, and its exit code follows. It may also live on without one (Linux: `exec nohup
   * server </dev/null &>log`), which is its own business: there is nothing left to show or to type into.
   */
  private closed(): void {
    this.dropInput();
    if (this.exited) return;
    this.goneTimer = setTimeout(() => { if (this.alive) this.finish(); }, this.host.limits.goneMs);
  }

  private finish(): void {
    this.alive = false;
    this.batch.push(EMPTY); // so that a held back partial character is flushed too
    this.flush();
    clearTimeout(this.goneTimer);
    this.dropInput();
    for (const v of this.viewers) v.exited();
    this.host.ended(this);
  }

  private dropInput(): void {
    clearTimeout(this.inputTimer);
    this.inputTimer = undefined;
    this.input = [];
    this.inputSize = 0;
    for (const v of this.viewers) v.conn.socket.resume();
  }

  /* ---- input */

  /** True when the caller should stop reading from its client for now. */
  type(v: Viewer, bytes: Buffer): boolean {
    // Every attached browser answers the same terminal query. One answer is enough, the others would land on the prompt as text.
    const report = this.viewers.size > 1 && isTerminalReport(bytes);
    if (!report) this.primary = v;
    else if (this.primary && this.primary !== v && this.primary.live) return false;
    return this.feed(bytes);
  }

  join(v: Viewer): void {
    this.viewers.add(v);
    this.primary ??= v;
  }

  private feed(bytes: Buffer): boolean {
    if (!this.open || !bytes.length) return false;
    this.input.push(bytes);
    this.inputSize += bytes.length;
    if (!this.inputTimer) this.pump(1);
    return this.inputSize > this.host.limits.inputHigh;
  }

  // node-pty's own writer spins at full CPU while a program is not reading and reports nothing back, so write to the descriptor here.
  // It is non-blocking.
  private pump(waitMs: number): void {
    this.inputTimer = undefined;
    const { pty } = this.proc, fd = (pty as unknown as { fd?: number }).fd;
    while (this.input.length) {
      if (!this.open) { this.dropInput(); return; }
      const b = this.input[0]!;
      let n = b.length;
      try {
        if (fd === undefined) pty.write(b as unknown as string); else n = writeSync(fd, b);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EAGAIN') {
          this.inputTimer = setTimeout(() => this.pump(Math.min(waitMs * 2, 50)), waitMs);
          return;
        }
        this.input = [];
        this.inputSize = 0;
        break;
      }
      this.inputSize -= n;
      waitMs = 1;
      if (n === b.length) this.input.shift(); else this.input[0] = b.subarray(n);
    }
    if (this.inputSize <= this.host.limits.inputHigh / 2) for (const v of this.viewers) v.conn.socket.resume();
  }

  /* ---- size */

  /** The size asked for last, among the viewers still here, is the size of the shell. */
  applySize(): void {
    let last: Viewer | undefined;
    for (const v of this.viewers) if (!last || v.wantAt > last.wantAt) last = v;
    if (!last || (last.want.cols === this.cols && last.want.rows === this.rows)) return;
    const { cols, rows } = last.want;
    this.whenDrawn(term => term.resize(cols, rows)); // what has been read so far was drawn for the old size
    this.cols = cols;
    this.rows = rows;
    if (this.open) { try { this.proc.pty.resize(cols, rows); } catch { /* just ended */ } }
    for (const v of this.viewers) v.sizeChanged();
    this.host.changed();
  }

  leave(v: Viewer): void {
    if (!this.viewers.delete(v) || this.disposed) return;
    if (this.primary === v) this.primary = [...this.viewers].at(-1);
    this.applySize();
    this.flow();
  }

  /* ---- end */

  kill(): void {
    this.removeOnExit = true;
    this.signal('SIGHUP');
    clearTimeout(this.killTimer);
    this.killTimer = setTimeout(() => this.signal('SIGKILL'), this.host.limits.killMs);
  }
  private signal(s: NodeJS.Signals): void { if (!this.exited) { try { process.kill(this.pid, s); } catch { /* already gone */ } } }

  dispose(): void {
    if (this.removeOnExit) this.signal('SIGKILL'); // asked to end it, and it outlived its terminal
    this.disposed = true;
    clearTimeout(this.killTimer);
    clearTimeout(this.goneTimer);
    clearTimeout(this.inputTimer);
    for (const v of this.viewers) v.conn.socket.end();
    this.generation++;
    this.term.dispose();
  }
}

/* ------------------------------------------------------------------ viewer */

let wantSeq = 0;

class Viewer {
  want: { cols: number; rows: number };
  wantAt = 0;
  private state: 'syncing' | 'live' | 'lagging' = 'syncing';
  private queue: Buffer[] = [];
  private behind = false;
  private missed = false; // output was left out since it was skipped
  private stall?: NodeJS.Timeout;
  private patience: number;
  private written = 0; // bytes given to the socket
  private shown = 0; // where in those the last snapshot ends
  private lastSize = '';
  private rid: number | null = null; // the request the snapshot being made answers
  private snapshotWaiting: number[] = [];
  private gone = false;
  readonly conn: Conn;
  readonly shell: Shell;

  constructor(conn: Conn, shell: Shell, cols: number, rows: number) {
    this.conn = conn;
    this.shell = shell;
    this.want = { cols, rows };
    this.wantAt = ++wantSeq;
    this.patience = shell.limits.stallMs;
    conn.socket.on('drain', () => this.drained());
  }

  get live(): boolean { return this.state === 'live'; }
  get holdsBack(): boolean { return this.behind && this.state !== 'lagging'; }

  join(rid: number): void {
    this.shell.flush();
    this.shell.join(this);
    this.shell.applySize();
    this.conn.ctrl({ t: 'ok', rid, shell: this.shell.record() });
    this.lastSize = this.sizeKey();
    this.sync(rid);
  }

  resize(cols: number, rows: number): void {
    this.want = { cols, rows };
    this.wantAt = ++wantSeq;
    this.shell.applySize();
  }

  snapshot(rid: number): void {
    if (this.state === 'live') this.sync(rid); else this.snapshotWaiting.push(rid);
  }

  /** The screen model was replaced. A snapshot that was being made is still owed to whoever asked for it. */
  resync(): void {
    if (this.state === 'lagging') this.missed = true; else this.sync(this.state === 'syncing' ? this.rid : null);
  }

  /**
   * Snapshot at exactly this point of the stream: the screen model calls back once it has drawn everything up to here, and what is read
   * meanwhile waits in `queue`. With a rid the snapshot is an answer; without, it is sent as ordinary output that repaints everything.
   */
  private sync(rid: number | null): void {
    this.shell.flush();
    this.state = 'syncing';
    this.rid = rid;
    this.queue = [];
    const { tail } = this.shell;
    this.shell.whenDrawn(() => {
      if (this.gone) return;
      const bytes = Buffer.concat([Buffer.from(this.shell.repaint(rid === null), 'utf8'), tail]);
      this.sendSize();
      this.put(encodeBytes(rid === null ? FRAME.data : FRAME.snap, bytes), true);
      if (rid !== null) this.conn.ctrl({ t: 'snap-end', rid });
      for (const f of this.queue) this.put(f);
      this.queue = [];
      this.state = 'live';
      if (!this.shell.alive) this.sendExit();
      const next = this.snapshotWaiting.shift();
      if (next !== undefined) this.sync(next);
      this.shell.flow();
    });
  }

  output(frames: Buffer): void {
    if (this.state === 'live') this.put(frames);
    else if (this.state === 'syncing') this.queue.push(frames);
    else this.missed = true;
  }

  private put(frames: Buffer, snapshot = false): void {
    const { socket } = this.conn;
    if (this.gone || !frames.length || !socket.writable) return;
    socket.write(frames);
    this.written += frames.length;
    if (snapshot) this.shown = this.written;
    // A snapshot that is still on its way does not count: it takes its time on a slow link, and that is no reason to hold the program up.
    const snapshotLeft = Math.max(0, this.shown - (this.written - socket.writableLength));
    if (this.behind || !socket.writableNeedDrain || socket.writableLength - snapshotLeft <= this.shell.limits.viewerHigh) return;
    this.behind = true;
    this.stall = setTimeout(() => this.stalled(), this.patience);
  }

  // A phone asleep in a pocket must not freeze a build that runs in the shell. It is skipped ahead, with a repaint when it wakes, and the
  // next time it is waited for less.
  private stalled(): void {
    if (this.gone || !this.behind || this.state === 'lagging') return;
    if (this.state === 'syncing') { this.stall = setTimeout(() => this.stalled(), this.patience); return; }
    this.patience = Math.max(MIN_STALL, this.patience / 4);
    this.state = 'lagging';
    this.missed = false;
    this.shell.flow();
  }

  private drained(): void {
    clearTimeout(this.stall);
    const held = this.behind && this.state !== 'lagging';
    if (held) this.patience = Math.min(this.shell.limits.stallMs, this.patience * 2);
    this.behind = false;
    if (this.gone) return;
    if (this.state === 'lagging') {
      const rid = this.snapshotWaiting.shift();
      if (rid !== undefined || this.missed) this.sync(rid ?? null); else this.goLive();
    }
    this.shell.flow();
  }

  private goLive(): void {
    this.state = 'live';
    this.sendSize();
    if (!this.shell.alive) this.sendExit();
  }

  private sizeKey(): string { return `${this.shell.cols}x${this.shell.rows}`; }
  private sendSize(): void {
    if (this.lastSize === this.sizeKey()) return;
    this.lastSize = this.sizeKey();
    this.conn.ctrl({ t: 'size', cols: this.shell.cols, rows: this.shell.rows });
  }
  sizeChanged(): void {
    if (this.state === 'live') this.sendSize();
    else if (this.state === 'syncing') {
      this.lastSize = this.sizeKey();
      this.queue.push(encodeCtrl({ t: 'size', cols: this.shell.cols, rows: this.shell.rows }));
    }
  }

  exited(): void { if (this.state === 'live') this.sendExit(); }
  private sendExit(): void { this.conn.ctrl({ t: 'exit', code: this.shell.exitCode ?? null }); }

  close(): void {
    this.gone = true;
    clearTimeout(this.stall);
    this.queue = [];
    this.shell.leave(this);
  }
}

/* -------------------------------------------------------------- connection */

class Conn {
  private readonly decoder = new FrameDecoder();
  private greeted = false;
  private compatible = false;
  private viewer?: Viewer;
  watching = false;
  private readonly hello: NodeJS.Timeout;
  readonly socket: net.Socket;
  private readonly host: PtyHost;

  constructor(host: PtyHost, socket: net.Socket) {
    this.host = host;
    this.socket = socket;
    this.hello = setTimeout(() => socket.destroy(), 5000);
    socket.on('data', chunk => this.data(chunk as Buffer));
    socket.on('error', () => { /* close follows */ });
    socket.on('close', () => {
      clearTimeout(this.hello);
      this.viewer?.close();
      host.conns.delete(this);
    });
  }

  ctrl(m: FromPtyd): void {
    if (!this.socket.writable) return;
    this.socket.write(encodeCtrl(m));
    // Nobody reads the list any more. An attachment is bounded by its own rules.
    if (!this.viewer && this.socket.writableLength > 1 << 20) this.socket.destroy();
  }
  private fail(rid: number, code: ErrCode, message: string): void { this.ctrl({ t: 'err', rid, code, message }); }

  private data(chunk: Buffer): void {
    try {
      for (const f of this.decoder.push(chunk)) {
        if (this.socket.destroyed) return;
        this.frame(f);
      }
    } catch (e) {
      if (!(e instanceof ProtocolError)) this.host.log(`connection failed: ${(e as Error).stack ?? e}`);
      this.socket.destroy();
    }
  }

  private frame(f: Frame): void {
    if (f.type === FRAME.data) {
      if (!this.viewer) throw new ProtocolError('data outside an attachment');
      if (this.viewer.shell.type(this.viewer, f.payload)) this.socket.pause();
      return;
    }
    if (f.type !== FRAME.ctrl) throw new ProtocolError('unexpected frame');
    const m = parseCtrl(f.payload);
    if (!this.greeted) return this.greet(m);
    const rid = typeof m.rid === 'number' ? m.rid : 0;

    // The part every version understands.
    if (m.t === 'watch') { this.watching = true; this.ctrl({ t: 'shells', shells: this.host.records() }); return; }
    if (m.t === 'kill') {
      if (!this.host.kill(String(m.id))) return this.fail(rid, 'not-found', 'That shell is gone.');
      return this.ctrl({ t: 'ok', rid });
    }
    if (m.t === 'shutdown') {
      const n = this.host.liveCount();
      if (n) return this.fail(rid, 'busy', `${n} shell${n === 1 ? ' is' : 's are'} still running.`);
      this.ctrl({ t: 'ok', rid });
      this.host.shutdown('asked to');
      return;
    }
    if (!this.compatible) return this.fail(rid, 'version', `The shell host speaks protocol ${PTYD_PROTOCOL}.`);

    if (this.viewer) {
      if (m.t === 'resize') return this.viewer.resize(clampCols(m.cols, this.viewer.want.cols), clampRows(m.rows, this.viewer.want.rows));
      if (m.t === 'snapshot') return this.viewer.snapshot(rid);
    } else if (m.t === 'create') {
      const r = this.host.create(m);
      return 'code' in r ? this.fail(rid, r.code, r.message) : this.ctrl({ t: 'ok', rid, shell: r.shell });
    } else if (m.t === 'attach') {
      const sh = this.host.shells.get(String(m.id));
      if (!sh) return this.fail(rid, 'not-found', 'That shell is gone.');
      this.viewer = new Viewer(this, sh, clampCols(m.cols, sh.cols), clampRows(m.rows, sh.rows));
      return this.viewer.join(rid);
    }
    this.fail(rid, 'bad-request', `Unknown request ${m.t.slice(0, 40)}.`);
  }

  private greet(m: { t: string; [k: string]: unknown }): void {
    const hello = readHello(m);
    if (!hello) throw new ProtocolError('no hello');
    clearTimeout(this.hello);
    this.greeted = true;
    const mine = { v: this.host.version, min: this.host.minVersion };
    this.compatible = compatible(mine, hello);
    this.ctrl({ t: 'hello', magic: PTYD_MAGIC, ...mine, ok: this.compatible, pid: process.pid, startedAt: this.host.startedAt, shells: this.host.records() });
  }
}

/* -------------------------------------------------------------------- host */

export interface PtyHostOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  limits?: Partial<Limits>;
  onShutdown?: (why: string) => void;
  version?: number; minVersion?: number; // tests only
}

export class PtyHost {
  readonly shells = new Map<string, Shell>();
  readonly conns = new Set<Conn>();
  readonly startedAt = Date.now();
  readonly limits: Limits;
  readonly paths: PtydPaths;
  readonly version: number;
  readonly minVersion: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly o: PtyHostOptions;
  private server?: net.Server;
  private identity = '';
  private tick?: NodeJS.Timeout;
  private announce?: NodeJS.Timeout;
  private stopped = false;

  constructor(o: PtyHostOptions) {
    this.o = o;
    this.paths = ptydPaths(o.dataDir);
    this.limits = { ...LIMITS, ...o.limits };
    this.env = o.env ?? process.env;
    this.version = o.version ?? PTYD_PROTOCOL;
    this.minVersion = o.minVersion ?? PTYD_MIN;
  }

  log(line: string): void { this.o.log?.(line); }

  async start(): Promise<'started' | 'running'> {
    ensurePrivateDir(this.paths.dir);
    for (let i = 0; i < 8; i++) {
      if (await this.listen()) {
        this.tick = setInterval(() => { void this.check(); }, this.limits.tickMs);
        return 'started';
      }
      const seen = fileIdentity(this.paths.socket);
      if (!seen) continue;
      if (await answers(this.paths.socket)) return 'running';
      // Left behind by a crash. Move it aside rather than unlink it, so that a socket another starting ptyd has just put there is
      // noticed and given back instead of destroyed.
      const aside = `${this.paths.socket}.${process.pid}.${i}`;
      try {
        renameSync(this.paths.socket, aside);
        if (fileIdentity(aside) === seen) unlinkSync(aside); else renameSync(aside, this.paths.socket);
      } catch { /* someone else was faster */ }
    }
    throw new Error(`could not claim ${this.paths.socket}`);
  }

  private listen(): Promise<boolean> {
    return new Promise((done, fail) => {
      const s = net.createServer(sock => { this.conns.add(new Conn(this, sock)); });
      s.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? done(false) : fail(e)));
      s.once('listening', () => {
        s.on('error', e => this.log(`socket: ${e.message}`));
        this.server = s;
        try { chmodSync(this.paths.socket, 0o600); } catch { /* the directory is private anyway */ }
        this.identity = fileIdentity(this.paths.socket);
        done(true);
      });
      // bind() happens inside listen(), so the socket file never exists with wider permissions. Shells get the usual umask back.
      const umask = process.umask(0o177);
      try { s.listen(this.paths.socket); } finally { process.umask(umask); }
    });
  }

  /**
   * Someone may tidy the data directory. Without its socket file every shell would be out of reach, so put it back. If the whole data
   * directory is gone and there is no shell to reach, the app was removed.
   */
  private async check(): Promise<void> {
    for (const s of this.shells.values()) s.checkStuck();
    const now = fileIdentity(this.paths.socket);
    if (now === this.identity || this.stopped) return;
    if (!now && !this.liveCount() && !existsSync(this.o.dataDir)) this.shutdown('the data directory was removed');
    else if (!now) {
      this.log('socket file is gone, listening again');
      try { ensurePrivateDir(this.paths.dir); this.server?.close(); await this.listen(); } catch (e) { this.log(`listen: ${(e as Error).message}`); }
    } else if (!this.liveCount()) {
      const there = await helloOf(this.paths.socket); // a backup or a touch changes the file's time, and it is still ours
      if (!there || this.liveCount()) return;
      if (there.pid === process.pid && there.startedAt === this.startedAt) { this.identity = now; return; }
      this.server = undefined; // closing it would remove the other one's socket file
      this.shutdown('another ptyd has taken over');
    }
  }

  records(): ShellRecord[] { return [...this.shells.values()].map(s => s.record()); }
  liveCount(): number { let n = 0; for (const s of this.shells.values()) if (s.alive) n++; return n; }

  /** Tell the watchers soon. A program that sets the title in a loop costs one message per beat. */
  changed(): void {
    if (this.announce || this.stopped) return;
    this.announce = setTimeout(() => {
      this.announce = undefined;
      const shells = this.records();
      for (const c of this.conns) if (c.watching) c.ctrl({ t: 'shells', shells });
    }, 40);
  }

  create(m: Record<string, unknown>): { shell: ShellRecord } | { code: ErrCode; message: string } {
    if (m.cwd !== undefined && typeof m.cwd !== 'string') return { code: 'bad-request', message: 'cwd must be a string.' };
    const cmd = m.command;
    if (cmd !== undefined && !(Array.isArray(cmd) && cmd.length && cmd.every(s => typeof s === 'string' && !s.includes('\0')))) {
      return { code: 'bad-request', message: 'command must be a list of strings.' };
    }
    if (this.liveCount() >= this.limits.maxLive) return { code: 'limit', message: `There are already ${this.limits.maxLive} shells. Close one first.` };
    const shell = loginShell(typeof m.shell === 'string' ? m.shell : this.env.DECK_SHELL);
    const env = shellEnv(this.env, shell);
    const cwd = resolveCwd(m.cwd as string | undefined, env.HOME ?? homedir());
    if (!cwd) return { code: 'bad-cwd', message: 'That folder does not exist.' };
    const command = cmd as string[] | undefined;
    try {
      const s = new Shell(this, { ...shellArgs(shell, command), env, cwd, cols: clampCols(m.cols), rows: clampRows(m.rows), title: sanitizeTitle(basename(command?.[0] ?? shell)) });
      this.shells.set(s.id, s);
      this.changed();
      return { shell: s.record() };
    } catch (e) {
      this.log(`spawn failed: ${(e as Error).message}`);
      return { code: 'spawn-failed', message: `The shell could not be started: ${(e as Error).message}` };
    }
  }

  kill(id: string): boolean {
    const s = this.shells.get(id);
    if (!s) return false;
    if (s.alive) s.kill(); else this.remove(s);
    return true;
  }

  ended(s: Shell): void {
    if (s.removeOnExit) this.remove(s);
    const ended = [...this.shells.values()].filter(x => !x.alive);
    for (const x of ended.slice(0, Math.max(0, ended.length - this.limits.maxEnded))) this.remove(x);
    this.changed();
  }

  private remove(s: Shell): void {
    this.shells.delete(s.id);
    s.dispose();
    this.changed();
  }

  shutdown(why: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.log(`stopping: ${why}`);
    clearInterval(this.tick);
    clearTimeout(this.announce);
    this.server?.close(); // removes the socket file
    for (const s of this.shells.values()) s.dispose();
    for (const c of this.conns) c.socket.end();
    this.o.onShutdown?.(why);
  }
}

/** Identifies a file across renames, also where inode numbers are reused at once. */
function fileIdentity(path: string): string {
  try { const s = statSync(path, { bigint: true }); return `${s.ino}:${s.mtimeNs}`; } catch { return ''; }
}

/** True when something listens there. Slow counts as listening. */
function answers(path: string): Promise<boolean> {
  return new Promise(done => {
    const s = net.connect(path);
    const end = (v: boolean) => { clearTimeout(t); s.destroy(); done(v); };
    const t = setTimeout(() => end(true), 2000);
    s.once('connect', () => end(true));
    s.once('error', (e: NodeJS.ErrnoException) => end(!['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'].includes(e.code ?? '')));
  });
}

/** What whoever listens there says about itself. */
function helloOf(path: string): Promise<HelloReply | undefined> {
  return new Promise(done => {
    const s = net.connect(path), decoder = new FrameDecoder();
    const end = (v?: HelloReply) => { clearTimeout(t); s.destroy(); done(v); };
    const t = setTimeout(() => end(), 2000);
    s.once('connect', () => { s.write(encodeCtrl({ t: 'hello', magic: PTYD_MAGIC, v: PTYD_PROTOCOL, min: PTYD_MIN })); });
    s.on('data', chunk => {
      try { for (const f of decoder.push(chunk as Buffer)) { end((readHello(parseCtrl(f.payload)) ?? undefined) as HelloReply | undefined); return; } } catch { end(); }
    });
    s.on('error', () => { /* close follows */ });
    s.once('close', () => end());
  });
}

/* ----------------------------------------------------------------- process */

// Never to stdout: whoever started this may be gone, and writing into a closed pipe would end the process and every shell with it.
function fileLog(path: string): (line: string) => void {
  try { if (statSync(path).size > 512 * 1024) renameSync(path, `${path}.1`); } catch { /* none yet */ }
  let minute = 0, lines = 0;
  return line => {
    const now = Date.now();
    if (Math.floor(now / 60_000) !== minute) { minute = Math.floor(now / 60_000); lines = 0; }
    if (++lines > 100) return;
    try { appendFileSync(path, `${new Date(now).toISOString()} [${process.pid}] ${line}\n`, { mode: 0o600 }); } catch { /* disk full, or the directory is gone */ }
  };
}

async function run(): Promise<void> {
  const at = process.argv.indexOf('--data');
  const dataDir = (at > 0 && process.argv[at + 1]) || process.env.DECK_DATA || join(homedir(), '.local', 'share', 'deck');
  const log = fileLog(ptydPaths(dataDir).log);
  const env = { ...process.env };
  delete process.env.DECK_TOKEN;
  for (const s of ['SIGHUP', 'SIGINT'] as const) process.on(s, () => { /* not ours to end */ });
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  process.on('uncaughtException', e => log(`uncaught: ${e?.stack ?? e}`));
  process.on('unhandledRejection', e => log(`unhandled: ${(e as Error)?.stack ?? e}`));

  const host = new PtyHost({ dataDir, env, log, onShutdown: () => setTimeout(() => process.exit(PTYD_EXIT.ok), 100) });
  let result: 'started' | 'running';
  try {
    if (!existsSync(dataDir)) throw new Error(`${dataDir} does not exist`);
    result = await host.start();
  } catch (e) {
    log(`could not start: ${(e as Error).message}`);
    console.error(`error: ptyd could not start: ${(e as Error).message}`);
    process.exit(PTYD_EXIT.failed);
  }
  if (result === 'running') { log('another ptyd is running'); process.exit(PTYD_EXIT.alreadyRunning); }
  keepSpawnHelper(host.paths.dir);
  process.on('SIGTERM', () => { if (host.liveCount()) log('SIGTERM ignored, shells are running'); else host.shutdown('SIGTERM'); });
  // Do not keep the release directory, or whatever it was started in, busy.
  try { process.chdir(homedir()); } catch { /* stay */ }
  // No process.title: on macOS it makes pgrep -fl print the environment, with whatever secrets are in it, as if it were arguments.
  log(`started, protocol ${PTYD_PROTOCOL}`);
}

const isEntry = (): boolean => {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (isEntry()) void run();
