// A video that plays where it stands in the chat, with the browser's own controls. Until somebody plays it, it asks for no more than its first
// picture, and for that only once it is near. When the connection is lost in the middle, it goes on from there.

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { rawUrl } from '../lib/api.ts';
import { look } from './found.ts';

const AGAIN = [700, 2000, 5000], PLAYS_SEC = 2, SOON_MS = 30_000, NEAR = '600px 0px', FIRST = 0.001; // Safari draws no picture before it is played, unless it is told to begin a moment later
/** Width by height of those seen before: drawn again, one takes its place at once. */
const shapes = new Map<string, number>();
/** What the controls do with these. The deck has its own use for them, and for every other key. */
const OWN: ReadonlySet<string> = new Set([' ', 'Enter', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

/** `ts`: when it was sent. A file keeps its address while it is made anew, and browsers play the copy they have of an address without asking. `away`: what
 *  to say while its server cannot be reached. `onFail`: it is gone, or this browser cannot play it. */
export function Player({ host, path, ts, label, away, onFail }: { host: string; path: string; ts: number; label: string; away?: string; onFail: () => void }) {
  const key = `${host}\n${path}\n${ts}`, online = away === undefined;
  const box = useRef<HTMLDivElement>(null), was = useRef({ there: false, time: 0, playingAt: 0, fails: 0, muted: false, volume: 1, playbackRate: 1 });
  const [near, setNear] = useState(false), [src, setSrc] = useState<string>(), [lost, setLost] = useState(false);
  const [shape, setShape] = useState(() => shapes.get(key) ?? 16 / 9);

  useEffect(() => {
    const el = box.current;
    if (!el || near) return;
    const io = new IntersectionObserver(([e]) => { if (e?.isIntersecting) setNear(true); }, { root: el.closest('.cx-stream'), rootMargin: NEAR });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  useEffect(() => { if (near && online && !lost && !src) setSrc(`${rawUrl(host, path)}&v=${Math.round(ts)}#t=${was.current.time || FIRST}`); }, [near, online, lost, src, host, path, ts]);

  const failed = useRef(onFail);
  failed.current = onFail;
  useEffect(() => { // the browser does not say whether it was the file or the way there: the server is asked, until it answers. Only what fails with the file there counts
    if (!lost || !online) return;
    let over = false, n = 0, wait: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => void look(host, path).then(f => {
      if (over) return;
      if (!f) wait = setTimeout(ask, AGAIN[Math.min(n++, AGAIN.length - 1)]); else if (f.gone || was.current.fails++) failed.current(); else setLost(false);
    });
    ask();
    return () => { over = true; clearTimeout(wait); };
  }, [lost, online, host, path]);

  const lose = (v: HTMLVideoElement): void => {
    const { muted, volume, playbackRate } = v, w = was.current;
    if (w.there) Object.assign(w, { there: false, time: v.currentTime, muted, volume, playbackRate, playingAt: v.paused ? 0 : Date.now() }); // else it knows nothing yet
    setSrc(undefined);
    setLost(true);
  };
  const known = (v: HTMLVideoElement): void => {
    if (!v.videoWidth || !v.videoHeight) { failed.current(); return; } // only its sound can be played
    const s = v.videoWidth / v.videoHeight;
    shapes.set(key, s);
    setShape(s);
    const { playingAt, muted, volume, playbackRate } = was.current;
    Object.assign(v, { muted, volume, playbackRate });
    if (Date.now() - playingAt < SOON_MS) void v.play().catch(() => { /* then by hand */ }); // nobody waits for it after that, and it may be loud
    was.current.there = true;
    was.current.playingAt = 0;
  };
  const keys = (e: KeyboardEvent): void => { if (OWN.has(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) e.stopPropagation(); };
  return (
    <div className="cx-vid-box" ref={box} style={{ '--ar': shape } as CSSProperties}>
      <div className="cx-vid-in">{src ? (
        <video src={src} controls controlsList="nodownload" playsInline preload="metadata" aria-label={label} data-open onKeyDown={keys} onLoadedMetadata={e => known(e.currentTarget)} onError={e => lose(e.currentTarget)}
          onTimeUpdate={e => { const { played } = e.currentTarget, n = played.length - 1; if (n >= 0 && played.end(n) - played.start(n) > PLAYS_SEC) was.current.fails = 0; }} />
      ) : <span className="cx-vid-x">{away}</span>}</div>
    </div>
  );
}
