// What is attached to the message: a thumbnail or name each, in the order they were added. Clicking an image opens it; Shift+click, or
// clicking anything else, mentions it again at the caret.

import { memo, useLayoutEffect, useRef, useState } from 'react';
import { liveAttachments, tokenText } from '@shared/composer.ts';
import { openLightbox } from '../app/overlays.ts';
import type { DraftAttachment } from '../lib/drafts.ts';
import { Icon } from '../ui/Icon.tsx';
import { pathRef } from '../viewer/src.ts';
import { extension, lineCount, plain } from './model.ts';
import { mention, removeAttachment, retry, typeInstead } from './uploads.ts';

export const AttachmentStrip = memo(function AttachmentStrip({ host, sid, text, attachments }: { host: string; sid: string; text: string; attachments: readonly DraftAttachment[] }) {
  const live = liveAttachments(text, attachments) as DraftAttachment[];
  const ref = useRef<HTMLUListElement>(null), count = useRef(live.length);
  useLayoutEffect(() => { if (live.length > count.current && ref.current) ref.current.scrollLeft = ref.current.scrollWidth; count.current = live.length; }, [live.length]);
  if (!live.length) return null;
  const images = live.filter(a => a.kind === 'image' && a.status === 'ready' && a.path);
  const view = (a: DraftAttachment) => {
    const i = images.indexOf(a);
    return i < 0 ? undefined : () => openLightbox(host, images.map(x => ({ ...pathRef(host, x.path!, { mime: x.mime ?? 'image/png', bytes: x.bytes }), name: x.name, how: 'pasted' as const })), i);
  };
  return (
    <ul className="cs" ref={ref} aria-label="Attachments">
      {live.map(a => <Chip key={a.key} a={a} host={host} sid={sid} onView={view(a)} />)}
    </ul>
  );
});

const Chip = memo(function Chip({ a, host, sid, onView }: { a: DraftAttachment; host: string; sid: string; onView?: () => void }) {
  const name = plain(a.name), failed = a.status === 'error', hold = (e: { preventDefault(): void }) => e.preventDefault(); // keep the caret where it is
  const lines = lineCount(a.text ?? ''), label = a.kind === 'paste' ? `Pasted text, ${lines > 1 ? `${lines.toLocaleString('en-US')} lines` : `${(a.text ?? '').length.toLocaleString('en-US')} characters`}` : failed ? a.error ?? `Could not upload ${name}` : name;
  return (
    <li className={`ca is-${a.status}`}>
      <button type="button" className="ca-m" onMouseDown={hold} onClick={e => { if (onView && !e.shiftKey) onView(); else mention(host, sid, a); }} aria-label={onView ? `Open ${tokenText(a)}, ${name}` : `Mention ${tokenText(a)} again${a.kind === 'paste' ? '' : `, ${name}`}`} title={a.kind === 'paste' ? (a.text ?? '').slice(0, 400) : onView ? `${name}\nShift+click to mention it again` : name}>
        {a.kind === 'paste' ? <span className="ca-t x">txt</span> : <Tile a={a} />}
        {a.kind !== 'file' && <span className="num n">{a.n}</span>}
        <span className="ellipsis">{label}</span>
      </button>
      {failed && a.kind !== 'paste' && <button type="button" className="ca-b" onMouseDown={hold} onClick={() => retry(host, sid, a)}>Try again</button>}
      {a.kind === 'paste' && a.status === 'ready' && <button type="button" className="ca-b" onMouseDown={hold} onClick={() => typeInstead(host, sid, a)}>Type it instead</button>}
      <button type="button" className="ca-x" onMouseDown={hold} onClick={() => removeAttachment(host, sid, a)} aria-label={`Remove ${a.kind === 'paste' ? `pasted text ${a.n}` : name}`} title="Remove"><Icon name="x" size={13} /></button>
      {a.status === 'uploading' && <span className="ca-p" role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((a.progress ?? 0) * 100)}><i style={{ transform: `scaleX(${Math.max(0.04, a.progress ?? 0)})` }} /></span>}
    </li>
  );
});

function Tile({ a }: { a: DraftAttachment }) {
  const [bad, setBad] = useState<string | null>(null);
  if (a.status === 'error') return <span className="ca-t bad"><Icon name="warn" size={14} /></span>;
  if (a.thumb && bad !== a.thumb) return <span className="ca-t"><img src={a.thumb} alt="" draggable={false} onError={() => setBad(a.thumb!)} /></span>;
  return <span className="ca-t x">{extension(a.name)}</span>;
}
