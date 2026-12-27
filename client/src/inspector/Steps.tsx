// Calls: one row each in a list, and one call in full.

import { memo, useMemo, useState } from 'react';
import type { Item, MediaRef } from '@shared/types.ts';
import { fromName } from '../chat/message.tsx';
import { ownWords } from '../chat/numbers.ts';
import { baseName, dur, when } from '../lib/format.ts';
import type { Target } from '../lib/inspect.ts';
import { useTranscript, type ToolItem } from '../lib/transcript.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { Thumb } from '../ui/Thumb.tsx';
import { AgentLine, WorkflowLine } from './Agents.tsx';
import { CodeFile, CopyButton, DiffBlock, LongText, PlusMinus } from './code.tsx';
import { useCrew, useDetail, useNow, useSession, useUntil, type Crew } from './data.ts';
import { inputParts, isImage, isOpen, linesOf, plainOutput, preview, splitFences, turnsOf, turnWith, webUrl, type InputPart } from './logic.ts';
import { bodyOf, MessageBody, MessageHead, useWho } from './Message.tsx';
import { around, useLevel, useNav } from './nav.ts';
import { Boxes, Failed, ModelTag, More, Nothing, OpenRow, Section, ViewFrame } from './parts.tsx';
import { Prose } from './Prose.tsx';

/* -------------------------------------------------------------------- rows */

const exitOf = (s: ToolItem): string | undefined => /\bexit(?:ed with)?(?: code| status)? (\d+)/i.exec(s.error ?? s.outputHead)?.[1];
/** How long a call took, or has taken so far. */
export function StepTime({ step }: { step: ToolItem }) {
  const open = isOpen(step), now = useNow(open);
  if (step.status === 'waiting') return <span className="i-need">Waiting for you</span>;
  if (open) return <>{dur(now - step.ts)}</>;
  const exit = step.status === 'error' ? exitOf(step) : undefined;
  return <>{exit && <span className="bad">exit {exit}</span>}{step.durMs !== undefined && <span>{dur(step.durMs)}</span>}</>;
}

/** One call: what it did, the first lines of what came back, and its pictures. */
export const StepRow = memo(function StepRow({ step, host, onOpen, begin }: { step: ToolItem; host: string; onOpen: (id: string) => void; begin?: boolean }) {
  const bad = step.status === 'error';
  const out = useMemo(() => (step.diff ? null : preview(bad && step.error && !step.outputHead.includes(step.error) ? `${step.error}\n${step.outputHead}` : step.outputHead, bad ? 20 : 6)), [step, bad]);
  const images = step.media.filter(isImage), more = out ? Math.max(out.more, step.outputLines - out.lines.length) : 0;
  return (
    <div className={`i-step ${bad ? 'failed' : ''}`} data-begin={begin || undefined}>
      <OpenRow host={host} mark={step.status} name={step.title} line={step.diff ? <PlusMinus add={step.diff.add} del={step.diff.del} /> : undefined} time={<StepTime step={step} />} onOpen={() => onOpen(step.id)} title={step.arg.slice(0, 400)} />
      {step.diff && <DiffPeek step={step} />}
      {out && out.lines.length > 0 && <pre className={`i-peekout ${bad ? 'bad' : ''}`}>{out.lines.join('\n')}{more > 0 && <span className="num">{`\n${more.toLocaleString('en-US')} more ${more === 1 ? 'line' : 'lines'}`}</span>}</pre>}
      {images.length > 0 && <div className="i-pics">{images.slice(0, 20).map((m, i) => <Thumb key={m.id} host={host} media={m} items={images} index={i} size="list" />)}</div>}
    </div>
  );
});
/** The first changed lines of an edit. */
function DiffPeek({ step }: { step: ToolItem }) {
  const lines = step.diff!.hunks.flatMap(h => h.lines).filter(l => l[0] !== ' ').slice(0, 6);
  if (!lines.length) return null;
  return <pre className="i-peekout i-diffpeek">{lines.map((l, i) => <span key={i} className={l[0] === '+' ? 'a' : 'd'}>{l[0] === '-' ? '−' : '+'}{l.slice(1, 300) || ' '}{'\n'}</span>)}</pre>;
}

/**
 * Items in order. `words` shows what was said between calls, as an agent's own transcript does. Agents and workflows started here show
 * as the rows they are everywhere else.
 */
export function Stream({ items, host, agentId, crew, words, beginId }: { items: readonly Item[]; host: string; agentId?: string; crew: Crew; words?: boolean; beginId?: string }) {
  const nav = useNav();
  const openStep = useMemo(() => (id: string) => nav.deeper({ k: 'step', id, ...(agentId ? { agentId } : {}) }), [nav, agentId]);
  return (
    <div className={items.length > 80 ? 'i-stream long' : 'i-stream'}>
      {items.map(it => {
        if (it.k === 'tool') {
          const a = it.agentId ? crew.byId.get(it.agentId) : undefined, w = it.workflowId ? crew.flowById.get(it.workflowId) : undefined;
          if (a) return <AgentLine key={it.id} a={a} crew={crew} host={host} />;
          if (w) return <WorkflowLine key={it.id} w={w} crew={crew} host={host} />;
          return <StepRow key={it.id} step={it} host={host} onOpen={openStep} begin={it.id === beginId} />;
        }
        if (!words) return null;
        return <Words key={it.id} it={it} begin={it.id === beginId} />;
      })}
    </div>
  );
}
const Words = memo(function Words({ it, begin }: { it: Item; begin?: boolean }) {
  switch (it.k) {
    case 'say': return it.md.trim() ? <div className="i-words" data-begin={begin || undefined}><Prose md={it.md} /></div> : null;
    case 'user': return it.text.trim() ? <div className="i-told">{it.text}</div> : null;
    case 'shell': return <div className="i-told mono">! {it.cmd}</div>;
    case 'question': return <div className="i-told">{it.questions.map(q => q.question).join(' ')}</div>;
    case 'event': return <div className="i-evline">{it.event === 'message' ? `Message from ${fromName(it.from)}: ` : ''}{it.text}</div>;
    default: return null;
  }
});

const FIRST = 100;
/** A list of calls that stays short until asked. While it runs it ends at the newest call; afterwards it starts at the first. */
export function StepList({ steps, host, agentId, crew, live }: { steps: readonly ToolItem[]; host: string; agentId?: string; crew: Crew; live: boolean }) {
  const [room, setRoom] = useState(FIRST);
  // set when the list opens: a list that keeps its first visible call never moves under you
  const [from] = useState(() => (live && steps.length > FIRST ? steps[steps.length - FIRST]!.id : undefined));
  const [early, setEarly] = useState(0);
  const start = from ? Math.max(0, steps.findIndex(s => s.id === from) - early) : 0;
  const end = from ? steps.length : Math.min(steps.length, room);
  const shown = useMemo(() => steps.slice(start, end), [steps, start, end]);
  return (
    <>
      {start > 0 && <More onClick={() => setEarly(n => n + 200)}>{start} earlier {start === 1 ? 'step' : 'steps'}</More>}
      <Stream items={shown} host={host} agentId={agentId} crew={crew} />
      {end < steps.length && <More onClick={() => setRoom(n => n + 200)}>{steps.length - end} more</More>}
    </>
  );
}

/* ------------------------------------------------------------------- group */

/** An activity line of the chat: one row per call. */
export function StepsView({ ids, agentId }: { ids: string[]; agentId?: string }) {
  const { host, sid } = useNav(), t = useTranscript(host, { sid, agentId }), crew = useCrew(host, sid);
  const want = useMemo(() => new Set(ids), [ids]);
  const steps = useMemo(() => t.items.filter((x): x is ToolItem => x.k === 'tool' && want.has(x.id)), [t.items, want]);
  const state = useUntil(t, steps.length === want.size || (steps.length > 0 && steps[0]!.id === ids[0]));
  const live = steps.some(isOpen), now = useNow(live), total = steps.reduce((n, s) => n + (isOpen(s) ? now - s.ts : s.durMs ?? 0), 0);
  const failed = steps.filter(s => s.status === 'error').length;
  useLevel(steps.length ? `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}` : undefined);
  return (
    <ViewFrame ready={state !== 'looking'} head={<div className="insp-status">{steps[0] && <span>{when(steps[0].ts)}, {dur(total)}, {steps.length} {steps.length === 1 ? 'step' : 'steps'}</span>}{failed > 0 && <span className="bad">{failed} failed</span>}</div>}>
      {!steps.length ? (state === 'looking' ? <Boxes /> : state === 'failed' ? <Failed again={() => void t.retry()}>{t.error}</Failed> : <Nothing>No longer here</Nothing>) : <Stream items={steps} host={host} agentId={agentId} crew={crew} />}
    </ViewFrame>
  );
}

/* -------------------------------------------------------------- one call */

export function StepView({ id, agentId }: { id: string; agentId?: string }) {
  const nav = useNav(), { host, sid } = nav, src = useMemo(() => ({ sid, agentId }), [sid, agentId]);
  const t = useTranscript(host, src), crew = useCrew(host, sid), session = useSession(host, sid);
  const held = useMemo(() => t.items.find((x): x is ToolItem => x.id === id && x.k === 'tool'), [t.items, id]);
  const d = useDetail(host, src, id, held);
  const item = held ?? (d.data?.item.k === 'tool' ? d.data.item : undefined);
  const ids = useSiblings(t.items, id, nav.parent);
  const [prev, next] = around(ids, ids.indexOf(id), (x): Target => ({ k: 'step', id: x, ...(agentId ? { agentId } : {}) }));
  const other = item ? undefined : d.data?.item ?? t.items.find(x => x.id === id), message = other?.k === 'event' && other.event === 'message' ? other : undefined, who = useWho(message);
  useLevel(item ? item.title : message ? `Message from ${who}` : undefined, prev, next);

  if (message) return <ViewFrame head={<MessageHead item={message} body={d.data ? bodyOf(d.data.output) : ''} />}><MessageBody item={message} d={d} /></ViewFrame>;
  if (!item) {
    return (
      <ViewFrame head={other && <div className="insp-status"><span className="num">{when(other.ts)}</span>{other.k === 'say' && <ModelTag m={other.model} />}</div>}>
        {other?.k === 'say' ? <Said md={other.md} /> : other?.k === 'user' ? <div className="i-asked">{ownWords(other.text, other.media)}</div> : d.loading || (t.loading && !d.gone) ? <Boxes /> : d.error && !d.gone ? <Failed again={d.again}>{d.error}</Failed> : <Nothing>No longer here</Nothing>}
      </ViewFrame>
    );
  }
  const open = isOpen(item), parts = inputParts(item.tool, d.data?.input ?? (item.inputHead || undefined)).filter(p => !(item.diff && /^(old_string|new_string|content|edits|new_source)$/.test(p.name)));
  const images = item.media.filter(isImage), files = [...new Set([...(item.diff ? [item.diff.path] : []), ...item.files.filter(f => f.startsWith('/'))])];
  const a = item.agentId ? crew.byId.get(item.agentId) : undefined, w = item.workflowId ? crew.flowById.get(item.workflowId) : undefined;
  const output = d.data?.output ?? '';
  return (
    <ViewFrame head={
      <div className="insp-status">
        <StateIcon state={item.status} /><span>{when(item.ts)}</span><span className="num i-stime"><StepTime step={item} /></span>
        {item.background && <span>In the background</span>}
      </div>}>
      {item.status === 'error' && item.error && <p className="i-errline">{item.error}</p>}
      <Input parts={parts} busy={d.loading && !d.data} tool={item.tool} />
      {item.diff && <Section title="Changes" right={<PlusMinus add={item.diff.add} del={item.diff.del} />}><DiffBlock diff={item.diff} /></Section>}
      {images.length > 0 && <Section title="Images"><div className="i-pics">{images.map((m, i) => <Thumb key={m.id} host={host} media={m} items={images} index={i} size="list" alt={m.name} />)}</div></Section>}
      {a && <Section title="Agent"><AgentLine a={a} crew={crew} host={host} /></Section>}
      {w && <Section title="Workflow"><WorkflowLine w={w} crew={crew} host={host} /></Section>}
      {item.pr && <PrBlock pr={item.pr} branch={session?.branch} />}
      {open ? <Nothing>{item.status === 'waiting' ? 'It has not run. Claude is waiting for you' : 'No output yet. It comes when this ends'}</Nothing>
        : d.data ? <Output text={output} cut={d.data.outputTruncated} bad={item.status === 'error'} media={images} />
        : d.error ? <Failed again={d.again}>{d.gone ? 'No longer here' : d.error}</Failed>
        : <Section title="Output"><Boxes rows={4} h={18} /></Section>}
      {files.length > 0 && <Section title="Files">{files.map(f => <OpenRow key={f} host={host} icon={<Icon name="file" size={14} />} name={baseName(f)} line={f} mono onOpen={() => nav.deeper({ k: 'file', path: f, tab: item.diff ? 'diff' : 'file' })} />)}</Section>}
      {d.data && <Raw value={{ item: d.data.item, input: d.data.input, ...(d.data.output ? { output: d.data.output } : {}) }} />}
    </ViewFrame>
  );
}

/** A message in full: code is not cut short here. */
function Said({ md }: { md: string }) {
  const parts = useMemo(() => splitFences(md), [md]);
  return <>{parts.map((p, i) => (p.k === 'md' ? <div className="i-words" key={i}><Prose md={p.text} /></div> : <Section key={i} title={p.lang ?? 'Code'} right={<CopyButton text={() => p.text} label="Copy the code" />}><CodeFile text={p.text} lang={p.lang} /></Section>))}</>;
}

/** The calls beside this one: those of the list it was opened from, else of its turn. */
function useSiblings(items: readonly Item[], id: string, parent: Target | undefined): string[] {
  return useMemo(() => {
    if (parent?.k === 'steps') return parent.ids;
    const steps = items.filter((x): x is ToolItem => x.k === 'tool');
    if (parent?.k === 'agent') return steps.map(s => s.id);
    return turnWith(turnsOf(items), id)?.steps.map(s => s.id) ?? steps.map(s => s.id);
  }, [items, id, parent]);
}

function Input({ parts, busy, tool }: { parts: InputPart[]; busy: boolean; tool: string }) {
  const shell = /^(Bash|PowerShell)$/.test(tool);
  if (!parts.length) return null;
  const lines = parts.filter((p): p is Extract<InputPart, { k: 'line' }> => p.k === 'line'), blocks = parts.filter((p): p is Extract<InputPart, { k: 'block' }> => p.k === 'block');
  const main = shell ? blocks.find(p => p.name === 'command') : undefined, rest = blocks.filter(p => p !== main);
  return (
    <Section title={shell ? 'Command' : 'Input'} right={blocks[0] && !busy ? <CopyButton text={() => (main ?? blocks[0]!).text} label="Copy the input" /> : undefined}>
      {main && <LongText text={main.text} lang={main.lang} />}
      {lines.length > 0 && <dl className={main ? 'i-facts after' : 'i-facts'}>{lines.map(p => <div key={p.name}><dt>{p.name.replace(/_/g, ' ')}</dt><dd className={/description|subject|title/.test(p.name) ? undefined : 'mono'}>{p.value}</dd></div>)}</dl>}
      {rest.map(p => <div key={p.name}>{(blocks.length > 1 || lines.length > 0) && p.name && <h4 className="i-blk">{p.name.replace(/_/g, ' ')}</h4>}<LongText text={p.text} lang={p.lang} /></div>)}
    </Section>
  );
}
function Output({ text, cut, bad, media }: { text: string; cut: boolean; bad: boolean; media: MediaRef[] }) {
  const body = useMemo(() => plainOutput(text), [text]), n = body.trim() ? linesOf(body).length : 0;
  if (!n) return media.length ? null : <Section title="Output"><p className="i-quiet">It wrote nothing</p></Section>;
  return (
    <Section title="Output" right={<><span className="num i-quiet">{n.toLocaleString('en-US')} {n === 1 ? 'line' : 'lines'}</span><CopyButton text={() => text} label="Copy the output" /></>}>
      <LongText text={body} tone={bad ? 'bad' : undefined} />
      {cut && <p className="i-quiet">The record kept only the first part</p>}
    </Section>
  );
}
function Raw({ value }: { value: unknown }) {
  const [open, set] = useState(false);
  const text = useMemo(() => (open ? JSON.stringify(value, null, 2) : ''), [open, value]);
  return (
    <section className="i-isec i-raw">
      <h3><button type="button" className="i-minib" aria-expanded={open} onClick={() => set(o => !o)}>Raw record</button>{open && <CopyButton text={() => text} label="Copy the raw record" />}</h3>
      {open && <LongText text={text} lang="json" />}
    </section>
  );
}

/** A pull request the call opened. */
export function PrBlock({ pr, branch }: { pr: { n: number; url: string; repo?: string }; branch?: string }) {
  const href = webUrl(pr.url);
  return (
    <Section title={`Opened PR #${pr.n}`}>
      <dl className="i-facts">
        {pr.repo && <div><dt>Repo</dt><dd>{pr.repo}</dd></div>}
        {branch && <div><dt>Branch</dt><dd className="mono">{branch}</dd></div>}
      </dl>
      {href ? <a className="btn i-prlink" href={href} target="_blank" rel="noopener noreferrer"><Icon name="link" size={14} /><span className="ellipsis">{href.replace(/^https?:\/\//, '')}</span></a> : <p className="i-quiet mono">{pr.url}</p>}
    </Section>
  );
}
