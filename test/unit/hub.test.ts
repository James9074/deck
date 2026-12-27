import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createTcpServer, connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { Item, ServerMsg, TranscriptDelta, TranscriptPage } from '../../shared/types.ts';
import { createHeartbeat, createHub, outgoing, parseChannel } from '../../server/hub.ts';
import type { Hub, HubOptions, HubServices } from '../../server/hub.ts';
import { silentLog } from '../../server/log.ts';
import { HttpError } from '../../server/services.ts';

type Any = any;
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
async function until(f: () => unknown, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('waited too long'); await sleep(3); }
}

/** A change source that counts how many listeners hold it. */
class Source<T> {
  cbs = new Set<(v: T) => void>(); started = 0;
  on = (cb: (v: T) => void): (() => void) => { this.started++; const f = (v: T): void => cb(v); this.cbs.add(f); return () => { this.cbs.delete(f); }; };
  emit(v: T): void { for (const c of [...this.cbs]) c(v); }
}

class Fake {
  sessions: Any[] = [{ sid: 'a' }]; registry = new Source<Any>(); host = new Source<Any>(); shells = new Source<Any>(); update = new Source<Any>(); live = new Map<string, Source<Any>>();
  agents = new Source<Any>(); made = new Source<Any>(); agentsFirst: Any = { rev: 1 }; agentsThrow: unknown;
  liveStates: Any = {};
  rev = 10; items: Any[] = []; transcripts = new Set<{ src: Any; cb: (d: TranscriptDelta) => void }>(); pageGate: Promise<void> | undefined; pageThrow: unknown; pageCalls = 0;
  /** Pages are held back until the returned function is called. */
  holdPages(): () => void { let go = (): void => {}; this.pageGate = new Promise(r => { go = r; }); return go; }
  delta(upsert: Any[]): void { this.rev++; this.items.push(...upsert); const d = { source: { sid: 't' }, rev: this.rev, upsert } as TranscriptDelta; for (const t of [...this.transcripts]) t.cb(d); }
  services(): HubServices {
    return {
      config: { hostId: 'here', hostName: 'Here', build: { sha: 's', builtAt: 1, client: 'c', protocol: 1 } },
      registry: { list: () => this.sessions, onChange: this.registry.on },
      host: { info: () => ({ id: 'here', cpuPct: 1 }), onChange: this.host.on },
      shells: { list: () => [], onChange: this.shells.on },
      update: { state: () => ({ status: 'idle' }), onChange: this.update.on },
      live: {
        state: (sid: string) => this.liveStates[sid] ?? { sid, attach: 'off', viewers: 0 },
        subscribe: (sid: string, cb: Any) => { if (!this.live.has(sid)) this.live.set(sid, new Source()); return this.live.get(sid)!.on(cb); },
      },
      history: {
        subscribeAgents: (_sid: string, cb: Any) => { if (this.agentsThrow) throw this.agentsThrow; const off = this.agents.on(cb); if (this.agentsFirst) cb(this.agentsFirst); return off; },
        subscribeMade: (_sid: string, cb: Any) => this.made.on(cb),
        subscribe: async (src: Any, cb: Any) => {
          this.pageCalls++;
          if (this.pageThrow) throw this.pageThrow;
          const t = { src, cb };
          this.transcripts.add(t); // listens before the page is read, so early deltas are possible
          const page: TranscriptPage = { source: src, items: [...this.items] as Item[], hasEarlier: false, rev: this.rev };
          await this.pageGate;
          return { page, unsub: () => { this.transcripts.delete(t); } };
        },
      },
    } as unknown as HubServices;
  }
}

it('goes on when the clock of the machine is set back', async () => {
  await boot({ gaps: { sessions: 60 } });
  const ws = new WebSocket(`ws://127.0.0.1:${port}`), got: Any[] = [];
  sockets.push(ws);
  ws.on('message', d => got.push(JSON.parse(String(d))));
  await new Promise(r => ws.once('open', r));
  ws.send(JSON.stringify({ t: 'sub', id: 's', ch: { c: 'sessions' } }));
  await until(() => got.some(m => m.t === 'sessions'));
  const real = Date.now, back = vi.spyOn(Date, 'now').mockImplementation(() => real() - 3_600_000);
  try {
    fake.registry.emit([{ sid: 'b' }]);
    const t = performance.now();
    while (!got.some(m => m.t === 'sessions' && m.sessions[0].sid === 'b') && performance.now() - t < 1000) await sleep(5);
    expect(got.at(-1)).toMatchObject({ t: 'sessions', sessions: [{ sid: 'b' }] });
  } finally { back.mockRestore(); }
});

let fake: Fake, hub: Hub, server: Server, wss: WebSocketServer, port: number, sockets: WebSocket[], serverSide: WebSocket[];

async function boot(o: HubOptions = {}): Promise<void> {
  hub = createHub(fake.services(), silentLog, { gaps: { sessions: 60, host: 0, shells: 0, update: 0, agents: 0, made: 0, live: 0 }, ...o });
  wss = new WebSocketServer({ noServer: true });
  server = createServer();
  server.on('upgrade', (req, s, head) => wss.handleUpgrade(req, s, head, ws => { serverSide.push(ws); hub.attach(ws); }));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
}
beforeEach(() => { fake = new Fake(); sockets = []; serverSide = []; });
afterEach(() => { hub?.close(); for (const s of sockets) s.terminate(); for (const s of serverSide) s.terminate(); server?.close(); });

interface Client { ws: WebSocket; got: Any[]; send(m: unknown): void; sub(id: string, ch: Any): void; of(t: string): Any[] }
async function client(at = port): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${at}`);
  sockets.push(ws);
  const got: Any[] = [];
  ws.on('message', d => got.push(JSON.parse(String(d)) as ServerMsg));
  ws.on('error', () => {});
  await new Promise(r => ws.once('open', r));
  const send = (m: unknown): void => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  const c: Client = { ws, got, send, sub: (id, ch) => send({ t: 'sub', id, ch }), of: t => got.filter(m => m.t === t) };
  await until(() => c.of('hello').length);
  return c;
}

describe('channels', () => {
  it('greets with the build', async () => {
    await boot();
    const c = await client();
    expect(c.got[0]).toMatchObject({ t: 'hello', host: 'here', name: 'Here', build: { sha: 's', client: 'c', protocol: 1 } });
    expect(Math.abs(c.got[0].now - Date.now())).toBeLessThan(5000);
  });

  it('sends the current state on subscribe and changes after that', async () => {
    await boot();
    const c = await client();
    c.sub('1', { c: 'sessions' }); c.sub('2', { c: 'host' }); c.sub('3', { c: 'shells' }); c.sub('4', { c: 'update' }); c.sub('5', { c: 'live', sid: 's' }); c.sub('6', { c: 'agents', sid: 's' }); c.sub('7', { c: 'made', sid: 's' });
    await until(() => c.got.length >= 7);
    expect(c.of('sessions')).toEqual([{ t: 'sessions', sessions: [{ sid: 'a' }] }]);
    expect(c.of('host')).toEqual([{ t: 'host', info: { id: 'here', cpuPct: 1 } }]);
    expect(c.of('shells')).toEqual([{ t: 'shells', shells: [] }]);
    expect(c.of('update')).toEqual([{ t: 'update', state: { status: 'idle' } }]);
    expect(c.of('live')).toEqual([{ t: 'live', id: '5', live: { sid: 's', attach: 'off', viewers: 0 } }]);
    expect(c.of('agents')).toEqual([{ t: 'agents', id: '6', feed: { rev: 1 } }]);
    expect(c.of('made')).toEqual([]);
    fake.made.emit({ rev: 3 }); fake.live.get('s')!.emit({ sid: 's', attach: 'ready' }); fake.shells.emit([{ id: 'x' }]);
    await until(() => c.of('made').length && c.of('live').length === 2 && c.of('shells').length === 2);
    expect(c.of('made')).toEqual([{ t: 'made', id: '7', feed: { rev: 3 } }]);
  });

  it('shares one subscription among many, gives newcomers the latest at once, and lets go with the last', async () => {
    await boot();
    const a = await client(), b = await client();
    a.sub('a1', { c: 'live', sid: 's' }); a.sub('a2', { c: 'live', sid: 's' });
    await until(() => a.of('live').length === 2);
    fake.live.get('s')!.emit({ sid: 's', attach: 'ready', viewers: 1 });
    await until(() => a.of('live').length === 4);
    b.sub('b1', { c: 'live', sid: 's' });
    await until(() => b.of('live').length === 1);
    expect(b.of('live')[0]).toEqual({ t: 'live', id: 'b1', live: { sid: 's', attach: 'ready', viewers: 1 } });
    expect(fake.live.get('s')!.started).toBe(1);
    expect(hub.topics()).toEqual(['live:s']);

    a.send({ t: 'unsub', id: 'a1' }); a.send({ t: 'unsub', id: 'a2' });
    await sleep(30);
    expect(fake.live.get('s')!.cbs.size).toBe(1);
    b.ws.close();
    await until(() => fake.live.get('s')!.cbs.size === 0);
    expect([hub.topics(), hub.clients()]).toEqual([[], 1]);
    a.sub('a3', { c: 'live', sid: 's' });
    await until(() => fake.live.get('s')!.cbs.size === 1);
  });

  it('keeps sessions apart', async () => {
    await boot();
    const c = await client();
    c.sub('1', { c: 'live', sid: 'x' }); c.sub('2', { c: 'live', sid: 'y' });
    await until(() => c.of('live').length === 2);
    fake.live.get('y')!.emit({ sid: 'y', attach: 'ready' });
    await until(() => c.of('live').length === 3);
    expect(c.of('live')[2]).toEqual({ t: 'live', id: '2', live: { sid: 'y', attach: 'ready' } });
  });

  it('replaces a subscription that reuses an id', async () => {
    await boot();
    const c = await client();
    c.sub('1', { c: 'host' });
    await until(() => c.of('host').length);
    c.sub('1', { c: 'shells' });
    await until(() => c.of('shells').length);
    expect([fake.host.cbs.size, fake.shells.cbs.size, hub.topics()]).toEqual([0, 1, ['shells']]);
  });
});

describe('fan-out', () => {
  it('sends a busy list at most once per gap, always ending with the newest', async () => {
    await boot();
    const c = await client();
    c.sub('1', { c: 'sessions' });
    await until(() => c.of('sessions').length === 1);
    const t0 = Date.now();
    for (let i = 0; i < 60; i++) { fake.registry.emit([{ sid: `s${i}` }]); if (i % 10 === 0) await sleep(20); }
    const took = Date.now() - t0;
    await until(() => c.of('sessions').at(-1).sessions[0].sid === 's59');
    expect(c.of('sessions').length - 1).toBeLessThanOrEqual(Math.ceil(took / 60) + 1);
  });

  it('holds the session list to four a second by default', async () => {
    hub = createHub(fake.services(), silentLog);
    const sent: number[] = [];
    const ws = Object.assign(new (await import('node:events')).EventEmitter(), { readyState: 1, bufferedAmount: 0, send: (f: string) => { if (f.includes('"sessions"')) sent.push(Date.now()); }, close() {}, ping() {}, terminate() {} });
    hub.attach(ws as Any);
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'sub', id: '1', ch: { c: 'sessions' } })), false);
    const end = Date.now() + 1050;
    for (let i = 0; Date.now() < end; i++) { fake.registry.emit([{ sid: `x${i}` }]); await sleep(5); }
    for (let i = 1; i < sent.length; i++) expect(sent[i]! - sent[i - 1]!).toBeGreaterThanOrEqual(245);
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(sent.length).toBeLessThanOrEqual(5);
    server = undefined as Any;
  });

  it('says nothing when nothing changed', async () => {
    await boot({ gaps: { sessions: 0 } });
    const c = await client();
    c.sub('1', { c: 'sessions' });
    await until(() => c.of('sessions').length === 1);
    for (let i = 0; i < 5; i++) fake.registry.emit([{ sid: 'a' }]);
    c.send({ t: 'ping', at: 1 });
    await until(() => c.of('pong').length);
    expect(c.of('sessions').length).toBe(1);
  });

  it('copes with a service that reports during subscribe', async () => {
    await boot();
    fake.registry.on = cb => { cb([{ sid: 'early' }]); return () => {}; };
    const c = await client();
    c.sub('1', { c: 'sessions' });
    await until(() => c.of('sessions').length >= 1);
    await until(() => c.of('sessions').at(-1).sessions[0].sid === 'a'); // the list read afterwards wins
  });
});

describe('transcripts', () => {
  it('sends the page, then the deltas', async () => {
    await boot();
    fake.items = [{ id: 'i1' }];
    const c = await client();
    c.sub('7', { c: 'transcript', sid: 't', agentId: 'ag1' });
    await until(() => c.of('transcript').length);
    expect(c.of('transcript')[0]).toEqual({ t: 'transcript', id: '7', page: { source: { sid: 't', agentId: 'ag1' }, items: [{ id: 'i1' }], hasEarlier: false, rev: 10 } });
    fake.delta([{ id: 'i2' }]);
    await until(() => c.of('delta').length);
    expect(c.of('delta')[0]).toEqual({ t: 'delta', id: '7', delta: { source: { sid: 't' }, rev: 11, upsert: [{ id: 'i2' }] } });
    c.send({ t: 'unsub', id: '7' });
    await until(() => fake.transcripts.size === 0);
  });

  it('keeps deltas that arrive while the page is on its way, after the page and without those it already holds', async () => {
    await boot();
    const go = fake.holdPages(), c = await client();
    c.sub('1', { c: 'transcript', sid: 't' });
    await until(() => fake.transcripts.size === 1);
    const [t] = [...fake.transcripts];
    t!.cb({ source: { sid: 't' }, rev: 10, upsert: [{ id: 'stale' }] as Any }); // the page is at 10
    fake.delta([{ id: 'n1' }]); fake.delta([{ id: 'n2' }]);
    go();
    await until(() => c.of('delta').length === 2);
    expect(c.got.slice(1).map(m => [m.t, m.delta?.upsert[0].id])).toEqual([['transcript', undefined], ['delta', 'n1'], ['delta', 'n2']]);
  });

  it('lets go of a page that arrives after the client has left', async () => {
    await boot();
    let go = fake.holdPages();
    const c = await client();
    c.sub('1', { c: 'transcript', sid: 't' });
    await until(() => fake.transcripts.size === 1);
    c.send({ t: 'unsub', id: '1' }); c.send({ t: 'ping', at: 1 });
    await until(() => c.of('pong').length === 1);
    go();
    await until(() => fake.transcripts.size === 0);
    c.send({ t: 'ping', at: 2 });
    await until(() => c.of('pong').length === 2);
    expect(c.of('transcript')).toEqual([]);
    go = fake.holdPages();
    c.sub('2', { c: 'transcript', sid: 't' });
    await until(() => fake.transcripts.size === 1);
    c.ws.terminate();
    await until(() => hub.clients() === 0);
    go();
    await until(() => fake.transcripts.size === 0);
  });

  it('reports a transcript that cannot be opened', async () => {
    await boot();
    const c = await client();
    fake.pageThrow = new Error('ENOENT /private/path');
    c.sub('1', { c: 'transcript', sid: 't' });
    await until(() => c.of('error').length);
    expect(c.of('error')[0]).toEqual({ t: 'error', id: '1', message: 'This transcript could not be opened.' });
    fake.pageThrow = new HttpError(404, 'not-found', 'That session is gone.');
    c.sub('2', { c: 'transcript', sid: 't' });
    await until(() => c.of('error').length === 2);
    expect(c.of('error')[1]).toEqual({ t: 'error', id: '2', message: 'That session is gone.' });
  });
});

describe('a client that does not keep up', () => {
  const opts: HubOptions = { gaps: { sessions: 0, host: 0 }, highWater: 64 * 1024, lowWater: 8 * 1024, drainMs: 5 };
  const big = (n: number): Any[] => [{ sid: `s${n}`, name: 'x'.repeat(100_000) }];

  it('is skipped while it lags, holds a bounded amount, and gets the latest state when it is back', async () => {
    await boot(opts);
    const slow = await client(), quick = await client();
    slow.sub('1', { c: 'sessions' }); quick.sub('1', { c: 'sessions' });
    await until(() => slow.of('sessions').length === 1 && quick.of('sessions').length === 1);
    slow.ws.pause();
    let most = 0;
    for (let i = 0; i < 400; i++) { fake.registry.emit(big(i)); most = Math.max(most, serverSide[0]!.bufferedAmount); if (i % 10 === 0) await sleep(1); }
    expect(most).toBeLessThan(64 * 1024 + 2 * 100_500); // 40 MB were offered
    await until(() => quick.of('sessions').at(-1).sessions[0].sid === 's399');
    expect(slow.of('sessions').length).toBeLessThan(2);
    slow.ws.resume();
    await until(() => slow.of('sessions').at(-1).sessions[0].sid === 's399');
    expect(slow.of('sessions').length).toBeLessThan(200);
    fake.registry.emit([{ sid: 'after' }]);
    await until(() => slow.of('sessions').at(-1).sessions[0].sid === 'after');
  });

  it('gets a fresh page for a transcript that lost deltas', async () => {
    await boot({ ...opts, drainMs: 500 }); // not while they are being sent, however busy the machine is
    const slow = await client();
    slow.sub('t', { c: 'transcript', sid: 't' });
    await until(() => slow.of('transcript').length === 1);
    slow.ws.pause();
    for (let i = 0; i < 200; i++) { fake.delta([{ id: `d${i}`, text: 'x'.repeat(50_000) }]); if (i % 20 === 0) await sleep(1); }
    expect(serverSide[0]!.bufferedAmount).toBeLessThan(64 * 1024 + 2 * 50_500);
    fake.items = [{ id: 'all there' }]; // what the page holds by then
    slow.ws.resume();
    await until(() => slow.of('transcript').length === 2);
    expect(slow.of('transcript')[1].page).toMatchObject({ items: [{ id: 'all there' }], rev: fake.rev });
    expect(fake.transcripts.size).toBe(1);
    const seen = slow.of('delta').length;
    fake.delta([{ id: 'next' }]);
    await until(() => slow.of('delta').length === seen + 1);
    expect(slow.of('delta').at(-1).delta.upsert).toEqual([{ id: 'next' }]);
  });

  it('is cut off when it never reads again', async () => {
    await boot({ ...opts, stuckMs: 50 });
    const slow = await client();
    slow.sub('1', { c: 'sessions' });
    await until(() => slow.of('sessions').length === 1);
    slow.ws.pause();
    for (let i = 0; i < 400 && hub.clients(); i++) { fake.registry.emit(big(i)); await sleep(1); }
    await until(() => hub.clients() === 0);
    expect(fake.registry.cbs.size).toBe(0);
  });
});

describe('a slow link', () => {
  let close: () => void;
  afterEach(() => close?.());
  /** Passes on so many bytes a second from the server, steadily: a phone on one bar. */
  async function slowLink(bytesPerSec: number): Promise<{ port: number; widen(): void }> {
    let rate = bytesPerSec;
    const ends = new Set<Socket>();
    const relay = createTcpServer(c => {
      const up = connect(port, '127.0.0.1');
      for (const x of [c, up]) { ends.add(x); x.on('error', () => {}); }
      c.on('data', d => { up.write(d); });
      c.once('close', () => up.destroy()); up.once('close', () => c.destroy());
      up.on('data', (d: Buffer) => { c.write(d); if (rate === Infinity) return; up.pause(); setTimeout(() => up.resume(), (d.length / rate) * 1000); });
    });
    await new Promise<void>(r => relay.listen(0, '127.0.0.1', r));
    close = () => { relay.close(); for (const x of ends) x.destroy(); };
    return { port: (relay.address() as AddressInfo).port, widen() { rate = Infinity; } };
  }
  const page = (mb: number): Any[] => [{ id: 'big', text: randomBytes(mb << 19).toString('hex') }];
  const inTime = async (ms: number): Promise<void> => { const t0 = Date.now(); while (Date.now() - t0 < ms) { expect(serverSide[0]!.readyState).toBe(WebSocket.OPEN); await sleep(10); } };

  it('is not taken for a dead one: bytes that leave count as much as an answer to a ping', async () => {
    await boot({ heartbeatMs: 100 });
    const link = await slowLink(6 << 20), slow = await client(link.port), dead = await client();
    fake.items = page(32);
    dead.ws.pause();
    for (const c of [slow, dead]) c.sub('1', { c: 'transcript', sid: 't' });
    await until(() => serverSide.every(s => s.bufferedAmount > 8 << 20));
    await inTime(1200); // a dozen rounds, with every ping queued behind the page
    await until(() => serverSide[1]!.readyState !== WebSocket.OPEN); // the other one took nothing in
    expect([outgoing(serverSide[0]!).waiting, slow.of('transcript').length]).toEqual([true, 0]);
    link.widen();
    await until(() => slow.of('transcript').length === 1, 8000);
    expect(serverSide[0]!.readyState).toBe(WebSocket.OPEN);
  });

  it('is not cut off for being behind for long, only for taking nothing in', async () => {
    await boot({ stuckMs: 400, drainMs: 5, highWater: 64 * 1024, lowWater: 8 * 1024, heartbeatMs: 100_000 });
    const link = await slowLink(6 << 20), slow = await client(link.port);
    fake.items = page(32);
    slow.sub('1', { c: 'transcript', sid: 't' });
    await until(() => (serverSide[0]?.bufferedAmount ?? 0) > 8 << 20);
    fake.delta([{ id: 'more' }]); // it lags from here on
    await inTime(1200);
    expect(outgoing(serverSide[0]!).waiting).toBe(true);
    link.widen();
    await until(() => slow.of('transcript').length >= 1, 8000);
    expect(hub.clients()).toBe(1);
  });

  it('knows how much of one large message has left', async () => {
    await boot();
    const link = await slowLink(16 << 20);
    await client(link.port);
    serverSide[0]!.send(Buffer.alloc(32 << 20));
    await sleep(20);
    const a = outgoing(serverSide[0]!);
    await until(() => outgoing(serverSide[0]!).sent >= a.sent + (1 << 20));
    expect(serverSide[0]!.bufferedAmount).toBeGreaterThanOrEqual(32 << 20); // which says nothing until all of it is through
    expect(outgoing(serverSide[0]!).waiting).toBe(true);
  });
});

describe('manners', () => {
  it('answers pings', async () => {
    await boot();
    const c = await client();
    c.send({ t: 'ping', at: 1234 });
    await until(() => c.of('pong').length);
    expect(c.of('pong')[0]).toEqual({ t: 'pong', at: 1234 });
  });

  it('reports nonsense and keeps going', async () => {
    await boot();
    const c = await client();
    const bad = ['{', 'null', '7', '"x"', '[]', { t: 'sub' }, { t: 'sub', id: 5, ch: { c: 'host' } }, { t: 'sub', id: 'x'.repeat(65), ch: { c: 'host' } }, { t: 'sub', id: '1', ch: { c: 'nope' } }, { t: 'sub', id: '1', ch: { c: 'live', sid: '../../etc' } }, { t: 'what', id: '1' }];
    for (const m of bad) c.send(m);
    c.ws.send(Buffer.from([1, 2, 3]));
    await until(() => c.of('error').length === bad.length + 1);
    c.sub('ok', { c: 'host' });
    await until(() => c.of('host').length);
    expect(hub.topics()).toEqual(['host']);
  });

  it('hangs up on a client that only talks nonsense', async () => {
    await boot();
    const c = await client();
    const code = new Promise<number>(r => c.ws.once('close', r));
    for (let i = 0; i < 60; i++) c.send('{');
    expect(await code).toBe(1008);
  });

  it('limits subscriptions per connection', async () => {
    await boot({ maxSubs: 3 });
    const c = await client();
    for (let i = 0; i < 5; i++) c.sub(`s${i}`, { c: 'live', sid: `x${i}` });
    await until(() => c.of('error').length === 2);
    expect(hub.topics()).toEqual(['live:x0', 'live:x1', 'live:x2']);
  });

  it('survives a service that throws, and tells the client', async () => {
    await boot();
    fake.agentsThrow = new Error('/secret/path broke');
    const c = await client();
    c.sub('1', { c: 'agents', sid: 's' });
    await until(() => c.of('error').length);
    expect(c.of('error')[0]).toEqual({ t: 'error', id: '1', message: 'This part could not be loaded.' });
    expect(hub.topics()).toEqual([]);
    fake.agentsThrow = undefined;
    c.sub('1', { c: 'agents', sid: 's' });
    await until(() => c.of('agents').length);
  });

  it('accepts only plain ids, because they end up in file paths', () => {
    expect(parseChannel({ c: 'transcript', sid: 'a-1', agentId: 'x_2', extra: 1 })).toEqual({ c: 'transcript', sid: 'a-1', agentId: 'x_2' });
    expect(parseChannel({ c: 'sessions', sid: 'ignored' })).toEqual({ c: 'sessions' });
    for (const v of [null, undefined, 1, 'x', [], {}, { c: 'transcript' }, { c: 'transcript', sid: '' }, { c: 'transcript', sid: 'a/b' }, { c: 'transcript', sid: '..' }, { c: 'transcript', sid: 'a', agentId: '../x' }, { c: 'transcript', sid: 'a', agentId: null }, { c: 'live', sid: 'a b' }, { c: 'made', sid: 'x'.repeat(129) }, { c: '__proto__' }]) {
      expect([JSON.stringify(v), parseChannel(v)]).toEqual([JSON.stringify(v), null]);
    }
  });
});

describe('connections', () => {
  it('drops a client that stops answering pings', async () => {
    await boot({ heartbeatMs: 150 });
    const good = await client(), gone = await client();
    gone.ws.pause(); // its machine went to sleep: the socket stays open, nothing answers
    await until(() => hub.clients() === 1);
    await sleep(400);
    expect(hub.clients()).toBe(1);
    expect(good.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closes with 1012 on shutdown, releases everything and takes no more', async () => {
    await boot();
    const a = await client(), b = await client();
    a.sub('1', { c: 'sessions' }); a.sub('2', { c: 'transcript', sid: 't' }); b.sub('1', { c: 'live', sid: 's' });
    await until(() => a.of('transcript').length && b.of('live').length);
    const codes = Promise.all([a, b].map(c => new Promise<number>(r => { c.ws.once('close', r); })));
    hub.close();
    expect(await codes).toEqual([1012, 1012]);
    expect([fake.registry.cbs.size, fake.transcripts.size, fake.live.get('s')!.cbs.size, hub.topics()]).toEqual([0, 0, 0, []]);
    const late = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(late);
    expect(await new Promise(r => late.once('close', r))).toBe(1012);
  });

  it('heartbeat leaves paused sockets alone and forgets closed ones', async () => {
    const { EventEmitter } = await import('node:events');
    const make = (isPaused: boolean): Any => Object.assign(new EventEmitter(), { readyState: 1, isPaused, bufferedAmount: 0, pings: 0, dead: false, ping(this: Any) { this.pings++; }, terminate(this: Any) { this.dead = true; } });
    const hb = createHeartbeat(10), paused = make(true), silent = make(false), closed = make(false), later = make(false);
    for (const s of [paused, silent, closed, later]) hb.watch(s);
    closed.emit('close');
    await until(() => later.pings === 2);
    later.isPaused = true; // two pings unanswered, and from now on nothing it says is read
    await until(() => silent.dead);
    await sleep(80);
    expect([paused.dead, paused.pings, closed.pings, later.dead]).toEqual([false, 0, 0, false]);
    expect(silent.pings).toBe(2); // one lost ping is not the end
    hb.stop();
  });
});
