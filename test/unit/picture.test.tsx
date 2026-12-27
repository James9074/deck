import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MediaRef } from '../../shared/types.ts';

vi.mock('../../client/src/app/overlays.ts', () => ({ openLightbox: vi.fn() }));
const { openLightbox } = await import('../../client/src/app/overlays.ts');
const { Picture, PictureRow, pictureSize } = await import('../../client/src/chat/picture.tsx');

const pic = (id: string, w: number, h: number, o: Partial<MediaRef> = {}): MediaRef => ({ id, origin: 'file', name: `${id}.png`, path: `/x/${id}.png`, mime: 'image/png', bytes: 9000, w, h, ts: 1, source: { sid: 's' }, how: 'written', exists: true, ...o });
const row = (...list: MediaRef[]): { fr: number[]; max: number } => {
  const html = renderToStaticMarkup(<PictureRow list={list} items={list} />);
  return { fr: [...html.matchAll(/minmax\(0, ([\d.]+)fr\)/g)].map(m => Number(m[1])), max: Number(/max-width:(\d+)px/.exec(html)?.[1]) };
};
afterEach(() => { vi.mocked(openLightbox).mockClear(); });

describe('pictures side by side', () => {
  it('are as high as the tallest alone, and fill the row whatever their shape', () => {
    for (const [w, h, n, high] of [[390, 844, 2, 300], [390, 2000, 2, 300], [390, 2000, 3, 300], [32, 32, 3, 128], [320, 240, 2, 240], [1300, 700, 2, 300]] as const) {
      const r = row(...Array.from({ length: n }, (_, i) => pic(`p${i}`, w, h))), name = `${n} of ${w}x${h}`;
      expect(r.fr.reduce((a, b) => a + b, 0), name).toBeGreaterThan(1); // grid gives out only the share when it is less
      const each = (r.max - (n - 1) * 10) / n - 2; // without the border
      expect(Math.abs(each * h / w - high), name).toBeLessThan(w < h / 2 ? 3 : 1.5);
    }
  });
  it('small ones are enlarged by whole numbers only', () => {
    expect([pictureSize(32, 32, 726, 300), pictureSize(320, 240, 726, 300)].map(s => [s.w, s.h])).toEqual([[128, 128], [320, 240]]);
  });
});

describe('a press on a picture', () => {
  /** React elements are plain objects: the button's own handler, without a browser. */
  const press = (el: React.ReactElement): void => {
    let handler: (() => void) | undefined;
    const Probe = (): null => { const seen = (Picture as unknown as { type: (p: object) => React.ReactElement }).type(el.props as object); const b = (seen.props as { children: React.ReactElement[] }).children[0]!; handler = (b.props as { onClick: () => void }).onClick; return null; };
    renderToStaticMarkup(<Probe />);
    handler!();
  };
  it('opens the version that is shown, not the first one of the file', () => {
    const one = pic('icon', 64, 64, { ts: 10 }), other = pic('b', 64, 64, { ts: 20 }), two = { ...one, ts: 30 };
    press(<Picture media={two} items={[one, other, two]} />);
    press(<Picture media={one} items={[one, other, two]} />);
    press(<Picture media={two} />);
    press(<Picture media={pic('gone', 8, 8)} items={[one, two]} />);
    expect(vi.mocked(openLightbox).mock.calls.map(c => c[2])).toEqual([2, 0, 0, 0]);
  });
});
