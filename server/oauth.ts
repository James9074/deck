// Signing in with Gitea, on a hub: OAuth2 authorization code with PKCE and state.
//
// State and verifier travel in a cookie that this process signs, so only the browser that began can finish, and only for ten minutes.
// Whatever goes wrong, the answer is the same redirect with one of three words: the log says more, the browser does not. What Gitea says
// decides who gets in, so it is asked with a deadline and a size limit, and its token is gone once it has said whose it is.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Limiter, cookieValues, sameSecret } from './auth.ts';
import type { Auth } from './auth.ts';
import { normalizeName } from './config.ts';
import type { GiteaConfig } from './config.ts';
import { send } from './router.ts';
import type { Log } from './services.ts';

export interface OAuthOptions {
  now?: () => number;
  /** How long a sign-in may take in the browser. */
  validMs?: number;
  /** For everything Gitea is asked during one sign-in, together. */
  deadlineMs?: number;
  maxBytes?: number;
  /** Sign-ins that may be asking Gitea at the same moment. */
  atOnce?: number;
  limit?: { max: number; windowMs: number };
}

export interface OAuth {
  /** GET /api/login/gitea */
  begin(req: IncomingMessage, res: ServerResponse): void;
  /** GET /api/login/callback. Never throws. */
  finish(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>;
}

/** denied: not someone who may sign in here. expired: another browser's, an old one or a second time. failed: everything else. */
type Refused = 'denied' | 'expired' | 'failed';

const random = (): string => randomBytes(32).toString('base64url');
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function createOAuth(config: { origin: string; port: number; gitea: GiteaConfig }, log: Log, auth: Pick<Auth, 'signIn' | 'from'>, o: OAuthOptions = {}): OAuth {
  const now = o.now ?? Date.now, validMs = o.validMs ?? 10 * 60_000, deadlineMs = o.deadlineMs ?? 10_000, maxBytes = o.maxBytes ?? 64 * 1024, atOnce = o.atOnce ?? 8;
  const { url: gitea, clientId, clientSecret, users } = config.gitea;
  const tls = config.origin.startsWith('https:'), home = normalizeName(new URL(config.origin).hostname), redirectUri = `${config.origin}/api/login/callback`;
  const attempts = new Limiter(o.limit ?? { max: 20, windowMs: 5 * 60_000 }, now);
  let asking = 0;

  // __Host-: no other server of the same domain can put one of its own in its place.
  const cookieName = `${tls ? '__Host-' : ''}deck_${config.port}_signin`, key = randomBytes(32);
  const setCookie = (value: string, maxAge: number): string => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${tls ? '; Secure' : ''}`;
  const sign = (payload: string): string => createHmac('sha256', key).update(payload).digest('base64url');

  function verifierFor(req: IncomingMessage, state: string): string | null {
    for (const value of cookieValues(req.headers.cookie, cookieName)) {
      const [mine = '', verifier = '', until = '', sig = ''] = value.slice(0, 300).split('.');
      if (sameSecret(sig, sign(`${mine}.${verifier}.${until}`)) && parseInt(until, 36) > now() && sameSecret(state, mine)) return verifier;
    }
    return null;
  }

  async function ask(what: string, path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const r = await fetch(gitea + path, { ...init, redirect: 'error' }); // it must not be led elsewhere with the secret in hand
    const reader = r.body?.getReader(), parts: Uint8Array[] = [];
    for (let size = 0; reader;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { void reader.cancel().catch(() => undefined); throw new Error(`${what} answered with too much`); }
      parts.push(value);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* below */ }
    if (!r.ok) {
      const code = isRecord(body) && typeof body.error === 'string' && /^[a-z_]{1,40}$/.test(body.error) ? ` ${body.error}` : '';
      throw new Error(`${what} answered ${r.status}${code}`);
    }
    if (!isRecord(body)) throw new Error(`${what} answered with something else`);
    return body;
  }

  async function loginOf(code: string, verifier: string): Promise<string> {
    const signal = AbortSignal.timeout(deadlineMs), accept = 'application/json';
    const { access_token: token } = await ask('the token endpoint', '/login/oauth/access_token', {
      method: 'POST', signal, headers: { accept },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code, code_verifier: verifier }),
    });
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new Error('the token endpoint gave no token'); // an odd one would be quoted in an error
    const { login } = await ask('the user endpoint', '/api/v1/user', { signal, headers: { accept, authorization: `Bearer ${token}` } });
    if (typeof login !== 'string' || !login) throw new Error('the user endpoint named nobody');
    return login;
  }

  async function attempt(req: IncomingMessage, q: URLSearchParams): Promise<Refused | { login: string }> {
    const verifier = verifierFor(req, q.get('state') ?? ''), code = q.get('code') ?? '', from = auth.from(req);
    if (!verifier) return 'expired';
    if (!code || code.length > 2048) { log.warn('sign-in with Gitea failed', { why: 'no code came back', from }); return 'failed'; }
    if (attempts.blocked(from) || asking >= atOnce) { log.warn('sign-in with Gitea failed', { why: 'too many attempts', from }); return 'failed'; }
    attempts.hit(from);
    asking++;
    try {
      const login = await loginOf(code, verifier);
      if (!users.includes(login.toLowerCase())) { log.warn('sign-in refused: not one of DECK_USERS', { login: login.slice(0, 100), from }); return 'denied'; }
      attempts.clear(from);
      log.info('signed in with Gitea', { login, from });
      return { login };
    } catch (e) {
      const { message, name, cause } = e as Error & { cause?: { code?: string; message?: string } };
      log.warn('sign-in with Gitea failed', { why: name === 'TimeoutError' ? 'no answer in time' : cause?.code ?? cause?.message ?? message, from });
      return 'failed';
    } finally { asking--; }
  }

  return {
    begin(req, res) {
      // The cookie has to be set under the name that Gitea sends the browser back to.
      if (normalizeName(req.headers.host ?? '') !== home) { send(req, res, 302, undefined, { Location: `${config.origin}/api/login/gitea` }); return; }
      const state = random(), verifier = random(), payload = `${state}.${verifier}.${(now() + validMs).toString(36)}`;
      const q = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'read:user', state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      });
      send(req, res, 302, undefined, { Location: `${gitea}/login/oauth/authorize?${q}`, 'Set-Cookie': setCookie(`${payload}.${sign(payload)}`, Math.ceil(validMs / 1000)) });
    },

    async finish(req, res, url) {
      const r = await attempt(req, url.searchParams);
      if (res.destroyed) return; // nobody is there to be signed in
      res.setHeader('Set-Cookie', [...(typeof r === 'string' ? [] : [auth.signIn(req, r.login)]), setCookie('', 0)]);
      send(req, res, 302, undefined, { Location: `${config.origin}/${typeof r === 'string' ? `#signin=${r}` : ''}` });
    },
  };
}
