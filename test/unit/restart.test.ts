import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '../../shared/types.ts';
import { rowItems } from '../../client/src/app/Sidebar.tsx';
import { askRestart, restart, restartNote, updateFor } from '../../client/src/dialogs/restart.ts';
import { useDeck } from '../../client/src/lib/store.ts';
import * as Menu from '../../client/src/ui/Menu.tsx';

const session = (o: Partial<SessionSummary> = {}): SessionSummary => ({
  sid: 's1', shortId: 'b0a7c0de', host: 'desktop', kind: 'background', name: 'tide-table', cwd: '/w', cwdDisplay: '~/w', state: 'idle', line: '', startedAt: 0, updatedAt: 5,
  agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, pid: 7, version: '2.1.99', ...o,
});
const host = (cliVersion?: string, sessions: SessionSummary[] = []) => ({ id: 'desktop', name: 'desktop', self: true, link: { state: 'open' }, info: { status: 'online', ...(cliVersion ? { cliVersion } : {}) }, sessions, shells: [], loaded: true }) as any;
const notices = () => useDeck.getState().notices.map(n => [n.tone, n.text]);

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('innerWidth', 1000); vi.stubGlobal('innerHeight', 800); vi.stubGlobal('document', { activeElement: null }); vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} })); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); useDeck.setState({ hosts: [], notices: [] }); });

describe('a session that runs an older Claude Code', () => {
  it('is told from one that does not', () => {
    const to = (s: Partial<SessionSummary>, cli?: string) => updateFor(session(s), host(cli));
    expect([to({}, '2.1.100'), to({}, '2.2.0'), to({ version: '2.1.333' }, '2.1.337')]).toEqual(['2.1.100', '2.2.0', '2.1.337']);
    expect([to({}, '2.1.99'), to({ version: '2.1.100' }, '2.1.99')]).toEqual([undefined, undefined]); // what is installed is read every few minutes only
    expect([to({}), to({ version: undefined }, '2.1.100')]).toEqual([undefined, undefined]); // an older deck there
    expect([to({ kind: 'interactive' }, '2.1.100'), to({ attachable: false, pid: undefined }, '2.1.100')]).toEqual([undefined, undefined]);
    expect([updateFor(undefined, host('2.1.100')), updateFor(session(), undefined)]).toEqual([undefined, undefined]);
    expect(updateFor(session(), { ...host('2.1.100'), link: { state: 'closed' } })).toBeUndefined();
  });

  it('has it in its menus, and only then', () => {
    const labels = (cli: string, leaf?: string) => { useDeck.setState({ hosts: [host(cli)] }); return rowItems(session(), leaf).map(i => i.label); };
    const row = labels('2.1.100');
    expect(row.indexOf('Restart to update Claude')).toBe(row.indexOf('Stop session') - 1);
    expect(labels('2.1.100', 'p1').filter(l => l === 'Restart to update Claude')).toHaveLength(1);
    expect(labels('2.1.100', 'p1')[0]).toBe('Restart to update Claude');
    for (const leaf of [undefined, 'p1']) expect(labels('2.1.99', leaf)).not.toContain('Restart to update Claude');
  });

  it('says what a restart costs', () => {
    expect(restartNote(session(), '2.1.100')).toBe('Restart tide-table with Claude Code 2.1.100? Its conversation is kept.');
    for (const state of ['idle', 'working', 'needs'] as const) {
      expect(restartNote(session({ state, queued: 2 }), '2.1.100'), state).toMatch(/ 2 queued messages are lost\.$/);
      expect(restartNote(session({ state, queued: 1 }), '2.1.100'), state).toMatch(/ The queued message is lost\.$/);
    }
    expect(restartNote(session({ state: 'working' }), '2.1.100')).toContain('is working');
    expect(restartNote(session({ agents: { running: 1, failed: 0, total: 1 } }), '2.1.100')).toContain('is working');
    expect(restartNote(session({ state: 'needs' }), '2.1.100')).toContain('waiting for your answer');
  });

  it('is asked about again when a restart has come to cost something else', async () => {
    const f = vi.fn(async (..._: unknown[]) => new Response('{"ok":true}')), open = vi.spyOn(Menu, 'openMenu'), items = () => open.mock.lastCall![2];
    vi.stubGlobal('fetch', f);
    useDeck.setState({ hosts: [host('2.1.100', [session()])] });
    askRestart(session(), '2.1.100');
    expect(items().map(i => i.label)).toEqual(['Restart tide-table with Claude Code 2.1.100? Its conversation is kept.', 'Restart', 'Cancel']);
    const stale = items();
    useDeck.setState({ hosts: [host('2.1.100', [session({ state: 'working' })])] });
    stale[1]!.run!();
    expect(f).not.toHaveBeenCalled();
    expect(items().map(i => i.label)).toEqual([expect.stringContaining('tide-table is working'), 'Restart anyway', 'Cancel']);
    items()[1]!.run!();
    await vi.waitFor(() => expect(notices()).toEqual([['good', 'Restarted tide-table']]));
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('opens no terminal by itself where Claude has a question, and says why', async () => {
    const message = 'Workspace not trusted. The home directory is trusted one session at a time', f = vi.fn(async (..._: unknown[]) => new Response(JSON.stringify({ ok: false, error: 'untrusted', message, folder: '/home/x' })));
    vi.stubGlobal('fetch', f);
    useDeck.setState({ hosts: [host('2.1.100', [session()])] });
    await restart(session());
    const n = useDeck.getState().notices;
    expect(n).toMatchObject([{ tone: 'bad', sticky: true, text: `tide-table was not restarted. ${message}`, action: { label: 'Terminal' } }]);
    expect(f.mock.calls.map(c => c[0])).toEqual(['/api/h/desktop/sessions/s1/respawn']); // nothing else was asked for
    vi.advanceTimersByTime(60_000);
    expect(useDeck.getState().notices).toHaveLength(1); // long enough to be read
  });

  it('is restarted once, and says how that went', async () => {
    const replies = [{ ok: true }, { ok: false, message: 'no such job' }], f = vi.fn(async (..._: unknown[]) => new Response(JSON.stringify(replies.shift())));
    vi.stubGlobal('fetch', f);
    useDeck.setState({ hosts: [host('2.1.100', [session()])] });
    const done = restart(session());
    expect(notices()).toEqual([['info', 'Restarting tide-table']]);
    await restart(session()); // pressed twice
    await done;
    expect(f).toHaveBeenCalledTimes(1);
    expect([f.mock.calls[0]![0], JSON.parse((f.mock.calls[0]![1] as RequestInit).body as string)]).toEqual(['/api/h/desktop/sessions/s1/respawn', { trust: true }]);
    expect(notices()).toEqual([['good', 'Restarted tide-table']]);
    await restart(session());
    expect(notices()).toEqual([['bad', 'tide-table was not restarted. no such job']]);
    for (const answer of [async () => { throw new TypeError('network'); }, async () => new Response('{"message":"desktop stopped answering"}', { status: 502 })]) {
      vi.stubGlobal('fetch', answer);
      await restart(session());
      expect(notices()).toEqual([['bad', 'Lost touch while restarting tide-table. It may have been restarted all the same']]);
    }
  });
});
