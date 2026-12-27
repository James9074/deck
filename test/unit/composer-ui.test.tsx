import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CommandInfo, LiveState, SessionSummary } from '../../shared/types.ts';
import { AttachmentStrip } from '../../client/src/composer/AttachmentStrip.tsx';
import { Composer } from '../../client/src/composer/Composer.tsx';
import { CommandMenu, FileMenu } from '../../client/src/composer/Menus.tsx';
import {
  blamed, clipKind, dataUrlBytes, gate, helpFor, isBusy, isImageFile, inOrder, isWaiting, isWhole, kindOf, lead, onFirstLine, onLastLine, onlyImage, pastesAsImage, plain,
  rankCommands, recall, sendError, shortFolder, shown, suggestAt, renameIn, type GateInput } from '../../client/src/composer/model.ts';
import type { DraftAttachment } from '../../client/src/lib/drafts.ts';
import { resetDrafts, writeDraft } from '../../client/src/lib/drafts.ts';
import { useDeck } from '../../client/src/lib/store.ts';

const session = (o: Partial<SessionSummary> = {}): SessionSummary => ({
  sid: 's1', host: 'desktop', kind: 'background', name: 'synth-4', cwd: '/home/p/dev/synth', cwdDisplay: '~/dev/synth', state: 'idle', line: '', startedAt: 0, updatedAt: +new Date(2026, 10, 13, 22, 7),
  agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, pid: 7, permissionMode: 'auto', effort: 'high', ...o,
});
const live = (o: Partial<LiveState> = {}): LiveState => ({ sid: 's1', attach: 'ready', viewers: 1, ...o });
const img = (n: number, o: Partial<DraftAttachment> = {}): DraftAttachment => ({ n, kind: 'image', name: `shot ${n}.png`, status: 'ready', path: `/up/${n}.png`, key: `k${n}`, ...o });

describe('what a session allows', () => {
  it('reads interactive and ended sessions, types into the rest, and calls a background one without a process dark', () => {
    expect(kindOf({ kind: 'interactive', pid: 3 })).toBe('readonly');
    expect(kindOf({ kind: 'ended' })).toBe('readonly');
    expect(kindOf({ kind: 'background', pid: 3 })).toBe('live');
    expect(kindOf({ kind: 'background' })).toBe('dark');
  });
  it('waits for an open prompt, from the live screen or the list', () => {
    const prompt = { sig: 'x', kind: 'permission', title: '', body: '', notes: [], options: [], needsTerminal: false } as const;
    expect(isWaiting(session(), live({ prompt: { ...prompt, notes: [], options: [] } }))).toBe(true);
    expect(isWaiting(session({ state: 'needs', needs: { kind: 'permission', summary: '' } }), null)).toBe(true);
    expect(isWaiting(session({ state: 'needs', needs: { kind: 'input', summary: '' } }), live({ attach: 'starting' }))).toBe(true);
    expect(isWaiting(session({ state: 'needs', needs: { kind: 'input', summary: '' } }), live())).toBe(false);
    expect(isWaiting(session({ state: 'needs', pid: undefined }), null)).toBe(false);
    expect(isWaiting(session({ state: 'working' }), live())).toBe(false);
  });
  it('trusts the live screen about being busy, then the list', () => {
    expect(isBusy(session({ state: 'working' }), live({ busy: false }))).toBe(false); // only agents are running
    expect(isBusy(session({ state: 'idle' }), live({ busy: true }))).toBe(true);
    expect(isBusy(session({ state: 'working' }), live({ attach: 'starting' }))).toBe(true);
    expect(isBusy(session({ state: 'working', pid: undefined }), null)).toBe(false);
  });

  const g = (o: Partial<GateInput> = {}) => gate({ mode: 'message', busy: false, waiting: false, online: true, downMs: 0, sending: false, uploads: 0, empty: false, hostName: 'desktop', connecting: false, attachFailed: false, ...o });
  it('names the button', () => {
    expect(g()).toMatchObject({ label: 'Send', block: null });
    expect(g({ busy: true })).toMatchObject({ label: 'Queue', block: null });
    expect(g({ mode: 'shell' })).toMatchObject({ label: 'Run', block: null });
    expect(g({ uploads: 2 })).toMatchObject({ label: 'Uploading 2', block: 'uploading' });
    expect(g({ sending: true })).toMatchObject({ label: 'Sending', block: 'sending', text: '' });
    expect(g({ sending: true, connecting: true }).text).toBe('Connecting to Claude');
    expect(g({ empty: true })).toMatchObject({ label: 'Send', block: 'empty', text: '' });
  });
  it('sends nothing while a prompt is open, the host is away, or ! meets a busy Claude', () => {
    expect(g({ waiting: true })).toMatchObject({ block: 'waiting', text: 'Answer the prompt first. Your draft stays here' });
    expect(g({ waiting: true, empty: true })).toMatchObject({ block: 'waiting', text: '' }); // nothing to say about a draft there is none of
    expect(g({ mode: 'shell', busy: true })).toMatchObject({ block: 'shell-busy', text: 'Claude is busy.' });
    expect(g({ mode: 'shell', busy: true, waiting: true }).block).toBe('waiting');
    expect(g({ online: false, downMs: 9900 })).toMatchObject({ block: 'offline', text: '' });
    expect(g({ online: false, downMs: 10_000, waiting: true })).toMatchObject({ block: 'offline', text: 'desktop is offline. Your draft stays here' });
    expect(g({ problem: 'A message can’t start with !. Put a word first' })).toMatchObject({ block: 'problem', text: 'A message can’t start with !. Put a word first' });
    expect(g({ problem: '[Image #2] could not be attached' })).toMatchObject({ block: 'problem', text: '' }); // the strip says it
    expect(g({ attachFailed: true })).toMatchObject({ block: null, text: 'Couldn’t reach Claude on desktop' });
  });
});

describe('words', () => {
  it('uses the copy deck for send errors', () => {
    expect(sendError('not-attachable', { host: 'c' })).toBe('You can’t type into this session from here');
    expect(sendError('attach-failed', { host: 'desktop' })).toBe('Couldn’t reach Claude on desktop');
    expect(sendError('blocked', { host: 'c' })).toBe('Claude is waiting for an answer. Nothing was sent');
    expect(sendError('box-busy', { host: 'c' })).toBe('Someone is typing in the terminal. Nothing was sent');
    expect(sendError('paste-failed', { host: 'c', name: 'road.png' })).toBe('road.png didn’t attach. Check the terminal');
    expect(sendError('box-busy', { host: 'c', message: 'an earlier message is still in the box' })).toBe('An earlier message is still in Claude’s own box. Open the terminal to send or clear it');
    expect(sendError('not-accepted', { host: 'c' })).toBe('Claude didn’t take the message. Nothing was sent');
    expect(sendError('not-accepted', { host: 'c', message: 'It may still arrive.' })).toBe('Claude isn’t reacting yet, and the last message may still arrive. Nothing more was typed');
    expect(sendError('not-accepted', { host: 'c', message: 'It is still in the session.' })).toContain('Claude didn’t take the message');
    expect(sendError('not-accepted', { host: 'c', certain: false, message: 'A question opened right after Enter, so it is not certain that the message arrived. Check before sending it again.' })).toBe('Claude hasn’t shown that it took the message. It may have arrived: look before you send it again');
    expect(sendError('gone', { host: 'c', certain: false })).toBe('This session has ended. It may have arrived: look before you send it again');
    expect(sendError('not-accepted', { host: 'c', message: 'Nothing is queued in this session.' })).toBe('Nothing is queued any more');
    expect(sendError('not-accepted', { host: 'c', message: 'The queued message was not sent yet. It is still queued.' })).toBe('Claude didn’t take it yet. It is still queued');
    expect(sendError('not-accepted', { host: 'c', message: 'The session reacts too slowly for a safe Enter: a question could open first. Nothing was sent.' })).toBe('Claude reacts too slowly to send safely while it works. Nothing was sent');
    expect(sendError('gone', { host: 'c' })).toBe('This session has ended');
  });
  it('finds the attachment a failure is about', () => {
    const a = [img(1, { name: 'a.png', path: '/x/a.png' }), img(2, { name: 'b.png', path: '/x/b.png' })];
    expect(blamed(a, 'The session did not accept an image (b.png).')).toBe('b.png');
    expect(blamed(a, 'no idea')).toBe('a.png');
    expect(blamed([], 'x')).toBeUndefined();
  });
  it('counts pictures and pastes from 1, in the order they stand in the text', () => {
    const paste = (n: number) => ({ n, kind: 'paste' as const, name: 'p', status: 'ready' as const, key: `p${n}`, text: 'x' }), file = (n: number) => ({ n, kind: 'file' as const, name: 'a.txt', status: 'ready' as const, key: `f${n}`, path: '/a.txt' });
    const o = inOrder('[Image #7] with [Image #3], [Pasted text #7 +9 lines], [File #4 a.txt] and [Image #7] again', [img(3), img(7), paste(7), file(4), img(5)]);
    expect(o.text).toBe('[Image #1] with [Image #2], [Pasted text #1 +9 lines], [File #4 a.txt] and [Image #1] again');
    expect(o.files.map(a => `${a.kind}${a.n}`)).toEqual(['image2', 'image1', 'paste1', 'file4', 'image5']); // one that was taken out of the text keeps its own
    const same = [img(1), img(2)]; expect(inOrder('[Image #1] [Image #2]', same)).toEqual({ text: '[Image #1] [Image #2]', files: same });
    expect(inOrder('as in [Image #12], and [Image #2]', [img(2)]).text).toBe('as in [Image #12], and [Image #1]'); // typed by hand: not ours to change
  });
  it('shortens a folder by its name', () => {
    expect(shortFolder('~/dev/synth')).toBe('~/dev/synth');
    expect(shortFolder('~/dev/some/very/long/place/tidepool-maps')).toBe('…/tidepool-maps');
    expect(shortFolder(`~/dev/${'x'.repeat(60)}`).length).toBeLessThanOrEqual(24);
  });
});

describe('menus', () => {
  const C = (name: string): CommandInfo => ({ name, description: `about ${name}`, source: 'built-in' });
  const all = ['review-pr', 'review', 'preview', 'compact', 'plugin:review', 'context'].map(C);
  it('opens on / at the very start, and on @ after a space', () => {
    expect(suggestAt('/', 1, false)).toEqual({ kind: 'command', query: '', start: 0, end: 1 });
    expect(suggestAt('/rev', 2, false)).toEqual({ kind: 'command', query: 'rev', start: 0, end: 4 });
    expect(suggestAt('/review now', 11, false)).toBeNull();
    expect(suggestAt(' /review', 8, false)).toBeNull();
    expect(suggestAt('/usr/bin', 8, false)).toBeNull();
    expect(suggestAt('see @mix', 8, false)).toEqual({ kind: 'file', query: 'mix', start: 4, end: 8 });
    expect(suggestAt('@src/au', 7, false)).toEqual({ kind: 'file', query: 'src/au', start: 0, end: 7 });
    expect(suggestAt('a@b.c', 5, false)).toBeNull();
    expect(suggestAt('@mix ', 5, false)).toBeNull();
    expect(suggestAt('@mix', 4, true)).toBeNull();
  });
  it('puts an exact name first, so Enter sends what was typed', () => {
    expect(rankCommands(all, 'review').map(c => c.name)).toEqual(['review', 'review-pr', 'plugin:review', 'preview']);
    expect(isWhole(rankCommands(all, 'REVIEW')[0], 'REVIEW')).toBe(true);
    expect(isWhole(rankCommands(all, 'rev')[0], 'rev')).toBe(false);
    expect(rankCommands(all, 'zzz')).toEqual([]);
    expect(helpFor(all, '/compact keep the plan')?.name).toBe('compact');
    expect(helpFor(all, '/comp')).toBeUndefined();
  });
  it('renders names from the host as text only', () => {
    const html = renderToStaticMarkup(<FileMenu id="m" label="Files" active={0} onPick={() => {}} onHover={() => {}} items={[{ path: '/a/<img src=x onerror=1>‮gnp.sh', display: '<img src=x onerror=1>‮gnp.sh' }]} />);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('‮');
    expect(html).toContain('role="option"');
    const cmd = renderToStaticMarkup(<CommandMenu id="m" label="Commands" active={0} onPick={() => {}} onHover={() => {}} items={[{ ...C('x'), description: '<script>alert(1)</script>' }]} />);
    expect(cmd).not.toContain('<script');
    expect(plain('a\u0000b⁦c﻿')).toBe('a·b·c·');
  });
});

describe('shell history', () => {
  it('walks back, stops at the oldest, and returns what was being typed', () => {
    const list = ['one', 'two'];
    const a = recall(list, null, 'dr', -1)!;
    expect(a.value).toBe('two');
    const b = recall(list, a.state, 'two', -1)!;
    expect(b.value).toBe('one');
    expect(recall(list, b.state, 'one', -1)).toBeNull();
    const c = recall(list, recall(list, b.state, 'one', 1)!.state, 'two', 1)!;
    expect(c.value).toBe('dr');
    expect(recall(list, c.state, 'dr', 1)).toBeNull();
    expect(recall([], null, '', -1)).toBeNull();
  });
  it('leaves the arrows alone inside a command with several lines', () => {
    expect(onFirstLine('a\nb', 1)).toBe(true);
    expect(onFirstLine('a\nb', 2)).toBe(false);
    expect(onLastLine('a\nb', 1)).toBe(false);
    expect(onLastLine('a\nb', 3)).toBe(true);
  });
  it('keeps the ! out of the field', () => {
    expect(shown('!make')).toBe('make');
    expect(lead('!make')).toBe(1);
    expect(shown('make!')).toBe('make!');
    expect(lead(' !make')).toBe(0);
  });
});

describe('clipboard', () => {
  const f = (name: string, type = 'image/png') => ({ name, type });
  it('takes pictures and files, also when a folder puts their names beside them', () => {
    expect(clipKind({ files: [f('image.png')], text: '', html: '' })).toBe('files');
    expect(clipKind({ files: [f('image.png')], text: '', html: '<img src="https://x/y.png">' })).toBe('files');
    expect(clipKind({ files: [f('a.pdf', 'application/pdf'), f('b.png')], text: 'a.pdf\nb.png', html: '' })).toBe('files');
    expect(clipKind({ files: [f('b.png')], text: '/Users/p/Desktop/b.png', html: '' })).toBe('files');
  });
  it('takes the text of a spreadsheet, not the picture of it', () => {
    expect(clipKind({ files: [f('image.png')], text: '1\t2', html: '<table><tr><td>1</td></tr></table>' })).toBe('text');
  });
  it('sees a picture that only comes as HTML', () => {
    expect(clipKind({ files: [], text: '', html: '<meta charset="utf-8"><img src="https://x/y.png">' })).toBe('image-html');
    expect(clipKind({ files: [], text: 'hi', html: '<b>hi</b><img src="x">' })).toBe('text');
    expect(clipKind({ files: [], text: '', html: '' })).toBe('none');
  });
  it('reads one lone image out of HTML without rendering it', () => {
    expect(onlyImage('<!--StartFragment--><a href="x"><img alt="A cat" src=\'https://x/y.png?a=1&amp;b=2\'></a>')).toEqual({ src: 'https://x/y.png?a=1&b=2', alt: 'A cat' });
    expect(onlyImage('<img src="a"><img src="b">')).toBeNull();
    expect(onlyImage('<p>text</p><img src="a">')).toBeNull();
    expect(onlyImage('<style>img{}</style><img data-src="no" src="yes">')).toEqual({ src: 'yes', alt: '' });
    expect(onlyImage('<img alt="none">')).toBeNull();
  });
  it('decodes data urls itself', () => {
    expect(dataUrlBytes('data:image/png;base64,iVBO')).toMatchObject({ mime: 'image/png' });
    expect([...dataUrlBytes('data:text/plain,a%20b')!.bytes]).toEqual([97, 32, 98]);
    expect(dataUrlBytes('https://x/y.png')).toBeNull();
    expect(dataUrlBytes('data:image/png;base64,***')).toBeNull();
  });
  it('tells images from files, and what the terminal shows as an image', () => {
    expect(isImageFile({ name: 'IMG_1.HEIC', type: '' })).toBe(true);
    expect(isImageFile({ name: 'x', type: 'image/heic' })).toBe(true);
    expect(isImageFile({ name: 'logo.svg', type: 'image/svg+xml' })).toBe(false); // text: Claude reads it as a file
    expect(isImageFile({ name: 'a.pdf', type: 'application/pdf' })).toBe(false);
    expect(pastesAsImage('/up/a b.JPG')).toBe(true);
    expect(pastesAsImage('/up/a.heic')).toBe(false);
  });
});

describe('/rename', () => {
  it('is a name, on one line and nothing else', () => {
    expect(['/rename Tide Maps', '  /rename\tx ', '/rename', '/rename  ', '/renamed x', 'say /rename x', '/rename a\nb'].map(renameIn)).toEqual(['Tide Maps', 'x', undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('markup', () => {
  // static rendering reads the store's initial state
  const host = () => Object.assign(useDeck.getInitialState(), { hosts: [{ id: 'desktop', name: 'desktop', self: true, link: { state: 'open', since: 0, restarting: false, attempts: 0 }, sessions: [], loaded: true, shells: [] }] });
  const draw = (s: SessionSummary, l: LiveState | null = live(), tidy = false) => { host(); return renderToStaticMarkup(<Composer host="desktop" session={s} live={l} leafId="p" focused={false} tidy={tidy} />); };

  it('rests with seven kinds of mark: field, attach, sent, mode, effort, model, send', () => {
    resetDrafts();
    const html = draw(session({ model: { id: 'claude-opus-5-5', label: 'Opus 5.5' } }));
    expect(html.match(/<button/g)).toHaveLength(7); // one of them stands for all three in a narrow pane
    expect(html).toContain('>Opus 5.5<');
    expect(html).toContain('placeholder="Message synth-4"');
    expect(html).toContain('>Auto<');
    expect(html).toContain('>high effort<');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Send"/);
  });
  it('is one line with a mouse where there is little height, until it holds more than words', () => {
    const box = (tidy = true) => /class="cbox([^"]*)"/.exec(draw(session(), live(), tidy))![1]!;
    resetDrafts(); expect([box(), box(false)]).toEqual([' rest one', ' rest']);
    writeDraft('desktop', 's1', { text: 'a few words' }); expect(box()).toBe(' one');
    writeDraft('desktop', 's1', { text: '!ls' }); expect(box()).toBe(''); // what runs where has to be read
    resetDrafts(); writeDraft('desktop', 's1', { text: '[Image #1]', attachments: [img(1)] }); expect(box()).toBe('');
  });
  it('is a shell from the first character', () => {
    resetDrafts();
    writeDraft('desktop', 's1', { text: '!' });
    const html = draw(session());
    expect(html).toContain('comp is-shell');
    expect(html).toContain('aria-label="Shell command"');
    expect(html).toContain('Runs in ');
    expect(html).toContain(' on desktop. Claude sees the output');
    expect(html).toContain('>Run<');
    expect(html).not.toContain('high effort');
  });
  it('offers a shell when ! meets a busy Claude', () => {
    resetDrafts();
    writeDraft('desktop', 's1', { text: '!make' });
    expect(draw(session({ state: 'working' }), live({ busy: true }))).toContain('Run this in a shell');
  });
  it('reads only where it cannot type', () => {
    expect(draw(session({ kind: 'interactive' }))).toMatch(/Running in a terminal on desktop\. Read only here.*Start a background copy/s);
    expect(draw(session({ kind: 'ended', pid: undefined }), null)).toMatch(/This session has ended.*Continue in background/s);
  });
  it('says a dark session sleeps, offers Resume, and lets a message wake it', () => {
    resetDrafts();
    writeDraft('desktop', 's1', { text: 'wake up' });
    const html = draw(session({ pid: undefined, attachable: false, state: 'stopped' }), null);
    expect(html).toContain('Not running since Fri, Nov 13, 10:07 PM. Sending a message resumes it');
    expect(html).toContain('>Resume<');
    expect(html).not.toMatch(/disabled=""[^>]*aria-label="Send"/);
  });
  it('shows what is attached, what is uploading and what failed', () => {
    const html = renderToStaticMarkup(<AttachmentStrip host="desktop" sid="s1" text="[Image #4] [Pasted text #5 +40 lines] [Image #6] gone" attachments={[
      img(4, { status: 'uploading', progress: 0.4, name: 'road.png' }), { n: 5, kind: 'paste', name: 'Pasted text', status: 'ready', key: 'p', text: 'x\n'.repeat(40) }, img(6, { status: 'error', error: 'Could not upload bad.png', name: 'bad.png' }), img(7),
    ]} />);
    expect(html.match(/<li/g)).toHaveLength(3); // 7 is no longer in the text
    expect(html).toContain('aria-valuenow="40"');
    expect(html).toContain('Pasted text, 41 lines');
    expect(html).toContain('Type it instead');
    expect(html).toContain('Could not upload bad.png');
    expect(html).toContain('Try again');
  });
});
