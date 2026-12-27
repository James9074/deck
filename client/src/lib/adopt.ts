// A server whose id changed says which ids it had before. What this browser kept under an old one moves to the new one.
import { aliases, currentId, present } from './nav.ts';
import { KEY, load, useDeck } from './store.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
/** `host/rest` */
const idPath = (s: string): string => { const i = s.indexOf('/'); return i < 0 ? s : currentId(s.slice(0, i)) + s.slice(i); };
/** Keys that name a server. What the new id already holds is newer. */
function keyed(v: unknown, key: (k: string) => string, value: (x: unknown) => unknown = x => x): unknown {
  const o = obj(v);
  if (!o) return v;
  const out: Obj = {};
  for (const [k, x] of Object.entries(o)) if (key(k) !== k) out[key(k)] = value(x);
  for (const [k, x] of Object.entries(o)) if (key(k) === k) out[k] = value(x);
  return out;
}
const host = (v: unknown): unknown => (typeof v === 'string' ? currentId(v) : v);
/** Panes: every `host` in the tree. */
function panes(v: unknown): unknown {
  const o = obj(v);
  if (!o) return v;
  const c = obj(o.content);
  return { ...o, ...(c ? { content: { ...c, host: host(c.host) } } : {}), ...('a' in o ? { a: panes(o.a), b: panes(o.b) } : {}) };
}
/** What is kept where, and which parts of it name a server. Drafts name theirs in the key alone. */
const PLACES: Record<string, (o: Obj) => Obj> = {
  [KEY]: o => ({ ...o, tab: host(o.tab), layouts: keyed(o.layouts, currentId, panes), focusBy: keyed(o.focusBy, currentId), seen: keyed(o.seen, idPath) }),
  'deck.spawn.v1': o => ({ ...o, host: host(o.host), byHost: keyed(o.byHost, currentId) }),
  'deck.nodes.v1': o => keyed(o, currentId) as Obj,
  'deck.always.v1': o => keyed(o, currentId) as Obj,
  'deck.shell.v1': o => ({ ...o, active: typeof o.active === 'string' ? idPath(o.active) : o.active }),
};
const DRAFT = 'deck.draft.v1:';

/** One draft out of two: the words, and the commands and messages on their way from both. Null when both hold words that differ. */
export function joined(a: string, b: string): string | null {
  let x: Obj, y: Obj;
  try { x = obj(JSON.parse(a))!; y = obj(JSON.parse(b))!; } catch { return null; }
  if (!x || !y) return null;
  const list = (o: Obj, k: string): unknown[] => (Array.isArray(o[k]) ? (o[k] as unknown[]) : []), id = (p: unknown): unknown => obj(p)?.id;
  const holds = (o: Obj): boolean => !!o.text || list(o, 'files').length > 0, at = (o: Obj): number => (typeof o.at === 'number' ? o.at : 0);
  if (holds(x) && holds(y) && (x.text !== y.text || JSON.stringify(x.files) !== JSON.stringify(y.files))) return null;
  const [most, less] = holds(x) ? [x, y] : holds(y) ? [y, x] : at(x) >= at(y) ? [x, y] : [y, x];
  return JSON.stringify({
    ...most, at: Math.max(at(x), at(y)), shell: [...new Set([...list(less, 'shell'), ...list(most, 'shell')])],
    pending: [...list(less, 'pending').filter(p => !list(most, 'pending').some(q => id(q) === id(p))), ...list(most, 'pending')],
  });
}

export function adoptIds(hosts: { id: string; was?: string[] }[]): void {
  present.clear();
  for (const h of hosts) present.add(h.id);
  for (const h of hosts) for (const w of h.was ?? []) if (w !== h.id && !hosts.some(x => x.id === w)) aliases.set(w, h.id);
  if (!aliases.size) return;
  let moved = false;
  try {
    for (const k of Object.keys(localStorage).filter(x => x.startsWith('deck.'))) {
      const raw = localStorage.getItem(k)!, place = PLACES[k];
      if (place) {
        let v = raw;
        try { const o = obj(JSON.parse(raw)); if (o) v = JSON.stringify(place(o)); } catch { /* damaged: left as it is */ }
        if (v !== raw) { localStorage.setItem(k, v); moved = true; }
      } else if (k.startsWith(DRAFT)) {
        const to = DRAFT + idPath(k.slice(DRAFT.length)), there = localStorage.getItem(to), v = there === null ? raw : joined(there, raw);
        if (to === k || v === null) continue; // an old one with words of its own waits until the new one has been sent
        localStorage.setItem(to, v); // a full disk throws here, and the old one stays
        localStorage.removeItem(k);
        moved = true;
      }
    }
    if (moved) { const { tab, layouts, focusBy, seen } = load(localStorage.getItem(KEY)); useDeck.setState({ tab, layouts, focusBy, seen }); }
  } catch { /* private window */ }
}
