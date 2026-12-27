// What Claude wrote, as the chat draws it. Files named in it open one level deeper.

import { memo, useMemo } from 'react';
import { absolute, Markdown, MarkdownContext, type MarkdownPlace } from '../lib/markdown.tsx';
import { hostOf, sessionOf, useDeck } from '../lib/store.ts';
import { useNav } from './nav.ts';

export const Prose = memo(function Prose({ md, breaks = true, streaming, dir }: { md: string; breaks?: boolean; streaming?: boolean; /** Folder that relative paths start from. */ dir?: string }) {
  const nav = useNav(), { host, sid, deeper } = nav;
  const place = useMemo<MarkdownPlace>(() => ({
    openFile: path => { const d = useDeck.getState(); deeper({ k: 'file', path: absolute(path, dir ?? sessionOf(d, host, sid)?.cwd ?? '/', hostOf(d, host)?.info?.home) }); },
  }), [host, sid, deeper, dir]);
  return <MarkdownContext.Provider value={place}><Markdown md={md} breaks={breaks} streaming={streaming} /></MarkdownContext.Provider>;
});
