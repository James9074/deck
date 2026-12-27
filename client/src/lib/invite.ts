// Adding a server to the hub: one code at a time, good once and for ten minutes. It outlives the dialog, so whoever closes it to find a
// terminal still has a code that works.

import { create } from 'zustand';
import type { HubInvite } from '@shared/types.ts';
import { api } from './api.ts';
import { useDeck, type HostEntry } from './store.ts';

const MIN = 60_000, LIFE = 10 * MIN;
export const AUTO = 2; // codes that follow one another without being asked for

export interface Invite extends HubInvite {
  until: number; // by this machine's clock
  again?: string; // the server it is for, when it is one that is here already
}
interface State { at: Invite | null; busy: boolean; error: string; renewed: number }
export const useInvite = create<State>(() => ({ at: null, busy: false, error: '', renewed: 0 }));

/** When a code ends by this machine's clock, which can be off from the hub's: then it is ten minutes from when it was asked for. */
export function endsAt(expiresAt: number, asked: number): number {
  const left = expiresAt - asked;
  return left > MIN && left <= LIFE + MIN ? expiresAt : asked + LIFE;
}
export const isLive = (i: Invite | null, now = Date.now()): boolean => !!i && now < i.until;
/** 9:41 */
export function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
/** XXXXX-XXXXX, however the hub wrote it. */
export const codeText = (code: string): string => { const c = code.replace(/[^0-9a-z]/gi, '').toUpperCase(); return c.length === 10 ? `${c.slice(0, 5)}-${c.slice(5)}` : code; };

/** Where the deck comes from, and how to start it: docs/updates.md. */
const REPO = 'https://github.com/James9074/deck.git';
export const joinCommand = (i: HubInvite): string => `node ~/.local/share/deck/launcher.mjs join ${i.hub || location.origin} ${codeText(i.code)}`;
export const setupCommand = (i: HubInvite): string => [`git clone ${REPO} && cd deck`, 'node scripts/launcher.mjs install', joinCommand(i)].join('\n');

/** A Windows PC: the deck runs in WSL's Ubuntu (client/public/setup). It asks for the code when it is needed, which is later than ten minutes at times. */
export const windowsCommand = (hub: string): string => `$env:DECK_HUB='${hub}'; irm ${hub}/setup/windows.ps1 | iex`;

/** The server that came with this code, also one that was here before. */
export function arrival(i: Invite | null, hosts: readonly HostEntry[]): HostEntry | undefined {
  return i ? hosts.find(h => h.node && h.node.keyAt >= i.madeAt) : undefined;
}

export async function newInvite(auto = false, again?: string): Promise<void> {
  const { at, busy, renewed } = useInvite.getState(), asked = Date.now();
  if (busy) return;
  useInvite.setState({ busy: true, error: '' });
  try {
    if (isLive(at)) await api.cancelInvite(at!.code).catch(() => { /* used, or it runs out by itself */ });
    const i = await api.invite(again);
    useInvite.setState({ at: { ...i, until: endsAt(i.expiresAt, asked), ...(again ? { again } : {}) }, busy: false, renewed: auto ? renewed + 1 : 0 });
  } catch (e) { useInvite.setState({ at: null, busy: false, error: (e as Error).message }); }
}
/** The one there is, while it is good for long enough to be typed somewhere. */
export function ensureInvite(again?: string): void {
  const { at } = useInvite.getState();
  if (!at || at.again !== again || Date.now() > at.until - MIN || arrival(at, useDeck.getState().hosts)) void newInvite(false, again);
}
