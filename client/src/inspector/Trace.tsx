// A turn as it happened: every call at its own time and length, in three lanes, so calls that overlapped look like it.

import { memo, useMemo } from 'react';
import type { AgentSummary } from '@shared/types.ts';
import { dur, time } from '../lib/format.ts';
import type { ToolItem } from '../lib/transcript.ts';
import { useNow } from './data.ts';
import { isOpen, kindOf, marksOf, mergeMarks, spanOf, type StepKind } from './logic.ts';

const WORDS: Record<StepKind, [one: string, many: string]> = { read: ['read', 'reads'], edit: ['edit', 'edits'], command: ['command', 'commands'], agent: ['agent', 'agents'] };

export const TraceBar = memo(function TraceBar({ steps, start, end, live, agents, onOpen }: {
  steps: readonly ToolItem[]; start: number; end: number; live: boolean; agents: ReadonlyMap<string, AgentSummary>; onOpen: (id: string) => void;
}) {
  const now = useNow(live);
  const marks = useMemo(() => marksOf(steps, live ? now : end, agents), [steps, live, live ? now : end, agents]);
  const span = spanOf(marks, start, live ? now : end, live), width = span.end - span.start;
  const shown = useMemo(() => mergeMarks(marks, span), [marks, span.start, span.end]);
  const title = useMemo(() => new Map(steps.map(s => [s.id, s.title])), [steps]);
  const kinds = useMemo(() => { const n: Record<StepKind, number> = { read: 0, edit: 0, command: 0, agent: 0 }; for (const s of steps) n[kindOf(s)]++; return n; }, [steps]);
  const failed = steps.reduce((n, s) => n + (s.status === 'error' ? 1 : 0), 0);
  if (!steps.length) return null;
  const words = [...(Object.keys(WORDS) as StepKind[]).filter(k => kinds[k]).map(k => `${kinds[k].toLocaleString('en-US')} ${WORDS[k][kinds[k] === 1 ? 0 : 1]}`), ...(failed ? [`${failed} failed`] : [])];
  const lanes = 1 + Math.max(0, ...marks.map(m => m.lane)), pct = (t: number) => `${(Math.max(0, t - span.start) / width) * 100}%`;
  return (
    <div className="i-trace">
      <div className="tr-bar" style={{ ['--lanes' as string]: lanes }} role="img" aria-label={`${words.join(', ')}, over ${dur((live ? now : end) - start)}`}>
        {live && <i className="tr-now" style={{ left: pct(now) }} />}
        {shown.map(m => (
          <i key={m.id} className={`tr-m k-${m.kind} ${m.failed ? 'failed' : ''} ${m.open ? 'open' : ''} ${m.over ? 'over' : ''}`} style={{ left: pct(m.start), width: `max(3px, ${((m.end - m.start) / width) * 100}%)`, top: `calc(${m.lane} * var(--lane))` }}
            title={title.get(m.id) ?? ''} onClick={() => onOpen(m.id)} />
        ))}
      </div>
      <div className="tr-axis num" aria-hidden="true"><span>{time(span.start)}</span><span className="tr-key">{(Object.keys(WORDS) as StepKind[]).filter(k => kinds[k]).map(k => <span key={k}><i className={`k-${k}`} />{kinds[k].toLocaleString('en-US')} {WORDS[k][kinds[k] === 1 ? 0 : 1]}</span>)}{failed > 0 && <span className="bad"><i className="failed" />{failed} failed</span>}</span><span>{time(span.end)}</span></div>
    </div>
  );
});
export const anyOpen = (steps: readonly ToolItem[]): boolean => steps.some(isOpen);
