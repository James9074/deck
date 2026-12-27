// A folder on one machine: recent ones, or any path with completion from the machine itself.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../lib/api.ts';
import { age } from '../lib/format.ts';
import { Icon } from '../ui/Icon.tsx';
import { recentFor, splitTyped, toDisplay } from './spawn.ts';

export interface RecentDir { path: string; display: string; trusted?: boolean; lastUsed?: number }
interface Option { path: string; text: string; note?: string; into?: boolean /* completing: stay in the field and go on */ }

export function FolderField({ id, host, home, value, dirs, onChange, disabled, invalid }: { id: string; host: string; home?: string; value: string; dirs: readonly RecentDir[]; onChange: (v: string) => void; disabled?: boolean; invalid?: boolean }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState(false); // since the list opened: then it filters
  const [at, setAt] = useState(-1);
  const [subs, setSubs] = useState<{ dir: string; names: { path: string; name: string }[] } | null>(null);
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), listId = useId();

  const cut = open ? splitTyped(value, home) : null, dir = cut?.dir;
  useEffect(() => {
    if (!dir || !typed) return;
    const ac = new AbortController();
    const t = setTimeout(() => {
      api.list(host, dir, ac.signal).then(l => setSubs({ dir, names: l.entries.filter(e => e.kind === 'dir' || (e.kind === 'link' && !/\.\w{1,5}$/.test(e.name))).map(e => ({ path: e.path, name: e.name })) }), () => { if (!ac.signal.aborted) setSubs({ dir, names: [] }); });
    }, subs ? 100 : 0);
    return () => { clearTimeout(t); ac.abort(); };
  }, [host, dir, typed]);

  const options = useMemo<Option[]>(() => {
    const now = Date.now();
    const recent = recentFor(typed ? value : '', dirs).slice(0, 12).map((d): Option => ({ path: d.path, text: d.display, note: d.trusted === false ? 'Not trusted yet' : d.lastUsed ? age(d.lastUsed, now) : undefined }));
    if (!typed || !cut) return recent;
    const start = cut.start.toLowerCase(), have = new Set(recent.map(r => r.path));
    const inside = subs?.dir === cut.dir ? subs.names.filter(n => n.name.toLowerCase().startsWith(start) && (start.startsWith('.') || !n.name.startsWith('.')) && !have.has(n.path)) : [];
    return [...recent, ...inside.slice(0, 40).map((n): Option => ({ path: n.path, text: toDisplay(n.path, home), into: true }))];
  }, [typed, value, dirs, subs, cut?.dir, cut?.start, home]);
  useEffect(() => { if (at >= options.length) setAt(-1); }, [options.length]);

  const show = () => { if (!open) { setOpen(true); setTyped(false); setAt(-1); } };
  const hide = () => { setOpen(false); setAt(-1); };
  const take = (o: Option) => {
    if (o.into) { onChange(`${o.text}/`); setAt(-1); setTyped(true); input.current?.focus(); return; }
    onChange(o.text); hide();
  };
  const move = (n: number) => { if (!options.length) return; const i = (n + options.length) % options.length; setAt(i); requestAnimationFrame(() => list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })); };
  const keys = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) show(); else move(at + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (open) move(at < 0 ? options.length - 1 : at - 1); }
    else if (e.key === 'Enter' && open) { e.preventDefault(); const o = options[at]; if (o) take(o); else hide(); }
    else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); hide(); }
    else if (e.key === 'Tab' && !e.shiftKey && open && typed) { // as in a shell
      const o = options[at] ?? (cut && cut.start ? options.find(x => x.into) : undefined);
      if (o) { e.preventDefault(); take(o); }
    }
  };
  const sel = at >= 0 && open ? `${listId}-${at}` : undefined;
  return (
    <div className="combo" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) hide(); }}>
      <input ref={input} id={id} type="text" className="mono" value={value} placeholder="Such as ~/my-project" disabled={disabled} aria-invalid={invalid || undefined} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        role="combobox" aria-expanded={open && options.length > 0} aria-controls={listId} aria-autocomplete="list" aria-activedescendant={sel}
        onChange={e => { onChange(e.target.value); setOpen(true); setTyped(true); setAt(-1); }} onClick={show} onKeyDown={keys} />
      <button type="button" className="combo-b" tabIndex={-1} aria-label="Recent folders" disabled={disabled} onMouseDown={e => e.preventDefault()} onClick={() => { if (open) hide(); else { input.current?.focus(); show(); } }}><Icon name="down" size={14} /></button>
      <div className="combo-l scroll" id={listId} role="listbox" aria-label="Folders" ref={list} hidden={!open || options.length === 0}>
        {options.map((o, i) => (
          <div key={`${o.into ? 'd' : 'r'}:${o.path}`} id={`${listId}-${i}`} role="option" aria-selected={i === at} className={i === at ? 'on' : ''} onMouseDown={e => e.preventDefault()} onPointerMove={() => setAt(i)} onClick={() => take(o)}>
            <span className="ellipsis mono" dir="ltr">{o.text}</span>{o.note && <small>{o.note}</small>}
          </div>
        ))}
      </div>
    </div>
  );
}
