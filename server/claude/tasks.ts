// The list Claude keeps of what it is doing (TaskCreate, TaskUpdate), from the files it keeps it in: tasks/<session>/<number>.json. Only read.
// A folder is listed again when it changed or after a while, a file is read again when it changed.

import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import { join } from 'node:path';
import type { TaskCount, TaskItem } from '../../shared/types.ts';
import { HttpError, type Config, type Router, type Services } from '../services.ts';
import { clean, oneLine } from './transcript.ts';

const MAX_FILES = 300, MAX_BYTES = 64 << 10, RELIST_MS = 10_000, YOUNG_MS = 2000;
const SID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, FILE = /^[\w-]{1,64}\.json$/;

type Raw = TaskItem & { waits: string[] };
/** Null: no task, or one that is not for the list. */
export function parseTask(v: unknown): Raw | null {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}, s = (x: unknown): string => (typeof x === 'string' ? x : '');
  const id = s(o.id) || (typeof o.id === 'number' ? String(o.id) : ''), text = oneLine(clean(s(o.subject)), 300), status = s(o.status);
  if (!id || !text || status === 'deleted' || (o.metadata as Record<string, unknown> | undefined)?._internal) return null;
  const more = clean(s(o.description)).trim().slice(0, 4000), now = oneLine(clean(s(o.activeForm)), 200), by = oneLine(clean(s(o.owner)), 60);
  return {
    id: id.slice(0, 64), text, state: status === 'in_progress' ? 'doing' : status === 'completed' ? 'done' : 'todo',
    ...(more && more !== text ? { more } : {}), ...(now && now !== text ? { now } : {}), ...(by ? { by } : {}), waits: Array.isArray(o.blockedBy) ? o.blockedBy.map(String).slice(0, 50) : [],
  };
}

export function countOf(items: readonly TaskItem[]): TaskCount | undefined {
  if (!items.length) return undefined;
  const doing = items.find(t => t.state === 'doing'), next = doing ?? items.find(t => t.state === 'todo' && !t.after?.length) ?? items.find(t => t.state === 'todo');
  return {
    done: items.filter(t => t.state === 'done').length, total: items.length, ...(next ? { now: doing?.now ?? next.text } : {}), ...(doing ? { doing: true as const } : {}),
    rev: createHash('sha1').update(JSON.stringify(items)).digest('base64url').slice(0, 12),
  };
}

export interface Tasks { list(sid: string): Promise<TaskItem[]>; count(sid: string): Promise<TaskCount | undefined> }
interface Kept { size: number; mtimeMs: number; ino: number; item: Raw | null }
interface Folder { mtimeMs: number; at: number; files: Map<string, Kept>; items: TaskItem[]; count: TaskCount | undefined }

export function createTasks(config: Pick<Config, 'claudeDir'>, o: { now?: () => number } = {}): Tasks {
  const now = o.now ?? Date.now, folders = new Map<string, Folder>(), busy = new Map<string, Promise<Folder | undefined>>();

  async function look(sid: string): Promise<Folder | undefined> {
    const dir = join(config.claudeDir, 'tasks', sid), was = folders.get(sid);
    let st: Stats;
    try { st = await fsp.stat(dir); } catch { folders.delete(sid); return undefined; }
    const at = now();
    if (was && was.mtimeMs === st.mtimeMs && was.at - st.mtimeMs > YOUNG_MS && at - was.at < RELIST_MS) return was; // a young folder may have changed again within the same tick of its clock
    const names = (await fsp.readdir(dir).catch(() => [] as string[])).filter(n => FILE.test(n)), order = new Intl.Collator('en', { numeric: true });
    names.sort(order.compare);
    const files = new Map<string, Kept>();
    await Promise.all(names.slice(-MAX_FILES).map(async name => {
      const hit = was?.files.get(name);
      try {
        const f = await fsp.stat(join(dir, name));
        if (!f.isFile() || f.size > MAX_BYTES) return;
        if (hit && hit.size === f.size && hit.mtimeMs === f.mtimeMs && hit.ino === f.ino) { files.set(name, hit); return; }
        files.set(name, { size: f.size, mtimeMs: f.mtimeMs, ino: f.ino, item: parseTask(JSON.parse(await fsp.readFile(join(dir, name), 'utf8'))) });
      } catch { if (hit) files.set(name, { ...hit, mtimeMs: -1 }); /* half written: what it said before, and another look next time */ }
    }));
    const raw = names.map(n => files.get(n)?.item).filter(x => !!x), open = new Set(raw.filter(t => t.state !== 'done').map(t => t.id));
    const items = raw.map(({ waits, ...t }): TaskItem => { const after = t.state === 'todo' ? waits.filter(w => open.has(w) && w !== t.id) : []; return after.length ? { ...t, after } : t; });
    const f: Folder = { mtimeMs: st.mtimeMs, at, files, items, count: countOf(items) };
    folders.set(sid, f);
    return f;
  }
  const folder = (sid: string): Promise<Folder | undefined> => {
    if (!SID.test(sid)) return Promise.resolve(undefined);
    let b = busy.get(sid);
    if (!b) busy.set(sid, b = look(sid).finally(() => busy.delete(sid)));
    return b;
  };
  return { list: async sid => (await folder(sid))?.items ?? [], count: async sid => (await folder(sid))?.count };
}

export function registerTasks(router: Router, s: Pick<Services, 'registry'>, tasks: Tasks): void {
  router.on('GET', 'sessions/:sid/tasks', async ctx => {
    if (!s.registry.get(ctx.params.sid!)) throw new HttpError(404, 'no-session', 'There is no such session here.');
    return { tasks: await tasks.list(ctx.params.sid!) };
  });
}
