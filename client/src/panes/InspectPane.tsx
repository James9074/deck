// An Inspector view as a pane of its own: the same views, with more room and a trail that lives in the pane.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { chatHandle, goToItem, goToPrompt } from '../chat/handles.ts';
import { PaneEnd } from '../app/PaneEnd.tsx';
import { PromptBar } from '../chat/Prompt.tsx';
import { useDrag } from '../lib/drag.ts';
import { decodeTarget, encodeTarget, type Target } from '../lib/inspect.ts';
import { Crumbs, Levels, moveRow, openPane, paneContent, Siblings, TAB_KEYS, tabTarget, useEvent, useTrail, type Ops } from '../inspector/Levels.tsx';
import { useSession } from '../inspector/data.ts';
import { fallbackTitle, type Nav } from '../inspector/nav.ts';
import { isTyping, paneKeys } from '../lib/keys.ts';
import { leavePane } from '../lib/nav.ts';
import { isPhone, useDeck } from '../lib/store.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import type { PaneProps } from './PaneView.tsx';

/* Trails outlive a remount, such as a pane moved to another host tab, and a reload. */
const KEY = 'deck.inspect.trails.v1';
const trails = new Map<string, Target[]>();
try {
  const o = JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
  for (const [k, v] of Object.entries(o)) if (Array.isArray(v)) { const t = v.map(x => (typeof x === 'string' ? decodeTarget(x) : null)); if (t.length && t.every(x => x !== null)) trails.set(k, t as Target[]); }
} catch { /* no storage here */ }
if (typeof addEventListener !== 'undefined') addEventListener('pagehide', () => { try { sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...trails].slice(-24).map(([k, v]) => [k, v.map(encodeTarget)])))); } catch { /* private window */ } });

export default function InspectPane({ host, sid, inspectRef, leafId, focused, closable }: PaneProps & { host: string; sid: string; inspectRef: string }) {
  const first = useMemo<Target>(() => decodeTarget(inspectRef) ?? { k: 'session' }, [inspectRef]);
  const id = `${leafId} ${sid} ${inspectRef}`, [trail, setTrail] = useState<Target[]>(() => trails.get(id) ?? [first]);
  useEffect(() => { trails.set(id, trail); }, [id, trail]);
  const box = useRef<HTMLDivElement>(null), state = useTrail(trail), s = useSession(host, sid);
  const hostName = useDeck(d => d.hosts.find(h => h.id === host)?.name ?? host), closeLeaf = useDeck(d => d.closeLeaf);
  const top = trail.at(-1)!, info = state.infos[state.keys.at(-1)!], title = info?.title || fallbackTitle(top);

  const deeper = useCallback((t: Target) => setTrail(x => [...x, t]), []);
  const replace = useCallback((t: Target) => setTrail(x => [...x.slice(0, -1), t]), []);
  const back = useCallback(() => setTrail(x => (x.length > 1 ? x.slice(0, -1) : x)), []);
  const to = useCallback((i: number) => setTrail(x => x.slice(0, i + 1)), []);
  const showChat = useEvent(() => useDeck.getState().open({ type: 'chat', host, sid }, 'beside')); // never in place of this pane
  const toChat = useEvent((at: Parameters<Nav['toChat']>[0]) => {
    if (typeof at === 'object') { if (chatHandle(host, sid)) goToItem(host, sid, at.item); return; }
    showChat();
    if (at === 'prompt') { goToPrompt(host, sid); return; }
    let tries = 0;
    const go = () => { const h = chatHandle(host, sid); if (h) h.focusComposer(); else if (tries++ < 40) setTimeout(go, 50); };
    go();
  });
  const ops = useMemo<Ops>(() => ({ deeper, replace, toChat }), [deeper, replace, toChat]);

  const onKey = useEvent((k: string): boolean => {
    switch (k) {
      case 'p': case 'n': { const t = k === 'p' ? info?.prev : info?.next; if (t) replace(t); return true; }
      case 'o': if (trail.length > 1) { openPane(paneContent(host, sid, top)); return true; } return false;
      case 'a': case 'c': case 'm': case 't': { const x = tabTarget(top, TAB_KEYS[k]!); if (x) replace(x); else deeper({ k: 'session', tab: TAB_KEYS[k] }); return true; }
      case 'y': toChat('prompt'); return true;
      case 'r': toChat('composer'); return true;
      case 'ArrowDown': case 'j': return moveRow(box.current, 1);
      case 'ArrowUp': case 'k': return moveRow(box.current, -1);
      default: return false;
    }
  });
  useEffect(() => { paneKeys.set(leafId, onKey); return () => { if (paneKeys.get(leafId) === onKey) paneKeys.delete(leafId); }; }, [leafId, onKey]);
  const esc = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || isTyping(e.target) || trail.length < 2) return;
    e.preventDefault();
    back();
  };
  const content = useMemo(() => ({ type: 'inspect' as const, host, sid, ref: inspectRef }), [host, sid, inspectRef]);
  const drag = useDrag({ kind: 'pane', content, from: leafId, label: title });

  return (
    <div className="ipane" data-inspector="pane" data-focus-target tabIndex={-1} ref={box} onKeyDown={esc} data-focused={focused || undefined}
      onFocus={e => { if (e.target === e.currentTarget) e.currentTarget.querySelector<HTMLElement>('[data-active] [data-scroll]')?.focus({ preventScroll: true }); }}>
      <header className="ph grab" {...drag}>
        <button type="button" className="ib backb" aria-label="Back to sessions" onClick={leavePane}><Icon name="back" size={18} /></button>
        <h2>{s && <StateIcon state={s.state} />}<span className="ellipsis">{title}</span></h2>
        <div className="sub"><span className="h">{hostName}</span><button type="button" className="i-linkish" onClick={showChat}>{s?.name ?? 'Session'}</button></div>
        <div className="pa">
          <Siblings info={info} go={replace} />
          <PaneEnd leafId={leafId} closable={closable} />
        </div>
      </header>
      {trail.length > 1 && (
        <div className="ipane-trail">
          <button type="button" className="insp-back" onClick={back} aria-label="Back"><Icon name="back" size={16} /><span>Back</span></button>
          <Crumbs trail={trail} state={state} host={host} sid={sid} to={to} home={() => setTrail([{ k: 'session' }])} />
          {!isPhone() && <button type="button" className="insp-pane" onClick={() => openPane(paneContent(host, sid, top))} title="Open as pane (o)" aria-label="Open as pane"><Icon name="split" size={15} /><span>Open as pane</span></button>}
        </div>
      )}
      <Levels trail={trail} state={state} host={host} sid={sid} leafId={leafId} ops={ops} />
      <PromptBar host={host} sid={sid} onAnswer={showChat} />
    </div>
  );
}
