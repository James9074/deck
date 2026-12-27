// Search over what was said in every conversation on this machine, and over the steps when that is asked for. No index on disk: the words of all of
// them are a few megabytes and stay in memory, the steps are read when they are first searched and let go of when nobody has searched them for a while.
// Agents' conversations are not searched. A transcript is read once and from then on from where it ended.

import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Ms, SearchAround, SearchBy, SearchHit, SearchPart, SearchRequest, SearchResult, SentFile, SentFiles, SessionSummary } from '../../shared/types.ts';
import { enough, flat, fold, termsOf } from '../../shared/search.ts';
import { namesIn, namesOf, type Said } from '../../shared/voice.ts';
import { HttpError, type Log, type Router, type Services } from '../services.ts';
import { isImagePath } from './media.ts';
import { commandOf, isPrompt, ownWords, resultTextOf } from './parse.ts';
import { scripted, tilde } from './registry.ts';
import { readRecords, sameFile } from './tail.ts';
import { clean, cutAt, oneLine, own, tsOf, uncut, type FileMark, type Paths, type Rec } from './transcript.ts';

const WORDS_MAX = 48 << 20, STEPS_MAX = 160 << 20; // characters, bytes: of all conversations together; the oldest are left out beyond
const PIECE = 32_000, STEP = 16_000; // characters of one message, of one step
const STEPS_IDLE = 5 * 60_000; // after the last search of them
const LOOK_MS = 700;
const SENT_MAX = 120; // of pictures, and of other files
const SESSIONS = 20, PARTS = 3, IN_ONE = 120, SNIPPET = 190;

export interface Piece { id: string; by: SearchBy; ts: Ms; text: string }
const obj = (v: unknown): Rec | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : undefined);
const arr = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(x => obj(x)) as Rec[] : []);
const str = (v: unknown): string => (typeof v === 'string' ? uncut(v) : '');

/* -------------------------------------------------------------- what is said */

const bare = (s: string): string => s.replace(/<\/?pasted_content\b[^>]*>/g, '').replace(/^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/, '$1');

/** What a record has to say: the person's words, Claude's, questions and their answers. The ids are those of the items in the chat. */
export function wordsOf(r: Rec): Piece[] {
  if (r.isSidechain === true) return [];
  const id = str(r.uuid), ts = tsOf(r.timestamp), out: Piece[] = [], m = obj(r.message);
  const put = (by: SearchBy, text: string, at = id): void => { const t = clean(text).trim(); if (t && at) out.push({ id: at, by, ts, text: t }); };
  if (r.type === 'assistant') {
    if (!m || m.model === '<synthetic>' || r.isApiErrorMessage === true) return out;
    if (typeof m.content === 'string') put('claude', str(m.content));
    else arr(m.content).forEach((b, i) => {
      if (b.type === 'text') put('claude', str(b.text), i === 0 ? id : `${id}.${i}`);
      else if (b.type === 'tool_use' && b.name === 'AskUserQuestion') put('claude', arr(obj(b.input)?.questions).map(q => [str(q.question), ...arr(q.options).map(x => str(x.label))].join('\n')).join('\n'), str(b.id));
    });
  } else if (r.type === 'user') {
    const content: unknown = m?.content, asked = Array.isArray(content) ? arr(content).find(b => b.type === 'tool_result') : undefined;
    if (asked) { const a = obj(obj(r.toolUseResult)?.answers); if (a) put('you', Object.values(a).map(v => (Array.isArray(v) ? v.map(x => (typeof x === 'string' ? x : str(obj(x)?.label))).join(', ') : str(v))).join('\n'), str(asked.tool_use_id)); }
    else if (isPrompt(r)) put('you', bare(ownWords(content)));
    else { const c = r.isMeta === true || r.isCompactSummary === true ? null : commandOf(r); if (c?.args) put('you', `${c.name} ${c.args}`); }
  } else if (r.type === 'attachment') {
    const a = obj(r.attachment), from = str(obj(a?.origin)?.kind);
    if (a?.type === 'queued_command' && a.commandMode !== 'task-notification' && (from === 'human' || (!from && a.isMeta !== true))) { const t = ownWords(a.prompt); if (from || !t.trimStart().startsWith('<task-notification>')) put('you', bare(t)); }
  }
  return out;
}

/** What it did: what was asked of a tool, and what came of it. */
export function stepsOf(r: Rec): Piece[] {
  if (r.isSidechain === true) return [];
  const ts = tsOf(r.timestamp), out: Piece[] = [], m = obj(r.message);
  const put = (id: string, text: string): void => { const t = clean(text).trim(); if (t && id) out.push({ id, by: 'step', ts, text: cutAt(t, STEP) }); };
  for (const b of arr(m?.content)) {
    if (r.type === 'assistant' && b.type === 'tool_use' && b.name !== 'AskUserQuestion') {
      const said: string[] = [];
      const walk = (v: unknown, deep: number): void => { if (typeof v === 'string') said.push(uncut(v)); else if (typeof v === 'number') said.push(String(v)); else if (v && typeof v === 'object' && deep < 6) for (const x of Object.values(v)) walk(x, deep + 1); };
      walk(b.input, 0);
      put(str(b.id), [str(b.name), ...said].join('\n'));
    } else if (r.type === 'user' && b.type === 'tool_result' && !obj(obj(r.toolUseResult)?.answers)) put(str(b.tool_use_id), uncut(resultTextOf(b.content)));
  }
  return out;
}

/** Files that reached the person. `asked`: ids of the sends whose answer is not there yet. */
export function sentIn(r: Rec, asked: Set<string>): { id: string; ts: Ms; paths: string[] } | undefined {
  if (r.isSidechain === true) return undefined;
  for (const b of arr(obj(r.message)?.content)) {
    if (r.type === 'assistant' && b.type === 'tool_use' && b.name === 'SendUserFile') asked.add(own(str(b.id)));
    else if (r.type === 'user' && b.type === 'tool_result' && asked.delete(str(b.tool_use_id)) && b.is_error !== true) {
      const paths = arr(obj(r.toolUseResult)?.attachments).map(a => str(a.path)).filter(isAbsolute).map(own);
      if (paths.length) return { id: own(str(b.tool_use_id)), ts: tsOf(r.timestamp), paths };
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ matching */

const word = /[\p{L}\p{N}_]/u;
const isWord = (s: string, i: number): boolean => i >= 0 && i < s.length && word.test(s[i]!);
/** 3: a whole word, 2: how one begins, 1: inside of one. */
function worth(low: string, t: string, i: number): number {
  let best = 0;
  for (let n = 0; i >= 0 && best < 3 && n < 12; i = low.indexOf(t, i + 1), n++) {
    const starts = !isWord(low, i - 1) || !isWord(t, 0), ends = !isWord(low, i + t.length) || !isWord(t, t.length - 1);
    best = Math.max(best, starts ? (ends ? 3 : 2) : 1);
  }
  return best;
}
/** The part of a text around what was found, on one line. */
export function snippet(text: string, terms: readonly string[], max = SNIPPET): string {
  const line = flat(text).trim(), low = fold(line);
  let at = -1, most = 0;
  for (const t of terms) for (let i = low.indexOf(t), n = 0; i >= 0 && n < 40; i = low.indexOf(t, i + 1), n++) { // where most of them are together
    const near = low.slice(Math.max(0, i - 50), i + max - 50), v = terms.reduce((s, x) => s + (near.includes(x) ? 2 : 0), 0) + worth(low.slice(Math.max(0, i - 1), i + t.length + 1), t, i > 0 ? 1 : 0) / 4;
    if (v > most) { most = v; at = i; }
  }
  let from = Math.max(0, at - 50), to = Math.min(line.length, from + max);
  if (to === line.length) from = Math.max(0, to - max);
  if (from > 0) { const s = line.indexOf(' ', from); if (s >= 0 && s < Math.max(from + 1, at) && s - from < 24) from = s + 1; else if (/[\uDC00-\uDFFF]/.test(line[from]!)) from++; }
  if (to < line.length) { const s = line.lastIndexOf(' ', to); if (to - s < 24 && s > at) to = s; else if (/[\uD800-\uDBFF]/.test(line[to - 1]!)) to--; }
  const plain = line.slice(from, to).replace(/\*\*|`+/g, '').replace(/(^|\s)#{1,6}\s/g, '$1').trim();
  return own(`${from > 0 ? '…' : ''}${plain}${to < line.length ? '…' : ''}`);
}

/* --------------------------------------------------------------------- index */

interface Word extends Piece { low: string }
interface Steps { end: number; mark?: FileMark; low: Buffer; starts: number[]; ids: string[]; ts: Ms[]; at: number[]; len: number[] }
interface Doc { sid: string; path: string; size: number; mtimeMs: number; end: number; mark?: FileMark; words: Word[]; chars: number; left?: true /* it did not fit */; title: { custom?: string; agent?: string; ai?: string; first?: string }; cwd?: string; entrypoint?: string; firstTs: Ms; lastTs: Ms; steps?: Steps; asked: Set<string>; sent: { id: string; ts: Ms; paths: string[] }[] }
interface Found { doc: Doc; id: string; ts: Ms; by: SearchBy; word?: Word; step?: number; mask: number; worth: number }

export interface Search { ask(q: SearchRequest): Promise<SearchResult>; around(sid: string, id?: string /* none: its end */): Promise<SearchAround | undefined>; /** Names it is about, for dictation: of a conversation, or of what was talked about last on this machine. */ names(sid?: string): Promise<string[]>; /** What Claude sent to the person, in all of them. */ sent(): Promise<SentFiles>; /** Look at the files now. */ look(): Promise<void>; stop(): void }
export interface SearchOptions {
  paths: Pick<Paths, 'mains'>;
  registry: Pick<Services['registry'], 'get'>;
  home: string; log: Log;
  now?: () => number; wordsMax?: number; stepsMax?: number; waitMs?: number; lookMs?: number;
}

const want = (h: string): boolean => !h.startsWith('{"type":"') || /^\{"type":"(?:user|assistant|attachment|custom-title|agent-name|ai-title)"/.test(h);
const wantSteps = (h: string): boolean => !h.startsWith('{"type":"') || /^\{"type":"(?:user|assistant)"/.test(h);
const pause = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms).unref(); });

export function createSearch(o: SearchOptions): Search {
  const now = o.now ?? Date.now, wordsMax = o.wordsMax ?? WORDS_MAX, stepsMax = o.stepsMax ?? STEPS_MAX, lookMs = o.lookMs ?? LOOK_MS;
  const docs = new Map<string, Doc>(); // by path
  let chars = 0, stopped = false, whole = false, looking: Promise<void> | undefined, lookedAt = -Infinity, done = 0, total = 0;
  let stepping: Promise<void> | undefined, steppingIn: string | undefined, stepsDone = 0, stepsTotal = 0, idle: NodeJS.Timeout | undefined;

  const drop = (d: Doc): void => { chars -= d.chars; docs.delete(d.path); };
  /** The newest fit, always: the oldest go first. */
  function trim(): void {
    if (chars <= wordsMax) return;
    for (const d of [...docs.values()].filter(x => x.words.length).sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (chars <= wordsMax) return;
      chars -= d.chars; d.chars = 0; d.words = []; d.left = true;
    }
  }

  async function take(f: { sid: string; path: string; size: number; mtimeMs: number }): Promise<void> {
    let d = docs.get(f.path);
    if (d && (f.size < d.end || !d.mark || !await sameFile(f.path, d.mark))) { drop(d); d = undefined; }
    if (!d) docs.set(f.path, d = { sid: f.sid, path: f.path, size: -1, mtimeMs: 0, end: 0, words: [], chars: 0, title: {}, firstTs: 0, lastTs: 0, asked: new Set(), sent: [] });
    const it = d;
    const r = await readRecords(f.path, {
      from: it.end, want, background: true, mark: true, keep: 64 << 10,
      onRecord: ({ rec }) => {
        if (rec.type === 'custom-title') { it.title.custom = str(rec.customTitle) || it.title.custom; return; }
        if (rec.type === 'agent-name') { it.title.agent = str(rec.agentName) || it.title.agent; return; }
        if (rec.type === 'ai-title') { it.title.ai = str(rec.aiTitle) || it.title.ai; return; }
        const ts = tsOf(rec.timestamp);
        if (ts) { it.firstTs ||= ts; it.lastTs = Math.max(it.lastTs, ts); }
        if (it.entrypoint === undefined || scripted(it.entrypoint)) it.entrypoint = str(rec.entrypoint) || it.entrypoint; // what a script began, as the deck does with a fork, a person may have gone on with
        if (typeof rec.cwd === 'string' && rec.cwd) it.cwd = rec.cwd;
        const sent = sentIn(rec, it.asked);
        if (sent) it.sent.push(sent);
        for (const p of wordsOf(rec)) {
          if (p.by === 'you') it.title.first ??= oneLine(p.text, 120);
          if (it.left) continue;
          const text = own(cutAt(p.text, PIECE)), low = own(fold(flat(text)));
          it.words.push({ ...p, id: own(p.id), text, low });
          it.chars += text.length; chars += text.length;
        }
      },
    });
    it.end = r.end; it.mark = r.mark; it.size = f.size; it.mtimeMs = f.mtimeMs;
    trim();
  }

  function look(): Promise<void> {
    return looking ??= (async () => {
      const files = await o.paths.mains(), have = new Set(files.map(f => f.path));
      for (const d of [...docs.values()]) if (!have.has(d.path)) drop(d);
      const todo = files.filter(f => { const d = docs.get(f.path); return !d || d.size !== f.size || d.mtimeMs !== f.mtimeMs; });
      total = files.length; done = total - todo.length;
      for (const f of todo) {
        if (stopped) return;
        try { await take(f); } catch (e) { const d = docs.get(f.path); if (d) { d.size = f.size; d.mtimeMs = f.mtimeMs; } o.log.warn('a transcript was not read for the search', e); }
        done++;
      }
      whole = true;
    })().catch(e => { o.log.warn('the search could not look at the transcripts', e); }).finally(() => { looking = undefined; lookedAt = now(); });
  }

  /* ---- steps */

  async function takeSteps(d: Doc): Promise<void> {
    let s = d.steps;
    if (s && (s.end > d.end || !s.mark || !await sameFile(d.path, s.mark))) s = undefined;
    const it = s ?? { end: 0, low: Buffer.alloc(0), starts: [], ids: [], ts: [], at: [], len: [] }, more: Buffer[] = [];
    let at = it.low.length;
    const r = await readRecords(d.path, {
      from: it.end, want: wantSteps, background: true, mark: true, keep: 64 << 10,
      onRecord: l => {
        for (const p of stepsOf(l.rec)) {
          const b = Buffer.from(`${fold(flat(p.text))}\n\0`);
          it.starts.push(at); it.ids.push(own(p.id)); it.ts.push(p.ts); it.at.push(l.offset); it.len.push(l.length);
          more.push(b); at += b.length;
        }
      },
    });
    if (more.length) it.low = Buffer.concat([it.low, ...more]);
    it.end = r.end; it.mark = r.mark;
    d.steps = it;
  }
  function lookSteps(sid?: string): Promise<void> {
    clearTimeout(idle);
    idle = setTimeout(() => { for (const d of docs.values()) d.steps = undefined; }, STEPS_IDLE).unref();
    if (stepping && steppingIn !== undefined && steppingIn !== sid) return stepping.then(() => lookSteps(sid));
    if (!stepping) steppingIn = sid;
    return stepping ??= (async () => {
      const list = [...docs.values()].filter(d => !sid || d.sid === sid).sort((a, b) => b.mtimeMs - a.mtimeMs);
      let room = stepsMax;
      stepsTotal = list.length; stepsDone = 0;
      for (const d of list) {
        if (stopped) return;
        if (room <= 0) d.steps = undefined; else if (!d.steps || d.steps.end < d.end) try { await takeSteps(d); } catch (e) { o.log.warn('the steps of a transcript were not read for the search', e); }
        room -= d.steps?.low.length ?? 0;
        stepsDone++;
      }
    })().finally(() => { stepping = undefined; });
  }
  /** Index of the piece that holds a byte. */
  function holds(starts: readonly number[], at: number): number {
    let a = 0, b = starts.length - 1;
    while (a < b) { const m = (a + b + 1) >> 1; if (starts[m]! <= at) a = m; else b = m - 1; }
    return a;
  }
  function inSteps(d: Doc, terms: readonly string[], ok: (ts: Ms) => boolean): Found[] {
    const s = d.steps, out = new Map<string, Found>(); // what was asked of a tool and what came of it are one step
    if (!s?.ids.length) return [];
    terms.forEach((t, k) => {
      const w = Buffer.from(t);
      for (let i = s.low.indexOf(w); i >= 0;) { // from each piece on to the next one
        const at = holds(s.starts, i), was = out.get(s.ids[at]!), next = s.starts[at + 1] ?? s.low.length;
        if (!was && ok(s.ts[at]!)) out.set(s.ids[at]!, { doc: d, id: s.ids[at]!, ts: s.ts[at]!, by: 'step', step: at, mask: 1 << k, worth: 1 });
        else if (was && !(was.mask & (1 << k))) { was.mask |= 1 << k; was.worth += 1; }
        i = s.low.indexOf(w, next);
      }
    });
    return [...out.values()];
  }
  async function stepText(d: Doc, i: number): Promise<string> {
    const s = d.steps;
    if (!s || s.at[i] === undefined) return '';
    const id = s.ids[i]!, at = s.at[i]!;
    let text = '';
    await readRecords(d.path, { from: at, to: at + s.len[i]! + 1, keep: 64 << 10, onRecord: l => { text = stepsOf(l.rec).find(p => p.id === id)?.text ?? ''; return false; } }).catch(() => undefined);
    return text;
  }

  /* ---- asking */

  const titleOf = (ds: readonly Doc[], s: SessionSummary | undefined): string => s?.name ?? oneLine([...ds].map(d => d.title.custom ?? d.title.agent ?? d.title.ai).find(Boolean) ?? ds.map(d => d.title.first).find(Boolean) ?? '', 120) ?? '';
  /** One that is on the list, or was a conversation of a person: not a script's, not a throwaway of a test. */
  const counts = (ds: readonly Doc[], s: SessionSummary | undefined): boolean => !!s || (ds.some(d => d.title.first) && !ds.some(d => scripted(d.entrypoint)) && !/^zz-/.test(titleOf(ds, s)));

  async function settle(steps: boolean, sid?: string): Promise<SearchResult['reading']> {
    const wait = o.waitMs ?? 1500;
    if (now() - lookedAt > lookMs || looking) await Promise.race([look(), pause(wait)]);
    if (steps && whole) await Promise.race([lookSteps(sid), pause(wait * 2)]);
    if (!whole) return { done, total };
    return steps && stepping ? { done: stepsDone, total: stepsTotal } : undefined;
  }

  async function ask(q: SearchRequest): Promise<SearchResult> {
    const terms = termsOf(q.q), steps = q.steps === true && q.by === undefined, reading = await settle(steps && terms.length > 0, q.sid);
    const more = { ...(reading ? { reading } : {}) };
    if (!enough(terms)) return { hits: [], total: 0, ...more };
    const all = (1 << terms.length) - 1, ok = (ts: Ms): boolean => (q.since === undefined || ts >= q.since) && (q.until === undefined || ts < q.until);

    const by = new Map<string, Doc[]>();
    for (const d of docs.values()) if (!q.sid || d.sid === q.sid) { const l = by.get(d.sid); if (l) l.push(d); else by.set(d.sid, [d]); }
    // A fork has what the other one said as well: it is found once, in the one that is most at hand.
    const list = [...by].map(([sid, ds]) => { const s = o.registry.get(sid), updated = s?.updatedAt ?? Math.max(...ds.map(d => d.lastTs || d.mtimeMs)); return { sid, ds: ds.sort((a, b) => a.firstTs - b.firstTs), s, updated, rank: s ? (s.archivedAt === undefined ? 0 : 1) : 2 }; })
      .filter(x => q.sid !== undefined || counts(x.ds, x.s)).sort((a, b) => a.rank - b.rank || b.updated - a.updated);

    const narrowed = q.by !== undefined || q.since !== undefined || q.until !== undefined;
    const taken = new Set<string>(), out: { x: (typeof list)[number]; found: Found[]; count: number; score: number }[] = [];
    for (const x of list) {
      const found: Found[] = [], name = fold(titleOf(x.ds, x.s)), twice = new Set<string>(); // a moved transcript may be there two times
      for (const d of x.ds) {
        for (const p of d.words) {
          if (q.by !== undefined && p.by !== q.by) continue;
          let mask = 0, w = 0;
          for (let k = 0; k < terms.length; k++) { const i = p.low.indexOf(terms[k]!); if (i >= 0) { mask |= 1 << k; w += worth(p.low, terms[k]!, i); } }
          if (mask && x.ds.length > 1) { const k = `${p.by}${p.id}`; if (twice.has(k)) continue; twice.add(k); }
          if (mask && ok(p.ts) && !taken.has(p.id)) found.push({ doc: d, id: p.id, ts: p.ts, by: p.by, word: p, mask, worth: w });
        }
        if (steps) for (const f of inSteps(d, terms, ok)) { const k = `step${f.id}`; if (twice.has(k) || taken.has(f.id)) continue; twice.add(k); found.push(f); }
      }
      if (!found.length && (x.s || q.sid)) continue; // a name on the list is found by the list
      let have = 0;
      for (const f of found) have |= f.mask;
      const named = terms.reduce((m, t, k) => (name.includes(t) ? m | (1 << k) : m), 0);
      const together = found.filter(f => f.mask === all), shown = together.length ? together : found;
      if (!shown.length && (named !== all || narrowed)) continue; // by its name alone, when nothing says who or when
      if (((have | named) & all) !== all) continue;
      for (const f of shown) taken.add(f.id);
      const best = shown.reduce((m, f) => Math.max(m, f.worth), 0) / (3 * terms.length), last = shown.reduce((m, f) => Math.max(m, f.ts), 0) || x.updated;
      out.push({ x, found: shown, count: shown.length, score: (together.length ? 2 : 0) + best + (named === all ? 0.6 : 0) + 0.15 * Math.min(1, shown.length / 10) + 0.7 * Math.exp(-Math.max(0, now() - last) / (21 * 86_400_000)) });
    }
    out.sort((a, b) => b.score - a.score || b.x.updated - a.x.updated);

    const bits = (n: number): number => { let c = 0; for (let v = n; v; v &= v - 1) c++; return c; };
    const hits: SearchHit[] = [];
    for (const h of out.slice(0, q.sid ? 1 : SESSIONS)) {
      const pick = q.sid ? h.found.sort((a, b) => b.ts - a.ts).slice(0, IN_ONE) : h.found.sort((a, b) => bits(b.mask) - bits(a.mask) || b.worth - a.worth || b.ts - a.ts).slice(0, PARTS), parts: SearchPart[] = [];
      for (const f of pick) { const text = f.word ? f.word.text : await stepText(f.doc, f.step!); if (text) parts.push({ id: f.id, by: f.by, ts: f.ts, text: snippet(text, terms) }); }
      const cwd = h.x.s?.cwdDisplay ?? tilde(h.x.ds.map(d => d.cwd).findLast(Boolean) ?? '', o.home);
      hits.push({ sid: h.x.sid, name: titleOf(h.x.ds, h.x.s) || h.x.sid.slice(0, 8), listed: !!h.x.s, ...(h.x.s?.archivedAt !== undefined ? { archived: true as const } : {}), updatedAt: h.x.updated, cwdDisplay: cwd, count: h.count, score: h.score, parts });
    }
    const left = [...by.values()].flat().filter(d => d.left || (steps && !stepping && !d.steps)).reduce((m, d) => Math.max(m, d.lastTs), 0);
    return { hits, total: out.length, ...more, ...(left ? { left } : {}) };
  }

  async function around(sid: string, id?: string): Promise<SearchAround | undefined> {
    await settle(false);
    const ds = [...docs.values()].filter(d => d.sid === sid).sort((a, b) => a.firstTs - b.firstTs), once = new Set<string>(), words = ds.flatMap(d => d.words).filter(w => { const k = `${w.by}${w.id}`; return !once.has(k) && !!once.add(k); });
    if (!ds.length) return undefined;
    let at = id === undefined ? words.length - 1 : words.findIndex(w => w.id === id);
    const parts = words.map(({ by, ts, text, id: i }, n) => ({ id: i, by, ts, text: n === at ? text : cutAt(text, 6000) }));
    if (at < 0) {
      if (id === undefined) return undefined;
      for (const d of ds) { const i = d.steps ? d.steps.ids.indexOf(id) : -1; if (i < 0) continue;
        const text = await stepText(d, i), ts = d.steps?.ts[i] ?? 0;
        at = words.findIndex(w => w.ts > ts); if (at < 0) at = words.length;
        parts.splice(at, 0, { id, by: 'step', ts, text });
        break; }
      if (at < 0) return undefined;
    }
    const from = Math.max(0, at - (id === undefined ? 5 : 3)), s = o.registry.get(sid);
    return { name: titleOf(ds, s) || sid.slice(0, 8), at: at - from, parts: parts.slice(from, at + 5) };
  }

  async function names(sid?: string): Promise<string[]> {
    await settle(false);
    const of = (d: Doc, most: number): Said[] => d.words.slice(-most).map(w => ({ text: w.text, w: w.by === 'you' ? 3 : 1 }));
    const mine = sid ? namesIn([...docs.values()].filter(d => d.sid === sid).sort((a, b) => a.firstTs - b.firstTs).flatMap(d => of(d, 240)).slice(-240), 36) : [];
    const last = [...docs.values()].filter(d => d.sid !== sid && d.title.first && !scripted(d.entrypoint)).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 12);
    return [...new Set([...mine, ...namesOf(last.map(d => namesIn(of(d, 80), 10)), mine.length ? 20 : 45)])].slice(0, 70);
  }

  async function sent(): Promise<SentFiles> {
    const reading = await settle(false), by = new Map<string, Doc[]>(), all: Omit<SentFile, 'bytes'>[] = [];
    for (const d of docs.values()) { const l = by.get(d.sid); if (l) l.push(d); else by.set(d.sid, [d]); }
    for (const [sid, ds] of by) {
      if (!ds.some(d => d.sent.length)) continue;
      const s = o.registry.get(sid);
      if (!counts(ds, s)) continue;
      const name = titleOf(ds, s) || sid.slice(0, 8);
      for (const d of ds) for (const x of d.sent) for (const path of x.paths) all.push({ path, ts: x.ts, sid, itemId: x.id, name, listed: !!s });
    }
    // Sent twice, it is the same file now. A fork has the other one's as well: it counts for the one on the list.
    all.sort((a, b) => b.ts - a.ts || Number(b.listed) - Number(a.listed));
    const once = new Set<string>(), left = { picture: SENT_MAX, other: SENT_MAX }, files: SentFile[] = [];
    const list = all.filter(f => !once.has(f.path) && !!once.add(f.path));
    for (let i = 0; i < list.length && (left.picture > 0 || left.other > 0); i += 64) {
      const part = list.slice(i, i + 64).filter(f => left[isImagePath(f.path) ? 'picture' : 'other'] > 0);
      const now = await Promise.all(part.map(f => stat(f.path).catch(() => undefined)));
      part.forEach((f, n) => { const st = now[n], k = isImagePath(f.path) ? 'picture' : 'other'; if (st?.isFile() && left[k] > 0) { left[k]--; files.push({ ...f, bytes: st.size }); } });
    }
    return { files, ...(reading ? { reading } : {}) };
  }

  return { ask, around, names, sent, look, stop() { stopped = true; clearTimeout(idle); docs.clear(); chars = 0; } };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const isMs = (v: unknown): v is number | undefined => v === undefined || (typeof v === 'number' && Number.isFinite(v));
export function registerSearch(router: Router, s: Search): void {
  // POST, so that what is searched for is in no log of addresses
  router.on('POST', 'search', async ctx => {
    const b = (await ctx.json<Partial<SearchRequest> | null>()) ?? {};
    if (typeof b.q !== 'string' || b.q.length > 400 || (b.sid !== undefined && (typeof b.sid !== 'string' || !ID.test(b.sid))) || (b.by !== undefined && b.by !== 'you' && b.by !== 'claude') || !isMs(b.since) || !isMs(b.until)) throw new HttpError(400, 'bad-request', 'That is nothing to search for.');
    return s.ask({ q: b.q, sid: b.sid, by: b.by, since: b.since, until: b.until, steps: b.steps === true });
  });
  router.on('GET', 'downloads', () => s.sent());
  router.on('POST', 'voice/names', async ctx => {
    const b = (await ctx.json<{ sid?: unknown } | null>()) ?? {};
    if (b.sid !== undefined && (typeof b.sid !== 'string' || !ID.test(b.sid))) throw new HttpError(400, 'bad-request', 'That is no session.');
    return { names: await s.names(b.sid) };
  });
  router.on('POST', 'search/around', async ctx => {
    const b = (await ctx.json<{ sid?: unknown; id?: unknown } | null>()) ?? {};
    if (typeof b.sid !== 'string' || !ID.test(b.sid) || (b.id !== undefined && (typeof b.id !== 'string' || !ID.test(b.id)))) throw new HttpError(400, 'bad-request', 'That is no place in a conversation.');
    const r = await s.around(b.sid, b.id);
    if (!r) throw new HttpError(404, 'not-found', 'That is not there any more.');
    return r;
  });
}
