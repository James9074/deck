// Something is asked on the front page: the page turns at once, and shows the session as soon as there is one.

import { appears, askOf, handOver, wordsOf } from '../dialogs/ask.ts';
import { api } from '../lib/api.ts';
import { clearDraft, draftOf, isEmpty, writeDraft, type Draft } from '../lib/drafts.ts';
import { dropSent, logSent, logState } from '../lib/sent.ts';
import { holdNew, hostOf, sessionOf, useDeck } from '../lib/store.ts';
import { layAsk, openAsk, useFront, type Starting } from './front.ts';

/** Its draft has the name no session has, on the machine it will be asked on. */
export const FRONT = 'front';
const LISTED_MS = 4000, HELD_MS = 3000;
const newId = (): string => (crypto.randomUUID ? crypto.randomUUID() : `n${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const nap = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
const change = (id: string, to: (s: Starting) => Starting | null): void => useFront.setState(f => ({ starting: f.starting.flatMap(s => (s.id === id ? to(s) ?? [] : [s])) }));
const onPage = (id: string): boolean => useFront.getState().showing === id && useDeck.getState().tab === 'front';

/** Asks what is in the field. */
export function askField(host: string): void {
  const said = draftOf(host, FRONT), a = askOf(said);
  if (a.empty || a.problem) return;
  clearDraft(host, FRONT);
  void ask(host, { text: said.text, attachments: said.attachments });
}

export async function ask(host: string, said: Pick<Draft, 'text' | 'attachments'>): Promise<void> {
  const { empty, problem, prompt } = askOf(said), id = newId(), text = wordsOf(said) || said.text.trim();
  if (empty || problem) return;
  useFront.setState(f => ({ starting: [{ id, host, text, at: Date.now(), said }, ...f.starting], showing: id, page: 'home', typing: false }));
  const start = hostOf(useDeck.getState(), host)?.info?.start, release = start ? holdNew(host, start) : () => {};
  const failed = (why: string): void => {
    logState(id, 'failed', why);
    if (onPage(id)) { change(id, s => ({ ...s, error: why })); return; }
    change(id, () => null);
    if (isEmpty(draftOf(host, FRONT))) writeDraft(host, FRONT, { text: said.text, attachments: said.attachments, caret: said.text.length });
    useDeck.getState().notify({ tone: 'bad', text: `That could not be asked: ${why}` });
  };
  try {
    logSent({ id, host, sid: FRONT, name: 'Front page', ts: Date.now(), text: said.text.trim(), files: said.attachments });
    const r = await api.spawn(host, { cwd: start ?? '~', prompt: prompt ?? '', trust: true, quick: text });
    if (!r.ok) return failed(r.message);
    const sid = r.sid ?? (await appears(host, r.shortId));
    if (!sid) return failed(`${r.shortId} has started, but it is not in the list`);
    if (prompt === undefined) { dropSent(id); void handOver(host, sid, said); } else logState(id, 'sent'); // with pictures it is a message like any other
    for (const until = Date.now() + LISTED_MS; Date.now() < until; await nap(60)) { const x = sessionOf(useDeck.getState(), host, sid); if (x && (x.quick || !r.quick)) break; }
    const here = onPage(id), shown = useFront.getState().showing === id;
    change(id, () => null);
    if (here) openAsk({ host, sid }); else if (shown) layAsk({ host, sid });
  } catch (e) { failed((e as Error).message); } finally { setTimeout(release, HELD_MS); }
}

/** It did not work: once more. */
export function askAgain(s: Starting): void { change(s.id, () => null); void ask(s.host, s.said); }
/** It did not work: the words go back into the field. */
export function dropStart(s: Starting): void {
  change(s.id, () => null);
  if (s.error && isEmpty(draftOf(s.host, FRONT))) writeDraft(s.host, FRONT, { text: s.said.text, attachments: s.said.attachments, caret: s.said.text.length });
}
