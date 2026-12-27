// Small hooks the terminals share.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { UploadResult } from '@shared/types.ts';
import { upload } from '../lib/api.ts';
import { reloadGuards } from '../lib/deck.ts';
import { useDeck } from '../lib/store.ts';

export { useCoarse, usePhone } from '../lib/viewport.ts';
/** Focusing a terminal on touch brings up the keyboard, so that waits for a tap. */
export const canAutoFocus = (): boolean => matchMedia('(pointer: fine)').matches;

/** The Ctrl key of the key row: pressed once, it applies to the next key and lets go. */
export function useStickyCtrl(): { ctrl: boolean; toggle: () => void; take: () => boolean } {
  const [ctrl, set] = useState(false);
  const now = useRef(false);
  const toggle = useCallback(() => { now.current = !now.current; set(now.current); }, []);
  const take = useCallback(() => { const v = now.current; now.current = false; set(false); return v; }, []);
  return { ctrl, toggle, take };
}

const LIMIT = 25 * 1024 * 1024;

/**
 * Files pasted or dropped on a terminal: uploaded to its host one after the other, then handed to `put` in the same order.
 * `put` returns false when the program could not be told about it.
 */
export function useFiles(host: string, put: (r: UploadResult) => boolean | Promise<boolean>): { busy: number; add: (files: File[]) => void } {
  const [busy, setBusy] = useState(0);
  const st = useRef({ n: 0, alive: true, chain: Promise.resolve(), put });
  st.current.put = put;
  useEffect(() => {
    const s = st.current, guard = () => s.n > 0;
    s.alive = true;
    reloadGuards.add(guard);
    return () => { s.alive = false; reloadGuards.delete(guard); };
  }, []);
  const add = useCallback((files: File[]) => {
    const s = st.current, { notify } = useDeck.getState();
    for (const f of files) {
      const name = f.name || 'image.png';
      if (f.size > LIMIT) { notify({ tone: 'bad', text: 'Too large. The limit is 25 MB' }); continue; }
      s.n++;
      setBusy(s.n);
      s.chain = s.chain.then(async () => {
        try {
          const r = await upload(host, f, name);
          if (s.alive && !(await s.put(r))) notify({ tone: 'bad', text: `${name} didn’t attach. Check the terminal` });
        } catch {
          if (s.alive) notify({ tone: 'bad', text: `Could not upload ${name}`, action: { label: 'Try again', run: () => add([f]) } });
        }
        s.n--;
        if (s.alive) setBusy(s.n);
      });
    }
  }, [host]);
  return { busy, add };
}
