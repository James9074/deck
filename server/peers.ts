// Other nodes: reachability, and the proxy for their HTTP API and sockets.
//
// The browser's cookie never leaves this node; a peer is asked with its own bearer token under the alias "self". Peers are trusted to
// run sessions, not to run script on this origin: only a short list of response headers is passed on, under our own CSP.
// A machine that is asleep swallows packets, and one that is frozen takes them and never answers. So every attempt has a deadline, a peer
// that keeps a request waiting is asked whether it is still there, and one that is known to be gone is refused at once.
//
// On a hub there are also the machines that joined it (docs/hub.md). They are reached through the connection they opened to it and in no
// other way, so one that has none is refused at once and never asked. Everything shares that connection: on an ordinary line one download
// makes an answer wait for seconds. As long as bytes come from there the machine is there, whichever answer is late.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, OutgoingHttpHeaders, RequestOptions, ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import type { Duplex, Readable } from 'node:stream';
import { urlToHttpOptions } from 'node:url';
import { WebSocket } from 'ws';
import type { ClientOptions } from 'ws';
import type { HostInfo, HostStatus } from '../shared/types.ts';
import { createHeartbeat } from './hub.ts';
import { refuseUpgrade, sendError } from './router.ts';
import { HttpError } from './services.ts';
import type { Config, Log, PeerConfig, Unsub } from './services.ts';

/** Marks a request that already came through a node, so that two nodes naming each other can never loop. */
export const HOP_HEADER = 'x-deck-hop';

export interface PeerOptions {
  /** Deadline for reaching a peer. Must stay under 3 s. */
  connectMs?: number;
  probeMs?: number;
  /** How long a peer that could not be reached is refused without trying. */
  downMs?: number;
  /** How long a peer may go without moving a byte: an upload it should take in, or an answer it should give or go on with. */
  idleMs?: number;
  /** The same for its answer to something that may take it a while: a message being typed, a session being started, an image being converted. */
  answerMs?: number;
  /** A request that is unanswered for this long has the peer asked whether it is still there. Must fit into 3 s together with probeMs. */
  nudgeMs?: number;
  /** How often a peer that is not being read is told that this end is still there. */
  holdMs?: number;
  /** A joined machine from which something came this recently is there, and for how long in all that puts off a deadline. */
  livelyMs?: number; patienceMs?: number;
  pollMs?: number; offlinePollMs?: number; idlePollMs?: number;
  lookup?: LookupFunction;
}

/** A joined machine that is connected. `heard`: for how many ms nothing has come from it. `seen` hears what it says about itself. */
export interface Attached { id: string; name: string; token: string; connect(): Duplex; heard?(): number; seen?(info: HostInfo): void }

export interface Peers {
  start(): void; stop(): void;
  has(id: string): boolean;
  /** Cached; never waits. Asking keeps the polling brisk. */
  list(): HostInfo[];
  /** Resolves when every peer has been asked once, or after `ms`. */
  ready(ms: number): Promise<void>;
  /** `path` is the peer's own path with query, e.g. /api/h/self/sessions. */
  proxy(id: string, req: IncomingMessage, res: ServerResponse, path: string): void;
  /** A request of this server's own. `idleMs`: how long nothing may move in either direction. */
  call(id: string, o: { method: 'GET' | 'POST'; path: string; type?: string; body?: Buffer | Readable; idleMs?: number; signal?: AbortSignal }): Promise<IncomingMessage>;
  /** `accept` completes the browser's handshake and hands over its socket. */
  upgrade(id: string, socket: Duplex, path: string, accept: (cb: (ws: WebSocket) => void) => void): void;
  /** A machine that joined is connected, until what is returned is called or another connection of the same one takes its place. */
  attach(c: Attached): Unsub;
  /** A machine that joined, offline until it is attached. For one that is known already: its name. */
  know(c: { id: string; name: string; lastSeen?: number }): void;
  forget(id: string): void;
  /** These first, in this order. */
  order(ids: readonly string[]): void;
}

type Known = Pick<HostInfo, 'hostname' | 'os' | 'platform' | 'cores' | 'cliVersion' | 'home'>;
/** A request the peer has not answered. `safe`: asking again does no harm. */
interface Flight { safe: boolean; since: number; drop(why: HttpError): void }
interface Peer {
  cfg: PeerConfig; url: URL;
  joined?: { via?: Attached };
  gen: number; // counts the connections of a joined one: how an earlier one ended says nothing about this one
  status: HostStatus; error?: string; info?: HostInfo; known: Known; lastSeen?: number; latencyMs?: number;
  fails: number; downUntil: number; heardAt: number; probedAt: number;
  flights: Set<Flight>;
  probing?: Promise<void>; timer?: NodeJS.Timeout;
}

// Request headers that describe this hop or this browser and must not travel on.
const DROP = new Set(['host', 'cookie', 'authorization', 'origin', 'referer', 'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect',
  'forwarded', 'via', 'upgrade-insecure-requests', 'priority', HOP_HEADER]);
const DROP_PREFIX = /^(sec-|proxy-|x-forwarded-|x-real-|cf-|tailscale-)/;
const PASS = ['content-type', 'content-length', 'content-encoding', 'content-disposition', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'vary', 'retry-after', 'allow'];
/** Pictures may be kept, for a while. Everything else is asked for again: another machine may be behind the same id by then. */
const KEPT = /^\/api\/h\/self\/(?:media\/[^/?]+(?:\/thumb)?|fs\/thumb)(?:\?|$)/, KEEP_SEC = 86_400;

// What is held here is seen late by the person, and is more than the peer's own idea of how far behind they are.
const HIGH_WATER = 256 * 1024, LOW_WATER = 64 * 1024;
const INTEREST_MS = 60_000;
const HEARD_MS = 150, NUDGE_AGAIN_MS = 3000, WAITED_MS = 500;

const SCRIPT = /^\s*(application|text)\/(x-)?(javascript|ecmascript|jscript|livescript)/i;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v.slice(0, 200) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []) as Record<string, unknown>[];

/** A peer's own HostInfo, reduced to the fields we know, with the types we expect. */
export function cleanInfo(v: unknown): HostInfo | null {
  const h = v as Record<string, unknown> | null;
  if (!h || typeof h !== 'object' || typeof h.id !== 'string') return null;
  const mem = h.mem as Record<string, unknown> | undefined, disk = h.disk as Record<string, unknown> | undefined;
  const load = Array.isArray(h.load) && h.load.length === 3 ? h.load.map(x => num(x) ?? 0) as [number, number, number] : undefined;
  const out: HostInfo = {
    id: h.id.slice(0, 64), name: str(h.name) ?? h.id.slice(0, 64), status: 'online',
    hostname: str(h.hostname), os: str(h.os), platform: str(h.platform), cores: num(h.cores), load, cpuPct: num(h.cpuPct), uptimeSec: num(h.uptimeSec),
    cliVersion: str(h.cliVersion), home: str(h.home), named: h.named === true || undefined,
    mem: mem && num(mem.total) ? { used: num(mem.used) ?? 0, total: num(mem.total)! } : undefined,
    disk: disk && num(disk.total) ? { used: num(disk.used) ?? 0, total: num(disk.total)!, mount: str(disk.mount) ?? '/' } : undefined,
    history: arr(h.history).slice(-300).map(x => ({ t: num(x.t) ?? 0, cpu: num(x.cpu) ?? 0, mem: num(x.mem) ?? 0 })),
    sessions: Array.isArray(h.sessions) ? arr(h.sessions).slice(0, 200).map(x => ({ sid: str(x.sid) ?? '', name: str(x.name) ?? '', cpu: num(x.cpu) ?? 0, mem: num(x.mem) ?? 0 })) : undefined,
  };
  for (const k of Object.keys(out) as (keyof HostInfo)[]) if (out[k] === undefined) delete out[k];
  return out;
}

const knownOf = (i: HostInfo | null): Known => {
  const out: Known = {};
  for (const k of ['hostname', 'os', 'platform', 'cores', 'cliVersion', 'home'] as const) if (i?.[k] !== undefined) Object.assign(out, { [k]: i[k] });
  return out;
};

export function forwardHeaders(req: IncomingMessage, token: string): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  const hop = new Set(String(req.headers.connection ?? '').toLowerCase().split(',').map(s => s.trim()));
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROP.has(k) && !DROP_PREFIX.test(k) && !hop.has(k)) out[k] = v;
  if (req.method === 'GET' || req.method === 'HEAD') delete out['content-length']; // their body is not passed on
  else if (req.headers['transfer-encoding'] !== undefined) out['transfer-encoding'] = 'chunked'; // Node sends the body of a DELETE unframed otherwise: the peer would read it as a request
  out.authorization = `Bearer ${token}`;
  out[HOP_HEADER] = '1';
  return out;
}

const UNREACHABLE = new Set(['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'EADDRNOTAVAIL']);
function explain(e: NodeJS.ErrnoException, name: string): string {
  const c = e.code ?? '';
  if (c === 'EMFILE') return `${name} has too many connections open. Try again in a moment.`;
  if (c === 'ECONNREFUSED') return `${name} is up, but the deck is not running there.`;
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return `${name}: the machine name cannot be found on this network.`;
  if (UNREACHABLE.has(c)) return `${name} does not answer. It may be asleep.`;
  if (/CERT|SELF_SIGNED|UNABLE_TO_|ERR_TLS/.test(c)) return `${name}: its certificate is not trusted on this machine.`;
  return `${name} cannot be reached.`;
}
const away = (name: string): string => `${name} is not connected. It may be asleep, or the deck is not running there.`;
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const timeout = (): NodeJS.ErrnoException => Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });

export function createPeers(config: Config, log: Log, o: PeerOptions = {}): Peers {
  const connectMs = o.connectMs ?? 2500, probeMs = o.probeMs ?? 2800, downMs = o.downMs ?? 2000, nudgeMs = o.nudgeMs ?? 150;
  const idleMs = o.idleMs ?? 20_000, answerMs = o.answerMs ?? 120_000, holdMs = o.holdMs ?? 5000;
  const livelyMs = o.livelyMs ?? 2500, patienceMs = o.patienceMs ?? 30_000;
  const clock = (): number => performance.now(); // the time of day may be set back
  const pollMs = o.pollMs ?? 10_000, offlinePollMs = o.offlinePollMs ?? 5000, idlePollMs = o.idlePollMs ?? 60_000;
  const heartbeat = createHeartbeat(10_000);
  const sockets = new Set<WebSocket>();
  const seenFile = join(config.dataDir, 'peers-seen.json');
  let running = false, stopped = false, lastAsked = -Infinity;

  const remembered = record((() => { try { return JSON.parse(readFileSync(seenFile, 'utf8')) as unknown; } catch { return undefined; } })());
  const peers = new Map<string, Peer>();
  function add(cfg: PeerConfig, joined?: Peer['joined']): Peer {
    const was = record(remembered[cfg.id]);
    const p: Peer = {
      cfg, url: new URL(cfg.url), status: 'offline', known: knownOf(cleanInfo({ ...record(was.known), id: cfg.id })), lastSeen: num(was.lastSeen),
      ...(joined ? { joined, error: away(cfg.name) } : {}), gen: 0, fails: 0, downUntil: 0, heardAt: -Infinity, probedAt: -Infinity, flights: new Set(),
    };
    peers.set(cfg.id, p);
    return p;
  }
  for (const cfg of config.peers) add(cfg);
  const remember = (): void => {
    if (!peers.size) return;
    try {
      writeFileSync(`${seenFile}.tmp`, JSON.stringify(Object.fromEntries([...peers].map(([id, p]) => [id, { lastSeen: p.lastSeen, known: p.known }]))), { mode: 0o600 });
      renameSync(`${seenFile}.tmp`, seenFile);
    } catch (e) { log.warn('peer list not saved', e); }
  };

  /* -------------------------------------------------------------- reaching */

  /** A joined one has no address. The url it has only makes the Host header. */
  const through = (p: Peer): Pick<RequestOptions, 'createConnection'> => ({ createConnection: () => {
    if (!p.joined?.via) throw Object.assign(new Error('not connected'), { code: 'ECONNRESET' });
    return p.joined.via.connect();
  } });
  const target = (p: Peer, path: string, extra: RequestOptions): RequestOptions => ({
    ...urlToHttpOptions(p.url), path, ...(p.joined ? { ...through(p), defaultPort: 80 } : { agent: false }), ...(o.lookup ? { lookup: o.lookup } : {}), ...extra,
  });
  const reachable = (p: Peer): boolean => !p.joined || !!p.joined.via;
  const open = (p: Peer, path: string, extra: RequestOptions): ClientRequest => (p.url.protocol === 'https:' ? httpsRequest : httpRequest)(target(p, path, extra));
  const onConnected = (p: Peer, r: ClientRequest, cb: () => void): void => {
    r.once('socket', s => { s.once(p.url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { s.setKeepAlive(true, 15_000); cb(); }); });
  };

  const lively = (p: Peer): boolean => (p.joined?.via?.heard?.() ?? Infinity) < livelyMs;
  /** `late` after `ms`, or as soon as nothing comes from there any more. Returns what calls it off. */
  function deadline(p: Peer, ms: number, late: () => void): () => void {
    const until = clock() + Math.max(ms, patienceMs);
    let timer = setTimeout(look, ms);
    function look(): void { if (lively(p) && clock() < until) timer = setTimeout(look, Math.min(250, ms)); else late(); }
    return () => clearTimeout(timer);
  }
  function seenNow(p: Peer): void { p.lastSeen = Date.now(); p.heardAt = clock(); }

  /** Any answer at all: the machine is awake. */
  function alive(p: Peer): void {
    p.fails = 0; p.downUntil = 0; seenNow(p);
    if (p.status === 'online') return;
    if (p.info) { p.status = 'online'; p.error = undefined; }
    if (running) void probe(p);
  }
  function refused(p: Peer, why: string): void {
    if (p.status !== 'unauthorized') log.warn('peer refused our token', { peer: p.cfg.id });
    p.fails = 0; p.downUntil = 0; seenNow(p); p.status = 'unauthorized'; p.error = why;
  }
  /** `reached`: the connection did open, the peer only said nothing. `before`: what has been waiting since then is given up, even if this is only the first time. */
  function dead(p: Peer, e: NodeJS.ErrnoException, reached = false, before = 0): void {
    if (e.code === 'EMFILE' || (e.code === 'ETIMEDOUT' && lively(p))) return; // too many connections on this side or through the tunnel, or too much on the line: the machine may be fine
    p.fails++;
    if (!reached) p.downUntil = clock() + downMs;
    // A busy peer can miss one deadline. Two in a row, or an answer from the network itself, is down.
    if (p.status !== 'online' || p.fails >= 2 || e.code !== 'ETIMEDOUT') {
      if (p.status !== 'offline') { log.info('peer offline', { peer: p.cfg.id, code: e.code }); p.status = 'offline'; remember(); }
      p.latencyMs = undefined;
      p.error = explain(e, p.cfg.name);
    }
    // A browser has only six connections, and what reads can be asked for again. The rest stays, since the peer may yet do it; those
    // requests have their own deadlines.
    for (const f of [...p.flights]) if (f.safe && (p.status === 'offline' || f.since <= before)) f.drop(offline(p, e));
  }
  const offline = (p: Peer, e?: NodeJS.ErrnoException): HttpError => (e?.code === 'ETIMEDOUT' && lively(p) ? new HttpError(503, 'host-busy', `${p.cfg.name} is busy sending something else. Try again in a moment.`)
    : new HttpError(503, e?.code === 'EMFILE' ? 'host-busy' : 'host-offline', e ? explain(e, p.cfg.name) : p.error ?? `${p.cfg.name} does not answer. It may be asleep.`));
  const badToken = (p: Peer): HttpError => new HttpError(502, 'host-unauthorized', p.error ?? `${p.cfg.name} did not accept this deck's token.`);

  /**
   * Whether a request should be tried at all, so that a machine that is gone cannot use up the browser's few connections. A peer that was
   * down is asked first, on behalf of one request; the others are not left waiting for what it says.
   */
  function gate(p: Peer): HttpError | null | Promise<HttpError | null> {
    if (!reachable(p)) return offline(p);
    if (!p.cfg.token) return new HttpError(502, 'host-unauthorized', `${p.cfg.name} has no token in hosts.json.`);
    if (p.status === 'unauthorized') return badToken(p); // polling notices when it is fixed; trying here would only use up the peer's patience
    if (clock() < p.downUntil) return p.status === 'offline' ? offline(p) : offline(p, timeout());
    if (p.status !== 'offline' || !p.fails) return null;
    if (p.probing) return offline(p);
    return probe(p).then(() => (p.status === 'online' ? null : p.status === 'unauthorized' ? badToken(p) : offline(p)));
  }

  /* --------------------------------------------------------------- probing */

  function ask(p: Peer, onReached: () => void): Promise<{ status: number; body: unknown; retryAfter: number }> {
    return new Promise((resolve, reject) => {
      const r = open(p, '/api/h/self/host', { method: 'GET', headers: { authorization: `Bearer ${p.cfg.token}`, [HOP_HEADER]: '1', accept: 'application/json' } });
      const inTime = deadline(p, probeMs, () => r.destroy(timeout()));
      onConnected(p, r, onReached);
      r.on('error', reject);
      r.once('close', () => { inTime(); reject(new Error('closed without an answer')); }); // a 101, for one: no response and no error either
      r.once('response', res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > 1 << 20) r.destroy(new Error('answer too large')); else chunks.push(c); });
        res.on('error', reject);
        res.once('end', () => {
          let body: unknown;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not ours */ }
          resolve({ status: res.statusCode ?? 0, body, retryAfter: Number(res.headers['retry-after']) || 0 });
        });
      });
      r.end();
    });
  }

  function probe(p: Peer): Promise<void> {
    if (!reachable(p)) return Promise.resolve();
    p.probing ??= (async () => {
      const t0 = performance.now(), gen = p.gen;
      let reached = false, wait: number | undefined;
      try {
        if (!p.cfg.token) { p.status = 'unauthorized'; p.error = `${p.cfg.name} has no token in hosts.json.`; return; }
        const { status, body, retryAfter } = await ask(p, () => { reached = true; });
        if (stopped || gen !== p.gen) return;
        if (status === 401 || status === 403) { refused(p, `${p.cfg.name} did not accept this deck's token.`); return; }
        if (status === 421) { refused(p, `${p.cfg.name} does not answer to "${p.url.hostname}". Add it to DECK_ALLOWED_HOSTS there.`); return; }
        if (status === 429) { // it is there, and too busy with someone's wrong attempts to look at ours: nothing we know has changed
          seenNow(p);
          if (p.status === 'offline') p.error = `${p.cfg.name} is turning everyone away for a moment.`;
          wait = Math.min(60_000, Math.max(1, retryAfter) * 1000);
          return;
        }
        const info = status === 200 ? cleanInfo(body) : null;
        if (!info) { dead(p, new Error('not a deck'), true); p.error = `${p.cfg.name} answered, but not like a deck.`; return; }
        p.info = info; p.known = knownOf(info);
        p.latencyMs = Math.max(1, Math.round(performance.now() - t0));
        const was = p.status;
        p.status = 'online';
        alive(p);
        p.error = info.id === p.cfg.id ? undefined : `${p.cfg.name} calls itself "${info.id}". ${p.joined ? 'Join it again.' : 'Use that id in hosts.json.'}`;
        if (was !== 'online') { log.info('peer online', { peer: p.cfg.id, ms: p.latencyMs }); remember(); }
        p.joined?.via?.seen?.(info);
      } catch (e) { if (!stopped && gen === p.gen) dead(p, e as NodeJS.ErrnoException, reached, clock() - WAITED_MS); }
      finally { p.probedAt = clock(); p.probing = undefined; if (gen === p.gen) schedule(p, wait); else if (running) void probe(p); }
    })();
    return p.probing;
  }

  function schedule(p: Peer, wait?: number): void {
    clearTimeout(p.timer);
    if (!running || !reachable(p)) return;
    const asked = clock() - lastAsked < INTEREST_MS;
    wait ??= p.fails === 1 && p.status === 'online' ? (p.flights.size ? 0 : Math.min(1000, pollMs)) : !asked ? idlePollMs : p.status === 'online' ? pollMs : offlinePollMs;
    p.timer = setTimeout(() => void probe(p), wait);
    p.timer.unref();
  }

  const view = (p: Peer): HostInfo => {
    const base: HostInfo = { id: p.cfg.id, name: p.info?.named && !p.joined ? p.info.name : p.cfg.name, status: p.status }; // a hub knows what it calls its own
    if (p.lastSeen) base.lastSeen = p.lastSeen;
    if (p.error) base.error = p.error;
    if (p.status !== 'online' || !p.info) return { ...p.known, ...base };
    return { ...p.info, ...base, ...(p.latencyMs ? { latencyMs: p.latencyMs } : {}) };
  };

  /** What is under way on the connection there was ends with it. Who had sent something is told that it may have arrived. */
  function next(p: Peer, via: Attached | undefined): void {
    p.gen++;
    p.joined = { via };
    p.fails = 0; p.downUntil = 0;
    clearTimeout(p.timer);
    if (via) {
      p.cfg = { ...p.cfg, name: via.name, token: via.token };
      if (p.status !== 'online') { p.status = 'offline'; p.error = undefined; }
      if (running) void probe(p);
      return;
    }
    p.cfg = { ...p.cfg, token: '' };
    if (p.status !== 'offline') log.info('peer offline', { peer: p.cfg.id });
    p.status = 'offline'; p.error = away(p.cfg.name); p.latencyMs = undefined; p.lastSeen = Date.now();
    for (const f of [...p.flights]) if (f.safe) f.drop(offline(p));
    remember();
  }

  return {
    attach(c) {
      const p = peers.get(c.id) ?? add({ id: c.id, name: c.name, url: 'http://localhost', token: '' }, {});
      if (!p.joined) throw new Error(`${c.id} is in hosts.json`);
      next(p, c);
      return () => { if (p.joined?.via === c) next(p, undefined); };
    },
    know({ id, name, lastSeen }) {
      const p = peers.get(id) ?? add({ id, name, url: 'http://localhost', token: '' }, {});
      if (!p.joined) return;
      p.cfg = { ...p.cfg, name };
      if (p.info) p.info = { ...p.info, name }; // until it says otherwise
      if (!reachable(p)) p.error = away(name);
      if (lastSeen) p.lastSeen = Math.max(lastSeen, p.lastSeen ?? 0);
      if (running) void probe(p);
    },
    forget(id) {
      const p = peers.get(id);
      if (!p?.joined) return;
      next(p, undefined);
      peers.delete(id);
      delete remembered[id];
      remember();
    },
    order(ids) {
      const all = new Set([...ids.flatMap(id => peers.get(id) ?? []), ...peers.values()]);
      peers.clear();
      for (const p of all) peers.set(p.cfg.id, p);
    },

    start() {
      if (running || stopped) return;
      running = true;
      for (const p of peers.values()) void probe(p);
    },
    stop() {
      if (!running) return;
      running = false; stopped = true;
      for (const p of peers.values()) {
        clearTimeout(p.timer);
        for (const f of [...p.flights]) f.drop(new HttpError(503, 'restarting', `The deck is restarting.${f.safe ? '' : ` ${p.cfg.name} may have received this all the same.`}`));
      }
      heartbeat.stop();
      for (const ws of sockets) ws.terminate();
      remember();
    },
    has: id => peers.has(id),
    list() {
      const idle = clock() - lastAsked >= INTEREST_MS;
      lastAsked = clock();
      if (idle && running) for (const p of peers.values()) { if (clock() - p.probedAt > pollMs) void probe(p); else schedule(p); }
      return [...peers.values()].map(view);
    },
    async ready(ms) {
      const pending = [...peers.values()].filter(p => p.probedAt === -Infinity && p.probing).map(p => p.probing);
      if (!pending.length) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(pending), new Promise<void>(r => { timer = setTimeout(r, ms); })]);
      clearTimeout(timer);
    },

    proxy(id, req, res, path) {
      const p = peers.get(id);
      const no = p ? gate(p) : new HttpError(404, 'unknown-host', 'There is no such host.');
      if (!p || no instanceof HttpError) sendError(req, res, no, log);
      else if (!no) forward(p, req, res, path);
      else void no.then(x => { if (x) sendError(req, res, x, log); else if (!res.destroyed) forward(p, req, res, path); });
    },

    async call(id, c) {
      const p = peers.get(id);
      if (!p) throw new HttpError(404, 'unknown-host', 'There is no such host.');
      const no = await gate(p);
      if (no) throw no;
      return new Promise<IncomingMessage>((resolve, reject) => {
        const body = c.body, size = Buffer.isBuffer(body) ? { 'content-length': String(body.length) } : {};
        const r = open(p, c.path, { method: c.method, headers: { authorization: `Bearer ${p.cfg.token}`, [HOP_HEADER]: '1', accept: 'application/json, application/octet-stream', ...(body ? { 'content-type': c.type ?? 'application/json', ...size } : {}) }, ...(c.signal ? { signal: c.signal } : {}) });
        const inTime = deadline(p, connectMs, () => r.destroy(timeout())), idle = c.idleMs ?? answerMs, look = Math.max(50, Math.min(5000, idle / 4));
        let connected = false, moved = -1, quiet = 0, answer: IncomingMessage | undefined;
        const watch = setInterval(() => {
          const s = r.socket, t = s ? s.bytesRead + s.bytesWritten - s.writableLength : 0;
          if (t !== moved || (answer && answer.isPaused())) { moved = t; quiet = 0; } else if ((quiet += look) >= idle) { r.destroy(timeout()); answer?.destroy(timeout()); }
        }, look);
        onConnected(p, r, () => { connected = true; inTime(); });
        r.on('error', (e: NodeJS.ErrnoException) => { if (!connected) dead(p, e); reject(connected ? new HttpError(502, 'host-error', `${p.cfg.name} stopped answering.`) : offline(p, e)); });
        r.once('close', () => { inTime(); if (!answer) { clearInterval(watch); reject(new HttpError(502, 'host-error', `${p.cfg.name} stopped answering.`)); } });
        r.once('response', a => { answer = a; a.on('error', () => undefined); a.once('close', () => clearInterval(watch)); seenNow(p); resolve(a); });
        if (body && !Buffer.isBuffer(body)) { body.once('error', e => r.destroy(e)); r.once('close', () => { if (!body.destroyed) body.destroy(); }); body.pipe(r); } else r.end(body);
      });
    },

    upgrade(id, socket, path, accept) {
      const p = peers.get(id), no = p && gate(p);
      if (!p) { refuseUpgrade(socket, 404); return; }
      if (no instanceof HttpError) { refuseUpgrade(socket, 503); return; }
      let gone = false, up: WebSocket | undefined;
      const left = (): void => { gone = true; up?.terminate(); socket.destroy(); };
      socket.once('close', left); socket.once('end', left);
      socket.resume(); // an unread socket never tells that the browser left; nothing else can arrive before the handshake is done
      const go = (): void => { up = connect(p, path, socket, () => { socket.off('close', left); socket.off('end', left); }, accept); };
      if (!no) go(); else void no.then(x => { if (gone) return; if (x) refuseUpgrade(socket, 503); else go(); });
    },
  };

  function forward(p: Peer, req: IncomingMessage, res: ServerResponse, path: string): void {
    const safe = req.method === 'GET' || req.method === 'HEAD', gen = p.gen;
    const up = open(p, path, { method: req.method, headers: forwardHeaders(req, p.cfg.token) });
    let connected = false, settled = false, verdict: HttpError | undefined, answer: IncomingMessage | undefined;
    const inTime = deadline(p, connectMs, () => up.destroy(timeout()));
    let timer: NodeJS.Timeout | undefined, nudge: NodeJS.Timeout | undefined;

    const flight: Flight = { safe, since: clock(), drop: why => { verdict = why; up.destroy(timeout()); } };
    p.flights.add(flight);
    const settle = (): boolean => { if (settled) return false; settled = true; clearTimeout(nudge); p.flights.delete(flight); return true; };
    /** Whatever is left of an upload that the peer does not take: while nobody reads it, the browser does not read the answer either. */
    const letGo = (): void => { req.unpipe(up); req.resume(); };
    const fail = (e: NodeJS.ErrnoException): void => {
      if (!settle()) return;
      letGo();
      if (!connected && !verdict && gen === p.gen) dead(p, e);
      sendError(req, res, verdict ?? (connected ? new HttpError(502, 'host-error', `${p.cfg.name} stopped answering.${safe ? '' : ' It may have received this all the same.'}`) : offline(p, e)), log);
    };

    /** How long the peer may take to move the next byte; 0 while it is not the one to move. What it has been asked may take it a while: whether it is still there is asked meanwhile. */
    const allowance = (): number => {
      if (answer) return res.writableNeedDrain ? 0 : idleMs;
      if (!up.writableFinished) return up.writableLength ? idleMs : 0;
      return p.status !== 'offline' ? answerMs : idleMs;
    };
    // Looks are counted rather than time, so that a moment in which this process itself was held up, or asleep, is not held against the peer.
    const lookMs = Math.max(5, Math.min(idleMs, answerMs) / 4);
    let quiet = 0, traffic = 0;
    const watch = (): void => {
      const s = up.socket, t = s ? s.bytesRead + s.bytesWritten - s.writableLength : 0, limit = allowance();
      if (t !== traffic || !limit) { traffic = t; quiet = 0; } else if (++quiet * lookMs >= limit) { up.destroy(timeout()); return; }
      timer = setTimeout(watch, lookMs);
    };
    const poke = (): void => {
      const left = p.heardAt + HEARD_MS - clock();
      if (left <= 0 && allowance()) void probe(p);
      nudge = setTimeout(poke, left > 0 ? left : NUDGE_AGAIN_MS);
    };
    onConnected(p, up, () => {
      if (settled) return;
      connected = true;
      inTime();
      watch();
      if (running) nudge = setTimeout(poke, nudgeMs);
    });

    up.on('error', fail); // once the answer has begun, its own pipeline deals with it
    up.once('close', () => { clearTimeout(timer); inTime(); letGo(); fail(new Error('closed without an answer')); });
    up.once('response', a => {
      a.on('error', () => { /* cut off; the pipeline sees it too */ });
      if (!settle()) { a.destroy(); return; }
      answer = a;
      const status = a.statusCode ?? 0;
      if (status === 401 || status === 421) { // ours to explain: the browser would take a 401 for its own session having ended
        a.resume();
        if (p.status !== 'unauthorized') { refused(p, `${p.cfg.name} did not accept this deck's token.`); if (running) void probe(p); }
        sendError(req, res, badToken(p), log);
        return;
      }
      alive(p);
      const headers: OutgoingHttpHeaders = {};
      for (const h of PASS) if (a.headers[h] !== undefined) headers[h] = a.headers[h];
      const keep = KEPT.test(path) && Number(/(?:^|[\s,])max-age=(\d{1,10})/i.exec(String(a.headers['cache-control'] ?? ''))?.[1] ?? 0);
      if (keep) headers['cache-control'] = `private, max-age=${Math.min(keep, KEEP_SEC)}`; // else as it has been set here
      if (SCRIPT.test(String(headers['content-type'] ?? ''))) headers['content-type'] = 'text/plain; charset=utf-8'; // with nosniff nothing runs it, not even from a script tag
      try {
        if (status < 200 || status > 599) throw new Error(`status ${status}`);
        res.writeHead(status, headers);
      } catch (e) { // anything may be listening on that port
        log.warn('odd answer from a peer', { peer: p.cfg.id, why: (e as Error).message });
        a.destroy();
        sendError(req, res, new HttpError(502, 'host-error', `${p.cfg.name} gave an answer that makes no sense.`), log);
        return;
      }
      pipeline(a, res, () => { /* either side left; the other has been destroyed */ });
    });
    res.once('close', () => { clearTimeout(timer); inTime(); if (!res.writableFinished) { settle(); up.destroy(); } });

    if (safe) up.end();
    else req.pipe(up);
  }

  function connect(p: Peer, path: string, socket: Duplex, onOpen: () => void, accept: (cb: (ws: WebSocket) => void) => void): WebSocket {
    let pending = true;
    const gen = p.gen;
    const url = `${p.url.protocol === 'https:' ? 'wss' : 'ws'}://${p.url.host}${path}`;
    const up = new WebSocket(url, {
      headers: { authorization: `Bearer ${p.cfg.token}`, [HOP_HEADER]: '1' },
      perMessageDeflate: !path.includes('/term/'), followRedirects: false, maxPayload: 64 * 1024 * 1024,
      ...(p.joined ? through(p) : {}), ...(o.lookup ? { lookup: o.lookup } : {}),
    } as ClientOptions);
    sockets.add(up);
    let failure: NodeJS.ErrnoException | undefined;
    const inTime = deadline(p, connectMs, () => { failure = timeout(); up.terminate(); });
    const settle = (): boolean => { if (!pending) return false; pending = false; inTime(); return true; };

    up.on('error', (e: NodeJS.ErrnoException) => {
      if (!settle()) return;
      if (!socket.destroyed && gen === p.gen) dead(p, failure ?? e); // or it is the browser that left
      refuseUpgrade(socket, 503);
    });
    up.once('close', () => { sockets.delete(up); });
    up.once('unexpected-response', (r, answer) => {
      const status = answer.statusCode ?? 0;
      r.destroy();
      if (!settle()) return;
      if (status === 401 || status === 421) { refused(p, `${p.cfg.name} did not accept this deck's token.`); if (running) void probe(p); } else alive(p);
      refuseUpgrade(socket, status === 404 ? 404 : 502);
    });
    up.once('open', () => {
      if (!settle()) return;
      alive(p);
      onOpen();
      let taken = false;
      accept(ws => { taken = true; heartbeat.watch(up); link(up, ws, holdMs); link(ws, up, holdMs); });
      if (!taken) up.terminate(); // the browser gave up during the handshake, or is not signed in any more
    });
    return up;
  }
}

/** Pass messages one way, reading no faster than the other side drains. */
function link(from: WebSocket, to: WebSocket, holdMs: number): void {
  let hold: NodeJS.Timeout | undefined;
  const release = (): void => { clearInterval(hold); hold = undefined; if (from.isPaused) from.resume(); };
  from.on('message', (data, isBinary) => {
    if (to.readyState !== WebSocket.OPEN) return;
    to.send(data, { binary: isBinary }, () => { if (from.isPaused && to.bufferedAmount < LOW_WATER) release(); });
    if (to.bufferedAmount <= HIGH_WATER || from.isPaused) return;
    from.pause();
    // Its pings go unread meanwhile. It is told that this end is there, for as long as the slow side is.
    hold = setInterval(() => { if (from.readyState === WebSocket.OPEN) from.pong(); }, holdMs);
    hold.unref();
  });
  from.on('error', () => { /* close follows */ });
  from.once('close', (code, reason) => {
    clearInterval(hold);
    if (to.isPaused) to.resume(); // or its side of the closing handshake is never read
    const sendable = (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
    if (to.readyState === WebSocket.OPEN) to.close(sendable ? code : 1013, reason.subarray(0, 120).toString());
  });
}
