// What is read: the dot beside a session's name. A session that is opened is read, on every device, for its server keeps when that was. What
// Claude says while it is open is read only if somebody is there: a deck left open on a desk knows nothing about the person with the phone.

import { useEffect } from 'react';
import { api } from './api.ts';
import type { Content } from './layout.ts';
import { isUnread, newsAt, sessionOf, useDeck } from './store.ts';

const THERE_MS = 60_000, JUST_MS = 1000;
let used = Date.now(), spot = ''; // whoever opened the page is there
const looks = new Set<() => void>();

const inSight = (): boolean => document.visibilityState === 'visible';
const somebody = (): boolean => inSight() && document.hasFocus() && Date.now() - used < THERE_MS;
function use(e: Event): void {
  if (e.type === 'pointermove') { const m = e as PointerEvent, at = `${m.screenX} ${m.screenY}`; if (at === spot) return; spot = at; } // the page moves under a mouse that lies still
  used = Date.now();
  for (const f of looks) f();
}
if (typeof document !== 'undefined') {
  for (const t of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove', 'popstate']) addEventListener(t, use, { capture: true, passive: true });
  addEventListener('focus', use); // the window, not what is in it
  document.addEventListener('visibilitychange', e => { if (inSight()) use(e); });
}

/** It is on the screen, until what this answers is called. */
export function onScreen(host: string, sid: string): () => void {
  let at = 0;
  const of = () => sessionOf(useDeck.getState(), host, sid);
  const read = (): void => {
    const x = of(), t = at = Date.now();
    useDeck.setState(s => ({ opened: { ...s.opened, [`${host}/${sid}`]: Math.max(t, x ? newsAt(x) : 0) } })); // the server's clock may be ahead
    void api.opened(host, sid).catch(() => { /* then it is read in this browser */ });
  };
  const look = (): void => { const x = of(); if (x && isUnread(useDeck.getState(), x, Date.now()) && somebody()) read(); };
  if (somebody()) read();
  looks.add(look);
  const off = useDeck.subscribe(look);
  return () => { off(); looks.delete(look); if (inSight() && Date.now() - at > JUST_MS) read(); }; // left by hand, so it was seen to the end
}

export function useOpened(c: Content | null, shown: boolean): void {
  const host = c?.host ?? '', sid = c?.type === 'term' || (c?.type === 'chat' && !c.agentId) ? c.sid : '';
  useEffect(() => (shown && sid ? onScreen(host, sid) : undefined), [shown, host, sid]);
}
