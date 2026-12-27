// Pattern routes under /api/h/:host/, body helpers, the error shape and the security headers.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { gzip } from 'node:zlib';
import { HttpError } from './services.ts';
import type { Ctx, Handler, Log, Router } from './services.ts';

/** For the app's own page. */
export const CSP_APP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; "
  + "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; frame-src 'self'";
/** For raw files and media, and the default for everything under /api, so that nothing served there can run script on this origin. */
export const CSP_RAW = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";

export const JSON_LIMIT = 1024 * 1024;
const GZIP_MIN = 4096;
const LINGER_MS = 5000;

type Method = Parameters<Router['on']>[0];
interface Route { method: Method; pattern: string; segs: string[]; handler: Handler }

export interface RouterCore extends Router {
  /** `rest` is the still-encoded path after /api/h/:host/. Always answers. */
  dispatch(req: IncomingMessage, res: ServerResponse, url: URL, rest: string, params?: Record<string, string>): Promise<void>;
  routes(): string[];
}

export function securityHeaders(res: ServerResponse, kind: 'app' | 'api'): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Raw files may be framed by the app itself (frame-src 'self'), the app by nobody.
  res.setHeader('X-Frame-Options', kind === 'app' ? 'DENY' : 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', kind === 'app' ? CSP_APP : CSP_RAW);
  if (kind === 'api') res.setHeader('Cache-Control', 'no-store');
}

const acceptsGzip = (req: IncomingMessage): boolean => /(^|[\s,])gzip(?!\s*;\s*q=0(\.0+)?\s*(,|$))/i.test(String(req.headers['accept-encoding'] ?? ''));

/** Objects become JSON; Buffer and string pass through. */
export function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded) return;
  const has = (name: string): boolean => Object.keys(headers).some(h => h.toLowerCase() === name) || res.hasHeader(name);
  let data: Buffer;
  const out: Record<string, string> = {};
  if (body instanceof Uint8Array) data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  else if (typeof body === 'string') { data = Buffer.from(body); if (!has('content-type')) out['Content-Type'] = 'text/plain; charset=utf-8'; }
  else {
    data = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    if (body !== undefined && !has('content-type')) out['Content-Type'] = 'application/json; charset=utf-8';
  }
  const finish = (buf: Buffer, extra: Record<string, string> = {}): void => {
    if (res.headersSent || res.destroyed) return;
    const bodyless = status === 204 || status === 304;
    res.writeHead(status, { ...out, ...extra, ...headers, ...(bodyless ? {} : { 'Content-Length': String(buf.length) }) });
    const unread = status >= 400 && !req.complete && (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0);
    if (unread && !bodyless && req.method !== 'HEAD') linger(req, res, buf); else res.end(bodyless ? undefined : buf);
  };
  const json = out['Content-Type']?.startsWith('application/json');
  if (!json || data.length < GZIP_MIN || has('content-encoding') || !acceptsGzip(req)) { finish(data); return; }
  gzip(data, { level: 4 }, (err, z) => finish(err ? data : z, { Vary: 'Accept-Encoding', ...(err ? {} : { 'Content-Encoding': 'gzip' }) }));
}

/**
 * Answer a request whose body was refused. Closing while the sender is still sending resets the connection, and the answer is lost
 * with it, so the rest is read and thrown away first, for a while.
 */
function linger(req: IncomingMessage, res: ServerResponse, buf: Buffer): void {
  if (req.destroyed || req.readableEnded) { res.end(buf); return; }
  res.write(buf);
  const done = (): void => { clearTimeout(timer); res.end(); };
  const timer = setTimeout(done, LINGER_MS);
  timer.unref();
  req.once('end', done); req.once('close', done);
  req.resume();
}

const FS_ERRORS: Record<string, [number, string, string]> = {
  ENOENT: [404, 'not-found', 'Not found.'], ENOTDIR: [404, 'not-found', 'Not found.'], ENAMETOOLONG: [400, 'bad-path', 'That path is too long.'],
  EACCES: [403, 'forbidden', 'No permission to open that.'], EPERM: [403, 'forbidden', 'No permission to open that.'],
  EISDIR: [400, 'is-directory', 'That is a folder.'], ENOSPC: [507, 'disk-full', 'The disk is full.'], EROFS: [403, 'forbidden', 'That disk is read-only.'],
};

export function sendError(req: IncomingMessage, res: ServerResponse, err: unknown, log: Log, where = ''): void {
  const known = err instanceof HttpError ? err : undefined;
  const fsError = known ? undefined : FS_ERRORS[String((err as NodeJS.ErrnoException | undefined)?.code)];
  const [status, code, message] = known ? [known.status, known.code, known.message] : fsError ?? [500, 'internal', 'Something went wrong on this host.'];
  if (!known && !fsError) log.error(`request failed ${where}`.trim(), err);
  if (res.headersSent) { res.destroy(); return; }
  for (const h of ['Content-Type', 'Content-Length', 'Content-Encoding', 'Content-Disposition', 'ETag', 'Last-Modified', 'Content-Range', 'Accept-Ranges']) res.removeHeader(h);
  res.setHeader('Cache-Control', 'no-store');
  const retry = (err as { retryAfterSec?: number } | undefined)?.retryAfterSec;
  send(req, res, status, { error: code, message }, retry ? { 'Retry-After': String(retry) } : {});
}

export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const tooLarge = (): HttpError => new HttpError(413, 'too-large', `That is larger than ${limit >= 1 << 20 ? `${Math.floor(limit / (1 << 20))} MB` : `${Math.floor(limit / 1024)} KB`}.`);
  if (Number(req.headers['content-length'] ?? 0) > limit) throw tooLarge();
  if (req.readableEnded) return Buffer.alloc(0);
  if (req.destroyed) throw new HttpError(400, 'aborted', 'The request was cut off.');
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, done = false;
    const settle = (f: () => void): void => { if (done) return; done = true; req.off('data', onData); f(); };
    const onData = (c: Buffer): void => {
      size += c.length;
      if (size > limit) { settle(() => { req.resume(); reject(tooLarge()); }); return; } // the rest is discarded, so that the sender gets to read the answer
      chunks.push(c);
    };
    req.on('data', onData);
    req.once('end', () => settle(() => resolve(Buffer.concat(chunks, size))));
    const gone = (): void => settle(() => reject(new HttpError(400, 'aborted', 'The request was cut off.')));
    req.once('error', gone);
    req.once('close', gone);
  });
}

export async function readJson<T>(req: IncomingMessage, limit = JSON_LIMIT): Promise<T> {
  const raw = await readBody(req, limit);
  try { return JSON.parse(raw.length ? raw.toString('utf8') : '{}') as T; } catch { throw new HttpError(400, 'bad-json', 'The request is not valid JSON.'); }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Decoded parameters, or null when one could not be a real value. Session and agent ids end up in file paths, so they are strict. */
function bind(route: Route, path: string[]): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [i, seg] of route.segs.entries()) {
    if (!seg.startsWith(':')) continue;
    let v: string;
    try { v = decodeURIComponent(path[i]!); } catch { return null; }
    const name = seg.slice(1);
    if (!v || v === '.' || v === '..' || v.length > 4096 || /[\u0000-\u001f\u007f]/.test(v)) return null;
    if ((name === 'sid' || name === 'agentId') && !ID.test(v)) return null;
    out[name] = v;
  }
  return out;
}

export function createRouter(log: Log): RouterCore {
  const routes: Route[] = [];
  /** Literal segments win over parameters, left to right. */
  const better = (a: Route, b: Route): boolean => {
    for (const [i, s] of a.segs.entries()) {
      const pa = s.startsWith(':'), pb = b.segs[i]!.startsWith(':');
      if (pa !== pb) return !pa;
    }
    return false;
  };
  const matches = (r: Route, path: string[]): boolean => r.segs.length === path.length && r.segs.every((s, i) => (s.startsWith(':') ? path[i] !== '' : s === path[i]));

  return {
    on(method, pattern, handler) {
      const clean = pattern.replace(/^\/+|\/+$/g, '');
      if (routes.some(r => r.method === method && r.pattern === clean)) { log.error(`route registered twice, keeping the first: ${method} ${clean}`); return; }
      routes.push({ method, pattern: clean, segs: clean.split('/'), handler });
    },

    routes: () => routes.map(r => `${r.method} ${r.pattern}`),

    async dispatch(req, res, url, rest, params = {}) {
      const path = rest.replace(/^\/+|\/+$/g, '').split('/');
      const method = (req.method === 'HEAD' ? 'GET' : req.method) as Method;
      const found = routes.filter(r => matches(r, path));
      const route = found.filter(r => r.method === method).reduce<Route | undefined>((best, r) => (!best || better(r, best) ? r : best), undefined);
      const where = `${req.method} ${route?.pattern ?? '(no route)'}`;
      try {
        if (!route) {
          if (!found.length) throw new HttpError(404, 'not-found', 'There is nothing here.');
          res.setHeader('Allow', [...new Set(found.map(r => r.method))].join(', '));
          throw new HttpError(405, 'method-not-allowed', 'That is not possible here.');
        }
        const bound = bind(route, path);
        if (!bound) throw new HttpError(400, 'bad-request', 'The address is not valid.');
        const ctx: Ctx = {
          req, res, url, params: { ...params, ...bound }, query: url.searchParams,
          json: <T>(limit?: number) => readJson<T>(req, limit),
          body: (limit = JSON_LIMIT) => readBody(req, limit),
          send: (status, body, headers) => send(req, res, status, body, headers),
        };
        const value = await route.handler(ctx);
        if (typeof value === 'string') send(req, res, 200, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8' });
        else if (value !== undefined) send(req, res, 200, value);
      } catch (e) { sendError(req, res, e, log, where); }
    },
  };
}

const REASONS: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 421: 'Misdirected Request', 429: 'Too Many Requests', 502: 'Bad Gateway', 503: 'Service Unavailable', 508: 'Loop Detected' };

/** Turn down a WebSocket upgrade. A browser only learns that the socket failed, so the app asks /api/me or /api/hosts why. */
export function refuseUpgrade(socket: Duplex, status: number): void {
  socket.on('error', () => { /* already gone */ });
  if (socket.destroyed || !socket.writable) { socket.destroy(); return; }
  socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}
