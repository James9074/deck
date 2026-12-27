// A new session with another one's conversation up to the end of a turn. Claude Code makes it: its print mode takes the place to stop at, and a
// local command is all it is asked, so no model is. It gets no key and no login for that (--bare).

import { HttpError, type Router, type Services } from '../services.ts';
import { linesOf } from './export.ts';

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEY = '"uuid":"';

/** The last answer at that record or before it; of the whole conversation without one. Undefined: there is none, or no such record. */
export async function answerAt(files: readonly string[], at: string | undefined): Promise<string | undefined> {
  const id = at?.replace(/\.\d+$/, ''); // a part of a record
  let last: string | undefined;
  for await (const l of linesOf(files)) {
    const answer = l.includes('"type":"assistant"'), here = id !== undefined && l.includes(`${KEY}${id}"`);
    if (!answer && !here) continue;
    let r: { type?: unknown; uuid?: unknown; isSidechain?: unknown; message?: { model?: unknown } };
    try { r = JSON.parse(l) as typeof r; } catch { continue; }
    if (r.isSidechain === true) continue;
    if (r.type === 'assistant' && typeof r.uuid === 'string' && ID.test(r.uuid) && r.message?.model !== '<synthetic>') last = r.uuid;
    if (id !== undefined && r.uuid === id) return last;
  }
  return id === undefined ? last : undefined;
}

export const forkName = (name: string, taken: (n: string) => boolean): string => {
  const base = name.replace(/ \(fork(?: \d+)?\)$/, '').slice(0, 66);
  for (let i = 1; i < 50; i++) { const n = `${base} (fork${i > 1 ? ` ${i}` : ''})`; if (!taken(n)) return n; }
  return `${base} (fork)`;
};

export function registerFork(router: Router, s: Pick<Services, 'registry'> & Partial<Pick<Services, 'spawn'>> & { files: (sid: string) => Promise<string[]> }): void {
  router.on('POST', 'sessions/:sid/fork', async ctx => {
    const x = s.registry.get(ctx.params.sid!), { at } = (await ctx.json<{ at?: unknown } | null>()) ?? {};
    if (!x) throw new HttpError(404, 'no-session', 'There is no such session here.');
    if (at !== undefined && (typeof at !== 'string' || !ID.test(at.replace(/\.\d+$/, '')))) throw new HttpError(400, 'bad-request', 'That is no place in a conversation.');
    if (!s.spawn?.fork) throw new HttpError(501, 'not-here', 'This server cannot do that.');
    const answer = await answerAt(await s.files(x.sid), at);
    if (!answer) throw new HttpError(409, 'nothing', at === undefined ? 'This session has no answer yet.' : 'There is no answer up to there.');
    const r = await s.spawn.fork(x.sid, answer, forkName(x.name, n => s.registry.list().some(y => y.name === n)));
    if (!r.ok) throw new HttpError(409, 'not-forked', r.message);
    return r;
  });
}
