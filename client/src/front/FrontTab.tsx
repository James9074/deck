// The way to the front page: first among the tabs, and on a phone in the header of what is open.

import { useEffect, useMemo, useState } from 'react';
import { useDeck } from '../lib/store.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { frontMark, toFront } from './front.ts';

function useMark(): ReturnType<typeof frontMark> {
  const hosts = useDeck(s => s.hosts), seen = useDeck(s => s.seen), opened = useDeck(s => s.opened), [now, set] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => set(Date.now()), 60_000); return () => clearInterval(t); }, []);
  return useMemo(() => frontMark({ hosts, seen, opened }, Math.max(now, Date.now())), [hosts, seen, opened, now]);
}
const says = (m: ReturnType<typeof frontMark>): string => `Front page${m.needs ? `, ${m.needs} ${m.needs === 1 ? 'needs' : 'need'} you` : m.fresh ? `, ${m.fresh} answered` : ''}`;

function Mark({ m }: { m: ReturnType<typeof frontMark> }) {
  return m.needs ? <span className="badge num">{m.needs}</span> : m.fresh ? <i className="fr-dot" aria-hidden="true" /> : m.working ? <StateIcon state="working" /> : null;
}

export function FrontTab() {
  const on = useDeck(s => s.tab === 'front'), m = useMark();
  return <button type="button" className="tab fr-tab" role="tab" aria-selected={on} aria-label={says(m)} title="Front page (q)" onClick={toFront}><Icon name="bolt" size={17} /><Mark m={m} /></button>;
}
export function FrontButton() {
  const m = useMark();
  return <button type="button" className="ib fr-in" aria-label={says(m)} onClick={toFront}><Icon name="bolt" size={18} /><Mark m={m} /></button>;
}
