import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { silentLog } from '../../server/log.ts';
import { CSP_APP } from '../../server/router.ts';
import { createStatic, CSP_SHELL, pathSegments } from '../../server/static.ts';

interface Reply { status: number; headers: IncomingHttpHeaders; body: Buffer; text: string }
let dir: string, client: string, releases: string, server: Server, port: number;

const put = (path: string, data: string | Buffer): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); };

/** Sends the path exactly as given: fetch would normalize the very things under test. */
function get(path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => { const body = Buffer.concat(chunks); resolve({ status: res.statusCode!, headers: res.headers, body, text: body.toString() }); });
    });
    r.on('error', reject);
    r.end();
  });
}

beforeAll(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'deck-static-'))); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
  rmSync(join(dir, 'x'), { recursive: true, force: true });
  client = join(dir, 'x/dist/client'); releases = join(dir, 'x/data/releases');
  put(join(client, 'index.html'), '<!doctype html><title>deck</title>');
  put(join(client, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  put(join(client, 'assets/index-abc123.js'), `console.log(1);${'x'.repeat(5000)}`);
  put(join(client, 'assets/small-1.css'), 'a{}');
  put(join(client, 'assets/fonts/inter-9.woff2'), Buffer.from([1, 2, 3]));
  put(join(releases, 'old1/dist/client/assets/chunk-old.js'), 'old();');
  put(join(releases, 'old1/dist/client/index.html'), 'old index');
  put(join(releases, 'old1/dist/server/main.js'), 'server code');
  put(join(dir, 'x/secret.txt'), 'SECRET');
  put(join(dir, 'x/dist/server/main.js'), 'SECRET');
  const files = createStatic({ clientDir: client, releasesDir: releases, log: silentLog });
  server = createServer((req, res) => { void files.handle(req, res, req.url!.split('?')[0]!); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => { server.close(); server.closeAllConnections(); });

describe('serving the client', () => {
  it('serves the shell at / without caching it blindly, under the app CSP', async () => {
    const r = await get('/');
    expect(r.status).toBe(200);
    expect(r.text).toContain('<title>deck</title>');
    expect(r.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.headers['content-security-policy']).toBe(CSP_SHELL);
    expect(CSP_SHELL.startsWith(`${CSP_APP}; `)).toBe(true); // it only adds
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('serves the shell for app routes, also for ones that end in a file name', async () => {
    for (const p of ['/login', '/h/macbook/s/123', '/h/macbook/files/Users/me/a.ts', '/deep/unknown']) {
      const r = await get(p);
      expect([p, r.status, r.text.includes('deck')]).toEqual([p, 200, true]);
    }
  });

  it('answers 404, not the shell, for a missing asset or root file', async () => {
    for (const p of ['/assets/gone-1.js', '/assets', '/assets/', '/assets/fonts', '/robots.txt', '/sw.js']) {
      const r = await get(p);
      expect([p, r.status]).toEqual([p, 404]);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['content-type']).toBe('text/plain; charset=utf-8');
    }
  });

  it('marks hashed assets immutable and other files no-cache', async () => {
    const js = await get('/assets/index-abc123.js');
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const font = await get('/assets/fonts/inter-9.woff2');
    expect([font.status, font.headers['content-type'], font.body.length]).toEqual([200, 'font/woff2', 3]);
    put(join(client, 'fonts/mono.woff2'), Buffer.from([1]));
    expect((await get('/fonts/mono.woff2')).headers['cache-control']).toBe('public, max-age=604800');
    const icon = await get('/favicon.svg');
    expect([icon.headers['content-type'], icon.headers['cache-control']]).toEqual(['image/svg+xml', 'no-cache']);
  });

  it('serves what makes it installable: never from a cache without asking, and the worker only as a script', async () => {
    put(join(client, 'manifest.webmanifest'), '{"name":"Deck"}'); put(join(client, 'sw.js'), '// deck-sw.'); put(join(client, 'icons/any-192.png'), Buffer.from([1]));
    const m = await get('/manifest.webmanifest'), w = await get('/sw.js'), i = await get('/icons/any-192.png');
    expect([m.status, m.headers['content-type'], m.headers['cache-control']]).toEqual([200, 'application/manifest+json; charset=utf-8', 'no-cache']);
    expect([w.status, w.headers['content-type'], w.headers['cache-control'], w.headers['service-worker-allowed']]).toEqual([200, 'text/javascript; charset=utf-8', 'no-cache', undefined]);
    expect([i.status, i.headers['content-type'], i.headers['cache-control']]).toEqual([200, 'image/png', 'no-cache']);
    expect(m.headers['content-security-policy']).toContain("manifest-src 'self'; worker-src 'self'");
  });

  it('answers HEAD without a body and If-None-Match with 304', async () => {
    const head = await get('/', {}, 'HEAD');
    expect([head.status, head.body.length, Number(head.headers['content-length']) > 0]).toEqual([200, 0, true]);
    const again = await get('/', { 'if-none-match': head.headers.etag! });
    expect([again.status, again.body.length]).toEqual([304, 0]);
    expect((await get('/', { 'if-none-match': `W/${head.headers.etag}, "x"` })).status).toBe(304);
    expect((await get('/', { 'if-none-match': '"other"' })).status).toBe(200);
  });

  it('compresses text for browsers that take gzip, and only then', async () => {
    const zipped = await get('/assets/index-abc123.js', { 'accept-encoding': 'gzip, br' });
    expect(zipped.headers['content-encoding']).toBe('gzip');
    expect(zipped.headers.vary).toBe('Accept-Encoding');
    expect(gunzipSync(zipped.body).toString()).toContain('console.log(1)');
    expect(zipped.body.length).toBeLessThan(500);
    expect((await get('/assets/index-abc123.js')).headers['content-encoding']).toBeUndefined();
    expect((await get('/assets/index-abc123.js', { 'accept-encoding': 'gzip;q=0' })).headers['content-encoding']).toBeUndefined();
    expect((await get('/assets/fonts/inter-9.woff2', { 'accept-encoding': 'gzip' })).headers['content-encoding']).toBeUndefined();
  });

  it('notices a rebuilt file although it caches', async () => {
    expect((await get('/')).text).toContain('deck');
    put(join(client, 'index.html'), '<title>new one</title>');
    utimesSync(join(client, 'index.html'), new Date(), new Date(Date.now() + 5000));
    expect((await get('/')).text).toContain('new one');
  });

  it('says so when the client is not built', async () => {
    rmSync(join(client, 'index.html'));
    const r = await get('/');
    expect([r.status, r.headers['cache-control']]).toEqual([503, 'no-store']);
    expect(r.text).toContain('not built');
  });
});

describe('assets of older releases', () => {
  it('serves them when the current build no longer has them', async () => {
    const r = await get('/assets/chunk-old.js');
    expect([r.status, r.text, r.headers['cache-control']]).toEqual([200, 'old();', 'public, max-age=31536000, immutable']);
  });
  it('prefers the current build', async () => {
    put(join(releases, 'old1/dist/client/assets/small-1.css'), 'stale{}');
    expect((await get('/assets/small-1.css')).text).toBe('a{}');
  });
  it('serves nothing else out of them', async () => {
    for (const p of ['/assets/..%2findex.html', '/assets/..%2f..%2fserver%2fmain.js', '/assets/%2e%2e/%2e%2e/server/main.js', '/assets/old1/dist/client/assets/chunk-old.js']) {
      const r = await get(p);
      expect([p, r.status]).toEqual([p, 404]);
    }
  });
  it('copes without a releases folder', async () => {
    rmSync(releases, { recursive: true });
    expect((await get('/assets/chunk-old.js')).status).toBe(404);
    expect((await get('/assets/small-1.css')).status).toBe(200);
  });
});

describe('path traversal', () => {
  const attempts = [
    '/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt', '/..%5csecret.txt', '/..\\secret.txt', '/assets/../../server/main.js',
    '/assets/..%2f..%2fserver%2fmain.js', '/assets/%2e%2e/%2e%2e/server/main.js', '/assets/%252e%252e/secret.txt', '/assets//../../../secret.txt', '/.%00./secret.txt',
    '/assets/index-abc123.js%00.css', '/..;/secret.txt', '/%c0%ae%c0%ae/secret.txt', '/....//secret.txt', '//etc/passwd', '/etc/passwd', '/assets//etc/passwd',
    '/assets/%2fetc%2fpasswd', '/file:%2f%2f%2fetc%2fpasswd',
  ];
  it('never leaves the client folder', async () => {
    for (const p of attempts) {
      const r = await get(p);
      expect([p, r.text.includes('SECRET'), r.text.includes('root:')]).toEqual([p, false, false]);
    }
  });
  it('rejects odd segments outright', () => {
    for (const p of ['/..', '/a/../b', '/%2e%2e', '/a%2fb', '/a%5cb', '/a%00', '/%zz', '/a\\b']) expect([p, pathSegments(p)]).toEqual([p, null]);
    expect(pathSegments('/a//b/%20c')).toEqual(['a', 'b', ' c']);
    expect(pathSegments('/')).toEqual([]);
  });

  it('never serves dotfiles', async () => {
    put(join(client, '.env'), 'SECRET'); put(join(client, 'assets/.hidden.js'), 'SECRET');
    expect((await get('/.env')).text).not.toContain('SECRET');
    expect((await get('/assets/.hidden.js')).status).toBe(404);
  });

  it('follows no link out of the folder', async () => {
    symlinkSync(join(dir, 'x/secret.txt'), join(client, 'assets/link.js'));
    symlinkSync(join(dir, 'x'), join(client, 'assets/up'));
    symlinkSync(join(dir, 'x/secret.txt'), join(client, 'link.txt'));
    for (const p of ['/assets/link.js', '/assets/up/secret.txt', '/link.txt']) {
      const r = await get(p);
      expect([p, r.status, r.text.includes('SECRET')]).toEqual([p, 404, false]);
    }
  });

  it('serves no folder and no special file', async () => {
    mkdirSync(join(client, 'assets/folder.js'));
    expect((await get('/assets/folder.js')).status).toBe(404);
  });
});
