// A session's own terminal, in place of its chat. Every key goes to Claude.
//
// Opening a terminal on a session that is not running would start it again, so that waits for a press. Looking never wakes anything.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { background } from '../composer/send.ts';
import { hostOf, sessionOf, useDeck } from '../lib/store.ts';
import { StateIcon } from '../ui/Icon.tsx';
import { canAutoFocus, useCoarse, useFiles, usePhone, useStickyCtrl } from './hooks.ts';
import { ImageStrip } from './ImageStrip.tsx';
import { KeyRow } from './KeyRow.tsx';
import type { TermInfo } from './link.ts';
import { mention, type SpecialKey } from './text.ts';
import { XTerm, type XTermHandle } from './XTerm.tsx';

/** `wake`: a press opened it, so a session that is asleep is woken. */
export interface SessionTerminalProps { host: string; session: SessionSummary; leafId: string; onBack: () => void; wake?: boolean }

const now = (host: string, sid: string): SessionSummary | undefined => sessionOf(useDeck.getState(), host, sid);
/** A session this deck has not heard of yet is left to the server, which refuses to wake anything. */
const mayAttach = (host: string, sid: string): boolean => now(host, sid)?.attachable ?? true;
const ASKS = 'Claude asks something first. Answer it in the terminal that opened';
const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

export function SessionTerminal(p: SessionTerminalProps) {
  const focused = useDeck(s => s.focused().id === p.leafId);
  return <div className="st"><Inner {...p} focused={focused} /></div>;
}

function Inner({ host, session, leafId, onBack, focused, wake }: SessionTerminalProps & { focused: boolean }) {
  const { sid } = session;
  const hostName = useDeck(s => hostOf(s, host)?.name ?? host);
  // Once attached it stays mounted: when the session ends, its last screen is still worth reading.
  const [attached, setAttached] = useState(session.attachable);
  useEffect(() => { if (session.attachable) setAttached(true); }, [session.attachable]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [asks, setAsks] = useState(''); // the shell in which Claude asks something first
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** Wake it, then wait until it says it is running. Never attaches to anything that has not. */
  const resume = useCallback(async (): Promise<boolean> => {
    setBusy(true);
    setError('');
    let ok = false;
    try {
      const s = now(host, sid);
      if (!s) throw new Error('No longer here');
      if (!s.attachable && !await background(s, k => { if (alive.current) setAsks(k); })) { if (alive.current) { setBusy(false); setAsks(''); } return false; }
      if (alive.current) setAsks('');
      for (const until = Date.now() + 60_000; Date.now() < until && alive.current && !now(host, sid)?.attachable;) await wait(150);
      ok = !!now(host, sid)?.attachable;
      if (!ok && alive.current) setError('Couldn’t attach');
    } catch (e) { if (alive.current) setError((e as Error).message); }
    if (alive.current) { setBusy(false); setAsks(''); if (ok) setAttached(true); }
    return ok;
  }, [host, sid]);

  const woken = useRef(false);
  useEffect(() => { if (wake && !woken.current && session.kind === 'background' && !session.attachable) { woken.current = true; void resume(); } }, [wake]); // eslint-disable-line react-hooks/exhaustive-deps -- once, for the press that opened it

  if (attached) return <Live host={host} session={session} leafId={leafId} onBack={onBack} focused={focused} resume={resume} resuming={busy} error={error} />;
  const interactive = session.kind === 'interactive';
  return (
    <div className="tm-card" role="group" aria-label={session.name}>
      {busy && !interactive
        ? <p className="tm-resume" role="status">{!asks && <StateIcon state="working" title="" />}<span>{asks ? ASKS : `Resuming ${session.name}`}</span></p>
        : <p>{interactive ? `Running in a terminal on ${hostName}. Read only here` : session.kind === 'background' ? 'Not running' : 'Session ended'}</p>}
      {error && <p className="tm-err" role="alert">{error}</p>}
      <div className="tm-acts">
        {interactive
          ? <button className="btn pri" disabled={busy} onClick={() => void copy()}>{busy ? 'Attaching' : 'Start a background copy'}</button>
          : busy ? asks && <button className="btn pri" onClick={() => void import('./shells.ts').then(m => m.showShell(asks))}>Show question</button>
          : <button className="btn pri" onClick={() => void resume()}>{error ? 'Try again' : 'Resume and open terminal'}</button>}
        <button className="btn" onClick={onBack}>Back to chat</button>
      </div>
    </div>
  );

  async function copy(): Promise<void> {
    setBusy(true);
    setError('');
    try { await background(session); } catch (e) { if (alive.current) setError((e as Error).message); }
    if (alive.current) setBusy(false);
  }
}

interface LiveProps extends SessionTerminalProps { focused: boolean; resume: () => Promise<boolean>; resuming: boolean; error: string }

function Live({ host, session, onBack, focused, resume, resuming, error }: LiveProps) {
  const { sid, attachable } = session;
  const term = useRef<XTermHandle | null>(null);
  const phone = usePhone(), coarse = useCoarse();
  const [fit, setFit] = useState(false);
  const [info, setInfo] = useState<Pick<TermInfo, 'phase' | 'barred'>>({ phase: 'idle' });
  const onInfo = useCallback((i: TermInfo) => setInfo(x => (x.phase === i.phase && x.barred === i.barred ? x : { phase: i.phase, barred: i.barred })), []);
  const { ctrl, toggle, take } = useStickyCtrl();
  const allowed = useCallback(() => mayAttach(host, sid), [host, sid]);

  const ended = info.phase === 'exited';

  const { busy, add } = useFiles(host, async r => {
    const s = mention('attach', r.path, r.mime);
    if (s === null || !term.current?.input(s)) return false;
    await wait(140); // Claude turns the path into [Image #N] before the next one arrives
    return true;
  });

  // Shift+Enter is a new line for Claude. A line feed inserts one, a plain Enter would send.
  const remap = useCallback((e: KeyboardEvent) => (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing ? '\n' : undefined), []);
  const onKey = useCallback((k: SpecialKey) => term.current?.key(k, take()), [take]);
  const onText = useCallback((s: string) => { take(); term.current?.input(s); }, [take]);

  // It was held back because the session looked stopped, and now it is running again: somebody resumed it.
  useEffect(() => { if (ended && info.barred && attachable) term.current?.retry(); }, [ended, info.barred, attachable]);
  const reopen = async () => { if (attachable || await resume()) { term.current?.retry(); if (canAutoFocus()) term.current?.focus(); } };

  return (
    <div className="st-in">
      <div className="st-strip">
        <p title="You are typing into Claude. Other attached terminals resize to match">
          {!ended && <><span>You are typing into Claude.</span> <span className="st-more">Other attached terminals resize to match</span></>}
        </p>
        <ImageStrip host={host} sid={sid} />
        {phone && <button className="btn st-fit" aria-pressed={fit} onClick={() => setFit(f => !f)}>Fit to phone</button>}
      </div>
      <XTerm ref={term} kind="attach" host={host} id={sid} label={`Claude terminal, ${session.name}`} minCols={fit ? 0 : 80} phone={phone}
        autoFocus={focused && canAutoFocus()} ctrl={ctrl} onCtrlUsed={take} remap={remap} onFiles={add} onInfo={onInfo} allowed={allowed}>
        {busy > 0 && <div className="tm-chip" role="status">Uploading {busy}</div>}
        {ended && (
          <div className="tm-bar" role="status">
            <span>{error || (attachable ? '' : 'Session ended')}</span>
            <button className="btn pri" disabled={resuming} onClick={() => void reopen()}>{resuming ? 'Attaching' : attachable ? 'Open terminal' : 'Resume and open terminal'}</button>
            <button className="btn" onClick={onBack}>Back to chat</button>
          </div>
        )}
      </XTerm>
      {coarse && !ended && <KeyRow ctrl={ctrl} onCtrl={toggle} onKey={onKey} onText={onText} />}
    </div>
  );
}
