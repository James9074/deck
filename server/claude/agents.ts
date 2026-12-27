// Subagents, workflow agents and workflow runs of a session.
//
// The transcripts come from `Sources` (made.ts), which reads each file once and then only what is added. What is added here: the
// journal and the summary of a run, the small meta files, and the rules that turn all of it into one status per agent. A journal has no
// end: an agent that was replaced by another try gets no record, so status is decided per key and only the last try of a key counts.

import type { Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import type { AgentsFeed, AgentStatus, AgentSummary, Ms, RunningCommand, SessionSummary, ToolStatus, WorkflowSummary } from '../../shared/types.ts';
import type { Unsub } from '../services.ts';
import { madeOf, sourcesFor, type RunCall, type Source, type Sources } from './made.ts';
import { tailHelpers } from './tail.ts';
import { clean, cutAt, oneLine, own, tsOf, uncut, type AgentsModule, type Rec, type TailHelpers, type TranscriptDeps, type WorkflowFiles } from './transcript.ts';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/* ----------------------------------------------------------------- journal */

export type TryState = 'open' | 'done' | 'failed' | 'superseded';
export interface JournalTry { agentId: string; key: string; label?: string; phase?: string; ended?: 'done' | 'failed'; result?: string; n: number /* 1 for the first try */ }

/** The log of one workflow run. */
export class Journal {
  launches = 0;
  readonly tries: JournalTry[] = []; // in the order they started
  private readonly byKey = new Map<string, JournalTry[]>();
  private readonly byAgent = new Map<string, JournalTry>();

  add(r: Rec): void {
    const key = str(r.key), agentId = str(r.agentId);
    switch (r.type) {
      case 'launched': this.launches++; return;
      case 'started': case 'restored': case 'resumed': {
        if (!key || !agentId) return;
        const label = str(r.label) && oneLine(r.label as string, 120), phase = str(r.phase) && oneLine(r.phase as string, 80);
        const known = this.byAgent.get(agentId);
        if (known && known.key === key) { known.label ??= label || undefined; known.phase ??= phase || undefined; if (r.type === 'resumed') known.ended = undefined; return; }
        const list = this.byKey.get(key) ?? [];
        const t: JournalTry = { agentId: own(agentId), key: own(key), n: list.length + 1, ...(label ? { label } : {}), ...(phase ? { phase } : {}) };
        list.push(t);
        this.byKey.set(t.key, list); this.byAgent.set(t.agentId, t); this.tries.push(t);
        return;
      }
      case 'result': case 'failed': {
        const t = (agentId ? this.byAgent.get(agentId) : undefined) ?? (key ? this.byKey.get(key)?.at(-1) : undefined);
        if (!t) return;
        t.ended = r.type === 'result' ? 'done' : 'failed';
        if (r.type === 'result') t.result = resultHead(r.result, 400);
      }
    }
  }
  of(agentId: string): JournalTry | undefined { return this.byAgent.get(agentId); }
  stateOf(t: JournalTry): TryState {
    if (t.ended) return t.ended;
    return this.byKey.get(t.key)?.at(-1) === t ? 'open' : 'superseded';
  }
}

/** A file that only grows, folded record by record. */
class Folded<T extends { add(r: Rec): void }> {
  value: T;
  mtimeMs = 0;
  private ino = -1; private size = -1; private end = 0;
  private running: Promise<T> | undefined;
  private readonly file: string; private readonly make: () => T; private readonly tail: TailHelpers;
  constructor(file: string, make: () => T, tail: TailHelpers) { this.file = file; this.make = make; this.tail = tail; this.value = make(); }
  private looked = 0;
  /** `fresh` ms: do not even stat a file that was looked at that recently. */
  update(fresh = 0): Promise<T> {
    if (fresh && Date.now() - this.looked < fresh) return Promise.resolve(this.value);
    return this.running ??= (async () => {
      let st: Stats;
      try { st = await fsp.stat(this.file); } catch { return this.value; }
      this.looked = Date.now();
      if (st.ino !== this.ino || st.size < this.end) { this.value = this.make(); this.end = 0; this.size = -1; this.ino = st.ino; }
      if (st.size === this.size) return this.value;
      const v = this.value;
      const r = await this.tail.read(this.file, { from: this.end, keep: 4096, onRecord: x => { v.add(x.rec); } });
      this.end = Math.max(this.end, r.end); this.size = st.size; this.mtimeMs = st.mtimeMs;
      return v;
    })().finally(() => { this.running = undefined; });
  }
}

/* ------------------------------------------------------- summaries, scripts */

export interface RunRow { agentId?: string; label: string; phase?: string; state: string; model?: string; startedAt?: Ms; queuedAt?: Ms; durationMs?: number; tokens?: number; toolCalls?: number; attempt?: number; cached: boolean; error?: string; result?: string; last?: string }
export interface RunSummary {
  name?: string; summary?: string; status: string; startTime?: Ms; endTime?: Ms; tokens?: number; toolCalls?: number; phases: { title: string; detail?: string }[];
  rows: RunRow[]; logs: string[]; result?: string; error?: string; model?: string;
}

export function parseRun(v: unknown): RunSummary | null {
  const r = v as Record<string, any> | null;
  if (!r || typeof r !== 'object') return null;
  const start = num(r.startTime), dur = num(r.durationMs);
  const rows: RunRow[] = [];
  for (const p of (Array.isArray(r.workflowProgress) ? r.workflowProgress : []) as Record<string, any>[]) {
    if (p?.type !== 'workflow_agent') continue;
    rows.push({
      agentId: str(p.agentId), label: oneLine(str(p.label) ?? 'agent', 120), phase: str(p.phaseTitle) && oneLine(p.phaseTitle as string, 80), state: str(p.state) ?? '', model: str(p.model),
      startedAt: num(p.startedAt), queuedAt: num(p.queuedAt), durationMs: num(p.durationMs), tokens: num(p.tokens), toolCalls: num(p.toolCalls), attempt: num(p.attempt), cached: p.cached === true,
      error: str(p.error) && cutAt(clean(p.error as string), 600), result: str(p.resultPreview) && cutAt(clean(p.resultPreview as string), 400), last: str(p.lastToolSummary) ?? str(p.lastToolName),
    });
  }
  return {
    name: str(r.workflowName) && oneLine(r.workflowName as string, 120), summary: str(r.summary) && oneLine(r.summary as string, 400), status: str(r.status) ?? 'completed', startTime: start,
    endTime: tsOf(r.timestamp) || (start !== undefined && dur !== undefined ? start + dur : undefined),
    tokens: num(r.totalTokens), toolCalls: num(r.totalToolCalls),
    phases: (Array.isArray(r.phases) ? r.phases as Record<string, unknown>[] : []).filter(p => str(p?.title)).slice(0, 60).map(p => ({ title: oneLine(p.title as string, 80), ...(str(p.detail) ? { detail: oneLine(p.detail as string, 200) } : {}) })),
    rows, logs: (Array.isArray(r.logs) ? r.logs : []).filter((l: unknown): l is string => typeof l === 'string').slice(-200).map((l: string) => oneLine(l, 400)),
    result: r.result === undefined || r.result === null ? undefined : resultHead(r.result, 2000), error: str(r.error) && cutAt(clean(r.error as string), 1000), model: str(r.defaultModel),
  };
}

/** Name, description and planned phases from a script's `export const meta`. The text is looked at, never run. */
export function scriptMeta(text: string): { name?: string; description?: string; phases: { title: string; detail?: string }[] } {
  const at = /export\s+const\s+meta\s*=\s*\{/.exec(text);
  if (!at) return { phases: [] };
  const body = block(text, at.index + at[0].length - 1, '{', '}');
  const own1 = (src: string, key: string): string | undefined => {
    const m = new RegExp(`(?:^|[{,\\s])["']?${key}["']?\\s*:\\s*(?:'((?:[^'\\\\\\n]|\\\\.)*)'|"((?:[^"\\\\\\n]|\\\\.)*)"|\`((?:[^\`\\\\]|\\\\.)*)\`)`).exec(src);
    const v = m?.[1] ?? m?.[2] ?? m?.[3];
    return v === undefined ? undefined : oneLine(v.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/\\n/g, ' ').replace(/\\(.)/g, '$1'), 300);
  };
  const p = /["']?phases["']?\s*:\s*\[/.exec(body);
  const phases: { title: string; detail?: string }[] = [];
  let head = body;
  if (p) {
    const list = block(body, p.index + p[0].length - 1, '[', ']');
    head = body.slice(0, p.index) + body.slice(p.index + p[0].length - 1 + list.length);
    for (let i = list.indexOf('{'); i >= 0 && phases.length < 60;) {
      const one = block(list, i, '{', '}');
      const title = own1(one, 'title');
      if (title) { const detail = own1(one, 'detail'); phases.push({ title, ...(detail ? { detail } : {}) }); }
      i = list.indexOf('{', i + Math.max(1, one.length));
    }
  }
  return { name: own1(head, 'name'), description: own1(head, 'description'), phases };
}

/** The text from an opening bracket to the one that closes it. Brackets in strings do not count. */
function block(s: string, from: number, open: string, close: string): string {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < s.length && s[i] !== c; i++) if (s[i] === '\\') i++;
    } else if (c === '/' && s[i + 1] === '/') { const nl = s.indexOf('\n', i); i = nl < 0 ? s.length : nl; } else if (c === open) depth++;
    else if (c === close && --depth === 0) return s.slice(from, i + 1);
  }
  return s.slice(from);
}

/** The start of a result, as text. */
export function resultHead(v: unknown, max: number): string {
  let s: string;
  if (typeof v === 'string') s = uncut(v);
  else { try { s = JSON.stringify(v, (_k, x: unknown) => (typeof x === 'string' ? (x.length > max ? `${cutAt(uncut(x), max)}…` : x) : x), 1) ?? ''; } catch { s = ''; } }
  s = clean(s.length > max * 4 ? s.slice(0, max * 4) : s).trim();
  return own(s.length > max ? `${cutAt(s, max - 1)}…` : s);
}

/** One plain line out of a report, which is often JSON. */
export function reportLine(text: string | undefined, max = 200): string {
  if (!text) return '';
  // Asked for every agent at every change, and nearly always about the same text.
  const key = `${max}\0${text}`, known = lines.get(key);
  if (known !== undefined) return known;
  if (lines.size > 4000) lines.clear();
  const line = lineOfReport(text, max);
  lines.set(key, line);
  return line;
}
const lines = new Map<string, string>();
function lineOfReport(text: string, max: number): string {
  const t = text.trim();
  if (/^[[{]/.test(t)) {
    const whole = plainJson(t);
    if (whole) return oneLine(whole, max);
    const said = /"(?:summary|message|verdict|conclusion|result|headline|title|text|answer|description|report)"\s*:\s*"((?:[^"\\]|\\.){3,})/.exec(t)?.[1];
    if (said) { let u = said; try { u = JSON.parse(`"${said.replace(/\\+$/, '')}"`) as string; } catch { /* cut inside an escape */ } return firstLine(u, max); }
    return oneLine(t.replace(/[{}[\]"]/g, ' ').replace(/\s*,\s*/g, ', '), max);
  }
  return firstLine(t, max);
}
/** A whole JSON result in words: what it says about itself, else its simple fields. Undefined when it is cut off. */
function plainJson(t: string): string | undefined {
  let v: unknown;
  try { v = JSON.parse(t); } catch { return undefined; }
  if (Array.isArray(v)) return v.length === 0 ? 'Nothing' : `${v.length} ${v.length === 1 ? 'entry' : 'entries'}`;
  if (v === null || typeof v !== 'object') return String(v);
  const o = v as Record<string, unknown>;
  for (const k of ['summary', 'message', 'verdict', 'conclusion', 'result', 'headline', 'title', 'text', 'answer', 'description', 'report']) if (typeof o[k] === 'string' && (o[k] as string).trim()) return firstLine(o[k] as string, 400);
  const words = Object.entries(o).slice(0, 8).map(([k, x]) => `${k}: ${Array.isArray(x) ? (x.length ? (x.every(y => typeof y === 'string' && y.length < 30) && x.length <= 4 ? x.join(', ') : x.length) : 'none') : x !== null && typeof x === 'object' ? Object.keys(x).length : String(x)}`);
  return words.length ? words.join(', ') : 'Done';
}
function firstLine(text: string, max: number): string {
  for (const raw of clean(text).split('\n')) {
    const l = raw.replace(/^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_]{2}([^*_\n]+)[*_]{2}/g, '$1').replace(/`([^`]*)`/g, '$1').trim();
    if (/[\p{L}\p{N}]{2}/u.test(l)) return oneLine(l, max);
  }
  return oneLine(text, max);
}

/* -------------------------------------------------------------------- meta */

export interface AgentMeta { type?: string; description?: string; toolUseId?: string; depth?: number; parentAgentId?: string; model?: string; phase?: string; stopped: boolean }
export function parseMeta(v: unknown): AgentMeta | null {
  const r = v as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return null;
  return { type: str(r.agentType), description: str(r.description) && oneLine(r.description as string, 160), toolUseId: str(r.toolUseId), depth: num(r.spawnDepth), parentAgentId: str(r.parentAgentId), model: str(r.model), phase: str(r.workflowPhase) && oneLine(r.workflowPhase as string, 80), stopped: r.stoppedByUser === true };
}

class JsonCache {
  private readonly hits = new Map<string, { size: number; mtimeMs: number; ino: number; checked: number; value: unknown }>();
  /** Parsed once per change. `fresh` ms: do not even stat a file that was looked at that recently. */
  async get<T>(file: string, parse: (v: unknown) => T | null, o: { fresh?: number; text?: (s: string) => T | null; max?: number } = {}): Promise<{ value: T; mtimeMs: number } | null> {
    const now = Date.now(), hit = this.hits.get(file);
    if (hit && o.fresh && now - hit.checked < o.fresh) return hit.value === null ? null : { value: hit.value as T, mtimeMs: hit.mtimeMs };
    let st: Stats;
    try { st = await fsp.stat(file); } catch { this.hits.delete(file); return null; }
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) { hit.checked = now; return hit.value === null ? null : { value: hit.value as T, mtimeMs: hit.mtimeMs }; }
    if (!st.isFile() || st.size > (o.max ?? 32 << 20)) return null;
    let value: T | null = null;
    try { const text = await fsp.readFile(file, 'utf8'); value = o.text ? o.text(text) : parse(JSON.parse(text)); } catch {
      return hit?.value ? { value: hit.value as T, mtimeMs: hit.mtimeMs } : null; // half written
    }
    if (this.hits.size > 20_000) this.hits.clear();
    this.hits.set(file, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, checked: now, value });
    return value === null ? null : { value, mtimeMs: st.mtimeMs };
  }
}

/* ------------------------------------------------------------------ status */

export interface SubagentInput {
  live: boolean; // the session has a process
  procStart?: Ms; // when that process took the session up
  item?: ToolStatus; itemEnd?: Ms; // of the call that started it
  end?: 'done' | 'failed' | 'interrupted'; // how its own records end
  lastTs?: Ms;
  stopped?: boolean; // by the person, as its meta says
}
export function subagentStatus(a: SubagentInput): AgentStatus {
  if (a.end === 'done') return 'done';
  if (a.end === 'failed') return 'failed';
  if (a.end === 'interrupted') return 'stopped';
  // It was running in a process that is no longer there.
  const orphan = !a.live || (a.procStart !== undefined && a.lastTs !== undefined && a.procStart > a.lastTs + 5000);
  if (a.item && a.item !== 'running' && a.item !== 'waiting') {
    const resumed = !orphan && a.lastTs !== undefined && a.itemEnd !== undefined && a.lastTs > a.itemEnd + 3000;
    if (!resumed) return a.item === 'ok' ? 'done' : a.item === 'error' ? 'failed' : 'stopped';
  }
  if (a.stopped || orphan) return 'stopped';
  return 'running';
}

/**
 * A session that nobody has looked at for a while is read anew, and its agents are listed before that is done. Until then nothing says how one of them ended:
 * it is called running only if it still writes, or if the thread that started it was read and waits for it.
 */
const QUIET_MS = 2 * 60_000;
export const isUnread = (s: Pick<Source, 'read' | 'state' | 'wroteAt'>, now: number): boolean => !s.read && s.state !== 'old' && now - s.wroteAt > QUIET_MS;

export interface WorkflowAgentInput { runLive: boolean; journal?: TryState; row?: string /* state in the run summary */; end?: 'done' | 'failed' | 'interrupted' }
export function workflowAgentStatus(a: WorkflowAgentInput): AgentStatus {
  if (a.journal === 'done') return 'done';
  if (a.journal === 'failed') return 'failed';
  if (a.journal === 'superseded') return 'stopped';
  if (a.row === 'done') return 'done';
  if (a.row === 'error') return 'failed';
  if (a.end === 'done') return 'done';
  if (!a.runLive || a.end === 'interrupted') return 'stopped';
  return 'running'; // an API error at the end of a live file is retried
}

/**
 * A workflow agent whose part is done can be sent a message; it then goes on, in its own file or in a second one, and no journal says so.
 * `quietMs`: how long its records have been without an end although the journal has one. The end comes with them, but a moment later.
 */
export interface ResumedInput { live: boolean; procStart?: Ms; end?: 'done' | 'failed' | 'interrupted'; lastTs?: Ms; second: boolean; journal?: TryState; runEnd?: Ms /* when the run ended, if it did */; quietMs: number }
export function worksAgain(a: ResumedInput): boolean {
  if (!a.live || a.end !== undefined || a.lastTs === undefined || (a.procStart !== undefined && a.procStart > a.lastTs + 5000)) return false;
  return a.second || (a.runEnd !== undefined && a.lastTs > a.runEnd + 3000) || (a.journal === 'done' && a.quietMs > 4000);
}

export interface RunInput { live: boolean; procStart?: Ms; call?: Pick<RunCall, 'status' | 'ts'>; summary?: { status: string; at: Ms }; journalAt?: Ms; lastTs?: Ms }
export function runStatus(r: RunInput): WorkflowSummary['status'] {
  const relaunched = r.summary !== undefined && r.call !== undefined && r.call.ts > r.summary.at + 1000;
  if (r.summary && !relaunched) return r.summary.status === 'completed' ? 'done' : r.summary.status === 'failed' ? 'failed' : 'stopped';
  const last = Math.max(r.journalAt ?? 0, r.lastTs ?? 0, r.call?.ts ?? 0);
  const orphan = !r.live || (r.procStart !== undefined && last > 0 && r.procStart > last + 5000);
  if (r.call && r.call.status !== 'running' && r.call.status !== 'waiting') {
    if (r.call.status === 'error') return 'failed';
    if (r.call.status === 'interrupted') return 'stopped';
    // Its notice came, but the summary is not written yet. Without one after a while the notice has to do.
    if (orphan || Date.now() - last > 30_000) return 'done';
  }
  return orphan ? 'stopped' : 'running';
}

/* -------------------------------------------------------------- one session */

export interface Counted { agents: SessionSummary['agents']; workflows: SessionSummary['workflows'] }
const counted = new Map<string, Counted & { plainFailed: Ms[]; active: boolean; live: boolean; at: number }>();
/** Exact counts from a feed that is kept up to date, else undefined. What was counted while the session had no process says nothing once it has one. */
export function lastAgentCounts(claudeDir: string, sid: string, now: number, live?: boolean, asked = 0): Counted | undefined {
  const c = counted.get(`${claudeDir}\0${sid}`);
  if (!c || (live !== undefined && c.live !== live) || !(c.active || (!c.live && now - c.at < 600_000))) return undefined;
  return { agents: { ...c.agents, failed: c.agents.failed + c.plainFailed.filter(t => t >= asked).length }, workflows: c.workflows };
}

class Agents {
  readonly sources: Sources;
  private readonly d: TranscriptDeps;
  private readonly journals = new Map<string, Folded<Journal>>();
  private readonly json = new JsonCache();
  private readonly listeners = new Set<(f: AgentsFeed) => void>();
  private feedCache: AgentsFeed;
  private body = '';
  private off: Unsub[] = [];
  private timer: NodeJS.Timeout | undefined;
  private poll: NodeJS.Timeout | undefined;
  private building: Promise<void> | undefined;
  private again = false;
  private told = 0; // the rev the listeners have
  private busy = new Set<string>(); // runs that went on last time
  private all: Pick<AgentsFeed, 'agents' | 'workflows'> = { agents: [], workflows: [] };
  private readonly unended = new Map<string, number>(); // agents with an end in the journal and none in their records, since when

  constructor(d: TranscriptDeps, sid: string) {
    this.d = d;
    this.sources = sourcesFor(d, sid);
    this.feedCache = { sid, rev: 0, agents: [], workflows: [] };
  }
  get users(): number { return this.listeners.size; }

  subscribe(cb: (f: AgentsFeed) => void): Unsub {
    const call = (f: AgentsFeed): void => cb(f);
    this.listeners.add(call);
    if (this.body) cb(this.feedCache);
    if (!this.off.length) {
      this.off.push(this.sources.watch(() => this.soon()));
      const made = madeOf(this.d, this.sources.sid);
      if (made) this.off.push(made.watch(() => this.soon()));
      // A journal can grow without any transcript growing, and the end of a process is the end of its agents.
      this.poll = setInterval(() => { if (this.feedCache.workflows.some(w => w.status === 'running')) this.soon(); }, 1500);
      this.poll.unref();
    }
    this.soon(this.body ? 50 : 150);
    return () => {
      if (!this.listeners.delete(call) || this.listeners.size) return;
      this.release();
    };
  }
  private release(): void {
    for (const u of this.off.splice(0)) u();
    clearInterval(this.poll); clearTimeout(this.timer);
    this.poll = undefined; this.timer = undefined;
    const c = counted.get(this.key);
    if (c) c.active = false;
  }
  stop(): void { this.listeners.clear(); this.release(); }

  async feed(): Promise<AgentsFeed> {
    const release = this.sources.hold();
    try {
      await this.sources.settled(2500); // the journal and the summary say most of it; the rest follows to whoever is subscribed
      await this.build();
      const { older: _, ...f } = this.feedCache;
      return { ...f, ...this.all };
    } finally { release(); }
  }

  private get key(): string { return `${this.d.config.claudeDir}\0${this.sources.sid}`; }

  private soon(ms?: number): void {
    if (this.timer || !this.listeners.size) return;
    const wait = ms ?? (this.sources.ready ? Math.min(2000, 350 + this.body.length / 1500) : 900 + this.body.length / 400);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.build();
    }, wait);
    this.timer.unref();
  }

  private scriptOf(run: string): string | undefined {
    for (const s of this.sources.list.values()) { const p = s.facts.runs.get(run)?.script; if (p && path.isAbsolute(p)) return p; }
    return undefined;
  }

  private build(): Promise<void> {
    if (this.building) { this.again = true; return this.building; }
    return this.building = (async () => {
      do { this.again = false; await this.assemble(); } while (this.again);
      if (this.feedCache.rev === this.told) return;
      this.told = this.feedCache.rev;
      for (const cb of [...this.listeners]) cb(this.feedCache); // whoever asked for it: an answer to one request is news to the others
    })().catch((e: unknown) => { this.d.log.warn('agents could not be listed', e); }).finally(() => { this.building = undefined; });
  }

  private async assemble(): Promise<void> {
    const { sources, d } = this, files = sources.files;
    if (!files) { await sources.settled(2000); if (!sources.files) return; }
    const f = sources.files!;
    const metas = new Map<string, AgentMeta>();
    const agentFiles = [...f.agents.values()];
    for (let i = 0; i < agentFiles.length; i += 32) {
      await Promise.all(agentFiles.slice(i, i + 32).map(async a => {
        const state = sources.list.get(a.id)?.state, m = a.meta ? await this.json.get(a.meta, parseMeta, { fresh: state === 'old' || state === 'parked' ? 600_000 : 30_000, max: 1 << 20 }) : null;
        if (m) metas.set(a.id, m.value);
      }));
    }
    const runs = new Map<string, { files: WorkflowFiles; journal?: Journal; journalAt?: Ms; summary?: RunSummary; summaryAt?: Ms; script?: ReturnType<typeof scriptMeta> }>();
    await Promise.all([...f.workflows.values()].map(async w => {
      const r: { files: WorkflowFiles; journal?: Journal; journalAt?: Ms; summary?: RunSummary; summaryAt?: Ms; script?: ReturnType<typeof scriptMeta> } = { files: w };
      if (w.journal) {
        let j = this.journals.get(w.journal);
        if (!j) this.journals.set(w.journal, j = new Folded(w.journal, () => new Journal(), d.tail));
        r.journal = await j.update(w.summary && !this.busy.has(w.id) ? 10_000 : 0); r.journalAt = j.mtimeMs || undefined;
      }
      if (w.summary) { const s = await this.json.get(w.summary, parseRun, { fresh: this.busy.has(w.id) ? 0 : 5000 }); if (s) { r.summary = s.value; r.summaryAt = s.value.endTime ?? s.mtimeMs; } }
      const script = w.script ?? this.scriptOf(w.id); // one that was started from a file of its own is not beside the records
      if (script) { const s = await this.json.get<ReturnType<typeof scriptMeta>>(script, () => null, { text: scriptMeta, fresh: 60_000, max: 4 << 20 }); if (s) r.script = s.value; }
      runs.set(w.id, r);
    }));
    await d.live.fresh(sources.sid).then(p => { sources.proc = p; }, () => {});
    // One that another agent started, where neither is read: nothing but its own end tells how it ended.
    const told = new Set<string>(), alone: Source[] = [];
    for (const s of sources.list.values()) for (const id of s.facts.agents.keys()) told.add(id);
    for (const s of sources.list.values()) if (s.state === 'old' && s.key && !s.info && !s.peeked && !told.has(s.key) && !f.agents.get(s.key)?.workflowId) alone.push(s);
    for (let i = 0; i < alone.length; i += 16) await Promise.all(alone.slice(i, i + 16).map(async s => { s.peeked = true; const info = await d.peek(s.ref).catch(() => undefined); if (info && s.state === 'old' && !s.info) s.info = info; }));
    this.assembleNow(metas, runs);
  }

  private assembleNow(metas: Map<string, AgentMeta>, runs: Map<string, { files: WorkflowFiles; journal?: Journal; journalAt?: Ms; summary?: RunSummary; summaryAt?: Ms; script?: ReturnType<typeof scriptMeta> }>): void {
    const { sources, d } = this, sid = sources.sid, f = sources.files!;
    const live = sources.live, procStart = sources.since;
    const images = madeOf(d, sid)?.imagesByAgent() ?? imagesOf(sources);
    // Which call started which agent and run, and in whose transcript.
    const started = new Map<string, { itemId: string; status: ToolStatus; ts: Ms; end?: Ms; error?: string; label?: string; by?: string }>();
    const runCalls = new Map<string, RunCall>();
    for (const s of sources.list.values()) {
      for (const [id, c] of s.facts.agents) { const k = started.get(id); if (!k || c.ts < k.ts) started.set(id, { ...c, ...(s.key ? { by: s.key } : {}) }); }
      for (const [id, c] of s.facts.runs) { const k = runCalls.get(id); if (!k || c.ts >= k.ts) runCalls.set(id, c); }
    }

    const wake: Source[] = [];
    let open: Set<string> | undefined;
    const isOpen = (id: string): boolean => (open ??= new Set([...sources.list.values()].flatMap(s => [...s.facts.running]))).has(id);
    const agents = new Map<string, AgentSummary>();
    const base = (id: string, s: Source | undefined, meta: AgentMeta | undefined, model?: string): Pick<AgentSummary, 'id' | 'sid' | 'toolCalls' | 'made' | 'depth'> & Partial<AgentSummary> => {
      const info = s?.info, pic = images.get(id);
      const m = info?.model ?? d.models.ref(meta?.model) ?? d.models.ref(model);
      return {
        id, sid, toolCalls: info?.toolCalls ?? 0, made: { images: pic?.count ?? 0, files: s?.facts.writes ?? 0 }, depth: meta?.depth ?? 1,
        ...(m ? { model: m } : {}), ...(meta?.type ? { type: meta.type } : {}),
        ...(info?.firstTs ? { startedAt: info.firstTs } : {}), ...(info?.lastTs ? { updatedAt: info.lastTs } : s?.state === 'old' ? { updatedAt: Math.round(s.mtimeMs) } : {}),
        ...(info?.contextTokens !== undefined ? { tokens: info.contextTokens } : {}), ...(pic ? { latestMedia: pic.latest } : {}),
      };
    };
    const lineOf = (status: AgentStatus, s: Source | undefined, o: { error?: string; result?: string; superseded?: boolean; last?: string } = {}): string => {
      const info = s?.info;
      if (status === 'failed') return oneLine(o.error ?? info?.error ?? s?.facts.lastError?.text ?? 'Failed', 200);
      if (status === 'done') return reportLine(info?.report) || reportLine(o.result) || reportLine(info?.lastText) || 'Done';
      if (status === 'queued') return 'Waiting to start';
      if (status === 'stopped') return o.superseded ? 'Stalled, then tried again' : oneLine(info?.lastAction ?? o.last ?? reportLine(info?.lastText) ?? '', 200) || 'Stopped';
      return oneLine(info?.lastAction ?? reportLine(info?.lastText) ?? '', 200) || 'Starting';
    };
    const finish = (a: AgentSummary, s: Source | undefined, error?: string): AgentSummary => {
      if (a.status !== 'running' && a.status !== 'queued' && a.endedAt === undefined && a.updatedAt !== undefined) a.endedAt = a.updatedAt;
      if (a.status === 'running' || a.status === 'queued') delete a.endedAt;
      if (a.status === 'failed') { const e = error ?? s?.info?.error ?? s?.facts.lastError?.text; if (e) a.error = cutAt(clean(e), 600); }
      return a;
    };

    /* ---- workflows and their agents */
    const workflows: WorkflowSummary[] = [];
    for (const [id, r] of runs) {
      const call = runCalls.get(id);
      const lastTs = Math.max(0, ...r.files.agentIds.map(a => sources.list.get(a)?.info?.lastTs ?? 0));
      const firstTs = Math.min(Infinity, ...r.files.agentIds.map(a => sources.list.get(a)?.info?.firstTs ?? Infinity));
      const status = runStatus({ live, procStart, call, ...(r.summary ? { summary: { status: r.summary.status, at: r.summaryAt ?? 0 } } : {}), journalAt: r.journalAt, lastTs: lastTs || undefined });
      const runLive = status === 'running';
      const rows = new Map<string, RunRow>(), loose: RunRow[] = [];
      for (const row of r.summary?.rows ?? []) if (row.agentId) { const k = rows.get(row.agentId); if (!k || k.cached) rows.set(row.agentId, row); } else loose.push(row);
      const ids = new Set<string>([...(r.journal?.tries.map(t => t.agentId) ?? []), ...rows.keys(), ...r.files.agentIds]);
      const mine: AgentSummary[] = [], inRun = new Map<string, AgentStatus>(); // how its part of the run went, for one that does something else now
      for (const aid of ids) {
        const s = sources.list.get(aid), meta = metas.get(aid), t = r.journal?.of(aid), row = rows.get(aid), second = (f.agents.get(aid)?.files.length ?? 0) > 1;
        const js = t && r.journal!.stateOf(t);
        // A relaunch has no summary of its own yet; the old one says nothing about agents that are running again.
        let st = workflowAgentStatus({ runLive, journal: js, row: runLive ? undefined : row?.state, end: s?.info?.end });
        if ((st === 'done' || st === 'failed') && s?.caughtUp && s.info) {
          const { end, lastTs } = s.info, now = Date.now();
          if (end === undefined && js === 'done' && live) { if (!this.unended.has(aid)) { this.unended.set(aid, now); this.soon(4500); } } else this.unended.delete(aid);
          const after = second && end !== undefined ? subagentStatus({ live, procStart, end, lastTs })
            : worksAgain({ live, procStart, end, lastTs, second, journal: js, runEnd: runLive ? undefined : r.summaryAt, quietMs: now - (this.unended.get(aid) ?? now) }) ? 'running' : st;
          if (after !== st) { inRun.set(aid, st); st = after; }
        }
        const at = s?.info?.lastTs;
        if (st === 'running' && js === 'open' && at !== undefined && Math.max(procStart ?? 0, call?.ts ?? 0) > at + 5000) st = 'stopped'; // its process, or that launch of the run, is gone
        if (st === 'running' && s?.state === 'old') { if (js === 'open') wake.push(s); else st = 'stopped'; } // quiet for long: in a long command, or left behind
        const label = t?.label ?? meta?.description ?? row?.label.replace(/ \(retry \d+\)$/, '') ?? oneLine(s?.info?.prompt ?? '', 80) ?? aid;
        const started1 = s?.info?.firstTs ?? row?.startedAt ?? (s?.state === 'old' ? call?.ts ?? Math.round(s.mtimeMs) : undefined);
        const a: AgentSummary = {
          ...base(aid, s, meta, row?.model), kind: 'workflow', label: (label || aid) + (t && t.n > 1 ? ` (retry ${t.n - 1})` : ''), workflowId: id, status: st,
          line: lineOf(st, s, { error: row?.error, result: second && s?.info?.lastText ? undefined : t?.result ?? row?.result, superseded: js === 'superseded', last: row?.last }),
          ...(started1 !== undefined ? { startedAt: started1 } : {}),
        };
        const phase = t?.phase ?? meta?.phase ?? row?.phase;
        if (phase) a.phase = phase;
        if (call) a.itemId = call.itemId;
        if (a.tokens === undefined && row?.tokens !== undefined) a.tokens = row.tokens;
        if (!a.toolCalls && row?.toolCalls) a.toolCalls = row.toolCalls;
        if (a.updatedAt === undefined && row?.startedAt !== undefined) a.updatedAt = row.startedAt + (row.durationMs ?? 0);
        mine.push(finish(a, s, row?.error));
      }
      loose.forEach((row, i) => { // failed before it started, or never did
        const st: AgentStatus = row.state === 'error' ? 'failed' : row.state === 'done' ? 'done' : 'stopped';
        mine.push(finish({ ...base(`${id}-row${i}`, undefined, undefined, row.model), kind: 'workflow', label: row.label, workflowId: id, status: st, line: lineOf(st, undefined, { error: row.error, result: row.result }), ...(row.phase ? { phase: row.phase } : {}), ...(call ? { itemId: call.itemId } : {}), ...((row.startedAt ?? row.queuedAt) !== undefined ? { startedAt: row.startedAt ?? row.queuedAt, updatedAt: (row.startedAt ?? row.queuedAt)! + (row.durationMs ?? 0) } : {}) }, undefined, row.error));
      });
      mine.sort(byStart);
      for (const a of mine) agents.set(a.id, a);

      const superseded = new Set(r.journal?.tries.filter(t => r.journal!.stateOf(t) === 'superseded').map(t => t.agentId) ?? []);
      const counting = mine.filter(a => !superseded.has(a.id));
      const planned = r.summary?.phases.length ? r.summary.phases : r.script?.phases ?? [];
      const phases = planned.map(p => ({ ...p, agentIds: [] as string[] }));
      for (const a of mine) {
        if (!a.phase) continue;
        let p = phases.find(x => x.title === a.phase);
        if (!p) phases.push(p = { title: a.phase, agentIds: [] });
        p.agentIds.push(a.id);
      }
      const n = (s: AgentStatus): number => counting.filter(a => (inRun.get(a.id) ?? a.status) === s).length;
      const tokens = r.summary?.tokens && !runLive ? r.summary.tokens : sum(mine.map(a => a.tokens)), toolCalls = r.summary?.toolCalls && !runLive ? r.summary.toolCalls : sum(mine.map(a => a.toolCalls));
      const startedAt = (r.summary && !runLive ? r.summary.startTime : undefined) ?? (Number.isFinite(firstTs) ? Math.min(firstTs, call?.ts ?? firstTs) : call?.ts);
      const endedAt = runLive ? undefined : r.summaryAt ?? (lastTs || call?.end || r.journalAt || undefined);
      const summary = r.summary?.summary ?? r.script?.description ?? call?.summary;
      const result = runLive ? undefined : r.summary?.error ?? r.summary?.result;
      workflows.push({
        id, sid, ...(call ? { itemId: call.itemId } : {}), name: r.summary?.name ?? r.script?.name ?? call?.name ?? nameFromScript(r.files.script, id) ?? id, ...(summary ? { summary } : {}), status,
        ...(startedAt !== undefined ? { startedAt } : {}), ...(endedAt !== undefined ? { endedAt: Math.round(endedAt) } : {}),
        phases, agentIds: mine.map(a => a.id),
        totals: { agents: counting.length, running: n('running'), done: n('done'), failed: n('failed'), ...(tokens ? { tokens } : {}), ...(toolCalls ? { toolCalls } : {}) },
        logs: r.summary?.logs ?? [], ...(result ? { resultHead: result } : {}),
      });
    }

    /* ---- agents from the Agent tool */
    const plain = new Set<string>();
    for (const a of f.agents.values()) if (!a.workflowId && !agents.has(a.id)) plain.add(a.id);
    for (const id of started.keys()) if (!agents.has(id)) plain.add(id);
    for (const id of plain) {
      const s = sources.list.get(id), meta = metas.get(id), call = started.get(id);
      if (!meta && !call && !/^a[0-9a-f]{12,}$/.test(id)) continue; // compaction and other helpers of the CLI's own
      let status = subagentStatus({ live, procStart, item: call?.status, itemEnd: call?.end, end: s?.info?.end, lastTs: s?.info?.lastTs ?? call?.ts, stopped: meta?.stopped });
      if (s?.state === 'old' && status === 'running') { if (call ? call.status === 'running' || call.status === 'waiting' : !!meta?.toolUseId && isOpen(meta.toolUseId)) wake.push(s); else status = 'stopped'; }
      const awaited = !!call && sources.list.get(call.by ?? '')?.read === true, unread = status === 'running' && !awaited && !!s && isUnread(s, Date.now());
      if (unread) status = 'done';
      const a: AgentSummary = { ...base(id, s, meta), kind: 'subagent', label: meta?.description ?? call?.label ?? (oneLine(s?.info?.prompt ?? '', 80) || 'Agent'), status, line: unread ? '' : lineOf(status, s, { error: call?.error }) };
      const itemId = meta?.toolUseId ?? call?.itemId, parent = meta?.parentAgentId ?? call?.by;
      if (itemId) a.itemId = itemId;
      if (parent) a.parentAgentId = parent;
      if (a.startedAt === undefined && call) a.startedAt = call.ts;
      if (a.startedAt === undefined && s?.state === 'old') a.startedAt = a.updatedAt;
      agents.set(id, finish(a, s, call?.error));
    }
    for (const a of agents.values()) { // depth follows the chain where the meta says nothing
      let depth = 1;
      for (let p = a.parentAgentId, guard = 0; p && guard < 20; p = agents.get(p)?.parentAgentId, guard++) depth++;
      if (depth > a.depth) a.depth = depth;
    }

    const list = [...agents.values()].sort(byStart);
    workflows.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || (a.id < b.id ? -1 : 1));
    if (counted.size > 1000) counted.clear();
    const superseded = new Set([...runs.values()].flatMap(r => r.journal?.tries.filter(t => r.journal!.stateOf(t) === 'superseded').map(t => t.agentId) ?? []));
    const real = list.filter(a => !superseded.has(a.id)), going = new Set(workflows.filter(w => w.status === 'running').map(w => w.id));
    counted.set(this.key, {
      agents: { running: real.filter(a => a.status === 'running').length, failed: real.filter(a => a.status === 'failed' && !!a.workflowId && going.has(a.workflowId)).length, total: real.length },
      plainFailed: real.filter(a => a.status === 'failed' && !a.workflowId).map(a => a.endedAt ?? a.updatedAt ?? a.startedAt ?? 0),
      workflows: { running: workflows.filter(w => w.status === 'running').length, total: workflows.length }, active: this.listeners.size > 0 && sources.ready, live, at: Date.now(),
    });
    const commands: RunningCommand[] = [];
    if (live) {
      for (const s of sources.list.values()) { // those of an agent that ended are nobody's any more, and nothing tells when they end
        if (s.key && agents.get(s.key)?.status !== 'running') continue;
        for (const [id, c] of s.facts.left) if (procStart === undefined || c.since >= procStart) commands.push({ id, ...(s.key ? { agentId: s.key } : {}), ...c });
      }
    }
    commands.sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1)).splice(60);
    for (const s of wake) sources.wake(s);
    this.busy = new Set(workflows.filter(w => w.status === 'running').map(w => w.id));
    this.all = { agents: list, workflows };
    const now = recent(list, workflows), body = JSON.stringify([now, commands]);
    if (body === this.body) return;
    this.body = body;
    this.feedCache = { sid, rev: this.feedCache.rev + 1, ...now, commands };
  }
}

/* A feed goes to every page with each change. Of a session with thousands of agents it has what runs and what came last; the rest is asked for. */
const FEED = { agents: 600, flows: 60, plain: 200, step: 25 };
export function recent(agents: AgentSummary[], workflows: WorkflowSummary[], most = FEED): Pick<AgentsFeed, 'agents' | 'workflows' | 'older'> {
  if (agents.length <= most.agents && workflows.length <= most.flows * 2) return { agents, workflows };
  const from = (n: number, keep: number): number => Math.max(0, Math.floor((n - keep) / most.step) * most.step); // in steps: what has been sent does not go with each one that comes
  const onFlow = (w: WorkflowSummary): boolean => w.status === 'running', on = (a: AgentSummary): boolean => a.status === 'running' || a.status === 'queued';
  const flows = new Set(workflows.slice(from(workflows.length, most.flows)).map(w => w.id)), first = from(workflows.length, most.flows);
  let room = most.agents;
  for (let i = workflows.length - 1; i >= first; i--) { const w = workflows[i]!; room -= w.agentIds.length; if (room < 0 && !onFlow(w)) flows.delete(w.id); }
  for (const w of workflows) if (onFlow(w)) flows.add(w.id);
  const byId = new Map(agents.map(a => [a.id, a])), keep = new Set<string>(), plain = agents.filter(a => !a.workflowId);
  for (const a of plain.slice(from(plain.length, most.plain))) keep.add(a.id);
  for (const a of agents) if (on(a) || (a.workflowId && flows.has(a.workflowId))) { keep.add(a.id); if (on(a) && a.workflowId) flows.add(a.workflowId); }
  for (const id of [...keep]) for (let p = byId.get(id)?.parentAgentId, n = 0; p && n < 20 && !keep.has(p) && byId.has(p); p = byId.get(p)!.parentAgentId, n++) keep.add(p);
  const out = { agents: agents.filter(a => keep.has(a.id)), workflows: workflows.filter(w => flows.has(w.id)) };
  return { ...out, older: { agents: agents.length - out.agents.length, workflows: workflows.length - out.workflows.length } };
}

const byStart = (a: AgentSummary, b: AgentSummary): number => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || (a.id < b.id ? -1 : 1);
const sum = (xs: (number | undefined)[]): number => xs.reduce((n: number, x) => n + (x ?? 0), 0);
const nameFromScript = (file: string | undefined, id: string): string | undefined => (file ? path.basename(file).replace(`-${id}.js`, '') || undefined : undefined);

function imagesOf(sources: Sources): Map<string, { count: number; latest: NonNullable<AgentSummary['latestMedia']> }> {
  const out = new Map<string, { count: number; latest: NonNullable<AgentSummary['latestMedia']> }>();
  for (const s of sources.list.values()) if (s.key) for (const m of s.facts.media.values()) { const k = out.get(s.key); if (!k) out.set(s.key, { count: 1, latest: m }); else { k.count++; if (m.ts >= k.latest.ts) k.latest = m; } }
  return out;
}

export function makeAgents(d: TranscriptDeps): AgentsModule {
  const all = new Map<string, Agents>();
  const get = (sid: string): Agents => {
    let a = all.get(sid);
    if (!a || a.sources !== sourcesFor(d, sid)) {
      a?.stop();
      all.set(sid, a = new Agents(d, sid));
      if (all.size > 8) for (const [k, x] of all) { if (all.size <= 8) break; if (x !== a && !x.users) { x.stop(); all.delete(k); } }
    }
    return a;
  };
  return {
    feed: sid => get(sid).feed(),
    subscribe: (sid, cb) => get(sid).subscribe(cb),
    stop() { for (const a of all.values()) a.stop(); all.clear(); },
  };
}

/* ------------------------------------------------- counts for the session list */

export interface CountInput { live: boolean; /** when its process took the session up; what was quiet before that ended with the process before */ since?: Ms; fan?: { id: string; kind: string; done: boolean; failed: boolean; started: boolean; doneAt?: Ms }[]; failedCalls?: number /* since the person wrote last */; /** when that was */ asked?: Ms }
export interface CountsReader { counts(sid: string, o: CountInput): Promise<Counted> }

interface RunFiles { journal?: string; summary?: string; agents: Map<string, string> /* id -> file */ }
const NONE: Counted = { agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 } };
const ACTIVE_MS = 90_000; // an agent without a better source is running when it wrote this recently

/**
 * Counts without reading a transcript: folder listings, journals and summaries, each once per change. `failed` is about what goes on: the
 * runs that are running, and other agents since the person wrote last. What failed in a run that is over is in what Claude made of it.
 */
export function createCounts(claudeDir: string, o: { tail?: TailHelpers; now?: () => number } = {}): CountsReader {
  const projects = path.join(claudeDir, 'projects'), tail = o.tail ?? tailHelpers, now = o.now ?? Date.now;
  const listings = new Map<string, { mtimeMs: number; at: number; names: string[] }>();
  const journals = new Map<string, Folded<Journal>>();
  const json = new JsonCache();

  async function ls(dir: string): Promise<string[]> {
    let mtimeMs: number;
    try { mtimeMs = (await fsp.stat(dir)).mtimeMs; } catch { listings.delete(dir); return []; }
    const hit = listings.get(dir);
    if (hit && hit.mtimeMs === mtimeMs && hit.at - mtimeMs > 1000) return hit.names;
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    if (listings.size > 5000) listings.clear();
    listings.set(dir, { mtimeMs, at: Date.now(), names });
    return names;
  }
  /* Project folders that hold a folder of this session. New ones appear when a session enters a worktree. */
  const homes = new Map<string, { at: number; dirs: string[] }>();
  async function homesOf(sid: string): Promise<string[]> {
    const hit = homes.get(sid);
    if (hit && now() - hit.at < (hit.dirs.length ? 15_000 : 6000)) return hit.dirs;
    const dirs: string[] = [];
    await Promise.all((await ls(projects)).map(async slug => { const p = path.join(projects, slug); if ((await ls(p)).includes(sid)) dirs.push(path.join(p, sid)); }));
    if (homes.size > 2000) homes.clear();
    homes.set(sid, { at: now(), dirs });
    return dirs;
  }

  /* A process that died took its runs with it, and they never get a summary. */
  const dead = new Map<string, { at: number; since: Ms; value: boolean }>();
  async function older(key: string, journalAt: number, files: string[], since: Ms): Promise<boolean> {
    if (journalAt >= since - 5000) return false;
    const hit = dead.get(key);
    if (hit && hit.since === since && now() - hit.at < 10_000) return hit.value;
    let value = true;
    for (let i = 0; i < files.length && value; i += 16) value = (await Promise.all(files.slice(i, i + 16).map(p => fsp.stat(p).then(s => s.mtimeMs < since - 5000, () => true)))).every(Boolean);
    if (dead.size > 2000) dead.clear();
    dead.set(key, { at: now(), since, value });
    return value;
  }

  const ofRun = new WeakMap<string[], { journal: boolean; agents: [string, string][] }>();
  const agentsIn = (names: string[], d: string): { journal: boolean; agents: [string, string][] } => {
    let x = ofRun.get(names);
    if (!x) ofRun.set(names, x = { journal: names.includes('journal.jsonl'), agents: names.flatMap((n): [string, string][] => { const m = /^agent-(a[0-9a-f]{12,})\.jsonl$/.exec(n); return m ? [[m[1]!, path.join(d, n)]] : []; }) });
    return x;
  };
  const cold = new Map<string, { at: number; value: Counted }>(); // sessions without a process do not change
  return {
    async counts(sid, c) {
      if (!c.live) { const hit = cold.get(sid); if (hit && now() - hit.at < 30_000) return hit.value; }
      const dirs = await homesOf(sid);
      if (!dirs.length && !c.fan?.length) return NONE;
      const plain = new Set<string>(), runs = new Map<string, RunFiles>();
      const run = (id: string): RunFiles => { let r = runs.get(id); if (!r) runs.set(id, r = { agents: new Map() }); return r; };
      const plainFiles: string[] = [];
      for (const dir of dirs) {
        const sub = path.join(dir, 'subagents');
        for (const n of await ls(sub)) { const m = /^agent-(a[0-9a-f]{12,})\.(jsonl|meta\.json)$/.exec(n); if (m) { plain.add(m[1]!); if (m[2] === 'jsonl') plainFiles.push(path.join(sub, n)); } }
        for (const wf of await ls(path.join(sub, 'workflows'))) {
          if (!wf.startsWith('wf_')) continue;
          const r = run(wf), d = path.join(sub, 'workflows', wf);
          const x = agentsIn(await ls(d), d);
          if (x.journal) r.journal = path.join(d, 'journal.jsonl');
          for (const [id, file] of x.agents) r.agents.set(id, file);
        }
        for (const n of await ls(path.join(dir, 'workflows'))) { const m = /^(wf_[\w-]+)\.json$/.exec(n); if (m) run(m[1]!).summary = path.join(dir, 'workflows', n); }
      }
      const out: Counted = { agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: runs.size } };
      const inRuns = new Set<string>();
      const resumed = new Set((c.fan ?? []).filter(x => x.kind === 'agent' && !x.done).map(x => x.id)); // also those whose part of a run is done
      for (const [wf, r] of runs) {
        const fan = new Set((c.fan ?? []).filter(x => x.kind === 'workflow' && !x.done).map(x => x.id));
        let journal: Journal | undefined, at = 0;
        if (r.journal) { let j = journals.get(r.journal); if (!j) journals.set(r.journal, j = new Folded(r.journal, () => new Journal(), tail)); journal = await j.update(r.summary ? 5000 : 0); at = j.mtimeMs; }
        const summary = r.summary ? await json.get(r.summary, parseRun, { fresh: 5000 }) : null;
        const ids = new Set([...(journal?.tries.map(t => t.agentId) ?? []), ...r.agents.keys()]);
        const active = [...ids].some(id => fan.has(id));
        let live = c.live && (active || (!summary ? c.fan === undefined || now() - at < ACTIVE_MS : at > summary.mtimeMs + 2000));
        if (live && !active && c.since !== undefined && await older(`${sid}/${wf}`, at, [...r.agents.values()], c.since)) live = false;
        if (live) out.workflows.running++;
        for (const id of ids) {
          inRuns.add(id);
          const t = journal?.of(id), s = t && journal!.stateOf(t);
          if (s === 'superseded') continue;
          out.agents.total++;
          if (c.live && resumed.has(id)) out.agents.running++;
          else if (s === 'failed' || (!s && summary?.value.rows.find(x => x.agentId === id)?.state === 'error')) { if (live) out.agents.failed++; }
          else if (live && s === 'open') out.agents.running++;
        }
        for (const row of summary?.value.rows ?? []) if (!row.agentId) { out.agents.total++; if (live && row.state === 'error') out.agents.failed++; }
      }
      const fanAgents = new Map((c.fan ?? []).filter(x => x.kind === 'agent').map(x => [x.id, x]));
      for (const id of fanAgents.keys()) plain.add(id);
      let failed = 0;
      for (const id of plain) {
        if (inRuns.has(id)) continue;
        out.agents.total++;
        const x = fanAgents.get(id);
        if (x?.failed) { if ((x.doneAt ?? Infinity) >= (c.asked ?? 0)) failed++; }
        else if (c.live && x && !x.done) out.agents.running++;
      }
      out.agents.failed += Math.max(failed, c.failedCalls ?? 0);
      if (c.live && c.fan === undefined) for (const p of plainFiles) { // an interactive session has no list of what runs
        const id = path.basename(p).slice(6, -6);
        if (!inRuns.has(id) && await fsp.stat(p).then(s => now() - s.mtimeMs < ACTIVE_MS && s.mtimeMs >= (c.since ?? 0) - 5000, () => false)) out.agents.running++;
      }
      if (!c.live) { if (cold.size > 2000) cold.clear(); cold.set(sid, { at: now(), value: out }); }
      return out;
    },
  };
}
