// A terminal on a socket. Knows nothing about sessions or shells beyond the address it connects to.

import { memo, useEffect, useImperativeHandle, useRef, useState, type DragEvent, type ReactNode, type Ref } from 'react';
import { termUrl } from '../lib/socket.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { TermLink, type TermInfo } from './link.ts';
import { keepScreen, lastScreen, screenKey } from './screens.ts';
import { controlOf, type SpecialKey } from './text.ts';
import { createView, fontsReady, isShowing, type View } from './view.ts';
import '../styles/terminal.css';

export interface XTermHandle {
  focus(): void;
  /** Raw bytes for the program. False when it is not connected. */
  input(data: string | Uint8Array): boolean;
  /** As if pasted by the person. */
  paste(text: string): void;
  key(k: SpecialKey, ctrl?: boolean): void;
  retry(): void;
  /** Resolves once the program is listening, and says whether it brackets pastes. False when it never got there. */
  ready(ms?: number): Promise<{ ok: boolean; bracketed: boolean }>;
}

export interface XTermProps {
  kind: 'attach' | 'shell';
  host: string;
  id: string; // session id or shell id
  label: string; // accessible name
  ref?: Ref<XTermHandle>;
  minCols?: number; // never narrower than this; a smaller box pans sideways
  phone?: boolean;
  autoFocus?: boolean;
  ctrl?: boolean; // the next character typed is a control character
  onCtrlUsed?(): unknown;
  remap?(e: KeyboardEvent): string | undefined;
  onFiles?(files: File[]): void;
  onInfo?(i: TermInfo): void;
  allowed?(): boolean; // may it connect right now
  failed?: string; // what to say when it cannot connect
  children?: ReactNode; // bars laid over the bottom edge
}

const IDLE: TermInfo = { phase: 'idle', since: 0, restarting: false, attempts: 0, painted: false, refused: false };

export const XTerm = memo(function XTerm(p: XTermProps) {
  const { kind, host, id } = p;
  const pan = useRef<HTMLDivElement>(null), box = useRef<HTMLDivElement>(null);
  const view = useRef<View | null>(null), link = useRef<TermLink | null>(null);
  const latest = useRef(p); latest.current = p;
  const [info, setInfo] = useState<TermInfo>(IDLE);
  const [url, setUrl] = useState<string | null>(null);
  const [over, setOver] = useState(false);

  useEffect(() => {
    const panEl = pan.current!, boxEl = box.current!, key = screenKey(kind, host, id);
    let gone = false, ready = false, v: View | null = null, l: TermLink | null = null;

    const start = () => {
      if (gone || v || !ready || !isShowing(panEl)) return;
      waiting.disconnect();
      v = createView({
        pan: panEl, host: boxEl, label: latest.current.label,
        onInput: d => {
          let data = d;
          if (latest.current.ctrl && typeof d === 'string') { const c = controlOf(d); if (c !== null) { data = c; latest.current.onCtrlUsed?.(); } }
          l?.input(data);
        },
        onFit: s => l?.resize(s.cols, s.rows),
        onFiles: f => latest.current.onFiles?.(f),
        onLink: setUrl,
        remap: e => latest.current.remap?.(e),
        lineKeys: kind === 'shell',
      });
      view.current = v;
      l = new TermLink({
        url: termUrl(host, kind, id), typeAhead: kind === 'shell', allowed: () => latest.current.allowed?.() ?? true, away: () => { const h = hostOf(useDeck.getState(), host); return !!h && h.link.state !== 'open'; },
        sink: { write: (b, first, done) => v?.write(b, first, done), size: (c, r) => v?.serverSize(c, r) },
      });
      link.current = l;
      l.subscribe(i => { setInfo(i); latest.current.onInfo?.(i); });
      v.setRules({ minCols: latest.current.minCols ?? 0, phone: !!latest.current.phone });
      v.fit();
      const last = lastScreen(key);
      if (last) v.write(last, false);
      l.start();
      if (latest.current.autoFocus) v.focus();
    };

    // Not before the type is there, and not while hidden: a terminal without a size would tell the program a wrong one.
    const waiting = new ResizeObserver(start);
    waiting.observe(panEl);
    void fontsReady().then(() => { ready = true; start(); });
    const shown = useDeck.subscribe((s, was) => { if (s.view !== was.view) requestAnimationFrame(() => { if (v) v.poke(); else start(); }); });

    const wake = () => { if (document.visibilityState !== 'visible') return; start(); l?.nudge(); };
    document.addEventListener('visibilitychange', wake);
    addEventListener('online', wake);
    addEventListener('pageshow', wake);
    return () => {
      gone = true;
      waiting.disconnect();
      shown();
      document.removeEventListener('visibilitychange', wake);
      removeEventListener('online', wake);
      removeEventListener('pageshow', wake);
      if (v && l?.info.painted) { const s = v.screen(); if (s) keepScreen(key, s.data); }
      l?.stop();
      v?.dispose();
      view.current = null;
      link.current = null;
    };
  }, [kind, host, id]);

  useEffect(() => { view.current?.setRules({ minCols: p.minCols ?? 0, phone: !!p.phone }); }, [p.minCols, p.phone]);
  useEffect(() => { view.current?.setLabel(p.label); }, [p.label]);

  // The deck's own socket has a heartbeat, this one has not. When that one had to reconnect, do not trust a connection from before.
  const deckLink = useDeck(s => hostOf(s, host)?.link.state);
  const downAt = useRef(0);
  useEffect(() => {
    if (!deckLink) return;
    if (deckLink !== 'open') { downAt.current ||= Date.now(); return; }
    if (downAt.current) link.current?.nudge(downAt.current);
    downAt.current = 0;
  }, [deckLink]);
  const checking = useDeck(s => !!hostOf(s, host)?.link.checking);
  useEffect(() => { link.current?.doubt(checking || (deckLink !== undefined && deckLink !== 'open')); }, [checking, deckLink]);

  useImperativeHandle(p.ref, () => ({
    focus: () => view.current?.focus(),
    input: d => link.current?.input(d) ?? false,
    paste: t => view.current?.paste(t),
    key: (k, ctrl = false) => view.current?.key(k, ctrl),
    retry: () => link.current?.retry(),
    ready: (ms = 4000) => new Promise(done => {
      const t0 = Date.now();
      let live = 0;
      const look = () => {
        const bracketed = !!view.current?.term.modes.bracketedPasteMode, phase = link.current?.info.phase;
        if (phase === 'live' && !live) live = Date.now();
        if (live && (bracketed || Date.now() - live > 1200)) { done({ ok: true, bracketed }); return; } // a shell that brackets pastes says so with its prompt
        if (Date.now() - t0 > ms || phase === 'exited' || phase === 'failed' || phase === 'closed') { done({ ok: false, bracketed: false }); return; }
        setTimeout(look, 60);
      };
      look();
    }),
  }), []);

  const files = (e: DragEvent): boolean => [...e.dataTransfer.types].includes('Files') && !!p.onFiles;
  const stale = info.phase !== 'live' && info.phase !== 'exited';
  return (
    <div className={`tm ${stale ? 'is-stale' : ''} ${over ? 'is-over' : ''}`} role="group" aria-label={p.label} data-keys="own" data-nodrag data-phase={info.phase}
      onDragOver={e => { if (files(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setOver(true); } }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
      onDrop={e => { setOver(false); if (files(e)) { e.preventDefault(); p.onFiles!([...e.dataTransfer.files]); view.current?.focus(); } }}>
      <div className="tm-pan" ref={pan} onPointerDown={e => { if (e.pointerType === 'mouse' && e.button === 0 && e.target === e.currentTarget) { e.preventDefault(); view.current?.focus(); } }}>
        <div className="tm-box" ref={box} />
      </div>
      {url && <div className="tm-url" aria-hidden="true">{url}</div>}
      <div className="tm-over">
        <LinkState info={info} failed={p.failed ?? 'Couldn’t attach'} onRetry={() => { link.current?.retry(); view.current?.focus(); }} />
        {p.children}
      </div>
    </div>
  );
});

/** Says what is going on, and only when it lasts. Restarts are routine, so nothing for the first four seconds, unless someone types. */
function LinkState({ info, failed, onRetry }: { info: TermInfo; failed: string; onRetry: () => void }) {
  const [, tick] = useState(0);
  const { phase, since, painted } = info;
  const waiting = phase === 'connecting' || phase === 'attaching' || phase === 'retrying';
  useEffect(() => { if (!waiting) return; const t = setInterval(() => tick(n => n + 1), 250); return () => clearInterval(t); }, [waiting]);
  const gaveUp = phase === 'failed' || (phase === 'retrying' && !painted && info.attempts >= 4);
  if (gaveUp) {
    return (
      <div className="tm-bar" role="alert">
        <span><b>{failed}</b>{info.message ? <> <span className="tm-why">{info.message}</span></> : null}</span>
        <button className="btn" onClick={onRetry}>Try again</button>
      </div>
    );
  }
  if (!waiting) return null;
  const quiet = Date.now() - since, show = painted ? info.refused || quiet > 4000 : quiet > 350;
  return show ? <div className="tm-chip" role="status">{painted ? 'Reconnecting' : 'Attaching'}</div> : null;
}
