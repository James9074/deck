// Claude has a question about a folder that the server does not answer (server/claude/trust.ts). Its command then runs in a shell, the person
// answers Claude itself, and what it starts is opened. Nothing here answers for them.

import type { SessionSummary } from '@shared/types.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { closeShell, closed, closeShellSheet, runInSheet, useSheet } from './shells.ts';

export interface Asked {
  host: string; cwd: string;
  command: string;
  found(): SessionSummary | undefined; // what it started
  open: boolean; // show it: it is another session than the one on screen
  onShell?(key: string): void;
}

const wait = (ms: number): Promise<void> => new Promise(f => setTimeout(f, ms));
const PATIENCE = 30 * 60_000, AFTER = 6_000; // an answer takes as long as it takes; the list follows the command by a moment

/** Nothing when nothing was started: they said no, or closed the shell. */
export async function startAsked(o: Asked): Promise<SessionSummary | undefined> {
  const key = await runInSheet({ host: o.host, cwd: o.cwd, command: `exec ${o.command}` }); // so that the shell ends with it
  if (!key) return undefined;
  o.onShell?.(key);
  const id = key.slice(o.host.length + 1), alive = (): boolean => !!hostOf(useDeck.getState(), o.host)?.shells.find(x => x.id === id)?.alive;
  let s: SessionSummary | undefined, ended = 0;
  for (const until = Date.now() + PATIENCE; !(s = o.found()) && Date.now() < until; await wait(400)) {
    if (alive()) ended = 0; else if (!ended) ended = Date.now(); else if (Date.now() - ended > AFTER) break;
  }
  if (!s) return undefined;
  const { open, active } = useSheet.getState(), looking = open && active === key;
  await closeShell(o.host, id);
  if (looking) { closeShellSheet(); await closed(); }
  if (!o.open) return s;
  const there = (): void => useDeck.getState().open({ type: 'chat', host: o.host, sid: s.sid }, 'focus');
  if (looking) there(); else useDeck.getState().notify({ tone: 'info', text: `Started ${s.name}`, action: { label: 'Open', run: there } }); // they went on with something else
  return s;
}

export { newHere } from '../lib/store.ts';
