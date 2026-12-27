// The chat moves "looked" forward every few seconds while it is watched. The "New since" headings need where it was before the person
// came back: the value it last jumped from. This listens from the moment the deck is up.

import { useDeck } from '../lib/store.ts';

const AWAY = 60_000;
const before = new Map<string, number>();
let looked = useDeck.getState().seen;
useDeck.subscribe(s => {
  if (s.seen === looked) return;
  for (const [k, t] of Object.entries(s.seen)) { const old = looked[k]; if (old !== undefined && t - old > AWAY) before.set(k, old); }
  looked = s.seen;
});
export const lookedBefore = (host: string, sid: string): number | undefined => before.get(`${host}/${sid}`) ?? useDeck.getState().seen[`${host}/${sid}`];
