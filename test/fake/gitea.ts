// As much of Gitea as signing in needs. It checks what a real one checks (client, redirect address, PKCE, codes that are good once), and
// `odd` makes it misbehave.

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeGitea {
  url: string; clientId: string; clientSecret: string;
  /** Who is signed in at Gitea. */
  login: unknown;
  /** Whether the person lets the deck know who they are. */
  consent: boolean;
  /** Replaces an endpoint's answer. */
  odd: Partial<Record<'token' | 'user', (req: IncomingMessage, res: ServerResponse) => void>>;
  /** Every request, as "POST /login/oauth/access_token". */
  seen: string[];
  tokens: string[];
  stop(): void;
}

export async function fakeGitea(redirectUri: () => string, port = 0): Promise<FakeGitea> {
  const codes = new Map<string, string>(); // code -> challenge
  const random = (): string => randomBytes(24).toString('base64url');
  const body = (req: IncomingMessage): Promise<URLSearchParams> => new Promise(r => { let s = ''; req.on('data', d => { s += String(d); }); req.on('end', () => r(new URLSearchParams(s))); });
  const json = (res: ServerResponse, status: number, v: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  const g: FakeGitea = { url: '', clientId: random(), clientSecret: random(), login: 'Ada', consent: true, odd: {}, seen: [], tokens: [], stop() { server.close(); server.closeAllConnections(); } };

  const server: Server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://gitea.invalid'), q = u.searchParams;
    g.seen.push(`${req.method} ${u.pathname}`);
    if (u.pathname === '/login/oauth/authorize') {
      if (q.get('client_id') !== g.clientId || q.get('redirect_uri') !== redirectUri() || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) { json(res, 400, {}); return; }
      const code = random();
      codes.set(code, q.get('code_challenge')!);
      res.writeHead(302, { location: `${redirectUri()}?${new URLSearchParams({ ...(g.consent ? { code } : { error: 'access_denied' }), state: q.get('state') ?? '' })}` });
      res.end();
    } else if (u.pathname === '/login/oauth/access_token' && req.method === 'POST') {
      if (g.odd.token) { g.odd.token(req, res); return; }
      void body(req).then(b => {
        if (b.get('client_id') !== g.clientId || b.get('client_secret') !== g.clientSecret) { json(res, 400, { error: 'unauthorized_client', error_description: 'invalid client secret' }); return; }
        const code = b.get('code') ?? '', challenge = codes.get(code);
        codes.delete(code);
        if (!challenge || b.get('grant_type') !== 'authorization_code' || b.get('redirect_uri') !== redirectUri() || createHash('sha256').update(b.get('code_verifier') ?? '').digest('base64url') !== challenge) {
          json(res, 400, { error: 'unauthorized_client', error_description: 'failed PKCE code challenge' });
          return;
        }
        const token = random();
        g.tokens.push(token);
        json(res, 200, { access_token: token, token_type: 'bearer', expires_in: 3600, refresh_token: random() });
      });
    } else if (u.pathname === '/api/v1/user') {
      if (g.odd.user) { g.odd.user(req, res); return; }
      const ok = g.tokens.some(t => req.headers.authorization === `Bearer ${t}`);
      json(res, ok ? 200 : 401, ok ? { id: 1, login: g.login, email: 'x@example.invalid' } : { message: 'token is required' });
    } else json(res, 404, {});
  });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
  g.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return g;
}
