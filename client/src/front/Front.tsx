// The front page while nothing is open on it: the field, what was asked before, and what was asked just now.

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { SessionSummary } from '@shared/types.ts';
import { AttachmentStrip } from '../composer/AttachmentStrip.tsx';
import { fieldOf, touchFirst } from '../composer/edit.ts';
import { useFileDrop } from '../composer/hooks.ts';
import { addNote, notesFor, useNotes } from '../composer/notes.ts';
import { NoteRow } from '../composer/Rows.tsx';
import { TokenField } from '../composer/TokenField.tsx';
import { addFiles, resume, uploadsIn } from '../composer/uploads.ts';
import { askOf, moveAsk } from '../dialogs/ask.ts';
import { useBack } from '../lib/back.ts';
import { keyOf, useDraft } from '../lib/drafts.ts';
import { age, dayKey, time, when } from '../lib/format.ts';
import { hostOf, isHere, useDeck } from '../lib/store.ts';
import { usePhone } from '../lib/viewport.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { openMenu } from '../ui/Menu.tsx';
import { DictatedRow, Listening, MicButton } from '../voice/Voice.tsx';
import { Asked, AskHead, AskSide, toField } from './Ask.tsx';
import { askHost, asksIn, clearAsk, frontBack, goFront, isFresh, isKept, keepAsk, leaveFront, openAsk, useFront, waitingOf, type Starting } from './front.ts';
import { askAgain, askField, dropStart, FRONT } from './start.ts';
import '../styles/composer.css';
import '../styles/front.css';

const MOST = 3, TODAY = 12, LIKE = 8; // rows: on the page, on a phone's, and under what is typed there
const noop = (): void => {};

export function Front() {
  const phone = usePhone(), open = useDeck(s => s.tab === 'front' && !!s.focused().content && (!phone || s.view === 'pane'));
  const page = useFront(f => f.page), start = useFront(f => f.starting.find(x => x.id === f.showing)), typing = useFront(f => f.typing && phone);
  const at = start ? 'ask' : page;
  useBack(!open && at === 'earlier', goFront);
  useEffect(() => { if (!phone) useFront.setState({ typing: false }); }, [phone]);
  if (open && !start) return null;
  return (
    <section id="front" aria-label="Front page" data-at={at} className={typing ? 'typing' : undefined}>
      {start ? <Started start={start} phone={phone} /> : page === 'earlier' ? <Earlier phone={phone} /> : <Home phone={phone} />}
    </section>
  );
}

/* ------------------------------------------------------------------ the field */

const Logo = () => <svg className="fr-logo" viewBox="3 5 26 22" aria-hidden="true"><rect x="3" y="5" width="17" height="22" rx="4" className="a" /><rect x="12" y="5" width="17" height="22" rx="4" /><path d="M17 12h8M17 16h8M17 20h5" /></svg>;

function useNow(): number {
  const [now, set] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === 'visible') set(Date.now()); }, 30_000); return () => clearInterval(t); }, []);
  return now;
}

function Home({ phone }: { phone: boolean }) {
  const now = useNow(), hosts = useDeck(s => s.hosts), seen = useDeck(s => s.seen), opened = useDeck(s => s.opened), starting = useFront(f => f.starting), typing = useFront(f => f.typing) && phone;
  const rows = useMemo(() => (phone ? asksIn(hosts).filter(x => dayKey(x.quick!.at) === dayKey(now)).slice(0, TODAY) : waitingOf({ hosts, seen, opened }, Date.now()).slice(0, MOST)), [phone, hosts, seen, opened, now]);
  const any = useMemo(() => hosts.some(h => h.sessions.some(x => x.quick && x.archivedAt === undefined)), [hosts]);
  return (
    <div className="fr-scroll scroll">
      {phone && !typing && <Logo />}
      <Field phone={phone} typing={typing} />
      {!typing && (
        <>
          <div className="fr-wait">
            {starting.map(s => <button type="button" key={s.id} className="fr-row" onClick={() => useFront.setState({ showing: s.id })}><span className="fr-mark"><StateIcon state={s.error ? 'failed' : 'working'} /></span><span className="fr-t">{s.text}</span><span className="fr-l">{s.error ?? 'Starting'}</span></button>)}
            {rows.map(x => <Row key={`${x.host}/${x.sid}`} x={x} now={now} at={phone ? age(x.quick!.at, now) : undefined} />)}
          </div>
          {any && <button type="button" className="fr-earlier" onClick={() => useFront.setState({ page: 'earlier' })}>Earlier</button>}
        </>
      )}
    </div>
  );
}

function Field({ phone, typing }: { phone: boolean; typing: boolean }) {
  const host = useDeck(s => askHost(s.hosts)), online = useDeck(s => { const h = hostOf(s, host); return !!h && isHere(h); }), name = useDeck(s => hostOf(s, host)?.name ?? host);
  const draft = useDraft(host, FRONT), key = keyOf(host, FRONT), notes = useNotes(notesFor(key)), box = useRef<HTMLDivElement>(null), picker = useRef<HTMLInputElement>(null);
  const a = useMemo(() => askOf(draft), [draft]), uploading = uploadsIn(draft.text, draft.attachments), ready = online && !a.empty && !a.problem && !uploading;
  const focus = useCallback(() => fieldOf(key)?.el.focus({ preventScroll: true }), [key]);

  const last = useRef(host);
  useEffect(() => { if (last.current !== host) { if (last.current) moveAsk(last.current, host, FRONT); last.current = host; } void resume(host, FRONT); }, [host]); // the first machine went away, or came back: the words come along
  useEffect(() => { if (!phone && !touchFirst()) focus(); }, [focus]);

  const close = useCallback(() => { useFront.setState({ typing: false }); fieldOf(key)?.el.blur(); }, [key]);
  useBack(typing, close);
  const take = useCallback((list: File[], folders: string[] = []) => {
    if (list.length) addFiles(host, FRONT, list);
    for (const f of folders) addNote(keyOf(host, FRONT), `Could not upload ${f}`);
    if (!touchFirst()) focus();
  }, [host, focus]);
  const over = useFileDrop(box, true, take);
  const pick = (e: ChangeEvent<HTMLInputElement>): void => { const list = [...(e.target.files ?? [])]; e.target.value = ''; take(list); };
  const send = (): void => { if (ready) { fieldOf(key)?.el.blur(); askField(host); } };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const stop = (): void => { e.preventDefault(); e.stopPropagation(); };
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { stop(); if (!e.repeat) send(); }
    if (e.key === 'Escape') { stop(); if (typing) close(); else if (a.empty) leaveFront(); else e.currentTarget.blur(); }
  };
  const hold = (e: { preventDefault(): void }): void => e.preventDefault();
  const says = uploading ? `Uploading ${uploading}` : a.problem ?? (!online && !a.empty ? `${name} is offline` : '');
  return (
    <>
      <div className="fr-field" ref={box}>
        {notes.map(n => <NoteRow key={n.id} id={key} n={n} />)}
        <div className="cbox fr-box" onMouseDown={e => { if ((e.target as HTMLElement).closest('button, textarea')) return; e.preventDefault(); focus(); }}>
          <AttachmentStrip host={host} sid={FRONT} text={draft.text} attachments={draft.attachments} />
          <div className="fr-line">
            {phone && (typing ? <button type="button" className="cat" aria-label="Back" onMouseDown={hold} onClick={close}><Icon name="back" size={19} /></button> : <span className="fr-bolt" aria-hidden="true"><Icon name="bolt" size={19} /></span>)}
            <TokenField key={key} host={host} sid={FRONT} draft={draft} label="What do you want to do?" placeholder="What do you want to do?" first enterKey="go" onKeyDown={keys} onCaret={noop} onFocus={() => { if (phone) useFront.setState({ typing: true }); }} />
            <button type="button" className="cat" onMouseDown={hold} onClick={() => picker.current?.click()} disabled={!online} aria-label="Attach" title="Attach"><Icon name="clip" size={19} /></button>
            <input ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={pick} />
            <MicButton host={host} sid={FRONT} />
            {!a.empty && <button type="button" className="send icon" disabled={!ready} onMouseDown={hold} onClick={send} aria-label="Ask" title="Ask"><Icon name="send" size={19} /></button>}
          </div>
          {says && <div className="fr-says num" role="status">{says}</div>}
          <Listening host={host} sid={FRONT} down />
        </div>
        <DictatedRow host={host} sid={FRONT} />
        {over && createPortal(<div className="cdrop" aria-hidden="true"><span>Drop to attach</span></div>, over)}
      </div>
      {typing && <Like words={draft.text} />}
    </>
  );
}

/** Under what is typed on a phone: what was asked before, and is like it. */
function Like({ words }: { words: string }) {
  const hosts = useDeck(s => s.hosts);
  const rows = useMemo(() => {
    const w = words.toLowerCase().split(/\s+/).filter(Boolean), told = new Set<string>();
    return asksIn(hosts).filter(x => { const t = x.quick!.text.toLowerCase(); return w.every(y => t.includes(y)) && !told.has(t) && told.add(t); }).slice(0, LIKE);
  }, [hosts, words]);
  return <div className="fr-like">{rows.map(x => <button type="button" key={`${x.host}/${x.sid}`} className="fr-s" onMouseDown={e => e.preventDefault()} onClick={() => openAsk(x)}><Icon name="clock" size={17} /><span>{x.quick!.text}</span></button>)}</div>;
}

/* ------------------------------------------------------------------- what was asked */

function Row({ x, now, at }: { x: SessionSummary; now: number; at?: string }) {
  const fresh = useDeck(s => isFresh(s, x, now)), kept = isKept(x), needs = x.state === 'needs', text = x.quick!.text;
  const menu = (e: MouseEvent): void => { e.preventDefault(); openMenu(e.clientX, e.clientY, [...(kept ? [] : [{ label: 'Make it a session', run: () => keepAsk(x) }]), { label: 'Clear', run: () => clearAsk(x) }], text); };
  return (
    <button type="button" className={`fr-row${needs ? ' needs' : fresh ? ' fresh' : ''}`} title={text} onClick={() => openAsk(x)} onContextMenu={menu}>
      <span className={`fr-mark${needs || fresh || x.state === 'working' ? '' : ' seen'}`}><StateIcon state={x.state === 'idle' ? 'done' : x.state} /></span>
      <span className="fr-t">{text}</span><span className="fr-l">{kept ? x.name : x.line}</span>{at !== undefined && <span className="fr-at num">{at}</span>}
    </button>
  );
}

function Earlier({ phone }: { phone: boolean }) {
  const now = useNow(), hosts = useDeck(s => s.hosts), [q, set] = useState(''), el = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!touchFirst()) el.current?.focus({ preventScroll: true }); }, []);
  const groups = useMemo(() => {
    const w = q.toLowerCase().split(/\s+/).filter(Boolean), today = dayKey(now), before = dayKey(now - 86_400_000);
    const all = asksIn(hosts).filter(x => { const t = `${x.quick!.text} ${x.line} ${x.name}`.toLowerCase(); return w.every(y => t.includes(y)); }), day = (x: SessionSummary): string => dayKey(x.quick!.at);
    return [['Today', all.filter(x => day(x) === today)], ['Yesterday', all.filter(x => day(x) === before)], ['Before', all.filter(x => day(x) !== today && day(x) !== before)]] as const;
  }, [hosts, q, now]);
  const none = groups.every(([, l]) => !l.length);
  return (
    <div className="fr-scroll scroll">
      <div className="fr-field">
        <div className="fr-q">
          {phone && <button type="button" className="cat" aria-label="Back" onClick={goFront}><Icon name="back" size={19} /></button>}
          <input ref={el} type="text" inputMode="search" enterKeyHint="search" value={q} placeholder="Find" aria-label="Find" autoComplete="off" spellCheck={false} onChange={e => set(e.target.value)} onKeyDown={e => { if (e.key !== 'Escape') return; e.preventDefault(); e.stopPropagation(); if (q) set(''); else frontBack(); }} />
          {!phone && <button type="button" className="fr-x" aria-label="Close" title="Close (Esc)" onClick={goFront}><Icon name="x" size={18} /></button>}
        </div>
      </div>
      <div className="fr-list">
        {none && <p className="fr-none">{q ? 'Nothing like that' : 'Nothing yet'}</p>}
        {groups.map(([name, l]) => l.length > 0 && <section key={name}><h3>{name}</h3>{l.map(x => <Row key={`${x.host}/${x.sid}`} x={x} now={now} at={name === 'Before' ? when(x.quick!.at, now) : time(x.quick!.at)} />)}</section>)}
      </div>
    </div>
  );
}

/** Asked, and not there yet: the page has turned already. */
function Started({ start: s, phone }: { start: Starting; phone: boolean }) {
  const close = (): void => { if (s.error) dropStart(s); useFront.setState({ showing: '' }); toField(); };
  useBack(true, close);
  return (
    <>
      <AskHead onClose={close} />
      <div className="cx-stream scroll"><div className="cx-col"><Asked text={s.text} />{s.error && <div className="cx-cr fr-bad" role="alert"><p>{s.error}</p><button type="button" className="btn" onClick={() => askAgain(s)}>Try again</button></div>}</div></div>
      {!s.error && <div className="fr-now" role="status"><StateIcon state="working" />Starting</div>}
      {!s.error && <div className="comp" aria-hidden="true"><div className="comp-in"><div className="cbox"><div className="cl"><div className="cf"><textarea rows={1} placeholder="Reply" disabled /></div></div></div><div className="crow" /></div></div>}
      {!phone && <AskSide />}
    </>
  );
}
