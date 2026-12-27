// Renaming in place: a session (its server keeps the name, and tells Claude where it can), or a server.
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { create } from 'zustand';
import { api } from '../lib/api.ts';
import { sessionOf, useDeck } from '../lib/store.ts';

interface At { host: string; sid: string; where: string; text?: string } // sid '': the server itself. where: a leaf id, 'side' or 'tab'. text: typed so far
export const useRename = create<{ at: At | null; pending: Record<string, string> }>(() => ({ at: null, pending: {} }));
export const startRename = (host: string, sid: string, where: string): void => useRename.setState({ at: { host, sid, where } });
export const useRenaming = (host: string, sid: string, where: string): boolean => useRename(s => s.at?.host === host && s.at.sid === sid && s.at.where === where);
const key = (host: string, sid: string): string => `${host}/${sid}`;

/** The name to show: what was just typed, until the list catches up. */
export const useShownName = (host: string, sid: string, name: string): string => useRename(s => s.pending[key(host, sid)] ?? name);

/** True when it has the name now. */
export async function renameSession(host: string, sid: string, from: string, to: string): Promise<boolean> {
  const k = key(host, sid), drop = () => useRename.setState(s => { if (s.pending[k] !== to) return s; const { [k]: _, ...rest } = s.pending; return { pending: rest }; });
  const d = useDeck.getState();
  if (to) useRename.setState(s => ({ pending: { ...s.pending, [k]: to } }));
  try {
    if (!sid && d.hub) { await api.renameNode(host, to); d.patchHost(host, { name: to }); setTimeout(drop, 3000); return true; } // what was under way says the old one
    if (!sid) { const r = await api.saveSettings(host, { name: to }); d.patchHost(host, { name: r.settings.name }); if (r.settings.name === to) setTimeout(drop, 3000); else drop(); return true; }
    const r = await api.rename(host, sid, to);
    if (r.pending) d.notify({ tone: 'info', text: 'Claude is busy. It takes the new name after this step' });
    setTimeout(drop, r.pending ? 60_000 : 8000);
    return true;
  } catch (e) {
    drop();
    d.notify({ tone: 'bad', text: `Couldn’t rename ${from}: ${(e as Error).message}` });
    return false;
  }
}

/** What was typed outlives the field: a row that moves to another group takes a new one, and typing goes on where it was. */
let fields = 0, caret: number | null = null;
export function RenameField({ host, sid, name }: { host: string; sid: string; name: string }) {
  const claudes = useDeck(s => (sid ? sessionOf(s, host, sid)?.claudeName : undefined)), typed = useRename(s => s.at?.text), v = typed ?? name, el = useRef<HTMLInputElement>(null), done = useRef(false);
  useLayoutEffect(() => {
    const i = el.current!, kept = useRename.getState().at?.text !== undefined, at = caret ?? i.value.length;
    i.focus({ preventScroll: true });
    if (kept) i.setSelectionRange(at, at); else i.select();
  }, []);
  useEffect(() => {
    fields++;
    return () => { fields--; setTimeout(() => { if (!fields) useRename.setState(s => (s.at?.host === host && s.at.sid === sid ? { at: null } : s)); }, 0); }; // its row is gone
  }, []);
  const set = (text: string) => { caret = el.current?.selectionStart ?? null; useRename.setState(s => (s.at ? { at: { ...s.at, text } } : s)); };
  const end = (keep: boolean, entered = false) => {
    if (done.current) return;
    done.current = true;
    useRename.setState({ at: null });
    const to = v.replace(/\s+/g, ' ').trim();
    if (keep && to !== name && (to || (claudes && entered))) void renameSession(host, sid, name, to); // emptied and entered: Claude's own again
  };
  const keys = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); end(true, true); }
    if (e.key === 'Escape') { e.preventDefault(); end(false); }
  };
  return <input ref={el} className="rename" value={v} maxLength={80} placeholder={claudes} aria-label={`New name for ${name}`} spellCheck={false} autoComplete="off" enterKeyHint="done" data-nodrag
    onChange={e => set(e.target.value)} onKeyDown={keys} onBlur={() => { if (document.activeElement !== el.current) end(true); /* the window lost focus, not the field */ }} onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()} />;
}
