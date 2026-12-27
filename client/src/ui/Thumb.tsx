// A thumbnail anywhere in the deck. The box never changes size: pending, loaded and failed all fill it.
// Click or Enter opens the viewer. Hover for 400 ms, or Space, previews it.

import { memo, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import type { MediaRef } from '@shared/types.ts';
import { openLightbox } from '../app/overlays.ts';
import { ImagePeek } from '../viewer/ImagePeek.tsx';
import { thumbSrc } from '../viewer/src.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { extOf, isImage, keyOf } from '../viewer/view.ts';
import { Icon } from './Icon.tsx';
import '../styles/viewer.css';

export type ThumbSize = 'line' | 'row' | 'list' | 'tile';
export interface ThumbProps { host: string; media: MediaRef; items?: readonly MediaRef[]; index?: number; size: ThumbSize; alt?: string }

const WIDTH: Record<ThumbSize, number> = { line: 96, row: 160, list: 320, tile: 480 };
const PEEK_MS = 400, RETRY_MS = [1000, 2500, 5000];

export const Thumb = memo(function Thumb({ host, media, items, index, size, alt }: ThumbProps) {
  const key = keyOf(media);
  const [load, setLoad] = useState<{ key: string; s: 'pending' | 'ok' | 'retry' | 'failed'; tries: number }>({ key, s: 'pending', tries: 0 });
  const st = load.key === key ? load : { key, s: 'pending' as const, tries: 0 };
  const btn = useRef<HTMLButtonElement>(null);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [peek, setPeek] = useState(false);
  const loaded = useRef(false); loaded.current = st.s === 'ok';
  const again = () => setLoad({ key, s: 'pending', tries: st.tries + 1 });
  const hide = () => { clearTimeout(hover.current); setPeek(false); };
  useEffect(() => () => clearTimeout(hover.current), []);
  // a file caught half written usually reads a moment later, and so does one on a server that is being updated; until then it is pending, not failed
  useEffect(() => {
    if (st.s !== 'retry') return;
    const t = setTimeout(again, RETRY_MS[st.tries] ?? 0);
    return () => clearTimeout(t);
  }, [st.s, st.tries, key]);

  const name = alt || media.name;
  const open = (e: MouseEvent) => {
    e.stopPropagation(); // rows that hold a thumbnail open something else
    hide();
    const hint = index !== undefined ? items?.[index] : undefined, list = items?.filter(isImage) ?? [];
    const at = hint && keyOf(hint) === key ? list.indexOf(hint) : list.findIndex(m => keyOf(m) === key);
    if (at >= 0) openLightbox(host, list, at); else openLightbox(host, [media], 0);
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === ' ') { e.preventDefault(); e.stopPropagation(); if (e.type === 'keydown' && !e.repeat && st.s === 'ok') setPeek(p => !p); }
    else if (e.key === 'Enter') e.stopPropagation();
    else if (e.key === 'Escape' && peek) { e.preventDefault(); e.stopPropagation(); hide(); }
  };
  const enter = (e: PointerEvent) => { if (e.pointerType !== 'mouse' || e.buttons) return; clearTimeout(hover.current); hover.current = setTimeout(() => { if (loaded.current) setPeek(true); }, PEEK_MS); };

  const small = media.w !== undefined && media.w <= 128;
  return (
    <button ref={btn} type="button" className={`th th-${size} is-${st.s === 'retry' ? 'pending' : st.s}${small ? ' px' : ''}`} data-nodrag aria-label={`${st.s === 'failed' ? 'Could not read' : 'Open'} ${name}`} aria-haspopup="dialog"
      onClick={open} onKeyDown={keys} onKeyUp={e => { if (e.key === ' ') { e.preventDefault(); e.stopPropagation(); } }}
      onPointerEnter={enter} onPointerLeave={hide} onPointerDown={hide} onBlur={hide}>
      {st.s !== 'ok' && <span className="th-x" aria-hidden="true">{size === 'line' ? <Icon name="image" size={13} /> : <><Icon name={st.s === 'failed' ? 'warn' : 'image'} size={size === 'row' ? 13 : 16} />{size !== 'row' && <span>{st.s === 'failed' ? 'Could not read this image' : extOf(media)}</span>}</>}</span>}
      {(st.s === 'pending' || st.s === 'ok') && (
        <img key={st.tries} src={thumbSrc(host, media, WIDTH[size])} alt="" loading="lazy" decoding="async" draggable={false}
          onLoad={() => setLoad({ key, s: 'ok', tries: st.tries })} onError={() => setLoad({ key, s: st.tries >= RETRY_MS.length ? 'failed' : 'retry', tries: st.tries })} />
      )}
      {st.s === 'failed' && <WhenBack host={host} run={again} />}
      {peek && btn.current && <ImagePeek host={host} media={media} anchor={btn.current} onClose={hide} />}
    </button>
  );
});

/** Only a failed thumbnail listens for its host, and tries once more when the connection returns. */
function WhenBack({ host, run }: { host: string; run: () => void }) {
  const open = useDeck(s => hostOf(s, host)?.link.state === 'open'), was = useRef(open);
  useEffect(() => { if (open && !was.current) run(); was.current = open; }, [open]);
  return null;
}
