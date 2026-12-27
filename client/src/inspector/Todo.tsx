// The list Claude keeps of what it is doing, as a tab: what is being done, what comes next, and what is done, folded.

import { useEffect, useReducer, useState } from 'react';
import type { SessionSummary, TaskCount, TaskItem } from '@shared/types.ts';
import { api } from '../lib/api.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import { Nothing, Waiting } from './parts.tsx';
import '../chat/tasks.css';

const held = new Map<string, { rev: string; tasks: TaskItem[] }>(), KEEP = 60;
function useList(host: string, sid: string, rev: string): { tasks?: TaskItem[]; bad: string; again(): void } {
  const key = `${host}/${sid}`, [n, again] = useReducer((x: number) => x + 1, 0), [bad, setBad] = useState('');
  useEffect(() => {
    if (held.get(key)?.rev === rev) return;
    let on = true;
    api.tasks(host, sid).then(tasks => { held.delete(key); held.set(key, { rev, tasks }); if (held.size > KEEP) held.delete(held.keys().next().value!); if (on) { setBad(''); again(); } }, (e: unknown) => { if (on) setBad((e as Error).message); });
    return () => { on = false; };
  }, [key, rev, n]); // eslint-disable-line react-hooks/exhaustive-deps
  return { tasks: held.get(key)?.tasks, bad, again };
}

/** What is being done, what comes next, and what is done. */
export function inOrder(tasks: readonly TaskItem[]): { open: TaskItem[]; done: TaskItem[] } {
  return { open: [...tasks.filter(t => t.state === 'doing'), ...tasks.filter(t => t.state === 'todo')], done: tasks.filter(t => t.state === 'done') };
}
/** On the tab: how many are open. A list that is done is there without a number. */
export const todoTab = (c: TaskCount | undefined): number | true => (!c?.total ? 0 : c.total - c.done || true);

export function TodoBody({ s }: { s: SessionSummary }) {
  const { tasks, bad, again } = useList(s.host, s.sid, s.tasks?.rev ?? '');
  if (!tasks) return bad ? <p className="tl-bad" role="alert">{bad} <button type="button" className="btn" onClick={again}>Try again</button></p> : <Waiting />;
  return tasks.length ? <List tasks={tasks} /> : <Nothing>Nothing on its list</Nothing>;
}

export function List({ tasks }: { tasks: TaskItem[] }) {
  const { open, done } = inOrder(tasks), [past, setPast] = useState(false), byId = new Map(tasks.map(t => [t.id, t]));
  return (
    <ul className="tl-ul tl-tab" aria-label="To-do list">
      {open.map(t => <Row key={t.id} t={t} after={t.after?.map(x => byId.get(x)?.text).filter(x => x !== undefined)} />)}
      {done.length > 0 && <li><button type="button" className="tl-past" data-row aria-expanded={past} onClick={() => setPast(!past)}><StateIcon state="done" title="Done" /><span>{done.length.toLocaleString('en-US')} done</span><span className={`cx-fold-chev${past ? ' open' : ''}`}><Icon name="chev" size={13} /></span></button></li>}
      {past && done.map(t => <Row key={t.id} t={t} />)}
    </ul>
  );
}

function Row({ t, after }: { t: TaskItem; after?: string[] }) {
  const [more, setMore] = useState(false);
  const inner = <><StateIcon state={t.state === 'doing' ? 'working' : t.state} title={t.state === 'done' ? 'Done' : t.state === 'doing' ? 'Doing' : 'To do'} /><span>{t.text}{t.by && <small>{t.by}</small>}{!!after?.length && <small>Waits for {after[0]}{after.length > 1 ? ` and ${after.length - 1} more` : ''}</small>}</span></>;
  return (
    <li className={`t-${t.state}`}>
      {t.more ? <button type="button" className="tl-r" data-row aria-expanded={more} onClick={() => setMore(!more)}>{inner}<span className={`cx-fold-chev${more ? ' open' : ''}`}><Icon name="chev" size={13} /></span></button> : <div className="tl-r">{inner}</div>}
      {more && <p className="tl-more">{t.more}</p>}
    </li>
  );
}
