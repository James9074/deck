import { describe, expect, it } from 'vitest';
import type { AgentSummary, Item, MediaRef, TranscriptPage, WorkflowSummary } from '../../shared/types.ts';
import { activity, activityText, anchorItem, applyDelta, blockOf, createReader, filesSent, fromPage, isVideo, lineImages, mergePage, opensHere, pictureOf, picturesIn, prepend, runLine, short, toBlocks, windowStart, type Block, type ToolItem, type TranscriptState } from '../../client/src/lib/transcript.ts';
import { pictureSize } from '../../client/src/chat/picture.tsx';
import { runningCall } from '../../client/src/chat/NowLine.tsx';

let n = 0, clock = 1_000_000;
const id = () => `i${++n}`;
const at = () => (clock += 1000);
const user = (text: string, ts = at()): Item => ({ k: 'user', id: id(), ts, text, media: [] });
const say = (md = 'words'): Item => ({ k: 'say', id: id(), ts: at(), md });
const pic = (name: string, how: MediaRef['how'] = 'written', o: Partial<MediaRef> = {}): MediaRef => ({ id: name, origin: 'file', name, mime: 'image/png', w: 320, h: 240, ts: clock, source: { sid: 's' }, how, ...o });
const tool = (name: string, arg: string, o: Partial<ToolItem> = {}): ToolItem => ({ k: 'tool', id: id(), ts: at(), tool: name, title: `${name} ${arg.split('/').pop()}`, arg, status: 'ok', durMs: 1000, inputHead: arg, outputHead: '', outputLines: 0, truncated: false, media: [], files: name === 'Bash' ? [] : [arg], ...o });
const kinds = (b: Block[]) => b.map(x => x.k).join(' ');
const diff = (add: number, del: number) => ({ path: '/x', display: 'x', add, del, hunks: [] });
const state = (items: Item[], rev = 1): TranscriptState => ({ items, hasEarlier: false, loading: false, rev });
const page = (items: Item[], o: Partial<TranscriptPage> = {}): TranscriptPage => ({ source: { sid: 's' }, items, hasEarlier: false, rev: 1, ...o });

describe('state', () => {
  it('replaces in place and appends the unknown, in order', () => {
    const a = user('a'), b = say('b'), b2 = { ...b, md: 'b2' } as Item, c = say('c');
    expect(applyDelta(state([a, b]), { source: { sid: 's' }, rev: 2, upsert: [b2, c] }).items).toEqual([a, b2, c]);
  });
  it('finds an old item however far back it is', () => {
    const all = Array.from({ length: 500 }, () => say()), first = { ...all[0]!, md: 'new' } as Item;
    const s = applyDelta(state(all), { source: { sid: 's' }, rev: 2, upsert: [first, say('tail')] });
    expect(s.items).toHaveLength(501);
    expect(s.items[0]).toBe(first);
  });
  it('the same new item twice in one change is one item', () => { const x = say('x'); expect(applyDelta(state([]), { source: { sid: 's' }, rev: 2, upsert: [x, { ...x, md: 'y' } as Item] }).items).toHaveLength(1); });
  it('ignores what it has already seen', () => { const s = state([say()], 5); expect(applyDelta(s, { source: { sid: 's' }, rev: 5, upsert: [say()] })).toBe(s); });
  it('removes', () => { const a = say(), b = say(); expect(applyDelta(state([a, b]), { source: { sid: 's' }, rev: 2, upsert: [], remove: [a.id] }).items).toEqual([b]); });
  it('does not touch the list it was given', () => { const items = [say()], s = state(items); applyDelta(s, { source: { sid: 's' }, rev: 2, upsert: [say()] }); expect(items).toHaveLength(1); });
  it('prepends without duplicates', () => { const a = say(), b = say(), s = prepend(state([b]), page([a, b], { hasEarlier: true, earlierCursor: 'c' })); expect(s.items).toEqual([a, b]); expect(s.cursor).toBe('c'); expect(s.hasEarlier).toBe(true); });
  it('a reconnect keeps what was scrolled back to', () => {
    const a = say(), b = say(), c = say(), d = say(), old = { ...state([a, b, c]), hasEarlier: true, cursor: 'older' };
    const s = mergePage(old, page([b, c, d], { rev: 9, hasEarlier: true, earlierCursor: 'newer' }));
    expect(s.items).toEqual([a, b, c, d]); expect(s.cursor).toBe('older'); expect(s.rev).toBe(9);
  });
  it('a page with a gap before it replaces everything', () => { const s = mergePage(state([say()]), page([say(), say()])); expect(s.items).toHaveLength(2); });
  it('knows whether it is as the server has it', () => { expect(fromPage(page([say()])).fresh).toBe(true); expect(mergePage(state([say()]), page([say()])).fresh).toBe(true); expect(prepend(state([say()]), page([say()])).fresh).toBeUndefined(); });
  it('reads a page', () => expect(fromPage(page([say()], { hasEarlier: true, earlierCursor: 'x', rev: 4 }))).toMatchObject({ hasEarlier: true, cursor: 'x', rev: 4, loading: false }));
});

describe('blocks', () => {
  it('a run of calls between prose is one line; thinking and turn ends do not break it', () => {
    const b = toBlocks([user('go'), say(), tool('Read', '/a.c'), { k: 'thinking', id: id(), ts: at(), chars: 9 }, tool('Edit', '/a.c'), { k: 'turn', id: id(), ts: at(), durMs: 1 }, tool('Bash', 'make'), say()], false);
    expect(kinds(b)).toBe('user say group say');
    expect((b[2] as Extract<Block, { k: 'group' }>).steps).toHaveLength(3);
  });
  it('empty prose is nothing', () => expect(kinds(toBlocks([tool('Read', '/a'), say('  \n'), tool('Read', '/b')], false))).toBe('group'));
  it('agents made together are one card, a workflow is one line', () => {
    const b = toBlocks([tool('Read', '/a'), tool('Agent', 'x', { agentId: 'a1' }), tool('Agent', 'y', { agentId: 'a2' }), tool('Workflow', 'w', { workflowId: 'wf' }), tool('Agent', 'z', { agentId: 'a3' })], false);
    expect(kinds(b)).toBe('group agents workflow agents');
    expect((b[1] as Extract<Block, { k: 'agents' }>).steps).toHaveLength(2);
  });
  it('bookkeeping calls do not show', () => expect(toBlocks([tool('TodoWrite', ''), tool('ToolSearch', 'x')], false)).toEqual([]));
  it('a turn has one plan line, where it first appeared, showing the latest state', () => {
    const t1 = { k: 'todo', id: 't1', ts: at(), items: [{ text: 'a', state: 'doing' }] } as Item, t2 = { k: 'todo', id: 't2', ts: at(), items: [{ text: 'a', state: 'done' }] } as Item;
    const b = toBlocks([user('go'), t1, tool('Read', '/a'), t2, tool('Read', '/b'), say(), user('more'), { ...t1, id: 't3' } as Item], false);
    expect(kinds(b)).toBe('user todo group say user todo');
    expect((b[1] as Extract<Block, { k: 'todo' }>).item).toBe(t2);
    expect((b[2] as Extract<Block, { k: 'group' }>).steps).toHaveLength(2); // the second plan update did not cut the run in two
  });
  it('two messages sent close together show one time', () => {
    const b = toBlocks([user('a', 1000), user('b', 2000), user('c', 200_000)], false).filter(x => x.k === 'user');
    expect(b.map(x => x.k === 'user' && x.showTime)).toEqual([false, true, true]);
  });
  it('a call in flight alone has no line yet, with others it waits its turn', () => {
    const run = tool('Bash', 'make', { status: 'running', durMs: undefined });
    expect(kinds(toBlocks([user('x'), run], true))).toBe('user');
    expect(kinds(toBlocks([user('x'), tool('Read', '/a'), run], true))).toBe('user group');
    expect(kinds(toBlocks([user('x'), run], false))).toBe('user group'); // the process is gone: it is history now
    expect(activityText([tool('Read', '/a.c', { title: 'Read a.c' }), run])).toBe('Read a.c');
  });
});

describe('the picture of a run', () => {
  it('is the last one written, else the last one read, never a pasted one', () => {
    const w1 = pic('w1'), w2 = pic('w2'), r = pic('r', 'read');
    expect(pictureOf([tool('Bash', 'a', { media: [w1] }), tool('Bash', 'b', { media: [w2] }), tool('Read', 'c', { media: [r] })])).toBe(w2);
    expect(pictureOf([tool('Read', 'c', { media: [r] })])).toBe(r);
    expect(pictureOf([tool('Read', 'c', { media: [pic('p', 'pasted')] })])).toBeUndefined();
    expect(pictureOf([tool('Read', 'c', { media: [pic('x', 'written', { mime: 'video/mp4' })] })])).toBeUndefined();
  });
  it('enters when the run ends and not before', () => {
    const items = [user('x'), tool('Bash', 'a', { media: [pic('w')] })];
    expect(kinds(toBlocks(items, true))).toBe('user group');
    expect(kinds(toBlocks(items, false))).toBe('user group picture');
    expect(kinds(toBlocks([...items, say()], true))).toBe('user group picture say');
  });
  it('is one a run, even when agents split the run', () => {
    const b = toBlocks([user('x'), tool('Bash', 'a', { media: [pic('w1')] }), tool('Agent', 'y', { agentId: 'a1' }), tool('Bash', 'b', { media: [pic('w2')] }), say()], false);
    expect(kinds(b)).toBe('user group agents group picture say');
    expect((b[4] as Extract<Block, { k: 'picture' }>).media.id).toBe('w2');
    expect((b[4] as Extract<Block, { k: 'picture' }>).all.map(m => m.id)).toContain('w2');
  });
});

describe('files Claude sent', () => {
  const send = (files: string[], media: MediaRef[] = [], o: Partial<ToolItem> = {}) => tool('SendUserFile', 'x', { files, media, sent: { caption: 'Here', files: files.map(path => ({ path, bytes: 5 })) }, ...o });
  it('a video is one by its name, wherever it is and however that is written', () => {
    for (const p of ['/w/a.mp4', '/w/A.MP4', '/w/x y.mov', '/w/b.webm', '/w/c.m4v', '/w/d.mkv']) expect(isVideo(p), p).toBe(true);
    for (const p of ['/w/mp4', '/w/a.mp4.zip', '/w/a.mp3', '/w.mp4/a.png', '/w/a.mp4x', '/w/a.gif']) expect(isVideo(p), p).toBe(false);
  });
  it('stand where they were sent, outside of the steps before and after', () => {
    const a = tool('Bash', 'make'), s = send(['/w/chart.pdf']), z = tool('Bash', 'ls'), b = toBlocks([user('a chart'), a, s, z, say()], false);
    expect(kinds(b)).toBe('user group sent group say');
    expect(b[1]).toMatchObject({ steps: [{ id: a.id }] }); expect(b[3]).toMatchObject({ steps: [{ id: z.id }] });
    expect(blockOf(b, s.id)).toBe(2); expect(anchorItem(b[2]!)).toBe(s.id);
  });
  it('the run before one with pictures leaves no picture of its own, before any other it does', () => {
    const made = () => tool('Write', 'how.png', { media: [pic('how.png')] });
    expect(kinds(toBlocks([user('a'), made(), send(['/w/how.png'], [pic('how.png', 'sent')])], false))).toBe('user group sent');
    expect(kinds(toBlocks([user('a'), made(), send(['/w/chart.pdf'])], false))).toBe('user group picture sent');
  });
  it('a send that failed or is on its way is a step', () => {
    expect(kinds(toBlocks([user('a'), send(['/w/a.zip'], [], { status: 'error', files: [], sent: undefined })], false))).toBe('user group');
    expect(kinds(toBlocks([user('a'), tool('Bash', 'x'), send(['/w/a.zip'], [], { status: 'running', sent: undefined })], true))).toBe('user group');
  });
  it('from a server that says only which files, and the same file twice', () => {
    expect(filesSent(send(['/w/a.zip', '/w/b.zip'], [], { sent: undefined }))).toEqual([{ path: '/w/a.zip' }, { path: '/w/b.zip' }]);
    expect(filesSent(send(['/w/a.zip', '/w/a.zip']))).toEqual([{ path: '/w/a.zip', bytes: 5 }]);
  });
  it('knows what it can show', () => {
    for (const p of ['/w/a.md', '/w/Makefile', '/w/.zshrc', '/w/x.tar/notes', '/w/a.HTML', '/w/a.test.ts']) expect(opensHere(p), p).toBe(true);
    for (const p of ['/w/a.psd', '/w/a.sqlite', '/w/a.pdf', '/w/a.zip', '/w/a.tar.gz', '/w/a.wasm']) expect(opensHere(p), p).toBe(false);
  });
});

describe('a long transcript', () => {
  const long = (turns: number): Item[] => Array.from({ length: turns }, (_, i) => [user(`q${i}`), say(`a${i}`), tool('Read', `/f${i}`), tool('Bash', `c${i}`), say(`b${i}`)]).flat();
  it('keeps the identity of everything that did not change', () => {
    const read = createReader(), items = long(600), one = read(items, true), tail = tool('Bash', 'new');
    const two = read([...items, tail], true);
    expect(two).toHaveLength(one.length + 1);
    expect(one.every((b, i) => b === two[i])).toBe(true);
  });
  it('keeps the rest of the last turn too', () => {
    const read = createReader(), u = user('x'), s = say('a'), g = tool('Read', '/a'), s2 = say('b');
    const one = read([u, s, g, s2], true), two = read([u, s, g, s2, tool('Bash', 'x')], true);
    expect(two.slice(0, 4)).toEqual(one);
    for (let i = 0; i < 4; i++) expect(two[i]).toBe(one[i]);
  });
  it('a changed item changes only its block', () => {
    const read = createReader(), items = long(50), one = read(items, false), i = items.findIndex(x => x.k === 'say'), next = items.slice();
    next[i] = { ...items[i]!, md: 'changed' } as Item;
    const two = read(next, false), changed = two.filter((b, j) => b !== one[j]);
    expect(changed).toHaveLength(1);
  });
  it('the same question twice is the same answer', () => { const read = createReader(), items = long(3); expect(read(items, true)).toBe(read(items, true)); });
  it('reads 3,000 items in a blink, and a change to them sooner', () => {
    const read = createReader(), items = long(600);
    let t = performance.now();
    read(items, true);
    expect(performance.now() - t).toBeLessThan(400);
    t = performance.now();
    for (let i = 0; i < 20; i++) read([...items, tool('Bash', `x${i}`)], true);
    expect((performance.now() - t) / 20).toBeLessThan(40);
  });
  it('starts forty turns back', () => {
    const b = toBlocks(long(100), false), from = windowStart(b, 40, 1000);
    expect(b.slice(from).filter(x => x.k === 'user')).toHaveLength(40);
    expect(b[from]!.k).toBe('user');
    expect(windowStart(b, 40, 50)).toBe(b.length - 50);
    expect(windowStart([], 40)).toBe(0);
  });
  it('finds the block of an item, also after earlier steps joined its group', () => {
    const s1 = tool('Read', '/1'), s2 = tool('Read', '/2'), before = toBlocks([s2, say()], false), after = toBlocks([user('x'), s1, s2, say()], false);
    const item = anchorItem(before[0]!);
    expect(blockOf(after, item)).toBe(1);
    expect(blockOf(after, 'nope')).toBe(-1);
  });
});

describe('activity words', () => {
  it('reads like the spec', () => {
    expect(activityText([tool('Read', '/p/a.c'), tool('Read', '/p/b.c'), tool('Edit', '/p/mixer.c', { diff: diff(7, 4) }), tool('Bash', 'make')])).toBe('Read 2 files, edited mixer.c +7 −4, ran make');
  });
  it('one call says its own title', () => {
    expect(activityText([tool('Bash', 'x', { title: 'Rendered the wave sweep' })])).toBe('Rendered the wave sweep');
    expect(activityText([tool('Edit', '/a.c', { title: 'Edited a.c', diff: diff(2, 0) })])).toBe('Edited a.c +2 −0');
  });
  it('counts files, not calls', () => expect(activityText([tool('Edit', '/a.c', { diff: diff(1, 1) }), tool('Edit', '/a.c', { diff: diff(1, 0) })])).toBe('Edited a.c +2 −1'));
  it('says what failed', () => {
    const p = activity([tool('Bash', 'make', { title: 'Ran make', status: 'error' })]);
    expect(p.map(x => x.text)).toEqual(['Ran make', '1 failed']);
    expect(p[1]!.tone).toBe('bad');
  });
  it('gives a pull request its link', () => {
    const p = activity([tool('Bash', 'git push'), tool('Bash', 'gh pr create', { pr: { n: 172, url: 'https://x/172' } })]);
    expect(p.map(x => x.text)).toEqual(['Ran 2 commands', 'opened PR #172']);
    expect(p[1]!.url).toBe('https://x/172');
  });
  it('covers the other tools', () => {
    expect(activityText([tool('Grep', 'x'), tool('Glob', 'y'), tool('WebFetch', 'u'), tool('WebFetch', 'v'), tool('Write', '/a/b.md', { diff: diff(9, 0) })])).toBe('Searched 2 times, wrote b.md +9 −0, fetched 2 pages');
    expect(activityText([tool('mcp__x__y', 'a', { title: 'Listed apps' }), tool('Read', '/a.c')])).toBe('Read a.c, listed apps');
    expect(activityText([tool('A', '1', { title: 'One' }), tool('B', '2', { title: 'Two' })])).toBe('Ran 2 tools');
  });
  it('shortens commands', () => {
    expect(short(tool('Bash', 'FOO=1 BAR=2 cd /tmp && make -C x -j4 all size'))).toBe('make -C x -j4');
    expect(short(tool('Bash', ''))).toBe('a command');
    expect(short(tool('Bash', 'x'.repeat(80))).length).toBeLessThanOrEqual(34);
  });
  it('three newest images, oldest first; a flood from one call is one', () => {
    expect(lineImages([tool('Bash', 'a', { media: [pic('1'), pic('2')] }), tool('Bash', 'b', { media: [pic('3'), pic('4')] })]).map(m => m.id)).toEqual(['2', '3', '4']);
    expect(lineImages([tool('Bash', 'a', { media: [pic('0')] }), tool('Bash', 'b', { media: Array.from({ length: 25 }, (_, i) => pic(`m${i}`)) })]).map(m => m.id)).toEqual(['0', 'm24']);
    expect(lineImages([tool('Read', 'a', { media: [pic('p', 'pasted')] })])).toEqual([]);
    // side by side: the newest, each file once, what was made before what was read, and no more than are still large enough there
    const ids = (...all: MediaRef[]) => picturesIn(all).map(m => m.id), sized = (id: string, w: number, h: number, o: Partial<MediaRef> = {}) => ({ ...pic(id), w, h, ...o }) as MediaRef;
    expect(ids(sized('1', 10, 10), sized('2', 10, 10), sized('3', 10, 10), sized('4', 10, 10))).toEqual(['2', '3', '4']);
    expect(ids(sized('1', 10, 10, { path: '/x.png' }), sized('2', 10, 10), sized('3', 10, 10, { path: '/x.png' }))).toEqual(['2', '3']);
    expect([ids(sized('1', 10, 10), sized('2', 30, 10), sized('3', 30, 10)), ids(sized('1', 90, 10)), ids()]).toEqual([['3'], ['1'], []]);
    expect([ids({ ...pic('r', 'read') } as MediaRef, sized('w', 10, 10)), ids({ ...pic('r', 'read') } as MediaRef)]).toEqual([['w'], ['r']]);
  });
});

describe('workflow line', () => {
  const agent = (aid: string, status: AgentSummary['status']): AgentSummary => ({ id: aid, sid: 's', kind: 'workflow', label: aid, depth: 1, status, toolCalls: 0, line: '', made: { images: 0, files: 0 } });
  const flow = (o: Partial<WorkflowSummary>): WorkflowSummary => ({ id: 'w', sid: 's', name: 'W', status: 'running', phases: [{ title: 'Draw', agentIds: ['a'] }, { title: 'Check', agentIds: ['b'] }, { title: 'Pack', agentIds: [] }], agentIds: ['a', 'b'], totals: { agents: 2, running: 1, done: 1, failed: 0 }, logs: [], ...o });
  it('names the phase that is running', () => expect(runLine(flow({}), [agent('a', 'running'), agent('b', 'queued')]).phase).toBe('Draw'));
  it('names the last phase that has begun when none is', () => expect(runLine(flow({}), []).phase).toBe('Check'));
  it('counts', () => {
    expect(runLine(flow({ totals: { agents: 3, running: 2, done: 0, failed: 1 } }), []).counts).toBe('2 running, 1 failed');
    expect(runLine(flow({ status: 'done', totals: { agents: 3, running: 0, done: 3, failed: 0 } }), [])).toEqual({ phase: undefined, counts: '3 done' });
  });
});

describe('now', () => {
  const run = (name: string, o: Partial<ToolItem> = {}) => tool(name, 'x', { status: 'running', ...o });
  it('is the newest running call of this turn', () => {
    const a = run('Bash'), b = run('Bash');
    expect(runningCall([user('x'), a, b])).toBe(b);
    expect(runningCall([a, user('x')])).toBeUndefined();
    expect(runningCall([user('x'), tool('Bash', 'done')])).toBeUndefined();
  });
  it('prefers a plain call to an agent', () => { const a = run('Bash'), g = run('Agent', { agentId: 'a1' }); expect(runningCall([user('x'), a, g])).toBe(a); expect(runningCall([user('x'), g])).toBe(g); });
});

describe('picture size', () => {
  it('shrinks to fit and keeps its shape', () => { expect(pictureSize(960, 420, 656, 300)).toMatchObject({ w: 656, h: 287 }); expect(pictureSize(768, 1024, 656, 300)).toMatchObject({ w: 225, h: 300 }); });
  it('never enlarges a photo, and pixel art only by whole numbers', () => { expect(pictureSize(320, 240, 656, 300)).toMatchObject({ w: 320, h: 240 }); expect(pictureSize(32, 32, 656, 300)).toMatchObject({ w: 128, h: 128, pixel: true }); expect(pictureSize(90, 90, 656, 300)).toMatchObject({ w: 270, h: 270 }); });
  it('holds a place when it does not know', () => expect(pictureSize(undefined, undefined, 656, 300)).toMatchObject({ w: 450, h: 200 }));
});
