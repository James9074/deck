// What the host chart draws: samples and spans on one time axis. Pure, except for the request.

import type { ActivitySpan, HostSample } from '@shared/types.ts';
import { ApiError } from '../lib/api.ts';

export const HOURS = 3, MIN = 60_000;

export async function fetchHistory(host: string, signal?: AbortSignal): Promise<HostSample[]> {
  let res: Response;
  try { res = await fetch(`/api/h/${encodeURIComponent(host)}/history?hours=${HOURS}`, { credentials: 'same-origin', signal }); } catch (e) { if ((e as Error).name === 'AbortError') throw e; throw new ApiError(0, 'network', 'Can’t reach the deck'); }
  let data: unknown;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok || !Array.isArray(data)) { const d = data as { error?: string; message?: string } | undefined; throw new ApiError(res.status, d?.error ?? 'http', d?.message ?? `Request failed (${res.status})`); }
  return (data as HostSample[]).filter(s => Number.isFinite(s?.t) && Number.isFinite(s?.cpu)).sort((a, b) => a.t - b.t);
}

/** The minute samples, plus what the live feed has since. */
export function withLive(history: readonly HostSample[], live: readonly HostSample[], now: number): HostSample[] {
  const last = history.at(-1)?.t ?? -Infinity, out = [...history], from = now - HOURS * 60 * MIN;
  const buckets = new Map<number, HostSample[]>();
  for (const s of live) if (s.t > last + MIN / 2 && s.t <= now + MIN) { const k = Math.floor(s.t / MIN), l = buckets.get(k); if (l) l.push(s); else buckets.set(k, [s]); }
  for (const [, l] of [...buckets].sort((a, b) => a[0] - b[0])) out.push({ t: l.at(-1)!.t, cpu: mean(l.map(x => x.cpu)), mem: mean(l.map(x => x.mem)), ...some('gpu', l), ...some('vram', l) });
  return out.filter(s => s.t >= from);
}
const some = (k: 'gpu' | 'vram', l: HostSample[]): Partial<HostSample> => { const v = l.flatMap(x => (x[k] === undefined ? [] : [x[k]])); return v.length ? { [k]: mean(v) } : {}; };
const mean = (l: number[]): number => l.reduce((a, b) => a + b, 0) / Math.max(1, l.length);

/** Runs without a hole. A gap (the machine or the deck was off) is left open, never drawn across. */
export function segments(samples: readonly HostSample[], gap = 2.6 * MIN): HostSample[][] {
  const out: HostSample[][] = [];
  for (const s of samples) { const run = out.at(-1), last = run?.at(-1); if (run && last && s.t - last.t <= gap) run.push(s); else out.push([s]); }
  return out;
}

/** Clock-aligned tick times inside a range. Counted from UTC: half hours line up wherever the offset is whole hours. */
export function ticks(from: number, to: number, stepMin: number): number[] {
  const step = stepMin * MIN, out: number[] = [];
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) out.push(t);
  return out;
}

export function nearest(samples: readonly HostSample[], t: number, within = 2.6 * MIN): HostSample | undefined {
  let lo = 0, hi = samples.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (samples[mid]!.t < t) lo = mid + 1; else hi = mid; }
  const a = samples[lo - 1], b = samples[lo], best = !a ? b : !b ? a : t - a.t <= b.t - t ? a : b;
  return best && Math.abs(best.t - t) <= within ? best : undefined;
}

/** Spans cut to the range, and joined when the pause between two of a kind is too short to see. */
export function clip(spans: readonly ActivitySpan[], from: number, to: number, join = 0): ActivitySpan[] {
  const out: ActivitySpan[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const start = Math.max(from, s.start), end = Math.min(to, s.end);
    if (!(end > start)) continue;
    const last = out.at(-1);
    if (last && last.state === s.state && start - last.end <= join) last.end = Math.max(last.end, end); else out.push({ start, end, state: s.state });
  }
  return out;
}
export const stateAt = (spans: readonly ActivitySpan[], t: number): ActivitySpan['state'] | undefined => spans.find(s => s.start <= t && t <= s.end)?.state;

export interface Stats { now?: HostSample; peak?: HostSample; avg: number }
export function stats(samples: readonly HostSample[]): Stats {
  let peak: HostSample | undefined;
  for (const s of samples) if (!peak || s.cpu > peak.cpu) peak = s;
  return { now: samples.at(-1), peak, avg: mean(samples.map(s => s.cpu)) };
}
export function upFor(sec: number): string {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} m` : `${m} m`;
}
