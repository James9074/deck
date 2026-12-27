// What changed: the net diff from the box, one row per file, and one file's diff edit by edit.

import { memo, useMemo, useRef, useState } from 'react';
import type { FileTouch, SourceRef } from '@shared/types.ts';
import { baseName, when } from '../lib/format.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { openMenuFor } from '../ui/Menu.tsx';
import { DiffBlock, PlusMinus } from './code.tsx';
import { findItem, useAsk, useChanges, useCrew, useMadeCalm, useSession, useSince, type Changes, type Crew, type Made } from './data.ts';
import { changeSet, inScope, isChange, scopeIds, type ChangeRow } from './logic.ts';
import { useLevel, useNav } from './nav.ts';
import { Boxes, Failed, FilterBar, More, Nothing, OpenRow, Section, ViewFrame, Waiting } from './parts.tsx';

/** Files this work changed, for a tab's count. */
export const useChangeCount = (made: Made, scope: ReadonlySet<string> | null): number =>
  useMemo(() => made.files.reduce((n, f) => n + (isChange(f) && (!scope || f.sources.some(s => inScope(scope, s.agentId))) ? 1 : 0), 0), [made.files, scope]);

const dirOf = (display: string): string => { const i = display.lastIndexOf('/'); return i > 0 ? display.slice(0, i) : ''; };

const FileRow = memo(function FileRow({ r, host, by, onOpen }: { r: ChangeRow; host: string; by: string; onOpen: (path: string) => void }) {
  return <OpenRow host={host} icon={<Icon name="file" size={14} />} name={baseName(r.display)} line={[r.created ? 'New' : '', dirOf(r.display), by].filter(Boolean).join(', ')} time={<PlusMinus add={r.add} del={r.del} />} title={r.path} onOpen={() => onOpen(r.path)} />;
}, (a, b) => a.by === b.by && a.host === b.host && a.onOpen === b.onOpen && a.r.path === b.r.path && a.r.add === b.r.add && a.r.del === b.r.del && a.r.created === b.r.created);

export function ChangesBody({ scope, made, crew, part }: { scope: ReadonlySet<string> | null; made: Made; crew: Crew; part?: boolean /* `made` is one turn's */ }) {
  const nav = useNav(), { host, sid, deeper } = nav, session = useSession(host, sid);
  const ch = useChanges(host, sid, session?.cwd, made.files, nav.active);
  const [only, setOnly] = useState<string | null>(null), since = useSince(host, sid);
  const set = useMemo(() => changeSet({ net: ch.checked && !ch.error ? ch.net : undefined, gitRoot: ch.gitRoot, files: made.files, scope, only, touchedOnly: part }), [ch.checked, ch.error, ch.net, ch.gitRoot, made.files, scope, only, part]);
  const authors = useAuthors(made.files, scope, crew, session?.name ?? 'This session');
  const open = useMemo(() => (path: string) => deeper({ k: 'file', path, tab: 'diff' }), [deeper]);
  const nameOf = (r: ChangeRow): string => r.by.filter((x): x is string => x !== undefined).map(id => crew.byId.get(id)?.label ?? 'Agent').join(', ');

  // where a row goes is decided when it first appears; what comes later goes at the end, so nothing above it moves
  const placed = useRef<Map<string, boolean> | null>(null), settled = made.loaded && ch.checked;
  if (settled && !placed.current) placed.current = new Map([...set.net, ...set.clean, ...set.recorded].map(r => [r.path, since.known && !!r.touch && r.touch.lastTs > since.at]));
  const isNew = (r: ChangeRow): boolean => settled && !!placed.current && (placed.current.get(r.path) ?? only === null);
  if (!made.loaded || (!ch.checked && !made.files.length)) return <Waiting />;
  const rows = (xs: ChangeRow[]) => <div className="i-rows">{xs.map(r => <FileRow key={r.path} r={r} host={host} by={only === null ? nameOf(r) : ''} onOpen={open} />)}</div>;
  const net = set.net.filter(r => !isNew(r)), fresh = [...set.net, ...set.clean, ...set.recorded].filter(isNew), clean = set.clean.filter(r => !isNew(r)), recorded = set.recorded.filter(r => !isNew(r));
  const none = !set.net.length && !set.clean.length && !set.recorded.length, working = session?.state === 'working';
  const n = set.net.length;
  return (
    <>
      {authors.length > 1 && <Authors authors={authors} only={only} set={setOnly} />}
      {only !== null && <FilterBar clear={() => setOnly(null)}>{authors.find(a => a.id === only)?.label ?? ''}</FilterBar>}
      {ch.error && <Failed again={ch.again}>{ch.error}</Failed>}
      {none && (ch.checked ? <Nothing>No changes yet</Nothing> : <Boxes rows={3} />)}
      {set.basis === 'git' && n > 0 && <Section title={<>Net result, {n} {n === 1 ? 'file' : 'files'}{working && <StateIcon state="working" title="Still working" />}</>} right={<PlusMinus add={set.add} del={set.del} />}>{rows(net)}</Section>}
      {clean.length > 0 && <Section title="Committed or reverted">{rows(clean)}</Section>}
      {recorded.length > 0 && <Section title={<>From recorded edits{working && set.basis !== 'git' && <StateIcon state="working" title="Still working" />}</>} right={set.basis === 'recorded' ? <PlusMinus add={set.add} del={set.del} /> : undefined}>{rows(recorded)}</Section>}
      {fresh.length > 0 && <Section title={`New since ${when(since.at)}`}>{rows(fresh)}</Section>}
    </>
  );
}

interface Author { id: string; label: string; n: number }
function useAuthors(files: readonly FileTouch[], scope: ReadonlySet<string> | null, crew: Crew, self: string): Author[] {
  return useMemo(() => {
    const by = new Map<string, number>();
    for (const f of files) if (isChange(f)) for (const id of new Set(f.sources.map(s => s.agentId ?? ''))) if (!scope || scope.has(id)) by.set(id, (by.get(id) ?? 0) + 1);
    return [...by].map(([id, n]) => ({ id, n, label: id ? crew.byId.get(id)?.label ?? 'Agent' : self })).sort((a, b) => (a.id === '' ? -1 : b.id === '' ? 1 : b.n - a.n));
  }, [files, scope, crew.byId, self]);
}
const CHIPS = 5;
function Authors({ authors, only, set }: { authors: Author[]; only: string | null; set: (id: string | null) => void }) {
  const shown = authors.slice(0, authors.length > CHIPS + 1 ? CHIPS : CHIPS + 1), rest = authors.slice(shown.length);
  const chosen = rest.find(a => a.id === only);
  return (
    <div className="i-chips" role="group" aria-label="Changed by">
      {[...shown, ...(chosen ? [chosen] : [])].map(a => <button key={a.id} type="button" className="i-chip" aria-pressed={only === a.id} onClick={() => set(only === a.id ? null : a.id)}><span className="ellipsis">{a.label}</span><span className="num">{a.n}</span></button>)}
      {rest.length > 0 && <button type="button" className="i-chip" aria-haspopup="menu" onClick={e => openMenuFor(e.currentTarget, rest.map(a => ({ label: a.label, hint: String(a.n), checked: a.id === only ? true : undefined, run: () => set(a.id) })))}>{rest.length} more</button>}
    </div>
  );
}

export function ChangesView({ agentId, workflowId }: { agentId?: string; workflowId?: string }) {
  const { host, sid } = useNav(), crew = useCrew(host, sid), made = useMadeCalm(host, sid);
  const scope = useMemo(() => scopeIds({ agentId, workflowId }, crew.agents), [agentId, workflowId, crew.agents]);
  const of = agentId ? crew.byId.get(agentId)?.label : workflowId ? crew.flowById.get(workflowId)?.name : undefined;
  useLevel(of ? `Changes by ${of}` : 'Changes');
  return <ViewFrame ready={made.loaded}><ChangesBody scope={scope} made={made} crew={crew} /></ViewFrame>;
}

/* --------------------------------------------------------------- one file */

/** Net diff, then each edit by author and time. */
export function DiffView({ path, touch, ch, crew }: { path: string; touch: FileTouch | undefined; ch: Changes & { again: () => void }; crew: Crew }) {
  const net = ch.net?.find(d => d.path === path), ids = touch && isChange(touch) ? touch.itemIds : [];
  const [room, setRoom] = useState(12);
  const git = ch.gitRoot !== undefined;
  return (
    <>
      {ch.error && <Failed again={ch.again}>{ch.error}</Failed>}
      {net ? <Section title="Net result" right={<PlusMinus add={net.add} del={net.del} />}><DiffBlock diff={net} /></Section>
        : !ch.checked ? <Section title="Net result"><Boxes rows={5} h={18} /></Section>
        : !ids.length ? <Nothing>No changes yet</Nothing>
        : <Section title={git ? 'Committed or reverted' : 'From recorded edits'} />}
      {ids.slice(0, room).map(id => <Edit key={id} id={id} path={path} sources={touch!.sources} crew={crew} />)}
      {ids.length > room && <More onClick={() => setRoom(n => n + 24)}>{ids.length - room} more</More>}
      {touch && ids.length > 0 && touch.count > ids.length && <p className="i-quiet">Only the latest edits are listed</p>}
    </>
  );
}
const Edit = memo(function Edit({ id, path, sources, crew }: { id: string; path: string; sources: SourceRef[]; crew: Crew }) {
  const { host, sid, deeper } = useNav(), session = useSession(host, sid);
  const got = useAsk(`${host}\n${sid}\n${id}`, s => findItem(host, sources, id, s));
  const item = got.data?.detail.item, src = got.data?.src;
  if (got.loading && !got.data) return <Boxes rows={1} h={34} />;
  if (got.error) return <Failed again={got.again}>{got.error}</Failed>;
  if (!item || item.k !== 'tool' || (!item.diff && /^(Read|Grep|Glob|LS|NotebookRead)$/.test(item.tool))) return null;
  const who = src?.agentId ? crew.byId.get(src.agentId)?.label ?? 'Agent' : session?.name ?? 'This session';
  const mine = item.diff && item.diff.path === path ? item.diff : undefined;
  return (
    <section className="i-edit">
      <OpenRow host={host} mark={item.status} name={who} line={when(item.ts)} time={mine && <PlusMinus add={mine.add} del={mine.del} />} onOpen={() => deeper({ k: 'step', id, ...(src?.agentId ? { agentId: src.agentId } : {}) })} />
      {mine ? <DiffBlock diff={mine} most={80} /> : <p className="i-quiet mono">{item.title}</p>}
    </section>
  );
});
