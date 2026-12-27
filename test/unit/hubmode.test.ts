import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { HubNode } from '../../shared/types.ts';
import { createAuth } from '../../server/auth.ts';
import type { FullConfig } from '../../server/config.ts';
import type { HubNodes } from '../../server/hubnodes.ts';
import { silentLog } from '../../server/log.ts';
import { createApp } from '../../server/main.ts';
import type { App } from '../../server/main.ts';
import { createOAuth } from '../../server/oauth.ts';
import { createPeers } from '../../server/peers.ts';
import type { Peers } from '../../server/peers.ts';
import { HttpError } from '../../server/services.ts';
import { createStatic, keepAssets } from '../../server/static.ts';
import { fakeGitea } from '../fake/gitea.ts';
import type { FakeGitea } from '../fake/gitea.ts';

const TOKEN = 'a-long-enough-test-token-0123456789', NODE_TOKEN = 'token-of-the-node-0123456789', ORIGIN = 'https://claude.example';
const root = fileURLToPath(new URL('../..', import.meta.url));
let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'deck-hubmode-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: any }
interface CallOptions { headers?: Record<string, string>; body?: unknown; origin?: string }
const callAt = (port: number, method: string, path: string, o: CallOptions = {}): Promise<Reply> => new Promise((resolve, reject) => {
  const body = o.body === undefined ? undefined : JSON.stringify(o.body);
  const headers = { ...(o.origin ? { origin: o.origin } : {}), ...(body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}), ...o.headers };
  const r = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, res => {
    let text = '';
    res.on('data', d => { text += String(d); });
    res.on('end', () => { let json: any; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode!, headers: res.headers, text, json }); });
  });
  r.on('error', reject);
  r.on('upgrade', (res, s) => { s.destroy(); resolve({ status: res.statusCode!, headers: res.headers, text: '', json: undefined }); });
  r.end(body);
});
const cookieOf = (r: Reply): string => r.headers['set-cookie']![0]!.split(';')[0]!;
const listen = async (s: Server): Promise<number> => { await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); return (s.address() as AddressInfo).port; };
const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until(f: () => unknown, ms = 4000): Promise<void> {
  for (const end = Date.now() + ms; !f(); await sleep(5)) if (Date.now() > end) throw new Error('waited too long');
}

/* -------------------------------------------------------- the front door */

describe('a hub', () => {
  let server: Server, port: number, app: App, peers: Peers, node: Server, g: FakeGitea, nodeSaw: string[], did: unknown[], uplinks: IncomingMessage[], renaming: (() => Promise<void>) | undefined;
  const NODE: HubNode = { id: 'mac', name: 'Mac', joinedAt: 1, keyAt: 1, online: true };

  /** The way a browser's request arrives: from Traefik, which says what it was. */
  const web = { host: 'claude.example', 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.168.1.50', 'x-forwarded-host': 'claude.example' };
  const call = (method: string, path: string, o: CallOptions = {}): Promise<Reply> => callAt(port, method, path, { ...o, headers: { ...web, ...o.headers } });
  const signIn = async (): Promise<string> => cookieOf(await call('POST', '/api/login', { body: { token: TOKEN }, origin: ORIGIN }));
  const socket = (path: string, headers: Record<string, string> = {}): Promise<{ status: number; ws?: WebSocket }> => new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { ...web, ...headers } });
    ws.on('error', () => {});
    ws.once('open', () => resolve({ status: 101, ws }));
    ws.once('unexpected-response', (r, res) => { r.destroy(); resolve({ status: res.statusCode! }); });
  });

  async function start(o: { gitea?: boolean; hostId?: string } = {}): Promise<void> {
    nodeSaw = []; did = []; uplinks = []; renaming = undefined;
    const sockets = new WebSocketServer({ noServer: true });
    node = createServer((q, s) => {
      nodeSaw.push(`${q.method} ${q.url} ${q.headers.authorization} cookie:${q.headers.cookie ?? 'none'} for:${q.headers['x-forwarded-for'] ?? 'none'}`);
      s.setHeader('content-type', 'application/json');
      s.end(q.url === '/api/h/self/host' ? '{"id":"mac","name":"Mac"}' : '[{"sid":"s"}]');
    });
    node.on('upgrade', (q, s, head) => { sockets.handleUpgrade(q, s, head, ws => { ws.send(`node:${q.url}`); ws.on('message', d => { nodeSaw.push(`typed ${String(d)}`); }); }); });
    const nodePort = await listen(node);
    g = await fakeGitea(() => `${ORIGIN}/api/login/callback`);
    const config: FullConfig = {
      mode: 'hub', hostId: o.hostId ?? 'hub', hostName: 'Hub', bind: '0.0.0.0', port: 8080, token: TOKEN, allowedHosts: ['localhost', '127.0.0.1', 'claude.example'], dataDir: dir, configDir: dir, claudeDir: dir, claudeBin: 'claude', home: dir,
      peers: [{ id: 'mac', name: 'Mac', url: `http://127.0.0.1:${nodePort}`, token: NODE_TOKEN }], clientDir: join(dir, 'client'), build: { sha: 'abc', builtAt: 1, client: 'c1', protocol: 1 },
      origin: ORIGIN, trustedProxies: ['127.0.0.1'], ...(o.gitea === false ? {} : { gitea: { url: g.url, clientId: g.clientId, clientSecret: g.clientSecret, users: ['ada'] } }),
    };
    const nodes: HubNodes = {
      list: () => [NODE], invite(id) { if (id !== undefined) did.push(['invite', id]); return { code: 'ABCDE-FGHJK', madeAt: 1, expiresAt: 7, hub: ORIGIN }; }, cancel(code) { did.push(['cancel', code]); },
      async rename(id, name) { did.push(['rename', id, name]); await renaming?.(); }, remove(id) { did.push(['remove', id]); }, order(ids) { did.push(['order', ids]); },
      join(body, from) { did.push(['join', body, from]); if ((body as { code?: string } | null)?.code !== 'good') throw new HttpError(403, 'bad-code', 'That code is not right, or it is over.'); return { id: 'mac', key: 'k' }; },
      upgrade(q, s) { uplinks.push(q); s.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n'); }, onChange: () => () => {}, stop: async () => {},
    };
    peers = createPeers(config, silentLog);
    const auth = createAuth(config, silentLog, { delayMs: 0 });
    app = createApp({
      nodes, config, log: silentLog, auth, peers, files: createStatic({ clientDir: config.clientDir, log: silentLog }),
      ...(config.gitea ? { oauth: createOAuth({ origin: ORIGIN, port: config.port, gitea: config.gitea }, silentLog, auth) } : {}),
    });
    server = createServer(app.handle);
    server.on('upgrade', app.upgrade);
    port = await listen(server);
    peers.start();
    await peers.ready(1500);
  }
  beforeEach(async () => { await start(); });
  const end = (): void => { app.disconnect(); app.terminate(); peers.stop(); g.stop(); for (const s of [server, node]) { s.close(); s.closeAllConnections(); } };
  afterEach(end);

  it('tells a stranger how to sign in, and nothing else', async () => {
    expect((await callAt(port, 'GET', '/healthz')).json).toEqual({ ok: true, sha: 'abc' }); // Docker asks at 127.0.0.1
    expect((await call('GET', '/api/me')).json).toEqual({ authed: false, host: 'hub', hosts: [], mode: 'hub', signIn: { gitea: true, token: true }, build: { sha: 'abc', builtAt: 1, client: 'c1', protocol: 1 } });
    expect((await call('GET', '/')).status).toBe(503); // served, only not built here
    for (const p of ['/api/hosts', '/api/hub/nodes', '/api/h/mac/sessions', '/api/h/self/host', '/api/h/nobody/host', '/api/hub', '/api/hub/x']) expect([p, (await call('GET', p)).status]).toEqual([p, 401]);
    for (const [m, p] of [['POST', '/api/hub/invites'], ['DELETE', '/api/hub/invites/x'], ['POST', '/api/hub/nodes/mac'], ['DELETE', '/api/hub/nodes/mac'], ['POST', '/api/h/mac/spawn']] as const) {
      expect([p, (await call(m, p, { origin: ORIGIN, body: {} })).status]).toEqual([p, 401]);
      expect([p, (await call(m, p, { body: {} })).status]).toEqual([p, 403]);
    }
    for (const p of ['/ws/h/mac', '/ws/h/self', '/ws/h/mac/term/shell/a']) expect([p, (await socket(p, { origin: ORIGIN })).status]).toEqual([p, 401]);
    expect([did, nodeSaw.filter(s => !s.includes('/api/h/self/host'))]).toEqual([[], []]);
  });

  it('has the machines that joined and none of its own', async () => {
    const cookie = await signIn(), as = { headers: { cookie } };
    expect((await call('GET', '/api/me', as)).json).toMatchObject({ authed: true, mode: 'hub', signIn: { gitea: true, token: true }, hosts: [{ id: 'mac', name: 'Mac', self: false }] });
    expect((await call('GET', '/api/hosts', as)).json.map((h: any) => [h.id, h.status])).toEqual([['mac', 'online']]);
    for (const id of ['self', 'hub', 'nobody', 'SELF', '%73elf']) {
      const r = await call('GET', `/api/h/${id}/host`, as);
      expect([id, r.status, r.json.error]).toEqual([id, 404, 'unknown-host']);
      expect([id, (await call('POST', `/api/h/${id}/spawn`, { ...as, origin: ORIGIN, body: {} })).status]).toEqual([id, 404]);
      expect([id, (await socket(`/ws/h/${id}`, { cookie, origin: ORIGIN })).status]).toEqual([id, 404]);
      expect([id, (await socket(`/ws/h/${id}/term/shell/a`, { cookie, origin: ORIGIN })).status]).toEqual([id, 404]);
    }
  });

  it('may have the same name as one of them', async () => {
    end();
    await start({ hostId: 'mac' });
    const cookie = await signIn();
    expect((await call('GET', '/api/h/mac/sessions', { headers: { cookie } })).json).toEqual([{ sid: 's' }]);
    expect((await call('GET', '/api/me', { headers: { cookie } })).json.hosts).toEqual([{ id: 'mac', name: 'Mac', self: false }]);
  });

  it('passes requests and sockets on, without its cookie, and ends the sockets of a browser that signs out', async () => {
    const cookie = await signIn(), other = await signIn();
    expect((await call('GET', '/api/h/mac/sessions?x=1', { headers: { cookie } })).json).toEqual([{ sid: 's' }]);
    expect(nodeSaw.at(-1)).toBe(`GET /api/h/self/sessions?x=1 Bearer ${NODE_TOKEN} cookie:none for:none`);
    const ws = (await socket('/ws/h/mac', { cookie, origin: ORIGIN })).ws!, term = (await socket('/ws/h/mac/term/shell/s1?cols=99', { cookie, origin: ORIGIN })).ws!, theirs = (await socket('/ws/h/mac', { cookie: other, origin: ORIGIN })).ws!;
    term.send('ls');
    await until(() => nodeSaw.includes('typed ls'));
    const codes = Promise.all([ws, term].map(w => new Promise(r => { w.once('close', c => r(c)); })));
    expect((await call('POST', '/api/logout', { headers: { cookie }, origin: ORIGIN, body: {} })).status).toBe(200);
    expect(await codes).toEqual([4401, 4401]);
    expect(theirs.readyState).toBe(WebSocket.OPEN);
    expect((await call('GET', '/api/h/mac/sessions', { headers: { cookie } })).status).toBe(401);
  });

  it('holds its Host and Origin checks behind a proxy, and its cookie is Secure', async () => {
    const login = (origin?: string, headers: Record<string, string> = {}): Promise<Reply> => call('POST', '/api/login', { body: { token: TOKEN }, ...(origin ? { origin } : {}), headers });
    expect((await login(ORIGIN)).headers['set-cookie']![0]).toMatch(/^deck_8080=2\.[\w.-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=7776000; Secure$/);
    for (const o of [undefined, 'null', 'http://claude.example', 'https://evil.example', 'https://claude.example:444', 'https://git.example']) expect([o, (await login(o)).status]).toEqual([o, 403]);
    expect((await login(ORIGIN, { host: 'evil.example', 'x-forwarded-host': 'claude.example' })).status).toBe(421);
    expect((await login('https://evil.example', { 'x-forwarded-host': 'evil.example' })).status).toBe(403);
    const cookie = await signIn();
    expect((await call('GET', '/api/hub/nodes', { headers: { cookie, 'sec-fetch-site': 'same-site' } })).status).toBe(403); // another app of the same domain
    expect((await socket('/ws/h/mac', { cookie, origin: 'https://git.example' })).status).toBe(403);
    expect((await call('GET', '/', { headers: { host: 'localhost' } })).headers.location).toBe(`${ORIGIN}/`);
  });

  it('signs in with the token, slows down those who guess it, and tells one visitor behind the proxy from another', async () => {
    const guess = (from: string): Promise<Reply> => call('POST', '/api/login', { body: { token: 'no' }, origin: ORIGIN, headers: { 'x-forwarded-for': from } });
    for (let i = 0; i < 10; i++) expect((await guess('192.168.1.66')).status).toBe(401);
    const r = await guess('192.168.1.66');
    expect([r.status, Number(r.headers['retry-after']) > 200]).toEqual([429, true]);
    expect((await guess('192.168.1.67')).status).toBe(401);
    expect((await call('POST', '/api/login', { body: { token: TOKEN }, origin: ORIGIN, headers: { 'x-forwarded-for': '192.168.1.66' } })).status).toBe(200);
  });

  it('signs in with Gitea', async () => {
    const begun = await call('GET', '/api/login/gitea');
    expect(begun.headers['set-cookie']![0]).toMatch(/^__Host-deck_8080_signin=.*SameSite=Lax; Max-Age=600; Secure$/);
    const away = new URL(begun.headers.location!), back = new URL((await callAt(Number(away.port), 'GET', away.pathname + away.search)).headers.location!);
    expect(back.origin + back.pathname).toBe(`${ORIGIN}/api/login/callback`);
    const from = { cookie: cookieOf(begun), 'sec-fetch-site': 'same-site' }; // that is where the browser comes from
    expect((await call('HEAD', back.pathname + back.search, { headers: from })).status).toBe(405);
    expect((await call('POST', back.pathname + back.search, { headers: from, origin: ORIGIN, body: {} })).status).toBe(405);
    const r = await call('GET', back.pathname + back.search, { headers: from });
    expect([r.status, r.headers.location, r.headers['referrer-policy'], r.headers['cache-control']]).toEqual([302, `${ORIGIN}/`, 'no-referrer', 'no-store']);
    expect((await call('GET', '/api/me', { headers: { cookie: cookieOf(r) } })).json.authed).toBe(true);

    g.login = 'mallory';
    const again = await call('GET', '/api/login/gitea'), there = new URL(again.headers.location!), home = new URL((await callAt(Number(there.port), 'GET', there.pathname + there.search)).headers.location!);
    const no = await call('GET', home.pathname + home.search, { headers: { cookie: cookieOf(again) } });
    expect([no.headers.location, no.headers['set-cookie']!.some(c => c.startsWith('deck_8080='))]).toEqual([`${ORIGIN}/#signin=denied`, false]);
  });

  it('does not offer Gitea when it is not set up', async () => {
    end();
    await start({ gitea: false });
    expect((await call('GET', '/api/me')).json.signIn).toEqual({ gitea: false, token: true });
    for (const p of ['/api/login/gitea', '/api/login/callback']) expect((await call('GET', p)).status).toBe(401);
    await signIn();
  });

  it('lists, invites, renames and removes machines, for someone who is signed in', async () => {
    const cookie = await signIn(), headers = { cookie }, post = (method: string, path: string, body?: unknown): Promise<Reply> => call(method, path, { headers, origin: ORIGIN, ...(body === undefined ? {} : { body }) });
    expect((await call('GET', '/api/hub/nodes', { headers })).json).toEqual([NODE]);
    expect((await post('POST', '/api/hub/invites', {})).json).toEqual({ code: 'ABCDE-FGHJK', madeAt: 1, expiresAt: 7, hub: ORIGIN });
    expect((await post('POST', '/api/hub/invites')).status).toBe(200);
    expect((await post('POST', '/api/hub/invites', { id: 7 })).status).toBe(400);
    expect((await post('POST', '/api/hub/invites', { id: 'mac' })).status).toBe(200); // to join again
    expect(did.splice(0)).toEqual([['invite', 'mac']]);
    expect((await post('DELETE', '/api/hub/invites/ABCDE-FGHJK')).json).toEqual({ ok: true });
    expect((await post('POST', '/api/hub/nodes/mac', { name: ' Mac mini ' })).json).toEqual({ ok: true });
    expect((await post('DELETE', '/api/hub/nodes/m%61c')).json).toEqual({ ok: true });
    expect((await post('POST', '/api/hub/nodes', { order: ['desktop', 'mac'] })).json).toEqual([NODE]);
    expect(did.splice(3)).toEqual([['order', ['desktop', 'mac']]]);
    for (const body of [null, [], {}, { order: 'mac' }, { order: [7] }, { order: ['mac', null] }]) expect((await post('POST', '/api/hub/nodes', body)).status).toBe(400);
    expect(did).toEqual([['cancel', 'ABCDE-FGHJK'], ['rename', 'mac', 'Mac mini'], ['remove', 'mac']]);
    for (const body of [null, [], {}, { name: '' }, { name: '  ' }, { name: 7 }]) expect((await post('POST', '/api/hub/nodes/mac', body)).status).toBe(400);
    for (const [m, p] of [['DELETE', '/api/hub/nodes'], ['PUT', '/api/hub/nodes/mac'], ['GET', '/api/hub/nodes/mac'], ['GET', '/api/hub/invites'], ['POST', '/api/hub/invites/x']] as const) expect([m, p, (await post(m, p, m === 'GET' ? undefined : {})).status]).toEqual([m, p, 405]);
    for (const p of ['/api/hub', '/api/hub/', '/api/hub/other', '/api/hub/nodes/a/b']) expect([p, (await call('GET', p, { headers })).status]).toEqual([p, 404]);
    expect((await call('DELETE', '/api/hub/nodes/mac', { headers })).status).toBe(403); // no Origin
    expect((await call('DELETE', '/api/hub/nodes/mac', { headers, origin: 'https://git.example' })).status).toBe(403);
    expect(did).toHaveLength(3);
    renaming = async () => { throw new HttpError(503, 'host-offline', 'Mac does not answer.'); };
    expect((await post('POST', '/api/hub/nodes/mac', { name: 'x' })).json).toEqual({ error: 'host-offline', message: 'Mac does not answer.' });
  });

  it('lets a machine join with a code, from no browser but its own', async () => {
    const join = (body: unknown, o: CallOptions = {}): Promise<Reply> => call('POST', '/api/hub/join', { body, ...o });
    expect((await join({ code: 'good', id: 'mac', name: 'Mac' })).json).toEqual({ id: 'mac', key: 'k' });
    expect(did).toEqual([['join', { code: 'good', id: 'mac', name: 'Mac' }, '192.168.1.50']]);
    expect((await join({ code: 'bad' })).json).toEqual({ error: 'bad-code', message: 'That code is not right, or it is over.' });
    expect((await join({ code: 'good' }, { origin: ORIGIN })).status).toBe(200);
    const before = did.length;
    for (const origin of ['https://evil.example', 'null', 'http://claude.example']) expect((await join({ code: 'good' }, { origin })).status).toBe(403);
    expect((await join({ code: 'good' }, { headers: { host: 'evil.example' } })).status).toBe(421);
    expect((await join({ code: 'x'.repeat(5000) })).status).toBe(413);
    expect((await call('GET', '/api/hub/join')).status).toBe(405);
    expect(did.length).toBe(before);
  });

  it('gives the uplink to whoever deals with it, whose key is no wrong token', async () => {
    const up = (headers: Record<string, string> = {}): Promise<{ status: number }> => socket('/uplink', { authorization: 'Bearer node-key', 'x-deck-node': 'mac', ...headers });
    for (let i = 0; i < 70; i++) expect((await up()).status).toBe(426);
    expect(uplinks).toHaveLength(70);
    expect(uplinks[0]!.headers).toMatchObject({ authorization: 'Bearer node-key', 'x-deck-node': 'mac' });
    expect((await call('GET', '/api/hub/nodes', { headers: { authorization: 'Bearer nope' } })).status).toBe(401); // and not 429
    expect((await up({ host: 'evil.example' })).status).toBe(421);
    expect((await call('GET', '/uplink')).status).toBe(426);
    expect((await socket('/uplink/x', { authorization: `Bearer ${TOKEN}` })).status).toBe(404);
    app.disconnect();
    expect((await up()).status).toBe(503);
    expect(uplinks).toHaveLength(70);
  });

  it('answers a program with the token, and is never a step on the way to somewhere else', async () => {
    const authorization = `Bearer ${TOKEN}`;
    expect((await call('GET', '/api/h/mac/sessions', { headers: { authorization } })).status).toBe(200);
    expect((await call('GET', '/api/h/mac/sessions', { headers: { authorization, 'x-deck-hop': '1' } })).json.error).toBe('loop');
    expect((await call('POST', '/api/h/mac/spawn', { headers: { authorization }, body: {} })).status).toBe(200);
  });
});

/* ------------------------------------------------- what a new image keeps */

describe('client files of older images', () => {
  it('stay for tabs that have not been refreshed, for two weeks', async () => {
    const client = join(dir, 'client'), releases = join(dir, 'data/releases'), pool = join(releases, '_assets/dist/client/assets');
    const put = (names: string[]): void => { rmSync(client, { recursive: true, force: true }); mkdirSync(join(client, 'assets'), { recursive: true }); for (const n of names) writeFileSync(join(client, 'assets', n), n); writeFileSync(join(client, 'index.html'), '<title>x</title>'); };
    put(['index-1.js', 'index-1.js.map', 'shared-1.css']);
    await keepAssets(client, releases, silentLog);
    put(['index-2.js', 'shared-1.css']);
    const ago = Date.now() / 1000 - 15 * 86_400;
    for (const n of ['index-1.js', 'shared-1.css']) utimesSync(join(pool, n), ago, ago);
    writeFileSync(join(pool, 'index-0.js'), 'x');
    await keepAssets(client, releases, silentLog);
    expect(readdirSync(pool).sort()).toEqual(['index-0.js', 'index-2.js', 'shared-1.css']); // index-1.js was last used two weeks ago, shared-1.css is in use

    put(['index-3.js']);
    const files = createStatic({ clientDir: client, releasesDir: releases, log: silentLog }), server = createServer((q, s) => { void files.handle(q, s, q.url!); }), port = await listen(server);
    expect((await callAt(port, 'GET', '/assets/index-2.js')).text).toBe('index-2.js');
    expect((await callAt(port, 'GET', '/assets/index-1.js')).status).toBe(404);
    server.close();
    await keepAssets(join(dir, 'nothing'), releases, silentLog);
  });
});

/* ---------------------------------------------------- the process itself */

const children = new Set<ChildProcess>();
afterEach(() => { for (const c of children) c.kill('SIGKILL'); children.clear(); });
interface Booted { port: number; exit: Promise<number | null>; kill(): void; out(): string }
/** Starts `args` with nothing of this machine's. */
async function boot(args: string[], env: Record<string, string>, o: { cwd?: string; port?: number } = {}): Promise<Booted> {
  const s = createServer(), port = o.port ?? await listen(s);
  if (!o.port) await new Promise(r => s.close(r));
  let out = '';
  const child = spawn(process.execPath, args, { cwd: o.cwd ?? dir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: join(dir, 'home'), DECK_PORT: String(port), DECK_TOKEN: TOKEN, ...env } });
  children.add(child);
  for (const x of [child.stdout!, child.stderr!]) x.on('data', d => { out += String(d); });
  const exit = new Promise<number | null>(r => { child.once('exit', r); });
  for (const end = Date.now() + 15_000; ; await sleep(50)) {
    if (await callAt(port, 'GET', '/healthz').then(r => r.status === 200, () => false)) return { port, exit, kill() { child.kill('SIGTERM'); }, out: () => out };
    if (child.exitCode !== null || Date.now() > end) throw new Error(`did not come up (exit ${child.exitCode}): ${out}`);
  }
}
const HUB_ENV = (): Record<string, string> => ({ DECK_MODE: 'hub', DECK_DATA: join(dir, 'data'), DECK_CONFIG: join(dir, 'data/config') });
const troubles = (out: string): string[] => out.split('\n').filter(l => /warn|error/i.test(l) && !l.includes('uplink refused'));

describe('the hub process', () => {
  async function works(port: number): Promise<void> {
    const origin = `http://127.0.0.1:${port}`;
    expect((await callAt(port, 'GET', '/api/me')).json).toMatchObject({ authed: false, host: 'hub', hosts: [], mode: 'hub', signIn: { gitea: false, token: true } });
    const cookie = cookieOf(await callAt(port, 'POST', '/api/login', { body: { token: TOKEN }, origin }));
    expect((await callAt(port, 'GET', '/api/hosts', { headers: { cookie } })).json).toEqual([]);
    expect((await callAt(port, 'GET', '/api/hub/nodes', { headers: { cookie } })).json).toEqual([]);
    expect((await callAt(port, 'GET', '/api/h/self/host', { headers: { cookie } })).status).toBe(404);
    expect((await callAt(port, 'POST', '/api/hub/invites', { headers: { cookie }, origin, body: {} })).json.code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    const up = await callAt(port, 'GET', '/uplink', { headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'c21va2Utc21va2Utc21vaw==', authorization: 'Bearer made-up', 'x-deck-node': 'x', 'x-deck-protocol': '1', 'x-deck-access': 'y'.repeat(43) } });
    expect(up.status).toBe(401);
  }

  it('runs from a tree that has nothing of sessions, shells, files, media, settings and updates in it', async () => {
    const keep = ['main.ts', 'auth.ts', 'build.ts', 'config.ts', 'heap.ts', 'hub.ts', 'hubnodes.ts', 'log.ts', 'move/hub.ts', 'oauth.ts', 'peers.ts', 'router.ts', 'services.ts', 'static.ts', 'tunnel.ts'];
    mkdirSync(join(dir, 'app/server/move'), { recursive: true });
    for (const f of keep) cpSync(join(root, 'server', f), join(dir, 'app/server', f));
    cpSync(join(root, 'shared'), join(dir, 'app/shared'), { recursive: true });
    writeFileSync(join(dir, 'app/package.json'), '{"type":"module"}');
    mkdirSync(join(dir, 'app/node_modules'));
    symlinkSync(join(root, 'node_modules/ws'), join(dir, 'app/node_modules/ws'));
    const hub = await boot(['--import', pathToFileURL(join(root, 'node_modules/tsx/dist/loader.mjs')).href, join(dir, 'app/server/main.ts')], HUB_ENV());
    await works(hub.port);
    hub.kill();
    expect([await hub.exit, troubles(hub.out())]).toEqual([0, []]);
  }, 30_000);

  /** What the image holds. */
  async function image(): Promise<string> {
    const app = join(dir, 'app'), sha = 'a'.repeat(40);
    await build({ absWorkingDir: root, entryPoints: [{ in: 'server/main.ts', out: 'main' }], outdir: join(app, 'dist/server'), bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', logLevel: 'silent' });
    writeFileSync(join(app, 'package.json'), '{"type":"module"}');
    mkdirSync(join(app, 'node_modules'));
    cpSync(join(root, 'node_modules/ws'), join(app, 'node_modules/ws'), { recursive: true });
    mkdirSync(join(app, 'dist/client/assets'), { recursive: true });
    writeFileSync(join(app, 'dist/client/assets/a.js'), '1');
    writeFileSync(join(app, 'dist/client/index.html'), '<head><meta name="deck-build" content="c0ffee"><script type="module" src="/assets/a.js"></script></head>');
    writeFileSync(join(app, 'dist/build.json'), JSON.stringify({ sha, builtAt: 1, client: 'c0ffee', protocol: 1 }));
    return app;
  }

  it('runs from the bundle with ws as its only package: no node-pty, no sharp', async () => {
    const app = await image(), hub = await boot([join(app, 'dist/server/main.js')], HUB_ENV());
    await works(hub.port);
    hub.kill();
    expect([await hub.exit, troubles(hub.out())]).toEqual([0, []]);
    expect(hub.out()).toContain('as a hub');
    expect(existsSync(join(dir, 'home/.claude'))).toBe(false);
    expect(readdirSync(join(dir, 'data')).filter(n => /ptyd|host-id|update|uploads|cache/.test(n))).toEqual([]);
  }, 30_000);

  it('is tried out before it becomes an image, and refused when it is not a hub or lets someone in', async () => {
    const app = await image(), main = join(app, 'dist/server/main.js'), good = readFileSync(main, 'utf8');
    const smoke = (...more: string[]): Promise<{ code: number | null; said: string }> => new Promise(resolve => {
      const p = spawn(process.execPath, [join(root, 'scripts/smoke.mjs'), '--hub', '--release', app, ...more], { env: { PATH: process.env.PATH, HOME: '/home/someone', DECK_TOKEN: 'the-real-token', DECK_SMOKE_BOOT_MS: '8000' } });
      let said = '';
      for (const o of [p.stdout, p.stderr]) o.on('data', d => { said += String(d); });
      p.once('close', code => resolve({ code, said }));
    });
    expect(await smoke('--sha', 'a'.repeat(40))).toEqual({ code: 0, said: `smoke ok ${'a'.repeat(40)} client c0ffee hub\n` });
    expect((await smoke('--sha', 'b'.repeat(40))).said).toContain('expected bbb');
    for (const [from, to, why] of [
      ['', 'delete process.env.DECK_MODE;', /does not look like a hub's/], // a node
      ['const who = auth.identify(req);\n    if (!read)', 'const who = { via: "bearer" };\n    if (!read)', /answered 200 without a sign-in/],
      ['if (side?.oauth && (', 'if (false && (', /login\/gitea answered 401/],
    ] as const) {
      expect(good).toContain(from);
      writeFileSync(main, good.replace(from, to));
      const r = await smoke();
      expect([from, r.code, r.said]).toEqual([from, 1, expect.stringMatching(why)]);
    }
  }, 60_000);

  it('says what is wrong with its configuration and stops', async () => {
    const run = spawn(process.execPath, ['--import', 'tsx', 'server/main.ts'], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: dir, DECK_MODE: 'hub', DECK_GITEA_URL: 'https://git.example', DECK_GITEA_CLIENT_SECRET: 'sekrit-sekrit', DECK_PORT: '0' } });
    children.add(run);
    let said = '';
    run.stderr.on('data', d => { said += String(d); });
    expect(await new Promise(r => { run.once('exit', r); })).toBe(78);
    expect(said).toContain('also needs DECK_GITEA_CLIENT_ID, DECK_USERS');
    expect(said).not.toContain('sekrit');
  });
});

describe('a hub and a node', () => {
  it('a machine joins, is used through the hub, comes back by itself, and leaves', async () => {
    const main = ['--import', 'tsx', 'server/main.ts'], bin = join(dir, 'claude'), nodeConfig = join(dir, 'node/config');
    writeFileSync(bin, '#!/bin/sh\ncase "$1" in agents) echo "[]";; esac\n', { mode: 0o755 });
    const nodeEnv = {
      DECK_DATA: join(dir, 'node/data'), DECK_CONFIG: nodeConfig, DECK_CLAUDE_DIR: join(dir, 'node/claude'), DECK_CLAUDE_BIN: bin, DECK_PTYD: join(dir, 'no-ptyd'), DECK_USERENV: 'off',
      DECK_UPDATE: 'off', DECK_HOST_ID: 'mac', DECK_TOKEN: NODE_TOKEN,
    };
    const hub = await boot(main, HUB_ENV(), { cwd: root }), node = await boot(main, nodeEnv, { cwd: root });
    const origin = `http://127.0.0.1:${hub.port}`, cookie = cookieOf(await callAt(hub.port, 'POST', '/api/login', { body: { token: TOKEN }, origin })), headers = { cookie };
    const ask = (method: string, path: string, body?: unknown): Promise<Reply> => callAt(hub.port, method, path, { headers, ...(method === 'GET' ? {} : { origin, body }) });
    const online = async (want: boolean): Promise<void> => { for (const end = Date.now() + 15_000; (await ask('GET', '/api/hub/nodes')).json[0]?.online !== want; await sleep(50)) if (Date.now() > end) throw new Error(`not ${want ? 'on' : 'off'}line: ${hub.out()} ${node.out()}`); };
    const socket = (path: string): Promise<{ ws: WebSocket; first: Promise<any>; closed: Promise<number> }> => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}${path}`, { headers: { cookie, origin } }), first = new Promise<any>(r => { ws.once('message', d => r(JSON.parse(String(d)))); }), closed = new Promise<number>(r => { ws.once('close', c => r(c)); });
      ws.once('error', reject);
      ws.once('open', () => resolve({ ws, first, closed }));
    });

    const { code } = (await ask('POST', '/api/hub/invites', {})).json;
    const joined = await callAt(hub.port, 'POST', '/api/hub/join', { body: { code, id: 'mac', name: 'Mac' } });
    expect(joined.json).toEqual({ id: 'mac', key: expect.any(String) });
    expect((await callAt(hub.port, 'POST', '/api/hub/join', { body: { code, id: 'other', name: 'Other' } })).status).toBe(403); // good once
    writeFileSync(join(nodeConfig, 'hub.json'), JSON.stringify({ url: origin, ...joined.json }), { mode: 0o600 });
    await online(true);

    expect((await ask('GET', '/api/me')).json.hosts).toEqual([{ id: 'mac', name: expect.any(String), self: false }]);
    expect((await ask('GET', '/api/h/mac/host')).json.id).toBe('mac');
    expect((await ask('GET', '/api/h/mac/sessions')).status).toBe(200);
    const a = await socket('/ws/h/mac');
    expect(await a.first).toMatchObject({ t: 'hello', host: 'mac' });

    expect((await ask('POST', '/api/hub/nodes/mac', { name: 'Kitchen' })).json).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(join(nodeConfig, 'settings.json'), 'utf8'))).toEqual({ name: 'Kitchen' }); // the machine's own settings keep it
    expect((await ask('GET', '/api/hub/nodes')).json[0]).toMatchObject({ id: 'mac', name: 'Kitchen', online: true });

    // Another sign-in token at the node is none of the hub's business.
    const there = `http://127.0.0.1:${node.port}`, own = cookieOf(await callAt(node.port, 'POST', '/api/login', { body: { token: NODE_TOKEN }, origin: there }));
    expect((await callAt(node.port, 'GET', '/api/me', { headers: { cookie: own } })).json).toMatchObject({ authed: true, hosts: [{ id: 'mac', self: true }] });

    node.kill();
    expect([await a.closed, await node.exit]).toEqual([1012, 0]);
    await online(false);
    expect((await ask('GET', '/api/h/mac/host')).json.error).toBe('host-offline');
    const again = await boot(main, nodeEnv, { cwd: root, port: node.port });
    await online(true);
    const b = await socket('/ws/h/mac');
    expect(await b.first).toMatchObject({ t: 'hello', host: 'mac' });

    expect((await ask('POST', '/api/logout', {})).status).toBe(200);
    expect(await b.closed).toBe(4401);
    expect((await callAt(hub.port, 'GET', '/api/h/mac/host', { headers })).status).toBe(401);

    headers.cookie = cookieOf(await callAt(hub.port, 'POST', '/api/login', { body: { token: TOKEN }, origin }));
    expect((await ask('DELETE', '/api/hub/nodes/mac')).json).toEqual({ ok: true });
    expect((await ask('GET', '/api/hub/nodes')).json).toEqual([]);
    expect((await ask('GET', '/api/h/mac/host')).status).toBe(404);
    for (const end = Date.now() + 10_000; !again.out().includes('does not know this server'); await sleep(50)) if (Date.now() > end) throw new Error(again.out());
    expect((await callAt(node.port, 'GET', '/api/h/self/sessions', { headers: { cookie: own } })).status).toBe(200); // its own page works on

    again.kill(); hub.kill();
    expect([await again.exit, await hub.exit]).toEqual([0, 0]);
    for (const secret of [TOKEN, NODE_TOKEN, joined.json.key, code]) for (const p of [hub, node, again]) expect(p.out()).not.toContain(secret);
  }, 90_000);
});
