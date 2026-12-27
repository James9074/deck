// When Claude needs an answer. The card carries the labels read from the live screen, in its order; the server re-reads the screen
// before it presses anything. A card that changes under the pointer ignores it for half a second.

import { memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import type { LivePrompt, LiveState, Needs, PromptOption, SessionSummary } from '@shared/types.ts';
import { api } from '../lib/api.ts';
import { sessionOf, useDeck } from '../lib/store.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { useChat } from './ctx.ts';
import { goToPrompt } from './handles.ts';

const LOCK_MS = 500;
/** These open another box on Claude's screen, so they are answered there. */
const ELSEWHERE = /^(type something|chat about this)\.?$/i;
const cut = (label: string): boolean => /(…|\.\.\.)$/.test(label.trim()) || !label.trim();
const wants = (p: LivePrompt): boolean => p.needsTerminal || p.options.length === 0 || p.options.some(o => cut(o.label));
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

function describe(o: PromptOption, needs: Needs | undefined): string | undefined {
  for (const q of needs?.questions ?? []) { const hit = q.options.find(x => same(x.label, o.label)); if (hit?.description) return hit.description; }
  return undefined;
}

/** In auto mode a model of Claude decides: not offered in a session on a model of its machine. The server refuses it too. */
const AUTO = /\bauto(?: |-)?mode\b/i;
export const offeredIn = (s: Pick<SessionSummary, 'local'>, p: LivePrompt): LivePrompt => (s.local && p.options.some(o => AUTO.test(o.label)) ? { ...p, options: p.options.filter(o => !AUTO.test(o.label)) } : p);

/** Is there something to answer here? The live screen knows first; the session list is the fallback. */
export function promptFor(s: Pick<SessionSummary, 'state' | 'kind' | 'local'>, live: LiveState | null): LivePrompt | undefined {
  const p = live?.attach === 'ready' ? live.prompt : undefined;
  return p && (p.kind !== 'other' || s.state === 'needs') ? offeredIn(s, p) : undefined;
}

export interface PromptCardHandle { focus(): void; el(): HTMLElement | null }
export interface PromptCardProps {
  session: SessionSummary; hostName: string; live: LiveState | null; online: boolean;
  onAnswered: (label: string, sig: string, kind: LivePrompt['kind']) => void;
  ref?: Ref<PromptCardHandle>;
}

export const PromptCard = memo(function PromptCard({ session, hostName, live, online, onAnswered, ref }: PromptCardProps) {
  const { host, sid, open, terminal } = useChat();
  const card = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => card.current?.focus({ preventScroll: true }), el: () => card.current }), []);

  // a mismatch comes back with the screen as it is now; it stands until the live feed says something newer
  const [fresh, setFresh] = useState<{ p: LivePrompt; over: string | undefined } | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const fed = promptFor(session, live), prompt = fresh && fresh.over === fed?.sig ? offeredIn(session, fresh.p) : fed;
  const sig = prompt?.sig ?? '';

  // locked from the moment a new prompt is drawn
  const drawn = useRef({ sig: '', at: 0 });
  if (drawn.current.sig !== sig) drawn.current = { sig, at: performance.now() };
  const [locked, setLocked] = useState(true);
  useEffect(() => { setLocked(true); const t = setTimeout(() => setLocked(false), LOCK_MS); return () => clearTimeout(t); }, [sig]);
  // a redrawn card drops the selection but keeps the focus, so Enter cannot send an option nobody chose
  const inside = useRef(false);
  const focusIn = () => { inside.current = true; };
  const focusOut = (e: FocusEvent) => { const to = e.relatedTarget as Node | null; if (to) inside.current = !!card.current?.contains(to); else setTimeout(() => { inside.current = !!card.current?.contains(document.activeElement); }); };
  useLayoutEffect(() => { if (inside.current && !card.current?.contains(document.activeElement)) card.current?.focus({ preventScroll: true }); }, [sig]);

  const last = useRef(sig);
  useEffect(() => { if (last.current && sig && last.current !== sig) setBusy(null); if (sig && last.current !== sig && fed?.sig === sig) setNote(''); last.current = sig; }, [sig, fed?.sig]);

  const answer = async (o: PromptOption) => {
    if (!prompt || busy || !online || performance.now() - drawn.current.at < LOCK_MS) return;
    if (ELSEWHERE.test(o.label.trim())) { terminal(); return; }
    setBusy(o.digit);
    setNote('');
    try {
      const r = await api.answer(host, sid, { sig: prompt.sig, digit: o.digit, label: o.label });
      if (r.ok) onAnswered(o.label, prompt.sig, prompt.kind);
      else {
        setNote(r.error === 'changed' ? 'The options changed. Nothing was sent' : r.error === 'attach-failed' ? `Couldn’t reach Claude on ${hostName}` : r.error === 'gone' ? 'This session has ended' : r.message);
        if (r.prompt) setFresh({ p: r.prompt, over: fed?.sig });
      }
    } catch (e) { setNote((e as Error).message); }
    setBusy(null);
  };

  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const opts = [...(card.current?.querySelectorAll<HTMLElement>('[data-opt]') ?? [])], i = opts.indexOf(document.activeElement as HTMLElement);
    const to = (n: number) => { e.preventDefault(); opts[(n + opts.length) % opts.length]?.focus(); };
    if (!opts.length) return;
    if (e.key === 'ArrowDown' || e.key === 'j') to(i + 1);
    else if (e.key === 'ArrowUp' || e.key === 'k') to(i < 0 ? -1 : i - 1);
    else if (/^[0-9]$/.test(e.key)) { const o = opts.find(x => x.dataset.opt === e.key); if (o) { e.preventDefault(); o.focus(); } }
  };

  const asks = prompt?.kind === 'question' || (!prompt && session.needs?.kind === 'question');
  const only = session.needs?.questions?.length === 1 ? session.needs.questions[0]! : undefined; // one question is its own title, so nothing jumps when the live screen arrives
  const title = prompt ? (asks ? prompt.body || prompt.title : prompt.title) : only?.question ?? 'Claude needs your answer';
  const term = !prompt ? live?.attach === 'failed' : wants(prompt);
  const here = session.kind === 'background';

  let body: ReactNode = null, foot: ReactNode = null;
  if (prompt) {
    body = <>{!asks && prompt.body && <pre tabIndex={0} role="group" aria-label={prompt.title}>{prompt.body}</pre>}{prompt.notes.map((n, i) => <p key={i}>{n}</p>)}</>;
    if (term) body = <>{body}{prompt.options.length > 0 && <ol className="cx-pc-list">{prompt.options.map(o => <li key={o.digit}><span className="num">{o.digit}</span>{o.label}</li>)}</ol>}</>;
    else foot = (
      <div className="cx-opts" role="group" aria-label={title}>
        {prompt.options.map(o => {
          const about = describe(o, session.needs);
          return (
            <button key={`${sig}:${o.digit}`} type="button" className="cx-opt" data-opt={o.digit} aria-disabled={locked || !!busy || !online} onClick={() => void answer(o)}>
              <span className="cx-opt-n num">{o.digit}</span><span className="cx-opt-t"><b>{o.label}</b>{about && <span>{about}</span>}</span>
              {busy === o.digit ? <StateIcon state="working" title="Sending" /> : ELSEWHERE.test(o.label.trim()) ? <Icon name="term" size={14} /> : <Icon name="chev" size={14} />}
            </button>
          );
        })}
      </div>
    );
  } else {
    body = session.needs?.questions?.length
      ? session.needs.questions.map((q, i) => <div className="cx-pc-q" key={i}>{!only && <b>{q.question}</b>}<ul className="cx-pc-list">{q.options.map((o, j) => <li key={j}>{o.label}{o.description && <span>{o.description}</span>}</li>)}</ul></div>)
      : session.needs?.summary ? <pre tabIndex={0} role="group" aria-label="Claude needs your answer">{session.needs.summary}</pre> : session.line ? <p>{session.line}</p> : null;
  }
  if (!here) foot = <p className="cx-pc-where">Answer on {hostName}</p>;
  else if (!prompt && !term) foot = <p className="cx-pc-where" role="status">Connecting to Claude</p>;
  const details = (e: MouseEvent) => { e.stopPropagation(); open({ k: 'prompt' }); };

  return (
    <div className={`cx-pc${asks ? ' ask' : ''}`} ref={card} tabIndex={-1} role="group" aria-label={`Claude needs your answer. ${title}`} data-keys="own" data-prompt onKeyDown={keys} onFocus={focusIn} onBlur={focusOut}>
      <div className="cx-pc-head">
        {!asks && <StateIcon state="needs" />}<h3>{title}</h3>
        <button type="button" className="ib cx-pc-more" aria-label="Prompt" title="Prompt" data-open onClick={details}><Icon name="chev" size={15} /></button>
      </div>
      {body}
      {!prompt && live?.attach === 'failed' && <p className="bad">{live.error || `Couldn’t reach Claude on ${hostName}`}</p>}
      {foot}
      {here && term && <div className="cx-pc-btns"><button type="button" className="btn" data-opt="t" onClick={terminal}><Icon name="term" size={15} />Answer in terminal</button></div>}
      <p className="cx-pc-note" role="status">{note}</p>
    </div>
  );
});

/** One line with Answer, for whatever covers the chat while its session waits. Nothing while it does not. */
export function PromptBar({ host, sid, onAnswer }: { host: string; sid: string; onAnswer?: () => void }) {
  const waiting = useDeck(s => sessionOf(s, host, sid)?.state === 'needs');
  const line = useDeck(s => sessionOf(s, host, sid)?.line ?? ''), name = useDeck(s => sessionOf(s, host, sid)?.name ?? '');
  const words = useMemo(() => [name, line].filter(Boolean).join('. '), [name, line]);
  if (!waiting) return null;
  return (
    <div className="cx-pbar" role="status">
      <StateIcon state="needs" /><b>Waiting for you</b><span className="ellipsis" title={words}>{line}</span>
      <button type="button" className="btn" onClick={() => { onAnswer?.(); goToPrompt(host, sid); }}>Answer</button>
    </div>
  );
}
