import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { busiest, createIntel, parseFdinfo, type Client } from '../../server/intel.ts';

/** As i915 writes it on Linux 6.8 for a video encoder. */
const fdinfo = (o: { id?: string; slot?: string; video?: number; enhance?: number; compute?: number; local?: string; driver?: string } = {}): string => [
  'pos:\t0', 'flags:\t02100002', 'mnt_id:\t914', 'ino:\t1021', `drm-driver:\t${o.driver ?? 'i915'}`, `drm-client-id:\t${o.id ?? '14'}`, `drm-pdev:\t${o.slot ?? '0000:00:10.0'}`,
  'drm-total-system0:\t50196 KiB', 'drm-resident-system0:\t49 MiB', 'drm-total-local0:\t67132 KiB', 'drm-shared-local0:\t0', `drm-resident-local0:\t${o.local ?? '55676 KiB'}`, 'drm-resident-stolen-local0:\t12 KiB',
  'drm-engine-render:\t0 ns', 'drm-engine-copy:\t0 ns', `drm-engine-video:\t${o.video ?? 0} ns`, 'drm-engine-capacity-video:\t2', `drm-engine-video-enhance:\t${o.enhance ?? 0} ns`, 'drm-engine-capacity-video-enhance:\t2', `drm-engine-compute:\t${o.compute ?? 0} ns`, '',
].join('\n');

describe('what a program\'s file on the card says', () => {
  it('its engines, how many there are of each, and what it keeps in the card\'s memory', () => {
    const x = parseFdinfo(fdinfo({ video: 62319920, compute: 5 }))!;
    expect([x.id, x.slot, x.client.local]).toEqual(['14', '0000:00:10.0', 55676 * 1024]);
    expect([...x.client.engines]).toEqual([['render', { ns: 0, of: 1 }], ['copy', { ns: 0, of: 1 }], ['video', { ns: 62319920, of: 2 }], ['video-enhance', { ns: 0, of: 2 }], ['compute', { ns: 5, of: 1 }]]);
    expect(parseFdinfo(fdinfo({ local: '2 MiB' }))!.client.local).toBe(2 ** 21); expect(parseFdinfo(fdinfo({ local: '0' }))!.client.local).toBe(0);
  });
  it('nothing of another driver, or of a file that is something else', () => { for (const t of ['', 'pos:\t0\nflags:\t02', fdinfo({ driver: 'amdgpu' }), fdinfo({ id: '' })]) expect(parseFdinfo(t)).toBeUndefined(); });
  it('the busiest engine counts, with what all programs did on it, and of a new one all of it', () => {
    const c = (video: number, compute = 0): Client => ({ engines: new Map([['video', { ns: video * 1e6, of: 2 }], ['compute', { ns: compute * 1e6, of: 1 }]]), local: 0 }), m = (...l: [string, Client][]) => new Map(l);
    expect(busiest(m(['1', c(100)]), m(['1', c(700)]), 1000)).toBe(30); // two of them
    expect(busiest(m(['1', c(100, 50)]), m(['1', c(300, 850)], ['2', c(0, 100)]), 1000)).toBe(90);
    expect([busiest(m(), m(), 1000), busiest(m(['1', c(9)]), m(), 1000), busiest(m(['1', c(900)]), m(['1', c(1)]), 1000), busiest(m(), m(['1', c(0, 9000)]), 1000)]).toEqual([0, 0, 0, 100]);
  });
});

describe('a card', () => {
  let root = '', t = 0;
  const put = (p: string, v: string | number): void => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), `${v}\n`); };
  const card = (c: string, o: { vendor?: string; driver?: string; device?: string; hwmon?: boolean; slot?: string } = {}): void => {
    put(`drm/${c}/device/vendor`, o.vendor ?? '0x8086'); put(`drm/${c}/device/device`, o.device ?? '0x56a5'); put(`drm/${c}/device/uevent`, `DRIVER=i915\nPCI_SLOT_NAME=${o.slot ?? '0000:00:10.0'}`);
    symlinkSync(`../../../bus/pci/drivers/${o.driver ?? 'i915'}`, join(root, `drm/${c}/device/driver`));
    if (o.hwmon !== false) { put(`drm/${c}/device/hwmon/hwmon0/name`, 'i915'); put(`drm/${c}/device/hwmon/hwmon0/energy1_input`, 0); put(`drm/${c}/device/hwmon/hwmon0/power1_max`, 55_000_000); }
    put(`drm/${c}/gt/gt0/rc6_residency_ms`, 0);
  };
  const now = (o: { slept: number; joules: number }): void => { put('drm/card1/gt/gt0/rc6_residency_ms', o.slept); put('drm/card1/device/hwmon/hwmon0/energy1_input', o.joules * 1e6); };
  const program = (pid: number, fds: Record<number, string>): void => { for (const [fd, info] of Object.entries(fds)) { put(`proc/${pid}/fdinfo/${fd}`, info); mkdirSync(join(root, `proc/${pid}/fd`), { recursive: true }); symlinkSync('/dev/dri/renderD128', join(root, `proc/${pid}/fd/${fd}`)); } };
  const make = () => createIntel({ drm: join(root, 'drm'), proc: join(root, 'proc'), now: () => t });
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'deck intel ')); t = 1_000_000; mkdirSync(join(root, 'proc/self'), { recursive: true }); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('how busy it is, its memory and its power, from the second look on', async () => {
    card('card1'); put('drm/card1-DP-1/status', 'x'); now({ slept: 5000, joules: 100 }); const g = make();
    expect(await g.read()).toEqual([{ name: 'Intel Arc A380', mem: { used: 0, total: 6 * 2 ** 30 }, driver: 'i915', maxWatts: 55 }]);
    t += 5000; now({ slept: 10_000, joules: 190 });
    expect(await g.read()).toEqual([{ name: 'Intel Arc A380', mem: { used: 0, total: 6 * 2 ** 30 }, driver: 'i915', maxWatts: 55, pct: 0, watts: 18 }]);
    program(41, { 3: fdinfo({ id: '14', video: 2_900_000_000, enhance: 1e9 }), 4: fdinfo({ id: '14', video: 2_900_000_000, enhance: 1e9 }) }); program(42, { 7: fdinfo({ id: '15', compute: 100e6, local: '10 MiB' }) }); // a file that was handed on counts once
    t += 5000; now({ slept: 10_200, joules: 303.5 });
    expect(await g.read()).toEqual([{ name: 'Intel Arc A380', mem: { used: 55676 * 1024 + 10 * 2 ** 20, total: 6 * 2 ** 30 }, driver: 'i915', maxWatts: 55, pct: 29, watts: 23 }]);
    t += 5000; now({ slept: 15_200, joules: 393.5 }); expect(await g.read()).toMatchObject([{ pct: 0, watts: 18 }]); // they are there, and do nothing
  });
  it('where no program here is at it, how long it was awake', async () => {
    card('card1'); now({ slept: 0, joules: 0 }); program(41, { 3: fdinfo({ slot: '0000:00:99.0', compute: 5 }) }); const g = make(); await g.read();
    t += 1000; now({ slept: 250, joules: 40 }); expect(await g.read()).toMatchObject([{ pct: 75, watts: 40, mem: { used: 0 } }]);
    t += 1000; now({ slept: 10, joules: 1 }); const back = (await g.read())![0]!; expect([back.pct, 'watts' in back]).toEqual([0, false]); // the counters began anew
  });
  it('only a card of its own, and only Intel\'s', async () => {
    card('card0', { vendor: '0x1234', driver: 'bochs-drm' }); card('card1', { hwmon: false }); card('card2', { driver: 'xe' }); expect(await make().read()).toBeNull();
    card('card3', { device: '0x9999' }); expect(await make().read()).toEqual([{ name: 'Intel graphics card', driver: 'i915', maxWatts: 55 }]);
    expect(await createIntel({ drm: join(root, 'none'), proc: join(root, 'none') }).read()).toBeNull();
  });
});
