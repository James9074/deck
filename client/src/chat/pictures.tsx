// "Image #12" in what Claude says: a chip that opens that picture, when the session has it.

import { Fragment, useEffect, type ReactNode } from 'react';
import { create } from 'zustand';
import type { MediaRef } from '@shared/types.ts';
import { openLightbox } from '../app/overlays.ts';
import { api } from '../lib/api.ts';
import { when } from '../lib/format.ts';
import { useTranscript } from '../lib/transcript.ts';
import { useChat } from './ctx.ts';
import { claudeNumber, ownNumbers, pieces, renamed, sentPictures, type Sent } from './numbers.ts';
import './message.css';

/* Pictures of messages that are not loaded here: everything the session has, asked for once something names one of them. */
interface Far { at: number; by: ReadonlyMap<number, MediaRef> }
const useFar = create<{ of: Record<string, Far> }>(() => ({ of: {} }));
const asking = new Set<string>(), AGAIN_MS = 60_000;
function ask(host: string, sid: string): void {
  const key = `${host}/${sid}`;
  if (asking.has(key) || Date.now() - (useFar.getState().of[key]?.at ?? 0) < AGAIN_MS) return;
  asking.add(key);
  api.made(host, sid).then(f => new Map(f.media.flatMap(m => { const n = m.source.agentId ? undefined : claudeNumber(m); return n === undefined ? [] : [[n, m] as const]; })), () => new Map<number, MediaRef>())
    .then(by => { asking.delete(key); useFar.setState(s => ({ of: { ...s.of, [key]: { at: Date.now(), by } } })); });
}

function usePicture(host: string, sid: string, n: number): Sent | undefined {
  const t = useTranscript(host, { sid }), here = sentPictures(t.items).get(n), far = useFar(s => s.of[`${host}/${sid}`]?.by.get(n)), missing = !here && !far && !t.loading;
  useEffect(() => { if (missing && n > 0) ask(host, sid); }, [host, sid, n, missing]);
  return here ?? (far ? { media: far, list: [far], at: 0, ts: far.ts } : undefined);
}

export function ImageChip({ n, children }: { n: number; children: string }) {
  const { host, sid } = useChat(), p = usePicture(host, sid, n);
  if (!p) return <>{children}</>;
  const tip = `${p.own ? `Image ${p.own} of your message` : 'A picture you sent'}${p.ts ? ` at ${when(p.ts)}` : ''}. Claude counts through the whole session. Click to open it`;
  const open = () => openLightbox(host, renamed(p.list, ownNumbers('', p.list)), p.at);
  // not a <button>: those break lines as one box and drop out of copied text
  return <span className="cx-tok cx-img" role="button" tabIndex={0} title={tip} onClick={e => { e.stopPropagation(); if (!getSelection()?.toString()) open(); }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); open(); } }}>{children}</span>;
}

/** A run of plain words, with the pictures named in it as chips. */
export function withPictures(text: string): ReactNode {
  if (!text.includes('Image #')) return text;
  return pieces(text).map((p, i) => (p.n === undefined ? <Fragment key={i}>{p.text}</Fragment> : <ImageChip key={i} n={p.n}>{p.text}</ImageChip>));
}
