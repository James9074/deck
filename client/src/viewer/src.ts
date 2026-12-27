// Addresses of image bytes. An image opened from the file browser has no media id, only a path.

import type { MediaRef } from '@shared/types.ts';
import { fileThumbUrl, mediaUrl, rawUrl, thumbUrl } from '../lib/api.ts';
import { baseName } from '../lib/format.ts';

const PATH = 'path:';
export function pathRef(host: string, path: string, o: { mime: string; bytes?: number; mtime?: number }): MediaRef {
  return { id: `${PATH}${host}:${path}`, origin: 'file', name: baseName(path), path, mime: o.mime, bytes: o.bytes, ts: o.mtime ?? 0, source: { sid: '' }, how: 'seen', exists: true };
}
const byPath = (m: MediaRef): string | undefined => (m.id.startsWith(PATH) ? m.path : undefined);
/** A file keeps its address while it is rewritten, so the time goes along to get past the browser's copy. */
const bust = (url: string, m: MediaRef): string => (m.origin === 'file' && m.ts ? `${url}${url.includes('?') ? '&' : '?'}v=${Math.round(m.ts)}` : url);

export const fullSrc = (host: string, m: MediaRef): string => { const p = byPath(m); return bust(p ? rawUrl(host, p) : mediaUrl(host, m.id), m); };
export const thumbSrc = (host: string, m: MediaRef, w: number): string => { const p = byPath(m); return bust(p ? fileThumbUrl(host, p, w) : thumbUrl(host, m.id, w), m); };
export const downloadSrc = (host: string, m: MediaRef): string => { const p = byPath(m); return p ? rawUrl(host, p) : mediaUrl(host, m.id); };
