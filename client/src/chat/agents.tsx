// Agents and workflows at rest: a card of at most four rows, and one line for a run of any size.

import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentSummary, MediaRef, WorkflowSummary } from '@shared/types.ts';
import { useDeck } from '../lib/store.ts';
import { isImage, runLine, type ToolItem } from '../lib/transcript.ts';
import { Icon, StateIcon, type Glyph } from '../ui/Icon.tsx';
import { Thumb } from '../ui/Thumb.tsx';
import { useChat } from './ctx.ts';
import { Picture } from './picture.tsx';

/** Agents and workflows of the session. A row keeps its identity while nothing it shows has changed. */
export interface Crew { loaded: boolean; more?: () => void /* what is older than the feed */; agent: ReadonlyMap<string, AgentSummary>; flow: ReadonlyMap<string, WorkflowSummary>; agents: readonly AgentSummary[] }
export const NO_CREW: Crew = { loaded: false, agent: new Map(), flow: new Map(), agents: [] };
export const CrewContext = createContext<Crew>(NO_CREW);

const sameAgent = (a: AgentSummary, b: AgentSummary): boolean =>
  a.status === b.status && a.line === b.line && a.label === b.label && a.error === b.error && a.latestMedia?.id === b.latestMedia?.id && a.latestMedia?.ts === b.latestMedia?.ts && a.startedAt === b.startedAt && a.workflowId === b.workflowId;

const CALM_MS = 500;
/** At most two changes a second, however often the agents report. */
export function useCrew(agents: readonly AgentSummary[], flows: readonly WorkflowSummary[], loaded: boolean, more?: () => void): Crew {
  const prev = useRef<ReadonlyMap<string, AgentSummary>>(NO_CREW.agent);
  const now = useMemo(() => {
    const kept = agents.map(a => { const o = prev.current.get(a.id); return o && sameAgent(o, a) ? o : a; });
    prev.current = new Map(kept.map(a => [a.id, a]));
    return { loaded, more, agent: prev.current, flow: new Map(flows.map(f => [f.id, f])), agents: kept };
  }, [agents, flows, loaded, more]);
  const [shown, set] = useState(now), last = useRef(0), latest = useRef(now), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  latest.current = now;
  useEffect(() => {
    if (shown === now || timer.current) return;
    timer.current = setTimeout(() => { timer.current = undefined; last.current = Date.now(); set(latest.current); }, Math.max(0, CALM_MS - (Date.now() - last.current)));
  }, [now, shown]);
  useEffect(() => () => { clearTimeout(timer.current); timer.current = undefined; }, []);
  return shown;
}

/** Something the chat tells about is not among what came last: what is older is asked for. */
function useMore(missing: boolean, crew: Crew): void { const { more } = crew; useEffect(() => { if (missing) more?.(); }, [missing, more]); }

const ROWS = 4;
const GLYPH: Record<AgentSummary['status'], Glyph> = { queued: 'queued', running: 'running', done: 'done', failed: 'failed', stopped: 'stopped' };
const newer = (a: MediaRef | undefined, b: MediaRef | undefined): MediaRef | undefined => (!a ? b : !b ? a : b.ts >= a.ts ? b : a);

interface Row { id: string; agentId?: string; itemId: string; name: string; status: AgentSummary['status']; line: string; bad: boolean; media?: MediaRef }
function rowOf(t: ToolItem, a: AgentSummary | undefined, loaded: boolean, older: boolean): Row {
  const status = a?.status ?? (!loaded && t.agentId ? 'queued' : t.status === 'running' || t.status === 'waiting' ? 'running' : t.status === 'error' ? 'failed' : t.status === 'interrupted' ? 'stopped' : t.background && !older ? 'running' : 'done');
  const bad = status === 'failed', error = a?.error ?? t.error;
  return { id: t.id, agentId: a?.id ?? t.agentId, itemId: t.id, name: a?.label || t.title || t.arg || 'Agent', status, line: (bad ? error : undefined) || a?.line || (bad ? '' : t.outputHead.split('\n')[0] ?? ''), bad, media: a?.latestMedia && isImage(a.latestMedia) ? a.latestMedia : undefined };
}

const AgentRow = memo(function AgentRow({ r }: { r: Row }) {
  const { host, open } = useChat(), pics = useDeck(s => s.prefs.images > 0);
  return (
    <div className="cx-ag">
      <button type="button" className="cx-line-main" data-open onClick={() => open(r.agentId ? { k: 'agent', agentId: r.agentId } : { k: 'step', id: r.itemId })}>
        <StateIcon state={GLYPH[r.status]} />
        <span className="cx-ag-name ellipsis">{r.name}</span>
        <span className={`cx-ag-line ellipsis num${r.bad ? ' bad' : ''}`}>{r.line || (r.status === 'stopped' ? 'Stopped before finishing' : '')}</span>
      </button>
      {r.media && pics && <span className="cx-thumbs"><Thumb host={host} media={r.media} size="line" /></span>}
      <Icon name="chev" size={14} />
    </div>
  );
}, (a, b) => a.r.id === b.r.id && a.r.agentId === b.r.agentId && a.r.name === b.r.name && a.r.status === b.r.status && a.r.line === b.r.line && a.r.media?.id === b.r.media?.id && a.r.media?.ts === b.r.media?.ts);

/** Agents started together, in start order. A failure below the fold is reached through its count. */
export const AgentCard = memo(function AgentCard({ steps }: { steps: ToolItem[] }) {
  const { open } = useChat(), crew = useContext(CrewContext);
  const rows = steps.map(t => rowOf(t, t.agentId ? crew.agent.get(t.agentId) : undefined, crew.loaded, !!crew.more));
  useMore(crew.loaded && steps.some(t => t.agentId && !crew.agent.has(t.agentId)), crew);
  const running = rows.filter(r => r.status === 'running' || r.status === 'queued').length, failed = rows.filter(r => r.status === 'failed').length, done = rows.filter(r => r.status === 'done').length;
  const ids = rows.map(r => r.agentId).filter((x): x is string => !!x);
  const all = () => open({ k: 'agents', ids });
  const more = rows.length > ROWS ? rows.length - ROWS : 0;

  // one picture for the group, once every agent has ended; it stays the same after that
  const ended = crew.loaded && running === 0 && rows.every(r => !r.agentId || crew.agent.has(r.agentId)), held = useRef<MediaRef | undefined>(undefined);
  if (ended && !held.current) held.current = rows.map(r => r.media).filter(m => m && m.how !== 'read').reduce(newer, undefined) ?? rows.map(r => r.media).reduce(newer, undefined);
  const pic = held.current, from = pic && rows.find(r => r.media?.id === pic.id || r.agentId === pic.source.agentId)?.name;

  return (
    <>
      <div className="cx-card cx-ags" role="group" aria-label="Agents">
        {rows.length > 1 && (
          <div className="cx-ag cx-ag-head">
            <button type="button" className="cx-line-main" data-open onClick={all}><b>Agents</b></button>
            {crew.loaded && <span className="cx-ag-counts num">
              {running > 0 && <span>{running} running</span>}
              {failed > 0 && <button type="button" className="bad" onClick={() => open({ k: 'agents', ids, filter: 'failed' })}>{failed} failed</button>}
              {running === 0 && done > 0 && <span>{done} done</span>}
            </span>}
            <Icon name="chev" size={14} />
          </div>
        )}
        {rows.slice(0, ROWS).map(r => <AgentRow key={r.id} r={r} />)}
        {more > 0 && <div className="cx-ag cx-ag-more"><button type="button" className="cx-line-main" data-open onClick={all}><span className="num">{more} more</span></button><Icon name="chev" size={14} /></div>}
      </div>
      {pic && <Picture media={pic} caption={from ? `${pic.name} from ${from}` : undefined} />}
    </>
  );
});

/** A workflow is always one line: where it is, what failed, its three newest images. */
export const RunLine = memo(function RunLine({ step }: { step: ToolItem }) {
  const { host, open } = useChat(), crew = useContext(CrewContext), most = useDeck(s => s.prefs.images);
  const flow = step.workflowId ? crew.flow.get(step.workflowId) : undefined;
  useMore(crew.loaded && !!step.workflowId && !flow, crew);
  const images = useMemo(() => {
    if (!flow || !most) return [];
    const ids = new Set(flow.agentIds), own = crew.agents.filter(a => ids.has(a.id) || a.workflowId === flow.id).map(a => a.latestMedia).filter((m): m is MediaRef => !!m && isImage(m));
    return [...new Map(own.map(m => [m.id, m])).values()].sort((a, b) => a.ts - b.ts).slice(-most);
  }, [flow, crew.agents, most]);
  const says = flow ? runLine(flow, crew.agents) : undefined;
  const state: Glyph = flow ? flow.status : step.status === 'error' ? 'failed' : step.status === 'interrupted' ? 'stopped' : step.status === 'running' ? 'running' : crew.loaded ? 'done' : 'queued';
  const failed = flow?.totals.failed ?? 0, counts = says?.counts.split(', ').filter(c => c && !c.endsWith('failed')).join(', ') ?? '';
  const name = flow?.name || step.title || step.arg || 'Workflow', tell = [says?.phase, counts].filter(Boolean).join(', ');
  return (
    <div className="cx-card cx-line cx-run">
      <button type="button" className="cx-line-main" data-open onClick={() => open(flow || step.workflowId ? { k: 'workflow', workflowId: flow?.id ?? step.workflowId! } : { k: 'step', id: step.id })}>
        <StateIcon state={state} /><span className="cx-ag-name ellipsis">{name}</span><span className="cx-ag-line ellipsis num">{tell}</span>
      </button>
      {failed > 0 && flow && <button type="button" className="cx-run-failed bad num" onClick={() => open({ k: 'workflow', workflowId: flow.id, filter: 'failed' })}>{failed} failed</button>}
      {images.length > 0 && <span className="cx-thumbs">{images.map(m => <Thumb key={m.id} host={host} media={m} items={images} size="line" />)}</span>}
      <Icon name="chev" size={14} />
    </div>
  );
});
