// One line per entry on stdout (info) or stderr (warn, error); the launcher keeps the file. Entries must never carry message text,
// tokens or file contents. The redaction here is a second net, not permission to log them.

import type { Log } from './services.ts';

const SECRET_KEY = /token|authorization|cookie|secret|password|verifier|api[-_]?key|^key$/i;
const MAX = 2000;

type Level = 'info' | 'warn' | 'error';
export interface LogOptions { scope?: string; secrets?: string[] | (() => string[]); write?: (level: Level, line: string) => void; now?: () => Date }

/** What a reader may leave unread before further lines are dropped. */
const UNREAD_MAX = 1 << 20;

let guarded = false;
/** Nothing that happens to stdout or stderr may become an uncaught exception: reporting that one would fail in the same way. */
export function guardStdio(): void {
  if (guarded) return;
  guarded = true;
  for (const s of [process.stdout, process.stderr]) s.on('error', () => { /* a full disk or a closed pipe costs lines, never the server */ });
}

/** Never throws. The log is how the server says what is wrong, so it must not be what is wrong. */
export function toStdio(level: Level, line: string): void {
  try {
    guardStdio();
    const s = level === 'info' ? process.stdout : process.stderr;
    if (s.writableLength < UNREAD_MAX) s.write(line + '\n');
  } catch { /* there is nowhere left to say so */ }
}

/** JSON.parse errors quote the text they failed on, which may be a message or a file. */
const safeMessage = (e: Error): string => (e instanceof SyntaxError ? 'could not be parsed' : e.message);

function describe(extra: unknown): string {
  if (extra === undefined) return '';
  if (extra instanceof Error) {
    const code = (extra as NodeJS.ErrnoException).code;
    const at = (extra.stack ?? '').split('\n').filter(l => /^\s+at /.test(l)).slice(0, 4).map(l => l.trim()).join(' < ');
    return ` ${extra.name}${code ? ` ${code}` : ''}: ${safeMessage(extra).slice(0, 400)}${at ? ` (${at})` : ''}`;
  }
  if (typeof extra === 'string') return ` ${extra}`;
  try {
    return ' ' + JSON.stringify(extra, (k, v: unknown) => (k && SECRET_KEY.test(k) ? '***' : v instanceof Error ? `${v.name}: ${safeMessage(v).slice(0, 400)}` : v));
  } catch { return ' [unserializable]'; }
}

export function createLog(o: LogOptions = {}): Log {
  const secrets = (): string[] => (typeof o.secrets === 'function' ? o.secrets() : o.secrets ?? []).filter(s => s.length >= 8);
  const write = o.write ?? toStdio;
  const now = o.now ?? (() => new Date());
  const emit = (level: Level, msg: string, extra?: unknown): void => {
    let line = `${now().toISOString()} ${level.padEnd(5)} ${o.scope ? `[${o.scope}] ` : ''}${msg}${describe(extra)}`;
    for (const s of secrets()) line = line.split(s).join('***');
    // Paths and titles are untrusted: no escape sequences and no forged lines in the log.
    write(level, line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, MAX));
  };
  return { info: (m, x) => emit('info', m, x), warn: (m, x) => emit('warn', m, x), error: (m, x) => emit('error', m, x) };
}

export const silentLog: Log = { info() {}, warn() {}, error() {} };
