// The model a machine runs: which one, how it is doing, and what can be done about it. It is one for all local sessions there.

import { hostName } from '../composer/send.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { localSays, lookLocal, startLocal, swapLocal, useLocal, type Known } from './local.ts';
import './local.css';

/** The one thing to do about what is wrong. */
export function LocalAct({ host, k, className = 'btn' }: { host: string; k: Known | undefined; className?: string }) {
  const s = k?.status, start = s?.state === 'no-relay' && s.canStart && !s.says, busy = !!k?.doing;
  if (!s || localSays(k, '').ok) return null;
  return <button type="button" className={className} disabled={busy} onMouseDown={e => e.preventDefault()} onClick={() => void (start ? startLocal(host) : lookLocal(host))}>{k?.doing === 'start' ? 'Starting' : k?.doing === 'look' ? 'Looking' : start ? 'Start the relay' : 'Look again'}</button>;
}

/** The models, as rows of a menu. */
export function LocalPart({ host }: { host: string }) {
  const k = useLocal(host, true), s = k?.status, name = hostName(host), says = localSays(k, name), bad = k?.bad ?? (s?.state === 'loading' ? undefined : s?.failed);
  const off = !s || !!k?.doing || s.state === 'loading' || s.state === 'no-relay' || s.state === 'no-server' || s.state === 'late' || !!s.job;
  const why = s?.job && s.state !== 'job' ? `A GPU job has the graphics card (${s.job}). ${s.chosenLabel ?? 'The model'} goes on, and can’t be changed until it ends` : says.text;
  return (
    <div className="lo">
      <p className={says.ok ? 'pop-why' : 'pop-bad'} role="status">{says.wait && <StateIcon state="working" title="" />}{why}</p>
      {bad && <p className="pop-bad" role="alert">{bad}</p>}
      <LocalAct host={host} k={k} className="btn lo-act" />
      {s && s.models.length > 1 && s.models.map(m => {
        const on = s.chosen === m.id, under = k?.doing === m.id || (s.state === 'loading' && s.to === m.label);
        return (
          <button key={m.id} type="button" role="menuitemradio" aria-checked={on} aria-disabled={off} className="pop-r" onMouseDown={e => e.preventDefault()} onClick={() => { if (!off && !on) void swapLocal(host, m); }}>
            <b>{m.label}</b>{m.note && <small>{m.note}</small>}<span className="pop-k">{under ? <StateIcon state="working" title="Loading" /> : on ? <Icon name="check" size={14} /> : null}</span>
          </button>
        );
      })}
      {s && s.models.length > 1 && <p className="lo-all">Changes it for all local sessions on {name}</p>}
    </div>
  );
}

/** Above the message box, while the model cannot answer. */
export function LocalRow({ host }: { host: string }) {
  const k = useLocal(host, true), s = localSays(k, hostName(host));
  if (s.ok) return null;
  return <div className="cq dark" role="status"><span className="t">{k?.bad ? `${s.text}. ${k.bad}` : s.text}</span><LocalAct host={host} k={k} className="cb" /></div>;
}
