// How full a session's context is, and compacting it from here. What is under way outlives the menu it was started in.

import { create } from 'zustand';
import type { SessionSummary } from '@shared/types.ts';
import { kindOf, sendError } from '../composer/model.ts';
import { hostName } from '../composer/send.ts';
import { api } from '../lib/api.ts';
import { keyOf } from '../lib/drafts.ts';

export const contextTone = (pct: number): '' | 'warn' | 'full' => (pct >= 85 ? 'full' : pct >= 70 ? 'warn' : '');

const WINDOWS = [200_000, 1_000_000, 500_000, 100_000];
/** The size of the context, from a count and a rounded percentage: a usual size when one fits, else about what they say. */
export function windowOf(tokens: number, pct: number): { size: number; about: boolean } | undefined {
  if (!(tokens > 0) || !(pct > 0)) return undefined;
  const fits = WINDOWS.find(w => tokens <= w && Math.round((tokens / w) * 100) === pct);
  if (fits) return { size: fits, about: false };
  return pct >= 100 ? undefined : { size: Math.max(tokens, Math.round(tokens / pct / 100) * 10_000), about: true };
}

/** As its server says, or what can be told from the numbers. */
export const sizeOf = (s: Pick<SessionSummary, 'contextTokens' | 'contextSize'>, pct: number): { size: number; about: boolean } | undefined =>
  (s.contextSize ? { size: s.contextSize, about: false } : s.contextTokens !== undefined ? windowOf(s.contextTokens, pct) : undefined);

/* -------------------------------------------------------------- compacting */

export type Phase = 'sending' | 'waiting' | 'running' | 'done' | 'failed';
export interface Compacting { phase: Phase; from?: number; tokens?: number; at: number; queued?: boolean /* it was seen waiting */; worked?: boolean /* Claude was seen working on it */; error?: string }
export const useCompacting = create<{ by: Record<string, Compacting> }>(() => ({ by: {} }));
const put = (key: string, c: Compacting | undefined): void => useCompacting.setState(s => { const { [key]: _old, ...rest } = s.by; return { by: c ? { ...rest, [key]: c } : rest }; });

export const underWay = (c: Compacting | undefined): boolean => c?.phase === 'sending' || c?.phase === 'waiting' || c?.phase === 'running';

const GIVE_UP_MS = 30_000, SETTLED_MS = 12_000;
type Seen = Pick<SessionSummary, 'state' | 'contextTokens' | 'contextPct' | 'queued'>;
/** What the session list says about one that is under way. Compacted when the count fell; given up on when Claude rests and it did not. */
export function follow(c: Compacting, s: Seen, now: number): Compacting {
  if (!underWay(c) || c.phase === 'sending') return c;
  if (s.contextTokens !== undefined && c.tokens !== undefined && s.contextTokens < c.tokens * 0.9) return { ...c, phase: 'done', at: now };
  if (c.phase === 'waiting') {
    if (s.queued > 0) return c.queued ? c : { ...c, queued: true };
    if (s.state === 'working' && !c.queued) return c; // the list is a moment behind
    return { ...c, phase: 'running', at: now };
  }
  if (s.state === 'working') return c.worked ? c : { ...c, worked: true };
  return now - c.at > (c.worked ? SETTLED_MS : GIVE_UP_MS) ? { ...c, phase: 'failed', at: now, error: 'Claude did not say that it compacted. Look in the chat' } : c;
}
export function look(s: SessionSummary): void {
  const key = keyOf(s.host, s.sid), c = useCompacting.getState().by[key];
  if (!c) return;
  const next = follow(c, s, Date.now());
  if (next !== c) put(key, next);
}
export const forget = (s: Pick<SessionSummary, 'host' | 'sid'>): void => put(keyOf(s.host, s.sid), undefined);

/** Types /compact in the session, with what to keep. Waits in Claude's queue while it works. */
export async function compact(s: SessionSummary, keep: string): Promise<void> {
  const key = keyOf(s.host, s.sid), start: Compacting = { phase: 'sending', from: s.contextPct, tokens: s.contextTokens, at: Date.now() };
  if (underWay(useCompacting.getState().by[key])) return;
  put(key, start);
  const words = keep.replace(/\s+/g, ' ').trim(), fail = (error: string): void => put(key, { ...start, phase: 'failed', at: Date.now(), error });
  try {
    const r = await api.send(s.host, s.sid, { mode: 'message', segments: [{ t: 'text', text: words ? `/compact ${words}` : '/compact' }], clientId: crypto.randomUUID?.() ?? `c${Date.now().toString(36)}` });
    if (r.ok) put(key, { ...start, phase: r.queued ? 'waiting' : 'running', at: Date.now() });
    else fail(sendError(r.error, { host: hostName(s.host), message: r.message }));
  } catch (e) { fail((e as Error).message); }
}

/** Why it can't be compacted from here, '' when it can, and undefined when it is never offered. */
export function cantCompact(s: Pick<SessionSummary, 'kind' | 'pid'>, o: { online: boolean; waiting: boolean; hostName: string }): string | undefined {
  if (kindOf(s) === 'readonly') return undefined;
  return !o.online ? `${o.hostName} is offline` : o.waiting ? 'Claude is waiting for an answer. Answer it first' : '';
}
