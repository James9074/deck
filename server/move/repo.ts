// A git checkout on another machine as it is here: its commits, its branch, what is staged, what is not, and new files. Nothing is pushed
// anywhere. It travels as a bundle of one commit that nobody else sees; its parents are what is checked out and what is staged.
//
// Where it arrives nothing is lost. A checkout that has changes of its own is left as it is, and a worktree beside it is made. One that has
// only what it had when the session left from there is brought up to date, and what it had is kept under refs/deck/kept.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { mkdirs } from './plan.ts';

export class GitError extends Error {}
/** With the person's own settings, as filters (LFS) have to run, but no hooks, no questions and no network. */
export async function git(cwd: string, args: string[], o: { env?: Record<string, string>; ms?: number; input?: string; ok?: number[] } = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', LANGUAGE: 'en', LC_ALL: 'C', GIT_AUTHOR_NAME: 'deck', GIT_AUTHOR_EMAIL: 'deck@localhost', GIT_COMMITTER_NAME: 'deck', GIT_COMMITTER_EMAIL: 'deck@localhost' };
  for (const k of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE|CEILING_DIRECTORIES)$/.test(k)) delete env[k];
  Object.assign(env, o.env);
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', 'umask 022; exec git "$@"', 'git', '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.quotePath=false', '-c', 'advice.detachedHead=false', ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let size = 0, err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), o.ms ?? 120_000);
    child.on('error', e => { clearTimeout(timer); reject(new GitError(e.message)); });
    child.stdout.on('data', (c: Buffer) => { size += c.length; if (size < 64 << 20) out.push(c); });
    child.stderr.on('data', (c: Buffer) => { if (err.length < 4096) err += c.toString('utf8'); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0 || (code !== null && o.ok?.includes(code))) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new GitError(/^(?:fatal|error): ([^\n]*)/m.exec(err)?.[1] ?? (err.trim().split('\n').at(-1) || `git ${args[0]} ended with ${code}`)));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(o.input ?? '');
  });
}
const line = async (cwd: string, ...args: string[]): Promise<string> => (await git(cwd, args)).trim();
const maybe = (cwd: string, ...args: string[]): Promise<string | undefined> => line(cwd, ...args).then(s => s || undefined, () => undefined);
const there = (p: string): Promise<boolean> => fsp.lstat(p).then(() => true, () => false);

export interface Checkout {
  path: string; root: string /* the main one; the same unless it is a worktree */; worktree: boolean;
  head: string; branch?: string; remote?: string /* without a name or password in it */; first: string[] /* how it began: what says that two are the same repository */;
  changed: number; ahead: number /* commits that no remote has */; bytes: number; busy?: string; partial?: true;
}

const noSecret = (url: string | undefined): string | undefined => url?.replace(/^([a-z+]+:\/\/)[^@/]*@/i, (m, p: string) => (/^ssh/i.test(p) ? m : p));
/** The same repository behind two ways to write it: git@host:a/b.git and https://host/a/b. */
export const sameRemote = (a: string | undefined, b: string | undefined): boolean => {
  const k = (u: string): string => u.trim().replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]*@/, '').replace(/^([^/:]+):(?:\d+\/)?/, '$1/').replace(/\.git\/?$|\/$/, '').toLowerCase();
  return !!a && !!b && k(a) === k(b);
};

/** The checkout a path is in. Undefined: none, or one that cannot go as one (no commit yet, a bare or a shallow one). */
export async function inspect(path: string): Promise<Checkout | undefined> {
  const top = await maybe(path, 'rev-parse', '--show-toplevel');
  if (!top) return undefined;
  const [common, head, shallow] = await Promise.all([maybe(top, 'rev-parse', '--path-format=absolute', '--git-common-dir'), maybe(top, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'), maybe(top, 'rev-parse', '--is-shallow-repository')]);
  if (!common || basename(common) !== '.git' || !head || shallow === 'true') return undefined;
  const root = dirname(common), [branch, remote, first, status, ahead, count, dir] = await Promise.all([
    maybe(top, 'symbolic-ref', '-q', '--short', 'HEAD'), maybe(top, 'remote', 'get-url', 'origin'), maybe(top, 'rev-list', '--max-parents=0', '--max-count=20', 'HEAD'),
    git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ':/', NOT_OURS]).catch(() => ''), maybe(top, 'rev-list', '--count', 'HEAD', '--not', '--remotes'), maybe(top, 'count-objects', '-v'), maybe(top, 'rev-parse', '--path-format=absolute', '--git-dir'),
  ]);
  let busy: string | undefined;
  for (const [f, what] of [['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase'], ['MERGE_HEAD', 'a merge'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert'], ['BISECT_LOG', 'a bisect']] as const) if (dir && !busy && await there(join(dir, f))) busy = what;
  const kb = (k: string): number => Number(new RegExp(`^${k}: (\\d+)`, 'm').exec(count ?? '')?.[1] ?? 0);
  const url = noSecret(remote);
  return { path: top, root, worktree: top !== root, head, ...(branch ? { branch } : {}), ...(url ? { remote: url } : {}), first: (first ?? '').split('\n').filter(Boolean), changed: status.split('\0').filter(Boolean).length, ahead: Number(ahead ?? 0), bytes: (kb('size') + kb('size-pack')) * 1024, ...(busy ? { busy } : {}) };
}

/** Claude's worktrees are in the main checkout; they are no files of it. */
const NOT_OURS = ':(exclude,top).claude/worktrees';

/** What it is at, with everything that is not ignored, as a tree. Nothing about the checkout changes. */
export async function treeOf(path: string, leave: readonly string[] = []): Promise<string> {
  const own = await line(path, 'rev-parse', '--path-format=absolute', '--git-path', 'index'), tmp = join(tmpdir(), `deck-index-${randomBytes(8).toString('hex')}`), env = { GIT_INDEX_FILE: tmp };
  try {
    await fsp.copyFile(own, tmp).catch(() => undefined);
    await git(path, ['add', '-A', '--', ':/', NOT_OURS, ...leave.map(p => `:(exclude,top,literal)${p}`)], { env });
    const was = new Set((await git(path, ['ls-tree', '-r', '-z', 'HEAD'])).split('\0').filter(l => l.startsWith('160000')).map(l => l.slice(l.indexOf('\t') + 1)));
    const nested = (await git(path, ['ls-files', '-s', '-z'], { env })).split('\0').filter(l => l.startsWith('160000')).map(l => l.slice(l.indexOf('\t') + 1)).filter(p => !was.has(p));
    if (nested.length) await git(path, ['update-index', '-z', '--force-remove', '--stdin'], { env, input: `${nested.join('\0')}\0` }); // a repository in it is not a part of it
    return (await git(path, ['write-tree'], { env })).trim();
  } finally { await Promise.all([fsp.rm(tmp, { force: true }), fsp.rm(`${tmp}.lock`, { force: true })]); }
}

/** New files that are large: whoever moves says whether they come. */
export async function bigOnes(path: string, over: number): Promise<{ path: string; size: number }[]> {
  const out = (await git(path, ['ls-files', '-z', '--others', '--exclude-standard', '--', ':/', NOT_OURS]).catch(() => '')).split('\0').filter(Boolean).slice(0, 20_000), big: { path: string; size: number }[] = [];
  for (const p of out) { const st = await fsp.lstat(join(path, p)).catch(() => undefined); if (st?.isFile() && st.size > over) big.push({ path: p, size: st.size }); }
  return big.sort((a, b) => b.size - a.size).slice(0, 50);
}
/** Ignored files that a program may need to run at all. */
export async function settingsOf(path: string): Promise<string[]> {
  const out = (await git(path, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', ':/', NOT_OURS]).catch(() => '')).split('\0').filter(Boolean);
  return out.filter(p => !p.endsWith('/') && /(?:^|\/)(?:\.env(?:\.[\w.-]+)?|\.dev\.vars|local\.properties|[\w.-]+\.local\.(?:json|ya?ml|toml)|secrets?\.(?:json|ya?ml|toml))$/.test(p)).slice(0, 30);
}

const KNOWN = 400;
/** What another machine need not be sent. */
export async function tipsOf(path: string): Promise<string[]> {
  const all = (await git(path, ['for-each-ref', `--count=${KNOWN}`, '--sort=-committerdate', '--format=%(objectname)', 'refs/heads', 'refs/remotes']).catch(() => '')).split('\n').filter(Boolean), head = await maybe(path, 'rev-parse', 'HEAD');
  return [...new Set([...(head ? [head] : []), ...all])];
}

export interface Parcel { head: string; branch?: string; wip: string; tree: string; staged: string; main?: { sha: string; branch: string } }
const refOf = (id: string): string => `refs/deck/move/${id}`;

/** Into one file. `known`: commits the other machine has. */
export async function bundle(c: Pick<Checkout, 'path' | 'root' | 'worktree' | 'branch'>, id: string, known: readonly string[], leave: readonly string[], file: string): Promise<Parcel> {
  const head = await line(c.path, 'rev-parse', '--verify', 'HEAD^{commit}'), tree = await treeOf(c.path, leave);
  const staged = await maybe(c.path, 'write-tree') ?? tree; // none while there are conflicts
  const index = (await git(c.path, ['commit-tree', staged, '-p', head, '-m', 'what was staged'])).trim();
  const mainSha = c.worktree ? await maybe(c.root, 'rev-parse', '--verify', 'HEAD^{commit}') : undefined, mainBranch = mainSha ? await maybe(c.root, 'symbolic-ref', '-q', '--short', 'HEAD') ?? 'main' : undefined;
  const wip = (await git(c.path, ['commit-tree', tree, '-p', head, '-p', index, ...(mainSha && mainSha !== head ? ['-p', mainSha] : []), '-m', 'what was not committed'])).trim();
  await git(c.path, ['update-ref', refOf(id), wip]);
  try {
    const have: string[] = [];
    for (const l of (await git(c.path, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], { input: `${known.slice(0, KNOWN + 1).filter(k => /^[0-9a-f]{40,64}$/.test(k)).join('\n')}\n` })).split('\n')) { const m = /^commit ([0-9a-f]+)$/.exec(l); if (m) have.push(m[1]!); }
    await git(c.path, ['bundle', 'create', '-q', file, refOf(id), ...(have.length ? ['--not', ...have] : [])], { ms: 30 * 60_000 });
  } finally { await git(c.path, ['update-ref', '-d', refOf(id)]).catch(() => undefined); }
  return { head, ...(c.branch ? { branch: c.branch } : {}), wip, tree, staged, ...(mainSha && mainBranch ? { main: { sha: mainSha, branch: mainBranch } } : {}) };
}

/** How it was when a session left from there. */
export interface WasLike { head: string; tree: string }
export interface Landed { path: string; branch?: string; made: 'clone' | 'worktree' | 'here'; notes: string[]; kept?: string }
export interface Landing { root: string; path: string; worktree: boolean; remote?: string; from: string /* the machine's name */; name: string /* of the session */; was?: WasLike }

/** What is said where something is in the way. */
export class InTheWay extends Error {}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'moved';
async function freeName(taken: (n: string) => Promise<boolean>, name: string): Promise<string> {
  for (let i = 1; ; i++) { const n = i === 1 ? name : `${name}-${i}`; if (!await taken(n)) return n; }
}
const isEmpty = (p: string): Promise<boolean> => fsp.readdir(p).then(x => !x.length, () => true);

export async function land(p: Parcel, file: string, id: string, at: Landing): Promise<Landed> {
  const ref = refOf(id), notes: string[] = [];
  const fetchInto = (cwd: string): Promise<string> => git(cwd, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-auto-gc', file, `+${ref}:${ref}`], { ms: 30 * 60_000 });
  const repo = await maybe(at.root, 'rev-parse', '--show-toplevel');
  let fresh = false;
  if (!repo || await fsp.realpath(repo) !== await fsp.realpath(at.root).catch(() => at.root)) {
    if (await there(at.root) && !await isEmpty(at.root)) throw new InTheWay(`${at.root} is there already and is something else`);
    fresh = true;
    await mkdirs(at.root);
    try {
      await git(at.root, ['init', '-q', '-b', (at.worktree ? p.main?.branch : p.branch) ?? 'main']);
      await fetchInto(at.root);
      if (at.remote) await git(at.root, ['remote', 'add', 'origin', at.remote]);
      if (at.worktree && p.main) await git(at.root, ['checkout', '-q', '-f', '-B', p.main.branch, p.main.sha]);
      else if (at.worktree) await git(at.root, ['checkout', '-q', '-f', '--detach', p.head]);
      else await git(at.root, p.branch ? ['checkout', '-q', '-f', '-B', p.branch, p.head] : ['checkout', '-q', '-f', '--detach', p.head]);
    } catch (e) { await fsp.rm(at.root, { recursive: true, force: true }); throw e; }
  } else {
    await fetchInto(at.root).catch((e: Error) => { throw new InTheWay(`${at.root} is another repository, or lacks what this one builds on (${e.message})`); });
    const kin = await maybe(at.root, 'merge-base', p.head, 'HEAD') ?? await maybe(at.root, 'merge-base', p.head, 'refs/remotes/origin/HEAD');
    if (!kin && !sameRemote(at.remote, await maybe(at.root, 'remote', 'get-url', 'origin'))) { await git(at.root, ['update-ref', '-d', ref]); throw new InTheWay(`${at.root} is another repository`); }
  }

  const git1 = (cwd: string, ...args: string[]): Promise<string> => git(cwd, args);
  const tipOf = (b: string): Promise<string | undefined> => maybe(at.root, 'rev-parse', '--verify', '-q', `refs/heads/${b}`);
  const isBefore = (a: string, b: string): Promise<boolean> => git1(at.root, 'merge-base', '--is-ancestor', a, b).then(() => true, () => false);
  const outIn = async (b: string): Promise<string | undefined> => {
    let w = '';
    for (const l of (await git1(at.root, 'worktree', 'list', '--porcelain')).split('\n')) { if (l.startsWith('worktree ')) w = l.slice(9); else if (l === `branch refs/heads/${b}`) return w; }
    return undefined;
  };
  /** The branch under its own name where that loses nothing; else under another. */
  const branchFor = async (path: string): Promise<string | undefined> => {
    if (!p.branch) return undefined;
    const tip = await tipOf(p.branch), out = await outIn(p.branch), mine = out !== undefined && await fsp.realpath(out).catch(() => out) === await fsp.realpath(path).catch(() => path);
    if ((!tip || tip === p.head || await isBefore(tip, p.head)) && (!out || mine)) return p.branch;
    const n = await freeName(async x => await tipOf(x) !== undefined, `${p.branch}-from-${slug(at.from)}`);
    notes.push(tip && tip !== p.head && !await isBefore(tip, p.head) ? `The branch ${p.branch} has other commits here, so this one is called ${n}` : `The branch ${p.branch} is checked out at ${out} here, so this one is called ${n}`);
    return n;
  };
  const addTree = async (path: string): Promise<{ path: string; branch?: string }> => {
    await mkdirs(dirname(path));
    await git1(at.root, 'worktree', 'prune');
    const b = await branchFor(path), tip = b ? await tipOf(b) : undefined;
    if (b && tip && tip !== p.head) await git1(at.root, 'branch', '-q', '-f', b, p.head);
    await git(at.root, ['worktree', 'add', '-q', ...(b ? (tip ? [path, b] : ['-b', b, path, p.head]) : ['--detach', path, p.head])]);
    return { path, ...(b ? { branch: b } : {}) };
  };
  const beside = async (): Promise<{ path: string; branch?: string }> => {
    const dir = join(at.root, '.claude', 'worktrees'), n = await freeName(x => there(join(dir, x)), slug(at.name));
    return addTree(join(dir, n));
  };

  let made: Landed['made'], path: string, branch: string | undefined, kept: string | undefined;
  if (fresh && !at.worktree) { made = 'clone'; path = at.root; branch = p.branch; }
  else if (!await there(at.path) || (await isEmpty(at.path) && at.path !== at.root)) { made = fresh ? 'clone' : 'worktree'; ({ path, branch } = await addTree(at.path)); }
  else {
    const now = await inspect(at.path), same = now && await fsp.realpath(now.root).catch(() => '') === await fsp.realpath(at.root) && await fsp.realpath(now.path) === await fsp.realpath(at.path);
    const tree = same && !now.busy ? await treeOf(now.path) : undefined, untouched = !!tree && now!.head === at.was?.head && tree === at.was.tree, clean = !!tree && now!.changed === 0;
    const own = now?.branch, forward = same && (own === undefined || own === p.branch || untouched) && (untouched || await isBefore(now.head, p.head));
    if (same && (clean || untouched) && forward) {
      made = 'here'; path = at.path;
      if (untouched && !clean) {
        kept = `refs/deck/kept/${id}`;
        await git1(path, 'update-ref', kept, (await git1(path, 'commit-tree', tree!, '-p', now.head, '-m', 'as it was before the session came back')).trim());
        const old = (await git1(path, 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', now.head, tree!)).split('\0').filter(Boolean), next = new Set((await git1(path, 'ls-tree', '-r', '-z', '--name-only', p.tree)).split('\0'));
        await git1(path, 'reset', '-q', '--hard');
        for (const f of old) if (!next.has(f)) { // new then, and not any more
          await fsp.rm(join(path, f), { force: true });
          for (let d = dirname(f); d !== '.'; d = dirname(d)) { try { await fsp.rmdir(join(path, d)); } catch { break; } }
        }
      }
      branch = await branchFor(path);
      await git(path, branch ? ['checkout', '-q', '-f', '-B', branch, p.head] : ['checkout', '-q', '-f', '--detach', p.head]);
    } else {
      made = 'worktree';
      notes.push(`${at.path} has ${!same ? 'something else in it' : now.busy ? `${now.busy} under way` : clean ? 'other commits' : 'changes of its own'} here, so this is a worktree beside it`);
      ({ path, branch } = await beside());
    }
  }

  const headTree = await line(path, 'rev-parse', `${p.head}^{tree}`);
  if (p.tree !== headTree) await git(path, ['restore', `--source=${p.tree}`, '--worktree', '--', ':/']);
  if (p.staged !== headTree) { await git(path, ['read-tree', p.staged]); await git(path, ['update-index', '-q', '--refresh'], { ok: [1] }); }
  await git(at.root, ['update-ref', '-d', ref]).catch(() => undefined);
  if (branch && await maybe(path, 'rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`)) await git(path, ['branch', '-q', `--set-upstream-to=origin/${branch}`]).catch(() => undefined);
  const got = await treeOf(path).catch(() => '');
  if (got !== p.tree) {
    const off = (await git(path, ['diff', '--name-only', '-z', p.tree, got]).catch(() => '')).split('\0').filter(Boolean);
    notes.push(`${off.length || 'Some'} ${off.length === 1 ? 'file is' : 'files are'} not exactly as ${off.length === 1 ? 'it was' : 'they were'}${off.length ? `: ${off.slice(0, 5).join(', ')}` : ''}`);
  }
  if (await there(join(path, '.gitmodules'))) notes.push('It has submodules. Run `git submodule update --init` there');
  return { path, ...(branch ? { branch } : {}), made, notes, ...(kept ? { kept } : {}) };
}

/** A path in a checkout, seen from its top; undefined when it is not in it. */
export const within = (top: string, p: string): string | undefined => { const r = relative(top, p); return r.startsWith('..') || r.startsWith('/') ? undefined : r; };
