// Images and files a session and its agents made or touched.
//
// Two parts. `Sources` reads every transcript of a session once, through the record layer, and keeps only what the agents and made
// feeds need from it. `makeMade` turns that into a feed, and looks at the disk for images that no record carries: paths named in calls,
// changes git sees, and folders that calls named.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants as C, type Dirent, type Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FileTouch, Item, MadeFeed, MediaRef, Ms, SourceRef, ToolStatus } from '../../shared/types.ts';
import type { Unsub } from '../services.ts';
import { isImagePath, limiter, sniffImage } from './media.ts';
import { resolvePath, samePath } from './paths.ts';
import { cutAt, extraOf, oneLine, own, type ItemExtra, type LiveProc, type MadeModule, type SessionFiles, type SourceInfo, type TranscriptDeps } from './transcript.ts';

/** One name per file: macOS calls the same folder /tmp and /private/tmp. */
const canon = (p: string): string => (process.platform === 'darwin' ? samePath(p) : p);
/** Is `p` that folder or in it? Both canonical. */
const inside = (dir: string, p: string): boolean => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);
const SLACK = 1500; // file times and record times differ this much at most
const MINUTE = 60_000;

/* ------------------------------------------------------------- one source */

/** A folder a command named: one it only went to, or one it made or wrote to. */
export interface NamedFolder { dir: string; went: boolean }

/** A call that can write files. */
export interface Call {
  itemId: string; source: SourceRef; start: Ms;
  end: Ms | undefined; // none while it runs
  left: boolean; // it left something running
  final: boolean; // its result was read
  cwd?: string;
  inCommand: readonly string[]; inOutput: readonly string[]; // names of images
  dirs: readonly NamedFolder[]; // absolute
  wrote: boolean; cleanup: boolean;
  done: boolean; tries: number; // its names were looked up
}
const NONE: readonly never[] = [];

const LONG = 10 * MINUTE, WINDOWS_MAX = 6000;
/** When a source's calls ran, to tell who wrote a file. */
export class Windows {
  rev = 0;
  private readonly minutes = new Map<number, Call[]>();
  private readonly long = new Set<Call>(); // still running, or longer than most
  private count = 0;
  private first = Infinity; private last = 0;

  private span(c: Call): [number, number] | undefined {
    return c.end === undefined || c.end - c.start > LONG ? undefined : [Math.floor((c.start - SLACK) / MINUTE), Math.floor((c.end + SLACK) / MINUTE)];
  }
  add(c: Call): void {
    if (!(c.start > 0)) return;
    this.rev++;
    this.first = Math.min(this.first, c.start - SLACK);
    this.last = Math.max(this.last, (c.end ?? Infinity) + SLACK);
    const s = this.span(c);
    if (!s) { this.long.add(c); return; }
    for (let m = s[0]; m <= s[1]; m++) { const l = this.minutes.get(m); if (l) l.push(c); else this.minutes.set(m, [c]); this.count++; }
    while (this.count > WINDOWS_MAX && this.minutes.size > 1) { const [m, l] = this.minutes.entries().next().value!; this.minutes.delete(m); this.count -= l.length; }
  }
  remove(c: Call): void {
    this.rev++;
    if (this.long.delete(c)) return;
    const s = this.span(c);
    if (!s) return;
    for (let m = s[0]; m <= s[1]; m++) {
      const l = this.minutes.get(m), i = l ? l.indexOf(c) : -1;
      if (i >= 0) { l!.splice(i, 1); this.count--; if (!l!.length) this.minutes.delete(m); }
    }
  }
  /** Calls that ran at that time, give or take `SLACK`. */
  at(t: Ms, out: Call[]): void {
    if (t < this.first || t > this.last) return;
    for (const c of this.minutes.get(Math.floor(t / MINUTE)) ?? NONE) if (t >= c.start - SLACK && t <= c.end! + SLACK) out.push(c);
    for (const c of this.long) if (t >= c.start - SLACK && (c.end === undefined || t <= c.end + SLACK)) out.push(c);
  }
}

/** When a folder was last named by a command that went there, by one that made it or wrote to it, or by an image in it. */
export interface Named { went: Ms; made: Ms; image: Ms }
const FOLDERS_MAX = 400;

export interface AgentCall { itemId: string; status: ToolStatus; ts: Ms; end?: Ms; error?: string; label?: string }
export interface RunCall { itemId: string; status: ToolStatus; ts: Ms; end?: Ms; error?: string; name?: string; script?: string; summary?: string /* as it said when it started */ }

export interface FactsContext { home?: string; cwd?: string; lastTs?: Ms }

/** What is kept of a source. Grows with the number of calls, not with their size. */
export class Facts {
  readonly media = new Map<string, MediaRef>();
  readonly files = new Map<string, FileTouch>();
  readonly calls: Call[] = []; // only those that concern images
  readonly windows = new Windows();
  readonly folders = new Map<string, Named>(); // the ones named last come last
  foldersRev = 0;
  readonly wroteIn = new Set<string>(); // folders that hold a file it changed, and all above them
  readonly agents = new Map<string, AgentCall>(); // agents this source started
  readonly runs = new Map<string, RunCall>(); // workflow runs this source started, latest call
  readonly running = new Set<string>(); // tool items without a result
  readonly left = new Map<string, { title: string; cmd: string; since: Ms }>(); // commands left running in the background
  lastError?: { text: string; ts: Ms; itemId: string };
  writes = 0; // files edited or written
  rev = 0; // of media and files
  private readonly applied = new Set<string>();
  private readonly early = new Map<string, Call>(); // noted before their result, or still going on after it
  private readonly source: SourceRef;
  constructor(source: SourceRef) { this.source = source; }

  add(items: Item[], display: TranscriptDeps['display'], cx: FactsContext = {}): void {
    for (const it of items) {
      if (it.k === 'user') this.addMedia(it.media, it.id);
      else if (it.k === 'shell') { if (!it.running) this.shell(it, cx); }
      else if (it.k === 'tool') this.tool(it, display, cx);
    }
  }

  private addMedia(list: MediaRef[], itemId: string): void {
    for (const m of list) {
      if (this.media.has(m.id)) continue;
      this.rev++;
      this.media.set(m.id, { ...m, source: this.source, itemId: m.itemId ?? itemId });
      if (m.path && m.how !== 'pasted' && path.isAbsolute(m.path)) this.named(path.dirname(m.path), 'image', m.ts);
    }
  }

  private tool(it: Extract<Item, { k: 'tool' }>, display: TranscriptDeps['display'], cx: FactsContext): void {
    this.addMedia(it.media, it.id);
    const end = it.durMs === undefined ? undefined : it.ts + it.durMs;
    const error = it.status === 'error' ? oneLine(it.error || it.outputHead || 'Failed', 300) : undefined;
    if (it.agentId) {
      // The call that started an agent stays its link; a later message to it only changes how it ended.
      const known = this.agents.get(it.agentId), first = known && known.itemId !== it.id && known.ts <= it.ts ? known : undefined;
      this.agents.set(own(it.agentId), { itemId: first?.itemId ?? it.id, status: it.status, ts: first?.ts ?? it.ts, end, error, label: first?.label ?? oneLine(it.arg || it.title, 120) });
    }
    if (it.workflowId) {
      const known = this.runs.get(it.workflowId);
      if (!known || known.itemId === it.id || it.ts >= known.ts) this.runs.set(own(it.workflowId), { ...(known?.itemId === it.id ? { name: known.name, script: known.script, summary: known.summary } : {}), ...extraOf(it)?.run, itemId: it.id, status: it.status, ts: it.ts, end, error }); // resumed: the latest call owns the run
    }
    const open = it.status === 'running' || it.status === 'waiting';
    if (open) this.running.add(it.id); else this.running.delete(it.id);
    if (open && it.background && (it.tool === 'Bash' || it.tool === 'Monitor')) this.left.set(it.id, { title: it.title, cmd: cutAt(it.arg, 800), since: it.ts }); else this.left.delete(it.id);
    if (error && (!this.lastError || this.lastError.ts <= it.ts)) this.lastError = { text: error, ts: it.ts, itemId: it.id };
    // A file is read in batches, and an open call looks interrupted until its result is read: that is not how it ended.
    const x = extraOf(it), result = x?.endTs !== undefined || it.status === 'ok' || it.status === 'error';
    const first = result && !this.applied.has(it.id);
    const at = Math.max(x?.endTs ?? 0, end ?? 0) || it.ts;
    if (first) {
      this.applied.add(it.id);
      for (const t of x?.touches ?? []) this.touch(t.path, t.op, t.add, t.del, it.id, at, display, x?.cwd);
    }
    if (it.tool === 'Write' || it.tool === 'Edit') {
      const images = first ? (x?.touches ?? []).map(t => t.path).filter(isImagePath) : [];
      if (images.length) this.calls.push({ itemId: it.id, source: this.source, start: it.ts, end: at, left: false, final: true, cwd: x?.cwd, inCommand: images, inOutput: NONE, dirs: NONE, wrote: true, cleanup: false, done: false, tries: 0 });
      return;
    }
    const mcp = it.tool.startsWith('mcp__');
    if (it.tool !== 'Bash' && it.tool !== 'PowerShell' && !mcp) return;
    const early = this.early.get(it.id);
    if (!early && !first && this.applied.has(it.id)) return; // all is known about it
    const left = it.background === true && result, final = result && !open && !(left && it.status === 'interrupted');
    // The end of something that was cut off is not recorded. A background command may have gone on for as long as there are records.
    const stop = open ? undefined : final ? at : left ? Math.max(at, cx.lastTs ?? 0) : it.ts + MINUTE;
    if (early && !final && early.left === left && (early.end === undefined) === (stop === undefined)) return; // nothing new
    if (early) this.forget(early);
    const command = mcp ? '' : typeof x?.input?.command === 'string' ? x.input.command : it.inputHead;
    const c = this.call(it.id, it.ts, stop, x?.cwd ?? cx.cwd, command, open && !result ? '' : x?.output ?? it.outputHead, { left, final }, cx);
    if (final) this.early.delete(it.id); else this.early.set(it.id, c);
  }

  private shell(it: Extract<Item, { k: 'shell' }>, cx: FactsContext): void {
    if (this.applied.has(it.id)) return;
    this.applied.add(it.id);
    const x = extraOf(it);
    this.call(it.id, it.ts, x?.endTs ?? it.ts + 10_000, x?.cwd ?? cx.cwd, it.cmd, `${it.stdout}\n${it.stderr}`, { left: false, final: true }, cx);
  }

  private call(itemId: string, start: Ms, end: Ms | undefined, cwd: string | undefined, command: string, output: string, o: { left: boolean; final: boolean }, cx: FactsContext): Call {
    const inCommand = imageNames(command, 40), inOutput = imageNames(output, 60).filter(n => !inCommand.includes(n));
    const dirs = command ? foldersOf(command, cwd, cx.home) : NONE;
    const c: Call = {
      itemId, source: this.source, start, end: end === undefined ? undefined : Math.max(start, end), ...o, ...(cwd ? { cwd: own(cwd) } : {}),
      inCommand: inCommand.length ? inCommand.map(own) : NONE, inOutput: inOutput.length ? inOutput.map(own) : NONE, dirs: dirs.length ? dirs : NONE, wrote: false,
      cleanup: /^\s*(?:sudo\s+)?(?:rm|trash|git\s+(?:rm|clean|checkout|restore))\b/.test(command), done: false, tries: 0,
    };
    for (const d of dirs) this.named(d.dir, d.went ? 'went' : 'made', c.end ?? start);
    if (inCommand.length || inOutput.length || dirs.length) this.calls.push(c);
    this.windows.add(c);
    return c;
  }
  private forget(c: Call): void {
    const i = this.calls.lastIndexOf(c);
    if (i >= 0) this.calls.splice(i, 1);
    this.windows.remove(c);
  }
  /** Calls that run now. */
  *open(): Iterable<Call> { for (const c of this.early.values()) if (c.end === undefined) yield c; }

  private named(dir: string, how: keyof Named, at: Ms): void {
    const n = this.folders.get(dir);
    this.foldersRev++;
    if (n) { if (at <= n[how]) return; n[how] = at; this.folders.delete(dir); this.folders.set(dir, n); return; }
    if (this.folders.size >= FOLDERS_MAX) this.folders.delete(this.folders.keys().next().value!);
    this.folders.set(own(dir), { went: 0, made: 0, image: 0, [how]: at });
  }

  private touch(p: string, op: FileTouch['op'], add: number, del: number, itemId: string, ts: Ms, display: TranscriptDeps['display'], cwd: string | undefined): void {
    const f = this.files.get(p);
    this.rev++;
    if (op !== 'read' && this.wroteIn.size < 20_000) for (let d = path.dirname(canon(p)); d.length > 1 && !this.wroteIn.has(d); d = path.dirname(d)) this.wroteIn.add(own(d));
    if (!f) {
      if (this.files.size >= 5000) return;
      if (op !== 'read') this.writes++;
      this.files.set(p, { path: own(p), display: display(p, cwd), op, add, del, count: 1, firstTs: ts, lastTs: ts, sources: [this.source], itemIds: [itemId] });
      return;
    }
    if (f.op === 'read' && op !== 'read') this.writes++;
    f.op = stronger(f.op, op);
    f.add += add; f.del += del; f.count++;
    f.firstTs = Math.min(f.firstTs, ts); f.lastTs = Math.max(f.lastTs, ts);
    if (f.itemIds.at(-1) !== itemId) { f.itemIds.push(itemId); if (f.itemIds.length > 40) f.itemIds.splice(20, 1); }
  }
}

const STRENGTH: Record<FileTouch['op'], number> = { read: 0, shell: 1, edit: 2, write: 3, create: 4, delete: 5 };
export const stronger = (a: FileTouch['op'], b: FileTouch['op']): FileTouch['op'] => (STRENGTH[b] > STRENGTH[a] ? b : a);

/* ------------------------------------------------------ image names in text */

const EXT = '(?:png|jpe?g|gif|webp|avif|bmp|svg)';
const ENDING = new RegExp(`\\.${EXT}(?![A-Za-z0-9])`, 'gi');
const QUOTED = new RegExp(`(["'])([^"'\\n\\\\$\`*?{}]{1,300}?\\.${EXT})\\1`, 'gi');
const NAME_MAX = 400, LOOK_MAX = 3000;
const space = (c: string): boolean => /\s/.test(c);
const BEFORE = new Set('"\'`=([<>|,;:'), AFTER = new Set('"\'`)]<>|,;:'), NEVER = new Set('){}*?$\\%]'); // around a name; and what is neither in one nor before one

/**
 * Words in a command or its output that could be the path of an image on this machine. The text is not trusted: endings are found first,
 * and from each the word is read backwards, so the work grows with the length of the text and not with its square.
 */
export function imageNames(text: string, max: number): string[] {
  const out = new Set<string>();
  const take = (raw: string, before: string): void => {
    const w = raw.trim();
    if (out.size >= max || !w || w.length > NAME_MAX) return;
    if (w.includes('://') || w.startsWith('//') || /^(?:https?|data|file):/i.test(w)) return;
    if (/:\/\/[^\s"'`]*$/.test(before)) return; // the tail of a url
    if (/(?:^|[\s"'`(=])data:[^\s"'`]*$/.test(before)) return; // the tail of a data uri
    if (before.endsWith('"') && w.startsWith('/') && /\$[\w{}]*"$/.test(before)) return; // "$OUT"/x.png
    if (/%[0-9]*[ds]|\$\{|[{}*?]/.test(w)) return;
    const name = w.split('/').pop()!;
    if (name.startsWith('.') || /^[+\\]/.test(name)) return;
    if (/(?:^|\/)(?:node_modules|\.git|image-cache)\//.test(w)) return;
    if (/\/claude-\d+\/.*\/images\/\d+\.\w+$/.test(w)) return; // a pasted image, shown with the prompt
    out.add(w);
  };
  let looked = 0;
  for (const m of text.matchAll(ENDING)) {
    if (out.size >= max || ++looked > LOOK_MAX) break;
    const end = m.index + m[0].length, next = text[end];
    if (next !== undefined && !space(next) && !AFTER.has(next) && !(next === '.' && (end + 1 >= text.length || space(text[end + 1]!)))) continue;
    let i = m.index;
    const floor = Math.max(0, i - NAME_MAX);
    let stop: string | undefined;
    while (i > floor) {
      const c = text[i - 1]!;
      if (BEFORE.has(c) || NEVER.has(c) || space(c)) { stop = c; break; }
      i--;
    }
    if (i === m.index || (stop === undefined ? i > 0 : NEVER.has(stop))) continue; // an extension alone, a word too long, or the end of a pattern
    take(text.slice(i, end), text.slice(Math.max(0, i - 300), i));
  }
  if (!looked) return [];
  looked = 0;
  for (const m of text.matchAll(QUOTED)) { if (out.size >= max || ++looked > LOOK_MAX) break; if (/\s/.test(m[2]!)) take(m[2]!, text.slice(Math.max(0, m.index - 300), m.index)); }
  return [...out];
}

const FOLDER = /(?:^|[\s;&|(])(cd|pushd|mkdir(?:\s+-\w+)*|--?out(?:put)?(?:[-_]?(?:dir|folder|path))?[=\s]|--dir[=\s]|-o)\s*(?:"([^"\n$`\\]{1,400})"|'([^'\n]{1,400})'|((?:~|\.{0,2})?\/?[\w@%+.,/-]{1,400}))/g;
const COMMAND_MAX = 32 << 10;

function namedIn(command: string): { name: string; went: boolean }[] {
  const out: { name: string; went: boolean }[] = [];
  for (const m of command.slice(0, COMMAND_MAX).matchAll(FOLDER)) {
    const name = m[2] ?? m[3] ?? m[4]!;
    if (!name || name === '-' || name === '.' || name === '/' || isImagePath(name) || /\.\w{1,4}$/.test(name)) continue;
    const went = m[1] === 'cd' || m[1] === 'pushd', known = out.find(x => x.name === name);
    if (known) { known.went &&= went; continue; }
    out.push({ name, went });
    if (out.length >= 8) break;
  }
  return out;
}

/** Folders a command names by going there, making them or writing to them. What comes after a `cd` may be meant from there. */
export function foldersOf(command: string, cwd: string | undefined, home = os.homedir()): NamedFolder[] {
  const out = new Map<string, NamedFolder>();
  let here = cwd;
  for (const { name, went } of namedIn(command)) {
    for (const from of here === cwd ? [cwd] : [cwd, here]) {
      const dir = resolvePath(name, from, home);
      if (!path.isAbsolute(dir) || dir.length > 1000) continue;
      const known = out.get(dir);
      if (known) known.went &&= went; else out.set(dir, { dir: own(dir.length > 1 ? dir.replace(/\/+$/, '') : dir), went });
    }
    if (went) here = resolvePath(name, here, home);
  }
  return [...out.values()].slice(0, 12);
}

/* ------------------------------------------------------------- all sources */

export interface Source {
  key: string; // '' for the main thread, else the agent id
  ref: SourceRef;
  facts: Facts;
  info?: SourceInfo;
  caughtUp: boolean;
  read?: true; // to its end, once at least
  /** Bytes of its files when it was read to the end and let go; a growing file is opened again. */
  parked?: string;
  updatedAt: number; // wall clock of the last change
  mtimeMs: number;
  wroteAt: number; // the file itself; `mtimeMs` also says what is to be read next
  size: number;
  sig?: string; // of its files when it was found
  peeked?: true; // how it ended was looked up
  unsub?: Unsub;
  /** 'old': ended long ago and not read; what it did is in the journal and the summary of its run. */
  state: 'waiting' | 'open' | 'parked' | 'old';
}

const CATCH_UP = 4; // transcripts read at a time
const PARK_MS = 90_000;
/* A session that has gone on for weeks has thousands of agents, and gigabytes of what they did. Those that moved last are read. */
export const EAGER = { agents: 200, bytes: 1 << 30, freshMs: 30 * MINUTE };
const RECENT_MS = 6 * 60 * MINUTE, SLOW = 40, ROUND = 5; // an older one is looked at in turn: at least so many at a time, and all of them in so many looks

/** Every transcript of one session, read once for both feeds. */
export class Sources {
  readonly list = new Map<string, Source>();
  files: SessionFiles | undefined;
  proc: LiveProc | undefined;
  rev = 0;
  private readonly d: TranscriptDeps;
  readonly sid: string;
  private readonly listeners = new Set<() => void>();
  private held = 0; // answers being put together
  private unsubs: Unsub[] = [];
  private timer: NodeJS.Timeout | undefined;
  private lastUse = Date.now();
  private started = false;
  private closed = false;
  private reading = 0;
  private refreshing: Promise<void> | undefined;
  private refreshAgain = false;
  private waiters: (() => void)[] = [];

  constructor(d: TranscriptDeps, sid: string) { this.d = d; this.sid = sid; }

  get live(): boolean { return this.proc !== undefined; }
  /** When the process took the session up. It may have been started long before that: Claude's daemon keeps spare ones. */
  get since(): Ms | undefined { return sinceOf(this.proc); }
  get users(): number { return this.listeners.size + this.held; }
  get idleFor(): number { return this.users ? 0 : Date.now() - this.lastUse; }
  get ready(): boolean { if (!this.files || this.refreshing) return false; for (const s of this.list.values()) if (!s.caughtUp) return false; return true; }

  start(): void {
    this.lastUse = Date.now();
    if (this.started) return;
    this.started = true;
    this.proc = this.d.live.get(this.sid);
    this.unsubs.push(this.d.live.onChange(this.sid, p => { this.proc = p; this.changed(); }));
    this.unsubs.push(this.d.paths.onChange(this.sid, () => void this.refresh()));
    this.timer = setInterval(() => void this.look(), 2000);
    this.timer.unref();
    void this.d.live.fresh(this.sid).then(p => { if (!this.closed) { this.proc = p; this.changed(); } }, () => {});
    void this.refresh();
  }

  watch(cb: () => void): Unsub {
    this.start();
    const call = (): void => cb();
    this.listeners.add(call);
    return () => { this.listeners.delete(call); this.lastUse = Date.now(); trim(this.d); };
  }

  /** Someone waits for an answer that is made of these. They are not given up meanwhile. */
  hold(): Unsub {
    this.start();
    this.held++;
    let on = true;
    return () => { if (!on) return; on = false; this.held--; this.lastUse = Date.now(); trim(this.d); };
  }

  /** Everything that is on disk now was read, or the time is up. */
  async settled(ms: number): Promise<boolean> {
    this.start();
    if (this.ready) return true;
    let t: NodeJS.Timeout | undefined;
    const late = new Promise<void>(r => { t = setTimeout(r, ms); });
    const done = new Promise<void>(r => { this.waiters.push(r); });
    await Promise.race([done, late]);
    clearTimeout(t);
    return this.ready;
  }

  stop(): void {
    this.closed = true;
    clearInterval(this.timer); clearTimeout(this.hush);
    for (const u of this.unsubs) u();
    for (const s of this.list.values()) s.unsub?.();
    this.list.clear(); this.listeners.clear();
    for (const w of this.waiters.splice(0)) w();
  }

  private changed(): void {
    this.rev++;
    for (const cb of [...this.listeners]) cb();
    if (this.ready) for (const w of this.waiters.splice(0)) w();
  }

  refresh(): Promise<void> {
    if (this.refreshing) { this.refreshAgain = true; return this.refreshing; }
    return this.refreshing = (async () => {
      do {
        this.refreshAgain = false;
        const f = await this.d.paths.session(this.sid);
        if (this.closed) return;
        const before = this.files;
        this.files = f;
        if (f.main.length) this.ensure('', { sid: this.sid });
        await Promise.all([...f.agents.values()].map(async a => {
          const known = this.list.get(a.id);
          if (known && (known.state === 'old' || known.state === 'parked') && before?.agents.get(a.id)?.files.join() !== a.files.join()) { known.state = 'waiting'; known.mtimeMs = known.wroteAt = Date.now(); } // it goes on in another file
          if (!a.files.length || known) return;
          const s = this.ensure(a.id, { sid: this.sid, agentId: a.id });
          Object.assign(s, await newest(a.files));
        }));
        this.choose();
        for (const [k, s] of this.list) if (k && !f.agents.has(k)) { s.unsub?.(); this.list.delete(k); }
      } while (this.refreshAgain && !this.closed);
    })().catch((e: unknown) => { this.d.log.warn('a session folder could not be read', e); }).finally(() => { this.refreshing = undefined; this.next(); this.changed(); });
  }

  private ensure(key: string, ref: SourceRef): Source {
    let s = this.list.get(key);
    if (!s) this.list.set(key, s = { key, ref, facts: new Facts(ref), caughtUp: false, updatedAt: Date.now(), mtimeMs: key ? 0 : Infinity, wroteAt: 0, size: 0, state: 'waiting' });
    return s;
  }

  /** What is worth reading of what has not been read: what moved last, as far as that goes. */
  private choose(): void {
    const now = Date.now(), news: Source[] = [];
    let n = 0, bytes = 0;
    for (const s of this.list.values()) if (s.key) { if (s.state === 'waiting') news.push(s); else if (s.state !== 'old') { n++; bytes += s.size; } }
    for (const s of news.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      if (now - s.mtimeMs < EAGER.freshMs || (n < EAGER.agents && bytes + s.size <= EAGER.bytes)) { n++; bytes += s.size; } else { s.state = 'old'; s.caughtUp = true; }
    }
  }

  /** Something says that it runs, or was written to: it is read after all. */
  wake(s: Source): void { if (!this.closed && s.state === 'old') { s.state = 'waiting'; s.mtimeMs = Date.now(); this.next(); } }

  /** A session with hundreds of agents lists them first, from their small files, and reads what they did after that. */
  private hush: NodeJS.Timeout | undefined;
  private hushed = false;
  private next(): void {
    if (this.closed) return;
    if (!this.hushed && this.list.size > 60) { this.hushed = true; this.hush = setTimeout(() => { this.hush = undefined; this.next(); }, 800); this.hush.unref(); }
    while (this.reading < CATCH_UP) {
      let best: Source | undefined;
      for (const s of this.list.values()) if (s.state === 'waiting' && !(this.hush && s.key) && (!best || s.mtimeMs > best.mtimeMs)) best = s; // the main thread first, then what moved last
      if (!best) return;
      this.open(best);
    }
  }

  private open(s: Source): void {
    s.state = 'open'; s.caughtUp = false;
    this.reading++;
    let counted = true;
    const release = (): void => { if (counted) { counted = false; this.reading--; this.next(); } };
    let off: Unsub | undefined, gone = false;
    // Read again after a pause, what was known stays until all of it was read.
    let fresh = new Facts(s.ref), shown = s.info === undefined;
    if (shown) s.facts = fresh;
    off = this.d.onItems(s.ref, (items, info, o) => {
      if (gone || this.closed) return;
      if (o.reset) { fresh = new Facts(s.ref); shown = false; }
      fresh.add(items, this.d.display, { home: this.d.config.home, cwd: info.cwd, lastTs: info.lastTs });
      shown ||= o.caughtUp;
      if (shown) { s.facts = fresh; s.info = { ...info, models: [...info.models] }; }
      s.updatedAt = Date.now();
      const first = o.caughtUp && !s.caughtUp;
      if (o.caughtUp) s.caughtUp = s.read = true;
      if (first) {
        release();
        if (!this.live && off) void this.park(s);
      }
      this.changed();
    });
    s.unsub = () => { gone = true; off?.(); s.unsub = undefined; release(); };
    if (s.caughtUp && !this.live) void this.park(s);
  }

  private async park(s: Source): Promise<void> {
    if (!s.unsub || s.state !== 'open') return;
    const sig = await this.signature(s);
    if (!s.unsub || s.state !== 'open') return;
    s.unsub();
    s.state = 'parked'; s.parked = sig; s.mtimeMs = Math.max(s.mtimeMs === Infinity ? 0 : s.mtimeMs, s.info?.lastTs ?? 0);
  }

  private pathsOf(s: Source): string[] { return s.key === '' ? this.files?.main ?? [] : this.files?.agents.get(s.key)?.files ?? []; }
  private async signature(s: Source): Promise<string> {
    const st = await Promise.all(this.pathsOf(s).map(p => fsp.stat(p).then(x => `${x.ino}:${x.size}`, () => '-')));
    return st.join();
  }

  private ticks = 0;
  private turn = 0; // of the old ones
  private async look(): Promise<void> {
    if (this.closed) return;
    this.ticks++;
    const now = Date.now();
    if (this.idleFor > KEEP_MS) { this.stop(); pools.get(this.d.paths)?.delete(this.sid); return; } // nobody looked for a while
    // A finished agent's file rarely grows again, but it can: agents are resumed. The main thread and quiet open files cost nothing here.
    const every = this.live ? 2 : 5;
    if (this.ticks % every !== 0) return;
    const still: Source[] = [], slow: Source[] = [];
    for (const s of [...this.list.values()]) {
      if (s.state === 'open' && s.caughtUp && s.key !== '' && (!this.live || (s.info?.end !== undefined && now - s.updatedAt > PARK_MS))) await this.park(s);
      else if (s.state === 'parked' || s.state === 'old') (now - s.mtimeMs < RECENT_MS || !s.key ? still : slow).push(s);
      if (this.closed) return;
    }
    if (this.turn >= slow.length) this.turn = 0;
    still.push(...slow.slice(this.turn, this.turn += Math.max(SLOW, Math.ceil(slow.length / ROUND))));
    for (let i = 0; i < still.length && !this.closed; i += 16) {
      await Promise.all(still.slice(i, i + 16).map(async s => {
        const sig = await this.signature(s);
        if ((s.state === 'parked' && s.parked !== sig) || (s.state === 'old' && s.sig !== sig)) { s.state = 'waiting'; s.mtimeMs = s.wroteAt = now; }
      }));
    }
    if (!this.closed) this.next();
  }
}

export const sinceOf = (p: Pick<LiveProc, 'procStart' | 'startedAt'> | undefined): Ms | undefined => Math.max(p?.procStart ?? 0, p?.startedAt ?? 0) || undefined;

async function newest(files: string[]): Promise<Pick<Source, 'mtimeMs' | 'wroteAt' | 'size' | 'sig'>> {
  let mtimeMs = 0, size = 0;
  const sig: string[] = [];
  for (const f of files) { try { const st = await fsp.stat(f); mtimeMs = Math.max(mtimeMs, st.mtimeMs); size += st.size; sig.push(`${st.ino}:${st.size}`); } catch { sig.push('-'); } }
  return { mtimeMs, wroteAt: mtimeMs, size, sig: sig.join() };
}

/* Both feeds are given the same record layer, so one set of sources serves them. */
const pools = new WeakMap<object, Map<string, Sources>>();
const KEEP_MS = 10 * 60_000, KEEP_MAX = 6;
export function sourcesFor(d: TranscriptDeps, sid: string): Sources {
  let pool = pools.get(d.paths);
  if (!pool) pools.set(d.paths, pool = new Map());
  let s = pool.get(sid);
  if (!s) { pool.set(sid, s = new Sources(d, sid)); s.start(); trim(d, s); }
  s.start();
  return s;
}
/** Those that nobody uses go, the longest unused first. Never one that is still being read: whoever asked for it would get half of it. */
function trim(d: Pick<TranscriptDeps, 'paths'>, keep?: Sources): void {
  const pool = pools.get(d.paths);
  if (!pool) return;
  for (const x of [...pool.values()].filter(y => y !== keep && !y.users && y.ready).sort((a, b) => b.idleFor - a.idleFor)) if (x.idleFor > KEEP_MS || pool.size > KEEP_MAX) { x.stop(); pool.delete(x.sid); }
}
export function stopSources(d: Pick<TranscriptDeps, 'paths'>): void {
  const pool = pools.get(d.paths);
  if (!pool) return;
  for (const s of pool.values()) s.stop();
  pool.clear();
}

/* ------------------------------------------------------------ the deck's own */

const COPY = /^[0-9a-f]{32}\.\w{1,5}$/, THUMB = /^[0-9a-f]{64}\.webp$/;
const DECK = new Set(['versions', 'media', 'cache', 'uploads', 'releases', 'repo', 'ptyd', 'logs']);
/** Names the deck gives to its copies and thumbnails. */
const ownName = (p: string): boolean => { const n = path.basename(p); return (COPY.test(n) && path.basename(path.dirname(p)) === 'versions') || THUMB.test(n); };

/**
 * What a deck keeps is made of images it has already shown. Looked at as new ones, its copies would be copied again, and those again.
 * This refuses everything below this server's data folder, and what another deck keeps in its own.
 */
export class Fence {
  private readonly dataDir: string;
  private root: { at: number; path: Promise<string> } | undefined;
  private readonly known = new Map<string, { at: number; answer: Promise<boolean> }>();
  constructor(dataDir: string) { this.dataDir = path.resolve(dataDir); }

  /** Is this folder, or one above it, the deck's? */
  async folder(dir: string): Promise<boolean> {
    const now = Date.now(), hit = this.known.get(dir);
    if (hit && now - hit.at < 30_000) return hit.answer;
    if (this.known.size > 8000) this.known.clear();
    const answer = this.ask(dir);
    this.known.set(dir, { at: now, answer });
    return answer;
  }
  async file(p: string): Promise<boolean> {
    if (ownName(p)) return true;
    if (await this.folder(path.dirname(p))) return true;
    const real = await fsp.realpath(p).catch(() => p); // a link to one
    return real !== p && (ownName(real) || this.folder(path.dirname(real)));
  }
  private async ask(dir: string): Promise<boolean> {
    if (!this.root || Date.now() - this.root.at > 30_000) this.root = { at: Date.now(), path: fsp.realpath(this.dataDir).catch(() => this.dataDir) };
    const root = await this.root.path, real = await fsp.realpath(dir).catch(() => dir);
    if (inside(root, real) || inside(this.dataDir, dir)) return true;
    const up = path.dirname(real);
    if (up === real) return false;
    if (DECK.has(path.basename(real)) && await isDeckData(up)) return true;
    return this.folder(up);
  }
}
/** Does this folder hold what a deck keeps? Told by its own indexes. */
async function isDeckData(dir: string): Promise<boolean> {
  const head = async (name: string): Promise<Record<string, unknown>> => {
    const fh = await fsp.open(path.join(dir, name), C.O_RDONLY | C.O_NONBLOCK);
    try {
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
      return JSON.parse(buffer.toString('utf8', 0, bytesRead).split('\n')[0]!) as Record<string, unknown>;
    } finally { await fh.close(); }
  };
  const [v, m] = await Promise.all([head(path.join('versions', 'index.jsonl')).catch(() => null), head(path.join('media', 'index.jsonl')).catch(() => null)]);
  return (typeof v?.name === 'string' && COPY.test(v.name)) || (!!m && /^(?:block|file|upload)$/.test(String(m.k)) && typeof m.name === 'string');
}

/* ---------------------------------------------------------------- versions */

export interface Kept { name: string; path: string; mtimeMs: number; size: number; link?: boolean /* stands in for a copy: leads to the file, which is still that version */ }
const MAX_COPY = 30 << 20, LINKS_MAX = 5000;

/**
 * Copies of images as they were, so that the one you are looking at does not change when it is written again. A copy's name comes from the
 * path, the time and the size, so an image has one id for good. When room is needed, a copy of a file that did not change since makes way
 * for a link to that file, under the same name.
 */
export class VersionStore {
  rev = 0; // a copy came or went
  /** What someone may be looking at is the last to go. */
  inUse: (name: string) => boolean = () => false;
  private readonly dir: string;
  private room: () => number; // asked each time: it is a setting
  private get cap(): number { return Math.max(0, this.room()); }
  private readonly refuses: (p: string) => Promise<boolean>;
  private readonly kept = new Map<string, Kept>(); // oldest first
  private readonly byPath = new Map<string, Kept[]>();
  private total = 0;
  private links = 0;
  private loading: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(dir: string, cap: number | (() => number) = 1 << 30, refuses: (p: string) => Promise<boolean> = async () => false) { this.dir = dir; this.room = typeof cap === 'function' ? cap : () => cap; this.refuses = refuses; }
  /** The files were cleared from outside: read again what is there. */
  forgetAll(): void { this.loading = undefined; this.kept.clear(); this.byPath.clear(); this.total = 0; this.links = 0; this.rev++; }

  private get index(): string { return path.join(this.dir, 'index.jsonl'); }
  load(): Promise<void> {
    return this.loading ??= (async () => {
      let lines = 0;
      const text = await fsp.readFile(this.index, 'utf8').catch(() => '');
      const here = canon(await fsp.realpath(this.dir).catch(() => this.dir));
      for (const line of text.split('\n')) {
        if (!line) continue;
        lines++;
        try {
          const k = JSON.parse(line) as Kept;
          if (typeof k.name === 'string' && COPY.test(k.name) && typeof k.path === 'string' && path.isAbsolute(k.path) && Number.isFinite(k.size) && Number.isFinite(k.mtimeMs)) this.note({ name: k.name, path: k.path, mtimeMs: k.mtimeMs, size: k.size, ...(k.link === true ? { link: true } : {}) });
        } catch { /* a torn line */ }
      }
      const there = await this.names();
      for (const k of [...this.kept.values()]) if (there.get(k.name) !== (k.link ? 'link' : 'copy')) this.forget(k);
      // Copies of copies, from before they were refused.
      const before = this.kept.size;
      for (const k of [...this.kept.values()]) if (ownName(k.path) || inside(here, canon(k.path)) || inside(canon(this.dir), canon(k.path))) { this.forget(k); await fsp.rm(this.file(k), { force: true }).catch(() => {}); }
      if (this.kept.size < before || lines > this.kept.size * 2 + 100) await this.rewrite().catch(() => {});
    })();
  }
  private async names(): Promise<Map<string, 'copy' | 'link'>> {
    const list = await fsp.readdir(this.dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
    return new Map(list.filter(e => e.isFile() || e.isSymbolicLink()).map(e => [e.name, e.isFile() ? 'copy' : 'link'] as const));
  }
  private note(k: Kept): void {
    const old = this.kept.get(k.name);
    if (old) this.forget(old);
    this.rev++;
    this.kept.set(k.name, k);
    if (k.link) this.links++; else this.total += k.size;
    const l = this.byPath.get(k.path);
    if (l) l.push(k); else this.byPath.set(k.path, [k]);
  }
  private forget(k: Kept): void {
    if (!this.kept.delete(k.name)) return;
    this.rev++;
    if (k.link) this.links--; else this.total -= k.size;
    const l = (this.byPath.get(k.path) ?? []).filter(x => x.name !== k.name);
    if (l.length) this.byPath.set(k.path, l); else this.byPath.delete(k.path);
  }
  private async rewrite(): Promise<void> {
    const tmp = `${this.index}.${randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, [...this.kept.values()].map(k => `${JSON.stringify(k)}\n`).join(''), { mode: 0o600 });
    await fsp.rename(tmp, this.index);
  }
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const p = this.queue.then(work);
    this.queue = p.catch(() => {});
    return p;
  }
  file(k: Pick<Kept, 'name'>): string { return path.join(this.dir, k.name); }
  get bytes(): number { return this.total; }
  /** Kept versions of a path, oldest first. */
  of(p: string): Kept[] { return (this.byPath.get(p) ?? []).filter(k => !k.link); }
  get(name: string): Kept | undefined { return this.kept.get(name); }
  find(p: string, mtimeMs: number, size: number): Kept | undefined { return this.kept.get(nameOf(p, mtimeMs, size)); }
  /** The room may have shrunk. */
  trim(): Promise<void> { return this.inTurn(async () => { await this.load(); await this.shrink(); }); }
  setCap(bytes: number | (() => number)): Promise<void> { this.room = typeof bytes === 'function' ? bytes : () => bytes; return this.inTurn(async () => { await this.load(); await this.shrink(); }); }

  /** Copies the file if it is still what was seen. Undefined when it is not, or too big. */
  keep(p: string, mtimeMs: number, size: number): Promise<Kept | undefined> {
    return this.inTurn(async () => {
      await this.load();
      const known = this.find(p, mtimeMs, size);
      if (known) return known;
      if (size <= 0 || size > Math.min(MAX_COPY, this.cap) || await this.refused(p)) return undefined;
      const k: Kept = { name: nameOf(p, mtimeMs, size), path: p, mtimeMs, size };
      const tmp = path.join(this.dir, `${randomBytes(6).toString('hex')}.tmp`);
      try {
        await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
        await fsp.copyFile(p, tmp, C.COPYFILE_EXCL | C.COPYFILE_FICLONE);
        const [st, now] = await Promise.all([fsp.stat(tmp), fsp.stat(p)]);
        if (st.size !== size || now.mtimeMs !== mtimeMs || now.size !== size) throw new Error('it changed');
        await fsp.chmod(tmp, 0o600);
        await fsp.rename(tmp, this.file(k));
        await fsp.appendFile(this.index, `${JSON.stringify(k)}\n`, { mode: 0o600 });
      } catch { await fsp.rm(tmp, { force: true }).catch(() => {}); return undefined; }
      this.note(k);
      await this.shrink(k);
      return k;
    });
  }
  /** Something to find under that name as long as the file does not change. Costs no room. */
  stand(p: string, mtimeMs: number, size: number): Promise<Kept | undefined> {
    return this.inTurn(async () => {
      await this.load();
      return this.find(p, mtimeMs, size) ?? (await this.refused(p) ? undefined : this.link({ name: nameOf(p, mtimeMs, size), path: p, mtimeMs, size }));
    });
  }
  /** The file is not that version any more. */
  drop(name: string): Promise<void> {
    return this.inTurn(async () => { const k = this.kept.get(name); if (k) { this.forget(k); await fsp.rm(this.file(k), { force: true }).catch(() => {}); } });
  }
  /** Notices copies that were cleared away. */
  look(): Promise<void> {
    return this.inTurn(async () => {
      await this.load();
      const there = await this.names(), before = this.kept.size;
      for (const k of [...this.kept.values()]) if (!there.has(k.name)) this.forget(k);
      if (this.kept.size < before) await this.rewrite().catch(() => {});
    });
  }

  private async refused(p: string): Promise<boolean> {
    if (ownName(p)) return true;
    const [real, here] = await Promise.all([fsp.realpath(p).catch(() => p), fsp.realpath(this.dir).catch(() => this.dir)]);
    return inside(canon(this.dir), canon(p)) || inside(canon(here), canon(real)) || this.refuses(p);
  }
  private async link(k: Kept): Promise<Kept | undefined> {
    const tmp = path.join(this.dir, `${randomBytes(6).toString('hex')}.tmp`);
    try {
      const st = await fsp.stat(k.path);
      if (st.mtimeMs !== k.mtimeMs || st.size !== k.size) return undefined;
      await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await fsp.symlink(k.path, tmp);
      await fsp.rename(tmp, this.file(k));
      const l: Kept = { ...k, link: true };
      await fsp.appendFile(this.index, `${JSON.stringify(l)}\n`, { mode: 0o600 });
      this.note(l);
      return l;
    } catch { await fsp.rm(tmp, { force: true }).catch(() => {}); return undefined; }
  }
  /** Oldest first: what nobody looks at, then what the file itself can still show, then the rest. */
  private async shrink(last?: Kept): Promise<void> {
    if (this.total > this.cap) {
      const target = this.cap * 0.95, all = [...this.kept.values()].filter(k => !k.link && k !== last);
      for (const pass of ['unused', 'unchanged', 'any'] as const) for (const k of all) {
        if (this.total <= target) break;
        if (this.kept.get(k.name) !== k || (pass === 'unused' && this.inUse(k.name))) continue;
        if (await this.link(k) || pass === 'unchanged') continue;
        this.forget(k);
        await fsp.rm(this.file(k), { force: true }).catch(() => {});
      }
    }
    if (this.links > LINKS_MAX) for (const k of [...this.kept.values()]) {
      if (this.links <= LINKS_MAX * 0.9) break;
      if (!k.link || this.inUse(k.name)) continue;
      this.forget(k);
      await fsp.rm(this.file(k), { force: true }).catch(() => {});
    }
  }
}
const nameOf = (p: string, mtimeMs: number, size: number): string => {
  const ext = path.extname(p).toLowerCase();
  return createHash('sha256').update(`${p}\0${mtimeMs}\0${size}`).digest('hex').slice(0, 32) + (/^\.\w{1,5}$/.test(ext) ? ext : '.img');
};

/* ----------------------------------------------------------------- the disk */

interface Look { path: string; size: number; mtimeMs: number; mime: string }
const MIN_AGE = 500; // an image has held still this long before it is shown

/** An image file worth showing, or null. Never opens anything but a regular file. */
export async function lookAt(p: string): Promise<Look | null> {
  try {
    const st = await fsp.stat(p);
    if (!st.isFile() || st.size < 1 || st.size > MAX_COPY) return null;
    const fh = await fsp.open(p, C.O_RDONLY | C.O_NONBLOCK);
    try {
      if (!(await fh.stat()).isFile()) return null;
      const b = Buffer.allocUnsafe(Math.min(4096, st.size));
      const { bytesRead } = await fh.read(b, 0, b.length, 0);
      const head = b.subarray(0, bytesRead);
      const mime = sniffImage(head) ?? (/\.svg$/i.test(p) && /<svg[\s>]/i.test(head.toString('utf8')) ? 'image/svg+xml' : null);
      return mime ? { path: p, size: st.size, mtimeMs: st.mtimeMs, mime } : null;
    } finally { await fh.close(); }
  } catch { return null; }
}

/** A folder whose images may be shown as seen: not home or anything above it, nothing that tools fill on their own. */
export function sweepable(dir: string, home: string, claudeDir: string): boolean {
  if (!path.isAbsolute(dir)) return false;
  const p = samePath(path.normalize(dir)).replace(/\/+$/, ''), h = samePath(home);
  if (p === '' || p === h || h.startsWith(`${p}/`)) return false;
  if (p.split('/').length < 3) return false; // "/tmp", "/usr"
  if (path.dirname(p) === h && /^(?:Desktop|Downloads|Documents|Pictures|Movies|Music|Videos|Public)$/.test(path.basename(p))) return false; // the person's own
  if (/\/claude-\d+\/.*\/images$|\/image-cache(?:\/|$)/.test(p)) return false; // pasted images
  if (/(?:^|\/)(?:node_modules|\.git|\.venv|venv|site-packages|__pycache__|DerivedData|\.cache|Caches)(?:\/|$)/.test(p)) return false;
  if (p.startsWith(`${h}/Library`) || /^\/(?:usr|bin|sbin|etc|System|Library|Applications|proc|sys|dev|opt)(?:\/|$)/.test(p)) return false;
  const c = samePath(claudeDir);
  if ((p === c || p.startsWith(`${c}/`)) && !new RegExp(`^${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/jobs/[0-9a-f]+/tmp(?:/|$)`).test(p)) return false;
  return true;
}

async function each<T>(list: readonly T[], width: number, work: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(width, list.length) }, async () => { while (i < list.length) await work(list[i++]!); }));
}

/**
 * What in a folder counts as the session's: anything new; only what was written while one of its calls ran; or only while one ran that
 * had gone there.
 */
export type Which = 'all' | 'calls' | 'there';
const WIDTH: Record<Which, number> = { there: 0, calls: 1, all: 2 };
export interface Place { dir: string; depth: number; which: Which; at: Ms /* when something last said to look there; 0: nothing in particular */ }
export interface Sighting { path: string; mtimeMs: number; size: number; which: Which }

interface Img { mtimeMs: number; checked: number; looked: number /* the time it had when it was dealt with */ }
interface Folder extends Place { turn: number; visited: number; mtimeMs: number; readAt: number; checked: number; closed: boolean; images: Map<string, Img>; subs: string[] }

const SKIP = new Set(['node_modules', '.git', 'dist', '.venv', 'venv', '__pycache__', '_deps', '.next', '.cache', 'target']);
const FOLDER_MAX = 20_000, IMAGES_MAX = 60_000, ENTRIES_MAX = 20_000;
/** Something that changed lately is likely to change again. */
const pause = (age: number): number => (age < 10 * MINUTE ? 0 : age < 60 * MINUTE ? 10_000 : age < 1440 * MINUTE ? 45_000 : 240_000);

/**
 * Images below some folders. A folder is read again when it changed, and its images are looked at by age, so that a big tree in which
 * nothing happens costs next to nothing. Every folder and every image gets its turn: what does not fit into one look is first in the next.
 */
export class Folders {
  private readonly all = new Map<string, Folder>();
  private readonly refuses: (dir: string) => Promise<boolean>;
  private turn = 0;
  private images = 0;
  /** Folders read and files asked about so far, for tests. */
  readonly counts = { read: 0, stats: 0 };
  constructor(refuses: (dir: string) => Promise<boolean> = async () => false) { this.refuses = refuses; }

  /** `onImage` says whether that version of the image was dealt with; if not, it is offered again later. */
  async look(places: readonly Place[], o: { now?: number; ms?: number; from: Ms; to: Ms; onImage: (s: Sighting) => Promise<boolean> }): Promise<{ more: boolean; young: boolean }> {
    const start = Date.now(), now = o.now ?? start, ms = o.ms ?? 1500, turn = ++this.turn;
    let until = start + ms;
    const over = (): boolean => Date.now() > until;
    const reach: Folder[] = [], todo: Folder[] = [];
    const put = (p: Place): void => {
      const key = canon(p.dir);
      let f = this.all.get(key);
      if (!f) {
        if (this.all.size >= FOLDER_MAX) return;
        this.all.set(key, f = { ...p, turn: 0, visited: 0, mtimeMs: 0, readAt: 0, checked: 0, closed: false, images: new Map(), subs: [] });
      }
      if (f.turn !== turn) { f.turn = turn; f.depth = p.depth; f.which = p.which; f.at = p.at; reach.push(f); todo.push(f); return; }
      if (p.depth <= f.depth && WIDTH[p.which] <= WIDTH[f.which] && p.at <= f.at) return;
      f.depth = Math.max(f.depth, p.depth); f.at = Math.max(f.at, p.at);
      if (WIDTH[p.which] > WIDTH[f.which]) f.which = p.which;
      todo.push(f);
    };
    for (const p of places) put(p);
    let more = false, left = 4000;
    for (;;) {
      for (let f = todo.pop(); f; f = todo.pop()) if (f.depth > 0 && !f.closed) for (const s of f.subs) put({ dir: path.join(f.dir, s), depth: f.depth - 1, which: f.which, at: f.at });
      const due = reach.filter(f => !f.closed && f.visited !== turn && (f.checked === 0 || f.at > f.checked || now - f.checked >= (f.mtimeMs ? pause(now - f.mtimeMs) : 15_000)));
      if (!due.length) break;
      if (left <= 0 || over()) { more = due.some(f => f.checked === 0 || f.at > f.checked); break; }
      // Named since the last look, then new ones, the latest first, then whichever waited longest.
      due.sort((a, b) => rank(a) - rank(b) || (a.checked === 0 ? b.at - a.at || b.depth - a.depth : a.checked - b.checked));
      const batch = due.slice(0, Math.min(left, 200));
      left -= batch.length;
      await each(batch, 12, async f => { f.visited = turn; await this.read(f); });
      todo.push(...batch);
    }

    until = Math.max(until, Date.now() + ms / 2); // however long the folders took
    const list: { f: Folder; name: string; i: Img }[] = [];
    for (const f of reach) if (!f.closed) for (const [name, i] of f.images) if (i.checked === 0 || f.at > i.checked || now - i.checked >= pause(now - i.mtimeMs)) list.push({ f, name, i });
    list.sort((a, b) => rankOf(a.i, a.f) - rankOf(b.i, b.f) || (a.i.checked === 0 ? b.f.at - a.f.at : a.i.checked - b.i.checked));
    let young = false, done = 0;
    await each(list.slice(0, 4000), 16, async ({ f, name, i }) => {
      if (over()) return;
      done++;
      const p = path.join(f.dir, name), st = await fsp.stat(p).catch(() => null);
      this.counts.stats++;
      if (!st) { if (f.images.delete(name)) this.images--; return; }
      i.checked = Date.now();
      i.mtimeMs = st.mtimeMs;
      if (st.mtimeMs === i.looked || !st.isFile()) return;
      if (st.mtimeMs < o.from || st.mtimeMs > o.to) return;
      const age = i.checked - st.mtimeMs;
      if (age < MIN_AGE && age > -MINUTE) { young = true; return; } // still being written, perhaps
      if (await o.onImage({ path: p, mtimeMs: st.mtimeMs, size: st.size, which: f.which })) i.looked = st.mtimeMs;
    });
    if (done < list.length && list.some(x => x.i.checked === 0 || x.f.at > x.i.checked)) more = true;
    if (this.all.size > reach.length * 2 + 500) for (const [k, f] of this.all) if (f.turn !== turn) { this.images -= f.images.size; this.all.delete(k); }
    return { more, young };
  }

  private async read(f: Folder): Promise<void> {
    let st: Stats | undefined;
    try { st = await fsp.stat(f.dir); } catch { /* not there, or not yet */ }
    this.counts.stats++;
    const at = Date.now();
    if (!st?.isDirectory()) { f.checked = at; f.mtimeMs = 0; this.images -= f.images.size; f.images.clear(); f.subs = []; return; }
    f.checked = at;
    // A change within the same tick as the last reading would be missed, so a folder that was young then is read again.
    if (f.mtimeMs === st.mtimeMs && f.readAt - st.mtimeMs > 1000) return;
    if (await this.refuses(f.dir)) { f.closed = true; this.images -= f.images.size; f.images.clear(); f.subs = []; return; }
    const names = new Set<string>(), subs: string[] = [];
    try {
      let n = 0;
      for await (const e of await fsp.opendir(f.dir, { bufferSize: 256 })) {
        if (++n > ENTRIES_MAX) break;
        if (e.name.startsWith('.')) continue;
        if (e.isFile()) { if (isImagePath(e.name) && !ownName(path.join(f.dir, e.name))) names.add(e.name); }
        else if (e.isDirectory() && !SKIP.has(e.name) && subs.length < 5000) subs.push(e.name);
      }
    } catch { return; }
    this.counts.read++;
    f.mtimeMs = st.mtimeMs; f.readAt = at; f.subs = subs;
    for (const n of f.images.keys()) if (!names.has(n)) { f.images.delete(n); this.images--; }
    for (const n of names) if (!f.images.has(n) && this.images < IMAGES_MAX) { f.images.set(n, { mtimeMs: 0, checked: 0, looked: 0 }); this.images++; }
  }
}
const rank = (f: Folder): number => (f.checked === 0 ? 1 : f.at > f.checked ? 0 : 2);
const rankOf = (i: Img, f: Folder): number => (i.checked === 0 ? 1 : f.at > i.checked ? 0 : 2);

/** Image files git reports as new or changed below a folder. */
export function gitImages(cwd: string): Promise<string[]> {
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
    for (const k of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|PREFIX)$/.test(k)) delete env[k];
    execFile('git', ['-c', 'core.fsmonitor=false', '-C', cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg'].map(x => `:(icase)*.${x}`)], { env, timeout: 5000, maxBuffer: 4 << 20, encoding: 'utf8' }, (err, stdout) => {
      if (err) { resolve([]); return; }
      execFile('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { env, timeout: 3000, encoding: 'utf8' }, (e2, top) => {
        if (e2) { resolve([]); return; }
        const root = top.trim();
        resolve(stdout.split('\0').filter(r => r.length > 3 && !r.slice(0, 2).includes('D')).map(r => path.join(root, r.slice(3))).filter(p => !/(?:^|\/)node_modules\//.test(p)).slice(0, 400));
      });
    });
  });
}

/** What a folder is: the root of a repository, one that holds repositories (`~/dev`), or neither. */
type Kind = 'root' | 'container' | 'plain';
const kinds = new Map<string, { at: number; kind: Promise<Kind> }>();
function kindOf(dir: string): Promise<Kind> {
  const hit = kinds.get(dir), now = Date.now();
  if (hit && now - hit.at < 60_000) return hit.kind;
  if (kinds.size > 4000) kinds.clear();
  const git = (d: string): Promise<boolean> => fsp.access(path.join(d, '.git')).then(() => true, () => false);
  const kind = (async (): Promise<Kind> => {
    if (await git(dir)) return 'root';
    const subs = (await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[])).filter(e => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)).slice(0, 120);
    for (let i = 0; i < subs.length; i += 12) if ((await Promise.all(subs.slice(i, i + 12).map(e => git(path.join(dir, e.name))))).includes(true)) return 'container';
    return 'plain';
  })();
  kinds.set(dir, { at: now, kind });
  return kind;
}

/** Where other sessions are that run now. What is new there is theirs. */
const sessionLists = new Map<string, { at: number; sids: Promise<string[]> }>();
async function othersAt(d: TranscriptDeps, sid: string): Promise<string[]> {
  const dir = path.join(d.config.claudeDir, 'sessions'), now = Date.now();
  let hit = sessionLists.get(dir);
  if (!hit || now - hit.at > 10_000) {
    const sids = (async (): Promise<string[]> => {
      const names = (await fsp.readdir(dir).catch(() => [] as string[])).filter(n => /^\d+\.json$/.test(n)).slice(0, 500); // never the .key files
      return (await Promise.all(names.map(async n => { try { const s = (JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')) as { sessionId?: unknown }).sessionId; return typeof s === 'string' ? s : ''; } catch { return ''; } }))).filter(Boolean);
    })();
    sessionLists.set(dir, hit = { at: now, sids });
    if (sessionLists.size > 50) sessionLists.delete(sessionLists.keys().next().value!);
  }
  const out: string[] = [];
  for (const s of new Set(await hit.sids)) {
    const cwd = s === sid ? undefined : d.live.get(s)?.cwd;
    if (cwd && path.isAbsolute(cwd) && sweepable(cwd, d.config.home, d.config.claudeDir)) out.push(canon(path.normalize(cwd)));
  }
  return out;
}

/* ------------------------------------------------------------------ the feed */

interface Found {
  key: string; path: string; look: Look; how: 'written' | 'mentioned' | 'seen';
  source: SourceRef; itemId?: string; ts: Ms; span: number;
  name?: string; // of its copy, or of what stands in for it
  settled: boolean; // it has a copy, or needs none, or cannot have one
  here: boolean; // the file is still this version
  maker?: Call; makerRev: number; // of a seen one
}

const MEDIA_MAX = 2000, FILES_MAX = 3000, SEEN_MAX = 200, PER_CALL = 200, MEASURE_MAX = 240, FOUND_MAX = 12_000;
const KEEP_AGE = 86_400_000, KEEP_SIZE = 8 << 20; // an older image is not copied, nor a bigger one unless its call named it
const SWEEP_MS = 2500;

const counted = new Map<string, { images: number; files: number }>();
/** What the last feed of a session counted, for the session list. */
export const lastMadeCounts = (claudeDir: string, sid: string): { images: number; files: number } | undefined => counted.get(`${claudeDir}\0${sid}`);

class Made {
  readonly sources: Sources;
  private readonly d: TranscriptDeps;
  private readonly store: VersionStore;
  private readonly fence: Fence;
  private readonly folders: Folders;
  private readonly found = new Map<string, Found>(); // path, time and size
  private readonly foundAt = new Map<string, Found[]>(); // by path
  private readonly refs = new Map<string, MediaRef>(); // measured copies, by id
  private readonly measuring = new Set<string>();
  private readonly looked = new Map<string, number>(); // what git named: path -> the time it had
  private readonly gone = new Set<string>(); // paths that no longer exist
  private feedCache: MadeFeed = { sid: '', rev: 0, media: [], files: [] };
  private json = '';
  private sent = ''; // what the listeners have
  private off: Unsub | undefined;
  private timer: NodeJS.Timeout | undefined;
  private timerAt = 0;
  private sweeper: NodeJS.Timeout | undefined;
  private working: Promise<void> | undefined;
  private changedAt = Date.now(); // when something last happened in the session
  private swept = ''; // what there was at the last look at the folders
  private sweptAt = 0;
  private more = false; // folders are left to look at
  private young = false; // an image was still being written
  private asked = false; // it is time for another look
  private gitAt = 0;
  private readonly listeners = new Set<(f: MadeFeed) => void>();
  private readonly watchers = new Set<() => void>(); // of the images on disk, without the feed
  private readonly measure = limiter(3);
  private dirty = true;
  private foundRev = 0;
  private wanted: Found[] = []; // in the feed, once they have a copy
  private shown = new Set<string>(); // copies the feed leads to
  private stopped = false;

  constructor(d: TranscriptDeps, sid: string, store: VersionStore, fence: Fence) {
    this.d = d; this.store = store; this.fence = fence;
    this.folders = new Folders(dir => fence.folder(dir));
    this.sources = sourcesFor(d, sid);
    this.feedCache.sid = sid;
  }

  get users(): number { return this.listeners.size + this.watchers.size; }
  uses(name: string): boolean { return this.shown.has(name); }

  subscribe(cb: (f: MadeFeed) => void): Unsub {
    const call = (f: MadeFeed): void => cb(f);
    this.listeners.add(call);
    if (this.json) cb(this.feedCache);
    this.begin();
    return () => { if (this.listeners.delete(call)) this.end(); };
  }
  /** Called when images of agents were found on disk. */
  watch(cb: () => void): Unsub {
    const call = (): void => cb();
    this.watchers.add(call);
    this.begin();
    return () => { if (this.watchers.delete(call)) this.end(); };
  }
  private begin(): void {
    this.off ??= this.sources.watch(() => { this.changedAt = Date.now(); this.soon(); });
    this.soon(this.json ? 50 : 300);
  }
  private end(): void { if (!this.users) this.quiet(); }
  private quiet(): void {
    this.off?.(); this.off = undefined;
    clearTimeout(this.timer); clearTimeout(this.sweeper);
    this.timer = undefined; this.sweeper = undefined;
  }

  async feed(): Promise<MadeFeed> {
    const release = this.sources.hold();
    try {
      await this.sources.settled(5000);
      const until = Date.now() + 4000; // a huge old session goes on in the background
      do await within(this.work(), Math.max(1, until - Date.now())); while ((this.more || this.wanted.length) && Date.now() < until);
      this.dirty = true;
      this.build();
      return this.feedCache;
    } finally { release(); }
  }

  stop(): void { this.stopped = true; this.quiet(); this.listeners.clear(); this.watchers.clear(); }

  private soon(ms?: number): void {
    if (!this.users || this.stopped) return;
    // A feed is a whole snapshot, so a big one goes out less often.
    const wait = ms ?? (this.sources.ready ? Math.min(3000, 500 + this.json.length / 1500) : 1200 + this.json.length / 700), at = Date.now() + wait;
    if (this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => { this.timer = undefined; void this.cycle(); }, wait);
    this.timer.unref();
  }
  private async cycle(): Promise<void> {
    const before = this.foundRev;
    if (!this.json || this.working) this.emit(); // records first, the disk second
    if (this.working) { this.soon(); return; }
    await this.work();
    this.emit();
    if (this.foundRev !== before) for (const cb of [...this.watchers]) cb();
    if (this.wanted.length) this.soon(50);
    this.plan();
  }
  private emit(): void {
    if (!this.listeners.size) return;
    this.build();
    if (this.json === this.sent) return;
    this.sent = this.json;
    for (const cb of [...this.listeners]) cb(this.feedCache);
  }

  /* An image may come at any time while a call runs, and some time after: from a command that was left running, or from a process nobody
     waits for. So the folders are looked at again as long as someone watches, less and less often when nothing happens. */
  private plan(): void {
    clearTimeout(this.sweeper);
    this.sweeper = undefined;
    if (!this.users || this.stopped || (!this.sources.live && !this.more && !this.young)) return;
    this.sweeper = setTimeout(() => { this.sweeper = undefined; this.asked = true; this.soon(0); }, this.more ? 100 : this.young ? MIN_AGE + 100 : this.gap());
    this.sweeper.unref();
  }
  private gap(): number {
    const quiet = Date.now() - this.changedAt;
    for (const s of this.sources.list.values()) if (s.facts.running.size) return quiet < 2 * MINUTE ? SWEEP_MS : quiet < 10 * MINUTE ? 5000 : 10_000;
    return quiet < 1500 ? MIN_AGE + 200 : quiet < 8000 ? SWEEP_MS : quiet < 30_000 ? 5000 : quiet < 2 * MINUTE ? 15_000 : MINUTE;
  }

  /* ------------------------------------------------------------- disk work */

  private work(): Promise<void> {
    return this.working ??= (async () => {
      await this.store.load();
      await this.resolveCalls();
      await this.sweep();
      await this.checkGone();
      this.build();
      await this.keepListed();
    })().catch((e: unknown) => { this.d.log.warn('looking for images failed', e); }).finally(() => { this.working = undefined; });
  }

  /* Most names in old calls are gone with their folder. Asking once per folder instead of once per name keeps a session with
     20,000 calls to a few thousand questions. */
  private readonly listings = new Map<string, { at: number; names: Promise<Set<string> | null> }>();
  private async there(p: string, now: number): Promise<boolean> {
    const dir = path.dirname(p);
    let l = this.listings.get(dir);
    if (!l || now - l.at > 2000) {
      if (this.listings.size > 4000) this.listings.clear();
      this.listings.set(dir, l = { at: now, names: fsp.readdir(dir).then(n => new Set(n), () => null) });
    }
    return (await l.names)?.has(path.basename(p)) ?? false;
  }

  private async resolveCalls(): Promise<void> {
    const todo: Call[] = [];
    for (const s of this.sources.list.values()) for (const c of s.facts.calls) if (!c.done) todo.push(c);
    let young = false;
    for (let i = 0; i < todo.length; i += 8) {
      await Promise.all(todo.slice(i, i + 8).map(async c => {
        const settled = await this.resolveCall(c);
        if (!settled) young = true;
        if (c.end === undefined) return; // it goes on
        if (settled || ++c.tries >= 8) c.done = true;
      }));
    }
    if (young) this.soon(MIN_AGE + 100);
  }

  /** False when an image is still being written and the call should be looked at again. */
  private async resolveCall(c: Call): Promise<boolean> {
    let settled = true, mentions = 0;
    const now = Date.now();
    const names = [...c.inCommand.map(n => [n, true] as const), ...c.inOutput.map(n => [n, false] as const)];
    for (const [name, command] of names) {
      for (const p of this.candidates(name, c)) {
        const here = await this.there(p, now);
        const st = here ? await fsp.stat(p).catch(() => null) : null;
        const within = (t: number): boolean => t >= c.start - SLACK && t <= (c.end ?? now) + SLACK;
        const recent = st !== null && within(st.mtimeMs), mentionable = st !== null && command && c.final && !c.cleanup && !c.wrote && mentions < 4;
        const look = (recent || mentionable) && !await this.fence.file(p) ? await lookAt(p) : null;
        if (look && recent) {
          if (Date.now() - look.mtimeMs < MIN_AGE) { settled = false; break; }
          this.add(p, look, 'written', c.source, c.itemId, fit(c, look.mtimeMs, now));
        }
        const kept = this.store.of(canon(p)).filter(k => within(k.mtimeMs) && !(look && k.mtimeMs === look.mtimeMs));
        for (const k of kept) this.add(p, { path: p, size: k.size, mtimeMs: k.mtimeMs, mime: mimeOf(p) }, 'written', c.source, c.itemId, fit(c, k.mtimeMs, now), false);
        if (recent || kept.length) break;
        if (!st) continue;
        if (look) { mentions++; this.add(p, look, 'mentioned', c.source, c.itemId, Infinity); }
        break;
      }
    }
    return settled;
  }

  private candidates(name: string, c: Call): string[] {
    const home = this.d.config.home;
    if (path.isAbsolute(name) || name.startsWith('~/')) return [resolvePath(name, undefined, home)];
    const out: string[] = [];
    const cwd = c.cwd ?? this.sources.list.get(c.source.agentId ?? '')?.info?.cwd;
    if (cwd) out.push(resolvePath(name, cwd, home));
    for (const { dir } of c.dirs) out.push(path.resolve(dir, name));
    return [...new Set(out.filter(p => path.isAbsolute(p)))].slice(0, 8);
  }

  private add(p: string, look: Look, how: Found['how'], source: SourceRef, itemId: string | undefined, span: number, here = true): void {
    const at = canon(p), key = `${at}\0${look.mtimeMs}\0${look.size}`, known = this.found.get(key);
    const order = { written: 0, seen: 1, mentioned: 2 } as const;
    if (known && here && !known.here) { known.here = true; this.dirty = true; }
    // Two calls may overlap; the one that fits best is the likelier maker, and the answer is the same after a reload.
    if (known && (order[known.how] < order[how] || (known.how === how && (known.span < span || (known.span === span && (known.itemId ?? '') <= (itemId ?? '')))))) return;
    this.dirty = true; this.foundRev++;
    if (known) { Object.assign(known, { how, source, itemId, span }); if (how !== 'mentioned' && !known.name) known.settled = !this.copies(how, look); return; }
    const copy = this.store.find(at, look.mtimeMs, look.size);
    const f: Found = { key, path: p, look, how, source, itemId, ts: Math.round(look.mtimeMs), span, settled: !!copy || !this.copies(how, look), here, makerRev: -1, ...(copy ? { name: copy.name } : {}) };
    this.found.set(key, f);
    const same = this.foundAt.get(at);
    if (same) { if (here) for (const x of same) if (x.look.mtimeMs !== look.mtimeMs || x.look.size !== look.size) x.here = false; same.push(f); } else this.foundAt.set(at, [f]);
    if (this.found.size > FOUND_MAX) this.forgetOldest();
  }
  private copies(how: Found['how'], look: Look): boolean {
    return how !== 'mentioned' && Date.now() - look.mtimeMs < KEEP_AGE && (how === 'written' || look.size <= KEEP_SIZE);
  }
  /** The newest stay: the feed has room for a part of them only. */
  private forgetOldest(): void {
    for (const f of [...this.found.values()].sort((a, b) => a.ts - b.ts).slice(0, FOUND_MAX / 6)) {
      this.found.delete(f.key);
      const at = canon(f.path), l = this.foundAt.get(at)?.filter(x => x !== f);
      if (l?.length) this.foundAt.set(at, l); else this.foundAt.delete(at);
    }
  }

  /** What the feed shows gets a copy, so that it stays what it is. Nothing else does. */
  private async keepListed(): Promise<void> {
    const list = this.wanted.splice(0);
    const until = Date.now() + 1500;
    let left: Found[] = [];
    for (let i = 0; i < list.length; i++) {
      if (Date.now() > until) { left = list.slice(i); break; }
      const f = list[i]!, p = canon(f.path);
      // It had one that was cleared away: a copy now would undo that.
      const k = f.name ? await this.store.stand(p, f.look.mtimeMs, f.look.size) : await this.store.keep(p, f.look.mtimeMs, f.look.size);
      f.settled = true;
      if (k) f.name = k.name; else if (f.name) { f.name = undefined; f.here = false; }
      this.dirty = true;
    }
    this.wanted = left;
  }

  /** Which files are still there, so that a deleted one can be shown as its copy. */
  private goneAt = 0;
  private async checkGone(): Promise<void> {
    const now = Date.now();
    const paths = new Map<string, Found[]>();
    for (const l of this.foundAt.values()) paths.set(l[0]!.path, l);
    for (const s of this.sources.list.values()) for (const m of s.facts.media.values()) if (m.origin === 'file' && m.path && !paths.has(m.path)) paths.set(m.path, []);
    if (now - this.goneAt < 15_000 && paths.size === this.goneOf) return;
    this.goneAt = now; this.goneOf = paths.size;
    await this.store.look();
    await each([...paths].slice(-4000), 16, async ([p, list]) => {
      const here = await this.there(p, now);
      if (here === this.gone.has(p)) { if (here) this.gone.delete(p); else this.gone.add(p); this.dirty = true; }
      // Those without a copy are only what the file still is.
      if (!list.some(f => !this.hasCopy(f))) return;
      const st = here ? await fsp.stat(p).catch(() => null) : null;
      for (const f of list) {
        const is = st !== null && st.mtimeMs === f.look.mtimeMs && st.size === f.look.size;
        if (is !== f.here) { f.here = is; this.dirty = true; }
        if (!is && f.name && this.store.get(f.name)?.link) { const n = f.name; f.name = undefined; await this.store.drop(n); }
      }
    });
  }
  private goneOf = 0;

  /* ------------------------------------------------------------ the folders */

  private readonly named = new Map<string, Named>(); // what all sources named
  private readonly namedRevs = new Map<Facts, number>();

  private async places(): Promise<Place[]> {
    const { home, claudeDir } = this.d.config, { sid, proc } = this.sources;
    const out = new Map<string, Place>();
    const add = (dir: string, depth: number, at: Ms, which: Which): void => {
      const key = canon(path.normalize(dir)), known = out.get(key);
      if (known) { known.depth = Math.max(known.depth, depth); known.at = Math.max(known.at, at); if (WIDTH[which] > WIDTH[known.which]) known.which = which; }
      else if (sweepable(dir, home, claudeDir)) out.set(key, { dir, depth, at, which });
    };
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    for (const dir of this.sources.files?.dirs ?? []) for (const tmp of new Set([process.platform === 'darwin' ? '/private/tmp' : '/tmp', os.tmpdir()])) add(path.join(tmp, `claude-${uid}`, path.basename(path.dirname(dir)), sid, 'scratchpad'), 4, 0, 'all');
    if (proc?.jobId) add(path.join(claudeDir, 'jobs', proc.jobId, 'tmp'), 3, 0, 'all');
    const house = [...out.keys()]; // the session's own, whatever is in there

    // The latest first: there is no end to the folders that a long session names.
    const now = Date.now(), list = new Map<string, Named>();
    for (const s of this.sources.list.values()) {
      const f = s.facts;
      if (this.namedRevs.get(f) !== f.foldersRev) {
        this.namedRevs.set(f, f.foldersRev);
        for (const [dir, n] of f.folders) { const k = this.named.get(dir); if (k) { k.went = Math.max(k.went, n.went); k.made = Math.max(k.made, n.made); k.image = Math.max(k.image, n.image); } else this.named.set(dir, { ...n }); }
      }
      if (this.sources.live) for (const c of f.open()) for (const d of c.dirs) { const n = list.get(d.dir) ?? { went: 0, made: 0, image: 0, ...this.named.get(d.dir) }; n[d.went ? 'went' : 'made'] = now; list.set(d.dir, n); }
    }
    for (const f of this.found.values()) if (f.how === 'written' || f.maker) { const dir = path.dirname(f.path), n = this.named.get(dir); if (!n) this.named.set(dir, { went: 0, made: 0, image: f.ts }); else if (f.ts > n.image) n.image = f.ts; }
    const last = (n: Named): number => Math.max(n.went, n.made, n.image);
    if (this.named.size > 4000) { const keep = [...this.named].sort((a, b) => last(b[1]) - last(a[1])).slice(0, 2000); this.named.clear(); for (const [k, v] of keep) this.named.set(k, v); }
    if (this.namedRevs.size > this.sources.list.size * 2 + 50) { const alive = new Set([...this.sources.list.values()].map(s => s.facts)); for (const k of this.namedRevs.keys()) if (!alive.has(k)) this.namedRevs.delete(k); }
    for (const [dir, n] of this.named) if (!list.has(dir)) list.set(dir, n);

    const cwds = new Set<string>(), mains = [this.sources.list.get('')?.info?.cwd, proc?.cwd].filter((x): x is string => !!x).map(x => canon(path.normalize(x)));
    for (const x of [...mains, ...[...this.sources.list.values()].map(s => s.info?.cwd && canon(s.info.cwd))]) if (x && sweepable(x, home, claudeDir)) cwds.add(x);
    const others = await othersAt(this.d, sid);
    for (const [dir, n] of [...list].sort((a, b) => last(b[1]) - last(a[1])).slice(0, 200)) {
      const at = canon(path.normalize(dir));
      if (house.some(h => inside(h, at))) { add(dir, n.went || n.made ? 1 : 0, last(n), 'all'); continue; }
      if (!sweepable(dir, home, claudeDir) || mains.some(m => m !== at && inside(at, m))) continue; // home, or above where the session is
      const mine = [...cwds].some(c => inside(c, at)), wrote = this.wroteBelow(at), theirs = !mine && others.some(o => inside(at, o));
      if (theirs && !wrote) continue;
      const kind = await kindOf(dir);
      if (kind === 'container') { if (mine) add(dir, 0, last(n), 'all'); continue; } // the projects in there are not this session's
      // Its own: below where it is, unless that is a project of its own, or one whose files it changes.
      const home1 = !theirs && (wrote || (mine && (kind !== 'root' || cwds.has(at))));
      if (n.made) add(dir, 1, n.made, theirs ? 'there' : 'all');
      if (n.went) add(dir, 1, n.went, home1 ? 'all' : 'there');
      if (n.image) add(dir, 0, n.image, home1 || n.made ? 'all' : 'calls');
    }
    return [...out.values()];
  }
  private wroteBelow(dir: string): boolean {
    for (const s of this.sources.list.values()) if (s.facts.wroteIn.has(dir)) return true;
    return false;
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    let calls = 0, running = 0, first = Infinity, last = 0;
    for (const s of this.sources.list.values()) {
      calls += s.facts.windows.rev;
      running += s.facts.running.size;
      first = Math.min(first, s.info?.firstTs ?? Infinity);
      last = Math.max(last, s.info?.lastTs ?? 0);
    }
    if (!Number.isFinite(first)) return;
    const live = this.sources.live, state = `${calls} ${running} ${live} ${this.sources.list.size}`;
    const hurry = this.more || this.young || this.asked || !this.users;
    if (!hurry && state === this.swept) return;
    if (!this.users && state === this.swept && !this.more && !this.young && (!live || now - this.sweptAt < SWEEP_MS)) return;
    const wait = this.sweptAt + (hurry ? 500 : 2000) - now;
    if (wait > 0 && !this.more) { this.soon(wait); return; }
    this.sweptAt = now; this.swept = state; this.asked = false;
    const from = first - SLACK, to = live ? Infinity : last + SLACK;
    const r = await this.folders.look(await this.places(), { from, to, ms: 1200, onImage: s => this.saw(s.path, s.mtimeMs, s.which) });
    this.more = r.more; this.young = r.young;
    const cwd = this.sources.list.get('')?.info?.cwd ?? this.sources.proc?.cwd;
    if (cwd && sweepable(cwd, this.d.config.home, this.d.config.claudeDir) && now - this.gitAt > 15_000) {
      this.gitAt = now;
      await each(await gitImages(cwd), 16, async p => {
        const st = await fsp.stat(p).catch(() => null);
        if (!st?.isFile() || st.mtimeMs < from || st.mtimeMs > to || this.looked.get(p) === st.mtimeMs) return;
        if (Date.now() - st.mtimeMs < MIN_AGE) { this.young = true; this.gitAt = 0; return; }
        if (await this.saw(p, st.mtimeMs, 'all')) { if (this.looked.size > 5000) this.looked.clear(); this.looked.set(p, st.mtimeMs); }
      });
    }
  }

  /** An image in a folder. False when it may become one of the session's later: the record of a call comes after the call began. */
  private async saw(p: string, mtimeMs: number, which: Which): Promise<boolean> {
    if (/(?:^|\/)node_modules\//.test(p)) return true;
    if (which !== 'all') {
      const calls: Call[] = [];
      for (const s of this.sources.list.values()) s.facts.windows.at(mtimeMs, calls);
      const at = canon(p);
      if (!calls.some(c => covers(c, mtimeMs, 300) && (which === 'calls' || c.dirs.some(d => inside(canon(d.dir), at))))) return false;
    }
    if (await this.fence.file(p)) return true;
    const look = await lookAt(p);
    if (look) this.add(p, look, 'seen', { sid: this.sources.sid }, undefined, Infinity);
    return true;
  }

  /* Who wrote a file that was found in a folder. Worked out again while records about that time may still come. */
  private makerOf(f: Found): Call | undefined {
    const rev = f.ts > Date.now() - 10 * MINUTE || !this.sources.ready ? this.sources.rev : -2 - this.sources.list.size;
    if (f.makerRev !== rev) { f.makerRev = rev; f.maker = this.findMaker(f.path, f.look.mtimeMs); }
    return f.maker;
  }
  /**
   * The call that named the file while it ran, else the one that ran when it was written. When more than one source has such a call,
   * nobody can tell.
   */
  private findMaker(p: string, t: Ms): Call | undefined {
    const near: Call[] = [], name = path.basename(p), now = Date.now();
    for (const s of this.sources.list.values()) s.facts.windows.at(t, near);
    const only = (cs: readonly Call[]): Call | undefined => {
      let best: Call | undefined;
      for (const c of cs) {
        if (best && best.source.agentId !== c.source.agentId) return undefined;
        if (!best || fit(c, t, now) < fit(best, t, now) || (fit(c, t, now) === fit(best, t, now) && c.itemId < best.itemId)) best = c;
      }
      return best;
    };
    const naming = near.filter(c => c.inCommand.some(n => path.basename(n) === name) || c.inOutput.some(n => path.basename(n) === name));
    if (naming.length) return only(naming);
    // What was left running writes where it was started; a server that runs for days is not the maker of everything.
    const calls = near.filter(c => !c.cleanup && (!c.left || this.worksAt(c, canon(p)))), during = calls.filter(c => covers(c, t, 0));
    return only(during.length ? during : calls);
  }
  private worksAt(c: Call, p: string): boolean {
    const { home, claudeDir } = this.d.config;
    return c.dirs.some(d => inside(canon(d.dir), p)) || (!!c.cwd && sweepable(c.cwd, home, claudeDir) && inside(canon(c.cwd), p));
  }

  /* -------------------------------------------------------------- building */

  private refOf(f: Found): MediaRef {
    const by = f.how === 'seen' ? f.maker : undefined;
    const ref = this.d.media.file({ path: f.name ? this.store.file({ name: f.name }) : f.path, ts: f.ts, source: by?.source ?? f.source, itemId: by?.itemId ?? f.itemId, how: by ? 'written' : f.how });
    const known = this.refs.get(ref.id);
    return { ...ref, name: path.basename(f.path), path: f.path, mime: f.look.mime, bytes: f.look.size, exists: !this.gone.has(f.path), ...(known?.w ? { w: known.w, h: known.h } : {}) };
  }
  private hasCopy(f: Found): boolean { const k = f.name ? this.store.get(f.name) : undefined; return !!k && !k.link; }
  /** Is there anything to show? A version that was written over and has no copy is nowhere: what stands in for one leads to the file. */
  private available(f: Found): boolean { return f.here || this.hasCopy(f); }

  private recordsRev = -1;
  private storeRev = -1;
  private build(): void {
    // Most records bring no image and touch no file.
    let rev = this.sources.list.size, calls = 0;
    for (const s of this.sources.list.values()) { rev += s.facts.rev * 7; calls += s.facts.windows.rev; }
    if (this.found.size) rev += calls * 13;
    if (rev === this.recordsRev && this.store.rev === this.storeRev && !this.dirty && this.json) return;
    this.recordsRev = rev;
    this.storeRev = this.store.rev;
    this.dirty = false;
    const byId = new Map<string, MediaRef>(), from = new Map<string, Found>();
    const made = new Set([...this.found.values()].filter(f => f.how === 'written' && f.itemId && f.settled && this.available(f)).map(f => `${f.itemId}\0${samePath(f.path)}`));
    const told = new Map<string, Ms[]>(); // when a record showed or wrote a path
    for (const s of this.sources.list.values()) for (const m of s.facts.media.values()) {
      if (m.path) { const k = samePath(m.path), l = told.get(k); if (l) l.push(m.ts); else told.set(k, [m.ts]); }
      if (m.origin === 'file' && m.how === 'written' && made.has(`${m.itemId}\0${samePath(m.path ?? '')}`)) continue; // found on disk, with a copy
      const known = this.refs.get(m.id);
      byId.set(m.id, known?.w && !m.w ? { ...m, w: known.w, h: known.h, bytes: m.bytes ?? known.bytes } : m.origin === 'file' && m.path ? { ...m, exists: !this.gone.has(m.path) } : m);
    }
    /** A record shows this very version: it came after the version and before the next one. */
    const vouched = (f: Found): boolean => {
      const l = told.get(samePath(f.path));
      if (!l) return false;
      let next = Infinity;
      for (const x of this.foundAt.get(canon(f.path)) ?? []) if (x.ts > f.ts && x.ts < next) next = x.ts;
      return l.some(t => t >= f.ts - 50 && t < next);
    };
    const perCall = new Map<string, number>(), mentioned = new Set<string>();
    let seen = 0;
    for (const f of [...this.found.values()].sort((a, b) => b.ts - a.ts || (a.key < b.key ? 1 : -1))) { // newest first, so that caps keep the newest
      if (!this.available(f)) continue;
      const by = f.how === 'seen' ? this.makerOf(f) : undefined, how = by ? 'written' : f.how;
      if (how !== 'written' && vouched(f)) continue;
      if (how === 'mentioned') { const k = samePath(f.path); if (mentioned.has(k) || this.foundAt.get(canon(f.path))!.some(x => x !== f && x.how !== 'mentioned' && x.ts >= f.ts && this.available(x))) continue; mentioned.add(k); } // once
      if (how === 'seen' && ++seen > SEEN_MAX) continue;
      const item = by?.itemId ?? f.itemId;
      if (item) { const n = (perCall.get(item) ?? 0) + 1; perCall.set(item, n); if (n > PER_CALL) continue; }
      if (f.name && !this.store.get(f.name)) f.settled = false; // its copy was cleared away; the file is still the same
      const ref = this.refOf(f);
      if (!f.settled) ref.id = `~${f.key}`; // its id comes with the copy
      if (byId.has(ref.id)) continue;
      byId.set(ref.id, ref);
      from.set(ref.id, f);
    }
    let media = [...byId.values()].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
    media = dropRepeats(media);
    if (media.length > MEDIA_MAX) media = media.slice(-MEDIA_MAX);
    this.wanted = media.map(m => from.get(m.id)).filter((f): f is Found => !!f && !f.settled).reverse();
    media = withVersions(media.filter(m => from.get(m.id)?.settled !== false));
    this.shown = new Set(media.map(m => from.get(m.id)?.name).filter((n): n is string => !!n));

    const files = mergeTouches([...this.sources.list.values()].map(s => s.facts));
    const imageByPath = new Map<string, MediaRef>();
    for (const m of media) if (m.path) imageByPath.set(samePath(m.path), m);
    for (const f of files) { const m = isImagePath(f.path) ? imageByPath.get(samePath(f.path)) : undefined; if (m) f.media = m; }

    this.measureSome(media);
    const key = `${this.d.config.claudeDir}\0${this.sources.sid}`;
    if (counted.size > 2000) counted.clear();
    counted.set(key, { images: media.length, files: files.filter(f => f.op !== 'read').length });
    const body = JSON.stringify([media, files]);
    if (body === this.json) return;
    this.json = body;
    this.feedCache = { sid: this.sources.sid, rev: this.feedCache.rev + 1, media, files };
  }

  /* A size alone is not worth a whole feed each time: they come together, when all are known or after a while. */
  private unmeasured = 0;
  private measureSome(media: MediaRef[]): void {
    for (const m of media.slice(-MEASURE_MAX)) {
      if ((m.w && m.h) || this.measuring.has(m.id)) continue;
      this.measuring.add(m.id);
      this.unmeasured++;
      void this.measure(async () => {
        const copy = await this.d.media.measure({ ...m });
        if (!copy.w || !copy.h) return;
        if (this.refs.size > 8000) { this.refs.clear(); this.measuring.clear(); }
        this.refs.set(m.id, copy);
        this.dirty = true;
      }).catch(() => {}).finally(() => { this.unmeasured--; if (this.dirty) this.soon(this.unmeasured ? 2000 : undefined); });
    }
  }

  /** How many images each agent has, and its newest, for the agent rows. */
  imagesByAgent(): Map<string, { count: number; latest: MediaRef }> {
    const lists = new Map<string, MediaRef[]>();
    const add = (agentId: string, m: MediaRef): void => { const l = lists.get(agentId); if (l) l.push(m); else lists.set(agentId, [m]); };
    for (const s of this.sources.list.values()) if (s.key) for (const m of s.facts.media.values()) { const known = this.refs.get(m.id); add(s.key, known?.w && !m.w ? { ...m, w: known.w, h: known.h } : m); }
    for (const f of this.found.values()) {
      const who = f.how === 'written' ? f.source.agentId : f.how === 'seen' ? this.makerOf(f)?.source.agentId : undefined;
      if (who && f.settled && this.available(f)) add(who, this.refOf(f));
    }
    const out = new Map<string, { count: number; latest: MediaRef }>();
    for (const [id, l] of lists) {
      const mine = dropRepeats(l.sort((a, b) => a.ts - b.ts));
      out.set(id, { count: mine.length, latest: mine.at(-1)! });
    }
    return out;
  }
}

const within = (p: Promise<void>, ms: number): Promise<void> => new Promise(r => { const t = setTimeout(r, ms); void p.then(() => { clearTimeout(t); r(); }, () => { clearTimeout(t); r(); }); });

const covers = (c: Call, t: Ms, slack: number): boolean => t >= c.start - slack && (c.end === undefined || t <= c.end + slack);
/** How badly a file time fits a call: first by how far outside it is, then by how long the call took. */
const fit = (c: Call, t: number, now: number): number => { const end = c.end ?? now; return (t < c.start ? c.start - t : t > end ? t - end : 0) * 1e6 + (end - c.start); };

const mimeOf = (p: string): string => {
  const e = path.extname(p).slice(1).toLowerCase();
  return e === 'svg' ? 'image/svg+xml' : `image/${e === 'jpg' ? 'jpeg' : e}`;
};

/** The same agent looking again at an image that did not change is one image. */
export function dropRepeats(media: MediaRef[]): MediaRef[] {
  const last = new Map<string, MediaRef>(), out: MediaRef[] = [];
  for (const m of media) {
    if (m.how === 'read' && m.path && m.bytes !== undefined) {
      const k = `${m.source.agentId ?? ''}\0${samePath(m.path)}`, before = last.get(k);
      last.set(k, m);
      if (before && before.bytes === m.bytes) continue;
    }
    out.push(m);
  }
  return out;
}

/**
 * Number the versions of every path, oldest first. A write is a new version. A read shows the version before it, unless its picture
 * differs from what was read last without a write in between: then something wrote it unseen.
 */
export function withVersions(media: MediaRef[]): MediaRef[] {
  const groups = new Map<string, MediaRef[]>();
  // Not for pasted images: their path is a temporary one that is used again.
  for (const m of media) if (m.path && m.how !== 'pasted') { const k = samePath(m.path), g = groups.get(k); if (g) g.push(m); else groups.set(k, [m]); }
  const numbers = new Map<string, { n: number; of: number }>();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    let n = 0, shown: string | undefined;
    const at: number[] = [];
    for (const m of g) {
      if (m.how === 'written' || m.how === 'seen') { n++; shown = undefined; }
      else if (m.origin === 'block') {
        const print = `${m.mime}:${m.bytes ?? ''}`;
        if (n === 0 || (shown !== undefined && shown !== print)) n++;
        shown = print;
      } else if (n === 0) n = 1;
      at.push(n);
    }
    if (n > 1) g.forEach((m, i) => numbers.set(m.id, { n: at[i]!, of: n }));
  }
  return numbers.size ? media.map(m => { const v = numbers.get(m.id); return v ? { ...m, version: v } : m; }) : media;
}

/** One row per path over all sources, newest last. */
export function mergeTouches(facts: Facts[]): FileTouch[] {
  const all = new Map<string, FileTouch>();
  for (const f of facts) for (const t of f.files.values()) {
    const m = all.get(t.path);
    if (!m) { all.set(t.path, { ...t, sources: [...t.sources], itemIds: t.itemIds.slice(-20) }); continue; }
    m.op = stronger(m.op, t.op);
    m.add += t.add; m.del += t.del; m.count += t.count;
    if (t.firstTs < m.firstTs) m.firstTs = t.firstTs;
    if (t.lastTs > m.lastTs) { m.lastTs = t.lastTs; m.itemIds.push(...t.itemIds.slice(-20)); } else m.itemIds.unshift(...t.itemIds.slice(-20));
    if (m.itemIds.length > 40) m.itemIds = m.itemIds.slice(-40);
    for (const s of t.sources) if (m.sources.length < 40) m.sources.push(s);
  }
  let out = [...all.values()];
  if (out.length > FILES_MAX) out = out.sort((a, b) => Number(a.op !== 'read') - Number(b.op !== 'read') || a.lastTs - b.lastTs).slice(-FILES_MAX);
  return out.sort((a, b) => a.lastTs - b.lastTs || (a.path < b.path ? -1 : 1));
}

/* ------------------------------------------------------------------ module */

const modules = new WeakMap<object, (sid: string) => Made>();
/** For the agents feed: images of each agent. Nothing is looked up that was not asked for. */
export const madeOf = (d: TranscriptDeps, sid: string): Pick<Made, 'imagesByAgent' | 'watch'> | undefined => modules.get(d.paths)?.(sid);

/* One store for a data folder, however many modules there are. */
const stores = new Map<string, { store: VersionStore; fence: Fence; users: Set<(name: string) => boolean> }>();

export interface MakeMadeOptions { versionsBytes?: number | (() => number) }

export function makeMade(d: TranscriptDeps, o: MakeMadeOptions = {}): MadeModule {
  const { dataDir } = d.config;
  let kept = stores.get(dataDir);
  if (!kept) {
    const fence = new Fence(dataDir), users = new Set<(name: string) => boolean>();
    stores.set(dataDir, kept = { fence, users, store: new VersionStore(path.join(dataDir, 'versions'), o.versionsBytes, p => fence.file(p)) });
    kept.store.inUse = name => [...users].some(u => u(name));
  } else if (o.versionsBytes !== undefined) void kept.store.setCap(o.versionsBytes);
  const { store, fence, users } = kept, all = new Map<string, Made>();
  const uses = (name: string): boolean => { for (const m of all.values()) if (m.uses(name)) return true; return false; };
  users.add(uses);
  const get = (sid: string): Made => {
    let m = all.get(sid);
    if (!m || m.sources !== sourcesFor(d, sid)) {
      m?.stop();
      all.set(sid, m = new Made(d, sid, store, fence));
      if (all.size > 8) for (const [k, x] of all) { if (all.size <= 8) break; if (x !== m && !x.users) { x.stop(); all.delete(k); } }
    }
    return m;
  };
  modules.set(d.paths, sid => get(sid));
  return {
    feed: sid => get(sid).feed(),
    subscribe: (sid, cb) => get(sid).subscribe(cb),
    forgetVersions() { store.forgetAll(); },
    trimVersions() { void store.trim(); },
    stop() {
      for (const m of all.values()) m.stop();
      all.clear(); modules.delete(d.paths); stopSources(d);
      users.delete(uses);
      if (!users.size && stores.get(dataDir)?.users === users) stores.delete(dataDir);
    },
  };
}
