// Everything sent from this browser, or tried. It is kept here before it goes out, with its pastes and where its pictures are, so that
// nothing written is lost with a connection. Nothing here ever sends.

import { useEffect, useSyncExternalStore } from 'react';
import type { DraftAttachment } from './drafts.ts';

export type SentState = 'sending' | 'sent' | 'unconfirmed' | 'failed';
export interface SentRow { id: string; host: string; sid: string; name: string; ts: number; text: string; files: DraftAttachment[]; state: SentState; error?: string }

const DB = 'deck-sent', TABLE = 'messages';
export const KEEP = 500, KEEP_MS = 90 * 86_400_000;

let rows: readonly SentRow[] = []; // newest first
const subs = new Set<() => void>();
const show = (next: readonly SentRow[]): void => { rows = next; for (const f of [...subs]) f(); };

/* ---------------------------------------------------------------- storage */

let db: Promise<IDBDatabase | null> | undefined;
const open = (): Promise<IDBDatabase | null> => (db ??= new Promise(resolve => {
  try {
    if (typeof indexedDB === 'undefined') { resolve(null); return; }
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(TABLE, { keyPath: 'id' }); };
    r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); resolve(r.result); };
    r.onerror = () => resolve(null); r.onblocked = () => resolve(null);
  } catch { resolve(null); } // a private window: it is kept for as long as the page lives
}));
async function write(fn: (s: IDBObjectStore) => void): Promise<void> {
  const d = await open();
  try { if (d) fn(d.transaction(TABLE, 'readwrite').objectStore(TABLE)); } catch { /* full or closed */ }
}
async function read(): Promise<SentRow[]> {
  const d = await open();
  if (!d) return [];
  return new Promise(resolve => {
    try { const r = d.transaction(TABLE, 'readonly').objectStore(TABLE).getAll(); r.onsuccess = () => resolve((r.result as unknown[]).map(cleanRow).filter((x): x is SentRow => !!x)); r.onerror = () => resolve([]); } catch { resolve([]); }
  });
}

const str = (v: unknown): v is string => typeof v === 'string';
export function cleanRow(v: unknown): SentRow | undefined {
  const o = v as Partial<SentRow> | null;
  if (!o || typeof o !== 'object' || !str(o.id) || !str(o.host) || !str(o.sid) || !str(o.text) || !Number.isFinite(o.ts)) return undefined;
  const files = (Array.isArray(o.files) ? o.files : []).filter(a => a && Number.isInteger(a.n) && ['image', 'file', 'paste'].includes(a.kind) && str(a.name) && str(a.key));
  return { id: o.id, host: o.host, sid: o.sid, name: str(o.name) ? o.name : '', ts: o.ts!, text: o.text, files, state: (['sending', 'sent', 'unconfirmed', 'failed'] as const).includes(o.state!) ? o.state! : 'unconfirmed', ...(str(o.error) ? { error: o.error } : {}) };
}

/** Newest first, the new in place of the old under the same id, and no more than is kept. */
export function keep(a: readonly SentRow[], b: readonly SentRow[], now: number): SentRow[] {
  const by = new Map(a.map(x => [x.id, x]));
  for (const x of b) by.set(x.id, x);
  return [...by.values()].filter(x => now - x.ts < KEEP_MS).sort((x, y) => y.ts - x.ts || (x.id < y.id ? 1 : -1)).slice(0, KEEP);
}

let loaded: Promise<void> | undefined;
export const loadSent = (): Promise<void> => (loaded ??= read().then(old => {
  const all = keep(old, rows, Date.now()), here = new Set(all.map(x => x.id));
  // a page that went away while it was sending does not know how it ended
  show(all.map(x => (x.state === 'sending' && Date.now() - x.ts > 60_000 ? { ...x, state: 'unconfirmed' as const } : x)));
  const gone = old.filter(x => !here.has(x.id));
  if (gone.length) void write(s => { for (const x of gone) s.delete(x.id); });
}));

/* ---------------------------------------------------------------- writing */

const bare = (a: DraftAttachment): DraftAttachment => { const { progress: _p, thumb, ...rest } = a; return { ...rest, ...(thumb && !thumb.startsWith('blob:') ? { thumb } : {}) }; };
export function logSent(r: Omit<SentRow, 'state'>): void {
  const row: SentRow = { ...r, files: r.files.map(bare), state: 'sending' };
  show(keep(rows, [row], Date.now()));
  void write(s => s.put(row));
}
/** How it went. A late word does not undo an earlier one: what was recorded was sent. */
export function logState(id: string, state: SentState, error?: string): void {
  const r = rows.find(x => x.id === id);
  if (!r || r.state === state || (r.state === 'sent' && state !== 'failed')) return;
  const { error: _e, ...rest } = r, row: SentRow = { ...rest, state, ...(error ? { error } : {}) };
  show(rows.map(x => (x.id === id ? row : x)));
  void write(s => s.put(row));
}
export function dropSent(id: string): void {
  show(rows.filter(x => x.id !== id));
  void write(s => s.delete(id));
}

const sub = (f: () => void): (() => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const sentRows = (): readonly SentRow[] => rows;
export function useSent(): readonly SentRow[] {
  useEffect(() => { void loadSent(); }, []);
  return useSyncExternalStore(sub, sentRows);
}
/** Tests only. */
export function resetSent(): void { rows = []; loaded = undefined; }
