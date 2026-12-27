// The contract between server and client. Change it only with a matching change on both sides.
// Every id is a string. Every time is epoch milliseconds unless the name says otherwise.

export type Ms = number;

/* ------------------------------------------------------------------ hosts */

export type HostStatus = 'online' | 'offline' | 'unauthorized';

export interface HostSample { t: Ms; cpu: number; mem: number; gpu?: number; vram?: number } // percentages, 0 to 100; the last two where there is a GPU
/** A GPU: NVIDIA's as nvidia-smi has it, a Mac's as ioreg has it, Intel's as server/intel.ts can read it. What it does not say is left out. */
export interface GpuInfo { name: string; pct?: number; mem?: { used: number; total: number } /* bytes */; temp?: number /* C */; watts?: number; maxWatts?: number; driver?: string }

export interface HostInfo {
  id: string; // 'self' is never used here; each node has a configured id such as 'macbook'
  name: string;
  named?: boolean; // the name was chosen on that host, so it wins over what others call it
  status: HostStatus;
  lastSeen?: Ms;
  error?: string;
  hostname?: string;
  os?: string; // "macOS 26.3", "Ubuntu 24.04"
  platform?: 'darwin' | 'linux' | string;
  cores?: number;
  load?: [number, number, number];
  cpuPct?: number;
  mem?: { used: number; total: number }; // bytes
  disk?: { used: number; total: number; mount: string }; // bytes; in WSL of the Windows drive, when that has less left
  gpus?: GpuInfo[];
  uptimeSec?: number;
  cliVersion?: string;
  latencyMs?: number;
  history?: HostSample[]; // newest last, about one every 2 s, up to 300
  sessions?: { sid: string; name: string; cpu: number; mem: number }[]; // per session process tree; cpu in % of one core, mem in bytes
  home?: string;
  start?: string; // where a session starts that names no folder
}

/* --------------------------------------------------------------- sessions */

export type SessionState = 'needs' | 'working' | 'idle' | 'done' | 'failed' | 'stopped';
export type SessionKind = 'background' | 'interactive' | 'ended'; // ended: no live process, transcript only

export interface ModelRef {
  id: string; // as recorded, e.g. "claude-opus-5-5"
  label: string; // "Opus 5.5", or the id when it has no other name
}

export interface Needs {
  kind: 'permission' | 'question' | 'input';
  summary: string; // "approve Bash: git push ..." or the question text
  questions?: { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] }[];
}

export interface SessionSummary {
  sid: string; // full session uuid, the primary key
  shortId?: string; // 8 hex id for `claude attach`; background only
  host: string;
  kind: SessionKind;
  name: string;
  cwd: string; // absolute
  startCwd?: string; // where Claude Code starts it again, and asks about the folder; absent when that is cwd
  cwdDisplay: string; // with ~
  branch?: string;
  state: SessionState;
  line: string; // one human line: what it is doing, or what it needs
  needs?: Needs;
  model?: ModelRef; // model of the latest assistant turn
  models?: ModelRef[]; // distinct models seen in this session, most recent first
  effort?: string;
  ultracode?: boolean; // on, whatever the effort is; absent when nothing says so
  permissionMode?: string;
  startedAt: Ms;
  updatedAt: Ms; // last transcript or state change
  saidAt?: Ms; // when Claude last said or did something. Claude Code writes notes of its own long after, and those change updatedAt
  contextPct?: number;
  contextTokens?: number;
  contextSize?: number; // when it is known and nobody can guess it from the two above
  local?: true; // runs on a model of its machine, never with the person's account
  via?: 'openrouter'; // a local one whose model is not on its machine after all
  canSwap?: true; // one of those that can change its model and stay the same session
  canRip?: true; // a local one that was started so that it can go on without questions
  agents: { running: number; failed: number; total: number };
  workflows: { running: number; total: number };
  made: { images: number; files: number };
  queued: number;
  tasks?: TaskCount; // the list Claude keeps of what it is doing, when it has one
  attachable: boolean; // true for live background sessions
  claudeName?: string; // Claude's own name for it, when the deck has another
  archivedAt?: Ms; // put away: not in the list unless it needs you
  pinnedAt?: Ms; // at the top of the list, whatever it does
  openedAt?: Ms; // when somebody last had it open, on any device: what Claude said until then is read
  quick?: Quick; // asked on the front page
  pid?: number;
  version?: string; // of the Claude Code that runs it, while it runs. HostInfo.cliVersion is what it would get now
  remote?: boolean; // Remote Control, while it runs: claude.ai, the phone app and Claude on other machines reach it. Absent where that means nothing
}

/** What was asked on the front page. Only that lists it, until it is `kept`: a session like the rest. */
export interface Quick { text: string; at: Ms; kept?: true }

/** One entry of Claude's own list. */
export interface TaskItem { id: string; text: string; state: 'todo' | 'doing' | 'done'; more?: string; now?: string /* what doing it is called */; after?: string[] /* unfinished ones it waits for */; by?: string }
export interface TaskCount { done: number; total: number; now?: string /* what it is at, or what is next */; doing?: true; rev: string /* changes with the list */ }

/* ------------------------------------------------------------- transcripts */

/** A transcript source: a session's main thread, or one agent inside it. */
export interface SourceRef { sid: string; agentId?: string }

export interface MediaRef {
  id: string; // opaque; stable across reloads
  origin: 'block' | 'file' | 'upload'; // in a transcript record, on disk, or uploaded here
  name: string; // file name or "Image 3"
  path?: string; // absolute path on the host when known
  mime: string;
  bytes?: number;
  w?: number;
  h?: number;
  ts: Ms;
  source: SourceRef;
  itemId?: string; // transcript item that produced it
  how: 'pasted' | 'read' | 'written' | 'mentioned' | 'sent' | 'seen'; // how it surfaced; 'seen': noticed on disk, no call is known to have made it
  version?: { n: number; of: number }; // the same path written again is a new version
  exists?: boolean; // file media only
}

export interface FileTouch {
  path: string; // absolute
  display: string; // relative to cwd when inside it, else with ~
  op: 'read' | 'edit' | 'write' | 'create' | 'delete' | 'shell'; // strongest op seen
  add: number;
  del: number;
  count: number;
  firstTs: Ms;
  lastTs: Ms;
  sources: SourceRef[];
  itemIds: string[]; // items that touched it, oldest first
  media?: MediaRef; // when it is an image
}

export interface DiffHunk { oldStart: number; newStart: number; lines: string[] } // each line starts with ' ', '+' or '-'
export interface Diff { path: string; display: string; add: number; del: number; hunks: DiffHunk[]; created?: boolean; truncated?: boolean }

export type ToolStatus = 'running' | 'ok' | 'error' | 'interrupted' | 'waiting'; // waiting: blocked on the person

interface ItemBase { id: string; ts: Ms }

export type Item =
  | (ItemBase & { k: 'user'; text: string; media: MediaRef[]; pasted?: { id: string; lines: number; head: string }[]; queued?: boolean })
  | (ItemBase & { k: 'say'; md: string; model?: ModelRef })
  | (ItemBase & { k: 'thinking'; chars: number; text?: string; model?: ModelRef }) // text only when the record has it
  | (ItemBase & {
      k: 'tool'; tool: string; // raw tool name
      title: string; // human verb phrase: "Read mixer.c", "Ran make size"
      arg: string; // the most telling argument: command, path, query
      status: ToolStatus; durMs?: number;
      inputHead: string; outputHead: string; // trimmed for the wire; full text via GET item
      outputLines: number; truncated: boolean;
      media: MediaRef[]; files: string[]; // absolute paths
      diff?: Diff;
      agentId?: string; // Agent/Task tool: the agent it started
      workflowId?: string; // Workflow tool: the run it started
      background?: boolean;
      pr?: { n: number; url: string; repo?: string };
      error?: string;
      sent?: { caption?: string; files: { path: string; bytes?: number }[] }; // SendUserFile, when it went through: what the person was sent
    })
  | (ItemBase & { k: 'shell'; cmd: string; stdout: string; stderr: string; running: boolean; truncated: boolean }) // the person's "!" command
  | (ItemBase & { k: 'question'; questions: NonNullable<Needs['questions']>; answers?: Record<string, string> })
  | (ItemBase & { k: 'todo'; items: { text: string; state: 'todo' | 'doing' | 'done' }[] })
  // message: from another session or an agent of this one. text is its first sentence; the whole body is the item's detail
  | (ItemBase & { k: 'event'; event: 'model' | 'compact' | 'interrupted' | 'mode' | 'command' | 'resumed' | 'note' | 'message'; text: string; model?: ModelRef; from?: { name: string /* '' when it gave none */; pid?: number /* the process that sent it, on the same machine */; agentId?: string } })
  | (ItemBase & { k: 'turn'; durMs: number }); // end of a turn

export type ItemKind = Item['k'];

/** One page of a transcript, newest last. */
export interface TranscriptPage { source: SourceRef; items: Item[]; hasEarlier: boolean; earlierCursor?: string; rev: number }

/** Live change to a transcript. `upsert` replaces items with the same id in place, or appends. */
export interface TranscriptDelta { source: SourceRef; rev: number; upsert: Item[]; remove?: string[] }

/* --------------------------------------------------------- agents, workflows */

export type AgentStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped';

export interface AgentSummary {
  id: string;
  sid: string;
  kind: 'subagent' | 'workflow';
  label: string; // workflow label or the Agent tool description
  type?: string; // agentType
  workflowId?: string;
  phase?: string;
  parentAgentId?: string;
  itemId?: string; // the tool item in the parent that started it
  depth: number;
  status: AgentStatus;
  model?: ModelRef;
  startedAt?: Ms;
  endedAt?: Ms;
  updatedAt?: Ms;
  toolCalls: number;
  tokens?: number;
  line: string; // latest action, or final result head, or the error
  made: { images: number; files: number };
  latestMedia?: MediaRef;
  error?: string;
}

export interface WorkflowSummary {
  id: string; // wf_...
  sid: string;
  itemId?: string;
  name: string;
  summary?: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  startedAt?: Ms;
  endedAt?: Ms;
  phases: { title: string; detail?: string; agentIds: string[] }[];
  agentIds: string[]; // includes agents without a phase
  totals: { agents: number; running: number; done: number; failed: number; tokens?: number; toolCalls?: number };
  logs: string[];
  resultHead?: string;
}

/** Everything made or touched in a session, newest last. Filter by agent or workflow on the client. */
export interface MadeFeed { sid: string; rev: number; media: MediaRef[]; files: FileTouch[] }

/** A command left running in the background, by the session or by one of its agents. */
export interface RunningCommand { id: string /* of its item */; agentId?: string; title: string; cmd: string; since: Ms }

export interface AgentsFeed { sid: string; rev: number; agents: AgentSummary[]; workflows: WorkflowSummary[]; commands?: RunningCommand[]; older?: { agents: number; workflows: number } /* there are more, which the list of all of them has (GET) */ }

/* ---------------------------------------------------- live session (attached) */

export interface PromptOption { digit: string; label: string; current: boolean; isNo?: boolean }

/** A prompt read from the live screen. `sig` identifies this exact prompt; answering must echo it. */
export interface LivePrompt {
  sig: string;
  kind: 'permission' | 'question' | 'plan' | 'trust' | 'other';
  title: string; // "Bash command"
  body: string; // the command or question, plain text
  notes: string[]; // extra lines such as "sensitive file" reasons
  options: PromptOption[];
  needsTerminal: boolean; // multi-select, multi-question or unparsed: answer it in terminal mode
}

export interface LiveState {
  sid: string;
  attach: 'off' | 'starting' | 'ready' | 'failed';
  error?: string;
  box?: { mode: 'message' | 'shell'; draft: string }; // what is in the TUI input box right now
  prompt?: LivePrompt;
  modelName?: string; // as the TUI shows it
  footer?: string; // permission mode line, e.g. "auto mode on"
  busy?: boolean;
  nextPasteNumber?: number; // best estimate of the next [Image #N]
  viewers: number;
}

/* ---------------------------------------------------------------- composer */

/** What the client sends. Typed text is typed; pasted text is pasted; images and files are attached in place. */
export type Segment =
  | { t: 'text'; text: string }
  | { t: 'paste'; text: string } // text the person pasted; kept as a paste only when long
  | { t: 'image'; path: string; n: number } // absolute path on the host; n is the number shown in the composer
  | { t: 'imageRef'; n: number } // a later mention of an image already attached in this message
  | { t: 'file'; path: string };

export interface SendRequest { mode: 'message' | 'shell'; segments: Segment[]; clientId: string; now?: boolean /* interrupt the queue and send now */; trust?: boolean /* it may wake the session: the press then answers Claude's question about its folder too */ }

export type SendError = 'not-attachable' | 'attach-failed' | 'blocked' | 'box-busy' | 'paste-failed' | 'not-accepted' | 'gone' | 'refused' /* by the deck itself; the message says why */;

export type SendResult =
  | { ok: true; queued: boolean; numbers: Record<number, number> } // composer number -> real number
  | { ok: false; error: SendError; message: string; prompt?: LivePrompt; certain?: false /* it may have arrived */ };

/** A session without a process goes on. `blocked`: Claude asks something first that only a person can answer. */
export type WakeResult = { ok: true } | { ok: false; error: 'not-attachable' | 'attach-failed' | 'gone' | 'blocked' | 'refused'; message: string };

export interface AnswerRequest { sig: string; digit: string; label: string }
export type AnswerResult = { ok: true } | { ok: false; error: 'changed' | 'gone' | 'attach-failed'; message: string; prompt?: LivePrompt };

export interface SpawnRequest {
  cwd: string; prompt: string; name?: string; model?: string; effort?: string;
  permissionMode?: string; worktree?: boolean; agent?: string; ultracode?: boolean;
  backend?: string; // a model of that machine, by its id: how it is started is that machine's own business, and model, effort and the like are not asked. Of OpenRouter's the model is
  trust?: boolean; // starting it is also the answer to Claude's question about the folder
  quick?: string; // asked on the front page, in these words. What else is not said is as this server's Settings have it
}
export type SpawnResult =
  | { ok: true; shortId: string; sid?: string; quick?: true /* it is on the front page */ }
  | { ok: false; error: 'untrusted' | 'bad-cwd' | 'failed'; message: string };

/** A model at OpenRouter (docs/openrouter.md). Prices are dollars per million tokens. */
export interface RouterModel { id: string; label: string; by: string; context: number; blind?: true /* takes only text */; input: number; output: number; cache?: number /* read from it */; write?: number; pick?: 'best' | 'budget'; score?: number /* Artificial Analysis, intelligence */; efforts?: string[] /* from the least on; without any there is nothing to choose */; since?: Ms; until?: Ms }
export interface RouterStatus {
  state: 'ready' | 'no-key' | 'bad-key' | 'late'; at: Ms; models: RouterModel[]; listedAt?: Ms; scale?: { label: string; score: number }[] /* Claude's newest, for comparison */;
  budget?: { limit: number; left: number; per: 'day' | 'week' | 'month' | 'total'; resets?: Ms } /* of the key */; credit?: number /* what the account has bought and not spent */; today?: number /* spent */; week?: number;
}
/** A model of a machine, in place of Claude's (docs/local.md). */
export interface LocalModel { id: string; label: string; note?: string }
export type LocalState = 'ready' | 'unloaded' /* loads with the first message */ | 'loading' | 'job' /* something else has the GPU, and it is not loaded */ | 'no-server' | 'no-relay' | 'late';
export interface LocalStatus { label: string; state: LocalState; at: Ms; models: LocalModel[]; chosen?: string /* its id; a name that is not in the list is itself */; chosenLabel?: string; job?: string; inFlight?: number; says?: string; to?: string /* the label of the one that is being loaded from here */; failed?: string /* why the last change did not work */; canStart?: true /* the relay, from here */ }
export interface SpawnOptions { start?: string /* the folder to start in unless another is picked */; openrouter?: { id: string; label: string }; local?: { id: string; label: string; cwd?: string; cwdDisplay?: string }; dirs: { path: string; display: string; trusted?: boolean; lastUsed?: Ms }[]; models: ModelRef[]; efforts: string[]; permissionModes: { id: string; label: string }[]; defaults?: NodeSettings['spawn'] /* what New session starts from */ }

/* ------------------------------------------------------------------- files */

export interface DirEntry { name: string; path: string; kind: 'dir' | 'file' | 'link'; bytes?: number; mtime?: Ms; git?: 'M' | 'A' | 'D' | 'R' | '?' | 'U'; mime?: string; media?: boolean }
export interface DirListing { path: string; display: string; parent?: string; entries: DirEntry[]; git?: { branch: string; root: string; dirty: number }; truncated?: boolean }
export interface FileContent { path: string; display: string; kind: 'text' | 'image' | 'binary' | 'too-large'; bytes: number; mtime: Ms; mime: string; text?: string; lang?: string; media?: MediaRef; truncated?: boolean }
export interface UploadResult { path: string; name: string; bytes: number; mime: string; media?: MediaRef }

/* ------------------------------------------------------------------- shells */

export interface ShellInfo { id: string; host: string; cwd: string; title: string; startedAt: Ms; alive: boolean; exitCode?: number; cols: number; rows: number }

/* ------------------------------------------------------------------ updates */

/** Bump when an older client can no longer talk to a newer server. */
export const PROTOCOL = 1;

export interface BuildId { sha: string; builtAt: Ms; client: string /* hash of the client bundle */; protocol: number; dev?: boolean }

export interface UpdateState {
  current: BuildId;
  auto: boolean; // apply new releases by itself
  status: 'idle' | 'checking' | 'building' | 'ready' | 'restarting' | 'failed' | 'unavailable'; // unavailable: not running from a release
  available?: { sha: string; subject: string; at: Ms; commits: number };
  error?: string;
  lastCheck?: Ms;
  rolledBack?: { sha: string; reason: string; at: Ms };
  blockedBy?: string; // why an update is waiting, e.g. "a message is being sent"
}

/* ---------------------------------------------------------------- settings */

/** Settings of one server. Kept in <config>/settings.json (0600). Everything applies at once unless `restartNeeded` says otherwise. */
export interface NodeSettings {
  name: string; // shown on the host tab
  autoUpdate: boolean;
  spawn: { model?: string; effort?: string; permissionMode?: string; worktree: boolean }; // defaults for New session
  shell?: string; // program for full shells; empty means the account's login shell
  attachIdleSec: number; // how long an unused attachment stays open, 15 to 3600
  versionsMb: number; // kept copies of images that were written again, 0 to 10000
  uploadsDays: number; // 1 to 365
  allowedHosts: string[]; // extra names this server may be reached under
}
export interface NodeInfo {
  settings: NodeSettings;
  defaults: NodeSettings;
  about: { hostId: string; build: BuildId; bind: string[]; port: number; dataDir: string; configDir: string; claudeDir: string; claudeBin: string; cliVersion?: string; node: string; platform: string; pid: number; startedAt: Ms; remote?: string; launcher: boolean; hub?: { url: string; status: 'off' | 'connecting' | 'online' | 'refused'; error?: string } /* the hub it joined */ };
  storage: { versions: number; thumbs: number; uploads: number; releases: number; total: number }; // bytes
  restartNeeded: string[]; // which settings wait for a restart
  locked: string[]; // settings fixed by an environment variable
}

/* ------------------------------------------------------------------ search */

export type SearchBy = 'you' | 'claude' | 'step';
export interface SearchRequest { q: string; sid?: string /* only that conversation */; by?: 'you' | 'claude'; since?: Ms; until?: Ms; steps?: boolean /* what was done as well: commands, files, what they printed */ }
export interface SearchPart { id: string /* of the item in the chat */; by: SearchBy; ts: Ms; text: string /* around what was found, one line */ }
export interface SearchHit { sid: string; name: string; listed: boolean /* on the session list */; archived?: true; updatedAt: Ms; cwdDisplay: string; count: number /* of places; parts has the best, or in one conversation the newest */; score: number; parts: SearchPart[] }
export interface SearchResult { hits: SearchHit[]; total: number /* sessions */; reading?: { done: number; total: number } /* ask again: not everything was read yet */; left?: Ms /* what is older was left out, there is too much */ }
/** A file Claude sent to the person, that is still there. `bytes`: as it is now. */
export interface SentFile { path: string; bytes: number; ts: Ms; sid: string; itemId: string /* of the send, in the chat */; name: string /* of the session */; listed: boolean }
export interface SentFiles { files: SentFile[] /* newest first, each once */; reading?: SearchResult['reading'] }
export interface SearchAround { name: string; at: number; parts: SearchPart[] }

/* ---------------------------------------------------------------- websocket */
// One JSON socket per host: /ws/h/:host
// Terminal sockets: /ws/h/:host/term/attach/:sid and /ws/h/:host/term/shell/:id
//   server -> client: binary output frames; the first frame is a snapshot that repaints the screen.
//   server -> client text frame: {"t":"exit","code":0} | {"t":"size","cols":120,"rows":40} | {"t":"error","message":"..."}
//   client -> server: binary = raw input bytes; text = {"t":"resize","cols":..,"rows":..}

export type Channel =
  | { c: 'sessions' } // SessionSummary list
  | { c: 'host' } // HostInfo
  | { c: 'shells' }
  | { c: 'update' } // UpdateState of that host's node
  | { c: 'transcript'; sid: string; agentId?: string }
  | { c: 'agents'; sid: string }
  | { c: 'made'; sid: string }
  | { c: 'live'; sid: string }; // subscribing keeps an attachment warm for background sessions

export type ClientMsg =
  | { t: 'sub'; id: string; ch: Channel }
  | { t: 'unsub'; id: string }
  | { t: 'ping'; at: Ms };

export type ServerMsg =
  | { t: 'hello'; host: string; name: string; build: BuildId; now: Ms } // compare build with the client's own
  | { t: 'update'; state: UpdateState }
  | { t: 'pong'; at: Ms }
  | { t: 'sessions'; sessions: SessionSummary[] } // full list on subscribe and on any change (debounced)
  | { t: 'host'; info: HostInfo }
  | { t: 'shells'; shells: ShellInfo[] }
  | { t: 'transcript'; id: string; page: TranscriptPage } // first reply to a transcript sub
  | { t: 'delta'; id: string; delta: TranscriptDelta }
  | { t: 'agents'; id: string; feed: AgentsFeed }
  | { t: 'made'; id: string; feed: MadeFeed }
  | { t: 'live'; id: string; live: LiveState }
  | { t: 'error'; id?: string; message: string };

/* ------------------------------------------------------------------- voice */
// One socket for one dictation: /ws/voice. Binary: 16 kHz mono, 16 bit little endian.
export interface VoiceEngine { id: string; label: string; names: boolean /* it is told the names */ }
export type VoiceUp = { t: 'start'; final?: string; names?: string[]; live?: boolean } | { t: 'stop' } | { t: 'cancel' };
export type VoiceDown =
  | { t: 'ready'; final: string; engines: VoiceEngine[] }
  | { t: 'words'; done: string; now: string /* may still change */ }
  | { t: 'final'; text: string; engine: string; ms: number; secs: number }
  | { t: 'error'; message: string };

/* -------------------------------------------------------------------- REST */
// All under /api and all require a session cookie (or "Authorization: Bearer <token>").
// POST   /api/login                          { token }                    -> { ok } + cookie
// POST   /api/logout
// GET    /api/me                                                          -> Me
// GET    /api/hosts                                                       -> HostInfo[]
// Per host, /api/h/:host/...  (proxied when :host is a peer)
// GET    sessions                                                         -> SessionSummary[]
// GET    sessions/:sid/transcript?agent=&before=&limit=                   -> TranscriptPage
// GET    sessions/:sid/items/:itemId?agent=                               -> ItemDetail
// POST   voice/names                      { sid? }                      -> { names }: what it, or this machine, is about
// POST   voice/clean                      { text, names?, about? }     -> { text }: by Haiku, with the account of that machine
// POST   search                           SearchRequest                -> SearchResult
// GET    downloads                                                     -> SentFiles: what Claude sent in any session, pictures and other files
// POST   search/around                    { sid, id? }                 -> SearchAround: what was said before and after, or last
// POST   sessions/:sid/fork                  { at? }                       -> { ok, sid?, shortId }; 409 with why not. at: an item; the end without it
// GET    sessions/:sid/export?format=jsonl|md                             -> a file: what Claude Code wrote, or the same to read
// GET    sessions/:sid/agents                                             -> AgentsFeed
// GET    sessions/:sid/made                                               -> MadeFeed
// GET    sessions/:sid/changes                                            -> Diff[]  (git working tree of the session cwd, falling back to recorded edits)
// GET    sessions/:sid/activity                                           -> ActivitySpan[]
// GET    history?hours=3                                                  -> HostSample[] (one a minute, kept on disk)
// GET    commands?cwd=                                                    -> CommandInfo[]
// POST   sessions/:sid/send                  SendRequest                  -> SendResult
// POST   sessions/:sid/answer                AnswerRequest                -> AnswerResult
// POST   sessions/:sid/interrupt                                          -> { ok }
// POST   sessions/:sid/stop | respawn { trust? } | background { trust? } | remove    -> { ok, message?, error?: 'untrusted', folder? }
// GET    spawn/options                                                    -> SpawnOptions
// GET    local                                                            -> LocalStatus; 404 where no model of the machine is set up
// POST   local/swap                          { model }                    -> LocalStatus; 409 with why not. Another model for all local sessions there
// GET    openrouter?fresh=1                                                -> RouterStatus; 404 where no key is set up
// POST   local/start                                                      -> LocalStatus; 409 with why not. Its relay
// POST   spawn                               SpawnRequest                 -> SpawnResult
// GET    media/:id          original bytes;  GET media/:id/thumb?w=320    webp
// GET    fs/list?path=                                                    -> DirListing
// GET    fs/read?path=                                                    -> FileContent
// GET    fs/raw?path=       raw bytes, sandboxed headers
// GET    fs/thumb?path=&w=  webp
// GET    fs/find?root=&q=   fuzzy file names for @ mentions               -> { path, display }[]
// POST   uploads            multipart or raw body with x-file-name        -> UploadResult
// POST   uploads/pieces/:id?at=&size=   raw bytes with x-file-name        -> { have } and, with the last piece, { have, result: UploadResult }
// GET    uploads/pieces/:id                                               -> { have }
// GET    once/:kind/:id     kind: send, now, spawn, shell                 -> { known, up }  whether a request with this clientId came, and for how many ms the server remembers
// GET    shells                                                           -> ShellInfo[]
// POST   shells             { cwd?, cols, rows }                          -> ShellInfo
// DELETE shells/:id
// GET    update                                                           -> UpdateState
// POST   update             { action: 'check' | 'apply' | 'auto-on' | 'auto-off' } -> UpdateState
// GET    settings                                                         -> NodeInfo
// POST   settings           Partial<NodeSettings>                         -> NodeInfo (400 with { error: 'invalid', message, field })
// POST   settings/clear     { what: 'versions' | 'thumbs' | 'uploads' }   -> NodeInfo
// POST   restart                                                          -> { ok } (then the socket closes with 1012)
// POST   sessions/:sid/rename  { name: '' for Claude's own again } -> { ok, name }
// POST   sessions/:sid/choose  { mode } or { effort } or { model } or { ultracode: 'on' | 'off' }, for this session only -> { ok, now }
// POST   sessions/:sid/archive { archived }, sessions/:sid/pin { pinned }    -> { ok, archivedAt?, pinnedAt? }: one of the two at most
// POST   sessions/:sid/opened                                             -> { ok, openedAt }: somebody has it open now
// POST   token/rotate                                                     -> { ok, token } once; every other browser is signed out
// GET    /healthz (no auth) -> { ok: true, sha }

export interface Me { authed: boolean; host: string; hosts: { id: string; name: string; self: boolean; was?: string[] /* ids it had before */ }[]; build: BuildId; mode?: 'hub'; voice?: true /* one can dictate here */; signIn?: { gitea: boolean; token: boolean } }
export interface TokenSum { input: number; output: number; cacheRead: number; cacheWrite: number; messages: number; usd?: number /* what the API would ask for it; an older server does not say */; unpriced?: number /* messages of models without a price, not in it */ }
export interface SessionTokens { sid: string; at: Ms; total: TokenSum; main: TokenSum; agents: TokenSum; agentCount: number; models: { model: ModelRef; sum: TokenSum }[]; days: { day: string /* 2026-11-22, where the server is */; sum: TokenSum }[] }
export interface TokenList { days: number; at: Ms; total: TokenSum; sessions: { sid: string; name: string /* '' when it is not in the list any more */; listed: boolean; sum: TokenSum }[] }
export interface UsageLimit { id: string; name: string; pct: number; resets?: string; resetsAt?: Ms }
export interface UsageLimits { at: Ms; limits: UsageLimit[]; report: string; error?: string; stale?: boolean }
/** A machine that joined a hub (docs/hub.md). */
export interface HubNode { id: string; name: string; joinedAt: Ms; keyAt: Ms /* when it last joined */; lastSeen?: Ms; online: boolean; version?: string; platform?: string; problem?: string }
export interface HubInvite { code: string; madeAt: Ms; expiresAt: Ms; hub: string /* the hub's address, for the command */ }
export interface ItemDetail { item: Item; input: unknown; output: string; outputTruncated: boolean }
export interface CommandInfo { name: string /* without the slash */; description: string; argumentHint?: string; source: 'built-in' | 'user' | 'project' | 'plugin' | 'skill' }
export interface ActivitySpan { start: Ms; end: Ms; state: 'working' | 'waiting' }
