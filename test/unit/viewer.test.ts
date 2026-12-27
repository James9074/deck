import { describe, expect, it } from 'vitest';
import type { AgentSummary, MediaRef } from '@shared/types.ts';
import { FIT, center, compareWith, extOf, fitScale, indexIn, isPixelArt, keyOf, layout, limits, maybePixelArt, neighbour, overflows, panBy, scaleOf, scopesOf, sharedBox, snap, unique, versionsOf, wheelFactor, whoText, windowOf, zoomBy, zoomTo, type Frame, type View } from '../../client/src/viewer/view.ts';
import { peekSpot } from '../../client/src/viewer/ImagePeek.tsx';
import { fullSrc, pathRef, thumbSrc } from '../../client/src/viewer/src.ts';
import { kindOf, crumbs, numberColumns, parseTable, separatorOf, splitLines, tokenLines } from '../../client/src/files/text.ts';

const frame = (o: Partial<Frame> = {}): Frame => ({ img: { w: 800, h: 400 }, stage: { w: 1000, h: 600 }, pixel: false, dpr: 1, ...o });
const free = (scale: number, cx = 0.5, cy = 0.5): View => ({ mode: 'free', scale, cx, cy });
/** The image point (0 to 1) drawn at a stage point. */
const under = (v: View, f: Frame, x: number, y: number) => { const p = layout(v, f); return { x: (x - p.left) / p.width, y: (y - p.top) / p.height }; };

describe('fitting', () => {
  it('fits both sides and centers', () => {
    const f = frame({ img: { w: 4000, h: 1000 } }), p = layout(FIT, f);
    expect(p.scale).toBe(0.25);
    expect([p.left, p.top, p.width, p.height]).toEqual([0, 175, 1000, 250]);
  });
  it('enlarges a small picture, but not endlessly', () => {
    expect(fitScale(frame({ img: { w: 500, h: 300 } }))).toBe(2);
    expect(fitScale(frame({ img: { w: 20, h: 20 } }))).toBe(3);
  });
  it('keeps the padding free', () => { const p = layout(FIT, frame({ img: { w: 2000, h: 100 }, pad: 20 })); expect(p.left).toBe(20); expect(p.width).toBe(960); });
  it('survives a stage or picture without a size', () => {
    for (const f of [frame({ stage: { w: 0, h: 0 } }), frame({ img: { w: 0, h: 0 } })]) { const p = layout(FIT, f); expect(Object.values(p).every(Number.isFinite)).toBe(true); }
  });
  it('places on whole device pixels', () => { const p = layout(free(1.37), frame({ img: { w: 333, h: 211 }, dpr: 2 })); expect(p.left * 2).toBe(Math.round(p.left * 2)); expect(p.top * 2).toBe(Math.round(p.top * 2)); });
});

describe('pixel art', () => {
  it('scales by whole numbers, whatever was asked', () => {
    const f = frame({ img: { w: 64, h: 64 }, pixel: true });
    expect(fitScale(f)).toBe(9); // 600 / 64 = 9.4
    for (const s of [1, 1.2, 1.49, 1.5, 2.6, 7.9]) expect(Number.isInteger(scaleOf(free(s), f))).toBe(true);
    expect(scaleOf(free(1.5), f)).toBe(2);
  });
  it('is whole device pixels on a fractional display', () => {
    const f = frame({ img: { w: 64, h: 64 }, pixel: true, dpr: 1.5 });
    for (const s of [1, 1.2, 2.2, 3.3]) { const d = scaleOf(free(s), f) * 1.5; expect(Math.abs(d - Math.round(d))).toBeLessThan(1e-9); }
    expect(snap(1.1, 2)).toBe(1);
  });
  it('may be drawn smaller than its size', () => { expect(fitScale(frame({ img: { w: 2000, h: 600 }, pixel: true }))).toBe(0.5); expect(scaleOf(free(0.4), frame({ img: { w: 2000, h: 600 }, pixel: true }))).toBe(0.5); });
  it('is told by its colors', () => {
    const px = (n: number, f: (i: number) => number[]) => Uint8ClampedArray.from(Array.from({ length: n }, (_, i) => f(i)).flat());
    expect(isPixelArt(px(1024, i => [(i % 8) * 30, 40, 90, 255]))).toBe(true);
    expect(isPixelArt(px(1024, i => [i % 256, (i * 7) % 256, (i * 13) % 256, 255]))).toBe(false);
    expect(isPixelArt(px(64, () => [1, 2, 3, 255]))).toBe(false); // one flat color says nothing
    expect(isPixelArt(px(64, i => [i, i, i, 0]))).toBe(false); // all of it clear
    expect(maybePixelArt('image/jpeg', { w: 32, h: 32 })).toBe(false);
    expect(maybePixelArt('image/png', { w: 2000, h: 32 })).toBe(false);
    expect(maybePixelArt('image/png', { w: 320, h: 240 })).toBe(true);
  });
});

describe('zoom and pan', () => {
  it('keeps the point under the pointer', () => {
    const f = frame({ img: { w: 3000, h: 2000 } });
    let v = zoomTo(FIT, 1, 700, 200, f);
    const a = under(v, f, 700, 200);
    v = zoomBy(v, 1.7, 700, 200, f);
    const b = under(v, f, 700, 200);
    expect(b.x).toBeCloseTo(a.x, 2);
    expect(b.y).toBeCloseTo(a.y, 2);
  });
  it('keeps aiming at it while the picture still fits', () => {
    const f = frame({ img: { w: 320, h: 240 } });
    const start = layout(FIT, f), px = start.left + start.width * 0.25, py = start.top + start.height * 0.75;
    let v: View = FIT;
    for (let i = 0; i < 12; i++) v = zoomBy(v, 1.25, px, py, f);
    const u = under(v, f, px, py);
    expect(u.x).toBeCloseTo(0.25, 2);
    expect(u.y).toBeCloseTo(0.75, 2);
  });
  it('aims again when the pointer moves', () => {
    const f = frame({ img: { w: 320, h: 240 } });
    let v = zoomBy(FIT, 1.4, 100, 100, f);
    const at = under(v, f, 800, 400);
    v = zoomBy(v, 6, 800, 400, f);
    expect(under(v, f, 800, 400).x).toBeCloseTo(at.x, 1);
  });
  it('never jumps between two steps', () => {
    const f = frame({ img: { w: 320, h: 240 } });
    let v = zoomTo(FIT, 1, 300, 100, f), last = layout(v, f);
    for (let i = 0; i < 80; i++) {
      v = zoomBy(v, 1.03, 300, 100, f);
      const p = layout(v, f);
      expect(Math.abs(p.left - last.left)).toBeLessThan(80);
      expect(Math.abs(p.top - last.top)).toBeLessThan(80);
      last = p;
    }
  });
  it('does not lose the picture', () => {
    const f = frame({ img: { w: 3000, h: 2000 } });
    let v = zoomTo(FIT, 1, 500, 300, f);
    for (let i = 0; i < 50; i++) v = panBy(v, 500, 500, f);
    expect(layout(v, f).left).toBe(0);
    expect(layout(v, f).top).toBe(0);
    for (let i = 0; i < 50; i++) v = panBy(v, -500, -500, f);
    expect(layout(v, f).left + 3000).toBe(1000);
  });
  it('centers an axis that fits', () => { const f = frame({ img: { w: 3000, h: 100 } }); expect(center(free(1, 0.2, 0.9), f).cy).toBe(0.5); expect(overflows(free(1), f)).toBe(true); expect(overflows(FIT, f)).toBe(false); });
  it('has limits', () => {
    const f = frame({ img: { w: 3000, h: 2000 } }), { min, max } = limits(f);
    let v: View = FIT;
    for (let i = 0; i < 200; i++) v = zoomBy(v, 2, 1, 1, f);
    expect(scaleOf(v, f)).toBe(max);
    for (let i = 0; i < 200; i++) v = zoomBy(v, 0.5, 1, 1, f);
    expect(scaleOf(v, f)).toBe(min);
    expect(min).toBe(fitScale(f));
  });
  it('turns wheel travel into a gentle factor', () => {
    expect(wheelFactor(-100, 0, false)).toBeGreaterThan(1.15);
    expect(wheelFactor(100, 0, false)).toBeCloseTo(1 / wheelFactor(-100, 0, false), 6);
    expect(wheelFactor(-100000, 0, false)).toBeLessThan(2);
    expect(wheelFactor(-3, 1, false)).toBeGreaterThan(1);
    expect(wheelFactor(-4, 0, true)).toBeGreaterThan(wheelFactor(-4, 0, false));
  });
});

describe('comparing', () => {
  it('gives two pictures one box, the same width', () => {
    const { box, other } = sharedBox({ w: 320, h: 240 }, { w: 640, h: 960 });
    expect(other).toEqual({ w: 320, h: 480 });
    expect(box).toEqual({ w: 320, h: 480 });
    expect(sharedBox({ w: 320, h: 240 }, { w: 0, h: 0 }).box).toEqual({ w: 320, h: 240 });
  });
});

/* ---------------------------------------------------------------- lists */

let n = 0;
const ref = (o: Partial<MediaRef> = {}): MediaRef => ({ id: `m${++n}`, origin: 'file', name: 'a.png', mime: 'image/png', ts: 1000 + n, source: { sid: 's' }, how: 'written', ...o });
const agent = (id: string, workflowId?: string): AgentSummary => ({ id, sid: 's', kind: workflowId ? 'workflow' : 'subagent', label: id, depth: 1, status: 'done', toolCalls: 0, line: '', made: { images: 0, files: 0 }, workflowId });

describe('versions', () => {
  const v = [1, 2, 3].map(k => ref({ id: `v${k}`, path: '/p/map.png', ts: 100 * k, version: { n: k, of: 3 } }));
  it('are the same path, oldest first', () => expect(versionsOf(v[1]!, [v[2]!, ref({ path: '/p/other.png' }), v[0]!, v[1]!]).map(m => m.id)).toEqual(['v1', 'v2', 'v3']));
  it('tell one file id apart by time', () => {
    const a = ref({ id: 'f', path: '/p/x.png', ts: 1 }), b = ref({ id: 'f', path: '/p/x.png', ts: 2 });
    expect(keyOf(a)).not.toBe(keyOf(b));
    expect(versionsOf(a, [b, a]).map(m => m.ts)).toEqual([1, 2]);
  });
  it('include an image the list does not have', () => expect(versionsOf(v[0]!, [v[2]!]).length).toBe(2));
  it('are just the image when it has no path', () => expect(versionsOf(ref(), v)).toHaveLength(1));
  it('are found in a strip by path when the exact one is not there', () => { expect(indexIn([ref(), v[2]!], v[0]!)).toBe(1); expect(indexIn([ref()], ref())).toBe(-1); });
  it('are what compare opens with, else a neighbour', () => {
    expect(compareWith(v[2]!, v, v)?.id).toBe('v2');
    const a = ref(), b = ref(), c = ref();
    expect(compareWith(b, [b], [a, b, c])?.id).toBe(a.id);
    expect(compareWith(a, [a], [a, b])?.id).toBe(b.id);
    expect(compareWith(v[0]!, v, [v[0]!])?.id).toBe('v2');
    expect(compareWith(a, [a], [a])).toBeUndefined();
  });
});

describe('scopes', () => {
  const list = [ref(), ref({ source: { sid: 's', agentId: 'a' } }), ref({ source: { sid: 's', agentId: 'b' } }), ref({ source: { sid: 's', agentId: 'a' } }), ref({ source: { sid: 's', agentId: 'z' } }), ref({ mime: 'text/plain' })];
  const team = [agent('a', 'wf'), agent('b', 'wf'), agent('z')];
  it('widen from the agent to the workflow to the session', () => expect(scopesOf(list[1]!, list, team).map(s => [s.label, s.items.length])).toEqual([['Agent', 2], ['Workflow', 3], ['Session', 5]]));
  it('leave out what adds nothing', () => {
    expect(scopesOf(list[0]!, list, team).map(s => s.label)).toEqual(['Session']);
    expect(scopesOf(list[1]!, list.filter(m => m.source.agentId === 'a'), team).map(s => s.label)).toEqual(['Agent']);
    expect(scopesOf(list[4]!, list, team).map(s => s.label)).toEqual(['Agent', 'Session']);
  });
  it('are what paging goes on to, past the end of a smaller list', () => {
    const scopes = scopesOf(list[1]!, list, team), step = (m: MediaRef, strip: MediaRef[], n: 1 | -1) => { const x = neighbour(m, strip, scopes, n); return x && [list.indexOf(x.media), x.scope]; };
    expect([step(list[1]!, [list[1]!, list[3]!], 1), step(list[3]!, [list[1]!, list[3]!], -1)]).toEqual([[3, undefined], [1, undefined]]); // in the list
    expect([step(list[1]!, [list[1]!], 1), step(list[1]!, [list[1]!], -1)]).toEqual([[3, 'agent'], [0, 'session']]); // one that was opened alone: the next of its agent, and before its first, the session's
    expect(step(list[3]!, [list[1]!, list[3]!], 1)).toEqual([4, 'session']);
    expect([step(list[4]!, scopes.at(-1)!.items, 1), step(list[0]!, scopes.at(-1)!.items, -1)]).toEqual([undefined, undefined]);
    expect(neighbour(list[0]!, [list[0]!], [], 1)).toBeUndefined();
  });
  it('count each image once', () => expect(unique([list[0]!, list[0]!, list[1]!])).toHaveLength(2));
});

describe('strip window', () => {
  it('covers what is seen and little more', () => {
    const w = windowOf(76 * 100, 800, 76, 300);
    expect(w.from).toBeLessThanOrEqual(100);
    expect(w.to).toBeGreaterThanOrEqual(111);
    expect(w.to - w.from).toBeLessThan(30);
  });
  it('stays inside the list', () => { expect(windowOf(0, 800, 76, 3)).toEqual({ from: 0, to: 3 }); expect(windowOf(99999, 800, 76, 3)).toEqual({ from: 2, to: 3 }); expect(windowOf(0, 0, 76, 0)).toEqual({ from: 0, to: 0 }); });
});

describe('words', () => {
  it('say how an image came to be', () => {
    expect(whoText(ref({ how: 'written' }), 'tiles')).toBe('Written by tiles');
    expect(whoText(ref({ how: 'read' }), 'tiles')).toBe('Read by tiles');
    expect(whoText(ref({ how: 'pasted' }), 'tiles')).toBe('Sent by you');
    expect(whoText(ref({ how: 'seen' }), 'tiles')).toBe('Seen on disk');
  });
  it('name the kind on a pending tile', () => { expect(extOf({ name: 'a.PNG', mime: 'image/png' })).toBe('PNG'); expect(extOf({ name: 'Image 3', mime: 'image/svg+xml' })).toBe('SVG'); });
});

describe('addresses', () => {
  it('go by id, or by path for a file that has none', () => {
    expect(fullSrc('mac', ref({ id: 'b/1', origin: 'block' }))).toBe('/api/h/mac/media/b%2F1');
    const p = pathRef('mac', '/a b/c.png', { mime: 'image/png', mtime: 5.4 });
    expect(fullSrc('mac', p)).toBe('/api/h/mac/fs/raw?path=%2Fa%20b%2Fc.png&v=5');
    expect(thumbSrc('mac', p, 96)).toBe('/api/h/mac/fs/thumb?path=%2Fa%20b%2Fc.png&w=96&v=5');
  });
  it('change with the file, so an old copy is not shown for a new version', () => expect(fullSrc('mac', ref({ id: 'f', ts: 7 }))).not.toBe(fullSrc('mac', ref({ id: 'f', ts: 8 }))));
});

describe('peek', () => {
  const win = { w: 1440, h: 900 };
  const inside = (s: { left: number; top: number; w: number; h: number }, w = win) => s.left >= 0 && s.top >= 0 && s.left + s.w <= w.w && s.top + s.h <= w.h;
  it('goes beside the thumbnail and stays in the window', () => {
    for (const [l, t] of [[10, 10], [1400, 10], [10, 860], [1400, 860], [700, 450]] as const) expect(inside(peekSpot({ left: l, top: t, right: l + 28, bottom: t + 28 }, { w: 1600, h: 900 }, win))).toBe(true);
  });
  it('fits a small window', () => expect(inside(peekSpot({ left: 100, top: 100, right: 128, bottom: 128 }, { w: 4000, h: 300 }, { w: 390, h: 500 }), { w: 390, h: 500 })).toBe(true));
  it('enlarges a sprite by whole numbers', () => { const s = peekSpot({ left: 100, top: 400, right: 128, bottom: 428 }, { w: 32, h: 32 }, win); expect(s.w % 32).toBe(0); });
});

/* ---------------------------------------------------------------- files */

describe('a file', () => {
  const file = (o: object) => kindOf({ kind: 'text', path: '/a/b.ts', text: 'x', mime: 'text/plain', bytes: 1, ...o });
  it('is shown by what it is', () => {
    expect(file({})).toBe('code');
    expect(file({ path: '/a/README.md' })).toBe('markdown');
    expect(file({ path: '/a/data.CSV' })).toBe('table');
    expect(file({ kind: 'image', text: undefined })).toBe('image');
    expect(file({ kind: 'binary', text: undefined })).toBe('info');
    expect(file({ kind: 'too-large', text: undefined })).toBe('info');
    expect(file({ kind: 'too-large' })).toBe('code');
    expect(file({ text: '', bytes: 0 })).toBe('empty');
  });
  it('splits lines however they end', () => { expect(splitLines('a\r\nb\rc\nd\n')).toEqual(['a', 'b', 'c', 'd']); expect(splitLines('')).toEqual(['']); expect(splitLines('a\n\n')).toEqual(['a', '']); });
  it('has steps from home', () => {
    expect(crumbs('/home/me/dev/x', '/home/me').map(c => [c.name, c.path])).toEqual([['~', '/home/me'], ['dev', '/home/me/dev'], ['x', '/home/me/dev/x']]);
    expect(crumbs('/etc/ssl', '/home/me').map(c => c.path)).toEqual(['/', '/etc', '/etc/ssl']);
    expect(crumbs('/home/me2', '/home/me')[0]!.name).toBe('/');
  });
});

describe('code colors', () => {
  it('become lines of tokens and keep every character', () => {
    const text = 'const a = "<b>&";\n// x', html = '<span class="hljs-keyword">const</span> a = <span class="hljs-string">&quot;&lt;b&gt;&amp;&quot;</span>;\n<span class="hljs-comment">// x</span>';
    const l = tokenLines(html, text)!;
    expect(l.map(x => x.map(t => t.t).join('')).join('\n')).toBe(text);
    expect(l[0]![0]).toEqual({ c: 'hljs-keyword', t: 'const' });
  });
  it('carry a span over lines', () => { const l = tokenLines('<span class="hljs-comment">/* a\nb */</span>', '/* a\nb */')!; expect(l[1]).toEqual([{ c: 'hljs-comment', t: 'b */' }]); });
  it('refuse anything that is not a highlighter span', () => {
    expect(tokenLines('<img src=x onerror=alert(1)>', 'x')).toBeNull();
    expect(tokenLines('a</span>', 'a')).toBeNull();
    expect(tokenLines('<span class="hljs-string">a', 'a')).toBeNull();
    expect(tokenLines('ab', 'abc')).toBeNull();
    expect(tokenLines('<span class="evil hljs-string">a</span>', 'a')).toEqual([[{ c: 'hljs-string', t: 'a' }]]);
  });
});

describe('tables', () => {
  it('read quotes, commas in them, and line breaks', () => {
    const t = parseTable('name,note\n"Smith, J","said ""hi""\nthen left"\nb,c\n', ',');
    expect(t.rows).toEqual([['name', 'note'], ['Smith, J', 'said "hi"\nthen left'], ['b', 'c']]);
    expect(t.cols).toBe(2);
  });
  it('find the separator', () => { expect(separatorOf('a;b;c\n1;2;3')).toBe(';'); expect(separatorOf('a\tb\n1\t2')).toBe('\t'); expect(separatorOf('a,b\n1,2')).toBe(','); expect(separatorOf('x', '/a.tsv')).toBe('\t'); expect(separatorOf('')).toBe(','); });
  it('know number columns', () => expect(numberColumns(parseTable('n,v,p\na,1,50%\nb,-2.5,7%\nc,,\n', ','))).toEqual([false, true, true]));
  it('stop at a limit and say so', () => { const t = parseTable(Array.from({ length: 50 }, (_, i) => `${i},x`).join('\n'), ',', 10); expect(t.cut).toBe(true); expect(t.rows).toHaveLength(11); });
  it('cope with ragged rows and a byte order mark', () => { const t = parseTable('﻿a,b\n1\n1,2,3', ','); expect(t.rows[0]![0]).toBe('a'); expect(t.cols).toBe(3); });
});
