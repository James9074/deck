// What was sent, or tried. Choosing one puts it into the box as a draft; sending it is up to the person.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog, Segments } from '../dialogs/Dialog.tsx';
import { leave } from '../dialogs/leave.ts';
import { when } from '../lib/format.ts';
import { hostOf, sessionOf, useDeck } from '../lib/store.ts';
import { useSent } from '../lib/sent.ts';
import { useTranscript } from '../lib/transcript.ts';
import { fieldOf, focusComposer } from './edit.ts';
import { addNote } from './notes.ts';
import { draftFrom, pastOf, type Past } from './past.ts';
import { putMessage } from './uploads.ts';
import { keyOf } from '../lib/drafts.ts';

const STEP = 40;
const STATE: Partial<Record<Past['state'], string>> = { failed: 'Not sent', unconfirmed: 'Not confirmed', sending: 'On its way' };

export function HistoryDialog({ host, sid, onClose }: { host: string; sid: string; onClose: () => void }) {
  const rows = useSent(), t = useTranscript(host, { sid }), session = useDeck(s => sessionOf(s, host, sid)), hosts = useDeck(s => s.hosts.length);
  const [all, setAll] = useState('here'), [find, setFind] = useState(''), [most, setMost] = useState(STEP), [busy, setBusy] = useState('');
  const list = useMemo(() => pastOf(rows, t.items, { host, sid, all: all === 'all', find }), [rows, t.items, host, sid, all, find]), shown = list.slice(0, most), root = useRef<HTMLDivElement>(null);
  useEffect(() => { setMost(STEP); }, [all, find]);
  const firstKey = shown[0]?.key, began = useRef(false);
  useEffect(() => { if (began.current || !firstKey) return; began.current = true; const a = document.activeElement; if (!a || a === document.body || a.closest('.sent')) root.current?.querySelector<HTMLElement>('.hs-r')?.focus({ preventScroll: true }); }, [firstKey]);

  const pick = (p: Past) => {
    if (busy) return;
    setBusy(p.key);
    draftFrom(p, host).then(d => leave(() => { putMessage(host, sid, d.text, d.files); focusComposer(host, sid); const el = fieldOf(keyOf(host, sid))?.el; el?.setSelectionRange(el.value.length, el.value.length); }), e => { setBusy(''); addNote(keyOf(host, sid), `Could not bring it back. ${(e as Error).message}`); });
  };
  const keys = (e: KeyboardEvent) => {
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.metaKey || e.ctrlKey || e.altKey) return;
    const el = [...(root.current?.querySelectorAll<HTMLElement>('.hs-r') ?? [])], at = el.indexOf(document.activeElement as HTMLElement);
    if (!el.length || (at < 0 && (document.activeElement as HTMLElement | null)?.closest('.seg'))) return;
    e.preventDefault();
    const to = at < 0 ? 0 : at + (e.key === 'ArrowDown' ? 1 : -1);
    if (to < 0) { root.current?.querySelector<HTMLElement>('input')?.focus(); return; }
    el[Math.min(el.length - 1, to)]!.focus();
  };
  return (
    <Dialog label="Messages you sent" title="Messages you sent" className="sent" onClose={onClose} onKeyDown={keys}>
      <div className="mb" ref={root}>
        <div className="hs-top">
          <input type="search" className="txt" placeholder="Find" aria-label="Find a message" value={find} onChange={e => setFind(e.target.value)} autoComplete="off" spellCheck={false} />
          <Segments label="Which" value={all} options={[{ v: 'here', label: 'This session' }, { v: 'all', label: 'All' }]} onPick={setAll} />
        </div>
        <ul className="hs scroll" tabIndex={-1}>
          {shown.map(p => {
            const s = STATE[p.state], where = all === 'all' && (p.host !== host || p.sid !== sid), name = p.name || (p.host === host && p.sid === sid ? session?.name : undefined) || 'A session';
            return (
              <li key={p.key}>
                <button type="button" className="hs-r" disabled={!!busy} aria-busy={busy === p.key} onClick={() => pick(p)} title="Put it into the box">
                  <span className="hs-m num"><span>{when(p.ts)}</span>{where && <span className="ellipsis">{name}{hosts > 1 ? `, ${hostName(p.host)}` : ''}</span>}{s && <b className={p.state === 'failed' ? 'bad' : ''} title={p.error}>{s}</b>}</span>
                  {p.text.trim() && <span className="hs-t">{p.text.trim().slice(0, 600)}</span>}
                  {p.state !== 'sent' && p.error && <span className={`hs-e${p.state === 'failed' ? ' bad' : ''}`}>{p.error}</span>}
                  {p.thumbs.length > 0 && <span className="hs-p">{p.thumbs.slice(0, 6).map((x, i) => <img key={i} src={x.src} alt={x.name} loading="lazy" draggable={false} />)}{p.thumbs.length > 6 && <i className="num">{p.thumbs.length - 6} more</i>}</span>}
                </button>
              </li>
            );
          })}
          {!shown.length && <li className="hs-none" role="status">{t.loading ? 'Loading' : find ? 'Nothing found' : 'Nothing sent yet'}</li>}
          {list.length > most ? <li><button type="button" className="btn hs-more" onClick={() => setMost(most + STEP)}>Show more</button></li> : t.hasEarlier && <li><button type="button" className="btn hs-more" disabled={t.loading} onClick={() => void t.loadEarlier()}>{t.loading ? 'Loading' : 'Look further back'}</button></li>}
        </ul>
      </div>
    </Dialog>
  );
}
const hostName = (id: string): string => hostOf(useDeck.getState(), id)?.name ?? id;
