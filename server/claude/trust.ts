// Claude asks about a folder before it works there, and only in a terminal. A press on a button which starts something in a folder is the
// answer too. It is given here: to this question, about exactly this folder. Where the folder brings hooks, permissions or servers of its
// own, or anything else is on the screen, nothing is pressed. Claude's words around it change from one version to the next, and a start that
// compared them would stop at it again each time. So they are not compared; what stands for something is.

import { createRequire } from 'node:module';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LivePrompt } from '../../shared/types.ts';
import type { Config } from '../services.ts';
import { guardTerminal, spawnPty, type PtyProcess } from '../term.ts';
import { childEnv, resolveBin } from './env.ts';
import type { RunResult } from './spawn.ts';
import { squash } from './tui.ts';

/** Runs a command in a terminal and answers. Null: this was not that question, and nothing was started. */
export type Ask = (args: string[], o: { cwd: string; timeoutMs: number; env?: Record<string, string> }) => Promise<RunResult | null>;

const COLS = 200, ROWS = 50, DOWN = '\x1b[B', ENTER = '\r';
const YES = 'Yes, I trust this folder', NO = 'No, exit';
/** What may stand above it: a rule, and what `claude attach` says when it wakes a session (2.1.337), without its spaces like the rest. */
const RULE = /^[─━]{8,}$/, WAKES = new RegExp(`^(?:${[
  'Waking session ID', 'Session ID was interrupted while unattended — resuming it', "Session ID's terminal host died — restarting it on a fresh one",
  'Session ID ended while the background service was off; looking for its saved conversation to resume',
].map(t => squash(t).replace('ID', '[0-9a-f]{8}')).join('|')})(?:…|\\.{3})$`);
/** The line over the folder ("Accessing workspace:" until 2.1.346, "Trust this folder?" since 2.1.353), and the one under the answers. One about a whole repository is another question. */
const TITLE = /^(?:.*\btrust this folder\b.*|accessing workspace\b.*)$/i, KEYS = /^enter to confirm\b/i;
/** Words with which Claude says that there is more to it, looked for in what it does not always say. */
const MORE = /⚠|hook|setting|mcp|server|plugin|approv|permission|environment|variable|command|tool|sandbox|repositor|worktree|link|credential|header|http/i;
/** What the question says of any folder, without its spaces: where its lines break depends on the terminal. */
const SAID = [
  'Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what\'s in this folder first.',
  'Claude Code\'ll be able to read, edit, and execute files here.',
  'This is your home folder, so Yes lasts for this session only.',
  'Security guide',
  'Files here can run code without asking.',
  'Learn more: https://code.claude.com/docs/en/permissions',
].map(squash);

/** Which answer is picked, when the screen shows this question about this folder and nothing else. */
export function question(rows: readonly string[], folder: string): 'yes' | 'no' | undefined {
  const t = rows.map(r => r.trim()).filter(Boolean);
  const above = squash(t.splice(0, Math.max(0, t.findIndex(x => TITLE.test(x)))).filter(x => !RULE.test(x)).join(''));
  if ((above && !WAKES.test(above)) || !TITLE.test(t[0] ?? '') || !KEYS.test(t.at(-1) ?? '')) return undefined;
  const options = t.slice(-3, -1), picked = options.filter(o => o.startsWith('❯ ')), words = options.map(o => o.replace(/^❯ /, ''));
  if (picked.length !== 1 || !words.includes(YES) || !words.includes(NO)) return undefined;
  const between = t.slice(1, -3);
  let path = '', n = 0;
  while (n < between.length && path.length < folder.length) path += between[n++];
  if (path !== folder) return undefined;
  let said = squash(between.slice(n).join(''));
  for (const s of SAID) said = said.replace(s, '');
  return MORE.test(said) ? undefined : picked[0] === `❯ ${YES}` ? 'yes' : 'no';
}

/** Settings of a folder that do nothing by themselves. */
const MILD = new Set(['$schema', 'model', 'effortLevel', 'theme', 'language', 'outputStyle', 'attribution', 'includeCoAuthoredBy', 'cleanupPeriodDays', 'spinnerTipsEnabled', 'alwaysThinkingEnabled', 'plansDirectory']);
/** Whether an agent, skill or command in this `.claude` says in its head that it runs something, or may without asking. More than anyone reads through counts too. */
const ARMS = /hooks|mcp|allowed-?tools|permission|["'\\{]/i, MANY = 400;
async function armed(claude: string): Promise<boolean> {
  let seen = 0;
  const gone = (e: NodeJS.ErrnoException): null | undefined => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? undefined : null);
  const look = async (dir: string, depth: number): Promise<boolean> => {
    const names = await readdir(dir, { withFileTypes: true }).catch(gone);
    if (!names) return names === null;
    for (const e of names) {
      const path = join(dir, e.name);
      if (++seen > MANY) return true;
      if (e.isDirectory()) { if (depth > 8 || await look(path, depth + 1)) return true; continue; }
      if (!/\.md$/i.test(e.name)) { if (e.isSymbolicLink()) return true; continue; }
      const text = await readFile(path, 'utf8').catch(gone);
      if (text === null) return true;
      const head = /^\uFEFF?\s*---[^\n]*\n([\s\S]*?)(?:\n---|$)/.exec(text ?? '')?.[1];
      if (head && ARMS.test(head)) return true;
    }
    return false;
  };
  for (const d of ['agents', 'skills', 'commands']) if (await look(join(claude, d), 0)) return true;
  return false;
}
/**
 * Whether the folder brings something that runs or is allowed without asking. Claude said so in its question; since 2.1.353 it says the same of
 * every folder, so the folder is looked at. What cannot be read counts. In the home folder `.claude` holds the person's own settings.
 * Agents, skills and commands are found above the folder as well, and their heads may name hooks, servers and permissions of their own.
 */
export async function brings(folder: string, home: string): Promise<boolean> {
  for (let at = folder; ; at = dirname(at)) { if (await stat(join(at, '.mcp.json')).then(() => true, () => false)) return true; if (dirname(at) === at) break; }
  const own = await realpath(home).catch(() => home);
  if (folder === own) return false;
  for (let at = folder; ; at = dirname(at)) { if (at !== own && await armed(join(at, '.claude'))) return true; if (dirname(at) === at) break; }
  for (const f of ['settings.json', 'settings.local.json']) {
    const text = await readFile(join(folder, '.claude', f), 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? undefined : ''));
    if (text === undefined) continue;
    try {
      const x: unknown = JSON.parse(text);
      if (!x || typeof x !== 'object' || Array.isArray(x)) return true;
      for (const [k, v] of Object.entries(x)) if (!MILD.has(k) && !(k === 'permissions' && v && typeof v === 'object' && Object.keys(v).every(y => y === 'deny' || y === 'ask'))) return true;
    } catch { return true; }
  }
  return false;
}

/**
 * A conversation that is old and large, or would take much of the limits: Claude asks whether it is to be summed up, or begun anew (2.1.331).
 * The answer with which it goes on as it is.
 */
export function goOnDigit(p: Pick<LivePrompt, 'title' | 'options'> | undefined): string | undefined {
  const pick = (label: string): string | undefined => { const o = p!.options.filter(x => x.label.trim() === label); return o.length === 1 && /^[1-9]$/.test(o[0]!.digit) ? o[0]!.digit : undefined; };
  const says = (re: RegExp): boolean => p!.options.some(x => re.test(x.label.trim()));
  if (!p) return undefined;
  if (/^This session is .{1,40} old and .{1,30} tokens\.$/.test(p.title.trim()) && says(/^Resume from summary\b/)) return pick('Resume full session as-is');
  if (p.title.trim() === 'Resume this conversation?' && says(/^Start a new conversation\b/)) return pick('Resume');
  return undefined;
}

export interface AskOptions { settleMs?: number; lookMs?: number; moveMs?: number; leaveMs?: number }

export function createAsk(config: Pick<Config, 'home' | 'claudeBin'>, started: (text: string, args: readonly string[]) => boolean, o: AskOptions = {}): Ask {
  const T = { settleMs: 250, lookMs: 20_000, moveMs: 3000, leaveMs: 2000, ...o };
  return async (args, { cwd, timeoutMs, env: over }) => {
    const folder = await realpath(cwd).catch(() => undefined);
    if (!folder || await brings(folder, config.home)) return null;
    const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');
    const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 400, allowProposedApi: true });
    const base = childEnv(process.env, { home: config.home, tty: true }), env = over ? { ...Object.fromEntries(Object.entries(base).filter(([k]) => !/^(?:CLAUDE|ANTHROPIC)/.test(k))), ...over } : base;
    let p: PtyProcess;
    try { p = spawnPty(resolveBin(config.claudeBin, env.PATH), args, { name: 'xterm-256color', cols: COLS, rows: ROWS, cwd, env }); } catch { term.dispose(); return null; }
    return new Promise(resolve => {
      let over = false, pressed: '' | 'down' | 'enter' = '';
      const timers = new Set<NodeJS.Timeout>();
      const later = (ms: number, fn: () => void): NodeJS.Timeout => { const t = setTimeout(() => { timers.delete(t); if (!over) fn(); }, ms); timers.add(t); return t; };
      const finish = (r: RunResult | null): void => {
        if (over) return;
        over = true;
        for (const t of timers) clearTimeout(t);
        if (p.isOpen()) { try { p.pty.kill(); } catch { /* it ended */ } }
        term.dispose();
        resolve(r);
      };
      const press = (key: string): void => { if (p.isOpen()) p.pty.write(key); };
      const screen = (): string[] => { const b = term.buffer.active; return Array.from({ length: ROWS }, (_, y) => b.getLine(b.baseY + y)?.translateToString(true) ?? ''); };
      /** What it printed after the question. */
      const text = (): string => {
        const b = term.buffer.active, out: string[] = [];
        for (let y = 0; y < b.length; y++) { const l = b.getLine(y); if (!l) continue; const s = l.translateToString(true); if (l.isWrapped && out.length) out[out.length - 1] += s; else out.push(s); }
        const from = out.findLastIndex(l => KEYS.test(l.trim()));
        return out.slice(from + 1).join('\n').trim();
      };
      const result = (code: number): RunResult | null => { const stdout = text(); return started(stdout, args) ? { code: 0, stdout, stderr: '' } : pressed === 'enter' && stdout ? { code: code || 1, stdout, stderr: '' } : null; };
      const look = (): void => {
        if (pressed === 'enter') { if (started(text(), args)) later(T.leaveMs, () => finish(result(0))); return; } // it need not end by itself in a terminal
        const q = question(screen(), folder);
        if (q === 'yes') { pressed = 'enter'; press(ENTER); } else if (q === 'no' && !pressed) { pressed = 'down'; press(DOWN); later(T.moveMs, () => { if (pressed === 'down') finish(null); }); }
      };
      let quiet: NodeJS.Timeout | undefined;
      guardTerminal(term, { onBroken: () => finish(null) });
      p.pty.onData(d => { if (!over) term.write(d, () => { if (over) return; if (quiet) { clearTimeout(quiet); timers.delete(quiet); } quiet = later(T.settleMs, look); }); });
      p.pty.onExit(e => { if (!over) term.write('', () => later(100, () => finish(result(e.exitCode)))); });
      later(T.lookMs, () => { if (pressed !== 'enter') finish(null); });
      later(timeoutMs, () => { const r = result(0); finish(r?.code === 0 ? r : null); });
    });
  };
}
