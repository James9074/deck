// The list above the box while a slash command or a file name is being typed. The field keeps the focus; the list is driven from its keys.

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CommandInfo } from '@shared/types.ts';
import { safePath } from '@shared/composer.ts';
import { api } from '../lib/api.ts';
import { baseName } from '../lib/format.ts';
import { Icon } from '../ui/Icon.tsx';
import { plain } from './model.ts';

export interface FoundFile { path: string; display: string }
interface ListProps { id: string; label: string; active: number; onPick(i: number): void; onHover(i: number): void }

function useInView(active: number) {
  const ref = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => { // only the list scrolls, never the chat behind it
    const l = ref.current, o = l?.children[active] as HTMLElement | undefined;
    if (!l || !o) return;
    if (o.offsetTop < l.scrollTop) l.scrollTop = o.offsetTop - 4; else if (o.offsetTop + o.offsetHeight > l.scrollTop + l.clientHeight) l.scrollTop = o.offsetTop + o.offsetHeight - l.clientHeight + 4;
  }, [active]);
  return ref;
}
const hold = (e: { preventDefault(): void }) => e.preventDefault();

export const CommandMenu = memo(function CommandMenu({ items, ...p }: ListProps & { items: readonly CommandInfo[] }) {
  const ref = useInView(p.active);
  return (
    <ul className="cm scroll" id={p.id} ref={ref} role="listbox" aria-label={p.label} onMouseDown={hold}>
      {items.map((c, i) => (
        <li key={`${c.source}:${c.name}`} id={`${p.id}-${i}`} role="option" aria-selected={i === p.active} onClick={() => p.onPick(i)} onPointerMove={() => p.onHover(i)}>
          <b>/{plain(c.name)}</b>
          <span className="ellipsis">{plain(c.description)}</span>
        </li>
      ))}
    </ul>
  );
});

export const FileMenu = memo(function FileMenu({ items, ...p }: ListProps & { items: readonly FoundFile[] }) {
  const ref = useInView(p.active);
  return (
    <ul className="cm scroll" id={p.id} ref={ref} role="listbox" aria-label={p.label} onMouseDown={hold}>
      {items.map((f, i) => {
        const at = f.display.lastIndexOf('/', f.display.length - 2) + 1;
        return (
          <li key={f.path} id={`${p.id}-${i}`} role="option" aria-selected={i === p.active} onClick={() => p.onPick(i)} onPointerMove={() => p.onHover(i)} title={plain(f.path)}>
            <Icon name="file" size={14} />
            <b className="ellipsis">{plain(f.display.slice(at) || baseName(f.path))}</b>
            <span className="ellipsis">{plain(f.display.slice(0, at).replace(/\/$/, ''))}</span>
          </li>
        );
      })}
    </ul>
  );
});

const NO_FILES: FoundFile[] = [];
/** Files under a folder that match. The last answer stays up while the next one loads. */
export function useFiles(host: string, root: string, query: string, on: boolean): FoundFile[] {
  const [found, set] = useState<{ root: string; list: FoundFile[] }>({ root: '', list: NO_FILES });
  useEffect(() => {
    if (!on) { set(f => (f.list.length ? { root: '', list: NO_FILES } : f)); return; }
    const ctl = new AbortController();
    const t = setTimeout(() => {
      api.find(host, root, query, ctl.signal).then(
        r => { if (!ctl.signal.aborted) set({ root, list: (Array.isArray(r) ? r : []).filter(f => typeof f?.path === 'string' && typeof f.display === 'string' && safePath(f.path)).slice(0, 40) }); },
        () => { if (!ctl.signal.aborted) set({ root, list: NO_FILES }); },
      );
    }, query ? 110 : 0);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [host, root, query, on]);
  return on && found.root === root ? found.list : NO_FILES;
}
