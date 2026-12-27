import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asBefore, smallDumps, watchHeap } from '../../server/heap.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('a heap that fills up', () => {
  const MB = 1048576, limit = 2000 * MB;
  function watched(facts: () => Record<string, unknown> = () => ({ clients: 2 })) {
    let used = 100;
    const said: string[] = [], stop = watchHeap({ warn: (m, d) => { said.push(`${m} ${JSON.stringify(d)}`); }, info: m => { said.push(m); } }, facts, { everyMs: 1000, samples: 4, read: () => ({ used: used * MB, limit, rss: 0, buffers: 0 }) });
    return { said, stop, at: (mb: number, n = 1) => { for (let i = 0; i < n; i++) { used = mb; vi.advanceTimersByTime(1000); } } };
  }
  it('is told once for each tenth from half on, with what is held, and when it is over', () => {
    const w = watched();
    w.at(900, 10); expect(w.said).toEqual([]);
    w.at(1100, 10); expect(w.said).toEqual(['memory: at least 55 % of the heap is in use {"usedMB":1100,"limitMB":2000,"rssMB":0,"buffersMB":0,"clients":2}']);
    w.at(1150, 10); expect(w.said).toHaveLength(1);
    w.at(1450, 10); expect(w.said[1]).toContain('at least 73 %'); expect(w.said).toHaveLength(2);
    w.at(1100, 10); w.at(1450, 10); expect(w.said).toHaveLength(2); // up and down is no news
    w.at(300, 10); expect(w.said[2]).toBe('memory: back to 15 % of the heap');
    w.at(1100, 10); expect(w.said).toHaveLength(4);
  });
  it('garbage is not', () => { const w = watched(); for (let i = 0; i < 20; i++) { w.at(300); w.at(1700); w.at(1800); } expect(w.said).toEqual([]); });
  it('one that fills at once is told at once, also when nobody can say what is held', () => { const w = watched(() => { throw new Error('x'); }); w.at(1600); expect(w.said[0]).toContain('at least 80 %'); });
  it('not after it was stopped', () => { const w = watched(); w.stop(); w.at(1900, 10); expect(w.said).toEqual([]); });
});

describe('dumps', () => {
  it('are without the memory, and whole again for what is started from here', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heap-')), f = join(dir, 'filter');
    try {
      const has = () => Number.parseInt(readFileSync(f, 'utf8'), 16);
      writeFileSync(f, '00000033'); expect(asBefore(has, f)).toBe(0x33); expect(has()).toBe(0x33); // nobody asked for small ones
      writeFileSync(f, '0x00'); expect(asBefore(has, f)).toBe(0x33);
      writeFileSync(f, '0x33'); smallDumps(f); expect(has()).toBe(0);
      expect(asBefore(has, f)).toBe(0x33); expect(() => asBefore(() => { throw new Error('no'); }, f)).toThrow('no');
      smallDumps(join(dir, 'none')); expect(existsSync(join(dir, 'none'))).toBe(false); expect(asBefore(() => 7, join(dir, 'none'))).toBe(7);
    } finally { rmSync(dir, { recursive: true }); }
  });
});
