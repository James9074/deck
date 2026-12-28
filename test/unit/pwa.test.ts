import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manifestOf } from '../../client/src/lib/theme.ts';
import { launchOf } from '../../client/src/lib/pwa.ts';
// @ts-expect-error a script of its own
import { draw, ICONS } from '../../client/icons/render.mjs';

const file = (p: string): string => fileURLToPath(new URL(`../../client/${p}`, import.meta.url));
const pixels = async (src: string | Buffer) => sharp(src).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

describe('the manifest', () => {
  const m = JSON.parse(readFileSync(file('public/manifest.webmanifest'), 'utf8'));
  it('is the same for a dark one, but for the colors Android keeps for its own bars', () => {
    const d = JSON.parse(readFileSync(file('public/manifest-dark.webmanifest'), 'utf8')), { user_preferences: p, ...rest } = m;
    expect(d).toEqual({ ...rest, ...p.color_scheme.dark });
    expect([manifestOf('light', 'spruce'), manifestOf('dark', 'spruce'), manifestOf('dark', 'harbor')]).toEqual(['/manifest.webmanifest', '/manifest-dark.webmanifest', '/manifest-harbor-dark.webmanifest']);
    const tokens = readFileSync(file('src/styles/tokens.css'), 'utf8');
    expect(tokens).toContain(`--bg: ${d.background_color}`); expect(tokens).toContain(`--bg: ${m.background_color}`);
  });
  it('names the app, its place and its colors', () => {
    expect(m).toMatchObject({ id: '/', name: 'Deck', short_name: 'Deck', start_url: '/', scope: '/', display: 'standalone', orientation: 'any', theme_color: '#e8eeec', background_color: '#e8eeec' });
    expect(m.user_preferences.color_scheme.dark).toEqual({ theme_color: '#0f1615', background_color: '#0f1615' });
    const css = readFileSync(file('src/styles/tokens.css'), 'utf8');
    expect(css).toContain(`--bg: ${m.theme_color};`); expect(css).toContain(`--bg: ${m.user_preferences.color_scheme.dark.theme_color};`);
  });
  it('has every icon at the size it says, and index.html names the rest', async () => {
    const all = [...m.icons, ...m.shortcuts.flatMap((s: { icons: unknown[] }) => s.icons)] as { src: string; sizes: string; purpose?: string }[];
    for (const i of all) { const x = await sharp(file(`public${i.src}`)).metadata(); expect(`${i.src} ${x.width}x${x.height}`).toBe(`${i.src} ${i.sizes}`); }
    expect(new Set(m.icons.map((i: { purpose: string }) => i.purpose))).toEqual(new Set(['any', 'maskable', 'monochrome']));
    const html = readFileSync(file('index.html'), 'utf8');
    for (const n of [16, 32, 48]) { expect(html).toContain(`sizes="${n}x${n}" href="/icons/tab-${n}.png"`); expect((await sharp(file(`public/icons/tab-${n}.png`)).metadata()).width).toBe(n); }
    const css = readFileSync(file('src/styles/front.css'), 'utf8'), used = [...css.matchAll(/url\('(\/icons\/[^']+)'\)/g)].map(x => x[1]);
    expect(used).toHaveLength(2); for (const u of used) expect((await sharp(file(`public${u}`)).metadata()).width).toBe(256);
    expect(html).toContain('href="/manifest.webmanifest"'); expect(html).toContain('href="/icons/apple-touch.png"'); expect((await sharp(file('public/icons/apple-touch.png')).metadata()).width).toBe(180);
  });
  it('its shortcuts and its share target lead to what they say', () => {
    expect(m.shortcuts.map((s: { url: string }) => launchOf(new URL(s.url, 'http://x').search, true))).toEqual([{ open: 'new' }, { open: 'find' }]);
    const p = m.share_target.params, q = new URLSearchParams({ [p.title]: 'A page', [p.text]: 'https://x.y/z', [p.url]: '' });
    expect(m.share_target).toMatchObject({ action: '/', method: 'GET' });
    expect(launchOf(`?${q}`, true)).toEqual({ open: 'new', text: 'A page\nhttps://x.y/z' });
  });
});

describe('the icons', () => {
  it('are what render.mjs draws', async () => {
    for (const [name, side, body] of ICONS as [string, number, string][]) {
      const a = await pixels(file(`public/icons/${name}.png`)), b = await pixels(await (await draw(body, side)).toBuffer());
      let d = 0;
      for (let i = 0; i < a.data.length; i++) d += Math.abs(a.data[i]! - b.data[i]!);
      expect([name, d / a.data.length < 1]).toEqual([name, true]); // another version of the library may smooth an edge otherwise
    }
  });
  it('lose nothing to a mask, and the plain shape is only that', async () => {
    const { data, info } = await pixels(file('public/icons/maskable-192.png')), at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
    const paper = at(0, 0);
    expect(paper).toEqual([0xf1, 0xe6, 0xcf, 255]);
    for (let y = 0; y < 192; y += 2) for (let x = 0; x < 192; x += 2) if (Math.hypot(x - 95.5, y - 95.5) > 192 * 0.4) expect(at(x, y)).toEqual(paper);
    const m = await pixels(file('public/icons/mono-192.png'));
    for (let i = 0; i < m.data.length; i += 4) if (m.data[i + 3]! > 8) expect(Math.min(m.data[i]!, m.data[i + 1]!, m.data[i + 2]!)).toBeGreaterThan(240);
  });
});

describe('what it is opened with', () => {
  it('a share counts only where one can share to it', () => { expect(launchOf('?share_text=x', false)).toBeNull(); expect(launchOf('?share_text=x', true)).toEqual({ open: 'new', text: 'x' }); });
  it('says nothing twice, and not without end', () => {
    expect(launchOf(`?share_title=Page&share_text=${encodeURIComponent('Page https://a.b')}&share_url=${encodeURIComponent('https://a.b')}`, true)!.text).toBe('Page\nPage https://a.b');
    expect(launchOf(`?share_text=${'x'.repeat(50_000)}`, true)!.text).toHaveLength(20_000);
  });
  it('nothing else is anything', () => { for (const q of ['', '?open=shell', '?x=1', '?token=abc']) expect(launchOf(q, true)).toBeNull(); });
});

/* ------------------------------------------------------------------ the worker */

type Handler = (e: Record<string, unknown>) => void;
class Res { constructor(public body: string, public init: { status: number; headers?: Record<string, string> }) {} get status() { return this.init.status; } get ok() { return this.status < 400; } async text() { return this.body; } }
let on: Record<string, Handler>, net: (url: string) => Res | Promise<Res>, gone: number, dropped: string[], asked: string[], routes: unknown[];
beforeEach(() => {
  on = {}; gone = 0; dropped = []; asked = []; routes = []; net = () => new Res('<!doctype html>the deck', { status: 200 });
  const self = {
    addEventListener: (t: string, f: Handler) => { on[t] = f; }, skipWaiting: () => {}, clients: { claim: async () => {} },
    registration: { unregister: async () => { gone++; return true; }, navigationPreload: { enable: async () => {} } },
  };
  const ctx = createContext({ self, caches: { keys: async () => ['old'], delete: async (k: string) => dropped.push(k) }, fetch: async (r: { url?: string } | string) => { const url = typeof r === 'string' ? r : r.url!; asked.push(url); return net(url); }, Response: Res, URL, Date, crypto: globalThis.crypto, Promise });
  runInContext(readFileSync(file('public/sw.js'), 'utf8'), ctx);
});
afterEach(() => vi.useRealTimers());
const opens = async (path: string, mode = 'navigate', preload?: Res): Promise<Res | null> => {
  let out: Promise<Res> | null = null;
  const later: Promise<unknown>[] = [];
  on.fetch!({ request: { url: `http://deck${path}`, mode }, preloadResponse: Promise.resolve(preload), respondWith: (p: Promise<Res>) => { out = p; }, waitUntil: (p: Promise<unknown>) => later.push(p) });
  const r = out ? await (out as Promise<Res>) : null;
  await Promise.all(later);
  return r;
};

describe('the worker', () => {
  it('lets everything but the opening of a page go by', async () => {
    for (const p of ['/api/me', '/api/login/gitea', '/ws/h/mac', '/uplink', '/healthz', '/assets/index-1.js', '/icons/tab-32.png', '/manifest.webmanifest', '/sw.js']) expect([p, await opens(p)]).toEqual([p, null]);
    for (const mode of ['cors', 'no-cors', 'same-origin', 'websocket']) expect(await opens('/', mode)).toBeNull();
    expect(asked).toEqual([]);
  });
  it('a page comes from the network, or from what the browser fetched already, and from nowhere else', async () => {
    expect((await opens('/'))!.body).toContain('the deck');
    expect((await opens('/h/mac/s/1'))!.body).toContain('the deck');
    expect((await opens('/', 'navigate', new Res('preloaded', { status: 200 })))!.body).toBe('preloaded');
    expect(readFileSync(file('public/sw.js'), 'utf8')).not.toMatch(/caches\.(open|match)|\.put\(/);
    const later: Promise<unknown>[] = []; on.activate!({ waitUntil: (p: Promise<unknown>) => later.push(p) }); await Promise.all(later);
    expect(dropped).toEqual(['old']);
  });
  it('says so when the deck cannot be reached, with a policy of its own', async () => {
    net = () => { throw new TypeError('Failed to fetch'); };
    const r = (await opens('/'))!;
    expect(r.status).toBe(503); expect(r.body).toContain('can’t be reached'); expect(r.init.headers!['cache-control']).toBe('no-store');
    const nonce = /script nonce="([^"]+)"/.exec(r.body)![1]!, csp = r.init.headers!['content-security-policy']!;
    expect(csp).toContain(`script-src 'nonce-${nonce}'`); expect(csp).toContain("default-src 'none'"); expect(csp).not.toMatch(/script-src[^;]*unsafe/);
    expect(r.body).not.toMatch(/—/);
  });
  it('a proxy that answers for a deck that is away is no answer; a page that is not there is', async () => {
    for (const s of [502, 503, 504]) { net = () => new Res('Bad gateway', { status: s }); expect((await opens('/'))!.body).toContain('can’t be reached'); }
    net = () => new Res('404 page not found', { status: 404 }); expect((await opens('/'))!.body).toContain('can’t be reached'); expect((await opens('/some/route'))!.status).toBe(404);
    net = () => new Res('', { status: 401 }); expect((await opens('/'))!.status).toBe(401);
  });
  it('goes when the deck no longer has it, and only then', async () => {
    let sw: Res | null = new Res('// deck-sw. One job', { status: 200 });
    net = url => (url === '/sw.js' ? (sw ?? (() => { throw new TypeError('away'); })()) : new Res('<!doctype html>', { status: 200 }));
    const t0 = Date.now(); let at = t0; vi.spyOn(Date, 'now').mockImplementation(() => at);
    const look = async (r: Res | null) => { sw = r; at += 3_600_001; await opens('/'); return gone; };
    expect(await look(new Res('// deck-sw. One job', { status: 200 }))).toBe(0);
    expect(await look(new Res('busy', { status: 503 }))).toBe(0);
    expect(await look(null)).toBe(0);
    expect(await look(new Res('Not found', { status: 404 }))).toBe(1);
    expect(await look(new Res('<!doctype html>another app', { status: 200 }))).toBe(2);
    vi.restoreAllMocks();
  });
  it('browsers that can are told not to start it for anything else', () => {
    const later: Promise<unknown>[] = [];
    on.install!({ addRoutes: async (r: unknown[]) => { routes = r; }, waitUntil: (p: Promise<unknown>) => later.push(p) });
    expect(routes).toEqual([{ condition: { not: { requestMode: 'navigate' } }, source: 'network' }, { condition: { urlPattern: { pathname: '/api/*' } }, source: 'network' }]);
    on.install!({ waitUntil: () => { throw new Error('nothing to wait for'); } });
  });
});
