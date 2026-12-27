// x, then Enter: the session goes to the archive, or comes back from it.

import { useEffect, useState } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { isArchived, sessionOf, setArchived, useDeck } from '../lib/store.ts';
import { useShownName } from '../ui/Rename.tsx';
import { Dialog } from './Dialog.tsx';

export function archiveNote(s: Pick<SessionSummary, 'state'>, back: boolean): string {
  if (back) return 'It goes back to the list.';
  if (s.state === 'needs') return 'It is waiting for your answer, and leaves the list once it has it.';
  return s.state === 'working' ? 'It leaves the list and goes on working. You find it under Archived.' : 'It leaves the list. You find it under Archived.';
}

export function ArchiveDialog({ host, sid, onClose }: { host: string; sid: string; onClose: () => void }) {
  const s = useDeck(d => sessionOf(d, host, sid)), name = useShownName(host, sid, s?.name ?? '');
  const [back] = useState(() => !!s && isArchived(s)); // Enter does what was asked, whatever another device did since
  useEffect(() => { if (!s) onClose(); }, [!s]);
  if (!s) return null;
  const go = (): void => { onClose(); void setArchived(s, !back); };
  return (
    <Dialog label={`${back ? 'Bring back' : 'Archive'} ${name}`} title={back ? 'Bring this session back?' : 'Archive this session?'} className="small arch" onClose={onClose}
      onKeyDown={e => { if (e.key === 'Enter' && !(e.target as HTMLElement).closest('button')) { e.preventDefault(); go(); } }}>
      <div className="mb scroll">
        <h3 className="arch-n">{name}</h3>
        <p className="lead">{archiveNote(s, back)}</p>
        <div className="mf"><button type="button" className="btn" onClick={onClose}>Cancel</button><button type="button" className="btn pri" data-first onClick={go}>{back ? 'Bring back' : 'Archive'}</button></div>
      </div>
    </Dialog>
  );
}
