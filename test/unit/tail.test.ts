import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHUNK, Compactor, LineSplitter, firstRecords, follow, lastRecords, lineStartAfter, markOf, readRecords, sameFile, scanBack } from '../../server/claude/tail.ts';
import { cutLength, uncut, type FileMark, type Follower, type RecordLine } from '../../server/claude/transcript.ts';

let dir: string, file: string;
const open: Follower[] = [];
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'tail-')); file = path.join(dir, 'a.jsonl'); });
afterEach(() => { for (const f of open.splice(0)) f.stop(); rmSync(dir, { recursive: true, force: true }); });

const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until(what: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error('it did not happen'); await sleep(5); }
}
let seed = 1;
const rand = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = (n: number): number => Math.floor(rand() * n);

function split(data: Buffer, sizes: () => number, want?: (h: string) => boolean): { lines: RecordLine[]; end: number } {
  const lines: RecordLine[] = [], s = new LineSplitter(0, want, l => { lines.push(l); }, 'x');
  for (let i = 0; i < data.length;) { const n = Math.max(1, sizes()); s.push(data.subarray(i, i + n)); i += n; }
  return { lines, end: s.lineStart };
}

describe('splitting lines', () => {
  it('gives offsets, tolerates CRLF, blank lines, a BOM, junk and an unfinished last line', () => {
    const text = '﻿{"a":1}\r\n\n   \n{"b":"é"}\nnot json\n[1,2]\n"str"\n\u0000\u0000{"c":3}\n{"d":4';
    const { lines, end } = split(Buffer.from(text), () => 3);
    expect(lines.map(l => l.rec)).toEqual([{ a: 1 }, { b: 'é' }, { c: 3 }]);
    const data = Buffer.from(text);
    for (const l of lines) expect(data.subarray(l.offset, l.offset + l.length).toString()).not.toContain('\n');
    expect(end).toBe(Buffer.byteLength(text) - 6);
  });

  it('gives the same lines however the bytes arrive', () => {
    const recs = Array.from({ length: 60 }, (_, i) => ({ i, t: 'añ😀\\"\n'.repeat(pick(4000)), u: 'x'.repeat(pick(9)) }));
    const data = Buffer.from(recs.map(r => JSON.stringify(r)).join('\n') + '\n');
    const whole = split(data, () => data.length).lines;
    expect(whole.map(l => l.rec.i)).toEqual(recs.map(r => r.i));
    for (let k = 0; k < 6; k++) {
      const lines = split(data, () => 1 + pick(k === 0 ? 7 : 50_000)).lines;
      expect(lines.map(l => [l.offset, l.length, l.rec.i, l.rec.u])).toEqual(whole.map(l => [l.offset, l.length, l.rec.i, l.rec.u]));
      for (const [i, l] of lines.entries()) expect(recs[i]!.t.startsWith(uncut(l.rec.t).replace(/�+$/, ''))).toBe(true);
    }
  });

  it('looks at the first bytes only, and skips without parsing', () => {
    const data = Buffer.from(`{"type":"blob","x":"${'A'.repeat(200_000)}"}\n{"parentUuid":null,"n":1}\n{"type":"blob"}\n{"parentUuid":"p","n":2}\n`);
    for (const size of [1, 5, 70, 100_000]) {
      const heads: string[] = [];
      const { lines } = split(data, () => size, h => { heads.push(h); return h.startsWith('{"parentUuid"'); });
      expect(lines.map(l => l.rec.n)).toEqual([1, 2]);
      expect(heads).toHaveLength(4);
      expect(Math.max(...heads.map(h => h.length))).toBeLessThanOrEqual(512);
    }
  });

  it('recovers a record that follows a torn one on the same line', () => {
    const { lines } = split(Buffer.from('{"parentUuid":"a","message":{"con{"parentUuid":"b","n":7}\n'), () => 9);
    expect(lines.map(l => l.rec)).toEqual([{ parentUuid: 'b', n: 7 }]);
  });
});

describe('cutting long strings', () => {
  const run = (text: string, size = 1 << 20, keep?: number): string => {
    const c = new Compactor(keep), b = Buffer.from(text);
    for (let i = 0; i < b.length; i += size) c.push(b.subarray(i, i + size));
    return c.text();
  };

  it('keeps short strings byte for byte', () => {
    const v = { a: 'x y '.repeat(5000) + ' "q" \\ \n é 😀', b: [1, null, true, { c: '' }] };
    expect(JSON.parse(run(JSON.stringify(v), 17))).toEqual(v);
  });

  it('never keeps image data, and says how long it was', () => {
    const data = Buffer.alloc(3_000_000, 7).toString('base64');
    for (const size of [1 << 20, 4095, 777]) {
      const c = new Compactor(), b = Buffer.from(JSON.stringify({ message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }, after: 'still here' }));
      for (let i = 0; i < b.length; i += size) c.push(b.subarray(i, i + size));
      expect(c.cut).toBe(true);
      expect(c.text().length).toBeLessThan(6000);
      const r = JSON.parse(c.text());
      expect(cutLength(r.message.content[0].source.data)).toBe(data.length);
      expect(data.startsWith(uncut(r.message.content[0].source.data))).toBe(true);
      expect(uncut(r.message.content[0].source.data).length).toBeGreaterThanOrEqual(1024);
      expect(r.after).toBe('still here');
    }
  });

  it('only what is named as data counts as data, whatever a text begins with', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => `row ${i}`).join('\n');
    for (const size of [1 << 20, 4095, 700, 7]) {
      for (const head of ['='.repeat(1100), 'ab01'.repeat(16_000)]) {
        const v = { stdout: `${head}\n${rows}`, content: [{ type: 'text', text: `${head}${rows}` }], list: ['data', `${head}${rows}`], 'a "data': `${head}${rows}`, n: 1 };
        expect(JSON.parse(run(JSON.stringify(v), size))).toEqual(v);
      }
      const data = 'QUJD'.repeat(20_000);
      for (const json of [JSON.stringify({ data, k: 1 }), JSON.stringify({ file: { base64: data }, k: 1 }, null, 2), `{"signature"  :  "${data}","k":1}`]) {
        const r = JSON.parse(run(json, size)), kept = r.data ?? r.signature ?? r.file.base64;
        expect([cutLength(kept), r.k]).toEqual([data.length, 1]);
        expect(uncut(kept).length).toBeLessThan(4096 + 1024);
      }
    }
  });

  it('cuts text at whole characters and escapes, wherever that falls', () => {
    const bits = ['\n', '"', '\\', '\u0001', 'é', '😀', ' ', 'ab c', '\\n', '\\\\"', '😀', '\t'];
    for (let k = 0; k < 120; k++) {
      let t = '';
      while (t.length < 9000) t += bits[pick(bits.length)];
      const json = JSON.stringify({ t, n: k }).replace(/😀/g, k % 3 === 0 ? '\\ud83d\\ude00' : '😀');
      const r = JSON.parse(run(json, 1 + pick(3000), 4100 + pick(900)));
      expect(r.n).toBe(k);
      const kept = uncut(r.t);
      expect(kept.length).toBeGreaterThan(1000);
      expect(t.startsWith(kept.replace(/[\ud800-\udfff]$/, ''))).toBe(true);
      expect(cutLength(r.t)).toBeGreaterThan(4100);
    }
  });

  it('marks only what was cut', () => {
    expect(cutLength('plain 123')).toBeUndefined();
    expect(cutLength('a\u0000~12 b')).toBeUndefined();
    expect(uncut('a\u0000~12')).toBe('a');
    expect(uncut('plain')).toBe('plain');
  });

  it('a 30 MB line costs no 30 MB', async () => {
    const part = Buffer.from('QUJD'.repeat(256 * 1024)), fh = await fsp.open(file, 'w');
    await fh.write('{"parentUuid":null,"uuid":"u1","message":{"content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"');
    for (let i = 0; i < 30; i++) await fh.write(part);
    await fh.write('"}}]},"toolUseResult":{"file":{"base64":"');
    for (let i = 0; i < 2; i++) await fh.write(part);
    await fh.write('"}},"tail":"ok"}\n{"parentUuid":"u1","n":2}\n');
    await fh.close();
    globalThis.gc?.();
    const before = process.memoryUsage();
    let peak = 0;
    const got: RecordLine[] = [];
    await readRecords(file, { onRecord: l => { got.push(l); const m = process.memoryUsage(); peak = Math.max(peak, m.heapUsed + m.external + m.arrayBuffers - before.heapUsed - before.external - before.arrayBuffers); } });
    expect(got.map(l => l.rec.tail ?? l.rec.n)).toEqual(['ok', 2]);
    expect(got[0]!.length).toBeGreaterThan(30 << 20);
    expect(cutLength(got[0]!.rec.message.content[0].source.data)).toBe(30 * part.length);
    expect(peak).toBeLessThan(25 << 20);
  });

  it('a line of many long texts stays bounded', () => {
    const v = Array.from({ length: 400 }, (_, i) => `${i} ${'word '.repeat(8000)}`);
    const t = run(JSON.stringify({ v }));
    expect(t.length).toBeLessThan(8 << 20);
    expect(JSON.parse(t).v).toHaveLength(400);
  });
});

describe('reading', () => {
  const lines = (n: number, size: () => number): string[] => Array.from({ length: n }, (_, i) => JSON.stringify({ i, p: 'p'.repeat(size()) }));

  it('reads a range, stops when asked, and reports where it stopped', async () => {
    const l = lines(20, () => 10);
    writeFileSync(file, l.join('\n') + '\n{"i":99');
    const offsets = l.map((_, i) => l.slice(0, i).reduce((n, x) => n + x.length + 1, 0));
    const got: number[] = [];
    const all = await readRecords(file, { onRecord: r => { got.push(r.rec.i); } });
    expect(got).toEqual(l.map((_, i) => i));
    expect(all).toMatchObject({ stopped: false, end: offsets[19]! + l[19]!.length + 1 });
    got.length = 0;
    const some = await readRecords(file, { from: offsets[5]!, to: offsets[9]!, onRecord: r => { got.push(r.rec.i); } });
    expect(got).toEqual([5, 6, 7, 8]);
    expect(some.end).toBe(offsets[9]);
    got.length = 0;
    const stop = await readRecords(file, { onRecord: r => { got.push(r.rec.i); return r.rec.i === 3 ? false : undefined; } });
    expect(got).toEqual([0, 1, 2, 3]);
    expect(stop).toMatchObject({ stopped: true, end: offsets[4] });
    expect(await readRecords(path.join(dir, 'none'), { onRecord: () => { throw new Error(); } })).toEqual({ end: 0, size: 0, stopped: false });
  });

  it('a last record without a line feed is one, half a record is not', async () => {
    const long = 'word '.repeat(9000), recs = async (o: { from?: number; to?: number; mark?: boolean; want?: (h: string) => boolean } = {}): Promise<{ n: number[]; end: number; mark?: FileMark }> => {
      const n: number[] = [], r = await readRecords(file, { ...o, onRecord: l => { n.push(l.rec.n); } });
      return { n, end: r.end, ...(r.mark ? { mark: r.mark } : {}) };
    };
    for (const last of ['{"n":2}', `{"n":2,"t":"${long}"}`]) {
      const text = `{"n":1}\n${last}`;
      writeFileSync(file, text);
      expect(await recs()).toEqual({ n: [1, 2], end: text.length });
      expect((await recs({ mark: true })).mark!.at).toBe(text.length);
      expect(await recs({ to: text.length - 1 })).toEqual({ n: [1], end: 8 });
      expect((await recs({ want: h => !h.includes('"n":2') })).n).toEqual([1]);
      appendFileSync(file, '\n{"n":3}\n'); // the line feed comes after all: nothing is read twice
      expect(await recs({ from: text.length })).toEqual({ n: [3], end: text.length + 9 });
      writeFileSync(file, text.slice(0, -1));
      expect(await recs()).toEqual({ n: [1], end: 8 });
    }
  });

  it('reads backwards what reading forwards finds', async () => {
    for (const size of [() => pick(40), () => pick(3000), () => (pick(8) === 0 ? 700_000 + pick(900_000) : pick(200)), () => CHUNK - 20 + pick(40)]) {
      const l = lines(60, size);
      writeFileSync(file, `\n${l.join(pick(2) ? '\n' : '\r\n')}\n\n${'{"i":"unfinished'}`);
      const fwd: [number, number][] = [];
      await readRecords(file, { onRecord: r => { fwd.push([r.offset, r.length]); } });
      expect(fwd).toHaveLength(60);
      const fh = await fsp.open(file, 'r');
      const back: [number, number][] = [], heads: string[] = [];
      const total = (await fh.stat()).size;
      await scanBack(fh, total, x => { back.push([x.offset, x.length]); heads.push(x.head); return true; });
      expect(back.reverse()).toEqual(fwd);
      heads.reverse();
      heads.forEach((h, i) => { expect(h).toBe((l[i]! + '\r').slice(0, Math.min(512, fwd[i]![1]))); });
      // from the middle
      const mid = fwd[30]![0], part: number[] = [];
      await scanBack(fh, mid, x => { part.push(x.offset); return part.length < 7; });
      expect(part).toEqual(fwd.slice(23, 30).map(x => x[0]).reverse());
      expect(await lineStartAfter(fh, mid - 3, total)).toBe(mid);
      expect(await lineStartAfter(fh, mid, total)).toBe(mid);
      expect(await lineStartAfter(fh, 0, total)).toBe(0);
      await fh.close();
    }
  });

  it('gives the last and the first records', async () => {
    writeFileSync(file, Array.from({ length: 30 }, (_, i) => JSON.stringify(i % 3 ? { type: 'noise', i } : { parentUuid: null, i })).join('\n') + '\n{"parentUuid":nu');
    const want = (h: string): boolean => h.startsWith('{"parentUuid"');
    expect((await lastRecords(file, 3, { want })).map(r => r.rec.i)).toEqual([21, 24, 27]);
    expect((await lastRecords(file, 100, { want })).map(r => r.rec.i)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27]);
    expect((await firstRecords(file, 2, { want })).map(r => r.rec.i)).toEqual([0, 3]);
    expect(await lastRecords(path.join(dir, 'none'), 3)).toEqual([]);
    writeFileSync(file, '');
    expect(await lastRecords(file, 3)).toEqual([]);
  });
});

describe('following', () => {
  interface Log { n: number[]; resets: number; caughtUp: number; f: Follower }
  function start(opts: { from?: number; mark?: FileMark } = {}): Log {
    const log: Log = { n: [], resets: 0, caughtUp: 0, f: undefined as unknown as Follower };
    log.f = follow(file, {
      ...opts,
      onRecords: (batch, caughtUp) => { for (const b of batch) log.n.push(b.rec.n); if (caughtUp && !log.caughtUp) log.caughtUp = 1; },
      onReset: () => { log.resets++; log.n = []; },
    });
    open.push(log.f);
    return log;
  }
  const line = (n: number, pad = 0): string => JSON.stringify({ n, pad: 'x y'.repeat(pad) }) + '\n';

  it('delivers what is there, then what comes, soon after it is written', async () => {
    writeFileSync(file, line(1) + line(2));
    const log = start();
    await until(() => log.n.length === 2);
    expect(log.caughtUp).toBe(1);
    const late: number[] = [];
    for (let i = 3; i < 23; i++) {
      const t = performance.now();
      appendFileSync(file, line(i));
      await until(() => log.n.length === i);
      late.push(performance.now() - t);
    }
    expect(log.n).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
    expect(late.sort((a, b) => a - b)[10]).toBeLessThan(200); // the machine may be busy, so the middle one
    expect(log.resets).toBe(0);
  });

  it('waits for the end of a line, also of a very long one', async () => {
    writeFileSync(file, line(1) + '{"n":2,"pa');
    const log = start();
    await until(() => log.caughtUp === 1);
    await log.f.settled();
    expect(log.n).toEqual([1]);
    appendFileSync(file, 'd":"' + 'lorem ipsum '.repeat(100_000));
    await log.f.settled();
    expect(log.n).toEqual([1]);
    expect(log.f.position).toBe(line(1).length);
    appendFileSync(file, 'dolor'.repeat(100_000) + '"}\n' + line(3) + '{"n":4}');
    await log.f.settled();
    expect(log.n).toEqual([1, 2, 3]);
    appendFileSync(file, '\n');
    await log.f.settled();
    expect(log.n).toEqual([1, 2, 3, 4]);
  });

  it('starts in the middle', async () => {
    writeFileSync(file, line(1) + line(2) + line(3));
    const log = start({ from: line(1).length });
    await until(() => log.caughtUp === 1);
    expect(log.n).toEqual([2, 3]);
  });

  it('notices truncation, replacement, deletion and a rewrite in place', async () => {
    writeFileSync(file, line(1, 50) + line(2, 50) + line(3, 50));
    const log = start();
    await until(() => log.n.length === 3);

    truncateSync(file, 0);
    appendFileSync(file, line(10));
    await until(() => log.resets === 1 && log.n.join() === '10');

    writeFileSync(`${file}.new`, line(20) + line(21)); // another inode under the same name
    renameSync(`${file}.new`, file);
    await until(() => log.resets === 2 && log.n.join() === '20,21');
    appendFileSync(file, line(22));
    await until(() => log.n.join() === '20,21,22');

    unlinkSync(file);
    await until(() => log.resets === 3 && log.n.length === 0);
    writeFileSync(file, line(30));
    await until(() => log.n.join() === '30');

    writeFileSync(file, line(40, 400) + line(41, 400)); // longer than before, and different
    await until(() => log.resets >= 4 && log.n.join() === '40,41');
  });

  it('a file rewritten between the read and the following is noticed before anything new is taken from it', async () => {
    for (const other of [line(40, 400) + line(41, 400), line(40, 50) + line(41, 50) + line(42, 50) + line(43, 50)]) { // in place, and longer
      writeFileSync(file, line(1, 50) + line(2, 50));
      const { end, mark } = await readRecords(file, { mark: true, onRecord: () => {} });
      writeFileSync(file, other);
      expect(await sameFile(file, mark!)).toBe(false);
      const log = start({ from: end, mark }), want = other.match(/"n":\d+/g)!.map(x => Number(x.slice(4)));
      await until(() => log.resets === 1 && log.n.join() === want.join());
      log.f.stop();
    }
    writeFileSync(file, line(1, 50));
    const { end, mark } = await readRecords(file, { mark: true, onRecord: () => {} });
    appendFileSync(file, line(2)); // only grown: no reset, nothing twice
    expect(await sameFile(file, mark!)).toBe(true);
    const log = start({ from: end, mark });
    await until(() => log.n.join() === '2');
    expect(log.resets).toBe(0);
    expect(await markOf(path.join(dir, 'none'))).toBeUndefined();
  });

  it('a rewrite of the same length is noticed', async () => {
    writeFileSync(file, line(1, 50) + line(2, 50));
    const { end, mark } = await readRecords(file, { mark: true, onRecord: () => {} });
    const log = start({ from: end, mark });
    await log.f.settled();
    expect(log.resets).toBe(0);
    await sleep(20); // some file systems count time in steps
    writeFileSync(file, line(3, 50) + line(4, 50));
    await until(() => log.resets === 1 && log.n.join() === '3,4');
    utimesSync(file, new Date(), new Date()); // touched, and the same
    await log.f.settled();
    expect(log.resets).toBe(1);
  });

  it('takes a last record whose line never ended once the file is quiet, and nothing twice when it ends after all', async () => {
    writeFileSync(file, `${line(1)}{"n":2}`);
    const log = start();
    await log.f.settled();
    expect(log.n).toEqual([1]);
    const soon = Date.now() + 10_000, later = vi.spyOn(Date, 'now').mockReturnValue(soon);
    try { await log.f.settled(); } finally { later.mockRestore(); }
    expect(log.n).toEqual([1, 2]);
    appendFileSync(file, `\n${line(3)}{"n":4`);
    await log.f.settled();
    utimesSync(file, new Date(), new Date(Date.now() - 60_000));
    await log.f.settled();
    expect(log.n).toEqual([1, 2, 3]);
    appendFileSync(file, '}');
    utimesSync(file, new Date(), new Date(Date.now() - 60_000));
    const old = start(); // a file nobody has written to for long
    await old.f.settled();
    expect(old.n).toEqual([1, 2, 3, 4]);
    await log.f.settled();
    expect(log.n).toEqual([1, 2, 3, 4]);
    expect(log.resets).toBe(0);
  });

  it('waits for a file that is not there yet', async () => {
    const log = start();
    await until(() => log.caughtUp === 1);
    writeFileSync(file, line(1));
    await until(() => log.n.join() === '1');
    expect(log.resets).toBe(0);
  });

  it('holds back while the receiver is busy, and reports what the receiver throws', async () => {
    writeFileSync(file, Array.from({ length: 4000 }, (_, i) => line(i, 300)).join(''));
    let inside = 0, most = 0, seen = 0, errors = 0;
    const f = follow(file, {
      onRecords: async batch => {
        inside++; most = Math.max(most, inside);
        await sleep(3);
        seen += batch.length; inside--;
        if (seen >= 4000) throw new Error('receiver');
      },
      onError: () => { errors++; },
    });
    open.push(f);
    await until(() => errors === 1);
    expect(seen).toBe(4000);
    expect(most).toBe(1);
  });

  it('says nothing after stop', async () => {
    writeFileSync(file, line(1));
    const log = start();
    await until(() => log.n.length === 1);
    log.f.stop();
    appendFileSync(file, line(2));
    await sleep(150);
    expect(log.n).toEqual([1]);
    await log.f.settled();
  });

  it('follows many files at once', async () => {
    const files = Array.from({ length: 120 }, (_, i) => path.join(dir, `f${i}.jsonl`));
    const got = new Map<string, number>();
    for (const f of files) { writeFileSync(f, line(0)); open.push(follow(f, { onRecords: b => { got.set(f, (got.get(f) ?? 0) + b.length); } })); }
    await until(() => got.size === 120);
    for (const f of files) appendFileSync(f, line(1));
    await until(() => [...got.values()].every(n => n === 2));
  });
});
