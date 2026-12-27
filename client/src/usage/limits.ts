// Plan limits, as Claude Code on a server reports them. They belong to the account, and the servers of a deck are taken to share one. So one
// server is asked, every few minutes while the page is looked at, the next one only when that cannot say, and the newest numbers count.

import { useEffect } from 'react';
import { create } from 'zustand';
import type { UsageLimit, UsageLimits } from '@shared/types.ts';
import { isOnline } from '../app/TopBar.tsx';
import { api } from '../lib/api.ts';
import { useDeck, type HostEntry } from '../lib/store.ts';

const EVERY = 180_000, STALE = 900_000;

export const useLimits = create<{ by: Record<string, UsageLimits>; asking: Record<string, boolean> }>(() => ({ by: {}, asking: {} }));

/** True when it answered with numbers it has just read. */
export async function askLimits(host: string, fresh = false): Promise<boolean> {
  if (useLimits.getState().asking[host]) return true; // and is about to
  useLimits.setState(s => ({ asking: { ...s.asking, [host]: true } }));
  let ok = false;
  try { const r = await api.limits(host, fresh); ok = r.limits.length > 0 && !r.stale; useLimits.setState(s => ({ by: { ...s.by, [host]: r } })); } catch { /* an older deck, or offline: what is known stays */ }
  useLimits.setState(s => ({ asking: { ...s.asking, [host]: false } }));
  return ok;
}
/** The first that can say. */
export async function askOne(hosts: readonly string[], fresh = false): Promise<void> { for (const h of hosts) if (await askLimits(h, fresh)) return; }

/** The account's numbers: the newest that were really read. */
export function newest(by: Record<string, UsageLimits>, hosts: readonly string[]): UsageLimits | undefined {
  return hosts.map(h => by[h]).filter((l): l is UsageLimits => !!l?.limits.length).sort((x, y) => Number(!!x.stale) - Number(!!y.stale) || y.at - x.at)[0];
}
/** A limit was reset since they were read. */
export const outrun = (l: UsageLimits, now: number): boolean => l.limits.some(x => x.resetsAt !== undefined && x.resetsAt > l.at && x.resetsAt <= now);

/** The week, all models; else whatever is fullest. */
export const headline = (l: UsageLimits): UsageLimit | undefined => l.limits.find(x => x.id === 'week (all models)') ?? [...l.limits].sort((a, b) => b.pct - a.pct)[0];
export const tone = (pct: number): '' | 'warn' | 'full' => (pct >= 90 ? 'full' : pct >= 80 ? 'warn' : '');
export const isOld = (l: UsageLimits, now: number): boolean => l.stale === true || now - l.at > STALE || outrun(l, now);

const DAY = new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }), FAR = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }), HOUR = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
/** "Resets Sat 3:00 AM", in the person's own time. */
export function resets(x: UsageLimit, now: number): string {
  if (x.resetsAt === undefined) return x.resets ? `Resets ${x.resets}` : '';
  const d = x.resetsAt - now, sameDay = new Date(x.resetsAt).toDateString() === new Date(now).toDateString();
  return `Resets ${sameDay ? HOUR.format(x.resetsAt) : d < 6.5 * 86_400_000 ? DAY.format(x.resetsAt) : FAR.format(x.resetsAt)}`;
}

/** Keeps the numbers fresh for as long as someone looks. Mount once. */
export function useWatchLimits(): void {
  const online = useDeck(s => s.hosts.filter(h => isOnline(h) && h.loaded).map(h => h.id).join(' '));
  useEffect(() => {
    const ids = online.split(' ').filter(Boolean);
    if (!ids.length) return;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const look = (): void => {
      if (document.visibilityState !== 'visible') return;
      const { by, asking } = useLimits.getState(), now = Date.now(), l = newest(by, ids);
      clearTimeout(soon);
      if (ids.some(id => asking[id])) { soon = setTimeout(look, 1000); return; } // another server may be here by then
      const reset = !!l && outrun(l, now);
      if (!l || reset || now - l.at > EVERY) void askOne(ids, reset);
    };
    look();
    const t = setInterval(look, 30_000);
    document.addEventListener('visibilitychange', look);
    return () => { clearInterval(t); clearTimeout(soon); document.removeEventListener('visibilitychange', look); };
  }, [online]);
}
export const hostName = (hosts: readonly HostEntry[], id: string): string => hosts.find(h => h.id === id)?.name ?? id;
