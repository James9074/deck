import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileTouch, MadeFeed, MediaRef } from '../../shared/types.ts';
import { silentLog } from '../../server/log.ts';
import { createHistory, type HistoryModule } from '../../server/claude/history.ts';
import { dropRepeats, Facts, Fence, Folders, foldersOf, imageNames, lastMadeCounts, lookAt, mergeTouches, stronger, sweepable, VersionStore, withVersions, type Place } from '../../server/claude/made.ts';
import { createMedia, type MediaModule } from '../../server/claude/media.ts';
import { createLiveness } from '../../server/claude/paths.ts';
import type { Config } from '../../server/services.ts';

/** A PNG of one color; the number makes the bytes differ. */
const png = (n = 0): Buffer => Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGNgGAWjYBQMRwAAAigAAa3A2NYAAAAASUVORK5CYII=', 'base64'), Buffer.alloc(n + 1, n)]);

/* -------------------------------------------------------------------- pure */

describe('image names in text', () => {
  const names = (s: string): string[] => imageNames(s, 50);
  it('finds paths', () => {
    expect(names('node draw.js --out out/pier.png')).toEqual(['out/pier.png']);
    expect(names('wrote /tmp/a/b.jpeg.')).toEqual(['/tmp/a/b.jpeg']);
    expect(names('cp "~/shots/x.webp" ./y.gif; echo (z.avif)')).toEqual(['~/shots/x.webp', './y.gif', 'z.avif']);
    expect(names("open '/tmp/My Drawing 2.png'")).toContain('/tmp/My Drawing 2.png');
    expect(names('a.png, b.png: 2 files')).toEqual(['a.png', 'b.png']);
    expect(names('Saved screenshot to shot-390x844.png\nthen shot-768.PNG')).toEqual(['shot-390x844.png', 'shot-768.PNG']);
  });
  it('rejects what is not one', () => {
    for (const s of [
      'curl https://example.com/legend.png', '<img src="//cdn.example.com/x.png">', 'rm out/*.png', 'ffmpeg -i shot_%d.png', 'ls {a,b}.png', 'echo $OUT/x.png', 'cp "$OUT"/x.png .',
      'grep -E "\\.png$"', 'find . -name ".png"', 'x.endsWith(".png")', 'cat node_modules/pkg/logo.png', 'data:image/png;base64,AAAA.png', 'http://localhost:8080/a/b.png?x=1',
      '/private/tmp/claude-501/-w/abc/images/3.png', 'name.pngx', 'open(f"{name}.png")', '`${w}x${h}.png`', 'https://user@host/path/a.png',
    ]) expect(names(s), s).toEqual([]);
  });
  it('is capped and quick on a lot of text', () => {
    const t = Date.now();
    expect(imageNames(Array.from({ length: 5000 }, (_, i) => `f${i}.png`).join(' '), 40).length).toBe(40);
    expect(imageNames('a/'.repeat(60_000) + ' x', 40)).toEqual([]);
    expect(imageNames(`${'"'.repeat(20_000)}.png`, 40).length).toBeLessThanOrEqual(40);
    expect(Date.now() - t).toBeLessThan(1500);
  });
  it('does not take long over text made to be slow', () => {
    const n = 128 << 10;
    for (const s of ['=', 'k=v&', 'a1=b1&&a2=b2', 'x.png', '.png', '"', 'a/', "'a.", '(', ' .png "']) {
      const t = Date.now();
      imageNames(`${s.repeat(n / s.length)} out/x.png`, 60);
      expect(Date.now() - t, s).toBeLessThan(400);
    }
  });
  it('folders a command names', () => {
    const of = (c: string): string[] => foldersOf(c, '/w', '/home/ada').map(d => `${d.dir}${d.went ? ' went' : ''}`);
    expect(of('cd web && mkdir -p out/shots && node x.js --out-dir ./renders -o build')).toEqual(['/w/web went', '/w/out/shots', '/w/web/out/shots', '/w/renders', '/w/web/renders', '/w/build', '/w/web/build']);
    expect(of('cd ~/dev && mkdir /tmp/x')).toEqual(['/home/ada/dev went', '/tmp/x']);
    expect(of('cd / ; cd - ; ls')).toEqual([]);
  });
});

describe('folders that may be swept', () => {
  const ok = (d: string): boolean => sweepable(d, '/home/ada', '/home/ada/.claude');
  it('not home, nothing above it, nothing that tools fill', () => {
    for (const d of ['/home/ada', '/home', '/', '/tmp', '/usr/share/icons', '/home/ada/Desktop', '/home/ada/Downloads', '/home/ada/Library/Caches/x', '/home/ada/p/node_modules/x', '/home/ada/p/.git', '/home/ada/.claude', '/home/ada/.claude/projects/x', '/private/tmp/claude-1/-w/s/images', 'relative']) expect(ok(d), d).toBe(false);
    for (const d of ['/home/ada/p', '/home/ada/p/out', '/tmp/claude-1/-w/s/scratchpad', '/home/ada/.claude/jobs/abcdef01/tmp', '/home/ada/p/Desktop']) expect(ok(d), d).toBe(true);
  });
});

const ref = (o: Partial<MediaRef>): MediaRef => ({ id: Math.random().toString(36), origin: 'block', name: 'x.png', mime: 'image/png', ts: 1, source: { sid: 's' }, how: 'read', ...o });

describe('versions', () => {
  const of = (xs: MediaRef[]): (string | undefined)[] => withVersions(xs).map(m => m.version && `${m.version.n}/${m.version.of}`);
  it('a write is a version; a read shows the one before it', () => {
    const p = '/w/a.png';
    expect(of([ref({ path: p, how: 'written', origin: 'file' }), ref({ path: p, bytes: 5 }), ref({ path: p, how: 'written', origin: 'file' }), ref({ path: p, bytes: 9 }), ref({ path: '/w/b.png' })])).toEqual(['1/2', '1/2', '2/2', '2/2', undefined]);
  });
  it('a read that differs without a write in between is one too', () => {
    const p = '/w/a.png';
    expect(of([ref({ path: p, bytes: 5 }), ref({ path: p, bytes: 5, source: { sid: 's', agentId: 'a' } }), ref({ path: p, bytes: 7 })])).toEqual(['1/2', '1/2', '2/2']);
    expect(of([ref({ path: p, bytes: 5 }), ref({ path: p, bytes: 5 })])).toEqual([undefined, undefined]);
  });
  it('/tmp and /private/tmp are one folder; pasted paths are used again', () => {
    expect(of([ref({ path: '/tmp/x/a.png', how: 'written' }), ref({ path: '/private/tmp/x/a.png', how: 'written' })])).toEqual(['1/2', '2/2']);
    expect(of([ref({ path: '/tmp/i/1.png', how: 'pasted', bytes: 1 }), ref({ path: '/tmp/i/1.png', how: 'pasted', bytes: 2 })])).toEqual([undefined, undefined]);
  });
  it('the same agent looking again at the same picture is one picture', () => {
    const a = ref({ path: '/w/a.png', bytes: 5 }), b = ref({ path: '/w/a.png', bytes: 5 }), c = ref({ path: '/w/a.png', bytes: 5, source: { sid: 's', agentId: 'x' } }), d = ref({ path: '/w/a.png', bytes: 6 });
    expect(dropRepeats([a, b, c, d])).toEqual([a, c, d]);
  });
});

describe('touched files', () => {
  it('keep the strongest op and everyone who touched them', () => {
    expect([stronger('read', 'edit'), stronger('create', 'edit'), stronger('shell', 'read'), stronger('create', 'delete')]).toEqual(['edit', 'create', 'shell', 'delete']);
    const f = (agentId: string | undefined, o: Partial<FileTouch>): Facts => { const x = new Facts({ sid: 's' }); x.files.set('/w/a', { path: '/w/a', display: 'a', op: 'read', add: 0, del: 0, count: 1, firstTs: 5, lastTs: 5, sources: [{ sid: 's', ...(agentId ? { agentId } : {}) }], itemIds: ['i' + agentId], ...o }); return x; };
    expect(mergeTouches([f('a', { lastTs: 9 }), f(undefined, { op: 'edit', add: 3, del: 1, firstTs: 2, lastTs: 4 })])).toEqual([{ path: '/w/a', display: 'a', op: 'edit', add: 3, del: 1, count: 2, firstTs: 2, lastTs: 9, sources: [{ sid: 's', agentId: 'a' }, { sid: 's' }], itemIds: ['iundefined', 'ia'] }]);
  });
});

/* -------------------------------------------------------------------- disk */

let root: string, claudeDir: string, home: string, cwd: string, up: boolean, open: { h: HistoryModule; media: MediaModule }[];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'made-')));
  claudeDir = join(root, 'claude'); home = join(root, 'home'); cwd = join(home, 'dev', 'p');
  mkdirSync(cwd, { recursive: true });
  up = true; open = [];
});
afterEach(async () => { for (const o of open) { o.h.stop(); await o.media.stop(); } rmSync(root, { recursive: true, force: true }); });
const put = (f: string, data: string | Buffer, mtimeMs?: number): void => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, data); if (mtimeMs !== undefined) utimesSync(f, mtimeMs / 1000, mtimeMs / 1000); };

describe('looking at a file', () => {
  it('only regular files that are images', async () => {
    put(join(root, 'a.png'), png());
    put(join(root, 'fake.png'), 'not an image');
    put(join(root, 'empty.png'), '');
    put(join(root, 'a.svg'), '<?xml version="1.0"?><svg xmlns="x"/>');
    mkdirSync(join(root, 'dir.png'));
    expect(await lookAt(join(root, 'a.png'))).toMatchObject({ mime: 'image/png' });
    expect(await lookAt(join(root, 'a.svg'))).toMatchObject({ mime: 'image/svg+xml' });
    for (const n of ['fake.png', 'empty.png', 'dir.png', 'missing.png']) expect(await lookAt(join(root, n)), n).toBeNull();
    try { execFileSync('mkfifo', [join(root, 'pipe.png')]); } catch { return; }
    expect(await lookAt(join(root, 'pipe.png'))).toBeNull();
  });
});

describe('what a deck keeps', () => {
  const copy = 'a'.repeat(32) + '.png';
  it('is not looked at as images of a session', async () => {
    const data = join(root, 'deck', 'data'), other = join(root, 'other'), plain = join(root, 'plain');
    put(join(data, 'cache', 'thumbs', 'x.png'), png());
    put(join(other, 'versions', 'index.jsonl'), `${JSON.stringify({ name: copy, path: '/w/a.png', mtimeMs: 1, size: 1 })}\n`);
    for (const d of ['versions', 'cache/thumbs', 'uploads']) put(join(other, d, 'x.png'), png());
    for (const d of ['versions', 'cache', 'uploads']) put(join(plain, d, 'x.png'), png()); // names alone say nothing
    symlinkSync(data, join(root, 'by-another-name'));
    symlinkSync(join(data, 'cache', 'thumbs', 'x.png'), join(plain, 'link.png'));
    const f = new Fence(data);
    for (const d of [data, join(data, 'versions'), join(data, 'cache', 'thumbs'), join(root, 'by-another-name', 'cache'), join(other, 'versions'), join(other, 'cache', 'thumbs'), join(other, 'uploads')]) expect(await f.folder(d), d).toBe(true);
    for (const d of [root, plain, join(plain, 'versions'), join(plain, 'uploads'), other]) expect(await f.folder(d), d).toBe(false);
    expect([await f.file(join(other, 'uploads', 'x.png')), await f.file(join(plain, 'link.png')), await f.file(join(root, 'versions', copy)), await f.file(join(root, 'cache', `${'b'.repeat(64)}.webp`))]).toEqual([true, true, true, true]);
    expect(await f.file(join(plain, 'versions', 'x.png'))).toBe(false);
  });
  it('is never copied again, and copies of copies go', async () => {
    const dir = join(root, 'versions'), a = join(root, 'a.png');
    put(a, png(1));
    const s = new VersionStore(dir), st = statSync(a), k = (await s.keep(a, st.mtimeMs, st.size))!, own = s.file(k), own1 = statSync(own);
    expect(await s.keep(own, own1.mtimeMs, own1.size)).toBeUndefined();
    expect(await s.stand(own, own1.mtimeMs, own1.size)).toBeUndefined();
    const theirs = join(root, 'other', 'uploads', 'x.png');
    put(theirs, png(2));
    expect(await new VersionStore(join(root, 'v2'), 1 << 20, async p => p === theirs).keep(theirs, statSync(theirs).mtimeMs, statSync(theirs).size)).toBeUndefined();
    // An index from before that was refused.
    for (const [n, p] of [[copy, own], ['b'.repeat(32) + '.png', join(root, 'another', 'versions', copy)]] as const) { put(join(dir, n), png(1)); appendFileSync(join(dir, 'index.jsonl'), `${JSON.stringify({ name: n, path: p, mtimeMs: 1, size: png(1).length })}\n`); }
    const again = new VersionStore(dir);
    await again.load();
    expect(readdirSync(dir).sort()).toEqual([k.name, 'index.jsonl'].sort());
    expect(again.bytes).toBe(st.size);
    expect(readFileSync(join(dir, 'index.jsonl'), 'utf8').trim().split('\n').length).toBe(1);
  });
});

describe('looking through folders', () => {
  const all = async (f: Folders, places: Place[], o: { ms?: number; now?: number } = {}): Promise<{ names: string[]; more: boolean }> => {
    const names: string[] = [];
    const r = await f.look(places, { from: 0, to: Infinity, ...o, onImage: async s => { names.push(s.path.slice(root.length + 1)); return true; } });
    return { names: names.sort(), more: r.more };
  };
  const place = (dir: string, o: Partial<Place> = {}): Place => ({ dir: join(root, dir), depth: 3, which: 'all', at: 0, ...o });
  const past = Date.now() - 3 * 86_400_000;

  it('a folder with thousands of files does not hide images elsewhere', async () => {
    for (let i = 0; i < 5200; i++) put(join(root, 'a', `d${i % 50}`, `f${i}.c`), 'x');
    put(join(root, 'a', 'd7', 'deep', 'x.png'), png(), past);
    put(join(root, 'b', 'out', 'y.png'), png(), past);
    expect(await all(new Folders(), [place('a'), place('b')])).toEqual({ names: ['a/d7/deep/x.png', 'b/out/y.png'], more: false });
  });
  it('what did not fit into one look is in a later one', async () => {
    const want: string[] = [];
    for (let i = 0; i < 1500; i++) { const d = `t/d${i % 40}/e${i}`; mkdirSync(join(root, d), { recursive: true }); if (i % 10 === 0) { put(join(root, d, 'x.png'), png(), past); want.push(`${d}/x.png`); } }
    const f = new Folders(), got: string[] = [];
    let looks = 0;
    for (let more = true; more && looks < 2000; looks++) { const r = await all(f, [place('t')], { ms: 5 }); got.push(...r.names); more = r.more; }
    expect(got.sort()).toEqual(want.sort());
    expect(looks).toBeGreaterThan(1);
  });
  it('costs next to nothing when nothing happens', async () => {
    const dirs: string[] = [];
    for (let i = 0; i < 300; i++) { const d = join(root, 't', `d${i}`); put(join(d, 'x.png'), png(), past); dirs.push(d); }
    for (const d of [...dirs, join(root, 't')]) utimesSync(d, past / 1000, past / 1000);
    const f = new Folders();
    expect((await all(f, [place('t')])).names.length).toBe(300);
    const before = { ...f.counts };
    expect((await all(f, [place('t')])).names).toEqual([]);
    expect(f.counts.read - before.read).toBe(0);
    expect(f.counts.stats - before.stats).toBeLessThan(10);
    // What was named since is looked at whatever its age.
    put(join(root, 't', 'd7', 'new.png'), png(), past);
    utimesSync(join(root, 't', 'd7'), past / 1000 + 60, past / 1000 + 60);
    expect((await all(f, [place('t'), place('t/d7', { at: Date.now() + 1000, depth: 0 })])).names).toEqual(['t/d7/new.png']);
  });
  it('shows a new version of an image, not one that is still being written, nor what is refused', async () => {
    put(join(root, 't', 'a.png'), png(), past);
    put(join(root, 't', 'secret', 'b.png'), png(), past);
    put(join(root, 't', 'node_modules', 'c.png'), png(), past);
    const f = new Folders(async d => d.endsWith('secret'));
    expect((await all(f, [place('t')])).names).toEqual(['t/a.png']);
    put(join(root, 't', 'a.png'), png(2), Date.now() - 60_000);
    expect((await all(f, [place('t')], { now: Date.now() + 300_000 })).names).toEqual(['t/a.png']);
    put(join(root, 't', 'a.png'), png(3));
    expect(await f.look([place('t')], { from: 0, to: Infinity, now: Date.now() + 600_000, onImage: async () => { throw new Error('too young'); } })).toMatchObject({ young: true });
  });
});

describe('kept versions', () => {
  it('when room is needed, a file that did not change stands in for its copy', async () => {
    const dir = join(root, 'versions'), size = png(0).length, s = new VersionStore(dir, size * 2 + 10);
    const keep = async (n: number): Promise<string> => { const f = join(root, `i${n}.png`); put(f, png(n).subarray(0, size), 1_700_000_000_000 + n * 1000); const st = statSync(f); return (await s.keep(f, st.mtimeMs, st.size))!.name; };
    const names: string[] = [];
    for (let n = 0; n < 6; n++) names.push(await keep(n));
    expect(s.bytes).toBeLessThanOrEqual(size * 2 + 10);
    expect(names.map(n => existsSync(join(dir, n)) && !!s.get(n))).toEqual(Array(6).fill(true)); // all are still to be had, under the name they had
    expect(names.filter(n => s.get(n)!.link).length).toBeGreaterThanOrEqual(4);
    expect(s.of(join(root, 'i0.png'))).toEqual([]); // but that is no copy to show once it is written over
    const again = new VersionStore(dir, 1 << 20);
    await again.load();
    expect(names.map(n => !!again.get(n))).toEqual(Array(6).fill(true));
    await again.drop(names[0]!);
    expect([again.get(names[0]!), existsSync(join(dir, names[0]!)), existsSync(join(root, 'i0.png'))]).toEqual([undefined, false, true]);
  });
  it('survive the file, are found again, and the oldest go first', async () => {
    const dir = join(root, 'versions'), f = join(root, 'a.png');
    const s = new VersionStore(dir, 200);
    const keep = async (n: number, at: number): Promise<string> => { put(f, png(n), at); const st = statSync(f); const k = await s.keep(f, st.mtimeMs, st.size); return s.file(k!); };
    const one = await keep(0, 1_700_000_000_000), two = await keep(1, 1_700_000_001_000);
    expect(readFileSync(one)).toEqual(png(0));
    expect(statSync(one).mode & 0o077).toBe(0);
    rmSync(f);
    const again = new VersionStore(dir, 250);
    await again.load();
    expect(again.of(f).map(k => again.file(k))).toEqual([one, two]);
    await keep(2, 1_700_000_002_000);
    expect(existsSync(one)).toBe(false);
    expect(existsSync(two)).toBe(true);
    expect(s.of(f).length).toBe(2);
  });
  it('does not keep what changed meanwhile, or what is too big', async () => {
    const s = new VersionStore(join(root, 'versions')), f = join(root, 'a.png');
    put(f, png());
    const st = statSync(f);
    expect(await s.keep(f, st.mtimeMs - 5, st.size)).toBeUndefined();
    expect(await s.keep(f, st.mtimeMs, 40 << 20)).toBeUndefined();
    expect(await s.keep(join(root, 'none.png'), 1, 1)).toBeUndefined();
    expect(readdirSync(join(root, 'versions')).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });
  it('ignores an index that names other files', async () => {
    const dir = join(root, 'versions');
    put(join(dir, 'index.jsonl'), '{"name":"../../etc/passwd","path":"/x","mtimeMs":1,"size":1}\nnonsense\n');
    const s = new VersionStore(dir);
    await s.load();
    expect(s.of('/x')).toEqual([]);
  });
});

describe('a session', () => {
  const sid = 'abcdef01-0000-4000-8000-000000000002', aid = 'a0000000000000001';
  let t: number;
  const main = (): string => join(claudeDir, 'projects', '-p', `${sid}.jsonl`);
  const agentFile = (): string => join(claudeDir, 'projects', '-p', sid, 'subagents', `agent-${aid}.jsonl`);
  const rec = (o: object, agentId?: string, at = (t += 10)): string => JSON.stringify({ parentUuid: 'p', isSidechain: !!agentId, ...(agentId ? { agentId } : {}), ...o, uuid: `u${at}`, timestamp: new Date(at).toISOString(), cwd, sessionId: sid }) + '\n';
  const prompt = (): string => rec({ type: 'user', message: { role: 'user', content: 'draw' }, origin: { kind: 'human' } });
  /** A call with its result; `write` puts files while it runs. */
  const bash = (id: string, command: string, output: string, o: { agent?: string; write?: () => void; bashEditDiff?: object } = {}): string => {
    const a = rec({ type: 'assistant', message: { role: 'assistant', id: `m${id}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }], usage: { input_tokens: 5 } } }, o.agent, t = Math.max(t + 10, Date.now() - 2000));
    o.write?.();
    t = Math.max(t, Date.now());
    return a + rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output }] }, toolUseResult: { stdout: output, stderr: '', interrupted: false, ...(o.bashEditDiff ? { bashEditDiff: o.bashEditDiff } : {}) } }, o.agent, t + 5);
  };
  const readImage = (id: string, p: string, data: Buffer, agent?: string): string => rec({ type: 'assistant', message: { role: 'assistant', id: `m${id}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: p } }] } }, agent)
    + rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: data.toString('base64') } }] }] } }, agent);

  function history(o: { versionsBytes?: () => number; wrap?: (m: MediaModule) => MediaModule } = {}): HistoryModule {
    const config: Config = { hostId: 'box', hostName: 'Box', bind: '127.0.0.1', port: 0, token: '', allowedHosts: [], dataDir: join(root, 'data'), configDir: join(root, 'config'), claudeDir, claudeBin: 'claude', home, peers: [], build: { sha: 'x', builtAt: 0, client: 'x', protocol: 1 }, clientDir: '' };
    const own = createMedia(config, silentLog), media = o.wrap?.(own) ?? own;
    const h = createHistory(config, silentLog, media, { versionsBytes: o.versionsBytes, liveness: createLiveness(claudeDir, { alive: () => up, startTimes: async () => new Map(), pollMs: 50 }) });
    open.push({ h, media });
    return h;
  }
  const rows = (f: MadeFeed): string[] => f.media.map(m => `${m.how} ${m.name}${m.source.agentId ? ` ${m.source.agentId}` : ''}${m.version ? ` ${m.version.n}/${m.version.of}` : ''}`);
  const until = async (what: () => boolean, ms = 12_000): Promise<void> => { const s = Date.now(); while (!what()) { if (Date.now() - s > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };
  beforeEach(() => {
    t = Date.now() - 60_000;
    put(join(claudeDir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: sid, kind: 'interactive', status: 'busy', startedAt: t - 1000 }));
  });

  it('images named in a call and written during it; not urls, missing files or what is no image', async () => {
    put(main(), prompt() + bash('t1', 'node draw.js out/pier.png', 'wrote out/pier.png, see https://example.com/web.png and missing.png', { write: () => { put(join(cwd, 'out', 'pier.png'), png()); put(join(cwd, 'fake.png'), 'text'); } }) + bash('t2', 'cat fake.png', ''));
    await new Promise(r => setTimeout(r, 600));
    const f = await history().made(sid);
    expect(rows(f)).toEqual(['written pier.png']);
    expect(f.media[0]).toMatchObject({ origin: 'file', path: join(cwd, 'out', 'pier.png'), itemId: 't1', exists: true, mime: 'image/png', source: { sid } });
    expect(lastMadeCounts(claudeDir, sid)).toEqual({ images: 1, files: 0 });
  });

  it('the same path again is a new version, the first stays viewable, and ids are the same after a restart', async () => {
    const p = join(cwd, 'a.png');
    put(main(), prompt() + bash('t1', 'make a.png', '', { write: () => put(p, png(1)) }));
    const h = history();
    let last: MadeFeed | undefined;
    const off = h.subscribeMade(sid, f => { last = f; });
    await until(() => last?.media.length === 1);
    const first = last!.media[0]!;
    appendFileSync(main(), bash('t2', 'make a.png', '', { write: () => put(p, png(2)) }));
    await until(() => last!.media.length === 2);
    expect(rows(last!)).toEqual(['written a.png 1/2', 'written a.png 2/2']);
    expect(last!.media[0]!.id).toBe(first.id);
    off();
    const { media } = open[0]!;
    expect((await media.original(first.id))!.data).toEqual(png(1));
    expect((await media.original(last!.media[1]!.id))!.data).toEqual(png(2));
    rmSync(p);
    const again = await history().made(sid);
    expect(again.media.map(m => [m.id, m.itemId, m.exists])).toEqual([[first.id, 't1', false], [last!.media[1]!.id, 't2', false]]);
  });

  it('an image that is still being written is shown when it holds still', async () => {
    const p = join(cwd, 'slow.png');
    put(main(), prompt() + bash('t1', 'make slow.png', '', { write: () => put(p, png(1)) }));
    const h = history();
    let last: MadeFeed | undefined;
    const off = h.subscribeMade(sid, f => { last = f; });
    for (let i = 0; i < 6; i++) { put(p, png(i)); await new Promise(r => setTimeout(r, 100)); }
    const when = statSync(p).mtimeMs;
    await until(() => last?.media.length === 1);
    expect(Date.now() - when).toBeGreaterThanOrEqual(450);
    expect(last!.media[0]!.bytes).toBe(png(5).length);
    off();
  });

  it('what an agent reads and makes is the agent\'s; the same read again is one image', async () => {
    const p = join(cwd, 'b.png');
    put(main(), prompt());
    put(agentFile(), rec({ type: 'user', message: { role: 'user', content: 'task' } }, aid) + bash('t1', 'make b.png', 'b.png', { agent: aid, write: () => put(p, png(3)) }) + readImage('r1', p, png(3), aid) + readImage('r2', p, png(3), aid));
    put(agentFile().replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Painter', toolUseId: 'x' }));
    await new Promise(r => setTimeout(r, 600));
    const h = history();
    const f = await h.made(sid);
    expect(rows(f)).toEqual([`written b.png ${aid}`, `read b.png ${aid}`]);
    const a = (await h.agents(sid)).agents[0]!;
    expect(a).toMatchObject({ label: 'Painter', made: { images: 2 } });
    expect(a.latestMedia!.name).toBe('b.png');
  });

  it('mentions once, and not when something is only removed', async () => {
    put(join(cwd, 'old.png'), png(), Date.now() - 86_400_000);
    put(join(cwd, 'gone.png'), png(), Date.now() - 86_400_000);
    put(main(), prompt() + bash('t1', 'open old.png', '') + bash('t2', 'open old.png', '') + bash('t3', 'rm -f gone.png', '') + bash('t4', 'ls', 'gone.png'));
    const f = await history().made(sid);
    expect(rows(f)).toEqual(['mentioned old.png']);
  });

  it('new images git sees, and ones in a folder a call named, are found on disk and belong to the call that ran', async () => {
    execFileSync('git', ['init', '-q', cwd]);
    const out = join(root, 'elsewhere', 'renders');
    put(main(), prompt() + bash('t1', `node build.js --out-dir ${out}`, 'done', { write: () => { put(join(cwd, 'deep', 'er', 'x.png'), png(1)); put(join(out, 'y.png'), png(2)); put(join(cwd, 'node_modules', 'z.png'), png(3)); put(join(out, 'text.png'), 'no'); } }));
    put(join(out, 'ancient.png'), png(4), Date.now() - 86_400_000 * 30);
    await new Promise(r => setTimeout(r, 700));
    const f = await history().made(sid);
    expect(rows(f).sort()).toEqual(['written x.png', 'written y.png']); // by the one call that ran when they were written
    expect(f.media.every(m => m.source.agentId === undefined && m.itemId !== undefined)).toBe(true);
  });

  it('an image found in a folder goes to the call that named it', async () => {
    const out = join(root, 'elsewhere', 'renders');
    put(main(), prompt() + bash('t1', `node build.js --out-dir ${out}`, 'rendered y.png', { write: () => put(join(out, 'sub', 'y.png'), png(2)) }));
    await new Promise(r => setTimeout(r, 700));
    const f = await history().made(sid);
    expect(f.media.map(m => [m.how, m.itemId])).toEqual([['written', 't1']]);
  });

  it('/tmp and /private/tmp are one folder', async () => {
    if (process.platform !== 'darwin') return;
    const out = mkdtempSync('/private/tmp/made-'), p = join(out, 'a.png');
    try {
      put(main(), prompt() + bash('t1', `node draw.js ${p}`, '', { write: () => put(p, png(7)) }) + bash('t2', `ls ${p.replace('/private', '')}`, 'a.png') + readImage('r1', p, png(7)));
      await new Promise(r => setTimeout(r, 700));
      expect(rows(await history().made(sid))).toEqual(['written a.png', 'read a.png']);
    } finally { rmSync(out, { recursive: true, force: true }); }
  });

  it('home is never swept', async () => {
    cwd = home;
    execFileSync('git', ['init', '-q', home]);
    put(main(), prompt() + bash('t1', 'cd ~ && make', 'done', { write: () => put(join(home, 'private.png'), png(1)) }));
    await new Promise(r => setTimeout(r, 700));
    expect(rows(await history().made(sid))).toEqual([]);
  });

  it('pasted images, and an svg that was written, appear once', async () => {
    const svg = join(cwd, 'icon.svg'), text = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const start = Math.max(t, Date.now() - 2000);
    const call = rec({ type: 'assistant', message: { role: 'assistant', id: 'm9', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: svg, content: text } }] } }, undefined, start);
    put(svg, text);
    put(main(), rec({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'like [Image #1]' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png(9).toString('base64') } }] }, imagePasteIds: [1], origin: { kind: 'human' } }, undefined, start - 100)
      + call + rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'File created' }] }, toolUseResult: { type: 'create', filePath: svg, content: text, structuredPatch: [] } }, undefined, Date.now() + 5));
    await new Promise(r => setTimeout(r, 700));
    const f = await history().made(sid);
    expect(rows(f)).toEqual(['pasted Image 1', 'written icon.svg']);
    expect(f.files).toMatchObject([{ path: svg, op: 'create', add: 1, count: 1, itemIds: ['w1'], media: { name: 'icon.svg' } }]);
  });

  it('files: reads, edits and what a command changed, once per path', async () => {
    const f1 = join(cwd, 'a.c');
    const edit = (id: string, agent?: string): string => rec({ type: 'assistant', message: { role: 'assistant', id: `m${id}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: f1, old_string: 'x', new_string: 'y\nz' } }] } }, agent)
      + rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, ...(agent ? {} : { toolUseResult: { filePath: f1, structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['-x', '+y', '+z'] }] } }) }, agent);
    put(main(), prompt() + edit('e1') + bash('t1', 'make', 'ok', { bashEditDiff: { files: [{ filePath: join(cwd, 'gen.h'), created: true, hunks: [{ oldStart: 0, newStart: 1, lines: ['+a'] }] }], moreFiles: 0 } }));
    put(agentFile(), rec({ type: 'user', message: { role: 'user', content: 'task' } }, aid) + edit('e2', aid));
    const f = await history().made(sid);
    expect(f.files.map(x => [x.display, x.op, x.add, x.del, x.count, x.sources.length])).toEqual([['gen.h', 'create', 1, 0, 1, 1], ['a.c', 'edit', 4, 2, 2, 2]]);
  });

  const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
  const watched = (h: HistoryModule): { feed: () => MadeFeed; count: () => number; off: () => void } => {
    let last: MadeFeed = { sid, rev: 0, media: [], files: [] }, n = 0;
    const off = h.subscribeMade(sid, f => { last = f; n++; });
    return { feed: () => last, count: () => n, off };
  };
  const use = (id: string, name: string, input: object, at: number, agent?: string): string => rec({ type: 'assistant', message: { role: 'assistant', id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }] } }, agent, at);
  const res = (id: string, at: number, o: { result?: object; agent?: string } = {}): string => rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult: o.result ?? { stdout: 'ok', stderr: '', interrupted: false } }, o.agent, at);

  it('copies the deck keeps are not images of a session, not even after it read one', async () => {
    const versions = join(root, 'data', 'versions'), copies = (): string[] => readdirSync(versions).filter(n => n.endsWith('.png'));
    put(main(), prompt() + bash('t1', 'make a.png', '', { write: () => put(join(cwd, 'a.png'), png(1)) }));
    const w = watched(history());
    await until(() => w.feed().media.length === 1);
    const kept = copies();
    appendFileSync(main(), readImage('r1', join(versions, kept[0]!), png(1)));
    for (let i = 0; i < 4; i++) { appendFileSync(main(), bash(`l${i}`, `cd ${versions} && ls`, 'x')); await sleep(900); }
    expect(copies()).toEqual(kept);
    expect(rows(w.feed())).toEqual(['written a.png', `read ${kept[0]}`]);
    w.off();
  });

  it.each([true, false])('calls whose result is read later than they are count, in a session that runs: %s', async runs => {
    up = runs;
    const at = Date.now() - 4000, m = join(cwd, 'm.c'), big = join(cwd, 'big.txt'), text = 'x'.repeat(1_400_000);
    put(join(cwd, 'out', 'p.png'), png(4), at + 1000);
    put(main(), prompt()
      + use('e1', 'Edit', { file_path: m, old_string: 'a', new_string: 'b' }, at) + use('b1', 'Bash', { command: 'node draw.js out/p.png' }, at + 1) + use('w1', 'Write', { file_path: big, content: text }, at + 2)
      + res('e1', at + 100, { result: { filePath: m, structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }] } }) + res('b1', at + 2000) + res('w1', at + 2100, { result: { type: 'create', filePath: big, content: text, structuredPatch: [] } }));
    const f = await history().made(sid);
    expect(f.files.map(x => [x.display, x.op, x.count]).sort()).toEqual([['big.txt', 'create', 1], ['m.c', 'edit', 1]]);
    expect(rows(f)).toEqual(['written p.png']);
    expect(f.media[0]!.itemId).toBe('b1');
  });

  it('thousands of files in its job folder do not hide an image in it', async () => {
    const tmp = join(claudeDir, 'jobs', 'abcdef01', 'tmp');
    put(join(claudeDir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: sid, kind: 'bg', status: 'busy', startedAt: t - 1000, jobId: 'abcdef01' }));
    for (let i = 0; i < 5200; i++) put(join(tmp, `a${i % 30}`, `f${i}.c`), 'x');
    put(main(), prompt() + bash('t1', 'node render.js', 'done', { write: () => put(join(tmp, 'out', 'unnamed.png'), png(1)) }));
    await sleep(700);
    expect(rows(await history().made(sid))).toEqual(['written unnamed.png']);
  });

  it('shows what appears while a call runs, and what a process nobody waits for writes later', async () => {
    mkdirSync(join(cwd, 'out'), { recursive: true });
    put(main(), prompt() + use('r1', 'Bash', { command: 'cd out && node render-all.js' }, Date.now()));
    const w = watched(history());
    await until(() => w.count() > 0);
    await sleep(1500); // nothing happens in the records from here on
    put(join(cwd, 'out', 'frame.png'), png(1));
    await until(() => w.feed().media.length === 1, 7000);
    expect(w.feed().media[0]).toMatchObject({ how: 'written', name: 'frame.png', itemId: 'r1' });
    appendFileSync(main(), res('r1', Date.now()));
    await sleep(4000);
    put(join(cwd, 'out', 'late.png'), png(2));
    await until(() => w.feed().media.length === 2, 9000);
    expect(rows(w.feed())).toEqual(['written frame.png', 'seen late.png']);
    w.off();
  }, 40_000);

  it('an image that was read and is then written again shows its new version', async () => {
    const p = join(cwd, 'out', 'frame.png');
    put(p, png(1), t - 60_000);
    put(main(), prompt() + readImage('r1', p, png(1)) + bash('t1', 'cd out && node gen.js', 'done', { write: () => { put(p, png(2)); put(join(cwd, 'out', 'other.png'), png(3)); } }) + bash('t2', 'ls', ''));
    await sleep(700);
    const f = await history().made(sid);
    expect(rows(f).sort()).toEqual(['read frame.png 1/2', 'written frame.png 2/2', 'written other.png']);
    expect(f.media.find(m => m.how === 'written' && m.name === 'frame.png')!.bytes).toBe(png(2).length);
  });

  it('what is found on disk is shown unless a record shows that very version', async () => {
    const at = Date.now() - 30_000, again = join(cwd, 'out', 'again.png'), same = join(cwd, 'out', 'same.png');
    const went = use('t1', 'Bash', { command: 'cd out && ls' }, at) + res('t1', at + 50);
    put(again, png(1), at - 5000);
    put(main(), prompt() + went + readImage('r1', again, png(1)).replaceAll(/"timestamp":"[^"]*"/g, `"timestamp":"${new Date(at + 100).toISOString()}"`) + readImage('r2', same, png(4)).replaceAll(/"timestamp":"[^"]*"/g, `"timestamp":"${new Date(at + 15_000).toISOString()}"`));
    put(again, png(2), at + 10_000); // a process nobody waits for wrote both, one after it was read and one before
    put(same, png(4), at + 12_000);
    expect(rows(await history().made(sid))).toEqual(['read again.png 1/2', 'seen again.png 2/2', 'read same.png']);
  });

  it('when calls of two agents ran, nobody can tell who wrote it', async () => {
    const at = Date.now() - 2500, p = join(cwd, 'out', 'x.png');
    put(p, png(1), at + 1000);
    put(main(), prompt() + use('t1', 'Bash', { command: 'cd out && node a.js' }, at) + res('t1', at + 2000));
    put(agentFile(), rec({ type: 'user', message: { role: 'user', content: 'task' } }, aid, at - 500) + use('t2', 'Bash', { command: 'cd out && node b.js' }, at + 100, aid) + res('t2', at + 2000, { agent: aid }));
    const f = await history().made(sid);
    expect(f.media.map(m => [m.how, m.name, m.itemId])).toEqual([['seen', 'x.png', undefined]]);
  });

  it('when its copies need room, all images that are still on disk open, and only those', async () => {
    const size = png(0).length, n = 8, file = (i: number): string => join(cwd, 'out', `i${i}.png`);
    put(main(), prompt() + bash('t1', 'cd out && node gen.js', 'done', { write: () => { for (let i = 0; i < n; i++) put(file(i), Buffer.concat([png(i).subarray(0, size - 1), Buffer.from([i])])); } }));
    await sleep(700);
    const h = history({ versionsBytes: () => Math.round(size * 4.5) }), { media } = open[0]!;
    const f = await h.made(sid);
    expect(f.media.length).toBe(n);
    for (const m of f.media) expect((await media.original(m.id))?.data, m.name).toEqual(readFileSync(m.path!));
    for (let i = 0; i < n; i++) put(file(i), png(40 + i));
    appendFileSync(main(), bash('t2', 'cd out && node gen.js', 'done'));
    await sleep(700);
    const g = await h.made(sid);
    expect(g.media.filter(m => m.bytes !== size).length).toBe(n);
    for (const m of g.media) expect((await media.original(m.id))?.data.length, m.name).toBe(m.bytes);
  });

  it.each([false, true])('projects next to its own are not looked through, except while a call works there; another session is there: %s', async another => {
    const dev = join(home, 'dev'), other = join(dev, 'other');
    for (const d of [cwd, other, join(dev, 'third')]) mkdirSync(join(d, '.git'), { recursive: true });
    const theirs = Date.now() - 20_000, at = Date.now() - 10_000; // since the session began, during none of its calls
    const went = (id: string, command: string, n: number): string => use(id, 'Bash', { command }, at + n * 100) + res(id, at + n * 100 + 50);
    mkdirSync(join(home, 'work', 'repo', '.git'), { recursive: true });
    put(join(home, 'work', 'repo', 'z.png'), png(4), at + 410); // while a call was in the folder above
    put(join(other, 'theirs.png'), png(1), theirs); put(join(dev, 'third', 'x.png'), png(2), theirs); put(join(dev, 'loose.png'), png(3), theirs);
    put(main(), prompt() + went('t1', 'cd .. && ls', 1) + went('t2', 'cd ~/dev && ls', 2) + went('t3', 'cd ../other && make', 3) + went('t5', 'cd ~/work && make', 4) + bash('t4', 'cd ../other && node draw.js', '', { write: () => put(join(other, 'mine.png'), png(5)) }));
    await sleep(700);
    if (another) put(join(claudeDir, 'sessions', '4343.json'), JSON.stringify({ pid: 4343, sessionId: 'abcdef09-0000-4000-8000-000000000009', kind: 'interactive', status: 'busy', cwd: other }));
    const f = await history().made(sid);
    expect(f.media.map(m => [m.how, m.name, m.itemId])).toEqual(another ? [] : [['written', 'mine.png', 't4']]);
  });

  it('sizes that come in one by one do not send the whole feed each time', async () => {
    const n = 60;
    put(main(), prompt() + bash('t1', 'cd out && node gen.js', 'done', { write: () => { for (let i = 0; i < n; i++) put(join(cwd, 'out', `i${i}.png`), png(i)); } }));
    await sleep(700);
    const w = watched(history({ wrap: m => ({ ...m, measure: async r => { await sleep(200); return m.measure(r); } }) }));
    await until(() => w.feed().media.length === n);
    const before = w.count(), began = Date.now();
    await until(() => w.feed().media.every(m => m.w === 8 && m.h === 8));
    expect(w.count() - before).toBeLessThanOrEqual(2 + (Date.now() - began) / 1300); // 60 sizes, three at a time, take 4 s
    w.off();
  });

  it('a thousand images in one feed are capped, newest kept, without trouble', async () => {
    let text = prompt();
    for (let i = 0; i < 2300; i++) text += readImage(`r${i}`, join(cwd, `i${i}.png`), png(i % 200));
    put(main(), text);
    up = false;
    const f = await history().made(sid);
    expect(f.media.length).toBe(2000);
    expect(f.media.at(-1)!.name).toBe('i2299.png');
    expect(new Set(f.media.map(m => m.id)).size).toBe(2000);
    for (let i = 1; i < f.media.length; i++) expect(f.media[i]!.ts).toBeGreaterThanOrEqual(f.media[i - 1]!.ts);
  });
});
