// Composer model, shared by the browser and the server. Pure.
//
// The composer is plain text with tokens in it: [Image #1], [File #2 notes.pdf], [Pasted text #3 +40 lines].
// Image and pasted-text numbers share one per-session counter in Claude Code, so the numbers shown here are our
// best estimate. The server reads the real placeholder back and reports the mapping.

import type { Segment } from './types.ts';

export type AttachmentKind = 'image' | 'file' | 'paste';
export type AttachmentStatus = 'uploading' | 'ready' | 'error';

export interface Attachment {
  n: number;
  kind: AttachmentKind;
  name: string;
  status: AttachmentStatus;
  path?: string; // absolute path on the host once uploaded
  text?: string; // pasted text
  error?: string;
  thumb?: string; // object url or media url
}

export interface Token { start: number; end: number; kind: AttachmentKind; n: number; raw: string; attachment?: Attachment }

const TOKEN = /\[(Image|File|Pasted text) #(\d+)(?: [^\]\n]*)?\]/g;
const KIND: Record<string, AttachmentKind> = { Image: 'image', File: 'file', 'Pasted text': 'paste' };

/** A paste with more lines or characters than this is kept as a paste and looks like a file. Shorter ones are ordinary text, as in Claude Code. */
export const PASTE_LINES = 4;
export const PASTE_CHARS = 500;

export const isLongPaste = (s: string): boolean => s.length > PASTE_CHARS || countNewlines(s) >= PASTE_LINES;
const countNewlines = (s: string): number => s.split('\n').length - 1;

export function tokenText(a: Pick<Attachment, 'n' | 'kind' | 'name' | 'text'>): string {
  if (a.kind === 'image') return `[Image #${a.n}]`;
  if (a.kind === 'file') return `[File #${a.n} ${cleanName(a.name)}]`;
  return `[Pasted text #${a.n} +${countNewlines(a.text ?? '')} lines]`;
}
const cleanName = (s: string): string => s.replace(/[\]\[\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'file';

export function findTokens(text: string, attachments: readonly Attachment[] = []): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const kind = KIND[m[1]!]!, n = Number(m[2]);
    out.push({ start: m.index, end: m.index + m[0].length, kind, n, raw: m[0], attachment: attachments.find(a => a.n === n && a.kind === kind) });
  }
  return out;
}

/** The next number to show. Numbers are never reused within a draft, even after a token is deleted. Files number on their own, so they never skew images. */
export function nextNumber(kind: AttachmentKind, attachments: readonly Attachment[], sessionNext = 1): number {
  const same = attachments.filter(a => (a.kind === 'file') === (kind === 'file'));
  return Math.max(kind === 'file' ? 1 : sessionNext, ...same.map(a => a.n + 1));
}

/** Attachments whose token is still in the text. Deleting a token drops its attachment, as in Claude Code. */
export function liveAttachments(text: string, attachments: readonly Attachment[]): Attachment[] {
  const live = new Set(findTokens(text, attachments).map(t => t.attachment).filter(Boolean));
  return attachments.filter(a => live.has(a));
}

export type ComposerMode = 'message' | 'shell' | 'command';

/** "!" as the very first character is a shell command. "/" followed by a word is a slash command. */
export function composerMode(text: string): ComposerMode {
  if (text.startsWith('!')) return 'shell';
  if (/^\/[a-z0-9][\w:.-]*(\s|$)/i.test(text) || text === '/') return 'command';
  return 'message';
}

/** Insert `piece` over the selection, with a space on either side when it would touch a word. */
export function insertAt(text: string, start: number, end: number, piece: string): { text: string; caret: number } {
  const before = text.slice(0, start), after = text.slice(end);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && /^[\s.,;:!?)]/.test(after) ? '' : ' ';
  return { text: before + lead + piece + trail + after, caret: (before + lead + piece + trail).length };
}

/** If the caret sits on a token edge or inside one, the range Backspace or Delete should remove as a unit. */
export function tokenDeletion(text: string, start: number, end: number, key: 'Backspace' | 'Delete', attachments: readonly Attachment[]): [number, number] | null {
  const toks = findTokens(text, attachments).filter(t => t.attachment);
  if (start !== end) {
    let a = start, b = end;
    for (const t of toks) if (t.start < end && t.end > start) { a = Math.min(a, t.start); b = Math.max(b, t.end); }
    return a !== start || b !== end ? [a, b] : null;
  }
  for (const t of toks) {
    if (key === 'Backspace' && start > t.start && start <= t.end) return [t.start, t.end];
    if (key === 'Delete' && start >= t.start && start < t.end) return [t.start, t.end];
  }
  return null;
}

/* ------------------------------------------------------------- sanitizing */

/**
 * Text that will be typed as raw keystrokes. Control characters are keys in the TUI (ESC interrupts, Tab completes, Ctrl+C exits),
 * so none may get through except a newline. C1 controls are dropped too: a terminal reads U+009B as an escape introducer.
 */
export function sanitizeTyped(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '').replace(/[\u2028\u2029]/g, '\n');
}

/** Text inside a bracketed paste. The end marker must not be forgeable from inside. Tabs are fine here. */
export function sanitizePaste(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

/** A path for a bracketed paste or an @ mention. Anything with a control character is refused. */
export function safePath(p: string): string | null {
  return p.startsWith('/') && !/[\u0000-\u001f\u007f-\u009f]/.test(p) ? p : null;
}

export const shellQuote = (p: string): string => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/* --------------------------------------------------------------- segments */

export interface Serialized { mode: 'message' | 'shell'; segments: Segment[]; problems: string[] }

/** Turn the draft into what the server types. Problems are shown to the person and block sending. */
export function serialize(text: string, attachments: readonly Attachment[]): Serialized {
  const mode = composerMode(text) === 'shell' ? 'shell' : 'message';
  const src = mode === 'shell' ? text.slice(1) : text;
  const problems: string[] = [];
  const segments: Segment[] = [];
  const push = (t: string) => {
    if (!t) return;
    const last = segments[segments.length - 1];
    if (last?.t === 'text') last.text += t; else segments.push({ t: 'text', text: t });
  };
  const seen = new Set<string>();
  let at = 0;
  for (const tok of findTokens(src, attachments)) {
    push(src.slice(at, tok.start));
    at = tok.end;
    const a = tok.attachment;
    if (!a) { push(tok.raw); continue; } // a number the person typed, e.g. an image from an earlier message
    if (a.status === 'uploading') { problems.push(`${tok.raw} is still uploading`); continue; }
    if (a.status === 'error') { problems.push(`${tok.raw} could not be attached`); continue; }
    const id = `${a.kind}:${a.n}`, again = seen.has(id);
    seen.add(id);
    if (a.kind === 'paste') {
      if (mode === 'shell') push(sanitizeTyped(a.text ?? ''));
      else if (again) push(tok.raw); // the content is already in the message once
      else segments.push({ t: 'paste', text: a.text ?? '' });
      continue;
    }
    const path = a.path ? safePath(a.path) : null;
    if (!path) { problems.push(`${tok.raw} has no usable path`); continue; }
    if (mode === 'shell') push(shellQuote(path));
    else if (a.kind === 'image') segments.push(again ? { t: 'imageRef', n: a.n } : { t: 'image', path, n: a.n });
    else if (again) push(path);
    else segments.push({ t: 'file', path });
  }
  push(src.slice(at));
  const first = segments[0], last = segments[segments.length - 1];
  if (first?.t === 'text') first.text = first.text.replace(/^\s+/, '');
  if (last?.t === 'text') last.text = last.text.replace(/\s+$/, '');
  const start = segments[0];
  if (mode === 'message' && start?.t === 'text' && start.text.startsWith('!')) problems.push('A message can\u2019t start with !. Put a word first'); // the terminal would run it
  return { mode, segments: segments.filter(s => s.t !== 'text' || s.text !== ''), problems };
}

/** True when there is something to send. */
export const canSend = (s: Serialized): boolean => s.segments.length > 0 && s.problems.length === 0;

/** Rewrite a sent draft's numbers once the server reports the real ones. */
export function renumber(text: string, map: Record<number, number>): string {
  return text.replace(TOKEN, (raw, kind: string, n: string) => {
    const real = kind === 'File' ? undefined : map[Number(n)];
    return real === undefined ? raw : raw.replace(`#${n}`, `#${real}`);
  });
}
