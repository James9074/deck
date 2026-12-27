// Draws whatever overlays.ts has open. One at a time, except that the viewer opened from Files or Downloads keeps that underneath.

import { useRef } from 'react';
import { FilesOverlay } from '../files/FilesOverlay.tsx';
import { ArchiveDialog } from '../dialogs/ArchiveDialog.tsx';
import { DownloadsDialog } from '../dialogs/DownloadsDialog.tsx';
import { FindDialog } from '../dialogs/FindDialog.tsx';
import { HostView } from '../dialogs/HostView.tsx';
import { KeysDialog } from '../dialogs/KeysDialog.tsx';
import { NewSessionDialog } from '../dialogs/NewSessionDialog.tsx';
import { useOverlayHistory } from '../dialogs/leave.ts';
import { AddServer } from '../hub/AddServer.tsx';
import { RemoveServer } from '../hub/RemoveServer.tsx';
import { SettingsDialog, settingsBack } from '../settings/SettingsDialog.tsx';
import { UsageView } from '../usage/UsageView.tsx';
import { MoveDialog } from '../move/MoveDialog.tsx';
import { HistoryDialog } from '../composer/History.tsx';
import { Boundary } from '../ui/Boundary.tsx';
import { ImageViewer } from '../viewer/ImageViewer.tsx';
import '../styles/dialogs.css';
import { closeOverlay, openOverlay, useOverlay, type Overlay } from './overlays.ts';

type Under = Extract<Overlay, { k: 'files' | 'downloads' }>;

export default function OverlayHost() {
  const at = useOverlay(s => s.at);
  const prev = useRef<Overlay | null>(null), under = useRef<Under | null>(null), from = useRef<HTMLElement | null>(null);
  if (at !== prev.current) {
    if (at?.k === 'lightbox' && (prev.current?.k === 'files' || prev.current?.k === 'downloads')) { under.current = prev.current; from.current = document.activeElement as HTMLElement | null; }
    else if (at?.k !== 'lightbox') under.current = null;
    prev.current = at;
  }
  const back = (): boolean => {
    if (useOverlay.getState().at?.k === 'settings') return settingsBack();
    const f = under.current;
    if (!f || useOverlay.getState().at?.k !== 'lightbox') return false;
    openOverlay(f);
    const el = from.current;
    requestAnimationFrame(() => { if (el?.isConnected) el.focus({ preventScroll: true }); });
    return true;
  };
  const close = () => { if (!back()) closeOverlay(); };
  useOverlayHistory(back);
  if (!at) return null;
  const below = at.k === 'files' || at.k === 'downloads' ? at : under.current, files = below?.k === 'files' ? below : null;
  return (
    <>
      {files && <div key="files" inert={at !== files}><Boundary place="over" onClose={closeOverlay}><FilesOverlay key={`${files.host}:${files.path}`} host={files.host} path={files.path} onClose={closeOverlay} /></Boundary></div>}
      {below?.k === 'downloads' && <div key="downloads" inert={at !== below}><Boundary place="over" onClose={closeOverlay}><DownloadsDialog onClose={closeOverlay} /></Boundary></div>}
      {at.k === 'spawn' && <NewSessionDialog key="spawn" host={at.host} cwd={at.cwd} prompt={at.prompt} carry={at.carry} onClose={close} />}
      {at.k === 'palette' && <FindDialog key="find" within={at.within} onClose={close} />}
      {at.k === 'keys' && <KeysDialog key="keys" onClose={close} />}
      {at.k === 'settings' && <SettingsDialog key="settings" at={at.at} onClose={closeOverlay} />}
      {at.k === 'host' && <HostView key="host" host={at.host} onClose={close} />}
      {at.k === 'usage' && <UsageView key="usage" onClose={close} />}
      {at.k === 'sent' && <HistoryDialog key={`${at.host}/${at.sid}`} host={at.host} sid={at.sid} onClose={close} />}
      {at.k === 'move' && <MoveDialog key={`${at.host}/${at.sid}`} host={at.host} sid={at.sid} to={at.to} onClose={close} />}
      {at.k === 'archive' && <ArchiveDialog key={`${at.host}/${at.sid}`} host={at.host} sid={at.sid} onClose={close} />}
      {at.k === 'add' && <AddServer key="add" host={at.host} onClose={close} />}
      {at.k === 'remove' && <RemoveServer key="remove" host={at.host} onClose={close} />}
      {at.k === 'lightbox' && <ImageViewer key="viewer" host={at.host} items={at.items} index={at.index} onClose={close} />}
    </>
  );
}
