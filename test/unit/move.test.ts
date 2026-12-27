import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createPaths, slugOf } from '../../server/claude/paths.ts';
import { silentLog } from '../../server/log.ts';
import { createMover, type Mover } from '../../server/move/hub.ts';
import { registerMove } from '../../server/move/node.ts';
import { belongsTo, createLooker, isSecret, itemsOf, nameBeside } from '../../server/move/plan.ts';
import { createMoves, type Moves } from '../../server/move/store.ts';
import { createRouter } from '../../server/router.ts';
import { HttpError } from '../../server/services.ts';
import { askList, deckSays, placeOf, readList, sizeText, tellMoved, type MoveItem, type MovePlan, type MoveState } from '../../shared/move.ts';
import { after, clean, folder, listen, until, type Any } from './hubrig.ts';

afterEach(clean); afterEach(() => { opts = undefined; });
const SID = 'aaaaaaaa-1111-4222-8333-444455556666';
const put = (p: string, text: string): void => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); };
const read = (p: string): string => readFileSync(p, 'utf8');
const g = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, '');
const rec = (o: object): string => `${JSON.stringify(o)}\n`;

interface Machine { id: string; home: string; claude: string; moves: Moves; s: Any; started: Any[]; acts: string[]; files: string[]; resume: (sid: string, o: Any) => Any; port: number; talk(): string | undefined }
async function machine(id: string, name: string): Promise<Machine> {
  const home = realpathSync(folder()), claude = join(home, '.claude'), data = join(home, '.local/share/deck'); mkdirSync(join(claude, 'projects'), { recursive: true }); mkdirSync(data, { recursive: true });
  const m: Machine = { id, home, claude, moves: createMoves(data, silentLog), s: undefined, started: [], acts: [], files: [], resume: () => undefined, port: 0, talk() { for (const d of readdirSync(join(claude, 'projects'))) { const f = join(claude, 'projects', d, `${SID}.jsonl`); if (existsSync(f)) return f; } return undefined; } };
  const paths = createPaths({ claudeDir: claude, home }); after(() => (paths as Any).stop?.());
  const router = createRouter(silentLog);
  registerMove(router, {
    config: { hostId: id, hostName: name, home, claudeDir: claude, dataDir: data, configDir: join(home, '.config/deck') } as Any, log: silentLog, moves: m.moves, names: { of: () => undefined, set: () => undefined } as Any, pins: { at: () => undefined, set: () => undefined } as Any,
    registry: { get: (sid: string) => (m.s?.sid === sid && !(m.moves.isAway(sid) && !m.s.attachable) ? m.s : undefined), refresh: async () => undefined, annotate: (_: string, p: Any) => { if (m.s) Object.assign(m.s, p); } } as Any,
    history: { made: async () => ({ files: m.files.map(path => ({ path, op: 'write', count: 1 })) }), agents: async () => ({ commands: [{ title: 'npm run dev', cmd: 'npm run dev' }] }) } as Any,
    spawn: {
      options: async () => ({ dirs: [] }), trusts: async () => true,
      act: async (sid: string, a: string) => { m.acts.push(a); if (a === 'background' && (m as Any).stays) return { ok: false, error: 'untrusted', message: 'Workspace not trusted' }; if (m.s) m.s.attachable = a === 'background'; return { ok: true }; },
      resume: async (sid: string, o: Any) => { m.started.push(o); const r = m.resume(sid, o); if (r) return r; m.s = { sid, shortId: sid.slice(0, 8), kind: 'background', name: o.name, cwd: o.cwd, cwdDisplay: o.cwd, state: 'idle', attachable: true, agents: { running: 0 }, workflows: { running: 0 }, queued: 0, startedAt: 1, updatedAt: Date.now() }; return { ok: true, sid, shortId: sid.slice(0, 8) }; },
    } as Any,
    quietMs: 5, files: {} as Any, host: { info: () => ({ id, name, os: id === 'a' ? 'macOS 26' : 'Ubuntu', cliVersion: '2.1.332' }) } as Any, sessionFiles: async sid => { await new Promise(r => setTimeout(r, 5)); (paths as Any).fresh?.(); return createPaths({ claudeDir: claude, home }).session(sid); },
  });
  router.on('GET', 'sessions', async () => (m.s ? [m.s] : []));
  m.port = await listen(createServer((req, res) => { const u = new URL(`http://x${req.url}`); void router.dispatch(req, res, u, u.pathname.replace('/api/h/self/', '')); }));
  return m;
}
let opts: Any;
function hubOf(...ms: Machine[]): { mover: Mover; spoil?: (path: string) => Transform | undefined; offline: Set<string>; names: Record<string, string> } {
  const h: Any = { offline: new Set<string>(), names: { a: 'Mac mini', b: 'Desktop' } };
  h.mover = createMover({
    has: () => true, list: () => ms.map(m => ({ id: m.id, name: h.names[m.id], status: h.offline.has(m.id) ? 'offline' : 'online', home: m.home, os: 'x' })) as Any,
    call: (id, o) => new Promise<IncomingMessage>((ok, no) => {
      const m = ms.find(x => x.id === id)!, spoil = h.spoil?.(o.path);
      if (spoil instanceof Error) { no(spoil); return; }
      const r = request({ port: m.port, host: '127.0.0.1', path: o.path, method: o.method, headers: o.body ? { 'content-type': o.type ?? 'application/json' } : {} }, ok);
      r.on('error', () => no(new HttpError(502, 'host-error', 'it stopped answering')));
      if (o.body instanceof Readable) { const body = spoil ? o.body.pipe(spoil) : o.body; body.on('error', () => r.destroy()); body.pipe(r); } else r.end(o.body);
    }),
  }, silentLog, opts);
  return h;
}
const over = async (mv: Mover, id: string): Promise<MoveState> => { await until(() => ['done', 'failed'].includes(mv.get(id).phase), 15_000); return mv.get(id); };
/** A session in a repository on A, with everything a session has. */
async function ready(): Promise<{ a: Machine; b: Machine; repo: string; h: ReturnType<typeof hubOf> }> {
  const a = await machine('a', 'Mac mini'), b = await machine('b', 'Desktop'), repo = join(a.home, 'dev/app');
  mkdirSync(repo, { recursive: true }); g(repo, 'init', '-q', '-b', 'main'); put(join(repo, 'x.txt'), 'x'); put(join(repo, '.gitignore'), '.env\n'); g(repo, 'add', '-A'); g(repo, 'commit', '-qm', 'one'); put(join(repo, 'x.txt'), 'changed'); put(join(repo, '.env'), 'S=1');
  put(join(a.home, 'notes/plan.md'), 'the plan'); put(join(a.home, 'notes/more/a.txt'), 'a');
  const dir = join(a.claude, 'projects', slugOf(repo));
  put(join(dir, `${SID}.jsonl`), rec({ type: 'user', uuid: 'u1', message: { content: 'hello' } }) + rec({ type: 'assistant', uuid: 'u2', message: { content: [{ type: 'text', text: 'hi' }] } }));
  put(join(dir, SID, 'subagents/agent-a1.jsonl'), rec({ type: 'user' })); put(join(dir, SID, 'tool-results/r.txt'), 'long');
  put(join(a.claude, 'jobs', SID.slice(0, 8), 'state.json'), JSON.stringify({ sessionId: SID })); put(join(a.claude, 'jobs', SID.slice(0, 8), 'tmp/scratch.py'), 'print(1)');
  a.s = { sid: SID, shortId: SID.slice(0, 8), kind: 'background', name: 'My app', cwd: repo, cwdDisplay: '~/dev/app', state: 'idle', attachable: true, agents: { running: 0 }, workflows: { running: 0 }, queued: 0, startedAt: 111, updatedAt: Date.now(), model: { id: 'claude-opus-5-5' }, effort: 'high', permissionMode: 'auto', contextPct: 40 };
  a.files = [join(repo, 'x.txt'), join(a.home, 'notes/plan.md'), join(a.home, 'notes/more/a.txt'), join(a.home, 'gone.txt'), '/tmp/zz'];
  return { a, b, repo, h: hubOf(a, b) };
}
const plan = async (m: Machine): Promise<MovePlan> => (await fetch(`http://127.0.0.1:${m.port}/api/h/self/sessions/${SID}/move/plan`)).json() as Promise<MovePlan>;
const req = (from: string, to: string, p: MovePlan, o: Any = {}): Any => ({ from, to, sid: SID, items: p.items.filter(i => i.on).map(i => i.key), paths: [], big: [], cwd: p.cwd, again: [], clientId: `c${Math.random()}`, ...o });

describe('what there is to take', () => {
  it('the folder, what was written elsewhere, scratch; secrets and what is gone not by themselves', async () => {
    const { a, repo } = await ready(), p = await plan(a);
    expect(p.items.map(i => [i.key, i.on, i.warn])).toEqual([[`r:${repo}`, true, undefined], [`p:${join(a.home, 'notes')}`, true, undefined], [`p:${repo}/.env`, false, 'secret'], [`p:${join(a.claude, 'jobs', SID.slice(0, 8), 'tmp')}`, true, undefined]]);
    expect(p.items[0]!.repo).toMatchObject({ branch: 'main', changed: 1, worktree: false }); expect(p.items[1]).toMatchObject({ files: 2, why: '2 files it wrote' });
    expect(p).toMatchObject({ talk: { files: 3 }, running: ['npm run dev'], contextPct: 40 }); expect(p.blocked).toBeUndefined(); expect(p.warmUntil).toBeGreaterThan(Date.now());
    for (const [o, what] of [[{ local: true }, 'blocked'], [{ kind: 'interactive' }, 'blocked'], [{ state: 'working' }, 'busy'], [{ agents: { running: 1 } }, 'busy'], [{ queued: 1 }, 'busy']] as const) { const was = { ...a.s }; Object.assign(a.s, o); expect((await plan(a) as Any)[what]).toBeTruthy(); a.s = was; }
  });
  it('places', () => {
    expect(belongsTo('/h/u/dev/app/src/a.ts', '/h/u')).toBe('/h/u/dev/app'); expect(belongsTo('/h/u/tide-map/a.cs', '/h/u')).toBe('/h/u/tide-map'); expect(belongsTo('/h/u/a.txt', '/h/u')).toBe('/h/u/a.txt'); expect(belongsTo('/h/u/dev/a.txt', '/h/u')).toBe('/h/u/dev/a.txt'); expect(belongsTo('/h/u/.config/x/y.json', '/h/u')).toBe('/h/u/.config/x/y.json');
    expect(placeOf('/Users/j/dev/a', '/Users/j', '/home/j', 'Mac')).toBe('/home/j/dev/a'); expect(placeOf('/opt/x', '/Users/j', '/home/j', 'Mac mini')).toBe('/home/j/from-mac-mini/opt/x'); expect(placeOf('/private/tmp/x', '/Users/j', '/home/j', 'Mac')).toBe('/tmp/x');
    expect(nameBeside('/a/b.tar.gz', 'Desktop', 1)).toBe('/a/b.tar (from Desktop).gz'); expect(nameBeside('/a/.env', 'Desktop', 2)).toBe('/a/.env (from Desktop 2)');
    expect(['/a/.env', '/a/.env.local', '/a/id_ed25519', '/a/x.pem', '/h/.ssh/config'].every(isSecret)).toBe(true); expect(['/a/.env.example', '/a/id_ed25519.pub', '/a/env.ts'].some(isSecret)).toBe(false);
  });
  it('a home folder never goes whole, nor a folder of the deck', async () => {
    const { a } = await ready(), look = createLooker(a.home);
    expect(await look.item(a.home, 'claude')).toMatchObject({ on: false, warn: 'home' }); expect(await look.item('/', 'claude')).toMatchObject({ on: false, warn: 'home' }); expect(await look.item(join(a.home, 'nope'), 'claude')).toMatchObject({ on: false, warn: 'gone' });
    expect((await itemsOf(look, a.home, [], [])).length).toBe(0);
    const r = await fetch(`http://127.0.0.1:${a.port}/api/h/self/sessions/${SID}/move/look`, { method: 'POST', body: JSON.stringify({ paths: [join(a.claude, 'projects'), join(a.home, '.config/deck/token'), 'relative', '~/notes'] }) }); expect((await r.json() as MoveItem[]).map(i => i.path)).toEqual([join(a.home, 'notes')]);
  });
});

describe('a move', () => {
  it('there: the conversation, the checkout, files and scratch, and nothing runs twice', async () => {
    const { a, b, repo, h } = await ready(), p = await plan(a), s = await over(h.mover, h.mover.start(req('a', 'b', p, { again: ['npm ci'] })).id);
    expect(s).toMatchObject({ phase: 'done', newSid: SID }); expect(s.bytes).toBe(s.total);
    const there = join(b.home, 'dev/app'); expect(read(join(there, 'x.txt'))).toBe('changed'); expect(g(there, 'status', '--porcelain')).toBe('M x.txt'.padStart(8)); expect(existsSync(join(there, '.env'))).toBe(false);
    expect(read(join(b.home, 'notes/more/a.txt'))).toBe('a'); expect(read(join(b.claude, 'jobs', SID.slice(0, 8), 'tmp/scratch.py'))).toBe('print(1)');
    expect(b.talk()).toBe(join(b.claude, 'projects', slugOf(there), `${SID}.jsonl`)); expect(read(b.talk()!)).toBe(read(a.talk()!)); expect(statSync(b.talk()!).mode & 0o777).toBe(0o600); expect(read(join(b.claude, 'projects', slugOf(there), SID, 'tool-results/r.txt'))).toBe('long');
    expect(a.acts).toEqual(['stop']); expect(a.moves.isAway(SID)).toBe(true); expect(b.moves.came(SID)).toMatchObject({ from: 'a', startedAt: 111 }); expect(b.s.startedAt).toBe(111);
    expect(b.started).toEqual([expect.objectContaining({ cwd: there, name: 'My app', model: 'claude-opus-5-5', effort: 'high', mode: 'auto', flags: true, trust: false })]);
    const note: string = b.started[0].prompt; expect(deckSays(note)).toEqual({ step: 'moved', from: 'Mac mini', to: 'Desktop' }); for (const t of [`${there} (was ${repo})`, 'npm ci', `Stayed on Mac mini:\n- ${repo}/.env`, join(b.home, 'notes')]) expect(note).toContain(t);
    expect(existsSync(join(b.home, '.local/share/deck/moves', `in-${s.id}`))).toBe(false); expect(read(join(repo, 'x.txt'))).toBe('changed'); // where it was nothing changed
  }, 20_000);

  it('and back: the same place, what nobody touched is brought up to date, what somebody did is not', async () => {
    const { a, b, repo, h } = await ready(); await over(h.mover, h.mover.start(req('a', 'b', await plan(a))).id);
    const there = join(b.home, 'dev/app'); put(join(there, 'x.txt'), 'changed there'); put(join(there, 'new.txt'), 'new'); put(join(b.home, 'notes/plan.md'), 'plan two'); put(join(b.home, 'notes/more/a.txt'), 'a two'); put(join(a.home, 'notes/more/a.txt'), 'mine meanwhile');
    writeFileSync(b.talk()!, read(b.talk()!) + rec({ type: 'user', uuid: 'u3', message: { content: 'there' } })); b.files = [join(there, 'x.txt'), join(b.home, 'notes/plan.md')]; put(join(b.claude, 'jobs', SID.slice(0, 8), 'state.json'), JSON.stringify({ sessionId: SID }));
    put(join(a.claude, 'jobs', SID.slice(0, 8), 'state.json'), JSON.stringify({ sessionId: SID, cwd: join(a.home, 'elsewhere') })); const before = a.talk(), p = await plan(b); expect(p.came).toMatchObject({ from: 'a' }); expect(p.items.map(i => i.display)).toContain('~/notes'); expect(statSync(join(b.home, 'notes')).mode & 0o777).toBe(0o755); b.files = []; expect((await plan(b)).items.find(i => i.display === '~/notes')).toMatchObject({ on: true, why: 'Came with it from Mac mini' });
    const s = await over(h.mover, h.mover.start(req('b', 'a', p)).id); expect(s.phase).toBe('done');
    expect(a.talk()).toBe(before); expect(read(a.talk()!)).toContain('"u3"'); expect(read(join(repo, 'x.txt'))).toBe('changed there'); expect(read(join(repo, 'new.txt'))).toBe('new'); expect(read(join(repo, '.env'))).toBe('S=1');
    expect(read(join(a.home, 'notes/plan.md'))).toBe('plan two'); expect(read(join(a.home, 'notes/more/a.txt'))).toBe('mine meanwhile'); expect(read(join(a.home, 'notes/more/a (from Desktop).txt'))).toBe('a two');
    expect(a.started.at(-1)).toMatchObject({ flags: false, cwd: repo }); expect(a.started.at(-1).prompt).toContain('Claude Code wakes this session in ~/elsewhere, where it was before. Work in ~/dev/app from now on'); expect(a.moves.isAway(SID)).toBe(false); expect(b.moves.isAway(SID)).toBe(true); expect(s.notes.join()).toContain('(from Desktop)');
    expect(read(join(a.home, '.local/share/deck/moves/kept', s.id, 'files', a.home, 'notes/plan.md'))).toBe('the plan'); // what was brought up to date is kept
  }, 30_000);

  it('is taken back when the other machine does not take it, or cannot start it', async () => {
    for (const how of ['bytes', 'cut', 'start', 'place'] as const) {
      const { a, b, h } = await ready(), p = await plan(a);
      let n = 0;
      if (how === 'bytes') (h as Any).spoil = (path: string) => (path.endsWith('/in') ? new Transform({ transform(c: Buffer, _e, cb) { if (!n && c.length > 64) { n = 1; c = Buffer.from(c); c[c.length >> 1]! ^= 1; } cb(null, c); } }) : undefined);
      if (how === 'cut') (h as Any).spoil = (path: string) => (path.endsWith('/in') ? new Transform({ transform(c: Buffer, _e, cb) { n += c.length; if (n > 2000) this.destroy(new Error('cut')); else cb(null, c); } }) : undefined);
      if (how === 'start') b.resume = () => ({ ok: false, message: 'no such model' });
      if (how === 'place') put(join(b.home, 'dev/app/other.txt'), 'something else');
      const s = await over(h.mover, h.mover.start(req('a', 'b', p)).id);
      expect([how, s.phase]).toEqual([how, 'failed']); expect(s.message).toBeTruthy(); expect(a.moves.isAway(SID)).toBe(false); expect(a.s.attachable).toBe(true); expect(b.talk()).toBeUndefined(); expect(b.moves.came(SID)).toBeUndefined();
      if (how === 'start') expect(s.message).toBe('no such model');
      if (how === 'place') { expect(s.message).toContain('something else'); expect(a.acts).toEqual([]); expect(read(join(b.home, 'dev/app/other.txt'))).toBe('something else'); }
    }
  }, 60_000);

  it('says so when it is taken back and does not start again', async () => {
    const { a, b, h } = await ready(); b.resume = () => ({ ok: false, message: 'no such model' }); (a as Any).stays = true;
    const s = await over(h.mover, h.mover.start(req('a', 'b', await plan(a))).id); expect(s).toMatchObject({ phase: 'failed', stopped: true, message: 'no such model It is stopped on Mac mini; a message starts it again.' }); expect(a.moves.isAway(SID)).toBe(false);
  }, 20_000);

  it('waits where Claude asks about the folder: on with a yes, back with a no', async () => {
    for (const yes of [true, false]) {
      const { a, b, h } = await ready(); b.resume = (_s, o) => (o.trust ? undefined : { ok: false, error: 'untrusted', message: 'Workspace not trusted' });
      const id = h.mover.start(req('a', 'b', await plan(a))).id, s = await over(h.mover, id); expect(s).toMatchObject({ phase: 'failed', untrusted: true }); expect(a.moves.isAway(SID)).toBe(true);
      expect(() => h.mover.start(req('a', 'b', { items: [], cwd: '/x' } as Any))).toThrow('being moved already');
      if (yes) { h.mover.again(id); expect((await over(h.mover, id)).phase).toBe('done'); expect(b.started.length).toBe(2); } else { expect(await h.mover.cancel(id)).toMatchObject({ phase: 'failed', message: 'It was not moved.' }); expect(a.moves.isAway(SID)).toBe(false); expect(a.s.attachable).toBe(true); expect(b.talk()).toBeUndefined(); }
      await expect((async () => h.mover.cancel(id))()).rejects.toThrow();
    }
  }, 40_000);

  it('a hub that restarts, or is not answered, leaves no session hidden on both', async () => {
    const ask = (_s: string, o: Any): Any => (o.trust ? undefined : { ok: false, error: 'untrusted', message: 'Workspace not trusted' });
    for (const how of ['answered', 'quiet', 'ran', 'not'] as const) {
      const { a, b } = await ready(), file = join(folder(), 'moving.json'); opts = { file, graceMs: 20, everyMs: 20, answerMs: how === 'quiet' ? 250 : 60_000 };
      b.resume = ask; const one = hubOf(a, b), id = one.mover.start(req('a', 'b', await plan(a))).id; await over(one.mover, id); expect(a.moves.isAway(SID)).toBe(true);
      const saved = JSON.parse(read(file)); expect(saved).toHaveLength(1); expect(saved[0].s.id).toBe(id);
      if (how === 'ran' || how === 'not') { saved[0].waiting = false; saved[0].s.phase = 'starting'; writeFileSync(file, JSON.stringify(saved)); if (how === 'ran') b.s = { ...a.s, attachable: true }; }
      const two = hubOf(a, b); // the same machines, a new hub
      if (how === 'answered') { expect(two.mover.get(id).untrusted).toBe(true); two.mover.again(id); expect((await over(two.mover, id)).phase).toBe('done'); }
      else if (how === 'ran') { await until(() => two.mover.get(id).phase === 'done', 5000); expect(a.moves.isAway(SID)).toBe(true); }
      else { await until(() => !!two.mover.get(id).message?.includes('not moved'), 5000); expect(a.moves.isAway(SID)).toBe(false); expect(a.s.attachable).toBe(true); expect(b.talk()).toBeUndefined(); }
      expect(JSON.parse(read(file))).toEqual([]);
    }
  }, 60_000);

  it('as a copy: the original is not even stopped', async () => {
    const { a, b, h } = await ready(), s = await over(h.mover, h.mover.start(req('a', 'b', await plan(a), { keep: true })).id);
    expect(s.phase).toBe('done'); expect(a.acts).toEqual([]); expect(a.moves.isAway(SID)).toBe(false); expect(b.moves.came(SID)).toBeUndefined(); expect(b.started[0]).toMatchObject({ copy: true }); expect(b.started[0].prompt).toContain('copy of the session');
  }, 20_000);

  it('not while it works, not onto a full or a silent machine, not over a conversation that went on, and once for one request', async () => {
    const { a, b, h } = await ready(), p = await plan(a);
    a.s.state = 'working'; expect(await over(h.mover, h.mover.start(req('a', 'b', p)).id)).toMatchObject({ phase: 'failed', message: expect.stringContaining('It is working') }); expect(a.acts).toEqual([]); a.s.state = 'idle';
    h.offline.add('b'); expect(() => h.mover.start(req('a', 'b', p))).toThrow('does not answer'); h.offline.clear(); expect(() => h.mover.start(req('a', 'a', p))).toThrow('on that machine'); expect(() => h.mover.get('nothing')).toThrow('does not know');
    const f = join(b.claude, 'projects/-x', `${SID}.jsonl`); put(f, rec({ type: 'user', uuid: 'other' })); expect(await over(h.mover, h.mover.start(req('a', 'b', p)).id)).toMatchObject({ phase: 'failed', message: expect.stringContaining('did not come from here') }); expect(read(f)).toContain('other');
    b.moves.setLeft(SID, { to: 'a', toName: 'x', at: 1, files: {}, repos: {}, startedAt: 1 }); expect(await over(h.mover, h.mover.start(req('a', 'b', p)).id)).toMatchObject({ phase: 'failed', message: expect.stringContaining('went on on this machine') }); expect(read(f)).toContain('other'); expect(a.s.attachable).toBe(true);
    writeFileSync(f, read(a.talk()!).split('\n')[0] + '\n'); const r = req('a', 'b', p), one = h.mover.start(r), two = h.mover.start(r); expect(two.id).toBe(one.id); expect((await over(h.mover, one.id)).phase).toBe('done'); expect(existsSync(f)).toBe(false); // the beginning of it: kept elsewhere
  }, 40_000);

  it('says beforehand what it will find', async () => {
    const { a, b, repo, h } = await ready(), p = await plan(a), items = p.items.filter(i => i.on).map(i => i.key);
    expect(await h.mover.prepare({ from: 'a', to: 'b', sid: SID, items, paths: [] })).toMatchObject({ home: b.home, cwd: { path: join(b.home, 'dev/app'), display: '~/dev/app', exists: false }, repos: { [`r:${repo}`]: { state: 'none' } } });
    g(b.home, 'clone', '-q', repo, join(b.home, 'dev/app')); const again = await h.mover.prepare({ from: 'a', to: 'b', sid: SID, items, paths: [] }); expect(again.repos[`r:${repo}`]).toMatchObject({ state: 'same' }); expect(again.cwd.exists).toBe(true);
  }, 20_000);
});

describe('what Claude is asked and says', () => {
  it('its list, however it is written', () => {
    expect(readList('Here:\n```deck-move\n{"bring":[{"path":"/a","why":"w"},"/b"],"leave":[],"again":["npm ci",7],"ask":[{"question":"Bring it?","path":"/c"}]}\n```\n')).toEqual({ bring: [{ path: '/a', why: 'w' }, { path: '/b' }], leave: [], again: ['npm ci'], ask: [{ question: 'Bring it?', path: '/c' }] });
    expect(readList('```json\n{"bring":[]}\n```')).toEqual({ bring: [], leave: [], again: [], ask: [] }); expect(readList('{"again":["x"]}')).toMatchObject({ again: ['x'] });
    for (const no of ['', 'Nothing needed', '```deck-move\nnot json\n```', '```json\n{"a":1}\n```', '[]', 'null']) expect(readList(no)).toBeUndefined();
  });
  it('its own messages are known by their tag, and nobody else’s', () => {
    const ask = askList({ name: 'Mac "mini"<x>', home: '/Users/j' }, [{ name: 'Desktop', os: 'Ubuntu', home: '/home/j' }], [{ key: 'r:/a', kind: 'repo', path: '/a', display: '~/a', on: true, by: 'deck', bytes: 1, files: 0, repo: { root: '/a', worktree: false, branch: 'main', changed: 3, ahead: 0, big: [], first: [] } }]);
    expect(deckSays(ask)).toEqual({ step: 'list', from: 'Mac  mini x', to: 'Desktop' }); expect(ask).toContain('- /a (git, branch main, 3 uncommitted)'); expect(deckSays('hello <deck-move step="list" from="a" to="b">')).toBeUndefined(); expect(deckSays('<deck-move step="other" from="a" to="b">')).toBeUndefined();
    expect(tellMoved({ from: { name: 'A', home: '/a' }, to: { name: 'B', home: '/b' }, cwd: { was: '/a/x', now: '/b/x' }, came: [], left: [], again: [], notes: [] })).toContain('No files came along');
    expect([999, 1500, 1_500_000, 25_000_000, 2_500_000_000].map(sizeText)).toEqual(['999 B', '2 KB', '1.5 MB', '25 MB', '2.5 GB']);
  });
  it('is found in the conversation', async () => {
    const { a } = await ready(), list = async (): Promise<Any> => (await fetch(`http://127.0.0.1:${a.port}/api/h/self/sessions/${SID}/move/list`)).json(), f = a.talk()!, add = (o: object): void => writeFileSync(f, read(f) + rec(o));
    expect(await list()).toEqual({ state: 'none' }); add({ type: 'user', uuid: 'q', message: { content: askList({ name: 'A', home: '/a' }, [{ name: 'B', home: '/b' }], []) } }); expect(await list()).toEqual({ state: 'working', asked: 'q' });
    a.s.state = 'needs'; expect(await list()).toMatchObject({ state: 'needs' }); a.s.state = 'working'; add({ type: 'assistant', uuid: 'r', message: { content: [{ type: 'text', text: 'I look first.' }] } }); expect(await list()).toMatchObject({ state: 'working' }); a.s.state = 'idle'; expect(await list()).toMatchObject({ state: 'unread' });
    add({ type: 'assistant', uuid: 's', message: { content: [{ type: 'text', text: '```deck-move\n{"bring":["/x"]}\n```' }] } }); expect(await list()).toMatchObject({ state: 'done', list: { bring: [{ path: '/x' }] } });
    add({ type: 'user', uuid: 't', message: { content: askList({ name: 'A', home: '/a' }, [{ name: 'B', home: '/b' }], []) } }); expect(await list()).toEqual({ state: 'working', asked: 't' }); // asked once more
  });
});
