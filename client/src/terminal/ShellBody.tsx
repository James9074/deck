import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isOnline } from '../app/TopBar.tsx';
import { focusedPlace } from '../app/overlays.ts';
import { goToPrompt } from '../chat/handles.ts';
import { dragHandle } from '../lib/drag.ts';
import { useUnit } from '../lib/prefs.ts';
import { useCoarse, usePhone, useTight } from '../lib/viewport.ts';
import { hostOf, sessionOf, useDeck } from '../lib/store.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { openMenuFor } from '../ui/Menu.tsx';
import { canAutoFocus } from './hooks.ts';
import { closeShell, closed, closeShellSheet, hideShellSheet, roomForPane, sheetTabs, shellToPane, startShell, useSheet, type ShellTab } from './shells.ts';
import { ShellTerm } from './ShellTerm.tsx';
import { shellName } from './text.ts';
import type { XTermHandle } from './XTerm.tsx';

const MIN = 160, STEP = 24, KEEP_ALIVE = 6;
const px = (n: number, lo: number, hi: number): number => Math.round(Math.min(Math.max(lo, hi), Math.max(lo, n)));

interface Box { left: number; width: number; bottom: number; height: number }

/** Where the panes are, kept current. The sheet lies over them without being one of them. */
function useWorkArea(): Box {
  const [b, set] = useState<Box>({ left: 0, width: innerWidth, bottom: 0, height: innerHeight });
  useLayoutEffect(() => {
    const el = document.getElementById('panes');
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width) set(o => { const n = { left: Math.round(r.left), width: Math.round(r.width), bottom: Math.round(innerHeight - r.bottom), height: Math.round(r.height) }; return o.left === n.left && o.width === n.width && o.bottom === n.bottom && o.height === n.height ? o : n; });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    addEventListener('resize', measure);
    return () => { ro.disconnect(); removeEventListener('resize', measure); };
  }, []);
  return b;
}

export default function ShellBody() {
  const { open, share, active: wanted, closing, starting, error, focus, quiet } = useSheet();
  const shells = useDeck(useShallow(s => s.hosts.map(h => h.shells))), layout = useDeck(s => s.layout());
  const tabs = useMemo(() => sheetTabs(useDeck.getState(), closing), [shells, layout, closing]);
  const active = tabs.find(t => t.key === wanted) ?? (starting ? undefined : tabs.at(-1));
  const phone = usePhone(), coarse = useCoarse(), tight = useTight(), area = useWorkArea();

  // Shells looked at lately stay connected while another tab or no tab is showing, so their place and selection are still there.
  const [recent, setRecent] = useState<string[]>([]);
  const activeKey = active?.key;
  useEffect(() => { if (open && activeKey) setRecent(r => (r[0] === activeKey ? r : [activeKey, ...r.filter(k => k !== activeKey)].slice(0, KEEP_ALIVE))); }, [open, activeKey]);
  const mounted = tabs.filter(t => t.key === activeKey || recent.includes(t.key));

  const terms = useRef(new Map<string, XTermHandle>()), keyNow = useRef(activeKey);
  keyNow.current = activeKey;
  const onHandle = useCallback((key: string, h: XTermHandle | null) => { if (h) terms.current.set(key, h); else terms.current.delete(key); }, []);
  const focusTerm = useCallback(() => { if (keyNow.current) terms.current.get(keyNow.current)?.focus(); }, []);
  useEffect(() => { if (open && !quiet && canAutoFocus()) requestAnimationFrame(focusTerm); }, [open, quiet, activeKey, focus, focusTerm]);

  // phone: the back gesture closes the sheet before it leaves the chat under it. Unfolded meanwhile, it still does
  const entry = useRef(false);
  useEffect(() => {
    if (!open) { entry.current = false; return; }
    const has = (s: unknown): boolean => !!(s as { deckShell?: boolean } | null)?.deckShell;
    if (phone && !has(history.state)) history.pushState({ ...(history.state as object | null), deckShell: true }, '');
    entry.current ||= has(history.state);
    const pop = (e: PopStateEvent) => { if (entry.current && !has(e.state) && useSheet.getState().open) { e.stopImmediatePropagation(); hideShellSheet(); } };
    addEventListener('popstate', pop, true);
    return () => removeEventListener('popstate', pop, true);
  }, [open, phone]);

  const u = useUnit(), max = Math.max(MIN * u, area.height - 56 * u), min = Math.min(MIN * u, max);
  const height = tight ? area.height : px((share ?? (area.height >= 760 * u ? 0.4 : coarse ? 0.68 : 0.5)) * area.height, min, max); // the keyboard leaves it all there is
  const setHeight = (h: number): void => useSheet.setState({ share: px(h, min, max) / Math.max(1, area.height) });
  const resize = (e: KeyboardEvent): void => {
    const h = e.key === 'ArrowUp' ? height + STEP : e.key === 'ArrowDown' ? height - STEP : e.key === 'Home' ? min : e.key === 'End' ? max : null;
    if (h !== null) { e.preventDefault(); setHeight(h); }
  };

  return (
    <section className="ss" role="dialog" aria-label="Shell" aria-modal={phone || undefined} hidden={!open}
      style={phone ? undefined : { left: area.left, width: area.width, bottom: area.bottom, height }}
      onKeyDown={e => { if (e.key === 'Escape' && !(e.target as HTMLElement).closest('.xterm')) { e.preventDefault(); e.stopPropagation(); closeShellSheet(); } }}>
      {!phone && !tight && (
        <div className="ss-grip" role="separator" tabIndex={0} aria-orientation="horizontal" aria-label="Resize shell" aria-valuenow={height} aria-valuemin={min} aria-valuemax={max}
          onPointerDown={e => { const off = innerHeight - area.bottom - e.clientY - height; dragHandle((_x, y) => setHeight(innerHeight - area.bottom - y - off))(e); }} onDoubleClick={() => useSheet.setState({ share: null })} onKeyDown={resize} />
      )}
      <Bar tabs={tabs} active={active} onFocusTerm={focusTerm} />
      <div className="ss-body" id="shell-panel" role="tabpanel" aria-label={active ? `Shell on ${active.hostName}` : 'Shell'}>
        {mounted.map(t => <Kept key={t.key} tab={t} hidden={t.key !== activeKey} autoFocus={!quiet && t.key === activeKey && canAutoFocus()} onHandle={onHandle} />)}
        {!active && (
          <div className="tm-card" role={error ? 'alert' : 'status'}>
            {error ? <p>{error.text}</p> : starting ? <p>Attaching</p> : null}
            {!starting && <div className="tm-acts">{error ? <button className="btn" onClick={() => void startShell(error.again)}>Try again</button> : <NewShell />}</div>}
          </div>
        )}
        {active && error && (
          <div className="tm-bar" role="alert">
            <span>{error.text}</span>
            <button className="btn" onClick={() => void startShell(error.again)}>Try again</button>
            <button className="btn" onClick={() => useSheet.setState({ error: null })}>Dismiss</button>
          </div>
        )}
      </div>
    </section>
  );
}

const Kept = memo(function Kept({ tab, hidden, autoFocus, onHandle }: { tab: ShellTab; hidden: boolean; autoFocus: boolean; onHandle: (key: string, h: XTermHandle | null) => void }) {
  const { key, host, hostName, shell } = tab;
  const ref = useCallback((h: XTermHandle | null) => onHandle(key, h), [key, onHandle]);
  return <div className="ss-one" hidden={hidden}><ShellTerm ref={ref} host={host} hostName={hostName} shell={shell} autoFocus={autoFocus} /></div>;
});

/* --------------------------------------------------------------------- bar */

const Bar = memo(function Bar({ tabs, active, onFocusTerm }: { tabs: ShellTab[]; active: ShellTab | undefined; onFocusTerm: () => void }) {
  const list = useRef<HTMLDivElement>(null);
  const several = useDeck(s => s.hosts.length > 1), room = useDeck(roomForPane);
  useLayoutEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [active?.key]);
  const keys = (e: KeyboardEvent, t: ShellTab): void => {
    const i = tabs.indexOf(t), j = e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -2;
    if (j >= -1) {
      e.preventDefault();
      const at = (j + tabs.length) % tabs.length;
      useSheet.setState({ active: tabs[at]!.key, quiet: true }); // moving along the tabs stays on the tabs
      list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[at]?.focus();
    } else if (e.key === 'ArrowDown') { e.preventDefault(); onFocusTerm(); } else if (e.key === 'Delete') { e.preventDefault(); void closeShell(t.host, t.shell.id); }
  };
  return (
    <div className="ss-bar">
      <div className="ss-tabs" role="tablist" aria-label="Shells" ref={list}>
        {tabs.map(t => <Tab key={t.key} tab={t} on={t === active} several={several} onKey={keys} />)}
      </div>
      <NewShell icon />
      <span className="ss-sp" />
      <Waiting />
      {active && <button className="ib" data-wide aria-label="Open as pane" title={room ? 'Open as pane' : 'No room for another pane'} disabled={!room} onClick={() => shellToPane(active.host, active.shell.id)}><Icon name="split" /></button>}
      <button className="ib" aria-label="Close" title="Close (Ctrl+`)" onClick={closeShellSheet}><Icon name="down" /></button>
    </div>
  );
});

function Tab({ tab: t, on, several, onKey }: { tab: ShellTab; on: boolean; several: boolean; onKey: (e: KeyboardEvent, t: ShellTab) => void }) {
  const home = useDeck(s => hostOf(s, t.host)?.info?.home);
  const title = shellName(t.shell, home), end = () => void closeShell(t.host, t.shell.id);
  return (
    <div role="presentation" className={`ss-tab ${on ? 'on' : ''} ${t.shell.alive ? '' : 'off'}`}>
      <button role="tab" aria-selected={on} aria-controls="shell-panel" tabIndex={on ? 0 : -1} title={`Shell on ${t.hostName}\n${t.shell.cwd}`}
        onClick={() => useSheet.setState(s => ({ active: t.key, quiet: false, focus: s.focus + 1 }))} onKeyDown={e => onKey(e, t)} onAuxClick={e => { if (e.button === 1) { e.preventDefault(); end(); } }}>
        <span className="ss-t">{title}</span>{several && <span className="ss-h">{t.hostName}</span>}
      </button>
      <button className="ss-x" tabIndex={on ? 0 : -1} aria-label={`Close shell ${title}`} title="Close shell" onClick={end}><Icon name="x" size={13} /></button>
    </div>
  );
}

function NewShell({ icon = false }: { icon?: boolean }) {
  const up = useDeck(s => s.hosts.filter(isOnline).length);
  const start = (host: string): void => { const p = focusedPlace(); void startShell({ host, cwd: p?.host === host ? p.cwd : undefined }); };
  const click = (el: HTMLElement): void => {
    const list = useDeck.getState().hosts.filter(isOnline);
    if (list.length > 1) openMenuFor(el, list.map(h => ({ label: `Shell on ${h.name}`, run: () => start(h.id) }))); else if (list[0]) start(list[0].id);
  };
  const menu = up > 1 ? ('menu' as const) : undefined;
  return icon
    ? <button className="ib" aria-label="New shell" title="New shell" disabled={!up} aria-haspopup={menu} onClick={e => click(e.currentTarget)}><Icon name="plus" /></button>
    : <button className="btn" disabled={!up} aria-haspopup={menu} onClick={e => click(e.currentTarget)}>New shell</button>;
}

/** The session under the sheet wants something, and its card may be covered. In the bar's own line, so nothing moves when it comes. */
function Waiting() {
  const name = useDeck(s => { const c = s.focused().content, x = c && 'sid' in c ? sessionOf(s, c.host, c.sid) : undefined; return x?.state === 'needs' ? x.name : null; });
  if (name === null) return null;
  const answer = () => {
    const leaf = useDeck.getState().focused(), c = leaf.content;
    useDeck.setState({ view: 'pane' });
    closeShellSheet();
    if (c?.type === 'chat') { void closed().then(() => goToPrompt(c.host, c.sid)); return; }
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-leaf="${leaf.id}"] [data-focus-target]`)?.focus());
  };
  return (
    <div className="ss-wait" role="status">
      <StateIcon state="needs" title="Waiting for you" />
      <span className="ss-wn ellipsis">{name}</span>
      <span className="ss-w">Waiting for you</span>
      <button className="btn" aria-label={`Answer ${name}`} onClick={answer}>Answer</button>
    </div>
  );
}
