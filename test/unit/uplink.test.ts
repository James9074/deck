import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttps } from 'node:https';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { parseJoined } from '../../server/uplink.ts';
import { after, call, clean, enter, folder, hub, listen, node, pair, round, sleep, socket, status, until, unlisten, wire } from './hubrig.ts';
import type { Any, TestNode } from './hubrig.ts';

afterEach(clean);

const KEY = 'k'.repeat(43);
const state = (n: TestNode): [string, string | undefined] => { const s = n.uplink.state(); return [s.status, s.error]; };
/** Says `code` to every uplink. */
async function refuser(code: () => number): Promise<{ port: number; asked: () => number; server: Server }> {
  let asked = 0;
  const server = createServer();
  server.on('upgrade', (_q, s) => { asked++; s.end(`HTTP/1.1 ${code()} No\r\nLocation: https://elsewhere.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); });
  return { port: await listen(server), asked: () => asked, server };
}

describe('hub.json', () => {
  it('appears while the server runs, changes and goes away: no restart', async () => {
    const a = await hub(), b = await hub(), n = await node('mac');
    expect(n.uplink.state()).toEqual({ status: 'off' });
    enter(a, n);
    await until(() => status(a, 'mac') === 'online');
    expect(n.uplink.state()).toEqual({ status: 'online', hub: a.url, since: expect.any(Number) });
    const ws = await socket(a.port, 'mac'), gone = new Promise(r => ws.once('close', r));
    enter(b, n);
    await until(() => status(b, 'mac') === 'online' && status(a, 'mac') === 'offline');
    await gone;
    expect(n.uplink.state()).toMatchObject({ status: 'online', hub: b.url });
    n.write(null);
    await until(() => status(b, 'mac') === 'offline');
    expect(n.uplink.state()).toEqual({ status: 'off', since: expect.any(Number) });
    enter(b, n);
    await until(() => status(b, 'mac') === 'online');
  });

  it('is found by looking when the watcher says nothing, and put in place by a rename', async () => {
    const h = await hub(), n = await node('mac', { up: { lookMs: 100 } }), j = enter(h, n);
    n.write(null);
    writeFileSync(join(n.dir, 'other'), JSON.stringify(j));
    await until(() => n.uplink.state().status === 'off');
    renameSync(join(n.dir, 'other'), join(n.dir, 'hub.json'));
    await until(() => status(h, 'mac') === 'online');
  });

  it('written again as it is changes nothing', async () => {
    const { n, w } = await pair('mac');
    n.write(n.joined());
    n.write(`${JSON.stringify(n.joined(), null, 2)}\n`);
    await sleep(250);
    expect([w.opened, n.uplink.state().status]).toEqual([1, 'online']);
  });

  it('damaged, or half written, does not cost the connection there is, and is followed once it is whole', async () => {
    const { h, n } = await pair('mac'), j = n.joined();
    for (const text of ['', '{', 'null', '[]', '{"url":"x"}', JSON.stringify({ ...j, url: 'ftp://x' }), JSON.stringify({ ...j, id: '../x' }), JSON.stringify({ ...j, key: 'a b' })]) {
      n.write(text);
      await sleep(80);
      expect([text, n.uplink.state().status]).toEqual([text, 'online']);
    }
    n.write(j);
    const b = await hub();
    enter(b, n);
    await until(() => status(b, 'mac') === 'online' && status(h, 'mac') === 'offline');
  });

  it('damaged from the start is said, and followed once it is whole', async () => {
    const h = await hub(), n = await node('mac', { start: false });
    n.write('{"url"');
    n.uplink.start();
    expect(n.uplink.state()).toMatchObject({ status: 'off', error: 'hub.json is damaged. Join the hub again.' });
    n.write(null);
    await until(() => n.uplink.state().error === undefined);
    enter(h, n);
    await until(() => status(h, 'mac') === 'online');
  });

  it('that others can read is closed to them', async () => {
    const { n } = await pair('mac');
    n.write(null);
    await until(() => n.uplink.state().status === 'off');
    const h = await hub();
    enter(h, n);
    chmodSync(join(n.dir, 'hub.json'), 0o644);
    await until(() => status(h, 'mac') === 'online');
    await until(() => (statSync(join(n.dir, 'hub.json')).mode & 0o777) === 0o600);
  });

  it('is read strictly, and only its origin counts', () => {
    expect(parseJoined(JSON.stringify({ url: 'https://hub.example/some/page?x', id: 'mac', key: KEY, more: 1 }))).toEqual({ url: 'https://hub.example', id: 'mac', key: KEY });
    for (const v of ['', 'x', '7', 'null', JSON.stringify({ url: 'https://u:p@hub', id: 'mac', key: KEY }), JSON.stringify({ url: 'file:///x', id: 'mac', key: KEY }), JSON.stringify({ url: 'https://hub', id: 'Mac', key: KEY }), JSON.stringify({ url: 'https://hub', id: 'mac', key: 'short' }), JSON.stringify({ url: 'https://hub', id: 'mac', key: `${KEY}\r\nx: y` })]) expect(parseJoined(v)).toBeNull();
  });

  it('what the launcher shows to a person holds no key', async () => {
    const { n } = await pair('mac'), text = readFileSync(join(n.dir, 'uplink.json'), 'utf8');
    expect(JSON.parse(text)).toMatchObject({ pid: process.pid, status: 'online' });
    expect(text).not.toContain(n.joined().key);
    expect(statSync(join(n.dir, 'uplink.json')).mode & 0o777).toBe(0o600);
  });
});

describe('what the hub may do', () => {
  it('the access token is good while the connection is up, and for nothing afterwards', async () => {
    const { h, n } = await pair('mac');
    await call(h.port, '/x/mac/a');
    const used = { authorization: n.seen.at(-1)!.headers.authorization! }, ws = await socket(h.port, 'mac');
    expect((await call(n.port, '/api/h/self/host', { headers: used })).status).toBe(200);
    expect(n.sockets.size).toBe(1);
    const gone = new Promise(r => ws.once('close', r));
    n.write(null);
    await gone;
    await until(() => n.sockets.size === 0);
    expect((await call(n.port, '/api/h/self/host', { headers: used })).status).toBe(401);
    expect((await call(n.port, '/api/h/self/host', { headers: { authorization: `Bearer ${n.config.token}` } })).status).toBe(200);
  });

  it('each connection has its own, and the one before it is over at once', async () => {
    const { h, n, w } = await pair('mac');
    await call(h.port, '/x/mac/a');
    const first = { authorization: n.seen.at(-1)!.headers.authorization! };
    w.cut();
    await until(() => w.opened === 2 && n.uplink.state().status === 'online');
    await until(async () => (await call(h.port, '/x/mac/a')).status === 200);
    const second = { authorization: n.seen.at(-1)!.headers.authorization! };
    expect(second).not.toEqual(first);
    expect((await call(n.port, '/api/h/self/host', { headers: first })).status).toBe(401);
    expect((await call(n.port, '/api/h/self/host', { headers: second })).status).toBe(200);
  });
});

describe('staying connected', () => {
  it('the node\'s server restarts under it: the hub says that the deck is not running there, and then it is', async () => {
    const { h, n, w } = await pair('mac', { hub: { peers: { downMs: 20 } } });
    await unlisten(n.server);
    expect((await call(h.port, '/x/mac/a')).json).toMatchObject({ error: 'host-offline', message: 'Machine mac is up, but the deck is not running there.' });
    await until(() => status(h, 'mac') === 'offline');
    expect(h.nodes.list()[0]).toMatchObject({ online: false, problem: 'Machine mac is up, but the deck is not running there.' });
    await new Promise<void>(r => n.server.listen(n.port, '127.0.0.1', r));
    await until(() => status(h, 'mac') === 'online');
    expect((await call(h.port, '/x/mac/a')).status).toBe(200);
    expect(w.opened).toBe(1);
  });

  it('comes back after a wire that was cut, and after a hub that was away for a while', async () => {
    const { h, n, w } = await pair('mac');
    for (let k = 2; k < 5; k++) { w.cut(); await until(() => w.opened === k && status(h, 'mac') === 'online' && n.uplink.state().status === 'online'); }
    const port = w.to;
    w.to = 9; // nothing listens there
    w.cut();
    await until(() => state(n)[1] === 'The hub does not answer.');
    await sleep(300);
    const tried = w.opened;
    expect(tried).toBeLessThan(14); // ever more slowly
    w.to = port;
    await until(() => status(h, 'mac') === 'online' && n.uplink.state().status === 'online');
    expect(n.uplink.state().error).toBeUndefined();
    expect(await round(await socket(h.port, 'mac'))).toBeLessThan(500);
  });

  it('a hub that was there a moment ago is tried often, for it is most likely restarting', async () => {
    const { h, w } = await pair('mac', { node: { up: { retryMs: 20, retryMaxMs: 60_000, retrySoonMs: 100 } } });
    const port = w.to;
    w.to = 9; w.cut();
    await sleep(1500);
    w.to = port;
    const t0 = performance.now();
    await until(() => status(h, 'mac') === 'online');
    expect(performance.now() - t0).toBeLessThan(400);
  });

  it('a hub that says it restarts has another in its place: the node is there within moments', async () => {
    const { h, n, w } = await pair('mac', { node: { up: { retryMs: 5000 } } }), next = await hub({ dir: h.dir });
    w.to = 9; // the first tries meet nothing
    const stopped = h.nodes.stop();
    await until(() => n.uplink.state().status === 'connecting');
    await sleep(700);
    w.to = next.port;
    const t0 = performance.now();
    await until(() => status(next, 'mac') === 'online');
    expect(performance.now() - t0).toBeLessThan(1000);
    await stopped;
  });

  it('a connection that is dead without saying so is found by both ends, and the node comes back', async () => {
    const t = { pingMs: 60, deadMs: 200 }, { h, n, w } = await pair('mac', { hub: { nodes: { link: t } }, node: { up: { link: t } } });
    const ws = await socket(h.port, 'mac'), gone = new Promise(r => ws.once('close', r));
    await sleep(450);
    expect(w.opened).toBe(1); // the pings alone keep an idle one
    w.freeze(true);
    const t0 = performance.now();
    await gone;
    await until(() => w.opened === 2 && status(h, 'mac') === 'online');
    expect(performance.now() - t0).toBeLessThan(700);
    expect((await call(h.port, '/x/mac/a')).status).toBe(200);
  });

  it('after a sleep it asks whether the hub is there, and connects again at once when it is not', async () => {
    let shift = 0;
    const { h, n, w } = await pair('mac', { node: { up: { tickMs: 20, checkMs: 80, clock: () => Date.now() + shift } } });
    shift += 10_000;
    await sleep(200);
    expect(w.opened).toBe(1); // it was there
    w.freeze(true);
    shift += 10_000;
    const t0 = performance.now();
    await until(() => w.opened === 2 && status(h, 'mac') === 'online');
    expect(performance.now() - t0).toBeLessThan(800);
    w.freeze(true);
    shift += 60_000; // so long that the hub has given it up
    await until(() => w.opened === 3 && n.uplink.state().status === 'online' && status(h, 'mac') === 'online');
  });

  it('a sleep or another network ends the wait for the next attempt', async () => {
    let shift = 0, net = ['10.0.0.1'];
    const { h, n, w } = await pair('mac', { node: { up: { tickMs: 20, retryMs: 60_000, retryMaxMs: 60_000, clock: () => Date.now() + shift, addresses: () => net } } });
    for (const change of [() => { shift += 10_000; }, () => { net = ['10.9.9.9']; }, () => { net = []; }]) {
      const port = w.to, before = w.opened;
      w.to = 9; w.cut();
      await until(() => n.uplink.state().status === 'connecting');
      await sleep(60);
      expect(w.opened).toBe(before);
      w.to = port;
      change();
      await until(() => status(h, 'mac') === 'online' && n.uplink.state().status === 'online');
    }
  });

  it('two processes under one id do not take turns', async () => {
    const { n, w } = await pair('mac', { node: { up: { retryMs: 100, retryMaxMs: 2000 } } });
    const twin = await node('mac', { dir: n.dir, up: { retryMs: 100, retryMaxMs: 2000 } });
    await until(() => twin.uplink.state().status === 'online');
    await until(() => state(n)[1] === 'Another server has connected to the hub under this id.');
    await sleep(600);
    expect([w.opened, twin.uplink.state().status]).toEqual([2, 'online']);
  });

  it('stopping says goodbye: the hub knows at once, and nothing is tried any more', async () => {
    const { h, n, w } = await pair('mac');
    const t0 = performance.now();
    await n.uplink.stop();
    await until(() => status(h, 'mac') === 'offline');
    expect(performance.now() - t0).toBeLessThan(400);
    n.write({ ...n.joined(), key: KEY });
    await sleep(200);
    expect(w.opened).toBe(1);
  });

  it('a hub that takes the connection and never answers is given up, and tried again', async () => {
    const silent = createServer();
    silent.on('upgrade', () => { /* nothing */ });
    const w = await wire(await listen(silent)), n = await node('mac', { up: { handshakeMs: 80 } });
    n.write({ url: `http://127.0.0.1:${w.port}`, id: 'mac', key: KEY });
    await until(() => w.opened >= 3);
    expect(state(n)).toEqual(['connecting', 'The hub does not answer.']);
  });

  it('a hub that is no hub does no harm', async () => {
    const wss = new WebSocketServer({ noServer: true }), server = createServer();
    let opened = 0;
    server.on('upgrade', (q, s, h) => wss.handleUpgrade(q, s, h, ws => { opened++; ws.send('hello'); ws.on('message', () => { /* whatever */ }); ws.on('error', () => {}); }));
    const n = await node('mac');
    n.write({ url: `http://127.0.0.1:${await listen(server)}`, id: 'mac', key: KEY });
    await until(() => opened >= 2);
    expect(n.seen.length).toBe(0);
  });
});

describe('being refused', () => {
  it.each([
    [401, 'refused', 'The hub does not know this server. Join it again.'],
    [409, 'refused', 'The hub has another server under this id. Join it again.'],
    [426, 'refused', 'This server needs an update before the hub takes it.'],
    [421, 'refused', 'The hub does not answer to this address.'],
    [503, 'connecting', 'The hub is starting or closing.'],
    [502, 'connecting', 'The hub is not running.'],
    [418, 'connecting', 'The hub answered 418.'],
  ])('%i', async (code, want, error) => {
    const r = await refuser(() => code), n = await node('mac', { up: { refusedMs: 150 } });
    n.write({ url: `http://127.0.0.1:${r.port}`, id: 'mac', key: KEY });
    await until(() => state(n)[1] === error);
    expect(state(n)[0]).toBe(want);
    if (want === 'refused') { const was = r.asked(); await sleep(80); expect(r.asked()).toBe(was); }
    await until(() => r.asked() >= 3); // it goes on trying, at its own pace
  });

  it('404 and a redirect say that the address is wrong', async () => {
    let code = 404;
    const r = await refuser(() => code), n = await node('mac'), url = `http://127.0.0.1:${r.port}`;
    n.write({ url, id: 'mac', key: KEY });
    await until(() => state(n)[1] === `There is no hub at ${url}.`);
    code = 302;
    await until(() => state(n)[1] === `${url} leads somewhere else. Join the hub under its real address.`);
  });

  it('stops for a while, whatever the clock or the network does, but not when it joins again', async () => {
    let shift = 0, net = ['10.0.0.1'];
    const r = await refuser(() => 401), n = await node('mac', { up: { tickMs: 20, clock: () => Date.now() + shift, addresses: () => net } });
    n.write({ url: `http://127.0.0.1:${r.port}`, id: 'mac', key: KEY });
    await until(() => n.uplink.state().status === 'refused');
    shift += 100_000; net = [];
    await sleep(150);
    expect(r.asked()).toBe(1);
    const h = await hub();
    enter(h, n);
    await until(() => status(h, 'mac') === 'online');
  });
});

const openssl = ((): boolean => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
/** A certificate for localhost, signed by a root nobody knows. */
function certificate(dir: string): { key: Buffer; cert: Buffer; root: string } {
  const run = (...a: string[]): void => { execFileSync('openssl', a, { cwd: dir, stdio: 'ignore' }); };
  writeFileSync(join(dir, 'ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  writeFileSync(join(dir, 'ca.cnf'), '[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=Test root\n[v]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n');
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root.key', '-out', 'root.pem', '-days', '2', '-config', 'ca.cnf');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'csr.pem', '-subj', '/CN=localhost');
  run('x509', '-req', '-in', 'csr.pem', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'cert.pem', '-days', '2', '-extfile', 'ext');
  return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')), root: join(dir, 'root.pem') };
}

describe.skipIf(!openssl)('https', () => {
  it('a certificate the system trusts is enough, and one it does not trust is said', async () => {
    const tls = certificate(folder()), h = await hub(), front = createHttps(tls);
    front.on('upgrade', (q, s, head) => h.nodes.upgrade(q, s, head));
    const port = await listen(front as Any), n = await node('mac'), was = process.env.SSL_CERT_FILE;
    after(() => { if (was === undefined) delete process.env.SSL_CERT_FILE; else process.env.SSL_CERT_FILE = was; });
    enter(h, n);
    n.write({ ...n.joined(), url: `https://localhost:${port}` });
    await until(() => n.uplink.state().error?.startsWith('This machine does not trust the certificate of the hub.'));
    expect(n.uplink.state().status).toBe('connecting');
    process.env.SSL_CERT_FILE = tls.root;
    n.write({ ...n.joined(), url: `https://127.0.0.1:${port}` });
    await until(() => n.uplink.state().status === 'online' && status(h, 'mac') === 'online');
    expect((await call(h.port, '/x/mac/a')).status).toBe(200);
  });
});

describe('join, leave and status', () => {
  const LAUNCHER = fileURLToPath(new URL('../../scripts/launcher.mjs', import.meta.url));
  function run(dir: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise(resolve => {
      const p = spawn(process.execPath, [LAUNCHER, ...args], { env: { PATH: '/usr/bin:/bin', HOME: dir, DECK_DATA: dir, DECK_CONFIG: dir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', d => { out += String(d); });
      p.stderr.on('data', d => { err += String(d); });
      p.once('close', code => resolve({ code, out, err }));
    });
  }

  it('joins a server that runs, which connects without a restart; the key is in the file and nowhere else', async () => {
    const h = await hub(), n = await node('mac', { up: { lookMs: 5000 } });
    const r = await run(n.dir, ['join', h.url, h.nodes.invite().code], { DECK_HOST_ID: 'mac', DECK_HOST_NAME: 'Mac mini' });
    expect([r.code, r.out, r.err]).toEqual([0, `Joined ${h.url} as mac (Mac mini).\nConnected.\n`, '']);
    expect(statSync(join(n.dir, 'hub.json')).mode & 0o777).toBe(0o600);
    expect(n.joined()).toEqual({ url: h.url, id: 'mac', key: expect.stringMatching(/^[\w-]{43}$/) });
    await until(() => status(h, 'mac') === 'online');
    h.nodes.remove('mac');
    await until(() => n.uplink.state().status === 'refused');
    const again = await run(n.dir, ['join', h.url, h.nodes.invite().code], { DECK_HOST_ID: 'mac', DECK_HOST_NAME: 'Mac mini' });
    expect([again.code, again.out]).toEqual([0, `Joined ${h.url} as mac (Mac mini).\nConnected.\n`]); // it was refused a moment before, which is over
    await until(() => status(h, 'mac') === 'online');
    const s = await run(n.dir, ['status']);
    expect(JSON.parse(s.out).hub).toEqual({ url: h.url, id: 'mac', status: 'online', since: expect.any(String) });
    expect(s.out).not.toContain(n.joined().key);
    const l = await run(n.dir, ['leave']);
    expect([l.code, l.out]).toEqual([0, `Left ${h.url}. Its tab there stays, greyed, until it is removed on the hub.\n`]);
    await until(() => status(h, 'mac') === 'offline' && n.uplink.state().status === 'off');
    expect(JSON.parse((await run(n.dir, ['status'])).out).hub).toBeNull();
    expect((await run(n.dir, ['leave'])).out).toBe('This machine is on no hub.\n');
  });

  it('takes the id the server has, or makes the one it is going to have, and the code in two pieces', async () => {
    const h = await hub(), kept = folder(), fresh = folder(), envFile = folder();
    writeFileSync(join(kept, 'host-id'), 'old-id\nolder-id\n');
    writeFileSync(join(envFile, 'env'), '# mine\nexport DECK_HOST_ID="from-file"\n');
    writeFileSync(join(kept, 'settings.json'), '{"name":"Closet"}'); // named in its settings
    for (const dir of [kept, fresh, envFile]) {
      const [a, b] = h.nodes.invite().code.split('-');
      expect(await run(dir, ['join', h.url, a!.toLowerCase(), b!], { DECK_LAUNCHER_JOIN_MS: '100' })).toMatchObject({ code: 0, out: expect.stringMatching(/\nIt connects when the deck runs here\.\n$/) });
    }
    const id = (dir: string): string => JSON.parse(readFileSync(join(dir, 'hub.json'), 'utf8')).id;
    const { hostSlug } = await import('../../server/config.ts');
    expect([id(kept), id(envFile), readFileSync(join(fresh, 'host-id'), 'utf8')]).toEqual(['old-id', 'from-file', `${id(fresh)}\n`]);
    expect(id(fresh)).toBe(hostSlug((await import('node:os')).hostname()));
    expect(h.nodes.list().find(x => x.id === 'old-id')!.name).toBe('Closet');
  }, 60_000);

  it('says what is wrong, and writes nothing', async () => {
    const h = await hub(), other = await listen(createServer((_q, s) => { s.statusCode = 404; s.end('<html>'); }));
    const evil = await listen(createServer((q, s) => { q.resume(); s.end(JSON.stringify({ id: 'another', key: KEY })); }));
    const dir = folder();
    const all = await Promise.all([
      run(dir, ['join']), run(dir, ['join', h.url]), run(dir, ['join', 'ftp://x', 'AAAAA-AAAAA']), run(dir, ['join', h.url, 'AAAAA-AAAAA']), run(dir, ['join', `http://127.0.0.1:${other}`, 'AAAAA-AAAAA']),
      run(dir, ['join', 'http://127.0.0.1:9', 'AAAAA-AAAAA']), run(dir, ['join', `http://127.0.0.1:${evil}`, 'AAAAA-AAAAA'], { DECK_HOST_ID: 'mac' }), run(dir, ['join', h.url, 'AAAAA-AAAAA'], { DECK_HOST_ID: 'No Good' }),
    ]);
    expect(all.map(r => r.code)).toEqual([2, 2, 2, 1, 1, 1, 1, 1]);
    expect(all.slice(2, 7).map(r => r.err.trim())).toEqual([
      'That is not the address of a hub: ftp://x', 'That code is not right, or its time is up. Get a new one on the hub.', `There is no hub at http://127.0.0.1:${other}.`,
      '127.0.0.1:9 does not answer (ECONNREFUSED).', `There is no hub at http://127.0.0.1:${evil}.`,
    ]);
    expect(all[7]!.err).toContain('DECK_HOST_ID cannot be used: No Good');
    expect([existsSync(join(dir, 'hub.json')), h.nodes.list()]).toEqual([false, []]);
  }, 60_000);

  it('goes to https when that is where the hub sends it, and trusts what the system trusts', async () => {
    if (!openssl) return;
    const tls = certificate(folder()), h = await hub(), front = createHttps(tls, (req, res) => { h.server.emit('request', req, res); }), port = await listen(front as Any);
    const plain = await listen(createServer((q, s) => { q.resume(); s.writeHead(301, { location: `https://localhost:${port}${q.url}` }); s.end(); }));
    const dir = folder(), no = await run(dir, ['join', `http://localhost:${plain}`, h.nodes.invite().code], { DECK_HOST_ID: 'mac' });
    expect([no.code, no.err]).toEqual([1, expect.stringContaining('This machine does not trust the certificate of the hub')]);
    writeFileSync(join(dir, 'env'), `NODE_EXTRA_CA_CERTS=${tls.root}\n`); // what the service is started with; this process is not
    const yes = await run(dir, ['join', `http://localhost:${plain}`, h.nodes.invite().code], { DECK_HOST_ID: 'mac', DECK_LAUNCHER_JOIN_MS: '100' });
    expect([yes.err, yes.code]).toEqual(['', 0]);
    expect(JSON.parse(readFileSync(join(dir, 'hub.json'), 'utf8')).url).toBe(`https://localhost:${port}`);
  }, 60_000);
});
