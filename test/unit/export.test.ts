import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linesOf, markdownOf, recordText, registerExport } from '../../server/claude/export.ts';
import { askFor, fileFor } from '../../client/src/dialogs/handover.ts';
import type { Ctx, Handler, Router } from '../../server/services.ts';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-export-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const user = (content: unknown, o: object = {}) => ({ type: 'user', message: { role: 'user', content }, ...o }), says = (content: unknown, o: object = {}) => ({ type: 'assistant', message: { role: 'assistant', model: 'x', content }, ...o });
const use = (name: string, input: object) => says([{ type: 'tool_use', name, input }]), got = (content: unknown, o: object = {}) => user([{ type: 'tool_result', tool_use_id: 't', content, ...o }]);
async function* each(l: unknown[]): AsyncGenerator<string> { for (const x of l) yield typeof x === 'string' ? x : JSON.stringify(x); }
const md = (...l: unknown[]): Promise<string> => markdownOf(each(l), '# T');

describe('a conversation as text', () => {
  it('has what was said and done, and who said it', async () => {
    expect(await md(user('Fix the parser'), says([{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Looking.' }]), use('Bash', { command: 'ls', description: 'List' }), got('a.py\nb.py'), use('Edit', { file_path: '/w/a.py', old_string: 'x\ny', new_string: 'z' }), got([{ type: 'text', text: 'done' }, { type: 'image' }]), says([{ type: 'text', text: 'Fixed.' }]), user('Thanks')))
      .toBe('# T\n\n## User\n\nFix the parser\n\n## Assistant\n\nLooking.\n\n**Bash** (List)\n```sh\nls\n```\n\n```\na.py\nb.py\n```\n\n**Edit** `/w/a.py`\n```diff\n- x\n- y\n+ z\n```\n\n```\ndone\n[a picture]\n```\n\nFixed.\n\n## User\n\nThanks\n');
  });
  it('leaves out what is none of it', async () => {
    for (const r of [null, 7, {}, { type: 'system', content: 'x' }, { type: 'user' }, user('x', { isMeta: true }), user('x', { isSidechain: true }), says([{ type: 'text', text: 'x' }], { isSidechain: true }), says([{ type: 'thinking', thinking: 'x' }]), { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'x' }] } }, user('<system-reminder>secret\n\nx</system-reminder>'), got('')]) expect(recordText(r).text, JSON.stringify(r)).toBe('');
    expect(await md('not json', '{"type":"user"', user('a'), '')).toBe('# T\n\n## User\n\na\n'); expect(recordText(user('a <system-reminder>b</system-reminder> c')).text).toBe('## User\n\na  c');
  });
  it('says what is a summary, a picture, a failure', async () => {
    expect(recordText(user('All of it', { isCompactSummary: true })).text).toBe('## Summary of what came before\n\nAll of it'); expect(recordText(user([{ type: 'text', text: 'Look' }, { type: 'image' }, { type: 'image' }])).text).toBe('## User\n\nLook\n\n[2 pictures]'); expect(recordText(user([{ type: 'image' }])).text).toBe('## User\n\n[a picture]'); expect(recordText(got('no', { is_error: true })).text).toBe('Failed:\n```\nno\n```');
    expect(recordText(use('Write', { file_path: '/a', content: 'b' })).text).toBe('**Write** `/a`\n```\nb\n```'); expect(recordText(use('Read', { file_path: '/a', limit: 5 })).text).toBe('**Read** `/a`'); expect(recordText(use('Grep', { pattern: 'x' })).text).toMatch(/^\*\*Grep\*\*\n```json\n/);
  });
  it('cannot be broken by what is in it', () => { expect(recordText(got('```\nx\n````')).text).toBe('`````\n```\nx\n````\n`````'); expect(recordText(got('\u001b[31mred\u001b[0m')).text).toBe('```\nred\n```'); });
  it('shortens what is long', async () => {
    const r = recordText(got('a'.repeat(50_000))).text; expect(r.length).toBeLessThan(2700); expect(r).toContain('47,500 characters left out');
    const t = await md(...Array.from({ length: 3000 }, (_, i) => user(`message ${i} ${'x'.repeat(300)}`))); expect(t.length).toBeLessThan(560_000); expect(t).toContain('message 0 '); expect(t).toContain('message 2999 '); expect(t).toMatch(/\[[\d,]+ steps left out here\]/);
  });
  it('is read line by line, from one file after another', async () => {
    writeFileSync(join(dir, 'a'), `${'é'.repeat(700_000)}\nb\n\nc`); writeFileSync(join(dir, 'b'), `${'x'.repeat(40 << 20)}\nd\n`); const out: string[] = []; for await (const l of linesOf([join(dir, 'a'), join(dir, 'b')])) out.push(l.length > 5 ? `${l.length}` : l); expect(out).toEqual(['700000', 'b', 'c', 'd']);
  });
});

describe('the file', () => {
  const FILE = `${JSON.stringify(user('Hello'))}\n`, SID = '7c1e40b2-1111-4222-8333-444455556666';
  const get = async (q: string, files: string[], name = 'My "chat" / é\n'): Promise<{ status: number; headers: Headers; text: string }> => {
    let h!: Handler; registerExport({ on: (_m: string, _p: string, f: Handler) => { h = f; } } as unknown as Router, { registry: { get: () => ({ name, cwdDisplay: '~/w', model: { label: 'GLM 5.3' } }) } as never, files: async () => files });
    const srv = createServer((req, res) => { const ctx = { req, res, params: { sid: SID }, query: new URL(req.url!, 'http://x').searchParams, send: (s: number, b: string, hs: Record<string, string>) => { res.writeHead(s, hs); res.end(b); } } as unknown as Ctx; Promise.resolve(h(ctx)).catch((e: { status?: number }) => { res.statusCode = e.status ?? 500; res.end(); }); });
    await new Promise<void>(r => { srv.listen(0, '127.0.0.1', r); });
    try { const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/${q}`); return { status: r.status, headers: r.headers, text: await r.text() }; } finally { srv.closeAllConnections(); srv.close(); }
  };
  it('is what Claude Code wrote, with a name of its own', async () => {
    writeFileSync(join(dir, 'a'), FILE); writeFileSync(join(dir, 'b'), FILE); writeFileSync(join(dir, 'c'), '');
    const r = await get('', ['a', 'c', 'b'].map(f => join(dir, f))); expect([r.status, r.text, r.headers.get('content-length')]).toEqual([200, FILE + FILE, String(2 * FILE.length)]); expect(r.headers.get('content-disposition')).toMatch(/^attachment;.*My chat/); expect(r.headers.get('content-disposition')).not.toMatch(/[\n/]/); expect(r.headers.get('content-security-policy')).toBeTruthy();
  });
  it('or text', async () => { writeFileSync(join(dir, 'a'), FILE); const r = await get('?format=md', [join(dir, 'a')], 'chat'); expect(r.text).toBe(`# chat\n\nTranscript of a Claude Code session. Session ${SID}, folder ~/w, last on GLM 5.3. Long outputs are shortened, thinking is left out.\n\n## User\n\nHello\n`); expect(r.headers.get('content-type')).toMatch('markdown'); });
  it('is nothing else, and not there without a conversation', async () => { expect((await get('?format=../x', [])).status).toBe(400); expect((await get('', [])).status).toBe(404); });
  it('goes to a new session with what to do about it', () => { expect(askFor('a b')).toContain('“a b”'); expect(fileFor('a/b: "c"\n')).toBe('a b c transcript.md'); expect(fileFor('///')).toBe('session transcript.md'); });
});
