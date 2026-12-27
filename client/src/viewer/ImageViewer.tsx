// The image viewer: one image, what is known about it, and everything around it. The open image never changes by itself; only the
// list along the bottom grows.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AgentSummary, MadeFeed, MediaRef } from '@shared/types.ts';
import { addImage, addTarget, goPrompt, goShell, goTarget } from '../dialogs/go.ts';
import { useTrap } from '../dialogs/Dialog.tsx';
import { useChannel } from '../lib/deck.ts';
import { copyText } from '../lib/markdown.tsx';
import { bytes, full as fullTime, when } from '../lib/format.ts';
import { hostOf, isHere, sessionOf, useDeck } from '../lib/store.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { openMenuFor, type MenuItem } from '../ui/Menu.tsx';
import '../styles/viewer.css';
import { Filmstrip } from './Filmstrip.tsx';
import { downloadSrc, fullSrc } from './src.ts';
import { Stage, type Known } from './Stage.tsx';
import { FIT, compareWith, indexIn, isImage, keyOf, neighbour, scopesOf, sharedBox, unique, versionsOf, whoText, type ScopeKey, type Size, type View } from './view.ts';

const NO_AGENTS: AgentSummary[] = [];

export function ImageViewer({ host, items, index, onClose }: { host: string; items: MediaRef[]; index: number; onClose: () => void }) {
  const list = useMemo(() => unique(items.filter(isImage)), [items]);
  const first = items[index] && isImage(items[index]!) ? items[index]! : list[0];
  if (!first) return <EmptyViewer onClose={onClose} />;
  return <Viewer key={`${host} ${keyOf(first)}`} host={host} list={list} first={first} onClose={onClose} />;
}

function EmptyViewer({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null), trap = useTrap(ref);
  return (
    <div className="vw" role="dialog" aria-modal="true" aria-label="Images" tabIndex={-1} ref={ref} onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } else trap(e); }}>
      <header className="vw-top"><button className="vw-ib" aria-label="Close" onClick={onClose}><Icon name="x" size={18} /></button></header>
      <div className="vw-bad"><p>No images yet</p></div>
    </div>
  );
}

function useNarrow(): boolean {
  const [n, set] = useState(() => matchMedia('(max-width: 719px)').matches);
  useEffect(() => { const m = matchMedia('(max-width: 719px)'), f = () => set(m.matches); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, []);
  return n;
}

function Viewer({ host, list, first, onClose }: { host: string; list: MediaRef[]; first: MediaRef; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const trap = useTrap(ref);
  const narrow = useNarrow();
  const [open, setOpen] = useState(first);
  const [scopeKey, setScope] = useState<ScopeKey | null>(null);
  const [other, setOther] = useState<MediaRef | null>(null); // compare is on while this is set
  const [flip, setFlip] = useState(false);
  const [view, setView] = useState<View>(FIT);
  const [scale, setScale] = useState(1);
  const [known, setKnown] = useState<ReadonlyMap<string, Known>>(new Map());
  const [said, setSaid] = useState('');

  /* what the session has made so far */
  const sid = open.source.sid || undefined;
  const [made, setMade] = useState<MadeFeed | null>(null);
  const [agents, setAgents] = useState<{ sid: string; list: AgentSummary[] } | null>(null);
  useChannel(sid ? host : undefined, sid ? { c: 'made', sid } : null, m => { if (m.t === 'made') setMade(m.feed); });
  useChannel(sid ? host : undefined, sid ? { c: 'agents', sid } : null, m => { if (m.t === 'agents') setAgents({ sid: m.feed.sid, list: m.feed.agents }); });
  const media = useMemo(() => (made && made.sid === sid ? made.media.filter(isImage) : list.filter(m => m.source.sid === open.source.sid)), [made, sid, list]);
  const team = agents && agents.sid === sid ? agents.list : NO_AGENTS;

  const scopes = useMemo(() => scopesOf(open, media, team), [open, media, team]);
  const scope = scopes.find(s => s.key === scopeKey);
  const strip = scope?.items ?? list;
  const at = useMemo(() => indexIn(strip, open), [strip, open]);
  const otherAt = useMemo(() => (other ? strip.findIndex(m => keyOf(m) === keyOf(other)) : -1), [strip, other]);
  const versions = useMemo(() => versionsOf(open, [...media, ...list]), [open, media, list]);
  const vi = versions.findIndex(m => keyOf(m) === keyOf(open));
  const newer = versions.length - 1 - vi;
  const now = media.find(m => keyOf(m) === keyOf(open)) ?? open; // the same image, with what is known about its file now

  /* who and where */
  const session = useDeck(s => (sid ? sessionOf(s, host, sid) : undefined));
  const h = useDeck(s => hostOf(s, host));
  const online = !!h && isHere(h);
  const who = (m: MediaRef) => { const a = m.source.agentId ? team.find(x => x.id === m.source.agentId) : undefined; return whoText(m, a?.label ?? session?.name ?? 'Claude'); };

  /* sizes */
  const sizeOf = (m: MediaRef): Size | undefined => known.get(keyOf(m)) ?? (m.w && m.h ? { w: m.w, h: m.h } : undefined);
  const onKnown = useCallback((m: MediaRef, k: Known) => setKnown(old => { const was = old.get(keyOf(m)); return was && was.w === k.w && was.h === k.h && was.pixel === k.pixel ? old : new Map(old).set(keyOf(m), k); }), []);
  const size = sizeOf(open), otherSize = other ? sizeOf(other) : undefined;
  const pixel = !!known.get(keyOf(open))?.pixel;
  const pair = other && size && otherSize ? sharedBox(size, otherSize) : null;

  /* moves */
  const go = useCallback((m: MediaRef) => {
    if (keyOf(open) === keyOf(m)) return;
    if (!(open.w && open.w === m.w && open.h === m.h)) setView(FIT); // versions of one picture keep the zoom
    setOpen(m); setFlip(false); setSaid('');
  }, [open]);
  const pick = useCallback((m: MediaRef) => { if (other) { if (keyOf(m) !== keyOf(open)) setOther(m); } else go(m); }, [other, open, go]);
  const before = other ? undefined : neighbour(open, strip, scopes, -1), after = other ? undefined : neighbour(open, strip, scopes, 1);
  const stepBy = (n: 1 | -1) => {
    if (!other) { const to = n > 0 ? after : before; if (to) { if (to.scope) setScope(to.scope); go(to.media); } return; }
    const from = otherAt >= 0 ? otherAt : indexIn(strip, other);
    let i = from < 0 ? (n > 0 ? 0 : strip.length - 1) : from + n;
    if (strip[i] && keyOf(strip[i]!) === keyOf(open)) i += n;
    const m = strip[i];
    if (m) pick(m);
  };
  const versionBy = (n: number) => { const m = versions[vi + n]; if (!m) return; if (other && keyOf(other) === keyOf(m)) setOther(open); go(m); };
  const rival = useMemo(() => compareWith(open, versions, strip), [open, versions, strip]);
  const compare = () => { setFlip(false); if (other) setOther(null); else if (rival) setOther(rival); };
  const canStep = !!sid && !!open.itemId;
  const showStep = () => { if (canStep) goTarget(host, sid!, { k: 'step', id: open.itemId!, ...(open.source.agentId ? { agentId: open.source.agentId } : {}) }); };
  const to = addTarget(host, open);
  const add = () => { if (to && online) void addImage(to, open, newer > 0).then(() => setSaid(`Added to ${to.name}`), () => setSaid('Couldn’t add this image')); };
  const actual = () => setView(v => ({ ...v, mode: 'free', scale: 1 }));
  const zoom = (k: number) => setView(v => ({ ...v, mode: 'free', scale: Math.max(0.02, Math.min(64, pixel ? nextWhole(scale, k) : scale * k)) }));
  const copy = async () => { setSaid((await copyImage(fullSrc(host, open))) ? 'Copied' : 'Couldn’t copy this image'); };
  const folder = open.path?.replace(/\/[^/]*$/, '') || undefined;

  useEffect(() => { if (!said) return; const t = setTimeout(() => setSaid(''), 2600); return () => clearTimeout(t); }, [said]);
  // neighbours load quietly, so stepping is immediate
  useEffect(() => {
    const t = setTimeout(() => { for (const m of [after?.media, before?.media]) if (m) { const i = new Image(); i.decoding = 'async'; i.src = fullSrc(host, m); } }, 250);
    return () => clearTimeout(t);
  }, [host, keyOf(open), after && keyOf(after.media), before && keyOf(before.media)]);

  const keys = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const on = (fn: () => void) => { e.preventDefault(); fn(); };
    const t = e.target as HTMLElement;
    switch (e.key) {
      case 'Escape': return on(() => { if (other) setOther(null); else onClose(); });
      case 'ArrowLeft': return on(() => { if (e.shiftKey) pan(60, 0); else stepBy(-1); });
      case 'ArrowRight': return on(() => { if (e.shiftKey) pan(-60, 0); else stepBy(1); });
      case 'ArrowUp': return on(() => { if (e.shiftKey) pan(0, 60); else versionBy(1); });
      case 'ArrowDown': return on(() => { if (e.shiftKey) pan(0, -60); else versionBy(-1); });
      case 'Home': return on(() => { const m = strip[0]; if (m) pick(m); });
      case 'End': return on(() => { const m = strip.at(-1); if (m) pick(m); });
      case '0': return on(() => setView(FIT));
      case '1': return on(actual);
      case '-': return on(() => zoom(1 / 1.4));
      case '=': return on(() => zoom(1.4));
      case 'c': return on(compare);
      case '+': return on(add);
      case ' ': if (other && narrow && !t.closest('button, a')) on(() => setFlip(f => !f)); return;
      case 'Enter': if (!t.closest('button, a')) on(showStep); return;
      default: trap(e);
    }
  };
  const pan = (dx: number, dy: number) => { if (size) setView(v => ({ ...v, mode: 'free', scale: v.mode === 'fit' ? scale : v.scale, cx: v.cx - dx / (size.w * scale), cy: v.cy - dy / (size.h * scale) })); };

  const stage = (m: MediaRef, o?: { hold?: boolean; shared?: boolean }) => (
    <Stage host={host} media={m} known={known.get(keyOf(m))} box={o?.shared ? pair?.box : undefined} pixel={pixel} view={view} onView={setView} onKnown={onKnown} pad={narrow || pixel ? 0 : 12} offline={!online} hostName={h?.name ?? host}
      onSwipe={narrow && !other ? d => stepBy(d > 0 ? 1 : -1) : undefined} onHold={o?.hold ? setFlip : undefined} onOutside={other ? undefined : onClose} onScale={m === open ? setScale : undefined} />
  );

  const more: MenuItem[] = [
    ...(narrow ? [{ label: 'Fit', checked: view.mode === 'fit', run: () => setView(FIT) }, { label: 'Actual size', run: actual }] : []),
    { label: 'Copy image', run: () => void copy() },
    ...(narrow ? [{ label: 'Download', run: () => download(downloadSrc(host, open), open.name) }] : []),
    ...(open.path ? [{ label: 'Copy path', run: () => void copyText(open.path!).then(ok => setSaid(ok ? 'Copied' : 'Couldn’t copy the path')) }] : []),
    ...(folder ? [{ label: 'Shell in folder', disabled: !online, run: () => goShell(host, folder) }] : []),
  ];

  const count = at >= 0 ? `${at + 1} of ${strip.length}` : `${strip.length}`;
  const dims = size ? `${size.w} × ${size.h}` : '';
  const shownOther = other && narrow ? flip : false;
  const waiting = session?.state === 'needs';

  return (
    <div className={`vw${other ? ' cmp' : ''}`} role="dialog" aria-modal="true" aria-label={`Image ${open.name}`} tabIndex={-1} ref={ref} onKeyDown={keys}>
      <header className="vw-top">
        <button className="vw-ib" aria-label="Close" title="Close (Esc)" onClick={onClose}><Icon name="x" size={18} /></button>
        <h2 className="ellipsis" title={open.path}>{open.name}</h2>
        <span className="vw-n num" aria-live="polite">{count}</span>
        <span className="vw-sp" />
        {!narrow && (
          <div className="vw-zoom" role="group" aria-label="Zoom">
            <button className="vw-ib" aria-label="Zoom out" title="Zoom out (-)" onClick={() => zoom(1 / 1.4)}>−</button>
            <span className="num vw-pct">{Math.round(scale * 100)}%</span>
            <button className="vw-ib" aria-label="Zoom in" title="Zoom in (=)" onClick={() => zoom(1.4)}>+</button>
            <button className="vw-btn" aria-pressed={view.mode === 'fit'} title="Fit (0)" onClick={() => setView(FIT)}>Fit</button>
            <button className="vw-btn" aria-pressed={view.mode === 'free' && Math.abs(scale - 1) < 0.005} title="Actual size (1)" onClick={actual}>Actual size</button>
          </div>
        )}
      </header>

      <div className="vw-mid">
        {other && !narrow ? (
          <>
            <figure className="vw-side">{stage(other, { shared: true })}<figcaption className="num">{sideText(other, versions)}</figcaption></figure>
            <figure className="vw-side">{stage(open, { shared: true })}<figcaption className="num"><b>{sideText(open, versions)}</b></figcaption></figure>
          </>
        ) : stage(shownOther && other ? other : open, { hold: !!other, shared: !!other })}
        {!narrow && (before || after) && (
          <>
            <button className="vw-nav l" aria-label="Previous" title="Previous (←)" disabled={!before} onClick={() => stepBy(-1)}><Icon name="back" size={20} /></button>
            <button className="vw-nav r" aria-label="Next" title="Next (→)" disabled={!after} onClick={() => stepBy(1)}><Icon name="chev" size={20} /></button>
          </>
        )}
        {other && narrow && <span className="vw-hint" aria-live="polite">{shownOther ? sideText(other, versions) : `Hold to see ${sideText(other, versions)}`}</span>}
      </div>

      <footer className="vw-bot">
        <div className="vw-info">
          <div className="vw-who">
            <b className="ellipsis">{who(open)}</b>
            <span className="vw-facts num"><span title={open.ts ? fullTime(open.ts) : undefined}>{[open.ts ? when(open.ts) : '', dims, open.bytes ? bytes(open.bytes) : ''].filter(Boolean).join(', ')}</span></span>
            {versions.length > 1 && (
              <span className="vw-ver">
                <button className="vw-ib sm" aria-label="Older version" title="Older version (↓)" disabled={vi <= 0} onClick={() => versionBy(-1)}><Icon name="back" size={14} /></button>
                <span className="num">Version {vi + 1} of {versions.length}</span>
                <button className="vw-ib sm" aria-label="Newer version" title="Newer version (↑)" disabled={newer <= 0} onClick={() => versionBy(1)}><Icon name="chev" size={14} /></button>
                {newer > 0 && <button className="vw-btn sm" onClick={() => versionBy(newer)}>{newer} newer</button>}
              </span>
            )}
          </div>
          {now.exists === false && <p className="vw-note">Deleted. Showing the copy from {when(open.ts)}</p>}
        </div>
        <div className="vw-acts">
          <button className="vw-btn" aria-pressed={!!other} disabled={!rival && !other} onClick={compare} title="Compare (c)">Compare</button>
          <button className="vw-btn" disabled={!canStep} onClick={showStep} title="Show step (Enter)">Show step</button>
          <button className="vw-btn" disabled={!to || !online} onClick={add} title={to ? `Add to ${to.name} (+)` : undefined}>Add to message</button>
          {!narrow && <a className="vw-btn" href={downloadSrc(host, open)} download={open.name}>Download</a>}
          <button className="vw-ib" aria-label="More" title="More" aria-haspopup="menu" onClick={e => openMenuFor(e.currentTarget, more)}><Icon name="more" /></button>
        </div>
        {(scopes.length > 1 || (scopes[0] && scopes[0].items.length !== list.length)) && (
          <div className="vw-scopes" role="group" aria-label="Show images from">
            {scopes.map(s => <button key={s.key} className="vw-btn sm" aria-pressed={scopeKey === s.key} onClick={() => setScope(scopeKey === s.key ? null : s.key)}>{s.label} <span className="num">{s.items.length}</span></button>)}
          </div>
        )}
        {strip.length > 1 && <Filmstrip host={host} items={strip} at={at} other={otherAt} onPick={pick} />}
        {waiting && <div className="vw-prompt"><StateIcon state="needs" /><span className="ellipsis">{session.name}</span><span className="vw-wait">Waiting for you</span><button className="vw-btn" onClick={() => goPrompt(host, sid!)}>Answer</button></div>}
      </footer>
      <div className={`vw-said${said ? ' on' : ''}`} role="status">{said}</div>
    </div>
  );
}

const sideText = (m: MediaRef, versions: readonly MediaRef[]): string => { const i = versions.findIndex(v => keyOf(v) === keyOf(m)); return i >= 0 && versions.length > 1 ? `Version ${i + 1} of ${versions.length}` : m.name; };
/** Whole steps for pixel art: 1, 2, 3, and back. */
const nextWhole = (scale: number, k: number): number => (scale < 1 ? (k > 1 ? Math.min(1, scale * k) : scale * k) : k > 1 ? Math.max(Math.floor(scale) + 1, Math.round(scale * k)) : scale <= 1 ? scale * k : Math.max(1, Math.min(Math.ceil(scale) - 1, Math.round(scale * k))));

function download(href: string, name: string): void { const a = document.createElement('a'); a.href = href; a.download = name; document.body.append(a); a.click(); a.remove(); }

async function copyImage(src: string): Promise<boolean> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return false;
  // Safari wants the promise inside the item; the pixels are drawn again because only PNG can be copied everywhere
  const png = (async () => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth || 300; c.height = img.naturalHeight || 150;
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    return await new Promise<Blob>((ok, no) => c.toBlob(b => (b ? ok(b) : no(new Error('empty'))), 'image/png'));
  })();
  try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); return true; } catch { return false; }
}
