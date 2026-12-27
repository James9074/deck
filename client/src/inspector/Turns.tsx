// Turns: the list, and one turn with its trace, its steps and what it made.

import { memo, useCallback, useMemo } from 'react';
import type { FileTouch, MediaRef } from '@shared/types.ts';
import { ownWords } from '../chat/numbers.ts';
import { dur, when } from '../lib/format.ts';
import type { InspectTab, Target } from '../lib/inspect.ts';
import { placeIn, useTranscript, type ToolItem } from '../lib/transcript.ts';
import { fork, forkKey, useForking } from '../dialogs/fork.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { AgentRows } from './Agents.tsx';
import { ChangesBody } from './Changes.tsx';
import { useCrew, useMadeCalm, useNow, useSession, useUntil, type Made } from './data.ts';
import { ImagesBody, useImageCount } from './Images.tsx';
import { findTurn, firstLine, isChange, isOpen, tally, turnsOf, type Turn } from './logic.ts';
import { around, useLevel, useNav } from './nav.ts';
import { Boxes, Clamp, Failed, ModelTag, More, Nothing, OpenRow, tabsFor, ViewFrame } from './parts.tsx';
import { StepList } from './Steps.tsx';
import { anyOpen, TraceBar } from './Trace.tsx';

/* -------------------------------------------------------------------- list */

type Feed = ReturnType<typeof useTranscript>;
const textOf = (t: Turn): string => t.heads.map(h => ownWords(h.text, h.media)).filter(Boolean).join('\n\n');
const headOf = (t: Turn): string => firstLine(textOf(t)) || (t.heads.some(h => h.media.length) ? 'An image' : 'A message');

const TurnRow = memo(function TurnRow({ t, host, live, onOpen }: { t: Turn; host: string; live: boolean; onOpen: (t: Turn) => void }) {
  const now = useNow(live), n = useMemo(() => tally(t.steps), [t.steps]), cut = t.items.some(i => i.k === 'event' && i.event === 'interrupted');
  const bits = [when(t.start), t.steps.length ? `${t.steps.length.toLocaleString('en-US')} ${t.steps.length === 1 ? 'step' : 'steps'}` : '', n.agents.length ? `${n.agents.length} ${n.agents.length === 1 ? 'agent' : 'agents'}` : '', n.images ? `${n.images} ${n.images === 1 ? 'image' : 'images'}` : '', n.add || n.del ? `+${n.add} −${n.del}` : ''].filter(Boolean);
  return (
    <div className="i-turn">
      <OpenRow host={host} mark={live ? 'working' : cut ? 'stopped' : 'done'} name={headOf(t)} time={dur(live ? now - t.start : t.durMs ?? Math.max(0, t.end - t.start))} onOpen={() => onOpen(t)} />
      <p className="i-turn-m num">{bits.join(', ')}{n.failed > 0 && <span className="bad">{n.failed} failed</span>}</p>
    </div>
  );
}, (a, b) => a.live === b.live && a.host === b.host && a.onOpen === b.onOpen && a.t.id === b.t.id && a.t.items.length === b.t.items.length && a.t.heads.length === b.t.heads.length && a.t.ended === b.t.ended && a.t.end === b.t.end && a.t.items.at(-1) === b.t.items.at(-1));

/** Every turn we hold, oldest first. Choosing one opens it and scrolls the chat there. */
export function TurnListBody({ t, turns, working }: { t: Feed; turns: Turn[]; working: boolean }) {
  const nav = useNav(), { host } = nav;
  const open = useCallback((x: Turn) => { nav.toChat({ item: x.id }); nav.deeper({ k: 'turn', id: x.id }); }, [nav]);
  if (!turns.length) return t.loading ? <Boxes h={52} /> : t.error ? <Failed again={() => void t.retry()}>{t.error}</Failed> : <Nothing>No turns yet</Nothing>;
  return (
    <>
      {t.hasEarlier && <More busy={t.loading} onClick={() => void t.loadEarlier()}>Load earlier</More>}
      {t.error && <Failed again={() => void t.retry()}>{t.error}</Failed>}
      <div className="i-rows">{turns.map((x, i) => <TurnRow key={x.id} t={x} host={host} live={working && i === turns.length - 1 && !x.ended} onOpen={open} />)}</div>
    </>
  );
}

/* ---------------------------------------------------------------- one turn */

/** What a turn made: the feed's entries whose calls are in it. */
function madeBy(made: Made, t: Turn | undefined, agentIds: ReadonlySet<string>): Made {
  if (!t) return made;
  const ids = new Set<string>([...t.steps.map(s => s.id), ...t.heads.map(h => h.id)]);
  const media = made.media.filter((m: MediaRef) => (m.itemId && ids.has(m.itemId)) || (m.source.agentId && agentIds.has(m.source.agentId)));
  const own = new Set(media.map(m => m.id));
  for (const s of t.steps) for (const m of s.media) if (!own.has(m.id)) { own.add(m.id); media.push(m); } // the feed can be a moment behind
  const files = made.files.filter((f: FileTouch) => f.itemIds.some(i => ids.has(i)) || f.sources.some(s => s.agentId && agentIds.has(s.agentId)));
  return { ...made, media, files };
}

function ForkTurn({ host, sid, at }: { host: string; sid: string; at: string }) {
  const mine = useForking(s => s.at === forkKey(host, sid, at)), any = useForking(s => s.at !== null);
  return <button type="button" className="i-fork" disabled={any} title="A new session with everything up to the end of this turn" onClick={() => void fork(host, sid, at)}>{mine ? <StateIcon state="working" title="" /> : <Icon name="branch" size={14} />}{mine ? 'Forking' : 'Fork from here'}</button>;
}

export function TurnView({ id, tab = 'steps' }: { id: string; tab?: InspectTab }) {
  const nav = useNav(), { host, sid } = nav, session = useSession(host, sid);
  const t = useTranscript(host, { sid }), crew = useCrew(host, sid), made = useMadeCalm(host, sid);
  const turns = useMemo(() => turnsOf(t.items), [t.items]), at = findTurn(turns, id), turn = turns[at];
  const state = useUntil(t, !!turn);
  const [prev, next] = around(turns, at, (x): Target => ({ k: 'turn', id: x.id, ...(tab === 'steps' ? {} : { tab }) }));
  useLevel(turn ? headOf(turn) : undefined, prev, next);

  const live = !!turn && at === turns.length - 1 && !turn.ended && (session?.state === 'working' || session?.state === 'needs' || anyOpen(turn.steps)), now = useNow(live);
  const n = useMemo(() => (turn ? tally(turn.steps) : null), [turn]);
  const agents = useMemo(() => (n ? n.agents.map(x => crew.byId.get(x)).filter(x => !!x) : []), [n, crew.byId]);
  const flows = useMemo(() => (n ? n.workflows.map(x => crew.flowById.get(x)).filter(x => !!x) : []), [n, crew.flowById]);
  const ids = useMemo(() => new Set([...agents.map(a => a.id), ...crew.agents.filter(a => a.workflowId && flows.some(w => w.id === a.workflowId)).map(a => a.id)]), [agents, flows, crew.agents]);
  const mine = useMemo(() => madeBy(made, turn, ids), [made, turn, ids]);
  const nChanges = useMemo(() => mine.files.filter(isChange).length, [mine.files]), nImages = useImageCount(mine, null);
  const openStep = useCallback((x: string) => nav.deeper({ k: 'step', id: x }), [nav]);
  const spent = agents.reduce((s, a) => s + (a.tokens ?? 0), 0);

  if (!turn || !n) {
    return <ViewFrame>{state === 'looking' ? <Boxes /> : state === 'failed' ? <Failed again={() => void t.retry()}>{t.error}</Failed> : <Nothing>No longer here</Nothing>}</ViewFrame>;
  }
  const text = textOf(turn), length = live ? now - turn.start : turn.durMs ?? Math.max(0, turn.end - turn.start);
  const tabs = tabsFor({ steps: true, agents: agents.length + flows.length, changes: nChanges, images: nImages }, tab);
  return (
    <ViewFrame tabs={tabs} tab={tab} onTab={(to: InspectTab) => nav.replace({ k: 'turn', id, tab: to })} begin={tab === 'images' ? 'mark' : 'top'} follow={tab === 'steps' && live}
      head={
        <div className="insp-status">
          {live && <StateIcon state="working" />}
          <span className="num">{when(turn.start)}, {dur(length)}, {turn.steps.length.toLocaleString('en-US')} {turn.steps.length === 1 ? 'step' : 'steps'}</span>
          {n.failed > 0 && <span className="bad num">{n.failed} failed</span>}
          {turn.models.map(m => <ModelTag key={m.id} m={m} />)}
          {spent > 0 && <span className="num">{Math.round(spent / 1000).toLocaleString('en-US')}k tokens in agents</span>}
          {!live && placeIn(turn.items) && <ForkTurn host={host} sid={sid} at={placeIn(turn.items)!} />}
        </div>}>
      {tab === 'steps' ? (
        <>
          {text && <div className="i-asked"><Clamp text={text} lines={3} /></div>}
          <TraceBar steps={turn.steps} start={turn.start} end={Math.max(turn.end, turn.start + (turn.durMs ?? 0))} live={live} agents={crew.byId} onOpen={openStep} />
          {turn.steps.length ? <StepList key={id} steps={turn.steps as ToolItem[]} host={host} crew={crew} live={live} /> : <Nothing>{live ? 'No steps yet' : 'It answered without taking any steps'}</Nothing>}
          {live && turn.steps.length > 0 && !turn.steps.some(isOpen) && session?.state === 'working' && <p className="i-evline">Thinking</p>}
        </>
      ) : tab === 'agents' ? <AgentRows agents={agents} workflows={flows} crew={crew} host={host} />
        : tab === 'changes' ? <ChangesBody scope={null} made={mine} crew={crew} part />
        : <ImagesBody scope={null} made={mine} crew={crew} />}
    </ViewFrame>
  );
}
