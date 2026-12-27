// Permission mode, effort and model under the message box: three quiet buttons with a menu each, or one for all three in a narrow pane.

import { memo, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { LiveState, SessionSummary, SpawnOptions } from '@shared/types.ts';
import { useChat } from '../chat/ctx.ts';
import { keyOf } from '../lib/drafts.ts';
import { useLocal } from '../local/local.ts';
import { LocalPart } from '../local/LocalPart.tsx';
import { ModelPop } from '../openrouter/ModelPicker.tsx';
import { useRouter } from '../openrouter/router.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { choose, choosing, clearBad, EFFORTS, RIP, heldOptions, modelChoices, modelShown, modeName, MODES, modesOf, optionsOf, reported, tookOf, useChoosing, whyNot, type Choice, type Standing, type What } from './choose.ts';
import { plain } from './model.ts';
import { addNote } from './notes.ts';
import { Pop } from './Pop.tsx';
import './choices.css';

const TITLE: Record<What, string> = { mode: 'Permission mode', effort: 'Effort', model: 'Model', ultracode: 'Ultracode' };
const ALL: readonly What[] = ['mode', 'effort', 'model']; // ultracode is with the effort
const LOCAL: readonly What[] = ['mode', 'model'];
const whats = (s: Pick<SessionSummary, 'local' | 'via'>): readonly What[] => (s.local && !s.via ? LOCAL : ALL);
/** What its model can be told to do; nothing for one that has no such thing. Claude's have all. */
function useEfforts(s: SessionSummary): readonly Choice[] { const m = useRouter(s.host, !!s.via)?.status?.models.find(x => x.id === s.model?.id); return !s.via ? EFFORTS : EFFORTS.filter(e => m?.efforts?.includes(e.v)); }

interface Shown { label: string; hint: string; cur: string /* the value that is on now, as its row has it */ }
function useShown(session: SessionSummary, live: LiveState | null, o: SpawnOptions | undefined): Record<What, Shown> {
  const mine = useChoosing(choosing(keyOf(session.host, session.sid))), now = reported(session, live), efforts = useEfforts(session);
  const took = (w: What): string | undefined => tookOf(mine, w, now[w]);
  const mode = took('mode') ?? (now.mode ? modeName(now.mode) : ''), effort = took('effort') ?? plain(now.effort), ultra = took('ultracode') ?? now.ultracode, m = modelShown(session, took('model'), o);
  const answers = useLocal(session.host, !!session.local && !session.via && session.kind !== 'ended')?.status?.chosenLabel, name = session.local && !session.via ? [m?.label ?? 'Local', answers].filter(Boolean).join(', ') : m?.label ?? '';
  return {
    mode: { label: mode, hint: modesOf(session).find(x => x.label === mode)?.hint ?? '', cur: modesOf(session).find(x => x.label === mode)?.v ?? now.mode },
    effort: { label: (session.local && !session.via) || (session.via && !efforts.length) ? '' : effort, hint: 'How long it thinks before it answers', cur: effort },
    ultracode: { label: ultra === 'on' && !session.local ? 'ultracode' : '', hint: '', cur: ultra },
    model: { label: name, hint: session.via ? (session.canSwap ? 'At OpenRouter' : 'At OpenRouter. Another one goes on as a copy of this session') : session.local ? 'The model of this machine, the same one in all its local sessions' : !m ? '' : took('model') ? 'From the next answer on' : 'Answered last', cur: m?.label ?? '' },
  };
}

/** Sessions that can't be typed into: what they run with, and nothing to press. */
export function ChoiceFacts({ session }: { session: SessionSummary }) {
  const s = useShown(session, null, undefined), why = whyNot({ kind: 'readonly', ended: session.kind === 'ended', online: true, hostName: '', waiting: false, busy: false });
  if (!s.mode.label && !s.effort.label && !s.model.label) return null;
  return (
    <span className="ch-facts">
      {s.mode.label && <span title={`Permission mode. ${why}`}>{s.mode.label}</span>}
      {s.effort.label && <span title={`Effort. ${why}`}>{s.effort.label} effort{s.ultracode.label ? `, ${s.ultracode.label}` : ''}</span>}
      {s.model.label && <span className="ellipsis" title={`Model. ${s.model.hint}`}>{s.model.label}</span>}
    </span>
  );
}

export interface ChoicesProps { session: SessionSummary; live: LiveState | null; standing: Standing; hidden: boolean /* the row has something to say */; short?: boolean /* the effort is one word */ }

export const Choices = memo(function Choices({ session, live, standing, hidden, short }: ChoicesProps) {
  const key = keyOf(session.host, session.sid), mine = useChoosing(choosing(key));
  const [at, setAt] = useState<{ what: What | 'all'; el: HTMLElement } | null>(null), [o, setO] = useState(() => heldOptions(session.host));
  const s = useShown(session, live, o), open = useRef(at); open.current = at;
  const ready = standing.online;
  useEffect(() => { // the menu asks again each time it opens, and the name of a chosen model needs it once
    if (!ready || (o && at?.what !== 'model' && at?.what !== 'all')) return;
    let on = true;
    optionsOf(session.host).then(v => { if (on) setO(v); }, () => { /* the families are always there */ });
    return () => { on = false; };
  }, [session.host, ready, at?.what]); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => { clearBad(key); setAt(null); };
  const pick = (what: What, c: Choice, sure = false) => {
    void choose(session, live, what, c, sure).then(ok => {
      const m = useChoosing.getState().by[key];
      if (ok) setAt(a => (a?.what === what ? null : a)); // the sheet stays: there may be more to set
      else if (!open.current && m?.bad) { addNote(key, m.bad.ask ? `Not changed. ${m.bad.text}. Choose it again to do it anyway` : m.bad.text); clearBad(key); } // nobody sees the menu any more
    });
  };
  const toggle = (what: What | 'all') => (e: MouseEvent<HTMLElement>) => { const el = e.currentTarget; if (at?.what === what) close(); else { clearBad(key); setAt({ what, el }); } };
  const hold = (e: { preventDefault(): void }) => e.preventDefault(); // the caret stays in the field
  const busy = mine.busy, words = (w: What): string => (busy?.what === w ? busy.label : s[w].label);
  const tip = (w: What): string => `${TITLE[w]}: ${s[w].label}${s[w].hint ? `. ${s[w].hint}` : ''}. ${whyNot(standing) || `Click to change it for this session${standing.busy ? ', from its next step on' : ''}`}`;
  const all = whats(session), some = all.filter(w => words(w)), title = all === LOCAL ? 'Mode and model' : 'Mode, effort and model';
  if (!some.length) return null;
  return (
    <div className="ch" hidden={hidden}>
      <div className="ch-three">
        {some.map(w => (
          <button key={w} type="button" className={`ch-b${w === 'mode' && s.mode.cur === RIP.v ? ' rip' : ''}`} onMouseDown={hold} onClick={toggle(w)} aria-haspopup="menu" aria-expanded={at?.what === w} aria-label={`${TITLE[w]}: ${words(w)}`} title={at ? undefined : tip(w)}>
            {busy?.what === w && <StateIcon state="working" title="Changing" />}
            <span className="ellipsis">{words(w)}{w === 'effort' ? `${short ? '' : ' effort'}${s.ultracode.label ? ', ultracode' : ''}` : ''}</span>
          </button>
        ))}
      </div>
      <button type="button" className="ch-b ch-one" onMouseDown={hold} onClick={toggle('all')} aria-haspopup="menu" aria-expanded={at?.what === 'all'} aria-label={`${title}: ${some.map(words).join(', ')}`} title={at ? undefined : some.map(tip).join('\n')}>
        {busy && <StateIcon state="working" title="Changing" />}
        <span className="ellipsis">{some.map((w, i) => <span key={w} className={w === 'mode' && s.mode.cur === RIP.v ? 'rip' : undefined}>{i ? ', ' : ''}{words(w)}{w === 'effort' && s.ultracode.label ? ', ultracode' : ''}</span>)}</span>
      </button>
      {at?.what === 'model' && session.via ? (
        <RouterModels session={session} standing={standing} anchor={at.el} pick={pick} onClose={close} />
      ) : at && (
        <Pop anchor={at.el} label={at.what === 'all' ? title : TITLE[at.what]} onClose={close} className="ch-pop">
          {at.what === 'all'
            ? <Every session={session} standing={standing} s={s} o={o} pick={pick} onWho={close} onModel={() => { const { el } = at; close(); setAt({ what: 'model', el }); }} />
            : <One what={at.what} session={session} standing={standing} s={s} o={o} pick={pick} onWho={close} head={<div className="pop-h">{TITLE[at.what]}{at.what === 'effort' && !session.via ? <Ultra session={session} standing={standing} s={s} pick={pick} /> : <small>{at.what === 'model' && session.local ? 'For all local sessions' : standing.busy ? 'From the next step on' : 'For this session'}</small>}</div>} />}
        </Pop>
      )}
    </div>
  );
});

interface PartProps { session: SessionSummary; standing: Standing; s: Record<What, Shown>; o: SpawnOptions | undefined; pick(what: What, c: Choice, sure?: boolean): void; onWho(): void; onModel?(): void /* the panel of its own */ }

/** Everything, in the sheet. What stops all of it is said once. */
function Every(p: PartProps) {
  const all = whyNot(p.standing);
  return (
    <>
      <div className="pop-h"><span>{whats(p.session) === LOCAL ? 'Mode and model' : 'Mode, effort and model'}</span><small>{p.standing.busy ? 'From the next step on' : 'For this session'}</small></div>
      {all && <p className="pop-why">{all}</p>}
      {whats(p.session).filter(w => w !== 'effort' || p.s.effort.label).map(w => <One key={w} what={w} {...p} quiet={!!all} head={<div className="pop-h ch-sub">{TITLE[w]}{w === 'effort' && !p.session.via && <Ultra {...p} />}</div>} />)}
    </>
  );
}

function One({ what, session, standing, s, o, pick, onWho, onModel, head, quiet }: PartProps & { what: What; head: ReactNode; quiet?: boolean }) {
  const { open } = useChat(), mine = useChoosing(choosing(keyOf(session.host, session.sid))), efforts = useEfforts(session);
  const why = whyNot(standing), off = !!why || !!mine.busy, cur = s[what].cur, ask = mine.bad?.ask;
  const listed = what === 'mode' ? modesOf(session) : what === 'effort' ? efforts : modelChoices(o), here = listed.find(c => c.label === cur || c.v === cur);
  const rows = here || !cur ? listed : [{ v: cur, label: what === 'mode' ? modeName(cur) : cur }, ...listed]; // it runs with something the list does not have
  const tail = (c: Choice, on: boolean) => <span className="pop-k">{mine.busy?.what === what && mine.busy.label === c.label ? <StateIcon state="working" title="Changing" /> : on ? <Icon name="check" size={14} /> : null}</span>;
  if (what === 'model' && session.via) return <div className="ch-model" role="group" aria-label={TITLE.model}>{head}<button type="button" role="menuitem" className="pop-r" onClick={onModel}><b>{s.model.label}</b><small>Change it</small><span className="pop-k"><Icon name="chev" size={14} /></span></button></div>;
  if (what === 'model' && session.local) return <div className="ch-model" role="group" aria-label={TITLE.model}>{head}<LocalPart host={session.host} /></div>;
  return (
    <div className={`ch-${what}`} role="group" aria-label={TITLE[what]}>
      {head}
      {why && !quiet && <p className="pop-why">{why}</p>}
      {mine.bad?.what === what && (ask ? (
        <div className="ch-ask" role="alert">
          <p>{mine.bad.text}.</p>
          <div><button type="button" className="btn" onClick={() => clearBad(keyOf(session.host, session.sid))}>Cancel</button><button type="button" className="btn pri" disabled={off} onClick={() => pick(what, ask, true)}>Change to {ask.label}</button></div>
        </div>
      ) : mine.bad.accept ? (
        <div className="ch-ask" role="alert">
          <p>{mine.bad.text}.</p>
          <div><button type="button" className="btn" onClick={() => clearBad(keyOf(session.host, session.sid))}>Cancel</button><button type="button" className="btn pri" onClick={() => { onWho(); void import('../terminal/shells.ts').then(m => m.runInSheet({ host: session.host, cwd: session.cwd, command: 'claude --dangerously-skip-permissions' })); }}>Open it in a terminal</button></div>
        </div>
      ) : <p className="pop-bad" role="alert">{mine.bad.text}</p>)}
      {what === 'effort' ? (
        <>
          <div className="ch-seg">
            {rows.map(c => { const on = c.label === cur; return <button key={c.v} type="button" role="menuitemradio" aria-checked={on} disabled={!!why && !on} aria-disabled={off} className={mine.busy?.what === what && mine.busy.label === c.label ? 'under' : ''} onClick={() => { if (!off && !on) pick(what, c); }}>{c.label}</button>; })}
          </div>
          <div className="ch-ends" aria-hidden="true"><span>Faster</span><span>Thinks longer</span></div>
          {mine.bad?.what === 'ultracode' && <p className="pop-bad" role="alert">{mine.bad.text}</p>}
        </>
      ) : rows.map(c => {
        const on = c === here || (!here && c.v === cur), rip = c.v === RIP.v && what === 'mode', stop = rip ? whyNot({ ...standing, waiting: false }) : why, no = !!stop || !!mine.busy; // the one that may be chosen while something is asked: it says Yes to it
        return (
          <button key={c.v} type="button" role="menuitemradio" aria-checked={on} disabled={!!stop} aria-disabled={no} className="pop-r" onClick={() => { if (!no && !on) pick(what, c); }}>
            <b>{c.label}</b>{c.hint && <small>{rip && standing.waiting && session.canRip && !on ? 'Says Yes to this, and runs the rest without asking' : c.hint}</small>}{tail(c, on)}
          </button>
        );
      })}
      {what === 'model' && session.model && <><hr /><button type="button" role="menuitem" className="pop-r" onClick={() => { onWho(); open({ k: 'model' }); }}><b>Who answered, turn by turn</b><span className="pop-k"><Icon name="chev" size={14} /></span></button></>}
      {mine.busy?.what === what && <span className="sr" role="status">Changing</span>}
    </div>
  );
}

/** The models at OpenRouter, in a panel of their own. One that is busy is asked about first. */
function RouterModels({ session, standing, anchor, pick, onClose }: Pick<PartProps, 'session' | 'standing' | 'pick'> & { anchor: HTMLElement; onClose: () => void }) {
  const mine = useChoosing(choosing(keyOf(session.host, session.sid))), why = whyNot({ ...standing, waiting: false, ...(session.canSwap && standing.kind === 'dark' ? { kind: 'live' as const } : {}) }), bad = mine.bad?.what === 'model' ? mine.bad : undefined, ask = bad?.ask;
  const under = mine.busy?.what === 'model' ? mine.busy : undefined;
  return (
    <ModelPop anchor={anchor} host={session.host} value={session.model?.id} off={!!why || !!mine.busy} under={under?.v} onClose={onClose} onPick={m => { if (m.id !== session.model?.id) pick('model', { v: m.id, label: m.label }); }}
      head={<>
        <div className="pop-h"><span>Model</span><small>{session.canSwap ? 'From the next answer on' : 'Goes on as a copy of this session'}</small></div>
        {why && <p className="pop-why">{why}</p>}
        {bad && (ask ? <div className="ch-ask" role="alert"><p>{bad.text}.</p><div><button type="button" className="btn" onClick={() => clearBad(keyOf(session.host, session.sid))}>Cancel</button><button type="button" className="btn pri" disabled={!!why || !!mine.busy} onClick={() => pick('model', ask, true)}>Change to {ask.label}</button></div></div> : <p className="pop-bad" role="alert">{bad.text}</p>)}
      </>} />
  );
}

/** On or off for this session, whatever the effort is. */
function Ultra({ session, standing, s, pick }: Pick<PartProps, 'session' | 'standing' | 's' | 'pick'>) {
  const mine = useChoosing(choosing(keyOf(session.host, session.sid))), why = whyNot(standing), off = !!why || !!mine.busy, on = s.ultracode.cur === 'on', busy = mine.busy?.what === 'ultracode';
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={on} disabled={!!why} aria-disabled={off} className="ch-ultra" onClick={() => { if (!off) pick('ultracode', on ? { v: 'off', label: 'off' } : { v: 'on', label: 'on' }); }}>
      {busy && <StateIcon state="working" title="Changing" />}<span>Ultracode</span><i className="ch-sw" aria-hidden="true" />
    </button>
  );
}
