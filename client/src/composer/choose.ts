// Permission mode, effort, ultracode and model of a running session, changed for this session only. The server works the session's own menus
// (server/claude/choose.ts). Kept here: what is under way, what came of it, and what may be changed right now.

import { create } from 'zustand';
import type { LiveState, ModelRef, SessionSummary, SpawnOptions } from '@shared/types.ts';
import { api, ApiError, call } from '../lib/api.ts';
import { keyOf } from '../lib/drafts.ts';
import { setArchived, useDeck } from '../lib/store.ts';
import { plain, type Kind } from './model.ts';
import { addNote } from './notes.ts';

export type What = 'mode' | 'effort' | 'model' | 'ultracode';
export interface Choice { v: string; label: string; hint?: string }

/* ----------------------------------------------------------- what there is */

export const MODES: readonly Choice[] = [
  { v: 'manual', label: 'Manual', hint: 'Asks first' },
  { v: 'acceptEdits', label: 'Accept edits', hint: 'Edits files without asking' },
  { v: 'plan', label: 'Plan', hint: 'Looks and plans, changes nothing' },
  { v: 'auto', label: 'Auto', hint: 'Goes ahead, asks when it is risky' },
];
const OTHER_MODES: Record<string, string> = { bypassPermissions: 'Bypass', dontAsk: 'Don’t ask' };
/** Everything without asking: only in a session on a model of its machine. In auto mode, which it does not have, a model of Claude decides. */
export const RIP: Choice = { v: 'bypassPermissions', label: 'Bypass', hint: 'Runs everything without asking' };
export const modesOf = (s: Pick<SessionSummary, 'local'>): readonly Choice[] => (s.local ? [...MODES.filter(m => m.v !== 'auto'), RIP] : MODES);
export const EFFORTS: readonly Choice[] = ['low', 'medium', 'high', 'xhigh', 'max'].map(v => ({ v, label: v }));
const FAMILIES = ['Opus', 'Fable', 'Sonnet', 'Haiku'];
const SENDABLE = /^[A-Za-z0-9][\w. ()-]{0,59}$/; // what the server takes

/** Claude's default, the models this server knows, and the families none of those belongs to. */
export function modelChoices(o: Pick<SpawnOptions, 'models'> | undefined): Choice[] {
  const known = (o?.models ?? []).filter((m, i, all) => SENDABLE.test(m.label) && all.findIndex(x => x.label === m.label) === i);
  const missing = FAMILIES.filter(f => !known.some(m => m.label.toLowerCase().split(' ')[0] === f.toLowerCase()));
  return [{ v: 'default', label: 'Default', hint: 'What Claude recommends' }, ...known.map(m => ({ v: m.label, label: m.label })), ...missing.map(f => ({ v: f.toLowerCase(), label: f }))];
}

const cache = new Map<string, SpawnOptions>();
/** What the server offers for new sessions. Remembered, so a menu opens with its rows in place. */
export async function optionsOf(host: string): Promise<SpawnOptions> { const o = await api.spawnOptions(host); cache.set(host, o); return o; }
export const heldOptions = (host: string): SpawnOptions | undefined => cache.get(host);

/* -------------------------------------------------------------- what it is */

/** The screen knows the mode better than the session's record, which can be from when it started. */
export function modeOf(s: Pick<SessionSummary, 'permissionMode'>, live: Pick<LiveState, 'footer'> | null): string {
  const f = (live?.footer ?? '').toLowerCase(), m = s.permissionMode ?? '';
  if (/accept edits on/.test(f)) return 'acceptEdits';
  if (/plan mode on/.test(f)) return 'plan';
  if (/auto mode on/.test(f)) return 'auto';
  if (/manual mode on/.test(f)) return 'manual';
  if (/bypass permissions on/.test(f)) return 'bypassPermissions';
  return m === 'default' || m === 'ask' ? 'manual' : m;
}
export const modeName = (v: string): string => MODES.find(m => m.v === v)?.label ?? OTHER_MODES[v] ?? plain(v).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase()).slice(0, 24);

type Said = Pick<SessionSummary, 'permissionMode' | 'effort' | 'model' | 'contextTokens' | 'ultracode'>;
/** Each as the session itself says it. The model is the one that answered last, so a new answer says it anew. */
export const reported = (s: Said, live: Pick<LiveState, 'footer'> | null): Record<What, string> => ({ mode: modeOf(s, live), effort: s.effort ?? '', ultracode: s.ultracode ? 'on' : 'off', model: `${s.model?.id ?? ''} ${s.contextTokens ?? ''}` });

/* ---------------------------------------------------------------- choosing */

interface Took { label: string; was: string; at: number }
export interface Mine { busy?: { what: What; label: string; v: string }; bad?: { what: What; text: string; ask?: Choice /* it happens when chosen again for sure */; accept?: true /* Claude's own warning is to be accepted in a terminal first */ }; took: Partial<Record<What, Took>> }
const NONE: Mine = { took: {} };
export const useChoosing = create<{ by: Record<string, Mine> }>(() => ({ by: {} }));
export const choosing = (key: string) => (s: { by: Record<string, Mine> }): Mine => s.by[key] ?? NONE;
const put = (key: string, p: (m: Mine) => Partial<Mine>): void => useChoosing.setState(s => { const m = s.by[key] ?? NONE; return { by: { ...s.by, [key]: { ...m, ...p(m) } } }; });
export const clearBad = (key: string): void => { if (useChoosing.getState().by[key]?.bad) put(key, () => ({ bad: undefined })); };

const HELD_MS = 10_000; // mode and effort: the session says them itself within a moment
/** What was chosen here and the session does not say yet. */
export function tookOf(m: Mine, what: What, now: string, at = Date.now()): string | undefined {
  const t = m.took[what];
  return t && t.was === now && (what === 'model' || at - t.at < HELD_MS) ? t.label : undefined;
}

export interface Standing { kind: Kind; ended: boolean; online: boolean; hostName: string; waiting: boolean; busy: boolean }
/** Why they can't be changed now, or ''. While Claude works they can: it goes on as it was told from its next step on. */
export function whyNot(o: Standing): string {
  if (o.kind === 'readonly') return o.ended ? 'This session has ended' : 'It runs in a terminal. Change it there';
  if (!o.online) return `${o.hostName} is offline`;
  if (o.kind === 'dark') return 'It is not running. A message wakes it first';
  return o.waiting ? 'Claude is waiting for an answer. Answer it first' : '';
}

export async function post(host: string, sid: string, body: Partial<Record<What | 'remote', string>> & { sure?: true }): Promise<{ now: string; sid?: string; goes: boolean }> {
  const old = (status: number): ApiError => new ApiError(status, 'old', 'This server’s deck can’t change that yet. It needs an update');
  const d = await call<{ now?: unknown; sid?: unknown; goes?: unknown } | undefined>('POST', `/api/h/${encodeURIComponent(host)}/sessions/${encodeURIComponent(sid)}/choose`, body)
    .catch((e: unknown) => { throw e instanceof ApiError && e.status === 404 && e.code !== 'no-session' ? old(404) : e; });
  if (typeof d?.now !== 'string') throw old(200);
  return { now: d.now, goes: d.goes === true, ...(typeof d.sid === 'string' ? { sid: d.sid } : {}) };
}

/** Only for this session. False when it was refused: the store says why. */
export async function choose(s: SessionSummary, live: LiveState | null, what: What, c: Choice, sure = false): Promise<boolean> {
  const key = keyOf(s.host, s.sid);
  if (useChoosing.getState().by[key]?.busy) return false;
  const was = reported(s, live)[what];
  put(key, () => ({ busy: { what, label: c.label, v: c.v }, bad: undefined }));
  try {
    const { now, sid, goes } = await post(s.host, s.sid, { [what]: c.v, ...(sure ? { sure: true as const } : {}) });
    if (sid && sid !== s.sid) { put(key, () => ({ busy: undefined })); useDeck.getState().open({ type: 'chat', host: s.host, sid }, 'focus'); if (!goes) addNote(keyOf(s.host, sid), 'It knows the whole conversation, which shows here after your next message'); void setArchived(s as SessionSummary, true); return true; } // it goes on as that one
    const label = what === 'mode' ? modeName(now) : what === 'effort' ? plain(now) : c.v === 'default' ? 'Default' : plain(now).slice(0, 60);
    put(key, m => ({ busy: undefined, took: { ...m.took, [what]: { label, was, at: Date.now() } } }));
    return true;
  } catch (e) {
    put(key, () => ({ busy: undefined, bad: { what, text: plain((e as Error).message).replace(/\.$/, ''), ...(e instanceof ApiError && e.code === 'ask' ? { ask: c } : {}), ...(e instanceof ApiError && e.code === 'accept' ? { accept: true as const } : {}) } }));
    return false;
  }
}

/** The model as its button shows it: the one chosen for the next answer, else the one that answered last. */
export function modelShown(s: Pick<SessionSummary, 'model' | 'models'>, took: string | undefined, o: Pick<SpawnOptions, 'models'> | undefined): ModelRef | undefined {
  if (!took) return s.model;
  return [...(s.models ?? []), ...(o?.models ?? [])].find(m => m.label === took) ?? { id: took, label: took };
}
