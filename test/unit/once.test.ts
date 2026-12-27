// What is asked for is done once, however often the request arrives; and large files arrive, however often the line is cut.

import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerLive } from '../../server/claude/live.ts';
import { registerSpawn } from '../../server/claude/spawn.ts';
import { createOnce, registerOnce } from '../../server/once.ts';
import { registerPieces } from '../../server/pieces.ts';
import { createRouter } from '../../server/router.ts';
import { HttpError } from '../../server/services.ts';
import type { Log } from '../../server/services.ts';
import { register as registerShells } from '../../server/shells.ts';
import { createUploads } from '../../server/uploads.ts';
import { api, setSoonBack, upload } from '../../client/src/lib/api.ts';

type Any = any;
const log: Log = { info() {}, warn() {}, error() {} };
const cleanup: (() => unknown)[] = [];
afterEach(async () => { vi.unstubAllGlobals(); for (const f of cleanup.splice(0).reverse()) await f(); });
const ID = 'id-0123456789abcdef';

interface Node { port: number; told: string[]; made: string[]; gate?: Promise<unknown>; once: boolean; dir: string; piecesSeen: string[]; answer(req: http.IncomingMessage, res: http.ServerResponse): boolean; restart(): void }
/** A server with the real routes, and in place of Claude, spawning and ptyd something that counts. */
async function server(): Promise<Node> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'deck-once-')), uploads = createUploads({ dataDir: dir }, log, { measure: async (m: unknown) => m, upload: (m: unknown) => m } as Any, {} as Any);
  const n: Node = { port: 0, told: [], made: [], once: true, dir, piecesSeen: [], answer: () => false, restart() {} };
  let router = createRouter(log);
  n.restart = () => {
    router = createRouter(log);
    const services = {
      live: { async send(_sid: string, r: Any) { n.told.push(r.now ? 'now' : r.segments[0].text); await n.gate; if (n.told.at(-1) === 'fails') throw new HttpError(409, 'gone', 'Gone.'); return r.now ? { ok: n.told.length > 1, queued: false, numbers: {} } : { ok: true, queued: false, numbers: { 1: n.told.length } }; } },
      spawn: { async spawn(r: Any) { n.made.push(`session ${r.prompt}`); await n.gate; return { ok: true, shortId: `s${n.made.length}` }; } },
      shells: { async create() { n.made.push('shell'); await n.gate; return { id: `sh${n.made.length}`, host: 'h', cwd: '/', title: '', startedAt: 1, alive: true, cols: 80, rows: 24 }; }, list: () => [] },
      config: { dataDir: dir }, uploads, once: createOnce(),
    } as Any;
    registerLive(router, services); registerSpawn(router, services); registerShells(router, services);
    if (n.once) { registerOnce(router, services.once); registerPieces(router, services, log); }
  };
  n.restart();
  const s = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x'), rest = url.pathname.replace('/api/h/mac/', '');
    if (rest.startsWith('uploads')) n.piecesSeen.push(`${req.method} ${url.searchParams.get('at') ?? ''}`);
    if (!n.answer(req, res)) void router.dispatch(req, res, url, rest);
  });
  const open = new Set<Socket>();
  s.on('connection', c => { open.add(c); c.on('error', () => {}); c.once('close', () => open.delete(c)); });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  n.port = (s.address() as AddressInfo).port;
  cleanup.push(async () => { s.close(); for (const c of open) c.destroy(); uploads.stop(); await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return n;
}
const post = async (n: Node, rest: string, body: unknown): Promise<Any> => (await fetch(`http://127.0.0.1:${n.port}/api/h/mac/${rest}`, { method: 'POST', body: JSON.stringify(body) })).json();
const message = (clientId: string, text = 'deploy it now', o: object = {}) => ({ mode: 'message', segments: [{ t: 'text', text }], clientId, ...o });

describe('on the server', () => {
  it('a message, a session and a shell are done once, also while they are still being done', async () => {
    const n = await server();
    let open = (): void => {};
    n.gate = new Promise<void>(r => { open = r; });
    const all = [message(ID), message(ID)].map(m => post(n, 'sessions/s1/send', m)).concat([1, 2].map(() => post(n, 'spawn', { cwd: '/', prompt: 'go', clientId: ID })), [1, 2].map(() => post(n, 'shells', { cols: 80, rows: 24, clientId: ID })));
    await sleep(100);
    open();
    const [a, b, c, d, e, f] = await Promise.all(all);
    expect([n.told, n.made.sort()]).toEqual([['deploy it now'], ['session go', 'shell']]);
    expect([a, c, e]).toEqual([b, d, f]);
    expect(a).toEqual({ ok: true, queued: false, numbers: { 1: 1 } });
    expect(await post(n, 'sessions/s1/send', message(ID))).toEqual(a); // and afterwards
    expect(n.told).toHaveLength(1);
  });
  it('another id is another request, and one without an id is always done', async () => {
    const n = await server();
    for (const id of ['another-id-1', 'another-id-2', '', 'x', undefined, '../../etc', 'a b c d e f g h']) await post(n, 'sessions/s1/send', message(id as string));
    for (const id of [undefined, 7, null, 'x']) await post(n, 'shells', { cols: 80, rows: 24, clientId: id });
    expect([n.told.length, n.made.length]).toEqual([7, 4]);
  });
  it('what went wrong is told again and not tried again', async () => {
    const n = await server();
    const [a, b] = [await post(n, 'sessions/s1/send', message(ID, 'fails')), await post(n, 'sessions/s1/send', message(ID, 'fails'))];
    expect([a, b, n.told]).toEqual([{ error: 'gone', message: 'Gone.' }, a, ['fails']]);
  });
  it('"send now" is another request than the message, and can be asked for again when it did not work', async () => {
    const n = await server(), now = { ...message(ID), segments: [], now: true };
    expect(await post(n, 'sessions/s1/send', now)).toMatchObject({ ok: false });
    expect(await post(n, 'sessions/s1/send', now)).toMatchObject({ ok: true });
    expect(await post(n, 'sessions/s1/send', now)).toMatchObject({ ok: true });
    await post(n, 'sessions/s1/send', message(ID));
    expect(n.told).toEqual(['now', 'now', 'deploy it now']);
  });
  it('remembers for a while, and no more than so many', async () => {
    const once = createOnce({ keepMs: 40, most: 3 });
    let n = 0;
    const go = (id: string): Promise<number> => once.run('k', id, async () => ++n);
    expect([await go('aaaaaaaa'), await go('aaaaaaaa')]).toEqual([1, 1]);
    expect(once.look('k', 'aaaaaaaa')).toMatchObject({ known: true });
    expect(once.look('other', 'aaaaaaaa')).toMatchObject({ known: false });
    for (const id of ['bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee']) await go(id);
    expect(once.look('k', 'aaaaaaaa').known).toBe(false);
    await sleep(60);
    expect(once.look('k', 'eeeeeeee').known).toBe(false);
    expect(await go('eeeeeeee')).toBe(6);
    const hung = new Promise<number>(() => {});
    void once.run('k', 'ffffffff', () => hung);
    for (let i = 0; i < 10; i++) await go(`gggggggg${i}`);
    expect(once.look('k', 'ffffffff').known).toBe(true); // what is being done is never forgotten
  });
});

/* ------------------------------------------------------------------ the page */

class Xhr {
  upload: Any = {}; status = 0; responseText = ''; onload?: () => void; onerror?: () => void; onabort?: (e?: unknown) => void;
  private url = ''; private method = ''; private headers: Record<string, string> = {}; private q?: http.ClientRequest; private over = false;
  static port = 0;
  open(m: string, u: string) { this.method = m; this.url = u; }
  setRequestHeader(k: string, v: string) { this.headers[k] = v; }
  abort() { if (this.over) return; this.over = true; this.q?.destroy(); this.onabort?.(); }
  send(body: Blob) {
    const fail = () => { if (!this.over) { this.over = true; this.onerror?.(); } };
    const q = this.q = http.request({ host: '127.0.0.1', port: Xhr.port, path: this.url, method: this.method, headers: { ...this.headers, 'content-length': String(body.size) }, agent: false }, res => {
      let t = '';
      res.on('data', d => { t += d; }); res.on('error', fail);
      res.on('end', () => { if (this.over) return; this.over = true; this.status = res.statusCode!; this.responseText = t; this.onload?.(); });
    });
    q.on('error', fail);
    void body.arrayBuffer().then(async b => {
      for (let i = 0; i < b.byteLength && !this.over; i += 64 << 10) { await new Promise(r => q.write(Buffer.from(b.slice(i, i + (64 << 10))), r)); this.upload.onprogress?.({ loaded: Math.min(b.byteLength, i + (64 << 10)) }); }
      q.end(); this.upload.onload?.();
    });
  }
}
/** The page's requests go to the server, except for what `lost` takes: that one arrives, and its answer does not. */
function page(n: Node): { lost: ((method: string, url: string) => 'answer' | 'request' | number | undefined)[]; asked: string[] } {
  const p = { lost: [] as ((method: string, url: string) => 'answer' | 'request' | number | undefined)[], asked: [] as string[] }, real = fetch;
  Xhr.port = n.port;
  vi.stubGlobal('XMLHttpRequest', Xhr);
  vi.stubGlobal('ProgressEvent', class {});
  vi.stubGlobal('fetch', async (u: string, o: Any) => {
    if (/^http/.test(u)) return real(u, o);
    p.asked.push(`${o.method} ${u}`);
    const how = p.lost[0]?.(o.method, u);
    if (how !== undefined) p.lost.shift();
    if (how === 'request') throw new TypeError('Failed to fetch');
    if (typeof how === 'number') return new Response('Bad Gateway', { status: how });
    const r = await real(`http://127.0.0.1:${n.port}${u}`, o);
    if (how === 'answer') { await r.text(); throw new TypeError('Failed to fetch'); }
    return r;
  });
  return p;
}
const sends = (m: string): boolean => m === 'POST';

describe('the page', () => {
  beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0.5); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('a message whose answer was lost is asked for again, is told once, and its answer comes', async () => {
    const n = await server(), p = page(n);
    p.lost.push(m => (sends(m) ? 'answer' : undefined), () => 502);
    expect(await api.send('mac', 's1', message(ID) as Any)).toEqual({ ok: true, queued: false, numbers: { 1: 1 } });
    expect(n.told).toEqual(['deploy it now']);
    expect(p.asked.filter(x => x.includes('/once/send/')).length).toBe(2);
  });
  it('one that never arrived is sent when the hub is back', async () => {
    const n = await server(), p = page(n);
    n.restart();
    await sleep(50);
    vi.spyOn(Date, 'now').mockImplementation(() => 0); // it has been remembering since before: 2 s are the margin
    await sleep(2100);
    p.lost.push(() => 404, () => 'request');
    expect(await api.send('mac', 's1', message(ID) as Any)).toMatchObject({ ok: true });
    expect(n.told).toEqual(['deploy it now']);
  });
  it('a shell and a session are started once', async () => {
    const n = await server(), p = page(n);
    p.lost.push(m => (sends(m) ? 'answer' : undefined));
    expect(await api.createShell('mac', { cols: 80, rows: 24 })).toMatchObject({ id: 'sh1', host: 'mac' });
    p.lost.push(m => (sends(m) ? 'answer' : undefined));
    expect(await api.spawn('mac', { cwd: '/', prompt: 'go' })).toEqual({ ok: true, shortId: 's2' });
    expect(n.made).toEqual(['shell', 'session go']);
  });
  it('a server that started anew meanwhile cannot know: the person is told, and the same words again are the same message', async () => {
    const n = await server(), p = page(n);
    p.lost.push(m => { if (!sends(m)) return undefined; n.told.push('typed, and then it ended'); n.restart(); return 'request'; });
    await expect(api.send('mac', 's1', message(ID) as Any)).rejects.toMatchObject({ code: 'unknown', message: expect.stringMatching(/may have arrived all the same/) });
    expect(n.told).toEqual(['typed, and then it ended']);
    await api.send('mac', 's1', message('person-pressed-enter') as Any);
    await post(n, 'sessions/s1/send', message(ID));
    expect(n.told).toEqual(['typed, and then it ended', 'deploy it now']); // under the id it had
    await api.send('mac', 's1', message('person-sends-it-again') as Any);
    expect(n.told).toHaveLength(3);
  });
  it('a server from before is never sent it twice', async () => {
    const n = await server(), p = page(n);
    n.once = false; n.restart();
    p.lost.push(m => (sends(m) ? 'answer' : undefined));
    await expect(api.send('mac', 's1', message(ID) as Any)).rejects.toMatchObject({ code: 'unknown' });
    expect(n.told).toEqual(['deploy it now']);
  });
  it('what certainly did not arrive is said at once', async () => {
    const n = await server(), p = page(n);
    n.answer = (req, res) => { if (req.method !== 'POST') return false; res.writeHead(503); res.end(JSON.stringify({ error: 'host-offline', message: 'Mac mini is not connected.' })); return true; };
    await expect(api.send('mac', 's1', message(ID) as Any)).rejects.toMatchObject({ code: 'host-offline' });
    expect(p.asked).toHaveLength(1);
  });
  describe('while the hub is updated, and every second request meets the one without servers', () => {
    const OFF = { error: 'host-offline', message: 'Mac mini is not connected. It may be asleep, or the deck is not running there.' };
    const refuse = (n: Node, times: number, body: object = OFF): (() => number) => { let left = times; n.answer = (req, res) => { if (left <= 0) return false; left--; req.resume(); res.writeHead(503); res.end(JSON.stringify(body)); return true; }; return () => times - left; };
    beforeEach(() => setSoonBack(h => h === 'mac'));
    afterEach(() => setSoonBack(() => false));
    it('a message goes out all the same, once', async () => {
      const n = await server(), p = page(n), no = refuse(n, 3);
      expect(await api.send('mac', 's1', message(ID) as Any)).toMatchObject({ ok: true });
      expect([n.told, no(), p.asked.length]).toEqual([['deploy it now'], 3, 4]);
    });
    it('and so does whatever else is asked', async () => {
      const n = await server(); page(n);
      const ok = (status: number, body: object) => { let first = true; n.answer = (req, res) => { req.resume(); res.writeHead(first ? status : 200); res.end(JSON.stringify(first ? body : { ok: true, hits: [], items: [] })); first = false; return true; }; };
      ok(503, OFF); await api.pin('mac', 's1', true);
      ok(503, { error: 'restarting', message: 'The deck is restarting. Try again in a moment.' }); await api.rename('mac', 's1', 'x');
      ok(502, {}); await api.page('mac', { sid: 's1' }); // asking twice is nothing
      ok(502, {}); await expect(api.rename('mac', 's1', 'x')).rejects.toMatchObject({ status: 502 }); // it may have been done
      ok(503, { error: 'restarting', message: 'Mac mini is restarting. It may have received this all the same.' }); await expect(api.rename('mac', 's1', 'x')).rejects.toMatchObject({ code: 'restarting' });
      ok(503, OFF); await expect(api.move({} as Any)).rejects.toMatchObject({ code: 'host-offline' }); // the hub's own
    });
    it('a small file arrives', async () => {
      const n = await server(); page(n);
      let tries = 0; n.answer = (req, res) => { req.resume(); res.writeHead(++tries < 3 ? 503 : 200); res.end(JSON.stringify(tries < 3 ? OFF : { path: '/up/a.txt' })); return true; };
      expect(await upload('mac', new Blob(['hello']), 'a.txt')).toMatchObject({ path: '/up/a.txt' }); expect(tries).toBe(3);
    });
    it('a server that has been away for longer is not waited for', async () => {
      const n = await server(), p = page(n); refuse(n, 99); setSoonBack(() => false);
      await expect(api.send('mac', 's1', message(ID) as Any)).rejects.toMatchObject({ code: 'host-offline' });
      await expect(api.pin('mac', 's1', true)).rejects.toMatchObject({ code: 'host-offline' });
      expect(p.asked).toHaveLength(2);
    });
    it('one whose answer was lost keeps its id, also when the other hub then says that the server is away', async () => {
      const n = await server(), p = page(n);
      let posts = 0; n.answer = (req, res) => { if (req.method !== 'POST' || ++posts < 2) return false; setSoonBack(() => false); req.resume(); res.writeHead(503); res.end(JSON.stringify(OFF)); return true; };
      p.lost.push(m => (sends(m) ? 'answer' : undefined));
      await expect(api.send('mac', 's1', message(ID) as Any)).rejects.toMatchObject({ code: 'unknown', message: expect.stringMatching(/may have arrived all the same/) });
      n.answer = () => false;
      expect(await api.send('mac', 's1', message('person-pressed-enter') as Any)).toMatchObject({ ok: true });
      expect(n.told).toEqual(['deploy it now']); // not a second time
    });
    it('nor when the server starts anew in between, and has forgotten', async () => {
      const n = await server(), p = page(n);
      let posts = 0; n.answer = (req, res) => { if (req.method !== 'POST' || ++posts !== 2) return false; n.restart(); req.resume(); res.writeHead(503); res.end(JSON.stringify(OFF)); return true; };
      p.lost.push(m => (sends(m) ? 'answer' : undefined));
      await expect(api.send('mac', 's1', message(ID) as Any)).rejects.toMatchObject({ code: 'unknown' });
      expect([n.told, posts]).toEqual([['deploy it now'], 2]);
    });
    it('what nobody waits for any more is not asked again', async () => {
      const n = await server(), p = page(n), c = new AbortController(); refuse(n, 99);
      const x = api.item('mac', { sid: 's1' }, 'i1', c.signal); setTimeout(() => c.abort(), 60);
      await expect(x).rejects.toMatchObject({ name: 'AbortError' });
      const asked = p.asked.length; await sleep(500); expect(p.asked).toHaveLength(asked);
    });
  });
  it('an answer that makes no sense is an error and nothing that is kept', async () => {
    const n = await server();
    page(n);
    n.answer = (_q, res) => { res.end('{}'); return true; };
    for (const f of [() => api.limits('mac'), () => api.tokens('mac', 7), () => api.spawnOptions('mac'), () => api.list('mac', '/'), () => api.agents('mac', 's'), () => api.nodes(), () => api.createShell('mac', { cols: 80, rows: 24 })]) await expect(f()).rejects.toMatchObject({ code: 'odd' });
  });
});

describe('large files', () => {
  const read = async (n: Node): Promise<Buffer[]> => Promise.all((await fsp.readdir(path.join(n.dir, 'uploads'), { recursive: true, withFileTypes: true })).filter(f => f.isFile()).map(f => fsp.readFile(path.join(f.parentPath, f.name))));
  const big = (mb: number): Buffer => randomBytes(mb << 20), blob = (b: Buffer): Blob => new Blob([b as Any]);
  const left = async (n: Node): Promise<string[]> => fsp.readdir(path.join(n.dir, 'pieces')).catch(() => []);

  it('go in pieces, and arrive as they are', async () => {
    const n = await server(), data = big(9), seen: number[] = [];
    page(n);
    const r = await upload('mac', blob(data), 'My video.mov', f => seen.push(f));
    expect(r).toMatchObject({ name: 'My video.mov', bytes: data.length, path: expect.stringMatching(/My-video\.mov$/) });
    expect((await read(n))[0]!.equals(data)).toBe(true);
    expect(n.piecesSeen.length).toBeGreaterThan(2);
    expect([seen.every((x, i) => i === 0 || x >= seen[i - 1]!), seen.at(-1)]).toEqual([true, 1]);
    expect(await left(n)).toEqual([]);
  });
  it('small ones, and those for a server from before, go as they always did', async () => {
    const n = await server(), small = randomBytes(1000);
    page(n);
    await upload('mac', blob(small), 'a.bin').catch(() => undefined);
    expect(n.piecesSeen).toEqual(['POST ']);
    n.once = false; n.restart();
    n.answer = (req, res) => { if (!/uploads$/.test(req.url!)) return false; const got: Buffer[] = []; req.on('data', c => got.push(c)); req.on('end', () => { res.end(JSON.stringify({ path: '/old', name: 'b', bytes: Buffer.concat(got).length, mime: 'x' })); }); return true; };
    expect(await upload('mac', blob(big(3)), 'b.bin')).toMatchObject({ path: '/old', bytes: 3 << 20 });
  });
  it('a line that is cut again and again, an answer that is lost and a restart cost a piece each', async () => {
    const n = await server(), data = big(6);
    page(n);
    let k = 0;
    n.answer = (req, res) => {
      if (req.method !== 'POST' || !req.url!.includes('pieces')) return false;
      k++;
      if (k === 2) { let got = 0; req.on('data', c => { got += c.length; if (got > 100_000) req.socket.destroy(); }); return true; } // in the middle, and nothing was kept
      if (k === 3) { res.writeHead(502); res.end('Bad Gateway'); return true; }
      if (k === 4) { n.restart(); req.resume(); res.writeHead(503); res.end(JSON.stringify({ error: 'restarting', message: 'x' })); return true; }
      if (k === 5) { res.end = ((..._a: unknown[]) => { res.socket!.destroy(); return res; }) as Any; } // done, and nobody hears of it
      return false;
    };
    expect(await upload('mac', blob(data), 'v.mov')).toMatchObject({ bytes: data.length });
    const files = await read(n);
    expect([files.length, files[0]!.equals(data)]).toEqual([1, true]);
    expect(k).toBeGreaterThan(5);
  });
  it('the answer to the last piece may be lost as well: the file is kept once', async () => {
    const n = await server(), data = big(2);
    page(n);
    let cut = false;
    n.answer = (req, res) => {
      const at = Number(new URL(req.url!, 'http://x').searchParams.get('at'));
      if (req.method === 'POST' && !cut && at + Number(req.headers['content-length']) === data.length) { cut = true; res.end = ((..._a: unknown[]) => { res.socket!.destroy(); return res; }) as Any; }
      return false;
    };
    expect(await upload('mac', blob(data), 'v.mov')).toMatchObject({ bytes: data.length });
    expect([cut, (await read(n)).length, (await read(n))[0]!.equals(data)]).toEqual([true, 1, true]);
  });
  it('what cannot work is said, and one that is given up stops', async () => {
    const n = await server();
    page(n);
    n.answer = (_q, res) => { res.writeHead(507); res.end(JSON.stringify({ error: 'disk-full', message: 'The disk is full.' })); return true; };
    await expect(upload('mac', blob(big(2)), 'v.mov')).rejects.toMatchObject({ status: 507, message: 'The disk is full.' });
    n.answer = () => false;
    const stop = new AbortController(), p = upload('mac', blob(big(40)), 'v.mov', f => { if (f > 0.1) stop.abort(); }, stop.signal);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await sleep(50);
    const before = n.piecesSeen.length;
    await sleep(600);
    expect(n.piecesSeen.length).toBe(before);
  });
  it('the server takes nothing that cannot be right', async () => {
    const n = await server(), go = async (rest: string, body: string, o: object = {}): Promise<[number, Any]> => { const r = await fetch(`http://127.0.0.1:${n.port}/api/h/mac/uploads/pieces/${rest}`, { method: 'POST', body, ...o }); return [r.status, await r.json()]; };
    for (const bad of ['short?at=0&size=3', `${'x'.repeat(20)}?at=-1&size=3`, `${'x'.repeat(20)}?at=4&size=3`, `${'x'.repeat(20)}?at=0&size=0`, `${'x'.repeat(20)}?at=0`, `${'x'.repeat(20)}?at=1e3&size=3`]) expect([bad, (await go(bad, 'abc'))[0]]).toEqual([bad, 400]);
    expect((await go(`${'y'.repeat(20)}?at=0&size=${65 << 20}`, 'abc'))[0]).toBe(413);
    expect((await go(`${'z'.repeat(20)}?at=0&size=2`, 'abc'))[0]).toBe(400); // more than there is
    expect(await go(`${'w'.repeat(20)}?at=2&size=6`, 'cd')).toEqual([200, { have: 0 }]); // it is not there yet
    expect(await go(`${'w'.repeat(20)}?at=0&size=6`, 'abc')).toEqual([200, { have: 3 }]);
    expect(await go(`${'w'.repeat(20)}?at=1&size=6`, 'bcde')).toEqual([200, { have: 5 }]); // only what is new of it
    const [status, { result }] = await go(`${'w'.repeat(20)}?at=5&size=6`, 'f', { headers: { 'x-file-name': encodeURIComponent('../a b.txt') } });
    expect([status, result.name, await fsp.readFile(result.path, 'utf8'), path.basename(result.path).endsWith('-a-b.txt')]).toEqual([200, 'a b.txt', 'abcdef', true]);
  });
});
