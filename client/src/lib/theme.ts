// Light or dark, and the color the system paints its own bars in: that of whatever touches them.
// Android paints the bar below an installed app in the manifest's color, whatever the page says, and keeps it: so there is a manifest for each.

import { useOverlay } from '../app/overlays.ts';
import { useDeck } from './store.ts';
import type { Tone } from './tones.ts';

const theme = (): 'dark' | 'light' => { const t = useDeck.getState().theme; return t === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : t; };
const tone = (): Tone => useDeck.getState().prefs[theme()];
export const manifestOf = (t: 'dark' | 'light', tone: Tone): string => `/manifest${tone === 'spruce' ? '' : `-${tone}`}${t === 'dark' ? '-dark' : ''}.webmanifest`;
/** Before anything is drawn. */
export const paint = (): void => { const d = document.documentElement.dataset, t = theme(), c = tone(); if (d.theme !== t) d.theme = t; if (d.tone !== c) d.tone = c; };

export function installTheme(root: HTMLElement = document.documentElement): () => void {
  const dark = matchMedia('(prefers-color-scheme: dark)'), small = matchMedia('(max-width: 719px)');
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')], manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  const apply = (): void => {
    const { view, authed } = useDeck.getState(), o = useOverlay.getState().at?.k;
    paint();
    const file = manifestOf(theme(), tone());
    if (manifest && manifest.getAttribute('href') !== file) manifest.href = file;
    const at = o === 'lightbox' ? '--view-bar' : small.matches && authed ? (o ? '--raise' : view === 'pane' ? '--pane' : '--panel') : '--bg', color = getComputedStyle(root).getPropertyValue(at).trim();
    for (const m of metas) if (color && m.content !== color) m.content = color; // both of them: the theme may be another one than the system's
  };
  apply();
  const deck = useDeck.subscribe((s, was) => { if (s.theme !== was.theme || s.prefs.light !== was.prefs.light || s.prefs.dark !== was.prefs.dark || s.view !== was.view || s.authed !== was.authed) apply(); });
  const over = useOverlay.subscribe((s, was) => { if (s.at?.k !== was.at?.k) apply(); });
  for (const m of [dark, small]) m.addEventListener('change', apply);
  return () => { deck(); over(); for (const m of [dark, small]) m.removeEventListener('change', apply); };
}
