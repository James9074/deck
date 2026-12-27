// What a new session is asked, before there is one: a draft like any other, under a name no session has, on the server it will start on.

import { composerMode, findTokens, isLongPaste, liveAttachments, serialize } from '@shared/composer.ts';
import type { SessionSummary } from '@shared/types.ts';
import { sendDraft } from '../composer/send.ts';
import { clearDraft, draftOf, isEmpty, writeDraft, type Draft } from '../lib/drafts.ts';
import { homeHost, hostOf, isOnline, sessionOf, useDeck, type HostEntry } from '../lib/store.ts';

export const NEW = 'new';
const MOST = 100_000; // bytes; the server takes no more with the command

/** `prompt` goes with the command. Without one, it has pictures, files or a long paste: it is sent like any message, once the session runs. */
export function askOf(d: Pick<Draft, 'text' | 'attachments'>): { empty: boolean; prompt?: string; problem?: string } {
  if (composerMode(d.text) === 'shell') return { empty: false, problem: 'A session starts with a message, not with a command' };
  const s = serialize(d.text, d.attachments), words = s.segments.map(x => (x.t === 'text' || (x.t === 'paste' && !isLongPaste(x.text)) ? x.text : null));
  const prompt = words.includes(null) ? undefined : words.join('').trim();
  return { empty: !s.segments.length && !s.problems.length, ...(s.problems[0] ? { problem: s.problems[0] } : {}), ...(prompt !== undefined && new TextEncoder().encode(prompt).length <= MOST ? { prompt } : {}) };
}

/** The server it starts on: the one that is wanted, or the one something was typed for and not sent, or else the first that is online. */
export function startOn(hosts: HostEntry[], want?: string, last?: string): string {
  const on = (id?: string): string | undefined => (id && hosts.some(h => h.id === id && isOnline(h)) ? id : undefined);
  const typed = want ? undefined : hosts.find(h => isOnline(h) && !isEmpty(draftOf(h.id, NEW)))?.id;
  return on(want) ?? typed ?? on(homeHost({ hosts })) ?? on(last) ?? hosts.find(isOnline)?.id ?? want ?? hosts[0]?.id ?? '';
}

/** The words, without what stands in them for a picture or a file. */
export const wordsOf = (d: Pick<Draft, 'text' | 'attachments'>, drop: (a: Draft['attachments'][number]) => boolean = () => true): string => findTokens(d.text, d.attachments).filter(t => t.attachment && drop(t.attachment as Draft['attachments'][number])).reverse().reduce((x, t) => x.slice(0, t.start) + x.slice(t.end), d.text).replace(/ {2,}/g, ' ').trim();

/** Another server was picked. Words and pasted text come along; pictures and files are on the server they were given to. True when some stay. */
export function moveAsk(from: string, to: string, key = NEW): boolean {
  const d = draftOf(from, key), there = draftOf(to, key);
  if (from === to || isEmpty(d)) return false;
  const files = (liveAttachments(d.text, d.attachments) as Draft['attachments']).some(a => a.kind !== 'paste');
  if (!files) { if (!there.attachments.length) { writeDraft(to, key, { text: d.text, attachments: d.attachments, caret: d.caret }); clearDraft(from, key); } return false; }
  if (isEmpty(there)) {
    const text = wordsOf(d, a => a.kind !== 'paste');
    writeDraft(to, key, { text, attachments: d.attachments.filter(a => a.kind === 'paste'), caret: text.length });
  }
  return true;
}

/** Something else is to be asked too, e.g. what was shared to the deck. What is there already stays. */
export function addAsk(host: string, text: string): void {
  const d = draftOf(host, NEW), t = text.trim();
  if (!t || d.text.includes(t)) return;
  const all = d.text.trim() ? `${d.text.trimEnd()}\n\n${t}` : t;
  writeDraft(host, NEW, { text: all, caret: all.length });
}

/** The new session joins the list within a second or two. */
export async function appears(host: string, shortId: string): Promise<string | undefined> {
  for (let i = 0; i < 50; i++) {
    const s = hostOf(useDeck.getState(), host)?.sessions.find(x => x.shortId === shortId || x.sid.startsWith(shortId));
    if (s) return s.sid;
    await new Promise(r => setTimeout(r, 200));
  }
  return undefined;
}

/** The session is there: what it is asked goes into its own box, and is sent as soon as it takes messages. It stays in the box if it never does. */
export async function handOver(host: string, sid: string, d: Pick<Draft, 'text' | 'attachments'>): Promise<void> {
  writeDraft(host, sid, { text: d.text, attachments: d.attachments, caret: d.text.length });
  const now = (): SessionSummary | undefined => sessionOf(useDeck.getState(), host, sid);
  for (const until = Date.now() + 40_000; Date.now() < until && !now()?.attachable;) await new Promise(f => setTimeout(f, 250));
  const s = now();
  if (s?.attachable) await sendDraft(s); else useDeck.getState().notify({ tone: 'bad', text: 'The session has started. Your message is in its box, not sent yet' });
}
