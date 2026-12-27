// From an overlay to a place in the deck. Every one of these closes the overlay first.

import type { MediaRef } from '@shared/types.ts';
import { openShell } from '../app/overlays.ts';
import { goToItem, type GoTo } from '../chat/handles.ts';
import { api } from '../lib/api.ts';
import { encodeTarget, inspect, type Target } from '../lib/inspect.ts';
import { paneKeys } from '../lib/keys.ts';
import * as L from '../lib/layout.ts';
import { sessionOf, useDeck, type Where } from '../lib/store.ts';
import { leave } from './leave.ts';

const leafOf = (host: string, sid: string): L.Leaf | undefined => L.leaves(useDeck.getState().layout()).find(l => l.content && 'sid' in l.content && l.content.host === host && l.content.sid === sid);
const chat = (host: string, sid: string): L.Content => ({ type: 'chat', host, sid });

/** Shows a session and returns the pane it is in. A pane that already has it is used. */
function show(host: string, sid: string, where: Where = 'focus'): string {
  const d = useDeck.getState(), at = leafOf(host, sid);
  if (at) { d.focusLeaf(at.id); d.set({ view: 'pane' }); return at.id; }
  d.open(chat(host, sid), where);
  return leafOf(host, sid)?.id ?? d.focused().id;
}

export const goSession = (host: string, sid: string, where: Where = 'focus'): void => leave(() => useDeck.getState().open(chat(host, sid), where));
/** To a place in a conversation. */
export const goSaid = (host: string, sid: string, id: string, o: GoTo & { step?: boolean /* it has more to say than the chat shows */ }, where: Where = 'focus'): void => leave(() => { const leaf = show(host, sid, where); goToItem(host, sid, id, o); if (o.step) inspect(leaf, host, sid, { k: 'step', id }); });
export const goFile = (host: string, path: string, where: Where = 'focus'): void => leave(() => useDeck.getState().open({ type: 'file', host, path }, where));
export const goShell = (host: string, cwd?: string): void => leave(() => openShell({ host, cwd }));
/** Shows a detail beside its session, or as a pane of its own. */
export const goTarget = (host: string, sid: string, t: Target, as: 'inspect' | 'pane' = 'inspect'): void => leave(() => {
  if (as === 'pane') { useDeck.getState().open({ type: 'inspect', host, sid, ref: encodeTarget(t) }, 'beside'); return; }
  inspect(show(host, sid), host, sid, t);
});
export const goPrompt = (host: string, sid: string): void => leave(() => {
  const id = show(host, sid);
  let tries = 0; // the pane may still be loading
  const ask = (): void => { if (!paneKeys.get(id)?.('y', new KeyboardEvent('keydown', { key: 'y' })) && tries++ < 12) setTimeout(ask, 120); };
  setTimeout(ask, 60);
});

/** The turn that was running at a moment, else the session's turns. */
export function goMoment(host: string, sid: string, t: number): void {
  leave(() => {
    const id = show(host, sid);
    void turnAt(host, sid, t).catch(() => null).then(turn => inspect(id, host, sid, turn ? { k: 'turn', id: turn } : { k: 'session', tab: 'turns' }));
  });
}
async function turnAt(host: string, sid: string, t: number): Promise<string | null> {
  let before: string | undefined;
  for (let i = 0; i < 6; i++) {
    const p = await api.page(host, { sid }, { before, limit: 200 });
    const hit = p.items.findLast(x => x.k === 'user' && x.ts <= t);
    if (hit) return hit.id;
    if (!p.hasEarlier || !p.earlierCursor) return p.items.find(x => x.k === 'user')?.id ?? null;
    before = p.earlierCursor;
  }
  return null;
}

/** Which chat "Add to message" writes to: the focused one when it is on the same machine, else the image's own session. */
export function addTarget(host: string, media: MediaRef): { host: string; sid: string; name: string } | null {
  const s = useDeck.getState(), c = s.focused().content;
  const sid = c && (c.type === 'chat' || c.type === 'inspect') && c.host === host ? c.sid : media.source.sid || undefined;
  if (!sid) return null;
  return { host, sid, name: sessionOf(s, host, sid)?.name ?? 'this session' };
}
/** The composer listens for this, and keeps the draft even while its pane is not on screen. An older version goes as its own bytes: the path now leads to a newer one. */
export async function addImage(to: { host: string; sid: string }, media: MediaRef, older: boolean): Promise<void> {
  await import('../composer/events.ts');
  dispatchEvent(new CustomEvent('deck:add-image', { detail: { host: to.host, sid: to.sid, media: older ? { ...media, path: undefined } : media } }));
}
