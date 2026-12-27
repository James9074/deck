import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, LivePrompt, LiveState, MediaRef, ModelRef, SessionSummary } from '../../shared/types.ts';
import { claudeNumber, ownNumbers, ownWords, pieces, renamed, sentPictures } from '../../client/src/chat/numbers.ts';
import { fromName, senderOf } from '../../client/src/chat/message.tsx';
import { ChoiceFacts, Choices } from '../../client/src/composer/Choices.tsx';
import { choose, clearBad, modelChoices, modelShown, modeName, modeOf, reported, tookOf, useChoosing, whyNot, type Standing } from '../../client/src/composer/choose.ts';
import { bodyOf } from '../../client/src/inspector/Message.tsx';
import { offeredIn, promptFor } from '../../client/src/chat/Prompt.tsx';
import { offered, parseKept, withPicked } from '../../client/src/dialogs/spawn.ts';
import { LocalAct } from '../../client/src/local/LocalPart.tsx';
import { localSays } from '../../client/src/local/local.ts';
import { modesOf } from '../../client/src/composer/choose.ts';
import { cantCompact, compact, contextTone, follow, sizeOf, useCompacting, windowOf, type Compacting } from '../../client/src/usage/context.ts';
import { ContextRing } from '../../client/src/usage/ContextRing.tsx';

const opus: ModelRef = { id: 'claude-opus-5-5', label: 'Opus 5.5' }, fakemodel: ModelRef = { id: 'claude-fakemodel-1', label: 'fakemodel' };
const session = (o: Partial<SessionSummary> = {}): SessionSummary => ({
  sid: 's1', host: 'desktop', kind: 'background', name: 'synth-4', cwd: '/w', cwdDisplay: '~/w', state: 'idle', line: '', startedAt: 0, updatedAt: 5, model: opus, models: [opus],
  agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, pid: 7, permissionMode: 'auto', effort: 'high', contextTokens: 82_000, contextPct: 41, ...o,
});
const live = (footer?: string): LiveState => ({ sid: 's1', attach: 'ready', viewers: 1, ...(footer ? { footer } : {}) });
const standing = (o: Partial<Standing> = {}): Standing => ({ kind: 'live', ended: false, online: true, hostName: 'desktop', waiting: false, busy: false, ...o });
const answers = (...a: (Response | Error)[]) => { const f = vi.fn(async (..._: unknown[]) => { const r = a.shift(); if (r instanceof Error) throw r; return r!; }); vi.stubGlobal('fetch', f); return f; };
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status });
afterEach(() => { vi.unstubAllGlobals(); useChoosing.setState({ by: {} }); useCompacting.setState({ by: {} }); });

describe('mode, effort and model', () => {
  it('the mode: the screen first, then the record', () => {
    expect([undefined, '⏸ manual mode on', '⏵⏵ accept edits on', '⏸ plan mode on', '⏵⏵ auto mode on (shift+tab to cycle)', 'bypass permissions on'].map(f => modeOf({ permissionMode: 'plan' }, f ? { footer: f } : null))).toEqual(['plan', 'manual', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);
    expect(['default', undefined, 'dontAsk'].map(m => modeOf({ permissionMode: m }, null))).toEqual(['manual', '', 'dontAsk']);
    expect(['manual', 'acceptEdits', 'bypassPermissions', 'someNewMode'].map(modeName)).toEqual(['Manual', 'Accept edits', 'Bypass', 'Some New Mode']);
  });
  it('lists what the server knows, and the families it does not name', () => {
    expect(modelChoices(undefined).map(c => c.v)).toEqual(['default', 'opus', 'fable', 'sonnet', 'haiku']);
    const c = modelChoices({ models: [fakemodel, opus, opus, { id: 'x', label: 'a\u0000b' }, { id: 'claude-haiku-5-5', label: 'Haiku 5.5' }] });
    expect(c.map(x => x.label)).toEqual(['Default', 'fakemodel', 'Opus 5.5', 'Haiku 5.5', 'Fable', 'Sonnet']);
  });
  it('says why something cannot be changed', () => {
    expect([whyNot(standing()), whyNot(standing({ busy: true }))]).toEqual(['', '']); // also while it works
    expect(whyNot(standing({ kind: 'dark' }))).toBe('It is not running. A message wakes it first');
    expect(whyNot(standing({ kind: 'readonly' }))).toBe('It runs in a terminal. Change it there');
    expect(whyNot(standing({ waiting: true, busy: true }))).toContain('waiting for an answer');
    expect(whyNot(standing({ online: false }))).toBe('desktop is offline');
  });
  it('asks the server for this one session, and shows what came of it until the session says so itself', async () => {
    const f = answers(json({ ok: true, now: 'Haiku 5.5' })), s = session(), done = choose(s, live(), 'model', { v: 'Haiku 5.5', label: 'Haiku 5.5' });
    expect(useChoosing.getState().by['desktop/s1']).toMatchObject({ busy: { what: 'model', label: 'Haiku 5.5' } });
    expect(await choose(s, live(), 'mode', { v: 'plan', label: 'Plan' })).toBe(false); // one at a time
    expect(await done).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    expect([f.mock.calls[0]![0], JSON.parse((f.mock.calls[0]![1] as RequestInit).body as string)]).toEqual(['/api/h/desktop/sessions/s1/choose', { model: 'Haiku 5.5' }]);
    const m = useChoosing.getState().by['desktop/s1']!, took = (x: SessionSummary) => tookOf(m, 'model', reported(x, null).model);
    expect([took(s), took(session({ contextTokens: 90_000 })), took(session({ model: fakemodel }))]).toEqual(['Haiku 5.5', undefined, undefined]); // a new answer says who gave it
    expect(modelShown(s, 'Haiku 5.5', { models: [{ id: 'claude-haiku-5-5', label: 'Haiku 5.5' }] })?.id).toBe('claude-haiku-5-5');
    expect([modelShown(s, undefined, undefined), modelShown(s, 'Default', undefined)?.label]).toEqual([opus, 'Default']);
  });
  it('asks again for sure when Claude would have to read everything again', async () => {
    const f = answers(json({ error: 'ask', message: 'Claude reads the whole conversation again.' }, 409), json({ ok: true, now: 'Haiku 5.5' })), c = { v: 'Haiku 5.5', label: 'Haiku 5.5' };
    expect(await choose(session(), live(), 'model', c)).toBe(false);
    expect(useChoosing.getState().by['desktop/s1']!.bad).toEqual({ what: 'model', text: 'Claude reads the whole conversation again', ask: c });
    expect(await choose(session(), live(), 'model', c, true)).toBe(true);
    expect(f.mock.calls.map(x => JSON.parse((x[1] as RequestInit).body as string) as unknown)).toEqual([{ model: 'Haiku 5.5' }, { model: 'Haiku 5.5', sure: true }]);
    expect(useChoosing.getState().by['desktop/s1']!.bad).toBeUndefined();
  });
  it('holds a mode or an effort only until the session can say it', async () => {
    answers(json({ ok: true, now: 'acceptEdits' }));
    await choose(session(), live('auto mode on'), 'mode', { v: 'acceptEdits', label: 'Accept edits' });
    const m = useChoosing.getState().by['desktop/s1']!;
    expect([tookOf(m, 'mode', 'auto'), tookOf(m, 'mode', 'acceptEdits'), tookOf(m, 'mode', 'auto', Date.now() + 60_000)]).toEqual(['Accept edits', undefined, undefined]);
  });
  it('keeps a refusal in plain words', async () => {
    for (const [r, says] of [
      [json({ error: 'not-chosen', message: 'Claude is working. Change this when it is done.' }, 409), 'Claude is working. Change this when it is done'], [json({ error: 'not-found', message: 'Not found' }, 404), 'This server’s deck can’t change that yet. It needs an update'],
      [json({ error: 'no-session', message: 'There is no such session here.' }, 404), 'There is no such session here'], [new Error('x'), 'Can’t reach the deck'], [json({ ok: true }), 'This server’s deck can’t change that yet. It needs an update'],
    ] as const) {
      answers(r);
      expect(await choose(session(), null, 'effort', { v: 'max', label: 'max' })).toBe(false);
      expect(useChoosing.getState().by['desktop/s1']!.bad).toEqual({ what: 'effort', text: says });
      clearBad('desktop/s1');
      expect(useChoosing.getState().by['desktop/s1']!.bad).toBeUndefined();
    }
  });
  it('is three buttons and one for all; a terminal session shows the same and offers nothing', () => {
    const html = renderToStaticMarkup(<Choices session={session({ model: fakemodel })} live={live('auto mode on')} standing={standing()} hidden={false} />);
    expect(html.match(/<button/g)).toHaveLength(4);
    expect(html).toContain('aria-label="Mode, effort and model: Auto, high, fakemodel"');
    expect(html).toContain('Effort: high. How long it thinks before it answers. Click to change it for this session');
    const facts = renderToStaticMarkup(<ChoiceFacts session={session({ kind: 'interactive', model: fakemodel })} />);
    expect(facts).not.toContain('<button');
    expect(facts.replace(/<[^>]+>/g, '|')).toBe('||Auto||high effort||fakemodel||');
  });
});

describe('the context', () => {
  beforeEach(() => { vi.useRealTimers(); });
  it('is amber from 70 and red from 85', () => { expect([0, 69, 70, 84, 85, 100].map(contextTone)).toEqual(['', '', 'warn', 'warn', 'full', 'full']); });
  it('knows its size from the count', () => {
    expect([windowOf(82_400, 41), windowOf(310_000, 31), windowOf(90_000, 20), windowOf(0, 0), windowOf(1_200_000, 100), windowOf(199_900, 100)]).toEqual([{ size: 200_000, about: false }, { size: 1_000_000, about: false }, { size: 450_000, about: true }, undefined, undefined, { size: 200_000, about: false }]);
    expect([sizeOf({ contextTokens: 1500, contextSize: 32_768 }, 5), sizeOf({ contextTokens: 82_400 }, 41), sizeOf({}, 41)]).toEqual([{ size: 32_768, about: false }, { size: 200_000, about: false }, undefined]);
  });
  it('is not compacted from here when it runs in a terminal or has ended', () => {
    const o = { online: true, waiting: false, hostName: 'desktop' };
    expect([cantCompact(session({ kind: 'interactive' }), o), cantCompact(session({ kind: 'ended' }), o), cantCompact(session(), o), cantCompact(session({ pid: undefined }), o)]).toEqual([undefined, undefined, '', '']);
    expect([cantCompact(session(), { ...o, waiting: true }), cantCompact(session(), { ...o, online: false })]).toEqual([expect.stringContaining('Answer it first'), 'desktop is offline']);
  });
  it('follows one that waits, runs and is done', () => {
    let c: Compacting = { phase: 'waiting', from: 86, tokens: 172_000, at: 0 };
    const at = (t: number, o: Partial<SessionSummary>): string => { c = follow(c, session({ contextTokens: 172_000, contextPct: 86, ...o }), t); return c.phase; };
    expect([at(500, { state: 'working', queued: 0 }), at(1000, { state: 'working', queued: 1 }), at(90_000, { state: 'working', queued: 1 }), at(91_000, { state: 'working', queued: 0 }), at(95_000, { state: 'working' }), at(99_000, { state: 'idle', contextTokens: 19_000, contextPct: 10 }), at(200_000, {})]).toEqual(['waiting', 'waiting', 'waiting', 'running', 'running', 'done', 'done']);
    c = { phase: 'running', tokens: 172_000, at: 0 };
    expect([at(5000, {}), at(29_000, {}), at(31_000, {})]).toEqual(['running', 'running', 'failed']);
    expect(c.error).toContain('Look in the chat');
  });
  it('types the command with what to keep, on one line', async () => {
    const f = answers(json({ ok: true, queued: true, numbers: {} }));
    await compact(session({ state: 'working' }), ' the plan\nand  the numbers ');
    expect(JSON.parse((f.mock.calls[0]![1] as RequestInit).body as string).segments).toEqual([{ t: 'text', text: '/compact the plan and the numbers' }]);
    expect(useCompacting.getState().by['desktop/s1']).toMatchObject({ phase: 'waiting', from: 41 });
    useCompacting.setState({ by: {} });
    answers(json({ ok: false, error: 'blocked', message: 'x' }));
    await compact(session(), '');
    expect(useCompacting.getState().by['desktop/s1']).toMatchObject({ phase: 'failed', error: 'Claude is waiting for an answer. Nothing was sent' });
  });
  it('is in the header whenever it is known', () => {
    expect(renderToStaticMarkup(<ContextRing session={session({ contextPct: 3 })} onTokens={() => {}} />)).toContain('3%');
    expect(renderToStaticMarkup(<ContextRing session={session({ contextPct: undefined })} onTokens={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<ContextRing session={session()} onTokens={() => {}} />)).toContain('Context 41% full: 82k of 200k tokens. Click to compact it or see more');
    expect(renderToStaticMarkup(<ContextRing session={session({ kind: 'interactive' })} onTokens={() => {}} />)).toContain('Click to see more');
  });
});

describe('numbers of pictures', () => {
  const pic = (name: string, how: MediaRef['how'] = 'pasted'): MediaRef => ({ id: name, origin: 'block', name, mime: 'image/png', ts: 0, source: { sid: 's' }, how });
  it('count from 1 in a message, and leave earlier ones alone', () => {
    const media = [pic('Image 12'), pic('road.png', 'sent'), pic('Image 13')];
    expect([...ownNumbers('[Image #13] like [Image #12] and [Image #3]', media)]).toEqual([[12, 1], [13, 2]]);
    expect(ownWords('[Image #13] like [Image #12] and [Image #3]', media)).toBe('[Image #2] like [Image #1] and [Image #3]');
    expect(ownWords('[Image #7] then [Image #9], [Image #7]')).toBe('[Image #1] then [Image #2], [Image #1]'); // on its way: all its own
    expect(ownWords('see [Image #5]', [])).toBe('see [Image #5]');
    expect(ownWords('see [Image #5]', [pic('road-ref.png')])).toBe('see [Image #1]'); // recorded without its number
    expect(renamed(media, ownNumbers('', media)).map(m => m.name)).toEqual(['Image 1', 'road.png', 'Image 2']);
    expect([claudeNumber(pic('Image 12')), claudeNumber(pic('Image 12', 'read')), claudeNumber(pic('Image 12.png'))]).toEqual([12, undefined, undefined]);
  });
  it('finds a picture by the number Claude uses', () => {
    const items: Item[] = [{ k: 'user', id: 'a', ts: 1, text: '[Image #3]', media: [pic('Image 3')] }, { k: 'say', id: 'b', ts: 2, md: 'x' }, { k: 'user', id: 'c', ts: 3, text: '[Image #12] [Image #13]', media: [pic('Image 12'), pic('Image 13')] }], by = sentPictures(items);
    expect([...by].map(([n, s]) => [n, s.own, s.at, s.ts])).toEqual([[3, 1, 0, 1], [12, 1, 0, 3], [13, 2, 1, 3]]);
    expect(sentPictures(items)).toBe(by);
  });
  it('takes the words apart', () => {
    expect(pieces('Both Image #12 and [Image #13], not image #4, MyImage #5 or Image #6x.')).toEqual([{ text: 'Both ' }, { text: 'Image #12', n: 12 }, { text: ' and ' }, { text: '[Image #13]', n: 13 }, { text: ', not image #4, MyImage #5 or Image #6x.' }]);
    expect(pieces('nothing')).toEqual([{ text: 'nothing' }]);
  });
});

describe('a message from another session', () => {
  const at = (o: Partial<SessionSummary>): SessionSummary => session({ model: undefined, ...o });
  const all = [at({ sid: 'me', name: 'settings', pid: 1 }), at({ sid: 'a', name: 'settings', pid: 2, updatedAt: 3 }), at({ sid: 'b', name: 'settings', pid: 3, updatedAt: 9 }), at({ sid: 'c', name: 'renamed', pid: 4 }), at({ sid: 'd', name: 'young', pid: 5, startedAt: 500 })];
  const from = (f: Extract<Item, { k: 'event' }>['from']) => senderOf(all, { from: f, ts: 100 }, 'me')?.sid;
  it('finds who sent it', () => {
    expect([from({ name: 'settings', pid: 2 }), from({ name: 'settings' }), from({ name: 'settings', pid: 99 }), from({ name: 'was called that', pid: 4 }), from({ name: 'x', pid: 5 }), from({ name: 'gone' }), from({ name: '', agentId: 'ag' }), from(undefined)]).toEqual(['a', 'b', 'b', 'c', undefined, undefined, undefined, undefined]);
    expect([fromName({ name: 'settings' }), fromName({ name: '', agentId: 'x' }, 'Look around'), fromName({ name: '', agentId: 'x' }), fromName({ name: '' }), fromName(undefined)]).toEqual(['settings', 'Look around', 'an agent', 'another session', 'another session']);
  });
  it('takes the form off the words', () => {
    expect(bodyOf('<cross-session-message from="uds:/x" from-name="a">\nHi\n\nthere\n</cross-session-message>\n\nReply with SendMessage.')).toBe('Hi\n\nthere');
    expect(bodyOf('Another Claude session sent a message:\n<agent-message from="a1">\nHi\n</agent-message>')).toBe('Hi');
    expect(bodyOf('plain <b>words</b>')).toBe('plain <b>words</b>');
  });
});

describe('a session on a model of its machine', () => {
  const o = (digit: string, label: string) => ({ digit, label, current: false }), p = { sig: 's', kind: 'permission', title: 't', body: 'ls', notes: [], options: [o('1', 'Yes'), o('2', 'Yes, and don’t ask again for ls'), o('3', 'Yes, and switch to auto mode · auto mode handles these prompts for you'), o('4', 'No')] } as unknown as LivePrompt;
  it('is not offered what would end the asking, and keeps the other numbers', () => {
    expect(offeredIn({ local: true }, p).options.map(x => x.digit)).toEqual(['1', '2', '4']); expect(offeredIn({}, p)).toBe(p);
    expect(promptFor({ state: 'needs', kind: 'background', local: true }, { attach: 'ready', prompt: p } as unknown as LiveState)!.options).toHaveLength(3);
    expect([modesOf({ local: true }).map(m => m.v), modesOf({}).map(m => m.v)]).toEqual([['manual', 'acceptEdits', 'plan', 'bypassPermissions'], ['manual', 'acceptEdits', 'plan', 'auto']]);
  });
  it('shows its mode and its model, and nothing of Claude’s', () => {
    const html = renderToStaticMarkup(<Choices session={session({ local: true, model: { id: 'local', label: 'Local' }, effort: 'high', ultracode: true, permissionMode: 'default' })} live={null} standing={standing()} hidden={false} />);
    expect(renderToStaticMarkup(<Choices session={session({ local: true, model: { id: 'local', label: 'Local' }, permissionMode: 'bypassPermissions' })} live={null} standing={standing()} hidden={false} />)).toMatch(/class="ch-b rip"[^>]*>.*Bypass</); expect(html).not.toMatch(/rip/);
    expect([/Manual/.test(html), />Local</.test(html), /effort/i.test(html), /ultracode/i.test(html)]).toEqual([true, true, false, false]);
    expect(renderToStaticMarkup(<ChoiceFacts session={session({ local: true, kind: 'ended', model: { id: 'local', label: 'Local' }, effort: 'high', ultracode: true, permissionMode: 'default' })} />)).not.toMatch(/effort|ultracode/i);
  });
  it('is picked for a server, and forgotten where it is not set up any more', () => {
    const kept = parseKept(JSON.stringify({ v: 3, byHost: { a: { local: true, cwd: '/x' }, b: { local: 'yes' } } })); expect([kept.byHost.a, kept.byHost.b]).toEqual([{ local: true, cwd: '/x' }, {}]);
    const all = { models: [], efforts: [], permissionModes: [] }; expect([offered({ local: true }, { ...all, local: { id: 'local' } }), offered({ local: true }, all)]).toEqual([{ local: true }, {}]);
    expect(withPicked({ local: true, cwd: '/x', effort: 'high' }, { model: '', effort: '', mode: '', worktree: false })).toEqual({ model: '', effort: 'high', mode: '', worktree: false });
  });
  it('says one short reason', () => {
    const says = (s: object) => localSays({ status: { label: 'Local', at: 0, models: [], chosen: 'qwen', chosenLabel: 'Qwen', ...s } as never }, 'Gaming PC');
    expect(['ready', 'unloaded', 'loading', 'job', 'no-server', 'no-relay', 'late', 'something-new'].map(state => says({ state }).ok)).toEqual([true, true, true, false, false, false, false, false]);
    expect([says({ state: 'ready' }).text, says({ state: 'job', job: 'train-7' }).text, says({ state: 'no-relay' }).text, localSays({ none: true }, 'Mac').ok, localSays(undefined, 'Mac').ok, localSays({ error: 'x' }, 'Mac').ok]).toEqual(['Qwen is ready', 'A GPU job has the graphics card (train-7). The model can’t be loaded until it ends', 'The relay to the model isn’t running on Gaming PC', false, true, true]);
  });
  it('has one action for what is wrong, and none while all is well', () => {
    const at = (state: string, o: object = {}, more: object = {}) => ({ status: { label: 'Local', at: 0, models: [], state, ...o } as never, ...more }), act = (k: ReturnType<typeof at>) => renderToStaticMarkup(<LocalAct host="h" k={k} />).replace(/<[^>]*>/g, '');
    expect([act(at('ready')), act(at('loading')), act(at('unloaded')), act(at('no-server')), act(at('late')), act(at('job')), act(at('no-relay')), act(at('no-relay', { canStart: true })), act(at('no-relay', { canStart: true, says: 'Something else' })), act(at('no-relay', { canStart: true }, { doing: 'start' })), renderToStaticMarkup(<LocalAct host="h" k={undefined} />)])
      .toEqual(['', '', '', 'Look again', 'Look again', 'Look again', 'Look again', 'Start the relay', 'Look again', 'Starting', '']);
    expect(localSays(at('loading', { to: 'GLM', inFlight: 1 }), 'E').text).toBe('GLM is loading, after the reply that is being written');
  });
});
