// A session's terminal as a pane of its own, under the same header as its chat.

import { useCallback, useEffect, useRef } from 'react';
import { PaneHeader } from '../chat/PaneHeader.tsx';
import { inspect, type Target } from '../lib/inspect.ts';
import { paneKeys } from '../lib/keys.ts';
import { hostOf, sessionOf, useDeck } from '../lib/store.ts';
import { SessionTerminal } from '../terminal/SessionTerminal.tsx';
import type { PaneProps } from './PaneView.tsx';
import '../styles/chat.css';
import '../styles/terminal.css';

export interface TermPaneProps extends PaneProps { host: string; sid: string }

export default function TermPane({ host, sid, leafId, closable }: TermPaneProps) {
  const session = useDeck(s => sessionOf(s, host, sid));
  const hostName = useDeck(s => hostOf(s, host)?.name ?? host), loaded = useDeck(s => hostOf(s, host)?.loaded ?? false);
  const root = useRef<HTMLDivElement>(null);
  const back = useCallback(() => useDeck.getState().setContent(leafId, { type: 'chat', host, sid }), [leafId, host, sid]);
  const open = useCallback((t: Target) => inspect(leafId, host, sid, t), [leafId, host, sid]);

  useEffect(() => {
    const handle = (k: string): boolean => {
      if (k === 'toggle-terminal') { back(); return true; }
      if (k === 'r') { const el = root.current?.querySelector<HTMLElement>('[data-focus-target]'); el?.focus(); return !!el; }
      return false;
    };
    paneKeys.set(leafId, handle);
    return () => { if (paneKeys.get(leafId) === handle) paneKeys.delete(leafId); };
  }, [leafId, back]);

  return (
    <div className="chat" ref={root}>
      <PaneHeader host={host} sid={sid} leafId={leafId} closable={closable} session={session} hostName={hostName} term onTerm={back} open={open} />
      {session ? <div className="chat-term"><SessionTerminal host={host} session={session} leafId={leafId} onBack={back} /></div>
        : loaded ? <div className="empty"><p>No longer here</p></div>
        : <div className="tm-blank" role="status" aria-label="Attaching" />}
    </div>
  );
}
