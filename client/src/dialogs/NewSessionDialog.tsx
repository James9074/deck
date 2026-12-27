// Start a background session. What was typed survives closing the dialog; the other choices are remembered per host.

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { NodeSettings, SpawnOptions, SpawnRequest } from '@shared/types.ts';
import { AttachmentStrip } from '../composer/AttachmentStrip.tsx';
import { fieldOf, touchFirst } from '../composer/edit.ts';
import { useFileDrop } from '../composer/hooks.ts';
import { addNote, clearNotes, notesFor, useNotes } from '../composer/notes.ts';
import { NoteRow } from '../composer/Rows.tsx';
import { TokenField } from '../composer/TokenField.tsx';
import { addFiles, resume, uploadsIn } from '../composer/uploads.ts';
import { api, ApiError } from '../lib/api.ts';
import { MOD } from '../lib/keys.ts';
import { clearDraft, draftOf, isEmpty, keyOf, useDraft, writeDraft } from '../lib/drafts.ts';
import { dropSent, logSent, logState } from '../lib/sent.ts';
import { copyText } from '../lib/markdown.tsx';
import { isHere, useDeck } from '../lib/store.ts';
import { localSays, useLocal } from '../local/local.ts';
import { LocalAct } from '../local/LocalPart.tsx';
import { ModelField } from '../openrouter/ModelPicker.tsx';
import { chosenOf, effortOf, useRouter } from '../openrouter/router.ts';
import { DictatedRow, Listening, MicButton } from '../voice/Voice.tsx';
import { Icon } from '../ui/Icon.tsx';
import { Dialog, Segments, type Choice } from './Dialog.tsx';
import { addAsk, appears, askOf, handOver, moveAsk, NEW, startOn } from './ask.ts';
import { FolderField } from './FolderField.tsx';
import { goSession } from './go.ts';
import { leave } from './leave.ts';
import '../styles/composer.css';
import { KEPT_KEY, KEPT_V, MODE_LABEL, claudeCommand, folderFor, offered, parseKept, pickInto, startedIn, toDisplay, toPath, withPicked, type Choices, type Kept, type Picked } from './spawn.ts';

const readKept = (): Kept => { let raw: string | null = null; try { raw = localStorage.getItem(KEPT_KEY); } catch { /* private window */ } return parseKept(raw); };
const writeKept = (k: Kept): void => { try { localStorage.setItem(KEPT_KEY, JSON.stringify({ ...k, v: KEPT_V })); } catch { /* private window */ } };
const cache = new Map<string, SpawnOptions>();
const asChoices = (s: NodeSettings['spawn'] | undefined): Choices => ({ model: s?.model ?? '', effort: s?.effort ?? '', mode: s?.permissionMode ?? '', worktree: s?.worktree === true });

const MODELS = 8; // shown before the rest
type Folder = 'ok' | 'checking' | 'missing' | 'typing' | 'unknown';
interface Trouble { kind: 'untrusted' | 'bad-cwd' | 'failed'; text: string; cwd: string }

export function NewSessionDialog({ host: wantHost, cwd: wantCwd, prompt: wantPrompt, carry, onClose }: { host?: string; cwd?: string; prompt?: string; carry?: File[] /* goes to whichever server it starts on */; onClose: () => void }) {
  const hosts = useDeck(s => s.hosts);
  const id = useId();
  const [kept, setKept] = useState<Kept>(readKept);
  const [host, putHost] = useState<string>(() => startOn(hosts, wantHost, kept.host));
  const entry = hosts.find(h => h.id === host), hostName = entry?.name ?? host, home = entry?.info?.home, online = !!entry && isHere(entry);
  /* what it is asked: the same box as in a session */
  const draft = useDraft(host, NEW), key0 = keyOf(host, NEW), notes = useNotes(notesFor(key0)), box = useRef<HTMLDivElement>(null), picker = useRef<HTMLInputElement>(null);
  const [left, setLeft] = useState(''); // pictures stayed on this server
  const begun = useRef(false);
  if (!begun.current) {
    begun.current = true;
    if (kept.draft.trim() && isEmpty(draftOf(host, NEW))) writeDraft(host, NEW, { text: kept.draft, attachments: [], caret: kept.draft.length }); // from before it was one
    if (wantPrompt !== undefined) addAsk(host, wantPrompt);
  }
  useEffect(() => { setKept(k => (k.draft ? { ...k, draft: '' } : k)); }, []);
  useEffect(() => { void resume(host, NEW); }, [host]);
  const ask = useMemo(() => askOf(draft), [draft]), uploading = uploadsIn(draft.text, draft.attachments);
  const take = useCallback((list: File[], folders: string[] = []) => {
    if (list.length) addFiles(host, NEW, list);
    for (const f of folders) addNote(keyOf(host, NEW), `Could not upload ${f}`);
    if (!touchFirst()) fieldOf(keyOf(host, NEW))?.el.focus({ preventScroll: true });
  }, [host]);
  const given = useRef(new Set<string>());
  useEffect(() => {
    if (!carry || !host || !online || given.current.has(host)) return;
    const t = setInterval(() => { // once the box shows what the draft holds: the file goes into what the box has
      const f = fieldOf(keyOf(host, NEW))?.el.value, d = draftOf(host, NEW).text;
      if (f === undefined || !d.endsWith(f) || (!f && d.trim())) return;
      clearInterval(t); given.current.add(host); addFiles(host, NEW, carry);
    }, 40);
    return () => clearInterval(t);
  }, [host, online]);
  const over = useFileDrop(box, true, take);
  const pickFiles = (e: ChangeEvent<HTMLInputElement>) => { const list = [...(e.target.files ?? [])]; e.target.value = ''; take(list); };
  const [more, setMore] = useState(false); // what it runs with: folded at first, whatever is picked. Its button says what that is
  const setHost = (to: string) => { setLeft(moveAsk(host, to) && !carry ? hostName : ''); putHost(to); };
  const [opts, setOpts] = useState<{ host: string; o?: SpawnOptions; error?: string }>({ host, o: cache.get(host) });
  const o = opts.host === host ? opts.o : undefined, optError = opts.host === host ? opts.error : undefined;
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    setOpts({ host, o: cache.get(host) });
    if (!host || !online) return;
    const load = async (): Promise<SpawnOptions> => { const v = await api.spawnOptions(host); return v.defaults ? v : { ...v, defaults: (await api.settings(host)).settings.spawn }; }; // an older server sends them apart
    load().then(v => { cache.set(host, v); if (live) setOpts({ host, o: v }); }, e => { if (live) setOpts({ host, o: cache.get(host), error: (e as Error).message }); });
    return () => { live = false; };
  }, [host, online, tries]);

  /* choices */
  const settings = asChoices(o?.defaults), mine = kept.byHost[host], pick = withPicked(mine, settings);
  const set = (to: (p: Picked | undefined) => Picked) => setKept(k => ({ ...k, byHost: { ...k.byHost, [host]: to(k.byHost[host]) } }));
  const choose = (add: Partial<Choices>) => set(p => pickInto(p, add, settings));
  const [allModels, setAllModels] = useState(false);
  const [folder, setFolder] = useState<Record<string, string>>(() => (wantCwd && wantHost === host ? { [host]: toDisplay(wantCwd, home) } : {}));
  const local = mine?.local && o?.local ? o.local : undefined, here = useLocal(host, !!local), doing = local ? localSays(here, hostName) : undefined;
  const router = !local && mine?.router && o?.openrouter ? o.openrouter : undefined, there = useRouter(host, !!router)?.status, at = router && there ? chosenOf(there.models, mine?.routerModel) : undefined, own = !!local || !!router /* not Claude's */, thinks = effortOf(at, mine?.routerEffort);
  const typedFolder = folder[host] ?? (local?.cwd ? toDisplay(local.cwd, home) : folderFor(mine, o, home));
  const cwd = toPath(typedFolder, home);
  const model = o && pick.model && !o.models.some(m => m.id === pick.model) ? '' : pick.model;
  const effort = o && pick.effort && !o.efforts.includes(pick.effort) ? '' : pick.effort;
  const mode = o && pick.mode && !o.permissionModes.some(m => m.id === pick.mode) ? '' : pick.mode;

  /* keep what was typed */
  const last = useRef(kept); last.current = kept;
  const done = useRef(false), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { const t = setTimeout(() => { if (!done.current) writeKept({ ...kept, host }); }, 250); return () => clearTimeout(t); }, [kept, host]);
  useEffect(() => () => { if (!done.current) writeKept({ ...last.current, host }); }, [host]);

  /* is the folder there */
  const known = cwd ? o?.dirs.find(d => d.path === cwd) : undefined;
  const [check, setCheck] = useState<{ key: string; s: Folder; text?: string }>({ key: '', s: 'unknown' });
  const key = `${host}:${cwd ?? ''}`;
  useEffect(() => {
    if (!cwd || known || !online) return;
    const ac = new AbortController();
    const t = setTimeout(() => {
      setCheck({ key, s: 'checking' });
      api.list(host, cwd, ac.signal).then(() => setCheck({ key, s: 'ok' }), e => { if (!ac.signal.aborted) setCheck(e instanceof ApiError && (e.status === 404 || e.status === 400) ? { key, s: 'missing' } : { key, s: 'unknown', text: (e as Error).message }); });
    }, 350);
    return () => { clearTimeout(t); ac.abort(); };
  }, [key, !!known, online]);
  const state: Folder = !typedFolder.trim() ? 'typing' : !cwd ? (home ? 'missing' : 'typing') : known ? 'ok' : check.key === key ? check.s : 'typing';

  /* start */
  const [busy, setBusy] = useState(false), [slow, setSlow] = useState(false);
  const leftWith = useRef<(() => void) | undefined>(undefined); // closed while it starts: what was sent does not wait in the box as if it had not been
  useEffect(() => () => { leftWith.current?.(); }, []);
  useEffect(() => { if (!busy) { setSlow(false); return; } const t = setTimeout(() => setSlow(true), SLOW_MS); return () => clearTimeout(t); }, [busy]);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  useEffect(() => { setTrouble(t => (t && (t.kind === 'failed' || t.cwd !== cwd) ? null : t)); }, [cwd, host, draft.text, model, local?.id, at?.id]);
  const req: SpawnRequest = useMemo(() => (local ? { cwd: cwd ?? '', prompt: ask.prompt ?? '', ...(kept.name.trim() ? { name: kept.name.trim() } : {}), backend: local.id } : router ? { cwd: cwd ?? '', prompt: ask.prompt ?? '', ...(kept.name.trim() ? { name: kept.name.trim() } : {}), backend: router.id, model: at?.id ?? '', ...(thinks ? { effort: thinks } : {}) } : {
    cwd: cwd ?? '', prompt: ask.prompt ?? '', ...(kept.name.trim() ? { name: kept.name.trim() } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mode ? { permissionMode: mode } : {}), ...(pick.worktree ? { worktree: true } : {}), ...(pick.ultra ? { ultracode: true } : {}),
  }), [cwd, ask.prompt, kept.name, model, effort, mode, pick.worktree, pick.ultra, local?.id, router?.id, at?.id, thinks]);
  const settled = !!o || !!optError; // until then nobody knows what this server's Settings would start
  const ready = online && settled && !ask.empty && !ask.problem && !uploading && !!cwd && state !== 'missing' && !busy && doing?.ok !== false && (!router || (!!at && there?.state !== 'no-key' && there?.state !== 'bad-key'));
  const start = async () => {
    if (!ready) return;
    setBusy(true); setTrouble(null);
    const sentId = newId();
    const said = draftOf(host, NEW), follows = ask.prompt === undefined, same = (): boolean => draftOf(host, NEW).text === said.text;
    /** It was closed meanwhile: the box was given free, and gets the words back if nothing new is in it. */
    const giveBack = (): boolean => { const free = !alive.current && isEmpty(draftOf(host, NEW)); if (free) writeDraft(host, NEW, said); return free; };
    let freed = false; // then what is in the box came later, even when it reads the same
    leftWith.current = () => { freed = true; if (same()) clearDraft(host, NEW); };
    try {
      logSent({ id: sentId, host, sid: NEW, name: kept.name.trim() || 'New session', ts: Date.now(), text: said.text.trim(), files: said.attachments });
      const r = await api.spawn(host, { ...req, trust: true });
      if (!r.ok && !alive.current) { logState(sentId, 'failed', r.message); giveBack(); useDeck.getState().notify({ tone: 'bad', text: `Couldn’t start the session: ${r.message}` }); return; }
      if (!r.ok) { logState(sentId, 'failed', r.message); setTrouble({ kind: r.error, text: r.message, cwd: req.cwd }); setBusy(false); return; }
      if (!follows) logState(sentId, 'sent');
      done.current = true;
      writeKept({ ...last.current, host, draft: '', name: '', byHost: { ...last.current.byHost, [host]: startedIn(offered(mine ?? {}, o), o, local ? undefined : req.cwd) } });
      const sid = r.sid ?? (await appears(host, r.shortId));
      if ((!follows || sid) && !freed && same()) { clearDraft(host, NEW); clearNotes(key0); }
      if (follows && sid) { dropSent(sentId); void handOver(host, sid, said); } // it is sent under its session
      if (follows && !sid) { // there is nothing to send it to
        logState(sentId, 'failed', 'The session started, but the message was not sent');
        const inBox = alive.current || giveBack();
        leftWith.current = undefined;
        if (alive.current) onClose();
        useDeck.getState().notify({ tone: 'bad', text: `Started ${r.shortId}, but your message was not sent. It is in ${inBox ? 'New session' : 'the messages you sent'}` });
        return;
      }
      if (!alive.current) return; // closed meanwhile: the session is in the list, nothing on screen moves
      if (sid) goSession(host, sid); else { onClose(); useDeck.getState().notify({ tone: 'info', text: `Started ${r.shortId}. It will show in the list in a moment` }); }
    } catch (e) {
      logState(sentId, 'failed', (e as Error).message);
      if (!alive.current) { giveBack(); useDeck.getState().notify({ tone: 'bad', text: `Couldn’t start the session: ${(e as Error).message}` }); return; }
      setTrouble({ kind: 'failed', text: (e as Error).message, cwd: req.cwd }); setBusy(false);
    } finally { leftWith.current = undefined; }
  };
  /** Claude has more to ask about this folder than whether it is trusted: the person answers it in a shell. The message is kept until it has started. */
  const startThere = () => {
    if (!ready || own) return; // in a shell it would be a normal session
    const { cwd: at } = req, command = claudeCommand(req), said = draftOf(host, NEW), follows = ask.prompt === undefined;
    leave(() => void import('../terminal/asked.ts').then(m => m.startAsked({ host, cwd: at, command, found: m.newHere(host, at), open: true })).then(s => { if (!s) return; writeKept({ ...readKept(), name: '' }); if (draftOf(host, NEW).text === said.text) clearDraft(host, NEW); if (follows) void handOver(host, s.sid, said); }));
  };
  const untrusted = trouble?.kind === 'untrusted';
  const missing = trouble?.kind === 'bad-cwd' || state === 'missing';
  const asked = useRef<HTMLDivElement>(null);
  useEffect(() => { if (trouble?.kind === 'untrusted') asked.current?.scrollIntoView({ block: 'center' }); }, [trouble]); // Start is far below it on a phone

  const keys = (e: KeyboardEvent) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void start(); } };
  const hostChoices: Choice<string>[] = hosts.map(h => ({ v: h.id, label: isHere(h) ? h.name : `${h.name} (offline)`, off: !isHere(h) }));
  const all = o?.models ?? [], fits = allModels || all.length <= MODELS + 1, listed = fits ? all : all.filter((m, i) => i < MODELS || m.id === model);
  const modelChoices: Choice<string>[] = [{ v: '', label: 'Default' }, ...listed.map(m => ({ v: m.id, label: m.label }))];
  const effortChoices: Choice<string>[] = [{ v: '', label: 'Default' }, ...(o?.efforts ?? []).map(x => ({ v: x, label: x }))];
  const modeChoices: Choice<string>[] = [{ v: '', label: 'Default' }, ...(o?.permissionModes ?? []).map(m => ({ v: m.id, label: MODE_LABEL[m.id] ?? m.label }))];

  const runsWith = [model ? all.find(m => m.id === model)?.label ?? model : '', effort ? `${effort} effort` : '', pick.ultra ? 'ultracode' : '', mode ? MODE_LABEL[mode] ?? o?.permissionModes.find(m => m.id === mode)?.label ?? mode : '', pick.worktree ? 'New worktree' : ''].filter(Boolean).join(', ') || 'Default model, effort and permissions';
  return (
    <Dialog label="New session" title="New session" className="spawn" onClose={onClose} dirty={!isEmpty(draft)} onKeyDown={keys}>
      <form className="mb" onSubmit={e => { e.preventDefault(); void start(); }}>
        <div className="sp-ask" ref={box}>
          {notes.map(n => <NoteRow key={n.id} id={key0} n={n} />)}
          <DictatedRow host={host} sid={NEW} />
          <div className="cbox" onMouseDown={e => { if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('cl')) { e.preventDefault(); fieldOf(key0)?.el.focus({ preventScroll: true }); } }}>
            <AttachmentStrip host={host} sid={NEW} text={draft.text} attachments={draft.attachments} />
            <div className="cl"><TokenField key={key0} host={host} sid={NEW} draft={draft} label="What should it work on?" placeholder="What should it work on?" first readOnly={busy} onKeyDown={noop} onCaret={noop} /></div>
            <div className="crow">
              <button type="button" className="cat" onMouseDown={e => e.preventDefault()} onClick={() => picker.current?.click()} disabled={busy || !online} aria-label="Attach" title="Attach"><Icon name="clip" /></button>
              <MicButton host={host} sid={NEW} disabled={busy} />
              <input ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={pickFiles} />
              <div className="ctext" role="status">{uploading ? <span className="num">Uploading {uploading}</span> : ask.problem ? <span>{ask.problem}</span> : null}</div>
            </div>
            <Listening host={host} sid={NEW} down />
          </div>
        </div>
        {left && <p className="fl-note">Pictures and files stay on {left}. Add them again for {hostName}</p>}

        {hosts.length > 1 && <div className="fl"><span>Host</span><Segments label="Host" value={host} options={hostChoices} onPick={setHost} disabled={busy} /></div>}
        {(o?.local || o?.openrouter) && <div className="fl"><span>Runs on</span><div className="fl-b"><Segments label="Runs on" value={local ? 'local' : router ? 'openrouter' : 'claude'} options={[{ v: 'claude', label: 'Claude' }, ...(o.local ? [{ v: 'local', label: o.local.label }] : []), ...(o.openrouter ? [{ v: 'openrouter', label: o.openrouter.label }] : [])]} onPick={v => set(p => { const { local: _, router: _r, ...rest } = p ?? {}; return v === 'local' ? { ...rest, local: true } : v === 'openrouter' ? { ...rest, router: true } : rest; })} disabled={busy} />{doing && <p className={doing.ok ? 'fl-note' : 'fl-e'} role="status">{doing.text}{doing.ok && !doing.wait ? '. Answers come from that machine and don’t use your plan' : ''}</p>}{doing && here?.bad && <p className="fl-e" role="alert">{here.bad}</p>}{doing && <div className="lo-do"><LocalAct host={host} k={here} /></div>}</div></div>}
        <div className="fl">
          <label htmlFor={`${id}f`}>Folder</label>
          <div className="fl-b">
            <FolderField id={`${id}f`} host={host} home={home} value={typedFolder} dirs={o?.dirs ?? []} onChange={v => { setFolder(f => ({ ...f, [host]: v })); const p = toPath(v, home); if (p && !local) set(x => ({ ...x, cwd: p })); }} disabled={busy || !online} invalid={missing} />
            {missing && <p className="fl-e" role="alert">That folder isn’t on {hostName}</p>}
            {!missing && untrusted && (
              <div className="trust" role="alert" ref={asked}>{own ? <p>Claude has a question about this folder that the deck can’t answer for such a session. Choose another folder</p> : <><p>Claude has a question about this folder. Answer it in the terminal</p><button type="button" className="btn" disabled={!ready} onClick={startThere}>Start in a terminal</button></>}</div>
            )}
            {!missing && !untrusted && known?.trusted === false && <p className="fl-note">Starting here tells Claude that you trust this folder</p>}
            {!missing && !untrusted && state === 'unknown' && check.text && <p className="fl-e">{check.text}</p>}
          </div>
        </div>
        {router && <div className="fl"><label htmlFor={`${id}m`}>Model</label><ModelField id={`${id}m`} host={host} value={at?.id} disabled={busy || !online} onChange={m => set(p => ({ ...p, routerModel: m.id }))} /></div>}
        {router && at?.efforts && <div className="fl"><span>Effort</span><Segments label="Effort" value={thinks} options={at.efforts.map(v => ({ v, label: v }))} onPick={v => set(p => ({ ...p, routerEffort: v }))} disabled={busy} /></div>}
        {!own && <div className="fl"><span>Options</span><button type="button" className="sp-more" aria-expanded={more} onClick={() => setMore(!more)}><span className="ellipsis">{runsWith}</span><Icon name={more ? 'up' : 'down'} size={14} /></button></div>}
        {!own && more && online && !o && !optError && <div className="fl" aria-busy="true"><span>Model</span><div className="seg wait" role="status" aria-label="Loading"><i /><i /><i /></div></div>}
        {optError && !o && <div className="fl"><span /><div className="trust bad" role="alert"><p>{optError}. What you did not pick is left to Claude</p><button type="button" className="btn" onClick={() => setTries(t => t + 1)}>Try again</button></div></div>}
        {!online && <div className="fl"><span /><p className="fl-e">{hostName} is offline</p></div>}
        {!own && more && o && (
          <>
            <div className="fl"><span>Model</span><Segments label="Model" value={model} options={modelChoices} onPick={v => choose({ model: v })} disabled={busy} more={fits ? undefined : { label: `${all.length - listed.length} more`, run: () => setAllModels(true) }} /></div>
            <div className="fl"><span>Effort</span><Segments label="Effort" value={effort} options={effortChoices} onPick={v => choose({ effort: v })} disabled={busy} /></div>
            <div className="fl"><span>Ultracode</span><Segments label="Ultracode" value={pick.ultra ? 'on' : 'off'} options={[{ v: 'off', label: 'Off' }, { v: 'on', label: 'On' }]} onPick={v => choose({ ultra: v === 'on' || undefined })} disabled={busy} /></div>
            {modeChoices.length > 0 && <div className="fl"><span>Permissions</span><Segments label="Permissions" value={mode} options={modeChoices} onPick={v => choose({ mode: v })} disabled={busy} /></div>}
            <div className="fl"><span>Worktree</span><Segments label="Worktree" value={pick.worktree ? 'new' : 'place'} options={[{ v: 'new', label: 'New worktree' }, { v: 'place', label: 'Work in place' }]} onPick={v => choose({ worktree: v === 'new' })} disabled={busy} /></div>
          </>
        )}
        <div className="fl"><label htmlFor={`${id}n`}>Name</label><input id={`${id}n`} type="text" className="txt" value={kept.name} placeholder={own ? 'Optional' : 'Claude picks one'} maxLength={80} autoComplete="off" spellCheck={false} disabled={busy} onChange={e => { const v = e.target.value; setKept(k => ({ ...k, name: v })); }} /></div>

        {!own && <Command text={req.prompt || ask.prompt === undefined ? claudeCommand(req) : claudeCommand({ ...req, prompt: '…' })} place={cwd ? toDisplay(cwd, home) : ''} raw={cwd ? `cd ${quoteCd(cwd)} && ${claudeCommand(req)}` : claudeCommand(req)} off={ask.empty} />}
        {trouble?.kind === 'failed' && <p className="fl-e wide" role="alert">{trouble.text}</p>}
        {slow && <p className="fl-note wide" role="status">{hostName} is slow to answer. You can close this: the session shows in the list when it has started.</p>}
        <div className="mf">
          <button type="button" className="btn" onClick={onClose}>{busy ? 'Close' : 'Cancel'}</button>
          <button type="submit" className="btn pri" disabled={!ready} title={`${MOD}Enter`}>{busy ? 'Starting' : `Start on ${hostName}`}</button>
        </div>
      {over && createPortal(<div className="cdrop" aria-hidden="true"><span>Drop to attach</span></div>, over)}
      </form>
    </Dialog>
  );
}

const noop = (): void => {};
const newId = (): string => (crypto.randomUUID ? crypto.randomUUID() : `n${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const quoteCd = (p: string): string => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/** The exact command, so nothing about it is a mystery. */
function Command({ text, place, raw, off }: { text: string; place: string; raw: string; off: boolean }) {
  const [said, setSaid] = useState(false);
  return (
    <div className="cli">
      <div className="scroll" tabIndex={0} role="region" aria-label="Command">{place && <span className="dir">cd {place} &amp;&amp; </span>}{text.split(/(\s--?[a-z][a-z-]*)(?=\s)/).map((t, i) => (i % 2 ? <span key={i}>{' '}<span className="nb">{t.trim()}</span></span> : t))}</div>
      <button type="button" className="ib" aria-label={said ? 'Copied' : 'Copy'} title="Copy" disabled={off} onClick={() => void copyText(raw).then(ok => { if (ok) { setSaid(true); setTimeout(() => setSaid(false), 1500); } })}><Icon name={said ? 'check' : 'copy'} size={15} /></button>
    </div>
  );
}

const SLOW_MS = 8000;
