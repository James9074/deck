// A hub and nodes for the tests: real sockets, real files, and a wire between them that can be cut or go silent.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, RequestListener, Server } from 'node:http';
import { connect as tcpConnect, createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Server as TcpServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import type { HostInfo } from '../../shared/types.ts';
import { createAuth } from '../../server/auth.ts';
import type { Auth } from '../../server/auth.ts';
import { createHubNodes } from '../../server/hubnodes.ts';
import type { HubNodes, HubNodesOptions } from '../../server/hubnodes.ts';
import { silentLog } from '../../server/log.ts';
import { HOP_HEADER, createPeers } from '../../server/peers.ts';
import type { PeerOptions, Peers } from '../../server/peers.ts';
import { readJson, securityHeaders, send, sendError } from '../../server/router.ts';
import type { Config } from '../../server/services.ts';
import { createUplink } from '../../server/uplink.ts';
import type { Uplink, UplinkOptions } from '../../server/uplink.ts';

export type Any = any;
export { sleep };
export async function until(f: () => unknown, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!await f()) { if (Date.now() > end) throw new Error('waited too long'); await sleep(3); }
}

const cleanup: (() => unknown)[] = [];
export const after = (f: () => unknown): void => { cleanup.push(f); };
export async function clean(): Promise<void> { for (const f of cleanup.splice(0).reverse()) await f(); }
export function folder(): string {
  const d = mkdtempSync(join(tmpdir(), 'deck-hub-'));
  after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

export async function listen(server: Server | TcpServer, port = 0): Promise<number> {
  const open = new Set<Socket>();
  server.on('connection', (s: Socket) => { open.add(s); s.on('error', () => {}); s.once('close', () => open.delete(s)); });
  await new Promise<void>((r, no) => { server.once('error', no); server.listen(port, '127.0.0.1', r); });
  after(() => { server.close(); for (const s of open) s.destroy(); });
  return (server.address() as AddressInfo).port;
}
export async function unlisten(server: Server): Promise<void> {
  await new Promise(r => { server.close(r); server.closeAllConnections(); });
}

export interface Wire { port: number; to: number; opened: number; freeze(yes: boolean): void; cut(): void }
/** Passes bytes on, to wherever `to` is when a connection comes. Those that are frozen take them in and nothing arrives, not even an end. */
export async function wire(to: number): Promise<Wire> {
  const all = new Set<Socket>(), frozen = new Set<Socket>();
  const pass = (a: Socket, b: Socket): void => { a.on('data', d => { if (!frozen.has(a)) b.write(d); }); a.on('error', () => {}); a.once('close', () => { all.delete(a); if (!frozen.delete(a)) b.destroy(); }); };
  const w: Wire = { port: 0, to, opened: 0, freeze(yes) { if (yes) for (const s of all) frozen.add(s); else frozen.clear(); }, cut() { for (const s of all) s.destroy(); } };
  w.port = await listen(createTcpServer(a => { w.opened++; const b = tcpConnect(w.to, '127.0.0.1'); all.add(a); all.add(b); pass(a, b); pass(b, a); }));
  after(() => w.cut());
  return w;
}

export const config = (dir: string, o: Partial<Config> = {}): Config => ({
  hostId: 'hub', hostName: 'Hub', bind: '127.0.0.1', port: 7433, token: 'token-of-this-one-000000', allowedHosts: ['127.0.0.1', 'localhost'], dataDir: dir, configDir: dir, claudeDir: dir,
  claudeBin: 'claude', home: dir, clientDir: join(dir, 'client'), build: { sha: 'abc1234', builtAt: 1, client: 'c', protocol: 1 }, peers: [], ...o,
});

/* ----------------------------------------------------------------------- hub */

export interface TestHub { dir: string; config: Config; port: number; peers: Peers; nodes: HubNodes; server: Server; changes: number; url: string; stop(): Promise<void> }
export async function hub(o: { dir?: string; port?: number; peers?: PeerOptions; nodes?: HubNodesOptions; hosts?: Config['peers'] } = {}): Promise<TestHub> {
  const dir = o.dir ?? folder(), c = { ...config(dir, { peers: o.hosts ?? [] }), origin: 'https://hub.example' };
  const peers = createPeers(c, silentLog, { connectMs: 1500, probeMs: 1500, downMs: 100, pollMs: 40, offlinePollMs: 30, idlePollMs: 40, ...o.peers });
  const nodes = createHubNodes(c, silentLog, peers, o.nodes);
  peers.start();
  const server = createServer((req, res) => {
    securityHeaders(res, 'api');
    const url = req.url!;
    if (url === '/api/hub/join') { readJson(req, 4096).then(b => send(req, res, 200, nodes.join(b, req.socket.remoteAddress!))).catch((e: unknown) => sendError(req, res, e, silentLog)); return; }
    const [, , id, ...rest] = url.split('/');
    peers.proxy(id!, req, res, `/api/h/self/${rest.join('/')}`);
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/uplink') nodes.upgrade(req, socket, head);
    else peers.upgrade(req.url!.split('/')[2]!, socket, '/ws/h/self', cb => wss.handleUpgrade(req, socket, head, cb));
  });
  const port = await listen(server, o.port), h: TestHub = { dir, config: c, port, peers, nodes, server, changes: 0, url: `http://127.0.0.1:${port}`, stop: async () => { peers.stop(); await nodes.stop(); await unlisten(server); } };
  nodes.onChange(() => { h.changes++; });
  after(() => { peers.stop(); return nodes.stop(); });
  return h;
}
export const status = (h: TestHub, id: string): string | undefined => h.peers.list().find(p => p.id === id)?.status;

/* ---------------------------------------------------------------------- node */

export interface TestNode { dir: string; config: Config; port: number; auth: Auth; uplink: Uplink; server: Server; info: HostInfo; settings: unknown[]; seen: IncomingMessage[]; sockets: Set<WebSocket>; write(v: unknown): void; joined(): { url: string; id: string; key: string } }
/** A node with its own little server: it lets in whom its auth lets in, and answers like a deck. */
export async function node(id: string, o: { dir?: string; on?: RequestListener; up?: UplinkOptions; start?: boolean } = {}): Promise<TestNode> {
  const dir = o.dir ?? folder(), c = config(dir, { hostId: id, hostName: `Machine ${id}`, token: 'permanent-token-of-the-node-0000' });
  const auth = createAuth(c, silentLog), seen: IncomingMessage[] = [], sockets = new Set<WebSocket>(), settings: unknown[] = [];
  const info: HostInfo = { id, name: c.hostName, status: 'online', hostname: id, platform: 'linux' };
  const server = createServer((req, res) => {
    if (!auth.identify(req)) { res.statusCode = 401; res.end('{}'); return; }
    if (req.url === '/api/h/self/host') { res.end(JSON.stringify(info)); return; }
    if (req.url === '/api/h/self/settings' && req.method === 'POST') {
      readJson<{ name: string }>(req).then(b => {
        if (b.name === 'bad') { send(req, res, 400, { error: 'invalid', message: 'Not that one.' }); return; }
        settings.push(b); info.name = b.name; info.named = true; send(req, res, 200, {});
      }).catch(() => res.destroy());
      return;
    }
    seen.push(req);
    (o.on ?? ((_q, s) => { s.end(JSON.stringify({ ok: 1 })); }))(req, res);
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const who = auth.identify(req);
    if (!who) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(ws);
      auth.onRevoked(s => { if (s === who.session) ws.close(4401); });
      ws.once('close', () => sockets.delete(ws));
      ws.on('message', (d, binary) => ws.send(d, { binary }));
    });
  });
  const port = await listen(server);
  const uplink = createUplink(c, silentLog, { port: () => port, addAccess: auth.addAccess }, { retryMs: 30, retryMaxMs: 120, steadyMs: 300, lookMs: 50, tickMs: 50, refusedMs: 60_000, ...o.up });
  after(() => uplink.stop());
  if (o.start !== false) uplink.start();
  const file = join(dir, 'hub.json');
  return {
    dir, config: c, port, auth, uplink, server, info, settings, seen, sockets,
    write(v) { if (v === null) rmSync(file, { force: true }); else writeFileSync(file, typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 }); },
    joined: () => JSON.parse(readFileSync(file, 'utf8')) as Any,
  };
}
/** Asks for a code and joins, as the launcher does. One that is known joins again. `via`: the port it goes through. */
export function enter(h: TestHub, n: TestNode, via = h.port): { url: string; id: string; key: string } {
  const j = { url: `http://127.0.0.1:${via}`, ...h.nodes.join({ code: h.nodes.invite(h.nodes.list().find(x => x.id === n.config.hostId)?.id).code, id: n.config.hostId, name: n.config.hostName }, 'test') };
  n.write(j);
  return j;
}
export async function pair(id = 'mac', o: { hub?: Parameters<typeof hub>[0]; node?: Parameters<typeof node>[1] } = {}): Promise<{ h: TestHub; n: TestNode; w: Wire }> {
  const h = await hub(o.hub), n = await node(id, o.node), w = await wire(h.port);
  enter(h, n, w.port);
  await until(() => status(h, id) === 'online' && n.uplink.state().status === 'online');
  return { h, n, w };
}

/* ------------------------------------------------------------------- browser */

export interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: Any; ms: number }
export function call(port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Reply> {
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
export async function socket(port: number, id: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${id}`);
  ws.on('error', () => {});
  after(() => ws.terminate());
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('close', () => reject(new Error('closed'))); });
  return ws;
}
export const round = (ws: WebSocket): Promise<number> => { const t0 = performance.now(); return new Promise(r => { ws.once('message', () => r(performance.now() - t0)); ws.send('ping'); }); };
/** What the hub answers to an uplink. */
export function knock(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/uplink`, { headers });
    ws.on('error', () => resolve(0));
    ws.once('unexpected-response', (_q, r) => { resolve(r.statusCode!); ws.terminate(); });
    ws.once('open', () => { resolve(101); ws.terminate(); });
  });
}
export const knocking = (j: { id: string; key: string }, o: Record<string, string> = {}): Record<string, string> => ({ authorization: `Bearer ${j.key}`, 'x-deck-node': j.id, 'x-deck-protocol': '1', 'x-deck-access': 'a'.repeat(43), ...o });
export { HOP_HEADER };
