// An Intel graphics card (i915), read without root and without a tool. Its own counters need a permission that a container does not have
// (perf_event_paranoid), so this is what anyone may read (as i915 does it on Linux 6.8):
// - Every program's file on the card says how long each engine worked for it (/proc/<pid>/fdinfo). That is the truth, and only of the
//   programs that this user may look into: not of another container that has the same card.
// - The kernel says how long the whole card slept (rc6). That is everybody's, and far too much: a video encoder that works 29 % keeps it awake 96 %.
// So it is the busiest engine, and where no program here is at it, how long the card was awake.

import { readdirSync, readlinkSync } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { GpuInfo } from '../shared/types.ts';

/** By what the card says it is. Memory only where every card of that name has the same. */
const NAMES: Record<string, [name: string, gib?: number]> = {
  '0x56a0': ['Arc A770'], '0x56a1': ['Arc A750', 8], '0x56a2': ['Arc A580', 8], '0x56a5': ['Arc A380', 6], '0x56a6': ['Arc A310', 4],
};

interface Card { dir: string; slot: string; name: string; total?: number; energy: string; limit: string; gts: string[] }
interface Reading { t: number; slept: (number | undefined)[]; energy?: number; clients: Map<string, Client> }
export interface Client { engines: Map<string, { ns: number; of: number }>; local: number }

/** What a program's file on a card says. Lines are "drm-engine-video:\t77591280 ns", "drm-engine-capacity-video:\t2", "drm-resident-local0:\t55676 KiB". */
export function parseFdinfo(text: string): { id: string; slot: string; client: Client } | undefined {
  const f = new Map(text.split('\n').flatMap(l => { const i = l.indexOf(':'); return i < 0 || !l.startsWith('drm-') ? [] : [[l.slice(4, i), l.slice(i + 1).trim()] as const]; }));
  const id = f.get('client-id'), slot = f.get('pdev');
  if (f.get('driver') !== 'i915' || !id || !slot) return undefined;
  const engines: Client['engines'] = new Map();
  let local = 0;
  for (const [k, v] of f) {
    const n = /^engine-(?!capacity-)([\w-]+)$/.exec(k), ns = n && /^(\d+) ns$/.exec(v);
    if (ns) engines.set(n[1]!, { ns: Number(ns[1]), of: Math.max(1, Number(f.get(`engine-capacity-${n[1]}`)) || 1) });
    const m = /^resident-local\d+$/.test(k) ? /^(\d+)(?: (KiB|MiB|GiB))?$/.exec(v) : null;
    if (m) local += Number(m[1]) * ({ KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 }[m[2] ?? ''] ?? 1);
  }
  return { id, slot, client: { engines, local } };
}

/** How long the busiest engine worked between two readings, in percent. Of a program that was not there before, all of its time is in between. */
export function busiest(before: ReadonlyMap<string, Client>, after: ReadonlyMap<string, Client>, ms: number): number {
  const sum = new Map<string, number>();
  for (const [id, c] of after) for (const [e, x] of c.engines) sum.set(e, (sum.get(e) ?? 0) + Math.max(0, x.ns - (before.get(id)?.engines.get(e)?.ns ?? 0)) / x.of);
  return Math.min(100, Math.max(0, ...sum.values()) / (ms * 1e4));
}

const num = (s: string | undefined): number | undefined => { const n = s === undefined || !s.trim() ? NaN : Number(s); return Number.isFinite(n) && n >= 0 ? n : undefined; };
const text = (p: string): Promise<string | undefined> => readFile(p, 'utf8').then(s => s.trim(), () => undefined);
const list = (p: string): Promise<string[]> => readdir(p).catch(() => []);

export function createIntel(o: { drm?: string; proc?: string; now?: () => number } = {}): { read(): Promise<GpuInfo[] | null> } {
  const drm = o.drm ?? '/sys/class/drm', proc = o.proc ?? '/proc', now = o.now ?? Date.now;
  let cards: Card[] | undefined;
  const last = new Map<string, Reading>();

  async function find(): Promise<Card[]> {
    const out: Card[] = [];
    for (const c of (await list(drm)).filter(x => /^card\d+$/.test(x)).sort()) {
      const dir = join(drm, c), dev = join(dir, 'device');
      if (await text(join(dev, 'vendor')) !== '0x8086' || basename(await readlink(join(dev, 'driver')).catch(() => '')) !== 'i915') continue;
      // only a card of its own measures its power: not what is part of a processor
      for (const h of await list(join(dev, 'hwmon'))) {
        const at = join(dev, 'hwmon', h), energy = join(at, 'energy1_input'), slot = /^PCI_SLOT_NAME=(.+)$/m.exec(await text(join(dev, 'uevent')) ?? '')?.[1];
        if (!slot || await text(join(at, 'name')) !== 'i915' || num(await text(energy)) === undefined) continue;
        const [name, gib] = NAMES[await text(join(dev, 'device')) ?? ''] ?? ['graphics card'];
        out.push({ dir, slot, name: `Intel ${name}`, ...(gib ? { total: gib * 2 ** 30 } : {}), energy, limit: join(at, 'power1_max'), gts: (await list(join(dir, 'gt'))).filter(x => /^gt\d+$/.test(x)).sort().map(x => join(dir, 'gt', x, 'rc6_residency_ms')) });
        break;
      }
    }
    return out;
  }

  /** The programs that have a card open. Looking at links under /proc waits for nothing, and here it is ten times cheaper than waiting for each. */
  async function clients(): Promise<Map<string, Map<string, Client>>> {
    const out = new Map<string, Map<string, Client>>(), files: string[] = [];
    for (const pid of (await list(proc)).filter(x => /^\d+$/.test(x))) {
      try { for (const fd of readdirSync(join(proc, pid, 'fd'))) { try { if (readlinkSync(join(proc, pid, 'fd', fd)).startsWith('/dev/dri/')) files.push(join(proc, pid, 'fdinfo', fd)); } catch { /* it was closed */ } } } catch { /* ended, or somebody else's */ }
      await new Promise(f => setImmediate(f));
    }
    for (const f of files) {
      const x = parseFdinfo(await text(f) ?? '');
      if (x) { if (!out.has(x.slot)) out.set(x.slot, new Map()); out.get(x.slot)!.set(x.id, x.client); } // a file that was handed on is the same one
    }
    return out;
  }

  /** Null: there is none, and none will come. */
  async function read(): Promise<GpuInfo[] | null> {
    cards ??= await find();
    if (!cards.length) return null;
    const all = await clients();
    return Promise.all(cards.map(async (c): Promise<GpuInfo> => {
      const t = now(), slept = await Promise.all(c.gts.map(async p => num(await text(p)))), energy = num(await text(c.energy)), mine = all.get(c.slot) ?? new Map<string, Client>();
      const limit = num(await text(c.limit)), was = last.get(c.slot), ms = was ? t - was.t : 0;
      last.set(c.slot, { t, slept, ...(energy === undefined ? {} : { energy }), clients: mine });
      const used = [...mine.values()].reduce((a, x) => a + x.local, 0), out: GpuInfo = { name: c.name, ...(c.total ? { mem: { used: Math.min(used, c.total), total: c.total } } : {}), driver: 'i915' };
      if (limit) out.maxWatts = Math.round(limit / 1e6);
      if (!was || ms <= 0) return out;
      const awake = Math.max(-1, ...slept.map((s, i) => (s === undefined || was.slept[i] === undefined || s < was.slept[i]! ? -1 : Math.min(100, Math.max(0, 100 * (1 - (s - was.slept[i]!) / ms)))))), busy = busiest(was.clients, mine, ms);
      out.pct = Math.round(busy >= 0.5 || awake < 1 ? busy : awake);
      if (energy !== undefined && was.energy !== undefined && energy >= was.energy) out.watts = Math.round((energy - was.energy) / 1e3 / ms);
      return out;
    }));
  }

  return { read };
}
