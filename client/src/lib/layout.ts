// The pane layout: a split tree. Pure. Panes are drawn by absolute rectangles keyed by leaf id, so changing the layout never
// remounts a pane.

export type Content =
  | { type: 'chat'; host: string; sid: string; agentId?: string /* the conversation of one of its agents, in its place */ }
  | { type: 'term'; host: string; sid: string } // the session's raw terminal
  | { type: 'shell'; host: string; id: string }
  | { type: 'file'; host: string; path: string }
  | { type: 'inspect'; host: string; sid: string; ref: string }; // a promoted inspector; ref is an inspector address

export type Leaf = { kind: 'leaf'; id: string; content: Content | null };
export type Split = { kind: 'split'; id: string; dir: 'row' | 'col'; ratio: number; a: Node; b: Node };
export type Node = Leaf | Split;

export type Edge = 'left' | 'right' | 'top' | 'bottom';
export type Zone = Edge | 'center';
export interface Rect { x: number; y: number; w: number; h: number }
export interface Gutter { splitId: string; dir: 'row' | 'col'; rect: Rect; area: Rect; ratio: number; min: number; max: number }

export const MAX_PANES = 6;
/** Sizes in pixels on screen. They follow the interface size; store.ts keeps them current. Under a finger the header and the message box are taller. */
export let MIN_W = 340, MIN_H = 240, STACK_H = 340, GUTTER = 8;
export function setScale(u: number, coarse = false): void { MIN_W = Math.round(340 * u); MIN_H = Math.round((coarse ? 320 : 240) * u); STACK_H = Math.round((coarse ? 400 : 340) * u); GUTTER = Math.round(8 * u); }

let seq = 0;
export const newId = (): string => `p${Date.now().toString(36)}${(seq++).toString(36)}`;
export const leaf = (content: Content | null = null, id = newId()): Leaf => ({ kind: 'leaf', id, content });
export const split = (dir: 'row' | 'col', a: Node, b: Node, ratio = 0.5, id = newId()): Split => ({ kind: 'split', id, dir, ratio, a, b });

export function leaves(n: Node): Leaf[] { return n.kind === 'leaf' ? [n] : [...leaves(n.a), ...leaves(n.b)]; }
export const findLeaf = (n: Node, id: string): Leaf | undefined => leaves(n).find(l => l.id === id);

export function sameContent(a: Content | null, b: Content | null): boolean {
  if (!a || !b || a.type !== b.type || a.host !== b.host) return false;
  if ((a.type === 'chat' || a.type === 'term') && (b.type === 'chat' || b.type === 'term')) return a.sid === b.sid;
  if (a.type === 'shell' && b.type === 'shell') return a.id === b.id;
  if (a.type === 'file' && b.type === 'file') return a.path === b.path;
  if (a.type === 'inspect' && b.type === 'inspect') return a.sid === b.sid && a.ref === b.ref;
  return false;
}
/** What is on screen is the same: not only the session, also which of its conversations. */
export const sameView = (a: Content | null, b: Content | null): boolean => sameContent(a, b) && (a!.type !== 'chat' || b!.type !== 'chat' || a!.agentId === b!.agentId);
export const findContent = (n: Node, c: Content): Leaf | undefined => leaves(n).find(l => sameContent(l.content, c));

function map(n: Node, id: string, fn: (n: Node) => Node): Node {
  if (n.id === id) return fn(n);
  if (n.kind === 'leaf') return n;
  const a = map(n.a, id, fn), b = map(n.b, id, fn);
  return a === n.a && b === n.b ? n : { ...n, a, b };
}

export const setContent = (n: Node, leafId: string, content: Content | null): Node => map(n, leafId, x => (x.kind === 'leaf' ? { ...x, content } : x));
export const setRatio = (n: Node, splitId: string, ratio: number): Node => map(n, splitId, x => (x.kind === 'split' ? { ...x, ratio: Math.min(0.95, Math.max(0.05, ratio)) } : x));

export function splitLeaf(n: Node, leafId: string, edge: Edge, content: Content | null, id = newId()): Node {
  if (leaves(n).length >= MAX_PANES) return n;
  return map(n, leafId, x => {
    const fresh = leaf(content, id), dir = edge === 'left' || edge === 'right' ? 'row' : 'col';
    return edge === 'left' || edge === 'top' ? split(dir, fresh, x) : split(dir, x, fresh);
  });
}

/** Closing gives the space to the sibling. The last pane empties instead of closing. */
export function close(n: Node, leafId: string): Node {
  if (n.kind === 'leaf') return n.id === leafId ? { ...n, content: null } : n;
  if (n.a.kind === 'leaf' && n.a.id === leafId) return n.b;
  if (n.b.kind === 'leaf' && n.b.id === leafId) return n.a;
  const a = close(n.a, leafId), b = close(n.b, leafId);
  return a === n.a && b === n.b ? n : { ...n, a, b };
}

/** Move a pane: center swaps contents, edges re-dock it beside the target. Keeps the leaf id so the pane is not remounted. */
export function move(n: Node, fromId: string, toId: string, zone: Zone): Node {
  if (fromId === toId) return n;
  const from = findLeaf(n, fromId), to = findLeaf(n, toId);
  if (!from || !to) return n;
  if (zone === 'center') {
    // swap places in the tree rather than contents: each pane keeps its id and its DOM
    const marker = newId();
    const step1 = map(n, fromId, () => leaf(null, marker));
    const step2 = map(step1, toId, () => from);
    return map(step2, marker, () => to);
  }
  if (n.kind === 'leaf') return n;
  const without = close(n, fromId);
  return map(without, toId, x => {
    const dir = zone === 'left' || zone === 'right' ? 'row' : 'col';
    return zone === 'left' || zone === 'top' ? split(dir, from, x) : split(dir, x, from);
  });
}

/** Nothing twice: two boxes on one draft would overwrite each other. The UI never does this, an address or an old save can. */
export function unique(n: Node): Node {
  const seen: Content[] = [];
  return leaves(n).reduce((x, l) => {
    if (!l.content) return x;
    if (seen.some(c => sameContent(c, l.content))) return close(x, l.id);
    seen.push(l.content);
    return x;
  }, n);
}

/* --------------------------------------------------------------- geometry */

/** Smallest size a subtree can take. */
export function minSize(n: Node, g = GUTTER): { w: number; h: number } {
  if (n.kind === 'leaf') return { w: MIN_W, h: MIN_H };
  const a = minSize(n.a, g), b = minSize(n.b, g);
  return n.dir === 'row' ? { w: a.w + g + b.w, h: Math.max(a.h, b.h) } : { w: Math.max(a.w, b.w), h: a.h + g + b.h };
}

/** The ratio to use inside `area`, so both sides keep their minimum when there is room for that. */
export function bounds(s: Split, area: Rect, g = GUTTER): { min: number; max: number; ratio: number } {
  const total = Math.max(1, (s.dir === 'row' ? area.w : area.h) - g);
  const a = minSize(s.a, g), b = minSize(s.b, g);
  const needA = s.dir === 'row' ? a.w : a.h, needB = s.dir === 'row' ? b.w : b.h;
  if (needA + needB > total) { const r = needA / (needA + needB); return { min: r, max: r, ratio: r }; } // too small for both: share fairly
  const min = needA / total, max = 1 - needB / total;
  return { min, max, ratio: Math.min(max, Math.max(min, s.ratio)) };
}

export interface Geometry { panes: Map<string, Rect>; gutters: Gutter[] }

export function compute(n: Node, area: Rect, g = GUTTER, out: Geometry = { panes: new Map(), gutters: [] }): Geometry {
  if (n.kind === 'leaf') { out.panes.set(n.id, area); return out; }
  const { min, max, ratio } = bounds(n, area, g);
  if (n.dir === 'row') {
    const aw = Math.round((area.w - g) * ratio);
    compute(n.a, { ...area, w: aw }, g, out);
    out.gutters.push({ splitId: n.id, dir: 'row', rect: { x: area.x + aw, y: area.y, w: g, h: area.h }, area, ratio, min, max });
    compute(n.b, { x: area.x + aw + g, y: area.y, w: area.w - g - aw, h: area.h }, g, out);
  } else {
    const ah = Math.round((area.h - g) * ratio);
    compute(n.a, { ...area, h: ah }, g, out);
    out.gutters.push({ splitId: n.id, dir: 'col', rect: { x: area.x, y: area.y + ah, w: area.w, h: g }, area, ratio, min, max });
    compute(n.b, { x: area.x, y: area.y + ah + g, w: area.w, h: area.h - g - ah }, g, out);
  }
  return out;
}

/** Which drop zones a pane of this size can offer. */
export function zonesFor(r: Rect, paneCount: number, moving = false, g = GUTTER): Zone[] {
  const z: Zone[] = ['center'];
  if (paneCount >= MAX_PANES && !moving) return z;
  if (r.w >= MIN_W * 2 + g) z.push('left', 'right');
  if (r.h >= MIN_H * 2 + g) z.push('top', 'bottom');
  return z;
}

/** The zone under a point inside a pane: the outer 24% of each side, else the middle. */
export function zoneAt(r: Rect, x: number, y: number, allowed: Zone[]): Zone {
  const fx = (x - r.x) / Math.max(1, r.w), fy = (y - r.y) / Math.max(1, r.h), m = 0.24;
  const d: [Edge, number][] = [['left', fx], ['right', 1 - fx], ['top', fy], ['bottom', 1 - fy]];
  const near = d.filter(([e, v]) => v < m && allowed.includes(e)).sort((p, q) => p[1] - q[1])[0];
  return near ? near[0] : 'center';
}

/** Where the dropped pane will land. */
export function previewRect(r: Rect, zone: Zone, g = GUTTER): Rect {
  const hw = Math.round((r.w - g) / 2), hh = Math.round((r.h - g) / 2);
  switch (zone) {
    case 'left': return { ...r, w: hw };
    case 'right': return { x: r.x + r.w - hw, y: r.y, w: hw, h: r.h };
    case 'top': return { ...r, h: hh };
    case 'bottom': return { x: r.x, y: r.y + r.h - hh, w: r.w, h: hh };
    default: return r;
  }
}

/** The best place for "open beside": the widest pane that can still split, else undefined (replace instead). */
export function roomFor(n: Node, area: Rect, prefer: 'row' | 'col', focusId?: string): { leafId: string; edge: Edge } | undefined {
  const geo = compute(n, area), all = leaves(n);
  if (all.length >= MAX_PANES) return undefined;
  const order = [...all].sort((p, q) => (p.id === focusId ? -1 : q.id === focusId ? 1 : geo.panes.get(q.id)!.w * geo.panes.get(q.id)!.h - geo.panes.get(p.id)!.w * geo.panes.get(p.id)!.h));
  for (const dir of prefer === 'row' ? (['row', 'col'] as const) : (['col', 'row'] as const)) {
    for (const l of order) {
      const z = zonesFor(geo.panes.get(l.id)!, all.length);
      if (dir === 'row' && z.includes('right')) return { leafId: l.id, edge: 'right' };
      if (dir === 'col' && z.includes('bottom')) return { leafId: l.id, edge: 'bottom' };
    }
  }
  return undefined;
}

/* ------------------------------------------------------------ persistence */

/** Parse a saved layout. Anything malformed is dropped rather than trusted. */
export function parse(v: unknown, depth = 0): Node | null {
  if (!v || typeof v !== 'object' || depth > 8) return null;
  const o = v as Record<string, unknown>;
  if (o.kind === 'leaf' && typeof o.id === 'string') return { kind: 'leaf', id: o.id, content: parseContent(o.content) };
  if (o.kind === 'split' && typeof o.id === 'string' && (o.dir === 'row' || o.dir === 'col')) {
    const a = parse(o.a, depth + 1), b = parse(o.b, depth + 1);
    if (!a || !b) return a ?? b;
    return { kind: 'split', id: o.id, dir: o.dir, ratio: typeof o.ratio === 'number' && Number.isFinite(o.ratio) ? Math.min(0.95, Math.max(0.05, o.ratio)) : 0.5, a, b };
  }
  return null;
}
function parseContent(v: unknown): Content | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>, s = (k: string) => typeof o[k] === 'string';
  if (!s('host')) return null;
  if (o.type === 'chat' && s('sid')) return { type: 'chat', host: o.host as string, sid: o.sid as string, ...(s('agentId') && o.agentId ? { agentId: o.agentId as string } : {}) };
  if (o.type === 'term' && s('sid')) return { type: 'term', host: o.host as string, sid: o.sid as string };
  if (o.type === 'shell' && s('id')) return { type: 'shell', host: o.host as string, id: o.id as string };
  if (o.type === 'file' && s('path')) return { type: 'file', host: o.host as string, path: o.path as string };
  if (o.type === 'inspect' && s('sid') && s('ref')) return { type: 'inspect', host: o.host as string, sid: o.sid as string, ref: o.ref as string };
  return null;
}
