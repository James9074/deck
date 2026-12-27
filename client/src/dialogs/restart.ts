// A background session keeps the Claude Code it was started with. When a newer one has been installed since, it takes it by being started again:
// the same session, the same conversation. Claude's daemon does that by itself to some of them, and leaves the others as they are.

import type { SessionSummary } from '@shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { hostOf, isOnline, sessionOf, useDeck, type HostEntry } from '../lib/store.ts';
import { openMenu } from '../ui/Menu.tsx';

/** The version it would get, when that is a newer one than it has. */
export function updateFor(s: SessionSummary | undefined, h: HostEntry | undefined): string | undefined {
  const to = h && isOnline(h) ? h.info?.cliVersion : undefined;
  return s?.kind === 'background' && s.attachable && s.version && to && s.version.localeCompare(to, 'en', { numeric: true }) < 0 ? to : undefined;
}

/** What it would cost (2.1.337, measured): a turn that is cut short does not go on by itself, and what is queued is gone. Commands it left running go on. */
export function restartNote(s: Pick<SessionSummary, 'name' | 'state' | 'queued' | 'agents' | 'workflows'>, to: string): string {
  const lost = s.queued ? ` ${s.queued === 1 ? 'The queued message is' : `${s.queued} queued messages are`} lost.` : '';
  if (s.state === 'needs') return `${s.name} is waiting for your answer. A restart drops the question.${lost}`;
  if (s.state === 'working' || s.agents.running > 0 || s.workflows.running > 0) return `${s.name} is working. A restart stops that, and you have to tell it to go on.${lost}`;
  return `Restart ${s.name} with Claude Code ${to}? Its conversation is kept.${lost}`;
}

export function askRestart(s: SessionSummary, to: string): void {
  const look = (): SessionSummary => sessionOf(useDeck.getState(), s.host, s.sid) ?? s, now = look(), note = restartNote(now, to); // a menu can be open for a while
  const go = (): void => { const x = look(); if (restartNote(x, to) === note) void restart(x); else askRestart(x, to); }; // it costs something else by now
  openMenu(innerWidth / 2, innerHeight / 3, [{ label: note, disabled: true }, { label: now.state === 'working' || now.state === 'needs' ? 'Restart anyway' : 'Restart', run: go }, { label: 'Cancel' }]);
}

const going = new Set<string>();
const noticeOf = (s: SessionSummary): string => `restart-${s.host}-${s.sid}`;
/** Nothing opens by itself. Why it failed stays until it is put away, and where Claude has a question about the folder, a terminal is offered. */
export async function restart(s: SessionSummary): Promise<void> {
  const d = useDeck.getState(), { host, sid, shortId } = s, id = noticeOf(s);
  if (going.has(id)) return;
  going.add(id);
  d.notify({ id, tone: 'info', text: `Restarting ${s.name}`, sticky: true });
  try {
    const r = await api.act(host, sid, 'respawn', { trust: true });
    if (r.ok) { d.notify({ id, tone: 'good', text: `Restarted ${s.name}` }); return; }
    const asks = r.error === 'untrusted' && /^[0-9a-f]{8}$/.test(shortId ?? '');
    d.notify({ id, tone: 'bad', sticky: true, text: `${s.name} was not restarted. ${r.message || `Couldn’t reach Claude on ${hostOf(useDeck.getState(), host)?.name ?? host}`}`, ...(asks ? { action: { label: 'Terminal', run: () => { d.dismiss(id); void answer(s, r.folder ?? s.cwd); } } } : {}) });
  } catch (e) {
    const lost = e instanceof ApiError && (e.status === 0 || e.status >= 500); // only the answer, perhaps
    d.notify({ id, tone: 'bad', sticky: true, text: lost ? `Lost touch while restarting ${s.name}. It may have been restarted all the same` : `${s.name} was not restarted. ${(e as Error).message}` });
  } finally { going.delete(id); }
}

/** The person answers Claude in a shell, where that is asked. */
async function answer(s: SessionSummary, cwd: string): Promise<void> {
  const { host, sid } = s, { startAsked } = await import('../terminal/asked.ts'), now = (): SessionSummary | undefined => sessionOf(useDeck.getState(), host, sid), was = now()?.pid;
  if (await startAsked({ host, cwd, command: `claude respawn ${s.shortId}`, found: () => { const x = now(); return x?.attachable && x.pid !== was ? x : undefined; }, open: false })) useDeck.getState().notify({ id: noticeOf(s), tone: 'good', text: `Restarted ${s.name}` });
}
