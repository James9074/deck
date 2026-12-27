// Images by who made them. One cell per file at its newest version; what arrives while you look goes at the end.

import { memo, useMemo, useRef, useState } from 'react';
import type { MediaRef } from '@shared/types.ts';
import { when } from '../lib/format.ts';
import { Icon } from '../ui/Icon.tsx';
import { Thumb } from '../ui/Thumb.tsx';
import { useCrew, useMadeCalm, useSession, useSince, useSteady, type Crew, type Made } from './data.ts';
import { groupImages, inScope, isImage, scopeIds, type ImageCell, type ImageGroup } from './logic.ts';
import { useLevel, useNav } from './nav.ts';
import { More, Nothing, ViewFrame, Waiting } from './parts.tsx';

const scoped = (media: readonly MediaRef[], scope: ReadonlySet<string> | null): MediaRef[] => media.filter(m => isImage(m) && inScope(scope, m.source.agentId));
export const useImageCount = (made: Made, scope: ReadonlySet<string> | null): number => useMemo(() => new Set(scoped(made.media, scope).map(m => m.path ?? m.id)).size, [made.media, scope]);

const FEW = 48;
export function ImagesBody({ scope, made, crew }: { scope: ReadonlySet<string> | null; made: Made; crew: Crew }) {
  const nav = useNav(), { host, sid } = nav, session = useSession(host, sid), since = useSince(host, sid);
  const mine = useMemo(() => scoped(made.media, scope), [made.media, scope]);
  const first = useRef<Set<string> | null>(null); // what was there when this opened; the rest goes at the end
  if (made.loaded && !first.current) first.current = new Set(mine.map(m => m.id));
  const { groups, fresh: found } = useMemo(() => groupImages(mine, crew.agents, m => !first.current?.has(m.id) || (since.known && m.ts > since.at)), [mine, crew.agents, since]);
  const fresh = useSteady(useMemo(() => found.map(c => ({ ...c, id: c.key })), [found]));
  const items = useMemo(() => [...groups.flatMap(g => g.cells), ...fresh].map(c => c.media).sort((a, b) => a.ts - b.ts), [groups, fresh]);
  if (!made.loaded) return <Waiting rows={3} h={120} />;
  if (!groups.length && !fresh.length) return <Nothing>No images yet</Nothing>;
  const title = (g: ImageGroup) => (g.how === 'you' ? 'Sent by you' : g.how === 'seen' ? 'Seen on disk' : g.how === 'session' ? session?.name ?? 'This session' : g.agent?.label ?? 'Agent');
  return (
    <>
      {groups.map(g => (
        <section className="i-isec" key={g.key}>
          <h3>{g.agentId ? <button type="button" className="i-hlink" data-row onClick={() => nav.deeper({ k: 'agent', agentId: g.agentId! })}><span className="ellipsis">{title(g)}</span><Icon name="chev" size={13} /></button> : <span className="ellipsis">{title(g)}</span>}<span className="num i-quiet">{g.cells.length}</span></h3>
          <Grid cells={g.cells} items={items} host={host} />
        </section>
      ))}
      {fresh.length > 0 && <section className="i-isec" data-begin="true"><h3><span>New since {when(since.at)}</span><span className="num i-quiet">{fresh.length}</span></h3><Grid cells={fresh} items={items} host={host} /></section>}
    </>
  );
}
function Grid({ cells, items, host }: { cells: readonly ImageCell[]; items: MediaRef[]; host: string }) {
  const [room, setRoom] = useState(FEW), rest = cells.length - room;
  return <><div className="i-grid">{cells.slice(0, room).map(c => <Cell key={c.key} c={c} items={items} host={host} />)}</div>{rest > 0 && <More onClick={() => setRoom(n => n + 96)}>{rest} more</More>}</>;
}
const Cell = memo(function Cell({ c, items, host }: { c: ImageCell; items: MediaRef[]; host: string }) {
  const m = c.media;
  const of = m.version?.of ?? c.versions, n = m.version?.n ?? c.versions;
  const name = c.batch ? `${c.folder ?? ''}, ${c.batch.length} images` : m.name;
  const set = c.batch ?? items, at = set.findIndex(x => x.id === m.id);
  return (
    <figure className={c.batch ? 'i-cell batch' : 'i-cell'}>
      <Thumb host={host} media={m} items={set} index={Math.max(0, at)} size="tile" alt={name} />
      <figcaption><span className="ellipsis" title={m.path ?? m.name}>{name}</span><small className="num">{c.batch ? when(m.ts) : of > 1 ? `Version ${n} of ${of}` : m.how === 'read' ? `Read ${when(m.ts)}` : when(m.ts)}</small></figcaption>
    </figure>
  );
}, (a, b) => a.host === b.host && a.c.key === b.c.key && a.c.media === b.c.media && a.c.versions === b.c.versions && a.c.batch?.length === b.c.batch?.length && a.items === b.items);

export function ImagesView({ agentId, workflowId }: { agentId?: string; workflowId?: string }) {
  const { host, sid } = useNav(), crew = useCrew(host, sid), made = useMadeCalm(host, sid);
  const scope = useMemo(() => scopeIds({ agentId, workflowId }, crew.agents), [agentId, workflowId, crew.agents]);
  const of = agentId ? crew.byId.get(agentId)?.label : workflowId ? crew.flowById.get(workflowId)?.name : undefined;
  useLevel(of ? `Images by ${of}` : 'Images');
  return <ViewFrame ready={made.loaded} begin="mark" wide><ImagesBody scope={scope} made={made} crew={crew} /></ViewFrame>;
}
