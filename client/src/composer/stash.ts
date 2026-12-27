// Bytes that are not on the host yet, kept in this browser so a reload in the middle of an upload loses nothing.
// Best effort: in a private window nothing is kept and the upload says it failed.

const DB = 'deck-stash', TABLE = 'bytes', MAX_AGE = 3 * 86_400_000;
interface Row { blob: Blob; name: string; at: number }

let db: Promise<IDBDatabase | null> | undefined;
function open(): Promise<IDBDatabase | null> {
  return (db ??= new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => { r.result.createObjectStore(TABLE); };
      r.onsuccess = () => { const d = r.result; d.onversionchange = () => d.close(); resolve(d); sweep(d); };
      r.onerror = () => resolve(null);
      r.onblocked = () => resolve(null);
    } catch { resolve(null); }
  }));
}
function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return open().then(d => new Promise<T | undefined>(resolve => {
    if (!d) return resolve(undefined);
    try {
      const r = fn(d.transaction(TABLE, mode).objectStore(TABLE));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(undefined);
    } catch { resolve(undefined); }
  }));
}
function sweep(d: IDBDatabase): void {
  try {
    const s = d.transaction(TABLE, 'readwrite').objectStore(TABLE), c = s.openCursor();
    c.onsuccess = () => { const at = c.result; if (!at) return; if (!((at.value as Row).at > Date.now() - MAX_AGE)) at.delete(); at.continue(); };
  } catch { /* nothing to sweep */ }
}

export const stash = {
  put: (key: string, blob: Blob, name: string): Promise<unknown> => run('readwrite', s => s.put({ blob, name, at: Date.now() } satisfies Row, key)),
  get: async (key: string): Promise<File | null> => {
    const r = (await run('readonly', s => s.get(key))) as Row | undefined;
    return r?.blob ? new File([r.blob], r.name, { type: r.blob.type }) : null;
  },
  drop: (key: string): Promise<unknown> => run('readwrite', s => s.delete(key)),
};
