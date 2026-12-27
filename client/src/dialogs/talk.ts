// What was said, searched on every server at once. Each server's answer joins when it comes; the last one stays until the next is here.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { SearchHit, SearchRequest, SearchResult } from '@shared/types.ts';
import { enough, termsOf } from '@shared/search.ts';
import { isOnline } from '../app/TopBar.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useDeck, type HostEntry } from '../lib/store.ts';

export interface TalkHit extends SearchHit { host: string; fresh: boolean /* of what is typed now, not of what was typed before */ }
export interface Talk { terms: string[]; hits: TalkHit[]; total: number; busy: boolean; reading: number /* conversations still to read */; left?: number; old: string[] /* servers that can not search yet */; missed: string[] /* servers that did not answer, or are not there */ }
export interface Within { host: string; sid: string }

const WAIT = 130, AGAIN = 900, RETRY = 2500;
interface Answer { key: string; r?: SearchResult; old?: true; failed?: true }

export function merge(answers: ReadonlyMap<string, Answer>, hosts: readonly string[], key?: string): Pick<Talk, 'hits' | 'total' | 'reading' | 'left'> {
  const hits: TalkHit[] = [];
  let total = 0, reading = 0, left = 0;
  for (const h of hosts) {
    const a = answers.get(h), r = a?.r;
    if (!r) continue;
    hits.push(...r.hits.map(x => ({ ...x, host: h, fresh: key === undefined || a.key === key })));
    total += r.total; reading += r.reading ? Math.max(1, r.reading.total - r.reading.done) : 0; left = Math.max(left, r.left ?? 0);
  }
  return { hits: hits.sort((a, b) => b.score - a.score), total, reading, ...(left ? { left } : {}) };
}

export function useTalk(q: string, within: Within | undefined, more: Omit<SearchRequest, 'q' | 'sid'> & { host?: string } = {}): Talk {
  const { host: only, by, since, until, steps } = more;
  const wanted = (h: HostEntry): boolean => (within ? h.id === within.host : !only || h.id === only);
  const up = useDeck(s => s.hosts.filter(h => isOnline(h) && wanted(h)).map(h => h.id).join('\n')), down = useDeck(s => s.hosts.filter(h => !isOnline(h) && wanted(h)).map(h => h.id).join('\n')); // one may come while this is open
  const hosts = useMemo(() => (up ? up.split('\n') : []), [up]);
  const terms = useMemo(() => termsOf(q), [q]), want = enough(terms), [answers, set] = useState<ReadonlyMap<string, Answer>>(new Map());
  const key = JSON.stringify([terms, within?.sid, by, since, until, steps]), place = `${within?.host} ${within?.sid}`, was = useRef(place);
  if (was.current !== place) { was.current = place; if (answers.size) set(new Map()); } // what was found elsewhere is nothing here
  useEffect(() => { for (const h of hosts) void api.search(h, { q: '' }).catch(() => undefined); }, [hosts]); // it reads what is new before anything is typed
  useEffect(() => {
    if (!want || !hosts.length) return;
    const ac = new AbortController(), timers: ReturnType<typeof setTimeout>[] = [];
    const ask = async (h: string): Promise<void> => {
      let a: Answer;
      try { a = { key, r: await api.search(h, { q: q.slice(0, 400), sid: within?.sid, by, since, until, steps }, ac.signal) }; }
      catch (e) { if (ac.signal.aborted) return; a = { key, ...(e instanceof ApiError && e.status === 404 ? { old: true as const } : { failed: true as const }) }; }
      if (ac.signal.aborted) return;
      set(m => new Map(m).set(h, a));
      if (a.r?.reading || a.failed) timers.push(setTimeout(() => void ask(h), a.failed ? RETRY : AGAIN));
    };
    timers.push(setTimeout(() => { for (const h of hosts) void ask(h); }, WAIT));
    return () => { ac.abort(); for (const t of timers) clearTimeout(t); };
  }, [key, hosts, want]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => {
    if (!want) return { terms, hits: [], total: 0, busy: false, reading: 0, old: [], missed: [] };
    return { terms, ...merge(answers, hosts, key), missed: [...(down ? down.split('\n') : []), ...hosts.filter(h => answers.get(h)?.failed)], busy: hosts.some(h => answers.get(h)?.key !== key), old: hosts.filter(h => answers.get(h)?.old) };
  }, [answers, hosts, down, key, want, terms]);
}

/** Names of sessions that are on no list any more, from where they were found. */
const gone = new Map<string, string>();
export const noteGone = (host: string, sid: string, name: string): void => { gone.set(`${host}/${sid}`, name); };
export const goneName = (host: string, sid: string): string | undefined => gone.get(`${host}/${sid}`);

/** What was searched for last in a conversation, so that one can go on from one place to the next. */
export interface Last { q: string; at: string; by: '' | 'you' | 'claude'; days: string; steps: boolean }
export const lastIn = new Map<string, Last>();
