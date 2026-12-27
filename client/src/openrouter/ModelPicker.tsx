// One of the models at OpenRouter, with what each costs: a panel at the field or button that opened it, a sheet where there is little room.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { RouterModel } from '@shared/types.ts';
import { Pop } from '../composer/Pop.tsx';
import { dollars } from '../lib/format.ts';
import { useMedia, usePhone } from '../lib/viewport.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { about, askRouter, chosenOf, groupsFor, HUNDRED, listedText, marks, money, per100, prices, room, roomTip, scaleText, three, trouble, useRouter } from './router.ts';
import './openrouter.css';

const Marked = ({ text, q }: { text: string; q: string }) => <>{marks(text, q).map((t, i) => (i % 2 ? <mark key={i}>{t}</mark> : t))}</>;

export interface PickerProps { host: string; value?: string; onPick: (m: RouterModel) => void; off?: boolean; under?: string /* the one that is being changed to */; head?: ReactNode }

export function ModelPicker({ host, value, onPick, off, under, head }: PickerProps) {
  const k = useRouter(host, true), s = k?.status, [q, setQ] = useState(''), [at, setAt] = useState(-1);
  const id = useId(), list = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => groupsFor(q, s?.models ?? []), [q, s?.models]), flat = useMemo(() => groups.flatMap(g => g.models), [groups]);
  const on = at >= 0 && at < flat.length ? at : q ? 0 : Math.max(0, flat.findIndex(m => m.id === value));
  const why = trouble(k), m = money(s), wait = !s && !k?.none && !k?.error;

  const show = (block: ScrollLogicalPosition) => list.current?.querySelector('.mp-r.on')?.scrollIntoView({ block });
  useLayoutEffect(() => { if (flat.length) show('center'); }, [flat.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (q) list.current?.scrollTo({ top: 0 }); }, [q]);
  const move = (to: number) => { if (!flat.length) return; setAt(to); requestAnimationFrame(() => show('nearest')); };
  const keys = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || !flat.length) return;
    const n = flat.length, go = { ArrowDown: (on + 1) % n, ArrowUp: (on - 1 + n) % n, PageDown: Math.min(n - 1, on + 6), PageUp: Math.max(0, on - 6) }[e.key];
    if (go !== undefined) { e.preventDefault(); move(go); }
    else if (e.key === 'Enter') { e.preventDefault(); const x = flat[on]; if (x && !off) onPick(x); }
  };
  let i = -1;
  return (
    <div className="mp">
      {head}
      <div className="mp-q">
        <Icon name="search" size={15} />
        <input type="text" value={q} data-first placeholder="Find a model" aria-label="Find a model" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} enterKeyHint="done"
          role="combobox" aria-expanded={flat.length > 0} aria-controls={id} aria-autocomplete="list" aria-activedescendant={flat.length ? `${id}-${on}` : undefined}
          onChange={e => { setQ(e.target.value); setAt(-1); }} onKeyDown={keys} />
        {q && <button type="button" className="ib" aria-label="Clear" onMouseDown={e => e.preventDefault()} onClick={() => { setQ(''); setAt(-1); }}><Icon name="x" size={14} /></button>}
      </div>
      <div className="mp-l scroll" ref={list} id={id} role="listbox" aria-label="Models" aria-busy={wait || undefined}>
        {groups.map(g => (
          <div key={g.name} role="group" aria-label={g.name}>
            <div className="mp-g" aria-hidden="true"><span>{g.name}</span><span title="Artificial Analysis Intelligence Index">Score</span><span title={HUNDRED}>100 steps</span></div>
            {g.models.map(x => {
              const n = ++i, note = about(x);
              return (
                <div key={x.id} id={`${id}-${n}`} role="option" aria-selected={x.id === value} aria-disabled={off || undefined} aria-label={`${x.label}, ${x.id}, ${per100(x)} for 100 steps, ${prices(x)} per million tokens${x.score ? `, score ${Math.round(x.score)}` : ''}${note ? `, ${note}` : ''}, ${room(x.context)} context`} className={`mp-r${n === on ? ' on' : ''}`}
                  onMouseDown={e => e.preventDefault()} onPointerMove={e => { if (e.pointerType === 'mouse' && n !== on) setAt(n); }} onClick={() => { if (!off) onPick(x); }}>
                  <span className="mp-n"><b><Marked text={x.label} q={q} /></b><i className="mp-c num" title={roomTip(x.context)}>{room(x.context)}</i>{under === x.id ? <StateIcon state="working" title="Changing" /> : x.id === value ? <Icon name="check" size={14} /> : null}</span>
                  <span className="mp-s"><span className="mono"><Marked text={x.id} q={q} /></span>{note && <span>{note}</span>}<span className="mp-3 num" title="New, cached and out, per million tokens">{three(x)}</span></span>
                  <span className="mp-p num">{x.score ? Math.round(x.score) : '–'}</span><span className="mp-p num">{per100(x)}</span>
                </div>
              );
            })}
          </div>
        ))}
        {wait && <div className="mp-wait" role="status" aria-label="Loading">{[0, 1, 2, 3, 4].map(n => <i key={n} />)}</div>}
        {s && q && !flat.length && <p className="mp-none">No model fits “{q.trim()}”. These are GLM and Qwen, and a few others that cost little.</p>}
        {!wait && !s?.models.length && <div className="mp-none"><p>{why ?? 'OpenRouter’s models could not be listed'}</p></div>}
      </div>
      <div className="mp-f">
        {why && s?.models.length ? <p className="bad">{why}</p> : m?.bad ? <p className="bad">{m.text}</p> : null}
        <p>{s?.models.length ? <span>{listedText(s)}</span> : null}{m && !m.bad ? <span>{m.text}</span> : null}</p>
        <p>{scaleText(s)}</p>
        {(why || m?.bad) && <button type="button" className="btn" disabled={!!k?.asking} onClick={() => void askRouter(host, true)}>{k?.asking ? 'Looking' : 'Look again'}</button>}
      </div>
    </div>
  );
}

/** Where it opens, and as what. Over a dialog it also eats the click that closes it. */
export function ModelPop({ anchor, onClose, over, ...p }: PickerProps & { anchor: HTMLElement; onClose: () => void; over?: boolean }) {
  const low = useMedia('(max-height: 640px)'), sheet = usePhone() || low, r = anchor.getBoundingClientRect();
  return <Pop anchor={anchor} kind="dialog" label="Model" side={innerHeight - r.bottom > Math.min(460, r.top) ? 'below' : 'above'} sheet={sheet} over={over} onClose={onClose} className="mp-pop"><ModelPicker {...p} /></Pop>;
}

/** In a form: which one it is and what it costs, and the panel behind it. */
export function ModelField({ id, host, value, onChange, disabled }: { id: string; host: string; value: string | undefined; onChange: (m: RouterModel) => void; disabled?: boolean }) {
  const k = useRouter(host, true), [at, setAt] = useState<HTMLElement | null>(null), m = k?.status && chosenOf(k.status.models, value), why = trouble(k), left = money(k?.status);
  return (
    <div className="fl-b">
      <button type="button" id={id} className="mdl" disabled={disabled} aria-haspopup="dialog" aria-expanded={!!at} aria-label={m ? `Model: ${m.label}, ${per100(m)} for 100 steps` : 'Choose a model'} onClick={e => { const el = e.currentTarget; setAt(x => (x ? null : el)); }}>
        {m ? <><span className="mdl-n"><span className="mdl-t"><b className="ellipsis">{m.label}</b><i className="mp-c num" title={roomTip(m.context)}>{room(m.context)}</i></span><small className="mono ellipsis">{m.id}</small></span><span className="mdl-p num" title={`${HUNDRED}. ${prices(m)} per million tokens`}>{per100(m)} per 100 steps</span></> : <span className="mdl-n"><small>{why ?? (k?.status ? 'No model' : 'Loading the models')}</small></span>}
        <Icon name="down" size={14} />
      </button>
      {at && <ModelPop anchor={at} over host={host} value={m?.id} onClose={() => setAt(null)} onPick={x => { onChange(x); setAt(null); }} />}
      {why ? <p className="fl-e" role="status">{why}</p> : left?.bad ? <p className="fl-e" role="status">{left.text}</p> : <p className="fl-note">Costs real money, and OpenRouter sees what the session reads{left ? `. ${left.text}` : ''}</p>}
    </div>
  );
}

/** The same as rows of a page: what may be spent, and what was. */
export function RouterFacts({ host }: { host: string }) {
  const k = useRouter(host, true), s = k?.status, why = trouble(k), m = money(s);
  if (!s) return null;
  return (
    <section className="host-s">
      <h3>OpenRouter{s.state === 'ready' && s.today !== undefined ? <span className="num">{dollars(s.today)} spent today</span> : null}</h3>
      {why ? <p className="lead bad">{why}</p> : <p className={`lead${m?.bad ? ' bad' : ''}`}>{m?.text ?? 'The key works'}</p>}
    </section>
  );
}

/** Above the message box, while the session cannot be answered. */
export function RouterRow({ host }: { host: string }) {
  const k = useRouter(host, true), s = k?.status?.state, why = k?.none || s === 'no-key' || s === 'bad-key' ? trouble(k) : undefined;
  return why ? <div className="cq dark" role="status"><span className="t">{why}</span><button type="button" className="cb" disabled={!!k?.asking} onMouseDown={e => e.preventDefault()} onClick={() => void askRouter(host, true)}>{k?.asking ? 'Looking' : 'Look again'}</button></div> : null;
}
