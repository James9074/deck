// The color variants. `node scripts/tones.mjs` writes client/src/styles/tones.css and a manifest for each (Android keeps its color for the bar
// below an installed app). A variant keeps the lightness of every step of the design, which is what makes it readable, and changes its hue, how
// much color the grays have, and the accent. What means something (needs you, working, failed, diffs) is the same in all of them.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = p => fileURLToPath(new URL(`../client/${p}`, import.meta.url));

/* ---------------------------------------------------------------- colors */

const lin = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), gam = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
export function toOklch(hex) {
  const [r, g, b] = rgb(hex).map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(A, B), (Math.atan2(B, A) * 180) / Math.PI];
}
export function fromOklch(L, C, H) {
  for (let c = C; ; c *= 0.94) { // less color until the screen can show it
    const a = c * Math.cos((H * Math.PI) / 180), b = c * Math.sin((H * Math.PI) / 180);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const out = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(gam);
    if (c < 0.0005 || out.every(x => x > -0.002 && x < 1.002)) return `#${out.map(x => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0')).join('')}`;
  }
}
const lum = hex => { const [r, g, b] = rgb(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/* -------------------------------------------------------------- the design */

export function tokensOf(css, selector) {
  const i = css.indexOf(`${selector} {`), body = css.slice(i, css.indexOf('\n}', i)), out = {};
  for (const m of body.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})(?=[;\s])/g)) out[m[1]] = m[2];
  return out;
}
const NEUTRAL = ['bg', 'panel', 'pane', 'raise', 'ink', 'soft', 'mute', 'line', 'hair', 'code'];
/** Always dark, whatever the rest is: terminals and the image viewer. */
const ALWAYS = ['term-bg', 'term-ink', 'term-raise', 'term-line', 'term-mute', 'view-bar', 'view-raise', 'view-ink', 'view-soft', 'view-mute'];

/** hue and grey: of the grays. accent: lightness, color, hue. tint: how much color the tinted surfaces have. dark.step: how far the dark surfaces go down. */
export const TONES = {
  graphite: { light: { hue: 262, grey: 0.4, accent: [0.43, 0.05, 258], tint: 0.55 }, dark: { hue: 262, grey: 0.35, accent: [0.82, 0.04, 258], tint: 0.45 } },
  harbor: { light: { hue: 264, grey: 1.25, accent: [0.45, 0.15, 272], tint: 1.1 }, dark: { hue: 266, grey: 1.35, accent: [0.79, 0.105, 276], tint: 1.15 } },
  sand: { light: { hue: 78, grey: 1.35, accent: [0.42, 0.075, 52], tint: 1.15 }, dark: { hue: 68, grey: 0.75, accent: [0.83, 0.075, 74], tint: 0.8 } },
  midnight: { light: { hue: 262, grey: 0.12, accent: [0.37, 0.03, 262], tint: 0.25, lift: true }, dark: { hue: 268, grey: 0.3, accent: [0.82, 0.075, 284], tint: 0.8, step: true } },
};
export const NAMES = { light: { graphite: 'Graphite', harbor: 'Harbor', sand: 'Sand', midnight: 'Paper', spruce: 'Spruce' }, dark: { graphite: 'Graphite', harbor: 'Harbor', sand: 'Umber', midnight: 'Black', spruce: 'Spruce' } };

const STEP = { bg: 0, panel: 0.125, pane: 0.15, raise: 0.2, code: 0.115, hair: 0.215, line: 0.265 }; // for a screen that is off where it is black
const LIFT = { bg: 0.955, panel: 0.975, pane: 1, raise: 1, code: 0.97, hair: 0.93, line: 0.885 };

export function toneTokens(id, mode, base) {
  const t = TONES[id][mode], out = {}, [aL, aC, aH] = t.accent;
  for (const k of NEUTRAL) {
    const [L, C] = toOklch(base[k]), l = t.step && k in STEP ? STEP[k] : t.lift && k in LIFT ? LIFT[k] : L;
    out[k] = l >= 1 ? '#ffffff' : l <= 0 ? '#000000' : fromOklch(l, Math.max(C, k === 'ink' ? 0.008 : 0.006) * t.grey, t.hue);
  }
  for (const k of ['tint', 'press']) { const [L, C] = toOklch(base[k]); out[k] = fromOklch(t.step ? L - 0.075 : L, C * t.tint, aH); }
  const under = ['bg', 'panel', 'pane', 'raise', 'code', 'tint', 'press'].map(k => out[k]);
  let L = aL; // as far from what it stands on as text has to be
  for (let i = 0; i < 60 && under.some(u => contrast(fromOklch(L, aC, aH), u) < 4.7); i++) L += mode === 'dark' ? 0.005 : -0.005;
  out.accent = fromOklch(L, aC, aH);
  out['on-accent'] = mode === 'dark' ? fromOklch(0.2, Math.min(0.04, aC * 0.4), aH) : '#ffffff';
  return out;
}
export function alwaysDark(id, base, dark) {
  const t = TONES[id].dark, out = {};
  for (const k of ALWAYS) { const [L, C] = toOklch(base[k]); out[k] = t.step && (k === 'term-bg' || k === 'view-bar') ? '#000000' : fromOklch(L, Math.max(C, 0.006) * t.grey, t.hue); }
  out['dark-accent'] = dark.accent;
  return out;
}

export const base = () => { const css = readFileSync(at('src/styles/tokens.css'), 'utf8'); return { light: tokensOf(css, ':root'), dark: tokensOf(css, ":root[data-theme='dark']") }; };
export function all() {
  const b = base(), out = { spruce: { light: b.light, dark: { ...b.light, ...b.dark }, always: b.light } };
  for (const id of Object.keys(TONES)) { const light = toneTokens(id, 'light', b.light), dark = toneTokens(id, 'dark', b.dark); out[id] = { light, dark, always: alwaysDark(id, b.light, dark) }; }
  return out;
}
const decl = o => Object.entries(o).map(([k, v]) => `--${k}: ${v};`).join(' ');
export function css() {
  const a = all(), lines = ['/* Written by scripts/tones.mjs: change that. Spruce is what tokens.css says. */'];
  for (const id of Object.keys(TONES)) lines.push(`:root[data-tone='${id}'] { ${decl({ ...a[id].light, ...a[id].always })} --view-bg: ${a[id].always['view-bar']}f2; }`, `:root[data-tone='${id}'][data-theme='dark'] { ${decl(a[id].dark)} }`);
  return `${lines.join('\n')}\n`;
}
/** Small pictures of each for Settings: ground, page, accent, words. */
export function samples() {
  const a = all();
  return `// Written by scripts/tones.mjs: change that.\nexport type Tone = ${['graphite', 'harbor', 'sand', 'midnight', 'spruce'].map(x => `'${x}'`).join(' | ')};\nexport interface Sample { tone: Tone; name: string; bg: string; pane: string; tint: string; ink: string; accent: string }\nexport const SAMPLES: Record<'light' | 'dark', readonly Sample[]> = {\n${['light', 'dark'].map(m => `  ${m}: [\n${['graphite', 'harbor', 'sand', 'midnight', 'spruce'].map(id => { const t = a[id][m]; return `    { tone: '${id}', name: '${NAMES[m][id]}', bg: '${t.bg}', pane: '${t.pane}', tint: '${t.tint}', ink: '${t.ink}', accent: '${t.accent}' },`; }).join('\n')}\n  ],`).join('\n')}\n};\n`;
}
export const manifestName = (id, mode) => (id === 'spruce' ? (mode === 'dark' ? 'manifest-dark' : 'manifest') : `manifest-${id}${mode === 'dark' ? '-dark' : ''}`);
export function manifests() {
  const text = readFileSync(at('public/manifest-dark.webmanifest'), 'utf8'), a = all(), out = {};
  for (const id of Object.keys(TONES)) for (const mode of ['light', 'dark']) out[`${manifestName(id, mode)}.webmanifest`] = text.replaceAll(a.spruce.dark.bg, a[id][mode].bg);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(at('src/styles/tones.css'), css());
  writeFileSync(at('src/lib/tones.ts'), samples());
  for (const [name, text] of Object.entries(manifests())) writeFileSync(at(`public/${name}`), text);
}
