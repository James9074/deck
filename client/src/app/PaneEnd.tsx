// What ends a pane's header: Close, and while the pane has the whole window, the way back to everything.

import { toggleZen } from '../lib/nav.ts';
import { needsCount, sessionOf, useDeck } from '../lib/store.ts';
import { usePhone } from '../lib/viewport.ts';
import { Icon } from '../ui/Icon.tsx';

export function PaneEnd({ leafId, closable = true }: { leafId: string; closable?: boolean }) {
  const zen = useDeck(s => s.zen), phone = usePhone();
  if (zen && !phone) return <ZenEnd leafId={leafId} />;
  return closable ? <button type="button" className="ib" data-wide aria-label="Close pane" title="Close pane" onClick={() => useDeck.getState().closeLeaf(leafId)}><Icon name="x" /></button> : null;
}

/** With a dot when another session waits: the list that says so is not on screen. */
function ZenEnd({ leafId }: { leafId: string }) {
  const others = useDeck(s => { const c = s.focused().id === leafId ? s.focused().content : null, x = c && 'sid' in c ? sessionOf(s, c.host, c.sid) : undefined; return Math.max(0, needsCount(s, 'all') - (x?.state === 'needs' ? 1 : 0)); });
  const label = `Show everything${others ? `, ${others} ${others === 1 ? 'needs' : 'need'} you` : ''}`;
  return <button type="button" className="ib zen-x" data-wide aria-label={label} title={`${label} (z)`} onClick={toggleZen}><Icon name="unzoom" />{others > 0 && <i aria-hidden="true" />}</button>;
}
