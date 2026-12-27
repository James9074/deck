// Leaving an overlay. An open overlay is one history entry, so the browser's Back closes exactly it. What happens next (opening a
// session, moving the Inspector) pushes entries of its own, so it waits until ours is gone.

import { useLayoutEffect, useRef } from 'react';
import { closeOverlay, useOverlay } from '../app/overlays.ts';
import { stamp } from '../lib/nav.ts';
import { useDeck } from '../lib/store.ts';

let after: (() => void) | null = null;
const run = (): void => { const f = after; after = null; f?.(); };
/** What the entry holds, so that Forward can open it again. */
function enter(): void {
  const overlay = useOverlay.getState().at;
  try { history.pushState(stamp({ deckOverlay: true, overlay }), ''); } catch { try { history.pushState(stamp({ deckOverlay: true }), ''); } catch { /* Safari limits how often */ } }
}
const ours = (): boolean => !!(history.state as { deckOverlay?: boolean } | null)?.deckOverlay;

/** Close whatever overlay is open, then do something else. */
export function leave(then?: () => void): void {
  after = then ?? null;
  closeOverlay();
  setTimeout(run, 400); // if no popstate ever comes
}

/**
 * On a phone App takes any popstate as "leave the pane". Listeners on the window run in the order they were added, capturing or not,
 * so from here it cannot be stopped; what it did to the view is undone in the same event, before anything is drawn.
 */
function holdView(): { put: () => void; off: () => void } {
  let v = useDeck.getState().view;
  const off = useDeck.subscribe(s => { if (window.event?.type !== 'popstate') v = s.view; });
  return { off, put: () => { if (useDeck.getState().view !== v) useDeck.setState({ view: v }); } };
}

/** One history entry for as long as an overlay is open. `back` handles a Back that stays inside the overlay: it returns true. */
export function useOverlayHistory(back: () => boolean): void {
  const cb = useRef(back); cb.current = back;
  useLayoutEffect(() => {
    let popped = false;
    const hold = holdView();
    if (!ours()) enter(); // Forward led here: the entry exists
    const pop = (e: PopStateEvent) => {
      e.stopImmediatePropagation();
      hold.put();
      if (cb.current()) { enter(); return; }
      popped = true;
      closeOverlay();
    };
    addEventListener('popstate', pop, true);
    return () => {
      removeEventListener('popstate', pop, true);
      if (popped || !ours()) { hold.off(); setTimeout(run, 0); return; }
      const done = () => { clearTimeout(t); removeEventListener('popstate', eat, true); hold.off(); run(); };
      const eat = (e: PopStateEvent) => { e.stopImmediatePropagation(); hold.put(); done(); };
      const t = setTimeout(done, 350);
      addEventListener('popstate', eat, true);
      history.back();
    };
  }, []);
}
