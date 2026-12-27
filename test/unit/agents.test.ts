import { appendFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentsFeed, AgentSummary } from '../../shared/types.ts';
import { silentLog } from '../../server/log.ts';
import { createCounts, Journal, lastAgentCounts, makeAgents, parseRun, reportLine, resultHead, runStatus, recent, scriptMeta, subagentStatus, workflowAgentStatus, worksAgain } from '../../server/claude/agents.ts';
import { createHistory, type HistoryModule } from '../../server/claude/history.ts';
import { EAGER } from '../../server/claude/made.ts';
import { createMedia, type MediaModule } from '../../server/claude/media.ts';
import { createLiveness } from '../../server/claude/paths.ts';
import { tailHelpers } from '../../server/claude/tail.ts';
import type { Config } from '../../server/services.ts';

const FIXTURE = fileURLToPath(new URL('../fixtures/claude', import.meta.url));
const FX = '5e11ab1e-0000-4000-8000-00000000000a';

/* ------------------------------------------------------------------- rules */

describe('journal', () => {
  const j = (...rs: object[]): Journal => { const x = new Journal(); for (const r of rs) x.add(r as Record<string, unknown>); return x; };
  const start = (key: string, agentId: string, o: object = {}): object => ({ type: 'started', key, agentId, label: 'L', phase: 'P', ...o });
  it('only the last try of a key counts, unless an earlier one has its own end', () => {
    const x = j({ type: 'launched' }, start('k', 'a1'), start('k', 'a2'), start('m', 'b1'), { type: 'failed', key: 'm', agentId: 'b1' }, start('m', 'b2'), { type: 'result', key: 'm', agentId: 'b2', result: { ok: 1 } });
    expect(x.tries.map(t => [t.agentId, x.stateOf(t), t.n])).toEqual([['a1', 'superseded', 1], ['a2', 'open', 2], ['b1', 'failed', 1], ['b2', 'done', 2]]);
    expect(x.launches).toBe(1);
  });
  it('labels may repeat; keys decide', () => {
    const x = j(start('k1', 'a1'), start('k2', 'a2'));
    expect(x.tries.map(t => x.stateOf(t))).toEqual(['open', 'open']);
  });
  it('odd records do no harm', () => {
    const x = j({ type: 'started', key: 'k', agentId: '' }, { type: 'result', key: 'none', agentId: 'none' }, { type: 'restoring' }, {}, { type: 'result', key: 'k2' }, start('k', 'a1'), { type: 'result', key: 'k', result: 'x'.repeat(70_000) });
    expect(x.tries.length).toBe(1);
    expect(x.tries[0]!.ended).toBe('done');
    expect(x.tries[0]!.result!.length).toBeLessThanOrEqual(400);
  });
});

describe('a feed of very many', () => {
  const ag = (id: string, o: object = {}): AgentSummary => ({ id, sid: 's', kind: 'workflow', label: id, depth: 1, status: 'done', toolCalls: 0, line: '', made: { images: 0, files: 0 }, ...o }) as AgentSummary;
  const wf = (id: string, agentIds: string[], status = 'done') => ({ id, sid: 's', name: id, status, phases: [], agentIds, totals: { agents: 0, running: 0, done: 0, failed: 0 }, logs: [] }) as unknown as AgentsFeed['workflows'][number];
  it('has what runs and what came last', () => {
    const flows = Array.from({ length: 300 }, (_, i) => wf(`w${i}`, [`a${i}x`, `a${i}y`], i === 3 ? 'running' : 'done'));
    const agents = [...flows.flatMap((w, i) => w.agentIds.map(id => ag(id, { workflowId: w.id, ...(id === 'a3x' || id === 'a8y' ? { status: 'running' } : {}) }))), ...Array.from({ length: 500 }, (_, i) => ag(`p${i}`, { kind: 'subagent', ...(i === 499 ? { parentAgentId: 'p2' } : {}), ...(i === 2 ? { parentAgentId: 'p1' } : {}), ...(i === 7 ? { status: 'queued' } : {}) }))];
    const f = recent(agents, flows), ids = new Set(f.agents.map(a => a.id));
    expect(f.workflows.map(w => w.id)).toEqual(['w3', 'w8', ...Array.from({ length: 75 }, (_, i) => `w${225 + i}`)]);
    for (const x of ['a3x', 'a3y', 'a8y', 'a225x', 'a299y', 'p7', 'p300', 'p499', 'p2', 'p1']) expect(ids.has(x), x).toBe(true);
    for (const x of ['a0x', 'a224y', 'p8', 'p299']) expect(ids.has(x), x).toBe(false);
    expect(f.older).toEqual({ agents: agents.length - f.agents.length, workflows: 300 - 77 });
    expect(f.agents.map(a => a.id)).toEqual(agents.filter(a => ids.has(a.id)).map(a => a.id)); // in their order
    const one = recent([...agents, ag('p500', { kind: 'subagent' })], flows); expect(one.agents.length).toBe(f.agents.length + 1); // one more pushes nothing out
  });
  it('is everything when there are not so many, and stays bounded with huge runs', () => {
    const few = [ag('a'), ag('b')]; expect(recent(few, [wf('w', ['a'])])).toEqual({ agents: few, workflows: [wf('w', ['a'])] });
    const flows = Array.from({ length: 20 }, (_, i) => wf(`w${i}`, Array.from({ length: 200 }, (_x, k) => `a${i}-${k}`))), agents = flows.flatMap(w => w.agentIds.map(id => ag(id, { workflowId: w.id })));
    expect(recent(agents, flows).agents.length).toBe(600); expect(recent(agents, flows).workflows.map(w => w.id)).toEqual(['w17', 'w18', 'w19']);
  });
});

describe('status', () => {
  it('of a subagent', () => {
    const s = (o: object) => subagentStatus({ live: true, lastTs: 1000, ...o });
    expect(s({ item: 'running' })).toBe('running');
    expect(s({ item: 'running', end: 'done' })).toBe('done'); // its notice has not come yet
    expect(s({ item: 'ok', itemEnd: 1000 })).toBe('done');
    expect(s({ item: 'error', itemEnd: 1000 })).toBe('failed');
    expect(s({ item: 'interrupted', itemEnd: 1000 })).toBe('stopped');
    expect(s({ item: 'ok', itemEnd: 1000, lastTs: 900_000 })).toBe('running'); // it was sent a message
    expect(s({ item: 'ok', itemEnd: 1000, lastTs: 900_000, live: false })).toBe('done');
    expect(s({ end: 'interrupted', item: 'running' })).toBe('stopped');
    expect(s({ end: 'failed', item: 'running' })).toBe('failed');
    expect(s({ item: 'running', live: false })).toBe('stopped');
    expect(s({ item: 'running', procStart: 50_000 })).toBe('stopped'); // it ran in an earlier process
    expect(s({ item: 'running', procStart: 500 })).toBe('running');
    expect(s({ stopped: true })).toBe('stopped');
  });
  it('of a workflow agent', () => {
    const s = workflowAgentStatus;
    expect(s({ runLive: true, journal: 'open' })).toBe('running');
    expect(s({ runLive: false, journal: 'open' })).toBe('stopped');
    expect(s({ runLive: true, journal: 'superseded', end: 'done' })).toBe('stopped');
    expect(s({ runLive: false, journal: 'done', row: 'error' })).toBe('done');
    expect(s({ runLive: false, row: 'error' })).toBe('failed');
    expect(s({ runLive: false, row: 'progress' })).toBe('stopped');
    expect(s({ runLive: true, journal: 'open', end: 'failed' })).toBe('running'); // it is retried
    expect(s({ runLive: true, journal: 'open', end: 'done' })).toBe('done');
  });
  it('of one that goes on after its part of a run is done', () => {
    const w = (o: object) => worksAgain({ live: true, second: false, lastTs: 100_000, quietMs: 0, ...o });
    expect(w({ second: true })).toBe(true); // it was sent a message and has a second file
    expect(w({ journal: 'done', runEnd: 90_000 })).toBe(true); // in its own file, after the run
    expect(w({ journal: 'done', quietMs: 5000 })).toBe(true); // in its own file, while the run goes on
    expect(w({ journal: 'done', quietMs: 1000 })).toBe(false); // the end in its records is about to come
    expect(w({ journal: 'done', runEnd: 99_000 })).toBe(false);
    expect(w({ second: true, end: 'done' })).toBe(false);
    expect(w({ second: true, live: false })).toBe(false);
    expect(w({ second: true, procStart: 200_000 })).toBe(false); // in an earlier process
    expect(w({ second: true, lastTs: undefined })).toBe(false);
  });
  it('of a run', () => {
    const now = Date.now();
    expect(runStatus({ live: true, summary: { status: 'completed', at: 5 } })).toBe('done');
    expect(runStatus({ live: true, summary: { status: 'killed', at: 5 } })).toBe('stopped');
    expect(runStatus({ live: true, summary: { status: 'failed', at: 5 } })).toBe('failed');
    expect(runStatus({ live: true, call: { status: 'running', ts: now }, journalAt: now })).toBe('running');
    expect(runStatus({ live: true, call: { status: 'running', ts: now }, summary: { status: 'completed', at: now - 60_000 } })).toBe('running'); // resumed
    expect(runStatus({ live: false, call: { status: 'running', ts: now } })).toBe('stopped');
    expect(runStatus({ live: true, procStart: now, call: { status: 'running', ts: now - 600_000 }, journalAt: now - 500_000 })).toBe('stopped');
    expect(runStatus({ live: true, call: { status: 'ok', ts: now - 60_000 }, journalAt: now })).toBe('running'); // the summary is on its way
    expect(runStatus({ live: true, call: { status: 'ok', ts: now - 120_000 }, journalAt: now - 60_000 })).toBe('done');
    expect(runStatus({ live: true, call: { status: 'error', ts: now } })).toBe('failed');
  });
});

describe('texts', () => {
  it('planned phases are read from a script as text', () => {
    const m = scriptMeta(`// hi\nexport const meta = {\n  name: 'coast',\n  description: "Survey it's \\"all\\"",\n  phases: [{ title: 'Survey', detail: 'a ] b' }, { title: \`Draw\` }, { detail: 'no title' }],\n}\nconst phases = [{ title: 'not this' }]\nawait agent('title: "nor this"')`);
    expect(m).toEqual({ name: 'coast', description: 'Survey it\'s "all"', phases: [{ title: 'Survey', detail: 'a ] b' }, { title: 'Draw' }] });
    expect(scriptMeta('nothing here')).toEqual({ phases: [] });
    expect(scriptMeta('export const meta = {').phases).toEqual([]);
  });
  it('one line out of a report', () => {
    expect(reportLine('## Result\n\nAll good')).toBe('Result');
    expect(reportLine('{"summary":"Built the **thing**","files":[1]}')).toBe('Built the thing');
    expect(reportLine('{"miles":41,"ok":true,"issues":[],"who":["a","b"]}')).toBe('miles: 41, ok: true, issues: none, who: a, b');
    expect(reportLine('{"notes":"x","message":"Cut off in the mid')).toBe('Cut off in the mid');
    expect(reportLine('[1,2]')).toBe('2 entries');
    expect(reportLine('')).toBe('');
  });
  it('heads are bounded and clean', () => {
    expect(resultHead({ a: 'x'.repeat(9000), b: 1 }, 200).length).toBeLessThanOrEqual(200);
    expect(resultHead('\u001b[31mred\u001b[0m', 50)).toBe('red');
    expect(resultHead(undefined, 50)).toBe('');
  });
  it('a summary with odd parts', () => {
    expect(parseRun({ runId: 'x', status: 'completed', phases: [null, { title: 'A' }], logs: ['l', 5], workflowProgress: [null, { type: 'workflow_phase' }, { type: 'workflow_agent', state: 'error' }], result: { ok: true } }))
      .toMatchObject({ phases: [{ title: 'A' }], logs: ['l'], rows: [{ label: 'agent', state: 'error', cached: false }], result: '{\n "ok": true\n}' });
    expect(parseRun(null)).toBeNull();
  });
});

/* ------------------------------------------------------------------- feeds */

let root: string, claudeDir: string, up: boolean, open: { h: HistoryModule; media: MediaModule }[];
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'agents-'))); claudeDir = join(root, 'claude'); up = true; open = []; });
afterEach(async () => { for (const o of open) { o.h.stop(); await o.media.stop(); } rmSync(root, { recursive: true, force: true }); });

function history(): HistoryModule {
  const config: Config = { hostId: 'box', hostName: 'Box', bind: '127.0.0.1', port: 0, token: '', allowedHosts: [], dataDir: join(root, 'data'), configDir: join(root, 'config'), claudeDir, claudeBin: 'claude', home: join(root, 'home'), peers: [], build: { sha: 'x', builtAt: 0, client: 'x', protocol: 1 }, clientDir: '' };
  const media = createMedia(config, silentLog);
  const h = createHistory(config, silentLog, media, { liveness: createLiveness(claudeDir, { alive: () => up, startTimes: async () => new Map(), pollMs: 50 }) });
  open.push({ h, media });
  return h;
}
const pick = (f: AgentsFeed, id: string): AgentSummary => { const a = f.agents.find(x => x.id === id); if (!a) throw new Error(`no agent ${id}`); return a; };
const until = async (what: () => boolean, ms = 8000): Promise<void> => { const t = Date.now(); while (!what()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };

describe('the fixture session', () => {
  beforeEach(() => { cpSync(FIXTURE, claudeDir, { recursive: true }); });

  it('while it runs', async () => {
    const f = await history().agents(FX);
    expect(new Set(f.agents.map(a => a.id)).size).toBe(f.agents.length);
    expect(f.agents.length).toBe(15);
    expect(f.agents.every(a => a.label && a.line && a.sid === FX)).toBe(true);
    expect(pick(f, 'a000000000000fa01')).toMatchObject({ kind: 'subagent', status: 'done', label: 'Survey the coastline', itemId: 'toolu_fx_agent_fg', depth: 1, line: 'Bounds are 41.2 to 41.9 north.', made: { images: 1 }, latestMedia: { name: 'wave.png' } });
    expect(pick(f, 'a000000000000fa03')).toMatchObject({ depth: 2, parentAgentId: 'a000000000000fa01', itemId: 'toolu_fx_fg_nested' });
    expect(pick(f, 'a000000000000fa04')).toMatchObject({ status: 'running', line: 'Ran node tools/sketch.js buoy' });
    expect(pick(f, 'a000000000000fa04').endedAt).toBeUndefined();
    expect(pick(f, 'a000000000000fa05')).toMatchObject({ status: 'failed' });
    expect(pick(f, 'a000000000000fa05').error).toContain('limit');
    expect(pick(f, 'a0000000000d0e001')).toMatchObject({ kind: 'workflow', status: 'stopped', workflowId: 'wf_d0e10000-001', phase: 'Build', label: 'impl:pier' });
    expect(pick(f, 'a0000000000d0e002')).toMatchObject({ status: 'done', label: 'impl:pier (retry 1)', line: 'layer: pier, ok: true' });
    expect(pick(f, 'a0000000000d0e003')).toMatchObject({ status: 'failed', error: "You've hit your session limit" });
    expect(pick(f, 'a0000000000011fe3')).toMatchObject({ status: 'running', phase: 'Survey', itemId: 'toolu_fx_wf_live' });
    expect(pick(f, 'a0000000000d0e004').model).toEqual({ id: 'claude-madeup-1', label: 'Madeup' });
  });

  it('its runs', async () => {
    const f = await history().agents(FX);
    const [dead, done, live] = f.workflows;
    expect(dead).toMatchObject({ id: 'wf_dead0000-003', status: 'stopped' });
    expect(done).toMatchObject({ id: 'wf_d0e10000-001', name: 'map-layers', status: 'done', itemId: 'toolu_fx_wf_done', totals: { agents: 3, running: 0, done: 2, failed: 1, tokens: 72000, toolCalls: 9 }, logs: ['impl:buoy failed, continuing'] });
    expect(done!.phases.map(p => [p.title, p.agentIds.length])).toEqual([['Build', 3], ['Review', 1]]);
    expect(live).toMatchObject({ id: 'wf_11fe0000-002', name: 'coast-survey', status: 'running', summary: 'Survey the whole coast', totals: { agents: 4, running: 3, done: 1, failed: 0 } });
    expect(live!.phases.map(p => p.title)).toEqual(['Survey', 'Draw', 'Check']); // planned, from the script
    for (const w of f.workflows) expect(w.phases.flatMap(p => p.agentIds).every(id => w.agentIds.includes(id))).toBe(true);
  });

  it('once its process is gone nothing runs', async () => {
    up = false;
    const f = await history().agents(FX);
    expect(f.agents.filter(a => a.status === 'running' || a.status === 'queued')).toEqual([]);
    expect(f.workflows.map(w => w.status)).toEqual(['stopped', 'done', 'stopped']);
    expect(f.agents.every(a => a.endedAt !== undefined)).toBe(true);
  });

  it('is the same after a restart, and is given to a subscriber at once', async () => {
    const a = await history().agents(FX), b = await history().agents(FX);
    expect(b.agents).toEqual(a.agents);
    expect(b.workflows).toEqual(a.workflows);
    const h = history(), seen: AgentsFeed[] = [];
    const off = h.subscribeAgents(FX, f => seen.push(f));
    await until(() => seen.length > 0 && seen.at(-1)!.agents.length === 15 && seen.at(-1)!.agents.every(x => x.startedAt));
    expect(lastAgentCounts(claudeDir, FX, Date.now())).toEqual({ agents: { running: 4, failed: 1, total: 13 }, workflows: { running: 1, total: 3 } }); // the other one that failed was in a run that is over
    expect(lastAgentCounts(claudeDir, FX, Date.now(), undefined, Date.now() + 60_000)!.agents.failed).toBe(0); // and this one before the person wrote last
    off();
  });

  it('what was counted while it was dark is not said of it once it runs', async () => {
    up = false;
    await history().agents(FX);
    const now = Date.now();
    expect(lastAgentCounts(claudeDir, FX, now, false)).toMatchObject({ agents: { running: 0, total: 13 } });
    expect(lastAgentCounts(claudeDir, FX, now, true)).toBeUndefined();
  });

  it('counts for the list agree with the feed', async () => {
    const f = await history().agents(FX);
    const fan = [{ id: 'a000000000000fa04', kind: 'agent', done: false, failed: false, started: true }, { id: 'a000000000000fa05', kind: 'agent', done: true, failed: true, started: true }, { id: 'a0000000000011fe3', kind: 'workflow', done: false, failed: false, started: true }, { id: 'a0000000000011fe4', kind: 'workflow', done: false, failed: false, started: true }, { id: 'a0000000000011fe5', kind: 'workflow', done: false, failed: false, started: true }];
    const c = await createCounts(claudeDir).counts(FX, { live: true, fan });
    expect(c.agents.running).toBe(f.agents.filter(a => a.status === 'running').length);
    expect(c).toEqual({ agents: { running: 4, failed: 1, total: 13 }, workflows: { running: 1, total: 3 } });
    expect(await createCounts(claudeDir).counts('00000000-0000-4000-8000-000000000000', { live: true })).toEqual({ agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 } });
  });
});

describe('a session that is being written', () => {
  const sid = 'abcdef01-0000-4000-8000-000000000001', wf = 'wf_0001';
  const aid = (n: number): string => `a${String(n).padStart(16, '0')}`;
  let t = Date.now() - 60_000;
  const rec = (o: object, agentId?: string): string => JSON.stringify({ parentUuid: 'p', isSidechain: !!agentId, ...(agentId ? { agentId } : {}), ...o, uuid: `u${t}`, timestamp: new Date(t += 10).toISOString(), cwd: root, sessionId: sid }) + '\n';
  const main = (): string => join(claudeDir, 'projects', '-w', `${sid}.jsonl`);
  const dir = (): string => join(claudeDir, 'projects', '-w', sid, 'subagents', 'workflows', wf);
  const put = (f: string, text: string): void => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
  const use = (id: string, name: string, input: object, agentId?: string): string => rec({ type: 'assistant', message: { role: 'assistant', id: `m${id}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 1000 } } }, agentId);
  const res = (id: string, content: string, r?: object, agentId?: string): string => rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, ...(r ? { toolUseResult: r } : {}) }, agentId);
  const task = (n: number): string => rec({ type: 'user', message: { role: 'user', content: `Task ${n}` } }, aid(n));
  const agent = (n: number): string => join(dir(), `agent-${aid(n)}.jsonl`);
  const start = (n: number): void => {
    put(join(dir(), `agent-${aid(n)}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', description: `job:${n}`, workflowPhase: 'Work', spawnDepth: 1 }));
    put(agent(n), task(n));
    appendFileSync(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'started', key: `k${n}`, agentId: aid(n), label: `job:${n}`, phase: 'Work' }) + '\n');
  };
  beforeEach(() => {
    t = Date.now() - 60_000;
    put(join(claudeDir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: sid, kind: 'bg', status: 'busy', startedAt: t - 1000, jobId: 'abcdef01' }));
    put(main(), rec({ type: 'user', message: { role: 'user', content: 'go' }, origin: { kind: 'human' } }) + use('toolu_w', 'Workflow', { script: 'x' }) + res('toolu_w', 'started', { status: 'async_launched', runId: wf, taskId: 'tk1', workflowName: 'jobs' }));
    put(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'launched' }) + '\n');
  });

  it('commands left in the background, of the session and of agents that run, until they end', async () => {
    const bg = (id: string, task: string, command: string, a?: string): string => use(id, 'Bash', { command, run_in_background: true }, a) + res(id, `Command running in background with ID: ${task}. Output is being written to: /x/${task}.output`, { backgroundTaskId: task }, a);
    start(1);
    appendFileSync(main(), bg('toolu_a', 'bdev00001', 'npm run dev') + use('toolu_b', 'Bash', { command: 'ls' }) + res('toolu_b', 'x'));
    appendFileSync(agent(1), bg('toolu_c', 'bbuild001', 'make all', aid(1)));
    const h = history();
    let last: AgentsFeed | undefined;
    const off = h.subscribeAgents(sid, f => { last = f; }), now = () => last?.commands?.map(c => [c.id, c.agentId, c.cmd]);
    await until(() => now()?.length === 2);
    expect(now()).toEqual([['toolu_a', undefined, 'npm run dev'], ['toolu_c', aid(1), 'make all']]);
    appendFileSync(main(), rec({ type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>\n<task-id>bdev00001</task-id>\n<status>completed</status>\n<summary>Background command "npm run dev" completed</summary>\n</task-notification>' } }));
    await until(() => now()?.length === 1);
    expect(now()).toEqual([['toolu_c', aid(1), 'make all']]);
    up = false; // nothing runs without its process
    await until(() => now()?.length === 0);
    off();
  });

  it('of very many agents those that moved last are read, the others say what their run wrote down, and one that moves again is read', async () => {
    const was = { ...EAGER }, old = new Date(Date.now() - 12 * 3_600_000);
    EAGER.agents = 3;
    try {
      const over = join(claudeDir, 'projects', '-w', sid, 'subagents', 'workflows', 'wf_old1'), plainDir = join(claudeDir, 'projects', '-w', sid, 'subagents');
      const gone = (n: number): string => join(over, `agent-${aid(n)}.jsonl`);
      for (let n = 10; n < 16; n++) { put(gone(n), task(n) + use(`o${n}`, 'Bash', { command: 'ls' }, aid(n)) + res(`o${n}`, 'ok', undefined, aid(n))); utimesSync(gone(n), old, old); }
      put(join(claudeDir, 'projects', '-w', sid, 'workflows', 'wf_old1.json'), JSON.stringify({ runId: 'wf_old1', workflowName: 'long ago', status: 'completed', startTime: old.getTime(), durationMs: 60_000,
        workflowProgress: [10, 11, 12, 13, 14, 15].map(n => ({ type: 'workflow_agent', agentId: aid(n), label: `old:${n}`, phaseTitle: 'Past', state: n === 15 ? 'error' : 'done', error: n === 15 ? 'It broke' : undefined, startedAt: old.getTime(), durationMs: 1000, tokens: 700 + n, toolCalls: 9 })) }));
      put(join(plainDir, `agent-${aid(20)}.jsonl`), task(20)); put(join(plainDir, `agent-${aid(20)}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'Left long ago', toolUseId: 'toolu_gone' })); utimesSync(join(plainDir, `agent-${aid(20)}.jsonl`), old, old);
      for (let n = 1; n < 6; n++) start(n); // more than three, but they move now
      const h = history();
      let last: AgentsFeed | undefined;
      const off = h.subscribeAgents(sid, f => { last = f; }), of = (n: number): AgentSummary | undefined => last?.agents.find(a => a.id === aid(n));
      await until(() => [1, 2, 3, 4, 5].every(n => of(n)?.status === 'running' && of(n)?.startedAt !== undefined) && last!.agents.length === 12);
      expect([10, 15].map(n => { const a = of(n)!; return [a.status, a.label, a.phase, a.tokens, a.toolCalls, a.error]; })).toEqual([['done', 'old:10', 'Past', 710, 9, undefined], ['failed', 'old:15', 'Past', 715, 9, 'It broke']]);
      expect(of(20)).toMatchObject({ status: 'stopped', label: 'Left long ago', toolCalls: 0 }); // nobody knows how it ended, and it does not run
      expect(of(20)!.startedAt).toBe(of(20)!.updatedAt);
      expect(last!.workflows.find(w => w.id === 'wf_old1')).toMatchObject({ name: 'long ago', status: 'done', totals: { agents: 6, done: 5, failed: 1 } });
      appendFileSync(gone(12), use('o12b', 'Bash', { command: 'echo again' }, aid(12)) + res('o12b', 'ok', undefined, aid(12)));
      await until(() => of(12)?.toolCalls === 2, 20_000); // read from its start now
      expect(of(11)!.toolCalls).toBe(9);
      off();
    } finally { Object.assign(EAGER, was); }
  }, 40_000);

  it('one that goes on in a second file is read again at once', async () => {
    const was = { ...EAGER }, old = new Date(Date.now() - 12 * 3_600_000);
    EAGER.agents = 0;
    try {
      const over = join(claudeDir, 'projects', '-w', sid, 'subagents', 'workflows', 'wf_old2'), first = join(over, `agent-${aid(41)}.jsonl`);
      put(first, task(41) + use('s1', 'Bash', { command: 'ls' }, aid(41)) + res('s1', 'ok', undefined, aid(41))); utimesSync(first, old, old);
      put(join(claudeDir, 'projects', '-w', sid, 'workflows', 'wf_old2.json'), JSON.stringify({ runId: 'wf_old2', workflowName: 'w', status: 'completed', startTime: old.getTime(), durationMs: 1000, workflowProgress: [{ type: 'workflow_agent', agentId: aid(41), label: 'x', state: 'done', startedAt: old.getTime(), durationMs: 5, toolCalls: 7 }] }));
      const h = history();
      let last: AgentsFeed | undefined;
      const off = h.subscribeAgents(sid, f => { last = f; }), of = (): AgentSummary | undefined => last?.agents.find(a => a.id === aid(41));
      await until(() => of()?.toolCalls === 7);
      put(join(claudeDir, 'projects', '-w', sid, 'subagents', `agent-${aid(41)}.jsonl`), use('s2', 'Bash', { command: 'again' }, aid(41)));
      await until(() => of()?.toolCalls === 2, 8000);
      off();
    } finally { Object.assign(EAGER, was); }
  }, 30_000);

  it('one that was quiet for long in a run that goes on still runs, and is read', async () => {
    const was = { ...EAGER }, old = new Date(Date.now() - 45 * 60_000);
    EAGER.agents = 1;
    try {
      for (let n = 1; n < 5; n++) start(n);
      appendFileSync(agent(1), use('t1', 'Bash', { command: 'make world' }, aid(1))); utimesSync(agent(1), old, old); // in a long command
      appendFileSync(main(), use('toolu_plain', 'Agent', { description: 'Plain one', prompt: 'x' }));
      const plain = join(claudeDir, 'projects', '-w', sid, 'subagents', `agent-${aid(7)}.jsonl`); put(plain, task(7)); put(plain.replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Plain one', toolUseId: 'toolu_plain' })); utimesSync(plain, old, old);
      const h = history();
      let last: AgentsFeed | undefined;
      const off = h.subscribeAgents(sid, f => { last = f; }), of = (n: number): AgentSummary | undefined => last?.agents.find(a => a.id === aid(n));
      await until(() => of(1)?.toolCalls === 1 && of(7)?.startedAt !== undefined, 15_000);
      expect([of(1)!.status, of(7)!.status, last!.workflows[0]!.totals.running]).toEqual(['running', 'running', 4]);
      off();
    } finally { Object.assign(EAGER, was); }
  }, 30_000);

  it('agents that ended are not called running before they have been read', async () => {
    const N = 70, quiet = new Date(Date.now() - 10 * 60_000); // more than 60: they are listed first, and read after that
    const at = (n: number): string => join(claudeDir, 'projects', '-w', sid, 'subagents', `agent-${aid(n)}.jsonl`);
    const one = (n: number, text: string, o: object = {}): void => { put(at(n), text); put(at(n).replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: `No ${n}`, ...o })); };
    const end = (n: number): string => rec({ type: 'assistant', message: { role: 'assistant', id: `e${n}`, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: `Report ${n}` }], usage: { input_tokens: 1, output_tokens: 1 } } }, aid(n));
    for (let n = 1; n <= N; n++) { one(n, task(n) + end(n)); utimesSync(at(n), quiet, quiet); }
    one(101, task(101) + use('toolu_x', 'Bash', { command: 'make' }, aid(101))); // at work
    appendFileSync(main(), use('toolu_q', 'Agent', { description: 'Quiet', prompt: 'x' }));
    one(102, task(102) + use('toolu_y', 'Bash', { command: 'make world' }, aid(102)), { toolUseId: 'toolu_q' }); utimesSync(at(102), quiet, quiet); // in a long command
    const h = history(), feeds: AgentsFeed[] = [];
    const off = h.subscribeAgents(sid, f => { feeds.push(f); }), of = (f: AgentsFeed | undefined, n: number): AgentSummary | undefined => f?.agents.find(a => a.id === aid(n));
    await until(() => of(feeds.at(-1), N)?.line === `Report ${N}` && of(feeds.at(-1), 1)?.line === 'Report 1' && of(feeds.at(-1), 102)?.status === 'running', 20_000);
    off();
    for (const f of feeds) {
      expect(f.agents.filter(a => a.status === 'running' && a.id !== aid(101) && a.id !== aid(102)).map(a => a.id)).toEqual([]);
      expect(of(f, 101)?.status ?? 'running').toBe('running');
    }
    expect(feeds.some(f => of(f, 1)?.line === '')).toBe(true); // there was such a moment
  }, 30_000);

  it('what a request is answered is news to those who are subscribed as well', async () => {
    start(1);
    const h = history();
    let last: AgentsFeed | undefined;
    const off = h.subscribeAgents(sid, f => { last = f; }), of = (f?: AgentsFeed): string | undefined => f?.agents.find(a => a.id === aid(1))?.status;
    await until(() => of(last) === 'running' && last!.agents[0]!.startedAt !== undefined);
    await new Promise(r => setTimeout(r, 700)); // whatever was still to come has come
    appendFileSync(agent(1), rec({ type: 'assistant', message: { role: 'assistant', id: 'mend', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Finished' }], usage: { input_tokens: 1, output_tokens: 1 } } }, aid(1)));
    appendFileSync(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'result', key: 'k1', agentId: aid(1), result: 'ok' }) + '\n');
    await until(() => { void h.agents(sid); return of(last) === 'done'; }); // asking all the time
    off();
  }, 20_000);

  it('those that died with an earlier process do not run again in a run that was launched again', async () => {
    const was = { ...EAGER };
    for (const eager of [1, 200]) {
      EAGER.agents = eager;
      try {
        const back = t;
        t = Date.now() - 2 * 3_600_000; // at work two hours ago
        for (let n = 1; n < 5; n++) { start(n); appendFileSync(agent(n), use(`w${n}`, 'Bash', { command: 'make world' }, aid(n))); const old = new Date(t); utimesSync(agent(n), old, old); }
        t = back;
        start(9); // the process is a minute old, and launched the run again
        const h = history();
        let last: AgentsFeed | undefined;
        const off = h.subscribeAgents(sid, f => { last = f; }), of = (n: number): string | undefined => last?.agents.find(a => a.id === aid(n))?.status;
        await until(() => [1, 2, 3, 4].every(n => of(n) === 'stopped') && of(9) === 'running', 15_000);
        expect(last!.workflows[0]!.totals).toMatchObject({ agents: 5, running: 1 });
        off();
      } finally { Object.assign(EAGER, was); }
    }
  }, 40_000);

  it('a finished agent that another one started is finished, when neither is read', async () => {
    const was = { ...EAGER }, old = new Date(Date.now() - 12 * 3_600_000);
    Object.assign(EAGER, { agents: 0, bytes: 0 });
    try {
      const at = (n: number): string => join(claudeDir, 'projects', '-w', sid, 'subagents', `agent-${aid(n)}.jsonl`), end = (n: number, text: string): string => rec({ type: 'assistant', message: { role: 'assistant', id: `e${n}`, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }] } }, aid(n));
      const meta = (n: number, o: object): void => put(at(n).replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'general-purpose', spawnDepth: 1, ...o }));
      appendFileSync(main(), use('toolu_p', 'Agent', { description: 'Parent', prompt: 'x' }) + res('toolu_p', 'ok', { agentId: aid(31), status: 'completed' }));
      put(at(31), task(31) + use('toolu_c', 'Agent', { description: 'Child', prompt: 'y' }, aid(31)) + res('toolu_c', 'The child has its report.', { agentId: aid(32), status: 'completed' }, aid(31)) + end(31, 'Both are done.')); meta(31, { description: 'Parent', toolUseId: 'toolu_p' });
      put(at(32), task(32) + end(32, 'The child has its report.')); meta(32, { description: 'Child', toolUseId: 'toolu_c', parentAgentId: aid(31), spawnDepth: 2 });
      for (const n of [31, 32]) utimesSync(at(n), old, old);
      const f = await history().agents(sid), of = (n: number) => f.agents.find(a => a.id === aid(n))!;
      expect([of(31).status, of(32).status, of(32).line, of(32).label]).toEqual(['done', 'done', 'The child has its report.', 'Child']);
      expect(of(32).endedAt! - of(32).startedAt!).toBeGreaterThan(0);
    } finally { Object.assign(EAGER, was); }
  });

  it('and too many bytes are not read either', async () => {
    const was = { ...EAGER }, old = new Date(Date.now() - 3_600_000);
    EAGER.bytes = 10_000;
    try {
      for (let n = 1; n < 4; n++) { start(n); appendFileSync(agent(n), use(`b${n}`, 'Bash', { command: 'x'.repeat(6000) }, aid(n))); const at = new Date(old.getTime() + n * 1000); utimesSync(agent(n), at, at); appendFileSync(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'result', key: `k${n}`, agentId: aid(n), result: 'ok' }) + '\n'); }
      const h = history(), f = await h.agents(sid);
      expect(f.agents.map(a => a.toolCalls)).toEqual([0, 0, 1].map((x, i) => (f.agents[i]!.id === aid(3) ? 1 : x)));
      expect(f.agents.filter(a => a.toolCalls === 1).map(a => a.id)).toEqual([aid(3)]);
    } finally { Object.assign(EAGER, was); }
  });

  it('a hundred agents writing at once are read on from where they were', async () => {
    const N = 100;
    for (let n = 0; n < N; n++) start(n);
    const h = history();
    let last: AgentsFeed | undefined;
    const off = h.subscribeAgents(sid, f => { last = f; });
    await until(() => !!last && last.agents.length === N && last.agents.every(a => a.status === 'running' && a.startedAt !== undefined));
    expect(last!.workflows[0]).toMatchObject({ status: 'running', totals: { agents: N, running: N } });
    const filler = 'x'.repeat(20_000);
    for (let n = 0; n < N; n++) appendFileSync(agent(n), use(`t${n}`, 'Bash', { command: `make job${n}`, filler }, aid(n)) + res(`t${n}`, 'ok', undefined, aid(n)));
    await until(() => last!.agents.every(a => a.toolCalls === 1));
    const cpu = process.cpuUsage();
    const begin = Date.now();
    for (let round = 0; round < 5; round++) {
      for (let n = 0; n < N; n++) appendFileSync(agent(n), use(`t${n}-${round}`, 'Bash', { command: 'make' }, aid(n)));
      await new Promise(r => setTimeout(r, 200));
    }
    await until(() => last!.agents.every(a => a.toolCalls === 6));
    const used = process.cpuUsage(cpu);
    expect((used.user + used.system) / 1000).toBeLessThan(Math.max(1500, Date.now() - begin)); // far less than rereading 100 files 500 times
    for (let n = 0; n < N; n++) appendFileSync(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'result', key: `k${n}`, agentId: aid(n), result: { summary: `made ${n}` } }) + '\n');
    await until(() => last!.agents.every(a => a.status === 'done'));
    expect(last!.agents.find(a => a.id === aid(7))).toMatchObject({ status: 'done', line: 'made 7', label: 'job:7', toolCalls: 6, model: { label: 'Opus 5.5' } });
    expect(last!.workflows[0]!.totals).toMatchObject({ agents: N, running: 0, done: N });
    off();
  });

  it('a new agent, its failure, a retry, and the end of the process', async () => {
    const h = history();
    let last: AgentsFeed | undefined;
    const off = h.subscribeAgents(sid, f => { last = f; });
    await until(() => last?.workflows.length === 1);
    expect(last!.agents).toEqual([]);
    start(1);
    await until(() => last!.agents.length === 1);
    expect(last!.agents[0]).toMatchObject({ label: 'job:1', phase: 'Work', status: 'running', itemId: 'toolu_w' });
    start(2);
    appendFileSync(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'failed', key: 'k2', agentId: aid(2) }) + '\n');
    appendFileSync(agent(2), use('b', 'Bash', { command: 'false' }, aid(2)) + rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'Exit code 1\nboom' }] }, toolUseResult: 'Error: Exit code 1\nboom' }, aid(2)));
    await until(() => last!.agents.some(a => a.status === 'failed' && !!a.error));
    expect(last!.agents.find(a => a.id === aid(2))!.error).toMatch(/boom|Exit code 1/);
    put(agent(3), task(3));
    appendFileSync(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'started', key: 'k1', agentId: aid(3), label: 'job:1', phase: 'Work' }) + '\n{"type":"resu'); // and a half written line
    await until(() => last!.agents.some(a => a.label === 'job:1 (retry 1)'));
    expect(pick(last!, aid(1)).status).toBe('stopped');
    expect(last!.workflows[0]!.totals).toMatchObject({ agents: 2, running: 1, failed: 1 });
    expect(lastAgentCounts(claudeDir, sid, Date.now())!.agents).toMatchObject({ running: 1, failed: 1 }); // while the run goes on
    up = false;
    await until(() => last!.agents.every(a => a.status !== 'running'));
    expect(lastAgentCounts(claudeDir, sid, Date.now())!.agents.failed).toBe(0); // and not for ever
    expect(last!.workflows[0]!.status).toBe('stopped');
    off();
  });

  it('an agent file that is cut short is read again', async () => {
    start(1);
    appendFileSync(agent(1), use('t1', 'Bash', { command: 'make' }, aid(1)) + use('t2', 'Bash', { command: 'make' }, aid(1)));
    const h = history();
    let last: AgentsFeed | undefined;
    const off = h.subscribeAgents(sid, f => { last = f; });
    await until(() => last?.agents[0]?.toolCalls === 2);
    truncateSync(agent(1), 0);
    appendFileSync(agent(1), task(1) + use('t9', 'Bash', { command: 'again' }, aid(1)));
    await until(() => last?.agents[0]?.toolCalls === 1);
    off();
  });

  it('a summary that appears ends the run; calling it again reopens it', async () => {
    start(1);
    const h = history();
    let last: AgentsFeed | undefined;
    const off = h.subscribeAgents(sid, f => { last = f; });
    await until(() => last?.workflows[0]?.status === 'running' && last.agents.length === 1);
    put(join(claudeDir, 'projects', '-w--claude-worktrees-x', sid, 'workflows', `${wf}.json`), JSON.stringify({ runId: wf, workflowName: 'jobs', status: 'completed', startTime: t - 5000, durationMs: 1000, timestamp: new Date(t).toISOString(), totalTokens: 9, totalToolCalls: 3, phases: [{ title: 'Work' }], logs: ['one'], result: 'All done', workflowProgress: [{ type: 'workflow_agent', agentId: aid(1), label: 'job:1', phaseTitle: 'Work', state: 'done', toolCalls: 3 }, { type: 'workflow_agent', label: 'job:x', phaseTitle: 'Work', state: 'error', error: 'never started' }] }));
    await until(() => last?.workflows[0]?.status === 'done');
    expect(last!.workflows[0]).toMatchObject({ resultHead: 'All done', logs: ['one'], totals: { agents: 2, done: 1, failed: 1, tokens: 9, toolCalls: 3 } });
    expect(last!.agents.find(a => a.label === 'job:x')).toMatchObject({ status: 'failed', error: 'never started' });
    t = Date.now() + 5000;
    appendFileSync(main(), use('toolu_w2', 'Workflow', { resumeFromRunId: wf }) + res('toolu_w2', 'started', { status: 'async_launched', runId: wf, taskId: 'tk2', workflowName: 'jobs' }));
    await until(() => last?.workflows[0]?.status === 'running');
    expect(last!.workflows[0]!.itemId).toBe('toolu_w2');
    off();
  });

  /** What `ps` prints, in UTC, as a session file has it. */
  const ps = (ms: number): string => { const [day, d, mon, y, time] = new Date(ms).toUTCString().split(/[ ,]+/); return `${day} ${mon} ${d} ${time} ${y}`; };
  const subagents = (s = sid): string => join(claudeDir, 'projects', '-w', s, 'subagents');
  const old = (f: string, ms: number): void => utimesSync(f, new Date(ms), new Date(ms));

  it('after a resume nothing of the process before runs, also when the new one was started long ago', async () => {
    // Claude's daemon keeps processes ready: this one began before the agents did and took the session up after they ended.
    const took = Date.now() - 20_000;
    put(join(claudeDir, 'sessions', '4242.json'), JSON.stringify({ pid: 4242, sessionId: sid, kind: 'bg', status: 'idle', procStart: ps(took - 280_000), startedAt: took, jobId: 'abcdef01' }));
    start(1);
    old(join(dir(), 'journal.jsonl'), took - 30_000);
    appendFileSync(main(), use('toolu_a', 'Agent', { description: 'Look', prompt: 'look', run_in_background: true }) + res('toolu_a', 'Async agent launched', { isAsync: true, status: 'async_launched', agentId: aid(9), description: 'Look', prompt: 'look' }));
    put(join(subagents(), `agent-${aid(9)}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'Look', toolUseId: 'toolu_a' }));
    put(join(subagents(), `agent-${aid(9)}.jsonl`), task(9) + use('tx', 'Bash', { command: 'make' }, aid(9)));
    expect(t).toBeLessThan(took - 5000);
    const statuses = async (): Promise<string[]> => { const f = await history().agents(sid); return [pick(f, aid(1)).status, pick(f, aid(9)).status, f.workflows[0]!.status]; };
    expect(await statuses()).toEqual(['stopped', 'stopped', 'stopped']);
    put(main(), rec({ type: 'user', message: { role: 'user', content: 'go' }, origin: { kind: 'human' } })); // and when their calls are nowhere to be found
    expect(await statuses()).toEqual(['stopped', 'stopped', 'stopped']);
  });

  it('counts leave out the runs and agents of the process before', async () => {
    // A terminal session has no list of what runs.
    const since = Date.now() - 10_000, c = createCounts(claudeDir);
    for (let n = 1; n <= 4; n++) start(n);
    put(join(subagents(), `agent-${aid(9)}.jsonl`), task(9));
    expect(await c.counts(sid, { live: true, since })).toEqual({ agents: { running: 5, failed: 0, total: 5 }, workflows: { running: 1, total: 1 } });
    for (const f of [join(dir(), 'journal.jsonl'), ...[1, 2, 3, 4].map(agent), join(subagents(), `agent-${aid(9)}.jsonl`)]) old(f, since - 60_000);
    expect(await createCounts(claudeDir).counts(sid, { live: true, since })).toEqual({ agents: { running: 0, failed: 0, total: 5 }, workflows: { running: 0, total: 1 } });
    old(agent(3), since + 2000); // one of them goes on: the run does
    expect((await createCounts(claudeDir).counts(sid, { live: true, since })).workflows.running).toBe(1);
  });

  it('an agent that is sent a message after its part was done works again, and the run does not', async () => {
    start(1);
    const say = (text: string): string => rec({ type: 'assistant', message: { role: 'assistant', id: `s${t}`, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }] } }, aid(1));
    appendFileSync(agent(1), say('First answer'));
    appendFileSync(join(dir(), 'journal.jsonl'), JSON.stringify({ type: 'result', key: 'k1', agentId: aid(1), result: 'First answer' }) + '\n');
    const h = history();
    let last: AgentsFeed | undefined;
    const off = h.subscribeAgents(sid, f => { last = f; });
    await until(() => last?.agents[0]?.status === 'done');
    expect(last!.agents[0]!.endedAt).toBeDefined();
    t = Date.now();
    const again = join(subagents(), `agent-${aid(1)}.jsonl`);
    put(again, rec({ type: 'user', message: { role: 'user', content: 'One more thing' } }, aid(1)) + use('t5', 'Bash', { command: 'make more' }, aid(1)));
    await until(() => last?.agents[0]?.status === 'running');
    expect(last!.agents[0]).toMatchObject({ id: aid(1), workflowId: wf, line: expect.stringContaining('make more') });
    expect(last!.agents[0]!.endedAt).toBeUndefined();
    expect(last!.workflows[0]!.totals).toMatchObject({ agents: 1, running: 0, done: 1 });
    appendFileSync(again, res('t5', 'ok', undefined, aid(1)) + say('Second answer'));
    await until(() => last?.agents[0]?.status === 'done');
    expect(last!.agents[0]).toMatchObject({ line: 'Second answer' });
    off();
  });

  it('many feeds asked for at once are all whole', async () => {
    const sids = Array.from({ length: 12 }, (_, i) => `abcdef01-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`);
    for (const s of sids) {
      put(join(claudeDir, 'projects', '-w', `${s}.jsonl`), rec({ type: 'user', message: { role: 'user', content: 'go' } }));
      for (let n = 1; n <= 4; n++) {
        put(join(subagents(s), `agent-${aid(n)}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: `job ${n}`, toolUseId: `x${n}` }));
        put(join(subagents(s), `agent-${aid(n)}.jsonl`), task(n) + rec({ type: 'assistant', message: { role: 'assistant', id: `z${n}`, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: `did ${n}` }] } }, aid(n)));
      }
    }
    const h = history();
    const feeds = await Promise.all(sids.map(s => h.agents(s)));
    expect(feeds.map(f => f.agents.map(a => a.status).join())).toEqual(sids.map(() => 'done,done,done,done'));
  });

  it('feeds that nobody watches cost nothing and stop cleanly', async () => {
    start(1);
    const h = history();
    const m = makeAgents(h.deps);
    const off = m.subscribe(sid, () => {});
    off(); off();
    expect((await m.feed(sid)).agents.length).toBe(1);
    m.stop?.();
    expect(await tailHelpers.last(main(), 1)).toHaveLength(1);
  });
});
