// Text with line numbers. Lines are drawn in pieces, and a piece exists only near the view, so a long log opens as fast as a short one.

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { codeUnit, useCodeUnit } from '../lib/prefs.ts';
import { splitLines, tokenLines, type Tok } from './text.ts';

const PIECE = 120, LINE = 19.5 /* at 100% */, COLOR_MAX = 300_000, LONG = 4000;

export const CodeView = memo(function CodeView({ text, lang, wrap, label }: { text: string; lang?: string; wrap: boolean; label: string }) {
  const lines = useMemo(() => splitLines(text), [text]);
  const colors = useColors(text, lang);
  const digits = String(lines.length).length;
  const pieces = Math.ceil(lines.length / PIECE);
  return (
    <div className={`fv-code${wrap ? ' wrap' : ''}`} role="region" aria-label={label} style={{ '--ln': `${digits}ch` } as React.CSSProperties}>
      {Array.from({ length: pieces }, (_, i) => <Piece key={i} from={i * PIECE} lines={lines} colors={colors} />)}
    </div>
  );
});

const Piece = memo(function Piece({ from, lines, colors }: { from: number; lines: string[]; colors: Tok[][] | null }) {
  const el = useRef<HTMLDivElement>(null), to = Math.min(lines.length, from + PIECE);
  const [near, setNear] = useState(from < PIECE * 2);
  const line = LINE * useCodeUnit(), tall = useRef(to - from); // in lines: wrapped ones count for more
  useEffect(() => {
    const node = el.current;
    if (!node || typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const io = new IntersectionObserver(([e]) => { if (!e) return; if (!e.isIntersecting && node.offsetHeight) tall.current = node.offsetHeight / (LINE * codeUnit()); setNear(e.isIntersecting); }, { rootMargin: '1200px 0px' });
    io.observe(node);
    return () => io.disconnect();
  }, []);
  if (!near) return <div ref={el} style={{ height: tall.current * line }} />;
  return (
    <div ref={el}>
      {lines.slice(from, to).map((l, i) => {
        const n = from + i, toks = colors?.[n];
        return <div className="fl-l" key={n}><span className="fl-n" aria-hidden="true">{n + 1}</span><span className="fl-t">{toks && l.length < LONG ? toks.map((t, k) => (t.c ? <span key={k} className={t.c}>{t.t}</span> : t.t)) : l || '\n'}</span></div>;
      })}
    </div>
  );
});

function useColors(text: string, lang?: string): Tok[][] | null {
  const want = !!lang && lang !== 'plaintext' && text.length > 0 && text.length <= COLOR_MAX && !text.includes('\r');
  const [c, set] = useState<{ text: string; lines: Tok[][] | null }>({ text: '', lines: null });
  useEffect(() => {
    if (!want) return;
    let live = true;
    const run = () => void import('../chat/highlight.ts').then(m => { if (!live) return; const html = m.highlight(text, lang!); set({ text, lines: html === null ? null : tokenLines(html, text) }); }, () => { /* plain is fine */ });
    // big files first show as plain text, so opening never waits for color
    const t = setTimeout(run, text.length > 40_000 ? 60 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [text, lang, want]);
  return want && c.text === text ? c.lines : null;
}
