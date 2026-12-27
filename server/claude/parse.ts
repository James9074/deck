// Records to items. Incremental: push records in file order, take what changed. No files, no clock: the same records give the same
// items whether they arrive in one page or one by one, and an id never depends on where reading started.
//
// Rules that are easy to get wrong: file order is the truth, parents are not walked, a result
// can fill a tool that was called long ago, and a queued message is shown once.

import type { Diff, DiffHunk, Item, MediaRef, ModelRef, Ms, Needs, SourceRef, ToolStatus } from '../../shared/types.ts';
import type { MediaService } from '../services.ts';
import { imageSize } from './media.ts';
import { displayPath, resolvePath } from './paths.ts';
import { clean, cutAt, cutLength, oneLine, own, parseNotice, setExtra, tsOf, uncut, type Notice, type Rec, type RecordLine, type SourceInfo, type Touch } from './transcript.ts';

/* ------------------------------------------------------------------ limits */

export interface Caps { input: number; arg: number; output: number; lines: number; errorLines: number; diffLines: number; diffChars: number; text: number; thinking: number; shell: number }
/** What goes to the browser with a transcript. */
export const WIRE: Caps = { input: 800, arg: 1000, output: 2400, lines: 14, errorLines: 24, diffLines: 240, diffChars: 24_000, text: 96_000, thinking: 4000, shell: 4000 };
/** What goes to the browser for one item. */
export const FULL: Caps = { input: 1 << 21, arg: 1 << 21, output: 1 << 21, lines: 1e9, errorLines: 1e9, diffLines: 40_000, diffChars: 1 << 21, text: 1 << 21, thinking: 1 << 21, shell: 1 << 21 };

export interface ParseContext {
  source: SourceRef;
  media: Pick<MediaService, 'block' | 'file' | 'isImagePath'>;
  models: { ref(id: string | null | undefined, marketingName?: string): ModelRef | undefined; note(id: string | undefined, name: string | undefined): void };
  home?: string;
  caps?: Caps;
  /** Keep input, output and touched files beside each tool item (see extraOf). */
  extras?: boolean;
  /** Present tasks, to name one whose creation was not read. `listTasks`: the records go up to now, so the rest of the list belongs too. */
  tasks?: () => readonly { id: string; subject: string; status: string }[];
  listTasks?: boolean;
}

/** What is known about the process behind the source. */
export interface LiveHint { up: boolean; waiting?: boolean; /** start of the process; what began before it ended with the one before */ since?: Ms }

export interface Entry { item: Item; file: string; offset: number; seq: number }
export interface Change { entries: Entry[] /* new or changed, in the order they first appeared */; remove: string[] /* ids */; dropped: { file: string; from: number; to: number }[] /* withdrawn: [from, to) of the file */ }

type Of<K extends Item['k']> = Extract<Item, { k: K }>;
type ToolItem = Of<'tool'>;
type Question = NonNullable<Needs['questions']>[number];

/* -------------------------------------------------------------------- want */

const IGNORED = new Set([
  'mode', 'last-prompt', 'agent-setting', 'session-owner', 'atis-latch', 'bridge-session', 'cost-state', 'tools-used', 'file-history-snapshot', 'file-history-delta',
  'data-flow-records', 'data-flow-incomplete', 'api-request', 'api-request-shape', 'api-request-blob', 'custom-title', 'ai-title', 'agent-name', 'worktree-state',
  'derived-from', 'summary', 'progress', 'artifact-autoreact-ledger', 'artifact-comment-monitor',
]);
/** Skips what is never shown before it is parsed. `api-request-blob` alone can be a third of a file. */
export const wantLine = (head: string): boolean => {
  if (!head.startsWith('{"type":"')) return true;
  const end = head.indexOf('"', 9);
  return end < 0 || !IGNORED.has(head.slice(9, end));
};

/* ------------------------------------------------------------------ text */

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const obj = (v: unknown): Rec | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const HARNESS_BLOCK = /^\s*<(system-reminder|ide_opened_file|ide_selection|ide_diagnostics|new-diagnostics|local-command-caveat|user-prompt-submit-hook|session-start-hook|total_tokens|environment_details)\b[^>]*>[\s\S]*<\/\1>\s*$/;
const OPEN = '<system-reminder>', CLOSE = '</system-reminder>';
/** Without the reminders the harness puts before and after a text. Anything else stays as it is. */
function stripReminders(s: string): string {
  if (!s.includes(OPEN)) return s;
  let t = s;
  for (let a = t.trimStart(); a.startsWith(OPEN); a = t.trimStart()) { const e = a.indexOf(CLOSE); if (e < 0) break; t = a.slice(e + CLOSE.length); }
  for (let a = t.trimEnd(); a.endsWith(CLOSE); a = t.trimEnd()) { const i = a.lastIndexOf(OPEN); if (i < 0) break; t = a.slice(0, i); }
  return t === s ? s : t.trim();
}

/** The person's words in a message, without what the harness put beside them. */
export function ownWords(content: unknown): string {
  if (typeof content === 'string') return stripReminders(uncut(content));
  return arr(content).map(b => (obj(b)?.type === 'text' ? uncut(str(obj(b)!.text)) : '')).filter(t => t.trim() && !HARNESS_BLOCK.test(t)).map(stripReminders).join('\n');
}

type Wrapping = 'interrupted' | 'notice' | 'bash-input' | 'bash-output' | 'command' | 'command-output';
/**
 * What the harness wrote into a message, or undefined for words. It closes every tag it opens, and what it writes has no `human` origin;
 * a person who asks about "<bash-stdout>" does not close it and has one.
 */
function wrapping(raw: string, human: boolean): Wrapping | undefined {
  const t = raw.trimStart(), c = t[0];
  if (c !== '<' && c !== '[') return undefined;
  if (c === '[') return !human && /^\[Request interrupted by user(?: for tool use)?\]\s*$/.test(t.slice(0, 80)) ? 'interrupted' : undefined;
  const closed = (tag: string): boolean => t.startsWith(`<${tag}>`) && (t.includes(`</${tag}>`, tag.length + 2) || cutLength(t) !== undefined);
  if ((closed('command-name') || closed('command-message')) && t.includes('</command-name>')) {
    return human && t.replace(/<command-(name|message|args|contents)>[\s\S]*?<\/command-\1>/g, '').trim() ? undefined : 'command';
  }
  if (human) return undefined;
  if (t.startsWith('<task-notification>')) return parseNotice(uncut(t)) ? 'notice' : undefined;
  if (closed('bash-input')) return 'bash-input';
  if (closed('bash-stdout') || closed('bash-stderr')) return 'bash-output';
  return closed('local-command-stdout') || closed('local-command-stderr') ? 'command-output' : undefined;
}
const joined = (content: unknown): string => (typeof content === 'string' ? content : arr(content).map(b => str(obj(b)?.text)).join('\n'));
const BARE_COMMAND = /^\s*\/[a-z][\w:-]*\s*$/i;

/** Does this record start something the person asked for? The same answer the parser gives, for an index. */
export function isPrompt(r: Rec): boolean {
  if (r.type !== 'user' || r.isMeta === true || r.isCompactSummary === true || r.isSidechain === true) return false;
  const content: unknown = obj(r.message)?.content, kind = str(obj(r.origin)?.kind);
  if (kind && kind !== 'human') return false;
  if (Array.isArray(content) && content.some(b => obj(b)?.type === 'tool_result')) return false;
  const what = wrapping(joined(content), kind === 'human');
  if (what) return what === 'bash-input';
  if (!kind && typeof content === 'string' && BARE_COMMAND.test(content)) return false;
  return ownWords(content).trim() !== '' || (Array.isArray(content) && content.some(b => obj(b)?.type === 'image'));
}

/** Name, with its slash, and arguments of a command the person gave, as they typed them. */
function commandParts(raw: string): { name: string; args: string } | null {
  const name = between(raw, 'command-name').trim();
  return name ? { name: name.startsWith('/') ? name : `/${name}`, args: uncut(between(raw, 'command-args')).trim() } : null;
}
/** The command a record is, if it is one. */
export function commandOf(r: Rec): { name: string; args: string } | null {
  const raw = r.type === 'user' ? joined(obj(r.message)?.content) : r.type === 'system' ? str(r.content) : '';
  return wrapping(raw, obj(r.origin)?.kind === 'human') === 'command' ? commandParts(raw) : null;
}

/** A workflow agent's prompt: the indented lines under the harness header. Text at column zero after it is the harness again. */
export function unwrapHarness(text: string): { kind: 'task' | 'request' | 'plain'; text: string } {
  const m = /^\s*\[Workflow harness[^\]\n]*?(user request|computed task)?\][^\n]*\n/.exec(text);
  if (!m) return { kind: 'plain', text };
  const out: string[] = [];
  for (const line of text.slice(m[0].length).split('\n')) {
    if (line.startsWith('  ')) out.push(line.slice(2));
    else if (!line.trim()) out.push('');
    else break;
  }
  return { kind: m[1] === 'user request' ? 'request' : 'task', text: out.join('\n').trim() };
}

const PASTED = /<pasted_content id="([^"\n]{0,64})">\n?([\s\S]*?)(?:\n?<\/pasted_content id="\1">\n?|$)/g;
export interface Pasted { id: string; lines: number; head: string; text: string }
export function pastedParts(text: string): { text: string; pasted: Pasted[] } {
  if (!text.includes('<pasted_content id="')) return { text, pasted: [] };
  const pasted: Pasted[] = [];
  const out = text.replace(PASTED, (_m, id: string, body: string) => {
    const lines = body.split('\n').length;
    pasted.push({ id, lines, head: own(cutAt(clean(body), 240)), text: body });
    return `[Pasted text #${id} +${lines} lines]`;
  });
  return { text: out, pasted };
}

/** How a message starts, as plain words: its first sentence, or its heading. */
export function firstSentence(body: string, max = 240): string {
  const lines = clean(uncut(body).slice(0, 4000)).split('\n').map(l => l.trim());
  const at = lines.findIndex(l => /[^\s#>*`=_-]/.test(l) && !/^(?:```|~~~)/.test(l));
  if (at < 0) return '';
  const heading = /^#{1,6}\s/.test(lines[at]!), part: string[] = [];
  for (let i = at; i < lines.length && lines[i] && (i === at || (!heading && !/^(?:[-*+>]|\d+[.)]|#{1,6}|```)\s?/.test(lines[i]!))); i++) part.push(lines[i]!);
  const text = oneLine(part.join(' ').replace(/^(?:(?:#{1,6}|[-*+>]|\d+[.)])\s+)+/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|`)(?=\S)([^`]*?\S)\1/g, '$2'), max * 2);
  const end = /^.{8,}?[.!?](?=["')\]’”]*\s+["'(\[‘“]?[A-Z0-9])/.exec(text)?.[0] ?? text;
  return oneLine(end, max);
}

/** Text with escape sequences gone, cut to `max` characters. */
function bounded(s: string, max: number): string {
  const whole = uncut(s), some = whole.length > max * 2 ? whole.slice(0, max * 2) : whole, t = clean(some);
  return own(t.length > max || some.length < whole.length || whole.length < s.length ? `${cutAt(t, max)}…` : t);
}

interface Head { text: string; lines: number; truncated: boolean }
/** The first lines of some output. */
function headOf(raw: string, maxChars: number, maxLines: number): Head {
  const full = uncut(raw), cut = full.length < raw.length;
  const text = full.trimEnd().replace(/^(?:[ \t]*\r?\n)+/, '');
  if (!text) return { text: '', lines: 0, truncated: cut };
  let lines = 1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
  let end = 0, n = 0;
  while (n < maxLines && end < text.length && end <= maxChars * 2) { const nl = text.indexOf('\n', end); n++; end = nl < 0 ? text.length : nl + 1; }
  const part = end < text.length ? text.slice(0, end).replace(/\n$/, '') : text;
  const shown = cutAt(clean(part), maxChars);
  return { text: own(shown), lines, truncated: cut || end < text.length || shown.length < clean(part).length };
}

/* ------------------------------------------------------------------ titles */

const base = (p: string): string => { const t = p.replace(/[/\\]+$/, ''); return t.slice(t.lastIndexOf('/') + 1) || p; };
const words = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ').trim().toLowerCase();
const capital = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** Where the shell word that starts at `i` ends, or the quote that does. Quotes, substitutions and escapes in it belong to it. */
function wordEnd(s: string, i: number, quote = false): number {
  const open: string[] = quote ? [s[i++]!] : [];
  for (; i < s.length; i++) {
    const c = s[i]!, top = open[open.length - 1];
    if (!top && (quote || /[\s;&|<>)]/.test(c))) break;
    if (c === '\\' && top !== "'") i++;
    else if (c === top) open.pop();
    else if (top === "'") continue;
    else if (c === '(' && (top !== '"' || s[i - 1] === '$')) open.push(')');
    else if (c === '"' || c === '`' || (c === "'" && top !== '"')) open.push(c);
  }
  return Math.min(i, s.length);
}
/** A command without what comes first in it, when that only prepares: a comment, a folder, a setting, variables. */
function unprepared(c: string): string {
  const skip = /^(?:\s|#[^\n]*|\\\n|&&|\|\|?|;)+/.exec(c);
  if (skip) return c.slice(skip[0].length);
  const m = /^(cd|pushd|export|set)[ \t]+|^(?=[A-Za-z_]\w*\+?=)/.exec(c);
  if (!m) return c;
  let at = wordEnd(c, m[0].length);
  const more = m[1] === 'set' ? /^[ \t]+(?:[-+]\w+|pipefail)(?=[\s;&]|$)/ : m[1] === 'export' ? /^[ \t]+(?=[A-Za-z_]\w*\+?=)/ : m[1] ? /^[ \t]+\d?>&?[ \t]*[^\s;&|]+/ : undefined;
  for (let x; (x = more?.exec(c.slice(at))); ) at = m[1] === 'export' ? wordEnd(c, at + x[0].length) : at + x[0].length;
  const rest = c.slice(at), end = (m[1] ? /^[ \t]*(?:&&|;|\n)/ : /^[ \t]*(?:&&|;|\n)|^[ \t]+(?=[^\s&|;])/).exec(rest);
  return end ? rest.slice(end[0].length) : rest.trim() ? c : '';
}

/** The part of a command worth reading: no `cd` in front, no environment, no comments, one line. */
export function commandTitle(cmd: string): string {
  let c = '', t = cmd.length > 4000 ? cmd.slice(0, 4000) : cmd;
  for (let k = 0; k < 60; k++) {
    if (/^[^\s#\\&|;]/.test(t)) c = t;
    const next = unprepared(t);
    if (next === t) break;
    t = next;
  }
  c = oneLine(c.split('\n', 1)[0]!, 4000).replace(/ ?<<-? ?['"]?\w+['"]?.*$/, '');
  let end = c.length;
  while (end > 0 && (' \\|;'.includes(c[end - 1]!) || c.endsWith('&&', end))) end -= c[end - 1] === '&' ? 2 : 1;
  return oneLine(c.slice(0, end), 90);
}

/** "mcp__mcp-atlas__find_place" is Atlas, "find place". */
export function mcpName(tool: string): { server: string; action: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!m) return null;
  const bare = m[1]!.replace(/^(?:claude_ai|plugin)[_-]/i, '').replace(/^mcp[_-]/i, '').replace(/[_-]mcp$/i, '');
  const server = bare.split(/[_\-\s]+/).filter(Boolean).map(capital).join(' ') || 'MCP';
  let action = words(m[2]!);
  const first = words(bare);
  if (action.startsWith(`${first} `) && action.length > first.length + 1) action = action.slice(first.length + 1);
  return { server, action };
}

const TELLING = ['query', 'q', 'command', 'file_path', 'path', 'url', 'pattern', 'title', 'name', 'subject', 'text', 'message', 'prompt', 'description', 'id', 'uuid', 'document_id', 'owner', 'repo'];
function tellingArg(input: Rec): string {
  for (const k of TELLING) { const v = input[k]; if (typeof v === 'string' && v.trim()) return uncut(v); if (typeof v === 'number') return String(v); }
  for (const v of Object.values(input)) if (typeof v === 'string' && v.trim()) return uncut(v);
  return '';
}

const host = (url: string): string => { try { const u = new URL(url); return u.host + (u.pathname.length > 1 ? u.pathname : ''); } catch { return url; } };

/** A verb phrase for a person, and the most telling argument. */
export function describeTool(name: string, input: Rec, result?: Rec): { title: string; arg: string } {
  const s = (k: string): string => uncut(str(input[k]));
  const short = (v: string, n = 70): string => oneLine(v, n);
  const file = s('file_path') || s('notebook_path') || s('path');
  switch (name) {
    case 'Bash': return { title: `Ran ${commandTitle(s('command')) || 'a command'}`, arg: s('command') };
    case 'BashOutput': case 'TaskOutput': return { title: 'Checked a background command', arg: s('bash_id') || s('task_id') };
    case 'KillShell': case 'KillBash': case 'TaskStop': return { title: result && str(result.command) ? `Stopped ${short(commandTitle(str(result.command)), 60)}` : 'Stopped a background task', arg: s('task_id') || s('shell_id') };
    case 'Read': return { title: `Read ${base(file) || 'a file'}`, arg: file };
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return { title: `Edited ${base(file) || 'a file'}`, arg: file };
    case 'Write': return { title: `${result?.type === 'create' ? 'Created' : 'Wrote'} ${base(file) || 'a file'}`, arg: file };
    case 'Grep': return { title: s('pattern') ? `Searched for ${short(s('pattern'), 60)}` : 'Searched the files', arg: s('pattern') };
    case 'Glob': return { title: `Looked for ${short(s('pattern'), 60) || 'files'}`, arg: s('pattern') };
    case 'LS': return { title: `Listed ${base(file) || 'a folder'}`, arg: file };
    case 'WebFetch': return { title: `Fetched ${short(host(s('url')), 60) || 'a page'}`, arg: s('url') };
    case 'WebSearch': return { title: s('query') ? `Searched the web for ${short(s('query'), 60)}` : 'Searched the web', arg: s('query') };
    case 'Agent': case 'Task': { const d = s('description') || s('prompt').split('\n')[0]!; return { title: short(d, 90) || 'Started an agent', arg: d }; }
    case 'Workflow': {
      const named = str(result?.workflowName) || /\bname:\s*['"`]([^'"`\n]{1,80})['"`]/.exec(s('script').slice(0, 2000))?.[1] || base(s('scriptPath')).replace(/-wf_[\w-]+\.js$/, '').replace(/\.js$/, '') || s('name');
      const about = str(result?.summary) || /\bdescription:\s*['"`]([^'"`\n]{1,300})['"`]/.exec(s('script').slice(0, 2000))?.[1] || '';
      return { title: named ? short(named, 80) : 'Ran a workflow', arg: about || named };
    }
    case 'Skill': { const n = s('skill') || s('command'); return { title: n ? `Used the ${short(n, 50)} skill` : 'Used a skill', arg: [n, s('args')].filter(Boolean).join(' ') }; }
    case 'SendUserFile': { const f = arr(input.files).map(str).filter(Boolean); return { title: f.length > 1 ? `Sent ${f.length} files` : `Sent ${f[0] ? base(f[0]) : 'a file'}`, arg: s('caption') || f.join(', ') }; }
    case 'TaskCreate': return { title: s('subject') ? `Added to the list: ${short(s('subject'), 60)}` : 'Added to the list', arg: s('subject') };
    case 'TaskUpdate': return { title: s('status') === 'completed' ? 'Finished a task' : s('status') === 'in_progress' ? 'Started a task' : 'Updated the list', arg: s('taskId') };
    case 'TaskList': case 'TaskGet': return { title: 'Looked at the list', arg: s('taskId') };
    case 'TodoWrite': return { title: 'Updated the list', arg: '' };
    case 'ToolSearch': return { title: 'Looked up tools', arg: s('query') };
    case 'Monitor': return { title: s('description') ? `Watched: ${short(s('description'), 70)}` : `Watched ${commandTitle(s('command')) || 'a command'}`, arg: s('command') || s('description') };
    case 'EnterWorktree': return { title: `Entered worktree ${short(base(str(result?.worktreePath) || s('path') || s('name')), 50)}`.trim(), arg: s('path') || s('name') };
    case 'ExitWorktree': return { title: 'Left the worktree', arg: '' };
    case 'EnterPlanMode': return { title: 'Started planning', arg: '' };
    case 'ExitPlanMode': return { title: 'Proposed a plan', arg: s('plan') };
    case 'PushNotification': return { title: 'Sent you a notification', arg: s('message') };
    case 'SendMessage': return { title: `Messaged ${short(s('to') || s('recipient') || 'another session', 50)}`, arg: s('summary') || s('message') || s('content') };
    case 'ListAgents': return { title: 'Listed sessions', arg: '' };
    case 'ReadNotifications': return { title: 'Read notifications', arg: '' };
    case 'StructuredOutput': return { title: 'Returned its result', arg: tellingArg(input) };
    case 'SubagentHandback': return { title: 'Reported back', arg: s('message') };
    case 'ScheduleWakeup': return { title: 'Set a wake-up', arg: s('reason') };
    case 'AskUserQuestion': return { title: 'Asked you', arg: str(obj(arr(input.questions)[0])?.question) };
    case 'Artifact': { const a = s('action'); return { title: a && a !== 'publish' ? `Artifact: ${words(a)}` : `Published ${short(str(result?.title) || s('title') || base(file) || 'an artifact', 60)}`, arg: str(result?.url) || file || s('intent') }; }
  }
  const mcp = mcpName(name);
  if (mcp) {
    const scope = /^(.*) (?:read|write)$/.exec(mcp.action)?.[1], method = words(s('method'));
    return { title: oneLine(`${mcp.server}: ${scope && method ? `${method} ${method.includes(scope.slice(scope.lastIndexOf(' ') + 1)) ? '' : scope}`.trim() : mcp.action}`, 90), arg: tellingArg(input) };
  }
  return { title: capital(words(name)) || 'Used a tool', arg: tellingArg(input) };
}

/** What a call was given, for a glance. */
function inputText(name: string, input: Rec, max: number): string {
  const s = (k: string): string => uncut(str(input[k]));
  let t: string;
  switch (name) {
    case 'Bash': case 'Monitor': t = s('command'); break;
    case 'Read': t = [s('file_path'), input.offset !== undefined || input.limit !== undefined ? `from line ${num(input.offset) ?? 1}${num(input.limit) ? `, ${num(input.limit)} lines` : ''}` : ''].filter(Boolean).join('\n'); break;
    case 'Edit': case 'Write': case 'NotebookEdit': case 'MultiEdit': t = s('file_path') || s('notebook_path'); break;
    case 'Agent': case 'Task': t = s('prompt'); break;
    case 'SubagentHandback': case 'PushNotification': t = s('message'); break;
    case 'ExitPlanMode': t = s('plan'); break;
    default:
      t = Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? uncut(v) : JSON.stringify(v)?.slice(0, max)}`).join('\n');
  }
  return bounded(t, max);
}

/* ------------------------------------------------------------------- diffs */

const LCS_CELLS = 160_000;

/** Line diff of two pieces of text whose place in the file is not known: line numbers are 0. */
export function diffText(a: string, b: string, context = 3): DiffHunk {
  const A = a === '' ? [] : a.split('\n'), B = b === '' ? [] : b.split('\n');
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0;
  while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
  const x = A.slice(p, A.length - s), y = B.slice(p, B.length - s);
  const lines = A.slice(Math.max(0, p - context), p).map(l => ` ${l}`);
  if (x.length * y.length > LCS_CELLS || !x.length || !y.length) {
    for (const l of x) lines.push(`-${l}`);
    for (const l of y) lines.push(`+${l}`);
  } else {
    const w = y.length + 1, t = new Uint16Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { lines.push(` ${x[i]}`); i++; j++; }
      else if (i < x.length && (j >= y.length || t[(i + 1) * w + j]! >= t[i * w + j + 1]!)) lines.push(`-${x[i++]}`);
      else lines.push(`+${y[j++]}`);
    }
  }
  for (const l of A.slice(A.length - s, A.length - s + context)) lines.push(` ${l}`);
  return { oldStart: 0, newStart: 0, lines };
}

function patchHunks(v: unknown): DiffHunk[] {
  const out: DiffHunk[] = [];
  for (const h of arr(v)) {
    const o = obj(h);
    if (o) out.push({ oldStart: num(o.oldStart) ?? 0, newStart: num(o.newStart) ?? 0, lines: arr(o.lines).filter((l): l is string => typeof l === 'string' && /^[ +-]/.test(l)) });
  }
  return out;
}

function countDiff(hunks: readonly DiffHunk[]): { add: number; del: number } {
  let add = 0, del = 0;
  for (const h of hunks) for (const l of h.lines) if (l[0] === '+') add++; else if (l[0] === '-') del++;
  return { add, del };
}

function capHunks(hunks: readonly DiffHunk[], caps: Caps): { hunks: DiffHunk[]; truncated: boolean } {
  const out: DiffHunk[] = [];
  let lines = 0, chars = 0, truncated = false;
  for (const h of hunks) {
    const kept: string[] = [];
    for (const l of h.lines) {
      if (lines >= caps.diffLines || chars >= caps.diffChars) { truncated = true; break; }
      const t = cutAt(clean(uncut(l)), 2000);
      kept.push(own(t));
      lines++; chars += t.length;
    }
    if (kept.length) out.push({ oldStart: h.oldStart, newStart: h.newStart, lines: kept });
    if (truncated) break;
  }
  return { hunks: out, truncated };
}

const contentLines = (s: string): string[] => { const l = s.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };

/* ----------------------------------------------------------- pull requests */

const PR_URL = /https?:\/\/[^\s"'<>()\\\]]{3,300}?\/(?:pull|pulls|merge_requests)\/\d+\b/g;
const PR_FIELD = /"(html_url|web_url|url)"\s*:\s*"(https?:\/\/[^"\\\s]{3,300}?\/(?:pull|pulls|merge_requests)\/\d+)"/g;
const repoOf = (url: string): { repo?: string } => { const r = /^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?(?:pull|pulls|merge_requests)\//.exec(url)?.[1]; return r ? { repo: own(r) } : {}; };
const prOf = (url: string): { n: number; url: string; repo?: string } => ({ n: Number(/\d+$/.exec(url)![0]), url: own(url), ...repoOf(url) });

/** Shell text without its quotes. What was in them and is no word is only text, unless a shell is given it or something in it runs. */
function unquoted(c: string, depth = 0): string {
  let out = '';
  for (let i = 0; i < c.length; i++) {
    const q = c[i]!;
    if (q === '\\') { out += q + (c[++i] ?? ''); continue; }
    if (q !== '"' && q !== "'") { out += q; continue; }
    const end = wordEnd(c, i, true), s = c.slice(i + 1, end > i + 1 && c[end - 1] === q ? end - 1 : end);
    const runs = (q === '"' && s.includes('$(')) || /(?:^|\s)(?:-\w*c|ssh\s+\S{1,100})\s+$/.test(out.slice(-120));
    out += runs && depth < 6 ? unquoted(s, depth + 1) : /[\s;&|()<>]/.test(s) ? 'x' : s;
    i = end - 1;
  }
  return out;
}
/** Shell text without what it writes somewhere (here documents). */
function withoutDocuments(c: string): string {
  let until: string | undefined;
  return c.split('\n').filter(line => {
    if (until !== undefined) { if (line.trim() === until) until = undefined; return false; }
    until = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line)?.[2];
    return true;
  }).join('\n');
}
/** The simple commands some shell text runs, roughly: enough to tell them from what is only mentioned. */
function commandsIn(cmd: string): string[] {
  const out: string[] = [];
  let t = unquoted(withoutDocuments(cmd.slice(0, 64_000)).replace(/^[ \t]*#.*$/gm, ''));
  for (let k = 0, m; k < 40 && (m = /\$\(([^()]*)\)|`([^`]*)`/.exec(t)); k++) { out.push(m[1] ?? m[2]!); t = `${t.slice(0, m.index)}x${t.slice(m.index + m[0].length)}`; }
  return [...out, t].flatMap(x => x.replace(/\\\n/g, ' ').split(/[;&|\n()]/)).map(x => x.trim());
}
function opensPr(s: string): boolean {
  if (/^(?:echo|printf|e?grep|rg|man)\b/.test(s) || /\s(?:--help|-h)(?:\s|$)/.test(s)) return false;
  if (/\bgh\s+(?:(?:-R|--repo)[ =]\S+\s+)?pr\s+(?:create|new)\b/.test(s) || /\btea\s+(?:pr|prs|pull|pulls)\s+(?:create|c)\b/.test(s) || /\bglab\s+mr\s+create\b/.test(s)) return true;
  if (/\bgit\b/.test(s) && /\bpush\b/.test(s)) return /refs\/for\/|merge_request\.create|pull_request\.create|topic=/.test(s);
  return /\bcurl\b/.test(s) && /\/(?:pulls|merge_requests)(?:\s|$)/.test(s) && /(?:-X\s*|--request[ =])POST\b|\s(?:-d|--data(?:-\w+)?|--json)\b/.test(s) && !/(?:-X\s*|--request[ =])(?:PATCH|PUT|GET|DELETE)\b/.test(s);
}
/** A pull request this call opened, when its own output says so. */
export function openedPr(tool: string, input: Rec, output: string): { n: number; url: string; repo?: string } | undefined {
  const action = tool === 'Bash' ? '' : mcpName(tool)?.action ?? '';
  if (!output || !(tool === 'Bash' ? commandsIn(uncut(str(input.command))).some(opensPr) : /^create (?:pull|merge) request$/.test(action) || (/^(?:pull|merge) request write$/.test(action) && /^create/.test(str(input.method))))) return undefined;
  const text = uncut(output).slice(0, 64_000);
  const fields = [...text.matchAll(PR_FIELD)], urls = (text.match(PR_URL) ?? []).filter(u => !u.includes('/api/')), lines = new Set(text.split('\n').map(l => l.trim()));
  // The field made for people first. A command may have printed others too: then it is not known which one is new, and none is better than a wrong one.
  for (const found of [fields.filter(m => m[1] === 'html_url').map(m => m[2]!), fields.map(m => m[2]!).filter(u => !u.includes('/api/')), urls.filter(u => lines.has(u)), urls]) {
    const some = new Set(found);
    if (some.size) return some.size === 1 || tool !== 'Bash' ? prOf(found[0]!) : undefined;
  }
  return undefined;
}

function recordedPr(res: Rec | undefined): { n: number; url: string; repo?: string } | undefined {
  const pr = obj(obj(res?.gitOperation)?.pr), n = num(pr?.number), url = str(pr?.url);
  if (!pr || !n || !/^https?:\/\//.test(url) || !/^(?:creat|open)/.test(str(pr.action) || 'created')) return undefined;
  return { n, url: own(url.slice(0, 400)), ...repoOf(url) };
}

/* ------------------------------------------------------------------ parser */

interface Tool {
  entry: Entry;
  name: string;
  input: Rec; // strings cut; dropped when done
  cwd?: string;
  msg?: string; // message id
  done: boolean;
  lost: boolean; // something later shows it never got a result
  status: ToolStatus;
  bg?: string[]; // ids its notice may come under, while something is left running
  question: boolean;
}
interface Pending { id: string; text: string | null; ts: Ms; entry: Entry }
interface Shell { entry: Entry; open: boolean }

const MODE_TEXT: Record<string, string> = {
  default: 'Asks before acting', auto: 'Auto mode on', acceptEdits: 'Accepts edits without asking', plan: 'Plan mode on',
  bypassPermissions: 'Acts without asking', dontAsk: 'Never asks', manual: 'Asks before acting',
};

/** What the harness answers when something was only started. */
const LAUNCHED = /^\s*(?:Async agent launched|Workflow (?:launched|resumed)|Command (?:running|was moved to|is running)[^\n]* background|Monitor started)/i;

const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TodoWrite']);
const COMMAND_LINE = 160; // characters of arguments that fit on an event line
const MAX_ORPHANS = 16;

export class Parser {
  readonly info: SourceInfo = { records: 0, toolCalls: 0, models: [] };
  private readonly caps: Caps;
  private readonly agent: boolean;
  private seq = 0;
  private dirty = new Map<Entry, true>();
  private removed: string[] = [];
  private dropped: Change['dropped'] = [];
  private live: LiveHint = { up: false };
  private liveKnown = false;

  private tools = new Map<string, Tool>(); // unfinished, by tool_use id
  private background = new Map<string, Tool>(); // by every id a notice may name
  private agentNames = new Map<string, string>(); // agent id -> what it was asked to do
  private reported = new Set<string>(); // agents whose report was seen; their notice says nothing new
  private orphans = new Map<string, RecordLine>(); // results that came before their call
  private cwd: string | undefined;
  private lastTs = 0;
  private lastUuid = '';
  private model: ModelRef | undefined;
  private mode: string | undefined;
  private pending: Pending[] = [];
  private removeTs = 0; // when the last queued message was taken
  private taken = 0; // taken from the queue, bubble still to come
  private shell: Shell | undefined;
  private command: Entry | undefined;
  private longCommand: { id: string; name: string } | undefined; // shown as words; what it printed comes under its name
  private compaction: Entry | undefined; // since the last one, nothing was said by the person
  private lastUser: { entry: Entry; images: number } | undefined; // for the image notes that follow
  private lastImage: { ref: MediaRef; entry: Entry } | undefined;
  private refused = false; // the last result was a no from the person
  private apiError: Entry | undefined; // the last thing shown, while it is a failed try
  private sawAnswer = false; // an assistant record was read
  private prompts = new Map<string, { file: string; offset: number; answered: boolean }>(); // by parent uuid
  private lastPrompt: { file: string; offset: number; answered: boolean } | undefined;
  private list = new Map<string, { text: string; state: 'todo' | 'doing' | 'done' }>();
  private todo: Entry | undefined;

  constructor(private readonly cx: ParseContext) {
    this.caps = cx.caps ?? WIRE;
    this.agent = cx.source.agentId !== undefined;
  }

  /* -------------------------------------------------------------- output */

  take(): Change {
    const entries = [...this.dirty.keys()].sort((a, b) => a.seq - b.seq);
    const out: Change = { entries, remove: this.removed, dropped: this.dropped };
    this.dirty = new Map();
    this.removed = [];
    this.dropped = [];
    return out;
  }

  /** True while a call has no result, or something it left running has not ended. */
  get unfinished(): boolean { return this.tools.size > 0 || this.background.size > 0 || !!this.shell?.open; }
  get openCalls(): number { return this.tools.size; }
  /** Things left running, by the ids a notice may name. */
  get waitingFor(): ReadonlyMap<string, unknown> { return this.background; }
  /** Whether a later record that names this id ends something here. */
  ends(id: string): boolean { return this.tools.has(id) || this.background.has(id); }
  /** A result that came long after its page was read. Nothing else in the record counts. */
  lateResult(line: RecordLine): void { if (arr(obj(line.rec.message)?.content).some(b => this.tools.has(str(obj(b)?.tool_use_id)))) this.results(line); }
  /** Entries made so far: the next one has this `seq`. */
  get count(): number { return this.seq; }

  /** From here on items are new ones: nothing before this point is added to. For a page that starts in the middle. */
  boundary(): void { this.todo = undefined; this.command = undefined; this.longCommand = undefined; this.apiError = undefined; if (this.shell && !this.shell.open) this.shell = undefined; }

  /** The state of the process. Changes what unfinished calls look like. */
  setLive(h: LiveHint): void {
    const same = this.liveKnown && this.live.up === h.up && !!this.live.waiting === !!h.waiting && this.live.since === h.since;
    this.live = h;
    this.liveKnown = true;
    if (!same || (!h.up && this.pending.length)) this.refresh();
  }

  /** The agent an unfinished call started, learned from elsewhere (its meta file). */
  linkAgent(toolUseId: string, agentId: string): boolean {
    const t = this.tools.get(toolUseId);
    if (!t || t.entry.item.k !== 'tool' || t.entry.item.agentId) return false;
    t.entry.item.agentId = agentId;
    this.touch(t.entry);
    return true;
  }
  openAgentCalls(): string[] { const out: string[] = []; for (const [id, t] of this.tools) if ((t.name === 'Agent' || t.name === 'Task') && t.entry.item.k === 'tool' && !t.entry.item.agentId) out.push(id); return out; }

  private refresh(): void {
    for (const t of new Set([...this.tools.values(), ...this.background.values()])) this.showStatus(t);
    if (this.shell?.open) {
      const it = this.shell.entry.item as Of<'shell'>;
      const running = this.live.up && this.shell.entry.item.ts >= (this.live.since ?? 0);
      if (it.running !== running) { it.running = running; this.touch(this.shell.entry); }
    }
    if (!this.live.up && this.pending.length) this.dropPending(() => true);
  }

  private statusOf(t: Tool): ToolStatus {
    if (t.done && !t.bg) return t.status;
    if (t.lost || !this.live.up || t.entry.item.ts < (this.live.since ?? 0)) return 'interrupted';
    if (!t.bg && this.live.waiting && this.firstOpen() === t) return 'waiting';
    return 'running';
  }
  private firstOpen(): Tool | undefined { for (const t of this.tools.values()) if (!t.done && !t.lost) return t; return undefined; }
  private showStatus(t: Tool): void {
    const it = t.entry.item;
    if (it.k !== 'tool') return;
    const s = this.statusOf(t);
    if (it.status !== s) { it.status = s; this.touch(t.entry); }
  }

  private touch(e: Entry): void { this.dirty.set(e, true); }
  private add(item: Item, at: RecordLine): Entry {
    if (item.k !== 'thinking' && item.k !== 'turn' && item.k !== 'todo' && !(item.k === 'tool' && TASK_TOOLS.has(item.tool))) this.todo = undefined;
    const e: Entry = { item, file: at.file, offset: at.offset, seq: this.seq++ };
    this.apiError = undefined;
    this.touch(e);
    return e;
  }

  /* --------------------------------------------------------------- input */

  push(line: RecordLine): void {
    const r = line.rec;
    switch (r.type) {
      case 'user': case 'assistant': case 'attachment': case 'system': break;
      case 'queue-operation': this.queue(line); return;
      case 'permission-mode': this.setMode(str(r.permissionMode), line, `mode:${this.lastUuid || line.offset}:${str(r.permissionMode)}`); return;
      case 'continued-in': this.note(line, 'resumed', 'Continues in another session', `next:${str(r.continuedInSessionId) || line.offset}`); return;
      default: return;
    }
    if (r.isSidechain === true && !this.agent) return; // very old builds kept agents in the main file
    const ts = tsOf(r.timestamp);
    const info = this.info;
    info.records++;
    if (ts) {
      if (!info.firstTs || ts < info.firstTs) info.firstTs = ts;
      if (!info.lastTs || ts > info.lastTs) info.lastTs = ts;
      if (r.type !== 'attachment') this.lastTs = ts;
    }
    if (typeof r.cwd === 'string' && r.cwd) { this.cwd = r.cwd; info.cwd = r.cwd; }
    if (typeof r.gitBranch === 'string' && r.gitBranch) info.branch = r.gitBranch;
    if (r.type === 'user') this.user(line);
    else if (r.type === 'assistant') this.assistant(line);
    else if (r.type === 'attachment') this.attachment(line);
    else this.system(line);
    if (typeof r.uuid === 'string') this.lastUuid = r.uuid;
  }

  private idOf(line: RecordLine): string { return str(line.rec.uuid) || `at:${line.offset}`; }
  private tsFor(line: RecordLine): Ms { return tsOf(line.rec.timestamp) || this.lastTs; }

  private note(line: RecordLine, event: Of<'event'>['event'], text: string, id = this.idOf(line), model?: ModelRef): Entry {
    return this.add({ k: 'event', id, ts: this.tsFor(line), event, text: bounded(text, 2000), ...(model ? { model } : {}) }, line);
  }

  /* ----------------------------------------------------------- assistant */

  private assistant(line: RecordLine): void {
    const r = line.rec, m = obj(r.message), info = this.info;
    if (!m) return;
    const modelId = str(m.model), synthetic = modelId === '<synthetic>' || r.isApiErrorMessage === true;
    const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : arr(m.content);
    const msg = str(m.id), ts = this.tsFor(line);
    this.sawAnswer = true;
    if (this.lastPrompt) this.lastPrompt.answered = true;
    info.end = undefined;

    if (synthetic) {
      const text = content.map(b => uncut(str(obj(b)?.text))).join('\n').trim();
      if (!text || text === 'No response requested.') return;
      this.lose(); // an error answer ends whatever was open
      this.note(line, 'note', text);
      info.error = oneLine(text, 300);
      info.end = 'failed';
      return;
    }
    info.error = undefined;
    if (typeof r.effort === 'string') info.effort = r.effort;
    const model = this.cx.models.ref(modelId);
    if (model) this.sawModel(model, line);
    const u = obj(m.usage);
    if (u) {
      const context = (num(u.input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0);
      if (context > 0) info.contextTokens = context;
    }
    // Every call of an earlier message has its result before the next message begins.
    if (msg) for (const t of this.tools.values()) if (t.msg && t.msg !== msg && !t.lost) { t.lost = true; this.showStatus(t); }

    content.forEach((b, i) => {
      const block = obj(b);
      if (!block) return;
      const id = i === 0 ? this.idOf(line) : `${this.idOf(line)}.${i}`;
      switch (block.type) {
        case 'text': {
          const md = str(block.text);
          if (!md.trim()) break;
          this.add({ k: 'say', id, ts, md: textOf(md, this.caps.text), ...(model ? { model } : {}) }, line);
          info.lastText = oneLine(md, 400);
          if (m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence') info.end = 'done';
          break;
        }
        case 'thinking': case 'redacted_thinking': {
          const raw = str(block.thinking), text = uncut(raw);
          this.add({ k: 'thinking', id, ts, chars: cutLength(raw) ?? text.length, ...(text ? { text: textOf(raw, this.caps.thinking) } : {}), ...(model ? { model } : {}) }, line);
          break;
        }
        case 'tool_use': case 'server_tool_use': this.toolUse(block, line, msg); break;
        default: { // a tool the service ran itself: its result is in the answer
          const t = str(block.type).endsWith('tool_result') ? this.tools.get(str(block.tool_use_id)) : undefined;
          if (t) { this.tools.delete(str(block.tool_use_id)); this.result(t, block, line); }
        }
      }
    });
  }

  private sawModel(model: ModelRef, line: RecordLine): void {
    const before = this.model, info = this.info;
    this.model = model;
    info.model = model;
    if (info.models[0]?.id !== model.id) info.models = [model, ...info.models.filter(x => x.id !== model.id)].slice(0, 12);
    if (before && before.id !== model.id) this.note(line, 'model', `${model.label} answered from here`, `model:${this.idOf(line)}`, model);
  }

  /* --------------------------------------------------------------- tools */

  private toolUse(block: Rec, line: RecordLine, msg: string): void {
    const id = str(block.id), name = str(block.name) || 'tool';
    if (!id || this.tools.has(id)) return;
    const input = obj(block.input) ?? {};
    const info = this.info, ts = this.tsFor(line);
    info.toolCalls++;

    if (name === 'AskUserQuestion') {
      const questions = questionsOf(input.questions);
      info.lastAction = 'Asked you';
      const entry = this.add({ k: 'question', id, ts, questions }, line);
      this.tools.set(id, { entry, name, input: {}, msg, done: false, lost: false, status: 'running', question: true });
      this.adopt(id);
      return;
    }

    const { title, arg } = describeTool(name, input);
    info.lastAction = oneLine(title, 200);
    const files = this.inputFiles(name, input);
    const item: ToolItem = {
      k: 'tool', id, ts, tool: own(name), title: own(title), arg: bounded(arg, this.caps.arg), status: 'running',
      inputHead: inputText(name, input, this.caps.input), outputHead: '', outputLines: 0, truncated: false, media: [], files,
      ...(input.run_in_background === true ? { background: true } : {}),
    };
    const entry = this.add(item, line);
    const t: Tool = { entry, name, input, cwd: this.cwd, msg, done: false, lost: false, status: 'running', question: false };
    if (this.cx.extras) setExtra(item, { cwd: this.cwd, input, touches: [] });
    if (name === 'TodoWrite') this.todoWrite(input, entry, line);
    if (name === 'StructuredOutput' || name === 'SubagentHandback') info.report = name === 'SubagentHandback' ? oneLine(str(input.message), 4000) : own(cutAt(JSON.stringify(input, (_k, v: unknown) => (typeof v === 'string' ? uncut(v) : v)), 4000));
    this.tools.set(id, t);
    item.status = this.statusOf(t);
    this.adopt(id);
  }

  /** A result that was read before its call. */
  private adopt(id: string): void {
    const early = this.orphans.get(id);
    if (!early) return;
    this.orphans.delete(id);
    this.results(early);
  }

  private abs(p: string, cwd = this.cwd): string { return own(resolvePath(uncut(p), cwd, this.cx.home)); }
  private inputFiles(name: string, input: Rec): string[] {
    const p = name === 'NotebookEdit' ? str(input.notebook_path) : name === 'Read' || name === 'Edit' || name === 'MultiEdit' || name === 'Write' ? str(input.file_path) : '';
    if (p) return [this.abs(p)];
    if (name === 'SendUserFile') return arr(input.files).map(str).filter(Boolean).slice(0, 50).map(f => this.abs(f));
    return [];
  }

  private results(line: RecordLine): void {
    for (const b of arr(obj(line.rec.message)?.content)) {
      const block = obj(b);
      if (block?.type !== 'tool_result') continue;
      const id = str(block.tool_use_id), t = this.tools.get(id);
      if (t) {
        this.tools.delete(id);
        this.result(t, block, line);
        if (this.live.waiting) this.refresh(); // the prompt is now for the next one
      } else if (id) {
        this.orphans.set(id, line);
        if (this.orphans.size > MAX_ORPHANS) this.orphans.delete(this.orphans.keys().next().value!);
      }
    }
  }

  private result(t: Tool, block: Rec, line: RecordLine): void {
    const r = line.rec, info = this.info, caps = this.caps;
    const ur: unknown = r.toolUseResult, res = obj(ur);
    t.done = true; t.lost = false;
    this.refused = /^User rejected tool use/.test(str(ur)) || r.toolDenialKind === 'user-rejected';
    if (info.end !== 'failed') info.end = undefined;
    const text = resultText(block.content);
    const endTs = tsOf(r.timestamp) || this.lastTs;

    if (t.question) {
      const it = t.entry.item as Of<'question'>;
      const answers = answersOf(it.questions, res, text);
      if (answers) it.answers = answers;
      this.touch(t.entry);
      return;
    }

    const it = t.entry.item as ToolItem;
    const denial = str(r.toolDenialKind);
    const failed = block.is_error === true || text.startsWith('<tool_use_error>');
    const refused = denial === 'user-rejected' || /^User rejected tool use/.test(str(ur)) || (failed && /^The user doesn't want to (?:proceed|take this action)/.test(text));
    const broken = res?.interrupted === true || denial === 'interrupted' || denial === 'cancelled' || (failed && /^\[Request interrupted by user/.test(text.trim()));
    t.status = refused || broken ? 'interrupted' : failed ? 'error' : 'ok';
    it.durMs = Math.max(0, endTs - it.ts);

    // Output. The main thread keeps stdout and stderr apart; an agent's file has only the text the model saw.
    const persisted = persistedOutput(text);
    let out: string;
    if (t.name === 'Bash' && res && typeof res.stdout === 'string' && !failed) {
      const so = str(res.stdout), se = str(res.stderr);
      out = uncut(so) || uncut(se) ? [uncut(so), uncut(se)].filter(s => s.trim()).join('\n') : persisted?.preview ?? text;
    } else out = persisted?.preview ?? uncut(text);
    out = stripReminders(out);
    if (/^\((?:Bash|Tool|Command)[^()\n]*completed with no output\)$/.test(out.trim())) out = '';
    if (t.name === 'Agent' || t.name === 'Task') out = agentReport(out);
    if (!failed && LAUNCHED.test(out)) out = '';
    const head = headOf(failed ? errorText(out) : out, failed ? caps.output * 1.5 : caps.output, failed ? caps.errorLines : caps.lines);
    it.outputHead = head.text;
    it.outputLines = head.lines;
    it.truncated = head.truncated || !!persisted || cutLength(text) !== undefined;
    if (refused) it.error = str(r.userFeedback) ? `You said no: ${oneLine(str(r.userFeedback), 400)}` : 'You said no';
    else if (broken) it.error = 'Interrupted';
    else if (failed) it.error = errorLine(errorText(out)) || 'Failed';

    // Better words once the result is known.
    const named = describeTool(t.name, t.input, res);
    it.title = own(named.title);
    if (t.name === 'Workflow' && named.arg) it.arg = bounded(named.arg, caps.arg);
    if (t.name === 'Write' && /^File created/.test(text)) it.title = own(it.title.replace(/^Wrote /, 'Created '));

    const touches: Touch[] = [];
    if (t.status === 'ok') {
      this.images(t, block, res, line, it);
      this.edits(t, res, text, it, touches);
      this.startedBy(t, res, text, it);
      const pr = openedPr(t.name, t.input, out || text) ?? recordedPr(res);
      if (pr) it.pr = pr;
      if (TASK_TOOLS.has(t.name)) this.taskResult(t, res, text, line);
      if (t.name === 'TaskStop' || t.name === 'KillShell') this.endBackground([str(t.input.task_id), str(t.input.shell_id)], 'interrupted', endTs);
      if (t.name === 'StructuredOutput' || t.name === 'SubagentHandback') info.end = 'done';
    } else it.files = [];

    if (this.cx.extras) setExtra(it, { cwd: t.cwd, input: t.input, output: out, endTs, touches, ...(t.name === 'Workflow' && res ? { run: { name: oneLine(str(res.workflowName), 120) || undefined, script: str(res.scriptPath) || undefined, summary: oneLine(str(res.summary), 400) || undefined } } : {}) });
    t.input = {};
    if (!t.bg) it.status = t.status; else this.showStatus(t);
    this.touch(t.entry);
  }

  /** Image blocks of a result, by place in the file. */
  private images(t: Tool, block: Rec, res: Rec | undefined, line: RecordLine, it: ToolItem): void {
    const content = arr(block.content);
    let index = 0;
    for (const b of arr(obj(line.rec.message)?.content)) { // blocks of other results in the same line come first
      if (b === block) break;
      index += arr(obj(b)?.content).filter(x => obj(x)?.type === 'image').length;
    }
    const path = t.name === 'Read' ? this.abs(str(t.input.file_path), t.cwd) : undefined;
    for (const b of content) {
      const img = obj(b);
      if (img?.type !== 'image') continue;
      const ref = this.block(img, line, index++, { name: path ? base(path) : `Image ${it.media.length + 1}`, how: 'read', itemId: it.id });
      if (!ref) continue;
      if (path) ref.path = path;
      if (!ref.w) {
        const d = obj(obj(res?.file)?.dimensions);
        const w = num(d?.displayWidth), h = num(d?.displayHeight);
        if (w && h) { ref.w = w; ref.h = h; }
      }
      it.media.push(ref);
      this.lastImage = { ref, entry: t.entry };
    }
  }

  private block(img: Rec, line: RecordLine, index: number, o: { name: string; how: MediaRef['how']; itemId: string }): MediaRef | undefined {
    const src = obj(img.source), data = str(src?.data);
    if (src?.type !== 'base64' || !data) return undefined;
    const mime = str(src.media_type) || 'image/png';
    const full = cutLength(data), head = uncut(data);
    const bytes = full === undefined ? Buffer.byteLength(head, 'base64') : Math.floor((full * 3) / 4);
    const ref = this.cx.media.block({ file: line.file, line: 0, offset: line.offset, length: line.length, index, mime: own(mime), name: own(o.name), ts: this.tsFor(line), source: this.cx.source, itemId: o.itemId, how: o.how, bytes });
    const size = imageSize(Buffer.from(head.slice(0, 1400), 'base64'));
    if (size) { ref.w = size.w; ref.h = size.h; }
    return ref;
  }

  private show(path: string, cwd: string | undefined): string { return own(displayPath(path, { home: this.cx.home, cwd })); }

  private makeDiff(path: string, cwd: string | undefined, hunks: DiffHunk[], o: { add?: number; del?: number; created?: boolean; truncated?: boolean } = {}): Diff {
    const n = countDiff(hunks), c = capHunks(hunks, this.caps);
    return { path, display: this.show(path, cwd), add: o.add ?? n.add, del: o.del ?? n.del, hunks: c.hunks, ...(o.created ? { created: true } : {}), ...(c.truncated || o.truncated ? { truncated: true } : {}) };
  }

  /** What a call changed on disk. */
  private edits(t: Tool, res: Rec | undefined, text: string, it: ToolItem, touches: Touch[]): void {
    const cwd = t.cwd, input = t.input;
    const path = it.files[0];
    switch (t.name) {
      case 'Read': if (path) touches.push({ path, op: 'read', add: 0, del: 0 }); return;
      case 'Edit': case 'MultiEdit': case 'NotebookEdit': {
        if (!path) return;
        const patch = patchHunks(res?.structuredPatch);
        const pairs = t.name === 'MultiEdit' ? arr(input.edits).map(e => obj(e) ?? {}) : [t.name === 'NotebookEdit' ? { old_string: input.edit_mode === 'insert' ? '' : str(res?.old_source), new_string: input.edit_mode === 'delete' ? '' : input.new_source } : input];
        const hunks = patch.length ? patch : pairs.map(e => diffText(uncut(str(e.old_string)), uncut(str(e.new_string)))).filter(h => h.lines.some(l => l[0] !== ' '));
        it.diff = this.makeDiff(path, cwd, hunks, { truncated: pairs.some(e => cutLength(str(e.old_string)) !== undefined || cutLength(str(e.new_string)) !== undefined) && !patch.length });
        touches.push({ path, op: 'edit', add: it.diff.add, del: it.diff.del });
        return;
      }
      case 'Write': {
        if (!path) return;
        const created = res ? res.type === 'create' : /^File created/.test(text);
        const patch = patchHunks(res?.structuredPatch);
        if (patch.length && !created) it.diff = this.makeDiff(path, cwd, patch);
        else {
          // `content` in the result can be longer than what the model sent.
          const raw = str(res?.content) || str(input.content), lines = contentLines(uncut(raw));
          it.diff = this.makeDiff(path, cwd, lines.length ? [{ oldStart: 0, newStart: 1, lines: lines.map(l => `+${l}`) }] : [], { add: lines.length, created, truncated: cutLength(raw) !== undefined });
        }
        touches.push({ path, op: created ? 'create' : 'write', add: it.diff.add, del: it.diff.del });
        if (this.cx.media.isImagePath(path)) it.media.push(this.cx.media.file({ path, ts: it.ts + (it.durMs ?? 0), source: this.cx.source, itemId: it.id, how: 'written' }));
        return;
      }
      case 'SendUserFile': {
        const sent = arr(res?.attachments).map(a => obj(a)).filter((a): a is Rec => !!a && !!str(a.path));
        const files = sent.length ? sent.map(a => ({ path: this.abs(str(a.path), cwd), image: a.isImage === true, bytes: num(a.size) })) : it.files.map(p => ({ path: p, image: this.cx.media.isImagePath(p), bytes: undefined }));
        it.files = files.map(f => f.path);
        const caption = bounded(str(input.caption).trim(), this.caps.arg);
        it.sent = { ...(caption ? { caption } : {}), files: files.map(f => ({ path: f.path, ...(f.bytes !== undefined ? { bytes: f.bytes } : {}) })) };
        for (const f of files) if (f.image || this.cx.media.isImagePath(f.path)) it.media.push(this.cx.media.file({ path: f.path, ts: it.ts + (it.durMs ?? 0), source: this.cx.source, itemId: it.id, how: 'sent' }));
        return;
      }
    }
    const bed = obj(res?.bashEditDiff);
    if (!bed || bed.shared === true) return; // shared: other agents were writing too
    for (const f of arr(bed.files)) {
      const o = obj(f), p = str(o?.filePath);
      if (!o || !p) continue;
      const path = this.abs(p, cwd), hunks = patchHunks(o.hunks), n = countDiff(hunks);
      touches.push({ path, op: o.created === true ? 'create' : o.deleted === true ? 'delete' : 'shell', add: n.add, del: n.del });
      it.files.push(path);
      if (!it.diff) it.diff = this.makeDiff(path, cwd, hunks, { created: o.created === true });
    }
    for (const c of arr(bed.changedFiles)) {
      if (typeof c !== 'string' || !c) continue;
      const path = this.abs(c, cwd);
      if (it.files.includes(path)) continue;
      it.files.push(path);
      touches.push({ path, op: 'shell', add: 0, del: 0 });
    }
  }

  /** Agents, workflows and commands a call started. What it left running keeps the item running until its notice. */
  private startedBy(t: Tool, res: Rec | undefined, text: string, it: ToolItem): void {
    const left: string[] = [];
    if (t.name === 'Agent' || t.name === 'Task') {
      const id = str(res?.agentId) || /\bagentId:\s*([A-Za-z0-9_-]{4,64})/.exec(text)?.[1] || '';
      if (id) { it.agentId = own(id); this.agentNames.set(id, it.title); }
      const async = res ? res.isAsync === true || res.status === 'async_launched' : /^Async agent launched/.test(text);
      if (async) { it.background = true; if (id) left.push(id); }
      else if (res && num(res.totalDurationMs)) it.durMs = num(res.totalDurationMs);
      if (res?.status === 'failed' || res?.status === 'error') t.status = 'error';
    } else if (t.name === 'Workflow') {
      const id = str(res?.runId) || /\bRun ID:\s*(wf_[A-Za-z0-9_-]+)/.exec(text)?.[1] || /\/(wf_[A-Za-z0-9_-]+)(?:[\s/]|$)/.exec(text)?.[1] || '';
      if (id) it.workflowId = own(id);
      it.background = true;
      const task = str(res?.taskId) || /\bTask ID:\s*([A-Za-z0-9_-]+)/.exec(text)?.[1] || '';
      if (id || task) left.push(...[id, task].filter(Boolean));
    } else if (t.name === 'Bash' || t.name === 'Monitor') {
      const id = str(res?.backgroundTaskId) || (t.name === 'Monitor' ? str(res?.taskId) : '') || (it.background || t.name === 'Monitor' ? /\b(?:with ID|task|Task ID)[: ]+([a-z0-9]{6,20})\b/.exec(text)?.[1] ?? '' : '');
      if (id) { it.background = true; left.push(id); }
    }
    if (!left.length) return;
    // A workflow can be resumed under the same run id: the later call owns it.
    t.bg = [it.id, ...left.map(own)];
    delete it.durMs;
    for (const k of t.bg) {
      const older = this.background.get(k);
      if (older && older !== t) this.settle(older, 'interrupted');
      this.background.set(k, t);
    }
  }

  private settle(t: Tool, status: ToolStatus, ts?: Ms): void {
    if (!t.bg) return;
    for (const k of t.bg) if (this.background.get(k) === t) this.background.delete(k);
    t.bg = undefined;
    t.status = status;
    const it = t.entry.item as ToolItem;
    it.status = status;
    if (ts && ts >= it.ts) it.durMs = ts - it.ts;
    this.touch(t.entry);
  }
  private endBackground(ids: string[], status: ToolStatus, ts?: Ms, said: { error?: string; output?: string } = {}): Tool | undefined {
    for (const id of ids) {
      const t = id ? this.background.get(id) : undefined;
      if (!t) continue;
      const it = t.entry.item as ToolItem;
      if (said.error && status === 'error') it.error = oneLine(said.error, 300);
      if (said.output && !it.outputHead) { const h = headOf(said.output, this.caps.output, this.caps.lines); it.outputHead = h.text; it.outputLines = h.lines; it.truncated = h.truncated; }
      this.settle(t, status, ts);
      return t;
    }
    return undefined;
  }

  /** Open calls will not get a result any more. A late result still corrects this. */
  private lose(): void {
    for (const t of this.tools.values()) if (!t.lost) { t.lost = true; this.showStatus(t); }
    if (this.shell?.open) { this.shell.open = false; const it = this.shell.entry.item as Of<'shell'>; if (it.running) { it.running = false; this.touch(this.shell.entry); } }
  }

  /* --------------------------------------------------------------- tasks */

  private todoWrite(input: Rec, tool: Entry, line: RecordLine): void {
    this.list.clear();
    arr(input.todos).forEach((x, i) => { const o = obj(x); if (o) this.list.set(String(i), { text: oneLine(str(o.content) || str(o.subject), 300), state: taskState(str(o.status)) }); });
    this.showTodo(tool.item.id, line);
  }
  private taskResult(t: Tool, res: Rec | undefined, text: string, line: RecordLine): void {
    if (t.name === 'TodoWrite') return;
    if (t.name === 'TaskCreate') {
      const task = obj(res?.task);
      const id = str(task?.id) || /Task #(\w+)/.exec(text)?.[1] || '';
      if (!id) return;
      this.list.set(id, { text: oneLine(str(task?.subject) || uncut(str(t.input.subject)), 300), state: 'todo' });
    } else {
      const id = str(res?.taskId) || str(t.input.taskId) || /task #(\w+)/.exec(text)?.[1] || '';
      if (!id) return;
      const to = str(obj(res?.statusChange)?.to) || str(t.input.status);
      if (!this.list.has(id)) {
        for (const k of this.cx.tasks?.() ?? []) {
          if (this.list.has(k.id) || k.status === 'deleted' || (k.id !== id && !this.cx.listTasks)) continue;
          this.list.set(k.id, { text: oneLine(k.subject, 300), state: taskState(k.status) });
        }
        if (!this.list.has(id)) this.list.set(id, { text: `Task ${id}`, state: 'todo' });
      }
      const row = this.list.get(id)!;
      if (str(t.input.subject)) row.text = oneLine(uncut(str(t.input.subject)), 300);
      if (/^delet/.test(to)) this.list.delete(id);
      else if (to) row.state = taskState(to);
      const it = t.entry.item as ToolItem;
      if (to === 'completed') it.title = own(`Finished: ${row.text}`);
      else if (to === 'in_progress') it.title = own(`Started: ${row.text}`);
      it.arg = row.text;
    }
    this.showTodo(t.entry.item.id, line);
  }
  /** One list for a run of task calls, at the first of them. */
  private showTodo(toolId: string, line: RecordLine): void {
    const items = [...this.list.values()].map(x => ({ ...x }));
    if (this.todo) { (this.todo.item as Of<'todo'>).items = items; this.touch(this.todo); return; }
    this.todo = this.add({ k: 'todo', id: `todo:${toolId}`, ts: this.tsFor(line), items }, line);
  }

  /* ---------------------------------------------------------------- user */

  private user(line: RecordLine): void {
    const r = line.rec, content: unknown = obj(r.message)?.content;
    if (Array.isArray(content) && content.some(b => obj(b)?.type === 'tool_result')) { this.results(line); return; }
    if (r.isCompactSummary === true) return;
    const raw = joined(content), origin = obj(r.origin), kind = str(origin?.kind);
    const what = wrapping(raw, kind === 'human');

    if (what === 'interrupted') {
      this.lose();
      this.info.end = 'interrupted';
      this.note(line, 'interrupted', this.agent ? 'Stopped' : this.refused ? 'You said no' : 'You interrupted');
      this.refused = false;
      return;
    }
    if (kind === 'peer') { this.peer(line, origin!); return; }
    if (kind === 'task-notification' || what === 'notice') { this.startTurn(); this.notice(raw, line); return; }
    if (kind === 'auto-continuation') { this.startTurn(); this.note(line, 'resumed', 'Continued by itself'); return; }
    if (kind === 'coordinator') { this.startTurn(); this.note(line, 'note', `Message: ${oneLine(str(origin!.body) || ownWords(content), 1500)}`); return; }
    if (r.isMeta === true) { this.unqueued(raw); this.imageNotes(content); return; } // a scheduled task or wakeup comes out of the queue like this
    if (what === 'bash-input') {
      this.startTurn();
      const cmd = between(raw, 'bash-input');
      this.shell = { open: true, entry: this.add({ k: 'shell', id: this.idOf(line), ts: this.tsFor(line), cmd: bounded(cmd, this.caps.arg), stdout: '', stderr: '', running: this.live.up && this.tsFor(line) >= (this.live.since ?? 0), truncated: false }, line) };
      this.prompted(line, cmd);
      return;
    }
    if (what === 'bash-output') { this.shellOutput(raw); return; }
    if (what === 'command') { this.slash(raw, line); return; }
    if (what === 'command-output') { this.commandOutput(raw, line); return; }
    if (!kind && typeof content === 'string' && BARE_COMMAND.test(content)) { this.startTurn(); this.delivered(content, false, str(r.promptSource)); this.command = this.note(line, 'command', content.trim()); return; }
    this.said(line, content);
  }

  /** Something new begins: calls still open will not be answered. */
  private startTurn(): void { this.lose(); this.info.end = undefined; }

  private prompted(line: RecordLine, text: string): void {
    const r = line.rec, info = this.info;
    if (!info.prompt && text.trim()) info.prompt = oneLine(text, 400);
    if (this.agent) return;
    // Two prompts under one parent: the first was withdrawn (Esc before an answer, or a rewind). Everything from it up to here goes.
    const parent = typeof r.parentUuid === 'string' ? r.parentUuid : '';
    const before = this.prompts.get(parent);
    if (before && before.file === line.file && before.offset < line.offset && (parent || !before.answered)) this.dropped.push({ file: line.file, from: before.offset, to: line.offset });
    const me = { file: line.file, offset: line.offset, answered: false };
    this.prompts.set(parent, me);
    this.lastPrompt = me;
  }

  private said(line: RecordLine, content: unknown): void {
    const r = line.rec;
    let text = ownWords(content);
    const blocks = arr(content).map(b => obj(b)).filter((b): b is Rec => b?.type === 'image');
    if (!text.trim() && !blocks.length) return;

    if (this.agent && !this.sawAnswer) {
      const h = unwrapHarness(text);
      if (h.kind === 'request') { if (h.text) this.note(line, 'note', `Started for: ${oneLine(pastedParts(stripReminders(h.text)).text, 600)}`); return; }
      text = h.text;
    }
    this.startTurn();
    this.taken = 0;
    this.compaction = undefined;
    this.delivered(text, blocks.length > 0, str(r.promptSource));
    const before = this.mode;
    if (typeof r.permissionMode === 'string') this.setMode(r.permissionMode, line, `mode:${this.idOf(line)}:${r.permissionMode}`, before === undefined);
    this.prompted(line, text);
    this.say(line, text, blocks, arr(r.imagePasteIds), this.tsFor(line));
  }

  private say(line: RecordLine, text: string, images: Rec[], pasteIds: unknown[], ts: Ms): Entry {
    const id = this.idOf(line);
    const { text: shown, pasted } = pastedParts(text);
    const media: MediaRef[] = [], told = [...new Set(Array.from(text.matchAll(/\[Image #(\d{1,6})\]/g), m => Number(m[1])))]; // a queued message does not say its numbers apart
    images.forEach((img, i) => {
      const n = num(pasteIds[i]) ?? (told.length === images.length ? told[i]! : i + 1);
      const ref = this.block(img, line, i, { name: `Image ${n}`, how: 'pasted', itemId: id });
      if (ref) media.push(ref);
    });
    const entry = this.add({
      k: 'user', id, ts, text: textOf(trimmed(shown), this.caps.text), media,
      ...(pasted.length ? { pasted: pasted.map(p => ({ id: own(p.id), lines: p.lines, head: p.head })) } : {}),
    }, line);
    this.lastUser = { entry, images: media.length };
    return entry;
  }

  /** `isMeta` records say where pasted images came from and how large a picture that was read really is. */
  private imageNotes(content: unknown): void {
    const texts = typeof content === 'string' ? [content] : arr(content).map(b => str(obj(b)?.text));
    let k = 0;
    for (const t of texts) {
      if (!t.includes('[Image:')) continue;
      for (const m of t.matchAll(/\[Image: source: ([^\]\n]+)\]/g)) {
        const u = this.lastUser?.entry.item;
        const ref = u?.k === 'user' ? u.media[k++] : undefined;
        if (ref && !ref.path) { ref.path = own(m[1]!); this.touch(this.lastUser!.entry); }
      }
      const d = /\[Image: original \d+x\d+, displayed at (\d+)x(\d+)/.exec(t);
      const li = this.lastImage;
      if (d && li && !li.ref.w) { li.ref.w = Number(d[1]); li.ref.h = Number(d[2]); this.touch(li.entry); }
    }
  }

  private shellOutput(raw: string): void {
    const s = this.shell;
    if (!s?.open) return;
    s.open = false;
    const it = s.entry.item as Of<'shell'>;
    const so = headOf(between(raw, 'bash-stdout'), this.caps.shell, 200), se = headOf(between(raw, 'bash-stderr'), this.caps.shell, 200);
    it.stdout = so.text; it.stderr = se.text; it.running = false;
    it.truncated = so.truncated || se.truncated || cutLength(raw) !== undefined;
    this.touch(s.entry);
  }

  private slash(raw: string, line: RecordLine): void {
    const c = commandParts(raw);
    if (!c) return;
    this.startTurn();
    const full = c.args ? `${c.name} ${c.args}` : c.name;
    this.delivered(full, false, '');
    this.command = this.longCommand = undefined;
    if (c.args.length > COMMAND_LINE || c.args.includes('\n')) { // a request of its own, not a switch: the person's words, whole
      this.longCommand = { id: this.idOf(line), name: c.name };
      this.compaction = undefined;
      this.say(line, full, [], [], this.tsFor(line));
    } else this.command = this.note(line, 'command', oneLine(full, 400));
  }
  private commandOutput(raw: string, line: RecordLine): void {
    const out = clean(between(raw, 'local-command-stdout') || between(raw, 'local-command-stderr')).trim();
    if (!out) return;
    const long = this.longCommand;
    if (long) { this.longCommand = undefined; this.command = this.note(line, 'command', long.name, `${long.id}:out`); }
    const e = this.command;
    if (!e) return;
    const it = e.item as Of<'event'>;
    if (!it.text.includes('\n')) { it.text = own(`${it.text}\n${cutAt(out, 1500)}`); this.touch(e); }
  }

  private peer(line: RecordLine, origin: Rec, turn = true): void {
    if (turn) this.startTurn();
    const from = str(origin.senderTaskId) || str(origin.from);
    const body = str(origin.body);
    if (origin.handback === true) {
      this.reported.add(from);
      const t = this.endBackground([from, str(origin.from)], 'ok', this.tsFor(line), { output: body });
      const who = (t?.entry.item as ToolItem | undefined)?.title ?? this.agentNames.get(from) ?? str(origin.name);
      this.note(line, 'note', who ? `${oneLine(who, 120)} reported back` : 'An agent reported back');
      return;
    }
    const agentId = str(origin.senderTaskId), pid = Number(origin.verifiedPeerPid), said = str(origin.name);
    const name = this.agentNames.get(from) ?? (said === from ? '' : said); // an agent without a name goes by its id
    this.add({
      k: 'event', id: this.idOf(line), ts: this.tsFor(line), event: 'message', text: firstSentence(body),
      from: { name: oneLine(name, 80), ...(agentId ? { agentId: own(agentId) } : Number.isInteger(pid) && pid > 0 ? { pid } : {}) },
    }, line);
  }

  private notice(raw: string, line: RecordLine): void {
    const n = parseNotice(uncut(raw));
    if (!n) return;
    this.applyNotice(n, this.tsFor(line));
    if (n.status === 'completed' && n.taskId && this.reported.delete(n.taskId)) return; // its report was shown already
    const text = n.summary ?? n.event ?? 'Something in the background ended';
    this.note(line, 'note', oneLine(text, 400));
  }
  /** Also used for notices found by looking ahead. */
  applyNotice(n: Notice, ts: Ms): void {
    if (!n.status && n.event) return; // a running monitor said something
    const status: ToolStatus = n.status === 'failed' || n.status === 'error' ? 'error' : n.status === 'completed' ? 'ok' : 'interrupted';
    this.endBackground([n.toolUseId ?? '', n.taskId ?? ''], status, ts, { error: n.summary, output: n.result && !/report was delivered/.test(n.result) ? n.result : undefined });
  }

  /* --------------------------------------------------------------- queue */

  private queue(line: RecordLine): void {
    const r = line.rec, content = typeof r.content === 'string' && r.content ? uncut(r.content) : null;
    const ts = tsOf(r.timestamp) || this.lastTs;
    const n = content ? parseNotice(content) : null;
    const sent = content ? /^\s*<(agent-message|cross-session-message)\b/.exec(content)?.[1] : undefined;
    if (n || (sent && (content!.includes(`</${sent}>`) || cutLength(str(r.content)) !== undefined))) {
      // The moment it ended. Most of these belong to agents and name nothing this source started.
      if (n && r.operation === 'enqueue') this.applyNotice(n, ts);
      return;
    }
    switch (r.operation) {
      case 'enqueue': {
        const id = `q:${line.offset}`;
        const { text } = pastedParts(content ?? '');
        const entry = this.add({ k: 'user', id, ts, text: content === null ? '[Image]' : textOf(trimmed(text), this.caps.text), media: [], queued: true }, line);
        this.pending.push({ id, text: content, ts, entry });
        return;
      }
      case 'remove': {
        this.removeTs = ts;
        const p = this.pending.find(x => x.text === content) ?? this.pending.find(x => x.text === null);
        if (p) this.dropPending(x => x === p);
        if (r.reason === 'absorbed_mid_turn') this.taken++;
        return;
      }
      case 'popAll': {
        const p = this.pending.find(x => x.text === content);
        this.dropPending(p ? x => x === p : () => true);
      }
    }
  }
  private dropPending(which: (p: Pending) => boolean): void {
    for (const p of this.pending) if (which(p)) { this.dirty.delete(p.entry); this.removed.push(p.id); }
    this.pending = this.pending.filter(p => !which(p));
  }
  /** What left the queue without being the person's (a scheduled task, a wakeup): only its own entry goes. */
  private unqueued(text: string): void {
    const t = text.trim(), p = t ? this.pending.find(x => x.text !== null && x.text.trim() === t) : undefined;
    if (p) this.dropPending(x => x === p);
  }
  /** A message arrived that may be one of those that were waiting. */
  private delivered(text: string, image: boolean, source: string): void {
    if (!this.pending.length) return;
    const t = text.trim();
    const p = this.pending.find(x => x.text !== null && x.text.trim() === t) ?? (image ? this.pending.find(x => x.text === null) : undefined) ?? (source === 'queued' ? this.pending[0] : undefined);
    if (p) this.dropPending(x => x === p);
    if (source === 'typed' || source === 'suggestion_accepted') this.dropPending(() => true); // lost when a process died
  }

  /* --------------------------------------------------------- attachments */

  private attachment(line: RecordLine): void {
    const a = obj(line.rec.attachment);
    if (!a) return;
    switch (a.type) {
      case 'queued_command': {
        const origin = str(obj(a.origin)?.kind), prompt: unknown = a.prompt;
        const text = ownWords(prompt);
        if (a.commandMode === 'task-notification' || origin === 'task-notification' || (origin !== 'human' && parseNotice(text))) { this.notice(text, line); return; }
        if (origin === 'peer') { this.peer(line, obj(a.origin)!, false); return; }
        if (origin === 'coordinator' || origin === 'auto-continuation') { this.note(line, 'note', oneLine(str(obj(a.origin)?.body) || text, 1500)); return; }
        if ((origin && origin !== 'human') || (a.isMeta === true && origin !== 'human')) return;
        const images = arr(prompt).map(b => obj(b)).filter((b): b is Rec => b?.type === 'image');
        if (!text.trim() && !images.length) return;
        if (this.taken > 0) this.taken--; else this.delivered(text, images.length > 0, '');
        // Both times in the record are when it was typed; it was read when it was taken from the queue.
        const ts = Math.max(tsOf(line.rec.timestamp), this.removeTs, this.lastTs);
        this.say(line, text, images, [], ts);
        return;
      }
      case 'model': {
        const id = obj(a.identity);
        this.cx.models.note(str(id?.modelId) || undefined, str(id?.marketingName) || undefined);
        return;
      }
      case 'file': {
        const u = this.lastUser?.entry, it = u?.item, path = str(a.filename);
        if (!u || it?.k !== 'user' || !path || this.compaction) return;
        const c = obj(a.content), f = obj(c?.file);
        if (c?.type === 'image' && str(f?.base64)) {
          const p = this.abs(path);
          const ref = this.block({ source: { type: 'base64', media_type: str(f!.type), data: f!.base64 } }, line, 0, { name: base(p), how: 'sent', itemId: it.id });
          if (ref) { ref.path = p; it.media.push(ref); this.touch(u); }
        }
        return;
      }
      case 'task_status': { // what had ended by the time of a compaction
        const st = str(a.status);
        if (str(a.taskId) && /^(?:completed|failed|killed|stopped)$/.test(st)) this.applyNotice({ taskId: str(a.taskId), status: st }, this.tsFor(line));
        return;
      }
      case 'structured_output': this.info.report = own(cutAt(JSON.stringify(a.data ?? null, (_k, v: unknown) => (typeof v === 'string' ? uncut(v) : v)) ?? '', 4000)); this.info.end = 'done'; return;
      case 'hook_system_message': { const t = str(a.content).trim(); if (t) this.note(line, 'note', oneLine(t, 600)); return; }
      default:
    }
  }

  /* -------------------------------------------------------------- system */

  private system(line: RecordLine): void {
    const r = line.rec, text = str(r.content);
    switch (r.subtype) {
      case 'turn_duration': {
        this.lose();
        const durMs = num(r.durationMs);
        if (durMs !== undefined) this.add({ k: 'turn', id: this.idOf(line), ts: this.tsFor(line), durMs }, line);
        if (this.info.end === undefined && !this.agent) this.info.end = 'done';
        return;
      }
      case 'compact_boundary': {
        const m = obj(r.compactMetadata), pre = num(m?.preTokens), post = num(m?.postTokens);
        const k = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
        this.lose();
        this.compaction = this.note(line, 'compact', `${m?.trigger === 'manual' ? 'You compacted the conversation' : 'Conversation compacted'}${pre && post ? `, ${k(pre)} to ${k(post)} tokens` : ''}`);
        return;
      }
      case 'local_command': {
        const start = text.trimStart();
        if (start.startsWith('<command-name>') || start.startsWith('<command-message>')) this.slash(text, line);
        else if (start.startsWith('<local-command-')) this.commandOutput(text, line);
        return;
      }
      case 'model_fallback': case 'model_refusal_fallback': case 'model_consent_fallback': {
        const to = this.cx.models.ref(str(r.fallbackModel));
        this.note(line, 'model', oneLine(text, 400) || `${to?.label ?? 'Another model'} answered from here`, this.idOf(line), to);
        if (to) { this.model = to; this.info.model = to; }
        return;
      }
      case 'api_error': {
        const n = num(r.retryAttempt), max = num(r.maxRetries);
        const text = `Claude could not be reached${n && max ? `, try ${n} of ${max}` : ''}`;
        if (this.apiError) { (this.apiError.item as Of<'event'>).text = text; this.touch(this.apiError); } // one line for a row of tries
        else this.apiError = this.note(line, 'note', text);
        return;
      }
      case 'away_summary': case 'informational': case 'scheduled_task_fire': case 'agents_killed': case 'turn_preempted': case 'memory_saved':
        if (text.trim()) this.note(line, 'note', oneLine(text, 1500));
        return;
      default: // bridge_status, stop_hook_summary, whatever comes
    }
  }

  private setMode(mode: string, line: RecordLine, id: string, quiet = false): void {
    if (!mode || mode === this.mode) return;
    const before = this.mode;
    this.mode = mode;
    if (before !== undefined && !quiet) this.note(line, 'mode', MODE_TEXT[mode] ?? `${capital(words(mode))} mode`, id);
  }
}

/* ------------------------------------------------------------------ pieces */

function textOf(s: string, max: number): string {
  const whole = uncut(s), cut = whole.length < s.length;
  if (whole.length <= max && !cut) return cleanProse(whole);
  return `${cutAt(cleanProse(whole), max)}…`;
}
/** Without the empty lines around it. The first line keeps its indentation. */
const trimmed = (s: string): string => s.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd();
/** Prose keeps what the writer typed; only what a terminal would act on goes. */
const cleanProse = (s: string): string => own(clean(s.includes('\r') ? s.replace(/\r\n?/g, '\n') : s));

function between(raw: string, tag: string): string {
  const open = `<${tag}>`, i = raw.indexOf(open);
  if (i < 0) return '';
  const j = raw.lastIndexOf(`</${tag}>`);
  return j < 0 ? uncut(raw.slice(i + open.length)) : raw.slice(i + open.length, j);
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return arr(content).map(b => {
    const o = obj(b);
    return o?.type === 'text' ? str(o.text) : o?.type === 'tool_reference' ? str(o.tool_name) || str(o.name) : '';
  }).filter(Boolean).join('\n');
}
/** Text of a tool result block, whole. */
export const resultTextOf = resultText;

function errorText(s: string): string {
  let t = s.trim();
  if (t.startsWith('<tool_use_error>')) t = t.slice(16);
  if (t.endsWith('</tool_use_error>')) t = t.slice(0, -17);
  return t.replace(/^Error: /, '').replace(/^(Exit code \d+)\n+/, '$1\n');
}

const TELLS = /\b(?:\w*error|\w*exception|fatal|failed|failure|denied|refused|not found|no such|cannot|can't|could not|unable|invalid|undefined|timed out|panic)\b/i;
/** The one line of a failure that says what went wrong. */
function errorLine(text: string): string {
  const lines = clean(text.length > 40_000 ? text.slice(0, 40_000) : text).split('\n').map(l => l.trim()).filter(Boolean);
  const code = /^Exit code \d+/.exec(lines[0] ?? '')?.[0];
  const rest = code ? lines.slice(1) : lines;
  const said = rest.find(l => TELLS.test(l)) ?? rest[rest.length - 1];
  return oneLine(code && said ? `${code}: ${said}` : said ?? code ?? '', 300);
}

/** The report of an agent, without the lines meant for the model. */
const agentReport = (s: string): string => s.replace(/\n?agentId: [A-Za-z0-9_-]+ \(internal ID[^\n]*\)?[\s\S]*$/, '').trim();

/** Output that was too large for the record. */
export function persistedOutput(text: string): { path: string; preview: string } | undefined {
  const head = text.slice(0, 400);
  const a = /^\s*<persisted-output>\s*\n?Output too large[^\n]*?saved to: ([^\n]+)\n/.exec(head);
  if (a) {
    let rest = uncut(text).slice(a.index + a[0].length).trim();
    if (rest.endsWith('</persisted-output>')) rest = rest.slice(0, -19).trimEnd();
    if (rest.endsWith('\n...')) rest = rest.slice(0, -4);
    return { path: a[1]!.trim(), preview: rest.replace(/^Preview[^\n]*\n/, '') };
  }
  const b = /^Error: result \([^)]*\) exceeds maximum allowed tokens\. Output has been saved to ([^\n]+?)\.?(?:\n|$)/.exec(head);
  return b ? { path: b[1]!.trim(), preview: uncut(text) } : undefined;
}

function questionsOf(v: unknown): Question[] {
  return arr(v).map(q => obj(q)).filter((q): q is Rec => !!q).slice(0, 20).map(q => ({
    question: bounded(str(q.question), 2000),
    ...(str(q.header) ? { header: oneLine(str(q.header), 80) } : {}),
    ...(q.multiSelect === true ? { multiSelect: true } : {}),
    options: arr(q.options).map(o => obj(o)).filter((o): o is Rec => !!o).slice(0, 40).map(o => ({ label: oneLine(str(o.label), 200), ...(str(o.description) ? { description: bounded(str(o.description), 800) } : {}) })),
  }));
}

function answersOf(questions: readonly Question[], res: Rec | undefined, text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const given = obj(res?.answers);
  if (given) for (const [q, a] of Object.entries(given)) out[own(q)] = bounded(Array.isArray(a) ? a.map(x => str(x) || str(obj(x)?.label)).filter(Boolean).join(', ') : typeof a === 'string' ? a : JSON.stringify(a), 4000);
  else if (/answered/.test(text.slice(0, 200))) {
    for (const q of questions) {
      const at = text.indexOf(`"${q.question}"="`);
      if (at < 0) continue;
      const from = at + q.question.length + 4;
      const next = questions.map(x => text.indexOf(`", "${x.question}"="`, from)).filter(i => i >= 0).sort((a, b) => a - b)[0];
      const end = next ?? (text.indexOf('". You can now', from) >= 0 ? text.indexOf('". You can now', from) : text.lastIndexOf('"'));
      if (end > from) out[q.question] = bounded(text.slice(from, end), 4000);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

const taskState = (s: string): 'todo' | 'doing' | 'done' => (s === 'in_progress' ? 'doing' : s === 'completed' ? 'done' : 'todo');

/* -------------------------------------------------------------------- list */

/** Items of a source in order, as a reader sees them. */
export class ItemList {
  private entries: Entry[] = [];
  private readonly byId = new Map<string, Entry>();

  get all(): readonly Entry[] { return this.entries; }
  get(id: string): Entry | undefined { return this.byId.get(id); }
  get size(): number { return this.entries.length; }

  apply(c: Change): { upsert: Entry[]; remove: string[] } {
    const remove: string[] = [];
    for (const d of c.dropped) for (const e of this.entries) if (e.file === d.file && e.offset >= d.from && e.offset < d.to) remove.push(e.item.id);
    for (const id of c.remove) if (this.byId.has(id)) remove.push(id);
    if (remove.length) {
      const gone = new Set(remove);
      for (const id of gone) this.byId.delete(id);
      this.entries = this.entries.filter(e => !gone.has(e.item.id));
    }
    const upsert: Entry[] = [];
    for (const e of c.entries) {
      const known = this.byId.get(e.item.id);
      if (known === e) { upsert.push(e); continue; }
      if (known) continue; // a copy of a record that was read before
      if (c.dropped.some(d => e.file === d.file && e.offset >= d.from && e.offset < d.to)) continue;
      this.byId.set(e.item.id, e);
      this.entries.push(e);
      upsert.push(e);
    }
    return { upsert, remove };
  }

  /** Forget the oldest entries so that at most `max` remain. Returns the first one kept when something went. */
  trim(max: number): Entry | undefined {
    if (this.entries.length <= max) return undefined;
    let cut = this.entries.length - max;
    while (cut < this.entries.length && cut > 0 && this.entries[cut]!.offset === this.entries[cut - 1]!.offset && this.entries[cut]!.file === this.entries[cut - 1]!.file) cut++;
    for (const e of this.entries.slice(0, cut)) this.byId.delete(e.item.id);
    this.entries = this.entries.slice(cut);
    return this.entries[0];
  }
}
