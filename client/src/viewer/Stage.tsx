// One picture on a stage: wheel, pinch and drag. The view lives above, so two stages can share it.

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type MouseEvent } from 'react';
import type { MediaRef } from '@shared/types.ts';
import { Icon } from '../ui/Icon.tsx';
import { fullSrc, thumbSrc } from './src.ts';
import { FIT, isPixelArt, keyOf, layout, maybePixelArt, overflows, panBy, wheelFactor, zoomBy, zoomTo, type Frame, type Size, type View } from './view.ts';

export interface Known extends Size { pixel: boolean }
export interface StageProps {
  host: string; media: MediaRef;
  known?: Known; // natural size and kind, once they are known
  box?: Size; // the box this picture shares with another one while comparing
  pixel: boolean;
  view: View; onView: (fn: (v: View) => View) => void;
  onKnown: (m: MediaRef, k: Known) => void;
  pad: number;
  offline: boolean; hostName: string;
  onSwipe?: (dir: 1 | -1) => void;
  onHold?: (on: boolean) => void;
  onOutside?: () => void;
  onScale?: (scale: number) => void;
}

const SWIPE = 48, HOLD_MS = 180, SLOP = 8;

export function Stage({ host, media, known, box, pixel, view, onView, onKnown, pad, offline, hostName, onSwipe, onHold, onOutside, onScale }: StageProps) {
  const el = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  const [drag, setDrag] = useState(0); // a swipe in progress
  const [grab, setGrab] = useState(false);
  useLayoutEffect(() => {
    const node = el.current!, measure = () => setStage(s => (s.w === node.clientWidth && s.h === node.clientHeight ? s : { w: node.clientWidth, h: node.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    return () => ro.disconnect();
  }, []);

  const size: Size | undefined = known ?? (media.w && media.h ? { w: media.w, h: media.h } : undefined);
  const shared = box ?? size;
  const frame: Frame = { img: shared ?? { w: 1, h: 1 }, stage, pixel, dpr: devicePixelRatio || 1, pad };
  const at = shared && stage.w > 0 ? layout(view, frame) : null;
  // inside a shared box the picture keeps its own shape, centered
  const own = at && box && size ? { w: at.width, h: (size.h * (box.w / size.w)) * at.scale } : at ? { w: at.width, h: at.height } : null;
  const canPan = !!at && overflows(view, frame);
  useEffect(() => { if (at) onScale?.(at.scale); }, [at?.scale]);

  const pts = useRef(new Map<number, { x: number; y: number }>());
  const live = useRef({ frame, canPan, onView, onSwipe, onHold }); live.current = { frame, canPan, onView, onSwipe, onHold };
  useEffect(() => {
    const node = el.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = node.getBoundingClientRect(), f = live.current.frame;
      if (f.stage.w) live.current.onView(v => zoomBy(v, wheelFactor(e.deltaY, e.deltaMode, e.ctrlKey), e.clientX - r.left, e.clientY - r.top, f));
    };
    // Safari reports a trackpad pinch as a gesture instead of a wheel. With fingers on a screen the pointers below already do this.
    let last = 1;
    type Gesture = Event & { scale: number; clientX: number; clientY: number };
    const begin = (e: Event) => { e.preventDefault(); last = 1; };
    const change = (e: Event) => {
      e.preventDefault();
      if (pts.current.size) return;
      const v = e as Gesture, r = node.getBoundingClientRect(), k = v.scale / last, f = live.current.frame;
      last = v.scale;
      if (f.stage.w && k > 0) live.current.onView(x => zoomBy(x, k, v.clientX - r.left, v.clientY - r.top, f));
    };
    node.addEventListener('wheel', wheel, { passive: false });
    node.addEventListener('gesturestart', begin); node.addEventListener('gesturechange', change);
    return () => { node.removeEventListener('wheel', wheel); node.removeEventListener('gesturestart', begin); node.removeEventListener('gesturechange', change); };
  }, []);

  /* pointers: one drags or swipes, two pinch */
  const g = useRef<{ sx: number; sy: number; x: number; y: number; moved: boolean; touch: boolean; held: boolean; swiping: boolean; timer?: ReturnType<typeof setTimeout>; dist: number; tap: number; tx: number; ty: number; still: boolean }>({ sx: 0, sy: 0, x: 0, y: 0, moved: false, touch: false, held: false, swiping: false, dist: 0, tap: 0, tx: 0, ty: 0, still: false });
  const local = (x: number, y: number) => { const r = el.current!.getBoundingClientRect(); return { x: x - r.left, y: y - r.top }; };
  const pinch = () => { const [a, b] = [...pts.current.values()]; return a && b ? { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null; };
  const unhold = () => { clearTimeout(g.current.timer); if (g.current.held) { g.current.held = false; onHold?.(false); } };

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.pointerType === 'mouse' && e.button !== 0) || (e.target as HTMLElement).closest('button, a')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const s = g.current;
    if (pts.current.size === 1) {
      Object.assign(s, { sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, moved: false, touch: e.pointerType !== 'mouse', held: false, swiping: false, still: false });
      if (onHold && s.touch) s.timer = setTimeout(() => { if (!s.moved && pts.current.size === 1) { s.held = true; live.current.onHold?.(true); } }, HOLD_MS);
      setGrab(true);
    } else if (pts.current.size === 2) { unhold(); s.moved = true; s.swiping = false; setDrag(0); const p = pinch()!; s.dist = p.d; s.x = p.x; s.y = p.y; }
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!pts.current.has(e.pointerId)) return;
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const s = g.current, f = live.current.frame;
    if (pts.current.size >= 2) {
      const p = pinch()!, c = local(p.x, p.y), dx = p.x - s.x, dy = p.y - s.y, k = s.dist > 0 ? p.d / s.dist : 1;
      s.dist = p.d; s.x = p.x; s.y = p.y;
      onView(v => panBy(zoomBy(v, k, c.x, c.y, f), dx, dy, f));
      return;
    }
    if (!s.moved && Math.hypot(e.clientX - s.sx, e.clientY - s.sy) < SLOP) return;
    if (!s.moved) { s.moved = true; clearTimeout(s.timer); s.swiping = s.touch && !live.current.canPan && !!onSwipe && !s.held; }
    if (s.held) return;
    const dx = e.clientX - s.x, dy = e.clientY - s.y;
    s.x = e.clientX; s.y = e.clientY;
    if (s.swiping) setDrag(e.clientX - s.sx);
    else if (live.current.canPan) onView(v => panBy(v, dx, dy, f));
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    if (!pts.current.delete(e.pointerId)) return;
    const s = g.current;
    if (pts.current.size) { const [rest] = pts.current.values(); if (rest) { s.x = rest.x; s.y = rest.y; } return; }
    const held = s.held;
    unhold();
    setGrab(false);
    if (s.swiping) {
      const dx = e.clientX - s.sx, dy = e.clientY - s.sy;
      setDrag(0);
      if (e.type === 'pointerup' && Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy) * 1.4) onSwipe?.(dx < 0 ? 1 : -1);
      return;
    }
    if (s.moved || held || e.type !== 'pointerup') return;
    if (s.touch) { // two taps
      const now = Date.now(), near = Math.hypot(e.clientX - s.tx, e.clientY - s.ty) < 40;
      if (now - s.tap < 300 && near) { s.tap = 0; toggle(e.clientX, e.clientY); } else { s.tap = now; s.tx = e.clientX; s.ty = e.clientY; }
    } else s.still = true;
  };
  /** A click beside the picture. Not on the press: the rest of the click would land on what is under the viewer. */
  const click = (e: MouseEvent) => {
    const s = g.current, was = s.still;
    s.still = false;
    if (!was || !at || !onOutside || (e.target as HTMLElement).closest('button, a')) return;
    const p = local(e.clientX, e.clientY);
    if (p.x < at.left || p.y < at.top || p.x > at.left + at.width || p.y > at.top + at.height) onOutside();
  };
  /** Fit, and back to a closer look where the pointer is. */
  const toggle = (x: number, y: number) => {
    const p = local(x, y), f = live.current.frame;
    onView(v => { if (v.mode === 'free') return FIT; const fit = layout(FIT, f).scale; return zoomTo(v, Math.abs(fit - 1) < 0.02 || fit > 1 ? fit * 2 : 1, p.x, p.y, f); });
  };

  return (
    <div ref={el} className={`vw-stage${canPan ? ' pan' : ''}${grab && canPan ? ' grab' : ''}`} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onClick={click}
      onDoubleClick={(e: MouseEvent) => { if (!(e.target as HTMLElement).closest('button, a')) toggle(e.clientX, e.clientY); }}>
      <Picture key={keyOf(media)} host={host} media={media} offline={offline} hostName={hostName} onKnown={onKnown} pixelated={!!at && (frame.pixel || at.scale >= 4)}
        style={at && own ? { left: at.left + (at.width - own.w) / 2 + drag, top: at.top + (at.height - own.h) / 2, width: own.w, height: own.h } : undefined} />
    </div>
  );
}

/** The thumbnail holds the place until the original has arrived. */
function Picture({ host, media, style, pixelated, offline, hostName, onKnown }: { host: string; media: MediaRef; style?: { left: number; top: number; width: number; height: number }; pixelated: boolean; offline: boolean; hostName: string; onKnown: StageProps['onKnown'] }) {
  const [st, set] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [n, again] = useState(0);
  const [slow, setSlow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSlow(true), 250); return () => clearTimeout(t); }, []);
  if (st === 'failed') {
    return (
      <div className="vw-bad" role="status">
        <Icon name="image" size={28} />
        <p>{offline ? `${hostName} is offline` : 'Could not read this image'}</p>
        <button className="vw-btn" onClick={() => { set('loading'); again(n + 1); }}>Try again</button>
      </div>
    );
  }
  const src = fullSrc(host, media);
  return (
    <div className={`vw-pic${style ? '' : ' wait'}${/jpe?g/.test(media.mime) ? ' solid' : ''}`} style={style}>
      {st === 'loading' && slow && <img className="vw-lo" src={thumbSrc(host, media, 320)} alt="" draggable={false} onError={e => { e.currentTarget.hidden = true; }} />}
      <img className={`vw-hi${pixelated ? ' px' : ''}`} key={n} src={n ? `${src}${src.includes('?') ? '&' : '?'}again=${n}` : src} alt={media.name} draggable={false} decoding="async"
        onLoad={e => { const i = e.currentTarget, s = { w: i.naturalWidth || media.w || 300, h: i.naturalHeight || media.h || 150 }; set('ok'); onKnown(media, { ...s, pixel: looksPixel(i, media.mime, s) }); }}
        onError={() => set('failed')} />
      {st === 'loading' && slow && !style && <span className="vw-load" role="status">Loading</span>}
    </div>
  );
}

function looksPixel(img: HTMLImageElement, mime: string, s: Size): boolean {
  if (!maybePixelArt(mime, s)) return false;
  try {
    const w = Math.min(256, s.w), h = Math.min(256, s.h), c = document.createElement('canvas');
    c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    if (!x) return false;
    x.drawImage(img, Math.floor((s.w - w) / 2), Math.floor((s.h - h) / 2), w, h, 0, 0, w, h);
    return isPixelArt(x.getImageData(0, 0, w, h).data);
  } catch { return false; }
}
