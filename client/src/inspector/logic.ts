// The Inspector's reading of the data, without React: turns, trace lanes, phases, images by author, changed files.

import type { AgentStatus, AgentSummary, Diff, DiffHunk, FileTouch, Item, MediaRef, ModelRef, WorkflowSummary } from '@shared/types.ts';
import type { ToolItem } from '../lib/transcript.ts';

/* ------------------------------------------------------------------ turns */

export type UserItem = Extract<Item, { k: 'user' }>;
export interface Turn {
  id: string; // the first message that started it
  heads: UserItem[]; // messages sent together; any of their ids finds the turn
  items: Item[]; // everything after the heads
  steps: ToolItem[];
  start: number;
  end: number; // last thing we know of
  durMs?: number; // recorded length, once it ended
  ended: boolean;
  models: ModelRef[]; // who answered, in order, without repeats
}

/** Messages sent one after another, with no work between them, belong to one turn. */
export function turnsOf(items: readonly Item[]): Turn[] {
  const out: Turn[] = [];
  let cur: Turn | null = null;
  for (const it of items) {
    if (it.k === 'user') {
      if (cur && !cur.items.length) { cur.heads.push(it); cur.end = it.ts; continue; }
      cur = { id: it.id, heads: [it], items: [], steps: [], start: it.ts, end: it.ts, ended: false, models: [] };
      out.push(cur);
      continue;
    }
    if (!cur) continue; // work whose message is on an earlier page
    cur.items.push(it);
    cur.end = Math.max(cur.end, it.ts + (it.k === 'tool' ? it.durMs ?? 0 : 0));
    if (it.k === 'tool') cur.steps.push(it);
    else if (it.k === 'turn') { cur.ended = true; cur.durMs = it.durMs; }
    else if ((it.k === 'say' || it.k === 'thinking') && it.model && !cur.models.some(m => m.id === it.model!.id)) cur.models.push(it.model);
  }
  return out;
}
export const findTurn = (turns: readonly Turn[], id: string): number => turns.findIndex(t => t.heads.some(h => h.id === id));
/** The turn an item belongs to. */
export const turnWith = (turns: readonly Turn[], itemId: string): Turn | undefined => turns.find(t => t.heads.some(h => h.id === itemId) || t.items.some(i => i.id === itemId));

export interface Tally { add: number; del: number; files: number; images: number; failed: number; agents: string[]; workflows: string[] }
export function tally(steps: readonly ToolItem[]): Tally {
  const files = new Set<string>(), images = new Set<string>(), agents: string[] = [], workflows: string[] = [];
  let add = 0, del = 0, failed = 0;
  for (const s of steps) {
    if (s.diff) { add += s.diff.add; del += s.diff.del; files.add(s.diff.path); }
    for (const m of s.media) if (isImage(m)) images.add(m.id);
    if (s.status === 'error') failed++;
    if (s.agentId) agents.push(s.agentId);
    if (s.workflowId) workflows.push(s.workflowId);
  }
  return { add, del, files: files.size, images: images.size, failed, agents, workflows };
}
export const isImage = (m: MediaRef): boolean => m.mime.startsWith('image/');
export const isOpen = (s: ToolItem): boolean => s.status === 'running' || s.status === 'waiting';

/* ------------------------------------------------------------------ trace */

export type StepKind = 'read' | 'edit' | 'command' | 'agent';
export function kindOf(s: Pick<ToolItem, 'tool' | 'agentId' | 'workflowId'>): StepKind {
  if (s.agentId || s.workflowId || /^(Agent|Task|Workflow)$/.test(s.tool)) return 'agent';
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(s.tool)) return 'edit';
  if (/^(Bash|BashOutput|KillShell|PowerShell)$/.test(s.tool)) return 'command';
  return 'read';
}
export interface Mark { id: string; kind: StepKind; failed: boolean; open: boolean; lane: number; start: number; end: number; over: boolean }

/**
 * Every call at its own start and length, in three lanes. A call takes the first lane that is free when it starts, so calls side by side
 * really overlapped. When more than three overlap, the rest share the lane that frees first and say so (`over`).
 */
export function marksOf(steps: readonly ToolItem[], now: number, agents?: ReadonlyMap<string, AgentSummary>): Mark[] {
  const free = [-Infinity, -Infinity, -Infinity], out: Mark[] = [];
  const sorted = [...steps].sort((a, b) => a.ts - b.ts);
  for (const s of sorted) {
    const a = s.agentId ? agents?.get(s.agentId) : undefined;
    const open = isOpen(s) || a?.status === 'running';
    const start = s.ts, end = Math.max(start, open ? now : a?.endedAt ?? start + (s.durMs ?? 0));
    let lane = free.findIndex(f => f <= start);
    const over = lane < 0;
    if (over) lane = free.indexOf(Math.min(...free));
    free[lane] = Math.max(free[lane]!, end);
    out.push({ id: s.id, kind: kindOf(s), failed: s.status === 'error', open, lane, start, end, over });
  }
  return out;
}

const NICE = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 450, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200, 10_800, 14_400, 21_600, 28_800, 43_200, 86_400].map(s => s * 1000);
/** The time the bar covers. While it grows, the end moves in steps, so marks hold still most of the time. */
export function spanOf(marks: readonly Mark[], start: number, end: number, live: boolean): { start: number; end: number } {
  const to = Math.max(end, ...marks.slice(-64).map(m => m.end), start + 1000);
  if (!live) return { start, end: to };
  const len = (to - start) * 1.04, nice = NICE.find(n => n >= len) ?? Math.ceil(len / 3_600_000) * 3_600_000;
  return { start, end: start + nice };
}
/** Marks too close together to tell apart become one, in the color of the longest of them, or of a failure. */
export function mergeMarks(marks: readonly Mark[], span: { start: number; end: number }, most = 240): Mark[] {
  if (marks.length <= most) return [...marks];
  const unit = (span.end - span.start) / most, out: Mark[] = [], last: (Mark | undefined)[] = [], longest: number[] = [];
  for (const m of marks) {
    const p = last[m.lane], len = m.end - m.start;
    if (p && m.start - p.end < unit && (m.end - p.start < unit * 1.5 || (m.kind === p.kind && m.failed === p.failed))) {
      if (m.failed && !p.failed) { p.failed = true; p.id = m.id; }
      if (len > longest[m.lane]!) { longest[m.lane] = len; p.kind = m.kind; if (!p.failed) p.id = m.id; }
      p.end = Math.max(p.end, m.end); p.open ||= m.open;
      continue;
    }
    const c = { ...m }; last[m.lane] = c; longest[m.lane] = len; out.push(c);
  }
  return out;
}

/* ----------------------------------------------------------------- agents */

/** Start order; what has not started comes after, in the order it was planned. Rows therefore never move when they finish. */
export function inStartOrder<T extends { startedAt?: number }>(xs: readonly T[]): T[] {
  return xs.map((x, i) => [x, i] as const).sort(([a, i], [b, j]) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || i - j).map(([x]) => x);
}
export interface Counts { queued: number; running: number; done: number; failed: number; stopped: number }
export function countsOf(agents: readonly { status: AgentStatus }[]): Counts {
  const c: Counts = { queued: 0, running: 0, done: 0, failed: 0, stopped: 0 };
  for (const a of agents) c[a.status]++;
  return c;
}
/** Everything inside an agent, at any depth. */
export function insideOf(agents: readonly AgentSummary[], id: string): AgentSummary[] {
  const kids = new Map<string, AgentSummary[]>();
  for (const a of agents) if (a.parentAgentId) (kids.get(a.parentAgentId) ?? kids.set(a.parentAgentId, []).get(a.parentAgentId)!).push(a);
  const out: AgentSummary[] = [], seen = new Set([id]), walk = (x: string) => { for (const k of kids.get(x) ?? []) if (!seen.has(k.id)) { seen.add(k.id); out.push(k); walk(k.id); } };
  walk(id);
  return out;
}
/** How many agents each agent has inside it, at any depth. */
export function insideCounts(agents: readonly AgentSummary[]): ReadonlyMap<string, number> {
  const by = new Map(agents.map(a => [a.id, a])), out = new Map<string, number>();
  for (const a of agents) for (let p = a.parentAgentId, i = 0; p && i < 32; p = by.get(p)?.parentAgentId, i++) out.set(p, (out.get(p) ?? 0) + 1);
  return out;
}
export interface Phase { title: string; detail?: string; agents: AgentSummary[] }
/** Phases in order, agents in start order, and the agents no phase claims at the end. */
export function phasesOf(w: WorkflowSummary, agents: readonly AgentSummary[]): Phase[] {
  const by = new Map(agents.map(a => [a.id, a])), placed = new Set<string>();
  const pick = (ids: readonly string[]) => inStartOrder(ids.map(id => by.get(id)).filter((a): a is AgentSummary => !!a));
  const out: Phase[] = w.phases.map(p => { for (const id of p.agentIds) placed.add(id); return { title: p.title, detail: p.detail, agents: pick(p.agentIds) }; });
  const rest = pick([...new Set([...w.agentIds, ...agents.filter(a => a.workflowId === w.id).map(a => a.id)])].filter(id => !placed.has(id)));
  if (rest.length) out.push({ title: out.length ? 'Other agents' : 'Agents', agents: rest });
  return out;
}
/** `2 of 3 phases`, only when the plan shows phases that have not started, or the run is over. */
export function phaseProgress(w: WorkflowSummary): string | undefined {
  const total = w.phases.length, begun = w.phases.filter(p => p.agentIds.length).length;
  if (total < 2 || (w.status === 'running' && begun === total)) return undefined;
  return begun === total ? undefined : `${begun} of ${total} phases`;
}

/** Agent transcripts: where the last eight steps begin, by item id, so the fold does not move when more arrive. */
export function foldAt(items: readonly Item[], keep = 8): { from: number; hidden: number } {
  let seen = 0, from = 0;
  for (let i = items.length - 1; i >= 0; i--) if (items[i]!.k === 'tool' && ++seen === keep) { from = i; break; }
  if (seen < keep) return { from: 0, hidden: 0 };
  // show the words that introduced the first visible step
  while (from > 0 && items[from - 1]!.k === 'say') from--;
  let hidden = 0;
  for (let i = 0; i < from; i++) if (items[i]!.k === 'tool') hidden++;
  return hidden ? { from, hidden } : { from: 0, hidden: 0 };
}
/** The call an agent failed on: its last failed one, else its last. */
export function failingStep(items: readonly Item[]): ToolItem | undefined {
  let last: ToolItem | undefined;
  for (let i = items.length - 1; i >= 0; i--) { const x = items[i]!; if (x.k !== 'tool') continue; if (x.status === 'error') return x; last ??= x; }
  return last;
}
/** The last words after the last call: the result, once there will be no more. */
export function resultOf(items: readonly Item[]): Extract<Item, { k: 'say' }> | undefined {
  for (let i = items.length - 1; i >= 0; i--) { const x = items[i]!; if (x.k === 'say' && x.md.trim()) return x; if (x.k === 'tool' && x.tool !== 'StructuredOutput') return undefined; }
  return undefined;
}

/* ----------------------------------------------------------------- images */

export interface ImageCell { key: string; media: MediaRef; versions: number; batch?: MediaRef[]; folder?: string }
/** One cell per path, at its newest version. More than 20 from one call is one cell. */
export function cellsOf(media: readonly MediaRef[]): ImageCell[] {
  const perCall = new Map<string, number>();
  for (const m of media) if (m.itemId) perCall.set(m.itemId, (perCall.get(m.itemId) ?? 0) + 1);
  const at = new Map<string, number>(), out: ImageCell[] = [];
  for (const m of media) {
    const big = m.itemId && perCall.get(m.itemId)! > 20 ? `call:${m.itemId}` : undefined;
    const key = big ?? (m.path ? `path:${m.path}` : `id:${m.id}`), i = at.get(key);
    if (i === undefined) { at.set(key, out.length); out.push({ key, media: m, versions: 1, ...(big ? { batch: [m], folder: folderName(m.path) } : {}) }); }
    else if (big) { out[i]!.batch!.push(m); out[i]!.media = m; }
    else { const c = out[i]!; out[i] = { ...c, media: m, versions: c.versions + 1 }; }
  }
  return out;
}
const folderName = (p: string | undefined): string => p?.split('/').slice(0, -1).pop() || 'Images';

export interface ImageGroup { key: string; agent?: AgentSummary; agentId?: string; how: 'agent' | 'session' | 'you' | 'seen'; cells: ImageCell[] }
/**
 * Images by who made them, oldest group first; what is new goes in one last group, so nothing above it ever moves.
 */
export function groupImages(media: readonly MediaRef[], agents: readonly AgentSummary[], isNew: (m: MediaRef) => boolean): { groups: ImageGroup[]; fresh: ImageCell[] } {
  const images = media.filter(isImage).sort((a, b) => a.ts - b.ts), by = new Map<string, MediaRef[]>(), fresh: MediaRef[] = [];
  for (const m of images) {
    if (isNew(m)) { fresh.push(m); continue; }
    const key = m.how === 'pasted' || m.origin === 'upload' ? 'you' : m.how === 'seen' && !m.itemId ? 'seen' : m.source.agentId ? `a:${m.source.agentId}` : 'session';
    (by.get(key) ?? by.set(key, []).get(key)!).push(m);
  }
  const order = inStartOrder(agents), groups: ImageGroup[] = [];
  const add = (key: string, g: Omit<ImageGroup, 'key' | 'cells'>) => { const ms = by.get(key); if (ms?.length) groups.push({ key, ...g, cells: cellsOf(ms) }); by.delete(key); };
  add('you', { how: 'you' }); add('session', { how: 'session' });
  for (const a of order) add(`a:${a.id}`, { how: 'agent', agent: a, agentId: a.id });
  for (const k of [...by.keys()]) if (k.startsWith('a:')) add(k, { how: 'agent', agentId: k.slice(2) });
  add('seen', { how: 'seen' });
  return { groups, fresh: cellsOf(fresh) };
}

/** Whose work a target shows: one agent, all of a workflow's agents, or everything. */
export function scopeIds(t: { agentId?: string; workflowId?: string }, agents: readonly AgentSummary[]): ReadonlySet<string> | null {
  if (t.agentId) return new Set([t.agentId, ...insideOf(agents, t.agentId).map(a => a.id)]);
  if (t.workflowId) return new Set(agents.filter(a => a.workflowId === t.workflowId).map(a => a.id));
  return null;
}
export const inScope = (scope: ReadonlySet<string> | null, agentId: string | undefined): boolean => !scope || (!!agentId && scope.has(agentId));

/* ---------------------------------------------------------------- changes */

const WRITES = new Set<FileTouch['op']>(['edit', 'write', 'create', 'delete', 'shell']);
export const isChange = (f: FileTouch): boolean => WRITES.has(f.op);

export interface ChangeRow { path: string; display: string; add: number; del: number; created?: boolean; net?: Diff; touch?: FileTouch; by: (string | undefined)[] /* agent ids; undefined is the session itself */ }
export interface ChangeSet { net: ChangeRow[]; clean: ChangeRow[]; recorded: ChangeRow[]; add: number; del: number; basis: 'git' | 'recorded' }

/**
 * Net diff from the box first; then touched files git calls clean; then files outside the repository, which only the record knows.
 * Without git everything comes from the record.
 */
export function changeSet(o: { net?: readonly Diff[]; gitRoot?: string; files: readonly FileTouch[]; scope: ReadonlySet<string> | null; only?: string | null /* agent id, '' for the session itself */; touchedOnly?: boolean /* `files` is a part of the session's */ }): ChangeSet {
  const touched = o.files.filter(isChange), by = new Map(touched.map(f => [f.path, f]));
  const who = (f: FileTouch | undefined): (string | undefined)[] => [...new Set(f?.sources.map(s => s.agentId) ?? [])];
  const wanted = (f: FileTouch | undefined): boolean => {
    const ids = who(f);
    if (o.scope && !ids.some(x => x !== undefined && o.scope!.has(x))) return false;
    return o.only === undefined || o.only === null || ids.some(x => (x ?? '') === o.only);
  };
  const open = !o.touchedOnly && o.scope === null && (o.only === undefined || o.only === null);
  const git = o.net !== undefined && o.gitRoot !== undefined;
  const net: ChangeRow[] = !git && !o.net?.length ? [] : (o.net ?? []).map(d => ({ path: d.path, display: d.display, add: d.add, del: d.del, created: d.created, net: d, touch: by.get(d.path), by: who(by.get(d.path)) })).filter(r => open || (r.touch && wanted(r.touch)));
  const have = new Set((o.net ?? []).map(d => d.path)), clean: ChangeRow[] = [], recorded: ChangeRow[] = [];
  for (const f of touched) {
    if (have.has(f.path) || !wanted(f)) continue;
    const row: ChangeRow = { path: f.path, display: f.display, add: f.add, del: f.del, created: f.op === 'create', touch: f, by: who(f) };
    if (git && within(f.path, o.gitRoot!)) clean.push(row); else recorded.push(row);
  }
  const total = git ? net : recorded;
  return { net, clean, recorded, add: total.reduce((n, r) => n + r.add, 0), del: total.reduce((n, r) => n + r.del, 0), basis: git ? 'git' : 'recorded' };
}
export const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

/** Files touched under a folder, newest last, for the top of a listing. */
export const touchedIn = (files: readonly FileTouch[], dir: string): FileTouch[] => files.filter(f => within(f.path, dir) && f.path !== dir);

/** Lines of a unified hunk with their numbers on both sides. */
export interface DiffLine { c: ' ' | '+' | '-'; text: string; old?: number; new?: number }
export function diffLines(h: DiffHunk): DiffLine[] {
  let o = h.oldStart, n = h.newStart;
  return h.lines.map(l => {
    const c = l[0] === '+' ? '+' : l[0] === '-' ? '-' : ' ', text = l.slice(1);
    return c === '+' ? { c, text, new: n++ } : c === '-' ? { c, text, old: o++ } : { c, text, old: o++, new: n++ };
  });
}

/* ------------------------------------------------------------------ model */

export interface Answer { turn: string; ts: number; head: string; models: ModelRef[]; live: boolean }
export function answersOf(turns: readonly Turn[], working: boolean): Answer[] {
  return turns.map((t, i) => ({ turn: t.id, ts: t.start, head: firstLine(t.heads.at(-1)?.text ?? ''), models: t.models, live: working && i === turns.length - 1 && !t.ended }));
}
export const firstLine = (s: string): string => s.split('\n').find(l => l.trim())?.trim() ?? '';

/* ------------------------------------------------------------------- text */

const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
/** Terminal colors and other control characters out; carriage returns keep what was last written on the line. */
export function plainOutput(s: string): string {
  return s.replace(ANSI, '').replace(/\r\n/g, '\n').split('\n').map(l => (l.includes('\r') ? l.slice(l.lastIndexOf('\r', l.length - 2) + 1).replace(/\r$/, '') : l)).join('\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}
export function linesOf(s: string): string[] { const a = s.split('\n'); if (a.length > 1 && a.at(-1) === '') a.pop(); return a; }
/** First lines of a call's output for its row. */
export function preview(text: string, most: number): { lines: string[]; more: number } {
  const all = linesOf(plainOutput(text)).filter((l, i, a) => l.trim() || (i > 0 && i < a.length - 1));
  return { lines: all.slice(0, most).map(l => (l.length > 400 ? `${l.slice(0, 399)}…` : l)), more: Math.max(0, all.length - most) };
}
export const clip = (l: string, most = 2000): string => (l.length > most ? `${l.slice(0, most)}…` : l);

/** A length for a row: short, and calm while it counts. */
export function brief(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return s < 1 ? '<1 s' : `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} m` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} m` : `${m / 60} h`;
}

/** A link worth following: web addresses only. */
export function webUrl(u: string | undefined): string | undefined {
  if (!u) return undefined;
  try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : undefined; } catch { return undefined; }
}

/** Prose and code blocks of a message, in order. */
export function splitFences(md: string): ({ k: 'md'; text: string } | { k: 'code'; text: string; lang?: string })[] {
  const out: ReturnType<typeof splitFences> = [], lines = md.split('\n');
  let buf: string[] = [];
  const flush = () => { const text = buf.join('\n').trim(); if (text) out.push({ k: 'md', text }); buf = []; };
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9+#_-]{0,20})[^`]*$/.exec(lines[i]!);
    if (!open) { buf.push(lines[i]!); continue; }
    const body: string[] = [], close = new RegExp(`^ {0,3}${open[1]![0] === '~' ? '~' : '`'}{${open[1]!.length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j]!)) body.push(lines[j++]!);
    flush();
    out.push({ k: 'code', text: body.join('\n'), lang: open[2] || undefined });
    i = j;
  }
  flush();
  return out;
}

export type InputPart = { k: 'line'; name: string; value: string } | { k: 'block'; name: string; text: string; lang?: string };
/** A call's input as labeled lines and blocks. */
export function inputParts(tool: string, input: unknown): InputPart[] {
  if (input === null || input === undefined) return [];
  if (typeof input !== 'object') return [{ k: 'block', name: '', text: String(input) }];
  const out: InputPart[] = [];
  for (const [name, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === undefined || v === null || v === '') continue;
    const text = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v);
    if (text.includes('\n') || text.length > 80 || name === 'command') out.push({ k: 'block', name, text, lang: name === 'command' && /Bash|Shell/.test(tool) ? 'bash' : typeof v === 'object' ? 'json' : undefined });
    else out.push({ k: 'line', name, value: text });
  }
  return out;
}
