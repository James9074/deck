// Everything about usage: the limits, which sessions use the most tokens, and Claude's own report.

import { useEffect, useMemo, useState } from 'react';
import type { TokenList, TokenSum } from '@shared/types.ts';
import { isOnline } from '../app/TopBar.tsx';
import { Dialog, Segments } from '../dialogs/Dialog.tsx';
import { goSession } from '../dialogs/go.ts';
import { api } from '../lib/api.ts';
import { time } from '../lib/format.ts';
import { useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import '../styles/usage.css';
import { askOne, hostName, useLimits } from './limits.ts';
import { Head, Sums, addSum, fresh } from './sums.tsx';
import { LimitBar, useAccount } from './UsageRow.tsx';

export type Row = { host: string; sid: string; name: string; listed: boolean; sum: TokenSum };
const used = (s: TokenSum): number => fresh(s) + s.output;
export const PAGE = 8; // rows: the window stays as high as it is, whatever there is
/** Most used first. Those that are not in the list any more are one line, until someone wants to see them. */
export function pageOf(rows: readonly Row[], o: { gone: boolean; page: number }): { rows: Row[]; from: number; of: number; pages: number; page: number; gone: { n: number; sum: TokenSum } } {
  const away = rows.filter(r => !r.name), shown = (o.gone ? [...rows] : rows.filter(r => r.name)).sort((a, b) => used(b.sum) - used(a.sum));
  const pages = Math.max(1, Math.ceil(shown.length / PAGE)), page = Math.max(0, Math.min(o.page, pages - 1)), sum: TokenSum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0 };
  for (const r of away) addSum(sum, r.sum);
  return { rows: shown.slice(page * PAGE, (page + 1) * PAGE), from: page * PAGE, of: shown.length, pages, page, gone: { n: away.length, sum } };
}

export function UsageView({ onClose }: { onClose: () => void }) {
  const hosts = useDeck(s => s.hosts), limits = useAccount(), [days, setDays] = useState('7'), [lists, setLists] = useState<Record<string, TokenList | 'failed'>>({});
  const [gone, setGone] = useState(false), [page, setPage] = useState(0);
  const online = hosts.filter(isOnline).map(h => h.id).join(' '), asking = useLimits(s => Object.values(s.asking).some(Boolean));
  useEffect(() => { void askOne(online.split(' ').filter(Boolean), true); }, [online]);
  useEffect(() => {
    let on = true;
    setLists({}); setPage(0);
    for (const id of online.split(' ').filter(Boolean)) void api.tokens(id, Number(days)).then(r => { if (on) setLists(l => ({ ...l, [id]: r })); }, () => { if (on) setLists(l => ({ ...l, [id]: 'failed' })); });
    return () => { on = false; };
  }, [online, days]);
  const rows = useMemo(() => Object.entries(lists).flatMap(([host, l]): Row[] => (l === 'failed' ? [] : l.sessions.map(s => ({ host, ...s })))), [lists]), at = useMemo(() => pageOf(rows, { gone, page }), [rows, gone, page]);
  const most = Math.max(1, ...rows.map(r => used(r.sum))), waiting = online.split(' ').filter(Boolean).some(id => !lists[id]), now = Date.now();
  return (
    <Dialog label="Usage" title="Usage" className="usage" onClose={onClose}>
      <div className="mb scroll" data-first tabIndex={-1}>
        <section className="us-sec">
          <h3>Plan limits</h3>
          {!limits && <p className="us-none">{asking ? 'Asking Claude Code' : 'Claude Code reports no limits here.'}</p>}
          {limits && <div className="us-acc">{limits.limits.map(x => <LimitBar key={x.id} x={x} now={now} />)}</div>}
          {limits && <p className="us-f num">{asking ? 'Reading' : `Read ${time(limits.at)}`}</p>}
        </section>
        <section className="us-sec">
          <div className="us-sh"><h3>Tokens by session</h3><Segments label="Time" value={days} options={[{ v: '1', label: 'Today' }, { v: '7', label: '7 days' }, { v: '30', label: '30 days' }]} onPick={setDays} /></div>
          <div className="us-t" role="table" aria-label="Tokens by session">
            <Head of="Session" />
            {at.rows.map(r => {
              const s = { '--p': `${(used(r.sum) / most) * 100}%` } as Record<string, string>;
              const cells = <><span className={`us-nm ellipsis${r.name ? '' : ' gone'}`}>{r.name || r.sid.slice(0, 8)}{hosts.length > 1 && <small>{hostName(hosts, r.host)}</small>}</span><Sums s={r.sum} /></>;
              return r.listed ? <button key={`${r.host}/${r.sid}`} type="button" className="us-tr" style={s} title={r.sid} onClick={() => goSession(r.host, r.sid)}>{cells}</button> : <div key={`${r.host}/${r.sid}`} className="us-tr" role="row" style={s} title={r.sid}>{cells}</div>;
            })}
            {at.pages > 1 && Array.from({ length: PAGE - at.rows.length }, (_, i) => <div key={i} className="us-tr us-void" aria-hidden="true"><span>&nbsp;</span></div>)}
            {!rows.length && <p className="us-none" role="status">{waiting ? 'Counting' : 'No tokens in this time.'}</p>}
            {at.gone.n > 0 && <button type="button" className="us-tr us-go" aria-pressed={gone} onClick={() => { setGone(!gone); setPage(0); }}><span className="us-nm ellipsis gone"><Icon name={gone ? 'check' : 'chev'} size={13} /><span className="ellipsis">{gone ? `Including ${at.gone.n} not in the list any more` : `${at.gone.n} not in the list any more`}</span></span><Sums s={at.gone.sum} /></button>}
          </div>
          {rows.length > 0 && (
            <div className="us-pg">
              <p className="us-none num" role="status">{waiting ? 'Still counting on another server' : at.pages > 1 ? `${at.from + 1} to ${at.from + at.rows.length} of ${at.of}` : ''}</p>
              {at.pages > 1 && <><button type="button" className="ib" aria-label="Page before" title="Page before" disabled={!at.page} onClick={() => setPage(at.page - 1)}><Icon name="back" /></button><button type="button" className="ib" aria-label="Next page" title="Next page" disabled={at.page >= at.pages - 1} onClick={() => setPage(at.page + 1)}><Icon name="chev" /></button></>}
            </div>
          )}
        </section>
        {limits?.report && <details className="us-rep"><summary>Claude’s own report</summary><pre>{limits.report}</pre></details>}
      </div>
    </Dialog>
  );
}
