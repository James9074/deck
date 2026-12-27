// What Claude writes, drawn safely. Transcript text is hostile input, so there are three walls and no inner HTML anywhere:
//   1. markdown-it with raw HTML off, and link targets limited to http, https, mailto and file paths
//   2. DOMPurify with a short list of tags and attributes
//   3. the sanitized tree is copied into React elements by name; anything not named here becomes its text

import { Component, createContext, createElement, memo, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import MarkdownIt from 'markdown-it';
import DOMPurify, { type Config } from 'dompurify';
import { Icon } from '../ui/Icon.tsx';
import { inspect, inspectDeeper, useInspector } from './inspect.ts';
import { findLeaf } from './layout.ts';
import { hostOf, sessionOf, useDeck } from './store.ts';
import '../styles/chat.css';

/* ------------------------------------------------------------------ paths */

const BARE = new Set('c h cc cpp hpp cs go rs py rb php java kt kts swift m mm js mjs cjs jsx ts mts cts tsx vue svelte css scss less html htm xml svg json jsonl json5 jsonc yml yaml toml ini cfg conf env lock md mdx txt rst csv tsv sql sh bash zsh fish ps1 bat mk cmake gradle tf proto graphql png jpg jpeg gif webp avif bmp ico pdf wav mp3 ogg mp4 webm mov zip tar gz log ipynb ino step stl gcode kicad_pcb kicad_sch dxf lac ansi plist service'.split(' '));
const ROOTS = /^\/(Users|home|root|etc|usr|var|tmp|private|opt|srv|mnt|media|data|app|workspace|workspaces|Applications|Library|Volumes|dev|proc|run)(\/|$)/;

/** A file path written in code, or null. Absolute, or relative with an extension. A `:42` suffix is a line, not part of the path. */
export function pathOf(text: string): string | null {
  const s = text.trim().replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '');
  if (s.length < 3 || s.length > 400 || /[\s*?"'`<>|{}$;:,=()[\]\\\u0000-\u001f\u007f-\u009f]/.test(s) || s.includes('//')) return null;
  const last = s.split('/').pop()!, ext = /^.*[^./]\.([A-Za-z][A-Za-z0-9_]{0,11})$/.exec(last)?.[1]?.toLowerCase();
  if (s.startsWith('/') || s.startsWith('~/')) return s.endsWith('/') ? null : ext || s.startsWith('~/') || ROOTS.test(s) ? s : null;
  if (!ext || s.startsWith('-') || s.startsWith('@')) return null;
  if (s.includes('/')) return /^[a-z0-9-]+(\.[a-z0-9-]+)+\.[a-z]{2,}\//i.test(s) || /^(www\.|[a-z0-9-]+\.(com|net|org|io|dev|ai)\/)/i.test(s) ? null : s;
  return BARE.has(ext) && !/^(console|process|window|document|this|module|math|json|object|array|self)\./i.test(s) ? s : null;
}

/** Make a written path absolute: against the session's folder, or the home folder for `~`. */
export function absolute(path: string, cwd: string, home?: string): string {
  const p = path.startsWith('~/') ? (home ? home + path.slice(1) : path) : path.startsWith('/') ? path : `${cwd.replace(/\/$/, '')}/${path}`;
  if (!p.startsWith('/')) return p;
  const out: string[] = [];
  for (const part of p.split('/')) { if (part === '..') out.pop(); else if (part && part !== '.') out.push(part); }
  return `/${out.join('/')}`;
}

/* --------------------------------------------------------- wall 1: parse */

const WEB = /^(?:https?:\/\/|mailto:)[^\s]+$/i;
const CONTROL = /[\u0000- \u007f-\u009f]/g;
export const safeHref = (href: string): string | null => {
  const s = href.replace(CONTROL, '');
  if (s !== href || !WEB.test(s)) return null;
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:' ? u.href : null; } catch { return null; }
};
/** A link to a file in the project, as Claude often writes them: [mixer.c](src/mixer.c#L42). */
function hrefPath(href: string): string | null {
  let s = href;
  try { s = decodeURIComponent(href); } catch { /* keep it as written */ }
  return pathOf(s.replace(/^file:\/\/(?=\/)/i, ''));
}

const esc = (s: string): string => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const LANG = /^[A-Za-z0-9+#_-]{1,20}$/;

function make(breaks: boolean) {
  const md = new MarkdownIt('default', { html: false, linkify: true, typographer: false, breaks });
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false }); // README.md is not a website
  md.validateLink = url => !!safeHref(url) || !!hrefPath(url);
  const r = md.renderer.rules;
  r.html_block = (t, i) => esc(t[i]!.content);
  r.html_inline = (t, i) => esc(t[i]!.content);
  r.link_open = (t, i, _o, e) => {
    const env = e as { link?: string };
    const href = String(t[i]!.attrGet('href') ?? ''), web = safeHref(href), path = web ? null : hrefPath(href);
    env.link = web ? 'a' : 'span';
    return web ? `<a href="${esc(web)}">` : path ? `<span data-path="${esc(path)}">` : '<span>';
  };
  r.link_close = (_t, _i, _o, e) => `</${(e as { link?: string }).link ?? 'span'}>`;
  // never an image: what it was called and where it pointed, as words
  r.image = (t, i, o, env, self) => { const alt = self.renderInlineAsText(t[i]!.children ?? [], o, env), src = String(t[i]!.attrGet('src') ?? ''); return `<span>${esc(alt ? `${alt} (${src})` : src)}</span>`; };
  const code = (text: string, info: string): string => { const lang = info.trim().split(/[\s{,]/)[0] ?? ''; return `<pre${LANG.test(lang) ? ` class="language-${lang}"` : ''}><code>${esc(text)}</code></pre>`; };
  r.fence = (t, i) => code(t[i]!.content, t[i]!.info);
  r.code_block = (t, i) => code(t[i]!.content, '');
  const cell = (tag: string) => (t: { attrGet(n: string): unknown }[], i: number): string => { const a = /text-align:(left|center|right)/.exec(String(t[i]!.attrGet('style') ?? ''))?.[1]; return `<${tag}${a ? ` align="${a}"` : ''}>`; };
  r.th_open = cell('th');
  r.td_open = cell('td');
  return md;
}
const PROSE = make(true), DOC = make(false);

/** Longer than any message Claude can write. Past this it is shown as plain text. */
const MAX = 400_000;

/** One HTML string per top-level block, so a message that grows only redraws its last block. */
export function toHtml(src: string, breaks = true): string[] {
  const md = breaks ? PROSE : DOC, env = {}, tokens = md.parse(src, env), out: string[] = [];
  for (let i = 0; i < tokens.length;) {
    let j = i, depth = 0;
    do { depth += tokens[j]!.nesting; j++; } while (depth > 0 && j < tokens.length);
    out.push(md.renderer.render(tokens.slice(i, j), md.options, env));
    i = j;
  }
  return out;
}

/* ------------------------------------------------------ wall 2: sanitize */

const PURIFY: Config = {
  ALLOWED_TAGS: ['p', 'br', 'hr', 'strong', 'em', 's', 'a', 'code', 'pre', 'span', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
  ALLOWED_ATTR: ['href', 'class', 'start', 'align', 'data-path'],
  ADD_URI_SAFE_ATTR: ['class', 'start', 'align', 'data-path'],
  ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:)/i,
  ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, ALLOW_UNKNOWN_PROTOCOLS: false, ALLOWED_NAMESPACES: ['http://www.w3.org/1999/xhtml'],
  RETURN_DOM_FRAGMENT: true,
};
const SPANS: Config = { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, ALLOWED_NAMESPACES: ['http://www.w3.org/1999/xhtml'], RETURN_DOM_FRAGMENT: true };

function purify(html: string, cfg: Config): DocumentFragment | null {
  if (!DOMPurify.isSupported) return null; // no DOM to parse with: the caller shows plain text
  return DOMPurify.sanitize(html, cfg) as unknown as DocumentFragment;
}

/* --------------------------------------------------------- wall 3: React */

/** The little of a DOM node that is read here. */
export interface NodeLike { nodeType: number; nodeName: string; nodeValue: string | null; textContent: string | null; childNodes: ArrayLike<NodeLike>; getAttribute?(name: string): string | null }
export interface DrawEnv { words?: (text: string) => ReactNode /* outside code and links */ }

const AS_IS = new Set(['p', 'strong', 'em', 's', 'ul', 'li', 'blockquote', 'thead', 'tbody', 'tr']);
const NO_TEXT = new Set(['table', 'thead', 'tbody', 'tr', 'ul', 'ol']); // the line breaks between their children are not content

export function draw(n: NodeLike, key: number | string, env: DrawEnv, depth = 0): ReactNode {
  if (n.nodeType === 3) return env.words ? env.words(n.nodeValue ?? '') : n.nodeValue;
  if (n.nodeType !== 1) return null; // comments and anything stranger
  if (depth > 120) return n.textContent;
  const tag = n.nodeName.toLowerCase(), attr = (a: string): string => n.getAttribute?.(a) ?? '';
  const kids = (): ReactNode[] => drawAll(n, env, depth), bare = (): ReactNode[] => drawAll(n, {}, depth); // nothing to press inside a link
  if (AS_IS.has(tag)) return createElement(tag, { key }, kids());
  switch (tag) {
    case 'br': return <br key={key} />;
    case 'hr': return <hr key={key} />;
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return createElement(`h${Math.min(6, Number(tag[1]) + 2)}`, { key, className: `md-h${tag[1]}` }, kids()); // the pane's name is the h2
    case 'ol': { const s = attr('start'); return <ol key={key} start={/^\d{1,9}$/.test(s) ? Number(s) : undefined}>{kids()}</ol>; }
    case 'table': return <div key={key} className="md-table" role="group" aria-label="Table" tabIndex={0}><table>{kids()}</table></div>;
    case 'th': case 'td': { const a = attr('align'); return createElement(tag, { key, className: a === 'right' || a === 'center' ? `md-${a}` : undefined }, kids()); }
    case 'a': {
      const href = safeHref(attr('href'));
      return href ? <a key={key} href={href} title={href} target="_blank" rel="noopener noreferrer">{bare()}</a> : <span key={key}>{kids()}</span>;
    }
    case 'code': { const text = n.textContent ?? '', path = pathOf(text); return path ? <code key={key}><FileHandle path={path}>{text}</FileHandle></code> : <code key={key}>{text}</code>; }
    case 'span': { const path = pathOf(attr('data-path')); return path ? <FileHandle key={key} path={path}>{bare()}</FileHandle> : <span key={key}>{kids()}</span>; }
    case 'pre': return <CodeBlock key={key} text={n.textContent ?? ''} lang={/^language-([A-Za-z0-9+#_-]{1,20})$/.exec(attr('class'))?.[1]?.toLowerCase()} />;
    default: return kids(); // not ours: its words, nothing else
  }
}
function drawAll(n: NodeLike, env: DrawEnv, depth = 0): ReactNode[] {
  const out: ReactNode[] = [], bare = NO_TEXT.has(n.nodeName.toLowerCase());
  for (let i = 0; i < n.childNodes.length; i++) { const c = n.childNodes[i]!; if (!bare || c.nodeType !== 3) out.push(draw(c, i, env, depth + 1)); }
  return out;
}
/** Walls 2 and 3 for a piece of HTML, or null where there is no DOM to sanitize with. */
export function drawHtml(html: string, words?: DrawEnv['words']): ReactNode[] | null { const frag = purify(html, PURIFY); return frag ? drawAll(frag, { words }) : null; }

/** Colored code: spans with `hljs-` classes and text, nothing else. */
export function drawSpans(n: NodeLike, depth = 0): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < n.childNodes.length; i++) {
    const c = n.childNodes[i]!;
    if (c.nodeType === 3) out.push(c.nodeValue ?? '');
    else if (c.nodeType === 1) {
      const cls = (c.getAttribute?.('class') ?? '').split(/\s+/).filter(x => /^hljs-[a-z_-]{1,30}$/.test(x) || /^[a-z]+_$/.test(x)).join(' ');
      out.push(depth > 40 || !cls ? <span key={i}>{c.textContent ?? ''}</span> : <span key={i} className={cls}>{drawSpans(c, depth + 1)}</span>);
    }
  }
  return out;
}

/* ------------------------------------------------------------ components */

/** What the place around the text can do. Without one, files open from the pane or Inspector the text sits in. */
export interface MarkdownPlace { openFile?(path: string): void; openRest?(): void; words?(text: string): ReactNode }
export const MarkdownContext = createContext<MarkdownPlace>({});

function openFrom(el: Element, path: string): void {
  const deck = useDeck.getState(), leafId = el.closest<HTMLElement>('[data-leaf]')?.dataset.leaf, at = useInspector.getState().at;
  const go = (host: string, sid: string): string => absolute(path, sessionOf(deck, host, sid)?.cwd ?? '/', hostOf(deck, host)?.info?.home);
  if (!leafId) { if (at) inspectDeeper({ k: 'file', path: go(at.host, at.sid) }); return; }
  const c = findLeaf(deck.layout(), leafId)?.content;
  if (c && 'sid' in c) inspect(leafId, c.host, c.sid, { k: 'file', path: go(c.host, c.sid) });
}

export function FileHandle({ path, children }: { path: string; children: ReactNode }) {
  const place = useContext(MarkdownContext);
  const open = (e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
    e.stopPropagation();
    if (place.openFile) place.openFile(path); else openFrom(e.currentTarget, path);
  };
  // not a <button>: those break lines as one box and drop out of copied text
  return (
    <span className="md-file" role="button" tabIndex={0} data-open
      onClick={e => { if (!getSelection()?.toString()) open(e); }}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(e); } }}>{children}</span>
  );
}

type Highlight = (text: string, lang: string) => string | null;
let painter: Highlight | null = null, loading: Promise<Highlight> | null = null;
const loadPainter = (): Promise<Highlight> => (loading ??= import('../chat/highlight.ts').then(m => (painter = m.highlight), e => { loading = null; throw e; }));

function useColors(text: string, lang: string | undefined): ReactNode | null {
  const want = !!lang && text.length < 24_000;
  const [ready, setReady] = useState(!!painter);
  useEffect(() => {
    if (!want || painter) return;
    let on = true;
    loadPainter().then(() => { if (on) setReady(true); }, () => { /* plain code is fine */ });
    return () => { on = false; };
  }, [want]);
  return useMemo(() => {
    if (!want || !ready || !painter) return null;
    const html = painter(text, lang!), frag = html === null ? null : purify(html, SPANS);
    return frag && frag.textContent === text ? drawSpans(frag) : null; // colors must never change a character
  }, [want, ready, text, lang]);
}

export const CODE_LINES = 24;
export const CodeBlock = memo(function CodeBlock({ text, lang }: { text: string; lang?: string }) {
  const place = useContext(MarkdownContext);
  const [all, setAll] = useState(false);
  const body = text.replace(/\n$/, ''), lines = useMemo(() => body.split('\n'), [body]);
  const rest = all || lines.length <= CODE_LINES + 1 ? 0 : lines.length - CODE_LINES;
  const shown = rest ? lines.slice(0, CODE_LINES).join('\n') : body;
  const colors = useColors(shown, lang);
  return (
    <div className="md-code">
      <pre tabIndex={0} role="group" aria-label={lang ? `Code, ${lang}` : 'Code'}><code>{colors ?? shown}</code></pre>
      <CopyButton text={body} />
      {rest > 0 && <button type="button" className="md-more" data-open onClick={() => { if (place.openRest) place.openRest(); else setAll(true); }}><span className="num">{rest.toLocaleString('en-US')} more lines</span><Icon name="chev" size={14} /></button>}
    </div>
  );
});

export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not a secure page: the old way still works */ }
  const t = document.createElement('textarea');
  t.value = text;
  t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(t);
  t.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* no way to copy here */ }
  t.remove();
  return ok;
}
function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button type="button" className="md-copy" aria-label="Copy" title="Copy" onClick={async e => { e.stopPropagation(); if (await copyText(text)) { setDone(true); clearTimeout(timer.current); timer.current = setTimeout(() => setDone(false), 1500); } }}>
      <Icon name={done ? 'check' : 'copy'} size={15} />
    </button>
  );
}

const Part = memo(function Part({ html }: { html: string }) {
  const { words } = useContext(MarkdownContext);
  return <>{useMemo(() => drawHtml(html, words), [html, words])}</>;
});

/** If something in a message cannot be drawn, its plain text is shown instead of taking the pane down. */
class Guard extends Component<{ plain: string; children: ReactNode }, { bad: boolean }> {
  override state = { bad: false };
  static getDerivedStateFromError() { return { bad: true }; }
  override componentDidUpdate(p: { plain: string }) { if (this.state.bad && p.plain !== this.props.plain) this.setState({ bad: false }); }
  override render() { return this.state.bad ? <p className="md-plain">{this.props.plain}</p> : this.props.children; }
}

export interface MarkdownProps { md: string; streaming?: boolean; /** Keep single line breaks, as chat does. Documents pass false. */ breaks?: boolean; className?: string }
export const Markdown = memo(function Markdown({ md, streaming, breaks = true, className }: MarkdownProps) {
  const parts = useMemo(() => { if (md.length > MAX || !DOMPurify.isSupported) return null; try { return toHtml(md, breaks); } catch { return null; } }, [md, breaks]);
  const cls = `md${streaming ? ' streaming' : ''}${className ? ` ${className}` : ''}`;
  if (!parts) return <div className={cls}><p className="md-plain">{md}</p></div>;
  return <div className={cls}><Guard plain={md}>{parts.map((h, i) => <Part key={i} html={h} />)}</Guard></div>;
});
