// A workflow: each phase with one shaped cell per agent and a row per agent in start order. Wide enough, phases are columns.

import { memo, useCallback, useMemo, useState } from 'react';
import type { AgentSummary } from '@shared/types.ts';
import { tokens } from '../lib/format.ts';
import type { InspectTab, Target } from '../lib/inspect.ts';
import { StateIcon } from '../ui/Icon.tsx';
import { AgentTime, CountFilters, type AgentFilter } from './Agents.tsx';
import { ChangesBody, useChangeCount } from './Changes.tsx';
import { useCrew, useMadeCalm, useNow, useSteady } from './data.ts';
import { ImagesBody, useImageCount } from './Images.tsx';
import { brief, countsOf, inStartOrder, insideCounts, phaseProgress, phasesOf, scopeIds, type Phase } from './logic.ts';
import { around, useLevel, useNav } from './nav.ts';
import { FilterBar, Nothing, OpenRow, Section, tabsFor, useHeld, ViewFrame, Waiting } from './parts.tsx';
import { Prose } from './Prose.tsx';

type Filter = { phase?: string; f: AgentFilter };

export function WorkflowView({ workflowId, tab = 'agents', phase, filter }: { workflowId: string; tab?: InspectTab; phase?: string; filter?: AgentFilter }) {
  const nav = useNav(), { host, sid } = nav;
  const crew = useCrew(host, sid), made = useMadeCalm(host, sid), w = crew.flowById.get(workflowId);
  const now = useNow(w?.status === 'running');
  const phases = useMemo(() => (w ? phasesOf(w, crew.agents) : []), [w, crew.agents]);
  const all = useMemo(() => phases.flatMap(p => p.agents), [phases]);
  const scope = useMemo(() => scopeIds({ workflowId }, crew.agents), [workflowId, crew.agents]);
  const nChanges = useChangeCount(made, scope), nImages = useImageCount(made, scope);
  const runs = useMemo(() => inStartOrder(crew.workflows), [crew.workflows]);
  const [prev, next] = around(runs, runs.findIndex(x => x.id === workflowId), (x): Target => ({ k: 'workflow', workflowId: x.id, ...(tab === 'agents' ? {} : { tab }) }));
  useLevel(w?.name, prev, next);
  const [only, setOnly] = useState<Filter | undefined>(filter ? { phase, f: filter } : undefined);
  const [given, setGiven] = useState(`${phase ?? ''} ${filter ?? ''}`); // "1 failed" clicked again in the chat filters again
  if (given !== `${phase ?? ''} ${filter ?? ''}`) { setGiven(`${phase ?? ''} ${filter ?? ''}`); if (filter) setOnly({ phase, f: filter }); }

  if (!w) return <ViewFrame>{crew.loaded ? <Nothing>No longer here</Nothing> : <Waiting />}</ViewFrame>;
  const total = all.length || w.totals.agents, spent = w.totals.tokens ?? all.reduce((n, a) => n + (a.tokens ?? 0), 0);
  const state = { running: 'Running', done: 'Finished after', failed: 'Failed after', stopped: 'Stopped after' }[w.status], len = w.startedAt ? brief((w.endedAt ?? now) - w.startedAt) : '';
  const tabs = tabsFor({ agents: true, changes: nChanges, images: nImages, log: w.logs.length }, tab).map(t => (t.id === 'log' ? { ...t, count: undefined } : t));
  return (
    <ViewFrame wide tabs={tabs} tab={tab} onTab={(to: InspectTab) => nav.replace({ k: 'workflow', workflowId, tab: to })} begin={tab === 'log' ? 'end' : tab === 'images' ? 'mark' : 'top'} follow={tab === 'log'}
      head={
        <div className="insp-status">
          <StateIcon state={w.status} />
          <span className="num">{[`${state}${len ? ` ${len}` : ''}`, phaseProgress(w), `${total} ${total === 1 ? 'agent' : 'agents'}`, spent ? `${tokens(spent)} tokens` : ''].filter(Boolean).join(', ')}</span>
        </div>}>
      {tab === 'agents' ? (
        <>
          {w.summary && <p className="i-wsum">{w.summary}</p>}
          {only && <FilterBar clear={() => setOnly(undefined)}>Showing {phases.filter(p => !only.phase || p.title === only.phase).reduce((n, p) => n + p.agents.filter(a => a.status === only.f).length, 0)} {only.f}</FilterBar>}
          {!phases.length && <Nothing>No agents yet</Nothing>}
          <div className={`i-phases n${Math.min(phases.length, 4)}`}>{phases.map((p, i) => <PhaseBlock key={`${i} ${p.title}`} p={p} host={host} only={only} setOnly={setOnly} agents={crew.agents} over={w.status !== 'running'} />)}</div>
          {w.status !== 'running' && w.resultHead && <Section title="Result"><Prose md={w.resultHead} /></Section>}
        </>
      ) : tab === 'changes' ? <ChangesBody scope={scope} made={made} crew={crew} />
        : tab === 'images' ? <ImagesBody scope={scope} made={made} crew={crew} />
        : <Log lines={w.logs} />}
    </ViewFrame>
  );
}

const ROWS = 100;
const PhaseBlock = memo(function PhaseBlock({ p, host, only, setOnly, agents, over }: { p: Phase; host: string; only: Filter | undefined; setOnly: (f: Filter | undefined) => void; agents: readonly AgentSummary[]; over: boolean }) {
  const { deeper } = useNav(), counts = useMemo(() => countsOf(p.agents), [p.agents]), inside = useMemo(() => insideCounts(agents), [agents]);
  const [room, setRoom] = useState(ROWS);
  const open = useCallback((agentId: string) => deeper({ k: 'agent', agentId }), [deeper]);
  const on = only && (!only.phase || only.phase === p.title) ? only.f : undefined;
  const held = useHeld(useSteady(p.agents)), rows = useMemo(() => (only ? (on ? held.rows.filter(a => a.status === on) : []) : held.rows), [held.rows, only, on]);
  if (only && !rows.length) return null;
  return (
    <section className="i-phase">
      <h3><span>{p.title}</span>{held.waiting > 0 && <button type="button" className="i-cf num" onClick={held.show}>{held.waiting} more</button>}<CountFilters counts={counts} on={only?.phase === p.title ? only.f : undefined} set={f => setOnly(f && { phase: p.title, f })} /></h3>
      {p.detail && !only && <p className="i-quiet">{p.detail}</p>}
      {held.rows.length > 0 && <Cells agents={held.rows} onOpen={open} on={on} />}
      <div className="i-rows">{rows.slice(0, room).map(a => <PhaseRow key={a.id} a={a} inside={inside.get(a.id) ?? 0} host={host} onOpen={open} />)}</div>
      {rows.length > room && <button type="button" className="i-more" data-row onClick={() => setRoom(n => n + 200)}>{rows.length - room} more</button>}
      {!p.agents.length && <p className="i-quiet">{over ? 'It never started' : 'Not started'}</p>}
    </section>
  );
});
/** One shape per agent. The rows below say the same, so this is not in the reading order. */
const Cells = memo(function Cells({ agents, onOpen, on }: { agents: readonly AgentSummary[]; onOpen: (id: string) => void; on?: AgentFilter }) {
  return <div className="i-cells" aria-hidden="true">{agents.map(a => <button key={a.id} type="button" tabIndex={-1} className={on && a.status !== on ? 'dim' : ''} onClick={() => onOpen(a.id)}><StateIcon state={a.status} /></button>)}</div>;
}, (a, b) => a.on === b.on && a.onOpen === b.onOpen && a.agents.length === b.agents.length && a.agents.every((x, i) => x.id === b.agents[i]!.id && x.status === b.agents[i]!.status));
const PhaseRow = memo(function PhaseRow({ a, inside, host, onOpen }: { a: AgentSummary; inside: number; host: string; onOpen: (id: string) => void }) {
  const bad = a.status === 'failed';
  const line = bad ? a.error ?? a.line : a.status === 'queued' ? '' : inside ? `${inside} ${inside === 1 ? 'agent' : 'agents'} inside${a.line ? `, ${a.line}` : ''}` : a.line;
  return <OpenRow host={host} mark={a.status} markTitle={a.status === 'queued' ? 'Not started' : undefined} name={a.label} line={line} bad={bad} thumb={a.latestMedia} time={<AgentTime a={a} />} onOpen={() => onOpen(a.id)} />;
});

function Log({ lines }: { lines: string[] }) {
  const [all, setAll] = useState(false), shown = all ? lines : lines.slice(-400);
  return (
    <>
      {lines.length > shown.length && <button type="button" className="i-more" data-row onClick={() => setAll(true)}>{lines.length - shown.length} more lines</button>}
      <ol className="i-log mono">{shown.map((l, i) => <li key={lines.length - shown.length + i}>{l}</li>)}</ol>
    </>
  );
}
