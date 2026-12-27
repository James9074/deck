// What one session has used, in its panel.

import { useEffect, useState } from 'react';
import type { SessionSummary, SessionTokens, TokenSum } from '@shared/types.ts';
import { api } from '../lib/api.ts';
import { tokens } from '../lib/format.ts';
import { Head, Sums, fresh, price } from './sums.tsx';
import '../styles/usage.css';

export function useSessionTokens(host: string, s: Pick<SessionSummary, 'sid' | 'state' | 'updatedAt'>): SessionTokens | 'failed' | undefined {
  const [t, set] = useState<SessionTokens | 'failed'>();
  const working = s.state === 'working', beat = working ? '' : String(s.updatedAt);
  useEffect(() => {
    let on = true;
    const ask = (): void => { void api.sessionTokens(host, s.sid).then(r => { if (on) set(r); }, () => { if (on) set(x => x ?? 'failed'); }); };
    ask();
    const i = working ? setInterval(() => { if (document.visibilityState === 'visible') ask(); }, 15_000) : undefined;
    return () => { on = false; clearInterval(i); };
  }, [host, s.sid, working, beat]);
  return t;
}

export function SessionUsage({ host, session }: { host: string; session: SessionSummary }) {
  const t = useSessionTokens(host, session);
  if (t === 'failed') return <p className="us-none">This server doesn’t count tokens yet. It needs an update.</p>;
  if (!t) return <p className="us-none" role="status">Counting</p>;
  const row = (label: string, s: TokenSum, key = label) => <div className="us-tr" role="row" key={key}><span className="us-nm ellipsis">{label}</span><Sums s={s} /></div>;
  const most = Math.max(1, ...t.days.map(d => fresh(d.sum) + d.sum.output));
  return (
    <>
      <div className="us-t" role="table" aria-label="Tokens">
        <Head of="Tokens" />
        {row('All', t.total)}
        {t.agentCount > 0 && row('Main thread', t.main)}
        {t.agentCount > 0 && row(`${t.agentCount} ${t.agentCount === 1 ? 'agent' : 'agents'}`, t.agents)}
        {t.models.length > 1 && t.models.map(m => row(m.model.label, m.sum, m.model.id))}
      </div>
      {t.days.length > 1 && (
        <div className="us-days" role="img" aria-label={`Tokens per day: ${t.days.slice(0, 14).map(d => `${d.day} ${tokens(fresh(d.sum) + d.sum.output)}`).join(', ')}`}>
          {[...t.days].slice(0, 14).reverse().map(d => <span key={d.day} title={`${new Date(`${d.day}T12:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}: ${tokens(fresh(d.sum))} new in, ${tokens(d.sum.output)} out${d.sum.usd === undefined ? '' : `, ${price(d.sum)} at API prices`}`}><i style={{ height: `${Math.max(3, ((fresh(d.sum) + d.sum.output) / most) * 100)}%` }} /><small className="num">{Number(d.day.slice(8))}</small></span>)}
        </div>
      )}
    </>
  );
}
