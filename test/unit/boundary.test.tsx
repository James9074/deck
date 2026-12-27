// A part of the page that cannot be loaded or drawn never takes the page with it. The second half is in a real browser (skipped without one).

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Browser, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chunkOf, loader, named, needed } from '../../client/src/ui/Boundary.tsx';

type Any = any;
const built = (src: string): (() => Promise<Any>) => Object.assign(async () => { throw new Error('not run'); }, { toString: () => src });

describe('what a build says about its files', () => {
  it('the file behind a part', () => {
    expect(chunkOf(built('()=>g(()=>import(`./ChatPane-Bd9zkdTm.js`),__vite__mapDeps([16,1]))'))).toBe('ChatPane-Bd9zkdTm.js');
    expect(chunkOf(built('() => import("./A-b_c.d.js")'))).toBe('A-b_c.d.js');
    for (const dev of ['() => import("/src/panes/ChatPane.tsx?t=1")', '()=>1', '() => import("https://elsewhere.example/x.js")', '() => import("../x.js")']) expect(chunkOf(built(dev))).toBeUndefined();
  });
  it('what a file needs, and what it names', () => {
    const text = 'import{a as b}from"./nav-1.js";import"./side-2.js";import*as c from`./react-3.js`;const m=["assets/Panel-4.js","assets/Panel-4.css","https://x/assets/y.js"];g(()=>import(`./Late-5.js`),d([0]))';
    expect(needed(text)).toEqual(['nav-1.js', 'side-2.js', 'react-3.js']);
    expect(named(text)).toEqual(['nav-1.js', 'side-2.js', 'react-3.js', 'Panel-4.js', 'Panel-4.css', 'Late-5.js']);
  });
});

describe('a part that comes later', () => {
  let answers: Record<string, () => Response | Promise<Response>>, asked: string[], run: string[];
  const js = (text = ''): Response => new Response(text, { headers: { 'content-type': 'text/javascript' } });
  const load = (name: string, f: () => Promise<Any>): (() => Promise<Any>) => Object.assign(async () => { run.push('import'); return f(); }, { toString: () => `()=>import("./${name}")` });
  beforeEach(() => {
    asked = []; run = []; answers = {};
    vi.stubGlobal('document', { querySelectorAll: () => [] });
    vi.stubGlobal('fetch', async (u: string) => { asked.push(u); const a = answers[u]; if (!a) throw new TypeError('Failed to fetch'); return a(); });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('is imported only once its files can be had, however often they cannot, and never comes to nothing', async () => {
    const l = loader(load('Pane-1.js', async () => ({ default: 1 })));
    expect([await l.get(), await l.get()]).toEqual(['away', 'away']);
    answers['/assets/Pane-1.js'] = () => new Response('Bad Gateway', { status: 502 });
    expect(await l.get()).toBe('away');
    answers['/assets/Pane-1.js'] = () => js('import{x}from"./dep-1.js"');
    expect(await l.get()).toBe('away'); // one of them is still missing
    expect(run).toEqual([]);
    answers['/assets/dep-1.js'] = () => js();
    expect(await l.get()).toBeNull();
    expect([run, l.got]).toEqual([['import'], { default: 1 }]);
  });
  it('says whether it is away or was replaced: a proxy with nothing behind it says 404 too', async () => {
    const l = loader(load('Pane-2.js', async () => 1));
    answers['/assets/Pane-2.js'] = () => new Response('404 page not found', { status: 404 });
    expect(await l.get()).toBe('away');
    answers['/healthz'] = () => new Response('{"ok":true}');
    expect(await l.get()).toBe('gone');
    expect(run).toEqual([]);
  });
  it('an import that failed all the same is tried again under another address, as the browser keeps the failure', async () => {
    const again: string[] = [];
    let ok = false;
    const l = loader(load('Pane-3.js', async () => { throw new TypeError('Failed to fetch dynamically imported module: https://x/assets/Pane-3.js'); }), async url => { again.push(url); if (!ok) throw new TypeError('Importing a module script failed.'); return { default: 3 } as Any; });
    answers['/assets/Pane-3.js'] = () => js();
    expect([await l.get(), await l.get()]).toEqual(['away', 'away']);
    ok = true;
    expect(await l.get()).toBeNull();
    expect([again, run]).toEqual([['/assets/Pane-3.js?r=1', '/assets/Pane-3.js?r=2'], ['import']]);
  });
  it('one that came to nothing, or is broken, is not a part', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    answers['/assets/Pane-4.js'] = () => js();
    expect(await loader(load('Pane-4.js', async () => undefined)).get()).toBe('broken');
    expect(await loader(load('Pane-4.js', async () => { throw new Error('boom'); })).get()).toBe('broken');
    expect(quiet).toHaveBeenCalledTimes(2);
  });
  it('is asked for once at a time', async () => {
    let n = 0;
    const l = loader(load('Pane-5.js', async () => { n++; return 1; }));
    answers['/assets/Pane-5.js'] = () => js();
    expect(await Promise.all([l.get(), l.get(), l.get()])).toEqual([null, null, null]);
    expect(n).toBe(1);
  });
});

/* ---------------------------------------------------------------- for real */

function chromium(): string | undefined {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  for (const root of [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright'), '/ms-playwright']) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root).filter(x => /^chromium-\d+$/.test(x)).sort().reverse()) for (const rel of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-linux64/chrome', 'chrome-linux/chrome']) { const p = join(root, d, rel); if (existsSync(p)) return p; }
  }
  return undefined;
}
const exe = chromium();

describe.skipIf(!exe)('in a browser', () => {
  let browser: Browser, page: Page, up = true, bundle = '', removed: string[] = [];
  beforeAll(async () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const out = await build({
      stdin: { contents: `
        import { createRoot } from 'react-dom/client'; import { createElement as h } from 'react';
        import { Boundary, part } from './client/src/ui/Boundary.tsx'; import { useDeck } from './client/src/lib/store.ts';
        window.boom = {};
        const Thing = ({ name }) => { if (window.boom[name]) throw new Error(name + ' broke'); return h('p', { id: name }, name); };
        const late = Object.assign(() => import('http://deck.test/assets/Late-1.js'), { toString: () => '()=>import("./Late-1.js")' });
        const Late = part(late, m => m.default, { wait: h('p', { id: 'wait' }, 'Loading') }), Over = part(late, m => m.default, { place: 'over', onClose: () => { window.wasClosed = true; } });
        window.root = createRoot(document.getElementById('root'));
        window.show = (late, over) => window.root.render(h(Boundary, { place: 'page' }, h('div', { id: 'app' }, h(Boundary, { place: 'top' }, h(Thing, { name: 'top' })), h(Boundary, { place: 'side' }, h(Thing, { name: 'side' })), h('section', null, h(Boundary, { of: window.of }, h(Thing, { name: 'pane' }))), late ? h('div', { id: 'late' }, h(Late, { name: 'x' })) : null, over ? h(Over, {}) : null, h(Thing, { name: 'bare' }))));
        window.useDeck = useDeck;
        useDeck.setState({ hub: true, hosts: [{ id: 'mac', name: 'Mac mini', self: false, link: { state: 'open', since: 0, restarting: false, attempts: 0 }, sessions: [], loaded: true, shells: [] }] });
        window.show();`, resolveDir: root, loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', target: 'es2022', loader: { '.css': 'empty' }, alias: { '@shared': join(root, 'shared') }, external: ['http://*'], define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
    });
    bundle = out.outputFiles[0]!.text;
    const pw = await import('playwright-core');
    browser = await pw.chromium.launch({ executablePath: exe });
  }, 180_000);
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    up = true; removed = [];
    page = await browser.newPage();
    await page.route('**/*', route => {
      const u = new URL(route.request().url());
      if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>:root{--u:1}</style><div id="root"></div>' });
      if (!up) return route.fulfill({ status: 502, body: 'Bad Gateway' });
      if (u.pathname.endsWith('/Late-1.js')) return route.fulfill({ contentType: 'text/javascript', headers: { 'cache-control': 'public, max-age=31536000, immutable' }, body: 'export default () => null; window.lateRan = (window.lateRan ?? 0) + 1;' });
      if (route.request().method() === 'DELETE') { removed.push(u.pathname); return route.fulfill({ json: { ok: true } }); }
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://deck.test/');
    await page.addScriptTag({ content: bundle });
  });
  afterEach(async () => { await page.close(); });
  const text = (sel = '#root'): Promise<string> => page.locator(sel).innerText();
  const again = (late = false, over = false): Promise<void> => page.evaluate(([l, o]) => { (window as Any).show(l, o); }, [late, over]);

  it('one part that breaks says so in its place, and the rest goes on', async () => {
    await page.evaluate(() => { (window as Any).boom.pane = true; });
    await again();
    expect(await text()).toContain('This part could not be shown.');
    expect([await page.locator('#top').count(), await page.locator('#side').count(), await page.locator('#bare').count()]).toEqual([1, 1, 1]);
    await page.evaluate(() => { (window as Any).boom = {}; });
    await page.locator('section button', { hasText: 'Try again' }).click();
    expect(await text('section')).toBe('pane');
  });
  it('is tried again by itself, and at once when it becomes another thing', async () => {
    await page.evaluate(() => { (window as Any).boom.side = true; (window as Any).boom.pane = true; });
    await again();
    expect(await page.locator('aside#side').count()).toBe(1); // in its own place in the layout
    await page.evaluate(() => { (window as Any).boom = {}; (window as Any).of = 'other'; });
    await again();
    expect(await text('section')).toBe('pane');
    await page.waitForSelector('p#side', { timeout: 4000 });
  });
  it('when nothing is left there is still a way out, also from a server the page cannot show', async () => {
    await page.evaluate(() => { (window as Any).boom.bare = true; });
    await again();
    expect(await text()).toContain('The deck could not be shown.');
    await page.locator('button', { hasText: 'Remove Mac mini from the hub' }).click();
    expect(removed).toEqual([]);
    await page.locator('button', { hasText: 'Really remove Mac mini' }).click();
    await expect.poll(() => removed).toEqual(['/api/hub/nodes/mac']);
  });
  it('a part that cannot be loaded while the hub is away comes by itself when it is back', async () => {
    up = false;
    await again(true);
    await page.waitForFunction(() => /does not answer right now/.test(document.querySelector('#late')?.textContent ?? ''));
    expect([await page.locator('p#bare').count(), await page.evaluate(() => (window as Any).lateRan)]).toEqual([1, undefined]);
    up = true;
    await page.waitForFunction(() => (window as Any).lateRan === 1, undefined, { timeout: 6000 });
    expect(await text('#late')).toBe('');
  });
  it('one that lies over the page can be closed', async () => {
    up = false;
    await again(false, true);
    await page.waitForSelector('[role=dialog]');
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => (window as Any).wasClosed)).toBe(true);
    await page.locator('[role=dialog] button', { hasText: 'Close' }).click();
  });
});
