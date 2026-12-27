// What the composer decides. Pure: no DOM, no network.

import { composerMode, findTokens, type Attachment, type AttachmentKind } from '@shared/composer.ts';
import type { CommandInfo, LiveState, SendError, SessionSummary } from '@shared/types.ts';
import { GRACE_MS } from '../lib/store.ts';

export const MAX_BYTES = 25 * 1024 * 1024;

/* ------------------------------------------------------------------ state */

export type Kind = 'readonly' | 'dark' | 'live';
/** Interactive sessions belong to their terminal and ended ones have no process. A background session without one is dark: sending wakes it. */
export function kindOf(s: Pick<SessionSummary, 'kind' | 'pid'>): Kind { return s.kind !== 'background' ? 'readonly' : s.pid ? 'live' : 'dark'; }

/** True while the live screen, or the session list when there is no live screen, says a prompt is open. A digit could approve something. */
export function isWaiting(s: Pick<SessionSummary, 'state' | 'needs' | 'kind' | 'pid'>, live: LiveState | null): boolean {
  if (kindOf(s) !== 'live') return false;
  if (live?.prompt) return true;
  if (s.state !== 'needs') return false;
  return s.needs?.kind !== 'input' || live?.attach !== 'ready'; // a question asked in plain words is answered by typing
}
/** The name in "/rename name". */
export const renameIn = (text: string): string | undefined => /^\/rename[ \t]+(\S[^\n]*?)\s*$/.exec(text.trim())?.[1];

export function isBusy(s: Pick<SessionSummary, 'state' | 'kind' | 'pid'>, live: LiveState | null): boolean {
  return kindOf(s) === 'live' && (live?.attach === 'ready' && live.busy !== undefined ? live.busy : s.state === 'working');
}

export type Block = 'offline' | 'waiting' | 'shell-busy' | 'sending' | 'uploading' | 'problem' | 'empty';
export interface Gate { block: Block | null; label: string; text: string; tone: 'quiet' | 'need' | 'bad' }
export interface GateInput {
  mode: 'message' | 'shell'; busy: boolean; waiting: boolean; online: boolean; downMs: number; sending: boolean; uploads: number;
  problem?: string; empty: boolean; hostName: string; connecting: boolean; attachFailed: boolean;
}

/** What the button says, whether it works, and the one line of text beside it. First that applies. */
export function gate(g: GateInput): Gate {
  const label = g.uploads ? `Uploading ${g.uploads}` : g.sending ? 'Sending' : g.mode === 'shell' ? 'Run' : g.busy ? 'Queue' : 'Send';
  const off = (block: Block, text = '', tone: Gate['tone'] = 'quiet'): Gate => ({ block, label, text, tone });
  const unreached = g.attachFailed ? `Couldn’t reach Claude on ${g.hostName}` : '';
  if (!g.online) return off('offline', g.downMs >= GRACE_MS ? `${g.hostName} is offline. Your draft stays here` : '', 'bad'); // a restart takes a moment: say nothing yet
  if (g.waiting) return off('waiting', g.empty ? '' : 'Answer the prompt first. Your draft stays here', 'need');
  if (g.mode === 'shell' && g.busy) return off('shell-busy', 'Claude is busy.');
  if (g.sending) return off('sending', g.connecting ? 'Connecting to Claude' : '');
  if (g.uploads) return off('uploading');
  if (g.empty) return off('empty', unreached, 'bad');
  if (g.problem) return off('problem', g.problem.startsWith('[') ? '' : g.problem, 'bad'); // the strip says what is wrong with an attachment
  return { block: null, label, text: unreached, tone: 'bad' };
}

/* ------------------------------------------------------------------- copy */

export const PERHAPS = 'It may have arrived: look before you send it again';
export function sendError(error: SendError, o: { host: string; name?: string; message?: string; certain?: boolean }): string {
  if (o.certain === false) return error === 'gone' ? `This session has ended. ${PERHAPS}` : `Claude hasn’t shown that it took the message. ${PERHAPS}`;
  switch (error) {
    case 'not-attachable': return 'You can’t type into this session from here';
    case 'attach-failed': return `Couldn’t reach Claude on ${o.host}`;
    case 'blocked': return 'Claude is waiting for an answer. Nothing was sent';
    case 'box-busy': return /earlier message/.test(o.message ?? '') ? 'An earlier message is still in Claude’s own box. Open the terminal to send or clear it' : 'Someone is typing in the terminal. Nothing was sent';
    case 'paste-failed': return `${o.name ?? 'An attachment'} didn’t attach. Check the terminal`;
    case 'not-accepted': return /Nothing is queued/.test(o.message ?? '') ? 'Nothing is queued any more' : /still queued/.test(o.message ?? '') ? 'Claude didn’t take it yet. It is still queued' : /too slowly/.test(o.message ?? '') ? 'Claude reacts too slowly to send safely while it works. Nothing was sent' : /may still arrive/.test(o.message ?? '') ? 'Claude isn’t reacting yet, and the last message may still arrive. Nothing more was typed' : /still in the session/.test(o.message ?? '') ? 'Claude didn’t take the message, and it is still in its own box. Open the terminal' : 'Claude didn’t take the message. Nothing was sent';
    case 'gone': return 'This session has ended';
    default: return o.message || 'Nothing was sent';
  }
}
/** The attachment a failure is about: the one the server names, else the first. */
export function blamed(files: readonly Attachment[], message = ''): string | undefined {
  const named = files.find(a => message.includes(a.name) || (a.path && message.includes(a.path)) || message.includes(`#${a.n}`));
  return (named ?? files[0])?.name;
}

/** Pictures and pastes as 1, 2, 3 in the order they stand in the text, each kind for itself: so the bubble will count them too. */
export function inOrder<A extends Attachment>(text: string, files: readonly A[]): { text: string; files: A[] } {
  const to = new Map<A, number>(), seen: Record<AttachmentKind, number> = { image: 0, paste: 0, file: 0 };
  const own = findTokens(text, files).flatMap(t => (t.attachment ? [{ t, a: t.attachment as A }] : []));
  for (const { a } of own) if (!to.has(a)) to.set(a, a.kind === 'file' ? a.n : ++seen[a.kind]);
  const out = own.reduceRight((s, { t, a }) => `${s.slice(0, t.start)}${t.raw.replace(`#${t.n}`, `#${to.get(a)}`)}${s.slice(t.end)}`, text);
  return { text: out, files: files.map(a => { const n = to.get(a); return n === undefined || n === a.n ? a : { ...a, n }; }) };
}

/* ------------------------------------------------------------------ menus */

export type Suggest = { kind: 'command' | 'file'; query: string; start: number; end: number } | null;
/** What is being typed at the caret: a command at the very start, or a file after "@". */
export function suggestAt(text: string, caret: number, shell: boolean): Suggest {
  if (shell) return null;
  const before = text.slice(0, caret), after = text.slice(caret);
  const cmd = /^\/([\w:.-]*)$/.exec(before);
  if (cmd) { const rest = /^[\w:.-]*/.exec(after)![0]; return { kind: 'command', query: cmd[1]! + rest, start: 0, end: caret + rest.length }; }
  const at = /(?:^|[\s(])@([^\s@]*)$/.exec(before);
  if (at) return { kind: 'file', query: at[1]!, start: caret - at[1]!.length - 1, end: caret };
  return null;
}

/** Exact first, then names that start with it, then a word inside the name, then anywhere in it. */
export function rankCommands(all: readonly CommandInfo[], query: string, limit = 60): CommandInfo[] {
  const q = query.toLowerCase();
  const score = (c: CommandInfo): number => {
    const n = c.name.toLowerCase();
    if (n === q) return 0;
    if (n.startsWith(q)) return 1;
    if (n.split(/[:._-]/).some(w => w.startsWith(q))) return 2;
    return n.includes(q) ? 3 : 9;
  };
  return all.map(c => [score(c), c] as const).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).slice(0, limit).map(x => x[1]);
}
/** Enter sends a command that is already typed in full. Otherwise it completes the highlighted one. */
export const isWhole = (c: CommandInfo | undefined, query: string): boolean => !!c && c.name.toLowerCase() === query.toLowerCase();
/** The one line of help under a typed command. */
export function helpFor(all: readonly CommandInfo[], text: string): CommandInfo | undefined {
  const m = /^\/([\w:.-]+)(?:\s|$)/.exec(text);
  return m ? all.find(c => c.name.toLowerCase() === m[1]!.toLowerCase()) : undefined;
}

/** A path or name as plain characters: nothing that could reorder or hide part of the line. */
export const plain = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, '·');

/** A folder for a narrow pane: its own name is what tells it apart. */
export function shortFolder(p: string, max = 24): string {
  if (p.length <= max) return p;
  const name = p.split('/').filter(Boolean).pop() ?? p;
  return name.length + 2 <= max ? `\u2026/${name}` : `\u2026/${name.slice(0, max - 3)}\u2026`;
}

/* ---------------------------------------------------------- shell history */

export interface Recall { list: string[]; at: number; typed: string } // at === list.length: what was being typed
export function recall(list: string[], cur: Recall | null, value: string, dir: -1 | 1): { state: Recall; value: string } | null {
  const r = cur ?? { list, at: list.length, typed: value };
  const at = r.at + dir;
  if (at < 0 || at > r.list.length || !r.list.length) return null;
  return { state: { ...r, at }, value: at === r.list.length ? r.typed : r.list[at]! };
}
/** Up and Down recall only from the first and last line; inside a command they move the caret. */
export const onFirstLine = (v: string, caret: number): boolean => !v.slice(0, caret).includes('\n');
export const onLastLine = (v: string, caret: number): boolean => !v.slice(caret).includes('\n');

/* ------------------------------------------------------------------ field */

/** The field shows a command without its "!", which stands in the margin. */
export const lead = (text: string): number => (composerMode(text) === 'shell' ? 1 : 0);
export const shown = (text: string): string => text.slice(lead(text));

const IMAGE = /\.(png|jpe?g|jfif|gif|webp|hei[cf]|avif|bmp|tiff?)$/i;
const IMAGE_MIME = /^image\/(png|jpe?g|pjpeg|gif|webp|hei[cf]|avif|bmp|x-ms-bmp|tiff?)$/i;
export const isImageFile = (f: { name: string; type: string }): boolean => (f.type ? IMAGE_MIME.test(f.type) : IMAGE.test(f.name));
/** Formats the terminal turns into [Image #N]. Anything else goes in as a file. */
export const pastesAsImage = (path: string): boolean => /\.(png|jpe?g|gif|webp)$/i.test(path);
export const extension = (name: string): string => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? 'file').toLowerCase();
export const lineCount = (s: string): number => s.split('\n').length;

/* -------------------------------------------------------------- clipboard */

export interface HtmlImage { src: string; alt: string }
const unescapeHtml = (s: string): string => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** The image, when the HTML is one picture and nothing else. Reads attributes as text; never renders it. */
export function onlyImage(html: string): HtmlImage | null {
  const body = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, '');
  const imgs = [...body.matchAll(/<img\b[^>]*>/gi)];
  if (imgs.length !== 1 || body.replace(/<[^>]*>/g, '').replace(/&nbsp;|\s/g, '') !== '') return null;
  const attr = (n: string): string => {
    const m = new RegExp(`\\s${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(imgs[0]![0]);
    return unescapeHtml(m?.[1] ?? m?.[2] ?? m?.[3] ?? '');
  };
  const src = attr('src').trim();
  return src ? { src, alt: attr('alt') } : null;
}

/**
 * Which part of a paste counts. A picture copied from a page, a screenshot, or files from a folder are files. A spreadsheet or
 * document also puts a picture of itself on the clipboard: there the text is what was meant.
 */
export function clipKind(c: { files: readonly { type: string; name: string }[]; text: string; html: string }): 'files' | 'image-html' | 'text' | 'none' {
  if (c.files.length) {
    const names = new Set(c.files.map(f => f.name));
    const textIsNames = c.text.trim() !== '' && c.text.trim().split(/\r?\n/).every(l => names.has(l.trim()) || names.has(l.trim().split('/').pop() ?? ''));
    const rich = c.text.trim() !== '' && !textIsNames && c.html !== '' && !onlyImage(c.html);
    return rich ? 'text' : 'files';
  }
  if (c.text.trim() === '' && c.html && onlyImage(c.html)) return 'image-html';
  return c.text ? 'text' : 'none';
}

/** The bytes of a data: url, without asking the network. */
export function dataUrlBytes(url: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } | null {
  const m = /^data:([\w.+-]+\/[\w.+-]+)?((?:;[\w.+-]+=[^;,]*)*)(;base64)?,(.*)$/s.exec(url);
  if (!m) return null;
  try {
    const raw = m[3] ? atob(m[4]!.replace(/\s/g, '')) : decodeURIComponent(m[4]!);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 255;
    return { bytes, mime: m[1] ?? 'application/octet-stream' };
  } catch { return null; }
}
