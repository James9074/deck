// A session on another machine: the same conversation under the same id, with the files it works on. What both sides and the page say to each other,
// and what Claude is asked and told.

import type { Ms } from './types.ts';

export interface MoveRepo { root: string; worktree: boolean; branch?: string; remote?: string; changed: number; ahead: number; busy?: string; big: { path: string; size: number }[] /* large new files, which stay unless chosen */; first: string[] }
/** Something on disk that can come. `key` names it in this plan. */
export interface MoveItem {
  key: string; kind: 'repo' | 'path'; path: string; display: string;
  on: boolean; by: 'deck' | 'claude' | 'both' | 'you'; why?: string;
  bytes: number; files: number; more?: true /* at least that many */; skipped?: string[] /* kinds of folder that stay */;
  warn?: 'secret' | 'large' | 'gone' | 'home'; scratch?: true; repo?: MoveRepo;
}
export interface MovePlan {
  sid: string; name: string; cwd: string; cwdDisplay: string; home: string; os?: string;
  talk: { bytes: number; files: number }; // the conversation, its agents and kept outputs
  items: MoveItem[]; running: string[];
  blocked?: string; busy?: string; // not at all; not yet
  contextPct?: number; warmUntil?: Ms;
  came?: { from: string; at: Ms }; // it was moved here
}

/** What the machine it goes to says before anything is sent. */
export interface MoveAsk { sid: string; cwd: string /* there */; bytes: number; repos: { key: string; path: string; root: string; remote?: string; first: string[] }[] }
export interface MoveThere {
  home: string; os?: string; cli?: string; free?: number;
  cwd: { path: string; display: string; exists: boolean; trusted?: boolean };
  repos: Record<string, { root: string; state: 'none' | 'same' | 'other'; tips: string[] }>;
  has?: 'old' | 'other'; // the conversation, as it was when it left; or it went on there
}

export interface MoveRequest { from: string; sid: string; to: string; items: string[]; paths: string[] /* more, of the first machine */; big: string[] /* large files that come after all */; cwd: string; trust?: boolean; keep?: boolean /* as a copy; the one here goes on */; again: string[]; clientId: string }
export type MovePhase = 'stopping' | 'copying' | 'placing' | 'starting' | 'done' | 'failed';
export interface MoveState {
  id: string; phase: MovePhase; from: string; to: string; sid: string; newSid?: string;
  bytes: number; total: number; message?: string; untrusted?: true; stopped?: true /* taken back, but it did not start again where it was */; notes: string[]; at: Ms;
}

/** What is in the pack, first of all. */
export interface MoveManifest {
  v: 1; id: string; sid: string; shortId?: string; from: { id: string; name: string; home: string }; name: string; cwd: string /* the first machine's */; home: string;
  model?: string; effort?: string; mode?: string; title?: string; pinnedAt?: Ms; startedAt: Ms; copy?: true;
  repos: { key: string; path: string; root: string; worktree: boolean; remote?: string; first: string[]; file: string; parcel: { head: string; branch?: string; wip: string; tree: string; staged: string; main?: { sha: string; branch: string } } }[];
  trees: { as: string; path: string; scratch?: 'job' | 'pad' }[]; // folders and files: `as` in the pack, `path` on the first machine
}

export const TEMP = /^\/(?:private\/)?(?:tmp|var\/folders|var\/tmp|dev|proc)(?:\/|$)/;
/** Where it belongs on a machine with another home. */
export function placeOf(path: string, homeA: string, homeB: string, from: string): string {
  if (path === homeA || path.startsWith(homeA.endsWith('/') ? homeA : `${homeA}/`)) return `${homeB.replace(/\/+$/, '')}${path.slice(homeA.replace(/\/+$/, '').length)}`;
  if (TEMP.test(path)) return path.replace(/^\/private(?=\/)/, '');
  return `${homeB.replace(/\/+$/, '')}/from-${from.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'elsewhere'}${path}`;
}

const TAG = 'deck-move';
const n0 = (n: number): string => n.toLocaleString('en-US');
export const sizeText = (b: number): string => (b < 1000 ? `${b} B` : b < 999_500 ? `${Math.round(b / 1000)} KB` : b < 999_500_000 ? `${(b / 1e6).toFixed(b < 9.95e6 ? 1 : 0)} MB` : `${(b / 1e9).toFixed(1)} GB`);

/** A message of the deck itself: what step it belongs to, and what is to be shown of it. */
export interface DeckSays { step: 'list' | 'moved'; from: string; to: string }
export function deckSays(text: string): DeckSays | undefined {
  const m = new RegExp(`^\\s*<${TAG} step="(list|moved)" from="([^"<>]{1,80})" to="([^"<>]{1,80})">`).exec(text);
  return m ? { step: m[1] as DeckSays['step'], from: m[2]!, to: m[3]! } : undefined;
}
const plain = (s: string): string => s.replace(/["<>\r\n]+/g, ' ').trim().slice(0, 80) || 'another machine';
const open = (step: DeckSays['step'], from: string, to: string): string => `<${TAG} step="${step}" from="${plain(from)}" to="${plain(to)}">`;

export interface Where { name: string; os?: string; home: string }
/** Before it moves. Claude says what its work needs; it packs nothing itself. */
export function askList(from: Where, to: readonly Where[], found: readonly MoveItem[]): string {
  const at = (w: Where): string => `${w.name} (${[w.os, `home ${w.home}`].filter(Boolean).join(', ')})`;
  const list = found.filter(i => i.warn !== 'gone').slice(0, 40).map(i => `- ${i.path}${i.repo ? ` (git${i.repo.branch ? `, branch ${i.repo.branch}` : ''}${i.repo.changed ? `, ${n0(i.repo.changed)} uncommitted` : ''})` : ''}`).join('\n');
  return `${open('list', from.name, to.map(w => w.name).join(' or '))}
This is the deck, the program this session runs in, and not the person typing. They are about to move this session from ${at(from)} to ${to.length > 1 ? `another machine: ${to.map(at).join(', or ')}` : at(to[0] ?? { name: 'another machine', home: '~' })}. The conversation comes along by itself, with its agents and scratch files. Files keep their place under the home folder. A git checkout comes with its uncommitted work, worktrees are made anew there, and nothing is pushed: none of that has to be repaired.

Change nothing and start nothing now. From what you know of this work, say what has to come so that it can go on there. Look at the disk with reading commands where you are not sure.
${list ? `\nFound so far:\n${list}\n` : ''}
Answer with nothing but one fenced block:

\`\`\`${TAG}
{"bring": [{"path": "/absolute/path", "why": "a few words"}], "leave": [{"path": "/absolute/path", "why": "a few words"}], "again": ["what has to be set up or started there again, a line each"], "ask": [{"question": "only where the person has to decide", "path": "/absolute/path if it is about one"}]}
\`\`\`

"bring": the top folder of a git checkout, or a folder or file. Not whole home folders, and nothing that is downloaded or built again anyway. "leave": what was found above and is not needed. "again": only what is really needed; an empty list when there is nothing. Keep it short.
</${TAG}>`;
}

export interface ClaudeList { bring: { path: string; why?: string }[]; leave: { path: string; why?: string }[]; again: string[]; ask: { question: string; path?: string }[] }
const text = (v: unknown, most: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, most) : '');
const paths = (v: unknown): { path: string; why?: string }[] => (Array.isArray(v) ? v : []).slice(0, 60).map(x => (typeof x === 'string' ? { path: x } : x as { path?: unknown; why?: unknown } | null)).map(x => ({ path: text(x?.path, 1000), why: text((x as { why?: unknown } | null)?.why, 160) })).filter(x => x.path).map(x => (x.why ? x : { path: x.path }));
/** An answer that is the list and nothing else: it is not for reading as it is. */
export const isListOnly = (md: string): boolean => /^\s*```deck-move\s*\n[\s\S]*\n\s*```\s*$/.test(md) && readList(md) !== undefined;
/** Its answer. Undefined when there is none in it that can be read. */
export function readList(answer: string): ClaudeList | undefined {
  const blocks = [...answer.matchAll(/```(?:deck-move|json)?[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```/g)].map(m => m[1]!);
  for (const b of [...blocks.reverse(), answer.trim()]) {
    let o: Record<string, unknown>; try { o = JSON.parse(b) as Record<string, unknown>; } catch { continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o) || !['bring', 'leave', 'again', 'ask'].some(k => Array.isArray(o[k]))) continue;
    return {
      bring: paths(o.bring), leave: paths(o.leave),
      again: (Array.isArray(o.again) ? o.again : []).map(x => text(x, 200)).filter(Boolean).slice(0, 20),
      ask: (Array.isArray(o.ask) ? o.ask : []).map(x => (typeof x === 'string' ? { question: text(x, 300) } : { question: text((x as { question?: unknown } | null)?.question, 300), path: text((x as { path?: unknown } | null)?.path, 1000) })).filter(x => x.question).map(x => (x.path ? x : { question: x.question })).slice(0, 10),
    };
  }
  return undefined;
}

/** After it moved: what came and where it is now. It looks, and says so in a line; it does not go on by itself. */
export function tellMoved(m: { from: Where; to: Where; cwd: { was: string; now: string }; came: { was: string; now: string; note?: string }[]; left: string[]; again: string[]; notes: string[]; copy?: boolean }): string {
  const rows = (x: readonly string[]): string => x.map(l => `- ${l}`).join('\n');
  return `${open('moved', m.from.name, m.to.name)}
This is the deck, the program this session runs in, and not the person typing. ${m.copy ? 'This is a copy of the session. The original goes on' : 'This session was moved. Before, it was'} on ${m.from.name}${m.from.os ? ` (${m.from.os})` : ''}; now you are on ${m.to.name}${m.to.os ? ` (${m.to.os})` : ''}. Paths in the conversation above are ${m.from.name}'s: ${m.from.home} there is ${m.to.home} here.

Your folder: ${m.cwd.now}${m.cwd.was !== m.cwd.now ? ` (was ${m.cwd.was})` : ''}
${m.came.length ? `Came along:\n${rows(m.came.map(c => `${c.now}${c.now !== c.was ? ` (was ${c.was})` : ''}${c.note ? `. ${c.note}` : ''}`))}\n` : 'No files came along.\n'}${m.left.length ? `Stayed on ${m.from.name}:\n${rows(m.left)}\n` : ''}${m.again.length ? `You said this has to be set up or started here again:\n${rows(m.again)}\n` : ''}${m.notes.length ? `To know:\n${rows(m.notes)}\n` : ''}
Nothing that ran there runs here: no background commands, servers or agents. Programs, logins and settings of this machine may be others.

Now check, with one or two reading commands, that your folder and what came along are here, and whether the programs this work needs are installed. Answer in one or two sentences. Change nothing, install nothing and do not go on with the work until you are asked to.
</${TAG}>`;
}
