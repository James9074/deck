import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLiveness, createPaths, displayPath, resolvePath, samePath, slugOf } from '../../server/claude/paths.ts';
import type { Liveness, Paths } from '../../server/claude/transcript.ts';

const FIX = fileURLToPath(new URL('../fixtures/claude', import.meta.url));
const BIG = '5e11ab1e-0000-4000-8000-00000000000a';

let dir: string;
const stops: { stop(): void }[] = [];
const paths = (claudeDir: string): Paths => { const p = createPaths({ claudeDir }); stops.push(p); return p; };
const liveness = (claudeDir: string, o: Parameters<typeof createLiveness>[1]): Liveness => { const l = createLiveness(claudeDir, o); stops.push(l); return l; };
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'paths-')); });
afterEach(() => { for (const s of stops.splice(0)) s.stop(); rmSync(dir, { recursive: true, force: true }); });

const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until(what: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await what())) { if (Date.now() > end) throw new Error('it did not happen'); await sleep(20); }
}
const put = (rel: string, text = ''): string => { const f = path.join(dir, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); return f; };
const rel = (f: string): string => path.relative(path.join(FIX, 'projects'), f);

describe('the files of a session', () => {
  it('are found by id across project folders', async () => {
    const s = await paths(FIX).session(BIG);
    expect(s.main.map(rel)).toEqual([`-home-ada-tidepool/${BIG}.jsonl`]);
    expect(s.dirs.map(rel).sort()).toEqual([`-home-ada-tidepool--claude-worktrees-storm/${BIG}`, `-home-ada-tidepool/${BIG}`]);
    expect(rel(s.customTitle!)).toBe(`-home-ada-tidepool/${BIG}/custom-title.json`);
    expect([...s.workflows.keys()].sort()).toEqual(['wf_11fe0000-002', 'wf_d0e10000-001', 'wf_dead0000-003']);

    const run = s.workflows.get('wf_11fe0000-002')!; // running: no summary, and its script lies under the worktree's folder
    expect(run.summary).toBeUndefined();
    expect(rel(run.journal!)).toContain('subagents/workflows/wf_11fe0000-002/journal.jsonl');
    expect(rel(run.script!)).toContain('-home-ada-tidepool--claude-worktrees-storm/');
    expect(run.agentIds.sort()).toEqual([1, 2, 3, 4, 5].map(n => `a0000000000011fe${n}`));
    expect(s.workflows.get('wf_d0e10000-001')!.summary).toBeDefined();

    const plain = s.agents.get('a000000000000fa01')!;
    expect(plain.files.map(f => path.basename(f))).toEqual(['agent-a000000000000fa01.jsonl']);
    expect(path.basename(plain.meta!)).toBe('agent-a000000000000fa01.meta.json');
    expect(plain.workflowId).toBeUndefined();
  });

  it('join both files of a workflow agent that was resumed, the first one first', async () => {
    const p = paths(FIX);
    const files = await p.source({ sid: BIG, agentId: 'a0000000000d0e004' });
    expect(files.map(f => path.basename(path.dirname(f)))).toEqual(['wf_d0e10000-001', 'subagents']);
    expect((await p.session(BIG)).agents.get('a0000000000d0e004')!.workflowId).toBe('wf_d0e10000-001');
    expect(await p.source({ sid: BIG, agentId: 'nope' })).toEqual([]);
    expect(await p.source({ sid: 'nope' })).toEqual([]);
    expect(await p.source({ sid: '../../etc/passwd' })).toEqual([]);
  });

  it('list every main transcript', async () => {
    const m = await paths(FIX).mains();
    expect(m.map(x => x.sid.slice(0, 8)).sort()).toEqual(['5e11ab1e', 'b0a7b0a7', 'c0ffee00', 'd1ce0000', 'e66e66e6']);
    expect(m.every((x, i) => i === 0 || m[i - 1]!.mtimeMs >= x.mtimeMs)).toBe(true);
    expect(m.find(x => x.sid === BIG)).toMatchObject({ slug: '-home-ada-tidepool' });
  });

  it('survive a machine without any', async () => {
    const p = paths(path.join(dir, 'nothing'));
    expect(await p.mains()).toEqual([]);
    expect((await p.session(BIG)).main).toEqual([]);
  });

  it('read a moved transcript in order, and a copied one once', async () => {
    const rec = (uuid: string, ts: string, n = 1): string => Array.from({ length: n }, (_, i) => JSON.stringify({ parentUuid: null, type: 'user', uuid: i ? `${uuid}${i}` : uuid, timestamp: ts }) + '\n').join('');
    const sid = 'aaaaaaaa-0000-4000-8000-000000000001';
    const late = put(`projects/-a/${sid}.jsonl`, rec('second', '2026-02-02T00:00:00Z'));
    const early = put(`projects/-b/${sid}.jsonl`, rec('first', '2026-01-01T00:00:00Z', 3));
    put(`projects/-c/${sid}.jsonl`, rec('first', '2026-01-01T00:00:00Z', 2)); // a shorter copy
    expect(await paths(dir).source({ sid })).toEqual([early, late]);
  });

  it('notice new files and folders', async () => {
    const sid = 'aaaaaaaa-0000-4000-8000-000000000002';
    put('projects/-a/other.jsonl');
    const p = paths(dir);
    expect(await p.source({ sid })).toEqual([]);
    let calls = 0;
    const off = p.onChange(sid, () => { calls++; });
    await until(() => calls === 1); // the first look
    calls = 0;
    put(`projects/-new-project/${sid}.jsonl`, '{}\n');
    await until(async () => (await p.source({ sid })).length === 1);
    await until(() => calls >= 1);
    const before = calls;
    put(`projects/-new-project/${sid}/subagents/agent-a1.jsonl`, '{}\n');
    await until(async () => (await p.session(sid)).agents.has('a1'));
    await until(() => calls > before);
    const mid = calls;
    put(`projects/-elsewhere/${sid}/subagents/workflows/wf_x-1/agent-a2.jsonl`, '{}\n');
    await until(async () => (await p.session(sid)).workflows.get('wf_x-1')?.agentIds[0] === 'a2');
    await until(() => calls > mid);
    const settled = calls;
    put(`projects/-new-project/${sid}.jsonl`, '{}\n{}\n'); // growth is not a change of files
    await sleep(2000);
    expect(calls).toBe(settled);
    off();
    put(`projects/-new-project/${sid}/subagents/agent-a3.jsonl`, '{}\n');
    await sleep(1800);
    expect(calls).toBe(settled);
  }, 40_000);
});

describe('tool results', () => {
  it('are found by name in the folders of the session, wherever they were recorded', async () => {
    const p = paths(FIX);
    const recorded = `/home/ada/.claude/projects/-home-ada-tidepool/${BIG}/tool-results/bq1big000.txt`;
    expect(rel((await p.toolResult(BIG, recorded))!)).toBe(`-home-ada-tidepool/${BIG}/tool-results/bq1big000.txt`);
    expect(await p.toolResult(BIG, '/x/tool-results/gone.txt')).toBeNull();
    expect(await p.toolResult('c0ffee00-0000-4000-8000-00000000000c', recorded)).toBeNull();
  });

  it('never leave the folder', async () => {
    const sid = 'aaaaaaaa-0000-4000-8000-000000000003';
    put('secret.txt', 'secret');
    put(`projects/-a/${sid}/tool-results/fine.txt`, 'ok');
    symlinkSync(path.join(dir, 'secret.txt'), path.join(dir, `projects/-a/${sid}/tool-results/link.txt`));
    const p = paths(dir);
    expect(await p.toolResult(sid, 'fine.txt')).not.toBeNull();
    for (const bad of ['link.txt', '../../../../secret.txt', '..', '.', '', '/', 'a/../..', 'fine.txt\0x']) expect(await p.toolResult(sid, bad)).toBeNull();
  });
});

describe('names of paths', () => {
  it('slugs follow Claude Code', () => {
    expect(slugOf('/home/ada/tidepool/.claude/worktrees/storm')).toBe('-home-ada-tidepool--claude-worktrees-storm');
  });
  it('display', () => {
    expect(displayPath('/home/ada/x/src/a.c', { home: '/home/ada', cwd: '/home/ada/x' })).toBe('src/a.c');
    expect(displayPath('/home/ada/y/a.c', { home: '/home/ada', cwd: '/home/ada/x' })).toBe('~/y/a.c');
    expect(displayPath('/home/ada/x2/a.c', { home: '/home/ada', cwd: '/home/ada/x' })).toBe('~/x2/a.c');
    expect(displayPath('/home/ada', { home: '/home/ada' })).toBe('~');
    expect(displayPath('/home/adam/a', { home: '/home/ada' })).toBe('/home/adam/a');
    expect(displayPath('/private/tmp/a/b', { home: '/home/ada', cwd: '/tmp/a' })).toBe('b');
    expect(displayPath('/home/ada/x', { home: '/home/ada', cwd: '/home/ada/x' })).toBe('~/x');
    expect(samePath('/private/tmp/x')).toBe('/tmp/x');
    expect(samePath('/private/tmpx')).toBe('/private/tmpx');
  });
  it('resolve', () => {
    expect(resolvePath('src/../a.c', '/w')).toBe('/w/a.c');
    expect(resolvePath('~/a', '/w', '/home/ada')).toBe('/home/ada/a');
    expect(resolvePath('/a//b/./c', undefined)).toBe('/a/b/c');
    expect(resolvePath('a', undefined)).toBe('a');
  });
});

describe('liveness', () => {
  const session = (pid: number, sid: string, more: object = {}): string => put(`sessions/${pid}.json`, JSON.stringify({ pid, sessionId: sid, kind: 'bg', status: 'busy', procStart: 'Mon Nov 23 02:24:50 2026', updatedAt: 1, ...more }));
  const START = Date.parse('2026-11-23T02:24:50Z');

  it('believes a session file only while its process runs', async () => {
    cpSync(path.join(FIX, 'sessions'), path.join(dir, 'sessions'), { recursive: true });
    const up = new Set([999901, 999904]);
    const l = liveness(dir, { alive: pid => up.has(pid), startTimes: async () => new Map() });
    expect(await l.fresh(BIG)).toMatchObject({ pid: 999901, kind: 'bg', status: 'busy', cwd: '/home/ada/tidepool/.claude/worktrees/storm', jobId: '5e11ab1e' });
    expect(await l.fresh('c0ffee00-0000-4000-8000-00000000000c')).toBeUndefined();
    expect(l.get('e66e66e6-0000-4000-8000-00000000000e')).toMatchObject({ kind: 'interactive', status: 'idle' });
  });

  it('tells a reused pid from the session that had it', async () => {
    session(11, 's-old'); session(12, 's-new'); session(13, 's-unknown');
    const l = liveness(dir, { alive: () => true, startTimes: async () => new Map([[11, START + 3 * 86_400_000], [12, START + 1000]]) });
    expect(await l.fresh('s-old')).toBeUndefined();
    expect(await l.fresh('s-new')).toMatchObject({ procStart: START });
    expect(await l.fresh('s-unknown')).toBeDefined(); // ps said nothing: believed
  });

  it('prefers the process that wrote last, and reads no key files', async () => {
    session(21, 's', { updatedAt: 5 }); session(22, 's', { updatedAt: 9, status: 'waiting', waitingFor: 'permission prompt' });
    put('sessions/22.key', 'never'); put('sessions/23.json', 'not json'); put('sessions/24.json', '{"pid":24}');
    const l = liveness(dir, { alive: () => true, startTimes: async () => new Map() });
    expect(await l.fresh('s')).toMatchObject({ pid: 22, status: 'waiting', waitingFor: 'permission prompt' });
  });

  it('reports changes of the process and its status', async () => {
    const f = session(31, 's');
    const up = new Set([31]);
    const l = liveness(dir, { alive: pid => up.has(pid), startTimes: async () => new Map(), pollMs: 60 });
    const seen: (string | undefined)[] = [];
    await l.fresh('s');
    const off = l.onChange('s', p => seen.push(p?.status));
    session(31, 's', { status: 'idle' });
    utimesSync(f, new Date(), new Date(Date.now() + 5000));
    await until(() => seen.at(-1) === 'idle');
    up.delete(31);
    await until(() => seen.at(-1) === undefined && seen.length >= 2);
    up.add(31);
    await until(() => seen.at(-1) === 'idle' && seen.length >= 3);
    unlinkSync(f);
    await until(() => seen.at(-1) === undefined);
    off();
    session(31, 's', { status: 'busy' });
    await sleep(200);
    expect(seen.at(-1)).toBeUndefined();
  });

  it('survives a missing folder that appears later', async () => {
    const l = liveness(dir, { alive: () => true, startTimes: async () => new Map(), pollMs: 50 });
    expect(await l.fresh('s')).toBeUndefined();
    mkdirSync(path.join(dir, 'tmp'));
    writeFileSync(path.join(dir, 'tmp', '41.json'), JSON.stringify({ pid: 41, sessionId: 's', status: 'busy' }));
    renameSync(path.join(dir, 'tmp'), path.join(dir, 'sessions'));
    await until(async () => (await l.fresh('s')) !== undefined);
  });
});
