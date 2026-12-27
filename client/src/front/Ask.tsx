// One thing that was asked: the way back to the field, and what can be done with the answer. The conversation itself is a session's (panes/ChatPane.tsx).

import { useEffect, useMemo, useState } from 'react';
import type { SessionSummary } from '@shared/types.ts';
import { dayKey } from '../lib/format.ts';
import { copyText } from '../lib/markdown.tsx';
import { leavePane } from '../lib/nav.ts';
import { isPhone, useDeck } from '../lib/store.ts';
import { usePhone } from '../lib/viewport.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { askHost, asksIn, clearAsk, goFront, isFresh, openAsk, useFront } from './front.ts';
import { ask } from './start.ts';
import '../styles/front.css';

/** Back to the field. On a phone that is where Back leads. */
export function toField(): void {
  const s = useDeck.getState();
  if (!isPhone() || s.view !== 'pane') { goFront(); return; }
  useFront.setState({ page: 'home', showing: '', typing: false });
  leavePane();
}

/** Over it: the way back to the field. */
export function AskHead({ onClose = toField }: { onClose?: () => void }) {
  const phone = usePhone();
  return <div className="fr-head"><button type="button" className="fr-x" aria-label={phone ? 'Back' : 'Close'} title={phone ? undefined : 'Close (Esc)'} onMouseDown={e => e.preventDefault()} onClick={onClose}><Icon name={phone ? 'back' : 'x'} size={18} /></button></div>;
}

/** What was asked, as the conversation is about to have it. */
export function Asked({ text }: { text: string }) {
  return <div className="cx-cr cx-cr-user"><div className="cx-u"><div className="cx-u-text">{text}</div></div></div>;
}

/** Under the answer. */
export function AskTail({ session, said }: { session: SessionSummary; said: string }) {
  const [done, set] = useState(false), host = useDeck(s => askHost(s.hosts));
  useEffect(() => { if (!done) return; const t = setTimeout(() => set(false), 1400); return () => clearTimeout(t); }, [done]);
  return (
    <div className="fr-acts">
      {said && <button type="button" className="fr-i" aria-label={done ? 'Copied' : 'Copy'} title="Copy" onClick={() => void copyText(said).then(set)}><Icon name={done ? 'check' : 'copy'} size={17} /></button>}
      {session.quick && <button type="button" className="fr-i" aria-label="Ask again" title="Ask again" onClick={() => void ask(host, { text: session.quick!.text, attachments: [] })}><Icon name="refresh" size={17} /></button>}
      <button type="button" className="fr-i" aria-label="Clear" title="Clear" onClick={() => clearAsk(session)}><Icon name="archive" size={17} /></button>
    </div>
  );
}

/** Left of it, where there is room: what else was asked today. */
export function AskSide({ sid }: { sid?: string }) {
  const hosts = useDeck(s => s.hosts), seen = useDeck(s => s.seen), opened = useDeck(s => s.opened);
  const rows = useMemo(() => { const now = Date.now(); return asksIn(hosts).filter(x => dayKey(x.quick!.at) === dayKey(now)).map(x => ({ x, fresh: isFresh({ seen, opened }, x, now) })); }, [hosts, seen, opened]);
  return (
    <nav className="fr-side scroll" aria-label="Asked today">
      {rows.map(({ x, fresh }) => (
        <button type="button" key={`${x.host}/${x.sid}`} className="fr-row" aria-current={x.sid === sid || undefined} title={x.quick!.text} onClick={() => openAsk(x)}>
          <span className={`fr-mark${fresh || x.state === 'needs' || x.state === 'working' ? '' : ' seen'}`}><StateIcon state={x.state === 'idle' ? 'done' : x.state} /></span><span className="fr-t">{x.quick!.text}</span>
        </button>
      ))}
      <button type="button" className="fr-row fr-old" onClick={() => { goFront(); useFront.setState({ page: 'earlier' }); }}><span className="fr-mark" /><span className="fr-t">Earlier</span></button>
    </nav>
  );
}
