// The keys a touch keyboard lacks, and Enter, so that a menu can be answered without it. Tapping one never takes focus, so the keyboard stays up.

import { memo, useEffect, useRef, type MouseEvent, type PointerEvent } from 'react';
import { Icon, type IconName } from '../ui/Icon.tsx';
import type { SpecialKey } from './text.ts';

export interface KeyRowProps { ctrl: boolean; onCtrl: () => void; onKey: (k: SpecialKey) => void; onText: (s: string) => void }

const ARROWS: [SpecialKey, string, IconName][] = [['left', 'Left', 'back'], ['up', 'Up', 'up'], ['down', 'Down', 'down'], ['right', 'Right', 'chev']];
const keep = (e: MouseEvent): void => e.preventDefault();

export const KeyRow = memo(function KeyRow({ ctrl, onCtrl, onKey, onText }: KeyRowProps) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stop = () => { clearTimeout(timer.current); };
  useEffect(() => () => clearTimeout(timer.current), []);
  /** Arrows repeat while held. */
  const hold = (k: SpecialKey) => (e: PointerEvent) => {
    if (e.button !== 0) return;
    onKey(k);
    const again = () => { onKey(k); timer.current = setTimeout(again, 70); };
    timer.current = setTimeout(again, 420);
  };
  return (
    <div className="tm-keys" role="toolbar" aria-label="Terminal keys" data-nodrag onMouseDown={keep} onContextMenu={keep}>
      <button onClick={() => onKey('esc')}>Esc</button>
      <button onClick={() => onKey('tab')}>Tab</button>
      <button aria-pressed={ctrl} onClick={onCtrl}>Ctrl</button>
      <button aria-label="Control C" onClick={() => onText('\x03')}>^C</button>
      {ARROWS.map(([k, label, icon]) => (
        <button key={k} aria-label={label} onPointerDown={hold(k)} onPointerUp={stop} onPointerLeave={stop} onPointerCancel={stop}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onKey(k); } }}><Icon name={icon} /></button>
      ))}
      <button aria-label="Enter" onClick={() => onKey('enter')}><Icon name="enter" /></button>
      <button aria-label="Slash" onClick={() => onText('/')}>/</button>
    </div>
  );
});
