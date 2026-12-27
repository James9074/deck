import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listWidth, sideMode } from '../../client/src/app/side.ts';
import * as L from '../../client/src/lib/layout.ts';
import { roomIn, useDeck } from '../../client/src/lib/store.ts';
import { installTouch, touchFirst } from '../../client/src/lib/touch.ts';
import { bottomMemory, foldOf, keptBottom, keyboard, keyboardLeft, seen } from '../../client/src/lib/viewport.ts';

const chat = (sid: string): L.Content => ({ type: 'chat', host: 'h', sid });
const one = L.leaf(chat('a'), 'A'), two = L.split('row', L.leaf(chat('a'), 'A'), L.leaf(chat('b'), 'B'), 0.5, 'S');

describe('what there is to draw on', () => {
  const vv = (height: number, offsetTop = 0, scale = 1) => ({ height, offsetTop, scale }), touch = { typing: true, coarse: true, u: 1 };
  it('a keyboard over the page is as tall as what it covers; one that makes the page smaller covers nothing', () => {
    expect(seen(657, vv(390), touch)).toEqual({ kb: 267, short: true });
    expect(seen(390, vv(390), touch)).toEqual({ kb: 0, short: true });
    expect(seen(657, vv(657), touch)).toEqual({ kb: 0, short: false });
  });
  it('is not mistaken for a browser bar, a pinch, or a keyboard that nobody types on', () => {
    expect(seen(657, vv(601), touch).kb).toBe(0);
    expect(seen(657, vv(300, 100, 2), touch).kb).toBe(0);
    expect(seen(657, vv(390), { ...touch, typing: false }).kb).toBe(0);
  });
  it('little height is little only for fingers', () => {
    expect(seen(400, null, { typing: false, coarse: false, u: 1 }).short).toBe(false);
    expect(seen(500, null, { typing: false, coarse: true, u: 1.2 }).short).toBe(true);
  });
  it('a fold is where two segments meet', () => {
    const s = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
    expect(foldOf([s(0, 0, 408, 616), s(408, 0, 816, 616)])).toEqual({ dir: 'row', from: 408, to: 408 });
    expect(foldOf([s(420, 0, 816, 616), s(0, 0, 396, 616)])).toEqual({ dir: 'row', from: 396, to: 420 });
    expect(foldOf([s(0, 0, 616, 408), s(0, 408, 616, 816)])).toEqual({ dir: 'col', from: 408, to: 408 });
    for (const x of [null, undefined, [], [s(0, 0, 816, 616)]]) expect(foldOf(x)).toBeNull();
  });
});

describe('the list beside the panes', () => {
  beforeEach(() => L.setScale(1, true));
  afterEach(() => L.setScale(1));
  it('stays while everything open fits next to it, and slides over them when that is what it takes', () => {
    for (const [w, h] of [[816, 552], [884, 600], [933, 640]] as const) {
      expect(sideMode(one, { w, h }, 288, true, true)).toBe('beside');
      expect(sideMode(two, { w, h }, 288, true, true)).toBe('over');
    }
    expect(sideMode(two, { w: 1000, h: 686 }, 288, true, true)).toBe('beside');
    expect(sideMode(two, { w: 1440, h: 836 }, 288, true)).toBe('beside');
  });
  it('a tablet held upright stacks them next to it', () => expect(sideMode(two, { w: 768, h: 960 }, 284, true, true)).toBe('beside'));
  it('is not put away for nothing', () => expect(sideMode(L.split('row', one, two), { w: 816, h: 552 }, 288, true, true)).toBe('beside'));
  it('put away by hand, it slides over', () => expect(sideMode(one, { w: 1440, h: 836 }, 288, false)).toBe('over'));
  it('the keyboard changes nothing about it', () => { for (const h of [552, 338, 250]) expect(sideMode(two, { w: 816, h }, 288, true, true)).toBe('over'); });
  it('half folded it has the half left of the fold', () => {
    expect(listWidth(816, 288, 1, true, { dir: 'row', from: 408, to: 408 })).toBe(408);
    expect(listWidth(816, 288, 1, true, { dir: 'col', from: 300, to: 300 })).toBe(288);
    expect([listWidth(816, 480, 1, true, null), listWidth(768, 288, 1, true, null), listWidth(1000, 288, 1, false, null), listWidth(1440, 288, 1, false, null)]).toEqual([300, 288, 260, 288]);
  });
  it('gives its width to a pane that would not fit otherwise', () => {
    useDeck.setState({ tab: 'all', layouts: { all: one }, focusBy: { all: 'A' }, area: { w: 514, h: 552 }, spare: 0 });
    expect(roomIn(useDeck.getState(), 'row')).toBeUndefined();
    useDeck.setState({ spare: 286 });
    expect(roomIn(useDeck.getState(), 'row')).toEqual({ leafId: 'A', edge: 'right' });
    useDeck.getState().open(chat('b'), 'beside');
    expect(L.leaves(useDeck.getState().layout()).map(l => (l.content as { sid: string }).sid)).toEqual(['a', 'b']);
  });
});

describe('a finger or a mouse', () => {
  let on: Record<string, (e: unknown) => void>, coarse: boolean;
  const root = { dataset: {} as Record<string, string> }, use = (pointerType: string) => on.pointerdown!({ pointerType });
  beforeEach(() => {
    on = {}; coarse = true; root.dataset = {};
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)' ? coarse : q === '(hover: hover) and (pointer: fine)' ? !coarse : true /* some phones say they hover, and have a fine pointer too */ }));
    vi.stubGlobal('addEventListener', (t: string, f: (e: unknown) => void) => { on[t] = f; });
    vi.stubGlobal('removeEventListener', () => {});
  });
  afterEach(() => vi.unstubAllGlobals());
  it('a phone that claims a mouse is still typed on with fingers, until a mouse is used', () => {
    const off = installTouch(root as unknown as HTMLElement);
    expect(touchFirst()).toBe(true); expect('mouse' in root.dataset).toBe(false);
    use('mouse'); expect(touchFirst()).toBe(false); expect('mouse' in root.dataset).toBe(true);
    use('touch'); expect(touchFirst()).toBe(true); expect('mouse' in root.dataset).toBe(false);
    off();
  });
  it('a computer with a touch screen keeps its keyboard', () => {
    coarse = false;
    const off = installTouch(root as unknown as HTMLElement);
    expect('mouse' in root.dataset).toBe(true); use('touch'); expect(touchFirst()).toBe(false); expect('mouse' in root.dataset).toBe(false);
    off();
  });
});

describe('the keyboard that was put away', () => {
  const run = (...sizes: [number, number][]): boolean[] => { const k = keyboard(); return sizes.map(([w, h]) => keyboardLeft(k, w, h)); };
  it('is noticed once, when the page has its whole height again', () => {
    expect(run([475, 750], [475, 430], [475, 750], [475, 750])).toEqual([false, false, true, false]);
    expect(run([475, 750], [475, 430], [475, 520], [475, 640], [475, 750])).toEqual([false, false, false, false, true]); // it slides
    expect(run([475, 430], [475, 750])).toEqual([false, true]); // it was up from the start
  });
  it('is not mistaken for a keyboard of another height, one that listens in a low bar, or a fold', () => {
    expect(run([475, 750], [475, 430], [475, 540], [475, 700], [475, 430])).toEqual([false, false, false, false, false]);
    expect(run([475, 750], [933, 518], [475, 750])).toEqual([false, false, false]);
    expect(run([475, 750], [475, 694], [475, 750])).toEqual([false, false, false]); // the browser's own bar
  });
});

describe('the navigation bar, when Chrome forgets it', () => {
  it('keeps what was seen at the same size with no keyboard up, and nothing else', () => {
    const m = bottomMemory(), at = (w: number, h: number, inset: number) => keptBottom(m, { w, h, inset });
    expect(at(475, 750, 48)).toBe(0); // as it should be: Chrome says it
    expect(at(475, 430, 0)).toBe(0); // the keyboard is up and covers the bar
    expect(at(475, 750, 0)).toBe(48); // the keyboard went, and Chrome says 0
    expect(at(475, 750, 48)).toBe(0); // it says it again
    expect([at(933, 518, 0), at(475, 700, 0)]).toEqual([0, 0]); // a size never seen with a bar
    expect(at(933, 518, 24)).toBe(0); expect(at(933, 300, 0)).toBe(0); expect(at(933, 518, 0)).toBe(24); // open, with a keyboard in between
    expect(keptBottom(bottomMemory(), { w: 390, h: 844, inset: 0 })).toBe(0); // a desktop, or a phone without the bar
  });
});
