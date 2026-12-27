// Move a session to another machine. One picture all the way: the two machines and the line between them, for choosing, on the way and at the end.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { sizeText, type ClaudeList, type MoveItem, type MovePlan, type MoveThere } from '@shared/move.ts';
import type { Item } from '@shared/types.ts';
import { sendError } from '../composer/model.ts';
import { Dialog } from '../dialogs/Dialog.tsx';
import { toDisplay, toPath } from '../dialogs/spawn.ts';
import { api } from '../lib/api.ts';
import { keyOf } from '../lib/drafts.ts';
import { Markdown } from '../lib/markdown.tsx';
import { hostOf, isOnline, useDeck } from '../lib/store.ts';
import { Icon, StateIcon, type IconName } from '../ui/Icon.tsx';
import { compact, underWay, useCompacting } from '../usage/context.ts';
import { again, askText, cannotAsk, forget, go, isUnderWay, machineOf, merged, newId, openMove, otherHosts, showing, takeBack, useGoing, type Going, type Machine } from './move.ts';
import '../styles/move.css';

const ASK_KEY = 'deck.move.ask.v1'; // whether Claude is asked by itself
const asks = (): boolean => { try { return localStorage.getItem(ASK_KEY) !== 'off'; } catch { return true; } };

type Ask = { s: 'off' } | { s: 'sending' | 'working' | 'needs' } | { s: 'done'; list: ClaudeList; named: MoveItem[] } | { s: 'failed'; why: string };
const bare = (p: string): string => p.replace(/(.)\/+$/, '$1');
const cap = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1).replace(/\.$/, '');
const low = (t: string): string => t.charAt(0).toLowerCase() + t.slice(1);

export function MoveDialog({ host, sid, to: wanted, onClose }: { host: string; sid: string; to?: string; onClose: () => void }) {
  const going = useGoing(g => g.by[keyOf(host, sid)]);
  useEffect(() => { showing(keyOf(host, sid)); return () => showing(null); }, [host, sid]);
  const close = () => { if (going && !isUnderWay(going)) forget(host, sid); onClose(); };
  const name = hostOf(useDeck.getState(), host)?.sessions.find(x => x.sid === sid)?.name ?? going?.name ?? 'Session';
  return going ? <Progress g={going} name={going.name || name} onClose={close} /> : <Choose host={host} sid={sid} wanted={wanted} name={name} onClose={onClose} />;
}

/* --------------------------------------------------------------- the route */

function Tile({ m, sub, className = '', mark }: { m: Machine; sub: string; className?: string; mark?: boolean }) {
  return <span className={`mv-tile ${className}`}><span className="mv-ti"><Icon name={m.icon} size={18} /></span><span className="mv-tx"><b className="ellipsis">{m.name}</b><small className="ellipsis">{sub}</small></span>{mark && <span className="mv-tk"><Icon name="check" size={14} /></span>}</span>;
}
const TILE = 58, GAP = 8;

/** Which machine: the line leads to the one that is chosen. */
function Pick({ from, to, others, label, onPick, disabled }: { from: Machine; to: string; others: Machine[]; label: string; onPick: (id: string) => void; disabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null), n = Math.max(1, others.length), h = n * TILE + (n - 1) * GAP, i = others.findIndex(o => o.id === to), y = i < 0 ? h / 2 : i * (TILE + GAP) + TILE / 2, can = others.filter(o => o.online);
  const keys = (e: KeyboardEvent) => {
    const d = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!d || !can.length) return;
    e.preventDefault();
    onPick(can[(can.findIndex(o => o.id === to) + d + can.length) % can.length]!.id);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  return (
    <div className="mv-route">
      <Tile m={from} sub="It is here" className="from" />
      <div className="mv-way el" style={{ height: h }}>
        {i >= 0 && <svg viewBox={`0 0 112 ${h}`} preserveAspectRatio="none" aria-hidden="true"><path d={`M6 ${h / 2} C 56 ${h / 2}, 50 ${y}, 93 ${y}`} /></svg>}
        {i >= 0 && <span className="mv-hd" style={{ top: y }}><Icon name="chev" size={15} /></span>}
        <small className="num" style={n === 1 ? { top: 'calc(50% + 12px)' } : y < h / 2 ? { bottom: h / 2 - 44 } : { top: h / 2 - 44 }}>{label}</small>
      </div>
      <div className="mv-to" role="radiogroup" aria-label="Machine" ref={ref} onKeyDown={keys}>
        {others.map(o => <button key={o.id} type="button" role="radio" aria-checked={o.id === to} tabIndex={o.id === to || (i < 0 && o === can[0]) ? 0 : -1} disabled={!o.online || disabled} onClick={() => onPick(o.id)}><Tile m={o} sub={!o.online ? 'Offline' : o.free !== undefined ? `${sizeText(o.free)} RAM free` : 'Online'} className={o.id === to ? 'sel' : ''} /></button>)}
      </div>
    </div>
  );
}
/** How far it is. */
function Way({ from, to, part, state, left, right, label }: { from: Machine; to: Machine; part: number; state: 'go' | 'end' | 'bad' | 'ask'; left: string; right: string; label: string }) {
  return (
    <div className={`mv-route ${state}`}>
      <Tile m={from} sub={left} className="from" />
      <div className="mv-way"><div className="mv-line"><i className="rail" /><i className="fill" style={{ width: `${part}%` }} />{state !== 'end' && <i className="dot" style={{ left: `${part}%` }} />}</div><small className="num">{label || '\u00a0'}</small></div>
      <Tile m={to} sub={right} className="sel" mark={state === 'end'} />
    </div>
  );
}

/* ------------------------------------------------------------------ before */

function Choose({ host, sid, wanted, name, onClose }: { host: string; sid: string; wanted?: string; name: string; onClose: () => void }) {
  const id = useId();
  const hosts = useDeck(s => s.hosts), s = useDeck(x => hostOf(x, host)?.sessions.find(y => y.sid === sid)), here = hosts.find(h => h.id === host), others = useMemo(() => { const at = (m: { id: string }): number => hosts.findIndex(h => h.id === m.id); return otherHosts(host).sort((a, b) => at(a) - at(b)); }, [hosts, host]);
  const [to, setTo] = useState(() => (wanted && others.some(o => o.id === wanted && o.online) ? wanted : others.find(o => o.online)?.id ?? ''));
  const there = hosts.find(h => h.id === to), toName = there?.name ?? to, hereName = here?.name ?? host, online = !!there && isOnline(there);

  const [plan, setPlan] = useState<{ p?: MovePlan; error?: string }>({}), [tries, setTries] = useState(0);
  const stamp = `${s?.state}|${s?.agents.running}|${s?.workflows.running}|${s?.queued}`; // what it waits for may be over
  useEffect(() => {
    const ac = new AbortController();
    api.movePlan(host, sid, ac.signal).then(p => setPlan({ p }), e => { if (!ac.signal.aborted) setPlan({ error: e.status === 404 && e.code === 'not-found' ? `${hereName}’s deck can’t do that yet. It needs an update` : (e as Error).message }); });
    return () => ac.abort();
  }, [host, sid, tries, stamp]);

  /* what Claude says */
  const [ask, setAsk] = useState<Ask>({ s: 'off' }), [auto, setAuto] = useState(asks), alive = useRef(true), asked = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const p = plan.p, why = cannotAsk(s);
  const start = async () => {
    if (!p || asked.current) return;
    const mine = asked.current = Date.now(), off = (): boolean => !alive.current || asked.current !== mine;
    setAsk({ s: 'sending' });
    try {
      const before = (await api.moveList(host, sid).catch(() => undefined))?.asked; // from another move
      const r = await api.send(host, sid, { mode: 'message', segments: [{ t: 'text', text: askText(p, { name: hereName, os: here?.info?.os }, hosts.filter(h => h.id !== host && isOnline(h) && !h.gone).map(h => ({ name: h.name, os: h.info?.os, home: h.info?.home }))) }], clientId: newId() });
      if (off()) return;
      if (!r.ok) { setAsk({ s: 'failed', why: sendError(r.error, { host: hereName, message: r.message }) }); return; }
      setAsk({ s: 'working' });
      for (let quiet = 0; !off();) {
        await new Promise(f => setTimeout(f, 1500));
        const a = await api.moveList(host, sid).catch(() => undefined);
        if (off()) return;
        if (a?.asked !== undefined && a.asked === before) continue; // the new one is not written down yet
        if (a?.state === 'done' && a.list) { const l = a.list, named = await api.moveLook(host, sid, [...l.bring, ...l.leave, ...l.ask.flatMap(q => (q.path ? [{ path: q.path }] : []))].map(x => x.path)).catch(() => []); if (!off()) setAsk({ s: 'done', list: l, named }); return; }
        if (a?.state === 'unread' && ++quiet > 3) { setAsk({ s: 'failed', why: 'Claude’s answer was no list. Look in the chat' }); return; }
        setAsk({ s: a?.state === 'needs' ? 'needs' : 'working' });
      }
    } catch (e) { if (!off()) setAsk({ s: 'failed', why: (e as Error).message }); }
  };
  const [skipped, setSkipped] = useState(false);
  useEffect(() => { if (auto && !skipped && p && !p.blocked && !p.busy && !why && online && !asked.current) void start(); }, [auto, skipped, !!p, p?.busy, p?.blocked, why, online]);
  const skip = () => { asked.current = 0; setSkipped(true); setAsk({ s: 'off' }); };
  const keepAuto = (v: boolean) => { setAuto(v); try { localStorage.setItem(ASK_KEY, v ? 'on' : 'off'); } catch { /* private window */ } };
  const asking = ask.s === 'sending' || ask.s === 'working' || ask.s === 'needs', list = ask.s === 'done' ? ask.list : undefined, named = ask.s === 'done' ? ask.named : [];

  /* what comes and what stays */
  const [picks, setPicks] = useState<Record<string, boolean>>({}), [answers, setAnswers] = useState<Record<number, string>>({});
  const questions = list?.ask ?? [], about = (n: number): MoveItem | undefined => named.find(x => x.path === bare(questions[n]!.path ?? ''));
  const rows = useMemo(() => {
    const open = new Set((list?.ask ?? []).flatMap(q => (q.path ? [bare(q.path)] : []))), out = merged(p?.items ?? [], named.filter(n => !open.has(n.path) || list?.bring.some(b => bare(b.path) === n.path)), list);
    return out.filter(i => i.warn !== 'gone' && !(i.warn === 'home' && i.by === 'claude'));
  }, [p, ask]);
  const all: MoveItem[] = [...rows, ...questions.flatMap((q, n) => { const i = q.path && answers[n] ? about(n) : undefined; return i && i.warn !== 'gone' && !rows.some(r => r.key === i.key) ? [{ ...i, by: 'claude' as const, why: answers[n] === 'yes' ? 'You said to bring it' : 'You said to leave it', on: answers[n] === 'yes' }] : []; })];
  const on = (i: MoveItem): boolean => (picks[i.key] ?? i.on) && i.warn !== 'home', comes = all.filter(on), bigOf = (i: MoveItem) => (i.repo?.big ?? []).map(b => ({ key: `big:${i.path}/${b.path}`, path: `${i.path}/${b.path}`, name: b.path, size: b.size, of: i }));
  const bigs = comes.flatMap(bigOf), stays = all.filter(i => !on(i)), bigStay = bigs.filter(b => !picks[b.key]), bytes = (p?.talk.bytes ?? 0) + comes.reduce((n, i) => n + i.bytes, 0) + bigs.filter(b => picks[b.key]).reduce((n, b) => n + b.size, 0);
  const put = (key: string, v: boolean) => setPicks(x => ({ ...x, [key]: v }));
  const added = list ? rows.filter(i => i.by === 'claude' && i.on).length : 0, left = list ? rows.filter(i => !i.on && list.leave.some(l => bare(l.path) === i.path)).length : 0;

  /* the other machine */
  const [ready, setReady] = useState<{ key: string; t?: MoveThere; error?: string }>({ key: '' }), [folder, setFolder] = useState<Record<string, string>>({});
  const inRepo = !!p && comes.some(i => i.repo && (p.cwd === i.path || p.cwd.startsWith(`${i.path}/`))), typed = folder[to], cwd = typed !== undefined && !inRepo ? toPath(typed, there?.info?.home) : undefined;
  const key = JSON.stringify([to, comes.map(i => i.key), cwd ?? '']);
  useEffect(() => {
    if (!p || !to || !online) return;
    const ac = new AbortController(), t = setTimeout(() => {
      api.movePrepare({ from: host, sid, to, items: comes.map(i => i.key), paths: [], ...(cwd ? { cwd } : {}) }, ac.signal).then(v => setReady({ key, t: v }), e => { if (!ac.signal.aborted) setReady({ key, error: e.status === 404 && e.code === 'not-found' ? 'This hub can’t do that yet. It needs an update' : (e as Error).message }); });
    }, 250);
    return () => { clearTimeout(t); ac.abort(); };
  }, [key, !!p, online]);
  const fresh = ready.key === key, t = JSON.parse(ready.key || '[""]')[0] === to ? ready.t : undefined, inWay = t ? comes.filter(i => i.repo && t.repos[i.key]?.state === 'other') : [];
  const short = t?.free !== undefined && t.free < bytes + 1e9, older = !!t?.cli && !!here?.info?.cliVersion && t.cli.localeCompare(here.info.cliVersion, undefined, { numeric: true }) < 0;

  /* first */
  const ring = useCompacting(c => c.by[keyOf(host, sid)]), [small, setSmall] = useState(false), [copy, setCopy] = useState(false), [wait, setWait] = useState(false);
  const wish = () => ({ from: host, sid, to, name, items: comes.map(i => i.key), paths: [], big: bigs.filter(b => picks[b.key]).map(b => b.path), cwd: t!.cwd.path, trust: true, keep: copy, setup: list?.again ?? [], again: [...(list?.again ?? []), ...questions.flatMap((q, n) => (!q.path && answers[n]?.trim() ? [`You asked: ${q.question} The person says: ${answers[n]!.trim()}`] : []))] });
  const last = useRef(wish); last.current = wish;
  const move = () => { if (small && s && !copy) { setWait(true); void compact(s, 'It is about to move to another machine. Keep which files and folders the work is in, and what is next'); } else void go(wish()); };
  useEffect(() => {
    if (!wait) return;
    if (ring?.phase === 'done' && s && s.state !== 'working') { setWait(false); void go(last.current()); }
    else if (ring?.phase === 'failed') { setWait(false); setSmall(false); }
  }, [wait, ring?.phase, s?.state]);

  const openQ = questions.findIndex((q, n) => q.path && answers[n] === undefined && about(n) && about(n)!.warn !== 'gone');
  const no = plan.error || !p || !s ? ' ' : p.blocked ?? (p.busy && !asking && !wait ? `${p.busy}. It can move when that is over` : !others.length ? 'There is no other machine' : !to ? 'No other machine is online' : !online ? `${toName} is offline` : ready.error && fresh ? ready.error : !t || !fresh ? ' ' : t.has === 'other' ? `${toName} has a conversation with this id that did not come from here` : short ? `${toName} has ${sizeText(t.free!)} left, and this is ${sizeText(bytes)}` : inWay.length ? `${inWay[0]!.display} on ${toName} is something else. Leave it out, or move what is there` : '');
  const can = !no && !asking && !wait;
  const notes = [t?.cwd.trusted === false ? 'Moving there tells Claude that you trust the folder' : '', older ? `${toName} has an older Claude Code (${t!.cli})` : '', inRepo || !t || !p ? '' : t.cwd.display !== p.cwdDisplay ? `It goes on in ${t.cwd.display} there` : ''].filter(Boolean);

  return (
    <Dialog label="Move session" title={<>Move <span className="mv-n">{name}</span></>} className="mv" onClose={onClose} dirty={asking || Object.keys(picks).length > 0}>
      <form className="mb scroll" onSubmit={e => { e.preventDefault(); if (can) move(); }}>
        <Pick from={machineOf(host)} to={to} others={others} label={p ? sizeText(bytes) : ''} onPick={setTo} disabled={wait} />

        {p && !p.blocked && <AskLine ask={ask} why={p.busy && !asking ? p.busy : why} auto={auto} onAuto={keepAuto} onAsk={() => { asked.current = 0; void start(); }} onSkip={skip} />}
        {openQ >= 0 && <div className="mv-q" role="group" aria-label="Claude asks"><p>{questions[openQ]!.question}<small><code>{toDisplay(questions[openQ]!.path!, p?.home)}</code> <span className="num">{sizeText(about(openQ)!.bytes)}</span></small></p><span className="mv-qb"><button type="button" className="btn" onClick={() => setAnswers(a => ({ ...a, [openQ]: 'no' }))}>Leave it</button><button type="button" className="btn" onClick={() => setAnswers(a => ({ ...a, [openQ]: 'yes' }))}>Bring it</button></span></div>}
        {questions.map((q, n) => !q.path && <label key={n} className="mv-q ask"><span>{q.question}</span><input type="text" className="txt" placeholder="Claude gets your answer after the move" value={answers[n] ?? ''} disabled={wait} maxLength={300} onChange={e => { const v = e.target.value; setAnswers(a => ({ ...a, [n]: v })); }} /></label>)}

        {plan.error ? <div className="trust bad" role="alert"><p>{plan.error}</p><button type="button" className="btn" onClick={() => { setPlan({}); setTries(x => x + 1); }}>Try again</button></div> : (
          <section className="mv-ls" aria-label="Comes along">
            <h3>Comes along{list && <span className="by"><StateIcon state="done" title="" />{added || left ? `Claude ${[added ? `added ${added}` : '', left ? `left ${left} out` : ''].filter(Boolean).join(' and ')}` : 'Claude agrees'}</span>}</h3>
            {!p ? <p className="mv-wt" role="status"><StateIcon state="working" title="" />Looking at what it works on</p> : <>
              <Line icon="talk" name="The conversation" sub="with its agents and kept outputs" size={p.talk.bytes} />
              {comes.map(i => <Line key={i.key} icon={i.repo ? 'branch' : i.warn === 'secret' ? 'lock' : i.files > 1 || i.scratch ? 'folder' : 'file'} name={i.scratch ? 'Scratch files' : i.display} mono={!i.scratch} sub={factsOf(i, list)} size={i.bytes} claude={i.by === 'claude'} act="minus" label={`Leave ${i.display}`} onAct={wait ? undefined : () => put(i.key, false)} />)}
              {bigs.filter(b => picks[b.key]).map(b => <Line key={b.key} icon="file" name={b.name} mono sub={`new and large, in ${b.of.display}`} size={b.size} act="minus" label={`Leave ${b.name}`} onAct={wait ? undefined : () => put(b.key, false)} />)}
            </>}
          </section>
        )}
        {p && <div className="mv-folds">
          {stays.length + bigStay.length > 0 && <Fold title={`${count(stays.length + bigStay.length, 'thing stays', 'things stay')} here`} hint={[...bigStay.map(b => b.name.split('/').at(-1)!), ...stays.map(i => (i.scratch ? 'scratch files' : i.display.split('/').at(-1)!))].join(', ')}>
            {bigStay.map(b => <Line key={b.key} stay icon="file" name={b.name} mono sub={`new and large, in ${b.of.display}`} size={b.size} act="plus" label={`Bring ${b.name}`} onAct={wait ? undefined : () => put(b.key, true)} />)}
            {stays.map(i => <Line key={i.key} stay icon={i.warn === 'secret' ? 'lock' : i.repo ? 'branch' : i.files > 1 || i.scratch ? 'folder' : 'file'} name={i.scratch ? 'Scratch files' : i.display} mono={!i.scratch} sub={stayOf(i, list)} size={i.bytes} claude={!!list?.leave.some(l => bare(l.path) === i.path)} act="plus" label={`Bring ${i.display}`} onAct={wait || i.warn === 'home' ? undefined : () => put(i.key, true)} />)}
          </Fold>}
          {!!list?.again.length && <Fold title={`${count(list.again.length, 'thing', 'things')} to set up again on ${toName}`} hint={list.again.join(', ')}><ul>{list.again.map((a, n) => <li key={n}>{a}</li>)}</ul></Fold>}
          {p.running.length > 0 && !copy && <Fold title={`${count(p.running.length, 'command stops', 'commands stop')} here`} hint={p.running.join(', ')}><ul>{p.running.map((r, n) => <li key={n}>{r}</li>)}</ul></Fold>}
          {t && !inRepo && <Fold title={`Folder on ${toName}`} hint={typed ?? t.cwd.display}><input id={`${id}f`} aria-label={`Folder on ${toName}`} type="text" className="txt mono" value={typed ?? toDisplay(t.cwd.path, there?.info?.home)} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} disabled={wait} onChange={e => { const v = e.target.value; setFolder(f => ({ ...f, [to]: v })); }} /></Fold>}
        </div>}
        {notes.length > 0 && <p className="mv-note">{notes.join('. ')}</p>}
        {ring?.phase === 'failed' && !wait && <p className="fl-e">It was not compacted. {ring.error}</p>}
        {no.trim() && (p?.busy && !p.blocked ? <p className="mv-note" role="status">{no}</p> : <p className="fl-e" role="alert">{no}</p>)}

        <div className="mv-f">
          <div className="mv-fo">
            {p && <Tick on={small && !copy} disabled={wait || copy} onChange={setSmall} title={warmText(p.warmUntil)}>Compact first{p.contextPct !== undefined && <small className="num">{p.contextPct}% full</small>}</Tick>}
            <Tick on={copy} disabled={wait} onChange={setCopy} title="A copy goes, under an id of its own. This one goes on">Keep a copy here</Tick>
          </div>
          <div className="mv-fb">
            <button type="button" className="btn" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn pri" disabled={!can}>{wait && underWay(ring) ? <><StateIcon state="working" title="" />Compacting</> : copy ? `Copy to ${toName}` : `Move to ${toName || '…'}`}</button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
function warmText(until: number | undefined): string {
  const left = until === undefined ? 0 : Math.floor((until - Date.now()) / 60_000);
  return `A summary goes instead of every step. The conversation is ${left > 0 ? `probably warm for ${left} more ${left === 1 ? 'minute' : 'minutes'}` : 'cold'}`;
}
/** What is worth saying of it, in one line. */
function factsOf(i: MoveItem, list: ClaudeList | undefined): string {
  const r = i.repo, why = i.by === 'claude' || list?.bring.some(b => bare(b.path) === i.path && b.why) ? i.why : undefined;
  const facts = [r?.branch ?? '', r?.changed ? `${r.changed} uncommitted` : '', r?.ahead ? `${r.ahead} not pushed` : '', !r && i.files > 1 ? `${i.more ? 'more than ' : ''}${i.files.toLocaleString('en-US')} files` : '', r?.busy ? `${r.busy} under way, which does not come` : '', i.skipped?.length ? `without ${i.skipped.join(', ')}` : '', i.warn === 'secret' ? 'may hold secrets' : ''].filter(Boolean).join(', ');
  return [facts, why ? low(why.replace(/\.$/, '')) : !facts && i.why ? low(i.why) : ''].filter(Boolean).join(', ');
}
const stayOf = (i: MoveItem, list: ClaudeList | undefined): string => {
  const said = list?.leave.find(l => bare(l.path) === i.path)?.why;
  return [i.warn === 'home' ? 'a whole home folder does not move' : i.warn === 'secret' ? 'may hold secrets' : said ? low(said.replace(/\.$/, '')) : i.warn === 'large' ? 'large' : i.why ? low(i.why) : ''].join('');
};

function Line({ icon, name, mono, sub, size, claude, act, label, onAct, stay }: { icon: IconName; name: string; mono?: boolean; sub: string; size: number; claude?: boolean; act?: 'plus' | 'minus'; label?: string; onAct?: () => void; stay?: boolean }) {
  return (
    <div className={`mv-r${stay ? ' stay' : ''}${onAct ? ' can' : ''}`}>
      <Icon name={icon} size={15} /><span className="mv-rx"><b className={mono ? 'mono ellipsis' : 'ellipsis'}>{name}</b><small className="ellipsis" title={sub}>{sub}</small></span>
      {claude && <i className="mv-cl" title={stay ? 'Claude leaves it' : 'Claude named it'}>Claude</i>}
      <small className="num mv-sz">{sizeText(size)}</small>
      {onAct && <button type="button" className="mv-ra" aria-label={label} title={act === 'plus' ? 'Bring it' : 'Leave it here'} onClick={onAct}><Icon name={act!} size={13} /></button>}
    </div>
  );
}
function Fold({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  const [open, setOpen] = useState(false), id = useId();
  return <div className="mv-fold"><button type="button" className={`mv-mo${open ? ' open' : ''}`} aria-expanded={open} aria-controls={id} onClick={() => setOpen(o => !o)}><Icon name="chev" size={13} /><span>{title}</span>{!open && <small className="ellipsis">{hint}</small>}</button>{open && <div className="mv-in" id={id}>{children}</div>}</div>;
}
function Tick({ on, onChange, disabled, title, children }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; title?: string; children: ReactNode }) {
  return <button type="button" className="mv-tickb" role="checkbox" aria-checked={on} disabled={disabled} title={title} onClick={() => onChange(!on)}><i aria-hidden="true">{on && <Icon name="check" size={11} />}</i>{children}</button>;
}
function AskLine({ ask, why, auto, onAuto, onAsk, onSkip }: { ask: Ask; why: string; auto: boolean; onAuto: (v: boolean) => void; onAsk: () => void; onSkip: () => void }) {
  if (ask.s === 'done') return null;
  const busy = ask.s === 'sending' || ask.s === 'working' || ask.s === 'needs';
  return (
    <div className="mv-ask" role="status">
      <StateIcon state={ask.s === 'needs' ? 'needs' : busy ? 'working' : ask.s === 'failed' ? 'failed' : 'idle'} title="" />
      <span>{ask.s === 'needs' ? 'Claude waits for your answer in the chat' : busy ? 'Claude is looking at what else this work needs' : ask.s === 'failed' ? ask.why : why ? `Claude can’t be asked now: ${low(why)}` : 'Claude was not asked what this work needs'}</span>
      {busy ? <button type="button" className="mv-lk" onClick={onSkip}>Skip</button> : <>{!why && <button type="button" className="mv-lk" onClick={onAsk}>Ask Claude</button>}<Tick on={auto} onChange={onAuto} title="One short turn before every move">Always ask</Tick></>}
    </div>
  );
}

/* -------------------------------------------------------- on its way, there */

const STEPS = { stopping: 5, copying: 10, placing: 90, starting: 95, done: 100, failed: 0 } as const;

function Progress({ g, name, onClose }: { g: Going; name: string; onClose: () => void }) {
  const from = machineOf(g.from), to = machineOf(g.to), s = g.state, phase = g.error ? 'failed' : s?.phase ?? 'stopping', ask = !!s?.untrusted && !g.error, failed = phase === 'failed' && !ask, done = phase === 'done';
  const [busy, setBusy] = useState(false), act = (f: (x: Going) => Promise<void>) => { setBusy(true); void f(g).finally(() => setBusy(false)); };
  const far = useRef(0), part = ask ? 95 : failed ? far.current : phase === 'copying' && s?.total ? 10 + Math.min(1, s.bytes / s.total) * 78 : STEPS[phase];
  if (!failed && !ask) far.current = part;
  const bytes = s?.total ? `${sizeText(Math.min(s.bytes, s.total))} of ${sizeText(s.total)}` : '', took = done && g.since && s ? `${Math.max(1, (s.at - g.since) / 1000).toFixed(1)} s` : '';
  const title = done ? (g.keep ? 'Copied' : 'Moved') : failed ? (g.keep ? 'Not copied' : 'Not moved') : g.keep ? 'Copying' : 'Moving';
  const says = { stopping: g.keep ? `Looking at it on ${from.name}` : `Stopping it on ${from.name}`, copying: `Copying to ${to.name}`, placing: `Putting everything in its place on ${to.name}`, starting: `Starting it on ${to.name}`, done: '', failed: '' }[phase];
  return (
    <Dialog label="Move session" title={<>{title} <span className="mv-n">{name}</span></>} className="mv sm" onClose={onClose}>
      <div className="mb scroll">
        <Way from={from} to={to} part={part} state={done ? 'end' : failed ? 'bad' : ask ? 'ask' : 'go'} left={failed ? (s?.stopped ? 'Stopped' : 'It goes on here') : g.keep ? 'It goes on here' : done ? 'Left, and hidden here' : phase === 'stopping' ? 'Stopping' : 'Stopped'} right={done ? (g.keep ? 'The copy is here' : 'It is here now') : failed ? 'It is not here' : ask ? 'Waits for you' : 'On its way'} label={done ? took : phase === 'copying' ? bytes : ''} />
        {!done && !failed && !ask && <div className="mv-say" role="status"><b>{says}{phase === 'copying' && bytes && <span className="num mv-only">, {bytes}</span>}</b><small>{g.keep ? 'The original is not touched.' : 'If anything goes wrong, it goes on here as it was.'}</small></div>}
        {failed && <div className="mv-say bad" role="alert"><b>{g.error ?? s?.message ?? 'It was not moved'}</b></div>}
        {ask && <div className="mv-q"><p>{s!.message}</p><span className="mv-qb"><button type="button" className="btn" disabled={busy} onClick={() => act(takeBack)}>Don’t move it</button><button type="button" className="btn" disabled={busy} onClick={() => act(again)}>Trust it</button></span></div>}
        {done && <Arrived g={g} />}
        {!!s?.notes.length && done && <ul className="mv-list">{s.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        {!ask && <Foot g={g} done={done} failed={failed} onClose={onClose} />}
      </div>
    </Dialog>
  );
}

function Foot({ g, done, failed, onClose }: { g: Going; done: boolean; failed: boolean; onClose: () => void }) {
  const sid = g.state?.newSid ?? g.sid, [sent, setSent] = useState(false), setUp = g.setup ?? [];
  const help = () => { setSent(true); void api.send(g.to, sid, { mode: 'message', segments: [{ t: 'text', text: `Set up here what you said this work needs:\n${setUp.map(x => `- ${x}`).join('\n')}` }], clientId: newId() }).then(r => { if (r.ok) onClose(); else { setSent(false); useDeck.getState().notify({ tone: 'bad', text: r.message }); } }, e => { setSent(false); useDeck.getState().notify({ tone: 'bad', text: (e as Error).message }); }); };
  const back = () => { onClose(); openMove(g.to, sid, g.from); };
  return (
    <div className="mv-f">
      <div className="mv-fo">{done && !g.keep && <button type="button" className="mv-lk" onClick={back}>Move it back</button>}</div>
      <div className="mv-fb">
        {failed ? <><button type="button" className="btn" onClick={onClose}>Close</button><button type="button" className="btn pri" onClick={() => forget(g.from, g.sid)}>Try again</button></>
          : done ? <><button type="button" className={`btn${setUp.length ? '' : ' pri'}`} onClick={onClose}>Done</button>{setUp.length > 0 && <button type="button" className="btn pri" disabled={sent} onClick={help}>Have Claude set it up</button>}</>
            : <button type="button" className="btn" onClick={onClose}>Close, it goes on</button>}
      </div>
    </div>
  );
}

/** What Claude found there, once it has looked. */
function Arrived({ g }: { g: Going }) {
  const sid = g.state?.newSid ?? g.sid, [said, setSaid] = useState<string>(), [over, setOver] = useState(false), state = useDeck(d => hostOf(d, g.to)?.sessions.find(x => x.sid === sid)?.state);
  useEffect(() => {
    let live = true;
    const look = async () => {
      for (let i = 0; i < 80 && live; i++) {
        const items: Item[] = (await api.page(g.to, { sid }, { limit: 40 }).catch(() => undefined))?.items ?? [], at = items.findLastIndex(x => x.k === 'user' && x.text.includes('<deck-move step="moved"')), says = at < 0 ? [] : items.slice(at + 1).flatMap(x => (x.k === 'say' && x.md.trim() ? [x.md] : []));
        if (!live) return;
        if (says.length) setSaid(says.at(-1)!);
        if (at >= 0 && items.slice(at + 1).some(x => x.k === 'turn')) { setOver(true); return; }
        await new Promise(f => setTimeout(f, 1500));
      }
      if (live) setOver(true);
    };
    void look();
    return () => { live = false; };
  }, [g.to, sid]);
  const waits = state === 'needs';
  return (
    <>
      {said && over ? <div className="mv-said"><Markdown md={said} className="say" /></div> : <p className="mv-wt" role="status"><StateIcon state={waits ? 'needs' : over ? 'done' : 'working'} title="" />{waits ? 'Claude asks something in the chat' : over ? 'Claude waits for you in the chat' : 'Claude is looking whether everything is there'}</p>}
      {!!g.setup?.length && <section className="mv-ls" aria-label="To set up again"><h3>To set up again</h3><ul className="mv-list">{g.setup.map((x, i) => <li key={i}>{x}</li>)}</ul></section>}
    </>
  );
}
