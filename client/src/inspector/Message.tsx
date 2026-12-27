// A message from another session or an agent, whole. It is someone else's text: drawn as Claude's words are, never run.

import { useContext, type ReactNode } from 'react';
import type { ItemDetail } from '@shared/types.ts';
import { fromName, openSender, useSender, type EventItem } from '../chat/message.tsx';
import { when } from '../lib/format.ts';
import { closeInspector } from '../lib/inspect.ts';
import { Icon } from '../ui/Icon.tsx';
import { CopyButton } from './code.tsx';
import { NavCtx, useNav } from './nav.ts';
import { useCrew, type Asked } from './data.ts';
import { Boxes, Failed } from './parts.tsx';
import { Prose } from './Prose.tsx';

const WRAPPED = /^\s*(?:[^\n<]{0,200}\n)?\s*<(cross-session-message|agent-message)\b[^>]*>\n?([\s\S]*?)\n?<\/\1>/;
/** The words alone: some records have only the form in which Claude got them. */
export const bodyOf = (output: string): string => WRAPPED.exec(output)?.[2] ?? output;

/** Who it is from, in words. */
export function useWho(item: EventItem | undefined): string {
  const { host, sid } = useNav(), crew = useCrew(host, sid), id = item?.from?.agentId, sender = useSender(host, sid, item);
  return item ? sender?.name ?? fromName(item.from, id ? crew.byId.get(id)?.label : undefined) : '';
}

export function MessageHead({ item, body }: { item: EventItem; body: string }): ReactNode {
  const nav = useContext(NavCtx)!, { host, sid } = nav, crew = useCrew(host, sid), sender = useSender(host, sid, item), id = item.from?.agentId, agent = id ? crew.byId.get(id) : undefined;
  return (
    <div className="insp-status">
      <span className="num">{when(item.ts)}</span><span className="i-sp" />
      {body && <CopyButton text={() => body} label="Copy the message" />}
      {sender && <button type="button" className="i-minib" title="Open the session that sent it. Shift+click opens it beside" onClick={e => { const beside = e.shiftKey; closeInspector(() => openSender(sender, beside)); }}><Icon name="chev" size={13} />Open session</button>}
      {agent && <button type="button" className="i-minib" title="Open the agent that sent it" onClick={() => nav.deeper({ k: 'agent', agentId: agent.id })}><Icon name="agents" size={13} />Open agent</button>}
    </div>
  );
}

export function MessageBody({ item, d }: { item: EventItem; d: Asked<ItemDetail> }) {
  const body = d.data ? bodyOf(d.data.output) : '';
  if (d.data) return <><div className="i-words"><Prose md={body || item.text} breaks /></div>{d.data.outputTruncated && <p className="i-quiet">The record kept only the first part</p>}</>;
  if (d.loading) return <Boxes rows={4} h={18} />;
  return <><p className="i-told">{item.text}</p><Failed again={d.again}>{d.gone ? 'The whole message is no longer here' : d.error}</Failed></>;
}
