import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { Limiter, RateLimited, cookieValues, createAuth, isHttps, sameSecret, unguessable } from '../../server/auth.ts';
import type { Auth, AuthOptions } from '../../server/auth.ts';
import { ConfigError, addressList, hostSlug, listenAddresses, loadConfig, normalizeName, packageRoot, secretFile } from '../../server/config.ts';
import type { FullConfig } from '../../server/config.ts';
import { createLog, silentLog } from '../../server/log.ts';
import { createApp, scrubEnv, startServer } from '../../server/main.ts';
import type { Running } from '../../server/main.ts';
import { createHub } from '../../server/hub.ts';
import { createPeers } from '../../server/peers.ts';
import { createRouter } from '../../server/router.ts';
import { HttpError } from '../../server/services.ts';
import type { Config, Services, TermHandle } from '../../server/services.ts';
import { createStatic } from '../../server/static.ts';

const TOKEN = 'a-long-enough-test-token-0123456789', SHORT = 'made-up-by-someone';
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-auth-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });

const config = (o: Partial<FullConfig> = {}): Config & Partial<FullConfig> => ({
  hostId: 'here', hostName: 'Here', bind: '127.0.0.1', port: 7433, token: TOKEN, allowedHosts: ['localhost', '127.0.0.1', '::1', 'deck.example'],
  dataDir: dir, configDir: dir, claudeDir: dir, claudeBin: 'claude', home: dir, peers: [], clientDir: join(dir, 'client'),
  build: { sha: 'abc', builtAt: 1, client: 'c1', protocol: 1 }, ...o,
});
const req = (headers: Record<string, string> = {}, socket: Record<string, unknown> = {}): IncomingMessage =>
  ({ headers: { host: '127.0.0.1:7433', ...headers }, socket: { remoteAddress: '10.0.0.9', localAddress: '127.0.0.1', ...socket } }) as unknown as IncomingMessage;
const auth = (o: AuthOptions = {}, c: Partial<FullConfig> = {}): Auth => createAuth(config(c), silentLog, { delayMs: 0, ...o });
const cookieOf = (setCookie: string): string => setCookie.split(';')[0]!;
const caught = async (f: () => unknown): Promise<any> => { try { await f(); } catch (e) { return e; } return undefined; };

describe('host allowlist', () => {
  it('accepts listed names with any port, in any case, and refuses others', () => {
    const a = auth();
    for (const h of ['127.0.0.1:7433', 'localhost', 'LOCALHOST:1', 'deck.example', 'Deck.Example.', '[::1]:7433']) expect([h, a.hostAllowed(req({ host: h }))]).toEqual([h, true]);
    for (const h of ['evil.example', 'deck.example.evil.com', 'xdeck.example', '', 'localhost@evil.com', 'localhost/evil', '127.0.0.1.nip.io', '10.0.0.5', '[::1', 'a b', '127.0.0.1:80:80', '0x7f.1', '2130706433']) {
      expect([h, a.hostAllowed(req({ host: h }))]).toEqual([h, false]);
    }
    expect(a.hostAllowed({ headers: {}, socket: {} } as never)).toBe(false);
  });
  it('accepts the address the connection arrived on, which cannot be rebound', () => {
    const a = auth();
    expect(a.hostAllowed(req({ host: '100.64.1.2:7433' }, { localAddress: '100.64.1.2' }))).toBe(true);
    expect(a.hostAllowed(req({ host: '100.64.1.2:7433' }, { localAddress: '::ffff:100.64.1.2' }))).toBe(true);
    expect(a.hostAllowed(req({ host: '[fd7a::1]:7433' }, { localAddress: 'fd7a::1' }))).toBe(true);
    expect(a.hostAllowed(req({ host: '100.64.1.3' }, { localAddress: '100.64.1.2' }))).toBe(false);
  });
});

describe('origin', () => {
  it('must name the same host', () => {
    const a = auth();
    expect(a.sameOrigin(req({ origin: 'http://127.0.0.1:7433' }))).toBe(true);
    expect(a.sameOrigin(req({ host: 'deck.example', origin: 'https://deck.example' }))).toBe(true);
    expect(a.sameOrigin(req({ host: 'deck.example:443', origin: 'https://DECK.example' }))).toBe(true);
    expect(a.sameOrigin(req({ host: '[::1]:7433', origin: 'http://[::1]:7433' }))).toBe(true);
    for (const origin of ['', 'null', 'http://127.0.0.1', 'http://127.0.0.1:3000', 'http://localhost:7433', 'https://evil.example', 'file://', 'http://127.0.0.1:7433@evil.example', 'http://127.0.0.1:7433.evil.example', 'chrome-extension://127.0.0.1:7433', 'garbage']) {
      expect([origin, a.sameOrigin(req({ origin }))]).toEqual([origin, false]);
    }
    expect(a.sameOrigin(req())).toBe(false);
  });
  it('must not be plain http when the request came over https', () => {
    expect(auth().sameOrigin(req({ host: 'deck.example', origin: 'http://deck.example', 'x-forwarded-proto': 'https' }))).toBe(false);
  });
});

describe('signing in', () => {
  it('gives a cookie that identifies the browser', async () => {
    const a = auth();
    const set = await a.login(req(), ` ${TOKEN}\n`);
    expect(set).toMatch(/^deck_7433=2\.[\w-]+\.[0-9a-z]+\.[0-9a-z]+\.t\.[0-9a-z]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=7776000$/);
    expect(set).not.toContain(TOKEN);
    const who = a.identify(req({ cookie: `other=1; ${cookieOf(set)}; x=y` }));
    expect(who).toMatchObject({ via: 'cookie' });
  });

  it('marks the cookie Secure over https', async () => {
    expect(await auth().login(req({ 'x-forwarded-proto': 'https' }), TOKEN)).toMatch(/; Secure$/);
    expect(await auth().login(req({}, { encrypted: true }), TOKEN)).toMatch(/; Secure$/);
    expect(isHttps(req({ 'x-forwarded-proto': 'http' }))).toBe(false);
    expect(isHttps(req({ 'x-forwarded-proto': 'https, http' }))).toBe(true);
    expect([isHttps(req({ 'x-forwarded-proto': 'wss' })), isHttps(req({ 'x-forwarded-proto': 'ws' }))]).toEqual([true, false]); // what Traefik says of a socket
  });

  it('refuses everything else', async () => {
    const a = auth({ loginLimit: { max: 100, windowMs: 1000 } });
    for (const t of [undefined, null, '', 'x', TOKEN + 'x', TOKEN.slice(0, -1), TOKEN.toUpperCase(), { token: TOKEN }, [TOKEN], 7]) {
      const e = await caught(() => a.login(req(), t));
      expect([e instanceof HttpError, e?.status, e?.code]).toEqual([true, 401, 'bad-token']);
    }
  });

  it('takes a moment to say no', async () => {
    vi.useFakeTimers();
    const a = createAuth(config(), silentLog, { delayMs: 400 });
    let done = false;
    const p = a.login(req(), 'wrong').catch(() => { done = true; });
    await vi.advanceTimersByTimeAsync(390);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    await p;
    expect(done).toBe(true);
  });

  it('compares through digests', () => {
    expect(sameSecret('a', 'a')).toBe(true);
    expect(sameSecret('a', 'b')).toBe(false);
    expect(sameSecret('a', 'aa')).toBe(false);
    expect(sameSecret('', '')).toBe(true);
  });

  it('never logs the token that was tried', async () => {
    const lines: string[] = [];
    const a = createAuth(config(), createLog({ write: (_l, line) => { lines.push(line); } }), { delayMs: 0 });
    await caught(() => a.login(req(), 'guess-guess-guess'));
    expect(lines.join()).toContain('sign-in refused');
    expect(lines.join()).not.toContain('guess');
  });
});

describe('rate limits', () => {
  const short = (o: AuthOptions = {}): Auth => auth(o, { token: SHORT });

  it('never keep out who holds the right token: nobody can guess it, so it is let in whatever others try', async () => {
    const a = auth({ loginLimit: { max: 3, windowMs: 60_000 }, loginLimitAll: { max: 3, windowMs: 60_000 }, bearerLimit: { max: 3, windowMs: 60_000 }, turnMs: 60_000 });
    for (let i = 0; i < 3; i++) { await caught(() => a.login(req(), 'no')); a.identify(req({ authorization: 'Bearer nope' })); }
    expect(await caught(() => a.login(req(), 'no'))).toBeInstanceOf(RateLimited);
    expect(await caught(() => a.identify(req({ authorization: 'Bearer nope' })))).toBeInstanceOf(RateLimited);
    expect(await a.login(req(), TOKEN)).toContain('deck_7433=2.');
    expect(a.identify(req({ authorization: `Bearer ${TOKEN}` }))).toEqual({ via: 'bearer' });
  });

  it('know a token that can be guessed from one that cannot', () => {
    expect([TOKEN, 'p'.repeat(60), SHORT, TOKEN.slice(0, 23), loadConfig({ PATH: '' }, { home: dir, hostname: () => 'h' }).token].map(unguessable)).toEqual([true, false, false, false, true]);
  });

  it('lock a client out after too many wrong tokens, when the token is one that could be guessed, until the window has passed', async () => {
    let t = 1_000_000;
    const a = short({ now: () => t, loginLimit: { max: 3, windowMs: 60_000 } });
    for (let i = 0; i < 3; i++) expect((await caught(() => a.login(req(), 'no'))).status).toBe(401);
    const e = await caught(() => a.login(req(), SHORT));
    expect(e).toBeInstanceOf(RateLimited);
    expect([e.status, e.code, e.retryAfterSec]).toEqual([429, 'too-many-attempts', 60]);
    expect(await caught(() => a.login(req({}, { remoteAddress: '10.0.0.10' }), SHORT))).toBeUndefined();
    t += 60_001;
    expect(await caught(() => a.login(req(), SHORT))).toBeUndefined();
  });

  it('count guesses made in parallel before any of them is answered', async () => {
    const a = createAuth(config(), silentLog, { delayMs: 5, loginLimit: { max: 3, windowMs: 60_000 } });
    const all = await Promise.all(Array.from({ length: 10 }, () => caught(() => a.login(req(), 'no'))));
    expect(all.filter(e => e.status === 401)).toHaveLength(3);
    expect(all.filter(e => e.status === 429)).toHaveLength(7);
  });

  it('forget a client\'s failures once it signs in', async () => {
    const a = short({ loginLimit: { max: 3, windowMs: 60_000 } });
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 2; i++) await caught(() => a.login(req(), 'no'));
      expect(await caught(() => a.login(req(), SHORT))).toBeUndefined();
    }
  });

  it('slow everyone down together, but turn nobody away for what others did', async () => {
    const a = short({ loginLimitAll: { max: 5, windowMs: 60_000 }, turnMs: 30 });
    const from = (n: number): IncomingMessage => req({}, { remoteAddress: `10.0.1.${n}` });
    for (let i = 0; i < 5; i++) await caught(() => a.login(from(i), 'no'));
    const t0 = Date.now(), order: number[] = [];
    const four = [6, 7, 8].map(n => caught(() => a.login(from(n), 'no')).then(e => { order.push(n); return e; }));
    const mine = a.login(from(9), SHORT).then(c => { order.push(9); return c; });
    expect((await Promise.all(four)).map(e => e.status)).toEqual([401, 401, 401]);
    expect(await mine).toContain('deck_7433=2.');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(110); // one at a time
    expect(order).toEqual([6, 7, 8, 9]);
    const many = await Promise.all(Array.from({ length: 30 }, (_, n) => caught(() => a.login(from(20 + n), 'no'))));
    expect(many.filter(e => e.status === 429)).toHaveLength(10); // and not without end
  });

  it('treat an IPv6 /64 as one client', async () => {
    const a = short({ loginLimit: { max: 2, windowMs: 60_000 } });
    await caught(() => a.login(req({}, { remoteAddress: '2001:db8:1:2::1' }), 'no'));
    await caught(() => a.login(req({}, { remoteAddress: '2001:db8:1:2:ffff::9' }), 'no'));
    expect((await caught(() => a.login(req({}, { remoteAddress: '2001:db8:1:2:a:b:c:d' }), SHORT))).status).toBe(429);
    expect(await caught(() => a.login(req({}, { remoteAddress: '2001:db8:1:3::1' }), SHORT))).toBeUndefined();
  });

  it('limit bearer guesses separately, so that another node\'s stale token does not block signing in', async () => {
    let t = 0;
    const a = short({ now: () => t, bearerLimit: { max: 2, windowMs: 1000 } });
    expect(a.identify(req({ authorization: 'Bearer nope' }))).toBeNull();
    expect(a.identify(req({ authorization: 'Bearer nope' }))).toBeNull();
    expect((await caught(() => a.identify(req({ authorization: `Bearer ${SHORT}` })))).status).toBe(429);
    expect(await caught(() => a.login(req(), SHORT))).toBeUndefined();
    t = 1001;
    expect(a.identify(req({ authorization: `Bearer ${SHORT}` }))).toEqual({ via: 'bearer' });
  });

  it('tell clients behind a trusted proxy apart, and believe nobody else', async () => {
    const a = auth({ loginLimit: { max: 1, windowMs: 60_000 } }, { token: SHORT, trustedProxies: ['10.0.0.9', '172.16.0.0/12'] });
    const from = (forwarded: string | undefined, remoteAddress = '10.0.0.9'): IncomingMessage => req(forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }, { remoteAddress });
    const tries = async (r: IncomingMessage): Promise<unknown> => (await caught(() => a.login(r, 'no')))?.status;
    expect(await tries(from('192.168.1.5'))).toBe(401);
    expect(await tries(from('192.168.1.5'))).toBe(429);
    expect(await tries(from('1.2.3.4, 192.168.1.5'))).toBe(429); // what the client itself sent is not looked at
    expect(await tries(from('192.168.1.5, 172.17.0.2'))).toBe(429); // two proxies in a row
    expect(await tries(from('192.168.1.5:4711'))).toBe(429);
    expect(await caught(() => a.login(from('192.168.1.6'), SHORT))).toBeUndefined(); // the right token, behind the same proxy
    expect(await tries(from('192.168.1.7', '10.0.0.10'))).toBe(401); // not one of ours
    expect(await tries(from('192.168.1.8', '10.0.0.10'))).toBe(429);
    expect(await tries(from(undefined))).toBe(401);
    expect(await tries(from('garbage'))).toBe(429); // counts as the proxy itself
  });

  it('keep a bounded memory of clients', () => {
    const l = new Limiter({ max: 2, windowMs: 1000 }, () => 0);
    for (let i = 0; i < 6000; i++) l.hit(`k${i}`);
    l.hit('k5999');
    expect([l.blocked('k5999') > 0, l.blocked('k0')]).toEqual([true, 0]);
  });
});

describe('cookies', () => {
  const signIn = async (a: Auth): Promise<string> => cookieOf(await a.login(req(), TOKEN));

  it('survive a restart', async () => {
    const cookie = await signIn(auth());
    expect(statSync(join(dir, 'cookie.key')).mode & 0o777).toBe(0o600);
    expect(auth().identify(req({ cookie }))).toMatchObject({ via: 'cookie' });
  });
  it('end when the token changes or the key is replaced', async () => {
    const cookie = await signIn(auth());
    expect(auth({}, { token: 'another-long-enough-token' }).identify(req({ cookie }))).toBeNull();
    rmSync(join(dir, 'cookie.key'));
    expect(auth().identify(req({ cookie }))).toBeNull();
  });
  it('cannot be altered', async () => {
    const a = auth(), cookie = await signIn(a), [name, value] = cookie.split('=') as [string, string];
    const p = value.split('.');
    const forged = [
      '', 'x', '1.a.b.c.d', `${value}x`, value.slice(0, -1), p.with(3, 'zzzzzzzz').join('.'), p.with(1, 'other').join('.'),
      p.with(0, '1').join('.'), p.with(4, 'gamFtZXM').join('.'), p.with(5, 'zzzzzzzz').join('.'), [...p.slice(0, 4), p[6]].join('.'), `${p.slice(0, 6).join('.')}.`, `${p.slice(0, 6).join('.')}`, value.toUpperCase(), 'a'.repeat(5000),
    ];
    for (const f of forged) expect([f.slice(0, 80), a.identify(req({ cookie: `${name}=${f}` }))]).toEqual([f.slice(0, 80), null]);
    expect(a.identify(req({ cookie: `deck_7434=${value}` }))).toBeNull();
  });
  it('expire, and are renewed in regular use without changing the session', async () => {
    let t = 1_700_000_000_000;
    const a = auth({ now: () => t, maxAgeSec: 10 * 86_400 });
    const cookie = await signIn(a), who = a.identify(req({ cookie }))!;
    expect(a.renew(req(), who)).toBeNull();
    t += 2 * 86_400_000;
    const fresh = a.renew(req(), a.identify(req({ cookie }))!)!;
    expect(a.identify(req({ cookie: cookieOf(fresh) }))!.session).toBe(who.session);
    t += 9 * 86_400_000;
    expect(a.identify(req({ cookie }))).toBeNull();
    expect(a.identify(req({ cookie: cookieOf(fresh) }))).not.toBeNull();
    expect(a.renew(req(), { via: 'bearer' })).toBeNull();
  });
  it('of someone who signed in with Gitea end when they may not any more, with the next start', () => {
    const gitea = { url: 'https://git.example', clientId: 'c', clientSecret: 's', users: ['ada', 'bob.x'] };
    const hub = (users: string[], o: AuthOptions = {}) => auth(o, { mode: 'hub', gitea: { ...gitea, users } });
    const a = hub(gitea.users), cookies = ['Ada', 'Bob.X'].map(login => cookieOf(a.signIn(req(), login))), token = cookieOf(a.signIn(req()));
    expect(cookies.map(cookie => a.identify(req({ cookie }))?.login)).toEqual(['Ada', 'Bob.X']);
    const b = hub(['ada']);
    expect([...cookies, token].map(cookie => !!b.identify(req({ cookie })))).toEqual([true, false, true]);
    expect([...cookies, token].map(cookie => !!auth({}, { mode: 'hub' }).identify(req({ cookie })))).toEqual([false, false, true]); // without Gitea at all
  });
  it('of someone who signed in with Gitea end after a month, however regularly they are used', () => {
    let t = 1_700_000_000_000;
    const DAY = 86_400_000, a = auth({ now: () => t }, { mode: 'hub', gitea: { url: 'https://git.example', clientId: 'c', clientSecret: 's', users: ['ada'] } }), first = a.signIn(req(), 'ada');
    expect(first).toContain('; Max-Age=2592000');
    let cookie = cookieOf(first);
    for (let d = 0; d < 29; d += 2) {
      t += 2 * DAY;
      const who = a.identify(req({ cookie })), fresh = who && a.renew(req(), who);
      if (d < 28) { expect([d, who?.login, who?.since]).toEqual([d, 'ada', 1_700_000_000_000]); expect(fresh).toContain(`; Max-Age=${(28 - d) * 86_400}`); cookie = cookieOf(fresh!); } else expect(who).toBeNull();
    }
  });
  it('from before they said how someone signed in are good on a machine of its own and not on a hub', () => {
    auth();
    const key = createHmac('sha256', readFileSync(join(dir, 'cookie.key'), 'utf8').trim()).update('cookie:1:').update(createHash('sha256').update(TOKEN).digest()).digest();
    const payload = `1.session.${Date.now().toString(36)}.${(Date.now() + 1e9).toString(36)}`, cookie = `deck_7433=${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
    expect(auth().identify(req({ cookie }))).toMatchObject({ via: 'cookie', session: 'session' });
    expect(auth({}, { mode: 'hub' }).identify(req({ cookie }))).toBeNull();
  });
  it('are found among several of the same name, as another port on this machine could plant one', async () => {
    const a = auth(), cookie = await signIn(a);
    expect(a.identify(req({ cookie: `deck_7433=planted; ${cookie}` }))).not.toBeNull();
    expect(cookieValues('a=1; b="2"; a=3;;=x; c', 'a')).toEqual(['1', '3']);
    expect(cookieValues('b="2"', 'b')).toEqual(['2']);
    expect(cookieValues(undefined, 'a')).toEqual([]);
  });
  it('that were issued on this machine are good on this machine only', async () => {
    // Another server on the same host name is sent the cookie, whatever its port: one that is forwarded to localhost, say.
    const a = auth(), here = req({}, { remoteAddress: '127.0.0.1' });
    const cookie = cookieOf(await a.login(here, TOKEN)), elsewhere = await signIn(a);
    expect(a.identify(req({ cookie }, { remoteAddress: '::1' }))).not.toBeNull();
    expect(a.identify(req({ cookie }, { remoteAddress: '::ffff:127.0.0.1' }))).not.toBeNull();
    expect(a.identify(req({ cookie }, { remoteAddress: '100.64.0.7' }))).toBeNull();
    expect(a.identify(req({ cookie, host: 'localhost' }, { remoteAddress: '100.64.0.7' }))).toBeNull();
    expect(a.identify(req({ cookie: elsewhere }, { remoteAddress: '127.0.0.1' }))).toBeNull();
    expect(a.identify(req({ cookie: elsewhere }, { remoteAddress: '10.9.9.9' }))).not.toBeNull(); // a laptop changes networks
    const who = a.identify(req({ cookie }, { remoteAddress: '127.0.0.1' }))!;
    const fresh = cookieOf(createAuth(config(), silentLog, { now: () => Date.now() + 2 * 86_400_000 }).renew(here, who)!);
    expect(a.identify(req({ cookie: fresh }, { remoteAddress: '127.0.0.1' }))).not.toBeNull();
    const behind = auth({}, { trustedProxies: ['127.0.0.1'] }), viaProxy = req({ cookie, 'x-forwarded-for': '203.0.113.9' }, { remoteAddress: '127.0.0.1' });
    expect(behind.identify(viaProxy)).toBeNull(); // the proxy runs here, the client does not
  });
  it('stop working after signing out, here and after a restart', async () => {
    const a = auth(), cookie = await signIn(a), other = await signIn(a);
    const gone: string[] = [];
    const off = a.onRevoked(s => gone.push(s));
    const who = a.identify(req({ cookie }))!;
    expect(a.logout(req(), who)).toBe('deck_7433=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    expect(gone).toEqual([who.session]);
    expect(a.identify(req({ cookie }))).toBeNull();
    expect(a.identify(req({ cookie: other }))).not.toBeNull();
    expect(statSync(join(dir, 'signed-out.json')).mode & 0o777).toBe(0o600);
    expect(auth().identify(req({ cookie }))).toBeNull();
    expect(auth().identify(req({ cookie: other }))).not.toBeNull();
    off(); a.logout(req(), a.identify(req({ cookie: other })));
    expect(gone).toHaveLength(1);
  });
  it('do not come back to life when the list of those who signed out is damaged', async () => {
    let t = 1_700_000_000_000;
    const a = auth({ now: () => t }), cookie = await signIn(a), other = await signIn(a);
    a.logout(req(), a.identify(req({ cookie })));
    for (const damage of ['{"broken', '', 'null']) {
      writeFileSync(join(dir, 'signed-out.json'), damage);
      t += 1000;
      const b = auth({ now: () => t });
      expect([damage, b.identify(req({ cookie })), b.identify(req({ cookie: other }))]).toEqual([damage, null, null]);
      const fresh = await signIn(b);
      t += 1000;
      const c = auth({ now: () => t });
      expect([c.identify(req({ cookie })), c.identify(req({ cookie: fresh }))?.via]).toEqual([null, 'cookie']); // remembered, and over for good
    }
  });
  it('that could not be written down as signed out are, as soon as possible', async () => {
    const a = auth({ retryMs: 20 }), cookie = await signIn(a);
    chmodSync(dir, 0o500);
    a.logout(req(), a.identify(req({ cookie })));
    expect(a.identify(req({ cookie }))).toBeNull();
    await new Promise(r => { setTimeout(r, 50); });
    chmodSync(dir, 0o700);
    await vi.waitFor(() => expect(existsSync(join(dir, 'signed-out.json'))).toBe(true));
    expect(auth().identify(req({ cookie }))).toBeNull();
  });
});

describe('bearer tokens', () => {
  it('are exempt from the origin check only without a cookie', async () => {
    const a = auth(), bearer = { authorization: `Bearer ${TOKEN}` };
    const who = a.identify(req(bearer))!;
    expect(who).toEqual({ via: 'bearer' });
    expect(a.originExempt(req(bearer), who)).toBe(true);
    expect(a.originExempt(req({ ...bearer, cookie: 'deck_7433=anything' }), who)).toBe(false);
    expect(a.originExempt(req({ ...bearer, cookie: 'unrelated=1' }), who)).toBe(true);
    const cookie = cookieOf(await a.login(req(), TOKEN));
    expect(a.originExempt(req({ cookie }), a.identify(req({ cookie })))).toBe(false);
    expect(a.originExempt(req(), null)).toBe(false);
  });
  it('do not fall back to the cookie when wrong', async () => {
    const a = auth(), cookie = cookieOf(await a.login(req(), TOKEN));
    expect(a.identify(req({ cookie, authorization: 'Bearer nope' }))).toBeNull();
    expect(a.identify(req({ cookie, authorization: 'Basic abc' }))).not.toBeNull(); // a proxy's own sign-in
    expect(a.identify(req({ authorization: `bearer   ${TOKEN}` }))).toEqual({ via: 'bearer' });
    expect(a.identify(req({ authorization: 'Bearer ' }))).toBeNull();
    expect(a.identify(req())).toBeNull();
  });
});

describe('the hub\'s token', () => {
  it('is a bearer token until it is taken back', () => {
    const a = auth(), ended: string[] = [];
    a.onRevoked(s => { ended.push(s); });
    const one = a.addAccess('one-'.repeat(10)), two = a.addAccess('two-'.repeat(10)), first = req({ authorization: `Bearer ${'one-'.repeat(10)}` });
    const who = a.identify(first)!;
    expect(who).toEqual({ via: 'bearer', hub: true, session: expect.any(String) });
    expect(a.originExempt(first, who)).toBe(true);
    expect(a.renew(first, who)).toBeNull();
    one();
    one();
    expect(ended).toEqual([who.session]);
    expect(a.identify(first)).toBeNull();
    expect(a.identify(req({ authorization: `Bearer ${'two-'.repeat(10)}` }))).toMatchObject({ hub: true });
    two();
    expect(a.identify(req({ authorization: `Bearer ${TOKEN}` }))).toEqual({ via: 'bearer' });
    expect(a.identify(req({ authorization: 'Bearer ' }))).toBeNull();
  });
  it('is let in whatever others try, and outlives another sign-in token', () => {
    const a = auth({ bearerLimit: { max: 1, windowMs: 60_000 } }), hub = req({ authorization: `Bearer ${'one-'.repeat(10)}` });
    a.addAccess('one-'.repeat(10));
    a.identify(req({ authorization: 'Bearer nope' }));
    expect(() => a.identify(req({ authorization: 'Bearer nope' }))).toThrow(RateLimited);
    expect(a.identify(hub)).toMatchObject({ hub: true });
    a.replace(req(), { via: 'cookie', session: 's' }, { token: 'another-long-enough-token-9876543210', cookieKey: 'k' });
    expect(a.identify(hub)).toMatchObject({ hub: true });
    expect(a.identify(req({ authorization: `Bearer ${TOKEN}` }, { remoteAddress: '10.0.0.10' }))).toBeNull();
  });
  it('signs nobody out', () => {
    const a = auth(), ended: string[] = [];
    a.addAccess('one-'.repeat(10));
    a.onRevoked(s => { ended.push(s); });
    const hub = req({ authorization: `Bearer ${'one-'.repeat(10)}` });
    a.logout(hub, a.identify(hub));
    expect([ended, existsSync(join(dir, 'signed-out.json')), a.identify(hub)?.hub]).toEqual([[], false, true]);
  });
});

describe('behind a proxy', () => {
  const PROXY = { remoteAddress: '10.0.1.5' }, fwd = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.168.1.50' };
  it('believes only the proxies that are named, where some are', () => {
    const a = auth({}, { trustedProxies: ['10.0.1.0/24'] });
    expect(a.signIn(req(fwd, PROXY))).toMatch(/; Secure$/);
    expect(a.signIn(req({ 'x-forwarded-proto': 'http' }, PROXY))).not.toContain('Secure');
    expect(a.signIn(req(fwd, { remoteAddress: '192.168.1.66' }))).not.toContain('Secure');
    expect(a.signIn(req(fwd, { remoteAddress: '192.168.1.66', encrypted: true }))).toMatch(/; Secure$/);
    expect(a.sameOrigin(req({ ...fwd, host: 'deck.example', origin: 'http://deck.example' }, PROXY))).toBe(false);
    expect(a.sameOrigin(req({ ...fwd, host: 'deck.example', origin: 'https://deck.example' }, PROXY))).toBe(true);
    expect([a.from(req(fwd, PROXY)), a.from(req(fwd, { remoteAddress: '192.168.1.66' }))]).toEqual(['192.168.1.50', '192.168.1.66']);
  });
  it('is https under an https address, whatever the proxy says or leaves out', () => {
    const a = auth({}, { origin: 'https://deck.example' });
    expect(a.signIn(req({ host: 'deck.example' }))).toMatch(/; Secure$/);
    expect(a.sameOrigin(req({ host: 'deck.example', origin: 'http://deck.example' }))).toBe(false);
    expect(a.signIn(req({ host: '127.0.0.1:7433' }))).not.toContain('Secure');
  });
  it('a browser that signed in in another way has a session like any other', () => {
    const a = auth(), set = a.signIn(req());
    expect(set).toMatch(/^deck_7433=2\.[\w-]+\.[0-9a-z]+\.[0-9a-z]+\.t\.[0-9a-z]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=7776000$/);
    const who = a.identify(req({ cookie: cookieOf(set) }))!;
    expect(a.identify(req({ cookie: cookieOf(a.signIn(req())) }))?.session).not.toBe(who.session);
    a.logout(req(), who);
    expect(a.identify(req({ cookie: cookieOf(set) }))).toBeNull();
  });
});

/* ----------------------------------------------------------------- config */

describe('config', () => {
  const load = (env: Record<string, string> = {}, warns: string[] = []): FullConfig =>
    loadConfig({ PATH: '', DECK_HOST_NAME: 'Test', ...env }, { home: dir, hostname: () => 'Adas-MBP.lan', onWarn: m => { warns.push(m); } });

  it('has private defaults', () => {
    const c = load();
    expect(c).toMatchObject({ bind: '127.0.0.1', port: 7433, dataDir: join(dir, '.local/share/deck'), configDir: join(dir, '.config/deck'), claudeDir: join(dir, '.claude'), claudeBin: 'claude', hostId: 'adas-mbp', hostName: 'Test', peers: [] });
    expect(c.allowedHosts).toEqual(['localhost', '127.0.0.1', '::1', 'adas-mbp.lan', 'adas-mbp', 'adas-mbp.local']);
    expect(c.token).toMatch(/^[\w-]{43}$/);
    expect(statSync(join(c.configDir, 'token')).mode & 0o777).toBe(0o600);
    expect(statSync(c.configDir).mode & 0o777).toBe(0o700);
    expect(statSync(c.dataDir).mode & 0o777).toBe(0o700);
    expect(load().token).toBe(c.token); // generated once
    expect(existsSync(join(dir, '.claude'))).toBe(false); // never created, never written
  });

  it('sessions start in the first there is of the usual folders, or where the environment says', () => {
    expect(load().startDir).toBe(join(dir, 'dev'));
    expect(existsSync(join(dir, 'dev'))).toBe(false);
    mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'projects'));
    expect(load().startDir).toBe(join(dir, 'projects'));
    expect(load({ DECK_START: '~/work' }).startDir).toBe(join(dir, 'work'));
  });

  it('reads the environment', () => {
    const c = load({ DECK_BIND: '100.64.0.1', DECK_PORT: '8000', DECK_TOKEN: ` ${TOKEN} `, DECK_DATA: join(dir, 'd'), DECK_CONFIG: '~/c', DECK_CLAUDE_DIR: join(dir, 'fixtures'), DECK_CLAUDE_BIN: '/opt/claude', DECK_ALLOWED_HOSTS: 'Deck.Example:443, other.example.', DECK_HOST_ID: 'mac_1' });
    expect(c).toMatchObject({ bind: '100.64.0.1', port: 8000, token: TOKEN, dataDir: join(dir, 'd'), configDir: join(dir, 'c'), claudeDir: join(dir, 'fixtures'), claudeBin: '/opt/claude', hostId: 'mac_1' });
    expect(c.allowedHosts).toEqual(expect.arrayContaining(['100.64.0.1', 'deck.example', 'other.example']));
    expect(existsSync(join(dir, 'c/token'))).toBe(false);
  });

  it('takes an address of its own, and proxies to believe', () => {
    const c = load({ DECK_ORIGIN: 'http://Deck.localhost:7433/', DECK_TRUSTED_PROXIES: '10.0.0.9, 172.16.0.0/12,fd00::/8' });
    expect([c.origin, c.trustedProxies]).toEqual(['http://deck.localhost:7433', ['10.0.0.9', '172.16.0.0/12', 'fd00::/8']]);
    expect(c.allowedHosts).toContain('deck.localhost');
    expect([load().origin, load().trustedProxies]).toEqual([undefined, []]);
    const l = addressList(c.trustedProxies);
    expect(['10.0.0.9', '10.0.0.8', '172.31.255.1', '172.32.0.1'].map(a => l.check(a, 'ipv4'))).toEqual([true, false, true, false]);
    expect(['fd12::1', 'fe80::1'].map(a => l.check(a, 'ipv6'))).toEqual([true, false]);
    for (const v of ['deck.localhost', 'ftp://deck', 'http://deck/path', 'http://u:p@deck', 'http://deck?x']) expect(() => load({ DECK_ORIGIN: v }), v).toThrow(ConfigError);
    for (const v of ['proxy', '10.0.0.0/33', '10.0.0/8', '::/129', '10.0.0.1/']) expect(() => load({ DECK_TRUSTED_PROXIES: v }), v).toThrow(ConfigError);
  });

  it('refuses what cannot work', () => {
    const bad: Record<string, string>[] = [{ DECK_PORT: 'abc' }, { DECK_PORT: '70000' }, { DECK_HOST_ID: 'self' }, { DECK_HOST_ID: 'Has Space' }, { DECK_TOKEN: 'short', DECK_BIND: '0.0.0.0' }];
    for (const env of bad) expect(() => load(env), JSON.stringify(env)).toThrow(ConfigError);
    const warns: string[] = [];
    expect(load({ DECK_TOKEN: 'short' }, warns).token).toBe('short'); // only reachable from this machine
    expect(warns.join()).toContain('shorter than 16');
  });

  it('keeps its id when the machine gets another name', () => {
    expect(load().hostId).toBe('adas-mbp');
    const moved = loadConfig({ PATH: '' }, { home: dir, hostname: () => 'dhcp-17.cafe' });
    expect(moved.hostId).toBe('adas-mbp');
    expect(moved.allowedHosts).toContain('dhcp-17.cafe');
    expect([hostSlug('My Mac (2).local'), hostSlug('...'), hostSlug('self'), hostSlug('x'.repeat(50)).length]).toEqual(['my-mac-2', 'host', 'host', 32]);
  });

  it('tightens a loose token file and says so', () => {
    const warns: string[] = [], c = load(), file = join(c.configDir, 'token');
    chmodSync(file, 0o644);
    expect(load({}, warns).token).toBe(c.token);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(warns.join()).toContain('644');
    writeFileSync(file, '\n');
    expect(() => load()).toThrow(/is empty/);
  });

  it('agrees on one secret when two processes create it at once', () => {
    const file = join(dir, 's');
    expect(secretFile(file, () => { writeFileSync(file, 'theirs\n', { mode: 0o600 }); return 'mine'; })).toBe('theirs');
    expect(readFileSync(file, 'utf8')).toBe('theirs\n');
  });

  const hosts = (data: unknown, mode = 0o600): void => {
    const file = join(dir, '.config/deck/hosts.json');
    mkdirSync(join(dir, '.config/deck'), { recursive: true });
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode });
    chmodSync(file, mode);
  };
  const peer = { id: 'desktop', name: 'Desktop', url: 'http://desktop:7433', token: 'peer-token' };

  it('reads peers and skips its own entry', () => {
    hosts({ hosts: [peer, { id: 'adas-mbp', name: 'My Mac', url: 'http://mbp:7433', token: 't' }, { id: 'nas', url: 'https://nas.example/' }], allowedHosts: ['deck.example'], gone: ['x'] });
    const c = loadConfig({ PATH: '' }, { home: dir, hostname: () => 'Adas-MBP.lan' });
    expect(c.peers).toEqual([peer, { id: 'nas', name: 'nas', url: 'https://nas.example', token: '' }]);
    expect(c.hostName).toBe('My Mac');
    expect(c.allowedHosts).toContain('deck.example');
    hosts([peer]);
    expect(load().peers).toEqual([peer]);
  });

  it('refuses a file with tokens that others can read, naming the fix and no token', () => {
    for (const mode of [0o640, 0o604, 0o644, 0o660, 0o666]) {
      hosts({ hosts: [peer] }, mode);
      const e = (() => { try { load(); } catch (x) { return x as Error; } return undefined; })();
      expect(e).toBeInstanceOf(ConfigError);
      expect(e!.message).toContain('chmod 600');
      expect(e!.message).not.toContain('peer-token');
    }
    hosts({ hosts: [{ ...peer, token: undefined }] }, 0o644); // nothing secret in it
    expect(load().peers).toHaveLength(1);
  });

  it('explains a broken file', () => {
    const bad: [unknown, RegExp][] = [
      ['{', /not valid JSON/], ['7', /must hold/], [{ hosts: {} }, /must be a list/], [[{ ...peer, id: 'self' }], /needs an "id"/], [[{ ...peer, id: 'Bad Id' }], /needs an "id"/], [[null], /needs an "id"/],
      [[{ ...peer, url: 'desktop' }], /needs a "url"/], [[{ ...peer, url: 'ftp://x' }], /must be http/], [[{ ...peer, url: 'http://u:p@x' }], /must be http/], [[{ ...peer, url: 'http://x/path' }], /must be http/],
      [[peer, peer], /used twice/], [[{ ...peer, token: 'two words' }], /cannot be sent/], [[{ ...peer, token: 'a\r\nX: y' }], /cannot be sent/],
    ];
    for (const [data, message] of bad) { hosts(data); expect(() => load(), JSON.stringify(data)).toThrow(message); }
  });

  it('listens on loopback as well', () => {
    expect(listenAddresses('127.0.0.1')).toEqual(['127.0.0.1']);
    expect(listenAddresses('100.64.0.1, 10.0.0.2')).toEqual(['127.0.0.1', '100.64.0.1', '10.0.0.2']);
    expect(listenAddresses('100.64.0.1,127.0.0.1')).toEqual(['100.64.0.1', '127.0.0.1']);
    expect(listenAddresses('0.0.0.0,10.0.0.2')).toEqual(['0.0.0.0']);
    expect(listenAddresses('::')).toEqual(['::']);
    expect(listenAddresses('localhost,10.0.0.2')).toEqual(['127.0.0.1', '10.0.0.2']);
  });

  it('finds its root from source and from the bundle', () => {
    expect(packageRoot('/x/repo/server')).toBe('/x/repo');
    expect(packageRoot('/x/rel/dist/server')).toBe('/x/rel');
  });

  it('normalizes names', () => {
    for (const [raw, want] of [['A.b:80', 'a.b'], ['[FE80::1]:80', 'fe80::1'], ['::1', '::1'], ['a.', 'a'], ['a_b', 'a_b'], ['-a', null], ['a/b', null], ['a:b', null], ['', null], ['[zz]', null], ['a b', null]] as const) expect([raw, normalizeName(raw)]).toEqual([raw, want]);
  });

  it('keeps the sign-in token and a surrounding Claude session out of the environment of children', () => {
    const inside: NodeJS.ProcessEnv = { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_SSE_PORT: '1', ANTHROPIC_API_KEY: 'k', AI_AGENT: 'x', DECK_PORT: '1', DECK_TOKEN: 't', DECK_GITEA_CLIENT_SECRET: 's' };
    scrubEnv(inside);
    expect(inside).toEqual({ PATH: '/bin', DECK_PORT: '1' });
    const outside: NodeJS.ProcessEnv = { PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/x', DECK_TOKEN: 't' };
    scrubEnv(outside);
    expect(outside).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/x' });
  });
});

/* ---------------------------------------------------- the whole front door */

describe('the app', () => {
  interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: any }
  let server: Server, port: number, origin: string, app: ReturnType<typeof createApp>, a: Auth, ran: string[], opened: string[], typed: string[], peers: ReturnType<typeof createPeers>, hub: ReturnType<typeof createHub>;
  let finish: (() => void)[], deps: Parameters<typeof createApp>[0], peerServer: Server, atPeer: { message: string[]; finish: (() => void)[]; upgrades: (() => void)[] };

  const call = (method: string, path: string, o: { headers?: Record<string, string>; body?: unknown; origin?: boolean | string } = {}): Promise<Reply> => new Promise((resolve, reject) => {
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string> = { ...(o.origin ? { origin: o.origin === true ? origin : o.origin } : {}), ...(body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}), ...o.headers };
    const r = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, res => {
      let text = '';
      res.on('data', d => { text += String(d); });
      res.on('end', () => { let json: any; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode!, headers: res.headers, text, json }); });
    });
    r.on('error', reject);
    r.end(body);
  });
  const signIn = async (): Promise<string> => {
    const r = await call('POST', '/api/login', { body: { token: TOKEN }, origin: true });
    expect([r.status, r.json]).toEqual([200, { ok: true }]);
    return cookieOf(r.headers['set-cookie']![0]!);
  };
  const socket = (path: string, headers: Record<string, string> = {}): Promise<{ status: number; ws?: WebSocket; first?: Promise<string> }> => new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    const first = new Promise<string>(r => { ws.once('message', d => r(String(d))); });
    ws.on('error', () => {});
    ws.once('open', () => resolve({ status: 101, ws, first }));
    ws.once('unexpected-response', (r, res) => { r.destroy(); resolve({ status: res.statusCode! }); });
  });
  const closeCode = (ws: WebSocket): Promise<number> => new Promise(r => { ws.once('close', c => r(c)); });

  /** A socket made by hand, which does not answer anything, not even a close. */
  async function deafSocket(path: string, headers: Record<string, string>): Promise<{ raw: Socket; type(text: string): void; heard(): Buffer; closed: () => boolean }> {
    const raw = connect(port, '127.0.0.1');
    let got = Buffer.alloc(0), ended = false;
    raw.on('error', () => {});
    raw.on('data', (d: Buffer) => { got = Buffer.concat([got, d]); });
    raw.once('close', () => { ended = true; });
    raw.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    await until(() => got.includes('\r\n\r\n'));
    expect(got.toString('latin1')).toMatch(/^HTTP\/1\.1 101 /);
    const type = (text: string): void => { if (!raw.destroyed) raw.write(Buffer.concat([Buffer.from([0x82, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)])); };
    return { raw, type, heard: () => got, closed: () => ended };
  }
  const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
  async function until(f: () => unknown, ms = 4000): Promise<void> {
    const end = Date.now() + ms;
    while (!f()) { if (Date.now() > end) throw new Error('waited too long'); await sleep(3); }
  }

  beforeEach(async () => {
    ran = []; opened = []; typed = []; finish = []; atPeer = { message: [], finish: [], upgrades: [] };
    const peerSockets = new WebSocketServer({ noServer: true });
    peerServer = createServer((q, s) => {
      if (q.url === '/api/h/self/host') s.end('{"id":"other"}'); else { q.resume(); atPeer.finish.push(() => { s.end('{"ok":true}'); }); }
    });
    peerServer.on('upgrade', (q, s, head) => { atPeer.upgrades.push(() => peerSockets.handleUpgrade(q, s, head, ws => { ws.on('message', d => { atPeer.message.push(String(d)); }); })); });
    await new Promise<void>(r => peerServer.listen(0, '127.0.0.1', r));
    const c = config({ peers: [{ id: 'other', name: 'Other', url: 'http://127.0.0.1:9', token: 'x' }, { id: 'slow', name: 'Slow', url: `http://127.0.0.1:${(peerServer.address() as AddressInfo).port}`, token: 'x' }] });
    const router = createRouter(silentLog);
    router.on('GET', 'sessions', ctx => { ran.push(`GET sessions on ${ctx.params.host}`); return []; });
    router.on('POST', 'sessions/:sid/send', () => { ran.push('send'); return { ok: true }; });
    router.on('DELETE', 'shells/:id', () => { ran.push('delete'); return { ok: true }; });
    for (const path of ['spawn', 'uploads', 'update', 'sessions/:sid/stop']) router.on('POST', path, () => new Promise(r => { finish.push(() => r({ ok: true })); }));
    router.on('GET', 'slow', () => new Promise(r => { finish.push(() => r({ ok: true })); }));
    const none = (): (() => void) => () => {};
    const handle: TermHandle = { cols: 80, rows: 24, snapshot: async () => '', onData: none, onExit: none, write(d) { typed.push(String(d)); }, resize() {}, close() {} };
    const services = {
      config: c,
      registry: { list: () => [], onChange: none }, host: { info: () => ({ id: 'here', name: 'Here', status: 'online' }), onChange: none },
      shells: { list: () => [], onChange: none, open: async (id: string, cols: number, rows: number) => { opened.push(`shell ${id} ${cols}x${rows}`); return handle; } },
      update: { state: () => ({ status: 'idle' }), onChange: none },
      live: { openTerminal: async (sid: string, cols: number, rows: number) => { opened.push(`attach ${sid} ${cols}x${rows}`); return handle; } },
    } as unknown as Services;
    a = createAuth(c, silentLog, { delayMs: 0 });
    peers = createPeers(c, silentLog);
    hub = createHub(services, silentLog);
    deps = {
      config: c, log: silentLog, services, router, auth: a, peers, hub, files: createStatic({ clientDir: c.clientDir, log: silentLog }),
      bridge: (ws, h) => { void h.then(t => { ws.send('bridged'); ws.on('message', d => t.write(String(d))); }); },
    };
    app = createApp(deps);
    server = createServer(app.handle);
    server.on('upgrade', app.upgrade);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });
  afterEach(() => { app.disconnect(); app.terminate(); peers.stop(); for (const s of [server, peerServer]) { s.close(); s.closeAllConnections(); } });

  it('answers the shell, /healthz and /api/me without a sign-in, and nothing else', async () => {
    expect((await call('GET', '/healthz')).json).toEqual({ ok: true, sha: 'abc' });
    expect((await call('GET', '/api/me')).json).toEqual({ authed: false, host: 'here', hosts: [], build: { sha: 'abc', builtAt: 1, client: 'c1', protocol: 1 } });
    expect((await call('GET', '/')).status).toBe(503); // served, only not built here
    for (const p of ['/api/hosts', '/api/h/here/sessions', '/api/h/self/sessions', '/api/h/other/sessions', '/api/h/nobody/x', '/api/anything', '/api', '/api/h/here/fs/raw?path=/etc/passwd', '/api//h/here/sessions', '/api/h/here/../here/sessions', '/api/%68/here/sessions']) {
      const r = await call('GET', p);
      expect([p, r.status, r.json?.error]).toEqual([p, 401, 'unauthorized']);
    }
    for (const [m, p] of [['POST', '/api/logout'], ['POST', '/api/h/here/sessions/a/send'], ['DELETE', '/api/h/here/shells/a'], ['PUT', '/api/h/here/x']] as const) {
      expect([p, (await call(m, p, { origin: true, body: {} })).status]).toEqual([p, 401]);
      expect([p, (await call(m, p, { body: {} })).status]).toEqual([p, 403]); // no Origin
    }
    expect(ran).toEqual([]);
  });

  it('lets a signed-in browser in, and out again', async () => {
    const cookie = await signIn();
    const me = await call('GET', '/api/me', { headers: { cookie } });
    expect(me.json).toMatchObject({ authed: true, host: 'here', hosts: [{ id: 'here', name: 'Here', self: true }, { id: 'other', name: 'Other', self: false }, { id: 'slow', name: 'Slow', self: false }] });
    expect((await call('GET', '/api/h/here/sessions', { headers: { cookie } })).status).toBe(200);
    expect((await call('GET', '/api/h/self/sessions', { headers: { cookie } })).status).toBe(200);
    expect((await call('POST', '/api/h/here/sessions/abc/send', { headers: { cookie }, origin: true, body: {} })).json).toEqual({ ok: true });
    expect(ran).toEqual(['GET sessions on here', 'GET sessions on here', 'send']);
    expect((await call('GET', '/api/h/nobody/sessions', { headers: { cookie } })).json.error).toBe('unknown-host');
    const hosts = (await call('GET', '/api/hosts', { headers: { cookie } })).json;
    expect(hosts.map((h: any) => [h.id, h.status])).toEqual([['here', 'online'], ['other', 'offline'], ['slow', 'offline']]);

    const out = await call('POST', '/api/logout', { headers: { cookie }, origin: true, body: {} });
    expect([out.status, out.headers['set-cookie']![0]!.includes('Max-Age=0')]).toEqual([200, true]);
    expect((await call('GET', '/api/h/here/sessions', { headers: { cookie } })).status).toBe(401);
    expect((await call('GET', '/api/me', { headers: { cookie } })).json.authed).toBe(false);
  });

  it('refuses other sites: foreign Origin, missing Origin, foreign Host', async () => {
    const cookie = await signIn();
    for (const o of ['http://evil.example', 'null', `http://localhost:${port}`, `http://127.0.0.1:${port + 1}`]) {
      expect([o, (await call('POST', '/api/h/here/sessions/a/send', { headers: { cookie }, origin: o, body: {} })).json.error]).toEqual([o, 'bad-origin']);
      expect([o, (await call('DELETE', '/api/h/here/shells/a', { headers: { cookie }, origin: o })).status]).toEqual([o, 403]);
      expect([o, (await call('POST', '/api/login', { origin: o, body: { token: TOKEN } })).status]).toEqual([o, 403]);
    }
    expect((await call('POST', '/api/h/here/sessions/a/send', { headers: { cookie }, body: {} })).status).toBe(403);
    for (const p of ['/', '/healthz', '/api/me', '/api/h/here/sessions']) {
      const r = await call('GET', p, { headers: { cookie, host: 'evil.example' } });
      expect([p, r.status, r.json.error]).toEqual([p, 421, 'host-not-allowed']);
    }
    expect((await call('OPTIONS', '/api/h/here/sessions', { headers: { cookie }, origin: 'http://evil.example' })).status).toBe(405);
    expect(ran).toEqual([]);
  });

  it('refuses to read for a page on another port, which the browser takes for the same site', async () => {
    const cookie = await signIn();
    for (const [site, status] of [['same-site', 403], ['cross-site', 403], ['same-origin', 200], ['none', 200]] as const) {
      expect([site, (await call('GET', '/api/h/here/sessions', { headers: { cookie, 'sec-fetch-site': site } })).status]).toEqual([site, status]);
    }
    expect(ran).toHaveLength(2);
    expect((await call('GET', '/', { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status).toBe(503); // a link to the deck, only not built here
  });

  it('lets another node in with the token, without an Origin', async () => {
    const authorization = `Bearer ${TOKEN}`;
    expect((await call('POST', '/api/h/self/sessions/a/send', { headers: { authorization }, body: {} })).status).toBe(200);
    expect((await call('POST', '/api/h/self/sessions/a/send', { headers: { authorization, cookie: 'deck_7433=x' }, body: {} })).status).toBe(403);
    expect((await call('GET', '/api/h/self/sessions', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const loop = await call('GET', '/api/h/other/sessions', { headers: { authorization, 'x-deck-hop': '1' } });
    expect([loop.status, loop.json.error]).toEqual([508, 'loop']);
  });

  it('leads a hub to this machine only, also one that leaves out that it is one', async () => {
    const authorization = `Bearer ${'access-'.repeat(6)}`, release = a.addAccess('access-'.repeat(6));
    expect((await call('GET', '/api/h/self/sessions', { headers: { authorization } })).status).toBe(200);
    const other = await call('GET', '/api/h/other/sessions', { headers: { authorization } });
    expect([other.status, other.json.error]).toEqual([508, 'loop']);
    expect((await socket('/ws/h/other', { authorization })).status).toBe(508);
    release();
    expect((await call('GET', '/api/h/self/sessions', { headers: { authorization } })).status).toBe(401);
  });

  it('says how long to wait after too many wrong tokens', async () => {
    for (let i = 0; i < 10; i++) expect((await call('POST', '/api/login', { origin: true, body: { token: 'no' } })).status).toBe(401);
    const r = await call('POST', '/api/login', { origin: true, body: { token: 'no' } });
    expect([r.status, Number(r.headers['retry-after']) > 200, r.headers['set-cookie']]).toEqual([429, true, undefined]);
    await signIn(); // the right token is not kept out by whoever did that
  });

  it('leads everyone to its own address when it has one, and signs in nowhere else', async () => {
    const c = { ...deps.config, origin: `http://deck.example:${port}` };
    const only = createApp({ ...deps, config: c, auth: createAuth(c, silentLog, { delayMs: 0 }) });
    server.removeAllListeners('request');
    server.on('request', only.handle);
    const there = { host: `deck.example:${port}` };
    const page = await call('GET', '/s/abc?x=1');
    expect([page.status, page.headers.location]).toEqual([302, `http://deck.example:${port}/s/abc?x=1`]);
    expect((await call('GET', '//evil.example/x')).headers.location).toBe(`http://deck.example:${port}/evil.example/x`);
    expect((await call('GET', '/', { headers: there })).status).toBe(503); // served, only not built here
    expect((await call('GET', '/healthz')).status).toBe(200); // the launcher asks at 127.0.0.1
    expect((await call('POST', '/api/login', { origin: true, body: { token: TOKEN } })).json).toEqual({ error: 'wrong-address', message: `Sign in at http://deck.example:${port}.` });
    expect((await call('POST', '/api/login', { origin: c.origin, headers: there, body: { token: TOKEN } })).status).toBe(200);
    expect((await call('GET', '/api/h/self/sessions', { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200); // other nodes use whatever name they know
  });

  it('copes with odd sign-in bodies', async () => {
    for (const body of [null, [], 'x', 7, {}, { token: null }, { token: {} }]) expect((await call('POST', '/api/login', { origin: true, body })).status).toBe(401);
    expect((await call('POST', '/api/login', { origin: true, body: { token: 'x'.repeat(5000) } })).status).toBe(413);
    expect((await call('GET', '/api/login')).status).toBe(405);
    expect((await call('POST', '/api/me', { origin: true, body: {} })).status).toBe(405);
  });

  it('refuses addresses that are not paths', async () => {
    expect((await call('GET', 'http://evil.example/api/me')).status).toBe(400);
    expect((await call('GET', '/api/h/%zz/sessions', { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(400);
    expect((await call('GET', '/ws/h/here')).status).toBe(426);
    expect((await call('POST', '/', { origin: true, body: {} })).status).toBe(405);
  });

  it('puts the raw-file policy on every API answer', async () => {
    const r = await call('GET', '/api/me');
    expect(r.headers['content-security-policy']).toBe("sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    expect([r.headers['x-content-type-options'], r.headers['cache-control'], r.headers['access-control-allow-origin']]).toEqual(['nosniff', 'no-store', undefined]);
  });

  it('opens sockets only for signed-in pages of this origin', async () => {
    const cookie = await signIn();
    for (const path of ['/ws/h/here', '/ws/h/here/term/attach/abc', '/ws/h/here/term/shell/abc', '/ws/h/other']) {
      expect([path, (await socket(path)).status]).toEqual([path, 401]);
      expect([path, (await socket(path, { origin })).status]).toEqual([path, 401]);
      expect([path, (await socket(path, { cookie })).status]).toEqual([path, 403]);
      expect([path, (await socket(path, { cookie, origin: 'http://evil.example' })).status]).toEqual([path, 403]);
      expect([path, (await socket(path, { cookie, origin, host: 'evil.example' })).status]).toEqual([path, 421]);
    }
    for (const path of ['/ws', '/ws/h', '/ws/h/here/x', '/ws/h/here/term/other/x', '/ws/h/nobody', '/other']) expect([path, (await socket(path, { cookie, origin })).status]).toEqual([path, 404]);
    expect((await socket('/ws/h/here/term/shell/..%2fx', { cookie, origin })).status).toBe(400);
    expect((await socket('/ws/h/other', { authorization: `Bearer ${TOKEN}`, 'x-deck-hop': '1' })).status).toBe(508);
    expect(opened).toEqual([]);

    const ok = await socket('/ws/h/here', { cookie, origin });
    expect(ok.status).toBe(101);
    expect(hub.clients()).toBe(1);
    expect((await socket('/ws/h/self', { authorization: `Bearer ${TOKEN}` })).status).toBe(101);
  });

  it('hands terminals to the bridge with the size asked for', async () => {
    const cookie = await signIn();
    expect(await (await socket('/ws/h/here/term/attach/abc-1?cols=132&rows=50', { cookie, origin })).first).toBe('bridged');
    expect(await (await socket('/ws/h/here/term/shell/s1?cols=99999&rows=x', { cookie, origin })).first).toBe('bridged');
    expect(opened).toEqual(['attach abc-1 132x50', 'shell s1 120x40']);
  });

  it('closes a browser\'s sockets when it signs out, and no others', async () => {
    const cookie = await signIn(), second = await signIn();
    const mine = (await socket('/ws/h/here', { cookie, origin })).ws!, term = (await socket('/ws/h/here/term/shell/s1', { cookie, origin })).ws!, theirs = (await socket('/ws/h/here', { cookie: second, origin })).ws!;
    const closed = Promise.all([closeCode(mine), closeCode(term)]);
    await call('POST', '/api/logout', { headers: { cookie }, origin: true, body: {} });
    expect(await closed).toEqual([4401, 4401]);
    expect(theirs.readyState).toBe(WebSocket.OPEN);
  });

  it('hears nothing more from a socket once its browser has signed out, even if that never lets go', async () => {
    const cookie = await signIn();
    const deaf = await deafSocket('/ws/h/here/term/shell/s1', { cookie, origin });
    await until(() => deaf.heard().includes('bridged'));
    deaf.type('before');
    await until(() => typed.length === 1);
    const json = await deafSocket('/ws/h/here', { cookie, origin });
    await until(() => json.heard().includes('"hello"'));
    await call('POST', '/api/logout', { headers: { cookie }, origin: true, body: {} });
    const t0 = Date.now();
    while (!deaf.closed() && Date.now() - t0 < 3000) { deaf.type('after'); json.type('{"t":"ping","at":7}'); await sleep(20); }
    expect(deaf.closed()).toBe(true);
    expect(typed).toEqual(['before']);
    expect(json.heard().includes('pong')).toBe(false);
    await until(() => json.closed());
  });

  it('does not open a socket for someone who signed out while another host was being reached', async () => {
    const cookie = await signIn();
    const late = socket('/ws/h/slow/term/shell/s1', { cookie, origin }), other = socket('/ws/h/slow/term/shell/s2', { authorization: `Bearer ${TOKEN}` });
    await until(() => atPeer.upgrades.length === 2);
    await call('POST', '/api/logout', { headers: { cookie }, origin: true, body: {} });
    for (const go of atPeer.upgrades) go();
    expect([(await late).status, (await other).status]).toEqual([401, 101]);
  });

  it('does not open one either while it goes down', async () => {
    const cookie = await signIn();
    const late = socket('/ws/h/slow/term/shell/s1', { cookie, origin });
    await until(() => atPeer.upgrades.length === 1);
    app.disconnect();
    atPeer.upgrades[0]!();
    expect((await late).status).toBe(503);
  });

  it('tells what a restart would cut off, here and at another host, and waits for it', async () => {
    const cookie = await signIn(), post = (path: string): Promise<Reply> => call('POST', path, { headers: { cookie }, origin: true, body: {} });
    expect(app.busy()).toBe(false);
    const reads = call('GET', '/api/h/here/slow', { headers: { cookie } }), update = post('/api/h/here/update');
    await until(() => finish.length === 2);
    expect(app.busy()).toBe(false); // can be asked for again; and an update must not wait for the request for it

    for (const [path, what] of [['spawn', 'a session is being started'], ['uploads', 'a file is being uploaded'], ['sessions/a/stop', 'something is still being done']] as const) {
      const p = post(`/api/h/here/${path}`);
      await until(() => finish.length === 3);
      expect(app.busy()).toBe(what);
      finish.pop()!();
      expect((await p).status).toBe(200);
      await until(() => app.busy() === false);
    }

    const sent = post('/api/h/slow/sessions/a/send');
    await until(() => atPeer.finish.length === 1);
    expect(app.busy()).toBe('a message is being sent');
    let drained = false;
    const drain = app.drain(5000).then(() => { drained = true; });
    expect((await post('/api/h/here/sessions/a/send')).json).toMatchObject({ error: 'restarting' });
    expect((await post('/api/h/slow/sessions/a/send')).status).toBe(503);
    expect((await call('GET', '/api/h/here/sessions', { headers: { cookie } })).status).toBe(200);
    await sleep(30);
    expect([drained, ran.includes('send'), atPeer.finish.length]).toEqual([false, false, 1]);
    atPeer.finish[0]!();
    expect((await sent).json).toEqual({ ok: true });
    await drain;
    expect(app.busy()).toBe(false);
    for (const f of finish) f();
    await Promise.all([reads, update]);
    await app.drain(5000); // nothing left
  });

  it('counts work whose browser has left, until it ends, and does not wait for it for ever', async () => {
    const cookie = await signIn();
    const r = request({ host: '127.0.0.1', port, path: '/api/h/here/spawn', method: 'POST', headers: { cookie, origin, 'content-length': 2 }, agent: false });
    r.on('error', () => {});
    r.end('{}');
    await until(() => finish.length === 1);
    r.destroy();
    await sleep(50);
    expect(app.busy()).toBe('a session is being started');
    const t0 = Date.now();
    await app.drain(60);
    expect([Date.now() - t0 >= 55, app.busy()]).toEqual([true, 'a session is being started']);
    finish[0]!();
    await until(() => app.busy() === false);
  });

  it('asks every socket to come back when it restarts, and takes no new ones', async () => {
    const cookie = await signIn();
    const json = (await socket('/ws/h/here', { cookie, origin })).ws!, term = (await socket('/ws/h/here/term/shell/s1', { cookie, origin })).ws!;
    const closed = Promise.all([closeCode(json), closeCode(term)]);
    app.disconnect();
    expect(await closed).toEqual([1012, 1012]);
    expect((await socket('/ws/h/here', { cookie, origin })).status).toBe(503);
  });
});

/* ---------------------------------------------------- the process itself */

describe('the server process', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  let child: ChildProcess | undefined;
  afterEach(() => { child?.kill('SIGKILL'); });

  const ask = (port: number, method: string, path: string, body?: string): Promise<number | string> => new Promise(resolve => {
    const r = request({ host: '127.0.0.1', port, path, method, headers: { origin: `http://127.0.0.1:${port}` }, agent: false }, res => { res.resume(); resolve(res.statusCode!); });
    r.on('error', e => resolve((e as NodeJS.ErrnoException).code ?? e.message));
    r.setTimeout(3000, () => { r.destroy(new Error('no answer')); });
    r.end(body);
  });
  async function boot(stdio: [unknown, unknown], wrap?: string): Promise<{ port: number; exit: Promise<number | null> }> {
    const s = createServer();
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
    const { port } = s.address() as AddressInfo;
    await new Promise(r => s.close(r));
    const bin = join(dir, 'claude');
    writeFileSync(bin, '#!/bin/sh\ncase "$1" in agents) echo "[]";; esac\n', { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: dir, DECK_PORT: String(port), DECK_DATA: join(dir, 'data'), DECK_CONFIG: join(dir, 'config'), DECK_CLAUDE_DIR: join(dir, 'claude-dir'),
      DECK_CLAUDE_BIN: bin, DECK_PTYD: join(dir, 'no-ptyd'), DECK_TOKEN: TOKEN,
    };
    const args = ['--import', 'tsx', 'server/main.ts'];
    child = wrap ? spawn('/bin/bash', ['-c', wrap, 'bash', process.execPath, ...args], { cwd: root, env, stdio: ['ignore', ...stdio] as never }) : spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', ...stdio] as never });
    const exit = new Promise<number | null>(r => { child!.once('exit', r); });
    for (const end = Date.now() + 15_000; ;) {
      if (await ask(port, 'GET', '/healthz') === 200) break;
      if (child.exitCode !== null || Date.now() > end) throw new Error(`did not come up (exit ${child.exitCode})`);
      await new Promise(r => { setTimeout(r, 50); });
    }
    return { port, exit };
  }
  const wrong = (port: number): Promise<number | string> => ask(port, 'POST', '/api/login', '{"token":"wrong"}'); // each writes a line to the log

  it('comes up and works when its log cannot be written at all', async () => {
    const file = join(dir, 'log');
    writeFileSync(file, '');
    const fd = openSync(file, 'r');
    const { port, exit } = await boot([fd, fd]);
    closeSync(fd);
    expect([await wrong(port), await wrong(port)]).toEqual([401, 401]);
    child!.kill('SIGTERM');
    expect(await exit).toBe(0);
  });

  it('goes on when whoever reads its log leaves, at no cost, and still stops when told to', async () => {
    const { port, exit } = await boot(['pipe', 'pipe']);
    child!.stdout!.destroy(); child!.stderr!.destroy();
    expect([await wrong(port), await wrong(port), await wrong(port)]).toEqual([401, 401, 401]);
    expect(await ask(port, 'GET', '/healthz')).toBe(200);
    child!.kill('SIGTERM');
    expect(await exit).toBe(0);
  });

  it('goes on when its log can not grow any more', async () => {
    const file = join(dir, 'log'), limit = 2 << 20;
    writeFileSync(file, 'x'.repeat(limit - 600) + '\n'); // the limit fails a write just as a full disk does
    const fd = openSync(file, 'a');
    const { port, exit } = await boot([fd, fd], `trap '' XFSZ; ulimit -f ${limit / 1024}; exec "$@"`);
    closeSync(fd);
    for (let i = 0; i < 9 && statSync(file).size < limit; i++) expect(await wrong(port)).toBe(401); // the tenth would not be logged
    expect(statSync(file).size).toBe(limit);
    expect([await wrong(port), await ask(port, 'GET', '/healthz')]).toEqual([401, 200]);
    child!.kill('SIGTERM');
    expect(await exit).toBe(0);
  }, 30_000);
});

describe('a restart', () => {
  const modules: Record<string, Record<string, unknown>> = {};
  let isBusy: () => unknown, running: Running | undefined, slow: Server, answer: (() => void)[];
  beforeEach(async () => {
    const none = (): (() => void) => () => {}, quiet = { start: async () => {}, stop() {}, list: () => [], onChange: none, busy: () => false }, register = (): void => {};
    Object.assign(modules, {
      'claude/registry.ts': { createRegistry: () => quiet }, 'claude/media.ts': { createMedia: () => ({}), registerMedia: register }, 'claude/history.ts': { createHistory: () => quiet },
      'claude/live.ts': { createLive: () => quiet, registerLive: register }, 'claude/spawn.ts': { createSpawn: () => ({}), registerSpawn: register }, 'shells.ts': { createShells: () => quiet, registerShells: register },
      'files.ts': { createFiles: () => ({}), registerFiles: register }, 'uploads.ts': { createUploads: () => quiet, registerUploads: register }, 'term.ts': { bridgeTerminal() {} }, 'claude/routes.ts': { registerHistory: register },
      'update.ts': { createUpdate: (_c: unknown, _l: unknown, busy: () => unknown) => { isBusy = busy; return quiet; }, registerUpdate: register },
    });
    for (const [file, m] of Object.entries(modules)) vi.doMock(`../../server/${file}`, () => m);
    answer = [];
    slow = createServer((q, s) => { if (q.url === '/api/h/self/host') s.end('{"id":"slow"}'); else { q.resume(); answer.push(() => { s.end('{"ok":true}'); }); } });
    await new Promise<void>(r => slow.listen(0, '127.0.0.1', r));
  });
  const start = async (drainMs = 4000): Promise<void> => {
    running = await startServer(config({ port: 0, peers: [{ id: 'slow', name: 'Slow', url: `http://127.0.0.1:${(slow.address() as AddressInfo).port}`, token: 'x' }] }), silentLog, { drainMs });
  };
  afterEach(async () => {
    await running?.stop();
    slow.close(); slow.closeAllConnections();
    for (const file of Object.keys(modules)) vi.doUnmock(`../../server/${file}`);
  });
  const send = (): Promise<number | string> => new Promise(resolve => {
    const r = request({ host: '127.0.0.1', port: running!.port, path: '/api/h/slow/sessions/a/send', method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
    r.on('error', e => resolve((e as NodeJS.ErrnoException).code ?? e.message));
    r.end('{}');
  });

  it('for an update waits for a message that is on its way to another host', async () => {
    await start();
    expect(isBusy()).toBe(false);
    const sent = send();
    await vi.waitFor(() => expect(answer.length).toBe(1));
    expect(isBusy()).toBe('a message is being sent');
    answer[0]!();
    expect(await sent).toBe(200);
    await vi.waitFor(() => expect(isBusy()).toBe(false));
  });

  it('lets what is in flight finish before it cuts connections, and takes nothing new', async () => {
    await start();
    const sent = send();
    await vi.waitFor(() => expect(answer.length).toBe(1));
    let down = false;
    const stopped = running!.stop().then(() => { down = true; });
    expect(await send()).toBe(503);
    await new Promise(r => { setTimeout(r, 200); });
    expect([down, answer.length]).toEqual([false, 1]);
    answer[0]!();
    expect(await sent).toBe(200);
    await stopped;
    expect(await send()).toBe('ECONNREFUSED');
  });

  it('does not wait for ever, and then says that it may have arrived', async () => {
    await start(300);
    const r = new Promise<string>(resolve => {
      request({ host: '127.0.0.1', port: running!.port, path: '/api/h/slow/sessions/a/send', method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, agent: false }, res => { let b = ''; res.on('data', d => { b += String(d); }); res.on('end', () => resolve(`${res.statusCode} ${b}`)); }).on('error', e => resolve(e.message)).end('{}');
    });
    await vi.waitFor(() => expect(answer.length).toBe(1));
    const t0 = Date.now();
    await running!.stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    expect(await r).toBe('503 {"error":"restarting","message":"The deck is restarting. Slow may have received this all the same."}');
  });
});
