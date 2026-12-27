// Media ids, lazy base64 extraction from transcripts, and thumbnails. Also the low-level pieces files.ts and uploads.ts share:
// opening only regular files, sniffing image types, and the image workers.
//
// Image bytes are untrusted. They are decoded in short-lived child processes, so a decoder crash, a bomb or a hang costs one
// worker. Decoding in this process would also occupy libuv's four threads, which every file read in the server waits for. What does
// run here (types and dimensions from the first bytes) makes one pass over a bounded head.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants as C, type BigIntStats, type Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { ServerResponse } from 'node:http';
import type { MediaRef, SourceRef } from '../../shared/types.ts';
import { HttpError, type Config, type Ctx, type Log, type MediaService, type Router, type Services } from '../services.ts';

export const MAX_ORIGINAL = 64 << 20; // bytes of one image
const MAX_RANGE = 96 << 20; // bytes of one transcript line
const MAX_PIXELS = 100_000_000; // thumbnails
const MAX_CONVERT_PIXELS = 268_000_000; // one at a time, for scaling down an upload
const MAX_SIDE = 100_000;
const MAX_BMP_PIXELS = 64_000_000; // decoded to four bytes a pixel
const HEAVY_PIXELS = 24_000_000;
const MAX_SVG = 4 << 20;
const SVG_CPU_MS = 3000; // processor time, so that a busy machine does not fail honest drawings
const START_MS = 20_000; // for a worker to come up
const CACHE_BYTES = 256 << 20;
const THUMB_VERSION = 'v1';

/* --------------------------------------------------------------- headers */

/** For anything whose bytes we did not write. No script runs, nothing loads, and the type is never guessed. */
export const SANDBOX_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
};

/** File names may hold quotes, newlines and any script. Only the percent-encoded form carries the real name. */
export function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const base = Buffer.from(name.split('/').pop() || 'file').toString(); // lone surrogates would make encodeURIComponent throw
  const ascii = base.replace(/[^\x20-\x7e]|["\\%]/g, '_').slice(0, 120);
  const enc = encodeURIComponent(base).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${enc}`;
}

/** Set one by one so they replace whatever the router set, whatever its capitals. */
export function setHeaders(res: ServerResponse, headers: Record<string, string | number>): void {
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
}

export const etagMatches = (header: string | undefined, etag: string): boolean =>
  !!header && (header.trim() === '*' || header.split(',').some(t => t.trim().replace(/^W\//, '') === etag));

/* ------------------------------------------------------- opening safely */

export type SpecialKind = 'directory' | 'fifo' | 'chardevice' | 'blockdevice' | 'socket' | 'pseudo';

/** Reading these can block for ever or never end, so they are never opened. */
export class SpecialFileError extends Error {
  readonly kind: SpecialKind;
  constructor(kind: SpecialKind) { super(`not a regular file (${kind})`); this.kind = kind; }
}

export function specialKind(st: Stats | BigIntStats): SpecialKind | undefined {
  if (st.isFile()) return undefined;
  if (st.isDirectory()) return 'directory';
  if (st.isFIFO()) return 'fifo';
  if (st.isCharacterDevice()) return 'chardevice';
  if (st.isBlockDevice()) return 'blockdevice';
  return 'socket';
}

// proc, sysfs, debugfs, tracefs, cgroup, cgroup2, securityfs, bpf, configfs, devpts, fusectl, pstore, efivarfs, binfmt, mqueue,
// hugetlbfs, selinux, nsfs. Files there look regular, but a read can block (kmsg, trace_pipe) or be endless (kcore).
const PSEUDO_FS = new Set([
  0x9fa0, 0x62656572, 0x64626720, 0x74726163, 0x27e0eb, 0x63677270, 0x73636673, 0xcafe4a11, 0x62656570, 0x1cd1, 0x65735543,
  0x6165676c, 0xde5e81e4, 0x42494e4d, 0x19800202, 0x958458f6, 0xf97cff8c, 0x6e736673,
]);

async function onPseudoFs(p: string): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const s = await fsp.statfs(p);
  return PSEUDO_FS.has(Number(s.type) >>> 0);
}

/** Opens a regular file. O_NONBLOCK keeps the open from waiting if a FIFO was swapped in after the stat. */
export async function openRegular(p: string): Promise<{ fh: FileHandle; st: BigIntStats }> {
  const before = specialKind(await fsp.stat(p));
  if (before) throw new SpecialFileError(before);
  if (await onPseudoFs(p)) throw new SpecialFileError('pseudo');
  const fh = await fsp.open(p, C.O_RDONLY | C.O_NONBLOCK | C.O_NOCTTY);
  try {
    const st = await fh.stat({ bigint: true });
    const now = specialKind(st);
    if (now) throw new SpecialFileError(now);
    return { fh, st };
  } catch (e) {
    await fh.close();
    throw e;
  }
}

/** Up to `length` bytes from `offset`. Shorter only at the end of the file. */
export async function readAt(fh: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let n = 0;
  while (n < length) {
    const { bytesRead } = await fh.read(buf, n, length - n, offset + n);
    if (bytesRead === 0) break;
    n += bytesRead;
  }
  return buf.subarray(0, n);
}

/** The whole file, or null when it is larger than `max`. Does not trust the reported size. */
async function readCapped(fh: FileHandle, st: BigIntStats, max: number): Promise<Buffer | null> {
  if (st.size > BigInt(max)) return null;
  const buf = await readAt(fh, 0, Math.min(max, Number(st.size)) + 1);
  return buf.length > max ? null : buf;
}

/** A stuck network mount cannot be cancelled, but the person should not wait for it. With a signal, nobody waits after it either. */
export function withDeadline<T>(work: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined, gone: (() => void) | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HttpError(504, 'timeout', `${what} took too long`)), ms);
    gone = () => reject(signal!.reason as Error);
    if (signal?.aborted) gone(); else signal?.addEventListener('abort', gone, { once: true });
  });
  work.catch(() => {});
  return Promise.race([work, late]).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', gone!); });
}

export interface Limiter { <T>(fn: () => Promise<T>): Promise<T> }
export function limiter(max: number): Limiter {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async fn => {
    if (active < max) active++;
    else await new Promise<void>(r => waiting.push(r)); // a finishing call hands its slot over
    try { return await fn(); } finally {
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  };
}

/** Like `limiter`, but what was asked for last goes first, because that is what the person is looking at now, and a call that still waits can be withdrawn. */
export function newestFirst(max: number): <T>(fn: () => Promise<T>, signal: AbortSignal) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (fn, signal) => {
    signal.throwIfAborted();
    if (active < max) active++;
    else await new Promise<void>((resolve, reject) => {
      const go = (): void => { signal.removeEventListener('abort', gone); resolve(); };
      const gone = (): void => { waiting.splice(waiting.indexOf(go), 1); reject(signal.reason as Error); };
      signal.addEventListener('abort', gone, { once: true });
      waiting.push(go);
    });
    try { return await fn(); } finally {
      const next = waiting.pop();
      if (next) next(); else active--;
    }
  };
}

/** Aborts when the browser leaves before it has its answer. */
export function whileWanted(res: ServerResponse): AbortSignal {
  const c = new AbortController();
  if (res.destroyed) c.abort();
  else res.once('close', () => { if (!res.writableFinished) c.abort(); });
  return c.signal;
}

/* ----------------------------------------------------------------- types */

const IMAGE_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  heic: 'image/heic', heif: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', svg: 'image/svg+xml',
};

const OTHER_EXT: Record<string, string> = {
  ico: 'image/x-icon', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip', tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed', xz: 'application/x-xz', bz2: 'application/x-bzip2', zst: 'application/zstd', wasm: 'application/wasm',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/aac',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  sqlite: 'application/vnd.sqlite3', db: 'application/vnd.sqlite3',
  json: 'application/json', jsonl: 'application/x-ndjson', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript',
  mjs: 'text/javascript', cjs: 'text/javascript', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  txt: 'text/plain', log: 'text/plain', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml', toml: 'application/toml',
};

export function extOf(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1), dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}
export const imageMimeFromName = (name: string): string | undefined => IMAGE_EXT[extOf(name)];
export const mimeFromName = (name: string): string | undefined => IMAGE_EXT[extOf(name)] ?? OTHER_EXT[extOf(name)];
export const isImagePath = (p: string): boolean => imageMimeFromName(p) !== undefined;

const normMime = (m: string): string => {
  const s = m.toLowerCase().split(';')[0]!.trim();
  return s === 'image/jpg' || s === 'image/pjpeg' ? 'image/jpeg' : s === 'image/heif' ? 'image/heic' : s === 'image/x-ms-bmp' ? 'image/bmp' : s;
};

const latin = (b: Buffer, from: number, to: number): string => b.toString('latin1', from, to);
const BMP_HEADERS = new Set([12, 40, 52, 56, 64, 108, 124]);

/** The image type by its bytes. Never by name. */
export function sniffImage(b: Buffer): string | null {
  if (b.length < 4) return null;
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  const six = latin(b, 0, 6);
  if (six === 'GIF87a' || six === 'GIF89a') return 'image/gif';
  if (b.length >= 12 && latin(b, 0, 4) === 'RIFF' && latin(b, 8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 12 && latin(b, 4, 8) === 'ftyp') {
    const brands = latin(b, 8, Math.min(b.length, Math.max(12, Math.min(b.readUInt32BE(0), 96))));
    if (/^avi[fs]/.test(brands) || (/^(mif1|msf1)/.test(brands) && /avif/.test(brands))) return 'image/avif';
    if (/^(hei[cxms]|hev[cxms]|mif1|msf1)/.test(brands)) return 'image/heic';
    return null;
  }
  const u32 = b.readUInt32BE(0);
  if (u32 === 0x49492a00 || u32 === 0x4d4d002a || u32 === 0x49492b00 || u32 === 0x4d4d002b) return 'image/tiff';
  if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d && BMP_HEADERS.has(b.readUInt32LE(14))) return 'image/bmp';
  return sniffSvg(b) ? 'image/svg+xml' : null;
}

const sniffSvg = (b: Buffer): boolean => svgRoot(b.toString('utf8', 0, 4096)) >= 0;

const isSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0xfeff;

/** Where the root tag starts when it is <svg>, else -1. One pass: patterns that backtrack can spend seconds on a few KB of junk. */
function svgRoot(s: string): number {
  let at = 0;
  const past = (mark: string, from: number): void => { const i = s.indexOf(mark, from); at = i < 0 ? s.length : i + mark.length; };
  const spaces = (): void => { while (isSpace(s.charCodeAt(at))) at++; };
  for (;;) {
    spaces();
    if (s.startsWith('<?', at)) past('?>', at + 2);
    else if (s.startsWith('<!--', at)) past('-->', at + 4);
    else if (s.slice(at, at + 9).toLowerCase() === '<!doctype') {
      while (at < s.length && s[at] !== '>' && s[at] !== '[') at++;
      if (s[at] === '[') do { past(']', at); spaces(); } while (at < s.length && s[at] !== '>'); // the "]" that ends it is followed by ">"
      at++;
    } else break;
  }
  const tag = /<(?:[\w-]{1,64}:)?svg[\s>/]/y;
  tag.lastIndex = at;
  return tag.test(s) ? at : -1;
}

function svgSize(s: string): Size | null {
  let at = svgRoot(s);
  if (at < 0) return null;
  const attr = new Map<string, string>();
  for (let n = 0; n < 200; n++) {
    const from = at;
    while (at < s.length && s[at] !== '"' && s[at] !== "'" && s[at] !== '>') at++;
    if (at >= s.length || s[at] === '>') break;
    const end = s.indexOf(s[at]!, at + 1);
    if (end < 0) break;
    const name = /\s(width|height|viewBox)\s*=\s*$/.exec(s.slice(Math.max(from, at - 40), at))?.[1];
    if (name && end - at <= 100 && !attr.has(name)) attr.set(name, s.slice(at + 1, end));
    at = end + 1;
  }
  const px = (name: string): number => Number(/^\s*([\d.]+)(?:px)?\s*$/.exec(attr.get(name) ?? '')?.[1] ?? 0);
  const w = px('width'), h = px('height');
  if (w && h) return { w: Math.round(w), h: Math.round(h) };
  const box = (attr.get('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  return box.length === 4 ? { w: Math.round(box[2]!), h: Math.round(box[3]!) } : null;
}

export interface Size { w: number; h: number }

const JPEG_HEAD = 1 << 20;
const JPEG_SEGMENTS = 500;
const HEIF_HEAD = 256 << 10; // the sizes are in the meta box, which comes first
const HEIF_SIZES = 64;
const SVG_HEAD = 16 << 10;

/**
 * Dimensions as displayed (EXIF orientation applied). `b` may be a whole file or its head. It runs on the event loop on bytes nobody
 * vouches for, so every format looks at a bounded part once; null means not found there.
 */
export function imageSize(b: Buffer, mime = sniffImage(b)): Size | null {
  try {
    const s = rawSize(b, mime);
    return s && s.w > 0 && s.h > 0 && Number.isFinite(s.w * s.h) ? s : null;
  } catch { return null; } // ran off the end of the bytes we have
}

function rawSize(b: Buffer, mime: string | null): Size | null {
  switch (mime) {
    case 'image/png': return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    case 'image/gif': return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
    case 'image/bmp': return b.readUInt32LE(14) === 12
      ? { w: b.readUInt16LE(18), h: b.readUInt16LE(20) }
      : { w: Math.abs(b.readInt32LE(18)), h: Math.abs(b.readInt32LE(22)) };
    case 'image/webp': {
      const kind = latin(b, 12, 16);
      if (kind === 'VP8X') return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
      if (kind === 'VP8L') { const v = b.readUInt32LE(21); return { w: 1 + (v & 0x3fff), h: 1 + ((v >>> 14) & 0x3fff) }; }
      return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    }
    case 'image/jpeg': return jpegSize(b);
    case 'image/tiff': return tiffSize(b);
    case 'image/avif': case 'image/heic': {
      let best: Size | null = null; // grids carry one size per tile and one for the whole
      const head = b.subarray(0, HEIF_HEAD);
      for (let at = head.indexOf('ispe', 0, 'latin1'), n = 0; at >= 0 && at + 16 <= head.length && n < HEIF_SIZES; at = head.indexOf('ispe', at + 4, 'latin1'), n++) {
        const s = { w: head.readUInt32BE(at + 8), h: head.readUInt32BE(at + 12) };
        if (!best || s.w * s.h > best.w * best.h) best = s;
      }
      return best;
    }
    case 'image/svg+xml': return svgSize(b.toString('utf8', 0, SVG_HEAD));
    default: return null;
  }
}

function jpegSize(b: Buffer): Size | null {
  const end = Math.min(b.length, JPEG_HEAD);
  let orientation: number | undefined; // of the first Exif segment, which is the one decoders use
  for (let at = 2, n = 0; at + 4 <= end && n < JPEG_SEGMENTS; n++) {
    if (b[at] !== 0xff) return null;
    while (at + 4 < end && b[at + 1] === 0xff) at++; // fill bytes
    const m = b[at + 1]!;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { at += 2; continue; }
    const len = b.readUInt16BE(at + 2);
    if (len < 2) return null;
    if (m === 0xe1 && orientation === undefined && latin(b, at + 4, at + 10) === 'Exif\0\0') orientation = exifOrientation(b.subarray(at + 10, at + 2 + len));
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (at + 9 > b.length) return null;
      const h = b.readUInt16BE(at + 5), w = b.readUInt16BE(at + 7);
      return (orientation ?? 1) >= 5 ? { w: h, h: w } : { w, h };
    }
    at += 2 + len;
  }
  return null;
}

/** Never throws: an exception costs thousands of times what a comparison does, and a file can ask for many. */
function tiffTags(b: Buffer, want: number[]): Map<number, number> {
  const le = b[0] === 0x49, out = new Map<number, number>();
  const u16 = (o: number): number => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (o: number): number => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  if (b.length < 8 || u16(2) !== 42) return out; // BigTIFF (43) is laid out differently
  const ifd = u32(4);
  if (ifd + 2 > b.length) return out;
  const n = Math.min(u16(ifd), 200);
  for (let i = 0, o = ifd + 2; i < n && o + 12 <= b.length; i++, o += 12) {
    const tag = u16(o);
    if (want.includes(tag)) out.set(tag, u16(o + 2) === 3 ? u16(o + 8) : u32(o + 8));
  }
  return out;
}
function exifOrientation(b: Buffer): number {
  const o = tiffTags(b, [0x112]).get(0x112) ?? 1;
  return o >= 1 && o <= 8 ? o : 1;
}
function tiffSize(b: Buffer): Size | null {
  const t = tiffTags(b, [256, 257, 0x112]), w = t.get(256), h = t.get(257);
  if (!w || !h) return null;
  return (t.get(0x112) ?? 1) >= 5 ? { w: h, h: w } : { w, h };
}

/* --------------------------------------------------------- image workers */

// sharp has no BMP decoder, so the worker brings its own. A file of 1 KB may ask for 256 MB of pixels, so nothing is allocated before
// the file is known to be long enough for what it claims.
const BMP_DECODER = String.raw`
function decodeBmp(b, maxPixels) {
  if (b.length < 26 || b[0] !== 0x42 || b[1] !== 0x4d) throw new Error('not a bmp');
  const dib = b.readUInt32LE(14), core = dib === 12;
  if (![12, 40, 52, 56, 64, 108, 124].includes(dib) || b.length < 14 + dib) throw new Error('unsupported bmp header');
  const width = core ? b.readUInt16LE(18) : b.readInt32LE(18);
  const signedH = core ? b.readUInt16LE(20) : b.readInt32LE(22);
  const height = Math.abs(signedH), topDown = signedH < 0;
  const bpp = core ? b.readUInt16LE(24) : b.readUInt16LE(28);
  const comp = core ? 0 : b.readUInt32LE(30);
  if (width <= 0 || height <= 0 || width * height > maxPixels) throw new Error('bmp too large');
  if (![1, 4, 8, 16, 24, 32].includes(bpp)) throw new Error('unsupported bmp depth');
  const rle = (comp === 1 && bpp === 8) || (comp === 2 && bpp === 4);
  const fields = (comp === 3 || comp === 6) && (bpp === 16 || bpp === 32);
  if (comp !== 0 && !rle && !fields) throw new Error('unsupported bmp compression');

  const off = b.readUInt32LE(10), stride = Math.floor((bpp * width + 31) / 32) * 4;
  // Two bytes of run lengths stand for 255 pixels at most.
  if (rle ? width * height > (b.length - off) * 128 : off + stride * height > b.length) throw new Error('truncated bmp');

  const masks = bpp === 16 ? [0x7c00, 0x3e0, 0x1f, 0] : [0xff0000, 0xff00, 0xff, 0];
  let extra = 0;
  if (fields) {
    const hasAlpha = dib >= 56 || comp === 6;
    if (dib === 40) extra = comp === 6 ? 16 : 12;
    for (let i = 0; i < (hasAlpha ? 4 : 3); i++) masks[i] = b.readUInt32LE(54 + i * 4);
  }
  const channel = masks.map(m => {
    if (!m) return { m: 0, shift: 0, max: 1 };
    const shift = 31 - Math.clz32(m & -m);
    return { m, shift, max: m >>> shift };
  });

  const entry = core ? 3 : 4, palAt = 14 + dib + extra;
  const colors = bpp <= 8 ? Math.min((core ? 0 : b.readUInt32LE(46)) || 1 << bpp, 1 << bpp) : 0;
  const pal = new Uint8Array(1024);
  for (let i = 0; i < colors; i++) {
    const o = palAt + i * entry;
    if (o + 3 > b.length) throw new Error('truncated bmp');
    pal[i * 4] = b[o + 2]; pal[i * 4 + 1] = b[o + 1]; pal[i * 4 + 2] = b[o];
  }
  const out = Buffer.alloc(width * height * 4);

  if (rle) {
    for (let i = 3; i < out.length; i += 4) out[i] = 255;
    const nib = bpp === 4;
    const put = (x, y, i) => {
      if (x >= width || y >= height) return;
      const o = ((topDown ? y : height - 1 - y) * width + x) * 4, p = (i & 0xff) * 4;
      out[o] = pal[p]; out[o + 1] = pal[p + 1]; out[o + 2] = pal[p + 2];
    };
    for (let x = 0, y = 0, at = off; y < height;) {
      if (at + 2 > b.length) throw new Error('truncated bmp');
      const n = b[at], v = b[at + 1];
      at += 2;
      if (n > 0) { for (let i = 0; i < n; i++) put(x++, y, nib ? (i & 1 ? v & 15 : v >> 4) : v); }
      else if (v === 0) { x = 0; y++; }
      else if (v === 1) break;
      else if (v === 2) { if (at + 2 > b.length) throw new Error('truncated bmp'); x += b[at]; y += b[at + 1]; at += 2; }
      else {
        const bytes = nib ? Math.ceil(v / 2) : v;
        if (at + bytes > b.length) throw new Error('truncated bmp');
        for (let i = 0; i < v; i++) { const c = b[at + (nib ? i >> 1 : i)]; put(x++, y, nib ? (i & 1 ? c & 15 : c >> 4) : c); }
        at += bytes + (bytes & 1);
      }
    }
    return { data: out, width, height };
  }

  let sawAlpha = false;
  for (let row = 0; row < height; row++) {
    const src = off + row * stride;
    let o = (topDown ? row : height - 1 - row) * width * 4;
    for (let x = 0; x < width; x++, o += 4) {
      if (bpp <= 8) {
        const i = bpp === 8 ? b[src + x] : bpp === 4 ? (b[src + (x >> 1)] >> (x & 1 ? 0 : 4)) & 15 : (b[src + (x >> 3)] >> (7 - (x & 7))) & 1;
        out[o] = pal[i * 4]; out[o + 1] = pal[i * 4 + 1]; out[o + 2] = pal[i * 4 + 2]; out[o + 3] = 255;
      } else if (bpp === 24) {
        const s = src + x * 3;
        out[o] = b[s + 2]; out[o + 1] = b[s + 1]; out[o + 2] = b[s]; out[o + 3] = 255;
      } else {
        const v = bpp === 16 ? b.readUInt16LE(src + x * 2) : b.readUInt32LE(src + x * 4);
        for (let c = 0; c < 4; c++) {
          const k = channel[c];
          out[o + c] = k.m ? Math.round((((v & k.m) >>> k.shift) * 255) / k.max) : c === 3 ? 255 : 0;
        }
        if (channel[3].m && out[o + 3] !== 0) sawAlpha = true;
      }
    }
  }
  // Writers often reserve an alpha channel and leave it zero. That means opaque.
  if (bpp > 8 && channel[3].m && !sawAlpha) for (let i = 3; i < out.length; i += 4) out[i] = 255;
  return { data: out, width, height };
}
`;

// Plain CommonJS for `node -e`, so it needs no file of its own in the bundle. Only in-memory loaders are allowed, which also
// means an SVG has no base url and cannot load anything.
const WORKER = String.raw`
'use strict';
const sharp = require(process.argv[1]);
sharp.cache(false); sharp.concurrency(2);
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['Jpeg', 'Png', 'Webp', 'Nsgif', 'Tiff', 'Heif', 'Svg'].map(n => 'VipsForeignLoad' + n + 'Buffer') });
try { require('node:os').setPriority(10); } catch {}
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
${BMP_DECODER}
process.send({ ready: true });
process.on('message', async m => {
  const from = process.cpuUsage();
  const watch = m.cpuMs && setInterval(() => { const u = process.cpuUsage(from); if (u.user + u.system > m.cpuMs * 1000) process.kill(process.pid, 'SIGKILL'); }, 100);
  try {
    let input = Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength);
    const o = { limitInputPixels: m.maxPixels, failOn: 'error', sequentialRead: true };
    if (m.to === 'size') {
      const meta = await sharp(input, { limitInputPixels: false }).metadata(), turned = meta.orientation >= 5;
      process.send({ ok: true, w: turned ? meta.height : meta.width, h: turned ? meta.width : meta.height });
      return;
    }
    if (m.bmp) {
      const { data, width, height } = decodeBmp(input, m.maxPixels);
      input = data;
      o.raw = { width, height, channels: 4 };
    }
    if (m.svg) {
      const meta = await sharp(input, { limitInputPixels: false }).metadata();
      o.density = Math.min(2400, Math.max(1, 72 * Math.min(m.width / meta.width, m.height / meta.height)));
    }
    let img = sharp(input, o).autoOrient().resize({ width: m.width, height: m.height, fit: 'inside', withoutEnlargement: !m.svg });
    if (m.to === 'webp') img = img.webp({ quality: 80, effort: 2 });
    else if (m.to === 'jpeg') img = img.flatten({ background: '#fff' }).jpeg({ quality: 90 });
    else img = img.png({ compressionLevel: 6 });
    const { data, info } = await img.toBuffer({ resolveWithObject: true });
    process.send({ ok: true, data, w: info.width, h: info.height });
  } catch (e) {
    process.send({ ok: false, error: String(e && e.message || e).slice(0, 300) });
  } finally { clearInterval(watch); }
});
`;

interface Reply { ready?: boolean; ok?: boolean; data?: Uint8Array; w?: number; h?: number; error?: string }
interface JobSpec { data: Buffer; to: 'webp' | 'png' | 'jpeg' | 'size'; width: number; height: number; maxPixels: number; svg?: boolean; bmp?: boolean; cpuMs?: number }
interface Job { spec: JobSpec; heavy: boolean; timeoutMs: number; resolve: (r: Reply) => void; reject: (e: Error) => void }
interface Worker { child: ChildProcess; ready: boolean; gone: boolean; job?: Job; timer?: NodeJS.Timeout; idle?: NodeJS.Timeout; done: number }

/** Why there is no image. Refused: these bytes never work. Killed: they took a worker down, or too long. Busy: says nothing about them. */
export class ImageError extends Error {
  readonly kind: 'refused' | 'killed' | 'busy' | 'withdrawn';
  constructor(kind: ImageError['kind'], message: string) { super(message); this.kind = kind; }
}

export interface Encoded { data: Buffer; w: number; h: number }
export interface ImageEngine {
  /** WebP no wider than `width`, upright, first frame. Rejects on anything unreadable or too large, and when the signal says nobody wants it. */
  thumb(data: Buffer, mime: string, width: number, signal?: AbortSignal): Promise<Buffer>;
  /** Decode and re-encode, no side longer than `maxSide`. */
  convert(data: Buffer, mime: string, to: 'png' | 'jpeg' | 'webp', maxSide: number): Promise<Encoded>;
  /** Dimensions as the decoder sees them, for headers that are too long for `imageSize`. Null: not an image. */
  size(data: Buffer): Promise<Size | null>;
  running(): number;
  stop(): void;
}

const CHILD_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE', 'LD_LIBRARY_PATH'];
const childEnv = (): NodeJS.ProcessEnv => Object.fromEntries(CHILD_ENV.flatMap(k => (process.env[k] === undefined ? [] : [[k, process.env[k]]])));

export function createImageEngine(o: { max?: number; timeoutMs?: number; svgCpuMs?: number; idleMs?: number; worker?: string } = {}): ImageEngine {
  const max = o.max ?? 4, idleMs = o.idleMs ?? 15_000;
  const queue: Job[] = [];
  const workers = new Set<Worker>();
  const heics = limiter(2);
  let heavyRunning = 0, failedStarts = 0, blockedUntil = 0, stopped = false;
  let sharpPath: string | undefined;

  function start(): Worker {
    sharpPath ??= createRequire(import.meta.url).resolve('sharp');
    const child = spawn(process.execPath, ['--input-type=commonjs', '-e', o.worker ?? WORKER, sharpPath], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', env: childEnv(), cwd: '/',
    });
    const w: Worker = { child, ready: false, gone: false, done: 0 };
    workers.add(w);
    child.on('message', (m: Reply) => {
      if (m.ready) { w.ready = true; failedStarts = 0; if (w.job) arm(w, w.job.timeoutMs); return; }
      const job = w.job;
      if (!job) return;
      release(w);
      job.resolve(m);
      if (++w.done >= 200) { drop(w); child.kill('SIGKILL'); } else idle(w);
      pump();
    });
    const gone = (): void => {
      if (w.gone) return;
      w.gone = true;
      const job = w.job;
      if (!w.ready && !stopped && ++failedStarts >= 6) { blockedUntil = Date.now() + 30_000; failedStarts = 0; }
      drop(w);
      if (job) { release(w); job.reject(new ImageError(w.ready ? 'killed' : 'busy', 'image worker stopped')); }
      pump();
    };
    child.on('error', () => { child.kill('SIGKILL'); gone(); });
    child.on('exit', gone);
    return w;
  }
  function drop(w: Worker): void { workers.delete(w); clearTimeout(w.idle); }
  function arm(w: Worker, ms: number): void {
    clearTimeout(w.timer);
    w.timer = setTimeout(() => w.child.kill('SIGKILL'), ms);
  }
  function release(w: Worker): void {
    clearTimeout(w.timer);
    if (w.job?.heavy) heavyRunning--;
    w.job = undefined;
  }
  function idle(w: Worker): void {
    w.child.unref();
    w.child.channel?.unref();
    w.idle = setTimeout(() => { drop(w); w.child.kill('SIGKILL'); }, idleMs);
    w.idle.unref();
  }
  function pump(): void {
    while (!stopped) {
      const at = queue.findIndex(j => !j.heavy || heavyRunning === 0);
      if (at < 0) return;
      let w = [...workers].find(x => !x.job && x.child.connected);
      if (!w) {
        if (workers.size >= max) return;
        if (Date.now() < blockedUntil) { for (const j of queue.splice(0)) j.reject(new ImageError('busy', 'image workers are failing to start')); return; }
        w = start();
      }
      const job = queue.splice(at, 1)[0]!;
      clearTimeout(w.idle);
      w.child.ref();
      w.child.channel?.ref();
      w.job = job;
      if (job.heavy) heavyRunning++;
      const { child } = w;
      arm(w, w.ready ? job.timeoutMs : Math.max(job.timeoutMs, START_MS)); // the image is not to blame for a slow start
      child.send(job.spec, err => { if (err) child.kill('SIGKILL'); });
    }
  }
  function call(spec: JobSpec, heavy: boolean, timeoutMs: number, signal?: AbortSignal): Promise<Reply> {
    if (stopped || queue.length >= 2000) return Promise.reject(new ImageError('busy', 'image workers are busy'));
    const withdrawn = new ImageError('withdrawn', 'nobody is waiting for this image');
    if (signal?.aborted) return Promise.reject(withdrawn);
    return new Promise<Reply>((resolve, reject) => {
      const job: Job = {
        spec, heavy, timeoutMs,
        resolve: r => { signal?.removeEventListener('abort', withdraw); resolve(r); },
        reject: e => { signal?.removeEventListener('abort', withdraw); reject(e); },
      };
      const withdraw = (): void => {
        const at = queue.indexOf(job);
        if (at >= 0) queue.splice(at, 1);
        else for (const w of workers) if (w.job === job) w.child.kill('SIGKILL');
        job.reject(withdrawn);
      };
      signal?.addEventListener('abort', withdraw, { once: true });
      queue.push(job);
      pump();
    });
  }
  async function run(spec: JobSpec, heavy: boolean, timeoutMs: number, signal?: AbortSignal): Promise<Encoded> {
    const r = await call(spec, heavy, timeoutMs, signal);
    if (!r.ok || !r.data) throw new ImageError('refused', r.error ?? 'image could not be read');
    return { data: Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength), w: r.w ?? 0, h: r.h ?? 0 };
  }

  async function encode(data: Buffer, mime: string, box: { to: JobSpec['to']; width: number; height: number }, maxPixels: number, signal?: AbortSignal): Promise<Encoded> {
    const kind = normMime(mime), svg = kind === 'image/svg+xml', bmp = kind === 'image/bmp';
    const timeoutMs = o.timeoutMs ?? (maxPixels > MAX_PIXELS ? 60_000 : 20_000);
    const size = imageSize(data, kind);
    if (svg && data.length > MAX_SVG) throw new ImageError('refused', 'svg too large');
    if (size && !svg && (size.w * size.h > maxPixels || size.w > MAX_SIDE || size.h > MAX_SIDE)) throw new ImageError('refused', 'image too large');
    const heavy = !!size && !svg && size.w * size.h > HEAVY_PIXELS;
    const spec: JobSpec = { data, maxPixels: bmp ? Math.min(maxPixels, MAX_BMP_PIXELS) : maxPixels, svg, bmp, ...box, ...(svg ? { cpuMs: o.svgCpuMs ?? SVG_CPU_MS } : {}) };
    try {
      return await run(spec, heavy, timeoutMs, signal);
    } catch (e) {
      if (kind !== 'image/heic' || !(e instanceof ImageError) || e.kind !== 'refused') throw e;
      return run({ ...spec, data: await heics(() => heicToPng(data, signal)) }, true, timeoutMs, signal); // the bundled libheif has no HEVC decoder
    }
  }

  return {
    thumb: async (data, mime, width, signal) => (await encode(data, mime, { to: 'webp', width, height: 4096 }, MAX_PIXELS, signal)).data,
    convert: (data, mime, to, maxSide) => encode(data, mime, { to, width: maxSide, height: maxSide }, MAX_CONVERT_PIXELS),
    async size(data) {
      const r = await call({ data, to: 'size', width: 0, height: 0, maxPixels: 0 }, false, o.timeoutMs ?? 20_000);
      return r.ok && r.w && r.h ? { w: r.w, h: r.h } : null;
    },
    running: () => [...workers].filter(w => w.job).length,
    stop() {
      stopped = true;
      for (const j of queue.splice(0)) j.reject(new ImageError('busy', 'stopped'));
      for (const w of [...workers]) { drop(w); w.child.kill('SIGKILL'); }
    },
  };
}

const HEIC_TOOLS: [string, (i: string, o: string) => string[]][] = process.platform === 'darwin'
  ? [['/usr/bin/sips', (i, o) => ['-s', 'format', 'png', i, '--out', o]]]
  : [['heif-dec', (i, o) => [i, o]], ['heif-convert', (i, o) => [i, o]]];

/** macOS always has sips. On Linux this works when libheif's tools are installed. */
async function heicToPng(data: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'deck-heic-'));
  try {
    const src = path.join(dir, 'in.heic'), dst = path.join(dir, 'out.png');
    await fsp.writeFile(src, data, { mode: 0o600 });
    for (const [bin, args] of HEIC_TOOLS) {
      const code = await new Promise<number>(resolve => {
        const child = spawn(bin, args(src, dst), { stdio: 'ignore', timeout: 30_000, killSignal: 'SIGKILL', env: childEnv(), cwd: dir, ...(signal ? { signal } : {}) });
        child.on('error', () => resolve(-1));
        child.on('exit', c => resolve(c ?? -1));
      });
      if (code !== 0) continue;
      const st = await fsp.stat(dst).catch(() => null);
      if (st && st.size <= 256 << 20) return await fsp.readFile(dst);
    }
    throw new ImageError('refused', 'no HEIC decoder here');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------- images inside a transcript */

export interface ImageSpan { start: number; end: number; mime: string }

/**
 * Byte ranges of the base64 payloads of the image blocks in one JSON line, in document order. Walks the structure without decoding,
 * so a 4 MB line costs a few memchr calls. Claude Code repeats some images in `toolUseResult.file.base64`; those count only when the
 * line has no ordinary image block.
 */
export function findImageBlocks(b: Buffer): ImageSpan[] {
  interface Frame { array: boolean; key: string; expectKey: boolean; type?: string; media?: string; data?: [number, number]; base64?: [number, number] }
  const blocks: ImageSpan[] = [], extras: ImageSpan[] = [];
  const stack: Frame[] = [];
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    const top = stack[stack.length - 1];
    if (c === 0x7b || c === 0x5b) {
      if (stack.length > 200) break;
      stack.push({ array: c === 0x5b, key: '', expectKey: c === 0x7b });
    } else if (c === 0x7d || c === 0x5d) {
      const f = stack.pop();
      if (f?.type === 'base64' && f.data && f.media?.startsWith('image/')) blocks.push({ start: f.data[0], end: f.data[1], mime: normMime(f.media) });
      else if (f?.base64 && f.type?.startsWith('image/')) extras.push({ start: f.base64[0], end: f.base64[1], mime: normMime(f.type) });
    } else if (c === 0x2c) {
      if (top && !top.array) top.expectKey = true;
    } else if (c === 0x22) {
      const start = i + 1;
      let end = start;
      for (;;) {
        end = b.indexOf(0x22, end);
        if (end < 0) return blocks.length ? blocks : extras; // cut off inside a string
        let slashes = 0;
        while (b[end - 1 - slashes] === 0x5c) slashes++;
        if (slashes % 2 === 0) break;
        end++;
      }
      i = end;
      if (!top || top.array) continue;
      if (top.expectKey) { top.key = end - start <= 16 ? latin(b, start, end) : ''; top.expectKey = false; continue; }
      if (top.key === 'type' && end - start <= 64) top.type = latin(b, start, end);
      else if (top.key === 'media_type' && end - start <= 64) top.media = latin(b, start, end);
      else if (top.key === 'data') top.data = [start, end];
      else if (top.key === 'base64') top.base64 = [start, end];
    }
  }
  return blocks.length ? blocks : extras;
}

/** Strict: junk in the middle gives null instead of a shorter image. */
function decodeBase64(b: Buffer): Buffer | null {
  let n = b.length;
  if (b.includes(0x5c)) { // "\/" is legal JSON
    const s = b.toString('latin1').replace(/\\\//g, '/');
    return s.includes('\\') ? null : decodeBase64(Buffer.from(s, 'latin1'));
  }
  while (n > 0 && b[n - 1] === 0x3d) n--;
  const out = Buffer.from(b.toString('latin1', 0, n), 'base64');
  return b.length > 0 && out.length === Math.floor((n * 3) / 4) ? out : null;
}

/* ---------------------------------------------------------- thumb cache */

class ThumbCache {
  private readonly dir: string;
  private readonly cap: number;
  private files = new Map<string, { size: number; touched: number }>(); // oldest first
  private total = 0;
  private scanned: Promise<void> | undefined;
  private evicting: Promise<void> | undefined;
  constructor(dir: string, cap: number) { this.dir = dir; this.cap = cap; }

  private fileOf(key: string): string { return path.join(this.dir, key.slice(0, 2), `${key}.webp`); }

  private scan(): Promise<void> {
    return (this.scanned ??= (async () => {
      const found: { key: string; size: number; touched: number }[] = [];
      for (const d of await fsp.readdir(this.dir).catch(() => [] as string[])) {
        if (!/^[0-9a-f]{2}$/.test(d)) continue;
        for (const name of await fsp.readdir(path.join(this.dir, d)).catch(() => [] as string[])) {
          const full = path.join(this.dir, d, name), st = await fsp.lstat(full).catch(() => null);
          if (!st?.isFile()) continue;
          if (/^[0-9a-f]{64}\.webp$/.test(name)) found.push({ key: name.slice(0, 64), size: st.size, touched: st.mtimeMs });
          else if (Date.now() - st.mtimeMs > 3_600_000) await fsp.rm(full, { force: true }); // left behind by a crash
        }
      }
      const fresh = this.files;
      this.files = new Map();
      this.total = 0;
      for (const f of found.sort((a, z) => a.touched - z.touched)) if (!fresh.has(f.key)) this.note(f.key, f.size, f.touched);
      for (const [k, v] of fresh) this.note(k, v.size, v.touched);
    })());
  }
  private note(key: string, size: number, touched: number): void {
    this.total += size - (this.files.get(key)?.size ?? 0);
    this.files.delete(key);
    this.files.set(key, { size, touched });
  }

  async get(key: string): Promise<Buffer | null> {
    const file = this.fileOf(key), data = await fsp.readFile(file).catch(() => null);
    if (!data || sniffImage(data) !== 'image/webp') return null;
    const now = Date.now(), last = this.files.get(key)?.touched ?? 0;
    this.note(key, data.length, Math.max(last, 1));
    if (now - last > 3_600_000) { this.note(key, data.length, now); fsp.utimes(file, now / 1000, now / 1000).catch(() => {}); }
    return data;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const file = this.fileOf(key), tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fsp.writeFile(tmp, data, { mode: 0o600 });
    await fsp.rename(tmp, file);
    this.note(key, data.length, Date.now());
    await this.scan();
    if (this.total > this.cap) await (this.evicting ??= this.evict().finally(() => { this.evicting = undefined; }));
  }
  private async evict(): Promise<void> {
    for (const [k, f] of this.files) { // sees what is added meanwhile, at its end
      if (this.total <= this.cap * 0.8) break;
      this.files.delete(k);
      this.total -= f.size;
      await fsp.rm(this.fileOf(k), { force: true });
    }
  }
}

/* --------------------------------------------------------------- service */

type Loc =
  | { k: 'block'; file: string; offset: number; length: number; index: number; mime: string; name: string }
  | { k: 'file' | 'upload'; path: string; name: string };

const PREFIX = { block: 'b', file: 'f', upload: 'u' } as const;
const LOC_CAP = 50_000;

const locKey = (l: Loc): string => (l.k === 'block' ? [l.k, l.file, l.offset, l.length, l.index] : [l.k, l.path]).join('\0');
const idOf = (l: Loc): string => PREFIX[l.k] + createHash('sha256').update(locKey(l)).digest('base64url').slice(0, 24);
const isLoc = (l: unknown): l is Loc => {
  const o = l as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || typeof o.name !== 'string') return false;
  return o.k === 'block'
    ? typeof o.file === 'string' && typeof o.mime === 'string' && [o.offset, o.length, o.index].every(n => Number.isSafeInteger(n) && (n as number) >= 0)
    : (o.k === 'file' || o.k === 'upload') && typeof o.path === 'string';
};

export interface MediaModule extends MediaService {
  /** The signal says when the caller has left. Work that nobody waits for is given up. */
  thumb(id: string, width: number, signal?: AbortSignal): Promise<{ data: Buffer; mime: string } | null>;
  thumbPath(path: string, width: number, signal?: AbortSignal): Promise<{ data: Buffer; mime: string } | null>;
  engine: ImageEngine;
  stop(): Promise<void>;
}
export interface MediaOptions { engine?: ImageEngine; cacheBytes?: number; graceMs?: number }

/** How long to not try again. The key of a thumbnail contains the file's size and times, so a changed file is tried at once. */
const AGAIN_MS: Record<ImageError['kind'], number> = { refused: 3_600_000, killed: 900_000, busy: 60_000, withdrawn: 0 };
interface Making { work: Promise<Buffer | null>; waiters: number; started: boolean; stop: AbortController; grace?: NodeJS.Timeout }

export function createMedia(config: Pick<Config, 'dataDir'>, log?: Log, opts: MediaOptions = {}): MediaModule {
  const engine = opts.engine ?? createImageEngine();
  const cache = new ThumbCache(path.join(config.dataDir, 'cache', 'thumbs'), opts.cacheBytes ?? CACHE_BYTES);
  const reads = limiter(4), thumbs = newestFirst(4);
  const graceMs = opts.graceMs ?? 1000; // a thumbnail nobody waits for any more may still finish: most do, and then it is there on the way back
  const locs = new Map<string, Loc>(); // least recently registered first
  const spans = new Map<string, ImageSpan>(); // id -> payload range, absolute in the file
  const inflight = new Map<string, Making>();
  const failed = new Map<string, number>(); // thumb key -> when to try again

  /* Ids are hashes, so a restart would forget where they point, and a tab that stayed open across an update would lose its older
     images. The index keeps id -> location on disk. */
  const indexFile = path.join(config.dataDir, 'media', 'index.jsonl');
  const pending = new Map<string, Loc>();
  const onDisk = new Set<string>();
  let flushTimer: NodeJS.Timeout | undefined;
  let writing: Promise<void> = Promise.resolve();
  const loaded = loadIndex();

  async function loadIndex(): Promise<void> {
    try {
      const { fh, st } = await openRegular(indexFile);
      let text: string;
      try {
        const max = 32 << 20, from = Math.max(0, Number(st.size) - max);
        text = (await readAt(fh, from, Math.min(max, Number(st.size)))).toString('utf8');
        if (from > 0) text = text.slice(text.indexOf('\n') + 1);
      } finally { await fh.close(); }
      const old = new Map<string, Loc>();
      let lines = 0;
      for (const line of text.split('\n')) {
        if (!line) continue;
        if (++lines % 2000 === 0) await nextTick();
        try { const l: unknown = JSON.parse(line); if (isLoc(l)) { const id = idOf(l); old.delete(id); old.set(id, l); } } catch { /* a torn line */ }
      }
      const keep = [...old].slice(-LOC_CAP);
      for (const [id] of keep) onDisk.add(id);
      const now = [...locs];
      locs.clear();
      for (const [id, l] of [...keep, ...now]) { locs.delete(id); locs.set(id, l); }
      if (lines > LOC_CAP * 2 || st.size > 32n << 20n) {
        const tmp = `${indexFile}.${randomBytes(4).toString('hex')}.tmp`;
        await fsp.writeFile(tmp, keep.map(([, l]) => `${JSON.stringify(l)}\n`).join(''), { mode: 0o600 });
        await fsp.rename(tmp, indexFile);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log?.warn('media index could not be read');
    }
  }
  function flush(): void {
    flushTimer = undefined;
    writing = writing.then(() => loaded).then(async () => {
      const fresh = [...pending].filter(([id]) => !onDisk.has(id));
      pending.clear();
      if (!fresh.length) return;
      for (const [id] of fresh) onDisk.add(id);
      await fsp.mkdir(path.dirname(indexFile), { recursive: true, mode: 0o700 });
      await fsp.appendFile(indexFile, fresh.map(([, l]) => `${JSON.stringify(l)}\n`).join(''), { mode: 0o600 });
    }).catch(() => log?.warn('media index could not be written'));
  }
  function register(l: Loc): string {
    const id = idOf(l);
    const known = locs.delete(id);
    locs.set(id, l);
    if (!known) {
      pending.set(id, l);
      flushTimer ??= setTimeout(flush, 500).unref();
      if (locs.size > LOC_CAP) for (const old of locs.keys()) { locs.delete(old); spans.delete(old); if (locs.size <= LOC_CAP) break; }
    }
    return id;
  }
  async function lookup(id: string): Promise<Loc | undefined> {
    const l = locs.get(id);
    if (l) return l;
    await loaded;
    return locs.get(id);
  }

  async function withBlockFile<T>(l: Extract<Loc, { k: 'block' }>, fn: (fh: FileHandle) => Promise<T>): Promise<T | null> {
    const { fh, st } = await openRegular(l.file);
    try {
      return l.length > 0 && l.length <= MAX_RANGE && st.size >= BigInt(l.offset + l.length) ? await fn(fh) : null;
    } finally { await fh.close(); }
  }
  /** The range is either the whole JSON line, with `index` counting its image blocks, or exactly one base64 payload. */
  async function locate(id: string, l: Extract<Loc, { k: 'block' }>, fh: FileHandle): Promise<ImageSpan | null> {
    const known = spans.get(id);
    if (known) return known;
    const buf = await readAt(fh, l.offset, l.length);
    if (buf.length !== l.length) return null;
    let at = 0;
    while (at < buf.length && (buf[at] === 0x20 || buf[at] === 0x0a || buf[at] === 0x0d)) at++;
    let span: ImageSpan | undefined;
    if (buf[at] === 0x7b || buf[at] === 0x5b) {
      const hit = findImageBlocks(buf)[l.index];
      if (hit) span = { start: l.offset + hit.start, end: l.offset + hit.end, mime: hit.mime };
    } else {
      let end = buf.length;
      if (buf[at] === 0x22) { at++; const q = buf.indexOf(0x22, at); if (q > 0) end = q; }
      span = { start: l.offset + at, end: l.offset + end, mime: normMime(l.mime) };
    }
    if (!span) return null;
    spans.set(id, span);
    return span;
  }
  async function extract(id: string, l: Extract<Loc, { k: 'block' }>): Promise<Buffer | null> {
    return withBlockFile(l, async fh => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const span = await locate(id, l, fh);
        if (!span) return null;
        if (span.end - span.start > (MAX_ORIGINAL * 4) / 3 + 4) return null;
        const data = decodeBase64(await readAt(fh, span.start, span.end - span.start));
        if (data && sniffImage(data) === normMime(l.mime)) return data;
        spans.delete(id); // the file changed under a remembered range, or it never was this image
      }
      return null;
    });
  }
  async function readImage(p: string): Promise<{ data: Buffer; mime: string; st: BigIntStats } | null> {
    const { fh, st } = await openRegular(p);
    try {
      const data = await readCapped(fh, st, MAX_ORIGINAL);
      const mime = data && sniffImage(data);
      return data && mime ? { data, mime, st } : null;
    } finally { await fh.close(); }
  }

  type ReadImage = () => Promise<{ data: Buffer; mime: string; fresh?: () => Promise<boolean> } | null>;

  async function cachedThumb(key: string, read: ReadImage, width: number, signal?: AbortSignal): Promise<Buffer | null> {
    if ((failed.get(key) ?? 0) > Date.now() || signal?.aborted) return null;
    let m = inflight.get(key);
    if (!m) inflight.set(key, m = make(key, read, width));
    return join(key, m, signal);
  }
  function make(key: string, read: ReadImage, width: number): Making {
    const stop = new AbortController(), m: Making = { work: Promise.resolve(null), waiters: 0, started: false, stop };
    m.work = (async () => {
      const hit = await cache.get(key);
      if (hit) return hit;
      try {
        // One slot for reading and decoding together, so that a long gallery does not sit in memory while it waits for a worker.
        return await thumbs(async () => {
          m.started = true;
          const src = await withDeadline(read(), 20_000, 'Reading the image', stop.signal);
          if (!src) throw new ImageError('refused', 'not an image');
          const data = await engine.thumb(src.data, src.mime, width, stop.signal);
          if (!src.fresh || await withDeadline(src.fresh(), 8000, 'Reading the file')) await cache.put(key, data).catch(() => log?.warn('thumbnail could not be cached'));
          return data;
        }, stop.signal);
      } catch (e) {
        if (!stop.signal.aborted) {
          failed.delete(key);
          failed.set(key, Date.now() + AGAIN_MS[e instanceof ImageError ? e.kind : 'busy']);
          if (failed.size > 2000) failed.delete(failed.keys().next().value!);
        }
        return null;
      }
    })().finally(() => { clearTimeout(m.grace); if (inflight.get(key) === m) inflight.delete(key); });
    return m;
  }
  function join(key: string, m: Making, signal?: AbortSignal): Promise<Buffer | null> {
    m.waiters++;
    clearTimeout(m.grace);
    if (!signal) return m.work;
    return new Promise(resolve => {
      const left = (): void => { resolve(null); if (--m.waiters === 0) abandon(key, m); };
      signal.addEventListener('abort', left, { once: true });
      void m.work.then(data => { signal.removeEventListener('abort', left); resolve(data); });
    });
  }
  function abandon(key: string, m: Making): void {
    const giveUp = (): void => { if (inflight.get(key) === m) inflight.delete(key); m.stop.abort(); };
    if (m.started) m.grace = setTimeout(giveUp, graceMs).unref(); else giveUp();
  }
  const hashKey = (...parts: (string | number | bigint | Buffer)[]): string => {
    const h = createHash('sha256');
    for (const p of [THUMB_VERSION, ...parts]) h.update(Buffer.isBuffer(p) ? p : String(p)).update('\0');
    return h.digest('hex');
  };
  const clampWidth = (w: number): number => Math.min(2048, Math.max(16, Math.round(Number.isFinite(w) ? w : 320)));
  const asThumb = (data: Buffer | null): { data: Buffer; mime: string } | null => (data ? { data, mime: 'image/webp' } : null);
  const stamp = (st: BigIntStats): string => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');

  async function thumbPath(p: string, width: number, signal?: AbortSignal): Promise<{ data: Buffer; mime: string } | null> {
    if (!path.isAbsolute(p) || p.includes('\0')) return null;
    const w = clampWidth(width);
    try {
      const st = await withDeadline(fsp.stat(p, { bigint: true }), 8000, 'Reading the file');
      if (!st.isFile()) return null;
      const key = hashKey('file', p, stamp(st), w);
      return asThumb(await cachedThumb(key, async () => {
        const img = await readImage(p);
        return img && { data: img.data, mime: img.mime, fresh: async () => stamp(await fsp.stat(p, { bigint: true })) === stamp(st) };
      }, w, signal));
    } catch { return null; }
  }

  async function blockThumb(id: string, l: Extract<Loc, { k: 'block' }>, width: number, signal?: AbortSignal): Promise<{ data: Buffer; mime: string } | null> {
    const w = clampWidth(width);
    // Three samples identify the line: it starts with its parent's uuid and ends with its own.
    const sample = await reads(() => withDeadline(withBlockFile(l, async fh => Buffer.concat(await Promise.all(
      [0, Math.floor(l.length / 2), Math.max(0, l.length - 1024)].map(at => readAt(fh, l.offset + at, Math.min(1024, l.length - at)))))), 10_000, 'Reading'));
    if (!sample) return null;
    const key = hashKey('block', l.file, l.offset, l.length, l.index, l.mime, sample, w);
    return asThumb(await cachedThumb(key, async () => { const data = await extract(id, l); return data && { data, mime: normMime(l.mime) }; }, w, signal));
  }

  const base = (o: { ts: number; source: SourceRef; itemId?: string; how: MediaRef['how'] }): Pick<MediaRef, 'ts' | 'source' | 'how'> & { itemId?: string } =>
    ({ ts: o.ts, source: o.source, how: o.how, ...(o.itemId === undefined ? {} : { itemId: o.itemId }) });

  return {
    engine,
    isImagePath,
    block(o) {
      const id = register({ k: 'block', file: o.file, offset: o.offset, length: o.length, index: o.index, mime: o.mime, name: o.name });
      return { id, origin: 'block', name: o.name, mime: normMime(o.mime), ...(o.bytes === undefined ? {} : { bytes: o.bytes }), ...base(o) };
    },
    file(o) {
      const name = path.basename(o.path);
      const id = register({ k: 'file', path: o.path, name });
      return { id, origin: 'file', name, path: o.path, mime: imageMimeFromName(name) ?? 'application/octet-stream', ...base(o) };
    },
    upload(o) {
      const id = register({ k: 'upload', path: o.path, name: o.name });
      return { id, origin: 'upload', name: o.name, path: o.path, mime: o.mime, ts: o.ts, source: { sid: '' }, how: 'sent' };
    },
    async original(id) {
      const l = await lookup(id);
      if (!l) return null;
      try {
        return await reads(() => withDeadline((async () => {
          if (l.k === 'block') { const data = await extract(id, l); return data && { data, mime: normMime(l.mime), name: l.name }; }
          const img = await readImage(l.path);
          return img && { data: img.data, mime: img.mime, name: l.name };
        })(), 20_000, 'Reading the image'));
      } catch { return null; }
    },
    async thumb(id, width, signal) {
      const l = await lookup(id);
      if (!l) return null;
      try { return l.k === 'block' ? await blockThumb(id, l, width, signal) : await thumbPath(l.path, width, signal); } catch { return null; }
    },
    thumbPath,
    async measure(ref) {
      const l = await lookup(ref.id);
      if (!l) return ref;
      try {
        await reads(() => withDeadline((async () => {
          if (l.k === 'block') {
            if (l.length > 16 << 20) return;
            await withBlockFile(l, async fh => {
              const span = await locate(ref.id, l, fh);
              if (!span) return;
              const n = span.end - span.start;
              const tail = (await readAt(fh, Math.max(span.start, span.end - 2), Math.min(2, n))).toString('latin1');
              ref.bytes ??= Math.floor((n * 3) / 4) - (tail.endsWith('==') ? 2 : tail.endsWith('=') ? 1 : 0);
              const head = Buffer.from((await readAt(fh, span.start, Math.min(n, 256 << 10))).toString('latin1'), 'base64');
              const s = sniffImage(head) === normMime(l.mime) ? imageSize(head) : null;
              if (s) { ref.w = s.w; ref.h = s.h; }
            });
            return;
          }
          let opened: { fh: FileHandle; st: BigIntStats };
          try { opened = await openRegular(l.path); } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR' || e instanceof SpecialFileError) ref.exists = false;
            return;
          }
          try {
            ref.exists = true;
            ref.bytes = Number(opened.st.size);
            const head = await readAt(opened.fh, 0, Math.min(Number(opened.st.size), 256 << 10));
            const mime = sniffImage(head);
            if (mime) ref.mime = mime;
            const s = imageSize(head, mime);
            if (s) { ref.w = s.w; ref.h = s.h; }
          } finally { await opened.fh.close(); }
        })(), 10_000, 'Measuring'));
      } catch { /* what is known already is enough */ }
      return ref;
    },
    async stop() {
      if (!opts.engine) engine.stop();
      clearTimeout(flushTimer);
      flush();
      await writing;
    },
  };
}

/* ---------------------------------------------------------------- routes */

const YEAR = 'private, max-age=31536000, immutable';

/** Transcript blocks and uploads never change. A file on disk does (agents overwrite screenshots), so it is revalidated. */
const cacheFor = (id: string): string => (id.startsWith(PREFIX.file) ? 'private, no-cache' : YEAR);

export function sendBytes(ctx: Ctx, data: Buffer, o: { mime: string; cache: string; name?: string; download?: boolean }): void {
  const { req, res } = ctx;
  const etag = `"${createHash('sha256').update(data).digest('base64url').slice(0, 27)}"`;
  setHeaders(res, { ...SANDBOX_HEADERS, ETag: etag, 'Cache-Control': o.cache });
  if (etagMatches(req.headers['if-none-match'], etag)) { res.statusCode = 304; res.end(); return; }
  setHeaders(res, { 'Content-Type': o.mime, 'Content-Length': data.length });
  if (o.name) res.setHeader('Content-Disposition', contentDisposition(o.download ? 'attachment' : 'inline', o.name));
  res.statusCode = 200;
  res.end(data);
}

export const widthParam = (ctx: Ctx): number => {
  const raw = ctx.query.get('w');
  const w = raw === null ? 320 : Number(raw);
  if (!Number.isFinite(w) || w <= 0) throw new HttpError(400, 'bad-width', 'The width must be a number');
  return w;
};

export function register(router: Router, services: Pick<Services, 'media'>): void {
  const idParam = (ctx: Ctx): string => {
    const id = ctx.params.id ?? '';
    if (!/^[bfu][\w-]{24}$/.test(id)) throw new HttpError(404, 'not-found', 'No such image');
    return id;
  };
  router.on('GET', 'media/:id', async ctx => {
    const id = idParam(ctx);
    const m = await services.media.original(id);
    if (!m) throw new HttpError(404, 'not-found', 'This image is no longer there');
    sendBytes(ctx, m.data, { mime: m.mime, cache: cacheFor(id), name: m.name, download: ctx.query.has('download') });
    return undefined;
  });
  router.on('GET', 'media/:id/thumb', async ctx => {
    const id = idParam(ctx);
    const t = await (services.media as MediaModule).thumb(id, widthParam(ctx), whileWanted(ctx.res));
    if (!t) throw new HttpError(404, 'not-found', 'No thumbnail for this image');
    sendBytes(ctx, t.data, { mime: t.mime, cache: cacheFor(id) });
    return undefined;
  });
}
