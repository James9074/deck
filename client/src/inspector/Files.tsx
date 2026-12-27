// Files: a folder, with what this session touched first, and one file with its diff and its contents.

import { memo, useMemo, useState } from 'react';
import type { DirEntry, FileTouch } from '@shared/types.ts';
import { openShell } from '../app/overlays.ts';
import { baseName, bytes, when } from '../lib/format.ts';
import type { Target } from '../lib/inspect.ts';
import { Icon } from '../ui/Icon.tsx';
import { Thumb } from '../ui/Thumb.tsx';
import { pathRef } from '../viewer/src.ts';
import { DiffView } from './Changes.tsx';
import { CodeFile, CopyButton, langOf, PlusMinus } from './code.tsx';
import { useChanges, useCrew, useFile, useListing, useMadeCalm, useOnline, useSession } from './data.ts';
import { changeSet, isChange, scopeIds, touchedIn, within } from './logic.ts';
import { around, useLevel, useNav } from './nav.ts';
import { Boxes, Failed, More, Nothing, OpenRow, Section, ViewFrame } from './parts.tsx';
import { Prose } from './Prose.tsx';

/* ------------------------------------------------------------------ folder */

const OP: Record<FileTouch['op'], string> = { read: 'Read', edit: 'Edited', write: 'Wrote', create: 'New', delete: 'Deleted', shell: 'Changed' };
const GIT: Record<NonNullable<DirEntry['git']>, string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '?': 'Untracked', U: 'Conflict' };
const TOUCHED = 8, ENTRIES = 200;

export function FilesBody({ path: given }: { path?: string }) {
  const nav = useNav(), { host, sid, deeper } = nav, session = useSession(host, sid), online = useOnline(host);
  const made = useMadeCalm(host, sid), path = given ?? session?.cwd;
  const changed = useMemo(() => made.files.reduce((n, f) => (isChange(f) ? Math.max(n, f.lastTs) : n), 0), [made.files]);
  const l = useListing(host, online ? path : undefined, Math.floor(changed / 5000));
  const [all, setAll] = useState(false), [room, setRoom] = useState(ENTRIES);
  const touched = useMemo(() => (path ? touchedIn(made.files, path).sort((a, b) => b.lastTs - a.lastTs) : []), [made.files, path]);
  // frozen when the view opens, so rows do not change places while it is read
  const [order, setOrder] = useState<string[] | null>(null);
  if (order === null && made.loaded) setOrder(touched.map(f => f.path));
  const shown = useMemo(() => { const by = new Map(touched.map(f => [f.path, f])), known = new Set(order ?? []); return [...(order ?? []).map(p => by.get(p)), ...touched.filter(f => !known.has(f.path)).reverse()].filter((f): f is FileTouch => !!f); }, [touched, order]);
  const openFile = useMemo(() => (p: string, diff: boolean) => deeper({ k: 'file', path: p, tab: diff ? 'diff' : 'file' }), [deeper]);
  const openDir = useMemo(() => (p: string) => deeper({ k: 'files', path: p }), [deeper]);
  const touchOf = useMemo(() => new Map(made.files.map(f => [f.path, f])), [made.files]);
  if (!path) return <Nothing>No longer here</Nothing>;
  return (
    <>
      <div className="i-fpath"><PathLine path={path} />{l.data?.git && <span className="i-quiet ellipsis">{l.data.git.branch}</span>}<span className="i-sp" /><CopyButton bare text={() => path} label="Copy the path" /><button type="button" className="i-minib" disabled={!online} onClick={() => openShell({ host, cwd: path })}><Icon name="shell" size={13} />Shell here</button></div>
      {shown.length > 0 && (
        <Section title="Touched here" right={<span className="num i-quiet">{shown.length}</span>}>
          <div className="i-rows">{(all ? shown : shown.slice(0, TOUCHED)).map(f => <TouchRow key={f.path} f={f} host={host} dir={path} onOpen={openFile} />)}</div>
          {!all && shown.length > TOUCHED && <More onClick={() => setAll(true)}>{shown.length - TOUCHED} more</More>}
        </Section>
      )}
      <Section title={baseName(path) || '/'}>
        {!online && !l.data ? <Nothing>Files come back when this host is online</Nothing>
          : l.error && !l.data ? <Failed again={l.gone ? undefined : l.again}>{l.gone ? 'No longer here' : l.error}</Failed>
          : !l.data ? <Boxes />
          : !l.data.entries.length ? <Nothing>An empty folder</Nothing>
          : (
            <div className="i-rows">
              {l.data.parent && l.data.parent !== path && <OpenRow host={host} icon={<Icon name="back" size={14} />} name=".." line={l.data.parent} onOpen={() => openDir(l.data!.parent!)} />}
              {l.data.entries.slice(0, room).map(e => <EntryRow key={e.path} e={e} host={host} touch={touchOf.get(e.path)} onDir={openDir} onFile={openFile} />)}
              {l.data.entries.length > room && <More onClick={() => setRoom(n => n + 400)}>{l.data.entries.length - room} more</More>}
              {l.data.truncated && <p className="i-quiet">Only the first part of this folder is listed</p>}
            </div>
          )}
      </Section>
    </>
  );
}
/** The folder's path; each part opens that folder in its place. */
function PathLine({ path }: { path: string }) {
  const nav = useNav(), parts = path.split('/').filter(Boolean);
  const to = (i: number) => `/${parts.slice(0, i + 1).join('/')}`;
  return (
    <nav className="i-pathline mono" aria-label="Folder">
      <button type="button" onClick={() => nav.replace({ k: 'files', path: '/' })} aria-label="Root folder">/</button>
      {parts.map((p, i) => <span key={i}>{i < parts.length - 1 ? <button type="button" onClick={() => nav.replace({ k: 'files', path: to(i) })}>{p}</button> : <b aria-current="location">{p}</b>}{i < parts.length - 1 && '/'}</span>)}
    </nav>
  );
}
const TouchRow = memo(function TouchRow({ f, host, dir, onOpen }: { f: FileTouch; host: string; dir: string; onOpen: (p: string, diff: boolean) => void }) {
  const rel = f.path.slice(dir.length).replace(/^\//, ''), folder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  return <OpenRow host={host} icon={<Icon name={f.media ? 'image' : 'file'} size={14} />} name={baseName(f.path)} line={[OP[f.op], folder].filter(Boolean).join(', ')} thumb={f.media} time={f.add || f.del ? <PlusMinus add={f.add} del={f.del} /> : when(f.lastTs)} title={f.path} onOpen={() => onOpen(f.path, isChange(f))} />;
});
const EntryRow = memo(function EntryRow({ e, host, touch, onDir, onFile }: { e: DirEntry; host: string; touch?: FileTouch; onDir: (p: string) => void; onFile: (p: string, diff: boolean) => void }) {
  const dir = e.kind === 'dir';
  const pic = e.media && e.mime?.startsWith('image/') ? touch?.media ?? pathRef(host, e.path, { mime: e.mime, bytes: e.bytes, mtime: e.mtime }) : undefined;
  return <OpenRow host={host} icon={<Icon name={dir ? 'folder' : pic ? 'image' : 'file'} size={14} />} name={<>{e.name}{e.git && <i className={`i-gl g${e.git === '?' ? 'A' : e.git}`} title={GIT[e.git]} aria-label={GIT[e.git]}>{e.git === '?' ? 'A' : e.git}</i>}</>} thumb={pic} time={!dir && e.bytes !== undefined ? bytes(e.bytes) : undefined} onOpen={() => (dir ? onDir(e.path) : onFile(e.path, !!touch && isChange(touch)))} />;
});

export function FilesView({ path }: { path?: string }) {
  const { host, sid } = useNav(), session = useSession(host, sid);
  const at = path ?? session?.cwd;
  useLevel(at ? baseName(at) || '/' : undefined);
  return <ViewFrame><FilesBody key={at} path={path} /></ViewFrame>;
}

/* -------------------------------------------------------------------- file */

export function FileView({ path, tab }: { path: string; tab?: 'diff' | 'file' }) {
  const nav = useNav(), { host, sid } = nav, session = useSession(host, sid);
  const made = useMadeCalm(host, sid), crew = useCrew(host, sid), ch = useChanges(host, sid, session?.cwd, made.files, nav.active);
  const touch = useMemo(() => made.files.find(f => f.path === path), [made.files, path]);
  const changed = (!!touch && isChange(touch)) || !!ch.net?.some(d => d.path === path), on = tab ?? (changed ? 'diff' : 'file');
  const sibs = useMemo(() => {
    const p = nav.parent;
    if (!p || !(p.k === 'changes' || ((p.k === 'session' || p.k === 'agent' || p.k === 'workflow' || p.k === 'turn') && p.tab === 'changes'))) return [];
    const scope = scopeIds(p.k === 'agent' || p.k === 'changes' ? { agentId: p.agentId, workflowId: p.k === 'changes' ? p.workflowId : undefined } : p.k === 'workflow' ? { workflowId: p.workflowId } : {}, crew.agents);
    const set = changeSet({ net: ch.error ? undefined : ch.net, gitRoot: ch.gitRoot, files: made.files, scope });
    return [...set.net, ...set.clean, ...set.recorded].map(r => r.path);
  }, [nav.parent, crew.agents, ch.net, ch.error, ch.gitRoot, made.files]);
  const [prev, next] = around(sibs, sibs.indexOf(path), (p): Target => ({ k: 'file', path: p, ...(tab ? { tab } : {}) }));
  useLevel(baseName(path), prev, next);
  const who = useMemo(() => [...new Set(touch?.sources.map(s => s.agentId ?? '') ?? [])], [touch]);
  const inside = session && within(path, session.cwd) && path !== session.cwd;
  return (
    <ViewFrame tabs={[{ id: 'diff', label: 'Diff' }, { id: 'file', label: 'File' }].filter(t => t.id === on || t.id === 'file' || changed)} tab={on} onTab={(to: 'diff' | 'file') => nav.replace({ k: 'file', path, tab: to })}
      head={
        <div className="insp-status">
          <span className="mono ellipsis" title={path}>{inside ? path.slice(session.cwd.length + 1) : path}</span><CopyButton bare text={() => path} label="Copy the path" />
        </div>}>
      {who.length > 0 && (
        <div className="i-chips" role="group" aria-label="Touched by">
          {who.map(id => (id ? <button key={id} type="button" className="i-chip" data-row onClick={() => nav.deeper({ k: 'agent', agentId: id })}><span className="ellipsis">{crew.byId.get(id)?.label ?? 'Agent'}</span><Icon name="chev" size={12} /></button> : <span key="self" className="i-chip still"><span className="ellipsis">{session?.name ?? 'This session'}</span></span>))}
          {touch && <span className="i-quiet num i-chiptime">{when(touch.lastTs)}</span>}
        </div>
      )}
      {on === 'diff' ? <DiffView path={path} touch={touch} ch={ch} crew={crew} /> : <FileBody path={path} stamp={touch?.lastTs ?? 0} touch={touch} />}
    </ViewFrame>
  );
}

function FileBody({ path, stamp, touch }: { path: string; stamp: number; touch?: FileTouch }) {
  const { host } = useNav(), online = useOnline(host);
  const f = useFile(host, online ? path : null, stamp), d = f.data;
  const [source, setSource] = useState(false);
  if (!d) {
    if (!online) return <Nothing>Files come back when this host is online</Nothing>;
    if (f.code === 'is-folder') return <FilesBody path={path} />;
    if (f.error) return f.gone ? <Nothing>No longer here</Nothing> : <Failed again={f.again}>{f.error}</Failed>;
    return <Boxes rows={10} h={18} />;
  }
  const meta = <span className="i-quiet num">{bytes(d.bytes)}, {when(d.mtime)}</span>;
  if (d.kind === 'image') {
    const m = d.media ?? touch?.media ?? pathRef(host, path, { mime: d.mime, bytes: d.bytes, mtime: d.mtime });
    return <div className="i-filepic" style={{ maxWidth: `calc(${Math.min(640, Math.max(160, m.w ?? 640))}px * var(--u))` }}><Thumb host={host} media={m} items={[m]} index={0} size="tile" alt={baseName(path)} /><p className="i-quiet num">{m.w && m.h ? `${m.w} × ${m.h}, ` : ''}{bytes(d.bytes)}, {when(d.mtime)}</p></div>;
  }
  if (d.kind === 'binary' || d.text === undefined) return <Nothing>{d.kind === 'binary' ? `Not a text file, ${bytes(d.bytes)}` : `Too large to show, ${bytes(d.bytes)}`}</Nothing>;
  const md = d.lang === 'markdown' || /\.(md|mdx|markdown)$/i.test(path);
  return (
    <>
      <div className="i-fmeta">{meta}{md && <button type="button" className="i-minib" aria-pressed={source} onClick={() => setSource(s => !s)}>Source</button>}<span className="i-sp" /><CopyButton text={() => d.text ?? ''} label="Copy the file" /></div>
      {f.error && <Failed again={f.again}>{f.gone ? 'No longer here. This is the last copy' : f.error}</Failed>}
      {md && !source ? <div className="i-doc"><Prose md={d.text} breaks={false} dir={path.replace(/\/[^/]*$/, '') || '/'} /></div> : d.text === '' ? <Nothing>An empty file</Nothing> : <CodeFile text={d.text} lang={langOf(path) || d.lang} />}
      {(d.truncated || d.kind === 'too-large') && <p className="i-quiet">Only the first part is shown</p>}
    </>
  );
}
