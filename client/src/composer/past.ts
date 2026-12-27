// What was sent before, as one list: what this browser sent or tried, and what the conversation has recorded from anywhere.

import { findTokens, safePath, tokenText } from '@shared/composer.ts';
import type { Item, MediaRef } from '@shared/types.ts';
import { claudeNumber, ownNumbers, ownWords } from '../chat/numbers.ts';
import { api, fileThumbUrl, mediaUrl, rawUrl, thumbUrl } from '../lib/api.ts';
import { words, type DraftAttachment } from '../lib/drafts.ts';
import type { SentRow, SentState } from '../lib/sent.ts';
import { pastesAsImage } from './model.ts';

type UserItem = Extract<Item, { k: 'user' }>;
export interface Past { key: string; ts: number; host: string; sid: string; name: string; text: string; state: SentState; error?: string; row?: SentRow; item?: UserItem; thumbs: { src: string; name: string }[] }

const SAME_MS = 30 * 60_000; // a queued message is recorded when Claude takes it
const image = (m: MediaRef): boolean => m.mime.startsWith('image/');

function ofRow(r: SentRow): Past {
  return { key: `r:${r.id}`, ts: r.ts, host: r.host, sid: r.sid, name: r.name, text: r.text, state: r.state, ...(r.error ? { error: r.error } : {}), row: r, thumbs: r.files.filter(a => a.kind === 'image' && (a.thumb || a.path)).map(a => ({ src: a.thumb ?? fileThumbUrl(r.host, a.path!, 160), name: a.name })) };
}
function ofItem(host: string, sid: string, it: UserItem): Past {
  const sent = it.media.filter(image);
  return { key: `i:${it.id}`, ts: it.ts, host, sid, name: '', text: ownWords(it.text, it.queued && !sent.length ? undefined : sent), state: 'sent', item: it, thumbs: sent.map(m => ({ src: thumbUrl(host, m.id, 160), name: m.name })) };
}

/** Newest first. What the conversation recorded is not said twice when this browser sent it. */
export function pastOf(rows: readonly SentRow[], items: readonly Item[], o: { host: string; sid: string; all: boolean; find: string }): Past[] {
  const mine = rows.filter(r => o.all || (r.host === o.host && r.sid === o.sid)), here = rows.filter(r => r.host === o.host && r.sid === o.sid && r.state !== 'failed'), used = new Set<string>(), out: Past[] = [];
  for (const it of items) {
    if (it.k !== 'user' || (!it.text.trim() && !it.media.length && !it.pasted?.length)) continue;
    const said = words(it.text), same = here.find(r => !used.has(r.id) && Math.abs(r.ts - it.ts) < SAME_MS && (words(r.text) === said || (said.length >= 24 && (words(r.text).startsWith(said) || said.startsWith(words(r.text))) && words(r.text).length >= 24)));
    if (same) used.add(same.id); else out.push(ofItem(o.host, o.sid, it));
  }
  for (const r of mine) out.push(ofRow(used.has(r.id) ? { ...r, state: 'sent', error: undefined } : r)); // it is in the conversation, so it was sent
  const want = o.find.trim().toLowerCase();
  return out.filter(p => !want || p.text.toLowerCase().includes(want) || p.name.toLowerCase().includes(want)).sort((a, b) => b.ts - a.ts || (a.key < b.key ? 1 : -1));
}

/* ---------------------------------------------------------- back in the box */

/** `bytes`: not on the server it goes to, and where to get it. */
export type Part = DraftAttachment & { from?: () => Promise<Blob> };
const load = (url: string) => async (): Promise<Blob> => { const r = await fetch(url, { credentials: 'same-origin' }); if (!r.ok) throw new Error(`${r.status}`); return r.blob(); };
const PASTED = /<pasted_content id="([^"\n]{0,64})">\n?([\s\S]*?)(?:\n?<\/pasted_content id="\1">\n?|$)/g;

/** A message as a draft for a session on `host`. */
export async function draftFrom(p: Past, host: string): Promise<{ text: string; files: Part[] }> {
  if (p.row) return { text: p.row.text, files: p.row.files.map(a => (a.kind === 'paste' || (p.host === host && a.path) ? { ...a } : { ...a, path: undefined, thumb: undefined, ...(a.path ? { from: load(rawUrl(p.host, a.path)) } : {}) })) };
  const it = p.item!, files: Part[] = [], sent = it.media.filter(image);
  let full = it.text;
  if (it.pasted?.length) { // the list has only their first words
    const d = await api.item(p.host, { sid: p.sid }, it.id).catch(() => undefined), t = (d?.input as { text?: unknown } | undefined)?.text;
    if (typeof t === 'string' && t.includes('<pasted_content')) full = t;
  }
  let n = 0;
  full = full.replace(PASTED, (_all, _id, body: string) => { const a: Part = { n: ++n, kind: 'paste', name: 'Pasted text', status: 'ready', key: `paste${n}`, text: body }; files.push(a); return ` ${tokenText(a)} `; });
  const own = ownNumbers(full, sent);
  let text = ownWords(full, sent).trim();
  sent.forEach((m, i) => {
    const at = claudeNumber(m), num = (at !== undefined ? own.get(at) : undefined) ?? [...own.values()][i] ?? i + 1, path = p.host === host && m.path && m.exists !== false && pastesAsImage(m.path) ? safePath(m.path) : null;
    const a: Part = { n: num, kind: 'image', name: m.name, status: 'ready', key: `image${num}`, mime: m.mime, thumb: thumbUrl(p.host, m.id, 160), ...(path ? { path } : { from: load(mediaUrl(p.host, m.id)) }) };
    files.push(a);
    if (!findTokens(text).some(t => t.kind === 'image' && t.n === num)) text = `${text} ${tokenText(a)}`.trim();
  });
  return { text, files };
}
