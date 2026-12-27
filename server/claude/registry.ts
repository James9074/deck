// The session list: what `claude agents` says, sharpened by the files Claude Code keeps (sessions/<pid>.json, jobs/<id>/state.json)
// and by a light look at each transcript.
//
// One CLI call costs about 250 ms of CPU, so it decides which sessions exist and runs when that may have changed, else every 20 s.
// What a session is doing comes from the files, which are watched and looked at every 2 s. Every file is read once per change: state
// files by size and time, transcripts from where the last look ended.

import { execFile } from 'node:child_process';
import { watch, type FSWatcher, type Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pidAlive } from '../alive.ts';
import type { ModelRef, Needs, SessionKind, SessionState, SessionSummary } from '../../shared/types.ts';
import type { Config, Log, RegistryService } from '../services.ts';
import { createCounts, lastAgentCounts, type CountsReader } from './agents.ts';
import { childEnv, resolveBin } from './env.ts';
import { lastMadeCounts, sinceOf } from './made.ts';
import type { Names, Renamed } from './names.ts';
import { createTasks, type Tasks } from './tasks.ts';
import type { Local } from './local.ts';
import { baseModelId, modelsFor, type Models } from './models.ts';
import { tailHelpers } from './tail.ts';
import { clean, cutAt, oneLine, parseNotice, procStartOf, tsOf, type Rec, type TailHelpers } from './transcript.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENDED_DAYS = 14, ENDED_MAX = 60, ENDED_LOOK = 300;
const LINE_MAX = 160;
const REMOTE_MS = 10_000; // a new session has Remote Control after about a second, when it is to have it at all

/* --------------------------------------------------------------- CLI rows */

export interface CliRow { sid: string; id?: string; pid?: number; cwd?: string; kind?: string; startedAt?: number; name?: string; status?: string; state?: string; waitingFor?: string }

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Rows of `claude agents --json`. A warning printed before the list does no harm. Null when there is no list. */
export function parseAgents(out: string): CliRow[] | null {
  const at = out.search(/^\s*\[/m);
  if (at < 0) return null;
  let raw: unknown;
  try { raw = JSON.parse(out.slice(at)); } catch {
    try { raw = JSON.parse(out.slice(at, out.lastIndexOf(']') + 1)); } catch { return null; }
  }
  if (!Array.isArray(raw)) return null;
  const rows: CliRow[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    const sid = str(r?.sessionId);
    if (!sid || !UUID.test(sid)) continue;
    rows.push({ sid, id: str(r.id), pid: num(r.pid), cwd: str(r.cwd), kind: str(r.kind), startedAt: num(r.startedAt), name: str(r.name), status: str(r.status), state: str(r.state), waitingFor: str(r.waitingFor) });
  }
  return rows;
}

export interface SessionFile { sid: string; pid: number; kind: 'bg' | 'interactive' | string; jobId?: string; status?: string; waitingFor?: string; cwd?: string; name?: string; nameSource?: string; startedAt?: number; procStart?: number; statusAt?: number; entrypoint?: string; version?: string; remote?: true /* Remote Control is on */ }
/** `claude -p` and the SDK: nobody talks to those. The deck runs one itself every few minutes, to read the plan's limits. */
export const scripted = (entrypoint: string | undefined): boolean => !!entrypoint && entrypoint !== 'cli' && !entrypoint.startsWith('claude-');
export function parseSessionFile(v: unknown): SessionFile | null {
  const r = v as Record<string, unknown> | null;
  const sid = str(r?.sessionId), pid = num(r?.pid);
  if (!r || !sid || !UUID.test(sid) || !pid || pid < 2) return null;
  const procStart = procStartOf(r.procStart);
  return { sid, pid, kind: str(r.kind) ?? 'interactive', jobId: str(r.jobId), status: str(r.status), waitingFor: str(r.waitingFor), cwd: str(r.cwd), name: str(r.name), nameSource: str(r.nameSource), startedAt: num(r.startedAt), ...(procStart === undefined ? {} : { procStart }), statusAt: num(r.statusUpdatedAt) ?? num(r.updatedAt), ...(str(r.entrypoint) ? { entrypoint: str(r.entrypoint) } : {}), ...(/^\d+\.\d+\.\d+/.test(str(r.version) ?? '') ? { version: str(r.version) } : {}), ...(str(r.bridgeSessionId) ? { remote: true as const } : {}) };
}

export interface JobState {
  id: string; sid?: string; state?: string; tempo?: string; detail?: string; needs?: string; name?: string; nameSource?: string; cwd?: string; transcript?: string;
  questions?: Needs['questions']; result?: string; createdAt?: number; updatedAt?: number;
  flags: { model?: string; effort?: string; permissionMode?: string; ultracode?: boolean; settings?: string; bare?: true; rip?: true /* it can go on without questions */ };
  fan: { id: string; kind: string; done: boolean; failed: boolean; started: boolean; doneAt?: number }[];
  inFlight: string[]; // kinds
}
export function parseJobState(id: string, v: unknown): JobState | null {
  const r = v as Record<string, any> | null;
  if (!r || typeof r !== 'object') return null;
  const args: unknown[] = Array.isArray(r.respawnFlags) ? r.respawnFlags : [];
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i >= 0) return str(args[i + 1]);
    return str(args.find((a): a is string => typeof a === 'string' && a.startsWith(`${name}=`))?.slice(name.length + 1));
  };
  const sid = str(r.sessionId);
  return {
    id, sid: sid && UUID.test(sid) ? sid : undefined, state: str(r.state), tempo: str(r.tempo), detail: str(r.detail), needs: str(r.needs), name: str(r.name), nameSource: str(r.nameSource), cwd: str(r.cwd),
    transcript: str(r.linkScanPath), questions: parseQuestions(r.block?.questions), result: str(r.output?.result),
    createdAt: tsOf(r.createdAt) || undefined, updatedAt: tsOf(r.updatedAt) || undefined,
    flags: { model: flag('--model'), effort: flag('--effort'), permissionMode: flag('--permission-mode'), ...(flag('--settings') ? { settings: flag('--settings') } : {}), ...(args.includes('--bare') ? { bare: true } : {}), ...(args.includes('--allow-dangerously-skip-permissions') || args.includes('--dangerously-skip-permissions') || flag('--permission-mode') === 'bypassPermissions' ? { rip: true } : {}), ...(/"ultracode"\s*:\s*true\b/.test(flag('--settings') ?? '') ? { ultracode: true } : {}) },
    fan: (Array.isArray(r.fan) ? r.fan as Record<string, unknown>[] : []).filter(f => f && typeof f === 'object' && typeof f.id === 'string')
      .map(f => ({ id: f.id as string, kind: str(f.kind) ?? '', done: typeof f.doneAt === 'number', failed: f.failed === true, started: typeof f.startedAt === 'number', ...(typeof f.doneAt === 'number' ? { doneAt: f.doneAt } : {}) })),
    inFlight: Array.isArray(r.inFlight?.kinds) ? r.inFlight.kinds.filter((k: unknown): k is string => typeof k === 'string') : [],
  };
}

export function parseQuestions(v: unknown): Needs['questions'] {
  if (!Array.isArray(v)) return undefined;
  const out = (v as Record<string, unknown>[]).filter(q => q && typeof q.question === 'string').slice(0, 10).map(q => ({
    question: cutAt(clean(q.question as string), 2000),
    ...(str(q.header) ? { header: oneLine(q.header as string, 80) } : {}),
    ...(typeof q.multiSelect === 'boolean' ? { multiSelect: q.multiSelect } : {}),
    options: (Array.isArray(q.options) ? q.options as Record<string, unknown>[] : []).filter(x => x && typeof x.label === 'string').slice(0, 20)
      .map(x => ({ label: oneLine(x.label as string, 200), ...(str(x.description) ? { description: oneLine(x.description as string, 500) } : {}) })),
  }));
  return out.length ? out : undefined;
}

/* ------------------------------------------------------------------ state */

export interface StateInput {
  kind: SessionKind;
  live: boolean;
  status?: string; // busy | idle | waiting
  waitingFor?: string;
  job?: Pick<JobState, 'state' | 'tempo' | 'needs' | 'questions' | 'inFlight'>;
  cliState?: string;
  pendingQuestion?: Needs['questions']; // an AskUserQuestion without an answer at the end of the transcript
  pendingCall?: string; // "Bash: git push", the call a permission prompt is likely about
  failed?: boolean; // the transcript ends with an API error
  cutShort?: boolean; // the transcript ends in the middle of a turn
}

const isApprove = (s: string | undefined): s is string => !!s && /^approve\s/i.test(s);

/**
 * "needs" means that Claude shows a prompt right now, so it takes a live process and its own word for it. A last message that merely
 * ends with a question is idle: the composer has to stay open for the answer.
 */
export function mapState(s: StateInput): { state: SessionState; needs?: Needs } {
  const jobState = s.job?.state ?? s.cliState;
  if (!s.live) {
    if (s.kind === 'ended') return { state: s.failed ? 'failed' : s.cutShort ? 'stopped' : 'done' };
    return { state: jobState === 'done' ? 'done' : jobState === 'failed' ? 'failed' : 'stopped' };
  }
  const told = s.status === 'waiting' || !!s.waitingFor;
  const guessed = s.status === undefined && s.job?.tempo === 'blocked' && (!!s.job.questions || isApprove(s.job.needs));
  if (told || guessed) return { state: 'needs', needs: needsOf(s) };
  if (s.status === 'busy') return { state: 'working' };
  if (s.kind === 'background') {
    // Quiet itself, but agents it started are still at work. A dev server or a monitor left running is not work.
    if (jobState === 'working' && (s.job?.inFlight ?? []).some(k => /agent|workflow/.test(k))) return { state: 'working' };
    if (s.status === undefined && jobState === 'working') return { state: 'working' };
    if (jobState === 'failed') return { state: 'failed' };
    if (jobState === 'done') return { state: 'done' };
  }
  return { state: 'idle' };
}

function needsOf(s: StateInput): Needs {
  const questions = s.job?.questions ?? s.pendingQuestion;
  const permission = /permission/i.test(s.waitingFor ?? '');
  if (!permission && questions?.length) return { kind: 'question', summary: oneLine(questions[0]!.question, 300), questions };
  if (permission || isApprove(s.job?.needs)) {
    const summary = isApprove(s.job?.needs) ? s.job.needs : s.pendingCall ? `approve ${s.pendingCall}` : s.job?.needs ?? 'approve a tool call';
    return { kind: 'permission', summary: oneLine(summary, 300) };
  }
  return { kind: 'input', summary: oneLine(s.job?.needs ?? s.waitingFor ?? 'waiting for you', 300) };
}

/* ------------------------------------------------------------------ words */

/** A line without its Markdown. Names with underscores and paths with stars stay what they are, and a mark that was cut off from its other half goes. */
export function unmarked(line: string): string {
  return line.replace(/^\s*(?:#{1,6}(?=\s)|[-+>](?=\s)|\*(?=\s)|\d+[.)](?=\s))\s*/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?<![\w*/])(\*{1,3})(?=\S)([^*\n]+?)(?<=\S)\1(?![\w*/])/g, '$2').replace(/(?<![\w_])(_{1,3})(?=\S)([^_\n]+?)(?<=\S)\1(?![\w_])/g, '$2')
    .replace(/(^|\s)\*{2,3}(?=[\p{L}\p{N}])/gu, '$1').replace(/(?<=[\p{L}\p{N}.!?:])\*{2,3}(?=\s|$)/gu, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
}

/** The first sentence of what Claude wrote, without Markdown. */
export function sentence(md: string | undefined, max = LINE_MAX): string {
  if (!md) return '';
  const text = clean(cutAt(md, 4000)).replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/<[^>\n]{1,80}>/g, ' ');
  for (const raw of text.split('\n')) {
    if (/^\s*\|/.test(raw)) continue; // a table
    const line = unmarked(raw);
    if (!/[\p{L}\p{N}]{2}/u.test(line) || /^[-|: ]+$/.test(line)) continue;
    const end = /^(.{12,}?[.!?])(?=\s+[\p{Lu}\p{N}"'(]|$)/u.exec(line);
    return oneLine((end ? end[1]! : line).replace(/[.:]$/, ''), max);
  }
  return '';
}

const upper = (s: string): string => (/^\p{Ll}/u.test(s) && !/^\S*[./_\\]/.test(s) ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const base = (p: unknown): string => (typeof p === 'string' ? p.replace(/\/+$/, '').split('/').pop() ?? p : '');

/** What a call is doing, in plain words: "Reading mixer.c". */
export function describeCall(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const text = (k: string): string => oneLine(typeof i[k] === 'string' ? i[k] as string : '', 100);
  switch (name) {
    case 'Read': return `Reading ${base(i.file_path) || 'a file'}`;
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return `Editing ${base(i.file_path ?? i.notebook_path) || 'a file'}`;
    case 'Write': return `Writing ${base(i.file_path) || 'a file'}`;
    case 'Bash': return `Running ${text('command').replace(/^cd\s+\S+\s*(?:&&|;)\s*/, '') || 'a command'}`;
    case 'Grep': case 'Glob': return `Searching for ${text('pattern') || 'files'}`;
    case 'WebSearch': return `Searching the web for ${text('query')}`;
    case 'WebFetch': return `Fetching ${text('url').replace(/^https?:\/\//, '')}`;
    case 'Agent': case 'Task': return `Starting an agent: ${text('description')}`.replace(/: $/, '');
    case 'Workflow': return 'Starting a workflow';
    case 'TaskCreate': case 'TaskUpdate': case 'TodoWrite': return 'Updating its list';
    case 'AskUserQuestion': return 'Asking a question';
    case 'ExitPlanMode': return 'Proposing a plan';
    case 'Skill': return `Using the ${text('skill') || text('command')} skill`;
    case 'ToolSearch': return 'Looking for a tool';
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return oneLine(`Using ${mcp[1]!.replace(/^claude_ai_/, '').replace(/[_-]+/g, ' ')}: ${mcp[2]!.replace(/[_-]+/g, ' ')}`, 100);
  return `Using ${oneLine(name, 60)}`;
}

/** "Bash: git push" for a permission summary. */
const callSummary = (name: string, input: Record<string, unknown> | undefined): string => {
  const arg = ['command', 'file_path', 'notebook_path', 'url', 'query', 'pattern', 'description'].map(k => input?.[k]).find((v): v is string => typeof v === 'string');
  return oneLine(arg ? `${name}: ${arg}` : name, 240);
};

export function tilde(p: string, home: string): string {
  return p === home ? '~' : home !== '/' && p.startsWith(home.endsWith('/') ? home : `${home}/`) ? `~/${p.slice(home.length).replace(/^\//, '')}` : p;
}

/* ------------------------------------------------------------- transcript */

/** What the list wants to know about a transcript, kept up to date from new records only. */
/** For the process that said it: the next one starts as the command that started the session says. */
export interface Ultra { on: boolean; ts: number }

export class Light {
  model?: string;
  windowId?: string; // as a `model` attachment names it, with "[1m]"
  marketing?: string;
  readonly models: string[] = []; // most recent first
  effort?: string;
  ultra?: Ultra; // what was said about ultracode last
  permissionMode?: string;
  tokens?: number;
  branch?: string;
  cwd?: string;
  entrypoint?: string;
  background = false;
  customTitle?: string; agentName?: string; aiTitle?: string;
  renamed?: Renamed; // the last /rename, as Claude confirmed it
  lastPrompt?: string;
  askedAt = 0; // when the person wrote last
  prompts = 0;
  lastText?: string;
  lastAction?: string;
  firstTs = 0; lastTs = 0;
  saidAt = 0; // by Claude, errors too
  turnOpen = false;
  apiError?: string;
  continuedIn?: string;
  readonly open = new Map<string, { name: string; input?: Record<string, unknown> }>(); // calls without a result
  readonly pending: { text: string | null }[] = []; // queued messages
  failedAgents = new Map<string, number>(); // tool ids of `Agent` calls whose notice said failed, and when
  read = 0; // records

  add(r: Rec): void {
    this.read++;
    switch (r.type) {
      case 'custom-title': this.customTitle = str(r.customTitle) ?? this.customTitle; return;
      case 'agent-name': this.agentName = str(r.agentName) ?? this.agentName; return;
      case 'ai-title': this.aiTitle = str(r.aiTitle) ?? this.aiTitle; return;
      case 'permission-mode': this.permissionMode = str(r.permissionMode) ?? this.permissionMode; return;
      case 'continued-in': this.continuedIn = str(r.continuedInSessionId); return;
      case 'queue-operation': this.queue(r); return;
      case 'assistant': case 'user': case 'system': case 'attachment': break;
      default: return;
    }
    if (r.isSidechain === true) return;
    const ts = tsOf(r.timestamp);
    if (ts) { if (!this.firstTs) this.firstTs = ts; if (ts > this.lastTs) this.lastTs = ts; }
    this.cwd = str(r.cwd) ?? this.cwd;
    this.branch = str(r.gitBranch) ?? this.branch;
    this.entrypoint ??= str(r.entrypoint);
    if (r.sessionKind === 'bg') this.background = true;
    if (r.type === 'assistant') { if (ts > this.saidAt) this.saidAt = ts; this.assistant(r); }
    else if (r.type === 'user') this.user(r);
    else if (r.type === 'attachment') this.attachment(r, ts);
    else if (r.subtype === 'local_command') this.command(r, ts);
    else if (r.subtype === 'turn_duration') this.turnOpen = false;
    else if (r.subtype === 'compact_boundary') this.tokens = num(r.compactMetadata?.postTokens);
  }

  private command(r: Rec, ts: number): void {
    const name = /^\s*<local-command-stdout>Session renamed to: ([\s\S]{1,400}?)<\/local-command-stdout>\s*$/.exec(typeof r.content === 'string' ? r.content : '')?.[1]?.trim();
    if (name && ts) this.renamed = { name: oneLine(name, 120), ts };
    const ultra = /^\s*<local-command-stdout>(?:[^<]*\. )?Ultracode (on|off)\b/.exec(typeof r.content === 'string' ? r.content : '')?.[1];
    if (ultra) this.ultra = { on: ultra === 'on', ts };
  }

  private assistant(r: Rec): void {
    const m = r.message as Record<string, any> | undefined;
    if (!m) return;
    const content: Record<string, any>[] = Array.isArray(m.content) ? m.content : [];
    const text = content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text as string).join('\n');
    if (m.model === '<synthetic>' || r.isApiErrorMessage === true) {
      if (r.isApiErrorMessage === true || r.error) this.apiError = cutAt(text, 400) || 'The API returned an error';
      return;
    }
    this.turnOpen = true;
    this.apiError = undefined;
    const model = str(m.model);
    if (model) {
      this.model = model;
      if (this.models[0] !== model) { const i = this.models.indexOf(model); if (i > 0) this.models.splice(i, 1); this.models.unshift(model); if (this.models.length > 20) this.models.pop(); }
    }
    this.effort = str(r.effort) ?? this.effort;
    const u = m.usage as Record<string, unknown> | undefined;
    if (u) {
      const total = (num(u.input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0);
      if (total > 0) this.tokens = total;
    }
    if (text.trim() && !/^\s*```deck-move\b/.test(text)) this.lastText = cutAt(text, 4000); // a list for a move is not for reading
    for (const b of content) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string') continue;
      const input = b.input && typeof b.input === 'object' ? slim(b.input as Record<string, unknown>) : undefined;
      this.open.set(b.id, { name: String(b.name), input });
      this.lastAction = describeCall(String(b.name), input);
    }
  }

  private user(r: Rec): void {
    const c = r.message?.content;
    const blocks: Record<string, any>[] = Array.isArray(c) ? c : [];
    let result = false;
    for (const b of blocks) if (b?.type === 'tool_result') { result = true; this.open.delete(String(b.tool_use_id)); }
    if (result) { this.turnOpen = true; return; }
    const text = typeof c === 'string' ? c : blocks.filter(b => b?.type === 'text').map(b => String(b.text ?? '')).join('\n');
    if (text.startsWith('[Request interrupted by user')) { this.turnOpen = false; this.open.clear(); return; }
    const kind = str(r.origin?.kind);
    if (kind === 'task-notification' || text.startsWith('<task-notification>')) { this.unqueue(text); this.notice(text, tsOf(r.timestamp) ?? 0); this.turnOpen = true; return; }
    if (kind === 'peer' || kind === 'coordinator') this.unqueue(text, str(r.origin?.body));
    if (r.isMeta === true) this.unqueue(text); // a scheduled task or wakeup: queued like a message, then delivered as Claude's own
    if (r.isMeta === true || r.isCompactSummary === true || kind === 'peer' || kind === 'coordinator' || kind === 'auto-continuation') return;
    this.delivered(text, blocks.some(b => b?.type === 'image'), str(r.promptSource));
    if (/^\s*<(?:local-command-|command-|bash-)/.test(text)) { this.command({ content: text }, tsOf(r.timestamp) ?? 0); if (text.startsWith('<bash-input>')) this.prompts++; if (/^\s*<command-message>/.test(text)) this.wrote(tsOf(r.timestamp) ?? 0); /* a skill; the deck itself types /effort */ return; }
    this.prompts++;
    this.lastPrompt = cutAt(text, 400);
    this.wrote(tsOf(r.timestamp) ?? 0);
    this.permissionMode = str(r.permissionMode) ?? this.permissionMode;
    this.turnOpen = true;
    this.open.clear(); // a new prompt means nothing before it is still running
    this.apiError = undefined;
  }

  private attachment(r: Rec, ts: number): void {
    const a = r.attachment as Record<string, any> | undefined;
    if (a?.type === 'model') { this.windowId = str(a.identity?.modelId) ?? this.windowId; this.marketing = str(a.identity?.marketingName); }
    else if (a?.type === 'ultra_effort_enter' || a?.type === 'ultra_effort_exit') this.ultra = { on: a.type === 'ultra_effort_enter', ts };
    else if (a?.type === 'queued_command') {
      const p = typeof a.prompt === 'string' ? a.prompt : '';
      if (a.commandMode === 'task-notification' || p.startsWith('<task-notification>')) { this.notice(p, ts); return; }
      const origin = str(a.origin?.kind), own = Array.isArray(a.prompt) ? a.prompt.some((b: Rec | null) => b?.type === 'image' || (b?.type === 'text' && String(b.text ?? '').trim())) : !!p.trim();
      if (own && (!origin || origin === 'human') && (a.isMeta !== true || origin === 'human')) this.wrote(ts); // while it worked
    }
  }

  /** The person wrote: what failed before is not news any more. */
  private wrote(ts: number): void {
    this.askedAt = Math.max(this.askedAt, ts);
    for (const [id, at] of this.failedAgents) if (!ts || at <= this.askedAt) this.failedAgents.delete(id);
  }

  private notice(text: string, ts: number): void {
    const n = parseNotice(text);
    if (!n?.toolUseId) return;
    if (n.status === 'failed') this.failedAgents.set(n.toolUseId, ts); else this.failedAgents.delete(n.toolUseId);
  }

  private queue(r: Rec): void {
    const text = typeof r.content === 'string' ? r.content : null;
    if (text !== null && r.operation !== 'popAll' && /^\s*<(?:task-notification|agent-message)\b/.test(text)) return; // not the person's
    if (r.operation === 'enqueue') {
      this.pending.push({ text: text === null ? null : text.trim() });
    } else if (r.operation === 'remove') {
      let i = text === null ? -1 : this.pending.findIndex(p => p.text === text.trim());
      if (i < 0) i = this.pending.findIndex(p => p.text === null);
      if (i >= 0) this.pending.splice(i, 1);
    } else if (r.operation === 'popAll') {
      const i = text === null ? -1 : this.pending.findIndex(p => p.text === text.trim());
      if (i >= 0) this.pending.splice(i, 1); else this.pending.length = 0;
    }
  }

  /** Something came out of the queue that the person did not write. */
  private unqueue(...texts: (string | undefined)[]): void {
    for (const t of texts) { const i = t ? this.pending.findIndex(p => p.text === t.trim()) : -1; if (i >= 0) { this.pending.splice(i, 1); return; } }
  }
  private delivered(text: string, image: boolean, source: string | undefined): void {
    if (source === 'typed' || source === 'suggestion_accepted') { this.pending.length = 0; return; }
    const t = text.trim();
    let i = this.pending.findIndex(p => p.text === t);
    if (i < 0 && image) i = this.pending.findIndex(p => p.text === null);
    if (i < 0 && source === 'queued' && this.pending.length) i = 0;
    if (i >= 0) this.pending.splice(i, 1);
  }

  get question(): Needs['questions'] {
    let last: { name: string; input?: Record<string, unknown> } | undefined;
    for (const c of this.open.values()) if (c.name === 'AskUserQuestion') last = c;
    return last ? parseQuestions(last.input?.questions) : undefined;
  }
  get call(): string | undefined {
    let last: { name: string; input?: Record<string, unknown> } | undefined;
    for (const c of this.open.values()) last = c;
    return last ? callSummary(last.name, last.input) : undefined;
  }
}

/** Only what the list shows of a call's input; a Write carries the whole file. */
function slim(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string') out[k] = v.length > 400 ? cutAt(v, 400) : v;
    else if (k === 'questions') out[k] = v;
  }
  return out;
}

export const wantLight = (head: string): boolean => !head.startsWith('{"type":"') || /^\{"type":"(?:custom-title|agent-name|ai-title|permission-mode|continued-in|queue-operation|user|assistant|system|attachment)"/.test(head);

interface LightFile { ultra?: Ultra; path: string; ino: number; size: number; mtimeMs: number; end: number; light: Light; scanned?: number /* models looked for up to here */; older: string[] /* models found by the scan, most recent first */; window?: { id: string; marketing?: string } /* said last before the part that was read */; firstPrompt?: string; startedAt?: number }

const IN_TREE = /^.*\/\.claude\/worktrees\/[^/]+/;

/* --------------------------------------------------------------- registry */

export interface RegistryOptions {
  run?: () => Promise<string>; // stdout of `claude agents --json --all`
  tail?: TailHelpers;
  models?: Models;
  counts?: CountsReader;
  tasks?: Pick<Tasks, 'count'>;
  local?: Pick<Local, 'see'>;
  names?: Pick<Names, 'show' | 'carry'>; // given in the deck
  keep?: (sid: string) => boolean; // pinned: listed however long ago it ended
  left?: (sid: string) => boolean; // it goes on on another machine: not listed, unless it runs here after all
  alive?: (pid: number) => boolean;
  now?: () => number;
  tickMs?: number; // look at the files
  cliMs?: number; // smallest gap between CLI runs
  cliIdleMs?: number; // run it at least this often
  endedMs?: number;
  watch?: boolean;
}


interface Cached<T> { size: number; mtimeMs: number; ino: number; value: T }
interface MainRow { sid: string; path: string }

export interface Registry extends RegistryService {
  /** CLI runs so far, for tests and diagnostics. */
  readonly cliRuns: number;
}

export function createRegistry(config: Config, log: Log, o: RegistryOptions = {}): Registry {
  const tail = o.tail ?? tailHelpers, models = o.models ?? modelsFor(config), counts = o.counts ?? createCounts(config.claudeDir), tasks = o.tasks ?? createTasks(config);
  const alive = o.alive ?? pidAlive, now = o.now ?? Date.now;
  const tickMs = o.tickMs ?? 2000, cliMs = o.cliMs ?? 4000, cliIdleMs = o.cliIdleMs ?? 20_000, endedMs = o.endedMs ?? 30_000;
  const dirs = { sessions: join(config.claudeDir, 'sessions'), jobs: join(config.claudeDir, 'jobs'), projects: join(config.claudeDir, 'projects') };

  let list: SessionSummary[] = [], bySid = new Map<string, SessionSummary>(), listJson = '';
  const listeners = new Set<(all: SessionSummary[]) => void>();
  let running = false, stopped = false, warnedAt = 0;

  /* A background session that was removed leaves its transcript behind. It should not come back as an ended one. */
  const memory = join(config.dataDir, 'background-sessions.json');
  const background = new Set<string>();
  let remembered = 0;
  const recall = fsp.readFile(memory, 'utf8').then(t => { for (const s of JSON.parse(t) as unknown[]) if (typeof s === 'string' && UUID.test(s)) background.add(s); remembered = background.size; }).catch(() => {});
  async function remember(): Promise<void> {
    await recall;
    for (const r of cli ?? []) if (r.kind === 'background') background.add(r.sid);
    if (background.size === remembered) return;
    remembered = background.size;
    const tmp = `${memory}.tmp`;
    await fsp.mkdir(config.dataDir, { recursive: true, mode: 0o700 }).then(() => fsp.writeFile(tmp, JSON.stringify([...background].slice(-5000)), { mode: 0o600 })).then(() => fsp.rename(tmp, memory)).catch(() => {});
  }

  /* ------------------------------------------------------------- the CLI */

  let cli: CliRow[] | undefined, cliAt = 0, cliStarted = 0, cliRuns = 0, cliDirty = true, cliBusy: Promise<void> | undefined;

  const run = o.run ?? ((): Promise<string> => new Promise((resolve, reject) => {
    const env = childEnv(process.env, { home: config.home });
    const keep = process.env.CLAUDE_CONFIG_DIR;
    for (const k of Object.keys(env)) if (/^(?:CLAUDE|ANTHROPIC)/.test(k) || k === 'AI_AGENT') delete env[k];
    if (config.claudeDir !== join(config.home, '.claude')) env.CLAUDE_CONFIG_DIR = config.claudeDir;
    else if (keep && isAbsolute(keep)) env.CLAUDE_CONFIG_DIR = keep;
    execFile(resolveBin(config.claudeBin, env.PATH), ['agents', '--json', '--all'], { env, cwd: config.home, timeout: 15_000, maxBuffer: 16 << 20, encoding: 'utf8' }, (err, stdout) => {
      if (err && !stdout) reject(err); else resolve(stdout);
    });
  }));

  function runCli(): Promise<void> {
    return cliBusy ??= (async () => {
      const at = now();
      cliStarted = at; cliDirty = false; cliRuns++;
      try {
        const rows = parseAgents(await run());
        if (!rows) throw new Error('its output is not a list');
        cli = rows; cliAt = at;
        await remember();
      } catch (e) {
        if (now() - warnedAt > 60_000) { warnedAt = now(); log.warn('claude agents failed; showing what the files say', e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : undefined); }
        if (cli && now() - cliAt > 120_000) cli = undefined; // too old to be believed over the files
      }
    })().finally(() => { cliBusy = undefined; });
  }

  /* --------------------------------------------------------------- files */

  const cache = new Map<string, Cached<unknown>>();
  async function cachedJson<T>(file: string, parse: (v: unknown) => T | null): Promise<T | null> {
    let st: Stats;
    try { st = await fsp.stat(file); } catch { cache.delete(file); return null; }
    if (!st.isFile() || st.size > 8 << 20) return null;
    const hit = cache.get(file);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) return hit.value as T | null;
    let value: T | null;
    try { value = parse(JSON.parse(await fsp.readFile(file, 'utf8'))); } catch {
      return (hit?.value as T | undefined) ?? null; // half written: what it said before, and another look next time
    }
    cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, value });
    return value;
  }

  async function readSessions(): Promise<Map<string, SessionFile>> {
    const out = new Map<string, SessionFile>();
    const names = (await fsp.readdir(dirs.sessions).catch(() => [] as string[])).filter(n => /^\d+\.json$/.test(n)); // never the .key files
    for (const s of await Promise.all(names.map(n => cachedJson(join(dirs.sessions, n), parseSessionFile)))) {
      if (!s || !alive(s.pid)) continue;
      const other = out.get(s.sid);
      if (!other || (s.startedAt ?? 0) > (other.startedAt ?? 0)) out.set(s.sid, s);
    }
    return out;
  }

  let jobIds: string[] = [];
  async function readJobs(): Promise<Map<string, JobState>> {
    const out = new Map<string, JobState>();
    jobIds = (await fsp.readdir(dirs.jobs).catch(() => [] as string[])).filter(n => /^[0-9a-f]{6,16}$/.test(n));
    for (const j of await Promise.all(jobIds.map(id => cachedJson(join(dirs.jobs, id, 'state.json'), v => parseJobState(id, v))))) if (j) out.set(j.id, j);
    return out;
  }

  /* Main transcripts by session id. A folder is listed again only when it changed. */
  const slugs = new Map<string, { mtimeMs: number; rows: MainRow[]; at: number }>();
  let mains = new Map<string, string[]>(), mainsAt = -Infinity;
  async function readMains(force = false): Promise<void> {
    if (!force && now() - mainsAt < 2000) return;
    mainsAt = now();
    const names = await fsp.readdir(dirs.projects).catch(() => [] as string[]);
    let changed = names.length !== slugs.size;
    await Promise.all(names.map(async name => {
      const dir = join(dirs.projects, name);
      try {
        const st = await fsp.stat(dir);
        const hit = slugs.get(name);
        // A change within the same clock tick as the last listing would be missed, so a young folder is listed again.
        if (hit && hit.mtimeMs === st.mtimeMs && hit.at - st.mtimeMs > 1000) return;
        const rows = (await fsp.readdir(dir)).filter(f => f.endsWith('.jsonl') && UUID.test(f.slice(0, -6))).map(f => ({ sid: f.slice(0, -6), path: join(dir, f) }));
        slugs.set(name, { mtimeMs: st.mtimeMs, rows, at: Date.now() });
        changed = true;
      } catch { if (slugs.delete(name)) changed = true; }
    }));
    for (const k of slugs.keys()) if (!names.includes(k)) { slugs.delete(k); changed = true; }
    if (!changed) return;
    mains = new Map();
    for (const s of slugs.values()) for (const r of s.rows) { const l = mains.get(r.sid); if (l) l.push(r.path); else mains.set(r.sid, [r.path]); }
  }

  /* ----------------------------------------------------------- transcripts */

  const lights = new Map<string, LightFile>();
  async function lightOf(path: string, known?: Stats): Promise<LightFile | undefined> {
    let st = known;
    try { st ??= await fsp.stat(path); } catch { lights.delete(path); return undefined; }
    if (!st.isFile()) return undefined;
    let f = lights.get(path);
    if (f && f.ino === st.ino && f.size === st.size && f.mtimeMs === st.mtimeMs) return f;
    try {
      if (!f || f.ino !== st.ino || st.size < f.end) {
        f = { path, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, end: 0, light: new Light(), older: [] };
        let seen = 0; // bytes: the last line alone can be bigger than all that is looked at otherwise
        for (const more of [512 << 10, 6 << 20]) {
          f.light = new Light();
          const recs = await tail.last(path, 400, { want: wantLight, maxBytes: seen + more });
          for (const r of recs) f.light.add(r.rec);
          const last = recs.at(-1);
          f.end = last ? last.offset + last.length + 1 : 0;
          if (f.light.model || !recs.length || recs[0]!.offset === 0 || st.size <= seen + more) break;
          seen = st.size - recs[0]!.offset;
        }
        await readHead(f);
        lights.set(path, f);
      } else if (st.size > f.end) {
        const light = f.light;
        const r = await tail.read(path, { from: f.end, want: wantLight, keep: 8192, onRecord: x => { light.add(x.rec); } });
        f.end = Math.max(f.end, r.end);
      }
      f.ino = st.ino; f.size = st.size; f.mtimeMs = st.mtimeMs;
      return f;
    } catch (e) {
      log.warn('a transcript could not be read', (e as NodeJS.ErrnoException).code);
      return f;
    }
  }

  async function readHead(f: LightFile): Promise<void> {
    const l = new Light();
    const look = async (lines: number, maxBytes: number): Promise<void> => {
      let n = 0;
      for (const r of await tail.first(f.path, lines, { want: wantLight, maxBytes })) {
        if (n++ < l.read) continue;
        l.add(r.rec);
        if (l.prompts && f.firstPrompt === undefined && l.lastPrompt) f.firstPrompt = l.lastPrompt;
      }
    };
    await look(40, 512 << 10);
    if (!l.prompts && !f.light.prompts) await look(400, 16 << 20); // a long preamble or a prompt full of images, and one long turn since
    f.startedAt = l.firstTs || undefined;
    f.light.entrypoint ??= l.entrypoint;
    if (l.background) f.light.background = true;
    f.light.prompts ||= l.prompts;
    f.light.cwd ??= l.cwd;
    f.light.customTitle ??= l.customTitle;
    f.light.agentName ??= l.agentName;
    f.light.aiTitle ??= l.aiTitle;
    if (l.windowId) f.window = { id: l.windowId, ...(l.marketing ? { marketing: l.marketing } : {}) };
    f.light.permissionMode ??= l.permissionMode;
  }

  /* Models used earlier than the tail that was read, and how big its window is, which is said only when that changes: found by looking
     for the names in the raw bytes, a file at a time, in the background. 61 MB take about 30 ms. */
  const MARK = Buffer.from('"message":{'), MODEL = /^(?:"(?:role|id|type)":"[^"\\]*",)*"model":"([^"\\]{1,120})"/;
  const SAID = Buffer.from('"attachment":{"type":"model","identity":{'), WINDOW = /^"modelId":"([^"\\]{1,120})"(?:,"marketingName":"([^"\\]{1,120})")?/;
  const ULTRA = Buffer.from('"attachment":{"type":"ultra_effort_'), ULTRA_SAID = Buffer.from('"content":"<local-command-stdout>'); // and ultracode, which is repeated only now and then
  const AFTER = 420; // bytes behind a mark that are looked at
  const ultraAt = (view: Buffer, i: number, mark: Buffer): Ultra | undefined => {
    const t = view.toString('utf8', i + mark.length, i + mark.length + AFTER), on = mark === ULTRA ? /^(enter|exit)"/.exec(t)?.[1] : /^(?:[^"\\<]*\. )?Ultracode (on|off)\b/.exec(t)?.[1];
    return on ? { on: on === 'enter' || on === 'on', ts: tsOf(/"timestamp":"([^"\\]{10,40})"/.exec(t)?.[1]) } : undefined;
  };
  const scans: LightFile[] = [];
  let scanning = false;
  function wantScan(f: LightFile): void {
    if (f.scanned !== undefined || scans.includes(f)) return;
    scans.push(f);
    if (!scanning) { scanning = true; void scanLoop(); }
  }
  async function scanLoop(): Promise<void> {
    try {
      for (let f = scans.shift(); f && !stopped; f = scans.shift()) {
        const at = new Map<string, number>();
        let window: LightFile['window'], ultra: Ultra | undefined;
        try {
          const fh = await fsp.open(f.path, 'r');
          try {
            const buf = Buffer.allocUnsafe(512 << 10), to = f.end;
            let off = 0, keep = 0;
            while (off < to && !stopped) {
              const { bytesRead } = await fh.read(buf, keep, Math.min(buf.length - keep, to - off), off);
              if (!bytesRead) break;
              const view = buf.subarray(0, keep + bytesRead);
              for (let i = view.indexOf(MARK); i >= 0; i = view.indexOf(MARK, i + MARK.length)) {
                const m = MODEL.exec(view.toString('latin1', i + MARK.length, i + MARK.length + AFTER));
                if (m) at.set(m[1]!, off - keep + i);
              }
              for (let i = view.indexOf(SAID); i >= 0; i = view.indexOf(SAID, i + SAID.length)) {
                const m = WINDOW.exec(view.toString('utf8', i + SAID.length, i + SAID.length + AFTER));
                if (m) window = { id: m[1]!, ...(m[2] ? { marketing: m[2] } : {}) };
              }
              for (const mark of [ULTRA, ULTRA_SAID]) for (let i = view.indexOf(mark); i >= 0; i = view.indexOf(mark, i + mark.length)) { const u = ultraAt(view, i, mark); if (u && u.ts >= (ultra?.ts ?? 0)) ultra = u; }
              off += bytesRead;
              keep = Math.min(SAID.length + AFTER, view.length);
              buf.copy(buf, 0, view.length - keep, view.length);
              await new Promise(r => { setTimeout(r, 2).unref(); });
            }
          } finally { await fh.close(); }
        } catch { /* it went away; the tail has to do */ }
        f.scanned = f.end;
        f.older = [...at].sort((a, b) => b[1] - a[1]).map(([m]) => m);
        const news = window && JSON.stringify(window) !== JSON.stringify(f.window);
        if (news) f.window = window;
        if (ultra) f.ultra = ultra;
        if (news || ultra || f.older.length > 1) schedule();
      }
    } finally { scanning = false; }
  }

  /* ----------------------------------------------------------- annotations */

  const notes = new Map<string, Map<keyof SessionSummary, { value: unknown; base: string | undefined }>>();
  function applyNotes(s: SessionSummary, read: boolean): SessionSummary {
    const n = notes.get(s.sid);
    if (!n) return s;
    const out = { ...s } as Record<string, unknown>;
    for (const [k, v] of n) {
      // Holds until this module learns something newer about the same thing.
      const mine = JSON.stringify(s[k]);
      if (v.base === undefined) { if (read) v.base = mine ?? 'undefined'; }
      else if (v.base !== (mine ?? 'undefined')) { n.delete(k); continue; }
      if (v.value === undefined) delete out[k]; else out[k] = v.value;
    }
    if (!n.size) notes.delete(s.sid);
    return out as unknown as SessionSummary;
  }

  /** Its name in the deck, when it has one. Claude's is kept beside it. */
  const claudes = new Map<string, { name: string; renamed?: Renamed }>();
  function inDeck(s: SessionSummary): SessionSummary {
    const c = claudes.get(s.sid);
    if (!c) return s;
    const name = o.names?.show(s.sid, c.name, c.renamed) ?? c.name, { claudeName: _, ...rest } = s;
    return { ...rest, name, ...(name !== c.name ? { claudeName: c.name } : {}) };
  }

  /** Until when the deck itself has a menu of Claude's open there, and what each session was before. */
  const menus = new Map<string, number>(), states = new Map<string, ReturnType<typeof mapState>>();

  const dressed = (s: SessionSummary, read: boolean): SessionSummary => inDeck(applyNotes(s, read));

  /* ------------------------------------------------------------- the list */

  const refOf = (id: string | undefined): ModelRef | undefined => models.ref(id);

  async function summary(r: { sid: string; kind: SessionKind; row?: CliRow; file?: SessionFile; job?: JobState; live: boolean; pid?: number; main?: LightFile; shortId?: string }): Promise<SessionSummary> {
    const { row, file, job, live, main } = r;
    const l = main?.light;
    const said = l?.windowId ? { id: l.windowId, marketing: l.marketing } : main?.window;
    if (said?.marketing) models.note(said.id, said.marketing);
    const waitingFor = live ? file?.waitingFor ?? (file?.status && file.status !== 'waiting' ? undefined : row?.waitingFor) : undefined;
    const mapped = mapState({
      kind: r.kind, live, status: live ? file?.status ?? row?.status : undefined, waitingFor,
      job, cliState: row?.state, pendingQuestion: l?.question, pendingCall: l?.call, failed: !!l?.apiError, cutShort: !!l?.turnOpen,
    });
    const own = waitingFor === 'dialog open' && (menus.get(r.sid) ?? 0) > now() ? states.get(r.sid) : undefined; // nobody has to do anything about a menu of the deck's
    if (!own) states.set(r.sid, mapped);
    const { state, needs } = own ?? mapped;
    const own_ = (live ? file?.cwd ?? row?.cwd : row?.cwd ?? job?.cwd) ?? job?.cwd ?? l?.cwd ?? config.home, tree = IN_TREE.exec(l?.cwd ?? '')?.[0];
    // A job that was woken says where it was started first. What it writes down says that it is in a worktree.
    const cwd = tree && !IN_TREE.test(own_) && await fsp.stat(tree).then(st => st.isDirectory(), () => false) ? tree : own_;
    const startCwd = r.kind === 'background' ? job?.cwd ?? row?.cwd ?? own_ : cwd; // what Claude Code itself goes by
    const ids = [...new Set([...(l?.models ?? []), ...(main?.older ?? [])])];
    const seen = new Set<string>(), used: ModelRef[] = [];
    for (const id of ids) { const m = refOf(id), k = m && baseModelId(m.id); if (m && k && !seen.has(k)) { seen.add(k); used.push(m); } }
    const asked = job?.flags.model && /^claude-|\d/.test(job.flags.model) ? job.flags.model : undefined;
    const named = refOf(l?.model) ?? refOf(said?.id) ?? refOf(asked);
    let model = named;
    const windowId = said && l?.model && baseModelId(said.id) === baseModelId(l.model) ? said.id : l?.model;
    const tokens = l?.tokens, here = o.local?.see({ sid: r.sid, ...(job ? { flags: { settings: job.flags.settings, bare: job.flags.bare, model: job.flags.model } } : {}), models: ids });
    let size = here?.context ?? models.window(windowId);
    if (here?.model) model = refOf(here.model) ?? model;
    if (here && !here.via) { const label = here.label ?? 'Local'; if (model) model = { ...model, label }; for (const [i, m] of used.entries()) used[i] = { ...m, label }; }
    if (!here?.context && tokens !== undefined && tokens > size) { size = 1_000_000; models.reached(windowId, tokens); }
    const wrote = l ? l.askedAt || l.firstTs : 0; // further back than was read: what is known of since then
    const c = await counts.counts(r.sid, { live, since: live ? sinceOf(file) : undefined, fan: live ? job?.fan : undefined, failedCalls: l?.failedAgents.size ?? 0, asked: wrote });
    const exact = lastAgentCounts(config.claudeDir, r.sid, now(), live, wrote);
    const made = lastMadeCounts(config.claudeDir, r.sid) ?? { images: 0, files: 0 }, todo = await tasks.count(r.sid).catch(() => undefined);
    const name = nameOf(r.kind, r.sid, row, file, job, main);
    const updatedAt = Math.max(main?.mtimeMs ?? 0, job?.updatedAt ?? 0, live ? file?.statusAt ?? 0 : 0) || l?.lastTs || row?.startedAt || job?.createdAt || 0;
    const startedAt = job?.createdAt ?? (r.kind === 'ended' ? main?.startedAt ?? l?.firstTs : main?.startedAt ?? row?.startedAt ?? file?.startedAt) ?? updatedAt;
    const heard = (l?.ultra?.ts ?? 0) >= (main?.ultra?.ts ?? 0) ? l?.ultra ?? main?.ultra : main?.ultra, since = live ? sinceOf(file) : undefined;
    const ultra = heard && live && (since === undefined || heard.ts >= since - 1000) ? heard.on : job?.flags.ultracode;
    const words = job && !job.detail ? { ...job, detail: await lastDetail(job.id) } : job;
    const s: SessionSummary = {
      sid: r.sid, ...(r.shortId ? { shortId: r.shortId } : {}), host: config.hostId, kind: r.kind, name, cwd, ...(startCwd !== cwd ? { startCwd } : {}), cwdDisplay: tilde(cwd, config.home),
      ...(l?.branch && l.branch !== 'HEAD' ? { branch: l.branch } : {}),
      state, line: lineOf(state, needs, words, l, r.kind, main?.firstPrompt), ...(needs ? { needs } : {}),
      ...(model ? { model } : {}), ...(used.length ? { models: used } : {}),
      ...(l?.effort ?? job?.flags.effort ? { effort: l?.effort ?? job?.flags.effort } : {}),
      ...(ultra ? { ultracode: true } : {}),
      ...(l?.permissionMode ?? job?.flags.permissionMode ? { permissionMode: l?.permissionMode ?? job?.flags.permissionMode } : {}),
      startedAt: Math.round(startedAt), updatedAt: Math.round(updatedAt), ...(l?.saidAt ? { saidAt: l.saidAt } : {}),
      ...(tokens !== undefined ? { contextTokens: tokens, contextPct: Math.min(100, Math.round((tokens / size) * 100)) } : {}),
      ...(here ? { local: true as const, ...(here.via ? { via: here.via, ...(here.swap ? { canSwap: true as const } : {}) } : {}), ...(job?.flags.rip ? { canRip: true as const } : {}), ...(here.context ? { contextSize: here.context } : {}) } : {}),
      agents: exact?.agents ?? c.agents, workflows: exact?.workflows ?? c.workflows, made,
      queued: live ? l?.pending.length ?? 0 : 0, ...(todo ? { tasks: todo } : {}),
      attachable: r.kind === 'background' && live,
      ...(live && r.pid ? { pid: r.pid, ...(file?.version ? { version: file.version } : {}) } : {}),
      ...(live && file && !here && (file.remote || now() - (sinceOf(file) ?? 0) > REMOTE_MS) ? { remote: !!file.remote } : {}),
    };
    claudes.set(r.sid, { name, ...(l?.renamed ? { renamed: l.renamed } : {}) });
    return s;
  }

  /** The last thing the timeline says, for a state file without a detail. */
  const details = new Map<string, { size: number; text: string | undefined }>();
  async function lastDetail(id: string): Promise<string | undefined> {
    const file = join(dirs.jobs, id, 'timeline.jsonl');
    try {
      const { size } = await fsp.stat(file), hit = details.get(id);
      if (hit?.size === size) return hit.text;
      const rec = (await tail.last(file, 1, { maxBytes: 256 << 10 })).at(-1)?.rec;
      const text = str(rec?.detail) ?? str(rec?.text);
      details.set(id, { size, text });
      return text;
    } catch { return undefined; }
  }

  function nameOf(kind: SessionKind, sid: string, row: CliRow | undefined, file: SessionFile | undefined, job: JobState | undefined, main: LightFile | undefined): string {
    const l = main?.light;
    const given = [job?.name, l?.customTitle, file?.nameSource === 'derived' ? undefined : file?.name, kind === 'background' ? row?.name : undefined, l?.agentName, l?.aiTitle, file?.name, row?.name, main?.firstPrompt];
    for (const n of given) { const t = n && oneLine(n, 120); if (t) return t; }
    return sid.slice(0, 8);
  }

  const scripts = new Set<string>(); // what the CLI lists of them is a moment behind
  async function rebuild(): Promise<void> {
    const [sessions, jobs] = await Promise.all([readSessions(), readJobs(), readMains()]);
    const rows = new Map<string, { row?: CliRow; file?: SessionFile; job?: JobState }>();
    const jobBySid = new Map<string, JobState>();
    for (const j of jobs.values()) if (j.sid) jobBySid.set(j.sid, j);
    for (const [sid, f] of sessions) {
      if (f.kind === 'bg' || !scripted(f.entrypoint)) { scripts.delete(sid); continue; }
      scripts.add(sid);
      sessions.delete(sid);
      if (scripts.size > 500) scripts.delete(scripts.values().next().value!);
    }
    for (const r of cli ?? []) if (!scripts.has(r.sid)) rows.set(r.sid, { row: r, job: (r.id ? jobs.get(r.id) : undefined) ?? jobBySid.get(r.sid) });
    for (const [sid, f] of sessions) {
      const known = rows.get(sid);
      if (known) known.file = f;
      // Started since the CLI was asked. One that the CLI left out although it was there is not for the list.
      else if (!cli || (f.startedAt ?? 0) > cliAt - 1000) { rows.set(sid, { file: f, job: jobBySid.get(sid) }); if (cli) cliDirty = true; }
    }
    if (!cli) for (const [sid, job] of jobBySid) if (!rows.has(sid)) rows.set(sid, { job });
    for (const [sid, r] of rows) if (r.row?.pid && !sessions.has(sid) && !alive(r.row.pid)) cliDirty = true; // it ended since

    const out: SessionSummary[] = [];
    const liveList = [...rows];
    for (let i = 0; i < liveList.length; i += 8) {
      out.push(...await Promise.all(liveList.slice(i, i + 8).map(async ([sid, r]) => {
        // A process id can be used again. When the CLI, asked after that process began, says nothing runs, nothing does: taking a dark
        // session for a live one would have it attached to, and that starts it.
        const file = r.file && (!r.row || r.row.pid !== undefined || (r.file.startedAt ?? 0) > cliAt - 2000) ? r.file : undefined;
        const pid = file?.pid ?? (r.row?.pid && alive(r.row.pid) ? r.row.pid : undefined);
        const background = r.row ? r.row.kind === 'background' : r.file ? r.file.kind === 'bg' : true;
        const main = await mainOf(sid, r.job?.transcript);
        if (main) wantScan(main);
        const shortId = background ? r.row?.id ?? r.file?.jobId ?? r.job?.id : undefined;
        return summary({ sid, kind: background ? 'background' : pid ? 'interactive' : 'ended', live: pid !== undefined, pid, main, shortId, ...r, file });
      })));
    }
    out.push(...await ended(new Set(rows.keys())));
    publish(bare = out, true);
  }

  async function mainOf(sid: string, hint: string | undefined): Promise<LightFile | undefined> {
    const paths = new Set(mains.get(sid) ?? []);
    if (hint && isAbsolute(hint) && hint.endsWith(`/${sid}.jsonl`)) paths.add(hint);
    let best: LightFile | undefined;
    for (const p of paths) { const f = await lightOf(p); if (f && (!best || f.mtimeMs > best.mtimeMs)) best = f; }
    return best;
  }

  /** A conversation continued under another id is over there, as soon as anything was said there. A job may be all there is of it. */
  async function livesOn(sid: string): Promise<boolean> {
    for (const p of mains.get(sid) ?? []) if ((await lightOf(p))?.light.prompts) return true;
    return false;
  }

  let endedAt = -Infinity, endedSids = '', endedList: SessionSummary[] = [];
  async function ended(taken: Set<string>): Promise<SessionSummary[]> {
    const key = [...taken].sort().join();
    if (now() - endedAt < endedMs && key === endedSids) return endedList;
    endedAt = now(); endedSids = key;
    const floor = now() - ENDED_DAYS * 86_400_000;
    const found: { sid: string; path: string; st: Stats }[] = [];
    const candidates = [...mains].filter(([sid]) => !taken.has(sid));
    for (let i = 0; i < candidates.length; i += 32) {
      await Promise.all(candidates.slice(i, i + 32).map(async ([sid, paths]) => {
        for (const path of paths) { try { const st = await fsp.stat(path); if ((st.mtimeMs >= floor || o.keep?.(sid)) && st.size > 0) found.push({ sid, path, st }); } catch { /* gone */ } }
      }));
    }
    const kept = new Set(found.filter(f => o.keep?.(f.sid)).map(f => f.sid));
    found.sort((a, b) => Number(kept.has(b.sid)) - Number(kept.has(a.sid)) || b.st.mtimeMs - a.st.mtimeMs);
    const out: SessionSummary[] = [], done = new Set<string>();
    for (const f of found.slice(0, ENDED_LOOK)) {
      if (out.length >= ENDED_MAX && !kept.has(f.sid)) break;
      if (done.has(f.sid)) continue;
      const main = await lightOf(f.path, f.st), l = main?.light;
      if (!main || !l || !l.prompts) continue; // nothing was ever asked
      if (l.background || background.has(f.sid)) continue; // a background session without a job: it was removed
      if (scripted(l.entrypoint)) continue;
      if (l.continuedIn && await livesOn(l.continuedIn)) { if (o.names?.carry(f.sid, l.continuedIn)) schedule(); continue; }
      done.add(f.sid);
      wantScan(main);
      out.push(await summary({ sid: f.sid, kind: 'ended', live: false, main }));
    }
    // What is no longer listed does not have to stay in memory.
    const keep = new Set([...out.map(s => s.sid), ...taken]);
    for (const p of lights.keys()) { const sid = p.slice(p.lastIndexOf('/') + 1, -6); if (!keep.has(sid) && !found.slice(0, ENDED_LOOK).some(f => f.sid === sid)) lights.delete(p); }
    return endedList = out;
  }

  /** As it was read, without what is noted: a list takes a while to read, and what was noted meanwhile is true of all of it. */
  let bare: SessionSummary[] | undefined;
  function publish(all: SessionSummary[], read: boolean): void {
    const out = all.filter(s => !o.left || s.attachable || s.pid !== undefined || !o.left(s.sid)).map(s => dressed(s, read));
    const rank: Record<SessionState, number> = { needs: 0, working: 1, idle: 2, failed: 3, done: 3, stopped: 3 };
    out.sort((a, b) => rank[a.state] - rank[b.state] || b.updatedAt - a.updatedAt || (a.sid < b.sid ? -1 : 1));
    list = out;
    bySid = new Map(out.map(s => [s.sid, s]));
    if (read) for (const m of [claudes, states, menus]) for (const sid of m.keys()) if (!bySid.has(sid)) m.delete(sid);
    const json = JSON.stringify(out);
    if (json === listJson) return;
    listJson = json;
    for (const cb of listeners) { try { cb(list); } catch (e) { log.warn('a session list listener failed', e); } }
  }

  /* -------------------------------------------------------------- pacing */

  let busy: Promise<void> | undefined, again = false, soon: NodeJS.Timeout | undefined, tick: NodeJS.Timeout | undefined;
  function build(): Promise<void> {
    if (busy) { again = true; return busy; }
    return busy = (async () => {
      do { again = false; await rebuild().catch((e: unknown) => log.error('the session list could not be built', e)); } while (again && !stopped);
    })().finally(() => { busy = undefined; });
  }
  let builtAt = 0;
  function schedule(ms = 120): void {
    if (soon || stopped || !running) return;
    soon = setTimeout(() => { soon = undefined; builtAt = Date.now(); void step(); }, Math.max(ms, builtAt + 400 - Date.now())); // at once, then at most twice a second
    soon.unref();
  }
  async function step(): Promise<void> {
    if (stopped) return;
    const t = now();
    if (!cliBusy && ((cliDirty && t - cliStarted >= Math.min(cliMs, 1500)) || t - cliStarted >= cliIdleMs)) void runCli().then(() => build());
    await build();
  }

  /* ------------------------------------------------------------ watching */

  const watchers = new Map<string, FSWatcher>();
  function watchDir(dir: string, on: (name: string) => void): void {
    if (watchers.has(dir) || stopped || o.watch === false || watchers.size > 400) return;
    try {
      const w = watch(dir, { persistent: false }, (_e, name) => on(String(name ?? '')));
      w.on('error', () => { w.close(); watchers.delete(dir); });
      watchers.set(dir, w);
    } catch { /* not there yet; the tick looks again */ }
  }
  function watchAll(): void {
    watchDir(dirs.sessions, name => { if (!name || /^\d+\.json/.test(name)) schedule(); });
    watchDir(dirs.jobs, () => { cliDirty = true; schedule(); });
    for (const id of jobIds) watchDir(join(dirs.jobs, id), name => { if (!name || name.startsWith('state.json')) schedule(); });
    for (const [dir, w] of watchers) if (dir.startsWith(`${dirs.jobs}/`) && !jobIds.includes(dir.slice(dirs.jobs.length + 1))) { w.close(); watchers.delete(dir); }
  }

  return {
    get cliRuns() { return cliRuns; },
    async start() {
      if (running || stopped) return;
      running = true;
      await build(); // what the files say is there at once
      watchAll();
      tick = setInterval(() => { watchAll(); void step(); }, tickMs);
      tick.unref();
      await runCli();
      await build();
      watchAll();
    },
    stop() {
      stopped = true; running = false;
      clearInterval(tick); clearTimeout(soon);
      for (const w of watchers.values()) w.close();
      watchers.clear(); listeners.clear();
    },
    list: () => list,
    get: sid => bySid.get(sid),
    async refresh() {
      if (stopped) return;
      endedAt = -Infinity;
      // A run that is under way may have started before whatever the caller wants to see.
      if (cliBusy) await cliBusy;
      await runCli();
      await readMains(true);
      if (busy) await busy;
      await build();
    },
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    menu(sid, ms) {
      if (ms) menus.set(sid, now() + ms); else menus.delete(sid);
      setTimeout(() => schedule(30), ms + 50).unref(); // it may be open still: then it is for a person
    },
    annotate(sid, patch) {
      let n = notes.get(sid);
      if (!n) notes.set(sid, n = new Map());
      for (const [k, value] of Object.entries(patch) as [keyof SessionSummary, unknown][]) if (k !== 'sid' && k !== 'host') n.set(k, { value, base: undefined });
      if (!n.size) notes.delete(sid);
      if (running && bare?.some(s => s.sid === sid)) publish(bare, false); // whoever is told that it is done sees it in the next list
      schedule(30);
    },
  };
}

/* ---------------------------------------------------------------- the line */

/** One sentence: what it needs, what it is doing, or what came of it. */
export function lineOf(state: SessionState, needs: Needs | undefined, job: Pick<JobState, 'detail' | 'needs' | 'result'> | undefined, l: Light | undefined, kind: SessionKind, firstPrompt?: string): string {
  const deck = /^\s*<deck-move step="(\w+)"/.exec(job?.detail ?? '')?.[1]; // what the deck itself asked: not for reading
  const detail = deck ? (deck === 'moved' ? 'Looking around after the move' : 'Saying what a move needs') : job?.detail ? oneLine(unmarked(clean(job.detail)), LINE_MAX) : '';
  const said = sentence(l?.lastText);
  switch (state) {
    case 'needs': {
      if (!needs) return 'Waiting for you';
      if (needs.kind === 'permission') {
        const m = /^approve\s+([\w-]+):\s*([\s\S]+)$/i.exec(needs.summary);
        if (m && m[1] === 'Bash') return oneLine(`Wants to run ${m[2]!}`, LINE_MAX);
        if (m && /^(?:Edit|MultiEdit|NotebookEdit)$/.test(m[1]!)) return oneLine(`Wants to edit ${base(m[2]!)}`, LINE_MAX);
        if (m && m[1] === 'Write') return oneLine(`Wants to write ${base(m[2]!)}`, LINE_MAX);
        if (m) return oneLine(`Wants to use ${m[1]!}: ${m[2]!}`, LINE_MAX);
        return oneLine(upper(needs.summary.replace(/^approve\s+/i, 'Wants to use ')), LINE_MAX);
      }
      return oneLine(upper(needs.summary), LINE_MAX);
    }
    case 'working': return upper(detail || (l?.lastAction ?? '') || said || 'Working');
    case 'failed': return upper(detail || oneLine(l?.apiError ?? '', LINE_MAX) || said || 'Failed');
    case 'stopped': return upper(detail || said || l?.lastAction || (kind === 'ended' ? 'Ended before it finished' : 'Stopped'));
    case 'done': return upper(detail || sentence(job?.result) || said || oneLine(firstPrompt ?? '', LINE_MAX) || 'Finished');
    default:
      // Its last message may be a question without being a prompt.
      if (job?.needs && !isApprove(job.needs)) return upper(oneLine(unmarked(clean(job.needs)), LINE_MAX));
      return upper(said || detail || (l?.prompts ? 'Waiting for you' : 'Nothing asked yet'));
  }
}
