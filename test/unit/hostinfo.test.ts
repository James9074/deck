import type { CpuInfo } from 'node:os';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostInfo, SessionSummary } from '../../shared/types.ts';
import { cpuPercent, cpuTotals, createHostInfo, createMinutes, diskOf, GPU_QUERY, gpuNow, parseCpuTime, parseGpus, parseIoreg, parseMeminfo, parseOsRelease, parseProcStat, parsePs, parseVmStat, trees } from '../../server/hostinfo.ts';
import type { HostInfoOptions, HostService } from '../../server/hostinfo.ts';
import { registerHistory } from '../../server/claude/routes.ts';
import { silentLog } from '../../server/log.ts';
import type { Config, Ctx, Handler } from '../../server/services.ts';

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10798.
Pages active:                            236875.
Pages inactive:                          233738.
Pages speculative:                         2442.
Pages throttled:                              0.
Pages wired down:                        209093.
Pages purgeable:                          11857.
"Translation faults":                2949928221.
Pages copy-on-write:                  116953541.
File-backed pages:                        92402.
Anonymous pages:                         380653.
Pages stored in compressor:             1996647.
Pages occupied by compressor:            320915.
Decompressions:                       302469931.
`;
const MEMINFO = `MemTotal:       16384000 kB
MemFree:          500000 kB
MemAvailable:   12000000 kB
Buffers:          100000 kB
Cached:         11000000 kB
SwapTotal:             0 kB
`;
const PS = `    1     0  15040 199:25.67   0.0
  100     1  10240   0:10.00   5.0
  101   100  20480   0:20.00  10.5
  102   101   1024   0:00.50   0.0
  200     1   2048   1:00.00   1.0
  201   100   4096   0:01.00   2.0
  300   201   8192   0:00.10   0.3
garbage line
`;

describe('parsing', () => {
  it('macOS memory: app, wired and compressed, not the file cache', () => {
    expect(parseVmStat(VM_STAT)).toBe((380653 - 11857 + 209093 + 320915) * 16384);
    expect(parseVmStat(VM_STAT.replace('16384', '4096'))).toBe((380653 - 11857 + 209093 + 320915) * 4096);
    expect(parseVmStat('')).toBeNull();
    expect(parseVmStat(VM_STAT.replace('Anonymous', 'Other'))).toBeNull();
  });

  it('Linux memory: total minus available', () => {
    expect(parseMeminfo(MEMINFO)).toEqual({ total: 16384000 * 1024, used: 4384000 * 1024 });
    expect(parseMeminfo(MEMINFO.replace(/MemAvailable.*\n/, ''))).toEqual({ total: 16384000 * 1024, used: (16384000 - 11600000) * 1024 });
    expect(parseMeminfo('nothing')).toBeNull();
  });

  it('names the distribution', () => {
    expect(parseOsRelease('PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\n')).toBe('Ubuntu 24.04');
    expect(parseOsRelease('NAME="Debian GNU/Linux"\nVERSION_ID="12"')).toBe('Debian 12');
    expect(parseOsRelease('NAME=Fedora\nVERSION_ID=41')).toBe('Fedora 41');
    expect(parseOsRelease('NAME="Arch Linux"')).toBe('Arch Linux');
    expect(parseOsRelease('PRETTY_NAME="Odd"')).toBe('Odd');
    expect(parseOsRelease('')).toBeUndefined();
  });

  it('CPU from deltas', () => {
    const cpu = (busy: number, idle: number): CpuInfo[] => [{ model: '', speed: 0, times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }, { model: '', speed: 0, times: { user: 0, nice: 0, sys: 0, irq: 0, idle } }];
    expect(cpuTotals(cpu(10, 20))).toEqual({ idle: 40, total: 50 });
    expect(cpuPercent(cpuTotals(cpu(0, 0)), cpuTotals(cpu(50, 25)))).toBe(50);
    expect(cpuPercent({ idle: 5, total: 10 }, { idle: 5, total: 10 })).toBeUndefined();
    expect(cpuPercent({ idle: 50, total: 100 }, { idle: 10, total: 120 })).toBeUndefined(); // a core went away
    expect(cpuPercent({ idle: 0, total: 0 }, { idle: 110, total: 100 })).toBe(0);
  });

  it('CPU time as either ps prints it', () => {
    for (const [s, want] of [['0:12.34', 12.34], ['199:25.67', 199 * 60 + 25.67], ['4916:18.67', 4916 * 60 + 18.67], ['00:01:02', 62], ['10:00:00', 36_000], ['2-03:04:05', 2 * 86_400 + 3 * 3600 + 4 * 60 + 5], ['', 0], ['-', 0]] as const) expect([s, parseCpuTime(s)]).toEqual([s, want]);
  });

  it('the process table', () => {
    const p = parsePs(PS);
    expect(p.size).toBe(7);
    expect(p.get(101)).toEqual({ pid: 101, ppid: 100, rss: 20480 * 1024, cpuSec: 20, pcpu: 10.5 });
  });

  it('process trees, with a session inside another counted once', () => {
    const t = trees(parsePs(PS), [100, 201, 999]);
    expect([...t.get(100)!].sort()).toEqual([100, 101, 102]);
    expect([...t.get(201)!].sort()).toEqual([201, 300]);
    expect(t.has(999)).toBe(false);
    const loop = parsePs('1 2 0 0:00 0\n2 1 0 0:00 0\n0 0 0 0:00 0'); // never trust a parent chain to end
    expect([...trees(loop, [1]).get(1)!].sort()).toEqual([1, 2]);
  });

  it('CPU ticks of one Linux process, whatever its name', () => {
    const f = ['S', '1', '1', '1', '0', '-1', '0', '0', '0', '0', '0', '250', '50', '0', '0'];
    expect(parseProcStat(`42 (bash) ${f.join(' ')}`)).toBe(3);
    expect(parseProcStat(`42 (a) b (c) 1) ${f.join(' ')}`)).toBe(3);
    expect(parseProcStat('')).toBeUndefined();
  });
});

describe('nvidia-smi', () => {
  it('says what a GPU does, and leaves out what it does not know', () => {
    expect(parseGpus('NVIDIA GeForce RTX 4070, 34, 6120, 12282, 52, 180.11, 200.00, 572.16\n')).toEqual([{ name: 'NVIDIA GeForce RTX 4070', pct: 34, mem: { used: 6120 * 2 ** 20, total: 12282 * 2 ** 20 }, temp: 52, watts: 180, maxWatts: 200, driver: '572.16' }]);
    expect(parseGpus('Tesla T4, [N/A], [N/A], [N/A], [Not Supported], [N/A], [N/A], 535.1\nB, 100, 1, 2, 3, 4, 5, x\n')).toEqual([{ name: 'Tesla T4', driver: '535.1' }, { name: 'B', pct: 100, mem: { used: 2 ** 20, total: 2 ** 21 }, temp: 3, watts: 4, maxWatts: 5 }]);
    for (const x of ['', 'No devices were found\n', 'NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver, a, b, c, d, e, f, g\n', 'a, b\n', PS]) expect(parseGpus(x), x).toEqual([]);
    expect([gpuNow(undefined), gpuNow([{ name: 'a' }]), gpuNow([{ name: 'a', pct: 10, mem: { used: 1, total: 4 } }, { name: 'b', pct: 90, mem: { used: 1, total: 4 } }])]).toEqual([{}, {}, { gpu: 90, vram: 25 }]);
  });
});

/** As macOS 26 writes it, shortened. */
const IOREG_M4 = `+-o AGXAcceleratorG16G  <class AGXAcceleratorG16G, id 0x100000abc, registered, matched, active, busy 0 (0 ms), retain 94>
    {
      "IOClass" = "AGXAcceleratorG16G"
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=3855187968,"Tiler Utilization %"=8,"recoveryCount"=1,"Renderer Utilization %"=7,"Device Utilization %"=9,"In use system memory"=423297024}
      "model" = "Apple M4"
      "gpu-core-count" = 10
    }

`;
describe('ioreg', () => {
  it('says how busy a Mac\'s GPU is, and its name', () => {
    expect(parseIoreg(IOREG_M4)).toEqual([{ name: 'Apple M4', pct: 9 }]);
    expect(parseIoreg(IOREG_M4.replace('"model" = "Apple M4"', '"model" = <414d44>').replace('%"=9', '%"=100') + IOREG_M4.replace('"Device Utilization %"=9,', ''))).toEqual([{ name: 'GPU', pct: 100 }]);
    expect(parseIoreg('')).toEqual([]);
  });
});

describe('the service', () => {
  let t: number, ran: string[], busy: number, idle: number, live: Partial<SessionSummary>[], ps: string, files: Record<string, string>, svc: HostService, fail: Set<string>;
  const config = { hostId: 'me', hostName: 'Me', home: tmpdir(), claudeBin: '/x/claude' } as Config;
  const options = (o: HostInfoOptions = {}): HostInfoOptions => ({
    platform: 'linux', now: () => t,
    cpus: () => [{ model: '', speed: 0, times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }],
    run: async cmd => {
      ran.push(cmd.replace(/^.*\//, ''));
      if (fail.has(cmd.replace(/^.*\//, ''))) throw Object.assign(new Error('no'), { code: 'ENOENT' });
      if (cmd.endsWith('vm_stat')) return VM_STAT;
      if (cmd.endsWith('sw_vers')) return '26.3\n';
      if (cmd.endsWith('ioreg')) return IOREG_M4;
      if (cmd.endsWith('claude')) return '2.1.330 (Claude Code)\n';
      return ps;
    },
    intel: { read: async () => null },
    read: async p => { const v = files[p]; if (v === undefined) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return v; },
    ...o,
  });
  const make = (o: HostInfoOptions = {}): HostService => { svc = createHostInfo(config, silentLog, { list: () => live as SessionSummary[] }, options(o)); return svc; };
  /** Let `n` sampling intervals pass, each with 25% CPU. */
  const pass = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) { t += 2000; busy += 500; idle += 1500; await vi.advanceTimersByTimeAsync(2000); } };
  const count = (cmd: string): number => ran.filter(c => c === cmd).length;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    t = 1_700_000_000_000; ran = []; busy = 0; idle = 0; live = []; ps = PS; fail = new Set();
    files = { '/proc/meminfo': MEMINFO, '/etc/os-release': 'NAME="Ubuntu"\nVERSION_ID="24.04"' };
  });
  afterEach(() => { svc?.stop(); vi.useRealTimers(); });
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  /** What reads real files takes as long as the machine needs. */
  const disk = async (): Promise<HostInfo['disk']> => { for (let i = 0; i < 1000 && !svc.info().disk; i++) await new Promise(r => setTimeout(r, 5)); await settle(); return svc.info().disk; };

  it('describes this machine', async () => {
    make().start();
    await disk(); await pass(2); await settle();
    const i = svc.info();
    expect(i).toMatchObject({ id: 'me', name: 'Me', status: 'online', lastSeen: t, os: 'Ubuntu 24.04', platform: 'linux', cores: 1, cpuPct: 25, cliVersion: '2.1.330', home: tmpdir(), mem: { total: 16384000 * 1024, used: 4384000 * 1024 } });
    expect(i.disk!.total).toBeGreaterThan(i.disk!.used);
    expect(i.disk!.mount.startsWith('/')).toBe(true);
    expect(i.load).toHaveLength(3);
    expect(i.uptimeSec).toBeGreaterThan(0);
    expect(i.sessions).toBeUndefined(); // nobody looked
  });

  it('shows an NVIDIA GPU, with its history', async () => {
    const smi: string[] = [], other = options().run!; let gone = false;
    make({ run: async (cmd, args, ms) => { if (!cmd.includes('nvidia-smi')) return other(cmd, args, ms); smi.push(cmd); if (cmd === 'nvidia-smi') throw Object.assign(new Error('no'), { code: 'ENOENT' }); if (gone) throw new Error('the driver is being updated'); expect(args).toEqual(GPU_QUERY); return 'NVIDIA GeForce RTX 4070, 34, 4500, 12000, 52, 180.11, 200.00, 572.16\n'; } }).start();
    await settle(); await pass(3); await settle();
    expect(svc.info().gpus).toEqual([{ name: 'NVIDIA GeForce RTX 4070', pct: 34, mem: { used: 4500 * 2 ** 20, total: 12000 * 2 ** 20 }, temp: 52, watts: 180, maxWatts: 200, driver: '572.16' }]);
    expect(svc.info().history!.at(-1)).toEqual({ t, cpu: 25, mem: 26.8, gpu: 34, vram: 37.5 });
    expect(smi).toEqual(['nvidia-smi', '/usr/lib/wsl/lib/nvidia-smi']); // found where WSL has it, and half a minute has not gone by
    await pass(80); await settle(); expect(smi.filter(x => x === 'nvidia-smi')).toHaveLength(1); expect(svc.history(1).at(-1)).toMatchObject({ gpu: 34, vram: 37.5 });
    gone = true; await pass(90); await settle(); expect([svc.info().gpus, 'gpu' in svc.info().history!.at(-1)!]).toEqual([undefined, false]); // what it was minutes ago is not what it is
    expect(smi.length).toBeLessThan(14); // one that fails is asked again after five minutes
  });
  it('asks Windows when WSL\'s own crashes, as it does after an update of the driver', async () => {
    const smi: string[] = [], other = options().run!, WIN = '/mnt/c/Windows/System32/nvidia-smi.exe'; let crashes = false;
    make({ run: async (cmd, args, ms) => {
      if (!cmd.includes('nvidia-smi')) return other(cmd, args, ms);
      smi.push(cmd);
      if (cmd !== WIN && crashes) throw Object.assign(new Error('Command failed'), { code: null, signal: 'SIGSEGV' });
      return `NVIDIA GeForce RTX 4070, ${cmd === WIN ? 2 : 34}, 803, 12282, 47.21, 39.56, 200.00, 591.44\n`;
    } }).start();
    await settle(); await pass(3); await settle(); expect([smi, svc.info().gpus![0]!.pct]).toEqual([['nvidia-smi'], 34]);
    crashes = true; await pass(32); await settle();
    expect(svc.info().gpus).toEqual([{ name: 'NVIDIA GeForce RTX 4070', pct: 2, mem: { used: 803 * 2 ** 20, total: 12282 * 2 ** 20 }, temp: 47, watts: 40, maxWatts: 200, driver: '591.44' }]);
    const n = smi.filter(x => x !== WIN).length; await pass(90); await settle(); expect(smi.filter(x => x !== WIN)).toHaveLength(n); expect(smi.at(-1)).toBe(WIN); expect(svc.info().gpus).toHaveLength(1); // and stays with that
  });
  it('shows one of Intel beside it, or alone', async () => {
    const arc = { name: 'Intel Arc A380', mem: { used: 2 ** 30, total: 4 * 2 ** 30 }, driver: 'i915' }, other = options().run!; let n = 0, gone = false;
    make({ intel: { read: async () => { if (gone) throw new Error('no'); return [{ ...arc, ...(n++ ? { pct: 40, watts: 30 } : {}) }]; } } }).start();
    await settle(); await pass(3); await settle(); expect([n, svc.info().gpus]).toEqual([2, [{ ...arc, pct: 40, watts: 30 }]]); // the second look comes soon
    await pass(2); await settle(); expect(svc.info().history!.at(-1)).toMatchObject({ gpu: 40, vram: 25 }); await pass(90); await settle(); expect(n).toBeLessThan(10);
    gone = true; await pass(130); await settle(); expect('gpus' in svc.info()).toBe(false); void svc.stop();
    make({ intel: { read: async () => [{ ...arc, pct: 7 }] }, run: async (cmd, args, ms) => (cmd === 'nvidia-smi' ? 'NVIDIA GeForce RTX 4070, 34, 1024, 4096, 52, 180.11, 200.00, 572.16\n' : other(cmd, args, ms)) }).start();
    await settle(); await pass(3); await settle(); expect(svc.info().gpus!.map(g => [g.name, g.pct])).toEqual([['NVIDIA GeForce RTX 4070', 34], ['Intel Arc A380', 7]]);
  });
  it('shows a Mac\'s, which has no memory of its own', async () => {
    make({ platform: 'darwin', intel: { read: async () => { throw new Error('never on a Mac'); } } }).start(); await settle(); await pass(3); await settle();
    expect(svc.info().gpus).toEqual([{ name: 'Apple M4', pct: 9 }]); expect(svc.info().history!.at(-1)).toMatchObject({ gpu: 9 }); expect('vram' in svc.info().history!.at(-1)!).toBe(false);
    const n = ran.filter(x => x === 'ioreg').length; await pass(60); await settle(); expect(ran.filter(x => x === 'ioreg').length - n).toBeLessThan(7); void svc.stop(); // every half minute while nobody looks
    fail.add('ioreg'); make({ platform: 'darwin' }).start(); await settle(); await pass(200); await settle(); expect('gpus' in svc.info()).toBe(false);
  });
  it('does not ask for NVIDIA\'s again where there is none, and never on a Mac', async () => {
    for (const platform of ['linux', 'darwin']) {
      const smi: string[] = [], other = options().run!; make({ platform, run: async (cmd, args, ms) => { if (!cmd.includes('nvidia-smi')) return other(cmd, args, ms); smi.push(cmd); throw Object.assign(new Error('no'), { code: 'ENOENT' }); } }).start();
      await settle(); await pass(200); await settle(); expect(smi.length).toBe(platform === 'linux' ? 3 : 0); expect('gpus' in svc.info()).toBe(platform === 'darwin'); void svc.stop();
    }
  });
  it('in WSL says what is left on the Windows drive, when that is less', async () => {
    const at = (free: number) => async (p: string) => (p === '/mnt/c' ? { blocks: 2000, bfree: free, bavail: free, bsize: 1e9 } : { blocks: 1026, bfree: 1020, bavail: 1020, bsize: 1e9 });
    files['/proc/sys/kernel/osrelease'] = '6.6.87.2-microsoft-standard-WSL2\n';
    make({ statfs: at(400) }).start(); expect(await disk()).toEqual({ used: 1600e9, total: 2000e9, mount: 'C:' }); void svc.stop();
    make({ statfs: at(1500) }).start(); expect(await disk()).toMatchObject({ used: 6e9, total: 1026e9 }); void svc.stop();
    make({ statfs: async p => { if (p === '/mnt/c') throw new Error('not mounted'); return at(0)(p); } }).start(); expect(await disk()).toMatchObject({ used: 6e9 }); void svc.stop();
    files['/proc/sys/kernel/osrelease'] = '6.8.0-generic\n'; make({ statfs: at(400) }).start(); expect(await disk()).toMatchObject({ used: 6e9 });
  });
  it('uses vm_stat on macOS', async () => {
    make({ platform: 'darwin' }).start();
    await settle();
    expect(svc.info()).toMatchObject({ os: 'macOS 26.3', mem: { total: totalmem() } });
    expect(svc.info().mem!.used).toBe(Math.min(totalmem(), (380653 - 11857 + 209093 + 320915) * 16384));
  });

  it('keeps a ring of samples, newest last', async () => {
    make({ historyMax: 5 }).start();
    await settle();
    expect(svc.info().history).toEqual([]);
    await pass(8);
    const h = svc.info().history!;
    expect(h).toHaveLength(5);
    expect(h.at(-1)).toEqual({ t, cpu: 25, mem: 26.8 });
    expect(h.map(x => x.t)).toEqual([4, 3, 2, 1, 0].map(n => t - n * 2000));
    h.push({ t: 0, cpu: 0, mem: 0 });
    expect(svc.info().history).toHaveLength(5); // a copy
  });

  it('keeps a sample a minute, which a restart does not lose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deck-host-')), here = { ...config, dataDir: dir } as Config;
    const start = async (): Promise<void> => { svc = createHostInfo(here, silentLog, { list: () => [] }, options()); svc.start(); await settle(); };
    try {
      t = 1_700_000_040_000; // on the minute
      await start();
      expect(svc.history(3)).toEqual([]);
      await pass(90);
      expect(svc.history(3).map(s => [s.t, s.cpu])).toEqual([[1_700_000_098_000, 25], [1_700_000_158_000, 25], [1_700_000_218_000, 25]]);
      expect(svc.history(3)[1]!.mem).toBe(26.8);
      await svc.stop();
      t += 5 * 60_000; // an update, and then some
      await start();
      await pass(60);
      const all = svc.history(3);
      expect(all.map(s => Math.floor((s.t - 1_700_000_040_000) / 60_000))).toEqual([0, 1, 2, 8, 9]); // the gap stays a gap
      expect(svc.history(1 / 60)).toHaveLength(1);
      expect(statSync(join(dir, 'host-history.jsonl')).mode & 0o777).toBe(0o600);

      const routes = new Map<string, Handler>();
      registerHistory({ on: (_m, p, h) => { routes.set(p, h); } }, { config: here, registry: {}, history: {}, files: {}, host: svc } as never);
      expect(await routes.get('history')!({ query: new URLSearchParams('hours=3') } as Ctx)).toEqual(all);
    } finally { await svc.stop(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs ps only while someone is subscribed, and at most every 4 s', async () => {
    live = [{ sid: 'a', name: 'A', pid: 100 }];
    make().start();
    await settle(); await pass(10); await settle();
    expect(count('ps')).toBe(0);
    const off = svc.onChange(() => {});
    await settle();
    expect(count('ps')).toBe(1); // at once, for the person who just looked
    await pass(10); await settle();
    expect(count('ps')).toBeGreaterThanOrEqual(5);
    expect(count('ps')).toBeLessThanOrEqual(6);
    off();
    const before = count('ps');
    await pass(10); await settle();
    expect(count('ps')).toBe(before);
  });

  it('asks for rarely changing things rarely', async () => {
    make({ platform: 'darwin' }).start();
    await settle(); await pass(60); await settle(); // two minutes, nobody looking
    expect([count('claude'), count('sw_vers')]).toEqual([1, 1]);
    expect(count('vm_stat')).toBeGreaterThanOrEqual(6);
    expect(count('vm_stat')).toBeLessThanOrEqual(8);
    await pass(300); await settle();
    expect(count('claude')).toBe(2);
  });

  it('tells subscribers about every sample, and stops when they leave', async () => {
    make().start();
    const a: HostInfo[] = [], b: HostInfo[] = [];
    const offA = svc.onChange(i => a.push(i)), offB = svc.onChange(() => { throw new Error('a bad listener'); }), offC = svc.onChange(i => b.push(i));
    await settle(); await pass(3);
    expect(a.length).toBeGreaterThanOrEqual(3);
    expect(b.length).toBe(a.length);
    offA(); offB(); offC();
    const n = a.length;
    await pass(3);
    expect(a.length).toBe(n);
  });

  it('tells another name at once', async () => {
    let changed = (): void => {};
    const mine = { ...config };
    svc = createHostInfo(mine, silentLog, { list: () => [] }, options({ renamed: cb => { changed = cb; } }));
    changed();
    svc.start();
    const told: string[] = [], off = svc.onChange(i => told.push(i.name));
    await settle();
    mine.hostName = 'Closet';
    changed();
    expect(told.at(-1)).toBe('Closet');
    off();
    const n = told.length;
    changed();
    expect(told.length).toBe(n);
  });

  it('adds up each session\'s process tree', async () => {
    live = [{ sid: 'a', name: 'A', pid: 100 }, { sid: 'b', name: 'B', pid: 201 }, { sid: 'ended', name: 'E' }, { sid: 'gone', name: 'G', pid: 4242 }];
    make({ platform: 'darwin' }).start();
    svc.onChange(() => {});
    await settle();
    expect(svc.info().sessions).toEqual([ // first look: the system's own average
      { sid: 'a', name: 'A', cpu: 15.5, mem: (10240 + 20480 + 1024) * 1024 }, { sid: 'b', name: 'B', cpu: 2.3, mem: (4096 + 8192) * 1024 },
    ]);
    ps = PS.replace('0:20.00', '0:26.00').replace('0:00.10', '0:00.50'); // 6 s and 0.4 s of CPU in 4 s
    await pass(2); await settle();
    expect(svc.info().sessions!.map(s => [s.sid, s.cpu])).toEqual([['a', 150], ['b', 10]]);
  });

  it('counts a process that started in between, and not the past of one that joined', async () => {
    live = [{ sid: 'a', name: 'A', pid: 100 }];
    make({ platform: 'darwin' }).start();
    svc.onChange(() => {});
    await settle();
    ps = PS + '  400   100   1024   0:02.00   0.0\n'; // new: 2 s of CPU
    live = [{ sid: 'a', name: 'A', pid: 100 }, { sid: 'c', name: 'C', pid: 200 }]; // known process, a minute of CPU behind it
    await pass(2); await settle();
    const by = Object.fromEntries(svc.info().sessions!.map(s => [s.sid, s.cpu]));
    expect(by).toEqual({ a: 50, c: 0 });
  });

  it('reads fine-grained CPU time from /proc on Linux', async () => {
    live = [{ sid: 'a', name: 'A', pid: 100 }];
    const stat = (ticks: number): string => `1 (x) S 1 1 1 0 -1 0 0 0 0 0 ${ticks} 0 0`;
    Object.assign(files, { '/proc/100/stat': stat(1000), '/proc/101/stat': stat(2000), '/proc/201/stat': stat(0), '/proc/300/stat': stat(0) }); // 102 has exited
    make().start();
    svc.onChange(() => {});
    await settle();
    Object.assign(files, { '/proc/101/stat': stat(2060) }); // 0.6 s in 4 s; ps still says the same second
    await pass(2); await settle();
    expect(svc.info().sessions).toEqual([{ sid: 'a', name: 'A', cpu: 15, mem: expect.any(Number) }]);
  });

  it('does not show old process numbers', async () => {
    live = [{ sid: 'a', name: 'A', pid: 100 }];
    make().start();
    const off = svc.onChange(() => {});
    await settle();
    expect(svc.info().sessions).toHaveLength(1);
    off();
    await pass(10);
    expect(svc.info().sessions).toBeUndefined();
  });

  it('goes on without what it cannot find out', async () => {
    fail = new Set(['ps', 'claude']); files = {}; live = [{ sid: 'a', name: 'A', pid: 100 }];
    const warned: string[] = [];
    svc = createHostInfo(config, { ...silentLog, warn: m => { warned.push(m); } }, { list: () => live as SessionSummary[] }, options());
    svc.start(); svc.onChange(() => {});
    await settle(); await pass(20); await settle();
    const i = svc.info();
    expect([i.status, i.mem, i.os, i.cliVersion, i.sessions, i.cpuPct]).toEqual(['online', undefined, undefined, undefined, undefined, 25]);
    expect(new Set(warned).size).toBe(warned.length); // said once each
  });

  it('never lets a hung command pile up', async () => {
    live = [{ sid: 'a', name: 'A', pid: 100 }];
    let hung = 0;
    make({ platform: 'darwin', run: cmd => { if (cmd === 'ps') hung++; return new Promise(() => {}); } }).start();
    svc.onChange(() => {});
    await settle(); await pass(30); await settle();
    expect(hung).toBe(1);
  });
});

describe('the history file', () => {
  const MIN = 60_000, T0 = 1_700_000_040_000;
  let dir: string, file: string, t: number, warned: string[];
  const log = { ...silentLog, warn: (m: string) => { warned.push(m); } };
  const open = () => createMinutes(file, log, () => t);
  const lines = (): string[] => readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const sample = (minute: number, cpu = 1): string => JSON.stringify({ t: T0 + minute * MIN, cpu, mem: 2 });
  /** A whole minute of readings, and the first of the next, which closes it. */
  const minute = (m: ReturnType<typeof open>, n: number, cpu = 10): void => { for (const s of [0, 20, 40, 60]) { t = T0 + n * MIN + s * 1000; m.add(t, cpu + s, 50); } };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-min-')); file = join(dir, 'host-history.jsonl'); t = T0; warned = []; });
  afterEach(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });

  it('averages what is known of each minute', async () => {
    const m = open();
    m.add(T0, 10, undefined); m.add(T0 + 20_000, 20, 40); m.add(T0 + 40_000, 60, 41);
    expect(m.last(1)).toEqual([]);
    m.add(T0 + MIN, 99, 99);
    expect(m.last(1)).toEqual([{ t: T0 + 40_000, cpu: 30, mem: 40.5 }]);
    m.add(T0 + 10 * MIN, 5, undefined); // asleep in between
    m.add(T0 + 11 * MIN, 5, undefined);
    expect(m.last(1)).toEqual([{ t: T0 + 40_000, cpu: 30, mem: 40.5 }, { t: T0 + MIN, cpu: 99, mem: 99 }, { t: T0 + 10 * MIN, cpu: 5, mem: 0 }]);
    await m.flushed();
    expect(lines()).toHaveLength(3);
  });

  it('is read back, without what is damaged, too old or yet to come, and put in order', async () => {
    t = T0 + 10 * MIN;
    writeFileSync(file, [sample(2), sample(1), sample(-72 * 60), sample(99), 'null', '7', '{"t":1}', '{"t":"x","cpu":1,"mem":1}', `{"t":${T0},"cpu":null,"mem":1}`, '', sample(3, 7), '{"t":17000'].join('\n'));
    const m = open();
    expect(m.last(72).map(s => [(s.t - T0) / MIN, s.cpu])).toEqual([[1, 1], [2, 1], [3, 7]]);
    minute(m, 20);
    await m.flushed();
    expect(lines().map(l => (JSON.parse(l) as { t: number }).t).map(x => Math.floor((x - T0) / MIN))).toEqual([1, 2, 3, 20]); // the cut line is gone, and so is the rest
    expect(open().last(72)).toHaveLength(4);
  });

  it('does not grow without end', async () => {
    t = T0 + 9000 * MIN;
    writeFileSync(file, Array.from({ length: 9000 }, (_, i) => sample(i)).join('\n') + '\n');
    const m = open();
    expect(m.last(72).length).toBeLessThanOrEqual(72 * 60);
    expect(m.last(1000).length).toBeLessThanOrEqual(72 * 60);
    minute(m, 9001);
    await m.flushed();
    expect(lines().length).toBeLessThanOrEqual(72 * 60);
    expect(lines().at(-1)).toContain('"cpu":30');
  });

  it.skipIf(process.getuid?.() === 0)('gets over a disk that could not be written', async () => { // nothing stops root
    const m = open();
    minute(m, 0);
    await m.flushed();
    chmodSync(file, 0o400); chmodSync(dir, 0o500);
    minute(m, 1); minute(m, 2);
    await m.flushed();
    expect([m.last(1).length, lines().length, warned.length]).toEqual([3, 1, 1]);
    chmodSync(dir, 0o700);
    minute(m, 3);
    await m.flushed();
    expect([lines().length, existsSync(`${file}.tmp`)]).toEqual([4, false]);
    expect(open().last(1)).toHaveLength(4);
  });

  it('forgets a future that never was when the clock is set back', async () => {
    const m = open();
    minute(m, 500); minute(m, 501);
    t = T0 + 10 * MIN; m.add(t, 1, 1);
    t = T0 + 11 * MIN; m.add(t, 2, 2);
    await m.flushed();
    expect(m.last(72).map(s => (s.t - T0) / MIN)).toEqual([10]);
    expect(open().last(72)).toHaveLength(1);
  });

  it('is not needed', () => {
    const m = createMinutes(undefined, log, () => t);
    minute(m, 0);
    expect(m.last(1)).toHaveLength(1);
  });
});

describe('this machine, for real', () => {
  it('gives plausible numbers', async () => {
    const svc = createHostInfo({ hostId: 'me', hostName: 'Me', home: tmpdir(), claudeBin: '/bin/echo' } as Config, silentLog, { list: () => [{ sid: 'self', name: 'Self', pid: process.pid }] as SessionSummary[] }, { sampleMs: 40, procMs: 40 });
    svc.start();
    const seen = await new Promise<HostInfo>((resolve, reject) => {
      const late = setTimeout(() => reject(new Error('no complete sample')), 15_000);
      svc.onChange(i => { if (i.mem && i.disk && i.os && i.cpuPct !== undefined && i.sessions?.length && i.history!.length > 2) { clearTimeout(late); resolve(i); } });
    });
    svc.stop();
    expect(seen.cpuPct).toBeGreaterThanOrEqual(0);
    expect(seen.cpuPct).toBeLessThanOrEqual(100);
    expect(seen.mem!.used).toBeGreaterThan(seen.mem!.total * 0.02);
    expect(seen.mem!.used).toBeLessThanOrEqual(seen.mem!.total);
    expect(seen.disk!.total).toBeGreaterThan(1e9);
    expect(seen.sessions![0]).toMatchObject({ sid: 'self', name: 'Self' });
    expect(seen.sessions![0]!.mem).toBeGreaterThan(10 << 20);
    expect(seen.os).toMatch(process.platform === 'darwin' ? /^macOS \d+\.\d+/ : /\w/);
  });
});

describe('the disk', () => {
  it('is as full as df says: what is kept for root is not free', () => {
    const G = 1 << 30, d = diskOf({ blocks: 100, bfree: 6, bavail: 1, bsize: G }, '/'); // five kept for root
    expect(d).toEqual({ used: 94 * G, total: 95 * G, mount: '/' }); expect(Math.ceil((100 * d.used) / d.total)).toBe(99);
    expect(diskOf({ blocks: 100, bfree: 25, bavail: 25, bsize: 1 }, '/x')).toEqual({ used: 75, total: 100, mount: '/x' });
  });
});
