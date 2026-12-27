// A part of the page that cannot be shown says so in its own place, and is tried again by itself. It never takes the rest with it.
//
// Parts that come later have a trap: an import that failed once fails for as long as the page lives, because the browser remembers that it
// did. So the file is fetched first, which may fail as often as it likes, and imported when it is in the browser's cache.

import { Component, useEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from 'react';
import { api } from '../lib/api.ts';
import { leavePane } from '../lib/nav.ts';
import { isPhone, useDeck } from '../lib/store.ts';
import { openRemove } from '../app/overlays.ts';
import { openMenuFor } from './Menu.tsx';

/* ------------------------------------------------------- the page's own files */

const NAMED = /["'`](?:\.\/|\/?assets\/)([\w.-]+\.(?:js|css))["'`]/g, NEEDED = /(?:\bfrom|\bimport)\s*["'`]\.\/([\w.-]+\.js)["'`]/g;
/** Every file of the page that this one names, and the ones it cannot run without. */
export const named = (text: string): string[] => [...new Set([...text.matchAll(NAMED)].map(m => m[1]!))];
export const needed = (text: string): string[] => [...new Set([...text.matchAll(NEEDED)].map(m => m[1]!))];
/** The file behind `() => import('./Thing.tsx')`, as it is in a build. None while developing. */
export const chunkOf = (load: () => unknown): string | undefined => /\bimport\(\s*["'`]\.\/([\w.-]+\.js)["'`]\s*\)/.exec(String(load))?.[1];

class NotHere extends Error { gone: boolean; constructor(gone: boolean) { super('not here'); this.gone = gone; } }
const had = new Set<string>();
/** Into the browser's cache, where an import finds it. */
async function pull(name: string): Promise<string> {
  const r = await fetch(`/assets/${name}`, { credentials: 'same-origin' }).catch(() => { throw new NotHere(false); });
  if (!r.ok) throw new NotHere(r.status === 404 && await fetch('/healthz', { cache: 'no-store' }).then(h => h.ok, () => false)); // a proxy says 404 too while there is nothing behind it
  const text = await r.text().catch(() => { throw new NotHere(false); });
  had.add(name);
  return text;
}
/** Everything that may be asked for later, so that a restart finds it here already. */
async function pullAll(): Promise<void> {
  const todo = [...document.querySelectorAll<HTMLScriptElement>('script[type=module][src*="/assets/"]')].map(s => new URL(s.src).pathname.slice('/assets/'.length)), seen = new Set(todo);
  for (let name = todo.shift(); name !== undefined; name = todo.shift()) {
    for (const x of named(await pull(name))) if (!seen.has(x)) { seen.add(x); todo.push(x); }
  }
}
/** Quietly, once the deck is up; again after a while when something was not there. */
export function warmUp(firstMs = 4000, againMs = 20_000): () => void {
  let on = true, timer = setTimeout(go, firstMs);
  function go(): void { pullAll().catch(e => { if (on && !(e as NotHere).gone) timer = setTimeout(go, againMs); }); } // gone: this page is an old one
  return () => { on = false; clearTimeout(timer); };
}

/* ------------------------------------------------------------ what comes later */

type Why = 'slow' | 'away' | 'gone' | 'lost' | 'broken';
const LOST = /dynamically imported module|module script failed|preload CSS/i;

/** The build asks for a style sheet once and never again, also for one that did not come. */
async function restyle(): Promise<void> {
  for (const old of document.querySelectorAll<HTMLLinkElement>('link[rel=stylesheet]')) {
    if (old.sheet) continue;
    await new Promise<void>((done, fail) => {
      const el = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: old.href, onload: () => { old.remove(); done(); }, onerror: () => { el.remove(); fail(new NotHere(false)); } });
      document.head.append(el);
    });
  }
}

const SLOW_MS = 4000;
export interface Loader<M> { readonly got: M | undefined; get(): Promise<Why | null> }
/** Never rejects, and can be asked again for as long as it takes. */
export function loader<M>(load: () => Promise<M>, again: (url: string) => Promise<M> = url => import(/* @vite-ignore */ url) as Promise<M>): Loader<M> {
  const chunk = chunkOf(load);
  let got: M | undefined, busy: Promise<Why | null> | undefined, spoiled = 0;
  async function attempt(): Promise<Why | null> {
    try {
      if (chunk) for (const x of needed(had.has(chunk) ? '' : await pull(chunk))) if (!had.has(x)) await pull(x);
      if (spoiled) await restyle();
      const m = chunk && spoiled ? await again(`/assets/${chunk}?r=${spoiled}`) : await load(); // under another address it is asked for anew
      if (!m) throw new Error('nothing came');
      got = m;
      return null;
    } catch (e) {
      if (e instanceof NotHere) return e.gone ? 'gone' : 'away';
      spoiled++;
      had.clear(); // what is in the cache is not to be relied on after all
      if (LOST.test((e as Error).message)) return 'away';
      console.error(e);
      return 'broken';
    }
  }
  return { get got() { return got; }, get: () => busy ??= attempt().finally(() => { busy = undefined; }) };
}

type Place = 'pane' | 'over' | 'quiet' | 'top' | 'side' | 'panes' | 'page';

/** A component that is loaded when it is first drawn. While it cannot be, its place says so, and it comes by itself as soon as it can. */
export function part<M, P extends object>(load: () => Promise<M>, pick: (m: M) => ComponentType<P>, o: { place?: Place; wait?: ReactNode; onClose?: () => void } = {}): ComponentType<P> {
  const l = loader(load);
  return function Part(p: P) {
    const [why, set] = useState<Why | null>(null), [, drawn] = useState(0), ask = useRef(() => {});
    useEffect(() => {
      if (l.got) return;
      let on = true, wait = 1000, timer: ReturnType<typeof setTimeout> | undefined;
      const go = ask.current = (): void => {
        clearTimeout(timer);
        void l.get().then(w => {
          if (!on) return;
          set(w); drawn(n => n + 1);
          if (w === 'away') { timer = setTimeout(go, wait); wait = Math.min(5000, wait * 2); }
        });
      };
      const soon = (): void => { if (!l.got) go(); };
      const open = (s: ReturnType<typeof useDeck.getState>): string => s.hosts.map(h => (h.link.state === 'open' ? h.id : '')).join();
      const off = useDeck.subscribe((s, was) => { if (s.hosts !== was.hosts && open(s) !== open(was)) soon(); });
      addEventListener('online', soon);
      go();
      const slow = setTimeout(() => { if (!l.got) set(w => w ?? 'slow'); }, SLOW_MS);
      return () => { on = false; clearTimeout(timer); clearTimeout(slow); off(); removeEventListener('online', soon); };
    }, []);
    if (l.got) { const C = pick(l.got); return <C {...p} />; }
    if (!why) return o.wait ?? null;
    return <Instead place={o.place ?? 'pane'} why={why} onClose={o.onClose} again={() => ask.current()} />;
  };
}

/* ------------------------------------------------------------- what breaks */

const AGAIN_MS = [2000, 5000, 12_000, 30_000]; // and then when someone asks for it

interface BoundaryProps { place?: Place; of?: unknown /* when this changes, it is another thing */; onClose?: () => void; children: ReactNode }
export class Boundary extends Component<BoundaryProps, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };
  private times = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private calm?: ReturnType<typeof setTimeout>;
  static getDerivedStateFromError(e: unknown): { error: Error } { return { error: e instanceof Error ? e : new Error(String(e)) }; }
  override componentDidCatch(): void { // React has told the console
    clearTimeout(this.timer); clearTimeout(this.calm); this.calm = undefined;
    const ms = AGAIN_MS[this.times++];
    if (ms !== undefined) this.timer = setTimeout(this.again, ms);
  }
  override componentDidUpdate(was: BoundaryProps): void {
    if (this.state.error && was.of !== this.props.of) { this.times = 0; this.again(); return; }
    if (!this.state.error && this.times && !this.calm) this.calm = setTimeout(() => { this.times = 0; this.calm = undefined; }, 60_000);
  }
  override componentWillUnmount(): void { clearTimeout(this.timer); clearTimeout(this.calm); }
  private again = (): void => { clearTimeout(this.timer); this.setState({ error: null }); };
  override render(): ReactNode {
    const { error } = this.state, { place = 'pane', onClose, children } = this.props;
    if (!error) return children;
    return <Instead place={place} why={LOST.test(error.message) ? 'lost' : 'broken'} again={this.again} onClose={onClose} />;
  }
}

/* ------------------------------------------------------------ what it says */

const u = (px: number): string => `calc(${px}px * var(--u))`;
const row: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: u(8), justifyContent: 'center' };
const card: CSSProperties = { background: 'var(--raise)', color: 'var(--soft)', borderRadius: 'var(--r-l)', boxShadow: 'var(--shadow-lg)', border: '1px solid var(--line)', padding: u(20), maxWidth: `min(${u(420)}, 100%)`, display: 'grid', gap: u(14), justifyItems: 'center', textAlign: 'center' };

function Instead({ place, why, again, onClose }: { place: Place; why: Why; again: () => void; onClose?: () => void }) {
  const hub = useDeck(s => s.hub), whole = place === 'page';
  useEffect(() => {
    if (place !== 'over' || !onClose) return;
    const key = (e: KeyboardEvent): void => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, [place, onClose]);
  if (place === 'quiet') return null;
  const text = why === 'away' ? `The ${hub ? 'hub' : 'deck'} does not answer right now. This part comes as soon as it does.`
    : why === 'slow' ? 'This part is still on its way.'
    : why === 'gone' ? 'The deck was updated. Refresh to open this part.'
    : why === 'lost' ? 'This part did not load. Refresh to load it.'
    : whole ? 'The deck could not be shown.' : 'This part could not be shown.';
  const body = (
    <>
      <p style={{ margin: 0 }}>{text}</p>
      <div style={row}>
        {(why === 'away' || why === 'broken') && <button className="btn" onClick={again}>Try again</button>}
        {(why === 'gone' || why === 'lost' || why === 'broken') && place !== 'top' && <button className="btn" onClick={() => location.reload()}>Refresh</button>}
        {place === 'top' && hub && <button className="btn" onClick={e => openMenuFor(e.currentTarget, useDeck.getState().hosts.map(h => ({ label: `Remove ${h.name} from the hub`, danger: true, run: () => openRemove(h.id) })))}>Servers</button>}
        {onClose && <button className="btn" onClick={onClose}>Close</button>}
        {place === 'pane' && isPhone() && <button className="btn" onClick={leavePane}>Back</button>}
      </div>
      {(whole || place === 'panes') && why === 'broken' && hub && <Servers />}
    </>
  );
  if (place === 'over') {
    return <div role="dialog" aria-modal="true" aria-label={text} style={{ position: 'fixed', inset: 0, zIndex: 60, display: 'grid', placeItems: 'center', padding: 16, background: 'var(--scrim)' }} onClick={e => { if (e.target === e.currentTarget) onClose?.(); }}><div style={card}>{body}</div></div>;
  }
  const plain = <div className="empty" role="status">{body}</div>;
  if (place === 'top') return <header id="top"><div role="status" style={{ ...row, flexWrap: 'nowrap', alignItems: 'center', alignSelf: 'center', color: 'var(--mute)', padding: `0 ${u(6)}`, minWidth: 0 }}>{body}</div></header>;
  if (place === 'side') return <aside id="side" aria-label="Sessions" style={{ width: isPhone() ? undefined : `var(--side, ${u(useDeck.getState().sideW)})` }}>{plain}</aside>;
  if (place === 'panes') return <main id="panes" aria-label="Panes" className="single" style={{ display: 'grid' }}>{plain}</main>;
  if (whole) return <div className="boot"><div className="empty" role="alert">{body}</div></div>;
  return plain;
}

/** It may be one server that the page cannot show. It can be taken off the hub from here too. */
function Servers() {
  const hosts = useDeck(s => s.hosts), [sure, setSure] = useState(''), [error, setError] = useState('');
  const remove = async (id: string): Promise<void> => {
    if (sure !== id) { setSure(id); return; }
    try { await api.removeNode(id); } catch (e) { setError((e as Error).message); return; }
    location.reload();
  };
  if (!hosts.length) return null;
  return (
    <div style={{ display: 'grid', gap: u(8), justifyItems: 'center' }}>
      {hosts.map(h => <button key={h.id} className="btn bad" onClick={() => void remove(h.id)}>{sure === h.id ? `Really remove ${h.name}` : `Remove ${h.name} from the hub`}</button>)}
      {error && <p role="alert" style={{ margin: 0 }}>{error}</p>}
    </div>
  );
}
