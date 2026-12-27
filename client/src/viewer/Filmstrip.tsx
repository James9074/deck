// Every image in scope, along the bottom. Only the cells near the view exist, so hundreds cost the same as ten.

import { memo, useLayoutEffect, useRef, useState } from 'react';
import type { MediaRef } from '@shared/types.ts';
import { useUnit } from '../lib/prefs.ts';
import { Icon } from '../ui/Icon.tsx';
import { thumbSrc } from './src.ts';
import { keyOf, windowOf } from './view.ts';

const CELL = 76, GAP = 8; // 68 wide and the gap, in design pixels

export function Filmstrip({ host, items, at, other, onPick }: { host: string; items: readonly MediaRef[]; at: number; other: number; onPick: (m: MediaRef) => void }) {
  const el = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState(0);
  const [width, setWidth] = useState(0);
  const u = useUnit(), cell = CELL * u;
  useLayoutEffect(() => {
    const node = el.current!, measure = () => setWidth(node.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    const wheel = (e: WheelEvent) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { e.preventDefault(); node.scrollLeft += e.deltaY; } };
    node.addEventListener('wheel', wheel, { passive: false });
    return () => { ro.disconnect(); node.removeEventListener('wheel', wheel); };
  }, []);
  // the chosen cell comes into view when the choice changes, not when new images arrive
  const chosen = other >= 0 ? other : at, key = items[chosen] ? keyOf(items[chosen]!) : '';
  useLayoutEffect(() => {
    const node = el.current!;
    if (chosen < 0 || !node.clientWidth) return;
    const left = chosen * cell, seen = left >= node.scrollLeft + 24 && left + cell <= node.scrollLeft + node.clientWidth - 24;
    if (!seen) { node.scrollLeft = left - (node.clientWidth - cell) / 2; setScroll(node.scrollLeft); }
  }, [key, width > 0, cell]);

  const { from, to } = windowOf(scroll, width, cell, items.length);
  return (
    <div className="vw-strip scroll" ref={el} role="listbox" aria-label="Images" aria-orientation="horizontal" onScroll={e => setScroll(e.currentTarget.scrollLeft)}>
      <div className="vw-run" style={{ width: items.length * cell - GAP * u }}>
        {items.slice(from, to).map((m, i) => {
          const n = from + i;
          return <Cell key={keyOf(m)} host={host} m={m} n={n} of={items.length} on={n === at} cmp={n === other} tab={n === chosen} left={n * cell} onPick={onPick} />;
        })}
      </div>
    </div>
  );
}

const Cell = memo(function Cell({ host, m, n, of, on, cmp, tab, left, onPick }: { host: string; m: MediaRef; n: number; of: number; on: boolean; cmp: boolean; tab: boolean; left: number; onPick: (m: MediaRef) => void }) {
  const [bad, setBad] = useState(false), name = m.name;
  return (
    <button className={`vw-cell${on ? ' on' : ''}${cmp ? ' cmp' : ''}`} role="option" aria-selected={on} aria-posinset={n + 1} aria-setsize={of} aria-label={name} title={name} tabIndex={tab ? 0 : -1} style={{ left }} onClick={() => onPick(m)}>
      {bad ? <Icon name="image" size={16} /> : <img src={thumbSrc(host, m, 160)} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setBad(true)} />}
    </button>
  );
});
