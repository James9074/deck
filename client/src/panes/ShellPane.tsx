// A full shell as a pane. Closing the pane leaves the shell running: it goes back to being a tab in the sheet.

import { useEffect, useRef, useState } from 'react';
import { paneKeys } from '../lib/keys.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { canAutoFocus } from '../terminal/hooks.ts';
import { PaneHead } from '../terminal/PaneHead.tsx';
import { closeShell, startShell } from '../terminal/shells.ts';
import { ShellTerm } from '../terminal/ShellTerm.tsx';
import { shellName } from '../terminal/text.ts';
import { Icon } from '../ui/Icon.tsx';
import type { PaneProps } from './PaneView.tsx';
import '../styles/terminal.css';

export interface ShellPaneProps extends PaneProps { host: string; id: string }

const tilde = (p: string, home: string | undefined): string => (home && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p);

export default function ShellPane({ host, id, leafId, focused, closable }: ShellPaneProps) {
  const entry = useDeck(s => hostOf(s, host));
  const shell = entry?.shells.find(x => x.id === id);
  const hostName = entry?.name ?? host;
  const root = useRef<HTMLDivElement>(null);
  const content = { type: 'shell' as const, host, id };
  const [first] = useState(focused);

  useEffect(() => {
    const handle = (k: string): boolean => {
      const to = k === 'r' ? '[data-focus-target]' : k === 'toggle-terminal' ? '.ph .pa button' : ''; // the way out for the keyboard
      const el = to ? root.current?.querySelector<HTMLElement>(to) : null;
      el?.focus();
      return !!el;
    };
    paneKeys.set(leafId, handle);
    return () => { if (paneKeys.get(leafId) === handle) paneKeys.delete(leafId); };
  }, [leafId]);

  const close = () => useDeck.getState().closeLeaf(leafId);
  const swap = (next: string) => useDeck.getState().setContent(leafId, { type: 'shell', host, id: next });
  const title = shell ? shellName(shell, entry?.info?.home) : `Shell on ${hostName}`;
  const gone = entry?.loaded && !shell;
  return (
    <div className="tm-pane" ref={root}>
      <PaneHead leafId={leafId} content={content} label={title} closable={closable}
        mark={<Icon name="shell" size={14} />}
        title={<span className="ellipsis" title={title}>{title}</span>}
        sub={<><span className="h">{hostName}</span>{shell && <span title={shell.cwd}>{tilde(shell.cwd, entry?.info?.home)}</span>}</>}
        actions={shell && <button className="ib" aria-label="Close shell" title="Close shell" onClick={() => { void closeShell(host, id).then(ok => { if (ok) close(); }); }}><Icon name="power" /></button>} />
      {shell ? <ShellTerm host={host} hostName={hostName} shell={shell} autoFocus={first && canAutoFocus()} onRestart={s => swap(s.id)} onClosed={close} />
        : gone ? (
          <div className="empty">
            <p>No longer here</p>
            <button className="btn" onClick={() => void startShell({ host }).then(k => { if (k) swap(k.slice(host.length + 1)); })}>New shell</button>
          </div>
        ) : <div className="tm-blank" role="status" aria-label="Attaching" />}
    </div>
  );
}
