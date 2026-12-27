// Claude Code numbers pictures through the whole session, and that can't be reset. In a message here they count from 1, in the order they
// were added to it. Display only: what Claude says keeps Claude's numbers, and opens the right picture (pictures.tsx).

import { findTokens } from '@shared/composer.ts';
import type { Item, MediaRef } from '@shared/types.ts';

/** Claude's number of a picture that was sent with a message. */
export function claudeNumber(m: Pick<MediaRef, 'name' | 'how'>): number | undefined {
  const n = m.how === 'pasted' ? /^Image (\d{1,6})$/.exec(m.name)?.[1] : undefined;
  return n ? Number(n) : undefined;
}

/**
 * Claude's number of each picture of a message, and the one it has here. Without `media` every picture named in it is its own; with it,
 * a picture that came with an earlier message is left out.
 */
export function ownNumbers(text: string, media?: readonly Pick<MediaRef, 'name' | 'how'>[]): Map<number, number> {
  const said = [...new Set(findTokens(text).flatMap(t => (t.kind === 'image' ? [t.n] : [])))];
  if (!media) return new Map(said.map((n, i) => [n, i + 1]));
  const known = media.map(claudeNumber).filter(n => n !== undefined);
  if (!known.length && said.length === media.length) return new Map(said.map((n, i) => [n, i + 1])); // recorded without their numbers
  return new Map(known.map((n, i) => [n, i + 1]));
}

/** The pictures of a message under the numbers they have here. */
export const renamed = <M extends Pick<MediaRef, 'name' | 'how'>>(media: readonly M[], own: ReadonlyMap<number, number>): M[] =>
  media.map(m => { const n = claudeNumber(m), to = n === undefined ? undefined : own.get(n); return to === undefined ? m : { ...m, name: `Image ${to}` }; });

/** The words of a message, with its pictures counted from 1. */
export function ownWords(text: string, media?: readonly Pick<MediaRef, 'name' | 'how'>[]): string {
  if (!text.includes('[Image #')) return text;
  const map = ownNumbers(text, media);
  return text.replace(/\[Image #(\d{1,6})(?=[ \]])/g, (raw, n: string) => (map.has(Number(n)) ? `[Image #${map.get(Number(n))}` : raw));
}

/* --------------------------------------------------- pictures by Claude's number */

export interface Sent { media: MediaRef; list: MediaRef[]; at: number; own?: number; ts?: number /* of the message it came with */ }

const indexes = new WeakMap<readonly Item[], ReadonlyMap<number, Sent>>();
/** Every picture the loaded messages brought, by Claude's number. */
export function sentPictures(items: readonly Item[]): ReadonlyMap<number, Sent> {
  let by = indexes.get(items);
  if (by) return by;
  const out = new Map<number, Sent>();
  for (const it of items) {
    if (it.k !== 'user' || !it.media.length) continue;
    const list = it.media.filter(m => m.mime.startsWith('image/')), own = ownNumbers(it.text, list);
    list.forEach((media, at) => { const n = claudeNumber(media); if (n !== undefined) out.set(n, { media, list, at, own: own.get(n), ts: it.ts }); });
  }
  indexes.set(items, by = out);
  return by;
}

export interface Piece { text: string; n?: number }
/** "Image #12" or "[Image #12]" apart from the words around it. */
export function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const m of text.matchAll(/\[Image #(\d{1,6})\]|(?<![\w#])Image #(\d{1,6})(?!\w)/g)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: m[0], n: Number(m[1] ?? m[2]) });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
