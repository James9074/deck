// What a search looks for: the same on the server, which finds it, and in the browser, which marks it.

const TERMS = 8;

/** The same for what is searched and what is searched for. Keeps the length. */
export const fold = (s: string): string => { const t = s.toLowerCase(), u = t.length === s.length ? t : s; return u.replace(/[‘’]/g, "'").replace(/[“”]/g, '"'); };
export const flat = (s: string): string => s.replace(/\s+/g, ' ');

/** Words, and "what is in quotes" as it is. All of them have to be there. */
export function termsOf(q: string): string[] {
  const out: string[] = [];
  for (const m of fold(flat(q.slice(0, 400))).matchAll(/"([^"]+)"?|([^\s"]+)/g)) { const t = (m[1] ?? m[2]!).trim(); if (t && !out.includes(t)) out.push(t); }
  return out.slice(0, TERMS);
}
/** One letter finds everything, so it is not searched for. */
export const enough = (terms: readonly string[]): boolean => terms.join('').length >= 2;

/** A text cut into what is found in it and what is not. */
export function found(text: string, terms: readonly string[]): { t: string; on: boolean }[] {
  const low = fold(text), on = new Uint8Array(text.length), out: { t: string; on: boolean }[] = [];
  for (const t of terms) for (let i = low.indexOf(t); i >= 0; i = low.indexOf(t, i + t.length)) on.fill(1, i, i + t.length);
  for (let i = 0; i < text.length;) { let j = i; while (j < text.length && on[j] === on[i]) j++; out.push({ t: text.slice(i, j), on: on[i] === 1 }); i = j; }
  return out;
}
