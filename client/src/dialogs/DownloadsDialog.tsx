// What Claude sent, in every session and on every machine, the newest first. Each file is on the machine its session runs on.

import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import type { SentFile, SentFiles } from '@shared/types.ts';
import { isOnline } from '../app/TopBar.tsx';
import { openLightbox } from '../app/overlays.ts';
import { api, rawUrl } from '../lib/api.ts';
import { age, baseName, bytes, full } from '../lib/format.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { isVideo, opensHere } from '../lib/transcript.ts';
import { Icon } from '../ui/Icon.tsx';
import { pathRef, thumbSrc } from '../viewer/src.ts';
import { Dialog, Segments } from './Dialog.tsx';
import { goFile, goSaid } from './go.ts';
import { noteGone } from './talk.ts';

const STEP = 40, AGAIN = 900, RETRY = 2500, TRIES = 4;
export interface Got extends SentFile { host: string }
type Kind = 'all' | 'files' | 'pictures';

const mimeOf = (path: string): string | undefined => { const x = /\.(png|jpe?g|jfif|gif|webp|avif|hei[cf]|tiff?|bmp|svg)$/i.exec(path)?.[1]?.toLowerCase(); return x && `image/${x === 'jpg' || x === 'jfif' ? 'jpeg' : x === 'svg' ? 'svg+xml' : x === 'tif' ? 'tiff' : x}`; };
const refOf = (f: Got) => pathRef(f.host, f.path, { mime: mimeOf(f.path) ?? 'image/png', bytes: f.bytes, mtime: f.ts });

export function gather(by: ReadonlyMap<string, SentFiles>, hosts: readonly string[], kind: Kind): Got[] {
  return hosts.flatMap(host => (by.get(host)?.files ?? []).map(f => ({ ...f, host }))).filter(f => kind === 'all' || !!mimeOf(f.path) === (kind === 'pictures')).sort((a, b) => b.ts - a.ts);
}

/** What was there the last time is there at once, and stays for a machine that is away. */
let last: ReadonlyMap<string, SentFiles> = new Map();
function useDownloads(): { by: ReadonlyMap<string, SentFiles>; busy: boolean; missed: string[] } {
  const up = useDeck(s => s.hosts.filter(isOnline).map(h => h.id).join('\n'));
  const [by, set] = useState(last), [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(up ? up.split('\n') : [])), [missed, setMissed] = useState<string[]>([]);
  useEffect(() => {
    const hosts = up ? up.split('\n') : [], stop = new AbortController(), timers = new Set<ReturnType<typeof setTimeout>>();
    setOpen(new Set(hosts)); setMissed([]);
    const done = (h: string): void => setOpen(o => { const n = new Set(o); n.delete(h); return n; });
    const ask = (h: string, tries: number): void => { void api.downloads(h, stop.signal).then(r => {
      if (stop.signal.aborted) return;
      last = new Map(last).set(h, r); set(last);
      if (r.reading) later(h, 0, AGAIN); else done(h);
    }, () => { if (stop.signal.aborted) return; if (tries < TRIES) later(h, tries + 1, RETRY); else { done(h); setMissed(m => [...m, h]); } }); };
    const later = (h: string, tries: number, ms: number): void => { const t = setTimeout(() => { timers.delete(t); ask(h, tries); }, ms); timers.add(t); };
    for (const h of hosts) ask(h, 0);
    return () => { stop.abort(); timers.forEach(clearTimeout); };
  }, [up]);
  return { by, busy: open.size > 0, missed };
}

export function DownloadsDialog({ onClose }: { onClose: () => void }) {
  const { by, busy, missed } = useDownloads(), hosts = useDeck(s => s.hosts), [kind, setKind] = useState<Kind>('all'), [most, setMost] = useState(STEP), [now] = useState(Date.now);
  const ids = hosts.map(h => h.id).join('\n'), list = useMemo(() => gather(by, ids.split('\n'), kind), [by, ids, kind]);
  const away = hosts.filter(h => !isOnline(h)).map(h => h.name), deaf = hosts.filter(h => isOnline(h) && missed.includes(h.id)).map(h => h.name);
  const pick = (v: Kind): void => { setKind(v); setMost(STEP); };
  return (
    <Dialog label="Downloads" title="Downloads" className="downs" onClose={onClose}>
      <div className="mb">
        <Segments label="Which" value={kind} options={[{ v: 'all', label: 'All' }, { v: 'files', label: 'Files' }, { v: 'pictures', label: 'Pictures' }]} onPick={pick} />
        <ul className="dn scroll" tabIndex={-1} aria-busy={busy}>
          {list.slice(0, most).map(f => <Row key={`${f.host}\n${f.path}`} f={f} now={now} machine={hosts.length > 1} all={list} />)}
          {!list.length && <li className="hs-none" role="status">{busy ? 'Loading' : 'Nothing here yet'}</li>}
          {list.length > most && <li><button type="button" className="btn hs-more" onClick={() => setMost(most + STEP)}>Show more</button></li>}
          {away.length > 0 && <li className="hs-none" role="status">{away.join(', ')} {away.length > 1 ? 'are' : 'is'} offline</li>}
          {deaf.length > 0 && <li className="hs-none" role="status">No answer from {deaf.join(', ')}</li>}
        </ul>
      </div>
    </Dialog>
  );
}

function Row({ f, now, machine, all }: { f: Got; now: number; machine: boolean; all: readonly Got[] }) {
  const h = useDeck(s => hostOf(s, f.host)), online = !!h && isOnline(h), host = h?.name ?? f.host, [bad, setBad] = useState(false);
  const name = baseName(f.path), picture = !!mimeOf(f.path), href = `${rawUrl(f.host, f.path)}&download=1`, facts = `${bytes(f.bytes)}, ${age(f.ts, now)}`;
  const away = (): void => { useDeck.getState().notify({ tone: 'bad', text: `${host} is offline, and the file is there` }); };
  const save = (e: MouseEvent): void => { if (!online) { e.preventDefault(); away(); } };
  const open = (): void => {
    if (!online) { away(); return; }
    if (picture) { const l = all.filter(x => x.host === f.host && mimeOf(x.path)); openLightbox(f.host, l.map(refOf), l.indexOf(f)); return; }
    if (isVideo(f.path)) { if (!f.listed) noteGone(f.host, f.sid, f.name); goSaid(f.host, f.sid, f.itemId, { ts: f.ts }); return; } // it plays there
    goFile(f.host, f.path);
  };
  const inner = <>
    <span className="dn-i">{picture && online && !bad ? <img src={thumbSrc(f.host, refOf(f), 96)} alt="" loading="lazy" draggable={false} onError={() => setBad(true)} /> : <Icon name={picture ? 'image' : isVideo(f.path) ? 'play' : 'file'} size={20} />}</span>
    <span className="dn-w"><b className="ellipsis">{name}</b><small className="ellipsis"><span className="num">{facts}</span>, {f.name}{machine ? ` (${host})` : ''}</small></span>
  </>;
  const title = `${f.path}\n${full(f.ts)}`;
  return (
    <li className={online ? 'dn-r' : 'dn-r off'} title={title}>
      {picture || isVideo(f.path) || opensHere(f.path)
        ? <><button type="button" className="dn-m" aria-label={`Open ${name}`} onClick={open}>{inner}</button><a className="dn-g" href={href} download={name} aria-label={`Download ${name}`} title="Download" onClick={save}><Icon name="save" size={18} /></a></>
        : <a className="dn-m" href={href} download={name} aria-label={`Download ${name}`} onClick={save}>{inner}<span className="dn-g"><Icon name="save" size={18} /></span></a>}
    </li>
  );
}
