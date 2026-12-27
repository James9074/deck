// Whether a finger or a mouse is at work. Some phones claim to have a mouse or a pen that hovers, so what was used last counts; until
// something was, what the browser says its main pointer is. A highlight under a mouse is for [data-mouse] only: on glass it would stay.

const media = (q: string): boolean => typeof matchMedia !== 'undefined' && matchMedia(q).matches;
let last = '';

/** Typed on glass: no caret that calls up the keyboard, and Enter is a new line. */
export const touchFirst = (): boolean => media('(pointer: coarse)') && last !== 'mouse';

export function installTouch(root: HTMLElement = document.documentElement): () => void {
  const mouse = (on: boolean): void => { if (on) root.dataset.mouse = ''; else delete root.dataset.mouse; };
  mouse(media('(hover: hover) and (pointer: fine)'));
  const used = (e: PointerEvent): void => { if (e.pointerType && e.pointerType !== last) { last = e.pointerType; mouse(last === 'mouse'); } };
  for (const t of ['pointerdown', 'pointermove'] as const) addEventListener(t, used, { capture: true, passive: true });
  return () => { for (const t of ['pointerdown', 'pointermove'] as const) removeEventListener(t, used, { capture: true }); last = ''; };
}
