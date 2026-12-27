// Signing in through Gitea leaves this page and comes back to a fresh one: where the person was going waits in this tab.

import { parsePlace } from './nav.ts';
import { useDeck } from './store.ts';

const KEY = 'deck.goto';
const REFUSED = new Map([
  ['denied', 'That Gitea account is not allowed here.'],
  ['expired', 'That took too long. Try again.'],
  ['failed', 'Signing in with Gitea didn’t work. Try again in a moment.'],
]);

export function keepPlace(): void {
  try { if (parsePlace(location.hash)) sessionStorage.setItem(KEY, location.hash); } catch { /* private window */ }
}
/** Signed in: on to where they were going, unless this address says where to. */
export function comeBack(): void {
  try {
    const to = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    if (to && !location.hash && parsePlace(to)) history.replaceState(history.state, '', location.pathname + to);
  } catch { /* private window */ }
}
/** `#signin=denied`: what the hub has to say about the last try. */
export function takeRefusal(): void {
  const why = REFUSED.get(new URLSearchParams(location.hash.slice(1)).get('signin') ?? '');
  if (!why) return;
  history.replaceState(null, '', location.pathname);
  useDeck.setState({ refused: why });
}
