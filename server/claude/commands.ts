// Slash commands for the composer's menu: built in, the person's own, the project's, skills and plugins.
// Only the frontmatter of a command or skill is read. The body is a prompt and never leaves the file.

import { constants as C } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { CommandInfo } from '../../shared/types.ts';
import type { Config } from '../services.ts';

const HEAD_BYTES = 16 * 1024, MAX_FILES = 400, MAX_DEPTH = 4, DESCRIPTION = 200, TTL_MS = 5000;

/* --------------------------------------------------------------- built in */

// 2.1.330, the ones that make sense for a person at a prompt. `/command  [hint]  description`.
const BUILT_IN: [name: string, description: string, hint?: string][] = [
  ['add-dir', 'Add a working directory', '<path>'],
  ['background', 'Send this session to the background', '[prompt]'],
  ['branch', 'Create a branch of the current conversation at this point', '[name]'],
  ['btw', 'Ask a side question without interrupting Claude', '[question]'],
  ['cd', 'Move this session to a new working directory', '<path>'],
  ['clear', 'Start a new session with empty context; the old one stays in /resume'],
  ['code-review', 'Review the current changes for bugs', '[low|medium|high|xhigh|max]'],
  ['color', 'Set the prompt bar color for this session'],
  ['compact', 'Free up context by summarizing the conversation so far', '[instructions]'],
  ['config', 'Open settings'],
  ['context', 'Show what fills the context'],
  ['copy', 'Copy the last response to the clipboard', '[n]'],
  ['daemon', 'Manage background services and routines'],
  ['debug', 'Turn on debug logging for this session and help diagnose issues', '[issue description]'],
  ['desktop', 'Continue the current session in Claude Desktop'],
  ['diff', 'View uncommitted changes and per-turn diffs'],
  ['doctor', 'Check the installation'],
  ['effort', "Set the model's effort level", '[low|medium|high|xhigh|max]'],
  ['exit', 'Leave this session'],
  ['export', 'Export this session to a file or the clipboard', '[filename]'],
  ['fast', 'Toggle fast mode', '[on|off]'],
  ['feedback', 'Send feedback or report a bug', '[report]'],
  ['focus', 'Toggle focus view: your prompt, a summary and the response', '[on|off]'],
  ['fork', 'Copy this conversation into a new background session', '<directive>'],
  ['goal', 'Set a goal Claude checks before stopping', '[<condition> | clear]'],
  ['help', 'Show help and available commands'],
  ['hooks', 'View hook configurations for tool events'],
  ['ide', 'Manage IDE integrations and show status'],
  ['init', 'Write a CLAUDE.md for this codebase'],
  ['insights', 'Generate a report about your sessions'],
  ['install-github-app', 'Set up Claude GitHub Actions for a repository'],
  ['keybindings', 'Open your keyboard shortcuts file'],
  ['login', 'Sign in with your Anthropic account'],
  ['logout', 'Sign out from your Anthropic account'],
  ['loop', 'Run a prompt or command again and again', '[interval] <prompt>'],
  ['mcp', 'Manage MCP servers', '[reconnect|enable|disable [<server>|all]]'],
  ['memory', 'Edit CLAUDE.md files and memory settings'],
  ['mobile', 'Show a QR code to download the mobile app'],
  ['model', 'Set the model for this session', '[model]'],
  ['output-style', 'List output styles or switch to one', '[style]'],
  ['permissions', 'Manage allow and deny rules for tools'],
  ['plan', 'Turn on plan mode or view the plan', '[open|<description>]'],
  ['plugin', 'Manage plugins'],
  ['recap', 'Generate a one-line recap of this session'],
  ['release-notes', 'View release notes'],
  ['reload-plugins', 'Apply pending plugin changes in this session'],
  ['reload-skills', 'Pick up skills added or changed on disk'],
  ['remote-control', 'Control this session from your phone or claude.ai/code'],
  ['rename', 'Rename the current conversation', '[name]'],
  ['resume', 'Resume an earlier conversation', '[name]'],
  ['review', 'Review a pull request', '[pr]'],
  ['rewind', 'Go back to an earlier point of the conversation or code'],
  ['schedule', 'Create and manage scheduled cloud agents'],
  ['security-review', 'Review the pending changes for security problems'],
  ['simplify', 'Review the changed code for cleanups and apply them'],
  ['skills', 'List available skills'],
  ['status', 'Show version, account, model, MCP servers and warnings'],
  ['statusline', 'Set up the status line'],
  ['stop', 'Stop this background session; transcript and worktree are kept'],
  ['subtask', 'Send a subagent off with your full context', '<prompt>'],
  ['tasks', "View and manage this session's background work"],
  ['theme', 'Change the theme'],
  ['tui', 'Set the terminal renderer', '[classic|fullscreen]'],
  ['usage', 'Show session cost, plan usage and activity'],
  ['voice', 'Toggle voice mode', '[hold|tap|off]'],
  ['workflows', 'Browse running and completed workflows'],
];
export const builtInCommands = (): CommandInfo[] => BUILT_IN.map(([name, description, argumentHint]) => ({ name, description, ...(argumentHint ? { argumentHint } : {}), source: 'built-in' as const }));

/* ------------------------------------------------------------ frontmatter */

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

function scalar(v: string): string {
  const t = v.trim();
  const q = /^"((?:[^"\\]|\\.)*)"/.exec(t);
  if (q) { try { return JSON.parse(`"${q[1]}"`) as string; } catch { return q[1]!; } }
  const s = /^'((?:[^']|'')*)'/.exec(t);
  if (s) return s[1]!.replace(/''/g, "'");
  return t.replace(/\s+#.*$/, '');
}

/** The few top level keys a command or skill has. Not a YAML parser: plain, quoted, folded and continued strings. */
export function frontmatter(head: string): Record<string, string> | null {
  const text = head.replace(/^﻿/, '');
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return null;
  const out: Record<string, string> = {};
  const lines = text.slice(open[0].length).split(/\r?\n/);
  let key = '', parts: string[] = [], block = false;
  const flush = (): void => { if (key) out[key] = block ? parts.map(p => p.trim()).join(' ').trim() : scalar(parts.join(' ')); key = ''; parts = []; block = false; };
  for (const line of lines) {
    if (/^(---|\.\.\.)\s*$/.test(line)) { flush(); return out; }
    const m = /^([A-Za-z][\w-]*):(?:\s+(.*)|\s*)$/.exec(line);
    if (m) {
      flush();
      key = m[1]!.toLowerCase();
      const v = (m[2] ?? '').trim();
      if (/^[|>][+-]?\d?$/.test(v)) block = true;
      else if (v) parts.push(v);
    } else if (key && (/^\s/.test(line) || !line.trim())) parts.push(line.trim());
  }
  return null; // cut off before it was closed
}

async function head(file: string): Promise<string | null> {
  try {
    // A fifo called x.md must not hang the menu.
    const fh = await fsp.open(file, C.O_RDONLY | C.O_NONBLOCK);
    try {
      if (!(await fh.stat()).isFile()) return null;
      const buf = Buffer.allocUnsafe(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
      return buf.toString('utf8', 0, bytesRead);
    } finally { await fh.close(); }
  } catch { return null; }
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,99}$/u;
const no = (v: string | undefined): boolean => v !== undefined && /^(false|no|off)$/i.test(v);

/* ---------------------------------------------------------------- folders */

/** `.md` files below a commands folder; a subfolder becomes a prefix ("git/push.md" is "git:push"). */
async function commandsIn(dir: string, source: CommandInfo['source'], prefix = ''): Promise<CommandInfo[]> {
  const found: string[] = [];
  const walk = async (d: string, depth: number): Promise<void> => {
    const entries = await fsp.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (found.length >= MAX_FILES) return;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = join(d, e.name);
      if (e.isDirectory() && depth < MAX_DEPTH) await walk(p, depth + 1);
      else if (/\.md$/i.test(e.name) && (e.isFile() || e.isSymbolicLink())) found.push(p);
    }
  };
  await walk(dir, 0);
  const out: CommandInfo[] = [];
  for (const f of found) {
    const name = prefix + relative(dir, f).replace(/\.md$/i, '').split(sep).join(':');
    if (!NAME.test(name)) continue;
    const text = await head(f);
    if (text === null) continue;
    const fm = frontmatter(text) ?? {};
    if (no(fm['user-invocable'])) continue;
    out.push(info(name, fm, source));
  }
  return out;
}

/** `<dir>/<name>/SKILL.md`. */
async function skillsIn(dir: string, source: CommandInfo['source'], prefix = ''): Promise<CommandInfo[]> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: CommandInfo[] = [];
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1)).slice(0, MAX_FILES)) {
    if (e.name.startsWith('.') || !(e.isDirectory() || e.isSymbolicLink())) continue;
    const text = await head(join(dir, e.name, 'SKILL.md'));
    if (text === null) continue;
    const fm = frontmatter(text);
    if (!fm || no(fm['user-invocable'])) continue;
    const name = prefix + (fm.name && NAME.test(fm.name) ? fm.name : e.name);
    if (NAME.test(name)) out.push(info(name, fm, source));
  }
  return out;
}

const info = (name: string, fm: Record<string, string>, source: CommandInfo['source']): CommandInfo => {
  const hint = fm['argument-hint'] ? oneLine(fm['argument-hint'], 80) : '';
  return { name, description: oneLine(fm.description ?? '', DESCRIPTION), ...(hint ? { argumentHint: hint } : {}), source };
};

async function readJson(file: string, max = 2 << 20): Promise<unknown> {
  try { return (await fsp.stat(file)).size <= max ? JSON.parse(await fsp.readFile(file, 'utf8')) : null; } catch { return null; }
}

async function pluginCommands(claudeDir: string): Promise<CommandInfo[]> {
  const installed = await readJson(join(claudeDir, 'plugins', 'installed_plugins.json')) as { plugins?: Record<string, { installPath?: unknown }[]> } | null;
  if (!installed?.plugins || typeof installed.plugins !== 'object') return [];
  const settings = await readJson(join(claudeDir, 'settings.json')) as { enabledPlugins?: Record<string, unknown> } | null;
  const enabled = settings?.enabledPlugins;
  const out: CommandInfo[] = [];
  for (const [id, places] of Object.entries(installed.plugins)) {
    if (enabled && enabled[id] === false) continue;
    const path = Array.isArray(places) ? places.map(p => p?.installPath).find((p): p is string => typeof p === 'string' && isAbsolute(p)) : undefined;
    const name = id.split('@')[0]!;
    if (!path || !NAME.test(name)) continue;
    out.push(...await commandsIn(join(path, 'commands'), 'plugin', `${name}:`), ...await skillsIn(join(path, 'skills'), 'plugin', `${name}:`));
  }
  return out;
}

/** Skills from claude.ai live one folder deeper, in a bucket per account, and are called "anthropic-skills:<name>". */
async function syncedSkills(claudeDir: string): Promise<CommandInfo[]> {
  const root = join(claudeDir, 'skills', 'synced');
  const buckets = (await fsp.readdir(root, { withFileTypes: true }).catch(() => [])).filter(e => e.isDirectory() && !e.name.startsWith('.'));
  const out: CommandInfo[] = [];
  for (const b of buckets) out.push(...await skillsIn(join(root, b.name), 'skill', 'anthropic-skills:'));
  return out;
}

/** The folder itself and its parents up to the repository root; only the folder when it is in no repository. Never the home folder: that one is the person's own. */
export async function projectFolders(cwd: string, home: string): Promise<string[]> {
  const out: string[] = [];
  for (let d = cwd, n = 0; n < 40 && d !== home; n++) {
    out.push(d);
    if (await fsp.stat(join(d, '.git')).catch(() => null)) return out;
    if (dirname(d) === d) break;
    d = dirname(d);
  }
  return out.slice(0, 1);
}

/* ---------------------------------------------------------------- service */

export interface CommandsService { list(cwd?: string): Promise<CommandInfo[]> }

export function createCommands(config: Pick<Config, 'claudeDir' | 'home'>, o: { now?: () => number } = {}): CommandsService {
  const now = o.now ?? Date.now;
  const cache = new Map<string, { at: number; value: Promise<CommandInfo[]> }>();

  async function load(cwd: string | undefined): Promise<CommandInfo[]> {
    const projects = cwd ? await projectFolders(cwd, config.home) : [];
    const groups: CommandInfo[][] = [];
    for (const d of projects) groups.push(await commandsIn(join(d, '.claude', 'commands'), 'project'), await skillsIn(join(d, '.claude', 'skills'), 'project'));
    groups.push(await commandsIn(join(config.claudeDir, 'commands'), 'user'), await skillsIn(join(config.claudeDir, 'skills'), 'skill'));
    groups.push(await syncedSkills(config.claudeDir), await pluginCommands(config.claudeDir), builtInCommands());
    const seen = new Map<string, CommandInfo>();
    for (const c of groups.flat()) if (!seen.has(c.name)) seen.set(c.name, c); // nearest wins
    const rank: Record<CommandInfo['source'], number> = { project: 0, user: 1, skill: 2, plugin: 3, 'built-in': 4 };
    return [...seen.values()].sort((a, b) => rank[a.source] - rank[b.source] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  return {
    async list(raw) {
      const cwd = raw && isAbsolute(raw) && !raw.includes('\0') ? join(raw) : undefined;
      const key = cwd ?? '';
      const hit = cache.get(key);
      if (hit && now() - hit.at < TTL_MS) return hit.value;
      if (cache.size > 50) cache.clear();
      const value = load(cwd);
      cache.set(key, { at: now(), value });
      value.catch(() => cache.delete(key));
      return value;
    },
  };
}
