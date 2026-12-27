// Whether a file that was sent is still there. It is on the machine the session runs on, and may be moved or deleted at any time.

import { useCallback, useEffect, useState } from 'react';
import { rawUrl } from '../lib/api.ts';

export interface Found { gone: boolean; bytes?: number }
const FRESH_MS = 60_000, known = new Map<string, { at: number; is: Found }>();

/** Asks for nothing but the headers. No answer, or trouble on the way, says nothing about the file. A proxy with nothing behind it says 404 too, in its own words. */
export async function look(host: string, path: string): Promise<Found | undefined> {
  try {
    const r = await fetch(rawUrl(host, path), { method: 'HEAD', cache: 'no-store' });
    if (!r.ok && (r.status >= 500 || !/json/.test(r.headers.get('content-type') ?? ''))) return undefined;
    if (!r.ok && r.status !== 404) return { gone: false }; // it is there, and not to be had
    const size = r.headers.get('content-length'), is: Found = r.ok ? { gone: false, ...(size !== null && Number.isFinite(Number(size)) ? { bytes: Number(size) } : {}) } : { gone: true };
    known.set(`${host}\n${path}`, { at: Date.now(), is });
    return is;
  } catch { return undefined; }
}

export function useFound(host: string, path: string | undefined, online: boolean): [Found | undefined, () => void] {
  const [is, set] = useState<Found | undefined>(() => (path === undefined ? undefined : known.get(`${host}\n${path}`)?.is));
  const again = useCallback(() => { if (path !== undefined) void look(host, path).then(f => { if (f) set(f); }); }, [host, path]);
  useEffect(() => { if (online && path !== undefined && Date.now() - (known.get(`${host}\n${path}`)?.at ?? 0) > FRESH_MS) again(); }, [online, host, path, again]);
  return [is, again];
}
