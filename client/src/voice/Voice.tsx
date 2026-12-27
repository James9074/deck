// The microphone of a message box: the button, what comes up over the box while it listens, and what can be done with the words afterwards.

import { memo, useEffect, useRef, useState, type PointerEvent } from 'react';
import { touchFirst } from '../lib/touch.ts';
import { useDraft } from '../lib/drafts.ts';
import { reducedMotion } from '../lib/prefs.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { deafText } from './deaf.ts';
import { again, asSpoken, cancel, cleanUp, dictate, dropDictated, finish, levels, sameBox, useCanDictate, useVoice, type At, type Hearing } from './voice.ts';
import '../styles/voice.css';

const HOLD_MS = 400; // longer than this and letting go ends it

/** The click that follows a press. What came up meanwhile is under the finger, and it was not meant. */
function swallow(): void {
  const eat = (e: Event): void => { e.preventDefault(); e.stopPropagation(); off(); }, off = (): void => { document.removeEventListener('click', eat, true); clearTimeout(t); }, t = setTimeout(() => off(), 450);
  document.addEventListener('click', eat, true);
}

/** A press starts it and another ends it; held, it goes on for as long as it is held. */
export const MicButton = memo(function MicButton({ host, sid, disabled }: At & { disabled?: boolean }) {
  const can = useCanDictate(), mine = useVoice(s => !!s.on && sameBox(s.on.at, { host, sid })), down = useRef(0);
  if (!can) return null;
  const press = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // the box keeps the caret
    if (mine) { down.current = 0; finish(); return; }
    down.current = performance.now();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* it has gone already */ }
    if (touchFirst()) (document.activeElement as HTMLElement | null)?.blur(); // room for it instead of the keyboard
    void dictate({ host, sid });
  };
  const release = (e: PointerEvent) => {
    if (e.type === 'pointerup') swallow();
    const held = down.current && performance.now() - down.current > HOLD_MS; down.current = 0; if (held && useVoice.getState().on?.phase === 'listening') finish();
  };
  return <button type="button" className={`cat vo-b${mine ? ' on' : ''}`} disabled={disabled && !mine} aria-label={mine ? 'Done' : 'Dictate'} aria-pressed={mine} title={mine ? 'Done' : 'Dictate. Hold it to speak for as long as you hold'}
    onPointerDown={press} onPointerUp={release} onPointerCancel={release} onMouseDown={e => e.preventDefault()} onContextMenu={e => e.preventDefault()} onClick={() => { if (mine) finish(); else void dictate({ host, sid }); /* by the keyboard */ }}><Icon name="mic" /></button>;
});

const clock = (ms: number): string => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
function Clock({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 500); return () => clearInterval(t); }, []);
  return <span className="num vo-t">{clock(Math.max(0, Date.now() - since))}</span>;
}

/** What was heard in the last seconds, as bars around a line. Still when nothing is heard. */
function Wave({ live }: { live: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current, g = c?.getContext('2d');
    if (!c || !g) return;
    const drawn = new Float32Array(levels.length), still = reducedMotion();
    let frame = 0, last = 0, w = 0, h = 0, color = '', faint = '';
    const size = () => { const r = c.getBoundingClientRect(), d = Math.min(3, devicePixelRatio || 1); w = r.width; h = r.height; c.width = Math.round(w * d); c.height = Math.round(h * d); g.setTransform(d, 0, 0, d, 0, 0); const s = getComputedStyle(c); color = s.color; faint = s.borderColor; };
    const ro = new ResizeObserver(size); ro.observe(c); size();
    const draw = (t: number) => {
      frame = requestAnimationFrame(draw);
      if (still && t - last < 160) return;
      const k = still ? 1 : Math.min(1, (t - last) / 70); last = t;
      const step = 5.5, n = Math.min(levels.length, Math.floor(w / step)), mid = h / 2;
      g.clearRect(0, 0, w, h);
      for (let i = 0; i < n; i++) {
        const j = levels.length - n + i, want = live ? levels[j]! : 0;
        drawn[j] = drawn[j]! + (want - drawn[j]!) * k;
        const v = drawn[j]!, a = Math.max(1.5, v * (h - 6)), x = w - (n - i) * step + 1;
        g.globalAlpha = 0.35 + 0.65 * (i / n);
        g.fillStyle = v > 0.03 ? color : faint;
        g.beginPath(); g.roundRect(x, mid - a / 2, 3, a, 1.5); g.fill();
      }
    };
    frame = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(frame); ro.disconnect(); };
  }, [live]);
  return <canvas ref={ref} className="vo-w" aria-hidden="true" />;
}

/** Over the box it belongs to. */
export const Listening = memo(function Listening({ host, sid, down }: At & { down?: boolean /* it grows downwards: the box is at the top of something */ }) {
  const on = useVoice(s => (s.on && sameBox(s.on.at, { host, sid }) ? s.on : null));
  useEffect(() => () => { const o = useVoice.getState().on; if (o && sameBox(o.at, { host, sid })) cancel(); }, [host, sid]); // the box has gone
  return on ? <Panel on={on} down={down} /> : null;
});

function Panel({ on, down }: { on: Hearing; down?: boolean }) {
  const root = useRef<HTMLDivElement>(null), words = useRef<HTMLDivElement>(null), done = useRef<HTMLButtonElement>(null), ring = useRef<HTMLSpanElement>(null), from = useRef<Element | null>(null);
  useEffect(() => { from.current = document.activeElement; if (!touchFirst()) root.current?.focus({ preventScroll: true }); return () => { const f = from.current as HTMLElement | null; if (!touchFirst() && f?.isConnected && (document.activeElement === document.body || root.current?.contains(document.activeElement))) f.focus({ preventScroll: true }); }; }, []);
  useEffect(() => { const el = words.current; if (el) el.scrollTop = el.scrollHeight; }, [on.done, on.now]);
  const live = on.phase === 'listening';
  useEffect(() => {
    if (!live || reducedMotion()) return;
    let f = 0, v = 0;
    const go = () => { f = requestAnimationFrame(go); v += (levels[levels.length - 1]! - v) * 0.22; ring.current?.style.setProperty('--lv', v.toFixed(3)); };
    f = requestAnimationFrame(go);
    return () => cancelAnimationFrame(f);
  }, [live]);
  useEffect(() => { // a phone takes the microphone away from what is not on screen
    const hide = () => { if (document.visibilityState === 'hidden' && touchFirst()) finish(); };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, []);
  useEffect(() => { // wherever the focus is: it is over the box, and everything else can wait
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
      else if (e.key === 'Enter' && !e.repeat && (e.target === root.current || e.target === document.body)) { e.preventDefault(); e.stopPropagation(); finish(); }
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, []);
  const title = { starting: 'Getting ready', listening: 'Listening', writing: 'Writing it down', failed: on.message ?? 'That did not work' }[on.phase];
  return (
    <div ref={root} className={`vo ${on.phase}${down ? ' down' : ''}`} role="dialog" aria-label="Dictation" tabIndex={-1} onMouseDown={e => { if (!(e.target as HTMLElement).closest('button')) e.preventDefault(); }}>
      <div className="vo-h">
        <span className="vo-m" ref={ring}><Icon name="mic" size={18} /></span>
        <b role="status">{title}</b>
        {live && <Clock since={on.since} />}
      </div>
      {on.phase !== 'failed' && <Wave live={live} />}
      {on.phase !== 'failed' && (
        <div className="vo-x scroll" ref={words} aria-live="off">
          {on.done || on.now ? <p>{on.done} <span>{on.now}</span></p> : <p className="vo-p" title={on.how}>{!live ? ' ' : on.deaf ? deafText(on.deaf, on.mic ?? 'the microphone') : on.mic ? `Say something to ${on.mic}` : 'Say something'}</p>}
        </div>
      )}
      <div className="vo-f">
        <button type="button" className="btn" onClick={cancel}>{on.phase === 'failed' ? 'Close' : 'Cancel'}</button>
        {on.phase === 'failed' ? <button type="button" className="btn pri" ref={done} onClick={() => void dictate(on.at)}>Try again</button>
          : <button type="button" className="btn pri" ref={done} disabled={!live} onClick={finish}>{on.phase === 'writing' ? <StateIcon state="working" title="" /> : null}Done</button>}
      </div>
    </div>
  );
}

/** Afterwards, while the words are still in the box as they were put there. */
export const DictatedRow = memo(function DictatedRow({ host, sid }: At) {
  const l = useVoice(s => (s.last && sameBox(s.last.at, { host, sid }) ? s.last : null)), draft = useDraft(host, sid);
  if (!l || !draft.text.includes(l.text)) return null;
  const other = l.engines.find(e => e.id !== l.engine), cleaned = !!l.clean, changed = l.text !== l.spoken, hold = (e: { preventDefault(): void }) => e.preventDefault();
  return (
    <div className={`cq vo-r${l.message ? ' said' : ''}`} role="group" aria-label="Dictated">
      <b>{l.busy === 'clean' ? 'Cleaning' : l.busy ? 'Writing' : cleaned ? 'Cleaned up' : 'Dictated'}</b>
      <span className="t ellipsis" title={l.message}>{l.message ?? ''}</span>
      {changed && <button type="button" className="cb" onMouseDown={hold} disabled={!!l.busy} title={cleaned ? undefined : 'Without the names of your list put in'} onClick={() => asSpoken(l)}>As spoken</button>}
      {!cleaned && <button type="button" className={`cb${l.busy === 'clean' ? ' busy' : ''}`} onMouseDown={hold} disabled={!!l.busy} title="With Haiku, on your plan. It sees the text and the names of this session" onClick={() => void cleanUp(l)}>Clean up{l.busy === 'clean' && <StateIcon state="working" title="" />}</button>}
      {!cleaned && other && <button type="button" className={`cb vo-o${l.busy === 'again' ? ' busy' : ''}`} onMouseDown={hold} disabled={!!l.busy} title={`The same recording, written down by ${other.label}`} onClick={() => again(l, other.id)}>{other.label.split(' ')[0]}{l.busy === 'again' && <StateIcon state="working" title="" />}</button>}
      <button type="button" className="ca-x" aria-label="Dismiss" title="Dismiss" onMouseDown={hold} onClick={dropDictated}><Icon name="x" size={13} /></button>
    </div>
  );
});
