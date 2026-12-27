// The week's limit at a glance, under the machine's own meters, and a small panel with all of them.

import { useEffect, useRef, useState } from 'react';
import type { UsageLimit, UsageLimits } from '@shared/types.ts';
import { openUsage } from '../app/overlays.ts';
import { isOnline } from '../app/TopBar.tsx';
import { useBack } from '../lib/back.ts';
import { time } from '../lib/format.ts';
import { useDeck } from '../lib/store.ts';
import { account, askAny, isUsed, meterOf, remembered, spending, useRouters, type Meter } from '../openrouter/router.ts';
import { Icon } from '../ui/Icon.tsx';
import '../styles/usage.css';
import { askOne, headline, isOld, newest, resets, tone, useLimits } from './limits.ts';

export function useAccount(): UsageLimits | undefined {
  const by = useLimits(s => s.by), hosts = useDeck(s => s.hosts);
  return newest(by, hosts.map(h => h.id));
}
export function LimitBar({ x, now }: { x: UsageLimit; now: number }) {
  return (
    <div className={`us-l ${tone(x.pct)}`}>
      <span className="us-n">{x.name}</span><span className="us-r num">{resets(x, now)}</span><b className="num">{x.pct}%</b>
      <span className="bar" role="meter" aria-label={x.name} aria-valuenow={x.pct} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${x.pct}%` }} /></span>
    </div>
  );
}

const SHOWN = 180_000, HIDDEN = 1_800_000;
/** OpenRouter beside the week, where it is wanted there. Kept fresh while somebody looks. */
function useMeter(): Meter | undefined {
  const pref = useDeck(s => s.prefs.router), by = useRouters(s => s.by), [last] = useState(() => remembered()), s = pref === 'never' ? undefined : account(by, last);
  const shown = useDeck(d => !!s && (pref === 'always' || isUsed(s, d.hosts.flatMap(h => h.sessions), Date.now()))), on = useDeck(d => d.hosts.filter(h => isOnline(h) && !h.gone).map(h => h.id).join());
  useEffect(() => {
    if (!on || pref === 'never') return;
    const look = (): void => { if (document.visibilityState === 'visible' && Date.now() - Math.max(0, ...Object.values(useRouters.getState().by).map(k => k.at)) > (shown ? SHOWN : HIDDEN)) void askAny(on.split(',')); };
    const t = setInterval(look, 30_000);
    document.addEventListener('visibilitychange', look);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', look); };
  }, [on, pref, shown]);
  return s && shown ? meterOf(s) : undefined;
}

/** Under CPU, RAM and Disk. */
export function UsageRow() {
  const limits = useAccount(), [open, setOpen] = useState(false), ref = useRef<HTMLDivElement>(null);
  useBack(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const out = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    addEventListener('pointerdown', out, true); addEventListener('keydown', key, true);
    return () => { removeEventListener('pointerdown', out, true); removeEventListener('keydown', key, true); };
  }, [open]);
  const hosts = useDeck(s => s.hosts), on = hosts.filter(isOnline).map(h => h.id).join();
  useEffect(() => { if (on) void askAny(on.split(',')); }, [on]); // so that the panel has it when it opens
  const or = useMeter(), x = limits && headline(limits);
  if (!x) return null;
  const old = isOld(limits, Date.now());
  return (
    <div className="us" ref={ref}>
      {open && <UsagePanel limits={limits} onClose={() => setOpen(false)} />}
      <button type="button" style={{ ['--p' as string]: `${x.pct}%`, ['--q' as string]: `${or?.pct ?? 0}%` }} className={`us-row meter num ${old ? 'old' : tone(x.pct)}${or ? ` or${or.tone ? ` or-${or.tone}` : ''}${or.pct === undefined ? ' nob' : ''}` : ''}`} aria-expanded={open} aria-label={`${x.name}, ${x.pct}% used${or ? `. ${or.tip}` : ''}`} title={`${x.name}. ${resets(x, Date.now())}${old ? `. Last read ${time(limits.at)}` : ''}${or ? `\n${or.tip}` : ''}`} onClick={() => setOpen(o => !o)}>
        <span className="us-w">Week</span><span className="bar us-w"><i style={{ width: `${x.pct}%` }} /></span><b>{x.pct}%</b>
        {or && <><i className="us-sep" />{or.pct !== undefined && <span className="bar us-ob"><i style={{ width: `${or.pct}%` }} /></span>}<span className="us-oa">{or.text}</span></>}
      </button>
    </div>
  );
}

function UsagePanel({ limits, onClose }: { limits: UsageLimits; onClose: () => void }) {
  const now = Date.now(), asking = useLimits(s => Object.values(s.asking).some(Boolean)), routers = useRouters(s => s.by), or = spending(routers);
  useEffect(() => { const on = useDeck.getState().hosts.filter(isOnline).map(h => h.id); void askOne(on, true); void askAny(on, true); }, []);
  return (
    <div className="us-pop" role="dialog" aria-label="Plan usage limits">
      <div className="us-h"><span>Plan usage limits</span><button type="button" className="us-all" onClick={() => { onClose(); openUsage(); }}>See all<Icon name="chev" size={12} /></button></div>
      <div className="us-acc">{limits.limits.map(x => <LimitBar key={x.id} x={x} now={now} />)}</div>
      {or && <div className="us-l us-or" title={or.tip}><span className="us-n">Weekly, OpenRouter</span><span className={`us-r num${or.bad ? ' bad' : ''}`}>{or.left}</span><b className="num">{or.week}</b></div>}
      <div className="us-f num">{asking ? 'Reading' : `Read ${time(limits.at)}`}{limits.error && !asking ? '. The last try failed' : ''}</div>
    </div>
  );
}

/** In the top bar while the sidebar is hidden. */
export function UsageChip() {
  const limits = useAccount(), x = limits && headline(limits);
  if (!x) return null;
  return <button type="button" className={`us-chip num ${isOld(limits, Date.now()) ? '' : tone(x.pct)}`} title={`${x.name}. ${resets(x, Date.now())}`} aria-label={`${x.name}, ${x.pct}% used`} onClick={() => openUsage()}><span className="us-dot" style={{ ['--p' as string]: `${x.pct}%` }} aria-hidden="true" />{x.pct}%</button>;
}
