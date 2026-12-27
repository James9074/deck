// The header of a terminal pane: the same marks in the same places as a chat's.

import type { ReactNode } from 'react';
import { PaneEnd } from '../app/PaneEnd.tsx';
import { useDrag } from '../lib/drag.ts';
import type { Content } from '../lib/layout.ts';
import { leavePane } from '../lib/nav.ts';
import { needsCount, useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';

export interface PaneHeadProps { leafId: string; content: Content; label: string; mark: ReactNode; title: ReactNode; sub: ReactNode; actions?: ReactNode; closable: boolean }

export function PaneHead({ leafId, content, label, mark, title, sub, actions, closable }: PaneHeadProps) {
  const drag = useDrag({ kind: 'pane', content, label, from: leafId });
  const needs = useDeck(s => needsCount(s, 'all'));
  return (
    <header className="ph grab" {...drag}>
      <button className="ib backb" aria-label={needs ? `Back, ${needs} need you` : 'Back'} onClick={leavePane}>
        <Icon name="back" />{needs > 0 && <span className="tm-backn num" aria-hidden="true">{needs}</span>}
      </button>
      <h2>{mark}{title}</h2>
      <div className="sub">{sub}</div>
      <div className="pa">
        {actions}
        <PaneEnd leafId={leafId} closable={closable} />
      </div>
    </header>
  );
}
