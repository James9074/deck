// Where a view is, and how it moves. The floating Inspector and a promoted pane provide the same thing in different ways.

import { createContext, useContext, useEffect } from 'react';
import type { Target } from '../lib/inspect.ts';

export interface Nav {
  host: string; sid: string; leafId: string;
  active: boolean; // the level on screen; the ones under it keep their place, hidden
  parent?: Target; // the level this one was opened from
  deeper(t: Target): void; // one level more
  replace(t: Target): void; // same level, another thing or tab
  toChat(at: 'composer' | 'prompt' | { item: string }): void; // leave for the session's chat; an item scrolls it and stays
}
export const NavCtx = createContext<Nav | null>(null);
export function useNav(): Nav { const n = useContext(NavCtx); if (!n) throw new Error('useNav outside the Inspector'); return n; }

/** What a level tells the header: its crumb, and its neighbors. */
export interface LevelInfo { title?: string; prev?: Target; next?: Target }
export const LevelCtx = createContext<(i: LevelInfo) => void>(() => {});
export function useLevel(title: string | undefined, prev?: Target, next?: Target): void {
  const report = useContext(LevelCtx), key = JSON.stringify([title, prev, next]);
  useEffect(() => { report({ title, prev, next }); }, [report, key]);
}
/** The neighbors of an entry in a list, as targets. */
export function around<T>(xs: readonly T[], at: number, to: (x: T) => Target): [Target | undefined, Target | undefined] {
  return at < 0 ? [undefined, undefined] : [at > 0 ? to(xs[at - 1]!) : undefined, at < xs.length - 1 ? to(xs[at + 1]!) : undefined];
}

const NAMES: Record<Target['k'], string> = {
  session: 'Session', turn: 'Turn', steps: 'Steps', step: 'Step', command: 'Command', agent: 'Agent', agents: 'Agents', workflow: 'Workflow', changes: 'Changes', file: 'File', images: 'Images', files: 'Files', model: 'Model', prompt: 'Prompt',
};
export const fallbackTitle = (t: Target): string => (t.k === 'file' ? t.path.split('/').pop() || t.path : t.k === 'files' && t.path ? t.path.split('/').pop() || '/' : NAMES[t.k]);
