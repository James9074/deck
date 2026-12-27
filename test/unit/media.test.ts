import { execFileSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRouter, securityHeaders } from '../../server/router.ts';
import type { Log, Services } from '../../server/services.ts';
import {
  ImageError, contentDisposition, createImageEngine, createMedia as newMedia, etagMatches, findImageBlocks, imageSize, isImagePath, limiter, newestFirst, openRegular, register,
  sniffImage, type ImageEngine, type MediaModule,
} from '../../server/claude/media.ts';
import type { MediaRef } from '../../shared/types.ts';

const log: Log = { info() {}, warn() {}, error() {} };
const SOURCE = { sid: 's1' };
let tmp: string, engine: ImageEngine;
let png: Buffer, jpeg: Buffer, gif: Buffer, webp: Buffer;
const cleanups: (() => unknown)[] = [];

const made: MediaModule[] = [];
const createMedia = (...args: Parameters<typeof newMedia>): MediaModule => { const m = newMedia(...args); made.push(m); return m; };
const solid = (w: number, h: number, background = '#c02040') => sharp({ create: { width: w, height: h, channels: 3, background } });

beforeAll(async () => {
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'deck-media-')));
  engine = createImageEngine();
  png = await solid(400, 300).png().toBuffer();
  jpeg = await solid(200, 100, '#2040c0').jpeg().toBuffer();
  gif = await solid(60, 40).gif().toBuffer();
  webp = await solid(80, 20).webp().toBuffer();
});
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  for (const m of made) await m.stop(); // writes what is pending, so that nothing appears while the folder is removed
  engine.stop();
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

let n = 0, dir: string, media: MediaModule;
beforeEach(async () => {
  dir = path.join(tmp, `t${n++}`);
  await fsp.mkdir(dir);
  media = createMedia({ dataDir: path.join(dir, 'data') }, log, { engine });
});

const fileRef = (p: string): MediaRef => media.file({ path: p, ts: 1, source: SOURCE, how: 'read' });
const put = async (name: string, data: Buffer | string): Promise<string> => { const p = path.join(dir, name); await fsp.writeFile(p, data); return p; };

/** A transcript line with images, the way Claude Code writes it, in either key order. */
const imageBlock = (data: Buffer, mime: string, dataFirst = false) => ({
  type: 'image', source: dataFirst ? { data: data.toString('base64'), media_type: mime, type: 'base64' } : { type: 'base64', media_type: mime, data: data.toString('base64') },
});
const userLine = (...content: unknown[]): string => JSON.stringify({ parentUuid: 'p-1', type: 'user', message: { role: 'user', content }, uuid: 'u-1' });

async function transcript(lines: string[]): Promise<{ file: string; at: { offset: number; length: number }[] }> {
  const at: { offset: number; length: number }[] = [];
  let offset = 0;
  for (const l of lines) { const length = Buffer.byteLength(l); at.push({ offset, length }); offset += length + 1; }
  return { file: await put('s.jsonl', `${lines.join('\n')}\n`), at };
}
const blockRef = (file: string, r: { offset: number; length: number }, index: number, mime: string, line = 0): MediaRef =>
  media.block({ file, line, ...r, index, mime, name: `Image ${index + 1}`, ts: 5, source: SOURCE, how: 'pasted' });

/** A PNG whose header claims any size, with almost no pixel data. */
function claimedPng(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, i) => { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), out.length - 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1; ihdr[9] = 0; // 1 bit gray
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(1000))), chunk('IEND', Buffer.alloc(0))]);
}
/** The best of three, because the machine may be busy with something else. */
const quickest = (work: () => unknown): number => Math.min(...[1, 2, 3].map(() => { const t0 = performance.now(); work(); return performance.now() - t0; }));
const until = async (ok: () => boolean): Promise<void> => { for (let i = 0; i < 500 && !ok(); i++) await new Promise(r => setTimeout(r, 10)); expect(ok()).toBe(true); };
const segment = (marker: number, body: Buffer): Buffer => { const b = Buffer.alloc(4); b[0] = 0xff; b[1] = marker; b.writeUInt16BE(body.length + 2, 2); return Buffer.concat([b, body]); };
/** A JPEG with more segments right after its start. */
const withSegments = (jpg: Buffer, ...extra: Buffer[]): Buffer => Buffer.concat([jpg.subarray(0, 2), ...extra, jpg.subarray(2)]);
const elapsed = async <T>(work: Promise<T>): Promise<{ value: T; ms: number }> => { const t0 = performance.now(); return { value: await work, ms: performance.now() - t0 }; };

describe('sniffing', () => {
  it('goes by bytes, never by name', async () => {
    expect([png, jpeg, gif, webp].map(sniffImage)).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    expect(sniffImage(await solid(8, 8).avif().toBuffer())).toBe('image/avif');
    expect(sniffImage(await solid(8, 8).tiff().toBuffer())).toBe('image/tiff');
    expect(sniffImage(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic'))).toBe('image/heic');
    expect(sniffImage(Buffer.from('\0\0\0\x18ftypmif1\0\0\0\0mif1avif'))).toBe('image/avif');
    expect(sniffImage(Buffer.from('\0\0\0\x18ftypisom\0\0\0\0mp42isom'))).toBeNull();
    for (const s of ['', 'a', 'BM', 'BMW drivers and their cars, a study in color', '<html><svg></svg></html>', 'GIF', 'II*', '<!DOCTYPE html><script>alert(1)</script>']) expect(sniffImage(Buffer.from(s)), s).toBeNull();
  });

  it('finds svg behind a prolog, comments and a doctype', () => {
    for (const s of ['<svg xmlns="x"/>', '﻿  <?xml version="1.0"?>\n<!-- hi > there -->\n<!DOCTYPE svg PUBLIC "a" "b">\n<svg>', '<svg:svg>', '<!DOCTYPE svg [<!ENTITY a "b">]><svg/>']) expect(sniffImage(Buffer.from(s)), s).toBe('image/svg+xml');
    expect(sniffImage(Buffer.from('<svgx/>'))).toBeNull();
    expect(sniffImage(Buffer.from(`<!DOCTYPE ${' '.repeat(5000)}`))).toBeNull();
  });

  it('knows image paths by extension', () => {
    for (const p of ['/a.png', '/a/B.JPEG', '/x.heic', '/y.svg', '/z.bmp']) expect(isImagePath(p), p).toBe(true);
    for (const p of ['/a.ts', '/png', '/.png', '/a.png/b', '/a.ico']) expect(isImagePath(p), p).toBe(false);
  });

  it('measures from the header', async () => {
    expect(imageSize(png)).toEqual({ w: 400, h: 300 });
    expect(imageSize(jpeg)).toEqual({ w: 200, h: 100 });
    expect(imageSize(gif)).toEqual({ w: 60, h: 40 });
    expect(imageSize(webp)).toEqual({ w: 80, h: 20 });
    expect(imageSize(await solid(33, 17).webp({ lossless: true }).toBuffer())).toEqual({ w: 33, h: 17 });
    expect(imageSize(await sharp({ create: { width: 30, height: 10, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 0.5 } } }).webp().toBuffer())).toEqual({ w: 30, h: 10 });
    expect(imageSize(await solid(64, 48).avif().toBuffer())).toEqual({ w: 64, h: 48 });
    expect(imageSize(await solid(64, 48).tiff().toBuffer())).toEqual({ w: 64, h: 48 });
    expect(imageSize(await solid(200, 100).withMetadata({ orientation: 6 }).jpeg().toBuffer())).toEqual({ w: 100, h: 200 });
    expect(imageSize(Buffer.from('<svg width="120" height="60px"/>'))).toEqual({ w: 120, h: 60 });
    expect(imageSize(Buffer.from('<svg viewBox="0 0 24 12"/>'))).toEqual({ w: 24, h: 12 });
    expect(imageSize(Buffer.from('<svg/>'))).toBeNull();
  });

  it('reads an svg root tag the way a parser would', () => {
    const s = (svg: string) => imageSize(Buffer.from(svg), 'image/svg+xml');
    expect(s(`<?xml version="1.0"?><!-- <svg width="9" height="9"> --><!DOCTYPE svg [<!ENTITY a "]x>">\n]\n ><svg xmlns='x' width = '12.6px' data-note="a > b" height="7">`)).toEqual({ w: 13, h: 7 });
    expect(s('<svg foo:width="5" x-height="6" viewBox="0,0 , 24 12">')).toEqual({ w: 24, h: 12 });
    expect(s('<svg width="100%" height="50%" viewBox="-1 -1 30 20"/>')).toEqual({ w: 30, h: 20 });
    expect(s('<svg width="3" height="4" x="cut off')).toEqual({ w: 3, h: 4 });
    expect(s('<svg><rect width="3" height="4"/></svg>')).toBeNull();
    for (const odd of ['viewBox="0 0 Infinity 4"', 'viewBox="0 0 a b"', 'viewBox="0 0 5"', 'viewBox="0 0 -4 4"', `width="${'9'.repeat(90)}" height="${'9'.repeat(90)}${'9'.repeat(400)}"`, 'width="1.2.3" height="4"']) expect(s(`<svg ${odd}>`), odd).toBeNull();
    expect(s('<html><svg width="3" height="4"/></html>')).toBeNull();
    expect(s(`<svg:svg ${'a="1" '.repeat(50)}width="3" height="4">`)).toEqual({ w: 3, h: 4 });
  });

  it('finds the frame of a JPEG behind a lot of metadata, and turns it by the first Exif segment, as decoders do', async () => {
    const exif = (o: number): Buffer => segment(0xe1, Buffer.from([0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]));
    const plain = await solid(200, 100).jpeg().toBuffer(), icc = segment(0xe2, Buffer.alloc(65_000));
    expect(imageSize(withSegments(plain, ...Array<Buffer>(9).fill(icc)))).toEqual({ w: 200, h: 100 });
    for (const [first, second] of [[6, 1], [1, 6], [8, 3]] as const) {
      const two = withSegments(plain, exif(first), exif(second)), m = await sharp(two).metadata();
      expect(m.orientation).toBe(first);
      expect(imageSize(two), `${first} then ${second}`).toEqual(first >= 5 ? { w: 100, h: 200 } : { w: 200, h: 100 });
    }
    expect(imageSize(withSegments(plain, segment(0xe1, Buffer.from('Exif\0\0MM\0*\xff\xff\xff\xff', 'latin1'))))).toEqual({ w: 200, h: 100 }); // a directory outside the segment
    expect(imageSize(withSegments(plain, Buffer.alloc(40, 0xff)))).toEqual({ w: 200, h: 100 }); // fill bytes
    // Beyond the first megabyte only the decoder looks.
    const far = withSegments(plain, ...Array<Buffer>(20).fill(icc));
    expect(imageSize(far)).toBeNull();
    expect(await engine.size(far)).toEqual({ w: 200, h: 100 });
    expect(await engine.size(withSegments(far, exif(6)))).toEqual({ w: 100, h: 200 });
    expect(await engine.size(Buffer.alloc(5000, 1))).toBeNull();
    expect((await sharp(await engine.thumb(far, 'image/jpeg', 50)).metadata()).width).toBe(50);
  });

  it('looks at hostile headers once, and briefly', () => {
    const exifs = Buffer.alloc(4 << 20, Buffer.from('\xff\xe1\x00\x0aExif\0\0\0\0', 'latin1'));
    const sizes = Buffer.alloc(16 << 20, 'ispe');
    sizes.write('\0\0\0\x18ftypheicheicmif1', 0, 'latin1');
    const cases: [string, Buffer, number][] = [
      ['empty Exif segments', Buffer.concat([Buffer.from([0xff, 0xd8]), exifs]), 1], ['fill bytes', Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4 << 20, 0xff)]), 1],
      ['restart markers', Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4 << 20, Buffer.from([0xff, 0xd0]))]), 1], ['heic sizes', sizes, 1],
      ['doctype spaces', Buffer.from(`<!DOCTYPE${' '.repeat(16_000)}`), 100], ['doctype brackets', Buffer.from(`<!DOCTYPE [${']  '.repeat(5000)}`), 50], ['comments', Buffer.from('<!---->'.repeat(2500)), 100],
      ['svg tags', Buffer.from('<svg '.repeat(3300)), 60], ['svg quotes', Buffer.from(`<svg ${'"'.repeat(16_000)}`), 60], ['svg names', Buffer.from(`<svg ${'width'.repeat(3300)}`), 60],
    ];
    for (const [what, data, times] of cases) expect(quickest(() => { for (let i = 0; i < times; i++) { sniffImage(data); imageSize(data); imageSize(data, 'image/svg+xml'); } }), what).toBeLessThan(250);
  });

  it('never throws on cut or random bytes', () => {
    let seed = 7;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 255;
    for (const src of [png, jpeg, gif, webp]) for (let i = 0; i < 64; i++) expect(() => imageSize(src.subarray(0, i))).not.toThrow();
    for (let i = 0; i < 300; i++) {
      const b = Buffer.from(Array.from({ length: 64 }, rnd));
      for (const m of ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/avif', 'image/bmp', 'image/svg+xml']) expect(() => imageSize(b, m)).not.toThrow();
      expect(() => sniffImage(b)).not.toThrow();
    }
  });
});

describe('findImageBlocks', () => {
  const at = (line: string, i: number): string => { const s = findImageBlocks(Buffer.from(line))[i]!; return Buffer.from(line).toString('latin1', s.start, s.end); };

  it('finds payloads in document order, in either key order, nested in tool results', () => {
    const line = userLine({ type: 'text', text: 'say "hi" \\ {[' }, imageBlock(png, 'image/png'), { type: 'tool_result', content: [{ type: 'text', text: 'x' }, imageBlock(jpeg, 'image/jpeg', true)] }, imageBlock(gif, 'image/gif'));
    expect(findImageBlocks(Buffer.from(line)).map(s => s.mime)).toEqual(['image/png', 'image/jpeg', 'image/gif']);
    expect(at(line, 0)).toBe(png.toString('base64'));
    expect(at(line, 1)).toBe(jpeg.toString('base64'));
    expect(at(line, 2)).toBe(gif.toString('base64'));
  });

  it('ignores documents, and text that looks like an image block', () => {
    const line = userLine({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } }, { type: 'text', text: JSON.stringify(imageBlock(png, 'image/png')) }, imageBlock(gif, 'image/gif'));
    expect(findImageBlocks(Buffer.from(line)).map(s => s.mime)).toEqual(['image/gif']);
  });

  it('does not count the copy Claude Code keeps in toolUseResult, unless it is the only one', () => {
    const copy = { type: 'image', file: { base64: png.toString('base64'), type: 'image/png', originalSize: 1 } };
    const both = JSON.stringify({ message: { content: [{ type: 'tool_result', content: [imageBlock(png, 'image/png')] }] }, toolUseResult: copy });
    expect(findImageBlocks(Buffer.from(both))).toHaveLength(1);
    const only = JSON.stringify({ message: { content: [] }, toolUseResult: copy });
    expect(at(only, 0)).toBe(png.toString('base64'));
  });

  it('copes with escapes, spaces, cut lines and deep nesting', () => {
    const spaced = JSON.stringify(JSON.parse(userLine(imageBlock(gif, 'image/gif'))), null, 1);
    expect(findImageBlocks(Buffer.from(spaced))).toHaveLength(1);
    expect(findImageBlocks(Buffer.from(userLine({ type: 'text', text: 'ends with a slash \\\\\\' }, imageBlock(gif, 'image/gif'))))).toHaveLength(1);
    const line = userLine(imageBlock(gif, 'image/gif'), imageBlock(png, 'image/png'));
    expect(findImageBlocks(Buffer.from(line.slice(0, line.length - png.length)))).toHaveLength(1);
    expect(findImageBlocks(Buffer.from('['.repeat(5000)))).toEqual([]);
    expect(findImageBlocks(Buffer.from('not json'))).toEqual([]);
  });
});

describe('ids', () => {
  it('are stable, opaque and distinct per location', async () => {
    const other = createMedia({ dataDir: path.join(dir, 'data2') }, log, { engine });
    const p = '/Users/someone/secret/plan.png';
    expect(fileRef(p).id).toBe(other.file({ path: p, ts: 99, source: { sid: 'x' }, how: 'written' }).id);
    expect(fileRef(p).id).not.toContain('plan');
    expect(fileRef(p).id).toMatch(/^[\w-]{25}$/);
    const ids = [fileRef(p).id, fileRef(`${p}x`).id, media.upload({ path: p, name: 'plan.png', mime: 'image/png', ts: 1 }).id,
      blockRef(p, { offset: 0, length: 9 }, 0, 'image/png').id, blockRef(p, { offset: 0, length: 9 }, 1, 'image/png').id, blockRef(p, { offset: 1, length: 9 }, 0, 'image/png').id];
    expect(new Set(ids).size).toBe(ids.length);
    await other.stop();
  });

  it('survive a restart, even with a torn last line', async () => {
    const p = await put('a.png', png);
    const { file, at } = await transcript([userLine(imageBlock(gif, 'image/gif'))]);
    const a = fileRef(p), b = blockRef(file, at[0]!, 0, 'image/gif');
    await media.stop();
    await fsp.appendFile(path.join(dir, 'data/media/index.jsonl'), '{"k":"file","pa');
    expect((await fsp.stat(path.join(dir, 'data/media/index.jsonl'))).mode & 0o777).toBe(0o600);
    const engine2 = createImageEngine();
    const next = createMedia({ dataDir: path.join(dir, 'data') }, log, { engine: engine2 });
    expect((await next.original(a.id))?.data.equals(png)).toBe(true);
    expect((await next.original(b.id))?.data.equals(gif)).toBe(true);
    const before = (await fsp.readFile(path.join(dir, 'data/media/index.jsonl'), 'utf8')).length;
    next.file({ path: p, ts: 1, source: SOURCE, how: 'read' }); // known already: not written again
    await next.stop();
    expect((await fsp.readFile(path.join(dir, 'data/media/index.jsonl'), 'utf8')).length).toBe(before);
  });

  it('answer null for ids nobody handed out', async () => {
    for (const id of ['', 'f'.repeat(25), '../../etc/passwd', '__proto__']) {
      expect(await media.original(id)).toBeNull();
      expect(await media.thumb(id, 100)).toBeNull();
    }
  });
});

describe('transcript images', () => {
  it('extracts each image of a line by its range', async () => {
    const { file, at } = await transcript([userLine({ type: 'text', text: 'é😀' }), userLine({ type: 'text', text: 'two' }, imageBlock(png, 'image/png'), imageBlock(webp, 'image/webp', true)), userLine(imageBlock(jpeg, 'image/jpeg'))]);
    const refs = [blockRef(file, at[1]!, 0, 'image/png', 1), blockRef(file, at[1]!, 1, 'image/webp', 1), blockRef(file, at[2]!, 0, 'image/jpeg', 2)];
    const got = await Promise.all(refs.map(r => media.original(r.id)));
    expect(got.map(g => g!.mime)).toEqual(['image/png', 'image/webp', 'image/jpeg']);
    expect([png, webp, jpeg].every((b, i) => got[i]!.data.equals(b))).toBe(true);
    expect(got[1]!.name).toBe('Image 2');
    expect(await media.original(refs[0]!.id).then(g => g!.data.equals(png))).toBe(true); // again, from the remembered range
    expect(refs[0]).toMatchObject({ origin: 'block', mime: 'image/png', name: 'Image 1', ts: 5, how: 'pasted', source: SOURCE });
  });

  it('also takes a range that is exactly the base64, quoted or not', async () => {
    const line = userLine(imageBlock(gif, 'image/gif')), b64 = gif.toString('base64');
    const { file } = await transcript([line]);
    const start = line.indexOf(b64);
    expect((await media.original(blockRef(file, { offset: start, length: b64.length }, 0, 'image/gif').id))!.data.equals(gif)).toBe(true);
    expect((await media.original(blockRef(file, { offset: start - 1, length: b64.length + 2 }, 0, 'image/gif').id))!.data.equals(gif)).toBe(true);
  });

  it('reads only the range: a block 200 MB into a sparse file', async () => {
    const line = userLine(imageBlock(png, 'image/png')), file = path.join(dir, 'big.jsonl'), offset = 200 << 20;
    const fh = await fsp.open(file, 'w');
    await fh.write(`\n${line}\n`, offset - 1);
    await fh.close();
    const ref = blockRef(file, { offset, length: Buffer.byteLength(line) }, 0, 'image/png');
    const rss = process.memoryUsage().rss;
    const { value, ms } = await elapsed(media.original(ref.id));
    expect(value!.data.equals(png)).toBe(true);
    expect(ms).toBeLessThan(2500);
    expect(process.memoryUsage().rss - rss).toBeLessThan(80 << 20);
    expect(await media.thumb(ref.id, 64)).not.toBeNull();
  });

  it('refuses bytes that are not the declared image', async () => {
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const { file, at } = await transcript([userLine(imageBlock(html, 'image/png')), userLine(imageBlock(jpeg, 'image/png')), userLine(imageBlock(Buffer.from('<svg/>'), 'image/png'))]);
    for (const [i, r] of at.entries()) expect(await media.original(blockRef(file, r, 0, 'image/png', i).id)).toBeNull();
    for (const [i, r] of at.entries()) expect(await media.thumb(blockRef(file, r, 0, 'image/png', i).id, 100)).toBeNull();
  });

  it('refuses broken base64, missing indexes and ranges outside the file', async () => {
    const bad = userLine(imageBlock(png, 'image/png')).replace(png.toString('base64').slice(200, 210), '!!!@@@###$');
    const { file, at } = await transcript([bad, userLine(imageBlock(png, 'image/png'))]);
    expect(await media.original(blockRef(file, at[0]!, 0, 'image/png').id)).toBeNull();
    expect(await media.original(blockRef(file, at[1]!, 3, 'image/png').id)).toBeNull();
    expect(await media.original(blockRef(file, { offset: 1 << 30, length: 100 }, 0, 'image/png').id)).toBeNull();
    expect(await media.original(blockRef(file, { offset: 0, length: 0 }, 0, 'image/png').id)).toBeNull();
    expect(await media.original(blockRef(file, { offset: 0, length: 2 ** 40 }, 0, 'image/png').id)).toBeNull();
    expect(await media.original(blockRef(path.join(dir, 'none.jsonl'), at[1]!, 0, 'image/png').id)).toBeNull();
  });

  it('accepts escaped slashes and image/jpg', async () => {
    const line = userLine(imageBlock(jpeg, 'image/jpg')).replace(/\//g, '\\/').replaceAll('image\\/jpg', 'image/jpg');
    const { file, at } = await transcript([line]);
    expect(blockRef(file, at[0]!, 0, 'image/jpg').mime).toBe('image/jpeg');
    expect((await media.original(blockRef(file, at[0]!, 0, 'image/jpg').id))?.data.equals(jpeg)).toBe(true);
  });

  it('notices when the file was rewritten under a remembered range', async () => {
    const { file, at } = await transcript([userLine(imageBlock(png, 'image/png'))]);
    const ref = blockRef(file, at[0]!, 0, 'image/png');
    expect(await media.original(ref.id)).not.toBeNull();
    await fsp.writeFile(file, 'x'.repeat(at[0]!.length + 10));
    expect(await media.original(ref.id)).toBeNull();
  });

  it('makes thumbnails and measures without the pixels', async () => {
    const { file, at } = await transcript([userLine({ type: 'text', text: 'a' }, imageBlock(png, 'image/png'))]);
    const ref = blockRef(file, at[0]!, 0, 'image/png');
    expect(await media.measure(ref)).toBe(ref);
    expect(ref).toMatchObject({ w: 400, h: 300, bytes: png.length });
    const t = (await media.thumb(ref.id, 100))!;
    expect(t.mime).toBe('image/webp');
    expect(await sharp(t.data).metadata()).toMatchObject({ format: 'webp', width: 100, height: 75 });
  });
});

describe('thumbnails', () => {
  const size = async (p: string, w: number) => { const t = await media.thumbPath(p, w); if (!t) return null; const m = await sharp(t.data).metadata(); return [m.width, m.height]; };

  it('keep the shape, never enlarge, and clamp silly widths', async () => {
    const p = await put('a.png', png);
    expect(await size(p, 200)).toEqual([200, 150]);
    expect(await size(p, 5000)).toEqual([400, 300]);
    expect(await size(p, -4)).toEqual([16, 12]);
    expect(await size(p, Number.NaN)).toEqual([320, 240]);
    expect(await size(await put('tall.png', await solid(20, 9000).png().toBuffer()), 20)).toEqual([9, 4096]);
  });

  it('stand upright (EXIF) and drop metadata', async () => {
    const left = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#ff0000' } }).png().toBuffer();
    const wide = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#0000ff' } }).composite([{ input: left, left: 0, top: 0 }])
      .jpeg({ quality: 100 }).withMetadata({ orientation: 6, exif: { IFD0: { Artist: 'Somebody' } } }).toBuffer();
    expect((await sharp(wide).metadata()).exif?.includes('Somebody')).toBe(true);
    const t = (await media.thumbPath(await put('r.jpg', wide), 100))!;
    const { data, info } = await sharp(t.data).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([100, 200]);
    const px = (x: number, y: number) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
    expect(px(50, 10)[0]).toBeGreaterThan(200); // red half on top
    expect(px(50, 190)[2]).toBeGreaterThan(200);
    expect((await sharp(t.data).metadata()).exif).toBeUndefined();
  });

  it('show the first frame of an animation', async () => {
    const frames = Buffer.concat([await solid(20, 20, '#ff0000').raw().toBuffer(), await solid(20, 20, '#0000ff').raw().toBuffer()]);
    const anim = await sharp(frames, { raw: { width: 20, height: 40, channels: 3, pageHeight: 20 } }).gif({ delay: [100, 100] }).toBuffer();
    expect((await sharp(anim).metadata()).pages).toBe(2);
    const t = (await media.thumbPath(await put('a.gif', anim), 20))!;
    const m = await sharp(t.data).metadata();
    expect([m.width, m.height, m.pages ?? 1]).toEqual([20, 20, 1]);
    const { data } = await sharp(t.data).raw().toBuffer({ resolveWithObject: true });
    expect(data[0]).toBeGreaterThan(200);
  });

  it('read bmp, tiff and avif', async () => {
    expect(await size(await put('a.bmp', bmp24(6, 4)), 6)).toEqual([6, 4]);
    expect(await size(await put('a.tiff', await solid(50, 20).tiff().toBuffer()), 25)).toEqual([25, 10]);
    expect(await size(await put('a.avif', await solid(50, 20).avif().toBuffer()), 25)).toEqual([25, 10]);
  });

  it.runIf(process.platform === 'darwin')('read heic through the system decoder', async () => {
    const src = await put('a.jpg', jpeg), heic = path.join(dir, 'a.heic');
    execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', src, '--out', heic], { stdio: 'ignore' });
    expect(sniffImage(await fsp.readFile(heic))).toBe('image/heic');
    expect(await size(heic, 100)).toEqual([100, 50]);
  });

  it('rasterize svg at the size asked for, however small or huge it says it is', async () => {
    expect(await size(await put('s.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="5"><rect width="10" height="5" fill="red"/></svg>'), 200)).toEqual([200, 100]);
    expect(await size(await put('v.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>'), 48)).toEqual([48, 48]);
    expect(await size(await put('h.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="200000" height="200000"><rect width="9" height="9"/></svg>'), 64)).toEqual([64, 64]);
    const bomb = `<!DOCTYPE svg [<!ENTITY a "${'x'.repeat(100)}">${Array.from({ length: 9 }, (_, i) => `<!ENTITY ${'bcdefghij'[i]} "${`&${'abcdefghi'[i]};`.repeat(10)}">`).join('')}]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&j;</text></svg>`;
    const { ms } = await elapsed(media.thumbPath(await put('lol.svg', bomb), 64));
    expect(ms).toBeLessThan(8000);
  });

  it('svg loads nothing from outside', async () => {
    let hits = 0;
    const server = http.createServer((_q, s) => { hits++; s.end(png); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => server.close());
    const port = (server.address() as AddressInfo).port;
    const green = await put('green.png', await solid(50, 50, '#00ff00').png().toBuffer());
    const svg = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY ext SYSTEM "file://${green}">]>
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:xi="http://www.w3.org/2001/XInclude" width="100" height="100">
      <style>@import url("http://127.0.0.1:${port}/a.css"); rect { fill: url("http://127.0.0.1:${port}/f.svg#x"), white }</style>
      <rect width="100" height="100" style="fill:#fff"/>
      <image href="file://${green}" width="50" height="50"/><image xlink:href="green.png" width="50" height="50"/><image href="${green}" y="50" width="50" height="50"/>
      <image x="50" href="http://127.0.0.1:${port}/x.png" width="50" height="50"/><xi:include href="file://${green}"/><script>alert(1)</script></svg>`;
    const t = (await media.thumbPath(await put('ext.svg', svg), 100))!;
    const { data, info } = await sharp(t.data).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let greenish = 0;
    for (let i = 0; i < data.length; i += info.channels) if (data[i + 1]! > 120 && data[i]! < 100) greenish++;
    expect(greenish).toBe(0);
    expect(hits).toBe(0);
  });

  it('refuse pixel bombs from the header alone, fast', async () => {
    for (const [w, h] of [[60_000, 60_000], [2 ** 31 - 1, 2 ** 31 - 1], [1, 2_000_000], [12_000, 12_000]] as const) {
      const p = await put(`bomb-${w}-${h}.png`, claimedPng(w, h));
      const { value, ms } = await elapsed(media.thumbPath(p, 320));
      expect(value).toBeNull();
      expect(ms).toBeLessThan(2500);
    }
    // And when our own header check is blind, libvips still has the limit.
    await expect(engine.thumb(claimedPng(60_000, 60_000), 'application/unknown', 320)).rejects.toThrow();
  });

  it('give null for truncated, empty, fake and missing images, and stay usable', async () => {
    const noisy = await sharp(Buffer.from(Array.from({ length: 300 * 300 * 3 }, (_, i) => (i * 7919) % 256)), { raw: { width: 300, height: 300, channels: 3 } }).png().toBuffer();
    const jpg = await sharp(noisy).jpeg().toBuffer();
    expect(await media.thumbPath(await put('t.png', noisy.subarray(0, noisy.length / 2 | 0)), 100)).toBeNull();
    expect(await media.thumbPath(await put('t.jpg', jpg.subarray(0, jpg.length / 2 | 0)), 100)).toBeNull();
    expect(await media.thumbPath(await put('h.png', png.subarray(0, 20)), 100)).toBeNull();
    expect(await media.thumbPath(await put('e.png', ''), 100)).toBeNull();
    expect(await media.thumbPath(await put('fake.png', '<html>hello</html>'), 100)).toBeNull();
    expect(await media.thumbPath(path.join(dir, 'none.png'), 100)).toBeNull();
    expect(await media.thumbPath('relative.png', 100)).toBeNull();
    expect(await media.thumbPath(`${dir}/a\0.png`, 100)).toBeNull();
    const huge = path.join(dir, 'sparse.png');
    await fsp.writeFile(huge, png);
    await fsp.truncate(huge, 200 << 20);
    const { value, ms } = await elapsed(media.thumbPath(huge, 100));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(2500);
    expect(await media.thumbPath(await put('ok.png', png), 100)).not.toBeNull();
  });

  it('never hang on pipes, devices, folders or link loops', async () => {
    const fifo = path.join(dir, 'p.png'), loop = path.join(dir, 'l.png');
    execFileSync('mkfifo', [fifo]);
    await fsp.symlink(loop, loop);
    for (const p of [fifo, loop, '/dev/zero', '/dev/tty', dir]) {
      const { value, ms } = await elapsed(Promise.all([media.thumbPath(p, 100), media.original(fileRef(p).id), media.thumb(fileRef(p).id, 64), media.measure(fileRef(p))]));
      expect(value.slice(0, 3)).toEqual([null, null, null]);
      expect(ms, p).toBeLessThan(2500);
    }
    expect((await media.measure(fileRef(fifo))).exists).toBe(false);
  });

  it('are cached on disk, privately, and follow the file', async () => {
    const p = await put('a.png', png);
    const first = (await media.thumbPath(p, 50))!;
    const broken: ImageEngine = { ...engine, thumb: () => Promise.reject(new Error('must not be called')) };
    const second = createMedia({ dataDir: path.join(dir, 'data') }, log, { engine: broken });
    expect((await second.thumbPath(p, 50))!.data.equals(first.data)).toBe(true);
    expect(await second.thumbPath(p, 60)).toBeNull();
    const cached = (await fsp.readdir(path.join(dir, 'data/cache/thumbs'), { recursive: true })).filter(f => f.endsWith('.webp'));
    expect(cached).toHaveLength(1);
    const file = path.join(dir, 'data/cache/thumbs', cached[0]!);
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);

    await fsp.writeFile(p, await solid(100, 100, '#00ff00').png().toBuffer());
    const after = (await media.thumbPath(p, 50))!;
    expect((await sharp(after.data).metadata()).height).toBe(50);

    await fsp.writeFile(file, 'damaged');
    await fsp.writeFile(p, png);
    expect((await media.thumbPath(p, 50))!.mime).toBe('image/webp');
    await second.stop();
  });

  it('do the work once for simultaneous requests', async () => {
    let calls = 0;
    const counting: ImageEngine = { ...engine, thumb: (d, m, w) => { calls++; return engine.thumb(d, m, w); } };
    const m = createMedia({ dataDir: path.join(dir, 'd3') }, log, { engine: counting });
    const p = await put('a.png', png);
    const all = await Promise.all(Array.from({ length: 12 }, () => m.thumbPath(p, 80)));
    expect(all.every(t => t!.data.equals(all[0]!.data))).toBe(true);
    expect(calls).toBe(1);
  });

  it('do not pile up in memory while a gallery waits', async () => {
    let now = 0, peak = 0;
    const slow: ImageEngine = { ...engine, thumb: async () => { peak = Math.max(peak, ++now); await new Promise(r => setTimeout(r, 5)); now--; return webp; } };
    const m = createMedia({ dataDir: path.join(dir, 'd6') }, log, { engine: slow });
    const p = await put('a.png', png);
    const all = await Promise.all(Array.from({ length: 40 }, (_, i) => m.thumbPath(p, 100 + i)));
    expect(all.every(Boolean)).toBe(true);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('do not retry a broken image at once', async () => {
    let calls = 0;
    const counting: ImageEngine = { ...engine, thumb: () => { calls++; return Promise.reject(new Error('no')); } };
    const m = createMedia({ dataDir: path.join(dir, 'd4') }, log, { engine: counting });
    const p = await put('a.png', png);
    for (let i = 0; i < 4; i++) expect(await m.thumbPath(p, 80)).toBeNull();
    expect(calls).toBe(1);
  });

  it('wait longer before trying again when the image is to blame, but not when it has changed', async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [kind, quiet, again] of [['refused', 50, 61], ['killed', 14, 16], ['busy', 0.9, 1.1]] as const) {
        vi.setSystemTime(t0);
        let calls = 0;
        const bad: ImageEngine = { ...engine, thumb: () => { calls++; return Promise.reject(new ImageError(kind, 'no')); } };
        const m = createMedia({ dataDir: path.join(dir, `again-${kind}`) }, log, { engine: bad });
        const p = await put(`${kind}.png`, png);
        expect(await m.thumbPath(p, 80)).toBeNull();
        vi.setSystemTime(t0 + quiet * 60_000);
        expect(await m.thumbPath(p, 80)).toBeNull();
        expect(calls, kind).toBe(1);
        vi.setSystemTime(t0 + again * 60_000);
        expect(await m.thumbPath(p, 80)).toBeNull();
        expect(calls, kind).toBe(2);
        await fsp.appendFile(p, 'x');
        expect(await m.thumbPath(p, 80)).toBeNull();
        expect(calls, kind).toBe(3);
      }
    } finally { vi.useRealTimers(); }
  });

  it('stay under the cap of the cache when several are made at once', async () => {
    const body = Buffer.concat([webp, Buffer.alloc(10_000)]), cap = 200_000;
    const fake: ImageEngine = { ...engine, thumb: async () => { await new Promise(r => setTimeout(r, Math.random() * 3)); return body; } };
    const m = createMedia({ dataDir: path.join(dir, 'cap') }, log, { engine: fake, cacheBytes: cap });
    const p = await put('a.png', png), widths = Array.from({ length: 400 }, (_, i) => 100 + i);
    await Promise.all(Array.from({ length: 4 }, async () => { while (widths.length) expect(await m.thumbPath(p, widths.pop()!)).not.toBeNull(); }));
    const left = (await fsp.readdir(path.join(dir, 'cap/cache/thumbs'), { recursive: true })).filter(f => f.endsWith('.webp'));
    expect(left.length * body.length).toBeLessThanOrEqual(cap);
    expect(left.length * body.length).toBeGreaterThan(cap / 2);
  });

  it('evict the least recently used when the cache is full', async () => {
    const fake: ImageEngine = { ...engine, thumb: async () => Buffer.concat([webp, Buffer.alloc(10_000)]) };
    const m = createMedia({ dataDir: path.join(dir, 'd5') }, log, { engine: fake, cacheBytes: 60_000 });
    const files = await Promise.all(Array.from({ length: 12 }, (_, i) => put(`f${i}.png`, png)));
    for (const p of files) { await m.thumbPath(p, 80); await m.thumbPath(files[0]!, 80); }
    const left = (await fsp.readdir(path.join(dir, 'd5/cache/thumbs'), { recursive: true })).filter(f => f.endsWith('.webp'));
    const total = (await Promise.all(left.map(f => fsp.stat(path.join(dir, 'd5/cache/thumbs', f))))).reduce((s, st) => s + st.size, 0);
    expect(total).toBeLessThanOrEqual(60_000);
    let calls = 0;
    const m2 = createMedia({ dataDir: path.join(dir, 'd5') }, log, { engine: { ...engine, thumb: async () => { calls++; return webp; } }, cacheBytes: 60_000 });
    await m2.thumbPath(files[0]!, 80); // used all along
    await m2.thumbPath(files[11]!, 80); // the newest
    expect(calls).toBe(0);
    await m2.thumbPath(files[2]!, 80); // long gone
    expect(calls).toBe(1);
  });
});

describe('thumbnails nobody waits for any more', () => {
  /** An engine whose work ends only when told. */
  function manual(graceMs = 30) {
    const jobs: { width: number; signal?: AbortSignal; finish: () => void }[] = [];
    const e: ImageEngine = {
      ...engine,
      thumb: (_d, _m, width, signal) => new Promise((resolve, reject) => {
        jobs.push({ width, ...(signal ? { signal } : {}), finish: () => resolve(webp) });
        signal?.addEventListener('abort', () => reject(new ImageError('withdrawn', 'gone')));
      }),
    };
    return { jobs, m: createMedia({ dataDir: path.join(dir, 'ab') }, log, { engine: e, graceMs }), widths: () => jobs.map(j => j.width) };
  }

  it('leave the queue, and the newest goes first', async () => {
    const { jobs, m, widths } = manual(), p = await put('a.png', png);
    const four = [101, 102, 103, 104].map(w => m.thumbPath(p, w));
    await until(() => jobs.length === 4);
    const ac = new AbortController(), gone = [201, 202, 203].map(w => m.thumbPath(p, w, ac.signal));
    const old = m.thumbPath(p, 301);
    await new Promise(r => setTimeout(r, 50));
    const recent = m.thumbPath(p, 302);
    await new Promise(r => setTimeout(r, 50));
    ac.abort();
    expect(await Promise.all(gone)).toEqual([null, null, null]); // at once, with every slot still taken
    jobs[0]!.finish();
    await until(() => jobs.length === 5);
    jobs[1]!.finish();
    await until(() => jobs.length === 6);
    for (const j of jobs) j.finish();
    expect((await Promise.all([...four, old, recent])).every(Boolean)).toBe(true);
    expect([widths().slice(0, 4).sort(), widths().slice(4)]).toEqual([[101, 102, 103, 104], [302, 301]]);
    expect(await Promise.all([m.thumbPath(p, 201).then(t => t?.mime), until(() => jobs.length === 7).then(() => jobs[6]!.finish())])).toEqual(['image/webp', undefined]); // leaving was not a failure
  });

  it('are given up a moment later when they have started, which frees the slot', async () => {
    const { jobs, m, widths } = manual(), p = await put('a.png', png), ac = new AbortController();
    const slow = [101, 102, 103, 104].map(w => m.thumbPath(p, w, ac.signal));
    await until(() => jobs.length === 4);
    const next = m.thumbPath(p, 105);
    ac.abort();
    expect(await Promise.all(slow)).toEqual([null, null, null, null]);
    expect(jobs.some(j => j.signal!.aborted)).toBe(false); // most would finish now
    await until(() => jobs.length === 5 && jobs.slice(0, 4).every(j => j.signal!.aborted)); // the first one given up is a slot already
    jobs[4]!.finish();
    expect(await next).not.toBeNull();
    const again = m.thumbPath(p, 101);
    await until(() => jobs.length === 6);
    jobs[5]!.finish();
    expect(await again).not.toBeNull();
    expect([widths().slice(0, 4).sort(), widths().slice(4)]).toEqual([[101, 102, 103, 104], [105, 101]]);
  });

  it('go on while somebody else waits, and for somebody who comes back in time', async () => {
    const { jobs, m } = manual(400), p = await put('a.png', png), one = new AbortController(), two = new AbortController(), already = new AbortController();
    already.abort();
    expect(await m.thumbPath(p, 100, already.signal)).toBeNull();
    const a = m.thumbPath(p, 100, one.signal), b = m.thumbPath(p, 100, two.signal);
    await until(() => jobs.length === 1);
    one.abort();
    expect(await a).toBeNull();
    await new Promise(r => setTimeout(r, 450));
    expect(jobs[0]!.signal!.aborted).toBe(false);
    two.abort();
    expect(await b).toBeNull();
    const c = m.thumbPath(p, 100, new AbortController().signal);
    await new Promise(r => setTimeout(r, 450));
    expect(jobs[0]!.signal!.aborted).toBe(false);
    jobs[0]!.finish();
    expect(await c).not.toBeNull();
    expect(jobs).toHaveLength(1);
  });

  it('also when the browser closes the connection', async () => {
    const { jobs, m } = manual(), router = createRouter(log);
    register(router, { media: m } as unknown as Services);
    const server = http.createServer((req, res) => { const url = new URL(req.url!, 'http://h'); void router.dispatch(req, res, url, url.pathname.slice(1)); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
    const id = m.file({ path: await put('a.png', png), ts: 1, source: SOURCE, how: 'read' }).id, base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/media/${id}/thumb?w=`;
    const ac = new AbortController(), asked = fetch(`${base}64`, { signal: ac.signal }).catch(() => null);
    await until(() => jobs.length === 1);
    ac.abort();
    await asked;
    await until(() => jobs[0]!.signal!.aborted);
    const ok = fetch(`${base}65`);
    await until(() => jobs.length === 2);
    jobs[1]!.finish();
    expect((await ok).status).toBe(200);
    expect(jobs[1]!.signal!.aborted).toBe(false);
  });

  it('newestFirst: exact concurrency, last in first out, errors free the slot', async () => {
    const run = newestFirst(2), order: number[] = [], never = new AbortController().signal;
    let now = 0, peak = 0;
    await Promise.all(Array.from({ length: 12 }, (_, i) => run(async () => { peak = Math.max(peak, ++now); order.push(i); await new Promise(r => setTimeout(r, 2)); now--; if (i % 5 === 0) throw new Error('x'); }, never).catch(() => {})));
    expect([now, peak, order.slice(0, 3)]).toEqual([0, 2, [0, 1, 11]]);
    const ac = new AbortController();
    ac.abort();
    await expect(run(async () => order.push(99), ac.signal)).rejects.toThrow();
    expect(order).not.toContain(99);
  });
});

describe('image workers', () => {
  it('run at most four at a time, and finish everything', async () => {
    const e = createImageEngine();
    cleanups.push(() => e.stop());
    let peak = 0;
    const timer = setInterval(() => { peak = Math.max(peak, e.running()); }, 2);
    const big = await solid(3000, 2000).png().toBuffer();
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => e.thumb(big, 'image/png', 100 + i)));
    clearInterval(timer);
    expect(out).toHaveLength(12);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    e.stop();
  });

  it('kill a decoder that hangs, and carry on', async () => {
    const e = createImageEngine({ max: 1, timeoutMs: 600, worker: `process.send({ ready: true }); process.on('message', m => { if (m.data.length === 1) { for (;;); } process.send({ ok: true, data: m.data }); });` });
    cleanups.push(() => e.stop());
    const { value, ms } = await elapsed(e.thumb(Buffer.from('x'), 'a/b', 10).then(() => 'ok', (x: Error) => x.message));
    expect(value).toMatch(/stopped/);
    expect(ms).toBeLessThan(3000);
    expect((await e.thumb(Buffer.from('fine'), 'a/b', 10)).toString()).toBe('fine');
    e.stop();
  });

  it('are stopped when the caller withdraws, running or waiting, and serve the next one', async () => {
    const e = createImageEngine({ max: 1, worker: `process.send({ ready: true }); process.on('message', m => { if (m.data.length === 1) { for (;;); } process.send({ ok: true, data: m.data }); });` });
    cleanups.push(() => e.stop());
    const running = new AbortController(), waiting = new AbortController();
    const a = e.thumb(Buffer.from('x'), 'a/b', 10, running.signal).catch((x: ImageError) => x.kind), b = e.thumb(Buffer.from('never sent'), 'a/b', 10, waiting.signal).catch((x: ImageError) => x.kind);
    const c = e.thumb(Buffer.from('fine'), 'a/b', 10);
    await until(() => e.running() === 1);
    waiting.abort();
    expect(await b).toBe('withdrawn');
    running.abort();
    expect(await a).toBe('withdrawn');
    expect((await c).toString()).toBe('fine');
    await expect(e.thumb(Buffer.from('y'), 'a/b', 10, running.signal)).rejects.toMatchObject({ kind: 'withdrawn' });
    e.stop();
  });

  it('do not hold a slow start against the image', async () => {
    const e = createImageEngine({ max: 1, timeoutMs: 600, worker: `setTimeout(() => { process.send({ ready: true }); process.on('message', m => process.send({ ok: true, data: m.data })); }, 1200);` });
    cleanups.push(() => e.stop());
    expect((await e.thumb(Buffer.from('fine'), 'a/b', 10)).toString()).toBe('fine');
    e.stop();
  });

  it('let a drawing use only so much processor time', async () => {
    const e = createImageEngine({ svgCpuMs: 200 });
    cleanups.push(() => e.stop());
    const filter = `<filter id="f" x="-1" y="-1" width="3" height="3">${'<feTurbulence baseFrequency="0.9" numOctaves="10" seed="1"/><feGaussianBlur stdDeviation="300"/><feMorphology operator="dilate" radius="200"/>'.repeat(40)}</filter>`;
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 4000" width="2000" height="4000">${filter}<rect width="2000" height="4000" filter="url(#f)"/></svg>`);
    const { value, ms } = await elapsed(e.thumb(svg, 'image/svg+xml', 2048).catch((x: ImageError) => x.kind));
    expect(value).toBe('killed');
    expect(ms).toBeLessThan(10_000);
    expect(sniffImage(await e.thumb(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'), 'image/svg+xml', 16))).toBe('image/webp');
    e.stop();
  });

  it('survive a crash, and give up for a while when they cannot start', async () => {
    const e = createImageEngine({ max: 2, worker: `process.send({ ready: true }); process.on('message', m => { if (m.data.length === 1) process.kill(process.pid, 'SIGSEGV'); else process.send({ ok: true, data: m.data }); });` });
    await expect(e.thumb(Buffer.from('x'), 'a/b', 10)).rejects.toThrow(/stopped/);
    expect((await e.thumb(Buffer.from('fine'), 'a/b', 10)).toString()).toBe('fine');
    e.stop();
    await expect(e.thumb(Buffer.from('fine'), 'a/b', 10)).rejects.toThrow();
    const dead = createImageEngine({ max: 1, worker: 'process.exit(3)' });
    const errs = await Promise.all(Array.from({ length: 8 }, () => dead.thumb(Buffer.from('x'), 'a/b', 10).catch((x: Error) => x.message)));
    expect(errs.slice(0, 6)).toEqual(Array(6).fill('image worker stopped'));
    expect(errs[7]).toMatch(/failing to start/);
    dead.stop();
  });

  it('do not get our environment', async () => {
    process.env.DECK_TEST_SECRET = 'hunter2';
    const e = createImageEngine({ max: 1, worker: `process.on('message', () => process.send({ ok: true, data: Buffer.from(Object.keys(process.env).join()) }));` });
    const keys = (await e.thumb(Buffer.from('x'), 'a/b', 10)).toString();
    delete process.env.DECK_TEST_SECRET;
    expect(keys).toContain('PATH');
    expect(keys).not.toContain('DECK_TEST_SECRET');
    e.stop();
  });

  it('convert and scale down', async () => {
    const r = await engine.convert(await solid(900, 300).tiff().toBuffer(), 'image/tiff', 'png', 300);
    expect([r.w, r.h, sniffImage(r.data)]).toEqual([300, 100, 'image/png']);
    const b = await engine.convert(bmp24(5, 3), 'image/bmp', 'png', 8000);
    expect([b.w, b.h, sniffImage(b.data)]).toEqual([5, 3, 'image/png']);
    await expect(engine.convert(Buffer.from('nope'), 'image/heic', 'png', 100)).rejects.toThrow();
  });
});

/* bmp builders */
function bmp(w: number, h: number, bpp: number, rows: Buffer[], o: { palette?: number[][]; comp?: number; topDown?: boolean; masks?: number[]; raw?: Buffer } = {}): Buffer {
  const pal = Buffer.from((o.palette ?? []).flatMap(([r, g, b]) => [b!, g!, r!, 0])), masks = Buffer.alloc((o.masks?.length ?? 0) * 4);
  o.masks?.forEach((m, i) => masks.writeUInt32LE(m >>> 0, i * 4));
  const stride = Math.floor((bpp * w + 31) / 32) * 4;
  const data = o.raw ?? Buffer.concat(rows.map(r => Buffer.concat([r, Buffer.alloc(stride - r.length)])));
  const head = Buffer.alloc(54);
  head.write('BM', 0, 'latin1');
  head.writeUInt32LE(54 + masks.length + pal.length + data.length, 2);
  head.writeUInt32LE(54 + masks.length + pal.length, 10);
  head.writeUInt32LE(40, 14); head.writeInt32LE(w, 18); head.writeInt32LE(o.topDown ? -h : h, 22);
  head.writeUInt16LE(1, 26); head.writeUInt16LE(bpp, 28); head.writeUInt32LE(o.comp ?? 0, 30); head.writeUInt32LE(o.palette?.length ?? 0, 46);
  return Buffer.concat([head, masks, pal, data]);
}
/** Every pixel is (x, y, 77). */
function bmp24(w: number, h: number): Buffer {
  return bmp(w, h, 24, Array.from({ length: h }, (_, i) => Buffer.from(Array.from({ length: w }, (_v, x) => [77, h - 1 - i, x]).flat())));
}
/** Through a worker and a PNG, which keeps every pixel. */
async function decodeBmp(b: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp((await engine.convert(b, 'image/bmp', 'png', 8000)).data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
const pixel = (r: { data: Buffer; width: number }, x: number, y: number) => [...r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4)];

describe('bmp', () => {
  it('takes no memory here, whatever it claims', async () => {
    const side = 6400, big = Buffer.alloc(62 + (side / 8) * side), p = path.join(dir, 'big.bmp'); // 5 MB of one bit pixels are 164 MB of color
    bmp(1, 1, 1, [Buffer.alloc(1)], { palette: [[200, 0, 0], [0, 0, 200]] }).copy(big);
    big.writeInt32LE(side, 18); big.writeInt32LE(side, 22);
    await fsp.writeFile(p, big);
    const tiny = bmp(8000, 8000, 8, [], { palette: [[0, 0, 0]], comp: 1, raw: Buffer.from([0, 1]) }); // a kilobyte or less that wants 256 MB
    const base = process.memoryUsage().rss;
    let peak = base;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    const t = await media.thumbPath(p, 100);
    const refused = await engine.thumb(tiny, 'image/bmp', 100).catch((e: ImageError) => `${e.kind} ${e.message}`);
    clearInterval(timer);
    expect(await sharp(t!.data).metadata()).toMatchObject({ width: 100, height: 100 });
    expect((await sharp(t!.data).raw().toBuffer())[0]).toBeGreaterThan(150);
    expect(refused).toBe('refused truncated bmp');
    expect(peak - base).toBeLessThan(80 << 20);
  });
  it('24 bit, bottom up', async () => {
    const r = await decodeBmp(bmp24(5, 3));
    expect([r.width, r.height]).toEqual([5, 3]);
    expect(pixel(r, 4, 2)).toEqual([4, 2, 77, 255]);
    expect(pixel(r, 0, 0)).toEqual([0, 0, 77, 255]);
  });
  it('32 bit, top down, with an unused alpha channel', async () => {
    const r = await decodeBmp(bmp(2, 1, 32, [Buffer.from([3, 2, 1, 0, 6, 5, 4, 0])], { topDown: true }));
    expect([pixel(r, 0, 0), pixel(r, 1, 0)]).toEqual([[1, 2, 3, 255], [4, 5, 6, 255]]);
  });
  it('palettes of 1, 4 and 8 bits', async () => {
    const palette = [[10, 20, 30], [40, 50, 60]];
    expect(pixel(await decodeBmp(bmp(8, 1, 1, [Buffer.from([0b01000000])], { palette })), 1, 0)).toEqual([40, 50, 60, 255]);
    expect(pixel(await decodeBmp(bmp(2, 1, 4, [Buffer.from([0x01])], { palette })), 1, 0)).toEqual([40, 50, 60, 255]);
    expect(pixel(await decodeBmp(bmp(2, 1, 8, [Buffer.from([1, 0])], { palette })), 0, 0)).toEqual([40, 50, 60, 255]);
  });
  it('16 bit with masks', async () => {
    const row = Buffer.alloc(4);
    row.writeUInt16LE(0xf800, 0); row.writeUInt16LE(0x07e0, 2);
    const r = await decodeBmp(bmp(2, 1, 16, [row], { comp: 3, masks: [0xf800, 0x7e0, 0x1f] }));
    expect([pixel(r, 0, 0), pixel(r, 1, 0)]).toEqual([[255, 0, 0, 255], [0, 255, 0, 255]]);
  });
  it('run lengths', async () => {
    const palette = [[0, 0, 0], [9, 8, 7]];
    const raw = Buffer.from([3, 1, 0, 0, 0, 3, 1, 0, 1, 0, 0, 1]); // three of 1; next row: literal 1 0 1; end
    const r = await decodeBmp(bmp(3, 2, 8, [], { palette, comp: 1, raw }));
    expect(pixel(r, 2, 1)).toEqual([9, 8, 7, 255]);
    expect(pixel(r, 1, 0)).toEqual([0, 0, 0, 255]);
    expect(pixel(r, 2, 0)).toEqual([9, 8, 7, 255]);
  });
  it('rejects cut, huge and strange files', async () => {
    const ok = bmp24(50, 50);
    await expect(decodeBmp(ok.subarray(0, 2000))).rejects.toThrow(/truncated/);
    const big = Buffer.from(ok); big.writeInt32LE(100_000, 18); big.writeInt32LE(100_000, 22);
    await expect(decodeBmp(big)).rejects.toThrow(/large/);
    const odd = Buffer.from(ok); odd.writeUInt16LE(13, 28);
    await expect(decodeBmp(odd)).rejects.toThrow(/depth/);
    const neg = Buffer.from(ok); neg.writeInt32LE(-5, 18);
    await expect(decodeBmp(neg)).rejects.toThrow(/large/);
    await expect(decodeBmp(Buffer.from('BM'))).rejects.toThrow();
    await expect(decodeBmp(bmp(3, 2, 8, [], { palette: [[0, 0, 0]], comp: 1, raw: Buffer.from([0, 200, 1]) }))).rejects.toThrow(/truncated/);
  });
});

describe('opening', () => {
  it('limits concurrency exactly', async () => {
    const run = limiter(3);
    let now = 0, peak = 0;
    await Promise.all(Array.from({ length: 30 }, (_, i) => run(async () => { peak = Math.max(peak, ++now); await new Promise(r => setTimeout(r, i % 3)); now--; if (i % 7 === 0) throw new Error('x'); }).catch(() => {})));
    expect([now, peak]).toEqual([0, 3]);
  });
  it('refuses a fifo without waiting for a writer', async () => {
    const fifo = path.join(dir, 'f');
    execFileSync('mkfifo', [fifo]);
    await expect(openRegular(fifo)).rejects.toMatchObject({ kind: 'fifo' });
    await expect(openRegular('/dev/null')).rejects.toMatchObject({ kind: 'chardevice' });
    await expect(openRegular(dir)).rejects.toMatchObject({ kind: 'directory' });
  });
});

describe('headers', () => {
  it('carry any file name without breaking out', () => {
    const nasty = 'a"\r\nSet-Cookie: x=1\r\n\\ 😀 %41\ud800.png';
    const h = contentDisposition('inline', nasty);
    expect(h).not.toMatch(/[\r\n]/);
    expect(h).toMatch(/^inline; filename="[^"\\]*"; filename\*=UTF-8''[\w.~!%*-]+$/);
    expect(decodeURIComponent(/UTF-8''(.*)$/.exec(contentDisposition('attachment', 'x/é (1).png'))![1]!)).toBe('é (1).png');
    expect(() => new http.OutgoingMessage().setHeader('Content-Disposition', h)).not.toThrow();
  });
  it('match etags', () => {
    expect(etagMatches('"a", W/"b"', '"b"')).toBe(true);
    expect(etagMatches('*', '"b"')).toBe(true);
    expect(etagMatches('"a"', '"b"')).toBe(false);
    expect(etagMatches(undefined, '"b"')).toBe(false);
  });
});

describe('routes', () => {
  const CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";
  let base: string;
  beforeEach(async () => {
    const router = createRouter(log);
    register(router, { media } as unknown as Services);
    const server = http.createServer((req, res) => { const url = new URL(req.url!, 'http://h'); securityHeaders(res, 'api'); void router.dispatch(req, res, url, url.pathname.slice(1)); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
  });

  it('serve originals and thumbnails with sandboxed headers and long caching', async () => {
    const { file, at } = await transcript([userLine(imageBlock(png, 'image/png'))]);
    const id = blockRef(file, at[0]!, 0, 'image/png').id;
    for (const [url, type] of [[`/media/${id}`, 'image/png'], [`/media/${id}/thumb?w=64`, 'image/webp']] as const) {
      const r = await fetch(base + url);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe(type);
      expect(r.headers.get('content-security-policy')).toBe(CSP);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(r.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
      const body = Buffer.from(await r.arrayBuffer());
      expect(sniffImage(body)).toBe(type);
      const again = await fetch(base + url, { headers: { 'if-none-match': r.headers.get('etag')! } });
      expect([again.status, (await again.arrayBuffer()).byteLength]).toEqual([304, 0]);
      const head = await fetch(base + url, { method: 'HEAD' });
      expect([head.status, head.headers.get('content-length')]).toEqual([200, String(body.length)]);
    }
  });

  it('revalidate files on disk, which get overwritten', async () => {
    const p = await put('shot.png', png), id = fileRef(p).id;
    const a = await fetch(`${base}/media/${id}`);
    expect(a.headers.get('cache-control')).toBe('private, no-cache');
    await fsp.writeFile(p, gif);
    const b = await fetch(`${base}/media/${id}`, { headers: { 'if-none-match': a.headers.get('etag')! } });
    expect([b.status, b.headers.get('content-type')]).toEqual([200, 'image/gif']); // by its bytes, not its name
  });

  it('serve svg as an image that cannot run anything', async () => {
    const id = fileRef(await put('x.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).id;
    const r = await fetch(`${base}/media/${id}`);
    expect([r.headers.get('content-type'), r.headers.get('content-security-policy')]).toEqual(['image/svg+xml', CSP]);
  });

  it('refuse html dressed as an image, unknown ids and bad widths', async () => {
    const fake = fileRef(await put('fake.png', '<html><script>alert(1)</script>')).id, real = fileRef(await put('real.png', png)).id;
    for (const [url, status] of [[`/media/${fake}`, 404], [`/media/${fake}/thumb`, 404], [`/media/${'f'.repeat(25)}`, 404], ['/media/nope', 404], ['/media/..%2f..%2fetc%2fpasswd', 404],
      [`/media/${real}/thumb?w=abc`, 400], [`/media/${real}/thumb?w=-1`, 400], [`/media/${real}/thumb`, 200]] as const) {
      const r = await fetch(base + url);
      expect(r.status, url).toBe(status);
      if (status >= 400) expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('download under the real name', async () => {
    const id = fileRef(await put('my "shot"\n😀.png', png)).id;
    const r = await fetch(`${base}/media/${id}?download`);
    expect(r.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(decodeURIComponent(/UTF-8''(.*)$/.exec(r.headers.get('content-disposition')!)![1]!)).toBe('my "shot"\n😀.png');
  });
});
