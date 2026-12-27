import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLog, silentLog } from '../../server/log.ts';
import { CSP_APP, CSP_RAW, createRouter, securityHeaders } from '../../server/router.ts';
import type { RouterCore } from '../../server/router.ts';
import { HttpError } from '../../server/services.ts';

interface Reply { status: number; headers: IncomingHttpHeaders; body: Buffer; text: string; json: any }
let router: RouterCore, server: Server, port: number, logged: string[];

function call(method: string, path: string, body?: string | Buffer, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method, headers: { ...(body === undefined || headers['transfer-encoding'] ? {} : { 'content-length': String(Buffer.byteLength(body)) }), ...headers }, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json: any; try { json = JSON.parse(buf.toString()); } catch { /* not json */ }
        resolve({ status: res.statusCode!, headers: res.headers, body: buf, text: buf.toString(), json });
      });
    });
    r.on('error', reject);
    r.end(body);
  });
}

beforeEach(async () => {
  logged = [];
  const log = createLog({ write: (level, line) => { logged.push(`${level} ${line}`); } });
  router = createRouter(log);
  server = createServer((req, res) => {
    securityHeaders(res, 'api');
    const url = new URL(`http://x${req.url}`);
    void router.dispatch(req, res, url, url.pathname.slice(1), { host: 'me' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => { server.close(); server.closeAllConnections(); });

describe('matching', () => {
  it('binds and decodes parameters, and passes the outer ones on', async () => {
    router.on('GET', 'sessions/:sid/items/:itemId', ctx => ({ ...ctx.params, q: ctx.query.get('agent') }));
    expect((await call('GET', '/sessions/ab-12/items/toolu%3A1%2Fx?agent=a%20b')).json).toEqual({ host: 'me', sid: 'ab-12', itemId: 'toolu:1/x', q: 'a b' });
  });

  it('prefers literal segments over parameters whatever the order', async () => {
    router.on('GET', 'spawn/:x', () => ({ r: 'param' }));
    router.on('GET', 'spawn/options', () => ({ r: 'literal' }));
    router.on('GET', ':a/options', () => ({ r: 'first param' }));
    expect((await call('GET', '/spawn/options')).json.r).toBe('literal');
    expect((await call('GET', '/spawn/other')).json.r).toBe('param');
    expect((await call('GET', '/else/options')).json.r).toBe('first param');
  });

  it('ignores slashes at the ends but not the number of segments', async () => {
    router.on('GET', '/sessions/', () => ({ ok: 1 }));
    expect((await call('GET', '/sessions')).status).toBe(200);
    expect((await call('GET', '/sessions/')).status).toBe(200);
    expect((await call('GET', '/sessions/x')).status).toBe(404);
  });

  it('answers 404 and 405 in the error shape', async () => {
    router.on('POST', 'spawn', () => ({})); router.on('PUT', 'spawn', () => ({}));
    const gone = await call('GET', '/nope');
    expect([gone.status, gone.json.error, typeof gone.json.message]).toEqual([404, 'not-found', 'string']);
    const wrong = await call('GET', '/spawn');
    expect([wrong.status, wrong.json.error, wrong.headers.allow]).toEqual([405, 'method-not-allowed', 'POST, PUT']);
    expect((await call('PATCH', '/spawn')).status).toBe(405);
  });

  it('answers HEAD through the GET route', async () => {
    router.on('GET', 'a', () => ({ long: 'x' }));
    const r = await call('HEAD', '/a');
    expect([r.status, r.body.length, r.headers['content-length']]).toEqual([200, 0, '12']);
  });

  it('refuses parameters that could not be real', async () => {
    let called = 0;
    router.on('GET', 'sessions/:sid/x', () => { called++; return {}; });
    router.on('GET', 'media/:id', () => { called++; return {}; });
    const bad = ['/sessions/%2e%2e%2fetc/x', '/sessions/a%2fb/x', '/sessions/a.b/x', '/sessions/a%00/x', '/sessions/%zz/x', `/sessions/${'a'.repeat(129)}/x`, '/sessions/a%5cb/x', '/media/a%00b', '/media/%0a', '/media/%zz'];
    for (const p of bad) expect([p, (await call('GET', p)).status]).toEqual([p, 400]);
    expect(called).toBe(0);
    expect((await call('GET', '/sessions/0b1c-2_D/x')).status).toBe(200);
  });

  it('keeps the first of two identical routes', async () => {
    router.on('GET', 'a', () => ({ n: 1 })); router.on('GET', 'a', () => ({ n: 2 }));
    expect((await call('GET', '/a')).json).toEqual({ n: 1 });
    expect(logged.join()).toContain('registered twice');
    expect(router.routes()).toEqual(['GET a']);
  });
});

describe('answers', () => {
  it('sends returned values as JSON, also strings, null and false', async () => {
    router.on('GET', 'o', () => ({ a: 1 })); router.on('GET', 's', () => 'text'); router.on('GET', 'n', () => null); router.on('GET', 'f', () => false); router.on('GET', 'p', async () => [1]);
    const o = await call('GET', '/o');
    expect([o.status, o.headers['content-type'], o.headers['cache-control'], o.text]).toEqual([200, 'application/json; charset=utf-8', 'no-store', '{"a":1}']);
    expect((await call('GET', '/s')).text).toBe('"text"');
    expect((await call('GET', '/n')).text).toBe('null');
    expect((await call('GET', '/f')).text).toBe('false');
    expect((await call('GET', '/p')).json).toEqual([1]);
  });

  it('passes buffers and strings from ctx.send through', async () => {
    router.on('GET', 'b', ctx => ctx.send(206, Buffer.from([0, 255]), { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=60' }));
    router.on('GET', 's', ctx => ctx.send(200, 'hello'));
    router.on('GET', 'e', ctx => ctx.send(204, undefined));
    const b = await call('GET', '/b');
    expect([b.status, [...b.body], b.headers['content-type'], b.headers['cache-control'], b.headers['content-length']]).toEqual([206, [0, 255], 'image/png', 'private, max-age=60', '2']);
    expect((await call('GET', '/s')).headers['content-type']).toBe('text/plain; charset=utf-8');
    const e = await call('GET', '/e');
    expect([e.status, e.body.length, e.headers['content-length']]).toEqual([204, 0, undefined]);
  });

  it('leaves a handler that writes the response itself alone', async () => {
    router.on('GET', 'raw', ({ res }) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.write('<b>'); setTimeout(() => res.end('</b>'), 5); });
    const r = await call('GET', '/raw');
    expect(r.text).toBe('<b></b>');
    expect(r.headers['content-security-policy']).toBe(CSP_RAW); // even though the handler forgot
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  it('compresses large JSON when the browser takes it', async () => {
    const big = { items: Array.from({ length: 500 }, (_, i) => ({ i, text: 'same text over and over' })) };
    router.on('GET', 'big', () => big); router.on('GET', 'small', () => ({ a: 1 }));
    const z = await call('GET', '/big', undefined, { 'accept-encoding': 'br, gzip' });
    expect([z.headers['content-encoding'], z.headers.vary]).toEqual(['gzip', 'Accept-Encoding']);
    expect(JSON.parse(gunzipSync(z.body).toString())).toEqual(big);
    expect((await call('GET', '/big')).json).toEqual(big);
    expect((await call('GET', '/small', undefined, { 'accept-encoding': 'gzip' })).headers['content-encoding']).toBeUndefined();
    expect((await call('GET', '/big', undefined, { 'accept-encoding': 'gzip;q=0' })).headers['content-encoding']).toBeUndefined();
  });

  it('ignores a second answer', async () => {
    router.on('GET', 'twice', ctx => { ctx.send(200, { n: 1 }); return { n: 2 }; });
    expect((await call('GET', '/twice')).json).toEqual({ n: 1 });
  });
});

describe('failures', () => {
  it('turns an HttpError into its status and shape', async () => {
    router.on('GET', 'x', () => { throw new HttpError(409, 'changed', 'It changed.'); });
    const r = await call('GET', '/x');
    expect([r.status, r.json]).toEqual([409, { error: 'changed', message: 'It changed.' }]);
    expect(logged).toEqual([]);
  });

  it('hides everything about an unexpected error from the wire', async () => {
    router.on('GET', 'x', async () => { throw new TypeError('secret path /Users/someone/thing'); });
    router.on('GET', 'y', () => { throw 'a string'; });
    const r = await call('GET', '/x');
    expect([r.status, r.json.error]).toEqual([500, 'internal']);
    expect(r.text).not.toMatch(/secret|Users|TypeError|at /);
    expect(logged.join()).toContain('GET x');
    expect((await call('GET', '/y')).status).toBe(500);
  });

  it('never logs the text a JSON error quotes', async () => {
    router.on('GET', 'x', () => JSON.parse('my private message'));
    expect((await call('GET', '/x')).status).toBe(500);
    expect(logged.join()).not.toContain('private');
  });

  it('maps file system errors', async () => {
    const fail = (code: string) => () => { throw Object.assign(new Error(`${code}: no such file, open '/secret'`), { code }); };
    router.on('GET', 'a', fail('ENOENT')); router.on('GET', 'b', fail('EACCES')); router.on('GET', 'c', fail('ENOSPC'));
    expect([(await call('GET', '/a')).status, (await call('GET', '/b')).status, (await call('GET', '/c')).status]).toEqual([404, 403, 507]);
    expect((await call('GET', '/a')).text).not.toContain('secret');
  });

  it('drops headers of the answer that failed', async () => {
    router.on('GET', 'x', ({ res }) => { res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'private, max-age=9'); res.setHeader('ETag', '"1"'); throw new HttpError(404, 'gone', 'Gone.'); });
    const r = await call('GET', '/x');
    expect([r.headers['content-type'], r.headers['cache-control'], r.headers.etag]).toEqual(['application/json; charset=utf-8', 'no-store', undefined]);
  });

  it('cuts the connection when it fails after the headers are out', async () => {
    router.on('GET', 'x', ({ res }) => { res.writeHead(200, { 'Content-Length': '100' }); res.write('half'); throw new Error('late'); });
    await expect(call('GET', '/x')).rejects.toThrow();
  });
});

describe('bodies', () => {
  beforeEach(() => {
    router.on('POST', 'json', async ctx => ({ got: await ctx.json(64) }));
    router.on('POST', 'body', async ctx => ({ bytes: (await ctx.body(1000)).length }));
    router.on('POST', 'default', async ctx => ({ bytes: (await ctx.body()).length }));
  });

  it('reads JSON', async () => {
    expect((await call('POST', '/json', '{"a":"ü"}')).json).toEqual({ got: { a: 'ü' } });
    expect((await call('POST', '/json', '')).json).toEqual({ got: {} });
    expect((await call('POST', '/json', 'null')).json).toEqual({ got: null });
  });

  it('answers 400 to what is not JSON', async () => {
    const r = await call('POST', '/json', '{"a":');
    expect([r.status, r.json.error]).toEqual([400, 'bad-json']);
    expect(logged).toEqual([]);
  });

  it('enforces the limit by declared length and by what really arrives', async () => {
    expect((await call('POST', '/json', `"${'x'.repeat(100)}"`)).json.error).toBe('too-large');
    expect((await call('POST', '/body', Buffer.alloc(1000))).json).toEqual({ bytes: 1000 });
    expect((await call('POST', '/body', Buffer.alloc(1001))).status).toBe(413);
    expect((await call('POST', '/body', Buffer.alloc(200_000), { 'transfer-encoding': 'chunked' })).json.error).toBe('too-large');
    expect((await call('POST', '/body', Buffer.alloc(900), { 'transfer-encoding': 'chunked' })).json).toEqual({ bytes: 900 });
    expect((await call('POST', '/default', Buffer.alloc((1 << 20) + 1))).status).toBe(413);
  });

  it('still answers on the same connection after refusing a body', async () => {
    const got = await new Promise<string>((resolve, reject) => {
      const s = connect(port, '127.0.0.1');
      let out = '';
      s.on('data', d => { out += d.toString(); if (out.split('HTTP/1.1').length === 3 && out.includes('"got"')) { s.destroy(); resolve(out); } });
      s.on('error', reject);
      s.write(`POST /json HTTP/1.1\r\nHost: x\r\nContent-Length: 70000\r\n\r\n${'x'.repeat(70_000)}`);
      s.write('POST /json HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}');
    });
    expect(got).toMatch(/^HTTP\/1\.1 413 /);
    expect(got).toContain('HTTP/1.1 200 OK');
  });

  it('gives up when the sender leaves in the middle', async () => {
    const ended = new Promise<string>(resolve => {
      router.on('POST', 'cut', async ctx => { try { await ctx.body(); resolve('read'); } catch (e) { resolve((e as HttpError).code); throw e; } });
    });
    const s = connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.write('POST /cut HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\npartial');
    setTimeout(() => s.destroy(), 30);
    expect(await ended).toBe('aborted');
  });

  it('can be read twice without hanging', async () => {
    router.on('POST', 'twice', async ctx => [(await ctx.body()).length, (await ctx.body()).length]);
    expect((await call('POST', '/twice', 'abc')).json).toEqual([3, 0]);
  });
});

describe('security headers', () => {
  const collect = (kind: 'app' | 'api'): Record<string, string> => {
    const h: Record<string, string> = {};
    securityHeaders({ setHeader: (k: string, v: string) => { h[k] = v; } } as never, kind);
    return h;
  };
  it('match the architecture document', () => {
    expect(CSP_APP).toBe("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; frame-src 'self'");
    expect(CSP_RAW).toBe("sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    expect(collect('app')).toMatchObject({ 'Content-Security-Policy': CSP_APP, 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    expect(collect('api')).toMatchObject({ 'Content-Security-Policy': CSP_RAW, 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' });
    expect(collect('app')['Cache-Control']).toBeUndefined();
  });
});

describe('log', () => {
  it('redacts secrets, secret fields and control characters', () => {
    const out: string[] = [];
    const log = createLog({ scope: 'x', secrets: ['super-secret-token'], write: (_l, line) => { out.push(line); }, now: () => new Date(0) });
    log.info('sign-in super-secret-token', { token: 'abc', nested: { Authorization: 'Bearer q', cookie: 'c', path: '/a' } });
    log.warn('evil\u001b[31m\nforged 2026 line');
    log.error('boom', Object.assign(new Error('could not open super-secret-token'), { code: 'EACCES' }));
    const loop: Record<string, unknown> = {}; loop.self = loop;
    log.info('loop', loop);
    expect(out[0]).toBe('1970-01-01T00:00:00.000Z info  [x] sign-in *** {"token":"***","nested":{"Authorization":"***","cookie":"***","path":"/a"}}');
    expect(out[1]).toBe('1970-01-01T00:00:00.000Z warn  [x] evil [31m forged 2026 line');
    expect(out[2]).toContain('Error EACCES: could not open ***');
    expect(out[3]).toContain('[unserializable]');
    silentLog.info('nothing');
  });
});
