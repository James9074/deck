import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSearch, registerSearch, snippet, stepsOf, wordsOf, type SearchOptions } from '../../server/claude/search.ts';
import { enough, fold, found, termsOf } from '../../shared/search.ts';
import { createPaths } from '../../server/claude/paths.ts';
import type { Ctx, Handler, Log, Router } from '../../server/services.ts';
import type { SearchResult, SessionSummary } from '../../shared/types.ts';

const U = (n: number): string => `${String(n).padStart(8, '0')}-1111-4222-8333-444455556666`;
const T = Date.parse('2026-11-20T12:00:00Z'), at = (min: number): string => new Date(T + min * 60_000).toISOString();
const you = (n: number, text: unknown, o: object = {}) => ({ parentUuid: null, type: 'user', uuid: U(n), timestamp: at(n), entrypoint: 'cli', cwd: '/home/me/dev/harbor', message: { role: 'user', content: text }, ...o });
const says = (n: number, ...text: (string | object)[]) => ({ parentUuid: U(n - 1), type: 'assistant', uuid: U(n), timestamp: at(n), message: { model: 'claude-opus-5-5', content: text.map(t => (typeof t === 'string' ? { type: 'text', text: t } : t)) } });
const tool = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input });
const result = (n: number, id: string, content: unknown, o: object = {}) => you(n, [{ type: 'tool_result', tool_use_id: id, content }], o);

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-search-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const log = { info() { /**/ }, warn() { /**/ }, error() { /**/ }, debug() { /**/ } } as unknown as Log;
const put = (sid: string, recs: unknown[], slug = '-home-me-dev'): string => { const d = join(dir, 'projects', slug); mkdirSync(d, { recursive: true }); const f = join(d, `${sid}.jsonl`); writeFileSync(f, recs.map(x => JSON.stringify(x)).join('\n') + '\n'); return f; };
const listed = (sid: string, o: Partial<SessionSummary> = {}) => ({ sid, name: `name of ${sid}`, updatedAt: T, cwdDisplay: '~/dev', ...o }) as SessionSummary;
const make = (sessions: SessionSummary[] = [], o: Partial<SearchOptions> = {}) => { const paths = createPaths({ claudeDir: dir }); return createSearch({ paths, registry: { get: sid => sessions.find(s => s.sid === sid) }, home: '/home/me', log, lookMs: -1, waitMs: 5000, now: () => T + 3_600_000, ...o }); };
const texts = (r: SearchResult) => r.hits.map(h => [h.sid, ...h.parts.map(p => p.text)]);

describe('what a conversation says', () => {
  it('is what the person wrote, and what Claude answered', () => {
    expect(wordsOf(you(1, 'Find the harbor'))).toEqual([{ id: U(1), by: 'you', ts: T + 60_000, text: 'Find the harbor' }]);
    expect(wordsOf(you(1, [{ type: 'text', text: '<system-reminder>\nnoise\n</system-reminder>' }, { type: 'text', text: 'and this' }])).map(w => w.text)).toEqual(['and this']);
    expect(wordsOf(says(2, 'one', tool('t1', 'Bash', { command: 'ls' }), 'two')).map(w => [w.id, w.by, w.text])).toEqual([[U(2), 'claude', 'one'], [`${U(2)}.2`, 'claude', 'two']]);
    expect(wordsOf(you(1, 'x <pasted_content id="1">\nlog line\n</pasted_content id="1"> y'))[0]!.text).not.toContain('pasted_content');
    expect(wordsOf(you(1, '<bash-input>make flash</bash-input>'))[0]!.text).toBe('make flash');
    expect(wordsOf(you(1, '<command-name>/review</command-name><command-args>the parser</command-args>'))[0]!.text).toBe('/review the parser');
    expect(wordsOf({ type: 'attachment', uuid: U(3), timestamp: at(3), attachment: { type: 'queued_command', prompt: 'sent while it worked', origin: { kind: 'human' } } })).toEqual([{ id: U(3), by: 'you', ts: T + 180_000, text: 'sent while it worked' }]);
  });
  it('is questions and what was answered', () => {
    expect(wordsOf(says(2, tool('q1', 'AskUserQuestion', { questions: [{ question: 'Which view?', options: [{ label: 'Wide' }, { label: 'Tall' }] }] })))).toMatchObject([{ id: 'q1', by: 'claude', text: 'Which view?\nWide\nTall' }]);
    expect(wordsOf(result(3, 'q1', 'User answered', { toolUseResult: { answers: { 'Which view?': 'Wide' } } }))).toMatchObject([{ id: 'q1', by: 'you', text: 'Wide' }]);
  });
  it('is nothing the harness wrote', () => {
    for (const r of [you(1, 'x', { isMeta: true }), you(1, 'a summary', { isCompactSummary: true }), you(1, 'x', { isSidechain: true }), you(1, 'x', { origin: { kind: 'peer' } }), you(1, '<task-notification>\n<task-id>a</task-id>\n<status>completed</status>\n</task-notification>'), result(2, 't1', 'out'), { ...says(2, 'No response requested.'), message: { model: '<synthetic>', content: [{ type: 'text', text: 'x' }] } },
      { type: 'attachment', uuid: U(3), attachment: { type: 'queued_command', prompt: 'x', commandMode: 'task-notification' } }, { type: 'attachment', uuid: U(3), attachment: { type: 'queued_command', prompt: 'x', origin: { kind: 'peer' } } }, { type: 'system', uuid: U(4), content: 'x' }, {}]) expect(wordsOf(r), JSON.stringify(r).slice(0, 120)).toEqual([]);
  });
  it('steps are apart', () => {
    expect(stepsOf(says(2, 'said', tool('t1', 'Bash', { command: 'make', description: 'Build', timeout: 5 })))).toEqual([{ id: 't1', by: 'step', ts: T + 120_000, text: 'Bash\nmake\nBuild\n5' }]);
    expect(stepsOf(result(3, 't1', [{ type: 'text', text: '\u001b[31mred\u001b[0m' }])).map(s => [s.id, s.text])).toEqual([['t1', 'red']]); expect(stepsOf(result(3, 'q1', 'x', { toolUseResult: { answers: { a: 'b' } } }))).toEqual([]); expect(stepsOf(you(1, 'x'))).toEqual([]);
  });
});

describe('matching', () => {
  it('takes words and "quoted ones"', () => { expect(termsOf('  Harbor  "due at   NOON" harbor ')).toEqual(['harbor', 'due at noon']); expect(termsOf('“don’t”')).toEqual(["don't"]); expect(termsOf('"open')).toEqual(['open']); expect(termsOf('""')).toEqual([]); expect(termsOf('a b c d e f g h i j')).toHaveLength(8); expect(fold('İX')).toHaveLength(2); expect(enough(['a'])).toBe(false); expect(enough(['a', 'b'])).toBe(true); });
  it('marks what it found', () => { expect(found('The Harbor’s harbor', ['harbor'])).toEqual([{ t: 'The ', on: false }, { t: 'Harbor', on: true }, { t: '’s ', on: false }, { t: 'harbor', on: true }]); expect(found('abab', ['ab', 'ba'])).toEqual([{ t: 'abab', on: true }]); expect(found('', ['x'])).toEqual([]); });
  it('shows the part where most of them are', () => {
    const long = `${'harbor '.repeat(3)}${'padding '.repeat(60)}the harbor light is \`here\` **now** ${'more '.repeat(60)}`, s = snippet(long, ['harbor', 'light']);
    expect(s).toContain('harbor light is here now'); expect(s.length).toBeLessThan(200); expect(s.startsWith('…') && s.endsWith('…')).toBe(true); expect(snippet('## Short\n\nline', ['line'])).toBe('Short line'); expect(snippet('nothing', ['zz'])).toBe('nothing'); expect(snippet(`${'😀'.repeat(200)}x`, ['x'])).not.toMatch(/^…?[\uDC00-\uDFFF]/);
  });
});

describe('search', () => {
  it('finds sessions by what was said, best first, and needs every word', async () => {
    put('s1', [you(1, 'The harbor light is crooked'), says(2, 'I looked at the light')]); put('s2', [you(11, 'harbor only'), says(12, 'and a light much later')]); put('s3', [you(13, 'light')]);
    const s = make([listed('s1'), listed('s2'), listed('s3')]);
    expect(texts(await s.ask({ q: 'harbor light' }))).toEqual([['s1', 'The harbor light is crooked'], ['s2', 'and a light much later', 'harbor only']]);
    expect(await s.ask({ q: 'harbor light' })).toMatchObject({ total: 2, hits: [{ name: 'name of s1', listed: true, count: 1, parts: [{ id: U(1), by: 'you' }] }, { count: 2 }] });
    expect((await s.ask({ q: '"light is"' })).hits.map(h => h.sid)).toEqual(['s1']); expect((await s.ask({ q: 'HARBOR' })).total).toBe(2); expect((await s.ask({ q: 'zebra' })).hits).toEqual([]); expect((await s.ask({ q: ' ' })).hits).toEqual([]); expect((await s.ask({ q: 'x' })).hits).toEqual([]);
  });
  it('a whole word goes before a part of one', async () => { put('s1', [you(1, 'concatenate')]); put('s2', [you(2, 'the cat')]); expect((await make([listed('s1'), listed('s2')]).ask({ q: 'cat' })).hits.map(h => h.sid)).toEqual(['s2', 's1']); });
  it('in one conversation: all of it, the newest first', async () => {
    put('s1', [you(1, 'harbor one'), says(2, 'harbor two'), you(3, 'no'), says(4, 'harbor three')]); put('s2', [you(9, 'harbor')]);
    const s = make([listed('s1'), listed('s2')]), r = await s.ask({ q: 'harbor', sid: 's1' }); expect(texts(r)).toEqual([['s1', 'harbor three', 'harbor two', 'harbor one']]); expect(r.hits[0]!.count).toBe(3); expect((await s.ask({ q: 'harbor zebra', sid: 's1' })).hits).toEqual([]); expect(texts(await s.ask({ q: 'two no', sid: 's1' }))).toEqual([['s1', 'no', 'harbor two']]); // spread out, as it is found everywhere expect((await s.ask({ q: 'harbor', sid: 'nobody' })).hits).toEqual([]);
  });
  it('by whom and when', async () => {
    put('s1', [you(1, 'harbor asked'), says(60, 'harbor answered')]); const s = make([listed('s1')]);
    expect(texts(await s.ask({ q: 'harbor', by: 'you' }))).toEqual([['s1', 'harbor asked']]); expect(texts(await s.ask({ q: 'harbor', by: 'claude' }))).toEqual([['s1', 'harbor answered']]); expect(texts(await s.ask({ q: 'harbor', since: T + 30 * 60_000 }))).toEqual([['s1', 'harbor answered']]); expect(texts(await s.ask({ q: 'harbor', until: T + 30 * 60_000 }))).toEqual([['s1', 'harbor asked']]);
  });
  it('steps only when they are asked for', async () => {
    put('s1', [you(1, 'go'), says(2, 'ok', tool('t1', 'Bash', { command: 'grep Vendor firmware.bin' })), result(3, 't1', 'VENDOR=Acme at 0x40'), says(4, tool('t2', 'Read', { file_path: '/x/firmware.bin' }))]); const s = make([listed('s1')]);
    expect((await s.ask({ q: 'firmware' })).hits).toEqual([]);
    const r = await s.ask({ q: 'firmware', steps: true }); expect(r.hits[0]).toMatchObject({ count: 2, parts: [{ by: 'step' }, { by: 'step' }] }); expect(r.hits[0]!.parts.map(p => p.id).sort()).toEqual(['t1', 't2']); expect(r.left).toBeUndefined();
    expect((await s.ask({ q: 'grep acme', steps: true, sid: 's1' })).hits[0]).toMatchObject({ count: 1, parts: [{ id: 't1', text: expect.stringContaining('grep Vendor firmware.bin') }] }); // the command and what it printed are one step
    expect((await s.ask({ q: 'firmware', steps: true, by: 'you' })).hits).toEqual([]);
  });
  it('follows what is written, and notices a file that was replaced or removed', async () => {
    const f = put('s1', [you(1, 'harbor')]), s = make([listed('s1')]); expect((await s.ask({ q: 'harbor' })).hits[0]!.count).toBe(1);
    appendFileSync(f, JSON.stringify(says(2, 'harbor again', tool('t1', 'Bash', { command: 'harbormap' }))) + '\n'); expect((await s.ask({ q: 'harbor' })).hits[0]!.count).toBe(2); expect((await s.ask({ q: 'harbormap', steps: true })).hits[0]!.count).toBe(1);
    appendFileSync(f, JSON.stringify(result(3, 't1', 'map done')) + '\n'); expect((await s.ask({ q: 'harbormap done', steps: true })).hits[0]!.count).toBe(1);
    writeFileSync(f, `${JSON.stringify(you(5, 'something else that is far longer than what was there before, so that the size alone says nothing about it at all and it has to be looked at; '.repeat(8)))}\n`); expect((await s.ask({ q: 'harbor' })).hits).toEqual([]); expect((await s.ask({ q: 'something', steps: true })).hits[0]!.count).toBe(1);
    rmSync(f); await new Promise(r => setTimeout(r, 1600)); expect((await s.ask({ q: 'something' })).hits).toEqual([]);
  });
  it('what is not on the list any more is found, but no scripts and no throwaways', async () => {
    put('gone', [you(1, 'harbor in a removed one'), { type: 'ai-title', aiTitle: 'The harbor' }]); put('script', [you(2, 'harbor', { entrypoint: 'sdk-cli' })]); put('zz', [you(3, 'harbor'), { type: 'custom-title', customTitle: 'zz-try' }]); put('quiet', [says(4, 'harbor')]);
    expect(await make().ask({ q: 'harbor' })).toMatchObject({ total: 1, hits: [{ sid: 'gone', name: 'The harbor', listed: false, cwdDisplay: '~/dev/harbor' }] });
    expect((await make([listed('zz', { name: 'zz-try' }), listed('script'), listed('quiet', { archivedAt: 1 })]).ask({ q: 'harbor' })).hits.map(h => [h.sid, !!h.archived]).sort()).toEqual([['gone', false], ['quiet', true], ['script', false], ['zz', false]]);
    put('named', [you(1, 'hello'), { type: 'custom-title', customTitle: 'Zebra notes' }]); expect((await make().ask({ q: 'zebra' })).hits).toMatchObject([{ sid: 'named', parts: [] }]); expect((await make([listed('named', { name: 'Zebra notes' })]).ask({ q: 'zebra' })).hits).toEqual([]); // the list finds that one itself
  });
  it('steps: all of them however many there are, and once when the transcript is there twice', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => [says(i * 2 + 2, tool(`t${i}`, 'Bash', { command: `git status${i === 2490 ? ' zebra' : ''}` })), result(i * 2 + 3, `t${i}`, 'git says ok')]).flat(), s = make([listed('s1')]); put('s1', [you(1, 'go'), ...many]);
    expect((await s.ask({ q: 'git', sid: 's1', steps: true })).hits[0]).toMatchObject({ count: 2500, parts: expect.arrayContaining([expect.objectContaining({ id: 't2499' })]) }); expect((await s.ask({ q: 'git zebra', steps: true })).hits[0]).toMatchObject({ count: 1, parts: [{ id: 't2490' }] });
    const two = [you(1, 'go'), says(2, 'sonar here', tool('t1', 'Bash', { command: 'sonar' }))]; put('s2', two); put('s2', two, '-moved'); const t = make([listed('s2')]), r = await t.ask({ q: 'sonar', sid: 's2', steps: true }); expect(r.hits[0]!.parts.map(p => p.id).sort()).toEqual([U(2), 't1'].sort()); expect((await t.around('s2', U(2)))!.parts.map(p => p.text)).toEqual(['go', 'sonar here']);
  });
  it('a fork a script began and a person went on with is no script', async () => { put('fork', [you(1, 'harbor', { entrypoint: 'sdk-cli' }), you(2, 'harbor said in the fork', { entrypoint: 'cli' })]); put('late', [you(3, 'harbor', { entrypoint: 'cli' }), you(4, 'harbor by a script', { entrypoint: 'sdk-cli' })]); expect((await make().ask({ q: 'harbor' })).hits.map(h => h.sid).sort()).toEqual(['fork', 'late']); });
  it('by its name alone only when nothing says who or when; the preview looks at the files itself', async () => {
    const f = put('named', [you(1, 'hello'), { type: 'custom-title', customTitle: 'Zebra notes' }]), s = make(); expect((await s.ask({ q: 'zebra' })).total).toBe(1); for (const o of [{ by: 'you' as const }, { since: T + 9e8 }, { until: T }]) expect((await s.ask({ q: 'zebra', ...o })).hits).toEqual([]);
    appendFileSync(f, JSON.stringify(says(2, 'the newest')) + '\n'); expect((await s.around('named'))!.parts.at(-1)!.text).toBe('the newest'); const long = `${'word '.repeat(3000)}needle`; appendFileSync(f, JSON.stringify(says(3, long)) + '\n'); expect((await s.around('named', U(3)))!.parts.at(-1)!.text).toBe(long);
  });
  it('knows the names it is about', async () => { put('s1', [you(1, 'Push it to Gitea, please'), says(2, 'I changed `ChatStream.tsx`')]); put('s2', [you(3, 'Then restart Traefik on web2')]); put('s3', [you(4, 'by a script to Jenkins', { entrypoint: 'sdk-cli' })]); const s = make(), one = await s.names('s1'), all = await s.names(); expect(one[0]).toBe('Gitea'); expect(one).toEqual(expect.arrayContaining(['ChatStream.tsx', 'Traefik'])); expect(all).toEqual(expect.arrayContaining(['Gitea', 'Traefik', 'web2'])); expect(all).not.toContain('Jenkins'); });
  it('a fork is found once', async () => {
    const both = [you(1, 'harbor one'), says(2, 'harbor two')]; put('s1', [...both, says(3, 'harbor in the first')]); put('s2', [...both, says(4, 'harbor in the fork')]);
    const r = await make([listed('s1'), listed('s2', { updatedAt: T + 5 })]).ask({ q: 'harbor' }); expect(Object.fromEntries(r.hits.map(h => [h.sid, h.count]))).toEqual({ s2: 3, s1: 1 });
    put('s1', [...both, says(3, 'harbor in the first')], '-moved'); expect((await make([listed('s1')]).ask({ q: 'harbor', sid: 's1' })).hits[0]!.count).toBe(3); // and one that is there twice
  });
  it('leaves out the oldest when there is too much, and says from when', async () => {
    const a = put('old', [you(1, `harbor ${'x'.repeat(400)}`)]), b = put('new', [you(90, `harbor ${'x'.repeat(400)}`)]); expect(statSync(a).size).toBeGreaterThan(400); const { utimesSync } = await import('node:fs'); utimesSync(a, 1000, 1000); utimesSync(b, 2000, 2000);
    const r = await make([listed('old'), listed('new')], { wordsMax: 500 }).ask({ q: 'harbor' }); expect(r.hits.map(h => h.sid)).toEqual(['new']); expect(r.left).toBe(T + 60_000);
    const t = make([listed('old'), listed('new')], { stepsMax: 1 }); put('old', [you(1, 'a'), says(2, tool('t1', 'Bash', { command: 'sonar' }))]); put('new', [you(90, 'a'), says(91, tool('t2', 'Bash', { command: 'sonar' }))]); utimesSync(a, 1000, 1000); utimesSync(b, 2000, 2000);
    expect(await t.ask({ q: 'sonar', steps: true })).toMatchObject({ hits: [{ sid: 'new' }], left: T + 120_000 });
  });
  it('says what was said around a place', async () => {
    put('s1', [you(1, 'one'), says(2, 'two'), you(3, 'three'), says(4, 'four', tool('t1', 'Bash', { command: 'sonar' })), you(5, 'five'), says(6, 'six')]); const s = make([listed('s1')]); await s.ask({ q: 'sonar', steps: true });
    expect(await s.around('s1', U(4))).toMatchObject({ name: 'name of s1', at: 3, parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }, { text: 'four' }, { text: 'five' }, { text: 'six' }] });
    const r = (await s.around('s1', 't1'))!; expect(r.parts[r.at]).toMatchObject({ by: 'step', text: 'Bash\nsonar' }); expect(r.parts.map(p => p.by)).toEqual(['claude', 'you', 'claude', 'step', 'you', 'claude']); expect(await s.around('s1', 'nothing')).toBeUndefined(); const end = (await s.around('s1'))!; expect([end.at, end.parts.at(-1)!.text, end.parts.length]).toEqual([5, 'six', 6]); expect(await s.around('nobody', U(1))).toBeUndefined();
  });
  it('answers while it reads, and says that it does', async () => {
    put('s1', [you(1, 'harbor')]); let go!: () => void; const gate = new Promise<void>(r => { go = r; }), paths = createPaths({ claudeDir: dir });
    const s = createSearch({ paths: { mains: async () => { await gate; return paths.mains(); } }, registry: { get: () => listed('s1') }, home: '/', log, waitMs: 20 });
    expect(await s.ask({ q: 'harbor' })).toEqual({ hits: [], total: 0, reading: { done: 0, total: 0 } }); go(); await s.look(); expect((await s.ask({ q: 'harbor' })).total).toBe(1);
  });
});

describe('what was sent', () => {
  const send = (n: number, id: string, files: string[], o: object = {}) => [says(n, tool(id, 'SendUserFile', { files })), result(n + 1, id, `${files.length} files delivered to user.`, { toolUseResult: { attachments: files.map(path => ({ path, size: 1, isImage: false })) }, ...o })];
  const file = (name: string, size = 3): string => { const f = join(dir, name); writeFileSync(f, 'x'.repeat(size)); return f; };
  it('is every file that is still there, the newest first, once, with the size it has now', async () => {
    const a = file('a.pdf', 7), b = file('b.png'), c = file('c.csv');
    put('s1', [you(1, 'Make it'), ...send(2, 't1', [a, b]), ...send(4, 't2', [join(dir, 'gone.zip')]), ...send(8, 't3', [a])]);
    put('s2', [you(1, 'And this'), ...send(5, 't4', [c])]);
    const s = make([listed('s1')]), r = await s.sent();
    expect(r.reading).toBeUndefined();
    expect(r.files.map(f => [f.path, f.sid, f.itemId, f.name, f.listed, f.bytes])).toEqual([[a, 's1', 't3', 'name of s1', true, 7], [c, 's2', 't4', 'And this', false, 3], [b, 's1', 't1', 'name of s1', true, 3]]);
  });
  it('is not what failed, what another tool attached, what an agent sent, or what a script did', async () => {
    const a = file('a.zip');
    put('s1', [you(1, 'x'), says(2, tool('t1', 'SendUserFile', { files: [a] })), { ...result(3, 't1', 'File not found', { toolUseResult: { attachments: [{ path: a }] } }), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'no', is_error: true }] } }, says(4, tool('t2', 'Other', {})), result(5, 't2', 'x', { toolUseResult: { attachments: [{ path: a }] } }), ...send(6, 't3', [a]).map(x => ({ ...x, isSidechain: true })), result(8, 't1', 'x', { toolUseResult: 'text' })]);
    put('s2', [you(1, 'x', { entrypoint: 'sdk-cli' }), ...send(2, 't4', [a], { entrypoint: 'sdk-cli' })]);
    expect((await make([listed('s1')]).sent()).files).toEqual([]);
  });
  it('comes as it is written, also when the answer is read later than the call; a fork counts for the one on the list', async () => {
    const a = file('a.zip'), [call, answer] = send(2, 't1', [a]), f = put('s1', [you(1, 'x'), call]), s = make([listed('s2')]);
    expect((await s.sent()).files).toEqual([]);
    appendFileSync(f, `${JSON.stringify(answer)}\n`); expect((await s.sent()).files).toMatchObject([{ path: a, sid: 's1' }]);
    put('s2', [you(1, 'x'), call, answer]); expect((await make([listed('s2')]).sent()).files).toMatchObject([{ path: a, sid: 's2', listed: true }]);
  });
  it('many pictures leave room for the other files', async () => {
    const zip = file('old.zip'), pics = Array.from({ length: 130 }, (_, i) => file(`p${i}.png`));
    put('s1', [you(1, 'x'), ...send(2, 't1', [zip]), ...send(4, 't2', pics)]);
    const { files } = await make([listed('s1')]).sent();
    expect(files).toHaveLength(121); expect(files.at(-1)!.path).toBe(zip);
  });
});

describe('the route', () => {
  const routes = new Map<string, Handler>(), asked: unknown[] = [];
  registerSearch({ on: (_m: string, p: string, h: Handler) => { routes.set(p, h); } } as unknown as Router, { ask: async q => { asked.push(q); return { hits: [], total: 0 }; }, around: async sid => (sid === 's1' ? { name: 'x', at: 0, parts: [] } : undefined), look: async () => undefined, sent: async () => ({ files: [] }), names: async sid => [`names of ${sid ?? 'all'}`], stop() { /**/ } });
  const call = (p: string, b: unknown) => routes.get(p)!({ json: async () => b } as unknown as Ctx) as Promise<unknown>;
  it('takes a query and nothing odd', async () => {
    await call('search', { q: 'x', sid: 's1', by: 'you', since: 5, steps: true, extra: 1 }); expect(asked).toEqual([{ q: 'x', sid: 's1', by: 'you', since: 5, until: undefined, steps: true }]);
    for (const b of [null, {}, { q: 5 }, { q: 'x'.repeat(401) }, { q: 'x', sid: '../x' }, { q: 'x', by: 'step' }, { q: 'x', since: 'now' }, { q: 'x', until: Infinity }]) await expect(call('search', b), JSON.stringify(b)).rejects.toMatchObject({ status: 400 });
    expect(await call('voice/names', { sid: 's1' })).toEqual({ names: ['names of s1'] }); expect(await call('voice/names', null)).toEqual({ names: ['names of all'] }); await expect(call('voice/names', { sid: '../x' })).rejects.toMatchObject({ status: 400 });
    expect(await call('search/around', { sid: 's1', id: U(1) })).toMatchObject({ name: 'x' }); await expect(call('search/around', { sid: 's2', id: 'x' })).rejects.toMatchObject({ status: 404 }); await expect(call('search/around', { sid: 's1', id: '' })).rejects.toMatchObject({ status: 400 }); expect(await call('search/around', { sid: 's1' })).toMatchObject({ name: 'x' }); await expect(call('search/around', { sid: '../x' })).rejects.toMatchObject({ status: 400 });
  });
});
