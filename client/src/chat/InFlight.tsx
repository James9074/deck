// What runs in a session, in blocks: each workflow with how far it has come, and unfolded its phases and agents; the other agents, and
// commands. A row shows an agent's own conversation, or opens a command's output beside the chat.

import { memo, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { create } from 'zustand';
import type { AgentSummary, RunningCommand } from '@shared/types.ts';
import { dur, tokens } from '../lib/format.ts';
import { useInspector } from '../lib/inspect.ts';
import { Icon, StateIcon, type Glyph, type IconName } from '../ui/Icon.tsx';
import { useChat } from './ctx.ts';
import { progressOf, quietFor, shortCommand, type Flight, type Flow, type PhaseLine, type Progress } from './flight.ts';

const hold = (e: MouseEvent): void => e.preventDefault(); // the caret stays in the message box
const GLYPH: Record<AgentSummary['status'], Glyph> = { queued: 'queued', running: 'running', done: 'done', failed: 'failed', stopped: 'stopped' };
const MOST = 30; // rows of one block; the workflow has them all
const LONG_MS = 10 * 60_000; // quiet for so long that it is worth a look

function useNow(ms: number): number {
  const [now, set] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === 'visible') set(Date.now()); }, ms); return () => clearInterval(t); }, [ms]);
  return now;
}

/** "3 h 5 m", and seconds only for the first minutes. */
const ago = (ms: number): string => dur(ms < 600_000 ? Math.max(0, ms) : Math.floor(ms / 60_000) * 60_000);

/** What is open beside the chat is marked in the list. */
function useOpened(): (k: 'agent' | 'workflow' | 'step', id: string) => true | undefined {
  const { host, sid, agentId } = useChat(), top = useInspector(s => (s.at?.host === host && s.at.sid === sid ? s.at.trail.at(-1) : undefined));
  return (k, id) => (k === 'agent' && id === agentId) || (top && top.k === k && (top.k === 'agent' ? top.agentId : top.k === 'workflow' ? top.workflowId : top.k === 'step' ? top.id : '') === id ? true : undefined);
}

function Tag({ icon, children }: { icon: IconName; children: ReactNode }) { return <span className="ifl-tag"><Icon name={icon} size={13} /><span>{children}</span></span>; }

function AgentRow({ a, now }: { a: AgentSummary; now: number }) {
  const { openAgent } = useChat(), opened = useOpened();
  const quiet = a.status === 'running' ? quietFor(a, now) : 0, says = a.status === 'failed' ? a.error ?? a.line : a.line;
  const time = a.startedAt === undefined ? '' : ago((a.status === 'running' ? now : a.endedAt ?? a.updatedAt ?? now) - a.startedAt);
  return (
    <button type="button" className={`ifl-a${a.status === 'failed' ? ' bad' : ''}`} data-open aria-current={opened('agent', a.id)} onMouseDown={hold} title={`Follow ${a.label}`} onClick={() => openAgent(a.id)}>
      <StateIcon state={GLYPH[a.status]} />
      <b className="ellipsis">{a.label}</b>
      <span className="ifl-s ellipsis">{quiet ? <em className={quiet > LONG_MS ? 'long' : undefined}>quiet {ago(Math.floor(quiet / 60_000) * 60_000)}</em> : null}{says || (a.status === 'running' ? 'working' : '')}</span>
      <span className="ifl-n num" title="Tokens in its context">{a.tokens ? tokens(a.tokens) : ''}</span>
      <span className="ifl-m ellipsis">{a.model?.label}</span>
      <span className="ifl-t num">{time}</span>
    </button>
  );
}

function CommandRow({ c, now }: { c: RunningCommand; now: number }) {
  const { open } = useChat(), opened = useOpened();
  return (
    <button type="button" className="ifl-c" data-open aria-current={opened('step', c.id)} onMouseDown={hold} title={c.cmd} onClick={() => open({ k: 'step', id: c.id, ...(c.agentId ? { agentId: c.agentId } : {}) })}>
      <Icon name="shell" size={13} /><code className="ellipsis">{shortCommand(c.cmd) || c.title}</code><span className="ifl-t num">{ago(now - c.since)}</span>
    </button>
  );
}

const phaseGlyph = (p: PhaseLine): Glyph | undefined => (p.running ? 'running' : p.agents.length && p.done + p.failed >= p.agents.length ? (p.failed ? 'failed' : 'done') : undefined);

/** Folded and unfolded, for as long as the page is open: workflows and commands begin folded, agents begin open. */
export const useFolds = create<{ flipped: Record<string, true> }>(() => ({ flipped: {} }));
export const commandsOf = (key: string): string => `${key} commands`;
/** Commands are folded again when the list around them is closed. */
export const foldCommands = (key: string): void => useFolds.setState(({ flipped: { [commandsOf(key)]: _, ...rest } }) => ({ flipped: rest }));
export const flip = (id: string): void => useFolds.setState(({ flipped: { [id]: was, ...rest } }) => ({ flipped: was ? rest : { ...rest, [id]: true } }));
const useFold = (id: string, open: boolean): boolean => useFolds(s => open !== !!s.flipped[id]);

function Bar({ p }: { p: Progress }) {
  const part = (n: number, c?: string) => (n > 0 ? <i className={c} style={{ width: `${(100 * n) / Math.max(1, p.of)}%` }} /> : null);
  return <span className="ifl-bar" aria-hidden="true">{part(p.done)}{part(p.failed, 'bad')}{part(p.running, 'on')}</span>;
}

/** What was unfolded at the end of the list lies below its edge: as much of it as fits is brought up. */
function bringUp(head: HTMLElement): void {
  const list = head.closest('.tl-list'), block = head.closest('.ifl-b');
  if (!list || !block) return;
  const a = list.getBoundingClientRect(), b = block.getBoundingClientRect();
  if (b.bottom > a.bottom) list.scrollTop += Math.min(b.bottom - a.bottom, b.top - a.top);
}

/** A block's own line: a press folds it. */
function Head({ id, open, icon, kind, current, label, children }: { id: string; open: boolean; icon: IconName; kind: string; current?: true; label?: string; children: ReactNode }) {
  return (
    <button type="button" className={`ifl-h${label ? ' flow' : ''}`} aria-expanded={open} aria-current={current} aria-label={label} onMouseDown={hold} title={open ? 'Hide' : 'Show'} onClick={e => { const head = e.currentTarget; flip(id); if (!open) requestAnimationFrame(() => bringUp(head)); }}>
      <Icon name={open ? 'down' : 'chev'} size={13} /><Tag icon={icon}>{kind}</Tag>{children}
    </button>
  );
}

function FlowBlock({ x, now }: { x: Flow; now: number }) {
  const { open } = useChat(), opened = useOpened(), [pick, setPick] = useState(-1), t = x.w.totals, p = progressOf(x), unfolded = useFold(x.w.id, false), name = x.w.name, time = x.w.startedAt ? ago(now - x.w.startedAt) : '';
  const phase = pick >= 0 ? x.phases[pick] : undefined, rows = phase ? phase.agents : x.agents, shown = rows.slice(0, MOST);
  const at = x.at ? `phase ${x.at.n}/${x.at.of} ${x.at.title}` : '';
  return (
    <section className="ifl-b">
      <Head id={x.w.id} open={unfolded} icon="agents" kind="workflow" current={opened('workflow', x.w.id)} label={[`Workflow ${name}`, at, `${p.done + p.failed} of ${p.of} agents done`, p.failed ? `${p.failed} failed` : '', time].filter(Boolean).join(', ')}>
        <b className="ellipsis">{name}</b>
        <span className="ifl-w">
          <span className="ifl-d num">{at && <span>{at}</span>}{p.failed > 0 && <span className="bad">{p.failed} failed</span>}</span>
          <Bar p={p} /><span className="ifl-x num">{p.of ? `${p.done + p.failed}/${p.of}` : ''}</span><span className="ifl-n num" title="Tokens, all agents">{t.tokens ? tokens(t.tokens) : ''}</span>
        </span>
        <span className="ifl-t num">{time}</span>
      </Head>
      {unfolded && (
        <div className={`ifl-g${x.phases.length ? '' : ' one'}`}>
          {x.phases.length > 0 && (
            <div className="ifl-p" role="group" aria-label={`Phases of ${name}`}>
              {x.phases.map((ph, i) => {
                const g = phaseGlyph(ph);
                return (
                  <button key={`${i} ${ph.title}`} type="button" className={`ifl-ph${ph.agents.length ? '' : ' next'}${ph.running ? ' on' : ''}`} aria-pressed={pick === i} disabled={!ph.agents.length} onMouseDown={hold} title={ph.agents.length ? (pick === i ? 'Show who is at work' : `Show everyone in ${ph.title}`) : 'Not started'} onClick={() => setPick(pick === i ? -1 : i)}>
                    <span className="ifl-i">{g ? <StateIcon state={g} title="" /> : null}</span><span className="ellipsis">{i + 1} {ph.title}</span><span className="num">{ph.agents.length ? `${ph.done}/${ph.agents.length}` : ''}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="ifl-l">
            {shown.map(a => <AgentRow key={a.id} a={a} now={now} />)}
            {!rows.length && <p className="ifl-none">Between two steps</p>}
            <button type="button" className="ifl-more" data-open onMouseDown={hold} onClick={() => open({ k: 'workflow', workflowId: x.w.id, ...(rows.length <= MOST ? {} : phase ? { phase: phase.title } : { filter: 'running' as const }) })}>{rows.length > MOST ? `${rows.length - MOST} more` : 'Open workflow'}</button>
          </div>
        </div>
      )}
    </section>
  );
}

function Block({ id, icon, kind, says, folded, children }: { id: string; icon: IconName; kind: string; says: string; folded?: boolean; children: ReactNode }) {
  const open = useFold(id, !folded);
  return (
    <section className="ifl-b">
      <Head id={id} open={open} icon={icon} kind={kind}><span className="ifl-d num"><span>{says}</span></span></Head>
      {open && <div className="ifl-l">{children}</div>}
    </section>
  );
}

export const InFlight = memo(function InFlight({ f, list }: { f: Flight; list: string /* the list it is in */ }) {
  const { host, sid } = useChat(), now = useNow(5000);
  return (
    <div className="ifl">
      {f.flows.map(x => <FlowBlock key={x.w.id} x={x} now={now} />)}
      {f.agents.length > 0 && <Block id={`${host}/${sid} agents`} icon="agents" kind="subagents" says={`${f.agents.length} active`}>{f.agents.map(a => <AgentRow key={a.id} a={a} now={now} />)}</Block>}
      {f.commands.length > 0 && <Block id={commandsOf(list)} icon="shell" kind="commands" says={`${f.commands.length} running`} folded>{f.commands.map(c => <CommandRow key={c.id} c={c} now={now} />)}</Block>}
    </div>
  );
});
