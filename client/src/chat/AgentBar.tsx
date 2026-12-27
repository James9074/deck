// An agent's own conversation in the pane of its session: its name and the way back above, and the same way back where the message box is.

import { useEffect, useMemo, type ReactNode } from 'react';
import type { AgentSummary, WorkflowSummary } from '@shared/types.ts';
import { useAgents, loadOlder } from '../lib/feeds.ts';
import { tokens } from '../lib/format.ts';
import type { Target } from '../lib/inspect.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';

export interface AgentHere { agent?: AgentSummary; flow?: WorkflowSummary; loaded: boolean; prev?: string; next?: string }

/** The agent, the run it is part of, and its neighbors: those of its run in order, else the other agents beside it. */
export function neighbors(agents: readonly AgentSummary[], flow: WorkflowSummary | undefined, agentId: string): { prev?: string; next?: string } {
  const a = agents.find(x => x.id === agentId);
  if (!a) return {};
  const order = flow?.phases.some(p => p.agentIds.length) ? flow.phases.flatMap(p => p.agentIds) : undefined, at = (id: string): number => { const i = order?.indexOf(id) ?? -1; return i < 0 ? Infinity : i; };
  const all = agents.filter(x => (a.workflowId ? x.workflowId === a.workflowId : !x.workflowId && x.parentAgentId === a.parentAgentId) && x.status !== 'queued').sort((x, y) => at(x.id) - at(y.id) || (x.startedAt ?? 0) - (y.startedAt ?? 0));
  const i = all.findIndex(x => x.id === agentId);
  return { prev: all[i - 1]?.id, next: i < 0 ? undefined : all[i + 1]?.id };
}
export function useAgentHere(host: string, sid: string, agentId: string): AgentHere {
  const { agents, workflows, loaded, older } = useAgents(host, sid), agent = agents.find(a => a.id === agentId), more = loaded && !agent && !!older;
  useEffect(() => { if (more) loadOlder(host, sid); }, [more, host, sid]);
  const flow = agent?.workflowId ? workflows.find(w => w.id === agent.workflowId) : undefined;
  return useMemo(() => ({ agent, flow, loaded: loaded && !more, ...neighbors(agents, flow, agentId) }), [agents, agent, flow, loaded, more, agentId]);
}

export interface AgentHeadProps { at: AgentHere; agentId: string; name: string; onBack(): void; open(t: Target): void; title(text: string, tip: string, onOpen: () => void): ReactNode }

/** In the pane's header, in place of the session's name and place. */
export function AgentHead({ at, agentId, name, onBack, open, title }: AgentHeadProps) {
  const { agent: a, flow } = at, label = a?.label ?? (at.loaded ? 'No longer here' : 'Agent');
  return (
    <>
      <h2>
        <button type="button" className="cx-up" onClick={onBack} title={`Back to ${name} (Esc)`} aria-label={`Back to ${name}`}><Icon name="back" size={14} /><span className="ellipsis">{name}</span></button>
        {a && <StateIcon state={a.status} />}{title(label, 'What it changed, its images and agents', () => open({ k: 'agent', agentId }))}
      </h2>
      <div className="sub">
        <span className="h">Agent</span>
        {flow && <span title={flow.name}>{flow.name}{a?.phase ? `, ${a.phase}` : ''}</span>}
        {a?.model && <span>{a.model.label}</span>}
        {a?.tokens ? <span className="num">{tokens(a.tokens)} tokens</span> : null}
      </div>
    </>
  );
}

/** Where the message box is in a session. */
export function AgentFoot({ at, name, onBack, onAgent }: { at: AgentHere; name: string; onBack(): void; onAgent(id: string): void }) {
  return (
    <div className="comp">
      <div className="comp-in"><div className="cx-agfoot">
        <button type="button" className="btn" onClick={onBack}><Icon name="back" size={14} /><span className="ellipsis">Back to {name}</span></button>
        <span className="ellipsis">Agents answer to their session</span>
        <button type="button" className="ib" disabled={!at.prev} aria-label="Previous agent" title="Previous agent (p)" onClick={() => at.prev && onAgent(at.prev)}><Icon name="up" /></button>
        <button type="button" className="ib" disabled={!at.next} aria-label="Next agent" title="Next agent (n)" onClick={() => at.next && onAgent(at.next)}><Icon name="down" /></button>
      </div></div>
    </div>
  );
}
