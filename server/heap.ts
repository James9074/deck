// Memory. When V8 has none left it aborts, and the only word on it is a stack that says nothing about what held it all. So the server says
// what it holds well before, and a dump of the process, which is as large as its heap, is not written.

import { readFileSync, writeFileSync } from 'node:fs';
import { getHeapStatistics } from 'node:v8';
import type { Log } from './services.ts';

const FILTER = '/proc/self/coredump_filter'; // Linux; nothing elsewhere
/** Without the memory there are only the registers left of a dump. What is started from here inherits it. */
export function smallDumps(file = FILTER): void { try { writeFileSync(file, '0x00', { flag: 'r+' }); } catch { /* a courtesy */ } }
/** For what only happens to be started by the server, such as Claude, or the process that holds the person's shells: `start` has it as it was. */
export function asBefore<T>(start: () => T, file = FILTER): T {
  let small = false;
  try { small = Number.parseInt(readFileSync(file, 'utf8'), 16) === 0; if (small) writeFileSync(file, '0x33', { flag: 'r+' }); } catch { /* the same */ } // the kernel's own default
  try { return start(); } finally { if (small) smallDumps(file); }
}

export interface HeapNow { used: number; limit: number; rss: number; buffers: number }
const now = (): HeapNow => { const h = getHeapStatistics(), m = process.memoryUsage(); return { used: h.used_heap_size, limit: h.heap_size_limit, rss: m.rss, buffers: m.arrayBuffers }; };
const mb = (n: number): number => Math.round(n / 1048576);

/**
 * The least that was in use in two minutes: what is above it was garbage. A line when that is half of the limit, another for each tenth
 * more, and one when it has gone again.
 */
export function watchHeap(log: Pick<Log, 'warn' | 'info'>, facts: () => Record<string, unknown>, o: { everyMs?: number; samples?: number; read?: () => HeapNow } = {}): () => void {
  const { everyMs = 10_000, samples = 12, read = now } = o, seen: number[] = [];
  let said = 0;
  const t = setInterval(() => {
    const h = read();
    if (seen.push(h.used) > samples) seen.shift();
    const floor = Math.min(...seen), part = floor / h.limit, step = Math.floor(part * 10);
    if (part >= 0.5 && step > said && (seen.length === samples || h.used / h.limit >= 0.75)) {
      said = step;
      let more: Record<string, unknown> = {};
      try { more = facts(); } catch { /* the figures alone, then */ }
      log.warn(`memory: at least ${Math.round(part * 100)} % of the heap is in use`, { usedMB: mb(h.used), limitMB: mb(h.limit), rssMB: mb(h.rss), buffersMB: mb(h.buffers), ...more });
    } else if (said && part < 0.4) { said = 0; log.info(`memory: back to ${Math.round(part * 100)} % of the heap`); }
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}
