// A phone that is folded, unfolded or turned while it is used. The panes stay where they are in the page (layout.ts), so a chat keeps its
// place and a message its caret; what is decided here is what the small screen shows: what had the focus, not the list.

import { toPhone } from './nav.ts';
import { useDeck } from './store.ts';

export function installFolding(): () => void {
  const mq = matchMedia('(max-width: 719px)');
  let list = mq.matches && useDeck.getState().view === 'list'; // the list was the last thing used
  const used = (e: Event): void => { if (!mq.matches && (e.target as Element | null)?.closest?.('#panes, .ss, .insp, .modal')) list = false; };
  const turned = (): void => {
    const s = useDeck.getState();
    if (!mq.matches) { list = s.view === 'list'; return; }
    const typing = !!document.activeElement?.closest('#side')?.querySelector('input:focus');
    toPhone((list || typing || !s.focused().content) ? 'list' : 'pane');
  };
  const off = useDeck.subscribe((s, was) => { if (!mq.matches && (s.layouts !== was.layouts || s.focusBy !== was.focusBy)) list = false; });
  mq.addEventListener('change', turned);
  for (const t of ['pointerdown', 'focusin', 'keydown'] as const) addEventListener(t, used, { capture: true, passive: true });
  return () => {
    off();
    mq.removeEventListener('change', turned);
    for (const t of ['pointerdown', 'focusin', 'keydown'] as const) removeEventListener(t, used, { capture: true });
  };
}
