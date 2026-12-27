// The folder someone is working in: a list with a filter, and a preview beside it. The full file browser replaces this later.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { DirEntry, DirListing, MediaRef } from '@shared/types.ts';
import { openLightbox } from '../app/overlays.ts';
import { Dialog } from '../dialogs/Dialog.tsx';
import { fuzzy } from '../dialogs/find.ts';
import { goFile, goShell } from '../dialogs/go.ts';
import { api } from '../lib/api.ts';
import { bytes, when } from '../lib/format.ts';
import { hostOf, isHere, useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import '../styles/files.css';
import { pathRef } from '../viewer/src.ts';
import { FileBody } from './FileBody.tsx';
import { crumbs, kindOf, parentOf } from './text.ts';
import { useFile } from './useFile.ts';

const GIT_WORD: Record<string, string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '?': 'Not in git', U: 'Conflict' };
const MAX_ROWS = 800;

export function FilesOverlay({ host, path: start, onClose }: { host: string; path: string; onClose: () => void }) {
  const h = useDeck(s => hostOf(s, host));
  const home = h?.info?.home, online = !!h && isHere(h);
  const [path, setPath] = useState(() => abs(start, home));
  const [pick, setPick] = useState<string | null>(null); // previewed file
  const [filter, setFilter] = useState('');
  const [at, setAt] = useState(0);
  const [typing, setTyping] = useState<string | null>(null); // editing the path
  const [source, setSource] = useState(false);
  const list = useRef<HTMLDivElement>(null), box = useRef<HTMLInputElement>(null);
  const [back, setBack] = useState(''); // the folder we came up out of

  useEffect(() => { if (path === '~' && home) setPath(home); }, [path, home]);
  const { dir, error, loading, reload } = useDir(host, path);
  const entries = useMemo(() => sortEntries(dir?.entries ?? [], filter), [dir, filter]);
  useEffect(() => { const i = back ? entries.findIndex(e => e.path === back) : -1; setAt(i >= 0 ? i : 0); setBack(''); }, [dir]);
  const cur = entries[at];
  const images = useMemo<MediaRef[]>(() => entries.filter(e => e.media && e.kind !== 'dir').map(e => refOf(host, e)), [entries, host]);

  const go = (p: string, from = '') => { setBack(from); setFilter(''); setPick(null); setPath(p); setTyping(null); if (list.current) list.current.scrollTop = 0; };
  const open = (e: DirEntry) => { if (e.kind === 'dir') go(e.path); else if (e.kind === 'link' && !e.mime) void into(e); else { setPick(e.path); setSource(false); } };
  /** A link may be a folder or a file; only the machine knows. */
  const into = async (e: DirEntry) => { try { await api.list(host, e.path); go(e.path); } catch { setPick(e.path); setSource(false); } };
  const up = () => { if (pick && matchMedia('(max-width: 719px)').matches) { setPick(null); return; } const p = dir?.parent ?? parentOf(path); if (p !== path) go(p, path); };
  const move = (n: number) => { if (!entries.length) return; const i = Math.max(0, Math.min(entries.length - 1, n)); setAt(i); requestAnimationFrame(() => list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })); };
  const keys = (e: KeyboardEvent) => {
    const inBox = e.target === box.current, t = e.target as HTMLElement;
    if (e.metaKey || e.altKey || e.nativeEvent.isComposing || (!inBox && !t.closest('[role="listbox"]'))) return;
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(at + 1); break;
      case 'ArrowUp': e.preventDefault(); move(at - 1); break;
      case 'PageDown': e.preventDefault(); move(at + 12); break;
      case 'PageUp': e.preventDefault(); move(at - 12); break;
      case 'Enter': if (cur) { e.preventDefault(); if (e.shiftKey || e.ctrlKey) { if (cur.kind !== 'dir') goFile(host, cur.path, 'beside'); } else if (pick === cur.path) goFile(host, cur.path); else open(cur); } break;
      case 'ArrowRight': if (!filter && cur?.kind === 'dir') { e.preventDefault(); go(cur.path); } break;
      case 'ArrowLeft': if (!filter) { e.preventDefault(); up(); } break;
      case 'Backspace': if (inBox && !filter) { e.preventDefault(); up(); } break;
    }
  };

  const trail = crumbs(path, home), first = Math.max(0, trail.length - 4);
  return (
    <Dialog label={`Files on ${h?.name ?? host}`} title="Files" className={`files${pick ? ' has' : ''}`} onClose={onClose} onKeyDown={keys}
      head={<span className="mh-s ellipsis">{h?.name ?? host}{dir?.git ? `, ${dir.git.branch}` : ''}</span>}>
      <div className="fo-bar">
        <button type="button" className="ib" aria-label="Up one folder" title="Up one folder (←)" disabled={path === '/'} onClick={up}><Icon name="up" /></button>
        {typing === null ? (
          <nav className="fo-crumbs" aria-label="Folder">
            {first > 0 && <button type="button" onClick={() => go(trail[first - 1]!.path)} title={trail[first - 1]!.path}>…</button>}
            {trail.slice(first).map((c, i, l) => <button type="button" key={c.path} className={i === l.length - 1 ? 'on' : ''} aria-current={i === l.length - 1 || undefined} onClick={() => (i === l.length - 1 ? setTyping(path) : go(c.path, path))} title={i === l.length - 1 ? 'Type a path' : c.path}>{c.name}</button>)}
          </nav>
        ) : (
          <input className="txt mono fo-path" autoFocus value={typing} aria-label="Folder path" spellCheck={false} autoCapitalize="off" autoCorrect="off" onChange={e => setTyping(e.target.value)} onBlur={() => setTyping(null)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); const p = abs(typing.trim(), home); if (p.startsWith('/')) go(p); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setTyping(null); } }} />
        )}
        <input ref={box} data-first type="text" className="txt fo-filter" value={filter} placeholder="Filter" aria-label="Filter this folder" autoComplete="off" spellCheck={false} role="combobox" aria-expanded="true" aria-controls="fo-list" aria-activedescendant={cur ? `fo-${at}` : undefined} onChange={e => { setFilter(e.target.value); setAt(0); }} />
        <button type="button" className="btn fo-sh" disabled={!online} onClick={() => goShell(host, path)}><Icon name="shell" size={15} /><span>Shell here</span></button>
      </div>
      <div className="fo-cols">
        <div className="fo-list scroll" id="fo-list" role="listbox" aria-label="Files" tabIndex={-1} ref={list} aria-busy={loading}>
          {!dir && loading && !error && <div className="fv-wait" role="status" aria-label="Loading">{[40, 55, 35, 60, 45, 50].map((w, i) => <i key={i} style={{ width: `${w}%` }} />)}</div>}
          {error && <div className="fv-empty"><p>{online ? error : `${h?.name ?? host} is offline`}</p><button className="btn" onClick={reload}>Try again</button></div>}
          {!error && entries.slice(0, MAX_ROWS).map((e, i) => <Row key={e.path} e={e} i={i} on={i === at} open={e.path === pick} name={e.name} onClick={ev => { setAt(i); if (ev.shiftKey || ev.metaKey) { if (e.kind !== 'dir') goFile(host, e.path, 'beside'); } else open(e); }} onDouble={() => { if (e.kind !== 'dir') goFile(host, e.path); }} />)}
          {!error && dir && entries.length === 0 && <p className="fv-empty">{filter ? 'Nothing matches' : 'This folder is empty'}</p>}
          {!error && (entries.length > MAX_ROWS || dir?.truncated) && <p className="fv-note">Showing the first {Math.min(entries.length, MAX_ROWS)}. Type to narrow it down</p>}
        </div>
        <div className="fo-view">
          {pick ? <Preview key={pick} host={host} path={pick} source={source} onSource={setSource} onBack={() => setPick(null)} onOpen={p => { setPick(p); setSource(false); }} image={images} />
            : cur && cur.kind !== 'dir' && cur.media ? <div className="fv-pic"><button type="button" onClick={() => openLightbox(host, images, Math.max(0, images.findIndex(m => m.path === cur.path)))} aria-label={`Open ${cur.name}`}><img src={thumbOf(host, cur)} alt="" /></button></div>
            : <p className="fv-empty">Choose a file to read it</p>}
        </div>
      </div>
    </Dialog>
  );
}

const abs = (p: string, home?: string): string => (home && (p === '~' || p.startsWith('~/')) ? home + p.slice(1) : p.length > 1 ? p.replace(/\/+$/, '') : p);
const refOf = (host: string, e: DirEntry): MediaRef => pathRef(host, e.path, { mime: e.mime ?? 'image/png', bytes: e.bytes, mtime: e.mtime });
const thumbOf = (host: string, e: DirEntry): string => `/api/h/${encodeURIComponent(host)}/fs/thumb?path=${encodeURIComponent(e.path)}&w=480&v=${Math.round(e.mtime ?? 0)}`;

/** Folders first, then names. A filter ranks by how well the name fits. */
export function sortEntries(list: readonly DirEntry[], filter: string): DirEntry[] {
  const q = filter.trim().toLowerCase();
  if (q) return list.map(e => ({ e, m: fuzzy(q, e.name) })).filter(x => x.m).sort((a, b) => b.m!.score - a.m!.score).map(x => x.e);
  const dot = (e: DirEntry) => (e.name.startsWith('.') ? 1 : 0), dir = (e: DirEntry) => (e.kind === 'dir' ? 0 : 1);
  return [...list].sort((a, b) => dir(a) - dir(b) || dot(a) - dot(b) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

function Row({ e, i, on, open, name, onClick, onDouble }: { e: DirEntry; i: number; on: boolean; open: boolean; name: string; onClick: (ev: MouseEvent) => void; onDouble: () => void }) {
  return (
    <div id={`fo-${i}`} role="option" aria-selected={on} className={`fo-r${on ? ' on' : ''}${open ? ' open' : ''}${e.name.startsWith('.') ? ' dim' : ''}`} onMouseDown={ev => ev.preventDefault()} onClick={onClick} onDoubleClick={onDouble} title={e.mtime ? `Changed ${when(e.mtime)}` : undefined}>
      <Icon name={e.kind === 'dir' ? 'folder' : e.media ? 'image' : e.kind === 'link' ? 'link' : 'file'} size={15} />
      <span className="ellipsis">{name}</span>
      {e.git && <b className={`g-${e.git === '?' ? 'N' : e.git}`} title={GIT_WORD[e.git]}><span aria-hidden="true">{e.git === '?' ? 'N' : e.git}</span><span className="sr">{GIT_WORD[e.git]}</span></b>}
      <small className="num">{e.kind === 'dir' ? '' : e.bytes !== undefined ? bytes(e.bytes) : ''}</small>
      {e.kind === 'dir' && <Icon name="chev" size={13} />}
    </div>
  );
}

function Preview({ host, path, source, onSource, onBack, onOpen, image }: { host: string; path: string; source: boolean; onSource: (v: boolean) => void; onBack: () => void; onOpen: (p: string) => void; image: MediaRef[] }) {
  const { file, loading, error, gone, reload } = useFile(host, path, { watch: true });
  const kind = file ? kindOf(file) : null, name = path.split('/').pop() ?? path;
  return (
    <>
      <div className="fo-ph">
        <button type="button" className="ib fo-back" aria-label="Back to the folder" onClick={onBack}><Icon name="back" /></button>
        <b className="ellipsis" title={path}>{name}</b>
        {file && <small className="num">{bytes(file.bytes)}</small>}
        {(kind === 'markdown' || kind === 'table') && <button type="button" className="fp-src" aria-pressed={source} onClick={() => onSource(!source)}>Source</button>}
        <button type="button" className="btn" onClick={() => goFile(host, path)}>Open as pane</button>
      </div>
      <div className="fo-body scroll" tabIndex={0} role="region" aria-label={name}>
        {file ? <FileBody host={host} file={file} source={source} onOpen={onOpen} images={image} />
          : loading && !error ? <div className="fv-wait" role="status" aria-label="Loading">{[62, 48, 71, 30, 55].map((w, i) => <i key={i} style={{ width: `${w}%` }} />)}</div>
          : <div className="fv-empty"><p>{gone ? 'No longer here' : error}</p><button className="btn" onClick={reload}>Try again</button></div>}
      </div>
    </>
  );
}

function useDir(host: string, path: string): { dir: DirListing | null; error?: string; loading: boolean; reload: () => void } {
  const key = `${host}:${path}`;
  const [s, set] = useState<{ key: string; dir: DirListing | null; error?: string; loading: boolean }>({ key, dir: null, loading: true });
  const [n, again] = useState(0);
  useEffect(() => {
    if (!path.startsWith('/')) return;
    const ac = new AbortController();
    set(x => ({ ...x, loading: true, error: undefined }));
    api.list(host, path, ac.signal).then(dir => { if (!ac.signal.aborted) set({ key, dir, loading: false }); }, e => { if (!ac.signal.aborted) set({ key, dir: null, loading: false, error: (e as Error).message }); });
    return () => ac.abort();
  }, [key, n]);
  return { dir: s.dir, error: s.key === key ? s.error : undefined, loading: s.loading, reload: () => again(n + 1) };
}
