import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PREFS, parsePrefs } from '../../client/src/lib/prefs.ts';
import { manifestOf } from '../../client/src/lib/theme.ts';
import { SAMPLES } from '../../client/src/lib/tones.ts';
// @ts-expect-error a script of its own
import { all, contrast, css, fromOklch, manifests, samples, toOklch } from '../../scripts/tones.mjs';

const read = (p: string): string => readFileSync(fileURLToPath(new URL(`../../client/${p}`, import.meta.url)), 'utf8');
const TONES = all() as Record<string, Record<'light' | 'dark' | 'always', Record<string, string>>>;

describe('the color variants', () => {
  it('are what the script writes', () => {
    expect(read('src/styles/tones.css')).toBe(css());
    expect(read('src/lib/tones.ts')).toBe(samples());
    for (const [name, text] of Object.entries(manifests() as Record<string, string>)) expect(read(`public/${name}`), name).toBe(text);
  });
  it('are read after the tokens they change', () => {
    const main = read('src/main.tsx');
    expect(main.indexOf('styles/tokens.css')).toBeGreaterThanOrEqual(0); expect(main.indexOf('styles/tones.css')).toBeGreaterThan(main.indexOf('styles/tokens.css'));
  });
  it('can each be chosen, for the light and the dark look', () => {
    for (const m of ['light', 'dark'] as const) {
      expect(SAMPLES[m].map(s => s.tone).sort()).toEqual(Object.keys(TONES).sort()); expect(new Set(SAMPLES[m].map(s => s.name)).size).toBe(SAMPLES[m].length);
      for (const s of SAMPLES[m]) { expect(parsePrefs({ [m]: s.tone })[m]).toBe(s.tone); expect(read(`public${manifestOf(m, s.tone)}`)).toContain(`"background_color": "${s.bg}"`); }
      expect(parsePrefs({ [m]: 'pink' })[m]).toBe(PREFS[m]);
    }
  });
  it('turn colors there and back', () => { for (const c of ['#0f6457', '#63c6b2', '#ffffff', '#101716', '#f0b95a']) expect(contrast(c, fromOklch(...(toOklch(c) as [number, number, number])))).toBeLessThan(1.03); });
});

describe.each(Object.keys(TONES))('%s can be read', id => {
  it.each(['light', 'dark'] as const)('%s', mode => {
    const t = { ...TONES.spruce![mode], ...TONES[id]![mode] } as Record<string, string>, low: string[] = [];
    const need = (fg: string, bg: string, min: number): void => { const c = contrast(t[fg], t[bg]); if (c < min) low.push(`${fg} on ${bg}: ${c.toFixed(2)}`); };
    for (const bg of ['bg', 'panel', 'pane', 'raise', 'code']) { need('ink', bg, 11); need('soft', bg, 6); need('mute', bg, 4.5); need('accent', bg, 4.5); for (const c of ['need', 'work', 'ok', 'bad', 'shell']) need(c, bg, 4.2); }
    for (const bg of ['tint', 'press']) { need('ink', bg, 9); need('soft', bg, 4.5); need('accent', bg, 4.5); }
    need('on-accent', 'accent', 4.5); need('need', 'need-bg', 4.5); need('bad', 'bad-bg', 4.5); need('add', 'add-bg', 4.5); need('del', 'del-bg', 4.5);
    expect(low).toEqual([]);
    expect(contrast(t.line, t.pane)).toBeGreaterThan(1.2); // an edge that can be seen
    if (!(id === 'midnight' && mode === 'light')) expect(contrast(t.tint, t.pane)).toBeGreaterThan(1.07); // your own messages stand out
  });
  it('terminals and the viewer, which are always dark', () => {
    const a = TONES[id]!.always;
    expect(contrast(a['term-ink'], a['term-bg'])).toBeGreaterThan(12); expect(contrast(a['view-ink'], a['view-bar'])).toBeGreaterThan(12); expect(contrast(a['view-mute'], a['view-raise'])).toBeGreaterThan(4.5); expect(contrast(a['term-ink'], a['term-raise'])).toBeGreaterThan(7);
    expect(contrast(TONES[id]!.dark.accent, a['term-bg'])).toBeGreaterThan(4.5);
  });
});
