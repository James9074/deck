// At the end of a turn, in the room beside the message that follows it: a new session that goes on from there.

import { useCallback } from 'react';
import { fork, forkKey, useForking } from '../dialogs/fork.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { useChat } from './ctx.ts';

export function ForkHere({ at }: { at: string }) {
  const { host, sid } = useChat(), mine = useForking(s => s.at === forkKey(host, sid, at)), any = useForking(s => s.at !== null), go = useCallback(() => void fork(host, sid, at), [host, sid, at]);
  return <button type="button" className={`cx-fork${mine ? ' on' : ''}`} disabled={any} aria-label="Fork from here" title="Fork from here: a new session with everything up to this point" onClick={go}>{mine ? <StateIcon state="working" title="Forking" /> : <Icon name="branch" size={14} />}</button>;
}
