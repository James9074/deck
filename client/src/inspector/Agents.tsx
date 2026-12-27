// Agents: a row, a list, and one agent's own transcript.

import { memo, useCallback, useMemo, useRef, useState } from 'react';
import type { AgentSummary, Item, WorkflowSummary } from '@shared/types.ts';
import type { InspectTab, Target } from '../lib/inspect.ts';
import { useDeck } from '../lib/store.ts';
import { closeInspector } from '../lib/inspect.ts';
import { runLine, useTranscript } from '../lib/transcript.ts';
import { StateIcon } from '../ui/Icon.tsx';
import { ChangesBody, useChangeCount } from './Changes.tsx';
import { useCrew, useDetail, useMadeCalm, useNow, useOnline, useSession, useSteady, type Crew } from './data.ts';
import { ImagesBody, useImageCount } from './Images.tsx';
import { brief, countsOf, failingStep, foldAt, inStartOrder, insideCounts, insideOf, isOpen, phasesOf, resultOf, scopeIds } from './logic.ts';
import { around, useLevel, useNav } from './nav.ts';
import { agentWords, Clamp, Failed, FilterBar, ModelTag, More, Nothing, OpenRow, Section, tabsFor, ViewFrame, Waiting } from './parts.tsx';
import { Prose } from './Prose.tsx';
import { Stream } from './Steps.tsx';

/* -------------------------------------------------------------------- rows */

export function AgentTime({ a }: { a: AgentSummary }) {
  const now = useNow(a.status === 'running');
  return a.startedAt ? <>{brief((a.status === 'running' ? now : a.endedAt ?? a.updatedAt ?? a.startedAt) - a.startedAt)}</> : null;
}
const AgentRow = memo(function AgentRow({ a, inside, host, onOpen }: { a: AgentSummary; inside: number; host: string; onOpen: (id: string) => void }) {
  const bad = a.status === 'failed';
  const line = bad ? a.error ?? a.line : inside ? `${inside} ${inside === 1 ? 'agent' : 'agents'} inside${a.line ? `, ${a.line}` : ''}` : a.line;
  return <OpenRow host={host} mark={a.status} name={a.label} line={line} bad={bad} thumb={a.latestMedia} time={<AgentTime a={a} />} onOpen={() => onOpen(a.id)} />;
});
export function AgentLine({ a, crew, host }: { a: AgentSummary; crew: Crew; host: string }) {
  const { deeper } = useNav(), open = useCallback((agentId: string) => deeper({ k: 'agent', agentId }), [deeper]);
  return <AgentRow a={a} inside={insideOf(crew.agents, a.id).length} host={host} onOpen={open} />;
}
/** Newest pictures of a run, oldest first. */
const runImages = (w: WorkflowSummary, crew: Crew) => crew.agents.filter(a => a.workflowId === w.id && a.latestMedia).map(a => a.latestMedia!).sort((x, y) => x.ts - y.ts).slice(-3);
export function WorkflowLine({ w, crew, host }: { w: WorkflowSummary; crew: Crew; host: string }) {
  const { deeper } = useNav(), now = useNow(w.status === 'running');
  const { phase, counts } = runLine(w, crew.agents), pics = useMemo(() => runImages(w, crew), [w, crew]);
  return (
    <OpenRow host={host} mark={w.status} name={w.name} line={[phase, counts].filter(Boolean).join(', ')} bad={w.status === 'failed'} thumbs={pics}
      time={w.startedAt ? brief((w.endedAt ?? now) - w.startedAt) : undefined} onOpen={() => deeper({ k: 'workflow', workflowId: w.id })} />
  );
}

/* -------------------------------------------------------------------- list */

export type AgentFilter = 'running' | 'failed' | 'done';
const WORD: Record<AgentFilter, string> = { running: 'running', failed: 'failed', done: 'done' };
/** Counts that filter. The one in use says so, and is cleared by the bar above the rows. */
export function CountFilters({ counts, on, set }: { counts: Partial<Record<AgentFilter, number>>; on: AgentFilter | undefined; set: (f: AgentFilter | undefined) => void }) {
  return (
    <span className="i-cfs">
      {(['running', 'failed', 'done'] as const).map(f => (counts[f] ? <button key={f} type="button" className={`i-cf i-cf-${f} num`} aria-pressed={on === f} onClick={() => set(on === f ? undefined : f)}>{counts[f]} {WORD[f]}</button> : null))}
    </span>
  );
}

type Row = { id: string; startedAt?: number } & ({ k: 'agent'; a: AgentSummary } | { k: 'flow'; w: WorkflowSummary });
/** Agents and runs in start order. Workflows are always one line. */
export function AgentRows({ agents, workflows, crew, host, filter: first }: { agents: readonly AgentSummary[]; workflows: readonly WorkflowSummary[]; crew: Crew; host: string; filter?: AgentFilter }) {
  const { deeper } = useNav();
  const [filter, setFilter] = useState<AgentFilter | undefined>(first);
  const inside = useMemo(() => insideCounts(crew.agents), [crew.agents]);
  const rows = useSteady(useMemo(() => inStartOrder<Row>([...workflows.map(w => ({ k: 'flow' as const, id: w.id, w, startedAt: w.startedAt })), ...agents.map(a => ({ k: 'agent' as const, id: a.id, a, startedAt: a.startedAt }))]), [agents, workflows]));
  const open = useCallback((agentId: string) => deeper({ k: 'agent', agentId }), [deeper]);
  const counts = useMemo(() => { const c = countsOf(agents); for (const w of workflows) { if (w.status === 'running') c.running++; else if (w.status === 'failed') c.failed++; else if (w.status === 'done') c.done++; } return c; }, [agents, workflows]);
  const match = (r: Row): boolean => {
    if (!filter) return true;
    if (r.k === 'agent') return r.a.status === filter || (filter === 'failed' && insideOf(crew.agents, r.a.id).some(x => x.status === 'failed'));
    return r.w.status === filter || (filter === 'failed' && r.w.totals.failed > 0) || (filter === 'running' && r.w.totals.running > 0);
  };
  const shown = rows.filter(match);
  if (!rows.length) return <Nothing>No agents yet</Nothing>;
  return (
    <>
      <div className="i-ahead"><CountFilters counts={counts} on={filter} set={setFilter} /></div>
      {filter && <FilterBar clear={() => setFilter(undefined)}>Showing {shown.length} {WORD[filter]}</FilterBar>}
      <div className="i-rows">
        {shown.map(r => (r.k === 'agent' ? <AgentRow key={r.a.id} a={r.a} inside={inside.get(r.a.id) ?? 0} host={host} onOpen={open} /> : <WorkflowLine key={r.w.id} w={r.w} crew={crew} host={host} />))}
      </div>
    </>
  );
}
/** Agents at the top: not inside another agent, not part of a run. */
export const topAgents = (crew: Crew): AgentSummary[] => crew.agents.filter(a => !a.workflowId && !(a.parentAgentId && crew.byId.has(a.parentAgentId)));

/** The agents of a card, or all of them. */
export function AgentsView({ ids, filter }: { ids?: string[]; filter?: AgentFilter }) {
  const { host, sid } = useNav(), crew = useCrew(host, sid);
  const want = useMemo(() => (ids ? new Set(ids) : null), [ids]);
  const agents = useMemo(() => (want ? crew.agents.filter(a => want.has(a.id)) : topAgents(crew)), [crew, want]);
  useLevel(want ? `${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}` : 'Agents');
  return (
    <ViewFrame ready={crew.loaded}>
      {!crew.loaded ? <Waiting /> : want && !agents.length ? <Nothing>No longer here</Nothing> : <AgentRows agents={agents} workflows={want ? [] : crew.workflows} crew={crew} host={host} filter={filter} />}
    </ViewFrame>
  );
}

/* --------------------------------------------------------------- one agent */

export function AgentView({ agentId, tab = 'steps' }: { agentId: string; tab?: InspectTab }) {
  const nav = useNav(), { host, sid } = nav;
  const crew = useCrew(host, sid), made = useMadeCalm(host, sid), session = useSession(host, sid);
  const t = useTranscript(host, { sid, agentId });
  const a = crew.byId.get(agentId), now = useNow(a?.status === 'running');
  const kids = useMemo(() => crew.agents.filter(x => x.parentAgentId === agentId), [crew.agents, agentId]);
  const runs = useMemo(() => { const mine = new Set(t.items.flatMap(i => (i.k === 'tool' && i.workflowId ? [i.workflowId] : []))); return mine.size ? crew.workflows.filter(w => mine.has(w.id)) : []; }, [t.items, crew.workflows]);
  const scope = useMemo(() => scopeIds({ agentId }, crew.agents), [crew.agents, agentId]);
  const nChanges = useChangeCount(made, scope), nImages = useImageCount(made, scope);
  const sibs = useMemo(() => siblings(a, crew, nav.parent), [a, crew, nav.parent]);
  const [prev, next] = around(sibs, sibs.findIndex(x => x.id === agentId), (x): Target => ({ k: 'agent', agentId: x.id, ...(tab === 'steps' ? {} : { tab }) }));
  useLevel(a?.label, prev, next);

  const live = a ? a.status === 'running' : t.items.some(i => i.k === 'tool' && isOpen(i));
  const ready = !t.loading || t.items.length > 0;
  const tabs = tabsFor({ steps: true, agents: kids.length + runs.length, changes: nChanges, images: nImages }, tab);
  const canMessage = session?.kind === 'background', online = useOnline(host);
  return (
    <ViewFrame tabs={tabs} tab={tab} onTab={(to: InspectTab) => nav.replace({ k: 'agent', agentId, tab: to })}
      ready={tab === 'steps' ? ready && (!!a || crew.loaded) : tab === 'changes' || tab === 'images' ? made.loaded : true}
      begin={tab === 'steps' ? (live ? 'end' : 'mark') : tab === 'images' ? 'mark' : 'top'} follow={tab === 'steps' && live} firstKey={tab === 'steps' ? t.items[0]?.id : undefined}
      head={
        <div className="insp-status">
          {a ? <><StateIcon state={a.status} /><span className="num">{agentWords(a, now)}</span><ModelTag m={a.model} /></> : <span>{crew.loaded ? 'No longer here' : ' '}</span>}
        </div>}
      foot={<div className="insp-foot"><span>Agents answer to their session</span>{a && <button type="button" className="i-minib" onClick={() => closeInspector(() => useDeck.getState().open({ type: 'chat', host, sid, agentId }, 'focus'))}>Open as a chat</button>}{canMessage && <button type="button" className="i-minib" disabled={!online} onClick={() => nav.toChat('composer')}>Message</button>}</div>}>
      {tab === 'steps' ? <AgentSteps key={agentId} a={a} agentId={agentId} t={t} ready={ready && (!!a || crew.loaded)} crew={crew} live={live} />
        : tab === 'agents' ? <AgentRows agents={kids} workflows={runs} crew={crew} host={host} />
        : tab === 'changes' ? <ChangesBody scope={scope} made={made} crew={crew} />
        : <ImagesBody scope={scope} made={made} crew={crew} />}
    </ViewFrame>
  );
}

function siblings(a: AgentSummary | undefined, crew: Crew, parent: Target | undefined): AgentSummary[] {
  if (!a) return [];
  if (parent?.k === 'agents' && parent.ids) { const want = new Set(parent.ids); return inStartOrder(crew.agents.filter(x => want.has(x.id))); }
  const w = a.workflowId ? crew.flowById.get(a.workflowId) : undefined;
  if (w) return phasesOf(w, crew.agents).flatMap(p => p.agents);
  return inStartOrder(crew.agents.filter(x => !x.workflowId && x.parentAgentId === a.parentAgentId));
}

type Feed = ReturnType<typeof useTranscript>;
/** Task, earlier steps folded, the last eight, and the result. What is folded is decided once, when it opens. */
function AgentSteps({ a, agentId, t, ready, crew, live }: { a: AgentSummary | undefined; agentId: string; t: Feed; ready: boolean; crew: Crew; live: boolean }) {
  const { host, sid } = useNav();
  const [all, setAll] = useState(false);
  const fold = useRef<{ id: string | null; failed?: string } | null>(null);
  const first = !t.hasEarlier && t.items[0]?.k === 'user' ? t.items[0] : undefined;
  const asked = useDetail(host, { sid, agentId: a?.parentAgentId }, ready && !first && a?.itemId ? a.itemId : null);
  const task = first?.text ?? promptOf(asked.data?.input);
  const body = useMemo(() => (first ? t.items.slice(1) : t.items), [t.items, first]);

  const ended = a ? a.status !== 'running' && a.status !== 'queued' : !live;
  const result = useMemo(() => (ended && a?.status === 'done' ? resultOf(body) : undefined), [ended, a?.status, body]);
  const steps = useMemo(() => (result ? body.filter(i => i !== result) : body), [body, result]);
  const failing = a?.status === 'failed' ? failingStep(body) : undefined;
  if (ready && !fold.current && steps.length) {
    let { from } = foldAt(steps);
    if (failing) { const i = steps.indexOf(failing); if (i >= 0 && i < from) from = i; }
    fold.current = { id: from > 0 ? steps[from]!.id : null };
  }
  const from = all || !fold.current?.id ? 0 : Math.max(0, steps.findIndex(i => i.id === fold.current!.id));
  const shown = useMemo(() => steps.slice(from), [steps, from]);
  const count = (xs: readonly Item[]) => xs.reduce((n, i) => n + (i.k === 'tool' ? 1 : 0), 0);
  const hidden = from === 0 && !t.hasEarlier ? 0 : t.hasEarlier && a ? Math.max(count(steps.slice(0, from)), a.toolCalls - count(shown)) : count(steps.slice(0, from));

  if (!ready) return <Waiting />;
  if (!t.items.length) return t.error ? <Failed again={() => void t.retry()}>{t.error}</Failed> : <><Nothing>{a ? `${a.label} has written nothing yet` : 'No longer here'}</Nothing>{task && <Task text={task} lines={3} />}</>;
  const error = a?.status === 'failed' ? a.error ?? failing?.error ?? a.line : undefined;
  return (
    <>
      {error && <div className="i-pinned" data-pin role="note">Last error: {error}</div>}
      {task && <Task text={task} lines={ended && !failing ? 1 : 3} />}
      {a?.status === 'stopped' && <p className="i-evline">Stopped before finishing</p>}
      {all && t.hasEarlier && <More busy={t.loading} onClick={() => void t.loadEarlier()}>Load earlier</More>}
      {!all && hidden > 0 && <More onClick={() => setAll(true)}>{hidden.toLocaleString('en-US')} earlier {hidden === 1 ? 'step' : 'steps'}</More>}
      {t.error && all && <Failed again={() => void t.retry()}>{t.error}</Failed>}
      <Stream items={shown} host={host} agentId={agentId} crew={crew} words beginId={failing?.id} />
      {ended && a?.status === 'done' && (result || a.line) && (
        <div data-begin="true"><Section title="Result">{result ? <Prose md={result.md} /> : <p className="i-resline">{a.line}</p>}</Section></div>
      )}
      {!ended && a?.status === 'running' && !shown.some(i => i.k === 'tool' && isOpen(i)) && <p className="i-evline">Thinking</p>}
    </>
  );
}
const promptOf = (input: unknown): string | undefined => { const p = (input as { prompt?: unknown } | null | undefined)?.prompt; return typeof p === 'string' ? p : undefined; };
function Task({ text, lines }: { text: string; lines: number }) {
  return <section className="i-task"><h3>Task</h3><Clamp text={text} lines={lines} /></section>;
}
