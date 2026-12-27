// The lines around the box: what is queued, what did not go through, notes, and the bars for sessions that cannot just be typed into.

import { memo, useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { dropPending, keyOf, putBack, type PendingMessage, type QueuedLine } from '../lib/drafts.ts';
import { ownWords } from '../chat/numbers.ts';
import { when } from '../lib/format.ts';
import { Icon } from '../ui/Icon.tsx';
import { ChoiceFacts } from './Choices.tsx';
import { focusComposer } from './edit.ts';
import { dropNote, dropQueueNotes, type Note } from './notes.ts';
import { background, hostName, sendNow } from './send.ts';

/** What waits in Claude's own queue: the newest line, and how many are ahead of it. */
export const QueueRow = memo(function QueueRow({ host, sid, queue, online }: { host: string; sid: string; queue: readonly QueuedLine[]; online: boolean }) {
  const last = queue[queue.length - 1], id = last?.id, [told, setTold] = useState(''), busy = !!id && told === id;
  useEffect(() => () => dropQueueNotes(keyOf(host, sid)), [host, sid, id]); // it was taken: what was said about it is over
  if (!last) return null;
  const go = () => { setTold(last.id); void sendNow(host, sid, last.id).then(ok => setTimeout(() => setTold(t => (t === last.id ? '' : t)), ok ? 15_000 : 0)); }; // told once is enough: it leaves when Claude can take it
  return (
    <div className="cq" role="group" aria-label="Queued">
      <b>Queued</b>
      <span className="ellipsis t">{oneLine(ownWords(last.text))}</span>
      {queue.length > 1 && <span className="m num">{queue.length - 1} more</span>}
      <button type="button" className="cb" disabled={!online || busy} onMouseDown={e => e.preventDefault()} onClick={go}>{busy ? 'Sending' : 'Send now'}</button>
    </div>
  );
});

/** A message that failed while the box was in use, or one nobody can vouch for. The words are never lost. */
export const LostRow = memo(function LostRow({ host, sid, p }: { host: string; sid: string; p: PendingMessage }) {
  return (
    <div className={`cq lost ${p.state}`} role="group" aria-label="Not sent">
      <div className="w">
        <b>{p.state === 'failed' ? p.error : 'Not confirmed. Check the terminal'}</b>
        <span className="ellipsis t">{oneLine(p.text)}</span>
      </div>
      <button type="button" className="cb" onMouseDown={e => e.preventDefault()} onClick={() => { putBack(host, sid, p.id); focusComposer(host, sid); }}>Put back</button>
      <button type="button" className="ca-x" aria-label="Dismiss" title="Dismiss" onMouseDown={e => e.preventDefault()} onClick={() => dropPending(host, sid, p.id)}><Icon name="x" size={13} /></button>
    </div>
  );
});
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').slice(0, 300);

export const NoteRow = memo(function NoteRow({ id, n }: { id: string; n: Note }) {
  return (
    <div className={`cn ${n.tone}`} role={n.tone === 'bad' ? 'alert' : 'status'}>
      <span title={n.detail}>{n.text}</span>
      <button type="button" className="ca-x" aria-label="Dismiss" title="Dismiss" onMouseDown={e => e.preventDefault()} onClick={() => dropNote(id, n.id)}><Icon name="x" size={13} /></button>
    </div>
  );
});

const ASKS = 'Claude has a question about the folder. Answer it in the terminal';
/** `asks`: the shell in which Claude asks about the folder. */
function useBackground(session: SessionSummary): { busy: boolean; error: string; asks: string; go: () => void } {
  const [st, set] = useState({ busy: false, error: '', asks: '' });
  // it is done when the session list says so, not when the request returns
  useEffect(() => { if (!st.busy || st.asks) return; const t = setTimeout(() => set({ busy: false, error: `Couldn’t reach Claude on ${hostName(session.host)}`, asks: '' }), 75_000); return () => clearTimeout(t); }, [st.busy, st.asks, session.host]);
  useEffect(() => { set({ busy: false, error: '', asks: '' }); }, [session.kind, session.pid]);
  const go = () => {
    if (st.asks) { void import('../terminal/shells.ts').then(m => m.showShell(st.asks)); return; }
    set({ busy: true, error: '', asks: '' });
    background(session, asks => set({ busy: true, error: '', asks })).then(ok => { if (!ok || session.kind === 'interactive') set({ busy: false, error: '', asks: '' }); }, e => set({ busy: false, error: (e as Error).message, asks: '' }));
  };
  return { ...st, go };
}

/** Interactive sessions belong to their terminal; ended ones have no process. Both can go on in the background. */
export function ReadOnlyBar({ session, online }: { session: SessionSummary; online: boolean }) {
  const b = useBackground(session), host = hostName(session.host), live = session.kind === 'interactive';
  return (
    <div className="comp">
      <div className="comp-in">
        {b.error && <div className="cn bad" role="alert"><span>{b.error}</span></div>}
        <div className="cro" role="group" aria-label="Read only">
          <span>{b.asks ? ASKS : live ? `Running in a terminal on ${host}. Read only here` : session.via ? 'This OpenRouter session has ended' : session.local ? 'This session on the local model has ended' : 'This session has ended'}</span>
          {!session.local && <button type="button" className="btn" disabled={(b.busy && !b.asks) || !online} onClick={b.go}>{b.asks ? 'Show terminal' : b.busy ? 'Connecting to Claude' : live ? 'Start a background copy' : 'Continue in background'}</button>}
          <ChoiceFacts session={session} />
        </div>
      </div>
    </div>
  );
}

/** A background session with no process. Looking at it never wakes it; sending does, and so does Resume. */
export function DarkBar({ session, online }: { session: SessionSummary; online: boolean }) {
  const b = useBackground(session);
  return (
    <>
      {b.error && <div className="cn bad" role="alert"><span>{b.error}</span></div>}
      <div className="cq dark" role="group" aria-label="Not running">
        <span className="t">{b.asks ? ASKS : `Not running since ${when(session.updatedAt)}. Sending a message resumes it`}</span>
        <button type="button" className="cb" disabled={(b.busy && !b.asks) || !online} onClick={b.go}>{b.asks ? 'Show terminal' : b.busy ? 'Connecting to Claude' : 'Resume'}</button>
      </div>
    </>
  );
}
