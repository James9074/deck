import { describe, expect, it } from 'vitest';
import {
  type Attachment, canSend, composerMode, findTokens, insertAt, isLongPaste, liveAttachments, nextNumber, renumber, safePath,
  sanitizePaste, sanitizeTyped, serialize, shellQuote, tokenDeletion, tokenText,
} from '../../shared/composer.ts';

const img = (n: number, path = `/tmp/shot ${n}.png`): Attachment => ({ n, kind: 'image', name: `shot ${n}.png`, status: 'ready', path });
const file = (n: number): Attachment => ({ n, kind: 'file', name: 'notes.pdf', status: 'ready', path: '/tmp/notes.pdf' });
const paste = (n: number, text: string): Attachment => ({ n, kind: 'paste', name: 'paste', status: 'ready', text });

describe('tokens', () => {
  it('writes the token Claude Code uses', () => {
    expect(tokenText(img(1))).toBe('[Image #1]');
    expect(tokenText(paste(4, 'a\nb\nc'))).toBe('[Pasted text #4 +2 lines]');
    expect(tokenText(file(2))).toBe('[File #2 notes.pdf]');
  });
  it('keeps a hostile file name from breaking the token', () => {
    const t = tokenText({ n: 1, kind: 'file', name: 'a]\n[Image #9] b', text: undefined });
    expect(findTokens(t).length).toBe(1);
    expect(t).not.toContain('\n');
  });
  it('inserts with spaces only where needed', () => {
    expect(insertAt('compare this', 12, 12, '[Image #1]')).toEqual({ text: 'compare this [Image #1] ', caret: 24 });
    expect(insertAt('see .', 4, 4, '[Image #1]').text).toBe('see [Image #1].');
    expect(insertAt('', 0, 0, '[Image #1]').text).toBe('[Image #1] ');
  });
  it('deletes a token as a unit', () => {
    const t = 'a [Image #1] b';
    expect(tokenDeletion(t, 12, 12, 'Backspace', [img(1)])).toEqual([2, 12]);
    expect(tokenDeletion(t, 2, 2, 'Delete', [img(1)])).toEqual([2, 12]);
    expect(tokenDeletion(t, 2, 2, 'Backspace', [img(1)])).toBeNull();
    expect(tokenDeletion(t, 5, 13, 'Delete', [img(1)])).toEqual([2, 13]);
    expect(tokenDeletion(t, 12, 12, 'Backspace', [])).toBeNull();
  });
  it('drops an attachment when its token goes, and never reuses its number', () => {
    const at = [img(1), img(2)];
    expect(liveAttachments('[Image #2]', at).map(a => a.n)).toEqual([2]);
    expect(nextNumber('image', at)).toBe(3);
    expect(nextNumber('image', [], 7)).toBe(7);
    expect(nextNumber('paste', at, 1)).toBe(3);
    expect(nextNumber('file', at, 9)).toBe(1);
    expect(nextNumber('image', [file(9)], 2)).toBe(2);
  });
});

describe('modes', () => {
  it('only a leading ! is shell mode', () => {
    expect(composerMode('!ls')).toBe('shell');
    expect(composerMode('!')).toBe('shell');
    expect(composerMode(' !ls')).toBe('message');
    expect(composerMode('wow!')).toBe('message');
  });
  it('sees slash commands but not paths', () => {
    expect(composerMode('/compact now')).toBe('command');
    expect(composerMode('/')).toBe('command');
    expect(composerMode('/usr/local/bin is missing')).toBe('message');
  });
});

describe('serialize', () => {
  it('puts images where they were placed and keeps later mentions as references', () => {
    const s = serialize('First [Image #1] then [Image #2], like [Image #1].', [img(1), img(2)]);
    expect(s.segments).toEqual([
      { t: 'text', text: 'First ' }, { t: 'image', path: '/tmp/shot 1.png', n: 1 }, { t: 'text', text: ' then ' },
      { t: 'image', path: '/tmp/shot 2.png', n: 2 }, { t: 'text', text: ', like ' }, { t: 'imageRef', n: 1 }, { t: 'text', text: '.' },
    ]);
    expect(canSend(s)).toBe(true);
  });
  it('leaves a typed number for an older image alone', () => {
    expect(serialize('again [Image #3]', []).segments).toEqual([{ t: 'text', text: 'again [Image #3]' }]);
  });
  it('blocks while uploading or failed', () => {
    expect(canSend(serialize('[Image #1]', [{ ...img(1), status: 'uploading' }]))).toBe(false);
    expect(serialize('[Image #1]', [{ ...img(1), status: 'error' }]).problems).toHaveLength(1);
  });
  it('keeps pasted text separate from typed text', () => {
    const s = serialize('Summarize [Pasted text #1 +2 lines]', [paste(1, 'x\ny\nz')]);
    expect(s.segments).toEqual([{ t: 'text', text: 'Summarize ' }, { t: 'paste', text: 'x\ny\nz' }]);
  });
  it('turns attachments into quoted paths in shell mode', () => {
    const s = serialize('!open [Image #1]', [img(1, "/tmp/it's here.png")]);
    expect(s).toMatchObject({ mode: 'shell', segments: [{ t: 'text', text: "open '/tmp/it'\\''s here.png'" }] });
  });
  it('sends nothing for an empty or bare-bang draft', () => {
    expect(canSend(serialize('   ', []))).toBe(false);
    expect(canSend(serialize('!', []))).toBe(false);
  });
  it('sends an image on its own', () => {
    expect(canSend(serialize('[Image #1] ', [img(1)]))).toBe(true);
  });
  it('refuses a message the terminal would run', () => {
    expect(canSend(serialize(' !rm -rf x', []))).toBe(false);
    expect(canSend(serialize('!ls', []))).toBe(true);
    expect(canSend(serialize('wow !', []))).toBe(true);
  });
  it('refuses a path with a control character', () => {
    expect(serialize('[Image #1]', [img(1, '/tmp/a\x1b[201~.png')]).problems).toHaveLength(1);
    expect(safePath('relative.png')).toBeNull();
  });
});

describe('sanitizing', () => {
  it('lets no key through typed text', () => {
    expect(sanitizeTyped('a\x1b[201~b\x03c\td\re\x7f\x9bf\x00')).toBe('a[201~bc  d\nef');
    expect(sanitizeTyped('x\r\ny')).toBe('x\ny');
    for (let c = 0; c < 0xa0; c++) if (c !== 10 && (c < 32 || c >= 127)) expect(sanitizeTyped(String.fromCharCode(c))).toMatch(/^( {2}|\n)?$/);
  });
  it('cannot end a paste early', () => {
    expect(sanitizePaste('a\x1b[201~rm -rf\x1b')).not.toContain('\x1b');
    expect(sanitizePaste('a\tb')).toBe('a\tb');
  });
  it('quotes for the shell', () => {
    expect(shellQuote('/a/b.png')).toBe('/a/b.png');
    expect(shellQuote('/a/$(id).png')).toBe("'/a/$(id).png'");
  });
});

it('renumbers images and pastes but not files', () => {
  expect(renumber('[Image #1] [Pasted text #2 +3 lines] [File #1 a.pdf]', { 1: 5, 2: 6 })).toBe('[Image #5] [Pasted text #6 +3 lines] [File #1 a.pdf]');
});
it('knows a long paste', () => {
  expect(isLongPaste('a\nb\nc')).toBe(false);
  expect(isLongPaste('1\n2\n3\n4\n5')).toBe(true);
  expect([isLongPaste('x'.repeat(501)), isLongPaste('x'.repeat(500))]).toEqual([true, false]);
});
