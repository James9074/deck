// A machine's part of a move: what there is to take, the pack, and putting in its place what arrived. The hub asks for these one after another.
// Nothing here is removed: the conversation stays where it was and leaves the list, and what is in the way somewhere is left as it is.

import * as fsp from 'node:fs/promises';
import { release, type, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Marks } from '../claude/archive.ts';
import type { Names } from '../claude/names.ts';
import { slugOf } from '../claude/paths.ts';
import { lastRecords } from '../claude/tail.ts';
import type { SessionFiles } from '../claude/transcript.ts';
import { HttpError, type Log, type Router, type Services } from '../services.ts';
import type { SessionSummary } from '../../shared/types.ts';
import { deckSays, placeOf, readList, tellMoved, type MoveAsk, type MoveItem, type MoveManifest, type MovePlan, type MoveThere, type Where } from '../../shared/move.ts';
import { beginsWith, pack, shaOf, unpack, type Source, type Taken } from './pack.ts';
import { createLooker, display, isIn, itemsOf, mkdirs, nameBeside, walk } from './plan.ts';
import { bundle, GitError, inspect, InTheWay, land, sameRemote, tipsOf, type Parcel } from './repo.ts';
import type { Left, Moves } from './store.ts';

const SID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, ID = /^[\w-]{8,64}$/;
const WARM_MS = 60 * 60_000, KEEP_MS = 24 * 60 * 60_000, QUIET_MS = 700, GUARD_MS = 12 * 60_000;

export interface MoveDeps extends Pick<Services, 'config' | 'registry' | 'history' | 'spawn' | 'files' | 'host'> {
  log: Log; moves: Moves; names: Names; pins: Marks;
  sessionFiles(sid: string): Promise<SessionFiles>;
  quietMs?: number;
}

export function registerMove(router: Router, s: MoveDeps): void {
  const { config, log, moves } = s, home = config.home, dir = join(config.dataDir, 'moves');
  const sidOf = (v: string | undefined): string => { if (!v || !SID.test(v)) throw new HttpError(400, 'bad-request', 'The session id is not valid.'); return v; };
  const idOf = (v: unknown): string => { if (typeof v !== 'string' || !ID.test(v)) throw new HttpError(400, 'bad-request', 'The move is not valid.'); return v; };
  const session = (sid: string): SessionSummary => { const x = s.registry.get(sid); if (!x) throw new HttpError(404, 'no-session', 'There is no such session here.'); return x; };
  const osName = (): string => s.host.info().os ?? `${type()} ${release()}`;
  const me = (): Where => ({ name: s.host.info().name || config.hostName, os: osName(), home });
  const strings = (v: unknown, most = 200): string[] => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && !!x && x.length < 4096).slice(0, most);

  async function tidy(): Promise<void> {
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      if (!/^(?:in|out)-/.test(f)) continue;
      const st = await fsp.stat(join(dir, f)).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs > KEEP_MS) await fsp.rm(join(dir, f), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  void tidy();

  /* ------------------------------------------------------------ what there is */

  /** Claude's scratch folders of a session. They have their own place on every machine. */
  async function scratchOf(x: SessionSummary): Promise<{ path: string; as: 'job' | 'pad' }[]> {
    const out: { path: string; as: 'job' | 'pad' }[] = [];
    const has = async (p: string): Promise<boolean> => { for await (const f of walk(p)) { void f; return true; } return false; };
    const job = join(config.claudeDir, 'jobs', x.sid.slice(0, 8), 'tmp');
    if (await has(job).catch(() => false)) out.push({ path: job, as: 'job' });
    const uid = userInfo().uid;
    for (const root of [`/tmp/claude-${uid}`, `/private/tmp/claude-${uid}`]) {
      for (const slug of await fsp.readdir(root).catch(() => [])) { const p = join(root, slug, x.sid, 'scratchpad'); if (await has(p).catch(() => false)) out.push({ path: await fsp.realpath(p), as: 'pad' }); }
      if (out.some(o => o.as === 'pad')) break;
    }
    return out.filter((o, i) => out.findIndex(y => y.path === o.path) === i);
  }

  interface Talk { main?: string; rest: { path: string; rel: string; size: number; mode: number; mtime: number }[]; bytes: number; files: number }
  async function talkOf(sid: string): Promise<Talk> {
    const f = await s.sessionFiles(sid), mains = await Promise.all(f.main.map(async p => ({ p, st: await fsp.stat(p) })));
    const main = mains.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)[0], rest = new Map<string, Talk['rest'][number]>();
    for (const d of f.dirs) for await (const w of walk(d)) if (w.link === undefined && (!rest.has(w.rel) || rest.get(w.rel)!.size < w.size)) rest.set(w.rel, { path: w.path, rel: w.rel, size: w.size, mode: w.mode, mtime: w.mtime });
    const all = [...rest.values()];
    return { ...(main ? { main: main.p } : {}), rest: all, bytes: (main?.st.size ?? 0) + all.reduce((n, r) => n + r.size, 0), files: all.length + (main ? 1 : 0) };
  }

  const whyNot = (x: SessionSummary): string | undefined =>
    x.local ? `It runs on ${x.via ? 'OpenRouter, with settings' : 'a model'} of this machine. “Go on in a new session” takes its conversation along`
      : x.kind === 'interactive' || (x.kind !== 'background' && x.pid !== undefined) ? 'It runs in a terminal there. End it there first' : undefined;
  const whyNotYet = (x: SessionSummary): string | undefined =>
    x.state === 'needs' && x.attachable ? 'It waits for your answer' : x.state === 'working' ? 'It is working' : x.agents.running || x.workflows.running ? 'Agents of it are working' : x.queued ? 'It has messages waiting' : undefined;

  router.on('GET', 'sessions/:sid/move/plan', async (c): Promise<MovePlan> => {
    const x = session(sidOf(c.params.sid)), look = createLooker(home), [made, talk, agents, scratch] = await Promise.all([s.history.made(x.sid).catch(() => undefined), talkOf(x.sid), s.history.agents(x.sid).catch(() => undefined), scratchOf(x)]);
    if (!talk.main) throw new HttpError(409, 'nothing', 'This session has no conversation yet.');
    const came = moves.came(x.sid), items = await itemsOf(look, x.cwd, made?.files ?? [], [config.claudeDir, config.dataDir, config.configDir, ...scratch.map(p => p.path)], came ? { from: came.fromName, paths: came.paths ?? [] } : undefined);
    for (const p of scratch) { const i = await look.item(p.path, 'deck', { why: 'Its scratch files', scratch: true }); if (i) items.push(i); }
    const no = whyNot(x), later = whyNotYet(x);
    return {
      sid: x.sid, name: x.name, cwd: x.cwd, cwdDisplay: x.cwdDisplay, home, os: osName(), talk: { bytes: talk.bytes, files: talk.files }, items,
      running: x.attachable ? (agents?.commands ?? []).map(r => r.title || r.cmd.slice(0, 80)).slice(0, 12) : [],
      ...(no ? { blocked: no } : {}), ...(later ? { busy: later } : {}), ...(x.contextPct !== undefined ? { contextPct: x.contextPct } : {}),
      ...(Date.now() - x.updatedAt < WARM_MS ? { warmUntil: x.updatedAt + WARM_MS } : {}), ...(came ? { came: { from: came.from, at: came.at } } : {}),
    };
  });

  /** What Claude or the person named. */
  router.on('POST', 'sessions/:sid/move/look', async (c): Promise<MoveItem[]> => {
    session(sidOf(c.params.sid));
    const look = createLooker(home), out: MoveItem[] = [];
    for (const p of strings((await c.json<{ paths?: unknown }>()).paths, 60)) {
      const abs = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
      if (!isAbsolute(abs) || abs.includes('\0')) continue;
      const path = normalize(abs).replace(/(.)\/+$/, '$1');
      if (isIn(config.configDir, path) || isIn(config.dataDir, path) || (isIn(config.claudeDir, path) && !isIn(join(config.claudeDir, 'jobs'), path))) continue; // the deck's and Claude's own
      const i = await look.item(path, 'claude');
      if (i && !out.some(o => o.key === i.key)) out.push(i);
    }
    return out;
  });

  /** Claude's answer to the question about it, once there is one. */
  router.on('GET', 'sessions/:sid/move/list', async c => {
    const x = session(sidOf(c.params.sid)), talk = await talkOf(x.sid);
    const recs = talk.main ? await lastRecords(talk.main, 400, { maxBytes: 12 << 20, want: h => /"type":"(?:user|assistant)"/.test(h) || !h.startsWith('{"type"') }) : [];
    let asked = -1;
    const textOf = (content: unknown): string => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(b => ((b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('\n') : '');
    const said = recs.map(r => ({ id: String(r.rec.uuid ?? ''), type: r.rec.type as string, side: r.rec.isSidechain === true, text: textOf((r.rec.message as { content?: unknown } | undefined)?.content) }));
    said.forEach((r, i) => { if (r.type === 'user' && !r.side && deckSays(r.text)?.step === 'list') asked = i; });
    if (asked < 0) return { state: 'none' };
    const asked_ = said[asked]!.id, answers = said.slice(asked + 1).filter(r => r.type === 'assistant' && !r.side && r.text.trim()).map(r => r.text);
    for (const a of [...answers].reverse()) { const list = readList(a); if (list) return { state: 'done', asked: asked_, list }; }
    const busy = x.state === 'working' || (x.state === 'needs' && x.attachable);
    return { state: x.state === 'needs' && x.attachable ? 'needs' : busy || !answers.length ? 'working' : 'unread', asked: asked_ };
  });

  router.on('POST', 'move/prepare', async (c): Promise<MoveThere> => {
    const a = await c.json<MoveAsk>(), cwd = folderOf(a.cwd), sid = sidOf(a.sid), info = s.host.info(), fs = await fsp.statfs(home).catch(() => undefined);
    const exists = await fsp.stat(cwd).then(st => st.isDirectory(), () => false), repos: MoveThere['repos'] = {};
    const known = exists || a.repos.length ? await s.spawn.options().then(o => o.dirs.map(d => d.path), () => []) : [];
    for (const r of (Array.isArray(a.repos) ? a.repos : []).slice(0, 60)) {
      const root = folderOf(r.root);
      let at = root, c0 = await inspect(root).catch(() => undefined);
      const kin = (x: typeof c0): boolean => !!x && (sameRemote(x.remote, r.remote) || x.first.some(f => strings(r.first).includes(f)));
      if (!kin(c0)) for (const d of known) { // the same one elsewhere on this machine
        const x = isIn(home, d) ? await inspect(d).catch(() => undefined) : undefined;
        if (x && !x.worktree && kin(x) && !await fsp.lstat(root).catch(() => undefined)) { c0 = x; at = x.root; break; }
      }
      const same = kin(c0) && await fsp.realpath(c0!.root) === await fsp.realpath(at).catch(() => at);
      repos[r.key] = { root: at, state: same ? 'same' : await fsp.lstat(at).then(() => true, () => false) && await fsp.readdir(at).then(l => l.length > 0, () => true) ? 'other' : 'none', tips: same ? await tipsOf(at) : [] };
    }
    const mine = await s.sessionFiles(sid), trusted = exists ? await s.spawn.trusts?.(cwd) : undefined;
    return {
      home, os: osName(), ...(info.cliVersion ? { cli: info.cliVersion } : {}), ...(fs ? { free: Number(fs.bavail) * Number(fs.bsize) } : {}),
      cwd: { path: cwd, display: display(cwd, home), exists, ...(trusted !== undefined ? { trusted } : {}) }, repos,
      ...(mine.main.length ? { has: moves.isAway(sid) || moves.left(sid) ? 'old' as const : 'other' as const } : {}),
    };
  });

  function folderOf(v: unknown): string {
    if (typeof v !== 'string' || !v || v.length > 2000 || /[\u0000-\u001f\u007f]/.test(v)) throw new HttpError(400, 'bad-cwd', 'That folder is not valid.');
    const p = v === '~' ? home : v.startsWith('~/') ? join(home, v.slice(2)) : v;
    if (!isAbsolute(p)) throw new HttpError(400, 'bad-cwd', 'That folder is not valid.');
    const n = normalize(p);
    return n.length > 1 ? n.replace(/\/+$/, '') : n;
  }

  /* -------------------------------------------------------------- the one it leaves */

  const leaving = new Map<string, { sid: string; left: Left }>(), guards = new Map<string, NodeJS.Timeout>();
  /** It was stopped for a move. If nobody says any more what came of that (the hub restarted), it goes on here. */
  function unless(sid: string): void {
    over(sid);
    const t = setTimeout(() => {
      guards.delete(sid);
      if ([...packing].includes(sid)) { unless(sid); return; }
      if (!moves.isAway(sid) && !s.registry.get(sid)?.attachable) { log.warn('a move was not finished; the session goes on here'); void s.spawn.act(sid, 'background', { trust: true }).catch(() => undefined); } // it ran in that folder
    }, GUARD_MS);
    t.unref(); guards.set(sid, t);
  }
  function over(sid: string): void { clearTimeout(guards.get(sid)); guards.delete(sid); }
  const packing = new Set<string>();

  router.on('POST', 'sessions/:sid/move/stop', async c => {
    const sid = sidOf(c.params.sid), check = (await c.json<{ only?: unknown } | null>())?.only === 'check';
    await s.registry.refresh().catch(() => undefined);
    const x = session(sid), no = whyNot(x), later = whyNotYet(x);
    if (no) throw new HttpError(409, 'blocked', `${no}.`);
    if (later) throw new HttpError(409, 'busy', `${later}. It can move when that is over.`);
    if (check) return { ok: true, ran: x.attachable };
    const ran = x.attachable;
    if (ran) {
      const r = await s.spawn.act(sid, 'stop');
      if (!r.ok) throw new HttpError(409, 'not-stopped', r.message ?? 'It could not be stopped.');
    }
    // Until nothing is written any more.
    let was = -1, still = 0;
    for (let i = 0; i < 40; i++) {
      await s.registry.refresh().catch(() => undefined);
      const now = (await talkOf(sid)).bytes;
      if (!s.registry.get(sid)?.attachable && now === was) { if (++still >= 2) { if (ran) unless(sid); return { ok: true, ran, bytes: now }; } } else still = 0;
      was = now;
      await new Promise(r => setTimeout(r, s.quietMs ?? QUIET_MS));
    }
    throw new HttpError(409, 'not-stopped', 'It did not stop.');
  });

  router.on('POST', 'sessions/:sid/move/pack', async c => {
    const sid = sidOf(c.params.sid), x = session(sid), b = await c.json<{ id?: unknown; name?: unknown /* of this machine, as the hub calls it */; items?: unknown; big?: unknown; to?: { id?: unknown; name?: unknown }; tips?: Record<string, unknown>; copy?: unknown }>(), id = idOf(b.id);
    const out = join(dir, `out-${id}`), look = createLooker(home), talk = await talkOf(sid), scratch = await scratchOf(x);
    if (!talk.main) throw new HttpError(409, 'nothing', 'This session has no conversation yet.');
    await fsp.rm(out, { recursive: true, force: true }); await fsp.mkdir(out, { recursive: true, mode: 0o700 });
    const left: Left = { to: String(b.to?.id ?? ''), toName: String(b.to?.name ?? ''), at: Date.now(), files: {}, repos: {}, startedAt: x.startedAt };
    const man: MoveManifest = {
      v: 1, id, sid, ...(x.shortId ? { shortId: x.shortId } : {}), from: { id: config.hostId, name: typeof b.name === 'string' && b.name ? b.name : me().name, home }, name: x.name, cwd: x.cwd, home, startedAt: x.startedAt,
      ...(x.model ? { model: x.model.id } : {}), ...(x.effort ? { effort: x.effort } : {}), ...(x.permissionMode ? { mode: x.permissionMode } : {}), ...(s.names.of(sid) ? { title: s.names.of(sid)! } : {}), ...(s.pins.at(sid) !== undefined ? { pinnedAt: s.pins.at(sid)! } : {}), ...(b.copy === true ? { copy: true as const } : {}), repos: [], trees: [],
    };
    const abs = new Map<string, string>(); // in the pack -> here
    async function* sources(): AsyncGenerator<Source> {
      const now = Math.round(Date.now());
      for (const [n, key] of strings(b.items).entries()) {
        const path = key.slice(2), as = key.startsWith('r:') ? 'repo' : 'path';
        if (!isAbsolute(path)) continue;
        if (as === 'repo') {
          const co = await inspect(path);
          if (!co) throw new HttpError(409, 'gone', `${display(path, home)} is no checkout any more.`);
          const big = strings(b.big, 500), leave = ((await look.item(path, 'deck'))?.repo?.big ?? []).filter(f => !big.includes(join(co.path, f.path))).map(f => f.path), file = join(out, `${n}.bundle`);
          const parcel = await bundle(co, id, strings(b.tips?.[key], 500), leave, file);
          left.repos[co.path] = { head: parcel.head, tree: parcel.tree };
          man.repos.push({ key, path: co.path, root: co.root, worktree: co.worktree, ...(co.remote ? { remote: co.remote } : {}), first: co.first, file: `repo/${n}.bundle`, parcel });
          yield { as: `repo/${n}.bundle`, from: file, size: (await fsp.stat(file)).size, mode: 0o600, mtime: now };
          await fsp.rm(file, { force: true });
        } else {
          const pad = scratch.find(p => p.path === path);
          man.trees.push({ as: `tree/${n}`, path, ...(pad ? { scratch: pad.as } : {}) });
          for await (const w of walk(path)) { const e = `tree/${n}/${w.rel || basename(path)}`; abs.set(e, w.path); yield { as: e, from: w.path, size: w.size, mode: w.mode, mtime: w.mtime, ...(w.link !== undefined ? { link: w.link } : {}) }; }
        }
      }
      for (const r of talk.rest) yield { as: `talk/${sid}/${r.rel}`, from: r.path, size: (await fsp.stat(r.path)).size, mode: r.mode, mtime: r.mtime };
      const st = await fsp.stat(talk.main!);
      yield { as: `talk/${sid}.jsonl`, from: talk.main!, size: st.size, mode: 0o600, mtime: Math.round(st.mtimeMs) };
      yield { as: 'manifest.json', size: 0, mode: 0o600, mtime: now, data: Buffer.from(JSON.stringify(man)) }; // last: the bundles say what is in it
    }
    leaving.set(id, { sid, left }); packing.add(sid);
    c.res.statusCode = 200;
    c.res.setHeader('Content-Type', 'application/octet-stream');
    try {
      await pipeline(pack(sources(), (e, sha) => { const p = abs.get(e.as); if (p) left.files[p] = sha; }), c.res);
    } catch (e) {
      log.warn('a session could not be packed', e);
      leaving.delete(id);
      c.res.destroy();
    } finally { packing.delete(sid); await fsp.rm(out, { recursive: true, force: true }).catch(() => undefined); }
    return undefined;
  });

  router.on('POST', 'sessions/:sid/move/left', async c => {
    const sid = sidOf(c.params.sid), id = idOf((await c.json<{ id?: unknown }>()).id), l = leaving.get(id);
    if (!l || l.sid !== sid) throw new HttpError(409, 'gone', 'This machine does not know about that move any more.');
    moves.setLeft(sid, l.left);
    over(sid); leaving.delete(id);
    await s.registry.refresh().catch(() => undefined);
    return { ok: true };
  });

  /** It did not happen: it goes on here, as it was. */
  router.on('POST', 'sessions/:sid/move/goon', async c => {
    const sid = sidOf(c.params.sid), b = await c.json<{ id?: unknown; ran?: unknown }>();
    if (typeof b.id === 'string') leaving.delete(b.id);
    over(sid); moves.back(sid);
    await s.registry.refresh().catch(() => undefined);
    const x = s.registry.get(sid);
    if (b.ran !== true || !x || x.attachable) return { ok: true };
    return s.spawn.act(sid, 'background', { trust: true });
  });

  /* ------------------------------------------------------------- the one it comes to */

  const inDir = (id: string): string => join(dir, `in-${id}`);
  interface Placed { manifest: MoveManifest; cwd: string; came: { was: string; now: string; note?: string }[]; notes: string[]; known: boolean }

  router.on('POST', 'move/:id/in', async c => {
    const id = idOf(c.params.id), at = inDir(id);
    await fsp.rm(at, { recursive: true, force: true }); await fsp.mkdir(at, { recursive: true, mode: 0o700 });
    try {
      const r = await unpack(c.req, join(at, 'pack'));
      await fsp.writeFile(join(at, 'entries.json'), JSON.stringify(r.entries), { mode: 0o600 });
      return { ok: true, bytes: r.bytes, files: r.entries.length };
    } catch (e) {
      await fsp.rm(at, { recursive: true, force: true }).catch(() => undefined);
      throw new HttpError((e as NodeJS.ErrnoException).code === 'ENOSPC' ? 507 : 502, 'not-arrived', (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'The disk there is full.' : `It did not arrive whole: ${(e as Error).message}.`);
    }
  });

  const moveFile = async (from: string, to: string, open = false): Promise<void> => {
    await (open ? mkdirs(dirname(to)) : fsp.mkdir(dirname(to), { recursive: true }));
    try { await fsp.rename(from, to); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      const tmp = `${to}.deck-${process.pid}`;
      await fsp.copyFile(from, tmp); await fsp.rename(tmp, to); await fsp.rm(from, { force: true });
    }
  };
  /** One file in its place. What is there already stays, unless it is what left from here. */
  async function placeFile(from: string, e: Taken, to: string, was: Left | undefined, kept: string, host: string): Promise<'new' | 'same' | 'over' | 'beside'> {
    const there = await fsp.lstat(to).catch(() => undefined);
    const put = async (path: string): Promise<void> => {
      if (e.link !== undefined) { await mkdirs(dirname(path)); await fsp.symlink(e.link, path); return; }
      await fsp.chmod(from, e.mode || 0o644);
      if (e.mtime) await fsp.utimes(from, e.mtime / 1000, e.mtime / 1000);
      await moveFile(from, path, !isIn(config.claudeDir, path));
    };
    if (!there) { await put(to); return 'new'; }
    if (e.link !== undefined) return there.isSymbolicLink() && await fsp.readlink(to) === e.link ? 'same' : 'beside';
    if (there.isFile()) {
      const sha = await shaOf(to);
      if (sha === e.sha) return 'same';
      if (was?.files[to] === sha) { await moveFile(to, join(kept, 'files', to)); await put(to); return 'over'; }
    }
    for (let n = 1; ; n++) { const p = nameBeside(to, host, n); if (!await fsp.lstat(p).catch(() => undefined)) { await put(p); return 'beside'; } }
  }

  router.on('POST', 'move/:id/place', async (c): Promise<{ ok: true; cwd: string; notes: string[] }> => {
    const id = idOf(c.params.id), at = inDir(id), from = join(at, 'pack'), kept = join(dir, 'kept', id), b = await c.json<{ cwd?: unknown; roots?: Record<string, unknown> }>();
    const man = JSON.parse(await fsp.readFile(join(from, 'manifest.json'), 'utf8')) as MoveManifest, entries = JSON.parse(await fsp.readFile(join(at, 'entries.json'), 'utf8')) as Taken[], sid = sidOf(man.sid), was = moves.left(sid);
    if (man.v !== 1) throw new HttpError(409, 'newer', 'That move comes from a newer deck.');
    const x = s.registry.get(sid);
    if (x && (x.attachable || x.pid !== undefined)) throw new HttpError(409, 'runs-here', 'This session runs on this machine as well.');
    const map = (p: string): string => placeOf(p, man.home, home, man.from.name), notes: string[] = [], came: Placed['came'] = [];
    // The conversation first: whether it can be here at all. Nothing is placed before that.
    const mine = await s.sessionFiles(sid), jsonl = join(from, 'talk', `${sid}.jsonl`);
    for (const f of mine.main) if (!await beginsWith(jsonl, f)) throw new HttpError(409, 'went-on', 'The conversation went on on this machine in the meantime, so it is another one now.');

    const landed = new Map<string, string>();
    for (const r of man.repos) {
      const root = typeof b.roots?.[r.key] === 'string' ? folderOf(b.roots[r.key]) : map(r.root), path = r.worktree && isIn(r.root, r.path) ? join(root, r.path.slice(r.root.length)) : r.worktree ? map(r.path) : root;
      try {
        const l = await land(r.parcel as Parcel, join(from, r.file), id, { root, path, worktree: r.worktree, ...(r.remote ? { remote: r.remote } : {}), from: man.from.name, name: man.name, ...(was?.repos[path] ? { was: was.repos[path] } : {}) });
        landed.set(r.path, l.path);
        const note = [l.branch && l.branch !== r.parcel.branch ? `On branch ${l.branch}` : '', ...l.notes].filter(Boolean).join('. ');
        came.push({ was: r.path, now: l.path, ...(note ? { note } : {}) });
        notes.push(...l.notes);
      } catch (e) {
        if (e instanceof InTheWay) throw new HttpError(409, 'in-the-way', `${e.message}.`);
        if (e instanceof GitError) throw new HttpError(409, 'git', `git could not put ${display(path, home)} in its place: ${e.message}.`);
        throw e;
      }
    }
    const inRepo = (p: string): string | undefined => { for (const [a, l] of landed) if (isIn(a, p)) return join(l, p.slice(a.length)); return undefined; };
    let cwd = inRepo(man.cwd) ?? (typeof b.cwd === 'string' ? folderOf(b.cwd) : map(man.cwd));
    await mkdirs(cwd);
    cwd = await fsp.realpath(cwd);
    const slug = slugOf(cwd), talkTo = join(config.claudeDir, 'projects', slug), uid = userInfo().uid;

    for (const t of man.trees) {
      const base = t.scratch === 'job' ? join(config.claudeDir, 'jobs', sid.slice(0, 8), 'tmp') : t.scratch === 'pad' ? `/tmp/claude-${uid}/${slug}/${sid}/scratchpad` : inRepo(t.path) ?? map(t.path);
      const own = entries.filter(e => e.as.startsWith(`${t.as}/`)), single = own.length === 1 && own[0]!.as === `${t.as}/${basename(t.path)}`, beside: string[] = [];
      for (const e of own) {
        const rel = e.as.slice(t.as.length + 1), to = single ? base : join(base, ...rel.split('/'));
        if (await placeFile(join(from, ...e.as.split('/')), e, to, was, kept, man.from.name) === 'beside') beside.push(to);
      }
      const note = beside.length ? `${beside.length === 1 ? `${display(beside[0]!, home)} was there already and is another one` : `${beside.length} files were there already and are others`}, so what came is beside ${beside.length === 1 ? 'it' : 'them'}, named “(from ${man.from.name})”` : '';
      if (note) notes.push(note);
      came.push({ was: t.path, now: base, ...(note ? { note } : {}) });
    }

    for (const f of mine.main) if (dirname(f) !== talkTo) await moveFile(f, join(kept, 'talk', basename(dirname(f)), basename(f))); // the beginning of what came; two files of one id would be one too many
    for (const e of entries) {
      if (!e.as.startsWith('talk/') || e.as === `talk/${sid}.jsonl`) continue;
      const to = join(talkTo, ...e.as.split('/').slice(1)), src = join(from, ...e.as.split('/'));
      const there = await fsp.stat(to).catch(() => undefined);
      if (there && !await beginsWith(src, to)) await moveFile(to, join(kept, 'talk', slug, ...e.as.split('/').slice(1)));
      await moveFile(src, to);
    }
    await fsp.chmod(jsonl, 0o600);
    await fsp.copyFile(jsonl, join(at, 'talk.jsonl'));
    await moveFile(jsonl, join(talkTo, `${sid}.jsonl`));
    const job = await fsp.readFile(join(config.claudeDir, 'jobs', sid.slice(0, 8), 'state.json'), 'utf8').then(t => JSON.parse(t) as { sessionId?: unknown; cwd?: unknown; worktreePath?: unknown }, () => undefined), known = job?.sessionId === sid;
    const saved = known && [job.worktreePath, job.cwd].find((x): x is string => typeof x === 'string'), woken = saved && await fsp.realpath(saved).catch(() => saved); // Claude Code wakes a job where it was
    if (woken && woken !== cwd) notes.push(`Claude Code wakes this session in ${display(woken, home)}, where it was before. Work in ${display(cwd, home)} from now on`);
    await fsp.writeFile(join(at, 'placed.json'), JSON.stringify({ manifest: man, cwd, came, notes, known } satisfies Placed), { mode: 0o600 });
    return { ok: true, cwd, notes };
  });

  router.on('POST', 'move/:id/start', async c => {
    const id = idOf(c.params.id), at = inDir(id), b = await c.json<{ trust?: unknown; name?: unknown; from?: Partial<Where>; left?: unknown; again?: unknown }>();
    let p: Placed;
    try { p = JSON.parse(await fsp.readFile(join(at, 'placed.json'), 'utf8')) as Placed; } catch { throw new HttpError(409, 'gone', 'This machine does not know about that move any more.'); }
    const m = p.manifest, mode = m.mode, note = tellMoved({
      from: { name: m.from.name, home: m.home, ...(typeof b.from?.os === 'string' ? { os: b.from.os } : {}) }, to: { ...me(), ...(typeof b.name === 'string' && b.name ? { name: b.name } : {}) }, cwd: { was: m.cwd, now: p.cwd }, came: p.came, left: strings(b.left, 20), again: strings(b.again, 20), notes: p.notes, ...(m.copy ? { copy: true } : {}),
    });
    if (!s.spawn.resume) throw new HttpError(501, 'not-here', 'This server cannot do that.');
    const r = await s.spawn.resume(m.sid, { cwd: p.cwd, name: m.title ?? m.name, prompt: note, ...(m.model ? { model: m.model } : {}), ...(m.effort ? { effort: m.effort } : {}), ...(mode ? { mode } : {}), ...(m.copy ? { copy: true } : {}), flags: !p.known, trust: b.trust === true });
    if (!r.ok) return r;
    const sid = r.sid ?? m.sid;
    if (!m.copy) {
      moves.setCame(m.sid, { from: m.from.id, fromName: m.from.name, at: Date.now(), startedAt: m.startedAt, cwd: p.cwd, paths: p.came.filter(x => !m.trees.some(t => t.scratch && t.path === x.was)).map(x => x.now) });
      s.registry.annotate(m.sid, { startedAt: m.startedAt });
      if (m.pinnedAt !== undefined) try { s.pins.set(m.sid, true); } catch { /* it is not pinned then */ }
    }
    if (m.title) try { s.names.set(sid, m.title); } catch { /* Claude's own then */ }
    await s.registry.refresh().catch(() => undefined);
    await fsp.rm(at, { recursive: true, force: true }).catch(() => undefined);
    return { ok: true, sid, shortId: r.shortId, cwd: p.cwd };
  });

  /** The conversation is taken away again; files that were placed stay, and nothing was overwritten. */
  router.on('POST', 'move/:id/drop', async c => {
    const id = idOf(c.params.id), at = inDir(id), kept = join(dir, 'kept', id);
    const p = await fsp.readFile(join(at, 'placed.json'), 'utf8').then(t => JSON.parse(t) as Placed, () => undefined);
    if (p) {
      const main = join(config.claudeDir, 'projects', slugOf(p.cwd), `${p.manifest.sid}.jsonl`), copy = join(at, 'talk.jsonl');
      if (await shaOf(main).catch(() => '') === await shaOf(copy).catch(() => '-')) await moveFile(main, join(kept, 'talk', 'not-started', basename(main)));
    }
    await fsp.rm(at, { recursive: true, force: true }).catch(() => undefined);
    await s.registry.refresh().catch(() => undefined);
    return { ok: true };
  });

  for (const [sid, m] of moves.all().came) s.registry.annotate(sid, { startedAt: m.startedAt });
}
