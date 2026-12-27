// A desktop notification when a session starts waiting for you. Only when it is switched on in Settings, and only while nobody can see
// this tab: a tab on screen shows it already. Clicking one opens the session.

import type { SessionSummary } from '@shared/types.ts';
import { useOverlay } from '../app/overlays.ts';
import { useDeck, type HostEntry } from '../lib/store.ts';

export type Ability = 'missing' | 'insecure' | 'denied' | 'ask' | 'granted';
/** Whether this browser can, and whether the person has said it may. */
export function ability(): Ability {
  if (typeof window === 'undefined') return 'missing';
  if (!window.isSecureContext) return 'insecure'; // browsers keep notifications for https and localhost
  if (typeof Notification === 'undefined') return 'missing';
  return Notification.permission === 'granted' ? 'granted' : Notification.permission === 'denied' ? 'denied' : 'ask';
}
export async function askPermission(): Promise<Ability> {
  if (ability() === 'ask') try { await Notification.requestPermission(); } catch { /* says no */ }
  return ability();
}

/** Sessions that wait now and did not before. A machine that has only just been heard from does not count: that is not news. */
export function newlyWaiting(before: readonly HostEntry[], after: readonly HostEntry[]): SessionSummary[] {
  const out: SessionSummary[] = [];
  for (const h of after) {
    const was = before.find(x => x.id === h.id);
    if (!was?.loaded || was.sessions === h.sessions) continue;
    for (const s of h.sessions) if (s.state === 'needs' && was.sessions.find(x => x.sid === s.sid)?.state !== 'needs') out.push(s);
  }
  return out;
}

export function installNotify(): () => void {
  const shown = new Map<string, Notification>();
  const key = (s: Pick<SessionSummary, 'host' | 'sid'>): string => `${s.host}/${s.sid}`;
  const drop = (k: string): void => { shown.get(k)?.close(); shown.delete(k); };
  const show = (s: SessionSummary): void => {
    try {
      const n = new Notification(`${s.name} needs you`, { body: s.needs?.summary || s.line, tag: `deck:${key(s)}` }); // the tag: two tabs show one
      n.onclick = () => {
        window.focus();
        drop(key(s));
        const open = (): void => useDeck.getState().open({ type: 'chat', host: s.host, sid: s.sid });
        if (useOverlay.getState().at) void import('../dialogs/leave.ts').then(m => m.leave(open)); else open();
      };
      n.onclose = () => { if (shown.get(key(s)) === n) shown.delete(key(s)); };
      shown.set(key(s), n);
    } catch { /* some phones have the word and not the thing */ }
  };
  const stop = useDeck.subscribe((s, was) => {
    if (s.hosts === was.hosts) return;
    for (const k of [...shown.keys()]) if (!s.hosts.some(h => h.sessions.some(x => key(x) === k && x.state === 'needs'))) drop(k);
    if (!s.prefs.notify || document.visibilityState !== 'hidden' || ability() !== 'granted') return;
    for (const x of newlyWaiting(was.hosts, s.hosts)) show(x);
  });
  const seen = (): void => { if (document.visibilityState === 'visible') for (const k of [...shown.keys()]) drop(k); };
  document.addEventListener('visibilitychange', seen);
  return () => { stop(); document.removeEventListener('visibilitychange', seen); for (const k of [...shown.keys()]) drop(k); };
}
