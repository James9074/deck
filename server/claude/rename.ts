// Renaming a session. The deck keeps the name itself (names.ts), so it holds whatever the session is and whatever Claude says. A session that
// runs in the background is told too: Claude Code's own /rename is typed into it, so `claude agents` shows the same name (measured: the list,
// state.json and the transcript's title all follow, and no model is called). Nothing is woken for it, and nothing depends on it.
// `claude --bg --resume <sid> -n NAME` starts a copy instead: never use it.

import { randomUUID } from 'node:crypto';
import { HttpError, type Log, type Router, type Services } from '../services.ts';
import type { Names } from './names.ts';

export const MAX_NAME = 80;

/** One line, no control or invisible characters. Null when nothing is left. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim();
  const cut = [...s].slice(0, MAX_NAME).join('').trim();
  return cut || null;
}

export function registerRename(router: Router, s: Pick<Services, 'registry' | 'live'> & { names: Names; log: Log }): void {
  router.on('POST', 'sessions/:sid/rename', async ctx => {
    const x = s.registry.get(ctx.params.sid!);
    if (!x) throw new HttpError(404, 'no-session', 'There is no such session here.');
    const raw = (await ctx.json<{ name?: unknown } | null>())?.name, name = cleanName(raw);
    if (typeof raw !== 'string') throw new HttpError(400, 'bad-name', 'The name is missing.');
    if (!name) { // Claude's own again
      s.names.set(x.sid, null);
      s.registry.annotate(x.sid, {});
      return { ok: true, name: x.claudeName ?? x.name };
    }
    const own = s.names.of(x.sid), claudes = x.claudeName ?? x.name; // the list may be a moment old, what is kept is not
    if (name === own) return { ok: true, name };
    s.names.set(x.sid, name);
    s.registry.annotate(x.sid, {}); // the list is made again
    if (x.kind === 'background' && x.pid !== undefined && (own !== undefined || name !== claudes)) {
      s.names.tell(x.sid, name);
      void s.live.send(x.sid, { mode: 'message', segments: [{ t: 'text', text: `/rename ${name}` }], clientId: randomUUID() }, { wake: false })
        .then(r => { if (!r.ok) s.log.info(`Claude was not told a new name: ${r.error}`); }, (e: unknown) => s.log.info(`Claude was not told a new name: ${(e as Error).message}`));
    }
    return { ok: true, name };
  });
}
