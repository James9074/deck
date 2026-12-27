// The seam between the record layer (paths, tail, parse, history) and what is derived from it (agents, made). Types only, plus a few
// small text helpers both sides need.
//
//   agents.ts   export function makeAgents(d: TranscriptDeps): AgentsModule
//   made.ts     export function makeMade(d: TranscriptDeps): MadeModule
//
// What to know about items:
// - A tool item's id is its `tool_use.id`. `AgentSummary.itemId` and `WorkflowSummary.itemId` are therefore `meta.toolUseId` as it is.
// - A tool item is the same object from the first call to the last and changes in place. Copy what you keep; never change it.
// - `tool.files` holds absolute paths, `tool.diff` the edit (one file), `tool.media` what its record shows (image blocks, sent files).
//   `extraOf(item)` has the input, the whole text output, the cwd and every file touched.
// - A tool that left something running (a background agent, a workflow, a background command) stays `running` until its notice arrives.

import type { AgentsFeed, FileTouch, Item, MadeFeed, MediaRef, ModelRef, Ms, SourceRef } from '../../shared/types.ts';
import type { Config, Log, MediaService, Unsub } from '../services.ts';
import type { Models } from './models.ts';

/* ------------------------------------------------------------------ paths */

export interface AgentFiles {
  id: string; // "a" + 16 hex, as in the file name and in `toolUseResult.agentId`
  files: string[]; // reading order; a resumed workflow agent has two
  meta?: string; // agent-<id>.meta.json
  workflowId?: string;
}

export interface WorkflowFiles {
  id: string; // wf_...
  dir?: string; // subagents/workflows/<id>
  journal?: string; // <dir>/journal.jsonl
  summary?: string; // workflows/<id>.json, only after the run ended
  script?: string; // workflows/scripts/<name>-<id>.js
  agentIds: string[];
}

/** Every file of one session, whichever project folders they are in. */
export interface SessionFiles {
  sid: string;
  dirs: string[]; // <projects>/<slug>/<sid>, existing ones
  main: string[]; // main transcripts in reading order, normally one
  agents: Map<string, AgentFiles>;
  workflows: Map<string, WorkflowFiles>;
  customTitle?: string; // path of custom-title.json
}

export interface MainFile { sid: string; path: string; slug: string; size: number; mtimeMs: number }

export interface Paths {
  readonly claudeDir: string;
  readonly projectsDir: string;
  /** Cached; looks again when a folder changed. */
  session(sid: string): Promise<SessionFiles>;
  /** Files of a source in reading order. Empty when there are none (yet). `fresh`: look at every folder now. */
  source(src: SourceRef, o?: { fresh?: boolean }): Promise<string[]>;
  /** Every main transcript on this machine, newest first. */
  mains(): Promise<MainFile[]>;
  /** A file in one of this session's `tool-results` folders, checked to be inside it, or null. */
  toolResult(sid: string, recorded: string): Promise<string | null>;
  /** Files or folders of this session appeared or went away. Not called when a file only grows. Called once soon after the first look. */
  onChange(sid: string, cb: () => void): Unsub;
  /** Project folder name for a cwd. Only for display and guesses: a session's files may be elsewhere. */
  slug(cwd: string): string;
  stop(): void;
}

/** `procStart` in a session file: on a Mac what `ps` prints for the process, in UTC. On Linux it is clock ticks since the machine started, of which the first 46 minutes pass for a year. */
export function procStartOf(v: unknown): Ms | undefined { const t = typeof v === 'string' && !/^\d+$/.test(v) ? Date.parse(`${v} UTC`) : NaN; return Number.isNaN(t) ? undefined : t; }

/** A live Claude process, from `sessions/<pid>.json`, checked to be running. */
export interface LiveProc { sid: string; pid: number; kind: 'bg' | 'interactive' | string; status?: 'busy' | 'idle' | 'waiting' | string; waitingFor?: string; cwd?: string; name?: string; jobId?: string; startedAt?: Ms; updatedAt?: Ms; /** start of the process itself */ procStart?: Ms }

export interface Liveness {
  get(sid: string): LiveProc | undefined; // as of the last look, at most a second or so old
  fresh(sid: string): Promise<LiveProc | undefined>;
  onChange(sid: string, cb: (p: LiveProc | undefined) => void): Unsub; // process or status changed
  stop(): void;
}

/* ------------------------------------------------------------------- tail */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Rec = Record<string, any>;

/**
 * One line of a JSONL file. Long strings inside it are cut while reading, so a base64 image never becomes a JavaScript string:
 * a cut string ends in `\u0000~<n>`, n being its full length in the file (see `cutLength`).
 */
export interface RecordLine {
  file: string;
  offset: number; // byte range of the line in the file, without the line end
  length: number;
  rec: Rec;
  cut: boolean; // some string was cut
}

export interface ReadOptions {
  from?: number; // byte offset of a line start, default 0
  to?: number; // stop before this offset, default the size at the time of opening
  /** Looks at the first bytes of a line; false skips it without parsing. Default: everything. */
  want?: (head: string) => boolean;
  /** Return false to stop reading. */
  onRecord: (r: RecordLine) => void | false;
  /** Bytes kept of one long string, default 128 KB. Image data is always cut. */
  keep?: number;
  background?: boolean; // gives way to pages and live changes
  signal?: AbortSignal;
  /** Also say what the file was at the end of what was read (see FileMark). */
  mark?: boolean;
}

/** What a file was when it was read up to some place: enough to tell later whether it is still the same file with more at the end. */
export interface FileMark { ino: number; at: number; bytes: Buffer /* up to 1 KB before `at` */ }

export interface ReadResult { end: number /* offset after the last line that is complete, or a whole record at the end of the file */; size: number; stopped: boolean; mark?: FileMark /* at `end` */ }

export interface FollowOptions {
  from?: number; // where to start; default 0
  /** What the file was when the caller read it up to `from`. Without it, a file rewritten between the two is not noticed. */
  mark?: FileMark;
  want?: (head: string) => boolean;
  /** Nobody waits for the first read: it gives way to pages and live changes. */
  background?: boolean;
  /** Lines in file order. An empty batch with `caughtUp` marks the end of the first read. */
  onRecords: (batch: RecordLine[], caughtUp: boolean) => void | Promise<void>; // a promise holds back further reading
  /** The file shrank, was replaced or went away: everything seen so far is void, and reading starts again at 0. */
  onReset?: () => void; // also when the file goes away
  onError?: (e: unknown) => void; // thrown by onRecords
}

export interface Follower { readonly file: string; readonly position: number; /** Look now instead of at the next event. */ poke(): void; /** Resolves when all that is in the file now was delivered. */ settled(): Promise<void>; stop(): void }

export interface TailHelpers {
  /** Read lines forward, in slices, giving the event loop room in between. */
  read(file: string, o: ReadOptions): Promise<ReadResult>;
  /** The last complete lines, oldest first. Reads backwards. */
  last(file: string, lines: number, o?: { want?: (head: string) => boolean; maxBytes?: number }): Promise<RecordLine[]>;
  /** The first complete lines. */
  first(file: string, lines: number, o?: { want?: (head: string) => boolean; maxBytes?: number }): Promise<RecordLine[]>;
  /** Read and keep reading: fs.watch with a slow poll behind it, partial last lines, truncation, replacement. */
  follow(file: string, o: FollowOptions): Follower;
}

/* ------------------------------------------------------------- transcripts */

/** What the records of a source add up to. Cheap: kept while parsing. */
export interface SourceInfo {
  records: number; // conversation records
  firstTs?: Ms;
  lastTs?: Ms;
  toolCalls: number; // every tool_use block
  contextTokens?: number; // input side of the last answer
  model?: ModelRef; // of the last answer
  models: ModelRef[]; // distinct, most recent first
  effort?: string;
  cwd?: string;
  branch?: string;
  prompt?: string; // head of the first task or prompt, without wrappers
  lastText?: string; // head of the last assistant text
  lastAction?: string; // title of the last tool call
  report?: string; // head of the final report (SubagentHandback, StructuredOutput), when there is one
  /** How the records end, when they end: cleared again by any later activity. */
  end?: 'done' | 'failed' | 'interrupted';
  error?: string; // text of the last API error, cleared by the next answer
}

/** A file a tool call touched. Failed calls touch nothing. */
export interface Touch { path: string /* absolute */; op: FileTouch['op']; add: number; del: number }

/** What a feed may need beyond the item, for items from onItems and parseSource. Not kept: gone when the item is. */
export interface ItemExtra {
  cwd?: string; // of the record
  input?: Rec; // of a tool call
  output?: string; // its text result, up to 128 KB, plus stderr
  endTs?: Ms; // when the result was recorded
  touches: Touch[]; // every file, where `tool.diff` shows only one
  run?: { name?: string; script?: string; summary?: string }; // a workflow, as it said when it started
}
const extras = new WeakMap<Item, ItemExtra>();
export const extraOf = (item: Item): ItemExtra | undefined => extras.get(item);
export const setExtra = (item: Item, x: ItemExtra): void => { extras.set(item, x); };

export interface TranscriptDeps {
  config: Config;
  log: Log;
  media: MediaService;
  models: Models;
  paths: Paths;
  live: Liveness;
  tail: TailHelpers;
  /** Every item of a source, read from the start. Not cached, so prefer onItems for anything that lives. */
  parseSource(src: SourceRef): Promise<Item[]>;
  /** How a source ended and when it began, from its two ends: for one that is not read. */
  peek(src: SourceRef): Promise<SourceInfo | undefined>;
  /**
   * Items of a source as they come and change, read from the start: in batches while catching up, then live. `caughtUp` is false until
   * the first read is done, so a feed can wait for it before it answers. A reset (file replaced) is a call with `reset: true`, after
   * which everything comes again. Sharing is up to the caller: each call reads for itself and keeps only unfinished items.
   */
  onItems(src: SourceRef, cb: (items: Item[], info: SourceInfo, o: { caughtUp: boolean; reset: boolean }) => void): Unsub;
  /** `~` form, or relative to a folder when inside it. */
  display(path: string, cwd?: string): string;
}

/* --------------------------------------------------------- derived modules */

export interface AgentsModule { feed(sid: string): Promise<AgentsFeed>; subscribe(sid: string, cb: (f: AgentsFeed) => void): Unsub; stop?(): void }
export interface MadeModule { feed(sid: string): Promise<MadeFeed>; subscribe(sid: string, cb: (f: MadeFeed) => void): Unsub; forgetVersions?(): void; trimVersions?(): void; stop?(): void }
export type MakeAgents = (d: TranscriptDeps) => AgentsModule;
export type MakeMade = (d: TranscriptDeps) => MadeModule;

/* -------------------------------------------------------------------- text */

const CUT = /\u0000~(\d+)$/;
/** Full byte length of a cut string in the file, or undefined when it is whole. */
export function cutLength(s: string): number | undefined {
  if (s.charCodeAt(s.length - 1) > 57 || s.lastIndexOf('\u0000') < 0) return undefined;
  const m = CUT.exec(s);
  return m ? Number(m[1]) : undefined;
}
/** The text of a possibly cut string, without the mark. */
export const uncut = (s: string): string => (s.lastIndexOf('\u0000') < 0 ? s : s.replace(CUT, ''));

/**
 * A copy that does not keep the string it came from alive. V8 slices share their parent, so a 40 character head of a 30 KB output
 * would otherwise hold all 30 KB.
 */
export const own = (s: string): string => (s.length < 13 ? s : Buffer.from(s, 'utf8').toString('utf8'));

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[PX^_][^\u001b]*(?:\u001b\\)?|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/** Untrusted text for display: no escape sequences, no control characters besides line feed and tab. */
export function clean(s: string): string {
  let t = s;
  if (t.includes('\r')) t = t.split('\n').map(lastState).join('\n');
  if (t.includes('\u001b')) t = t.replace(ANSI, '');
  return t.replace(CONTROL, '');
}

/** A line as a terminal leaves it: what a carriage return went back over is gone. */
function lastState(line: string): string {
  let end = line.length;
  while (end > 0 && line.charCodeAt(end - 1) === 13) end--;
  return line.slice(end > 0 ? line.lastIndexOf('\r', end - 1) + 1 : 0, end);
}

/** One line, at most `max` characters. */
export function oneLine(s: string, max = 200): string {
  const t = clean(s.length > max * 8 ? s.slice(0, max * 8) : s).replace(/\s+/g, ' ').trim();
  return own(t.length > max ? `${cutAt(t, max - 1)}…` : t);
}

/** Not in the middle of a surrogate pair. */
export function cutAt(s: string, n: number): string {
  if (s.length <= n) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

export const tsOf = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v !== 'string') return 0;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
};

/** Fields of a `<task-notification>`. Matched one tag at a time: `result` can contain anything, tags included. */
export interface Notice { taskId?: string; toolUseId?: string; status?: string; summary?: string; outputFile?: string; result?: string; event?: string }
/** Null for anything else, also for words that merely begin with the tag. */
export function parseNotice(text: string): Notice | null {
  const t = text.trimStart();
  if (!t.startsWith('<task-notification>')) return null;
  const from = t.indexOf('<result>'), to = t.lastIndexOf('</result>');
  const result = from >= 0 && to > from ? t.slice(from + 8, to).trim() : undefined;
  const rest = result === undefined ? t : t.slice(0, from) + t.slice(to + 9);
  const tag = (name: string): string | undefined => {
    const i = rest.indexOf(`<${name}>`);
    if (i < 0) return undefined;
    const j = rest.indexOf(`</${name}>`, i);
    return j < 0 ? undefined : rest.slice(i + name.length + 2, j).trim() || undefined;
  };
  const n: Notice = { taskId: tag('task-id'), toolUseId: tag('tool-use-id'), status: tag('status'), summary: tag('summary'), outputFile: tag('output-file'), event: tag('event'), result };
  return n.taskId ?? n.toolUseId ?? n.status ?? n.summary ?? n.event ?? n.result ? n : null;
}

export type { MediaRef };
