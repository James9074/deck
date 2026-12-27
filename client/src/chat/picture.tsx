// The picture a run leaves at rest. In a wide pane the pictures of the newest run stand side by side, and earlier ones beside the text.

import { memo, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import type { MediaRef } from '@shared/types.ts';
import { openLightbox } from '../app/overlays.ts';
import { bytes } from '../lib/format.ts';
import { useUnit } from '../lib/prefs.ts';
import { shapeOf } from '../lib/transcript.ts';
import { Icon } from '../ui/Icon.tsx';
import { fullSrc, thumbSrc } from '../viewer/src.ts';
import { useChat } from './ctx.ts';

/** Space is taken from the real dimensions before a byte arrives. Small pictures are only ever enlarged by whole numbers. */
export function pictureSize(w: number | undefined, h: number | undefined, maxW: number, maxH: number): { w: number; h: number; pixel: boolean } {
  if (!w || !h) return { w: Math.min(maxW, Math.round(maxH * 1.5)), h: Math.min(maxH, 200), pixel: false };
  const fit = Math.min(maxW / w, maxH / h);
  const small = Math.max(w, h) <= 96, k = fit >= 1 ? (small ? Math.max(1, Math.min(4, Math.floor(fit))) : 1) : fit;
  return { w: Math.round(w * k), h: Math.round(h * k), pixel: Math.max(w, h) <= 160 };
}

const SIDE_W = 280, SIDE_H = 130, TALL = 300, AGAIN = [700, 2000, 5000];
export const Picture = memo(function Picture({ media, items, caption, at: place, end }: { media: MediaRef; items?: MediaRef[]; caption?: string; at?: 'side' | 'row'; end?: ReactNode }) {
  const { host } = useChat();
  const [fails, setFails] = useState(0), [tried, setTried] = useState(0), bad = fails > AGAIN.length, wait = !bad && fails > tried; // a server that is being updated has it in a moment
  useEffect(() => { if (!wait) return; const t = setTimeout(() => setTried(fails), AGAIN[fails - 1]); return () => clearTimeout(t); }, [wait, fails]);
  const u = useUnit(), side = place === 'side', size = side ? pictureSize(media.w, media.h, SIDE_W * u, SIDE_H * u) : pictureSize(media.w, media.h, 726 * u, TALL * u);
  const facts = [media.w && media.h ? `${media.w} × ${media.h}` : '', media.bytes ? bytes(media.bytes) : ''].filter(Boolean).join(', ');
  const whole = size.pixel || (media.mime === 'image/gif' && (media.bytes ?? 0) < 4_000_000) || (!!media.w && media.w <= 660 * u && (media.bytes ?? Infinity) < 400_000 && media.mime !== 'image/svg+xml');
  const src = whole ? fullSrc(host, media) : thumbSrc(host, media, 1320);
  const list = items?.length ? items : [media], at = Math.max(0, list.findLastIndex(m => m.id === media.id && m.ts === media.ts)); // a file keeps its id in all its versions
  return (
    <figure className={`cx-pic${place ? ` cx-pic-${place}` : ''}`} style={side ? { width: Math.max(size.w, 120 * u) } : undefined}>
      <button type="button" data-open aria-haspopup="dialog" aria-label={`Open ${media.name}`} onClick={() => openLightbox(host, list, at)}>
        {bad ? <span className="cx-pic-x" style={{ height: size.h }}><Icon name="image" size={18} />Could not read this image</span>
          : wait ? <span className="cx-pic-x" style={{ height: size.h }} />
          : <img key={tried} className={size.pixel ? 'px' : ''} src={src} alt={caption ?? media.name} width={size.w} height={size.h} style={{ width: size.w, aspectRatio: `${size.w} / ${size.h}`, '--ar': size.w / size.h } as CSSProperties} loading="lazy" decoding="async" draggable={false} onError={() => setFails(tried + 1)} />}
      </button>
      <figcaption><span className="ellipsis" title={[media.path ?? media.name, facts].filter(Boolean).join('\n')}>{caption ?? media.name}</span>{!place && <span className="num">{facts}</span>}{end}</figcaption>
    </figure>
  );
});

/** Side by side, all as high as each other: as the tallest of them alone would be. */
export function PictureRow({ list, items }: { list: MediaRef[]; items: MediaRef[] }) {
  const u = useUnit(), shapes = list.map(shapeOf), sum = shapes.reduce((a, b) => a + b, 0);
  if (list.length < 2) return <Picture media={list[0]!} items={items} />;
  const tall = Math.max(...list.map(m => pictureSize(m.w, m.h, 726 * u, TALL * u).h));
  return ( // fr: shares that add up to less than 1 do not fill the row. 2 px each: the borders
    <div className="cx-pics" style={{ gridTemplateColumns: shapes.map(s => `minmax(0, ${(s * 100).toFixed(2)}fr)`).join(' '), maxWidth: Math.round(sum * tall + (list.length - 1) * 10 * u + list.length * 2) }}>
      {list.map(m => <Picture key={`${m.id} ${m.ts}`} media={m} items={items} at="row" />)}
    </div>
  );
}
