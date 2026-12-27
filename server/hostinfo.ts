// This machine: CPU, memory, disk, load, its GPU, the CLI's version, and what each session's process tree uses.
// Sampling CPU is free. Anything that starts a process runs often only while someone is looking.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { appendFile, readFile, rename, stat, statfs, writeFile } from 'node:fs/promises';
import { cpus, hostname, loadavg, totalmem, uptime } from 'node:os';
import type { CpuInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { GpuInfo, HostInfo, HostSample } from '../shared/types.ts';
import { createIntel } from './intel.ts';
import type { Config, HostInfoService, Log, RegistryService } from './services.ts';

export interface HostInfoOptions {
  sampleMs?: number; procMs?: number; historyMax?: number;
  platform?: string;
  run?: (cmd: string, args: string[], timeoutMs: number) => Promise<string>;
  statfs?: (path: string) => Promise<{ blocks: number; bfree: number; bavail: number; bsize: number }>;
  read?: (path: string) => Promise<string>;
  intel?: ReturnType<typeof createIntel>;
  cpus?: () => CpuInfo[];
  now?: () => number;
  /** The name was chosen here. */
  named?: () => boolean;
  /** Calls back when it may be another one. It is told at once: whoever has just changed it sees the old one otherwise. */
  renamed?: (cb: () => void) => unknown;
}

/* ----------------------------------------------------------------- parsing */

export interface CpuTotals { idle: number; total: number }
export function cpuTotals(list: CpuInfo[]): CpuTotals {
  let idle = 0, total = 0;
  for (const { times: t } of list) { idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq; }
  return { idle, total };
}
/** Busy share between two readings; undefined when no time has passed (or the counters went back after a core was parked). */
export function cpuPercent(a: CpuTotals, b: CpuTotals): number | undefined {
  const total = b.total - a.total, idle = b.idle - a.idle;
  return total > 0 && idle >= 0 ? Math.min(100, Math.max(0, (1 - idle / total) * 100)) : undefined;
}

/** What Activity Monitor calls "Memory Used": app memory + wired + compressed. File cache is not in it. */
export function parseVmStat(text: string): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const get = (label: string): number | undefined => { const m = new RegExp(`^"?${label}"?:\\s+(\\d+)\\.?`, 'm').exec(text); return m ? Number(m[1]) : undefined; };
  const anon = get('Anonymous pages'), wired = get('Pages wired down'), packed = get('Pages occupied by compressor');
  if (!page || anon === undefined || wired === undefined || packed === undefined) return null;
  return (Math.max(0, anon - (get('Pages purgeable') ?? 0)) + wired + packed) * page;
}

export function parseMeminfo(text: string): { used: number; total: number } | null {
  const kb = (k: string): number | undefined => { const m = new RegExp(`^${k}:\\s+(\\d+) kB`, 'm').exec(text); return m ? Number(m[1]) * 1024 : undefined; };
  const total = kb('MemTotal');
  const available = kb('MemAvailable') ?? ((kb('MemFree') ?? 0) + (kb('Buffers') ?? 0) + (kb('Cached') ?? 0));
  return total ? { total, used: Math.max(0, total - available) } : null;
}

export function parseOsRelease(text: string): string | undefined {
  const get = (k: string): string | undefined => new RegExp(`^${k}=(?:"([^"]*)"|(.*))$`, 'm').exec(text)?.slice(1).find(x => x !== undefined)?.trim() || undefined;
  const name = get('NAME')?.replace(/ GNU\/Linux$/, ''), version = get('VERSION_ID');
  return name ? (version ? `${name} ${version}` : name) : get('PRETTY_NAME');
}

/** ps TIME: [[days-]hours:]minutes:seconds[.hundredths] */
export function parseCpuTime(s: string): number {
  const [, days = '0', rest = ''] = /^(?:(\d+)-)?(.*)$/.exec(s.trim()) ?? [];
  return rest.split(':').reduce((sum, x) => sum * 60 + (Number(x) || 0), 0) + Number(days) * 86_400;
}

export interface Proc { pid: number; ppid: number; rss: number; cpuSec: number; pcpu: number }
/** Output of `ps -axo pid=,ppid=,rss=,time=,pcpu=`. */
export function parsePs(text: string): Map<number, Proc> {
  const out = new Map<number, Proc>();
  for (const line of text.split('\n')) {
    const [pid, ppid, rss, time, pcpu] = line.trim().split(/\s+/);
    if (!pid || !ppid || !time || !/^\d+$/.test(pid)) continue;
    out.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), rss: (Number(rss) || 0) * 1024, cpuSec: parseCpuTime(time), pcpu: Number((pcpu ?? '0').replace(',', '.')) || 0 });
  }
  return out;
}

/** The processes under each root. A root inside another root's tree is counted under itself only. */
export function trees(procs: Map<number, Proc>, roots: Iterable<number>): Map<number, number[]> {
  const isRoot = new Set(roots), kids = new Map<number, number[]>(), out = new Map<number, number[]>();
  for (const p of procs.values()) if (p.ppid !== p.pid) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)!).push(p.pid);
  for (const root of isRoot) {
    if (!procs.has(root)) continue;
    const seen = new Set([root]), queue = [root];
    for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
      for (const k of kids.get(pid) ?? []) if (!seen.has(k) && !isRoot.has(k)) { seen.add(k); queue.push(k); }
    }
    out.set(root, [...seen]);
  }
  return out;
}

/** utime + stime from /proc/<pid>/stat in seconds. The command may hold spaces and brackets, so count from the last one. */
export function parseProcStat(text: string): number | undefined {
  const f = text.slice(text.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(f[11]) + Number(f[12]);
  return Number.isFinite(ticks) ? ticks / 100 : undefined; // USER_HZ is 100 on every Linux we run on
}

// Windows's own comes last. WSL's crashes, whatever it is asked, from when Windows gets a new driver until WSL starts again.
const SMI = ['nvidia-smi', '/usr/lib/wsl/lib/nvidia-smi', '/mnt/c/Windows/System32/nvidia-smi.exe'];
export const GPU_QUERY = ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,driver_version', '--format=csv,noheader,nounits'];
/** One line for each GPU: "NVIDIA GeForce RTX 4070, 34, 6120, 16303, 52, 180.11, 300.00, 581.42". What one does not tell is "[N/A]". */
export function parseGpus(text: string): GpuInfo[] {
  return text.split('\n').flatMap(l => {
    const f = l.split(',').map(x => x.trim()), n = (i: number): number | undefined => { const v = f[i] ? Number(f[i]) : NaN; return Number.isFinite(v) && v >= 0 ? v : undefined; };
    if (f.length < 8 || !f[0] || /^\[|failed|error/i.test(f[0])) return [];
    const pct = n(1), used = n(2), total = n(3), temp = n(4), watts = n(5), maxWatts = n(6), driver = f[7] && /^[\d.]+$/.test(f[7]) ? f[7] : undefined;
    return [{
      name: f[0].slice(0, 80), ...(pct !== undefined ? { pct: Math.min(100, pct) } : {}), ...(used !== undefined && total ? { mem: { used: used * 2 ** 20, total: total * 2 ** 20 } } : {}),
      ...(temp !== undefined ? { temp: Math.round(temp) } : {}), ...(watts !== undefined ? { watts: Math.round(watts) } : {}), ...(maxWatts ? { maxWatts: Math.round(maxWatts) } : {}), ...(driver ? { driver } : {}),
    }];
  });
}
export const IOREG = ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'];
/** A Mac's, as ioreg has it: how busy it is and what it is called. It has no memory of its own, and no more of it can be read without root. */
export function parseIoreg(text: string): GpuInfo[] {
  return text.split(/^\+-o /m).flatMap(b => {
    const pct = /"Device Utilization %"=(\d{1,3})\b/.exec(b)?.[1];
    return pct === undefined ? [] : [{ name: /^\s*"model" = "([^"]{1,80})"$/m.exec(b)?.[1] ?? 'GPU', pct: Math.min(100, Number(pct)) }];
  });
}
/** What several do together: the busiest, and all of their memory. */
export function gpuNow(list: readonly GpuInfo[] | undefined): { gpu?: number; vram?: number } {
  const busy = (list ?? []).flatMap(g => (g.pct === undefined ? [] : [g.pct])), mem = (list ?? []).flatMap(g => (g.mem ? [g.mem] : [])), total = mem.reduce((a, m) => a + m.total, 0);
  return { ...(busy.length ? { gpu: Math.max(...busy) } : {}), ...(total ? { vram: (mem.reduce((a, m) => a + m.used, 0) / total) * 100 } : {}) };
}

/* ----------------------------------------------------------------- history */

const MINUTE = 60_000, KEEP_HOURS = 72, KEEP = KEEP_HOURS * 60;

export interface Minutes {
  /** One reading; `mem` is undefined while it is not known, and the GPU's where there is none. */
  add(t: number, cpu: number, mem: number | undefined, gpu?: { gpu?: number; vram?: number }): void;
  last(hours: number): HostSample[];
  /** Resolves once what has been added so far is on disk, or could not be. */
  flushed(): Promise<void>;
}

/** An averaged sample a minute for three days, on disk, because the deck restarts with every update. One line each, so that adding one is cheap. */
export function createMinutes(file: string | undefined, log: Log, now: () => number): Minutes {
  let all: HostSample[] = [], fresh: HostSample[] = [], lines = 0, tidy = false, complained = false, disk: Promise<void> = Promise.resolve();
  let cur: { minute: number; t: number; cpu: number; n: number; mem: number; memN: number; gpu: number; gpuN: number; vram: number; vramN: number } | undefined;

  const line = (s: HostSample): string => JSON.stringify(s) + '\n';
  if (file) {
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { /* first run */ }
    const from = now() - KEEP_HOURS * 60 * MINUTE, until = now() + MINUTE; // a clock that was wrong for a while must not hide what comes after
    for (const l of text.split('\n')) {
      if (!l) continue;
      lines++;
      let s: Partial<HostSample> | null = null;
      try { s = JSON.parse(l) as Partial<HostSample> | null; } catch { /* cut short by a full disk or a power cut */ }
      const ok = [s?.t, s?.cpu, s?.mem].every(v => typeof v === 'number' && Number.isFinite(v));
      if (ok && s!.t! > from && s!.t! <= until) all.push({ t: s!.t!, cpu: s!.cpu!, mem: s!.mem!, ...Object.fromEntries((['gpu', 'vram'] as const).filter(k => Number.isFinite(s![k])).map(k => [k, s![k]])) });
    }
    all = all.sort((a, b) => a.t - b.t).slice(-KEEP);
    tidy = lines > all.length + 60 || (text !== '' && !text.endsWith('\n'));
  }

  function save(s: HostSample): void {
    if (!file) return;
    fresh.push(s);
    disk = disk.then(async () => {
      if (!fresh.length) return; // went out with the one before
      const out = fresh;
      fresh = [];
      if (tidy || lines > 2 * KEEP) {
        const tmp = `${file}.tmp`, kept = [...all];
        await writeFile(tmp, kept.map(line).join(''), { mode: 0o600 });
        await rename(tmp, file);
        lines = kept.length; tidy = false;
      } else { await appendFile(file, out.map(line).join(''), { mode: 0o600 }); lines += out.length; }
    }).catch((e: unknown) => {
      tidy = true; // the last line may be incomplete, and some may be missing
      if (!complained) { complained = true; log.warn('host history not saved', (e as NodeJS.ErrnoException).code ?? (e as Error).name); }
    });
  }

  function close(): void {
    if (!cur) return;
    const s: HostSample = { t: cur.t, cpu: round(cur.cpu / cur.n), mem: cur.memN ? round(cur.mem / cur.memN) : 0, ...(cur.gpuN ? { gpu: round(cur.gpu / cur.gpuN) } : {}), ...(cur.vramN ? { vram: round(cur.vram / cur.vramN) } : {}) };
    cur = undefined;
    while (all.length && all[all.length - 1]!.t >= s.t) { all.pop(); tidy = true; } // the clock was set back: those were never then
    all.push(s);
    if (all.length > KEEP) all.splice(0, all.length - KEEP);
    save(s);
  }

  return {
    add(t, cpu, mem, g) {
      const minute = Math.floor(t / MINUTE);
      if (cur && cur.minute !== minute) close();
      cur ??= { minute, t, cpu: 0, n: 0, mem: 0, memN: 0, gpu: 0, gpuN: 0, vram: 0, vramN: 0 };
      cur.t = t; cur.cpu += cpu; cur.n++;
      if (mem !== undefined) { cur.mem += mem; cur.memN++; }
      if (g?.gpu !== undefined) { cur.gpu += g.gpu; cur.gpuN++; }
      if (g?.vram !== undefined) { cur.vram += g.vram; cur.vramN++; }
    },
    last(hours) { const from = now() - hours * 60 * MINUTE; return all.filter(s => s.t >= from); },
    flushed: () => disk,
  };
}

/* ----------------------------------------------------------------- service */

const defaultRun = (cmd: string, args: string[], timeoutMs: number): Promise<string> => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 << 20, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }, (err, out) => { if (err) reject(err); else resolve(out); });
});
const round = (n: number): number => Math.round(n * 10) / 10;

export interface HostService extends HostInfoService {
  /** One sample a minute, oldest first, for up to 72 hours. */
  history(hours: number): HostSample[];
  stop(): Promise<void>;
}

/** As df has it: what is kept for root is neither used nor free, so a disk can be full with some of it left. */
export function diskOf(s: { blocks: number; bfree: number; bavail: number; bsize: number }, mount: string): { used: number; total: number; mount: string } {
  const used = (s.blocks - s.bfree) * s.bsize;
  return { used, total: used + s.bavail * s.bsize, mount };
}

export function createHostInfo(config: Config, log: Log, registry: Pick<RegistryService, 'list'>, o: HostInfoOptions = {}): HostService {
  const sampleMs = o.sampleMs ?? 2000, procMs = o.procMs ?? 4000, historyMax = o.historyMax ?? 300;
  const platform = o.platform ?? process.platform, mac = platform === 'darwin';
  const run = o.run ?? defaultRun, space = o.statfs ?? statfs, read = o.read ?? ((p: string) => readFile(p, 'utf8')), readCpus = o.cpus ?? cpus, now = o.now ?? Date.now;
  const subs = new Set<(i: HostInfo) => void>();
  const history: HostSample[] = [];
  const minutes = createMinutes(config.dataDir ? join(config.dataDir, 'host-history.jsonl') : undefined, log, now);

  let timer: NodeJS.Timeout | undefined;
  let lastCpu = cpuTotals(readCpus()), cpuPct: number | undefined;
  let own: GpuInfo[] = [], ownAt = 0, smi: string | null | undefined, arcs: GpuInfo[] = [], arcsAt = 0, intel = mac ? null : o.intel ?? createIntel({ now }), wsl: boolean | undefined;
  let mem: HostInfo['mem'], disk: HostInfo['disk'], mount: string | undefined, osName: string | undefined, cliVersion: string | undefined;
  let sessions: HostInfo['sessions'], sessionsAt = 0;
  let lastProcs: { at: number; cpu: Map<number, number> } | undefined;
  const due = { mem: 0, disk: 0, version: 0, procs: 0, gpu: 0, intel: 0 };
  const running = new Set<string>(), complained = new Set<string>();

  /** At most one of each at a time, so that a hung command can never pile up. */
  async function once(name: string, f: () => Promise<void>): Promise<void> {
    if (running.has(name)) return;
    running.add(name);
    try { await f(); } catch (e) {
      if (!complained.has(name)) { complained.add(name); log.warn(`host info: ${name} unavailable`, (e as NodeJS.ErrnoException).code ?? (e as Error).name); }
    } finally { running.delete(name); }
  }

  const readMem = (): Promise<void> => once('memory', async () => {
    if (mac) { const used = parseVmStat(await run('/usr/bin/vm_stat', [], 3000)); if (used !== null) mem = { used: Math.min(used, totalmem()), total: totalmem() }; }
    else mem = parseMeminfo(await read('/proc/meminfo')) ?? mem;
  });

  const readDisk = (): Promise<void> => once('disk', async () => {
    mount ??= await mountPoint(config.home);
    const own = diskOf(await space(config.home), mount);
    disk = own;
    if (mac) return;
    wsl ??= /microsoft/i.test(await read('/proc/sys/kernel/osrelease').catch(() => ''));
    if (!wsl) return;
    const c = await space('/mnt/c').then(s => diskOf(s, 'C:'), () => undefined); // WSL's own disk says 1 TB; it is a file there
    if (c && c.total - c.used < own.total - own.used) disk = c;
  });

  const readGpu = (): Promise<void> => once('gpu', async () => {
    if (smi === null) return;
    let why: unknown;
    for (const cmd of mac ? ['/usr/sbin/ioreg'] : smi ? [smi, ...SMI.filter(x => x !== smi)] : SMI) {
      try { own = mac ? parseIoreg(await run(cmd, IOREG, 5000)) : parseGpus(await run(cmd, GPU_QUERY, 8000)); ownAt = now(); smi = cmd; return; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') why ??= e; }
    }
    if (why === undefined) { smi = null; return; } // none here: never again
    due.gpu = now() + 5 * 60_000; // it is there, and has nothing to say
    throw why;
  });
  const readIntel = (): Promise<void> => once('intel gpu', async () => {
    const l = await intel!.read(), first = !arcsAt;
    if (!l) { intel = null; return; }
    arcs = l; arcsAt = now();
    if (first) due.intel = now() + sampleMs; // how busy it is takes two readings
  });
  /** What was read minutes ago is not what it is. */
  const gpus = (): GpuInfo[] => [...(now() - ownAt < 120_000 ? own : []), ...(now() - arcsAt < 120_000 ? arcs : [])];

  /** On macOS the home folder is on the data volume behind a firmlink; to the person that is simply the disk. */
  async function mountPoint(path: string): Promise<string> {
    if (mac && path.startsWith('/Users/')) return '/';
    let at = path;
    for (const dev = (await stat(at)).dev; at !== '/'; at = dirname(at)) if ((await stat(dirname(at))).dev !== dev) break;
    return at;
  }

  const readOs = (): Promise<void> => once('os', async () => {
    osName = mac ? `macOS ${(await run('/usr/bin/sw_vers', ['-productVersion'], 3000)).trim()}` : parseOsRelease(await read('/etc/os-release'));
  });

  const readVersion = (): Promise<void> => once('cli version', async () => {
    cliVersion = /\d+\.\d+\.\d+\S*/.exec(await run(config.claudeBin, ['--version'], 10_000))?.[0] ?? cliVersion;
  });

  const readProcs = (): Promise<void> => once('processes', async () => {
    const live = registry.list().filter(s => s.pid);
    const at = now();
    if (!live.length) { sessions = []; sessionsAt = at; lastProcs = undefined; return; }
    const procs = parsePs(await run('ps', ['-axo', 'pid=,ppid=,rss=,time=,pcpu='], 3500));
    const under = trees(procs, live.map(s => s.pid!));
    // Linux ps counts whole seconds, too coarse for a 4 s window.
    if (!mac) await Promise.all([...under.values()].flat().map(async pid => { try { const t = parseProcStat(await read(`/proc/${pid}/stat`)); if (t !== undefined) procs.get(pid)!.cpuSec = t; } catch { /* exited */ } }));
    const cpu = new Map([...procs.values()].map(p => [p.pid, p.cpuSec])); // all of them: a long-lived process may belong to a session only from the next round on
    const prev = lastProcs && at - lastProcs.at < procMs * 4 ? lastProcs : undefined;
    const wall = prev ? Math.max(0.1, (at - prev.at) / 1000) : 1;
    sessions = live.flatMap(s => {
      const pids = under.get(s.pid!);
      if (!pids) return [];
      let use = 0, rss = 0;
      for (const pid of pids) {
        const p = procs.get(pid)!, before = prev?.cpu.get(pid);
        rss += p.rss;
        // A process that appeared in between has spent all of its time in this window; with no window yet, use the system's own average.
        use += prev ? (Math.max(0, p.cpuSec - (before ?? 0)) / wall) * 100 : p.pcpu;
      }
      return [{ sid: s.sid, name: s.name, cpu: round(use), mem: rss }];
    }).sort((a, b) => b.cpu - a.cpu || b.mem - a.mem);
    sessionsAt = at;
    lastProcs = { at, cpu };
  });

  const info = (): HostInfo => {
    const out: HostInfo = {
      id: config.hostId, name: config.hostName, status: 'online', lastSeen: now(), hostname: hostname(), platform, cores: readCpus().length,
      load: loadavg().map(round) as [number, number, number], uptimeSec: Math.round(uptime()), home: config.home, start: config.startDir ?? join(config.home, 'dev'), history: [...history],
    };
    if (o.named?.()) out.named = true;
    if (osName) out.os = osName;
    if (cpuPct !== undefined) out.cpuPct = round(cpuPct);
    if (mem) out.mem = mem;
    if (disk) out.disk = disk;
    const g = gpus();
    if (g.length) out.gpus = g;
    if (cliVersion) out.cliVersion = cliVersion;
    if (sessions && now() - sessionsAt < procMs * 4) out.sessions = sessions;
    return out;
  };

  function tick(): void {
    const t = now(), watched = subs.size > 0;
    const cur = cpuTotals(readCpus()), pct = cpuPercent(lastCpu, cur);
    if (pct !== undefined) cpuPct = pct;
    if (cur.total !== lastCpu.total) lastCpu = cur;
    if (cpuPct !== undefined) {
      const memPct = mem && (mem.used / mem.total) * 100;
      const g = gpuNow(gpus());
      history.push({ t, cpu: round(cpuPct), mem: round(memPct ?? 0), ...(g.gpu !== undefined ? { gpu: round(g.gpu) } : {}), ...(g.vram !== undefined ? { vram: round(g.vram) } : {}) });
      minutes.add(t, cpuPct, memPct, g);
      if (history.length > historyMax) history.splice(0, history.length - historyMax);
    }
    const every = (k: keyof typeof due, ms: number): boolean => { if (t < due[k]) return false; due[k] = t + ms - sampleMs / 2; return true; };
    if (every('mem', watched ? 4000 : 20_000)) void readMem();
    if (smi !== null && every('gpu', watched ? 5000 : 30_000)) void readGpu();
    if (intel !== null && every('intel', watched ? 5000 : 30_000)) void readIntel();
    if (every('disk', 60_000)) void readDisk();
    if (every('version', 10 * 60_000)) void readVersion();
    if (watched && every('procs', procMs)) void readProcs();
    if (watched) emit();
  }
  function emit(): void {
    const i = info();
    for (const cb of [...subs]) { try { cb(i); } catch (e) { log.error('host listener failed', e); } }
  }

  o.renamed?.(() => { if (timer && subs.size) emit(); });

  return {
    start() {
      if (timer) return;
      lastCpu = cpuTotals(readCpus());
      void readOs();
      tick();
      timer = setInterval(tick, sampleMs);
      timer.unref();
    },
    stop() { clearInterval(timer); timer = undefined; return minutes.flushed(); },
    info,
    history: hours => minutes.last(hours),
    onChange(cb) {
      subs.add(cb);
      if (subs.size === 1 && timer) { // someone just looked: fresh numbers now rather than at the next turn
        due.mem = due.procs = now() + Math.min(procMs, 4000) - sampleMs / 2;
        void Promise.all([readMem(), readProcs()]).then(() => { if (subs.size) emit(); });
      }
      return () => { subs.delete(cb); };
    },
  };
}
