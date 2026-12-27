// A message from another session, or from an agent of this one: one row, with the whole of it in the Inspector. What it says is untrusted.

import { memo, useContext, useMemo } from 'react';
import type { Item, SessionSummary } from '@shared/types.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { CrewContext } from './agents.tsx';
import { useChat } from './ctx.ts';
import './message.css';

export type EventItem = Extract<Item, { k: 'event' }>;
type From = NonNullable<EventItem['from']>;

/** The session a message says it is from: by its name, else (it was renamed since) by the process it came from. */
export function senderOf(sessions: readonly SessionSummary[], m: Pick<EventItem, 'from' | 'ts'> | undefined, self: string): SessionSummary | undefined {
  const from = m?.from;
  if (!from || from.agentId) return undefined;
  const others = sessions.filter(s => s.sid !== self), named = from.name ? others.filter(s => (s.claudeName ?? s.name) === from.name) : [];
  return (from.pid ? (named.length ? named : others).find(s => s.pid === from.pid && s.startedAt <= m.ts) : undefined) ?? [...named].sort((a, b) => b.updatedAt - a.updatedAt)[0];
}
export function useSender(host: string, sid: string, m: EventItem | undefined): SessionSummary | undefined {
  const sessions = useDeck(s => hostOf(s, host)?.sessions);
  return useMemo(() => senderOf(sessions ?? [], m, sid), [sessions, m, sid]);
}
export const fromName = (from: From | undefined, label?: string): string => from?.name || label || (from?.agentId ? 'an agent' : 'another session');
export const openSender = (s: SessionSummary, beside: boolean): void => useDeck.getState().open({ type: 'chat', host: s.host, sid: s.sid }, beside ? 'beside' : 'focus');

const Letter = () => <svg className="cx-msg-i" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 4h12v8.5H2zM2.4 4.6L8 8.8l5.6-4.2" /></svg>;

export const MessageRow = memo(function MessageRow({ item }: { item: EventItem }) {
  const { host, sid, open } = useChat(), crew = useContext(CrewContext), sender = useSender(host, sid, item);
  const agentId = item.from?.agentId, agent = agentId ? crew.agent.get(agentId) : undefined, name = sender?.name ?? fromName(item.from, agent?.label), says = item.text;
  const go = sender ? (e: { shiftKey: boolean }) => openSender(sender, e.shiftKey) : agent ? () => open({ k: 'agent', agentId: agent.id }) : undefined;
  return (
    <div className="cx-line cx-msg">
      <Letter />
      <span className="cx-msg-who"><span className="cx-msg-l">Message from</span><span className="cx-msg-s">From</span>{go
        ? <button type="button" className="cx-msg-n ellipsis" title={sender ? `Open ${name}. Shift+click opens it beside` : `Open ${name}`} onClick={go}>{name}</button>
        : <b className="cx-msg-n ellipsis" title={agentId ? undefined : 'It is not in the list on this server'}>{name}</b>}</span>
      <button type="button" className="cx-line-main" data-open aria-label={`Message from ${name}: ${says}`} title={says ? `${says}\nClick for the whole message` : 'Click for the whole message'} onClick={() => open({ k: 'step', id: item.id })}><span className="ellipsis">{says}</span></button>
      <Icon name="chev" size={14} />
    </div>
  );
});
