// deck-sw. One job: when the deck cannot be reached, a page that says so and goes on by itself. It keeps nothing, so it can never serve
// old code. Everything but the opening of a page goes past it, /api, /ws and /uplink always. Once the deck no longer has this file, it goes.

const MINE = '/sw.js', EVERY = 3_600_000;
const PAST = /^\/(api|ws|uplink|healthz|assets)(\/|$)|\.[A-Za-z0-9]{1,12}$/;
const isPage = r => r.mode === 'navigate' && !PAST.test(new URL(r.url).pathname);

self.addEventListener('install', e => {
  self.skipWaiting();
  // browsers that can: they do not even start the worker for anything else
  if (e.addRoutes) e.waitUntil(Promise.resolve(e.addRoutes([{ condition: { not: { requestMode: 'navigate' } }, source: 'network' }, { condition: { urlPattern: { pathname: '/api/*' } }, source: 'network' }])).catch(() => {}));
});
self.addEventListener('activate', e => e.waitUntil(Promise.all([
  self.clients.claim(),
  self.registration.navigationPreload?.enable(),
  caches.keys().then(all => Promise.all(all.map(k => caches.delete(k)))),
])));
self.addEventListener('fetch', e => { if (isPage(e.request)) e.respondWith(page(e)); });

async function page(e) {
  try {
    const r = (await e.preloadResponse) || await fetch(e.request);
    // a proxy with nothing behind it answers for the deck; the deck itself always has a page at /
    if ((r.status >= 502 && r.status <= 504) || (r.status === 404 && new URL(e.request.url).pathname === '/')) return away();
    if (r.ok) e.waitUntil(stillMine());
    return r;
  } catch { return away(); }
}

let looked = 0;
async function stillMine() {
  if (Date.now() - looked < EVERY) return;
  looked = Date.now();
  try {
    const r = await fetch(MINE, { cache: 'no-store' });
    if (r.status === 404 || r.status === 410 || (r.ok && !(await r.text()).startsWith('// deck-sw.'))) await self.registration.unregister();
  } catch { /* the next time */ }
}

function away() {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ebecee" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#131416" media="(prefers-color-scheme: dark)"><title>Deck</title>
<style>:root{--bg:#ebecee;--ink:#16211f;--soft:#465652;--accent:#0f6457;--on:#fff;--a:#0f6457;--b:#63c6b2}@media (prefers-color-scheme:dark){:root{--bg:#131416;--ink:#e6eeec;--soft:#b0c0bb;--accent:#63c6b2;--on:#06231d;--a:#2c5a51}}
*{box-sizing:border-box;margin:0}body{min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:380px;display:grid;gap:14px;justify-items:center;text-align:center}svg{width:72px;height:72px}h1{font-size:20px;font-weight:650}p{color:var(--soft);text-wrap:pretty}
button{height:48px;padding:0 22px;border:0;border-radius:11px;background:var(--accent);color:var(--on);font:600 16px system-ui,sans-serif;margin-top:6px}</style></head>
<body><main><svg viewBox="0 0 32 32" aria-hidden="true"><rect x="3" y="5" width="17" height="22" rx="4" fill="var(--a)"/><rect x="12" y="5" width="17" height="22" rx="4" fill="var(--b)"/><path d="M17 12h8M17 16h8M17 20h5" stroke="#06231d" stroke-width="2" stroke-linecap="round"/></svg>
<h1>The deck can’t be reached</h1><p id="say">Your sessions keep running. This page goes on by itself as soon as the deck answers.</p><button id="go">Try again</button></main>
<script nonce="${nonce}">
const look = async () => { try { const r = await fetch('/api/me', { cache: 'no-store' }); if (r.ok) location.reload(); } catch {} };
document.getElementById('go').onclick = () => location.reload();
setInterval(() => { if (document.visibilityState === 'visible') look(); }, 4000);
addEventListener('online', look); document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') look(); });
if (!navigator.onLine) document.getElementById('say').textContent = 'This device is offline. The page goes on by itself once it is back.';
</script></body></html>`, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` },
  });
}
