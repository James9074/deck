// Text as it was: long output in pieces, code and diffs lightly colored. Everything here is untrusted and only ever becomes text nodes.

import { memo, useMemo, useState } from 'react';
import type { Diff } from '@shared/types.ts';
import { copyText } from '../lib/markdown.tsx';
import { Icon } from '../ui/Icon.tsx';
import { clip, diffLines, linesOf, plainOutput, type DiffLine } from './logic.ts';

/* ------------------------------------------------------------ light color */

type Tok = [text: string, cls?: 'hk' | 'hs' | 'hn' | 'hc'];
const HASH = /^(sh|bash|zsh|shell|py|python|yaml|yml|toml|rb|ruby|make|makefile|dockerfile|ini|conf|perl|r|nix|cmake)$/i;
const NONE = /^(md|markdown|txt|text|plain|plaintext|log|csv|tsv|diff)$/i;
const WORDS = new Set(('abstract and as async await bool break case catch char class const constexpr continue def default defer del do double elif else enum except export extends extern false False final finally float fn for from func function global go if impl implements import in include inline int interface is lambda let long loop match mod module mut namespace new nil None not null nullptr or package pass private protected pub public raise ref return self short signed sizeof static struct super switch template this throw trait true True try type typedef typename undefined union unsafe unsigned use using var virtual void volatile where while with yield then fi done esac local echo').split(' '));
/** One line to colored pieces: comments, strings, numbers, keywords. Not a parser, and never wrong about the characters. */
export function light(line: string, lang?: string): Tok[] {
  if (!lang || NONE.test(lang) || line.length > 600) return [[line]];
  const c = HASH.test(lang) ? '#.*' : /^(sql|lua|hs|haskell|ada)$/i.test(lang) ? '--.*' : /^(html|xml|svg|vue)$/i.test(lang) ? '<!--.*?(?:-->|$)' : /^(css|scss)$/i.test(lang) ? '/\\*.*?(?:\\*/|$)' : '//.*|/\\*.*?(?:\\*/|$)|^\\s*\\*(?:\\s.*|/)?$';
  const re = new RegExp(`(${c})|("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|\\b(0x[\\da-f]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b|([A-Za-z_][\\w]*)`, 'gi');
  const out: Tok[] = [];
  let at = 0;
  for (const m of line.matchAll(re)) {
    const cls = m[1] !== undefined ? 'hc' : m[2] !== undefined ? 'hs' : m[3] !== undefined ? 'hn' : WORDS.has(m[4]!) ? 'hk' : undefined;
    if (!cls) continue;
    if (m.index > at) out.push([line.slice(at, m.index)]);
    out.push([m[0], cls]);
    at = m.index + m[0].length;
  }
  if (at < line.length) out.push([line.slice(at)]);
  return out;
}
function Toks({ text, lang }: { text: string; lang?: string }) {
  const toks = light(text, lang);
  return toks.length === 1 && !toks[0]![1] ? <>{text || ' '}</> : <>{toks.map(([t, c], i) => (c ? <i key={i} className={c}>{t}</i> : t))}</>;
}
export const langOf = (path: string): string => {
  const name = path.split('/').pop() ?? '';
  return /^(Makefile|Dockerfile)$/i.test(name) ? name.toLowerCase() : (name.includes('.') ? name.split('.').pop()! : '').toLowerCase();
};

/* ------------------------------------------------------------------- copy */

export function CopyButton({ text, label = 'Copy', bare }: { text: () => string; label?: string; bare?: boolean }) {
  const [ok, set] = useState(false);
  return (
    <button type="button" className={bare ? 'i-minib bare' : 'i-minib'} aria-label={label} title={bare ? label : undefined} onClick={() => { void copyText(text()).then(done => { if (done) { set(true); setTimeout(() => set(false), 1400); } }); }}>
      <Icon name={ok ? 'check' : 'copy'} size={13} />{!bare && 'Copy'}<span className="sr" aria-live="polite">{ok ? 'Copied' : ''}</span>
    </button>
  );
}

/* -------------------------------------------------------------- long text */

const PIECE = 400;
/** Text 400 lines at a time. */
export const LongText = memo(function LongText({ text, lang, tone }: { text: string; lang?: string; tone?: 'bad' }) {
  const lines = useMemo(() => linesOf(plainOutput(text)), [text]);
  const wrap = useMemo(() => lines.some(l => l.length > 240), [lines]);
  const [shown, set] = useState(PIECE);
  const pieces: string[][] = [];
  for (let i = 0; i < Math.min(shown, lines.length); i += PIECE) pieces.push(lines.slice(i, Math.min(i + PIECE, shown, lines.length)));
  const more = lines.length - shown;
  return (
    <div className={`i-out ${wrap ? 'wrap' : ''} ${tone ?? ''}`}>
      <div className="i-out-x" tabIndex={0} role="group" aria-label="Text">
        {pieces.map((p, i) => <Piece key={i} lines={p} lang={lang} />)}
      </div>
      {more > 0 && <button type="button" className="i-more" onClick={() => set(n => n + PIECE)}>Load more<span className="num">{more.toLocaleString('en-US')} more {more === 1 ? 'line' : 'lines'}</span></button>}
    </div>
  );
});
const Piece = memo(function Piece({ lines, lang }: { lines: string[]; lang?: string }) {
  if (!lang) return <pre>{lines.map(l => clip(l)).join('\n')}</pre>;
  return <pre>{lines.map((l, i) => <span key={i}><Toks text={clip(l)} lang={lang} />{'\n'}</span>)}</pre>;
}, (a, b) => a.lang === b.lang && a.lines.length === b.lines.length && a.lines.every((l, i) => l === b.lines[i]));

/** A file with line numbers. */
export const CodeFile = memo(function CodeFile({ text, lang }: { text: string; lang?: string }) {
  const lines = useMemo(() => linesOf(text), [text]);
  const [shown, set] = useState(PIECE);
  const more = lines.length - shown;
  return (
    <div className="i-out code">
      <div className="i-out-x" tabIndex={0} role="group" aria-label="File">
        <div className="i-lines" style={{ ['--digits' as string]: String(lines.length).length }}>
          {lines.slice(0, shown).map((l, i) => <div className="i-ln" key={i}><span className="n" aria-hidden="true">{i + 1}</span><code><Toks text={clip(l.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''))} lang={lang} /></code></div>)}
        </div>
      </div>
      {more > 0 && <button type="button" className="i-more" onClick={() => set(n => n + PIECE)}>Load more<span className="num">{more.toLocaleString('en-US')} more {more === 1 ? 'line' : 'lines'}</span></button>}
    </div>
  );
});

/* ------------------------------------------------------------------- diff */

type Row = DiffLine | { gap: true };
/** Hunks with line numbers on both sides, 400 lines at a time. */
export const DiffBlock = memo(function DiffBlock({ diff, most = PIECE }: { diff: Diff; most?: number }) {
  const rows = useMemo<Row[]>(() => diff.hunks.flatMap((h, i): Row[] => (i ? [{ gap: true }, ...diffLines(h)] : diffLines(h))), [diff]);
  const [shown, set] = useState(most);
  const lang = langOf(diff.path), more = rows.length - shown;
  if (!rows.length) return <p className="i-quiet">{diff.created ? 'An empty file' : 'No lines to show'}</p>;
  return (
    <div className="i-out diff">
      <div className="i-out-x" tabIndex={0} role="group" aria-label={`Changes in ${diff.display}`}>
        <div className="i-lines">
          {rows.slice(0, shown).map((r, i) => ('gap' in r ? <div className="i-dgap" key={i} aria-hidden="true" /> : <DiffRow key={i} r={r} lang={lang} />))}
        </div>
      </div>
      {more > 0 && <button type="button" className="i-more" onClick={() => set(n => n + PIECE)}>Load more<span className="num">{more.toLocaleString('en-US')} more {more === 1 ? 'line' : 'lines'}</span></button>}
      {more <= 0 && diff.truncated && <p className="i-quiet">Only the first part of this diff was kept</p>}
    </div>
  );
});
const DiffRow = memo(function DiffRow({ r, lang }: { r: DiffLine; lang: string }) {
  return (
    <div className={`i-dl ${r.c === '+' ? 'a' : r.c === '-' ? 'd' : ''}`}>
      <span className="n" aria-hidden="true">{r.new ?? r.old}</span><u aria-hidden="true">{r.c === '-' ? '−' : r.c}</u>
      <code>{r.c !== ' ' && <span className="sr">{r.c === '+' ? 'Added ' : 'Removed '}</span>}<Toks text={clip(r.text)} lang={lang} /></code>
    </div>
  );
}, (a, b) => a.r.c === b.r.c && a.r.text === b.r.text && a.r.new === b.r.new && a.r.old === b.r.old && a.lang === b.lang);

export function PlusMinus({ add, del }: { add: number; del: number }) {
  if (!add && !del) return null;
  return <span className="i-pm num"><span className="ad">+{add.toLocaleString('en-US')}</span> <span className="de">−{del.toLocaleString('en-US')}</span></span>;
}
