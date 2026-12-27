// A session: its conversation and composer, or its terminal in their place. The chat stays mounted behind the terminal, so scroll,
// draft and everything loaded are there when you come back.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AgentFoot, useAgentHere, type AgentHere } from '../chat/AgentBar.tsx';
import { ChatContext, type Chat } from '../chat/ctx.ts';
import { ChatStream, type StreamHandle } from '../chat/ChatStream.tsx';
import { registerChat } from '../chat/handles.ts';
import { PromptBar } from '../chat/Prompt.tsx';
import { PaneHeader } from '../chat/PaneHeader.tsx';
import { Asked, AskHead, AskSide, AskTail } from '../front/Ask.tsx';
import { Strip } from '../chat/Tasks.tsx';
import { Composer } from '../composer/Composer.tsx';
import { useLive } from '../lib/feeds.ts';
import { inspect, type Target } from '../lib/inspect.ts';
import { paneKeys } from '../lib/keys.ts';
import { leaveAgent } from '../lib/nav.ts';
import { hostOf, isHere, sessionOf, useDeck } from '../lib/store.ts';
import { useAtLeast, usePhone } from '../lib/viewport.ts';
import { canListen, dictate } from '../voice/voice.ts';
import { part } from '../ui/Boundary.tsx';
import type { PaneProps } from './PaneView.tsx';
import '../styles/chat.css';

const SessionTerminal = part(() => import('../terminal/SessionTerminal.tsx'), m => m.SessionTerminal, { wait: <div className="empty" role="status">Attaching</div> });

const WIDE = 760; // the line about now has room for what is in flight, the header for the place beside the name, and text for a picture beside it
const HIGH = 880; // a laptop's window has less, a large screen more

/** What the rows of an agent's conversation open is that agent's. */
function within(agentId: string, t: Target): Target {
  if ((t.k === 'step' || t.k === 'steps' || t.k === 'command' || t.k === 'changes' || t.k === 'images') && !t.agentId) return { ...t, agentId };
  return t.k === 'turn' || t.k === 'model' || t.k === 'session' ? { k: 'agent', agentId } : t;
}
interface AgentPart { agentId: string; at: AgentHere }
function WithAgent({ host, sid, agentId, children }: { host: string; sid: string; agentId: string; children: (a: AgentPart) => React.ReactNode }) {
  const at = useAgentHere(host, sid, agentId);
  return children({ agentId, at });
}

export default function ChatPane({ host, sid, agentId, leafId, focused, closable, front }: PaneProps & { host: string; sid: string; agentId?: string; front?: boolean /* on the front page */ }) {
  const session = useDeck(s => sessionOf(s, host, sid));
  const hostName = useDeck(s => hostOf(s, host)?.name ?? host);
  const online = useDeck(s => { const h = hostOf(s, host); return !!h && isHere(h); });

  // Looking must never wake a session: the live channel keeps an attachment, so it is only for one that is already running.
  const live = useLive(host, sid, !!session && session.pid !== undefined && session.kind === 'background');

  const [termOn, setTerm] = useState(false), term = termOn && !agentId; // an agent has none: the session's is there again after it
  const stream = useRef<StreamHandle>(null), agentStream = useRef<StreamHandle>(null), chat = useRef<HTMLDivElement>(null), root = useRef<HTMLDivElement>(null);
  const wide = useAtLeast(root, 'clientWidth', WIDE), high = useAtLeast(root, 'clientHeight', HIGH), rows = useDeck(s => s.prefs.rows), tidy = rows === 'compact' || (rows === 'auto' && !high), merged = wide && tidy; // what is around the conversation takes fewer rows
  const beside = useDeck(s => s.prefs.pictures === 'beside') && wide && !front, phone = usePhone(), asked = front ? session?.quick?.text : undefined, lead = useMemo(() => asked && <Asked text={asked} />, [asked]);
  const tail = useCallback((said: string) => { const x = sessionOf(useDeck.getState(), host, sid); return x && <AskTail session={x} said={said} />; }, [host, sid]);
  const [slot, setSlot] = useState<HTMLElement | null>(null), [agentSlot, setAgentSlot] = useState<HTMLElement | null>(null);
  const runs = !!session && session.kind === 'background' && session.pid !== undefined, asleep = !!session && session.kind === 'background' && !runs;

  const open = useCallback((t: Target) => inspect(leafId, host, sid, t), [leafId, host, sid]);
  const terminal = useCallback(() => setTerm(true), []);
  const openAgent = useCallback((id: string) => useDeck.getState().setContent(leafId, { type: 'chat', host, sid, agentId: id }), [leafId, host, sid]);
  const toSession = useCallback(() => leaveAgent(leafId), [leafId]);
  const place = useMemo<Chat>(() => ({ host, sid, leafId, open, terminal, agentId, openAgent }), [host, sid, leafId, open, terminal, agentId, openAgent]);
  const placeIn = useMemo<Chat>(() => (agentId ? { ...place, open: t => open(within(agentId, t)) } : place), [place, open, agentId]);

  /* The session's own conversation stays behind an agent's: the place in it, the draft, what was loaded. */
  const [main, setMain] = useState(!agentId), agentNow = useRef(agentId);
  if (!agentId && !main) setMain(true);
  agentNow.current = agentId;
  const was = useRef(agentId);
  useEffect(() => { // whoever was in what has gone is in what has come
    if (was.current === agentId) return;
    was.current = agentId;
    if (!root.current?.contains(document.activeElement) && document.activeElement !== document.body) return;
    (agentId ? agentStream : stream).current?.focus();
  }, [agentId]);
  /** In the session's conversation, when that is there. */
  const inMain = useCallback((fn: () => void) => {
    if (agentNow.current) leaveAgent(leafId);
    let n = 0;
    const go = () => { if (!agentNow.current && stream.current) fn(); else if (++n < 60) setTimeout(go, 40); };
    go();
  }, [leafId]);

  const write = useCallback(() => inMain(() => requestAnimationFrame(() => chat.current?.querySelector<HTMLElement>('.comp textarea, textarea')?.focus({ preventScroll: true }))), [inMain]);
  const back = useCallback(() => { setTerm(false); requestAnimationFrame(() => { if (root.current && !root.current.contains(document.activeElement)) stream.current?.focus(); }); }, []);
  const toggle = useCallback(() => { if (term) back(); else if (runs || asleep) setTerm(true); }, [term, runs, asleep, back]);

  useEffect(() => registerChat(host, sid, {
    leafId,
    goToItem: (id, o) => inMain(() => stream.current?.goToItem(id, o)),
    goToPrompt: () => { if (agentNow.current) { leaveAgent(leafId); return false; } return stream.current?.goToPrompt() ?? false; },
    focusComposer: write,
    showTerminal: setTerm,
  }), [host, sid, leafId, write, inMain]);

  const around = useRef<{ prev?: string; next?: string }>({});
  useEffect(() => {
    if (!focused) return;
    const on = (k: string, e: KeyboardEvent): boolean => {
      if (k === 'toggle-terminal') { if (agentId) inMain(toggle); else toggle(); return true; }
      if (term || e.shiftKey) return false;
      const s = agentId ? agentStream : stream;
      if (agentId) switch (k) {
        case 'Escape': toSession(); return true;
        case 'p': case 'n': { const to = k === 'p' ? around.current.prev : around.current.next; if (to) openAgent(to); return true; }
        case 'c': open({ k: 'changes', agentId }); return true;
        case 'm': open({ k: 'images', agentId }); return true;
      }
      switch (k) {
        case 'r': write(); return true;
        case 'v': if (!useDeck.getState().voice || !canListen()) return false; inMain(() => void dictate({ host, sid })); return true;
        case 'y': inMain(() => stream.current?.goToPrompt()); return true;
        case 't': open({ k: 'session', tab: 'turns' }); return true;
        case 'a': open({ k: 'agents' }); return true;
        case 'c': open({ k: 'changes' }); return true;
        case 'm': open({ k: 'images' }); return true;
        case 'ArrowDown': case 'j': s.current?.move(1); return true;
        case 'ArrowUp': case 'k': s.current?.move(-1); return true;
      }
      return false;
    };
    paneKeys.set(leafId, on);
    return () => { if (paneKeys.get(leafId) === on) paneKeys.delete(leafId); };
  }, [focused, leafId, term, toggle, write, open, agentId, toSession, openAgent, inMain]);

  const name = session?.name ?? 'Session', strip = (agent: boolean) => session && session.kind !== 'ended' && <Strip key={`${host}/${sid}`} session={session} agent={agent} slot={agent ? agentSlot : slot} />;
  const header = (a?: AgentPart) => <PaneHeader host={host} sid={sid} leafId={leafId} closable={closable} session={session} hostName={hostName} term={term} onTerm={toggle} open={open} agent={a} onBack={toSession} />;
  return (
    <div className={`chat${wide ? ' wide' : ''}${tidy ? ' tidy' : ''}`} ref={root}>
      <ChatContext.Provider value={place}>
        {!agentId && (front ? <AskHead /> : header())}
        {front && !phone && !agentId && <AskSide sid={sid} />}
        <div className="chat-in" ref={chat} hidden={term || !!agentId}>
          {main && <ChatStream ref={stream} host={host} sid={sid} leafId={leafId} session={session} hostName={hostName} online={!!online} live={live} focused={focused && !agentId} shown={!term && !agentId} beside={beside} slot={merged ? setSlot : undefined} tail={front ? tail : undefined} lead={lead} />}
          {main && strip(false)}
          {main && session && <Composer host={host} session={session} live={live} leafId={leafId} focused={focused && !agentId} tidy={tidy && !front} front={front} />}
        </div>
        {agentId && (
          <WithAgent host={host} sid={sid} agentId={agentId}>
            {a => {
              around.current = { prev: a.at.prev, next: a.at.next };
              return (
                <>
                  {header(a)}
                  <div className="chat-in" hidden={term}>
                    <ChatContext.Provider value={placeIn}><ChatStream key={agentId} ref={agentStream} host={host} sid={sid} agentId={agentId} leafId={leafId} session={session} hostName={hostName} online={!!online} live={null} focused={focused} shown={!term} beside={beside} slot={merged ? setAgentSlot : undefined} /></ChatContext.Provider>
                    <PromptBar host={host} sid={sid} />
                    {strip(true)}
                    <AgentFoot at={a.at} name={name} onBack={toSession} onAgent={openAgent} />
                  </div>
                </>
              );
            }}
          </WithAgent>
        )}
        {term && session && <div className="chat-term"><SessionTerminal host={host} session={session} leafId={leafId} onBack={back} wake /></div>}
      </ChatContext.Provider>
    </div>
  );
}
