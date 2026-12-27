// What left this machine and what came to it. Of what left: how it was then, so that a session that comes back finds what nobody touched since.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ms } from '../../shared/types.ts';
import type { Log } from '../services.ts';
import type { WasLike } from './repo.ts';

export interface Left { to: string; toName: string; at: Ms; files: Record<string, string>; repos: Record<string, WasLike>; startedAt: Ms }
export interface Came { from: string; fromName: string; at: Ms; startedAt: Ms; cwd: string; paths: string[] /* what came with it, here */ }
export interface Moves {
  left(sid: string): Left | undefined;
  came(sid: string): Came | undefined;
  all(): { left: [string, Left][]; came: [string, Came][] };
  setLeft(sid: string, l: Left): void;
  /** It is here now. What it was like when it left stays known, for what else was left here. */
  setCame(sid: string, c: Came | undefined): void;
  isAway(sid: string): boolean;
  /** Not away after all: the move did not happen. */
  back(sid: string): void;
}

const KEEP = 400, FILES = 20_000;
interface Kept { left: Record<string, Left & { here?: true }>; came: Record<string, Came> }
export function createMoves(dataDir: string, log: Log): Moves {
  const file = join(dataDir, 'moves.json');
  let k: Kept = { left: {}, came: {} };
  try { const v = JSON.parse(readFileSync(file, 'utf8')) as Partial<Kept>; if (v && typeof v === 'object') k = { left: v.left ?? {}, came: v.came ?? {} }; } catch { /* none yet */ }
  const newest = <T extends { at: Ms }>(m: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(m).sort((a, b) => a[1].at - b[1].at).slice(-KEEP));
  const save = (): void => {
    k = { left: newest(k.left), came: newest(k.came) };
    try { writeFileSync(`${file}.tmp`, JSON.stringify(k), { mode: 0o600 }); renameSync(`${file}.tmp`, file); } catch (e) { log.warn('what moved was not saved', e); throw e; }
  };
  return {
    left: sid => k.left[sid], came: sid => k.came[sid],
    all: () => ({ left: Object.entries(k.left).filter(([, l]) => !l.here), came: Object.entries(k.came) }),
    isAway: sid => { const l = k.left[sid]; return !!l && !l.here; },
    setLeft(sid, l) { const was = k; k = { left: { ...k.left, [sid]: { ...l, files: Object.fromEntries(Object.entries(l.files).slice(0, FILES)) } }, came: Object.fromEntries(Object.entries(k.came).filter(([s]) => s !== sid)) }; try { save(); } catch (e) { k = was; throw e; } },
    setCame(sid, c) { const was = k, l = k.left[sid]; k = { left: l ? { ...k.left, [sid]: { ...l, here: true } } : k.left, came: c ? { ...k.came, [sid]: c } : Object.fromEntries(Object.entries(k.came).filter(([s]) => s !== sid)) }; try { save(); } catch (e) { k = was; throw e; } },
    back(sid) { const l = k.left[sid]; if (!l || l.here) return; k = { ...k, left: { ...k.left, [sid]: { ...l, here: true } } }; save(); },
  };
}
