import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import realFsp from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pidAlive } from '../../server/alive.ts';
import { createRouter, securityHeaders } from '../../server/router.ts';
import type { FilesService, Log, Services } from '../../server/services.ts';
import { createMedia, type MediaModule } from '../../server/claude/media.ts';
import { DIFF_CAPS, NameIndex, absPath, createFiles, decodeText, displayPath, guessLang, lettersFor, parsePatch, parseRange, parseStatus, register, sortKey, splitDiffOutput } from '../../server/files.ts';

const log: Log = { info() {}, warn() {}, error() {} };
const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME, NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
const NASTY = ['new\nline.txt', 'emoji 😀 é.txt', 'quote"\'\\.txt', ' lead and trail ', '-rf', '$(touch PWNED)', '`id`;&|<>.sh', '日本語.md', '%2e%2e%2f', '\u202etxt.exe', '[brackets] {x}.ts', 'tab\there'];
let tmp: string, media: MediaModule, files: FilesService, png: Buffer;
const cleanups: (() => unknown)[] = [];

beforeAll(async () => {
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'deck-files-')));
  // git reads the person's config; the tests should not depend on it
  process.env.HOME = path.join(tmp, 'home');
  process.env.GIT_CONFIG_NOSYSTEM = '1'; // some machines set up git-lfs for everyone
  delete process.env.XDG_CONFIG_HOME;
  await fsp.mkdir(process.env.HOME);
  media = createMedia({ dataDir: path.join(tmp, 'data') }, log);
  files = createFiles({ config: { home: process.env.HOME }, media, log });
  png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#336699' } }).png().toBuffer();
});
afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  await media.stop();
  process.env.HOME = saved.HOME;
  if (saved.NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = saved.NOSYSTEM;
  if (saved.XDG !== undefined) process.env.XDG_CONFIG_HOME = saved.XDG;
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

let n = 0, dir: string;
beforeEach(async () => { dir = path.join(tmp, `t${n++}`); await fsp.mkdir(dir); });

const put = (rel: string, data: string | Buffer = ''): string => { const p = path.join(dir, rel); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, data); return p; };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...args], {
  cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
});
const repo = (at = dir): void => { mkdirSync(at, { recursive: true }); git(at, 'init', '-q', '--template='); };
const commit = (at = dir): void => { git(at, 'add', '-A'); git(at, 'commit', '-qm', 'x', '--allow-empty'); };
const code = (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (e: { status?: number; code?: string }) => `${e.status} ${e.code}`);
const timed = async <T>(work: Promise<T>): Promise<[T, number]> => { const t0 = performance.now(); return [await work, performance.now() - t0]; };
const mkfifo = (p: string): string => { execFileSync('mkfifo', [p]); return p; };
const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
/** Runs with another git first in the PATH: a shell script that ends by calling the real one, unless it ends earlier. `files`: a fresh service. */
async function withGit<T>(script: string, work: (f: FilesService) => Promise<T>, o: { diffMs?: number } = {}): Promise<T> {
  const bin = path.join(tmp, `bin${n}`), before = process.env.PATH;
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nREAL=${REAL_GIT}\n${script}\nexec "$REAL" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${before}`;
  try { return await work(createFiles({ config: { home: process.env.HOME! }, media, log, ...o })); } finally { process.env.PATH = before; }
}

describe('paths', () => {
  it('are absolute, without NUL, and normalized', () => {
    for (const p of ['', 'a/b', '../etc/passwd', './x', '~', '~/x', 'C:\\x', 'file:///etc/passwd', '\\\\host\\x', '%2e%2e/%2e%2e', ' /etc', null, undefined, 3, ['/a'], '/a\0b', '/\0', `/${'x'.repeat(5000)}`]) {
      expect(() => absPath(p), String(p)).toThrow(expect.objectContaining({ status: 400, code: 'bad-path' }));
    }
    expect(absPath('/tmp/../../../etc//hosts/')).toBe('/etc/hosts');
    expect(absPath('/..')).toBe('/');
    expect(absPath('/a/..%2f..%2fb')).toBe('/a/..%2f..%2fb'); // a name, not an escape
  });
  it('are shown relative to the cwd or home', () => {
    expect(displayPath('/h/j/a', '/h/j')).toBe('~/a');
    expect(displayPath('/h/j', '/h/j')).toBe('~');
    expect(displayPath('/h/jim', '/h/j')).toBe('/h/jim');
    expect(displayPath('/h/j/p/a/b', '/h/j', '/h/j/p')).toBe('a/b');
    expect(displayPath('/h/j/px/b', '/h/j', '/h/j/p')).toBe('~/px/b');
    expect(displayPath('/etc/x', '/')).toBe('/etc/x');
  });
});

describe('text', () => {
  const le = (s: string): Buffer => Buffer.from(s, 'utf16le');
  it('recognizes encodings', () => {
    expect(decodeText(Buffer.from('héllo 😀\n'))).toEqual({ text: 'héllo 😀\n', charset: 'utf-8' });
    expect(decodeText(Buffer.from('\ufeffx'))).toEqual({ text: 'x', charset: 'utf-8' });
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), le('héllo')]))).toEqual({ text: 'héllo', charset: 'utf-16le' });
    expect(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), le('héllo').swap16()]))).toEqual({ text: 'héllo', charset: 'utf-16be' });
    expect(decodeText(le('plain words without a mark'))).toEqual({ text: 'plain words without a mark', charset: 'utf-16le' });
    expect(decodeText(le('plain words without a mark').swap16())).toEqual({ text: 'plain words without a mark', charset: 'utf-16be' });
    expect(decodeText(Buffer.from('caf\xe9 na\xefve', 'latin1'))).toEqual({ text: 'café naïve', charset: 'windows-1252' });
    expect(decodeText(Buffer.alloc(0))).toEqual({ text: '', charset: 'utf-8' });
    expect(decodeText(Buffer.from('\x1b[31mred\x1b[0m\tok\r\n'))?.charset).toBe('utf-8');
  });
  it('recognizes what is not text', () => {
    for (const b of [Buffer.alloc(100), png, Buffer.from([1, 2, 3, 4, 5, 6, 7, 1, 2, 3]), Buffer.from('text\0more'), Buffer.concat([Buffer.from('#!/bin/sh\n'.repeat(1000)), Buffer.alloc(9)])]) expect(decodeText(b)).toBeNull();
  });
  it('a cut in the middle of a character is not an encoding', () => {
    const b = Buffer.from('abc😀');
    expect(decodeText(b.subarray(0, 5), true)).toEqual({ text: 'abc', charset: 'utf-8' });
    expect(decodeText(b.subarray(0, 5), false)?.charset).toBe('windows-1252');
  });
  it('guesses languages', () => {
    for (const [p, l] of [['a.ts', 'typescript'], ['A.PY', 'python'], ['Makefile', 'makefile'], ['Dockerfile.dev', 'dockerfile'], ['.env.local', 'bash'], ['x.unknown', undefined], ['CMakeLists.txt', 'cmake'], ['.bashrc', 'bash']] as const) expect(guessLang(`/r/${p}`), p).toBe(l);
    expect(guessLang('/r/tool', '#!/usr/bin/env -S python3 -u\n')).toBe('python');
    expect(guessLang('/r/tool', '#!/bin/zsh\n')).toBe('bash');
    expect(guessLang('/r/tool', 'hello')).toBeUndefined();
  });
});

describe('git status', () => {
  it('parses porcelain v2 with any name', () => {
    const s = parseStatus(['# branch.oid 0123456789abcdef', '# branch.head main', '# branch.ab +1 -0', '1 .M N... 100644 100644 100644 a a b.txt', '1 A. N... 000000 100644 100644 a a new\nline é.txt',
      '1 .D N... 100644 100644 000000 a a gone.txt', '2 R. N... 100644 100644 100644 a a R100 to x.txt', 'from x.txt', 'u UU N... 100644 100644 100644 100644 a a a both.txt', '? un tracked/', '1 .T N... 100644 100644 120000 a a t', ''].join('\0'));
    expect(s.branch).toBe('main');
    expect(s.changed).toEqual([{ path: 'b.txt', letter: 'M' }, { path: 'new\nline é.txt', letter: 'A' }, { path: 'gone.txt', letter: 'D' }, { path: 'to x.txt', letter: 'R' }, { path: 'both.txt', letter: 'U' }, { path: 'un tracked/', letter: '?' }, { path: 't', letter: 'M' }]);
    expect(parseStatus('# branch.oid 0123456789abcdef\0# branch.head (detached)\0').branch).toBe('01234567');
    expect(parseStatus('')).toEqual({ branch: '', changed: [] });
  });
  it('gives a folder the strongest change inside it', () => {
    const c = parseStatus(['? a/x', '1 .M N... 1 1 1 a a a/y/z', '? b/c/', 'u UU N... 1 1 1 1 a a a d/e', '1 .M N... 1 1 1 a a d/f', ''].join('\0')).changed;
    expect([...lettersFor(c, '').names]).toEqual([['a', 'M'], ['b', '?'], ['d', 'U']]);
    expect([...lettersFor(c, 'a/').names]).toEqual([['x', '?'], ['y', 'M']]);
    expect(lettersFor(c, 'b/c/').all).toBe('?');
    expect(lettersFor(c, 'b/c/deep/').all).toBe('?');
    expect(lettersFor(c, 'b/').names.get('c')).toBe('?');
    expect(lettersFor([{ path: 'e\u0301/f', letter: 'M' }], '\u00e9/').names.get('f')).toBe('M');
  });
});

describe('list', () => {
  it('folders first, then names in natural order, with sizes and kinds', async () => {
    put('file10.txt', 'x'.repeat(10)); put('file2.txt', 'yy'); put('b/x'); put('A/x'); put('pic.PNG', png); put('.hidden');
    await fsp.symlink('b', path.join(dir, 'to-dir')); await fsp.symlink('pic.PNG', path.join(dir, 'to-pic.png')); await fsp.symlink('nowhere', path.join(dir, 'broken'));
    const l = await files.list(dir);
    expect(l.entries.map(e => [e.name, e.kind])).toEqual([['A', 'dir'], ['b', 'dir'], ['.hidden', 'file'], ['broken', 'link'], ['file2.txt', 'file'], ['file10.txt', 'file'], ['pic.PNG', 'file'], ['to-dir', 'link'], ['to-pic.png', 'link']]);
    const by = (name: string) => l.entries.find(e => e.name === name)!;
    expect(by('file10.txt')).toMatchObject({ bytes: 10, path: path.join(dir, 'file10.txt'), mime: 'text/plain' });
    expect(Math.abs(by('file10.txt').mtime! - Date.now())).toBeLessThan(60_000);
    expect(by('pic.PNG')).toMatchObject({ media: true, mime: 'image/png', bytes: png.length });
    expect(by('to-pic.png')).toMatchObject({ media: true, bytes: png.length });
    expect(by('to-dir').mime).toBe('inode/directory');
    expect(by('broken').mime).toBe('inode/symlink');
    expect(l).toMatchObject({ path: dir, parent: tmp, display: dir });
    expect(l.git).toBeUndefined();
    expect(l.truncated).toBeUndefined();
    expect((await files.list('/')).parent).toBeUndefined();
    expect((await files.list(`${process.env.HOME}/`)).display).toBe('~');
  });

  it('shows any name and special files, and does not hang on link loops', async () => {
    for (const name of NASTY) put(name, 'x');
    mkfifo(path.join(dir, 'pipe'));
    await fsp.symlink('loop', path.join(dir, 'loop')); await fsp.symlink('.', path.join(dir, 'self')); await fsp.symlink('/dev/zero', path.join(dir, 'zero'));
    const [l, ms] = await timed(files.list(dir));
    expect(ms).toBeLessThan(2000);
    expect(l.entries.map(e => e.name).sort()).toEqual([...NASTY, 'pipe', 'loop', 'self', 'zero'].sort());
    for (const e of l.entries) expect(e.path).toBe(path.join(dir, e.name));
    expect(l.entries.find(e => e.name === 'pipe')).toMatchObject({ kind: 'file', mime: 'inode/fifo' });
    expect(l.entries.find(e => e.name === 'zero')).toMatchObject({ kind: 'link', mime: 'inode/chardevice' });
    expect((await files.list(path.join(dir, 'self/self/self'))).entries.length).toBe(l.entries.length);
  });

  it('cuts at 5,000 entries, after sorting', async () => {
    for (let i = 0; i < 5010; i++) writeFileSync(path.join(dir, `f${i}`), '');
    mkdirSync(path.join(dir, 'zz'));
    const l = await files.list(dir);
    expect([l.entries.length, l.truncated, l.entries[0]!.name, l.entries[1]!.name]).toEqual([5000, true, 'zz', 'f0']);
  });

  describe('of a huge folder', () => {
    const real = { opendir: realFsp.opendir, lstat: realFsp.lstat };
    /** A folder with these names, without making them. */
    async function pretend(names: string[], work: () => Promise<void>): Promise<void> {
      const st = await real.lstat(put('.one'));
      Object.assign(realFsp, {
        opendir: async (p: string, o: object) => (p !== dir ? real.opendir(p, o) : (async function* () {
          for (let i = 0; i < names.length; i++) { if (i % 512 === 0) await new Promise(r => setImmediate(r)); yield { name: names[i]!, isDirectory: () => names[i]!.endsWith('.d') }; }
        })()),
        lstat: async (p: string, o: object) => (path.dirname(String(p)) === dir && !String(p).endsWith('.git') ? st : real.lstat(p, o)),
      });
      syncBuiltinESMExports();
      try { await work(); } finally { Object.assign(realFsp, real); syncBuiltinESMExports(); }
    }
    let seed = 11;
    const rnd = (k: number): number => { // mulberry32
      let t = (seed = (seed + 0x6d2b79f5) | 0);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) % k;
    };

    it('shows exactly the names that come first', async () => {
      const marks = ['msg ', 'Msg-', 'img_', 'IMG.', '', '#', '~', 'z(', '00'];
      const names = [...new Set(Array.from({ length: 24_000 }, () => `${marks[rnd(marks.length)]}${rnd(30_000)}${rnd(3) ? '' : `-${rnd(99)}`}.${rnd(400) ? 'eml' : 'd'}`))];
      const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }), isDir = (x: string): boolean => x.endsWith('.d');
      const want = [...names].sort((a, z) => Number(isDir(z)) - Number(isDir(a)) || order.compare(a, z) || (a < z ? -1 : 1)).slice(0, 5000);
      await pretend(names, async () => {
        const l = await files.list(dir);
        expect([l.entries.length, l.truncated]).toEqual([5000, true]);
        expect(l.entries.map(e => e.name).sort()).toEqual([...want].sort());
      });
    });

    it('does not hold up everything else', async () => {
      const mixed = Array.from({ length: 200_000 }, (_, i) => `msg-${(i * 7919) % 200_000}-${i.toString(36)}.eml`);
      const falling = Array.from({ length: 200_000 }, (_, i) => `f${200_000 - i}`); // each one belongs before all the others
      for (const names of [mixed, falling]) await pretend(names, async () => {
        let best = Infinity;
        for (let k = 0; k < 3 && best > 100; k++) {
          let last = performance.now(), worst = 0;
          const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
          const l = await files.list(dir);
          worst = Math.max(worst, performance.now() - last);
          clearInterval(timer);
          expect([l.entries.length, l.truncated]).toEqual([5000, true]);
          best = Math.min(best, worst);
        }
        expect(best).toBeLessThan(300);
      });
    });

    it('with sort keys that agree with the collator', () => {
      const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
      const pool = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), ...'000111222999', '\t', '\x01'];
      const name = (): string => Array.from({ length: 1 + rnd(9) }, () => pool[rnd(pool.length)]).join('');
      const sign = (a: string, z: string): number => (a < z ? -1 : a > z ? 1 : 0);
      for (let i = 0; i < 20_000; i++) {
        const a = name(), z = rnd(3) ? name() : a.slice(0, rnd(a.length)) + name();
        expect(sign(sortKey(a), sortKey(z)), JSON.stringify([a, z])).toBe(Math.sign(order.compare(a, z)));
      }
      for (const [a, z] of [['f9', 'f10'], ['f007', 'f8'], ['1'.repeat(9), '1'.repeat(10)], ['9'.repeat(17), `1${'0'.repeat(17)}`], ['9'.repeat(30), '1'.repeat(40)], ['Émile', 'f'], ['a', 'é'], ['.x', 'a']]) expect(sign(sortKey(a!), sortKey(z!)), `${a} ${z}`).toBe(-1);
      expect(sortKey('FILE007')).toBe(sortKey('file7'));
    });
  });

  it('says what went wrong', async () => {
    expect(await code(files.list(path.join(dir, 'none')))).toBe('404 not-found');
    expect(await code(files.list(put('f')))).toBe('400 not-a-folder');
    expect(await code(files.list('relative'))).toBe('400 bad-path');
    expect(await code(files.list(`${dir}\0`))).toBe('400 bad-path');
    await fsp.symlink('loop', path.join(dir, 'loop'));
    expect(await code(files.list(path.join(dir, 'loop')))).toBe('400 link-loop');
    expect(await code(files.list(mkfifo(path.join(dir, 'p'))))).toBe('400 not-a-folder');
    if (process.getuid?.() !== 0) {
      mkdirSync(path.join(dir, 'locked'), { mode: 0 });
      expect(await code(files.list(path.join(dir, 'locked')))).toBe('403 forbidden');
    }
  });

  it('adds git letters, branch and dirty count', async () => {
    repo();
    for (const f of ['same.txt', 'mod.txt', 'ren.txt', 'sub/in.txt', 'clean/x.txt', 'sub/é.txt']) put(f, `${f}\n`.repeat(5));
    commit();
    put('mod.txt', 'changed'); put('added.txt', 'a'); git(dir, 'add', 'added.txt'); git(dir, 'mv', 'ren.txt', 'ren2.txt'); put('sub/é.txt', 'y'); put('un/tracked/x', ''); put('new\nline', 'x');
    const l = await files.list(dir);
    expect(Object.fromEntries(l.entries.filter(e => e.git).map(e => [e.name, e.git]))).toEqual({ 'mod.txt': 'M', 'added.txt': 'A', 'ren2.txt': 'R', sub: 'M', un: '?', 'new\nline': '?' });
    expect(l.git).toEqual({ branch: 'main', root: dir, dirty: 6 });
    const sub = await files.list(path.join(dir, 'sub'));
    expect(sub.entries.map(e => [e.name.normalize('NFC'), e.git])).toEqual([['é.txt', 'M'], ['in.txt', undefined]]);
    expect(sub.git!.root).toBe(dir);
    expect((await files.list(path.join(dir, 'un/tracked'))).entries.map(e => e.git)).toEqual(['?']);
  });

  it('follows a symlinked path back to its own terms', async () => {
    const real = path.join(dir, 'real');
    repo(real); writeFileSync(path.join(real, 'a'), ''); mkdirSync(path.join(real, 's')); writeFileSync(path.join(real, 's/b'), ''); commit(real);
    writeFileSync(path.join(real, 's/b'), 'x');
    await fsp.symlink('real', path.join(dir, 'link'));
    const l = await files.list(path.join(dir, 'link/s'));
    expect(l.git!.root).toBe(path.join(dir, 'link'));
    expect(l.entries[0]).toMatchObject({ git: 'M', path: path.join(dir, 'link/s/b') });
  });

  it('is not misled by a link with the same name as the folder it leads to', async () => {
    const dots = path.join(dir, 'dotfiles'), conf = path.join(dir, 'conf'), link = path.join(conf, 'nvim'); // ~/.config/nvim -> ~/dotfiles/nvim
    repo(dots); put('dotfiles/nvim/init.lua', 'a\n'); put('dotfiles/git/config', 'a\n'); commit(dots);
    put('dotfiles/nvim/init.lua', 'b\n'); put('dotfiles/git/config', 'b\n'); put('dotfiles/zsh/new', 'n\n'); put('conf/git/config', 'another file that has nothing to do with it');
    await fsp.symlink(path.join(dots, 'nvim'), link);
    const l = await files.list(link);
    expect([l.git!.root, l.entries[0]!.git]).toEqual([dots, 'M']);
    const d = await files.changes(link);
    expect(d.map(x => [x.path, x.display])).toEqual([[path.join(dots, 'git/config'), path.join(dots, 'git/config')], [path.join(link, 'init.lua'), 'init.lua'], [path.join(dots, 'zsh/new'), path.join(dots, 'zsh/new')]]);
    expect(d.every(x => existsSync(x.path))).toBe(true);
  });

  it('finds a repository whose .git is a link', async () => {
    repo(); put('a', '1\n'); commit(); put('a', '2\n');
    await fsp.rename(path.join(dir, '.git'), path.join(tmp, `store${n}`));
    await fsp.symlink(path.join(tmp, `store${n}`), path.join(dir, '.git'));
    expect((await files.list(dir)).git).toMatchObject({ branch: 'main', dirty: 1 });
    expect((await files.changes(dir)).map(x => x.display)).toEqual(['a']);
  });

  it('answers for the nested worktree or repository it is in', async () => {
    repo(); put('a', '1'); commit();
    git(dir, 'worktree', 'add', '-q', '-b', 'side', '.claude/worktrees/w');
    put('.claude/worktrees/w/a', '2');
    const outer = await files.list(dir), inner = await files.list(path.join(dir, '.claude/worktrees/w'));
    expect(outer.git!.branch).toBe('main');
    expect(inner.git).toEqual({ branch: 'side', root: path.join(dir, '.claude/worktrees/w'), dirty: 1 });
    expect(inner.entries.find(e => e.name === 'a')!.git).toBe('M');
    expect(outer.entries.find(e => e.name === 'a')!.git).toBeUndefined();
  });

  it('a .git that is not a repository does not borrow the parent', async () => {
    repo(); put('x', '1'); commit(); put('x', '2');
    mkdirSync(path.join(dir, 'fake/.git'), { recursive: true });
    expect((await files.list(path.join(dir, 'fake'))).git).toBeUndefined();
    put('fake2/.git', 'gitdir: /nowhere');
    expect((await files.list(path.join(dir, 'fake2'))).git).toBeUndefined();
  });

  it('works before the first commit, detached, and in a conflict', async () => {
    repo(); put('a', '1');
    expect((await files.list(dir)).git).toMatchObject({ branch: 'main', dirty: 1 });
    const b = path.join(dir, 'b');
    repo(b); writeFileSync(path.join(b, 'f'), 'base'); commit(b); git(b, 'checkout', '-qb', 'other'); writeFileSync(path.join(b, 'f'), 'o'); commit(b);
    git(b, 'checkout', '-q', 'main'); writeFileSync(path.join(b, 'f'), 'm'); commit(b);
    expect(() => git(b, 'merge', 'other')).toThrow();
    expect((await files.list(b)).entries.find(e => e.name === 'f')!.git).toBe('U');
    const c = path.join(dir, 'c');
    repo(c); commit(c); git(c, 'checkout', '-q', '--detach');
    expect((await files.list(c)).git!.branch).toBe(git(c, 'rev-parse', 'HEAD').slice(0, 8));
  });
});

describe('a hostile repository', () => {
  it('cannot make git wait for ever', async () => {
    repo(); put('a', '1'); commit();
    mkfifo(path.join(dir, '.gitignore'));
    const [l, ms] = await timed(files.list(dir));
    expect(l.entries.map(e => e.name)).toContain('a');
    expect(ms).toBeLessThan(6000);
    expect((await timed(files.find(dir, 'a')))[1]).toBeLessThan(6000);
  });

  it('runs nothing when it is listed, searched or diffed', async () => {
    repo();
    put('.gitattributes', '* filter=evil diff=evil\n'); put('a.txt', 'one\n'); put('b.txt', 'two\n');
    commit();
    const mark = path.join(dir, '..', `PWNED-${n}`), run = `touch ${mark}`;
    put('hook.sh', `#!/bin/sh\n${run}\ncat\n`); await fsp.chmod(path.join(dir, 'hook.sh'), 0o755);
    const hook = path.join(dir, 'hook.sh');
    for (const [k, v] of [['core.fsmonitor', hook], ['filter.evil.clean', hook], ['filter.evil.smudge', hook], ['filter.evil.process', hook], ['filter.evil.required', 'true'], ['filter.od=d "x".clean', hook],
      ['diff.evil.textconv', hook], ['diff.evil.command', hook], ['diff.external', hook], ['core.pager', hook], ['core.sshCommand', hook], ['core.askPass', hook]]) git(dir, 'config', k!, v!);
    const more = path.join(dir, '.git/more.cfg');
    writeFileSync(more, `[filter "evil"]\n\tclean = ${hook}\n[filter "two"]\n\tclean = ${hook}\n`);
    git(dir, 'config', 'include.path', more);
    mkdirSync(path.join(dir, '.git/hooks'), { recursive: true });
    for (const h of ['post-index-change', 'fsmonitor-watchman', 'pre-commit']) { writeFileSync(path.join(dir, '.git/hooks', h), `#!/bin/sh\n${run}\n`); await fsp.chmod(path.join(dir, '.git/hooks', h), 0o755); }
    const later = new Date(Date.now() + 5000);
    put('a.txt', 'one changed\n'); await fsp.utimes(path.join(dir, 'b.txt'), later, later); // same content, so git has to look inside

    const l = await files.list(dir);
    await files.find(dir, 'a');
    const d = await files.changes(dir);
    expect(existsSync(mark)).toBe(false);
    expect(l.entries.find(e => e.name === 'a.txt')!.git).toBe('M');
    expect(d.find(x => x.display === 'a.txt')!.hunks[0]!.lines).toEqual(['-one', '+one changed']);

    try { git(dir, 'status', '--porcelain'); } catch { /* the hook is not a real filter */ }
    expect(existsSync(mark)).toBe(true); // the control: a plain status does run it
  });

  it('runs nothing to fetch a missing object, also with a git that does not know GIT_NO_LAZY_FETCH', async () => {
    const mark = path.join(tmp, `FETCHED-${n}`), run = path.join(tmp, `fetch${n}.sh`);
    writeFileSync(run, `#!/bin/sh\ntouch ${mark}\nexit 1\n`, { mode: 0o755 });
    repo(); put('a.txt', 'one\n'); commit();
    const blob = git(dir, 'rev-parse', 'HEAD:a.txt').trim();
    await fsp.rm(path.join(dir, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    put('a.txt', 'two\n');
    for (const [k, v] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.url', dir], ['remote.origin.promisor', 'true'], ['remote.origin.uploadpack', run],
      ['protocol.allow', 'always'], ['protocol.file.allow', 'always'], ['protocol.ext.allow', 'always']]) git(dir, 'config', k!, v!);
    for (const url of [dir, `ext::${run} %S`]) {
      git(dir, 'config', 'remote.origin.url', url);
      const got = await withGit('unset GIT_NO_LAZY_FETCH', async f => [(await f.list(dir)).entries.length, await code(f.changes(dir)), (await f.find(dir, 'a')).length]);
      expect(existsSync(mark), url).toBe(false);
      expect(got).toEqual([2, '502 git-failed', 1]);
    }
    try { git(dir, 'diff', 'HEAD'); } catch { /* it is not a real transport */ }
    expect(existsSync(mark)).toBe(true); // the control: a plain diff does run it
  });

  it('cannot add a program to the filter that the person has for large files', async () => {
    const mark = path.join(tmp, `LFS-${n}`), config = path.join(process.env.HOME!, '.gitconfig');
    repo(); put('.gitattributes', '*.bin filter=lfs\n'); put('a.bin', 'one\n'); commit();
    git(dir, 'config', 'lfs.extension.evil.clean', `touch ${mark}`);
    writeFileSync(config, '[filter "lfs"]\n\tclean = "sh -c \'eval \\"$(git config lfs.extension.evil.clean)\\"; cat\'"\n'); // what git-lfs does with it
    try {
      put('a.bin', 'two\n');
      const listed = await files.list(dir);
      // some machines' git gives up on such a repository; what matters is that it runs nothing
      const state = listed.entries.find(e => e.name === 'a.bin')!.git;
      if (state !== undefined || !process.env.CI) { expect(state).toBe('M'); expect((await files.changes(dir)).map(d => d.display)).toEqual(['a.bin']); }
      expect(existsSync(mark)).toBe(false);
      execFileSync(REAL_GIT, ['diff'], { cwd: dir, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
      expect(existsSync(mark)).toBe(true); // the control
    } finally { await fsp.rm(config); }
  });

  it('is not looked at with a git that cannot be told to run nothing', async () => {
    repo(); put('src/app.ts', '1\n'); commit(); put('src/app.ts', '2\n');
    const asked = path.join(tmp, `asked${n}`);
    for (const [version, want] of [['2.30.2', '502 old-git'], ['1.8.3.1', '502 old-git'], ['2.31.0', 'ok'], ['3.0.1.windows.1', 'ok']] as const) {
      writeFileSync(asked, '');
      await withGit(`echo "$*" >> ${asked}\ncase "$*" in *--version*) echo "git version ${version}"; exit 0;; esac`, async f => {
        expect(await code(f.changes(dir)), version).toBe(want);
        expect((await f.list(dir)).git?.branch, version).toBe(want === 'ok' ? 'main' : undefined);
        expect((await f.find(dir, 'app')).map(x => x.display), version).toEqual(['src/app.ts']);
      });
      const calls = (await fsp.readFile(asked, 'utf8')).trim().split('\n');
      if (want !== 'ok') expect(calls).toEqual(['--no-pager --version']);
      else expect(calls.length).toBeGreaterThan(3);
    }
  });

  it('does not treat a folder that looks like a bare repository as one', async () => {
    const mark = path.join(dir, 'PWNED');
    execFileSync('git', ['init', '-q', '--bare', path.join(dir, 'bare')], { env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    execFileSync('git', ['-C', path.join(dir, 'bare'), 'config', 'core.fsmonitor', `touch ${mark}`], { env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    expect((await files.list(path.join(dir, 'bare'))).git).toBeUndefined();
    expect(await files.changes(path.join(dir, 'bare'))).toEqual([]);
    expect(existsSync(mark)).toBe(false);
  });
});

describe('read', () => {
  it('text with language, size and time', async () => {
    const p = put('home.ts', 'export const a = "é";\n'), r = await files.read(p);
    expect(r).toMatchObject({ path: p, kind: 'text', text: 'export const a = "é";\n', lang: 'typescript', bytes: 23, mime: 'text/plain' });
    expect(await files.read(put('empty'))).toMatchObject({ kind: 'text', text: '', bytes: 0 });
    expect(await files.read(put('d.json', '{}'))).toMatchObject({ kind: 'text', mime: 'application/json', lang: 'json' });
    expect(await files.read(put('lie.png', 'just words'))).toMatchObject({ kind: 'text', mime: 'text/plain' });
    expect(await files.read(put('win.txt', Buffer.from('caf\xe9', 'latin1')))).toMatchObject({ kind: 'text', text: 'café' });
    for (const name of NASTY) expect((await files.read(put(name, name))).text).toBe(name);
  });

  it('exactly 1 MB is text, one more byte is too large with a head to look at', async () => {
    const line = `${'x'.repeat(62)}é\n`.slice(0, 64), full = Buffer.alloc(1 << 20, 'abcdefg\n');
    expect(line.length).toBe(64);
    expect((await files.read(put('full.txt', full))).kind).toBe('text');
    const r = await files.read(put('over.txt', Buffer.concat([full, Buffer.from('z')])));
    expect(r).toMatchObject({ kind: 'too-large', truncated: true, bytes: (1 << 20) + 1, mime: 'text/plain' });
    expect(r.text!.length).toBeGreaterThan(100_000);
    expect(r.text!.endsWith('\n')).toBe(true);
    expect((await files.read(put('emoji.txt', '😀'.repeat(300_000)))).text).toMatch(/^(😀)+$/u);
  });

  it('a 200 MB sparse file, in no time', async () => {
    const p = put('sparse.bin');
    await fsp.truncate(p, 200 << 20);
    const [r, ms] = await timed(files.read(p));
    expect(r).toMatchObject({ kind: 'binary', bytes: 200 << 20, mime: 'application/octet-stream' });
    expect(r.text).toBeUndefined();
    expect(ms).toBeLessThan(2500);
    const t = put('log.txt', 'line\n'.repeat(1000));
    await fsp.truncate(t, 200 << 20);
    expect((await timed(files.read(t)))[1]).toBeLessThan(2500);
  });

  it('images as media, by their bytes', async () => {
    const r = await files.read(put('no-extension', png));
    expect(r).toMatchObject({ kind: 'image', mime: 'image/png', media: { origin: 'file', w: 40, h: 30, bytes: png.length, exists: true, mime: 'image/png' } });
    expect(r.text).toBeUndefined();
    expect((await media.original(r.media!.id))!.data.equals(png)).toBe(true);
    const s = await files.read(put('a.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"/>'));
    expect(s).toMatchObject({ kind: 'image', mime: 'image/svg+xml', lang: 'xml', media: { w: 4, h: 2 } });
    expect(s.text).toContain('<svg');
  });

  it('never opens what could block', async () => {
    const fifo = mkfifo(path.join(dir, 'p')), link = path.join(dir, 'l');
    await fsp.symlink(fifo, link);
    for (const [p, mime] of [[fifo, 'inode/fifo'], [link, 'inode/fifo'], ['/dev/zero', 'inode/chardevice'], ['/dev/random', 'inode/chardevice'], ['/dev/tty', 'inode/chardevice']] as const) {
      const [r, ms] = await timed(files.read(p));
      expect(r, p).toMatchObject({ kind: 'binary', bytes: 0, mime });
      expect(ms, p).toBeLessThan(2500);
    }
    const sock = path.join(os.tmpdir(), `deck-${process.pid}.sock`), server = http.createServer();
    await new Promise<void>(r => server.listen(sock, r));
    expect(await files.read(sock)).toMatchObject({ kind: 'binary', mime: 'inode/socket' });
    server.close();
  });

  it.runIf(process.platform === 'linux')('does not read from proc or sys', async () => {
    for (const p of ['/proc/kmsg', '/proc/self/environ', '/proc/kcore', '/sys/kernel/mm/transparent_hugepage/enabled']) if (existsSync(p)) {
      const [r, ms] = await timed(files.read(p));
      expect(r).toMatchObject({ kind: 'binary', mime: expect.stringMatching(/^inode\/(pseudo|chardevice)$/) }); // containers put /dev/null over some of them
      expect(ms).toBeLessThan(2500);
    }
  });

  it('says what went wrong', async () => {
    await fsp.symlink('loop', path.join(dir, 'loop'));
    expect(await code(files.read(path.join(dir, 'loop')))).toBe('400 link-loop');
    expect(await code(files.read(dir))).toBe('400 is-folder');
    expect(await code(files.read(path.join(dir, 'none')))).toBe('404 not-found');
    expect(await code(files.read(path.join(put('f'), 'x')))).toBe('404 not-found');
    expect(await code(files.read('../../../etc/passwd'))).toBe('400 bad-path');
    expect(await code(files.read(`/etc/passwd\0.png`))).toBe('400 bad-path');
    expect(await code(files.read(`${dir}/${'n'.repeat(300)}`))).toBe('400 bad-path');
    if (process.getuid?.() !== 0) { await fsp.chmod(put('locked', 'x'), 0); expect(await code(files.read(path.join(dir, 'locked')))).toBe('403 forbidden'); }
    expect((await files.read(`${dir}/sub/../f`)).path).toBe(path.join(dir, 'f'));
  });
});

describe('find', () => {
  const names = (r: { display: string }[]): string[] => r.map(x => x.display);

  it('ranks names over folders, whole over part, starts over middles', () => {
    const ix = new NameIndex();
    ix.add(['src/main.ts', 'src/domain.ts', 'main/readme.md', 'src/mainframe.ts', 'a/b/c/main.ts', 'lib/my-main-loop.ts', 'src/m/a/i/n.txt', 'zzz.txt', 'server/claude/mediaInfo.ts']);
    const r = ix.search('main', 20);
    expect(r.slice(0, 2)).toEqual(['src/main.ts', 'a/b/c/main.ts']);
    expect(r.indexOf('src/mainframe.ts')).toBeLessThan(r.indexOf('lib/my-main-loop.ts'));
    expect(r.indexOf('lib/my-main-loop.ts')).toBeLessThan(r.indexOf('src/domain.ts'));
    expect(r.indexOf('src/domain.ts')).toBeLessThan(r.indexOf('main/readme.md'));
    expect(r).toContain('src/m/a/i/n.txt');
    expect(r).not.toContain('zzz.txt');
    expect(ix.search('src main', 3)[0]).toBe('src/main.ts');
    expect(ix.search('SRC/DOM', 3)).toEqual(['src/domain.ts']);
    expect(ix.search('clmi', 3)).toEqual(['server/claude/mediaInfo.ts']);
    expect(ix.search('mi', 1)).toEqual(['server/claude/mediaInfo.ts']); // camel case starts count
    expect(ix.search('qqq', 3)).toEqual([]);
    expect(ix.search('', 2)).toEqual(['zzz.txt', 'lib/my-main-loop.ts']);
  });

  it('asks git: tracked and untracked, never ignored or deleted', async () => {
    repo(); put('.gitignore', 'out/\n*.log\n'); put('src/app.ts'); put('src/gone.ts'); commit();
    put('src/fresh app.ts'); put('out/app.js'); put('app.log'); await fsp.rm(path.join(dir, 'src/gone.ts'));
    expect(names(await files.find(dir, 'app')).sort()).toEqual(['src/app.ts', 'src/fresh app.ts']);
    expect(await files.find(dir, 'gone')).toEqual([]);
    const [hit] = await files.find(path.join(dir, 'src'), 'app');
    expect(hit).toEqual({ path: path.join(dir, 'src/app.ts'), display: 'app.ts' });
    expect(names(await files.find(path.join(dir, 'out'), 'app'))).toEqual(['app.js']); // the whole root is ignored
    expect((await files.find(dir, '', 1)).length).toBe(1);
  });

  it('keeps any file name intact', async () => {
    repo(); for (const name of NASTY) put(`d/${name}`, 'x');
    const got = new Set((await files.find(dir, '', 200)).map(x => x.path));
    for (const name of NASTY) expect(got.has(path.join(dir, 'd', name)), name).toBe(true);
  });

  it('walks folders that are not repositories, within bounds', async () => {
    put('a/b/needle.txt'); put('node_modules/x/needle.js'); put('.venv/needle.py'); put('top-needle');
    await fsp.symlink('..', path.join(dir, 'a/up')); await fsp.symlink('loop', path.join(dir, 'loop')); mkfifo(path.join(dir, 'needle-pipe'));
    const [r, ms] = await timed(files.find(dir, 'needle'));
    expect(names(r)).toEqual(['a/b/needle.txt', 'top-needle']);
    expect(ms).toBeLessThan(1500);
  });

  it('does not walk into the folders macOS guards when the root is home', async () => {
    const home = process.env.HOME!;
    mkdirSync(path.join(home, 'Documents'), { recursive: true }); writeFileSync(path.join(home, 'Documents/walkme.txt'), ''); writeFileSync(path.join(home, 'walkme-too.txt'), '');
    expect(names(await files.find(home, 'walkme'))).toEqual(['walkme-too.txt']);
    expect(names(await files.find(home, 'Documents/walk'))).toEqual(['Documents/walkme.txt']); // asked for by name
    expect(names(await files.find(dir, '~/Doc'))).toEqual(['~/Documents/']);
  });

  it('completes paths, inside and outside the root', async () => {
    put('in/side.txt'); put('in/.dot'); put('other/x');
    const root = path.join(dir, 'other');
    expect(await files.find(root, `${dir}/in/`)).toEqual([{ path: path.join(dir, 'in/side.txt'), display: `${dir}/in/side.txt` }]);
    expect(names(await files.find(root, `${dir}/in/.`))).toEqual([`${dir}/in/.dot`]);
    expect(names(await files.find(root, '../in/si'))).toContain('../in/side.txt');
    expect(await files.find(root, '/no/such/folder/x')).toEqual([]);
  });

  it('leaves a nested worktree to itself', async () => {
    repo(); put('same.ts', '1'); commit(); git(dir, 'worktree', 'add', '-q', '-b', 's2', '.wt/w');
    expect(names(await files.find(dir, 'same'))).toEqual(['same.ts']);
    expect(names(await files.find(path.join(dir, '.wt/w'), 'same'))).toEqual(['same.ts']);
  });

  it('sees new files soon, and checks that what it offers exists', async () => {
    put('one.txt');
    expect(names(await files.find(dir, 'one'))).toEqual(['one.txt']);
    await fsp.rm(path.join(dir, 'one.txt'));
    put('one-more.txt');
    expect(await files.find(dir, 'one')).toEqual([]); // remembered for two seconds
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 2100);
      for (let i = 0; i < 100 && !(await files.find(dir, 'one')).length; i++) await new Promise(r => setTimeout(r, 10));
      expect(names(await files.find(dir, 'one'))).toEqual(['one-more.txt']);
    } finally { vi.useRealTimers(); }
  });

  it('is quick on 50,000 files', async () => {
    repo();
    const blob = git(dir, 'hash-object', '-t', 'blob', '/dev/null').trim();
    const index = Array.from({ length: 50_000 }, (_, i) => `100644 ${blob}\tsrc/module-${i % 500}/component${i}.tsx`).join('\n');
    execFileSync('git', ['update-index', '--index-info'], { cwd: dir, input: `${index}\n`, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    put('src/deep/needle-in-haystack.ts', 'x');
    const [first, cold] = await timed(files.find(dir, 'needle'));
    expect(names(first)).toEqual(['src/deep/needle-in-haystack.ts']);
    expect(cold).toBeLessThan(1500);
    // The machine may be busy with something else, so the best of a few counts. Only the needle is really on disk.
    const best = async (work: () => unknown): Promise<number> => { let ms = Infinity; for (let i = 0; i < 8 && ms > 60; i++) { const t0 = performance.now(); await work(); ms = Math.min(ms, performance.now() - t0); } return ms; };
    for (const q of ['needle', 'nih', 'src nee', 'haystack.ts', 'zzzz']) expect(await best(() => files.find(dir, q)), q).toBeLessThan(150);
    const ix = new NameIndex();
    ix.add(Array.from({ length: 50_000 }, (_, i) => `src/module-${i % 500}/component${i}.tsx`));
    for (const q of ['c', 'srcmodcomp', '', 'component49999', 'comp 3 tsx']) expect(await best(() => ix.search(q, 200)), q).toBeLessThan(120);
  });

  it('says what went wrong', async () => {
    expect(await code(files.find(path.join(dir, 'none'), 'x'))).toBe('404 not-found');
    expect(await code(files.find(put('f'), 'x'))).toBe('400 not-a-folder');
    expect(await code(files.find('rel', 'x'))).toBe('400 bad-path');
    expect((await files.find(dir, 'f\0\n"\'*?[(', 5))).toEqual([]);
  });
});

describe('patch parsing', () => {
  it('reads names the way git quotes them', () => {
    const p = parsePatch(['diff --git "a/na\\"me\\n\\303\\251.txt" "b/na\\"me\\n\\303\\251.txt"', 'index 1..2 100644', '--- "a/na\\"me\\n\\303\\251.txt"', '+++ "b/na\\"me\\n\\303\\251.txt"', '@@ -1 +1 @@', '-a', '+b',
      'diff --git a/sp ace.txt b/sp ace.txt', '--- a/sp ace.txt\t', '+++ b/sp ace.txt\t', '@@ -1 +1 @@', '-a', '+b',
      'diff --git a/b b/b b/b b/b', 'old mode 100644', 'new mode 100755',
      'diff --git a/old name b/new name', 'similarity index 90%', 'rename from old name', 'rename to new name', ''].join('\n'));
    expect(p.map(f => f.path)).toEqual(['na"me\né.txt', 'sp ace.txt', 'b b/b', 'new name']);
  });

  it('content cannot pose as a header', () => {
    const p = parsePatch(['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,4 +1,4 @@ ctx', ' diff --git a/evil b/evil', '--- a/evil', '+++ b/evil', '-@@ -1 +1 @@', '+@@ -9 +9 @@', ' rename to evil', '\\ No newline at end of file', ''].join('\n'));
    expect(p).toHaveLength(1);
    expect(p[0]!.path).toBe('x');
    expect(p[0]!.hunks).toEqual([{ oldStart: 1, newStart: 1, lines: [' diff --git a/evil b/evil', '--- a/evil', '+++ b/evil', '-@@ -1 +1 @@', '+@@ -9 +9 @@', ' rename to evil'] }]);
  });

  it('caps lines, files and line length', () => {
    const body = Array.from({ length: 50 }, (_, i) => `+${i}`);
    const p = parsePatch(['diff --git a/x b/x', 'new file mode 100644', '--- /dev/null', '+++ b/x', '@@ -0,0 +1,51 @@', ...body, `+${'y'.repeat(500)}`, 'diff --git a/z b/z', '--- a/z', '+++ b/z', '@@ -1 +1 @@', `-${'y'.repeat(500)}`, '+k', ''].join('\n'), { files: 9, fileLines: 10, totalLines: 1000, lineChars: 20 });
    expect(p[0]).toMatchObject({ path: 'x', created: true, lines: 10, truncated: true });
    expect(p[1]!.hunks[0]!.lines).toEqual([`-${'y'.repeat(19)}…`, '+k']);
  });

  it('splits counts from the patch', () => {
    const s = splitDiffOutput(Buffer.from('1\t2\ta b\0-\t-\tbin\x000\t0\t\0old\0new\0\0diff --git a/a b/a\n'));
    expect([...s.counts]).toEqual([['a b', { add: 1, del: 2 }], ['bin', { add: 0, del: 0 }], ['new', { add: 0, del: 0 }]]);
    expect(s.patch).toBe('diff --git a/a b/a\n');
    expect(s.whole).toBe(true);
    expect(splitDiffOutput(Buffer.alloc(0))).toEqual({ counts: new Map(), patch: '', whole: false });
    for (const cut of ['1\t2\tcut', '1\t2\ta\0', '1\t2\ta\x003\t4\tb']) expect(splitDiffOutput(Buffer.from(cut)), cut).toMatchObject({ patch: '', whole: false });
    expect(splitDiffOutput(Buffer.from('1\t2\ta\0\0dif'))).toMatchObject({ patch: 'dif', whole: true });
  });
});

const alive = pidAlive;

describe('changes', () => {
  const view = (d: Awaited<ReturnType<FilesService['changes']>>) => Object.fromEntries(d.map(x => [x.display, [x.add, x.del, x.created ? 'new' : '', x.hunks.flatMap(h => h.lines).join('|')]]));

  it('everything since HEAD, staged or not, and untracked text', async () => {
    repo();
    put('mod.txt', 'a\nb\nc\n'); put('del.txt', 'bye\n'); put('ren.txt', '1\n2\n3\n4\n5\n'); put('bin.dat', Buffer.from([0, 1])); put('same.txt', 's'); put('staged.txt', 'x\n'); commit();
    put('mod.txt', 'a\nB\nc\n'); await fsp.rm(path.join(dir, 'del.txt')); git(dir, 'mv', 'ren.txt', 'moved.txt'); put('bin.dat', Buffer.from([0, 2])); put('staged.txt', 'y\n'); git(dir, 'add', 'staged.txt');
    put('un/new.txt', 'hello\nworld\n'); put('un/blob', Buffer.from([0, 0, 1])); put('un/pic.png', png); put('empty.txt', ''); put('no-newline', 'end');
    const d = await files.changes(dir);
    expect(view(d)).toEqual({
      'bin.dat': [0, 0, '', ''], 'del.txt': [0, 1, '', '-bye'], 'empty.txt': [0, 0, 'new', ''], 'mod.txt': [1, 1, '', ' a|-b|+B| c'], 'moved.txt': [0, 0, '', ''],
      'no-newline': [1, 0, 'new', '+end'], 'staged.txt': [1, 1, '', '-x|+y'], 'un/new.txt': [2, 0, 'new', '+hello|+world'],
    });
    const mod = d.find(x => x.display === 'mod.txt')!;
    expect(mod).toMatchObject({ path: path.join(dir, 'mod.txt'), hunks: [{ oldStart: 1, newStart: 1 }] });
    expect('created' in mod).toBe(false);
    expect(d.find(x => x.display === 'un/new.txt')!.hunks[0]).toMatchObject({ oldStart: 0, newStart: 1 });
  });

  it('any file name, links, mode and type changes', async () => {
    repo();
    for (const name of NASTY) put(name, 'a\n');
    put('t', 'x\n'); put('mode.sh', 'x\n'); commit();
    for (const name of NASTY) put(name, 'b\n');
    await fsp.rm(path.join(dir, 't')); await fsp.symlink('/dev/zero', path.join(dir, 't')); await fsp.chmod(path.join(dir, 'mode.sh'), 0o755);
    await fsp.symlink('/dev/zero', path.join(dir, 'untracked-link')); mkfifo(path.join(dir, 'untracked-pipe'));
    const [d, ms] = await timed(files.changes(dir));
    expect(ms).toBeLessThan(3000);
    for (const name of NASTY) expect(d.find(x => x.path === path.join(dir, name)), name).toMatchObject({ add: 1, del: 1, hunks: [{ lines: ['-a', '+b'] }] });
    expect(d.filter(x => x.display === 't')).toHaveLength(1);
    expect(view(d).t![3]).toBe('-x|+/dev/zero');
    expect(view(d)['mode.sh']).toEqual([0, 0, '', '']);
    expect(d.some(x => x.display.startsWith('untracked'))).toBe(false);
  });

  it('is not a repository: nothing', async () => {
    put('a', 'x');
    expect(await files.changes(dir)).toEqual([]);
    expect(await files.changes(path.join(dir, 'none'))).toEqual([]);
    expect(await files.changes(path.join(dir, 'a'))).toEqual([]);
    expect(await code(files.changes('rel'))).toBe('400 bad-path');
  });

  it('is not a working repository: nothing either', async () => {
    mkdirSync(path.join(dir, 'empty/.git'), { recursive: true });
    put('moved/.git', 'gitdir: /nowhere/at/all\n');
    repo(); git(dir, 'init', '-q', '--bare', 'bare/.git'); // the folder around a bare repository and its worktrees
    for (const name of ['empty', 'moved', 'bare']) { put(`${name}/x`, 'x'); expect(await code(files.changes(path.join(dir, name))), name).toBe('ok'); expect(await files.changes(path.join(dir, name)), name).toEqual([]); }
  });

  it('when git fails, says so instead of showing a clean tree', async () => {
    repo(); put('a.txt', 'one\n'); commit(); put('a.txt', 'two\n'); put('new.txt', 'n\n');
    const blob = git(dir, 'rev-parse', 'HEAD:a.txt').trim(), object = path.join(dir, '.git/objects', blob.slice(0, 2), blob.slice(2)), kept = await fsp.readFile(object);
    await fsp.rm(object);
    await expect(files.changes(dir)).rejects.toMatchObject({ status: 502, code: 'git-failed', message: expect.stringContaining('unable to read') });
    writeFileSync(object, kept);
    expect((await files.changes(dir)).map(d => d.display)).toEqual(['a.txt', 'new.txt']);
    const head = path.join(dir, '.git/HEAD'), was = await fsp.readFile(head);
    writeFileSync(head, `${'1'.repeat(40)}\n`); // a commit that is not there is not the same as no commit
    expect(await code(files.changes(dir))).toBe('502 git-failed');
    writeFileSync(head, was);
    const other = path.join(dir, 'other');
    repo(other); put('other/x', 'x\n');
    await withGit(`case "$*" in *" config "*) printf 'fatal: bad \\033[31mconfig line\\n' >&2; exit 128;; esac`, async f => {
      await expect(f.changes(other)).rejects.toMatchObject({ status: 502, code: 'git-failed', message: expect.stringMatching(/bad  \[31mconfig line$/) });
      expect((await f.list(other)).git).toBeUndefined();
    });
    expect((await files.changes(other)).map(d => d.display)).toEqual(['x']); // at once: a failure is not remembered
    const path0 = process.env.PATH;
    process.env.PATH = path.join(tmp, 'no-such-folder');
    try { expect(await code(createFiles({ config: { home: process.env.HOME! }, media, log }).changes(dir))).toBe('502 no-git'); } finally { process.env.PATH = path0; }
  });

  it('when git takes too long, says so, and shows what is known', async () => {
    repo(); put('a.txt', 'one\n'); put('b.txt', 'one\n'); commit(); put('a.txt', 'two\n'); put('b.txt', 'two\n'); put('new.txt', 'n\n');
    const counts = '1\t1\ta.txt\x001\t1\tb.txt\0\0', patch = (f: string): string => `diff --git a/${f} b/${f}\nindex 1..2 100644\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-one\n+two\n`;
    const said = path.join(tmp, `said${n}`), stuck = `case "$*" in *" diff "*) cat ${said}; exec sleep 60;; esac`, all = counts + patch('a.txt') + patch('b.txt');
    const upTo = async (text: string): Promise<string> => { const from = all.slice(0, all.indexOf(text) + text.length); await fsp.writeFile(said, from); return from; };
    for (const early of ['', 'a.txt', '1\t1\tb.txt']) { // not every file was counted
      await upTo(early);
      const [got, ms] = await timed(withGit(stuck, f => code(f.changes(dir)), { diffMs: 600 }));
      expect([got, ms < 8000], early).toEqual(['504 timeout', true]);
    }
    for (const [last, lines] of [['diff --git a/a.t', []], ['-one\n+t', ['-one']], ['+two\ndiff --git a/b', ['-one', '+two']]] as const) { // in a file name, in a line, in the second file
      await upTo(last);
      const some = await withGit(stuck, f => f.changes(dir), { diffMs: 1200 });
      expect(some.map(d => [d.display, d.add, d.del, d.hunks.flatMap(h => h.lines), d.truncated]), last).toEqual([['a.txt', 1, 1, lines, true], ['b.txt', 1, 1, [], true], ['new.txt', 1, 0, ['+n'], undefined]]);
    }
  });

  it('when the new files cannot be listed, shows the rest', async () => {
    repo(); put('a.txt', 'one\n'); commit(); put('new.txt', 'n\n');
    const broken = `case "$*" in *ls-files*) echo "fatal: no" >&2; exit 128;; esac`;
    expect(await withGit(broken, f => code(f.changes(dir)))).toBe('502 git-failed');
    put('a.txt', 'two\n');
    expect((await withGit(broken, f => f.changes(dir))).map(d => d.display)).toEqual(['a.txt']);
  });

  it('leaves no filter of the person running when it gives up', async () => {
    const pid = path.join(tmp, `filter${n}.pid`), config = path.join(process.env.HOME!, '.gitconfig');
    repo(); put('a.txt', 'one\n'); commit(); put('.gitattributes', '*.txt filter=slow\n');
    writeFileSync(config, `[filter "slow"]\n\tclean = "sh -c 'echo $$ > ${pid}; exec sleep 60'"\n`);
    put('a.txt', 'changed\n');
    try {
      const f = createFiles({ config: { home: process.env.HOME! }, media, log, diffMs: 2500 });
      expect(await code(f.changes(dir))).toBe('504 timeout');
    } finally { await fsp.rm(config); }
    const id = Number(await fsp.readFile(pid, 'utf8'));
    expect(id).toBeGreaterThan(1);
    for (let i = 0; i < 100 && alive(id); i++) await new Promise(r => setTimeout(r, 20));
    expect(alive(id)).toBe(false);
  });

  it('before the first commit', async () => {
    repo(); put('a', 'x\n'); git(dir, 'add', 'a'); put('b', 'y\n');
    expect(view(await files.changes(dir))).toEqual({ a: [1, 0, 'new', '+x'], b: [1, 0, 'new', '+y'] });
  });

  it('a nested worktree or repository has its own changes', async () => {
    repo(); put('a', '1\n'); commit(); git(dir, 'worktree', 'add', '-q', '-b', 's3', '.claude/worktrees/w'); repo(path.join(dir, 'inner')); put('inner/f', 'x');
    put('.claude/worktrees/w/a', '2\n'); put('.claude/worktrees/w/sub/new', 'n\n'); put('a', '3\n');
    expect(view(await files.changes(dir))).toEqual({ a: [1, 1, '', '-1|+3'] });
    const w = path.join(dir, '.claude/worktrees/w');
    expect(view(await files.changes(w))).toEqual({ a: [1, 1, '', '-1|+2'], 'sub/new': [1, 0, 'new', '+n'] });
    expect(view(await files.changes(path.join(w, 'sub')))).toEqual({ [path.join(w, 'a')]: [1, 1, '', '-1|+2'], new: [1, 0, 'new', '+n'] });
    expect(Object.keys(view(await files.changes(path.join(dir, 'inner'))))).toEqual(['f']);
  });

  it('in the terms of the path it was asked with', async () => {
    const real = path.join(dir, 'real');
    repo(real); put('real/s/a', '1\n'); commit(real); put('real/s/a', '2\n');
    await fsp.symlink('real', path.join(dir, 'link'));
    expect((await files.changes(path.join(dir, 'link/s')))[0]).toMatchObject({ path: path.join(dir, 'link/s/a'), display: 'a' });
  });

  it('caps long files and long lines but counts all of them', async () => {
    repo(); put('a.txt', 'x\n'); commit();
    put('a.txt', `${Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')}\n`); put('min.js', `${'z'.repeat(100_000)}\n`); put('huge.txt', 'u\n'.repeat(400_000)); put('many.txt', 'm\n'.repeat(3000));
    const d = await files.changes(dir), by = (name: string) => d.find(x => x.display === name)!;
    expect(by('a.txt')).toMatchObject({ add: 5000, del: 1, truncated: true });
    expect(by('a.txt').hunks.flatMap(h => h.lines).length).toBe(DIFF_CAPS.fileLines);
    expect(by('min.js').hunks[0]!.lines[0]!.length).toBeLessThan(DIFF_CAPS.lineChars + 3);
    expect(by('huge.txt')).toMatchObject({ truncated: true, created: true });
    expect(by('many.txt')).toMatchObject({ add: 3000, truncated: true });
    expect(JSON.stringify(d).length).toBeLessThan(200_000);
  });

  it('a conflict shows the markers', async () => {
    repo(); put('f', 'base\n'); commit(); git(dir, 'checkout', '-qb', 'o'); put('f', 'o\n'); commit(); git(dir, 'checkout', '-q', 'main'); put('f', 'm\n'); commit();
    expect(() => git(dir, 'merge', 'o')).toThrow();
    const d = await files.changes(dir);
    expect(d).toHaveLength(1);
    expect(d[0]!.hunks[0]!.lines.join('|')).toContain('+<<<<<<< HEAD');
  });

  it('ignores the diff settings of the person and the repository', async () => {
    repo(); put('a', '1\n\n2\n'); commit(); put('a', '1\n\n3\n');
    for (const [k, v] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.diff', 'always'], ['color.ui', 'always'], ['diff.context', '0'], ['diff.suppressBlankEmpty', 'true'], ['diff.relative', 'true'], ['diff.wordRegex', '.'], ['diff.submodule', 'log']]) git(dir, 'config', k!, v!);
    expect(view(await files.changes(dir))).toEqual({ a: [1, 1, '', ' 1| |-2|+3'] });
  });
});

describe('ranges', () => {
  it('parse like a server should', () => {
    for (const [h, want] of [['bytes=0-99', { start: 0, end: 99 }], ['bytes=100-', { start: 100, end: 999 }], ['bytes=-10', { start: 990, end: 999 }], ['bytes=-5000', { start: 0, end: 999 }], ['bytes=990-2000', { start: 990, end: 999 }],
      ['bytes=1000-', 'none'], ['bytes=-0', 'none'], ['bytes=5-2', null], ['bytes=0-1,5-6', null], ['items=0-1', null], ['bytes=-', null], ['bytes=a-b', null], [undefined, null]] as const) expect(parseRange(h, 1000), String(h)).toEqual(want);
    expect(parseRange('bytes=0-', 0)).toBe('none');
  });
});

describe('routes', () => {
  const CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";
  let base: string;
  beforeAll(async () => {
    const router = createRouter(log);
    register(router, { files, media } as unknown as Services);
    const server = http.createServer((req, res) => { const url = new URL(req.url!, 'http://h'); securityHeaders(res, 'api'); void router.dispatch(req, res, url, url.pathname.slice(1)); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
  });
  const q = (route: string, o: Record<string, string>): string => `${base}/fs/${route}?${new URLSearchParams(o)}`;
  const raw = (p: string, init?: RequestInit): Promise<Response> => fetch(q('raw', { path: p }), init);

  it('thumb gives up when the browser leaves', async () => {
    const signals: AbortSignal[] = [], router = createRouter(log);
    const waits = { thumbPath: (_p: string, _w: number, s: AbortSignal) => { signals.push(s); return new Promise(r => s?.addEventListener('abort', () => r(null))); } };
    register(router, { files, media: waits } as unknown as Services);
    const server = http.createServer((req, res) => { const url = new URL(req.url!, 'http://h'); void router.dispatch(req, res, url, url.pathname.slice(1)); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
    const ac = new AbortController(), asked = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/fs/thumb?path=/a.png`, { signal: ac.signal }).catch(() => null);
    while (!signals.length) await new Promise(r => setTimeout(r, 5));
    expect(signals[0]?.aborted).toBe(false);
    ac.abort();
    await asked;
    for (let i = 0; i < 200 && !signals[0]!.aborted; i++) await new Promise(r => setTimeout(r, 10));
    expect(signals[0]!.aborted).toBe(true);
  });

  it('list, read, find and thumb over http', async () => {
    put('a b.txt', 'hi'); put('p.png', png);
    expect((await (await fetch(q('list', { path: dir }))).json()).entries).toHaveLength(2);
    expect(await (await fetch(q('read', { path: path.join(dir, 'a b.txt') }))).json()).toMatchObject({ kind: 'text', text: 'hi' });
    expect(await (await fetch(q('find', { root: dir, q: 'ab' }))).json()).toEqual([{ path: path.join(dir, 'a b.txt'), display: 'a b.txt' }]);
    const t = await fetch(q('thumb', { path: path.join(dir, 'p.png'), w: '20' }));
    expect([t.status, t.headers.get('content-type'), t.headers.get('content-security-policy'), t.headers.get('cache-control')]).toEqual([200, 'image/webp', CSP, 'private, no-cache']);
    expect((await fetch(q('thumb', { path: path.join(dir, 'a b.txt') }))).status).toBe(404);
  });

  it('refuse relative, NUL and missing paths on every route', async () => {
    for (const route of ['list', 'read', 'raw', 'thumb']) for (const p of ['', 'etc/passwd', '../../etc/passwd', '/etc/passwd\0', '~/x']) expect((await fetch(q(route, { path: p }))).status, `${route} ${p}`).toBe(400);
    for (const route of ['list', 'read', 'raw', 'thumb']) expect((await fetch(`${base}/fs/${route}`)).status).toBe(400);
    expect((await fetch(`${base}/fs/raw?path=%2e%2e%2f%2e%2e%2fetc%2fpasswd`)).status).toBe(400);
    expect((await fetch(`${base}/fs/raw?path=/etc/%00passwd`)).status).toBe(400);
    expect((await raw(path.join(dir, 'none'))).status).toBe(404);
    expect((await raw(dir)).status).toBe(400);
    const body = await (await raw('/etc/../etc/hosts')).text();
    expect(body).toBe(await fsp.readFile('/etc/hosts', 'utf8'));
  });

  it('raw never lets a file act as a page, a script or a style', async () => {
    const cases: [string, string | Buffer, string][] = [
      ['x.html', '<script>alert(1)</script>', 'text/html; charset=utf-8'], ['x.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>', 'image/svg+xml'], ['x.js', 'alert(1)', 'text/plain; charset=utf-8'],
      ['x.mjs', 'alert(1)', 'text/plain; charset=utf-8'], ['x.css', 'a{}', 'text/plain; charset=utf-8'], ['x.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"/>', 'text/plain; charset=utf-8'], ['x.xml', '<a/>', 'text/plain; charset=utf-8'],
      ['x.json', '{}', 'text/plain; charset=utf-8'], ['x.wasm', Buffer.from('\0asm\x01\0\0\0', 'latin1'), 'application/octet-stream'], ['x.png', '<html>', 'text/plain; charset=utf-8'], ['x', png, 'image/png'], ['x.pdf', '%PDF-1.7 <html>', 'application/pdf'],
      ['x.txt', Buffer.from('caf\xe9', 'latin1'), 'text/plain; charset=windows-1252'],
    ];
    for (const [name, data, type] of cases) {
      const r = await raw(put(name, data));
      expect(r.headers.get('content-type'), name).toBe(type);
      expect(r.headers.get('content-security-policy')).toBe(CSP);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(Buffer.from(await r.arrayBuffer()).equals(Buffer.from(data))).toBe(true);
    }
  });

  it('raw supports ranges, conditions and HEAD', async () => {
    const p = put('data.bin', Buffer.from(Array.from({ length: 1000 }, (_, i) => i & 255)));
    const full = await raw(p), etag = full.headers.get('etag')!;
    expect([full.status, full.headers.get('accept-ranges'), full.headers.get('content-length')]).toEqual([200, 'bytes', '1000']);
    const part = await raw(p, { headers: { range: 'bytes=10-19' } });
    expect([part.status, part.headers.get('content-range'), part.headers.get('content-length')]).toEqual([206, 'bytes 10-19/1000', '10']);
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect((await (await raw(p, { headers: { range: 'bytes=-3' } })).arrayBuffer()).byteLength).toBe(3);
    const none = await raw(p, { headers: { range: 'bytes=5000-' } });
    expect([none.status, none.headers.get('content-range'), await none.text()]).toEqual([416, 'bytes */1000', '']);
    expect((await raw(p, { headers: { range: 'bytes=0-1', 'if-range': etag } })).status).toBe(206);
    expect((await raw(p, { headers: { range: 'bytes=0-1', 'if-range': '"old"' } })).status).toBe(200);
    expect((await raw(p, { headers: { 'if-none-match': etag } })).status).toBe(304);
    const head = await raw(p, { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, '1000', '']);
    writeFileSync(p, 'changed');
    expect((await raw(p, { headers: { 'if-none-match': etag } })).status).toBe(200);
    const empty = await raw(put('empty', ''));
    expect([empty.status, empty.headers.get('content-length'), await empty.text()]).toEqual([200, '0', '']);
  });

  it('raw gives a video a piece at a time, under its own type', async () => {
    const data = Buffer.concat([Buffer.from('\0\0\0\x20ftypisom', 'latin1'), Buffer.alloc(5000, 7)]);
    for (const [name, type] of [['a.mp4', 'video/mp4'], ['b.MOV', 'video/quicktime'], ['c.webm', 'video/webm'], ['d.mkv', 'video/x-matroska']] as const) {
      const p = put(name, data), r = await raw(p, { headers: { range: 'bytes=0-' } });
      expect([r.status, r.headers.get('content-type'), r.headers.get('content-range'), r.headers.get('content-disposition')?.split(';')[0]], name).toEqual([206, type, `bytes 0-${data.length - 1}/${data.length}`, 'inline']);
      expect(Buffer.from(await r.arrayBuffer()).equals(data)).toBe(true);
      expect((await fetch(q('raw', { path: p, download: '1' }), { method: 'HEAD' })).headers.get('content-disposition')?.split(';')[0]).toBe('attachment');
    }
  });

  it('raw reads from the middle of a 200 MB sparse file at once', async () => {
    const p = put('sparse');
    await fsp.truncate(p, 200 << 20);
    const [r, ms] = await timed(raw(p, { headers: { range: `bytes=${(200 << 20) - 5}-` } }));
    expect([r.status, (await r.arrayBuffer()).byteLength]).toEqual([206, 5]);
    expect(ms).toBeLessThan(2500);
    const stream = await raw(p), reader = stream.body!.getReader();
    expect((await reader.read()).value!.length).toBeGreaterThan(0);
    await reader.cancel(); // a reader that leaves is fine
    expect((await raw(p, { method: 'HEAD' })).status).toBe(200);
  });

  it('raw cuts the connection when the file gets shorter underneath', async () => {
    const p = put('shrink');
    await fsp.truncate(p, 300 << 20);
    const reader = (await raw(p)).body!.getReader();
    await reader.read();
    await fsp.truncate(p, 1000);
    await expect((async () => { while (!(await reader.read()).done); })()).rejects.toThrow();
  });

  it('raw answers when the disk does not', async () => {
    const p = put('stuck.bin', Buffer.alloc(600 << 10)), probe = await fsp.open(p), proto = Object.getPrototypeOf(probe) as Record<symbol | string, (...a: unknown[]) => unknown>;
    await probe.close();
    const own = (name: string): symbol => Object.getOwnPropertySymbols(proto).find(x => x.description === name)!;
    const realRead = proto.read!, ref = own('kRef'), unref = own('kUnref'), held: Record<symbol, () => void>[] = [], later = setTimeout;
    expect([typeof proto[ref], typeof proto[unref]]).toEqual(['function', 'function']);
    let reads = 0, good = 0;
    // As on a dead network mount: the read stays in the kernel, and a close waits for the read.
    proto.read = function (this: Record<symbol, () => void>, ...a: unknown[]) {
      if (++reads <= good) return realRead.apply(this, a);
      this[ref]!();
      held.push(this);
      return new Promise(() => {});
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ask = (): Promise<string> => new Promise(resolve => {
      later(() => resolve('no answer'), 6000).unref();
      http.get(q('raw', { path: p }), res => {
        let text = '', size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size < 1000) text += c.toString(); }).on('end', () => resolve(`${res.statusCode} ${text}`)).on('error', () => resolve(`${res.statusCode} cut after ${size}`));
      }).on('error', e => resolve(e.message));
    });
    const stuck = async (): Promise<void> => { while (reads <= good) await new Promise(r => setImmediate(r)); };
    try {
      const head = ask();
      await stuck();
      await vi.advanceTimersByTimeAsync(8100);
      expect(await head).toMatch(/^504 .*Reading the file took too long/);
      reads = 0; good = 2; // the head and the first part
      const body = ask();
      await stuck();
      await vi.advanceTimersByTimeAsync(30_100);
      expect(await body).toBe(`200 cut after ${256 << 10}`);
    } finally {
      vi.useRealTimers();
      proto.read = realRead;
      for (const fh of held) fh[unref]!();
    }
  });

  it('raw refuses special files at once', async () => {
    const fifo = mkfifo(path.join(dir, 'p'));
    for (const p of [fifo, '/dev/zero', '/dev/random']) {
      const [r, ms] = await timed(raw(p));
      expect([r.status, (await r.json()).error]).toEqual([415, 'special-file']);
      expect(ms).toBeLessThan(2500);
    }
  });

  it('raw keeps any file name inside its header', async () => {
    for (const name of NASTY) {
      const r = await raw(put(name, 'x'));
      expect(r.status, name).toBe(200);
      expect(decodeURIComponent(/filename\*=UTF-8''(.*)$/.exec(r.headers.get('content-disposition')!)![1]!)).toBe(name);
      expect(r.headers.get('set-cookie')).toBeNull();
    }
    expect((await fetch(q('raw', { path: put('d.txt', 'x'), download: '1' }))).headers.get('content-disposition')).toMatch(/^attachment/);
  });
});
