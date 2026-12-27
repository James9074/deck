// What the engine is told before one speaks: the names of a session, of the machines, and of what was talked about last. Only from what the browser has.

import { namesIn, ownNames, type Said } from '@shared/voice.ts';
import { NEW } from '../dialogs/ask.ts';
import { api } from '../lib/api.ts';
import { baseName } from '../lib/format.ts';
import { sessionOf, useDeck } from '../lib/store.ts';
import { itemsOf } from '../lib/transcript.ts';

const LAST = 120, WAIT = 700;

/** What the server knows as well, if it says so in time. */
export async function askNames(host: string, sid: string): Promise<string[]> {
  const mine = namesFor(host, sid), got = await api.names(host, sid === NEW ? undefined : sid, AbortSignal.timeout(WAIT)).then(r => r.names, () => [] as string[]), have = new Set(mine.map(n => n.toLowerCase()));
  const at = ownNames(useDeck.getState().prefs.voiceWords).length + 8; // the person's own and the session's first, then what it is about
  return [...mine.slice(0, at), ...got.filter(n => !have.has(n.toLowerCase())), ...mine.slice(at)].slice(0, 80);
}

export function namesFor(host: string, sid: string): string[] {
  const s = useDeck.getState(), x = sessionOf(s, host, sid), out: string[] = [];
  const add = (...l: (string | undefined)[]): void => { for (const n of l) if (n && n.length > 1 && !out.some(o => o.toLowerCase() === n.toLowerCase())) out.push(n); };
  add(...ownNames(s.prefs.voiceWords));
  if (x) add(x.name, baseName(x.cwd), x.branch !== 'main' && x.branch !== 'master' ? x.branch : undefined, x.model?.label);
  add(...s.hosts.map(h => h.name));
  add(...namesIn(itemsOf(host, sid).slice(-LAST).flatMap((i): (string | Said)[] => (i.k === 'user' ? [{ text: i.text, w: 3 }] : i.k === 'say' ? [i.md] : [])), 24));
  for (const h of s.hosts) for (const o of h.sessions) if (out.length < 80 && o.kind !== 'ended' && o.archivedAt === undefined) add(o.name);
  return out.slice(0, 80);
}

export function aboutOf(host: string, sid: string): string {
  const x = sessionOf(useDeck.getState(), host, sid);
  return x ? `a session called "${x.name}" in ${x.cwdDisplay}${x.branch ? `, branch ${x.branch}` : ''}` : '';
}
