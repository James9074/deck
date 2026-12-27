import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Item, Segment, SessionSummary } from '../../shared/types.ts';

// a localStorage for node, in place before the store is loaded
const data = new Map<string, string>();
let full = false;
vi.stubGlobal('localStorage', {
  getItem: (k: string) => data.get(k) ?? null, removeItem: (k: string) => void data.delete(k), key: (i: number) => [...data.keys()][i] ?? null,
  setItem: (k: string, v: string) => { if (full) throw new Error('QuotaExceededError'); data.set(k, v); },
  get length() { return data.size; },
});

const D = await import('../../client/src/lib/drafts.ts');
const { useDeck } = await import('../../client/src/lib/store.ts');
const { reloadGuards } = await import('../../client/src/lib/deck.ts');
type Att = import('../../client/src/lib/drafts.ts').DraftAttachment;

const H = 'desktop', S = 'sid-1', KEY = 'deck.draft.v1:desktop/sid-1';
const img = (n: number, o: Partial<Att> = {}): Att => ({ n, kind: 'image', name: `shot ${n}.png`, status: 'ready', path: `/up/shot-${n}.png`, key: `k${n}`, thumb: `/api/h/desktop/media/m${n}/thumb?w=160`, ...o });
const user = (id: string, text: string, ts: number, o: Partial<Extract<Item, { k: 'user' }>> = {}): Item => ({ k: 'user', id, ts, text, media: [], ...o });
const T = Date.now();
const start = (text: string, segments: Segment[], o: { files?: Att[]; mode?: 'message' | 'shell'; command?: boolean; id?: string; ts?: number } = {}) => {
  D.writeDraft(H, S, { text, attachments: o.files ?? [] });
  return D.startPending(H, S, { id: o.id ?? 'm1', segments, mode: o.mode ?? 'message', command: o.command ?? false, attachments: o.files ?? [], ts: o.ts ?? T });
};
const t = (text: string): Segment => ({ t: 'text', text });

beforeEach(() => { D.resetDrafts(); data.clear(); full = false; useDeck.setState({ hosts: [] }); });
afterEach(() => { vi.useRealTimers(); });

describe('drafts', () => {
  it('survive a reload with caret, attachments and paths', () => {
    D.updateDraft(H, S, () => ({ text: 'see [Image #4] ', caret: 4, attachments: [img(4, { progress: 0.5 })] }));
    D.flush();
    D.resetDrafts();
    const d = D.draftOf(H, S);
    expect(d).toMatchObject({ text: 'see [Image #4] ', caret: 4 });
    expect(d.attachments).toEqual([expect.objectContaining({ n: 4, path: '/up/shot-4.png', status: 'ready', key: 'k4' })]);
    expect(d.attachments[0]).not.toHaveProperty('progress');
  });
  it('belong to one host and session', () => {
    D.writeDraft(H, S, { text: 'a' });
    expect(D.draftOf('macbook', S).text).toBe('');
    expect(D.draftOf(H, 'other').text).toBe('');
  });
  it('leave nothing behind when empty', () => {
    D.writeDraft(H, S, { text: 'a' }); D.flush();
    expect(data.has(KEY)).toBe(true);
    D.clearDraft(H, S); D.flush();
    expect(data.has(KEY)).toBe(false);
  });
  it('do not keep local picture addresses, and keep long pastes out of localStorage', () => {
    D.writeDraft(H, S, { text: 'x', attachments: [img(1, { thumb: 'blob:abc' }), { n: 2, kind: 'paste', name: 'Pasted text', status: 'ready', key: 'p', text: 'z'.repeat(100_000) }] });
    D.flush();
    expect(data.get(KEY)!.length).toBeLessThan(2000);
    D.resetDrafts();
    const [a, b] = D.draftOf(H, S).attachments;
    expect(a!.thumb).toBeUndefined();
    expect(b).toMatchObject({ kind: 'paste', stashed: true, status: 'uploading' }); // until its text comes back from the stash
  });
  it('shrug off a corrupt or hostile save', () => {
    for (const raw of ['{', 'null', '{"v":1}', '{"v":9,"text":"x"}', '[]']) { data.set(KEY, raw); D.resetDrafts(); expect(D.draftOf(H, S).text).toBe(''); }
    data.set(KEY, JSON.stringify({ v: 1, at: T, text: 'ok', caret: 999, files: [{ n: 1, kind: 'image', name: 'a', status: 'ready', thumb: 'https://evil.example/x.png' }, { n: -1, kind: 'image', name: 'b' }, 7, null], pending: [{ id: 'x' }, 3], shell: [1, 'ls'] }));
    D.resetDrafts();
    const d = D.draftOf(H, S);
    expect(d).toMatchObject({ text: 'ok', caret: 2 });
    expect(d.attachments).toHaveLength(1);
    expect(d.attachments[0]!.thumb).toBeUndefined();
    expect(D.pendingOf(H, S)).toEqual([]);
    expect(D.shellHistory(H, S)).toEqual(['ls']);
  });
  it('stay usable when storage is full', () => {
    full = true;
    D.writeDraft(H, S, { text: 'still here' });
    expect(() => D.flush()).not.toThrow();
    expect(D.draftOf(H, S).text).toBe('still here');
  });
  it('are pruned after weeks', () => {
    data.set(KEY, JSON.stringify({ v: 1, at: T - 90 * 86_400_000, text: 'old' }));
    data.set('deck.draft.v1:desktop/new', JSON.stringify({ v: 1, at: T, text: 'new' }));
    data.set('deck.ui.v1', '{}');
    D.prune();
    expect([...data.keys()].sort()).toEqual(['deck.draft.v1:desktop/new', 'deck.ui.v1']);
  });
  it('tell the field when something else changed the text', () => {
    const a = D.draftOf(H, S).rev;
    D.updateDraft(H, S, () => ({ text: 'typed' }));
    expect(D.draftOf(H, S).rev).toBe(a);
    D.writeDraft(H, S, { text: 'written' });
    expect(D.draftOf(H, S).rev).toBeGreaterThan(a);
  });
});

describe('sending', () => {
  it('empties the box, shows a bubble and guards the reload', () => {
    const busy = () => [...reloadGuards].some(g => g());
    expect(busy()).toBe(false);
    start('see [Image #4]', [t('see '), { t: 'image', path: '/up/shot-4.png', n: 4 }], { files: [img(4)] });
    expect(D.draftOf(H, S)).toMatchObject({ text: '', attachments: [] });
    expect(D.pendingOf(H, S)[0]).toMatchObject({ state: 'sending', inFlight: true, text: 'see [Image #4]', thumbs: [{ src: '/api/h/desktop/media/m4/thumb?w=160', name: 'shot 4.png' }] });
    expect(busy()).toBe(true);
    D.acceptPending(H, S, 'm1', false, { 4: 6 });
    expect(D.pendingOf(H, S)[0]).toMatchObject({ inFlight: false, text: 'see [Image #6]' });
    expect(D.pendingOf(H, S)[0]!.attachments[0]!.n).toBe(6);
    expect(busy()).toBe(false);
  });
  it('puts a failed message back into an empty box', () => {
    start('hello [Image #4]', [t('hello ')], { files: [img(4)] });
    expect(D.failPending(H, S, 'm1', 'why')).toBe(true);
    expect(D.draftOf(H, S)).toMatchObject({ text: 'hello [Image #4]' });
    expect(D.draftOf(H, S).attachments[0]!.path).toBe('/up/shot-4.png');
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('never overwrites a box that is in use, and gives the message back on request', () => {
    start('first [Image #4] [File #1 a.txt]', [t('first ')], { files: [img(4), { n: 1, kind: 'file', name: 'a.txt', status: 'ready', path: '/a.txt', key: 'f1' }] });
    D.writeDraft(H, S, { text: 'second [Image #4] [File #1 b.txt]', attachments: [img(4, { path: '/up/other.png', key: 'k4b' }), { n: 1, kind: 'file', name: 'b.txt', status: 'ready', path: '/b.txt', key: 'f2' }] });
    expect(D.failPending(H, S, 'm1', 'why')).toBe(false);
    expect(D.draftOf(H, S).text).toBe('second [Image #4] [File #1 b.txt]');
    expect(D.pendingOf(H, S)[0]).toMatchObject({ state: 'failed', error: 'why' });
    D.putBack(H, S, 'm1');
    const d = D.draftOf(H, S);
    expect(d.text).toBe('first [Image #5] [File #2 a.txt]\n\nsecond [Image #4] [File #1 b.txt]');
    expect(d.attachments.map(a => [a.kind, a.n, a.path])).toEqual([['image', 4, '/up/other.png'], ['file', 1, '/b.txt'], ['image', 5, '/up/shot-4.png'], ['file', 2, '/a.txt']]);
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('does not lose a message when the page is reloaded while it is on its way', () => {
    start('important', [t('important')], { ts: T - 60_000 });
    D.resetDrafts();
    expect(D.pendingOf(H, S)[0]).toMatchObject({ text: 'important', state: 'unconfirmed', inFlight: false }); // nobody knows: it says so
    D.settlePending(H, S, [user('u1', 'important', T - 59_000)]);
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('remembers ! commands, newest last, without repeats', () => {
    start('!ls', [t('ls')], { mode: 'shell', id: 'a' });
    start('!make', [t('make')], { mode: 'shell', id: 'b' });
    start('!ls', [t('ls')], { mode: 'shell', id: 'c' });
    D.settlePending(H, S, [{ k: 'shell', id: 's0', ts: T - 900_000, cmd: 'git status', stdout: '', stderr: '', running: false, truncated: false }]);
    expect(D.shellHistory(H, S)).toEqual(['git status', 'make', 'ls']);
  });
});

describe('matching the transcript', () => {
  it('drops a message once it is recorded, whatever its numbers became', () => {
    start('match [Image #4] with [Image #5] please', [t('match '), { t: 'image', path: '/a.png', n: 4 }, t(' with '), { t: 'image', path: '/b.png', n: 5 }, t(' please')]);
    D.settlePending(H, S, [user('u1', 'match [Image #7] with [Image #8] please', T + 500)]);
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('never takes an older message for a new one', () => {
    const old = user('u0', 'continue', T - 30_000);
    D.settlePending(H, S, [old]);
    start('continue', [t('continue')]);
    D.settlePending(H, S, [old]);
    expect(D.pendingOf(H, S)).toHaveLength(1);
    D.settlePending(H, S, [user('far', 'continue', T - 3_600_000), old]); // earlier turns loaded by scrolling up
    expect(D.pendingOf(H, S)).toHaveLength(1);
    D.settlePending(H, S, [old, user('u1', 'continue', T + 900)]);
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('matches two equal messages in order, one record each', () => {
    start('again', [t('again')], { id: 'a' });
    start('again', [t('again')], { id: 'b', ts: T + 10 });
    D.settlePending(H, S, [user('u1', 'again', T + 500)]);
    expect(D.pendingOf(H, S).map(p => p.id)).toEqual(['b']);
    D.settlePending(H, S, [user('u1', 'again', T + 500), user('u2', 'again', T + 600)]);
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('matches files, pastes, shell commands, commands and picture-only messages', () => {
    const p = (segments: Segment[], text = '', mode: 'message' | 'shell' = 'message', command = false) => ({ segments, text, mode, command });
    const paste = 'alpha\nbeta\ngamma';
    expect(D.records(p([t('read '), { t: 'file', path: '/home/a b.txt' }, t(' now')]), user('u', 'read @/home/a b.txt  now', T))).toBe(true);
    expect(D.records(p([t('look at '), { t: 'paste', text: paste }]), user('u', `look at [Pasted text #3 +2 lines]`, T))).toBe(true);
    expect(D.records(p([t('look at '), { t: 'paste', text: paste }]), user('u', `look at <pasted_content id="3">\n${paste}\n</pasted_content>`, T))).toBe(true);
    expect(D.records(p([t('look at '), { t: 'paste', text: paste }]), user('u', `look at ${paste}`, T))).toBe(true);
    expect(D.records(p([{ t: 'image', path: '/a.png', n: 1 }]), user('u', '[Image #4]', T, { media: [{ id: 'm', origin: 'block', name: 'Image 4', mime: 'image/png', ts: T, source: { sid: S }, how: 'pasted' }] }))).toBe(true);
    expect(D.records(p([{ t: 'image', path: '/a.png', n: 1 }]), user('u', 'hello', T))).toBe(false);
    expect(D.records(p([t('make  -j4 ')], '!make', 'shell'), { k: 'shell', id: 's', ts: T, cmd: 'make -j4', stdout: '', stderr: '', running: true, truncated: false })).toBe(true);
    expect(D.records(p([t('make')], '!make', 'shell'), user('u', 'make', T))).toBe(false);
    expect(D.records(p([t('/card a star')], '/card a star', 'message', true), { k: 'event', id: 'e', ts: T, event: 'command', text: '/card a star' })).toBe(true);
    expect(D.records(p([t('/compact')], '/compact', 'message', true), { k: 'event', id: 'e', ts: T, event: 'compact', text: '' })).toBe(true);
    expect(D.records(p([t('tabs\tand spaces')]), user('u', 'tabs  and spaces', T))).toBe(true);
    expect(D.records(p([t('fix it')]), user('u', 'fix it in the mixer', T))).toBe(false);
    // Claude's name for a pasted block has letters: with words after it, it stayed "Not confirmed"
    const quoted = [t('Is this the right order for the tests, and does the runner already cover any of these?\n\n"'), { t: 'paste', text: paste }, t('"')] as Segment[];
    for (const id of ['dac3', '8391', 'p0a']) expect(D.records(p(quoted), user('u', `Is this the right order for the tests, and does the runner already cover any of these?\n\n" \n\n[Pasted text #${id} +5 lines]\n\n "`, T)), id).toBe(true);
    expect(D.records(p([{ t: 'paste', text: paste }, t(' what is this?')]), user('u', '[Pasted text #dac3 +3 lines] what is this?', T))).toBe(true);
    expect(D.records(p([{ t: 'paste', text: paste }]), user('u', '[Pasted text #dac3 +3 lines]', T, { pasted: [{ id: 'dac3', lines: 3, head: 'alpha' }] }))).toBe(true);
    // written down a little differently, but plainly the same; and not just the same beginning
    const long = 'Could you go through the tide tables and find out which stations miss the second half of June?';
    expect(D.records(p([t(`${long} Is it A\u20114S, or \u200eA\u20114M? Thanks`)]), user('u', `${long} Is it A‑4S, or A‑4M? Thanks`, T))).toBe(true);
    expect([D.records(p([t(`${long} And the map?`)]), user('u', `${long.slice(0, 40)} something else altogether, about the menu and the footer`, T)), D.records(p([t('Run the tests for A')]), user('u', 'Run the tests for B', T))]).toEqual([false, false]);
  });
  it('keeps a queued message in the queue until Claude takes it', () => {
    start('then run the audit', [t('then run the audit')]);
    D.acceptPending(H, S, 'm1', true, {});
    const q = user('q:120', 'then run the audit', T + 300, { queued: true });
    expect(D.queueFor(H, S)).toEqual([{ id: 'm1', text: 'then run the audit' }]);
    D.settlePending(H, S, [q]);
    expect(D.pendingOf(H, S)[0]).toMatchObject({ state: 'queued', itemId: 'q:120' });
    expect(D.queueFor(H, S)).toEqual([{ id: 'q:120', text: 'then run the audit' }]); // once, not twice
    D.settlePending(H, S, []); // a reconnect, nothing loaded yet
    expect(D.pendingOf(H, S)).toHaveLength(1);
    D.settlePending(H, S, [user('u9', 'then run the audit', T + 9000)]); // taken: the queued entry is gone
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('shows what another device queued', () => {
    D.settlePending(H, S, [user('u1', 'go', T - 9000), user('q:7', 'from the phone', T - 400, { queued: true }), user('q:9', 'and this', T - 300, { queued: true })]);
    expect(D.queueFor(H, S).map(x => x.text)).toEqual(['from the phone', 'and this']);
    D.settlePending(H, S, [user('u1', 'go', T - 9000), user('u2', 'from the phone', T)]);
    expect(D.queueFor(H, S)).toEqual([]);
  });
  it('finds a record that arrives before the answer to the request', () => {
    start('fast', [t('fast')]);
    D.settlePending(H, S, [user('u1', 'fast', T + 100)]);
    expect(D.pendingOf(H, S)).toEqual([]);
    D.acceptPending(H, S, 'm1', false, {});
    expect(D.failPending(H, S, 'm1', 'late')).toBe(false);
    expect(D.draftOf(H, S).text).toBe('');
  });
});

describe('not confirmed', () => {
  const session = (o: Partial<SessionSummary>): SessionSummary => ({ sid: S, host: H, kind: 'background', name: 'n', cwd: '/', cwdDisplay: '/', state: 'idle', line: '', startedAt: 0, updatedAt: 0, agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, pid: 1, ...o });
  const put = (o: Partial<SessionSummary>) => useDeck.setState({ hosts: [{ id: H, name: H, self: true, link: { state: 'open', since: 0, restarting: false, attempts: 0 }, sessions: [session(o)], loaded: true, shells: [] }] });

  it('says so 8 s after an accepted send, and never before the answer', () => {
    start('hello', [t('hello')]);
    D.sweep(T + 60_000);
    expect(D.pendingOf(H, S)[0]!.state).toBe('sending');
    D.acceptPending(H, S, 'm1', false, {}, T + 60_000);
    D.sweep(T + 60_000 + D.UNCONFIRMED_MS - 100);
    expect(D.pendingOf(H, S)[0]!.state).toBe('sending');
    D.sweep(T + 60_000 + D.UNCONFIRMED_MS);
    expect(D.pendingOf(H, S)[0]!.state).toBe('unconfirmed');
    expect(D.draftOf(H, S).text).toBe(''); // never sent again, never put back by itself
  });
  it('still settles when the record comes late', () => {
    start('hello', [t('hello')]);
    D.acceptPending(H, S, 'm1', false, {}, T);
    D.sweep(T + D.UNCONFIRMED_MS + 1000);
    D.settlePending(H, S, [user('u1', 'hello', T + 8800)]);
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  // A notice can arrive right after a "!" command with a time from days before: the command had run, and the page said "Not confirmed"
  describe('with a late notice behind it', () => {
    const late = (id: string): Item => ({ k: 'event', id, ts: T - 2 * 86_400_000, event: 'note', text: 'Stopped watching' });
    const shell = (id: string, cmd: string, ts: number): Item => ({ k: 'shell', id, ts, cmd, stdout: '', stderr: '', running: false, truncated: false });
    it('still finds a command', () => {
      start('! ls -l < notes.txt', [t(' ls -l < notes.txt')], { mode: 'shell' });
      D.acceptPending(H, S, 'm1', false, {}, T);
      D.settlePending(H, S, [shell('s1', 'ls -l < notes.txt', T + 400), late('n1')]);
      expect(D.pendingOf(H, S)).toEqual([]);
    });
    it('still finds a message, behind several', () => {
      start('hello', [t('hello')]);
      D.acceptPending(H, S, 'm1', false, {}, T);
      D.settlePending(H, S, [user('u1', 'hello', T + 400), late('n1'), late('n2'), late('n3')]);
      expect(D.pendingOf(H, S)).toEqual([]);
    });
    it('clears one that already said it was not confirmed', () => {
      start('hello', [t('hello')]);
      D.acceptPending(H, S, 'm1', false, {}, T);
      D.sweep(T + D.UNCONFIRMED_MS + 1000);
      expect(D.pendingOf(H, S)[0]!.state).toBe('unconfirmed');
      D.settlePending(H, S, [user('u1', 'hello', T + 400), late('n1')]);
      expect(D.pendingOf(H, S)).toEqual([]);
    });
    it('never takes the same words from days ago for it', () => {
      start('! ls', [t(' ls')], { mode: 'shell' });
      D.acceptPending(H, S, 'm1', false, {}, T);
      D.settlePending(H, S, [shell('s0', 'ls', T - 4 * 86_400_000), user('u0', 'ls', T - 3 * 86_400_000), late('n1')]);
      expect(D.pendingOf(H, S)).toHaveLength(1);
    });
    it('lets a queued message go when Claude took it', () => {
      start('later', [t('later')]);
      D.acceptPending(H, S, 'm1', true, {}, T);
      D.settlePending(H, S, [user('q1', 'later', T + 100, { queued: true })]);
      expect(D.pendingOf(H, S)[0]).toMatchObject({ itemId: 'q1', state: 'queued' });
      D.settlePending(H, S, [user('u1', 'later', T + 100), late('n1')]);
      expect(D.pendingOf(H, S)).toEqual([]);
    });
  });
  it('lets a slash command go quietly: many leave no record', () => {
    start('/model', [t('/model')], { command: true });
    D.acceptPending(H, S, 'm1', false, {}, T);
    D.sweep(T + D.UNCONFIRMED_MS);
    expect(D.pendingOf(H, S)).toEqual([]);
  });
  it('counts a queued message from when Claude has nothing left to do', () => {
    start('later', [t('later')]);
    D.acceptPending(H, S, 'm1', true, {}, T);
    put({ state: 'working', queued: 1 });
    D.sweep(T + 600_000);
    expect(D.pendingOf(H, S)[0]!.state).toBe('queued');
    put({ state: 'needs', queued: 1 });
    D.sweep(T + 601_000);
    put({ state: 'idle', queued: 0 });
    D.sweep(T + 602_000);
    D.sweep(T + 602_000 + D.UNCONFIRMED_MS - 1000);
    expect(D.pendingOf(H, S)[0]!.state).toBe('queued');
    D.sweep(T + 602_000 + D.UNCONFIRMED_MS);
    expect(D.pendingOf(H, S)[0]!.state).toBe('unconfirmed');
  });
});
