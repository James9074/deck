import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { combineSpans, makeActivity, mergeSpans, parseTimelineRow, timelineSpans, TurnLog } from '../../server/claude/activity.ts';
import { createLiveness, createPaths } from '../../server/claude/paths.ts';
import { tailHelpers } from '../../server/claude/tail.ts';
import type { Liveness, LiveProc, Paths } from '../../server/claude/transcript.ts';

const T0 = Date.UTC(2026, 0, 1, 12);
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();
const prompt = (s: number, text = 'do it'): object => ({ parentUuid: null, type: 'user', message: { role: 'user', content: text }, timestamp: at(s), uuid: `u${s}` });
const say = (s: number, o: object = {}): object => ({ parentUuid: 'x', type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'hi' }], ...o }, timestamp: at(s), uuid: `a${s}` });
const ask = (s: number, id: string, name = 'AskUserQuestion'): object => say(s, { content: [{ type: 'tool_use', id, name, input: {} }] });
const result = (s: number, id: string): object => ({ parentUuid: 'x', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, timestamp: at(s), uuid: `r${s}` });
const end = (s: number, ms = 1000): object => ({ parentUuid: 'x', type: 'system', subtype: 'turn_duration', durationMs: ms, timestamp: at(s), uuid: `e${s}` });
const stop = (s: number): object => ({ parentUuid: 'x', type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, timestamp: at(s), uuid: `i${s}` });
const log = (...rs: object[]): TurnLog => { const l = new TurnLog(); for (const r of rs) l.add(r); return l; };
const rel = (xs: { start: number; end: number; state: string }[]): [number, number, string][] => xs.map(x => [(x.start - T0) / 1000, (x.end - T0) / 1000, x.state]);

describe('turns', () => {
  it('a turn runs from the prompt to turn_duration', () => {
    expect(rel(log(prompt(0), say(5), end(10), prompt(100), say(101), end(130)).spans)).toEqual([[0, 10, 'working'], [100, 130, 'working']]);
  });
  it('an interrupt ends it; a crash ends it at its last record', () => {
    expect(rel(log(prompt(0), say(5), stop(7)).spans)).toEqual([[0, 7, 'working']]);
    const l = log(prompt(0), say(50), prompt(5000), say(5001), end(5002));
    expect(rel(l.spans)).toEqual([[0, 50, 'working'], [5000, 5002, 'working']]);
  });
  it('an open turn lasts until now while the process is busy, and not after', () => {
    const l = log(prompt(0), say(5));
    expect(rel(l.result(T0 + 60_000, 'busy').working)).toEqual([[0, 60, 'working']]);
    expect(rel(l.result(T0 + 60_000, undefined).working)).toEqual([[0, 5, 'working']]);
    expect(rel(l.result(T0 + 60_000, 'idle').working)).toEqual([[0, 5, 'working']]);
  });
  it('a question is waiting until its answer', () => {
    const l = log(prompt(0), ask(5, 't1'), result(65, 't1'), say(70), end(80));
    expect(rel(l.waits)).toEqual([[5, 65, 'waiting']]);
    expect(rel(combineSpans(l.spans, l.waits))).toEqual([[0, 5, 'working'], [5, 65, 'waiting'], [65, 80, 'working']]);
    expect(rel(log(prompt(0), ask(5, 't1')).result(T0 + 20_000, 'waiting').waiting)).toEqual([[5, 20, 'waiting']]);
  });
  it('records out of order, unknown ones and local commands do no harm', () => {
    const l = log(prompt(10), say(8), { type: 'nonsense' }, { type: 'assistant' }, say(12), end(15), { ...prompt(20, '<local-command-stdout>x</local-command-stdout>') });
    expect(rel(l.spans)).toEqual([[8, 15, 'working']]);
    expect(l.open).toBeUndefined();
  });
  it('what was typed may begin like the harness', () => {
    for (const t of ['[Request interrupted by user] is shown twice', '<bash-stdout> shows up', '<command-name> is what I see', '<local-command-stdout> too']) {
      expect(rel(log({ ...prompt(0, t), origin: { kind: 'human' } }, say(5), end(10)).spans)).toEqual([[0, 10, 'working']]);
      expect(rel(log(prompt(0), say(5), { ...prompt(7, t), origin: { kind: 'human' } }, say(8), end(10)).spans)).toEqual([[0, 10, 'working']]);
    }
    expect(log({ ...prompt(0, '<command-name>/model</command-name>'), origin: { kind: 'human' } }).open).toBeUndefined();
  });
  it('a turn_duration without a start still counts', () => {
    expect(rel(log(end(100, 30_000)).spans)).toEqual([[70, 100, 'working']]);
  });
});

describe('spans', () => {
  it('the timeline holds each state until the next row', () => {
    const rows = [{ at: T0, state: 'working' }, { at: T0 + 10_000, state: 'blocked' }, { at: T0 + 30_000, state: 'working' }, { at: T0 + 40_000, state: 'done' }];
    expect(rel(timelineSpans(rows, T0 + 99_000, true))).toEqual([[0, 10, 'working'], [10, 30, 'waiting'], [30, 40, 'working']]);
    expect(rel(timelineSpans(rows.slice(0, 2), T0 + 20_000, true))).toEqual([[0, 10, 'working'], [10, 20, 'waiting']]);
    expect(rel(timelineSpans(rows.slice(0, 2), T0 + 20_000, false))).toEqual([[0, 10, 'working']]);
    expect(parseTimelineRow({ at: 'nonsense', state: 'working' })).toBeNull();
  });
  it('merging joins neighbours of one kind and keeps order', () => {
    const s = (a: number, b: number, state: 'working' | 'waiting' = 'working') => ({ start: T0 + a * 1000, end: T0 + b * 1000, state });
    expect(rel(mergeSpans([s(20, 30), s(0, 10), s(12, 18), s(5, 7)]))).toEqual([[0, 30, 'working']]);
    expect(rel(mergeSpans([s(0, 10), s(60, 70)]))).toEqual([[0, 10, 'working'], [60, 70, 'working']]);
    const c = combineSpans([s(0, 100)], [s(10, 20, 'waiting'), s(15, 30, 'waiting'), s(90, 200, 'waiting')]);
    expect(rel(c)).toEqual([[0, 10, 'working'], [10, 30, 'waiting'], [30, 90, 'working'], [90, 200, 'waiting']]);
    for (let i = 1; i < c.length; i++) expect(c[i]!.start).toBeGreaterThanOrEqual(c[i - 1]!.end);
  });
});

describe('a session', () => {
  const sid = 'abcdef01-0000-4000-8000-000000000001';
  let dir: string, paths: Paths, live: Liveness;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'activity-')); mkdirSync(join(dir, 'projects', '-p'), { recursive: true }); paths = createPaths({ claudeDir: dir }); live = createLiveness(dir); });
  afterEach(() => { paths.stop(); live.stop(); rmSync(dir, { recursive: true, force: true }); });
  const file = (): string => join(dir, 'projects', '-p', `${sid}.jsonl`);
  const write = (...rs: object[]): void => writeFileSync(file(), rs.map(r => JSON.stringify(r) + '\n').join(''));

  it('reads what is added, and starts over when the file was replaced', async () => {
    write(prompt(0), say(5), end(10));
    const m = makeActivity({ paths, live, tail: tailHelpers });
    expect(rel(await m.spans(sid))).toEqual([[0, 10, 'working']]);
    appendFileSync(file(), [prompt(100), say(105), end(110)].map(r => JSON.stringify(r) + '\n').join(''));
    expect(rel(await m.spans(sid))).toEqual([[0, 10, 'working'], [100, 110, 'working']]);
    write(prompt(0), end(2));
    expect(rel(await m.spans(sid))).toEqual([[0, 2, 'working']]);
  });

  it('a background session waits where its timeline says blocked', async () => {
    write(prompt(0), say(5), say(95), end(100));
    const job = join(dir, 'jobs', sid.slice(0, 8));
    mkdirSync(job, { recursive: true });
    writeFileSync(join(job, 'state.json'), JSON.stringify({ sessionId: sid }));
    writeFileSync(join(job, 'timeline.jsonl'), [{ at: at(0), state: 'working' }, { at: at(20), state: 'blocked' }, { at: at(60), state: 'working' }, { at: at(100), state: 'done' }].map(r => JSON.stringify(r) + '\n').join(''));
    const m = makeActivity({ paths, live, tail: tailHelpers });
    expect(rel(await m.spans(sid))).toEqual([[0, 20, 'working'], [20, 60, 'waiting'], [60, 100, 'working']]);
  });

  it('uses the process to end an open turn', async () => {
    write(prompt(0), say(5));
    const proc: LiveProc = { sid, pid: 1, kind: 'bg', status: 'busy' };
    const up: Liveness = { get: () => proc, fresh: async () => proc, onChange: () => () => {}, stop() {} };
    const m = makeActivity({ paths, live: up, tail: tailHelpers, now: () => T0 + 42_000 });
    expect(rel(await m.spans(sid))).toEqual([[0, 42, 'working']]);
    expect(await makeActivity({ paths, live, tail: tailHelpers }).spans('abcdef01-0000-4000-8000-0000000000ff')).toEqual([]);
  });
});
