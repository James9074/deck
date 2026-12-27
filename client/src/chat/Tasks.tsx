// One line above the message box: what is in flight. A press opens it under that line. In a wide pane it is part of the line about now
// (NowLine), and only what is opened takes room of its own. Claude's to-do list is a tab of the panel (inspector/Todo.tsx).

import { memo, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import type { SessionSummary } from '@shared/types.ts';
import { useAgents } from '../lib/feeds.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { flightLine, flightOf, type Flight } from './flight.ts';
import { foldCommands, InFlight } from './InFlight.tsx';
import './tasks.css';

/* Each session has its own: what is opened in one pane changes nothing in the pane beside it. */
const KEY = 'deck.lists.v1', KEEP = 60;
type Which = '' | 'flight';
const useOpen = create<{ of: Record<string, Which> }>(() => { try { const x: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}'); return { of: x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter((e): e is [string, Which] => e[1] === 'flight')) : {} }; } catch { return { of: {} }; /* private window */ } });
export const setOpen = (key: string, open: Which): void => {
  if (open !== 'flight') foldCommands(key);
  const { [key]: _, ...rest } = useOpen.getState().of, of: Record<string, Which> = open ? Object.fromEntries([...Object.entries(rest).slice(1 - KEEP), [key, open]]) : rest;
  useOpen.setState({ of }); try { localStorage.setItem(KEY, JSON.stringify(of)); } catch { /* the same */ }
};

/** The caret stays in the message box, which would become lower under the finger. */
const hold = (e: MouseEvent): void => e.preventDefault();

const COME_MS = 1200, GO_MS = 2500, NOTHING: Flight = { flows: [], agents: [], commands: [] };
/** What is in flight. What lasts a second does not show, and an open list stays until it is closed. */
function useFlight(host: string, sid: string, open: boolean): Flight | null {
  const f = useAgents(host, sid), now = useMemo(() => flightOf(f), [f.agents, f.workflows, f.commands]); // eslint-disable-line react-hooks/exhaustive-deps
  const [shown, set] = useState<Flight | null>(null), first = useRef(true), latest = useRef(now), here = !!now, there = !!shown && shown !== NOTHING;
  latest.current = now;
  useEffect(() => {
    if (!f.loaded) return;
    if (first.current) { first.current = false; set(latest.current); return; }
    if (here === there) return;
    const t = setTimeout(() => set(latest.current ?? (open ? NOTHING : null)), here ? COME_MS : GO_MS);
    return () => clearTimeout(t);
  }, [f.loaded, here, there]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (now && there) set(now); }, [now]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!open) set(x => (x === NOTHING ? null : x)); }, [open]);
  return shown;
}

const SPIN = 6; // as many turn in the header as there are at work, up to these
export const Strip = memo(function Strip({ session, agent, slot }: { session: SessionSummary; agent?: boolean /* under the conversation of one of its agents: what runs, folded until it is wanted there */; slot?: HTMLElement | null /* in the line about now */ }) {
  const key = `${session.host}/${session.sid}${agent ? ' agent' : ''}`, want = useOpen(s => s.of[key] ?? ''), id = useId(), flight = useFlight(session.host, session.sid, want === 'flight');
  const open = want === 'flight' && !!flight;
  if (!flight) return null;
  const l = flightLine(flight), some = flight !== NOTHING;
  const bar = (
    <div className={`tl-bar${slot ? ' tl-now' : ''}`}>
      <button type="button" className="tl-b tl-fl" aria-expanded={open} onMouseDown={hold} aria-controls={open ? id : undefined} aria-label={some ? `In flight: ${[l.label + l.tail, ...l.rest].join(', ')}` : 'Nothing in flight'} title={open ? 'Hide what is in flight' : 'Show what is in flight'} onClick={() => setOpen(key, open ? '' : 'flight')}>
        <Icon name={open ? 'down' : 'chev'} size={13} /><StateIcon state={some ? 'working' : 'done'} title="" />
        <b className="num">{some ? <>{l.label}{l.tail && <span>{l.tail}</span>}</> : 'Done'}</b><span className="ellipsis num">{some && l.rest.join(', ')}</span>
        {!slot && l.active > 1 && <span className="tl-spin" aria-hidden="true">{Array.from({ length: Math.min(SPIN, l.active) }, (_, i) => <StateIcon key={i} state="working" title="" />)}</span>}
      </button>
    </div>
  );
  return (<>
    {slot && createPortal(bar, slot) /* at the same place whether a list is open or not: the button that was pressed keeps the focus */}
    {(open || !slot) && <div className="tl">
      <div className={`tl-in${open ? ' open' : ''}`}>
        {!slot && bar}
        {open && <div id={id} className="tl-list tl-fly scroll" role="region" aria-label="In flight" tabIndex={0}>{some ? <InFlight f={flight} list={key} /> : <p className="tl-wait" role="status">All of it has ended</p>}</div>}
      </div>
    </div>}
  </>);
});
