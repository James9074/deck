// Written by scripts/tones.mjs: change that.
export type Tone = 'graphite' | 'harbor' | 'sand' | 'midnight' | 'spruce';
export interface Sample { tone: Tone; name: string; bg: string; pane: string; tint: string; ink: string; accent: string }
export const SAMPLES: Record<'light' | 'dark', readonly Sample[]> = {
  light: [
    { tone: 'graphite', name: 'Graphite', bg: '#ebecee', pane: '#fdfeff', tint: '#e7ebf0', ink: '#1d1e22', accent: '#3f516b' },
    { tone: 'harbor', name: 'Harbor', bg: '#e9edf2', pane: '#fdfeff', tint: '#e7eaf6', ink: '#1a1e28', accent: '#3a4aa7' },
    { tone: 'sand', name: 'Sand', bg: '#f0ece6', pane: '#fffdfa', tint: '#f4e8e0', ink: '#241d13', accent: '#6d4024' },
    { tone: 'midnight', name: 'Paper', bg: '#f0f0f1', pane: '#ffffff', tint: '#e9ebed', ink: '#1e1e1f', accent: '#374050' },
    { tone: 'spruce', name: 'Spruce', bg: '#e8eeec', pane: '#fdfefd', tint: '#e1eeea', ink: '#16211f', accent: '#0f6457' },
  ],
  dark: [
    { tone: 'graphite', name: 'Graphite', bg: '#131416', pane: '#1e2022', tint: '#292e34', ink: '#ebecee', accent: '#b4c5df' },
    { tone: 'harbor', name: 'Harbor', bg: '#11141b', pane: '#1b2029', tint: '#292c3e', ink: '#e8ecf4', accent: '#a8b5fe' },
    { tone: 'sand', name: 'Umber', bg: '#171411', pane: '#231f1a', tint: '#342c21', ink: '#efebe7', accent: '#e5c191' },
    { tone: 'midnight', name: 'Black', bg: '#000000', pane: '#0a0b0d', tint: '#1a1a26', ink: '#ebecee', accent: '#bdbef4' },
    { tone: 'spruce', name: 'Spruce', bg: '#0f1615', pane: '#182220', tint: '#1d322d', ink: '#e6eeec', accent: '#63c6b2' },
  ],
};
