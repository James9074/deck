// The model a machine runs itself: how it is doing, asked for while something on the page shows it. The relay is only ever asked by its own server.

import { useEffect } from 'react';
import { create } from 'zustand';
import type { LocalModel, LocalStatus } from '@shared/types.ts';
import { api, ApiError } from '../lib/api.ts';

const EVERY = 10_000, SOON = 2000;
export interface Known { status?: LocalStatus; none?: true /* nothing is set up there */; error?: string; doing?: string /* what was asked of it from here */; bad?: string /* why that did not work */ }
export const useLocals = create<{ by: Record<string, Known> }>(() => ({ by: {} }));
export const putLocal = (host: string, k: Known): void => useLocals.setState(s => ({ by: { ...s.by, [host]: k } }));

/** What was asked from here outlives a look. */
const mine = (host: string): Pick<Known, 'doing' | 'bad'> => { const { doing, bad } = useLocals.getState().by[host] ?? {}; return { ...(doing ? { doing } : {}), ...(bad ? { bad } : {}) }; };
async function ask(host: string, doing: string, what: () => Promise<LocalStatus>): Promise<void> {
  if (useLocals.getState().by[host]?.doing) return;
  putLocal(host, { status: useLocals.getState().by[host]?.status, doing });
  try { putLocal(host, { status: await what() }); } catch (e) { putLocal(host, { status: useLocals.getState().by[host]?.status, bad: (e as Error).message.replace(/\.$/, '') }); }
  later(host);
}
/** Another model, for every local session of that machine. */
export const swapLocal = (host: string, m: LocalModel): Promise<void> => ask(host, m.id, () => api.localSwap(host, m.id));
export const startLocal = (host: string): Promise<void> => ask(host, 'start', () => api.localStart(host));
export const lookLocal = (host: string): Promise<void> => ask(host, 'look', () => api.local(host));

const asking = new Map<string, Promise<void>>();
export function askLocal(host: string): Promise<void> {
  let p = asking.get(host);
  if (!p) asking.set(host, p = api.local(host).then(status => putLocal(host, { ...mine(host), status }), (e: unknown) => {
    if (e instanceof ApiError && e.status === 404) putLocal(host, { none: true });
    else putLocal(host, { ...useLocals.getState().by[host], error: (e as Error).message });
  }).finally(() => { asking.delete(host); }));
  return p;
}

/* One look for everyone who shows it. */
const watched = new Map<string, number>(), timers = new Map<string, ReturnType<typeof setTimeout>>();
const quick = (host: string): boolean => { const k = useLocals.getState().by[host]; return k?.status?.state === 'loading' || !!k?.doing; };
function later(host: string): void {
  clearTimeout(timers.get(host));
  if (watched.get(host)) timers.set(host, setTimeout(() => look(host), quick(host) ? SOON : EVERY));
}
function look(host: string): void {
  if (document.visibilityState !== 'visible') { later(host); return; }
  void askLocal(host).finally(() => later(host));
}
/** Kept fresh for as long as someone shows it. */
export function useLocal(host: string, on: boolean): Known | undefined {
  const known = useLocals(s => (on ? s.by[host] : undefined));
  useEffect(() => {
    if (!on || !host) return;
    const n = watched.get(host) ?? 0;
    watched.set(host, n + 1);
    if (!n) look(host);
    return () => { const left = (watched.get(host) ?? 1) - 1; watched.set(host, Math.max(0, left)); if (left <= 0) clearTimeout(timers.get(host)); };
  }, [host, on]);
  return known;
}

/** One short reason, and whether a message can be answered. */
export interface Says { text: string; ok: boolean; wait?: true /* nothing is known for certain */ }
export function localSays(k: Known | undefined, hostName: string): Says {
  const s = k?.status, name = s?.chosenLabel ?? s?.label ?? 'The local model';
  if (!s) return k?.none ? { text: `No local model is set up on ${hostName}`, ok: false } : k?.error ? { text: `${hostName} doesn’t say how its model is doing`, ok: true, wait: true } : { text: 'Looking', ok: true, wait: true };
  switch (s.state) {
    case 'ready': return { text: `${name} is ready`, ok: true };
    case 'unloaded': return { text: `${name} loads with the first message`, ok: true };
    case 'loading': return { text: `${s.to ?? name} is loading${s.inFlight ? ', after the reply that is being written' : ''}`, ok: true, wait: true };
    case 'job': return { text: `A GPU job has the graphics card${s.job ? ` (${s.job})` : ''}. The model can’t be loaded until it ends`, ok: false };
    case 'no-server': return { text: s.says ?? 'The model server doesn’t answer', ok: false };
    case 'late': return { text: 'The local model doesn’t answer', ok: false };
    default: return { text: s.says ?? `The relay to the model isn’t running on ${hostName}`, ok: false };
  }
}
