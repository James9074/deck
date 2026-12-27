// How full the context is, in the header of a chat: a small ring, the percentage, and a menu behind it.

import { memo, useEffect, useRef, useState, type FormEvent } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { touchFirst } from '../composer/edit.ts';
import { useOnline } from '../composer/hooks.ts';
import { isWaiting, kindOf } from '../composer/model.ts';
import { Pop } from '../composer/Pop.tsx';
import { keyOf } from '../lib/drafts.ts';
import { pct, tokens } from '../lib/format.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { cantCompact, compact, contextTone, forget, look, sizeOf, underWay, useCompacting } from './context.ts';
import './context.css';

const R = 6, ROUND = 2 * Math.PI * R;

export const ContextRing = memo(function ContextRing({ session: s, onTokens }: { session: SessionSummary; onTokens: () => void }) {
  const [at, setAt] = useState<HTMLElement | null>(null), c = useCompacting(x => x.by[keyOf(s.host, s.sid)]), busy = underWay(c);
  useEffect(() => { if (!busy) return; look(s); const t = setInterval(() => look(s), 1000); return () => clearInterval(t); }, [busy, s]);
  const used = s.contextPct;
  if (used === undefined) return null;
  const size = sizeOf(s, used);
  const tip = busy ? 'Compacting. Click for more' : `Context ${pct(used)} full${s.contextTokens !== undefined ? `: ${tokens(s.contextTokens)}${size ? ` of ${size.about ? 'about ' : ''}${tokens(size.size)}` : ''} tokens` : ''}. Click to ${cantCompact(s, { online: true, waiting: false, hostName: '' }) === undefined ? 'see more' : 'compact it or see more'}`;
  return (
    <>
      <button type="button" className={`cr-b num ${contextTone(used)}`} data-nodrag aria-haspopup="dialog" aria-expanded={!!at} aria-label={`Context ${pct(used)} full${busy ? ', compacting' : ''}`} title={at ? undefined : tip} onClick={e => { const el = e.currentTarget; setAt(o => (o ? null : el)); }}>
        {busy ? <StateIcon state="working" title="Compacting" /> : (
          <svg viewBox="0 0 16 16" fill="none" strokeWidth="2.6" aria-hidden="true"><circle cx="8" cy="8" r={R} className="cr-o" /><circle cx="8" cy="8" r={R} className="cr-u" strokeDasharray={`${(Math.min(100, Math.max(0, used)) / 100) * ROUND} ${ROUND}`} transform="rotate(-90 8 8)" /></svg>
        )}
        <span>{pct(used)}</span>
      </button>
      {at && <Pop anchor={at} kind="dialog" side="below" align="end" label="Context" className="cr-pop" onClose={() => setAt(null)}><Body s={s} onTokens={() => { setAt(null); onTokens(); }} /></Pop>}
    </>
  );
});

function Body({ s, onTokens }: { s: SessionSummary; onTokens: () => void }) {
  const c = useCompacting(x => x.by[keyOf(s.host, s.sid)]), { online } = useOnline(s.host), name = useDeck(d => hostOf(d, s.host)?.name ?? s.host);
  const [asking, setAsking] = useState(false), keep = useRef<HTMLInputElement>(null);
  const used = s.contextPct ?? 0, size = sizeOf(s, used), busy = underWay(c);
  const why = cantCompact(s, { online, waiting: isWaiting(s, null), hostName: name });
  useEffect(() => { // what came of it was read when the menu closes
    const at = { host: s.host, sid: s.sid };
    return () => { const x = useCompacting.getState().by[keyOf(at.host, at.sid)]; if (x && !underWay(x)) forget(at); };
  }, [s.host, s.sid]);
  const go = (e: FormEvent) => { e.preventDefault(); setAsking(false); void compact(s, keep.current?.value ?? ''); };
  const working = s.state === 'working' && kindOf(s) === 'live';
  return (
    <>
      <div className="pop-h"><span>Context</span><small className="num">{pct(used)} full</small></div>
      <span className={`cr-bar ${contextTone(used)}`} role="meter" aria-label="Context" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.min(100, used)}%` }} /></span>
      {s.contextTokens !== undefined && <p className="pop-why num cr-n">{s.contextTokens.toLocaleString('en-US')}{size ? ` of ${size.about ? 'about ' : ''}${size.size.toLocaleString('en-US')}` : ''} tokens</p>}
      <div className="cr-says" role="status">
        {c?.phase === 'sending' && <p><StateIcon state="working" />Asking Claude to compact</p>}
        {c?.phase === 'waiting' && <p><StateIcon state="working" />Waiting for the current step. Then it compacts</p>}
        {c?.phase === 'running' && <p><StateIcon state="working" />Compacting. This can take a minute</p>}
        {c?.phase === 'done' && <p className="num"><StateIcon state="done" />Compacted{c.from !== undefined ? `, from ${pct(c.from)} to ${pct(used)}` : ''}</p>}
        {c?.phase === 'failed' && <p className="bad">{c.error}</p>}
      </div>
      {why !== undefined && !busy && (asking ? (
        <form className="cr-ask" onSubmit={go}>
          <label><span>What must not get lost</span><input ref={keep} className="cr-in" maxLength={400} autoComplete="off" autoFocus={!touchFirst()} /></label>
          <p>Claude sums up the conversation and goes on from that. The chat here stays as it is.{working ? ' It waits for the current step.' : kindOf(s) === 'dark' ? ' This wakes the session.' : ''}</p>
          <div><button type="button" className="btn" onClick={() => setAsking(false)}>Cancel</button><button type="submit" className="btn pri" disabled={!!why}>Compact</button></div>
        </form>
      ) : (
        <>
          {why && <p className="pop-why">{why}</p>}
          <button type="button" className="pop-r" data-first disabled={!!why} onClick={() => void compact(s, '')}><b>Compact now</b><small>{working ? 'After the current step' : kindOf(s) === 'dark' ? 'Wakes the session' : 'Sums up the conversation'}</small></button>
          <button type="button" className="pop-r" disabled={!!why} onClick={() => setAsking(true)}><b>Compact and keep</b><small>Say what must not get lost</small></button>
        </>
      ))}
      {!asking && <button type="button" className="pop-r" onClick={onTokens}><b>Tokens</b><small>What this session has used</small><span className="pop-k"><Icon name="chev" size={14} /></span></button>}
    </>
  );
}
