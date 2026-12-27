// Names given in the deck. They are kept by this server and shown instead of Claude's own, so that a name holds where Claude cannot be told:
// a session that does not run, that runs in a terminal, that has ended, or that does not know /rename. Every browser sees the same.
//
// A name goes when the person gives another, takes it back, or types /rename in Claude afterwards. Claude's titles say nothing about that: it
// writes old ones again when a session is resumed or ends, and makes up its own. The command is recorded with its time, and that is what counts.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ms } from '../../shared/types.ts';
import { HttpError, type Log } from '../services.ts';

const KEEP = 5000, KEEP_TOLD = 30;
interface Row { name: string /* '': taken back */; at: Ms; told: string[] /* what the deck had Claude rename it to: not the person's word */ }
export interface Renamed { name: string; ts: Ms }

export interface Names {
  of(sid: string): string | undefined;
  /** The name to show. `renamed`: the last /rename in the conversation. */
  show(sid: string, claudes: string, renamed?: Renamed): string;
  /** Null: Claude's own again. */
  set(sid: string, name: string | null): void;
  /** Claude is about to be told. */
  tell(sid: string, name: string): void;
  /** The conversation goes on as another session, or was copied to one. True when that has a name now. */
  carry(from: string, to: string): boolean;
}

export function createNames(dataDir: string, log: Log, now: () => number = Date.now): Names {
  const file = join(dataDir, 'names.json'), all = new Map<string, Row>();
  try {
    for (const [sid, r] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, Partial<Row> | null>)) {
      if (r && typeof r.name === 'string' && Number.isFinite(r.at)) all.set(sid, { name: r.name, at: r.at!, told: (Array.isArray(r.told) ? r.told : []).filter(x => typeof x === 'string').slice(-KEEP_TOLD) });
    }
  } catch { /* none yet */ }
  const save = (): void => {
    const tmp = `${file}.tmp`, rows = [...all].sort((a, b) => a[1].at - b[1].at).slice(-KEEP);
    writeFileSync(tmp, `{${rows.map(([sid, r]) => `${JSON.stringify(sid)}:${JSON.stringify(r)}`).join(',')}}`, { mode: 0o600 });
    renameSync(tmp, file);
  };
  const later = (): void => { try { save(); } catch (e) { log.warn('the names were not saved', e); } };
  return {
    of: sid => all.get(sid)?.name || undefined,
    show(sid, claudes, renamed) {
      const r = all.get(sid);
      if (!r?.name) return claudes;
      if (renamed && renamed.ts > r.at && renamed.name !== r.name && !r.told.includes(renamed.name)) { all.set(sid, { ...r, name: '', at: renamed.ts }); later(); return claudes; }
      return r.name;
    },
    set(sid, name) {
      const was = all.get(sid);
      if (!was && name === null) return;
      all.set(sid, { name: name ?? '', at: now(), told: was?.told ?? [] });
      try { save(); } catch (e) { // not kept is not done
        if (was) all.set(sid, was); else all.delete(sid);
        log.warn('the names were not saved', e);
        throw new HttpError(500, 'not-saved', 'That couldn’t be saved on this server.');
      }
    },
    tell(sid, name) {
      const r = all.get(sid);
      if (!r || r.told.includes(name)) return;
      r.told = [...r.told, name].slice(-KEEP_TOLD);
      later();
    },
    carry(from, to) {
      const r = all.get(from);
      if (!r?.name || from === to || all.has(to)) return false;
      all.set(to, { name: r.name, at: r.at, told: [...r.told] });
      later();
      return true;
    },
  };
}
