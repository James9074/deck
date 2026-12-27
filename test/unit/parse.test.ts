import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Item, MediaRef, SourceRef } from '../../shared/types.ts';
import {
  FULL, ItemList, Parser, commandTitle, describeTool, diffText, firstSentence, isPrompt, mcpName, openedPr, ownWords, pastedParts, persistedOutput, unwrapHarness, wantLine, type Caps, type LiveHint,
} from '../../server/claude/parse.ts';
import { readRecords } from '../../server/claude/tail.ts';
import { clean, extraOf, oneLine, own, parseNotice, type Rec, type RecordLine } from '../../server/claude/transcript.ts';
import { modelsFor } from '../../server/claude/models.ts';

const FIX = fileURLToPath(new URL('../fixtures/claude', import.meta.url));
const BIG = '5e11ab1e-0000-4000-8000-00000000000a';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAE0lEQVR42mOQizpBEmIY1UALDQAzrqABPSpRRgAAAABJRU5ErkJggg==';

/* ---------------------------------------------------------------- records */

const media = {
  block: (o: { file: string; offset: number; length: number; index: number; mime: string; name: string; ts: number; source: SourceRef; itemId?: string; how: MediaRef['how']; bytes?: number }): MediaRef =>
    ({ id: `${o.offset}:${o.length}:${o.index}`, origin: 'block', name: o.name, mime: o.mime, bytes: o.bytes, ts: o.ts, source: o.source, itemId: o.itemId, how: o.how }),
  file: (o: { path: string; ts: number; source: SourceRef; itemId?: string; how: MediaRef['how'] }): MediaRef =>
    ({ id: `f:${o.path}`, origin: 'file', name: path.basename(o.path), path: o.path, mime: 'image/png', ts: o.ts, source: o.source, itemId: o.itemId, how: o.how }),
  isImagePath: (p: string): boolean => /\.(png|svg|gif|jpe?g)$/.test(p),
};
const models = modelsFor({ claudeDir: FIX });
const T0 = Date.parse('2026-01-01T00:00:00Z');

/** Builds records the way Claude Code writes them, one second apart. */
class Script {
  readonly recs: Rec[] = [];
  private n = 0;
  private last: string | null = null;
  constructor(private readonly base: Rec = {}) {}
  raw(r: Rec): this { this.recs.push(r); return this; }
  add(type: string, more: Rec): this {
    const uuid = `u${++this.n}`;
    this.recs.push({ parentUuid: this.last, type, uuid, timestamp: new Date(T0 + this.n * 1000).toISOString(), cwd: '/w', ...this.base, ...more });
    this.last = (more.uuid as string | undefined) ?? uuid;
    return this;
  }
  me(text: unknown, more: Rec = {}): this { return this.add('user', { message: { role: 'user', content: text }, origin: { kind: 'human' }, promptSource: 'typed', ...more }); }
  user(text: unknown, more: Rec = {}): this { return this.add('user', { message: { role: 'user', content: text }, ...more }); }
  block(b: Rec, more: { model?: string; stop?: string; usage?: Rec } = {}, id = `m${this.n}`): this {
    return this.add('assistant', { message: { id, model: more.model ?? 'claude-opus-5-5', role: 'assistant', stop_reason: more.stop ?? null, usage: more.usage, content: [b] } });
  }
  says(text: string, more: { model?: string; stop?: string; usage?: Rec } = {}): this { return this.block({ type: 'text', text }, more); }
  calls(id: string, name: string, input: Rec, m = `m-${id}`): this { return this.block({ type: 'tool_use', id, name, input }, {}, m); }
  gets(id: string, content: unknown, r?: unknown, more: Rec = {}): this {
    const { is_error, ...rest } = more;
    return this.add('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(is_error === undefined ? {} : { is_error }) }] }, ...(r === undefined ? {} : { toolUseResult: r }), ...rest });
  }
  system(subtype: string, more: Rec = {}): this { return this.add('system', { subtype, ...more }); }
  attach(attachment: Rec, more: Rec = {}): this { return this.add('attachment', { attachment, ...more }); }
  queue(operation: string, content?: string, more: Rec = {}): this { return this.raw({ type: 'queue-operation', operation, timestamp: new Date(T0 + this.n * 1000 + 500).toISOString(), ...(content === undefined ? {} : { content }), ...more }); }
  get lines(): RecordLine[] { let offset = 0; return this.recs.map(rec => { const length = JSON.stringify(rec).length, l = { file: 'f', offset, length, rec: structuredClone(rec), cut: false }; offset += length + 1; return l; }); }
}

interface Opts { agent?: boolean; live?: LiveHint; caps?: Caps; tasks?: { id: string; subject: string; status: string }[]; extras?: boolean }
const parser = (o: Opts = {}): Parser => new Parser({ source: o.agent ? { sid: 's', agentId: 'a1' } : { sid: 's' }, media, models, home: '/home/ada', ...(o.caps ? { caps: o.caps } : {}), extras: o.extras, tasks: () => o.tasks ?? [], listTasks: true });

/** Parses all at once and one by one, and insists that both give the same. */
function parse(s: Script | RecordLine[], o: Opts = {}): Item[] {
  const lines = s instanceof Script ? s.lines : s;
  const a = parser(o), la = new ItemList(), b = parser(o), lb = new ItemList();
  for (const l of lines) { a.push(l); b.push(structuredClone(l)); lb.apply(b.take()); }
  if (o.live) { a.setLive(o.live); b.setLive(o.live); }
  la.apply(a.take()); lb.apply(b.take());
  const out = la.all.map(e => e.item);
  expect(lb.all.map(e => e.item)).toEqual(out);
  expect(new Set(out.map(i => i.id)).size).toBe(out.length);
  return JSON.parse(JSON.stringify(out)) as Item[];
}
type Of<K extends Item['k']> = Extract<Item, { k: K }>;
const only = <K extends Item['k']>(items: Item[], k: K): Of<K>[] => items.filter((i): i is Of<K> => i.k === k);
const tool = (items: Item[], id: string): Of<'tool'> => { const t = items.find(i => i.id === id); if (t?.k !== 'tool') throw new Error(`no tool ${id}`); return t; };
const brief = (items: Item[]): string[] => items.map(i => `${i.k}:${i.k === 'user' ? i.text : i.k === 'say' ? i.md : i.k === 'event' ? `${i.event} ${i.text}` : i.k === 'tool' ? `${i.title} ${i.status}` : i.k === 'shell' ? i.cmd : ''}`);

/* ------------------------------------------------------------ the fixture */

async function fixture(rel: string, o: Opts = {}): Promise<Item[]> {
  const lines: RecordLine[] = [];
  await readRecords(path.join(FIX, 'projects', rel), { want: wantLine, onRecord: l => { lines.push(l); } });
  return parse(lines, o);
}
const main = `-home-ada-tidepool/${BIG}.jsonl`;

describe('the big fixture', () => {
  it('reads as a conversation', async () => {
    const items = await fixture(main, { live: { up: true } });
    const users = only(items, 'user');
    expect(users.filter(u => !u.queued).map(u => u.text)).toEqual([
      'Fix the tide chart. The high water line is drawn at the wrong height. Show me the result.',
      'Does [Image #1] match the new chart? The label looks low.', 'Render all four stations.', 'Skip the harbor station, it has no data.', 'Use this shade',
      'Make the labels bigger.', 'like this one', 'Use these numbers.\n\n[Pasted text #25cb +3 lines]', 'Which unit should the axis use?', 'Make the legend bigger', 'Delete the old renders.',
      'Move it to trash.', 'Summarize what changed.', 'And the sizes?', 'Plan the station map and start on it.', 'Build the pier and buoy layers with a workflow, then start the chart survey.',
      'Now survey the whole coast.', 'Match [Image #1] and @src/scale.js for the survey colors.', 'Build the print version while that runs.',
    ]);
    expect(users.filter(u => u.queued).map(u => u.text)).toEqual(['and check the phone layout']);
    expect(items.some(i => JSON.stringify(i).includes('system-reminder'))).toBe(false);
    expect(only(items, 'tool').every(t => t.status !== 'waiting')).toBe(true);
    expect(only(items, 'tool').filter(t => t.status === 'running').map(t => [t.id, !!t.background])).toEqual([
      ['toolu_fx_agent_live', true], ['toolu_fx_wf_live', true], ['toolu_fx_running', false],
    ]);
  });

  it('has nothing running and nothing queued when the process is gone', async () => {
    const items = await fixture(main, { live: { up: false } });
    expect(only(items, 'tool').some(t => t.status === 'running')).toBe(false);
    expect(tool(items, 'toolu_fx_running').status).toBe('interrupted');
    expect(only(items, 'user').some(u => u.queued)).toBe(false);
  });

  it('has the edits, with files relative to the folder', async () => {
    const items = await fixture(main);
    expect(tool(items, 'toolu_fx_edit')).toMatchObject({ title: 'Edited chart.js', status: 'ok', diff: { path: '/home/ada/tidepool/src/chart.js', display: 'src/chart.js', add: 1, del: 1 } });
    const bash = tool(items, 'toolu_fx_bash_edit');
    expect(bash.files).toEqual(['/home/ada/tidepool/src/scale.js', '/home/ada/tidepool/package-lock.json']);
    expect(bash.diff).toMatchObject({ display: 'src/scale.js', add: 2, del: 0, created: true });
    expect(tool(items, 'toolu_fx_bash_shared')).toMatchObject({ files: [], outputHead: '', outputLines: 0 });
    expect(tool(items, 'toolu_fx_bash_shared').diff).toBeUndefined();
  });

  it('has pictures by their place in the file, never as data', async () => {
    const items = await fixture(main);
    expect(tool(items, 'toolu_fx_read_img').media).toMatchObject([{ origin: 'block', how: 'read', name: 'tide-chart.png', path: '/home/ada/tidepool/out/tide-chart.png', mime: 'image/png', w: 16, h: 8, bytes: 76 }]);
    const pasted = only(items, 'user').filter(u => u.media.length);
    expect(pasted.map(u => u.media[0]!.name)).toEqual(['Image 1', 'Image 1', 'Image 2', 'Image 1']);
    expect(new Set(pasted.map(u => u.media[0]!.id)).size).toBe(4); // numbers restart, ids do not
    expect(pasted[0]!.media[0]!.path).toMatch(/images\/1\.png$/);
    expect(tool(items, 'toolu_fx_sendfile').media).toMatchObject([{ origin: 'file', how: 'sent' }]);
    expect(tool(items, 'toolu_fx_sendfile').sent).toMatchObject({ caption: 'Tide chart with the corrected high water line', files: [{ path: '/home/ada/tidepool/out/tide-chart.png' }] });
    expect(JSON.stringify(items)).not.toContain(PNG.slice(0, 40));
  });

  it('has questions with answers, tasks, notes and model changes', async () => {
    const items = await fixture(main);
    expect(only(items, 'question').map(q => q.answers)).toEqual([{ 'Which unit should the axis use?': 'Meters' }, { 'Which extras do you want?': 'Moon phase, Wind' }, undefined]);
    expect(only(items, 'todo')).toMatchObject([{ items: [{ text: 'Draw the coastline', state: 'doing' }, { text: 'Place the stations', state: 'todo' }] }]);
    const events = only(items, 'event');
    expect(events.filter(e => e.event === 'model').map(e => e.text)).toEqual(['Madeup answered from here', 'Madeup is overloaded. Opus 5.5 answered this turn.', 'Madeup answered from here']);
    expect(events.find(e => e.event === 'model')!.model).toEqual({ id: 'claude-madeup-1', label: 'Madeup' });
    expect(events.filter(e => e.event === 'interrupted').map(e => e.text)).toEqual(['You said no', 'You interrupted']);
    expect(events.find(e => e.event === 'compact')!.text).toBe('Conversation compacted, 912k to 31k tokens');
    expect(events.find(e => e.event === 'command')!.text).toBe('/model madeup\nSet model to Madeup for this session');
    expect(events.some(e => e.text.includes('bagent0001'))).toBe(false);
    expect(only(items, 'shell')).toMatchObject([{ cmd: 'ls out && ls nope', stdout: 'spinner.gif\ntide-chart.png\nwave.png', stderr: 'ls: nope: No such file or directory', running: false }]);
  });

  it('follows what was started in the background to its end', async () => {
    const items = await fixture(main, { live: { up: true } });
    expect(tool(items, 'toolu_fx_agent_fg')).toMatchObject({ title: 'Survey the coastline', agentId: 'a000000000000fa01', status: 'ok', durMs: 41000, outputHead: 'Bounds are 41.2 to 41.9 north.' });
    expect(tool(items, 'toolu_fx_agent_bg')).toMatchObject({ agentId: 'a000000000000fa02', status: 'ok', background: true, outputHead: 'The pier icon is at out/pier.png. It is 10 x 10 px.' });
    expect(tool(items, 'toolu_fx_agent_dead')).toMatchObject({ status: 'error', error: expect.stringContaining('session limit') });
    expect(tool(items, 'toolu_fx_bgbash')).toMatchObject({ status: 'ok', background: true, durMs: 45000, outputHead: '' });
    expect(tool(items, 'toolu_fx_wf_killed')).toMatchObject({ title: 'old-layers', workflowId: 'wf_dead0000-003', status: 'interrupted' });
    expect(tool(items, 'toolu_fx_wf_done')).toMatchObject({ title: 'map-layers', arg: 'Build the pier and buoy layers', workflowId: 'wf_d0e10000-001', status: 'ok' });
  });

  it('agents: task, report, end', async () => {
    const o = { agent: true };
    const wf = await fixture(`-home-ada-tidepool/${BIG}/subagents/workflows/wf_d0e10000-001/agent-a0000000000d0e001.jsonl`, o);
    expect(brief(wf).slice(0, 2)).toEqual(['event:note Started for: Now survey the whole coast.', expect.stringMatching(/^user:(?!.*harness)/i)]);
    expect(brief(wf).at(-1)).toBe('event:interrupted Stopped');
    const bg = await fixture(`-home-ada-tidepool/${BIG}/subagents/agent-a000000000000fa02.jsonl`, o);
    expect(brief(bg)).toEqual([
      'user:Draw a pier icon.', 'tool:Created pier.svg ok', 'tool:Edited pier.svg ok', expect.stringContaining('tool:Ran node tools/svg2png.js'), 'tool:Read pier.png ok', 'thinking:', 'tool:Reported back ok',
    ]);
    expect(tool(bg, 'toolu_fx_bg_write')).toMatchObject({ diff: { created: true, add: 1, del: 0 }, media: [{ how: 'written', path: '/home/ada/tidepool/assets/pier.svg' }] });
    expect(tool(bg, 'toolu_fx_bg_edit').diff!.hunks[0]!.oldStart).toBe(0); // place in the file not recorded
  });
});

/* ------------------------------------------------------------------- tools */

describe('tool calls', () => {
  it('every call ends as ok, error, interrupted or running', () => {
    const s = new Script().me('go')
      .calls('ok', 'Bash', { command: 'true' }).gets('ok', 'fine', { stdout: 'fine', stderr: '', interrupted: false })
      .calls('bad', 'Bash', { command: 'false' }).gets('bad', 'Exit code 2\nmake: nothing\nsrc/a.c:3: error: no such thing\nmake: *** [all] 2', 'Error: Exit code 2', { is_error: true })
      .calls('refused', 'Write', { file_path: '/w/a', content: 'x' }).gets('refused', "The user doesn't want to proceed with this tool use.", 'User rejected tool use', { is_error: true, toolDenialKind: 'user-rejected', userFeedback: 'use b instead' })
      .user([{ type: 'text', text: '[Request interrupted by user for tool use]' }])
      .me('again')
      .calls('cut', 'Bash', { command: 'sleep 9' }).gets('cut', 'half', { stdout: 'half', stderr: '', interrupted: true })
      .calls('rule', 'Bash', { command: 'rm -rf /' }).gets('rule', 'Permission denied by rule', 'Error: x', { is_error: true, toolDenialKind: 'permission-rule' })
      .calls('malformed', 'Edit', {}).gets('malformed', '<tool_use_error>InputValidationError: file_path is missing</tool_use_error>', undefined, { is_error: true })
      .calls('nomatch', 'Bash', { command: 'grep x y' }).gets('nomatch', 'x', { stdout: '', stderr: '', returnCodeInterpretation: 'No matches found' }, { is_error: false })
      .calls('lost', 'Bash', { command: 'a' }).me('never mind')
      .calls('now', 'Bash', { command: 'b' });
    const status = (o: Opts): string => only(parse(s, o), 'tool').map(t => `${t.id}=${t.status}`).join(' ');
    const before = 'ok=ok bad=error refused=interrupted cut=interrupted rule=error malformed=error nomatch=ok lost=interrupted ';
    expect(status({ live: { up: true } })).toBe(`${before}now=running`);
    expect(status({ live: { up: true, waiting: true } })).toBe(`${before}now=waiting`);
    expect(status({ live: { up: false } })).toBe(`${before}now=interrupted`);
    expect(status({ live: { up: true, since: T0 + 10 * 86_400_000 } })).toBe(`${before}now=interrupted`); // its process is gone, another one runs
    const items = parse(s);
    expect(tool(items, 'bad').error).toBe('Exit code 2: src/a.c:3: error: no such thing');
    expect(tool(items, 'refused').error).toBe('You said no: use b instead');
    expect(tool(items, 'malformed').error).toBe('InputValidationError: file_path is missing');
    expect(only(items, 'event').map(e => e.text)).toEqual(['You said no']);
    expect(tool(items, 'refused').files).toEqual([]);
  });

  it('parallel calls, results in any order, also before their call', () => {
    const s = new Script().me('go').calls('a', 'Read', { file_path: '/w/a' }, 'm1').calls('b', 'Read', { file_path: '/w/b' }, 'm1').gets('b', '1\tB').gets('a', '1\tA').gets('c', '1\tC').calls('c', 'Read', { file_path: '/w/c' }, 'm1').says('done', { stop: 'end_turn' });
    const items = parse(s);
    expect(only(items, 'tool').map(t => `${t.id} ${t.status} ${t.outputHead}`)).toEqual(['a ok 1\tA', 'b ok 1\tB', 'c ok 1\tC']);
  });

  it('a prompt is for the first open call, then for the next', () => {
    const s = new Script().me('go').calls('a', 'Bash', { command: 'x' }, 'm1').calls('b', 'Bash', { command: 'y' }, 'm1');
    const p = parser(), st = (): string[] => p.take().entries.map(e => e.item).flatMap(i => (i.k === 'tool' ? [`${i.id} ${i.status}`] : []));
    for (const l of s.lines) p.push(l);
    p.setLive({ up: true, waiting: true });
    expect(st()).toEqual(['a waiting', 'b running']);
    for (const l of new Script().gets('a', 'ok').lines) p.push(l);
    expect(st()).toEqual(['a ok', 'b waiting']);
  });

  it('tools the service runs itself, and tasks that ended before a compaction', () => {
    const s = new Script().me('go').block({ type: 'server_tool_use', id: 'w', name: 'web_search', input: { query: 'tides' } }, {}, 'm1').block({ type: 'web_search_tool_result', tool_use_id: 'w', content: [{ type: 'web_search_result', url: 'x' }] }, {}, 'm1')
      .calls('bg', 'Bash', { command: 'serve', run_in_background: true }).gets('bg', 'Command running in background with ID: t9', { stdout: '', stderr: '', backgroundTaskId: 't9' }).attach({ type: 'task_status', taskId: 't9', status: 'running' }).attach({ type: 'task_status', taskId: 't9', status: 'killed' });
    expect(only(parse(s, { live: { up: true } }), 'tool').map(t => `${t.title} ${t.status}`)).toEqual(['Web search ok', 'Ran serve interrupted']);
  });

  it('a late result corrects what looked lost', () => {
    const s = new Script().me('go').calls('a', 'Bash', { command: 'x' }).says('moving on');
    expect(tool(parse(s, { live: { up: true } }), 'a').status).toBe('interrupted');
    s.gets('a', 'late', { stdout: 'late', stderr: '' });
    expect(tool(parse(s, { live: { up: true } }), 'a')).toMatchObject({ status: 'ok', outputHead: 'late' });
  });

  it('keeps stdout and stderr, and only a head of them', () => {
    const many = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n');
    const s = new Script().me('go')
      .calls('both', 'Bash', { command: 'x' }).gets('both', 'out\nerr', { stdout: 'out', stderr: 'err' })
      .calls('none', 'Bash', { command: 'x' }).gets('none', '(Bash completed with no output)', { stdout: '', stderr: '' })
      .calls('many', 'Bash', { command: 'x' }).gets('many', many, { stdout: many, stderr: '' })
      .calls('agent', 'Bash', { command: 'x' }).gets('agent', '\n\n\u001b[31mred\u001b[0m 10%\r 100%\r\nok\u0007\n\n');
    const items = parse(s);
    expect(tool(items, 'both').outputHead).toBe('out\nerr');
    expect(tool(items, 'none')).toMatchObject({ outputHead: '', outputLines: 0, truncated: false });
    expect(tool(items, 'many')).toMatchObject({ outputLines: 500, truncated: true });
    expect(tool(items, 'many').outputHead.split('\n').length).toBeLessThan(30);
    expect(tool(items, 'agent')).toMatchObject({ outputHead: ' 100%\nok', outputLines: 2 });
    expect(tool(parse(s, { caps: FULL }), 'many').outputHead).toBe(many);
  });

  it('what was started in the background ends with its notice', () => {
    const note = (id: string, status: string, extra = ''): string => `<task-notification>\n<task-id>t-${id}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>It ${status}</summary>${extra}\n</task-notification>`;
    const s = new Script().me('go')
      .calls('sh', 'Bash', { command: 'npm run dev', run_in_background: true }).gets('sh', 'Command running in background with ID: t-sh. Output…', { stdout: '', stderr: '', backgroundTaskId: 't-sh' })
      .calls('ag', 'Agent', { description: 'Look', prompt: 'p' }).gets('ag', [{ type: 'text', text: 'Async agent launched successfully.' }], { isAsync: true, status: 'async_launched', agentId: 'ag1' })
      .calls('wf', 'Workflow', { script: "export const meta = { name: 'tiles', description: 'Draw tiles' }" }).gets('wf', 'Workflow launched in background. Task ID: w1\nRun ID: wf_1-2', { status: 'async_launched', taskId: 'w1', runId: 'wf_1-2', workflowName: 'tiles', summary: 'Draw tiles' })
      .calls('mon', 'Monitor', { description: 'the log', command: 'tail -f x' }).gets('mon', 'Monitor started', { taskId: 't-mon', timeoutMs: 1 })
      .says('waiting', { stop: 'end_turn' }).system('turn_duration', { durationMs: 5 });
    const st = (o: Opts): string => only(parse(s, o), 'tool').map(t => `${t.id}=${t.status}${t.durMs === undefined ? '' : `/${t.durMs}`}`).join(' ');
    expect(st({ live: { up: true } })).toBe('sh=running ag=running wf=running mon=running');
    expect(st({ live: { up: false } })).toBe('sh=interrupted ag=interrupted wf=interrupted mon=interrupted');
    expect(only(parse(s), 'tool').every(t => t.background)).toBe(true);

    s.queue('enqueue', note('sh', 'failed')).queue('dequeue').user(note('sh', 'failed'), { origin: { kind: 'task-notification' } });
    s.queue('enqueue', note('someone-elses', 'completed')).queue('remove', note('someone-elses', 'completed'), { reason: 'absorbed_mid_turn' });
    s.attach({ type: 'queued_command', commandMode: 'task-notification', prompt: note('wf', 'completed', '<result>{"ok":"<status>failed</status>"}</result>') });
    s.user('Another Claude session sent a message: …', { isMeta: true, origin: { kind: 'peer', from: 'ag1', senderTaskId: 'ag1', body: 'All good', handback: true } });
    s.attach({ type: 'queued_command', commandMode: 'task-notification', prompt: '<task-notification><task-id>ag1</task-id><status>completed</status><summary>Agent "Look" finished</summary></task-notification>' });
    s.calls('stop', 'TaskStop', { task_id: 't-mon' }).gets('stop', 'stopped', { message: 'ok', task_id: 't-mon', command: 'tail -f x' });
    const items = parse(s, { live: { up: true } });
    expect(only(items, 'tool').map(t => `${t.id}=${t.status}`)).toEqual(['sh=error', 'ag=ok', 'wf=ok', 'mon=interrupted', 'stop=ok']);
    expect(tool(items, 'sh').error).toBe('It failed');
    expect(tool(items, 'ag').outputHead).toBe('All good');
    expect(tool(items, 'wf').outputHead).toContain('"ok"');
    expect(tool(items, 'stop').title).toBe('Stopped tail -f x');
    expect(only(items, 'event').map(e => e.text)).toEqual(['It failed', 'It completed', 'Look reported back']); // the agent's own notice would only repeat it
  });

  it('a run started again takes over from the earlier call', () => {
    const r = { status: 'async_launched', taskId: 'w1', runId: 'wf_1-2', workflowName: 'tiles' };
    const s = new Script().me('go').calls('w1', 'Workflow', { script: 's' }).gets('w1', 'Workflow launched', r).calls('w2', 'Workflow', { scriptPath: '/x', resumeFromRunId: 'wf_1-2' }).gets('w2', 'Workflow launched', { ...r, taskId: 'w2' });
    expect(only(parse(s, { live: { up: true } }), 'tool').map(t => [t.id, t.status, t.workflowId])).toEqual([['w1', 'interrupted', 'wf_1-2'], ['w2', 'running', 'wf_1-2']]);
  });

  it('a foreground agent can be linked before it ends', () => {
    const p = parser({ live: { up: true } });
    for (const l of new Script().me('go').calls('a', 'Agent', { description: 'Look' }).lines) p.push(l);
    p.setLive({ up: true });
    expect(p.openAgentCalls()).toEqual(['a']);
    p.take();
    expect(p.linkAgent('a', 'agent1')).toBe(true);
    expect(p.linkAgent('a', 'agent2')).toBe(false);
    expect(p.take().entries.map(e => e.item)).toMatchObject([{ agentId: 'agent1', status: 'running' }]);
  });

  it('diffs: patches, plain strings, new files, several edits, and limits', () => {
    const s = new Script().me('go')
      .calls('patch', 'Edit', { file_path: 'a.c', old_string: 'x', new_string: 'y' }).gets('patch', 'updated', { filePath: '/w/a.c', structuredPatch: [{ oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, lines: [' a', '-x', '+y', '\\ No newline at end of file'] }] })
      .calls('plain', 'Edit', { file_path: '/w/b.c', old_string: 'one\ntwo\nthree', new_string: 'one\n2\nthree\nfour' }).gets('plain', 'The file /w/b.c has been updated successfully.')
      .calls('multi', 'MultiEdit', { file_path: '/w/c.c', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: '' }] }).gets('multi', 'ok')
      .calls('new', 'Write', { file_path: '/w/n.txt', content: 'a\nb\n' }).gets('new', 'File created successfully at: /w/n.txt', { type: 'create', filePath: '/w/n.txt', content: 'a\nb\n', structuredPatch: [] })
      .calls('over', 'Write', { file_path: '/w/n.txt', content: 'a\nc\n' }).gets('over', 'The file /w/n.txt has been updated', { type: 'update', filePath: '/w/n.txt', content: 'a\nc\n', structuredPatch: [{ oldStart: 1, newStart: 1, lines: [' a', '-b', '+c'] }] })
      .calls('big', 'Write', { file_path: '/w/big.txt', content: 'l\n'.repeat(9000) }).gets('big', 'File created successfully at: /w/big.txt');
    const items = parse(s, { extras: true });
    expect(tool(items, 'patch').diff).toEqual({ path: '/w/a.c', display: 'a.c', add: 1, del: 1, hunks: [{ oldStart: 10, newStart: 10, lines: [' a', '-x', '+y'] }] });
    expect(tool(items, 'patch').files).toEqual(['/w/a.c']);
    expect(tool(items, 'plain').diff).toMatchObject({ add: 2, del: 1, hunks: [{ oldStart: 0, newStart: 0, lines: [' one', '-two', '+2', ' three', '+four'] }] });
    expect(tool(items, 'multi').diff).toMatchObject({ add: 1, del: 2 });
    expect(tool(items, 'new')).toMatchObject({ title: 'Created n.txt', diff: { add: 2, del: 0, created: true, hunks: [{ oldStart: 0, newStart: 1, lines: ['+a', '+b'] }] } });
    expect(tool(items, 'over')).toMatchObject({ title: 'Wrote n.txt', diff: { add: 1, del: 1 } });
    expect(tool(items, 'big').diff).toMatchObject({ add: 9000, del: 0, truncated: true });
    expect(tool(items, 'big').diff!.hunks[0]!.lines.length).toBeLessThanOrEqual(240);
  });

  it('keeps the whole story beside the item for the feeds', () => {
    const s = new Script().me('go').calls('b', 'Bash', { command: 'make' }, 'm1').gets('b', 'made', { stdout: 'made out.png', stderr: 'warn', bashEditDiff: { files: [{ filePath: 'new.c', hunks: [{ oldStart: 0, newStart: 1, lines: ['+a'] }], created: true }, { filePath: '/w/old.c', hunks: [{ lines: ['-x'] }], deleted: true }], changedFiles: ['/w/new.c', '/w/third.c'] } });
    const p = parser({ extras: true });
    for (const l of s.lines) p.push(l);
    const it = p.take().entries.map(e => e.item).find(i => i.id === 'b')!;
    expect(extraOf(it)).toEqual({ cwd: '/w', input: { command: 'make' }, output: 'made out.png\nwarn', endTs: T0 + 3000, touches: [{ path: '/w/new.c', op: 'create', add: 1, del: 0 }, { path: '/w/old.c', op: 'delete', add: 0, del: 1 }, { path: '/w/third.c', op: 'shell', add: 0, del: 0 }] });
    const q = parser();
    for (const l of s.lines) q.push(l);
    expect(extraOf(q.take().entries.find(e => e.item.id === 'b')!.item)).toBeUndefined();
  });

  it('images of a result, with their index in the line', () => {
    const img = (d = PNG, m = 'image/png'): Rec => ({ type: 'image', source: { type: 'base64', media_type: m, data: d } });
    const s = new Script().me('go')
      .calls('shot', 'mcp__browser__screenshot', {}).gets('shot', [{ type: 'text', text: 'two' }, img(), img('R0lGODlhCgAUAIAAAP///wAAACH5BAAAAAAALAAAAAAKABQAAAIKhI+py+0Po5y0FgA7', 'image/gif')])
      .calls('read', 'Read', { file_path: 'pic.jpg' }).gets('read', [img('AAAA', 'image/jpeg')], { type: 'image', file: { base64: 'AAAA', type: 'image/jpeg', dimensions: { displayWidth: 744, displayHeight: 2000 } } })
      .calls('note', 'Read', { file_path: 'pic2.jpg' }).gets('note', [img('AAAA', 'image/jpeg')]).user('[Image: original 1440x3870, displayed at 700x1900. Multiply coordinates by 1.94]', { isMeta: true });
    const items = parse(s);
    expect(tool(items, 'shot').media).toMatchObject([{ name: 'Image 1', how: 'read', w: 16, h: 8, itemId: 'shot' }, { name: 'Image 2', mime: 'image/gif', w: 10, h: 20 }]);
    expect(tool(items, 'shot').media.map(m => m.id.split(':')[2])).toEqual(['0', '1']);
    expect(tool(items, 'read').media).toMatchObject([{ name: 'pic.jpg', path: '/w/pic.jpg', w: 744, h: 2000 }]);
    expect(tool(items, 'note').media).toMatchObject([{ w: 700, h: 1900 }]);
    expect(brief(items)).toHaveLength(4);
  });
});

describe('titles', () => {
  it.each([
    ['Read', { file_path: '/a/b/mixer.c' }, 'Read mixer.c'],
    ['Bash', { command: 'make -C firmware size' }, 'Ran make -C firmware size'],
    ['Grep', { pattern: 'audio_push' }, 'Searched for audio_push'],
    ['Edit', { file_path: '/a/mixer.c' }, 'Edited mixer.c'],
    ['NotebookEdit', { notebook_path: '/a/n.ipynb' }, 'Edited n.ipynb'],
    ['Write', { file_path: '/a/x.md' }, 'Wrote x.md'],
    ['WebSearch', { query: 'tides' }, 'Searched the web for tides'],
    ['WebFetch', { url: 'https://example.com/a/b?c=d' }, 'Fetched example.com/a/b'],
    ['mcp__mcp-wiki__search_documents', { query: 'tides' }, 'Wiki: search documents'],
    ['mcp__claude_ai_Google_Sheets__get_values', {}, 'Google Sheets: get values'],
    ['mcp__sonar__sonar_get_stats', {}, 'Sonar: get stats'],
    ['mcp__gitea__pull_request_write', { method: 'create' }, 'Gitea: create pull request'],
    ['mcp__gitea__issue_read', { method: 'get' }, 'Gitea: get issue'],
    ['mcp__gitea__search_issues', { q: 'x' }, 'Gitea: search issues'],
    ['Skill', { skill: 'chart' }, 'Used the chart skill'],
    ['SendUserFile', { files: ['/a/b.png'] }, 'Sent b.png'],
    ['Agent', { description: 'Draw the pier icon' }, 'Draw the pier icon'],
    ['ReadMcpResourceTool', {}, 'Read mcp resource tool'],
    ['mcp__gitea__actions_run_read', { method: 'list_runs' }, 'Gitea: list runs'],
    ['Skill', {}, 'Used a skill'],
    ['Grep', {}, 'Searched the files'],
    ['Glob', {}, 'Looked for files'],
    ['WebFetch', {}, 'Fetched a page'],
    ['WebSearch', {}, 'Searched the web'],
    ['Monitor', {}, 'Watched a command'],
    ['TaskCreate', {}, 'Added to the list'],
    ['SendUserFile', {}, 'Sent a file'],
    ['', {}, 'Used a tool'],
  ])('%s', (name, input, title) => { expect(describeTool(name, input).title).toBe(title); });

  it('commands without their trimmings', () => {
    expect(commandTitle('cd /x/y && FOO=1 BAR="a b" npm test')).toBe('npm test');
    expect(commandTitle('set -euo pipefail\n# build it\ncd "/a b"\nmake all\necho done')).toBe('make all');
    expect(commandTitle("cat > src/scale.js <<'EOF'\nexport const A = 1;\nEOF\nnpm test")).toBe('cat > src/scale.js');
    expect(commandTitle('export A=b && OUT=out node t.js --dest "$OUT/x"')).toBe('node t.js --dest "$OUT/x"');
    expect(commandTitle('git add -A && \\\n  git commit -m x')).toBe('git add -A');
    expect(commandTitle('cd /only')).toBe('cd /only');
    expect(commandTitle('')).toBe('');
    expect(commandTitle(`echo ${'x'.repeat(5000)}`).length).toBeLessThanOrEqual(90);
    expect(commandTitle('  '.repeat(3000) + 'ls')).toBe('');
  });
  it.each([
    ['cd /w && OUT=/tmp/x && make -C firmware size', 'make -C firmware size'],
    ['X=$(git rev-parse HEAD) && echo $X', 'echo $X'],
    ['cd /w && A=1 && B=2 && npm test', 'npm test'],
    ['T="${TOKEN}"; curl -s x', 'curl -s x'],
    ['T=$(jq -r ".a b" x | tr -d \')\'); curl -s x', 'curl -s x'],
    ['X=$(a "$(b c)") N=$((1 + 2)) PATH=$PATH:/x npm test', 'npm test'],
    ['export A=1; export B=2 C="$D e"\nmake', 'make'],
    ['BODY="## Summary\n- did a thing\n"\ngh pr create --body "$BODY"', 'gh pr create --body "$BODY"'],
    ['cd /w && \\\n  make', 'make'],
    ['cd "$(git rev-parse --show-toplevel)" >/dev/null 2>&1 && make', 'make'],
    ['&& make', 'make'],
    ['A=1 |& x', 'A=1 |& x'],
    ['A=1; B=2; C=3', 'C=3'],
    ['cd /w\n# only a note', 'cd /w'],
    ['# only a note', ''],
  ])('%s', (cmd, title) => { expect(commandTitle(cmd)).toBe(title); });
  it('mcp names', () => {
    expect(mcpName('Bash')).toBeNull();
    expect(mcpName('mcp__plugin_figma_figma__get_design')).toEqual({ server: 'Figma Figma', action: 'get design' });
  });
});

describe('pull requests', () => {
  const gh = 'https://github.com/o/r/pull/172';
  it.each<[string, string, Rec, string, object | undefined]>([
    ['gh', 'Bash', { command: 'git push && gh pr create --fill' }, `Creating pull request\n\n${gh}\n`, { n: 172, url: gh, repo: 'o/r' }],
    ['tea', 'Bash', { command: 'tea pr create --title x' }, '#12 x (open)\nhttps://git.example.net/me/app/pulls/12', { n: 12, url: 'https://git.example.net/me/app/pulls/12', repo: 'me/app' }],
    ['gitea mcp', 'mcp__gitea__pull_request_write', { method: 'create' }, '{"url":"https://git.example.net/api/v1/repos/me/app/pulls/9","html_url":"https://git.example.net/me/app/pulls/9","number":9}', { n: 9, url: 'https://git.example.net/me/app/pulls/9', repo: 'me/app' }],
    ['github mcp', 'mcp__github__create_pull_request', {}, `{"html_url":"${gh}"}`, { n: 172, url: gh, repo: 'o/r' }],
    ['api', 'Bash', { command: 'curl -s -X POST -H "Authorization: token $T" $API/repos/me/app/pulls -d @pr.json' }, '{"id":1,"html_url":"https://git.example.net/me/app/pulls/3"}', { n: 3, url: 'https://git.example.net/me/app/pulls/3', repo: 'me/app' }],
    ['agit push', 'Bash', { command: 'git push origin HEAD:refs/for/main -o topic=x' }, 'remote: Visit the pull request:\nremote:   https://git.example.net/me/app/pulls/41\n', { n: 41, url: 'https://git.example.net/me/app/pulls/41', repo: 'me/app' }],
    ['gitlab push', 'Bash', { command: 'git push -o merge_request.create' }, 'remote: https://gitlab.com/g/sub/p/-/merge_requests/7', { n: 7, url: 'https://gitlab.com/g/sub/p/-/merge_requests/7', repo: 'g/sub/p' }],
    ['a push that only offers one', 'Bash', { command: 'git push -u origin x' }, 'remote: Create a new pull request:\nremote:   https://git.example.net/me/app/pulls/new/x', undefined],
    ['looking', 'mcp__gitea__pull_request_read', { method: 'get' }, '{"html_url":"https://git.example.net/me/app/pulls/9"}', undefined],
    ['merging', 'mcp__gitea__pull_request_write', { method: 'merge' }, '{"html_url":"https://git.example.net/me/app/pulls/9"}', undefined],
    ['patching', 'Bash', { command: 'curl -X PATCH $API/repos/me/app/pulls -d x' }, '{"html_url":"https://git.example.net/me/app/pulls/9"}', undefined],
    ['talking about it', 'Bash', { command: 'echo done' }, gh, undefined],
    ['no url', 'Bash', { command: 'gh pr create' }, 'failed', undefined],
    ['asking how', 'Bash', { command: 'gh pr create --title x --help' }, `see ${gh}`, undefined],
    ['a note about it', 'Bash', { command: "cat > a.md <<'EOF'\nit's gh pr create\nEOF\ngh pr list" }, gh, undefined],
    ['a text about it', 'Bash', { command: 'echo "run gh pr create"; git commit -m \'no gh pr create\'; gh pr list' }, gh, undefined],
    ['listing', 'Bash', { command: 'curl -s "$API/pulls?state=open" --json' }, '[{"html_url":"https://git.example.net/me/app/pulls/3"},{"html_url":"https://git.example.net/me/app/pulls/4"}]', undefined],
    ['posting something else', 'Bash', { command: 'curl -X POST $API/issues/3/comments -d x; curl $API/pulls' }, '[{"html_url":"https://git.example.net/me/app/pulls/3"}]', undefined],
    ['several at once', 'Bash', { command: 'gh pr create --fill; ./list' }, `${gh}\nhttps://github.com/o/r/pull/9\n`, undefined],
    ['one, and another in its text', 'Bash', { command: 'tea pr create --title x' }, 'Follows https://git.example.net/me/app/pulls/11\n\nhttps://git.example.net/me/app/pulls/12\n', { n: 12, url: 'https://git.example.net/me/app/pulls/12', repo: 'me/app' }],
    ['in a variable', 'Bash', { command: 'cd /w && url="$(gh pr create --title "a b" --body "$(cat <<\'EOF\'\nit\'s "quoted" (here)\nEOF\n)")" && echo "$url"' }, gh, { n: 172, url: gh, repo: 'o/r' }],
    ['in another shell', 'Bash', { command: "bash -lc 'cd /w && gh pr create --fill'" }, gh, { n: 172, url: gh, repo: 'o/r' }],
    ['api, data first', 'Bash', { command: 'curl -s --data "$(jq -n \'{title: "x"}\')" \\\n  "${API}/repos/me/app/pulls"' }, '{"html_url":"https://git.example.net/me/app/pulls/3","url":"https://git.example.net/api/v1/repos/me/app/pulls/3"}', { n: 3, url: 'https://git.example.net/me/app/pulls/3', repo: 'me/app' }],
  ])('%s', (_what, name, input, out, want) => { expect(openedPr(name, input, out)).toEqual(want); });

  it('is on the item, and only when the call worked', () => {
    const s = new Script().me('go').calls('a', 'Bash', { command: 'gh pr create' }).gets('a', gh, { stdout: gh, stderr: '' }).calls('b', 'Bash', { command: 'gh pr create' }).gets('b', `Exit code 1\nalready exists: ${gh}`, 'Error', { is_error: true })
      .calls('c', 'Bash', { command: './ship.sh' }).gets('c', 'ok', { stdout: 'ok', stderr: '', gitOperation: { pr: { number: 5, url: 'https://github.com/o/r/pull/5', action: 'created' } } });
    const items = parse(s);
    expect(tool(items, 'a').pr).toEqual({ n: 172, url: gh, repo: 'o/r' });
    expect(tool(items, 'b').pr).toBeUndefined();
    expect(tool(items, 'c').pr).toMatchObject({ n: 5, repo: 'o/r' });
  });
});

/* ---------------------------------------------------------------- messages */

describe('what the person said', () => {
  it('is told from everything else that arrives as a user record', () => {
    const s = new Script()
      .user('old builds have no origin')
      .me('typed <b>tags</b> and <system> stay\n  exactly  ')
      .user('<system-reminder>\nnot me\n</system-reminder>', { isMeta: true })
      .me([{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'mine' }, { type: 'text', text: '<ide_opened_file>the user opened a.c</ide_opened_file>' }])
      .me('before\n<system-reminder>injected</system-reminder>')
      .user('<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true })
      .user('\n   <command-message>chart is running</command-message>\n  <command-name>/chart</command-name>\n <command-args>draw a pier</command-args>')
      .user('<local-command-stdout>\u001b[1mdone\u001b[22m</local-command-stdout>')
      .user('/compact')
      .user('Base directory for this skill: /x', { isMeta: true })
      .user('auto', { isMeta: true, origin: { kind: 'auto-continuation' }, promptSource: 'system' })
      .user([{ type: 'text', text: 'summary of it all' }], { isCompactSummary: true })
      .user('hello from afar', { isMeta: true, origin: { kind: 'peer', from: 'p', name: 'other', body: 'hello from afar' } })
      .user('<task-notification><summary>Bg done</summary><status>completed</status></task-notification>')
      .me('/review the diff', { origin: { kind: 'human' } });
    expect(brief(parse(s))).toEqual([
      'user:old builds have no origin', 'user:typed <b>tags</b> and <system> stay\n  exactly', 'user:mine', 'user:before', 'event:command /chart draw a pier\ndone', 'event:command /compact',
      'event:resumed Continued by itself', 'event:message hello from afar', 'event:note Bg done', 'user:/review the diff',
    ]);
    expect(s.recs.map(isPrompt)).toEqual([true, true, false, true, true, false, false, false, false, false, false, false, false, false, true]);
  });

  it('a message from another session or an agent says who sent it, and how it starts', () => {
    const peer = (o: Rec): Rec => ({ isMeta: true, origin: { kind: 'peer', ...o } }), wrapped = '<cross-session-message from="uds:/tmp/x.sock" from-name="settings">\n## Auto mode\n\nIt is on.\n</cross-session-message>';
    const s = new Script().me('go')
      .calls('ag', 'Agent', { description: 'Look around', prompt: 'x', run_in_background: true }).gets('ag', 'Async agent launched', { isAsync: true, status: 'async_launched', agentId: 'ag1' })
      .user('x', peer({ from: 'ag1', senderTaskId: 'ag1', name: 'ag1', body: 'Found **two** things. More below.' }))
      .user('x', peer({ from: 'b2', senderTaskId: 'b2', name: 'b2', body: '- one\n- two' }))
      .queue('enqueue', wrapped).queue('remove', wrapped, { reason: 'absorbed_mid_turn' })
      .attach({ type: 'queued_command', commandMode: 'prompt', prompt: wrapped, origin: { kind: 'peer', from: 'uds:/tmp/x.sock', name: 'settings', verifiedPeerPid: 74994, body: '## Auto mode\n\nIt is on.' } })
      .user('x', peer({ from: 'uds:/tmp/y.sock', body: '<img src=x onerror=alert(1)> hi' }));
    const items = parse(s);
    expect(only(items, 'event').map(e => [e.event, e.text, e.from])).toEqual([
      ['message', 'Found two things.', { name: 'Look around', agentId: 'ag1' }], ['message', 'one', { name: '', agentId: 'b2' }],
      ['message', 'Auto mode', { name: 'settings', pid: 74994 }], ['message', '<img src=x onerror=alert(1)> hi', { name: '' }],
    ]);
    expect(only(items, 'user').map(u => u.text)).toEqual(['go']); // never a bubble, not even while it waited
  });
  it('the first sentence of a message', () => {
    for (const [body, first] of [
      ['Hi there, all of you. Then more.', 'Hi there, all of you.'], ['Use v2.1 of it, e.g. this one\nand go on. Next.', 'Use v2.1 of it, e.g. this one and go on.'], ['# Title\nText under it.', 'Title'], ['\n\n```c\nint x;\n```\nAfter', 'int x;'],
      ['See [the file](/a/b.md) and `code`.', 'See the file and code.'], ['', ''], ['---\n***', ''], ['a\u001b[31mred\u0007 word', 'ared word'], ['x'.repeat(400), `${'x'.repeat(239)}…`],
    ] as const) expect(firstSentence(body), body.slice(0, 30)).toBe(first);
  });

  it.each([
    '<bash-stdout> and <bash-stderr> show up in the chat. Please hide them.',
    '<bash-input>ls</bash-input> is what I see',
    '<task-notification> tags show up',
    '<task-notification><task-id>t9</task-id><status>failed</status></task-notification> what is this?',
    '<command-name> is what I see in the transcript',
    '<command-name>/x</command-name> is in the chat',
    '<local-command-stdout> too',
    '[Request interrupted by user] is shown twice',
    '[Request interrupted by user]',
  ])('what begins like the harness but was typed is the person\'s: %s', words => {
    const call = (): Script => new Script().me('go').calls('t', 'Bash', { command: 'serve', run_in_background: true }).gets('t', 'Command running in background with ID: t9', { stdout: '', stderr: '', backgroundTaskId: 't9' });
    const typed = call().me(words);
    expect(brief(parse(typed, { live: { up: true } }))).toEqual(['user:go', 'tool:Ran serve running', `user:${words}`]);
    expect(isPrompt(typed.recs.at(-1)!)).toBe(true);
    const queued = call().attach({ type: 'queued_command', prompt: words, commandMode: 'prompt', origin: { kind: 'human' } });
    expect(brief(parse(queued, { live: { up: true } }))).toEqual(['user:go', 'tool:Ran serve running', `user:${words}`]);
  });
  it('a slash command with a whole request in it is that request, in full', () => {
    const args = Array.from({ length: 30 }, (_, i) => `  line ${i} ${'word '.repeat(12)}`).join('\n');
    const cmd = (a: string): string => `<command-message>chart</command-message>\n<command-name>/chart</command-name>\n<command-args>${a}</command-args>`;
    const items = parse(new Script().user(cmd(args)).user('<local-command-stdout>noted</local-command-stdout>').says('ok'));
    expect(brief(items)).toEqual([`user:/chart ${args.trim()}`, 'event:command /chart\nnoted', 'say:ok']);
    expect(brief(parse(new Script().user(cmd('draw a pier'))))).toEqual(['event:command /chart draw a pier']);
    expect(only(parse(new Script().user(cmd('two\nlines'))), 'user')[0]!.text).toBe('/chart two\nlines');
    expect(brief(parse(new Script().queue('enqueue', `/chart ${args.trim()}`).queue('dequeue').user(cmd(args)), { live: { up: true } }))).toHaveLength(1); // not queued as well
  });
  it('keeps the indentation of the first line, not the empty lines around', () => {
    expect(only(parse(new Script().me('\n  \n    indented first\nsecond  \n\n')), 'user')[0]!.text).toBe('    indented first\nsecond');
  });

  it('keeps line breaks of any kind, and drops only what a terminal would obey', () => {
    expect(brief(parse(new Script().me('a\rb\r\nc\u001b[2Jd\te\u0000')))).toEqual(['user:a\nb\ncd\te']);
  });

  it('pasted text becomes a chip where it stood', () => {
    const p = pastedParts('Use <pasted_content id="25cb">\na\nb </pasted_content id="nope">\nc\n</pasted_content id="25cb"> and <pasted_content id="1">\nx\n</pasted_content id="1">\nok');
    expect(p.text).toBe('Use [Pasted text #25cb +3 lines] and [Pasted text #1 +1 lines]ok');
    expect(p.pasted.map(x => x.text)).toEqual(['a\nb </pasted_content id="nope">\nc', 'x']);
    expect(pastedParts('<pasted_content id="1">\nnever closed').pasted).toMatchObject([{ text: 'never closed' }]);
    expect(pastedParts('talks about <pasted_content>').pasted).toEqual([]);
    const [u] = only(parse(new Script().me(`see\n<pasted_content id="aa">\n${'x'.repeat(900)}\n</pasted_content id="aa">`)), 'user');
    expect(u!.pasted).toEqual([{ id: 'aa', lines: 1, head: 'x'.repeat(240) }]);
  });

  it('a withdrawn prompt goes, with what followed it', () => {
    const s = new Script().me('first').says('answer').me('teh typo', { uuid: 'typo', parentUuid: 'p1' }).attach({ type: 'total_tokens_reminder' }).me('the typo', { parentUuid: 'p1' }).says('ok');
    expect(brief(parse(s))).toEqual(['user:first', 'say:answer', 'user:the typo', 'say:ok']);
    const rewind = new Script().me('a', { parentUuid: 'r' }).says('A').me('b', { parentUuid: 'x' }).calls('t', 'Bash', { command: 'x' }).gets('t', 'y').me('a2', { parentUuid: 'r' });
    expect(brief(parse(rewind))).toEqual(['user:a2']);
    const restart = new Script().me('a', { parentUuid: null }).says('A').me('b', { parentUuid: null }); // a new chain, not a retry
    expect(brief(parse(restart))).toEqual(['user:a', 'say:A', 'user:b']);
    const empty = new Script().me('a', { parentUuid: null }).attach({ type: 'date' }).me('b', { parentUuid: null });
    expect(brief(parse(empty))).toEqual(['user:b']);
  });

  it('harness text around a workflow task', () => {
    expect(unwrapHarness('[Workflow harness — computed task] The task text below was computed:\n  Do this.\n\n    indented\n  And that.\n---\nNOTE: not the task')).toEqual({ kind: 'task', text: 'Do this.\n\n  indented\nAnd that.' });
    expect(unwrapHarness('[Workflow harness — user request] Relayed:\n  please').kind).toBe('request');
    expect(unwrapHarness('plain').kind).toBe('plain');
    const s = new Script({ isSidechain: true, agentId: 'a1' }).user('[Workflow harness — user request] Relayed:\n  please').user('[Workflow harness — computed task] Computed:\n  Draw it.').says('ok', { stop: 'end_turn' }).user('now this', { origin: { kind: 'coordinator', body: 'now this' } });
    expect(brief(parse(s, { agent: true }))).toEqual(['event:note Started for: please', 'user:Draw it.', 'say:ok', 'event:note Message: now this']);
    const pasted = new Script({ isSidechain: true, agentId: 'a1' }).user('[Workflow harness — user request] Relayed:\n  See <pasted_content id="25cb">\n  a\n  b\n  </pasted_content id="25cb"> first\n  <system-reminder>\n  not theirs\n  </system-reminder>');
    expect(brief(parse(pasted, { agent: true }))).toEqual(['event:note Started for: See [Pasted text #25cb +2 lines] first']);
  });

  it('shell commands', () => {
    const s = new Script().user('<bash-input>make & ls</bash-input>');
    expect(only(parse(s, { live: { up: true } }), 'shell')).toMatchObject([{ cmd: 'make & ls', running: true }]);
    expect(only(parse(s, { live: { up: false } }), 'shell')).toMatchObject([{ running: false }]);
    s.user('<bash-stdout>a</bash-stdout><bash-stderr></bash-stderr>');
    expect(only(parse(s, { live: { up: true } }), 'shell')).toMatchObject([{ stdout: 'a', stderr: '', running: false, truncated: false }]);
    expect(only(parse(new Script().user('<bash-input>x</bash-input>').me('next'), { live: { up: true } }), 'shell')).toMatchObject([{ running: false }]);
  });
});

describe('queued messages', () => {
  const texts = (s: Script, up = true): string[] => only(parse(s, { live: { up } }), 'user').map(u => `${u.text}${u.queued ? ' (queued)' : ''}`);
  const start = (): Script => new Script().me('go').calls('t', 'Bash', { command: 'x' });

  it('show while they wait, and once when they are taken', () => {
    const s = start().queue('enqueue', 'and this').queue('enqueue', 'and that');
    expect(texts(s)).toEqual(['go', 'and this (queued)', 'and that (queued)']);
    s.gets('t', 'ok').queue('remove', 'and this', { reason: 'absorbed_mid_turn' }).attach({ type: 'queued_command', prompt: 'and this', commandMode: 'prompt', origin: { kind: 'human' } }, { timestamp: new Date(T0).toISOString() });
    expect(texts(s)).toEqual(['go', 'and that (queued)', 'and this']);
    expect(only(parse(s), 'user').at(-1)!.ts).toBeGreaterThan(T0); // when it was taken, not when it was typed
    s.says('done').system('turn_duration', { durationMs: 1 }).queue('dequeue').me('and that', { promptSource: 'queued' });
    expect(texts(s)).toEqual(['go', 'and this', 'and that']);
  });
  it('the same text twice is two messages', () => {
    const s = start().queue('enqueue', 'x').queue('enqueue', 'x').queue('remove', 'x', { reason: 'absorbed_mid_turn' }).attach({ type: 'queued_command', prompt: 'x', commandMode: 'prompt' });
    expect(texts(s)).toEqual(['go', 'x (queued)', 'x']);
  });
  it('with an image: the queue has no text', () => {
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
    const s = start().queue('enqueue').queue('enqueue', 'other');
    expect(texts(s)).toEqual(['go', '[Image] (queued)', 'other (queued)']);
    s.queue('remove', 'look', { reason: 'absorbed_mid_turn' }).attach({ type: 'queued_command', prompt: [img, { type: 'text', text: 'look' }], commandMode: 'prompt', origin: { kind: 'human' } });
    expect(texts(s)).toEqual(['go', 'other (queued)', 'look']);
    expect(only(parse(s), 'user').at(-1)!.media).toMatchObject([{ how: 'pasted', w: 16 }]);
    const t = start().queue('enqueue').queue('dequeue').me([img, { type: 'text', text: 'like this' }], { promptSource: 'queued' });
    expect(texts(t)).toEqual(['go', 'like this']);
  });
  it('taken back, withdrawn, or lost with the process', () => {
    expect(texts(start().queue('enqueue', 'a').queue('enqueue', 'b').queue('popAll', 'b'))).toEqual(['go', 'a (queued)']);
    expect(texts(start().queue('enqueue', 'a').queue('enqueue', 'b').queue('popAll'))).toEqual(['go']);
    expect(texts(start().queue('enqueue', 'a').queue('remove', 'a'))).toEqual(['go']);
    expect(texts(start().queue('enqueue', 'a').me('later, typed'))).toEqual(['go', 'later, typed']);
    expect(texts(start().queue('enqueue', 'a'), false)).toEqual(['go']);
    expect(texts(start().queue('enqueue', '/compact').queue('dequeue').user('<command-name>/compact</command-name><command-args></command-args>'))).toEqual(['go']);
  });
  it('notices and agents in the queue are not messages', () => {
    expect(texts(start().queue('enqueue', '<task-notification><task-id>x</task-id></task-notification>').queue('enqueue', '<agent-message from="a">hi</agent-message>'))).toEqual(['go']);
  });
});

/* -------------------------------------------------------------------- rest */

describe('turns, models, modes, compaction', () => {
  it('says which model answered from where, once per change', () => {
    const s = new Script().me('a').says('1').says('2').says('3', { model: 'claude-haiku-5-5' }).says('4', { model: 'claude-haiku-5-5[1m]' }).says('5');
    expect(only(parse(s), 'event').map(e => `${e.id} ${e.text}`)).toEqual(['model:u4 Haiku 5.5 answered from here', 'model:u6 Opus 5.5 answered from here']);
  });
  it('mode changes, not repeats', () => {
    const s = new Script().raw({ type: 'permission-mode', permissionMode: 'auto' }).me('a', { permissionMode: 'auto' }).raw({ type: 'permission-mode', permissionMode: 'auto' }).raw({ type: 'permission-mode', permissionMode: 'plan' }).me('b', { permissionMode: 'default' });
    expect(only(parse(s), 'event').map(e => `${e.event} ${e.text}`)).toEqual(['mode Plan mode on', 'mode Asks before acting']);
  });
  it('compaction loses nothing and repeats nothing', () => {
    const s = new Script().me('a').says('A', { stop: 'end_turn' })
      .system('compact_boundary', { parentUuid: null, logicalParentUuid: 'u9', compactMetadata: { trigger: 'manual', preTokens: 180_400, postTokens: 900 } })
      .user([{ type: 'text', text: 'This session is being continued…' }], { isCompactSummary: true, timestamp: new Date(T0).toISOString() })
      .attach({ type: 'file', filename: '/w/a.c', content: { type: 'image', file: { base64: PNG, type: 'image/png' } } }).me('b').says('B');
    const items = parse(s);
    expect(brief(items)).toEqual(['user:a', 'say:A', 'event:compact You compacted the conversation, 180k to 900 tokens', 'user:b', 'say:B']);
    expect(only(items, 'user').every(u => !u.media.length)).toBe(true);
  });
  it('an attached image belongs to the prompt', () => {
    const s = new Script().me('see @pic.png').attach({ type: 'file', filename: 'pic.png', content: { type: 'image', file: { base64: PNG, type: 'image/png' } } });
    expect(only(parse(s), 'user')[0]!.media).toMatchObject([{ how: 'sent', path: '/w/pic.png', w: 16, h: 8 }]);
  });
  it('errors of the service are notes, tries are one line', () => {
    const s = new Script().me('a').system('api_error', { retryAttempt: 1, maxRetries: 10 }).system('api_error', { retryAttempt: 2, maxRetries: 10 })
      .add('assistant', { message: { id: 'x', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Limit reached' }] }, isApiErrorMessage: true })
      .add('assistant', { message: { id: 'y', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] } });
    expect(brief(parse(s))).toEqual(['user:a', 'event:note Claude could not be reached, try 2 of 10', 'event:note Limit reached']);
  });
  it('turn ends', () => { expect(only(parse(new Script().me('a').says('b').system('turn_duration', { durationMs: 1234 })), 'turn')).toMatchObject([{ durMs: 1234 }]); });
  it('thinking: a mark when it is empty, text when it is there', () => {
    expect(parse(new Script().block({ type: 'thinking', thinking: '' }).block({ type: 'thinking', thinking: 'hm' }).block({ type: 'redacted_thinking', data: 'x' }))).toMatchObject([{ k: 'thinking', chars: 0 }, { k: 'thinking', chars: 2, text: 'hm' }, { k: 'thinking', chars: 0 }]);
  });
  it('tasks: one list for a run of calls, named from disk when their creation was not read', () => {
    const upd = (s: Script, id: string, taskId: string, status: string): Script => s.calls(id, 'TaskUpdate', { taskId, status }).gets(id, 'ok', { success: true, taskId, statusChange: { from: 'pending', to: status } });
    const s = new Script().me('a');
    upd(s, 'x', '7', 'in_progress').says('b');
    upd(s, 'y', '7', 'completed'); upd(s, 'z', '8', 'deleted');
    const items = parse(s, { tasks: [{ id: '7', subject: 'Seven', status: 'completed' }, { id: '8', subject: 'Eight', status: 'pending' }] });
    expect(only(items, 'todo')).toMatchObject([{ id: 'todo:x', items: [{ text: 'Seven', state: 'doing' }, { text: 'Eight', state: 'todo' }] }, { id: 'todo:y', items: [{ text: 'Seven', state: 'done' }] }]);
    expect(only(items, 'tool').map(t => t.title)).toEqual(['Started: Seven', 'Finished: Seven', 'Updated the list']);
    const old = parse(new Script().me('a').calls('w', 'TodoWrite', { todos: [{ content: 'One', status: 'completed', activeForm: 'x' }, { content: 'Two', status: 'pending' }] }).gets('w', 'ok'));
    expect(only(old, 'todo')).toMatchObject([{ items: [{ text: 'One', state: 'done' }, { text: 'Two', state: 'todo' }] }]);
  });
});

describe('robustness', () => {
  it('ignores what it does not know, and never throws', () => {
    const odd: Rec[] = [
      {}, { type: 'user' }, { type: 'user', message: null }, { type: 'user', message: { content: 5 } }, { type: 'user', message: { content: [null, 1, 'x', { type: 'tool_result' }] } }, { type: 'assistant' },
      { type: 'assistant', message: { content: [{ type: 'tool_use' }, { type: 'tool_use', id: 'z', name: 5, input: 'no' }, { type: 'mystery' }, null] } }, { type: 'attachment' }, { type: 'attachment', attachment: { type: 'future' } },
      { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 9 } }, { type: 'system', subtype: 'future', content: 'x' }, { type: 'queue-operation' }, { type: 'queue-operation', operation: 'enqueue', content: 4 },
      { type: 'permission-mode' }, { type: 'future-type' }, { type: 'system', subtype: 'turn_duration' }, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'z', content: { odd: true } }] }, toolUseResult: 7 },
      { type: 'assistant', message: { id: 1, model: 4, content: 'a string', usage: 'x' } },
    ];
    const s = new Script();
    for (const r of odd) s.raw(r);
    s.me('still here');
    expect(brief(parse(s)).at(-1)).toBe('user:still here');
  });
  it('agents inside a main file (very old builds) are not shown in it', () => {
    expect(brief(parse(new Script().me('a').user('agent task', { isSidechain: true }).says('b')))).toEqual(['user:a', 'say:b']);
  });
  it('the same record twice is one item', () => {
    const s = new Script().me('a').says('b').calls('t', 'Bash', { command: 'x' }).gets('t', 'y');
    for (const r of structuredClone(s.recs)) s.raw(r);
    expect(brief(parse(s))).toEqual(['user:a', 'say:b', 'tool:Ran x ok']);
  });
  it('is not slowed down by hostile text', () => {
    const sp = ' '.repeat(120_000), t0 = performance.now();
    for (const bad of [sp, `${sp}x`, `<system-reminder>${sp}`, `a${sp}<system-reminder>${sp}b`, `x\r${'y'.repeat(120_000)}`, `<tool_use_error>${sp}x`, `<persisted-output>\nOutput too large (1). Full output saved to: /x\n${sp}x`, '<task-notification>' + '<result>'.repeat(15_000), '\u001b['.repeat(60_000), 'http://'.repeat(16_000)]) {
      const s = new Script().me(bad).user(bad).calls('t', 'Bash', { command: `gh pr create ${bad}` }).gets('t', bad, undefined, { is_error: bad.startsWith('<tool') }).attach({ type: 'queued_command', prompt: bad, commandMode: 'prompt' }).queue('enqueue', bad);
      parse(s);
      ownWords(bad); clean(bad); parseNotice(bad); persistedOutput(bad); commandTitle(bad); oneLine(bad);
    }
    for (const bit of ['git ', '"\\', '\'"\'', '$(', '$(a)', '`', '(', '" "', 'A=1 ', '<<A\n', '#\n', 'curl -X ', '"url":"http://', '\\\n', '|', '| ', 'gh -R ', ' ']) {
      const bad = bit.repeat(16_000);
      openedPr('Bash', { command: bad }, bad); openedPr('Bash', { command: `gh pr create ${bad}` }, bad); commandTitle(`${bad}x`); commandTitle(`x${bad}x`);
    }
    expect(performance.now() - t0).toBeLessThan(6000);
  });
  it('heads do not keep the text they came from', () => {
    const big = `${'word '.repeat(20_000)}`, h = own(big.slice(0, 50));
    expect(h).toBe(big.slice(0, 50));
    expect(own('short')).toBe('short');
  });
  it('what is skipped before parsing', () => {
    expect(wantLine('{"parentUuid":null,')).toBe(true);
    expect(wantLine('{"type":"queue-operation","operation"')).toBe(true);
    expect(wantLine('{"type":"something-new"')).toBe(true);
    for (const t of ['api-request-blob', 'file-history-snapshot', 'ai-title', 'mode']) expect(wantLine(`{"type":"${t}","x"`)).toBe(false);
  });
});

describe('what the records add up to', () => {
  it('for a feed', () => {
    const p = parser({ agent: true });
    const run = (s: Script): Parser => { for (const l of s.lines) p.push(l); return p; };
    run(new Script({ isSidechain: true, gitBranch: 'main' }).user('Do the thing').block({ type: 'text', text: 'Looking' }, { usage: { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 100 } }).calls('a', 'Read', { file_path: '/w/a' }).gets('a', 'x'));
    expect(p.info).toMatchObject({ records: 4, toolCalls: 1, contextTokens: 115, prompt: 'Do the thing', lastText: 'Looking', lastAction: 'Read a', cwd: '/w', branch: 'main', firstTs: T0 + 1000, lastTs: T0 + 4000, model: { label: 'Opus 5.5' } });
    expect(p.info.end).toBeUndefined();
    run(new Script().calls('so', 'StructuredOutput', { ok: true, files: ['a'] }));
    expect(p.info.end).toBeUndefined();
    run(new Script().gets('so', 'ok'));
    expect(p.info).toMatchObject({ end: 'done', report: '{"ok":true,"files":["a"]}' });
    run(new Script().says('more'));
    expect(p.info.end).toBeUndefined();
    run(new Script().says('the end', { stop: 'end_turn' }));
    expect(p.info.end).toBe('done');
    run(new Script().user([{ type: 'text', text: '[Request interrupted by user]' }]));
    expect(p.info.end).toBe('interrupted');
    run(new Script().add('assistant', { message: { model: '<synthetic>', content: [{ type: 'text', text: 'Limit' }] }, isApiErrorMessage: true }));
    expect(p.info).toMatchObject({ end: 'failed', error: 'Limit' });
  });
});

describe('diffText', () => {
  it('trims what is equal and keeps context', () => {
    const a = Array.from({ length: 30 }, (_, i) => `l${i}`), b = [...a];
    b[10] = 'changed'; b.splice(20, 1);
    const d = diffText(a.join('\n'), b.join('\n'));
    expect(d.lines.filter(l => l[0] !== ' ')).toEqual(['-l10', '+changed', '-l20']);
    expect(d.lines[0]).toBe(' l7');
    expect(d.lines.at(-1)).toBe(' l23');
  });
  it('handles empty and enormous sides', () => {
    expect(diffText('', 'a\nb').lines).toEqual(['+a', '+b']);
    expect(diffText('a', '').lines).toEqual(['-a']);
    const t0 = performance.now();
    const big = diffText(Array.from({ length: 5000 }, (_, i) => `a${i}`).join('\n'), Array.from({ length: 5000 }, (_, i) => `b${i}`).join('\n'));
    expect(big.lines).toHaveLength(10_000);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
