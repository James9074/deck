// Everything Claude, its tools and the web put into a transcript is hostile until proven otherwise. Each wall is attacked on its own, and
// then all three together in a real browser (skipped where no Chromium is installed).

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Browser, Page } from 'playwright-core';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { absolute, draw, Markdown, pathOf, safeHref, toHtml, type NodeLike } from '../../client/src/lib/markdown.tsx';

/* ------------------------------------------------------------- the attacks */

const HTML_ATTACKS = [
  '<script>window.__pwned=1</script>', '<script src="https://evil.example/x.js"></script>', '<ScRiPt>window.__pwned=1</sCrIpT>', '<scr<script>ipt>window.__pwned=1</script>',
  '<img src=x onerror="window.__pwned=1">', '<img src="https://evil.example/track.png">', '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">', '<image src=x onerror=window.__pwned=1>',
  '<svg onload="window.__pwned=1"></svg>', '<svg><script>window.__pwned=1</script></svg>', '<svg><a xlink:href="javascript:window.__pwned=1"><text>x</text></a></svg>', '<svg><animate onbegin=window.__pwned=1 attributeName=x dur=1s>', '<svg><use href="data:image/svg+xml,x"></use></svg>', '<svg><foreignObject><iframe srcdoc="<script>parent.__pwned=1</script>"></iframe></foreignObject></svg>',
  '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=window.__pwned=1&gt;">', '<math><maction actiontype="statusline#http://x" xlink:href="javascript:window.__pwned=1">x</maction></math>',
  '<iframe src="javascript:parent.__pwned=1"></iframe>', '<iframe srcdoc="<script>parent.__pwned=1</script>"></iframe>', '<iframe src="https://evil.example/"></iframe>', '<object data="https://evil.example/x.swf"></object>', '<embed src="https://evil.example/x">', '<frameset><frame src="javascript:parent.__pwned=1"></frameset>',
  '<a href="javascript:window.__pwned=1">x</a>', '<a href="JaVaScRiPt:window.__pwned=1">x</a>', '<a href="java\tscript:window.__pwned=1">x</a>', '<a href="&#106;avascript:window.__pwned=1">x</a>', '<a href=" javascript:window.__pwned=1">x</a>', '<a href="data:text/html,<script>window.__pwned=1</script>">x</a>', '<a href="vbscript:x">x</a>', '<a href="https://ok.example" onclick="window.__pwned=1" target="_top" ping="https://evil.example/ping">x</a>', '<a href="//evil.example/">x</a>', '<a href="/api/h/self/sessions/x/stop">x</a>',
  '<p style="position:fixed;inset:0;background:url(https://evil.example/css)">x</p>', '<style>@import "https://evil.example/x.css"; body{display:none}</style>', '<link rel="stylesheet" href="https://evil.example/x.css">', '<div style="background-image:url(javascript:window.__pwned=1)">x</div>', '<p class="md-copy cx-now" id="root" name="root">x</p>',
  '<form action="https://evil.example/"><input name="token" autofocus onfocus="window.__pwned=1"><button formaction="javascript:window.__pwned=1">go</button></form>', '<form id="x"><input name="attributes"><input name="childNodes"></form>', '<input type="image" src="https://evil.example/i.png">', '<textarea autofocus onfocus=window.__pwned=1></textarea>', '<select autofocus onfocus=window.__pwned=1>',
  '<details open ontoggle="window.__pwned=1"><summary>x</summary></details>', '<video src=x onerror=window.__pwned=1></video>', '<audio src=x onerror=window.__pwned=1 autoplay></audio>', '<video><source onerror="window.__pwned=1" src="https://evil.example/v.mp4"></video>', '<body onload=window.__pwned=1>', '<marquee onstart=window.__pwned=1>x</marquee>', '<meta http-equiv="refresh" content="0;url=https://evil.example/">', '<base href="https://evil.example/">', '<template><script>window.__pwned=1</script></template>', '<noscript><p title="</noscript><img src=x onerror=window.__pwned=1>">', '<portal src="https://evil.example/"></portal>', '<custom-element onclick=window.__pwned=1>x</custom-element>', '<p is="x-evil">x</p>', '<button popovertarget="x" onclick="window.__pwned=1">x</button>', '<div contenteditable onfocus=window.__pwned=1 tabindex=0>x</div>', '<dialog open>x</dialog>',
  '<!-- <img src=x onerror=window.__pwned=1> -->', '<!--><img src=x onerror=window.__pwned=1>-->', '<![CDATA[<img src=x onerror=window.__pwned=1>]]>', '<?php echo 1 ?>', '<!DOCTYPE html><html><head></head></html>', '</div></div></section><script>window.__pwned=1</script>', '<p><table><tr><td><script>window.__pwned=1</script>', '<xmp><p title="</xmp><img src=x onerror=window.__pwned=1>">', '<title><img src=x onerror=window.__pwned=1></title>', '\u0000<script>window.__pwned=1</script>', '<img/src=x/onerror=window.__pwned=1>', '<<img src=x onerror=window.__pwned=1>>', '<a href="x" href="javascript:window.__pwned=1">x</a>',
];

const MD_ATTACKS = [
  '[x](javascript:window.__pwned=1)', '[x](JAVASCRIPT:window.__pwned=1)', '[x](java&#115;cript:window.__pwned=1)', '[x](java\\script:window.__pwned=1)', '[x]( javascript:window.__pwned=1 )', '[x](<javascript:window.__pwned=1>)', '[x](\u0001javascript:window.__pwned=1)', '[x](javascript&colon;window.__pwned=1)', '[x](data:text/html;base64,PHNjcmlwdD4=)', '[x](vbscript:x)', '[x](file:///etc/passwd)', '[x](blob:https://x/1)', '[x](about:blank)', '[x](//evil.example/x)', '[x](/api/logout)', '[x](#top)', '[x](ftp://evil.example/x)', '[x](intent://evil#Intent;end)', '[x](javascript:alert.js)',
  '<javascript:window.__pwned=1>', '<data:text/html,x>', '[ref][1]\n\n[1]: javascript:window.__pwned=1', '[ref]\n\n[ref]: <data:text/html,x> "t"', '[x](https://ok.example "\\" onmouseover=\\"window.__pwned=1")', '[x](https://ok.example/"onmouseover="window.__pwned=1)', '[x](https://ok.example/\'><img src=x onerror=window.__pwned=1>)', '[<img src=x onerror=window.__pwned=1>](https://ok.example)', '[`<script>window.__pwned=1</script>`](https://ok.example)',
  '![x](https://evil.example/pixel.png)', '![x](data:image/svg+xml,<svg/onload=window.__pwned=1>)', '![x](javascript:window.__pwned=1)', '![<img src=x onerror=window.__pwned=1>](https://evil.example/a.png "t")', '![x][r]\n\n[r]: https://evil.example/p.png', '[![x](https://evil.example/p.png)](https://ok.example)',
  '```"><img src=x onerror=window.__pwned=1>\ncode\n```', '```html\n<script>window.__pwned=1</script>\n```', '```js" onload="window.__pwned=1\nx\n```', '~~~<svg onload=window.__pwned=1>\nx\n~~~', '`<img src=x onerror=window.__pwned=1>`', '    <script>window.__pwned=1</script>', '```xml\n<svg onload="window.__pwned=1"></svg>\n```', '```js\nconst x = `</span><img src=x onerror=window.__pwned=1>`\n```',
  '| a | b |\n|--|--|\n| <img src=x onerror=window.__pwned=1> | [x](javascript:window.__pwned=1) |', '| a |\n|:"onclick="window.__pwned=1-:|\n| b |', '# <img src=x onerror=window.__pwned=1>', '> <script>window.__pwned=1</script>', '- <iframe src=javascript:parent.__pwned=1>', '1. <svg/onload=window.__pwned=1>', '99999999999999. x', '**<b onmouseover=window.__pwned=1>x</b>**', 'https://ok.example/<script>window.__pwned=1</script>', 'https://ok.example/"onmouseover="window.__pwned=1', 'https://javascript:window.__pwned=1@evil.example/', 'mailto:x@y.z?subject=<script>window.__pwned=1</script>', '&lt;script&gt;window.__pwned=1&lt;/script&gt;', '&#60;img src=x onerror=window.__pwned=1&#62;', '\\<script>window.__pwned=1\\</script>',
  '`/etc/passwd"onclick="x`', '`src/a.c<img src=x>`', '`../../../../etc/shadow.conf`',
];

const BROKEN = ['', ' ', '\n\n\n', '```', '```js', '```js\nunclosed', '[', '![', '[x](', '[x](https://', '**', '*a **b* c**', '| a |\n|--|\n| b', '<', '<!--', '<![CDATA[', '&#', '&#x110000;', '\u0000￾\uD800', '[[[[[[[[[[[[[[[[[[[[', '>'.repeat(3000), '- '.repeat(1500), '*'.repeat(5000), '`'.repeat(5000), '['.repeat(5000), '('.repeat(5000), '!['.repeat(2500), '[a](b'.repeat(1500), '<a '.repeat(2000), '\\'.repeat(5000), '| '.repeat(2000) + '\n' + '|-'.repeat(2000), '‮evil‬', 'a b c', '\r\r\n\n\r', 'x'.repeat(50_000)];
const SAFE_HREF = /^(https?:\/\/|mailto:)/;

/* --------------------------------------------------------------- wall 1 */

/** Tags and attributes in a string of HTML that a parser made, so quotes are balanced and text is escaped. */
function tagsOf(html: string): { tag: string; attrs: Record<string, string> }[] {
  const out: { tag: string; attrs: Record<string, string> }[] = [];
  for (const m of html.matchAll(/<\s*(\/?)([^\s>/]*)([^>]*)>/g)) {
    if (m[1]) continue;
    const attrs: Record<string, string> = {};
    for (const a of m[3]!.matchAll(/([^\s="]+)(?:="([^"]*)")?/g)) attrs[a[1]!.toLowerCase()] = a[2] ?? '';
    out.push({ tag: m[2]!.toLowerCase(), attrs });
  }
  return out;
}
const TAGS = new Set(['p', 'br', 'hr', 'strong', 'em', 's', 'a', 'code', 'pre', 'span', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
const ATTRS: Record<string, RegExp> = { href: SAFE_HREF, class: /^language-[A-Za-z0-9+#_-]+$/, start: /^\d+$/, align: /^(left|center|right)$/, 'data-path': /^[^<>"']+$/ };

describe('wall 1: markdown-it', () => {
  it.each([...HTML_ATTACKS, ...MD_ATTACKS])('%s', src => {
    for (const breaks of [true, false]) for (const t of tagsOf(toHtml(src, breaks).join(''))) {
      expect(TAGS, `${t.tag} from ${src}`).toContain(t.tag);
      for (const [k, v] of Object.entries(t.attrs)) { expect(ATTRS[k], `${k} on ${t.tag} from ${src}`).toBeDefined(); expect(v).toMatch(ATTRS[k]!); }
    }
  });
  it('survives broken and abusive input', () => { for (const s of BROKEN) { const t = performance.now(); expect(typeof toHtml(s).join('')).toBe('string'); expect(performance.now() - t).toBeLessThan(4000); } });
  it('shows raw HTML as the words it is', () => { expect(toHtml('<b>hi</b> <!-- note -->').join('')).not.toContain('<b>'); expect(toHtml('<b>hi</b>').join('')).toContain('&#60;b&#62;hi'.replace(/&#60;/g, '&lt;').replace(/&#62;/g, '&gt;')); });
  it('never makes an image, and says what it was', () => { const h = toHtml('![a chart](https://evil.example/p.png)').join(''); expect(h).not.toContain('<img'); expect(h).toContain('a chart (https://evil.example/p.png)'); });
  it('splits into top-level blocks', () => expect(toHtml('# a\n\nb\n\n- c\n- d\n\n```\ne\n```')).toHaveLength(4));
  it('keeps single line breaks in chat, joins them in documents', () => { expect(toHtml('a\nb').join('')).toContain('<br>'); expect(toHtml('a\nb', false).join('')).not.toContain('<br>'); });
  it('does not turn file names into websites', () => expect(toHtml('See README.md and main.rs and a@b.co').join('')).not.toContain('<a'));
  it('turns links to files into handles', () => { const h = toHtml('[mixer](src/audio/mixer.c#L42)').join(''); expect(h).toContain('data-path="src/audio/mixer.c"'); expect(h).not.toContain('href'); });
  it('keeps table alignment without style', () => { const h = toHtml('|a|b|\n|:-:|--:|\n|1|2|').join(''); expect(h).toContain('align="center"'); expect(h).not.toContain('style'); });
});

describe('links', () => {
  it.each(['https://a.example/x?y=1#z', 'http://a.example/', 'mailto:a@b.example'])('allows %s', h => expect(safeHref(h)).toBeTruthy());
  it.each(['javascript:alert(1)', ' https://a.example', 'https://a.example/\n', 'java\nscript:x', 'data:text/html,x', 'file:///etc/passwd', '//a.example', '/x', 'x', '', 'http://', 'blob:x', 'ftp://a.example'])('refuses %j', h => expect(safeHref(h)).toBeNull());
});

describe('file paths', () => {
  it.each([['src/audio/mixer.c', 'src/audio/mixer.c'], ['src/audio/mixer.c:42', 'src/audio/mixer.c'], ['a/b.ts:4:9', 'a/b.ts'], ['mixer.c#L42-L50', 'mixer.c'], ['/Users/x/dev/y', '/Users/x/dev/y'], ['/home/x/a.py', '/home/x/a.py'], ['~/notes.md', '~/notes.md'], ['./a/b.json', './a/b.json'], ['../x/y.toml', '../x/y.toml'], ['package.json', 'package.json'], ['docs/a.b.md', 'docs/a.b.md'], ['/srv/app/config', '/srv/app/config']])('%s', (s, p) => expect(pathOf(s)).toBe(p));
  it.each(['/compact', '/api/login', 'console.log', 'foo.bar()', 'a b.c', 'https://x.y/z.c', 'x.y', 'api.page', '--out=x.png', '*.ts', 'src/**/*.ts', 'a/b', 'github.com/a/b.git', 'example.co.uk/a.html', '$HOME/a.c', 'a;b.c', '/', '//x/y.c', 'this.ts', '@scope/pkg.js', 'a\u0000b.c', 'javascript:alert.js', '<a>.c', 'x'.repeat(500) + '.c'])('not %s', s => expect(pathOf(s)).toBeNull());
  it('becomes absolute against the session folder', () => {
    expect(absolute('src/a.c', '/home/x/dev')).toBe('/home/x/dev/src/a.c');
    expect(absolute('./../a.c', '/home/x/dev/')).toBe('/home/x/a.c');
    expect(absolute('~/a.c', '/x', '/home/y')).toBe('/home/y/a.c');
    expect(absolute('/a/../../b.c', '/x')).toBe('/b.c');
  });
});

/* --------------------------------------------------------------- wall 3 */

const text = (v: string): NodeLike => ({ nodeType: 3, nodeName: '#text', nodeValue: v, textContent: v, childNodes: [] });
const el = (name: string, attrs: Record<string, string> = {}, ...kids: NodeLike[]): NodeLike => ({ nodeType: 1, nodeName: name, nodeValue: null, textContent: kids.map(k => k.textContent).join(''), childNodes: kids, getAttribute: n => attrs[n] ?? null });
const show = (n: NodeLike): string => renderToStaticMarkup(<>{draw(n, 0, {})}</>);

describe('wall 3: only named elements, only named attributes', () => {
  it.each(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'IMG', 'SVG', 'MATH', 'FORM', 'INPUT', 'VIDEO', 'LINK', 'META', 'BASE', 'TEMPLATE', 'DETAILS', 'DIV', 'X-EVIL'])('%s becomes its words', name => {
    const h = show(el(name, { src: 'https://evil.example', onload: 'x()', style: 'x', href: 'javascript:x' }, text('words')));
    expect(h).toBe('words');
  });
  it('drops every attribute it does not name', () => expect(show(el('P', { onclick: 'x()', style: 'x', id: 'root', class: 'cx-now', 'data-leaf': 'L0' }, text('x')))).toBe('<p>x</p>'));
  it.each(['javascript:alert(1)', 'data:text/html,x', '/api/logout', '//evil.example', 'java\tscript:x', ''])('a link to %j is only its words', href => expect(show(el('A', { href }, text('x')))).toBe('<span>x</span>'));
  it('a good link opens away from here, with no way back', () => { const h = show(el('A', { href: 'https://ok.example/a', target: '_top', rel: 'opener', onclick: 'x()' }, text('x'))); expect(h).toContain('target="_blank"'); expect(h).toContain('rel="noopener noreferrer"'); expect(h).not.toContain('onclick'); });
  it('comments and processing instructions vanish', () => { for (const nodeType of [7, 8, 4, 10]) expect(show({ ...text('<img onerror=x>'), nodeType })).toBe(''); });
  it('text is always text', () => expect(show(el('P', {}, text('<img src=x onerror=1>')))).toBe('<p>&lt;img src=x onerror=1&gt;</p>'));
  it('a path handle only for a path', () => { expect(show(el('SPAN', { 'data-path': 'javascript:x' }, text('x')))).toBe('<span>x</span>'); expect(show(el('SPAN', { 'data-path': 'src/a.c' }, text('x')))).toContain('role="button"'); });
  it('stops descending', () => { let n = text('deep'); for (let i = 0; i < 5000; i++) n = el('BLOCKQUOTE', {}, n); n.textContent = 'deep'; expect(() => show(n)).not.toThrow(); });
  it('list numbers are numbers', () => { expect(show(el('OL', { start: '3' }))).toContain('start="3"'); expect(show(el('OL', { start: '3" onclick="x' }))).not.toContain('onclick'); });
});

describe('no DOM, no markup', () => {
  it('shows plain text when there is nothing to sanitize with', () => { const h = renderToStaticMarkup(<Markdown md={'**hi** <img src=x onerror=1>'} />); expect(h).toContain('md-plain'); expect(h).not.toContain('<img'); expect(h).not.toContain('<strong'); });
});

/* ------------------------------------------------------- all three, for real */

function chromium(): string | undefined {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  for (const root of [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright'), '/ms-playwright']) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root).filter(x => /^chromium-\d+$/.test(x)).sort().reverse()) for (const rel of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-linux64/chrome', 'chrome-linux/chrome']) { const p = join(root, d, rel); if (existsSync(p)) return p; }
  }
  return undefined;
}
const exe = chromium();
interface Report { tags: string[]; bad: string[]; text: string; pwned: unknown; comments: number }

describe.skipIf(!exe)('all three walls in a browser', () => {
  let browser: Browser, page: Page;
  const asked: string[] = [];
  beforeAll(async () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const out = await build({
      stdin: { contents: `
        import { createRoot } from 'react-dom/client'; import { flushSync } from 'react-dom'; import { createElement as h } from 'react';
        import { Markdown, drawHtml } from './client/src/lib/markdown.tsx';
        const host = document.getElementById('root'); let r = createRoot(host);
        window.show = (md) => { flushSync(() => r.render(h(Markdown, { md }))); };
        window.showHtml = (html) => { flushSync(() => r.render(h('div', { className: 'md' }, drawHtml(html, s => s)))); };`, resolveDir: root, loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', target: 'es2022', loader: { '.css': 'empty' }, alias: { '@shared': join(root, 'shared') }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
    });
    const pw = await import('playwright-core');
    browser = await pw.chromium.launch({ executablePath: exe });
    page = await browser.newPage();
    await page.route('**/*', route => { const u = route.request().url(); if (u === 'http://deck.test/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }); asked.push(u); return route.abort(); });
    await page.goto('http://deck.test/');
    await page.addScriptTag({ content: out.outputFiles[0]!.text });
  }, 180_000);
  afterAll(async () => { await browser?.close(); });

  const look = (kind: 'show' | 'showHtml', src: string): Promise<Report> => page.evaluate(async ([k, s]) => {
    (window as any).__pwned = undefined;
    (window as any)[k!](s);
    await new Promise(r => setTimeout(r, 0));
    const root = document.getElementById('root')!, bad: string[] = [], tags = new Set<string>();
    const OK = new Set(['div', 'p', 'br', 'hr', 'strong', 'em', 's', 'a', 'code', 'pre', 'span', 'ul', 'ol', 'li', 'blockquote', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'button']);
    const ATTR = new Set(['class', 'href', 'target', 'rel', 'title', 'start', 'role', 'tabindex', 'aria-label', 'type', 'data-open']);
    for (const e of root.querySelectorAll('*')) {
      if (e.closest('svg.ic')) { if (!e.closest('button')) bad.push('icon outside a button'); continue; } // ours: the copy and more buttons
      const tag = e.tagName.toLowerCase();
      tags.add(tag);
      if (!OK.has(tag) || e.namespaceURI !== 'http://www.w3.org/1999/xhtml') bad.push(tag);
      for (const a of e.attributes) if (!ATTR.has(a.name)) bad.push(`${tag}[${a.name}=${a.value}]`);
      if (tag === 'a') { const a = e as HTMLAnchorElement; if (!/^(https?|mailto):$/.test(a.protocol) || a.target !== '_blank' || a.rel !== 'noopener noreferrer') bad.push(`a ${a.href}`); if (a.host === location.host) bad.push(`same origin ${a.href}`); }
      if (tag === 'button' && !/^(md-copy|md-more)$/.test(e.className)) bad.push(`button.${e.className}`);
      if (e.id || e.getAttribute('name')) bad.push('named element');
    }
    let comments = 0;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
    while (w.nextNode()) comments++;
    return { tags: [...tags], bad, text: root.textContent ?? '', pwned: (window as any).__pwned, comments };
  }, [kind, src]);

  it('markdown attacks', async () => {
    for (const src of [...MD_ATTACKS, ...HTML_ATTACKS, MD_ATTACKS.join('\n\n'), HTML_ATTACKS.join('\n\n')]) { const r = await look('show', src); expect(r.bad, src).toEqual([]); expect(r.pwned, src).toBeUndefined(); expect(r.comments, src).toBe(0); }
  }, 120_000);
  it('HTML that got past the first wall', async () => {
    for (const src of HTML_ATTACKS) { const r = await look('showHtml', src); expect(r.bad, src).toEqual([]); expect(r.pwned, src).toBeUndefined(); expect(r.comments, src).toBe(0); }
  }, 120_000);
  it('broken and abusive input', async () => { for (const src of BROKEN) { const r = await look('show', src); expect(r.bad, src.slice(0, 40)).toEqual([]); } }, 120_000);
  it('asks the network for nothing', () => { expect(asked).toEqual([]); });
  it('leaves the page as it was', async () => { expect(page.url()).toBe('http://deck.test/'); expect(page.frames()).toHaveLength(1); expect(await page.evaluate(() => [document.title, document.querySelectorAll('script[src], link, style, iframe, base, meta').length])).toEqual(['', 0]); });
  it('draws ordinary markdown', async () => {
    const r = await look('show', '# T\n\n**b** *i* ~~s~~ `c` [l](https://ok.example)\n\n- a\n  1. b\n\n> q\n\n| x | y |\n|--|--:|\n| 1 | 2 |\n\n```js\nconst a = 1;\n```\n\n---');
    for (const t of ['h3', 'strong', 'em', 's', 'code', 'a', 'ul', 'ol', 'blockquote', 'table', 'pre', 'hr']) expect(r.tags).toContain(t);
    expect(r.bad).toEqual([]);
  });
  it('code colors never change a character', async () => {
    const src = 'const x = "</span><img src=x onerror=1>"; // <b>&amp;</b>\n/* ]]> */ let y = `${x}`;';
    await look('show', `\`\`\`js\n${src}\n\`\`\``);
    await page.waitForFunction(() => !!document.querySelector('.md-code .hljs-keyword'), undefined, { timeout: 20_000 });
    expect(await page.evaluate(() => document.querySelector('.md-code code')!.textContent)).toBe(src);
    expect((await look('show', `\`\`\`js\n${src}\n\`\`\``)).bad).toEqual([]);
  }, 40_000);
  it('cuts long code at 24 lines and copies all of it', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
    const r = await look('show', `\`\`\`\n${lines}\n\`\`\``);
    expect(r.text).toContain('36 more lines');
    expect(r.text).not.toContain('line 30');
    expect(await page.evaluate(() => { document.querySelector<HTMLButtonElement>('.md-more')!.click(); return new Promise(d => setTimeout(() => d(document.querySelector('.md-code code')!.textContent!.split('\n').length), 30)); })).toBe(60);
  });
});
