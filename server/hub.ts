// The JSON WebSocket: channels, ref-counted subscriptions to the services, fan-out, and backpressure.
//
// State channels (everything except transcripts) carry whole snapshots, so a slow client can skip any number of them and be given the
// latest one when it catches up. Transcripts carry deltas, so a client that skipped one is subscribed afresh and gets a new page.

import { WebSocket } from 'ws';
import type { Channel, ClientMsg, ServerMsg, SourceRef, TranscriptDelta } from '../shared/types.ts';
import { HttpError } from './services.ts';
import type { Log, Services, Unsub } from './services.ts';

export type HubServices = Pick<Services, 'config' | 'registry' | 'history' | 'live' | 'shells' | 'host' | 'update'>;

export interface HubOptions {
  /** Smallest gap between two sends of one channel, in ms. */
  gaps?: Partial<Record<Channel['c'], number>>;
  /** Buffered bytes above which a client is skipped, and below which it is served again. */
  highWater?: number; lowWater?: number;
  drainMs?: number;
  /** A client that is behind and takes in nothing at all for this long is disconnected. A slow one is not. */
  stuckMs?: number;
  heartbeatMs?: number;
  maxSubs?: number;
}

export interface Hub {
  attach(ws: WebSocket): void;
  clients(): number;
  /** Upstream subscriptions currently held, for tests and diagnostics. */
  topics(): string[];
  /** Ask every client to come back (1012: service restart) and let go of the services. */
  close(code?: number, reason?: string): void;
}

const GAPS: Record<Channel['c'], number> = { sessions: 250, host: 1000, shells: 150, update: 30 /* 'restarting' has to get out before the socket closes */, agents: 250, made: 300, live: 40, transcript: 0 };
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * What has left for the network so far, and whether more is waiting to. One large message is a single write: bufferedAmount stands still
 * until all of it is through, and only the handle knows how far it has got.
 */
export function outgoing(ws: WebSocket): { sent: number; waiting: boolean } {
  const h = (ws as unknown as { _socket?: { _handle?: { bytesWritten?: number; writeQueueSize?: number } | null } })._socket?._handle;
  const left = ws.bufferedAmount ?? 0;
  return { sent: h?.bytesWritten !== undefined && h.writeQueueSize !== undefined ? h.bytesWritten - h.writeQueueSize : -left, waiting: left > 0 };
}

export interface Heartbeat { watch(ws: WebSocket): void; stop(): void }
interface Life { heard: boolean; missed: number; patience: number; sent: number; waiting: boolean }
const QUICK = 2, SLOW = 6; // unanswered rounds; on a slow link a ping waits its turn, here and in the buffers on the way
/** Ping every socket; one that goes on not answering is gone (a closed laptop never says goodbye). */
export function createHeartbeat(ms = 15_000): Heartbeat {
  const all = new Map<WebSocket, Life>();
  const timer = setInterval(() => {
    for (const [ws, l] of all) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (ws.isPaused) { l.heard = true; continue; } // what it answers is not being read
      const { sent, waiting } = outgoing(ws);
      if (l.waiting && sent > l.sent) { l.missed = 0; l.patience = SLOW; } // bytes are leaving, so someone is taking them in
      else if (l.heard) { l.missed = 0; if (!waiting) l.patience = QUICK; } else if (++l.missed >= l.patience) { ws.terminate(); continue; }
      l.heard = false; l.sent = sent; l.waiting = waiting;
      ws.ping();
    }
  }, ms);
  timer.unref();
  return {
    watch(ws) {
      const l: Life = { heard: true, missed: 0, patience: QUICK, sent: 0, waiting: false };
      all.set(ws, l);
      ws.on('pong', () => { l.heard = true; });
      ws.on('message', () => { l.heard = true; });
      ws.once('close', () => { all.delete(ws); });
    },
    stop() { clearInterval(timer); all.clear(); },
  };
}

interface Sub { id: string; ch: Channel; client: Client; topic?: Topic; stale: boolean; gen: number; unsub?: Unsub; closed: boolean }
interface Client { ws: WebSocket; subs: Map<string, Sub>; lagging: boolean; sent: number; quiet: number /* looks in a row at which nothing had left */; drain?: NodeJS.Timeout; strikes: number }
interface Topic {
  key: string; gap: number; subs: Set<Sub>; unsub?: Unsub;
  value: unknown; json?: string; dirty: boolean; sentAt: number; timer?: NodeJS.Timeout;
  /** Some frames name the subscription, so the payload is serialized once and the frame built around it. */
  frame(id: string, json: string): string;
}

/** A channel from the wire, or null. Ids end up in file paths, so only plain ones pass. */
export function parseChannel(v: unknown): Channel | null {
  const c = v as Partial<Record<'c' | 'sid' | 'agentId', unknown>> | null;
  if (!c || typeof c !== 'object') return null;
  switch (c.c) {
    case 'sessions': case 'host': case 'shells': case 'update': return { c: c.c };
    case 'agents': case 'made': case 'live': return typeof c.sid === 'string' && ID.test(c.sid) ? { c: c.c, sid: c.sid } : null;
    case 'transcript':
      if (typeof c.sid !== 'string' || !ID.test(c.sid)) return null;
      if (c.agentId === undefined) return { c: 'transcript', sid: c.sid };
      return typeof c.agentId === 'string' && ID.test(c.agentId) ? { c: 'transcript', sid: c.sid, agentId: c.agentId } : null;
    default: return null;
  }
}

export function createHub(s: HubServices, log: Log, o: HubOptions = {}): Hub {
  const gaps = { ...GAPS, ...o.gaps };
  const highWater = o.highWater ?? 4 * 1024 * 1024, lowWater = o.lowWater ?? 256 * 1024;
  const drainMs = o.drainMs ?? 100, stuckMs = o.stuckMs ?? 30_000, maxSubs = o.maxSubs ?? 256;
  const heartbeat = createHeartbeat(o.heartbeatMs);
  const clients = new Set<Client>();
  const topics = new Map<string, Topic>();
  let closed = false;

  /* ------------------------------------------------------------- sending */

  const raw = (c: Client, frame: string): void => { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(frame); };
  const plain = (c: Client, m: ServerMsg): void => { if (c.ws.bufferedAmount < highWater) raw(c, JSON.stringify(m)); };

  /** Send to a subscription, or remember that it missed something when the client is not keeping up. */
  function post(sub: Sub, frame: string): void {
    const c = sub.client;
    if (sub.closed) return;
    if (!c.lagging && c.ws.bufferedAmount > highWater) {
      c.lagging = true; c.sent = outgoing(c.ws).sent; c.quiet = 0;
      c.drain = setInterval(() => checkDrain(c), drainMs);
    }
    if (c.lagging) { sub.stale = true; return; }
    raw(c, frame);
  }

  function checkDrain(c: Client): void {
    if (c.ws.readyState !== WebSocket.OPEN) { clearInterval(c.drain); return; }
    if (c.ws.bufferedAmount > lowWater) {
      const { sent } = outgoing(c.ws);
      if (sent > c.sent) { c.sent = sent; c.quiet = 0; }
      else if (++c.quiet * drainMs > stuckMs) { log.warn('socket dropped: not reading', { bytes: c.ws.bufferedAmount }); clearInterval(c.drain); c.ws.terminate(); }
      return;
    }
    clearInterval(c.drain); c.drain = undefined; c.lagging = false;
    for (const sub of c.subs.values()) {
      if (!sub.stale) continue;
      sub.stale = false;
      if (sub.topic) { if (sub.topic.json !== undefined) post(sub, sub.topic.frame(sub.id, sub.topic.json)); }
      else void openTranscript(sub);
    }
  }

  const fail = (sub: Sub, err: unknown): void => {
    const known = err instanceof HttpError;
    if (!known) log.warn(`subscription failed: ${sub.ch.c}`, err);
    plain(sub.client, { t: 'error', id: sub.id, message: known ? err.message : sub.ch.c === 'transcript' ? 'This transcript could not be opened.' : 'This part could not be loaded.' });
  };

  /* -------------------------------------------------------- state channels */

  function makeTopic(ch: Exclude<Channel, { c: 'transcript' }>, key: string): Topic {
    const named = (t: string, field: string) => (id: string, json: string): string => `{"t":"${t}","id":${JSON.stringify(id)},"${field}":${json}}`;
    const shared = (t: string, field: string) => (_: string, json: string): string => `{"t":"${t}","${field}":${json}}`;
    const frame = ch.c === 'sessions' ? shared('sessions', 'sessions') : ch.c === 'host' ? shared('host', 'info') : ch.c === 'shells' ? shared('shells', 'shells')
      : ch.c === 'update' ? shared('update', 'state') : ch.c === 'live' ? named('live', 'live') : named(ch.c, 'feed');
    return { key, gap: gaps[ch.c], subs: new Set(), value: undefined, dirty: false, sentAt: -Infinity, frame };
  }

  function startTopic(t: Topic, ch: Exclude<Channel, { c: 'transcript' }>): void {
    const push = (v: unknown): void => offer(t, v);
    // Subscribed first and read second, so that nothing between the two is lost.
    switch (ch.c) {
      case 'sessions': t.unsub = s.registry.onChange(push); push(s.registry.list()); break;
      case 'host': t.unsub = s.host.onChange(push); push(s.host.info()); break;
      case 'shells': t.unsub = s.shells.onChange(push); push(s.shells.list()); break;
      case 'update': t.unsub = s.update.onChange(push); push(s.update.state()); break;
      case 'live': t.unsub = s.live.subscribe(ch.sid, push); push(s.live.state(ch.sid)); break;
      case 'agents': t.unsub = s.history.subscribeAgents(ch.sid, push); break;
      case 'made': t.unsub = s.history.subscribeMade(ch.sid, push); break;
    }
  }

  function offer(t: Topic, v: unknown): void {
    if (topics.get(t.key) !== t) return;
    t.value = v; t.dirty = true;
    if (t.timer) return;
    const wait = t.sentAt + t.gap - performance.now(); // not the time of day, which may be set back
    if (wait <= 0) flush(t);
    else { t.timer = setTimeout(() => { t.timer = undefined; flush(t); }, wait); t.timer.unref(); }
  }

  function flush(t: Topic): void {
    if (!t.dirty) return;
    t.dirty = false; t.sentAt = performance.now();
    const json = JSON.stringify(t.value);
    if (json === undefined || json === t.json) return;
    t.json = json;
    for (const sub of t.subs) post(sub, t.frame(sub.id, json));
  }

  function joinTopic(sub: Sub, ch: Exclude<Channel, { c: 'transcript' }>): void {
    const key = 'sid' in ch ? `${ch.c}:${ch.sid}` : ch.c;
    const known = topics.get(key);
    const t = known ?? makeTopic(ch, key);
    sub.topic = t;
    if (known) {
      t.subs.add(sub);
      if (t.json !== undefined) post(sub, t.frame(sub.id, t.json));
      return;
    }
    topics.set(key, t);
    t.subs.add(sub);
    try { startTopic(t, ch); } catch (e) { drop(sub); fail(sub, e); }
  }

  function leaveTopic(sub: Sub, t: Topic): void {
    t.subs.delete(sub);
    if (t.subs.size) return;
    if (topics.get(t.key) === t) topics.delete(t.key);
    clearTimeout(t.timer);
    release(t.unsub);
  }

  const release = (u: Unsub | undefined): void => { try { u?.(); } catch (e) { log.warn('unsubscribe failed', e); } };

  /* ------------------------------------------------------------ transcripts */

  // Each subscription goes to the history service, which shares the tailing: only it can hand out a page and the deltas that follow it
  // without a gap between the two.
  async function openTranscript(sub: Sub): Promise<void> {
    if (sub.ch.c !== 'transcript') return;
    const gen = ++sub.gen;
    release(sub.unsub); sub.unsub = undefined;
    const src: SourceRef = sub.ch.agentId ? { sid: sub.ch.sid, agentId: sub.ch.agentId } : { sid: sub.ch.sid };
    let early: TranscriptDelta[] | null = [];
    const send = (d: TranscriptDelta): void => post(sub, `{"t":"delta","id":${JSON.stringify(sub.id)},"delta":${JSON.stringify(d)}}`);
    try {
      const r = await s.history.subscribe(src, d => {
        if (gen !== sub.gen || sub.closed) return;
        if (early) early.push(d); else if (sub.client.lagging) sub.stale = true; else send(d);
      });
      if (gen !== sub.gen || sub.closed) { release(r.unsub); return; }
      sub.unsub = r.unsub;
      post(sub, JSON.stringify({ t: 'transcript', id: sub.id, page: r.page } satisfies ServerMsg));
      for (const d of early) if (d.rev > r.page.rev) send(d);
      early = null;
    } catch (e) { if (gen === sub.gen && !sub.closed) { drop(sub); fail(sub, e); } }
  }

  /* ---------------------------------------------------------------- clients */

  function drop(sub: Sub): void {
    if (sub.closed) return;
    sub.closed = true; sub.gen++;
    if (sub.client.subs.get(sub.id) === sub) sub.client.subs.delete(sub.id);
    if (sub.topic) leaveTopic(sub, sub.topic);
    release(sub.unsub); sub.unsub = undefined;
  }

  function strike(c: Client, message: string, id?: string): void {
    plain(c, { t: 'error', ...(id ? { id } : {}), message });
    if (++c.strikes >= 50) c.ws.close(1008, 'too many errors');
  }

  function receive(c: Client, data: string): void {
    let m: ClientMsg;
    try { m = JSON.parse(data) as ClientMsg; } catch { strike(c, 'Not valid JSON.'); return; }
    if (m?.t === 'ping') { plain(c, { t: 'pong', at: Number(m.at) || 0 }); return; }
    const id = (m as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !id || id.length > 64) { strike(c, 'A subscription needs an id.'); return; }
    if (m.t === 'unsub') { const sub = c.subs.get(id); if (sub) drop(sub); return; }
    if (m.t !== 'sub') { strike(c, 'Unknown message.', id); return; }
    const ch = parseChannel(m.ch);
    if (!ch) { strike(c, 'Unknown channel.', id); return; }
    const old = c.subs.get(id);
    if (old) drop(old);
    if (c.subs.size >= maxSubs) { strike(c, 'Too many subscriptions on one connection.', id); return; }
    const sub: Sub = { id, ch, client: c, stale: false, gen: 0, closed: false };
    c.subs.set(id, sub);
    if (ch.c === 'transcript') void openTranscript(sub); else joinTopic(sub, ch);
  }

  return {
    attach(ws) {
      if (closed) { ws.close(1012, 'restarting'); return; }
      const c: Client = { ws, subs: new Map(), lagging: false, sent: 0, quiet: 0, strikes: 0 };
      clients.add(c);
      heartbeat.watch(ws);
      ws.on('message', (data, isBinary) => { if (isBinary) strike(c, 'Only text messages are understood here.'); else receive(c, String(data)); });
      ws.on('error', e => log.warn('socket error', e));
      ws.once('close', () => {
        clients.delete(c);
        clearInterval(c.drain);
        for (const sub of [...c.subs.values()]) drop(sub);
      });
      plain(c, { t: 'hello', host: s.config.hostId, name: s.config.hostName, build: s.config.build, now: Date.now() });
    },
    clients: () => clients.size,
    topics: () => [...topics.keys()],
    close(code = 1012, reason = 'restarting') {
      closed = true;
      heartbeat.stop();
      for (const c of [...clients]) {
        for (const sub of [...c.subs.values()]) drop(sub);
        clearInterval(c.drain);
        c.ws.close(code, reason);
      }
    },
  };
}
