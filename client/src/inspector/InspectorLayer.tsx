// The Inspector over the panes. PaneArea renders it inside #panes; it places itself beside the pane it was opened from and never
// resizes one. Only the person opens, closes or scrolls it.

import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { closeInspector, offScreen, opener, useInspector, type Trail } from '../lib/inspect.ts';
import * as L from '../lib/layout.ts';
import { isPhone, useDeck } from '../lib/store.ts';
import { loader } from '../ui/Boundary.tsx';
import './since.ts';

// The views come with Markdown and the rest, so they load after the deck is up, and usually before they are asked for.
const panel = loader(() => import('./Panel.tsx'));
function usePanel(want: boolean): ComponentType<{ at: Trail }> | null {
  const [Panel, set] = useState<ComponentType<{ at: Trail }> | null>(() => panel.got?.default ?? null);
  useEffect(() => {
    if (Panel) return;
    let on = true, t: ReturnType<typeof setTimeout>;
    const get = () => void panel.get().then(why => {
      if (!on) return;
      if (!why) set(() => panel.got!.default);
      else if (why === 'away' || !want) t = setTimeout(get, want ? 1500 : 15_000);
      else { useDeck.getState().notify({ tone: 'bad', text: 'That part of the deck did not load' }); closeInspector(); }
    });
    t = setTimeout(get, want ? 0 : 1500);
    return () => { on = false; clearTimeout(t); };
  }, [Panel, want]);
  return Panel;
}

export function InspectorLayer() {
  const at = useInspector(s => s.at), layout = useDeck(s => s.layout()), list = useDeck(s => s.view === 'list');
  useDeck(s => s.area); useDeck(s => s.layouts); // placement follows every layout change
  const away = useDeck(s => !!at && offScreen(at, s)), bound = useBinding(at, layout), shown = bound && !away;
  useReturnFocus(!!at);
  const Panel = usePanel(shown);
  return shown && at && Panel && !(list && isPhone()) ? <Panel at={at} /> : null; // over a phone's list it would only be in the way
}

/** The Inspector belongs to the pane it was opened from: it waits while another host tab shows, and goes when its pane or session does. */
function useBinding(at: Trail | null, layout: L.Node): boolean {
  const leaf = at ? L.findLeaf(layout, at.leafId) : undefined, c = leaf?.content;
  const holds = !!at && !!c && 'sid' in c && c.sid === at.sid && c.host === at.host;
  const bound = useRef<{ at: string; was: boolean }>({ at: '', was: false });
  const key = at ? `${at.leafId} ${at.host} ${at.sid}` : '';
  if (bound.current.at !== key) bound.current = { at: key, was: holds };
  const lost = !!at && (leaf ? bound.current.was && !holds : !anywhere(at.leafId));
  useEffect(() => { if (lost) closeInspector(); }, [lost]);
  return !!leaf && !lost;
}
const anywhere = (leafId: string): boolean => Object.values(useDeck.getState().layouts).some(n => L.findLeaf(n, leafId));

/** Back to whatever opened it, unless the person is already somewhere else. */
function useReturnFocus(open: boolean): void {
  const was = useRef(open);
  useLayoutEffect(() => {
    if (was.current && !open) {
      const el = opener.el, here = document.activeElement;
      if ((!here || here === document.body) && el?.isConnected && el !== document.body) el.focus({ preventScroll: true });
      opener.el = null;
    }
    was.current = open;
  }, [open]);
}
