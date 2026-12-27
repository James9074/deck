// One file from a host. It is read again when the person comes back to it; what is on screen changes only if the file did.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FileContent } from '@shared/types.ts';
import { api, ApiError } from '../lib/api.ts';

export interface FileState { file: FileContent | null; loading: boolean; error?: string; gone: boolean; reload: () => void }

export function useFile(host: string, path: string | null, o: { watch?: boolean; active?: boolean } = {}): FileState {
  const { watch = false, active = true } = o, key = `${host}:${path ?? ''}`;
  const [s, set] = useState<{ key: string; file: FileContent | null; loading: boolean; error?: string; gone: boolean }>({ key, file: null, loading: true, gone: false });
  const ac = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    if (!path) return;
    ac.current?.abort();
    const c = new AbortController();
    ac.current = c;
    set(x => (x.key === key ? { ...x, loading: true } : { key, file: null, loading: true, gone: false }));
    api.read(host, path, c.signal).then(f => {
      if (c.signal.aborted) return;
      set(x => ({ key, loading: false, gone: false, file: x.key === key && x.file && same(x.file, f) ? x.file : f }));
    }, e => {
      if (c.signal.aborted) return;
      const gone = e instanceof ApiError && e.status === 404;
      set(x => ({ key, loading: false, gone, error: (e as Error).message, file: x.key === key ? x.file : null })); // the last thing read stays readable
    });
  }, [key]);
  useEffect(() => { load(); return () => ac.current?.abort(); }, [load]);

  // coming back: the window, or the pane
  const first = useRef(true);
  useEffect(() => { if (!watch) return; if (first.current) { first.current = false; return; } if (active) load(); }, [active, watch]);
  useEffect(() => {
    if (!watch) return;
    const back = () => { if (document.visibilityState === 'visible') load(); };
    addEventListener('focus', back); document.addEventListener('visibilitychange', back);
    return () => { removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); };
  }, [watch, load]);
  return s.key === key ? { file: s.file, loading: s.loading, error: s.error, gone: s.gone, reload: load } : { file: null, loading: true, gone: false, reload: load };
}
const same = (a: FileContent, b: FileContent): boolean => a.mtime === b.mtime && a.bytes === b.bytes && a.kind === b.kind && a.text === b.text && a.truncated === b.truncated;
