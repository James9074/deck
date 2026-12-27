// What is in flight in a session: workflows, agents, and commands left running in the background. Pure.

import type { AgentsFeed, AgentSummary, RunningCommand, SessionState, WorkflowSummary } from '@shared/types.ts';
import type { Target } from '../lib/inspect.ts';

export interface PhaseLine { title: string; agents: AgentSummary[]; done: number; running: number; failed: number }
export interface Flow { w: WorkflowSummary; agents: AgentSummary[] /* that run */; all: AgentSummary[]; phases: PhaseLine[]; at?: { n: number; of: number; title: string } /* the phase it is in */ }
export interface Flight { flows: Flow[]; agents: AgentSummary[]; commands: readonly RunningCommand[] }

const is = (s: AgentSummary['status']) => (a: AgentSummary): boolean => a.status === s;
function flow(w: WorkflowSummary, all: AgentSummary[]): Flow {
  const id = new Map(all.map(a => [a.id, a]));
  // a try that was given up is not one to wait for
  const phases = w.phases.map((p): PhaseLine => { const mine = p.agentIds.map(x => id.get(x)).filter(a => a !== undefined && a.status !== 'stopped') as AgentSummary[]; return { title: p.title, agents: mine, done: mine.filter(is('done')).length, running: mine.filter(is('running')).length, failed: mine.filter(is('failed')).length }; });
  // where it is: the furthest phase anyone works in; between two, the last one anyone was in
  let n = phases.findLastIndex(p => p.running > 0);
  if (n < 0) n = Math.max(0, phases.findLastIndex(p => p.agents.length > 0));
  return { w, agents: all.filter(is('running')), all, phases, ...(phases.length ? { at: { n: n + 1, of: phases.length, title: phases[n]!.title } } : {}) };
}

export function flightOf(f: Pick<AgentsFeed, 'agents' | 'workflows' | 'commands'>): Flight | null {
  const flows = f.workflows.filter(w => w.status === 'running').map(w => flow(w, f.agents.filter(a => a.workflowId === w.id)));
  const inFlow = new Set(flows.map(x => x.w.id)), agents = f.agents.filter(a => a.status === 'running' && (!a.workflowId || !inFlow.has(a.workflowId)));
  const theirs = new Set([...agents, ...f.agents.filter(a => a.workflowId && inFlow.has(a.workflowId))].map(a => a.id)), commands = (f.commands ?? []).filter(c => !c.agentId || !theirs.has(c.agentId)); // what an agent at work runs is in its own conversation
  return flows.length || agents.length || commands.length ? { flows, agents, commands } : null;
}

export interface Progress { done: number; failed: number; running: number; of: number }
/** How far a workflow has come: of the agents it has started so far, which ended, and how. */
export function progressOf({ w, all }: Pick<Flow, 'w' | 'all'>): Progress {
  const t = w.totals;
  if (all.length < t.agents) return { done: t.done, failed: t.failed, running: t.running, of: t.agents }; // not all of them are here
  const mine = all.filter(a => a.status !== 'stopped'), n = (s: AgentSummary['status']): number => mine.filter(is(s)).length; // a try that was given up is not one to wait for
  return { done: n('done'), failed: n('failed'), running: n('running'), of: mine.length };
}

const some = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The header: how many are at work, and on what. */
export function flightLine(f: Flight): { active: number; label: string; tail: string /* where there is room for it */; rest: string[] } {
  const inFlows = f.flows.reduce((n, x) => n + x.agents.length, 0), active = inFlows + f.agents.length, only = !active && !f.flows.length;
  const rest = [...f.flows.map(x => `${x.w.name}${x.at ? ` ${x.at.n}/${x.at.of}` : ''}`), f.agents.length ? some(f.agents.length, 'subagent') : '', f.commands.length && !only ? some(f.commands.length, 'command') : ''].filter(Boolean);
  return { active, label: only ? some(f.commands.length, 'command') : `${active} active`, tail: only ? ' running' : '', rest };
}

/** Claude itself has finished and what it started has not: what it waits for. Commands do not hold it up, a server may run for days. */
export function waitsFor(state: SessionState, resting: boolean, f: Flight | null): { text: string; to: Target; since?: number } | undefined {
  if (state !== 'working' || !resting || !f || (!f.flows.length && !f.agents.length)) return undefined;
  const one = f.flows.length === 1 && !f.agents.length ? f.flows[0]!.w : undefined, agent = !f.flows.length && f.agents.length === 1 ? f.agents[0]! : undefined;
  const at = Math.min(...f.flows.map(x => x.w.startedAt ?? Infinity), ...f.agents.map(a => a.startedAt ?? Infinity)), since = Number.isFinite(at) ? { since: at } : {};
  if (one) return { text: `Waiting for ${one.name}`, to: { k: 'workflow', workflowId: one.id }, ...since };
  if (agent) return { text: `Waiting for ${agent.label}`, to: { k: 'agent', agentId: agent.id }, ...since };
  return { text: `Waiting for ${[f.flows.length ? some(f.flows.length, 'workflow') : '', f.agents.length ? some(f.agents.length, 'agent') : ''].filter(Boolean).join(' and ')}`, to: { k: 'agents' }, ...since };
}

const QUIET_MS = 2 * 60_000;
/** An agent that has not written anything for a while. It may be in a long command. */
export const quietFor = (a: Pick<AgentSummary, 'updatedAt'>, now: number): number => (a.updatedAt !== undefined && now - a.updatedAt > QUIET_MS ? now - a.updatedAt : 0);

/* ---------------------------------------------------------------- commands */

/** The parts of a command: what is between ; && || and line ends, outside quotes and $( ). */
function parts(text: string): string[] {
  const out: string[] = [];
  let at = 0, quote = '', depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '$' && text[i + 1] === '(') { depth++; i++; continue; }
    if (c === ')' && depth) { depth--; continue; }
    if (depth) continue;
    const two = text.slice(i, i + 2);
    const both = two === '&&' || two === '||';
    if (both || c === ';' || c === '\n' || (c === '&' && text[i - 1] !== '>' && text[i + 1] !== '>')) { out.push(text.slice(at, i)); if (both) i++; at = i + 1; }
  }
  out.push(text.slice(at));
  return out.map(s => s.trim()).filter(Boolean);
}
/** Without what is fed to a command in place: <<TAG … TAG. */
function fed(cmd: string): string[] {
  const out: string[] = [];
  let tag = '';
  for (const l of cmd.split('\n')) {
    if (tag) { if (l.trim() === tag) tag = ''; continue; }
    const m = /(?<!<)<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(l);
    if (m) tag = m[2]!;
    out.push(m ? l.replace(m[0], '').trimEnd() : l);
  }
  return out;
}
/** Without where its output goes. A > in quotes is something else. */
function kept(s: string): string {
  let out = '', quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) { out += c; if (c === '\\' && quote === '"') out += s[++i] ?? ''; else if (c === quote) quote = ''; continue; }
    const m = c === ' ' ? /^ (?:\d|&)?>{1,2}\s*(?:&\d|[^\s>]\S*)/.exec(s.slice(i)) : null;
    if (m) { i += m[0].length - 1; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    out += c;
  }
  return out;
}
const WRITES = /^(?:cat|tee)\b[^|]*(?:>|$)/; // a file that is written ends at once
const AROUND = /^(?:(?:cd|set|export|unset|source|\.|rm|mkdir|sleep|trap|echo|printf|true|:|wait|kill|ulimit|umask|pwd|done|fi|esac|for|do|then|else|continue|break|exit|return|case|date|\[|test)(?:\s|$)|while\s+(?:true|:|\[)|\w+="?\$\()/;
const ASSIGN = /^(?:\w+=(?:"[^"]*"|'[^']*'|\$\([^()]*\)|[^\s"'$][^\s"']*|\$\w[^\s"']*|)(?:\s+|$))+/;
const PATH = /(^|[\s=:'"])((?:~|\.{1,2})?(?:\/?[\w.@+-]+)?(?:\/[\w.@+-]+){3,})/g;

/** What a command is about, in one short line: not where it runs, what it sets up or where its output goes. */
export function shortCommand(cmd: string): string {
  const lines = fed(cmd.slice(0, 4000)).filter(l => !/^\s*(?:#|$)/.test(l)), text = lines.join('\n').replace(/\\\n\s*/g, ' ');
  const bare = (s: string): string => s.replace(/^(?:[({]\s*|(?:do|then|else|if|!)\s+)+/, '').replace(ASSIGN, '').replace(/^(?:exec|nohup|time|command)\s+/, '').trim();
  const raw = parts(text), all = raw.map(bare).filter(Boolean), asks = raw.map(x => /\w+="?\$\((?!\()\s*([^]+?)\)?"?$/.exec(x)?.[1]).find(Boolean); // what a value is asked of, where there is nothing else
  const some = all.filter(x => !AROUND.test(x));
  let s = some.find(x => !WRITES.test(x)) ?? some[0] ?? asks ?? all.find(x => !/^\w+=/.test(x)) ?? all[0] ?? '';
  s = s.replace(/\s+/g, ' ').split(/ \| /)[0]!;
  if (!WRITES.test(s)) s = kept(s);
  s = s.replace(/[)}]+$/, m => (/[({]/.test(s.slice(0, -m.length)) ? m : '')).replace(PATH, (_all, pre: string, path: string) => `${pre}…/${path.split('/').slice(-2).join('/')}`).trim() || (lines[0] ?? '').trim();
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
}
