import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import * as L from '../lib/layout.ts';
import type { Gutter, Leaf, Node, Rect } from '../lib/layout.ts';
import { dragHandle, justDragged, stage } from '../lib/drag.ts';
import { quietly, toggleZen } from '../lib/nav.ts';
import { isCoarse, useUnit } from '../lib/prefs.ts';
import { useOpened } from '../lib/opened.ts';
import { hostOf, isAway, isPhone, seedLayout, sessionOf, useDeck } from '../lib/store.ts';
import { useFold, usePhone, useTight, type Fold } from '../lib/viewport.ts';
import { baseName } from '../lib/format.ts';
import { InspectorLayer } from '../inspector/InspectorLayer.tsx';
import { PaneView } from '../panes/PaneView.tsx';
import { Boundary } from '../ui/Boundary.tsx';
import { Icon, StateIcon } from '../ui/Icon.tsx';

const SWITCHER = 42; // with its gap, in design pixels
/** A pane as tall as the area cannot get taller, such as with the keyboard up. */
const fits = (g: L.Geometry, area: Rect, slack: number, h = L.MIN_H): boolean => [...g.panes.values()].every(r => r.w >= L.MIN_W - slack && (r.h >= h - 20 || r.h >= area.h - 1));
const rotate = (n: Node): Node => (n.kind === 'leaf' ? n : { ...n, dir: 'col', a: rotate(n.a), b: rotate(n.b) });

/** Every pane as large as the area: the one in focus is shown. */
const one = (n: Node, area: { w: number; h: number }): { geo: L.Geometry; single: boolean } => ({ geo: { panes: new Map(L.leaves(n).map(l => [l.id, { x: 0, y: 0, w: area.w, h: area.h }])), gutters: [] }, single: true });

/** Use the layout as it is; if it cannot fit, stack it; if that cannot fit either, or on a phone, show one pane at a time. */
export function arrange(n: Node, area: Rect, phone = isPhone(), coarse = isCoarse()): { geo: L.Geometry; single: boolean } {
  const geo = L.compute(n, area), slack = coarse ? 0 : 20;
  if (n.kind === 'leaf' || (!phone && fits(geo, area, slack))) return { geo, single: false };
  const stacked = L.compute(rotate(n), area);
  if (!phone && fits(stacked, area, slack, L.STACK_H) && area.w < 900) return { geo: stacked, single: false };
  return { geo: { panes: new Map(L.leaves(n).map(l => [l.id, area])), gutters: [] }, single: true };
}

/** Half folded, the gutter lies on the fold. */
export function onFold(n: Node, area: { w: number; h: number }, at: { left: number; top: number }, fold: Fold | null): Node {
  if (!fold || n.kind === 'leaf' || n.dir !== fold.dir) return n;
  const row = fold.dir === 'row', ratio = ((fold.from + fold.to) / 2 - (row ? at.left : at.top) - L.GUTTER / 2) / Math.max(1, (row ? area.w : area.h) - L.GUTTER);
  return ratio > 0.2 && ratio < 0.8 ? { ...n, ratio } : n;
}

function measure(node: HTMLElement): void {
  const w = node.clientWidth, h = node.clientHeight, a = useDeck.getState().area;
  if (w && h && (a.w !== w || a.h !== h)) useDeck.setState({ area: { w, h } });
}

export function PaneArea() {
  const el = useRef<HTMLDivElement>(null);
  const saved = useDeck(s => s.layout()), fold = useFold();
  const tab = useDeck(s => s.tab);
  const area = useDeck(s => s.area);
  const focusId = useDeck(s => s.focused().id);
  const drag = useDeck(s => s.drag);
  const zen = useDeck(s => s.zen), phone = usePhone(), alone = zen && !phone;
  const ready = useDeck(s => s.hosts.some(h => h.loaded && (s.tab === 'all' || s.tab === 'front' || h.id === s.tab)));

  useLayoutEffect(() => {
    const node = el.current!;
    const ro = new ResizeObserver(() => measure(node));
    ro.observe(node);
    stage.el = node;
    return () => { ro.disconnect(); stage.el = null; };
  }, []);
  useLayoutEffect(() => measure(el.current!), [alone]); // before it is drawn: what changes size with a press does not do it in two steps

  useEffect(() => {
    const s = useDeck.getState(), seeded = ready ? seedLayout(s) : null;
    if (seeded) quietly(() => useDeck.setState({ layouts: { ...s.layouts, [s.tab]: seeded }, focusBy: { ...s.focusBy, [s.tab]: L.leaves(seeded)[0]!.id } }));
  }, [ready, tab]);
  // one empty pane over the whole window, without a header or the list, would be a dead end
  const nothing = useDeck(s => s.zen && !s.focused().content);
  useEffect(() => { const s = useDeck.getState(); if (nothing && s.zen && !s.focused().content) quietly(() => useDeck.setState({ zen: false })); }, [nothing, ready, tab]);

  const u = useUnit(), top = Math.round(SWITCHER * u), tight = useTight();
  const layout = useMemo(() => { const r = fold ? el.current?.getBoundingClientRect() : null; return r ? onFold(saved, area, r, fold) : saved; }, [saved, area, fold]);
  const { geo, single } = useMemo(() => (alone ? one(layout, area) : arrange(layout, { x: 0, y: 0, w: area.w, h: area.h })), [layout, area, u, alone]);
  const all = L.leaves(layout);
  const bar = single && !alone && !tight && all.filter(l => l.content).length > 1;
  const shown = useMemo(() => (bar ? arrange(layout, { x: 0, y: top, w: area.w, h: Math.max(0, area.h - top) }) : { geo, single }), [bar, layout, area, geo, single, top]);
  stage.geo = shown.single ? { panes: new Map([[focusId, shown.geo.panes.get(focusId)!]].filter(x => x[1]) as [string, Rect][]), gutters: [] } : shown.geo;
  const over = drag?.over && stage.geo.panes.get(drag.over.leaf);

  return (
    <main id="panes" ref={el} aria-label="Panes" className={all.length > 1 && !single ? 'many' : bar ? 'single several' : 'single'}>
      {bar && <Switcher leaves={all} focusId={focusId} />}
      {[...all].sort((a, b) => (a.id < b.id ? -1 : 1)).map(l => (
        <Pane key={l.id} leaf={l} rect={shown.geo.panes.get(l.id)!} focused={l.id === focusId} hidden={shown.single && l.id !== focusId} many={all.length > 1} />
      ))}
      {shown.geo.gutters.map(g => <GutterBar key={g.splitId} g={g} />)}
      <Boundary place="quiet"><InspectorLayer /></Boundary>
      {drag && over && <div className="drop" style={boxStyle(L.previewRect(over, drag.over!.zone))} aria-hidden="true"><span>{dropLabel(drag.kind, drag.over!.zone)}</span></div>}
    </main>
  );
}

const boxStyle = (r: Rect) => ({ left: r.x, top: r.y, width: r.w, height: r.h });
const dropLabel = (kind: string, z: L.Zone): string => (z === 'center' ? (kind === 'pane' ? 'Swap' : 'Open here') : `Open ${z === 'left' ? 'on the left' : z === 'right' ? 'on the right' : z === 'top' ? 'above' : 'below'}`);

function Pane({ leaf, rect, focused, hidden, many }: { leaf: Leaf; rect: Rect; focused: boolean; hidden: boolean; many: boolean }) {
  const focusLeaf = useDeck(s => s.focusLeaf), away = useDeck(s => { const h = leaf.content && hostOf(s, leaf.content.host); return !!h && isAway(h); }), list = useDeck(s => s.view === 'list' && isPhone());
  useOpened(leaf.content, !hidden && !list);
  return (
    <section className={`pane ${focused ? 'focus' : ''} ${away ? 'away' : ''}`} style={boxStyle(rect)} hidden={hidden} data-leaf={leaf.id}
      onPointerDownCapture={() => focusLeaf(leaf.id)} onFocusCapture={() => focusLeaf(leaf.id)}
      onDoubleClick={e => { const t = e.target as Element; if (t.closest('.ph') && !t.closest('button, a, input, [role="button"]') && !justDragged()) { getSelection()?.removeAllRanges(); toggleZen(); } }}>
      <PaneView leaf={leaf} focused={focused} closable={many} />
    </section>
  );
}

function GutterBar({ g }: { g: Gutter }) {
  const setRatio = useDeck(s => s.setRatio);
  const total = g.dir === 'row' ? g.area.w - g.rect.w : g.area.h - g.rect.h;
  const to = (x: number, y: number) => {
    const b = stage.el?.getBoundingClientRect(); if (!b) return;
    const at = g.dir === 'row' ? x - b.left - g.area.x - g.rect.w / 2 : y - b.top - g.area.y - g.rect.h / 2;
    setRatio(g.splitId, Math.min(g.max, Math.max(g.min, at / total)));
  };
  const key = (e: KeyboardEvent) => {
    const back = g.dir === 'row' ? 'ArrowLeft' : 'ArrowUp', fwd = g.dir === 'row' ? 'ArrowRight' : 'ArrowDown', step = 24 / total;
    const v = e.key === back ? g.ratio - step : e.key === fwd ? g.ratio + step : e.key === 'Home' ? g.min : e.key === 'End' ? g.max : null;
    if (v !== null) { e.preventDefault(); setRatio(g.splitId, Math.min(g.max, Math.max(g.min, v))); }
  };
  return (
    <div className={`gutter g-${g.dir}`} style={boxStyle(g.rect)} role="separator" tabIndex={0} aria-orientation={g.dir === 'row' ? 'vertical' : 'horizontal'}
      aria-label="Resize panes" aria-valuenow={Math.round(g.ratio * 100)} aria-valuemin={Math.round(g.min * 100)} aria-valuemax={Math.round(g.max * 100)}
      onPointerDown={dragHandle(to)} onDoubleClick={() => setRatio(g.splitId, 0.5)} onKeyDown={key} />
  );
}

export function contentTitle(s: ReturnType<typeof useDeck.getState>, c: L.Content | null): string {
  if (!c) return 'Empty';
  switch (c.type) {
    case 'chat': case 'term': return sessionOf(s, c.host, c.sid)?.name ?? 'Session';
    case 'shell': return s.hosts.find(h => h.id === c.host)?.shells.find(x => x.id === c.id)?.title ?? 'Shell';
    case 'file': return baseName(c.path);
    case 'inspect': return sessionOf(s, c.host, c.sid)?.name ?? 'Detail';
  }
}

function Switcher({ leaves, focusId }: { leaves: Leaf[]; focusId: string }) {
  const s = useDeck();
  return (
    <div className="switcher" role="tablist" aria-label="Open panes">
      {leaves.filter(l => l.content).map(l => {
        const c = l.content!, sess = c.type === 'chat' || c.type === 'term' ? sessionOf(s, c.host, c.sid) : undefined;
        return (
          <button key={l.id} role="tab" aria-selected={l.id === focusId} onClick={() => s.focusLeaf(l.id)}>
            {sess ? <StateIcon state={sess.state} /> : <Icon name={c.type === 'shell' ? 'shell' : c.type === 'file' ? 'file' : 'one'} size={14} />}
            <span className="ellipsis">{contentTitle(s, c)}</span>
          </button>
        );
      })}
    </div>
  );
}
