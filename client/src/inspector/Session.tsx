// A session: its summary, and the same tabs everything else has.

import { useMemo, type ReactNode } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { bytes, tokens, when } from '../lib/format.ts';
import { remoteOff, remoteOn, useTurning } from '../chat/remote.ts';
import { updateFor } from '../dialogs/restart.ts';
import { keyOf } from '../lib/drafts.ts';
import { SessionUsage } from '../usage/SessionUsage.tsx';
import type { InspectTab } from '../lib/inspect.ts';
import { hostOf, STATE_NAME, useDeck } from '../lib/store.ts';
import { useTranscript } from '../lib/transcript.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { Thumb } from '../ui/Thumb.tsx';
import { AgentLine, AgentRows, topAgents, WorkflowLine } from './Agents.tsx';
import { ChangesBody, useChangeCount } from './Changes.tsx';
import { CopyButton, PlusMinus } from './code.tsx';
import { useChanges, useCrew, useMadeCalm, useSession, type Crew, type Made } from './data.ts';
import { FilesBody } from './Files.tsx';
import { ImagesBody, useImageCount } from './Images.tsx';
import { cellsOf, changeSet, isImage, turnsOf } from './logic.ts';
import { useLevel, useNav } from './nav.ts';
import { Facts, ModelTag, More, Nothing, OpenRow, Section, tabsFor, ViewFrame, Waiting } from './parts.tsx';
import { TodoBody, todoTab } from './Todo.tsx';
import { TurnListBody } from './Turns.tsx';

export function SessionView({ tab = 'summary' }: { tab?: InspectTab }) {
  const nav = useNav(), { host, sid } = nav, s = useSession(host, sid), loaded = useDeck(d => d.hosts.find(h => h.id === host)?.loaded ?? false);
  const crew = useCrew(host, sid), made = useMadeCalm(host, sid);
  const nChanges = useChangeCount(made, null), nImages = useImageCount(made, null), tops = useMemo(() => topAgents(crew), [crew]);
  useLevel(s?.name);
  const go = (to: InspectTab) => nav.replace({ k: 'session', tab: to });
  if (!s) return <ViewFrame>{loaded ? <Nothing>No longer here</Nothing> : <Waiting />}</ViewFrame>;
  const tabs = tabsFor({ summary: true, turns: true, agents: tops.length + crew.workflows.length, changes: nChanges, images: nImages, todo: todoTab(s.tasks), files: true }, tab);
  const head = <div className="insp-status"><StateIcon state={s.state} /><span>{STATE_NAME[s.state]}</span><span className="ellipsis i-quiet i-grow">{s.line}</span><ModelTag m={s.model} /></div>;
  if (tab === 'turns') return <TurnsTab s={s} tabs={tabs} go={go} head={head} />;
  return (
    <ViewFrame tabs={tabs} tab={tab} onTab={go} head={head} begin={tab === 'images' ? 'mark' : 'top'} ready={tab === 'images' ? made.loaded : true} wide={tab === 'images'}>
      {tab === 'summary' ? <Summary s={s} crew={crew} made={made} go={go} />
        : tab === 'agents' ? (crew.loaded ? <AgentRows agents={tops} workflows={crew.workflows} crew={crew} host={host} /> : <Waiting />)
        : tab === 'changes' ? <ChangesBody scope={null} made={made} crew={crew} />
        : tab === 'images' ? <ImagesBody scope={null} made={made} crew={crew} />
        : tab === 'todo' ? <TodoBody s={s} />
        : <FilesBody />}
    </ViewFrame>
  );
}

function TurnsTab({ s, tabs, go, head }: { s: SessionSummary; tabs: ReturnType<typeof tabsFor>; go: (t: InspectTab) => void; head: ReactNode }) {
  const { host, sid } = useNav(), t = useTranscript(host, { sid }), turns = useMemo(() => turnsOf(t.items), [t.items]);
  return (
    <ViewFrame tabs={tabs} tab="turns" onTab={go} head={head} begin="end" ready={turns.length > 0 || !t.loading} follow firstKey={turns[0]?.id}>
      <TurnListBody t={t} turns={turns} working={s.state === 'working' || s.state === 'needs'} />
    </ViewFrame>
  );
}

const MODES: Record<string, string> = { default: 'Ask', acceptEdits: 'Accept edits', auto: 'Auto', plan: 'Plan', bypassPermissions: 'Bypass permissions', dontAsk: 'Don’t ask' };
const SIX = 6;
function RemoteFact({ s }: { s: SessionSummary }) {
  const off = useDeck(d => remoteOff(d, s)), busy = useTurning(x => !!x.by[keyOf(s.host, s.sid)]);
  return s.remote ? 'On' : <span className="i-two">Off{off === 'here' && <button type="button" className="i-linkish" data-row aria-disabled={busy} onClick={() => void remoteOn(s)}>{busy ? 'Turning on' : 'Turn on'}</button>}</span>;
}

function Summary({ s, crew, made, go }: { s: SessionSummary; crew: Crew; made: Made; go: (t: InspectTab) => void }) {
  const nav = useNav(), { host, sid } = nav, hostName = useDeck(d => d.hosts.find(h => h.id === host)?.name ?? host), proc = useDeck(d => d.hosts.find(h => h.id === host)?.info?.sessions?.find(x => x.sid === sid));
  const ch = useChanges(host, sid, s.cwd, made.files, nav.active), to = useDeck(d => updateFor(s, hostOf(d, host)));
  const set = useMemo(() => changeSet({ net: ch.checked && !ch.error ? ch.net : undefined, gitRoot: ch.gitRoot, files: made.files, scope: null }), [ch.checked, ch.error, ch.net, ch.gitRoot, made.files]);
  const images = useMemo(() => made.media.filter(isImage).sort((a, b) => a.ts - b.ts), [made.media]), cells = useMemo(() => cellsOf(images), [images]);
  const newest = useMemo(() => [...cells].sort((a, b) => a.media.ts - b.media.ts).slice(-SIX).map(c => c.media), [cells]);
  const busy = useMemo(() => crew.agents.filter(a => !a.workflowId && (a.status === 'running' || a.status === 'failed')), [crew.agents]);
  const flows = useMemo(() => crew.workflows.filter(w => w.status === 'running' || w.status === 'failed' || w.totals.failed > 0), [crew.workflows]);
  const rows = flows.length + busy.length, shownAgents = busy.slice(0, Math.max(0, 8 - flows.length));
  const n = set.basis === 'git' ? set.net.length : set.recorded.length, pct = s.contextPct;
  return (
    <>
      {newest.length > 0 && (
        <Section title="Images" right={cells.length > newest.length ? <button type="button" className="i-minib" data-row onClick={() => go('images')}>All {cells.length}<Icon name="chev" size={12} /></button> : undefined}>
          <div className="i-six">{newest.map((m, i) => <Thumb key={m.path ?? m.id} host={host} media={m} items={newest} index={i} size="tile" alt={m.name} />)}</div>
        </Section>
      )}
      {rows > 0 && (
        <Section title="Agents">
          <div className="i-rows">
            {flows.slice(0, 8).map(w => <WorkflowLine key={w.id} w={w} crew={crew} host={host} />)}
            {shownAgents.map(a => <AgentLine key={a.id} a={a} crew={crew} host={host} />)}
          </div>
          {rows > Math.min(8, flows.length) + shownAgents.length && <More onClick={() => go('agents')}>{rows - Math.min(8, flows.length) - shownAgents.length} more</More>}
        </Section>
      )}
      {n > 0 && (
        <Section title="Changes">
          <div className="i-rows"><OpenRow host={host} icon={<Icon name="diff" size={14} />} name={set.basis === 'git' ? `Net result, ${n} ${n === 1 ? 'file' : 'files'}` : `From recorded edits, ${n} ${n === 1 ? 'file' : 'files'}`} time={<PlusMinus add={set.add} del={set.del} />} onOpen={() => go('changes')} /></div>
        </Section>
      )}
      <Section title="Tokens"><SessionUsage host={host} session={s} /></Section>
      <Section title="Details">
        {pct !== undefined && <div className="i-ctx"><span className="num">Context {Math.round(pct)}% used{s.contextTokens ? <span className="i-quiet">, {tokens(s.contextTokens)} tokens</span> : null}</span><span className="bar" aria-hidden="true"><i className={pct > 80 ? 'hot' : ''} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} /></span></div>}
        <Facts rows={[
          ['Model', <button key="m" type="button" className="i-linkish" data-row onClick={() => nav.deeper({ k: 'model' })}>{s.model ? <ModelTag m={s.model} /> : 'Not known yet'}</button>],
          s.effort ? ['Effort', s.effort] : null,
          s.permissionMode ? ['Permissions', MODES[s.permissionMode] ?? s.permissionMode] : null,
          ['Folder', <button key="f" type="button" className="i-linkish mono" data-row title={s.cwd} onClick={() => go('files')}>{s.cwdDisplay}</button>],
          s.branch ? ['Branch', <span key="b" className="mono">{s.branch}</span>] : null,
          ['Host', hostName],
          s.remote !== undefined ? ['Remote Control', <RemoteFact key="r" s={s} />] : null, // between plain rows: on touch two buttons take each other's taps
          s.version ? ['Claude Code', <span key="v" className="num">{s.version}{to && `, ${to} after a restart`}</span>] : null,
          proc ? ['Using', <span key="u" className="num">{Math.round(proc.cpu)}% of one core, {bytes(proc.mem)}</span>] : null,
          ['Started', <span key="s" className="num">{when(s.startedAt)}</span>],
          ['Last activity', <span key="l" className="num">{when(s.updatedAt)}</span>],
          s.queued ? ['Queued', <span key="q" className="num">{s.queued}</span>] : null,
          ['Session ID', <span key="i" className="i-idrow"><span className="mono ellipsis">{s.sid}</span><CopyButton bare text={() => s.sid} label="Copy session ID" /></span>],
        ]} />
      </Section>
    </>
  );
}
