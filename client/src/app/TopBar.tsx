import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { MOD } from '../lib/keys.ts';
import { toggleZen } from '../lib/nav.ts';
import { refreshMe, refreshWaits } from '../lib/deck.ts';
import { moveServer } from '../lib/hub.ts';
import { full, pct } from '../lib/format.ts';
import { GRACE_MS, isOnline, isPhone, needsCount, tabsOf, useDeck, type HostEntry } from '../lib/store.ts';
import { openMenu, openMenuFor, type MenuItem } from '../ui/Menu.tsx';
import { RenameField, startRename, useRename, useShownName } from '../ui/Rename.tsx';
import { Icon } from '../ui/Icon.tsx';
import { UsageChip } from '../usage/UsageRow.tsx';
import { touchFirst } from '../lib/touch.ts';
import { useCoarse } from '../lib/viewport.ts';
import { installApp, useInstall } from '../lib/pwa.ts';
import { openAdd, openDownloads, openFiles, openHost, openJoin, openOverlay, openPalette, openRemove, openSettings, openSpawn, splitNext, toggleShell } from './overlays.ts';
import { FrontTab } from '../front/FrontTab.tsx';
import { frontMark } from '../front/front.ts';
import { listShows, toggleSide, type SideMode } from './side.ts';

export { isOnline };

export function TopBar({ side }: { side: { mode: SideMode; phone: boolean; out: boolean } }) {
  const s = useDeck(), { phone } = side, coarse = useCoarse(), shows = side.mode === 'beside' || side.out;
  const n = needsCount(s, 'all') + frontMark(s, Date.now()).needs, front = s.tab === 'front', fresh = refreshWaits(s);
  const naming = useRename(x => (x.at?.where === 'tab' ? x.at.host : ''));
  useEffect(() => { document.title = n ? `(${n}) Deck` : 'Deck'; }, [n]);
  const tabs = tabsOf(s), some = s.hosts.length > 0;
  return (
    <header id="top">
      {some && !phone && <div className="fr-first" role="tablist" aria-label="Front page"><FrontTab /></div>}
      {some && !phone && front && (coarse || !s.sideOpen) && <span className="ib sidet" aria-hidden="true" />}
      {some && !phone && !front && (coarse || side.mode === 'over') && <button className="ib sidet" aria-expanded={shows} aria-label={shows ? 'Hide the sessions' : 'Show the sessions'} title={`${shows ? 'Hide' : 'Show'} the sessions ([)${!shows && fresh ? '. New version ready' : ''}`} onClick={toggleSide}><Icon name="side" size={18} />{!shows && fresh && <i className="sidet-n" aria-label="New version ready" role="img" />}</button>}
      <div className="tabs" role="tablist" aria-label="Hosts">
        {some && phone && <FrontTab />}
        {tabs.map(id => {
          const h = s.hosts.find(x => x.id === id), k = needsCount(s, id), on = !h || !(h.gone ?? !isOnline(h));
          if (h && naming === id) return <div key={id} className="tab"><RenameField host={id} sid="" name={h.name} /></div>;
          const at = s.tab === id || (s.tab === 'all' && tabs.length === 1);
          return (
            <div key={id} className="tabw" role="presentation">
              <button className={`tab ${on ? '' : 'off'}`} role="tab" aria-selected={at} onClick={() => s.setTab(id)} onContextMenu={h ? e => { e.preventDefault(); openMenu(e.clientX, e.clientY, serverItems(h), h.name); } : undefined}
                title={h?.node?.problem ? `${h.name}: ${h.node.problem}` : h?.info ? `${h.info.os ?? ''}${h.info.cpuPct !== undefined ? `, CPU ${pct(h.info.cpuPct)}` : ''}` : undefined}>
                {h ? <ServerName h={h} /> : 'All'}
                {h && <span className="os">{on ? (h.info?.os ?? '').split(' ')[0] : s.lost ? '' : 'offline'}</span>}
                {k > 0 && <span className="badge num" title={`${k} need you`}>{k}</span>}
              </button>
              {h && at && <button className="tabm" aria-label={`More for ${h.name}`} aria-haspopup="menu" onClick={e => openMenuFor(e.currentTarget, serverItems(h), h.name)}><Icon name="dots" size={16} /></button>}
            </div>
          );
        })}
        {s.hub ? <button className="tab add" onClick={openAdd} aria-label="Add a server" title="Add a server"><Icon name="plus" size={14} /></button>
          : <button className="tab add" onClick={() => s.notify({ tone: 'info', text: 'Servers are added on the hub: open it and press + there' })} aria-label="Add a host" title="Add a host"><Icon name="plus" size={14} /></button>}
      </div>
      <div className="tools">
        <span className="tsp"><LinkBar /></span>
        {!phone && !shows && <UsageChip />}
        <button className="kbtn" onClick={openPalette} aria-label="Find a session or action"><Icon name="search" /><span>Find</span><kbd>{MOD}K</kbd></button>
        {some && !phone && !front && <button className="ib" onClick={() => splitNext()} aria-label="Split" title="Split: open the next session beside" data-wide><Icon name="split" /></button>}
        {some && <button className="ib" onClick={() => toggleShell()} aria-label="Shell" title="Shell (Ctrl+`)"><Icon name="shell" /></button>}
        {some && <button className="ib" onClick={openDownloads} aria-label="Downloads" title="Downloads: files Claude sent you"><Icon name="save" /></button>}
        <button className="ib tmore" onClick={e => openMenuFor(e.currentTarget, moreItems())} aria-label="More" title="More"><Icon name="more" /></button>
        {phone && <button className="new" onClick={() => openSpawn()}><Icon name="plus" />New session</button>}
      </div>
    </header>
  );
}

const ServerName = ({ h }: { h: HostEntry }) => <>{useShownName(h.id, '', h.name)}</>;
const serverItems = (h: HostEntry, { hub, hosts } = useDeck.getState()): MenuItem[] => [
  { label: 'Rename', disabled: !isOnline(h) && !h.node, run: () => startRename(h.id, '', 'tab') },
  { label: 'Settings for this server', run: () => openSettings(`host:${h.id}`) },
  { label: 'CPU, memory and disk', run: () => openHost(h.id) },
  ...(hub && hosts.length > 1 ? [{ divider: true, label: '' }, { label: 'Move left', disabled: hosts[0]?.id === h.id, run: () => void moveServer(h.id, -1) }, { label: 'Move right', disabled: hosts.at(-1)?.id === h.id, run: () => void moveServer(h.id, 1) }] : []),
  ...(hub ? [{ divider: true, label: '' }, { label: 'Join again', run: () => openJoin(h.id) }, { label: 'Remove from the hub', danger: true, run: () => openRemove(h.id) }] : []),
];

/** Nothing for the first seconds: restarts are routine. Then a few words in the bar's own free space. */
function LinkBar() {
  const self = useDeck(s => s.hosts.find(h => h.self)), lost = useDeck(s => s.lost), updating = useDeck(s => s.hub && s.hosts.some(h => h.link.restarting));
  const [now, setNow] = useState(Date.now());
  const down = self ? (self.link.state === 'open' ? 0 : self.link.since) : lost;
  useEffect(() => { if (!down) return; const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, [!down]);
  if (!down || now - down < GRACE_MS) return null;
  return <span className="linkbar" role="status"><span className="ellipsis">{self?.link.restarting || updating ? 'The deck is restarting' : 'Reconnecting'}</span></span>;
}

function moreItems(): MenuItem[] {
  const s = useDeck.getState(), self = s.hosts.find(h => h.self), u = self?.update;
  const theme = (t: typeof s.theme, label: string): MenuItem => ({ label, checked: s.theme === t, run: () => useDeck.setState({ theme: t }) });
  const items: MenuItem[] = [
    { label: 'Files', hint: 'f', run: openFiles },
    ...(isPhone() || s.tab === 'front' ? [] : [{ label: listShows() ? 'Hide sidebar' : 'Show sidebar', hint: '[', run: toggleSide }]),
    ...(isPhone() || s.tab === 'front' || !s.focused().content ? [] : [{ label: 'Only the pane in focus', hint: 'z', run: toggleZen }]),
    ...(isPhone() && touchFirst() ? [] : [{ label: 'Keyboard shortcuts', hint: '?', run: () => openOverlay({ k: 'keys' }) }]),
    { label: 'Settings', hint: ',', run: () => openSettings() },
    { divider: true, label: '' },
    theme('system', 'Match system theme'), theme('light', 'Light theme'), theme('dark', 'Dark theme'),
    { divider: true, label: '' },
  ];
  if (u && u.status !== 'unavailable') {
    items.push({ label: 'Update automatically', checked: u.auto, run: () => void api.updateAct(self!.id, u.auto ? 'auto-off' : 'auto-on') });
    items.push(u.available ? { label: 'Update now', hint: u.available.sha.slice(0, 7), run: () => void api.updateAct(self!.id, 'apply') } : { label: u.status === 'checking' ? 'Checking for updates' : 'Check for updates', run: () => void api.updateAct(self!.id, 'check') });
  }
  const build = self?.build ?? (s.hub ? s.build : undefined);
  if (build) items.push({ label: `Version ${build.dev ? 'development' : build.sha.slice(0, 7)}`, hint: build.dev ? undefined : full(build.builtAt), disabled: true });
  if (useInstall.getState().offer) items.push({ label: 'Install', hint: 'as an app', run: installApp });
  items.push({ label: 'Sign out', run: () => void api.logout().then(refreshMe) });
  return items;
}
