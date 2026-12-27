import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionSummary } from '../../shared/types.ts';
import type { Config, Log, RegistryService } from '../../server/services.ts';
import { createSpawn, readSpawnRequest, saysStarted, shortIdFrom, type RunResult } from '../../server/claude/spawn.ts';
import { brings, createAsk, question, type Ask } from '../../server/claude/trust.ts';

const RULE = '─'.repeat(110);
/** As Claude Code 2.1.330 draws it, 110 columns wide. */
const screen = (folder: string, o: { more?: string[]; home?: boolean; picked?: 'no' | 'yes' } = {}): string[] => [
  '', RULE, ' Accessing workspace:', '', ` ${folder}`, '',
  ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source', ' project, or work from your team). If not, take a moment to review what\'s in this folder first.', '',
  ` Claude Code'll be able to read, edit, and execute files here.${o.home ? ' This is your home folder, so Yes lasts for' : ''}`, ...(o.home ? [' this session only.'] : []), '',
  ...(o.more ?? []), ' Security guide', '',
  o.picked === 'yes' ? '   No, exit' : ' ❯ No, exit', o.picked === 'yes' ? ' ❯ Yes, I trust this folder' : '   Yes, I trust this folder', '', ' Enter to confirm · Esc to cancel', '',
];

/** As 2.1.353 draws it. 2.1.346 had the words from before and the keys of now. */
const now = (folder: string, o: { more?: string[]; home?: boolean; picked?: 'no' | 'yes'; title?: string } = {}): string[] => [
  RULE, ` ${o.title ?? 'Trust this folder?'}`, ` ${folder}`, '', ...(o.home ? [' This is your home folder, so Yes lasts for this session only.'] : []), ...(o.more ?? []),
  ' Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions', '',
  o.picked === 'yes' ? '   No, exit' : ' ❯ No, exit', o.picked === 'yes' ? ' ❯ Yes, I trust this folder' : '   Yes, I trust this folder', '', ' enter to confirm · esc to cancel', '',
];

describe('the question', () => {
  it('is known in the words of every version, and when only its words change', () => {
    for (const home of [false, true]) for (const picked of ['no', 'yes'] as const) {
      expect(question(now('/home/me', { home, picked }), '/home/me')).toBe(picked);
      expect(question(['Waking session 5ea5e11a…', ...now('/home/me', { home, picked })], '/home/me')).toBe(picked);
      expect(question(screen('/home/me', { home, picked }).map(r => r.replace('Enter to confirm · Esc to cancel', 'enter to confirm · esc to cancel')), '/home/me')).toBe(picked); // 2.1.346
      expect(question(now('/home/me', { home, picked, more: [' Take a moment to look at what is in here.'], title: 'Do you trust this folder?' }), '/home/me')).toBe(picked);
    }
    const wide = '/home/me/' + 'deep/'.repeat(30) + 'end', rows = now(wide), i = rows.findIndex(r => r.includes('deep/'));
    expect(question([...rows.slice(0, i), ` ${wide.slice(0, 100)}`, ` ${wide.slice(100)}`, ...rows.slice(i + 1)], wide)).toBe('no');
  });
  it('is another one about another folder, a whole repository, or with more on the screen', () => {
    const rows = now('/home/me');
    for (const f of ['/home/other', '/home/me/x', '/home']) expect(question(rows, f)).toBeUndefined();
    expect(question(now('/home/me', { title: 'Trust this repository?' }).map(r => r.replace('trust this folder', 'trust this repository')), '/home/me')).toBeUndefined();
    expect(question(now('/home/me', { title: 'Trust this repository?' }), '/home/me')).toBeUndefined();
    expect(question(['something was printed before', ...rows], '/home/me')).toBeUndefined(); expect(question([...rows, ' something after it'], '/home/me')).toBeUndefined();
    for (const more of [' Yes lets it pre-approve tools, add folders and run header commands.', ' .mcp.json here or above (MCP servers)', ' This folder sets environment variables for every session here', " A link started this session, so an earlier Yes doesn't count."]) expect(question(now('/home/me', { more: [more] }), '/home/me'), more).toBeUndefined();
  });
  it('is known by everything it says', () => {
    expect(question(screen('/home/me'), '/home/me')).toBe('no');
    expect(question(screen('/home/me', { home: true, picked: 'yes' }), '/home/me')).toBe('yes');
    const wide = '/home/me/' + 'deep/'.repeat(30) + 'end', rows = screen(wide), i = rows.findIndex(r => r.includes('deep/'));
    expect(question([...rows.slice(0, i), ` ${wide.slice(0, 100)}`, ` ${wide.slice(100)}`, ...rows.slice(i + 1)], wide)).toBe('no'); // it takes two rows
  });

  it('is known below what `claude attach` says when it wakes a session', () => {
    const rows = screen('/home/me', { home: true });
    expect(question(['Waking session 5ea5e11a…', ...rows.slice(1)], '/home/me')).toBe('no');
    expect(question(['Waking session 5ea5e11a...', '', ...rows], '/home/me')).toBe('no');
    const says = ['Session 5ea5e11a was interrupted while unattended — resuming it…', "Session 5ea5e11a's terminal host died — restarting it on a fresh one…", 'Session 5ea5e11a ended while the background service was off; looking for its saved conversation to resume…'];
    for (const s of says) { expect(question([s, ...rows.slice(1)], '/home/me'), s).toBe('no'); expect(question([s.slice(0, 40), s.slice(40), ...rows], '/home/me'), s).toBe('no'); expect(question([s, ...rows], '/home/other'), s).toBeUndefined(); } // also in two rows
    for (const other of ['Waking session 5ea5e11a… and more', 'Waking session x…', 'Waking session', `${says[0]} ${says[1]}`, says[0]!.replace('resuming it', 'deleting it'), `${says[2]} rm -rf`]) expect(question([other, ...rows], '/home/me'), other).toBeUndefined();
  });

  it('is not known when anything is different', () => {
    const rows = screen('/home/me');
    expect(question(rows, '/home/other')).toBeUndefined();
    expect(question(rows, '/home/me/x')).toBeUndefined();
    expect(question(rows, '/home')).toBeUndefined();
    expect(question(['something was printed before', ...rows], '/home/me')).toBeUndefined();
    expect(question([...rows, ' something after it'], '/home/me')).toBeUndefined();
    expect(question(rows.map(r => r.replace('❯', ' ')), '/home/me')).toBeUndefined(); // nothing is picked
    expect(question(rows.map(r => r.replace('   Yes', ' ❯ Yes')), '/home/me')).toBeUndefined(); // both are
    expect(question(rows.map(r => r.replace('Yes, I trust this folder', 'Yes, and everything above it')), '/home/me')).toBeUndefined();
    expect(question(rows.map(r => r.replace('No, exit', 'Maybe')), '/home/me')).toBeUndefined();
    expect(question([], '/home/me')).toBeUndefined();
  });

  it('is the person\'s own to answer when the folder brings something', () => {
    for (const more of [
      [' ⚠ This folder pre-approves 1 tool permission in .claude/settings.json:', '   Bash(ls:*)', ' These will apply without asking. Only proceed if you trust this configuration.'],
      [' ⚠ This folder configures hooks that can run commands without asking, declared in .claude/settings.json'],
      [' Trusting this folder loads .claude/settings.json (runs commands and sets environment variables) and', ' .mcp.json here or above (MCP servers).'],
    ]) expect(question(screen('/home/me', { more }), '/home/me'), more[0]).toBeUndefined();
  });
});

let root = '', home = '', folder = '', bin = '', seen = '';
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'deck trust '))); home = join(root, 'home'); folder = join(home, 'work'); bin = join(root, 'claude'); seen = join(root, 'keys');
  mkdirSync(folder, { recursive: true });
  // A stand-in for claude: in a pipe it refuses, in a terminal it asks. How it behaves is in the folder it is started in.
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), how = (() => { try { return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'how.json'), 'utf8')); } catch { return {}; } })();
if (!process.stdout.isTTY || !process.stdin.isTTY) { console.error('Workspace not trusted. Run claude in ' + process.cwd() + ' once and accept the trust prompt, then retry.'); process.exit(1); }
const rows = (how.now ? ${JSON.stringify(now('@@', { home: true }))} : ${JSON.stringify(screen('@@', { home: true }))}).map(r => r.replace('@@', how.folder || process.cwd()));
if (how.more) rows.splice(rows.indexOf(' Security guide'), 0, ' ' + how.more);
let yes = false;
const draw = () => process.stdout.write('\\x1b[2J\\x1b[H' + rows.map(r => /No, exit/.test(r) ? (yes ? '   No, exit' : ' ❯ No, exit') : /Yes, I trust/.test(r) ? (yes ? ' ❯ Yes, I trust this folder' : '   Yes, I trust this folder') : r).join('\\r\\n'));
process.stdin.setRawMode(true);
process.stdin.on('data', d => {
  const k = d.toString(); fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify(k) + '\\n');
  if (k === '\\x1b[B' && !how.stuck) { yes = true; draw(); }
  if (k === '\\r') {
    if (!yes) { process.stdout.write('\\r\\nClaude Code did not start because this folder isn\\'t trusted.\\r\\n'); process.exit(1); }
    if (how.fails) { process.stdout.write('\\r\\nerror: unknown model\\r\\n'); process.exit(2); }
    if (how.asksMore) { process.stdout.write('\\x1b[2J\\x1b[HNew MCP server found. Use it?\\r\\n ❯ Yes\\r\\n   No'); return; }
    if (process.argv[2] === 'respawn') { process.stdout.write('\\x1b[2J\\x1b[Hrestarted ' + process.argv[3] + '\\r\\n'); if (!how.stays) process.exit(0); return; }
    process.stdout.write('\\r\\nbackgrounded · b0a7c0de · my name\\r\\n  claude attach b0a7c0de    open in this terminal\\r\\nThe session is running, so a copy was started.\\r\\n');
    if (!how.stays) process.exit(0);
  }
});
setTimeout(draw, 60);
setTimeout(() => process.exit(9), 15000);
`);
  chmodSync(bin, 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const how = (o: Record<string, unknown>): void => { writeFileSync(join(folder, 'how.json'), JSON.stringify(o)); rmSync(seen, { force: true }); };
const keys = (): string[] => (existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string) : []);
const ask = (): Ask => createAsk({ home, claudeBin: bin }, t => shortIdFrom(t) !== undefined, { settleMs: 60, lookMs: 1500, moveMs: 500, leaveMs: 150 });
const go = (timeoutMs = 4000): Promise<RunResult | null> => ask()(['--bg', '--', 'hi'], { cwd: folder, timeoutMs });

describe('answering it', () => {
  it('picks Yes, confirms, and returns what was printed after', async () => {
    how({});
    const r = await go();
    expect(keys()).toEqual(['\x1b[B', '\r']);
    expect(r?.code).toBe(0); expect(shortIdFrom(r!.stdout)).toBe('b0a7c0de'); expect(r!.stdout).not.toContain('Accessing workspace');
  });
  it('is done when it has started, also when the command stays', async () => { how({ stays: true }); expect((await go())?.code).toBe(0); });
  it('a session that is started again says so in other words', async () => {
    for (const stays of [false, true]) { how({ stays }); const r = await createAsk({ home, claudeBin: bin }, saysStarted, { settleMs: 60, lookMs: 1500, moveMs: 500, leaveMs: 150 })(['respawn', 'b0a7c0de'], { cwd: folder, timeoutMs: 4000 }); expect(keys()).toEqual(['\x1b[B', '\r']); expect(r).toEqual({ code: 0, stdout: 'restarted b0a7c0de', stderr: '' }); }
    expect(saysStarted('restarted b0a7c0de', ['--bg'])).toBe(false); expect(saysStarted('b0a7c0de: still running', ['respawn', 'b0a7c0de'])).toBe(false); expect(saysStarted('restarted b0a7c0de → 11112222', ['respawn', 'b0a7c0de'])).toBe(true);
  });
  it('presses nothing about another folder, or when the folder brings something', async () => {
    how({ folder: '/somewhere/else' }); expect(await go()).toBeNull(); expect(keys()).toEqual([]);
    how({ more: '⚠ This folder configures hooks that can run commands without asking' }); expect(await go()).toBeNull(); expect(keys()).toEqual([]);
  });
  it('presses nothing in a folder that brings something, also when Claude does not say so', async () => {
    const dir = join(folder, '.claude'), put = (name: string, x: unknown): void => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), typeof x === 'string' ? x : JSON.stringify(x)); };
    for (const [name, x] of [['settings.json', { hooks: {} }], ['settings.json', { env: { A: '1' } }], ['settings.local.json', { permissions: { allow: ['Bash(ls:*)'] } }], ['settings.json', 'not json']] as const) {
      put(name, x); how({}); expect(await brings(folder, home), JSON.stringify(x)).toBe(true); expect(await go()).toBeNull(); expect(keys()).toEqual([]); rmSync(dir, { recursive: true });
    }
    put('settings.json', { model: 'opus', permissions: { deny: ['Read(.env)'] } }); expect(await brings(folder, home)).toBe(false); rmSync(dir, { recursive: true });
    writeFileSync(join(home, '.mcp.json'), '{}'); expect([await brings(folder, home), await brings(home, home)]).toEqual([true, true]); rmSync(join(home, '.mcp.json')); // above it counts as well
    mkdirSync(join(home, '.claude')); writeFileSync(join(home, '.claude/settings.json'), '{"hooks":{}}'); expect([await brings(folder, home), await brings(home, home)]).toEqual([false, false]); rmSync(join(home, '.claude'), { recursive: true }); // the person's own
  });
  it('presses nothing where an agent, a skill or a command brings hooks, servers or permissions, here or above', async () => {
    const sub = join(folder, 'part'), put = (at: string, name: string, text: string): void => { const f = join(at, '.claude', name); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
    const clear = (): void => { for (const at of [folder, home]) rmSync(join(at, '.claude'), { recursive: true, force: true }); };
    mkdirSync(sub, { recursive: true });
    for (const [name, head] of [['agents/helper.md', 'name: helper\nhooks:\n  Stop: []'], ['agents/deep/er.md', 'mcpServers:\n  - x'], ['skills/tide/SKILL.md', 'allowed-tools: Bash(ls:*)'], ['commands/go.md', '"hoo\\x6bs": 1'], ['agents/odd.md', '{name: x}']] as const) {
      put(folder, name, `---\n${head}\n---\nText.`); how({}); expect([await brings(folder, home), await brings(sub, home)], name).toEqual([true, true]); expect(await go()).toBeNull(); expect(keys()).toEqual([]); clear();
    }
    put(folder, 'agents/plain.md', '---\nname: plain\ndescription: draws maps\nmodel: opus\n---\nTalks about hooks and mcpServers.'); put(folder, 'commands/bare.md', 'No head. allowed-tools: none'); put(folder, 'skills/tide/data.json', '{}');
    expect(await brings(folder, home)).toBe(false);
    symlinkSync('/etc', join(folder, '.claude/skills/link')); expect(await brings(folder, home)).toBe(true); clear();
    put(home, 'agents/mine.md', '---\nhooks: {}\n---'); expect([await brings(folder, home), await brings(home, home)]).toEqual([false, false]); clear(); rmSync(sub, { recursive: true });
  });
  it('knows the words of now', async () => { how({ now: true }); expect(await go()).toMatchObject({ code: 0 }); expect(keys()).toEqual(['\x1b[B', '\r']); });
  it('never confirms a No', async () => { how({ stuck: true }); expect(await go()).toBeNull(); expect(keys()).toEqual(['\x1b[B']); });
  it('leaves a second question alone', async () => { how({ asksMore: true }); expect(await go(1500)).toBeNull(); expect(keys()).toEqual(['\x1b[B', '\r']); });
  it('passes on what went wrong after it', async () => { how({ fails: true }); expect(await go()).toMatchObject({ code: 2, stdout: 'error: unknown model' }); });
  it('a program that is not there is no answer', async () => { expect(await createAsk({ home, claudeBin: join(root, 'missing') }, () => false, { lookMs: 400 })(['--bg'], { cwd: folder, timeoutMs: 500 })).toBeNull(); });
});

describe('starting something', () => {
  const log: Log = { info() {}, warn() {}, error() {} }, SID = 'b0a7c0de-1111-4222-8333-444455556666', REFUSED = 'Workspace not trusted. The home directory is trusted one session at a time';
  const setup = (answer: RunResult | null) => {
    const asked: string[][] = [], s = { sid: SID, host: 'h', kind: 'interactive', cwd: folder, cwdDisplay: '~/work', attachable: false } as unknown as SessionSummary;
    const registry = { list: () => [s], get: (x: string) => (x === SID ? s : undefined), refresh: async () => {} } as unknown as RegistryService;
    const spawn = createSpawn({ home, claudeDir: join(home, '.claude'), claudeBin: bin } as unknown as Config, log, registry, { run: async () => ({ code: 1, stdout: '', stderr: REFUSED }), ask: async args => { asked.push(args); return answer; }, resolveMs: 1, resolveTries: 1 });
    return { spawn, asked };
  };
  const OK: RunResult = { code: 0, stdout: 'backgrounded · b0a7c0de · x\nThe session is running, so a copy was started.', stderr: '' };

  it('is answered only for a request that says so', async () => {
    const a = setup(OK);
    expect(await a.spawn.spawn({ cwd: folder, prompt: 'hi' })).toEqual({ ok: false, error: 'untrusted', message: REFUSED });
    expect(await a.spawn.act(SID, 'background')).toEqual({ ok: false, error: 'untrusted', message: REFUSED, folder: home });
    expect(a.asked).toEqual([]);
    expect(await a.spawn.spawn({ cwd: folder, prompt: 'hi', trust: true })).toMatchObject({ ok: true, shortId: 'b0a7c0de' });
    expect(await a.spawn.act(SID, 'background', { trust: true })).toEqual({ ok: true, message: 'The session is running, so a copy was started.' });
    expect(a.asked).toEqual([['--bg', '--', 'hi'], ['--bg', '--resume', SID]]);
  });
  it('what cannot be answered is refused as before', async () => {
    const a = setup(null);
    expect(await a.spawn.act(SID, 'background', { trust: true })).toEqual({ ok: false, error: 'untrusted', message: REFUSED, folder: home });
    expect(await a.spawn.spawn({ cwd: folder, prompt: 'hi', trust: true })).toMatchObject({ ok: false, error: 'untrusted' });
  });
  it('reads the request strictly', () => {
    expect(readSpawnRequest({ cwd: '/x', prompt: 'p', trust: true })).toMatchObject({ trust: true });
    for (const trust of ['true', 1, {}, null, undefined]) expect(readSpawnRequest({ cwd: '/x', prompt: 'p', trust })).not.toHaveProperty('trust');
  });
});
