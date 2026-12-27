// Times are in the browser's time zone, 12-hour. A time that is not from today carries its date.
import type { GpuInfo } from '@shared/types.ts';

const T = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const D = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const LONG = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
const DAY = new Intl.DateTimeFormat('en-CA');

export const dayKey = (ms: number): string => DAY.format(ms);
export const time = (ms: number): string => T.format(ms);
export const dayLabel = (ms: number): string => LONG.format(ms);
export const when = (ms: number, now = Date.now()): string => (dayKey(ms) === dayKey(now) ? time(ms) : `${D.format(ms)}, ${time(ms)}`);
export const full = (ms: number): string => `${D.format(ms)}, ${time(ms)}`;

/** Compact age for lists: now, 4m, 3h, 6d. */
export function age(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}
export function dur(ms: number): string {
  if (ms < 1000) return '<1 s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${s / 60} m`;
  const m = Math.round(s / 60);
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} m` : `${m / 60} h`;
}
export function bytes(n: number): string {
  if (n < 1000) return `${n} B`;
  for (const [u, d] of [['KB', 1e3], ['MB', 1e6], ['GB', 1e9], ['TB', 1e12]] as const) if (n < d * 1000 || u === 'TB') { const v = n / d; return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u}`; }
  return `${n} B`;
}
/** Memory and disk as people say them: 13.4 of 20 GB. Memory uses binary units, as the OS does. */
export const gb = (n: number, binary = false): string => { const v = n / (binary ? 2 ** 30 : 1e9); return v < 100 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v)); };
export const pct = (n: number): string => `${Math.round(n)}%`;
export const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export function tokens(n: number): string { return n < 1000 ? String(n) : n < 1e6 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`; }
/** "$0.04", "$12.30", "$1,204" */
export function dollars(n: number): string { return n > 0 && n < 0.005 ? '<$0.01' : `$${n < 99.995 ? n.toFixed(2) : Math.round(n).toLocaleString('en-US')}`; }
export const baseName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p;

/* ------------------------------------------------------------------- a GPU */

/** "RTX 4070", "Arc B580" */
export const gpuName = (g: Pick<GpuInfo, 'name'>): string => g.name.replace(/^(?:NVIDIA|Intel)\s+/i, '').replace(/^GeForce\s+/i, '');
export const gpuFacts = (g: GpuInfo): string[] => [g.temp === undefined ? '' : `${Math.round(g.temp)} °C`, g.watts === undefined ? '' : g.maxWatts ? `${g.watts} of ${g.maxWatts} W` : `${g.watts} W`].filter(Boolean);
export const gpuText = (l: readonly GpuInfo[]): string => l.map(g => [gpuName(g), g.pct === undefined ? '' : pct(g.pct), g.mem ? `${gb(g.mem.used, true)} of ${gb(g.mem.total, true)} GB` : '', ...gpuFacts(g)].filter(Boolean).join(', ')).join('\n');
