// Files: listings, previews, raw bytes, fuzzy names for @ mentions, and the working tree diff.
//
// Full machine access is intended. What has to hold here: nothing hangs (special files are never opened, everything has a
// deadline), nothing runs (git is told to ignore whatever a repository's own config would execute), and file content never becomes
// a page or a script on our origin.

import { spawn } from 'node:child_process';
import type { Dirent, Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Diff, DiffHunk, DirEntry, DirListing, FileContent } from '../shared/types.ts';
import { HttpError, type Config, type Ctx, type FilesService, type Log, type MediaService, type Router, type Services } from './services.ts';
import {
  SANDBOX_HEADERS, SpecialFileError, contentDisposition, etagMatches, extOf, isImagePath, limiter, mimeFromName, openRegular, readAt, sendBytes,
  setHeaders, sniffImage, specialKind, whileWanted, widthParam, withDeadline, type MediaModule,
} from './claude/media.ts';

const MAX_ENTRIES = 5000;
const MAX_NAMES = 200_000; // names read before sorting and cutting
const TEXT_MAX = 1 << 20;
const PREVIEW_MAX = 128 << 10; // head of a text file that is too large
const GIT_STATUS_MS = 2000;

/* ----------------------------------------------------------------- paths */

/** Absolute and free of NUL. `..` is resolved: there is no root to escape from. */
export function absPath(p: unknown): string {
  if (typeof p !== 'string' || p === '') throw new HttpError(400, 'bad-path', 'A path is needed');
  if (p.includes('\0')) throw new HttpError(400, 'bad-path', 'That path is not valid');
  if (!p.startsWith('/')) throw new HttpError(400, 'bad-path', 'The path must be absolute');
  if (Buffer.byteLength(p) > 4096) throw new HttpError(400, 'bad-path', 'That path is too long');
  return path.resolve(p);
}

const inside = (dir: string, p: string): boolean => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`);

export function displayPath(p: string, home: string, cwd?: string): string {
  if (cwd && p !== cwd && inside(cwd, p)) return path.relative(cwd, p);
  return p === home ? '~' : home !== '/' && inside(home, p) ? `~${p.slice(home.length)}` : p;
}

function fsError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  switch ((e as NodeJS.ErrnoException)?.code) {
    case 'ENOENT': case 'ENOTDIR': return new HttpError(404, 'not-found', 'There is nothing at that path');
    case 'EACCES': case 'EPERM': return new HttpError(403, 'forbidden', 'This machine does not allow reading that');
    case 'ELOOP': return new HttpError(400, 'link-loop', 'That link points back to itself');
    case 'ENAMETOOLONG': return new HttpError(400, 'bad-path', 'That path is too long');
    case 'ETIMEDOUT': case 'EIO': case 'ESTALE': case 'EHOSTDOWN': return new HttpError(502, 'io-error', 'The disk did not answer');
    default: return new HttpError(500, 'io-error', 'That could not be read');
  }
}

/* ------------------------------------------------------------------ text */

export interface Decoded { text: string; charset: string }

/** Text with its encoding, or null when the bytes are not text. `partial`: the buffer is only the head of the file. */
export function decodeText(b: Buffer, partial = false): Decoded | null {
  if (b.length === 0) return { text: '', charset: 'utf-8' };
  const as = (charset: string, skip = 0): Decoded => ({ text: new TextDecoder(charset).decode(b.subarray(skip), { stream: partial }), charset });
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return as('utf-8', 3);
  if (b[0] === 0xff && b[1] === 0xfe) return b.length >= 4 && b[2] === 0 && b[3] === 0 ? null : as('utf-16le', 2);
  if (b[0] === 0xfe && b[1] === 0xff) return as('utf-16be', 2);

  const n = Math.min(b.length, 8192);
  let zeros = 0, oddZeros = 0, control = 0;
  for (let i = 0; i < n; i++) {
    const c = b[i]!;
    if (c === 0) { zeros++; if (i & 1) oddZeros++; }
    else if (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 8 && c !== 27) control++;
  }
  if (zeros) {
    const half = n / 2, evenZeros = zeros - oddZeros;
    if (n >= 8 && oddZeros > half * 0.4 && evenZeros < half * 0.05) return as('utf-16le');
    if (n >= 8 && evenZeros > half * 0.4 && oddZeros < half * 0.05) return as('utf-16be');
    return null;
  }
  if (control > n * 0.1) return null;
  if (b.includes(0)) return null; // a text head on a binary body, such as a self-extracting script
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: partial }), charset: 'utf-8' };
  } catch {
    return as('windows-1252');
  }
}

const LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', pyi: 'python', rb: 'ruby', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift', scala: 'scala',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', ino: 'cpp', m: 'objectivec', mm: 'objectivec', cs: 'csharp', fs: 'fsharp',
  php: 'php', pl: 'perl', pm: 'perl', lua: 'lua', r: 'r', jl: 'julia', dart: 'dart', ex: 'elixir', exs: 'elixir', erl: 'erlang', hs: 'haskell',
  clj: 'clojure', lisp: 'lisp', el: 'lisp', scm: 'scheme', ml: 'ocaml', nim: 'nim', zig: 'zig', v: 'verilog', sv: 'verilog', vhd: 'vhdl',
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'shell', ps1: 'powershell', bat: 'dos', cmd: 'dos', asm: 'x86asm', s: 'armasm',
  json: 'json', jsonc: 'json', json5: 'json', jsonl: 'json', webmanifest: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini',
  env: 'bash', properties: 'properties', xml: 'xml', html: 'xml', htm: 'xml', svg: 'xml', plist: 'xml', vue: 'xml', svelte: 'xml', xhtml: 'xml',
  css: 'css', scss: 'scss', less: 'less', styl: 'stylus', sql: 'sql', graphql: 'graphql', gql: 'graphql', proto: 'protobuf', md: 'markdown',
  markdown: 'markdown', mdx: 'markdown', tex: 'latex', diff: 'diff', patch: 'diff', cmake: 'cmake', mk: 'makefile', nix: 'nix', tf: 'ini', dts: 'dts',
  dtsi: 'dts', ld: 'ld', gradle: 'gradle', groovy: 'groovy', vim: 'vim', awk: 'awk', tcl: 'tcl', gcode: 'gcode', glsl: 'glsl', scad: 'cpp',
};
const LANG_NAMES: Record<string, string> = {
  makefile: 'makefile', gnumakefile: 'makefile', dockerfile: 'dockerfile', containerfile: 'dockerfile', jenkinsfile: 'groovy', gemfile: 'ruby',
  rakefile: 'ruby', 'cmakelists.txt': 'cmake', '.bashrc': 'bash', '.zshrc': 'bash', '.profile': 'bash', '.bash_profile': 'bash', '.zprofile': 'bash',
  '.gitconfig': 'ini', '.gitmodules': 'ini', '.editorconfig': 'ini', '.npmrc': 'ini', '.prettierrc': 'json', '.babelrc': 'json', 'nginx.conf': 'nginx',
  kconfig: 'plaintext', 'go.mod': 'go',
};
const SHEBANG: [RegExp, string][] = [
  [/\b(?:ba|z|da|k)?sh\b/, 'bash'], [/\bpython[\d.]*\b/, 'python'], [/\b(?:node|deno|bun|tsx)\b/, 'javascript'], [/\bruby\b/, 'ruby'], [/\bperl\b/, 'perl'],
  [/\bphp\b/, 'php'], [/\blua\b/, 'lua'], [/\bawk\b/, 'awk'],
];

/** A highlight.js language name, or undefined. */
export function guessLang(file: string, head = ''): string | undefined {
  const base = path.basename(file).toLowerCase();
  const byName = LANG_NAMES[base] ?? (/^dockerfile[.-]/.test(base) ? 'dockerfile' : /^\.env(\.|$)/.test(base) ? 'bash' : undefined);
  if (byName) return byName;
  const byExt = LANG[extOf(file)];
  if (byExt) return byExt;
  const bang = /^#!([^\r\n]{0,200})/.exec(head)?.[1];
  return bang ? SHEBANG.find(([re]) => re.test(bang))?.[1] : undefined;
}

/* ------------------------------------------------------------------- git */

interface GitOut { ok: boolean; code: number | null; out: Buffer; err: string; cut?: 'time' | 'size' }
type GitConfig = [key: string, value: string][];

// A repository's own config can name programs that git runs during a plain status or diff (fsmonitor, filters, textconv, external
// diff, fetching missing objects). Looking at a folder must not run them.
const GIT_SAFE: GitConfig = [
  ['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null'], ['core.pager', 'cat'], ['core.quotePath', 'false'],
  ['safe.bareRepository', 'explicit'], ['submodule.recurse', 'false'], ['diff.suppressBlankEmpty', 'false'], ['diff.autoRefreshIndex', 'false'],
];
const GIT_ENV_KEEP = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'DEVELOPER_DIR'];

function gitEnv(config: GitConfig, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of GIT_ENV_KEEP) if (process.env[k] !== undefined) env[k] = process.env[k];
  // A missing object would be fetched with whatever transport program the repository names. GIT_NO_LAZY_FETCH only exists since 2.45;
  // the list of allowed protocols works in every git and beats protocol.<name>.allow in the repository. No protocol can be called "/".
  // LANGUAGE: the errors are read below.
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '/', GIT_PAGER: 'cat', GIT_LITERAL_PATHSPECS: '1', LANGUAGE: 'en',
  });
  if (!root.includes(':')) env.GIT_CEILING_DIRECTORIES = path.dirname(root);
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

/** Never rejects, and always answers in time. `cut`: out of time or over the size cap; `out` holds what arrived. `root` defaults to `cwd`. */
function runGit(cwd: string, args: string[], o: { ms: number; max?: number; config?: GitConfig; root?: string }): Promise<GitOut> {
  const max = o.max ?? 16 << 20;
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0, err = '', code: number | null = null, open = 2;
    let timer: NodeJS.Timeout | undefined;
    const finish = (cut?: GitOut['cut']): void => {
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ ok: code === 0 && !cut, code, out: Buffer.concat(chunks), err, ...(cut ? { cut } : {}) });
    };
    // A group of its own, so that a filter it started dies with it.
    const child = spawn('git', ['--no-pager', ...args], { cwd, env: gitEnv([...GIT_SAFE, ...(o.config ?? [])], o.root ?? cwd), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const stop = (cut: GitOut['cut']): void => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      finish(cut); // not when it has died: a process that waits for a dead disk does not
    };
    const over = (): void => { if (--open === 0) { clearTimeout(timer); timer = setTimeout(finish, 300); } }; // something it left behind may hold on to its error output
    timer = setTimeout(() => stop('time'), Math.max(1, o.ms));
    child.on('error', e => { err ||= e.message; finish(); });
    child.on('exit', c => { code = c; over(); });
    child.on('close', () => finish());
    child.stdout?.on('data', (c: Buffer) => {
      if (size > max) return;
      chunks.push(size + c.length > max ? c.subarray(0, max - size) : c);
      if ((size += c.length) > max) stop('size');
    });
    child.stdout?.on('end', over);
    child.stderr?.on('data', (c: Buffer) => { if (err.length < 4096) err += c.toString('utf8'); });
  });
}

const notARepo = (r: GitOut): boolean => r.code === 128 && /not a git repository|gitfile does not point to a valid repository|must be run in a work tree/.test(r.err);
function gitError(r: GitOut): HttpError {
  if (r.cut === 'time') return new HttpError(504, 'timeout', 'git took too long');
  const said = /^(?:fatal|error): ([^\n]*)/m.exec(r.err)?.[1]?.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 200);
  return new HttpError(502, 'git-failed', said ? `git could not read this repository: ${said}` : 'git could not read this repository');
}

/** The closest folder at or above `dir` with a .git, so a nested worktree or repository answers for itself. `dir` is a real path. */
async function gitRoot(dir: string): Promise<string | null> {
  for (let d = dir; ; d = path.dirname(d)) {
    const st = await fsp.stat(path.join(d, '.git')).catch(() => null);
    if (st && (st.isDirectory() || st.isFile())) return d;
    if (d === path.dirname(d)) return null;
  }
}

type Filters = { config: GitConfig } | { failed: GitOut };
const filterCache = new Map<string, { at: number; filters: Promise<Filters> }>();

/** Turns off clean, smudge and process filters that the repository itself defines. Filters in the person's own config (LFS) stay, but not what the repository adds to them. */
function ownFilters(root: string, ms: number): Promise<Filters> {
  const hit = filterCache.get(root);
  if (hit && Date.now() - hit.at < 5000) return hit.filters;
  const filters = runGit(root, ['config', '--list', '--show-scope', '--name-only', '-z'], { ms, max: 1 << 20 }).then((r): Filters => {
    if (!r.ok) { filterCache.delete(root); return { failed: r }; }
    const config: GitConfig = [], f = r.out.toString('utf8').split('\0');
    for (let i = 0; i + 1 < f.length; i += 2) {
      if (f[i] !== 'local' && f[i] !== 'worktree') continue;
      if (/^(filter\.[\s\S]+\.(clean|smudge|process)|lfs\.extension\.[\s\S]+)$/.test(f[i + 1]!)) config.push([f[i + 1]!, '']);
      else if (/^filter\.[\s\S]+\.required$/.test(f[i + 1]!)) config.push([f[i + 1]!, 'false']);
    }
    return { config };
  });
  if (filterCache.size > 50) filterCache.clear();
  filterCache.set(root, { at: Date.now(), filters });
  return filters;
}

type Letter = NonNullable<DirEntry['git']>;
export interface GitStatus { branch: string; changed: { path: string; letter: Letter }[] }

/** `git status --porcelain=v2 --branch -z`. Paths are relative to the root; an untracked folder ends in a slash. */
export function parseStatus(out: string): GitStatus {
  const fields = out.split('\0'), changed: GitStatus['changed'] = [];
  let branch = '', oid = '';
  const after = (s: string, spaces: number): string => {
    let at = -1;
    for (let i = 0; i < spaces; i++) if ((at = s.indexOf(' ', at + 1)) < 0) return '';
    return s.slice(at + 1);
  };
  for (let i = 0; i < fields.length; i++) {
    const s = fields[i]!;
    const push = (p: string, letter: Letter): void => { if (p) changed.push({ path: p, letter }); };
    switch (s[0]) {
      case '#':
        if (s.startsWith('# branch.head ')) branch = s.slice(14);
        else if (s.startsWith('# branch.oid ')) oid = s.slice(13);
        break;
      case '1': {
        const xy = s.slice(2, 4);
        push(after(s, 8), xy.includes('A') ? 'A' : xy.includes('D') ? 'D' : 'M');
        break;
      }
      case '2': push(after(s, 9), s.slice(2, 4).includes('C') ? 'A' : 'R'); i++; break;
      case 'u': push(after(s, 10), 'U'); break;
      case '?': push(s.slice(2), '?'); break;
    }
  }
  return { branch: branch === '(detached)' ? oid.slice(0, 8) : branch, changed };
}

/** Letters for the direct children of `prefix` ("" or "a/b/"). A folder shows the strongest change inside it. */
export function lettersFor(changed: GitStatus['changed'], prefix: string): { all?: Letter; names: Map<string, Letter> } {
  const names = new Map<string, Letter>(), pre = prefix.normalize('NFC');
  for (const c of changed) {
    const p = c.path.normalize('NFC'); // git reports NFC on macOS, the file system what was written
    if (p.endsWith('/') && pre.startsWith(p)) return { all: '?', names };
    if (!p.startsWith(pre)) continue;
    const rest = p.slice(pre.length), slash = rest.indexOf('/');
    if (slash < 0 || slash === rest.length - 1) { names.set(rest.replace(/\/$/, ''), c.letter); continue; }
    const dir = rest.slice(0, slash), had = names.get(dir);
    const letter: Letter = c.letter === 'U' || had === 'U' ? 'U' : c.letter === '?' && (!had || had === '?') ? '?' : 'M';
    names.set(dir, letter);
  }
  return { names };
}

/* ------------------------------------------------------------------ diff */

export interface DiffCaps { files: number; fileLines: number; totalLines: number; lineChars: number }
export const DIFF_CAPS: DiffCaps = { files: 400, fileLines: 2000, totalLines: 20_000, lineChars: 2000 };

/** Git's C-style quoting: "na\"me\n\303\251". Returns the text and where it ended. */
function unquote(s: string, at: number): { text: string; end: number } | null {
  if (s[at] !== '"') return null;
  const bytes: Buffer[] = [], esc: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '"': '"', '\\': '\\' };
  for (let i = at + 1; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"') return { text: Buffer.concat(bytes).toString('utf8'), end: i + 1 };
    if (c !== '\\') {
      const cp = String.fromCodePoint(s.codePointAt(i)!);
      bytes.push(Buffer.from(cp));
      i += cp.length - 1;
      continue;
    }
    const oct = /^[0-7]{3}/.exec(s.slice(i + 1, i + 4))?.[0];
    if (oct) { bytes.push(Buffer.from([parseInt(oct, 8)])); i += 3; } else { bytes.push(Buffer.from(esc[s[++i] ?? ''] ?? '')); }
  }
  return null;
}
const headerPath = (s: string): string => unquote(s, 0)?.text ?? s.replace(/\t$/, '');
const stripSide = (p: string): string => p.replace(/^[ab]\//, '');

/** The name in "diff --git a/X b/X", which is only needed when both sides are the same. */
function gitLinePath(rest: string): string {
  const q = unquote(rest, 0);
  if (q) return stripSide(q.text);
  return rest.slice(2, 2 + (rest.length - 5) / 2);
}

export interface PatchFile { path: string; created: boolean; hunks: DiffHunk[]; lines: number; truncated: boolean }

/** Parse `git diff -p` output. Content lines always start with ' ', '+', '-' or '\\', so file headers cannot be forged by content. */
export function parsePatch(patch: string, caps: DiffCaps = DIFF_CAPS): PatchFile[] {
  const out: PatchFile[] = [];
  let cur: PatchFile | null = null, hunk: DiffHunk | null = null, oldLeft = 0, newLeft = 0, total = 0;
  for (let at = 0; at < patch.length;) {
    let nl = patch.indexOf('\n', at);
    if (nl < 0) nl = patch.length;
    const first = patch[at]!;
    if (cur && hunk && (oldLeft > 0 || newLeft > 0) && (first === ' ' || first === '+' || first === '-' || first === '\\')) {
      if (first !== '\\') {
        if (first !== '+') oldLeft--;
        if (first !== '-') newLeft--;
        if (cur.lines >= caps.fileLines || total >= caps.totalLines) cur.truncated = true;
        else {
          hunk.lines.push(nl - at > caps.lineChars ? `${patch.slice(at, at + caps.lineChars)}…` : patch.slice(at, nl));
          cur.lines++;
          total++;
        }
      }
      at = nl + 1;
      continue;
    }
    const line = patch.slice(at, Math.min(nl, at + 20_000));
    at = nl + 1;
    if (line.startsWith('diff --git ')) {
      cur = { path: gitLinePath(line.slice(11)), created: false, hunks: [], lines: 0, truncated: false };
      out.push(cur);
      hunk = null;
    } else if (!cur || line.startsWith('\\')) {
      continue;
    } else if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      oldLeft = Number(m[2] ?? 1);
      newLeft = Number(m[4] ?? 1);
      hunk = { oldStart: Number(m[1]), newStart: Number(m[3]), lines: [] };
      if (cur.lines >= caps.fileLines || total >= caps.totalLines) cur.truncated = true;
      else cur.hunks.push(hunk);
    } else if (hunk) {
      continue;
    } else if (line.startsWith('new file mode')) cur.created = true;
    else if (line.startsWith('rename to ')) cur.path = headerPath(line.slice(10));
    else if (line.startsWith('copy to ')) cur.path = headerPath(line.slice(8));
    else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const p = headerPath(line.slice(4));
      if (p !== '/dev/null') cur.path = stripSide(p);
    }
  }
  return out;
}

/** `--numstat -z` and then, after an empty field, the patch. `whole`: every file was counted, whatever is missing of the patch. */
export function splitDiffOutput(out: Buffer): { counts: Map<string, { add: number; del: number }>; patch: string; whole: boolean } {
  const counts = new Map<string, { add: number; del: number }>();
  let at = 0;
  const field = (): string | null => {
    const end = out.indexOf(0, at);
    if (end < 0) return null;
    const s = out.toString('utf8', at, end);
    at = end + 1;
    return s;
  };
  for (;;) {
    if (at >= out.length) return { counts, patch: '', whole: false };
    const s = field();
    if (s === null) return { counts, patch: '', whole: false }; // cut off inside the counts
    if (s === '') break;
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(s);
    if (!m) break;
    let name: string | null = m[3]!;
    if (name === '') { field(); name = field(); } // a rename: old, then new
    if (name) counts.set(name, { add: Number(m[1]) || 0, del: Number(m[2]) || 0 });
  }
  return { counts, patch: out.toString('utf8', at), whole: true };
}

/* ------------------------------------------------------------------ find */

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.jj', '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.cache',
  '.gradle', '.m2', '.cargo', '.rustup', '.npm', '.pnpm-store', '.yarn', '.nvm', '.next', '.nuxt', '.turbo', '.parcel-cache', '.terraform',
  '.Trash', '.Spotlight-V100', '.fseventsd', 'DerivedData', 'Pods', 'bower_components', 'site-packages', '.deck',
]);
// Walking these makes macOS ask for permission, and the read waits for the answer.
const SKIP_IN_HOME = new Set(['Library', 'Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public', 'Applications']);
const SKIP_IN_ROOT = new Set(['proc', 'sys', 'dev', 'run', 'System', 'Volumes', 'net', 'cores', 'snap']);
const FIND_CAP = 100_000;
const FIND_FIRST_MS = 120;
const FIND_REFRESH_MS = 60;

/** One index per root: the paths, lowercased copies, and a letter mask per path that rules most of them out at once. */
export class NameIndex {
  paths: string[] = [];
  private lower: string[] = [];
  private masks: number[] = [];
  private bases: number[] = [];
  private seen = new Set<string>();

  add(list: Iterable<string>): void {
    for (const p of list) {
      if (!p || this.paths.length >= FIND_CAP || this.seen.has(p)) continue;
      this.seen.add(p);
      const low = p.toLowerCase();
      this.paths.push(p);
      this.lower.push(low);
      this.masks.push(maskOf(low));
      this.bases.push(low.lastIndexOf('/') + 1);
    }
  }

  search(q: string, limit: number): string[] {
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) {
      const depth = (p: string): number => { let n = 0; for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) n++; return n; };
      return this.paths.map(p => ({ p, d: depth(p) + (p.startsWith('.') ? 1 : 0) })).sort((a, z) => a.d - z.d || (a.p < z.p ? -1 : 1)).slice(0, limit).map(x => x.p);
    }
    const masks = tokens.map(maskOf), keep = Math.max(1, limit);
    const order = (a: { i: number; s: number }, z: { i: number; s: number }): number => z.s - a.s || (this.lower[a.i]! < this.lower[z.i]! ? -1 : 1);
    let hits: { i: number; s: number }[] = [], floor = -Infinity; // the best few, without sorting every match
    for (let i = 0; i < this.paths.length; i++) {
      const m = this.masks[i]!, low = this.lower[i]!;
      let s = 0;
      for (let t = 0; t < tokens.length; t++) {
        const k = (m & masks[t]!) === masks[t] ? scoreToken(low, tokens[t]!, this.paths[i]!, this.bases[i]!) : -1;
        if (k < 0) { s = -1; break; }
        s += k;
      }
      if (s < 0 || (s -= low.length * 0.2) < floor) continue;
      hits.push({ i, s });
      if (hits.length >= keep * 4) { hits = hits.sort(order).slice(0, keep); floor = hits[keep - 1]!.s; }
    }
    return hits.sort(order).slice(0, limit).map(h => this.paths[h.i]!);
  }
}

function maskOf(s: string): number {
  let m = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 97 && c <= 122) m |= 1 << (c - 97);
    else if (c >= 48 && c <= 57) m |= 1 << (26 + ((c - 48) >> 1));
  }
  return m;
}

const isBoundary = (orig: string, i: number): boolean => {
  if (i === 0) return true;
  const p = orig.charCodeAt(i - 1), c = orig.charCodeAt(i);
  return p === 47 || p === 45 || p === 95 || p === 46 || p === 32 || (c >= 65 && c <= 90 && p >= 97 && p <= 122);
};

/** Higher is better, -1 is no match. Name before folder, whole before part, start of a word before its middle. */
function scoreToken(low: string, q: string, orig: string, base: number): number {
  const same = orig.length === low.length ? orig : low; // lowercasing can change the length outside ASCII
  let at = low.indexOf(q, base);
  if (at >= 0) {
    if (at === base) {
      const len = low.length - base;
      return len === q.length ? 1000 : low.charCodeAt(base + q.length) === 46 ? 960 : 900 - Math.min(40, len - q.length);
    }
    for (let i = at; i >= 0; i = low.indexOf(q, i + 1)) if (isBoundary(same, i)) return 800 - Math.min(40, i - base);
    return 700 - Math.min(40, at - base);
  }
  at = low.lastIndexOf(q);
  if (at >= 0) return isBoundary(same, at) ? 600 : 500;
  const inBase = subsequence(low, q, same, base);
  if (inBase >= 0) return 300 + inBase;
  const anywhere = subsequence(low, q, same, 0);
  return anywhere >= 0 ? 100 + anywhere : -1;
}

function subsequence(low: string, q: string, orig: string, from: number): number {
  const last = q.length - 1;
  let k = 0, end = -1;
  for (let i = from; i < low.length; i++) if (low.charCodeAt(i) === q.charCodeAt(k) && k++ === last) { end = i; break; }
  if (end < 0) return -1;
  // Walk back from the end for the tightest match that finishes there.
  let score = 0, next = -1, at = end;
  for (let i = last; i >= 0; i--) {
    const c = q.charCodeAt(i);
    while (low.charCodeAt(at) !== c) at--;
    if (at === next - 1) score += 6;
    if (isBoundary(orig, at)) score += 8;
    next = at--;
  }
  const tight = Math.max(0, Math.min(150, score) - Math.min(60, end - next - last));
  return tight < 120 && hasInitials(low, q, orig, from) ? 120 : tight;
}

/** "mi" for mediaInfo, "cla" for created-last-april. */
function hasInitials(low: string, q: string, orig: string, from: number): boolean {
  let k = 0;
  for (let i = from; i < low.length; i++) if (low.charCodeAt(i) === q.charCodeAt(k) && isBoundary(orig, i) && ++k === q.length) return true;
  return false;
}

interface FindEntry { index: NameIndex; at: number; first: Promise<void>; done: Promise<void>; loading: boolean }

/* --------------------------------------------------------------- listing */

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** The place of each ASCII character in the collator's order, as a character. Empty for those it ignores. */
const RANK: string[] = (() => {
  const chars = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).filter(c => collator.compare(c, '') !== 0).sort(collator.compare);
  const out: string[] = Array<string>(128).fill('');
  let rank = 1;
  chars.forEach((c, i) => { if (i && collator.compare(chars[i - 1]!, c) !== 0) rank++; out[c.charCodeAt(0)] = String.fromCharCode(rank); });
  return out;
})();
const NINE = RANK[57]!;

/** Plain comparison of these strings gives the collator's order (exactly for ASCII, nearly for the rest), at a fraction of the cost. */
export function sortKey(name: string): string {
  const s = /[^\x00-\x7f]/.test(name) ? name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() : name;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) { out += c < 128 ? RANK[c]! : s[i]!; continue; }
    while (s[i] === '0' && s.charCodeAt(i + 1) >= 48 && s.charCodeAt(i + 1) <= 57) i++;
    const from = i;
    while (s.charCodeAt(i + 1) >= 48 && s.charCodeAt(i + 1) <= 57) i++;
    const digits = i + 1 - from; // a longer number is larger, so its length comes first, as digits that keep it among the digits
    out += NINE.repeat(Math.floor(digits / 9)) + RANK[48 + (digits % 9)]!;
    for (let k = from; k <= i; k++) out += RANK[s.charCodeAt(k)]!;
  }
  return out;
}

/* --------------------------------------------------------------- service */

export interface FilesDeps { config: Pick<Config, 'home'>; media: MediaService; log?: Log; diffMs?: number }

export function createFiles({ config, media, log, diffMs = 8000 }: FilesDeps): FilesService {
  const statLimit = limiter(48);
  const statuses = new Map<string, { at: number; status: Promise<GitStatus | null> }>();

  let checked: { at: number; result: Promise<HttpError | null> } | undefined;
  /** Null when git can be used. GIT_CONFIG_COUNT, which carries everything that makes looking safe, came with 2.31. */
  function gitTrouble(): Promise<HttpError | null> {
    if (checked && Date.now() - checked.at < 60_000) return checked.result;
    const mine: NonNullable<typeof checked> = checked = {
      at: Date.now(),
      result: runGit('/', ['--version'], { ms: 2000, max: 4096 }).then(r => {
        const v = /^git version (\d+)\.(\d+)/.exec(r.out.toString('utf8'));
        if (!r.ok || !v) {
          if (checked === mine) checked = undefined;
          return /ENOENT/.test(r.err) ? new HttpError(502, 'no-git', 'git is not installed on this machine') : gitError(r);
        }
        if (Number(v[1]) * 1000 + Number(v[2]) < 2031) return new HttpError(502, 'old-git', 'git on this machine is too old to look at a repository safely: 2.31 or newer is needed');
        mine.at = Infinity;
        return null;
      }),
    };
    return mine.result;
  }
  void gitTrouble(); // so that the first folder does not wait for it

  function status(root: string): Promise<GitStatus | null> {
    const hit = statuses.get(root);
    if (hit && Date.now() - hit.at < 1500) return hit.status;
    const t0 = Date.now();
    const work = (async () => {
      if (await gitTrouble()) return null;
      const filters = await ownFilters(root, GIT_STATUS_MS);
      if ('failed' in filters) return null;
      const r = await runGit(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal', '--ignore-submodules=dirty'],
        { ms: GIT_STATUS_MS - (Date.now() - t0), config: filters.config });
      return r.ok ? parseStatus(r.out.toString('utf8')) : null;
    })();
    if (statuses.size > 50) statuses.clear();
    statuses.set(root, { at: t0, status: work });
    return work;
  }

  /** The root in the terms of the path that was asked for: /tmp/x rather than /private/tmp/x. A link into a repository has no such terms. */
  async function seenRoot(root: string, real: string, seen: string): Promise<string> {
    const rel = path.relative(root, real);
    if (!rel) return seen;
    if (!seen.endsWith(`/${rel}`)) return root;
    const top = seen.slice(0, -rel.length - 1) || '/';
    return top === root || await fsp.realpath(top).catch(() => null) === root ? top : root;
  }

  async function gitFor(dir: string): Promise<{ git: NonNullable<DirListing['git']>; letters: ReturnType<typeof lettersFor> } | null> {
    const real = await fsp.realpath(dir), root = await gitRoot(real);
    const st = root && await status(root);
    if (!root || !st) return null;
    const rel = path.relative(root, real);
    return { git: { branch: st.branch, root: await seenRoot(root, real, dir), dirty: st.changed.length }, letters: lettersFor(st.changed, rel ? `${rel}/` : '') };
  }

  async function entry(dir: string, name: string, isDir: boolean): Promise<DirEntry | null> {
    const p = path.join(dir, name), st = await fsp.lstat(p).catch(() => null);
    // Either it is gone since it was listed, or its name is not valid UTF-8, which Linux allows and JSON cannot carry.
    if (!st) return name.includes('\ufffd') ? { name, path: p, kind: isDir ? 'dir' : 'file' } : null;
    const mime = mimeFromName(name);
    const image = isImagePath(name);
    if (st.isSymbolicLink()) {
      const to: Stats | null = await fsp.stat(p).catch(() => null);
      const special = to && specialKind(to);
      return {
        name, path: p, kind: 'link', mtime: (to ?? st).mtimeMs, ...(to?.isFile() ? { bytes: to.size } : {}),
        mime: !to ? 'inode/symlink' : special ? `inode/${special}` : mime, ...(to?.isFile() && image ? { media: true } : {}),
      };
    }
    if (st.isDirectory()) return { name, path: p, kind: 'dir', mtime: st.mtimeMs };
    const special = specialKind(st);
    if (special) return { name, path: p, kind: 'file', mtime: st.mtimeMs, mime: `inode/${special}` };
    return { name, path: p, kind: 'file', bytes: st.size, mtime: st.mtimeMs, ...(mime ? { mime } : {}), ...(image ? { media: true } : {}) };
  }

  interface Found { name: string; dir: boolean; key: string }
  const byKey = (a: Found, z: Found): number => Number(z.dir) - Number(a.dir) || (a.key < z.key ? -1 : a.key > z.key ? 1 : a.name < z.name ? -1 : 1);

  /** The names that will be shown, sorted by key. Collating is slow, and a folder can hold hundreds of thousands, so it is left for these. */
  async function firstNames(dir: string): Promise<{ found: Found[]; truncated: boolean }> {
    const found: Found[] = [];
    let names = 0, truncated = false, last: Found | undefined;
    for await (const d of await fsp.opendir(dir, { bufferSize: 512 })) {
      if (++names > MAX_NAMES) { truncated = true; break; }
      const f: Found = { name: d.name, dir: d.isDirectory(), key: sortKey(d.name) };
      if (last && byKey(f, last) > 0) continue;
      found.push(f);
      if (found.length >= 2 * MAX_ENTRIES) { found.sort(byKey).length = MAX_ENTRIES; last = found.at(-1); truncated = true; }
    }
    found.sort(byKey);
    if (found.length > MAX_ENTRIES) { found.length = MAX_ENTRIES; truncated = true; }
    return { found, truncated };
  }

  async function listNow(dir: string): Promise<DirListing> {
    const st = await fsp.stat(dir);
    if (!st.isDirectory()) throw new HttpError(400, 'not-a-folder', 'That is not a folder');
    const gitWork = withDeadline(gitFor(dir), GIT_STATUS_MS + 500, 'git').catch(() => null);
    const { found, truncated } = await firstNames(dir);
    const byKind = (a: { name: string; dir: boolean }, z: { name: string; dir: boolean }): number =>
      Number(z.dir) - Number(a.dir) || collator.compare(a.name, z.name) || (a.name < z.name ? -1 : 1);
    found.sort(byKind);
    const entries = (await Promise.all(found.map(f => statLimit(() => entry(dir, f.name, f.dir))))).filter(e => e !== null);
    entries.sort((a, z) => byKind({ name: a.name, dir: a.kind === 'dir' }, { name: z.name, dir: z.kind === 'dir' }));
    const git = await gitWork;
    if (git) for (const e of entries) {
      const letter = git.letters.all ?? git.letters.names.get(e.name.normalize('NFC'));
      if (letter) e.git = letter;
    }
    return {
      path: dir, display: displayPath(dir, config.home), ...(dir === '/' ? {} : { parent: path.dirname(dir) }), entries,
      ...(git ? { git: git.git } : {}), ...(truncated ? { truncated } : {}),
    };
  }

  async function readNow(file: string): Promise<FileContent> {
    let opened: Awaited<ReturnType<typeof openRegular>>;
    try { opened = await openRegular(file); } catch (e) {
      if (!(e instanceof SpecialFileError)) throw e;
      if (e.kind === 'directory') throw new HttpError(400, 'is-folder', 'That is a folder');
      const st = await fsp.stat(file).catch(() => null);
      return { path: file, display: displayPath(file, config.home), kind: 'binary', bytes: 0, mtime: st?.mtimeMs ?? 0, mime: `inode/${e.kind}` };
    }
    const { fh, st } = opened;
    try {
      const bytes = Number(st.size), mtime = Number(st.mtimeMs);
      const common = { path: file, display: displayPath(file, config.home), bytes, mtime };
      const head = await readAt(fh, 0, 64 << 10);
      const image = sniffImage(head);
      if (image) {
        const ref = await media.measure(media.file({ path: file, ts: mtime, source: { sid: '' }, how: 'read' }));
        const svg = image === 'image/svg+xml' && bytes <= TEXT_MAX ? decodeText(await readAt(fh, 0, TEXT_MAX)) : null;
        return { ...common, kind: 'image', mime: image, media: { ...ref, mime: image }, ...(svg ? { text: svg.text, lang: 'xml' } : {}) };
      }
      const named = mimeFromName(file);
      const binaryMime = named && !isText(named) && !named.startsWith('image/') ? named : 'application/octet-stream';
      const textMime = named && isText(named) ? named : 'text/plain';
      const data = bytes > TEXT_MAX ? await readAt(fh, 0, PREVIEW_MAX) : await readAt(fh, 0, TEXT_MAX + 1);
      const large = bytes > TEXT_MAX || data.length > TEXT_MAX;
      const text = decodeText(large ? data.subarray(0, PREVIEW_MAX) : data, large);
      if (!text) return { ...common, kind: 'binary', mime: binaryMime };
      const lang = guessLang(file, text.text.slice(0, 300));
      if (!large) return { ...common, kind: 'text', mime: textMime, text: text.text, ...(lang ? { lang } : {}) };
      const lastLine = text.text.lastIndexOf('\n');
      return { ...common, kind: 'too-large', mime: textMime, text: lastLine > 0 ? text.text.slice(0, lastLine + 1) : text.text, ...(lang ? { lang } : {}), truncated: true };
    } finally { await fh.close(); }
  }

  /* find */

  const finds = new Map<string, FindEntry>();

  function loadNames(root: string, index: NameIndex): { first: Promise<void>; done: Promise<void> } {
    const tracked = (async () => {
      const real = await fsp.realpath(root), top = await gitRoot(real);
      if (!top || await gitTrouble()) return false;
      const ls = (args: string[], ms: number): Promise<GitOut> => runGit(real, ['ls-files', '-z', ...args], { ms, max: 32 << 20, root: top });
      const others = ls(['--others', '--exclude-standard'], 5000);
      const r = await ls(['--cached'], 3000);
      index.add(r.out.toString('utf8').split('\0'));
      return { others: others.then(o => { index.add(o.out.toString('utf8').split('\0').filter(p => !p.endsWith('/'))); return index.paths.length > 0; }), any: index.paths.length > 0 };
    })();
    const done = (async () => {
      const t = await tracked;
      if (t && await t.others) return;
      await walk(root, index); // not a repository, or the whole root is ignored
    })();
    const first = (async () => {
      const t0 = Date.now();
      const t = await Promise.race([tracked, sleep(2000, false as const)]);
      await Promise.race([done, sleep(Math.max(t && t.any ? 0 : 10, FIND_FIRST_MS - (Date.now() - t0)))]);
    })();
    return { first, done };
  }

  async function walk(root: string, index: NameIndex): Promise<void> {
    const until = Date.now() + 3000, queue: string[] = [''];
    let dirs = 0;
    for (let at = 0; at < queue.length && Date.now() < until && index.paths.length < FIND_CAP; at++) {
      const rel = queue[at]!, depth = rel ? rel.split('/').length : 0;
      const here = path.join(root, rel), home = here === config.home, top = here === '/';
      const names = await fsp.readdir(here, { withFileTypes: true }).catch(() => [] as Dirent[]);
      const files: string[] = [];
      for (const d of names) {
        const p = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) {
          if (SKIP_DIRS.has(d.name) || depth >= 16 || ++dirs > 20_000) continue;
          if (home ? SKIP_IN_HOME.has(d.name) || d.name.startsWith('.') : top && SKIP_IN_ROOT.has(d.name)) continue;
          queue.push(p);
        } else if (d.isFile() || d.isSymbolicLink()) files.push(p);
      }
      index.add(files);
    }
  }

  async function names(root: string): Promise<NameIndex> {
    const now = Date.now();
    for (const [k, f] of finds) if (now - f.at > 60_000 && !f.loading) finds.delete(k);
    const hit = finds.get(root);
    if (hit) {
      finds.delete(root);
      finds.set(root, hit);
      if (hit.loading) { if (!hit.index.paths.length) await hit.first; }
      else if (now - hit.at > 2000) { // a small repository is read again in this time; a large one answers from what we have
        hit.loading = true;
        const next = new NameIndex(), work = loadNames(root, next);
        work.first.catch(() => {});
        const fresh = work.done.then(() => { hit.index = next; }).catch(() => {}).finally(() => { hit.loading = false; hit.at = Date.now(); });
        await Promise.race([fresh, sleep(FIND_REFRESH_MS)]);
      }
      return hit.index;
    }
    const index = new NameIndex(), work = loadNames(root, index);
    const fresh: FindEntry = { index, at: now, ...work, loading: true };
    finds.set(root, fresh);
    if (finds.size > 8) finds.delete(finds.keys().next().value!);
    void work.done.catch(() => {}).finally(() => { fresh.loading = false; fresh.at = Date.now(); });
    await work.first;
    return fresh.index;
  }

  /** "src/ma", "/etc/ho" and "~/no" also complete from the folder itself, which reaches ignored and hidden files. */
  async function inFolder(root: string, q: string, limit: number): Promise<{ path: string; display: string }[]> {
    const slash = q.lastIndexOf('/');
    if (slash < 0) return [];
    const lead = q.slice(0, slash + 1), part = q.slice(slash + 1);
    const dir = path.resolve(lead.startsWith('~/') ? config.home : root, lead.startsWith('~/') ? lead.slice(2) : lead);
    const ix = new NameIndex(), dirs = new Set<string>();
    const list = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
    const shown = list.filter(d => part.startsWith('.') === d.name.startsWith('.')).slice(0, 5000);
    for (const d of shown) if (d.isDirectory()) dirs.add(d.name);
    ix.add(shown.map(d => d.name));
    return ix.search(part, limit).map(n => ({ path: path.join(dir, n), display: `${lead}${n}${dirs.has(n) ? '/' : ''}` }));
  }

  async function findNow(root: string, q: string, limit: number): Promise<{ path: string; display: string }[]> {
    if (!(await fsp.stat(root)).isDirectory()) throw new HttpError(400, 'not-a-folder', 'That is not a folder');
    const outside = q.startsWith('/') || q.startsWith('~/');
    const folder = inFolder(root, q, limit);
    if (outside) return folder;
    const ranked = (await names(root)).search(q, limit * 4);
    const out: { path: string; display: string }[] = [], have = new Set<string>();
    for (let at = 0; at < ranked.length && out.length < limit; at += limit) {
      const batch = ranked.slice(at, at + limit);
      // The index may be a little old, and git still lists deleted files.
      const ok = await Promise.all(batch.map(p => statLimit(() => fsp.lstat(path.join(root, p)).then(s => !s.isDirectory(), () => false))));
      batch.forEach((p, i) => { if (ok[i] && out.length < limit) { out.push({ path: path.join(root, p), display: p }); have.add(path.join(root, p)); } });
    }
    for (const f of await folder) if (out.length < limit && !have.has(f.path)) out.push(f);
    return out;
  }

  /* changes */

  async function untracked(root: string, rel: string, caps: DiffCaps): Promise<Omit<Diff, 'display'> | null> {
    const file = path.join(root, rel), st = await fsp.lstat(file).catch(() => null);
    if (!st?.isFile()) return null;
    try {
      const { fh } = await openRegular(file);
      try {
        const max = 256 << 10, data = await readAt(fh, 0, max + 1), cut = data.length > max;
        const text = decodeText(cut ? data.subarray(0, max) : data, cut);
        if (!text || sniffRaster(data)) return null;
        const lines = text.text === '' ? [] : text.text.replace(/\n$/, '').split('\n');
        const shown = lines.slice(0, caps.fileLines).map(l => `+${l.length > caps.lineChars ? `${l.slice(0, caps.lineChars)}…` : l}`);
        return {
          path: file, add: lines.length, del: 0, created: true, hunks: shown.length ? [{ oldStart: 0, newStart: 1, lines: shown }] : [],
          ...(cut || shown.length < lines.length ? { truncated: true } : {}),
        };
      } finally { await fh.close(); }
    } catch { return null; }
  }

  /** Untracked text files by their path in the repository. Those there was no time to read are there too, without their lines. */
  async function newFiles(root: string, config: GitConfig, ms: number): Promise<{ files: Map<string, Omit<Diff, 'display'>>; failed?: GitOut }> {
    const until = Date.now() + ms;
    const r = await runGit(root, ['ls-files', '-z', '--others', '--exclude-standard'], { ms: ms / 2, max: 4 << 20, config });
    // A nested repository or worktree is listed with a trailing slash. It has its own changes. A name that was cut off is not a name.
    const names = r.out.toString('utf8').split('\0').slice(0, -1).filter(p => !p.endsWith('/')).slice(0, DIFF_CAPS.files);
    const limit = limiter(8), files = new Map<string, Omit<Diff, 'display'>>();
    const unread = (p: string): Omit<Diff, 'display'> => ({ path: path.join(root, p), add: 0, del: 0, created: true, hunks: [], truncated: true });
    const read = await Promise.all(names.map(p => limit(async () => {
      const left = until - Date.now();
      return left <= 0 ? unread(p) : withDeadline(untracked(root, p, DIFF_CAPS), left, 'Reading').catch(() => unread(p));
    })));
    names.forEach((p, i) => { if (read[i]) files.set(p, read[i]); });
    return { files, ...(r.ok ? {} : { failed: r }) };
  }

  /** An empty answer means that nothing changed, or that this is not a repository. Everything else that gives no answer is an error. */
  async function changesNow(cwd: string): Promise<Diff[]> {
    const real = await fsp.realpath(cwd).catch(() => null);
    const root = real && (await fsp.stat(real)).isDirectory() ? await gitRoot(real) : null;
    if (!real || !root) return [];
    const until = Date.now() + 13_000, left = (most: number): number => Math.min(most, until - Date.now());
    const trouble = await gitTrouble();
    if (trouble) throw trouble;
    const filters = await ownFilters(root, 2000);
    if ('failed' in filters) { if (notARepo(filters.failed)) return []; throw gitError(filters.failed); }
    const own = filters.config;
    const head = await runGit(root, ['rev-parse', '-q', '--verify', 'HEAD'], { ms: left(3000), config: own });
    let base = 'HEAD';
    if (!head.ok) {
      if (notARepo(head)) return [];
      if (head.code !== 1) throw gitError(head);
      // Nothing committed yet: compare with the empty tree, in whatever hash the repository uses.
      const empty = await runGit(root, ['hash-object', '-t', 'tree', '/dev/null'], { ms: left(3000), config: own });
      if (!empty.ok) throw gitError(empty);
      base = empty.out.toString('utf8').trim();
    }
    const [diff, fresh] = await Promise.all([
      runGit(root, ['diff', base, '--numstat', '-z', '-p', '-U3', '-M', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--src-prefix=a/',
        '--dst-prefix=b/', '--inter-hunk-context=0', '--ignore-submodules=dirty', '--submodule=short', '-O/dev/null', '--'], { ms: left(diffMs), max: 12 << 20, config: own }),
      newFiles(root, own, left(8000)), // with its own time, so that a slow comparison does not hide them
    ]);
    const { counts, patch, whole } = splitDiffOutput(diff.out);
    if (!diff.ok && !diff.cut && notARepo(diff)) return [];
    if (!diff.ok && !(diff.cut && whole) && diff.cut !== 'size') { log?.warn('git diff gave no answer'); throw gitError(diff); }
    const byPath = new Map<string, Omit<Diff, 'display'>>();
    // When it was cut off, the last line is not whole, and a file whose header is not whole may go by a wrong name.
    const files = diff.cut ? parsePatch(patch.slice(0, patch.lastIndexOf('\n') + 1)).filter(f => counts.has(f.path)) : parsePatch(patch);
    files.forEach((f, i) => {
      const n = counts.get(f.path) ?? countLines(f.hunks), had = byPath.get(f.path);
      const truncated = f.truncated || (!!diff.cut && i === files.length - 1);
      if (had) { had.hunks.push(...f.hunks); had.created = undefined; if (truncated) had.truncated = true; return; } // a type change comes as delete plus create
      byPath.set(f.path, { path: path.join(root, f.path), add: n.add, del: n.del, hunks: f.hunks, ...(f.created ? { created: true } : {}), ...(truncated ? { truncated } : {}) });
    });
    for (const [p, n] of counts) if (!byPath.has(p)) byPath.set(p, { path: path.join(root, p), ...n, hunks: [], ...(diff.cut ? { truncated: true } : {}) });
    if (fresh.failed && !byPath.size && !fresh.files.size) throw gitError(fresh.failed); // would look like a clean tree

    let lines = files.reduce((n, f) => n + f.lines, 0);
    for (const [p, f] of fresh.files) {
      if (byPath.has(p)) continue;
      const room = Math.max(0, DIFF_CAPS.totalLines - lines), hunk = f.hunks[0];
      if (hunk && hunk.lines.length > room) { hunk.lines.length = room; f.truncated = true; if (!room) f.hunks = []; }
      lines += hunk?.lines.length ?? 0;
      byPath.set(p, f);
    }

    const top = await seenRoot(root, real, cwd), here = path.relative(root, real);
    return [...byPath].sort(([a], [z]) => (a < z ? -1 : 1)).slice(0, DIFF_CAPS.files).map(([rel, d]) => {
      const p = here && inside(here, rel) ? path.join(cwd, path.relative(here, rel)) : path.join(top, rel);
      const out: Diff = { ...d, path: p, display: displayPath(p, config.home, cwd) };
      if (!out.created) delete out.created;
      return out;
    });
  }

  const diffing = new Map<string, Promise<Diff[]>>();
  function changesOnce(cwd: string): Promise<Diff[]> {
    const running = diffing.get(cwd) ?? changesNow(cwd).finally(() => diffing.delete(cwd));
    diffing.set(cwd, running);
    return running;
  }

  const guard = async <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
    try { return await withDeadline(work, ms, what); } catch (e) { throw fsError(e); }
  };
  return {
    list: async p => guard(listNow(absPath(p)), 10_000, 'Listing the folder'),
    read: async p => guard(readNow(absPath(p)), 10_000, 'Reading the file'),
    find: async (root, q, limit = 50) => guard(findNow(absPath(root), String(q ?? '').slice(0, 400), Math.min(200, Math.max(1, Math.floor(limit) || 50))), 8000, 'Searching'),
    changes: async cwd => guard(changesOnce(absPath(cwd)), 15_000, 'Reading the changes'),
  };
}

const isText = (mime: string): boolean => /^text\/|^application\/(json|xml|yaml|toml|x-ndjson)$/.test(mime);
const sniffRaster = (b: Buffer): boolean => { const m = sniffImage(b); return m !== null && m !== 'image/svg+xml'; };
const countLines = (hunks: DiffHunk[]): { add: number; del: number } => {
  let add = 0, del = 0;
  for (const h of hunks) for (const l of h.lines) if (l[0] === '+') add++; else if (l[0] === '-') del++;
  return { add, del };
};

/* ------------------------------------------------------------------- raw */

export type Range = { start: number; end: number };

/** One range, or null to ignore the header (malformed, or several ranges), or 'none' when nothing can be satisfied. */
export function parseRange(header: string | undefined, size: number): Range | 'none' | null {
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    return n === 0 || size === 0 ? 'none' : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]), end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (m[2] !== '' && Number(m[2]) < start) return null;
  return start >= size ? 'none' : { start, end };
}

/** Scripts and styles are sent as plain text, so that `script-src 'self'` on our page can never be satisfied by a file on disk. */
function rawType(file: string, head: Buffer, partial: boolean): string {
  const image = sniffImage(head);
  if (image) return image;
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  const named = mimeFromName(file);
  if (named && /^(audio|video|font)\//.test(named)) return named;
  const text = decodeText(head, partial);
  if (text) return `${named === 'text/html' ? 'text/html' : 'text/plain'}; charset=${text.charset}`;
  return named === 'image/x-icon' ? named : 'application/octet-stream';
}

async function sendRaw(ctx: Ctx, file: string): Promise<void> {
  const { req, res } = ctx;
  const opening = openRegular(file);
  let opened: Awaited<typeof opening>;
  try { opened = await withDeadline(opening, 8000, 'Opening the file'); } catch (e) {
    opening.then(o => o.fh.close(), () => {}); // too late to be useful
    if (e instanceof SpecialFileError) {
      if (e.kind === 'directory') throw new HttpError(400, 'is-folder', 'That is a folder');
      throw new HttpError(415, 'special-file', 'This is a device, pipe or system file, so there is nothing to download');
    }
    throw fsError(e);
  }
  const { fh, st } = opened;
  try {
    const size = Number(st.size), head = await withDeadline(readAt(fh, 0, Math.min(size, 16 << 10)), 8000, 'Reading the file');
    const etag = `"${size.toString(36)}-${st.mtimeNs.toString(36)}-${st.ino.toString(36)}"`;
    setHeaders(res, {
      ...SANDBOX_HEADERS, ETag: etag, 'Cache-Control': 'private, no-cache', 'Accept-Ranges': 'bytes', 'Last-Modified': new Date(Number(st.mtimeMs)).toUTCString(),
      'Content-Type': rawType(file, head, size > head.length), 'Content-Disposition': contentDisposition(ctx.query.has('download') ? 'attachment' : 'inline', file),
    });
    if (etagMatches(req.headers['if-none-match'], etag)) { res.statusCode = 304; res.removeHeader('Content-Type'); res.end(); return; }
    const ifRange = req.headers['if-range'];
    const range = typeof ifRange === 'string' && ifRange !== etag ? null : parseRange(req.headers.range, size);
    if (range === 'none') {
      res.statusCode = 416;
      setHeaders(res, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
      res.end();
      return;
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    res.statusCode = range ? 206 : 200;
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.setHeader('Content-Length', end - start + 1);
    if (req.method === 'HEAD' || end < start) { res.end(); return; }
    // Throws when the file got shorter, which cuts the connection: ending early would leave the reader waiting for the rest.
    await pipeline((async function* () {
      for (let at = start; at <= end;) {
        const chunk = await withDeadline(readAt(fh, at, Math.min(256 << 10, end - at + 1)), 30_000, 'Reading the file');
        if (!chunk.length) throw new Error('the file got shorter');
        at += chunk.length;
        yield chunk;
      }
    })(), res).catch(() => { res.destroy(); });
  } finally { void fh.close().catch(() => {}); } // a close waits for a read that is stuck, and the answer must not
}

/* ---------------------------------------------------------------- routes */

export function register(router: Router, services: Pick<Services, 'files' | 'media'>): void {
  const { files } = services, media = services.media as MediaModule;
  router.on('GET', 'fs/list', ctx => files.list(absPath(ctx.query.get('path'))));
  router.on('GET', 'fs/read', ctx => files.read(absPath(ctx.query.get('path'))));
  router.on('GET', 'fs/find', ctx => files.find(absPath(ctx.query.get('root')), ctx.query.get('q') ?? '', Number(ctx.query.get('limit') ?? 50)));
  router.on('GET', 'fs/raw', async ctx => { await sendRaw(ctx, absPath(ctx.query.get('path'))); return undefined; });
  router.on('GET', 'fs/thumb', async ctx => {
    const t = await media.thumbPath(absPath(ctx.query.get('path')), widthParam(ctx), whileWanted(ctx.res));
    if (!t) throw new HttpError(404, 'not-found', 'No thumbnail for this file');
    sendBytes(ctx, t.data, { mime: t.mime, cache: 'private, no-cache' });
    return undefined;
  });
}
