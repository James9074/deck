// Who may talk to this server: Host and Origin checks, the sign-in token, the signed cookie, and bearer tokens for other nodes and the hub.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { addressList, normalizeName, secretFile } from './config.ts';
import type { FullConfig } from './config.ts';
import { HttpError } from './services.ts';
import type { Config, Log, Unsub } from './services.ts';

/** `hub`: a token from addAccess. Its session ends when that is taken back. `login`: who signed in with Gitea, and `since` when. */
export interface Identity { via: 'cookie' | 'bearer'; session?: string; issuedAt?: number; login?: string; since?: number; hub?: true }

/** Too many attempts; the router turns `retryAfterSec` into a Retry-After header. */
export class RateLimited extends HttpError {
  retryAfterSec: number;
  constructor(ms: number) {
    const s = Math.max(1, Math.ceil(ms / 1000));
    super(429, 'too-many-attempts', `Too many attempts. Try again in ${s < 90 ? `${s} s` : `${Math.ceil(s / 60)} min`}.`);
    this.retryAfterSec = s;
  }
}

export interface AuthOptions {
  now?: () => number;
  /** How long a wrong token takes to answer. */
  delayMs?: number;
  /** How long each attempt waits its turn once there have been too many from everywhere together. */
  turnMs?: number;
  loginLimit?: { max: number; windowMs: number };
  loginLimitAll?: { max: number; windowMs: number };
  bearerLimit?: { max: number; windowMs: number };
  /** When to try again to write down who signed out. */
  retryMs?: number;
  maxAgeSec?: number;
  /** How long a sign-in with Gitea lasts, however regularly it is used: an account that is closed there ends here too. */
  giteaMaxAgeSec?: number;
  /** Names that count in addition to the config's, asked every time. */
  extraHosts?: () => readonly string[];
}

export interface Auth {
  readonly cookieName: string;
  /** The Host header names this node. Stops DNS rebinding. */
  hostAllowed(req: IncomingMessage): boolean;
  /** The Origin header names the same host the request was sent to. */
  sameOrigin(req: IncomingMessage): boolean;
  /** null when not signed in; may throw RateLimited for a bearer token, never for a cookie. */
  identify(req: IncomingMessage): Identity | null;
  /** Whether this request may skip the Origin check: a bearer token that a browser would never attach by itself. */
  originExempt(req: IncomingMessage, who: Identity | null): boolean;
  /** Returns the Set-Cookie value; throws HttpError 401 or RateLimited. */
  login(req: IncomingMessage, token: unknown): Promise<string>;
  /** A Set-Cookie value for a new session of someone who has proved who they are in another way: with Gitea, as `login`. */
  signIn(req: IncomingMessage, login?: string): string;
  /** Takes this bearer token as well, until what is returned is called. That ends its sockets too. */
  addAccess(token: string): Unsub;
  /** Who a limit on attempts counts against: one IPv4 address or IPv6 /64. */
  from(req: IncomingMessage): string;
  /** Ends the session everywhere and returns the Set-Cookie value that clears it. */
  logout(req: IncomingMessage, who: Identity | null): string;
  /** A fresh Set-Cookie value when the cookie is getting old, so that regular use never signs the person out. */
  renew(req: IncomingMessage, who: Identity): string | null;
  onRevoked(cb: (session: string) => void): Unsub;
  /** Another token and cookie key from here on. Every cookie and bearer is over; the caller's browser gets a new cookie for the same session. */
  replace(req: IncomingMessage, who: Identity, secrets: { token: string; cookieKey: string }): string;
  /** After `replace`, with the one session that goes on. */
  onReplaced(cb: (keep: string | undefined) => void): Unsub;
}

const DAY = 86_400_000;
const digest = (s: string): Buffer => createHash('sha256').update(s).digest();
/** Digests first, so neither the length nor the content of the token shows in the timing. */
export const sameSecret = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

/**
 * A token nobody gets to by trying, however often (the generated one has 43 characters). The right one is then let in whatever else is
 * going on, so that nobody can keep the person out by guessing. A short one that someone made up is protected by limiting the attempts.
 */
export const unguessable = (token: string): boolean => token.length >= 24 && new Set(token).size >= 10;

/** Sliding window per key. */
export class Limiter {
  private hits = new Map<string, number[]>();
  private max: number; private windowMs: number; private now: () => number;
  constructor(o: { max: number; windowMs: number }, now: () => number) { this.max = o.max; this.windowMs = o.windowMs; this.now = now; }
  private recent(key: string): number[] {
    const since = this.now() - this.windowMs;
    const xs = (this.hits.get(key) ?? []).filter(t => t > since);
    if (xs.length) this.hits.set(key, xs); else this.hits.delete(key);
    return xs;
  }
  hit(key: string): void {
    const xs = this.recent(key);
    xs.push(this.now());
    this.hits.delete(key); this.hits.set(key, xs.slice(-this.max)); // most recent last
    if (this.hits.size > 5000) this.hits.delete(this.hits.keys().next().value!);
  }
  /** Milliseconds until the key may try again, 0 when it may now. */
  blocked(key: string): number {
    const xs = this.recent(key);
    return xs.length < this.max ? 0 : Math.max(1, xs[xs.length - this.max]! + this.windowMs - this.now());
  }
  clear(key: string): void { this.hits.delete(key); }
}

const plainIp = (a: string | undefined): string => (a ?? '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
/** One bucket per IPv4 address or IPv6 /64, which is what one machine can rotate through. */
function bucket(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full.slice(0, 4).join(':') + '::/64';
}

export function isHttps(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  const fwd = req.headers['x-forwarded-proto']; // set by a TLS proxy in front; a forged one only affects the forger's own cookie
  return /^(?:https|wss)$/i.test((Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim() ?? ''); // wss: Traefik, for a socket
}

export function cookieValues(header: string | undefined, name: string): string[] {
  const out: string[] = [];
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) out.push(part.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1'));
  }
  return out;
}

const TURNS = 20;

export function createAuth(config: Config & Partial<Pick<FullConfig, 'origin' | 'trustedProxies' | 'mode' | 'gitea'>>, log: Log, o: AuthOptions = {}): Auth {
  const now = o.now ?? Date.now;
  const delayMs = o.delayMs ?? 400, turnMs = o.turnMs ?? 500;
  const maxAgeMs = (o.maxAgeSec ?? 90 * 86_400) * 1000, giteaMaxAgeMs = (o.giteaMaxAgeSec ?? 30 * 86_400) * 1000;
  const perClient = new Limiter(o.loginLimit ?? { max: 10, windowMs: 5 * 60_000 }, now);
  const everyone = new Limiter(o.loginLimitAll ?? { max: 60, windowMs: 5 * 60_000 }, now);
  // Looser than sign-in: another node with a stale token keeps asking, and must work again as soon as the token is fixed.
  const bearers = new Limiter(o.bearerLimit ?? { max: 60, windowMs: 60_000 }, now);

  let strong = unguessable(config.token);

  const proxies = addressList(config.trustedProxies ?? []);
  const isProxy = (ip: string): boolean => isIP(ip) !== 0 && proxies.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
  /** The other end of the connection, or what a proxy we trust says is behind it: the last address in the chain that is not such a proxy. */
  function clientIp(req: IncomingMessage): string {
    let ip = plainIp(req.socket.remoteAddress);
    for (const hop of String(req.headers['x-forwarded-for'] ?? '').split(',').reverse()) {
      if (!isProxy(ip)) break;
      const at = plainIp(hop.trim().replace(/^\[(.*)\](?::\d+)?$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1'));
      if (!isIP(at)) break;
      ip = at;
    }
    return ip;
  }
  const clientKey = (req: IncomingMessage): string => bucket(clientIp(req));
  /** From this machine itself, or through something that runs on it. */
  const isLocal = (req: IncomingMessage): boolean => { const ip = clientIp(req); return ip === '::1' || /^127\./.test(ip); };

  const names = new Set(config.allowedHosts), home = config.origin ? normalizeName(new URL(config.origin).hostname) : null;
  const isHome = (req: IncomingMessage): boolean => home !== null && normalizeName(req.headers.host ?? '') === home;
  /** Whether the browser's side is https. Where proxies are named, only they are believed. */
  function secure(req: IncomingMessage): boolean {
    if (config.origin?.startsWith('https:') && isHome(req)) return true;
    return !config.trustedProxies?.length || isProxy(plainIp(req.socket.remoteAddress)) ? isHttps(req) : !!(req.socket as { encrypted?: boolean }).encrypted;
  }
  const cookieName = `deck_${config.port}`; // cookies ignore the port, so two nodes on one machine must not share a name
  // Bound to the token: changing the token signs every browser out.
  const keyFor = (cookieKey: string): Buffer => createHmac('sha256', cookieKey).update('cookie:1:').update(digest(config.token)).digest();
  let key = keyFor(secretFile(join(config.configDir, 'cookie.key'), () => randomBytes(32).toString('base64url'), m => log.warn(m)));
  // A cookie goes to every server on the same host name, whatever its port. One that was issued on this machine (localhost) is therefore
  // good on this machine only: a server that is merely forwarded to localhost sees it, and has no use for it.
  const sign = (payload: string, local: boolean): string => createHmac('sha256', key).update(local ? `local:${payload}` : payload).digest('base64url');

  const revokedFile = join(config.configDir, 'signed-out.json');
  const revoked = new Map<string, number>(); // session -> when its cookie would have expired anyway
  let notBefore = 0, retry: NodeJS.Timeout | undefined; // cookies from before this are over
  function saveRevoked(): void {
    clearTimeout(retry);
    for (const [s, until] of revoked) if (until <= now()) revoked.delete(s);
    try {
      writeFileSync(`${revokedFile}.tmp`, JSON.stringify({ ...Object.fromEntries(revoked), ...(notBefore ? { '*': notBefore } : {}) }), { mode: 0o600 });
      renameSync(`${revokedFile}.tmp`, revokedFile);
    } catch (e) {
      log.error('signed-out list not saved', e);
      retry = setTimeout(saveRevoked, o.retryMs ?? 30_000); // it holds until the next restart as it is
      retry.unref();
    }
  }
  try {
    for (const [s, at] of Object.entries(JSON.parse(readFileSync(revokedFile, 'utf8')) as Record<string, unknown>)) {
      if (typeof at === 'number' && s === '*') notBefore = at; else if (typeof at === 'number' && at > now()) revoked.set(s, at);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { // who had signed out is not known any more, so everyone has
      log.warn('signed-out list unreadable: everyone has to sign in again');
      notBefore = now();
      saveRevoked();
    }
  }
  const listeners = new Set<(session: string) => void>(), replaced = new Set<(keep: string | undefined) => void>();
  const access = new Map<string, Buffer>(); // session -> digest of a token from addAccess

  /** The cookie says how the person signed in, because who may do that can change while it is still good. */
  const setSession = (req: IncomingMessage, session: string, login?: string, from?: number): string => {
    const t = now(), since = from ?? t, end = login === undefined ? t + maxAgeMs : Math.min(t + maxAgeMs, since + giteaMaxAgeMs);
    const payload = `2.${session}.${t.toString(36)}.${end.toString(36)}.${login === undefined ? 't' : `g${Buffer.from(login).toString('base64url')}`}.${since.toString(36)}`;
    return setCookie(req, `${payload}.${sign(payload, isLocal(req))}`, Math.floor((end - t) / 1000));
  };
  const verify = (req: IncomingMessage, value: string): Identity | null => {
    const at = value.lastIndexOf('.');
    if (at < 0 || value.length > 1000) return null;
    const payload = value.slice(0, at), sig = Buffer.from(value.slice(at + 1)), want = Buffer.from(sign(payload, isLocal(req)));
    if (sig.length !== want.length || !timingSafeEqual(sig, want)) return null;
    const [v, session, issued, expires, how = 't', since = issued] = payload.split('.');
    if ((v !== '2' && (v !== '1' || config.mode === 'hub')) || !session || !issued || !expires || parseInt(expires, 36) <= now() || parseInt(issued, 36) < notBefore || revoked.has(session)) return null; // 1: from before it said how
    const who: Identity = { via: 'cookie', session, issuedAt: parseInt(issued, 36) };
    if (how === 't') return who;
    const login = Buffer.from(how.slice(1), 'base64url').toString(), from = parseInt(since!, 36);
    return config.gitea?.users.includes(login.toLowerCase()) && now() < from + giteaMaxAgeMs ? { ...who, login, since: from } : null;
  };
  const setCookie = (req: IncomingMessage, value: string, maxAge: number): string =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure(req) ? '; Secure' : ''}`;
  const signIn = (req: IncomingMessage, login?: string): string => setSession(req, randomBytes(16).toString('base64url'), login);

  // Once attempts come from everywhere at once, they are looked at one after the other.
  let turn: Promise<unknown> = Promise.resolve(), waiting = 0;
  function myTurn(): Promise<unknown> {
    if (waiting >= TURNS) throw new RateLimited(TURNS * turnMs);
    waiting++;
    return turn = turn.then(() => new Promise(r => { setTimeout(r, turnMs); })).then(() => { waiting--; });
  }

  return {
    cookieName,

    hostAllowed(req) {
      const h = req.headers.host ? normalizeName(req.headers.host) : null;
      if (!h) return false;
      // An address cannot be rebound to another site, so the one this connection arrived on is fine without being listed.
      return names.has(h) || (o.extraHosts?.().includes(h) ?? false) || (isIP(h) !== 0 && h === plainIp(req.socket.localAddress).toLowerCase());
    },

    sameOrigin(req) {
      const { origin, host } = req.headers;
      if (!origin || !host || normalizeName(host) === null) return false;
      try {
        const from = new URL(origin);
        if (from.protocol !== 'https:' && (from.protocol !== 'http:' || secure(req))) return false;
        return from.host === new URL(`${from.protocol}//${host}`).host; // URL drops default ports and case on both sides
      } catch { return false; }
    },

    identify(req) {
      const header = req.headers.authorization;
      if (header !== undefined && /^bearer\s/i.test(header)) {
        const given = digest(header.replace(/^bearer\s+/i, '').trim()), right = timingSafeEqual(given, digest(config.token));
        if (right && strong) return { via: 'bearer' };
        for (const [session, want] of access) if (timingSafeEqual(given, want)) return { via: 'bearer', session, hub: true };
        const who = `bearer:${clientKey(req)}`, wait = bearers.blocked(who);
        if (wait) throw new RateLimited(wait);
        if (right) return { via: 'bearer' };
        bearers.hit(who);
        return null;
      }
      for (const v of cookieValues(req.headers.cookie, cookieName)) {
        const who = verify(req, v);
        if (who) return who;
      }
      return null;
    },

    originExempt: (req, who) => who?.via === 'bearer' && cookieValues(req.headers.cookie, cookieName).length === 0,

    async login(req, token) {
      if (home && !isHome(req)) throw new HttpError(403, 'wrong-address', `Sign in at ${config.origin}.`);
      const who = `login:${clientKey(req)}`, right = typeof token === 'string' && sameSecret(token.trim(), config.token);
      if (!right || !strong) {
        const wait = perClient.blocked(who), crowded = everyone.blocked('*') > 0;
        if (wait) throw new RateLimited(wait);
        if (!right) { perClient.hit(who); everyone.hit('*'); } // counted before any waiting, so parallel guesses cannot slip under the limit
        if (crowded) await myTurn();
      }
      if (right) {
        perClient.clear(who);
        return signIn(req);
      }
      log.warn('sign-in refused', { from: clientKey(req) });
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      throw new HttpError(401, 'bad-token', 'That token is not right.');
    },

    signIn,

    addAccess(token) {
      const session = `access:${randomBytes(9).toString('base64url')}`;
      access.set(session, digest(token));
      return () => { if (access.delete(session)) for (const cb of [...listeners]) cb(session); };
    },

    from: clientKey,

    logout(req, who) {
      if (who?.via === 'cookie' && who.session && !revoked.has(who.session)) {
        revoked.set(who.session, now() + maxAgeMs);
        saveRevoked();
        for (const cb of [...listeners]) cb(who.session);
      }
      return setCookie(req, '', 0);
    },

    renew(req, who) {
      if (who.via !== 'cookie' || !who.session || now() - (who.issuedAt ?? 0) < DAY) return null;
      return setSession(req, who.session, who.login, who.since);
    },

    onRevoked(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },

    replace(req, who, secrets) {
      config.token = secrets.token;
      strong = unguessable(config.token);
      key = keyFor(secrets.cookieKey);
      for (const cb of [...replaced]) cb(who.session);
      return setSession(req, who.session ?? randomBytes(16).toString('base64url'), who.login, who.since);
    },

    onReplaced(cb) { replaced.add(cb); return () => { replaced.delete(cb); }; },
  };
}
