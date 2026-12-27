// The environment and the program path for every `claude` process this server starts.

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

// A child that believes it runs inside another terminal turns on that terminal's features (kitty keys, tmux passthrough), and
// COLUMNS/LINES would override the size of its PTY. NO_COLOR and CI would remove the attributes tui.ts reads.
const TERMINAL_IDENTITY = /^(TMUX|TMUX_PANE|STY|TERM_PROGRAM|TERM_PROGRAM_VERSION|TERM_SESSION_ID|LC_TERMINAL|LC_TERMINAL_VERSION|WT_SESSION|VTE_VERSION|COLORFGBG|COLUMNS|LINES|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|CI)$|^(ITERM|KITTY|GHOSTTY|WEZTERM|ALACRITTY|VSCODE|ZED)_/;
// Left by the tools that run this server in development; a session must not inherit them.
const TOOLING = /^(npm_|TSX_|VITE|ESBUILD_|NODE_CHANNEL_)|^(INIT_CWD|NODE_ENV|NODE_OPTIONS|SHLVL|OLDPWD|PWD|_)$|^(LISTEN_|NOTIFY_SOCKET|WATCHDOG_|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_)/;
const PARENT_SESSION = /^(CLAUDE|ANTHROPIC)|^AI_AGENT$/;
// Set by a running session for its own children; never right for a new one, wherever the server was started from.
const SESSION_MARKERS = /^(CLAUDECODE|AI_AGENT|CLAUDE_(PID|EFFORT|JOB_DIR|SESSION_ID|PROJECT_DIR|ENV_FILE|BG_.*)|CLAUDE_CODE_(ENTRYPOINT|EXECPATH|SSE_PORT|AGENT.*|BRIDGE_.*|CHILD_.*|MESSAGING_.*|SESSION_.*|REMOTE_SESSION_ID|PARENT_SESSION_ID|TASK_LIST_ID))$/;

/** True when this process was started by a Claude Code session (its whole environment then belongs to that session). */
export const insideSession = (env: NodeJS.ProcessEnv): boolean => env.CLAUDECODE !== undefined || env.CLAUDE_CODE_ENTRYPOINT !== undefined || env.AI_AGENT !== undefined;

export interface ChildEnvOptions { home?: string; platform?: string; tty?: boolean }

export function childEnv(env: NodeJS.ProcessEnv, o: ChildEnvOptions = {}): Record<string, string> {
  const inside = insideSession(env), out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.startsWith('DECK_')) continue; // ours, and one of them is the token
    if (SESSION_MARKERS.test(k) || TERMINAL_IDENTITY.test(k) || TOOLING.test(k)) continue;
    if (inside && PARENT_SESSION.test(k)) continue;
    out[k] = v;
  }
  const home = o.home ?? out.HOME;
  if (home) out.HOME = home;
  out.PATH = childPath(out.PATH, home);
  const utf8 = /utf-?8/i.test(out.LC_ALL ?? out.LC_CTYPE ?? out.LANG ?? '');
  if (!utf8) { delete out.LC_ALL; delete out.LC_CTYPE; out.LANG = (o.platform ?? process.platform) === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'; }
  if (o.tty) { out.TERM = 'xterm-256color'; out.COLORTERM = 'truecolor'; } else { out.TERM = 'dumb'; delete out.COLORTERM; }
  return out;
}

/** launchd and systemd start services with a short PATH that does not reach where `claude` is usually installed. */
function childPath(path: string | undefined, home: string | undefined): string {
  const have = (path ?? '').split(delimiter).filter(Boolean);
  const usual = [...(home ? [join(home, '.local', 'bin'), join(home, '.claude', 'local')] : []), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...have, ...usual.filter(p => !have.includes(p))].join(delimiter);
}

/** The absolute path of a program, or the name unchanged when it is not on the PATH (the spawn then reports it). */
export function resolveBin(bin: string, path: string | undefined): string {
  if (isAbsolute(bin)) return bin;
  for (const dir of (path ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, bin);
    try { accessSync(file, constants.X_OK); if (statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return bin;
}
