// The hub moves a session: it asks both machines, one step after another, and lets the bytes through. No browser has to stay open.
//
// At no moment may the session run on both. It is stopped first, and the machine it leaves is told that it left before the other one starts
// it. What fails before that is taken back: nothing was removed, and the session goes on where it was. From the moment it left until it runs, the
// move is on disk: a hub that restarts (every deploy does that) ends it one way or the other, so that no session stays hidden on both.

import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { Transform } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Peers } from '../peers.ts';
import { HttpError, type Log } from '../services.ts';
import type { HostInfo } from '../../shared/types.ts';
import { placeOf, sizeText, type MoveAsk, type MoveItem, type MovePlan, type MoveRequest, type MoveState, type MoveThere } from '../../shared/move.ts';

const SID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEEP_MS = 60 * 60_000, LONG_MS = 20 * 60_000, SPARE = 1e9;
const ANSWER_MS = 30 * 60_000 /* how long it waits for the answer about the folder */, GRACE_MS = 60_000 /* a start that was under way when the hub went */;

export interface Mover {
  /** What the other machine has and is, for these things. */
  prepare(r: { from: string; sid: string; to: string; items: string[]; paths: string[]; cwd?: string }): Promise<MoveThere & { plan: string }>;
  start(r: MoveRequest): MoveState;
  get(id: string): MoveState;
  /** The folder is trusted: once more, from there. */
  again(id: string): MoveState;
  cancel(id: string): Promise<MoveState>;
}

interface Run { s: MoveState; r: MoveRequest; ran: boolean; placed: boolean; left: boolean; waiting: boolean; stay: string[] }

export function createMover(peers: Pick<Peers, 'call' | 'list' | 'has'>, log: Log, o: { file?: string; answerMs?: number; graceMs?: number; everyMs?: number } = {}): Mover {
  const runs = new Map<string, Run>(), byClient = new Map<string, string>(), every = o.everyMs ?? 15_000;
  /** The ones that left and do not run yet. */
  function note(): void {
    if (!o.file) return;
    const open = [...runs.values()].filter(x => x.left);
    try { writeFileSync(`${o.file}.tmp`, JSON.stringify(open), { mode: 0o600 }); renameSync(`${o.file}.tmp`, o.file); } catch (e) { log.warn('a move was not written down', e); }
  }

  async function json<T>(host: string, method: 'GET' | 'POST', path: string, body?: unknown, idleMs?: number): Promise<T> {
    const a = await peers.call(host, { method, path: `/api/h/self/${path}`, ...(method === 'POST' ? { body: Buffer.from(JSON.stringify(body ?? {})) } : {}), ...(idleMs ? { idleMs } : {}) });
    return answer<T>(a, host);
  }
  async function answer<T>(a: IncomingMessage, host: string): Promise<T> {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of a as AsyncIterable<Buffer>) { n += c.length; if (n > 16 << 20) throw new HttpError(502, 'host-error', 'That answer is too large.'); parts.push(c); }
    let v: unknown; try { v = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* not ours */ }
    const status = a.statusCode ?? 0, e = v as { error?: unknown; message?: unknown } | undefined;
    if (status === 404 && (!e || e.error === 'not-found')) throw new HttpError(409, 'old', `${info(host).name}’s deck can’t do that yet. It needs an update.`);
    if (status >= 400) throw new HttpError(status === 401 ? 502 : status, typeof e?.error === 'string' ? e.error : 'host-error', typeof e?.message === 'string' ? e.message : `${info(host).name} refused that.`);
    return v as T;
  }
  function info(id: string): HostInfo {
    const h = peers.list().find(x => x.id === id);
    if (!h) throw new HttpError(404, 'unknown-host', 'There is no such machine.');
    return h;
  }
  const online = (id: string): HostInfo => { const h = info(id); if (h.status !== 'online') throw new HttpError(503, 'host-offline', h.error ?? `${h.name} does not answer.`); return h; };
  const check = (r: { from: string; to: string; sid: string }): void => {
    if (!SID.test(r.sid)) throw new HttpError(400, 'bad-request', 'The session id is not valid.');
    if (r.from === r.to) throw new HttpError(400, 'bad-request', 'It is on that machine.');
    online(r.from); online(r.to);
  };

  /** The things as the first machine sees them now, and what the other one says to them. */
  async function look(r: { from: string; sid: string; to: string; items: string[]; paths: string[]; cwd?: string }): Promise<{ there: MoveThere; items: MoveItem[]; plan: MovePlan }> {
    const a = online(r.from), b = online(r.to), paths = [...new Set([...r.items.map(k => k.slice(2)), ...r.paths])];
    const [plan, items] = await Promise.all([json<MovePlan>(r.from, 'GET', `sessions/${r.sid}/move/plan`), paths.length ? json<MoveItem[]>(r.from, 'POST', `sessions/${r.sid}/move/look`, { paths }) : Promise.resolve([])]);
    const scratch = plan.items.filter(i => i.scratch && r.items.includes(i.key)); // Claude's own folders are known to the plan only
    const all = [...items.filter(i => i.warn !== 'gone' && !scratch.some(x => x.path === i.path)), ...scratch], home = b.home ?? plan.home, map = (p: string): string => placeOf(p, plan.home, home, a.name);
    const ask: MoveAsk = {
      sid: r.sid, cwd: r.cwd ?? map(plan.cwd), bytes: plan.talk.bytes + all.reduce((n, i) => n + i.bytes, 0),
      repos: all.filter(i => i.repo).map(i => ({ key: i.key, path: map(i.path), root: map(i.repo!.root), ...(i.repo!.remote ? { remote: i.repo!.remote } : {}), first: i.repo!.first })),
    };
    return { there: await json<MoveThere>(r.to, 'POST', 'move/prepare', ask), items: all, plan };
  }

  const set = (x: Run, p: Partial<MoveState>): void => { x.s = { ...x.s, ...p }; };
  const said = (e: unknown): string => (e instanceof HttpError ? e.message : 'Something went wrong on the way.');

  async function takeBack(x: Run): Promise<string> {
    let more = '';
    if (x.placed) await json(x.r.to, 'POST', `move/${x.s.id}/drop`).catch(e => { log.warn('a move was not dropped', e); more = ` ${info(x.r.to).name} could not be told.`; });
    if (x.ran || x.left) await json<{ ok?: boolean; message?: string }>(x.r.from, 'POST', `sessions/${x.r.sid}/move/goon`, { id: x.s.id, ran: x.ran }).then(r => { if (r?.ok === false) throw new Error(r.message); })
      .catch(e => { log.warn('a session was not started again', e); more += ` It is stopped on ${info(x.r.from).name}; a message starts it again.`; set(x, { stopped: true }); });
    x.placed = x.left = x.ran = false;
    note();
    return more;
  }
  async function fail(x: Run, e: unknown): Promise<void> {
    const why = said(e);
    log.warn(`a move failed while ${x.s.phase}`, e instanceof HttpError ? e.code : e);
    const more = x.r.keep ? '' : await takeBack(x);
    set(x, { phase: 'failed', message: `${why}${more}`, at: Date.now() });
  }

  async function begin(x: Run): Promise<void> {
    const { r } = x, id = x.s.id, post = <T>(host: string, path: string, body?: unknown, idleMs?: number): Promise<T> => json<T>(host, 'POST', path, body, idleMs);
    const { there, items, plan } = await look(r), a = online(r.from), b = online(r.to), need = plan.talk.bytes + items.reduce((n, i) => n + i.bytes, 0);
    if (plan.blocked) throw new HttpError(409, 'blocked', `${plan.blocked}.`);
    if (there.has === 'other') throw new HttpError(409, 'went-on', `${b.name} has a conversation with this id that did not come from here.`);
    if (there.free !== undefined && there.free < need + SPARE) throw new HttpError(507, 'disk-full', `${b.name} has ${sizeText(there.free)} left, and this is ${sizeText(need)}.`);
    const bad = items.find(i => i.repo && there.repos[i.key]?.state === 'other');
    if (bad) throw new HttpError(409, 'in-the-way', `${there.repos[bad.key]!.root} on ${b.name} is something else. Leave ${bad.display} out, or move what is there.`);
    x.stay = plan.items.filter(i => !items.some(y => y.key === i.key) && i.warn !== 'gone').map(i => i.path).slice(0, 20);
    set(x, { total: need });
    const stop = await post<{ ran: boolean }>(r.from, `sessions/${r.sid}/move/stop`, { ...(r.keep ? { only: 'check' } : {}) }, LONG_MS);
    x.ran = stop.ran && !r.keep;

    set(x, { phase: 'copying' });
    const tips = Object.fromEntries(Object.entries(there.repos).map(([k, v]) => [k, v.tips]));
    const out = await peers.call(r.from, { method: 'POST', path: `/api/h/self/sessions/${r.sid}/move/pack`, idleMs: LONG_MS, body: Buffer.from(JSON.stringify({ id, name: a.name, items: items.map(i => i.key), big: r.big, to: { id: r.to, name: b.name }, tips, ...(r.keep ? { copy: true } : {}) })) });
    if ((out.statusCode ?? 0) !== 200) await answer(out, r.from);
    const through = new Transform({ transform(c: Buffer, _e, cb) { set(x, { bytes: x.s.bytes + c.length }); cb(null, c); } });
    out.once('error', e => through.destroy(e)); out.once('aborted', () => through.destroy(new Error('cut off')));
    const arrived = await peers.call(r.to, { method: 'POST', path: `/api/h/self/move/${id}/in`, type: 'application/octet-stream', body: out.pipe(through), idleMs: LONG_MS });
    x.placed = true;
    await answer(arrived, r.to);

    set(x, { phase: 'placing', bytes: need, total: need });
    const roots = Object.fromEntries(Object.entries(there.repos).map(([k, v]) => [k, v.root]));
    const placed = await post<{ cwd: string; notes: string[] }>(r.to, `move/${id}/place`, { cwd: r.cwd, roots }, LONG_MS);
    set(x, { notes: placed.notes, phase: 'starting' });
    if (!r.keep) { await post(r.from, `sessions/${r.sid}/move/left`, { id }); x.left = true; note(); }
    await go(x, r.trust === true);
  }

  async function go(x: Run, trust: boolean): Promise<void> {
    set(x, { phase: 'starting', message: undefined, untrusted: undefined });
    const a = info(x.r.from), r = await json<{ ok: boolean; sid?: string; message?: string; error?: string }>(x.r.to, 'POST', `move/${x.s.id}/start`, { trust, name: info(x.r.to).name, from: { os: a.os, home: a.home }, left: x.stay, again: x.r.again }, 5 * 60_000);
    if (r.ok) { x.waiting = x.left = false; note(); set(x, { phase: 'done', newSid: r.sid ?? x.r.sid, at: Date.now() }); log.info('a session was moved'); return; }
    if (r.error === 'untrusted') { x.waiting = true; set(x, { phase: 'failed', untrusted: true, message: `Claude asks on ${info(x.r.to).name} whether you trust this folder.`, at: Date.now() }); note(); return; }
    throw new HttpError(409, 'not-started', r.message ?? 'It did not start there.');
  }

  async function back(x: Run, why: string): Promise<MoveState> {
    x.waiting = false;
    const more = await takeBack(x);
    set(x, { phase: 'failed', untrusted: undefined, message: `${why}${more}`, at: Date.now() });
    return x.s;
  }
  const both = (x: Run): boolean => [x.r.from, x.r.to].every(id => peers.list().some(h => h.id === id && h.status === 'online'));
  /** It was being started when the hub went: does it run there? If not, it goes on where it was. */
  async function settle(x: Run): Promise<void> {
    await sleep(o.graceMs ?? GRACE_MS, undefined, { ref: false });
    for (;; await sleep(every, undefined, { ref: false })) {
      if (!both(x)) continue;
      const there = await json<{ sid: string; attachable?: boolean }[]>(x.r.to, 'GET', 'sessions').catch(() => undefined);
      if (!there) continue;
      if (there.some(s => s.sid === x.r.sid && s.attachable)) { x.left = false; note(); set(x, { phase: 'done', newSid: x.r.sid, at: Date.now() }); return; }
      await back(x, 'The hub restarted on the way, and it was not moved.');
      return;
    }
  }
  setInterval(() => { for (const x of runs.values()) if (x.waiting && Date.now() - x.s.at > (o.answerMs ?? ANSWER_MS) && both(x)) void back(x, `Nobody said whether the folder on ${info(x.r.to).name} is trusted, so it was not moved.`).catch(e => log.warn('a move was not taken back', e)); }, every).unref();
  if (o.file) {
    let was: unknown; try { was = JSON.parse(readFileSync(o.file, 'utf8')); } catch { /* none under way */ }
    for (const x of Array.isArray(was) ? was as Run[] : []) { if (!SID.test(x?.r?.sid ?? '') || !x.s?.id) continue; runs.set(x.s.id, x); byClient.set(x.r.clientId, x.s.id); if (!x.waiting) void settle(x).catch(e => fail(x, e)); }
  }

  const run = (id: string): Run => { const x = runs.get(id); if (!x) throw new HttpError(404, 'gone', 'The hub does not know about that move. It may have restarted: look for the session on both machines.'); return x; };
  return {
    async prepare(r) {
      check(r);
      const { there, plan } = await look(r);
      return { ...there, plan: plan.name };
    },
    start(r) {
      const had = byClient.get(r.clientId);
      if (had && runs.has(had)) return runs.get(had)!.s;
      check(r);
      for (const [id, x] of runs) if (Date.now() - x.s.at > KEEP_MS) runs.delete(id);
      if ([...runs.values()].some(x => x.r.sid === r.sid && (x.waiting || (x.s.phase !== 'done' && x.s.phase !== 'failed')))) throw new HttpError(409, 'busy', 'This session is being moved already.');
      const x: Run = { s: { id: randomUUID(), phase: 'stopping', from: r.from, to: r.to, sid: r.sid, bytes: 0, total: 0, notes: [], at: Date.now() }, r, ran: false, placed: false, left: false, waiting: false, stay: [] };
      runs.set(x.s.id, x); byClient.set(r.clientId, x.s.id);
      void begin(x).catch(e => fail(x, e));
      return x.s;
    },
    get: id => run(id).s,
    again(id) {
      const x = run(id);
      if (!x.waiting) throw new HttpError(409, 'gone', 'There is nothing to go on with.');
      x.waiting = false; note();
      void go(x, true).catch(e => fail(x, e));
      return x.s;
    },
    async cancel(id) {
      const x = run(id);
      if (!x.waiting) throw new HttpError(409, 'gone', 'There is nothing to take back.');
      return back(x, 'It was not moved.');
    },
  };
}

const str = (v: unknown, most = 4000): string => { if (typeof v !== 'string' || !v || v.length > most) throw new HttpError(400, 'bad-request', 'The request is not valid.'); return v; };
const list = (v: unknown, most: number): string[] => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && !!x && x.length < 4096).slice(0, most);
/** /api/move, /api/move/prepare, /api/move/:id, /api/move/:id/again, /api/move/:id/cancel */
export async function moveApi(mover: Mover, method: string, rest: string, body: () => Promise<Record<string, unknown>>): Promise<unknown> {
  const what = (b: Record<string, unknown>): { from: string; sid: string; to: string; items: string[]; paths: string[] } => ({ from: str(b.from, 100), sid: str(b.sid, 100), to: str(b.to, 100), items: list(b.items, 100).filter(k => /^[rp]:\//.test(k)), paths: list(b.paths, 60) });
  if (method === 'POST' && rest === '') {
    const b = await body();
    return mover.start({ ...what(b), big: list(b.big, 500), cwd: str(b.cwd, 2000), ...(b.trust === true ? { trust: true } : {}), ...(b.keep === true ? { keep: true } : {}), again: list(b.again, 20), clientId: str(b.clientId, 100) });
  }
  if (method === 'POST' && rest === 'prepare') { const b = await body(); return mover.prepare({ ...what(b), ...(typeof b.cwd === 'string' && b.cwd ? { cwd: b.cwd } : {}) }); }
  const m = /^([\w-]{8,64})(?:\/(again|cancel))?$/.exec(rest);
  if (m && method === 'GET' && !m[2]) return mover.get(m[1]!);
  if (m && method === 'POST' && m[2]) return m[2] === 'again' ? mover.again(m[1]!) : mover.cancel(m[1]!);
  throw new HttpError(404, 'not-found', 'There is nothing here.');
}
