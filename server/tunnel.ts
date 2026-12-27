// The connection a node opens to its hub, and the connections the hub opens back through it (docs/hub.md). On one WebSocket both speak
// HTTP/2: the hub is the client and asks for a CONNECT stream per connection, the node answers each with a connection to its own server.

import { connect as connectHttp2, constants, performServerHandshake } from 'node:http2';
import type { ClientHttp2Stream, Http2Session, ServerHttp2Stream } from 'node:http2';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';

export const PROTOCOL = 1;
export const UPLINK_PATH = '/uplink';
/** Why one end closed the socket. The node acts on these. */
export const BYE = { done: 1001, broken: 1011, restarting: 1012, removed: 4401, silent: 4408, replaced: 4409 } as const;

export interface LinkOptions {
  pingMs?: number;
  /** Without any byte for this long it is over. */
  deadMs?: number;
  /** At once, when it can no longer be used. `onEnd` follows when it is known why. */
  onOver?(): void;
  onEnd?(code: number, reason: string): void;
}
export interface Link {
  readonly over: boolean;
  /** For how many ms nothing at all has come from the other end. */
  readonly heard: number;
  /** Every connection through it ends at once. */
  end(code: number, reason: string): void;
  /** Whether anything at all comes back within `ms`. If not, it is over. */
  check(ms: number): Promise<boolean>;
}
export interface HubLink extends Link {
  readonly streams: number;
  /** A connection to the node's own server. Never throws: what is wrong comes as its error. */
  connect(): TunnelSocket;
}

// What is under way stands in front of everything that comes after it, the pings and the keys someone types too. So the streams may have no
// more under way together than the line carries in a moment: STREAM follows the line. It is the window of each stream that does this and not the
// one of the connection, because HTTP/2 gives all of that to whichever stream is oldest. SESSION bounds what is ahead of HTTP/2 itself.
const STREAM_LEAST = 16 << 10, STREAM_FIRST = 64 << 10, STREAM_MOST = 1 << 20, SESSION_WINDOW = 4 << 20, HELD_MAX = 4 * SESSION_WINDOW;
const QUEUE_MS = 250, MEASURE_MS = 250;
const MESSAGE = 64 * 1024; // pings and other streams get their turn between two of these
const GOODBYE_MS = 500, LINGER_MS = 10_000;
const MAX_STREAMS = 256;
const SESSION = { settings: { enablePush: false, initialWindowSize: STREAM_FIRST, maxConcurrentStreams: 2 * MAX_STREAMS }, maxSessionMemory: 512 };
/** The most a WebSocket message of either side may hold. */
export const MAX_MESSAGE = 1 << 20;

const failed = (code: string, why = 'the tunnel was closed'): NodeJS.ErrnoException => Object.assign(new Error(why), { code });
const ignore = (): void => {};

/**
 * The WebSocket as a stream of bytes. It goes on reading when HTTP/2 does not: two ends that both wait for the other to read would wait for
 * ever. It ends without an error event, since HTTP/2 does not listen for one any more once it has ended itself.
 */
class Carrier extends Duplex {
  private ws: WebSocket;
  private bye: [number, string] = [BYE.done, ''];
  constructor(ws: WebSocket) {
    super({ allowHalfOpen: false });
    this.ws = ws;
    ws.on('message', (data, binary) => {
      if (!binary || this.readableLength > HELD_MAX) this.goodbye(BYE.broken, 'not a tunnel');
      else this.push(data);
    });
    ws.on('error', ignore); // close follows
    ws.once('close', () => this.destroy());
  }
  goodbye(code: number, reason: string): void { this.bye = [code, reason]; this.destroy(); }
  private send(data: Buffer, cb: () => void): void {
    this.ws.send(data, { binary: true }, e => { if (e) this.destroy(); cb(); });
  }
  override _read(): void { /* messages come when they come */ }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void { this._writev([{ chunk }], cb); }
  override _writev(chunks: { chunk: Buffer }[], cb: () => void): void {
    const out: Buffer[] = [];
    let small: Buffer[] = [], size = 0;
    const flush = (): void => { if (size) out.push(small.length === 1 ? small[0]! : Buffer.concat(small, size)); small = []; size = 0; };
    for (const { chunk } of chunks) {
      for (let at = 0; at < chunk.length; at += MESSAGE) {
        const part = chunk.length > MESSAGE ? chunk.subarray(at, at + MESSAGE) : chunk;
        if (size + part.length > MESSAGE) flush();
        small.push(part); size += part.length;
      }
    }
    flush();
    if (!out.length) { cb(); return; }
    out.forEach((m, i) => this.send(m, i === out.length - 1 ? cb : ignore));
  }
  override _final(cb: () => void): void { cb(); } // the socket closes when this is destroyed, which follows
  override _destroy(_e: Error | null, cb: () => void): void {
    const { ws, bye: [code, reason] } = this;
    if (ws.readyState === ws.OPEN && code !== BYE.silent) {
      ws.close(code, reason);
      setTimeout(() => ws.terminate(), GOODBYE_MS).unref();
    } else ws.terminate();
    cb();
  }
}

/** `open`: the connections that end with it (HTTP/2 would end some of them as if they were complete), and how much of each has `come`. */
function watch<S extends Duplex>(ws: WebSocket, raw: Duplex, carrier: Carrier, session: Http2Session, open: Set<S>, come: (s: S) => number, o: LinkOptions): Link {
  const pingMs = o.pingMs ?? 15_000, deadMs = o.deadMs ?? 40_000;
  let heardAt = performance.now(), over = false, timer: NodeJS.Timeout | undefined;
  let window = STREAM_FIRST, settling = false, trip = Infinity, waited = 0, asking = false, bytes = 0, since = 0, busy = 1, measure: NodeJS.Timeout | undefined;
  const had = new WeakMap<S, number>();
  const heard = (c: Buffer): void => {
    heardAt = performance.now();
    if (!measure) { bytes = 0; since = heardAt; measure = setTimeout(fit, MEASURE_MS); measure.unref(); }
    bytes += c.length;
  };
  /** The round trip, and with it how long what is under way makes a ping wait. The shortest there ever was is what the line itself takes. */
  const ping = (): void => {
    if (asking) return;
    asking = true;
    try { session.ping((e, ms) => { asking = false; if (!e) { trip = Math.min(trip, ms); waited = ms - trip; } }); } catch { /* it has ended, and says so itself */ }
  };
  /** What the line carries in a round trip and a quarter of a second, shared by those that use it. More is given at once, less only while a ping has to wait. */
  function fit(): void {
    measure = undefined;
    if (over || bytes < STREAM_FIRST / 4) return;
    ping();
    let n = 0;
    for (const s of open) { const now = come(s); if (now - (had.get(s) ?? 0) >= STREAM_LEAST / 2) n++; had.set(s, now); }
    busy = Math.max(1, n, busy - 1);
    if (settling || trip === Infinity) return;
    const rate = bytes / (performance.now() - since), want = Math.round(Math.max(STREAM_LEAST, Math.min(STREAM_MOST, rate * (trip + QUEUE_MS) / busy)));
    if (Math.abs(want - window) < window / 8 || (want < window && waited <= QUEUE_MS)) return;
    window = want;
    settling = true;
    try { session.settings({ initialWindowSize: window }, () => { settling = false; }); } catch { /* ended meanwhile */ }
  }
  const pings = setInterval(ping, pingMs);
  const look = (): void => {
    const left = heardAt + deadMs - performance.now();
    if (left <= 0) end(BYE.silent, 'silent'); else { timer = setTimeout(look, left); timer.unref(); }
  };
  const end = (code: number, reason: string, mine = true): void => {
    if (over) return;
    over = true;
    clearInterval(pings); clearTimeout(timer); clearTimeout(measure);
    raw.off('data', heard);
    o.onOver?.();
    for (const s of open) s.destroy(failed('ECONNRESET'));
    carrier.goodbye(code, reason); // first, so that no GOAWAY gets ahead of the reason
    session.destroy();
    if (mine || ws.readyState === ws.CLOSED) o.onEnd?.(code, reason);
    else ws.once('close', (c, r) => (c === 1006 ? o.onEnd?.(code, reason) : o.onEnd?.(c, r.toString()))); // it may be the other end that has said why
  };
  pings.unref();
  look();
  raw.on('data', heard);
  ws.once('close', (code, reason) => end(code, reason.toString()));
  carrier.once('close', () => end(BYE.broken, 'broken', false));
  session.on('error', e => end(BYE.broken, (e as NodeJS.ErrnoException).code ?? 'broken', false));
  session.once('close', () => end(BYE.broken, 'broken', false));
  session.once('goaway', () => end(BYE.broken, 'broken', false)); // or it would take nothing new, and stay for as long as something old goes on
  session.once('connect', () => { try { session.setLocalWindowSize(SESSION_WINDOW); } catch { /* ended meanwhile */ } ping(); });
  return {
    get over() { return over; },
    get heard() { return performance.now() - heardAt; },
    end,
    async check(ms) {
      const asked = performance.now();
      asking = false; // whatever else it has been asked
      if (!over) ping();
      for (let left = ms; !over && heardAt < asked && left > 0; left = asked + ms - performance.now()) await new Promise(r => { setTimeout(r, Math.min(25, left)); });
      if (!over && heardAt < asked) end(BYE.silent, 'silent');
      return !over;
    },
  };
}

/* --------------------------------------------------------------- the hub's end */

/** `raw`: the TCP or TLS connection under `ws`. */
export function hubEnd(ws: WebSocket, raw: Duplex, o: LinkOptions & { maxStreams?: number } = {}): HubLink {
  const carrier = new Carrier(ws), open = new Set<TunnelSocket>(), max = o.maxStreams ?? MAX_STREAMS;
  const session = connectHttp2('http://deck', { ...SESSION, createConnection: () => carrier });
  const link = watch(ws, raw, carrier, session, open, t => t.bytesRead, o);
  const stream = (): ClientHttp2Stream | NodeJS.ErrnoException => {
    if (link.over) return failed('ECONNRESET');
    if (open.size >= max) return failed('EMFILE', 'too many connections through the tunnel');
    try { return session.request({ ':method': 'CONNECT', ':authority': 'deck' }, { endStream: false }); } catch (e) { return failed('ECONNRESET', (e as Error).message); }
  };
  return {
    get over() { return link.over; },
    get heard() { return link.heard; },
    get streams() { return open.size; },
    end: link.end, check: link.check,
    connect() {
      const s = new TunnelSocket(stream());
      if (!s.destroyed) { open.add(s); s.once('close', () => open.delete(s)); }
      return s;
    },
  };
}

/**
 * A stream that is given up is ended on this side, and what comes for it is thrown away until the other side has ended too. Were it reset,
 * what is already on its way would come for a stream that is gone, which nghttp2 up to 1.68 takes for an attack when it happens often.
 */
function letGo(s: ClientHttp2Stream | ServerHttp2Stream, reset: boolean): void {
  if (reset) { s.close(constants.NGHTTP2_CANCEL); return; }
  s.removeAllListeners('data');
  s.resume();
  s.end();
  const timer = setTimeout(() => s.close(constants.NGHTTP2_CANCEL), LINGER_MS);
  timer.unref();
  s.once('close', () => clearTimeout(timer));
}

/** What node:http and ws take for a TCP connection. Nothing is sent before the node's server has taken the connection, as with TCP. */
export class TunnelSocket extends Duplex {
  connecting = true;
  bytesRead = 0;
  readonly remoteAddress = '127.0.0.1'; // as the node's server sees it
  timeout?: number;
  private stream?: ClientHttp2Stream;
  private sent = 0;
  private writing?: (e?: Error | null) => void;
  private idle?: NodeJS.Timeout;

  constructor(to: ClientHttp2Stream | NodeJS.ErrnoException) {
    super({ allowHalfOpen: false });
    if (to instanceof Error) { setImmediate(() => this.destroy(to)); return; } // by then whoever asked for it listens
    this.stream = to;
    to.once('response', h => {
      if (this.destroyed) return;
      if (h[':status'] !== 200) { this.destroy(failed(/^E[A-Z0-9_]{2,30}$/.test(String(h['x-deck-error'])) ? String(h['x-deck-error']) : 'ECONNRESET', 'the node has no connection to its server')); return; }
      this.connecting = false;
      this.emit('connect');
      this.emit('ready');
    });
    to.on('data', (c: Buffer) => { this.bytesRead += c.length; this.idle?.refresh(); if (!this.push(c)) to.pause(); });
    to.once('end', () => { if (this.connecting) this.reset(); else this.push(null); });
    to.on('error', () => this.reset());
    to.once('close', () => { if (!to.readableEnded || to.rstCode) this.reset(); });
    to.pause(); // until someone reads
  }
  private reset(): void { if (!this.destroyed) this.destroy(failed('ECONNRESET')); }

  /** As with net.Socket, what is still buffered counts as written. */
  get bytesWritten(): number { return this.sent + this.writableLength; }

  override _read(): void { this.stream?.resume(); }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    if (this.connecting) { this.writing = cb; this.once('connect', () => this._write(chunk, _enc, cb)); return; }
    this.writing = cb;
    this.stream!.write(chunk, e => {
      if (this.writing !== cb) return; // already told
      this.writing = undefined;
      if (!e) { this.sent += chunk.length; this.idle?.refresh(); }
      cb(e ? failed('ECONNRESET') : null);
    });
  }
  override _writev(chunks: { chunk: Buffer }[], cb: (e?: Error | null) => void): void { this._write(Buffer.concat(chunks.map(c => c.chunk)), 'buffer' as BufferEncoding, cb); }
  override _final(cb: () => void): void {
    if (this.connecting) this.once('connect', () => this._final(cb)); else this.stream!.end(cb);
  }
  override _destroy(e: Error | null, cb: (e?: Error | null) => void): void {
    const s = this.stream, w = this.writing;
    this.connecting = false; this.writing = undefined;
    clearTimeout(this.idle);
    if (s && !s.destroyed && (e || !this.readableEnded || !this.writableFinished)) letGo(s, s.writableLength > 0); // what waits to be sent would keep the end waiting too
    w?.(e ?? failed('ECONNRESET'));
    cb(e);
  }

  destroySoon(): void {
    if (!this.writableEnded) this.end();
    if (this.writableFinished) this.destroy(); else this.once('finish', () => this.destroy());
  }
  setTimeout(ms: number, cb?: () => void): this {
    clearTimeout(this.idle);
    this.idle = undefined;
    this.timeout = ms;
    if (cb) { if (ms) this.once('timeout', cb); else this.off('timeout', cb); }
    if (ms && !this.destroyed) { this.idle = setTimeout(() => this.emit('timeout'), ms); this.idle.unref(); }
    return this;
  }
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
}

/* -------------------------------------------------------------- the node's end */

/** `open` connects to the node's own server, the only thing that can be reached from the other end. */
export function nodeEnd(ws: WebSocket, raw: Duplex, open: () => Socket, o: LinkOptions = {}): Link {
  const carrier = new Carrier(ws), locals = new Set<Socket>();
  // Every request the browser gives up resets a stream, and scrolling through pictures gives up many.
  const session = performServerHandshake(carrier, { ...SESSION, streamResetBurst: 10_000, streamResetRate: 1000 });
  session.on('stream', (stream, headers) => {
    stream.on('error', ignore); // close follows
    if (headers[':method'] !== 'CONNECT') { stream.respond({ ':status': 405 }, { endStream: true }); return; }
    const local = open();
    locals.add(local);
    local.once('close', () => locals.delete(local));
    pump(stream, local);
  });
  return watch(ws, raw, carrier, session, locals, l => l.bytesWritten, o);
}

function pump(stream: ServerHttp2Stream, local: Socket): void {
  let there = false, refused = false;
  local.setNoDelay(true);
  local.once('connect', () => {
    there = true;
    stream.respond({ ':status': 200 });
    local.pipe(stream);
    stream.pipe(local, { end: false });
  });
  // The hub never ends its way alone: it has all of the answer, or no use for the rest.
  stream.once('end', () => { if (there) local.destroySoon(); else local.destroy(); });
  local.on('error', (e: NodeJS.ErrnoException) => {
    if (there || stream.destroyed || stream.closed) return;
    refused = true;
    stream.respond({ ':status': 502, 'x-deck-error': e.code ?? 'ECONNRESET' }, { endStream: true });
  });
  local.once('close', () => { if (!refused && !local.readableEnded && !stream.destroyed) letGo(stream, false); }); // cut off: the answer is too short, and HTTP sees that
  stream.once('close', () => {
    if (local.readableEnded && local.writableEnded) local.setTimeout(LINGER_MS, () => local.destroy()); else local.destroy(); // complete, or torn down
  });
}
