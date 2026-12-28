// Draws the app's icons: the deck chair, from a printer's catalogue of 1885 (THIRD_PARTY.md). Three layers: chair-wood.png and chair-lines.png are
// what the block printed, chair-cloth.png is what is colored behind them. What this makes is in public/icons, so a build needs no image library; after a change here:   node client/icons/render.mjs
// test/unit/pwa.test.ts looks whether they still show this.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PAPER = '#f1e6cf', INK = '#17130f', RED = '#d6432a', DEEP = '#0f6457', TINT = '#e1eeea', FULL = 1024;
const layer = name => `data:image/png;base64,${readFileSync(new URL(`./chair-${name}.png`, import.meta.url)).toString('base64')}`;
const wood = layer('wood'), lines = layer('lines'), cloth = layer('cloth');
const svg = body => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`;
/** One layer in one color: the files hold only the shape. */
const part = (id, src, color, opacity = 1) => `<filter id="${id}" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB"><feFlood flood-color="${color}" flood-opacity="${opacity}"/><feComposite in2="SourceAlpha" operator="in"/></filter><image href="${src}" width="32" height="32" filter="url(#${id})"/>`;
/** Small, the engraver's lines only make the cloth brown, so they fade: `line` says how much of them stays. */
const chair = line => part('c', cloth, RED) + part('l', lines, INK, line) + part('w', wood, INK);
/** Smaller, with the point x y of the drawing in the middle. */
const at = (scale, body, x = 16, y = 16) => `<g transform="translate(16 16) scale(${scale}) translate(${-x} ${-y})">${body}</g>`;
const sign = (bg, line, d) => svg(`<rect width="32" height="32" rx="16" fill="${bg}"/><path d="${d}" transform="translate(8 8)" fill="none" stroke="${line}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`);

const sheet = r => `<rect width="32" height="32" rx="${r}" fill="${PAPER}"/>`;
const any = line => svg(sheet(7) + at(0.84, chair(line))), tab = svg(sheet(5) + at(0.94, chair(0.15)));
/** Inside the circle every mask leaves, 80% of the side. The smallest circle around the chair has its middle here. */
const round = body => at(0.72, body, 14.7, 15.66);
const full = line => svg(sheet(0) + round(chair(line)));
/** The shape alone: whoever shows it gives it a color. */
const mono = svg(round(part('c', cloth, '#ffffff', 0.5) + part('w', wood, '#ffffff')));
/** File name, side, drawing. */
export const ICONS = [
  ['tab-16', 16, tab], ['tab-32', 32, tab], ['tab-48', 48, tab],
  ['any-192', 192, any(0.45)], ['any-512', 512, any(0.6)], ['maskable-192', 192, full(0.45)], ['maskable-512', 512, full(0.6)], ['mono-192', 192, mono], ['mono-512', 512, mono], ['apple-touch', 180, full(0.45)],
  ['logo-wood', 256, svg(part('w', wood, '#000000'))], ['logo-cloth', 256, svg(part('c', cloth, '#000000'))],
  ['new-192', 192, sign(DEEP, '#ffffff', 'M8 3v10M3 8h10')], ['find-192', 192, sign(TINT, DEEP, 'M7 2.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9zM10.5 10.5L14 14')],
];
/** Drawn large first: the chair is all fine lines, and they have to melt evenly. */
export const draw = async (body, side) => {
  const { default: sharp } = await import('sharp');
  const big = await sharp(Buffer.from(body), { density: (72 * FULL) / 32, unlimited: true }).resize(FULL, FULL).png().toBuffer();
  return sharp(big).resize(side, side, { kernel: 'lanczos3' }).png({ compressionLevel: 9 });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [name, side, body] of ICONS) await (await draw(body, side)).toFile(fileURLToPath(new URL(`../public/icons/${name}.png`, import.meta.url)));
}
