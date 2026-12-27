// Whether the next request of a conversation has pictures in it: a model that takes only text stops at them, and at every request after that.

import { readRecords } from './tail.ts';
import type { Rec } from './transcript.ts';

const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter((x): x is Rec => x !== null && typeof x === 'object') : []);
const isPicture = (b: Rec): boolean => b.type === 'image' || b.type === 'document' || (b.type === 'tool_result' && list(b.content).some(isPicture));
/** One that a record adds; null: from here on there are none, since everything before became a summary. */
export function pictureIn(r: Rec): boolean | null {
  if (r.isSidechain === true) return false;
  if (r.type === 'system') return r.subtype === 'compact_boundary' ? null : false;
  if (r.type === 'user' || r.type === 'assistant') return list(r.message?.content).some(isPicture);
  if (r.type !== 'attachment') return false;
  const a = r.attachment as Rec | undefined;
  return a?.type === 'file' ? a.content?.type === 'image' || a.content?.type === 'pdf' : list(a?.prompt).some(isPicture);
}
const want = (h: string): boolean => !h.startsWith('{"type":"') || /^\{"type":"(?:user|assistant|attachment|system)"/.test(h);

export async function hasPictures(files: readonly string[]): Promise<boolean> {
  let has = false;
  for (const f of files) await readRecords(f, { want, keep: 2048, onRecord: ({ rec }) => { const p = pictureIn(rec); if (p === null) has = false; else if (p) has = true; } });
  return has;
}
