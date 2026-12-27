import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelRef, SessionSummary } from '../../shared/types.ts';
import type { Config, Ctx, Handler, Log, RegistryService, Router, Services } from '../../server/services.ts';
import { createSpawn, models, parseTrust, readSpawnRequest, registerSpawn, shortIdFrom, spawnArgs, withEnv } from '../../server/claude/spawn.ts';
import type { Run, RunResult, SpawnServiceOptions } from '../../server/claude/spawn.ts';

const log: Log = { info() {}, warn() {}, error() {} };
const SID = 'b0a7c0de-1111-4222-8333-444455556666';
const NO_PROFILE = { profile: () => undefined, check: async () => 'none', flagsOf: () => undefined };
const STARTED = 'backgrounded · b0a7c0de · my name\n  claude agents             list sessions\n  claude attach b0a7c0de    open in this terminal\n  claude logs b0a7c0de      show recent output\n';

let root = '', home = '', claudeDir = '', repo = '', plain = '';
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'deck spawn ')));
  home = join(root, 'home'); claudeDir = join(home, '.claude'); repo = join(home, 'dev', 'repo'); plain = join(home, 'notes');
  for (const d of [claudeDir, join(repo, '.git'), join(repo, 'packages', 'a'), join(repo, 'vendor', 'nested', '.git'), plain]) mkdirSync(d, { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const summary = (o: Partial<SessionSummary> = {}): SessionSummary => ({
  sid: SID, shortId: 'b0a7c0de', host: 'h', kind: 'background', name: 'n', cwd: repo, cwdDisplay: '~/dev/repo', state: 'idle', line: '', startedAt: 0, updatedAt: 100,
  agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, ...o,
});
function setup(o: { quick?: SpawnServiceOptions['quick']; ask?: SpawnServiceOptions['ask']; sessions?: SessionSummary[]; reply?: Partial<RunResult> | ((args: string[]) => Partial<RunResult>); onRefresh?: (list: SessionSummary[]) => void; router?: SpawnServiceOptions['router']; local?: SpawnServiceOptions['local']; defaults?: SpawnServiceOptions['defaults']; copied?: SpawnServiceOptions['copied'] } = {}) {
  const list = o.sessions ?? [summary()];
  let refreshed = 0;
  const registry = { list: () => list, get: (sid: string) => list.find(s => s.sid === sid), refresh: async () => { refreshed++; o.onRefresh?.(list); } } as unknown as RegistryService;
  const calls: { args: string[]; cwd: string }[] = [], envs: unknown[] = [];
  const run: Run = async (args, x) => { calls.push({ args, cwd: x.cwd }); if (x.env) envs.push(x.env); return { code: 0, stdout: STARTED, stderr: '', ...(typeof o.reply === 'function' ? o.reply(args) : o.reply) }; };
  const config = { home, claudeDir, claudeBin: 'claude' } as unknown as Config;
  return { spawn: createSpawn(config, log, registry, { run, ask: o.ask ?? (async () => null), resolveMs: 1, resolveTries: 3, local: o.local, ...(o.router ? { router: o.router } : {}), defaults: o.defaults, copied: o.copied, quick: o.quick }), calls, envs, refreshed: () => refreshed, config, registry };
}

describe('asked on the front page', () => {
  const ask = (o: Parameters<typeof setup>[0], r: object = {}) => { const s = setup(o); return s.spawn.spawn({ cwd: '~/dev', prompt: 'Is it high tide?', trust: true, quick: 'Is it high tide?', ...r }).then(result => ({ ...s, result })); };
  it('is marked as such, with the model, the effort and the mode from Settings', async () => {
    const told: string[][] = [], { result, calls } = await ask({ quick: (...a) => { told.push(a); return true; }, defaults: () => ({ model: 'opus', effort: 'high', permissionMode: 'auto' }) as never });
    expect(result).toEqual({ ok: true, shortId: 'b0a7c0de', sid: SID, quick: true }); expect(told).toEqual([[SID, 'Is it high tide?']]);
    expect(calls[0]!.cwd).toBe(join(home, 'dev')); expect(calls[0]!.args).toEqual(expect.arrayContaining(['--model', 'opus', '--effort', 'high', '--permission-mode', 'auto']));
  });
  it('is a session like any other when the mark could not be kept', async () => { expect((await ask({ quick: () => false })).result).toEqual({ ok: true, shortId: 'b0a7c0de', sid: SID }); });
  it('begins in the home folder where there is no ~/dev', async () => { expect((await ask({ quick: () => true }, { cwd: '~/no-such' })).calls[0]!.cwd).toBe(home); });
  it('is asked with words', () => { expect(readSpawnRequest({ cwd: '/x', prompt: 'p', quick: 'p' })).toMatchObject({ quick: 'p' }); for (const quick of ['', 1, true, null]) expect(readSpawnRequest({ cwd: '/x', prompt: 'p', quick })).not.toHaveProperty('quick'); });
});

describe('arguments', () => {
  const args = (o: Partial<Parameters<typeof spawnArgs>[0]>): string[] => spawnArgs({ cwd: '/x', prompt: 'hi', ...o }) as string[];

  it('puts everything in its place and the prompt last, after --', () => {
    expect(args({ model: 'haiku', effort: 'high', permissionMode: 'plan', agent: 'reviewer', name: 'my name', worktree: true }))
      .toEqual(['--bg', '--worktree', '--model', 'haiku', '--effort', 'high', '--permission-mode', 'plan', '--agent', 'reviewer', '--name', 'my name', '--', 'hi']);
    expect(args({})).toEqual(['--bg', '--', 'hi']);
    expect(args({ prompt: ' \n' })).toEqual(['--bg']);
  });

  it.each(['--dangerously-skip-permissions', '-p', '--', '$(touch x)', '`id`; rm -rf ~', "it's \"quoted\" $HOME", 'line one\nline two\ttab'])('prompt %j is one element and no option', prompt => {
    const a = args({ prompt, worktree: true });
    expect(a.at(-1)).toBe(prompt);
    expect(a.at(-2)).toBe('--');
    expect(a.filter(x => x === prompt).length).toBe(prompt === '--' ? 2 : 1);
  });

  it('removes control characters a program argument or a terminal cannot have', () => {
    expect(args({ prompt: 'a\u0000b\x1b[31mc\r\nd' }).at(-1)).toBe('ab[31mc\nd');
    expect(args({ name: '--bg\u0007 my\nname' })).toEqual(['--bg', '--name', 'bg  my name', '--', 'hi']);
    expect(args({ name: ' -- ' })).toEqual(['--bg', '--', 'hi']);
  });

  it('refuses values that could be flags, and prompts an argument cannot hold', () => {
    expect(args({ ultracode: true, name: 'x' })).toEqual(['--bg', '--settings', '{"ultracode":true}', '--name', 'x', '--', 'hi']); expect(args({ ultracode: false })).toEqual(['--bg', '--', 'hi']);
    for (const o of [{ model: '--help' }, { model: 'a b' }, { effort: '-x' }, { permissionMode: 'plan\n' }, { agent: '../x y' }, { model: '' + 'x'.repeat(200) }]) expect(typeof spawnArgs({ cwd: '/x', prompt: 'hi', ...o }), JSON.stringify(o)).toBe('string');
    expect(args({ model: 'claude-opus-5-5[1m]' })).toContain('claude-opus-5-5[1m]');
    expect(args({ model: 'us.anthropic.claude:0' })).toContain('us.anthropic.claude:0');
    expect(spawnArgs({ cwd: '/x', prompt: 'é'.repeat(60_000) })).toMatch(/too long/);
  });

  it('reads the short id', () => {
    expect(shortIdFrom(STARTED)).toBe('b0a7c0de');
    expect(shortIdFrom('\x1b[2mbackgrounded\x1b[22m · \x1b[1mb0a7c0de\x1b[22m · deadbeef\r\n')).toBe('b0a7c0de');
    expect(shortIdFrom('Started.\n  claude attach 0a1b2c3d    open in this terminal')).toBe('0a1b2c3d');
    expect(shortIdFrom('nothing here b0a7c0de')).toBeUndefined();
    expect(shortIdFrom('')).toBeUndefined();
  });

  it('validates the request', () => {
    expect(readSpawnRequest({ cwd: '/x', prompt: 'p', worktree: 'yes', name: 5, model: '' })).toEqual({ cwd: '/x', prompt: 'p', name: undefined, model: undefined, effort: undefined, permissionMode: undefined, agent: undefined });
    expect(readSpawnRequest({ cwd: '/x', worktree: true })).toMatchObject({ prompt: '', worktree: true });
    for (const bad of [null, 'x', {}, { cwd: 5 }]) expect(() => readSpawnRequest(bad)).toThrow();
  });
});

describe('a request', () => {
  it('keeps every choice the page can make', () => {
    const all = { cwd: '/x', prompt: 'p', name: 'n', model: 'opus', effort: 'high', permissionMode: 'plan', agent: 'a', worktree: true, ultracode: true, trust: true };
    expect(readSpawnRequest(all)).toEqual(all); expect(readSpawnRequest({ cwd: '/x', ultracode: 'true', worktree: 1 })).toEqual({ cwd: '/x', prompt: '', name: undefined, model: undefined, effort: undefined, permissionMode: undefined, agent: undefined });
  });
});

describe('spawn', () => {
  it('runs in the folder and resolves the session id', async () => {
    const s = setup();
    expect(await s.spawn.spawn({ cwd: '~/dev/repo/', prompt: 'hi', model: 'haiku' })).toEqual({ ok: true, shortId: 'b0a7c0de', sid: SID });
    expect(s.calls).toEqual([{ args: ['--bg', '--model', 'haiku', '--', 'hi'], cwd: repo }]);
  });

  it('finds the session id in its job file when the list is slow', async () => {
    const s = setup({ sessions: [] });
    mkdirSync(join(claudeDir, 'jobs', 'b0a7c0de'), { recursive: true });
    writeFileSync(join(claudeDir, 'jobs', 'b0a7c0de', 'state.json'), JSON.stringify({ sessionId: SID }));
    expect(await s.spawn.spawn({ cwd: repo, prompt: 'hi' })).toEqual({ ok: true, shortId: 'b0a7c0de', sid: SID });
    rmSync(join(claudeDir, 'jobs'), { recursive: true });
    expect(await s.spawn.spawn({ cwd: repo, prompt: 'hi' })).toEqual({ ok: true, shortId: 'b0a7c0de' });
  });

  it.each(['/does/not/exist', 'relative/path', '', '/etc/hosts', '/tmp\u0000x'])('folder %j is refused before anything runs', async cwd => {
    const s = setup();
    expect(await s.spawn.spawn({ cwd, prompt: 'hi' })).toMatchObject({ ok: false, error: 'bad-cwd' });
    expect(s.calls).toEqual([]);
  });

  it('an untrusted folder is reported as that', async () => {
    const message = 'Workspace not trusted. Run `claude` in /x once and accept the trust prompt, then retry.';
    const s = setup({ reply: { code: 1, stdout: '', stderr: `\x1b[31m${message}\x1b[39m\n` } });
    expect(await s.spawn.spawn({ cwd: repo, prompt: 'hi' })).toEqual({ ok: false, error: 'untrusted', message });
  });

  it('so is one Claude asks about before it continues a session there', async () => {
    const message = 'Workspace not trusted. The home directory is trusted one session at a time — start this from an interactive terminal there, or from a project directory.';
    const s = setup({ sessions: [summary({ kind: 'interactive', attachable: false })], reply: { code: 1, stdout: '', stderr: `${message}\n` } });
    expect(await s.spawn.act(SID, 'background')).toEqual({ ok: false, message, error: 'untrusted', folder: home });
    expect(await setup({ reply: { code: 1, stdout: '', stderr: `${message}\n` } }).spawn.act(SID, 'stop')).toEqual({ ok: false, message });
  });

  it('other failures keep what the program said', async () => {
    expect(await setup({ reply: { code: 1, stdout: '', stderr: 'error: unknown model\n' } }).spawn.spawn({ cwd: repo, prompt: 'hi' })).toEqual({ ok: false, error: 'failed', message: 'error: unknown model' });
    expect(await setup({ reply: { code: 0, stdout: 'odd output', stderr: '' } }).spawn.spawn({ cwd: repo, prompt: 'hi' })).toEqual({ ok: false, error: 'failed', message: 'odd output' });
    expect(await setup({ reply: { code: null, stdout: '', stderr: '', error: '`claude` was not found on this machine.' } }).spawn.spawn({ cwd: repo, prompt: 'hi' })).toMatchObject({ ok: false, message: '`claude` was not found on this machine.' });
    expect(await setup().spawn.spawn({ cwd: repo, prompt: 'hi', model: '--x' })).toMatchObject({ ok: false, error: 'failed' });
  });

  it('a real process gets the arguments as they are, no shell in between', async () => {
    const bin = join(root, 'fake claude'), out = join(root, 'args.json');
    writeFileSync(bin, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env) }));\nconsole.log('backgrounded · b0a7c0de · n');\n`);
    chmodSync(bin, 0o755);
    const s = setup();
    const spawn = createSpawn({ ...s.config, claudeBin: bin }, log, s.registry, { resolveMs: 1 });
    process.env.DECK_TOKEN = 'secret';
    const evil = "$(touch pwned) `id` ; echo 'x' --help";
    try { expect(await spawn.spawn({ cwd: repo, prompt: evil, name: '$HOME' })).toMatchObject({ ok: true, shortId: 'b0a7c0de' }); } finally { delete process.env.DECK_TOKEN; }
    const got = JSON.parse(readFileSync(out, 'utf8')) as { args: string[]; cwd: string; env: string[] };
    expect(got.args).toEqual(['--bg', '--name', '$HOME', '--', evil]);
    expect(got.cwd).toBe(repo);
    expect(got.env).not.toContain('DECK_TOKEN');
    expect(existsSync(join(repo, 'pwned'))).toBe(false);
    expect(await createSpawn({ ...s.config, claudeBin: join(root, 'missing') }, log, s.registry).spawn({ cwd: repo, prompt: 'x' })).toMatchObject({ ok: false, error: 'failed', message: expect.stringContaining('not found') as string });
  });
});

describe('a command that takes its time to end', () => {
  it('has answered when it has said which session it is', async () => {
    const bin = join(root, 'slow claude'); writeFileSync(bin, "#!/usr/bin/env node\nconsole.log('backgrounded · b0a7c0de · x');\nsetTimeout(() => {}, 20000);\n"); chmodSync(bin, 0o755);
    const s = setup(), t = Date.now(); expect(await createSpawn({ ...s.config, claudeBin: bin }, log, s.registry, { resolveMs: 1, resolveTries: 1 }).spawn({ cwd: repo, prompt: 'x' })).toMatchObject({ ok: true, shortId: 'b0a7c0de' });
    expect(Date.now() - t).toBeLessThan(10_000);
  }, 20_000);
});

describe('act', () => {
  it.each([['stop', ['stop', 'b0a7c0de']], ['respawn', ['respawn', 'b0a7c0de']], ['remove', ['rm', 'b0a7c0de']]] as const)('%s', async (action, args) => {
    const s = setup({ reply: { stdout: 'done' } });
    expect(await s.spawn.act(SID, action)).toEqual({ ok: true });
    expect(s.calls).toEqual([{ args, cwd: repo }]);
    expect(s.refreshed()).toBe(1);
  });

  it('restarts one that was started in the home folder from there, wherever it is by now', async () => {
    const no = 'Workspace not trusted. The home directory is trusted one session at a time — start this from an interactive terminal there, or from a project directory.', other = 'Workspace not trusted. Run `claude` in /x once and accept the trust prompt, then retry.';
    const go = async (o: { says?: string; cwd?: string; yes?: string; trust?: boolean }) => {
      const asked: string[] = [], s = setup({ sessions: [summary({ cwd: o.cwd ?? repo })], reply: { code: 1, stdout: '', stderr: o.says ?? no }, ask: async (_, x) => { asked.push(x.cwd); return x.cwd === o.yes ? { code: 0, stdout: 'restarted b0a7c0de', stderr: '' } : null; } });
      return [await s.spawn.act(SID, 'respawn', o.trust === false ? {} : { trust: true }), asked] as const;
    };
    expect(await go({ yes: home })).toEqual([{ ok: true }, [home]]); // elsewhere Claude does not ask
    expect(await go({})).toEqual([{ ok: false, error: 'untrusted', message: no, folder: home }, [home]]); // Claude asks more than that
    expect(await go({ cwd: home })).toEqual([{ ok: false, error: 'untrusted', message: no, folder: home }, [home]]);
    expect(await go({ trust: false, yes: home })).toEqual([{ ok: false, error: 'untrusted', message: no, folder: home }, []]);
    expect(await go({ says: other, yes: home })).toEqual([{ ok: false, error: 'untrusted', message: other, folder: repo }, [repo]]); // another folder is none of the home folder's business
  });

  it('and so it goes on after a move that was not made, or comes back from one; what Claude has kept of it is not said again', async () => {
    const no = 'Workspace not trusted. The home directory is trusted one session at a time — start this from an interactive terminal there, or from a project directory.', kept = `${no} Your message is saved and will be delivered when session b0a7c0de next starts.`;
    const go = (says: string) => { const asked: unknown[] = [], s = setup({ sessions: [summary({ attachable: false, state: 'stopped', startCwd: home })], reply: { code: 1, stdout: '', stderr: says }, ask: async (args, x) => { asked.push([args, x.cwd]); return { code: 0, stdout: STARTED, stderr: '' }; } }); return { s, asked }; };
    const a = go(no); expect(await a.s.spawn.act(SID, 'background', { trust: true })).toEqual({ ok: true }); expect([a.s.calls, a.asked]).toEqual([[{ args: ['--bg', '--resume', SID], cwd: repo }], [[['--bg', '--resume', SID], home]]]);
    const back = { cwd: repo, name: 'n', prompt: 'you were moved', flags: false }, said = ['--bg', '--resume', SID, '--', 'you were moved'];
    const b = go(kept); expect(await b.s.spawn.resume!(SID, { ...back, trust: true })).toMatchObject({ ok: true, shortId: 'b0a7c0de' }); expect([b.s.calls, b.asked]).toEqual([[{ args: said, cwd: repo }], [[said.slice(0, 3), home]]]);
    const c = go(no); expect(await c.s.spawn.resume!(SID, { ...back, trust: true })).toMatchObject({ ok: true }); expect(c.asked).toEqual([[said, home]]); // it was not kept
    const d = go(kept); expect(await d.s.spawn.resume!(SID, { ...back, trust: false })).toMatchObject({ ok: false, error: 'untrusted' }); expect(d.asked).toEqual([]);
    const e = go('Workspace not trusted. Run `claude` in /x once and accept the trust prompt, then retry.'); await e.s.spawn.resume!(SID, { ...back, trust: true }); expect(e.asked).toEqual([[said, repo]]); // any other is asked about where it is
  });

  it('background resumes under the session id, in its folder', async () => {
    const s = setup({ sessions: [summary({ kind: 'interactive', shortId: undefined, attachable: false })] });
    expect(await s.spawn.act(SID, 'background')).toEqual({ ok: true });
    expect(s.calls).toEqual([{ args: ['--bg', '--resume', SID], cwd: repo }]);
    const woke = setup({ sessions: [summary({ attachable: false, state: 'stopped' })], reply: { stdout: 'note: woke session b0a7c0de with its saved options\n' } });
    expect(await woke.spawn.act(SID, 'background')).toEqual({ ok: true });
    const copy = setup({ sessions: [summary({ kind: 'interactive', attachable: false })], reply: { stdout: `The session is running, so a copy was started.\n${STARTED}` } });
    expect(await copy.spawn.act(SID, 'background')).toEqual({ ok: true, message: 'The session is running, so a copy was started.' });
  });

  it('background asks the list again: of a session that was woken meanwhile it would start a copy', async () => {
    const s = setup({ sessions: [summary({ attachable: false, state: 'stopped' })], onRefresh: list => { list[0] = summary({ pid: process.pid }); } });
    expect(await s.spawn.act(SID, 'background')).toEqual({ ok: false, message: 'This session already runs in the background.' });
    expect(s.calls).toEqual([]);
    const gone = setup({ sessions: [summary({ attachable: false })], onRefresh: list => { list.length = 0; } });
    expect((await gone.spawn.act(SID, 'background')).ok).toBe(false);
    expect(gone.calls).toEqual([]);
  });

  it('refuses what makes no sense, without running anything', async () => {
    const s = setup({ sessions: [summary(), summary({ sid: 'a1a1a1a1-1111-4222-8333-444455556666', kind: 'interactive', shortId: undefined, attachable: false, cwd: '/gone', cwdDisplay: '/gone' }), summary({ sid: 'b1', shortId: '--all', attachable: false })] });
    expect((await s.spawn.act('unknown', 'stop')).ok).toBe(false);
    expect((await s.spawn.act(SID, 'background')).ok).toBe(false);
    expect((await s.spawn.act('a1a1a1a1-1111-4222-8333-444455556666', 'stop')).ok).toBe(false);
    expect((await s.spawn.act('a1a1a1a1-1111-4222-8333-444455556666', 'background')).message).toContain('/gone');
    expect((await s.spawn.act('b1', 'respawn')).ok).toBe(false);
    expect((await s.spawn.act('b1', 'background')).ok).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it('passes on why it failed, and does one thing at a time', async () => {
    const s = setup({ reply: { code: 1, stdout: '', stderr: 'has unpushed commits\n' } });
    expect(await s.spawn.act(SID, 'remove')).toEqual({ ok: false, message: 'has unpushed commits' });
    const t = setup({ reply: { stdout: 'ok' } });
    const [a, b] = await Promise.all([t.spawn.act(SID, 'stop'), t.spawn.act(SID, 'remove')]);
    expect([a.ok, b.ok]).toEqual([true, false]);
    expect(t.calls).toHaveLength(1);
    expect((await t.spawn.act(SID, 'remove')).ok).toBe(true);
  });
});

describe('options', () => {
  it('recent folders from the list and from transcripts, newest first, worktrees under their repository', async () => {
    const projects = join(claudeDir, 'projects');
    const put = (slug: string, file: string, lines: unknown[], t: number): void => {
      mkdirSync(join(projects, slug), { recursive: true });
      const f = join(projects, slug, file);
      writeFileSync(f, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
      utimesSync(f, t, t);
    };
    put('-notes', 'a.jsonl', [{ type: 'summary' }, { cwd: plain, type: 'user' }], 2000);
    put('-notes', 'old.jsonl', [{ cwd: '/nowhere' }], 10);
    put('-moved', 'b.jsonl', [{ cwd: '/gone', pad: 'x'.repeat(200_000) }, { cwd: join(repo, 'packages', 'a') }, '{"cwd":"/cut'], 3000);
    put('-scratch', 'c.jsonl', [{ cwd: '/private/tmp/x' }], 4000);
    put('-gone', 'd.jsonl', [{ cwd: '/does/not/exist' }], 4000);
    put('-junk', 'e.jsonl', ['not json', '{"cwd":5}'], 4000);
    mkdirSync(join(projects, '-empty'), { recursive: true });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      oauthAccount: { accessToken: 'secret', projects: { [plain]: { hasTrustDialogAccepted: true } } }, projects: { [repo]: { hasTrustDialogAccepted: true, history: ['x"}{'] }, '/other': { hasTrustDialogAccepted: false } }, last: 1,
    }));
    const s = setup({ sessions: [summary({ cwd: join(repo, '.claude', 'worktrees', 'wt'), updatedAt: 1000 }), summary({ cwd: '/', updatedAt: 9e12 }), summary({ cwd: 'odd', updatedAt: 9e12 })] });
    const o = await s.spawn.options();
    expect(o.dirs).toEqual([
      { path: join(repo, 'packages', 'a'), display: '~/dev/repo/packages/a', trusted: true, lastUsed: 3_000_000 },
      { path: plain, display: '~/notes', trusted: false, lastUsed: 2_000_000 },
      { path: repo, display: '~/dev/repo', trusted: true, lastUsed: 1000 },
    ]);
    expect(o.efforts).toContain('xhigh');
    expect(o.permissionModes.map(m => m.id)).toEqual(expect.arrayContaining(['manual', 'plan', 'auto', 'acceptEdits']));
    expect(JSON.stringify(o)).not.toContain('secret');
    expect((await s.spawn.options()).dirs).toEqual(o.dirs); // cached
  });

  it('says where to start: ~/dev once it is there, or the folder it was given', async () => {
    expect((await setup().spawn.options()).start).toBe(join(home, 'dev'));
    const at = (dir: string, o: object = {}) => { const h = join(root, dir); mkdirSync(h, { recursive: true }); return createSpawn({ home: h, claudeDir: join(h, '.claude'), claudeBin: 'claude', ...o } as unknown as Config, log, { list: () => [], refresh: async () => {} } as unknown as RegistryService, { run: async () => ({ code: 0, stdout: STARTED, stderr: '' }), ask: async () => null, resolveMs: 1, resolveTries: 1 }); };
    expect((await at('mine', { startDir: plain }).options()).start).toBe(plain);
    const s = at('fresh'), dev = join(root, 'fresh', 'dev');
    expect((await s.options()).start).toBeUndefined();
    await s.spawn({ cwd: root, prompt: 'x' });
    expect(existsSync(dev)).toBe(false);
    await s.spawn({ cwd: dev, prompt: 'x', quick: 'x' }); // the first question asked there makes it
    expect(statSync(dev).isDirectory()).toBe(true);
    expect((await s.options()).start).toBe(dev);
    mkdirSync(join(root, 'file')); writeFileSync(join(root, 'file', 'dev'), 'mine');
    expect((await at('file').options()).start).toBeUndefined();
    expect(readFileSync(join(root, 'file', 'dev'), 'utf8')).toBe('mine');
  });

  it('trust does not reach a repository nested in a trusted one', async () => {
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true }, [join(home, 'dev')]: { hasTrustDialogAccepted: true } } }));
    const dir = (cwd: string): SessionSummary => summary({ cwd, updatedAt: 9e12 });
    mkdirSync(join(home, 'dev', 'plain'), { recursive: true });
    const o = await setup({ sessions: [dir(join(repo, 'vendor', 'nested')), dir(repo), dir(join(home, 'dev', 'plain'))] }).spawn.options();
    const of = (p: string) => o.dirs.find(d => d.path === p);
    expect(of(join(repo, 'vendor', 'nested'))?.trusted).toBe(false);
    expect(of(repo)?.trusted).toBe(true);
    expect(of(join(home, 'dev', 'plain'))).not.toHaveProperty('trusted'); // not known
  });

  it('works on a machine without any history', async () => {
    const config = { home: join(root, 'nobody'), claudeDir: join(root, 'nobody', '.claude'), claudeBin: 'claude' } as unknown as Config;
    const o = await createSpawn(config, log, { list: () => [] } as unknown as RegistryService).options();
    expect(o.dirs).toEqual([]);
    expect(o.models.length).toBeGreaterThan(2);
  });

  it('models: aliases, then the models seen here, the last one used first', () => {
    const m = (id: string, label = id): ModelRef => ({ id, label });
    const got = models([
      summary({ updatedAt: 1, model: m('claude-opus-5-5', 'Opus 5.5'), models: [m('claude-opus-5-5', 'Opus 5.5'), m('fakemodel')] }),
      summary({ updatedAt: 2, model: m('claude-haiku-5-5', 'Haiku 5.5'), models: [m('opus'), m('--evil'), m('claude-haiku-5-5', 'Haiku 5.5')] }),
    ]);
    expect(got.map(x => x.id)).toEqual(['opus', 'sonnet', 'haiku', 'fable', 'claude-haiku-5-5', 'claude-opus-5-5', 'fakemodel']);
  });
  it('models: only what answered, under the name it has now, and nothing of this machine', () => {
    const m = (id: string, label = id): ModelRef => ({ id, label }), ids = (l: SessionSummary[], not?: (id: string) => boolean) => models(l, not).slice(4).map(x => `${x.id} ${x.label}`);
    expect(ids([summary({ model: m('qwen3.8-27b') })])).toEqual([]); // asked for, and nobody answered
    expect(ids([summary({ model: m('claude-opus-5-5', 'fakemodel'), models: [m('claude-opus-5-5', 'Opus 5.5')] })])).toEqual(['claude-opus-5-5 fakemodel']);
    expect(ids([summary({ local: true, model: m('local'), models: [m('local'), m('claude-opus-5-5')] })])).toEqual([]); // a relay answers as whatever it is asked for
    expect(ids([summary({ models: [m('qwen3.8-27b'), m('claude-haiku-5-5')] })], id => id.startsWith('qwen'))).toEqual(['claude-haiku-5-5 claude-haiku-5-5']);
  });
  it('a model that is not offered is not started, whoever sends it', async () => {
    const m = (id: string): ModelRef => ({ id, label: id }), ask = async (model: string, o: Partial<SessionSummary> = {}) => { const t = setup({ sessions: [summary({ models: [m('claude-opus-5-5')], ...o })], local: { isModel: id => id === 'qwen3.8-27b', refuse: async () => undefined, ...NO_PROFILE } }); const r = await t.spawn.spawn({ cwd: repo, prompt: 'x', model }); return [r.ok, t.calls.length, r.ok ? '' : r.message] as const; };
    expect(await ask('claude-opus-5-5')).toEqual([true, 1, '']); expect(await ask('claude-opus-5-5[1m]')).toEqual([true, 1, '']); expect(await ask('opus')).toEqual([true, 1, '']);
    expect(await ask('qwen3.8-27b', { models: [m('qwen3.8-27b')] })).toEqual([false, 0, 'qwen3.8-27b is a model of this machine: Anthropic does not know it, and would get what you wrote.']);
    expect(await ask('nobody-9')).toEqual([false, 0, 'This server does not offer the model nobody-9.']);
  });
  it('a model of this machine is no default either', async () => {
    const t = setup({ local: { isModel: id => id === 'qwen3.8-27b', refuse: async () => undefined, ...NO_PROFILE }, defaults: () => ({ model: 'qwen3.8-27b', worktree: false }) });
    expect((await t.spawn.options()).models.map(x => x.id)).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
  });
  describe('on the model of this machine', () => {
    const ARGS = ['--bare', '--tools', 'Bash,Read', '--permission-mode', 'manual', '--model', 'local'];
    const here = (o: { why?: string; args?: string[]; flags?: object } = {}) => { const checked: unknown[] = []; return { checked, local: { isModel: (id: string | undefined) => id === 'local', refuse: async () => undefined, profile: () => ({ label: 'Local', settings: '/h/s.json', relay: 'http://127.0.0.1:1', context: 32768, names: ['local'], args: o.args ?? ARGS, models: [], cwd: repo }), check: async (...a: unknown[]) => { checked.push(a); return o.why; }, flagsOf: (sid: string) => (sid === SID ? o.flags ?? { settings: '/h/s.json', bare: true, model: 'local' } : undefined) } as unknown as SpawnServiceOptions['local'] }; };
    it('a browser says only that, the folder, the name and the prompt', async () => {
      const h = here(), t = setup({ local: h.local });
      const r = await t.spawn.spawn({ cwd: repo, prompt: ' --settings /evil ', name: '--bare-not', backend: 'local', model: 'claude-opus-5-5', effort: 'max', permissionMode: 'bypassPermissions', agent: 'x', ultracode: true, worktree: true });
      expect(r).toMatchObject({ ok: true }); expect(t.calls).toEqual([{ args: ['--bg', ...ARGS, '--allow-dangerously-skip-permissions', '--settings', '/h/s.json', '--name', 'bare-not', '--', '--settings /evil'], cwd: repo }]);
      expect(t.envs).toEqual([{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1' }]);
      expect(h.checked).toEqual([[{ settings: '/h/s.json', bare: true, model: 'local' }, { relay: true }]]);
    });
    it('nothing starts when it is not safe, or nothing is set up, or the name is another', async () => {
      for (const [o, backend, why] of [[{ why: 'The relay is not running.' }, 'local', 'cannot be started safely. The relay is not running.'], [{ args: [] }, 'local', 'no local model'], [{}, 'other', 'no local model'], [{}, '../local', 'no local model']] as const) { const t = setup({ local: here(o as object).local }), r = await t.spawn.spawn({ cwd: repo, prompt: 'x', backend }); expect([r.ok, t.calls.length], why).toEqual([false, 0]); expect((r as { message: string }).message).toMatch(why); }
      const none = setup(); expect((await none.spawn.spawn({ cwd: repo, prompt: 'x', backend: 'local' })).ok).toBe(false); expect(none.calls).toEqual([]);
      const t = setup({ local: here().local }); expect((await t.spawn.spawn({ cwd: '/nowhere', prompt: 'x', backend: 'local' }))).toMatchObject({ ok: false, error: 'bad-cwd' }); expect((await t.spawn.spawn({ cwd: repo, prompt: 'é'.repeat(60_000), backend: 'local' })).ok).toBe(false); expect(t.calls).toEqual([]);
    });
    it('starts without the mode that asks nothing where its warning was never accepted', async () => {
      const no = '--bg with bypassPermissions requires accepting the disclaimer first. Run `claude --dangerously-skip-permissions` once interactively.', t = setup({ local: here().local, reply: a => (a.includes('--allow-dangerously-skip-permissions') ? { code: 1, stdout: '', stderr: no } : {}) });
      expect(await t.spawn.spawn({ cwd: repo, prompt: 'x', backend: 'local' })).toMatchObject({ ok: true }); expect(t.calls.map(c => c.args)).toEqual([['--bg', ...ARGS, '--allow-dangerously-skip-permissions', '--settings', '/h/s.json', '--', 'x'], ['--bg', ...ARGS, '--settings', '/h/s.json', '--', 'x']]); expect(t.envs).toHaveLength(2);
      const u = setup({ local: here().local, reply: { code: 1, stdout: '', stderr: 'something else' } }); expect(await u.spawn.spawn({ cwd: repo, prompt: 'x', backend: 'local' })).toMatchObject({ ok: false, message: 'something else' }); expect(u.calls).toHaveLength(1);
    });
    it('goes on as a new one that asks nothing, with its conversation, and the old one is stopped', async () => {
      const copied: unknown[] = [], h = here(), t = setup({ local: h.local, sessions: [summary({ local: true, name: ' --my chat' })], copied: (...a) => { copied.push(a); }, reply: a => (a.includes('--resume') ? { stdout: STARTED.replaceAll('b0a7c0de', 'aaaa1111') } : {}) });
      expect(await t.spawn.again!(SID)).toEqual({ ok: true, shortId: 'aaaa1111' });
      expect(t.calls).toEqual([{ args: ['--bg', '--resume', SID, ...ARGS.map(x => (x === 'manual' ? 'bypassPermissions' : x)), '--allow-dangerously-skip-permissions', '--settings', '/h/s.json', '--name', 'my chat'], cwd: repo }, { args: ['stop', 'b0a7c0de'], cwd: home }]);
      expect(h.checked).toEqual([[{ settings: '/h/s.json', bare: true, model: 'local' }, { relay: true }]]); expect(t.envs).toHaveLength(1);
      for (const state of ['working', 'needs'] as const) { const u = setup({ local: here().local, sessions: [summary({ local: true, name: 'x', state })], reply: a => (a.includes('--resume') ? { stdout: STARTED.replaceAll('b0a7c0de', 'aaaa1111') } : {}) }); expect(await u.spawn.again!(SID), state).toMatchObject({ ok: true, goes: true }); expect(u.calls[0]!.args.slice(-2), state).toEqual(['--', 'Go on where you were.']); }
    });
    it('takes no other model: that is OpenRouter’s', async () => { const t = setup({ local: here().local, sessions: [summary({ local: true })] }); expect(await t.spawn.again!(SID, { model: 'qwen/qwen4-max' })).toMatchObject({ ok: false, message: expect.stringContaining('another way') }); expect(t.calls).toEqual([]); });
    it('and stays as it is when that cannot be', async () => {
      const is = async (o: object, s: Partial<SessionSummary> = { local: true }, reply?: Partial<RunResult>) => { const t = setup({ local: here(o as never).local, sessions: [summary(s)], ...(reply ? { reply } : {}) }); return [await t.spawn.again!(SID), t.calls.map(c => c.args[0])] as const; };
      for (const [o, s, why] of [[{}, {}, 'Only a local'], [{}, { local: true, kind: 'ended' }, 'Only a local'], [{}, { local: true, shortId: undefined }, 'Only a local'], [{ args: [] }, { local: true }, 'another way'], [{ flags: { settings: '/other.json', bare: true } }, { local: true }, 'another way'], [{ flags: { settings: '/h/s.json' } }, { local: true }, 'another way'], [{ why: 'No relay.' }, { local: true }, 'cannot go on safely. No relay.'], [{}, { local: true, cwd: '/gone' }, 'folder']] as const) { const [r, calls] = await is(o, s as never); expect([r.ok, calls], why).toEqual([false, []]); expect((r as { message: string }).message).toMatch(why); }
      expect((await is({}, { local: true }, { code: 1, stdout: '', stderr: '--bg with bypassPermissions requires accepting the disclaimer first.' }))).toMatchObject([{ ok: false, accept: true }, ['--bg']]); expect((await is({}, { local: true }, { code: 1, stdout: '', stderr: 'no' }))).toMatchObject([{ ok: false, message: 'no' }, ['--bg']]); // the old one is not stopped
    });
    it('is offered with its folder where it is set up, and the request is read without more', async () => {
      expect((await setup({ local: here().local }).spawn.options()).local).toEqual({ id: 'local', label: 'Local', cwd: repo, cwdDisplay: '~/dev/repo' });
      expect((await setup({ local: here({ args: [] }).local }).spawn.options()).local).toBeUndefined(); expect((await setup().spawn.options()).local).toBeUndefined();
      expect(readSpawnRequest({ cwd: '/x', backend: 'local', settings: '/evil', args: ['--x'], env: { A: '1' }, relay: 'http://evil' })).toEqual({ cwd: '/x', prompt: '', name: undefined, model: undefined, effort: undefined, permissionMode: undefined, agent: undefined, backend: 'local' });
    });
    it('its command gets nothing that says where requests go', () => { expect(withEnv({ PATH: '/b', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_X: '1' }, { DISABLE_TELEMETRY: '1' })).toEqual({ PATH: '/b', DISABLE_TELEMETRY: '1' }); expect(withEnv({ A: '1', ANTHROPIC_API_KEY: 'k' }, undefined)).toEqual({ A: '1', ANTHROPIC_API_KEY: 'k' }); });
  });
  describe('at OpenRouter', () => {
    const GLM = 'z-ai/glm-5.3', QWEN = 'qwen/qwen4-max', at = (m: string) => ({ args: ['--bare', '--permission-mode', 'manual', '--model', m], settings: `/d/${m.replace('/', '__')}.json` });
    const there = (o: { key?: boolean; why?: string; own?: boolean; unfit?: string } = {}): { asked: string[]; router: SpawnServiceOptions['router']; local: SpawnServiceOptions['local'] } => { const asked: string[] = []; return { asked, router: { available: async () => o.key !== false, launch: async (m, e) => { asked.push(e ? `${m} ${e}` : m); return m === GLM || m === QWEN ? at(m) : 'OpenRouter does not list that model here.'; }, modelOf: () => GLM, unfit: async () => o.unfit, canSwap: () => !!o.own, swap: async (_s, m) => { asked.push(`swap ${m}`); return m === 'z-ai/none' ? 'OpenRouter does not list that model here.' : () => { asked.push('back'); }; } }, local: { isModel: () => false, refuse: async () => undefined, profile: () => undefined, check: async () => o.why, flagsOf: () => ({ settings: '/d/z-ai__glm-5.3.json', bare: true, model: GLM }) } }; };
    const RIP = '--allow-dangerously-skip-permissions', copy = (a: string[]) => (a.includes('--resume') ? { stdout: STARTED.replaceAll('b0a7c0de', 'aaaa1111') } : {}), mine = (o: Partial<SessionSummary> = {}) => summary({ local: true, via: 'openrouter', name: 'x', ...o });
    it('a browser says only that, the model and its effort, the folder, the name and the prompt', async () => {
      const h = there(), t = setup(h); expect(await t.spawn.spawn({ cwd: repo, prompt: ' --settings /evil ', name: '--bare-not', backend: 'openrouter', model: QWEN, effort: 'max', permissionMode: 'bypassPermissions', agent: 'x', ultracode: true, worktree: true })).toMatchObject({ ok: true });
      expect(t.calls).toEqual([{ args: ['--bg', ...at(QWEN).args, RIP, '--settings', at(QWEN).settings, '--name', 'bare-not', '--', '--settings /evil'], cwd: repo }]); expect(h.asked).toEqual([`${QWEN} max`]); expect(t.envs).toEqual([{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1' }]);
    });
    it('nothing starts on a model that is not listed, or without any of it', async () => {
      for (const model of [undefined, 'claude-opus-5-5', 'z-ai/none']) { const h = there(), t = setup(h); expect(await t.spawn.spawn({ cwd: repo, prompt: 'x', backend: 'openrouter', ...(model ? { model } : {}) })).toMatchObject({ ok: false, error: 'failed', message: 'OpenRouter does not list that model here.' }); expect([t.calls, h.asked]).toEqual([[], [model ?? '']]); }
      const none = setup(); expect(await none.spawn.spawn({ cwd: repo, prompt: 'x', backend: 'openrouter', model: GLM })).toMatchObject({ ok: false, message: 'This server has no OpenRouter key.' }); expect(none.calls).toEqual([]);
      const no = '--bg with bypassPermissions requires accepting the disclaimer first.', t = setup({ ...there(), reply: a => (a.includes(RIP) ? { code: 1, stdout: '', stderr: no } : {}) }); expect(await t.spawn.spawn({ cwd: repo, prompt: 'x', backend: 'openrouter', model: GLM })).toMatchObject({ ok: true }); expect(t.calls.map(c => c.args.includes(RIP))).toEqual([true, false]);
    });
    it('is offered where there is a key', async () => { expect((await setup(there()).spawn.options()).openrouter).toEqual({ id: 'openrouter', label: 'OpenRouter' }); expect((await setup(there({ key: false })).spawn.options()).openrouter).toBeUndefined(); expect((await setup().spawn.options()).openrouter).toBeUndefined(); });
    it('a session goes on as a new one on another model, in its mode, and the old one is stopped', async () => {
      const go = async (s: Partial<SessionSummary>, to?: { model?: string }) => { const h = there(), t = setup({ ...h, sessions: [mine(s)], reply: copy }), r = await t.spawn.again!(SID, to); return [r, t.calls.map(c => c.args), h.asked] as const; };
      expect(await go({}, { model: QWEN })).toEqual([{ ok: true, shortId: 'aaaa1111' }, [['--bg', '--resume', SID, ...at(QWEN).args, '--settings', at(QWEN).settings, '--name', 'x'], ['stop', 'b0a7c0de']], [QWEN]]);
      expect((await go({ canRip: true, permissionMode: 'bypassPermissions', state: 'working' }, { model: QWEN }))[1][0]).toEqual(['--bg', '--resume', SID, ...at(QWEN).args.map(x => (x === 'manual' ? 'bypassPermissions' : x)), RIP, '--settings', at(QWEN).settings, '--name', 'x', '--', 'Go on where you were.']);
      expect((await go({ canRip: true, permissionMode: 'acceptEdits' }, { model: QWEN }))[1][0]!.slice(3, 9)).toEqual([...at(QWEN).args, RIP]); expect((await go({ permissionMode: 'bypassPermissions' }, { model: QWEN }))[1][0]).not.toContain('bypassPermissions'); // what it could not do, it can not then
      expect((await go({}))[1][0]).toEqual(['--bg', '--resume', SID, ...at(GLM).args.map(x => (x === 'manual' ? 'bypassPermissions' : x)), RIP, '--settings', at(GLM).settings, '--name', 'x']); // on its own one, asking nothing
      expect((await go({ effort: 'max' }, { model: QWEN }))[2]).toEqual([`${QWEN} max`]); expect((await go({ effort: 'max' }))[2]).toEqual([`${GLM} max`]); // and its effort
      expect(await go({}, { model: 'z-ai/none' })).toEqual([{ ok: false, message: 'OpenRouter does not list that model here.' }, [], ['z-ai/none']]);
    });
    it('not with pictures on a model that takes only text', async () => { for (const own of [true, false]) { const h = there({ own, unfit: 'There are pictures in this conversation' }), t = setup({ ...h, sessions: [mine({ shortId: 'b0a7c0de', kind: 'background' })] }); expect(await t.spawn.again!(SID, { model: QWEN })).toEqual({ ok: false, message: 'There are pictures in this conversation' }); expect(t.calls).toEqual([]); } });
    it('one with settings of its own stays the same session', async () => {
      const go = async (s: Partial<SessionSummary>, model = QWEN, reply: Partial<RunResult> = {}) => { const h = there({ own: true }), t = setup({ ...h, sessions: [mine(s)], reply }), r = await t.spawn.again!(SID, { model }); return [r, t.calls.map(c => c.args), h.asked] as const; };
      expect(await go({})).toEqual([{ ok: true, shortId: 'b0a7c0de', sid: SID }, [['respawn', 'b0a7c0de']], [`swap ${QWEN}`]]); for (const state of ['working', 'needs'] as const) expect((await go({ state }))[0], state).toMatchObject({ ok: true, sid: SID, goes: true });
      expect(await go({ attachable: false, state: 'working' })).toEqual([{ ok: true, shortId: 'b0a7c0de', sid: SID }, [], [`swap ${QWEN}`]]); // its next start has it
      expect(await go({}, QWEN, { code: 1, stdout: '', stderr: 'no such job' })).toEqual([{ ok: false, message: 'no such job' }, [['respawn', 'b0a7c0de']], [`swap ${QWEN}`, 'back']]); expect(await go({}, 'z-ai/none')).toEqual([{ ok: false, message: 'OpenRouter does not list that model here.' }, [], ['swap z-ai/none']]); expect((await go({ kind: 'ended' }))[1]).toEqual([]);
      const h = there({ own: true }), t = setup({ ...h, sessions: [mine()], reply: copy }); expect(await t.spawn.again!(SID)).toMatchObject({ ok: true, shortId: 'aaaa1111' }); expect(h.asked).toEqual([GLM]); // asking nothing any more is still a copy
    });
    it('where Claude asks about its folder each time, it is asked in a terminal in that folder, and Yes is said', async () => {
      const no = 'Workspace not trusted. The home directory is trusted one session at a time', run = async (own: boolean, says: RunResult | null) => {
        const h = there({ own }), asked: unknown[] = [], t = setup({ ...h, sessions: [mine({ cwd: repo })], reply: a => (a[0] === 'stop' ? {} : { code: 1, stdout: '', stderr: no }), ask: async (args, o) => { asked.push([args[0], o.cwd]); return says; } });
        return [await t.spawn.again!(SID, { model: QWEN }), asked, h.asked] as const;
      };
      expect(await run(true, { code: 0, stdout: 'restarted b0a7c0de', stderr: '' })).toEqual([{ ok: true, shortId: 'b0a7c0de', sid: SID }, [['respawn', home]], [`swap ${QWEN}`]]);
      expect(await run(true, null)).toEqual([{ ok: false, message: no }, [['respawn', home]], [`swap ${QWEN}`, 'back']]); // it asks more than that: nothing has changed
      expect(await run(false, { code: 0, stdout: STARTED.replaceAll('b0a7c0de', 'aaaa1111'), stderr: '' })).toMatchObject([{ ok: true, shortId: 'aaaa1111' }, [['--bg', home]], [QWEN]]);
    });
    it('and stays as it is when that cannot be', async () => {
      for (const [o, s, why] of [[{}, { via: undefined }, 'another way'], [{}, { local: undefined }, 'Only'], [{}, { kind: 'ended' as const }, 'Only an OpenRouter'], [{ why: 'No key.' }, {}, 'OpenRouter session cannot go on safely. No key.'], [{}, { cwd: '/gone' }, 'folder']] as const) { const t = setup({ ...there(o), sessions: [mine(s as Partial<SessionSummary>)], reply: copy }), r = await t.spawn.again!(SID, { model: QWEN }); expect([r.ok, t.calls], why).toEqual([false, []]); expect((r as { message: string }).message).toMatch(why); }
      const t = setup({ ...there(), sessions: [mine()], reply: { code: 1, stdout: '', stderr: 'no' } }); expect(await t.spawn.again!(SID, { model: QWEN })).toEqual({ ok: false, message: 'no' }); expect(t.calls.map(c => c.args[0])).toEqual(['--bg']);
    });
  });
  describe('a fork', () => {
    const ANSWER = '0d0e0f10-1111-4222-8333-444455556666', MADE = '9a0b1c2d-1111-4222-8333-444455556666', CUT = { stdout: JSON.stringify({ type: 'result', is_error: false, session_id: MADE, result: 'Session renamed' }) };
    const reply = (cut: Partial<RunResult> = CUT, go: Partial<RunResult> = { stdout: STARTED.replaceAll('b0a7c0de', 'bbbb2222') }) => (a: string[]) => (a[0] === '-p' ? cut : a[0] === '--bg' ? go : {});
    const STEP = (...own: string[]) => ['-p', '--bare', '--setting-sources', '', '--strict-mcp-config', ...own, '--resume', SID, '--fork-session', '--resume-session-at', ANSWER, '--output-format', 'json', '--', '/rename chat (fork)'];
    it('is cut without a model and without a key, then goes on as the other did', async () => {
      const t = setup({ sessions: [summary({ name: 'chat', model: { id: 'claude-opus-5-5', label: 'Opus 5.5' }, effort: 'high', permissionMode: 'default' })], reply: reply() }); expect(await t.spawn.fork!(SID, ANSWER, ' --chat (fork)')).toEqual({ ok: true, shortId: 'bbbb2222' });
      expect(t.calls).toEqual([{ args: STEP('--model', 'claude-opus-5-5'), cwd: repo }, { args: ['--bg', '--resume', MADE, '--model', 'claude-opus-5-5', '--effort', 'high', '--permission-mode', 'manual', '--name', 'chat (fork)'], cwd: repo }]); expect(t.envs).toEqual([{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1' }]); // the step has nothing of the person's; what goes on has
      const bare = setup({ sessions: [summary({ permissionMode: 'bypassPermissions', effort: '--x' })], reply: reply() }); await bare.spawn.fork!(SID, ANSWER, 'chat (fork)'); expect(bare.calls[1]!.args).toEqual(['--bg', '--resume', MADE, '--name', 'chat (fork)']);
    });
    it('at OpenRouter it has settings of its own, and never the account', async () => {
      const at = { args: ['--bare', '--permission-mode', 'manual', '--model', 'z-ai/glm-5.3'], settings: '/d/s.json' }, t = setup({ router: { available: async () => true, launch: async () => at, modelOf: () => 'z-ai/glm-5.3', unfit: async () => undefined, canSwap: () => true, swap: async () => 'no' }, local: { isModel: () => false, refuse: async () => undefined, ...NO_PROFILE }, sessions: [summary({ local: true, via: 'openrouter', canRip: true, permissionMode: 'bypassPermissions' })], reply: reply() });
      expect(await t.spawn.fork!(SID, ANSWER, 'chat (fork)')).toMatchObject({ ok: true }); expect(t.calls[0]!.args).toEqual(STEP('--settings', '/d/s.json', '--model', 'z-ai/glm-5.3')); expect(t.calls[1]!.args).toEqual(['--bg', '--resume', MADE, '--bare', '--permission-mode', 'bypassPermissions', '--model', 'z-ai/glm-5.3', '--allow-dangerously-skip-permissions', '--settings', '/d/s.json', '--name', 'chat (fork)']); expect(t.envs).toHaveLength(2);
      const no = setup({ local: { isModel: () => false, refuse: async () => undefined, ...NO_PROFILE }, sessions: [summary({ local: true })], reply: reply() }); expect(await no.spawn.fork!(SID, ANSWER, 'x')).toMatchObject({ ok: false }); expect(no.calls).toEqual([]);
    });
    it('is not made when the step was not', async () => {
      for (const cut of [{ code: 1, stdout: '', stderr: 'No message found with message.uuid of: x' }, { stdout: '' }, { stdout: '{}' }, { stdout: JSON.stringify({ session_id: SID }) }, { stdout: JSON.stringify({ session_id: '../x' }) }, { stdout: JSON.stringify({ session_id: MADE, is_error: true }) }]) { const t = setup({ reply: reply(cut) }); expect((await t.spawn.fork!(SID, ANSWER, 'x')).ok, JSON.stringify(cut)).toBe(false); expect(t.calls).toHaveLength(1); }
      expect(await setup({ reply: reply({ code: 1, stdout: '', stderr: 'No message found with message.uuid of: x' }) }).spawn.fork!(SID, ANSWER, 'x')).toMatchObject({ message: expect.stringContaining('can’t go back to there') });
      for (const [s, a] of [['nobody', ANSWER], [SID, '--bg']] as const) { const t = setup({ reply: reply() }); expect(await t.spawn.fork!(s, a, 'x')).toMatchObject({ ok: false }); expect(t.calls).toEqual([]); } const gone = setup({ sessions: [summary({ cwd: '/gone' })], reply: reply() }); expect(await gone.spawn.fork!(SID, ANSWER, 'x')).toMatchObject({ ok: false }); expect(gone.calls).toEqual([]);
      expect(await setup({ reply: reply(CUT, { code: 1, stdout: '', stderr: 'no' }) }).spawn.fork!(SID, ANSWER, 'x')).toEqual({ ok: false, message: 'no' });
    });
  });
  it('a local session is neither continued nor started again unless that is safe', async () => {
    const t = setup({ local: { isModel: () => false, refuse: async (sid, use) => (sid === SID && use !== 'respawn' ? `no ${use}` : undefined), ...NO_PROFILE }, sessions: [summary({ attachable: false, kind: 'ended' })] });
    expect(await t.spawn.act(SID, 'background')).toEqual({ ok: false, message: 'no background' }); expect(t.calls).toEqual([]);
    expect((await t.spawn.act(SID, 'respawn')).ok).toBe(true); expect((await t.spawn.act(SID, 'stop')).ok).toBe(true); // stopping is always safe
  });

  it('reads the trust flag and nothing else, whatever the file holds', () => {
    expect([...parseTrust('{"a":"\\"projects\\":{","projects":{"/a \\u0062":{"x":[1,{"hasTrustDialogAccepted":true}],"hasTrustDialogAccepted" : true},"/c":{"hasTrustDialogAccepted":false},"/d":{},"/e":null,"/f":{"hasTrustDialogAccepted":"true"}},"z":[[]]}')])
      .toEqual([['/a b', true], ['/c', false]]);
    expect([...parseTrust(' { "projects" : [ ] } ')]).toEqual([]);
    for (const bad of ['', 'null', '[]', '{', '{"projects"', '{"projects":{"/a":{"hasTrustDialogAccepted":', '{"projects":5}', '{"x":"unterminated', '"projects"']) expect(() => parseTrust(bad)).not.toThrow();
    expect([...parseTrust('{"projects":{"/a":{"hasTrustDialogAccepted":true},"/b":{"hasTrust')]).toEqual([['/a', true]]);
  });
});

describe('routes', () => {
  it('registers what the contract lists', async () => {
    const routes = new Map<string, Handler>();
    const router: Router = { on(method, pattern, handler) { routes.set(`${method} ${pattern}`, handler); } };
    const acts: unknown[] = [];
    const spawn = { options: async () => 'options', spawn: async (r: unknown) => ({ got: r }), act: async (...a: unknown[]) => { acts.push(a); return { ok: true }; } };
    registerSpawn(router, { spawn } as unknown as Services);
    expect([...routes.keys()].sort()).toEqual(['GET spawn/options', 'POST sessions/:sid/background', 'POST sessions/:sid/remove', 'POST sessions/:sid/respawn', 'POST sessions/:sid/stop', 'POST spawn']);
    const ctx = (o: object): Ctx => ({ params: {}, json: async () => ({}), ...o }) as unknown as Ctx;
    expect(await routes.get('POST spawn')!(ctx({ json: async () => ({ cwd: '/x', prompt: 'p' }) }))).toMatchObject({ got: { cwd: '/x', prompt: 'p' } });
    expect(await routes.get('POST sessions/:sid/stop')!(ctx({ params: { sid: SID } }))).toEqual({ ok: true });
    expect(acts).toEqual([[SID, 'stop']]);
    expect(() => routes.get('POST sessions/:sid/remove')!(ctx({ params: { sid: '../x' } }))).toThrow();
  });
});
