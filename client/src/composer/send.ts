// Sending. One message at a time per session, never again by itself: only what certainly did not arrive is sent once more (lib/api.ts).

import { canSend, composerMode, liveAttachments, serialize } from '@shared/composer.ts';
import type { SessionSummary } from '@shared/types.ts';
import { openShell } from '../app/overlays.ts';
import { api, ApiError } from '../lib/api.ts';
import { acceptPending, clearDraft, draftOf, dropPending, editPending, failPending, isEmpty, keyOf, pendingOf, queueFor, rememberShell, startPending, writeDraft, type DraftAttachment, type PendingMessage } from '../lib/drafts.ts';
import { hostOf, sessionOf, setArchived, useDeck } from '../lib/store.ts';
import { renameSession } from '../ui/Rename.tsx';
import { blamed, inOrder, kindOf, renameIn, sendError } from './model.ts';
import { addNote, clearNotes } from './notes.ts';

export const hostName = (host: string): string => hostOf(useDeck.getState(), host)?.name ?? host;
const newId = (): string => (crypto.randomUUID ? crypto.randomUUID() : `m${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const inFlight = (host: string, sid: string): boolean => pendingOf(host, sid).some(p => p.inFlight);

export async function sendDraft(session: SessionSummary): Promise<void> {
  const { host, sid } = session, key = keyOf(host, sid), o = inOrder(draftOf(host, sid).text, draftOf(host, sid).attachments);
  if (inFlight(host, sid)) return;
  const to = renameIn(o.text);
  if (to && !liveAttachments(o.text, o.files).length) { // its server keeps the name, also where Claude does not know the command
    clearDraft(host, sid); clearNotes(key);
    if (!await renameSession(host, sid, session.name, to) && isEmpty(draftOf(host, sid))) writeDraft(host, sid, { text: o.text });
    return;
  }
  const s = serialize(o.text, o.files);
  if (!canSend(s)) { if (s.problems[0]) addNote(key, s.problems[0]); return; }
  clearNotes(key);
  const d = o.text === draftOf(host, sid).text ? draftOf(host, sid) : writeDraft(host, sid, { text: o.text, attachments: o.files });
  const files = liveAttachments(d.text, d.attachments) as DraftAttachment[];
  const p = startPending(host, sid, { id: newId(), segments: s.segments, mode: s.mode, command: composerMode(d.text) === 'command', attachments: files });
  try {
    const request = { mode: s.mode, segments: s.segments, clientId: p.id, trust: true }, asleep = kindOf(session) === 'dark';
    let r = await api.send(host, sid, request);
    // Claude asked something before it went on, so nothing was typed. The person answers it in a shell; then it is awake, and the message is sent.
    if (!r.ok && r.error === 'blocked' && asleep && r.certain !== false && !isAwake(host, sid)) {
      if (await wakeAsked(session) && await awake(host, sid)) r = await api.send(host, sid, { ...request, clientId: newId() });
    }
    if (r.ok) {
      acceptPending(host, sid, p.id, r.queued, {}); // Claude counts through the whole session; here a message keeps its own numbers
      const x = sessionOf(useDeck.getState(), host, sid); if (x?.archivedAt !== undefined) void setArchived(x, false, true); // written to: it is back
    } else fail(p, host, sid, sendError(r.error, { host: hostName(host), name: blamed(files, r.message), message: r.message, certain: r.certain }), r.message);
  } catch (e) {
    fail(p, host, sid, e instanceof ApiError && e.code === 'host-offline' ? `${hostName(host)} is offline. Your draft stays here` : (e as Error).message);
  }
}
const isAwake = (host: string, sid: string): boolean => { const x = sessionOf(useDeck.getState(), host, sid); return x?.kind === 'background' && x.attachable; };
/** The person answers Claude in a shell, which shows itself. */
async function wakeAsked(session: SessionSummary, asking?: (shell: string) => void): Promise<boolean> {
  const { host, sid, shortId } = session;
  if (!shortId || !/^[0-9a-f]{8}$/.test(shortId)) return false;
  const { startAsked } = await import('../terminal/asked.ts');
  return !!await startAsked({ host, cwd: session.startCwd ?? session.cwd, command: `claude attach ${shortId}`, found: () => (isAwake(host, sid) ? sessionOf(useDeck.getState(), host, sid) : undefined), open: false, onShell: asking });
}
async function awake(host: string, sid: string): Promise<boolean> {
  for (const until = Date.now() + 40_000; !isAwake(host, sid) && Date.now() < until;) await new Promise(f => setTimeout(f, 250));
  return isAwake(host, sid);
}
function fail(p: PendingMessage, host: string, sid: string, why: string, detail?: string): void {
  const back = failPending(host, sid, p.id, why);
  if (back || !pendingOf(host, sid).some(x => x.id === p.id)) addNote(keyOf(host, sid), why, 'bad', detail); // otherwise the row beside the box says it
}

/** Tell Claude to take what it has queued now. Types nothing: the messages are in Claude's queue already. True: it was told, and takes them when it can. */
export async function sendNow(host: string, sid: string, id: string): Promise<boolean> {
  const still = (): boolean => queueFor(host, sid).some(q => q.id === id), note = (text: string, detail?: string): void => { if (still()) addNote(keyOf(host, sid), text, 'bad', detail, true); };
  try {
    const r = await api.send(host, sid, { mode: 'message', segments: [], clientId: id, now: true });
    if (r.ok) { if (!r.queued) for (const q of pendingOf(host, sid)) { if (q.state === 'queued' && !q.itemId) editPending(host, sid, q.id, { state: 'sending', accepted: Date.now() }); } return true; }
    if (r.error === 'not-accepted') await new Promise(f => setTimeout(f, 1500)); // taken at that very moment: then it leaves the queue here too
    note(sendError(r.error, { host: hostName(host), message: r.message, certain: r.certain }), r.message);
  } catch (e) { note((e as Error).message); }
  return false;
}

/** Claude is busy: the command goes to a shell in the same folder instead. */
export function runInShell(session: SessionSummary): void {
  const { host, sid } = session, s = serialize(draftOf(host, sid).text, draftOf(host, sid).attachments);
  if (s.problems.length) { addNote(keyOf(host, sid), s.problems[0]!); return; }
  const command = s.segments.map(x => (x.t === 'text' || x.t === 'paste' ? x.text : '')).join('');
  rememberShell(host, sid, command);
  openShell({ host, cwd: session.cwd, ...(command ? { command } : {}) });
  clearDraft(host, sid);
}

/* ---------------------------------------------------------------- waking */

/**
 * Resume a dark session, or continue one that has no background process. Opens the copy when Claude had to start one. Where Claude has more
 * to ask about the folder than whether it is trusted, the person answers it in a shell, which `asking` is told of. False: nothing was started, and that was their answer.
 */
export async function background(session: SessionSummary, asking?: (shell: string) => void): Promise<boolean> {
  const { host, sid } = session, deck = useDeck.getState();
  if (kindOf(session) === 'dark') {
    const r = await api.wake(host, sid).catch((e: unknown) => { if (e instanceof ApiError && (e.status === 404 || e.status === 501)) return null; throw e; }); // an older server: as before
    if (r?.ok) return true;
    if (r?.error === 'blocked') return wakeAsked(session, asking);
    if (r) throw new Error(sendError(r.error, { host: hostName(host), message: r.message }));
  }
  const r = await api.act(host, sid, 'background', { trust: true });
  if (!r.ok && r.error === 'untrusted') {
    const { newHere, startAsked } = await import('../terminal/asked.ts'), live = session.kind === 'interactive';
    const awake = (): SessionSummary | undefined => { const s = sessionOf(useDeck.getState(), host, sid); return s?.kind === 'background' && s.attachable ? s : undefined; };
    return !!await startAsked({ host, cwd: r.folder ?? session.cwd, command: `claude --bg --resume ${sid}`, found: live ? newHere(host, session.cwd) : awake, open: live, onShell: asking });
  }
  if (!r.ok) throw new Error(r.message || `Couldn’t reach Claude on ${hostName(host)}`);
  const id = /\b[0-9a-f]{8}\b/.exec(r.message ?? '')?.[0];
  if (session.kind !== 'interactive' && (!id || session.shortId === id || sid.startsWith(id))) return true; // the same session, awake again
  const until = Date.now() + 15_000;
  const copy = (): SessionSummary | undefined => hostOf(useDeck.getState(), host)?.sessions.find(x => x.sid !== sid && x.kind === 'background' && (id ? x.shortId === id || x.sid.startsWith(id) : x.startedAt > Date.now() - 20_000 && x.cwd === session.cwd));
  while (!copy() && Date.now() < until) await new Promise(f => setTimeout(f, 400));
  const c = copy();
  if (c) deck.open({ type: 'chat', host, sid: c.sid }, 'focus'); else if (r.message) deck.notify({ tone: 'info', text: r.message });
  return true;
}

export const discard = (host: string, sid: string, id: string): void => dropPending(host, sid, id);
