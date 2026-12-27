import { describe, expect, it } from 'vitest';
import { arrange, onFold } from '../../client/src/app/PaneArea.tsx';
import { pinSpot, swiped } from '../../client/src/lib/drag.ts';
import {
  bounds, close, compute, findLeaf, leaf, leaves, MAX_PANES, MIN_H, MIN_W, move, type Node, parse, previewRect, roomFor, setContent, setRatio, setScale, split, splitLeaf, unique, zoneAt, zonesFor,
} from '../../client/src/lib/layout.ts';

const A = { x: 0, y: 0, w: 1200, h: 800 };
const chat = (sid: string) => ({ type: 'chat' as const, host: 'h', sid });
const two = (): Node => split('row', leaf(chat('a'), 'A'), leaf(chat('b'), 'B'), 0.5, 'S');

describe('a card dragged inside the list', () => {
  const list = { x: 0, y: 100, w: 288, h: 600 }, group = { x: 8, y: 100, w: 272, h: 180 }; // three pinned
  it('pins on the group, and only when it was meant', () => {
    expect(pinSpot(false, 100, 200, -120, list, group)).toEqual({ act: 'pin', box: { x: 4, y: 102, w: 280, h: 176 }, over: true });
    expect(pinSpot(false, 100, 279, -12, list, group)).toBeUndefined(); // a hand that shook
    expect([pinSpot(false, 100, 281, -60, list, group), pinSpot(false, 100, 500, 60, list, group), pinSpot(false, 300, 200, -120, list, group), pinSpot(false, 100, 99, -300, list, group)]).toEqual([undefined, undefined, undefined, undefined]);
  });
  it('unpins below it, not on it', () => {
    expect(pinSpot(true, 100, 400, 200, list, group)).toEqual({ act: 'unpin', box: { x: 4, y: 282, w: 280, h: 416 }, over: true });
    expect([pinSpot(true, 100, 270, 100, list, group), pinSpot(true, 100, 285, 10, list, group), pinSpot(true, 100, 720, 400, list, group)]).toEqual([undefined, undefined, undefined]);
  });
  it('what is seen of a group that is scrolled counts; nothing of it, or no group at all, gets a strip', () => {
    expect(pinSpot(false, 100, 110, -200, list, { ...group, y: 0 })).toMatchObject({ box: { y: 102, h: 76 }, over: true });
    for (const g of [undefined, { ...group, y: -300 }, { ...group, y: -60 }]) { // the last one shows 20 px
      expect(pinSpot(false, 100, 120, -300, list, g)).toEqual({ act: 'pin', box: { x: 4, y: 102, w: 280, h: 44 }, over: true, strip: true });
      expect(pinSpot(false, 100, 250, -60, list, g)).toMatchObject({ over: false }); expect(pinSpot(false, 100, 500, -60, list, g)).toBeUndefined(); expect(pinSpot(false, 100, 250, 60, list, g)).toBeUndefined(); expect(pinSpot(false, 100, 110, -4, list, g)).toBeUndefined();
    }
  });
  it('a group that fills the list has a strip at its end', () => {
    const all = { ...group, h: 900 };
    expect(pinSpot(true, 100, 680, 300, list, all)).toEqual({ act: 'unpin', box: { x: 4, y: 654, w: 280, h: 44 }, over: true, strip: true }); expect(pinSpot(true, 100, 620, 300, list, all)).toMatchObject({ over: false }); expect(pinSpot(true, 100, 400, 100, list, all)).toBeUndefined();
    expect(pinSpot(true, 100, 400, 100, list, { ...group, y: -400 })).toMatchObject({ act: 'unpin', box: { y: 102, h: 596 }, over: true }); // scrolled away: all of the list is out of it
  });
});

describe('splitting and closing', () => {
  it('puts the new pane on the named side', () => {
    const n = splitLeaf(leaf(chat('a'), 'A'), 'A', 'left', chat('n'), 'N');
    expect(leaves(n).map(l => l.id)).toEqual(['N', 'A']);
    expect(leaves(splitLeaf(leaf(chat('a'), 'A'), 'A', 'bottom', chat('n'), 'N')).map(l => l.id)).toEqual(['A', 'N']);
  });
  it('stops at the pane limit', () => {
    let n: Node = leaf(chat('0'), 'p0');
    for (let i = 1; i < 12; i++) n = splitLeaf(n, 'p0', 'right', chat(String(i)), `p${i}`);
    expect(leaves(n)).toHaveLength(MAX_PANES);
  });
  it('gives the space to the sibling and empties the last pane', () => {
    expect(close(two(), 'A')).toMatchObject({ kind: 'leaf', id: 'B' });
    expect(close(leaf(chat('a'), 'A'), 'A')).toMatchObject({ id: 'A', content: null });
  });
  it('closes deep panes and leaves the rest alone', () => {
    const n = split('col', two(), leaf(chat('c'), 'C'), 0.5, 'R');
    expect(leaves(close(n, 'B')).map(l => l.id)).toEqual(['A', 'C']);
    expect(close(n, 'nope')).toBe(n);
  });
});

describe('moving', () => {
  it('swaps places and keeps ids, so panes are not remounted', () => {
    const n = move(two(), 'A', 'B', 'center');
    expect(leaves(n).map(l => [l.id, (l.content as any).sid])).toEqual([['B', 'b'], ['A', 'a']]);
  });
  it('re-docks on an edge', () => {
    const n = move(split('row', two(), leaf(chat('c'), 'C'), 0.5, 'R'), 'C', 'A', 'top');
    expect(leaves(n).map(l => l.id)).toEqual(['C', 'A', 'B']);
    expect(leaves(n)).toHaveLength(3);
  });
  it('re-docks within its own parent', () => {
    expect(leaves(move(two(), 'A', 'B', 'right')).map(l => l.id)).toEqual(['B', 'A']);
    expect((move(two(), 'A', 'B', 'bottom') as any).dir).toBe('col');
  });
  it('ignores moves onto itself or to nowhere', () => {
    const n = two();
    expect(move(n, 'A', 'A', 'left')).toBe(n);
    expect(move(n, 'A', 'zz', 'left')).toBe(n);
  });
});

describe('geometry', () => {
  it('fills the area exactly, for any tree', () => {
    const n = split('col', split('row', leaf(null, 'a'), leaf(null, 'b'), 0.37), split('row', leaf(null, 'c'), leaf(null, 'd'), 0.61), 0.43);
    for (const [w, h] of [[1201, 801], [999, 777], [1440, 900]] as const) {
      const { panes, gutters } = compute(n, { x: 0, y: 0, w, h });
      const area = [...panes.values()].reduce((s, r) => s + r.w * r.h, 0) + gutters.reduce((s, g) => s + g.rect.w * g.rect.h, 0);
      expect(area).toBe(w * h);
      for (const r of panes.values()) { expect(r.x).toBeGreaterThanOrEqual(0); expect(r.x + r.w).toBeLessThanOrEqual(w); expect(r.y + r.h).toBeLessThanOrEqual(h); }
    }
  });
  it('keeps both sides at their minimum when there is room', () => {
    const s = split('row', leaf(null, 'a'), leaf(null, 'b'), 0.02);
    expect(compute(s, A).panes.get('a')!.w).toBeGreaterThanOrEqual(MIN_W);
    expect(compute({ ...s, ratio: 0.99 }, A).panes.get('b')!.w).toBeGreaterThanOrEqual(MIN_W);
  });
  it('counts nested minimums', () => {
    const s = split('row', split('row', leaf(null, 'a'), leaf(null, 'b')), leaf(null, 'c'), 0.1);
    const g = compute(s, { ...A, w: 1400 });
    for (const id of ['a', 'b', 'c']) expect(g.panes.get(id)!.w).toBeGreaterThanOrEqual(MIN_W);
  });
  it('shares fairly when there is not room', () => {
    const b = bounds(split('row', leaf(), leaf(), 0.9), { ...A, w: 400 });
    expect(b.ratio).toBeCloseTo(0.5);
  });
  it('clamps ratios', () => {
    expect((setRatio(two(), 'S', 7) as any).ratio).toBe(0.95);
  });
});

describe('drop zones', () => {
  it('offers only edges that keep the minimum size', () => {
    expect(zonesFor({ x: 0, y: 0, w: 1200, h: 800 }, 1)).toEqual(['center', 'left', 'right', 'top', 'bottom']);
    expect(zonesFor({ x: 0, y: 0, w: 600, h: 800 }, 1)).toEqual(['center', 'top', 'bottom']);
    expect(zonesFor({ x: 0, y: 0, w: 600, h: 400 }, 1)).toEqual(['center']);
    expect(zonesFor(A, MAX_PANES)).toEqual(['center']);
    expect(zonesFor(A, MAX_PANES, true)).toContain('left');
  });
  it('finds the zone under the pointer', () => {
    const z = zonesFor(A, 1);
    expect(zoneAt(A, 10, 400, z)).toBe('left');
    expect(zoneAt(A, 1190, 400, z)).toBe('right');
    expect(zoneAt(A, 600, 10, z)).toBe('top');
    expect(zoneAt(A, 600, 400, z)).toBe('center');
    expect(zoneAt(A, 10, 400, ['center'])).toBe('center');
  });
  it('previews exactly what compute will produce', () => {
    for (const e of ['left', 'right', 'top', 'bottom'] as const) {
      const n = splitLeaf(leaf(chat('a'), 'A'), 'A', e, chat('n'), 'N');
      const got = compute(n, A).panes.get('N')!, want = previewRect(A, e);
      for (const k of ['x', 'y', 'w', 'h'] as const) expect(Math.abs(got[k] - want[k])).toBeLessThanOrEqual(1);
    }
  });
  it('finds room beside, then below, then nowhere', () => {
    expect(roomFor(leaf(null, 'A'), A, 'row')).toEqual({ leafId: 'A', edge: 'right' });
    expect(roomFor(leaf(null, 'A'), { ...A, w: 500 }, 'row')).toEqual({ leafId: 'A', edge: 'bottom' });
    expect(roomFor(leaf(null, 'A'), { ...A, w: 500, h: 300 }, 'row')).toBeUndefined();
  });
});

describe('where they do not fit', () => {
  const three = split('row', leaf(chat('a'), 'A'), split('row', leaf(chat('b'), 'B'), leaf(chat('c'), 'C'), 0.5, 'T'), 0.5, 'S');
  const at = (n: Node, w: number, h: number, phone = false) => { const r = arrange(n, { x: 0, y: 0, w, h }, phone); return r.single ? 'one at a time' : [...r.geo.panes.values()].map(x => `${x.w}x${x.h}`).join(' '); };
  it('are stacked only while each still shows some of its conversation', () => {
    expect(at(three, 1400, 800)).toContain(' ');
    expect(at(two(), 494, 960)).toBe('494x476 494x476');
    expect(at(three, 726, 686)).toBe('one at a time');
    expect(at(three, 494, 960)).toBe('one at a time');
  });
  it('a finger needs more: the same two panes, 339 high', () => {
    expect(at(split('col', leaf(chat('a')), leaf(chat('b'))), 726, 686)).toBe('726x339 726x339');
    expect(at(two(), 600, 700)).toBe('600x346 600x346');
    setScale(1, true);
    try { expect(MIN_H).toBe(320); expect(at(split('col', leaf(chat('a')), leaf(chat('b'))), 726, 686)).toBe('726x339 726x339'); expect(at(two(), 600, 700)).toBe('one at a time'); expect(zonesFor({ x: 0, y: 0, w: 600, h: 600 }, 1)).toEqual(['center']); } finally { setScale(1); }
  });
  it('under a finger two side by side need their full width, and a pane as tall as the area stays with the keyboard up', () => {
    const r = (w: number, h: number) => arrange(two(), { x: 0, y: 0, w, h }, false, true);
    expect([r(688, 600).single, r(680, 600).single]).toEqual([false, true]);
    expect(r(800, 250).single).toBe(false);
    expect(arrange(two(), { x: 0, y: 0, w: 660, h: 600 }, false, false).single).toBe(false);
  });
  it('half folded, the gutter lies on the fold', () => {
    const n = split('row', leaf(chat('a'), 'A'), leaf(chat('b'), 'B'), 0.35, 'S'), area = { w: 800, h: 552 };
    const g = compute(onFold(n, area, { left: 8, top: 56 }, { dir: 'row', from: 408, to: 408 }), { x: 0, y: 0, ...area }).gutters[0]!.rect;
    expect(8 + g.x + g.w / 2).toBe(408);
    expect(onFold(n, area, { left: 8, top: 56 }, null)).toBe(n);
    expect(onFold(n, area, { left: 8, top: 56 }, { dir: 'col', from: 300, to: 300 })).toBe(n);
    expect(onFold(n, area, { left: 400, top: 56 }, { dir: 'row', from: 408, to: 408 })).toBe(n); // the panes are all on one side of it
  });
  it('on a phone there is one at a time, however large it is', () => { expect(at(two(), 704, 900, true)).toBe('one at a time'); expect(at(leaf(chat('a')), 390, 700, true)).toBe('390x700'); });
  it('shows nothing twice, and closes rather than empties', () => {
    const n = split('row', leaf(chat('a'), 'A'), split('col', leaf(chat('a'), 'B'), leaf({ type: 'term', host: 'h', sid: 'a' }, 'C'), 0.5, 'T'), 0.5, 'S');
    expect(leaves(unique(n)).map(l => l.id)).toEqual(['A', 'C']);
    expect(unique(two())).toEqual(two());
  });
  it('a row follows the finger to the mark and slowly after it', () => {
    expect(swiped(-30, 360)).toEqual({ x: 0, done: false });
    expect(swiped(87, 360)).toEqual({ x: 87, done: false });
    expect(swiped(88, 360)).toEqual({ x: 88, done: true });
    expect(swiped(188, 360)).toEqual({ x: 123, done: true });
    expect(swiped(85, 200)).toMatchObject({ done: true });
  });
});

describe('saved layouts', () => {
  it('round-trips', () => {
    const n = setContent(two(), 'A', { type: 'shell', host: 'h', id: 's1' });
    expect(parse(JSON.parse(JSON.stringify(n)))).toEqual(n);
  });
  it('drops what it does not understand', () => {
    expect(parse(null)).toBeNull();
    expect(parse({ kind: 'split', id: 'x', dir: 'row', a: { kind: 'leaf', id: 'A', content: { type: 'evil' } }, b: 5 })).toEqual({ kind: 'leaf', id: 'A', content: null });
    expect(findLeaf(parse({ kind: 'leaf', id: 'A', content: { type: 'chat', host: 'h' } })!, 'A')!.content).toBeNull();
    let deep: unknown = { kind: 'leaf', id: 'A', content: null };
    for (let i = 0; i < 20; i++) deep = { kind: 'split', id: `s${i}`, dir: 'row', ratio: 0.5, a: deep, b: deep };
    expect(() => parse(deep)).not.toThrow();
  });
});
