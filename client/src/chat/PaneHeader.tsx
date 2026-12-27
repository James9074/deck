// State, name, place, Remote Control when it is off, how full the context is, Terminal, Close. The header is the grab handle; the name opens the session, the folder its files.

import { askRestart, updateFor } from '../dialogs/restart.ts';
import { goneName } from '../dialogs/talk.ts';
import { memo, useMemo, type KeyboardEvent, type ReactNode } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { justDragged, useDrag } from '../lib/drag.ts';
import type { Target } from '../lib/inspect.ts';
import { leavePane } from '../lib/nav.ts';
import { hostOf, isArchived, isPinned, needsCount, setPinned, useDeck } from '../lib/store.ts';
import { canMove, isUnderWay, openMove, useGoing } from '../move/move.ts';
import { keyOf } from '../lib/drafts.ts';
import '../styles/move.css';
import { FrontButton } from '../front/FrontTab.tsx';
import { usePhone } from '../lib/viewport.ts';
import { openMenuFor } from '../ui/Menu.tsx';
import { PaneEnd } from '../app/PaneEnd.tsx';
import { rowItems } from '../app/Sidebar.tsx';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { RenameField, startRename, useRenaming, useShownName } from '../ui/Rename.tsx';
import { ContextRing } from '../usage/ContextRing.tsx';
import { AgentHead, type AgentHere } from './AgentBar.tsx';
import { remoteOff, remoteOn, useTurning } from './remote.ts';

export interface PaneHeaderProps {
  host: string; sid: string; leafId: string; closable: boolean;
  session: SessionSummary | undefined;
  hostName: string;
  term: boolean; onTerm: () => void;
  open: (t: Target) => void;
  agent?: { agentId: string; at: AgentHere }; // one of its agents is shown in its place
  onBack?: () => void; // from that agent
}

/** Text that opens something. Not a button element, so the header can still be dragged by it. */
function Handle({ className, title, onOpen, children }: { className?: string; title?: string; onOpen: () => void; children: ReactNode }) {
  const key = (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } };
  return <span className={`cx-handle${className ? ` ${className}` : ''}`} role="button" tabIndex={0} title={title} onClick={() => { if (!justDragged()) onOpen(); }} onKeyDown={key}><span className="ellipsis">{children}</span></span>;
}

function RemoteButton({ s, hostName }: { s: SessionSummary; hostName: string }) {
  const off = useDeck(x => remoteOff(x, s)), busy = useTurning(x => !!x.by[keyOf(s.host, s.sid)]);
  if (!off) return null;
  const label = off === 'there' ? `Remote Control is off. It runs in a terminal on ${hostName}, turn it on there` : busy ? 'Turning on Remote Control' : 'Turn on Remote Control';
  return <button type="button" className="ib cx-remote" aria-disabled={off === 'there' || busy} aria-label={label} title={label} onClick={() => { if (off === 'here') void remoteOn(s); }}>{busy ? <StateIcon state="working" title={label} /> : <Icon name="remoteoff" />}</button>;
}

export const PaneHeader = memo(function PaneHeader({ host, sid, leafId, closable, session: s, hostName, term, onTerm, open, agent, onBack }: PaneHeaderProps) {
  const content = useMemo(() => ({ type: 'chat' as const, host, sid }), [host, sid]);
  const name = useShownName(host, sid, s?.name ?? goneName(host, sid) ?? 'Session');
  const renaming = useRenaming(host, sid, leafId);
  const small = usePhone(), elsewhere = useDeck(x => x.tab !== 'front');
  const others = useDeck(x => Math.max(0, needsCount(x, 'all') - (s?.state === 'needs' ? 1 : 0)));
  const drag = useDrag({ kind: 'pane', content, label: name, from: leafId });

  const moving = useGoing(g => g.by[keyOf(host, sid)]), going = isUnderWay(moving) ? moving : undefined, toName = useDeck(x => x.hosts.find(h => h.id === going?.to)?.name);
  const off = !s ? '' : s.kind === 'interactive' ? `Runs in a terminal on ${hostName}` : s.kind === 'ended' ? 'This session has ended' : ''; // one that sleeps can be opened: the terminal offers to resume it
  const label = term ? 'Back to chat' : off || 'Open terminal';
  const to = useDeck(x => updateFor(s, hostOf(x, host)));

  return (
    <header className={`ph${closable ? ' grab' : ''}${agent ? ' ag' : ''}`} {...(closable ? drag : {})}>
      <button type="button" className="ib backb" aria-label={agent ? `Back to ${name}` : others ? `Back, ${others} need you` : 'Back'} onClick={agent && onBack ? onBack : leavePane}><Icon name="back" size={18} />{others > 0 && !agent && <span className="cx-backn num" aria-hidden="true">{others}</span>}</button>
      {agent ? <AgentHead at={agent.at} agentId={agent.agentId} name={name} onBack={onBack ?? leavePane} open={open} title={(text, tip, onOpen) => <Handle title={tip} onOpen={onOpen}>{text}</Handle>} /> : <>
      <h2>{s ? <StateIcon state={s.state} /> : <StateIcon state="idle" title="Loading" />}{renaming && s ? <RenameField host={host} sid={sid} name={name} /> : <><Handle title={name} onOpen={() => open({ k: 'session' })}>{name}</Handle>{s && !isArchived(s) && <button type="button" className={`cx-pencil cx-pin${isPinned(s) ? ' on' : ''}`} aria-pressed={isPinned(s)} aria-label={`${isPinned(s) ? 'Unpin' : 'Pin'} ${name}`} title={isPinned(s) ? 'Unpin (s)' : 'Pin to the top (s)'} onClick={() => void setPinned(s, !isPinned(s))}><Icon name="pin" size={14} /></button>}{s && <button type="button" className="cx-pencil" aria-label={`Rename ${name}`} title={s.claudeName ? `Rename. Claude calls it ${s.claudeName}` : 'Rename'} onClick={() => startRename(host, sid, leafId)}><Icon name="pencil" size={14} /></button>}</>}</h2>
      <div className="sub">
        {s && canMove(host) ? <Handle className="h mv-h" title={going ? 'It is being moved' : 'Move to another machine'} onOpen={() => openMove(host, sid)}>{going ? `${hostName} → ${toName ?? going.to}` : hostName}</Handle> : <span className="h">{hostName}</span>}
        {s && <Handle className="cx-place" title={s.cwd} onOpen={() => open({ k: 'files', path: s.cwd })}>{s.cwdDisplay}</Handle>}
        {s?.branch && <span className="ellipsis cx-branch" title={s.branch}>{s.branch}</span>}
      </div>
      </>}
      <div className="pa">
        {small && elsewhere && <FrontButton />}
        {s && !agent && to && <button type="button" className="ib cx-update" aria-label="Restart to update Claude" title={`Restart to update Claude: ${s.version} to ${to}`} onClick={() => askRestart(s, to)}><Icon name="refresh" /></button>}
        {s && !agent && <RemoteButton s={s} hostName={hostName} />}
        {s && !agent && <ContextRing session={s} onTokens={() => open({ k: 'session' })} />}
        {s && !agent && <button type="button" className="ib" aria-pressed={term} aria-disabled={!term && !!off} aria-label={label} title={label} onClick={() => { if (term || !off) onTerm(); }}><Icon name="term" /></button>}
        {s && !agent && <button type="button" className={`ib pmore${to ? ' has-update' : ''}`} aria-label={`More for ${name}${to ? ', Claude can be updated' : ''}`} aria-haspopup="menu" onClick={e => openMenuFor(e.currentTarget, rowItems(s, leafId), name)}><Icon name="dots" size={18} /></button>}
        <PaneEnd leafId={leafId} />
      </div>
    </header>
  );
});
