// Draws the app's icons: two cards of the deck, as in favicon.svg. The PNGs are in public/icons, so a build needs no image library;
// after a change here:   node client/icons/render.mjs
// test/unit/pwa.test.ts looks whether they still show this.

import { fileURLToPath } from 'node:url';

const PAPER = '#e8eeec', DEEP = '#0f6457', MINT = '#63c6b2', INK = '#06231d', TINT = '#e1eeea';
const svg = body => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`;
const LINES = 'M17 12h8M17 16h8M17 20h5';
const cards = (back, front, line) => `<rect x="3" y="5" width="17" height="22" rx="4" fill="${back}"/><rect x="12" y="5" width="17" height="22" rx="4" fill="${front}"/><path d="${LINES}" stroke="${line}" stroke-width="2" stroke-linecap="round"/>`;
/** Inside the circle every mask leaves: 80% of the side. */
const inset = body => `<g transform="translate(16 16) scale(.7) translate(-16 -16)">${body}</g>`;
/** The shape alone: whoever shows it gives it a color. */
const mono = inset(`<mask id="m"><rect width="32" height="32" fill="#fff"/><rect x="10.6" y="3.6" width="19.8" height="24.8" rx="5.2" fill="#000"/><rect x="12" y="5" width="17" height="22" rx="4" fill="#fff"/><path d="${LINES}" stroke="#000" stroke-width="2" stroke-linecap="round"/></mask><g mask="url(#m)"><rect x="3" y="5" width="26" height="22" rx="4" fill="#fff"/></g>`);
const sign = (bg, ink, d) => svg(`<rect width="32" height="32" rx="16" fill="${bg}"/><path d="${d}" transform="translate(8 8)" fill="none" stroke="${ink}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`);

const any = svg(cards(DEEP, MINT, INK)), full = svg(`<rect width="32" height="32" fill="${PAPER}"/>${inset(cards(DEEP, MINT, INK))}`);
/** File name, side, drawing. */
export const ICONS = [
  ['any-192', 192, any], ['any-512', 512, any], ['maskable-192', 192, full], ['maskable-512', 512, full], ['mono-192', 192, svg(mono)], ['mono-512', 512, svg(mono)], ['apple-touch', 180, full],
  ['new-192', 192, sign(DEEP, '#ffffff', 'M8 3v10M3 8h10')], ['find-192', 192, sign(TINT, DEEP, 'M7 2.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9zM10.5 10.5L14 14')],
];
export const draw = async (body, side) => {
  const { default: sharp } = await import('sharp');
  return sharp(Buffer.from(body), { density: (72 * side) / 32 }).resize(side, side).png({ compressionLevel: 9 });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [name, side, body] of ICONS) await (await draw(body, side)).toFile(fileURLToPath(new URL(`../public/icons/${name}.png`, import.meta.url)));
}
