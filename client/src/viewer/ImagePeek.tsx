// A larger look at a thumbnail, beside it. It never takes the pointer or the focus.

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MediaRef } from '@shared/types.ts';
import { bytes, when } from '../lib/format.ts';
import { unit } from '../lib/prefs.ts';
import { thumbSrc } from './src.ts';

const MAX = { w: 440, h: 330 }, CAPTION = 34, GAP = 10, EDGE = 8;

export interface Spot { left: number; top: number; w: number; h: number }
/** Beside the thumbnail where there is room, else above or below it. Always inside the window. */
export function peekSpot(a: { left: number; top: number; right: number; bottom: number }, media: { w?: number; h?: number }, win: { w: number; h: number }, u = unit()): Spot {
  const MAX_W = MAX.w * u, MAX_H = MAX.h * u, CAP = CAPTION * u;
  const iw = media.w ?? 320, ih = media.h ?? 240;
  const k = Math.min(MAX_W / iw, MAX_H / ih, (win.w - EDGE * 2) / iw, Math.max(80, win.h - EDGE * 2 - CAP) / ih, Math.max(1, Math.floor(200 / iw)));
  const w = Math.max(160, Math.round(iw * k)), h = Math.max(48, Math.round(ih * k)), full = h + CAP;
  const mid = (a.top + a.bottom) / 2;
  const y = Math.min(Math.max(EDGE, mid - full / 2), Math.max(EDGE, win.h - full - EDGE));
  if (a.right + GAP + w <= win.w - EDGE) return { left: a.right + GAP, top: y, w, h };
  if (a.left - GAP - w >= EDGE) return { left: a.left - GAP - w, top: y, w, h };
  const x = Math.min(Math.max(EDGE, (a.left + a.right) / 2 - w / 2), Math.max(EDGE, win.w - w - EDGE));
  return { left: x, top: a.top - GAP - full >= EDGE ? a.top - GAP - full : Math.min(a.bottom + GAP, Math.max(EDGE, win.h - full - EDGE)), w, h };
}

export function ImagePeek({ host, media, anchor, onClose }: { host: string; media: MediaRef; anchor: HTMLElement; onClose: () => void }) {
  const [spot] = useState<Spot>(() => peekSpot(anchor.getBoundingClientRect(), media, { w: innerWidth, h: innerHeight }));
  useEffect(() => {
    const off = () => onClose();
    const scroll = (e: Event) => { if (e.target instanceof Node && e.target.contains(anchor)) onClose(); }; // a chat moving elsewhere does not matter
    addEventListener('scroll', scroll, true); addEventListener('resize', off); addEventListener('wheel', off, { passive: true });
    return () => { removeEventListener('scroll', scroll, true); removeEventListener('resize', off); removeEventListener('wheel', off); };
  }, []);
  const px = media.w !== undefined && media.w <= 160;
  const facts = [media.w && media.h ? `${media.w} × ${media.h}` : '', media.bytes ? bytes(media.bytes) : '', media.ts ? when(media.ts) : ''].filter(Boolean).join(', ');
  return createPortal(
    <div className="peek" role="tooltip" style={{ left: spot.left, top: spot.top, width: spot.w }}>
      <div className="peek-im" style={{ height: spot.h }}><img className={px ? 'px' : ''} src={thumbSrc(host, media, 640)} alt="" draggable={false} /></div>
      <div className="peek-cap"><span className="ellipsis">{media.name}</span><span className="num">{facts}</span></div>
    </div>, document.body);
}
