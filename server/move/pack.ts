// What goes from one machine to another, as one stream: a head per entry, its bytes, and their checksum; at the end how many there were.
// Whoever takes it in writes into a folder of its own first. Nothing is in its place before all of it has arrived and is right.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { Readable } from 'node:stream';

/** `as`: where it is in the pack; what it is for is said by its first part. */
export interface Entry { as: string; size: number; mode: number; mtime: number; link?: string /* a symbolic link, to there */ }
export interface Source extends Entry { from?: string /* a file */; data?: Buffer }
interface Head extends Entry { t: 'f' | 'l' }
interface End { t: 'e'; n: number; bytes: number }

const MAGIC = 'deckmove1\n', HEAD_MOST = 64 << 10, SHA = 32;
export const ENTRIES_MOST = 200_000;

const u32 = (n: number): Buffer => { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(n); return b; };
const headOf = (h: Head | End): Buffer => { const b = Buffer.from(JSON.stringify(h)); return Buffer.concat([u32(b.length), b]); };

/** A file is read as long as it was said to be. One that has shrunk meanwhile ends the stream, and with it the move. */
export async function* pack(sources: AsyncIterable<Source> | Iterable<Source>, onSha?: (s: Source, sha: string) => void): AsyncGenerator<Buffer> {
  yield Buffer.from(MAGIC);
  const whole = createHash('sha256'), out = (b: Buffer): Buffer => { whole.update(b); return b; };
  let n = 0, bytes = 0;
  for await (const s of sources) {
    const { from, data, ...e } = s;
    if (e.link !== undefined) { yield out(headOf({ t: 'l', ...e, size: 0 })); n++; continue; }
    yield out(headOf({ t: 'f', ...e, size: data ? data.length : e.size }));
    const sha = createHash('sha256');
    let got = 0;
    if (data) { sha.update(data); got = data.length; if (got) yield data; } else if (e.size) {
      for await (const c of createReadStream(from!, { end: e.size - 1, highWaterMark: 256 << 10 }) as AsyncIterable<Buffer>) { sha.update(c); got += c.length; yield c; }
      if (got !== e.size) throw new Error(`${from} changed while it was read`);
    }
    const is = sha.digest();
    onSha?.(s, is.toString('hex'));
    yield out(is);
    n++; bytes += got;
  }
  yield out(headOf({ t: 'e', n, bytes }));
  yield whole.digest(); // of the heads, and of the checksums of the files
}

/** Never outside of where it is taken in, whatever a head says. */
export function safePart(as: string): string {
  if (!as || as.length > 4096 || as.includes('\0') || as.startsWith('/') || as.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('the pack names a place that is none');
  return as.split('/').join(sep);
}

export interface Taken extends Entry { sha: string }
/** Into a folder of its own. Throws when anything is missing, too much, or not what it was. */
export async function unpack(stream: Readable | AsyncIterable<Buffer>, dir: string, o: { onBytes?: (n: number) => void; most?: number } = {}): Promise<{ entries: Taken[]; bytes: number }> {
  const it = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  let buf: Buffer = Buffer.alloc(0), over = false;
  const more = async (): Promise<boolean> => {
    if (over) return false;
    const r = await it.next();
    if (r.done) { over = true; return false; }
    const c = Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value);
    o.onBytes?.(c.length);
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    return true;
  };
  const take = async (n: number): Promise<Buffer> => { while (buf.length < n) if (!await more()) throw new Error('the pack ends early'); const b = buf.subarray(0, n); buf = buf.subarray(n); return b; };
  if ((await take(MAGIC.length)).toString() !== MAGIC) throw new Error('that is no pack');
  const entries: Taken[] = [], seen = new Set<string>(), whole = createHash('sha256');
  let bytes = 0;
  for (;;) {
    const l4 = await take(4), len = l4.readUInt32BE();
    if (!len || len > HEAD_MOST) throw new Error('the pack cannot be read');
    whole.update(l4);
    const raw = await take(len);
    whole.update(raw);
    let h: Head | End;
    try { h = JSON.parse(raw.toString('utf8')) as Head | End; } catch { throw new Error('the pack cannot be read'); }
    if (h.t === 'e') {
      if (!whole.digest().equals(await take(SHA))) throw new Error('the pack did not arrive as it was');
      if (h.n !== entries.length || h.bytes !== bytes) throw new Error('the pack is not complete');
      if (buf.length || await more()) throw new Error('there is more than the pack');
      return { entries, bytes };
    }
    if ((h.t !== 'f' && h.t !== 'l') || !Number.isSafeInteger(h.size) || h.size < 0 || entries.length >= ENTRIES_MOST) throw new Error('the pack cannot be read');
    const part = safePart(h.as), path = join(dir, part);
    if (seen.has(h.as)) throw new Error('the pack names something twice');
    seen.add(h.as);
    const e: Entry = { as: h.as, size: h.size, mode: Number(h.mode) & 0o777, mtime: Number(h.mtime) || 0 };
    if (h.t === 'l') { entries.push({ ...e, size: 0, link: String(h.link ?? '').slice(0, 4096), sha: '' }); continue; } // made when it is put in its place: nothing is written through it
    if (o.most !== undefined && bytes + h.size > o.most) throw new Error('the pack is larger than it was said to be');
    await fsp.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const sha = createHash('sha256'), out = createWriteStream(path, { flags: 'wx', mode: 0o600 });
    const failed = new Promise<never>((_, no) => out.once('error', no));
    failed.catch(() => undefined);
    try {
      for (let left = h.size; left > 0;) {
        if (!buf.length && !await more()) throw new Error('the pack ends early');
        const c = buf.subarray(0, Math.min(left, buf.length));
        buf = buf.subarray(c.length); left -= c.length;
        sha.update(c);
        if (!out.write(c)) await Promise.race([new Promise<void>(r => out.once('drain', r)), failed]);
      }
      await Promise.race([new Promise<void>(r => out.end(r)), failed]);
    } catch (x) { out.destroy(); throw x; }
    const want = await take(SHA), is = sha.digest();
    whole.update(want);
    if (!is.equals(want)) throw new Error(`${h.as.split('/').at(-1)} did not arrive as it was`);
    entries.push({ ...e, sha: is.toString('hex') });
    bytes += h.size;
  }
}

export async function shaOf(path: string, most?: number): Promise<string> {
  const sha = createHash('sha256');
  if (most === 0) return sha.digest('hex');
  for await (const c of createReadStream(path, most === undefined ? {} : { end: most - 1 }) as AsyncIterable<Buffer>) sha.update(c);
  return sha.digest('hex');
}

/** Are the bytes of `short` how `long` begins? */
export async function beginsWith(long: string, short: string): Promise<boolean> {
  const [a, b] = await Promise.all([fsp.stat(long), fsp.stat(short)]);
  return b.size <= a.size && (b.size === 0 || await shaOf(short) === await shaOf(long, b.size));
}
