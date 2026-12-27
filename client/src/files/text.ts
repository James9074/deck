// Reading a file's text: which way to show it, tables, and colors by line. Pure.

import type { FileContent } from '@shared/types.ts';

export type FileKind = 'image' | 'markdown' | 'table' | 'code' | 'empty' | 'info';
const ext = (p: string): string => /\.([a-z0-9]+)$/i.exec(p)?.[1]?.toLowerCase() ?? '';
/** What a file is to a reader. `info` has nothing to show but facts. */
export function kindOf(f: Pick<FileContent, 'kind' | 'path' | 'lang' | 'text' | 'mime' | 'bytes'>): FileKind {
  if (f.kind === 'image') return 'image';
  if (f.text === undefined) return 'info';
  if (f.text === '') return f.kind === 'text' && f.bytes === 0 ? 'empty' : f.kind === 'text' ? 'empty' : 'info';
  const e = ext(f.path);
  if (f.lang === 'markdown' || e === 'md' || e === 'markdown' || e === 'mdx') return 'markdown';
  if (e === 'csv' || e === 'tsv' || f.mime === 'text/csv') return 'table';
  return 'code';
}
/** Prose and logs read better folded; code keeps its lines. */
export const wrapsByDefault = (path: string, lang?: string): boolean => lang === 'markdown' || lang === 'plaintext' || ['md', 'markdown', 'mdx', 'txt', 'text', 'log', 'rst', 'tex'].includes(ext(path)) || (!lang && !ext(path));

export const splitLines = (text: string): string[] => { const l = text.split(/\r\n|\n|\r/); if (l.length > 1 && l.at(-1) === '') l.pop(); return l; };

/* ---------------------------------------------------------------- colors */

export interface Tok { c: string; t: string }
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'", '#39': "'" };
const unescape = (s: string): string => s.replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_, n: string) => ENT[n]!);

/**
 * Highlighter output, cut into lines of plain tokens, so it can be drawn as text and never as HTML. Only span and the five entities
 * are understood, which is all the highlighter writes. Null if anything else appears, or if a character would be lost.
 */
export function tokenLines(html: string, text: string): Tok[][] | null {
  const lines: Tok[][] = [[]], stack: string[] = [];
  let plain = 0;
  const put = (s: string): void => {
    const c = stack.join(' ');
    s.split('\n').forEach((part, i) => { if (i) lines.push([]); if (part) lines.at(-1)!.push({ c, t: part }); });
    plain += s.length;
  };
  const re = /<span class="([^"<>]*)">|<\/span>|([^<]+)|(<)/g;
  for (const m of html.matchAll(re)) {
    if (m[2] !== undefined) put(unescape(m[2]));
    else if (m[3] !== undefined) return null;
    else if (m[1] !== undefined) stack.push(m[1].split(/\s+/).filter(x => /^hljs-[a-z_-]{1,30}$/.test(x) || /^[a-z]+_$/.test(x)).join(' '));
    else if (stack.pop() === undefined) return null;
  }
  return stack.length === 0 && plain === text.length ? lines : null;
}

/* ---------------------------------------------------------------- tables */

export interface Table { rows: string[][]; cols: number; cut: boolean }
/** The separator that splits the first lines most evenly. */
export function separatorOf(text: string, path = ''): string {
  if (ext(path) === 'tsv') return '\t';
  const head = text.slice(0, 20_000).split(/\r\n|\n|\r/).filter(Boolean).slice(0, 8);
  const score = (d: string): number => { const n = head.map(l => l.split(d).length - 1); const min = Math.min(...n); return min > 0 ? min + (n.every(x => x === n[0]) ? 0.5 : 0) : 0; };
  return [',', ';', '\t', '|'].map(d => ({ d, s: head.length ? score(d) : 0 })).sort((a, b) => b.s - a.s)[0]!.d;
}
export function parseTable(text: string, sep: string, max = 5000): Table {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false, cols = 0;
  const end = (): void => { row.push(cell); cell = ''; };
  const line = (): void => { end(); if (row.length > 1 || row[0] !== '') { rows.push(row); cols = Math.max(cols, row.length); } row = []; };
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) end();
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; line(); if (rows.length > max) return { rows: rows.slice(0, max + 1), cols, cut: true }; }
    else cell += c;
  }
  if (cell !== '' || row.length) line();
  return { rows, cols, cut: false };
}
const NUM = /^\s*[-+(]?[$€£]?\s*\d[\d,. ]*(e[-+]?\d+)?\s*%?\)?\s*$/i;
/** Columns whose filled cells are numbers, by index. The first row is the heading. */
export function numberColumns(t: Table): boolean[] {
  return Array.from({ length: t.cols }, (_, c) => { const v = t.rows.slice(1, 60).map(r => r[c] ?? '').filter(x => x.trim() !== ''); return v.length > 0 && v.every(x => NUM.test(x)); });
}

/* ------------------------------------------------------------------ paths */

export const parentOf = (p: string): string => p.replace(/\/[^/]+\/?$/, '') || '/';
/** The steps of a path for crumbs: ~ when inside home. */
export function crumbs(path: string, home?: string): { name: string; path: string }[] {
  const inHome = home && home !== '/' && (path === home || path.startsWith(`${home}/`));
  const out: { name: string; path: string }[] = [inHome ? { name: '~', path: home } : { name: '/', path: '/' }];
  let at = inHome ? home : '';
  for (const part of path.slice(at.length).split('/').filter(Boolean)) { at = `${at}/${part}`; out.push({ name: part, path: at }); }
  return out;
}
