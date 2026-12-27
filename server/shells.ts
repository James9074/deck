// Client of ptyd, the process that owns the shells. Stopping this side, or killing it, never ends a shell.
//
// One control connection follows the list and reconnects by itself. Every open terminal has a connection of its own, so a browser
// that falls behind slows down nothing but itself.

import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ShellInfo } from '../shared/types.ts';
import {
  FRAME, FrameDecoder, PTYD_EXIT, PTYD_MAGIC, PTYD_MIN, PTYD_PROTOCOL, clampCols, clampRows, cleanEnv, encodeBytes, encodeCtrl,
  ensurePrivateDir, isPrivateDir, parseCtrl, ptydPaths, readHello,
} from './ptyd/protocol.ts';
import type { FromPtyd, HelloReply, PtydPaths, ShellRecord, ToPtyd } from './ptyd/protocol.ts';
import { asBefore } from './heap.ts';
import { createOnce } from './once.ts';
import type { Once } from './once.ts';
import { HttpError } from './services.ts';
import type { Config, Log, Router, Services, ShellService, Unsub } from './services.ts';
import type { FlowTermHandle } from './term.ts';

export type ShellErrorCode = 'not-found' | 'bad-cwd' | 'bad-request' | 'limit' | 'spawn-failed' | 'busy' | 'version' | 'unavailable';
export class ShellError extends Error {
  readonly code: ShellErrorCode;
  constructor(code: ShellErrorCode, message: string) { super(message); this.name = 'ShellError'; this.code = code; }
}

export interface ShellsOptions {
  /** ptyd's entry file; found next to this module when left out. DECK_PTYD overrides. */
  entry?: string;
  /** Start ptyd when nothing listens. Default true. */
  autoStart?: boolean;
  /** Leave the start to the launcher for this long first. Default 4 s when a launcher runs this server, else 0. */
  graceMs?: number;
  env?: NodeJS.ProcessEnv;
  readyMs?: number; // how long start(), create() and open() wait for ptyd
  version?: number; minVersion?: number; // tests only
  /** Program for full shells, asked for each one; empty means the login shell. */
  shell?: () => string | undefined;
}

export interface ShellStatus { state: 'stopped' | 'connecting' | 'ready' | 'outdated'; pid?: number; error?: string }
export interface Shells extends ShellService {
  /** The same as open(), with flow control and size changes. */
  open(id: string, cols: number, rows: number): Promise<FlowTermHandle>;
  status(): ShellStatus;
}

const delay = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });

/* -------------------------------------------------------------- connection */

/** One connection to ptyd, past the handshake. */
class PtydConn {
  hello!: HelloReply;
  onCtrl: (m: FromPtyd) => void = () => {};
  onBytes: (type: 'data' | 'snap', b: Buffer) => void = () => {};
  readonly closed: Promise<void>;
  private readonly decoder = new FrameDecoder();
  private readonly waiting = new Map<number, { ok: (m: FromPtyd & { t: 'ok' }) => void; fail: (e: Error) => void }>();
  private greeted?: { ok: () => void; fail: (e: Error) => void };
  private rid = 0;
  readonly socket: net.Socket;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', c => this.data(c as Buffer));
    socket.on('error', () => { /* close follows */ });
    this.closed = new Promise(done => socket.once('close', () => {
      const gone = new ShellError('unavailable', 'The shell host went away.');
      this.greeted?.fail(gone);
      for (const w of this.waiting.values()) w.fail(gone);
      this.waiting.clear();
      done();
    }));
  }

  static async open(paths: PtydPaths, v: { version: number; min: number }, timeoutMs = 4000): Promise<PtydConn> {
    if (!isPrivateDir(paths.dir)) throw new ShellError('unavailable', `${paths.dir} is open to other users.`);
    const socket = net.connect(paths.socket);
    await new Promise<void>((ok, fail) => { socket.once('connect', ok); socket.once('error', fail); });
    const c = new PtydConn(socket);
    const timer = setTimeout(() => socket.destroy(), timeoutMs);
    try {
      await new Promise<void>((ok, fail) => {
        c.greeted = { ok, fail };
        c.send({ t: 'hello', magic: PTYD_MAGIC, v: v.version, min: v.min });
      });
    } finally { clearTimeout(timer); c.greeted = undefined; }
    return c;
  }

  send(m: ToPtyd): void { if (this.socket.writable) this.socket.write(encodeCtrl(m)); }
  sendBytes(b: Uint8Array): void { if (this.socket.writable && b.byteLength) this.socket.write(encodeBytes(FRAME.data, b)); }

  request(m: DistributiveOmit<Extract<ToPtyd, { rid: number }>, 'rid'>, rid = this.nextRid(), timeoutMs = 8000): Promise<FromPtyd & { t: 'ok' }> {
    return new Promise((ok, fail) => {
      if (!this.socket.writable) { fail(new ShellError('unavailable', 'The shell host went away.')); return; }
      const t = setTimeout(() => { this.waiting.delete(rid); fail(new ShellError('unavailable', 'The shell host did not answer.')); }, timeoutMs);
      this.waiting.set(rid, { ok: r => { clearTimeout(t); ok(r); }, fail: e => { clearTimeout(t); fail(e); } });
      this.send({ ...m, rid } as ToPtyd);
    });
  }
  nextRid(): number { return ++this.rid; }

  private data(chunk: Buffer): void {
    try {
      for (const f of this.decoder.push(chunk)) {
        if (this.socket.destroyed) return;
        if (f.type === FRAME.ctrl) this.ctrl(parseCtrl(f.payload)); else this.onBytes(f.type === FRAME.data ? 'data' : 'snap', f.payload);
      }
    } catch { this.socket.destroy(); }
  }

  private ctrl(raw: { t: string; [k: string]: unknown }): void {
    if (this.greeted && !this.hello) {
      if (!readHello(raw)) { this.socket.destroy(); return; }
      this.hello = raw as unknown as HelloReply;
      this.greeted.ok();
      return;
    }
    const m = raw as unknown as FromPtyd;
    if (m.t === 'ok' || m.t === 'err') {
      const w = this.waiting.get(m.rid);
      this.waiting.delete(m.rid);
      if (m.t === 'ok') w?.ok(m); else w?.fail(new ShellError(m.code, m.message));
      return;
    }
    this.onCtrl(m);
  }

  close(): void { this.socket.destroy(); }
}
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/* ------------------------------------------------------------------ handle */

interface HandleHost { connect(): Promise<PtydConn>; stopped(): boolean }

const HELD_MAX = 4 << 20;

class ShellHandle implements FlowTermHandle {
  cols: number;
  rows: number;
  private readonly id: string;
  private readonly host: HandleHost;
  private conn?: PtydConn;
  private first?: string; // the snapshot that came with the attachment, until someone asks for it
  private held: Buffer[] = []; // the output that follows it, until the caller has the snapshot and listens
  private heldBytes = 0;
  private flowing = false;
  private snapParts: Buffer[] = [];
  private snapWaiting?: { rid: number; ok: (s: string) => void; promise: Promise<string> };
  private dropOutput = false; // what arrives now is part of the snapshot being waited for
  private want: { cols: number; rows: number }; // the size this viewer asked for; cols and rows are the shell's
  private typed: Uint8Array[] = []; // while it is not connected: a command with a piece missing is another command
  private typedBytes = 0;
  private exited = false;
  private exitCode: number | null = null;
  private closed = false;
  private readonly data = new Set<(d: Uint8Array) => void>();
  private readonly exits = new Set<(c: number | null) => void>();
  private readonly sizes = new Set<(cols: number, rows: number) => void>();

  constructor(host: HandleHost, id: string, cols: number, rows: number) {
    this.host = host;
    this.id = id;
    this.cols = clampCols(cols);
    this.rows = clampRows(rows);
    this.want = { cols: this.cols, rows: this.rows };
  }

  async open(): Promise<void> { this.first = await this.attach(); }

  /** Attach to the shell on a fresh connection. Resolves with a snapshot; output that follows it goes to output(). */
  private async attach(): Promise<string> {
    const conn = await this.host.connect();
    if (this.closed) { conn.close(); throw new ShellError('unavailable', 'Closed.'); }
    this.snapParts = [];
    this.snapWaiting = undefined;
    this.dropOutput = false;
    conn.onBytes = (type, b) => { if (type === 'snap') this.snapParts.push(b); else this.output(b); };
    conn.onCtrl = m => this.ctrl(m);
    try {
      const rid = conn.nextRid(), { want } = this;
      const snap = this.expectSnapshot(conn, rid);
      const reply = await conn.request({ t: 'attach', id: this.id, ...want }, rid);
      if (reply.shell) { this.cols = reply.shell.cols; this.rows = reply.shell.rows; }
      const s = await snap;
      this.conn = conn;
      if (this.want !== want) conn.send({ t: 'resize', ...this.want });
      for (const b of this.typed.splice(0)) conn.sendBytes(b);
      this.typedBytes = 0;
      void conn.closed.then(() => this.lost(conn));
      return s;
    } catch (e) {
      conn.close();
      throw e;
    }
  }

  private expectSnapshot(conn: PtydConn, rid: number): Promise<string> {
    let ok!: (s: string) => void, fail!: (e: Error) => void;
    const promise = new Promise<string>((y, n) => { ok = y; fail = n; });
    this.snapWaiting = { rid, ok, promise };
    const t = setTimeout(() => fail(new ShellError('unavailable', 'The shell host did not answer.')), 20_000);
    void conn.closed.then(() => fail(new ShellError('unavailable', 'The shell host went away.')));
    const settled = (): void => {
      clearTimeout(t);
      if (this.snapWaiting?.promise === promise) { this.snapWaiting = undefined; this.dropOutput = false; }
    };
    promise.then(settled, settled);
    return promise;
  }

  private ctrl(m: FromPtyd): void {
    if (m.t === 'snap-end') {
      const s = Buffer.concat(this.snapParts).toString('utf8');
      this.snapParts = [];
      if (this.snapWaiting?.rid !== m.rid) return;
      this.dropOutput = false;
      this.snapWaiting.ok(s);
      this.snapWaiting = undefined;
    } else if (m.t === 'size') {
      this.cols = m.cols;
      this.rows = m.rows;
      for (const cb of [...this.sizes]) cb(m.cols, m.rows);
    } else if (m.t === 'exit') this.exit(m.code);
  }

  private output(b: Buffer): void {
    if (this.dropOutput) return;
    if (this.flowing) { for (const cb of [...this.data]) cb(b); return; }
    this.held.push(b);
    this.heldBytes += b.length;
    if (this.heldBytes > HELD_MAX) this.conn?.socket.pause();
  }

  /** Called once the snapshot was handed out; output starts after the caller had a chance to use it. */
  private flow(): void {
    setImmediate(() => {
      if (this.flowing || this.closed || !this.data.size) return; // onData starts it again
      this.flowing = true;
      const held = this.held;
      this.held = [];
      this.heldBytes = 0;
      for (const b of held) for (const cb of [...this.data]) cb(b);
      this.conn?.socket.resume();
    });
  }

  private exit(code: number | null): void {
    if (this.exited || this.closed) return;
    this.exited = true;
    this.exitCode = code;
    this.tellExit([...this.exits]);
  }
  /** Not before output that is still being held. */
  private tellExit(cbs: ((c: number | null) => void)[]): void {
    const tell = (): void => {
      if (this.closed) return;
      if (!this.flowing && this.held.length) { setTimeout(tell, 20); return; }
      for (const cb of cbs) if (this.exits.has(cb)) cb(this.exitCode);
    };
    if (this.flowing) tell(); else setImmediate(tell);
  }

  /** ptyd closed the connection: the shell was removed, or ptyd itself is gone, or only this connection failed. */
  private async lost(conn: PtydConn): Promise<void> {
    if (this.conn !== conn) return;
    this.conn = undefined;
    if (this.exited) return;
    for (let i = 0; i < 6 && !this.closed && !this.host.stopped(); i++) {
      await delay(i ? 400 : 50);
      if (this.closed) return;
      this.flowing = false; // the new connection's output must not overtake its snapshot
      this.held = [];
      this.heldBytes = 0;
      try {
        const snap = await this.attach();
        if (this.first !== undefined) this.first = snap; // nobody has asked for the first one yet
        else { this.held.unshift(Buffer.from(snap, 'utf8')); this.flow(); }
        for (const cb of [...this.sizes]) cb(this.cols, this.rows);
        return;
      } catch (e) { if (e instanceof ShellError && e.code === 'not-found') break; }
    }
    if (!this.host.stopped()) this.exit(null);
  }

  async snapshot(): Promise<string> {
    if (this.first !== undefined) {
      const s = this.first;
      this.first = undefined;
      this.flow();
      return s;
    }
    if (this.snapWaiting) return this.snapWaiting.promise;
    const conn = this.conn;
    if (!conn) throw new ShellError('unavailable', 'The shell is not connected.');
    this.dropOutput = true;
    const rid = conn.nextRid();
    const p = this.expectSnapshot(conn, rid);
    conn.socket.resume();
    conn.send({ t: 'snapshot', rid });
    return p;
  }

  onData(cb: (d: string | Uint8Array) => void): Unsub {
    this.data.add(cb);
    if (this.first === undefined && !this.flowing) this.flow();
    return () => { this.data.delete(cb); };
  }
  onExit(cb: (c: number | null) => void): Unsub {
    this.exits.add(cb);
    if (this.exited) this.tellExit([cb]);
    return () => { this.exits.delete(cb); };
  }
  onSize(cb: (cols: number, rows: number) => void): Unsub { this.sizes.add(cb); return () => { this.sizes.delete(cb); }; }

  write(d: string | Uint8Array): void {
    if (this.exited || this.closed) return;
    const b = typeof d === 'string' ? Buffer.from(d, 'utf8') : d;
    if (this.conn?.socket.writable) this.conn.sendBytes(b);
    else if (this.typedBytes < HELD_MAX) { this.typed.push(b); this.typedBytes += b.byteLength; }
  }
  resize(cols: number, rows: number): void {
    this.want = { cols: clampCols(cols, this.cols), rows: clampRows(rows, this.rows) };
    this.conn?.send({ t: 'resize', ...this.want });
  }
  get inputBacklog(): number { return this.typedBytes + (this.conn?.socket.writableLength ?? 0); }
  pause(): void { this.conn?.socket.pause(); }
  resume(): void { this.conn?.socket.resume(); }

  /** Detach. The shell goes on. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.conn?.close();
    this.conn = undefined;
    this.held = [];
    this.typed = [];
    this.data.clear();
    this.exits.clear();
    this.sizes.clear();
  }
}

/* ------------------------------------------------------------------- start */

const here = dirname(fileURLToPath(import.meta.url));

/** How to run ptyd: the bundle next to the server bundle in a release, the source through tsx in a working copy. */
export function ptydCommand(entry?: string, base: string = here): { args: string[] } | null {
  const file = entry ?? ['ptyd.js', 'ptyd/main.js', 'ptyd/main.ts'].map(f => join(base, f)).find(f => existsSync(f));
  if (!file || !existsSync(file)) return null;
  if (!file.endsWith('.ts')) return { args: ['--enable-source-maps', file] };
  try {
    const tsx = createRequire(pathToFileURL(file)).resolve('tsx');
    return { args: ['--import', pathToFileURL(tsx).href, file] };
  } catch { return { args: ['--experimental-strip-types', file] }; }
}

/** Start ptyd in a session of its own, so that nothing that happens to this process or its terminal reaches it. */
function launch(paths: PtydPaths, dataDir: string, cmd: { args: string[] }, env: NodeJS.ProcessEnv, gone: (code: number | null) => void): void {
  ensurePrivateDir(paths.dir);
  const log = openSync(paths.log, 'a', 0o600);
  try {
    const keep = env.DECK_SHELL ? { DECK_SHELL: env.DECK_SHELL } : {};
    const child = asBefore(() => spawn(process.execPath, [...cmd.args, '--data', dataDir], {
      detached: true, stdio: ['ignore', log, log], cwd: paths.dir, env: { ...cleanEnv(env), ...keep },
    }));
    child.once('error', () => gone(null));
    child.once('exit', code => gone(code));
    child.unref();
  } finally { closeSync(log); }
}

/* ----------------------------------------------------------------- service */

export function createShells(config: Pick<Config, 'dataDir' | 'hostId'>, log: Log, o: ShellsOptions = {}): Shells {
  let paths: PtydPaths;
  try { paths = ptydPaths(config.dataDir); } catch (e) { return unusable((e as Error).message, log); } // the rest of the deck still works
  const env = o.env ?? process.env;
  const autoStart = o.autoStart ?? true;
  const graceMs = o.graceMs ?? (env.DECK_RELEASE ? 4000 : 0);
  const readyMs = o.readyMs ?? 8000;
  const speak = { version: o.version ?? PTYD_PROTOCOL, min: o.minVersion ?? PTYD_MIN };

  let state: ShellStatus = { state: 'stopped' };
  let control: PtydConn | undefined;
  let list: ShellInfo[] = [];
  let running = false;
  let generation = 0;
  let wake: () => void = () => {};
  const listeners = new Set<(all: ShellInfo[]) => void>();
  const waiters = new Set<() => void>(); // look again after any change of state or list

  const info = (r: ShellRecord): ShellInfo => ({
    id: r.id, host: config.hostId, cwd: r.cwd, title: r.title, startedAt: r.startedAt, alive: r.alive,
    ...(r.exitCode === undefined ? {} : { exitCode: r.exitCode }), cols: r.cols, rows: r.rows,
  });
  const setList = (next: ShellInfo[]): void => {
    if (JSON.stringify(next) === JSON.stringify(list)) return;
    list = next;
    for (const cb of listeners) cb(list);
    for (const f of [...waiters]) f();
  };
  const setState = (s: ShellStatus): void => {
    state = s;
    for (const f of [...waiters]) f();
  };
  const pauseFor = (ms: number): Promise<void> => new Promise(done => {
    const t = setTimeout(done, ms);
    wake = () => { clearTimeout(t); done(); };
  });

  let startedAt = 0, childGone = true, failures = 0;
  const maybeLaunch = (missingSince: number): void => {
    if (!autoStart || !childGone) return;
    const now = Date.now();
    if (now - missingSince < graceMs || now - startedAt < Math.min(30_000, 250 * 2 ** failures)) return;
    const cmd = ptydCommand(o.entry ?? env.DECK_PTYD);
    if (!cmd) { setState({ state: 'connecting', error: 'The shell host is not part of this build.' }); return; }
    startedAt = now;
    childGone = false;
    log.info('starting ptyd');
    try {
      launch(paths, config.dataDir, cmd, env, code => {
        childGone = true;
        if (code === PTYD_EXIT.ok || code === PTYD_EXIT.alreadyRunning) return;
        failures++;
        log.warn('ptyd ended', { code });
        if (state.state === 'connecting') setState({ state: 'connecting', error: `The shell host could not be started (exit code ${code ?? 'none'}). See ${paths.log}` });
      });
    } catch (e) {
      childGone = true;
      failures++;
      setState({ state: 'connecting', error: `The shell host could not be started: ${(e as Error).message}` });
    }
  };

  /** Follow one ptyd until it goes away. */
  const follow = async (conn: PtydConn): Promise<void> => {
    const outdated = !conn.hello.ok;
    let replacing = false;
    const onShells = (records: ShellRecord[]): void => {
      setList(records.map(info));
      // An older ptyd is replaced as soon as it holds no live shell. Until then its shells can be seen and closed, not opened.
      if (!outdated || replacing || records.some(r => r.alive)) return;
      replacing = true;
      log.info('replacing an older ptyd', { from: conn.hello.v, to: speak.version });
      conn.request({ t: 'shutdown' }).catch(() => { replacing = false; });
    };
    conn.onCtrl = m => { if (m.t === 'shells') onShells(m.shells); };
    control = conn;
    const since = Date.now();
    if (outdated) log.warn('ptyd speaks another protocol', { theirs: conn.hello.v, ours: speak.version, shells: conn.hello.shells.length });
    onShells(conn.hello.shells);
    setState({ state: outdated ? 'outdated' : 'ready', pid: conn.hello.pid });
    conn.send({ t: 'watch' });
    await conn.closed;
    if (Date.now() - since > 10_000) failures = 0; // one that keeps ending right after it was started is started less and less often
    if (control === conn) control = undefined;
    if (running && !control) setState({ state: 'connecting' });
  };

  const loop = async (): Promise<void> => {
    const mine = ++generation, on = (): boolean => running && mine === generation;
    let missingSince = Date.now(), wait = 40;
    while (on()) {
      try {
        const conn = await PtydConn.open(paths, speak);
        if (!on()) { conn.close(); break; }
        wait = 40;
        await follow(conn);
        missingSince = Date.now();
        if (on()) log.warn('connection to ptyd ended');
      } catch {
        if (!on()) break;
        maybeLaunch(missingSince);
        // Shells that nobody holds any more must not stay in the list.
        if (Date.now() - missingSince > 3000) setList([]);
        await pauseFor(wait);
        wait = Math.min(wait * 1.5, 2000);
      }
    }
  };

  const until = (ok: () => boolean, ms: number): Promise<boolean> => new Promise(done => {
    if (ok()) { done(true); return; }
    const finish = (v: boolean): void => { clearTimeout(t); waiters.delete(check); done(v); };
    const check = (): void => { if (ok()) finish(true); };
    const t = setTimeout(() => finish(false), ms);
    waiters.add(check);
  });

  const unavailable = (): ShellError => new ShellError('unavailable', state.error ?? 'The shell host is not running.');
  const outdated = (): ShellError => {
    const n = list.filter(s => s.alive).length;
    return new ShellError('version', `The shell host is from another release and still holds ${n} shell${n === 1 ? '' : 's'}. Close ${n === 1 ? 'it' : 'them'} to update it.`);
  };
  const ready = async (): Promise<PtydConn> => {
    wake();
    await until(() => state.state === 'ready' || state.state === 'outdated' || !running, readyMs);
    if (state.state === 'outdated') throw outdated();
    if (state.state !== 'ready' || !control) throw unavailable();
    return control;
  };

  return {
    async start() {
      if (running) return;
      running = true;
      setState({ state: 'connecting' });
      void loop();
      // The rest of the server works without shells, so neither fail the boot over them nor hold it up for long.
      if (!await until(() => state.state !== 'connecting', Math.min(readyMs, 3000)) && running) log.warn('ptyd is not reachable yet', state.error);
    },

    stop() {
      if (!running) return;
      running = false;
      control?.close();
      wake();
      setState({ state: 'stopped' });
    },

    status: () => ({ ...state }),
    list: () => [...list],
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },

    async create(c) {
      const conn = await ready();
      const shell = o.shell?.() || undefined;
      // A ptyd from before protocol 2 does not know the field. It runs the program as a command of the login shell.
      const how = !shell ? { command: c.command } : conn.hello.v >= 2 ? { shell, command: c.command } : { command: c.command ?? [shell, '-l'] };
      const r = await conn.request({ t: 'create', cwd: c.cwd, cols: clampCols(c.cols), rows: clampRows(c.rows), ...how });
      if (!r.shell) throw unavailable();
      const made = info(r.shell);
      if (!list.some(s => s.id === made.id)) setList([...list, made]);
      return made;
    },

    async open(id, cols, rows) {
      await ready();
      const h = new ShellHandle({
        stopped: () => !running,
        async connect() {
          const c = await PtydConn.open(paths, speak);
          if (!c.hello.ok) { c.close(); throw outdated(); }
          return c;
        },
      }, id, cols, rows);
      try { await h.open(); } catch (e) {
        h.close();
        throw e instanceof ShellError ? e : new ShellError('unavailable', 'The shell host is not running.');
      }
      return h;
    },

    async kill(id) {
      await until(() => !!control || !running, readyMs);
      if (!control) throw unavailable();
      await control.request({ t: 'kill', id });
      // A shell that ignores the hangup is killed after two seconds. Whoever asked wants it gone from the list when this returns.
      await until(() => !list.some(s => s.id === id) || !running, 3500);
    },
  };
}

function unusable(error: string, log: Log): Shells {
  const no = (): Promise<never> => Promise.reject(new ShellError('unavailable', error));
  return { start: async () => { log.error(error); }, stop() {}, status: () => ({ state: 'stopped', error }), list: () => [], onChange: () => () => {}, create: no, open: no, kill: no };
}

/* ------------------------------------------------------------------ routes */

const STATUS: Record<ShellErrorCode, number> = {
  'not-found': 404, 'bad-cwd': 400, 'bad-request': 400, limit: 409, 'spawn-failed': 500, busy: 409, version: 409, unavailable: 503,
};
const http = (e: unknown): never => {
  if (e instanceof ShellError) throw new HttpError(STATUS[e.code] ?? 500, e.code, e.message);
  throw e;
};
const ID = /^[a-z0-9]{4,40}$/;

export function register(router: Router, { shells, once = createOnce() }: Pick<Services, 'shells'> & { once?: Once }): void {
  router.on('GET', 'shells', () => shells.list());
  router.on('POST', 'shells', async ctx => {
    const b = await ctx.json<{ cwd?: unknown; cols?: unknown; rows?: unknown; clientId?: unknown } | null>();
    if (!b || typeof b !== 'object') throw new HttpError(400, 'bad-request', 'Expected an object.');
    if (b.cwd !== undefined && typeof b.cwd !== 'string') throw new HttpError(400, 'bad-request', 'cwd must be a string.');
    const { cwd, cols, rows, clientId } = b;
    return once.run('shell', clientId, () => shells.create({ cwd: cwd || undefined, cols: clampCols(cols), rows: clampRows(rows) })).catch(http);
  });
  router.on('DELETE', 'shells/:id', async ctx => {
    const id = ctx.params.id ?? '';
    if (!ID.test(id)) throw new HttpError(404, 'not-found', 'That shell is gone.');
    await shells.kill(id).catch(http);
    return { ok: true };
  });
}
