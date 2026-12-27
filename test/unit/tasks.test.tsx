import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NowLine, type NowProps } from '../../client/src/chat/NowLine.tsx';
import { Strip } from '../../client/src/chat/Tasks.tsx';
import { inOrder, List, todoTab } from '../../client/src/inspector/Todo.tsx';
import { tabsFor } from '../../client/src/inspector/parts.tsx';
import { cleanSessions, cleanTasks } from '../../client/src/lib/clean.ts';
import { countOf, createTasks, parseTask, registerTasks } from '../../server/claude/tasks.ts';
import type { SessionSummary, TaskItem } from '../../shared/types.ts';

const SID = '11111111-2222-4333-8444-555555555555';
let dir = '', at = 1_000_000_000_000;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-tasks-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const put = (id: string, o: object, sid = SID): void => { const d = join(dir, 'tasks', sid); mkdirSync(d, { recursive: true }); writeFileSync(join(d, `${id}.json`), JSON.stringify({ id, blocks: [], blockedBy: [], ...o })); };
const make = () => createTasks({ claudeDir: dir }, { now: () => at });

describe('the list as Claude keeps it', () => {
  it('is in the order of its numbers, with what waits for what', async () => {
    put('10', { subject: 'Ten', status: 'pending', blockedBy: ['2', '9', '77'] });
    put('2', { subject: 'Two', status: 'completed' });
    put('9', { subject: 'Nine', description: 'More about it', status: 'in_progress', activeForm: 'Doing nine', owner: 'reviewer' });
    const t = make();
    expect(await t.list(SID)).toEqual([
      { id: '2', text: 'Two', state: 'done' },
      { id: '9', text: 'Nine', state: 'doing', more: 'More about it', now: 'Doing nine', by: 'reviewer' },
      { id: '10', text: 'Ten', state: 'todo', after: ['9'] },
    ]);
    expect(await t.count(SID)).toMatchObject({ done: 1, total: 3, now: 'Doing nine', doing: true });
  });
  it('leaves out what is not for the list, and what it cannot read', async () => {
    put('1', { subject: 'One', status: 'deleted' }); put('2', { subject: 'Two', status: 'pending', metadata: { _internal: true } }); put('3', { subject: '  ' }); put('4', { subject: 'Four' });
    mkdirSync(join(dir, 'tasks', SID, '5.json'));
    writeFileSync(join(dir, 'tasks', SID, '6.json'), '{"id":"6","sub'); writeFileSync(join(dir, 'tasks', SID, '.highwatermark'), '6'); writeFileSync(join(dir, 'tasks', SID, '7.json'), 'x'.repeat(70_000));
    expect((await make().list(SID)).map(x => x.text)).toEqual(['Four']);
    for (const x of [null, 5, [], { id: 1 }, { subject: 'no id' }]) expect(parseTask(x)).toBeNull();
    expect(parseTask({ id: 7, subject: 'a\u001b[31mb\nc', status: 'odd' })).toMatchObject({ id: '7', text: 'ab c', state: 'todo' });
  });
  it('is nothing for a session without one, and for a name that is no session', async () => {
    const t = make();
    expect([await t.list(SID), await t.count(SID), await t.list('../../etc'), await t.count('..')]).toEqual([[], undefined, [], undefined]);
    put('1', { subject: 'One' });
    expect((await t.count(SID))?.total).toBe(1);
    rmSync(join(dir, 'tasks', SID), { recursive: true });
    expect(await t.count(SID)).toBeUndefined();
  });
  it('is read again when something changed, also within a file that a folder does not tell about', async () => {
    const t = make();
    put('1', { subject: 'One', status: 'pending' });
    const a = await t.count(SID), d = join(dir, 'tasks', SID);
    utimesSync(d, 1000, 1000); // an old folder
    at += 20_000;
    expect(await t.count(SID)).toEqual(a);
    put('1', { subject: 'One', status: 'in_progress' });
    utimesSync(d, 1000, 1000);
    expect((await t.count(SID))?.rev).toBe(a!.rev); // not looked at yet
    at += 20_000;
    const b = await t.count(SID);
    expect([b?.doing, b?.rev === a!.rev]).toEqual([true, false]);
    writeFileSync(join(d, '1.json'), '{"id":"1","subj'); utimesSync(d, 2000, 2000);
    expect((await t.list(SID))[0]?.state).toBe('doing'); // half written: what it said before
  });
  it('says what it is at, else what is next, and not what still waits', () => {
    const t = (id: string, state: TaskItem['state'], o: Partial<TaskItem> = {}): TaskItem => ({ id, text: `T${id}`, state, ...o });
    expect(countOf([])).toBeUndefined();
    expect(countOf([t('1', 'todo', { after: ['3'] }), t('2', 'todo'), t('3', 'done')])).toMatchObject({ done: 1, total: 3, now: 'T2' });
    expect(countOf([t('1', 'todo', { after: ['9'] })])).toMatchObject({ now: 'T1' });
    expect(countOf([t('1', 'done')])).toMatchObject({ done: 1, total: 1 });
    expect(countOf([t('1', 'done')])!.now).toBeUndefined();
  });
  it('answers for sessions in the list', async () => {
    let h: any; registerTasks({ on: (_m: string, _p: string, f: any) => { h = f; } } as any, { registry: { get: (s: string) => (s === SID ? {} : undefined) } } as any, make());
    put('1', { subject: 'One' });
    expect(await h({ params: { sid: SID } })).toEqual({ tasks: [{ id: '1', text: 'One', state: 'todo' }] });
    await expect(h({ params: { sid: 'x' } })).rejects.toMatchObject({ status: 404 });
  });
});

describe('on the page', () => {
  const session = (o: Partial<SessionSummary> = {}) => ({ sid: SID, host: 'h', state: 'working', kind: 'background', ...o }) as SessionSummary;
  it('takes nothing a server says for granted', () => {
    expect(cleanTasks([{ id: 'a', text: 'A', state: 'odd', more: 5, after: ['x', 7] }, { id: 'constructor', text: 'B' }, { text: 'C' }, null, 'x'])).toEqual([{ id: 'a', text: 'A', state: 'todo', after: ['x'] }]);
    const one = (tasks: unknown) => cleanSessions([{ sid: 's', tasks }], 'h')![0]!.tasks;
    expect([one({ done: 9, total: 3, now: 4, rev: 1 }), one({ total: 0 }), one('x'), one(undefined)]).toEqual([{ done: 3, total: 3, rev: '' }, undefined, undefined, undefined]);
  });
  it('shows what is being done first, then what comes, then what is done', () => {
    const t = (id: string, state: TaskItem['state']): TaskItem => ({ id, text: id, state });
    expect(inOrder([t('a', 'done'), t('b', 'todo'), t('c', 'doing'), t('d', 'todo')])).toEqual({ open: [t('c', 'doing'), t('b', 'todo'), t('d', 'todo')], done: [t('a', 'done')] });
    const html = renderToStaticMarkup(<List tasks={[t('a', 'done'), { ...t('b', 'todo'), after: ['c'], more: 'Long' }, t('c', 'doing')]} />);
    expect(html.indexOf('>c<')).toBeLessThan(html.indexOf('>b<')); expect(html).toContain('Waits for c'); expect(html).toContain('1 done'); expect(html).not.toContain('>a<'); expect(html).not.toContain('Long'); // what is done, and what there is more to say, by a press
  });
  it('is a tab of the panel with how many are open, and nothing above the message box', () => {
    expect([todoTab(undefined), todoTab({ done: 0, total: 0, rev: '' }), todoTab({ done: 62, total: 67, rev: '1' }), todoTab({ done: 9, total: 9, rev: '1' })]).toEqual([0, 0, 5, true]);
    expect(tabsFor({ summary: true, images: 3, todo: todoTab({ done: 62, total: 67, rev: '1' }), files: true }, 'summary').map(x => [x.label, x.count])).toEqual([['Summary', undefined], ['Images', 3], ['To-do', 5], ['Files', undefined]]);
    expect(tabsFor({ summary: true, todo: todoTab(undefined), files: true }, 'summary').map(x => x.id)).toEqual(['summary', 'files']);
    expect(renderToStaticMarkup(<Strip session={{ ...session(), tasks: { done: 4, total: 9, now: 'Writing', doing: true, rev: '1' } }} />)).toBe('');
  });
  it('has its place in the line about now where a pane is wide, at the same spot whatever Claude does', () => {
    const none = () => {}, now = (o: Partial<NowProps>) => renderToStaticMarkup(<NowLine state="idle" since={0} lost={false} waiting={false} cardSeen={false} menu={false} canStop={false} stopping={false} onStop={none} onAnswer={none} away={false} fresh={false} onEnd={none} {...o} />);
    expect(now({})).not.toContain('cx-now-in'); // idle, in a narrow pane: nothing
    for (const o of [{}, { state: 'working', canStop: true }, { waiting: true }, { menu: true }, { state: 'working', lost: true }, { away: true, fresh: true }] as Partial<NowProps>[]) {
      const at = now({ ...o, slot: none }); expect(at).toMatch(/class="cx-now-what".*<span class="cx-now-slot"><\/span>/s); expect(now(o)).not.toContain('cx-now-slot');
      expect(at.indexOf('cx-now-slot')).toBeLessThan(at.indexOf('cx-stop') < 0 ? Infinity : at.indexOf('cx-stop'));
    }
    expect(now({ slot: none })).not.toContain('cx-now on');
  });
});
