// The built client. Served without authentication: it is only the app's shell, and it holds the sign-in page.
// index.html is no-cache, hashed assets are immutable, and assets of older releases stay reachable for tabs that have not refreshed.

import { constants } from 'node:fs';
import { copyFile, mkdir, open, readdir, realpath, rename, rm, stat, utimes } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import type { Log } from './services.ts';
import { CSP_APP, securityHeaders, send } from './router.ts';

const gzip = promisify(gzipCb);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.txt': 'text/plain; charset=utf-8', '.sh': 'text/plain; charset=utf-8', '.ps1': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
};
const COMPRESS = /^(text\/|application\/(json|manifest\+json|wasm)|image\/svg)/;
const MAX_FILE = 32 * 1024 * 1024;
const CACHE_BYTES = 48 * 1024 * 1024;

/** A file name as a build tool writes it. No separators, no leading dot: a path made only of these cannot leave its folder. */
const SAFE = /^[A-Za-z0-9_@~-][A-Za-z0-9_@~.+-]{0,199}$/;

/** The app's own page, and what makes it installable. A worker needs no more: scripts of this origin may be one. */
export const CSP_SHELL = `${CSP_APP}; manifest-src 'self'; worker-src 'self'`;

export interface StaticFiles { handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> }
export interface StaticOptions { clientDir: string; releasesDir?: string; log: Log }

interface Entry { plain: Buffer; zipped?: Buffer; etag: string; type: string; mtimeMs: number; size: number }

/** Decoded segments, or null when the path tries anything a browser following our own links never would. */
export function pathSegments(pathname: string): string[] | null {
  const out: string[] = [];
  for (const raw of pathname.split('/')) {
    if (!raw) continue;
    let s: string;
    try { s = decodeURIComponent(raw); } catch { return null; }
    if (s === '.' || s === '..' || /[\u0000-\u001f\u007f\\/]/.test(s)) return null;
    out.push(s);
  }
  return out;
}

/**
 * A hub's releases are images, and what one served is gone with it. So its hashed files are copied to where those of a node's older releases
 * are (server/update.ts), and stay for `days` after they were last part of the page.
 */
export async function keepAssets(clientDir: string, releasesDir: string, log: Log, days = 14): Promise<void> {
  const from = join(clientDir, 'assets'), pool = join(releasesDir, '_assets/dist/client/assets'), now = Date.now();
  try {
    const names = (await readdir(from)).filter(n => !n.endsWith('.map'));
    await mkdir(pool, { recursive: true, mode: 0o700 });
    for (const n of names) {
      const to = join(pool, n), part = join(pool, `.${n}`); // half of a file would never be looked at again
      if (!await stat(to).catch(() => null)) { await copyFile(join(from, n), part); await rename(part, to); }
      await utimes(to, now / 1000, now / 1000);
    }
    for (const n of await readdir(pool)) if (now - (await stat(join(pool, n))).mtimeMs > days * 86_400_000) await rm(join(pool, n), { force: true });
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('older client files not kept', e); }
}

export function createStatic(o: StaticOptions): StaticFiles {
  const cache = new Map<string, Entry>();
  let cached = 0;

  /** Read `root/segs`, following no link out of `root`. */
  async function load(root: string, segs: string[]): Promise<Entry | null> {
    if (!segs.length || !segs.every(s => SAFE.test(s))) return null;
    const path = join(root, ...segs);
    try {
      const real = await realpath(path), base = await realpath(root);
      if (!real.startsWith(base + sep)) return null;
      const st = await stat(real);
      if (!st.isFile() || st.size > MAX_FILE) return null;
      const hit = cache.get(real);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) { cache.delete(real); cache.set(real, hit); return hit; }
      const fh = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
      let plain: Buffer;
      try { plain = await fh.readFile(); } finally { await fh.close(); }
      const type = TYPES[extname(real).toLowerCase()] ?? 'application/octet-stream';
      const zipped = COMPRESS.test(type) && plain.length > 1024 ? await gzip(plain, { level: 6 }) : undefined;
      const entry: Entry = { plain, zipped, type, mtimeMs: st.mtimeMs, size: st.size, etag: `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"` };
      if (hit) { cached -= weight(hit); cache.delete(real); }
      cache.set(real, entry); cached += weight(entry);
      for (const [k, v] of cache) { if (cached <= CACHE_BYTES || k === real) break; cache.delete(k); cached -= weight(v); }
      return entry;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') o.log.warn('static file unreadable', e);
      return null;
    }
  }
  const weight = (e: Entry): number => e.plain.length + (e.zipped?.length ?? 0);

  async function oldAsset(segs: string[]): Promise<Entry | null> {
    if (!o.releasesDir) return null;
    let names: string[];
    try { names = await readdir(o.releasesDir); } catch { return null; }
    for (const name of names) {
      if (!SAFE.test(name)) continue;
      const e = await load(join(o.releasesDir, name, 'dist/client/assets'), segs);
      if (e) return e;
    }
    return null;
  }

  function serve(req: IncomingMessage, res: ServerResponse, e: Entry, cacheControl: string): void {
    const headers: Record<string, string> = { 'Cache-Control': cacheControl, ETag: e.etag, ...(e.zipped ? { Vary: 'Accept-Encoding' } : {}) };
    if (String(req.headers['if-none-match'] ?? '').split(',').some(t => t.trim().replace(/^W\//, '') === e.etag)) { send(req, res, 304, undefined, headers); return; }
    const zip = e.zipped && /\bgzip\b(?!\s*;\s*q=0(\.0+)?\s*(,|$))/i.test(String(req.headers['accept-encoding'] ?? ''));
    send(req, res, 200, zip ? e.zipped! : e.plain, { ...headers, 'Content-Type': e.type, ...(zip ? { 'Content-Encoding': 'gzip' } : {}) });
  }

  return {
    async handle(req, res, pathname) {
      securityHeaders(res, 'app');
      res.setHeader('Content-Security-Policy', CSP_SHELL);
      const segs = pathSegments(pathname);
      const missing = (): void => { res.setHeader('Cache-Control', 'no-store'); send(req, res, 404, 'Not found\n'); };
      if (!segs) { missing(); return; }

      if (segs[0] === 'assets') {
        const name = segs.slice(1);
        const e = (await load(join(o.clientDir, 'assets'), name)) ?? (await oldAsset(name));
        if (e) serve(req, res, e, 'public, max-age=31536000, immutable'); else missing();
        return;
      }
      if (segs.length) {
        const e = await load(o.clientDir, segs);
        if (e) { serve(req, res, e, e.type.startsWith('font/') ? 'public, max-age=604800' : 'no-cache'); return; } // fonts from public/ have no hash in their name, and do not change
        if (segs.length === 1 && /\.[A-Za-z0-9]{1,12}$/.test(segs[0]!)) { missing(); return; } // deeper paths may be app routes that end in a file name
      }
      // Everything else is a route inside the app.
      const index = await load(o.clientDir, ['index.html']);
      if (index) { serve(req, res, index, 'no-cache'); return; }
      res.setHeader('Cache-Control', 'no-store');
      send(req, res, 503, 'The client is not built. Run "npm run build:client", or use the Vite dev server on port 7434.\n');
    },
  };
}
