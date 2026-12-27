// A session's conversation as a file: as Claude Code wrote it (JSONL), or as text that a person, or another model, can read and go on from.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { HttpError, type Router, type Services } from '../services.ts';
import { contentDisposition, SANDBOX_HEADERS } from './media.ts';

const MAX_LINE = 16 << 20, HEAD = 60_000, TAIL = 440_000, INPUT = 4000, RESULT = 2500; // of the text: how it began and what is newest; a step as far as it is worth
type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const cut = (s: string, n: number): string => { const t = s.replace(/\s+$/, ''); return t.length <= n ? t : `${t.slice(0, Math.floor(n * 0.6))}\n[${(t.length - n).toLocaleString('en-US')} characters left out]\n${t.slice(-Math.floor(n * 0.4))}`; };
const fence = (s: string, lang = ''): string => { const n = Math.max(3, ...[...s.matchAll(/`{3,}/g)].map(m => m[0].length + 1)), f = '`'.repeat(n); return `${f}${lang}\n${s}\n${f}`; };
const NOISE = /<(system-reminder|ide_opened_file|ide_selection|local-command-caveat|user-prompt-submit-hook|session-start-hook)\b[^>]*>[\s\S]*?<\/\1>/g;
const plain = (s: string): string => s.replace(NOISE, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();

/** What was asked of a tool, as short as it can be said. */
function call(name: string, input: Rec): string {
  const path = str(input.file_path) || str(input.path) || str(input.notebook_path);
  if (name === 'Bash' && input.command !== undefined) return `**Bash**${str(input.description) ? ` (${str(input.description)})` : ''}\n${fence(cut(str(input.command), INPUT), 'sh')}`;
  if (name === 'Edit' && path) return `**Edit** \`${path}\`\n${fence(cut(`${str(input.old_string).split('\n').map(l => `- ${l}`).join('\n')}\n${str(input.new_string).split('\n').map(l => `+ ${l}`).join('\n')}`, INPUT), 'diff')}`;
  if (name === 'Write' && path) return `**Write** \`${path}\`\n${fence(cut(str(input.content), INPUT))}`;
  if (path && Object.keys(input).length <= 3) return `**${name}** \`${path}\``;
  return `**${name}**\n${fence(cut(JSON.stringify(input, null, 1), INPUT), 'json')}`;
}
function result(content: unknown): string {
  const parts = Array.isArray(content) ? content.map(x => { const b = obj(x); return b?.type === 'text' ? str(b.text) : b?.type === 'image' ? '[a picture]' : ''; }).filter(Boolean).join('\n') : str(content);
  const t = plain(parts);
  return t ? fence(cut(t, RESULT)) : '';
}

/** One record of a transcript as Markdown, and who begins to speak with it; empty for what is no part of the conversation. */
export function recordText(v: unknown): { text: string; by?: 'user' | 'assistant' } {
  const none = { text: '' };
  const r = obj(v), m = obj(r?.message);
  if (!r || !m || r.isSidechain === true || (r.type !== 'user' && r.type !== 'assistant')) return none;
  const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content.map(obj).filter((b): b is Rec => !!b) : [];
  if (r.type === 'assistant') {
    if (m.model === '<synthetic>') return none;
    return { text: blocks.map(b => (b.type === 'text' ? plain(str(b.text)) : b.type === 'tool_use' ? call(str(b.name) || 'Tool', obj(b.input) ?? {}) : '')).filter(Boolean).join('\n\n'), by: 'assistant' };
  }
  if (r.isMeta === true) return none;
  const out: string[] = [], said = blocks.filter(b => b.type === 'text').map(b => plain(str(b.text))).filter(Boolean).join('\n\n'), pictures = blocks.filter(b => b.type === 'image').length;
  for (const b of blocks) if (b.type === 'tool_result') { const t = result(b.content); if (t) out.push(`${b.is_error === true ? 'Failed:\n' : ''}${t}`); }
  if (said || pictures) out.push(`${r.isCompactSummary === true ? '## Summary of what came before' : '## User'}\n\n${said}${pictures ? `${said ? '\n\n' : ''}[${pictures === 1 ? 'a picture' : `${pictures} pictures`}]` : ''}`);
  return { text: out.join('\n\n'), ...(said || pictures ? { by: 'user' as const } : {}) };
}

/** The lines of some files, one after another. One that is too long is left out. */
export async function* linesOf(files: readonly string[]): AsyncGenerator<string> {
  for (const f of files) {
    let rest = '', skip = false;
    for await (const chunk of createReadStream(f, { encoding: 'utf8', highWaterMark: 1 << 20 }) as AsyncIterable<string>) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop()!;
      for (const l of parts) { if (!skip && l) yield l; skip = false; }
      if (rest.length > MAX_LINE) { rest = ''; skip = true; }
    }
    if (rest && !skip) yield rest;
  }
}

export async function markdownOf(lines: AsyncIterable<string>, title: string): Promise<string> {
  const head: string[] = [title], tail: string[] = [];
  let h = 0, t = 0, left = 0, speaks: 'user' | 'assistant' | undefined;
  for await (const l of lines) {
    if (!l.startsWith('{') || !/"type":"(?:user|assistant)"/.test(l)) continue;
    let r: unknown; try { r = JSON.parse(l); } catch { continue; }
    const { text, by } = recordText(r);
    if (!text) continue;
    const x = by === 'assistant' && speaks !== 'assistant' ? `## Assistant\n\n${text}` : text;
    if (by) speaks = by;
    if (h < HEAD && !tail.length) { head.push(x); h += x.length; continue; }
    tail.push(x); t += x.length;
    while (t > TAIL && tail.length > 1) { t -= tail.shift()!.length; left++; }
  }
  return `${[...head, ...(left ? [`[${left.toLocaleString('en-US')} steps left out here]`] : []), ...tail].join('\n\n')}\n`;
}

const fileName = (name: string): string => (name.replace(/[^\p{L}\p{N}._ -]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'session');

export function registerExport(router: Router, s: Pick<Services, 'registry'> & { files: (sid: string) => Promise<string[]> }): void {
  router.on('GET', 'sessions/:sid/export', async ctx => {
    const sid = ctx.params.sid!, format = ctx.query.get('format') ?? 'jsonl';
    if (format !== 'jsonl' && format !== 'md') throw new HttpError(400, 'bad-format', 'The format is jsonl or md.');
    const files = await s.files(sid), x = s.registry.get(sid);
    if (!files.length) throw new HttpError(404, 'no-transcript', 'This session has no conversation yet.');
    const name = `${fileName(x?.name ?? sid)}.${format}`, headers = { ...SANDBOX_HEADERS, 'Cache-Control': 'private, no-store', 'Content-Disposition': contentDisposition('attachment', name) };
    if (format === 'md') {
      const about = [`Session ${sid}`, x?.cwdDisplay ? `folder ${x.cwdDisplay}` : '', x?.model ? `last on ${x.model.label}` : ''].filter(Boolean).join(', ');
      ctx.send(200, await markdownOf(linesOf(files), `# ${x?.name ?? sid}\n\nTranscript of a Claude Code session. ${about}. Long outputs are shortened, thinking is left out.`), { ...headers, 'Content-Type': 'text/markdown; charset=utf-8' });
      return undefined;
    }
    const sizes = await Promise.all(files.map(f => stat(f).then(st => st.size)));
    for (const [k, v] of Object.entries(headers)) ctx.res.setHeader(k, v);
    ctx.res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    ctx.res.setHeader('Content-Length', sizes.reduce((a, b) => a + b, 0));
    ctx.res.statusCode = 200;
    await pipeline((async function* () { for (const [i, f] of files.entries()) if (sizes[i]) yield* createReadStream(f, { end: sizes[i]! - 1 }); })(), ctx.res).catch(() => { ctx.res.destroy(); }); // one that runs goes on growing
    return undefined;
  });
}
