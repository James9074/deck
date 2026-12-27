// What Claude sent the person: its words about it, the pictures, the videos, and a card for every other file. They are on the machine the
// session runs on, so each comes through that one, as it is there now. One that was moved or deleted since says so.

import { memo, useMemo, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import type { MediaRef } from '@shared/types.ts';
import { rawUrl } from '../lib/api.ts';
import { baseName, bytes } from '../lib/format.ts';
import { hostOf, isOnline, useDeck } from '../lib/store.ts';
import { filesSent, isImage, isVideo, opensHere, type ToolItem } from '../lib/transcript.ts';
import { Icon } from '../ui/Icon.tsx';
import { downloadSrc } from '../viewer/src.ts';
import { useChat } from './ctx.ts';
import { useFound } from './found.ts';
import { Picture } from './picture.tsx';
import { Player } from './player.tsx';

const MANY = 8; // cards; the rest by a click

/* ----------------------------------------------------------------- parts */

/** A real link, so that the browser saves it as it saves anything. */
function Save({ href, name, className, onAsk, children }: { href: string; name: string; className: string; onAsk?: () => void; children: ReactNode }) {
  const { host } = useChat();
  const online = useDeck(s => { const h = hostOf(s, host); return !!h && isOnline(h); }), hostName = useDeck(s => hostOf(s, host)?.name ?? host);
  const click = (e: MouseEvent) => {
    if (online) { onAsk?.(); return; }
    e.preventDefault();
    useDeck.getState().notify({ tone: 'bad', text: `${hostName} is offline, and the file is there` });
  };
  return <a className={className} href={href} download={name} title="Download" aria-label={`Download ${name}`} data-open onClick={click}>{children}</a>;
}

const factsOf = (name: string, size: number | undefined): string => [/\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase(), size === undefined ? '' : bytes(size)].filter(Boolean).join(', ');

const FileCard = memo(function FileCard({ path, size }: { path: string; size?: number }) {
  const { host, open } = useChat(), online = useDeck(s => { const h = hostOf(s, host); return !!h && isOnline(h); });
  const [found, again] = useFound(host, path, online), gone = !!found?.gone;
  const name = baseName(path), href = `${rawUrl(host, path)}&download=1`;
  const inner = <><Icon name="file" size={20} /><span className="cx-file-w"><b title={path}>{name}</b><small className="num">{gone ? 'No longer here' : factsOf(name, found?.bytes ?? size)}</small></span></>;
  if (gone) return <div className="cx-file gone"><span className="cx-file-main">{inner}</span></div>;
  if (!opensHere(path)) return <div className="cx-file"><Save href={href} name={name} className="cx-file-main" onAsk={again}>{inner}<span className="cx-file-get"><Icon name="save" /></span></Save></div>;
  return (
    <div className="cx-file">
      <button type="button" className="cx-file-main" data-open aria-label={`Open ${name}`} onClick={() => { again(); open({ k: 'file', path, tab: 'file' }); }}>{inner}</button>
      <Save href={href} name={name} className="cx-file-get" onAsk={again}><Icon name="save" /></Save>
    </div>
  );
});

/** One that is gone, or that this browser cannot play, is a file like any other. */
const VideoCard = memo(function VideoCard({ path, size, ts }: { path: string; size?: number; ts: number }) {
  const { host } = useChat(), online = useDeck(s => { const h = hostOf(s, host); return !!h && isOnline(h); }), hostName = useDeck(s => hostOf(s, host)?.name ?? host);
  const [found, again] = useFound(host, path, online), [failed, setFailed] = useState(false), name = baseName(path);
  if (failed || found?.gone) return <FileCard path={path} size={size} />;
  return (
    <figure className="cx-pic cx-vid">
      <Player host={host} path={path} ts={ts} label={`Video ${name}`} away={online ? undefined : `${hostName} is offline`} onFail={() => setFailed(true)} />
      <figcaption><span className="ellipsis" title={path}>{name}</span><span className="num">{factsOf(name, found?.bytes ?? size)}</span><Save href={`${rawUrl(host, path)}&download=1`} name={name} className="cx-pic-get" onAsk={again}><Icon name="save" size={15} /></Save></figcaption>
    </figure>
  );
});

function SentPicture({ media, items, alone }: { media: MediaRef; items: MediaRef[]; alone: boolean }) {
  const { host } = useChat();
  const get = <Save href={downloadSrc(host, media)} name={media.name} className="cx-pic-get"><Icon name="save" size={15} /></Save>;
  return <Picture media={media} items={items} at={alone ? undefined : 'row'} end={get} />;
}

/** `said`: its words, drawn as any of Claude's. */
export const SentFiles = memo(function SentFiles({ item, said }: { item: ToolItem; said?: ReactNode }) {
  const [all, setAll] = useState(false);
  const { pics, videos, files } = useMemo(() => {
    const images = item.media.filter(isImage), of = new Set(images.map(m => m.path)), rest = filesSent(item).filter(f => !of.has(f.path));
    return { pics: images, videos: rest.filter(f => isVideo(f.path)), files: rest.filter(f => !isVideo(f.path)) };
  }, [item]);
  const shown = all || files.length <= MANY ? files : files.slice(0, MANY - 1);
  return (
    <div className="cx-sent">
      {said}
      {pics.length > 0 && <div className={pics.length > 1 ? 'cx-sent-pics' : undefined} style={pics.length > 1 ? ({ '--n': pics.length } as CSSProperties) : undefined}>{pics.map(m => <SentPicture key={`${m.id} ${m.ts}`} media={m} items={pics} alone={pics.length === 1} />)}</div>}
      {videos.length > 0 && <div className="cx-vids">{videos.map(f => <VideoCard key={f.path} path={f.path} size={f.bytes} ts={item.ts} />)}</div>}
      {files.length > 0 && (
        <div className="cx-files">
          {shown.map(f => <FileCard key={f.path} path={f.path} size={f.bytes} />)}
          {shown.length < files.length && <button type="button" className="cx-file cx-file-more" onClick={() => setAll(true)}><span className="num">{files.length - shown.length} more files</span></button>}
        </div>
      )}
    </div>
  );
});
