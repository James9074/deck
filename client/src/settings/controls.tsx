// The pieces every section of Settings is made of. Switches and choices save when they change, text when you leave the field or press
// Enter. What went wrong is said next to the field it is about.

import { createContext, useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Segments, type Choice } from '../dialogs/Dialog.tsx';
import { fitRange, type Range } from '../lib/prefs.ts';
import { useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';

/** What became of the last change to a field. */
export interface Mark { s: 'busy' | 'ok' | 'bad'; text?: string }

interface FieldProps { label: ReactNode; hint?: ReactNode; note?: ReactNode; mark?: Mark; htmlFor?: string; children?: ReactNode; wide?: boolean }
/** A name on the left, a control on the right; under it when there is no room. */
export function Field({ label, hint, note, mark, htmlFor, children, wide }: FieldProps) {
  return (
    <div className={`set-f${wide ? ' wide' : ''}`}>
      <div className="set-l">
        {htmlFor ? <label className="set-n" htmlFor={htmlFor}>{label}</label> : <span className="set-n">{label}</span>}
        <Saved mark={mark} />
        {hint && <small>{hint}</small>}
      </div>
      <div className="set-c">
        {children}
        {mark?.s === 'bad' && <p className="set-e" role="alert">{mark.text}</p>}
        {note && <p className="set-note">{note}</p>}
      </div>
    </div>
  );
}
/** Quiet, and beside the name, so nothing moves when it comes and goes. */
const Saved = ({ mark }: { mark?: Mark }) => (
  <span className="set-ok" role="status">{mark?.s === 'ok' ? <><Icon name="check" size={13} />Saved</> : mark?.s === 'busy' ? 'Saving' : ''}</span>
);

interface ToggleProps { label: ReactNode; hint?: ReactNode; note?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; mark?: Mark }
export function Toggle({ label, hint, note, checked, onChange, disabled, mark }: ToggleProps) {
  const id = useId();
  return (
    <div className="set-f set-t">
      <button type="button" className="sw" role="switch" aria-checked={checked} disabled={disabled} aria-describedby={note ? id : undefined} onClick={() => onChange(!checked)}>
        <span>{label}<Saved mark={mark} />{hint && <small>{hint}</small>}</span><i aria-hidden="true" />
      </button>
      {(note || mark?.s === 'bad') && (
        <div className="set-under" id={id}>
          {mark?.s === 'bad' && <p className="set-e" role="alert">{mark.text}</p>}
          {note && <p className="set-note">{note}</p>}
        </div>
      )}
    </div>
  );
}

export function Pick<T extends string>({ label, hint, note, value, options, onPick, disabled, mark, more }: { label: string; hint?: ReactNode; note?: ReactNode; value: T; options: Choice<T>[]; onPick: (v: T) => void; disabled?: boolean; mark?: Mark; more?: { label: string; run: () => void } }) {
  return <Field label={label} hint={hint} note={note} mark={mark}><Segments label={label} value={value} options={options} onPick={onPick} disabled={disabled} more={more} /></Field>;
}

/** While a slider that changes the size of everything is held, Settings itself keeps its size, so the slider stays under the pointer. */
export const HoldContext = createContext<(on: boolean) => void>(() => {});

export function Slider({ label, hint, value, range, unit, onChange, holds }: { label: string; hint?: ReactNode; value: number; range: Range; unit: '%' | ' px'; onChange: (v: number) => void; holds?: boolean }) {
  const id = useId(), hold = useContext(HoldContext), said = `${value}${unit}`;
  const down = () => {
    if (!holds) return;
    hold(true);
    const off = () => { removeEventListener('pointerup', off); removeEventListener('pointercancel', off); removeEventListener('blur', off); hold(false); };
    addEventListener('pointerup', off);
    addEventListener('pointercancel', off);
    addEventListener('blur', off);
  };
  const part = (value - range.min) / (range.max - range.min);
  return (
    <Field label={label} hint={hint} htmlFor={id}>
      <div className="set-slide">
        <input id={id} type="range" min={range.min} max={range.max} step={range.step} value={value} aria-valuetext={said} style={{ ['--at' as string]: part }}
          onPointerDown={down} onChange={e => { const v = fitRange(Number(e.target.value), range); if (v !== null) onChange(v); }} />
        <output className="num" htmlFor={id}>{said}</output>
      </div>
    </Field>
  );
}

/** Keeps what is being typed apart from what is saved. Leaving the field, Enter and closing Settings save it; Esc takes it back. What
 * `commit` refuses (false) stays in the field to be corrected. */
function useDraft(saved: string, commit: (v: string) => boolean | void): { value: string; set: (v: string) => void; done: () => void; keys: (e: KeyboardEvent<HTMLInputElement>) => void } {
  const [draft, setDraft] = useState<string | null>(null);
  const now = useRef({ draft, saved, commit });
  now.current = { draft, saved, commit };
  const done = () => { const { draft: d, saved: s, commit: c } = now.current; if (d !== null && d.trim() !== s && c(d.trim()) === false) return; setDraft(null); now.current.draft = null; };
  useEffect(() => () => { const { draft: d, saved: s, commit: c } = now.current; if (d !== null && d.trim() !== s) c(d.trim()); }, []);
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); done(); }
    else if (e.key === 'Escape' && draft !== null) { e.preventDefault(); e.stopPropagation(); setDraft(null); now.current.draft = null; }
  };
  return { value: draft ?? saved, set: setDraft, done, keys };
}

interface TextProps { label: string; hint?: ReactNode; note?: ReactNode; mark?: Mark; value: string; placeholder?: string; disabled?: boolean; mono?: boolean; maxLength?: number; onSave: (v: string) => void }
export function TextField({ label, hint, note, mark, value, placeholder, disabled, mono, maxLength, onSave }: TextProps) {
  const id = useId(), d = useDraft(value, onSave);
  return (
    <Field label={label} hint={hint} note={note} mark={mark} htmlFor={id}>
      <input id={id} type="text" className={`txt${mono ? ' mono' : ''}`} value={d.value} placeholder={placeholder} disabled={disabled} maxLength={maxLength} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
        aria-invalid={mark?.s === 'bad' || undefined} onChange={e => d.set(e.target.value)} onBlur={d.done} onKeyDown={d.keys} />
    </Field>
  );
}

export function NumberField({ label, hint, note, mark, value, min, max, unit, disabled, onSave, children }: { label: string; hint?: ReactNode; note?: ReactNode; mark?: Mark; value: number; min: number; max: number; unit: string; disabled?: boolean; onSave: (v: number) => void; children?: ReactNode }) {
  const id = useId(), [bad, setBad] = useState('');
  const d = useDraft(String(value), v => {
    const clean = v.replace(/[,\s]/g, ''), n = Number(clean);
    if (!/^\d+$/.test(clean) || n < min || n > max) { setBad(`A whole number from ${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}`); return false; }
    setBad('');
    if (n !== value) onSave(n);
    return true;
  });
  return (
    <Field label={label} hint={hint} note={note} mark={bad ? { s: 'bad', text: bad } : mark} htmlFor={id}>
      <div className="set-num">
        <input id={id} type="text" inputMode="numeric" className="txt num" value={d.value} disabled={disabled} aria-invalid={!!bad || mark?.s === 'bad' || undefined} autoComplete="off" onChange={e => { d.set(e.target.value); setBad(''); }} onBlur={d.done} onKeyDown={e => { if (e.key === 'Escape') setBad(''); d.keys(e); }} />
        <span>{unit}</span>
        {children}
      </div>
    </Field>
  );
}

/** A few names, each on its own, with a field for the next. `between`: what stands between two that are typed at once. */
export function ListField({ label, hint, note, mark, values, add, disabled, onAdd, onRemove }: { label: string; hint?: ReactNode; note?: ReactNode; mark?: Mark; values: readonly string[]; add: string; disabled?: boolean; onAdd: (v: string[]) => void; onRemove: (v: string) => void }) {
  const id = useId(), field = useRef<HTMLInputElement>(null);
  const d = useDraft('', v => { const more = v.split(/[,\s]+/).map(x => x.trim()).filter(x => x && !values.includes(x)); if (more.length) onAdd(more); });
  return (
    <Field label={label} hint={hint} note={note} mark={mark} htmlFor={id}>
      <div className="set-list">
        {values.map(v => (
          <span className="set-chip" key={v}><span className="ellipsis">{v}</span>{!disabled && <button type="button" aria-label={`Remove ${v}`} title="Remove" onClick={() => { onRemove(v); field.current?.focus(); }}><Icon name="x" size={12} /></button>}</span>
        ))}
        {!disabled && <input ref={field} id={id} type="text" className="txt" value={d.value} placeholder={add} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-invalid={mark?.s === 'bad' || undefined} onChange={e => d.set(e.target.value)} onBlur={d.done} onKeyDown={d.keys} />}
        {disabled && !values.length && <span className="set-none">None</span>}
      </div>
    </Field>
  );
}

/** A button that asks once more before it does something that cannot be taken back. */
export function Sure({ label, sure, onGo, disabled, busy }: { label: string; sure: string; onGo: () => void; disabled?: boolean; busy?: string }) {
  const [asked, setAsked] = useState(false);
  useEffect(() => { if (!asked) return; const t = setTimeout(() => setAsked(false), 6000); return () => clearTimeout(t); }, [asked]);
  return (
    <button type="button" className={`btn${asked ? ' bad' : ''}`} disabled={disabled || !!busy} onBlur={() => setAsked(false)} onClick={() => { if (!asked) { setAsked(true); return; } setAsked(false); onGo(); }}>
      <span aria-live="polite">{busy ?? (asked ? sure : label)}</span>
    </button>
  );
}

export const complain = (text: string): void => { useDeck.getState().notify({ tone: 'bad', text }); };
