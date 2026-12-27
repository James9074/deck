// A node's connection to its hub (docs/hub.md): opened from here, kept up, and opened again whenever it ends.
//
// <config>/hub.json is written by "launcher.mjs join" and says which hub, as whom, and with which key. It is looked at all the time, so
// joining and leaving need no restart. What the hub may use is one token per connection, good until that connection ends.

import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, statSync, watch, writeFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { WebSocket } from 'ws';
import { listenAddresses } from './config.ts';
import type { Config, Log, Unsub } from './services.ts';
import { BYE, MAX_MESSAGE, PROTOCOL, UPLINK_PATH, nodeEnd } from './tunnel.ts';
import type { Link, LinkOptions } from './tunnel.ts';

export interface UplinkState { hub?: string; status: 'off' | 'connecting' | 'online' | 'refused'; error?: string; since?: number }
export interface Uplink { state(): UplinkState; start(): void; stop(): Promise<void> }
export interface UplinkOptions {
  /** The first wait before another attempt, and the longest. */
  retryMs?: number; retryMaxMs?: number;
  /** The longest while the hub was there less than a minute ago: it is most likely restarting. */
  retrySoonMs?: number;
  /** The wait after the hub has said no. */
  refusedMs?: number;
  /** A connection that lasted this long was a good one. */
  steadyMs?: number;
  handshakeMs?: number;
  /** How often hub.json is looked at, whatever the watcher says. */
  lookMs?: number;
  /** How often the clock and the network are looked at, and how far the clock may jump. */
  tickMs?: number; jumpMs?: number;
  /** How long the hub may take to show that it is still there when there is doubt. */
  checkMs?: number;
  link?: Pick<LinkOptions, 'pingMs' | 'deadMs'>;
  addresses?: () => string[];
  clock?: () => number;
}

interface Joined { url: string; id: string; key: string }
interface Attempt { ws: WebSocket; at: number; raw?: Socket; link?: Link; openedAt?: number }

const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/; // as in config.ts
const RECENT_MS = 60_000;
const NEXT_MS = 6000; // a hub that says that it restarts has another one ready to take its place
const UNTRUSTED = /CERT|SELF_SIGNED|UNABLE_TO_|ERR_TLS/;

/** What hub.json holds, or null. */
export function parseJoined(text: string): Joined | null {
  let v: Record<string, unknown>;
  try { v = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const { url, id, key } = v;
  if (typeof url !== 'string' || typeof id !== 'string' || typeof key !== 'string' || !ID.test(id) || !/^[\x21-\x7e]{20,200}$/.test(key)) return null;
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? { url: u.origin, id, key } : null;
  } catch { return null; }
}

/** What else this machine trusts. Node has a list of its own and does not look at the system's unless told to. */
function systemCa(): string[] {
  const get = (tls as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  const ca = get ? [...get('default'), ...get('system')] : [...tls.rootCertificates];
  for (const f of [process.env.SSL_CERT_FILE, get ? undefined : process.env.NODE_EXTRA_CA_CERTS, '/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt']) {
    try { if (f) ca.push(readFileSync(f, 'utf8')); } catch { /* not there */ }
  }
  return ca;
}
const plain = (a: string): string => a.replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
const addressesNow = (): string[] => Object.values(networkInterfaces()).flatMap(xs => xs ?? []).filter(a => !a.internal && !a.address.startsWith('fe80:')).map(a => a.address).sort();

export function createUplink(config: Pick<Config, 'configDir' | 'dataDir' | 'bind' | 'build'>, log: Log, d: { port(): number; addAccess(token: string): Unsub }, o: UplinkOptions = {}): Uplink {
  const retryMs = o.retryMs ?? 1000, quickMs = Math.min(200, retryMs), retryMaxMs = o.retryMaxMs ?? 15_000, retrySoonMs = o.retrySoonMs ?? 2000, refusedMs = o.refusedMs ?? 5 * 60_000, steadyMs = o.steadyMs ?? 15_000;
  const tickMs = o.tickMs ?? 2000, jumpMs = o.jumpMs ?? 5000, checkMs = o.checkMs ?? 2500, deadMs = o.link?.deadMs ?? 40_000;
  const addresses = o.addresses ?? addressesNow, clock = o.clock ?? Date.now;
  const file = join(config.configDir, 'hub.json'), stateFile = join(config.dataDir, 'uplink.json');
  // The server listens on loopback whatever else it listens on.
  const here = listenAddresses(config.bind), loopback = here.some(a => a === '0.0.0.0' || /^127\./.test(a)) ? here.find(a => /^127\./.test(a)) ?? '127.0.0.1' : '::1';

  const boot = randomBytes(12).toString('base64url'); // tells the hub this process from a copy of this machine
  let running = false, stopped = false, fails = 0, lostAt = -Infinity, nextHub = -Infinity, ca: string[] | undefined;
  let joined: Joined | undefined, text: string | undefined, damaged = false, cur: Attempt | undefined;
  let state: UplinkState = { status: 'off' };
  let timer: NodeJS.Timeout | undefined, lookTimer: NodeJS.Timeout | undefined, tickTimer: NodeJS.Timeout | undefined, soon: NodeJS.Timeout | undefined, watcher: FSWatcher | undefined;

  /** `error` stays while it is tried again, until it works. The launcher shows the file to a person. */
  function set(status: UplinkState['status'], error?: string): void {
    const next: UplinkState = { ...(joined ? { hub: joined.url } : {}), status, ...(error ? { error } : {}) };
    if (next.hub === state.hub && next.status === state.status && next.error === state.error) return;
    next.since = next.status === state.status && next.hub === state.hub ? state.since : clock();
    const was = state;
    state = next;
    if (status === 'online') log.info(`connected to the hub ${next.hub}`); else if (error && error !== was.error) log.warn(`not connected to the hub: ${error}`);
    try {
      writeFileSync(`${stateFile}.tmp`, JSON.stringify({ pid: process.pid, ...next }), { mode: 0o600 });
      renameSync(`${stateFile}.tmp`, stateFile);
    } catch { /* only for show */ }
  }

  /* ------------------------------------------------------------------ hub.json */

  function look(): void {
    let now: string | undefined;
    try { now = readFileSync(file, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return; // there is something, and it may be readable again
    }
    const next = now === undefined ? undefined : parseJoined(now);
    if (next === null) { // damaged, or being written by hand: what is running goes on
      if (!damaged) { damaged = true; log.warn('hub.json is damaged'); }
      if (!joined) set('off', 'hub.json is damaged. Join the hub again.');
      return;
    }
    const first = damaged;
    damaged = false;
    if (now === text && !first) return;
    text = now;
    if (next && next.url === joined?.url && next.id === joined.id && next.key === joined.key) return;
    if (next) try {
      const mode = statSync(file).mode & 0o777;
      if (mode & 0o077) { chmodSync(file, 0o600); log.warn(`hub.json was open to other users (mode ${mode.toString(8)}); it is 600 now`); }
    } catch { /* gone again, and noticed next time */ }
    const was = joined;
    joined = next;
    clearTimeout(timer);
    drop(BYE.done, was && !next ? 'left' : 'joined again');
    fails = 0; lostAt = nextHub = -Infinity; ca = undefined;
    if (joined) dial(); else { if (was) log.info('left the hub'); set('off'); }
  }

  /* ----------------------------------------------------------------- connecting */

  /** Whatever there is, without another attempt. */
  function drop(code: number, reason: string): void {
    const c = cur;
    cur = undefined;
    if (c?.link) c.link.end(code, reason); else c?.ws.terminate();
  }
  function later(ms: number): void {
    clearTimeout(timer);
    timer = setTimeout(dial, ms);
    timer.unref();
  }
  function again(error: string): void {
    set('connecting', error);
    if (clock() < nextHub) { later(quickMs * (0.5 + Math.random())); return; }
    const most = clock() - lostAt < RECENT_MS ? Math.max(retryMs, retrySoonMs) : retryMaxMs;
    later(Math.min(retryMaxMs, most, retryMs * 2 ** Math.min(fails++, 10)) * (0.75 + Math.random() / 4));
  }
  function now(): void { fails = 0; drop(BYE.silent, 'silent'); dial(); }

  function dial(): void {
    clearTimeout(timer);
    if (!joined || stopped || cur) return;
    set('connecting', state.error);
    const j = joined, access = randomBytes(32).toString('base64url');
    let ws: WebSocket;
    try {
      ws = new WebSocket(j.url.replace(/^http/, 'ws') + UPLINK_PATH, {
        headers: { authorization: `Bearer ${j.key}`, 'x-deck-node': j.id, 'x-deck-protocol': String(PROTOCOL), 'x-deck-access': access, 'x-deck-build': config.build.sha, 'x-deck-boot': boot },
        perMessageDeflate: false, followRedirects: false, handshakeTimeout: Math.min(o.handshakeMs ?? 10_000, clock() < nextHub ? 3000 : Infinity), maxPayload: MAX_MESSAGE, ...(ca ? { ca } : {}),
      });
    } catch (e) { log.error('no connection to the hub could be begun', e); again('The connection to the hub cannot be opened. The log says why.'); return; }
    const c: Attempt = { ws, at: clock() };
    cur = c;
    let why: string | undefined, no = 0;
    ws.once('upgrade', r => { c.raw = r.socket; });
    ws.once('open', () => { // the hub begins at once: whoever listens must do so before the next thing is read
      if (cur !== c) { ws.terminate(); return; }
      const release = d.addAccess(access);
      c.openedAt = clock();
      c.link = nodeEnd(ws, c.raw!, () => connect({ port: d.port(), host: loopback, allowHalfOpen: true }), { ...o.link, onOver: release, onEnd: (code, reason) => { if (cur === c) ended(c, code, reason); } });
      set('online');
    });
    ws.once('unexpected-response', (q, res) => { no = res.statusCode ?? 0; q.destroy(); ws.terminate(); });
    ws.on('error', (e: NodeJS.ErrnoException) => { why ??= explain(e); });
    ws.once('close', () => {
      if (cur !== c || c.link) return;
      cur = undefined;
      if (no) refused(no); else if (why === '') dial(); else again(why ?? 'The hub does not answer.');
    });
  }

  /** '' for one that is to be tried again at once. */
  function explain(e: NodeJS.ErrnoException): string {
    const c = e.code ?? '';
    if (UNTRUSTED.test(c)) {
      if (!ca) { ca = systemCa(); return ''; }
      return 'This machine does not trust the certificate of the hub. Set NODE_EXTRA_CA_CERTS to a file with the root it is signed by.';
    }
    if (c === 'ECONNREFUSED') return 'The hub is not running.';
    if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'The name of the hub cannot be found on this network.';
    return 'The hub does not answer.';
  }
  function refused(status: number): void {
    const no = (error: string): void => { set('refused', error); later(refusedMs); };
    if (status === 401) no('The hub does not know this server. Join it again.');
    else if (status === 409) no('The hub has another server under this id. Join it again.');
    else if (status === 426) no('This server needs an update before the hub takes it.');
    else if (status === 421) no('The hub does not answer to this address.');
    else if (status === 429) again('This server connects too often. The hub lets it in again in a minute.');
    else again(status === 503 ? 'The hub is starting or closing.' : status === 404 ? `There is no hub at ${joined!.url}.` : status >= 300 && status < 400 ? `${joined!.url} leads somewhere else. Join the hub under its real address.` : status >= 500 ? 'The hub is not running.' : `The hub answered ${status}.`);
  }
  function ended(c: Attempt, code: number, reason: string): void {
    cur = undefined;
    log.info('disconnected from the hub', { code, reason });
    if (clock() - (c.openedAt ?? c.at) >= steadyMs || code === BYE.restarting || code === BYE.removed) fails = 0;
    lostAt = code === BYE.replaced ? -Infinity : clock();
    if (code === BYE.restarting) nextHub = clock() + NEXT_MS;
    if (code === BYE.replaced) { fails = 10; again('Another server has connected to the hub under this id.'); return; } // this one had no reason to: do not take turns
    if (code === BYE.silent && !fails) { set('connecting'); later(0); return; }
    again(code === BYE.restarting ? 'The hub is restarting.' : code === BYE.removed ? 'The hub has removed this server.' : 'The connection to the hub was lost.');
  }

  /* ----------------------------------------------------------- sleep and networks */

  let lastTick = 0, lastNet = '';
  function tick(): void {
    const t = clock(), slept = Math.max(0, t - lastTick - tickMs), list = addresses(), net = list.join();
    const moved = net !== lastNet;
    lastTick = t; lastNet = net;
    if (!joined || state.status === 'refused' || (slept < jumpMs && !moved)) return;
    if (!cur) { now(); return; }
    if (!cur.link) { if (t - cur.at > Math.min(1000, tickMs)) now(); return; }
    const at = cur.raw?.localAddress;
    if (slept >= deadMs || (at && !/^(127\.|::1$)/.test(plain(at)) && !list.map(plain).includes(plain(at)))) { now(); return; }
    void cur.link.check(checkMs); // not there: it ends as silent, and that is tried again at once
  }

  return {
    state: () => ({ ...state }),
    start() {
      if (running || stopped) return;
      running = true;
      lastTick = clock(); lastNet = addresses().join();
      look();
      try {
        watcher = watch(config.configDir, (_ev, name) => { if (name && name !== 'hub.json') return; clearTimeout(soon); soon = setTimeout(look, 50); });
        watcher.on('error', () => { watcher?.close(); watcher = undefined; });
        watcher.unref();
      } catch { /* looking every 10 s has to do */ }
      lookTimer = setInterval(look, o.lookMs ?? 10_000); lookTimer.unref();
      tickTimer = setInterval(tick, tickMs); tickTimer.unref();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      watcher?.close();
      for (const t of [timer, soon, lookTimer, tickTimer]) clearTimeout(t);
      const open = !!cur?.link;
      drop(BYE.restarting, 'restarting');
      if (open) await new Promise(r => { setTimeout(r, 100); }); // let the goodbye out
    },
  };
}
