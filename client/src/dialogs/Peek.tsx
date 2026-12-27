// Beside the list, where there is room: what was said around the chosen place, the end of the chosen session, or the chosen picture. To look at
// only: Enter goes there. What is shown stays until the next is here.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MediaRef, SearchAround, SearchPart } from '@shared/types.ts';
import { markWords, unmark } from '../chat/marks.ts';
import { api } from '../lib/api.ts';
import { when } from '../lib/format.ts';
import { Markdown } from '../lib/markdown.tsx';
import { sessionOf, useDeck } from '../lib/store.ts';
import { thumbSrc } from '../viewer/src.ts';

export type PeekAt = { host: string; sid: string; id?: string /* none: its end */ } | { host: string; media: MediaRef };

const ROOM = '(min-width: 1000px) and (min-height: 480px)';
const watch = (cb: () => void): (() => void) => { const m = matchMedia(ROOM); m.addEventListener('change', cb); return () => m.removeEventListener('change', cb); };
export const usePeekRoom = (): boolean => useSyncExternalStore(watch, () => matchMedia(ROOM).matches, () => false);

const WAIT = 70, KEEP = 60;
export const BY: Record<SearchPart['by'], string> = { you: 'You', claude: 'Claude', step: 'Step' };
const keyOf = (a: PeekAt): string => ('media' in a ? `i ${a.host} ${a.media.id}` : `s ${a.host} ${a.sid} ${a.id ?? ''}`);

export function Peek({ at, terms }: { at: PeekAt | undefined; terms: readonly string[] }) {
  const have = useRef(new Map<string, SearchAround>()), miss = useRef(''), [, drawn] = useState(0), box = useRef<HTMLDivElement>(null);
  const key = at ? keyOf(at) : '', shown = useRef<{ at: PeekAt; key: string; r: SearchAround } | undefined>(undefined);
  useEffect(() => {
    miss.current = ''; // asked again when one comes back to it
    if (!at || 'media' in at || have.current.has(key)) return;
    const ac = new AbortController();
    const t = setTimeout(() => {
      api.searchAround(at.host, at.sid, at.id, ac.signal).then(r => r, () => null).then(r => {
        if (ac.signal.aborted) return;
        if (have.current.size > KEEP) have.current.clear();
        if (r) have.current.set(key, r); else miss.current = key;
        drawn(n => n + 1);
      });
    }, WAIT);
    return () => { clearTimeout(t); ac.abort(); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const r = have.current.get(key);
  if (at && !('media' in at) && r) shown.current = { at, key, r };
  else if (!at || 'media' in at || miss.current === key) shown.current = undefined;
  const now = shown.current;
  const on = now && 'sid' in now.at && now.at.id !== undefined;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !now) return;
    const row = on ? el.querySelector<HTMLElement>('.fpk-on') : null;
    el.scrollTop = row ? Math.max(0, row.offsetTop - Math.max(16, (el.clientHeight - row.offsetHeight) / 3)) : el.scrollHeight;
  }, [now?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const words = terms.join('\n');
  useEffect(() => { const row = on ? box.current?.querySelector<HTMLElement>('.fpk-on') : null; if (!row) { unmark(); return; }
    const range = markWords(row, terms), el = box.current!, b = el.getBoundingClientRect(), r = range?.getBoundingClientRect();
    if (r && (r.bottom > b.bottom - 20 || r.top < b.top)) el.scrollTop += r.top - b.top - b.height / 3; // far down in a long one
  }, [now?.key, words, on]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => unmark(), []);

  if (at && 'media' in at) return <aside className="fpk fpk-i" aria-hidden="true"><img src={thumbSrc(at.host, at.media, 960)} alt="" decoding="async" /></aside>;
  if (!now || 'media' in now.at) {
    const s = at && miss.current === key ? sessionOf(useDeck.getState(), at.host, at.sid) : undefined; // nothing was said, or its server can't look yet
    return <aside className="fpk" aria-hidden={!s}>{s && <div className="fpk-h"><b>{s.name}</b><small>{s.cwdDisplay}</small><span>{s.line}</span></div>}</aside>;
  }
  const x = sessionOf(useDeck.getState(), now.at.host, now.at.sid), place = x?.cwdDisplay;
  return (
    <aside className="fpk scroll" ref={box} aria-label="Preview">
      <div className="fpk-h"><b>{x?.name ?? now.r.name}</b>{place && <small>{place}</small>}</div>
      {now.r.parts.map((p, i) => (
        <div key={`${p.by}${p.id}`} className={`fpk-p${on && i === now.r.at ? ' fpk-on' : ''}`} inert>
          <div className="fpk-w"><span>{BY[p.by]}</span><span className="num">{when(p.ts)}</span></div>
          {p.by === 'claude' ? <Markdown md={p.text} className="say" /> : <p className={p.by === 'step' ? 'fpk-c' : 'fpk-u'}>{p.text}</p>}
        </div>
      ))}
    </aside>
  );
}
