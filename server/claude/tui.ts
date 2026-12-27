// Reads a Claude Code screen. Pure: a headless terminal goes in, what is on it comes out.
//
// The transcript on screen is untrusted: it can contain text that looks like a prompt, a rule or an input box. What cannot be
// faked from there is layout and the cursor: the transcript is indented, the TUI draws its own frame from column 0 at the bottom,
// and it parks the terminal cursor in the input box or on the current option. Everything here starts from that. A screen that does
// not fit is reported as "answer it in the terminal", never guessed.

import { createHash } from 'node:crypto';
import type { IBufferCell, IBufferLine, Terminal } from '@xterm/headless';
import type { LivePrompt, PromptOption } from '../../shared/types.ts';

export interface Placeholder { kind: 'image' | 'paste'; n: number }

export interface ScreenBox {
  mode: 'message' | 'shell';
  draft: string; // soft wraps joined, placeholder text left out, visible part only
  content: string; // the visible part without any white space, for comparing
  empty: boolean; // nothing typed, not even a space
  hiddenAbove: number; // lines scrolled out of the box
  hiddenBelow: number;
  placeholders: Placeholder[];
  hint: string; // the dim text an empty box shows
  label?: string; // the session name in the frame
  rows: BoxRow[]; // the visible part as it is wrapped, for comparing white space too
  width: number; // where rows wrap
}
export interface BoxRow { text: string; end: number }

export interface MenuEntry { text: string; current: boolean }

export interface Screen {
  /** `agents` is the list of sessions: it has an input box too, but typing there starts a new session. */
  view: 'session' | 'agents' | 'unknown' | 'blank';
  cols: number; // width the TUI draws at; smaller than the terminal while a smaller attachment exists
  box?: ScreenBox;
  prompt?: LivePrompt; // sig identifies the content only; the caller adds which appearance of it this is
  menu?: MenuEntry[]; // autocomplete
  label?: string;
  modelName?: string;
  footer?: string;
  busy: boolean;
  queued: boolean;
  stashed: boolean | undefined; // undefined: the row that would say so is cut short
  held: boolean; // a permission prompt is waiting for the typing to stop
  maxNumber: number; // highest placeholder number in the input box
}

/* -------------------------------------------------------------------- grid */

interface Glyph { x: number; ch: string; dim: boolean; bold: boolean; fg: string; bg: string }

class Grid {
  readonly rows: number;
  readonly cols: number;
  readonly cx: number;
  readonly cy: number;
  readonly bottom: number; // last row with anything on it, -1 when there is none
  private readonly lines: (IBufferLine | undefined)[];
  private readonly texts: string[];
  private readonly raws: string[];
  private readonly cell: IBufferCell;
  private readonly glyphCache = new Map<number, Glyph[]>();

  constructor(term: Terminal) {
    const b = term.buffer.active;
    this.rows = term.rows;
    this.cols = term.cols;
    this.cx = b.cursorX;
    this.cy = b.cursorY;
    this.cell = b.getNullCell();
    this.lines = Array.from({ length: term.rows }, (_, y) => b.getLine(b.baseY + y));
    this.raws = this.lines.map(l => l?.translateToString(false) ?? '');
    this.texts = this.raws.map(t => plain(t).trimEnd());
    this.bottom = this.texts.findLastIndex(t => t !== '');
  }

  text(y: number): string { return this.texts[y] ?? ''; }
  /** The same with non-breaking spaces as they are. Characters correspond. */
  raw(y: number): string { return (this.raws[y] ?? '').slice(0, this.text(y).length); }
  blank(y: number): boolean { return this.text(y) === ''; }

  glyphs(y: number): Glyph[] {
    const known = this.glyphCache.get(y);
    if (known) return known;
    const line = this.lines[y], out: Glyph[] = [];
    for (let x = 0; line && x < this.cols; x++) {
      const c = line.getCell(x, this.cell);
      if (!c || c.getWidth() === 0) continue;
      const ch = plain(c.getChars()) || ' ';
      out.push({
        x, ch, dim: c.isDim() !== 0, bold: c.isBold() !== 0,
        fg: c.isFgDefault() ? '' : `${c.getFgColorMode()}:${c.getFgColor()}`,
        bg: c.isBgDefault() ? '' : `${c.getBgColorMode()}:${c.getBgColor()}`,
      });
    }
    this.glyphCache.set(y, out);
    return out;
  }

  /** The first glyph that is not a space, at or after a column. */
  first(y: number, from = 0): Glyph | undefined { return this.glyphs(y).find(g => g.x >= from && g.ch !== ' '); }
  /** One past the last column in use. */
  end(y: number): number { const g = this.glyphs(y).findLast(v => v.ch !== ' '); return g ? g.x + Math.max(1, wide(g.ch) ? 2 : 1) : 0; }
  indent(y: number): number { return this.text(y).search(/\S/); }
}

const plain = (s: string): string => s.replace(/\u00a0/g, ' ');
const wide = (ch: string): boolean => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f000}-\u{1faff}]|[\u{20000}-\u{3fffd}]/u.test(ch);

/** Text without white space of any kind: what two renderings of the same text have in common. */
export const squash = (s: string): string => s.replace(/[\s\u00a0\u200b]+/g, '');

/* -------------------------------------------------------------------- rows */

interface Rule { y: number; width: number; label?: string; above: number; below: number; dim: boolean }

// "────", "─── ↑ 46 more ──── name ─", always from column 0. Transcript text never starts there with a rule: it is indented. Elsewhere
// the same characters mean nothing: `─── ; rm -rf x ; : ─` is a command.
const RULE = /^─{3,}(?: ([↑↓]) (\d+) more ─{2,})?(?: (\S.*?) ─+)?$/;
const MODAL_TOP = /^▔{10,}(?: \S.* ▔+)?$/; // a passing hint may sit in it
const MORE = /^\s*[↑↓] (\d+) more\b/;
const HINT = /\b(Esc|Enter|ctrl\+g|Tab)\b.* to (cancel|exit|reject|go back|close|select|confirm|continue|submit|save|amend|return|edit|dismiss|approve)/i;
const LOGO = /^ ?[▐▛█▜▌▘▝▀▄▞▚▙▟▖▗ ]*[▐▛█▜▌▘▝▀▄▞▚▙▟▖▗] +(?=\S)/;

function readRule(g: Grid, y: number): Rule | undefined {
  const m = RULE.exec(g.text(y));
  if (!m) return undefined;
  const width = g.end(y);
  if (width < Math.min(10, g.cols)) return undefined;
  const n = m[2] ? Number(m[2]) : 0;
  return { y, width, label: m[3], above: m[1] === '↑' ? n : 0, below: m[1] === '↓' ? n : 0, dim: g.glyphs(y)[0]?.dim ?? false };
}
/** Two rules of one frame. Terminals disagree about the width of some emoji, and one of them can carry the session's name. */
const paired = (a: Rule, b: Rule): boolean => Math.abs(a.width - b.width) <= (a.label === undefined && b.label === undefined ? 0 : 8);

/**
 * What the TUI's own header says below "Claude Code v2.1": the model of a session, or "New sessions: ..." over the list of them. Its
 * colored logo starts at the left edge of the first rows, where no transcript text is drawn, and its title is bold. Text that only looks
 * like it says nothing: any reply can contain that, and the session would pass for another screen.
 */
function header(g: Grid): string | undefined {
  for (const y of [0, 1]) {
    const at = LOGO.exec(g.text(y))?.[0].length;
    if (at === undefined || g.indent(y) > 1 || g.indent(y + 1) > 1 || !/^Claude Code v[\d.]+/.test(g.text(y).slice(at))) continue;
    const below = LOGO.exec(g.text(y + 1))?.[0].length;
    const logo = [...g.glyphs(y), ...g.glyphs(y + 1)].filter(c => c.x < at - 1 && c.ch !== ' ');
    const color = logo[0]?.fg;
    const title = g.glyphs(y).filter(c => c.x >= at && c.x < at + 11 && c.ch !== ' ');
    if (below === at && color && logo.every(c => c.fg === color) && title.every(c => c.bold)) return g.text(y + 1).slice(at);
  }
  return undefined;
}

/* ------------------------------------------------------------------ screen */

export function parseScreen(term: Terminal): Screen {
  const g = new Grid(term);
  const out: Screen = { view: 'unknown', cols: g.cols, busy: false, queued: false, stashed: undefined, held: false, maxNumber: 0 };
  if (g.bottom < 0) return { ...out, view: 'blank' };

  const rules: Rule[] = [];
  for (let y = 0; y <= g.bottom; y++) { const r = readRule(g, y); if (r) rules.push(r); }
  const head = header(g), list = head !== undefined && /^New sessions:/.test(head);
  const model = list ? undefined : head?.split(' · ')[0]!.replace(/ with \S+ effort$/i, '').trim();
  if (model) out.modelName = model.slice(0, 60);

  const frame = findBox(g, rules);
  if (frame) {
    out.cols = frame.bottom.width;
    if (isAgentsList(g, frame, list)) return { ...out, view: 'agents' };
    readBox(g, frame, out);
    readAround(g, frame, out);
    return out;
  }
  if (list) return { ...out, view: 'agents' };
  out.prompt = readPrompt(g, rules, out);
  if (out.prompt) out.view = 'session';
  return out;
}

/* --------------------------------------------------------------- input box */

interface Frame { top?: Rule; bottom: Rule; from: number; to: number }

/**
 * The input box is the region between two rules that the cursor is in and that has something (the mode line) below it.
 * A prompt ends with a rule on the last row, so its own separators never qualify.
 */
function findBox(g: Grid, rules: Rule[]): Frame | undefined {
  for (let i = rules.length - 1; i >= 0; i--) {
    const bottom = rules[i]!;
    if (bottom.label !== undefined || bottom.y >= g.bottom || g.cy >= bottom.y) continue;
    const top = rules[i - 1];
    if (top) {
      if (!paired(top, bottom) || g.cy <= top.y) continue;
      if (top.above > 0 ? !scrolled(g, top.y + 1, bottom.y) : !glyphOf(g, top.y + 1)) continue;
      return { top, bottom, from: top.y + 1, to: bottom.y };
    }
    // Taller than the screen: only the bottom rule is left.
    if (!rules.slice(0, i).length && g.cx >= 2 && indented(g, 0, bottom.y) && !glyphOf(g, 0)) return { bottom, from: 0, to: bottom.y };
  }
  return undefined;
}

function glyphOf(g: Grid, y: number): '❯' | '!' | undefined {
  const m = /^([❯>!])(?: |$)/.exec(g.text(y));
  return !m || g.cx < 2 ? undefined : m[1] === '!' ? '!' : '❯';
}
/** With its first rows out of sight a message has no glyph left; a command keeps its own in the first row that shows (measured). */
function scrolled(g: Grid, from: number, to: number): boolean {
  return indented(g, from, to) || (glyphOf(g, from) === '!' && (from + 1 === to || indented(g, from + 1, to)));
}
function indented(g: Grid, from: number, to: number): boolean {
  for (let y = from; y < to; y++) if (!g.blank(y) && g.indent(y) < 2) return false;
  return to > from && g.cx >= 2;
}

const AGENTS_FOOTER = /\b(enter to (return|open|attach|dispatch|start|create)|space to reply|ctrl\+x to remove|ctrl\+f to find|That session was stopped)\b/i;
/** A frame with a name in it is a session, whatever the rest of the screen says. The list draws a dim one, and its keys below it. */
function isAgentsList(g: Grid, f: Frame, header: boolean): boolean {
  if (f.top?.label !== undefined) return false;
  if (header || (f.top?.dim && f.bottom.dim)) return true;
  if (f.top && g.cx === 2 && /^[❯>] describe a task for a new session/.test(g.text(f.from))) return true;
  return f.top !== undefined && AGENTS_FOOTER.test(g.text(g.bottom)) && colored(g, g.bottom);
}
const colored = (g: Grid, y: number): boolean => { const c = g.first(y); return c !== undefined && (c.fg !== '' || c.dim); };

const PLACEHOLDER = /\[(Image|Pastedtext)#(\d+)(?:\+\d+lines?)?\]/g;

function readBox(g: Grid, f: Frame, out: Screen): void {
  const lines: BoxRow[] = [];
  const ghosts: string[] = [];
  const colors = new Set<string>();
  for (let y = f.from; y < f.to; y++) {
    let text = '', ghost = '', end = 2;
    for (const c of g.glyphs(y)) {
      if (c.x < 2 || c.x >= f.bottom.width) continue;
      if (c.dim && c.ch !== ' ') { ghost += c.ch; text += ' '; continue; }
      if (c.ch !== ' ') { if (ghost) ghost += ' '; colors.add(c.fg); end = c.x + (wide(c.ch) ? 2 : 1); } else if (ghost) ghost += ' ';
      text += c.ch;
    }
    lines.push({ text: text.trimEnd(), end });
    ghosts.push(ghost.trim());
  }
  // Ghost text that is grey rather than dim: the cursor still stands in front of it.
  const grey = g.cx === 2 && g.cy === f.from && lines.length === 1 && lines[0]!.text !== '' && colors.size === 1 && isGrey([...colors][0]!);
  if (grey) { ghosts[0] = lines[0]!.text; lines[0] = { text: '', end: 2 }; }

  const above = f.top ? f.top.above : Math.max(1, f.from + 1), below = f.bottom.below;
  const width = f.bottom.width - 4, draft = joinWrapped(lines, width);
  const content = squash(draft);
  const spaces = content === '' && lines.length === 1 ? Math.max(0, g.cx - 2) : 0;
  const glyph = glyphOf(g, f.from) ?? (/^\s*! for shell mode$/.test(g.text(g.bottom)) ? '!' : '❯');
  const placeholders: Placeholder[] = [...content.matchAll(PLACEHOLDER)].map(m => ({ kind: m[1] === 'Image' ? 'image' : 'paste', n: Number(m[2]) }));
  out.view = 'session';
  out.label = f.top?.label;
  out.box = {
    mode: glyph === '!' ? 'shell' : 'message', draft: content === '' ? ' '.repeat(spaces) : draft, content,
    empty: content === '' && spaces === 0 && lines.length === 1 && above === 0 && below === 0,
    hiddenAbove: above, hiddenBelow: below, placeholders, hint: ghosts.filter(Boolean).join(' '), label: f.top?.label, rows: lines, width,
  };
  out.maxNumber = Math.max(0, ...placeholders.map(p => p.n));
}

const isGrey = (fg: string): boolean => {
  const [, v] = fg.split(':');
  if (v === undefined) return false;
  const n = Number(v);
  if (n < 256) return n === 7 || n === 8 || (n >= 232 && n <= 255); // palette
  return (n >> 16) === ((n >> 8) & 255) && ((n >> 8) & 255) === (n & 255);
};

/**
 * What stood between two rows before the TUI wrapped them. It breaks at spaces and drops them; a word too long for a row is cut where
 * the row ends. A line break that stands where the row would have ended anyway cannot be told from a space.
 */
function between(text: string, used: number, next: string, width: number): '' | ' ' | '\n' {
  const word = /^\S+/.exec(next)?.[0] ?? '';
  if (!text || !word) return '\n';
  if (used >= width && cells(/\S+$/.exec(text)?.[0] ?? '') + cells(word) > width) return '';
  return used + 1 + cells(word) > width ? ' ' : '\n';
}
/** Undo the box's own wrapping. */
export function joinWrapped(lines: BoxRow[], width: number): string {
  return lines.map((l, i) => l.text + (lines[i + 1] ? between(l.text, l.end - 2, lines[i + 1]!.text, width) : '')).join('');
}
const cells = (s: string): number => [...s].reduce((n, ch) => n + (wide(ch) ? 2 : 1), 0);

/* ---------------------------------------------------- what surrounds the box */

const SPINNER = /^[·✢✳✶✻✽✺∗*✦✧∙] \S[^()]*…(?:\s|$)/;
const MENU_ENTRY = /^ {2}(❯| ) (\S.*)$/;
const MENU_MARK = /^ {2}❯ \S|^ {4}(?:[+◇*] |[/@#]\S)/;
const TASKS = /^ {2}\d+\/\d+ tasks? done\b/;
const OPENS_MENU = /^\/|(?:^|\s)[/@#]\S*$/; // what is typed
const MODE_LINE = /^\s*(?:[^\w\s]+\s*)?([A-Za-z][A-Za-z' -]*? on)\b/;

function readAround(g: Grid, f: Frame, out: Screen): void {
  for (let y = f.bottom.y + 1; y <= g.bottom; y++) {
    const t = g.text(y);
    if (/\besc to interrupt\b/.test(t)) out.busy = true;
    const m = MODE_LINE.exec(t);
    if (m && /\b(mode|edits|permissions|ask)\b/.test(m[1]!)) out.footer = m[1];
  }
  const top = f.top?.y ?? 0;
  const hint = g.text(top - 1);
  out.stashed = f.top && top > 0 ? readStash(hint, f.bottom.width) : undefined;
  out.held = /^ {0,4}Waiting for permission…/.test(hint);
  out.menu = readMenu(g, top - 1, -1) ?? (out.box && OPENS_MENU.test(out.box.draft) ? menuOverTasks(g, top) : undefined) ?? readMenu(g, f.bottom.y + 1, 1);

  // The spinner stands at column 0 just above the box, with its tip or task list (indented) below it.
  for (let y = top - 1, seen = 0; y >= 0 && seen < 30; y--, seen++) {
    const t = g.text(y);
    if (t === '' || t.startsWith(' ')) continue;
    if (SPINNER.test(t) && (g.first(y)?.fg ?? '') !== '') out.busy = true;
    break;
  }
  out.queued = /^Press up to edit queued/.test(out.box?.hint ?? '') || hasQueueMarker(g, top);
}

/**
 * "draft stashed" ends the row above the box, after another notice or alone. That notice is cut short with "…" when there is little
 * room (measured down to 20 columns: the marker itself never is). A row cut at its end could have held it, so then nobody knows.
 */
function readStash(row: string, width: number): boolean | undefined {
  if (/(?:^|\s)draft stashed$/.test(row)) return true;
  return width < 20 || row.includes('…') ? undefined : false;
}

/**
 * Claude's to-do list can stand by itself above the box, with a blank row or a notice between them, or the rows that a longer notice had. The
 * menu is then above the list, with a blank row between those (2.1.337, measured). Under a spinner it covers the list instead, and is where it
 * always is. What is above the list may as well be a reply, and code in one has the colors of a menu: so this is only looked at when what is
 * typed opens one, and it has to have an entry that Enter would pick.
 */
function menuOverTasks(g: Grid, top: number): MenuEntry[] | undefined {
  let from = top - 1;
  while (from > top - 5 && g.text(from) === '') from--;
  for (let y = from; y > 1 && y > top - 32; y--) {
    const t = g.text(y);
    if (TASKS.test(t) && (g.first(y)?.fg ?? '') !== '') {
      const menu = g.text(y - 1) === '' ? readMenu(g, y - 2, -1) : undefined;
      return menu?.some(e => e.current) ? menu : undefined;
    }
    if (y < top - 1 && !/^ {2}/.test(t)) return undefined;
  }
  return undefined;
}

function readMenu(g: Grid, start: number, step: 1 | -1): MenuEntry[] | undefined {
  const rows: string[] = [];
  let marked = false;
  for (let y = start; y >= 0 && y <= g.bottom && rows.length < 16; y += step) {
    const t = g.text(y);
    if (!/^ {2}/.test(t)) break;
    rows.push(t);
    marked ||= MENU_MARK.test(t) && (g.first(y)?.fg ?? '') !== ''; // entries are colored, a list in the transcript is not
  }
  if (step < 0) rows.reverse();
  if (!marked) return undefined;
  return rows.filter(t => /^ {2}(?:❯| ) \S/.test(t)).map(t => {
    const m = MENU_ENTRY.exec(t)!;
    return { text: m[2]!.split(/ {2,}/)[0]!, current: m[1] === '❯' };
  });
}

/** The marker sits under the queued text, which is drawn on a background like any message of the person. */
function hasQueueMarker(g: Grid, top: number): boolean {
  for (let y = top - 1; y >= 1; y--) {
    const t = g.text(y);
    if (/^\s+⎿\s+Queued · /.test(t)) return (g.glyphs(y - 1)[0]?.bg ?? '') !== '';
    if (t !== '' && !t.startsWith(' ') && !SPINNER.test(t)) return false;
  }
  return false;
}

/* ------------------------------------------------------------------ prompts */

const OPTION = /^( *)(?:(❯) +)?(\d{1,2})\. +(\S.*)$/;
interface OptRow { y: number; pointer: number; digitAt: number; labelAt: number; n: number; text: string }

function optRow(g: Grid, y: number): OptRow | undefined {
  const t = g.text(y), m = OPTION.exec(t);
  if (!m) return undefined;
  const digitAt = t.search(/\d/), labelAt = t.length - m[4]!.length;
  return { y, pointer: m[2] ? t.indexOf('❯') : -1, digitAt, labelAt, n: Number(m[3]), text: m[4]! };
}

function readPrompt(g: Grid, rules: Rule[], out: Screen): LivePrompt | undefined {
  const last = rules.at(-1);
  const framed = last !== undefined && last.y === g.bottom;
  if (framed) { out.cols = last.width; out.label = last.label; }
  const to = framed ? last.y - 1 : g.bottom; // last row of the prompt
  let modal = -1;
  for (let y = to; y >= 0 && modal < 0; y--) if (MODAL_TOP.test(g.text(y))) modal = y;

  const f: PromptFrame = { from: 0, width: g.cols, modal: modal >= 0, cut: false };
  if (f.modal) { f.from = modal + 1; f.width = g.end(modal); } else {
    if (!framed && hintRow(g, to) === undefined) return undefined;
    // A session without a name draws no rule below its prompt. The rule above it is still where the prompt starts: without this the
    // card took in the whole screen, and Claude's blinking status line made it a new prompt several times a second.
    const inner = framed ? rules.filter(r => r !== last && paired(r, last)) : rules.filter(r => r.y < to);
    const top = inner.findLast(r => !startsWithOption(g, r.y + 1, to));
    if (top) f.from = top.y + 1; else f.cut = true; // its top has scrolled off
    f.width = top?.width ?? last?.width ?? g.cols;
  }
  const { from, cut } = f;

  const trust = !framed && /\b(trust (this (folder|repository)|the files in this folder)|Accessing workspace|safety check)\b/i.test(rowsText(g, from, to));
  const hintY = hintRow(g, to);
  if (hintY === undefined && modal < 0) return undefined; // while starting, the box is drawn before what belongs below it

  const scan = readOptions(g, rules, f, hintY ?? to + 1);
  const head = scan.first >= 0 ? scan.first : (hintY ?? to + 1);
  const p = describe(g, f, head, scan, hintY === undefined ? '' : g.text(hintY));
  if (trust) p.kind = 'trust';
  const hidden = (scan.first >= 0 && moreMarker(g, head, to)) || cut || scrolls(g, from, to);
  if (hidden) p.notes.push(hidden === true ? 'Part of this prompt does not fit on the screen.' : hidden);

  const digits = scan.options.map(o => o.digit);
  const plainList = scan.ok && scan.pointerAtCursor && !scan.typing && digits.length >= 2 && digits.length <= 9;
  const needsTerminal = !plainList || hidden !== false || p.multi || p.kind === 'trust' || p.kind === 'other' || hintY === undefined
    || p.body.trim() === '' // nothing to decide about: whatever was read, it is not what is being asked
    || scan.options.some(o => /^\[[ x✓✔*]\] /i.test(o.label) || /[│┌└╭╰]/.test(o.label));
  // Same content, same signature, whatever the width or the highlighted row. White space counts: `./build` is not `. /build`.
  const what = [p.kind, p.title, p.exact, scan.options.map(o => [o.digit, o.label]), scan.details, hidden];
  const sig = createHash('sha256').update(JSON.stringify(what)).digest('hex').slice(0, 20);
  return { sig, kind: p.kind, title: p.title, body: p.body, notes: p.notes, options: scan.options, needsTerminal };
}

interface PromptFrame { from: number; width: number; modal: boolean; cut: boolean }

/**
 * A row the TUI draws around what is being asked: "─" or "╌" from edge to edge. What is being asked is indented further, so nothing in
 * it can be such a row, however much it looks like one. Everything that is not one is shown.
 */
function edge(g: Grid, y: number, f: PromptFrame): '─' | '╌' | undefined {
  const at = f.modal ? 2 : 0, t = g.text(y);
  if (g.indent(y) !== at || !/^ *(?:─{5,}|╌{5,})$/.test(t) || Math.abs(g.end(y) - (f.width - at)) > (f.modal ? 1 : 8)) return undefined;
  return t[at] === '─' ? '─' : '╌';
}

const rowsText = (g: Grid, from: number, to: number): string => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => g.text(from + i).trim()).join('\n');

function startsWithOption(g: Grid, y: number, to: number): boolean {
  while (y <= to && g.blank(y)) y++;
  return y <= to && optRow(g, y) !== undefined;
}

/** The key hints ("Esc to cancel · Tab to amend") on the last rows. */
function hintRow(g: Grid, to: number): number | undefined {
  for (let y = to, seen = 0; y >= 0 && seen < 3; y--) {
    if (g.blank(y)) continue;
    seen++;
    if (HINT.test(g.text(y))) return y;
  }
  return undefined;
}

function moreMarker(g: Grid, from: number, to: number): string | false {
  for (let y = to; y >= from; y--) if (MORE.test(g.text(y)) && g.indent(y) < 3) return `${g.text(y).trim().replace(/^[↑↓] /, '')} of this prompt ${/↑/.test(g.text(y)) ? 'are above' : 'are below'} the visible part.`;
  return false;
}
/** A list that shows only some of its entries. */
function scrolls(g: Grid, from: number, to: number): boolean {
  for (let y = from; y <= to; y++) if (MORE.test(g.text(y)) && g.indent(y) >= 2) return true;
  return false;
}

interface Scan { options: PromptOption[]; details: string[]; first: number; ok: boolean; pointerAtCursor: boolean; typing: boolean; labelAt: number }

/** Options are read upwards from the key hints, in the columns of the row the cursor is on, until number 1. */
function readOptions(g: Grid, rules: Rule[], f: PromptFrame, end: number): Scan {
  const { from } = f;
  const none: Scan = { options: [], details: [], first: -1, ok: false, pointerAtCursor: false, typing: false, labelAt: 0 };
  const under = g.cy >= from && g.cy < end ? optRow(g, g.cy) : undefined;
  let anchor = under && under.pointer >= 0 ? under : undefined;
  const pointerAtCursor = anchor !== undefined;
  for (let y = end - 1; y >= from && !anchor; y--) { const o = optRow(g, y); if (o && o.pointer >= 0) anchor = o; }
  if (!anchor) return none;
  const { digitAt, labelAt, pointer } = anchor;

  const rows: { row: OptRow; more: number[] }[] = [];
  let more: number[] = [], ok = true;
  for (let y = end - 1; y >= from; y--) {
    const o = optRow(g, y);
    if (o && (o.digitAt === digitAt || o.labelAt === labelAt) && o.labelAt >= labelAt - 1) {
      const below = rows.at(-1)?.row;
      if (below && below.n !== o.n + 1) { ok = false; break; }
      if (o.pointer >= 0 && o.y !== anchor.y) { ok = false; break; } // two pointers
      rows.push({ row: o, more: more.reverse() });
      more = [];
      if (o.n === 1) break;
      continue;
    }
    if (g.blank(y) || rules.some(r => r.y === y)) continue;
    if (g.indent(y) >= labelAt) more.push(y);
    else if (rows.length) { ok = false; break; } // something else between two options
  }
  if (!rows.length) return none;
  rows.reverse();
  if (rows[0]!.row.n !== 1 || !rows.some(r => r.row.y === anchor.y)) ok = false;

  const details: string[] = [], limit = f.width - 1;
  const options = rows.map(({ row, more: extra }) => {
    const style = g.first(row.y, labelAt)?.fg ?? '';
    let label = row.text.trimEnd(), prev = row.y, inDetail = false, detail = '';
    for (const y of extra) {
      const fg = g.first(y)?.fg ?? '', t = g.text(y).trim();
      const full = g.end(prev) + 1 + cells(/^\S+/.exec(t)?.[0] ?? '') > limit;
      if (!inDetail && full && (fg === style || fg === lastFg(g, prev))) { label += (g.end(prev) >= limit ? '' : ' ') + t; prev = y; } else { inDetail = true; detail += (detail ? ' ' : '') + t; }
    }
    if (detail && squash(detail) !== squash(label)) details.push(`${label}: ${detail}`);
    const o: PromptOption = { digit: String(row.n), label, current: row.y === anchor.y };
    if (/^No\b/i.test(label)) o.isNo = true;
    return o;
  });
  // In a text field the cursor stands in the label, not on the pointer. Digits would be typed there.
  const typing = pointerAtCursor && g.cx > pointer + 1 && g.cx >= labelAt;
  return { options, details, first: rows[0]!.row.y, ok, pointerAtCursor, typing, labelAt };
}

const lastFg = (g: Grid, y: number): string => g.glyphs(y).findLast(c => c.ch !== ' ')?.fg ?? '';

interface Described { kind: LivePrompt['kind']; title: string; body: string; notes: string[]; multi: boolean; exact: string[] }

/** The tip the TUI puts below the title now and then. It is not part of what is being asked. */
const TIP = 'Tip: auto mode handles these prompts for you — choose "switch to auto mode" below';

/**
 * Where nobody may be there to answer, Claude says when it will refuse by itself, and counts down every second (2.1.337). The time is shown, but
 * it is not part of what is being asked: with it every second brought a new question, and no answer was ever in time.
 */
const COUNTDOWN = /⚠\ufe0f?\s*Claude\s+Code\s+will\s+automatically\s+block\s+this\s+request\s+in\s+(?:\d+:\d\d|about\s+\d+\s+(?:minute|second)s?),\s+to\s+avoid\s+holding\s+up\s+an\s+unattended\s+session/g;
const untimed = (t: string): string => t.replace(COUNTDOWN, '⚠ Claude Code will automatically block this request');

function describe(g: Grid, f: PromptFrame, head: number, scan: Scan, hint: string): Described {
  const { from, modal, cut } = f;
  const rows = range(from, head - 1);
  const isEdge = (y: number): boolean => edge(g, y, f) !== undefined;
  const titleY = rows.find(y => !g.blank(y) && !isEdge(y));
  // The question is the paragraph right above the options.
  let q = head - 1;
  while (q >= from && g.blank(q)) q--;
  const qEnd = q >= from && !isEdge(q) ? q : -1;
  while (q > from && qEnd >= 0 && !g.blank(q - 1) && !isEdge(q - 1) && q - 1 !== titleY) q--;
  const asking = qEnd >= 0 ? range(q, qEnd) : [];
  const question = line(unwrap(g, asking, f));
  // Question headers are chips on a colored background. They must come first: the same characters in a command mean nothing.
  const chip = titleY === undefined || modal || cut ? undefined : /^\s*(←\s+)?[☐☒☑✔✓]\s+\S/.exec(g.text(titleY));
  const chips = chip && (chip[1] || g.glyphs(titleY!).some(c => /[☐☒☑✔✓]/.test(c.ch) && c.bg !== '')) ? titleY : undefined;
  const tabs = chips !== undefined && (/^\s*←/.test(g.text(chips)) || /→\s*$/.test(g.text(chips)) || (g.text(chips).match(/[☐☒☑✔✓]\s/g)?.length ?? 0) > 1);

  if (chips !== undefined && scan.first >= 0) {
    const exact = unwrap(g, range(chips + 1, head - 1), f);
    return { kind: 'question', title: tabs ? '' : g.text(chips).replace(/^\s*[☐☒☑✔✓]\s+/, '').trim(), body: line(exact), notes: [], multi: tabs, exact: [exact] }; // what an option means is in the session's needs
  }

  const title = titleY === undefined ? '' : g.text(titleY).trim();
  const isPlan = modal && (/^Ready to code\?/.test(title) || /written up a plan/.test(question));
  const isPermission = !modal && (/^Do you want to\b/i.test(question) || /\btab to amend\b/i.test(hint));
  const kind: Described['kind'] = isPlan ? 'plan' : isPermission ? 'permission' : 'other';
  const titled = titleY !== undefined && !(cut && kind !== 'other'); // without its top the first row is just a row

  // Between the dashes every row counts, whatever it looks like.
  const dashes = rows.filter(y => edge(g, y, f) === '╌');
  const oneDash = cut && dashes.length === 1; // the first one has scrolled off
  const inner = dashes.length >= 2 ? range(dashes[0]! + 1, dashes.at(-1)! - 1) : oneDash ? range(from, dashes[0]! - 1) : undefined;
  const left = new Set(titled ? [titleY, ...tip(g, titleY, head)] : []);
  if (scan.first >= 0) for (const y of asking) left.add(y);
  if (isPlan && dashes.length) for (const y of rows) if (y < dashes[0]! && /^\s*Here is Claude's plan:$/.test(g.text(y))) left.add(y);
  const around = rows.filter(y => !left.has(y) && !isEdge(y) && !(inner && y >= inner[0]! && y <= inner.at(-1)!));

  const body = (inner ?? around).map(y => g.text(y).slice(textAt(g, y)));
  const notes = inner ? unwrap(g, around, f).split('\n').map(t => t.trim()).filter(Boolean) : [];
  const said = untimed(unwrap(g, around, f)), exact = inner ? [unwrap(g, inner, f), said, untimed(question)] : [said, '', untimed(question)];
  if (question && kind !== 'other' && question !== 'Do you want to proceed?') notes.push(question);
  else if (question && kind === 'other' && scan.first >= 0 && q !== titleY) body.push(question);
  return { kind, title: titled ? title : '', body: dedent(body), notes: [...notes, ...scan.details], multi: false, exact };
}

/** The rows of the known tip right below the title, as bold as it is drawn. Anything else that calls itself a tip is text like any other. */
function tip(g: Grid, titleY: number, head: number): number[] {
  const rows: number[] = [];
  for (let y = titleY + 1, t = ''; y < head && g.first(y)?.bold; y++) {
    t += (t && ' ') + g.text(y).trim();
    rows.push(y);
    if (t === TIP) return rows;
    if (!TIP.startsWith(t)) break;
  }
  return [];
}

const range = (a: number, b: number): number[] => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
const line = (t: string): string => t.replace(/\s*\n\s*/g, ' ').trim();

/** Where the text of a prompt's row starts: after the dim bar the TUI draws beside whatever has more than one row. */
function textAt(g: Grid, y: number): number {
  const c = g.first(y);
  return c?.ch === '│' && c.dim && c.x <= 4 ? c.x + 2 : 0;
}

/** The text of some rows exactly, with the TUI's own wrapping undone, so that it is the same at any width. */
function unwrap(g: Grid, ys: readonly number[], f: PromptFrame): string {
  const indent = Math.min(...ys.filter(y => !g.blank(y) && textAt(g, y) === 0).map(y => g.indent(y)));
  const at = (y: number): number => textAt(g, y) || (Number.isFinite(indent) ? indent : 0);
  return ys.map((y, i) => {
    const next = ys[i + 1], text = g.raw(y).slice(at(y)).trimEnd();
    if (next === undefined) return text;
    return text + (next === y + 1 ? between(text, g.end(y) - at(y), g.text(next).slice(at(next)), f.width - 1 - at(y)) : '\n');
  }).join('');
}

function dedent(lines: string[]): string {
  let a = 0, b = lines.length;
  while (a < b && !lines[a]!.trim()) a++;
  while (b > a && !lines[b - 1]!.trim()) b--;
  const kept = lines.slice(a, b);
  const pad = Math.min(...kept.filter(l => l.trim()).map(l => l.search(/\S/)));
  return kept.map(l => l.slice(Number.isFinite(pad) ? pad : 0)).join('\n');
}

/* ---------------------------------------------------------------- comparing */

// Parts of a character that the screen may lose or draw apart: the tail of an emoji sequence, flags, combining marks, invisible characters.
const UNSTABLE = /[\p{M}\p{Cf}\u20e3\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]|\p{Extended_Pictographic}/u;
const INVISIBLE = /^[\p{M}\p{Cf}]/u;
const SPACE = /^\s/; // an invisible mark after a space counts as part of it
let segmenter: Intl.Segmenter | undefined;
/** Characters that a terminal may show in another way than they were typed. */
export const isUnstable = (s: string): boolean => UNSTABLE.test(s);
const characters = (s: string): string[] => (UNSTABLE.test(s) ? Array.from((segmenter ??= new Intl.Segmenter('en', { granularity: 'grapheme' })).segment(s), x => x.segment) : [...s]);

/** White space between two characters. On the screen it can hold the ends of rows: `fits` spaces would have left room for the next word. */
interface Gap { spaces: number; ends: number; fits: number; cut: boolean }
const newGap = (): Gap => ({ spaces: 0, ends: 0, fits: 0, cut: false });

/**
 * Does the box hold this text? Every character has to be there, in order, and nothing else. Only what the terminal may draw differently
 * is allowed for, where it is: of an emoji or a letter with marks the first code point has to show, what follows it may be lost. When the
 * box is taller than its window only the visible end is compared.
 *
 * White space counts in shell mode, where `./build` and `. /build` are different commands, as far as the screen tells: not how much of it
 * there is where a row ends, nor right after an emoji, which some terminals draw narrower. In a message it is ignored.
 */
export function boxHolds(box: ScreenBox, expected: string): boolean {
  if (box.hiddenBelow > 0) return false; // the cursor is not at the end: someone moved it
  const whole = box.hiddenAbove === 0, strict = box.mode === 'shell';
  if (!strict) {
    const want = squash(expected);
    if (whole ? want === box.content : box.content.length > 0 && want.endsWith(box.content)) return true;
    if (!UNSTABLE.test(want)) return false;
  }
  if (lastWanted?.text !== expected) lastWanted = { text: expected, parts: wanted(expected.normalize('NFC')) };
  return matches(lastWanted.parts, shown(box), whole, strict);
}
let lastWanted: { text: string; parts: (string | Gap)[] } | undefined; // a wait compares the same text again and again

/** From the end backwards: that end is always visible. */
function matches(want: readonly (string | Gap)[], have: readonly (string | Gap)[], whole: boolean, strict: boolean): boolean {
  let i = want.length - 1, j = have.length - 1, seen = false;
  while (typeof want[i] === 'object') i--; // at the very end it does not show
  while (typeof have[j] === 'object') j--;
  while (j >= 0) {
    const h = have[j]!, w = want[i];
    if (typeof h === 'object' || typeof w === 'object') {
      const left = want[typeof w === 'object' ? i - 1 : i];
      if (strict && !sameGap(typeof w === 'object' ? w : undefined, typeof h === 'object' ? h : undefined, typeof left === 'string' && UNSTABLE.test(left))) return false;
      if (typeof w === 'object') i--;
      if (typeof h === 'object') j--;
      continue;
    }
    if (w === undefined) return false;
    const parts = [...w], base = parts.shift()!;
    for (const p of parts.reverse()) if (have[j] === p) { j--; seen = true; } else if (!UNSTABLE.test(p)) return false;
    if (have[j] === base) { j--; seen = true; } else if (!INVISIBLE.test(base)) return false;
    i--;
  }
  if (!whole) return seen;
  return want.slice(0, i + 1).every(w => typeof w === 'object' || INVISIBLE.test(w));
}

function sameGap(want: Gap | undefined, have: Gap | undefined, afterUnstable: boolean): boolean {
  if (!want) return have!.ends === 0 ? afterUnstable : have!.ends === 1 && have!.cut && have!.spaces === 0; // a long word goes on in the next row
  if (!have) return false;
  if (have.ends === 0) return want.ends === 0 && (want.spaces === have.spaces || (afterUnstable && have.spaces >= want.spaces));
  return want.ends === have.ends || (want.ends === have.ends - 1 && want.spaces > have.fits); // one of them only wraps
}

function wanted(text: string): (string | Gap)[] {
  const out: (string | Gap)[] = [];
  let gap: Gap | undefined;
  for (const c of characters(text)) {
    if (!SPACE.test(c)) { out.push(c); gap = undefined; continue; }
    if (!gap) out.push(gap = newGap());
    if (c === '\n') gap.ends++; else gap.spaces++;
  }
  return out;
}

/** The visible rows as code points, with what separates them. */
function shown(box: ScreenBox): (string | Gap)[] {
  const out: (string | Gap)[] = [];
  let gap: Gap | undefined;
  box.rows.forEach((r, i) => {
    const next = box.rows[i + 1];
    for (const c of r.text.trimEnd().normalize('NFC')) {
      if (!SPACE.test(c)) { out.push(c); gap = undefined; continue; }
      if (!gap) out.push(gap = newGap());
      gap.spaces++;
    }
    if (!next) return;
    if (!gap) out.push(gap = newGap());
    gap.ends++;
    gap.fits = Math.max(0, box.width - (r.end - 2) - cells(/^\S*/.exec(next.text)![0]));
    if (between(r.text, r.end - 2, next.text, box.width) === '') gap.cut = true;
  });
  return out;
}
