// Getting things into a draft: files go to the session's host while their token already stands in the text. Uploads belong to the
// draft, not to the pane, so closing a pane or switching tabs does not stop them.

import { composerMode, findTokens, insertAt, liveAttachments, nextNumber, safePath, sanitizeTyped, shellQuote, tokenText, type AttachmentKind } from '@shared/composer.ts';
import type { MediaRef } from '@shared/types.ts';
import { fileThumbUrl, mediaUrl, thumbUrl, upload } from '../lib/api.ts';
import { reloadGuards } from '../lib/deck.ts';
import { draftOf, fit, isEmpty, keyOf, patchAttachment, updateDraft, writeDraft, type DraftAttachment } from '../lib/drafts.ts';
import { edit, editAround, fieldOf } from './edit.ts';
import { MAX_BYTES, dataUrlBytes, isImageFile, lead, pastesAsImage, type HtmlImage } from './model.ts';
import { addNote } from './notes.ts';
import type { Part } from './past.ts';
import { stash } from './stash.ts';

const PARALLEL = 3;
const held = new Map<string, File>(); // bytes of attachments that are not uploaded yet
const running = new Map<string, AbortController>();
const waiting: (() => void)[] = [];

reloadGuards.add(() => running.size > 0 || waiting.length > 0);

const newKey = (): string => (crypto.randomUUID ? crypto.randomUUID() : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);

/** Each kind counts from 1 in every message. Claude's own numbers are the server's business: it reads them back from the screen. */
const nextFor = (kind: AttachmentKind, have: readonly DraftAttachment[]): number => nextNumber(kind, have.filter(a => a.kind === kind));
/** With nothing attached left in the text, the numbers start over. */
function startOver(host: string, sid: string): void {
  const d = draftOf(host, sid);
  if (!d.attachments.length || liveAttachments(d.text, d.attachments).length || fieldOf(keyOf(host, sid))?.composing() || d.attachments.some(a => held.has(a.key) || running.has(a.key))) return;
  updateDraft(host, sid, () => ({ attachments: [] }));
}

/* -------------------------------------------------------------- insertion */

/** Put a token at the caret, through the field when it is on screen. `caret` follows the token. */
export function insertToken(host: string, sid: string, token: string, replace?: readonly [number, number]): void {
  const f = fieldOf(keyOf(host, sid));
  if (f) {
    const put = () => {
      const d = draftOf(host, sid), c = Math.max(0, Math.min(d.caret - lead(d.text), f.el.value.length));
      const [a, b] = replace ?? (document.activeElement === f.el ? [f.el.selectionStart, f.el.selectionEnd] : [c, c]);
      const r = insertAt(f.el.value, a, b, token);
      edit(f.el, a, b, r.text.slice(a, r.text.length - (f.el.value.length - b)));
    };
    if (replace) put(); else f.whenIdle(put);
    return;
  }
  const d = draftOf(host, sid), at = Math.max(lead(d.text), Math.min(d.caret, d.text.length));
  const [a, b] = replace ? [replace[0] + lead(d.text), replace[1] + lead(d.text)] : [at, at];
  writeDraft(host, sid, insertAt(d.text, a, b, token));
}
/** Swap a token's text for something else, wherever it stands, without moving the caret. */
function swap(host: string, sid: string, kind: AttachmentKind, n: number, to: string): void {
  const f = fieldOf(keyOf(host, sid));
  const all = (text: string) => findTokens(text, draftOf(host, sid).attachments).filter(t => t.kind === kind && t.n === n).reverse();
  if (f) f.whenIdle(() => { for (const t of all(f.el.value)) editAround(f.el, t.start, t.end, to); });
  else { const d = draftOf(host, sid); writeDraft(host, sid, { text: all(d.text).reduce((s, t) => s.slice(0, t.start) + to + s.slice(t.end), d.text) }); }
}
/** Take an attachment out: its tokens go, and with them the attachment. Undo brings both back. */
export function removeAttachment(host: string, sid: string, a: DraftAttachment): void {
  const f = fieldOf(keyOf(host, sid));
  const gone = (text: string, t: { start: number; end: number }): [number, number] => [t.start, text[t.end] === ' ' && (t.start === 0 || /\s/.test(text[t.start - 1]!)) ? t.end + 1 : t.end];
  const all = (text: string) => findTokens(text, draftOf(host, sid).attachments).filter(t => t.kind === a.kind && t.n === a.n).reverse();
  if (f) f.whenIdle(() => { for (const t of all(f.el.value)) { const [s, e] = gone(f.el.value, t); editAround(f.el, s, e, ''); } });
  else { const d = draftOf(host, sid); writeDraft(host, sid, { text: all(d.text).reduce((s, t) => { const [x, y] = gone(s, t); return s.slice(0, x) + s.slice(y); }, d.text) }); }
}
/** Clicking a thumbnail mentions it again at the caret. */
export const mention = (host: string, sid: string, a: DraftAttachment): void => { insertToken(host, sid, tokenText(a)); fieldOf(keyOf(host, sid))?.el.focus({ preventScroll: true }); };

/* ----------------------------------------------------------------- adding */

/** Files pasted, dropped or picked. Each gets a token at the caret, in order, and starts uploading. */
export function addFiles(host: string, sid: string, files: readonly File[]): void {
  const key = keyOf(host, sid), tokens: string[] = [], start: string[] = [];
  startOver(host, sid);
  for (const f of files) {
    const name = f.name || 'image';
    if (f.size > MAX_BYTES) { addNote(key, `Could not upload ${name}. Too large. The limit is 25 MB`); continue; }
    const kind: AttachmentKind = isImageFile({ name, type: f.type }) ? 'image' : 'file';
    const have = draftOf(host, sid).attachments;
    const a: DraftAttachment = { n: nextFor(kind, have), kind, name, status: 'uploading', key: newKey(), progress: 0, bytes: f.size, mime: f.type, ...(kind === 'image' ? { thumb: URL.createObjectURL(f) } : {}) };
    held.set(a.key, f);
    updateDraft(host, sid, d => ({ attachments: [...d.attachments, a] }));
    tokens.push(tokenText(a)); start.push(a.key);
  }
  if (tokens.length) insertToken(host, sid, tokens.join(' '));
  for (const k of start) begin(host, sid, k);
}

/** A long paste: a token, with the text kept beside it. */
export function addPaste(host: string, sid: string, text: string): void {
  startOver(host, sid);
  const have = draftOf(host, sid).attachments;
  const a: DraftAttachment = { n: nextFor('paste', have), kind: 'paste', name: 'Pasted text', status: 'ready', key: newKey(), text: text.replace(/\r\n?/g, '\n') };
  updateDraft(host, sid, d => ({ attachments: [...d.attachments, a] }));
  if (text.length > 64_000) void stash.put(a.key, new Blob([a.text!], { type: 'text/plain' }), 'paste.txt');
  insertToken(host, sid, tokenText(a));
}
/** Claude treats a paste as material. Typed, the same words are the person's own. */
export function typeInstead(host: string, sid: string, a: DraftAttachment): void {
  swap(host, sid, 'paste', a.n, sanitizeTyped(a.text ?? ''));
  fieldOf(keyOf(host, sid))?.el.focus({ preventScroll: true });
}

/** A file that is already on the host. */
export function addPath(host: string, sid: string, path: string, name: string, replace?: readonly [number, number]): void {
  if (!safePath(path)) return;
  startOver(host, sid);
  const have = draftOf(host, sid).attachments, same = have.find(a => a.kind === 'file' && a.path === path);
  const a: DraftAttachment = same ?? { n: nextFor('file', have), kind: 'file', name, status: 'ready', key: newKey(), path };
  if (!same) updateDraft(host, sid, d => ({ attachments: [...d.attachments, a] }));
  insertToken(host, sid, tokenText(a), replace);
}

/** "Add to message" in the image viewer. An image that is a file on the host is used where it is; one from a record is uploaded first. */
export async function addMedia(host: string, sid: string, m: MediaRef): Promise<void> {
  const shell = composerMode(draftOf(host, sid).text) === 'shell';
  if (m.path && m.exists !== false && pastesAsImage(m.path) && safePath(m.path)) {
    if (shell) { insertToken(host, sid, shellQuote(m.path)); return; }
    startOver(host, sid);
    const have = draftOf(host, sid).attachments, same = have.find(a => a.kind === 'image' && a.path === m.path);
    const a: DraftAttachment = same ?? { n: nextFor('image', have), kind: 'image', name: m.name, status: 'ready', key: newKey(), path: m.path, thumb: m.id.startsWith('path:') ? fileThumbUrl(host, m.path, 160) : thumbUrl(host, m.id, 160), mime: m.mime };
    if (!same) updateDraft(host, sid, d => ({ attachments: [...d.attachments, a] }));
    insertToken(host, sid, tokenText(a));
    return;
  }
  try {
    const res = await fetch(mediaUrl(host, m.id), { credentials: 'same-origin' });
    if (!res.ok) throw new Error();
    const blob = await res.blob(), type = blob.type || m.mime, ext = type.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png';
    addFiles(host, sid, [new File([blob], /\.\w{2,5}$/.test(m.name) ? m.name : `${m.name}.${ext}`, { type })]);
  } catch { addNote(keyOf(host, sid), `Could not upload ${m.name}`); }
}

/**
 * A browser that only offers the copied picture as HTML. Its bytes are read from a data: url, or drawn from an address this page may
 * load. A picture on another site cannot be read from here, so its address goes in as text.
 */
export async function addHtmlImage(host: string, sid: string, img: HtmlImage, fallback: (text: string) => void): Promise<void> {
  const name = (img.alt.replace(/[^\w .-]/g, '').trim().slice(0, 40) || 'image').replace(/\.\w{2,5}$/, '');
  const data = dataUrlBytes(img.src);
  if (data?.mime.startsWith('image/')) { addFiles(host, sid, [new File([data.bytes], `${name}.${data.mime.split('/')[1]!.replace('jpeg', 'jpg').replace(/\+.*/, '')}`, { type: data.mime })]); return; }
  try { // the async clipboard can hold a real picture when the paste event does not
    for (const it of await navigator.clipboard.read()) {
      const type = it.types.find(t => t.startsWith('image/'));
      if (type) { const b = await it.getType(type); addFiles(host, sid, [new File([b], `${name}.${type.split('/')[1]!.replace('jpeg', 'jpg')}`, { type })]); return; }
    }
  } catch { /* not allowed, or nothing there */ }
  if (/^blob:|^\//.test(img.src) || img.src.startsWith(location.origin)) {
    const drawn = await draw(img.src);
    if (drawn) { addFiles(host, sid, [new File([drawn], `${name}.png`, { type: 'image/png' })]); return; }
  }
  if (/^https?:/i.test(img.src)) fallback(img.src); else addNote(keyOf(host, sid), `Could not upload ${name}`);
}
function draw(src: string): Promise<Blob | null> {
  return new Promise(resolve => {
    const i = new Image();
    i.onload = () => { try { const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight; c.getContext('2d')!.drawImage(i, 0, 0); c.toBlob(b => resolve(b), 'image/png'); } catch { resolve(null); } };
    i.onerror = () => resolve(null);
    i.src = src;
  });
}

/** A message from before goes into the box, after what is in it. What is not on this host is brought over. */
export function putMessage(host: string, sid: string, text: string, files: readonly Part[]): void {
  startOver(host, sid);
  const d = draftOf(host, sid), m = fit(d, text, files.map(a => ({ ...a, key: newKey() })));
  const join = !isEmpty(d) && !m.text.startsWith('!'), all = join ? `${d.text.trimEnd()}\n\n${m.text}` : m.text;
  writeDraft(host, sid, {
    text: all, caret: all.length,
    attachments: [...(join ? d.attachments : []), ...m.files.map(({ from, ...a }): DraftAttachment => ({ ...a, progress: undefined, error: undefined, ...(a.kind === 'paste' || a.path ? { status: 'ready', ...(a.kind === 'image' && a.path && !a.thumb ? { thumb: fileThumbUrl(host, a.path, 160) } : {}) } : from ? { status: 'uploading', progress: 0 } : { status: 'error', error: `Could not upload ${a.name}` }) }))],
  });
  for (const a of m.files) {
    if (a.kind === 'paste' || a.path || !a.from) continue;
    a.from().then(b => {
      const type = b.type || a.mime || 'image/png', ext = type.split('/')[1]?.replace('jpeg', 'jpg').replace(/\+.*/, '') ?? 'png';
      held.set(a.key, new File([b], /\.\w{2,5}$/.test(a.name) ? a.name : `${a.name}.${ext}`, { type }));
      begin(host, sid, a.key);
    }, () => patchAttachment(host, sid, a.key, { status: 'error', progress: undefined, error: `Could not upload ${a.name}` }));
  }
}

/* -------------------------------------------------------------- uploading */

const find = (host: string, sid: string, key: string): DraftAttachment | undefined => draftOf(host, sid).attachments.find(a => a.key === key);

function begin(host: string, sid: string, key: string): void {
  if (running.size >= PARALLEL) { waiting.push(() => begin(host, sid, key)); return; }
  const file = held.get(key), a = find(host, sid, key);
  if (!file || !a) { waiting.shift()?.(); return; }
  const ctl = new AbortController();
  running.set(key, ctl);
  void stash.put(key, file, a.name);
  let last = 0;
  void (async () => {
    try {
      const body = await readable(file);
      const r = await upload(host, body, body === file ? a.name : body.name, f => {
        const now = Date.now();
        if (f < 1 && now - last < 120) return;
        last = now;
        patchAttachment(host, sid, key, { progress: f });
      }, ctl.signal);
      held.delete(key);
      void stash.drop(key);
      done(host, sid, key, r.path, r.media, r.mime);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') patchAttachment(host, sid, key, { status: 'error', progress: undefined, error: `Could not upload ${a.name}` });
    } finally {
      running.delete(key);
      waiting.shift()?.();
    }
  })();
}

function done(host: string, sid: string, key: string, path: string, media: MediaRef | undefined, mime: string): void {
  const a = find(host, sid, key);
  if (!a) return; // sent or cleared meanwhile
  const thumb = media && a.kind === 'image' ? thumbUrl(host, media.id, 160) : undefined;
  const ready: Partial<DraftAttachment> = { status: 'ready', progress: undefined, error: undefined, path, mime };
  if (a.kind === 'image' && composerMode(draftOf(host, sid).text) === 'shell') { // a command gets the path itself
    swap(host, sid, 'image', a.n, shellQuote(path));
    patchAttachment(host, sid, key, ready);
    return;
  }
  if (a.kind === 'image' && !pastesAsImage(path)) { // the terminal would not turn this into an image: it goes in as a file
    const n = nextFor('file', draftOf(host, sid).attachments);
    const to = tokenText({ n, kind: 'file', name: a.name, text: undefined }), f = fieldOf(keyOf(host, sid));
    const convert = () => {
      swap(host, sid, 'image', a.n, to);
      patchAttachment(host, sid, key, { ...ready, kind: 'file', n, ...(thumb ? { thumb } : {}) });
    };
    if (f) f.whenIdle(convert); else convert();
    return;
  }
  if (a.kind === 'file' && composerMode(draftOf(host, sid).text) === 'shell') swap(host, sid, 'file', a.n, shellQuote(path));
  patchAttachment(host, sid, key, ready);
  if (!thumb) return;
  const img = new Image(); // the local picture stays until the host's is here, so nothing blinks
  img.onload = () => { const old = find(host, sid, key)?.thumb; patchAttachment(host, sid, key, { thumb }); if (old?.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(old), 1000); };
  img.src = thumb;
}

export function retry(host: string, sid: string, a: DraftAttachment): void {
  const go = () => { patchAttachment(host, sid, a.key, { status: 'uploading', progress: 0, error: undefined }); begin(host, sid, a.key); };
  if (held.has(a.key)) { go(); return; }
  void stash.get(a.key).then(f => { if (f) { held.set(a.key, f); go(); } else addNote(keyOf(host, sid), `Could not upload ${a.name}`); });
}

/** After a reload: uploads that were cut off start again from this browser's copy. */
export async function resume(host: string, sid: string): Promise<void> {
  for (const a of draftOf(host, sid).attachments) {
    if (a.status !== 'uploading' || held.has(a.key) || running.has(a.key)) continue;
    const f = await stash.get(a.key);
    if (!find(host, sid, a.key) || held.has(a.key)) continue;
    if (!f) { patchAttachment(host, sid, a.key, { status: 'error', progress: undefined, error: `Could not upload ${a.name}` }); continue; }
    if (a.kind === 'paste') { patchAttachment(host, sid, a.key, { status: 'ready', text: await f.text() }); continue; }
    held.set(a.key, f);
    if (a.kind === 'image' && !a.thumb) patchAttachment(host, sid, a.key, { thumb: URL.createObjectURL(f) });
    begin(host, sid, a.key);
  }
}

/** Uploads still going among the attachments the text mentions. */
export const uploadsIn = (text: string, attachments: readonly DraftAttachment[]): number => liveAttachments(text, attachments).filter(a => a.status === 'uploading').length;

/** The terminal takes PNG, JPEG, GIF and WebP. Others are redrawn here when the browser can read them (Safari reads HEIC), else sent as they are. */
async function readable(file: File): Promise<File> {
  if (!/^image\/(hei[cf]|avif|bmp|x-ms-bmp|tiff?)$/i.test(file.type) && !(!file.type && /\.(hei[cf]|avif|bmp|tiff?)$/i.test(file.name))) return file;
  try {
    const b = await createImageBitmap(file), scale = Math.min(1, 4096 / Math.max(b.width, b.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(b.width * scale)); c.height = Math.max(1, Math.round(b.height * scale));
    c.getContext('2d')!.drawImage(b, 0, 0, c.width, c.height);
    b.close();
    const flat = /hei[cf]|tiff?|bmp/i.test(file.type + file.name), type = flat ? 'image/jpeg' : 'image/png';
    const out = await new Promise<Blob | null>(r => c.toBlob(r, type, 0.92));
    return out ? new File([out], file.name.replace(/\.\w+$/, '') + (flat ? '.jpg' : '.png'), { type }) : file;
  } catch { return file; }
}
