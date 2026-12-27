// The rows of a chat at rest. Each is one kind of mark; anything that opens shows a ›, and opens beside the chat.

import { readList, type DeckSays } from '@shared/move.ts';
import { Fragment, memo, useId, useMemo, useState, type ReactNode } from 'react';
import { findTokens } from '@shared/composer.ts';
import type { Item, MediaRef } from '@shared/types.ts';
import { openLightbox } from '../app/overlays.ts';
import { dur, when } from '../lib/format.ts';
import { dropPending, type PendingMessage } from '../lib/drafts.ts';
import { FileHandle, Markdown, MarkdownContext } from '../lib/markdown.tsx';
import { useDeck } from '../lib/store.ts';
import { activity, isImage, lineImages, type Block, type ToolItem, type UserItem } from '../lib/transcript.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { Thumb } from '../ui/Thumb.tsx';
import { AgentCard, RunLine } from './agents.tsx';
import { useChat } from './ctx.ts';
import { MessageRow } from './message.tsx';
import { claudeNumber, ownNumbers, renamed } from './numbers.ts';
import { PictureRow } from './picture.tsx';
import { ImageChip, withPictures } from './pictures.tsx';
import { SentFiles } from './sent.tsx';

const MSG_LINES = 24, MSG_HEAD = 8, MSG_CHARS = 2400, MSG_CUT = 900, CMD_LINES = 6;
const isHttp = (u: string): boolean => /^https?:\/\//i.test(u);

/* ------------------------------------------------------------ your message */

const MENTION = /(^|\s)@((?:~\/|\/)[^\s]+)/g;
const PASTED = /\[Pasted text #([\w-]{1,64}) \+(\d{1,7}) lines?\]/g;
const pastedWords = (lines: number): string => `Pasted text, ${lines.toLocaleString('en-US')} ${lines === 1 ? 'line' : 'lines'}`;

interface Pasted { id: string; lines: number; head: string }
/** A long paste looks like a file: what it is, how long, and how it begins. */
function PasteCard({ lines, head, onOpen }: { lines: number; head?: string; onOpen?: () => void }) {
  const first = head?.split('\n').find(l => l.trim())?.trim().slice(0, 160);
  const inner = <><Icon name="file" size={20} /><span className="cx-paste-w"><b>Pasted text<small className="num">{lines.toLocaleString('en-US')} {lines === 1 ? 'line' : 'lines'}</small></b>{first && <i className="ellipsis">{first}</i>}</span></>;
  return onOpen ? <button type="button" className="cx-paste" data-open aria-label={`Open ${pastedWords(lines)}`} onClick={onOpen}>{inner}</button> : <span className="cx-paste">{inner}</span>;
}

interface Pics { own: ReadonlyMap<number, number>; sent: readonly MediaRef[]; shown: readonly MediaRef[] /* under their own numbers */ }
/** Your words with the tokens in them tinted. An image token opens its picture, counted from 1; an @path opens the file. */
function words(text: string, pics: Pics | undefined, host: string, openTurn?: () => void, pasted?: readonly Pasted[]): ReactNode[] {
  const marks: { start: number; end: number; node: ReactNode; block?: true }[] = [];
  const own = pics?.own ?? ownNumbers(text); // on its way: every picture is its own
  for (const m of text.matchAll(PASTED)) {
    const known = pasted?.find(p => p.id === m[1]), start = m.index;
    marks.push({ start, end: start + m[0].length, block: true, node: <PasteCard key={start} lines={known?.lines ?? Number(m[2])} head={known?.head} onOpen={openTurn} /> });
  }
  for (const t of findTokens(text)) {
    if (t.kind === 'paste') continue;
    const n = t.kind === 'image' ? own.get(t.n) : undefined, raw = n === undefined ? t.raw : t.raw.replace(`#${t.n}`, `#${n}`);
    const i = !pics || n === undefined ? -1 : pics.sent.findIndex(m => claudeNumber(m) === t.n), at = i < 0 && n !== undefined ? n - 1 : i;
    const node = t.kind === 'image' && pics && n === undefined ? <ImageChip key={t.start} n={t.n}>{t.raw}</ImageChip> // one that came with an earlier message
      : pics?.shown[at] ? <button key={t.start} type="button" className="cx-tok" onClick={() => openLightbox(host, [...pics.shown], at)}>{raw}</button> : <span key={t.start} className="cx-tok">{raw}</span>;
    marks.push({ start: t.start, end: t.end, node });
  }
  for (const m of text.matchAll(MENTION)) {
    const start = m.index + m[1]!.length, path = m[2]!.replace(/[.,;:!?)\]]+$/, '');
    if (!marks.some(x => x.start < start + path.length + 1 && x.end > start)) marks.push({ start, end: start + path.length + 1, node: <span key={start} className="cx-tok"><FileHandle path={path}>{`@${path}`}</FileHandle></span> });
  }
  marks.sort((a, b) => a.start - b.start);
  const out: ReactNode[] = [];
  let at = 0;
  let card = false; // it stands on lines of its own: the space around it goes
  for (const m of marks) {
    let s = text.slice(at, Math.max(at, m.start));
    if (card) s = s.replace(/^\s+/, '');
    if (m.block) s = s.replace(/\s+$/, '');
    if (s) out.push(s);
    out.push(m.node); at = m.end; card = !!m.block;
  }
  const rest = card ? text.slice(at).replace(/^\s+/, '') : text.slice(at);
  if (rest || !out.length) out.push(rest);
  return out;
}

/** A message without line breaks can be as long as any. Undefined: it is not. */
function cutLong(text: string, most: number): string | undefined {
  if (text.length <= most) return undefined;
  const s = text.slice(0, MSG_CUT), at = s.search(/\s\S*$/);
  return `${at > MSG_CUT / 2 ? s.slice(0, at) : s}…`;
}

const MessageBubble = memo(function MessageBubble({ item, showTime }: { item: UserItem; showTime: boolean }) {
  const { host, open } = useChat(), every = useDeck(s => s.prefs.times === 'all');
  const pics = useMemo<Pics>(() => { const sent = item.media.filter(isImage), own = ownNumbers(item.text, item.queued && !sent.length ? undefined : sent); return { own, sent, shown: renamed(sent, own) }; }, [item]), images = pics.shown;
  const lines = useMemo(() => item.text.split('\n'), [item.text]);
  const rest = lines.length > MSG_LINES + 2 ? lines.length - MSG_HEAD : 0, cut = cutLong(rest ? lines.slice(0, MSG_HEAD).join('\n') : item.text, rest ? MSG_CUT : MSG_CHARS), text = cut ?? (rest ? lines.slice(0, MSG_HEAD).join('\n') : item.text);
  const body = useMemo(() => words(text.trim(), pics, host, () => open({ k: 'turn', id: item.id }), item.pasted), [text, pics, host, open, item.id, item.pasted]);
  const pastes = (item.pasted ?? []).filter(p => !item.text.includes(`[Pasted text #${p.id} `)); // the token in the words is the handle then
  return (
    <>
      <div className={`cx-u${item.queued ? ' pale' : ''}`}>
        {images.length > 0 && <div className="cx-u-media">{images.map((m, i) => <Thumb key={m.id} host={host} media={m} items={images} index={i} size="list" />)}</div>}
        {text.trim() && <div className="cx-u-text">{body}</div>}
        {(rest > 0 || cut !== undefined) && <button type="button" className="cx-u-more" data-open onClick={() => open({ k: 'turn', id: item.id })}><span className="num">{rest > 0 ? `${rest} more lines` : 'All of it'}</span><Icon name="chev" size={14} /></button>}
        {pastes.length > 0 && <div className="cx-u-pastes">{pastes.map(p => <PasteCard key={p.id} lines={p.lines} head={p.head} onOpen={() => open({ k: 'turn', id: item.id })} />)}</div>}
      </div>
      {(showTime || every || item.queued) && <div className="cx-ut">{item.queued ? <span>Queued</span> : <button type="button" className="cx-th-text num" data-open aria-label={`Turn at ${when(item.ts)}`} onClick={() => open({ k: 'turn', id: item.id })}>{when(item.ts)}</button>}</div>}
    </>
  );
});

/** A message on its way. Pale until the transcript records it. */
export const PendingBubble = memo(function PendingBubble({ p }: { p: PendingMessage }) {
  const { host, sid, terminal } = useChat();
  const shell = p.mode === 'shell', text = (shell ? p.text.replace(/^!\s*/, '') : p.text).trim();
  const pastes = useMemo(() => p.attachments.filter(a => a.kind === 'paste').map(a => ({ id: String(a.n), lines: (a.text ?? '').split('\n').length, head: (a.text ?? '').slice(0, 240) })), [p.attachments]);
  const note = p.state === 'queued' ? 'Queued' : p.state === 'sending' ? 'Sending' : p.state === 'failed' ? p.error ?? '' : '';
  return (
    <>
      <div className={`cx-u${shell ? ' cx-u-shell' : ''}${p.state === 'failed' ? ' bad' : ' pale'}`}>
        {p.thumbs.length > 0 && <div className="cx-u-media">{p.thumbs.map((t, i) => <img key={i} src={t.src} alt={t.name} draggable={false} />)}</div>}
        {text && <div className="cx-u-text">{shell ? <><b aria-hidden="true">!</b>{text}</> : words(text, undefined, host, undefined, pastes)}</div>}
      </div>
      <div className={`cx-ut${p.state === 'failed' ? ' bad' : ''}`} role={p.state === 'failed' || p.state === 'unconfirmed' ? 'status' : undefined}>
        {p.state === 'unconfirmed' ? <button type="button" className="cx-th-text" onClick={terminal}>Not confirmed. Check the terminal</button> : <span>{note}</span>}
        {(p.state === 'unconfirmed' || p.state === 'failed') && <button type="button" className="cx-th-text cx-ut-drop" title="Takes it out of the conversation here. It stays in the messages you sent" onClick={() => dropPending(host, sid, p.id)}>Dismiss</button>}
      </div>
    </>
  );
});

/* ------------------------------------------------------------------- prose */

const Prose = memo(function Prose({ id, md }: { id: string; md: string }) {
  const { open } = useChat();
  const place = useMemo(() => ({ openRest: () => open({ k: 'step', id }), words: withPictures }), [open, id]);
  return <MarkdownContext.Provider value={place}><Markdown md={md} className="say" /></MarkdownContext.Provider>;
});

/* ----------------------------------------------------------- activity line */

const ActivityLine = memo(function ActivityLine({ steps, running, durMs, beside }: { steps: ToolItem[]; running: boolean; durMs: number; beside?: readonly string[] /* pictures that are to be seen in full */ }) {
  const { host, open } = useChat(), most = useDeck(s => s.prefs.images);
  const parts = useMemo(() => activity(steps), [steps]), thumbs = useMemo(() => lineImages(steps, most).filter(m => !beside?.includes(m.id)), [steps, most, beside]);
  const all = useMemo(() => steps.flatMap(s => s.media).filter(m => isImage(m) && m.how !== 'pasted'), [steps]);
  const said = parts.filter(p => !p.url), prs = parts.filter(p => p.url && isHttp(p.url));
  return (
    <div className="cx-line">
      <button type="button" className="cx-line-main" data-open onClick={() => open({ k: 'steps', ids: steps.map(s => s.id) })}>
        <span className="ellipsis num">{said.map((p, i) => <Fragment key={i}>{i ? ', ' : ''}{p.tone ? <span className={p.tone}>{p.text}</span> : p.text}</Fragment>)}</span>
      </button>
      {prs.map(p => <a key={p.url} className="cx-line-pr" href={p.url} target="_blank" rel="noopener noreferrer">{said.length ? p.text : p.text[0]!.toUpperCase() + p.text.slice(1)}</a>)}
      {thumbs.length > 0 && <span className="cx-thumbs">{thumbs.map(m => <Thumb key={m.id} host={host} media={m} items={all} size="line" />)}</span>}
      <span className="cx-line-dur num">{!running && durMs >= 1000 ? dur(durMs) : ''}</span>
      <Icon name="chev" size={14} />
    </div>
  );
});

/* ------------------------------------------------------------------ events */

const EventLine = memo(function EventLine({ item }: { item: Extract<Item, { k: 'event' }> }) {
  const { open } = useChat();
  if (item.event === 'model') return <div className="cx-ev"><button type="button" data-open onClick={() => open({ k: 'model' })}>{item.model ? `${item.model.label} answered from here` : item.text}</button></div>;
  const text = item.event === 'compact' ? 'Conversation compacted' : item.event === 'interrupted' ? 'You stopped Claude' : item.text;
  const part = item.event === 'compact' || item.event === 'interrupted'; // something ends here; the rest is a line among the others
  const stuck = !part && /No endpoints found that support image input/.test(text) ? '. There is a picture in the conversation, and this model takes only text. Choose another model; after /compact there you can come back' : ''; // it fails at every request from then on
  return <div className={`cx-ev${part ? '' : ' note'}`}><span title={item.event === 'compact' && item.text ? item.text.slice(0, 400) : undefined}>{text}{stuck}</span></div>;
});

/* ------------------------------------------------------------ your command */

const CommandBlock = memo(function CommandBlock({ item }: { item: Extract<Item, { k: 'shell' }> }) {
  const { open } = useChat();
  const out = useMemo(() => [item.stdout, item.stderr].map(s => s.replace(/\s+$/, '')).filter(Boolean).join('\n').split('\n').filter((l, i, a) => a.length > 1 || l), [item.stdout, item.stderr]);
  const rest = Math.max(0, out.length - CMD_LINES);
  return (
    <div className="cx-cmd">
      <button type="button" className="cx-cmd-head" data-open onClick={() => open({ k: 'command', id: item.id })}>
        <b aria-hidden="true">!</b><code>{item.cmd}</code>{item.running ? <StateIcon state="working" /> : null}<Icon name="chev" size={14} />
      </button>
      {out.length > 0 && <pre className="cx-cmd-out" tabIndex={0} role="group" aria-label="Output">{out.slice(0, CMD_LINES).join('\n')}</pre>}
      {(rest > 0 || item.truncated) && <button type="button" className="cx-cmd-more" onClick={() => open({ k: 'command', id: item.id })}><span className="num">{rest > 0 ? `${rest.toLocaleString('en-US')}${item.truncated ? '+' : ''} more lines` : 'More lines'}</span><Icon name="chev" size={14} /></button>}
    </div>
  );
});

/* ------------------------------------------------- folds: plans and answers */

/** One line that unfolds in place. Only a click opens or closes it. */
function Fold({ mark, children, inside }: { mark: ReactNode; children: ReactNode; inside: ReactNode }) {
  const [open, setOpen] = useState(false), id = useId();
  return (
    <div className="cx-fold">
      <div className="cx-line">
        <button type="button" className="cx-line-main" data-open aria-expanded={open} aria-controls={id} onClick={() => setOpen(o => !o)}>{mark}<span className="ellipsis num">{children}</span></button>
        <span className={`cx-fold-chev${open ? ' open' : ''}`}><Icon name="chev" size={14} /></span>
      </div>
      {open && <div id={id} className="cx-fold-in">{inside}</div>}
    </div>
  );
}

const TodoLine = memo(function TodoLine({ item }: { item: Extract<Item, { k: 'todo' }> }) {
  const done = item.items.filter(t => t.state === 'done').length, doing = item.items.find(t => t.state === 'doing');
  if (!item.items.length) return null;
  return (
    <Fold mark={<StateIcon state={done === item.items.length ? 'done' : 'idle'} title="Plan" />}
      inside={<ul className="cx-todo">{item.items.map((t, i) => <li key={i} className={`t-${t.state}`}><StateIcon state={t.state === 'doing' ? 'working' : t.state} title={t.state === 'done' ? 'Done' : t.state === 'doing' ? 'Doing' : 'To do'} /><span>{t.text}</span></li>)}</ul>}>
      {done} of {item.items.length} done{doing ? <span className="mute">, {doing.text}</span> : null}
    </Fold>
  );
});

const QuestionLine = memo(function QuestionLine({ item }: { item: Extract<Item, { k: 'question' }> }) {
  const said = item.questions.map(q => item.answers?.[q.question] ?? '').filter(Boolean);
  const label = said.length ? said.join(', ') : Object.values(item.answers ?? {}).join(', ');
  return (
    <Fold mark={<StateIcon state="done" title="Answered" />}
      inside={<dl className="cx-qa">{item.questions.map((q, i) => <div key={i}><dt>{q.question}</dt><dd>{item.answers?.[q.question] ?? ''}</dd></div>)}</dl>}>
      You answered {label}
    </Fold>
  );
});

/** The deck's own messages about a move, and Claude's answer to them: a line, and all of it by a click. */
const DeckLine = memo(function DeckLine({ text, says }: { text: string; says?: DeckSays }) {
  const list = says ? undefined : readList(text), [open, setOpen] = useState(false);
  if (says?.step === 'moved') return <div className="cx-mv"><div className="cx-ev"><button type="button" data-open aria-expanded={open} onClick={() => setOpen(o => !o)}>Moved from {says.from} to {says.to}</button></div>{open && <pre className="cx-mv-t">{text.replace(/^\s*<[^>]*>\s*|\s*<\/[^>]*>\s*$/g, '')}</pre>}</div>;
  if (says) return <Fold mark={<Icon name="swap" size={14} />} inside={<pre className="cx-mv-t">{text.replace(/^\s*<[^>]*>\s*|\s*<\/[^>]*>\s*$/g, '')}</pre>}>The deck asked what a move needs</Fold>;
  const part = (t: string, l: string[]) => (l.length ? <><dt>{t}</dt><dd>{l.map((x, i) => <div key={i}>{x}</div>)}</dd></> : null), of = (x: { path: string; why?: string }): string => `${x.path}${x.why ? `: ${x.why}` : ''}`;
  return <Fold mark={<StateIcon state="done" title="Answered" />} inside={<dl className="cx-qa">{list && <div>{part('Brings', list.bring.map(of))}{part('Leaves', list.leave.map(of))}{part('To set up again', list.again)}{part('Asks', list.ask.map(q => q.question))}</div>}</dl>}>What the move needs{list ? `: ${list.bring.length} to bring${list.again.length ? `, ${list.again.length} to set up again` : ''}` : ''}</Fold>;
});

export const AnsweredLine = memo(function AnsweredLine({ label }: { label: string }) {
  return <div className="cx-line cx-answered"><StateIcon state="done" title="Answered" /><span className="ellipsis">You answered {label}</span></div>;
});

/* --------------------------------------------------------------------- one */

/** True when a block draws nothing at rest, so it should not take a row. */
export const isSilent = (b: Block): boolean => (b.k === 'question' && !Object.keys(b.item.answers ?? {}).length) || (b.k === 'todo' && !b.item.items.length) || (b.k === 'user' && !b.item.text.trim() && !b.item.media.length && !b.item.pasted?.length);

export const BlockView = memo(function BlockView({ b, beside, row }: { b: Block; beside?: readonly string[]; row?: MediaRef[] /* side by side */ }) {
  switch (b.k) {
    case 'user': return <MessageBubble item={b.item} showTime={b.showTime} />;
    case 'say': return <Prose id={b.item.id} md={b.item.md} />;
    case 'sent': return <SentFiles item={b.item} said={b.item.sent?.caption ? <Prose id={b.item.id} md={b.item.sent.caption} /> : undefined} />;
    case 'deck': return <DeckLine text={b.text} says={b.says} />;
    case 'group': return <ActivityLine steps={b.steps} running={b.running} durMs={b.durMs} beside={beside} />;
    case 'agents': return <AgentCard steps={b.steps} />;
    case 'workflow': return <RunLine step={b.step} />;
    case 'picture': return <PictureRow list={row ?? [b.media]} items={b.all} />;
    case 'event': return b.item.event === 'message' ? <MessageRow item={b.item} /> : <EventLine item={b.item} />;
    case 'shell': return <CommandBlock item={b.item} />;
    case 'question': return <QuestionLine item={b.item} />;
    case 'todo': return <TodoLine item={b.item} />;
  }
});
