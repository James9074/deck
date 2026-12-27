// A new session with this one's conversation up to the end of a turn.

import { create } from 'zustand';
import { api, ApiError } from '../lib/api.ts';
import { hostOf, useDeck } from '../lib/store.ts';

/** Where one is being made from: a session and a place in it. */
export const useForking = create<{ at: string | null }>(() => ({ at: null }));
export const forkKey = (host: string, sid: string, at?: string): string => `${host} ${sid} ${at ?? ''}`;

export async function fork(host: string, sid: string, at?: string): Promise<void> {
  const d = useDeck.getState();
  if (useForking.getState().at !== null) return;
  useForking.setState({ at: forkKey(host, sid, at) });
  try {
    const r = await api.fork(host, sid, at);
    if (!r.shortId) throw new Error('The server did not say what it made');
    let to = r.sid;
    for (let i = 0; i < 40 && !to; i++) { to = hostOf(useDeck.getState(), host)?.sessions.find(x => x.shortId === r.shortId)?.sid; if (!to) await new Promise(f => setTimeout(f, 200)); }
    if (to) useDeck.getState().open({ type: 'chat', host, sid: to }, 'focus'); else d.notify({ tone: 'info', text: `Forked as ${r.shortId}. It will show in the list in a moment` });
  } catch (e) {
    const old = e instanceof ApiError && e.status === 404 && e.code !== 'no-session';
    d.notify({ tone: 'bad', text: old ? 'This server’s deck can’t fork yet. It needs an update' : `Not forked. ${(e as Error).message}` });
  } finally { useForking.setState({ at: null }); }
}
