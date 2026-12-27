// What a session works on, as far as the deck can see it: the checkout it is in, the ones it edited, files of its own elsewhere, its scratch
// folders. Claude's own list is added to that in the page; what it names is looked at here too.

import type { Dirent } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import type { FileTouch } from '../../shared/types.ts';
import { TEMP, type MoveItem } from '../../shared/move.ts';
import { bigOnes, inspect, settingsOf, type Checkout } from './repo.ts';

export const BIG_FILE = 50e6, SCRATCH_MOST = 50e6, LARGE = 500e6;
/** Made again by whoever needs it. */
const STAYS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.gradle', '.turbo', '.parcel-cache']);
const LOOK_MOST = 60_000;
export const display = (p: string, home: string): string => (p === home ? '~' : p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);
const real = (p: string): Promise<string> => fsp.realpath(p).catch(() => p);
export const isIn = (dir: string, p: string): boolean => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

export interface Walked { path: string; rel: string; size: number; mode: number; mtime: number; link?: string }
/** With the rights a folder usually has, whatever this process is told to make. */
export async function mkdirs(path: string): Promise<void> {
  const first = await fsp.mkdir(path, { recursive: true });
  if (first) for (let d = path; isIn(first, d); d = dirname(d)) await fsp.chmod(d, 0o755);
}

/** The files below, nothing else. Repositories inside are gone into as well: whoever names a folder means all of it. */
export async function* walk(top: string, skipped?: Set<string>): AsyncGenerator<Walked> {
  const st = await fsp.lstat(top);
  const one = async (path: string, rel: string): Promise<Walked | undefined> => {
    const s = await fsp.lstat(path).catch(() => undefined);
    if (s?.isSymbolicLink()) return { path, rel, size: 0, mode: 0o777, mtime: Math.round(s.mtimeMs), link: await fsp.readlink(path) };
    return s?.isFile() ? { path, rel, size: s.size, mode: s.mode & 0o777, mtime: Math.round(s.mtimeMs) } : undefined;
  };
  if (!st.isDirectory()) { const f = await one(top, ''); if (f) yield f; return; }
  const todo: string[] = [''];
  while (todo.length) {
    const d = todo.pop()!;
    let entries: Dirent[];
    try { entries = await fsp.readdir(join(top, d), { withFileTypes: true }); } catch { continue; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = d ? `${d}/${e.name}` : e.name;
      if (e.isDirectory()) { if (STAYS.has(e.name)) skipped?.add(e.name); else todo.push(rel); } else { const f = await one(join(top, rel), rel); if (f) yield f; }
    }
  }
}

async function measure(path: string): Promise<{ bytes: number; files: number; more?: true; skipped?: string[] } | undefined> {
  let bytes = 0, files = 0;
  const skipped = new Set<string>();
  try { for await (const f of walk(path, skipped)) { bytes += f.size; if (++files >= LOOK_MOST) return { bytes, files, more: true, ...(skipped.size ? { skipped: [...skipped] } : {}) }; } } catch { return undefined; }
  return { bytes, files, ...(skipped.size ? { skipped: [...skipped] } : {}) };
}

const SECRET = /(?:^|\/)(?:\.env(?:\.[\w.-]+)?|\.dev\.vars|\.netrc|\.npmrc|\.pypirc|id_[a-z0-9]+|[\w.-]+\.(?:pem|key|p12|pfx|kdbx|jks|keystore)|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml))$|(?:^|\/)\.(?:ssh|gnupg|aws|kube)(?:\/|$)/;
export const isSecret = (p: string): boolean => SECRET.test(p) && !/\.(?:pub|example|sample|template)$/.test(p);

export interface Looker { home: string; item(path: string, by: MoveItem['by'], o?: { why?: string; scratch?: true; on?: boolean }): Promise<MoveItem | undefined> }

/** A path as something that can come: the checkout it is in, else itself. */
export function createLooker(home: string): Looker {
  const repos = new Map<string, Promise<Checkout | undefined>>();
  const repoAt = async (path: string): Promise<Checkout | undefined> => {
    const st = await fsp.stat(path).catch(() => undefined), dir = st ? (st.isDirectory() ? path : dirname(path)) : undefined;
    if (!dir) return undefined;
    let c = repos.get(dir);
    if (!c) repos.set(dir, c = inspect(dir).catch(() => undefined));
    return c;
  };
  return {
    home,
    async item(path, by, o = {}) {
      const p = await real(path), shown = display(p, home), why = o.why ? { why: o.why } : {};
      if (p === home || p === sep || isIn(p, home)) return { key: `p:${p}`, kind: 'path', path: p, display: shown, on: false, by, ...why, bytes: 0, files: 0, warn: 'home' };
      const c = o.scratch ? undefined : await repoAt(p);
      // A file that is ignored in a checkout does not come with it.
      const ignored = c && p !== c.path && await ignoredIn(c.path, p);
      if (c && c.path !== home && !ignored) {
        const big = await bigOnes(c.path, BIG_FILE);
        return { key: `r:${c.path}`, kind: 'repo', path: c.path, display: display(c.path, home), on: o.on ?? true, by, ...why, bytes: c.bytes, files: c.changed, repo: { root: c.root, worktree: c.worktree, ...(c.branch ? { branch: c.branch } : {}), ...(c.remote ? { remote: c.remote } : {}), changed: c.changed, ahead: c.ahead, ...(c.busy ? { busy: c.busy } : {}), big, first: c.first } };
      }
      const m = await measure(p);
      if (!m) return by === 'deck' ? undefined : { key: `p:${p}`, kind: 'path', path: p, display: shown, on: false, by, ...why, bytes: 0, files: 0, warn: 'gone' };
      const secret = isSecret(p), large = m.bytes > (o.scratch ? SCRATCH_MOST : LARGE) || m.more;
      return { key: `p:${p}`, kind: 'path', path: p, display: shown, on: o.on ?? (!secret && !large), by, ...why, ...m, ...(secret ? { warn: 'secret' as const } : large ? { warn: 'large' as const } : {}), ...(o.scratch ? { scratch: true as const } : {}) };
    },
  };
}
async function ignoredIn(top: string, p: string): Promise<boolean> {
  const { git } = await import('./repo.ts');
  return git(top, ['check-ignore', '-q', '--', p]).then(() => true, () => false);
}

/** Folders that hold projects and are none. */
const HOLDS = ['dev', 'Dev', 'projects', 'Projects', 'code', 'Code', 'src', 'work', 'repos', 'git', 'Documents', 'Desktop', 'Downloads', 'Library', '.config', '.local', '.local/share', '.cache'];
/** What a file outside of any checkout belongs to: the first folder below one that only holds projects. */
export function belongsTo(path: string, home: string): string {
  if (!isIn(home, path)) return dirname(path) === sep || /^\/(?:private\/)?(?:tmp|var)\/[^/]+$/.test(path) ? path : path;
  let hold = home;
  for (const h of HOLDS) { const d = join(home, h); if (isIn(d, path) && d.length > hold.length && path !== d) hold = d; }
  const rest = path.slice(hold.length + 1).split(sep);
  return rest.length > 1 && hold !== join(home, '.config') && hold !== join(home, '.local/share') ? join(hold, rest[0]!) : path;
}

const MOST = 60;
/** From what its calls touched. `own`: folders that are looked at elsewhere or never go (Claude's own, the deck's). */
export async function itemsOf(look: Looker, cwd: string, files: readonly Pick<FileTouch, 'path' | 'op' | 'count'>[], own: readonly string[], came: { from: string; paths: readonly string[] } = { from: '', paths: [] }): Promise<MoveItem[]> {
  const out = new Map<string, MoveItem>(), put = (i: MoveItem | undefined): void => { if (i && !out.has(i.key) && out.size < MOST) out.set(i.key, i); };
  const wrote = files.filter(f => f.op !== 'read' && isAbsolute(f.path)).map(f => ({ ...f, path: normalize(f.path) })).filter(f => !own.some(d => isIn(d, f.path)));
  const here = await fsp.stat(cwd).catch(() => undefined);
  if (here?.isDirectory() && cwd !== look.home && !HOLDS.some(h => cwd === join(look.home, h)) && !own.some(d => isIn(d, cwd))) put(await look.item(cwd, 'deck', { why: 'Its folder' }));
  for (const p of came.paths) if (!own.some(d => isIn(d, p)) && ![...out.values()].some(i => isIn(i.path, p)) && await fsp.lstat(p).catch(() => undefined)) put(await look.item(p, 'deck', { why: `Came with it from ${came.from}` })); // the conversation knows it by another path
  const tops = new Map<string, number>();
  for (const f of wrote) {
    if ([...out.values()].some(i => isIn(i.path, f.path))) continue;
    if (!await fsp.lstat(f.path).catch(() => undefined)) continue; // made and removed
    const i = await look.item(f.path, 'deck');
    if (i?.kind === 'repo') { put({ ...i, why: 'Edited there' }); continue; }
    if (TEMP.test(f.path) && !isIn(look.home, f.path)) continue;
    const top = belongsTo(f.path, look.home);
    tops.set(top, (tops.get(top) ?? 0) + 1);
  }
  for (const [top, n] of [...tops].sort((a, b) => b[1] - a[1])) put(await look.item(top, 'deck', { why: n === 1 ? 'A file it wrote' : `${n} files it wrote` }));
  // Settings that git ignores and a program may need.
  for (const i of [...out.values()]) if (i.kind === 'repo') for (const f of await settingsOf(i.path)) { const p = join(i.path, f), m = await fsp.stat(p).catch(() => undefined); if (m) put({ key: `p:${p}`, kind: 'path', path: p, display: display(p, look.home), on: false, by: 'deck', why: 'Ignored by git', bytes: m.size, files: 1, warn: 'secret' }); }
  return [...out.values()].filter(i => ![...out.values()].some(o => o !== i && o.kind === 'path' && i.kind === 'path' && isIn(o.path, i.path) && i.warn !== 'secret'));
}

export const nameBeside = (path: string, from: string, n: number): string => {
  const b = basename(path), dot = b.lastIndexOf('.'), stem = dot > 0 ? b.slice(0, dot) : b, ext = dot > 0 ? b.slice(dot) : '';
  return join(dirname(path), `${stem} (from ${from.replace(/[/\\]/g, ' ')}${n > 1 ? ` ${n}` : ''})${ext}`);
};
