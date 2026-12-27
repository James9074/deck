// JSONL files that grow: forward reading, backward reading, and following with fs.watch and a slow poll behind it.
//
// Long lines are cut down while they are read. The base64 of an image never becomes a string, a 30 MB line needs no 30 MB buffer, and
// what is left parses as ordinary JSON. Everything goes through a few shared buffers, one slice at a time, so that a big file
// neither blocks the event loop nor holds up the others.

import { watch, type FSWatcher, type Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { FileMark, FollowOptions, Follower, ReadOptions, ReadResult, Rec, RecordLine, TailHelpers } from './transcript.ts';

export const CHUNK = 1 << 20;
const BACK_CHUNK = 512 * 1024;
const LINE_SOFT = 24 * 1024; // longer lines are cut down
const STRING_KEEP = 128 * 1024; // of one long string
const BASE64_MIN = 4 * 1024; // a string this long that looks like base64, under one of these names, is data
const BASE64_KEEP = 1024; // enough for the size of an image
const BASE64_KEYS = new Set(['data', 'base64', 'signature', 'encrypted_content']); // a hex dump a command printed is under none of them
const LINE_KEEP = 4 << 20; // after this much of one line, strings are kept short
const LINE_MAX = 24 << 20; // more than this left after cutting: not a record worth having
const HEAD = 512; // bytes shown to `want`

/* ----------------------------------------------------- cutting long lines */

const B64 = new Uint8Array(256);
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=-_') B64[c.charCodeAt(0)] = 1;

const QUOTE = 0x22, BACKSLASH = 0x5c, COLON = 0x3a, SPACE = 0x20;
const KEY_MAX = 20;
const isHex = (c: number | undefined): boolean => c !== undefined && ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102));

/** Copies one JSON text, shortening strings. A shortened string ends in the escaped form of `\u0000~<full length>`. */
export class Compactor {
  private out = Buffer.allocUnsafe(64 * 1024);
  private n = 0;
  private inString = false;
  private len = 0; // bytes of the current string so far, in the file
  private dropping = false;
  private b64: boolean | undefined;
  private slashes = 0; // unbroken run of backslashes at the end of what was seen of the current string
  private short = ''; // the current or the last string, while it could be the name of a field
  private colon = false; // the last byte between strings was a colon
  private named = false; // the current string belongs to a name under which data is kept
  cut = false;
  overflow = false;

  constructor(private readonly stringKeep = STRING_KEEP) {}

  private put(b: Buffer, from: number, to: number): void {
    const need = this.n + to - from;
    if (need > LINE_MAX) { this.overflow = true; return; }
    if (need > this.out.length) {
      const bigger = Buffer.allocUnsafe(Math.max(need, this.out.length * 2));
      this.out.copy(bigger, 0, 0, this.n);
      this.out = bigger;
    }
    b.copy(this.out, this.n, from, to);
    this.n = need;
  }

  /** The next bytes of the line. `b` must end where the line (or the slice of it) ends. */
  push(b: Buffer): void {
    let i = 0, run = 0; // b[run..i) is kept and not copied yet
    const end = b.length;
    while (i < end && !this.overflow) {
      if (!this.inString) {
        const q = b.indexOf(QUOTE, i), until = q < 0 ? end : q;
        for (let k = until - 1; k >= i; k--) if (b[k] !== SPACE) { this.colon = b[k] === COLON; break; }
        if (q < 0) break;
        this.named = this.colon && BASE64_KEYS.has(this.short);
        this.inString = true; this.len = 0; this.dropping = false; this.b64 = undefined; this.slashes = 0; this.short = ''; this.colon = false;
        i = q + 1;
        continue;
      }
      let q = i;
      for (;;) {
        q = b.indexOf(QUOTE, q);
        if (q < 0) break;
        let k = q - 1, odd = 0;
        while (k >= i && b[k] === BACKSLASH) { k--; odd ^= 1; }
        if (k < i) odd ^= this.slashes & 1;
        if (!odd) break;
        q++;
      }
      const stop = q < 0 ? end : q;
      if (!this.dropping) {
        const keep = this.keepOf(b, i, stop);
        if (keep < stop) {
          this.put(b, run, keep);
          this.dropping = true; this.cut = true;
        }
      }
      if (this.len + stop - i <= KEY_MAX) this.short += b.toString('latin1', i, stop); else this.short = '';
      this.len += stop - i;
      if (q < 0) {
        let k = end - 1, count = 0;
        while (k >= i && b[k] === BACKSLASH) { k--; count++; }
        this.slashes = k < i ? this.slashes + count : count;
        if (this.dropping) run = end;
        i = end;
        break;
      }
      if (this.dropping) {
        const mark = Buffer.from(`\\u0000~${this.len}`, 'latin1');
        this.put(mark, 0, mark.length);
        run = q;
      }
      this.inString = false; this.dropping = false;
      i = q + 1;
    }
    if (run < end && !this.dropping) this.put(b, run, end);
  }

  /** How far to keep the string that continues at b[i..stop). */
  private keepOf(b: Buffer, i: number, stop: number): number {
    const total = this.len + stop - i;
    if (total < BASE64_MIN) return stop;
    if (!this.named) this.b64 = false;
    if (this.b64 === undefined) {
      const sample = Math.min(stop, i + 1024);
      let k = i;
      while (k < sample && B64[b[k]!] === 1) k++;
      this.b64 = k === sample;
    }
    const cap = this.b64 ? BASE64_KEEP : this.n > LINE_KEEP ? 1024 : this.stringKeep;
    if (total <= cap) return stop;
    let at = Math.max(i, i + cap - this.len);
    if (at >= stop) return stop;
    // Forward to the end of an escape sequence or of a character.
    let k = at - 1, odd = 0;
    while (k >= i && b[k] === BACKSLASH) { k--; odd ^= 1; }
    if (k < i) odd ^= this.slashes & 1;
    if (odd) at += b[at] === 0x75 ? 5 : 1; // after a backslash: \n or \u0000
    else for (let back = 2; back <= 5 && at - back >= i; back++) {
      if (b[at - back] !== BACKSLASH || b[at - back + 1] !== 0x75) continue;
      let all = true;
      for (let h = at - back + 2; h < at; h++) if (!isHex(b[h])) all = false;
      if (all) { at += 6 - back; break; }
    }
    while (at < stop && (b[at]! & 0xc0) === 0x80) at++;
    return Math.min(at, stop);
  }

  text(): string { return this.out.toString('utf8', 0, this.n); }
}

/* --------------------------------------------------------- splitting lines */

/** Lines of a byte stream. Holds at most one unfinished line, cut down when it is long. */
export class LineSplitter {
  /** Offset of the first byte of the unfinished line. */
  lineStart: number;
  private at: number; // offset of the next byte to arrive
  private parts: Buffer[] = [];
  private held = 0;
  private head = '';
  private compact: Compactor | undefined;
  private skip: boolean | undefined; // undefined: not decided yet
  private tried = -1; // where `rest` looked last

  constructor(offset: number, private readonly want: ((head: string) => boolean) | undefined, private readonly onLine: (r: RecordLine) => void | false, private readonly file: string, private readonly keep?: number) {
    this.lineStart = offset;
    this.at = offset;
  }

  /** False when the receiver asked to stop. The rest of the chunk is then not looked at. */
  push(chunk: Buffer): boolean {
    let i = 0;
    while (i < chunk.length) {
      const nl = chunk.indexOf(0x0a, i);
      const end = nl < 0 ? chunk.length : nl;
      if (end > i) this.take(chunk.subarray(i, end), nl >= 0);
      this.at += end - i;
      if (nl < 0) return true;
      const go = this.finish();
      this.at += 1;
      this.lineStart = this.at;
      i = nl + 1;
      if (!go) return false;
    }
    return true;
  }

  private take(b: Buffer, last: boolean): void {
    if (this.skip === undefined) {
      if (this.head.length < HEAD) this.head += b.toString('latin1', 0, Math.min(b.length, HEAD - this.head.length));
      if (this.head.length >= HEAD || last) this.skip = this.want ? !this.want(this.head) : false;
    }
    if (this.skip) { this.parts.length = 0; this.held = 0; return; }
    if (this.compact) { this.compact.push(b); return; }
    this.held += b.length;
    if (this.held > LINE_SOFT) {
      this.compact = new Compactor(this.keep);
      for (const p of this.parts) this.compact.push(p);
      this.compact.push(b);
      this.parts.length = 0;
    } else this.parts.push(last ? b : Buffer.from(b)); // the chunk buffer is used again
  }

  private finish(): boolean {
    this.skip ??= this.want && this.head ? !this.want(this.head) : false; // a short line whose end came in another slice
    const { skip, compact, parts, held } = this;
    const offset = this.lineStart, length = this.at - offset;
    this.skip = undefined; this.compact = undefined; this.head = '';
    this.parts = []; this.held = 0;
    if (skip || (!compact && held === 0)) return true;
    if (compact?.overflow) return true;
    let text = textOf(compact, parts, held);
    if (text.charCodeAt(text.length - 1) === 13) text = text.slice(0, -1);
    const rec = parseLine(text);
    if (!rec) return true;
    return this.onLine({ file: this.file, offset, length, rec, cut: compact?.cut ?? false }) !== false;
  }

  /** The last line, which nothing ended, when it is a whole record: whoever wrote it ended before the line did. */
  rest(): boolean {
    if (this.tried === this.at || this.skip || this.compact?.overflow || (!this.compact && this.held === 0)) return true;
    this.tried = this.at;
    const text = textOf(this.compact, this.parts, this.held);
    if (!text.endsWith('}')) return true;
    try { JSON.parse(text); } catch { return true; }
    const go = this.finish();
    this.lineStart = this.at;
    return go;
  }

  /** Bytes given so far, finished or not. */
  get position(): number { return this.at; }
}

const textOf = (compact: Compactor | undefined, parts: Buffer[], held: number): string => (compact ? compact.text() : parts.length === 1 ? parts[0]!.toString('utf8') : Buffer.concat(parts, held).toString('utf8'));

function parseLine(text: string): Rec | null {
  let t = text;
  if (t.charCodeAt(0) !== 0x7b) {
    let i = 0;
    while (i < t.length && (t.charCodeAt(i) <= 32 || t.charCodeAt(i) === 0xfeff)) i++; // blank lines, a BOM, NULs left by a crash
    t = t.slice(i);
    if (t.charCodeAt(0) !== 0x7b) return null;
  }
  try { return asRec(JSON.parse(t)); } catch { /* below */ }
  // A write cut off by a crash, with the next record on the same line.
  const again = t.lastIndexOf('{"parentUuid"');
  if (again > 0) try { return asRec(JSON.parse(t.slice(again))); } catch { /* give up */ }
  return null;
}
const asRec = (v: unknown): Rec | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);

/* ----------------------------------------------------------------- buffers */

// Two lanes. A page someone waits for, or a live change, goes first. Catching up in the background stands still while those are being
// read, which is never for long, and uses a third of the buffers otherwise.
const SLOTS = 6, BACKGROUND_SLOTS = 2, BACKGROUND_CHUNK = 256 * 1024;
const QUIET_FOR = 15, PATIENCE = 250; // ms
const free: Buffer[] = [];
let busy = 0, background = 0, lastFront = 0;
const queue: (() => void)[] = [], later: { at: number; go: () => void }[] = [];
let retry: NodeJS.Timeout | undefined;
function next(): void {
  while (busy < SLOTS && queue.length) { busy++; queue.shift()!(); }
  while (busy < SLOTS && background < BACKGROUND_SLOTS && later.length) {
    const now = Date.now();
    if ((busy > background || now - lastFront < QUIET_FOR) && now - later[0]!.at < PATIENCE) {
      retry ??= setTimeout(() => { retry = undefined; next(); }, 8);
      return;
    }
    busy++; background++;
    later.shift()!.go();
  }
}
/** Runs with one of a few shared buffers. `fn` must not keep it. */
async function withBuffer<T>(fn: (b: Buffer) => Promise<T>, low = false): Promise<T> {
  if (!low) lastFront = Date.now();
  await new Promise<void>(go => { if (low) later.push({ at: Date.now(), go }); else queue.push(go); next(); });
  const b = free.pop() ?? Buffer.allocUnsafeSlow(CHUNK);
  try { return await fn(b); } finally {
    free.push(b);
    busy--;
    if (low) background--; else lastFront = Date.now();
    next();
  }
}

async function readInto(fh: FileHandle, b: Buffer, offset: number, length: number): Promise<Buffer> {
  let n = 0;
  while (n < length) {
    const { bytesRead } = await fh.read(b, n, length - n, offset + n);
    if (bytesRead === 0) break;
    n += bytesRead;
  }
  return b.subarray(0, n);
}

/* ------------------------------------------------------------------- marks */

const FINGERPRINT = 1024; // bytes before a place. Records of one session end alike, so it has to reach back to the id of the last one

async function bytesBefore(fh: FileHandle, at: number): Promise<Buffer> {
  const n = Math.min(FINGERPRINT, at);
  return readInto(fh, Buffer.allocUnsafeSlow(n), at - n, n);
}
/** What the file is now, up to `at` or to its end. */
export async function markOf(file: string, at?: number): Promise<FileMark | undefined> {
  try {
    const fh = await fsp.open(file, 'r');
    try { const st = await fh.stat(), end = Math.min(at ?? st.size, st.size); return { ino: st.ino, at: end, bytes: await bytesBefore(fh, end) }; } finally { await fh.close(); }
  } catch { return undefined; }
}
/** Whether the file still begins as it did when the mark was made, as far as that can be told cheaply. */
export async function sameFile(file: string, mark: FileMark): Promise<boolean> {
  const now = await markOf(file, mark.at);
  return now !== undefined && now.ino === mark.ino && now.at === mark.at && now.bytes.equals(mark.bytes);
}

/* ----------------------------------------------------------------- forward */

export async function readRecords(file: string, o: ReadOptions): Promise<ReadResult> {
  let fh: FileHandle;
  try { fh = await fsp.open(file, 'r'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { end: 0, size: 0, stopped: false };
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { end: 0, size: 0, stopped: false };
    const r = await readFrom(fh, file, o.from ?? 0, Math.min(o.to ?? st.size, st.size), o, true);
    return { ...r, size: st.size, ...(o.mark ? { mark: { ino: st.ino, at: r.end, bytes: await bytesBefore(fh, r.end) } } : {}) };
  } finally { await fh.close(); }
}

async function readFrom(fh: FileHandle, file: string, from: number, to: number, o: Pick<ReadOptions, 'want' | 'onRecord' | 'signal' | 'keep' | 'background'>, rest = false): Promise<{ end: number; stopped: boolean }> {
  const s = new LineSplitter(from, o.want, o.onRecord, file, o.keep);
  let at = from;
  while (at < to) {
    if (o.signal?.aborted) return { end: s.lineStart, stopped: true };
    const more = await withBuffer(async buf => {
      const b = await readInto(fh, buf, at, Math.min(o.background ? BACKGROUND_CHUNK : CHUNK, to - at));
      at += b.length;
      return b.length === 0 ? null : s.push(b);
    }, o.background);
    if (more === null) break;
    if (!more) return { end: s.lineStart, stopped: true };
  }
  const go = !rest || s.lineStart === s.position || (await fh.stat()).size !== at || s.rest();
  return { end: s.lineStart, stopped: !go };
}

/* ---------------------------------------------------------------- backward */

export interface BackLine { offset: number; length: number; head: string /* up to 512 bytes */ }
const BACK_HEAD = 512;

/**
 * Complete lines before `end`, last one first, without parsing. `visit` returns false to stop. A line that is not ended by a line
 * feed (the last one of a file being written) is passed over.
 */
export async function scanBack(fh: FileHandle, end: number, visit: (l: BackLine) => boolean): Promise<void> {
  let at = end; // everything from here on was looked at
  let lineEnd = -1; // offset of the line feed that ends the line whose start is looked for; -1: none seen yet
  let after = Buffer.alloc(0); // first bytes of the block behind this one
  while (at > 0) {
    const from = Math.max(0, at - BACK_CHUNK);
    const go = await withBuffer(async buf => {
      const b = await readInto(fh, buf, from, at - from);
      if (b.length < at - from) return false; // the file shrank
      const headAt = (i: number): string => {
        const own = b.toString('latin1', i, Math.min(b.length, i + BACK_HEAD));
        return own.length < BACK_HEAD && after.length ? own + after.toString('latin1', 0, BACK_HEAD - own.length) : own;
      };
      let i = b.length;
      while (i > 0) {
        const nl = b.lastIndexOf(0x0a, i - 1);
        if (nl < 0) break;
        if (lineEnd >= 0) {
          const start = from + nl + 1, length = lineEnd - start;
          if (length > 0 && !visit({ offset: start, length, head: headAt(nl + 1).slice(0, length) })) return false;
        }
        lineEnd = from + nl;
        i = nl;
      }
      if (from === 0 && lineEnd > 0) visit({ offset: 0, length: lineEnd, head: headAt(0).slice(0, lineEnd) });
      after = Buffer.from(b.subarray(0, Math.min(b.length, BACK_HEAD)));
      return true;
    });
    if (!go) return;
    at = from;
  }
}

/** Start of the first line at or after `offset`. */
export async function lineStartAfter(fh: FileHandle, offset: number, end: number): Promise<number> {
  if (offset <= 0) return 0;
  let at = offset - 1;
  while (at < end) {
    const hit = await withBuffer(async buf => {
      const b = await readInto(fh, buf, at, Math.min(CHUNK, end - at));
      if (b.length === 0) return end;
      const nl = b.indexOf(0x0a);
      at += nl < 0 ? b.length : nl + 1;
      return nl < 0 ? -1 : at;
    });
    if (hit >= 0) return hit;
  }
  return end;
}

const DEFAULT_MAX = 32 << 20;

export async function lastRecords(file: string, lines: number, o: { want?: (head: string) => boolean; maxBytes?: number } = {}): Promise<RecordLine[]> {
  let fh: FileHandle;
  try { fh = await fsp.open(file, 'r'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  try {
    const { size } = await fh.stat();
    const floor = Math.max(0, size - (o.maxBytes ?? DEFAULT_MAX));
    let start = size, n = 0;
    await scanBack(fh, size, l => {
      if (l.offset < floor && n > 0) return false;
      if (o.want && !o.want(l.head.slice(0, HEAD))) return true;
      start = l.offset;
      return ++n < lines;
    });
    const out: RecordLine[] = [];
    await readFrom(fh, file, start, size, { want: o.want, onRecord: r => { out.push(r); } });
    return out;
  } finally { await fh.close(); }
}

export async function firstRecords(file: string, lines: number, o: { want?: (head: string) => boolean; maxBytes?: number } = {}): Promise<RecordLine[]> {
  const out: RecordLine[] = [];
  await readRecords(file, { to: o.maxBytes ?? DEFAULT_MAX, want: o.want, onRecord: r => { out.push(r); return out.length >= lines ? false : undefined; } });
  return out;
}

/* --------------------------------------------------------------- following */

const COALESCE_MS = 25;
const REST_MS = 3000; // quiet for this long, a last line without its end may be all there is
const MAX_WATCHERS = 1000;
const TICK_MS = 500;
/** Poll behind the watcher: quick while a file is warm, rare when it has been quiet. */
const pollEvery = (quietMs: number, watched: boolean): number => (quietMs < 20_000 ? 1000 : quietMs < 600_000 ? (watched ? 4000 : 1500) : watched ? 12_000 : 4000);

const followers = new Set<FollowerImpl>();
let ticker: NodeJS.Timeout | undefined;
let watchers = 0;
function tick(): void { const now = Date.now(); for (const f of followers) f.tick(now); }

class FollowerImpl implements Follower {
  private splitter: LineSplitter;
  private batch: RecordLine[] = [];
  private ino = -1;
  private mtimeMs = -1;
  private tailBytes: Buffer | undefined; // the bytes before splitter.position, to notice a file rewritten in place
  private watcher: FSWatcher | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  private lastLook = 0;
  private lastGrowth = Date.now();
  private nextPoll = 0;
  private stopped = false;
  private exists = false;
  private caughtUp = false;
  private waiters: (() => void)[] = [];

  constructor(readonly file: string, private readonly o: FollowOptions) {
    this.splitter = this.fresh(o.from ?? 0);
    if (o.mark && o.mark.at === (o.from ?? 0)) { this.ino = o.mark.ino; this.tailBytes = o.mark.bytes; this.exists = true; }
    followers.add(this);
    ticker ??= setInterval(tick, TICK_MS).unref();
    this.poke();
  }

  private fresh(from: number): LineSplitter { return new LineSplitter(from, this.o.want, r => { this.batch.push(r); }, this.file); }

  get position(): number { return this.splitter.lineStart; }

  tick(now: number): void {
    if (now < this.nextPoll) return;
    this.nextPoll = now + pollEvery(now - this.lastGrowth, !!this.watcher);
    this.poke();
  }

  poke(): void {
    if (this.stopped) return;
    if (this.running) { this.again = true; return; }
    if (this.timer) return;
    const wait = this.lastLook + COALESCE_MS - Date.now();
    if (wait > 0) { this.timer = setTimeout(() => { this.timer = undefined; this.start(); }, wait); return; }
    this.start();
  }

  settled(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise(r => {
      this.waiters.push(r);
      if (this.running) this.again = true;
      else { clearTimeout(this.timer); this.timer = undefined; this.start(); }
    });
  }

  private start(): void {
    if (this.stopped || this.running) return;
    const waiters = this.waiters;
    this.waiters = [];
    this.running = this.look().catch(() => { /* gone or unreadable: the next poll looks again */ }).finally(() => {
      this.running = undefined;
      this.lastLook = Date.now();
      for (const w of waiters) w();
      if (this.again && !this.stopped) { this.again = false; if (this.waiters.length) this.start(); else this.poke(); }
      else if (this.stopped) for (const w of this.waiters.splice(0)) w();
    });
  }

  private reset(): void {
    this.splitter = this.fresh(0);
    this.tailBytes = undefined;
    this.batch = [];
    this.caughtUp = false;
    this.o.onReset?.();
  }

  private async look(): Promise<void> {
    let st: Stats;
    try { st = await fsp.stat(this.file); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.unwatch();
        if (this.exists) { this.exists = false; this.ino = -1; this.mtimeMs = -1; this.reset(); }
        await this.deliver(true);
      }
      return;
    }
    if (this.stopped || !st.isFile()) return;
    const replaced = this.ino >= 0 && st.ino !== this.ino;
    this.exists = true;
    this.ino = st.ino;
    if (replaced) { this.unwatch(); this.reset(); }
    else if (st.size < this.splitter.position) this.reset();
    if (this.watch()) this.again = true; // what came between the stat and the watch is found by one more look
    const quiet = Date.now() - st.mtimeMs > REST_MS;
    if (st.size === this.splitter.position && (st.mtimeMs === this.mtimeMs || st.size === 0)) { if (quiet) this.splitter.rest(); await this.deliver(true); return; }

    const fh = await fsp.open(this.file, 'r');
    try {
      const opened = await fh.stat();
      if (opened.ino !== this.ino) { this.again = true; return; } // replaced in between
      let size = opened.size;
      if (this.splitter.position > 0) { // written to: is it still what it was, up to here?
        const now = await bytesBefore(fh, this.splitter.position);
        if (!this.tailBytes) this.tailBytes = now;
        else if (!now.subarray(-this.tailBytes.length).equals(this.tailBytes)) { this.reset(); size = (await fh.stat()).size; }
      }
      this.mtimeMs = opened.mtimeMs;
      if (this.splitter.position < size) this.lastGrowth = Date.now();
      const low = !!this.o.background && !this.caughtUp;
      while (!this.stopped && this.splitter.position < size) {
        const n = await withBuffer(async buf => {
          const b = await readInto(fh, buf, this.splitter.position, Math.min(low ? BACKGROUND_CHUNK : CHUNK, size - this.splitter.position));
          if (!b.length) return 0;
          this.splitter.push(b);
          const keep = Math.min(FINGERPRINT, b.length);
          this.tailBytes = keep === FINGERPRINT || !this.tailBytes?.length
            ? Buffer.from(b.subarray(b.length - keep))
            : Buffer.concat([this.tailBytes, b]).subarray(-FINGERPRINT);
          return b.length;
        }, low);
        if (n === 0) break; // it shrank while being read; the next look finds out
        if (this.splitter.position >= size) size = Math.max(size, (await fh.stat()).size); // more came meanwhile
        if (this.splitter.position < size) await this.deliver(false);
      }
      if (quiet && this.splitter.position === size) this.splitter.rest();
    } finally { await fh.close(); }
    await this.deliver(true);
  }

  private async deliver(end: boolean): Promise<void> {
    if (this.stopped) return;
    const first = end && !this.caughtUp;
    if (!this.batch.length && !first) return;
    if (end) this.caughtUp = true;
    const batch = this.batch;
    this.batch = [];
    try {
      const r = this.o.onRecords(batch, this.caughtUp);
      if (r) await r;
    } catch (e) { this.o.onError?.(e); }
  }

  /** True when a watch was set up just now. */
  private watch(): boolean {
    if (this.watcher || this.stopped || watchers >= MAX_WATCHERS) return false;
    try {
      const w = watch(this.file, { persistent: false }, event => {
        if (event === 'rename') this.unwatch(); // moved or deleted: the next look starts over by name
        this.poke();
      });
      w.on('error', () => this.unwatch());
      this.watcher = w;
      watchers++;
      return true;
    } catch { return false; /* the poll has to do */ }
  }
  private unwatch(): void {
    if (!this.watcher) return;
    this.watcher.close();
    this.watcher = undefined;
    watchers--;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    followers.delete(this);
    clearTimeout(this.timer);
    this.unwatch();
    if (!this.running) for (const w of this.waiters.splice(0)) w();
    if (!followers.size && ticker) { clearInterval(ticker); ticker = undefined; }
  }
}

export const follow = (file: string, o: FollowOptions): Follower => new FollowerImpl(file, o);

export const tailHelpers: TailHelpers = { read: readRecords, last: lastRecords, first: firstRecords, follow };
