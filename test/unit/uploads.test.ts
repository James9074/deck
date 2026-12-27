import { execFileSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { safePath } from '../../shared/composer.ts';
import type { UploadResult } from '../../shared/types.ts';
import { createRouter, securityHeaders } from '../../server/router.ts';
import type { Log, Services } from '../../server/services.ts';
import { createMedia, sniffImage, type MediaModule } from '../../server/claude/media.ts';
import { MAX_UPLOAD, createUploads, displayName, multipartBoundary, readMultipart, register, safeName, sniffMime, withRightExt, type UploadsModule } from '../../server/uploads.ts';

const log: Log = { info() {}, warn() {}, error() {} };
let tmp: string, media: MediaModule, png: Buffer;
const cleanups: (() => unknown)[] = [];
const solid = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: '#aa5500' } });

beforeAll(async () => {
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'deck-up-')));
  media = createMedia({ dataDir: path.join(tmp, 'media') }, log);
  png = await solid(40, 30).png().toBuffer();
});
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  await media.stop();
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

let n = 0, dataDir: string, uploads: UploadsModule;
beforeEach(() => {
  dataDir = path.join(tmp, `d${n++}`);
  uploads = createUploads({ dataDir }, log, media);
  cleanups.push(() => uploads.stop());
});
const onDisk = async (): Promise<string[]> => (await fsp.readdir(path.join(dataDir, 'uploads'), { recursive: true, withFileTypes: true }).catch(() => [])).filter(e => e.isFile()).map(e => e.name);
const code = (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (e: { status?: number; code?: string }) => `${e.status} ${e.code}`);

describe('names', () => {
  it('on disk: no separators, spaces, controls, leading dots or dashes, and the extension stays', () => {
    for (const [given, want] of [
      ['notes.pdf', 'notes.pdf'], ['My Holiday Photo.JPG', 'My-Holiday-Photo.JPG'], ['../../../etc/passwd', 'passwd'], ['..\\..\\evil.exe', 'evil.exe'], ['/abs/path/x.txt', 'x.txt'], ['C:\\Users\\j\\a b.txt', 'a-b.txt'],
      ['a\nb\0c\x1b[31m.txt', 'a-b-c-31m.txt'], ['.env', 'env'], ['--rm -rf.sh', 'rm-rf.sh'], ['..', 'file'], ['', 'file'], ['   ', 'file'], ['///', 'file'], ['$(touch x);`id`&.png', 'touch-x-id.png'], ['"quoted" \'name\'.md', 'quoted-name.md'],
      ['日本語 メモ.txt', '日本語-メモ.txt'], ['e\u0301.txt', 'é.txt'], ['😀.png', 'file.png'], ['party 🎉 time.gif', 'party-time.gif'], ['\u202egnp.exe', 'gnp.exe'], ['archive.tar.gz', 'archive.tar.gz'], ['a..b...txt', 'a.b.txt'], ['x.', 'x'], ['no-ext', 'no-ext'],
      ['logo@2x.png', 'logo@2x.png'], ['a [1] (2) {3}.csv', 'a-1-2-3.csv'], ['%2e%2e%2fx', '2e-2e-2fx'], ['\ud800.txt', 'file.txt'],
    ]) expect(safeName(given!), JSON.stringify(given)).toBe(want);
  });
  it('on disk: length limited in bytes, keeping the extension', () => {
    for (const given of [`${'a'.repeat(400)}.jpeg`, `${'語'.repeat(300)}.jpeg`, `${'x '.repeat(300)}.jpeg`]) {
      const s = safeName(given);
      expect(Buffer.byteLength(s)).toBeLessThanOrEqual(110);
      expect(s.endsWith('.jpeg')).toBe(true);
      expect(s).not.toContain('\ufffd');
    }
    expect(safeName(`a.${'b'.repeat(300)}`).length).toBeLessThanOrEqual(110);
  });
  it('never unsafe, whatever comes in', () => {
    let seed = 42;
    const rnd = (k: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % k;
    const pool = ['/', '\\', '.', '..', '-', ' ', '\n', '\r', '\t', '\0', '\x1b', '\x9b', '"', "'", '$', '`', 'a', 'é', '語', '😀', '\u202e', '\u200b', '\ud83d', '%', '~', '@', '.png', '#', '\u0301'];
    for (let i = 0; i < 3000; i++) {
      const s = Array.from({ length: rnd(12) }, () => pool[rnd(pool.length)]).join(''), safe = safeName(s), shown = displayName(s);
      expect(safe, JSON.stringify(s)).toMatch(/^[\p{L}\p{N}_@+=][\p{L}\p{N}\p{M}._@+=-]*$/u);
      expect(safePath(`/x/${safe}`)).not.toBeNull();
      expect(shown.length).toBeGreaterThan(0);
      expect(shown).not.toMatch(/[\p{Cc}\p{Cs}\u202e/\\]/u);
    }
  });
  it('shown: as given, minus what cannot be seen', () => {
    expect(displayName('party 🎉 time (1).gif')).toBe('party 🎉 time (1).gif');
    expect(displayName('a\nb\tc.txt')).toBe('a b c.txt');
    expect(displayName('\u202egnp.exe')).toBe('gnp.exe');
    expect(displayName('../x/y.txt')).toBe('y.txt');
    expect(displayName('')).toBe('file');
    expect(displayName(`${'😀'.repeat(200)}.png`)).toMatch(/^(😀){45}\.png$/u);
  });
  it('agree with the bytes', () => {
    for (const [name, mime, want] of [['a.png', 'image/png', 'a.png'], ['a.png', 'image/jpeg', 'a.jpg'], ['A.JPEG', 'image/jpeg', 'A.JPEG'], ['IMG_1.HEIC', 'image/png', 'IMG_1.png'], ['blob', 'image/png', 'blob.png'], ['report.txt', 'image/gif', 'report.txt.gif'],
      ['a.png', 'text/plain', 'a.png.txt'], ['a.png', 'application/octet-stream', 'a.png.bin'], ['a.ts', 'text/plain', 'a.ts'], ['a.svg', 'image/svg+xml', 'a.svg']]) expect(withRightExt(name!, mime!), name).toBe(want);
  });
});

describe('types come from bytes', () => {
  it('sniffs', () => {
    const s = (b: string | Buffer, name: string): string => sniffMime(Buffer.from(b as string), name, false);
    expect(s(png, 'x.txt')).toBe('image/png');
    expect(s('%PDF-1.7', 'x.txt')).toBe('application/pdf');
    expect(s('PK\x03\x04', 'x.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(s('PK\x03\x04', 'x.png')).toBe('application/zip');
    expect(s(Buffer.from([0x1f, 0x8b, 8]), 'x')).toBe('application/gzip');
    expect(s('a,b\n', 'x.csv')).toBe('text/csv');
    expect(s('# hi', 'x.md')).toBe('text/markdown');
    expect(s('{}', 'x.json')).toBe('application/json');
    expect(s('export {}', 'x.ts')).toBe('text/plain');
    expect(s('words', 'x.pdf')).toBe('text/plain');
    expect(s(Buffer.from([0, 1, 2]), 'x.png')).toBe('application/octet-stream');
    expect(s(Buffer.from([0, 1, 2]), 'x.mp4')).toBe('video/mp4');
    expect(s('', 'x')).toBe('text/plain');
  });
});

describe('multipart', () => {
  const B = 'X-boundary';
  const part = (headers: string, body: Buffer | string): Buffer => Buffer.concat([Buffer.from(`--${B}\r\n${headers}\r\n\r\n`), Buffer.from(body as string), Buffer.from('\r\n')]);
  const form = (...parts: Buffer[]): Buffer => Buffer.concat([...parts, Buffer.from(`--${B}--\r\n`)]);
  async function* chunked(b: Buffer, size: number): AsyncGenerator<Buffer> { for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size); }
  const read = async (b: Buffer, size = 7): Promise<[string, Buffer]> => { const p = await readMultipart(chunked(b, size), B), all: Buffer[] = []; for await (const c of p.body) all.push(c); return [p.name, Buffer.concat(all)]; };
  const FILE = 'Content-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: application/octet-stream';

  it('gives the file, however the stream is cut', async () => {
    const tricky = Buffer.concat([Buffer.from(`\r\n--${B.slice(0, -1)}\r\n--\r\n\r\n--X-bound`), png, Buffer.from('\r\n')]);
    const b = form(part('Content-Disposition: form-data; name="other"', 'value'), part(FILE, tricky), part('Content-Disposition: form-data; name="after"', 'x'));
    for (const size of [1, 2, 3, 5, 16, 100, 1 << 20]) {
      const [name, body] = await read(b, size);
      expect(name).toBe('a.bin');
      expect(body.equals(tricky), `chunks of ${size}`).toBe(true);
    }
    expect((await read(form(part(FILE, ''))))[1].length).toBe(0);
    expect((await read(Buffer.concat([Buffer.from('preamble\r\n'), form(part(FILE, 'x'))])))[1].toString()).toBe('x');
  });
  it('reads names as browsers write them', async () => {
    for (const [h, want] of [['filename="caf\u00e9 \ud83d\ude00.png"', 'café 😀.png'], ['filename="a%22b.txt"', 'a"b.txt'], ['filename="a\\"b.txt"', 'a"b.txt'], ['filename=plain.txt', 'plain.txt'], ['filename="x.txt"; filename*=UTF-8\'\'na%C3%AFve%20%F0%9F%98%80.txt', 'naïve 😀.txt'], ['filename="a%0D%0Ab"', 'a  b'], ['filename=""', '']]) {
      expect((await read(form(part(`Content-Disposition: form-data; name="f"; ${h}`, 'x'))))[0], h).toBe(want);
    }
  });
  it('refuses what is not one complete file', async () => {
    const bad = [form(part('Content-Disposition: form-data; name="x"', 'v')), form(part(FILE, 'a'), part(FILE, 'b')), form(part(FILE, 'abc')).subarray(0, -20), Buffer.from('no boundary at all'), Buffer.alloc(0), Buffer.alloc(200_000, 'p'), form(part(`${FILE}\r\nX: ${'h'.repeat(30_000)}`, 'x'))];
    for (const b of bad) expect(await code(read(b, 4096))).toBe('400 bad-form');
  });
  it('finds the boundary', () => {
    expect(multipartBoundary('multipart/form-data; boundary=abc')).toBe('abc');
    expect(multipartBoundary('Multipart/Form-Data; charset=x; Boundary="a b"')).toBe('a b');
    for (const t of ['multipart/form-data', 'text/plain; boundary=x', undefined, 'multipart/mixed; boundary=x']) expect(multipartBoundary(t)).toBeNull();
  });
});

describe('saving', () => {
  it('a file: dated folder, random prefix, private', async () => {
    const r = await uploads.save('My notes 🎉.md', 'image/png', Buffer.from('# hi'));
    const d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    expect(r).toEqual({ path: r.path, name: 'My notes 🎉.md', bytes: 4, mime: 'text/markdown' });
    expect(r.path).toMatch(new RegExp(`^${path.join(dataDir, 'uploads', day)}/[0-9a-f]{10}-My-notes\\.md$`));
    expect(await fsp.readFile(r.path, 'utf8')).toBe('# hi');
    expect((await fsp.stat(r.path)).mode & 0o777).toBe(0o600);
    expect((await fsp.stat(path.dirname(r.path))).mode & 0o777).toBe(0o700);
    expect(safePath(r.path)).toBe(r.path);
  });

  it('an image: measured, with a thumbnail', async () => {
    const r = await uploads.save('shot.png', undefined, png);
    expect(r).toMatchObject({ mime: 'image/png', bytes: png.length, name: 'shot.png', media: { origin: 'upload', w: 40, h: 30, how: 'sent', mime: 'image/png', path: r.path, name: 'shot.png' } });
    expect((await media.original(r.media!.id))!.data.equals(png)).toBe(true);
    expect((await media.thumb(r.media!.id, 20))!.mime).toBe('image/webp');
  });

  it('two uploads of the same name never meet', async () => {
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => uploads.save('a.txt', undefined, Buffer.from(String(i)))));
    expect(new Set(all.map(r => r.path)).size).toBe(20);
    expect(await Promise.all(all.map(r => fsp.readFile(r.path, 'utf8')))).toEqual(all.map((_, i) => String(i)));
    expect(uploads.busy()).toBe(false);
  });

  it('renames an image to what it is, and does not believe a name', async () => {
    const jpg = await solid(9, 9).jpeg().toBuffer();
    const a = await uploads.save('image.png', 'image/png', jpg);
    expect([a.mime, a.name, path.extname(a.path)]).toEqual(['image/jpeg', 'image.jpg', '.jpg']);
    const b = await uploads.save('x.png', 'image/png', Buffer.from('<html><script>'));
    expect([b.mime, b.name, b.media]).toEqual(['text/plain', 'x.png.txt', undefined]);
    const c = await uploads.save('broken.png', undefined, png.subarray(0, 18)); // the right start and nothing else
    expect([c.mime, c.media]).toEqual(['application/octet-stream', undefined]);
    const d = await uploads.save('v.svg', undefined, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    expect([d.mime, d.name, d.media?.mime]).toEqual(['image/svg+xml', 'v.svg', 'image/svg+xml']);
  });

  it('converts tiff, bmp and avif to png', async () => {
    const bmp = Buffer.alloc(54 + 8); // 2 by 1, 24 bit
    bmp.write('BM', 0, 'latin1'); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(2, 18); bmp.writeInt32LE(1, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
    Buffer.from([1, 2, 3, 4, 5, 6]).copy(bmp, 54);
    for (const [name, data, w, h] of [['Scan 1.tiff', await solid(33, 22).tiff().toBuffer(), 33, 22], ['x.avif', await solid(64, 48).avif().toBuffer(), 64, 48], ['paint.bmp', bmp, 2, 1]] as const) {
      const r = await uploads.save(name, undefined, data);
      expect(r, name).toMatchObject({ mime: 'image/png', name: name.replace(/\.\w+$/, '.png'), media: { w, h } });
      const out = await fsp.readFile(r.path);
      expect([sniffImage(out), out.length, path.extname(r.path)]).toEqual(['image/png', r.bytes, '.png']);
      expect((await fsp.stat(r.path)).mode & 0o777).toBe(0o600);
      if (name === 'paint.bmp') expect([...await sharp(out).removeAlpha().raw().toBuffer()]).toEqual([3, 2, 1, 6, 5, 4]);
    }
    expect((await onDisk()).filter(f => !f.endsWith('.png'))).toEqual([]); // no originals or parts left behind
  });

  it.runIf(process.platform === 'darwin')('converts heic to png', async () => {
    const src = path.join(tmp, 'h.jpg'), heic = path.join(tmp, 'h.heic');
    await fsp.writeFile(src, await solid(120, 80).withMetadata({ orientation: 6 }).jpeg().toBuffer());
    execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', src, '--out', heic], { stdio: 'ignore' });
    const r = await uploads.save('IMG_0001.HEIC', 'image/heic', await fsp.readFile(heic));
    expect(r).toMatchObject({ mime: 'image/png', name: 'IMG_0001.png', media: { w: 80, h: 120 } });
  });

  it('keeps an image it cannot convert', async () => {
    const data = Buffer.concat([Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic'), Buffer.alloc(200)]);
    const r = await uploads.save('odd.heic', undefined, data);
    expect([r.mime, r.name, r.media, r.bytes]).toEqual(['image/heic', 'odd.heic', undefined, data.length]);
  });

  it('scales down what is over 8,000 pixels on a side, in its own format', async () => {
    const meta = async (r: UploadResult) => { const m = await sharp(r.path).metadata(); return [m.format, m.width, m.height, r.media?.w, r.media?.h]; };
    expect(await meta(await uploads.save('wide.png', undefined, await solid(9000, 90).png().toBuffer()))).toEqual(['png', 8000, 80, 8000, 80]);
    expect(await meta(await uploads.save('tall.jpg', undefined, await solid(90, 9000).jpeg().toBuffer()))).toEqual(['jpeg', 80, 8000, 80, 8000]);
    expect(await meta(await uploads.save('w.webp', undefined, await solid(16000, 160).webp().toBuffer()))).toEqual(['webp', 8000, 80, 8000, 80]);
    const exact = await solid(8000, 10).png().toBuffer(), r = await uploads.save('exact.png', undefined, exact);
    expect((await fsp.readFile(r.path)).equals(exact)).toBe(true); // untouched
    const turned = await solid(9000, 90).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    expect(await meta(await uploads.save('turned.jpg', undefined, turned))).toEqual(['jpeg', 80, 8000, 80, 8000]);
  });

  it('recognizes a photo behind a megabyte of metadata', async () => {
    const icc = Buffer.concat([Buffer.from([0xff, 0xe2, 0xfd, 0xe8]), Buffer.alloc(0xfde6)]);
    const behind = (jpg: Buffer): Buffer => Buffer.concat([jpg.subarray(0, 2), ...Array<Buffer>(20).fill(icc), jpg.subarray(2)]);
    const small = behind(await solid(120, 80).jpeg().toBuffer()), r = await uploads.save('edited.jpg', undefined, small);
    expect([r.mime, r.name, r.bytes]).toEqual(['image/jpeg', 'edited.jpg', small.length]);
    const wide = await uploads.save('pano.jpg', undefined, behind(await solid(9000, 90).jpeg().toBuffer()));
    expect(await sharp(wide.path).metadata()).toMatchObject({ format: 'jpeg', width: 8000, height: 80 });
  });

  it('does not hold up everything else for a hostile header', async () => {
    const exifs = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(8 << 20, Buffer.from('\xff\xe1\x00\x0aExif\0\0\0\0', 'latin1'))]);
    let last = performance.now(), worst = 0;
    const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
    const r = await uploads.save('a.jpg', undefined, exifs);
    clearInterval(timer);
    expect([r.mime, r.name, r.media]).toEqual(['application/octet-stream', 'a.jpg.bin', undefined]);
    expect(Math.max(worst, performance.now() - last)).toBeLessThan(1000);
  });

  it('refuses pixel bombs and leaves nothing behind', async () => {
    const bomb = Buffer.from(png);
    bomb.writeUInt32BE(60_000, 16); bomb.writeUInt32BE(60_000, 20);
    const t0 = performance.now();
    expect(await code(uploads.save('bomb.png', undefined, bomb))).toBe('422 bad-image');
    expect(performance.now() - t0).toBeLessThan(3000);
    const cut = (await solid(9000, 500).png({ compressionLevel: 0 }).toBuffer()).subarray(0, 100_000);
    expect(await code(uploads.save('cut.png', undefined, cut))).toBe('422 bad-image');
    expect(await onDisk()).toEqual([]);
    expect(uploads.busy()).toBe(false);
  });

  it('stops at 64 MB without keeping the rest in memory', async () => {
    const chunk = Buffer.alloc(1 << 20);
    let pulled = 0;
    async function* endless(): AsyncGenerator<Buffer> { for (;;) { pulled++; yield chunk; } }
    expect(await code(uploads.saveStream('big.bin', endless()))).toBe('413 too-large');
    expect(pulled).toBe(65);
    expect(await onDisk()).toEqual([]);
    async function* exact(): AsyncGenerator<Buffer> { for (let i = 0; i < 64; i++) yield chunk; }
    expect((await uploads.saveStream('exact.bin', exact())).bytes).toBe(MAX_UPLOAD);
  });

  it('removes the part when the source fails', async () => {
    async function* broken(): AsyncGenerator<Buffer> { yield Buffer.from('abc'); throw new Error('line went dead'); }
    await expect(uploads.saveStream('x', broken())).rejects.toThrow('line went dead');
    expect(await onDisk()).toEqual([]);
    expect(uploads.busy()).toBe(false);
  });
});

describe('cleanup', () => {
  it('removes what is older than 30 days, and only inside dated folders', async () => {
    const root = path.join(dataDir, 'uploads'), old = new Date(Date.now() - 31 * 86_400_000), recent = new Date(Date.now() - 29 * 86_400_000);
    const put = async (rel: string, at: Date): Promise<void> => { const p = path.join(root, rel); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, 'x'); await fsp.utimes(p, at, at); };
    await put('2020-01-01/a-old.txt', old); await put('2020-01-01/b-old.txt', old); await put('2020-01-02/a-old.txt', old); await put('2020-01-02/b-new.txt', recent); await put('2020-01-02/.c.part', new Date(Date.now() - 2 * 86_400_000));
    await put('2020-01-02/.d.part', new Date()); await put('notes/old.txt', old); await put('old.txt', old);
    const outside = path.join(dataDir, 'outside.txt');
    await fsp.writeFile(outside, 'x'); await fsp.utimes(outside, old, old);
    await fsp.symlink(outside, path.join(root, '2020-01-02/link')); await fsp.symlink(dataDir, path.join(root, '2020-01-03'));
    expect(await uploads.cleanup()).toBe(4);
    expect((await fsp.readdir(root)).sort()).toEqual(['2020-01-02', '2020-01-03', 'notes', 'old.txt']);
    expect((await fsp.readdir(path.join(root, '2020-01-02'))).sort()).toEqual(['.d.part', 'b-new.txt', 'link']);
    expect(await fsp.readFile(outside, 'utf8')).toBe('x');
    expect(await uploads.cleanup()).toBe(0);
  });
  it('is fine with no uploads at all', async () => { expect(await uploads.cleanup()).toBe(0); });
});

describe('route', () => {
  let base: string, port: number;
  beforeEach(async () => {
    const router = createRouter(log);
    register(router, { uploads } as unknown as Services, { idleMs: 300 });
    const server = http.createServer((req, res) => { const url = new URL(req.url!, 'http://h'); securityHeaders(res, 'api'); void router.dispatch(req, res, url, url.pathname.slice(1)); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}/uploads`;
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
  });
  const post = (body: BodyInit, headers: Record<string, string> = {}): Promise<Response> => fetch(base, { method: 'POST', body, headers });
  const raw = (body: Buffer, name: string, headers: Record<string, string> = {}): Promise<Response> => post(new Uint8Array(body), { 'x-file-name': encodeURIComponent(name), ...headers });
  const until = async (ok: () => boolean | Promise<boolean>): Promise<void> => { for (let i = 0; i < 300 && !(await ok()); i++) await new Promise(r => setTimeout(r, 10)); expect(await ok()).toBe(true); };

  it('takes a raw body with an encoded name', async () => {
    const r = await raw(png, 'Screen Shot 📷 at 10:30.png', { 'content-type': 'text/html' });
    expect(r.status).toBe(200);
    const u = await r.json() as UploadResult;
    expect(u).toMatchObject({ name: 'Screen Shot 📷 at 10:30.png', mime: 'image/png', bytes: png.length, media: { w: 40, h: 30 } });
    expect((await fsp.readFile(u.path)).equals(png)).toBe(true);
    expect(await onDisk()).toHaveLength(1);
  });

  it('keeps names inside the uploads folder', async () => {
    for (const name of ['../../../../tmp/evil.txt', '/etc/cron.d/x', '..%2f..%2fx', 'a\r\nb.txt', '\0', '.ssh', '..', '~/.zshrc']) {
      const u = await (await raw(Buffer.from('x'), name)).json() as UploadResult;
      expect(path.dirname(path.dirname(u.path)), name).toBe(path.join(dataDir, 'uploads'));
      expect(path.basename(u.path)).toMatch(/^[0-9a-f]{10}-[\w.@+=-]+$/);
    }
    for (const h of ['%E0%A4%A', '%', '']) expect((await post('x', { 'x-file-name': h })).status).toBe(200);
    expect((await post('x')).status).toBe(200); // no name at all
  });

  it('takes a form, and the connection stays usable', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(() => agent.destroy());
    const sockets = new Set<unknown>();
    for (let i = 0; i < 3; i++) {
      const body = Buffer.concat([Buffer.from('--q\r\nContent-Disposition: form-data; name="file"; filename="a b.png"\r\nContent-Type: image/png\r\n\r\n'), png, Buffer.from('\r\n--q--\r\nepilogue that nobody reads'.padEnd(5000))]);
      const u = await new Promise<UploadResult>((resolve, reject) => {
        const req = http.request({ port, host: '127.0.0.1', path: '/uploads', method: 'POST', agent, headers: { 'content-type': 'multipart/form-data; boundary=q', 'content-length': body.length } }, res => {
          const all: Buffer[] = [];
          res.on('data', (c: Buffer) => all.push(c)).on('end', () => resolve(JSON.parse(Buffer.concat(all).toString()) as UploadResult));
        });
        req.on('socket', s => sockets.add(s)).on('error', reject).setTimeout(5000, () => reject(new Error('stuck')));
        req.write(body.subarray(0, 200));
        setTimeout(() => req.end(body.subarray(200)), 20);
      });
      expect(u).toMatchObject({ name: 'a b.png', bytes: png.length });
    }
    expect(sockets.size).toBe(1);
    const form = new FormData();
    form.append('note', 'hello'); form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'é "q" 😀.png');
    expect(await (await post(form)).json()).toMatchObject({ name: 'é "q" 😀.png', bytes: png.length, mime: 'image/png' });
  });

  it('refuses what is too large, and the sender hears about it', async () => {
    const declared = await raw(Buffer.alloc(MAX_UPLOAD + 1), 'big');
    expect([declared.status, (await declared.json() as { error: string }).error]).toEqual([413, 'too-large']);
    async function* chunks(): AsyncGenerator<Uint8Array> { for (let i = 0; i < 66; i++) yield new Uint8Array(1 << 20); }
    const streamed = await fetch(base, { method: 'POST', body: chunks() as unknown as BodyInit, duplex: 'half' } as RequestInit);
    expect(streamed.status).toBe(413);
    expect(await onDisk()).toEqual([]);
  });

  it('forgets an upload that breaks off or stalls', async () => {
    const start = (): net.Socket => { const s = net.connect(port, '127.0.0.1'); s.write('POST /uploads HTTP/1.1\r\nHost: h\r\nx-file-name: a.txt\r\nContent-Length: 1000\r\n\r\nsome of it'); return s; };
    const gone = start();
    gone.on('error', () => {});
    await until(() => uploads.busy());
    gone.destroy();
    await until(async () => !uploads.busy() && (await onDisk()).length === 0);
    const slow = start();
    expect(await new Promise<string>(resolve => { slow.once('data', d => resolve(String(d))); })).toContain('HTTP/1.1 408');
    slow.destroy();
    await until(async () => !uploads.busy() && (await onDisk()).length === 0);
  });

  it('refuses forms without a file or a boundary', async () => {
    expect((await post('x', { 'content-type': 'multipart/form-data' })).status).toBe(400);
    const form = new FormData();
    form.append('note', 'hello');
    expect((await post(form)).status).toBe(400);
    const two = new FormData();
    two.append('a', new Blob(['1']), '1.txt'); two.append('b', new Blob(['2']), '2.txt');
    expect([(await post(two)).status, await onDisk()]).toEqual([400, []]);
  });
});
