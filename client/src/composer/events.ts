// Requests from elsewhere in the deck, as window events, so nothing has to import the composer to use it.
//   deck:add-image   { host, sid, media }   the image viewer's "Add to message"
//   deck:add-file    { host, sid, path }    a file that is already on the host
//   deck:compose     { host, sid }          put the caret in that session's box

import type { MediaRef } from '@shared/types.ts';
import { useOverlay } from '../app/overlays.ts';
import { baseName } from '../lib/format.ts';
import { focusComposer } from './edit.ts';
import { addMedia, addPath } from './uploads.ts';

export interface ComposeTarget { host: string; sid: string }

/** Not while something covers the pane: the focus belongs there. */
const focus = (d: ComposeTarget): void => { if (!useOverlay.getState().at) focusComposer(d.host, d.sid); };
const detail = <T extends ComposeTarget>(e: Event): T | null => { const d = (e as CustomEvent).detail; return d && typeof d.host === 'string' && typeof d.sid === 'string' ? (d as T) : null; };

if (typeof window !== 'undefined') {
  addEventListener('deck:add-image', e => { const d = detail<ComposeTarget & { media: MediaRef }>(e); if (d?.media) void addMedia(d.host, d.sid, d.media).then(() => focus(d)); });
  addEventListener('deck:add-file', e => { const d = detail<ComposeTarget & { path: string }>(e); if (d && typeof d.path === 'string') { addPath(d.host, d.sid, d.path, baseName(d.path)); focus(d); } });
  addEventListener('deck:compose', e => { const d = detail(e); if (d) focusComposer(d.host, d.sid); });
}
