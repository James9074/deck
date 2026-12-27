import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { beginsWith, pack, safePart, shaOf, unpack, type Source } from '../../server/move/pack.ts';
import { bigOnes, bundle, inspect, InTheWay, land, sameRemote, settingsOf, tipsOf, treeOf, type Landing } from '../../server/move/repo.ts';

let dir = '';
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'deck-move-'))); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const g = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, '');
const put = (p: string, text: string): void => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); };
const read = (p: string): string => readFileSync(p, 'utf8');
function repo(at: string): string {
  mkdirSync(at, { recursive: true });
  g(at, 'init', '-q', '-b', 'main');
  put(join(at, 'a.txt'), 'one\n'); put(join(at, 'gone.txt'), 'x\n'); put(join(at, 'run.sh'), '#!/bin/sh\n'); put(join(at, '.gitignore'), '*.log\n.env\nnode_modules/\n');
  g(at, 'add', '-A'); g(at, 'commit', '-qm', 'first');
  return at;
}
async function move(from: string, to: Partial<Landing> & { root: string; path?: string }, o: { leave?: string[]; tips?: string[] } = {}) {
  const c = (await inspect(from))!, file = join(dir, `b${Math.random()}.bundle`), id = `t${Math.random().toString(36).slice(2, 10)}`;
  const p = await bundle(c, id, o.tips ?? [], o.leave ?? [], file);
  expect(g(from, 'for-each-ref', 'refs/deck')).toBe('');
  return { p, c, landed: await land(p, file, id, { path: to.path ?? to.root, worktree: c.worktree, from: 'Desktop', name: 'My session', ...(c.remote ? { remote: c.remote } : {}), ...to }) };
}

describe('the pack', () => {
  const src = (as: string, data: string): Source => ({ as, size: 0, mode: 0o644, mtime: 5, data: Buffer.from(data) });
  it('arrives as it was', async () => {
    put(join(dir, 'f'), 'x'.repeat(700_000)); put(join(dir, 'empty'), '');
    const s: Source[] = [src('manifest', '{}'), { as: 'a/b', from: join(dir, 'f'), size: 700_000, mode: 0o755, mtime: 9 }, { as: 'a/e', from: join(dir, 'empty'), size: 0, mode: 0o600, mtime: 1 }, { as: 'l', size: 0, mode: 0o777, mtime: 0, link: 'a/b' }];
    const r = await unpack(pack(s), join(dir, 'in'));
    expect(r.bytes).toBe(700_002);
    expect(r.entries.map(e => [e.as, e.size, e.mode, e.link])).toEqual([['manifest', 2, 0o644, undefined], ['a/b', 700_000, 0o755, undefined], ['a/e', 0, 0o600, undefined], ['l', 0, 0o777, 'a/b']]);
    expect(await shaOf(join(dir, 'in/a/b'))).toBe(r.entries[1]!.sha);
    expect(existsSync(join(dir, 'in/l'))).toBe(false); // made later
  });
  it('is refused when a byte is another, when it ends early, and when there is more', async () => {
    const parts: Buffer[] = []; for await (const c of pack([src('a', 'hello hello hello')])) parts.push(c);
    const whole = Buffer.concat(parts);
    const one = async function* (b: Buffer): AsyncGenerator<Buffer> { for (let i = 0; i < b.length; i += 7) yield b.subarray(i, i + 7); };
    expect((await unpack(one(whole), join(dir, 'ok'))).bytes).toBe(17);
    const bad = Buffer.from(whole); bad[bad.indexOf('hello') + 3]! ^= 1;
    await expect(unpack(one(bad), join(dir, 'bad'))).rejects.toThrow('did not arrive as it was');
    for (const n of [5, 30, whole.length - 60, whole.length - 1]) await expect(unpack(one(whole.subarray(0, n)), join(dir, `cut${n}`))).rejects.toThrow('ends early');
    await expect(unpack(one(Buffer.concat([whole, Buffer.from('x')])), join(dir, 'more'))).rejects.toThrow('more than the pack');
    await expect(unpack(one(whole), join(dir, 'most'), { most: 10 })).rejects.toThrow('larger');
  });
  it('never leaves its folder', async () => {
    for (const as of ['../x', '/x', 'a/../../x', 'a//b', '', 'a/./b', 'a\0b']) { expect(() => safePart(as)).toThrow(); await expect(unpack(pack([src(as, 'x')]), join(dir, 'in'))).rejects.toThrow('a place that is none'); }
    await expect(unpack(pack([src('a', 'x'), src('a', 'y')]), join(dir, 'in2'))).rejects.toThrow('twice');
  });
  it('a file that has shrunk ends it, one that has grown does not', async () => {
    put(join(dir, 'f'), 'abc');
    await expect(unpack(pack([{ as: 'f', from: join(dir, 'f'), size: 9, mode: 0o600, mtime: 0 }]), join(dir, 'x'))).rejects.toThrow('changed while it was read');
    expect((await unpack(pack([{ as: 'f', from: join(dir, 'f'), size: 2, mode: 0o600, mtime: 0 }]), join(dir, 'y'))).bytes).toBe(2);
    put(join(dir, 'g'), 'abcdef');
    expect(await beginsWith(join(dir, 'g'), join(dir, 'f'))).toBe(true);
    expect(await beginsWith(join(dir, 'f'), join(dir, 'g'))).toBe(false);
    put(join(dir, 'h'), 'abX'); expect(await beginsWith(join(dir, 'g'), join(dir, 'h'))).toBe(false);
    put(join(dir, 'z'), ''); expect(await beginsWith(join(dir, 'g'), join(dir, 'z'))).toBe(true);
  });
});

describe('a checkout on another machine', () => {
  const dirty = (at: string): void => {
    put(join(at, 'a.txt'), 'one\ntwo\n'); put(join(at, 'new/ü file.txt'), 'new\n'); put(join(at, 'x.log'), 'ignored'); put(join(at, '.env'), 'K=1');
    rmSync(join(at, 'gone.txt')); chmodSync(join(at, 'run.sh'), 0o755); symlinkSync('a.txt', join(at, 'link'));
    put(join(at, 'staged.txt'), 'staged\n'); g(at, 'add', 'staged.txt'); put(join(at, 'staged.txt'), 'staged\nand more\n');
  };
  const isDirty = (at: string): void => {
    expect(read(join(at, 'a.txt'))).toBe('one\ntwo\n'); expect(read(join(at, 'new/ü file.txt'))).toBe('new\n'); expect(existsSync(join(at, 'gone.txt'))).toBe(false);
    expect(statSync(join(at, 'run.sh')).mode & 0o100).toBe(0o100); expect(existsSync(join(at, 'x.log'))).toBe(false); expect(existsSync(join(at, '.env'))).toBe(false); expect(read(join(at, 'link'))).toBe('one\ntwo\n');
    expect(g(at, 'show', ':staged.txt')).toBe('staged'); expect(read(join(at, 'staged.txt'))).toBe('staged\nand more\n');
  };

  it('where there is none: as it was, nothing pushed, the source untouched', async () => {
    const a = repo(join(dir, 'A/r')); g(a, 'remote', 'add', 'origin', 'https://me:secret@git.example/x/r.git'); g(a, 'checkout', '-qb', 'work'); put(join(a, 'b.txt'), 'b'); g(a, 'add', '-A'); g(a, 'commit', '-qm', 'second'); dirty(a);
    const before = [g(a, 'status', '--porcelain'), g(a, 'rev-parse', 'HEAD'), g(a, 'diff', '--cached')], { landed, c } = await move(a, { root: join(dir, 'B/deep/r') });
    expect(c).toMatchObject({ branch: 'work', ahead: 2, worktree: false, remote: 'https://git.example/x/r.git', changed: 6 });
    expect(landed).toMatchObject({ path: join(dir, 'B/deep/r'), branch: 'work', made: 'clone', notes: [] });
    isDirty(landed.path);
    expect(g(landed.path, 'status', '--porcelain')).toBe(before[0]); expect(g(landed.path, 'rev-parse', 'HEAD')).toBe(before[1]); expect(g(landed.path, 'diff', '--cached')).toBe(before[2]);
    expect(g(landed.path, 'remote', 'get-url', 'origin')).toBe('https://git.example/x/r.git'); expect(g(landed.path, 'for-each-ref', 'refs/deck')).toBe('');
    expect([g(a, 'status', '--porcelain'), g(a, 'rev-parse', 'HEAD'), g(a, 'diff', '--cached')]).toEqual(before);
    expect(await settingsOf(a)).toEqual(['.env']);
  });

  it('a worktree: the main checkout too, on its own branch', async () => {
    const a = repo(join(dir, 'A/r')), w = join(a, '.claude/worktrees/fox'); g(a, 'worktree', 'add', '-q', '-b', 'fox', w); put(join(w, 'c.txt'), 'c'); g(w, 'add', '-A'); g(w, 'commit', '-qm', 'in the worktree'); dirty(w); put(join(a, 'mine.txt'), 'of the main one');
    const { landed, c } = await move(w, { root: join(dir, 'B/r'), path: join(dir, 'B/r/.claude/worktrees/fox') });
    expect(c).toMatchObject({ worktree: true, root: a, branch: 'fox' });
    expect(landed).toMatchObject({ path: join(dir, 'B/r/.claude/worktrees/fox'), branch: 'fox', made: 'clone' }); isDirty(landed.path);
    expect(g(join(dir, 'B/r'), 'symbolic-ref', '--short', 'HEAD')).toBe('main'); expect(existsSync(join(dir, 'B/r/mine.txt'))).toBe(false); expect(g(join(dir, 'B/r'), 'status', '--porcelain', '--', ':/', ':(exclude).claude')).toBe('');
    // the main checkout itself does not take Claude's worktrees for files of its own
    expect((await inspect(a))!.changed).toBe(1);
    expect(g(a, 'ls-tree', '-r', '--name-only', await treeOf(a))).not.toContain('worktrees');
  });

  it('where it is, clean and behind: brought up to date in place, and only what is missing is sent', async () => {
    const a = repo(join(dir, 'A/r')); g(dir, 'clone', '-q', a, 'B'); const b = join(dir, 'B'); g(b, 'remote', 'remove', 'origin');
    for (let i = 0; i < 30; i++) put(join(a, `f${i}`), Math.random().toString(36).repeat(300)); g(a, 'add', '-A'); g(a, 'commit', '-qm', 'second'); dirty(a);
    const { landed } = await move(a, { root: b }, { tips: await tipsOf(b) });
    expect(landed).toMatchObject({ path: b, made: 'here', branch: 'main' }); isDirty(b); expect(g(b, 'log', '--oneline').split('\n').length).toBe(2);
  });

  it('where it has changes of its own: a worktree beside it, and they stay', async () => {
    const a = repo(join(dir, 'A/r')); g(dir, 'clone', '-q', a, 'B'); const b = join(dir, 'B'); put(join(b, 'a.txt'), 'mine\n'); put(join(b, 'own.txt'), 'own'); dirty(a);
    const { landed } = await move(a, { root: b });
    expect(landed.made).toBe('worktree'); expect(landed.path).toBe(join(b, '.claude/worktrees/my-session')); expect(landed.branch).toBe('main-from-desktop'); expect(landed.notes.join()).toContain('changes of its own');
    isDirty(landed.path); expect(read(join(b, 'a.txt'))).toBe('mine\n'); expect(read(join(b, 'own.txt'))).toBe('own'); expect(g(b, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    const again = await move(a, { root: b }); expect(again.landed.path).toBe(join(b, '.claude/worktrees/my-session-2')); expect(again.landed.branch).toBe('main-from-desktop-2');
  });

  it('there and back: in place again, what was removed is gone, and what was there is kept', async () => {
    const a = repo(join(dir, 'A/r')); dirty(a);
    const out = await move(a, { root: join(dir, 'B/r') }), b = out.landed.path, was = { head: out.p.head, tree: out.p.tree };
    put(join(b, 'a.txt'), 'one\ntwo\nthree\n'); rmSync(join(b, 'new'), { recursive: true }); g(b, 'add', 'staged.txt'); g(b, 'commit', '-qm', 'done there'); put(join(b, 'later.txt'), 'later');
    const back = await move(b, { root: a, was }, { tips: await tipsOf(a) });
    expect(back.landed).toMatchObject({ path: a, made: 'here', branch: 'main', notes: [] });
    expect(read(join(a, 'a.txt'))).toBe('one\ntwo\nthree\n'); expect(existsSync(join(a, 'new'))).toBe(false); expect(read(join(a, 'later.txt'))).toBe('later'); expect(read(join(a, '.env'))).toBe('K=1'); // ignored: it stayed
    expect(g(a, 'status', '--porcelain')).toBe(g(b, 'status', '--porcelain')); expect(g(a, 'rev-parse', 'HEAD')).toBe(g(b, 'rev-parse', 'HEAD'));
    expect(g(a, 'show', `${back.landed.kept}:new/ü file.txt`)).toBe('new');
    // somebody worked in it meanwhile: it is not touched
    put(join(a, 'a.txt'), 'somebody\n'); const third = await move(b, { root: a, was }, { tips: await tipsOf(a) });
    expect(third.landed.made).toBe('worktree'); expect(read(join(a, 'a.txt'))).toBe('somebody\n');
  });

  it('a branch with other commits there keeps its name', async () => {
    const a = repo(join(dir, 'A/r')); g(a, 'checkout', '-qb', 'work'); g(dir, 'clone', '-q', a, 'B'); const b = join(dir, 'B'); g(b, 'checkout', '-qb', 'other'); put(join(b, 'z'), 'z'); g(b, 'checkout', '-q', 'work'); g(b, 'add', '-A'); g(b, 'commit', '-qm', 'theirs'); g(b, 'checkout', '-q', 'other');
    put(join(a, 'y'), 'y'); g(a, 'add', '-A'); g(a, 'commit', '-qm', 'ours');
    const { landed } = await move(a, { root: b }); expect(landed.branch).toBe('work-from-desktop'); expect(g(b, 'log', '-1', '--format=%s', 'work')).toBe('theirs'); expect(g(landed.path, 'log', '-1', '--format=%s')).toBe('ours');
  });

  it('something else in its place is left alone', async () => {
    const a = repo(join(dir, 'A/r')); put(join(dir, 'B/x.txt'), 'x');
    await expect(move(a, { root: join(dir, 'B') })).rejects.toThrow(InTheWay); expect(read(join(dir, 'B/x.txt'))).toBe('x'); expect(existsSync(join(dir, 'B/.git'))).toBe(false);
    const other = repo(join(dir, 'C')); put(join(other, 'q'), 'q'); g(other, 'add', '-A'); g(other, 'commit', '-q', '--amend', '-m', 'another beginning');
    await expect(move(a, { root: other })).rejects.toThrow('is another repository'); expect(g(other, 'for-each-ref', 'refs/deck')).toBe(''); expect(g(other, 'status', '--porcelain')).toBe('');
  });

  it('large new files can stay, a repository in it is no part, and what cannot go as one says so', async () => {
    const a = repo(join(dir, 'A/r')); put(join(a, 'big.bin'), 'x'.repeat(5000)); put(join(a, 'small.txt'), 's'); repo(join(a, 'inner'));
    expect(await bigOnes(a, 4000)).toEqual([{ path: 'big.bin', size: 5000 }]);
    const { landed } = await move(a, { root: join(dir, 'B') }, { leave: ['big.bin'] }); expect(existsSync(join(dir, 'B/big.bin'))).toBe(false); expect(read(join(dir, 'B/small.txt'))).toBe('s'); expect(existsSync(join(dir, 'B/inner'))).toBe(false); expect(landed.notes).toEqual([]);
    mkdirSync(join(dir, 'fresh')); g(join(dir, 'fresh'), 'init', '-q'); expect(await inspect(join(dir, 'fresh'))).toBeUndefined(); expect(await inspect(dir)).toBeUndefined();
    put(join(a, 'a.txt'), 'left\n'); g(a, 'commit', '-qam', 'l'); g(a, 'checkout', '-qb', 'o', 'HEAD~1'); put(join(a, 'a.txt'), 'right\n'); g(a, 'commit', '-qam', 'r'); try { g(a, 'merge', '-q', 'main'); } catch { /* as wanted */ }
    expect((await inspect(a))!.busy).toBe('a merge');
  });

  it('a clean one, and an empty change', async () => {
    const a = repo(join(dir, 'A/r')); g(a, 'checkout', '-q', '--detach');
    const { landed } = await move(a, { root: join(dir, 'B') }); expect(landed).toMatchObject({ made: 'clone', notes: [] }); expect(landed.branch).toBeUndefined(); expect(g(join(dir, 'B'), 'status', '--porcelain')).toBe('');
    g(a, 'checkout', '-q', 'main'); for (const f of ['a.txt', 'gone.txt', 'run.sh', '.gitignore']) rmSync(join(a, f));
    const none = await move(a, { root: join(dir, 'C') }); expect(existsSync(join(none.landed.path, 'a.txt'))).toBe(false); expect(none.landed.notes).toEqual([]);
  });

  it('two ways to write one address', () => {
    expect(sameRemote('git@git.example:ada/x.git', 'https://git.example/ada/x')).toBe(true); expect(sameRemote('ssh://git@git.example:2222/ada/x.git', 'https://u:p@git.example/ada/X.git')).toBe(true);
    expect(sameRemote('git@git.example:ada/x.git', 'git@git.example:ada/y.git')).toBe(false); expect(sameRemote(undefined, undefined)).toBe(false);
  });
});
