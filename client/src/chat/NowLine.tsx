// One line about now, floating over the 44 px kept free at the end of the chat. Idle shows nothing.

import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Item, SessionState } from '@shared/types.ts';
import { api } from '../lib/api.ts';
import { dur } from '../lib/format.ts';
import type { Target } from '../lib/inspect.ts';
import { useDeck } from '../lib/store.ts';
import type { ToolItem } from '../lib/transcript.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { useChat } from './ctx.ts';

/** The call that is running now: the newest one of this turn, a plain call before an agent. */
export function runningCall(items: readonly Item[]): ToolItem | undefined {
  let agent: ToolItem | undefined;
  for (let i = items.length - 1, n = 0; i >= 0 && n < 120; i--, n++) {
    const it = items[i]!;
    if (it.k === 'user') break;
    if (it.k !== 'tool' || it.status !== 'running') continue;
    if (!it.agentId && !it.workflowId && it.tool !== 'Agent' && it.tool !== 'Task' && it.tool !== 'Workflow') return it;
    agent ??= it;
  }
  return agent;
}

/** One Esc, then nothing more until Claude is idle or five seconds have passed. */
export function useStop(host: string, sid: string, state: SessionState): { stopping: boolean; stop: () => void } {
  const [stopping, set] = useState(false);
  useEffect(() => { if (state !== 'working') set(false); }, [state]);
  useEffect(() => { if (!stopping) return; const t = setTimeout(() => set(false), 5000); return () => clearTimeout(t); }, [stopping]);
  const busy = useRef(false);
  busy.current = stopping || state !== 'working';
  const stop = useCallback(() => {
    if (busy.current) return;
    busy.current = true;
    set(true);
    const say = (text: string) => { set(false); useDeck.getState().notify({ tone: 'bad', text }); };
    api.interrupt(host, sid).then(r => { if (!r.ok) say(r.message ?? 'Couldn’t stop Claude'); }, e => say((e as Error).message));
  }, [host, sid]);
  return { stopping, stop };
}

function Elapsed({ since }: { since: number }) {
  const [now, set] = useState(() => Date.now());
  useEffect(() => { set(Date.now()); const t = setInterval(() => { if (document.visibilityState === 'visible') set(Date.now()); }, 1000); return () => clearInterval(t); }, [since]);
  return <span className="cx-now-time num" aria-hidden="true">{dur(Math.max(0, now - since))}</span>;
}

export interface NowProps {
  state: SessionState;
  waits?: { text: string; to: Target; since?: number }; // Claude has finished, what it started has not
  call?: ToolItem;
  since: number; // when the latest thing was recorded: thinking counts from there
  lost: boolean; // its server cannot be reached, so nobody knows what it does now
  waiting: boolean; // Claude waits for an answer
  cardSeen: boolean; // and the card is on screen
  menu: boolean; // Claude shows something we do not know
  canStop: boolean;
  stopping: boolean;
  onStop: () => void;
  onAnswer: () => void;
  away: boolean; // scrolled up
  fresh: boolean; // something arrived below since
  onEnd: () => void;
  slot?: (el: HTMLElement | null) => void; // where there is room: what is in flight comes in here
}

export const NowLine = memo(function NowLine({ state, waits, call, since, lost, waiting, cardSeen, menu, canStop, stopping, onStop, onAnswer, away, fresh, onEnd, slot }: NowProps) {
  const { open, terminal } = useChat();
  const stop = canStop ? <button type="button" className="cx-stop" disabled={stopping} onClick={onStop}>{stopping ? 'Stopping' : 'Stop'}</button> : null;
  let icon: ReactNode = null, what: ReactNode = null, after: ReactNode = null, says = '';
  if (waiting) {
    says = 'Claude needs your answer';
    if (!cardSeen) { says = 'Waiting for you'; icon = <StateIcon state="needs" />; what = <span className="cx-now-what"><b className="ellipsis need">Waiting for you</b></span>; after = <button type="button" className="cx-stop ans" onClick={onAnswer}>Answer</button>; }
  } else if (menu) {
    says = 'Claude is showing a menu';
    icon = <StateIcon state="needs" />; what = <span className="cx-now-what"><b className="ellipsis need">Claude is showing a menu</b></span>; after = <button type="button" className="cx-stop" onClick={terminal}>Open terminal</button>;
  } else if (state === 'working' && lost) {
    icon = <StateIcon state="idle" title="Offline" />; what = <span className="cx-now-what"><span className="ellipsis">Last seen working</span></span>;
  } else if (waits) {
    icon = <StateIcon state="working" />; what = <button type="button" className="cx-now-what" data-open onClick={() => open(waits.to)}><span className="ellipsis">{waits.text}</span><Icon name="chev" size={14} /></button>; after = waits.since !== undefined && <Elapsed since={waits.since} />;
  } else if (state === 'working' && call) {
    const bash = call.tool === 'Bash', to = () => open(call.agentId ? { k: 'agent', agentId: call.agentId } : call.workflowId ? { k: 'workflow', workflowId: call.workflowId } : { k: 'step', id: call.id });
    icon = <StateIcon state="working" />; after = <><Elapsed since={call.ts} />{stop}</>;
    what = <button type="button" className="cx-now-what" data-open onClick={to}>{bash ? <code className="ellipsis">{call.arg.split('\n')[0] ?? ''}</code> : <span className="ellipsis">{call.title || call.arg}</span>}<Icon name="chev" size={14} /></button>;
  } else if (state === 'working') {
    icon = <StateIcon state="working" />; what = <span className="cx-now-what"><span className="ellipsis">Thinking</span></span>; after = <><Elapsed since={since} />{stop}</>;
  }
  return (
    <div className={`cx-now${what ? ' on' : ''}${away ? ' away' : ''}`}>
      {(what || away || slot) && (
        <div className="cx-now-in">
          {icon}
          {what ?? <span className="cx-now-what" />}
          {slot && <span className="cx-now-slot" ref={slot} />}
          {after}
          {away && <button type="button" className={`cx-jump${fresh ? ' fresh' : ''}`} onClick={onEnd} aria-label={fresh ? 'New below' : 'Go to the end'} title={fresh ? undefined : 'Go to the end'}><Icon name="down" size={15} />{fresh && <span>New below</span>}</button>}
        </div>
      )}
      <span className="sr" role="status">{says}</span>
    </div>
  );
});
