// The pieces every view is made of: the frame with its tabs and scroll rules, rows that open something, and the plain states.

import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AgentSummary, MediaRef, ModelRef } from '@shared/types.ts';
import { tokens } from '../lib/format.ts';
import { TAB_ORDER, type InspectTab } from '../lib/inspect.ts';
import { useDeck } from '../lib/store.ts';
import { Icon, StateIcon, type Glyph } from '../ui/Icon.tsx';
import { Thumb } from '../ui/Thumb.tsx';
import { useOnline } from './data.ts';
import { brief } from './logic.ts';
import { useNav } from './nav.ts';

/* ------------------------------------------------------------------- tabs */

const LABEL: Record<InspectTab, string> = { summary: 'Summary', turns: 'Turns', steps: 'Steps', agents: 'Agents', changes: 'Changes', images: 'Images', todo: 'To-do', files: 'Files', log: 'Log' };
export interface TabDef { id: string; label: string; count?: number }
/** One order everywhere; empty ones hide, except the one you are on. */
export const tabsFor = (has: Partial<Record<InspectTab, number | true>>, on: InspectTab): TabDef[] =>
  TAB_ORDER.filter(id => has[id] || id === on).map(id => ({ id, label: LABEL[id], count: typeof has[id] === 'number' ? (has[id] as number) : undefined }));

function FilterTabs({ tabs, tab, onTab, panel }: { tabs: TabDef[]; tab: string; onTab: (t: string) => void; panel: string }) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { // the chosen tab is never half hidden in a narrow panel
    const s = strip.current, t = s?.querySelector<HTMLElement>(`[data-tab="${tab}"]`);
    if (!s || !t) return;
    const l = t.offsetLeft - s.offsetLeft, r = l + t.offsetWidth;
    if (l < s.scrollLeft + 16) s.scrollLeft = l - 16; else if (r > s.scrollLeft + s.clientWidth - 16) s.scrollLeft = r - s.clientWidth + 16;
  }, [tab, tabs.length]);
  useEffect(() => { // what does not fit fades at the edge, and any wheel reaches it
    const s = strip.current!;
    const look = () => { const l = s.scrollLeft > 1, r = s.scrollLeft < s.scrollWidth - s.clientWidth - 1; s.dataset.more = l && r ? 'both' : l ? 'left' : r ? 'right' : ''; };
    const wheel = (e: WheelEvent) => { if (e.deltaX || e.shiftKey || s.scrollWidth <= s.clientWidth) return; e.preventDefault(); s.scrollLeft += e.deltaY; };
    const ro = new ResizeObserver(look);
    ro.observe(s);
    look();
    s.addEventListener('scroll', look, { passive: true });
    s.addEventListener('wheel', wheel, { passive: false });
    return () => { ro.disconnect(); s.removeEventListener('scroll', look); s.removeEventListener('wheel', wheel); };
  }, [tabs.length]);
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex(t => t.id === tab), to = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -2;
    if (to === -2) return;
    e.preventDefault(); e.stopPropagation();
    const t = tabs[(to + tabs.length) % tabs.length]!;
    onTab(t.id);
    e.currentTarget.querySelector<HTMLElement>(`[data-tab="${t.id}"]`)?.focus();
  };
  return (
    <div className="i-itabs" ref={strip} role="tablist" aria-label="Show" onKeyDown={key}>
      {tabs.map(t => (
        <button key={t.id} type="button" role="tab" data-tab={t.id} id={`${panel}-${t.id}`} aria-selected={t.id === tab} aria-controls={panel} tabIndex={t.id === tab ? 0 : -1} onClick={() => onTab(t.id)}>
          {t.label}{t.count !== undefined && <span className="num">{t.count.toLocaleString('en-US')}</span>}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ frame */

export interface FrameProps {
  head?: ReactNode; tabs?: TabDef[]; tab?: string; onTab?: (t: never) => void; foot?: ReactNode; children?: ReactNode;
  begin?: 'top' | 'end' | 'mark'; // where to start reading, once `ready`. mark: the element with data-begin
  ready?: boolean;
  follow?: boolean; // keep to the end while it grows and you are within 60 px of it
  firstKey?: string; // changes when earlier content arrives above
  wide?: boolean; // no text column
}
const NEAR = 60;
const OverCtx = createContext(false);
/**
 * Rows that would push others down wait while the mouse is over the list, so nothing moves under it. The count of those waiting, and a
 * way to let them in, go in a heading.
 */
export function useHeld<T extends { id: string }>(rows: readonly T[]): { rows: readonly T[]; waiting: number; show: () => void } {
  const over = useContext(OverCtx), known = useRef(new Set(rows.map(r => r.id))), [, redraw] = useState(0);
  const late = over ? rows.filter(r => !known.current.has(r.id)) : [];
  if (!late.length) known.current = new Set(rows.map(r => r.id));
  return { rows: late.length ? rows.filter(r => known.current.has(r.id)) : rows, waiting: late.length, show: () => { known.current = new Set(rows.map(r => r.id)); redraw(n => n + 1); } };
}
function toMark(node: HTMLElement): void {
  const m = node.querySelector<HTMLElement>('[data-begin]');
  if (m) node.scrollTop += m.getBoundingClientRect().top - node.getBoundingClientRect().top - (node.querySelector<HTMLElement>('[data-pin]')?.offsetHeight ?? 0) - 8;
}

/** Head, tabs, one scroller, foot. It opens where the view asks and after that only you scroll it, or the end you are already at. */
export function ViewFrame({ head, tabs, tab, onTab, foot, children, begin = 'top', ready = true, follow = false, firstKey, wide }: FrameProps) {
  const el = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null), panel = useId();
  const s = useRef({ begun: false, stuck: false, height: 0, places: new Map<string, number>(), key: '', at: 0, until: 0, since: 0 }).current;
  const [below, setBelow] = useState(false), [over, setOver] = useState(false);
  const key = tab ?? '';

  useLayoutEffect(() => { // a tab you come back to is where you left it
    if (s.key === key && s.begun) return;
    if (s.key !== key) { s.key = key; s.begun = false; setBelow(false); }
    const node = el.current!, place = s.places.get(key);
    if (place !== undefined) { node.scrollTop = place; s.begun = true; s.stuck = node.scrollHeight - node.scrollTop - node.clientHeight <= NEAR; return; }
    if (!ready) return;
    s.begun = true;
    s.since = Date.now();
    if (begin === 'end') { node.scrollTop = node.scrollHeight; s.stuck = true; }
    else if (begin === 'mark') {
      toMark(node);
      s.at = node.scrollTop;
      s.until = Date.now() + 700; // what is above can still settle
      s.stuck = follow && node.scrollHeight - node.scrollTop - node.clientHeight <= NEAR;
    } else s.stuck = follow && node.scrollHeight <= node.clientHeight + NEAR;
    s.height = node.scrollHeight;
  });
  const first = useRef(firstKey);
  useLayoutEffect(() => { // earlier content arrived above: hold the line you are reading
    if (first.current !== undefined && firstKey !== first.current && s.begun) { const node = el.current!, grew = node.scrollHeight - s.height; if (grew > 0) node.scrollTop += grew; }
    first.current = firstKey;
    s.height = el.current!.scrollHeight;
  }, [firstKey]);
  useEffect(() => {
    const node = el.current!, box = inner.current!;
    const ro = new ResizeObserver(() => {
      const grew = node.scrollHeight - s.height;
      s.height = node.scrollHeight;
      if (s.begun && Date.now() < s.until && Math.abs(node.scrollTop - s.at) < 2) { toMark(node); s.at = node.scrollTop; return; }
      if (!s.begun || !follow) return;
      if (s.stuck) node.scrollTop = node.scrollHeight;
      else if (grew > 0 && Date.now() - s.since > 1500) setBelow(node.scrollHeight - node.scrollTop - node.clientHeight > NEAR);
    });
    ro.observe(box); ro.observe(node);
    return () => ro.disconnect();
  }, [follow, key]);
  useEffect(() => { if (!follow) setBelow(false); }, [follow]);
  const scrolled = () => {
    const node = el.current!;
    if (!s.begun || node.clientHeight === 0) return;
    s.stuck = node.scrollHeight - node.scrollTop - node.clientHeight <= NEAR;
    s.places.set(s.key, node.scrollTop);
    if (s.stuck) setBelow(false);
  };
  const tabbed = !!tabs && tabs.length > 1 && !!tab && !!onTab;
  return (
    <>
      {(head || tabbed) && <div className="insp-top">{head}{tabbed && <FilterTabs tabs={tabs} tab={tab} onTab={onTab as (t: string) => void} panel={panel} />}</div>}
      <div className="insp-mid">
        <div className="insp-scroll scroll" ref={el} tabIndex={-1} data-scroll onScroll={scrolled} onPointerEnter={e => { if (e.pointerType === 'mouse') setOver(true); }} onPointerLeave={() => setOver(false)} id={panel} {...(tabbed ? { role: 'tabpanel', 'aria-labelledby': `${panel}-${tab}` } : {})}>
          <div className={wide ? 'insp-in wide' : 'insp-in'} ref={inner} key={key}><OverCtx.Provider value={over}>{children}</OverCtx.Provider></div>
        </div>
        {below && <button type="button" className="i-jump" onClick={() => { const n = el.current!; n.scrollTop = n.scrollHeight; s.stuck = true; setBelow(false); }}><Icon name="down" size={14} />New below</button>}
      </div>
      {foot}
    </>
  );
}

/* ------------------------------------------------------------ plain states */

export const Nothing = ({ children }: { children: ReactNode }) => <p className="i-nothing">{children}</p>;
export function Failed({ children, again, label = 'Try again' }: { children: ReactNode; again?: () => void; label?: string }) {
  return <div className="i-nothing" role="alert"><p>{children}</p>{again && <button type="button" className="btn" onClick={again}>{label}</button>}</div>;
}
/** Plain boxes at the size of what is coming. */
export function Boxes({ rows = 6, h = 34 }: { rows?: number; h?: number }) {
  return <div className="i-boxes" role="status" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <i key={i} style={{ height: `calc(${h}px * var(--u))` }} />)}</div>;
}
/** Waiting for a feed: boxes first, then plain words when it is the host that is missing or slow. */
export function Waiting({ rows, h }: { rows?: number; h?: number }) {
  const { host } = useNav(), online = useOnline(host), name = useDeck(d => d.hosts.find(x => x.id === host)?.name ?? host);
  const [slow, setSlow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSlow(true), 8000); return () => clearTimeout(t); }, []);
  if (slow && !online) return <Nothing>{name} is offline</Nothing>;
  return <><Boxes rows={rows} h={h} />{slow && <p className="i-quiet" role="status">Still waiting for {name}</p>}</>;
}
export function More({ children, onClick, busy }: { children: ReactNode; onClick: () => void; busy?: boolean }) {
  return <button type="button" className="i-more" data-row disabled={busy} onClick={onClick}>{children}</button>;
}
export function Section({ title, right, children, id }: { title: ReactNode; right?: ReactNode; children?: ReactNode; id?: string }) {
  return <section className="i-isec" id={id}><h3><span>{title}</span>{right}</h3>{children}</section>;
}
/** A filter says what it shows and clears itself. */
export function FilterBar({ children, clear }: { children: ReactNode; clear: () => void }) {
  return <div className="i-fbar" role="status"><span>{children}</span><button type="button" className="i-minib" onClick={clear}>Show all</button></div>;
}

/* ------------------------------------------------------------------- words */

export function ModelTag({ m }: { m: ModelRef | undefined }) {
  return m ? <span className="i-mtag">{m.label}</span> : null;
}
export function agentWords(a: AgentSummary, now: number): string {
  const len = a.startedAt ? brief((a.status === 'running' ? now : a.endedAt ?? a.updatedAt ?? now) - a.startedAt) : '';
  const state = { queued: 'Not started', running: 'Running', done: 'Finished after', failed: 'Failed after', stopped: 'Stopped after' }[a.status];
  const bare = { queued: 'Not started', running: 'Running', done: 'Finished', failed: 'Failed', stopped: 'Stopped' }[a.status];
  const bits = [len && a.status !== 'queued' ? `${state} ${len}` : bare];
  if (a.toolCalls) bits.push(`${a.toolCalls.toLocaleString('en-US')} ${a.toolCalls === 1 ? 'step' : 'steps'}`);
  if (a.tokens) bits.push(`${tokens(a.tokens)} tokens`);
  return bits.join(', ');
}

/* -------------------------------------------------------------------- rows */

export interface RowProps {
  mark?: Glyph; markTitle?: string; icon?: ReactNode; name: ReactNode; line?: ReactNode; time?: ReactNode; bad?: boolean; mono?: boolean;
  thumb?: MediaRef; thumbs?: readonly MediaRef[]; host: string; items?: readonly MediaRef[]; onOpen: () => void; title?: string;
}
/** A row that opens something. The thumbnail in it opens itself. */
export const OpenRow = memo(function OpenRow({ mark, markTitle, icon, name, line, time, bad, mono, thumb, thumbs, host, items, onOpen, title }: RowProps) {
  const pics = thumbs ?? (thumb ? [thumb] : []);
  return (
    <div className="i-ir">
      <button type="button" className={line === undefined || line === '' ? 'ir-b solo' : 'ir-b'} data-row onClick={onOpen} title={title}>
        {mark ? <StateIcon state={mark} title={markTitle} /> : icon}
        <span className={`ir-n ${mono ? 'mono' : ''}`}>{name}</span>
        {line !== undefined && line !== '' && <span className={`ir-l ${bad ? 'bad' : ''}`}>{line}</span>}
      </button>
      {pics.length > 0 && <span className="ir-t">{pics.map(m => <Thumb key={m.id} host={host} media={m} items={items ?? pics} index={(items ?? pics).indexOf(m)} size="line" />)}</span>}
      <span className="ir-d num">{time}</span>
      <span className="ir-g" aria-hidden="true"><Icon name="chev" size={13} /></span>
    </div>
  );
});

/** Labeled facts. */
export function Facts({ rows }: { rows: (readonly [string, ReactNode] | null)[] }) {
  return <dl className="i-facts">{rows.map(r => r && <div key={r[0]}><dt>{r[0]}</dt><dd>{r[1]}</dd></div>)}</dl>;
}

/** Text that stops after some lines until you ask for the rest. */
export function Clamp({ text, lines, className }: { text: string; lines: number; className?: string }) {
  const el = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false), [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const n = el.current!;
    const look = () => { if (!open) setCut(n.scrollHeight > n.clientHeight + 2); };
    look();
    const ro = new ResizeObserver(look);
    ro.observe(n);
    return () => ro.disconnect();
  }, [text, lines, open]);
  return (
    <div className={`i-clamp ${className ?? ''}`}>
      <div ref={el} className={open ? 'i-clamp-t' : 'i-clamp-t shut'} style={open ? undefined : { WebkitLineClamp: lines }}>{text}</div>
      {(cut || open) && <button type="button" className="i-minib" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? 'Less' : 'More'}</button>}
    </div>
  );
}
