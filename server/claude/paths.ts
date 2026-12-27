// Where Claude Code keeps things. A session's files are found by its id across all project folders, never through its cwd: the main
// transcript stays under the folder it was started in, while later files follow the session into worktrees.
//
// The index is a cache of folder listings. A listing is read again when the folder's mtime changed, so new files and new project
// folders are noticed at the next question without watching anything. `onChange` watches the few folders of one session.

import { execFile } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pidAlive } from '../alive.ts';
import { firstRecords } from './tail.ts';
import { procStartOf, tsOf, type AgentFiles, type LiveProc, type Liveness, type MainFile, type Paths, type SessionFiles, type WorkflowFiles } from './transcript.ts';

/* ----------------------------------------------------------------- display */

/** `/private/tmp` and `/tmp` are one folder on macOS. */
export const samePath = (p: string): string => p.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '');

export function displayPath(p: string, o: { home?: string; cwd?: string } = {}): string {
  if (o.cwd) {
    const rel = path.relative(samePath(o.cwd), samePath(p));
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return rel;
  }
  const home = o.home ?? os.homedir();
  if (home && home !== '/') {
    if (p === home) return '~';
    if (p.startsWith(home + path.sep)) return `~${p.slice(home.length)}`;
  }
  return p;
}

/** Absolute and normalized, resolved against the record's own cwd. */
export function resolvePath(p: string, cwd: string | undefined, home?: string): string {
  if (p === '~') return home ?? os.homedir();
  if (p.startsWith('~/')) return path.join(home ?? os.homedir(), p.slice(2));
  if (path.isAbsolute(p)) return path.normalize(p);
  return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, p) : path.normalize(p);
}

/** Project folder name of a cwd. */
export const slugOf = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-');

/* ----------------------------------------------------------- folder listings */

interface Entry { name: string; dir: boolean }
interface Listing { mtimeMs: number; readAt: number; checkedAt: number; entries: Entry[] }

const NOTHING: Entry[] = []; // a folder that is not there, always the same
class DirCache {
  private readonly dirs = new Map<string, Listing>();
  private readonly pending = new Map<string, Promise<Entry[]>>();

  /** Entries of a folder, [] when there is none. `maxAge`: do not even stat when it was checked that recently. */
  list(dir: string, maxAge: number): Promise<Entry[]> {
    const l = this.dirs.get(dir);
    if (l && Date.now() - l.checkedAt < maxAge) return Promise.resolve(l.entries);
    const running = this.pending.get(dir);
    if (running) return running;
    const p = this.look(dir, l).finally(() => this.pending.delete(dir));
    this.pending.set(dir, p);
    return p;
  }

  private async look(dir: string, l: Listing | undefined): Promise<Entry[]> {
    const now = Date.now();
    let mtimeMs: number;
    try { mtimeMs = (await fsp.stat(dir)).mtimeMs; } catch { this.dirs.delete(dir); return NOTHING; }
    // A folder changed in the same tick as it was read looks unchanged; read it once more.
    if (l && l.mtimeMs === mtimeMs && l.readAt - mtimeMs > 1000) { l.checkedAt = now; return l.entries; }
    let entries: Entry[];
    try { entries = (await fsp.readdir(dir, { withFileTypes: true })).map(e => ({ name: e.name, dir: e.isDirectory() })); } catch { this.dirs.delete(dir); return NOTHING; }
    if (this.dirs.size > 20_000) this.dirs.clear();
    this.dirs.set(dir, { mtimeMs, readAt: now, checkedAt: now, entries });
    return entries;
  }
}

/* ------------------------------------------------------------------- paths */

const SID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const AGENT = /^agent-([A-Za-z0-9][A-Za-z0-9_-]*)\.(jsonl|meta\.json)$/;
const RUN = /^wf_[A-Za-z0-9_-]+$/;
const RESULT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

const PROJECTS_AGE = 1500; // the list of project folders and what is in them
const SESSION_AGE = 250; // one session's own folders
const POLL_MS = 1500;

interface Watched { cbs: Set<() => void>; key: string | undefined; /* undefined: not looked yet */ watchers: Map<string, FSWatcher>; timer?: NodeJS.Timeout; soon?: NodeJS.Timeout; busy: boolean; stopped: boolean }

export function createPaths(o: { claudeDir: string; home?: string }): Paths {
  const projectsDir = path.join(o.claudeDir, 'projects');
  const cache = new DirCache();
  const watched = new Map<string, Watched>();
  const order = new Map<string, { key: string; files: string[] }>(); // reading order of sessions with several main files
  let stopped = false;

  async function slugs(age: number): Promise<string[]> {
    return (await cache.list(projectsDir, age)).filter(e => e.dir).map(e => e.name);
  }

  /** Several main files with one id: a moved or copied transcript. Copies collapse to the longest; the rest are read in order. */
  async function ordered(sid: string, files: string[]): Promise<string[]> {
    if (files.length < 2) return files;
    const st = await Promise.all(files.map(f => fsp.stat(f).then(s => ({ f, size: s.size }), () => ({ f, size: 0 }))));
    const key = st.map(x => `${x.f}:${x.size > 0}`).join('\0');
    const known = order.get(sid);
    if (known?.key === key) return known.files;
    const heads = await Promise.all(st.map(async x => {
      const first = (await firstRecords(x.f, 1, { want: h => h.startsWith('{"parentUuid"'), maxBytes: 4 << 20 }).catch(() => []))[0];
      return { ...x, uuid: typeof first?.rec.uuid === 'string' ? first.rec.uuid : x.f, ts: tsOf(first?.rec.timestamp) };
    }));
    const byFirst = new Map<string, (typeof heads)[number]>();
    for (const h of heads) { const old = byFirst.get(h.uuid); if (!old || old.size < h.size) byFirst.set(h.uuid, h); }
    const out = [...byFirst.values()].sort((a, b) => a.ts - b.ts).map(h => h.f);
    order.set(sid, { key, files: out });
    return out;
  }

  /* Putting together the files of a session with thousands of agents takes a while, and each of its transcripts that is followed asks. Whoever
     asks in the same moment gets the same answer, and the one before as long as no folder has changed: it must not be changed by anyone. */
  const asked = new Map<string, { at: number; busy: boolean; some: boolean; files: Promise<SessionFiles> }>();
  function session(sid: string, projectsAge = PROJECTS_AGE, sessionAge = SESSION_AGE): Promise<SessionFiles> {
    const was = asked.get(sid);
    if (was && sessionAge > 0 && (was.busy || (was.some && Date.now() - was.at < sessionAge))) return was.files; // one that is not there yet is looked for each time
    const now = { at: Date.now(), busy: true, some: false, files: collect(sid, projectsAge, sessionAge) };
    if (asked.size > 300) asked.clear();
    asked.set(sid, now);
    now.files.then(f => { now.busy = false; now.some = f.main.length > 0; now.at = Date.now(); }, () => { if (asked.get(sid) === now) asked.delete(sid); });
    return now.files;
  }
  const last = new Map<string, { lists: Entry[][]; out: SessionFiles }>();
  const same = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

  async function collect(sid: string, projectsAge: number, sessionAge: number): Promise<SessionFiles> {
    const out: SessionFiles = { sid, dirs: [], main: [], agents: new Map(), workflows: new Map() };
    if (!SID.test(sid)) return out;
    const agent = (id: string): AgentFiles => { let a = out.agents.get(id); if (!a) out.agents.set(id, (a = { id, files: [] })); return a; };
    const run = (id: string): WorkflowFiles => { let w = out.workflows.get(id); if (!w) out.workflows.set(id, (w = { id, agentIds: [] })); return w; };
    const main: string[] = [];
    for (const list of await Promise.all((await slugs(projectsAge)).map(async s => ({ dir: path.join(projectsDir, s), entries: await cache.list(path.join(projectsDir, s), projectsAge) })))) {
      for (const e of list.entries) {
        if (e.name === `${sid}.jsonl`) main.push(path.join(list.dir, e.name));
        else if (e.name === sid && e.dir) out.dirs.push(path.join(list.dir, sid));
      }
    }
    const plain: { id: string; kind: string; file: string }[] = [];
    const found = await Promise.all(out.dirs.map(async dir => {
      const sub = path.join(dir, 'subagents'), runs = path.join(sub, 'workflows'), wf = path.join(dir, 'workflows');
      const [top, subs, runDirs, sums, scripts] = await Promise.all([
        cache.list(dir, sessionAge), cache.list(sub, sessionAge), cache.list(runs, sessionAge), cache.list(wf, sessionAge), cache.list(path.join(wf, 'scripts'), sessionAge),
      ]);
      const inRuns = await Promise.all(runDirs.filter(e => e.dir && RUN.test(e.name)).map(async e => ({ name: e.name, d: path.join(runs, e.name), files: await cache.list(path.join(runs, e.name), sessionAge) })));
      return { dir, sub, wf, top, subs, runDirs, sums, scripts, inRuns };
    }));
    out.main = await ordered(sid, main.sort());
    const lists = found.flatMap(f => [f.top, f.subs, f.runDirs, f.sums, f.scripts, ...f.inRuns.map(r => r.files)]), before = last.get(sid);
    if (before && same(before.lists, lists) && same(before.out.main, out.main) && same(before.out.dirs, out.dirs)) return before.out;
    for (const { dir, sub, wf, top, subs, sums, scripts, inRuns } of found) {
      if (top.some(e => e.name === 'custom-title.json')) out.customTitle = path.join(dir, 'custom-title.json');
      for (const e of subs) { const m = AGENT.exec(e.name); if (m) plain.push({ id: m[1]!, kind: m[2]!, file: path.join(sub, e.name) }); }
      for (const { name, d, files } of inRuns) {
        const w = run(name);
        w.dir = d;
        for (const f of files) {
          if (f.name === 'journal.jsonl') { w.journal = path.join(d, f.name); continue; }
          const m = AGENT.exec(f.name);
          if (!m) continue;
          const a = agent(m[1]!);
          a.workflowId = name;
          if (m[2] === 'jsonl') { a.files.unshift(path.join(d, f.name)); if (!w.agentIds.includes(a.id)) w.agentIds.push(a.id); }
          else a.meta = path.join(d, f.name);
        }
      }
      for (const e of sums) { const id = /^(wf_[A-Za-z0-9_-]+)\.json$/.exec(e.name)?.[1]; if (id) run(id).summary = path.join(wf, e.name); }
      for (const e of scripts) { const id = /-(wf_[A-Za-z0-9_-]+)\.js$/.exec(e.name)?.[1]; if (id) run(id).script = path.join(wf, 'scripts', e.name); }
    }
    // A resumed workflow agent continues in a second file beside the plain agents; it is read after the first.
    for (const p of plain.sort((a, b) => (a.file < b.file ? -1 : 1))) {
      const a = agent(p.id);
      if (p.kind === 'jsonl') a.files.push(p.file); else a.meta ??= p.file;
    }
    for (const [id, a] of out.agents) if (!a.files.length && !a.meta) out.agents.delete(id);
    if (last.size > 100) last.clear();
    last.set(sid, { lists, out });
    return out;
  }

  const keys = new WeakMap<SessionFiles, string>();
  const keyOf = (s: SessionFiles): string => { let k = keys.get(s); if (k === undefined) keys.set(s, k = makeKey(s)); return k; };
  const makeKey = (s: SessionFiles): string => [
    ...s.main, ...s.dirs,
    ...[...s.agents.values()].flatMap(a => [...a.files, a.meta ?? '']),
    ...[...s.workflows.values()].flatMap(w => [w.dir ?? '', w.journal ?? '', w.summary ?? '', w.script ?? '']),
  ].sort().join('\0');

  function foldersOf(s: SessionFiles): string[] {
    const out: string[] = [];
    for (const d of s.dirs) out.push(d, path.join(d, 'subagents'), path.join(d, 'subagents', 'workflows'), path.join(d, 'workflows'));
    for (const w of s.workflows.values()) if (w.dir && !w.summary) out.push(w.dir);
    return out.slice(0, 64);
  }

  async function check(sid: string, w: Watched, projectsAge: number): Promise<void> {
    if (w.busy || w.stopped) return;
    w.busy = true;
    try {
      const s = await session(sid, projectsAge, 0);
      if (w.stopped) return;
      const want = new Set(foldersOf(s));
      for (const [dir, fw] of w.watchers) if (!want.has(dir)) { fw.close(); w.watchers.delete(dir); }
      for (const dir of want) {
        if (w.watchers.has(dir)) continue;
        try {
          const fw = watch(dir, { persistent: false }, () => {
            if (w.soon || w.stopped) return;
            w.soon = setTimeout(() => { w.soon = undefined; void check(sid, w, PROJECTS_AGE); }, 60);
          });
          fw.on('error', () => { fw.close(); w.watchers.delete(dir); });
          w.watchers.set(dir, fw);
        } catch { /* not there yet, or no watches left: the poll has to do */ }
      }
      const key = keyOf(s);
      if (key === w.key) return;
      w.key = key; // also the first time: something may have come between the caller's own look and this one
      for (const cb of [...w.cbs]) cb();
    } catch { /* looked at again soon */ } finally { w.busy = false; }
  }

  return {
    claudeDir: o.claudeDir,
    projectsDir,
    session: sid => session(sid),
    async source(src, opts = {}) {
      const s = opts.fresh ? await session(src.sid, 0, 0) : await session(src.sid);
      return src.agentId === undefined ? s.main : s.agents.get(src.agentId)?.files ?? [];
    },
    async mains() {
      const out: MainFile[] = [];
      await Promise.all((await slugs(PROJECTS_AGE)).map(async slug => {
        const dir = path.join(projectsDir, slug);
        for (const e of await cache.list(dir, PROJECTS_AGE)) {
          const sid = e.name.endsWith('.jsonl') ? e.name.slice(0, -6) : '';
          if (!SID.test(sid)) continue;
          const file = path.join(dir, e.name);
          try { const st = await fsp.stat(file); if (st.isFile()) out.push({ sid, path: file, slug, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* went away */ }
        }
      }));
      return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
    },
    async toolResult(sid, recorded) {
      const name = path.basename(recorded);
      if (!RESULT_FILE.test(name)) return null;
      const s = await session(sid);
      for (const dir of s.dirs) {
        const folder = path.join(dir, 'tool-results');
        try {
          const [real, root] = await Promise.all([fsp.realpath(path.join(folder, name)), fsp.realpath(folder)]);
          if (path.dirname(real) === root && (await fsp.stat(real)).isFile()) return real;
        } catch { /* not in this one */ }
      }
      return null;
    },
    onChange(sid, cb) {
      let w = watched.get(sid);
      if (!w) {
        const fresh: Watched = { cbs: new Set(), key: undefined, watchers: new Map(), busy: false, stopped: false };
        w = fresh;
        watched.set(sid, fresh);
        fresh.timer = setInterval(() => void check(sid, fresh, PROJECTS_AGE), POLL_MS).unref();
        void check(sid, fresh, PROJECTS_AGE);
      }
      const it = w, call = (): void => cb(); // the same function may be given twice
      it.cbs.add(call);
      return () => {
        if (!it.cbs.delete(call) || it.cbs.size) return;
        close(it);
        if (watched.get(sid) === it) watched.delete(sid);
      };
    },
    slug: slugOf,
    stop() {
      if (stopped) return;
      stopped = true;
      for (const w of watched.values()) close(w);
      watched.clear();
    },
  };

  function close(w: Watched): void {
    w.stopped = true;
    clearInterval(w.timer);
    clearTimeout(w.soon);
    for (const fw of w.watchers.values()) fw.close();
    w.watchers.clear();
  }
}

/* ---------------------------------------------------------------- liveness */

export interface LivenessOptions {
  /** Is this pid running? Tests replace it. */
  alive?: (pid: number) => boolean;
  /** Start times by pid, to tell a reused pid from the session that wrote the file. Tests replace it. */
  startTimes?: (pids: number[]) => Promise<Map<number, number>>;
  pollMs?: number;
}


/** `procStart` in a session file is what `ps` prints for the process, in UTC. */
function psStartTimes(pids: number[]): Promise<Map<number, number>> {
  return new Promise(resolve => {
    const out = new Map<number, number>();
    execFile('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000 }, (_e, stdout) => {
      for (const line of String(stdout ?? '').split('\n')) {
        const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line), t = m ? Date.parse(`${m[2]} UTC`) : NaN;
        if (m && !Number.isNaN(t)) out.set(Number(m[1]), t);
      }
      resolve(out);
    });
  });
}

const PS_MS = 30; // how long a look waits for ps
const OFFSET_MS = 90_000; // clock corrections since boot move what ps prints

export function createLiveness(claudeDir: string, o: LivenessOptions = {}): Liveness {
  const dir = path.join(claudeDir, 'sessions');
  const alive = o.alive ?? pidAlive, startTimes = o.startTimes ?? psStartTimes, pollMs = o.pollMs ?? 1000;
  const files = new Map<string, { mtimeMs: number; size: number; proc: LiveProc | null; start: number }>(); // by file name
  const judged = new Map<string, boolean>(); // pid and start -> is it that process
  const asking = new Set<string>();
  const subs = new Map<string, Set<(p: LiveProc | undefined) => void>>();
  let live = new Map<string, LiveProc>();
  let lastLook = 0, askedAt = 0, stopped = false;
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;

  async function look(): Promise<void> {
    let names: string[];
    try { names = (await fsp.readdir(dir)).filter(n => /^\d+\.json$/.test(n)); } catch { names = []; } // never the .key files beside them
    for (const n of files.keys()) if (!names.includes(n)) files.delete(n);
    await Promise.all(names.map(async n => {
      const file = path.join(dir, n);
      try {
        const st = await fsp.stat(file), known = files.get(n);
        if (known && known.mtimeMs === st.mtimeMs && known.size === st.size) return;
        if (st.size > 256 * 1024) return;
        const j = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>;
        const str = (k: string): string | undefined => (typeof j[k] === 'string' ? (j[k] as string) : undefined);
        const num = (k: string): number | undefined => (typeof j[k] === 'number' ? (j[k] as number) : undefined);
        const sid = str('sessionId'), pid = num('pid');
        const proc: LiveProc | null = sid && pid ? { sid, pid, kind: str('kind') ?? 'interactive', status: str('status'), waitingFor: str('waitingFor'), cwd: str('cwd'), name: str('name'), jobId: str('jobId'), startedAt: num('startedAt'), updatedAt: num('updatedAt') } : null;
        const start = procStartOf(str('procStart'));
        if (proc && start !== undefined) proc.procStart = start;
        files.set(n, { mtimeMs: st.mtimeMs, size: st.size, proc, start: start ?? 0 });
      } catch { /* being written: the last reading stands */ }
    }));
    const up = [...files.values()].filter(f => f.proc && alive(f.proc.pid));
    const ask = up.filter(f => f.start && !judged.has(`${f.proc!.pid}:${f.start}`) && !asking.has(`${f.proc!.pid}:${f.start}`));
    if (ask.length) {
      // Believed until ps has answered: a page should not wait for it, and a reused pid is rare.
      const keys = ask.map(f => ({ key: `${f.proc!.pid}:${f.start}`, pid: f.proc!.pid, start: f.start }));
      for (const k of keys) asking.add(k.key);
      let late = false;
      const answer = startTimes(keys.map(k => k.pid)).catch(() => new Map<number, number>()).then(t => {
        if (judged.size > 2000) judged.clear();
        for (const k of keys) { const at = t.get(k.pid); asking.delete(k.key); judged.set(k.key, at === undefined || Math.abs(at - k.start) < OFFSET_MS); }
        if (late && !stopped) void refresh();
      });
      await Promise.race([answer, new Promise<void>(r => { setTimeout(() => { late = true; r(); }, PS_MS).unref(); })]);
    }
    const next = new Map<string, LiveProc>();
    for (const f of up) {
      if (f.start && judged.get(`${f.proc!.pid}:${f.start}`) === false) continue;
      const other = next.get(f.proc!.sid);
      if (!other || (other.updatedAt ?? 0) <= (f.proc!.updatedAt ?? 0)) next.set(f.proc!.sid, f.proc!);
    }
    // A pid that ended may be given to something else; ask again about it if it ever comes back.
    for (const f of files.values()) if (f.proc && f.start && !up.includes(f)) judged.delete(`${f.proc.pid}:${f.start}`);
    const before = live;
    live = next;
    lastLook = Date.now();
    for (const [sid, cbs] of subs) {
      const a = before.get(sid), b = next.get(sid);
      if (a?.pid === b?.pid && a?.status === b?.status && a?.waitingFor === b?.waitingFor) continue;
      for (const cb of [...cbs]) cb(b);
    }
  }
  function refresh(): Promise<void> {
    running ??= look().catch(() => { /* looked at again */ }).finally(() => { running = undefined; });
    return running;
  }
  function schedule(): void {
    if (stopped || timer) return;
    timer = setInterval(() => {
      if (!subs.size && Date.now() - askedAt > 30_000) { clearInterval(timer); timer = undefined; watcher?.close(); watcher = undefined; return; }
      void refresh();
    }, pollMs).unref();
    try {
      watcher = watch(dir, { persistent: false }, () => { if (Date.now() - lastLook > 150) void refresh(); });
      watcher.on('error', () => { watcher?.close(); watcher = undefined; });
    } catch { /* the poll has to do */ }
  }

  return {
    get(sid) {
      askedAt = Date.now();
      schedule();
      if (askedAt - lastLook > pollMs * 2) void refresh();
      return live.get(sid);
    },
    async fresh(sid) {
      askedAt = Date.now();
      schedule();
      if (askedAt - lastLook > 300) await refresh();
      return live.get(sid);
    },
    onChange(sid, cb) {
      let s = subs.get(sid);
      if (!s) subs.set(sid, (s = new Set()));
      const set = s, call = (p: LiveProc | undefined): void => cb(p);
      set.add(call);
      schedule();
      return () => { set.delete(call); if (!set.size && subs.get(sid) === set) subs.delete(sid); };
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      watcher?.close();
      watcher = undefined;
      subs.clear();
    },
  };
}
