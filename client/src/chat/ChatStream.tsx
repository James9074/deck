// The conversation. Only a window of it is drawn; it grows upward when you scroll there, and never moves what you are reading.

import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import type { AgentSummary, Item, LivePrompt, LiveState, MediaRef, SessionState, SessionSummary } from '@shared/types.ts';
import { settlePending, usePending } from '../lib/drafts.ts';
import { loadOlder, useAgents } from '../lib/feeds.ts';
import { dur, when } from '../lib/format.ts';
import { Icon } from '../ui/Icon.tsx';
import { hostOf, isAway, useDeck } from '../lib/store.ts';
import { anchorItem, blockOf, createReader, isImage, turnEnds, picturesIn, useTranscript, windowStart, type Block } from '../lib/transcript.ts';
import { CrewContext, useCrew } from './agents.tsx';
import { AnsweredLine, BlockView, isSilent, PendingBubble } from './blocks.tsx';
import { ForkHere } from './ForkHere.tsx';
import type { GoTo } from './handles.ts';
import { markWords, unmark } from './marks.ts';
import { inspect } from '../lib/inspect.ts';
import { flightOf, waitsFor } from './flight.ts';
import { NowLine, runningCall, useStop } from './NowLine.tsx';
import { Picture } from './picture.tsx';
import { PromptCard, promptFor, type PromptCardHandle } from './Prompt.tsx';
import { useStick } from './stick.ts';

const MORE_AT = 900, STEP = 60, TRIM_AT = 420, LOOKED_MS = 2000, JUST_MS = 4000;
const FAR = 240, BEHIND = 24, AHEAD = 60; // rows: a place further from the end than this is drawn with so many before it and after it

const NONE_PENDING: ReturnType<typeof usePending> = [];

/** What an agent was given to do: nobody here wrote it, so it is no bubble. The first lines, and all of it when asked. */
const TaskCard = memo(function TaskCard({ text }: { text: string }) {
  const [all, setAll] = useState(false), t = text.trim(), long = t.length > 320 || t.split('\n').length > 4;
  return (
    <section className="cx-task" aria-label="Task">
      <h3>Task</h3>
      <div className={long && !all ? 'cut' : undefined}>{t}</div>
      {long && <button type="button" className="cx-task-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Less' : 'All of it'}<Icon name={all ? 'up' : 'down'} size={13} /></button>}
    </section>
  );
});
/** How it ended. What it handed back may be in no message of its own. */
const AgentEnd = memo(function AgentEnd({ a }: { a: AgentSummary }) {
  const took = a.startedAt && a.endedAt ? ` after ${dur(Math.floor((a.endedAt - a.startedAt) / 1000) * 1000)}` : '';
  const says = a.status === 'failed' ? a.error ?? a.line : a.line;
  return <div className={`cx-agend${a.status === 'failed' ? ' bad' : ''}`}><b>{a.status === 'done' ? 'Finished' : a.status === 'failed' ? 'Failed' : 'Stopped'}{took}</b>{says && <p>{says}</p>}</div>;
});

const nap = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
const frame = (): Promise<void> => new Promise(r => requestAnimationFrame(() => r()));
const OPENABLE = '[data-open]:not(.md-file)';

/* Answers given here, shown as one line where the card was. They live as long as the page. */
interface Answer { sig: string; label: string; ts: number; kind: LivePrompt['kind']; after: string | undefined }
const answersBy = new Map<string, Answer[]>();

export interface StreamHandle {
  goToItem(itemId: string, o?: GoTo): void;
  goToPrompt(): boolean;
  toEnd(): void;
  move(step: 1 | -1): void;
  focus(): void;
  stop(): void;
}

export interface ChatStreamProps {
  host: string; sid: string; leafId: string;
  agentId?: string; // the conversation of this agent of it
  session: SessionSummary | undefined;
  hostName: string; online: boolean; live: LiveState | null;
  focused: boolean; shown: boolean; // not behind the terminal
  beside?: boolean; // pictures may stand beside the text
  slot?: (el: HTMLElement | null) => void; // see NowLine
  tail?: (said: string) => ReactNode; // under what Claude said last, when it is done
  lead?: ReactNode; // what it begins with, until that is there
  ref?: Ref<StreamHandle>;
}

const LINES: ReadonlySet<Block['k']> = new Set<Block['k']>(['group', 'todo', 'question']); // 32 px rows sit closer together

const SinceLine = ({ text }: { text: string }) => <span className="cx-since" role="separator" aria-label={text}><span>{text}</span></span>;

type PictureBlock = Extract<Block, { k: 'picture' }>;
const sentPics = (b: Block | undefined): MediaRef[] | undefined => (b?.k === 'sent' && b.item.media.some(isImage) ? b.item.media : undefined);
/** `side`: the picture of this run, on the right of it and of what follows. `row`: this one's, side by side. */
const NO_ENDS: ReadonlyMap<string, string> = new Map();
const BlockRow = memo(function BlockRow({ b, since, side, row, below, end }: { b: Block; since?: string; side?: PictureBlock; row?: MediaRef[]; below?: MediaRef[] /* a row of its pictures follows */; end?: string /* of the turn before it: what can be gone on from there */ }) {
  const beside = useMemo(() => (side ? [side.media.id] : below?.map(m => m.id)), [side, below]);
  return (
    <div className={`cx-cr cx-cr-${b.k}${LINES.has(b.k) ? ' cx-ln' : ''}${side ? ' cx-sided' : ''}`} data-b={b.id} data-p={side && side !== b ? side.id : undefined}>
      {since && <SinceLine text={since} />}
      {side && <Picture media={side.media} items={side.all} at="side" />}
      {end && <ForkHere at={end} />}
      {side !== b && <BlockView b={b} beside={beside} row={row} />}
    </div>
  );
});

export const ChatStream = memo(function ChatStream({ host, sid, agentId, leafId, session: whole, hostName, online, live, focused, shown, beside, slot, tail, lead, ref }: ChatStreamProps) {
  const t = useTranscript(host, agentId ? { sid, agentId } : { sid }), session = agentId ? undefined : whole; // of an agent nothing is asked and nothing sent
  const waitingToGo = usePending(host, sid), pending = agentId ? NONE_PENDING : waitingToGo;
  const { agents, workflows, loaded, older } = useAgents(host, sid), hasOlder = !!older, askOlder = useCallback(() => loadOlder(host, sid), [host, sid]), crew = useCrew(agents, workflows, loaded, hasOlder ? askOlder : undefined);
  const agent = agentId ? agents.find(a => a.id === agentId) : undefined, at_work = agent?.status === 'running' || agent?.status === 'queued';
  const state: SessionState = agentId ? (at_work ? 'working' : 'idle') : session?.state ?? 'idle', working = state === 'working', running = !!session && session.kind !== 'ended' && session.pid !== undefined;
  const name = agentId ? agent?.label ?? 'Agent' : session?.name ?? 'Session';

  useEffect(() => { if (!agentId) settlePending(host, sid, t.items); }, [host, sid, agentId, t.items]);

  /* ------------------------------------------------------------- blocks */

  const [read] = useState(createReader);
  const raw = read(t.items, working || state === 'needs');
  const blocks = useMemo(() => raw.filter(b => !isSilent(b)), [raw]);

  const near = useRef<() => void>(() => {}), onward = useRef<() => void>(() => {}), short = useRef(false);
  const stick = useStick(agentId ? `${host}/${sid}/${agentId}` : `${host}/${sid}`, (top, far) => { if (top < MORE_AT) near.current(); if (far < MORE_AT && short.current) onward.current(); }, short);
  const { scroller, column, away, saved } = stick;

  const [start, setStart] = useState<string | null>(null); // item id of the first row drawn
  const from = useMemo(() => {
    if (!blocks.length) return 0;
    const i = start ? blockOf(blocks, start) : -1;
    if (i >= 0) return i;
    const back = saved && !saved.follow && saved.block ? blocks.findIndex(b => b.id === saved.block) : -1;
    const w = windowStart(blocks);
    return back >= 0 ? Math.min(w, Math.max(0, back - 30)) : w;
  }, [blocks, start, saved]);
  /* A place far back is drawn with what is around it, not with everything from there on. */
  const [till, setTill] = useState<string | null>(null); // item id of the last row drawn; none: to the end
  const to = useMemo(() => {
    const i = till ? blockOf(blocks, till) : -1;
    if (i >= 0) return i + 1 > from ? i + 1 : blocks.length;
    const back = !till && !start && saved && !saved.follow && saved.block ? blocks.findIndex(b => b.id === saved.block) : -1;
    return back >= 0 && blocks.length - back > FAR ? back + AHEAD : blocks.length;
  }, [blocks, till, start, saved, from]);
  short.current = to < blocks.length;
  const latest = useRef({ t, blocks, from, to });
  latest.current = { t, blocks, from, to };

  useLayoutEffect(() => {
    if (!blocks.length) return;
    if (till && blockOf(blocks, till) < 0) setTill(null); // all of it was replaced
    if (!start || blockOf(blocks, start) < 0) { setStart(anchorItem(blocks[from]!)); if (!till && to < blocks.length) setTill(anchorItem(blocks[to - 1]!)); }
    else if (stick.following() && !till && blocks.length - from > TRIM_AT) { const w = windowStart(blocks); if (w > from) setStart(anchorItem(blocks[w]!)); } // hours at the end: let go of what is far above
  }, [blocks, start, from, till, to, stick]);

  // come back to the line this chat was left at
  const placed = useRef(!saved || saved.follow);
  useLayoutEffect(() => {
    if (placed.current || !blocks.length || !scroller.current?.clientHeight) return;
    placed.current = true;
    const id = saved?.block && CSS.escape(saved.block), row = id ? column.current?.querySelector<HTMLElement>(`[data-b="${id}"], [data-p="${id}"]`) : null;
    if (row) stick.toRow(row, saved?.top ?? 16); else stick.toEnd();
  }, [blocks, saved, stick, scroller, column]);

  /* ------------------------------------------------------------ earlier */

  const busy = useRef(false);
  const earlier = useCallback(async () => {
    if (busy.current || !scroller.current?.clientHeight) return;
    busy.current = true;
    try {
      if (latest.current.from === 0) {
        const { t: x } = latest.current;
        if (!x.hasEarlier || x.error) return;
        await x.loadEarlier();
        await frame();
      }
      await stick.still();
      const { blocks: b, from: f } = latest.current;
      if (f > 0) setStart(anchorItem(b[Math.max(0, f - STEP)]!));
    } finally { busy.current = false; }
  }, [stick, scroller]);
  near.current = () => void earlier();
  const going = useRef(false);
  onward.current = () => void (async () => {
    if (going.current || !scroller.current?.clientHeight) return;
    going.current = true;
    try {
      await stick.still();
      const { blocks: b, to: n } = latest.current;
      if (n < b.length) setTill(n + STEP >= b.length ? null : anchorItem(b[n + STEP - 1]!));
    } finally { going.current = false; }
  })();
  useEffect(() => { const el = scroller.current; if (short.current && shown && el && el.scrollHeight - el.scrollTop - el.clientHeight < MORE_AT) onward.current(); }, [to, shown, scroller]);
  const jump = useRef(0); // the last one wins, and going to the end is one
  useEffect(() => () => { jump.current++; }, []);
  const toLast = useCallback(() => { jump.current++; const b = latest.current.blocks; if (short.current) setStart(anchorItem(b[windowStart(b)]!)); setTill(null); stick.toEnd(); }, [stick]);
  const more = from > 0 || t.hasEarlier;
  useEffect(() => { if (more && shown && blocks.length && !t.error && scroller.current && scroller.current.scrollTop < MORE_AT) void earlier(); }, [more, shown, from, blocks.length, t.items.length, t.error, earlier, scroller]);

  /* ----------------------------------------------- new since you looked */

  const key = agentId ? `${host}/${sid}/${agentId}` : `${host}/${sid}`;
  const newest = t.items.at(-1)?.ts ?? 0;
  const mark = useRef(useDeck.getState().seen[key] ?? 0); // everything up to here was looked at
  const [since, setSince] = useState<number | null>(null);
  const [awake, setAwake] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus());
  useEffect(() => {
    const look = () => setAwake(document.visibilityState === 'visible' && document.hasFocus());
    look();
    addEventListener('focus', look); addEventListener('blur', look); document.addEventListener('visibilitychange', look);
    return () => { removeEventListener('focus', look); removeEventListener('blur', look); document.removeEventListener('visibilitychange', look); };
  }, []);
  const watching = !agentId && focused && shown && awake && !away && t.items.length > 0;
  const first = useRef(true), looked = useRef(false);
  useEffect(() => { // something arrived while nobody was looking: the line moves to where you left off
    if (!t.items.length) return;
    if ((first.current || !watching) && mark.current && newest > mark.current) { if (looked.current) setSince(mark.current); else setSince(s => s ?? mark.current); looked.current = false; }
    first.current = false;
  }, [newest, watching, t.items.length]);
  useEffect(() => {
    if (!watching) return;
    let seen = false;
    const look = () => {
      seen = looked.current = true;
      const at = latest.current.t.items.at(-1)?.ts ?? 0;
      if (at <= mark.current) return;
      mark.current = Math.max(at, Date.now());
      useDeck.getState().markSeen(host, sid);
    };
    let every: ReturnType<typeof setInterval> | undefined;
    const wait = setTimeout(() => { look(); every = setInterval(look, 5000); }, LOOKED_MS);
    return () => { clearTimeout(wait); clearInterval(every); if (seen) look(); };
  }, [watching, host, sid]);
  const sinceAt = useMemo(() => (since === null ? -1 : blocks.findIndex(b => b.ts > since)), [blocks, since]);

  /* ------------------------------------------------------------- prompt */

  const card = useRef<PromptCardHandle>(null);
  const [answers, setAnswers] = useState<Answer[]>(() => answersBy.get(key) ?? []);
  const live_ = running && session?.kind === 'background' ? live : null;
  const prompt = session ? promptFor(session, live_) : undefined;
  const asked = !!prompt || (state === 'needs' && !!session && session.kind !== 'ended' && (running || session.kind === 'interactive'));
  const lastAnswer = answers.at(-1);
  const [, tick] = useState(0);
  const just = !!lastAnswer && Date.now() - lastAnswer.ts < JUST_MS && (!prompt || prompt.sig === lastAnswer.sig);
  useEffect(() => { if (!lastAnswer) return; const left = JUST_MS - (Date.now() - lastAnswer.ts); if (left <= 0) return; const x = setTimeout(() => tick(n => n + 1), left + 20); return () => clearTimeout(x); }, [lastAnswer]);
  const waiting = asked && !just;
  const onAnswered = useCallback((label: string, sig: string, kind: LivePrompt['kind']) => {
    setAnswers(old => { const next = [...old, { label, sig, kind, ts: Date.now(), after: latest.current.blocks.at(-1)?.id }].slice(-40); answersBy.set(key, next); return next; });
  }, [key]);
  const placedAnswers = useMemo(() => {
    const by = new Map<string, Answer[]>();
    // a question's answer is in the transcript; a permission's is only here
    for (const a of answers) if (a.after && (a.kind !== 'question' || (just && a === lastAnswer && !blocks.some(b => b.k === 'question' && b.ts >= a.ts - 60_000)))) (by.get(a.after) ?? by.set(a.after, []).get(a.after)!).push(a);
    return by;
  }, [answers, blocks, just, lastAnswer]);

  const [cardSeen, setCardSeen] = useState(true), cut = to < blocks.length; // the card is at the end, which is not drawn
  useEffect(() => {
    const el = card.current?.el(), root = scroller.current;
    if (!waiting || !el || !root) { setCardSeen(!waiting || !cut); return; }
    const io = new IntersectionObserver(([e]) => setCardSeen(!!e?.isIntersecting), { root, threshold: 0.15, rootMargin: '0px 0px -44px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [waiting, scroller, cut]);

  /* ---------------------------------------------------------- now, jump */

  const call = useMemo(() => (working ? runningCall(t.items) : undefined), [working, t.items]);
  // Claude has finished: its screen says so or, where that is not to be had, the record. A message on its way starts it again.
  const resting = working && !pending.length && (live_?.attach === 'ready' && live_.busy !== undefined ? !live_.busy : t.items.at(-1)?.k === 'turn');
  const waits = useMemo(() => waitsFor(state, resting, flightOf({ agents, workflows })), [state, resting, agents, workflows]);
  const began = useRef({ working: true, at: 0 }); // it may have started working after a long silence
  if (began.current.working !== working) began.current = { working, at: working && t.items.length ? Date.now() : 0 };
  const { stopping, stop } = useStop(host, sid, state);
  const canStop = running && session?.kind === 'background' && online;

  const wantMenu = running && state !== 'needs' && live_?.attach === 'ready' && live_.prompt?.kind === 'other';
  const [menu, setMenu] = useState(false); // a screen caught between two paints is not a menu
  useEffect(() => { if (!wantMenu) { setMenu(false); return; } const x = setTimeout(() => setMenu(true), 1200); return () => clearTimeout(x); }, [wantMenu]);

  const lastId = t.items.at(-1)?.id, leftAt = useRef(lastId), [fresh, setFresh] = useState(false);
  useEffect(() => { if (!away) { leftAt.current = lastId; setFresh(false); } else if (lastId !== leftAt.current) setFresh(true); }, [away, lastId]);

  const sent = useRef(pending.length);
  useEffect(() => { if (pending.length > sent.current) toLast(); sent.current = pending.length; }, [pending.length, toLast]); // you just sent something: show it

  const toEnd = useCallback(() => { toLast(); scroller.current?.focus({ preventScroll: true }); }, [toLast, scroller]);
  const again = useRef<() => unknown>(() => {});
  const toPrompt = useCallback((): boolean => {
    const el = card.current?.el();
    if (!el) { // at the end, which is not drawn
      if (short.current) { toLast(); void (async () => { for (let k = 0; k < 20 && !card.current?.el(); k++) await frame(); if (card.current?.el()) again.current(); })(); }
      return false;
    }
    const box = scroller.current;
    if (box && el.offsetHeight > box.clientHeight - 60) stick.toRow(el.closest<HTMLElement>('.cr') ?? el); else stick.toEnd();
    card.current?.focus();
    return el.contains(document.activeElement); // false while something still covers the chat
  }, [stick, scroller, toLast]);
  again.current = toPrompt;

  useImperativeHandle(ref, () => ({
    goToPrompt: toPrompt,
    toEnd: toLast,
    stop,
    focus: () => scroller.current?.focus({ preventScroll: true }),
    goToItem: (id, o = {}) => void (async () => {
      const me = ++jump.current, over = () => me !== jump.current;
      unmark();
      for (let k = 0; k < 50 && !latest.current.t.fresh; k++) { await nap(60); if (over()) return; } // what is kept from before may lack it, or have it somewhere else
      for (let n = 0, late = 0; n < 60; n++) {
        const { blocks: b, from: f, t: x } = latest.current, end = x.items.at(-1);
        let i = blockOf(b, id);
        if (i < 0 && o.ts !== undefined && end && o.ts > end.ts) { // said just now: it is about to come
          if (late++ < 25) { await nap(80); if (over()) return; n--; continue; }
          toLast();
          return;
        }
        if (i < 0 && o.ts !== undefined && b.length && (!x.hasEarlier || x.items[0]!.ts < o.ts - 60_000)) { // taken back since, or drawn as a part of something: where it was
          i = Math.max(0, b.findLastIndex(y => y.ts <= o.ts!));
          if (!x.items.some(y => y.id === id)) useDeck.getState().notify({ tone: 'info', text: 'That is no longer in the conversation. This is where it was' });
        }
        if (i >= 0) {
          const far = b.length - i > FAR;
          if (i < f || i >= latest.current.to || (far && !short.current)) {
            stick.letGo();
            setStart(anchorItem(b[Math.max(0, i - (far ? BEHIND : 8))]!));
            setTill(far ? anchorItem(b[i + AHEAD]!) : null);
          }
          const rowOf = () => column.current?.querySelector<HTMLElement>(`[data-b="${CSS.escape(b[i]!.id)}"], [data-p="${CSS.escape(b[i]!.id)}"]`);
          for (let k = 0; k < 30 && !rowOf(); k++) await frame();
          await frame();
          if (over()) return;
          const row = rowOf();
          if (!row) return;
          stick.toRow(row);
          row.classList.remove('hit');
          void row.offsetWidth;
          row.classList.add('hit');
          if (!o.words?.length) return;
          const at = markWords(row, o.words), box = scroller.current?.getBoundingClientRect(), r = at?.getBoundingClientRect();
          if (r && box && (r.bottom > box.bottom - 60 || r.top < box.top)) stick.toRow(row, box.height / 3 - (r.top - row.getBoundingClientRect().top)); // far down in a long one
          else if (!at && b[i]!.k === 'user' && blockOf(b, id) === i) inspect(leafId, host, sid, { k: 'turn', id: b[i]!.id }); // in a part of it that the chat does not show
          return;
        }
        if (!x.hasEarlier) return;
        await x.loadEarlier(o.ts === undefined ? undefined : 1000);
        if (over()) return;
        await frame();
        if (over()) return;
        if (latest.current.t.error) { useDeck.getState().notify({ tone: 'bad', text: `That far back could not be loaded. ${latest.current.t.error}` }); return; }
      }
    })(),
    move: step => {
      const box = scroller.current, col = column.current;
      if (!box || !col) return;
      const all = [...col.querySelectorAll<HTMLElement>(OPENABLE)].filter(e => e.offsetParent !== null), at = all.indexOf(document.activeElement as HTMLElement);
      let next: HTMLElement | undefined;
      if (at >= 0) next = all[at + step];
      else {
        const b = box.getBoundingClientRect(), seen = all.filter(e => { const r = e.getBoundingClientRect(); return r.bottom > b.top && r.top < b.bottom - 44; });
        next = step < 0 ? seen.at(-1) ?? all.at(-1) : seen[0] ?? all.at(-1);
      }
      next?.focus({ preventScroll: true });
      next?.scrollIntoView({ block: 'nearest' });
    },
  }), [toPrompt, toLast, stick, stop, scroller, column, leafId, host, sid]);

  /* --------------------------------------------------------------- draw */

  const ends = useMemo(() => (agentId ? NO_ENDS : turnEnds(t.items)), [agentId, t.items]);
  const rows: ReactNode[] = [];
  const task = agentId && !t.hasEarlier ? blocks.findIndex(b => b.k !== 'event') : -1; // a workflow's agent begins with a line on what it was started for
  /* The newest is large, those before it are beside the text. Which one that is does not change while one reads further up. */
  const newestPic = beside ? blocks.findLastIndex(b => b.k === 'picture' || !!sentPics(b)) : -1, large = useRef<{ id?: string }>({});
  const held = away && beside && large.current.id ? blocks.findIndex(b => b.id === large.current.id) : -1;
  const last = !beside ? -1 : away && large.current.id ? (held >= 0 ? held : blocks.length) : newestPic;
  useEffect(() => { if (!away || !large.current.id) large.current.id = blocks[newestPic]?.id; });
  const sided = (i: number): PictureBlock | undefined => { const p = blocks[i]; return p?.k === 'picture' && i < last ? p : undefined; };
  const atLast = blocks[last], lastRow = atLast?.k === 'picture' ? atLast : undefined, abreast = useMemo(() => (lastRow ? picturesIn(lastRow.all) : undefined), [lastRow]);
  let due = false; // the line "New since" belongs to a row that is drawn beside another
  for (let i = from; i < to; i++) {
    const b = blocks[i]!, own = sided(i), side = own ?? (b.k === 'group' ? sided(i + 1) : undefined);
    if (own && i > from && blocks[i - 1]!.k === 'group') { due ||= i === sinceAt; continue; }
    const here = (i === sinceAt || due) && i > 0;
    due = false;
    if (i === task && b.k === 'user') { rows.push(<div className="cx-cr" key={b.id} data-b={b.id}><TaskCard text={b.item.text} /></div>); continue; }
    rows.push(<BlockRow key={b.id} b={b} since={here ? `New since ${when(since!)}` : undefined} side={side} row={i === last ? abreast : undefined} below={b.k !== 'group' ? undefined : sentPics(blocks[i + 1]) ?? (i === last - 1 ? abreast : undefined)} end={b.k === 'user' ? ends.get(b.id) : undefined} />);
    for (const a of placedAnswers.get(b.id) ?? []) rows.push(<div className="cx-cr cx-ln" key={`ans:${a.ts}`} data-b={`ans:${a.ts}`}><AnsweredLine label={a.label} /></div>);
  }
  const known = useDeck(s => !!hostOf(s, host)?.loaded), [gone, setGone] = useState(false); // a session just started may not be listed yet
  useEffect(() => { setGone(false); if (session || agentId || !known) return; const x = setTimeout(() => setGone(true), 8000); return () => clearTimeout(x); }, [!session, agentId, known]);
  const wait = t.loading || (!agentId && !session && !gone && !blocks.length);
  const lost = useDeck(s => { const h = hostOf(s, host); return !!h && isAway(h); });
  const status = useDeck(s => hostOf(s, host)?.info?.status), lastSeen = useDeck(s => hostOf(s, host)?.info?.lastSeen), downSince = useDeck(s => { const l = hostOf(s, host)?.link; return l && l.state !== 'open' && l.attempts > 2 ? l.since : 0; });
  const unreachable = online || !wait || blocks.length ? '' : status === 'unauthorized' ? `Sign-in to ${hostName} failed` : status === 'offline' || downSince ? (lastSeen || downSince ? `Offline since ${when(lastSeen || downSince)}` : 'Offline') : '';
  const begins = blocks.length || pending.length || t.error || unreachable || gone ? undefined : lead;
  const empty = !wait && !t.error && !blocks.length && !pending.length && !asked && !begins;

  return (
    <CrewContext.Provider value={crew}>
      <div className="cx-stream-wrap">
        <div className="cx-stream scroll" ref={scroller} tabIndex={0} role="region" aria-label={name} data-focus-target={shown ? '' : undefined}>
          <div className={`cx-col${empty || unreachable || (!blocks.length && t.error) ? ' blank' : ''}`} ref={column}>
            {blocks.length > 0 && more && (
              <div className="cx-col-top" key="top">
                {t.error ? <><span>{t.error}</span><button type="button" className="btn" onClick={() => void t.retry()}>Try again</button></> : <><i /><i /><span className="sr" role="status">{t.loading ? 'Loading' : ''}</span></>}
              </div>
            )}
            {begins ?? (!blocks.length && wait && !t.error && !unreachable && <Boxes key="boxes" />)}
            {unreachable && !t.error && <div className="cx-none" role="status" key="off"><p>{unreachable}</p></div>}
            {!blocks.length && t.error && <div className="cx-none" role="alert" key="err"><p>{t.error}</p><button type="button" className="btn" onClick={() => void t.retry()}>Try again</button></div>}
            {empty && <div className="cx-none" key="empty"><p>{agentId ? (agent || !loaded ? 'It has written nothing yet' : 'No longer here') : gone ? 'No longer here' : session?.kind === 'ended' ? 'Nothing here yet' : 'Nothing here yet. Send a message to start'}</p></div>}
            {rows}
            {to < blocks.length && <div className="cx-col-top" key="on"><i /><i /></div>}
            {agentId && agent && !at_work && blocks.length > 0 && to === blocks.length && <div className="cx-cr" key="ended"><AgentEnd a={agent} /></div>}
            {gone && blocks.length > 0 && to === blocks.length && <div className="cx-cr" key="gone"><div className="cx-ev"><span>No longer here</span></div></div>}
            {to === blocks.length && pending.map(p => <div className="cx-cr cx-cr-user" key={`pend:${p.id}`}><PendingBubble p={p} /></div>)}
            {tail && session && !working && !waiting && !wait && !pending.length && blocks.length > 0 && to === blocks.length && <div className="cx-cr" key="tail">{tail(saidLast(t.items))}</div>}
            {waiting && session && to === blocks.length && <div className="cx-cr cx-cr-prompt" key="prompt"><PromptCard ref={card} session={session} hostName={hostName} live={live_} online={online} onAnswered={onAnswered} /></div>}
          </div>
        </div>
        <NowLine state={state} waits={waits} call={call} since={Math.max(newest, began.current.at) || Date.now()} lost={lost} waiting={waiting} cardSeen={cardSeen} menu={menu} canStop={!!canStop} stopping={stopping} onStop={stop} onAnswer={toPrompt} away={away && blocks.length > 0} fresh={fresh} onEnd={toEnd} slot={slot} />
      </div>
    </CrewContext.Provider>
  );
});

const saidLast = (items: readonly Item[]): string => { const x = items.findLast(i => i.k === 'say'); return x?.k === 'say' ? x.md : ''; };

/** Plain boxes at about final size while the first page is on its way. */
const Boxes = () => (
  <div className="cx-boxes" aria-hidden="true"><b style={{ width: '52%' }} /><i /><i style={{ width: '94%' }} /><i style={{ width: '61%' }} /><u /><i style={{ width: '88%' }} /><i style={{ width: '40%' }} /><u /></div>
);
