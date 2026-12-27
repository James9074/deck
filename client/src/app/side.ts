// The session list: beside the panes while everything that is open fits next to it, else it slides over them when asked for. On a phone
// it is a page of its own (store.ts, view).

import { useEffect, useLayoutEffect, useState } from 'react';
import { create } from 'zustand';
import * as L from '../lib/layout.ts';
import { useUnit } from '../lib/prefs.ts';
import { useDeck } from '../lib/store.ts';
import { useCoarse, useFold, usePhone, type Fold } from '../lib/viewport.ts';
import { useOverlay } from './overlays.ts';
import { arrange } from './PaneArea.tsx';

export type SideMode = 'beside' | 'over';
const PAD = 8, EDGE = 14; // around the panes: without the list on each side, and next to it on both together

/** How wide the list is. On a half folded screen it has the half left of the fold. */
export function listWidth(win: number, sideW: number, u: number, coarse: boolean, fold: Fold | null): number {
  if (fold?.dir === 'row') return fold.from;
  const most = win > 1180 ? win * 0.46 : coarse ? Math.min(300 * u, win * 0.38) : Math.min(260 * u, win * 0.36);
  return Math.round(Math.min(sideW * u, most));
}

/** `win`: the window. Width decides; `h` is what the panes have of its height. */
export function sideMode(n: L.Node, win: { w: number; h: number }, list: number, open: boolean, coarse = false): SideMode {
  if (!open) return 'over';
  const fits = (w: number): boolean => !arrange(n, { x: 0, y: 0, w, h: win.h }, false, coarse).single;
  return fits(win.w - list - EDGE - 2) || !fits(win.w - 2 * PAD) ? 'beside' : 'over';
}

/** Slid out over the panes. Never saved. */
export const useDrawer = create<{ out: boolean }>(() => ({ out: false }));
export const closeDrawer = (): void => { if (useDrawer.getState().out) useDrawer.setState({ out: false }); };

let mode: SideMode = 'beside', fitsBeside = true;
/** Show the list or put it away. */
export function toggleSide(): void {
  const s = useDeck.getState();
  if (s.tab === 'front') return; // it has none
  if (s.zen && mode === 'over') useDrawer.setState({ out: !useDrawer.getState().out }); // over the one pane: how it is kept otherwise does not change
  else if (mode === 'beside') useDeck.setState({ sideOpen: false });
  else if (useDrawer.getState().out) closeDrawer();
  else if (fitsBeside) useDeck.setState({ sideOpen: true });
  else { if (!s.sideOpen) useDeck.setState({ sideOpen: true }); useDrawer.setState({ out: true }); }
}
export const listShows = (): boolean => mode === 'beside' || useDrawer.getState().out;

function useWindow(): number {
  const [v, set] = useState(() => document.documentElement.clientWidth);
  useLayoutEffect(() => { // innerWidth is that of the widest thing on the page while it is being put together
    const ro = new ResizeObserver(() => set(document.documentElement.clientWidth));
    ro.observe(document.documentElement);
    return () => ro.disconnect();
  }, []);
  return v;
}

/** `out`: slid over the panes. `hold`: a session is being dragged out of it, so it is not in the way. */
export function useSide(): { mode: SideMode; width: number; phone: boolean; out: boolean; hold: boolean } {
  const win = useWindow(), u = useUnit(), coarse = useCoarse(), fold = useFold(), phone = usePhone();
  const layout = useDeck(s => s.layout()), sideW = useDeck(s => s.sideW), open = useDeck(s => s.sideOpen), areaH = useDeck(s => s.area.h);
  const width = listWidth(win, sideW, u, coarse, fold);
  // a session on its way out of the list: the panes show what they would be if it became one more
  const room = (w: number): boolean => !!L.roomFor(layout, { x: 0, y: 0, w, h: areaH }, 'row');
  const out = useDeck(s => !!s.drag && s.drag.kind === 'session' && s.drag.x > width + 12), leaving = coarse && out && !room(win - width - EDGE) && room(win - 2 * PAD);
  const zen = useDeck(s => s.zen), front = useDeck(s => s.tab === 'front');
  const at: SideMode = phone ? 'beside' : zen || front || leaving ? 'over' : sideMode(layout, { w: win, h: areaH }, width, open, coarse);
  useLayoutEffect(() => { mode = at; fitsBeside = sideMode(layout, { w: win, h: areaH }, width, true, coarse) === 'beside'; });
  const drawer = useDrawer(s => s.out), overlay = useOverlay(s => !!s.at), done = phone || front || at === 'beside' || overlay;
  useEffect(() => { if (drawer && done) closeDrawer(); }, [drawer, done]);
  const spare = phone || at === 'over' ? 0 : width - 2;
  useLayoutEffect(() => { if (useDeck.getState().spare !== spare) useDeck.setState({ spare }); }, [spare]);
  return { mode: at, width, phone, out: drawer && !done, hold: out };
}
