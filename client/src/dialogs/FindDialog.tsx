// Find: sessions, what was said in all of them, agents that are loaded, files, images and actions; or only what was said in one conversation.
// Keyboard first. What is chosen never changes under the hand: results that arrive late join the list, the choice stays.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import type { AgentsFeed, MadeFeed, MediaRef, SearchPart } from '@shared/types.ts';
import { found } from '@shared/search.ts';
import { isOnline } from '../app/TopBar.tsx';
import { focusedPlace, openAdd, openDownloads, openFiles, openFindIn, openHost, openLightbox, openOverlay, openPalette, openSettings, openSpawn, splitNext } from '../app/overlays.ts';
import { api } from '../lib/api.ts';
import { socketFor } from '../lib/deck.ts';
import { age, baseName, count, full, when } from '../lib/format.ts';
import * as L from '../lib/layout.ts';
import { toggleZen } from '../lib/nav.ts';
import { ORDER, isPhone, sessionOf, tabsOf, useDeck, type Where } from '../lib/store.ts';
import { Icon, StateIcon, type Glyph, type IconName } from '../ui/Icon.tsx';
import { thumbSrc } from '../viewer/src.ts';
import { isImage, keyOf } from '../viewer/view.ts';
import { Dialog, hasTouch } from './Dialog.tsx';
import { toFront } from '../front/front.ts';
import { group, runs, strong, type FindGroup, type FindItem } from './find.ts';
import { goFile, goSaid, goSession, goShell, goTarget } from './go.ts';
import { leave } from './leave.ts';
import { BY, Peek, usePeekRoom, type PeekAt } from './Peek.tsx';
import { lastIn, noteGone, useTalk, type TalkHit, type Within } from './talk.ts';

interface Found extends FindItem { lead: ReactNode; open: (where: Where) => void; hint?: string; peek?: PeekAt }

/** Sessions on screen, the focused one first. Find looks inside these. */
function openSessions(): { host: string; sid: string }[] {
  const s = useDeck.getState(), f = s.focused(), out = new Map<string, { host: string; sid: string }>();
  for (const l of [f, ...L.leaves(s.layout())]) if (l.content && 'sid' in l.content) out.set(`${l.content.host}/${l.content.sid}`, { host: l.content.host, sid: l.content.sid });
  return [...out.values()];
}

interface Feeds { agents: Map<string, AgentsFeed>; made: Map<string, MadeFeed> }
/** The first snapshot of each feed. Later changes wait for the next time Find opens, so the list holds still. */
function useFeeds(list: readonly { host: string; sid: string }[]): Feeds {
  const [f, set] = useState<Feeds>({ agents: new Map(), made: new Map() });
  useEffect(() => {
    const offs = list.flatMap(({ host, sid }) => {
      const sock = socketFor(host), key = `${host}/${sid}`;
      if (!sock) return [];
      return [
        sock.subscribe({ c: 'agents', sid }, m => { if (m.t === 'agents') set(o => (o.agents.has(key) ? o : { ...o, agents: new Map(o.agents).set(key, m.feed) })); }),
        sock.subscribe({ c: 'made', sid }, m => { if (m.t === 'made') set(o => (o.made.has(key) ? o : { ...o, made: new Map(o.made).set(key, m.feed) })); }),
      ];
    });
    return () => offs.forEach(x => x());
  }, [list]);
  return f;
}

interface Row { id: string; cls: string; body: ReactNode; open: (where: Where) => void; peek?: PeekAt; stale?: boolean /* of what was typed before, or something better may still come */ }
interface Section { key: string; head: ReactNode; rows: Row[] }
const keyOfIn = (w: Within): string => `${w.host}/${w.sid}`;
const FEW = 6; // conversations, before one asks for more
/** The session in the focused pane, which is what "this conversation" is. */
function focusedIn(): Within | undefined { const c = useDeck.getState().focused().content; return c && 'sid' in c ? { host: c.host, sid: c.sid } : undefined; }

export function FindDialog({ within, onClose }: { within?: Within; onClose: () => void }) {
  const [before] = useState(() => (within ? lastIn.get(keyOfIn(within)) : undefined));
  const [q, setQ] = useState(before?.q ?? '');
  const [sel, setSel] = useState(before?.at ?? '');
  const [all, setAll] = useState(false);
  const list = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null);
  const here = useMemo(focusedIn, []), around = useMemo(openSessions, []);
  const feeds = useFeeds(around);
  const files = useFileSearch(within ? '' : q, around);
  const still = useMemo(() => [...sessionItems(), ...feedItems(feeds, around), ...actionItems(onClose)], [feeds]);
  const items = useMemo(() => {
    const have = new Set(still.map(x => x.id));
    return [...still, ...files.map(f => fileItem(f.host, f.path, f.display)).filter(x => !have.has(x.id) && have.add(x.id))];
  }, [still, files]);
  const [host, setHost] = useState(''), [by, setBy] = useState<'' | 'you' | 'claude'>(before?.by ?? ''), [days, setDays] = useState(before?.days ?? ''), [steps, setSteps] = useState(before?.steps ?? false);
  const since = useMemo(() => (days === '' ? undefined : days === '0' ? new Date().setHours(0, 0, 0, 0) : Math.floor(Date.now() / 60_000) * 60_000 - Number(days) * 86_400_000), [days]);
  const narrowed = !!by || !!days || steps; // what is not a conversation has none of these
  const groups = useMemo(() => {
    if (within) return [];
    if (narrowed) return [];
    const g = group(q, host ? items.filter(x => x.id.startsWith(`s:${host}/`)) : items);
    // before anything is typed: where you were last, and what you can do
    return q.trim() ? g : g.filter(x => x.kind === 'session' || x.kind === 'action');
  }, [q, items, within, narrowed, host]);
  const talk = useTalk(q, within, { host: host || undefined, by: by || undefined, since, steps: steps || undefined });

  const sections = useMemo((): Section[] => {
    const named = (g: FindGroup<Found>, stale = false): Section => ({ key: g.kind, head: <div className="find-h">{g.label}</div>, rows: g.hits.map(h => ({ id: h.item.id, cls: `k-${h.item.kind}`, stale, open: h.item.open, peek: h.item.peek, body: <NamedRow item={h.item} at={h.at} /> })) });
    const said = (h: TalkHit): Section => {
      const go = (p: SearchPart) => (w: Where): void => {
        if (!h.listed) noteGone(h.host, h.sid, h.name);
        lastIn.set(keyOfIn(h), { q, at: partId(h, p), by, days, steps });
        goSaid(h.host, h.sid, p.id, { ts: p.ts, words: talk.terms, step: p.by === 'step' }, w);
      };
      const rest = h.count - h.parts.length, rows: Row[] = h.parts.map(p => ({ id: partId(h, p), cls: 'k-part', stale: !h.fresh, open: go(p), peek: { host: h.host, sid: h.sid, id: p.id }, body: <PartRow p={p} terms={talk.terms} /> }));
      if (!within && !h.parts.length) rows.push({ id: `n:${keyOfIn(h)}`, cls: 'k-more', stale: !h.fresh, peek: { host: h.host, sid: h.sid }, open: w => { if (!h.listed) noteGone(h.host, h.sid, h.name); goSession(h.host, h.sid, w); }, body: 'Open it where it ended' });
      if (within) { if (rest > 0) rows.push({ id: 'rest', cls: 'k-more', open: () => field.current?.focus(), body: `${rest.toLocaleString('en-US')} older ones are not shown. Type more to narrow it down` }); }
      else if (rest > 0) rows.push({ id: `m:${keyOfIn(h)}`, cls: 'k-more', open: () => { if (!h.listed) noteGone(h.host, h.sid, h.name); openFindIn(h.host, h.sid); field.current?.focus(); }, body: `${rest.toLocaleString('en-US')} more in this conversation` });
      return { key: `t:${keyOfIn(h)}`, head: within ? null : <TalkHead h={h} />, rows };
    };
    if (within) return talk.hits.map(said);
    const some = all ? talk.hits : talk.hits.slice(0, FEW), convos = some.map(said), more = talk.hits.length - some.length;
    if (more > 0) convos.push({ key: 'more', head: null, rows: [{ id: 'more', cls: 'k-more', open: () => { setAll(true); setSel(said(talk.hits[FEW]!).rows[0]?.id ?? ''); }, body: count(more, 'more conversation') }] });
    const first = groups.filter(g => strong(g, q)), weak = groups.filter(g => !strong(g, q));
    return [...first.map(g => named(g)), ...convos, ...weak.map(g => named(g, talk.busy))];
  }, [groups, talk, all, within, q, by, days, steps]);
  const flat = useMemo(() => sections.flatMap(x => x.rows), [sections]);
  const at = Math.max(0, flat.findIndex(r => r.id === sel)), cur = flat[at];

  const wait = useRef<{ beside: boolean } | null>(null); // Enter, before the answer was here
  const type = (v: string) => { wait.current = null; setQ(v); setSel(''); setAll(false); if (list.current) list.current.scrollTop = 0; };
  useEffect(() => { if (!sel && cur && !talk.busy) setSel(cur.id); }, [sel, cur?.id, talk.busy]); // until every server has answered the first one is, whatever it is
  useEffect(() => { if (within && q) field.current?.select(); }, []); // the last search of this conversation: gone on with, or typed over
  const was = useRef(within);
  const filters = `${host} ${by} ${days} ${steps}`, had = useRef(filters);
  useEffect(() => { if (had.current === filters) return; had.current = filters; wait.current = null; setSel(''); if (list.current) list.current.scrollTop = 0; }, [filters]);
  useEffect(() => { if (was.current === within) return; was.current = within; setSel(''); setAll(false); if (list.current) list.current.scrollTop = 0; }, [within]);
  const arrive = useRef(before?.at ?? ''); // where one was the last time
  useEffect(() => { if (!arrive.current || !flat.some(r => r.id === arrive.current)) return; arrive.current = ''; requestAnimationFrame(() => list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'center' })); }, [flat]);
  const choose = (i: number) => {
    wait.current = null;
    const r = flat[(i + flat.length) % flat.length];
    if (!r) return;
    setSel(r.id);
    requestAnimationFrame(() => list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }));
  };
  const run = (r: Row | undefined, beside: boolean) => { if (r) r.open(beside && !isPhone() ? 'beside' : 'focus'); };
  useEffect(() => {
    const w = wait.current, r = flat[0];
    if (!w) return;
    if (r && !r.stale) { wait.current = null; run(r, w.beside); } else if (!talk.busy) wait.current = null;
  }, [flat, talk.busy]);
  const keys = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || (e.target as HTMLElement).tagName === 'SELECT') return; // that has keys of its own
    const n = { ArrowDown: at + 1, ArrowUp: at - 1, PageDown: Math.min(flat.length - 1, at + 8), PageUp: Math.max(0, at - 8) }[e.key];
    if (n !== undefined) { e.preventDefault(); choose(n); return; }
    if (e.key === 'n' && e.ctrlKey) { e.preventDefault(); choose(at + 1); return; }
    if (e.key === 'p' && e.ctrlKey) { e.preventDefault(); choose(at - 1); return; }
    if (e.key === 'Enter' && !(e.target as HTMLElement).closest('button')) { e.preventDefault(); const beside = e.shiftKey || e.metaKey || e.ctrlKey; if (cur ? cur.stale : talk.busy) wait.current = { beside }; else run(cur, beside); }
  };
  const scope = (to: Within | undefined) => { if (to) openFindIn(to.host, to.sid); else openPalette(); if (!hasTouch() || document.activeElement === field.current) field.current?.focus(); };
  const room = usePeekRoom(), back = () => { if (!hasTouch()) field.current?.focus(); }, hosts = useDeck(s => s.hosts);
  const other = within && (!here || keyOfIn(here) !== keyOfIn(within)) ? within : undefined, inside = within ?? here;
  const nothing = within ? (talk.terms.length && !talk.busy ? `Nothing found in this conversation${narrowed ? ' with these filters' : ''}` : talk.busy ? 'Looking' : 'What you and Claude wrote in this conversation') : talk.busy ? 'Looking' : !q.trim() && narrowed ? 'What was said, or done' : `Nothing found${narrowed || host ? ' with these filters' : ''}`;
  const deaf = talk.missed.length > 0 && !talk.hits.length && !talk.busy && hosts.filter(h => within ? h.id === within.host : !host || h.id === host).every(h => talk.missed.includes(h.id)); // nobody looked
  const nameOf = (ids: readonly string[]): string => ids.map(h => hosts.find(x => x.id === h)?.name ?? h).join(', ');
  const label = within ? 'Find in this conversation' : 'Find a session, what was said, or an action';
  let n = -1;
  return (
    <Dialog label="Find" className={`find${room ? ' find-wide' : ''}`} onClose={onClose} touchFields onKeyDown={keys}>
      <div className="find-in">
        <Icon name="search" size={18} />
        <input ref={field} data-first type="text" inputMode="search" enterKeyHint="go" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} value={q} placeholder={label} aria-label={label}
          role="combobox" aria-expanded="true" aria-controls="find-list" aria-autocomplete="list" aria-activedescendant={cur ? optId(at) : undefined} onChange={e => type(e.target.value)} />
        <button type="button" className="ib find-x" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
      </div>
      <div className="find-s" role="group" aria-label="Where to look">
        {inside && <>
          <button type="button" aria-pressed={!!within} onMouseDown={e => e.preventDefault()} onClick={() => scope(inside)}>{other ? sessionOf(useDeck.getState(), other.host, other.sid)?.name ?? 'That conversation' : 'This conversation'}</button>
          <button type="button" aria-pressed={!within} onMouseDown={e => e.preventDefault()} onClick={() => scope(undefined)}>Everywhere</button>
        </>}
        {!within && hosts.length > 1 && <Pick label="Machine" value={host} onPick={v => { setHost(v); back(); }} options={[['', 'All machines'], ...hosts.map((h): [string, string] => [h.id, h.name])]} />}
        <Pick label="Who" value={by} onPick={v => { setBy(v as typeof by); if (v) setSteps(false); back(); }} options={[['', 'Anyone'], ['you', 'You'], ['claude', 'Claude']]} />
        <Pick label="When" value={days} onPick={v => { setDays(v); back(); }} options={[['', 'Any time'], ['0', 'Today'], ['7', 'Past week'], ['30', 'Past month'], ['90', 'Past 3 months']]} />
        <button type="button" aria-pressed={steps} title="Commands, files and what they printed as well" onMouseDown={e => e.preventDefault()} onClick={() => { setSteps(!steps); if (!steps) setBy(''); }}>Steps</button>
      </div>
      <div className="find-b">
      <div className={`find-list scroll${within ? ' find-one' : ''}`} id="find-list" role="listbox" aria-label="Results" ref={list}>
        {sections.map(x => (
          <div key={x.key} role="group">
            {x.head}
            {x.rows.map(r => {
              const i = ++n;
              return (
                <div key={r.id} id={optId(i)} role="option" aria-selected={i === at} className={`find-r ${r.cls}${i === at ? ' on' : ''}`}
                  onPointerMove={() => { if (r.id !== cur?.id) setSel(r.id); }} onMouseDown={e => e.preventDefault()} onClick={(e: MouseEvent) => run(r, e.shiftKey || e.metaKey || e.ctrlKey)}>{r.body}</div>
              );
            })}
          </div>
        ))}
        {flat.length === 0 && !deaf && <p className="find-none" role="status">{nothing}</p>}
        {!within && talk.total > talk.hits.length && (all || talk.hits.length <= FEW) && <p className="find-w">{count(talk.total - talk.hits.length, 'more conversation')} not shown. Type more to narrow it down</p>}
        {talk.reading > 0 && <p className="find-w" role="status">Still reading {count(talk.reading, 'conversation')}</p>}
        {talk.left !== undefined && <p className="find-w">What is older than {full(talk.left)} is not searched here: there is too much of it</p>}
        {talk.old.length > 0 && <p className="find-w">{nameOf(talk.old)} can’t search conversations yet</p>}
        {talk.missed.length > 0 && <p className={deaf && !flat.length ? 'find-none' : 'find-w'} role="status">What was said on {nameOf(talk.missed)} was not searched: it can’t be reached</p>}
      </div>
      {room && <Peek at={cur?.peek} terms={talk.terms} />}
      </div>
      <div className="find-f" aria-hidden="true"><span><kbd>↑</kbd> <kbd>↓</kbd> Move</span><span><kbd>Enter</kbd> Open</span><span><kbd>Shift+Enter</kbd> Open beside</span>{within ? <span><kbd>{MOD}K</kbd> Everywhere</span> : here ? <span><kbd>{MOD}F</kbd> This conversation</span> : null}</div>
    </Dialog>
  );
}
const MOD = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl+';
/** One of a few, as the system's own menu. */
function Pick({ label, value, options, onPick }: { label: string; value: string; options: readonly [string, string][]; onPick: (v: string) => void }) {
  return <label className={`find-p${value ? ' on' : ''}`}><span>{value ? options.find(([v]) => v === value)?.[1] ?? label : label}</span><Icon name="down" size={12} /><select aria-label={label} value={value} onChange={e => onPick(e.target.value)}>{options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></label>;
}
const partId = (h: TalkHit, p: SearchPart): string => `p:${h.host}/${h.sid}/${p.by}/${p.id}`;

function NamedRow({ item: x, at }: { item: Found; at: number[] }) {
  return (
    <>
      <span className="find-i">{x.lead}</span>
      <span className="find-n ellipsis">{runs(x.name, at).map((r, k) => (r.on ? <b key={k}>{r.t}</b> : <span key={k}>{r.t}</span>))}</span>
      {x.note && <small className="ellipsis">{x.note}</small>}
      {x.hint && <kbd>{x.hint}</kbd>}
    </>
  );
}
function PartRow({ p, terms }: { p: SearchPart; terms: readonly string[] }) {
  return <><span className="find-by">{BY[p.by]}</span><span className="find-tx">{found(p.text, terms).map((r, k) => (r.on ? <b key={k}>{r.t}</b> : <span key={k}>{r.t}</span>))}</span><small className="num" title={full(p.ts)}>{when(p.ts)}</small></>;
}
/** Not one of the choices: a click on it opens the session where it was left. */
function TalkHead({ h }: { h: TalkHit }) {
  const s = useDeck.getState(), x = sessionOf(s, h.host, h.sid), host = s.hosts.length > 1 ? s.hosts.find(y => y.id === h.host)?.name : undefined;
  return (
    <button type="button" className="find-t" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={e => { if (!h.listed) noteGone(h.host, h.sid, h.name); goSession(h.host, h.sid, (e.shiftKey || e.metaKey || e.ctrlKey) && !isPhone() ? 'beside' : 'focus'); }}>
      <span className="find-i">{x ? <StateIcon state={x.state} /> : <Icon name="archive" size={15} />}</span><b className="ellipsis">{x?.name ?? h.name}</b>
      <small className="ellipsis">{[host, !h.listed ? 'removed' : h.archived ? 'archived' : '', age(h.updatedAt, Date.now())].filter(Boolean).join('  ')}</small>
    </button>
  );
}
const optId = (i: number): string => `find-o${i}`;

/* ------------------------------------------------------------ the things */

function sessionItems(): Found[] {
  const s = useDeck.getState(), many = s.hosts.length > 1, now = Date.now(), here = s.focused().content, hereSid = here && 'sid' in here ? here.sid : '';
  return s.hosts.flatMap(h => h.sessions.map(x => ({ h, x })))
    .sort((a, b) => Number(a.x.sid === hereSid) - Number(b.x.sid === hereSid) || ORDER[a.x.state] - ORDER[b.x.state] || b.x.updatedAt - a.x.updatedAt)
    .map(({ h, x }): Found => ({
      id: `s:${x.host}/${x.sid}`, kind: 'session', name: x.name, note: [many ? h.name : '', age(x.updatedAt, now)].filter(Boolean).join('  '),
      also: `${x.claudeName ?? ''} ${x.cwdDisplay} ${x.branch ?? ''} ${x.line} ${x.model?.label ?? ''} ${x.sid.slice(0, 8)}`,
      boost: (x.state === 'needs' ? 12 : x.state === 'working' ? 9 : x.state === 'idle' ? 5 : 0) + (x.pinnedAt !== undefined ? 4 : 0),
      lead: <StateIcon state={x.state} />, open: w => goSession(x.host, x.sid, w), peek: { host: x.host, sid: x.sid },
    }));
}

const AGENT_GLYPH: Record<string, Glyph> = { queued: 'queued', running: 'running', done: 'ok', failed: 'error', stopped: 'interrupted' };
const MAX_IMAGES = 400;
function feedItems(f: Feeds, around: readonly { host: string; sid: string }[]): Found[] {
  const s = useDeck.getState(), out: Found[] = [];
  for (const { host, sid } of around) {
    const key = `${host}/${sid}`, of = sessionOf(s, host, sid)?.name ?? '', agents = f.agents.get(key), made = f.made.get(key);
    for (const a of agents?.agents ?? []) {
      out.push({ id: `a:${key}/${a.id}`, kind: 'agent', name: a.label, note: of, also: `${a.phase ?? ''} ${a.line} ${a.type ?? ''}`, boost: a.status === 'failed' ? 8 : a.status === 'running' ? 6 : 0,
        lead: <StateIcon state={AGENT_GLYPH[a.status] ?? 'idle'} />, open: w => goTarget(host, sid, { k: 'agent', agentId: a.id }, w === 'beside' ? 'pane' : 'inspect') });
    }
    for (const w of agents?.workflows ?? []) {
      out.push({ id: `w:${key}/${w.id}`, kind: 'agent', name: w.name, note: of, also: `workflow ${w.summary ?? ''}`, boost: w.status === 'running' ? 7 : 0,
        lead: <StateIcon state={w.status === 'done' ? 'ok' : w.status === 'running' ? 'running' : w.status === 'failed' ? 'error' : 'interrupted'} />, open: x => goTarget(host, sid, { k: 'workflow', workflowId: w.id }, x === 'beside' ? 'pane' : 'inspect') });
    }
    for (const t of made?.files ?? []) if (!t.media) out.push(fileItem(host, t.path, t.display, 8));
    const images = (made?.media ?? []).filter(isImage), last = images.slice(-MAX_IMAGES);
    for (let i = last.length - 1; i >= 0; i--) out.push(imageItem(host, last[i]!, images, of));
  }
  const seen = new Set<string>();
  return out.filter(x => !seen.has(x.id) && seen.add(x.id));
}
function imageItem(host: string, m: MediaRef, all: MediaRef[], of: string): Found {
  return {
    id: `i:${host}/${keyOf(m)}`, kind: 'image', name: m.name, note: of, also: m.path ?? '', lead: <img src={thumbSrc(host, m, 96)} alt="" loading="lazy" decoding="async" />,
    peek: { host, media: m }, open: w => { if (w === 'beside' && m.path) goFile(host, m.path, 'beside'); else openLightbox(host, all, all.indexOf(m)); },
  };
}
function fileItem(host: string, path: string, display: string, boost = 0): Found {
  const dir = display.includes('/') ? display.slice(0, display.lastIndexOf('/')) : '', hosts = useDeck.getState().hosts;
  return { id: `f:${host}:${path}`, kind: 'file', name: baseName(path), note: [hosts.length > 1 ? hosts.find(h => h.id === host)?.name : '', dir].filter(Boolean).join('  '), also: path, boost, lead: <Icon name="file" size={15} />, open: w => goFile(host, path, w) };
}

function actionItems(onClose: () => void): Found[] {
  const s = useDeck.getState(), place = focusedPlace(), out: Found[] = [];
  const add = (id: string, name: string, icon: IconName, run: () => void, o: { also?: string; hint?: string; note?: string } = {}) =>
    out.push({ id: `x:${id}`, kind: 'action', name, lead: <Icon name={icon} size={15} />, open: run, ...o });
  const then = (fn: () => void) => () => leave(fn);
  add('new', 'New session', 'plus', () => openSpawn(), { also: 'start spawn create', hint: 'Shift+N' });
  if (place) {
    add('shell', 'Shell here', 'shell', () => goShell(place.host, place.cwd), { also: 'terminal bash zsh command', hint: 'Ctrl+`' });
    add('files', 'Files', 'folder', openFiles, { also: 'browse folder open', hint: 'f' });
  }
  add('downloads', 'Downloads', 'save', openDownloads, { also: 'files pictures sent download save' });
  if (!isPhone()) add('split', 'Split', 'split', then(splitNext), { also: 'pane beside' });
  add('host', 'Host', 'host', () => openHost(place?.host), { also: 'cpu memory disk load machine' });
  const dark = document.documentElement.dataset.theme === 'dark';
  add('theme', dark ? 'Use light theme' : 'Use dark theme', dark ? 'sun' : 'moon', () => { useDeck.setState({ theme: dark ? 'light' : 'dark' }); onClose(); }, { also: 'color mode' });
  add('side', s.sideOpen ? 'Hide sidebar' : 'Show sidebar', 'side', () => { useDeck.setState({ sideOpen: !s.sideOpen }); onClose(); }, { hint: '[' });
  if (!isPhone() && (s.zen || s.focused().content)) add('zen', s.zen ? 'Show everything' : 'Only the pane in focus', s.zen ? 'unzoom' : 'zoom', () => leave(toggleZen), { also: 'focus mode zen full screen fullscreen maximize expand fill', hint: 'z' });
  if (!isPhone()) for (const [v, name] of [['auto', 'automatic'], ['compact', 'compact'], ['roomy', 'roomy']] as const) if (v !== s.prefs.rows) add(`rows-${v}`, `Rows around a conversation: ${name}`, 'sliders', () => { s.setPrefs({ rows: v }); onClose(); }, { also: 'footer header message box status height space density layout' });
  add('front', 'Front page', 'bolt', then(toFront), { also: 'ask home what do you want to do quick small task', hint: 'q' });
  add('settings', 'Settings', 'sliders', () => openSettings(), { also: 'preferences options text size font scale zoom notifications', hint: ',' });
  if (s.hub) { add('add-server', 'Add a server', 'host', openAdd, { also: 'machine join hub code' }); add('settings-hub', 'Settings for the hub', 'sliders', () => openSettings('hub'), { also: 'servers remove version sign out' }); }
  for (const h of s.hosts) add(`settings-${h.id}`, `Settings for ${h.name}`, 'sliders', () => openSettings(`host:${h.id}`), { also: 'server update storage token restart shell' });
  add('keys', 'Keys', 'bolt', () => openOverlay({ k: 'keys' }), { also: 'keyboard shortcuts help', hint: '?' });
  if (tabsOf(s).length > 1) for (const h of s.hosts) add(`tab-${h.id}`, `Go to ${h.name}`, 'host', then(() => useDeck.getState().setTab(h.id)), { also: 'host tab', note: isOnline(h) ? undefined : 'Offline' });
  return out;
}

/* ------------------------------------------------------------- file names */

interface FileHit { host: string; path: string; display: string }
const NO_FILES: FileHit[] = [];
function useFileSearch(q: string, around: readonly { host: string; sid: string }[]): FileHit[] {
  const roots = useMemo(() => {
    const s = useDeck.getState(), out = new Map<string, { host: string; cwd: string }>(), f = focusedPlace();
    const add = (host: string, cwd: string) => { const h = s.hosts.find(x => x.id === host); if (h && isOnline(h) && cwd.startsWith('/') && out.size < 3) out.set(`${host}:${cwd}`, { host, cwd }); };
    if (f) add(f.host, f.cwd);
    for (const a of around) { const x = sessionOf(s, a.host, a.sid); if (x) add(a.host, x.cwd); }
    return [...out.values()];
  }, [around]);
  const [hits, set] = useState<{ q: string; list: FileHit[] }>({ q: '', list: NO_FILES });
  const want = q.trim();
  useEffect(() => {
    if (want.length < 2 || !roots.length) return;
    const ac = new AbortController();
    const t = setTimeout(() => {
      void Promise.all(roots.map(r => api.find(r.host, r.cwd, want, ac.signal).then(l => l.slice(0, 30).map(x => ({ host: r.host, ...x })), () => [] as FileHit[])))
        .then(all => { if (!ac.signal.aborted) set({ q: want, list: all.flat() }); });
    }, 110);
    return () => { clearTimeout(t); ac.abort(); };
  }, [want, roots]);
  return want.length >= 2 && hits.q ? hits.list : NO_FILES; // while the next answer is on its way the last one is filtered by what is typed
}
