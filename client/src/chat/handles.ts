// What the rest of the deck can ask of an open chat: scroll to a turn, go to the prompt, show the terminal.
import { closeOverlay, useOverlay } from '../app/overlays.ts';
import { closeInspector } from '../lib/inspect.ts';
import { findContent } from '../lib/layout.ts';
import { useDeck } from '../lib/store.ts';

export interface GoTo { ts?: number /* its time: where it was, when it is not there any more */; words?: readonly string[] /* marked in it */ }
export interface ChatHandle {
  leafId: string;
  goToItem(itemId: string, o?: GoTo): void; // scroll to the turn or line that holds this item, loading earlier turns if it must
  goToPrompt(): boolean; // focus the prompt card; false when there is none yet
  focusComposer(): void;
  showTerminal(on: boolean): void;
}
const open = new Map<string, ChatHandle>();
const key = (host: string, sid: string): string => `${host}/${sid}`;

export function registerChat(host: string, sid: string, h: ChatHandle): () => void {
  const k = key(host, sid);
  open.set(k, h);
  return () => { if (open.get(k) === h) open.delete(k); };
}
export const chatHandle = (host: string, sid: string): ChatHandle | undefined => open.get(key(host, sid));

/** Show a session's chat, then ask it something as soon as it is on screen. */
function withChat(host: string, sid: string, ask: (h: ChatHandle) => boolean): void {
  const s = useDeck.getState(), c = { type: 'chat' as const, host, sid }, at = findContent(s.layout(), c);
  if (at?.content?.type === 'term') s.setContent(at.id, c);
  s.open(c); // already open: only focuses its pane
  let tries = 0;
  const go = () => { const h = chatHandle(host, sid); if (h && ask(h)) return; if (++tries < 60) setTimeout(go, tries < 10 ? 16 : 60); };
  go();
}

/** From the Inspector, the viewer or the shell sheet: back to the chat, at the card. */
export function goToPrompt(host: string, sid: string): void {
  if (useOverlay.getState().at) closeOverlay();
  closeInspector(() => withChat(host, sid, h => { h.showTerminal(false); return h.goToPrompt(); })); // closing is a history move: wait for it
}
/** A row in Turns: scroll the chat there. The Inspector stays as it is. */
export function goToItem(host: string, sid: string, itemId: string, o?: GoTo): void {
  withChat(host, sid, h => { h.showTerminal(false); h.goToItem(itemId, o); return true; });
}
