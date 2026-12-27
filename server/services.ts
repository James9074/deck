// Interfaces between server modules. Each module exports a create function returning its interface, and, when it has
// routes, `register(router, services)`. Keep this file in step with the modules.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  ActivitySpan, AgentsFeed, AnswerRequest, AnswerResult, BuildId, Diff, DirListing, FileContent, HostInfo, ItemDetail, LiveState,
  MadeFeed, MediaRef, SendRequest, SendResult, SessionSummary, ShellInfo, SourceRef, SpawnOptions, SpawnRequest, SpawnResult,
  TranscriptDelta, TranscriptPage, UpdateState, UploadResult, WakeResult,
} from '../shared/types.ts';

export type Unsub = () => void;

/* ----------------------------------------------------------------- config */

export interface PeerConfig { id: string; name: string; url: string; token: string }
export interface Config {
  hostId: string; hostName: string;
  hostWas?: string[]; // ids this server had before; they still lead to it
  bind: string; port: number;
  token: string;
  allowedHosts: string[]; // Host header allowlist, lowercase, without port
  dataDir: string; // ~/.local/share/deck unless DECK_DATA
  configDir: string; // ~/.config/deck unless DECK_CONFIG
  claudeDir: string; // ~/.claude unless DECK_CLAUDE_DIR (tests point it at fixtures)
  claudeBin: string; // "claude" unless DECK_CLAUDE_BIN
  home: string;
  startDir?: string; // where sessions start unless another folder is picked
  peers: PeerConfig[];
  build: BuildId;
  clientDir: string; // built client
}

/* ----------------------------------------------------------------- router */

export interface Ctx {
  req: IncomingMessage; res: ServerResponse; url: URL;
  params: Record<string, string>; query: URLSearchParams;
  json<T>(limitBytes?: number): Promise<T>;
  body(limitBytes?: number): Promise<Buffer>;
  send(status: number, body: unknown, headers?: Record<string, string>): void; // objects become JSON; Buffer and string pass through
}
export class HttpError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
/** Return a value to send it as JSON, or call ctx.send yourself and return undefined. Throw HttpError for failures. */
export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;
export interface Router { on(method: 'GET' | 'POST' | 'PUT' | 'DELETE', pattern: string, handler: Handler): void } // patterns are under /api/h/:host/, e.g. "sessions/:sid/send"

/* --------------------------------------------------------------- services */

export interface RegistryService {
  start(): Promise<void>; stop(): void;
  list(): SessionSummary[];
  get(sid: string): SessionSummary | undefined;
  refresh(): Promise<void>;
  onChange(cb: (all: SessionSummary[]) => void): Unsub;
  /** Other modules add what they learn (live model name, queue length). */
  annotate(sid: string, patch: Partial<SessionSummary>): void;
  menu?(sid: string, ms: number): void; // for so long the deck itself may have a menu of Claude's open there; 0: not any more
}

export interface HistoryService {
  page(src: SourceRef, o?: { before?: string; limit?: number }): Promise<TranscriptPage>;
  /** Resolves with the first page; deltas follow until unsub. */
  subscribe(src: SourceRef, cb: (d: TranscriptDelta) => void): Promise<{ page: TranscriptPage; unsub: Unsub }>;
  item(src: SourceRef, itemId: string): Promise<ItemDetail | null>;
  agents(sid: string): Promise<AgentsFeed>;
  subscribeAgents(sid: string, cb: (f: AgentsFeed) => void): Unsub; // first feed is delivered too
  made(sid: string): Promise<MadeFeed>;
  subscribeMade(sid: string, cb: (f: MadeFeed) => void): Unsub;
  activity(sid: string): Promise<ActivitySpan[]>;
  stop(): void;
}

export interface MediaService {
  /** A base64 image block inside a transcript file. The bytes are read only when asked for. */
  block(o: { file: string; line: number; offset: number; length: number; index: number; mime: string; name: string; ts: number; source: SourceRef; itemId?: string; how: MediaRef['how']; bytes?: number }): MediaRef;
  /** An image file on disk. */
  file(o: { path: string; ts: number; source: SourceRef; itemId?: string; how: MediaRef['how'] }): MediaRef;
  upload(o: { path: string; name: string; mime: string; ts: number }): MediaRef;
  original(id: string): Promise<{ data: Buffer; mime: string; name: string } | null>;
  thumb(id: string, width: number): Promise<{ data: Buffer; mime: string } | null>;
  /** Thumbnail for any image path. */
  thumbPath(path: string, width: number): Promise<{ data: Buffer; mime: string } | null>;
  /** Fill w and h when cheap; returns the same ref. */
  measure(ref: MediaRef): Promise<MediaRef>;
  isImagePath(path: string): boolean;
}

export interface TermHandle {
  cols: number; rows: number;
  snapshot(): Promise<string>; // repaints the whole screen, including some scrollback
  onData(cb: (data: string | Uint8Array) => void): Unsub;
  onExit(cb: (code: number | null) => void): Unsub;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): void; // detach this viewer, never kills the underlying shell or session
}

export interface LiveService {
  state(sid: string): LiveState;
  subscribe(sid: string, cb: (s: LiveState) => void): Unsub; // keeps an attachment warm while subscribed
  send(sid: string, r: SendRequest, o?: { wake?: boolean }): Promise<SendResult>;
  answer(sid: string, r: AnswerRequest): Promise<AnswerResult>;
  /** A session that is asleep goes on, as it would for a message. */
  wake?(sid: string, o: { trust: boolean }): Promise<WakeResult>;
  interrupt(sid: string): Promise<{ ok: boolean; message?: string }>;
  /** Holds the session's keyboard for as long as `fn` runs. `no` says why it could not be had. */
  drive?<R extends { ok: boolean }>(sid: string, fn: (d: import('./claude/choose.ts').Driver) => Promise<R>, no: (message: string) => R): Promise<R>;
  openTerminal(sid: string, cols: number, rows: number): Promise<TermHandle>;
  busy(): boolean; // a send or answer is in flight
  stop(): Promise<void>;
}

export interface SpawnService {
  options(): Promise<SpawnOptions>;
  spawn(r: SpawnRequest): Promise<SpawnResult>;
  act(sid: string, action: 'stop' | 'respawn' | 'background' | 'remove', o?: { trust?: boolean }): Promise<{ ok: boolean; message?: string; error?: 'untrusted'; folder?: string /* where Claude asks about it */ }>;
  /** A new session with its conversation up to that answer. */
  fork?(sid: string, answer: string, name: string): Promise<ForkResult | { ok: false; message: string }>;
  /** A conversation that came from another machine goes on here, in the background. `flags`: there is no job of it here that has its own. `copy`: under a new id. */
  resume?(sid: string, o: { cwd: string; name: string; prompt: string; model?: string; effort?: string; mode?: string; copy?: boolean; flags: boolean; trust: boolean }): Promise<ForkResult | { ok: false; message: string; error?: 'untrusted' }>;
  /** Whether Claude would ask about this folder. Undefined: not known. */
  trusts?(cwd: string): Promise<boolean | undefined>;
  /** A local session as a new one that asks nothing, or on another model, with its conversation; the old one is stopped. `accept`: Claude wants its warning accepted once on this machine. */
  again?(sid: string, to?: { model?: string /* at OpenRouter */ }): Promise<{ ok: true; sid?: string; shortId: string; goes?: true /* it was at something, and goes on with it */ } | { ok: false; message: string; accept?: true }>;
}

export interface ForkResult { ok: true; sid?: string; shortId: string }
export interface ShellService {
  start(): Promise<void>; stop(): void; // stop never kills shells
  list(): ShellInfo[];
  onChange(cb: (all: ShellInfo[]) => void): Unsub;
  create(o: { cwd?: string; cols: number; rows: number; command?: string[] }): Promise<ShellInfo>;
  open(id: string, cols: number, rows: number): Promise<TermHandle>;
  kill(id: string): Promise<void>;
}

export interface FilesService {
  list(path: string): Promise<DirListing>;
  read(path: string): Promise<FileContent>;
  find(root: string, q: string, limit?: number): Promise<{ path: string; display: string }[]>;
  changes(cwd: string): Promise<Diff[]>;
}

export interface UploadService { save(name: string, mime: string | undefined, data: Buffer): Promise<UploadResult>; busy(): boolean }

export interface HostInfoService { start(): void; stop(): void; info(): HostInfo; onChange(cb: (i: HostInfo) => void): Unsub }

export interface UpdateService { start(): void; stop(): void; state(): UpdateState; onChange(cb: (s: UpdateState) => void): Unsub; act(a: 'check' | 'apply' | 'auto-on' | 'auto-off'): Promise<UpdateState> }

export interface SettingsService {
  get(): import('../shared/types.ts').NodeSettings;
  info(): Promise<import('../shared/types.ts').NodeInfo>;
  set(patch: Partial<import('../shared/types.ts').NodeSettings>): Promise<import('../shared/types.ts').NodeInfo>;
  onChange(cb: (s: import('../shared/types.ts').NodeSettings) => void): Unsub;
  start(): void; // after the update service
  stop(): Promise<void>;
}

export interface Services {
  config: Config;
  registry: RegistryService; history: HistoryService; media: MediaService; live: LiveService; spawn: SpawnService;
  shells: ShellService; files: FilesService; uploads: UploadService; host: HostInfoService; update: UpdateService; settings: SettingsService;
}

export interface Log { info(msg: string, extra?: unknown): void; warn(msg: string, extra?: unknown): void; error(msg: string, extra?: unknown): void } // never log message text, tokens or file contents
