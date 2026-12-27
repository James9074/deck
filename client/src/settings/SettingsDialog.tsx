// Settings: this browser, and each server. Sections on the left, the chosen one on the right; on a narrow screen one after the other,
// and Back (the browser's too) returns to the list.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { openSettings, useOverlay } from '../app/overlays.ts';
import { Dialog } from '../dialogs/Dialog.tsx';
import { useUnit } from '../lib/prefs.ts';
import { useDeck, type HostEntry } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { BROWSER, BrowserView, useReset, type BrowserSection } from './Browser.tsx';
import { HoldContext } from './controls.tsx';
import { HubView } from './Hub.tsx';
import { ServerView, stateOf } from './Server.tsx';
import '../styles/settings.css';

const WIDE = 600, MODAL = 1040; // design pixels
const HOST = 'host:', HUB = 'hub';
let lastAt: string = BROWSER[0]!.id, narrowNow = false;

/** Back, on a narrow screen: from a section to the list. False when there is nowhere to go but out. */
export function settingsBack(): boolean {
  const at = useOverlay.getState().at;
  if (at?.k !== 'settings' || !at.at || !narrowNow) return false;
  openSettings();
  return true;
}

const onResize = (cb: () => void): (() => void) => { addEventListener('resize', cb); return () => removeEventListener('resize', cb); };
function useNarrow(u: number): boolean {
  const w = useSyncExternalStore(onResize, () => innerWidth);
  return (w < 720 ? w : Math.min(MODAL * u, w * 0.94)) / u < WIDE;
}

export function SettingsDialog({ at, onClose }: { at?: string; onClose: () => void }) {
  const hosts = useDeck(s => s.hosts), onHub = useDeck(s => s.hub), live = useUnit();
  const [held, setHeld] = useState<{ u: string; type: string; n: number } | null>(null);
  const narrow = useNarrow(held?.n ?? live);
  narrowNow = narrow;
  const known = (x: string | undefined): x is string => !!x && ((onHub && x === HUB) || BROWSER.some(b => b.id === x) || hosts.some(h => `${HOST}${h.id}` === x));
  const want = at && known(at) ? at : narrow ? '' : known(lastAt) ? lastAt : BROWSER[0]!.id;
  if (want) lastAt = want;
  const browser = BROWSER.find(b => b.id === want), host = want.startsWith(HOST) ? hosts.find(h => `${HOST}${h.id}` === want) : undefined, hub = want === HUB;

  // while a slider that resizes everything is held, this keeps the size it had
  const root = useRef<HTMLDivElement>(null);
  const hold = useCallback((on: boolean) => {
    const s = document.documentElement.style;
    setHeld(on ? { u: s.getPropertyValue('--u') || '1', type: s.getPropertyValue('--k-type') || '1', n: live } : null);
  }, [live]);
  useLayoutEffect(() => {
    const el = root.current?.closest<HTMLElement>('.modal');
    if (!el) return;
    for (const [k, v] of [['--u', held?.u], ['--k-type', held?.type]] as const) if (v) el.style.setProperty(k, v); else el.style.removeProperty(k);
  }, [held]);

  // a section opens at its top; on a narrow screen focus follows, so the keyboard and a screen reader are where the eye is
  const body = useRef<HTMLDivElement>(null), first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (body.current) body.current.scrollTop = 0;
    if (narrow) (want ? body.current : root.current?.querySelector<HTMLElement>(`[data-at="${CSS.escape(lastAt)}"]`))?.focus({ preventScroll: true });
  }, [want]);

  const keys = (e: KeyboardEvent) => { if (e.key === 'Escape' && settingsBack()) e.preventDefault(); };
  const title = narrow && want ? <span className="set-title"><button type="button" className="ib" aria-label="Back to Settings" onClick={() => settingsBack()}><Icon name="back" size={18} /></button>{hub ? 'Hub' : browser?.label ?? host?.name}</span> : 'Settings';
  return (
    <Dialog label="Settings" title={title} className={`settings${narrow ? ' narrow' : ''}`} onClose={onClose} onKeyDown={keys}>
      <HoldContext.Provider value={hold}>
        <div className="set" ref={root}>
          {(!narrow || !want) && <Nav hosts={hosts} hub={onHub} at={narrow ? '' : want} narrow={narrow} />}
          {want && (
            <div className="set-body scroll" ref={body} tabIndex={-1} role="region" aria-label={hub ? 'Hub' : browser?.label ?? host?.name ?? ''}>
              <div className="set-in" key={want}>
                {browser && <BrowserPart section={browser.id} label={browser.label} narrow={narrow} />}
                {hub && <HubView narrow={narrow} />}
                {host && <ServerView h={host} narrow={narrow} />}
              </div>
            </div>
          )}
        </div>
      </HoldContext.Provider>
    </Dialog>
  );
}

function BrowserPart({ section, label, narrow }: { section: BrowserSection; label: string; narrow: boolean }) {
  const reset = useReset(section);
  return (
    <>
      <div className={`set-h${narrow ? ' bare' : ''}`}>
        <h3>{label}</h3>
        {section !== 'keys' && <button type="button" className="btn set-r" disabled={!reset} onClick={() => reset?.()}>Reset</button>}
      </div>
      <BrowserView section={section} />
    </>
  );
}

function Nav({ hosts, hub, at, narrow }: { hosts: HostEntry[]; hub: boolean; at: string; narrow: boolean }) {
  const list = useRef<HTMLElement>(null);
  const move = (e: KeyboardEvent) => {
    const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const all = [...(list.current?.querySelectorAll<HTMLButtonElement>('.set-i') ?? [])], i = all.indexOf(document.activeElement as HTMLButtonElement), next = all[i + d];
    next?.focus();
    if (!narrow) next?.click();
  };
  const now = useMemo(() => hosts.map(h => ({ h, st: stateOf(h) })), [hosts]);
  const item = (id: string, label: string, state?: { text: string; bad?: boolean }) => (
    <button key={id} type="button" className="set-i" data-at={id} aria-current={id === at ? 'page' : undefined} {...(id === at ? { 'data-first': true } : {})} onClick={() => openSettings(id)}>
      <span className="ellipsis">{label}</span>{state && <small className={state.bad ? 'bad' : ''}>{state.text}</small>}{narrow && <Icon name="chev" size={14} />}
    </button>
  );
  return (
    <nav className="set-nav scroll" aria-label="Sections" ref={list} onKeyDown={move}>
      <h3 className="set-g">This browser</h3>
      {BROWSER.map(b => item(b.id, b.label))}
      <h3 className="set-g">Servers</h3>
      {hub && item(HUB, 'Hub')}
      {now.map(({ h, st }) => item(`${HOST}${h.id}`, h.name, st))}
    </nav>
  );
}
