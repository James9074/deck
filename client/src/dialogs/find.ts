// Ranking for Find. Pure: the dialog gathers the things, this decides their order.

export type FindKind = 'session' | 'agent' | 'file' | 'image' | 'action';
export interface FindItem {
  id: string; // unique
  kind: FindKind;
  name: string;
  note?: string; // shown on the right
  also?: string; // searched, not shown: folder, branch, what it is doing
  boost?: number; // breaks ties and lifts likely things: 0 to 20
}
export interface FindHit<T extends FindItem = FindItem> { item: T; score: number; at: number[] /* matched characters of the name */ }
export interface FindGroup<T extends FindItem = FindItem> { kind: FindKind; label: string; hits: FindHit<T>[] }

export const GROUP_LABEL: Record<FindKind, string> = { session: 'Sessions', agent: 'Agents', file: 'Files', image: 'Images', action: 'Actions' };
const ORDER: FindKind[] = ['session', 'agent', 'file', 'image', 'action'];
/** Rows a group shows while several groups have something. */
const CAP: Record<FindKind, number> = { session: 8, agent: 6, file: 8, image: 6, action: 8 };
export const LIMIT = 60;

const isWord = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c > 127;
/** A place where a word starts: the first letter, after a separator, or a capital in camelCase. */
function starts(text: string, i: number): boolean {
  if (i === 0) return true;
  const p = text.charCodeAt(i - 1), c = text.charCodeAt(i);
  if (!isWord(p)) return true;
  return (c >= 65 && c <= 90 && p >= 97 && p <= 122) || (c >= 48 && c <= 57 !== (p >= 48 && p <= 57) && c >= 48 && c <= 57);
}

export interface Match { score: number; at: number[] }
/** One word against one text. Whole runs beat scattered letters, word starts beat middles, short texts beat long ones. */
export function fuzzy(q: string, text: string, low = text.toLowerCase()): Match | null {
  if (!q) return { score: 0, at: [] };
  const n = q.length;
  if (n > low.length) return null;
  let best = -1, where = -1;
  // the letters in a row
  for (let i = low.indexOf(q), tries = 0; i >= 0 && tries < 24; i = low.indexOf(q, i + 1), tries++) {
    const score = 100 + (i === 0 ? 40 : starts(text, i) ? 28 : 0) + (n === low.length ? 30 : 0) + 24 * (n / low.length) - Math.min(16, i * 0.25);
    if (score > best) { best = score; where = i; }
  }
  return where >= 0 ? { score: best, at: Array.from({ length: n }, (_, k) => where + k) } : scattered(q, text, low);
}

/** The letters in order with gaps. Dynamic programming, so the best placement wins and not the first. */
function scattered(q: string, text: string, low: string): Match | null {
  let k = 0;
  for (let i = 0; i < low.length && k < q.length; i++) if (low[i] === q[k]) k++;
  if (k < q.length) return null;
  const n = q.length, m = Math.min(low.length, 160), NEG = -1e9;
  // score[j]: best with q[0..r] matched and q[r] at j
  let prev = new Float64Array(m).fill(NEG);
  const from: Int16Array[] = [];
  for (let r = 0; r < n; r++) {
    const cur = new Float64Array(m).fill(NEG), back = new Int16Array(m).fill(-1), c = q[r]!;
    let top = NEG, topAt = -1; // best of prev before j-1, less the gap
    for (let j = 0; j < m; j++) {
      if (j >= 2 && prev[j - 2]! > NEG) { const v = prev[j - 2]!; if (topAt < 0 || v >= top - (j - 2 - topAt) * 0.25) { top = v; topAt = j - 2; } } // a nearer start pays a smaller gap
      if (low[j] !== c) continue;
      const bonus = starts(text, j) ? 12 : 1;
      if (r === 0) { cur[j] = bonus - Math.min(6, j * 0.2); continue; }
      const next = j >= 1 && prev[j - 1]! > NEG ? prev[j - 1]! + 8 : NEG;
      const gap = top > NEG ? top - Math.min(8, 1.5 + (j - topAt) * 0.25) : NEG;
      const v = Math.max(next, gap);
      if (v <= NEG) continue;
      cur[j] = v + bonus; back[j] = next >= gap ? j - 1 : topAt;
    }
    from.push(back); prev = cur;
  }
  let end = -1;
  for (let j = 0; j < m; j++) if (prev[j]! > NEG && (end < 0 || prev[j]! > prev[end]!)) end = j;
  if (end < 0) return null;
  const score = prev[end]!;
  if (score < n * 3.2) return null; // letters strewn about are noise, not a match
  const at: number[] = [];
  for (let r = n - 1, j = end; r >= 0; r--) { at.unshift(j); j = from[r]![j]!; }
  return { score: Math.min(90, 30 + score) + 12 * (n / low.length), at };
}

/** What an item is compared by, kept between keystrokes. `mask` has a bit per letter, which rules most items out at once. */
interface Prepared { name: string; rest: string; mask: number; restLow: string }
const ready = new WeakMap<FindItem, Prepared>();
const maskOf = (s: string): number => { let m = 0; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i) - 97; if (c >= 0 && c < 26) m |= 1 << c; } return m; };
function prepare(item: FindItem): Prepared {
  let p = ready.get(item);
  if (!p) { const name = item.name.toLowerCase(), rest = `${item.note ?? ''} ${item.also ?? ''}`.trim(); p = { name, rest, restLow: rest.toLowerCase(), mask: maskOf(name) }; ready.set(item, p); }
  return p;
}
interface Word { w: string; mask: number }
const wordsOf = (query: string): Word[] => query.toLowerCase().split(/\s+/).filter(Boolean).map(w => ({ w, mask: maskOf(w) }));

/** Every word has to be somewhere: in the name, or at a discount in what is searched with it. */
export const match = (query: string, item: FindItem): Match | null => matchWords(wordsOf(query), item);
function matchWords(words: readonly Word[], item: FindItem): Match | null {
  if (!words.length) return { score: 0, at: [] };
  const p = prepare(item);
  let score = 0, at: number[] = [];
  for (const { w, mask } of words) {
    const inName = (p.mask & mask) === mask ? fuzzy(w, item.name, p.name) : null;
    const i = inName && inName.score >= 100 ? -1 : p.restLow.indexOf(w); // only whole runs outside the name
    const aside = i >= 0 ? 46 + (starts(p.rest, i) ? 14 : 0) : 0;
    if (!inName && !aside) return null;
    if (inName && inName.score >= aside) { score += inName.score; at = at.length ? [...at, ...inName.at] : inName.at; } else score += aside;
  }
  return { score: score / words.length + (item.boost ?? 0), at: words.length > 1 ? [...new Set(at)].sort((a, b) => a - b) : at };
}

export function search<T extends FindItem>(query: string, items: readonly T[]): FindHit<T>[] {
  const out: FindHit<T>[] = [], words = wordsOf(query);
  for (const item of items) { const m = matchWords(words, item); if (m) out.push({ item, score: m.score, at: m.at }); }
  return words.length ? out.sort((a, b) => b.score - a.score) : out; // stable: equal ones keep the order they came in
}

/** Groups in order of their best hit. With nothing typed, the order things came in. */
export function group<T extends FindItem>(query: string, items: readonly T[]): FindGroup<T>[] {
  const typed = query.trim() !== '', hits = search(query, items);
  const by = new Map<FindKind, FindHit<T>[]>();
  for (const h of hits) { const l = by.get(h.item.kind); if (l) l.push(h); else by.set(h.item.kind, [h]); }
  const kinds = ORDER.filter(k => by.has(k));
  if (typed) kinds.sort((a, b) => by.get(b)![0]!.score - by.get(a)![0]!.score || ORDER.indexOf(a) - ORDER.indexOf(b));
  const alone = kinds.length === 1;
  return kinds.map(kind => ({ kind, label: GROUP_LABEL[kind], hits: by.get(kind)!.slice(0, alone ? LIMIT : CAP[kind]) }));
}

/** Sessions and actions whose name has what was typed go before what was said somewhere; everything else after it. */
export function strong(g: FindGroup, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (g.kind === 'session' || g.kind === 'action') && g.hits.some(h => { const n = h.item.name.toLowerCase(); return words.every(w => n.includes(w)); });
}

/** The name cut into plain and matched runs. */
export function runs(text: string, at: readonly number[]): { t: string; on: boolean }[] {
  const out: { t: string; on: boolean }[] = [], set = new Set(at);
  for (let i = 0; i < text.length;) {
    const on = set.has(i);
    let j = i;
    while (j < text.length && set.has(j) === on) j++;
    out.push({ t: text.slice(i, j), on });
    i = j;
  }
  return out;
}
