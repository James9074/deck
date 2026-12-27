// The message box of a session.

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { LocalRow } from '../local/LocalPart.tsx';
import { RouterRow } from '../openrouter/ModelPicker.tsx';
import { composerMode, serialize } from '@shared/composer.ts';
import type { LiveState, SessionSummary } from '@shared/types.ts';
import { openSent, useOverlay } from '../app/overlays.ts';
import { draftOf, isEmpty, keyOf, shellHistory, useAllPending, useDraft, useQueue, writeDraft } from '../lib/drafts.ts';
import { baseName } from '../lib/format.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { AttachmentStrip } from './AttachmentStrip.tsx';
import { useCommands } from './commands.ts';
import { edit, fieldOf, touchFirst } from './edit.ts';
import './events.ts';
import { useFileDrop, useOnline, useRoom } from './hooks.ts';
import { CommandMenu, FileMenu, useFiles } from './Menus.tsx';
import { Choices } from './Choices.tsx';
import { gate, helpFor, isBusy, isWaiting, isWhole, kindOf, onFirstLine, onLastLine, plain, rankCommands, recall, shortFolder, shown, suggestAt, type Recall } from './model.ts';
import { addNote, notesFor, useNotes } from './notes.ts';
import { DarkBar, LostRow, NoteRow, QueueRow, ReadOnlyBar } from './Rows.tsx';
import { runInShell, sendDraft } from './send.ts';
import { TokenField } from './TokenField.tsx';
import { addFiles, addPath, resume, uploadsIn } from './uploads.ts';
import { DictatedRow, Listening, MicButton } from '../voice/Voice.tsx';
import { sameBox, useVoice } from '../voice/voice.ts';
import { keepAsk } from '../front/front.ts';
import '../styles/composer.css';

export interface ComposerProps { host: string; session: SessionSummary; live: LiveState | null; leafId: string; focused: boolean; tidy?: boolean /* one line will do */; front?: boolean /* on the front page: it follows up, and what it is about can be made a session */ }

export function Composer(p: ComposerProps) {
  const { online } = useOnline(p.host);
  return kindOf(p.session) === 'readonly' ? <ReadOnlyBar session={p.session} online={online} /> : <Editor key={keyOf(p.host, p.session.sid)} {...p} />;
}

const Editor = memo(function Editor({ host, session, live, focused, tidy, front }: ComposerProps) {
  const sid = session.sid, key = keyOf(host, sid), id = useId();
  const root = useRef<HTMLDivElement>(null), picker = useRef<HTMLInputElement>(null);
  const draft = useDraft(host, sid), pending = useAllPending(host, sid), line = useQueue(host, sid), notes = useNotes(notesFor(key));
  const hostName = useDeck(s => hostOf(s, host)?.name ?? host), enterSends = useDeck(s => s.prefs.enter === 'send');
  const { online, downMs } = useOnline(host), said = useVoice(s => !!s.last && sameBox(s.last.at, { host, sid }));
  useRoom(root);

  const shell = composerMode(draft.text) === 'shell', value = shown(draft.text);
  const dark = kindOf(session) === 'dark', busy = isBusy(session, live), waiting = isWaiting(session, live);
  const ser = useMemo(() => serialize(draft.text, draft.attachments), [draft.text, draft.attachments]);
  const uploads = uploadsIn(draft.text, draft.attachments), sending = pending.some(x => x.inFlight);
  const [nudge, setNudge] = useState(false); // Enter while the host is away: say so at once
  const g = gate({
    mode: ser.mode, busy, waiting, online, downMs: nudge ? Infinity : downMs, sending, uploads, problem: ser.problems[0], empty: !ser.segments.length && !ser.problems.length, hostName,
    connecting: dark || live?.attach === 'starting' || live?.attach === 'off', attachFailed: live?.attach === 'failed',
  });
  useEffect(() => { if (online) setNudge(false); }, [online]);

  useEffect(() => { void resume(host, sid); }, [host, sid]);

  /* opening a session from the sidebar puts the caret here with a mouse or keyboard, never on touch; clicking into a pane to read does not */
  const isFocused = useRef(focused), mounted = useRef(false);
  isFocused.current = focused;
  useEffect(() => {
    const first = !mounted.current;
    mounted.current = true;
    if (!focused || touchFirst() || useOverlay.getState().at || !useDeck.getState().prefs.focusBox) return;
    const at = document.activeElement as HTMLElement | null;
    if (at?.closest('#side') || (first && (!at || at === document.body || at.closest('#top') || at.closest('.pane') === root.current?.closest('.pane')))) fieldOf(key)?.el.focus({ preventScroll: true });
  }, [key, focused]);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (touchFirst() || !useDeck.getState().prefs.focusBox || !(e.target as HTMLElement).closest?.('#side .row')) return;
      requestAnimationFrame(() => { if (isFocused.current && document.activeElement?.closest('#side')) fieldOf(key)?.el.focus({ preventScroll: true }); }); // the row of a session that is already in front
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [key]);

  /* menus */
  const [caret, setCaret] = useState(value.length), [hasFocus, setHasFocus] = useState(false);
  const sug = useMemo(() => suggestAt(value, Math.min(caret, value.length), shell), [value, caret, shell]);
  const sugAt = sug ? `${sug.kind}:${sug.start}` : '';
  const [shut, setShut] = useState(''); // the one Esc closed
  useEffect(() => { if (!sugAt) setShut(''); }, [sugAt]);
  const open = !!sug && hasFocus && shut !== sugAt;
  const cmds = useCommands(host, session.cwd, value.startsWith('/') && !shell);
  const ranked = useMemo(() => (open && sug!.kind === 'command' ? rankCommands(cmds.list, sug!.query) : []), [open, sug?.kind, sug?.query, cmds.list]);
  const files = useFiles(host, session.cwd, sug?.kind === 'file' ? sug.query : '', open && sug!.kind === 'file');
  const count = !open ? 0 : sug!.kind === 'command' ? ranked.length : files.length;
  const [active, setActive] = useState(0);
  useEffect(() => { setActive(0); }, [sugAt, sug?.query, files]);
  const at = Math.min(active, Math.max(0, count - 1));
  const pick = (i: number) => {
    const el = fieldOf(key)?.el;
    if (!sug || !el) return;
    if (sug.kind === 'command') { const c = ranked[i]; if (c) edit(el, sug.start, sug.end + (el.value[sug.end] === ' ' ? 1 : 0), `/${c.name} `); } else { const f = files[i]; if (f) addPath(host, sid, f.path, baseName(f.path), [sug.start, sug.end]); }
    el.focus({ preventScroll: true });
  };
  const help = !open && !shell ? helpFor(cmds.list, value) : undefined;

  /* sending */
  const recalled = useRef<Recall | null>(null);
  const send = useCallback(() => {
    if (g.block === 'offline') setNudge(true);
    if (g.block) return;
    recalled.current = null;
    void sendDraft(session);
  }, [g.block, session]);

  /* keys */
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const el = e.currentTarget, mod = e.metaKey || e.ctrlKey || e.altKey;
    const stop = () => { e.preventDefault(); e.stopPropagation(); };
    if (count > 0 && !mod) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { stop(); setActive((at + (e.key === 'ArrowDown' ? 1 : count - 1)) % count); return; }
      if (e.key === 'Tab' && !e.shiftKey) { stop(); pick(at); return; }
      if (e.key === 'Enter' && !e.shiftKey && !(sug!.kind === 'command' && isWhole(ranked[at], sug!.query))) { stop(); pick(at); return; }
    }
    if (e.key === 'Escape' && !mod) { stop(); if (count > 0) setShut(sugAt); else el.blur(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && (e.metaKey || e.ctrlKey || (enterSends && !touchFirst()))) { stop(); if (!e.repeat) send(); return; }
    if (e.key === 'ArrowUp' && !shell && !value && !mod && !e.shiftKey) { stop(); if (!e.repeat) openSent(host, sid); return; } // an empty box: what was sent before
    if (shell && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !mod && !e.shiftKey && el.selectionStart === el.selectionEnd) {
      const up = e.key === 'ArrowUp';
      if (up ? !onFirstLine(el.value, el.selectionStart) : !recalled.current || !onLastLine(el.value, el.selectionStart)) return;
      const r = recall(shellHistory(host, sid), recalled.current, el.value, up ? -1 : 1);
      if (!r) { if (recalled.current) stop(); return; }
      stop();
      edit(el, 0, el.value.length, r.value, [r.value.length, r.value.length]);
      recalled.current = r.state;
    }
  };
  useEffect(() => { const r = recalled.current; if (r && value !== (r.at === r.list.length ? r.typed : r.list[r.at])) recalled.current = null; }, [value]); // typing ends the walk through the history

  /* attaching */
  const take = (list: File[], folders: string[] = []) => {
    if (list.length) addFiles(host, sid, list);
    for (const f of folders) addNote(key, `Could not upload ${f}`);
    if (!touchFirst()) fieldOf(key)?.el.focus({ preventScroll: true });
  };
  const over = useFileDrop(root, true, take);
  const pickFiles = (e: ChangeEvent<HTMLInputElement>) => { const list = [...(e.target.files ?? [])]; e.target.value = ''; take(list); };

  const kind = kindOf(session), standing = useMemo(() => ({ kind, ended: false, online, hostName, waiting, busy }), [kind, online, hostName, waiting, busy]);
  const folder = plain(session.cwdDisplay), tail = ` on ${hostName}. Claude sees the output`;
  const queue = dark ? [] : line, lost = pending.filter(x => x.state === 'failed' || x.state === 'unconfirmed');
  const listId = `${id}-menu`, textId = `${id}-text`, hold = (e: { preventDefault(): void }) => e.preventDefault();
  const says = g.text, rest = !front && !hasFocus && !draft.text && !draft.attachments.length && !says && !help; // on touch: one line until it is used

  /* With a mouse it is one line while what is typed is one. What has grown stays so until it is empty: nothing jumps back and forth. */
  const [grown, setGrown] = useState(false), bare = !value && !draft.attachments.length, one = !!tidy && !touchFirst() && !shell && !grown && !draft.attachments.length;
  useLayoutEffect(() => {
    if (bare) { if (grown) setGrown(false); return; }
    const el = grown ? null : root.current?.querySelector<HTMLTextAreaElement>('.cf textarea');
    if (el && (draft.attachments.length || el.scrollHeight > 1.7 * (parseFloat(getComputedStyle(el).lineHeight) || 22))) setGrown(true);
  }, [value, bare, grown, draft.attachments.length, says, help]);

  const sends = (
    <button type="button" className={`send${g.label === 'Send' ? ' icon' : ''}`} disabled={!!g.block} onMouseDown={hold} onClick={send} aria-label={g.label === 'Send' ? 'Send' : undefined} title={g.label === 'Send' ? 'Send' : undefined}>
      {g.label === 'Send' ? <Icon name={front && enterSends && !touchFirst() ? 'enter' : 'send'} /> : <span className="num">{g.label}</span>}
    </button>
  );
  const row = (
    <div className="crow">
      {!shell && <button type="button" className="cat" onMouseDown={hold} onClick={() => picker.current?.click()} aria-label="Attach" title="Attach"><Icon name={front ? 'plus' : 'clip'} /></button>}
      {!shell && !front && <button type="button" className="cat" onMouseDown={hold} onClick={() => openSent(host, sid)} aria-label="Messages you sent" title="Messages you sent. Up arrow in an empty box"><Icon name="clock" /></button>}
      {!shell && <MicButton host={host} sid={sid} />}
      <input ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={pickFiles} />
      {!shell && <Choices session={session} live={live} standing={standing} hidden={!!says || !!help} short={front} />}
      <div className={`ctext ${g.text ? g.tone : ''}`} id={textId} role="status">
        {g.block === 'shell-busy' ? <span>{g.text} <button type="button" className="clink" onMouseDown={hold} disabled={!value.trim()} onClick={() => runInShell(session)}>Run this in a shell</button></span>
          : says ? <span title={says}>{says}</span>
          : shell ? <span className="place" title={`Runs in ${folder}${tail}`}>Runs in <span className="p-full">{folder}</span><span className="p-short">{shortFolder(folder)}</span>{tail}</span>
          : help ? <span className="help" title={plain(help.description)}><b>/{help.name}{help.argumentHint ? ` ${plain(help.argumentHint)}` : ''}</b> {plain(help.description)}</span>
          : null}
      </div>
      {front && session.quick && !session.quick.kept && <button type="button" className={`cat fr-keep${session.agents.total || session.workflows.total ? ' grown' : ''}`} onMouseDown={hold} onClick={() => keepAsk(session)} aria-label="Make it a session" title="Make it a session"><Icon name="out" /></button>}
      {!front && sends}
    </div>
  ); // on the front page it is under the box, and the button in it
  return (
    <div className={`comp${shell ? ' is-shell' : ''}`} ref={root} data-nodrag>
      <div className="comp-in">
        {(dark || queue.length > 0 || lost.length > 0 || notes.length > 0 || session.local || said) && (
          <div className="cabove">
            {session.local && online && (session.via ? <RouterRow host={host} /> : <LocalRow host={host} />)}
            {dark && <DarkBar session={session} online={online} />}
            {lost.map(x => <LostRow key={x.id} host={host} sid={sid} p={x} />)}
            {notes.map(n => <NoteRow key={n.id} id={key} n={n} />)}
            <QueueRow host={host} sid={sid} queue={queue} online={online} />
            <DictatedRow host={host} sid={sid} />
          </div>
        )}
        <div className={`cbox${rest ? ' rest' : ''}${one ? ' one' : ''}`} onMouseDown={e => { if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('cl')) { e.preventDefault(); fieldOf(key)?.el.focus({ preventScroll: true }); } }}>
          {count > 0 && (sug!.kind === 'command'
            ? <CommandMenu id={listId} label="Commands" items={ranked} active={at} onPick={pick} onHover={setActive} />
            : <FileMenu id={listId} label="Files" items={files} active={at} onPick={pick} onHover={setActive} />)}
          <AttachmentStrip host={host} sid={sid} text={draft.text} attachments={draft.attachments} />
          <div className="cl">
            {shell && <button type="button" className="bang" onMouseDown={hold} aria-label="Leave shell mode" title="Leave shell mode" onClick={() => { writeDraft(host, sid, { text: value.replace(/^!+/, ''), caret: 0 }); fieldOf(key)?.el.focus({ preventScroll: true }); }}>!</button>}
            <TokenField host={host} sid={sid} draft={draft} label={shell ? 'Shell command' : `Message ${session.name}`} placeholder={shell ? '' : front ? 'Reply' : rest && touchFirst() ? 'Message' : `Message ${plain(session.name)}`} describedBy={textId}
              listId={count > 0 ? listId : undefined} activeId={count > 0 ? `${listId}-${at}` : undefined} onKeyDown={onKeyDown} onCaret={setCaret} onFocus={() => setHasFocus(true)} onBlur={() => setHasFocus(false)} />
            {front && sends}
          </div>
          {!front && row}
          <Listening host={host} sid={sid} />
        </div>
        {front && row}
      </div>
      {over && createPortal(<div className="cdrop" aria-hidden="true"><span>Drop to attach</span></div>, over)}
    </div>
  );
});

/** True when a session has something unsent. */
export const hasDraft = (host: string, sid: string): boolean => !isEmpty(draftOf(host, sid));
