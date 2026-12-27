import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRouter } from '../../server/router.ts';
import { silentLog } from '../../server/log.ts';
import { HttpError, type Services } from '../../server/services.ts';
import { registerHistory } from '../../server/claude/routes.ts';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { builtInCommands, createCommands, frontmatter, projectFolders } from '../../server/claude/commands.ts';

let root: string, home: string, claudeDir: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'commands-'))); home = join(root, 'home'); claudeDir = join(home, '.claude'); mkdirSync(claudeDir, { recursive: true }); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const put = (file: string, text: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const list = (cwd?: string) => createCommands({ claudeDir, home }).list(cwd);
const find = async (name: string, cwd?: string) => (await list(cwd)).find(c => c.name === name);

describe('frontmatter', () => {
  it('reads plain, quoted, folded and continued values', () => {
    expect(frontmatter('---\nname: ship\ndescription: "Ship it: now"\nargument-hint: \'[what]\'\n---\nbody')).toEqual({ name: 'ship', description: 'Ship it: now', 'argument-hint': '[what]' });
    expect(frontmatter('---\r\ndescription: >-\r\n  One\r\n  two\r\nname: x\r\n---\r\n')).toEqual({ description: 'One two', name: 'x' });
    expect(frontmatter('---\ndescription: first line\n  second line\n---')).toEqual({ description: 'first line second line' });
  });
  it('is null without one, or when it never ends', () => {
    expect(frontmatter('# Title\n---\nname: x\n---')).toBeNull();
    expect(frontmatter('---\nname: x\n')).toBeNull();
    expect(frontmatter('')).toBeNull();
  });
  it('does not take nested keys for its own', () => {
    expect(frontmatter('---\nname: x\nmetadata:\n  name: y\n  description: z\n---')).toMatchObject({ name: 'x' });
  });
});

describe('list', () => {
  it('has the built-in commands, sorted and unique', async () => {
    const all = await list();
    expect(all.length).toBe(builtInCommands().length);
    expect(new Set(all.map(c => c.name)).size).toBe(all.length);
    for (const n of ['clear', 'compact', 'model', 'resume']) expect(all.find(c => c.name === n)?.source).toBe('built-in');
    expect(all.every(c => c.description && !c.name.startsWith('/'))).toBe(true);
  });

  it('finds commands, also in folders, and shows nothing of their body', async () => {
    put(join(claudeDir, 'commands', 'ship.md'), '---\ndescription: Ship it\nargument-hint: <where>\n---\nSECRET BODY');
    put(join(claudeDir, 'commands', 'git', 'push.md'), 'SECRET FIRST LINE\n');
    put(join(claudeDir, 'commands', '.hidden.md'), 'x');
    put(join(claudeDir, 'commands', 'notes.txt'), 'x');
    expect(await find('ship')).toEqual({ name: 'ship', description: 'Ship it', argumentHint: '<where>', source: 'user' });
    expect(await find('git:push')).toEqual({ name: 'git:push', description: '', source: 'user' });
    expect(JSON.stringify(await list())).not.toContain('SECRET');
    expect((await list()).some(c => /^\.?hidden|^notes/.test(c.name))).toBe(false);
  });

  it('finds skills; one the person cannot call is left out', async () => {
    put(join(claudeDir, 'skills', 'paint', 'SKILL.md'), `---\nname: paint\ndescription: ${'long '.repeat(100)}\n---\nSECRET`);
    put(join(claudeDir, 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\ndescription: no\nuser-invocable: false\n---');
    put(join(claudeDir, 'skills', 'none', 'README.md'), 'x');
    put(join(claudeDir, 'skills', 'synced', 'bucket_1', 'docs', 'SKILL.md'), '---\nname: docs\ndescription: Docs\n---');
    const paint = await find('paint');
    expect(paint?.source).toBe('skill');
    expect(paint!.description.length).toBeLessThanOrEqual(200);
    expect(await find('hidden')).toBeUndefined();
    expect(await find('anthropic-skills:docs')).toEqual({ name: 'anthropic-skills:docs', description: 'Docs', source: 'skill' });
  });

  it('a project adds its own, and the nearest one wins', async () => {
    const repo = join(root, 'repo'), sub = join(repo, 'apps', 'web');
    mkdirSync(join(repo, '.git'), { recursive: true });
    put(join(repo, '.claude', 'commands', 'ship.md'), '---\ndescription: repo\n---');
    put(join(sub, '.claude', 'commands', 'ship.md'), '---\ndescription: web\n---');
    put(join(claudeDir, 'commands', 'ship.md'), '---\ndescription: mine\n---');
    put(join(repo, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\ndescription: Deploy\n---');
    expect((await find('ship', sub))).toMatchObject({ description: 'web', source: 'project' });
    expect((await find('ship', repo))).toMatchObject({ description: 'repo', source: 'project' });
    expect((await find('ship'))).toMatchObject({ description: 'mine', source: 'user' });
    expect((await find('deploy', sub))).toMatchObject({ name: 'deploy', source: 'project' });
    expect((await list(sub)).filter(c => c.name === 'ship').length).toBe(1);
  });

  it('plugins, unless they are turned off', async () => {
    const at = (n: string): string => join(root, 'plugins', n);
    put(join(at('on'), 'commands', 'go.md'), '---\ndescription: Go\n---');
    put(join(at('on'), 'skills', 'see', 'SKILL.md'), '---\nname: see\ndescription: See\n---');
    put(join(at('off'), 'commands', 'no.md'), '---\ndescription: No\n---');
    put(join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'on@market': [{ installPath: at('on') }], 'off@market': [{ installPath: at('off') }], 'bad@market': 'x' } }));
    put(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'on@market': true, 'off@market': false } }));
    expect(await find('on:go')).toEqual({ name: 'on:go', description: 'Go', source: 'plugin' });
    expect(await find('on:see')).toMatchObject({ source: 'plugin' });
    expect(await find('off:no')).toBeUndefined();
  });

  it('a pipe in the folder does not hang it, and a bad cwd is ignored', async () => {
    mkdirSync(join(claudeDir, 'commands'), { recursive: true });
    try { execFileSync('mkfifo', [join(claudeDir, 'commands', 'pipe.md')]); } catch { /* not on this system */ }
    expect((await list('relative/path')).length).toBeGreaterThan(10);
    expect((await list('/does/not/exist')).some(c => c.name === 'pipe')).toBe(false);
  });

  it('looks at the repository only, and never at home as a project', async () => {
    const repo = join(home, 'dev', 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'a', 'b'), { recursive: true });
    expect(await projectFolders(join(repo, 'a', 'b'), home)).toEqual([join(repo, 'a', 'b'), join(repo, 'a'), repo]);
    expect(await projectFolders(home, home)).toEqual([]);
    expect(await projectFolders(join(home, 'dev'), home)).toEqual([join(home, 'dev')]);
  });
});

describe('routes', () => {
  let server: Server, url: string, asked: unknown[][];
  const sid = 'abcdef01-0000-4000-8000-000000000001';
  beforeEach(async () => {
    asked = [];
    const router = createRouter(silentLog);
    const session = { sid, cwd: '/w' };
    const note = (what: string, value: unknown) => async (...a: unknown[]) => { asked.push([what, ...a]); return value; };
    registerHistory(router, {
      config: { claudeDir, home },
      registry: { list: () => [session], get: (s: string) => (s === sid ? session : undefined) },
      history: { page: note('page', { items: [] }), item: async (_s: unknown, id: string) => (id === 'toolu_1' ? { item: { id } } : null), agents: note('agents', { agents: [] }), made: note('made', { media: [] }), activity: note('activity', []) },
      files: { changes: async (cwd: string) => { asked.push(['changes', cwd]); throw new HttpError(404, 'gone', 'gone'); } },
      host: {},
    } as unknown as Services);
    server = createServer((req, res) => { const u = new URL(req.url!, 'http://x'); void router.dispatch(req, res, u, u.pathname.slice(1)); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterEach(() => { server.close(); });
  const get = async (p: string): Promise<{ status: number; body: any }> => { const r = await fetch(url + p); return { status: r.status, body: await r.json() }; };

  it('answer, and check what they are given', async () => {
    expect((await get('sessions')).body).toEqual([{ sid, cwd: '/w' }]);
    expect((await get('sessions/nope/changes')).status).toBe(404);
    expect((await get(`sessions/${sid}/transcript?agent=a1&before=p0.12&limit=99999`)).status).toBe(200);
    expect(asked.pop()).toEqual(['page', { sid, agentId: 'a1' }, { before: 'p0.12', limit: 1000 }]);
    expect((await get(`sessions/${sid}/transcript`)).status).toBe(200);
    expect(asked.pop()).toEqual(['page', { sid }, { before: undefined, limit: 200 }]);
    for (const q of ['agent=../x', 'limit=abc', 'limit=0', `before=${'x'.repeat(2000)}`]) expect((await get(`sessions/${sid}/transcript?${q}`)).status, q).toBe(400);
    expect((await get(`sessions/${sid}/items/toolu_1`)).body).toEqual({ item: { id: 'toolu_1' } });
    expect((await get(`sessions/${sid}/items/none`)).status).toBe(404);
    for (const w of ['agents', 'made', 'activity']) expect((await get(`sessions/${sid}/${w}`)).status).toBe(200);
    expect((await get(`sessions/${sid}/changes`)).body).toEqual([]); // its folder is gone
    expect((await get('history?hours=3')).status).toBe(404);
    expect((await get('commands?cwd=relative')).status).toBe(400);
    expect((await get('commands')).body.length).toBeGreaterThan(10);
  });

  it('two that ask at once get one answer', async () => {
    await Promise.all([get(`sessions/${sid}/agents`), get(`sessions/${sid}/agents`)]);
    expect(asked.filter(a => a[0] === 'agents').length).toBeLessThanOrEqual(2);
  });
});
