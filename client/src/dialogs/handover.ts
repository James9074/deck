// A session's conversation, taken along: as a file for the person, or to a new session that goes on from it, on any model and any server.

import type { SessionSummary } from '@shared/types.ts';
import { openSpawn } from '../app/overlays.ts';
import { api } from '../lib/api.ts';
import { useDeck } from '../lib/store.ts';

const fail = (what: string, e: unknown): void => { useDeck.getState().notify({ tone: 'bad', text: `${what}: ${(e as Error).message}` }); };

export function download(s: Pick<SessionSummary, 'host' | 'sid'>, format: 'jsonl' | 'md'): void {
  const a = document.createElement('a');
  a.href = api.exportUrl(s.host, s.sid, format); a.download = '';
  document.body.append(a); a.click(); a.remove();
}

export const askFor = (name: string): string => `The attached transcript is from an earlier session, “${name}”. Read it, then go on with its work where it stopped.`;
export const fileFor = (name: string): string => `${name.replace(/[^\p{L}\p{N}._ -]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'session'} transcript.md`;
/** Opens New session with the conversation attached. What runs it, and where, is chosen there. */
export async function goOnNew(s: Pick<SessionSummary, 'host' | 'sid' | 'name' | 'cwd'>): Promise<void> {
  try {
    const r = await fetch(api.exportUrl(s.host, s.sid, 'md'), { credentials: 'same-origin' });
    if (!r.ok) throw new Error(((await r.json().catch(() => undefined)) as { message?: string } | undefined)?.message ?? (r.status === 404 ? 'This server’s deck can’t do that yet. It needs an update' : `It could not be read (${r.status})`));
    openSpawn({ host: s.host, cwd: s.cwd, prompt: askFor(s.name), carry: [new File([await r.text()], fileFor(s.name), { type: 'text/markdown' })] });
  } catch (e) { fail('Couldn’t take the conversation along', e); }
}
