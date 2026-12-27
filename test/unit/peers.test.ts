import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createTcpServer, connect as tcpConnect } from 'node:net';
import type { AddressInfo, LookupFunction, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { HostInfo } from '../../shared/types.ts';
import { createAuth } from '../../server/auth.ts';
import { createHub } from '../../server/hub.ts';
import { silentLog } from '../../server/log.ts';
import { createApp } from '../../server/main.ts';
import { HOP_HEADER, cleanInfo, createPeers, forwardHeaders } from '../../server/peers.ts';
import type { PeerOptions, Peers } from '../../server/peers.ts';
import { CSP_RAW, createRouter, securityHeaders } from '../../server/router.ts';
import type { Config, PeerConfig, Services } from '../../server/services.ts';
import { createStatic } from '../../server/static.ts';

type Any = any;
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
async function until(f: () => unknown, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('waited too long'); await sleep(3); }
}

let dir: string, cleanup: (() => void)[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-peers-')); cleanup = []; });
afterEach(() => { for (const f of cleanup.reverse()) f(); rmSync(dir, { recursive: true, force: true }); });

async function listen(server: Server, port = 0): Promise<number> {
  const open = new Set<Socket>();
  server.on('connection', s => { open.add(s); s.once('close', () => open.delete(s)); });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  cleanup.push(() => { server.close(); for (const s of open) s.destroy(); });
  return (server.address() as AddressInfo).port;
}
/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise(r => s.close(r));
  return port;
}

const config = (peers: Partial<PeerConfig>[], o: Partial<Config> = {}): Config => ({
  hostId: 'here', hostName: 'Here', bind: '127.0.0.1', port: 7433, token: 'token-of-this-node-000000', allowedHosts: ['127.0.0.1'], dataDir: dir, configDir: dir, claudeDir: dir,
  claudeBin: 'claude', home: dir, clientDir: join(dir, 'client'), build: { sha: 'h', builtAt: 1, client: 'c', protocol: 1 },
  peers: peers.map((p, i) => ({ id: `p${i}`, name: `Peer ${i}`, url: 'http://127.0.0.1:9', token: 'peer-token', ...p })), ...o,
});
/** A name that never resolves and a connection that never opens: what a sleeping machine looks like. */
const asleep: LookupFunction = () => {};

/** This node: proxies /x/<id>/<rest> to the peer. */
async function node(c: Config, o: PeerOptions = {}, start = true): Promise<{ peers: Peers; port: number; sides: WebSocket[] }> {
  const peers = createPeers(c, silentLog, { connectMs: 2000, probeMs: 2000, downMs: 100, pollMs: 40, offlinePollMs: 30, idlePollMs: 40, ...o });
  cleanup.push(() => peers.stop());
  if (start) peers.start();
  const server = createServer((req, res) => {
    securityHeaders(res, 'api');
    const [, , id, ...rest] = req.url!.split('/');
    peers.proxy(id!, req, res, `/api/h/self/${rest.join('/')}`);
  });
  const wss = new WebSocketServer({ noServer: true }), sides: WebSocket[] = [];
  server.on('upgrade', (req, socket, head) => peers.upgrade(req.url!.split('/')[2]!, socket, '/ws/h/self/' + req.url!.split('/').slice(3).join('/'), cb => wss.handleUpgrade(req, socket, head, ws => { sides.push(ws); cb(ws); })));
  return { peers, port: await listen(server), sides };
}

interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: Any; ms: number }
function call(port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Reply> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: o.headers, agent: false }, res => {
      let text = '';
      res.on('data', d => { text += String(d); });
      res.on('error', reject);
      res.on('end', () => { let json: Any; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode!, headers: res.headers, text, json, ms: performance.now() - t0 }); });
    });
    r.on('error', reject);
    r.end(o.body);
  });
}
const INFO: HostInfo = { id: 'p0', name: 'Own name', status: 'online', hostname: 'box', os: 'Ubuntu 24.04', platform: 'linux', cores: 8, cpuPct: 12, history: [{ t: 1, cpu: 2, mem: 3 }], home: '/home/me' };

/** A peer that answers probes with INFO and everything else with `on`. */
async function peer(on: (req: IncomingMessage, res: ServerResponse) => void = (_q, s) => { s.end('{}'); }, probe: (req: IncomingMessage, res: ServerResponse) => void = (_q, s) => { s.end(JSON.stringify(INFO)); }): Promise<{ port: number; server: Server; url: string; probes: IncomingMessage[]; reqs: IncomingMessage[] }> {
  const probes: IncomingMessage[] = [], reqs: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    if (req.url === '/api/h/self/host') { probes.push(req); probe(req, res); } else { reqs.push(req); on(req, res); }
  });
  const port = await listen(server);
  return { port, server, url: `http://127.0.0.1:${port}`, probes, reqs };
}
const status = (p: Peers, i = 0): string => p.list()[i]!.status;

/** A peer made by hand: `on` gets each connection's first bytes. */
async function rawPeer(on: (s: Socket, head: string) => void): Promise<{ url: string; port: number; opened: () => number; heads: string[] }> {
  let opened = 0;
  const open = new Set<Socket>(), heads: string[] = [];
  const server = createTcpServer(s => {
    opened++;
    open.add(s);
    s.once('close', () => open.delete(s));
    s.on('error', () => {});
    s.once('data', d => { const head = d.toString('latin1'); heads.push(head); on(s, head); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { server.close(); for (const s of open) s.destroy(); });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, opened: () => opened, heads };
}
/** Answers everything until it is frozen. From then on it takes connections and bytes and says nothing: a stopped process, a suspended machine behind a tunnel. */
async function freezer(): Promise<{ url: string; heads: string[]; opened: () => number; freeze(yes: boolean): void }> {
  let frozen = false;
  const p = await rawPeer((s, head) => {
    if (frozen) return;
    const body = head.startsWith('GET /api/h/self/host ') ? JSON.stringify(INFO) : '{"ok":1}';
    s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  return { url: p.url, heads: p.heads, opened: p.opened, freeze(yes) { frozen = yes; } };
}

describe('reachability', () => {
  it('reports an online peer under our own id and name, with latency and last seen', async () => {
    const p = await peer(), n = await node(config([{ url: p.url, name: 'Box' }]));
    await n.peers.ready(1000);
    const [i] = n.peers.list();
    expect(i).toMatchObject({ id: 'p0', name: 'Box', status: 'online', hostname: 'box', os: 'Ubuntu 24.04', cores: 8, cpuPct: 12, history: [{ t: 1, cpu: 2, mem: 3 }] });
    expect(i!.latencyMs).toBeGreaterThan(0);
    expect(Date.now() - i!.lastSeen!).toBeLessThan(2000);
    expect(i!.error).toBeUndefined();
    expect(p.probes[0]!.headers).toMatchObject({ authorization: 'Bearer peer-token', [HOP_HEADER]: '1' });
    expect(p.probes[0]!.headers.cookie).toBeUndefined();
  });

  it('says when the peer uses another id', async () => {
    const p = await peer(), n = await node(config([{ id: 'boxy', url: p.url, name: 'Box' }]));
    await n.peers.ready(1000);
    expect(n.peers.list()[0]).toMatchObject({ id: 'boxy', status: 'online', error: 'Box calls itself "p0". Use that id in hosts.json.' });
  });

  it('tells a refused token, a refused name and a missing token apart', async () => {
    const no = await peer(undefined, (_q, s) => { s.statusCode = 401; s.end('{}'); });
    const name = await peer(undefined, (_q, s) => { s.statusCode = 421; s.end('{}'); });
    const n = await node(config([{ url: no.url }, { url: name.url }, { url: no.url, token: '' }]));
    await n.peers.ready(1000);
    expect(n.peers.list().map(h => [h.status, h.error])).toEqual([
      ['unauthorized', 'Peer 0 did not accept this deck\'s token.'], ['unauthorized', 'Peer 1 does not answer to "127.0.0.1". Add it to DECK_ALLOWED_HOSTS there.'], ['unauthorized', 'Peer 2 has no token in hosts.json.'],
    ]);
    expect(n.peers.list()[0]!.lastSeen).toBeGreaterThan(0); // it is there, it just said no
  });

  it('reports what is wrong with one that cannot be reached', async () => {
    const dead = await freePort();
    const other = await peer(undefined, (_q, s) => { s.end('<html>a router</html>'); });
    const n = await node(config([{ url: `http://127.0.0.1:${dead}` }, { url: other.url }]));
    await n.peers.ready(1000);
    expect(n.peers.list().map(h => [h.status, h.error])).toEqual([['offline', 'Peer 0 is up, but the deck is not running there.'], ['offline', 'Peer 1 answered, but not like a deck.']]);
  });

  it('never makes the list wait for a sleeping one', async () => {
    const n = await node(config([{ url: 'http://sleepy:7433' }]), { lookup: asleep, probeMs: 700, offlinePollMs: 1000 });
    const t0 = performance.now();
    expect(n.peers.list()[0]).toEqual({ id: 'p0', name: 'Peer 0', status: 'offline' });
    await n.peers.ready(30);
    expect(performance.now() - t0).toBeLessThan(600); // ready() has its own limit
    await until(() => n.peers.list()[0]!.error);
    expect(n.peers.list()[0]!.error).toBe('Peer 0 does not answer. It may be asleep.');
  });

  it('does not call a busy peer offline for one missed deadline, but does for two', async () => {
    let hang = 0, answered = 0;
    const p = await peer(undefined, (_q, s) => { if (hang > 0) { hang--; return; } answered++; s.end(JSON.stringify(INFO)); });
    const n = await node(config([{ url: p.url }]), { probeMs: 250 });
    await until(() => status(n.peers) === 'online');
    const seen: string[] = [];
    const watch = setInterval(() => seen.push(status(n.peers)), 2);
    hang = 1;
    const before = answered;
    await until(() => hang === 0);
    await sleep(270); // the deadline has passed by now
    expect((await call(n.port, '/x/p0/a')).status).toBe(200); // slow is not gone
    await until(() => answered > before + 1);
    expect(seen).not.toContain('offline');
    hang = 1000;
    await until(() => status(n.peers) === 'offline');
    clearInterval(watch);
    const off = n.peers.list()[0]!;
    expect(off).toMatchObject({ status: 'offline', hostname: 'box', os: 'Ubuntu 24.04', cores: 8 }); // what we know stays
    expect([off.cpuPct, off.history, off.latencyMs]).toEqual([undefined, undefined, undefined]); // what is stale goes
    expect(off.lastSeen).toBeGreaterThan(0);
    hang = 0;
    await until(() => status(n.peers) === 'online');
  });

  it('remembers across a restart when it last saw a peer', async () => {
    const p = await peer(), c = config([{ url: p.url }]), n = await node(c);
    await until(() => status(n.peers) === 'online');
    const { lastSeen } = n.peers.list()[0]!;
    n.peers.stop();
    const again = createPeers(c, silentLog);
    const [i] = again.list();
    expect(i).toMatchObject({ status: 'offline', hostname: 'box', os: 'Ubuntu 24.04' });
    expect(i!.lastSeen).toBeGreaterThanOrEqual(lastSeen!);
  });

  it('starts with whatever a damaged memory of them holds', async () => {
    const p = await peer(), c = config([{ url: p.url }]);
    for (const text of ['null', '[]', '7', '{', '{"p0":null}', '{"p0":{"known":"x","lastSeen":"y"}}', '{"p0":{"known":{"os":7,"home":["x"],"evil":1}}}']) {
      writeFileSync(join(dir, 'peers-seen.json'), text);
      expect([text, createPeers(c, silentLog).list()]).toEqual([text, [{ id: 'p0', name: 'Peer 0', status: 'offline' }]]);
    }
  });

  it('takes "too many attempts" for what it is: someone else\'s, and soon over', async () => {
    let answer = 200;
    const p = await peer(undefined, (_q, s) => { s.writeHead(answer, answer === 429 ? { 'retry-after': '1' } : {}); s.end(JSON.stringify(INFO)); });
    const n = await node(config([{ url: p.url }]));
    await until(() => status(n.peers) === 'online');
    answer = 429;
    const before = p.probes.length;
    await until(() => p.probes.length > before);
    await sleep(60);
    expect([status(n.peers), n.peers.list()[0]!.error]).toEqual(['online', undefined]);
    expect((await call(n.port, '/x/p0/a')).status).toBe(200);
    expect(p.probes.length).toBeLessThan(before + 3); // it waits as long as it was asked to

    const first = await node(config([{ url: p.url }]));
    await first.peers.ready(1000);
    expect(first.peers.list()[0]).toMatchObject({ status: 'offline', error: 'Peer 0 is turning everyone away for a moment.' });
    answer = 200;
    await until(() => status(first.peers) === 'online');
    answer = 401;
    await until(() => status(first.peers) === 'unauthorized');
    answer = 429;
    await sleep(80);
    expect(status(first.peers)).toBe('unauthorized');
  });

  it('is not stopped by a probe that gets no proper answer', async () => {
    let odd = true, n101 = 0;
    const p = await rawPeer((s, head) => {
      if (odd) { n101++; s.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'); return; }
      const body = JSON.stringify(INFO);
      if (head.startsWith('GET /api/h/self/host ')) s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    });
    const n = await node(config([{ url: p.url }]));
    await until(() => n101 >= 3);
    expect(status(n.peers)).toBe('offline');
    odd = false;
    await until(() => status(n.peers) === 'online');
  });

  it('asks less often when nobody looks, and at once when somebody does', async () => {
    const p = await peer(), n = await node(config([{ url: p.url }]), { pollMs: 30, idlePollMs: 100_000 });
    await n.peers.ready(1000);
    await sleep(120);
    expect(p.probes.length).toBe(1);
    n.peers.list();
    await until(() => p.probes.length >= 3);
  });

  it('keeps only what it knows from a peer\'s answer', () => {
    const evil = { id: 'x', name: 'n', status: 'haxx', os: 5, cores: 'many', load: [1, 'x', 3], cpuPct: Infinity, mem: { used: 'a', total: 10 }, disk: { total: 0 }, history: 'no', sessions: [{ sid: 1, cpu: 2 }, null, 7], evil: '<script>', __proto__: { polluted: true }, hostname: 'y'.repeat(5000) };
    const i = cleanInfo(evil)!;
    expect(Object.keys(i).sort()).toEqual(['history', 'hostname', 'id', 'load', 'mem', 'name', 'sessions', 'status']);
    expect(i).toMatchObject({ status: 'online', load: [1, 0, 3], mem: { used: 0, total: 10 }, history: [], sessions: [{ sid: '', name: '', cpu: 2, mem: 0 }] });
    expect(i.hostname!.length).toBe(200);
    for (const v of [null, undefined, 1, 'x', [], {}, { id: 5 }]) expect(cleanInfo(v)).toBeNull();
  });
});

describe('HTTP proxy', () => {
  it('passes method, path, query and body on under the alias "self"', async () => {
    const p = await peer(async (req, res) => {
      let body = '';
      for await (const c of req) body += String(c);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ method: req.method, url: req.url, body, type: req.headers['content-type'], name: req.headers['x-file-name'], range: req.headers.range }));
    });
    const n = await node(config([{ url: p.url }]));
    const r = await call(n.port, '/x/p0/uploads?a=%2Fb&c=d%20e', { method: 'POST', body: 'hello', headers: { 'content-type': 'text/x', 'x-file-name': 'a%20b.png', range: 'bytes=0-1' } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ method: 'POST', url: '/api/h/self/uploads?a=%2Fb&c=d%20e', body: 'hello', type: 'text/x', name: 'a%20b.png', range: 'bytes=0-1' });
    expect((await call(n.port, '/x/p0/shells/1', { method: 'DELETE' })).json).toMatchObject({ method: 'DELETE', body: '' });
    expect((await call(n.port, '/x/nobody/a')).json.error).toBe('unknown-host');
  });

  it('never lets the browser\'s cookie or credentials through', async () => {
    const p = await peer(), n = await node(config([{ url: p.url }]));
    await call(n.port, '/x/p0/a', {
      method: 'POST', body: '{}',
      headers: { cookie: 'deck_7433=secret', authorization: 'Bearer mine', origin: 'http://x', referer: 'http://x/y', 'x-forwarded-for': '1.2.3.4', 'x-forwarded-proto': 'https', forwarded: 'for=1', 'sec-fetch-site': 'same-origin', 'proxy-authorization': 'x', 'x-named-hop': 'drop', connection: 'close, x-named-hop', 'x-keep': 'yes' },
    });
    const h = p.reqs[0]!.headers;
    expect(h).toMatchObject({ authorization: 'Bearer peer-token', [HOP_HEADER]: '1', 'x-keep': 'yes', host: `127.0.0.1:${p.port}` });
    for (const k of ['cookie', 'origin', 'referer', 'x-forwarded-for', 'x-forwarded-proto', 'forwarded', 'sec-fetch-site', 'proxy-authorization', 'x-named-hop']) expect([k, h[k]]).toEqual([k, undefined]);
    expect(forwardHeaders({ headers: { cookie: 'a', [HOP_HEADER]: '9' } } as Any, 't')).toEqual({ authorization: 'Bearer t', [HOP_HEADER]: '1' });
  });

  it('takes only harmless headers back, under our own policy', async () => {
    const p = await peer((_q, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html', 'Cache-Control': 'private, max-age=5', ETag: '"e"', 'Content-Disposition': 'inline; filename="a"', 'Set-Cookie': 'deck_7433=planted', 'Content-Security-Policy': "script-src *", 'Access-Control-Allow-Origin': '*',
        Location: 'http://evil', 'Clear-Site-Data': '"*"', 'Service-Worker-Allowed': '/', 'X-Frame-Options': 'ALLOWALL', 'X-Content-Type-Options': 'off',
      });
      res.end('<script>alert(1)</script>');
    });
    const n = await node(config([{ url: p.url }])), { headers: h } = await call(n.port, '/x/p0/fs/raw');
    expect(h).toMatchObject({ 'content-type': 'text/html', 'cache-control': 'no-store', etag: '"e"', 'content-disposition': 'inline; filename="a"', 'content-security-policy': CSP_RAW, 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN' });
    for (const k of ['set-cookie', 'access-control-allow-origin', 'location', 'clear-site-data', 'service-worker-allowed']) expect([k, h[k]]).toEqual([k, undefined]);
  });

  it('lets the browser keep pictures for a while, and nothing else of a peer', async () => {
    const p = await peer((_q, res) => { res.writeHead(200, { 'cache-control': 'public, max-age=31536000, immutable' }); res.end('{"planted":true}'); });
    const n = await node(config([{ url: p.url }])), of = async (path: string): Promise<unknown> => (await call(n.port, `/x/p0/${path}`)).headers['cache-control'];
    for (const path of ['media/abc', 'media/abc/thumb?w=320', 'fs/thumb?path=/a&w=1']) expect([path, await of(path)]).toEqual([path, 'private, max-age=86400']);
    for (const path of ['spawn/options', 'fs/list?path=/', 'fs/raw?path=/media/x', 'settings', 'host', 'media', 'media/a/b/c', 'fs/thumbs']) expect([path, await of(path)]).toEqual([path, 'no-store']);
  });

  it('never takes script from a peer, whatever it calls it', async () => {
    let type = '';
    const p = await peer((_q, res) => { res.writeHead(200, { 'content-type': type }); res.end('alert(1)'); });
    const n = await node(config([{ url: p.url }]));
    for (type of ['text/javascript', 'Application/JavaScript; charset=utf-8', 'application/x-javascript', 'text/ecmascript', 'text/javascript1.5', ' text/jscript']) {
      const { headers: h } = await call(n.port, '/x/p0/media/1');
      expect([type, h['content-type'], h['x-content-type-options']]).toEqual([type, 'text/plain; charset=utf-8', 'nosniff']);
    }
    for (type of ['application/json', 'image/svg+xml', 'text/html']) expect((await call(n.port, '/x/p0/media/1')).headers['content-type']).toBe(type);
  });

  it('passes the peer\'s own errors, ranges and compressed bodies through', async () => {
    const p = await peer((req, res) => {
      if (req.url!.endsWith('404')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not-found","message":"Gone."}'); } else if (req.url!.endsWith('206')) { res.writeHead(206, { 'content-range': 'bytes 0-1/9', 'content-length': '2' }); res.end('ab'); } else { res.writeHead(304, { etag: '"x"' }); res.end(); }
    });
    const n = await node(config([{ url: p.url }]));
    expect(await call(n.port, '/x/p0/404')).toMatchObject({ status: 404, json: { error: 'not-found', message: 'Gone.' } });
    expect(await call(n.port, '/x/p0/206')).toMatchObject({ status: 206, text: 'ab', headers: { 'content-range': 'bytes 0-1/9' } });
    expect((await call(n.port, '/x/p0/304')).status).toBe(304);
    expect(status(n.peers)).toBe('online');
  });

  it('streams uploads: the peer reads while the browser is still sending', async () => {
    const got: string[] = [];
    const p = await peer((req, res) => { req.on('data', d => { got.push(String(d)); }); req.on('end', () => res.end('{}')); });
    const n = await node(config([{ url: p.url }]));
    const r = request({ host: '127.0.0.1', port: n.port, path: '/x/p0/uploads', method: 'POST', agent: false });
    const done = new Promise<number>(resolve => { r.on('response', s => { s.resume(); resolve(s.statusCode!); }); });
    r.write('first');
    await until(() => got.join('') === 'first');
    r.end('second');
    expect(await done).toBe(200);
    expect(got.join('')).toBe('firstsecond');
  });

  it('streams answers, with the sender held back by a slow reader', async () => {
    let written = 0, paused = false;
    const p = await peer((_q, res) => {
      res.writeHead(200);
      const pump = (): void => { while (written < 64 << 20) { written += 65_536; if (!res.write(Buffer.alloc(65_536))) { paused = true; res.once('drain', pump); return; } } res.end(); };
      pump();
    });
    const n = await node(config([{ url: p.url }]));
    let total = 0;
    const res = await new Promise<IncomingMessage>(resolve => { request({ host: '127.0.0.1', port: n.port, path: '/x/p0/media/1', agent: false }, resolve).end(); });
    await sleep(150); // not reading
    expect(paused).toBe(true);
    expect(written).toBeLessThan(40 << 20);
    res.on('data', (c: Buffer) => { total += c.length; });
    await new Promise(r => res.once('end', r));
    expect(total).toBe(64 << 20);
  });

  it('answers a refused token itself, so that the browser does not think it was signed out, and stops asking', async () => {
    let token = 'old';
    const p = await peer((_q, res) => { res.statusCode = 401; res.end('{"error":"unauthorized"}'); }, (_q, s) => { if (token === 'old') s.statusCode = 401; s.end(JSON.stringify(INFO)); });
    const n = await node(config([{ url: p.url }]), { pollMs: 100_000, offlinePollMs: 30, idlePollMs: 30 }, false);
    const r = await call(n.port, '/x/p0/sessions');
    expect(r).toMatchObject({ status: 502, json: { error: 'host-unauthorized', message: 'Peer 0 did not accept this deck\'s token.' } });
    expect(status(n.peers)).toBe('unauthorized');
    for (let i = 0; i < 20; i++) expect((await call(n.port, '/x/p0/sessions')).status).toBe(502);
    expect(p.reqs.length).toBe(1);
    n.peers.start();
    token = 'new';
    await until(() => status(n.peers) === 'online');
  });

  it('fails fast on a sleeping peer, and then does not even try for a while', async () => {
    let lookups = 0;
    const n = await node(config([{ url: 'http://sleepy:7433' }]), { lookup: () => { lookups++; }, connectMs: 100, probeMs: 150, downMs: 600 }, false);
    const first = await call(n.port, '/x/p0/sessions');
    expect(first).toMatchObject({ status: 503, json: { error: 'host-offline', message: 'Peer 0 does not answer. It may be asleep.' } });
    const rest = await Promise.all(Array.from({ length: 10 }, () => call(n.port, '/x/p0/media/1')));
    expect(rest.every(r => r.status === 503)).toBe(true);
    expect(lookups).toBe(1);
    await sleep(650);
    const many = await Promise.all(Array.from({ length: 10 }, () => call(n.port, '/x/p0/media/1')));
    expect(many.every(r => r.status === 503)).toBe(true);
    expect(lookups).toBe(2); // one of them tries, the others do not queue up behind it
  });

  it('stays within three seconds by default', async () => {
    const n = await node(config([{ url: 'http://sleepy:7433' }]), { lookup: asleep, connectMs: undefined, probeMs: undefined }, false);
    const [http, ws] = await Promise.all([call(n.port, '/x/p0/sessions'), upgradeStatus(n.port, '/x/p0')]);
    expect([http.status, http.ms < 3000, ws.status, ws.ms < 3000]).toEqual([503, true, 503, true]);
  });

  it('works again as soon as the peer is back', async () => {
    const port = await freePort();
    const n = await node(config([{ url: `http://127.0.0.1:${port}` }]), { downMs: 60 });
    expect((await call(n.port, '/x/p0/a')).json).toMatchObject({ error: 'host-offline', message: 'Peer 0 is up, but the deck is not running there.' });
    const back = createServer((q, s) => { s.end(q.url === '/api/h/self/host' ? JSON.stringify(INFO) : '{"ok":1}'); });
    await listen(back, port);
    await until(() => status(n.peers) === 'online');
    expect((await call(n.port, '/x/p0/a')).json).toEqual({ ok: 1 });
  });

  it('reports a peer that dies before answering, and cuts the answer of one that dies in the middle', async () => {
    const p = await peer((req, res) => { if (req.url!.endsWith('early')) req.socket.destroy(); else { res.writeHead(200, { 'content-length': '1000' }); res.write('half'); setTimeout(() => req.socket.destroy(), 20); } });
    const n = await node(config([{ url: p.url }]));
    expect(await call(n.port, '/x/p0/early')).toMatchObject({ status: 502, json: { error: 'host-error', message: 'Peer 0 stopped answering.' } });
    await expect(call(n.port, '/x/p0/middle')).rejects.toThrow();
    await call(n.port, '/x/p0/early', { method: 'POST', body: Buffer.alloc(3 << 20) }).then(r => expect(r.status).toBe(502));
  });

  it('gives up on a peer that takes the request and never answers', async () => {
    const p = await peer(() => {}), n = await node(config([{ url: p.url }]), { answerMs: 80 });
    expect((await call(n.port, '/x/p0/never', { method: 'POST', body: '{}' })).json.error).toBe('host-error');
  });

  it('says that what was sent may have arrived, when no answer comes', async () => {
    const p = await peer(q => { q.resume(); }), n = await node(config([{ url: p.url }]), { answerMs: 60, idleMs: 60 });
    const [post, get] = await Promise.all([call(n.port, '/x/p0/sessions/a/send', { method: 'POST', body: '{}' }), call(n.port, '/x/p0/never')]);
    expect([post.status, post.json.message]).toEqual([502, 'Peer 0 stopped answering. It may have received this all the same.']);
    expect([get.status, get.json.message]).toEqual([502, 'Peer 0 stopped answering.']);
  });

  it('lets a peer that is there take its time over what it was asked, also over a report that has to be made first, but not for ever', async () => {
    const p = await peer((q, s) => { q.resume(); if (!q.url!.endsWith('/never')) setTimeout(() => s.end('{"ok":1}'), 400); });
    const n = await node(config([{ url: p.url }]), { idleMs: 120, answerMs: 900 });
    const all = await Promise.all([call(n.port, '/x/p0/sessions/a/send', { method: 'POST', body: '{}' }), call(n.port, '/x/p0/limits'), call(n.port, '/x/p0/never')]);
    expect(all.map(r => r.status)).toEqual([200, 200, 502]);
    expect(status(n.peers)).toBe('online');
  });

  it('gives up on a frozen peer within three seconds by default, and frees the browser\'s connections', async () => {
    const p = await freezer(), n = await node(config([{ url: p.url }]), { connectMs: undefined, probeMs: undefined, downMs: undefined, pollMs: undefined, offlinePollMs: undefined, idlePollMs: undefined });
    await until(() => status(n.peers) === 'online');
    p.freeze(true);
    const six = await Promise.all(Array.from({ length: 6 }, (_, i) => call(n.port, `/x/p0/media/${i}`)));
    for (const r of six) expect([r.status, r.json.error, r.ms < 4000]).toEqual([503, 'host-offline', true]);
  });

  it('gives up just as soon on one that freezes while it is being asked', async () => {
    const p = await freezer(), n = await node(config([{ url: p.url }]), { probeMs: 700, pollMs: 1500, offlinePollMs: 100_000, idlePollMs: 100_000 });
    await until(() => status(n.peers) === 'online');
    p.freeze(true);
    const probes = (): number => p.heads.filter(h => h.startsWith('GET /api/h/self/host ')).length, before = probes();
    const early = call(n.port, '/x/p0/media/1');
    await until(() => probes() > before);
    await sleep(350);
    const late = call(n.port, '/x/p0/media/2'); // too late to have been waiting for long when that comes to nothing
    const [a, b] = await Promise.all([early, late]);
    expect([a.status, a.ms < 1400, b.status, b.ms < 1700]).toEqual([503, true, 503, true]);
    expect([a.ms > 700, b.ms > 900]).toEqual([true, true]);
  });

  it('does not try a frozen peer again for every request, and is back as soon as it is', async () => {
    const p = await freezer(), n = await node(config([{ url: p.url }]), { probeMs: 400, nudgeMs: 10, pollMs: 100_000, offlinePollMs: 100_000, idlePollMs: 100_000, downMs: 100 });
    await until(() => status(n.peers) === 'online');
    p.freeze(true);
    while (status(n.peers) === 'online') expect((await call(n.port, '/x/p0/sessions')).status).toBe(503);
    expect(n.peers.list()[0]!.error).toBe('Peer 0 does not answer. It may be asleep.');
    await sleep(120);
    const asked = p.heads.filter(h => !h.startsWith('GET /api/h/self/host ')).length, opened = p.opened();
    const many = await Promise.all(Array.from({ length: 10 }, () => call(n.port, '/x/p0/sessions')));
    expect(many.map(r => r.status)).toEqual(Array(10).fill(503));
    expect(many.filter(r => r.ms < 300).length).toBeGreaterThanOrEqual(9); // one had it asked; the rest did not wait for that
    expect([p.heads.filter(h => !h.startsWith('GET /api/h/self/host ')).length, p.opened() - opened]).toEqual([asked, 1]);
    p.freeze(false);
    await sleep(120);
    expect((await call(n.port, '/x/p0/sessions', { method: 'POST', body: '{}' })).json).toEqual({ ok: 1 });
    expect(status(n.peers)).toBe('online');
  });

  it('does the same for sockets', async () => {
    const p = await freezer(), n = await node(config([{ url: p.url }]), { connectMs: 100, probeMs: 60, pollMs: 100_000, offlinePollMs: 100_000, idlePollMs: 100_000, downMs: 30 });
    await until(() => status(n.peers) === 'online');
    p.freeze(true);
    for (let i = 0; i < 2; i++) { expect((await upgradeStatus(n.port, '/x/p0')).status).toBe(503); await sleep(60); }
    expect(status(n.peers)).toBe('offline');
    const before = p.heads.length;
    expect((await upgradeStatus(n.port, '/x/p0')).status).toBe(503);
    expect(p.heads.slice(before).map(h => h.split(' ')[1])).toEqual(['/api/h/self/host']); // asked whether it is there, and nothing else
    const gone = new WebSocket(`ws://127.0.0.1:${n.port}/x/p0`); // and a browser that leaves meanwhile is not waited for
    gone.on('error', () => {});
    await sleep(80);
    gone.terminate();
    await sleep(80);
    expect(p.heads.slice(before).every(h => h.startsWith('GET /api/h/self/host '))).toBe(true);
  });

  it('does not cut off what a frozen peer may yet do, until it has been gone for long', async () => {
    const p = await freezer(), n = await node(config([{ url: p.url }]), { probeMs: 50, nudgeMs: 10, idleMs: 900, answerMs: 60_000 });
    await until(() => status(n.peers) === 'online');
    p.freeze(true);
    const post = call(n.port, '/x/p0/sessions/a/send', { method: 'POST', body: '{}' });
    await until(() => status(n.peers) === 'offline');
    let done = false;
    void post.then(() => { done = true; });
    await sleep(200);
    expect(done).toBe(false);
    const r = await post;
    expect([r.status, r.json.error, r.ms > 850, r.ms < 2500]).toEqual([502, 'host-error', true, true]);
  });

  it('ends an answer that stops in the middle, but not one that the browser does not take', async () => {
    const p = await peer((_q, res) => {
      res.writeHead(200);
      if (_q.url!.endsWith('stall')) { res.write('half'); return; }
      let left = 24;
      const pump = (): void => { while (left-- > 0) if (!res.write(Buffer.alloc(1 << 20))) { res.once('drain', pump); return; } res.end(); };
      pump();
    });
    const n = await node(config([{ url: p.url }]), { idleMs: 120 });
    await expect(call(n.port, '/x/p0/stall')).rejects.toThrow();
    const res = await new Promise<IncomingMessage>(resolve => { request({ host: '127.0.0.1', port: n.port, path: '/x/p0/big', agent: false }, resolve).end(); });
    await sleep(500); // a paused player
    let total = 0;
    res.on('data', (c: Buffer) => { total += c.length; });
    await new Promise((r, j) => { res.once('end', r); res.once('error', j); });
    expect(total).toBe(24 << 20);
  });

  it('ends an upload that the peer stops taking, but not one that the browser is slow to send', async () => {
    const p = await rawPeer((s, head) => {
      if (head.startsWith('GET ')) { const b = JSON.stringify(INFO); s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${b.length}\r\n\r\n${b}`); return; }
      if (head.includes('/stuck ')) { s.pause(); return; }
      s.on('data', d => { if (d.includes('last')) s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}'); });
    });
    const n = await node(config([{ url: p.url }]), { idleMs: 150, answerMs: 60_000 });
    const stuck = await call(n.port, '/x/p0/stuck', { method: 'POST', body: Buffer.alloc(30 << 20) });
    expect([stuck.status, stuck.json.error, stuck.ms < 3000]).toEqual([502, 'host-error', true]);
    const slow = request({ host: '127.0.0.1', port: n.port, path: '/x/p0/fine', method: 'POST', agent: false });
    const answer = new Promise<number>(r => { slow.on('response', s => { s.resume(); r(s.statusCode!); }); });
    slow.write('first');
    await sleep(500);
    slow.end('last');
    expect(await answer).toBe(200);
  });

  it('reads on when the peer refuses an upload early, so that the browser gets to the answer and can use the connection again', async () => {
    const router = createRouter(silentLog); // a real node, which answers at once and reads on for a moment
    router.on('POST', 'uploads', ctx => ctx.body(1024));
    const p = await peer((req, res) => { void router.dispatch(req, res, new URL(`http://x${req.url}`), 'uploads'); });
    const n = await node(config([{ url: p.url }]));
    const size = 24 << 20, s = tcpConnect(n.port, '127.0.0.1');
    cleanup.push(() => s.destroy());
    let got = '', failed = '', sent = 0;
    s.on('data', d => { got += d.toString('latin1'); });
    s.on('error', e => { failed = e.message; });
    s.write(`POST /x/p0/uploads HTTP/1.1\r\nHost: x\r\nContent-Length: ${size}\r\n\r\n`);
    const push = (): void => { while (sent < size) { const chunk = Buffer.alloc(Math.min(65_536, size - sent)); sent += chunk.length; if (!s.write(chunk)) { s.once('drain', push); return; } } };
    push();
    await until(() => sent === size && !s.writableLength, 8000);
    expect([got.split('\r\n')[0], failed]).toEqual(['HTTP/1.1 413 Payload Too Large', '']);
    got = '';
    s.write('GET /x/nobody/a HTTP/1.1\r\nHost: x\r\n\r\n');
    await until(() => got.startsWith('HTTP/1.1 404 '));
  });

  it('answers something sensible whatever the peer says', async () => {
    let line = '';
    const p = await rawPeer((s, head) => {
      if (head.startsWith('GET /api/h/self/host ')) { const b = JSON.stringify(INFO); s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${b.length}\r\n\r\n${b}`); return; }
      s.write(line);
      setTimeout(() => s.end(), 30);
    });
    const crashes: unknown[] = [], onCrash = (e: unknown): void => { crashes.push(e); };
    process.on('uncaughtException', onCrash);
    cleanup.push(() => { process.off('uncaughtException', onCrash); });
    const n = await node(config([{ url: p.url }]));
    await until(() => status(n.peers) === 'online');
    for (const status of ['099 Odd', '000 Odd', '999 Odd', '600 Odd', '101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket', '102 Processing', 'x']) {
      for (const method of ['GET', 'POST']) {
        line = `HTTP/1.1 ${status}\r\nContent-Length: 2\r\n\r\n{}`;
        const r = await call(n.port, '/x/p0/a', { method, body: method === 'POST' ? '{}' : undefined });
        expect([status, method, r.status, r.json.error]).toEqual([status, method, 502, 'host-error']);
      }
    }
    line = 'HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}';
    expect((await call(n.port, '/x/p0/a')).status).toBe(200);
    expect(crashes).toEqual([]);
  });

  it('never lets a body be taken for a request of its own', async () => {
    let raw = '';
    const p = await rawPeer((s, head) => {
      if (head.startsWith('GET /api/h/self/host ')) { const b = JSON.stringify(INFO); s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${b.length}\r\n\r\n${b}`); return; }
      raw += head;
      s.on('data', d => { raw += d.toString('latin1'); });
      setTimeout(() => s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}'), 60);
    });
    const n = await node(config([{ url: p.url }])), inner = 'GET /api/h/self/secret HTTP/1.1\r\nHost: x\r\n\r\n';
    await call(n.port, '/x/p0/shells/1', { method: 'DELETE', headers: { 'transfer-encoding': 'chunked' }, body: inner });
    const [head, body] = [raw.slice(0, raw.indexOf('\r\n\r\n')), raw.slice(raw.indexOf('\r\n\r\n') + 4)];
    expect(head.toLowerCase()).toContain('transfer-encoding: chunked');
    expect(body).toBe(`${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`);
    raw = '';
    await call(n.port, '/x/p0/a', { method: 'GET', headers: { 'content-length': '5' }, body: 'hello' });
    expect(raw.toLowerCase()).not.toContain('content-length'); // or the peer waits for a body that is not coming
  });

  it('hangs up on the peer when the browser leaves', async () => {
    let gone = 0;
    const p = await peer((req, res) => { res.once('close', () => { gone++; }); if (req.url!.endsWith('stream')) { res.writeHead(200); res.write('x'); } });
    const n = await node(config([{ url: p.url }]));
    for (const path of ['/x/p0/wait', '/x/p0/stream']) {
      const r: ClientRequest = request({ host: '127.0.0.1', port: n.port, path, agent: false });
      r.on('error', () => {});
      r.end();
      await until(() => p.reqs.some(q => q.url!.endsWith(path.slice(5))));
      await sleep(30);
      r.destroy();
    }
    await until(() => gone === 2);
    expect(status(n.peers)).not.toBe('unauthorized');
  });

  it('cuts an upload off at the peer when the browser leaves in the middle', async () => {
    const ended: string[] = [];
    const p = await peer(req => { req.on('data', () => {}); req.on('end', () => ended.push('complete')); req.on('close', () => ended.push('closed')); req.on('error', () => {}); });
    const n = await node(config([{ url: p.url }]));
    const r = request({ host: '127.0.0.1', port: n.port, path: '/x/p0/uploads', method: 'POST', headers: { 'content-length': '1000' }, agent: false });
    r.on('error', () => {});
    r.write('part');
    await until(() => p.reqs.length);
    r.destroy();
    await until(() => ended.length);
    expect(ended).toEqual(['closed']);
  });

  it('does not let one sleeping peer hold up another', async () => {
    const p = await peer();
    const n = await node(config([{ url: 'http://sleepy:7433' }, { url: p.url }]), { lookup: ((name: string, _o: Any, cb: Any) => { if (name !== 'sleepy') cb(null, '127.0.0.1', 4); }) as LookupFunction, connectMs: 500 }, false);
    let done = 0;
    const slow = Array.from({ length: 5 }, () => call(n.port, '/x/p0/a').then(r => { done++; return r; }));
    expect((await call(n.port, '/x/p1/a')).status).toBe(200);
    expect(done).toBe(0);
    expect((await Promise.all(slow)).every(r => r.status === 503)).toBe(true);
  });
});

/* --------------------------------------------------------------- sockets */

function upgradeStatus(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; ms: number; ws?: WebSocket }> {
  const t0 = performance.now();
  return new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    cleanup.push(() => ws.terminate());
    ws.on('error', () => {});
    ws.once('open', () => resolve({ status: 101, ms: performance.now() - t0, ws }));
    ws.once('unexpected-response', (r, res) => { r.destroy(); resolve({ status: res.statusCode!, ms: performance.now() - t0 }); });
  });
}
/** A peer whose sockets are handed to `on`. */
async function wsPeer(on: (ws: WebSocket, req: IncomingMessage) => void, refuse?: number): Promise<{ url: string; reqs: IncomingMessage[] }> {
  const p = await peer(), wss = new WebSocketServer({ noServer: true });
  p.server.on('upgrade', (req, s, head) => {
    p.reqs.push(req);
    if (refuse) s.end(`HTTP/1.1 ${refuse} No\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    else wss.handleUpgrade(req, s, head, ws => { cleanup.push(() => ws.terminate()); on(ws, req); });
  });
  return { url: p.url, reqs: p.reqs };
}
const closed = (ws: WebSocket): Promise<[number, string]> => new Promise(r => ws.once('close', (c, why) => r([c, why.toString()])));

describe('socket proxy', () => {
  it('carries text and binary both ways, with the peer\'s token and without the browser\'s cookie', async () => {
    const p = await wsPeer(ws => { ws.send('hello'); ws.on('message', (d, bin) => ws.send(bin ? Buffer.concat([Buffer.from('>'), d as Buffer]) : `>${String(d)}`, { binary: bin })); });
    const n = await node(config([{ url: p.url }]));
    const ws = new WebSocket(`ws://127.0.0.1:${n.port}/x/p0/term/shell/s1?cols=80`, { headers: { cookie: 'deck_7433=secret', origin: 'http://x' } });
    const got: [string, boolean][] = [];
    ws.on('message', (d, bin) => got.push([String(d), bin]));
    await new Promise(r => ws.once('open', r));
    ws.send('text'); ws.send(Buffer.from('bytes'));
    await until(() => got.length === 3);
    expect(got).toEqual([['hello', false], ['>text', false], ['>bytes', true]]);
    const { headers, url } = p.reqs[0]!;
    expect(url).toBe('/ws/h/self/term/shell/s1?cols=80');
    expect([headers.authorization, headers[HOP_HEADER], headers.cookie, headers.origin]).toEqual(['Bearer peer-token', '1', undefined, undefined]);
    ws.terminate();
  });

  it('passes close codes both ways', async () => {
    const peerSide: WebSocket[] = [];
    const p = await wsPeer(ws => { peerSide.push(ws); }), n = await node(config([{ url: p.url }]));
    const a = (await upgradeStatus(n.port, '/x/p0')).ws!;
    const restarting = closed(a);
    peerSide[0]!.close(1012, 'restarting');
    expect(await restarting).toEqual([1012, 'restarting']);

    const b = (await upgradeStatus(n.port, '/x/p0')).ws!;
    const left = closed(peerSide[1]!);
    b.close(4000, 'bye');
    expect(await left).toEqual([4000, 'bye']);

    const c = (await upgradeStatus(n.port, '/x/p0')).ws!;
    const lost = closed(c);
    peerSide[2]!.terminate(); // 1006 cannot be sent
    expect((await lost)[0]).toBe(1013);

    const d = (await upgradeStatus(n.port, '/x/p0')).ws!;
    const gone = closed(peerSide[3]!);
    d.terminate();
    expect((await gone)[0]).toBe(1013);
  });

  it('refuses the browser when the peer refuses, is asleep or is unknown', async () => {
    const no = await wsPeer(() => {}, 401), missing = await wsPeer(() => {}, 404), dead = await freePort();
    const n = await node(config([{ url: no.url }, { url: missing.url }, { url: `http://127.0.0.1:${dead}` }]), {}, false);
    expect((await upgradeStatus(n.port, '/x/p0')).status).toBe(502);
    expect(status(n.peers)).toBe('unauthorized');
    expect((await upgradeStatus(n.port, '/x/p0')).status).toBe(503);
    expect(no.reqs.length).toBe(1);
    expect((await upgradeStatus(n.port, '/x/p1')).status).toBe(404);
    expect((await upgradeStatus(n.port, '/x/p2')).status).toBe(503);
    expect((await upgradeStatus(n.port, '/x/nobody')).status).toBe(404);
  });

  it('lets go of the peer when the browser gives up while connecting', async () => {
    let opened = 0;
    const p = await peer();
    p.server.on('upgrade', (_req, s) => { opened++; s.on('error', () => {}); s.once('close', () => { opened--; }); s.resume(); s.once('end', () => s.destroy()); }); // never answers
    const n = await node(config([{ url: p.url }]), { connectMs: 5000 });
    const ws = new WebSocket(`ws://127.0.0.1:${n.port}/x/p0`);
    ws.on('error', () => {});
    await until(() => opened === 1);
    ws.terminate();
    await until(() => opened === 0);
  });

  it('gives up on a peer that accepts the connection and never upgrades', async () => {
    const p = await peer();
    p.server.on('upgrade', (_req, s) => { s.on('error', () => {}); });
    const n = await node(config([{ url: p.url }]), { connectMs: 100 }, false);
    const r = await upgradeStatus(n.port, '/x/p0');
    expect([r.status, r.ms < 1000]).toEqual([503, true]);
  });

  it('stops reading from the peer while the browser does not read', async () => {
    let offered = 0, peerSide: WebSocket | undefined;
    const p = await wsPeer(ws => {
      peerSide = ws;
      const t = setInterval(() => { if (ws.readyState !== ws.OPEN) clearInterval(t); else if (offered < 100 << 20 && ws.bufferedAmount < 4 << 20) { offered += 1 << 20; ws.send(Buffer.alloc(1 << 20)); } }, 1);
      cleanup.push(() => clearInterval(t));
    });
    const n = await node(config([{ url: p.url }]));
    const ws = (await upgradeStatus(n.port, '/x/p0/term/shell/s1')).ws!;
    ws.pause();
    let last = -1;
    await until(() => { const stable = offered === last && offered > 4 << 20; last = offered; return stable; }, 8000).catch(() => {});
    await sleep(200);
    const held = offered;
    expect(held).toBeLessThan(80 << 20);
    await sleep(150);
    expect(offered).toBe(held);
    let got = 0;
    ws.on('message', d => { got += (d as Buffer).length; });
    ws.resume();
    await until(() => got > held, 8000);
    expect(peerSide!.readyState).toBe(WebSocket.OPEN);
  });

  it('holds little back, so that what a slow reader sees is not old, and stays connected meanwhile', async () => {
    let offered = 0, peerSide: WebSocket | undefined, pongs = 0;
    const p = await wsPeer(ws => {
      peerSide = ws;
      ws.on('pong', () => { pongs++; });
      const t = setInterval(() => { if (ws.readyState !== ws.OPEN) clearInterval(t); else if (ws.bufferedAmount < 64 << 10) { offered += 16 << 10; ws.send(Buffer.alloc(16 << 10)); } }, 1);
      cleanup.push(() => clearInterval(t));
    });
    const held: number[] = [], n = await node(config([{ url: p.url }]), { holdMs: 20 });
    const ws = (await upgradeStatus(n.port, '/x/p0/term/shell/s1')).ws!;
    const side = n.sides[0]!;
    ws.pause();
    for (let i = 0; i < 60; i++) { held.push(side.bufferedAmount); await sleep(10); }
    expect(Math.max(...held)).toBeGreaterThan(0);
    expect(Math.max(...held)).toBeLessThanOrEqual((256 + 64) << 10);
    expect(pongs).toBeGreaterThan(5); // the peer's own pings are not read while nothing is
    let got = 0;
    ws.on('message', d => { got += (d as Buffer).length; });
    const before = offered;
    ws.resume();
    await until(() => got > before);
    expect(peerSide!.readyState).toBe(WebSocket.OPEN);
    const after = pongs;
    await sleep(100);
    expect(pongs - after).toBeLessThan(60); // the interval ends with each pause
  });

  it('closes its sockets when it stops', async () => {
    const p = await wsPeer(() => {}), n = await node(config([{ url: p.url }]));
    const ws = (await upgradeStatus(n.port, '/x/p0')).ws!;
    const gone = closed(ws);
    n.peers.stop();
    expect((await gone)[0]).toBe(1013);
  });
});

/* ------------------------------------------------------- two whole nodes */

describe('machines that joined', () => {
  const DECOY = (): void => { throw new Error('reached for another way'); };
  /** A connection like that of a tunnel, to `port`. */
  const to = (port: number, made: Socket[] = []) => (): Socket => { const s = tcpConnect(port, '127.0.0.1'); made.push(s); return s; };
  const joined = (p: Peers, port: number, o: Partial<Parameters<Peers['attach']>[0]> = {}): (() => void) => p.attach({ id: 'mac', name: 'Mac', token: 'access-1', connect: to(port), ...o });

  it('one that is not connected is listed, refused at once, and never reached for', async () => {
    const n = await node(config([]), { lookup: DECOY as Any });
    n.peers.know({ id: 'mac', name: 'Mac', lastSeen: 5 });
    expect(n.peers.has('mac')).toBe(true);
    const r = await call(n.port, '/x/mac/a');
    expect([r.status, r.json.error, r.json.message, r.ms < 100]).toEqual([503, 'host-offline', 'Mac is not connected. It may be asleep, or the deck is not running there.', true]);
    expect((await upgradeStatus(n.port, '/x/mac')).status).toBe(503);
    await sleep(150);
    expect(n.peers.list()).toEqual([{ id: 'mac', name: 'Mac', status: 'offline', lastSeen: 5, error: 'Mac is not connected. It may be asleep, or the deck is not running there.' }]);
  });

  it('one that is connected works like any other, under the token of the connection', async () => {
    const p = await peer((q, s) => { s.end(q.url); }), n = await node(config([])), seen: HostInfo[] = [];
    n.peers.know({ id: 'mac', name: 'Mac' });
    joined(n.peers, p.port, { seen: i => seen.push(i) });
    expect((await call(n.port, '/x/mac/a?b=1')).text).toBe('/api/h/self/a?b=1'); // also before it has been asked how it is
    await until(() => status(n.peers) === 'online');
    expect(n.peers.list()[0]).toMatchObject({ id: 'mac', name: 'Mac', hostname: 'box', latencyMs: expect.any(Number), error: 'Mac calls itself "p0". Join it again.' });
    expect(p.reqs[0]!.headers).toMatchObject({ host: 'localhost', authorization: 'Bearer access-1', [HOP_HEADER]: '1', connection: 'close' });
    expect(seen[0]).toMatchObject({ hostname: 'box' });
  });

  it('one whose answers are late because the line is busy is there for as long as anything comes from it, and not any longer', async () => {
    const late = (ms: number, port: number) => (): Any => { // the line is full: whatever is asked for waits behind what is under way
      const s = new Duplex({ read() {}, write(c, _e, cb) { const go = (): void => { real.write(c, cb); }; if (s.connecting) s.once('connect', go); else go(); } }) as Any, real = tcpConnect(port, '127.0.0.1');
      Object.assign(s, { setKeepAlive: () => s, setNoDelay: () => s, setTimeout: () => s, ref: () => s, unref: () => s, connecting: true, bytesRead: 0, bytesWritten: 0 });
      real.on('data', c => s.push(c)); real.on('end', () => s.push(null)); real.on('error', () => s.destroy()); s.on('close', () => real.destroy());
      setTimeout(() => { s.connecting = false; s.emit('connect'); }, ms);
      return s;
    };
    const p = await peer(), n = await node(config([]), { connectMs: 120, probeMs: 120, downMs: 50, livelyMs: 60 });
    let heard = 5;
    joined(n.peers, p.port, { connect: late(400, p.port), heard: () => heard });
    const seen: unknown[] = [], look = setInterval(() => seen.push(status(n.peers)), 10);
    await until(() => status(n.peers) === 'online');
    seen.length = 0;
    const all = await Promise.all(Array.from({ length: 4 }, () => call(n.port, '/x/mac/a')));
    expect([all.map(r => r.status), new Set(seen)]).toEqual([[200, 200, 200, 200], new Set(['online'])]);
    heard = 10_000; // and now it really is gone
    const gone = await call(n.port, '/x/mac/a');
    clearInterval(look);
    expect([gone.status, gone.json.error, gone.ms < 400]).toEqual([503, 'host-offline', true]);
    await until(() => status(n.peers) === 'offline');
  });

  it('what is asked while the line is busy for very long is told so, and the machine is not called asleep', async () => {
    const n = await node(config([]), { connectMs: 60, probeMs: 60, downMs: 50, livelyMs: 1000, patienceMs: 300 });
    joined(n.peers, 1, { connect: () => Object.assign(new Duplex({ read() {}, write() {} }), { connecting: true, setKeepAlive() {}, setNoDelay() {}, setTimeout() {}, ref() {}, unref() {} }) as Any, heard: () => 5 });
    const r = await call(n.port, '/x/mac/a');
    expect([r.status, r.json.error, r.json.message]).toEqual([503, 'host-busy', 'Mac is busy sending something else. Try again in a moment.']);
  });

  it('carries sockets too', async () => {
    const server = createServer(), wss = new WebSocketServer({ server });
    wss.on('connection', (ws, q) => ws.on('message', d => ws.send(`${String(d)} ${q.headers.host} ${q.headers.authorization}`)));
    const port = await listen(server), n = await node(config([]));
    joined(n.peers, port);
    const ws = new WebSocket(`ws://127.0.0.1:${n.port}/x/mac/`);
    cleanup.push(() => ws.terminate());
    await new Promise(r => ws.once('open', r));
    const got = new Promise(r => ws.once('message', d => r(String(d))));
    ws.send('hello');
    expect(await got).toBe('hello localhost Bearer access-1');
  });

  it('another connection takes the place of the first, and how that one ends says nothing', async () => {
    const slow: Socket[] = [], p = await peer(), n = await node(config([]), { pollMs: 100_000, offlinePollMs: 100_000, idlePollMs: 100_000 });
    const silent = await rawPeer(() => { /* takes everything, says nothing */ });
    const drop = joined(n.peers, 0, { connect: () => { const s = tcpConnect(silent.port, '127.0.0.1'); slow.push(s); return s; } });
    const before = call(n.port, '/x/mac/a');
    await until(() => silent.heads.length === 2); // a probe and a request
    joined(n.peers, p.port, { token: 'access-2' });
    for (const s of slow) s.destroy(Object.assign(new Error('gone'), { code: 'ECONNRESET' }));
    drop(); // too late
    expect((await before).status).toBe(502);
    await until(() => status(n.peers) === 'online');
    expect((await call(n.port, '/x/mac/b')).status).toBe(200);
    expect(p.reqs.at(-1)!.headers.authorization).toBe('Bearer access-2');
  });

  it('when it goes, reads are answered at once and the rest is told that it may have arrived', async () => {
    const made: Socket[] = [], p = await peer(() => { /* never answers */ }), n = await node(config([]));
    const drop = joined(n.peers, p.port, { connect: to(p.port, made) });
    const get = call(n.port, '/x/mac/a'), post = call(n.port, '/x/mac/b', { method: 'POST', body: '{}' });
    await until(() => p.reqs.length === 2);
    drop();
    expect((await get).json.error).toBe('host-offline');
    for (const s of made) s.destroy(); // as the tunnel does
    expect((await post).json.message).toBe('Mac stopped answering. It may have received this all the same.');
    expect(n.peers.list()[0]).toMatchObject({ status: 'offline', lastSeen: expect.any(Number) });
    drop();
    await until(() => JSON.parse(readFileSync(join(dir, 'peers-seen.json'), 'utf8')).mac.lastSeen > 0);
    const again = createPeers(config([]), silentLog);
    again.know({ id: 'mac', name: 'Mac' });
    expect(again.list()[0]!.lastSeen).toBeGreaterThan(0);
  });

  it('too many connections are said, and do not make it offline', async () => {
    const p = await peer(), n = await node(config([]));
    let full = false;
    joined(n.peers, p.port, { connect: () => { const s = tcpConnect(p.port, '127.0.0.1'); if (full) setImmediate(() => s.destroy(Object.assign(new Error('full'), { code: 'EMFILE' }))); return s; } });
    await until(() => status(n.peers) === 'online');
    full = true;
    expect((await call(n.port, '/x/mac/a')).json).toEqual({ error: 'host-busy', message: 'Mac has too many connections open. Try again in a moment.' });
    await sleep(150);
    expect(status(n.peers)).toBe('online');
  });

  it('names: what it is known as here, whatever it says of itself; forgotten it is gone', async () => {
    const info = { ...INFO, id: 'mac', name: 'Default' } as HostInfo, p = await peer(undefined, (_q, s) => { s.end(JSON.stringify(info)); }), n = await node(config([{ id: 'own', name: 'Own' }]));
    const names = (): string[] => n.peers.list().map(h => h.name);
    n.peers.know({ id: 'mac', name: 'First' });
    const drop = joined(n.peers, p.port, { name: 'First' });
    await until(() => n.peers.list()[1]!.status === 'online');
    expect(names()).toEqual(['Own', 'First']);
    n.peers.know({ id: 'mac', name: 'Second' });
    await sleep(100);
    expect(names()).toEqual(['Own', 'Second']);
    Object.assign(info, { named: true, name: 'Own' });
    await sleep(150);
    expect(names()).toEqual(['Own', 'Second']); // the hub decides, and takes over what may be
    n.peers.forget('own'); // that one is in hosts.json
    n.peers.know({ id: 'own', name: 'Other' });
    expect(() => joined(n.peers, p.port, { id: 'own' })).toThrow();
    expect(names()).toEqual(['Own', 'Second']);
    n.peers.forget('mac');
    drop();
    expect([n.peers.has('mac'), names()]).toEqual([false, ['Own']]);
    expect((await call(n.port, '/x/mac/a')).json.error).toBe('unknown-host');
  });
});

describe('two nodes', () => {
  async function wholeNode(id: string, o: { token: string; peers?: PeerConfig[]; port?: number }): Promise<{ port: number; seen: string[]; peers: Peers; config: Config }> {
    const home = mkdtempSync(join(dir, `${id}-`));
    const c = config([], { hostId: id, hostName: id.toUpperCase(), token: o.token, peers: o.peers ?? [], dataDir: home, configDir: home });
    const seen: string[] = [], none = (): (() => void) => () => {};
    const router = createRouter(silentLog);
    router.on('GET', 'host', () => ({ id, name: id, status: 'online', hostname: `${id}.box` }));
    router.on('GET', 'sessions', ctx => { seen.push(`cookie:${ctx.req.headers.cookie ?? 'none'}`); return [{ sid: 's', host: id }]; });
    router.on('POST', 'sessions/:sid/send', async ctx => ({ ok: true, at: id, body: await ctx.json() }));
    const services = {
      config: c, registry: { list: () => [{ sid: 's', host: id }], onChange: none }, host: { info: () => ({ id, name: id, status: 'online' }), onChange: none },
      shells: { list: () => [], onChange: none }, update: { state: () => ({}), onChange: none }, live: {}, history: {},
    } as unknown as Services;
    const auth = createAuth(c, silentLog, { delayMs: 0 }), peers = createPeers(c, silentLog, { pollMs: 30, offlinePollMs: 30, idlePollMs: 30, connectMs: 300, probeMs: 300 }), hub = createHub(services, silentLog);
    const app = createApp({ config: c, log: silentLog, services, router, auth, peers, hub, files: createStatic({ clientDir: c.clientDir, log: silentLog }), bridge: () => {} });
    const server = createServer(app.handle);
    server.on('upgrade', app.upgrade);
    const port = await listen(server, o.port);
    peers.start();
    cleanup.push(() => { peers.stop(); app.disconnect(); app.terminate(); });
    return { port, seen, peers, config: c };
  }

  it('work as one: sign in at the hub, use the other through it', async () => {
    const aPort = await freePort(), tokens = { a: 'token-of-node-a-0123456789', b: 'token-of-node-b-0123456789' };
    const b = await wholeNode('bbb', { token: tokens.b, peers: [{ id: 'aaa', name: 'A', url: `http://127.0.0.1:${aPort}`, token: tokens.a }] });
    const a = await wholeNode('aaa', { token: tokens.a, port: aPort, peers: [{ id: 'bbb', name: 'B', url: `http://127.0.0.1:${b.port}`, token: tokens.b }] });
    const origin = `http://127.0.0.1:${a.port}`;
    const login = await call(a.port, '/api/login', { method: 'POST', body: JSON.stringify({ token: tokens.a }), headers: { origin, 'content-type': 'application/json' } });
    const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;

    await until(() => status(a.peers) === 'online' && status(b.peers) === 'online');
    const hosts = (await call(a.port, '/api/hosts', { headers: { cookie } })).json as HostInfo[];
    expect(hosts.map(h => [h.id, h.status, h.hostname])).toEqual([['aaa', 'online', undefined], ['bbb', 'online', 'bbb.box']]);

    expect((await call(a.port, '/api/h/bbb/sessions', { headers: { cookie } })).json).toEqual([{ sid: 's', host: 'bbb' }]);
    expect(b.seen).toEqual(['cookie:none']);
    const sent = await call(a.port, '/api/h/bbb/sessions/s/send', { method: 'POST', body: '{"x":1}', headers: { cookie, origin, 'content-type': 'application/json' } });
    expect(sent.json).toEqual({ ok: true, at: 'bbb', body: { x: 1 } });
    // the hub's own checks come first, whatever the peer would say
    expect((await call(a.port, '/api/h/bbb/sessions/s/send', { method: 'POST', body: '{}', headers: { cookie } })).status).toBe(403);
    expect((await call(a.port, '/api/h/bbb/sessions')).status).toBe(401);
    // the cookie is worth nothing at the other node
    expect((await call(b.port, '/api/h/bbb/sessions', { headers: { cookie } })).status).toBe(401);
    // and a node's request is never passed on a second time
    expect((await call(b.port, '/api/h/aaa/sessions', { headers: { authorization: `Bearer ${tokens.b}`, [HOP_HEADER]: '1' } })).json.error).toBe('loop');

    const ws = new WebSocket(`ws://127.0.0.1:${a.port}/ws/h/bbb`, { headers: { cookie, origin } });
    cleanup.push(() => ws.terminate());
    const got: Any[] = [];
    ws.on('message', d => got.push(JSON.parse(String(d))));
    await new Promise(r => ws.once('open', r));
    ws.send(JSON.stringify({ t: 'sub', id: '1', ch: { c: 'sessions' } }));
    await until(() => got.length === 2);
    expect(got[0]).toMatchObject({ t: 'hello', host: 'bbb' });
    expect(got[1]).toEqual({ t: 'sessions', sessions: [{ sid: 's', host: 'bbb' }] });
    expect((await upgradeStatus(a.port, '/ws/h/bbb', { cookie })).status).toBe(403);
  });
});
