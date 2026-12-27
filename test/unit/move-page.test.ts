import { beforeEach, describe, expect, it } from 'vitest';
import { lineOf } from '../../server/claude/registry.ts';
import { askList, isListOnly, tellMoved, type MoveItem } from '../../shared/move.ts';
import type { Item } from '../../shared/types.ts';
import * as L from '../../client/src/lib/layout.ts';
import { useDeck } from '../../client/src/lib/store.ts';
import { anchorItem, blockOf, toBlocks } from '../../client/src/lib/transcript.ts';
import { cannotAsk, merged } from '../../client/src/move/move.ts';

const item = (path: string, o: Partial<MoveItem> = {}): MoveItem => ({ key: `p:${path}`, kind: 'path', path, display: path, on: true, by: 'deck', bytes: 1, files: 1, ...o });

describe('what comes, after Claude was asked', () => {
  const plan = [item('/h/dev/app', { key: 'r:/h/dev/app', kind: 'repo', why: 'Its folder' }), item('/h/notes'), item('/h/dev/app/.env', { on: false, warn: 'secret' }), item('/h/.claude/jobs/x/tmp', { scratch: true, on: false, warn: 'large' })];
  it('what it named is added and chosen, what it leaves is not', () => {
    const out = merged(plan, [item('/h/dev/app', { key: 'r:/h/dev/app', kind: 'repo' }), item('/h/samples'), item('/h/gone', { on: false, warn: 'gone' })], { bring: [{ path: '/h/dev/app/', why: 'the code' }, { path: '/h/samples', why: 'read by it' }, { path: '/h/gone' }], leave: [{ path: '/h/notes', why: 'old' }], again: [], ask: [] });
    expect(out.map(i => [i.path, i.on, i.by, i.why])).toEqual([['/h/dev/app', true, 'both', 'the code'], ['/h/notes', false, 'both', 'old'], ['/h/dev/app/.env', false, 'deck', undefined], ['/h/.claude/jobs/x/tmp', false, 'deck', undefined], ['/h/samples', true, 'claude', 'read by it'], ['/h/gone', false, 'claude', undefined]]);
    expect(plan[0]!.by).toBe('deck'); // as it was
  });
  it('secrets, large things and what is there by its folder stay as they are', () => {
    const out = merged(plan, [item('/h/dev/app/.env', { on: false, warn: 'secret' }), item('/h/.claude/jobs/x/tmp', { on: false, warn: 'large' }), item('/h/notes/more')], { bring: [{ path: '/h/dev/app/.env' }, { path: '/h/.claude/jobs/x/tmp' }, { path: '/h/notes/more' }], leave: [], again: [], ask: [] });
    expect(out.map(i => [i.path, i.on])).toEqual([['/h/dev/app', true], ['/h/notes', true], ['/h/dev/app/.env', false], ['/h/.claude/jobs/x/tmp', false]]);
    expect(merged(plan, [], undefined)).toEqual(plan);
    expect(merged(plan, [], { bring: [], leave: [{ path: '/' }], again: [], ask: [] }).map(i => i.on)).toEqual([false, false, false, false]);
  });
  it('is asked only where that does no harm', () => { for (const [s, no] of [[undefined, true], [{ kind: 'background', state: 'idle', attachable: true }, false], [{ kind: 'background', state: 'done', attachable: false }, false], [{ kind: 'background', state: 'working', attachable: true }, true], [{ kind: 'background', state: 'needs', attachable: true }, true], [{ kind: 'interactive', state: 'idle' }, true]] as const) expect(!!cannotAsk(s as never)).toBe(no); });
});

describe('in the chat', () => {
  const ask = askList({ name: 'A', home: '/a' }, [{ name: 'B', home: '/b' }, { name: 'C', home: '/c' }], []), told = tellMoved({ from: { name: 'A', home: '/a' }, to: { name: 'B', home: '/b' }, cwd: { was: '/a/x', now: '/b/x' }, came: [], left: [], again: [], notes: [] });
  const items = [{ k: 'user', id: 'u1', ts: 1, text: 'hello', media: [] }, { k: 'user', id: 'u2', ts: 2, text: ask, media: [] }, { k: 'say', id: 's1', ts: 3, md: '```deck-move\n{"bring":["/x"],"again":[]}\n```' }, { k: 'user', id: 'u3', ts: 4, text: told, media: [] }, { k: 'say', id: 's2', ts: 5, md: 'All is here. ```deck-move``` was asked' }] as unknown as Item[];
  it('the deck’s own words are lines, and can be found', () => {
    const b = toBlocks(items, false);
    expect(b.map(x => [x.k, x.k === 'deck' ? x.says?.step : undefined])).toEqual([['user', undefined], ['deck', 'list'], ['deck', undefined], ['deck', 'moved'], ['say', undefined]]);
    expect([blockOf(b, 'u2'), blockOf(b, 's1'), blockOf(b, 'u3'), anchorItem(b[3]!)]).toEqual([1, 2, 3, 'u3']);
  });
  it('only a list alone is one', () => { expect(isListOnly('```deck-move\n{"bring":[]}\n```')).toBe(true); for (const t of ['Here it is:\n```deck-move\n{"bring":[]}\n```', '```deck-move\nnonsense\n```', '```json\n{"bring":[]}\n```', '']) expect(isListOnly(t)).toBe(false); });
  it('and no line of the list', () => { const line = (detail: string): string => lineOf('working', undefined, { detail, needs: undefined, result: undefined } as never, undefined, 'background'); expect(line(ask)).toBe('Saying what a move needs'); expect(line(told)).toBe('Looking around after the move'); expect(line('Reading')).toBe('Reading'); });
});

describe('what showed it', () => {
  beforeEach(() => useDeck.setState({ layouts: {}, focusBy: {}, tab: 'all', seen: {} }));
  it('shows it there: every pane of it, not on the tab of the machine it left', () => {
    const c = (host: string, sid: string) => ({ type: 'chat' as const, host, sid }), all = L.splitLeaf(L.leaf(c('a', 's1'), 'l1'), 'l1', 'right', c('b', 's2'), 'l2');
    useDeck.setState({ layouts: { all, a: L.leaf(c('a', 's1'), 'm1'), b: L.leaf(c('b', 's2'), 'n1') }, seen: { 'a/s1': 5 } });
    useDeck.getState().follow({ host: 'a', sid: 's1' }, { host: 'b', sid: 's1' });
    const s = useDeck.getState(), shown = (t: string) => L.leaves(s.layouts[t]!).map(l => l.content && `${l.content.host}/${'sid' in l.content ? l.content.sid : ''}`);
    expect(shown('all')).toEqual(['b/s1', 'b/s2']); expect(shown('a')).toEqual([null]); expect(shown('b')).toEqual(['b/s2']); expect(L.leaves(s.layouts.all!).map(l => l.id)).toEqual(['l1', 'l2']); expect(s.seen['b/s1']).toBeGreaterThan(5);
  });
});
