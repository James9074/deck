// A session that goes to another machine. The hub does it; here it is asked for, watched, and followed: the panes, the words in the box and the
// place in the list stay as they are. What is under way outlives the sheet, and a reload.

import { create } from 'zustand';
import { askList, type ClaudeList, type MoveItem, type MovePlan, type MoveState } from '@shared/move.ts';
import type { SessionSummary } from '@shared/types.ts';
import { openOverlay } from '../app/overlays.ts';
import { api, ApiError } from '../lib/api.ts';
import { draftOf, isEmpty, keyOf, writeDraft } from '../lib/drafts.ts';
import { hostOf, isOnline, useDeck } from '../lib/store.ts';

export interface Going { from: string; sid: string; to: string; name: string; id?: string; state?: MoveState; keep?: boolean; error?: string; setup?: string[] /* what Claude said has to be set up again there */; since?: number }
export const useGoing = create<{ by: Record<string, Going> }>(() => ({ by: {} }));
export const goingOf = (host: string, sid: string): Going | undefined => useGoing.getState().by[keyOf(host, sid)];
const put = (g: Going): void => useGoing.setState(s => ({ by: { ...s.by, [keyOf(g.from, g.sid)]: g } }));
export const forget = (host: string, sid: string): void => { useGoing.setState(s => { const { [keyOf(host, sid)]: _, ...by } = s.by; return { by }; }); keep(); };
export const isUnderWay = (g: Going | undefined): boolean => !!g && !g.error && g.state?.phase !== 'done' && (g.state?.phase !== 'failed' || !!g.state.untrusted);

const KEPT = 'deck.moves.v1';
function keep(): void {
  try { const l = Object.values(useGoing.getState().by).filter(g => g.id && isUnderWay(g)).map(({ from, sid, to, name, id, keep: k, setup, since }) => ({ from, sid, to, name, id, since, ...(setup?.length ? { setup } : {}), ...(k ? { keep: true } : {}) })); if (l.length) sessionStorage.setItem(KEPT, JSON.stringify(l)); else sessionStorage.removeItem(KEPT); } catch { /* private window */ }
}
/** What was under way when the page was left. */
export function resumeMoves(): void {
  try { for (const g of JSON.parse(sessionStorage.getItem(KEPT) ?? '[]') as Going[]) if (g?.id && g.from && g.sid && g.to && !goingOf(g.from, g.sid)) { put(g); void watch(g.from, g.sid); } } catch { /* nothing */ }
}

/** Other machines, those that can be reached first. */
export interface Machine { id: string; name: string; online: boolean; free?: number; icon: 'mini' | 'box' | 'pc' }
const iconOf = (h: { platform?: string; gpus?: { name: string }[] } | undefined): Machine['icon'] => (h?.platform === 'darwin' ? 'mini' : h?.gpus?.some(g => /geforce/i.test(g.name)) ? 'pc' : 'box');
export const machineOf = (id: string): Machine => { const h = hostOf(useDeck.getState(), id); return { id, name: h?.name ?? id, online: !!h && isOnline(h) && !h.gone, icon: iconOf(h?.info) }; };
export const otherHosts = (host: string): Machine[] => useDeck.getState().hosts.filter(h => h.id !== host)
  .map(h => ({ id: h.id, name: h.name, online: isOnline(h) && !h.gone, icon: iconOf(h.info), ...(h.info?.mem ? { free: h.info.mem.total - h.info.mem.used } : {}) })).sort((a, b) => Number(b.online) - Number(a.online));
export const canMove = (host: string): boolean => { const d = useDeck.getState(); return d.hub && d.hosts.some(h => h.id !== host && !h.gone); };
export const openMove = (host: string, sid: string, to?: string): void => openOverlay({ k: 'move', host, sid, ...(to ? { to } : {}) });

const nameOf = (id: string): string => hostOf(useDeck.getState(), id)?.name ?? id;
const old = (e: unknown): string => (e instanceof ApiError && e.status === 404 && e.code === 'not-found' ? 'This deck can’t do that yet. It needs an update' : (e as Error).message);

export interface Wish { from: string; sid: string; to: string; name: string; items: string[]; paths: string[]; big: string[]; cwd: string; trust: boolean; keep: boolean; again: string[]; setup?: string[] }
export async function go(w: Wish): Promise<void> {
  const { setup, ...ask } = w, g: Going = { from: w.from, sid: w.sid, to: w.to, name: w.name, since: Date.now(), ...(setup?.length ? { setup } : {}), ...(w.keep ? { keep: true } : {}) };
  put(g);
  try {
    const s = await api.move({ ...ask, clientId: newId() });
    put({ ...g, id: s.id, state: s });
    keep();
    await watch(w.from, w.sid);
  } catch (e) { put({ ...g, error: old(e) }); keep(); }
}

async function watch(from: string, sid: string): Promise<void> {
  for (let lost = 0; ;) {
    const g = goingOf(from, sid);
    if (!g?.id) return;
    let s: MoveState;
    try { s = await api.moveState(g.id); lost = 0; } catch (e) {
      if (e instanceof ApiError && e.status === 404) { put({ ...g, error: e.message }); keep(); return; }
      if (++lost > 60) { put({ ...g, error: 'The hub does not answer. Look for the session on both machines' }); keep(); return; }
      await pause(2000);
      continue;
    }
    if (goingOf(from, sid)?.id !== g.id) return;
    put({ ...g, state: s });
    if (s.phase === 'done') { keep(); await arrived({ ...g, state: s }); return; }
    if (s.phase === 'failed') { keep(); if (!open(from, sid)) useDeck.getState().notify({ tone: 'bad', text: `${g.name} was not moved. ${s.message ?? ''}`, sticky: true, action: { label: 'Look', run: () => openMove(from, sid, g.to) } }); return; }
    await pause(600);
  }
}
let shown: string | null = null;
/** The sheet about it is open, and says so itself. */
export const showing = (key: string | null): void => { shown = key; };
const open = (from: string, sid: string): boolean => shown === keyOf(from, sid);

/** On with it: the folder is trusted. Or not at all. */
export async function again(g: Going): Promise<void> {
  if (!g.id) return;
  try { const s = await api.moveAgain(g.id); put({ ...g, state: s, error: undefined }); await watch(g.from, g.sid); } catch (e) { put({ ...g, error: (e as Error).message }); }
}
export async function takeBack(g: Going): Promise<void> {
  if (!g.id) return;
  try { put({ ...g, state: await api.moveCancel(g.id) }); keep(); } catch (e) { put({ ...g, error: (e as Error).message }); }
}

/** It is there: whatever showed it here shows it there. */
async function arrived(g: Going): Promise<void> {
  const sid = g.state!.newSid ?? g.sid, d = useDeck.getState();
  for (let i = 0; i < 60 && !hostOf(useDeck.getState(), g.to)?.sessions.some(x => x.sid === sid); i++) await pause(200);
  if (!g.keep) {
    const words = draftOf(g.from, g.sid);
    if (!isEmpty(words) && isEmpty(draftOf(g.to, sid)) && !words.attachments.length) { writeDraft(g.to, sid, { text: words.text, caret: words.caret }); writeDraft(g.from, g.sid, { text: '', attachments: [], caret: 0 }); }
    const c = d.focused().content, here = d.tab === g.from && !!c && 'sid' in c && c.host === g.from && c.sid === g.sid;
    d.follow({ host: g.from, sid: g.sid }, { host: g.to, sid });
    if (here) useDeck.getState().open({ type: 'chat', host: g.to, sid }, 'focus');
  }
  const notes = g.state!.notes.length;
  if (!open(g.from, g.sid)) d.notify({ tone: 'info', text: `${g.name} ${g.keep ? 'was copied to' : 'is on'} ${nameOf(g.to)} now${notes ? `. ${g.state!.notes[0]}` : ''}`, ...(g.keep ? { action: { label: 'Open', run: () => useDeck.getState().open({ type: 'chat', host: g.to, sid }, 'focus') } } : {}) });
}

/* ------------------------------------------------------------- what comes */

/** Rows that are chosen, with what Claude said about them. What it named and the deck had not seen is added; what it leaves is not chosen. */
export function merged(plan: readonly MoveItem[], named: readonly MoveItem[], list: ClaudeList | undefined): MoveItem[] {
  const out = plan.map(i => ({ ...i })), under = (top: string, p: string): boolean => p === top || p.startsWith(top.endsWith('/') ? top : `${top}/`);
  if (!list) return out;
  const norm = (p: string): string => p.replace(/(.)\/+$/, '$1');
  for (const n of named) {
    const said = list.bring.find(b => norm(b.path) === n.path) ?? list.bring.find(b => under(n.path, norm(b.path))), had = out.find(i => i.key === n.key);
    if (had) { had.by = had.by === 'deck' ? 'both' : had.by; if (said?.why) had.why = said.why; if (had.warn !== 'secret' && had.warn !== 'home' && had.warn !== 'gone') had.on = had.warn === 'large' ? had.on : true; continue; }
    if (out.some(i => i.kind === 'path' && i.path !== n.path && under(i.path, n.path))) continue; // it comes with a folder that is there already
    out.push({ ...n, by: 'claude', ...(said?.why ? { why: said.why } : {}) });
  }
  for (const l of list.leave) for (const i of out) if (under(norm(l.path), i.path) && i.path !== '/') { i.on = false; i.by = 'both'; if (l.why) i.why = l.why; }
  return out;
}

/** Which of them it will be may not be settled yet. */
export const askText = (plan: MovePlan, from: { name: string; os?: string }, to: readonly { name: string; os?: string; home?: string }[]): string =>
  askList({ name: from.name, home: plan.home, ...(plan.os ?? from.os ? { os: plan.os ?? from.os } : {}) }, to.map(w => ({ name: w.name, home: w.home ?? '~', ...(w.os ? { os: w.os } : {}) })), plan.items.filter(i => !i.scratch));

/** Why it cannot be asked: what would be sent to it would wait, or wake what cannot be woken. */
export const cannotAsk = (s: SessionSummary | undefined): string => (!s ? 'It is not in the list' : s.kind === 'interactive' ? 'It runs in a terminal' : s.state === 'working' ? 'It is working' : s.state === 'needs' && s.attachable ? 'It waits for your answer' : '');

const pause = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
export const newId = (): string => (crypto.randomUUID ? crypto.randomUUID() : `v${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
