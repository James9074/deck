// Who answered, turn by turn.

import { memo, useCallback, useMemo } from 'react';
import type { ModelRef } from '@shared/types.ts';
import { useLive } from '../lib/feeds.ts';
import { tokens, when } from '../lib/format.ts';
import { useTranscript } from '../lib/transcript.ts';
import { useSession } from './data.ts';
import { answersOf, turnsOf, type Answer } from './logic.ts';
import { useLevel, useNav } from './nav.ts';
import { Boxes, Facts, Failed, ModelTag, More, Nothing, OpenRow, Section, ViewFrame } from './parts.tsx';

const MarkRow = memo(function MarkRow({ a, host, onOpen }: { a: Answer; host: string; onOpen: (id: string) => void }) {
  return <OpenRow host={host} icon={<Shape models={a.models} live={a.live} />} name={<span className="i-mtags">{a.models.length ? a.models.map(m => <ModelTag key={m.id} m={m} />) : <span className="i-quiet">{a.live ? 'Not answered yet' : 'No answer'}</span>}</span>} line={a.head} time={when(a.ts)} onOpen={() => onOpen(a.turn)} />;
}, (a, b) => a.host === b.host && a.onOpen === b.onOpen && a.a.turn === b.a.turn && a.a.live === b.a.live && a.a.head === b.a.head && a.a.models.map(m => m.id).join() === b.a.models.map(m => m.id).join());
/** Filled once somebody answered. */
function Shape({ models, live }: { models: ModelRef[]; live: boolean }) {
  return (
    <svg className={`i-mshape ${live ? 'live' : ''}`} viewBox="0 0 12 12" aria-hidden="true">
      {models.length ? <circle cx="6" cy="6" r="4.4" fill="currentColor" /> : <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth="1" opacity=".5" />}
    </svg>
  );
}

export function ModelView() {
  const nav = useNav(), { host, sid } = nav, s = useSession(host, sid);
  const t = useTranscript(host, { sid }), turns = useMemo(() => turnsOf(t.items), [t.items]);
  const answers = useMemo(() => answersOf(turns, s?.state === 'working'), [turns, s?.state]);
  // only a session that already runs: looking must never wake one
  const live = useLive(host, sid, nav.active && s?.kind === 'background' && !!s.pid && s.attachable);
  useLevel('Model');
  const open = useCallback((id: string) => nav.deeper({ k: 'turn', id }), [nav]);
  const models = s?.models ?? (s?.model ? [s.model] : []);
  return (
    <ViewFrame begin="top" firstKey={turns[0]?.id} head={<div className="insp-status"><ModelTag m={s?.model} />{s?.effort && <span>{s.effort} effort</span>}</div>}>
      <Facts rows={[
        live?.modelName ? ['Asked for', live.modelName] : null,
        models.length ? ['Answered by', <span key="a" className="i-mtags">{models.map(m => <ModelTag key={m.id} m={m} />)}</span>] : null,
        s?.contextTokens ? ['Context', <span key="c" className="num">{tokens(s.contextTokens)} tokens{s.contextPct !== undefined ? `, ${Math.round(s.contextPct)}%` : ''}</span>] : null,
      ]} />
      <Section title="Turns" right={answers.length ? <span className="num i-quiet">{answers.length}{t.hasEarlier ? '+' : ''}</span> : undefined}>
        {t.hasEarlier && <More busy={t.loading} onClick={() => void t.loadEarlier()}>Load earlier</More>}
        {t.error && <Failed again={() => void t.retry()}>{t.error}</Failed>}
        {!answers.length ? (t.loading ? <Boxes /> : <Nothing>No turns yet</Nothing>) : (
          <>
            <div className="i-marks" aria-hidden="true">{answers.map(a => <button key={a.turn} type="button" tabIndex={-1} onClick={() => open(a.turn)} title={a.models.map(m => m.label).join(', ')}><Shape models={a.models} live={a.live} /></button>)}</div>
            <div className="i-rows">{answers.map(a => <MarkRow key={a.turn} a={a} host={host} onOpen={open} />)}</div>
          </>
        )}
      </Section>
    </ViewFrame>
  );
}
