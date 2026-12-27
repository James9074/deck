// Sessions put away, sessions pinned, and when each was last opened. Put away they leave the list here and nothing else happens to them: `claude agents` still has them, a
// process runs on, a terminal stays open. Pinned they stay at the top of it. Opened, what Claude said so far is read. Kept by this server, so
// every browser sees the same list.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ms } from '../../shared/types.ts';
import { HttpError, type Log, type RegistryService, type Router, type Services } from '../services.ts';

const KEEP = 5000, OPENED_MS = 48 * 3_600_000; // nothing older than a day is shown as unread

export interface Marks {
  at(sid: string): Ms | undefined;
  set(sid: string, on: boolean): void;
  /** The conversation goes on as another session. True when that is marked now. */
  carry(from: string, to: string): boolean;
}

function createMarks(dataDir: string, name: string, field: 'archivedAt' | 'pinnedAt' | 'openedAt', registry: Pick<RegistryService, 'annotate'>, log: Log, now: () => number, lasts = Infinity): Marks & { again(sid: string): Ms } {
  const file = join(dataDir, name), all = new Map<string, Ms>();
  try {
    for (const [sid, at] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)) if (typeof at === 'number' && Number.isFinite(at) && now() - at < lasts) { all.set(sid, at); registry.annotate(sid, { [field]: at }); }
  } catch { /* none yet */ }
  const save = (): void => {
    if (lasts < Infinity) { const t = now(); for (const [sid, at] of all) if (t - at >= lasts) all.delete(sid); }
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries([...all].sort((a, b) => a[1] - b[1]).slice(-KEEP))), { mode: 0o600 });
    renameSync(tmp, file);
  };
  const put = (sid: string, at: Ms | undefined): void => {
    const was = all.get(sid);
    if (at !== undefined) all.set(sid, at); else all.delete(sid);
    try { save(); } catch (e) { // not kept is not done
      if (was === undefined) all.delete(sid); else all.set(sid, was);
      log.warn(`${name} was not saved`, e);
      throw new HttpError(500, 'not-saved', 'That couldn’t be saved on this server.');
    }
    registry.annotate(sid, { [field]: at });
  };
  return {
    at: sid => all.get(sid),
    set(sid, on) { if (all.has(sid) !== on) put(sid, on ? now() : undefined); },
    again(sid) { const at = now(); put(sid, at); return at; },
    carry(from, to) {
      const at = all.get(from);
      if (at === undefined || from === to || all.has(to)) return false;
      try { put(to, at); return true; } catch { return false; }
    },
  };
}
export const createArchive = (dataDir: string, registry: Pick<RegistryService, 'annotate'>, log: Log, now: () => number = Date.now): Marks => createMarks(dataDir, 'archived.json', 'archivedAt', registry, log, now);
export const createPins = (dataDir: string, registry: Pick<RegistryService, 'annotate'>, log: Log, now: () => number = Date.now): Marks => createMarks(dataDir, 'pinned.json', 'pinnedAt', registry, log, now);
export const createOpened = (dataDir: string, registry: Pick<RegistryService, 'annotate'>, log: Log, now: () => number = Date.now): { again(sid: string): Ms } => createMarks(dataDir, 'opened.json', 'openedAt', registry, log, now, OPENED_MS);

/** One of the two at most: what is pinned is brought back, and what is put away is not pinned any more. */
export function registerArchive(router: Router, s: Pick<Services, 'registry' | 'config'>, log: Log): { archive: Marks; pins: Marks } {
  const archive = createArchive(s.config.dataDir, s.registry, log), pins = createPins(s.config.dataDir, s.registry, log), opened = createOpened(s.config.dataDir, s.registry, log);
  const route = (path: string, field: 'archived' | 'pinned', mine: Marks, other: Marks, bad: string): void => router.on('POST', `sessions/:sid/${path}`, async ctx => {
    const sid = ctx.params.sid!, on = (await ctx.json<Record<string, unknown>>())[field];
    if (typeof on !== 'boolean') throw new HttpError(400, 'bad-request', bad);
    if (!s.registry.get(sid) && mine.at(sid) === undefined) throw new HttpError(404, 'no-session', 'There is no such session here.');
    if (on) other.set(sid, false);
    mine.set(sid, on);
    return { ok: true, archivedAt: archive.at(sid), pinnedAt: pins.at(sid) };
  });
  route('archive', 'archived', archive, pins, 'Say whether it goes into the archive or comes back.');
  route('pin', 'pinned', pins, archive, 'Say whether it is pinned or not.');
  router.on('POST', 'sessions/:sid/opened', async ctx => {
    if (!s.registry.get(ctx.params.sid!)) throw new HttpError(404, 'no-session', 'There is no such session here.');
    return { ok: true, openedAt: opened.again(ctx.params.sid!) };
  });
  return { archive, pins };
}
