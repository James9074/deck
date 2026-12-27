// Keeps this node on the newest commit of the remote's main branch. There can be many of them in a day, so this has to be dull:
// nothing is switched to before it has been built and has answered a smoke check, and the launcher goes back when it is bad anyway.
//
//   git ls-remote, every minute
//     -> fetch into <data>/repo (a bare clone of our own; the person's working copies are never touched)
//     -> export into <data>/releases/.build-<sha>-<pid>, run that commit's own scripts/build.mjs and scripts/smoke.mjs
//     -> rename to <data>/releases/<sha>, write <data>/next, wait for a quiet moment, exit 75
//
// docs/updates.md has the operator's view.

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidAlive } from './alive.ts';
import type { UpdateState } from '../shared/types.ts';
import { HttpError } from './services.ts';
import type { Config, Log, Router, Services, UpdateService } from './services.ts';

/** Exit code that asks the launcher to start the release named in <data>/next. */
export const SWITCH_CODE = 75;
/** scripts/build.mjs: the network was the problem, or the disk was full. */
const EXIT_NETWORK = 69, EXIT_DISK = 74;

export interface UpdateTuning {
  pollMs: number; firstCheckMs: number;
  busyMaxMs: number; busyPollMs: number; // how long to wait for a quiet moment
  lsRemoteMs: number; fetchMs: number; buildMs: number; smokeMs: number; // timeouts
  retryMs: number[]; // after a build that failed for want of network or room, by attempt; then only a new commit or the person starts another
  minFree: number; // bytes to begin a build with
  full: number; gaugeMs: number; // a build that fails when there were ever fewer bytes than this failed because of it; how often to look
  keep: number; // releases
  supersede: number; // how often in a row a finished build may be passed over for a newer commit
  assetDays: number;
  exitMs: number; // the process is ended the hard way when it has not left by itself after this
  freeBytes: (dir: string) => Promise<number>;
}

export const TUNING: UpdateTuning = {
  pollMs: 60_000, firstCheckMs: 8000,
  busyMaxMs: 30_000, busyPollMs: 250,
  lsRemoteMs: 20_000, fetchMs: 180_000, buildMs: 15 * 60_000, smokeMs: 150_000,
  retryMs: [2 * 60_000, 10 * 60_000, 30 * 60_000, 2 * 3600_000],
  minFree: 1_000_000_000, full: 64_000_000, gaugeMs: 1000, keep: 3, supersede: 2, assetDays: 14, exitMs: 10_000,
  freeBytes: async dir => { const s = await fsp.statfs(dir); return s.bavail * s.bsize; },
};

export interface UpdateOptions {
  /** Leave with this code. Default: set process.exitCode and raise SIGTERM, which main.ts turns into an orderly shutdown. */
  exit?: (code: number) => void;
  env?: NodeJS.ProcessEnv;
  /** Where the running code came from, to look up its origin. */
  root?: string;
  tuning?: Partial<UpdateTuning>;
}

type FailKind = 'build' | 'network' | 'disk' | 'space'; // space: there was too little of it to begin
interface Failure { sha: string; kind: FailKind; error: string; at: number; tries: number }
interface Saved { auto: boolean; failed?: Failure; applied?: { sha: string; tries: number } }
interface RollbackFile { sha: string; reason: string; at: number; resolvedAt?: number; earlier?: { sha: string }[] }
interface Ran { code: number | null; out: string; err: string; timedOut: boolean; error?: string }

/** A step that failed, in words for the person. */
class StepError extends Error { kind: FailKind; constructor(kind: FailKind, message: string) { super(message); this.kind = kind; } }
class Stopped extends Error { constructor() { super('stopped'); } }

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ASSETS = 'dist/client/assets';
/** Looks like a release to the static handler, which searches releases/<name>/dist/client/assets, and to nothing else. */
const ASSET_POOL = '_assets';

const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
const short = (sha: string): string => sha.slice(0, 10);
const readText = (f: string): string => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const readJson = <T>(f: string): T | null => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) as T; } catch { return null; } };
const alive = pidAlive;
const gb = (n: number): string => `${(n / 1e9).toFixed(1)} GB`;

/** A remote url may carry a password, and git repeats the url in its errors. */
export const redact = (s: string): string => s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1');

const plain = (s: string): string => redact(s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' '));

/** The line that says most about why a tool failed. */
export function tellingLine(out: string): string {
  const lines = plain(out).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('at ') && !/^Node\.js v/.test(l) && !/^\[step\]/.test(l) && !/A complete log of this run|^npm error\s*$/.test(l));
  const step = /^error: ([\w ]+) failed$/.exec(lines.at(-1) ?? ''); // build.mjs: which command it was; the reason came before
  const npm = step ? lines.filter(l => /^npm (?:error|ERR!) (?!(?:code|errno|syscall|path|command|cwd|signal)\b)/.test(l)) : [];
  const telling = lines.filter(l => /\berror\b|\bfatal\b|\bERR!|\b[A-Z]\w*Error\b|cannot |not found|denied|failed/i.test(l) && !/^error: [\w ]+ failed$/.test(l));
  const line = (npm[0] ?? telling.at(-1) ?? lines.at(-1) ?? '').replace(/^(?:npm error|npm ERR!|error:|fatal:)\s+/i, '');
  return (step && line !== lines.at(-1) ? `${step[1]}: ${line}` : line).slice(0, 240);
}

/* ------------------------------------------------------------ environment */

const KEEP = [
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'SSH_AUTH_SOCK', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DEVELOPER_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
];

/** What git and the build get to see: the basics, and none of the server's own variables (its token is one of them). */
export function toolEnv(env: NodeJS.ProcessEnv, node: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of KEEP) if (env[k]) out[k] = env[k];
  out.PATH = [path.dirname(node), ...(env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':')].filter((d, i, all) => path.isAbsolute(d) && all.indexOf(d) === i).join(':');
  return out;
}

/** git that never asks anyone anything: no terminal, no askpass window, no ssh password, no credential pop-up. */
export function gitEnv(env: NodeJS.ProcessEnv, node: string): Record<string, string> {
  return {
    ...toolEnv(env, node), LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0',
    // A shared connection (ControlPersist) would leave a background ssh holding our pipes.
    GIT_SSH_COMMAND: `${env.DECK_GIT_SSH || 'ssh'} -oBatchMode=yes -oConnectTimeout=15 -oControlMaster=no -oControlPath=none`,
  };
}
const GIT_FLAGS = [
  ['core.hooksPath', '/dev/null'], ['core.fsmonitor', 'false'], ['core.askPass', ''], ['credential.interactive', 'false'], ['gc.autoDetach', 'false'],
  ['maintenance.autoDetach', 'false'], ['protocol.ext.allow', 'never'], ['submodule.recurse', 'false'], ['fetch.recurseSubmodules', 'false'],
].flatMap(([k, v]) => ['-c', `${k}=${v}`]);

/** A url or path git can fetch from. Never an option, never a command. */
export const usableRemote = (r: string): boolean => !!r && !r.startsWith('-') && !/^[a-z]*ext::/i.test(r) && !/[\u0000-\u001f\u007f]/.test(r);

/** The release or repo this code runs from: dist/server/main.js in one, server/update.ts in the other. */
function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, path.basename(path.dirname(here)) === 'dist' ? '../..' : '..');
}

/** Locks held by this process, so that a lock with our own pid is only stale when it is not ours. */
const heldHere = new Set<string>();

/* ---------------------------------------------------------------- service */

/** `isBusy` is truthy while a restart would interrupt the person (a send, an answer, an upload); a string says what. */
export function createUpdate(config: Pick<Config, 'dataDir' | 'build'>, log: Log, isBusy: () => unknown = () => false, o: UpdateOptions = {}): UpdateService {
  const t: UpdateTuning = { ...TUNING, ...o.tuning };
  const env = o.env ?? process.env;
  const { dataDir, build } = config;
  const root = o.root ?? packageRoot();
  const exit = o.exit ?? ((code: number) => {
    process.exitCode = code;
    process.kill(process.pid, 'SIGTERM');
    setTimeout(() => process.exit(code), t.exitMs);
  });
  const at = (...p: string[]): string => path.join(dataDir, ...p);
  const releases = at('releases'), repo = at('repo');
  const branch = /^[A-Za-z0-9_][\w./-]*$/.test(env.DECK_BRANCH ?? '') ? env.DECK_BRANCH! : 'main';
  // The launcher passes a path that survives an upgrade of node; execPath may point into a directory that is gone by now.
  const nodeBin = (): string => (env.DECK_NODE && fs.existsSync(env.DECK_NODE) ? env.DECK_NODE : process.execPath);

  const listeners = new Set<(s: UpdateState) => void>();
  const children = new Set<ChildProcess>();
  let saved: Saved = { auto: true };
  let pins = new Set<string>();
  let remote = '';
  let state: UpdateState = { current: build, auto: true, status: 'idle' };
  let stopped = false, started = false;
  let applyWanted = false;
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;
  let described = '';

  function set(patch: Partial<UpdateState>): void {
    const next = { ...state, ...patch } as UpdateState;
    for (const k of Object.keys(next) as (keyof UpdateState)[]) if (next[k] === undefined) delete next[k];
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    for (const cb of [...listeners]) { try { cb(state); } catch (e) { log.warn('update listener failed', e); } }
  }

  function save(): void {
    try { writeAtomic(at('update.json'), `${JSON.stringify(saved)}\n`); } catch (e) { log.warn('update settings not saved', e); }
  }
  function writeAtomic(file: string, text: string): void {
    const tmp = `${file}.${process.pid}.tmp`;
    try { fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  }

  /* ---------------------------------------------------------------- tools */

  function run(cmd: string, args: string[], r: { cwd?: string; env: Record<string, string>; timeoutMs: number; build?: boolean }): Promise<Ran> {
    return new Promise(resolve => {
      let out = '', err = '', timedOut = false, done = false;
      const sink = r.build ? openLog() : null;
      // Its own session: no terminal to prompt on, and one signal reaches everything it started.
      const child = spawn(cmd, args, { cwd: r.cwd, env: r.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      if (r.build && child.pid) try { os.setPriority(child.pid, 10); } catch { /* only a courtesy */ }
      const kill = (s: NodeJS.Signals): void => { try { if (child.pid) process.kill(-child.pid, s); } catch { /* gone */ } };
      const late = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); }, r.timeoutMs);
      const finish = (code: number | null, error?: string): void => {
        if (done) return;
        done = true;
        clearTimeout(late);
        children.delete(child);
        sink?.end();
        resolve({ code, out, err, timedOut, error });
      };
      child.stdout?.on('data', (d: Buffer) => { out = (out + d.toString('utf8')).slice(-65536); sink?.write(redact(d.toString('utf8'))); });
      child.stderr?.on('data', (d: Buffer) => { err = (err + d.toString('utf8')).slice(-65536); sink?.write(redact(d.toString('utf8'))); });
      child.once('error', e => finish(null, e.message));
      child.once('close', code => finish(code));
      child.once('exit', code => { setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(code); }, 1500).unref(); }); // something it left behind holds the pipes
    });
  }

  function openLog(): fs.WriteStream | null {
    try {
      fs.mkdirSync(at('logs'), { recursive: true, mode: 0o700 });
      const f = at('logs', 'update.log');
      if (fs.existsSync(f) && fs.statSync(f).size > 4_000_000) fs.renameSync(f, `${f}.1`);
      const s = fs.createWriteStream(f, { flags: 'a', mode: 0o600 });
      s.on('error', () => { /* a full disk is reported elsewhere */ });
      return s;
    } catch { return null; }
  }

  const git = (args: string[], timeoutMs = t.lsRemoteMs): Promise<Ran> => run('git', [...GIT_FLAGS, ...args], { env: gitEnv(env, nodeBin()), timeoutMs, cwd: dataDir });
  const inRepo = (args: string[], timeoutMs?: number): Promise<Ran> => git([`--git-dir=${repo}`, ...args], timeoutMs);

  const why = (r: Ran, what: string): string => (r.timedOut ? `${what}: it took too long` : `${what}: ${r.error ?? (tellingLine(`${r.out}\n${r.err}`) || `exit code ${r.code}`)}`);
  const halt = (): void => { if (stopped) throw new Stopped(); };

  /** The commit main points at, or an explanation. */
  async function remoteHead(): Promise<{ sha: string } | { error: string }> {
    const r = await git(['ls-remote', '--exit-code', '--', remote, `refs/heads/${branch}`]);
    const sha = r.out.split('\n').map(l => l.split('\t')).find(l => l[1] === `refs/heads/${branch}`)?.[0] ?? '';
    if (r.code === 0 && SHA.test(sha)) return { sha };
    if (r.code === 2) return { error: `The remote has no branch ${branch}` };
    return { error: why(r, 'Cannot reach the remote') };
  }

  /** Bring main into our clone. Returns what main is now, which after a force-push may not be what ls-remote said a moment ago. */
  async function fetchHead(): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      if (!fs.existsSync(path.join(repo, 'HEAD'))) {
        await fsp.rm(repo, { recursive: true, force: true });
        const init = await git(['init', '--bare', '--quiet', '--', repo]);
        if (init.code !== 0) throw stepError(init, 'Cannot create the private clone');
      }
      const r = await inRepo(['fetch', '--quiet', '--no-tags', '--force', '--', remote, `+refs/heads/${branch}:refs/deck/${branch}`], t.fetchMs);
      halt();
      if (r.code === 0) {
        const head = await inRepo(['rev-parse', '--verify', `refs/deck/${branch}^{commit}`]);
        const sha = head.out.trim();
        if (SHA.test(sha)) return sha;
      }
      // A clone damaged by a crash or a full disk: the remote answers but git cannot use what is on disk. Start it over, once.
      if (attempt > 0 || r.timedOut || /resolve host|Connection|timed out|unreachable|Permission denied|Host key|terminal prompts|Could not read from remote|No space/i.test(r.err)) throw stepError(r, 'Cannot fetch');
      log.warn('the private clone is unusable, starting it over');
      await fsp.rm(repo, { recursive: true, force: true });
    }
  }

  /** git and tar say themselves that the disk is full. What a build prints is no evidence: compilers quote the source, which may well name the error. */
  function stepError(r: Ran, what: string, tool = true, least = Infinity): StepError {
    const full = least < t.full || (tool ? /: (?:No space left on device|Disk quota exceeded)/i.test(r.err) : r.code === EXIT_DISK);
    const kind: FailKind = full ? 'disk' : r.timedOut || r.code === EXIT_NETWORK ? 'network' : 'build';
    return new StepError(kind, kind === 'disk' ? 'The disk is full' : why(r, what));
  }

  /** The least free space there has been. What ran out of it has often tidied up before one can look. */
  function gauge(): { least(): Promise<number>; stop(): void } {
    let least = Infinity;
    const look = async (): Promise<number> => { least = Math.min(least, await t.freeBytes(dataDir).catch(() => Infinity)); return least; };
    const timer = setInterval(() => { void look(); }, t.gaugeMs);
    timer.unref();
    return { least: look, stop: () => clearInterval(timer) };
  }

  async function describe(sha: string): Promise<void> {
    if (described === sha) return;
    let subject = '', when = Date.now(), commits = 0;
    const info = await inRepo(['log', '-1', '--format=%ct%x00%s', sha, '--']);
    if (info.code === 0) {
      const [ct, s] = info.out.split('\0');
      subject = plain(s ?? '').trim().slice(0, 200);
      when = Number(ct) * 1000 || when;
      described = sha;
    }
    if (SHA.test(build.sha)) {
      const n = await inRepo(['rev-list', '--count', `${build.sha}..${sha}`, '--']);
      if (n.code === 0) commits = Number(n.out.trim()) || 0; // 0 when main was moved back, or the running commit was never pushed
    }
    set({ available: { sha, subject, at: when, commits } });
  }

  /* ------------------------------------------------------------- releases */

  const dirOf = (sha: string): string => path.join(releases, sha);
  function complete(sha: string): boolean {
    return fs.existsSync(path.join(dirOf(sha), 'dist/server/main.js')) && readJson<{ sha?: string }>(path.join(dirOf(sha), 'dist/build.json'))?.sha === sha;
  }

  /** Releases something may still be running from. ptyd can be on a release that is many updates old: its node-pty must not vanish. */
  function inUse(): Set<string> {
    const trial = readJson<{ sha?: string; from?: string; via?: string }>(at('trial.json'));
    const run = readJson<{ server?: { sha?: string } | null; ptyd?: { sha?: string } | null }>(at('launcher.json'));
    return new Set([build.sha, readText(at('current')), readText(at('previous')), readText(at('next')), readText(at('wanted')), trial?.sha, trial?.from, trial?.via, run?.server?.sha, run?.ptyd?.sha].filter((s): s is string => !!s));
  }

  async function removeDir(dir: string): Promise<void> {
    // Renamed first, so a half deleted release can never be taken for one.
    const trash = path.join(releases, `.trash-${path.basename(dir)}-${process.pid}-${Date.now()}`);
    try { await fsp.rename(dir, trash); } catch { return; }
    await fsp.rm(trash, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }

  /** Keep the newest few and whatever is in use. Only under the lock. */
  async function prune(extra = ''): Promise<void> {
    let names: string[];
    try { names = await fsp.readdir(releases); } catch { return; }
    for (const n of names) {
      const owner = Number(/^\.build-.*-(\d+)$/.exec(n)?.[1] ?? NaN);
      if (n.startsWith('.trash-') || (n.startsWith('.build-') && !(Number.isFinite(owner) && owner !== process.pid && alive(owner)))) await fsp.rm(path.join(releases, n), { recursive: true, force: true }).catch(() => undefined);
    }
    const used = inUse();
    if (extra) used.add(extra);
    const dated: { n: string; at: number }[] = [];
    for (const n of names) {
      if (n.startsWith('.') || n.startsWith('_')) continue;
      dated.push({ n, at: await fsp.stat(path.join(releases, n, 'dist/build.json')).then(s => s.mtimeMs, () => 0) });
    }
    dated.sort((a, b) => b.at - a.at);
    let room = t.keep - dated.filter(d => used.has(d.n)).length;
    for (const d of dated) if (!used.has(d.n) && room-- <= 0) { log.info(`removing release ${short(d.n)}`); await removeDir(dirOf(d.n)); }
  }

  /** Hashed client files outlive their release here, for tabs that have not refreshed yet. */
  async function poolAssets(from: string): Promise<void> {
    const pool = path.join(releases, ASSET_POOL, ASSETS), now = Date.now();
    try {
      const names = (await fsp.readdir(from)).filter(n => !n.endsWith('.map'));
      if (!names.length) return;
      await fsp.mkdir(pool, { recursive: true });
      for (const n of names) {
        const to = path.join(pool, n);
        await fsp.copyFile(path.join(from, n), to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE).catch(() => undefined);
        await fsp.utimes(to, now / 1000, now / 1000).catch(() => undefined);
      }
      for (const n of await fsp.readdir(pool)) {
        const f = path.join(pool, n);
        if (now - (await fsp.stat(f)).mtimeMs > t.assetDays * 86_400_000) await fsp.rm(f, { force: true });
      }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('older client files not kept', e); }
  }

  /** One build at a time per data directory, whoever runs it. */
  function takeLock(): (() => void) | null {
    const file = at('update.lock');
    for (let i = 0; i < 3; i++) {
      try {
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }), { flag: 'wx', mode: 0o600 });
        const beat = setInterval(() => { try { fs.utimesSync(file, new Date(), new Date()); } catch { /* it will be taken as stale later */ } }, 20_000);
        beat.unref();
        heldHere.add(file);
        return () => {
          clearInterval(beat);
          heldHere.delete(file);
          if (readJson<{ pid?: number }>(file)?.pid === process.pid) fs.rmSync(file, { force: true });
        };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOSPC' || code === 'EDQUOT') throw new StepError('disk', 'The disk is full');
        if (code !== 'EEXIST') throw e;
      }
      const held = readJson<{ pid?: number; host?: string }>(file);
      let age = 0;
      try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { continue; }
      const dead = held?.host === os.hostname() && (held.pid === process.pid ? !heldHere.has(file) : !alive(held.pid ?? 0));
      if (!dead && age < (held ? 15 * 60_000 : 5000)) return null;
      const aside = `${file}.stale.${process.pid}`; // of two that find it stale, only one can move it
      try { fs.renameSync(file, aside); fs.rmSync(aside, { force: true }); } catch { /* the other one did */ }
    }
    return null;
  }

  /* ---------------------------------------------------------------- build */

  /** Fetch, build and smoke test whatever main is now. Resolves with the commit that is ready, or null when there is none. */
  async function make(manual: boolean): Promise<string | null> {
    let sha = '', unlock: (() => void) | null = null;
    try {
      fs.mkdirSync(releases, { recursive: true, mode: 0o700 });
      unlock = takeLock();
      if (!unlock) { set({ status: 'idle', blockedBy: 'another process is already building it' }); return null; }
      sha = await fetchHead();
      await describe(sha);
      if (sha === build.sha) { upToDate(); return null; }
      const held = manual ? null : hold(sha);
      if (held) { set(held); return null; }
      if (manual && pins.has(sha) && !inUse().has(sha)) await removeDir(dirOf(sha)); // asked to try again: from scratch
      if (complete(sha)) return sha;
      set({ status: 'building', error: undefined, blockedBy: undefined });
      log.info(`building ${short(sha)}`);
      const began = Date.now();
      await prune();
      const free = await t.freeBytes(dataDir);
      if (free < t.minFree) throw new StepError('space', `Not enough disk space: ${gb(free)} free, ${gb(t.minFree)} needed`);
      await assemble(sha);
      log.info(`built ${short(sha)} in ${Math.round((Date.now() - began) / 1000)} s`);
      await poolAssets(path.join(dirOf(sha), ASSETS));
      await prune(sha);
      return sha;
    } catch (e) {
      if (e instanceof Stopped || stopped) return null;
      const code = (e as NodeJS.ErrnoException).code ?? '';
      const kind: FailKind = e instanceof StepError ? e.kind : /ENOSPC|EDQUOT/.test(code) ? 'disk' : 'build';
      const error = e instanceof StepError ? e.message : kind === 'disk' ? 'The disk is full' : plain((e as Error).message).slice(0, 240);
      if (!sha) { log.warn(`update: ${error}`); set({ status: 'idle', error }); return null; } // nothing was tried yet; the next check may do better
      failed(sha, kind, error);
      return null;
    } finally { unlock?.(); }
  }

  async function assemble(sha: string): Promise<void> {
    const tmp = path.join(releases, `.build-${sha}-${process.pid}`), tar = `${tmp}.tar`;
    const tools = toolEnv(env, nodeBin());
    const space = gauge();
    const step = async (what: string, cmd: string, args: string[], timeoutMs: number): Promise<void> => {
      const r = await run(cmd, args, { cwd: tmp, env: { ...tools, CI: '1' }, timeoutMs, build: true });
      halt();
      if (r.code !== 0 || r.timedOut) throw stepError(r, what, cmd === 'tar', await space.least());
    };
    try {
      await fsp.rm(tmp, { recursive: true, force: true });
      await fsp.mkdir(tmp, { recursive: true });
      openLog()?.end(`\n== ${new Date().toISOString()} ${sha}\n`);
      const arch = await inRepo(['archive', '--format=tar', '-o', tar, sha], t.fetchMs);
      halt();
      if (arch.code !== 0) throw stepError(arch, 'Cannot export', true, await space.least());
      await step('Cannot unpack', 'tar', ['-xf', tar, '-C', tmp], t.fetchMs);
      await fsp.rm(tar, { force: true });
      for (const f of ['scripts/build.mjs', 'scripts/smoke.mjs']) if (!fs.existsSync(path.join(tmp, f))) throw new StepError('build', `This commit has no ${f}`);
      await step('Build failed', nodeBin(), ['scripts/build.mjs', '--release', '--sha', sha], t.buildMs);
      const id = readJson<{ sha?: string }>(path.join(tmp, 'dist/build.json'));
      if (id?.sha !== sha || !fs.existsSync(path.join(tmp, 'dist/server/main.js'))) throw new StepError('build', 'Build failed: it produced no usable release');
      await step('Smoke test failed', nodeBin(), ['scripts/smoke.mjs', '--sha', sha], t.smokeMs);
      await removeDir(dirOf(sha)); // a broken leftover of the same commit
      await fsp.rename(tmp, dirOf(sha));
    } finally {
      space.stop();
      await fsp.rm(tar, { force: true }).catch(() => undefined);
      if (!stopped) await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }

  function failed(sha: string, kind: FailKind, error: string): void {
    const tries = (saved.failed?.sha === sha ? saved.failed.tries : 0) + (kind === 'space' ? 0 : 1); // builds begun
    saved = { ...saved, failed: { sha, kind, error, at: Date.now(), tries } };
    save();
    if (state.error !== error) log.error(`update to ${short(sha)} failed: ${error}`);
    set({ status: 'failed', error, blockedBy: undefined });
  }

  function upToDate(): void {
    if (saved.failed || saved.applied) { saved = { auto: saved.auto }; save(); }
    described = '';
    set({ status: 'idle', available: undefined, error: undefined, blockedBy: undefined });
  }

  /** Why the updater may not start on this commit by itself, as the state to show; null when it may. */
  function hold(sha: string): Partial<UpdateState> | null {
    if (pins.has(sha)) return { status: 'idle', error: undefined, blockedBy: 'this version was rolled back; apply it to try it again' };
    const f = saved.failed?.sha === sha ? saved.failed : undefined;
    const wait = !f ? 0 : f.kind === 'build' ? Infinity : t.retryMs[f.kind === 'space' ? 0 : f.tries - 1] ?? Infinity; // looking for space again costs nothing
    return f && Date.now() - f.at < wait ? { status: 'failed', error: f.error, blockedBy: undefined } : null;
  }

  /* ---------------------------------------------------------------- apply */

  async function apply(sha: string, manual: boolean): Promise<void> {
    const tries = saved.applied?.sha === sha ? saved.applied.tries + 1 : 1;
    if (tries > 2 && !manual) { failed(sha, 'build', 'The launcher did not switch to this version'); return; }
    set({ status: 'ready', error: undefined, blockedBy: undefined });
    // A person can ask the launcher for another release at any moment (it is about to end this process then), and anyone can write next.
    // What they say counts, whatever this has found.
    const ours = (): boolean => {
      if (!readText(at('wanted')) && readText(at('next')) === sha) return true;
      log.info(`not restarting into ${short(sha)}: another release has been asked for`);
      set({ status: 'idle', blockedBy: undefined });
      return false;
    };
    // Written before the wait: should the server crash now, the launcher goes straight to the new release.
    try { writeAtomic(at('next'), `${sha}\n`); } catch (e) { failed(sha, 'disk', `Cannot write ${at('next')}: ${(e as NodeJS.ErrnoException).code ?? 'failed'}`); return; }
    for (const until = Date.now() + t.busyMaxMs; ;) {
      const busy = isBusy();
      if (!busy || Date.now() >= until) break;
      set({ status: 'ready', blockedBy: typeof busy === 'string' ? busy : 'something is still being sent' });
      await sleep(t.busyPollMs);
      if (stopped || !ours()) return; // when told to stop, next is the launcher's to act on
      if (state.auto || manual || applyWanted) continue;
      fs.rmSync(at('next'), { force: true }); // turned off while it waited
      set({ blockedBy: undefined });
      return;
    }
    if (stopped || !ours()) return;
    saved = { ...saved, failed: undefined, applied: { sha, tries } };
    save();
    log.info(`restarting into ${short(sha)}`);
    set({ status: 'restarting', blockedBy: undefined }); // main.ts closes the sockets with 1012 on this
    await sleep(60);
    stop();
    exit(SWITCH_CODE);
  }

  /* ---------------------------------------------------------------- cycle */

  async function cycle(): Promise<void> {
    const asked = applyWanted;
    applyWanted = false;
    readRollback();
    const before = state.status;
    if (asked || before === 'checking' || !state.lastCheck) set({ status: 'checking' });
    const head = await remoteHead();
    if (stopped) return;
    if ('error' in head) {
      const keep = before === 'ready' || before === 'failed' ? before : 'idle';
      set({ status: keep, ...(before === 'failed' ? {} : { error: head.error }) });
      return;
    }
    set({ lastCheck: Date.now() });
    if (head.sha === build.sha) { upToDate(); return; }

    const wanted = (): boolean => state.auto || asked || applyWanted;
    if (!asked && (!state.auto || hold(head.sha))) {
      if (described !== head.sha) await look(head.sha);
      set(hold(head.sha) ?? { status: complete(head.sha) ? 'ready' : 'idle', error: undefined, blockedBy: undefined });
      return;
    }
    for (let passes = 0; ; passes++) {
      const manual = asked || applyWanted;
      const sha = await make(manual);
      if (!sha || stopped) return;
      set({ status: 'ready', error: undefined, blockedBy: undefined });
      if (!wanted()) return; // turned off while it was building
      // Merges come in bursts. One restart into the newest beats one after another, as long as that cannot go on forever.
      const now = passes < t.supersede ? await remoteHead() : head;
      if (stopped) return;
      if (passes < t.supersede && 'sha' in now && now.sha !== sha) {
        if (now.sha === build.sha) { upToDate(); return; }
        if (manual || !hold(now.sha)) { log.info(`${short(sha)} is already superseded by ${short(now.sha)}`); continue; }
      }
      if (!wanted()) { set({ status: 'ready' }); return; }
      await apply(sha, manual);
      return;
    }
  }

  /** Only to tell the person what is waiting. */
  async function look(sha: string): Promise<void> {
    const unlock = takeLock();
    if (!unlock) return;
    try { const got = await fetchHead(); await describe(got === sha ? sha : got); } catch (e) {
      if (!stopped) { log.warn(`update: ${(e as Error).message}`); set({ available: { sha, subject: '', at: Date.now(), commits: 0 } }); }
    } finally { unlock(); }
  }

  function kick(): Promise<void> {
    running ??= (async () => {
      try {
        do { await cycle(); } while (applyWanted && !stopped);
      } catch (e) { if (!stopped) { log.error('update check failed', e); set({ status: 'idle', error: plain((e as Error).message).slice(0, 240) }); } } finally { running = null; }
    })();
    return running;
  }

  function schedule(ms: number): void {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(() => { void kick().finally(() => schedule(t.pollMs * (0.9 + Math.random() * 0.2))); }, ms); // jitter: nodes must not all ask at once
    timer.unref?.();
  }

  function findRemote(): string {
    const given = env.DECK_REMOTE?.trim() || readText(at('remote'));
    if (given) return given;
    if (!fs.existsSync(path.join(root, '.git'))) return '';
    try { return execFileSync('git', [...GIT_FLAGS, '-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', env: gitEnv(env, nodeBin()), timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
  }

  function readRollback(): void {
    const rb = readJson<RollbackFile>(at('rollback.json'));
    pins = new Set([rb?.sha, ...(rb?.earlier ?? []).map(e => e.sha)].filter((x): x is string => !!x));
    set({ rolledBack: rb?.sha && !rb.resolvedAt ? { sha: rb.sha, reason: String(rb.reason ?? '').slice(0, 400), at: Number(rb.at) || 0 } : undefined });
  }

  function unavailable(): string {
    if (build.dev) return 'Running from a working copy, not from a release';
    if (env.DECK_UPDATE === 'off') return 'Updates are turned off by DECK_UPDATE';
    if (!env.DECK_LAUNCHER) return 'Not started by the launcher, which is what switches releases';
    remote = findRemote();
    if (!remote) return 'No remote to update from; set DECK_REMOTE';
    return usableRemote(remote) ? '' : 'The remote url cannot be used';
  }

  function stop(): void {
    stopped = true;
    clearTimeout(timer);
    for (const c of children) {
      try { if (c.pid) process.kill(-c.pid, 'SIGTERM'); } catch { /* gone */ }
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      const s = readJson<Partial<Saved>>(at('update.json'));
      saved = { auto: s?.auto !== false, ...(s?.failed ? { failed: s.failed } : {}), ...(s?.applied ? { applied: s.applied } : {}) };
      readRollback();
      if (saved.applied?.sha === build.sha || (saved.applied && pins.has(saved.applied.sha))) { saved = { ...saved, applied: undefined }; save(); }
      const off = unavailable();
      set({ auto: saved.auto, status: off ? 'unavailable' : 'idle', error: off || undefined });
      if (off) { log.info(`updates: ${off}`); return; }
      void poolAssets(path.join(root, ASSETS));
      schedule(t.firstCheckMs);
    },
    stop,
    state: () => state,
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    async act(a) {
      if (a === 'auto-on' || a === 'auto-off') {
        saved = { ...saved, auto: a === 'auto-on' };
        save();
        set({ auto: saved.auto });
        if (saved.auto && state.status !== 'unavailable') void kick();
        return state;
      }
      if (state.status === 'unavailable' || stopped) return state;
      if (a === 'apply') {
        applyWanted = true;
        void kick();
        return state;
      }
      // A check may turn into a build. Whoever asked gets an answer then, not minutes later.
      const underway = (): boolean => !!running && (state.status === 'building' || state.status === 'ready' || state.status === 'restarting');
      if (running) await settled(running, underway);
      if (stopped || underway()) return state;
      set({ status: 'checking' });
      await settled(kick(), () => state.status !== 'checking');
      return state;
    },
  };

  /** Until `work` ends or the state has become what `is` looks for, whichever is first. */
  async function settled(work: Promise<void>, is: () => boolean): Promise<void> {
    let off = (): void => {};
    await Promise.race([work, new Promise<void>(resolve => {
      const look = (): void => { if (is() || stopped) resolve(); };
      listeners.add(look);
      off = () => { listeners.delete(look); };
      look();
    })]);
    off();
  }
}

const ACTIONS = ['check', 'apply', 'auto-on', 'auto-off'] as const;
type Action = (typeof ACTIONS)[number];

export function registerUpdate(router: Router, services: Pick<Services, 'update'>): void {
  router.on('GET', 'update', () => services.update.state());
  router.on('POST', 'update', async ctx => {
    const b = await ctx.json<{ action?: unknown }>(1024);
    const action = ACTIONS.find(a => a === b?.action) as Action | undefined;
    if (!action) throw new HttpError(400, 'bad-request', `action must be one of ${ACTIONS.join(', ')}`);
    return services.update.act(action);
  });
}
