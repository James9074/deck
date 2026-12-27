// The person's own ! command, and what Claude is waiting for.

import { useMemo } from 'react';
import type { Item } from '@shared/types.ts';
import { openShell } from '../app/overlays.ts';
import { baseName, dur, when } from '../lib/format.ts';
import type { Target } from '../lib/inspect.ts';
import { useTranscript, type ToolItem } from '../lib/transcript.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { CopyButton, LongText, PlusMinus } from './code.tsx';
import { useDetail, useMadeCalm, useNow, useOnline, useSession, useUntil } from './data.ts';
import { isChange, isOpen, linesOf, plainOutput } from './logic.ts';
import { around, useLevel, useNav } from './nav.ts';
import { Boxes, Failed, Nothing, OpenRow, Section, ViewFrame } from './parts.tsx';
import { StepRow } from './Steps.tsx';

type Shell = Extract<Item, { k: 'shell' }>;

export function CommandView({ id, agentId }: { id: string; agentId?: string }) {
  const nav = useNav(), { host, sid } = nav, s = useSession(host, sid), online = useOnline(host);
  const t = useTranscript(host, { sid, agentId }), all = useMemo(() => t.items.filter((x): x is Shell => x.k === 'shell'), [t.items]);
  const at = all.findIndex(x => x.id === id), held = all[at], state = useUntil(t, !!held);
  const d = useDetail(host, { sid, agentId }, held && !held.running && !held.truncated ? null : id, held);
  const item = held ?? (d.data?.item.k === 'shell' ? d.data.item : undefined), now = useNow(!!item?.running);
  const [prev, next] = around(all, at, (x): Target => ({ k: 'command', id: x.id, ...(agentId ? { agentId } : {}) }));
  useLevel(item ? `! ${item.cmd.split('\n')[0]!}` : undefined, prev, next);
  if (!item) return <ViewFrame>{state === 'looking' || d.loading ? <Boxes /> : <Nothing>No longer here</Nothing>}</ViewFrame>;
  const out = plainOutput(d.data?.output && item.truncated ? d.data.output : item.stdout), err = item.truncated && d.data?.output ? '' : plainOutput(item.stderr);
  const n = (out.trim() ? linesOf(out).length : 0) + (err.trim() ? linesOf(err).length : 0);
  return (
    <ViewFrame head={<div className="insp-status"><StateIcon state={item.running ? 'running' : 'ok'} /><span className="num">{when(item.ts)}{item.running ? `, ${dur(now - item.ts)}` : ''}</span><span className="i-sp" /><button type="button" className="i-minib" disabled={!online || !s} onClick={() => openShell({ host, cwd: s?.cwd })}><Icon name="shell" size={13} />Shell here</button></div>}>
      <Section title="Command" right={<CopyButton text={() => item.cmd} label="Copy the command" />}><LongText text={item.cmd} lang="bash" /></Section>
      {item.running && !n ? <Nothing>No output yet. It comes when this ends</Nothing>
        : !n ? <Section title="Output"><p className="i-quiet">It wrote nothing</p></Section>
        : (
          <Section title="Output" right={<><span className="num i-quiet">{n.toLocaleString('en-US')} {n === 1 ? 'line' : 'lines'}</span><CopyButton text={() => [out, err].filter(Boolean).join('\n')} label="Copy the output" /></>}>
            {out.trim() && <LongText text={out} />}
            {err.trim() && <LongText text={err} tone="bad" />}
            {item.truncated && d.error && <Failed again={d.again}>{d.error}</Failed>}
            {item.truncated && !d.data && d.loading && <Boxes rows={2} h={18} />}
            {d.data?.outputTruncated && <p className="i-quiet">The record kept only the first part</p>}
          </Section>
        )}
    </ViewFrame>
  );
}

export function PromptView() {
  const nav = useNav(), { host, sid } = nav, s = useSession(host, sid), t = useTranscript(host, { sid }), made = useMadeCalm(host, sid);
  useLevel('Waiting for you');
  const step = useMemo(() => t.items.findLast((x): x is ToolItem => x.k === 'tool' && x.status === 'waiting') ?? t.items.findLast((x): x is ToolItem => x.k === 'tool' && isOpen(x)), [t.items]);
  // what you last told it: a message, or an answer to a question
  const since = useMemo(() => t.items.findLast(x => x.k === 'user' || (x.k === 'question' && !!x.answers))?.ts ?? 0, [t.items]);
  const files = useMemo(() => made.files.filter(f => isChange(f) && f.lastTs > since).sort((a, b) => a.firstTs - b.firstTs), [made.files, since]);
  const openStep = useMemo(() => (id: string) => nav.deeper({ k: 'step', id }), [nav]);
  const q = s?.needs?.questions ?? [];
  if (s && s.state !== 'needs') return <ViewFrame><Nothing>Claude is not waiting for you</Nothing></ViewFrame>;
  return (
    <ViewFrame head={<div className="insp-status"><StateIcon state="needs" /><span className="i-need">Claude needs your answer</span></div>}>
      {q.length ? q.map((x, i) => (
        <section className="i-isec" key={i}>
          <p className="i-qtext">{x.question}</p>
          <ul className="i-opts">{x.options.map(o => <li key={o.label}><b>{o.label}</b>{o.description && <span>{o.description}</span>}</li>)}</ul>
        </section>
      )) : s?.needs && <p className="i-qtext">{s.needs.summary}</p>}
      {step && <Section title="Step"><StepRow step={step} host={host} onOpen={openStep} /></Section>}
      {files.length > 0 && (
        <Section title={`${files.length} ${files.length === 1 ? 'file' : 'files'} changed since your last answer`}>
          <div className="i-rows">{files.map(f => <OpenRow key={f.path} host={host} icon={<Icon name="file" size={14} />} name={baseName(f.path)} line={f.display} time={<PlusMinus add={f.add} del={f.del} />} onOpen={() => nav.deeper({ k: 'file', path: f.path, tab: 'diff' })} />)}</div>
        </Section>
      )}
    </ViewFrame>
  );
}
