import { useEffect, useState, type CSSProperties } from 'react';
import { NoServers } from '../hub/NoServers.tsx';
import { installHub } from '../lib/hub.ts';
import { useDeck } from '../lib/store.ts';
import { installKbd } from '../lib/kbd.ts';
import { installKeys } from '../lib/keys.ts';
import { installInspectorHistory } from '../lib/inspect.ts';
import { installNav } from '../lib/nav.ts';
import { useBack } from '../lib/back.ts';
import { installFolding } from '../lib/folding.ts';
import { runLaunch } from '../lib/pwa.ts';
import { installTheme } from '../lib/theme.ts';
import { installTouch, touchFirst } from '../lib/touch.ts';
import { installViewport } from '../lib/viewport.ts';
import { installNotify } from '../settings/notify.ts';
import { Boundary, part, warmUp } from '../ui/Boundary.tsx';
import { useSheet } from '../terminal/shells.ts';
import { MenuHost } from '../ui/Menu.tsx';
import { Icon } from '../ui/Icon.tsx';
import { Login } from './Login.tsx';
import { PaneArea } from './PaneArea.tsx';
import { Sidebar } from './Sidebar.tsx';
import { TopBar } from './TopBar.tsx';
import { closeDrawer, useSide } from './side.ts';
import { resumeMoves } from '../move/move.ts';
import { installFront } from '../front/front.ts';
import { closeOverlay, useOverlay } from './overlays.ts';

const Overlays = part(() => import('./OverlayHost.tsx'), m => m.default, { place: 'over', onClose: closeOverlay });
const Front = part(() => import('../front/Front.tsx'), m => m.Front, { place: 'panes', wait: <section id="front" aria-label="Front page" /> });
const ShellSheet = part(() => import('../terminal/ShellSheet.tsx'), m => m.ShellSheet, { place: 'quiet' });

export function App() {
  const authed = useDeck(s => s.authed);
  useEffect(() => installTheme(), []);
  useEffect(() => installKbd(), []);
  useEffect(() => installTouch(), []);
  useEffect(() => installViewport(), []);
  if (authed === null) return <div className="boot" role="status">Connecting</div>;
  return <Boundary place="page">{authed ? <Deck /> : <Login />}</Boundary>;
}

function Deck() {
  const view = useDeck(s => s.view), front = useDeck(s => s.tab === 'front'), zen = useDeck(s => s.zen), drag = useDeck(s => s.drag), side = useSide();
  const overlay = useOverlay(s => s.at), sheet = useSheet(s => s.open), hub = useDeck(s => s.hub), none = useDeck(s => s.hub && !s.hosts.length);
  useEffect(() => installKeys(), []);
  useEffect(() => installNav(), []); // before the Inspector's
  useEffect(() => installInspectorHistory(), []);
  useEffect(() => installFolding(), []);
  useEffect(() => installNotify(), []);
  useEffect(() => installFront(), []);
  useBack(side.out, closeDrawer);
  useEffect(() => { // what is opened from it puts it away
    if (!side.out) return;
    if (!touchFirst()) document.querySelector<HTMLElement>('#side .row.focus, #side .row')?.focus({ preventScroll: true });
    const esc = (e: KeyboardEvent): void => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); closeDrawer(); } };
    const off = useDeck.subscribe((s, was) => { if (s.layouts !== was.layouts || s.focusBy !== was.focusBy) closeDrawer(); });
    addEventListener('keydown', esc, true);
    return () => { off(); removeEventListener('keydown', esc, true); };
  }, [side.out]);
  useEffect(() => (hub ? installHub() : undefined), [hub]);
  useEffect(() => { if (hub) resumeMoves(); }, [hub]);
  useEffect(() => warmUp(), []);
  useEffect(() => runLaunch(), []); // the history is in place
  return (
    <div id="app" className={`${side.mode === 'over' ? 'noside' : ''} ${side.out ? 'drawer' : ''} ${side.hold ? 'leaving' : ''} ${zen && !side.phone ? 'zen' : ''} ${front ? 'front' : ''} view-${view}`} style={{ '--side': `${side.width}px` } as CSSProperties}>
      <Boundary place="top"><TopBar side={side} /></Boundary>
      {none ? <Boundary place="panes"><NoServers /></Boundary> : <><Boundary place="side"><Sidebar width={side.phone ? undefined : side.width} /></Boundary><Boundary place="panes"><PaneArea /></Boundary>{front && <Boundary place="panes"><Front /></Boundary>}</>}
      {side.out && <div className="drawer-back" aria-hidden="true" onClick={closeDrawer} />}
      {drag?.pin && <div className={`drop pinz${drag.pin.strip ? ' strip-z' : ''}${drag.pin.over ? '' : ' off'}`} style={{ left: drag.pin.box.x, top: drag.pin.box.y, width: drag.pin.box.w, height: drag.pin.box.h }} aria-hidden="true">{drag.pin.strip && <span>{drag.pin.act === 'pin' ? 'Pinned' : 'Not pinned'}</span>}</div>}
      {drag && <div className="ghost" style={{ left: drag.x, top: drag.y }} aria-hidden="true">{drag.pin?.over && <b>{drag.pin.act === 'pin' ? 'Pin' : 'Unpin'}</b>}{drag.label}</div>}
      <Boundary place="quiet"><Notices list={!none && !front && (side.phone ? view === 'list' : side.mode === 'beside' || side.out)} none={none} /></Boundary>
      <Boundary place="quiet"><MenuHost /></Boundary>
      <Boundary of={sheet} place={sheet ? 'over' : 'quiet'} onClose={() => useSheet.setState({ open: false })}><ShellSheet /></Boundary>
      {overlay && <Boundary of={overlay} place="over" onClose={closeOverlay}><Overlays /></Boundary>}
    </div>
  );
}

/** On a hub a machine that went back to its last version says so once, not at every visit. */
const TOLD = 'deck.rolls.v1';
const told = (): string[] => { try { const v: unknown = JSON.parse(localStorage.getItem(TOLD) ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

/** `list`: the session list is on screen, and says itself that there is a new version. */
function Notices({ list, none }: { list: boolean; none: boolean }) {
  const { notices: all, dismiss } = useDeck(), notices = all.filter(n => n.id !== 'refresh' || none || (!list && n.tone === 'bad'));
  const hub = useDeck(s => s.hub), hosts = useDeck(s => s.hosts);
  const [hidden, setHidden] = useState(() => (hub ? told() : []));
  const hide = (id: string) => { setHidden(x => [...x, id]); if (hub) try { localStorage.setItem(TOLD, JSON.stringify([...told(), id].slice(-20))); } catch { /* private window */ } };
  const rolls = hosts.flatMap(h => ((hub || h.self) && h.update?.rolledBack ? [{ ...h.update.rolledBack, id: `${h.id}/${h.update.rolledBack.sha}`, of: hub ? `${h.name}: update` : 'Update' }] : [])).filter(r => !hidden.includes(r.id));
  return (
    <div className="notices" aria-live="polite">
      {rolls.map(r => (
        <div className="notice bad" key={r.id}><span>{r.of} {r.sha.slice(0, 7)} failed and was rolled back: {r.reason}</span><button className="ib" aria-label="Dismiss" onClick={() => hide(r.id)}><Icon name="x" size={14} /></button></div>
      ))}
      {notices.map(n => (
        <div key={n.id} className={`notice ${n.tone}`}>
          <span>{n.text}</span>
          {n.action && <button className="btn" onClick={() => { n.action!.run(); if (!n.sticky) dismiss(n.id); }}>{n.action.label}</button>}
          <button className="ib" aria-label="Dismiss" onClick={() => dismiss(n.id)}><Icon name="x" size={14} /></button>
        </div>
      ))}
    </div>
  );
}
