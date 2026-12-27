// Remote Control of a session: with it claude.ai, the phone app and Claude on other machines reach it. The deck itself does not need it, so it only
// says when it is off.

import { create } from 'zustand';
import type { SessionSummary } from '@shared/types.ts';
import { post } from '../composer/choose.ts';
import { plain } from '../composer/model.ts';
import { ApiError } from '../lib/api.ts';
import { keyOf } from '../lib/drafts.ts';
import { hostOf, isOnline, useDeck, type DeckState } from '../lib/store.ts';

/** Off. `here`: it can be turned on from the deck, which types into it. Undefined: it is on, or nothing is known. */
export function remoteOff(d: DeckState, s: SessionSummary | undefined): 'here' | 'there' | undefined {
  const h = s && hostOf(d, s.host);
  return s?.remote === false && h && isOnline(h) ? (s.attachable ? 'here' : 'there') : undefined;
}

export const useTurning = create<{ by: Record<string, true> }>(() => ({ by: {} }));
const put = (key: string, on: boolean): void => useTurning.setState(s => { const { [key]: _old, ...by } = s.by; return { by: on ? { ...by, [key]: true as const } : by }; });

const HELD_MS = 3000; // until the session list says so
export async function remoteOn(s: SessionSummary): Promise<void> {
  const key = keyOf(s.host, s.sid);
  if (useTurning.getState().by[key]) return;
  put(key, true);
  try {
    await post(s.host, s.sid, { remote: 'on' });
    setTimeout(() => put(key, false), HELD_MS);
  } catch (e) {
    const lost = e instanceof ApiError && (e.status === 0 || e.status >= 500); // only the answer, maybe
    put(key, false);
    useDeck.getState().notify({ id: `remote-${key}`, tone: 'bad', text: `${lost ? '' : 'Remote Control is still off. '}${plain((e as Error).message).replace(/\.$/, '')}` });
  }
}
