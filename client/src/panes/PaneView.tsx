import type { Leaf } from '../lib/layout.ts';
import { hostOf, isAway, useDeck } from '../lib/store.ts';
import { Boundary, part } from '../ui/Boundary.tsx';
import { openSpawn } from '../app/overlays.ts';

const wait = <div className="empty" role="status">Loading</div>;
const ChatPane = part(() => import('./ChatPane.tsx'), m => m.default, { wait });
const TermPane = part(() => import('./TermPane.tsx'), m => m.default, { wait });
const ShellPane = part(() => import('./ShellPane.tsx'), m => m.default, { wait });
const FilePane = part(() => import('./FilePane.tsx'), m => m.default, { wait });
const InspectPane = part(() => import('./InspectPane.tsx'), m => m.default, { wait });

export interface PaneProps { leafId: string; focused: boolean; closable: boolean }

export function PaneView({ leaf, focused, closable }: { leaf: Leaf; focused: boolean; closable: boolean }) {
  const c = leaf.content, p: PaneProps = { leafId: leaf.id, focused, closable };
  const left = useDeck(s => s.hub && !!c && !hostOf(s, c.host));
  const gone = useDeck(s => { const h = s.tab === 'all' ? undefined : hostOf(s, s.tab); return h && isAway(h) ? h.name : ''; });
  const front = useDeck(s => s.tab === 'front');
  if (!c && front) return null; // its page is there (front/Front.tsx)
  if (!c) return <div className="empty"><p>{gone ? `${gone} is offline.` : 'Nothing open here yet.'}</p><button className="btn" onClick={() => openSpawn()}>New session</button></div>;
  if (left) return <div className="empty"><p>That server is not on this hub.</p><button className="btn" onClick={() => useDeck.getState().closeLeaf(leaf.id)}>Close</button></div>;
  return (
    <Boundary of={JSON.stringify(c)}>
      {c.type === 'chat' ? <ChatPane key={`${c.host}/${c.sid}`} front={front} host={c.host} sid={c.sid} agentId={c.agentId} {...p} />
        : c.type === 'term' ? <TermPane key={`${c.host}/${c.sid}`} host={c.host} sid={c.sid} {...p} />
        : c.type === 'shell' ? <ShellPane key={`${c.host}/${c.id}`} host={c.host} id={c.id} {...p} />
        : c.type === 'file' ? <FilePane key={`${c.host}/${c.path}`} host={c.host} path={c.path} {...p} />
        : <InspectPane key={`${c.host}/${c.sid}/${c.ref}`} host={c.host} sid={c.sid} inspectRef={c.ref} {...p} />}
    </Boundary>
  );
}
