// A menu, a sheet or a drawer closes on the phone's Back, and only that closes. It takes no place in the history: nobody goes Forward to a menu.

import { useEffect, useRef } from 'react';

interface Watcher { onclose: (() => void) | null; destroy(): void }
const Watch = (globalThis as { CloseWatcher?: new () => Watcher }).CloseWatcher;

export function onBack(close: () => void): () => void {
  if (!Watch) return () => {};
  let w: Watcher | null = null;
  try { w = new Watch(); } catch { return () => {}; }
  w.onclose = () => { w = null; close(); };
  return () => { const x = w; w = null; if (x) { x.onclose = null; x.destroy(); } };
}
export function useBack(on: boolean, close: () => void): void {
  const cb = useRef(close);
  cb.current = close;
  useEffect(() => (on ? onBack(() => cb.current()) : undefined), [on]);
}
