// REST routes over the session list, transcripts and what is derived from them.

import { isAbsolute } from 'node:path';
import type { HostSample, SessionSummary } from '../../shared/types.ts';
import { HttpError, type Ctx, type Router, type Services } from '../services.ts';
import { createCommands } from './commands.ts';

const LIMIT = 200, LIMIT_MAX = 1000;

const agentOf = (ctx: Ctx): string | undefined => {
  const a = ctx.query.get('agent');
  if (a === null || a === '') return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(a)) throw new HttpError(400, 'bad-agent', 'That is not an agent id.');
  return a;
};
const source = (ctx: Ctx): { sid: string; agentId?: string } => {
  const agentId = agentOf(ctx);
  return agentId === undefined ? { sid: ctx.params.sid! } : { sid: ctx.params.sid!, agentId };
};

/** A few requests come in bursts (a dialog asks for every session); the second asker gets the first one's answer. */
function shared<T>(work: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const running = new Map<string, Promise<T>>();
  return key => {
    const p = running.get(key) ?? work(key).finally(() => running.delete(key));
    running.set(key, p);
    return p;
  };
}

export function registerHistory(router: Router, s: Pick<Services, 'config' | 'registry' | 'history' | 'files' | 'host'>): void {
  const commands = createCommands(s.config);
  const session = (ctx: Ctx): SessionSummary => {
    const x = s.registry.get(ctx.params.sid!);
    if (!x) throw new HttpError(404, 'no-session', 'There is no such session here.');
    return x;
  };

  router.on('GET', 'sessions', () => s.registry.list());

  router.on('GET', 'sessions/:sid/transcript', ctx => {
    const before = ctx.query.get('before') || undefined, raw = ctx.query.get('limit');
    if (before !== undefined && (before.length > 1000 || /[\u0000-\u001f]/.test(before))) throw new HttpError(400, 'bad-cursor', 'That cursor is not valid.');
    const n = raw === null ? LIMIT : Number(raw);
    if (!Number.isFinite(n) || n < 1) throw new HttpError(400, 'bad-limit', 'The limit must be a number above zero.');
    return s.history.page(source(ctx), { before, limit: Math.min(LIMIT_MAX, Math.floor(n)) });
  });

  router.on('GET', 'sessions/:sid/items/:itemId', async ctx => {
    const id = ctx.params.itemId!;
    if (id.length > 400) throw new HttpError(400, 'bad-item', 'That is not an item id.');
    const d = await s.history.item(source(ctx), id);
    if (!d) throw new HttpError(404, 'no-item', 'That step is no longer there.');
    return d;
  });

  const agents = shared(sid => s.history.agents(sid)), made = shared(sid => s.history.made(sid)), activity = shared(sid => s.history.activity(sid));
  router.on('GET', 'sessions/:sid/agents', ctx => agents(ctx.params.sid!));
  router.on('GET', 'sessions/:sid/made', ctx => made(ctx.params.sid!));
  router.on('GET', 'sessions/:sid/activity', ctx => activity(ctx.params.sid!));

  // What git says about the session's folder. Recorded edits are in the made feed, with the steps that made them; a file that were in
  // both would be shown as a net result although it is committed or reverted.
  router.on('GET', 'sessions/:sid/changes', async ctx => {
    const { cwd } = session(ctx);
    if (!isAbsolute(cwd) || cwd === s.config.home) return [];
    try { return await s.files.changes(cwd); } catch (e) {
      // A worktree that was removed has no changes; anything else is worth saying.
      if (e instanceof HttpError && (e.status === 404 || e.status === 403)) return [];
      throw e;
    }
  });

  router.on('GET', 'commands', ctx => {
    const cwd = ctx.query.get('cwd') || undefined;
    if (cwd !== undefined && (!isAbsolute(cwd) || cwd.includes('\0') || cwd.length > 4096)) throw new HttpError(400, 'bad-cwd', 'The folder must be an absolute path.');
    return commands.list(cwd);
  });

  router.on('GET', 'history', ctx => {
    const host = s.host as Services['host'] & { history?: (hours: number) => HostSample[] | Promise<HostSample[]>; samples?: (hours: number) => HostSample[] | Promise<HostSample[]> };
    const read = host.history ?? host.samples;
    if (typeof read !== 'function') throw new HttpError(404, 'no-history', 'This machine keeps no history.');
    const hours = Number(ctx.query.get('hours') ?? 3);
    if (!Number.isFinite(hours) || hours <= 0) throw new HttpError(400, 'bad-hours', 'The hours must be a number above zero.');
    return read.call(host, Math.min(72, hours));
  });
}
