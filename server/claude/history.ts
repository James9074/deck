// Transcripts: pages, live changes, single items, activity. One Source per thread is open while someone looks at it (and a little
// longer), reads the end of its files once, and follows them from there. Earlier pages are read from the file and not kept.

import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Item, ItemDetail, MediaRef, SourceRef, TranscriptDelta, TranscriptPage } from '../../shared/types.ts';
import { HttpError, type Config, type HistoryService, type Log, type MediaService, type Unsub } from '../services.ts';
import { makeActivity } from './activity.ts';
import { makeAgents } from './agents.ts';
import { makeMade } from './made.ts';
import { modelsFor } from './models.ts';
import { FULL, ItemList, Parser, commandOf, isPrompt, ownWords, pastedParts, persistedOutput, resultTextOf, unwrapHarness, wantLine, type Change, type Entry, type LiveHint, type ParseContext } from './parse.ts';
import { createLiveness, createPaths, displayPath } from './paths.ts';
import { follow, lineStartAfter, markOf, readRecords, sameFile, scanBack, tailHelpers } from './tail.ts';
import { clean, cutAt, own, parseNotice, tsOf, uncut, type AgentsModule, type FileMark, type Follower, type LiveProc, type Liveness, type MadeModule, type MakeAgents, type MakeMade, type Notice, type Paths, type Rec, type RecordLine, type SourceInfo, type TranscriptDeps } from './transcript.ts';

const PAGE = 200; // items, when not asked otherwise
const MAX_PAGE = 1000;
const LIST_MAX = 1500; // items kept per open source
const IDLE_MS = 45_000; // a source nobody looks at
const IDLE_MAX = 8;
const WARM = 192 * 1024; // read before a page, for what it builds on: the model, the mode, calls still open
const PAGE_BYTES = 10 << 20; // look no further back once there is something to show
const AHEAD_BYTES = 2 << 20; // after a page, for the next prompt
const RESULT_BYTES = 48 << 20; // after a page, for results that belong in it; pictures can be many megabytes
const HUNT_MS = 60_000; // a source without files is looked for often, for this long
const QUIET_MS = 30_000; // without a session file, a transcript that just grew counts as live
const ITEM_BYTES = 2 << 20;
const MEASURE_MS = 60; // a page waits this long for the sizes of images on disk
const NOTICE_MS = 250; // and the page of an agent this long for what the main thread says about its commands
const LATE_MS = 3000; // an earlier page has surely arrived by then, so a change to it can follow
const LATE_MAX = 50; // earlier pages with unfinished calls, per reader
const OLDER_MAX = 20_000; // ids remembered of what a reader may hold and the server does not
const SLICE = 400; // items in one change

interface Pos { part: number; offset: number }
const before = (a: Pos, b: Pos): boolean => a.part < b.part || (a.part === b.part && a.offset < b.offset);
const ZERO: Pos = { part: 0, offset: 0 };
/** A place, and who was given it: a subscriber's pages carry its token, so that the earlier pages it asks for are known to be on its screen. */
const cursorOf = (p: Pos, token?: string): string => `p${p.part}.${p.offset}${token ? `~${token}` : ''}`;
const posOf = (c: string): { pos: Pos; token?: string } | null => { const m = /^p(\d{1,4})\.(\d{1,15})(?:~([a-z0-9]{1,24}))?$/.exec(c); return m ? { pos: { part: Number(m[1]), offset: Number(m[2]) }, token: m[3] } : null; };
const RUN = randomBytes(4).toString('hex');
let tokens = 0;
const keyOf = (s: SourceRef): string => (s.agentId === undefined ? s.sid : `${s.sid}/${s.agentId}`);

export interface HistoryOptions {
  liveness?: Liveness;
  paths?: Paths;
  makeAgents?: MakeAgents;
  makeMade?: MakeMade;
  /** Room for kept versions of images, asked each time one is kept. */
  versionsBytes?: () => number;
  idleMs?: number;
  listMax?: number;
  lateMs?: number;
}

/** The service, and what else the server may want from the record layer. */
export interface HistoryModule extends HistoryService { readonly deps: TranscriptDeps; /** The kept versions were cleared. */ forgetVersions(): void; /** There may be less room for them. */ trimVersions(): void }

/* ------------------------------------------------------------ page borders */

type LineKind = 'skip' | 'answer' | 'prompt' | 'turn' | 'other';
/** A guess from the first bytes of a line, only to choose where a page starts. */
function kindOf(head: string): LineKind {
  if (head.startsWith('{"type":"')) return 'skip';
  if (/"message":\{(?:"[a-z_]+":(?:"[^"]*"|null),)*"(?:model|role":"assistant)/.test(head) || /"role":"assistant"/.test(head) || /"type":"assistant"/.test(head)) return 'answer';
  if (head.includes('"type":"user"')) {
    if (head.includes('"type":"tool_result"') || head.includes('"tool_use_id":"') || head.includes('"isMeta":true')) return 'skip';
    return /"content":(?:"<(?!bash-input|pasted)|\[\{"type":"text","text":"\[Request|"\[Request)/.test(head) ? 'other' : 'prompt';
  }
  if (head.includes('"attachment":{')) return head.includes('"type":"queued_command"') && !head.includes('<task-notification>') ? 'other' : 'skip';
  return head.includes('"subtype":"turn_duration"') ? 'turn' : 'skip';
}

/** Where a page of about `limit` items that ends at `end` starts: at a prompt if there is one near, else at an answer. */
async function findStart(files: readonly string[], end: Pos, limit: number): Promise<{ start: Pos; warm: Pos; weight: number }> {
  let weight = 0, bytes = 0;
  const found: { cut?: Pos } = {};
  for (let part = Math.min(end.part, files.length - 1); part >= 0; part--) {
    const fh = await openFile(files[part]!);
    if (!fh) continue;
    try {
      const size = (await fh.stat()).size;
      await scanBack(fh, part === end.part ? Math.min(end.offset, size) : size, l => {
        const k = kindOf(l.head);
        bytes += k === 'skip' && l.head.startsWith('{"type":"') ? l.length / 8 : l.length; // what is not parsed costs little
        if (k !== 'skip' && k !== 'turn') weight++;
        const enough = weight >= limit || (bytes > PAGE_BYTES && weight >= 40);
        if ((enough && k === 'prompt') || ((weight >= limit * 1.5 || (bytes > PAGE_BYTES && weight >= 40)) && k === 'answer')) { found.cut = { part, offset: l.offset }; return false; }
        return true;
      });
      const c = found.cut;
      if (c) return { start: c, warm: { part, offset: await lineStartAfter(fh, Math.max(0, c.offset - WARM), c.offset) }, weight };
    } finally { await fh.close(); }
  }
  return { start: ZERO, warm: ZERO, weight };
}

/** Where to begin to read so that what comes after a place makes sense. */
async function startBefore(file: string, offset: number): Promise<number> {
  const fh = await openFile(file);
  if (!fh) return 0;
  try {
    const at = await lineStartAfter(fh, Math.max(0, offset - WARM), offset);
    if (at < offset || offset === 0) return at;
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(1), 0, 1, offset - 1);
    return bytesRead === 1 && buffer[0] === 0x0a ? at : 0; // in the middle of a very long line
  } finally { await fh.close(); }
}

async function openFile(file: string): Promise<FileHandle | null> {
  try {
    const fh = await fsp.open(file, 'r');
    if ((await fh.stat()).isFile()) return fh;
    await fh.close();
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  return null;
}

/** Index of the first item of a page: `limit` from the end, moved back to where a turn starts when that is near. */
function pageStart(entries: readonly Entry[], limit: number): number {
  if (entries.length <= limit * 1.5) return 0;
  let i = entries.length - limit;
  for (let k = i; k >= 0 && k > i - limit / 2; k--) if (startsTurn(entries[k]!.item)) { i = k; break; }
  return wholeRecord(entries, i);
}
/** Back to the first item that comes from the same record. */
function wholeRecord(entries: readonly Entry[], i: number): number {
  while (i > 0 && i < entries.length && entries[i - 1]!.offset === entries[i]!.offset && entries[i - 1]!.file === entries[i]!.file) i--;
  return i;
}
const startsTurn = (it: Item): boolean => (it.k === 'user' && !it.queued) || it.k === 'shell';

/* ----------------------------------------------------------------- service */

export function createHistory(config: Config, log: Log, media: MediaService, o: HistoryOptions = {}): HistoryModule {
  const models = modelsFor(config);
  const paths = o.paths ?? createPaths({ claudeDir: config.claudeDir, home: config.home });
  const live = o.liveness ?? createLiveness(config.claudeDir);
  const idleMs = o.idleMs ?? IDLE_MS, listMax = o.listMax ?? LIST_MAX, lateMs = o.lateMs ?? LATE_MS;
  const sources = new Map<string, Source>();
  const feeds = new Set<() => void>();
  const seenLive = new Set<string>();
  let stopped = false;

  const context = (src: SourceRef, more: Partial<ParseContext> = {}): ParseContext => ({ source: src, media, models, home: config.home, ...more });

  /** Task names on disk, for a list whose beginning was not read. */
  async function tasksOf(sid: string): Promise<{ id: string; subject: string; status: string }[]> {
    const dir = path.join(config.claudeDir, 'tasks', sid);
    const out: { id: string; subject: string; status: string }[] = [];
    try {
      for (const n of (await fsp.readdir(dir)).filter(x => /^\d+\.json$/.test(x)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).slice(0, 200)) {
        try {
          const j = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')) as Rec;
          if (typeof j.id === 'string' && typeof j.subject === 'string') out.push({ id: j.id, subject: j.subject, status: String(j.status ?? 'pending') });
        } catch { /* being written */ }
      }
    } catch { /* no list */ }
    return out;
  }

  /* -------------------------------------------------------------- sources */

  interface Sub {
    token: string;
    cb: (d: TranscriptDelta) => void;
    from: number; // seq of the first item it was given
    deep: Pos; // where what it was given starts, earlier pages included
    held?: Pos; // where what it was given at the last reset starts: it may ask for a place after that
    late: Late[];
  }
  /** An earlier page on someone's screen, with calls that had not ended. Its parser knows them; nothing else of the page is kept. */
  interface Late { parser: Parser; end: Pos; open: Map<string, Entry>; at: number; timer?: NodeJS.Timeout }

  class Source {
    readonly key: string;
    rev = 0;
    private parser!: Parser;
    private items = new ItemList();
    private parts: string[] = [];
    private start: Pos = ZERO;
    private followers: Follower[] = [];
    private readonly subs = new Set<Sub>();
    private readonly older = new Map<string, Pos>(); // sent to someone and no longer in items
    private unsubs: Unsub[] = [];
    private mainOff: Unsub | undefined; // an agent's source: notices in the main thread
    private settling = false;
    private settleAgain = false;
    private agentsOff: Unsub | undefined;
    private agentsWanted = false;
    private agentUp: boolean | undefined; // what the agents feed says about this agent
    private tasks: { id: string; subject: string; status: string }[] = [];
    private grewAt = 0;
    private timer: NodeJS.Timeout | undefined; // idle
    private quiet: NodeJS.Timeout | undefined;
    private hunt: NodeJS.Timeout | undefined; // looking for files
    private over = false;
    private generation = 0;
    users = 0; // calls between opening and answering
    usedAt = Date.now();
    ready: Promise<void>;
    get closed(): boolean { return this.over; }

    constructor(readonly src: SourceRef) {
      this.key = keyOf(src);
      this.ready = this.open();
      this.unsubs.push(paths.onChange(src.sid, () => void this.filesChanged()));
      this.unsubs.push(live.onChange(src.sid, () => this.liveChanged()));
    }

    /* ---- reading */

    /** `reach`: also read what comes after this place, however far back that is. */
    private async open(reach?: Pos): Promise<void> {
      const gen = ++this.generation;
      for (const f of this.followers.splice(0)) f.stop();
      const [files] = await Promise.all([paths.source(this.src), live.fresh(this.src.sid)]);
      if (this.src.agentId === undefined) this.tasks = await tasksOf(this.src.sid);
      const sizes = await Promise.all(files.map(f => fsp.stat(f).then(s => s.size, () => 0)));
      const end: Pos = { part: Math.max(0, files.length - 1), offset: sizes[files.length - 1] ?? 0 };
      let limit = PAGE, read = await this.readEnd(files, end, limit, reach);
      for (let i = 0; i < 4 && read.list.size < Math.min(limit, 30) && before(ZERO, read.start); i++) { limit *= 4; read = await this.readEnd(files, end, limit, reach); }
      const grewAt = Math.max(0, ...(await Promise.all(files.map(f => fsp.stat(f).then(s => s.mtimeMs, () => 0)))));
      const told = this.src.agentId !== undefined && read.parser.waitingFor.size > 0 ? endLater(read.parser, this.src, files) : undefined;
      await Promise.all([soon(measureAll(media, read.list.all.map(e => e.item)), MEASURE_MS), told ? soon(told, NOTICE_MS) : undefined]);
      if (this.closed || gen !== this.generation) return;
      // From here on nothing waits: no change may slip in between what was read and what follows it.
      this.parts = files;
      this.start = read.start;
      this.parser = read.parser;
      this.items = read.list;
      this.grewAt = grewAt;
      this.parser.setLive(this.hint());
      this.items.apply(this.mine(this.parser.take()));
      files.forEach((f, i) => this.follow(f, read.ends[i] ?? 0, read.marks[i]));
      this.watchUnfinished();
      void told?.then(() => { if (!this.closed && gen === this.generation) this.flush(); }, () => { /* the files went away */ });
      clearInterval(this.hunt);
      if (!files.length) { // a session that is just starting: its first words should not wait for the slow look
        const until = Date.now() + HUNT_MS;
        this.hunt = setInterval(() => { if (Date.now() > until) clearInterval(this.hunt); else void this.filesChanged(true); }, 300);
        this.hunt.unref();
      } else if (before(ZERO, read.start)) void this.withdrawn(gen);
    }

    /** A prompt on this page may replace one long before it; then everything in between goes, also the start of this page. */
    private async withdrawn(gen: number): Promise<void> {
      await pause(1500);
      const dropped: Change['dropped'] = [];
      for (const file of this.parts) {
        if (this.closed || gen !== this.generation) return;
        for (const d of (await indexOf(file))?.drops ?? []) dropped.push({ file, ...d });
      }
      if (!dropped.length || this.closed || gen !== this.generation) return;
      const { remove } = this.items.apply({ entries: [], remove: [], dropped });
      const all = [...remove, ...this.olderIn(dropped)];
      if (all.length) this.emit([], all);
    }

    private async readEnd(files: string[], end: Pos, limit: number, reach?: Pos): Promise<{ start: Pos; parser: Parser; list: ItemList; ends: number[]; marks: (FileMark | undefined)[] }> {
      let { start, warm } = files.length ? await findStart(files, end, limit) : { start: ZERO, warm: ZERO };
      if (reach && reach.part < files.length && before(reach, start)) { start = reach; warm = { part: reach.part, offset: await startBefore(files[reach.part]!, reach.offset) }; }
      const parser = new Parser(context(this.src, { tasks: () => this.tasks, listTasks: true }));
      const list = new ItemList(), ends: number[] = files.map(() => 0), marks: (FileMark | undefined)[] = [];
      let crossed = !before(warm, start);
      for (let part = warm.part; part < files.length; part++) {
        const r = await readRecords(files[part]!, {
          from: part === warm.part ? warm.offset : 0, want: wantLine, mark: true,
          onRecord: l => {
            // A record that ends after the place belongs to what comes after it: what asks for the page before gets none that does.
            if (!crossed && !before({ part, offset: l.offset + l.length }, start)) { crossed = true; start = { part, offset: l.offset }; parser.boundary(); }
            parser.push(l);
          },
        });
        ends[part] = r.end;
        marks[part] = r.mark;
      }
      for (let part = 0; part < warm.part; part++) { const m = await markOf(files[part]!); ends[part] = m?.at ?? 0; marks[part] = m; }
      list.apply(within(parser.take(), files, start, undefined, true));
      return { start, parser, list, ends, marks };
    }

    private follow(file: string, from: number, mark?: FileMark): void {
      const gen = this.generation;
      const f = follow(file, {
        from, want: wantLine, ...(mark ? { mark } : {}),
        onRecords: batch => {
          if (this.closed || gen !== this.generation || !batch.length) return;
          this.grewAt = Date.now();
          let named = false;
          for (const l of batch) { this.parser.push(l); if (this.lates && this.forLate(l)) named = true; }
          this.flush();
          if (named) this.settle();
        },
        onReset: () => { if (!this.closed && gen === this.generation) this.reopen(); },
        onError: e => log.error(`transcript ${this.src.sid.slice(0, 8)}: a change could not be applied`, e),
      });
      this.followers.push(f);
    }

    /** Everything seen so far is void: read again, as far back as anyone looked, and bring everyone to what is there now. */
    private reopen(): void {
      const had = new Map(this.older), was = new Map<string, Entry>();
      for (const e of this.items.all) { had.set(e.item.id, this.posOf(e)); was.set(e.item.id, e); }
      let reach: Pos | undefined;
      for (const s of this.subs) if (!reach || before(s.deep, reach)) reach = s.deep;
      const work = this.open(reach), gen = this.generation;
      this.ready = work.then(() => { if (!this.closed && gen === this.generation) this.startOver(had, was); });
      this.ready.catch((e: unknown) => log.warn(`transcript ${this.src.sid.slice(0, 8)} could not be read again`, e));
    }

    /**
     * A reader keeps its "load earlier" place, so after a reset it has to hold everything that now lies after that place: what it asks for
     * next ends there, or where what it holds starts (`held`). `had`: what any reader may hold, and where it was.
     */
    private startOver(had: ReadonlyMap<string, Pos>, was: ReadonlyMap<string, Entry>): void {
      const { said, waiting } = this.sorted();
      const gone = [...had.keys()].filter(id => !this.items.get(id));
      for (const s of [...this.subs]) {
        dropLate(s);
        let i = said.findIndex(e => !before(this.posOf(e), s.deep));
        const aligned = i >= 0 && !before(s.deep, this.posOf(said[i]!));
        if (i < 0) i = said.length;
        if (!aligned && i > 0) i--; // the record before may reach over the place
        i = wholeRecord(said, Math.min(i, pageStart(said, PAGE)));
        const mine = [...said.slice(i), ...waiting];
        // What stays can be changed in place if it keeps its order and what is new comes after it. Else all of it goes and comes again.
        let inPlace = true, fresh = false, last: Pos | undefined;
        for (const e of mine) {
          const p = had.get(e.item.id);
          if (!p || before(p, s.deep)) { fresh = true; continue; }
          if (fresh || (last && before(p, last))) { inPlace = false; break; }
          last = p;
        }
        if (inPlace) this.send(s, mine.filter(e => { const o = was.get(e.item.id); return !o || o.seq < s.from || JSON.stringify(o.item) !== JSON.stringify(e.item); }), gone);
        else { this.send(s, [], [...had.keys()]); this.send(s, mine, []); }
        const first = said[i];
        s.from = first?.seq ?? this.parser.count;
        s.held = first && this.posOf(first);
        if (s.held && before(s.held, s.deep)) s.deep = s.held;
      }
      this.older.clear();
      this.trim();
      this.watchUnfinished();
    }

    private send(s: Sub, entries: readonly Entry[], remove: string[]): void {
      for (let i = 0; i < entries.length || (i === 0 && remove.length); i += SLICE) {
        if (!this.subs.has(s)) return;
        this.rev++;
        s.cb({ source: this.src, rev: this.rev, upsert: entries.slice(i, i + SLICE).map(e => e.item), ...(i === 0 && remove.length ? { remove } : {}) });
      }
    }

    /** Messages that wait come last, and may be older than the page. */
    private sorted(): { said: Entry[]; waiting: Entry[] } {
      const waits = (e: Entry): boolean => e.item.k === 'user' && !!e.item.queued;
      return { said: this.items.all.filter(e => !waits(e)), waiting: this.items.all.filter(waits) };
    }

    private remember(id: string, p: Pos): void {
      this.older.set(id, p);
      if (this.older.size > OLDER_MAX) this.older.delete(this.older.keys().next().value!);
    }
    /** Withdrawn records that only readers still hold. */
    private olderIn(dropped: Change['dropped']): string[] {
      const out: string[] = [];
      for (const d of dropped) {
        const part = this.parts.indexOf(d.file);
        for (const [id, p] of this.older) if (p.part === part && p.offset >= d.from && p.offset < d.to) { out.push(id); this.older.delete(id); }
      }
      return out;
    }
    private trim(): void {
      if (this.items.size <= listMax * 1.3) return;
      const all = this.items.all, first = this.items.trim(listMax);
      if (!first) return;
      if (this.subs.size) for (const e of all.slice(0, all.length - this.items.size)) this.remember(e.item.id, this.posOf(e));
      this.start = this.posOf(first);
    }

    /* ---- calls on earlier pages that have not ended */

    private get lates(): boolean { for (const s of this.subs) if (s.late.length) return true; return false; }

    /** An earlier page was given to a reader: from now on a reset reaches back to it, and what still runs in it is followed. */
    gave(token: string, files: readonly string[], entries: readonly Entry[], first: Pos, end: Pos, parser: Parser): void {
      if (this.closed || !this.subs.size) return;
      const all = [...this.subs], s = all.find(x => x.token === token) ?? (all.length === 1 ? all[0] : undefined); // a token of before a reconnect
      if (!s) return;
      if (before(first, s.deep)) s.deep = first;
      if (files.length !== this.parts.length || files.some((f, i) => f !== this.parts[i])) return;
      for (const e of entries) this.remember(e.item.id, this.posOf(e));
      const open = entries.filter(e => e.item.k === 'tool' && (e.item.status === 'running' || e.item.status === 'waiting') && parser.ends(e.item.id));
      if (!open.length || s.late.length >= LATE_MAX) return;
      s.late.push({ parser, end, open: new Map(open.map(e => [e.item.id, e])), at: Date.now() });
      parser.take(); // the page says it all
      this.watchUnfinished();
      this.settle(); // what came since the page was read
    }

    /** Where what a reader was given at a reset starts. */
    heldBy(token: string): Pos | undefined { for (const s of this.subs) if (s.token === token) return s.held; return undefined; }

    /** Whether a record names something that is still open on an earlier page. */
    private forLate(l: RecordLine): boolean {
      const ids = endsOf(l.rec);
      let named = false;
      if (ids.length) for (const s of this.subs) for (const x of s.late) if (ids.some(id => x.parser.ends(id))) { named = true; x.parser.lateResult(l); }
      return named;
    }

    /** Looks up, in the files, what is said about calls that are still open on earlier pages, and about an agent's commands. */
    private settle(): void {
      if (this.settling) { this.settleAgain = true; return; }
      this.settling = true;
      void this.lookUp().catch((e: unknown) => log.warn(`transcript ${this.src.sid.slice(0, 8)}: notices could not be read`, e)).finally(() => {
        this.settling = false;
        if (this.settleAgain && !this.closed) { this.settleAgain = false; this.settle(); }
      });
    }
    private async lookUp(): Promise<void> {
      await this.ready;
      const gen = this.generation, files = this.parts, stale = (): boolean => this.closed || gen !== this.generation;
      if (stale()) return;
      if (this.src.agentId !== undefined) await endLater(this.parser, this.src, files);
      for (const s of [...this.subs]) for (const x of [...s.late]) { if (stale()) return; await endLater(x.parser, this.src, files, x.end); }
      if (!stale()) this.flush();
    }

    private tellLate(): void {
      for (const s of [...this.subs]) for (const x of [...s.late]) {
        x.parser.setLive(this.hint());
        const wait = x.at + lateMs - Date.now();
        if (wait > 0) { x.timer ??= setTimeout(() => { x.timer = undefined; if (this.subs.has(s)) this.tellLate(); }, wait); x.timer.unref(); continue; }
        this.send(s, x.parser.take().entries.filter(e => x.open.get(e.item.id) === e), []);
        for (const id of x.open.keys()) if (!x.parser.ends(id)) x.open.delete(id);
        if (!x.open.size) s.late = s.late.filter(y => y !== x);
      }
    }

    private async filesChanged(fresh = false): Promise<void> {
      try {
        await this.ready;
        const files = await paths.source(this.src, { fresh });
        if (files.length) clearInterval(this.hunt);
        if (this.closed || (files.length === this.parts.length && files.every((f, i) => f === this.parts[i]))) return;
        if (files.length < this.parts.length || this.parts.some((f, i) => files[i] !== f)) { this.reopen(); return; }
        const more = files.slice(this.parts.length);
        this.parts = files;
        for (const f of more) this.follow(f, 0);
      } catch (e) { log.warn(`transcript ${this.src.sid.slice(0, 8)}: its files could not be listed`, e); }
    }

    private posOf(e: Entry): Pos { const part = this.parts.indexOf(e.file); return { part: part < 0 ? this.parts.length : part, offset: e.offset }; }
    private mine(c: Change): Change { return within(c, this.parts, this.start); }

    /* ---- liveness */

    private hint(): LiveHint {
      const p = live.get(this.src.sid);
      if (p) seenLive.add(this.src.sid);
      const fresh = !p && !seenLive.has(this.src.sid) && Date.now() - this.grewAt < QUIET_MS;
      const up = (!!p || fresh) && (this.src.agentId === undefined || (this.agentUp ?? this.parser.info.end === undefined));
      return { up, waiting: this.src.agentId === undefined && p?.status === 'waiting', ...sinceOf(p) };
    }
    private liveChanged(): void {
      if (this.closed || !this.parser) return;
      this.flush();
    }

    /** While something is open, the agents feed knows more: which agent a call started, and whether this agent still runs. */
    private watchUnfinished(): void {
      this.watchMain();
      const want = this.subs.size > 0 && (this.src.agentId === undefined ? this.parser.openAgentCalls().length > 0 : this.parser.unfinished);
      if (want && !this.agentsWanted) {
        this.agentsWanted = true; // the first feed may come before subscribe returns
        const off = agents.subscribe(this.src.sid, f => {
          if (this.closed) return;
          if (this.src.agentId !== undefined) {
            const me = f.agents.find(a => a.id === this.src.agentId);
            this.agentUp = me ? me.status === 'running' || me.status === 'queued' : f.older ? false : undefined; // what runs is always in a feed, also in a shortened one
          } else for (const id of this.parser.openAgentCalls()) { const a = f.agents.find(x => x.itemId === id); if (a) this.parser.linkAgent(id, a.id); }
          this.flush();
        });
        if (this.agentsWanted && !this.closed) this.agentsOff = off; else off();
      } else if (!want && this.agentsWanted) { this.agentsWanted = false; this.agentsOff?.(); this.agentsOff = undefined; this.agentUp = undefined; }
      // No session file says whether this is live: look again when it has been quiet for long enough to say it is not.
      clearTimeout(this.quiet);
      this.quiet = undefined;
      if (this.parser.unfinished && !seenLive.has(this.src.sid)) {
        const wait = this.grewAt + QUIET_MS + 500 - Date.now();
        if (wait > 0) { this.quiet = setTimeout(() => this.liveChanged(), wait); this.quiet.unref(); }
      }
    }

    /** What an agent's commands end with is said in the main thread, often only there. */
    private watchMain(): void {
      const want = this.src.agentId !== undefined && this.subs.size > 0 && live.get(this.src.sid) !== undefined && (this.parser.waitingFor.size > 0 || this.lates);
      if (!want) { this.mainOff?.(); this.mainOff = undefined; return; }
      if (this.mainOff) return;
      const following: Follower[] = [];
      let off = false;
      this.mainOff = () => { off = true; for (const f of following) f.stop(); };
      void (async () => {
        for (const file of await paths.source({ sid: this.src.sid })) {
          const mark = await markOf(file);
          if (off || !mark) continue;
          following.push(follow(file, { from: mark.at, mark, want: isNoticeLine, onRecords: batch => { if (batch.length && !off) this.settle(); }, onReset: () => { if (!off) this.settle(); } }));
        }
        if (!off) this.settle(); // what came before this began to follow
      })().catch((e: unknown) => log.warn(`transcript ${this.src.sid.slice(0, 8)}: its main thread could not be followed`, e));
    }

    /* ---- output */

    /** Sizes of images on disk, so that the browser can keep room for them. */
    private measure(entries: readonly Entry[]): void {
      const work = entries.filter(e => unmeasured(e.item).length > 0);
      if (!work.length) return;
      void measureAll(media, work.map(e => e.item)).then(() => {
        if (this.closed) return;
        const still = work.filter(e => this.items.get(e.item.id) === e);
        if (still.length) this.emit(still, []);
      });
    }

    private emit(entries: readonly Entry[], remove: string[]): void {
      this.rev++;
      for (const s of [...this.subs]) {
        const mine = entries.filter(e => e.seq >= s.from).map(e => e.item);
        if (mine.length || remove.length) s.cb({ source: this.src, rev: this.rev, upsert: mine, ...(remove.length ? { remove } : {}) });
      }
    }

    private flush(): void {
      this.parser.setLive(this.hint());
      const c = this.parser.take();
      if (c.entries.length || c.remove.length || c.dropped.length) {
        const old = c.entries.filter(e => before(this.posOf(e), this.start)); // no longer kept, but maybe still on someone's screen
        const { upsert, remove } = this.items.apply(this.mine(c));
        const gone = [...remove, ...c.remove.filter(id => this.older.delete(id)), ...this.olderIn(c.dropped)];
        if (upsert.length || gone.length || old.length) this.emit([...old, ...upsert], gone);
        this.measure(upsert);
        this.trim();
      }
      if (this.lates) this.tellLate();
      this.watchUnfinished();
    }

    page(limit: number, token?: string): { page: TranscriptPage; from: number; at: Pos } {
      const { said, waiting } = this.sorted();
      const i = pageStart(said, limit), shown = said.slice(i), first = shown[0];
      const at = i > 0 && first ? this.posOf(first) : this.start, hasEarlier = before(ZERO, at);
      const items = [...shown, ...waiting].map(e => e.item);
      return { page: { source: this.src, items, hasEarlier, ...(hasEarlier ? { earlierCursor: cursorOf(at, token) } : {}), rev: this.rev }, from: first?.seq ?? waiting[0]?.seq ?? 0, at };
    }
    waiting(): Item[] { return this.sorted().waiting.map(e => e.item); }
    /** Whether everything there is, is here. */
    get whole(): boolean { return !before(ZERO, this.start); }
    get size(): number { return this.items.size; }
    entry(id: string): Entry | undefined { return this.items.get(id); }
    hintNow(): LiveHint { return this.hint(); }

    subscribe(cb: (d: TranscriptDelta) => void, limit: number): { page: TranscriptPage; unsub: Unsub } {
      const token = `${RUN}${(++tokens).toString(36)}`;
      const { page, from, at } = this.page(limit, token);
      const sub: Sub = { token, cb, from, deep: at, late: [] };
      this.subs.add(sub);
      this.hold();
      this.watchUnfinished();
      return {
        page,
        unsub: () => {
          if (!this.subs.delete(sub)) return;
          dropLate(sub);
          if (this.subs.size || this.closed) return;
          this.older.clear();
          this.watchUnfinished();
          this.release();
        },
      };
    }

    /* ---- life */

    hold(): void { clearTimeout(this.timer); this.timer = undefined; this.usedAt = Date.now(); }
    release(): void {
      this.usedAt = Date.now();
      if (this.subs.size || this.users || this.closed) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.close(), idleMs);
      this.timer.unref();
      const idle = [...sources.values()].filter(s => !s.subs.size && !s.users).sort((a, b) => a.usedAt - b.usedAt);
      for (const s of idle.slice(0, Math.max(0, idle.length - IDLE_MAX))) s.close();
    }
    close(): void {
      if (this.closed) return;
      this.over = true;
      clearTimeout(this.timer);
      clearTimeout(this.quiet);
      clearInterval(this.hunt);
      this.agentsOff?.();
      this.mainOff?.();
      for (const s of this.subs) dropLate(s);
      for (const u of this.unsubs) u();
      for (const f of this.followers.splice(0)) f.stop();
      this.subs.clear();
      if (sources.get(this.key) === this) sources.delete(this.key);
    }
  }

  function dropLate(s: Sub): void { for (const x of s.late.splice(0)) clearTimeout(x.timer); }

  /** Opens the source if nobody has it open, and uses it before anything else can close it. */
  async function using<T>(src: SourceRef, fn: (s: Source) => T): Promise<T> {
    if (stopped) throw new HttpError(503, 'stopping', 'The server is stopping.');
    const key = keyOf(src);
    let s = sources.get(key);
    if (!s) sources.set(key, (s = new Source(src.agentId === undefined ? { sid: src.sid } : { sid: src.sid, agentId: src.agentId })));
    s.hold();
    s.users++;
    try {
      for (let r: Promise<void> | undefined; r !== s.ready;) { r = s.ready; await r; } // a reset may have started another read
      if (stopped) throw new HttpError(503, 'stopping', 'The server is stopping.');
    } catch (e) { s.users--; s.close(); throw e; }
    s.users--;
    try { return fn(s); } finally { s.release(); }
  }

  /* -------------------------------------------------------- earlier pages */

  const hintFor = async (src: SourceRef): Promise<LiveHint> => {
    const open = sources.get(keyOf(src));
    if (open) { await open.ready; return open.hintNow(); }
    const p = await live.fresh(src.sid);
    return { up: !!p, waiting: src.agentId === undefined && p?.status === 'waiting', ...sinceOf(p) };
  };

  async function earlier(src: SourceRef, cursor: string, limit: number): Promise<TranscriptPage> {
    const at = posOf(cursor);
    if (!at) throw new HttpError(400, 'bad-cursor', 'That place in the transcript is not known.');
    const open = sources.get(keyOf(src));
    if (open) await open.ready;
    const held = at.token ? open?.heldBy(at.token) : undefined;
    const files = await paths.source(src);
    const empty: TranscriptPage = { source: src, items: [], hasEarlier: false, rev: sources.get(keyOf(src))?.rev ?? 0 };
    if (!files.length) return empty;
    let end: Pos = at.pos.part < files.length ? at.pos : { part: files.length - 1, offset: Number.MAX_SAFE_INTEGER }; // there were more files once
    if (held && before(held, end)) end = held;
    const [hint, tasks] = await Promise.all([hintFor(src), src.agentId === undefined ? tasksOf(src.sid) : []]);
    for (let round = 0; round < 6; round++) {
      const { start, warm } = await findStart(files, end, limit);
      const parser = new Parser(context(src, { tasks: () => tasks })), stop: Pos = end;
      let crossed = !before(warm, start);
      for (let part = warm.part; part <= stop.part; part++) {
        await readRecords(files[part]!, {
          from: part === warm.part ? warm.offset : 0, ...(part === stop.part ? { to: stop.offset } : {}), want: wantLine,
          onRecord: l => {
            if (!crossed && !before({ part, offset: l.offset }, start)) { crossed = true; parser.boundary(); }
            parser.push(l);
          },
        });
      }
      const drops = await ahead(parser, src, files, stop);
      parser.setLive(hint);
      const list = new ItemList(), change = within(parser.take(), files, start, stop);
      list.apply({ ...change, dropped: [...change.dropped, ...drops] });
      const entries = list.all.filter(e => !(e.item.k === 'user' && e.item.queued));
      if (!entries.length && before(ZERO, start)) { end = start; limit *= 2; continue; }
      const i = pageStart(entries, limit), first = i > 0 ? { part: files.indexOf(entries[i]!.file), offset: entries[i]!.offset } : start;
      const hasEarlier = before(ZERO, first);
      const shown = entries.slice(i);
      await soon(measureAll(media, shown.map(e => e.item)), MEASURE_MS);
      if (at.token) sources.get(keyOf(src))?.gave(at.token, files, shown, first, stop, parser);
      return { ...empty, items: shown.map(e => e.item), hasEarlier, ...(hasEarlier ? { earlierCursor: cursorOf(first, at.token) } : {}) };
    }
    return { ...empty, hasEarlier: true, earlierCursor: cursorOf(end, at.token) };
  }

  /** Results, notices and retries that come after a page and change what is in it. */
  async function ahead(parser: Parser, src: SourceRef, files: readonly string[], from: Pos): Promise<Change['dropped']> {
    let prompt = false, lines = 0, bytes = 0;
    for (let part = from.part; part < files.length; part++) {
      const start = part === from.part ? from.offset : 0;
      let enough = false;
      const r = await readRecords(files[part]!, {
        from: start, to: start + RESULT_BYTES, want: wantLine,
        onRecord: l => {
          if (!parser.openCalls && (prompt || ++lines > 400 || bytes + l.offset - start > AHEAD_BYTES)) { enough = true; return false; }
          parser.push(l);
          if (l.rec.type === 'user' && (l.rec.promptSource !== undefined || l.rec.origin?.kind === 'human')) prompt = true;
          return undefined;
        },
      });
      bytes += r.end - start;
      if (enough || bytes >= RESULT_BYTES) break;
    }
    await endLater(parser, src, files, from);
    const drops: Change['dropped'] = []; // prompts that were withdrawn anywhere
    for (const file of files) for (const d of (await indexOf(file))?.drops ?? []) drops.push({ file, ...d });
    return drops;
  }

  /** What ended after a place. The commands of an agent end in the main thread, wherever that is: often it is not told, or ends before it is. */
  async function endLater(parser: Parser, src: SourceRef, files: readonly string[], from?: Pos): Promise<void> {
    const look = async (file: string, offset: number): Promise<void> => {
      if (!parser.waitingFor.size) return;
      const ix = await indexOf(file);
      const found = [...parser.waitingFor.keys()].flatMap(id => ix?.notices.get(id)?.find(x => x.offset >= offset) ?? []);
      for (const n of found.sort((a, b) => a.offset - b.offset)) parser.applyNotice(n.n, n.ts); // something may be known under several ids: the first word counts
    };
    if (from) for (let part = from.part; part < files.length; part++) await look(files[part]!, part === from.part ? from.offset : 0);
    if (src.agentId !== undefined && parser.waitingFor.size) for (const file of await paths.source({ sid: src.sid })) await look(file, 0);
  }

  const indexes = new Map<string, FileIndex>();
  async function indexOf(file: string): Promise<FileIndex | undefined> {
    let ix = indexes.get(file);
    if (ix) indexes.delete(file); else ix = new FileIndex(file);
    indexes.set(file, ix); // most recently used last
    if (indexes.size > 64) indexes.delete(indexes.keys().next().value!);
    try { await ix.update(); return ix; } catch { return undefined; }
  }

  /* -------------------------------------------------------- derived feeds */

  async function peek(src: SourceRef): Promise<SourceInfo | undefined> {
    const files = await paths.source(src);
    if (!files.length) return undefined;
    const parser = new Parser(context(src));
    for (const l of await tailHelpers.last(files.at(-1)!, 12, { want: wantLine, maxBytes: 256 << 10 })) parser.push(l);
    const first = (await tailHelpers.first(files[0]!, 2, { want: wantLine, maxBytes: 1 << 20 })).map(l => tsOf(l.rec.timestamp)).find(Boolean);
    return { ...parser.info, models: [...parser.info.models], toolCalls: 0, ...(first ? { firstTs: first } : {}) };
  }

  async function parseSource(src: SourceRef): Promise<Item[]> {
    const files = await paths.source(src);
    const parser = new Parser(context(src, { extras: true })), list = new ItemList();
    for (const f of files) await readRecords(f, { want: wantLine, onRecord: l => { parser.push(l); } });
    await endLater(parser, src, files);
    parser.setLive(await hintFor(src));
    list.apply(parser.take());
    return list.all.map(e => e.item);
  }

  function onItems(src: SourceRef, cb: (items: Item[], info: SourceInfo, x: { caughtUp: boolean; reset: boolean }) => void): Unsub {
    let parser = new Parser(context(src, { extras: true }));
    let files: string[] = [], followers: Follower[] = [], caughtUp = false, off = false, reset = false, generation = 0;
    const say = (): void => {
      if (off) return;
      const p = live.get(src.sid);
      parser.setLive({ up: !!p && (src.agentId === undefined || parser.info.end === undefined), waiting: src.agentId === undefined && p?.status === 'waiting', ...sinceOf(p) });
      const c = parser.take(), first = reset;
      reset = false;
      cb(c.entries.map(e => e.item), parser.info, { caughtUp, reset: first });
    };
    const read = (i: number): void => {
      const gen = generation, file = files[i];
      if (file === undefined) { caughtUp = true; say(); return; }
      let here = false;
      followers.push(follow(file, {
        want: wantLine, background: true,
        onRecords: (batch, end) => {
          if (off || gen !== generation) return;
          for (const l of batch) parser.push(l);
          const done = end && !here;
          if (done) here = true;
          if (done && files[i + 1] === undefined) caughtUp = true;
          if (batch.length || (done && caughtUp)) say();
          if (done && files[i + 1] !== undefined) read(i + 1);
        },
        onReset: () => { if (!off && gen === generation) restart(); },
        onError: e => log.error(`feed of ${src.sid.slice(0, 8)}: a change could not be applied`, e),
      }));
    };
    const restart = (): void => {
      generation++;
      for (const f of followers.splice(0)) f.stop();
      parser = new Parser(context(src, { extras: true }));
      caughtUp = false; reset = true;
      read(0);
    };
    const look = async (): Promise<void> => {
      try {
        const now = await paths.source(src);
        if (off) return;
        const had = files;
        if (now.length === had.length && now.every((f, i) => f === had[i])) { if (!now.length && !caughtUp) { caughtUp = true; say(); } return; }
        files = now;
        if (!had.length) { caughtUp = false; read(0); return; }
        if (had.some((f, i) => now[i] !== f)) restart();
        else if (caughtUp) { caughtUp = false; read(had.length); } // else: the file being read goes on to it
      } catch (e) { log.warn(`files of ${src.sid.slice(0, 8)} could not be listed`, e); }
    };
    const unsubs = [paths.onChange(src.sid, () => void look()), live.onChange(src.sid, () => { if (parser.unfinished && caughtUp) say(); })];
    const stop = (): void => {
      if (off) return;
      off = true;
      feeds.delete(stop);
      for (const u of unsubs) u();
      for (const f of followers.splice(0)) f.stop();
    };
    feeds.add(stop);
    void live.fresh(src.sid).then(look, look);
    return stop;
  }

  const deps: TranscriptDeps = {
    config, log, media, models, paths, live, tail: tailHelpers, parseSource, peek, onItems,
    display: (p, cwd) => displayPath(p, { home: config.home, ...(cwd ? { cwd } : {}) }),
  };
  const agents: AgentsModule = (o.makeAgents ?? makeAgents)(deps);
  const made: MadeModule = (o.makeMade ?? (d => makeMade(d, { versionsBytes: o.versionsBytes })))(deps);
  const activity = makeActivity(deps);

  /* ------------------------------------------------------------- one item */

  async function item(src: SourceRef, itemId: string): Promise<ItemDetail | null> {
    if (itemId.length > 200 || !valid(src)) return null;
    const files = await paths.source(src);
    if (!files.length) return null;
    const open = sources.get(keyOf(src));
    if (open) await open.ready;
    const known = open?.entry(itemId)?.item;
    const simple = (): ItemDetail | null => (known ? { item: known, input: null, output: known.k === 'event' ? known.text : '', outputTruncated: false } : null);
    if (/^(?:model|mode|next|todo|q|at):/.test(itemId)) return simple();

    const needle = itemId.replace(/\.\d+$|:out$/, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{5,}$/.test(needle)) return simple();
    const lines: RecordLine[] = [];
    for (const f of files) for (const at of await findLines(f, needle, 40)) {
      await readRecords(f, { from: at, keep: ITEM_BYTES, onRecord: l => { lines.push(l); return false; } });
      if (lines.length >= 40) break;
    }
    const line = lines.find(l => l.rec.uuid === needle) ?? lines.find(l => l.rec.type === 'assistant' && blocksOf(l.rec).some(b => b.id === needle));
    if (!line) return simple();

    const tasks = src.agentId === undefined ? await tasksOf(src.sid) : [];
    const parser = new Parser(context(src, { caps: FULL, tasks: () => tasks }));
    const answered = lines.some(l => l.rec.type === 'user' && blocksOf(l.rec).some(b => b.tool_use_id === needle));
    const here: Pos = { part: files.indexOf(line.file), offset: line.offset + line.length + 1 };
    await readRecords(line.file, { from: await startBefore(line.file, line.offset), to: line.offset, want: wantLine, onRecord: l => { parser.push(l); } }); // what it builds on
    parser.boundary();
    parser.push(line);
    if (line.rec.uuid !== needle && !answered) await ahead(parser, src, files, here); // a call: what came after says whether it still runs
    else {
      let n = 0; // where its pictures came from is said right after it
      if (line.rec.type !== 'assistant') await readRecords(line.file, { from: here.offset, want: wantLine, onRecord: l => {
        if (l.rec.type === 'assistant' || (l.rec.type === 'user' && l.rec.isMeta !== true) || ++n > 12) return false;
        parser.push(l);
        return undefined;
      } });
      const more = lines.filter(l => l !== line), result = (l: RecordLine): boolean => l.rec.type === 'user' && blocksOf(l.rec).some(b => b.tool_use_id === needle);
      for (const l of more) if (result(l)) parser.push(l);
      await endLater(parser, src, files, here); // the first word about its end counts, and that may not name it
      for (const l of more) if (!result(l)) parser.push(l);
    }
    parser.setLive(await hintFor(src));
    const again = parser.take().entries.find(e => e.item.id === itemId)?.item;
    const it = again ?? known;
    if (!it) return null;
    if (again && known) { // who has followed it all knows more of it, only not in full
      again.ts = known.ts;
      if (again.k === 'tool' && known.k === 'tool') Object.assign(again, { title: known.title, status: known.status, durMs: known.durMs, media: known.media, ...(known.agentId ? { agentId: known.agentId } : {}) });
      else if (again.k === 'user' && known.k === 'user') again.media = known.media;
      else if (again.k === 'event' && known.k === 'event') again.text = known.text;
    }

    const full = async (): Promise<{ input: unknown; output: string; truncated: boolean }> => {
      switch (it.k) {
        case 'tool': case 'question': {
          const use = blocksOf(line.rec).find(b => b.id === needle);
          const res = lines.find(l => l.rec.type === 'user' && blocksOf(l.rec).some(b => b.type === 'tool_result' && b.tool_use_id === needle));
          const input = strip(use?.input ?? null);
          if (!res) return { input, output: '', truncated: false }; // a foreground command keeps its output to itself until it ends
          const block = blocksOf(res.rec).find(b => b.tool_use_id === needle)!;
          return { input, ...(await output(src.sid, res.rec, block, it.k === 'tool' && it.status === 'running')) };
        }
        case 'user': {
          const raw = line.rec.type === 'attachment' ? line.rec.attachment?.prompt : line.rec.message?.content, c = commandOf(line.rec);
          const words = c ? `${c.name} ${c.args}` : unwrapHarness(ownWords(raw)).text, { pasted } = pastedParts(words);
          return { input: { text: words, pasted: pasted.map(p => ({ id: p.id, text: p.text })) }, output: '', truncated: false };
        }
        case 'shell': {
          const cmd = between(String(line.rec.message?.content ?? ''), 'bash-input');
          const out = lines.map(l => l.rec.message?.content).find((c): c is string => typeof c === 'string' && c.startsWith('<bash-std'));
          return { input: { command: cmd }, output: out ? [between(out, 'bash-stdout'), between(out, 'bash-stderr')].filter(Boolean).join('\n') : '', truncated: false };
        }
        case 'say': return { input: null, output: it.md, truncated: false };
        case 'thinking': return { input: null, output: it.text ?? '', truncated: false };
        case 'event': {
          const c = it.event === 'command' ? commandOf(line.rec) : null;
          return { input: c ? { command: c.name, args: c.args } : null, output: await eventText(line, lines) ?? it.text, truncated: false };
        }
        default: return { input: null, output: '', truncated: false };
      }
    };
    const [f] = await Promise.all([full(), soon(measureAll(media, [it]), MEASURE_MS)]);
    const text = clean(f.output), cut = Buffer.byteLength(text) > ITEM_BYTES;
    return { item: it, input: f.input, output: cut ? Buffer.from(text).subarray(0, ITEM_BYTES).toString('utf8') : text, outputTruncated: f.truncated || cut };
  }

  async function output(sid: string, rec: Rec, block: Rec, running: boolean): Promise<{ output: string; truncated: boolean }> {
    const r = rec.toolUseResult as Rec | string | undefined;
    const text = resultTextOf(block.content);
    const recorded = (typeof r === 'object' && typeof r?.persistedOutputPath === 'string' ? r.persistedOutputPath : undefined) ?? persistedOutput(text)?.path;
    if (recorded) {
      const file = await paths.toolResult(sid, recorded);
      if (file) return readHead(file, ITEM_BYTES);
      const p = persistedOutput(text);
      return { output: typeof r === 'object' && typeof r?.stdout === 'string' && r.stdout ? uncut(r.stdout) : p?.preview ?? uncut(text), truncated: true };
    }
    if (running || (typeof r === 'object' && typeof r?.backgroundTaskId === 'string')) {
      const id = typeof r === 'object' && r ? String(r.backgroundTaskId ?? r.taskId ?? '') : '';
      const file = id ? await taskOutput(sid, id) : null;
      if (file) return readHead(file, ITEM_BYTES, true);
    }
    if (typeof r === 'object' && r && typeof r.stdout === 'string' && block.is_error !== true) {
      const both = [r.stdout, typeof r.stderr === 'string' ? r.stderr : ''].filter(Boolean);
      if (both.length) return { output: both.map(uncut).join('\n'), truncated: both.some(s => s.length !== uncut(s).length) };
    }
    return { output: uncut(text), truncated: uncut(text).length !== text.length };
  }

  /** A command moved to the background writes here while it runs. */
  async function taskOutput(sid: string, id: string): Promise<string | null> {
    if (!/^[a-z0-9]{4,40}$/i.test(id)) return null;
    const root = `/tmp/claude-${process.getuid?.() ?? 0}`;
    try {
      for (const slug of await fsp.readdir(root)) {
        const file = path.join(root, slug, sid, 'tasks', `${id}.output`);
        try { if ((await fsp.lstat(file)).isFile()) return file; } catch { /* not there */ }
      }
    } catch { /* no such folder */ }
    return null;
  }
  async function eventText(line: RecordLine, lines: RecordLine[]): Promise<string | undefined> {
    const r = line.rec;
    if (r.type === 'system' && r.subtype === 'compact_boundary') {
      let found: string | undefined, n = 0;
      await readRecords(line.file, { from: line.offset, want: wantLine, keep: ITEM_BYTES, onRecord: l => {
        if (l.rec.isCompactSummary === true) { found = ownWords(l.rec.message?.content); return false; }
        return ++n > 12 ? false : undefined;
      } });
      return found;
    }
    const from = r.origin ?? r.attachment?.origin;
    if (typeof from?.body === 'string') return uncut(from.body);
    const raw = r.type === 'attachment' ? r.attachment?.prompt ?? r.attachment?.content : r.message?.content ?? r.content;
    if (typeof raw === 'string') {
      const n = parseNotice(raw);
      if (n) return [n.summary, n.result].filter(Boolean).join('\n\n');
      if (/^\s*<command-/.test(raw)) {
        const out = lines.map(l => l.rec.message?.content ?? l.rec.content).find((c): c is string => typeof c === 'string' && c.trimStart().startsWith('<local-command-std'));
        return out ? between(out, 'local-command-stdout') || between(out, 'local-command-stderr') : '';
      }
      return uncut(raw);
    }
    return Array.isArray(raw) ? ownWords(raw) : undefined;
  }

  const limitOf = (n: number | undefined): number => (n === undefined || !Number.isFinite(n) ? PAGE : Math.min(MAX_PAGE, Math.max(10, Math.floor(n))));

  return {
    deps,
    async page(src, opts = {}) {
      if (!valid(src)) return { source: src, items: [], hasEarlier: false, rev: 0 };
      const limit = limitOf(opts.limit);
      if (opts.before !== undefined) return earlier(src, opts.before, limit);
      const r = await using(src, s => ({ page: s.page(limit).page, more: limit > s.size && !s.whole, waiting: s.waiting() }));
      if (!r.more) return r.page;
      // More than is kept: the end of the file as one earlier page.
      const files = await paths.source(src), last = files[files.length - 1], size = last ? (await fsp.stat(last)).size : 0;
      if (!last) return r.page;
      const p = await earlier(src, cursorOf({ part: files.length - 1, offset: size }), limit);
      return { ...p, items: [...p.items, ...r.waiting], rev: r.page.rev };
    },
    async subscribe(src, cb) { return using(src, s => s.subscribe(cb, PAGE)); },
    item,
    agents: sid => agents.feed(sid),
    subscribeAgents: (sid, cb) => agents.subscribe(sid, cb),
    made: sid => made.feed(sid),
    forgetVersions() { made.forgetVersions?.(); },
    trimVersions() { made.trimVersions?.(); },
    subscribeMade: (sid, cb) => made.subscribe(sid, cb),
    activity: sid => activity.spans(sid),
    stop() {
      if (stopped) return;
      stopped = true;
      for (const s of [...sources.values()]) s.close();
      agents.stop?.();
      made.stop?.();
      for (const f of [...feeds]) f();
      paths.stop();
      live.stop();
    },
  };
}

/* ------------------------------------------------------------------ pieces */

const measured = new WeakSet<MediaRef>();
const unmeasured = (it: Item): MediaRef[] => (it.k === 'tool' || it.k === 'user' ? it.media.filter(m => m.origin === 'file' && m.w === undefined && !measured.has(m)) : []);
async function measureAll(media: MediaService, items: readonly Item[]): Promise<void> {
  const refs = items.flatMap(unmeasured);
  for (const r of refs) measured.add(r);
  await Promise.all(refs.map(r => media.measure(r).catch(() => r)));
}
const soon = (work: Promise<unknown>, ms: number): Promise<void> => new Promise(resolve => { const t = setTimeout(resolve, ms); const done = (): void => { clearTimeout(t); resolve(); }; work.then(done, done); });

/** Where a whole file says something about an earlier part of it: notices, and prompts that replace another. Grows with the file. */
class FileIndex {
  notices = new Map<string, { offset: number; n: Notice; ts: number }[]>(); // by the ids a notice names
  drops: { from: number; to: number }[] = [];
  private mark: FileMark | undefined; // at the end of what was read
  private seen = ''; // size and time then
  private prompts = new Map<string, { offset: number; answered: boolean }>();
  private last: { answered: boolean } | undefined;
  private running: Promise<void> | undefined;
  private next: Promise<void> | undefined;

  constructor(private readonly file: string) {}

  /** Up to what is in the file at the time of the call. */
  update(): Promise<void> {
    if (this.running) return (this.next ??= this.running.catch(() => { /* the next one tries again */ }).then(() => { this.next = undefined; return this.update(); }));
    return (this.running = this.read().finally(() => { this.running = undefined; }));
  }

  private async read(): Promise<void> {
    const st = await fsp.stat(this.file), seen = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (seen === this.seen) return;
    if (this.mark && !(await sameFile(this.file, this.mark))) { this.mark = undefined; this.notices.clear(); this.drops = []; this.prompts.clear(); this.last = undefined; }
    const r = await readRecords(this.file, {
      from: this.mark?.at ?? 0, keep: 8192, mark: true,
      want: h => {
        if (h.startsWith('{"type":"')) return isNoticeLine(h) && h.includes('"enqueue"');
        const k = kindOf(h);
        if (k === 'answer' && this.last) this.last.answered = true;
        if (k === 'answer') return h.includes('"name":"TaskStop"') || h.includes('"name":"KillShell"') || h.includes('"name":"Workflow"');
        return k === 'prompt' || k === 'other' || h.includes('"type":"queued_command"');
      },
      onRecord: l => { this.add(l); },
    });
    this.mark = r.mark;
    this.seen = seen;
  }

  private add(l: RecordLine): void {
    const r = l.rec, ts = tsOf(r.timestamp);
    if (r.type === 'assistant') {
      for (const b of blocksOf(r)) { // a task that was stopped, a run that was started again
        for (const id of stoppedBy(b)) this.note(id, { offset: l.offset, n: { taskId: id, status: 'stopped' }, ts });
      }
      return;
    }
    const text: unknown = r.type === 'queue-operation' ? r.content : r.type === 'attachment' ? r.attachment?.prompt : r.message?.content;
    const origin = r.origin ?? r.attachment?.origin;
    const n = typeof text === 'string' && origin?.kind !== 'human' ? parseNotice(uncut(text)) : null; // a person may quote one
    if (n && (n.status || !n.event)) { for (const id of [n.toolUseId, n.taskId]) if (id) this.note(id, { offset: l.offset, n, ts }); return; }
    if (origin?.handback === true) { const id = String(origin.senderTaskId ?? origin.from ?? ''); if (id) this.note(id, { offset: l.offset, n: { taskId: id, status: 'completed', result: String(origin.body ?? '') }, ts }); return; }
    if (r.type !== 'user' || !isPrompt(r)) return;
    const parent = typeof r.parentUuid === 'string' ? r.parentUuid : '', before = this.prompts.get(parent);
    if (before && (parent || !before.answered)) this.drops.push({ from: before.offset, to: l.offset });
    const me = { offset: l.offset, answered: false };
    this.prompts.set(parent, me);
    this.last = me;
  }
  private note(id: string, x: { offset: number; n: Notice; ts: number }): void {
    const { status, summary, result, event } = x.n; // heads only, and not the line they came from
    x = { ...x, n: { taskId: own(id), status: status && own(status), summary: summary && own(cutAt(summary, 400)), result: result && own(cutAt(result, 5000)), event: event && own(cutAt(event, 400)) } };
    const list = this.notices.get(id); if (!list) this.notices.set(id, [x]); else if (list.length < 8) list.push(x);
  }
}

const isNoticeLine = (head: string): boolean => head.startsWith('{"type":"queue-operation"') && head.includes('<task-notification>');
/** Tasks and runs a call takes from whoever started them. */
function stoppedBy(b: Rec): string[] {
  const id: unknown = b.name === 'TaskStop' ? b.input?.task_id ?? b.input?.shell_id : b.name === 'KillShell' ? b.input?.shell_id : b.name === 'Workflow' ? b.input?.resumeFromRunId : undefined;
  return typeof id === 'string' && id ? [id] : [];
}
/** The ids of everything a record says has ended. */
function endsOf(r: Rec): string[] {
  const out: unknown[] = [];
  const notice = (t: unknown): void => { const n = typeof t === 'string' ? parseNotice(uncut(t)) : null; if (n) out.push(n.toolUseId, n.taskId); };
  const origin = r.origin ?? r.attachment?.origin;
  if (origin?.handback === true) out.push(origin.senderTaskId, origin.from);
  if (r.type === 'queue-operation') notice(r.content);
  else if (r.type === 'attachment') { notice(r.attachment?.prompt); if (r.attachment?.type === 'task_status') out.push(r.attachment.taskId); }
  else if (r.type === 'assistant') for (const b of blocksOf(r)) out.push(...stoppedBy(b));
  else if (r.type === 'user') { notice(r.message?.content); for (const b of blocksOf(r)) if (b.type === 'tool_result') out.push(b.tool_use_id); }
  return out.filter((x): x is string => typeof x === 'string' && x !== '');
}

/** When the process took the session up. It may have been started before: Claude's daemon keeps spare ones. */
const sinceOf = (p: LiveProc | undefined): { since?: number } => { const t = Math.max(p?.procStart ?? 0, p?.startedAt ?? 0); return t ? { since: t } : {}; };

/** Ids become parts of paths. */
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const valid = (s: SourceRef): boolean => PLAIN.test(s.sid) && (s.agentId === undefined || PLAIN.test(s.agentId));
const pause = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms).unref(); });

/** The part of a change that lies in [start, end), and messages that still wait if asked. */
function within(c: Change, files: readonly string[], start: Pos, end?: Pos, waiting = false): Change {
  const at = new Map(files.map((f, i) => [f, i]));
  const pos = (e: Entry): Pos => ({ part: at.get(e.file) ?? files.length, offset: e.offset });
  return { ...c, entries: c.entries.filter(e => { const p = pos(e); return (waiting && e.item.k === 'user' && !!e.item.queued) || (!before(p, start) && (!end || before(p, end))); }) };
}

const blocksOf = (r: Rec): Rec[] => (Array.isArray(r.message?.content) ? (r.message.content as unknown[]).filter((b): b is Rec => b !== null && typeof b === 'object') : []);

function between(raw: string, tag: string): string {
  const i = raw.indexOf(`<${tag}>`);
  if (i < 0) return '';
  const j = raw.lastIndexOf(`</${tag}>`);
  return uncut(j < 0 ? raw.slice(i + tag.length + 2) : raw.slice(i + tag.length + 2, j));
}

/** A value for the browser: cut strings lose their mark, image data goes. */
function strip(v: unknown): unknown {
  if (typeof v === 'string') return uncut(v);
  if (Array.isArray(v)) return v.map(strip);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strip(x)]));
  return v;
}

async function readHead(file: string, max: number, tail = false): Promise<{ output: string; truncated: boolean }> {
  const fh = await openFile(file);
  if (!fh) return { output: '', truncated: false };
  try {
    const { size } = await fh.stat(), n = Math.min(size, max);
    const b = Buffer.alloc(n);
    const { bytesRead } = await fh.read(b, 0, n, tail ? size - n : 0);
    return { output: b.toString('utf8', 0, bytesRead).replace(/�{1,3}$/, ''), truncated: size > n };
  } finally { await fh.close(); }
}

/** Starts of the lines that contain `needle`. */
export async function findLines(file: string, needle: string, max: number): Promise<number[]> {
  const fh = await openFile(file);
  if (!fh) return [];
  const want = Buffer.from(needle), out: number[] = [];
  try {
    const buf = Buffer.allocUnsafe(512 * 1024);
    let at = 0, lineStart = 0, carry = 0; // carry: bytes kept from the last slice, for a match across the border
    for (;;) {
      const { bytesRead } = await fh.read(buf, carry, buf.length - carry, at + carry);
      if (bytesRead === 0) break;
      const end = carry + bytesRead, b = buf.subarray(0, end);
      let i = 0;
      while ((i = b.indexOf(want, i)) >= 0) {
        const nl = b.lastIndexOf(0x0a, i);
        const start = nl >= 0 ? at + nl + 1 : lineStart;
        if (out[out.length - 1] !== start) out.push(start);
        if (out.length >= max) return out;
        const next = b.indexOf(0x0a, i);
        if (next < 0) { i = end; break; }
        i = next + 1;
      }
      const keep = Math.min(want.length - 1, end), lastNl = b.lastIndexOf(0x0a, end - keep - 1 >= 0 ? end - keep - 1 : 0);
      if (lastNl >= 0 && lastNl < end - keep) lineStart = at + lastNl + 1;
      b.copyWithin(0, end - keep, end);
      at += end - keep;
      carry = keep;
    }
    return out;
  } finally { await fh.close(); }
}
