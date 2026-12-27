import type { SessionState } from '@shared/types.ts';

const P = {
  plus: 'M8 3v10M3 8h10', x: 'M4 4l8 8M12 4l-8 8', split: 'M2.5 3h11v10h-11zM8 3v10', rows: 'M2.5 3h11v10h-11zM2.5 8h11', one: 'M2.5 3h11v10h-11z',
  folder: 'M2 4.5h4l1.5 1.5H14v7H2z', file: 'M4 2h5l3 3v9H4zM9 2v3h3', image: 'M2.5 3h11v10h-11zM2.5 11l3.5-3.5 3 3 2-2 2.5 2.5M10.5 6.2v.1',
  send: 'M8 13V3M4 7l4-4 4 4', search: 'M7 2.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9zM10.5 10.5L14 14', term: 'M2 3h12v10H2zM4.5 6l2 2-2 2M8.5 10h3', shell: 'M3 4l4 4-4 4M8.5 12H13',
  chev: 'M6 4l4 4-4 4', down: 'M4 6l4 4 4-4', up: 'M4 10l4-4 4 4', back: 'M10 3L5 8l5 5', enter: 'M13 3.5v4a2 2 0 0 1-2 2H3.5M6.5 6.5l-3 3 3 3', check: 'M3 8.5l3.2 3.2L13 5', more: 'M3.5 8h.1M8 8h.1M12.5 8h.1',
  clip: 'M11.5 7l-4.2 4.2a2 2 0 01-2.8-2.8L9.2 3.7a3 3 0 014.2 4.2L8.5 12.8', stop: 'M4.5 4.5h7v7h-7z', moon: 'M12.5 9.5A5 5 0 016.5 3.5a5 5 0 106 6z',
  sun: 'M8 5.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1',
  save: 'M8 2.5v7.5M4.8 7L8 10.2 11.2 7M3 13h10',
  swap: 'M3 5.5h9M9.5 3L12 5.5 9.5 8M13 10.5H4M6.5 8L4 10.5 6.5 13', menu: 'M2.5 4h11M2.5 8h11M2.5 12h11', side: 'M2.5 3h11v10h-11zM6 3v10', unzoom: 'M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5L14 2M6.5 9.5L2 14', zoom: 'M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9',
  mini: 'M2.5 6.5a2 2 0 012-2h7a2 2 0 012 2v3a2 2 0 01-2 2h-7a2 2 0 01-2-2zM11 8h.1', box: 'M8 1.8l5.5 3v6.4L8 14.2l-5.5-3V4.8zM2.5 4.8L8 7.8l5.5-3M8 7.8v6.4', pc: 'M2 3h12v8H2zM6 13.5h4M8 11v2.5',
  talk: 'M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z', minus: 'M3 8h10', lock: 'M4 7.5h8V13H4zM5.8 7.5V5.2a2.2 2.2 0 014.4 0v2.3',
  mic: 'M8 2a2 2 0 00-2 2v4a2 2 0 004 0V4a2 2 0 00-2-2zM3.8 7.5a4.2 4.2 0 008.4 0M8 11.7V14M5.8 14h4.4',
  branch: 'M4.5 2.5v11M4.5 10c0-3 7-1.5 7-5M11.5 2.5v2.5', pulse: 'M1.5 8h3l2-5 3 10 2-5h3', power: 'M8 2v5M4.6 4.6a5 5 0 106.8 0',
  remoteoff: 'M5.45 10.55A3.6 3.6 0 014.45 7.37M10.55 5.45A3.6 3.6 0 0111.55 8.63M3.4 12.6A6.5 6.5 0 012.11 5.25M12.6 3.4A6.5 6.5 0 0113.89 10.75M2.5 2.5l11 11',
  bolt: 'M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z', refresh: 'M13 8a5 5 0 11-1.5-3.6M13 2.5v3h-3', agents: 'M8 2.5v3M8 5.5H4.5v3M8 5.5h3.5v3M3 8.5h3v3H3zM10 8.5h3v3h-3zM6.5 1.5h3v2h-3z', archive: 'M2.5 3.5h11v3h-11zM3.5 6.5v6.5h9V6.5M6.5 9h3', unarchive: 'M3 6.5h7a3.2 3.2 0 010 6.5H6.5M5.5 4L3 6.5 5.5 9', pencil: 'M10.5 3l2.5 2.5L6 12.5l-3.2.7.7-3.2zM9 4.5L11.5 7', pin: 'M6 2h4l-.5 4 2 2.5h-7L6.5 6zM8 8.5V14', copy: 'M5.5 5.5h8v8h-8zM2.5 10.5v-8h8', play: 'M5 3.5l7 4.5-7 4.5z', host: 'M2.5 3h11v4h-11zM2.5 9h11v4h-11zM4.8 5h.1M4.8 11h.1', dots: 'M8 3.5v.1M8 8v.1M8 12.5v.1', grid: 'M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z', out: 'M9.5 2.5h4v4M13.5 2.5L8 8M11.5 9.5v4h-9v-9h4', link: 'M6.5 9.5l3-3M7 4.5l1.2-1.2a2.8 2.8 0 014 4L11 8.5M9 11.5l-1.2 1.2a2.8 2.8 0 01-4-4L5 7.5', diff: 'M8 2.5v6M5 5.5h6M5 12.5h6', clock: 'M8 2a6 6 0 100 12A6 6 0 008 2zM8 4.8V8l2.2 1.6', warn: 'M8 2.5l6 10.5H2zM8 6.5v3M8 11.3v.1', sliders: 'M2.5 4.5h6M11.5 4.5h2M10 3v3M2.5 11.5h2M7.5 11.5h6M6 10v3',
} as const;
export type IconName = keyof typeof P;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg className="ic" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none', width: `calc(${size}px * var(--u))`, height: `calc(${size}px * var(--u))` }}>
      <path d={P[name]} />
    </svg>
  );
}

export type Glyph = SessionState | 'queued' | 'todo' | 'running' | 'ok' | 'error' | 'interrupted' | 'waiting';
const AS: Partial<Record<Glyph, SessionState>> = { running: 'working', ok: 'done', error: 'failed', interrupted: 'stopped', waiting: 'needs', queued: 'idle', todo: 'idle' };
const LABEL: Record<SessionState, string> = { needs: 'Needs you', working: 'Working', idle: 'Idle', done: 'Finished', failed: 'Failed', stopped: 'Stopped' };

/** State in shape as well as color, so it reads without color. */
export function StateIcon({ state, title }: { state: Glyph; title?: string }) {
  const s: SessionState = AS[state] ?? (state as SessionState);
  const c = `si si-${s}`, label = title ?? LABEL[s];
  const common = { className: c, viewBox: '0 0 12 12', role: 'img', 'aria-label': label } as const;
  switch (s) {
    case 'needs': return <svg {...common}><path d="M6 .6L11.4 6 6 11.4.6 6z" fill="currentColor" /></svg>;
    case 'working': return <svg {...common} fill="none" stroke="currentColor" strokeWidth={2}><circle cx="6" cy="6" r="4.6" opacity=".25" /><path d="M6 1.4A4.6 4.6 0 0110.6 6" strokeLinecap="round" /></svg>;
    case 'done': return <svg {...common} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M2 6.6l2.6 2.6L10 3.4" /></svg>;
    case 'failed': return <svg {...common} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round"><path d="M2.6 2.6l6.8 6.8M9.4 2.6L2.6 9.4" /></svg>;
    case 'stopped': return <svg {...common} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round"><rect x="2.4" y="2.4" width="7.2" height="7.2" rx="1" /></svg>;
    default: return <svg {...common} fill="none" stroke="currentColor" strokeWidth={1.6}><circle cx="6" cy="6" r="4.4" /></svg>;
  }
}
