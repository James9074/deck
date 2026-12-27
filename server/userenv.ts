// The environment of a login shell. A service starts with next to nothing, and Claude's daemon keeps the environment of whoever happens to
// start it (measured: a background session sees the daemon's, not its caller's). After a restart of the machine that may be the deck, and
// then MCP servers would miss what the person's profile exports. So the server takes that over, once, before it runs anything.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Log } from './services.ts';

/** What describes one shell, not the person; and what decides how Claude signs in, which a profile must not change behind the deck's back. */
const LEAVE = /^(?:_|PWD|OLDPWD|SHLVL|PS[0-9]|PROMPT.*|TERM.*|COLORTERM|COLUMNS|LINES|TTY|SSH_(?:TTY|CONNECTION|CLIENT)|TMUX.*|STY|WINDOWID|XPC_.*|__CF.*|npm_.*|NODE_OPTIONS|DYLD_.*|LD_.*|AI_AGENT|DECK_.*|(?:CLAUDE|ANTHROPIC).*)$/;

/** Prints it between two marks nobody can guess, because a profile may print anything too. */
export function shellEnvironment(shell: string, base: NodeJS.ProcessEnv, ms = 10_000): Promise<Record<string, string>> {
  const mark = randomBytes(12).toString('hex');
  return new Promise((done, fail) => {
    const child = execFile(shell, ['-l', '-i', '-c', `printf %s ${mark}; env -0; printf %s ${mark}`], { timeout: ms, killSignal: 'SIGKILL', maxBuffer: 4 << 20, encoding: 'utf8', env: { ...base, DISABLE_AUTO_UPDATE: 'true', TERM: 'dumb' }, cwd: base.HOME }, (e, out) => {
      const a = out.indexOf(mark), b = out.lastIndexOf(mark);
      if (a < 0 || b <= a) { fail(e ?? new Error('the shell printed no environment')); return; }
      const vars: Record<string, string> = {};
      for (const line of out.slice(a + mark.length, b).split('\0')) { const eq = line.indexOf('='); if (eq > 0) vars[line.slice(0, eq)] = line.slice(eq + 1); }
      done(vars);
    });
    child.stdin?.end(); // a profile that asks something gets no answer
  });
}

/** Adds what is missing. PATH is joined: what the service was given comes first. Returns the names that were added, never a value. */
export async function adoptUserEnv(env: NodeJS.ProcessEnv, log: Log, o: { read?: typeof shellEnvironment } = {}): Promise<string[]> {
  if (env.DECK_USERENV === 'off' || process.platform === 'win32') return [];
  const shell = env.DECK_SHELL || env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  if (!/\/(?:zsh|bash|ksh|sh|dash)$/.test(shell)) return []; // others take other flags
  let vars: Record<string, string>;
  try { vars = await (o.read ?? shellEnvironment)(shell, env); } catch (e) { log.warn('the login shell did not tell its environment', { shell, code: (e as NodeJS.ErrnoException).code }); return []; }
  const added: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    if (k === 'PATH') { env.PATH = [...new Set([...(env.PATH ?? '').split(':'), ...v.split(':')].filter(Boolean))].join(':'); continue; }
    if (env[k] !== undefined || LEAVE.test(k) || !/^[A-Za-z_]\w*$/.test(k)) continue;
    env[k] = v;
    added.push(k);
  }
  return added;
}
