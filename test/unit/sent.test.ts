import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Item, MediaRef } from '../../shared/types.ts';
import { draftFrom, pastOf } from '../../client/src/composer/past.ts';
import { background, sendDraft } from '../../client/src/composer/send.ts';
import { insertedPart } from '../../client/src/composer/TokenField.tsx';
import { putMessage } from '../../client/src/composer/uploads.ts';
import { api, ApiError } from '../../client/src/lib/api.ts';
import * as D from '../../client/src/lib/drafts.ts';
import { useDeck } from '../../client/src/lib/store.ts';
import { cleanRow, KEEP, KEEP_MS, keep, logSent, logState, resetSent, sentRows, type SentRow } from '../../client/src/lib/sent.ts';

const H = 'box', S = 's1', T = 1_780_000_000_000;
const row = (id: string, o: Partial<SentRow> = {}): SentRow => ({ id, host: H, sid: S, name: 'n', ts: T, text: `text ${id}`, files: [], state: 'sent', ...o });
const pic = (n: number, o: Partial<D.DraftAttachment> = {}): D.DraftAttachment => ({ n, kind: 'image', name: `a${n}.png`, status: 'ready', key: `k${n}`, path: `/up/a${n}.png`, mime: 'image/png', ...o });
const media = (n: number, o: Partial<MediaRef> = {}): MediaRef => ({ id: `m${n}`, origin: 'block', name: `Image ${n}`, mime: 'image/png', ts: T, how: 'pasted', source: { sid: S }, ...o }) as MediaRef;
const said = (id: string, text: string, o: Partial<Extract<Item, { k: 'user' }>> = {}): Item => ({ k: 'user', id, ts: T, text, media: [], ...o });
beforeEach(() => { D.resetDrafts(); resetSent(); });

describe('what was sent is kept', () => {
  it('before it goes out, and how it went after', () => {
    D.writeDraft(H, S, { text: 'Look at [Image #1]', attachments: [pic(1, { thumb: 'blob:x' })], caret: 0 });
    D.startPending(H, S, { id: 'a', segments: [{ t: 'text', text: 'Look at ' }, { t: 'image', path: '/up/a1.png', n: 1 }], mode: 'message', command: false, attachments: [pic(1, { thumb: 'blob:x' })] });
    expect(sentRows()).toMatchObject([{ id: 'a', host: H, sid: S, text: 'Look at [Image #1]', state: 'sending', files: [{ n: 1, path: '/up/a1.png' }] }]);
    expect(sentRows()[0]!.files[0]).not.toHaveProperty('thumb'); // an address of this page only
    D.failPending(H, S, 'a', 'The server was not there');
    expect(sentRows()[0]).toMatchObject({ state: 'failed', error: 'The server was not there' });
    D.startPending(H, S, { id: 'c', segments: [{ t: 'text', text: 'ho' }], mode: 'message', command: false, attachments: [] });
    D.failPending(H, S, 'c', 'Can’t reach the deck. It may have arrived all the same: look before you send it again');
    expect(sentRows().find(r => r.id === 'c')).toMatchObject({ state: 'unconfirmed' });
    D.clearDraft(H, S);
    D.startPending(H, S, { id: 'b', segments: [{ t: 'text', text: 'hi' }], mode: 'message', command: false, attachments: [] });
    D.acceptPending(H, S, 'b', false, {});
    expect(sentRows().find(r => r.id === 'b')!.state).toBe('sent');
    logState('b', 'unconfirmed'); expect(sentRows().find(r => r.id === 'b')!.state).toBe('sent'); // what was taken was sent
    logState('none', 'failed'); expect(sentRows()).toHaveLength(3);
  });
  it('newest first, each once, not without end', () => {
    const old = [row('x', { ts: T - KEEP_MS - 1 }), row('a', { ts: T - 5 }), row('b', { ts: T - 1 })];
    expect(keep(old, [row('a', { ts: T - 5, text: 'newer' })], T).map(r => [r.id, r.text])).toEqual([['b', 'text b'], ['a', 'newer']]);
    expect(keep(Array.from({ length: KEEP + 50 }, (_, i) => row(`r${i}`, { ts: T - i })), [], T)).toHaveLength(KEEP);
  });
  it('reads back what it knows', () => {
    expect(cleanRow(row('a', { files: [pic(1)] }))).toEqual(row('a', { files: [pic(1)] }));
    for (const x of [null, 5, {}, { ...row('a'), id: 1 }, { ...row('a'), ts: 'x' }]) expect(cleanRow(x)).toBeUndefined();
    expect(cleanRow({ ...row('a'), state: 'odd', files: [{ n: 'x' }, null, pic(2)], name: 4 })).toMatchObject({ state: 'unconfirmed', name: '', files: [{ n: 2 }] });
  });
});

describe('the list', () => {
  it('has what this browser sent and what the conversation recorded, each once', () => {
    const rows = [row('a', { text: 'Fix [Image #1] now', ts: T, files: [pic(1)] }), row('f', { text: 'never arrived', ts: T + 50, state: 'failed', error: 'gone' }), row('o', { sid: 's2', ts: T + 90 })];
    const items = [said('u0', 'from the phone', { ts: T - 5000 }), said('u1', 'Fix [Image #26] now', { ts: T + 10, media: [media(26)] }), said('u2', 'never arrived', { ts: T + 60 }), said('u3', '  ', {}), { k: 'turn', id: 't', ts: T, durMs: 1 } as Item];
    const list = pastOf(rows, items, { host: H, sid: S, all: false, find: '' });
    expect(list.map(p => [p.key, p.state])).toEqual([['i:u2', 'sent'], ['r:f', 'failed'], ['r:a', 'sent'], ['i:u0', 'sent']]); // one that failed and was sent again is two
    expect(list[2]!.thumbs).toHaveLength(1);
    expect(pastOf(rows, items, { host: H, sid: S, all: true, find: '' })[0]!.key).toBe('r:o');
    expect(pastOf(rows, items, { host: H, sid: S, all: false, find: 'PHONE' }).map(p => p.key)).toEqual(['i:u0']);
  });
  it('what is in the conversation was sent, whatever was thought of it', () => {
    expect(pastOf([row('a', { text: 'hello', state: 'unconfirmed', error: 'x' })], [said('u', 'hello')], { host: H, sid: S, all: false, find: '' })).toMatchObject([{ key: 'r:a', state: 'sent' }]);
  });
  it('the same words sent twice are two', () => {
    const list = pastOf([row('a', { text: 'status?', ts: T }), row('b', { text: 'status?', ts: T + 60_000 })], [said('u1', 'status?', { ts: T + 5 }), said('u2', 'status?', { ts: T + 60_005 })], { host: H, sid: S, all: false, find: '' });
    expect(list.map(p => p.key)).toEqual(['r:b', 'r:a']);
  });
});

describe('back in the box', () => {
  it('as it was, with its pictures where they are', async () => {
    const p = pastOf([row('a', { text: 'See [Image #1] and [Pasted text #1 +1 lines]', files: [pic(1), { n: 1, kind: 'paste', name: 'Pasted text', status: 'ready', key: 'p', text: 'x\ny' }] })], [], { host: H, sid: S, all: false, find: '' })[0]!;
    const d = await draftFrom(p, H);
    putMessage(H, S, d.text, d.files);
    const box = D.draftOf(H, S);
    expect(box.text).toBe('See [Image #1] and [Pasted text #1 +1 lines]');
    expect(box.attachments.map(a => [a.kind, a.n, a.status, a.path, a.text])).toEqual([['image', 1, 'ready', '/up/a1.png', undefined], ['paste', 1, 'ready', undefined, 'x\ny']]);
    expect(box.attachments[0]!.key).not.toBe('k1');
    expect(D.pendingOf(H, S)).toEqual([]); // nothing is sent
  });
  it('after what is in the box, under numbers that are free', async () => {
    D.writeDraft(H, S, { text: 'New [Image #1]', attachments: [pic(1, { path: '/up/new.png' })], caret: 0 });
    putMessage(H, S, 'Old [Image #1]', [pic(1)]);
    const box = D.draftOf(H, S);
    expect(box.text).toBe('New [Image #1]\n\nOld [Image #2]');
    expect(box.attachments.map(a => [a.n, a.path])).toEqual([[1, '/up/new.png'], [2, '/up/a1.png']]);
  });
  it('from the conversation: its pictures in their places, its pasted text whole', async () => {
    const item = vi.spyOn(api, 'item').mockResolvedValue({ item: said('u', ''), input: { text: 'A [Image #31] b [Image #32] <pasted_content id="1">\nline one\nline two\n</pasted_content id="1">\n' }, output: '', outputTruncated: false } as never);
    const it0 = said('u', 'A [Image #31] b [Image #32]', { media: [media(31, { path: '/up/x.png', exists: true }), media(32)], pasted: [{ id: '1', lines: 2, head: 'line one' }] });
    const p = pastOf([], [it0], { host: H, sid: S, all: false, find: '' })[0]!, d = await draftFrom(p, H);
    expect(d.text.replace(/\s+/g, ' ')).toMatch(/^A \[Image #1\] b \[Image #2\] \[Pasted text #1/);
    expect(d.files.map(a => [a.kind, a.n, a.path, !!a.from, a.text])).toEqual([['paste', 1, undefined, false, 'line one\nline two'], ['image', 1, '/up/x.png', false, undefined], ['image', 2, undefined, true, undefined]]);
    item.mockRestore();
  });
  it('for another server its pictures are brought over', async () => {
    const p = pastOf([row('a', { text: '[Image #1]', files: [pic(1)] })], [], { host: 'other', sid: 'z', all: true, find: '' })[0]!, d = await draftFrom(p, 'other');
    expect([d.files[0]!.path, !!d.files[0]!.from]).toEqual([undefined, true]);
    putMessage('other', 'z', d.text, [{ ...d.files[0]!, from: () => Promise.reject(new Error('gone')) }]);
    await new Promise(f => setTimeout(f, 0));
    expect(D.draftOf('other', 'z').attachments[0]).toMatchObject({ status: 'error', error: 'Could not upload a1.png' });
  });
  it('a picture without a word for it is named at the end', async () => {
    const d = await draftFrom(pastOf([], [said('u', 'Look', { media: [media(4)] })], { host: H, sid: S, all: false, find: '' })[0]!, H);
    expect(d.text).toBe('Look [Image #1]');
  });
  it('fit leaves a message alone that clashes with nothing', () => { expect(D.fit({ text: '', attachments: [], caret: 0, rev: 0 }, 'x [Image #1]', [pic(1)])).toEqual({ text: 'x [Image #1]', files: [pic(1)] }); });
});

vi.mock('../../client/src/terminal/asked.ts', () => ({ startAsked: vi.fn(), newHere: vi.fn() }));
const { startAsked } = await import('../../client/src/terminal/asked.ts');
describe('a message to a session that is asleep', () => {
  const session = { host: H, sid: S, name: 'old', kind: 'background', cwd: '/w', shortId: 'b0a7c0de' } as never;
  const wake = (attachable: boolean): void => { useDeck.setState({ hosts: [{ id: H, name: 'h', sessions: [{ sid: S, host: H, name: 'old', kind: 'background', attachable, ...(attachable ? { pid: 7 } : {}) }], shells: [] }] as never }); };
  it('is sent once the person has answered what Claude asks first, in a shell', async () => {
    wake(false);
    const send = vi.spyOn(api, 'send').mockResolvedValueOnce({ ok: false, error: 'blocked', message: 'The session is waiting for an answer. Answer it first.' }).mockResolvedValueOnce({ ok: true, queued: false, numbers: {} });
    vi.mocked(startAsked).mockImplementation(async o => { expect(o.found()).toBeUndefined(); setTimeout(() => wake(true), 20); await new Promise(f => setTimeout(f, 60)); return o.found(); });
    D.writeDraft(H, S, { text: 'go ahead', attachments: [], caret: 0 }); await sendDraft(session);
    expect(vi.mocked(startAsked).mock.calls.at(-1)![0]).toMatchObject({ host: H, cwd: '/w', command: 'claude attach b0a7c0de', open: false }); expect(send).toHaveBeenCalledTimes(2);
    const [a, b] = send.mock.calls.map(c => c[2]); expect([a!.trust, b!.segments, a!.clientId === b!.clientId]).toEqual([true, a!.segments, false]); // another request: the first has its answer
    expect([D.draftOf(H, S).text, D.pendingOf(H, S).map(x => x.state).includes('failed')]).toEqual(['', false]);
    send.mockRestore(); vi.mocked(startAsked).mockReset();
  });
  it('is not sent a second time when anything else went wrong, or it may have arrived', async () => {
    for (const r of [{ ok: false, error: 'not-accepted', message: 'x' }, { ok: false, error: 'blocked', message: 'x', certain: false }] as const) {
      wake(false); const send = vi.spyOn(api, 'send').mockResolvedValue(r);
      D.writeDraft(H, S, { text: 'once', attachments: [], caret: 0 }); await sendDraft(session); expect([send.mock.calls.length, vi.mocked(startAsked).mock.calls.length]).toEqual([1, 0]);
      for (const p of D.pendingOf(H, S)) D.dropPending(H, S, p.id); send.mockRestore();
    }
    wake(true); const send = vi.spyOn(api, 'send').mockResolvedValue({ ok: false, error: 'blocked', message: 'x' }); // one that runs: its question is in the chat
    D.writeDraft(H, S, { text: 'once', attachments: [], caret: 0 }); await sendDraft({ ...(session as object), pid: 7 } as never); expect([send.mock.calls.length, vi.mocked(startAsked).mock.calls.length]).toEqual([1, 0]);
    for (const p of D.pendingOf(H, S)) D.dropPending(H, S, p.id); send.mockRestore();
    wake(false); const no = vi.spyOn(api, 'send').mockResolvedValue({ ok: false, error: 'blocked', message: 'x' }); vi.mocked(startAsked).mockResolvedValue(undefined); // they closed the shell: nothing was started, and it is said
    D.writeDraft(H, S, { text: 'once', attachments: [], caret: 0 }); await sendDraft(session); expect([no.mock.calls.length, D.pendingOf(H, S).map(x => x.state), D.draftOf(H, S).text]).toEqual([1, expect.anything(), expect.anything()]); no.mockRestore(); vi.mocked(startAsked).mockReset();
  });
});

describe('waking one that is asleep', () => {
  const session = { host: H, sid: S, name: 'old', kind: 'background', cwd: '/w', shortId: 'b0a7c0de', attachable: false } as never;
  it('is as for a message; what Claude asks is answered in a shell; an older server does it its own way', async () => {
    const wake = vi.spyOn(api, 'wake').mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: 'blocked', message: 'x' }).mockResolvedValueOnce({ ok: false, error: 'attach-failed', message: 'x' }), act = vi.spyOn(api, 'act').mockResolvedValue({ ok: true });
    expect(await background(session)).toBe(true); expect(act).not.toHaveBeenCalled();
    vi.mocked(startAsked).mockImplementation(async o => { o.onShell?.('k'); return session; }); const shells: string[] = [];
    expect(await background(session, k => shells.push(k))).toBe(true); expect([shells, vi.mocked(startAsked).mock.calls.at(-1)![0].command]).toEqual([['k'], 'claude attach b0a7c0de']);
    await expect(background(session)).rejects.toThrow('Couldn’t reach Claude'); expect(act).not.toHaveBeenCalled();
    wake.mockRejectedValueOnce(new ApiError(404, 'not-found', 'x')); expect(await background(session)).toBe(true); expect(act).toHaveBeenCalledWith(H, S, 'background', { trust: true });
    wake.mockRestore(); act.mockRestore(); vi.mocked(startAsked).mockReset();
  });
});

describe('/rename in the message box', () => {
  const session = { host: H, sid: S, name: 'old' } as never;
  it('is a rename, and nothing is sent', async () => {
    const rename = vi.spyOn(api, 'rename').mockResolvedValue({ ok: true, name: 'New' }), send = vi.spyOn(api, 'send');
    D.writeDraft(H, S, { text: '/rename New', attachments: [pic(1)], caret: 0 }); // a picture that was taken out of the text again
    await sendDraft(session);
    expect(rename).toHaveBeenCalledWith(H, S, 'New'); expect(send).not.toHaveBeenCalled(); expect(D.draftOf(H, S).text).toBe('');
    rename.mockRestore(); send.mockRestore();
  });
  it('comes back when it fails, but not over what was typed meanwhile', async () => {
    let fail: (e: Error) => void = () => {};
    const rename = vi.spyOn(api, 'rename').mockImplementation(() => new Promise((_ok, no) => { fail = no; }));
    D.writeDraft(H, S, { text: '/rename New', attachments: [], caret: 0 });
    let p = sendDraft(session); fail(new Error('gone')); await p;
    expect(D.draftOf(H, S).text).toBe('/rename New');
    p = sendDraft(session); D.writeDraft(H, S, { text: 'The next message', attachments: [pic(1)], caret: 0 }); fail(new Error('gone')); await p;
    expect(D.draftOf(H, S)).toMatchObject({ text: 'The next message', attachments: [{ n: 1 }] });
    rename.mockRestore();
  });
});

describe('what a keyboard puts in at once', () => {
  it('is what is new before the caret', () => {
    expect(insertedPart('Hi !', 'Hi there !', 8)).toEqual({ start: 2, text: ' there' });
    expect(insertedPart('', 'all', 3)).toEqual({ start: 0, text: 'all' });
    expect(insertedPart('abc', 'ab', 2)).toBeUndefined(); // something went
    expect(insertedPart('one two', 'one THREE', 9)).toBeUndefined(); // something was replaced
    expect(insertedPart('same', 'same', 4)).toBeUndefined();
  });
});

describe('a message that is logged again', () => { it('replaces itself', () => { const ts = Date.now(); logSent({ ...row('a', { ts }) }); logSent({ ...row('a', { ts }), text: 'again' }); expect(sentRows().map(r => r.text)).toEqual(['again']); }); });
