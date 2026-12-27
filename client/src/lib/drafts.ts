// Drafts and messages on their way. Both survive a reload, per host and session.
//
// A draft is the text of the composer (with its leading "!" in shell mode) plus everything attached to it. A pending message is one the
// person sent that the transcript has not recorded yet. Nothing here ever sends: a message that failed goes back into an empty box, or
// waits next to a box that is in use, and one that was never confirmed says so.

import { useSyncExternalStore } from 'react';
import { renumber, sanitizeTyped, type Attachment } from '@shared/composer.ts';
import type { Item, Segment } from '@shared/types.ts';
import { reloadGuards } from './deck.ts';
import { logSent, logState } from './sent.ts';
import { sessionOf, useDeck } from './store.ts';

export interface DraftAttachment extends Attachment {
  key: string; // stable identity; also where its bytes are kept until they are uploaded
  progress?: number; // 0 to 1 while uploading
  bytes?: number;
  mime?: string;
  guess?: boolean; // numbered before the live screen told us the next number
  stashed?: boolean; // a paste too big for localStorage
}

/** `rev` goes up whenever something other than typing changed the text, so the field knows to show it. */
export interface Draft { text: string; attachments: DraftAttachment[]; caret: number; rev: number }

export interface PendingMessage {
  id: string;
  text: string; // as the composer showed it, numbers corrected once known
  thumbs: { src: string; name: string }[];
  ts: number;
  state: 'sending' | 'queued' | 'unconfirmed' | 'failed';
  error?: string;
  mode: 'message' | 'shell';
  command: boolean; // a slash command: those are not always recorded
  inFlight: boolean; // the server has not answered yet
  accepted?: number; // when it did
  attachments: DraftAttachment[];
  segments: Segment[];
  itemId?: string; // the transcript item that records it while it is still queued
  idleSince?: number;
}

export const keyOf = (host: string, sid: string): string => `${host}/${sid}`;
const EMPTY: Draft = { text: '', attachments: [], caret: 0, rev: 0 };
const NONE: PendingMessage[] = [];
const NO_QUEUE: QueuedLine[] = [];
const PREFIX = 'deck.draft.v1:';
const INLINE_TEXT = 64_000, KEEP_MS = 45 * 86_400_000, SHELL_KEEP = 50;
export const UNCONFIRMED_MS = 20_000; // a busy machine takes its time to write the record

/** A line of the queue: from the transcript, or sent from here a moment ago. */
export interface QueuedLine { id: string; text: string }
interface Entry { draft: Draft; pending: PendingMessage[]; bubbles: PendingMessage[]; shell: string[]; recorded: QueuedLine[]; queue: QueuedLine[]; subs: Set<() => void> }
const entries = new Map<string, Entry>();
/** The transcript as it was last seen, so an old message is never taken for a new one. */
const seen = new Map<string, readonly Item[]>();
const knownAt = new Map<string, Set<string>>(); // pending id -> item ids that already existed when it was sent

/* ---------------------------------------------------------------- storage */

const store = (): Storage | null => { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; } };

interface Saved { v: 1; at: number; text: string; caret: number; files: DraftAttachment[]; pending: PendingMessage[]; shell: string[] }

const keepable = (a: DraftAttachment): DraftAttachment => {
  const { progress: _p, thumb, text, ...rest } = a;
  return { ...rest, ...(thumb && !thumb.startsWith('blob:') ? { thumb } : {}), ...(text !== undefined && text.length <= INLINE_TEXT ? { text } : {}), ...(text !== undefined && text.length > INLINE_TEXT ? { stashed: true } : {}) };
};

export function encode(e: { draft: Draft; pending: PendingMessage[]; shell: string[] }, now = Date.now()): string | null {
  if (!e.draft.text && !e.pending.length && !e.shell.length && !e.draft.attachments.length) return null;
  const s: Saved = {
    v: 1, at: now, text: e.draft.text, caret: e.draft.caret, files: e.draft.attachments.map(keepable), shell: e.shell,
    pending: e.pending.map(p => ({
      ...p, thumbs: p.thumbs.filter(t => !t.src.startsWith('blob:')), attachments: p.attachments.map(keepable),
      segments: p.segments.map(x => (x.t === 'paste' ? { ...x, text: x.text.slice(0, 4000) } : x)), // only for recognizing the record later
    })),
  };
  return JSON.stringify(s);
}

const str = (v: unknown): v is string => typeof v === 'string';
function attachment(o: any): DraftAttachment | null {
  if (!o || typeof o !== 'object' || !Number.isInteger(o.n) || o.n < 1 || !['image', 'file', 'paste'].includes(o.kind) || !str(o.name)) return null;
  const a: DraftAttachment = { n: o.n, kind: o.kind, name: o.name, status: ['uploading', 'ready', 'error'].includes(o.status) ? o.status : 'error', key: str(o.key) ? o.key : `k${o.kind}${o.n}` };
  if (str(o.path)) a.path = o.path;
  if (str(o.text)) a.text = o.text;
  if (str(o.error)) a.error = o.error;
  if (str(o.thumb) && o.thumb.startsWith('/api/')) a.thumb = o.thumb;
  if (str(o.mime)) a.mime = o.mime;
  if (Number.isFinite(o.bytes)) a.bytes = o.bytes;
  if (o.guess === true) a.guess = true;
  if (o.stashed === true) a.stashed = true;
  if (a.kind === 'paste' && a.text === undefined && a.status === 'ready') a.status = 'uploading'; // its text has to come back from the stash first
  return a;
}
const list = <T,>(v: unknown, f: (x: any) => T | null): T[] => (Array.isArray(v) ? v.map(f).filter((x): x is T => x !== null) : []);

export function decode(raw: string | null, now = Date.now()): { draft: Draft; pending: PendingMessage[]; shell: string[] } {
  const none = { draft: EMPTY, pending: [] as PendingMessage[], shell: [] as string[] };
  if (!raw) return none;
  try {
    const o = JSON.parse(raw);
    if (o?.v !== 1 || !str(o.text)) return none;
    return {
      draft: { text: o.text, caret: Math.min(Number.isInteger(o.caret) && o.caret >= 0 ? o.caret : o.text.length, o.text.length), attachments: list(o.files, attachment), rev: 1 },
      shell: list(o.shell, x => (str(x) ? x : null)).slice(-SHELL_KEEP),
      pending: list(o.pending, (p): PendingMessage | null => {
        if (!p || !str(p.id) || !str(p.text) || !Number.isFinite(p.ts) || now - p.ts > 86_400_000) return null;
        const state = p.state === 'failed' ? 'failed' : p.state === 'queued' ? 'queued' : now - p.ts < UNCONFIRMED_MS ? 'sending' : 'unconfirmed';
        return {
          id: p.id, text: p.text, ts: p.ts, state, mode: p.mode === 'shell' ? 'shell' : 'message', command: p.command === true, inFlight: false, accepted: Number.isFinite(p.accepted) ? p.accepted : p.ts,
          thumbs: list(p.thumbs, t => (str(t?.src) && t.src.startsWith('/api/') && str(t.name) ? { src: t.src as string, name: t.name as string } : null)),
          attachments: list(p.attachments, attachment), segments: list(p.segments, x => (x && str(x.t) ? (x as Segment) : null)),
          ...(str(p.error) ? { error: p.error } : {}), ...(str(p.itemId) ? { itemId: p.itemId } : {}),
        };
      }),
    };
  } catch { return none; } // a corrupt save is not worth a crash
}

const dirty = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
function save(key: string): void {
  dirty.add(key);
  timer ??= setTimeout(flush, 250);
}
export function flush(): void {
  clearTimeout(timer); timer = undefined;
  const s = store();
  for (const key of dirty) {
    const e = entries.get(key);
    if (!s || !e) continue;
    try { const v = encode(e); if (v) s.setItem(PREFIX + key, v); else s.removeItem(PREFIX + key); } catch { /* full or blocked: the draft still lives in this tab */ }
  }
  dirty.clear();
}

/** Drafts nobody came back to. Called once, when the page is quiet. */
export function prune(now = Date.now()): void {
  const s = store();
  if (!s) return;
  const old: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (!k?.startsWith(PREFIX)) continue;
    try { const o = JSON.parse(s.getItem(k) ?? ''); if (!(now - o.at < KEEP_MS)) old.push(k); } catch { old.push(k); }
  }
  for (const k of old) s.removeItem(k);
}

function entry(key: string): Entry {
  let e = entries.get(key);
  if (!e) {
    let raw: string | null = null;
    try { raw = store()?.getItem(PREFIX + key) ?? null; } catch { /* blocked */ }
    const d = decode(raw);
    e = { ...d, bubbles: bubblesOf(d.pending), recorded: NO_QUEUE, queue: queueOf(NO_QUEUE, d.pending), subs: new Set() };
    entries.set(key, e);
    if (d.pending.length) watch();
  }
  return e;
}
const bubblesOf = (p: PendingMessage[]): PendingMessage[] => { const b = p.filter(x => x.state !== 'queued'); return b.length ? b : NONE; };
function queueOf(recorded: QueuedLine[], p: PendingMessage[]): QueuedLine[] {
  const mine = p.filter(x => x.state === 'queued' && !(x.itemId && recorded.some(r => r.id === x.itemId))).map(x => ({ id: x.id, text: x.text }));
  return mine.length ? [...recorded, ...mine] : recorded;
}
function changed(key: string, e: Entry): void { save(key); for (const f of [...e.subs]) f(); }

/* ----------------------------------------------------------------- drafts */

export const draftOf = (host: string, sid: string): Draft => entry(keyOf(host, sid)).draft;
export const isEmpty = (d: Draft): boolean => d.text.trim() === '';

export function updateDraft(host: string, sid: string, fn: (d: Draft) => Partial<Draft>): Draft {
  const key = keyOf(host, sid), e = entry(key);
  e.draft = { ...e.draft, ...fn(e.draft) };
  changed(key, e);
  return e.draft;
}
/** Replace the text from outside the field. */
export const writeDraft = (host: string, sid: string, p: Partial<Pick<Draft, 'text' | 'attachments' | 'caret'>>): Draft =>
  updateDraft(host, sid, d => { const text = p.text ?? d.text; return { ...p, text, caret: Math.min(p.caret ?? text.length, text.length), rev: d.rev + 1 }; });
export const clearDraft = (host: string, sid: string): Draft => writeDraft(host, sid, { text: '', attachments: [], caret: 0 });
export function patchAttachment(host: string, sid: string, key: string, p: Partial<DraftAttachment>): void {
  const e = entry(keyOf(host, sid));
  if (e.draft.attachments.some(a => a.key === key)) updateDraft(host, sid, d => ({ attachments: d.attachments.map(a => (a.key === key ? { ...a, ...p } : a)) }));
}

function useEntry<T>(host: string, sid: string, pick: (e: Entry) => T): T {
  const key = keyOf(host, sid);
  const get = () => pick(entry(key));
  return useSyncExternalStore(cb => { const e = entry(key); e.subs.add(cb); return () => { e.subs.delete(cb); }; }, get, get);
}
export const useDraft = (host: string, sid: string): Draft => useEntry(host, sid, e => e.draft);

/* -------------------------------------------------------------- shell lines */

/** Earlier "!" commands, oldest first: the transcript's, then the ones sent from here. */
export function shellHistory(host: string, sid: string): string[] {
  const key = keyOf(host, sid), all = [...(seen.get(key) ?? []).flatMap(x => (x.k === 'shell' ? [x.cmd] : [])).slice(-SHELL_KEEP), ...entry(key).shell];
  return all.filter((c, i) => c.trim() !== '' && all.lastIndexOf(c) === i);
}
function remember(key: string, cmd: string): void {
  const e = entry(key), c = cmd.trim();
  if (c) { e.shell = [...e.shell.filter(x => x !== c), c].slice(-SHELL_KEEP); save(key); }
}
export const rememberShell = (host: string, sid: string, cmd: string): void => remember(keyOf(host, sid), cmd);

/* ---------------------------------------------------------------- pending */

function setPending(key: string, fn: (p: PendingMessage[]) => PendingMessage[]): void {
  const e = entry(key), next = fn(e.pending);
  if (next === e.pending) return;
  for (const p of e.pending) if (!next.some(x => x.id === p.id)) { knownAt.delete(p.id); for (const t of p.thumbs) if (t.src.startsWith('blob:') && !e.draft.attachments.some(a => a.thumb === t.src)) URL.revokeObjectURL(t.src); }
  e.pending = next.length ? next : NONE;
  e.bubbles = bubblesOf(e.pending);
  e.queue = queueOf(e.recorded, e.pending);
  changed(key, e);
  watch();
}
const edit = (key: string, id: string, p: Partial<PendingMessage>): void => setPending(key, all => all.map(x => (x.id === id ? { ...x, ...p } : x)));

/** Messages to draw as pale bubbles at the end of the chat. Queued ones are in the composer's queue row instead. */
export const usePending = (host: string, sid: string): PendingMessage[] => useEntry(host, sid, e => e.bubbles);
export const useAllPending = (host: string, sid: string): PendingMessage[] => useEntry(host, sid, e => e.pending);
/** What waits in Claude's own queue, oldest first, whoever sent it. */
export const useQueue = (host: string, sid: string): QueuedLine[] => useEntry(host, sid, e => e.queue);
export const queueFor = (host: string, sid: string): QueuedLine[] => entry(keyOf(host, sid)).queue;
export const pendingOf = (host: string, sid: string): PendingMessage[] => entry(keyOf(host, sid)).pending;

/** The draft becomes a message on its way, and the box empties. */
export function startPending(host: string, sid: string, o: { id: string; segments: Segment[]; mode: 'message' | 'shell'; command: boolean; attachments: DraftAttachment[]; ts?: number }): PendingMessage {
  const key = keyOf(host, sid), d = entry(key).draft;
  const p: PendingMessage = {
    id: o.id, text: d.text.trim(), ts: o.ts ?? Date.now(), state: 'sending', mode: o.mode, command: o.command, inFlight: true, attachments: o.attachments, segments: o.segments,
    thumbs: o.attachments.filter(a => a.kind === 'image' && a.thumb).map(a => ({ src: a.thumb!, name: a.name })),
  };
  for (const a of d.attachments) if (a.thumb?.startsWith('blob:') && !o.attachments.some(x => x.key === a.key)) URL.revokeObjectURL(a.thumb); // taken out of the text before sending
  knownAt.set(p.id, new Set((seen.get(key) ?? []).map(x => x.id)));
  if (o.mode === 'shell') remember(key, d.text.slice(1));
  logSent({ id: p.id, host, sid, name: sessionOf(useDeck.getState(), host, sid)?.name ?? '', ts: p.ts, text: p.text, files: o.attachments });
  setPending(key, all => [...all, p]);
  clearDraft(host, sid);
  flush();
  return p;
}

/** The server took it. Numbers are corrected at once. */
export function acceptPending(host: string, sid: string, id: string, queued: boolean, numbers: Record<number, number>, now = Date.now()): void {
  const key = keyOf(host, sid);
  logState(id, 'sent');
  setPending(key, all => all.map(p => (p.id !== id ? p : {
    ...p, inFlight: false, accepted: now, state: queued ? 'queued' : 'sending', text: renumber(p.text, numbers),
    attachments: p.attachments.map(a => (a.kind === 'file' ? a : { ...a, n: numbers[a.n] ?? a.n })),
  })));
}

/** It did not go through. Back into the box when the box is still empty, else kept beside it. True when it went back. */
export function failPending(host: string, sid: string, id: string, error: string): boolean {
  const key = keyOf(host, sid), e = entry(key), p = e.pending.find(x => x.id === id);
  if (!p) return false;
  logState(id, /may have arrived/.test(error) ? 'unconfirmed' : 'failed', error); // the connection broke: nobody knows
  if (!isEmpty(e.draft)) { edit(key, id, { inFlight: false, state: 'failed', error }); return false; }
  writeDraft(host, sid, { text: p.text, attachments: p.attachments });
  setPending(key, all => all.filter(x => x.id !== id));
  return true;
}
export const dropPending = (host: string, sid: string, id: string): void => setPending(keyOf(host, sid), all => (all.some(x => x.id === id) ? all.filter(x => x.id !== id) : all));
export const editPending = (host: string, sid: string, id: string, p: Partial<PendingMessage>): void => edit(keyOf(host, sid), id, p);

/** The person asked for a lost message back: it goes in front of what is in the box. */
export function putBack(host: string, sid: string, id: string): void {
  const key = keyOf(host, sid), e = entry(key), p = e.pending.find(x => x.id === id);
  if (!p) return;
  const d = e.draft, { text, files } = fit(d, p.text, p.attachments);
  const shell = text.startsWith('!') && !isEmpty(d); // two commands cannot share a box: the one typed now waits in the history
  writeDraft(host, sid, { text: isEmpty(d) ? text : shell ? text : `${text}\n\n${d.text}`, attachments: isEmpty(d) ? files : [...d.attachments, ...files] });
  if (shell && d.text.startsWith('!')) remember(key, d.text.slice(1));
  setPending(key, all => all.filter(x => x.id !== id));
}
/** A message that joins a draft: numbers the box uses already are new in the message. */
export function fit<A extends DraftAttachment>(d: Draft, text: string, files: readonly A[]): { text: string; files: A[] } {
  let out = [...files];
  for (const group of ['number', 'file'] as const) {
    const mine = (a: DraftAttachment) => (a.kind === 'file') === (group === 'file');
    const taken = new Set(d.attachments.filter(mine).map(a => a.n)), clash = out.filter(a => mine(a) && taken.has(a.n));
    if (!clash.length) continue;
    let n = Math.max(0, ...[...d.attachments, ...out].filter(mine).map(a => a.n));
    const map = new Map(clash.map(a => [a, ++n] as const));
    if (group === 'number') text = renumber(text, Object.fromEntries([...map].map(([a, to]) => [a.n, to])));
    else for (const [a, to] of map) text = text.split(`[File #${a.n} `).join(`[File #${to} `);
    out = out.map(a => (map.has(a) ? { ...a, n: map.get(a)!, guess: true } : a));
  }
  return { text, files: out };
}

/* ----------------------------------------------------- matching the record */

/** Claude's own name for a pasted block is of letters and digits ("dac3"); in a draft they are counted. */
const TOKENS = /\[(?:(?:Image|File) #\d+|Pasted text #[\w-]{1,64})(?: [^\]\n]*)?\]/g;
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content>/g;
/** The words alone: no tokens, no pasted blocks, every run of space one space. */
export const words = (s: string): string => sanitizeTyped(s.replace(PASTED, ' ')).replace(TOKENS, ' ').replace(/[\s ]+/g, ' ').trim();

/** Whether a transcript item records this message. Words only: the numbers in it may not be the ones we forecast. */
export function records(p: Pick<PendingMessage, 'mode' | 'command' | 'text' | 'segments'>, it: Item): boolean {
  if (p.mode === 'shell') return it.k === 'shell' && words(it.cmd) === words(p.segments.map(s => (s.t === 'text' || s.t === 'paste' ? s.text : '')).join(''));
  if (p.command) {
    const name = /^\/[^\s]+/.exec(p.text)?.[0] ?? '';
    if (it.k === 'event') return (it.event === 'command' && it.text.includes(name)) || (it.event === 'compact' && name === '/compact');
  }
  if (it.k !== 'user') return false;
  let mine = p.segments.map(s => (s.t === 'text' ? s.text : s.t === 'file' ? ` ` : ' ')).join('');
  let theirs = it.text;
  for (const s of p.segments) if (s.t === 'file') theirs = theirs.split(`@${s.path}`).join(' ');
  mine = words(mine); theirs = words(theirs);
  for (const s of p.segments) if (s.t === 'paste') { const w = words(s.text); if (w) theirs = words(theirs.split(w).join(' ')); }
  if (!mine) return !theirs && (it.media.length > 0 || !!it.pasted?.length || p.segments.some(s => s.t === 'file'));
  return mine === theirs || alike(mine, theirs);
}
/** The same message, although something in it was written down in another way: it begins alike, and nearly all of it is. */
function alike(a: string, b: string): boolean {
  const n = Math.min(a.length, b.length);
  let i = 0, j = 0;
  while (i < n && a[i] === b[i]) i++;
  if (i < 24) return false;
  while (j < n - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return i === n || i + j >= 0.85 * Math.max(a.length, b.length);
}

/** The queue as the transcript has it. It is at the end, so only the end is read. */
function noteQueue(key: string, items: readonly Item[]): void {
  const e = entry(key), now: QueuedLine[] = [];
  for (let i = items.length - 1; i >= 0 && i >= items.length - 300; i--) { const it = items[i]!; if (it.k === 'user' && it.queued) now.unshift({ id: it.id, text: it.text }); }
  if (now.length === e.recorded.length && now.every((x, i) => x.id === e.recorded[i]!.id)) return;
  e.recorded = now.length ? now : NO_QUEUE;
  e.queue = queueOf(e.recorded, e.pending);
  for (const f of [...e.subs]) f();
}

const SKEW_MS = 120_000;
/**
 * Whether an item is from before a message was sent. Items come in the order Claude took them, and that is not the order of their times: a
 * notice that waited in Claude's queue keeps the time it was queued, which can be days before. So an old item says nothing
 * about the ones before it, and no search may end at one.
 */
const before = (p: Pick<PendingMessage, 'ts'>, it: Item): boolean => it.ts < p.ts - SKEW_MS;
/** Drop every pending message the transcript now records. Call it whenever the items change. */
export function settlePending(host: string, sid: string, items: readonly Item[]): void {
  const key = keyOf(host, sid);
  seen.set(key, items);
  noteQueue(key, items);
  const all = entry(key).pending;
  if (!all.length) return;
  const used = new Set(all.map(p => p.itemId).filter(Boolean));
  let next = all;
  for (const p of all) {
    const known = knownAt.get(p.id);
    let hit: Item | undefined;
    if (p.itemId) {
      hit = items.find(x => x.id === p.itemId);
      // its place in the queue is gone from the transcript: Claude took it, and recorded it under another id
      if (!hit && items.some(x => !before(p, x))) { next = next.filter(x => x.id !== p.id); continue; }
    } else {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i]!;
        if (before(p, it) || known?.has(it.id) || used.has(it.id) || !records(p, it)) continue;
        hit = it; // keep looking: the oldest match belongs to the oldest message
      }
    }
    if (!hit) continue;
    used.add(hit.id);
    logState(p.id, 'sent');
    if (hit.k === 'user' && hit.queued) { if (p.itemId !== hit.id || p.state !== 'queued') next = next.map(x => (x.id === p.id ? { ...x, itemId: hit!.id, state: 'queued', inFlight: x.inFlight } : x)); } else next = next.filter(x => x.id !== p.id);
  }
  if (next !== all) setPending(key, () => next);
}

/* ---------------------------------------------------------- not confirmed */

let sweeper: ReturnType<typeof setInterval> | undefined;
const anyPending = (): boolean => { for (const e of entries.values()) if (e.pending.some(p => p.state === 'sending' || p.state === 'queued')) return true; return false; };
function watch(): void {
  if (!anyPending()) { clearInterval(sweeper); sweeper = undefined; } else sweeper ??= setInterval(() => sweep(), 1000);
}
/** Eight seconds after an accepted send without a record: not confirmed. Queued ones count from when Claude has nothing left to do. */
export function sweep(now = Date.now()): void {
  for (const [key, e] of entries) {
    const at = key.indexOf('/'), s = sessionOf(useDeck.getState(), key.slice(0, at), key.slice(at + 1));
    for (const p of e.pending) {
      if (p.inFlight || (p.state !== 'sending' && p.state !== 'queued')) continue;
      if (p.state === 'sending') {
        if (now - (p.accepted ?? p.ts) < UNCONFIRMED_MS) continue;
        if (p.command) setPending(key, all => all.filter(x => x.id !== p.id)); else { logState(p.id, 'unconfirmed'); edit(key, p.id, { state: 'unconfirmed' }); }
        continue;
      }
      const through = !!s && s.state !== 'working' && s.state !== 'needs' && s.queued === 0;
      if (!through) { if (p.idleSince) edit(key, p.id, { idleSince: undefined }); continue; }
      if (!p.idleSince) { edit(key, p.id, { idleSince: now }); continue; }
      if (now - p.idleSince < UNCONFIRMED_MS) continue;
      if (p.itemId || p.command) setPending(key, all => all.filter(x => x.id !== p.id)); else edit(key, p.id, { state: 'unconfirmed', idleSince: undefined });
    }
  }
}

/* ------------------------------------------------------------------- page */

reloadGuards.add(() => { for (const e of entries.values()) if (e.pending.some(p => p.inFlight)) return true; return false; });

if (typeof window !== 'undefined') {
  addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  setTimeout(prune, 8000);
  addEventListener('storage', ev => { // the same draft in another tab: follow it while this tab is in the background
    if (!ev.key?.startsWith(PREFIX) || document.visibilityState !== 'hidden') return;
    const key = ev.key.slice(PREFIX.length), e = entries.get(key);
    if (!e || dirty.has(key) || e.draft.attachments.some(a => a.status === 'uploading')) return;
    const d = decode(ev.newValue).draft;
    if (d.text === e.draft.text) return;
    e.draft = { ...d, rev: e.draft.rev + 1 };
    for (const f of [...e.subs]) f();
  });
}

/** Tests only. */
export function resetDrafts(): void {
  clearTimeout(timer); clearInterval(sweeper); timer = undefined; sweeper = undefined;
  entries.clear(); seen.clear(); knownAt.clear(); dirty.clear();
}
