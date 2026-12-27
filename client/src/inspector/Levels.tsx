// The trail on screen: its top level, the ones under it kept as they were, and the header that names them.

import { Component, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { encodeTarget, idOf, opener, type InspectTab, type Target } from '../lib/inspect.ts';
import * as L from '../lib/layout.ts';
import { roomIn, useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { openMenuFor, type MenuItem } from '../ui/Menu.tsx';
import { AgentsView, AgentView } from './Agents.tsx';
import { ChangesView } from './Changes.tsx';
import { useSession } from './data.ts';
import { FilesView, FileView } from './Files.tsx';
import { ImagesView } from './Images.tsx';
import { ModelView } from './Model.tsx';
import { fallbackTitle, LevelCtx, NavCtx, type LevelInfo, type Nav } from './nav.ts';
import { CommandView, PromptView } from './Other.tsx';
import { Failed } from './parts.tsx';
import { SessionView } from './Session.tsx';
import { StepsView, StepView } from './Steps.tsx';
import { TurnView } from './Turns.tsx';
import { WorkflowView } from './Workflow.tsx';
import '../styles/inspector.css';

export function View({ target: t }: { target: Target }) {
  switch (t.k) {
    case 'session': return <SessionView tab={t.tab} />;
    case 'turn': return <TurnView id={t.id} tab={t.tab} />;
    case 'steps': return t.ids.length === 1 ? <StepView id={t.ids[0]!} agentId={t.agentId} /> : <StepsView ids={t.ids} agentId={t.agentId} />; // a list of one would only be in the way
    case 'step': return <StepView id={t.id} agentId={t.agentId} />;
    case 'command': return <CommandView id={t.id} agentId={t.agentId} />;
    case 'agent': return <AgentView agentId={t.agentId} tab={t.tab} />;
    case 'agents': return <AgentsView ids={t.ids} filter={t.filter} />;
    case 'workflow': return <WorkflowView workflowId={t.workflowId} tab={t.tab} phase={t.phase} filter={t.filter} />;
    case 'changes': return <ChangesView agentId={t.agentId} workflowId={t.workflowId} />;
    case 'file': return <FileView path={t.path} tab={t.tab} />;
    case 'images': return <ImagesView agentId={t.agentId} workflowId={t.workflowId} />;
    case 'files': return <FilesView path={t.path} />;
    case 'model': return <ModelView />;
    case 'prompt': return <PromptView />;
  }
}

/** A view that cannot be drawn says so, and the trail around it still works. */
class Guard extends Component<{ children: ReactNode }, { bad: boolean }> {
  override state = { bad: false };
  static getDerivedStateFromError() { return { bad: true }; }
  override render() { return this.state.bad ? <div className="insp-scroll" data-scroll tabIndex={-1}><Failed again={() => this.setState({ bad: false })}>This could not be shown</Failed></div> : this.props.children; }
}

/* ------------------------------------------------------------------ levels */

export interface Ops { deeper(t: Target): void; replace(t: Target): void; toChat: Nav['toChat'] }
const KEEP = 4; // levels that stay mounted, so Back shows exactly what you left

const Level = memo(function Level({ t, k, at, active, parent, host, sid, leafId, ops, onInfo }: { t: Target; k: string; at: number; active: boolean; parent?: Target; host: string; sid: string; leafId: string; ops: Ops; onInfo: (k: string, i: LevelInfo) => void }) {
  const nav = useMemo<Nav>(() => ({ host, sid, leafId, active, parent, deeper: ops.deeper, replace: ops.replace, toChat: ops.toChat }), [host, sid, leafId, active, parent, ops]);
  const report = useCallback((i: LevelInfo) => onInfo(k, i), [onInfo, k]);
  return (
    <div className="insp-level" data-level={at} data-active={active || undefined} inert={!active} onFocusCapture={e => { lastFocus.set(e.currentTarget, e.target as HTMLElement); }}>
      <NavCtx.Provider value={nav}><LevelCtx.Provider value={report}><Guard><View target={t} /></Guard></LevelCtx.Provider></NavCtx.Provider>
    </div>
  );
});
const lastFocus = new WeakMap<Element, HTMLElement>();

export interface TrailState { keys: string[]; infos: Record<string, LevelInfo>; onInfo: (k: string, i: LevelInfo) => void }
export function useTrail(trail: readonly Target[]): TrailState {
  const keys = useMemo(() => trail.map((t, i) => `${i} ${idOf(t)}`), [trail]);
  const [infos, set] = useState<Record<string, LevelInfo>>({});
  const onInfo = useCallback((k: string, i: LevelInfo) => set(old => (old[k] && JSON.stringify(old[k]) === JSON.stringify(i) ? old : { ...old, [k]: { ...i, title: i.title ?? old[k]?.title } })), []);
  return { keys, infos, onInfo };
}

const STILL: typeof opener = { el: null, n: 0 };
export function Levels({ trail, state, host, sid, leafId, ops, floating }: { trail: readonly Target[]; state: TrailState; host: string; sid: string; leafId: string; ops: Ops; floating?: boolean }) {
  const root = useRef<HTMLDivElement>(null), { keys, onInfo } = state;
  useFocus(root, keys, floating ? opener : STILL);
  const from = Math.max(0, trail.length - KEEP);
  return (
    <div className="insp-levels" ref={root}>
      {trail.slice(from).map((t, j) => { const i = from + j; return <Level key={keys[i]} k={keys[i]!} t={t} at={i} active={i === trail.length - 1} parent={trail[i - 1]} host={host} sid={sid} leafId={leafId} ops={ops} onInfo={onInfo} />; })}
    </div>
  );
}

/** Focus follows the trail: into what opened, back to the row you came from. It never leaves a field you are typing in elsewhere. */
function useFocus(root: RefObject<HTMLDivElement | null>, keys: readonly string[], how: typeof opener): void {
  const was = useRef<{ len: number; key: string; n: number } | null>(null);
  useLayoutEffect(() => {
    const key = keys.at(-1) ?? '', old = was.current, n = how.n;
    was.current = { len: keys.length, key, n };
    const opened = old ? n !== old.n : how.el !== null;
    if (old && old.key === key && !opened) return;
    const el = document.activeElement, box = root.current?.closest('[data-inspector]');
    const mine = !el || el === document.body || !!box?.contains(el);
    if (!opened && (!old || !mine)) return;
    if (old && el?.closest('[data-sib]') && old.len === keys.length) return; // stepping through siblings with the arrows
    const level = root.current?.querySelector<HTMLElement>(`[data-level="${keys.length - 1}"]`);
    const back = level && old && keys.length < old.len ? lastFocus.get(level) : undefined;
    const to = back?.isConnected ? back : level?.querySelector<HTMLElement>('[data-scroll]');
    to?.focus({ preventScroll: true });
  }, [root, keys, how, how.n]);
}

/** The rows of the level on screen, for arrow keys. False when there are none, so the keys scroll instead. */
export function moveRow(box: HTMLElement | null, by: 1 | -1): boolean {
  const level = box?.querySelector<HTMLElement>('[data-active]'), scroller = level?.querySelector<HTMLElement>('[data-scroll]');
  if (!level || !scroller) return false;
  const rows = [...scroller.querySelectorAll<HTMLElement>('[data-row]:not(:disabled)')].filter(r => r.offsetParent !== null);
  if (!rows.length) return false;
  let i = rows.indexOf(document.activeElement as HTMLElement);
  if (i < 0) {
    const b = scroller.getBoundingClientRect(), first = rows.findIndex(r => r.getBoundingClientRect().top >= b.top - 1);
    i = first < 0 ? rows.length - 1 : by > 0 ? first : Math.max(0, first - 1);
  } else i = Math.min(rows.length - 1, Math.max(0, i + by));
  rows[i]!.focus({ preventScroll: true });
  rows[i]!.scrollIntoView({ block: 'nearest' });
  return true;
}

/* ------------------------------------------------------------------ header */

const titleOf = (t: Target, i: LevelInfo | undefined): string => i?.title || fallbackTitle(t);

/** First and last two; the rest behind `…`. In a narrow panel only the last, and everything else behind `…`. */
export function Crumbs({ trail, state, host, sid, to, home }: { trail: readonly Target[]; state: TrailState; host: string; sid: string; to: (i: number) => void; home: () => void }) {
  const session = useSession(host, sid);
  const all = [
    ...(trail[0]?.k === 'session' ? [] : [{ title: session?.name ?? 'Session', go: home, key: 'home' }]),
    ...trail.map((t, i) => ({ title: titleOf(t, state.infos[state.keys[i]!]), go: () => to(i), key: state.keys[i]! })),
  ];
  const last = all.length - 1, folded = all.length > 3;
  const hidden = (narrow: boolean): MenuItem[] => all.slice(0, last).filter((_, i) => narrow || (i > 0 && i < last - 1)).map(c => ({ label: c.title, run: c.go }));
  const dots = (cls: string, narrow: boolean) => hidden(narrow).length > 0 && <li key={cls} className={cls}><button type="button" className="i-crumb dots" aria-haspopup="menu" aria-label="More levels" onClick={e => openMenuFor(e.currentTarget, hidden(narrow))}>…</button></li>;
  return (
    <nav className="i-crumbs" aria-label="Trail">
      <ol>
        {dots('i-c-narrow', true)}
        {all.map((c, i) => {
          if (i === last) return <li key={c.key} className={i ? 'i-c-last' : 'i-c-last first'}><span className="i-crumb here ellipsis" aria-current="page" title={c.title}>{c.title}</span></li>;
          if (folded && i > 0 && i < last - 1) return i === 1 ? dots('i-c-wide', false) : null;
          return <li key={c.key} className={i ? 'i-c-wide' : 'i-c-wide first'}><button type="button" className="i-crumb ellipsis" title={c.title} onClick={c.go}>{c.title}</button></li>;
        })}
      </ol>
    </nav>
  );
}

export function Siblings({ info, go }: { info: LevelInfo | undefined; go: (t: Target) => void }) {
  if (!info?.prev && !info?.next) return null;
  return (
    <span className="i-sibs" data-sib>
      <button type="button" className="ib" disabled={!info.prev} aria-label="Previous" title="Previous (p)" onClick={() => info.prev && go(info.prev)}><Icon name="up" size={16} /></button>
      <button type="button" className="ib" disabled={!info.next} aria-label="Next" title="Next (n)" onClick={() => info.next && go(info.next)}><Icon name="down" size={16} /></button>
    </span>
  );
}

/* ----------------------------------------------------------- open as pane */

export function paneContent(host: string, sid: string, t: Target): L.Content {
  return t.k === 'file' && t.tab === 'file' ? { type: 'file', host, path: t.path } : { type: 'inspect', host, sid, ref: encodeTarget(t) };
}
export function hasRoom(): boolean {
  const s = useDeck.getState(), n = s.layout();
  return L.leaves(n).some(l => !l.content) || !!roomIn(s, 'row');
}
/** Into an empty pane, else beside. Never in place of something that is open. */
export function openPane(c: L.Content): void {
  const s = useDeck.getState(), empty = L.leaves(s.layout()).find(l => !l.content);
  if (L.findContent(s.layout(), c)) { s.open(c); return; }
  if (empty) { s.setContent(empty.id, c); s.focusLeaf(empty.id); return; }
  if (!hasRoom()) { s.notify({ tone: 'info', text: 'No room for another pane' }); return; }
  s.open(c, 'beside');
}

export const useEvent = <A extends unknown[], R>(fn: (...a: A) => R): ((...a: A) => R) => {
  const r = useRef(fn);
  useLayoutEffect(() => { r.current = fn; });
  return useCallback((...a: A) => r.current(...a), []);
};
/** Runs when something a person did makes a value change, not on mount. */
export function useChange<T>(value: T, fn: (now: T, was: T) => void): void {
  const was = useRef(value), run = useEvent(fn);
  useEffect(() => { if (was.current !== value) { const old = was.current; was.current = value; run(value, old); } }, [value, run]);
}

/** Keys that go to a tab. */
export const TAB_KEYS: Record<string, InspectTab> = { a: 'agents', c: 'changes', m: 'images', t: 'turns' };
/** The same thing at another tab, when it has that tab. */
export function tabTarget(t: Target, tab: InspectTab): Target | null {
  switch (t.k) {
    case 'session': return { ...t, tab };
    case 'agent': case 'turn': return tab === 'turns' ? null : { ...t, tab };
    case 'workflow': return tab === 'turns' ? null : { k: 'workflow', workflowId: t.workflowId, tab };
    default: return null;
  }
}
