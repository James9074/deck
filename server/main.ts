// Boot: configuration, services, HTTP server, upgrade routing, shutdown.
//
// A hub (docs/hub.md) has none of what runs sessions, shells and files. Those modules, and the ones only a hub needs, are loaded when they
// are needed and never from the top of this file.

import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Marks } from './claude/archive.ts';
import type { Quicks } from './claude/quick.ts';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import type { Voice } from './voice.ts';
import type { moveApi, Mover } from './move/hub.ts';
import type { WebSocket } from 'ws';
import type { LiveState, Me, UpdateState } from '../shared/types.ts';
import { createAuth } from './auth.ts';
import type { Auth, Identity } from './auth.ts';
import { ConfigError, listenAddresses, loadConfig, normalizeName } from './config.ts';
import type { FullConfig } from './config.ts';
import { smallDumps, watchHeap } from './heap.ts';
import { createHeartbeat, createHub } from './hub.ts';
import type { Hub } from './hub.ts';
import type { HubNodes } from './hubnodes.ts';
import { createLog, guardStdio, toStdio } from './log.ts';
import type { OAuth } from './oauth.ts';
import { HOP_HEADER, createPeers } from './peers.ts';
import type { Peers } from './peers.ts';
import type { SettingsHooks } from './settings.ts';
import type { Once } from './once.ts';
import { createRouter, readJson, refuseUpgrade, securityHeaders, send, sendError } from './router.ts';
import type { RouterCore } from './router.ts';
import { HttpError } from './services.ts';
import type {
  Config, FilesService, HistoryService, LiveService, Log, MediaService, RegistryService, Router, Services, ShellService, SpawnService, TermHandle,
  UpdateService, UploadService,
} from './services.ts';
import { createStatic, keepAssets } from './static.ts';
import type { StaticFiles } from './static.ts';
import type { Uplink } from './uplink.ts';

/* --------------------------------------------------------------------- app */

export type BridgeTerminal = (ws: WebSocket, handle: Promise<TermHandle>) => unknown;

export interface NodeParts { services: Services; router: RouterCore; hub: Hub; bridge: BridgeTerminal }
export interface HubParts { nodes: HubNodes; oauth?: OAuth; move?: { mover: Mover; api: typeof moveApi } }
export type AppDeps = (NodeParts | HubParts) & { voice?: Voice; config: Config & Partial<Pick<FullConfig, 'origin'>>; log: Log; auth: Auth; peers: Peers; files: StaticFiles };
export interface App {
  handle(req: IncomingMessage, res: ServerResponse): void;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** What a restart would cut off, here or at another host: a message being sent, a file being uploaded, a session being started. */
  busy(): string | false;
  /** Take nothing more of that kind, and resolve when what there is has been answered, or after `ms`. */
  drain(ms: number): Promise<void>;
  /** Ask every socket to come back (1012) and take no more. */
  disconnect(): void;
  /** Cut the sockets that have not answered that. */
  terminate(): void;
}

const HUB_PATH = /^\/api\/hub\/(nodes|invites)(?:\/([^/]+))?\/?$/;
const WS_PATH = /^\/ws\/h\/([^/]+)(?:\/term\/(attach|shell)\/([^/]+))?\/?$/;
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SIGNED_OUT = 4401;
const CLOSE_MS = 500; // how long a socket may take over its goodbye

/** What a request that changes something is doing, in words for "waiting because ...". */
function doing(rest: string): string {
  if (/^sessions\/[^/]+\/(send|answer)\/?$/.test(rest)) return 'a message is being sent';
  if (/^uploads(?:\/|$)/.test(rest)) return 'a file is being uploaded';
  if (/^spawn\/?$/.test(rest)) return 'a session is being started';
  return 'something is still being done';
}

export function createApp(d: AppDeps): App {
  const { config, log, auth, peers } = d, local = 'services' in d ? d : undefined, side = 'nodes' in d ? d : undefined;
  const jsonSockets = new WebSocketServer({
    noServer: true, maxPayload: 256 * 1024, clientTracking: false,
    perMessageDeflate: { threshold: 2048, serverNoContextTakeover: true, clientNoContextTakeover: true, concurrencyLimit: 4, zlibDeflateOptions: { level: 3 } },
  });
  const termSockets = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, clientTracking: false, perMessageDeflate: false });
  const heartbeat = createHeartbeat();
  const open = new Map<WebSocket, Identity>(); // so that signing out ends a session's sockets too
  const writing = new Map<ServerResponse, string>();
  let closing = false, whenDone: (() => void) | undefined;

  auth.onRevoked(session => { for (const [ws, who] of open) if (who.session === session) cutOff(ws); });
  // Another deck's sockets have no session. Its token does not count any more. The hub's has nothing to do with it.
  auth.onReplaced(keep => { for (const [ws, who] of open) if (!who.hub && (who.session === undefined || who.session !== keep)) cutOff(ws); });

  /** A socket goes on delivering until the other side answers the close, which it need not do. So it is not listened to from here on. */
  function cutOff(ws: WebSocket): void {
    ws.removeAllListeners('message');
    ws.close(SIGNED_OUT, 'signed out');
    const t = setTimeout(() => ws.terminate(), CLOSE_MS);
    t.unref();
    ws.once('close', () => clearTimeout(t));
  }

  /** Counts as being done until the answer is out and the work has ended, whichever is later. */
  function hold(res: ServerResponse, what: string, work: Promise<void> = Promise.resolve()): void {
    writing.set(res, what);
    const over = new Promise<void>(r => { if (res.closed) r(); else res.once('close', () => r()); });
    void Promise.allSettled([work, over]).then(() => { writing.delete(res); if (!writing.size) whenDone?.(); });
  }

  const urlOf = (req: IncomingMessage): URL => {
    const raw = req.url ?? '/';
    if (!raw.startsWith('/')) throw new HttpError(400, 'bad-request', 'The address is not valid.');
    try { return new URL(`http://deck.invalid${raw}`); } catch { throw new HttpError(400, 'bad-request', 'The address is not valid.'); }
  };
  const decode = (s: string): string => { try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'bad-request', 'The address is not valid.'); } };
  const isSelf = (id: string): boolean => !!local && (id === config.hostId || id === 'self' || (config.hostWas?.includes(id) ?? false));
  const requireOrigin = (req: IncomingMessage, who: Identity | null): void => {
    if (!auth.originExempt(req, who) && !auth.sameOrigin(req)) throw new HttpError(403, 'bad-origin', 'This request did not come from the deck itself.');
  };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname, read = req.method === 'GET' || req.method === 'HEAD';
    if (!read && req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'DELETE') throw new HttpError(405, 'method-not-allowed', 'That is not possible here.');
    const only = (method: 'GET' | 'POST' | 'DELETE'): void => {
      if (method === 'GET' ? read : req.method === method) return;
      res.setHeader('Allow', method);
      throw new HttpError(405, 'method-not-allowed', 'That is not possible here.');
    };
    // Cut off a moment later it might be done all the same, and then be asked for again.
    if (closing && !read) throw new HttpError(503, 'restarting', 'The deck is restarting. Try again in a moment.');

    if (path === '/api/login') {
      only('POST');
      requireOrigin(req, null);
      const body = await readJson<{ token?: unknown } | null>(req, 4096);
      send(req, res, 200, { ok: true }, { 'Set-Cookie': await auth.login(req, body?.token) });
      return;
    }

    if (side?.oauth && (path === '/api/login/gitea' || path === '/api/login/callback')) {
      only('GET');
      if (req.method === 'HEAD') throw new HttpError(405, 'method-not-allowed', 'That is not possible here.'); // it signs nobody in
      if (path === '/api/login/gitea') side.oauth.begin(req, res); else await side.oauth.finish(req, res, url);
      return;
    }
    if (side && path === '/api/hub/join') {
      only('POST');
      if (req.headers.origin !== undefined) requireOrigin(req, null); // the launcher sends none, and nothing but the code counts
      send(req, res, 200, side.nodes.join(await readJson(req, 4096), auth.from(req)));
      return;
    }

    const who = auth.identify(req);
    if (!read) requireOrigin(req, who);

    if (path === '/api/me') {
      only('GET');
      const fresh = who && auth.renew(req, who);
      const here = local ? [{ id: config.hostId, name: config.hostName, self: true, ...(config.hostWas?.length ? { was: config.hostWas } : {}) }] : [];
      const me: Me = {
        authed: !!who, host: config.hostId, build: config.build,
        hosts: who ? [...here, ...peers.list().map(p => ({ id: p.id, name: p.name, self: false }))] : [],
        ...(who && d.voice ? { voice: true as const } : {}),
        ...(side ? { mode: 'hub', signIn: { gitea: !!side.oauth, token: true } } : {}),
      };
      send(req, res, 200, me, fresh ? { 'Set-Cookie': fresh } : {});
      return;
    }

    if (!who) throw new HttpError(401, 'unauthorized', 'Sign in first.');
    // To a browser, a page on another port of this machine is the same site, and its requests carry the cookie.
    if (who.via === 'cookie' && /^(same|cross)-site$/.test(String(req.headers['sec-fetch-site'] ?? ''))) throw new HttpError(403, 'bad-origin', 'This request did not come from the deck itself.');

    if (path === '/api/logout') {
      only('POST');
      send(req, res, 200, { ok: true }, { 'Set-Cookie': auth.logout(req, who) });
      return;
    }
    if (path === '/api/hosts') {
      only('GET');
      await peers.ready(1500); // only right after the start
      send(req, res, 200, [...(local ? [local.services.host.info()] : []), ...peers.list()]);
      return;
    }
    const mv = side?.move && /^\/api\/move(?:\/(.*?))?\/?$/.exec(path);
    if (mv) {
      if (!read) only('POST');
      send(req, res, 200, await side!.move!.api(side!.move!.mover, read ? 'GET' : 'POST', mv[1] ?? '', () => readJson<Record<string, unknown>>(req)));
      return;
    }
    const h = side && HUB_PATH.exec(path);
    if (h) {
      await hubApi(side.nodes, req, res, h[1] as 'nodes' | 'invites', h[2] === undefined ? undefined : decode(h[2]), only);
      return;
    }

    const m = /^\/api\/h\/([^/]+)\/(.*)$/.exec(path);
    if (!m) throw new HttpError(404, 'not-found', 'There is nothing here.');
    const host = decode(m[1]!), rest = m[2]!;
    const counts = !read && !/^(?:update|restart)\/?$/.test(rest); // neither can wait for the request that asked for it
    if (local && isSelf(host)) {
      const work = local.router.dispatch(req, res, url, rest, { host: config.hostId });
      if (counts) hold(res, doing(rest), work);
      await work;
      return;
    }
    if (!peers.has(host)) throw new HttpError(404, 'unknown-host', 'There is no such host.');
    if (req.headers[HOP_HEADER] || who.hub) throw new HttpError(508, 'loop', 'Hosts may only be reached through one other host.');
    if (counts) hold(res, doing(rest));
    peers.proxy(host, req, res, `/api/h/self/${rest}${url.search}`);
  }

  async function hubApi(nodes: HubNodes, req: IncomingMessage, res: ServerResponse, what: 'nodes' | 'invites', id: string | undefined, only: (method: 'GET' | 'POST' | 'DELETE') => void): Promise<void> {
    let body: unknown = { ok: true };
    if (id === undefined) {
      if (what === 'nodes' && req.method === 'POST') {
        const order = (await readJson<{ order?: unknown } | null>(req, 4096))?.order;
        if (!Array.isArray(order) || !order.every(x => typeof x === 'string')) throw new HttpError(400, 'bad-request', 'That is not an order.');
        nodes.order(order);
      } else only(what === 'nodes' ? 'GET' : 'POST');
      if (what === 'nodes') body = nodes.list(); else {
        const again = (await readJson<{ id?: unknown } | null>(req, 4096))?.id;
        if (again !== undefined && typeof again !== 'string') throw new HttpError(400, 'bad-request', 'That is not a server.');
        body = nodes.invite(again);
      }
    } else if (what === 'nodes' && req.method === 'POST') {
      const name = (await readJson<{ name?: unknown } | null>(req, 4096))?.name;
      if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'bad-request', 'Give it a name.');
      await nodes.rename(id, name.trim());
    } else {
      only('DELETE');
      if (what === 'nodes') nodes.remove(id); else nodes.cancel(id);
    }
    send(req, res, 200, body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res, 'api');
    if (!auth.hostAllowed(req)) throw new HttpError(421, 'host-not-allowed', 'This name is not allowed here. Add it to DECK_ALLOWED_HOSTS.');
    const url = urlOf(req), path = url.pathname;
    if (path === '/healthz') { send(req, res, 200, { ok: true, sha: config.build.sha }); return; }
    if (path === '/api' || path.startsWith('/api/')) { await api(req, res, url); return; }
    if (path === '/ws' || path.startsWith('/ws/') || (side && path === '/uplink')) throw new HttpError(426, 'upgrade-required', 'This is a socket.');
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method-not-allowed', 'That is not possible here.');
    if (config.origin && normalizeName(req.headers.host ?? '') !== normalizeName(new URL(config.origin).hostname)) {
      send(req, res, 302, undefined, { Location: `${config.origin}/${path.replace(/^\/+/, '')}${url.search}` });
      return;
    }
    await d.files.handle(req, res, path);
  }

  function track(ws: WebSocket, who: Identity): void {
    open.set(ws, who);
    ws.once('close', () => { open.delete(ws); });
    ws.on('error', () => { /* close follows */ });
  }

  /** The bridge is set up at once and waits for the handle itself, so nothing typed while attaching is lost. */
  function terminal({ services, bridge }: NodeParts, ws: WebSocket, kind: 'attach' | 'shell', id: string, query: URLSearchParams): void {
    const size = (name: string, dflt: number, min: number, max: number): number => { const n = Math.floor(Number(query.get(name))); return n >= min && n <= max ? n : dflt; };
    const cols = size('cols', 120, 20, 400), rows = size('rows', 40, 5, 200);
    const handle = (async () => (kind === 'attach' ? services.live.openTerminal(id, cols, rows) : services.shells.open(id, cols, rows)))();
    handle.catch((e: unknown) => { if (!(e instanceof HttpError)) log.warn(`terminal not opened: ${kind}`, e); });
    try { bridge(ws, handle); } catch (e) {
      log.error('terminal bridge failed', e);
      ws.send(JSON.stringify({ t: 'error', message: 'The terminal could not be opened.' }));
      ws.close(1011, 'failed');
      handle.then(h => h.close(), () => { /* logged above */ });
    }
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => { /* the browser left */ });
    try {
      if (closing) { refuseUpgrade(socket, 503); return; }
      if (!auth.hostAllowed(req)) { refuseUpgrade(socket, 421); return; }
      const url = urlOf(req);
      if (side && url.pathname === '/uplink') { side.nodes.upgrade(req, socket, head); return; } // its key is not a wrong token
      const who = auth.identify(req);
      if (!who) { refuseUpgrade(socket, 401); return; }
      requireOrigin(req, who);
      if (url.pathname === '/ws/voice') {
        const voice = d.voice;
        if (!voice) refuseUpgrade(socket, 404); else termSockets.handleUpgrade(req, socket, head, ws => { track(ws, who); heartbeat.watch(ws); voice.attach(ws); });
        return;
      }
      const m = WS_PATH.exec(url.pathname);
      if (!m) { refuseUpgrade(socket, 404); return; }
      const host = decode(m[1]!), kind = m[2] as 'attach' | 'shell' | undefined, id = m[3] === undefined ? '' : decode(m[3]);
      if (kind && !PLAIN_ID.test(id)) { refuseUpgrade(socket, 400); return; }
      const accept = (cb: (ws: WebSocket) => void): void => {
        // Reaching another host takes a while. Whoever signed out meanwhile is not let in, and nobody is while this node goes down.
        if (closing) refuseUpgrade(socket, 503);
        else if (who.via === 'cookie' && !auth.identify(req)) refuseUpgrade(socket, 401);
        else (kind ? termSockets : jsonSockets).handleUpgrade(req, socket, head, ws => { track(ws, who); cb(ws); });
      };

      if (!local || !isSelf(host)) {
        if (!peers.has(host)) refuseUpgrade(socket, 404);
        else if (req.headers[HOP_HEADER] || who.hub) refuseUpgrade(socket, 508);
        else peers.upgrade(host, socket, `/ws/h/self${kind ? `/term/${kind}/${id}${url.search}` : ''}`, cb => accept(ws => { heartbeat.watch(ws); cb(ws); }));
        return;
      }
      accept(ws => { if (kind) terminal(local, ws, kind, id, url.searchParams); else local.hub.attach(ws); });
    } catch (e) {
      refuseUpgrade(socket, e instanceof HttpError ? e.status : 400);
      if (!(e instanceof HttpError)) log.error('upgrade failed', e);
    }
  }

  return {
    handle(req, res) { handle(req, res).catch((e: unknown) => sendError(req, res, e, log, `${req.method}`)); },
    upgrade,
    busy: () => writing.values().next().value ?? false,
    async drain(ms) {
      closing = true;
      if (!writing.size) return;
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>(r => { whenDone = r; timer = setTimeout(r, ms); });
      clearTimeout(timer);
    },
    disconnect() {
      closing = true;
      heartbeat.stop();
      local?.hub.close(1012, 'restarting');
      for (const ws of open.keys()) ws.close(1012, 'restarting');
    },
    terminate() { for (const ws of open.keys()) ws.terminate(); },
  };
}

/* ---------------------------------------------------------------- services */

/** Stands in for a module that is not part of a working copy yet: the given values answer, everything else says so. */
function standIn<T extends object>(what: string, values: Partial<T>): T {
  return new Proxy(values, {
    get: (t, k) => (k in t || typeof k === 'symbol' || k === 'then' ? Reflect.get(t, k) : () => { throw new HttpError(501, 'unavailable', `${what} is not part of this build.`); }),
  }) as T;
}
const none = (): (() => void) => () => {};

export interface Built { services: Services; bridge: BridgeTerminal; missing: string[] }

/**
 * Create every service and register its routes. A module that does not exist is fatal in a release, and reported in a working copy.
 * `requests` tells what requests in flight are doing, so that an update waits for them.
 */
export async function buildServices(config: Config, log: Log, router: Router, requests: () => string | false = () => false, hooks: SettingsHooks = {}): Promise<Built> {
  const missing: string[] = [];
  const [{ createHostInfo }, { applyToConfig, createSettings, registerSettings }, { registerRename }, { registerArchive }, { createQuick, registerQuick }, { registerChoose }, { createTasks, registerTasks }, { createOnce, registerOnce }, { registerPieces }, { createLocal, registerLocal }, { modelsFor }, { createNames }, { createOpenRouter, registerOpenRouter, withOpenRouter }] = await Promise.all([
    import('./hostinfo.ts'), import('./settings.ts'), import('./claude/rename.ts'), import('./claude/archive.ts'), import('./claude/quick.ts'), import('./claude/choose.ts'), import('./claude/tasks.ts'), import('./once.ts'), import('./pieces.ts'), import('./claude/local.ts'), import('./claude/models.ts'), import('./claude/names.ts'), import('./claude/openrouter.ts'),
  ]);
  const settings = createSettings(config, log, hooks), names = createNames(config.dataDir, log), moves = (await import('./move/store.ts')).createMoves(config.dataDir, log), here = createLocal(config, log), openrouter = createOpenRouter(config, log, { pictures: async sid => (await import('./claude/pictures.ts')).hasPictures(await filesOf(sid)) }), local = withOpenRouter(here, openrouter);
  modelsFor(config).mine(local.isModel, openrouter.label);
  if (!config.build.dev) void openrouter.available().catch(() => undefined); // New session asks for it
  let pins: Marks | undefined, quick: Quicks | undefined;
  applyToConfig(config, settings);
  const registers: ((router: Router, services: Services) => void)[] = [];

  async function part<T extends object, M extends object>(file: string, load: () => Promise<M>, make: (m: M) => T, fallback: Partial<T>, register?: string): Promise<T> {
    let mod: M;
    try { mod = await load(); } catch (e) {
      // Only an absent file, this one or one it imports. A module that is there and fails to load is a bug to be seen.
      if ((e as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw e;
      const lost = /Cannot find \w+ '([^']+)'/.exec((e as Error).message)?.[1]?.replace(/^.*\/server\//, 'server/') ?? 'a module it needs';
      const msg = `server/${file} cannot be loaded: ${lost} is missing`;
      if (!config.build.dev) throw new Error(msg);
      missing.push(file);
      log.error(`${msg}. Running without it`);
      return standIn<T>(file, fallback);
    }
    if (register) {
      const m = mod as Record<string, unknown>, reg = m[register] ?? m.register;
      if (typeof reg !== 'function') throw new Error(`server/${file} exports neither ${register} nor register`);
      registers.push(reg as (router: Router, services: Services) => void);
    }
    return make(mod);
  }

  const registry = await part<RegistryService, typeof import('./claude/registry.ts')>('claude/registry.ts', () => import('./claude/registry.ts'), m => m.createRegistry(config, log, { local, keep: sid => pins?.at(sid) !== undefined, left: moves.isAway, names: { show: names.show, carry: (a, b) => [names.carry(a, b), !!pins?.carry(a, b), !!quick?.carry(a, b)].includes(true) } }),
    { start: async () => {}, stop() {}, list: () => [], get: () => undefined, refresh: async () => {}, onChange: none, annotate() {} });
  quick = createQuick(config.dataDir, registry, log);
  const media = await part<MediaService, typeof import('./claude/media.ts')>('claude/media.ts', () => import('./claude/media.ts'), m => m.createMedia(config, log), {}, 'registerMedia');
  const history = await part<HistoryService, typeof import('./claude/history.ts')>('claude/history.ts', () => import('./claude/history.ts'), m => m.createHistory(config, log, media, { versionsBytes: () => settings.get().versionsMb * 2 ** 20 }), { stop() {} });
  const live = await part<LiveService, typeof import('./claude/live.ts')>('claude/live.ts', () => import('./claude/live.ts'), m => m.createLive(config, log, registry, history, { refuse: local.refuse, blind: openrouter.blind, idleMs: () => settings.get().attachIdleSec * 1000 }),
    { state: (sid): LiveState => ({ sid, attach: 'off', viewers: 0 }), subscribe: none, busy: () => false, stop: async () => {} }, 'registerLive');
  const spawn = await part<SpawnService, typeof import('./claude/spawn.ts')>('claude/spawn.ts', () => import('./claude/spawn.ts'), m => m.createSpawn(config, log, registry, { local, router: openrouter, defaults: () => settings.get().spawn, copied: names.carry, quick: quick!.add }), {}, 'registerSpawn');
  const shells = await part<ShellService, typeof import('./shells.ts')>('shells.ts', () => import('./shells.ts'), m => m.createShells(config, log, { shell: () => settings.get().shell }),
    { start: async () => {}, stop() {}, list: () => [], onChange: none }, 'registerShells');
  const files = await part<FilesService, typeof import('./files.ts')>('files.ts', () => import('./files.ts'), m => m.createFiles({ config, media, log }), {}, 'registerFiles');
  const uploads = await part<UploadService, typeof import('./uploads.ts')>('uploads.ts', () => import('./uploads.ts'), m => m.createUploads(config, log, media, undefined, { keepMs: () => settings.get().uploadsDays * 86_400_000 }), { busy: () => false }, 'registerUploads');
  const isBusy = (): string | false => (live.busy() ? 'a message is being sent' : uploads.busy() ? 'a file is being uploaded' : requests());
  hooks.busy ??= isBusy;
  hooks.preflight ??= () => { try { loadConfig(process.env); return undefined; } catch (e) { return e instanceof ConfigError ? e.message : undefined; } };
  hooks.cleared ??= what => { if (what === 'versions') (history as Partial<{ forgetVersions(): unknown }>).forgetVersions?.(); };
  const idle: UpdateState = { current: config.build, auto: false, status: 'unavailable' };
  const update = await part<UpdateService, typeof import('./update.ts')>('update.ts', () => import('./update.ts'), m => m.createUpdate(config, log, isBusy),
    { start() {}, stop() {}, state: () => idle, onChange: none, act: async () => idle }, 'registerUpdate');
  const term = await part<{ bridge: BridgeTerminal }, typeof import('./term.ts')>('term.ts', () => import('./term.ts'), m => ({ bridge: m.bridgeTerminal }), {});
  const routes = await part<{ register(router: Router, services: Services): void }, typeof import('./claude/routes.ts')>('claude/routes.ts', () => import('./claude/routes.ts'), m => ({ register: m.registerHistory }), { register() {} });

  const host = createHostInfo(config, log, registry, { named: () => settings.chosen('name'), renamed: settings.onChange });
  const once = createOnce(), services: Services & { once: Once } = { config, registry, history, media, live, spawn, shells, files, uploads, host, update, settings, once };
  for (const register of [routes.register, ...registers]) register(router, services);
  registerSettings(router, { ...services, settings });
  registerOnce(router, once);
  registerPieces(router, services, log);
  let before = settings.get();
  settings.onChange(now => {
    if (now.versionsMb < before.versionsMb) (history as Partial<{ trimVersions(): void }>).trimVersions?.();
    if (now.uploadsDays < before.uploadsDays) void (uploads as Partial<{ cleanup(): Promise<number> }>).cleanup?.().catch(() => undefined);
    before = now;
  });
  registerRename(router, { ...services, names, log });
  ({ pins } = registerArchive(router, services, log));
  registerQuick(router, quick);
  registerChoose(router, services);
  registerTasks(router, services, createTasks(config));
  const [limits, tokens, { registerExport }, { createPaths }, { registerFork }, search, { registerClean }] = await Promise.all([import('./claude/limits.ts'), import('./claude/tokens.ts'), import('./claude/export.ts'), import('./claude/paths.ts'), import('./claude/fork.ts'), import('./claude/search.ts'), import('./claude/clean.ts')]);
  limits.registerLimits(router, limits.createLimits(config, log));
  tokens.registerTokens(router, tokens.createTokens(config, log, { model: id => modelsFor(config).ref(id), own: id => here.isModel(id) && !openrouter.isModel(id), price: openrouter.price }), () => registry.list());
  registerLocal(router, here);
  registerOpenRouter(router, openrouter);
  const transcripts = createPaths({ claudeDir: config.claudeDir, home: config.home });
  const filesOf = async (sid: string): Promise<string[]> => (await transcripts.session(sid)).main;
  registerExport(router, { registry, files: filesOf });
  registerFork(router, { registry, spawn, files: filesOf });
  registerClean(router, { config, log });
  (await import('./move/node.ts')).registerMove(router, { config, log, registry, history, spawn, files, host, moves, names, pins: pins!, sessionFiles: sid => transcripts.session(sid) });
  const finder = search.createSearch({ paths: { mains: async () => (await transcripts.mains()).filter(m => !moves.isAway(m.sid)) /* found where it is now */ }, registry, home: config.home, log });
  search.registerSearch(router, finder);
  setTimeout(() => void finder.look(), 20_000).unref(); // before anyone asks, and after what a page needs
  router.on('GET', 'host', () => host.info());
  return { services, bridge: (ws, handle) => term.bridge(ws, handle), missing };
}

/* -------------------------------------------------------------------- boot */

/** A server started from inside a Claude session must not hand that session's environment to the sessions and shells it starts. */
export function scrubEnv(env: NodeJS.ProcessEnv): void {
  const inside = env.CLAUDECODE !== undefined || env.CLAUDE_CODE_ENTRYPOINT !== undefined || env.AI_AGENT !== undefined;
  for (const k of Object.keys(env)) {
    if (k === 'DECK_TOKEN' || k === 'DECK_GITEA_CLIENT_SECRET' || k === 'DECK_EARS_TOKEN') delete env[k]; // already in the config; nothing we start needs it
    else if (inside && (/^CLAUDE/.test(k) || /^ANTHROPIC/.test(k) || k === 'AI_AGENT')) delete env[k];
  }
}

export interface Running { config: Config; services?: Services; readonly port: number; stop(): Promise<void> }

const wait = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });

/** `drainMs`: how long stopping waits for what someone is sending. A hub does not wait long: the next one is there, and has no servers before this one lets go of them. Together with what the services need it must stay below the 8 s in main(). */
export async function startServer(config: Config & Partial<FullConfig>, log: Log, o: { drainMs?: number; tokenFromEnv?: boolean } = {}): Promise<Running> {
  const servers: Server[] = [], retries = new Set<NodeJS.Timeout>(), releasesDir = join(config.dataDir, 'releases');
  let stopping: Promise<void> | undefined, port = config.port, app: App | undefined;
  const peers = createPeers(config, log), files = createStatic({ clientDir: config.clientDir, releasesDir, log });
  let auth: Auth, parts: NodeParts | HubParts, uplink: Uplink | undefined, services: Services | undefined, nodes: HubNodes | undefined, missing: string[] = [];
  if (config.mode === 'hub') {
    const [{ createHubNodes }, { createOAuth }, { createMover, moveApi: api }] = await Promise.all([import('./hubnodes.ts'), import('./oauth.ts'), import('./move/hub.ts')]);
    const { origin, gitea } = config;
    auth = createAuth(config, log);
    nodes = createHubNodes(config, log, peers);
    parts = { nodes, move: { mover: createMover(peers, log, { file: join(config.dataDir, 'moving.json') }), api }, ...(origin && gitea ? { oauth: createOAuth({ origin, gitea, port }, log, auth) } : {}) };
    await Promise.race([keepAssets(config.clientDir, releasesDir, log), wait(3000)]); // pages of this release may be asked of the one before while both run
  } else {
    const { createUplink } = await import('./uplink.ts'), router = createRouter(log);
    const hooks: SettingsHooks = {
      tokenFromEnv: o.tokenFromEnv,
      hub: () => { const s = uplink?.state(); return s?.hub ? { url: s.hub, status: s.status, ...(s.error ? { error: s.error } : {}) } : undefined; },
    };
    const built = await buildServices(config, log, router, () => app?.busy() ?? false, hooks), { settings } = built.services;
    services = built.services; missing = built.missing;
    auth = hooks.auth = createAuth(config, log, { extraHosts: () => settings.get().allowedHosts });
    parts = { services, router, hub: createHub(services, log), bridge: built.bridge };
    uplink = createUplink(config, log, { port: () => port, addAccess: auth.addAccess });
  }
  const unwatch = watchHeap(log, () => ('hub' in parts ? { clients: parts.hub.clients(), open: parts.hub.topics().join(' ').slice(0, 1500), sessions: parts.services.registry.list().length } : {}));
  const { handle, upgrade, drain, disconnect, terminate } = app = createApp({ ...parts, config, log, auth, peers, files, ...(config.voice ? { voice: (await import('./voice.ts')).createVoice(config.voice, log) } : {}) });

  const listen = (address: string, first: boolean): Promise<void> => new Promise((resolve, reject) => {
    // The proxy in front (Traefik: after 90 s) closes a connection nobody uses, or it would send into one that is just being closed here.
    const server = createServer({ headersTimeout: 20_000, requestTimeout: 30 * 60_000, keepAliveTimeout: 120_000 }, handle);
    server.on('upgrade', upgrade);
    server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (first || e.code !== 'EADDRNOTAVAIL') { reject(e); return; }
      // A tailnet or Wi-Fi address can appear long after the machine has started.
      log.warn(`not listening on ${address} yet: the address is not available`);
      const t = setTimeout(() => { retries.delete(t); if (!stopping) listen(address, false).catch((x: unknown) => log.error(`not listening on ${address}`, x)); }, 10_000);
      t.unref(); retries.add(t);
      resolve();
    });
    server.listen(port, address, () => {
      const at = server.address();
      if (at && typeof at === 'object') port = at.port;
      server.on('error', e => log.error('server error', e));
      servers.push(server);
      log.info(`listening on http://${address.includes(':') ? `[${address}]` : address}:${port}`);
      resolve();
    });
  });
  for (const [i, address] of listenAddresses(config.bind).entries()) await listen(address, i === 0);

  peers.start();
  services?.host.start();
  const start = (what: string, f: () => unknown): void => { void (async () => { await f(); })().catch((e: unknown) => log.error(`${what} did not start`, e)); };
  start('session list', () => services?.registry.start());
  start('shells', () => services?.shells.start());
  start('updates', () => services?.update.start());
  start('settings', () => services?.settings.start());
  start('connection to the hub', () => uplink?.start());
  if (missing.length) log.warn(`missing modules: ${missing.join(', ')}`);

  const stop = (): Promise<void> => stopping ??= (async () => {
    unwatch();
    for (const t of retries) clearTimeout(t);
    await drain(o.drainMs ?? (nodes ? 1500 : 4000));
    disconnect();
    for (const s of servers) s.close();
    const quiet = async (f: () => unknown): Promise<void> => { try { await f(); } catch (e) { log.warn('while stopping', e); } };
    peers.stop();
    const left = quiet(() => nodes?.stop()); // the servers are sent off with the browsers, and are at the next hub before them
    // Several services have more to let go of than their interface says.
    const all = Object.values(services ?? {}) as { stop?: () => unknown }[];
    await Promise.race([Promise.all(all.map(s => quiet(() => 'stop' in s && typeof s.stop === 'function' && s.stop()))), wait(3000)]);
    await wait(150); // let the close frames out, those through the tunnel too
    terminate();
    await Promise.race([Promise.all([quiet(() => uplink?.stop()), left]), wait(500)]);
    for (const s of servers) s.closeAllConnections();
  })();
  return { config, ...(services ? { services } : {}), get port() { return port; }, stop };
}

async function main(): Promise<void> {
  guardStdio();
  const warnings: string[] = [];
  let config: FullConfig;
  try { config = loadConfig(process.env, { onWarn: m => warnings.push(m) }); } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    toStdio('error', `deck: ${e.message}`);
    process.exit(78); // EX_CONFIG
  }
  const fromEnv = !!process.env.DECK_TOKEN?.trim();
  scrubEnv(process.env);
  smallDumps();
  const log = createLog({ secrets: () => [config.token, ...config.peers.map(p => p.token), ...(config.gitea ? [config.gitea.clientSecret] : [])] });
  for (const w of warnings) log.warn(w);
  const as = config.mode === 'hub' ? `a hub${config.origin ? ` at ${config.origin}` : ''}, signing in with ${config.gitea ? 'Gitea or ' : ''}the token` : `${config.hostId} (${config.hostName})`;
  log.info(`starting ${config.build.sha}${config.build.dev ? ' (working copy)' : ''} as ${as}, ${config.peers.length} other host(s)`);
  if (!fromEnv) log.info(`the sign-in token is in ${join(config.configDir, 'token')}`);

  if (config.mode !== 'hub') {
    const added = await (await import('./userenv.ts')).adoptUserEnv(process.env, log);
    if (added.length) log.info(`${added.length} variables of the login shell taken over`);
  }
  const running = await startServer(config, log, { tokenFromEnv: fromEnv });
  // The updater sets process.exitCode to 75 (start the next release) and raises SIGTERM.
  const leave = (why: string, code = Number(process.exitCode ?? 0)): void => {
    log.info(`stopping: ${why}`);
    void running.stop().finally(() => process.exit(code));
    setTimeout(() => process.exit(code), 8000).unref();
  };
  process.on('SIGTERM', () => leave('SIGTERM'));
  process.on('SIGINT', () => leave('SIGINT'));
  process.on('SIGHUP', () => leave('SIGHUP'));
  process.on('unhandledRejection', e => log.error('unhandled rejection', e));
  process.on('uncaughtException', e => {
    const code = (e as NodeJS.ErrnoException).code;
    log.error('uncaught exception', e);
    if (code === 'EPIPE' || code === 'ECONNRESET') return; // some peer of some socket left
    leave('uncaught exception', 1);
  });
}

const isEntry = (): boolean => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isEntry()) main().catch((e: unknown) => { createLog().error('could not start', e); process.exit(1); });
