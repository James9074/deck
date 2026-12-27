// Transcript state for one source (a session's main thread or one agent), and the calm reading of it: runs of steps collapse into
// one activity line, agents into one card, a workflow into one line, and each run shows at most one picture.

import { deckSays, isListOnly, type DeckSays } from '@shared/move.ts';
import { useMemo, useSyncExternalStore } from 'react';
import type { AgentSummary, Item, MediaRef, ModelRef, ServerMsg, SourceRef, TranscriptDelta, TranscriptPage, WorkflowSummary } from '@shared/types.ts';
import { api } from './api.ts';
import { socketFor } from './deck.ts';

export type ToolItem = Extract<Item, { k: 'tool' }>;
export type UserItem = Extract<Item, { k: 'user' }>;

/* ------------------------------------------------------------------ state */

export interface TranscriptState { items: Item[]; hasEarlier: boolean; cursor?: string; loading: boolean; error?: string; rev: number; fresh?: boolean /* as the server has it, since this was opened; what is kept from before may be old */ }

const BLANK: TranscriptState = { items: [], hasEarlier: false, loading: true, rev: -1 };

export function fromPage(p: TranscriptPage): TranscriptState { return { items: p.items, hasEarlier: p.hasEarlier, cursor: p.earlierCursor, loading: false, rev: p.rev, fresh: true }; }

/** Apply a live change. Items keep their place; unknown ones append at the end, because file order is the truth. */
export function applyDelta(s: TranscriptState, d: TranscriptDelta): TranscriptState {
  if (d.rev <= s.rev) return s;
  const items = s.items.slice();
  let at: Map<string, number> | null = null;
  for (const u of d.upsert) {
    // a change is nearly always near the end, so look there before indexing three thousand items
    let i = -1;
    for (let j = items.length - 1, stop = Math.max(0, items.length - 40); j >= stop; j--) if (items[j]!.id === u.id) { i = j; break; }
    if (i < 0) { at ??= new Map(items.map((x, n) => [x.id, n])); i = at.get(u.id) ?? -1; }
    if (i >= 0) items[i] = u; else { at?.set(u.id, items.length); items.push(u); }
  }
  const gone = d.remove?.length ? new Set(d.remove) : null;
  return { ...s, rev: d.rev, items: gone ? items.filter(x => !gone.has(x.id)) : items };
}
export function prepend(s: TranscriptState, p: TranscriptPage): TranscriptState {
  const have = new Set(s.items.map(x => x.id));
  return { ...s, items: [...p.items.filter(x => !have.has(x.id)), ...s.items], hasEarlier: p.hasEarlier, cursor: p.earlierCursor, loading: false, error: undefined };
}
/** After a reconnect the server sends the latest page again; keep what was already scrolled back to. */
export function mergePage(old: TranscriptState, p: TranscriptPage): TranscriptState {
  const first = p.items[0], i = first ? old.items.findIndex(x => x.id === first.id) : -1;
  return i > 0 ? { ...fromPage(p), items: [...old.items.slice(0, i), ...p.items], hasEarlier: old.hasEarlier, cursor: old.cursor } : fromPage(p);
}

/* ---------------------------------------------------------------- sources */

const PAINT_MS = 250; // four paints a second at most
const PAGE = 200, KEEP_IDLE = 12, LINGER_MS = 4000;

/**
 * One shared copy of a transcript. Every reader of the same source shares it, so a late joiner never depends on a replay of old
 * deltas, and coming back to a session paints what the browser already holds.
 */
class Source {
  state: TranscriptState = BLANK;
  idleSince = 0;
  readonly host: string;
  readonly src: SourceRef;
  private readers = new Set<() => void>();
  private off?: () => void;
  private queue: TranscriptDelta[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private bye?: ReturnType<typeof setTimeout>;
  private last = 0;
  private flight?: Promise<void>;

  constructor(host: string, src: SourceRef) { this.host = host; this.src = src; }

  get = (): TranscriptState => this.state;
  get active(): boolean { return this.readers.size > 0 || !!this.off; }

  subscribe = (cb: () => void): (() => void) => {
    clearTimeout(this.bye);
    this.readers.add(cb);
    if (!this.off) this.open();
    return () => {
      if (!this.readers.delete(cb) || this.readers.size) return;
      this.bye = setTimeout(() => { this.close(); this.idleSince = Date.now(); prune(); }, LINGER_MS);
    };
  };

  private open(): void {
    const { sid, agentId } = this.src;
    this.off = socketFor(this.host)?.subscribe({ c: 'transcript', sid, ...(agentId ? { agentId } : {}) }, m => this.receive(m));
    if (!this.off) this.set({ ...this.state, loading: false, fresh: true, error: this.state.items.length ? undefined : 'Can’t reach this host' });
  }
  private close(): void { this.off?.(); this.off = undefined; this.state = { ...this.state, fresh: false }; clearTimeout(this.timer); this.timer = undefined; this.queue = []; }
  private set(s: TranscriptState): void { if (s === this.state) return; this.state = s; for (const r of [...this.readers]) r(); }

  private receive(m: Exclude<ServerMsg, { t: 'hello' } | { t: 'pong' }>): void {
    if (m.t === 'transcript') { this.queue = []; this.set(mergePage(this.state, m.page)); }
    else if (m.t === 'delta') { this.queue.push(m.delta); this.timer ??= setTimeout(this.flush, Math.max(0, PAINT_MS - (Date.now() - this.last))); }
    else if (m.t === 'error') this.set({ ...this.state, loading: false, fresh: true, error: m.message });
  }
  private flush = (): void => {
    this.timer = undefined;
    this.last = Date.now();
    let s = this.state;
    for (const d of this.queue) s = applyDelta(s, d);
    this.queue = [];
    this.set(s);
  };

  /** Whoever asks while one is on its way waits for that one. */
  loadEarlier = (limit = PAGE): Promise<void> => (this.flight ??= this.load(limit).finally(() => { this.flight = undefined; }));
  private async load(limit: number): Promise<void> {
    const at = this.state.cursor;
    if (!this.state.hasEarlier) return;
    this.set({ ...this.state, loading: true, error: undefined });
    try {
      const p = await api.page(this.host, this.src, { before: at, limit });
      if (this.state.cursor === at) this.set(prepend(this.state, p)); // a reconnect may have replaced everything meanwhile
    } catch (e) { this.set({ ...this.state, loading: false, error: (e as Error).message }); }
    if (this.state.loading) this.set({ ...this.state, loading: false });
  }

  /** Ask again after an error. With something on screen it is the earlier page that failed; otherwise it is the first one. */
  retry = async (): Promise<void> => {
    if (this.state.items.length) return this.loadEarlier();
    this.set({ ...this.state, loading: true, error: undefined });
    if (!this.off && this.readers.size) { this.open(); if (!this.off) return; }
    try { const p = await api.page(this.host, this.src, { limit: PAGE }); this.set(mergePage(this.state, p)); } catch (e) { this.set({ ...this.state, loading: false, error: (e as Error).message }); }
  };
}

const sources = new Map<string, Source>();
function sourceFor(host: string, sid: string, agentId?: string): Source {
  const key = `${host}\n${sid}\n${agentId ?? ''}`;
  let s = sources.get(key);
  if (!s) { s = new Source(host, agentId ? { sid, agentId } : { sid }); sources.set(key, s); }
  return s;
}
/** What the browser has of a conversation now, without asking for more. */
export const itemsOf = (host: string, sid: string): readonly Item[] => sources.get(`${host}\n${sid}\n`)?.get().items ?? [];
function prune(): void {
  const idle = [...sources].filter(([, s]) => !s.active).sort((a, b) => b[1].idleSince - a[1].idleSince);
  for (const [k] of idle.slice(KEEP_IDLE)) sources.delete(k);
}

export function useTranscript(host: string, src: SourceRef): TranscriptState & { loadEarlier: (limit?: number) => Promise<void>; retry: () => Promise<void> } {
  const { sid, agentId } = src;
  const source = useMemo(() => sourceFor(host, sid, agentId), [host, sid, agentId]);
  const state = useSyncExternalStore(source.subscribe, source.get);
  return useMemo(() => ({ ...state, loadEarlier: source.loadEarlier, retry: source.retry }), [state, source]);
}

/* ---------------------------------------------------------------- reading */

export type Block =
  | { k: 'user'; id: string; ts: number; item: UserItem; showTime: boolean }
  | { k: 'say'; id: string; ts: number; item: Extract<Item, { k: 'say' }> }
  | { k: 'deck'; id: string; ts: number; text: string; says?: DeckSays /* none: Claude's answer to it */ }
  | { k: 'group'; id: string; ts: number; steps: ToolItem[]; running: boolean; failed: number; durMs: number }
  | { k: 'agents'; id: string; ts: number; steps: ToolItem[] } // Agent/Task calls made together
  | { k: 'workflow'; id: string; ts: number; step: ToolItem }
  | { k: 'picture'; id: string; ts: number; media: MediaRef; all: MediaRef[] /* of its run */; from: string }
  | { k: 'sent'; id: string; ts: number; item: ToolItem } // files for the person: said to them, so it is no step
  | { k: 'event'; id: string; ts: number; item: Extract<Item, { k: 'event' }> }
  | { k: 'shell'; id: string; ts: number; item: Extract<Item, { k: 'shell' }> }
  | { k: 'question'; id: string; ts: number; item: Extract<Item, { k: 'question' }> }
  | { k: 'todo'; id: string; ts: number; item: Extract<Item, { k: 'todo' }> };

const isAgent = (t: ToolItem): boolean => !!t.agentId || t.tool === 'Agent' || t.tool === 'Task';
const isRun = (t: ToolItem): boolean => !!t.workflowId || t.tool === 'Workflow';
const isLive = (t: ToolItem): boolean => t.status === 'running' || t.status === 'waiting';
export const isImage = (m: MediaRef): boolean => m.mime.startsWith('image/');

/** Bookkeeping calls that would only add noise at rest. They still appear in the step list. */
export const HIDDEN: ReadonlySet<string> = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ToolSearch', 'ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion']);

/** Files that reached the person. A send that failed, or is on its way, is a step like any other. */
export const isSent = (t: ToolItem): boolean => t.tool === 'SendUserFile' && t.status === 'ok' && t.files.length > 0;
/** A server that was not updated yet says only which files. */
export const filesSent = (t: ToolItem): { path: string; bytes?: number }[] => { const by = new Map((t.sent?.files ?? t.files.map(path => ({ path }))).map(f => [f.path, f])); return [...by.values()]; };
/** The deck can show what is in it; of anything else it could only say so. No ending: Makefile and the like. */
export const opensHere = (path: string): boolean => /(^|\/)\.?[^./]+$|\.(md|markdown|txt|log|csv|tsv|jsonl?|ya?ml|toml|xml|html?|css|[cm]?[jt]sx?|py|sh|bash|zsh|ps1|c|h|cc|cpp|hpp|ino|rs|go|java|kt|swift|rb|php|lua|sql|ini|conf|cfg|diff|patch|gcode|nc|scad|svg|png|jpe?g|gif|webp|avif|bmp)$/i.test(path);

/** What browsers play, or may. One that cannot says so, and then it is a file like any other. */
export const isVideo = (path: string): boolean => /\.(mp4|m4v|mov|webm|mkv)$/i.test(path);

const imagesOf = (steps: readonly ToolItem[]): MediaRef[] => steps.flatMap(s => s.media).filter(m => isImage(m) && m.how !== 'pasted');
/** Best picture of a run: the last image it wrote, else the last it read. Pasted images already show with the message. */
export function pictureOf(steps: readonly ToolItem[]): MediaRef | undefined {
  const all = imagesOf(steps);
  return all.filter(m => m.how === 'written' || m.how === 'sent').at(-1) ?? all.filter(m => m.how === 'read').at(-1);
}

/** The newest pictures of a run, each file once, as long as `widest` of them (their shapes added up) fits in a row. */
export function picturesIn(all: readonly MediaRef[], most = 3, widest = 4.8): MediaRef[] {
  const made = all.filter(m => m.how === 'written' || m.how === 'sent'), from = made.length ? made : all.filter(m => m.how === 'read');
  const out: MediaRef[] = [], seen = new Set<string>();
  let sum = 0;
  for (let i = from.length - 1; i >= 0; i--) { // the newest first, of each file its newest
    const m = from[i]!, key = m.path ?? m.id;
    if (seen.has(key)) continue;
    seen.add(key);
    sum += shapeOf(m);
    if (out.length === most || (out.length && sum > widest)) break;
    out.unshift(m);
  }
  return out;
}
/** How wide for its height. */
export const shapeOf = (m: Pick<MediaRef, 'w' | 'h'>): number => (m.w && m.h ? m.w / m.h : 1.5);

/** One turn's items to blocks. `open`: the turn is still running, so its last run has no picture yet and no line for a call in flight. */
function turnBlocks(items: readonly Item[], open: boolean, soon: boolean): Block[] {
  const out: Block[] = [];
  let steps: ToolItem[] = [], todo = null as Extract<Block, { k: 'todo' }> | null;
  const flush = (ended: boolean, shows = false /* what follows has pictures of its own */) => {
    if (!steps.length) return;
    let plain: ToolItem[] = [], agents: ToolItem[] = [];
    const shown: ToolItem[] = [];
    const emitPlain = (tail: boolean) => {
      if (!plain.length) return;
      const g = plain;
      plain = [];
      if (tail && !ended && g.every(isLive)) return; // the Now line has it
      shown.push(...g);
      out.push({ k: 'group', id: `g:${g[0]!.id}`, ts: g[0]!.ts, steps: g, running: g.some(isLive), failed: g.filter(s => s.status === 'error').length, durMs: g.reduce((n, s) => n + (s.durMs ?? 0), 0) });
    };
    const emitAgents = () => { if (agents.length) { out.push({ k: 'agents', id: `a:${agents[0]!.id}`, ts: agents[0]!.ts, steps: agents }); agents = []; } };
    for (const s of steps) {
      if (isRun(s)) { emitPlain(false); emitAgents(); out.push({ k: 'workflow', id: `w:${s.id}`, ts: s.ts, step: s }); }
      else if (isAgent(s)) { emitPlain(false); agents.push(s); }
      else { emitAgents(); plain.push(s); }
    }
    emitPlain(true); emitAgents();
    const pic = ended && !shows && !shown.some(isLive) ? pictureOf(shown) : undefined; // one picture a run
    if (pic) out.push({ k: 'picture', id: `p:${shown[0]!.id}`, ts: shown[0]!.ts, media: pic, all: imagesOf(shown), from: shown[0]!.id });
    steps = [];
  };
  for (const it of items) {
    switch (it.k) {
      case 'tool': if (isSent(it)) { flush(true, it.media.some(isImage)); out.push({ k: 'sent', id: it.id, ts: it.ts, item: it }); } else if (!HIDDEN.has(it.tool)) steps.push(it); break;
      case 'thinking': case 'turn': break; // neither breaks a run
      case 'todo': // one line a turn, where the list first appeared, always showing its latest state
        if (todo) { const i = out.indexOf(todo); todo = { ...todo, item: it }; out[i] = todo; } else { flush(true); todo = { k: 'todo', id: `t:${it.id}`, ts: it.ts, item: it }; out.push(todo); }
        break;
      case 'user': { const says = deckSays(it.text); flush(true); out.push(says ? { k: 'deck', id: it.id, ts: it.ts, text: it.text, says } : { k: 'user', id: it.id, ts: it.ts, item: it, showTime: !soon }); break; }
      case 'say': if (it.md.trim()) { flush(true); out.push(isListOnly(it.md) ? { k: 'deck', id: it.id, ts: it.ts, text: it.md } : { k: 'say', id: it.id, ts: it.ts, item: it }); } break;
      case 'event': flush(true); out.push({ k: 'event', id: it.id, ts: it.ts, item: it }); break;
      case 'shell': flush(true); out.push({ k: 'shell', id: it.id, ts: it.ts, item: it }); break;
      case 'question': flush(true); out.push({ k: 'question', id: it.id, ts: it.ts, item: it }); break;
    }
  }
  flush(!open);
  return out;
}

const sameList = <T,>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Is `b` the same thing on screen as `a`? Then keep `a`, so its row does not render again. */
function sameBlock(a: Block, b: Block): boolean {
  if (a.k !== b.k || a.id !== b.id) return false;
  switch (a.k) {
    case 'group': case 'agents': return sameList(a.steps, (b as typeof a).steps);
    case 'workflow': return a.step === (b as typeof a).step;
    case 'picture': return a.media.id === (b as typeof a).media.id && sameList(a.all, (b as typeof a).all);
    case 'deck': return a.text === (b as typeof a).text;
    case 'user': return a.item === (b as typeof a).item && a.showTime === (b as typeof a).showTime;
    default: return a.item === (b as typeof a).item;
  }
}

interface Turn { from: number; to: number; first: Item; items: readonly Item[]; open: boolean; soon: boolean; blocks: Block[] }

/**
 * Items to blocks, remembering the last answer: turns that did not change are not read again, and blocks that look the same keep
 * their identity. `open` is true while the session is working.
 */
export function createReader(): (items: readonly Item[], open: boolean) => Block[] {
  let turns = new Map<string, Turn>(), last: { items: readonly Item[]; open: boolean; out: Block[] } | null = null;
  return (items, open) => {
    if (last && last.items === items && last.open === open) return last.out;
    const next = new Map<string, Turn>(), out: Block[] = [];
    for (let from = 0; from < items.length;) {
      let to = from + 1;
      while (to < items.length && items[to]!.k !== 'user') to++;
      const first = items[from]!, follow = items[to], isOpen = open && to === items.length;
      const soon = to === from + 1 && first.k === 'user' && follow?.k === 'user' && follow.ts - first.ts < 60_000;
      const old = turns.get(first.id);
      let turn: Turn;
      if (old && old.open === isOpen && old.soon === soon && sameSpan(old, items, from, to)) turn = old;
      else {
        const span = items.slice(from, to);
        let blocks = turnBlocks(span, isOpen, soon);
        if (old) { const by = new Map(old.blocks.map(b => [b.id, b])); blocks = blocks.map(b => { const o = by.get(b.id); return o && sameBlock(o, b) ? o : b; }); }
        turn = { from, to, first, items: span, open: isOpen, soon, blocks };
      }
      next.set(first.id, turn);
      for (const b of turn.blocks) out.push(b);
      from = to;
    }
    turns = next;
    last = { items, open, out };
    return out;
  };
}
function sameSpan(t: Turn, items: readonly Item[], from: number, to: number): boolean {
  if (t.items.length !== to - from) return false;
  for (let i = from; i < to; i++) if (items[i] !== t.items[i - from]) return false;
  return true;
}

/** For each message that begins a turn, the last thing of the turn before it. None where that one has nothing but words of the person. */
export function turnEnds(items: readonly Item[]): Map<string, string> {
  const out = new Map<string, string>();
  let from = 0;
  for (const [i, it] of items.entries()) if (it.k === 'user') { const at = placeIn(items.slice(from, i)); if (at && !it.queued) out.set(it.id, at); from = i + 1; }
  return out;
}
/** The last of some items that the server can find again: what was made for the screen it can not. */
export const placeIn = (items: readonly Item[]): string | undefined => items.findLast(x => x.k !== 'user' && /^[0-9a-f]{8}-[0-9a-f-]{27}(?:\.\d+)?$/i.test(x.id))?.id;

export const toBlocks = (items: readonly Item[], open: boolean): Block[] => createReader()(items, open);

/** Index of the block that shows this item, or -1. */
export function blockOf(blocks: readonly Block[], itemId: string): number {
  return blocks.findIndex(b => (b.k === 'group' || b.k === 'agents' ? b.steps.some(s => s.id === itemId) : b.k === 'workflow' ? b.step.id === itemId : b.k === 'picture' ? false : b.k === 'deck' ? b.id === itemId : b.item.id === itemId));
}
/** An item id that finds this block again after earlier items arrive and change the id of the group it belongs to. */
export const anchorItem = (b: Block): string => (b.k === 'group' || b.k === 'agents' ? b.steps[0]!.id : b.k === 'workflow' ? b.step.id : b.k === 'picture' ? b.from : b.k === 'deck' ? b.id : b.item.id);

/** Where to start drawing: forty turns back, or fewer when they are long. */
export function windowStart(blocks: readonly Block[], turns = 40, most = 180): number {
  let seen = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks.length - i >= most) return i;
    if (blocks[i]!.k === 'user' && ++seen >= turns) return i;
  }
  return 0;
}

/* --------------------------------------------------------- activity words */

export interface Part { text: string; tone?: 'bad'; url?: string }

const fileName = (p: string): string => p.split('/').filter(Boolean).pop() ?? p;
const delta = (ts: readonly ToolItem[]): string => { const add = ts.reduce((n, t) => n + (t.diff?.add ?? 0), 0), del = ts.reduce((n, t) => n + (t.diff?.del ?? 0), 0); return add || del ? ` +${add} −${del}` : ''; };
const many = (n: number, verb: string, one: string): string => (n === 1 ? `${verb} ${one}` : `${verb} ${n} ${verb === 'searched' ? 'times' : verb === 'ran' ? 'commands' : verb === 'fetched' ? 'pages' : 'files'}`);
const KIND: [RegExp, string][] = [[/^(Read|NotebookRead)$/, 'read'], [/^(Grep|Glob|LS|WebSearch)$/, 'searched'], [/^(Edit|MultiEdit|NotebookEdit)$/, 'edited'], [/^Write$/, 'wrote'], [/^(Bash|BashOutput)$/, 'ran'], [/^WebFetch$/, 'fetched']];
const kindOf = (t: ToolItem): string => KIND.find(([r]) => r.test(t.tool))?.[1] ?? 'other';

/** The words of an activity line. Calls still in flight belong to the Now line, unless there is nothing else to say. */
export function activity(steps: readonly ToolItem[]): Part[] {
  const ended = steps.filter(s => !isLive(s)), said = ended.length ? ended : steps;
  const parts: Part[] = [];
  if (said.length === 1 && said[0]!.title) parts.push({ text: said[0]!.title + delta(said) });
  else {
    const by = new Map<string, ToolItem[]>();
    for (const t of said) { const k = kindOf(t); (by.get(k) ?? by.set(k, []).get(k)!).push(t); }
    for (const verb of ['read', 'searched', 'edited', 'wrote', 'ran', 'fetched']) {
      const ts = by.get(verb);
      if (!ts) continue;
      const files = [...new Set(ts.flatMap(t => (t.files.length ? t.files : [t.arg])))];
      if (verb === 'ran') parts.push({ text: many(ts.length, 'ran', short(ts[0]!)) });
      else if (verb === 'searched') parts.push({ text: ts.length === 1 ? 'searched' : many(ts.length, 'searched', '') });
      else if (verb === 'fetched') parts.push({ text: many(ts.length, 'fetched', 'a page') });
      else parts.push({ text: many(files.length, verb, fileName(files[0]!)) + (verb === 'read' ? '' : delta(ts)) });
    }
    const other = by.get('other');
    if (other) { const names = [...new Set(other.map(t => t.title))]; parts.push({ text: names.length === 1 && names[0] ? names[0][0]!.toLowerCase() + names[0].slice(1) : `ran ${other.length} tools` }); }
  }
  for (const t of said) if (t.pr) parts.push({ text: `opened PR #${t.pr.n}`, url: t.pr.url });
  const failed = said.filter(t => t.status === 'error').length;
  if (failed) parts.push({ text: `${failed} failed`, tone: 'bad' });
  const first = parts[0];
  if (first && first.text) first.text = first.text[0]!.toUpperCase() + first.text.slice(1);
  return parts;
}
/** "Read 2 files, edited mixer.c +7 −4, ran make" */
export const activityText = (steps: readonly ToolItem[]): string => activity(steps).map(p => p.text).join(', ');

/** The command's first words, without env assignments, cd chains or long arguments. */
export function short(t: ToolItem): string {
  const c = t.arg.split('\n')[0]!.replace(/^(\s*\w+=\S+\s+)+/, '').replace(/^cd\s+\S+\s*(&&|;)\s*/, '').trim();
  const words = c.split(/\s+/).slice(0, 4).join(' ');
  return words.length > 34 ? `${words.slice(0, 33)}…` : words || 'a command';
}

/** Newest images of a run, oldest first. A call that made more than 20 counts as one. */
export function lineImages(steps: readonly ToolItem[], cap = 3): MediaRef[] {
  const all: MediaRef[] = [];
  for (let i = steps.length - 1; i >= 0 && all.length < cap; i--) {
    const own = steps[i]!.media.filter(m => isImage(m) && m.how !== 'pasted');
    const take = own.length > 20 ? own.slice(-1) : own;
    for (let j = take.length - 1; j >= 0 && all.length < cap; j--) if (!all.some(x => x.id === take[j]!.id)) all.push(take[j]!);
  }
  return all.reverse();
}

/** Latest model that answered, and the points where it changed. */
export function modelAt(items: readonly Item[]): ModelRef | undefined { for (let i = items.length - 1; i >= 0; i--) { const x = items[i]!; if ((x.k === 'say' || x.k === 'thinking') && x.model) return x.model; } return undefined; }

/** What the run card says about a workflow. */
export function runLine(w: WorkflowSummary, agents: readonly AgentSummary[]): { phase?: string; counts: string } {
  const running = new Set(agents.filter(a => a.status === 'running').map(a => a.id));
  const at = w.phases.findLast(p => p.agentIds.some(id => running.has(id))) ?? w.phases.findLast(p => p.agentIds.length > 0);
  const t = w.totals, bits = [t.running ? `${t.running} running` : '', t.failed ? `${t.failed} failed` : '', !t.running && t.done ? `${t.done} done` : ''].filter(Boolean);
  return { phase: w.status === 'running' ? at?.title : undefined, counts: bits.join(', ') };
}
