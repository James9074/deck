import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAuth } from '../../server/auth.ts';
import type { Auth } from '../../server/auth.ts';
import { createLog, silentLog } from '../../server/log.ts';
import { createOAuth } from '../../server/oauth.ts';
import type { OAuth, OAuthOptions } from '../../server/oauth.ts';
import { fakeGitea } from '../fake/gitea.ts';
import type { FakeGitea } from '../fake/gitea.ts';

interface Reply { status: number; location?: string; cookies: string[] }
let dir: string, server: Server, origin: string, g: FakeGitea, auth: Auth, oauth: OAuth, lines: string[], clock: number;

const make = (o: OAuthOptions = {}): void => {
  oauth = createOAuth({ origin, port: 7433, gitea: { url: g.url, clientId: g.clientId, clientSecret: g.clientSecret, users: ['ada', 'other-admin'] } },
    createLog({ write: (_l, line) => { lines.push(line); } }), auth, { now: () => clock, ...o });
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deck-oauth-'));
  lines = []; clock = Date.now();
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://deck.invalid');
    if (url.pathname === '/api/login/gitea') oauth.begin(req, res); else void oauth.finish(req, res, url);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  g = await fakeGitea(() => `${origin}/api/login/callback`);
  auth = createAuth({
    hostId: 'hub', hostName: 'Hub', bind: '127.0.0.1', port: 7433, token: 'a-long-enough-test-token-0123456789', allowedHosts: ['localhost'], dataDir: dir, configDir: dir, claudeDir: dir, claudeBin: 'claude', home: dir,
    peers: [], clientDir: dir, build: { sha: 'abc', builtAt: 1, client: 'c1', protocol: 1 }, origin,
    gitea: { url: g.url, clientId: g.clientId, clientSecret: 'x', users: ['ada', 'other-admin'] },
  }, silentLog, { delayMs: 0 });
  make();
});
afterEach(() => { server.close(); server.closeAllConnections(); g.stop(); rmSync(dir, { recursive: true, force: true }); });

const get = (url: string, headers: Record<string, string> = {}): Promise<Reply> => new Promise((resolve, reject) => {
  const u = new URL(url);
  const r = request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, headers: { host: u.host, ...headers }, agent: false }, res => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode!, location: (res.headers as IncomingHttpHeaders).location, cookies: res.headers['set-cookie'] ?? [] }));
  });
  r.on('error', reject);
  r.end();
});
const pair = (setCookie: string): string => setCookie.split(';')[0]!;
/** Begins, and lets Gitea send the browser back. */
async function upToCallback(): Promise<{ back: URL; cookie: string; to: URL }> {
  const r = await get(`${origin}/api/login/gitea`), to = new URL(r.location!);
  return { back: new URL((await get(to.href)).location!), cookie: pair(r.cookies[0]!), to };
}
const signedIn = (r: Reply): boolean => r.cookies.some(c => /^deck_7433=2\./.test(c));
const GONE = 'deck_7433_signin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
const refused = (why: string): Reply => ({ status: 302, location: `${origin}/#signin=${why}`, cookies: [GONE] });
const asked = (): number => g.seen.filter(s => s.startsWith('POST')).length;

describe('signing in with Gitea', () => {
  it('goes there with PKCE and state, comes back, and signs the browser in', async () => {
    const begun = await get(`${origin}/api/login/gitea`), to = new URL(begun.location!);
    expect([begun.status, to.origin + to.pathname]).toEqual([302, `${g.url}/login/oauth/authorize`]);
    expect(Object.fromEntries(to.searchParams)).toEqual({
      client_id: g.clientId, redirect_uri: `${origin}/api/login/callback`, response_type: 'code', scope: 'read:user', code_challenge_method: 'S256',
      state: expect.stringMatching(/^[\w-]{43}$/), code_challenge: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(begun.cookies).toEqual([expect.stringMatching(/^deck_7433_signin=[\w.-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/)]);

    const back = new URL((await get(to.href)).location!);
    const r = await get(back.href, { cookie: pair(begun.cookies[0]!) });
    expect([r.status, r.location]).toEqual([302, `${origin}/`]);
    expect(r.cookies).toEqual([expect.stringMatching(/^deck_7433=2\.[\w.-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/), GONE]);
    expect(auth.identify({ headers: { cookie: pair(r.cookies[0]!) }, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage)).toMatchObject({ via: 'cookie', login: g.login });
    expect(g.seen).toEqual(['GET /login/oauth/authorize', 'POST /login/oauth/access_token', 'GET /api/v1/user']);
  });

  it('takes the logins on the list, in any case, and no others', async () => {
    for (const [login, ok] of [['ADA', true], ['Other-Admin', true], ['ada2', false], ['ad', false], ['ada ', false], ['', false]] as const) {
      g.login = login;
      const { back, cookie } = await upToCallback();
      expect([login, signedIn(await get(back.href, { cookie }))]).toEqual([login, ok]);
    }
  });

  it('never uses a state or a verifier twice', async () => {
    const [a, b] = [await upToCallback(), await upToCallback()];
    for (const k of ['state', 'code_challenge']) expect(a.to.searchParams.get(k)).not.toBe(b.to.searchParams.get(k));
  });

  it('lets no other server set its cookie, over https', async () => {
    origin = 'https://deck.example';
    make();
    const headers = await new Promise<Record<string, unknown>>(resolve => {
      oauth.begin({ headers: { host: 'deck.example' }, socket: {} } as unknown as IncomingMessage, { hasHeader: () => false, writeHead(_s: number, h: Record<string, unknown>) { resolve(h); }, end() {} } as unknown as ServerResponse);
    });
    expect(headers['Set-Cookie']).toMatch(/^__Host-deck_7433_signin=[\w.-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    expect(new URL(String(headers.Location)).searchParams.get('redirect_uri')).toBe('https://deck.example/api/login/callback');
  });

  it('begins under its own name, whatever it was opened as', async () => {
    expect(await get(`${origin}/api/login/gitea`, { host: '127.0.0.1:1' })).toEqual({ status: 302, location: `${origin}/api/login/gitea`, cookies: [] });
  });
});

describe('refusing', () => {
  it('someone who is not on the list: they are told, and get nothing', async () => {
    g.login = 'mallory\u001b[2J';
    const { back, cookie } = await upToCallback();
    expect(await get(back.href, { cookie })).toEqual(refused('denied'));
    expect(lines.join('\n')).toContain('not one of DECK_USERS');
    expect(lines.join('\n')).not.toContain('\u001b');
  });

  it('a browser that did not begin', async () => {
    const mine = await upToCallback(), theirs = await upToCallback(), other = new URL(mine.back);
    expect(await get(mine.back.href)).toEqual(refused('expired'));
    expect(await get(mine.back.href, { cookie: theirs.cookie })).toEqual(refused('expired'));
    other.searchParams.set('state', '');
    expect(await get(other.href, { cookie: mine.cookie })).toEqual(refused('expired'));
    other.searchParams.delete('state');
    expect(await get(other.href, { cookie: mine.cookie })).toEqual(refused('expired'));
    expect(asked()).toBe(0);
    expect(signedIn(await get(mine.back.href, { cookie: mine.cookie }))).toBe(true);
  });

  it('a cookie that was not issued here', async () => {
    const { back, cookie } = await upToCallback(), at = cookie.indexOf('='), name = cookie.slice(0, at);
    const [state, verifier, until, sig] = cookie.slice(at + 1).split('.');
    for (const v of ['', 'x', `${state}.${verifier}`, `${state}.${verifier}.${until}.`, `${state}.${verifier}.${until}.${sig}x`, `${state}.${'A'.repeat(43)}.${until}.${sig}`, `${state}.${verifier}.zzzzzzzzzz.${sig}`, `${state}...${sig}`, '...', 'a'.repeat(5000)]) {
      expect(await get(back.href, { cookie: `${name}=${v}` })).toEqual(refused('expired'));
    }
    make(); // after a restart, what was begun before it is over
    expect(await get(back.href, { cookie })).toEqual(refused('expired'));
    expect(asked()).toBe(0);
  });

  it('one that took more than ten minutes', async () => {
    const a = await upToCallback(), b = await upToCallback();
    clock += 10 * 60_000 - 1;
    expect(signedIn(await get(a.back.href, { cookie: a.cookie }))).toBe(true);
    clock += 1;
    expect(await get(b.back.href, { cookie: b.cookie })).toEqual(refused('expired'));
  });

  it('a code that was used, or that was given to someone else', async () => {
    const mine = await upToCallback(), theirs = await upToCallback(), mixed = new URL(mine.back);
    mixed.searchParams.set('code', theirs.back.searchParams.get('code')!); // Gitea sees that the verifier does not fit
    expect(await get(mixed.href, { cookie: mine.cookie })).toEqual(refused('failed'));
    expect(signedIn(await get(mine.back.href, { cookie: mine.cookie }))).toBe(true);
    expect(await get(mine.back.href, { cookie: mine.cookie })).toEqual(refused('failed'));
  });

  it('when the person says no at Gitea, or no usable code comes back', async () => {
    g.consent = false;
    const { back, cookie } = await upToCallback(), state = back.searchParams.get('state');
    expect(await get(back.href, { cookie })).toEqual(refused('failed'));
    for (const q of [`state=${state}`, `state=${state}&code=`, `state=${state}&code=${'x'.repeat(3000)}`]) expect(await get(`${origin}/api/login/callback?${q}`, { cookie })).toEqual(refused('failed'));
    expect(asked()).toBe(0);
  });

  it('whatever Gitea does: it looks the same from outside, ends in time, and neither token nor code is in the log', async () => {
    make({ deadlineMs: 250, maxBytes: 4096, limit: { max: 100, windowMs: 1000 } });
    const reply = (status: number, body: string, headers: Record<string, string> = {}) => (_q: IncomingMessage, s: ServerResponse): void => { s.writeHead(status, headers); s.end(body); };
    const cases: [string, FakeGitea['odd'], RegExp][] = [
      ['the secret is wrong', { token: reply(400, '{"error":"unauthorized_client","error_description":"invalid client secret"}') }, /token endpoint answered 400 unauthorized_client/],
      ['it is down', { token: reply(502, '<html>bad gateway') }, /token endpoint answered 502/],
      ['not JSON', { token: reply(200, 'sekrit') }, /token endpoint answered with something else/],
      ['a list', { token: reply(200, '[]') }, /something else/],
      ['no token', { token: reply(200, '{}') }, /gave no token/],
      ['a token that is none', { token: reply(200, '{"access_token":{"a":1}}') }, /gave no token/],
      ['a token with a line break', { token: reply(200, '{"access_token":"sekrit\\r\\nx: y"}') }, /gave no token/],
      ['it leads elsewhere', { token: reply(307, '', { location: 'http://127.0.0.1:9/steal' }) }, /redirect/],
      ['too much', { token: reply(200, `{"access_token":"${'x'.repeat(8000)}"}`) }, /too much/],
      ['without end', { token: (_q, s) => { s.writeHead(200); const t = setInterval(() => { s.write('x'.repeat(1000)); }, 1); s.once('close', () => clearInterval(t)); } }, /too much/],
      ['nothing at all', { token: () => {} }, /no answer in time/],
      ['half an answer', { token: (_q, s) => { s.writeHead(200); s.write('{"access'); } }, /no answer in time/],
      ['it hangs up', { token: (_q, s) => { s.destroy(); } }, /Gitea failed/],
      ['the user is not told', { user: reply(403, '{"message":"token does not have at least one of required scope(s)"}') }, /user endpoint answered 403/],
      ['nobody', { user: reply(200, '{"login":null}') }, /named nobody/],
      ['a number', { user: reply(200, '{"login":7}') }, /named nobody/],
      ['too much about the user', { user: reply(200, `{"login":"ada","bio":"${'x'.repeat(8000)}"}`) }, /too much/],
      ['the user never comes', { user: () => {} }, /no answer in time/],
    ];
    for (const [what, odd, why] of cases) {
      g.odd = odd; lines.length = 0;
      const { back, cookie } = await upToCallback(), t0 = Date.now();
      expect([what, await get(back.href, { cookie })]).toEqual([what, refused('failed')]);
      expect([what, Date.now() - t0 < 2000]).toEqual([what, true]);
      const log = lines.join('\n');
      expect(log).toMatch(why);
      for (const secret of [...g.tokens, back.searchParams.get('code')!, back.searchParams.get('state')!, g.clientSecret, 'sekrit', cookie.split('.')[1]!]) expect(log).not.toContain(secret);
    }
  });

  it('a Gitea that is not there', async () => {
    const { back, cookie } = await upToCallback();
    g.stop();
    expect(await get(back.href, { cookie })).toEqual(refused('failed'));
    expect(lines.join('\n')).toContain('ECONNREFUSED');
  });

  it('too many attempts from one place, before Gitea is asked', async () => {
    make({ limit: { max: 2, windowMs: 60_000 } });
    g.odd = { token: (_q, s) => { s.writeHead(400); s.end('{}'); } };
    for (let i = 0; i < 2; i++) { const { back, cookie } = await upToCallback(); await get(back.href, { cookie }); }
    g.odd = {};
    const third = await upToCallback();
    expect(await get(third.back.href, { cookie: third.cookie })).toEqual(refused('failed'));
    expect(asked()).toBe(2);
    clock += 60_001;
    const later = await upToCallback();
    expect(signedIn(await get(later.back.href, { cookie: later.cookie }))).toBe(true);
  });

  it('too many at once', async () => {
    make({ atOnce: 1 });
    let release: (() => void) | undefined;
    g.odd = { token: (_q, s) => { release = () => { s.writeHead(400); s.end('{}'); }; } };
    const a = await upToCallback(), b = await upToCallback(), first = get(a.back.href, { cookie: a.cookie });
    while (!release) await new Promise(r => { setTimeout(r, 5); });
    expect(await get(b.back.href, { cookie: b.cookie })).toEqual(refused('failed'));
    release();
    expect(await first).toEqual(refused('failed'));
    expect(asked()).toBe(1);
  });
});
