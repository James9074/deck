// What ptyd and the server both need around a terminal: a bridge from a terminal WebSocket to a terminal handle (a shell or an attached
// session), the bytes that repaint a headless terminal elsewhere, a guard that keeps whatever a program prints from freezing or filling
// the process that runs the terminal, and a way to start a PTY without what node-pty leaves behind. The wire format is in shared/types.ts.
//
// Contract with TermHandle: whatever it emits after snapshot() was called follows that snapshot. (A screen model that is fed and
// emitted to in the same breath, and serialized in a write callback, does this by itself.)

import { readSync, closeSync, fstatSync, readdirSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { isatty } from 'node:tty';
import { Script } from 'node:vm';
import type { IBuffer, IBufferCell, IBufferLine, Terminal } from '@xterm/headless';
import type { IPty, IPtyForkOptions } from 'node-pty';
import type { WebSocket } from 'ws';
import { asBefore } from './heap.ts';
import { SCROLLBACK, SNAPSHOT_BYTES, clampCols, clampRows } from './ptyd/protocol.ts';
import type { TermHandle, Unsub } from './services.ts';

const load = createRequire(import.meta.url);

/** What a handle may offer beyond TermHandle. bridgeTerminal uses each part that is there and copes without. */
export interface FlowTermHandle extends TermHandle {
  pause(): void; // stop emitting until resume(), without buffering on this side
  resume(): void;
  onSize(cb: (cols: number, rows: number) => void): Unsub; // someone else resized it
  readonly inputBacklog: number; // bytes written but not yet accepted by the program
}

export interface BridgeOptions {
  frameMs?: number; // about 60 frames a second
  frameBytes?: number; // most bytes per frame: about 4 MB/s, which a browser on a phone still parses in time
  wsHigh?: number; // bytes the socket may hold before sending stops
  pendingHigh?: number; // bytes waiting here before the handle is paused
  pendingMax?: number; // bytes waiting here before they are dropped and replaced with a snapshot
  inputHigh?: number;
  pingMs?: number;
}

const RESET = '\x1bc';
const OPEN = 1;

/**
 * Bridge until the socket closes, which detaches and nothing more. Call it synchronously on upgrade and pass a promise while the
 * handle is still being opened: input and resizes that arrive early are kept. Returns a function that detaches.
 */
export function bridgeTerminal(ws: WebSocket, source: TermHandle | Promise<TermHandle>, options: BridgeOptions = {}): Unsub {
  const o = {
    frameMs: 16, frameBytes: 64 * 1024, wsHigh: 128 * 1024, pendingHigh: 128 * 1024, pendingMax: 2 << 20, inputHigh: 1 << 20, pingMs: 25_000,
    ...options,
  };
  let handle: (TermHandle & Partial<FlowTermHandle>) | undefined;
  let closed = false;
  let queue: (Buffer | string)[] = []; // Buffer: output; string: a text frame, kept in order with the output around it
  let pending = 0;
  let timer: NodeJS.Timeout | undefined;
  let immediate: NodeJS.Immediate | undefined;
  let lastFlush = 0;
  let held = false; // the handle is paused
  let syncing = true; // no output until the snapshot is there
  let paint: Buffer | undefined; // what is left of a snapshot that is being sent
  let paintSize: string | undefined; // the size frame that follows it
  let overflow = false; // output was dropped, a new snapshot is due
  let exit: { code: number | null } | undefined;
  let exitSent = false;
  let lastSize = '';
  let early: Buffer[] = [], earlyBytes = 0;
  let earlySize: { cols: number; rows: number } | undefined;
  let inputTimer: NodeJS.Timeout | undefined;
  let sent = 0; // bytes given to the socket
  const unsubs: Unsub[] = [];

  const raw = (t: string): void => { if (ws.readyState === OPEN) { sent += Buffer.byteLength(t); ws.send(t); } };
  const text = (m: unknown): void => raw(JSON.stringify(m));
  const binary = (b: Buffer): void => {
    if (ws.readyState !== OPEN) return;
    sent += b.length;
    ws.send(b, { binary: true, compress: false }, () => { /* a failure closes the socket */ });
  };

  /* ---- output */

  const hold = (): void => { if (!held && handle?.pause) { held = true; handle.pause(); } };
  const release = (): void => { if (held) { held = false; handle?.resume?.(); } };

  const schedule = (): void => {
    if (closed || syncing || timer || immediate) return;
    const due = lastFlush + o.frameMs - performance.now(); // not the time of day, which may be set back
    if (due > 0) timer = setTimeout(flush, due);
    else immediate = setImmediate(flush); // the first bytes after a pause go out at once, with whatever arrives in this turn
  };

  const flush = (): void => {
    timer = undefined;
    immediate = undefined;
    if (closed || syncing) return;
    noteSize();
    if (ws.bufferedAmount > o.wsHigh) {
      if (pending > o.pendingHigh) hold();
      timer = setTimeout(flush, o.frameMs);
      return;
    }
    if (paint) { painting(); return; }
    if (overflow) { sync(); return; }
    let room = o.frameBytes;
    while (queue.length && room > 0) {
      const first = queue[0]!;
      if (typeof first === 'string') { queue.shift(); raw(first); continue; }
      const parts: Buffer[] = [];
      while (queue.length && room > 0 && typeof queue[0] !== 'string') {
        const b = queue[0] as Buffer;
        if (b.length <= room) { parts.push(b); queue.shift(); room -= b.length; } else { parts.push(b.subarray(0, room)); queue[0] = b.subarray(room); room = 0; }
      }
      const out = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      pending -= out.length;
      binary(out);
    }
    lastFlush = performance.now();
    if (pending < o.pendingHigh / 4) release(); else if (pending > o.pendingHigh) hold();
    if (queue.length) schedule(); else finish();
  };

  const output = (d: string | Uint8Array): void => {
    if (closed || overflow) return;
    const b = typeof d === 'string' ? Buffer.from(d, 'utf8') : Buffer.from(d.buffer, d.byteOffset, d.byteLength);
    if (!b.length) return;
    queue.push(b);
    pending += b.length;
    if (pending > o.pendingMax) drop(); else if (pending > o.pendingHigh && !syncing) hold(); // holding now would hold the snapshot too
    schedule();
  };

  /** Too much for this viewer, and the handle kept it coming. What it missed is in the next snapshot. */
  const drop = (): void => {
    overflow = true;
    queue = queue.filter(x => typeof x === 'string');
    pending = 0;
  };

  /**
   * A snapshot goes out in pieces, as fast as the socket takes them. A WebSocket message counts only once it is complete, so one that is
   * too large for a slow link to finish in time would be started over for ever, with every ping and every echo stuck behind it.
   */
  const painting = (): void => {
    while (paint && ws.bufferedAmount <= o.wsHigh) {
      binary(paint.subarray(0, o.frameBytes));
      paint = paint.length > o.frameBytes ? paint.subarray(o.frameBytes) : undefined;
      if (ws.readyState !== OPEN) break;
    }
    lastFlush = performance.now();
    if (paint) { timer = setTimeout(flush, o.frameMs); return; }
    if (paintSize) raw(paintSize);
    paintSize = undefined;
    if (queue.length || overflow) schedule(); else finish();
  };

  /** Repaint: a full snapshot, then whatever was emitted since it was asked for. */
  const sync = (): void => {
    const h = handle;
    if (!h) return;
    syncing = true;
    overflow = false;
    queue = queue.filter(x => typeof x === 'string');
    pending = 0;
    // In this order: a handle that resumes at once emits bytes that are part of the snapshot.
    const snap = new Promise<string>(r => { r(h.snapshot()); });
    release();
    snap.then(s => {
      if (closed) return;
      paint = Buffer.from(s.startsWith(RESET) ? s : RESET + s, 'utf8');
      const size = sizeNews();
      if (size) paintSize = JSON.stringify(size);
      syncing = false;
      painting();
    }, (e: unknown) => {
      if (closed) return;
      if (exit) { syncing = false; finish(); return; }
      if (lastSize === '') { fail(e); return; }
      timer = setTimeout(() => { timer = undefined; sync(); }, 500); // the handle is reconnecting
    });
  };

  const sizeNews = (): { t: 'size'; cols: number; rows: number } | undefined => {
    if (!handle || lastSize === `${handle.cols}x${handle.rows}`) return undefined;
    lastSize = `${handle.cols}x${handle.rows}`;
    return { t: 'size', cols: handle.cols, rows: handle.rows };
  };
  const noteSize = (): void => {
    const size = sizeNews();
    if (size) queue.push(JSON.stringify(size));
  };

  const finish = (): void => {
    if (!exit || exitSent || closed || syncing || paint || overflow || queue.length) return;
    exitSent = true;
    text({ t: 'exit', code: exit.code });
    letGo(); // the socket stays open: the last screen is still worth reading
  };

  /* ---- input */

  const input = (b: Buffer): void => {
    if (!handle) {
      if (earlyBytes + b.length <= o.inputHigh) { early.push(b); earlyBytes += b.length; }
      return;
    }
    if (exit) return;
    try { handle.write(b); } catch { return; }
    if ((handle.inputBacklog ?? 0) > o.inputHigh && !inputTimer) {
      ws.pause?.();
      inputTimer = setInterval(() => {
        if (handle && !closed && (handle.inputBacklog ?? 0) > o.inputHigh / 4) return;
        clearInterval(inputTimer);
        inputTimer = undefined;
        ws.resume?.();
      }, 50);
    }
  };

  const command = (s: string): void => {
    if (s.length > 4096) return;
    let m: unknown;
    try { m = JSON.parse(s); } catch { return; }
    const r = m as { t?: unknown; cols?: unknown; rows?: unknown } | null;
    if (!r || typeof r !== 'object' || r.t !== 'resize') return;
    if (typeof r.cols !== 'number' || typeof r.rows !== 'number' || !Number.isFinite(r.cols) || !Number.isFinite(r.rows)) return;
    const size = { cols: clampCols(r.cols), rows: clampRows(r.rows) };
    if (!handle) { earlySize = size; return; }
    if (exit) return;
    try { handle.resize(size.cols, size.rows); } catch { return; }
    if (!syncing) { noteSize(); schedule(); }
  };

  let heard = true;
  ws.on('message', (data, isBinary) => {
    heard = true;
    if (closed) return;
    const b = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    if (isBinary) input(b); else command(b.toString('utf8'));
  });
  ws.on('pong', () => { heard = true; });

  // A laptop that went to sleep leaves a socket that looks open. Without this its viewer would hold output back for a long time.
  // On a slow link a ping waits behind the output. As long as that gets through, the other end is there.
  let waiting = 0, through = 0;
  const ping = setInterval(() => {
    const moved = sent - ws.bufferedAmount;
    if (!heard && !(waiting > 0 && moved > through)) { ws.terminate(); return; }
    heard = false;
    through = moved;
    waiting = ws.bufferedAmount;
    try { if (ws.readyState === OPEN) ws.ping(); } catch { /* closing */ }
  }, o.pingMs);
  ping.unref();

  /* ---- end */

  const letGo = (): void => {
    for (const u of unsubs.splice(0)) u();
    const h = handle;
    handle = undefined;
    try { h?.close(); } catch { /* it is gone already */ }
  };
  const detach = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearImmediate(immediate);
    clearInterval(inputTimer);
    clearInterval(ping);
    queue = [];
    paint = undefined;
    early = [];
    letGo();
  };
  const fail = (e: unknown): void => {
    text({ t: 'error', message: (e instanceof Error && e.message ? e.message : 'The terminal could not be opened.').slice(0, 300) });
    detach();
    if (ws.readyState === OPEN) ws.close(1011, 'terminal failed');
  };
  ws.on('close', detach);
  ws.on('error', detach);

  const begin = (h: TermHandle & Partial<FlowTermHandle>): void => {
    if (closed) { h.close(); return; }
    handle = h;
    unsubs.push(h.onData(output));
    unsubs.push(h.onExit(code => { exit ??= { code }; if (!queue.length && !syncing && !paint && !overflow) finish(); else schedule(); }));
    if (h.onSize) unsubs.push(h.onSize(() => { if (lastSize !== '') { noteSize(); schedule(); } }));
    if (earlySize) h.resize(earlySize.cols, earlySize.rows);
    for (const b of early.splice(0)) input(b);
    sync();
  };
  if ('then' in source) source.then(begin, fail); else begin(source);
  return detach;
}

/* ---------------------------------------------------------------- repaint */

// What the published typings leave out. Used for things a snapshot would lose otherwise, and only when they are there.
interface RawCell {
  fg?: number; bg?: number; extended?: { urlId?: number };
  getUnderlineStyle?(): number; getUnderlineColor?(): number; isUnderlineColorRGB?(): boolean; isUnderlineColorPalette?(): boolean;
}
type Attrs = Pick<IBufferCell,
  'isBold' | 'isDim' | 'isItalic' | 'isUnderline' | 'isBlink' | 'isInverse' | 'isInvisible' | 'isStrikethrough' | 'isOverline'
  | 'isFgRGB' | 'isFgPalette' | 'getFgColor' | 'getFgColorMode' | 'isBgRGB' | 'isBgPalette' | 'getBgColor' | 'getBgColorMode'> & RawCell;
interface RawBuffer { scrollTop: number; scrollBottom: number; savedCurAttrData?: Attrs }
interface LinkData { id?: string; uri?: string }
interface Core {
  coreService?: { isCursorHidden?: boolean };
  coreMouseService?: { activeEncoding?: string };
  buffers?: { normal?: RawBuffer; alt?: RawBuffer };
  unicodeService?: { wcwidth(code: number): number };
  registerCsiHandler?(id: FunctionId, cb: (p: { params: Int32Array }) => boolean): unknown;
  _inputHandler?: {
    _curAttrData?: Attrs;
    _parser?: { precedingJoinState?: number };
    parse(data: string | Uint8Array, promiseResult?: boolean): void | Promise<boolean>;
    print(data: Uint32Array, start: number, end: number): void;
  };
  _oscLinkService?: { registerLink(d: LinkData): number; addLineToLink(id: number, y: number): void; getLinkData(id: number): LinkData | undefined };
}
interface FunctionId { prefix?: string; intermediates?: string; final: string }
const coreOf = (term: Terminal): Core | undefined => (term as unknown as { _core?: Core })._core;

const EXTENDED = 0x10000000;
const P256 = 0x2000000; // a color of the 256 color palette, as opposed to one of the 16 that a theme defines
const MAX_URI = 2083, MAX_LINK_ID = 250;
const MAX_CELL = 64; // UTF-16 units of one cell

const color = (base: 38 | 48, rgb: boolean, palette: boolean, mode: number, v: number): number[] =>
  rgb ? [base, 2, (v >> 16) & 255, (v >> 8) & 255, v & 255] : !palette ? [] : mode === P256 || v >= 16 ? [base, 5, v] : [v >= 8 ? base + 44 + v : base - 8 + v];
const foreground = (c: Attrs): number[] => color(38, c.isFgRGB(), c.isFgPalette(), c.getFgColorMode(), c.getFgColor());
const background = (c: Attrs): number[] => color(48, c.isBgRGB(), c.isBgPalette(), c.getBgColorMode(), c.getBgColor());

function sgr(c: Attrs): string {
  const p: (number | string)[] = [0];
  if (c.isBold()) p.push(1);
  if (c.isDim()) p.push(2);
  if (c.isItalic()) p.push(3);
  if (c.isUnderline()) {
    const style = c.getUnderlineStyle?.() ?? 1, line = c.getUnderlineColor?.() ?? -1;
    if (style) p.push(style > 1 && !c.extended?.urlId ? `4:${style}` : 4);
    if (style && line !== c.getFgColor()) {
      if (c.isUnderlineColorRGB?.()) p.push(`58:2::${(line >> 16) & 255}:${(line >> 8) & 255}:${line & 255}`);
      else if (c.isUnderlineColorPalette?.()) p.push(`58:5:${line}`);
    }
  }
  if (c.isBlink()) p.push(5);
  if (c.isInverse()) p.push(7);
  if (c.isInvisible()) p.push(8);
  if (c.isStrikethrough()) p.push(9);
  if (c.isOverline()) p.push(53);
  p.push(...foreground(c), ...background(c));
  return p.join(';');
}

/** The background alone: that is all an erased cell keeps. */
const eraseSgr = (c: Attrs): string => (c.isBgRGB() || c.isBgPalette() ? ['0', ...background(c)].join(';') : '0');

/** No more of one cell than anyone can read. */
function clip(chars: string, plain: boolean): string {
  if (plain) return String.fromCodePoint(chars.codePointAt(0)!);
  if (chars.length <= MAX_CELL) return chars;
  const last = chars.charCodeAt(MAX_CELL - 1);
  return chars.slice(0, last >= 0xd800 && last < 0xdc00 ? MAX_CELL - 1 : MAX_CELL);
}

/** Draws buffers onto a freshly reset screen of the same size. */
class Painter {
  private out: string[] = [];
  private pen = '0'; // '' when it is not known
  private lastFg = -1;
  private lastBg = -1;
  private lastSgr = '';
  private link = 0;
  private plain = false;
  private readonly cell: IBufferCell;
  private readonly cols: number;
  private readonly core: Core | undefined;

  constructor(term: Terminal, core: Core | undefined) {
    this.cols = term.cols;
    this.core = core;
    this.cell = term.buffer.active.getNullCell();
  }

  private set(code: string): void {
    if (code === this.pen) return;
    this.pen = code;
    this.out.push(`\x1b[${code}m`);
  }

  private style(c: IBufferCell & RawCell): string {
    if (this.plain) return '0';
    if (c.fg === undefined || c.bg === undefined || c.bg & EXTENDED) return sgr(c);
    if (c.fg === this.lastFg && c.bg === this.lastBg) return this.lastSgr;
    this.lastFg = c.fg;
    this.lastBg = c.bg;
    return (this.lastSgr = sgr(c));
  }
  private erased(c: IBufferCell): string { return this.plain ? '0' : eraseSgr(c); }

  private setLink(c: RawCell): void {
    const id = !this.plain && (c.bg ?? 0) & EXTENDED ? c.extended?.urlId ?? 0 : 0;
    if (id === this.link) return;
    this.link = id;
    const data = id ? this.core?._oscLinkService?.getLinkData(id) : undefined;
    this.out.push(data?.uri && data.uri.length <= MAX_URI ? `\x1b]8;${data.id ? `id=${data.id.slice(0, MAX_LINK_ID)}` : ''};${data.uri}\x1b\\` : '\x1b]8;;\x1b\\');
  }

  /**
   * The rows of a buffer from its end upwards, as many as fit into `room` bytes but not beyond `first`. The rows from `must` on are the
   * screen and always there: one that does not fit any more is drawn without its colors and links.
   */
  rows(b: IBuffer, first: number, must: number, room: number, scrollbackRoom: number): string {
    const least = plainRow(this.cols), out: string[] = [];
    for (let y = b.length - 1; y >= first; y--) {
      let s = this.row(b, y, y > first);
      let n = Buffer.byteLength(s);
      if (y >= must) {
        if (n > room - (y - must) * least) { s = this.row(b, y, y > first, true); n = Buffer.byteLength(s); }
      } else if ((scrollbackRoom -= n) < 0 || n > room) break;
      room -= n;
      out.push(s);
    }
    return out.reverse().join('');
  }

  /** One row, as text that needs nothing from the rows around it: the pen is reset at the start of every line. */
  private row(b: IBuffer, y: number, above: boolean, plain = false): string {
    const line = b.getLine(y), next = y + 1 < b.length ? b.getLine(y + 1) : undefined;
    const continued = above && !!line?.isWrapped, wraps = !!next?.isWrapped;
    this.out = [];
    this.plain = plain;
    this.pen = continued ? '' : '0';
    this.link = 0;
    if (line) this.cells(line, continued, wraps, wraps && (next?.getCell(0)?.getWidth() ?? 1) > 1);
    this.setLink({});
    if (next && !wraps) { this.set('0'); this.out.push('\r\n'); } // a line feed that scrolls paints the new row in the pen's background
    this.plain = false;
    return this.out.join('');
  }

  /**
   * `continued`: this row is the rest of the one before, so it must be reached by printing past the edge. The wrap may have painted it
   * in the pen's background, so nothing in it can be taken for blank. `wraps`: the next row is the rest of this one.
   */
  private cells(line: IBufferLine, continued: boolean, wraps: boolean, wideNext: boolean): void {
    for (let x = 0; x < this.cols;) {
      const c = line.getCell(x, this.cell)!;
      const chars = c.getChars();
      if (chars) {
        this.setLink(c as IBufferCell & RawCell);
        this.set(this.style(c));
        this.out.push(clip(chars, this.plain));
        x += Math.max(1, c.getWidth());
        continue;
      }
      const code = this.erased(c);
      let end = x + 1;
      while (end < this.cols) {
        const n = line.getCell(end, this.cell)!;
        if (n.getChars() || this.erased(n) !== code) break;
        end++;
      }
      const run = end - x, last = end === this.cols;
      this.setLink({});
      if (last && wraps) {
        if (!(wideNext && run === 1)) { this.set(code); this.out.push(' '.repeat(run)); } // without this the next row could not be a continuation
      } else if (x === 0 && continued) {
        this.set(code);
        this.out.push(' '); // the cursor is still past the edge of the row above
        end = 1;
      } else if (last) {
        if (code !== '0' || continued) { this.set(code); this.out.push('\x1b[K'); }
      } else {
        if (code !== '0' || continued) { this.set(code); this.out.push(`\x1b[${run}X`); }
        this.out.push(`\x1b[${run}C`);
      }
      x = end;
    }
  }

  /** What follows does not belong to a row. */
  begin(): void {
    this.out = [];
    this.pen = '';
    this.link = 0;
  }

  /** Scroll region, origin mode and cursor, which depend on each other. */
  place(b: IBuffer, rows: number, region: RawBuffer | undefined, origin: boolean): void {
    if (region && (region.scrollTop > 0 || region.scrollBottom < rows - 1)) this.out.push(`\x1b[${region.scrollTop + 1};${region.scrollBottom + 1}r`);
    if (origin) this.out.push('\x1b[?6h');
    const y = b.cursorY - (origin ? region?.scrollTop ?? 0 : 0) + 1;
    if (b.cursorX < this.cols) { this.out.push(`\x1b[${y};${b.cursorX + 1}H`); return; }
    // The last column has been printed and the next character will wrap. Only printing it again gets there.
    const line = b.getLine(b.baseY + b.cursorY);
    const x = (line?.getCell(this.cols - 1, this.cell)?.getWidth() ?? 1) === 0 ? this.cols - 2 : this.cols - 1;
    const c = line?.getCell(x, this.cell);
    this.out.push(`\x1b[${y};${x + 1}H`);
    if (c) { this.setLink(c as IBufferCell & RawCell); this.set(this.style(c)); this.out.push(clip(c.getChars() || ' ', false)); }
  }

  /** The pen for what is printed next, with the link it may be inside of. */
  leave(pen: Attrs | undefined): void {
    this.setLink(pen ?? {});
    this.set(pen ? sgr(pen) : '0');
  }

  alternate(): void {
    this.out.push('\x1b[?1049h'); // also saves the cursor and the pen for the way back, and fills the screen with the pen's background
    this.setLink({});
    this.set('0');
    this.out.push('\x1b[H\x1b[2J');
  }

  text(): string { return this.out.join(''); }
}

/** Bytes a row without colors cannot exceed. */
const plainRow = (cols: number): number => cols * 6 + 32;

export interface RepaintOptions {
  scrollback?: number; // lines
  scrollbackBytes?: number;
  /** For everything. Only a limit that does not even hold the bare text of the screen is exceeded. */
  maxBytes?: number;
  cursorStyle?: number;
}

/**
 * Everything needed to repaint a terminal of the same size from scratch: a reset, the scrollback, both screens, the pen, scroll region,
 * cursor and modes. Call it when the model has drawn all it was given (in a write callback).
 */
export function repaint(term: Terminal, o: RepaintOptions = {}): string {
  const core = coreOf(term);
  const { normal, active } = term.buffer, alt = active.type === 'alternate', m = term.modes;
  const p = new Painter(term, core);
  const top = Math.max(0, normal.length - term.rows), bare = term.rows * plainRow(term.cols);
  let room = (o.maxBytes ?? SNAPSHOT_BYTES) - 8192; // the rest is for what is not rows
  let front = '';
  if (alt) { // this is what people look at, so it goes first
    front = p.rows(active, 0, 0, room - bare, 0);
    room -= Buffer.byteLength(front);
  }
  const back = p.rows(normal, Math.max(0, top - (o.scrollback ?? SCROLLBACK)), top, room, o.scrollbackBytes ?? room);
  p.begin();
  p.place(normal, term.rows, core?.buffers?.normal, !alt && m.originMode);
  let body = back;
  if (alt) {
    p.leave(core?.buffers?.normal?.savedCurAttrData);
    p.alternate();
    body += p.text() + front;
    p.begin();
    p.place(active, term.rows, core?.buffers?.alt, m.originMode);
  }
  p.leave(core?._inputHandler?._curAttrData);
  body += p.text();
  // Modes that change how text is drawn come after the text.
  if (!m.wraparoundMode) body += '\x1b[?7l';
  if (m.insertMode) body += '\x1b[4h';
  if (m.applicationCursorKeysMode) body += '\x1b[?1h';
  if (m.applicationKeypadMode) body += '\x1b[?66h';
  if (m.bracketedPasteMode) body += '\x1b[?2004h';
  if (m.reverseWraparoundMode) body += '\x1b[?45h';
  if (m.sendFocusMode) body += '\x1b[?1004h';
  body += { none: '', x10: '\x1b[?9h', vt200: '\x1b[?1000h', drag: '\x1b[?1002h', any: '\x1b[?1003h' }[m.mouseTrackingMode] ?? '';
  const enc = core?.coreMouseService?.activeEncoding;
  if (enc === 'SGR') body += '\x1b[?1006h'; else if (enc === 'SGR_PIXELS') body += '\x1b[?1016h';
  if (o.cursorStyle) body += `\x1b[${o.cursorStyle} q`;
  return `${RESET}${body}${core?.coreService?.isCursorHidden ? '\x1b[?25l' : '\x1b[?25h'}`;
}

/* ------------------------------------------------------------------- guard */

// Counts that xterm takes as they come, as a number of loop rounds: CSI 2147483647 L keeps it busy for an hour and a half. Beyond the
// size of the screen they change nothing.
const COUNTED: FunctionId[] = [
  ...['@', 'L', 'M', 'P', 'S', 'T', 'X', 'I', 'Z'].map(final => ({ final })),
  { intermediates: ' ', final: '@' }, { intermediates: ' ', final: 'A' }, { intermediates: "'", final: '}' }, { intermediates: "'", final: '~' },
];
const MAX_REPEAT = 4000; // of CSI b, which repeats the character before it
const MAX_OSC = 4096; // of titles and colors; a long list of colors takes time that grows with its square
const MAX_MARKS = 16; // combining characters in one cell
const FIRST_MARK = 0x300;
const MAX_LINKS = 4096, MAX_LINK_CHARS = 1 << 20;
const SLICE_MS = 8, SLICE_MIN = 32, SLICE_MAX = 2048;

export interface GuardOptions {
  /** Drawing one slice took this long: it will not end. */
  hangMs?: number;
  /** The terminal hung or threw while it was drawing. It ignores everything from then on and must be replaced. */
  onBroken?(why: Error): void;
}

/**
 * Keeps a terminal from freezing its process, or filling it up, whatever it is given to draw. Call it once, before the first write.
 *
 * Drawing is cut into slices of a few milliseconds with the event loop in between, however much is written at once. The parts that
 * rely on the insides of xterm 5.5 are left out where those are not as expected.
 */
export function guardTerminal(term: Terminal, o: GuardOptions = {}): void {
  const core = coreOf(term);
  for (const id of [...COUNTED, { final: 'b' }]) {
    const most = (): number => (id.final === 'b' ? MAX_REPEAT : Math.max(term.cols, term.rows));
    if (core?.registerCsiHandler) {
      core.registerCsiHandler(id, p => { // the handler after this one gets the same object
        if (p.params[0]! > most()) p.params[0] = most();
        return false;
      });
    } else term.parser.registerCsiHandler(id, p => Number(p[0]) > most());
  }
  for (const n of [0, 1, 2, 4, 10, 11, 12, 104]) term.parser.registerOscHandler(n, s => s.length > MAX_OSC);
  boundLinks(term, core);
  if (core?._inputHandler && core.unicodeService) boundMarks(core._inputHandler, core.unicodeService);
  if (core?._inputHandler) sliceDrawing(core._inputHandler, o);
}

/** xterm remembers every link for as long as the line it was printed on is there, however often that line is overwritten. */
function boundLinks(term: Terminal, core: Core | undefined): void {
  const service = core?._oscLinkService;
  if (!service) { term.parser.registerOscHandler(8, () => true); return; }
  const byId = new Map<number, LinkData>(), byKey = new Map<string, number>();
  let next = 1, chars = 0;
  const keyOf = (d: LinkData): string => `${d.id ?? ''};${d.uri ?? ''}`;
  service.registerLink = d => {
    if (!d.uri || d.uri.length > MAX_URI || (d.id?.length ?? 0) > MAX_LINK_ID) return 0;
    const key = keyOf(d), known = byKey.get(key);
    if (known !== undefined) return known;
    byId.set(next, { ...d });
    byKey.set(key, next);
    chars += key.length;
    for (const [id, old] of byId) {
      if (byId.size <= MAX_LINKS && chars <= MAX_LINK_CHARS) break;
      byId.delete(id); // what is still on the screen stays there as plain text
      byKey.delete(keyOf(old));
      chars -= keyOf(old).length;
    }
    return next++;
  };
  service.addLineToLink = () => {};
  service.getLinkData = id => byId.get(id);
}

/** Without an end to it, one cell can hold megabytes. */
function boundMarks(input: NonNullable<Core['_inputHandler']>, unicode: NonNullable<Core['unicodeService']>): void {
  const print = input.print.bind(input);
  let marks = 0;
  input.print = (data, start, end) => {
    if (!input._parser?.precedingJoinState) marks = 0;
    let i = start;
    while (i < end && data[i]! < FIRST_MARK) i++;
    if (i > start) marks = 0;
    let to = i;
    for (; i < end; i++) {
      const code = data[i]!;
      if (code < FIRST_MARK || unicode.wcwidth(code) > 0) marks = 0;
      else if (++marks > MAX_MARKS) continue;
      data[to++] = code;
    }
    if (to > start) print(data, start, to);
  };
}

const SLOT = Symbol.for('deck.within');
const runSlot = new Script('globalThis[Symbol.for("deck.within")]()');

/** Run fn, and throw when it has not returned after that long. The only way to get out of a loop in someone else's code. */
function within(ms: number, fn: () => void): void {
  const g = globalThis as unknown as Record<symbol, unknown>, outer = g[SLOT];
  g[SLOT] = fn;
  try { runSlot.runInThisContext({ timeout: ms }); } finally { g[SLOT] = outer; }
}

/** Takes the place of xterm's parse(), which draws everything it gets in one go. */
function sliceDrawing(input: NonNullable<Core['_inputHandler']>, o: GuardOptions): void {
  const parse = input.parse.bind(input), hangMs = o.hangMs ?? 3000;
  let at = 0, step = 256, dead = false, more = false;
  const draw = (data: string | Uint8Array): void => {
    const start = performance.now();
    for (let t = start; at < data.length;) {
      const end = Math.min(data.length, at + step);
      parse(typeof data === 'string' ? data.slice(at, end) : data.subarray(at, end));
      at = end;
      const now = performance.now(), took = now - t;
      t = now;
      if (took > SLICE_MS) step = Math.max(SLICE_MIN, step >> 2); else if (took < 1 && step < SLICE_MAX) step *= 2;
      if (now - start > SLICE_MS && at < data.length) { more = true; return; }
    }
  };
  // A promise makes xterm's write buffer call again with the same data once it resolves, before anything that was written later.
  input.parse = data => {
    if (dead) return undefined;
    more = false;
    try { within(hangMs, () => draw(data)); } catch (e) {
      dead = true;
      setImmediate(() => o.onBroken?.(e as Error));
      return undefined;
    }
    if (more) return new Promise(r => { setImmediate(r, true); });
    at = 0;
    return undefined;
  };
}

/* --------------------------------------------------------------------- pty */

export interface PtyProcess {
  readonly pty: IPty;
  /**
   * False once the terminal has gone, after which nothing may touch its descriptor: the number may belong to another terminal by then.
   * On Linux that is when no process has the terminal open any more, which can be long before the process itself ends.
   */
  isOpen(): boolean;
  onClosed(cb: () => void): void;
}

/**
 * Start a program in a PTY. Three things node-pty 1.1 does not do:
 * - tell the terminal that input is UTF-8 whatever the encoding of its own events is; without, Backspace takes half a character;
 * - say that the terminal is gone before the process is;
 * - on macOS, close a second PTY it opens for every program, its copy of the program's side, and a kqueue. There are 511 PTYs for the
 *   whole machine. The kqueue is found by it being the only new one, so `sweepQueue` is for a process where nothing else makes any: no
 *   worker threads, no name lookups.
 */
export function spawnPty(file: string, args: string[], options: IPtyForkOptions, sweepQueue = false): PtyProcess {
  preparePty();
  const before = descriptors();
  let pty: IPty;
  try { pty = asBefore(() => (load('node-pty') as typeof import('node-pty')).spawn(file, args, options)); } catch (e) {
    for (const [fd] of before ? added(before) : []) if (isatty(fd)) shut(fd);
    throw e;
  }
  const left = before ? sweep(before, (pty as unknown as { fd?: number }).fd ?? -1, sweepQueue) : undefined;
  pty.onExit(() => {
    if (left?.side !== undefined) shut(left.side);
    if (left?.queue !== undefined) { try { if (isQueue(fstatSync(left.queue))) closeSync(left.queue); } catch { /* it is gone */ } }
  });
  const socket = (pty as unknown as { _socket?: Socket })._socket;
  let closed = false;
  socket?.once('close', () => { closed = true; });
  if (socket) lastWords(socket, (pty as unknown as { fd?: number }).fd);
  return { pty, isOpen: () => !closed && !socket?.destroyed, onClosed: cb => { socket?.once('close', cb); } };
}

/**
 * A program that ended while nobody was reading (the stream is held back for a slow viewer) has its last words still in the kernel.
 * node-pty waits 200 ms and destroys the stream with them. They are read first.
 */
function lastWords(socket: Socket, fd: number | undefined): void {
  const destroy = socket.destroy;
  if (fd === undefined || typeof destroy !== 'function') return;
  let done = false;
  socket.destroy = function (this: Socket, e?: Error) {
    if (!done && !socket.destroyed) {
      done = true;
      const left: Buffer[] = [];
      for (let n = 0; n < 2 << 20;) {
        const b = Buffer.allocUnsafe(65_536);
        let got = 0;
        try { got = readSync(fd, b, 0, b.length, null); } catch { /* EAGAIN: nothing more; EIO: its end */ }
        if (got <= 0) break;
        n += got;
        left.push(b.subarray(0, got));
      }
      const pending = socket.readableLength ? socket.read() as Buffer | string | null : null; // read before, and held back here
      if (pending) socket.emit('data', pending);
      if (left.length) { const d = Buffer.concat(left); socket.emit('data', socket.readableEncoding ? d.toString(socket.readableEncoding) : d); }
    }
    return destroy.call(this, e);
  };
}

let prepared = false;
/** Load node-pty. spawnPty does it when it is needed; by then a process that outlives its release may not find it any more. */
export function preparePty(): void {
  if (prepared) return;
  load('node-pty');
  prepared = true;
  try {
    const native = (load('node-pty/lib/utils') as { loadNativeModule(n: string): { module: { fork: (...a: unknown[]) => unknown } } }).loadNativeModule('pty').module;
    const fork = native.fork;
    native.fork = (...a) => { if (typeof a[8] === 'boolean') a[8] = true; return fork(...a); }; // a[8] is for IUTF8
  } catch { /* node-pty changed inside */ }
}

const shut = (fd: number): void => { try { closeSync(fd); } catch { /* it is gone */ } };
const major = (s: Stats): number => s.rdev >>> 24;
const minor = (s: Stats): number => s.rdev & 0xffffff;
const isQueue = (s: Stats): boolean => s.isFIFO() && s.ino === 0 && s.dev === 0 && s.nlink === 0; // a real pipe has an inode

/** What this process has open, where node-pty leaves something behind. */
function descriptors(): Map<number, Stats> | undefined {
  if (process.platform !== 'darwin') return undefined;
  const out = new Map<number, Stats>();
  try {
    for (const name of readdirSync('/dev/fd')) { try { out.set(Number(name), fstatSync(Number(name))); } catch { /* the listing itself, or a revoked terminal */ } }
  } catch { return undefined; }
  return out;
}
const added = (before: Map<number, Stats>): [number, Stats][] => [...descriptors() ?? []].filter(([fd]) => !before.has(fd));

/** Close the PTY nobody uses, and say what is left to close when the program has ended. */
function sweep(before: Map<number, Stats>, master: number, sweepQueue: boolean): { side?: number; queue?: number } {
  let own: Stats;
  try { own = fstatSync(master); } catch { return {}; }
  const left: { side?: number; queue?: number } = {};
  for (const [fd, s] of added(before)) {
    if (fd === master || !s.isCharacterDevice()) continue;
    if (major(s) === major(own)) shut(fd); else if (minor(s) === minor(own) && isatty(fd)) left.side = fd;
  }
  // The thread that waits for the program makes it, at any moment now.
  for (let i = 0; sweepQueue && i < 20; i++) {
    const queues = added(before).filter(([, s]) => isQueue(s));
    if (queues.length === 1) left.queue = queues[0]![0];
    if (queues.length) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  }
  return left;
}
