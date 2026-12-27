import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubNodes } from '../../server/hubnodes.ts';
import type { HubNodes, HubNodesOptions } from '../../server/hubnodes.ts';
import { silentLog } from '../../server/log.ts';
import { createPeers } from '../../server/peers.ts';
import { HOP_HEADER, call, clean, config, enter, folder, hub, knock, knocking, node, pair, round, sleep, socket, status, until } from './hubrig.ts';
import type { Any } from './hubrig.ts';

afterEach(clean);

/** Without any connection: what codes and the file do. */
function bare(dir: string, o: HubNodesOptions = {}, hosts: Any[] = []): HubNodes {
  const c = { ...config(dir, { peers: hosts }), origin: 'https://hub.example' };
  return createHubNodes(c, silentLog, createPeers(c, silentLog), o);
}
const why = (f: () => unknown): [number, string, string] | null => { try { f(); return null; } catch (e) { const x = e as { status: number; code: string; message: string }; return [x.status, x.code, x.message]; } };
const file = (dir: string): Any => JSON.parse(readFileSync(join(dir, 'nodes.json'), 'utf8'));
const asRoot = process.getuid?.() === 0;

describe('codes', () => {
  it('are ten letters nobody mistakes for others, shown in two halves, with the address of the hub', () => {
    const n = bare(folder());
    for (let i = 0; i < 50; i++) expect(n.invite().code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    const i = n.invite();
    expect(i.hub).toBe('https://hub.example');
    expect(i.expiresAt - i.madeAt).toBe(10 * 60_000);
    expect(i.expiresAt - Date.now()).toBeGreaterThan(9.9 * 60_000);
    expect(i.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000);
  });

  it('are good however they are typed, once', () => {
    const n = bare(folder());
    for (const [i, type] of [(c: string) => c, (c: string) => c.toLowerCase(), (c: string) => c.replace('-', ''), (c: string) => ` ${c.replace('-', ' ')} `, (c: string) => c.replaceAll('0', 'o').replaceAll('1', 'l')].entries()) {
      const { code } = n.invite();
      expect(n.join({ code: type(code), id: `mac${i}`, name: 'Mac' }, 'a')).toMatchObject({ id: `mac${i}` });
      expect(why(() => n.join({ code, id: `mac${i}`, name: 'Mac' }, 'b'))?.[1]).toBe('bad-code');
    }
  });

  it('wrong, used, expired and cancelled ones cannot be told apart', () => {
    let now = 1e12;
    const n = bare(folder(), { now: () => now });
    const used = n.invite().code, cancelled = n.invite().code, old = n.invite().code;
    n.join({ code: used, id: 'a', name: '' }, 'x');
    n.cancel(cancelled);
    now += 10 * 60_000;
    const all = [used, cancelled, old, 'AAAAA-AAAAA', '', undefined, 7, null, {}, 'x'.repeat(5000)].map((code, i) => why(() => n.join({ code, id: 'b', name: 'B' }, `from ${i}`)));
    expect(new Set(all.map(x => JSON.stringify(x))).size).toBe(1);
    expect(all[0]).toEqual([403, 'bad-code', 'That code is not right, or its time is up. Get a new one on the hub.']);
    for (const body of [null, undefined, 'text', [], 5]) expect(why(() => n.join(body, 'y'))?.[1]).toBe('bad-code');
  });

  it('are five at a time: the oldest gives way', () => {
    const n = bare(folder()), codes = Array.from({ length: 7 }, () => n.invite().code);
    expect(codes.map((code, i) => !why(() => n.join({ code, id: `m${i}`, name: '' }, `f${i}`)))).toEqual([false, false, true, true, true, true, true]);
  });

  it('cannot be tried for long, from one address or from many; the right one gets through whatever others try', () => {
    let now = 1e12;
    const n = bare(folder(), { now: () => now, limit: { max: 3, windowMs: 60_000 }, limitAll: { max: 7, windowMs: 60_000 } });
    for (let i = 0; i < 3; i++) expect(why(() => n.join({ code: 'WRONG', id: 'a' }, 'one'))?.[0]).toBe(403);
    expect(why(() => n.join({ code: 'WRONG', id: 'a' }, 'one'))?.[1]).toBe('too-many-attempts');
    expect(n.join({ code: n.invite().code, id: 'a' }, 'one')).toMatchObject({ id: 'a' }); // it may be another machine behind the same address
    for (let i = 0; i < 4; i++) expect(why(() => n.join({ code: 'WRONG', id: 'a' }, `n${i}`))?.[0]).toBe(403);
    try { n.join({ code: 'WRONG', id: 'b' }, 'fresh'); expect.unreachable(); } catch (e) { expect(e).toMatchObject({ status: 429, retryAfterSec: 60 }); }
    expect(n.join({ code: n.invite().code, id: 'b' }, 'fresh')).toMatchObject({ id: 'b' });
    now += 60_000;
    expect(why(() => n.join({ code: 'WRONG', id: 'a' }, 'one'))?.[0]).toBe(403);
  });
});

describe('joining', () => {
  it('writes down who it is and a digest of the key, for nobody else to read', () => {
    const dir = folder(), n = bare(dir), { id, key } = n.join({ code: n.invite().code, id: 'mac-mini', name: ' Mac\u202e\n mini ' }, 'x');
    expect([id, key.length]).toEqual(['mac-mini', 43]);
    const text = readFileSync(join(dir, 'nodes.json'), 'utf8');
    expect(text).not.toContain(key);
    expect(file(dir).nodes).toEqual([{ id: 'mac-mini', name: 'Mac mini', key: expect.stringMatching(/^[0-9a-f]{64}$/), joinedAt: expect.any(Number) }]);
    expect(statSync(join(dir, 'nodes.json')).mode & 0o777).toBe(0o600);
    expect(n.list()).toEqual([{ id: 'mac-mini', name: 'Mac mini', joinedAt: expect.any(Number), keyAt: n.list()[0]!.joinedAt, online: false }]);
    expect(bare(dir).list()).toEqual(n.list());
  });

  it('refuses an id that cannot be used or belongs to a configured machine, and the code stays good', () => {
    const n = bare(folder(), {}, [{ id: 'server', name: 'Server', url: 'http://server:7433', token: 't' }]), { code } = n.invite();
    for (const id of [undefined, '', 'self', 'A', 'a/b', '../x', 'x'.repeat(33), 7, '__proto__'.toUpperCase()]) expect([id, why(() => n.join({ code, id, name: 'x' }, 'a'))?.[1]]).toEqual([id, 'bad-id']);
    expect(why(() => n.join({ code, id: 'server', name: 'x' }, 'a'))?.slice(0, 2)).toEqual([409, 'id-taken']);
    expect(n.join({ code, id: 'fine', name: 'x' }, 'a')).toMatchObject({ id: 'fine' });
  });

  it('again takes the place of the old key, and keeps the place in the list', async () => {
    const { h, n } = await pair('mac'), other = await node('desktop');
    enter(h, other);
    await until(() => status(h, 'desktop') === 'online');
    const before = n.joined(), since = h.nodes.list()[0]!.joinedAt, ws = await socket(h.port, 'mac'), gone = new Promise<number>(r => ws.once('close', r));
    const { madeAt } = h.nodes.invite('mac'), now = enter(h, n);
    expect(now.key).not.toBe(before.key);
    await gone; // the old connection ended at once
    await until(() => n.uplink.state().status === 'online' && status(h, 'mac') === 'online');
    expect(await knock(h.port, knocking(before))).toBe(401);
    expect(h.nodes.list().map(x => [x.id, x.joinedAt === since, x.keyAt >= madeAt])).toEqual([['mac', true, true], ['desktop', false, false]]); // the page knows which one came with a code
    expect((await call(h.port, '/x/mac/a')).status).toBe(200);
  });

  it('is in the order that was chosen, also after a restart; one that joins comes last', () => {
    const dir = folder(), c = config(dir, { peers: [] }), peers = createPeers(c, silentLog), n = createHubNodes(c, silentLog, peers), add = (id: string) => n.join({ code: n.invite().code, id, name: id }, 'a');
    const ids = (x: HubNodes = n): string[] => x.list().map(r => r.id);
    for (const id of ['mac', 'desktop', 'pc']) add(id);
    expect(ids()).toEqual(['mac', 'desktop', 'pc']);
    n.order(['desktop', 'nobody', 'desktop']); // what it does not name keeps its place behind
    expect(ids()).toEqual(['desktop', 'mac', 'pc']);
    expect(peers.list().map(p => p.id)).toEqual(['desktop', 'mac', 'pc']); // what a page is told first
    add('pi');
    expect([ids(), ids(bare(dir))]).toEqual([['desktop', 'mac', 'pc', 'pi'], ['desktop', 'mac', 'pc', 'pi']]);
    n.invite('mac'); n.order([]);
    expect(n.join({ code: n.invite('mac').code, id: 'mac', name: 'Mac' }, 'a')).toMatchObject({ id: 'mac' });
    n.remove('pc');
    expect(ids(bare(dir))).toEqual(['desktop', 'mac', 'pi']);
  });

  it.skipIf(asRoot)('an order that cannot be written down is none', () => {
    const dir = folder(), n = bare(dir);
    for (const id of ['mac', 'desktop']) n.join({ code: n.invite().code, id, name: id }, 'a');
    chmodSync(dir, 0o500);
    try { expect(why(() => n.order(['desktop']))?.slice(0, 2)).toEqual([507, 'not-saved']); } finally { chmodSync(dir, 0o700); }
    expect(n.list().map(r => r.id)).toEqual(['mac', 'desktop']);
  });

  it('a code for a new machine takes the place of none that is here; one for a machine is for that one', () => {
    const n = bare(folder());
    n.join({ code: n.invite().code, id: 'mac', name: 'Mac' }, 'a');
    const { code } = n.invite(), before = n.list()[0]!;
    expect(why(() => n.join({ code, id: 'mac', name: 'Evil' }, 'a'))?.slice(0, 2)).toEqual([409, 'known']);
    expect(n.list()).toEqual([before]);
    expect(n.join({ code, id: 'desktop', name: 'Desktop' }, 'a')).toMatchObject({ id: 'desktop' }); // it is still good
    const again = n.invite('mac').code;
    expect(why(() => n.join({ code: again, id: 'third', name: 'x' }, 'a'))?.slice(0, 2)).toEqual([409, 'other-server']);
    expect(why(() => n.join({ code: again, id: 'desktop', name: 'x' }, 'a'))?.[1]).toBe('other-server');
    expect(n.join({ code: again, id: 'mac', name: 'x' }, 'a')).toMatchObject({ id: 'mac' });
    expect(why(() => n.invite('nobody'))?.slice(0, 2)).toEqual([404, 'unknown-host']);
    expect(n.list().map(x => [x.id, x.name])).toEqual([['mac', 'Mac'], ['desktop', 'Desktop']]);
  });

  it('refuses an id every object has something under, also one that is written down', () => {
    const dir = folder(), key = 'a'.repeat(64);
    writeFileSync(join(dir, 'nodes.json'), JSON.stringify({ nodes: [{ id: 'constructor', key, name: 'x' }, { id: 'ok', key: 'b'.repeat(64), name: 'ok' }] }));
    const n = bare(dir), { code } = n.invite();
    expect(n.list().map(x => x.id)).toEqual(['ok']);
    expect(why(() => n.join({ code, id: 'constructor', name: 'x' }, 'a'))?.slice(0, 2)).toEqual([400, 'bad-id']);
    expect(n.join({ code, id: 'builder', name: 'x' }, 'a')).toMatchObject({ id: 'builder' });
  });

  it.skipIf(asRoot)('gives no key that it cannot write down, and says so; the code is good once it can', () => {
    const dir = folder(), n = bare(dir), { code } = n.invite();
    chmodSync(dir, 0o500);
    try { expect(why(() => n.join({ code, id: 'mac', name: 'x' }, 'a'))?.slice(0, 2)).toEqual([507, 'not-saved']); } finally { chmodSync(dir, 0o700); }
    expect(n.list()).toEqual([]);
    expect(n.join({ code, id: 'mac', name: 'x' }, 'a')).toMatchObject({ id: 'mac' });
  });

  it('does so when the folder is gone as well', () => {
    const dir = folder(), sub = join(dir, 'data');
    mkdirSync(sub);
    const n = bare(sub), { code } = n.invite();
    rmSync(sub, { recursive: true });
    expect(why(() => n.join({ code, id: 'mac', name: 'x' }, 'a'))?.[1]).toBe('not-saved');
    mkdirSync(sub);
    expect(n.join({ code, id: 'mac', name: 'x' }, 'a')).toMatchObject({ id: 'mac' });
  });

  it('a damaged file is kept aside, and one entry that makes no sense costs only itself', () => {
    for (const text of ['', '{', 'null', '[]', '{"nodes":7}', '\u0000\u0000']) {
      const dir = folder();
      writeFileSync(join(dir, 'nodes.json'), text);
      const n = bare(dir);
      expect(n.list()).toEqual([]);
      const aside = readdirSync(dir).filter(f => f.startsWith('nodes.json.damaged-'));
      expect(aside.map(f => readFileSync(join(dir, f), 'utf8'))).toEqual([text]);
      expect(n.join({ code: n.invite().code, id: 'mac', name: 'x' }, 'a')).toMatchObject({ id: 'mac' });
    }
    const dir = folder(), key = 'a'.repeat(64);
    writeFileSync(join(dir, 'nodes.json'), JSON.stringify({ nodes: [null, 7, { id: 'A b', key }, { id: 'x', key: 'short' }, { id: 'ok', key, name: 5, joinedAt: 'x', lastSeen: -1 }, { id: 'ok', key }, { id: 'self', key }, { id: 'two', key: 'b'.repeat(64), name: 'Two', joinedAt: 5, lastSeen: 6, evil: 1 }] }));
    expect(bare(dir).list()).toEqual([{ id: 'ok', name: 'ok', joinedAt: expect.any(Number), keyAt: expect.any(Number), online: false }, { id: 'two', name: 'Two', joinedAt: 5, keyAt: 5, lastSeen: 6, online: false }]);
  });

  it.skipIf(asRoot)('a damaged file that cannot be moved away is never written over', () => {
    const dir = folder();
    writeFileSync(join(dir, 'nodes.json'), 'rescue me');
    chmodSync(dir, 0o500);
    const n = bare(dir);
    chmodSync(dir, 0o700);
    expect(why(() => n.join({ code: n.invite().code, id: 'mac', name: 'x' }, 'a'))?.[1]).toBe('not-saved');
    expect(readFileSync(join(dir, 'nodes.json'), 'utf8')).toBe('rescue me');
  });
});

describe('uplinks', () => {
  it('a node is online as soon as it connects, under its access token alone', async () => {
    const { h, n } = await pair('mac');
    expect(h.nodes.list()).toEqual([{ id: 'mac', name: 'Machine mac', joinedAt: expect.any(Number), keyAt: expect.any(Number), online: true, lastSeen: expect.any(Number), version: 'abc1234', platform: 'linux' }]);
    const r = await call(h.port, '/x/mac/some/thing?a=1', { headers: { cookie: 'deck_7433=secret', authorization: 'Bearer browser' } });
    expect([r.status, r.json]).toEqual([200, { ok: 1 }]);
    const q = n.seen.at(-1)!;
    expect([q.url, q.headers.host, q.headers[HOP_HEADER], q.headers.cookie]).toEqual(['/api/h/self/some/thing?a=1', 'localhost', '1', undefined]);
    expect(q.headers.authorization).not.toContain(n.config.token);
    expect(q.headers.authorization).not.toContain(n.joined().key);
    expect(await round(await socket(h.port, 'mac'))).toBeLessThan(500);
    expect(h.changes).toBeGreaterThanOrEqual(2);
  });

  it('carries large uploads and downloads for the browser, past a download that it does not read', async () => {
    const big = Buffer.alloc(9 << 20, 'deck');
    const { h } = await pair('mac', { node: { on: (q, s) => { if (q.method === 'POST') { let n = 0; q.on('data', (c: Buffer) => { n += c.length; }); q.on('end', () => s.end(JSON.stringify({ n }))); } else if (q.url!.endsWith('/stall')) { const more = (): void => { while (!s.destroyed && s.write(big.subarray(0, 65_536))); s.once('drain', more); }; more(); } else s.end(big); } } });
    const stalled = request({ host: '127.0.0.1', port: h.port, path: '/x/mac/stall', agent: false }, res => { res.on('error', () => {}); });
    stalled.on('error', () => {}); stalled.end();
    const ws = await socket(h.port, 'mac');
    const all = await Promise.all([call(h.port, '/x/mac/file'), call(h.port, '/x/mac/uploads', { method: 'POST', body: big }), call(h.port, '/x/mac/file'), call(h.port, '/x/mac/uploads', { method: 'POST', body: big })]);
    expect(all.map(r => [r.status, r.json?.n ?? r.text.length])).toEqual([[200, big.length], [200, big.length], [200, big.length], [200, big.length]]);
    for (let i = 0; i < 10; i++) expect(await round(ws)).toBeLessThan(500);
    stalled.destroy();
  });

  it('refuses what it has to', async () => {
    const h = await hub(), n = await node('mac', { start: false }), j = enter(h, n), other = enter(h, await node('desktop', { start: false }));
    expect(await knock(h.port, {})).toBe(401);
    expect(await knock(h.port, knocking({ id: 'mac', key: 'x'.repeat(43) }))).toBe(401);
    expect(await knock(h.port, knocking({ id: 'mac', key: file(h.dir).nodes[0].key }))).toBe(401); // what is in the file lets nobody in
    expect(await knock(h.port, knocking({ id: 'nobody', key: j.key }))).toBe(401);
    expect(await knock(h.port, knocking({ id: 'desktop', key: j.key }))).toBe(409);
    expect(await knock(h.port, knocking({ id: 'mac', key: other.key }))).toBe(409);
    expect(await knock(h.port, knocking(j, { 'x-deck-access': '' }))).toBe(400);
    expect(await knock(h.port, knocking(j, { 'x-deck-access': 'short' }))).toBe(400);
    expect(await knock(h.port, knocking(j, { 'x-deck-protocol': 'x' }))).toBe(400);
    expect(h.nodes.list()[0]!.problem).toBeUndefined();
    expect(await knock(h.port, knocking(j, { 'x-deck-protocol': '0' }))).toBe(426);
    expect(h.nodes.list()[0]!.problem).toBe('It needs an update before it can connect.');
    expect(await knock(h.port, knocking(j, { 'x-deck-protocol': '2' }))).toBe(503); // the hub is the one that is behind
    expect(h.nodes.list().map(x => x.online)).toEqual([false, false]);
    expect(await knock(h.port, knocking(j))).toBe(101);
    await until(() => h.nodes.list()[0]!.problem === undefined);
    h.nodes.remove('mac');
    expect(await knock(h.port, knocking(j))).toBe(401);
    await h.nodes.stop();
    expect(await knock(h.port, knocking(other))).toBe(503);
  });

  it('a removed node is gone at once, with everything that went through it, and stays gone', async () => {
    const { h, n } = await pair('mac'), ws = await socket(h.port, 'mac'), gone = new Promise(r => ws.once('close', r));
    h.nodes.remove('mac');
    expect([h.nodes.list(), h.peers.has('mac'), h.peers.list()]).toEqual([[], false, []]);
    await gone;
    expect((await call(h.port, '/x/mac/a')).json.error).toBe('unknown-host');
    await until(() => n.uplink.state().status === 'refused');
    expect(n.uplink.state().error).toBe('The hub does not know this server. Join it again.');
    expect(file(h.dir).nodes).toEqual([]);
    expect(why(() => h.nodes.remove('mac'))?.[0]).toBe(404);
  });

  it.skipIf(asRoot)('is gone even when that cannot be written down, which is said and tried again', async () => {
    const { h, n } = await pair('mac', { hub: { nodes: { retryMs: 30 } } });
    chmodSync(h.dir, 0o500);
    try {
      expect(why(() => h.nodes.remove('mac'))?.slice(0, 2)).toEqual([507, 'not-saved']);
      await until(() => n.uplink.state().status === 'refused');
      expect(file(h.dir).nodes.length).toBe(1);
    } finally { chmodSync(h.dir, 0o700); }
    await until(() => file(h.dir).nodes.length === 0);
  });

  it('a second connection of the same node takes the place of the first at once', async () => {
    const { h, n, w } = await pair('mac'), ws = await socket(h.port, 'mac'), gone = new Promise(r => ws.once('close', r));
    const offline: string[] = [], look = setInterval(() => offline.push(status(h, 'mac')!), 2);
    w.freeze(true); // the first one is dead, and the hub does not know it yet
    const twin = await node('mac', { dir: n.dir }); // the same machine, started again
    await until(() => twin.uplink.state().status === 'online');
    w.freeze(false);
    await gone;
    await until(() => twin.seen.length > 0 || call(h.port, '/x/mac/now').then(r => r.status === 200 && twin.seen.length > 0));
    clearInterval(look);
    expect(new Set(offline)).toEqual(new Set(['online']));
    expect(h.nodes.list()).toHaveLength(1);
  });

  it('a node that leaves is offline at once, and what it was asked is answered', async () => {
    const { h, n } = await pair('mac', { node: { on: () => { /* never answers */ } } });
    const [get, post] = [call(h.port, '/x/mac/slow'), call(h.port, '/x/mac/send', { method: 'POST', body: '{}' })];
    await until(() => n.seen.length === 2);
    const t0 = performance.now();
    await n.uplink.stop();
    const [a, b] = await Promise.all([get, post]);
    expect([a.status, a.json.error, b.status, b.json.message]).toEqual([503, 'host-offline', 502, 'Machine mac stopped answering. It may have received this all the same.']);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(h.peers.list()[0]).toMatchObject({ id: 'mac', status: 'offline', error: 'Machine mac is not connected. It may be asleep, or the deck is not running there.', platform: 'linux' });
    const r = await call(h.port, '/x/mac/a');
    expect([r.status, r.json.error, r.ms < 200]).toEqual([503, 'host-offline', true]);
    expect(h.nodes.list()[0]).toMatchObject({ online: false, lastSeen: expect.any(Number), version: 'abc1234', platform: 'linux' });
  });

  it('more connections than one node may have are refused, and it stays online', async () => {
    const { h } = await pair('mac', { hub: { nodes: { link: { maxStreams: 20 } }, peers: { pollMs: 20 } } });
    const all = await Promise.all(Array.from({ length: 19 }, () => socket(h.port, 'mac')));
    let busy = 0;
    const kept = [];
    for (let i = 0; i < 6; i++) { try { kept.push(await socket(h.port, 'mac')); } catch { busy++; } }
    expect(busy).toBeGreaterThan(3);
    const r = await call(h.port, '/x/mac/a');
    expect([r.status, r.json.error, r.json.message]).toEqual([503, 'host-busy', 'Machine mac has too many connections open. Try again in a moment.']);
    await sleep(150); // probes that find no room say nothing about the machine
    expect(status(h, 'mac')).toBe('online');
    for (const ws of [...all, ...kept]) ws.close();
    await until(async () => (await call(h.port, '/x/mac/a')).status === 200);
  });

  it('two machines with one id and key do not take turns: the one that was there first stays, and the page is told', async () => {
    const h = await hub(), first = await node('mac', { up: { refusedMs: 60_000 } });
    enter(h, first);
    await until(() => status(h, 'mac') === 'online');
    const copy = await node('mac', { dir: first.dir }); // the same id and key, another process: a copied machine
    await until(() => copy.uplink.state().status === 'online');
    await until(() => copy.uplink.state().status === 'refused', 15_000); // the first one came back
    await until(() => first.uplink.state().status === 'online');
    expect(h.nodes.list()[0]!.problem).toBe('Two machines use this id. Join one of them again.');
    for (let i = 0; i < 5; i++) { expect([first.uplink.state().status, (await call(h.port, '/x/mac/a')).status]).toEqual(['online', 200]); await sleep(60); }
    expect(copy.seen.length).toBe(0);
    enter(h, first); // the copy's key is over
    await until(() => first.uplink.state().status === 'online' && h.nodes.list()[0]!.problem === undefined);
  }, 30_000);

  it('a server that is started again takes its own place, as often as it likes', async () => {
    const h = await hub(), dir = folder();
    let n = await node('mac', { dir });
    enter(h, n);
    for (let i = 0; i < 4; i++) {
      await until(() => n.uplink.state().status === 'online');
      const old = n;
      n = await node('mac', { dir }); // it is there before the hub has noticed that the old one has gone
      await until(() => n.uplink.state().status === 'online');
      await old.uplink.stop();
    }
    await sleep(100);
    expect([n.uplink.state().status, h.nodes.list()[0]!.problem]).toEqual(['online', undefined]);
  });

  it('one that connects again and again is held off, and costs nobody else anything', async () => {
    const h = await hub({ nodes: { limitUp: { max: 3, windowMs: 60_000 }, soonMs: 50 } }), n = await node('mac', { start: false }), j = enter(h, n), other = await node('desktop');
    enter(h, other);
    await until(() => status(h, 'desktop') === 'online');
    const before = statSync(join(h.dir, 'nodes.json')).mtimeMs;
    const all = [];
    for (let i = 0; i < 6; i++) all.push(await knock(h.port, knocking(j)));
    expect(all).toEqual([101, 101, 101, 429, 429, 429]);
    expect((await call(h.port, '/x/desktop/a')).status).toBe(200);
    await until(() => statSync(join(h.dir, 'nodes.json')).mtimeMs > before); // once, a while later
    expect(file(h.dir).nodes[0].lastSeen).toEqual(expect.any(Number));
  });

  it('survives its own restart: the nodes come back by themselves, in the same order', async () => {
    const h = await hub(), a = await node('aa'), b = await node('bb');
    enter(h, a); enter(h, b);
    await until(() => status(h, 'aa') === 'online' && status(h, 'bb') === 'online');
    await h.stop();
    await until(() => a.uplink.state().status === 'connecting');
    const again = await hub({ dir: h.dir, port: h.port });
    expect(again.nodes.list().map(n => [n.id, n.platform, typeof n.lastSeen])).toEqual([['aa', 'linux', 'number'], ['bb', 'linux', 'number']]);
    await until(() => status(again, 'aa') === 'online' && status(again, 'bb') === 'online');
    expect((await call(again.port, '/x/bb/a')).status).toBe(200);
  });
});

describe('names', () => {
  it('the one a person chose on the node wins, and is remembered', async () => {
    const { h, n } = await pair('mac');
    n.info.name = 'Kitchen'; n.info.named = true;
    await until(() => h.nodes.list()[0]!.name === 'Kitchen' && file(h.dir).nodes[0].name === 'Kitchen');
    await h.stop();
    expect(bare(h.dir).list()[0]!.name).toBe('Kitchen');
  });

  it('no two read the same: a name that another has is shown with the id, from wherever it comes', async () => {
    const h = await hub(), mac = await node('mac'), twin = await node('twin');
    enter(h, mac); enter(h, twin);
    Object.assign(mac.info, { name: 'Mac mini', named: true });
    await until(() => h.nodes.list()[0]!.name === 'Mac mini');
    Object.assign(twin.info, { name: ' mac\u202e MINI', named: true });
    await until(() => h.nodes.list()[1]!.name === 'mac MINI (twin)');
    expect(h.peers.list().map(p => p.name)).toEqual(['Mac mini', 'mac MINI (twin)']); // and so does /api/me
    await expect(h.nodes.rename('twin', 'Mac  mini')).rejects.toMatchObject({ status: 400, message: 'Another server is called that.' });
    await h.nodes.rename('mac', 'Mac mini'); // its own is fine
    const third = h.nodes.invite();
    h.nodes.join({ code: third.code, id: 'third', name: 'Mac Mini' }, 'x');
    expect(h.nodes.list()[2]!.name).toBe('Mac Mini (third)');
    Object.assign(mac.info, { name: 'Kitchen' });
    await until(() => h.nodes.list()[0]!.name === 'Kitchen');
    await until(() => h.nodes.list()[1]!.name === 'mac MINI (twin)'); // the third has it now
    h.nodes.remove('third');
    await until(() => h.nodes.list()[1]!.name === 'mac MINI');
  });

  it('renaming goes through the node\'s own settings, and what it says against a name is passed on', async () => {
    const { h, n } = await pair('mac');
    await h.nodes.rename('mac', ' Studio ');
    expect([n.settings, h.nodes.list()[0]!.name, h.peers.list()[0]!.name]).toEqual([[{ name: 'Studio' }], 'Studio', 'Studio']);
    await expect(h.nodes.rename('mac', 'bad')).rejects.toMatchObject({ status: 400, message: 'Not that one.' });
    await expect(h.nodes.rename('mac', ' \n ')).rejects.toMatchObject({ status: 400 });
    await expect(h.nodes.rename('nobody', 'x')).rejects.toMatchObject({ status: 404 });
    await sleep(100);
    expect(h.nodes.list()[0]!.name).toBe('Studio');
  });

  it('a name given while it is away is kept, and the node hears about it when it is back', async () => {
    const { h, n } = await pair('mac');
    n.info.name = 'Old'; n.info.named = true;
    await until(() => h.nodes.list()[0]!.name === 'Old');
    await n.uplink.stop();
    await until(() => status(h, 'mac') === 'offline');
    await h.nodes.rename('mac', 'New');
    expect([h.nodes.list()[0]!.name, h.peers.list()[0]!.name]).toEqual(['New', 'New']);
    await h.stop();
    const again = await hub({ dir: h.dir, port: h.port });
    expect(again.nodes.list()[0]!.name).toBe('New');
    const back = await node('mac', { dir: n.dir });
    back.write({ ...n.joined(), url: again.url });
    Object.assign(back.info, { name: 'Old', named: true });
    await until(() => back.settings.length > 0);
    await until(() => again.peers.list()[0]!.name === 'New' && file(h.dir).nodes[0].wish === undefined);
    await sleep(100);
    expect([back.settings, again.nodes.list()[0]!.name]).toEqual([[{ name: 'New' }], 'New']);
  });
});
