import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { hasPictures, pictureIn } from '../../server/claude/pictures.ts';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-pics-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (name: string, ...l: object[]): string => { const f = join(dir, name); writeFileSync(f, l.map(x => JSON.stringify({ parentUuid: null, ...x })).join('\n') + '\n'); return f; };
const PIC = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(9000) } }, pasted = { type: 'user', message: { content: [{ type: 'text', text: 'look' }, PIC] } }, read = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [PIC] }] } };
const words = { type: 'user', message: { content: 'image' } }, compact = { type: 'system', subtype: 'compact_boundary' };

it('a picture is one wherever it came from', () => {
  for (const r of [pasted, read, { type: 'user', message: { content: [{ type: 'document' }] } }, { type: 'attachment', attachment: { type: 'queued_command', prompt: [PIC] } }, { type: 'attachment', attachment: { type: 'file', content: { type: 'image' } } }]) expect(pictureIn(r), JSON.stringify(r).slice(0, 80)).toBe(true);
  for (const r of [words, { ...pasted, isSidechain: true }, { type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } }, { type: 'user', message: { content: [{ type: 'tool_result', content: 'text' }] } }, { type: 'attachment', attachment: { type: 'queued_command', prompt: 'x' } }, { type: 'attachment' }, { type: 'system', subtype: 'x' }, {}]) expect(pictureIn(r), JSON.stringify(r).slice(0, 80)).toBe(false);
  expect(pictureIn(compact)).toBeNull();
});
it('and they are gone after a summary', async () => {
  expect(await hasPictures([put('a', words, read, words)])).toBe(true); expect(await hasPictures([put('b', pasted, compact, words)])).toBe(false); expect(await hasPictures([put('c', pasted, compact, words, read)])).toBe(true); expect(await hasPictures([put('d', pasted), put('e', compact)])).toBe(false); expect(await hasPictures([])).toBe(false); expect(await hasPictures([join(dir, 'nothing')])).toBe(false);
});
