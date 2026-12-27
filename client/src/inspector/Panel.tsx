// The panel itself: where it sits, its header and keys, and the levels inside.

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { chatHandle, goToPrompt } from '../chat/handles.ts';
import { PromptBar } from '../chat/Prompt.tsx';
import { paneRect } from '../lib/drag.ts';
import { closeInspector, inspect, inspectBack, inspectDeeper, inspectReplace, inspectTo, place, type Box, type Trail } from '../lib/inspect.ts';
import { paneKeys } from '../lib/keys.ts';
import * as L from '../lib/layout.ts';
import { isPhone, useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { Crumbs, hasRoom, Levels, moveRow, openPane, paneContent, Siblings, TAB_KEYS, tabTarget, useChange, useEvent, useTrail, type Ops } from './Levels.tsx';
import type { Nav } from './nav.ts';

export default function Panel({ at }: { at: Trail }) {
  const { leafId, host, sid, trail } = at, box = useRef<HTMLElement>(null);
  const area = useDeck(s => s.area), focusId = useDeck(s => s.focused().id), layout = useDeck(s => s.layout());
  const phone = isPhone(), b = place(area, paneRect(leafId), phone), state = useTrail(trail);
  // over the right side of its own pane: the column moves aside, and is narrower where that is not enough. The chat keeps its place (stick.ts).
  const aside = b.kind === 'margin' ? b.width : 0;
  useLayoutEffect(() => {
    const pane = document.querySelector<HTMLElement>(`[data-leaf="${CSS.escape(leafId)}"]`);
    if (!pane || !aside) return;
    pane.style.setProperty('--insp', `${aside}px`);
    return () => { pane.style.removeProperty('--insp'); };
  }, [leafId, aside]);
  const top = trail.at(-1)!, info = state.infos[state.keys.at(-1)!];

  const toChat = useEvent((to: Parameters<Nav['toChat']>[0]) => {
    if (typeof to === 'object') {
      const h = chatHandle(host, sid), c = L.findLeaf(useDeck.getState().layout(), leafId)?.content;
      if (h && phone && c?.type === 'chat' && c.agentId) closeInspector(() => h.goToItem(to.item)); // what is under it is an agent's
      else h?.goToItem(to.item); // the chat scrolls under or beside this; nothing closes
      return;
    }
    if (to === 'prompt') { goToPrompt(host, sid); return; }
    closeInspector(() => {
      useDeck.getState().open({ type: 'chat', host, sid });
      let tries = 0;
      const go = () => { const h = chatHandle(host, sid); if (h) h.focusComposer(); else if (tries++ < 40) setTimeout(go, 50); };
      go();
    });
  });
  const ops = useMemo<Ops>(() => ({ deeper: inspectDeeper, replace: inspectReplace, toChat }), [toChat]);
  const home = () => inspect(leafId, host, sid, { k: 'session' });
  const promote = useEvent(() => {
    if (phone) return false;
    if (!hasRoom()) { useDeck.getState().notify({ tone: 'info', text: 'No room for another pane' }); return true; }
    closeInspector(() => {
      openPane(paneContent(host, sid, top));
      const id = useDeck.getState().focused().id;
      setTimeout(() => document.querySelector<HTMLElement>(`[data-leaf="${id}"] [data-focus-target]`)?.focus({ preventScroll: true }), 120); // once it has mounted
    });
    return true;
  });

  useCovered(b, phone, layout);
  // going to a pane that is under the Inspector means wanting to see it
  useChange(focusId, id => { const r = paneRect(id); if (id !== leafId && (b.kind === 'cover' || (r && covers(b, r)))) closeInspector(); });
  useEffect(() => {
    if (b.kind !== 'cover') return;
    const click = (e: MouseEvent) => { if ((e.target as Element | null)?.closest?.('#side .row')) closeInspector(); };
    document.addEventListener('click', click);
    return () => document.removeEventListener('click', click);
  }, [b.kind]);

  const onKey = useEvent((k: string, e: KeyboardEvent): boolean => {
    const inside = !!box.current?.contains(e.target as Node) || e.target === document.body || b.kind === 'cover';
    switch (k) {
      case 'p': case 'n': { const t = k === 'p' ? info?.prev : info?.next; if (t) inspectReplace(t); return true; }
      case 'o': return promote();
      case 'i': closeInspector(); return true;
      case 'a': case 'c': case 'm': case 't': { if (top.k === TAB_KEYS[k] || (top.k === 'session' && top.tab === TAB_KEYS[k])) { closeInspector(); return true; } const to = tabTarget(top, TAB_KEYS[k]!); if (to) inspectReplace(to); else inspect(leafId, host, sid, { k: 'session', tab: TAB_KEYS[k] }); return true; }
      case 'r': if (b.kind === 'cover') { toChat('composer'); return true; } return false;
      case 'y': if (b.kind === 'cover') { toChat('prompt'); return true; } return false;
      case 'ArrowDown': case 'j': return inside && moveRow(box.current, 1);
      case 'ArrowUp': case 'k': return inside && moveRow(box.current, -1);
      default: return false;
    }
  });
  useEffect(() => { paneKeys.set('inspector', onKey); return () => { if (paneKeys.get('inspector') === onKey) paneKeys.delete('inspector'); }; }, [onKey]);

  return (
    <aside ref={box} className={`insp insp-${b.kind} ${phone ? 'insp-phone' : ''}`} data-inspector aria-label={info?.title ? `Detail: ${info.title}` : 'Detail'} style={phone ? undefined : b.kind === 'cover' ? { left: -1, top: -1, width: b.width + 2, height: b.height + 2 } : { left: b.left, top: b.top, width: b.width, height: b.height }}>
      <header className="insp-h">
        <button type="button" className="insp-back" onClick={inspectBack} aria-label="Back"><Icon name="back" size={16} /><span>Back</span></button>
        <Crumbs trail={trail} state={state} host={host} sid={sid} to={inspectTo} home={home} />
        <Siblings info={info} go={inspectReplace} />
        {!phone && <button type="button" className="insp-pane" onClick={promote} title="Open as pane (o)" aria-label="Open as pane"><Icon name="split" size={15} /><span>Open as pane</span></button>}
        {(!phone || trail.length > 1) && <button type="button" className="ib" onClick={() => closeInspector()} aria-label="Close" title="Close"><Icon name="x" size={16} /></button>}
      </header>
      <Levels trail={trail} state={state} host={host} sid={sid} leafId={leafId} ops={ops} floating />
      <PromptBar host={host} sid={sid} />
    </aside>
  );
}

/* ---------------------------------------------------------------- covered */

const covers = (b: Box, r: L.Rect): boolean => b.left <= r.x + 2 && b.left + b.width >= r.x + r.w - 2;
/** What lies wholly under the Inspector is out of reach for the keyboard and for screen readers too. */
function useCovered(b: Box, phone: boolean, layout: L.Node): void {
  useLayoutEffect(() => {
    const els = [...document.querySelectorAll<HTMLElement>('#panes > .pane')].filter(p => b.kind === 'cover' || covers(b, { x: p.offsetLeft, y: 0, w: p.offsetWidth, h: 0 }));
    if (b.kind === 'cover') els.push(...document.querySelectorAll<HTMLElement>('#panes > .switcher, #panes > .gutter'));
    if (phone) els.push(...document.querySelectorAll<HTMLElement>('#top, #side'));
    for (const e of els) e.inert = true;
    return () => { for (const e of els) e.inert = false; };
  }, [b.kind, b.left, b.width, phone, layout]);
}
