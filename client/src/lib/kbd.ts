// Focus rings are for someone who moves around with the keyboard. A click, Esc, or focus that comes back when a dialog closes shows none:
// the browser's own :focus-visible does, whenever the last thing pressed was a key. tokens: every ring in the styles asks for [data-kbd].

const MOVES = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'j', 'k', 'n', 'p', 'w', 'y']);
const FIELD = 'input, textarea, select, [contenteditable="true"], .xterm, [data-keys="own"]';

/** Whether this key means moving around. In a field only Tab does; everything else is typing. */
export function movesFocus(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'target'>): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey || !MOVES.has(e.key)) return false;
  return e.key === 'Tab' || !(e.target as Element | null)?.closest?.(FIELD);
}
export function installKbd(root: HTMLElement = document.documentElement): () => void {
  const key = (e: KeyboardEvent): void => { if (movesFocus(e)) root.dataset.kbd = ''; };
  const point = (): void => { delete root.dataset.kbd; };
  addEventListener('keydown', key, true);
  addEventListener('pointerdown', point, true);
  return () => { removeEventListener('keydown', key, true); removeEventListener('pointerdown', point, true); point(); };
}
