import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IBufferCell, Terminal } from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { BEHIND, TermLink } from '../../client/src/terminal/link.ts';
import { PtyHost } from '../../server/ptyd/main.ts';
import { SNAPSHOT_BYTES } from '../../server/ptyd/protocol.ts';
import { silentLog } from '../../server/log.ts';
import type { TermHandle, Unsub } from '../../server/services.ts';
import { createShells } from '../../server/shells.ts';
import { bridgeTerminal, guardTerminal, repaint, spawnPty } from '../../server/term.ts';
import type { BridgeOptions, FlowTermHandle, GuardOptions } from '../../server/term.ts';

const { Terminal: Headless } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');

const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until<T>(what: string, f: () => T, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}

/* ----------------------------------------------------------------- repaint */

function make(cols = 40, rows = 8): { term: Terminal; write(s: string | Uint8Array): Promise<void> } {
  const term = new Headless({ cols, rows, scrollback: 5000, allowProposedApi: true, logLevel: 'off' });
  return { term, write: s => new Promise(r => { term.write(s, r); }) };
}

interface Inner {
  _core: {
    coreService: { isCursorHidden: boolean }; coreMouseService: { activeEncoding: string }; buffers: { active: { scrollTop: number; scrollBottom: number; markers: unknown[] } };
    _inputHandler: { _curAttrData: IBufferCell }; _oscLinkService: { getLinkData(id: number): { uri: string } | undefined };
  };
}
type Cell = IBufferCell & { getUnderlineStyle(): number; getUnderlineColor(): number; extended: { urlId: number }; bg: number };

/** Everything visible, with blank cells alike whether they were erased or printed as spaces. */
function state(t: Terminal): { rows: string[]; wraps: boolean[]; [k: string]: unknown } {
  const core = (t as unknown as Inner)._core;
  const b = t.buffer.active;
  const look = (c: Cell): string => {
    const bg = `${c.getBgColorMode()},${c.getBgColor()}`;
    const marks = [underline(c), c.isInverse(), c.isStrikethrough(), c.isOverline()].map(Number).join(',');
    if (!c.getChars().trim() && (!c.getChars() || marks === '0,0,0,0')) return c.isBgDefault() ? ' ' : `_{${bg}}`;
    const link = c.bg & 0x10000000 ? core._oscLinkService.getLinkData(c.extended.urlId)?.uri ?? '' : '';
    return `${c.getChars()}{${c.getFgColorMode()},${c.getFgColor()},${bg},${marks},${[c.isBold(), c.isDim(), c.isItalic(), c.isBlink(), c.isInvisible()].map(Number).join(',')},${c.getUnderlineStyle() ? c.getUnderlineColor() : ''},${link}}`;
  };
  const rows: string[] = [], wraps: boolean[] = [];
  for (let y = 0; y < b.length; y++) {
    const l = b.getLine(y)!;
    let s = '';
    for (let x = 0; x < t.cols; x++) { const c = l.getCell(x)! as Cell; if (c.getWidth() || !x) s += look(c); }
    rows.push(s.trimEnd());
    wraps.push(y > 0 && l.isWrapped); // what the first row continues is no longer there
  }
  return {
    rows, wraps, cursor: [b.cursorX, b.cursorY], type: b.type, modes: t.modes, hidden: core.coreService.isCursorHidden, mouse: core.coreMouseService.activeEncoding,
    region: [core.buffers.active.scrollTop, core.buffers.active.scrollBottom], pen: penOf(core._inputHandler._curAttrData),
  };
}
/** A link counts as a dashed underline to xterm, whatever the text itself has, and also after its target was forgotten. */
const underline = (c: Cell): number => (c.bg & 0x10000000 && c.extended.urlId ? Math.min(1, c.getUnderlineStyle()) : c.getUnderlineStyle());
function penOf(c: IBufferCell): string {
  return [c.getFgColorMode(), c.getFgColor(), c.getBgColorMode(), c.getBgColor(), c.isBold(), c.isDim(), c.isItalic(), underline(c as Cell), c.isInverse(), c.isStrikethrough(), c.isOverline(), c.isBlink(), c.isInvisible()].map(Number).join(',');
}

describe('repaint', () => {
  const cases: Record<string, string> = {
    'nothing at all': '',
    'plain lines and scrollback': Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\r\n'),
    'basic, bright, indexed and true colors': '\x1b[31mred\x1b[0m \x1b[92;103mbright\x1b[0m \x1b[1;38;5;208morange\x1b[0m \x1b[48;5;17mx\x1b[0m \x1b[38;2;1;2;3;48;2;10;20;30mrgb\x1b[0m \x1b[3;4;7;9mall',
    'bold and dim next to bold': '\x1b[1;2mboth\x1b[22;1mbold\x1b[22;2mdim\x1b[0m.',
    'underline styles and colors': '\x1b[4:3mcurly\x1b[4:2mdouble\x1b[0m \x1b[4;58;5;9mred line\x1b[0m \x1b[4;58;2;1;2;3mrgb line\x1b[0m \x1b[4mplain',
    'links': 'see \x1b]8;;https://example.test/a\x1b\\the page\x1b]8;;\x1b\\ and \x1b]8;id=1;https://example.test/b\x1b\\another that goes on into the next line\x1b]8;;\x1b\\ end',
    'wide and combining characters': '日本語 e\u0301 🙂 |',
    'long wrapped line': 'x'.repeat(95) + '\r\nnext',
    'wrapped wide characters that leave a gap': 'a' + '漢'.repeat(45),
    'colored wrap at the bottom of the screen': '\r\n'.repeat(7) + '\x1b[41m' + 'y'.repeat(50) + '\x1b[0m\r\nafter',
    'wrapped line whose end was erased': 'x'.repeat(50) + '\x1b[A\x1b[30G\x1b[K\x1b[B',
    'wrapped line whose start was erased': 'x'.repeat(50) + '\x1b[G\x1b[5X',
    'cursor in the middle': 'one\r\ntwo\r\nthree\x1b[2;2H',
    'cursor waiting to wrap': 'x'.repeat(40),
    'cursor waiting to wrap after a wide character': 'x'.repeat(38) + '漢',
    'cursor beyond the text': 'one\x1b[6;20H',
    'cleared screen over scrollback': `${Array.from({ length: 20 }, (_, i) => `l${i}`).join('\r\n')}\x1b[2J\x1b[H$ `,
    'colored rows without text': '\x1b[44m\x1b[2J\x1b[0m\x1b[3;5Hx',
    'colored gaps in a row': '\x1b[44m\x1b[2K\x1b[0m\x1b[10Gx\x1b[20Gy',
    'alternate screen': 'before\r\n\x1b[31m\x1b[?1049h\x1b[2J\x1b[Hfull screen\r\n\x1b[0mplain',
    'alternate screen in color with a pen left set': 'before\x1b[?1049h\x1b[44m\x1b[2J\x1b[H\x1b[0mplain\x1b[3;5Hx\x1b[32m',
    'alternate screen entered with a colored pen': '\x1b[45m$ \x1b[?1049h\x1b[0m\x1b[2J\x1b[3;3Hx',
    'alternate screen with a scroll region': '\x1b[?1049h\x1b[2;6r\x1b[6;1Hbottom\r\nscrolled',
    'hidden cursor': 'x\x1b[?25l',
    modes: '\x1b[?1h\x1b[?66h\x1b[?2004h\x1b[?1004h\x1b[?45h\x1b[?7l\x1b[4h x',
    mouse: '\x1b[?1002h\x1b[?1006h x',
    'scroll region': '\x1b[2;5r\x1b[3;3Hin the region',
    'scroll region and origin mode': '\x1b[2;5r\x1b[?6h\x1b[2;4Hrel',
    'pen for the next character': 'a\x1b[1;35;44m',
  };
  for (const [name, bytes] of Object.entries(cases)) {
    it(`reproduces: ${name}`, async () => {
      const a = make(), b = make();
      await a.write(bytes);
      await b.write('old\x1b[?25l\x1b[?1049h\x1b[31mjunk\x1b[2;3r\x1b[?6h'); // whatever the viewer showed before
      await b.write(repaint(a.term));
      expect(state(b.term)).toEqual(state(a.term));
      const more = `Z\r\n\x1b[?25hnext ${'w'.repeat(50)}`; // and it goes on the same way
      await a.write(more);
      await b.write(more);
      expect(state(b.term)).toEqual(state(a.term));
      if (bytes.includes('1049h')) {
        await a.write('\x1b[?1049l*');
        await b.write('\x1b[?1049l*');
        expect(state(b.term).rows).toEqual(state(a.term).rows);
      }
    });
  }

  it('reproduces whatever programs print', async () => {
    const r = rng(2026);
    const n = (k: number): number => Math.floor(r() * k);
    const kinds: (() => string)[] = [
      () => 'word '.repeat(1 + n(14)), () => 'q'.repeat(n(90)), () => '\r\n', () => '\r\n', () => '\r\n', () => '\r', () => '\b', () => '\t',
      () => `\x1b[${30 + n(8)}m`, () => `\x1b[${40 + n(8)}m`, () => `\x1b[38;5;${n(256)}m`, () => `\x1b[48;2;${n(256)};${n(256)};${n(256)}m`, () => '\x1b[0m', () => '\x1b[0m', () => `\x1b[${[1, 2, 3, 4, 7, 9, 22, 24, 27][n(9)]}m`,
      () => '日本', () => 'e\u0301', () => '🙂', () => `\x1b[${1 + n(8)};${1 + n(40)}H`, () => '\x1b[K', () => '\x1b[1K', () => '\x1b[2K', () => '\x1b[J', () => `\x1b[${n(9)}X`, () => `\x1b[${1 + n(3)}L`, () => `\x1b[${1 + n(3)}M`,
      () => `\x1b[${1 + n(5)}P`, () => `\x1b[${1 + n(5)}@`, () => `\x1b[${1 + n(3)}S`, () => '\x1bM', () => `\x1b[${1 + n(3)};${5 + n(4)}r`, () => '\x1b[r', () => '\x1b[4:3m', () => '\x1b]8;;http://x.test/\x07', () => '\x1b]8;;\x07',
    ];
    for (let round = 0; round < 300; round++) {
      const a = make(), b = make();
      await a.write(Array.from({ length: 10 + n(120) }, () => kinds[n(kinds.length)]!()).join(''));
      if (round % 3 === 0) { a.term.resize(30 + n(30), 6 + n(6)); b.term.resize(a.term.cols, a.term.rows); }
      await b.write(repaint(a.term));
      const sa = state(a.term), sb = state(b.term);
      expect(sb.rows, `round ${round}`).toEqual(sa.rows);
      expect(sb, `round ${round}`).toEqual(sa);
    }
  });

  it('is stable: a repaint of a repaint is the same', async () => {
    const a = make(), b = make();
    await a.write('\x1b[31mred\x1b[0m\r\n' + 'x'.repeat(70) + '\r\n日本\r\n\x1b[44m\x1b[K\x1b[0m$ ');
    const one = repaint(a.term);
    await b.write(one);
    expect(repaint(b.term)).toBe(one);
  });

  it('shortens the scrollback rather than send a huge snapshot', async () => {
    const a = make(120, 10);
    await a.write(Array.from({ length: 4000 }, (_, i) => `\x1b[38;5;${i % 200}m${'#'.repeat(100)} ${i}`).join('\r\n'));
    const short = repaint(a.term, { maxBytes: 100_000 });
    expect(repaint(a.term).length).toBeGreaterThan(400_000);
    expect(short.length).toBeLessThan(100_000);
    expect(short).toContain(' 3999');
    expect(repaint(a.term, { scrollback: 3 }).split('\r\n')).toHaveLength(13);
  });

  it('has a limit that holds whatever is on the screen, and always shows the screen itself', async () => {
    const r = rng(11);
    const n = (k: number): number => Math.floor(r() * k);
    const loud = (chars: string): string => `\x1b[0;1;3;4:3;38;2;${n(256)};${n(256)};${n(256)};48;2;${n(256)};${n(256)};${n(256)};58:2::${n(256)}:${n(256)}:${n(256)}m${chars}`;
    const words = (cols: number): string => Array.from({ length: Math.floor((cols - 1) / 5) }, () => `\x1b[38;2;${n(256)};${n(256)};${n(256)}mword `).join('');
    const screen = (rows: number, cols: number, cell: string): string => Array.from({ length: rows }, (_, y) => `\x1b[${y + 1}H${Array.from({ length: cols }, () => loud(cell)).join('')}`).join('');
    const cases: Record<string, [number, number, string[]]> = {
      'a wide and colorful scrollback': [190, 40, [...Array.from({ length: 900 }, () => `${words(190)}\r\n`), 'END']],
      'one line that goes on for ever': [100, 30, [...Array.from({ length: 350 }, () => words(501)), 'END']],
      'every cell different, on the largest screen': [400, 200, [screen(200, 400, 'x\u0301'), '\x1b[0m\x1b[200;398HEND']],
      'both screens full': [300, 100, [screen(100, 300, 'x'), '\x1b[?1049h', screen(100, 300, 'y'), '\x1b[0m\x1b[100;298HEND']],
      'a cell without end': [100, 30, [`a${'\u0301'.repeat(1_500_000)}\r\nEND`]],
    };
    const shown = (t: Terminal): string[] => Array.from({ length: t.rows }, (_, y) => t.buffer.active.getLine(t.buffer.active.baseY + y)!.translateToString(true).replace(/\u0301/g, ''));
    for (const [name, [cols, rows, parts]] of Object.entries(cases)) {
      const a = make(cols, rows), b = make(cols, rows);
      for (const p of parts) await a.write(p);
      const out = repaint(a.term);
      expect(Buffer.byteLength(out), name).toBeLessThanOrEqual(SNAPSHOT_BYTES);
      await b.write(out);
      expect(shown(b.term), name).toEqual(shown(a.term));
      expect(shown(b.term).join('\n'), name).toContain('END');
      const place = (t: Terminal): unknown[] => [t.buffer.active.cursorX, t.buffer.active.cursorY, t.buffer.active.type];
      expect(place(b.term), name).toEqual(place(a.term));
    }
    expect(SNAPSHOT_BYTES * 3).toBeLessThan(BEHIND); // a snapshot alone must never make a browser start over
  }, 60_000);

  it('keeps as much of the end of the scrollback as there is room for', async () => {
    const a = make(100, 10);
    await a.write(Array.from({ length: 4000 }, (_, i) => `\x1b[3${i % 8}mline ${i} ${'-'.repeat(60)}`).join('\r\n'));
    const lines = (s: string): number[] => [...s.matchAll(/line (\d+) /g)].map(m => Number(m[1]));
    const limits = [[{ maxBytes: 100_000 }, 1000, 1400], [{ scrollbackBytes: 20_000 }, 200, 300], [{ scrollback: 50 }, 60, 60], [{ scrollbackBytes: 0 }, 10, 10], [{ maxBytes: 0 }, 10, 10], [{}, 4000, 4000]] as const;
    for (const [o, least, most] of limits) {
      const got = lines(repaint(a.term, o));
      expect(got.length, JSON.stringify(o)).toBeGreaterThanOrEqual(least);
      expect(got.length, JSON.stringify(o)).toBeLessThanOrEqual(most);
      expect(got).toEqual(Array.from({ length: got.length }, (_, i) => 4000 - got.length + i));
    }
  });

  it('passes on a cursor shape the program chose', () => {
    const a = make();
    expect(repaint(a.term)).not.toContain(' q');
    expect(repaint(a.term, { cursorStyle: 6 })).toContain('\x1b[6 q');
  });

  it('holds nothing but printable text and known sequences', async () => {
    const a = make();
    await a.write('a\x1b]0;title\x07b\x1b]52;c;aGk=\x07c\x1b[6n\x1b[c\x07\x0e\x0f\x1bPq#0\x1b\\d');
    expect(repaint(a.term)).not.toMatch(/\]52|\]0;|\x07|\x1b\[6n|\x1b\[c|\x1bP/);
  });
});

/* ------------------------------------------------------------------- guard */

function guarded(cols = 40, rows = 8, o: GuardOptions = {}): ReturnType<typeof make> & { broken: string[] } {
  const broken: string[] = [], a = make(cols, rows);
  guardTerminal(a.term, { onBroken: e => { broken.push(e.message); }, ...o });
  return { ...a, broken };
}

describe('guardTerminal', () => {
  const HUGE = 2_147_483_647;
  const counted = ['@', 'L', 'M', 'P', 'S', 'T', 'X', 'I', 'Z', ' @', ' A', "'}", "'~"];

  it('is not kept busy by any count, on the largest screen', async () => {
    const a = guarded(400, 200, { hangMs: 2000 });
    await a.write('x\r\n'.repeat(5400));
    const all = [...counted, ...'bABCDEFGHJKadefghlmnrstu`', '?h', '?l', '?J', '?K', '!p', ' q', '?$p', '"q'];
    for (const seq of all) {
      const [, prefix, rest] = /^(\??)(.*)$/.exec(seq)!;
      for (const p of [`${HUGE}`, '99999999999999999999', `${HUGE};${HUGE};${HUGE}`]) await a.write(`\x1b[5;20Ha\u0301\x1b[${prefix}${p}${rest}a\x9b${prefix}${p}${rest}`);
    }
    expect(a.broken).toEqual([]);
    await a.write('\x1bc\x1b[2;3Hstill here');
    expect(a.term.buffer.active.getLine(1)!.translateToString(true)).toBe('  still here');
  }, 60_000);

  it('gives a huge count the meaning it has', async () => {
    const fill = `${Array.from({ length: 8 }, (_, y) => `\x1b[${y + 1}H\x1b[4${y % 8}m${String.fromCharCode(97 + y).repeat(40)}`).join('')}\x1b[0m`;
    for (const seq of counted) {
      for (const at of ['\x1b[4;10H', '\x1b[2;6r\x1b[4;10H', '\x1b[H', '\x1b[8;40H']) {
        const a = guarded(), b = make();
        await a.write(`${fill}${at}\x1b[${HUGE}${seq}`);
        await b.write(`${fill}${at}\x1b[40${seq}`);
        expect(state(a.term), `${JSON.stringify(at)} ${seq}`).toEqual(state(b.term));
      }
    }
    const a = guarded();
    await a.write('-\x1b[39b\r\n=\x1b[100b');
    expect(Array.from({ length: 4 }, (_, y) => a.term.buffer.active.getLine(y)!.translateToString(true))).toEqual(['-'.repeat(40), '='.repeat(40), '='.repeat(40), '='.repeat(21)]);
  });

  it('is not kept busy by a long list of colors', async () => {
    const a = guarded(80, 24, { hangMs: 2000 });
    for (const id of [0, 2, 4, 8, 10, 11, 12, 104]) await a.write(`\x1b]${id};${'1;?;'.repeat(150_000)}\x07`);
    await a.write('ok');
    expect(a.broken).toEqual([]);
    expect(a.term.buffer.active.getLine(0)!.translateToString(true)).toBe('ok');
  });

  it('keeps one cell from growing without end, in one write or many', async () => {
    const a = guarded(80, 8), more = '\u0301'.repeat(20_000);
    await a.write('a');
    for (let i = 0; i < 20; i++) await a.write(more);
    await a.write(`b${'\u0302\u0303'.repeat(4)}c`);
    const line = a.term.buffer.active.getLine(0)!;
    expect(line.getCell(0)!.getChars()).toBe(`a${'\u0301'.repeat(16)}`);
    expect(line.getCell(1)!.getChars()).toBe(`b${'\u0302\u0303'.repeat(4)}`);
    expect(line.getCell(2)!.getChars()).toBe('c');
    await a.write(`\r\nx${more}\x1b[3b日\u0301`);
    expect(a.term.buffer.active.getLine(1)!.translateToString(true)).toBe(`${`x${'\u0301'.repeat(16)}`.repeat(4)}日\u0301`);
  });

  it('keeps links from growing without end, and the latest ones working', async () => {
    const a = guarded(80, 10);
    for (let i = 0; i < 30; i++) await a.write(Array.from({ length: 1000 }, (_, k) => `\x1b]8;;http://a.test/${i * 1000 + k}\x1b\\x\r`).join(''));
    await a.write(`\x1b]8;;http://${'long'.repeat(100_000)}\x1b\\L\x1b]8;;\x1b\\\r\n`);
    await a.write(Array.from({ length: 200 }, (_, k) => `\x1b]8;id=i${k};http://b.test/${'u'.repeat(2000)}${k}\x1b\\a link that is long enough to go on in the next row of the screen, as this one is\r\n`).join(''));
    const { _core } = a.term as unknown as Inner;
    expect(_core.buffers.active.markers).toHaveLength(0);
    let known = 0, chars = 0;
    for (let id = 0; id < 40_000; id++) { const d = _core._oscLinkService.getLinkData(id); if (d) { known++; chars += d.uri.length; } }
    expect(known).toBeGreaterThan(100);
    expect(known).toBeLessThanOrEqual(4096);
    expect(chars).toBeLessThanOrEqual(1 << 20);
    const out = repaint(a.term);
    expect(out).toContain(`http://b.test/${'u'.repeat(2000)}199\x1b`);
    expect(out).not.toContain('longlong');
  });

  it('draws the same as a terminal without it', async () => {
    const r = rng(7);
    const n = (k: number): number => Math.floor(r() * k);
    const kinds: (() => string)[] = [
      () => 'word '.repeat(1 + n(14)), () => '\r\n', () => '\r', () => '\t', () => `\x1b[${30 + n(8)};4${n(8)}m`, () => '\x1b[0m', () => '日本', () => 'e\u0301', () => '🙂', () => '\u0301', () => '\u200d',
      () => `\x1b[${1 + n(8)};${1 + n(40)}H`, () => '\x1b[K', () => '\x1b[J', () => `\x1b[${n(9)}X`, () => `\x1b[${n(12)}L`, () => `\x1b[${n(12)}M`, () => `\x1b[${n(50)}P`, () => `\x1b[${n(50)}@`, () => `\x1b[${n(12)}S`, () => `\x1b[${n(12)}T`,
      () => `\x1b[${n(60)}b`, () => `\x1b[${n(5)}I`, () => `\x1b[${n(5)}Z`, () => '\x1bM', () => '\x1b[2;6r', () => '\x1b[r', () => '\x1b]0;t\x07', () => '\x1b[4h', () => '\x1b[4l', () => '\x1b(0', () => '\x1b(B',
    ];
    for (let round = 0; round < 60; round++) {
      const a = guarded(), b = make();
      const s = Array.from({ length: 10 + n(400) }, () => kinds[n(kinds.length)]!()).join(''), bytes = Buffer.from(s);
      await b.write(s);
      for (let at = 0; at < (round % 2 ? bytes : s).length;) {
        const k = 1 + n(300);
        await a.write(round % 2 ? bytes.subarray(at, at + k) : s.slice(at, at + k));
        at += k;
      }
      expect(state(a.term), `round ${round}`).toEqual(state(b.term));
      expect(a.broken).toEqual([]);
    }
  });

  it('gives the event loop its turn while it draws, and keeps the order', async () => {
    const a = guarded(120, 40), done: number[] = [];
    const flood = Buffer.from(Array.from({ length: 60_000 }, (_, i) => `\x1b[3${i % 8}mline ${i}\x1b[K`).join('\r\n'));
    let turns = 0, on = true;
    const turn = (): void => { turns++; if (on) setImmediate(turn); };
    setImmediate(turn);
    await Promise.all([1, 2, 3].map(k => a.write(k === 1 ? flood : `\r\nafter ${k}`).then(() => { done.push(k); })));
    on = false;
    expect(turns).toBeGreaterThan(5);
    expect(done).toEqual([1, 2, 3]);
    const b = a.term.buffer.active, rows = Array.from({ length: 40 }, (_, y) => b.getLine(b.baseY + y)!.translateToString(true)).filter(Boolean);
    expect(rows.slice(-3)).toEqual(['line 59999', 'after 2', 'after 3']);
  });

  it('gets out of a loop that does not end, and of one that throws', async () => {
    for (const [seq, why] of [['\x1b[9z', /timed out/], ['\x1b[8z', /thrown/]] as const) {
      const a = guarded(80, 24, { hangMs: 100 });
      a.term.parser.registerCsiHandler({ final: 'z' }, p => { if (p[0] === 8) throw new Error('thrown'); for (;;);});
      await a.write('before\r\n');
      await a.write(`${seq}after`);
      await until('the news', () => a.broken.length);
      expect(a.broken).toEqual([expect.stringMatching(why)]);
      await a.write('ignored'); // and nobody waits for ever
      await sleep(5);
      expect(a.broken).toHaveLength(1);
      expect(repaint(a.term)).toContain('before');
      expect(repaint(a.term)).not.toContain('ignored');
    }
  });
});

describe('spawnPty', () => {
  it.runIf(process.platform === 'darwin')('leaves no descriptor behind', async () => {
    const open = (): number => readdirSync('/dev/fd').length;
    const run = (file: string, ...args: string[]): Promise<unknown> => new Promise(done => {
      const { pty } = spawnPty(file, args, { cols: 80, rows: 24, cwd: '/', env: { PATH: process.env.PATH! }, encoding: null }, true);
      pty.onData(() => {});
      pty.onExit(done);
    });
    await run('/bin/sh', '-c', 'exit 0'); // what is opened once
    const before = open();
    for (let i = 0; i < 3; i++) {
      await Promise.all([run('/bin/sh', '-c', 'echo hello'), run('/bin/sh', '-c', 'exit 3'), run('/bin/sh', '-c', '(sleep 0.3 &) ; exit 0'), run('/bin/sh', '-c', 'kill -9 $$'), run('/does/not/exist')]);
    }
    await until('all closed', () => open() <= before);
    expect(open()).toBe(before);
  });

  // macOS lets no program end before its output was read
  it.runIf(process.platform === 'linux')('loses nothing of a program that ended while nobody was reading', async () => {
    const p = spawnPty('/bin/sh', ['-c', 'read x; i=0; while [ $i -lt 40 ]; do echo "line $i of what it had to say"; i=$((i+1)); done; echo the-end'], { cols: 80, rows: 24, cwd: '/', env: { PATH: process.env.PATH! }, encoding: null });
    let out = '';
    p.pty.onData(d => { out += Buffer.from(d as unknown as Uint8Array).toString(); });
    const ended = new Promise(done => { p.pty.onExit(done); });
    p.pty.pause();
    p.pty.write('\r');
    await ended;
    expect(out).toContain('line 0 of');
    expect(out).toContain('the-end');
  });

  it('says when the terminal is gone', async () => {
    const p = spawnPty('/bin/sh', ['-c', 'read x'], { cols: 80, rows: 24, cwd: '/', env: { PATH: process.env.PATH! }, encoding: null });
    const ended = new Promise(done => { p.pty.onExit(done); });
    let told = false;
    p.onClosed(() => { told = true; });
    expect(p.isOpen()).toBe(true);
    (p.pty as unknown as { _socket: { destroy(): void } })._socket.destroy();
    expect(p.isOpen()).toBe(false); // at once: the number of the descriptor is free
    await until('told', () => told);
    try { process.kill(p.pty.pid, 'SIGKILL'); } catch { /* on Linux it went with its terminal */ }
    await ended;
  });
});

/* ------------------------------------------------------------------ bridge */

class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: (Buffer | string)[] = [];
  pings = 0;
  terminated = false;
  paused = false;
  closedWith?: [number, string];
  hold = false; // keep what is sent in bufferedAmount
  send(d: Buffer | string): void {
    this.sent.push(d);
    if (this.hold) this.bufferedAmount += d.length;
  }
  ping(): void { this.pings++; }
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  terminate(): void { this.terminated = true; this.drop(); }
  close(code = 1005, why = ''): void { this.closedWith = [code, why]; this.drop(); }
  drop(): void { if (this.readyState !== 3) { this.readyState = 3; this.emit('close', 1006); } }
  get binary(): Buffer[] { return this.sent.filter((x): x is Buffer => typeof x !== 'string'); }
  get text(): unknown[] { return this.sent.filter((x): x is string => typeof x === 'string').map(x => JSON.parse(x) as unknown); }
  get bytes(): string { return Buffer.concat(this.binary).toString('utf8'); }
  say(m: unknown): void { this.emit('message', Buffer.from(typeof m === 'string' ? m : JSON.stringify(m)), false); }
  type(d: string | Buffer | ArrayBuffer | Buffer[]): void { this.emit('message', typeof d === 'string' ? Buffer.from(d) : d, true); }
}

class FakeHandle implements TermHandle {
  cols = 80;
  rows = 24;
  written: Buffer[] = [];
  resizes: [number, number][] = [];
  closed = 0;
  snaps = 0;
  snapText = 'SNAP';
  onSnapshot?: () => void | Promise<void>;
  data = new Set<(d: string | Uint8Array) => void>();
  exits = new Set<(c: number | null) => void>();
  async snapshot(): Promise<string> { this.snaps++; await this.onSnapshot?.(); return this.snapText; }
  onData(cb: (d: string | Uint8Array) => void): Unsub { this.data.add(cb); return () => this.data.delete(cb); }
  onExit(cb: (c: number | null) => void): Unsub { this.exits.add(cb); return () => this.exits.delete(cb); }
  write(d: string | Uint8Array): void { this.written.push(Buffer.from(d as string)); }
  resize(cols: number, rows: number): void { this.resizes.push([cols, rows]); this.cols = cols; this.rows = rows; }
  close(): void { this.closed++; }
  emit(d: string | Uint8Array): void { for (const cb of [...this.data]) cb(d); }
  exit(c: number | null): void { for (const cb of [...this.exits]) cb(c); }
}
class FlowHandle extends FakeHandle implements FlowTermHandle {
  paused = false;
  pauses = 0;
  inputBacklog = 0;
  sizes = new Set<(cols: number, rows: number) => void>();
  pause(): void { if (!this.paused) this.pauses++; this.paused = true; }
  resume(): void { this.paused = false; }
  onSize(cb: (cols: number, rows: number) => void): Unsub { this.sizes.add(cb); return () => this.sizes.delete(cb); }
  other(cols: number, rows: number): void { this.cols = cols; this.rows = rows; for (const cb of this.sizes) cb(cols, rows); }
}

describe('bridgeTerminal', () => {
  let ws: FakeWs, detach: Unsub | undefined;
  const bridge = (h: TermHandle | Promise<TermHandle>, o?: BridgeOptions): void => { detach = bridgeTerminal(ws as unknown as WebSocket, h, o); };
  beforeEach(() => { ws = new FakeWs(); });
  afterEach(() => { detach?.(); detach = undefined; });

  it('sends the snapshot first, then the size, then output in order', async () => {
    const h = new FakeHandle();
    h.onSnapshot = () => { h.emit('1'); h.emit(Buffer.from('2')); };
    bridge(h);
    await until('output', () => ws.bytes.includes('12'));
    h.emit('3');
    await until('more', () => ws.bytes.endsWith('3'));
    expect(ws.sent[0]).toEqual(Buffer.from('\x1bcSNAP'));
    expect(ws.sent[1]).toBe('{"t":"size","cols":80,"rows":24}');
    expect(ws.bytes).toBe('\x1bcSNAP123');
  });

  it('does not send output from before the snapshot, nor a second reset', async () => {
    const h = new FakeHandle();
    h.snapText = '\x1bcalready';
    const sub = h.onData.bind(h);
    h.onData = cb => { const u = sub(cb); cb('old'); return u; };
    bridge(h);
    await until('snapshot', () => ws.bytes);
    await sleep(30);
    expect(ws.bytes).toBe('\x1bcalready');
  });

  it('goes on when the clock of the machine is set back', async () => {
    const h = new FakeHandle();
    bridge(h);
    await until('snapshot', () => ws.bytes);
    h.emit('before');
    await until('before', () => ws.bytes.endsWith('before'));
    const real = Date.now, back = vi.spyOn(Date, 'now').mockImplementation(() => real() - 3_600_000);
    try {
      h.emit('after');
      const t = performance.now();
      while (!ws.bytes.endsWith('after') && performance.now() - t < 500) await sleep(5);
      expect(ws.bytes.endsWith('after')).toBe(true);
    } finally { back.mockRestore(); }
  });

  it('gathers output into about sixty frames a second, the first one at once', async () => {
    const calm = new FakeHandle();
    bridge(calm, { frameMs: 600 });
    await until('snapshot', () => ws.bytes);
    await sleep(620);
    const t = Date.now();
    calm.emit('first');
    await until('first', () => ws.bytes.endsWith('first'));
    expect(Date.now() - t).toBeLessThan(300);
    detach!();
    ws = new FakeWs();
    const h = new FakeHandle();
    bridge(h);
    await until('snapshot', () => ws.bytes);
    ws.sent = [];
    const end = Date.now() + 320;
    let n = 0;
    while (Date.now() < end) { for (let i = 0; i < 20; i++) { h.emit('x'); n++; } await sleep(1); }
    await until('all', () => ws.bytes.length === n);
    expect(ws.binary.length).toBeGreaterThan(2);
    expect(ws.binary.length).toBeLessThan(26);
  });

  it('keeps bytes intact, also unicode cut between two frames', async () => {
    const h = new FakeHandle();
    bridge(h, { frameBytes: 5 });
    const all = Buffer.from('a€🙂é'.repeat(20));
    await until('snapshot', () => ws.bytes);
    for (let i = 0; i < all.length; i += 3) h.emit(all.subarray(i, i + 3));
    await until('all', () => Buffer.concat(ws.binary).length === all.length + 6);
    expect(Buffer.concat(ws.binary).subarray(6).equals(all)).toBe(true);
    expect(Math.max(...ws.binary.slice(1).map(b => b.length))).toBe(5);
  });

  it('passes input through untouched', async () => {
    const h = new FakeHandle();
    bridge(h);
    const raw = Buffer.from([0, 3, 27, 91, 65, 255, 128, 13]);
    ws.type(raw);
    ws.type([Buffer.from('a'), Buffer.from('b')]);
    ws.type(new Uint8Array([1, 2]).buffer);
    ws.type('{"t":"resize","cols":10,"rows":10}'); // binary is input, whatever it looks like
    expect(h.written).toEqual([raw, Buffer.from('ab'), Buffer.from([1, 2]), Buffer.from('{"t":"resize","cols":10,"rows":10}')]);
    expect(h.resizes).toEqual([]);
  });

  it('resizes within limits and ignores nonsense', async () => {
    const h = new FakeHandle();
    bridge(h);
    await until('snapshot', () => ws.text.length);
    ws.say({ t: 'resize', cols: 100, rows: 50 });
    ws.say({ t: 'resize', cols: 1, rows: 1 });
    ws.say({ t: 'resize', cols: 1e9, rows: 1e9 });
    for (const bad of ['', 'x', 'null', '[]', '1', { t: 'resize' }, { t: 'resize', cols: '80', rows: 24 }, { t: 'resize', cols: null, rows: 24 }, { t: 'write', d: 'x' }, '{"t":"resize","cols":1e999,"rows":2}', ' '.repeat(9000)]) ws.say(bad);
    expect(h.resizes).toEqual([[100, 50], [20, 5], [400, 200]]);
    expect(h.written).toEqual([]);
    await until('size frame', () => (ws.text.at(-1) as { cols: number }).cols === 400);
  });

  it('tells the viewer about sizes others chose, in order with the output', async () => {
    const h = new FlowHandle();
    bridge(h);
    await until('snapshot', () => ws.text.length);
    h.emit('before');
    h.other(60, 20);
    h.emit('after');
    h.other(60, 20); // no news
    await until('after', () => ws.bytes.endsWith('after'));
    expect(ws.sent.slice(-3).map(String)).toEqual(['before', '{"t":"size","cols":60,"rows":20}', 'after']);
    await sleep(40);
    expect(ws.text).toHaveLength(2);
  });

  it('notices a size change on a handle that cannot report one', async () => {
    const h = new FakeHandle();
    bridge(h);
    await until('snapshot', () => ws.text.length);
    h.cols = 70;
    h.emit('x');
    await until('size', () => ws.text.length === 2);
    expect(ws.text[1]).toEqual({ t: 'size', cols: 70, rows: 24 });
  });

  it('reports the exit after the last output and keeps the socket open', async () => {
    const h = new FakeHandle();
    bridge(h, { frameBytes: 4 });
    await until('snapshot', () => ws.bytes);
    h.emit('some last output');
    h.exit(3);
    await until('exit', () => ws.text.some(m => (m as { t: string }).t === 'exit'));
    expect(ws.bytes).toBe('\x1bcSNAPsome last output');
    expect(ws.sent.at(-1)).toBe('{"t":"exit","code":3}');
    expect(ws.readyState).toBe(1);
    expect(h.closed).toBe(1);
    ws.type('ignored');
    ws.say({ t: 'resize', cols: 90, rows: 30 });
    expect(h.written).toEqual([]);
    ws.drop();
    expect(h.closed).toBe(1);
  });

  it('reports an exit that happened before the snapshot was ready', async () => {
    const h = new FakeHandle();
    h.onSnapshot = () => { h.emit('bye'); h.exit(null); };
    bridge(h);
    await until('exit', () => ws.text.length === 2);
    expect(ws.sent.map(String)).toEqual(['\x1bcSNAP', '{"t":"size","cols":80,"rows":24}', 'bye', '{"t":"exit","code":null}']);
  });

  it('only detaches when the socket closes', async () => {
    const h = new FakeHandle();
    bridge(h);
    await until('snapshot', () => ws.bytes);
    ws.drop();
    expect([h.closed, h.data.size, h.exits.size]).toEqual([1, 0, 0]);
    const n = ws.sent.length;
    h.emit('late');
    await sleep(30);
    expect(ws.sent.length).toBe(n);
    ws.emit('error', new Error('x')); // does not throw
  });

  it('pauses the handle while the socket is behind and resumes it after', async () => {
    const h = new FlowHandle();
    bridge(h, { wsHigh: 1000, pendingHigh: 2000, frameBytes: 1000 });
    await until('snapshot', () => ws.bytes);
    await sleep(30);
    ws.bufferedAmount = 5000;
    h.emit('a'.repeat(1500));
    await sleep(40);
    expect(h.paused).toBe(false); // a little is fine
    h.emit('b'.repeat(1500));
    expect(h.paused).toBe(true);
    const sent = ws.binary.length;
    await sleep(60);
    expect(ws.binary.length).toBe(sent);
    ws.bufferedAmount = 0;
    await until('resumed', () => !h.paused);
    await until('all sent', () => ws.bytes.length === 6 + 3000);
    expect(h.snaps).toBe(1);
    expect(h.pauses).toBe(1);
  });

  it('drops what a slow socket cannot take and repaints it later', async () => {
    const h = new FakeHandle(); // cannot be paused
    bridge(h, { wsHigh: 1000, pendingHigh: 2000, pendingMax: 10_000 });
    await until('snapshot', () => ws.bytes);
    await sleep(30);
    ws.bufferedAmount = 5000;
    for (let i = 0; i < 1000; i++) h.emit('z'.repeat(1000));
    await sleep(50);
    expect(ws.bytes).toBe('\x1bcSNAP');
    h.snapText = 'LATER';
    h.onSnapshot = () => h.emit('+live');
    ws.bufferedAmount = 0;
    await until('repainted', () => ws.bytes.endsWith('+live'));
    expect(ws.bytes).toBe('\x1bcSNAP\x1bcLATER+live');
    h.emit('more');
    await until('live again', () => ws.bytes.endsWith('more'));
  });

  it('asks for the snapshot before it lets the handle go on', async () => {
    const h = new FlowHandle();
    bridge(h, { wsHigh: 1000, pendingHigh: 2000, pendingMax: 10_000 });
    await until('snapshot', () => ws.bytes);
    await sleep(30);
    ws.bufferedAmount = 5000;
    for (let i = 0; i < 20; i++) h.emit('z'.repeat(1000)); // it was told to pause and went on regardless
    expect(h.paused).toBe(true);
    let asked = false;
    h.onSnapshot = () => { asked = true; h.snapText = 'NOW'; };
    h.resume = () => { h.paused = false; process.nextTick(() => { if (!asked) h.emit('part of the snapshot'); }); };
    ws.bufferedAmount = 0;
    await until('repainted', () => ws.bytes.endsWith('NOW'));
    await sleep(40);
    expect(ws.bytes).toBe('\x1bcSNAP\x1bcNOW');
  });

  it('does not hold a handle that still owes it the snapshot', async () => {
    const h = new FlowHandle();
    h.onSnapshot = async () => {
      for (let i = 0; i < 6; i++) h.emit('y'.repeat(1000));
      await until('not paused', () => !h.paused, 100);
    };
    bridge(h, { pendingHigh: 2000, pendingMax: 100_000, frameBytes: 1000 });
    await until('all', () => ws.bytes.length === 6 + 6000);
    expect(h.paused).toBe(false);
  });

  it('copes with a flood while the snapshot is being made', async () => {
    const h = new FakeHandle();
    let round = 0;
    h.onSnapshot = async () => { if (round++ < 2) for (let i = 0; i < 40; i++) h.emit('z'.repeat(1000)); await sleep(5); h.snapText = `S${round}`; };
    bridge(h, { pendingMax: 10_000, pendingHigh: 2000 });
    await until('settled', () => h.snaps === 3);
    await sleep(40);
    expect(ws.bytes.endsWith('\x1bcS3')).toBe(true);
    expect(ws.bytes).not.toContain('z');
  });

  it('sends a large snapshot in pieces, no faster than the socket takes them, and everything else behind it', async () => {
    const h = new FlowHandle();
    h.snapText = 'S'.repeat(300_000);
    h.onSnapshot = () => h.emit('live');
    ws.hold = true;
    bridge(h, { frameBytes: 10_000, wsHigh: 50_000, pendingHigh: 2000 });
    await until('the first piece', () => ws.binary.length > 0);
    expect(ws.binary[0]!.subarray(0, 3).toString()).toBe('\x1bcS');
    let most = 0;
    while (Buffer.concat(ws.binary).length < 300_000) {
      most = Math.max(most, ws.bufferedAmount);
      h.emit('z'.repeat(400));
      await sleep(4);
      ws.bufferedAmount = Math.max(0, ws.bufferedAmount - 20_000); // what the network took
    }
    expect(most).toBeLessThanOrEqual(60_000 + 100);
    expect(h.paused).toBe(true); // the program waits as well
    ws.hold = false;
    ws.bufferedAmount = 0;
    await until('all', () => !h.paused && ws.bytes.includes('live'));
    expect(Math.max(...ws.binary.map(b => b.length))).toBe(10_000);
    expect(ws.bytes.startsWith(`\x1bc${h.snapText}livezzz`)).toBe(true);
    const size = ws.sent.findIndex(x => typeof x === 'string');
    expect(Buffer.concat(ws.sent.slice(0, size) as Buffer[]).length).toBe(300_002); // the size is the one after the snapshot
    expect(h.snaps).toBe(1);
  });

  it('keeps a viewer whose link is slow, and not one that takes nothing', async () => {
    const h = new FakeHandle();
    h.snapText = 'S'.repeat(400_000);
    ws.hold = true;
    bridge(h, { pingMs: 40, wsHigh: 50_000, frameBytes: 10_000 });
    const drain = setInterval(() => { ws.bufferedAmount = Math.max(0, ws.bufferedAmount - 4000); }, 5); // pings wait in there, so no pong
    await sleep(300);
    expect(ws.terminated).toBe(false);
    clearInterval(drain);
    await until('given up', () => ws.terminated, 2000);
    expect(h.closed).toBe(1);

    ws = new FakeWs(); // nothing is waiting, and still no answer
    bridge(new FakeHandle(), { pingMs: 40 });
    await until('given up', () => ws.terminated, 2000);
  });

  it('limits how fast it feeds a browser', async () => {
    const h = new FlowHandle();
    bridge(h, { frameBytes: 1000, frameMs: 16, pendingHigh: 4000 });
    await until('snapshot', () => ws.bytes);
    ws.sent = [];
    const pump = setInterval(() => { while (!h.paused) h.emit('y'.repeat(500)); }, 1);
    await sleep(330);
    clearInterval(pump);
    const n = Buffer.concat(ws.binary).length;
    expect(n).toBeGreaterThan(5000);
    expect(n).toBeLessThan(25_000);
  });

  it('keeps input and the size that arrive while the handle is being opened', async () => {
    let open!: (h: TermHandle) => void;
    bridge(new Promise<TermHandle>(r => { open = r; }));
    ws.say({ t: 'resize', cols: 100, rows: 30 });
    ws.say({ t: 'resize', cols: 110, rows: 31 });
    ws.type('ls\r');
    const h = new FakeHandle();
    open(h);
    await until('snapshot', () => ws.bytes);
    expect(h.resizes).toEqual([[110, 31]]);
    expect(h.written.map(String)).toEqual(['ls\r']);
    expect(ws.text[0]).toEqual({ t: 'size', cols: 110, rows: 31 });
  });

  it('closes a handle that opens after the viewer left', async () => {
    let open!: (h: TermHandle) => void;
    bridge(new Promise<TermHandle>(r => { open = r; }));
    ws.drop();
    const h = new FakeHandle();
    open(h);
    await sleep(10);
    expect([h.closed, h.snaps]).toEqual([1, 0]);
  });

  it('says why a terminal could not be opened', async () => {
    bridge(Promise.reject(new Error('That shell is gone.')));
    await until('closed', () => ws.closedWith);
    expect(ws.text).toEqual([{ t: 'error', message: 'That shell is gone.' }]);
    expect(ws.closedWith![0]).toBe(1011);

    ws = new FakeWs();
    const h = new FakeHandle();
    h.snapshot = () => Promise.reject(new Error('no screen'));
    bridge(h);
    await until('closed', () => ws.closedWith);
    expect(ws.text).toEqual([{ t: 'error', message: 'no screen' }]);
    expect(h.closed).toBe(1);
  });

  it('survives a handle that throws', async () => {
    const h = new FakeHandle();
    h.write = () => { throw new Error('gone'); };
    h.resize = () => { throw new Error('gone'); };
    h.close = () => { throw new Error('gone'); };
    bridge(h);
    await until('snapshot', () => ws.bytes);
    ws.type('x');
    ws.say({ t: 'resize', cols: 90, rows: 30 });
    expect(() => ws.drop()).not.toThrow();
  });

  it('retries a repaint that fails later on', async () => {
    const h = new FakeHandle();
    bridge(h, { wsHigh: 1000, pendingMax: 5000, pendingHigh: 2000 });
    await until('snapshot', () => ws.bytes);
    let failures = 1;
    h.onSnapshot = () => { if (failures-- > 0) throw new Error('reconnecting'); h.snapText = 'BACK'; };
    h.emit('z'.repeat(6000));
    await until('repainted', () => ws.bytes.endsWith('\x1bcBACK'));
    expect(ws.readyState).toBe(1);
  });

  it('stops reading from the browser while the program does not take its input', async () => {
    const h = new FlowHandle();
    bridge(h, { inputHigh: 1000 });
    await until('snapshot', () => ws.bytes);
    h.inputBacklog = 5000;
    ws.type('x');
    expect(ws.paused).toBe(true);
    await sleep(80);
    expect(ws.paused).toBe(true);
    h.inputBacklog = 0;
    await until('reading', () => !ws.paused);
  });

  it('lets go of a viewer that stopped answering', async () => {
    const h = new FakeHandle();
    bridge(h, { pingMs: 20 });
    await until('ping', () => ws.pings === 1);
    ws.emit('pong');
    await until('second ping', () => ws.pings >= 2);
    ws.type('x'); // any message counts as a sign of life
    await until('terminated', () => ws.terminated);
    expect(h.closed).toBe(1);
  });
});

/* ---------------------------------------------------------- the whole way */

describe('a shell in a browser', () => {
  let dir: string, host: PtyHost, shells: ReturnType<typeof createShells>, wss: WebSocketServer, clients: WebSocket[];
  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'term-')));
    mkdirSync(join(dir, 'home'));
    host = new PtyHost({ dataDir: dir, env: { PATH: process.env.PATH, HOME: join(dir, 'home'), DECK_SHELL: '/bin/sh', LANG: 'en_US.UTF-8' } });
    expect(await host.start()).toBe('started');
    shells = createShells({ dataDir: dir, hostId: 'h' }, silentLog, { autoStart: false });
    await shells.start();
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wss.on('connection', (ws, req) => {
      const u = new URL(req.url!, 'http://x');
      bridgeTerminal(ws, shells.open(u.pathname.slice(1), Number(u.searchParams.get('cols')), Number(u.searchParams.get('rows'))));
    });
    await new Promise(r => { wss.once('listening', r); });
    clients = [];
  });
  afterEach(async () => {
    for (const c of clients) c.terminate();
    wss.close();
    shells.stop();
    for (const s of host.shells.values()) if (s.alive) { try { process.kill(s.pid, 'SIGKILL'); } catch { /* gone */ } }
    await until('shells to end', () => !host.liveCount());
    host.shutdown('test over');
    rmSync(dir, { recursive: true, force: true });
  });

  interface Browser { ws: WebSocket; term: Terminal; text(): string; messages: { t: string; [k: string]: unknown }[]; bytes: number }
  const browser = async (id: string, cols = 80, rows = 24): Promise<Browser> => {
    const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/${id}?cols=${cols}&rows=${rows}`);
    clients.push(ws);
    const { term } = make(cols, rows);
    const b: Browser = {
      ws, term, messages: [], bytes: 0,
      text: () => Array.from({ length: term.buffer.active.length }, (_, y) => term.buffer.active.getLine(y)!.translateToString(true)).join('\n'),
    };
    ws.on('message', (d, isBinary) => {
      const data = d as Buffer;
      if (isBinary) { term.write(data); b.bytes += data.length; return; }
      const m = JSON.parse(data.toString()) as Browser['messages'][number];
      b.messages.push(m);
      if (m.t === 'size') term.resize(m.cols as number, m.rows as number);
    });
    await new Promise((ok, fail) => { ws.once('open', ok); ws.once('error', fail); });
    await until('first paint', () => b.messages.length);
    return b;
  };
  const script = async (body: string): Promise<string> => (await shells.create({ cols: 80, rows: 24, command: ['/bin/sh', '-c', body] })).id;

  it('shows the same screen to everyone, whenever they join', async () => {
    const id = await script("printf 'h\\303\\251llo \\342\\202\\254\\r\\n\\033[31mred\\033[0m\\r\\n'; stty -echo; while read x; do echo \"<$x>\"; done");
    const a = await browser(id);
    await until('hello', () => a.text().includes('red'));
    a.ws.send(Buffer.from('one\r'));
    await until('one', () => a.text().includes('<one>'));
    const b = await browser(id);
    await until('the same screen', () => b.text() === a.text());
    b.ws.send(Buffer.from('zwölf\r'));
    await until('both', () => a.text().includes('<zwölf>') && b.text().includes('<zwölf>'));
    expect(b.text()).toBe(a.text());
    expect(a.term.buffer.active.getLine(1)!.getCell(0)!.getFgColor()).toBe(1);
  });

  it('tells everyone the size, and a closed tab only detaches', async () => {
    const id = await script("trap 'stty size' WINCH; echo up; while :; do sleep 0.02; done");
    const a = await browser(id, 100, 30);
    await until('up', () => a.text().includes('up'));
    const b = await browser(id, 50, 15);
    await until('told', () => a.messages.some(m => m.t === 'size' && m.cols === 50 && m.rows === 15));
    a.ws.send(JSON.stringify({ t: 'resize', cols: 90, rows: 28 }));
    await until('both', () => [a, b].every(x => x.messages.at(-1)?.cols === 90));
    await until('program', () => a.text().includes('28 90'));
    a.ws.close();
    b.ws.close();
    await until('detached', () => host.shells.get(id)!.viewers.size === 0);
    expect(shells.list().find(s => s.id === id)).toMatchObject({ alive: true });
  });

  it('gives a tab that reconnects the whole scrollback', async () => {
    const id = await script('i=0; while [ $i -lt 3000 ]; do echo "line $i"; i=$((i+1)); done; echo all done; cat');
    const a = await browser(id);
    await until('all', () => a.text().includes('all done'));
    a.ws.terminate();
    const b = await browser(id);
    await until('all', () => b.text().includes('all done'));
    expect(b.text()).toContain('line 0\n');
    await until('the same text', () => b.text() === a.text());
  });

  it('ends with an exit frame after the last output', async () => {
    const id = await script('read x; echo last; exit 4');
    const a = await browser(id);
    a.ws.send(Buffer.from('\r'));
    await until('exit', () => a.messages.some(m => m.t === 'exit'));
    expect(a.messages.at(-1)).toEqual({ t: 'exit', code: 4 });
    await until('last', () => a.text().includes('last'));
    const late = await browser(id);
    await until('exit', () => late.messages.some(m => m.t === 'exit'));
    await until('last, drawn', () => late.text().includes('last'));
  });

  it('refuses a shell that is not there', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}/nothere?cols=80&rows=24`);
    clients.push(ws);
    const got: string[] = [];
    ws.on('message', d => got.push(String(d)));
    const code = await new Promise<number>(r => { ws.once('close', r); });
    expect(got).toEqual(['{"t":"error","message":"That shell is gone."}']);
    expect(code).toBe(1011);
  });

  it('shows a colorful scrollback in one connection', async () => {
    const words = Array.from({ length: 37 }, (_, k) => `\\033[38;2;${200 + k};${100 + k};%dmword `).join('');
    const id = await script(`stty -echo; read x; i=0; while [ $i -lt 1300 ]; do printf '${words}\\033[0m\\n' ${'$((i%99+100)) '.repeat(37)}; i=$((i+1)); done; echo ALL-DO""NE; read x`);
    const h = await shells.open(id, 190, 40);
    let seen = '';
    h.onData(d => { seen = (seen + Buffer.from(d as Uint8Array).toString('latin1')).slice(-2000); });
    await h.snapshot();
    h.write('\r');
    await until('all', () => seen.includes('ALL-DONE'), 30_000);
    h.close();
    let connections = 0, received = 0;
    const screen = make(190, 40).term;
    const link = new TermLink({
      url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/${id}`, typeAhead: true,
      sink: { write: (d, _first, done) => { received += d.length; screen.write(d, done); }, size() {} },
      deps: {
        make: url => {
          connections++;
          const client = new WebSocket(url);
          clients.push(client);
          return client as unknown as globalThis.WebSocket;
        },
      },
    });
    link.resize(190, 40);
    link.start();
    await until('the end', () => screen.buffer.active.getLine(screen.buffer.active.baseY + screen.buffer.active.cursorY - 1)?.translateToString(true) === 'ALL-DONE', 15_000);
    await sleep(100);
    expect([connections, link.info.phase]).toEqual([1, 'live']);
    expect(received).toBeLessThanOrEqual(SNAPSHOT_BYTES + 100);
    expect(received).toBeGreaterThan(500_000);
    link.stop();
  }, 60_000);

  it('keeps up with a flood without piling it up, and Ctrl-C still works', async () => {
    const id = await script('trap "echo stopped; exit 0" INT; echo go; read x; while :; do echo "a line of output that is repeated for as long as nobody stops it"; done');
    const a = await browser(id);
    await until('go', () => a.text().includes('go'));
    a.ws.send(Buffer.from('\r'));
    await sleep(700);
    const rate = a.bytes;
    expect(rate).toBeGreaterThan(50_000);
    expect(rate).toBeLessThan(6_000_000); // about 4 MB/s
    a.ws.send(Buffer.from('\x03'));
    await until('stopped', () => a.messages.some(m => m.t === 'exit'));
    await until('drawn', () => a.text().includes('stopped'), 10_000).catch(e => { throw new Error(`${(e as Error).message}: ${JSON.stringify(a.text().slice(-300))} ${JSON.stringify(a.messages.slice(-3))}`); });
  });
});
