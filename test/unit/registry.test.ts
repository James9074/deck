import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionSummary } from '../../shared/types.ts';
import { silentLog } from '../../server/log.ts';
import { createRegistry, describeCall, Light, lineOf, mapState, parseAgents, parseJobState, sentence, tilde, type Registry, type RegistryOptions } from '../../server/claude/registry.ts';
import { createNames } from '../../server/claude/names.ts';
import type { Config } from '../../server/services.ts';

const FIXTURE = fileURLToPath(new URL('../fixtures/claude', import.meta.url));
const SID = (n: number): string => `abcdef${String(n).padStart(2, '0')}-0000-4000-8000-000000000000`;

/* ------------------------------------------------------------------- pure */

describe('claude agents', () => {
  it('reads rows, also after a warning, and drops what is not one', () => {
    const row = { pid: 5, id: 'abcdef01', cwd: '/w', kind: 'background', startedAt: 1, sessionId: SID(1), name: 'x', status: 'busy', state: 'working' };
    expect(parseAgents(`warning: [something] odd\n${JSON.stringify([row, { sessionId: '../../etc' }, null, 5])}\n`)).toHaveLength(1);
    expect(parseAgents(JSON.stringify([row]))![0]).toMatchObject({ sid: SID(1), id: 'abcdef01', pid: 5, state: 'working' });
    expect(parseAgents('')).toBeNull();
    expect(parseAgents('Error: nothing')).toBeNull();
    expect(parseAgents('[]')).toEqual([]);
  });
});

describe('state', () => {
  const bg = (o: object) => mapState({ kind: 'background', live: true, ...o });
  it('needs you only while the process says so', () => {
    expect(bg({ status: 'waiting', waitingFor: 'permission prompt', job: { state: 'blocked', tempo: 'blocked', needs: 'approve Bash: git push', inFlight: [] } })).toEqual({ state: 'needs', needs: { kind: 'permission', summary: 'approve Bash: git push' } });
    expect(mapState({ kind: 'background', live: false, waitingFor: 'permission prompt', job: { state: 'blocked', tempo: 'blocked', needs: 'approve Bash: x', inFlight: [] } })).toEqual({ state: 'stopped' });
  });
  it('a question has its options; state "working" with tempo "blocked" is one', () => {
    const questions = [{ question: 'Which?', options: [{ label: 'A' }] }];
    expect(bg({ status: 'waiting', waitingFor: 'input needed', job: { state: 'working', tempo: 'blocked', needs: 'Which?', questions, inFlight: [] } })).toEqual({ state: 'needs', needs: { kind: 'question', summary: 'Which?', questions } });
  });
  it('a last message that ends with a question is not a prompt', () => {
    expect(bg({ status: 'idle', job: { state: 'blocked', tempo: 'blocked', needs: 'Shall I go on?', inFlight: [] } }).state).toBe('idle');
    expect(bg({ status: undefined, job: { state: 'blocked', tempo: 'blocked', needs: 'Shall I go on?', inFlight: [] } }).state).toBe('idle');
    expect(bg({ status: undefined, job: { state: 'blocked', tempo: 'blocked', needs: 'approve Edit: a.c', inFlight: [] } }).state).toBe('needs');
  });
  it('an old "blocked" does not win over a process that went on', () => {
    expect(bg({ status: 'busy', job: { state: 'blocked', tempo: 'blocked', needs: 'approve Bash: x', inFlight: [] } }).state).toBe('working');
  });
  it('idle, done and failed background sessions', () => {
    expect(bg({ status: 'idle', job: { state: 'done', inFlight: [] } }).state).toBe('done');
    expect(bg({ status: 'idle', job: { state: 'failed', inFlight: [] } }).state).toBe('failed');
    expect(bg({ status: 'idle', job: { state: 'stopped', inFlight: [] } }).state).toBe('idle');
    expect(bg({ status: 'idle', cliState: 'done' }).state).toBe('done');
  });
  it('agents at work keep a quiet session working; a dev server does not', () => {
    expect(bg({ status: 'idle', job: { state: 'working', inFlight: ['local_workflow'] } }).state).toBe('working');
    expect(bg({ status: 'idle', job: { state: 'working', inFlight: ['local_bash', 'monitor'] } }).state).toBe('idle');
  });
  it('dark background sessions', () => {
    for (const [state, want] of [['done', 'done'], ['failed', 'failed'], ['stopped', 'stopped'], ['working', 'stopped'], ['blocked', 'stopped'], [undefined, 'stopped']]) expect(mapState({ kind: 'background', live: false, cliState: state }).state).toBe(want);
  });
  it('interactive and ended sessions', () => {
    expect(mapState({ kind: 'interactive', live: true, status: 'busy' }).state).toBe('working');
    expect(mapState({ kind: 'interactive', live: true, status: 'idle' }).state).toBe('idle');
    expect(mapState({ kind: 'interactive', live: true, status: 'waiting', waitingFor: 'permission prompt', pendingCall: 'Bash: make' })).toEqual({ state: 'needs', needs: { kind: 'permission', summary: 'approve Bash: make' } });
    expect(mapState({ kind: 'ended', live: false }).state).toBe('done');
    expect(mapState({ kind: 'ended', live: false, cutShort: true }).state).toBe('stopped');
    expect(mapState({ kind: 'ended', live: false, failed: true, cutShort: true }).state).toBe('failed');
  });
});

describe('words', () => {
  it('one plain sentence', () => {
    expect(sentence('## Done\n\nAll **14** tests pass. The rest follows.')).toBe('Done');
    expect(sentence('All **14** tests pass, see [this](http://x). The rest follows.')).toBe('All 14 tests pass, see this');
    expect(sentence('```js\nx()\n```\n- Fixed `mixer.c` at v1.2 today')).toBe('Fixed mixer.c at v1.2 today');
    expect(sentence('---\n| aa | bb |\n\nBoth are fine')).toBe('Both are fine');
    expect(sentence('')).toBe('');
    expect(sentence('x'.repeat(5000)).length).toBeLessThanOrEqual(160);
  });
  it('says what a prompt wants', () => {
    const l = (summary: string) => lineOf('needs', { kind: 'permission', summary }, undefined, undefined, 'background');
    expect(l('approve Bash: git push -u origin x')).toBe('Wants to run git push -u origin x');
    expect(l('approve Edit: /a/b/mixer.c')).toBe('Wants to edit mixer.c');
    expect(l('approve mcp__wiki__delete: doc')).toBe('Wants to use mcp__wiki__delete: doc');
    expect(lineOf('needs', { kind: 'question', summary: 'which color?' }, undefined, undefined, 'background')).toBe('Which color?');
  });
  it('a question in prose is the line of an idle session', () => {
    expect(lineOf('idle', undefined, { needs: 'shall I push?', detail: 'x', result: undefined }, undefined, 'background')).toBe('Shall I push?');
  });
  it('never has escape sequences or a second line', () => {
    expect(lineOf('working', undefined, { detail: 'a\u001b[31mb\nc', needs: undefined, result: undefined }, undefined, 'background')).toBe('Ab c');
  });
  it('calls in plain words', () => {
    expect(describeCall('Read', { file_path: '/a/mixer.c' })).toBe('Reading mixer.c');
    expect(describeCall('Bash', { command: 'cd /x && make -C fw size' })).toBe('Running make -C fw size');
    expect(describeCall('mcp__claude_ai_Gmail__search_threads', {})).toBe('Using Gmail: search threads');
    expect(describeCall('Odd\u001b[0mTool', undefined)).toBe('Using OddTool');
  });
  it('paths with ~', () => {
    expect(tilde('/home/ada/x', '/home/ada')).toBe('~/x');
    expect(tilde('/home/ada', '/home/ada')).toBe('~');
    expect(tilde('/home/adam/x', '/home/ada')).toBe('/home/adam/x');
  });
});

const ts = (n: number): string => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
const human = (n: number, text: string, o: object = {}): object => ({ parentUuid: null, type: 'user', message: { role: 'user', content: text }, uuid: `u${n}`, timestamp: ts(n), entrypoint: 'cli', cwd: '/w', gitBranch: 'main', promptSource: 'typed', origin: { kind: 'human' }, ...o });
const answer = (n: number, text: string, o: Record<string, unknown> = {}): object => ({ parentUuid: 'x', type: 'assistant', message: { role: 'assistant', id: `m${n}`, model: 'claude-opus-5-5', content: [{ type: 'text', text }], usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 }, ...(o.message as object ?? {}) }, uuid: `a${n}`, timestamp: ts(n), effort: 'high', cwd: '/w', gitBranch: 'main', ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'message')) });
const call = (n: number, id: string, name: string, input: object): object => answer(n, '', { message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (n: number, id: string): object => ({ parentUuid: 'x', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, uuid: `r${n}`, timestamp: ts(n) });
const ended = (n: number): object => ({ parentUuid: 'x', type: 'system', subtype: 'turn_duration', durationMs: 1000, uuid: `e${n}`, timestamp: ts(n) });
const light = (...rs: object[]): Light => { const l = new Light(); for (const r of rs) l.add(r as Record<string, unknown>); return l; };
describe('ultracode', () => {
  const said = (x: string) => ({ type: 'user', message: { role: 'user', content: `<local-command-stdout>${x}</local-command-stdout>` } }), att = (type: string) => ({ type: 'attachment', attachment: { type } });
  it('is what the records said last', () => {
    expect(light().ultra?.on).toBeUndefined(); expect(light(att('ultra_effort_enter')).ultra?.on).toBe(true); expect(light(att('ultra_effort_enter'), att('ultra_effort_exit')).ultra?.on).toBe(false);
    expect(light(said('Ultracode on (this session only): dynamic workflows on every task. Effort stays medium.')).ultra?.on).toBe(true);
    expect(light(said('Set effort level to high. Ultracode on (this session only): dynamic workflows on every task.')).ultra?.on).toBe(true);
    expect(light(att('ultra_effort_enter'), said('Ultracode off. Effort stays medium.')).ultra?.on).toBe(false);
    expect(light(att('ultra_effort_enter'), said('Cancelled'), { type: 'user', message: { role: 'user', content: 'Ultracode off' } }, { type: 'system', subtype: 'local_command', content: '<local-command-stdout>Kept effort level</local-command-stdout>' }).ultra?.on).toBe(true);
  });
  it('is on from the start of a session that was started with it', () => {
    const flags = (...respawnFlags: string[]) => parseJobState('x', { respawnFlags })!.flags.ultracode;
    expect([flags('--settings', '{"ultracode":true}'), flags('--settings', '{"ultracode": true, "a": 1}'), flags('--settings={"ultracode":true}'), flags('--settings', '{"ultracode":false}'), flags('--settings', '/x/settings.json'), flags()]).toEqual([true, true, true, undefined, undefined, undefined]);
  });
});

describe('a light look at a transcript', () => {
  it('model, tokens, effort, branch and the last words', () => {
    const l = light(human(1, 'go'), answer(2, 'one'), answer(3, 'two', { message: { model: 'fakemodel' } }), answer(4, 'three'), ended(5));
    expect(l.models).toEqual(['claude-opus-5-5', 'fakemodel']);
    expect([l.tokens, l.effort, l.branch, l.lastText, l.turnOpen]).toEqual([1110, 'high', 'main', 'three', false]);
  });
  it('when Claude last said something: not what Claude Code writes down afterwards, nor what the person sends', () => {
    const at = (n: number): number => Date.parse(ts(n)), turn = [human(1, 'go'), answer(2, 'one'), ended(3)];
    const recap = { type: 'system', subtype: 'away_summary', content: 'A recap', uuid: 'a', timestamp: ts(180) };
    expect(light(...turn, recap, { type: 'cost-state' }, { type: 'last-prompt' })).toMatchObject({ saidAt: at(2), lastTs: at(180) });
    expect(light(...turn, recap, human(200, 'and now this')).saidAt).toBe(at(2));
    expect(light(...turn, recap, human(200, 'and now this'), answer(201, 'two')).saidAt).toBe(at(201));
    expect(light(...turn, answer(300, 'API Error: limit', { isApiErrorMessage: true })).saidAt).toBe(at(300));
    expect(light(...turn, answer(400, 'a subagent', { isSidechain: true })).saidAt).toBe(at(2));
    expect(light(human(1, 'go')).saidAt).toBe(0);
  });
  it('an API error is not a model', () => {
    const l = light(human(1, 'go'), answer(2, 'one'), answer(3, 'API Error: limit', { isApiErrorMessage: true, message: { model: '<synthetic>', usage: { input_tokens: 0 } } }));
    expect([l.model, l.tokens, l.apiError]).toEqual(['claude-opus-5-5', 1110, 'API Error: limit']);
    l.add(answer(4, 'fine') as Record<string, unknown>);
    expect(l.apiError).toBeUndefined();
  });
  it('compaction resets the context', () => {
    expect(light(answer(1, 'x'), { parentUuid: null, type: 'system', subtype: 'compact_boundary', compactMetadata: { postTokens: 77 }, timestamp: ts(2) }).tokens).toBe(77);
  });
  it('a pending question and the call a permission prompt is about', () => {
    const q = light(human(1, 'go'), call(2, 't1', 'AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A', description: 'a' }] }] }));
    expect(q.question).toEqual([{ question: 'Which?', options: [{ label: 'A', description: 'a' }] }]);
    q.add(result(3, 't1') as Record<string, unknown>);
    expect(q.question).toBeUndefined();
    expect(light(human(1, 'go'), call(2, 't2', 'Bash', { command: 'git push' })).call).toBe('Bash: git push');
  });
  it('queued messages', () => {
    const q = (operation: string, content?: string, reason?: string): object => ({ type: 'queue-operation', operation, ...(content === undefined ? {} : { content }), ...(reason ? { reason } : {}), timestamp: ts(9) });
    expect(light(q('enqueue', 'a'), q('enqueue', 'b')).pending.length).toBe(2);
    expect(light(q('enqueue', 'a'), q('enqueue', 'b'), q('remove', 'b', 'absorbed_mid_turn')).pending).toEqual([{ text: 'a' }]);
    expect(light(q('enqueue', '<task-notification>x'), q('dequeue')).pending.length).toBe(0);
    expect(light(q('enqueue', 'a'), q('dequeue'), human(2, 'a', { promptSource: 'queued' })).pending.length).toBe(0);
    expect(light(q('enqueue', 'a'), q('enqueue', 'b'), q('popAll')).pending.length).toBe(0);
    expect(light(q('enqueue', 'lost'), human(2, 'new')).pending.length).toBe(0);
    const fired = human(2, 'check the backups', { isMeta: true, promptSource: 'system', turnOrigin: 'scheduled' }); // a scheduled task, as 2.1.330 writes it
    expect(light(q('enqueue', 'mine'), q('enqueue', 'check the backups'), q('dequeue'), fired).pending).toEqual([{ text: 'mine' }]);
    expect(light(q('enqueue'), q('remove', 'with an image', 'absorbed_mid_turn')).pending.length).toBe(0);
  });
  it('reports of agents are not messages the person queued', () => {
    const q = (operation: string, content?: string): object => ({ type: 'queue-operation', operation, ...(content === undefined ? {} : { content }), timestamp: ts(9) });
    const report = '<agent-message from="a1" to="main">\nDone.\n</agent-message>';
    expect(light(q('enqueue', report), q('dequeue')).pending).toEqual([]);
    expect(light(q('enqueue', 'mine'), q('enqueue', report), q('remove', report)).pending).toEqual([{ text: 'mine' }]);
    expect(light(q('enqueue'), q('enqueue', report), q('remove', report)).pending).toEqual([{ text: null }]); // one with an image stays
    // Queued as plain text, delivered as what it is.
    expect(light(q('enqueue', 'the report'), human(2, 'the report', { origin: { kind: 'peer' } })).pending).toEqual([]);
    expect(light(q('enqueue', 'the report'), human(2, 'Another session says: the report', { origin: { kind: 'coordinator', body: 'the report' } })).pending).toEqual([]);
    expect(light(q('enqueue', 'mine'), human(2, 'the report', { origin: { kind: 'peer' } })).pending).toEqual([{ text: 'mine' }]);
  });
  it('injected text is not a prompt', () => {
    const l = light(human(1, 'mine'), human(2, 'caveat', { isMeta: true }), human(3, 'report', { origin: { kind: 'peer' } }), human(4, '<task-notification><tool-use-id>t</tool-use-id><status>failed</status></task-notification>', { origin: { kind: 'task-notification' } }));
    expect([l.prompts, l.lastPrompt, [...l.failedAgents.keys()]]).toEqual([1, 'mine', ['t']]);
    const next = light(human(4, '<task-notification><tool-use-id>t</tool-use-id><status>failed</status></task-notification>', { origin: { kind: 'task-notification' } }), human(5, 'again please')); // what failed before one wrote again is not news
    expect([[...next.failedAgents], next.askedAt > 0, l.askedAt < next.askedAt]).toEqual([[], true, true]);
    const failed = human(4, '<task-notification><tool-use-id>t</tool-use-id><status>failed</status></task-notification>', { origin: { kind: 'task-notification' } }), queued = (n: number, o: object) => ({ type: 'attachment', attachment: { type: 'queued_command', ...o }, timestamp: ts(n) });
    const left = (...rs: object[]) => [...light(human(1, 'mine'), failed, ...rs).failedAgents.keys()];
    expect([left(queued(5, { prompt: 'ok, leave that one', origin: { kind: 'human' } })), left(queued(5, { prompt: [{ type: 'image' }] })), left(human(5, '<command-message>code-review</command-message>'))]).toEqual([[], [], []]); // written while it worked, or a skill
    expect([left(queued(5, { prompt: 'a report', origin: { kind: 'peer' } })), left(queued(5, { prompt: 'x', isMeta: true })), left(queued(5, { prompt: ' ' })), left(human(5, '<command-name>/effort</command-name>')), left(queued(3, { prompt: 'typed before it failed' }))]).toEqual([['t'], ['t'], ['t'], ['t'], ['t']]);
  });
  it('odd records do no harm', () => {
    const l = light({}, { type: 'assistant' }, { type: 'user' }, { type: 'attachment' }, { type: 'user', message: { content: 5 } }, { type: 'assistant', message: { content: 'x', model: 7 } }, { type: 'queue-operation' }, { type: 'custom-title', customTitle: 4 });
    expect(l.model).toBeUndefined();
  });
});

describe('state.json', () => {
  it('flags, fan and questions, whatever is missing', () => {
    expect(parseJobState('x', { sessionId: SID(1), respawnFlags: ['--model', 'claude-opus-5-5', '--permission-mode=auto'], fan: [{ id: 'a1', kind: 'agent', startedAt: 5, failed: true, doneAt: 6 }, null], inFlight: null, block: { questions: [{ question: 'Q', options: [{ label: 'A' }, {}] }, {}] } }))
      .toMatchObject({ flags: { model: 'claude-opus-5-5', permissionMode: 'auto' }, fan: [{ id: 'a1', done: true, failed: true }], inFlight: [], questions: [{ question: 'Q', options: [{ label: 'A' }] }] });
    expect(parseJobState('x', null)).toBeNull();
    expect(parseJobState('x', {})).toMatchObject({ id: 'x', fan: [], inFlight: [] });
  });
});

/* -------------------------------------------------------------- whole list */

let root: string, claudeDir: string, regs: Registry[];
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'registry-'))); claudeDir = join(root, 'claude'); mkdirSync(claudeDir, { recursive: true }); regs = []; });
afterEach(() => { for (const r of regs) r.stop(); rmSync(root, { recursive: true, force: true }); });

const config = (o: Partial<Config> = {}): Config => ({ hostId: 'box', hostName: 'Box', bind: '127.0.0.1', port: 0, token: '', allowedHosts: [], dataDir: join(root, 'data'), configDir: join(root, 'config'), claudeDir, claudeBin: 'claude', home: '/home/ada', peers: [], build: { sha: 'x', builtAt: 0, client: 'x', protocol: 1 }, clientDir: '', ...o });
const make = (o: RegistryOptions, c: Partial<Config> = {}): Registry => { const r = createRegistry(config(c), silentLog, { watch: false, tickMs: 60_000, alive: () => true, ...o }); regs.push(r); return r; };
const put = (file: string, text: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const lines = (rs: object[]): string => rs.map(r => JSON.stringify(r) + '\n').join('');
const transcript = (sid: string, rs: object[], slug = '-w'): string => { const f = join(claudeDir, 'projects', slug, `${sid}.jsonl`); put(f, lines(rs)); return f; };
const by = (r: Registry, sid: string): SessionSummary | undefined => r.get(sid);

describe('the list, from the fixtures', () => {
  const rows = [
    { pid: 999901, id: '5e11ab1e', cwd: '/home/ada/tidepool/.claude/worktrees/storm', kind: 'background', startedAt: 1795182491800, sessionId: '5e11ab1e-0000-4000-8000-00000000000a', name: 'Tide charts', status: 'busy', state: 'working' },
    { pid: 999902, id: 'c0ffee00', cwd: '/home/ada/harbor', kind: 'background', startedAt: 1795182491800, sessionId: 'c0ffee00-0000-4000-8000-00000000000c', name: 'harbor-page', status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' },
    { pid: 999903, id: 'd1ce0000', cwd: '/home/ada/harbor', kind: 'background', startedAt: 1795182491800, sessionId: 'd1ce0000-0000-4000-8000-00000000000d', name: 'harbor-color', status: 'waiting', state: 'working', waitingFor: 'input needed' },
    { pid: 999904, cwd: '/home/ada/harbor', kind: 'interactive', startedAt: 1795182491800, sessionId: 'e66e66e6-0000-4000-8000-00000000000e', name: 'ada-74', status: 'idle' },
  ];
  beforeEach(() => { cpSync(FIXTURE, claudeDir, { recursive: true }); });

  it('live sessions', async () => {
    const r = make({ run: async () => JSON.stringify(rows) });
    await r.start();
    const main = by(r, rows[0]!.sessionId)!;
    expect(main).toMatchObject({ shortId: '5e11ab1e', host: 'box', kind: 'background', state: 'working', name: 'Tide charts', cwdDisplay: '~/tidepool/.claude/worktrees/storm', attachable: true, pid: 999901, version: '2.1.330', queued: 1, line: 'Building the print version; coast survey running' });
    expect(main.model).toEqual({ id: 'claude-madeup-1', label: 'Madeup' });
    expect(main.agents).toEqual({ running: 4, failed: 0, total: 13 }); // one failed in a run that is over, one before the last message
    expect(main.workflows).toEqual({ running: 1, total: 3 });
    expect(by(r, rows[1]!.sessionId)).toMatchObject({ state: 'needs', line: 'Wants to run git push -u origin harbor-page', needs: { kind: 'permission', summary: 'approve Bash: git push -u origin harbor-page' } });
    expect(by(r, rows[2]!.sessionId)).toMatchObject({ state: 'needs', needs: { kind: 'question', questions: [{ question: 'Which color should the water be?' }] } });
    // A derived name is worse than the title Claude gave it.
    expect(by(r, rows[3]!.sessionId)).toMatchObject({ kind: 'interactive', state: 'idle', name: 'tide-chart-fixes', attachable: false });
    expect(r.list().map(s => s.state).slice(0, 3).sort()).toEqual(['needs', 'needs', 'working']);
  });

  it('a script run is not a session, while it runs and in the moment after', async () => {
    const sid = '77777777-0000-4000-8000-000000000001', run = { pid: 999977, cwd: '/home/ada', kind: 'interactive', startedAt: Date.now(), sessionId: sid, name: 'ada-e3', status: 'busy' }, file = join(claudeDir, 'sessions', '999977.json');
    let listed: object[] = rows, asked = 0; const r = make({ run: async () => { asked++; return JSON.stringify(listed); } });
    await r.start(); const before = r.list().map(s => s.sid);
    put(file, JSON.stringify({ ...run, entrypoint: 'sdk-cli', nameSource: 'derived', updatedAt: Date.now() })); listed = [...rows, run]; // `claude -p "/usage"`, which the deck runs to read the limits
    await r.refresh(); expect(r.list().map(s => s.sid)).toEqual(before);
    rmSync(file); await r.refresh(); expect(r.list().map(s => s.sid)).toEqual(before); // the CLI still has it
    for (const entrypoint of ['cli', 'claude-vscode']) { put(file, JSON.stringify({ ...run, entrypoint, n: entrypoint })); await r.refresh(); expect(by(r, sid), entrypoint).toMatchObject({ kind: 'interactive', name: 'ada-e3' }); } // the same conversation, continued by a person
    put(file, JSON.stringify({ ...run, kind: 'bg', entrypoint: 'sdk-cli' })); await r.refresh(); expect(by(r, sid)).toBeDefined(); expect(asked).toBeGreaterThan(0);
  });

  it('a menu that the deck has open itself is nothing to do for a person', async () => {
    const r = make({ run: async () => JSON.stringify(rows) }), sid = rows[0]!.sessionId, idle = rows[3]!.sessionId;
    const says = async (status: string, waitingFor?: string): Promise<void> => {
      for (const pid of [999901, 999904]) { const f = join(claudeDir, 'sessions', `${pid}.json`), { waitingFor: _, ...x } = JSON.parse(readFileSync(f, 'utf8')); writeFileSync(f, JSON.stringify({ ...x, status, ...(waitingFor ? { waitingFor } : {}), n: Math.random() })); }
      await r.refresh();
    };
    await r.start(); const was = [by(r, sid)!.line, by(r, idle)!.line];
    r.menu!(sid, 60_000); r.menu!(idle, 60_000); await says('waiting', 'dialog open');
    expect([by(r, sid)!.state, by(r, idle)!.state, by(r, sid)!.needs, by(r, sid)!.line, by(r, idle)!.line]).toEqual(['working', 'idle', undefined, ...was]);
    await says('waiting', 'permission prompt'); expect([by(r, sid)!.state, by(r, idle)!.state]).toEqual(['needs', 'needs']); // a question is one, whatever the deck does
    await says('busy'); r.menu!(sid, 0); r.menu!(idle, 0); await says('waiting', 'dialog open'); expect([by(r, sid)!.state, by(r, idle)!.state]).toEqual(['needs', 'needs']); // one that a person opened, or that stayed
  });

  it('the same sessions without processes: nothing needs you and nothing runs', async () => {
    const dark = rows.map(({ pid: _p, status: _s, waitingFor: _w, ...x }) => x).filter(x => x.id);
    const r = make({ run: async () => JSON.stringify(dark), alive: () => false });
    await r.start();
    for (const s of r.list()) { expect(['stopped', 'done']).toContain(s.state); expect(s.attachable).toBe(false); expect(s.pid).toBeUndefined(); expect(s.needs).toBeUndefined(); expect(s.queued).toBe(0); expect(s.agents.running + s.workflows.running).toBe(0); }
    expect(by(r, rows[0]!.sessionId)).toMatchObject({ kind: 'background', state: 'stopped', agents: { failed: 0, total: 13 } });
    expect(by(r, rows[3]!.sessionId)).toMatchObject({ kind: 'ended', state: 'done' });
  });

  it('without the CLI it shows what the files say, and never opens a key', async () => {
    const key = join(claudeDir, 'sessions', '999901.0000.key');
    try { execFileSync('mkfifo', [key]); chmodSync(key, 0o600); } catch { writeFileSync(key, 'x'); } // reading it would hang
    const r = make({ run: async () => { throw new Error('not installed'); } });
    await r.start();
    expect(by(r, rows[0]!.sessionId)).toMatchObject({ state: 'working', kind: 'background', shortId: '5e11ab1e' });
    expect(by(r, rows[2]!.sessionId)).toMatchObject({ state: 'needs' });
    expect(by(r, rows[3]!.sessionId)).toMatchObject({ kind: 'interactive' });
  });
});

describe('ended sessions', () => {
  it('are recent, asked something, and were not scripts or removed background sessions', async () => {
    transcript(SID(1), [human(1, 'fix the mixer'), answer(2, 'Fixed the mixer. It was late.'), ended(3)]);
    transcript(SID(2), [human(1, 'cut off'), call(2, 't', 'Bash', { command: 'make' })]);
    transcript(SID(3), [human(1, 'sdk', { entrypoint: 'sdk-py' }), answer(2, 'x')]);
    transcript(SID(4), [human(1, 'bg', { sessionKind: 'bg' }), answer(2, 'x')]);
    transcript(SID(5), [{ type: 'mode', mode: 'normal' }]);
    transcript(SID(6), [human(1, 'moved on'), { type: 'continued-in', continuedInSessionId: SID(1) }]);
    utimesSync(transcript(SID(7), [human(1, 'old'), answer(2, 'x')]), new Date(), new Date(Date.now() - 15 * 86_400_000));
    put(join(claudeDir, 'projects', '-w', 'not-a-session.jsonl'), 'x');
    const r = make({ run: async () => '[]', alive: () => false });
    await r.start();
    expect(r.list().map(s => s.sid).sort()).toEqual([SID(1), SID(2)]);
    expect(by(r, SID(1))).toMatchObject({ kind: 'ended', state: 'done', name: 'fix the mixer', line: 'Fixed the mixer', cwd: '/w', branch: 'main', contextTokens: 1110, contextPct: 1, attachable: false, host: 'box' });
    expect(by(r, SID(2))).toMatchObject({ kind: 'ended', state: 'stopped', line: 'Running make' });
  });

  it('one that was continued is hidden once anything was said over there, not before', async () => {
    const moved = (n: number, to: number): void => { transcript(SID(n), [human(1, `first ${n}`), answer(2, 'x'), { type: 'continued-in', continuedInSessionId: SID(to) }]); };
    moved(1, 11); // a job that has no transcript
    moved(2, 12); transcript(SID(12), [{ type: 'mode', mode: 'normal' }, { parentUuid: null, type: 'attachment', attachment: { type: 'environment' }, uuid: 'x', timestamp: ts(3) }]); // one in which nothing was asked
    moved(3, 13); transcript(SID(13), [human(4, 'go on'), answer(5, 'x'), ended(6)]);
    moved(4, 14); // gone altogether
    const job = (n: number): object => ({ id: `abcdef${n}`, cwd: '/w', kind: 'background', startedAt: 1, sessionId: SID(n), name: 'n', state: 'done' });
    const r = make({ run: async () => JSON.stringify([job(11), job(12), job(13)]), alive: () => false });
    await r.start();
    expect(r.list().filter(s => s.kind === 'ended').map(s => s.sid).sort()).toEqual([SID(1), SID(2), SID(4)]);
    expect(by(r, SID(1))).toMatchObject({ name: 'first 1', model: { label: 'Opus 5.5' }, contextTokens: 1110 });
    expect(by(r, SID(13))).toMatchObject({ kind: 'background' });
  });

  it('a long last turn hides neither the session nor its given name', async () => {
    const turn = (from: number): object[] => Array.from({ length: 230 }, (_, i) => [call(from + i, `t${i}`, 'Bash', { command: 'make' }), result(from + i, `t${i}`)]).flat();
    const hooks = Array.from({ length: 45 }, (_, i) => ({ parentUuid: null, type: 'attachment', attachment: { type: 'hook_success' }, uuid: `h${i}`, timestamp: ts(0), entrypoint: 'cli', cwd: '/w' }));
    transcript(SID(1), [...hooks, human(1, 'after many hooks'), ...turn(2)]);
    transcript(SID(2), [human(1, 'go'), { type: 'custom-title', customTitle: 'What I called it' }, { type: 'ai-title', aiTitle: 'AI made title' }, ...turn(2)]);
    transcript(SID(3), [human(1, 'go'), { type: 'agent-name', agentName: 'harbor-crew' }, { type: 'ai-title', aiTitle: 'AI made title' }, ...turn(2)]);
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(5 << 20) } };
    transcript(SID(4), [human(1, '', { message: { role: 'user', content: [{ type: 'text', text: 'look at this' }, picture] } }), ...turn(2)]);
    const r = make({ run: async () => '[]', alive: () => false });
    await r.start();
    expect([1, 2, 3, 4].map(n => by(r, SID(n))?.name)).toEqual(['after many hooks', 'What I called it', 'harbor-crew', 'look at this']);
  });

  it('a last line bigger than what is looked at leaves the model and the last words known', async () => {
    const big = { ...result(4, 't1'), toolUseResult: { stdout: Array.from({ length: 120_000 }, (_, i) => `line ${i} of what a command printed, one among a great many of them`).join('\n') } };
    transcript(SID(1), [human(1, 'print it all'), answer(2, 'Printing now.'), call(3, 't1', 'Bash', { command: 'cat everything' }), big]);
    expect(JSON.stringify(big).length).toBeGreaterThan(6 << 20);
    const r = make({ run: async () => '[]', alive: () => false });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ model: { label: 'Opus 5.5' }, contextTokens: 1110, state: 'stopped', line: 'Printing now', name: 'print it all' });
  });

  it('has the name given in the deck at once, beside Claude’s own, until someone types /rename there', async () => {
    const file = transcript(SID(1), [human(1, 'go'), answer(2, 'x'), { type: 'ai-title', aiTitle: 'Made up' }]), names = createNames(claudeDir, silentLog);
    const r = make({ run: async () => '[]', alive: () => false, names }), more = async (...recs: object[]): Promise<void> => { appendFileSync(file, recs.map(x => JSON.stringify(x) + '\n').join('')); for (let i = 0; i < 3; i++) { await new Promise(f => setTimeout(f, 40)); await r.refresh(); } };
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ name: 'Made up' }); expect(by(r, SID(1))).not.toHaveProperty('claudeName');
    names.set(SID(1), 'Mine'); await r.refresh();
    expect(by(r, SID(1))).toMatchObject({ name: 'Mine', claudeName: 'Made up' });
    await more({ type: 'custom-title', customTitle: 'An old title' }, { type: 'agent-name', agentName: 'An old title' }); // written when it is resumed
    expect(by(r, SID(1))).toMatchObject({ name: 'Mine' });
    names.set(SID(1), null); await r.refresh();
    expect(by(r, SID(1))).not.toHaveProperty('claudeName');
  });

  it('a /rename typed in Claude after it is the name, the first one as well', async () => {
    const file = transcript(SID(1), [human(1, 'go'), answer(2, 'x'), { type: 'ai-title', aiTitle: 'Made up' }]), names = createNames(claudeDir, silentLog);
    names.set(SID(1), 'Mine');
    appendFileSync(file, [{ type: 'system', subtype: 'local_command', content: '<command-name>/rename</command-name><command-args>Typed</command-args>', timestamp: new Date(Date.now() + 1000).toISOString() }, { type: 'system', subtype: 'local_command', content: '<local-command-stdout>Session renamed to: Typed there</local-command-stdout>', timestamp: new Date(Date.now() + 1000).toISOString() }, { type: 'custom-title', customTitle: 'Typed there' }].map(x => JSON.stringify(x) + '\n').join(''));
    const r = make({ run: async () => '[]', alive: () => false, names });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ name: 'Typed there' }); expect(names.of(SID(1))).toBeUndefined();
  });

  it('the name goes along to the session it was continued as', async () => {
    const names = createNames(claudeDir, silentLog);
    transcript(SID(1), [human(1, 'first'), answer(2, 'x'), { type: 'continued-in', continuedInSessionId: SID(2) }]); transcript(SID(2), [human(4, 'go on'), answer(5, 'x'), ended(6)]);
    names.set(SID(1), 'Mine');
    const r = make({ run: async () => '[]', alive: () => false, names });
    await r.start(); await r.refresh();
    expect(r.list().map(s => [s.sid, names.of(s.sid)])).toEqual([[SID(2), 'Mine']]);
  });

  it('one that is kept is listed however long ago it ended, and first when there are too many', async () => {
    const old = new Date(Date.now() - 40 * 86_400_000), keep = (sid: string): boolean => sid === SID(99);
    utimesSync(transcript(SID(99), [human(1, 'long ago'), answer(2, 'x'), ended(3)]), old, old);
    utimesSync(transcript(SID(98), [human(1, 'as long ago'), answer(2, 'x'), ended(3)]), old, old);
    for (let i = 0; i < 70; i++) utimesSync(transcript(SID(i), [human(1, `prompt ${i}`), answer(2, 'x'), ended(3)]), new Date(), new Date(Date.now() - i * 60_000));
    const r = make({ run: async () => '[]', alive: () => false, keep });
    await r.start();
    expect([!!by(r, SID(99)), !!by(r, SID(98)), r.list().length]).toEqual([true, false, 60]);
  });

  it('what is noted about one stays while it is looked at again', async () => {
    let at = Date.now();
    transcript(SID(1), [human(1, 'go'), answer(2, 'x'), ended(3)]);
    const r = make({ run: async () => '[]', alive: () => false, now: () => at });
    await r.start(); r.annotate(SID(1), { archivedAt: 5 });
    for (let i = 0; i < 3; i++) { await r.refresh(); expect(by(r, SID(1))?.archivedAt).toBe(5); }
    at += 40_000; await r.refresh();
    expect(by(r, SID(1))?.archivedAt).toBe(5);
  });

  it('at most 60, the newest', async () => {
    for (let i = 0; i < 70; i++) utimesSync(transcript(SID(i), [human(1, `prompt ${i}`), answer(2, 'x'), ended(3)]), new Date(), new Date(Date.now() - i * 60_000));
    const r = make({ run: async () => '[]', alive: () => false });
    await r.start();
    expect(r.list().length).toBe(60);
    expect(by(r, SID(0))).toBeDefined();
    expect(by(r, SID(69))).toBeUndefined();
  });

  it('a background session that was removed does not come back, also after a restart', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'x'), ended(3)]);
    let rows: object[] = [{ id: 'abcdef01', cwd: '/w', kind: 'background', startedAt: 1, sessionId: SID(1), name: 'n', state: 'done' }];
    const r = make({ run: async () => JSON.stringify(rows), alive: () => false });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ kind: 'background', state: 'done' });
    rows = [];
    await r.refresh();
    expect(by(r, SID(1))).toBeUndefined();
    const again = make({ run: async () => '[]', alive: () => false });
    await again.start();
    expect(again.list()).toEqual([]);
  });
});

describe('staying current', () => {
  const row = (o: object = {}): object => ({ pid: 4242, id: 'abcdef01', cwd: '/w', kind: 'background', startedAt: 1, sessionId: SID(1), name: 'n', status: 'busy', state: 'working', ...o });

  it('reads only what was added to a transcript; a truncated one is read again', async () => {
    const f = transcript(SID(1), [human(1, 'go'), answer(2, 'first words here')]);
    let reads = 0;
    const { tailHelpers } = await import('../../server/claude/tail.ts');
    const tail = { ...tailHelpers, read: (file: string, o: Parameters<typeof tailHelpers.read>[1]) => { reads += 1; expect(o.from).toBeGreaterThan(0); return tailHelpers.read(file, o); } };
    const r = make({ run: async () => JSON.stringify([row()]), tail });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ contextTokens: 1110, model: { label: 'Opus 5.5' } });
    appendFileSync(f, lines([answer(5, 'second words', { message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 5 } } })]));
    await r.refresh();
    expect(by(r, SID(1))).toMatchObject({ contextTokens: 5, model: { label: 'Sonnet 5.5' }, models: [{ label: 'Sonnet 5.5' }, { label: 'Opus 5.5' }] });
    expect(reads).toBe(1);
    appendFileSync(f, JSON.stringify(answer(6, 'half a line')).slice(0, 40)); // a partial last line
    await r.refresh();
    expect(by(r, SID(1))).toMatchObject({ contextTokens: 5 });
    truncateSync(f, 0);
    appendFileSync(f, lines([human(1, 'new'), answer(2, 'x', { message: { usage: { input_tokens: 3 } } })]));
    await r.refresh();
    expect(by(r, SID(1))).toMatchObject({ contextTokens: 3 });
  });

  it('says whether Remote Control is on, once a new session had the time for it', async () => {
    const see = async (o: object, live = true, local?: object): Promise<boolean | undefined> => {
      put(join(claudeDir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: SID(1), kind: 'bg', status: 'idle', jobId: 'abcdef01', startedAt: Date.now() - 60_000, ...o }));
      const r = make({ run: async () => JSON.stringify([live ? row() : row({ pid: undefined, status: undefined })]), alive: () => live, ...(local ? { local: { see: () => local } as unknown as RegistryOptions['local'] } : {}) });
      await r.start();
      expect(by(r, SID(1))).toBeDefined();
      return by(r, SID(1))!.remote;
    };
    transcript(SID(1), [human(1, 'go'), answer(2, 'x')]);
    expect(await see({ bridgeSessionId: 'session_01' })).toBe(true);
    for (const bridgeSessionId of [undefined, null, '']) expect(await see({ bridgeSessionId }), String(bridgeSessionId)).toBe(false);
    expect(await see({ startedAt: Date.now() - 1000 })).toBeUndefined(); // it may come on any moment
    for (const procStart of ['42041', '43375505']) expect(await see({ procStart }), procStart).toBe(false); // clock ticks, on Linux: not the year 42041
    expect(await see({ startedAt: Date.now() - 1000, bridgeSessionId: 'session_01' })).toBe(true);
    expect(await see({ bridgeSessionId: 'session_01' }, false)).toBeUndefined(); // it sleeps
    expect(await see({}, true, { label: 'Local' })).toBeUndefined(); // not with Claude at all
  });

  it('finds models used long before the part it reads', async () => {
    const filler = Array.from({ length: 1500 }, (_, i) => answer(10 + i, 'x'.repeat(900)));
    transcript(SID(1), [human(1, 'go'), answer(2, 'x', { message: { model: 'claude-haiku-5' } }), ...filler]);
    const r = make({ run: async () => JSON.stringify([row()]) });
    await r.start();
    for (let i = 0; i < 100 && (by(r, SID(1))?.models?.length ?? 0) < 2; i++) { await new Promise(x => setTimeout(x, 20)); await r.refresh(); }
    expect(by(r, SID(1))!.models!.map(m => m.label)).toEqual(['Opus 5.5', 'Haiku 5']);
  });

  it('knows how big the window is, however long ago that was said', async () => {
    const said = (n: number, modelId: string): object => ({ parentUuid: 'x', isSidechain: false, attachment: { type: 'model', identity: { modelId, marketingName: 'Odd' }, text: 'You are powered by' }, type: 'attachment', uuid: `s${n}`, timestamp: ts(n) });
    const full = (n: number): object => answer(n, 'x', { message: { model: 'claude-odd-9', usage: { input_tokens: 170_000 } } });
    const many = (from: number): object[] => Array.from({ length: 460 }, (_, i) => full(from + i));
    transcript(SID(1), [human(1, 'go'), said(2, 'claude-odd-9[1m]'), full(3), ...many(10)]); // at the start
    transcript(SID(2), [human(1, 'go'), said(2, 'claude-odd-9'), ...many(10), said(600, 'claude-odd-9[1m]'), ...many(700)]); // in the middle
    transcript(SID(3), [human(1, 'go'), said(2, 'claude-odd-9[1m]'), ...many(10), said(600, 'claude-odd-9'), full(601)]); // at the end
    const row3 = (n: number): object => row({ id: `abcdef0${n}`, sessionId: SID(n) });
    const r = make({ run: async () => JSON.stringify([1, 2, 3].map(row3)) });
    await r.start();
    for (let i = 0; i < 100 && by(r, SID(2))?.contextPct !== 17; i++) { await new Promise(x => setTimeout(x, 20)); await r.refresh(); }
    expect([1, 2, 3].map(n => by(r, SID(n))?.contextPct)).toEqual([17, 17, 85]);
  });

  it('counts of agents follow a session that was woken', async () => {
    // Somebody looked at it while it was dark; three agents started since.
    const agent = (n: number): string => `a${String(n).padStart(16, '0')}`;
    const { createHistory } = await import('../../server/claude/history.ts');
    const { createMedia } = await import('../../server/claude/media.ts');
    const { createLiveness } = await import('../../server/claude/paths.ts');
    transcript(SID(1), [human(1, 'go'), answer(2, 'x'), ended(3)]);
    const media = createMedia(config(), silentLog), h = createHistory(config(), silentLog, media, { liveness: createLiveness(claudeDir, { alive: () => false, startTimes: async () => new Map(), pollMs: 50 }) });
    try { expect((await h.agents(SID(1))).agents).toEqual([]); } finally { h.stop(); await media.stop(); }
    for (let n = 1; n <= 3; n++) put(join(claudeDir, 'projects', '-w', SID(1), 'subagents', `agent-${agent(n)}.jsonl`), lines([{ ...human(1, 'task'), isSidechain: true, agentId: agent(n) }]));
    put(join(claudeDir, 'jobs', 'abcdef01', 'state.json'), JSON.stringify({ sessionId: SID(1), state: 'working', fan: [1, 2, 3].map(n => ({ id: agent(n), kind: 'agent', startedAt: 5 })) }));
    const r = make({ run: async () => JSON.stringify([row()]) });
    await r.start();
    expect(by(r, SID(1))!.agents).toEqual({ running: 3, failed: 0, total: 3 });
  });

  it('a terminal session that was resumed does not show what ran before as running', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'x')]);
    const dir = join(claudeDir, 'projects', '-w', SID(1), 'subagents', 'workflows', 'wf_0001'), agent = `a${'1'.padStart(16, '0')}`;
    const files = { [join(dir, 'journal.jsonl')]: lines([{ type: 'started', key: 'k', agentId: agent, label: 'one' }]), [join(dir, `agent-${agent}.jsonl`)]: lines([{ ...human(1, 'task'), isSidechain: true, agentId: agent }]) };
    for (const [f, text] of Object.entries(files)) { put(f, text); utimesSync(f, new Date(), new Date(Date.now() - 86_400_000)); }
    put(join(claudeDir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: SID(1), kind: 'interactive', status: 'idle', startedAt: Date.now() - 60_000 }));
    const r = make({ run: async () => JSON.stringify([row({ kind: 'interactive', id: undefined, status: 'idle', state: undefined })]) });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ kind: 'interactive', state: 'idle', agents: { running: 0, total: 1 }, workflows: { running: 0, total: 1 } });
  });

  it('knows about ultracode however long ago it was said, and that a new process has forgotten it', async () => {
    const iso = (t: number): string => new Date(t).toISOString(), now = Date.now(), T = now - 3_600_000;
    const att = (type: string, t: number) => ({ parentUuid: 'p', isSidechain: false, attachment: { type, reminderType: 'full' }, type: 'attachment', uuid: 'u', timestamp: iso(t) });
    const said = (x: string, t: number) => ({ parentUuid: 'p', isSidechain: false, type: 'user', message: { role: 'user', content: `<local-command-stdout>${x}</local-command-stdout>` }, uuid: 'u', timestamp: iso(t) });
    const much = Array.from({ length: 600 }, (_, i) => answer(T / 1000 + 10 + i, 'x'.repeat(200)));
    const proc = (startedAt: number): void => put(join(claudeDir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: SID(1), kind: 'bg', status: 'idle', startedAt, jobId: '00000001' }));
    const flags = (...respawnFlags: string[]): void => put(join(claudeDir, 'jobs', '00000001', 'state.json'), JSON.stringify({ sessionId: SID(1), respawnFlags, createdAt: iso(T - 1000) }));
    const see = async (want: boolean | undefined, live = true): Promise<boolean | undefined> => {
      const r = make({ run: async () => JSON.stringify(live ? [row({ id: '00000001', pid: 4242 })] : [row({ id: '00000001', pid: undefined, status: undefined })]), alive: () => live });
      await r.start();
      for (let i = 0; i < 30 && (i < 12 || by(r, SID(1))?.ultracode !== want); i++) { await new Promise(x => setTimeout(x, 20)); await r.refresh(); } // what is far back is found after a moment
      return by(r, SID(1))?.ultracode;
    };
    flags(); proc(T - 5000);
    transcript(SID(1), [human(T / 1000, 'go'), att('ultra_effort_enter', T), ...much]); expect(await see(true)).toBe(true); // six hundred records ago
    proc(now); expect(await see(undefined)).toBeUndefined(); // another process
    expect(await see(undefined, false)).toBeUndefined(); // none
    flags('--settings', '{"ultracode":true}'); expect(await see(true, false)).toBe(true); // the next one starts with it
    proc(T - 5000); transcript(SID(1), [human(T / 1000, 'go'), att('ultra_effort_enter', T), said('Ultracode off. Effort stays high.', T + 5000), ...much]); expect(await see(undefined)).toBeUndefined(); // it was started with it, and it was turned off
    transcript(SID(1), [human(T / 1000, 'go'), said('I said: "attachment":{"type":"ultra_effort_enter"}', T), ...much]); flags(); expect(await see(undefined)).toBeUndefined(); // words are no record
  }, 30_000);

  it('knows one at OpenRouter, whose models keep their names', async () => {
    const job = (n: number, model: string) => put(join(claudeDir, 'jobs', `0000000${n}`, 'state.json'), JSON.stringify({ sessionId: SID(n), respawnFlags: ['--bare', '--settings', '/d/openrouter/x.json', '--model', model], createdAt: new Date().toISOString() }));
    job(1, 'z-ai/glm-5.3');
    const r = make({ run: async () => JSON.stringify([row({ id: '00000001' })]), local: { see: () => ({ context: 200_000, via: 'openrouter' as const }) } });
    await r.refresh(); const a = by(r, SID(1))!; expect([a.local, a.via, a.contextSize, a.model?.label === 'Local', a.canSwap]).toEqual([true, 'openrouter', 200_000, false, undefined]);
    const n = make({ run: async () => JSON.stringify([row({ id: '00000001' })]), local: { see: () => ({ context: 200_000, via: 'openrouter' as const, model: 'qwen/qwen4-max', swap: true as const }) } }); await n.refresh(); expect([by(n, SID(1))!.model?.id, by(n, SID(1))!.canSwap]).toEqual(['qwen/qwen4-max', true]); // what it is on now, not what it was started for
    const l = make({ run: async () => JSON.stringify([row({ id: '00000001' })]), local: { see: () => ({ label: 'Mine' }) } }); await l.refresh(); expect([by(l, SID(1))!.via, by(l, SID(1))!.model?.label]).toEqual([undefined, 'Mine']);
  });
  it('knows a local session by what it was started with, and its context from there', async () => {
    const seen: unknown[] = [], see = (s: { sid: string; flags?: object; models: readonly string[] }) => { seen.push(s); return s.sid === SID(1) ? { context: 32_768 } : undefined; };
    put(join(claudeDir, 'jobs', '00000001', 'state.json'), JSON.stringify({ sessionId: SID(1), respawnFlags: ['--bare', '--settings', '/h/local.json', '--model=local', '--allow-dangerously-skip-permissions'], createdAt: new Date().toISOString() }));
    transcript(SID(1), [human(1, 'go'), answer(2, 'x')]); transcript(SID(2), [human(1, 'go'), answer(2, 'x')]);
    const r = make({ run: async () => JSON.stringify([row({ id: '00000001' }), { ...row({ id: '00000002' }), sessionId: SID(2) }]), local: { see } });
    await r.start();
    const a = by(r, SID(1))!, b = by(r, SID(2))!; expect([a.local, a.canRip, a.contextSize, b.local, b.canRip, b.contextSize]).toEqual([true, true, 32_768, undefined, undefined, undefined]);
    const rip = (...respawnFlags: string[]) => parseJobState('x', { respawnFlags })!.flags.rip; expect([rip('--dangerously-skip-permissions'), rip('--permission-mode', 'bypassPermissions'), rip('--permission-mode', 'manual'), rip('--name', 'x')]).toEqual([true, true, undefined, undefined]);
    expect(a.contextPct).toBe(Math.min(100, Math.round((a.contextTokens! / 32_768) * 100))); expect(b.contextPct).toBe(Math.round((b.contextTokens! / 200_000) * 100));
    expect(seen.find(s => (s as { sid: string }).sid === SID(1))).toMatchObject({ flags: { settings: '/h/local.json', bare: true, model: 'local' }, models: a.models!.map(m => m.id) });
  });

  it('never runs the CLI twice at once', async () => {
    let now = 0, most = 0;
    const r = make({ run: async () => { most = Math.max(most, ++now); await new Promise(x => setTimeout(x, 20)); now--; return '[]'; } });
    const start = r.start();
    await Promise.all([start, r.refresh(), r.refresh(), r.refresh()]);
    expect(most).toBe(1);
  });

  it('an idle list costs few CLI runs', async () => {
    let t = 1_000_000;
    const r = make({ run: async () => '[]', now: () => t, tickMs: 20 });
    await r.start();
    for (let i = 0; i < 20; i++) { t += 1000; await new Promise(x => setTimeout(x, 25)); }
    expect(r.cliRuns).toBeLessThanOrEqual(3); // 20 s by this clock
  });

  it('a session that ended between two CLI runs is not shown as live', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'x')]);
    let up = true;
    const r = make({ run: async () => JSON.stringify([up ? row() : { ...row(), pid: undefined, status: undefined, state: 'stopped' }]), alive: () => up, tickMs: 20 });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ state: 'working', attachable: true });
    up = false;
    for (let i = 0; i < 100 && by(r, SID(1))?.state !== 'stopped'; i++) await new Promise(x => setTimeout(x, 20));
    expect(by(r, SID(1))).toMatchObject({ state: 'stopped', attachable: false });
    expect(by(r, SID(1))!.pid).toBeUndefined();
  });

  it('a process id that is used again does not make a dark session look live', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'x')]);
    const dark = { ...row(), pid: undefined, status: undefined, state: 'done' };
    const file = join(claudeDir, 'sessions', '4242.json');
    put(file, JSON.stringify({ pid: 4242, sessionId: SID(1), kind: 'bg', status: 'busy', jobId: 'abcdef01', startedAt: Date.now() - 86_400_000 }));
    const r = make({ run: async () => JSON.stringify([dark]) });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ kind: 'background', state: 'done', attachable: false });
    // It really was woken after the CLI was asked.
    put(file, JSON.stringify({ pid: 4242, sessionId: SID(1), kind: 'bg', status: 'idle', jobId: 'abcdef01', startedAt: Date.now() + 5000 }));
    await r.refresh();
    expect(by(r, SID(1))).toMatchObject({ attachable: true, pid: 4242 });
  });

  it('tells listeners only about changes, and one that throws does not stop the others', async () => {
    const f = transcript(SID(1), [human(1, 'go'), answer(2, 'x')]);
    const r = make({ run: async () => JSON.stringify([row()]) });
    await r.start();
    let n = 0;
    r.onChange(() => { throw new Error('bad listener'); });
    const off = r.onChange(() => { n++; });
    await r.refresh();
    expect(n).toBe(0);
    appendFileSync(f, lines([answer(9, 'more', { message: { usage: { input_tokens: 7 } } })]));
    await r.refresh();
    expect(n).toBe(1);
    off();
    appendFileSync(f, lines([answer(10, 'more', { message: { usage: { input_tokens: 8 } } })]));
    await r.refresh();
    expect(n).toBe(1);
  });

  it('what others learn holds until something newer is read here', async () => {
    const f = transcript(SID(1), [human(1, 'go'), answer(2, 'x')]);
    const r = make({ run: async () => JSON.stringify([row()]) });
    await r.start();
    r.annotate(SID(1), { model: { id: 'claude-haiku-5-5', label: 'Haiku 5.5' }, queued: 3, sid: 'nope', host: 'nope' } as Partial<SessionSummary>);
    await r.refresh();
    expect(by(r, SID(1))).toMatchObject({ sid: SID(1), host: 'box', queued: 3, model: { label: 'Haiku 5.5' } });
    appendFileSync(f, lines([answer(9, 'x', { message: { model: 'claude-sonnet-5-5' } })]));
    await r.refresh();
    expect(by(r, SID(1))).toMatchObject({ queued: 3, model: { label: 'Sonnet 5.5' } });
  });

  it('what is noted while the list is being read is in it', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'x')]); transcript(SID(2), [human(1, 'go'), answer(2, 'x')]);
    let hold: Promise<void> | undefined, reached = (): void => {}, n = 0;
    const tasks = { count: async (sid: string) => { if (sid === SID(2) && hold) { reached(); await hold; } return n ? { done: 0, total: n } : undefined; } } as unknown as RegistryOptions['tasks'];
    const r = make({ run: async () => JSON.stringify([row(), row({ sessionId: SID(2), id: 'abcdef02' })]), tasks });
    await r.start();
    const pinned: boolean[] = []; r.onChange(l => pinned.push(l.find(s => s.sid === SID(1))!.pinnedAt !== undefined));
    let go = (): void => {}; hold = new Promise(y => { go = y; }); const there = new Promise<void>(y => { reached = y; }); n = 3;
    const reading = r.refresh(); await there; await new Promise(y => setTimeout(y, 20)); // the first one was read already
    r.annotate(SID(1), { pinnedAt: 5 });
    expect(by(r, SID(1))?.pinnedAt).toBe(5); // at once
    hold = undefined; go(); await reading;
    expect(by(r, SID(1))).toMatchObject({ pinnedAt: 5, tasks: { total: 3 } });
    expect(pinned.length).toBeGreaterThan(1); expect(pinned).not.toContain(false);
    r.annotate(SID(1), { pinnedAt: undefined }); expect(by(r, SID(1))?.pinnedAt).toBeUndefined();
  });

  it('one session under several project folders is one row', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'x'), ended(3)]);
    mkdirSync(join(claudeDir, 'projects', '-w--claude-worktrees-a', SID(1), 'tool-results'), { recursive: true });
    const r = make({ run: async () => JSON.stringify([row({ cwd: '/w/.claude/worktrees/a' })]) });
    await r.start();
    expect(r.list().length).toBe(1);
    expect(by(r, SID(1))).toMatchObject({ cwd: '/w/.claude/worktrees/a', contextTokens: 1110 });
  });

  it('a transcript with bad lines, a huge line and no end is read', async () => {
    const f = join(claudeDir, 'projects', '-w', `${SID(1)}.jsonl`);
    put(f, lines([human(1, 'go')]) + 'not json\n' + JSON.stringify(answer(2, 'x', { big: 'y'.repeat(3_000_000) })) + '\n' + '{"parentUuid":');
    const r = make({ run: async () => JSON.stringify([row()]) });
    await r.start();
    expect(by(r, SID(1))).toMatchObject({ model: { label: 'Opus 5.5' }, contextTokens: 1110 });
  });

  it('writes nothing below the claude folder', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'x')]);
    const r = make({ run: async () => JSON.stringify([row()]) });
    const before = execFileSync('ls', ['-lAR', claudeDir], { encoding: 'utf8' });
    await r.start(); await r.refresh();
    expect(execFileSync('ls', ['-lAR', claudeDir], { encoding: 'utf8' })).toBe(before);
    expect(JSON.parse(readFileSync(join(root, 'data', 'background-sessions.json'), 'utf8'))).toEqual([SID(1)]);
  });
});

describe('the real command', () => {
  it('is run without the environment of the session this server was started from', async () => {
    const bin = join(root, 'claude-fake');
    writeFileSync(bin, `#!/bin/sh\nenv | grep -E '^(CLAUDE|ANTHROPIC|AI_AGENT)' | grep -v '^CLAUDE_CONFIG_DIR=' > "${root}/env.txt"\necho "$@" > "${root}/args.txt"\necho '[]'\n`);
    chmodSync(bin, 0o755);
    const keep = { ...process.env };
    Object.assign(process.env, { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', ANTHROPIC_API_KEY: 'k', AI_AGENT: 'x', DECK_TOKEN: 'secret' });
    try {
      const r = createRegistry(config({ claudeBin: bin, home: root }), silentLog, { watch: false, tickMs: 60_000 });
      regs.push(r);
      await r.start();
      expect(readFileSync(join(root, 'args.txt'), 'utf8').trim()).toBe('agents --json --all');
      expect(readFileSync(join(root, 'env.txt'), 'utf8')).toBe('');
    } finally { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); }
  });
});

describe('sessions that move between machines', () => {
  const row = (o: object = {}): object => ({ pid: 4242, id: 'abcdef01', cwd: '/w', kind: 'background', startedAt: 1, sessionId: SID(1), name: 'n', status: 'idle', state: 'working', ...o });
  it('a job that was woken in its first folder is where it writes that it is', async () => {
    const w = join(root, 'w'), tree = join(w, '.claude/worktrees/fox'); mkdirSync(join(tree, 'src'), { recursive: true });
    transcript(SID(1), [human(1, 'go', { cwd: w }), answer(2, 'ok', { cwd: join(tree, 'src') })]);
    const r = make({ run: async () => JSON.stringify([row({ cwd: w })]) }); await r.refresh(); expect(by(r, SID(1))).toMatchObject({ cwd: tree, startCwd: w }); // Claude Code starts it again in the first
    transcript(SID(2), [human(1, 'go', { cwd: join(w, '.claude/worktrees/gone') }), answer(2, 'ok', { cwd: join(w, '.claude/worktrees/gone') })]);
    const g = make({ run: async () => JSON.stringify([row({ cwd: w, sessionId: SID(2), id: 'abcdef02' })]) }); await g.refresh(); expect(by(g, SID(2))!.cwd).toBe(w); expect(by(g, SID(2))!.startCwd).toBeUndefined();
  });
  it('one that left is not in the list, unless it runs here after all', async () => {
    transcript(SID(1), [human(1, 'go'), answer(2, 'ok')]);
    let rows: object[] = [row({ pid: undefined, state: 'stopped', status: undefined })];
    const r = make({ left: sid => sid === SID(1), run: async () => JSON.stringify(rows), alive: () => rows.some(x => (x as { pid?: number }).pid !== undefined) }); await r.refresh(); expect(by(r, SID(1))).toBeUndefined();
    rows = [row()]; await r.refresh(); expect(by(r, SID(1))).toMatchObject({ pid: 4242 });
  });
});
