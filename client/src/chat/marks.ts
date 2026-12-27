// The words a search led to, marked where they are. Drawn by the browser over the text as it is (CSS highlights), so nothing is put into the page.

import { fold } from '@shared/search.ts';

const NAME = 'deck-found', MS = 30_000;
interface Registry { set(name: string, h: object): void; delete(name: string): void }
let timer: ReturnType<typeof setTimeout> | undefined;

export function unmark(): void { clearTimeout(timer); (globalThis.CSS as unknown as { highlights?: Registry } | undefined)?.highlights?.delete(NAME); }
/** Says where the first of them is. */
export function markWords(root: HTMLElement, words: readonly string[]): Range | null {
  const reg = (globalThis.CSS as unknown as { highlights?: Registry }).highlights, H = (globalThis as unknown as { Highlight?: new (...r: Range[]) => object }).Highlight;
  unmark();
  if (!words.length) return null;
  const ranges: Range[] = [], walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode() as Text | null; n && ranges.length < 400; n = walk.nextNode() as Text | null) {
    const low = fold(n.data);
    for (const w of words) for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + w.length)) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + w.length); ranges.push(r); }
  }
  if (!ranges.length) return null;
  if (reg && H) { reg.set(NAME, new H(...ranges)); timer = setTimeout(unmark, MS); }
  return ranges.reduce((a, b) => (b.compareBoundaryPoints(Range.START_TO_START, a) < 0 ? b : a));
}
