import { Fragment, useEffect, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { api } from '../lib/api.ts';
import { toggleZen } from '../lib/nav.ts';
import { hasTouch } from '../dialogs/Dialog.tsx';
import { fork } from '../dialogs/fork.ts';
import { download, goOnNew } from '../dialogs/handover.ts';
import { askRestart, updateFor } from '../dialogs/restart.ts';
import { remoteOff, remoteOn } from '../chat/remote.ts';
import { canMove, openMove } from '../move/move.ts';
import { dragHandle, justDragged, stage, useDrag, useSwipe } from '../lib/drag.ts';
import { age, full, gb, gpuText, pct, time, when } from '../lib/format.ts';
import * as L from '../lib/layout.ts';
import { unit } from '../lib/prefs.ts';
import { useCoarse } from '../lib/viewport.ts';
import { archivedFor, hostOf, isArchived, isAway, isPhone, isPinned, isUnread, listedFor, pinnedFor, setArchived, setPinned, STATE_NAME, useDeck, type HostEntry, type Listed } from '../lib/store.ts';
import { closeMenu, openMenu, openMenuFor, type MenuItem } from '../ui/Menu.tsx';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { RenameField, startRename, useRenaming, useShownName } from '../ui/Rename.tsx';
import { useWatchLimits } from '../usage/limits.ts';
import { UsageRow } from '../usage/UsageRow.tsx';
import { openFiles, openFindIn, openHost, openPalette, openShell, openSpawn } from './overlays.ts';

const GROUPS: [keyof Listed, string][] = [['needs', 'Needs you'], ['active', 'Active'], ['earlier', 'Earlier']];
const EARLIER = 8; // shown before the rest is asked for

export function Sidebar({ width }: { width: number | undefined }) {
  const s = useDeck(), { sideW } = s, tab = s.tab === 'front' ? 'all' : s.tab, phone = width === undefined, compact = useCoarse() || phone;
  const [now, setNow] = useState(Date.now());
  const listed = useMemo(() => listedFor(s, tab, now), [s.hosts, tab, now]), pinned = useMemo(() => pinnedFor(s, tab), [s.hosts, tab]), none = !pinned.length && GROUPS.every(([k]) => !listed[k].length);
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') setNow(Date.now()); }, t = setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick); };
  }, []);
  const [showAll, setShowAll] = useState(false), [away, setAway] = useState(false);
  const archived = useMemo(() => archivedFor(s, tab), [s.hosts, tab]);
  const archive = archived.length > 0 && <button className="archb" onClick={() => setAway(true)}><Icon name="archive" size={15} /><span>Archived</span><span className="num">{archived.length}</span></button>;
  const many = tab === 'all' && s.hosts.length > 1;
  useWatchLimits();
  const here = s.hosts.filter(h => tab === 'all' || h.id === tab), loading = here.every(h => !h.loaded) && here.some(h => !isAway(h)), lost = here.filter(h => !h.loaded && isAway(h));

  return (
    <aside id="side" aria-label="Sessions" className={compact ? 'compact' : undefined} style={{ width }}>
      <NewVersion />
      {!compact && <div className="sh"><button className="new" onClick={() => openSpawn()}><Icon name="plus" />New session</button></div>}
      {away ? <Archived rows={archived} now={now} showHost={many} onBack={() => setAway(false)} /> : <div className="list scroll">
        {loading && <div className="side-note">Loading sessions</div>}
        {none && lost.map(h => <div className="side-note" key={h.id}>{awayText(h)}</div>)}
        {!loading && none && lost.length < here.length && <div className="side-note">No sessions here yet. Start one above.</div>}
        {pinned.length > 0 && (
          <section data-pinned>
            <h3 className="grp"><span>Pinned</span><span className="num">{pinned.length}</span></h3>
            {pinned.map(x => <Row key={`${x.host}/${x.sid}`} s={x} now={now} showHost={many} />)}
          </section>
        )}
        {GROUPS.map(([k, name]) => {
          const all = listed[k], rows = k === 'earlier' && !showAll ? all.slice(0, EARLIER) : all, old = all.slice(rows.length);
          if (!all.length) return null;
          return (
            <section key={k}>
              <h3 className={`grp ${k === 'needs' ? 'needs' : ''}`}><span>{name}</span><span className="num">{all.length}</span></h3>
              {rows.map(x => <Row key={`${x.host}/${x.sid}`} s={x} now={now} showHost={many} />)}
              {old.length > 0 && <button className="more" onClick={() => setShowAll(true)}>Show {old.length} older</button>}
            </section>
          );
        })}
        {compact && archive}
      </div>}
      {!compact && !away && archive}
      {compact ? <HostStrip hosts={here} /> : <><HostCard hosts={here} /><UsageRow /></>}
      {compact && !phone && <div className="sh"><button className="new" onClick={() => openSpawn()}><Icon name="plus" />New session</button></div>}
      <div className="side-edge" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" tabIndex={0} aria-valuenow={sideW} aria-valuemin={200} aria-valuemax={480}
        onPointerDown={dragHandle(x => { const w = Math.round((x - (document.getElementById('side')?.getBoundingClientRect().left ?? 0)) / unit()); if (w < 150) useDeck.setState({ sideOpen: false, sideW: 288 }); else useDeck.setState({ sideW: Math.min(480, Math.max(200, w)), sideOpen: true }); })}
        onDoubleClick={() => useDeck.setState({ sideW: 288 })}
        onKeyDown={e => { const d = e.key === 'ArrowLeft' ? -24 : e.key === 'ArrowRight' ? 24 : 0; if (d) { e.preventDefault(); useDeck.setState({ sideW: Math.min(480, Math.max(200, sideW + d)) }); } }} />
    </aside>
  );
}

/** A newer page than this one is there. Where the list is put away, its button has a dot; only what cannot wait floats (App.tsx). */
function NewVersion() {
  const n = useDeck(s => s.notices.find(x => x.id === 'refresh')), dismiss = useDeck(s => s.dismiss);
  if (!n) return null;
  return (
    <div className={`upd ${n.tone}`} role="status">
      <span>{n.text}</span>
      {n.action && <button type="button" className="btn" onClick={n.action.run}>{n.action.label}</button>}
      <button type="button" className="ib" aria-label="Dismiss" title="Dismiss" onClick={() => dismiss(n.id)}><Icon name="x" size={14} /></button>
    </div>
  );
}

/** What was put away. Reading one leaves it here; writing to it brings it back. */
function Archived({ rows, now, showHost, onBack }: { rows: SessionSummary[]; now: number; showHost: boolean; onBack: () => void }) {
  const [q, setQ] = useState(''), words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = rows.filter(s => { const t = `${s.name} ${s.cwdDisplay} ${s.line}`.toLowerCase(); return words.every(w => t.includes(w)); });
  return (
    <>
      <div className="archh"><button className="ib" onClick={onBack} aria-label="Back to the sessions" title="Back to the sessions"><Icon name="back" size={16} /></button><b>Archived</b><span className="num">{rows.length}</span></div>
      <input className="txt archq" type="search" enterKeyHint="search" value={q} placeholder="Search the archive" aria-label="Search the archive" onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); if (q) setQ(''); else onBack(); } }} />
      <div className="list scroll">
        {!rows.length && <div className="side-note">Nothing is archived. {hasTouch() ? 'Swipe a session to the left to put it here.' : 'Right-click a session to put it here.'}</div>}
        {rows.length > 0 && !hits.length && <div className="side-note">No archived session matches.</div>}
        {hits.map(x => <Row key={`${x.host}/${x.sid}`} s={x} now={now} showHost={showHost} />)}
      </div>
    </>
  );
}

function Row({ s, now, showHost }: { s: SessionSummary; now: number; showHost: boolean }) {
  const deck = useDeck();
  const content = useMemo(() => ({ type: 'chat' as const, host: s.host, sid: s.sid }), [s.host, s.sid]);
  const at = L.leaves(deck.layout()).find(l => l.content && (l.content.type === 'chat' || l.content.type === 'term') && l.content.sid === s.sid);
  const isFocus = at?.id === deck.focused().id;
  const shown = !!at && !(deck.view === 'list' && isPhone()) && (isFocus || !!stage.geo?.panes.has(at.id));
  const unseen = !shown && isUnread(deck, s, now);
  const name = useShownName(s.host, s.sid, s.name), renaming = useRenaming(s.host, s.sid, 'side'), put = isArchived(s), pin = isPinned(s);
  const menu = (x: number, y: number) => openMenu(x, y, rowItems(s), name);
  const h = deck.hosts.find(x => x.id === s.host), off = !!h && isAway(h), hostName = h?.name ?? s.host;
  const drag = useDrag({ kind: 'session', content, label: s.name, onHold: menu, offHold: closeMenu, list: put ? undefined : { pinned: pin, set: on => void setPinned(s, on) } });
  const swipe = useSwipe(() => void setArchived(s, !put));
  const down = (e: PointerEvent<HTMLElement>) => { drag.onPointerDown(e); swipe(e); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); deck.open(content, e.shiftKey ? 'beside' : 'focus'); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const all = [...document.querySelectorAll<HTMLElement>('#side .row')], i = all.indexOf(e.currentTarget as HTMLElement); all[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus(); }
  };
  return (
    <div className={`row ${at ? 'open' : ''} ${isFocus ? 'focus' : ''} ${off ? 'off' : ''} ${put ? 'put' : ''}`} role="button" tabIndex={0} onPointerDown={down} title={`${s.cwdDisplay}\nUpdated ${full(s.updatedAt)}`}
      onClick={e => { if (!justDragged()) deck.open(content, e.metaKey || e.ctrlKey || e.shiftKey ? 'beside' : 'focus'); }}
      onContextMenu={e => { e.preventDefault(); if (!deck.drag) menu(e.clientX, e.clientY); /* a finger that holds drags it, or opens the menu when it lets go */ }} onKeyDown={onKey}>
      <StateIcon state={s.state} title={off ? `${STATE_NAME[s.state]} when last seen` : undefined} />
      {renaming ? <RenameField host={s.host} sid={s.sid} name={name} /> : <span className={`nm ellipsis ${unseen ? 'unseen' : ''}`}>{name}</span>}
      <span className="ag num">{age(s.updatedAt, now)}</span>
      <span className="ln ellipsis">{s.line}</span>
      <span className="mt">
        {(showHost || off) && <span>{!off ? hostName : showHost ? `${hostName}, offline` : 'Offline'}</span>}
        {s.model && <span>{s.model.label}</span>}
        {s.agents.failed > 0 && (s.state === 'working' || s.state === 'needs') && <span className="bad">{s.agents.failed} failed</span>}
        {s.agents.running > 0 && <span>{s.agents.running} {s.agents.running === 1 ? 'agent' : 'agents'}</span>}
        {s.kind === 'interactive' && <span>in a terminal</span>}
      </span>
      {put ? <button className="side2" aria-label={`Bring ${name} back`} title="Bring back" onClick={e => { e.stopPropagation(); void setArchived(s, false); }}><Icon name="unarchive" size={15} /></button>
        : <button className="side2" aria-label={`Open ${name} beside`} title="Open beside" onClick={e => { e.stopPropagation(); deck.open(content, 'beside'); }}><Icon name="split" size={15} /></button>}
      {!put && <button className={`side2 pin${pin ? ' on' : ''}`} aria-label={pin ? `Unpin ${name}` : `Pin ${name}`} aria-pressed={pin} title={pin ? 'Unpin' : 'Pin to the top'} onClick={e => { e.stopPropagation(); void setPinned(s, !pin); }}><Icon name="pin" size={15} /></button>}
      <button className="rowm" aria-label={`More for ${name}`} aria-haspopup="menu" onClick={e => { e.stopPropagation(); if (!justDragged()) openMenuFor(e.currentTarget, rowItems(s), name); }}><Icon name="dots" size={18} /></button>
      <span className="rowu" aria-hidden="true"><Icon name={put ? 'unarchive' : 'archive'} size={18} /><span>{put ? 'Bring back' : 'Archive'}</span></span>
    </div>
  );
}

/** Of a row, or of the pane `leaf` that shows it. */
export function rowItems(s: SessionSummary, leaf?: string): MenuItem[] {
  const d = useDeck.getState(), c = { type: 'chat' as const, host: s.host, sid: s.sid };
  const to = updateFor(s, hostOf(d, s.host)), update: MenuItem[] = to ? [{ label: 'Restart to update Claude', hint: to, run: () => askRestart(s, to) }] : [];
  if (remoteOff(d, s) === 'here') update.push({ label: 'Turn on Remote Control', run: () => void remoteOn(s) });
  const items: MenuItem[] = leaf ? [...update, { label: 'Find in this conversation', run: () => openFindIn(s.host, s.sid) }, { label: 'Find', run: openPalette }, { label: 'Files', run: openFiles }, { label: 'Shell here', run: () => openShell() }, ...(isPhone() ? [] : [{ label: d.zen ? 'Show everything' : 'Only this pane', hint: 'z', run: toggleZen }]), { divider: true, label: '' }] : [{ label: 'Open here', run: () => d.open(c, 'focus') }];
  if (!leaf && !isPhone()) items.push({ label: 'Open beside', run: () => d.open(c, 'beside') }, { label: 'Open below', run: () => d.open(c, 'below') });
  if (!leaf && s.kind === 'background') items.push({ label: 'Open raw terminal', run: () => d.open({ type: 'term', host: s.host, sid: s.sid }, 'focus') });
  items.push(isPinned(s) ? { label: 'Unpin', run: () => void setPinned(s, false) } : { label: 'Pin to the top', run: () => void setPinned(s, true) });
  items.push({ label: 'Rename', run: () => startRename(s.host, s.sid, leaf ?? 'side') });
  items.push({ label: 'Copy session ID', run: () => void navigator.clipboard?.writeText(s.sid) });
  items.push({ divider: true, label: '' }, { label: 'Fork', run: () => void fork(s.host, s.sid) }, ...(canMove(s.host) ? [{ label: 'Move to another machine', run: () => openMove(s.host, s.sid) }] : []), { label: 'Go on in a new session', run: () => void goOnNew(s) }, { label: 'Export as JSONL', run: () => download(s, 'jsonl') }, { label: 'Export as Markdown', run: () => download(s, 'md') });
  const act = (a: 'stop' | 'remove', fail: string) => () => void api.act(s.host, s.sid, a).then(r => { if (!r.ok) d.notify({ tone: 'bad', text: r.message ?? fail }); }, e => d.notify({ tone: 'bad', text: (e as Error).message }));
  items.push({ divider: true, label: '' });
  const hint = leaf ? 'x' : hasTouch() ? 'or swipe left' : undefined;
  items.push(isArchived(s) ? { label: 'Bring back', hint, run: () => void setArchived(s, false) } : { label: 'Archive', hint, run: () => void setArchived(s, true) });
  if (s.kind === 'background') {
    if (!leaf) items.push(...update);
    if (s.pid) items.push({ label: 'Stop session', run: act('stop', 'Couldn’t stop it') });
    items.push({ label: 'Remove', danger: true, run: () => openMenu(innerWidth / 2, innerHeight / 3, [{ label: `Remove ${s.name} from the list? Its conversation is kept.`, disabled: true }, { label: 'Confirm remove', danger: true, run: act('remove', 'Couldn’t remove it') }, { label: 'Cancel' }]) });
  }
  return items;
}

const online = (h: HostEntry): boolean => (h.gone === undefined ? h.link.state === 'open' && h.info?.status !== 'offline' : !h.gone);
const loads = (h: HostEntry): [string, number][] | null => {
  const i = h.info, g = i?.gpus?.[0];
  return online(h) && i?.mem && i.disk ? [['CPU', i.cpuPct ?? 0], ['RAM', (i.mem.used / i.mem.total) * 100], ['Disk', (i.disk.used / i.disk.total) * 100], ...(g?.pct === undefined ? [] : [['GPU', Math.max(...i.gpus!.map(x => x.pct ?? 0))] as [string, number]])] : null;
};
/** The fourth where any of them has a GPU: each has its place, also where there is none. */
const COLS = ['CPU', 'RAM', 'Disk', 'GPU'];
const cols = (hosts: HostEntry[]): string[] => COLS.slice(0, Math.max(3, ...hosts.map(h => loads(h)?.length ?? 0)));
const loadText = (hosts: HostEntry[]): string => `Machines. ${hosts.map(h => `${h.name}: ${loads(h)?.map(([l, v]) => `${l} ${pct(v)}`).join(', ') ?? offlineText(h)}`).join('. ')}`;

/** Under a thumb: one line, a few small bars for each machine, and the week. */
function HostStrip({ hosts }: { hosts: HostEntry[] }) {
  return (
    <div className="strip">
      <button className={`strip-h${cols(hosts).length > 3 ? ' four' : ''}`} onClick={() => openHost(hosts.length === 1 ? hosts[0]!.id : undefined)} aria-label={loadText(hosts)}>
        {hosts.map(h => {
          const l = loads(h);
          return <span key={h.id} className={l ? undefined : 'off'}><span className="ellipsis">{h.name}</span>{l && <span className="bars">{l.map(([n, v]) => <i key={n}><b className={v > 85 && n !== 'GPU' ? 'hot' : ''} style={{ height: `${Math.max(8, Math.min(100, v))}%` }} /></i>)}</span>}</span>;
        })}
      </button>
      <UsageRow />
    </div>
  );
}

function HostCard({ hosts }: { hosts: HostEntry[] }) {
  if (!hosts.length) return null;
  if (hosts.length > 1) {
    const heads = cols(hosts);
    return (
      <button className={`hostcard many${heads.length > 3 ? ' four' : ''}`} onClick={() => openHost()} aria-label={loadText(hosts)}>
        {hosts.some(loads) && <div className="hrow hh"><span />{heads.map(l => <span key={l}>{l}</span>)}</div>}
        {hosts.map(h => { const of = loads(h); return of ? (
          <div className="hrow num" key={h.id}><strong className="ellipsis">{h.name}</strong>
            {heads.map(l => { const v = of.find(x => x[0] === l)?.[1]; return <span className="m" key={l} title={v === undefined ? undefined : l === 'GPU' ? gpuText(h.info!.gpus!) : `${l} ${pct(v)}`}>{v !== undefined && <><b>{pct(v).slice(0, -1)}<span className="pc">%</span></b><Bar v={v} calm={l === 'GPU'} /></>}</span>; })}
          </div>
        ) : <div className="hrow off" key={h.id}><strong className="ellipsis">{h.name}</strong><span>{offlineText(h)}</span></div>; })}
      </button>
    );
  }
  const h = hosts[0]!, i = h.info;
  if (!online(h) || !i?.mem || !i.disk) return <div className="hostcard"><div className="hl">{h.name}<span>{offlineText(h)}</span></div></div>;
  const mem = (i.mem.used / i.mem.total) * 100, disk = (i.disk.used / i.disk.total) * 100;
  return (
    <button className="hostcard" onClick={() => openHost(h.id)} aria-label={`Details for ${h.name}`}>
      <Meter l="CPU" v={i.cpuPct ?? 0} t={`${pct(i.cpuPct ?? 0)} of ${i.cores ?? '?'}`} />
      <Meter l="RAM" v={mem} t={`${gb(i.mem.used, true)} / ${gb(i.mem.total, true)} GB`} />
      <Meter l="Disk" v={disk} t={`${gb(i.disk.used)} / ${gb(i.disk.total)} GB`} />
      {i.gpus?.map((g, n) => { const of = i.gpus!.length > 1 ? ` ${n + 1}` : ''; return <Fragment key={n}>{g.pct !== undefined && <Meter l={`GPU${of}`} v={g.pct} t={pct(g.pct)} calm title={gpuText([g])} />}{g.mem && <Meter l={`VRAM${of}`} v={(g.mem.used / g.mem.total) * 100} t={`${gb(g.mem.used, true)} / ${gb(g.mem.total, true)} GB`} />}</Fragment>; })}
    </button>
  );
}
const offlineText = (h: HostEntry): string => (h.link.state === 'connecting' || (!h.loaded && h.link.state !== 'retrying') ? 'Connecting' : h.info?.lastSeen ? `Offline since ${time(h.info.lastSeen)}` : 'Offline');
const awayText = (h: HostEntry): string => (h.info?.status === 'unauthorized' ? `Sign-in to ${h.name} failed.` : h.info?.lastSeen ? `${h.name} is offline since ${when(h.info.lastSeen)}.` : `${h.name} is offline.`);
/** `calm`: high is what it is for, so it is no warning. */
const Bar = ({ v, calm }: { v: number; calm?: boolean }) => <span className="bar"><i className={v > 85 && !calm ? 'hot' : ''} style={{ width: `${Math.min(100, v)}%` }} /></span>;
const Meter = ({ l, v, t, calm, title }: { l: string; v: number; t: string; calm?: boolean; title?: string }) => <div className="meter num" title={title}><span>{l}</span><Bar v={v} calm={calm} /><b>{t}</b></div>;
