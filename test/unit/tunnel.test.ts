// The tunnel over real local sockets: a hub's WebSocket server, a node's client, the node's own server, and a wire between them that can be cut.

import { createHash, randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import { connect as tcpConnect, createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { BYE, MAX_MESSAGE, TunnelSocket, hubEnd, nodeEnd } from '../../server/tunnel.ts';
import type { HubLink, Link, LinkOptions } from '../../server/tunnel.ts';

type Any = any;
async function until(f: () => unknown, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('waited too long'); await sleep(3); }
}

let cleanup: (() => void)[], stray: unknown[];
const caught = (e: unknown): void => { stray.push(e); };
beforeEach(() => { cleanup = []; stray = []; process.on('uncaughtException', caught); process.on('unhandledRejection', caught); });
afterEach(async () => {
  for (const f of cleanup.reverse()) f();
  await sleep(10);
  process.off('uncaughtException', caught); process.off('unhandledRejection', caught);
  expect(stray).toEqual([]); // an error nobody listens for would end the server
});

async function listen(server: Server | ReturnType<typeof createTcpServer>): Promise<number> {
  const open = new Set<Socket>();
  server.on('connection', (s: Socket) => { open.add(s); s.on('error', () => {}); s.once('close', () => open.delete(s)); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { server.close(); for (const s of open) s.destroy(); });
  return (server.address() as AddressInfo).port;
}

interface Wire { port: number; freeze(yes: boolean): void; cut(): void }
/** Passes bytes on until it is frozen: from then on it takes them in and nothing arrives. */
async function wire(to: number): Promise<Wire> {
  let frozen = false;
  const all = new Set<Socket>();
  const pass = (a: Socket, b: Socket): void => { a.on('data', d => { if (!frozen) { if (!b.write(d)) { a.pause(); b.once('drain', () => a.resume()); } } }); a.on('error', () => {}); a.once('close', () => { all.delete(a); if (!frozen) b.destroy(); }); };
  const port = await listen(createTcpServer(a => { const b = tcpConnect(to, '127.0.0.1'); all.add(a); all.add(b); pass(a, b); pass(b, a); }));
  cleanup.push(() => { for (const s of all) s.destroy(); });
  return { port, freeze(yes) { frozen = yes; }, cut() { for (const s of all) s.destroy(); } };
}

/** A line that takes so many bytes a second each way, with a queue in front of it as routers have, and `delayMs` long. `up`: from the node to the hub. */
async function slowLine(to: number, up: number, down: number, delayMs = 0): Promise<Wire> {
  const all = new Set<Socket>(), QUEUE = 64 << 10, STEP = 10;
  const pass = (a: Socket, b: Socket, rate: number): void => {
    let q: Buffer[] = [], size = 0;
    const timer = setInterval(() => {
      for (let room = Math.ceil(rate * STEP / 1000); room > 0 && q.length;) {
        const c = q[0]!.subarray(0, room);
        if (c.length === q[0]!.length) q.shift(); else q[0] = q[0]!.subarray(c.length);
        room -= c.length; size -= c.length;
        if (delayMs) setTimeout(() => { if (!b.destroyed) b.write(c); }, delayMs); else b.write(c);
      }
      if (size < QUEUE && a.isPaused()) a.resume();
    }, STEP);
    a.on('data', (d: Buffer) => { q.push(d); size += d.length; if (size > QUEUE) a.pause(); });
    a.on('error', () => {}); a.once('close', () => { clearInterval(timer); q = []; all.delete(a); b.destroy(); });
  };
  const port = await listen(createTcpServer(a => { const b = tcpConnect(to, '127.0.0.1'); all.add(a); all.add(b); a.setNoDelay(true); b.setNoDelay(true); pass(a, b, up); pass(b, a, down); }));
  cleanup.push(() => { for (const s of all) s.destroy(); });
  return { port, freeze() {}, cut() { for (const s of all) s.destroy(); } };
}

interface Rig { hub: HubLink; node: Link; wire: Wire; ends: [string, number, string][]; hubWs: WebSocket; nodeWs: WebSocket; locals: Set<Socket> }
/** A node joined to a hub. `own`: the port of the node's own server. */
async function rig(own: number, o: { hub?: LinkOptions & { maxStreams?: number }; node?: LinkOptions; line?: [up: number, down: number, delayMs?: number] } = {}): Promise<Rig> {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false }), server = createServer();
  const ends: Rig['ends'] = [], locals = new Set<Socket>();
  const made = new Promise<{ hub: HubLink; hubWs: WebSocket }>(resolve => {
    server.on('upgrade', (req, socket: Duplex, head) => wss.handleUpgrade(req, socket, head, hubWs => resolve({ hubWs, hub: hubEnd(hubWs, socket, { ...o.hub, onEnd: (c, r) => ends.push(['hub', c, r]) }) })));
  });
  const at = await listen(server), w = o.line ? await slowLine(at, ...o.line) : await wire(at);
  const nodeWs = new WebSocket(`ws://127.0.0.1:${w.port}`, { perMessageDeflate: false, maxPayload: MAX_MESSAGE });
  let raw!: Socket;
  nodeWs.once('upgrade', r => { raw = r.socket; });
  const node = await new Promise<Link>((resolve, reject) => {
    nodeWs.once('error', reject);
    nodeWs.once('open', () => resolve(nodeEnd(nodeWs, raw, () => {
      const s = tcpConnect({ port: own, host: '127.0.0.1', allowHalfOpen: true });
      locals.add(s); s.once('close', () => locals.delete(s));
      return s;
    }, { ...o.node, onEnd: (c, r) => ends.push(['node', c, r]) })));
  });
  const { hub, hubWs } = await made;
  cleanup.push(() => { hub.end(BYE.done, 'over'); node.end(BYE.done, 'over'); hubWs.terminate(); nodeWs.terminate(); });
  return { hub, node, wire: w, ends, hubWs, nodeWs, locals };
}
const web = (on: RequestListener): Promise<number> => listen(createServer(on));

interface Reply { status: number; body: Buffer; text: string; res: IncomingMessage }
function call(hub: HubLink, path: string, o: { method?: string; body?: Buffer | string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const r = request({ host: 'localhost', path, method: o.method ?? 'GET', headers: o.headers, createConnection: () => hub.connect() as Any }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => { const body = Buffer.concat(chunks); resolve({ status: res.statusCode!, body, text: body.toString(), res }); });
    });
    r.on('error', reject);
    r.end(o.body);
  });
}
const get = (hub: HubLink, path: string): Promise<IncomingMessage> => new Promise((resolve, reject) => { request({ host: 'localhost', path, createConnection: () => hub.connect() as Any }, resolve).on('error', reject).end(); });
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
/** A WebSocket echo in front of whatever else the node's server does. */
async function echoServer(on: RequestListener = (_q, s) => { s.end('ok'); }): Promise<number> {
  const server = createServer(on), wss = new WebSocketServer({ server });
  wss.on('connection', ws => ws.on('message', (d, binary) => ws.send(d, { binary })));
  return listen(server);
}
async function socket(hub: HubLink, path = '/'): Promise<WebSocket> {
  const ws = new WebSocket(`ws://localhost${path}`, { createConnection: () => hub.connect() } as Any);
  ws.on('error', () => {});
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('close', () => reject(new Error('closed'))); });
  return ws;
}
const round = (ws: WebSocket, msg = 'ping'): Promise<number> => { const t0 = performance.now(); return new Promise(r => { ws.once('message', () => r(performance.now() - t0)); ws.send(msg); }); };

describe('through the tunnel', () => {
  it('HTTP requests: method, path, headers, bodies both ways', async () => {
    const r = await rig(await web((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => { res.writeHead(201, { 'x-got': `${req.method} ${req.url} ${req.headers.host} ${req.headers['x-a']}` }); res.end(Buffer.concat(chunks)); });
    }));
    const a = await call(r.hub, '/api/h/self/x?y=1', { method: 'POST', body: 'hello', headers: { 'x-a': 'b' } });
    expect([a.status, a.res.headers['x-got'], a.text]).toEqual([201, 'POST /api/h/self/x?y=1 localhost:80 b', 'hello']);
    const many = await Promise.all(Array.from({ length: 50 }, (_, i) => call(r.hub, `/${i}`, { method: 'POST', body: String(i) })));
    expect(many.map(m => m.text)).toEqual(Array.from({ length: 50 }, (_, i) => String(i)));
    await until(() => r.hub.streams === 0 && r.locals.size === 0);
  });

  it('large uploads and downloads arrive as they are, many at once', async () => {
    const big = randomBytes(12 << 20);
    const r = await rig(await web((req, res) => {
      if (req.method === 'GET') { res.end(big); return; }
      const h = createHash('sha256');
      req.on('data', c => h.update(c));
      req.on('end', () => res.end(h.digest('hex')));
    }));
    const out = await Promise.all([0, 1, 2, 3].flatMap(() => [call(r.hub, '/down').then(x => sha(x.body)), call(r.hub, '/up', { method: 'PUT', body: big }).then(x => x.text)]));
    expect(new Set(out)).toEqual(new Set([sha(big)]));
    await until(() => r.hub.streams === 0 && r.locals.size === 0);
  });

  it('WebSockets: text, binary, large messages, both closing ways', async () => {
    const r = await rig(await echoServer()), ws = await socket(r.hub);
    const said = async (d: string | Buffer): Promise<[string, boolean]> => new Promise(res => { ws.once('message', (m, b) => res([sha(m as Buffer), b])); ws.send(d); });
    const big = randomBytes(3 << 20);
    expect(await said('text')).toEqual([sha(Buffer.from('text')), false]);
    expect(await said(big)).toEqual([sha(big), true]);
    const closed = new Promise<number>(res => { ws.once('close', c => res(c)); });
    ws.close(1000);
    expect(await closed).toBe(1000);
    await until(() => r.hub.streams === 0 && r.locals.size === 0);
    const other = await socket(r.hub);
    other.terminate();
    await until(() => r.hub.streams === 0 && r.locals.size === 0);
  });

  it('only the node\'s own server, whatever the hub names', async () => {
    let urls = 0;
    const r = await rig(await web((_q, s) => { urls++; s.end('own'); }));
    const other = await web((_q, s) => { s.end('other'); });
    const a = await new Promise<string>((resolve, reject) => {
      request({ host: '127.0.0.1', port: other, path: '/', createConnection: () => r.hub.connect() as Any }, res => { let t = ''; res.on('data', d => { t += String(d); }); res.on('end', () => resolve(t)); }).on('error', reject).end();
    });
    expect([a, urls]).toEqual(['own', 1]);
  });

  it('a stalled download does not hold up an echo, an upload or another download', async () => {
    let written = 0;
    const r = await rig(await echoServer((req, res) => {
      if (req.url === '/stall') { const more = (): void => { while (written < 200 << 20) { written += 65_536; if (!res.write(Buffer.alloc(65_536))) { res.once('drain', more); return; } } }; more(); return; }
      if (req.method === 'PUT') { let n = 0; req.on('data', (c: Buffer) => { n += c.length; }); req.on('end', () => res.end(String(n))); return; }
      res.end(Buffer.alloc(8 << 20, 7));
    }));
    const ws = await socket(r.hub), stalled = await Promise.all(Array.from({ length: 6 }, () => get(r.hub, '/stall'))); // and nobody reads them
    let before = -1;
    await until(() => { const same = before === written; before = written; return same && written > 1 << 20; });
    expect(written).toBeLessThan(6 * (8 << 20)); // the window, and what the sockets on the node hold
    const times: number[] = [];
    for (let i = 0; i < 100; i++) times.push(await round(ws));
    times.sort((a, b) => a - b);
    expect(times[50]).toBeLessThan(50);
    expect((await call(r.hub, '/down')).body.length).toBe(8 << 20);
    expect((await call(r.hub, '/up', { method: 'PUT', body: Buffer.alloc(8 << 20) })).text).toBe(String(8 << 20));
    // And it goes on where it was when somebody reads again.
    let got = 0;
    stalled[0]!.on('data', (c: Buffer) => { got += c.length; });
    await until(() => got > 8 << 20);
    for (const s of stalled) s.destroy();
    await until(() => r.hub.streams === 1);
    expect(await round(ws)).toBeLessThan(500);
  });

  it('an upload the node\'s server does not read does not hold up the rest either', async () => {
    const r = await rig(await echoServer(() => { /* never reads, never answers */ }));
    const ws = await socket(r.hub);
    const ups = Array.from({ length: 6 }, () => {
      const q = request({ host: 'localhost', method: 'PUT', path: '/', createConnection: () => r.hub.connect() as Any });
      q.on('error', () => {});
      let sent = 0;
      const more = (): void => { while (sent < 64 << 20) { sent += 65_536; if (!q.write(Buffer.alloc(65_536))) { q.once('drain', more); return; } } };
      more();
      return { q, sent: () => sent };
    });
    let before = -1;
    await until(() => { const n = ups.reduce((s, u) => s + u.sent(), 0), same = n === before; before = n; return same && n > 1 << 20; });
    expect(before).toBeLessThan(6 * (16 << 20));
    for (let i = 0; i < 20; i++) expect(await round(ws)).toBeLessThan(500);
    const s = ups[0]!.q.socket as unknown as TunnelSocket;
    expect(s.bytesWritten - s.writableLength).toBeGreaterThan(0); // what peers.ts looks at to see whether the peer takes anything in
    for (const u of ups) u.q.destroy();
    await until(() => r.hub.streams === 1);
  });

  it.each([['down', [600 << 10, 4 << 20]], ['up', [4 << 20, 1 << 20]]] as const)('four large files %s an ordinary line leave the line to the rest: what someone types does not wait for seconds', async (way, line) => {
    const r = await rig(await echoServer((req, res) => {
      if (req.method === 'PUT') { req.resume(); return; }
      if (req.url === '/x') { res.end('x'); return; }
      const more = (): void => { while (!res.destroyed && res.write(Buffer.alloc(65_536))); res.once('drain', more); };
      more();
    }), { line: [...line] });
    const ws = await socket(r.hub);
    for (let i = 0; i < 3; i++) await round(ws);
    let moved = 0;
    for (let i = 0; i < 4; i++) {
      if (way === 'down') void get(r.hub, '/').then(res => { res.on('data', (c: Buffer) => { moved += c.length; }); res.on('error', () => {}); });
      else {
        const q = request({ host: 'localhost', method: 'PUT', path: '/', createConnection: () => r.hub.connect() as Any });
        q.on('error', () => {});
        const more = (): void => { while (!q.destroyed && q.write(Buffer.alloc(65_536), e => { if (!e) moved += 65_536; })); q.once('drain', more); };
        more();
      }
    }
    await sleep(1500);
    const from = moved, t0 = performance.now(), times: number[] = [], silent: number[] = [];
    while (performance.now() - t0 < 4000) {
      times.push(await round(ws));
      const t = performance.now();
      expect((await call(r.hub, '/x')).text).toBe('x'); // what is asked for anew does not wait until the older ones are done
      times.push(performance.now() - t);
      silent.push(r.hub.heard, r.node.heard);
    }
    const rate = (moved - from) / (performance.now() - t0) * 1000, full = way === 'down' ? line[0] : line[1];
    expect(Math.max(...times)).toBeLessThan(1500); // and not five seconds
    expect(Math.max(...silent)).toBeLessThan(2000); // bytes come all the time, so nobody takes it for asleep
    expect(rate).toBeGreaterThan(full * 0.6); // and the line is used
    expect([r.hub.over, r.node.over]).toEqual([false, false]);
  });

  it('a fast line is not held back by that, also one with a long way to go', async () => {
    const big = randomBytes(16 << 20), r = await rig(await web((_q, res) => { res.end(big); }), { line: [40 << 20, 40 << 20, 20] });
    await call(r.hub, '/x');
    const t0 = performance.now();
    expect((await call(r.hub, '/')).body.equals(big)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(9000); // with no more under way than at the start it takes thirteen seconds
  });

  it('200 connections at once, all of them alive', async () => {
    const r = await rig(await echoServer()), all = await Promise.all(Array.from({ length: 200 }, () => socket(r.hub)));
    expect(r.hub.streams).toBe(200);
    for (let k = 0; k < 3; k++) expect((await Promise.all(all.map(ws => round(ws, 'x'.repeat(2000))))).length).toBe(200);
    for (const ws of all) ws.close();
    await until(() => r.hub.streams === 0 && r.locals.size === 0);
  });

  it('no more than the limit, and again as soon as there is room', async () => {
    const r = await rig(await echoServer(), { hub: { maxStreams: 3 } });
    const three = await Promise.all([socket(r.hub), socket(r.hub), socket(r.hub)]);
    await expect(call(r.hub, '/')).rejects.toMatchObject({ code: 'EMFILE' });
    three[0]!.close();
    await until(() => r.hub.streams === 2);
    expect((await call(r.hub, '/')).text).toBe('ok');
  });

  it('hundreds of downloads given up in the middle leave nothing behind, and do not look like an attack to HTTP/2', async () => {
    const r = await rig(await web((_q, res) => { res.writeHead(200); res.write(Buffer.alloc(3 << 20)); /* and never ends */ }));
    for (let k = 0; k < 12; k++) {
      const all = await Promise.all(Array.from({ length: 25 }, () => get(r.hub, '/')));
      for (const a of all) a.destroy();
    }
    await until(() => r.hub.streams === 0 && r.locals.size === 0);
    expect([r.hub.over, r.node.over]).toEqual([false, false]);
    expect(r.ends).toEqual([]);
  });

  it('a request that is dropped before it is answered, or even connected, is dropped at the node', async () => {
    let open = 0;
    const r = await rig(await web(q => { open++; q.socket.once('close', () => { open--; }); }));
    const q = request({ host: 'localhost', path: '/', createConnection: () => r.hub.connect() as Any });
    q.on('error', () => {}); q.end();
    await until(() => open === 1);
    q.destroy();
    await until(() => open === 0 && r.hub.streams === 0);
    const early = request({ host: 'localhost', path: '/', createConnection: () => r.hub.connect() as Any });
    early.on('error', () => {}); early.end();
    setImmediate(() => early.destroy());
    await until(() => r.hub.streams === 0);
    await sleep(50);
    expect([open, r.locals.size]).toEqual([0, 0]);
  });

  it('an answer the node\'s server cuts off is cut off here, and is not taken for complete', async () => {
    const r = await rig(await web((q, res) => { if (q.url === '/early') { q.socket.destroy(); return; } res.writeHead(200, { 'content-length': '1000' }); res.write('half'); setTimeout(() => q.socket.resetAndDestroy(), 20); }));
    await expect(call(r.hub, '/early')).rejects.toMatchObject({ code: 'ECONNRESET' });
    await expect(call(r.hub, '/middle')).rejects.toThrow();
    await until(() => r.hub.streams === 0 && r.locals.size === 0);
  });

  it('a server that is not there is refused, and reached as soon as it is back, over the same tunnel', async () => {
    const s = createServer((_q, res) => { res.end('back'); });
    const port = await listen(s);
    const r = await rig(port);
    expect((await call(r.hub, '/')).text).toBe('back');
    await new Promise(res => { s.close(res); s.closeAllConnections(); });
    await expect(call(r.hub, '/')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    const ws = new WebSocket('ws://localhost/', { createConnection: () => r.hub.connect() } as Any);
    const code = await new Promise(res => ws.once('error', (e: NodeJS.ErrnoException) => res(e.code)));
    expect(code).toBe('ECONNREFUSED');
    await new Promise<void>(res => s.listen(port, '127.0.0.1', res));
    expect((await call(r.hub, '/')).text).toBe('back');
    expect(r.ends).toEqual([]);
  });

  it('reports "connect" only once the node\'s server has taken the connection, and passes a timeout on', async () => {
    const r = await rig(await web((_q, s) => { s.end(); })), s = r.hub.connect();
    expect([s.connecting, s.destroyed]).toEqual([true, false]);
    await new Promise(res => s.once('connect', res));
    expect(s.connecting).toBe(false);
    await new Promise<void>(res => { s.setTimeout(30, res); });
    s.setTimeout(0);
    s.destroy();
  });
});

describe('when it ends', () => {
  it('everything through it ends at once, on both sides, and connecting fails', async () => {
    const r = await rig(await echoServer((_q, s) => { s.writeHead(200); s.write('never ends'); }));
    const ws = await socket(r.hub), res = await get(r.hub, '/');
    const gone = [new Promise(f => ws.once('close', f)), new Promise(f => res.once('error', f))];
    r.hub.end(BYE.replaced, 'replaced');
    await Promise.all(gone);
    expect([r.hub.over, r.hub.streams]).toEqual([true, 0]);
    await expect(call(r.hub, '/')).rejects.toMatchObject({ code: 'ECONNRESET' });
    await until(() => r.ends.length === 2 && r.locals.size === 0);
    expect(r.ends).toEqual([['hub', BYE.replaced, 'replaced'], ['node', BYE.replaced, 'replaced']]);
  });

  it('the reason gets through while megabytes are on their way', async () => {
    const r = await rig(await web((_q, s) => { const more = (): void => { while (s.write(Buffer.alloc(65_536))); s.once('drain', more); }; more(); }));
    const streams = await Promise.all(Array.from({ length: 8 }, () => get(r.hub, '/')));
    for (const s of streams) { s.on('error', () => {}); s.resume(); }
    await sleep(30);
    r.hub.end(BYE.removed, 'removed');
    await until(() => r.ends.length === 2);
    expect(r.ends[1]).toEqual(['node', BYE.removed, 'removed']);
    await until(() => r.locals.size === 0);
  });

  it('the node\'s goodbye reaches the hub as well', async () => {
    const r = await rig(await echoServer());
    await socket(r.hub);
    r.node.end(BYE.restarting, 'restarting');
    await until(() => r.ends.length === 2);
    expect(r.ends).toEqual([['node', BYE.restarting, 'restarting'], ['hub', BYE.restarting, 'restarting']]);
  });

  it('a wire that is cut is noticed by both', async () => {
    const r = await rig(await echoServer()), ws = await socket(r.hub);
    r.wire.cut();
    await new Promise(f => ws.once('close', f));
    await until(() => r.ends.length === 2 && r.locals.size === 0);
    expect(r.ends.map(e => e[0]).sort()).toEqual(['hub', 'node']);
  });

  it('a wire that swallows everything is noticed by both in time, and not before', async () => {
    const t = { pingMs: 60, deadMs: 200 }, r = await rig(await echoServer(), { hub: t, node: t }), ws = await socket(r.hub);
    await sleep(500); // idle, and kept by the pings alone
    expect([r.ends, await round(ws) < 100]).toEqual([[], true]);
    r.wire.freeze(true);
    const t0 = performance.now(), gone = new Promise(f => ws.once('close', f));
    await until(() => r.ends.length === 2);
    const ms = performance.now() - t0;
    expect(r.ends.map(e => e[1])).toEqual([BYE.silent, BYE.silent]);
    expect([ms > 100, ms < 330]).toEqual([true, true]);
    await gone;
    await until(() => r.locals.size === 0);
  });

  it('asking tells a living wire from a dead one', async () => {
    const r = await rig(await echoServer());
    expect(await r.node.check(300)).toBe(true);
    r.wire.freeze(true);
    const t0 = performance.now();
    expect(await r.node.check(100)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(250);
    expect(r.ends[0]).toEqual(['node', BYE.silent, 'silent']);
  });

  it('survives whatever else the other end may say', async () => {
    for (const say of [(ws: WebSocket) => ws.send('text'), (ws: WebSocket) => ws.send(Buffer.from('GET / HTTP/1.1\r\n\r\n')), (ws: WebSocket) => ws.send(randomBytes(70_000)), (ws: WebSocket) => ws.send(Buffer.alloc(2 << 20))]) {
      for (const end of ['hub', 'node'] as const) {
        const r = await rig(await echoServer());
        await socket(r.hub);
        say(end === 'hub' ? r.hubWs : r.nodeWs);
        await until(() => r.ends.length === 2);
      }
    }
  });

  it('ends in the middle of anything without an error nobody listens for', async () => {
    const own = await echoServer((req, res) => { req.resume(); const more = (): void => { while (!res.destroyed && res.write(randomBytes(30_000))); res.once('drain', more); }; more(); });
    const ways: ((r: Rig) => void)[] = [r => r.wire.cut(), r => r.hub.end(BYE.done, ''), r => r.node.end(BYE.done, ''), r => r.hubWs.terminate(), r => r.nodeWs.terminate(), r => { r.hub.end(BYE.done, ''); r.node.end(BYE.done, ''); }, r => { r.wire.freeze(true); r.hub.end(BYE.silent, ''); r.node.end(BYE.silent, ''); }];
    const t = { pingMs: 100, deadMs: 2000 }; // a connection reset with data on its way is not always noticed by the other side before it sends again
    for (let k = 0; k < 28; k++) {
      const r = await rig(own, { hub: t, node: t });
      const ws = Array.from({ length: 5 }, () => { const w = new WebSocket('ws://localhost/', { createConnection: () => r.hub.connect() } as Any); w.on('error', () => {}); w.on('open', () => { for (let i = 0; i < 20; i++) w.send(randomBytes(50_000)); }); return w; });
      const qs = Array.from({ length: 10 }, (_, i) => { const q = request({ host: 'localhost', method: i % 2 ? 'PUT' : 'GET', path: '/', createConnection: () => r.hub.connect() as Any }, res => { res.on('error', () => {}); if (i % 3) res.resume(); }); q.on('error', () => {}); if (i % 2) for (let n = 0; n < 40; n++) q.write(Buffer.alloc(50_000)); else q.end(); return q; });
      await sleep((k * 7) % 40);
      ways[k % ways.length]!(r);
      await until(() => r.ends.length === 2 && r.hub.streams === 0 && r.locals.size === 0);
      for (const w of ws) w.terminate();
      for (const q of qs) q.destroy();
    }
  });
});
