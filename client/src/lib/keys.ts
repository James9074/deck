// Global shortcuts. Letters work only outside fields, terminals and dialogs, with no modifier.
import { closeOverlay, openArchive, openFiles, openFindIn, openOverlay, openPalette, openSettings, openShell, openSpawn, toggleShell, useOverlay } from '../app/overlays.ts';
import { toggleSide } from '../app/side.ts';
import { api } from './api.ts';
import * as L from './layout.ts';
import { isPinned, sessionOf, setPinned, tabsOf, useDeck } from './store.ts';
import { closeInspector, inspectBack, offScreen, reopenInspector, useInspector } from './inspect.ts';
import { frontBack, toggleFront } from '../front/front.ts';
import { toggleZen } from './nav.ts';

/** A second Esc within a moment would open Claude's rewind. */
const stopped = new Map<string, number>();
const mayStop = (id: string): boolean => { const t = Date.now(), ok = t - (stopped.get(id) ?? 0) > 3000; if (ok) stopped.set(id, t); return ok; };

export const isTyping = (t: EventTarget | null): boolean => !!(t as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"], .xterm, [data-keys="own"]');
/** Also what the shortcuts are written with. */
export const IS_MAC = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
const inTerminal = (t: EventTarget | null): boolean => !!(t as HTMLElement | null)?.closest?.('.xterm');

export const MOD = IS_MAC ? '⌘' : 'Ctrl+';
export const SHORTCUTS: [string, string][] = [
  ['q, or ⌘J, or Ctrl+J outside terminals', 'Front page, and back'],
  ['↑ ↓ or k j, Enter', 'Move, open'], ['Esc', 'Leave field, else back'], ['p n', 'Previous, next in the panel'], ['o', 'Open as pane'], ['i', 'Reopen the last detail'], ['w', 'Next pane'], ['z', 'Only this pane, and back'],
  ['a c m', 'Agents, changes, images'], ['f', 'Files'], ['r', 'Write a message'], ['v', 'Dictate one'], ['y', 'Go to the prompt'], ['t', 'Turns'], ['[', 'Sidebar'], ['g then 0 to 9', 'Host tab'], [',', 'Settings'], ['?', 'Keys'],
  ['Shift+Enter', 'Open row beside'], ['s', 'Pin the session, or unpin it'], ['x', 'Archive the session, or bring it back'], ['Shift+N', 'New session'], ['Shift+W', 'Close pane'], ['⌘K, or Ctrl+K outside terminals', 'Find'], ['⌘F, or Ctrl+F outside terminals', 'Find in this conversation, and again: the browser’s own'], ['Ctrl+`', 'Shell'], ['Ctrl+Shift+`', 'Terminal or chat'], ['Ctrl+.', 'Stop Claude'],
];

/** Panes, and the inspector under the id "inspector", register handlers for keys that act on them. Return true when handled. */
export const paneKeys = new Map<string, (key: string, e: KeyboardEvent) => boolean>();

export function installKeys(): () => void {
  let g = 0, lastTrail = useInspector.getState().at;
  const stop = useInspector.subscribe(s => { if (s.at) lastTrail = s.at; });
  const down = (e: KeyboardEvent) => {
    if (e.defaultPrevented || document.fullscreenElement) return; // a video fills the screen: what the deck did behind it would only be found afterwards
    const s = useDeck.getState(), mod = e.metaKey || e.ctrlKey || e.altKey, term = inTerminal(e.target);
    const on = (fn: () => void) => { e.preventDefault(); fn(); };
    const detail = (): boolean => { const at = useInspector.getState().at; return !!at && !offScreen(at); };
    if (((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey && !term)) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') return on(openPalette);
    if (((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey && !term)) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j' && !useOverlay.getState().at) return on(toggleFront);
    // This conversation first; the same key once more is the browser's own search, for what is on the screen.
    if (e.key.toLowerCase() === 'f' && !e.shiftKey && !e.altKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey && !term)) {
      const at = useOverlay.getState().at, c = s.focused().content, here = c && 'sid' in c ? c : null;
      if (at && at.k !== 'palette') return;
      if (at) { if (at.within || !here) { closeOverlay(); return; } return on(() => openFindIn(here.host, here.sid)); }
      if (c?.type === 'file') return; // all of it is on the page
      return on(() => { if (here) openFindIn(here.host, here.sid); else openPalette(); });
    }
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'Backquote') return on(() => { if (e.shiftKey) paneKeys.get(s.focused().id)?.('toggle-terminal', e); else toggleShell(); });
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === '.') return on(() => { const c = s.focused().content; if (c && c.type === 'chat' && mayStop(`${c.host}/${c.sid}`)) void api.interrupt(c.host, c.sid).then(r => { if (!r.ok && r.message) s.notify({ tone: 'info', text: r.message }); }).catch(x => s.notify({ tone: 'bad', text: (x as Error).message })); });
    if (e.key === 'Escape') {
      if (useOverlay.getState().at) return on(closeOverlay);
      if (term) return;
      if (isTyping(e.target)) return on(() => (e.target as HTMLElement).blur());
      if (detail()) return on(inspectBack);
      if (paneKeys.get(s.focused().id)?.('Escape', e)) e.preventDefault(); else if (s.tab === 'front') on(frontBack);
      return;
    }
    if (mod || isTyping(e.target) || useOverlay.getState().at) return;
    const k = e.key;
    if (g && Date.now() - g < 1200 && /^[0-9]$/.test(k)) { g = 0; const t = tabsOf(s)[Number(k)]; if (t) on(() => s.setTab(t)); return; }
    g = k === 'g' ? Date.now() : 0;
    if ((k === 'Enter' || k === ' ') && (e.target as HTMLElement)?.closest?.('button, a, summary, [role="button"], [role="tab"], [role="menuitem"]')) return;
    if (useInspector.getState().at && paneKeys.get('inspector')?.(k, e)) { e.preventDefault(); return; }
    const leaf = s.focused(), c = leaf.content;
    if (paneKeys.get(leaf.id)?.(k, e)) { e.preventDefault(); return; }
    switch (k) {
      case 'N': return on(() => openSpawn());
      case 'W': return on(() => s.closeLeaf(leaf.id));
      case 's': return s.tab === 'front' ? undefined : on(() => { const x = c && 'sid' in c ? sessionOf(s, c.host, c.sid) : undefined; if (x) void setPinned(x, !isPinned(x)); });
      case 'x': return on(() => { if (c && 'sid' in c && sessionOf(s, c.host, c.sid)) openArchive(c.host, c.sid); });
      case 'f': return on(openFiles);
      case '?': return on(() => openOverlay({ k: 'keys' }));
      case ',': return on(() => openSettings());
      case '[': return on(toggleSide);
      case 'q': return e.repeat ? undefined : on(toggleFront);
      case 'z': return e.repeat || s.tab === 'front' ? undefined : on(toggleZen);
      case 'w': return on(() => { const all = L.leaves(s.layout()), i = all.findIndex(l => l.id === leaf.id), next = all[(i + 1) % all.length]!; s.focusLeaf(next.id); document.querySelector<HTMLElement>(`[data-leaf="${next.id}"] [data-focus-target]`)?.focus(); });
      case 'i': return on(() => { if (detail()) closeInspector(); else if (lastTrail && sessionOf(s, lastTrail.host, lastTrail.sid) && !offScreen(lastTrail, s)) reopenInspector(); });
      case '`': return on(() => { if (c && 'sid' in c) openShell(); else toggleShell(); });
    }
  };
  addEventListener('keydown', down);
  return () => { removeEventListener('keydown', down); stop(); };
}
