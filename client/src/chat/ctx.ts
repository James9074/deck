// Where a row of the chat lives, and what it can open.
import { createContext, useContext } from 'react';
import type { Target } from '../lib/inspect.ts';

export interface Chat {
  host: string; sid: string; leafId: string;
  open(t: Target): void; // beside the chat; the same thing again closes it
  terminal(): void; // the session's terminal, in this pane
  agentId?: string; // the agent whose conversation this pane shows
  openAgent(agentId: string): void; // an agent's conversation, in this pane
}
const NONE: Chat = { host: '', sid: '', leafId: '', open: () => {}, terminal: () => {}, openAgent: () => {} };
export const ChatContext = createContext<Chat>(NONE);
export const useChat = (): Chat => useContext(ChatContext);
