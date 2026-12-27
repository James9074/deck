// What was asked on the front page. Each is a session like any other, and only the front page lists it until somebody makes it one of the rest. Kept by this
// server, so every browser sees the same.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Quick } from '../../shared/types.ts';
import { HttpError, type Log, type RegistryService, type Router } from '../services.ts';

const KEEP = 2000, MOST = 2000; // of them; characters of one

export interface Quicks {
  of(sid: string): Quick | undefined;
  /** False when it could not be kept: then it is a session like any other. */
  add(sid: string, text: string): boolean;
  /** It is a session like the rest now, or only the front page's again. */
  keep(sid: string, on: boolean): void;
  /** The conversation goes on as another session. True when that is marked now. */
  carry(from: string, to: string): boolean;
}

export function createQuick(dataDir: string, registry: Pick<RegistryService, 'annotate'>, log: Log, now: () => number = Date.now): Quicks {
  const file = join(dataDir, 'quick.json'), all = new Map<string, Quick>();
  try {
    for (const [sid, v] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, Partial<Quick> | null>)) {
      if (typeof v?.text !== 'string' || typeof v.at !== 'number' || !Number.isFinite(v.at)) continue;
      const q: Quick = { text: v.text, at: v.at, ...(v.kept === true ? { kept: true as const } : {}) };
      all.set(sid, q);
      registry.annotate(sid, { quick: q });
    }
  } catch { /* none yet */ }
  const put = (sid: string, q: Quick): void => {
    const was = all.get(sid);
    all.set(sid, q);
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries([...all].sort((a, b) => a[1].at - b[1].at).slice(-KEEP))), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (e) { // not kept is not done
      if (was) all.set(sid, was); else all.delete(sid);
      log.warn('quick.json was not saved', e);
      throw new HttpError(500, 'not-saved', 'That couldn’t be saved on this server.');
    }
    registry.annotate(sid, { quick: q });
  };
  return {
    of: sid => all.get(sid),
    add(sid, text) { try { put(sid, { text: text.trim().slice(0, MOST), at: now() }); return true; } catch { return false; } },
    keep(sid, on) { const q = all.get(sid); if (q && !!q.kept !== on) put(sid, { text: q.text, at: q.at, ...(on ? { kept: true as const } : {}) }); },
    carry(from, to) {
      const q = all.get(from);
      if (!q || from === to || all.has(to)) return false;
      try { put(to, q); return true; } catch { return false; }
    },
  };
}

export function registerQuick(router: Router, quick: Quicks): void {
  router.on('POST', 'sessions/:sid/quick', async ctx => {
    const sid = ctx.params.sid!, { kept } = await ctx.json<{ kept?: unknown }>();
    if (typeof kept !== 'boolean') throw new HttpError(400, 'bad-request', 'Say whether it is a session like the rest.');
    if (!quick.of(sid)) throw new HttpError(404, 'no-session', 'That was not asked on the front page.');
    quick.keep(sid, kept);
    return { ok: true, quick: quick.of(sid) };
  });
}
