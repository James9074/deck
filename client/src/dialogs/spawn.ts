// What the New session dialog knows without a screen: the command it will run, what it remembers, and folder paths. Pure.

import type { SpawnOptions, SpawnRequest } from '@shared/types.ts';
import { sanitizePaste, shellQuote } from '@shared/composer.ts';

/* ----------------------------------------------------------- the command */

/** The command as you would type it: the same arguments, in the same order, as the server runs (server/claude/spawn.ts). */
export function claudeCommand(r: SpawnRequest): string {
  const a = ['claude', '--bg'];
  if (r.worktree) a.push('--worktree'); // its name is optional, so the prompt must not come right after it
  if (r.model) a.push('--model', quote(r.model));
  if (r.effort) a.push('--effort', quote(r.effort));
  if (r.permissionMode) a.push('--permission-mode', quote(r.permissionMode));
  if (r.ultracode) a.push('--settings', quote('{"ultracode":true}'));
  const name = (r.name ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/^[\s-]+/, '').trim().slice(0, 80);
  if (name) a.push('--name', quote(name));
  const prompt = sanitizePaste(r.prompt).trim();
  if (prompt) a.push('--', quote(prompt));
  return a.join(' ');
}
const quote = (s: string): string => (s === '' ? "''" : shellQuote(s));

/* ---------------------------------------------------------- what is kept */

export interface Choices { model: string; effort: string; mode: string; worktree: boolean; ultra?: true }
/** What the person picked on a server. A field that is not here follows that server's Settings. */
export type Picked = Partial<Choices> & { cwd?: string; local?: true /* on the model of that machine */; router?: true /* on one at OpenRouter */; routerModel?: string; routerEffort?: string };
export interface Kept { host?: string; byHost: Record<string, Picked>; draft: string; name: string }
export const KEPT_KEY = 'deck.spawn.v1', KEPT_V = 3;

export const withPicked = (p: Picked | undefined, settings: Choices): Choices => { const { cwd: _, local: _l, router: _r, routerModel: _m, routerEffort: _e, ...own } = p ?? {}; return { ...settings, ...own }; };
/** Picking what Settings say is how to follow them again. */
export function pickInto(p: Picked | undefined, add: Partial<Choices>, settings: Choices): Picked {
  const out: Picked = { ...p, ...add };
  for (const k of Object.keys(add) as (keyof Choices)[]) if (out[k] === settings[k]) delete out[k];
  return out;
}
/** Without what this server does not offer (any more). */
export function offered(p: Picked, o: { local?: unknown; openrouter?: unknown; models: { id: string }[]; efforts: string[]; permissionModes: { id: string }[] } | undefined): Picked {
  const out = { ...p };
  if (o && !o.local) delete out.local;
  if (o && !o.openrouter) delete out.router;
  if (o && out.model && !o.models.some(m => m.id === out.model)) delete out.model;
  if (o && out.effort && !o.efforts.includes(out.effort)) delete out.effort;
  if (o && out.mode && !o.permissionModes.some(m => m.id === out.mode)) delete out.mode;
  return out;
}

/** The folder that is filled in: one that was picked and not started in yet, or else the server's own, or else the last one. Before servers had one, the home folder stood in for it. */
export function folderFor(p: Picked | undefined, o: Pick<SpawnOptions, 'start' | 'dirs'> | undefined, home: string | undefined): string {
  if (p?.cwd && !(o?.start && p.cwd === home)) return toDisplay(p.cwd, home);
  return o?.start ? toDisplay(o.start, home) : o ? recentFor('', o.dirs)[0]?.display ?? '' : '';
}
/** It started there. The next one starts in the server's own folder again; where there is none, in this one. */
export function startedIn(p: Picked, o: Pick<SpawnOptions, 'start'> | undefined, cwd: string | undefined): Picked {
  const { cwd: was, ...rest } = p, keep = o?.start ? undefined : cwd ?? was;
  return keep ? { ...rest, cwd: keep } : rest;
}

export function parseKept(raw: string | null): Kept {
  const out: Kept = { byHost: {}, draft: '', name: '' };
  if (!raw) return out;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (typeof o.host === 'string') out.host = o.host;
    if (typeof o.draft === 'string') out.draft = o.draft;
    if (typeof o.name === 'string') out.name = o.name;
    if (o.byHost && typeof o.byHost === 'object') {
      for (const [k, v] of Object.entries(o.byHost as Record<string, Record<string, unknown>>)) {
        if (!v || typeof v !== 'object') continue;
        const p: Picked = out.byHost[k] = {}, old = o.v !== KEPT_V; // before 3 every field was saved, also what nobody picked: one that asks for something counts
        if (typeof v.cwd === 'string' && v.cwd) p.cwd = v.cwd;
        for (const f of ['model', 'effort', 'mode'] as const) { const x = v[f]; if (typeof x === 'string' && (x || !old) && !(old && o.v !== 2 && x === 'manual' /* before 2 it was saved without being picked */)) p[f] = x; }
        if (typeof v.worktree === 'boolean' && (v.worktree || !old)) p.worktree = v.worktree;
        if (v.ultra === true) p.ultra = true;
        if (v.local === true) p.local = true; else if (v.router === true) p.router = true;
        if (typeof v.routerModel === 'string' && /^[a-z0-9][\w./-]{0,119}$/.test(v.routerModel)) p.routerModel = v.routerModel;
        if (typeof v.routerEffort === 'string' && /^[a-z]{3,6}$/.test(v.routerEffort)) p.routerEffort = v.routerEffort;
      }
    }
  } catch { /* not worth a crash */ }
  return out;
}

/* --------------------------------------------------------------- folders */

/** What was typed, as an absolute path. Null while it cannot be one. */
export function toPath(typed: string, home: string | undefined): string | null {
  const t = typed.trim();
  if (t === '~' || t.startsWith('~/')) return home ? tidy(home + t.slice(1)) : null;
  return t.startsWith('/') ? tidy(t) : null;
}
const tidy = (p: string): string => p.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
export function toDisplay(path: string, home: string | undefined): string {
  return home && home !== '/' && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}
/** The folder to list while typing, and what the next name has to start with. */
export function splitTyped(typed: string, home: string | undefined): { dir: string; start: string } | null {
  const t = typed.trim();
  if (t === '~') return home ? { dir: home, start: '' } : null;
  const cut = t.lastIndexOf('/');
  if (cut < 0) return null;
  const dir = toPath(t.slice(0, cut + 1) || '/', home);
  return dir ? { dir, start: t.slice(cut + 1) } : null;
}

/** Recent folders that fit what was typed, best first; with nothing typed, most recent first. */
export function recentFor<T extends { path: string; display: string; lastUsed?: number }>(typed: string, dirs: readonly T[]): T[] {
  const q = typed.trim().toLowerCase().replace(/\/$/, '');
  const sorted = [...dirs].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  if (!q) return sorted;
  const score = (d: T): number => {
    const name = d.path.split('/').pop()!.toLowerCase(), disp = d.display.toLowerCase(), path = d.path.toLowerCase();
    if (disp === q || path === q) return 5;
    if (name.startsWith(q)) return 4;
    if (disp.startsWith(q) || path.startsWith(q)) return 3;
    if (name.includes(q)) return 2;
    return disp.includes(q) ? 1 : 0;
  };
  return sorted.map(d => ({ d, s: score(d) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.d);
}

/** What the deck calls the permission modes Claude Code has. Others keep the server's label. */
export const MODE_LABEL: Record<string, string> = { default: 'Ask', acceptEdits: 'Accept edits', auto: 'Auto', plan: 'Plan' };
