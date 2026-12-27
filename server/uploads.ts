// Uploads: streamed to <data>/uploads/<yyyy-mm-dd>/<random>-<safe name>, then checked by their bytes. Images Claude Code cannot take
// (HEIC, TIFF, BMP, AVIF, or more than 8,000 px on a side) are converted here, so that what the person attached is what Claude sees.

import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import type { UploadResult } from '../shared/types.ts';
import { HttpError, type Config, type Log, type MediaService, type Router, type Services, type UploadService } from './services.ts';
import { createImageEngine, extOf, imageMimeFromName, imageSize, limiter, mimeFromName, readAt, sniffImage, type ImageEngine, type MediaModule } from './claude/media.ts';
import { decodeText } from './files.ts';

export const MAX_UPLOAD = 64 << 20;
const MAX_SIDE = 8000; // Claude Code's limit
const KEEP_MS = 30 * 86_400_000;
const IDLE_MS = 60_000;
const MULTIPART_OVERHEAD = 256 << 10;
const ACCEPTED = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const CONVERTED = new Set(['image/heic', 'image/tiff', 'image/bmp', 'image/avif']);

const tooLarge = (): HttpError => new HttpError(413, 'too-large', `Files can be up to ${MAX_UPLOAD >> 20} MB`);

/* ----------------------------------------------------------------- names */

// Controls, and the marks that make a name read differently from what it is (bidi overrides, zero width, tags).
const INVISIBLE = /[\p{Cc}\p{Cs}\p{Co}\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;
const EXT = /\.(?:tar\.)?[A-Za-z0-9]{1,12}$/;

function splitExt(name: string): [stem: string, ext: string] {
  const ext = EXT.exec(name)?.[0] ?? '';
  return ext && ext.length < name.length ? [name.slice(0, -ext.length), ext] : [name, ''];
}
function clip(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s) <= maxBytes) return s;
  let out = '', n = 0;
  for (const c of s) {
    if ((n += Buffer.byteLength(c)) > maxBytes) break;
    out += c;
  }
  return out;
}
const lastPart = (name: string): string => name.split(/[/\\]/).filter(p => p && p !== '.' && p !== '..').pop() ?? '';

/** What the person sees. Keeps spaces and emoji. */
export function displayName(name: string): string {
  const clean = lastPart(name).normalize('NFC').replace(/[\t\r\n\u2028\u2029]+/g, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  const [stem, ext] = splitExt(clean);
  return `${clip(stem, 180).trim()}${ext}` || 'file';
}

/** What goes on disk: letters and digits of any script and a few marks, no spaces, so an `@path` or a shell never needs quoting. */
export function safeName(name: string): string {
  const [stem, ext] = splitExt(lastPart(name).normalize('NFC').replace(/[\s.]+$/, ''));
  const safe = stem.replace(INVISIBLE, '-').replace(/[^\p{L}\p{N}\p{M}._@+=-]+/gu, '-').replace(/-{2,}/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.\p{M}]+/u, '');
  return `${clip(safe, 100).replace(/[-.]+$/, '') || 'file'}${ext}`;
}

const IMAGE_EXTS: Record<string, string[]> = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg', 'jfif'], 'image/gif': ['gif'], 'image/webp': ['webp'], 'image/svg+xml': ['svg'],
  'image/heic': ['heic', 'heif'], 'image/tiff': ['tif', 'tiff'], 'image/bmp': ['bmp'], 'image/avif': ['avif'],
};

/** Claude Code goes by the extension, so it has to agree with the bytes. */
export function withRightExt(name: string, mime: string): string {
  const right = IMAGE_EXTS[mime], isImageName = imageMimeFromName(name) !== undefined;
  if (right) {
    if (right.includes(extOf(name))) return name;
    return `${isImageName ? splitExt(name)[0] : name}.${right[0]}`;
  }
  return isImageName ? `${name}.${mime.startsWith('text/') ? 'txt' : 'bin'}` : name;
}

/** By bytes; the name only chooses among types the bytes allow. */
export function sniffMime(head: Buffer, name: string, partial: boolean): string {
  const image = sniffImage(head);
  if (image) return image;
  const named = mimeFromName(name), magic = head.toString('latin1', 0, 5);
  if (magic === '%PDF-') return 'application/pdf';
  if (magic.startsWith('PK\x03\x04')) return named?.startsWith('application/vnd.openxml') ? named : 'application/zip';
  if (head[0] === 0x1f && head[1] === 0x8b) return 'application/gzip';
  const textual = !!named && /^text\/|^application\/(json|xml|yaml|toml|x-ndjson)$/.test(named);
  if (decodeText(head, partial)) return textual ? named : 'text/plain';
  return named && !textual && !named.startsWith('image/') ? named : 'application/octet-stream';
}

/* ------------------------------------------------------------- multipart */

export interface FilePart { name: string; body: AsyncIterable<Buffer> }

/** The one file in a multipart form. Other fields are skipped. */
export async function readMultipart(chunks: AsyncIterable<Buffer>, boundary: string): Promise<FilePart> {
  const it = chunks[Symbol.asyncIterator]();
  const delim = Buffer.from(`\r\n--${boundary}`);
  let buf: Buffer = Buffer.from('\r\n'); // so the first boundary looks like the others
  const bad = (msg: string): HttpError => new HttpError(400, 'bad-form', msg);
  const more = async (): Promise<void> => {
    const r = await it.next();
    if (r.done) throw bad('The upload was cut off');
    buf = buf.length ? Buffer.concat([buf, r.value]) : r.value;
  };
  const until = async (mark: Buffer | string, max: number): Promise<Buffer> => {
    for (let from = 0; ;) {
      const at = buf.indexOf(mark, from);
      if (at >= 0) { const out = buf.subarray(0, at); buf = buf.subarray(at + mark.length); return out; }
      if (buf.length > max) throw bad('The form could not be read');
      from = Math.max(0, buf.length - mark.length);
      await more();
    }
  };
  /** Just after a boundary: the headers of the next part, or null at the end. */
  const headers = async (): Promise<string | null> => {
    while (buf.length < 2) await more();
    if (buf[0] === 0x2d && buf[1] === 0x2d) return null;
    await until('\r\n', 1024);
    while (buf.length < 2) await more();
    if (buf[0] === 0x0d && buf[1] === 0x0a) { buf = buf.subarray(2); return ''; }
    return (await until('\r\n\r\n', 16 << 10)).toString('utf8');
  };
  const nextFile = async (): Promise<string | null> => {
    for (;;) {
      const h = await headers();
      if (h === null) return null;
      const name = partFileName(h);
      if (name !== null) return name;
      await until(delim, 1 << 20);
    }
  };

  await until(delim, 64 << 10);
  const name = await nextFile();
  if (name === null) throw bad('There is no file in the form');
  async function* body(): AsyncGenerator<Buffer> {
    for (;;) {
      const at = buf.indexOf(delim);
      if (at >= 0) {
        const last = buf.subarray(0, at);
        buf = buf.subarray(at + delim.length);
        if (last.length) yield last;
        if (await nextFile() !== null) throw bad('Send one file at a time');
        return;
      }
      const ready = buf.length - (delim.length - 1); // the rest may be the start of the boundary
      if (ready > 0) {
        const out = buf.subarray(0, ready);
        buf = buf.subarray(ready);
        yield out;
      }
      await more();
    }
  }
  return { name, body: body() };
}

function partFileName(headers: string): string | null {
  const line = headers.split('\r\n').find(l => /^content-disposition\s*:/i.test(l)) ?? '';
  const ext = /;\s*filename\*\s*=\s*utf-8'[^']*'([^;\s]+)/i.exec(line);
  if (ext) { try { return decodeURIComponent(ext[1]!); } catch { /* use the plain one */ } }
  const quoted = /;\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(line);
  if (quoted) return quoted[1]!.replace(/\\(["\\])/g, '$1').replace(/%22/g, '"').replace(/%0d|%0a/gi, ' ');
  const bare = /;\s*filename\s*=\s*([^;\s"]+)/i.exec(line);
  return bare ? bare[1]! : null;
}

export function multipartBoundary(contentType: string | undefined): string | null {
  if (!/^multipart\/form-data\s*;/i.test(contentType ?? '')) return null;
  const m = /;\s*boundary\s*=\s*(?:"([^"]{1,200})"|([^;\s]{1,200}))/i.exec(contentType!);
  return m?.[1] ?? m?.[2] ?? null;
}

/* --------------------------------------------------------------- service */

export interface UploadsModule extends UploadService {
  /** `body` is written as it arrives. The name is untrusted. */
  saveStream(name: string, body: AsyncIterable<Uint8Array>): Promise<UploadResult>;
  /** Removes uploads older than 30 days. Returns how many. */
  cleanup(now?: number): Promise<number>;
  stop(): void;
}

export function createUploads(config: Pick<Config, 'dataDir'>, log: Log | undefined, media: MediaService, engine?: ImageEngine, o: { keepMs?: () => number } = {}): UploadsModule {
  const root = path.join(config.dataDir, 'uploads');
  const images = engine ?? (media as Partial<MediaModule>).engine ?? createImageEngine();
  const processing = limiter(2); // each may hold a whole image in memory
  let active = 0;

  async function dayDir(): Promise<string> {
    const d = new Date(), two = (n: number): string => String(n).padStart(2, '0');
    const dir = path.join(root, `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async function receive(tmp: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    const fh = await fsp.open(tmp, 'wx', 0o600);
    try {
      let size = 0;
      for await (const chunk of body) {
        if ((size += chunk.length) > MAX_UPLOAD) throw tooLarge();
        for (let off = 0; off < chunk.length;) off += (await fh.write(chunk, off, chunk.length - off)).bytesWritten;
      }
    } finally { await fh.close(); }
  }

  async function inspect(tmp: string, name: string): Promise<{ mime: string; data?: Buffer }> {
    const fh = await fsp.open(tmp, 'r');
    let head: Buffer, size: number;
    try { head = await readAt(fh, 0, 256 << 10); size = (await fh.stat()).size; } finally { await fh.close(); }
    const mime = sniffMime(head, name, size > head.length);
    if (CONVERTED.has(mime)) {
      try {
        return { mime: 'image/png', data: (await images.convert(await fsp.readFile(tmp), mime, 'png', MAX_SIDE)).data };
      } catch {
        log?.info('an uploaded image could not be converted and was kept as it is');
        return { mime };
      }
    }
    if (!ACCEPTED.has(mime)) return { mime };
    const whole = async (): Promise<Buffer> => fsp.readFile(tmp);
    let dims = imageSize(head, mime);
    if (!dims && size > head.length) {
      try { dims = await images.size(await whole()); } catch { return { mime }; } // cannot tell right now
    }
    if (!dims) return { mime: 'application/octet-stream' }; // starts like an image and is not one
    if (dims.w <= MAX_SIDE && dims.h <= MAX_SIDE) return { mime };
    const to = mime === 'image/jpeg' ? 'jpeg' : mime === 'image/webp' ? 'webp' : 'png';
    try {
      return { mime: `image/${to}`, data: (await images.convert(await whole(), mime, to, MAX_SIDE)).data };
    } catch {
      throw new HttpError(422, 'bad-image', `This image is ${dims.w} by ${dims.h} pixels and could not be made smaller`);
    }
  }

  async function saveStream(name: string, body: AsyncIterable<Uint8Array>): Promise<UploadResult> {
    active++;
    let tmp: string | undefined;
    try {
      const dir = await dayDir(), id = randomBytes(5).toString('hex');
      tmp = path.join(dir, `.${id}.part`);
      await receive(tmp, body);
      const part = tmp, { mime, data } = await processing(() => inspect(part, name));
      const file = path.join(dir, `${id}-${withRightExt(safeName(name), mime)}`);
      if (data) await fsp.writeFile(file, data, { mode: 0o600, flag: 'wx' });
      else await fsp.rename(tmp, file);
      const bytes = data?.length ?? (await fsp.stat(file)).size;
      const shown = withRightExt(displayName(name), mime);
      const result: UploadResult = { path: file, name: shown, bytes, mime };
      if (ACCEPTED.has(mime) || mime === 'image/svg+xml') result.media = await media.measure(media.upload({ path: file, name: shown, mime, ts: Date.now() }));
      return result;
    } finally {
      active--;
      if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async function cleanup(now = Date.now()): Promise<number> {
    let removed = 0;
    for (const day of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!day.isDirectory() || !/^\d{4}-\d\d-\d\d$/.test(day.name)) continue;
      const dir = path.join(root, day.name);
      for (const f of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!f.isFile()) continue;
        const p = path.join(dir, f.name), st = await fsp.lstat(p).catch(() => null);
        const age = st ? now - st.mtimeMs : 0;
        if (age > (o.keepMs?.() ?? KEEP_MS) || (f.name.endsWith('.part') && age > 86_400_000)) { await fsp.rm(p, { force: true }).catch(() => {}); removed++; }
      }
      await fsp.rmdir(dir).catch(() => {}); // only when empty
    }
    return removed;
  }
  const tidy = (): void => { cleanup().then(n => { if (n) log?.info(`removed ${n} old uploads`); }, () => log?.warn('old uploads could not be removed')); };
  const soon = setTimeout(tidy, 30_000).unref(), daily = setInterval(tidy, 86_400_000).unref();

  return {
    saveStream, cleanup,
    save: (name, _mime, data) => saveStream(name, (async function* () { yield data; })()),
    busy: () => active > 0,
    stop() { clearTimeout(soon); clearInterval(daily); },
  };
}

/* ---------------------------------------------------------------- routes */

const headerName = (h: string | string[] | undefined): string => {
  const raw = Array.isArray(h) ? h[0] ?? '' : h ?? '';
  try { return decodeURIComponent(raw); } catch { return raw; }
};

async function* withIdleLimit(it: AsyncIterator<Buffer>, ms: number): AsyncGenerator<Buffer> {
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError(408, 'stalled', 'The upload stopped arriving')), ms); });
    const r = await Promise.race([it.next(), late]).finally(() => clearTimeout(timer));
    if (r.done) return;
    yield r.value;
  }
}

export function register(router: Router, services: Pick<Services, 'uploads'>, o: { idleMs?: number } = {}): void {
  router.on('POST', 'uploads', async ctx => {
    const { req, res } = ctx;
    const uploads = services.uploads as UploadService & Partial<Pick<UploadsModule, 'saveStream'>>;
    const boundary = multipartBoundary(req.headers['content-type']);
    const it = req.iterator({ destroyOnReturn: false }) as AsyncIterator<Buffer>;
    let waiting = false; // the sender stalled or left, so the iterator is stuck in next()
    try {
      if (/^multipart\//i.test(req.headers['content-type'] ?? '') && !boundary) throw new HttpError(400, 'bad-form', 'The form has no boundary');
      if (Number(req.headers['content-length'] ?? 0) > MAX_UPLOAD + (boundary ? MULTIPART_OVERHEAD : 0)) throw tooLarge();
      const chunks = withIdleLimit(it, o.idleMs ?? IDLE_MS);
      const part = boundary ? await readMultipart(chunks, boundary) : { name: headerName(req.headers['x-file-name']), body: chunks };
      if (uploads.saveStream) return await uploads.saveStream(part.name, part.body);
      const all: Buffer[] = [];
      let size = 0;
      for await (const c of part.body) { if ((size += c.length) > MAX_UPLOAD) throw tooLarge(); all.push(c); }
      return await uploads.save(part.name, req.headers['content-type'], Buffer.concat(all));
    } catch (e) {
      const gone = req.destroyed && !req.readableEnded;
      waiting = gone || (e instanceof HttpError && e.status === 408);
      if (!res.headersSent) res.setHeader('Connection', 'close'); // the router reads on for a moment so the sender sees the answer
      throw gone && !(e instanceof HttpError) ? new HttpError(400, 'aborted', 'The upload was cut off') : e;
    } finally {
      // Without this a form's last bytes would stay unread, and the next request on the connection would wait for ever.
      if (!waiting) { await it.return?.(); req.resume(); }
    }
  });
}
