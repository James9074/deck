import { describe, expect, it } from 'vitest';
import type { SessionSummary } from '../../shared/types.ts';
import { cleanMessage, usableId } from '../../client/src/lib/clean.ts';

type Any = any;
const JUNK: unknown[] = [null, undefined, 7, '', 'x', true, [], {}, [null], [[]], [{}], [7, 'x'], { length: 3 }, { filter: 1 }];
const build = { sha: 'a', builtAt: 1, client: 'c', protocol: 1 };
const session: SessionSummary = {
  sid: 's1', shortId: '12345678', host: 'mac', kind: 'background', name: 'wave', cwd: '/w', cwdDisplay: '~/w', branch: 'main', state: 'needs', line: 'asks', needs: { kind: 'permission', summary: 'Bash', questions: [{ question: 'Really?', options: [{ label: 'Yes' }] }] },
  model: { id: 'm', label: 'M' }, models: [{ id: 'm', label: 'M' }], effort: 'high', permissionMode: 'auto', startedAt: 1, updatedAt: 2, contextPct: 3, contextTokens: 4,
  agents: { running: 1, failed: 0, total: 1 }, workflows: { running: 0, total: 0 }, made: { images: 1, files: 2 }, queued: 0, attachable: true, archivedAt: 9, pid: 8,
};
/** What the sidebar, the panes and the rest do with a session without asking. */
const use = (x: SessionSummary): unknown => [x.name.trim(), x.cwdDisplay.split('/'), x.line.length, x.agents.running + x.workflows.running + x.made.images, x.updatedAt - x.startedAt, x.needs?.summary.length, x.needs?.questions?.map(q => q.options.map(o => o.label.length)), x.model?.label.length, x.models?.map(m => m.id.length)];

describe('what a server says', () => {
  it('passes what is right through as it is', () => {
    expect(cleanMessage({ t: 'sessions', sessions: [session] }, 'mac')).toEqual({ t: 'sessions', sessions: [session] });
    const shell = { id: 'abc', host: 'mac', cwd: '/', title: 'zsh', startedAt: 1, alive: false, exitCode: 0, cols: 80, rows: 24 };
    expect(cleanMessage({ t: 'shells', shells: [shell] }, 'mac')).toEqual({ t: 'shells', shells: [shell] });
    const info = { id: 'mac', name: 'Mac', named: true, status: 'online', cores: 8, load: [1, 2, 3], cpuPct: 4, mem: { used: 1, total: 2 }, disk: { used: 1, total: 2, mount: '/' }, history: [{ t: 1, cpu: 2, mem: 3 }], sessions: [{ sid: 's', name: 'n', cpu: 1, mem: 2 }] };
    expect(cleanMessage({ t: 'host', info }, 'mac')).toEqual({ t: 'host', info });
    const state = { current: build, auto: true, status: 'idle', available: { sha: 'b', subject: 's', at: 1, commits: 2 }, rolledBack: { sha: 'c', reason: 'r', at: 3 } };
    expect(cleanMessage({ t: 'update', state }, 'mac')).toEqual({ t: 'update', state });
    expect(cleanMessage({ t: 'hello', host: 'mac', name: 'Mac', build, now: 5 }, 'mac')).toEqual({ t: 'hello', host: 'mac', name: 'Mac', build, now: 5 });
    const page = { source: { sid: 's' }, items: [{ id: 'i', k: 'user', text: 'x', more: [1] }], hasEarlier: true, earlierCursor: 'c', rev: 4 };
    expect(cleanMessage({ t: 'transcript', id: 's1', page }, 'mac')).toEqual({ t: 'transcript', id: 's1', page });
    const live = { sid: 's', attach: 'ready', box: { mode: 'shell', draft: 'ls' }, prompt: { sig: 'x', kind: 'permission', title: 't', body: 'b', notes: ['n'], options: [{ digit: '1', label: 'Yes', current: true }], needsTerminal: false }, busy: true, viewers: 1 };
    expect(cleanMessage({ t: 'live', id: 's1', live }, 'mac')).toEqual({ t: 'live', id: 's1', live });
  });

  it('a session is the connection\'s own, whatever it calls itself', () => {
    const m = cleanMessage({ t: 'sessions', sessions: [{ ...session, host: 'mac' }] }, 'workspace') as Any;
    expect(m.sessions[0].host).toBe('workspace');
    expect((cleanMessage({ t: 'shells', shells: [{ id: 'a', host: 'mac' }] }, 'workspace') as Any).shells[0].host).toBe('workspace');
    expect((cleanMessage({ t: 'host', info: { id: 'mac', name: 'x' } }, 'workspace') as Any).info.id).toBe('workspace');
  });

  it('nothing that comes from one breaks what draws it: every field, every kind of junk', () => {
    for (const junk of JUNK) {
      for (const t of ['sessions', 'shells', 'host', 'update', 'hello', 'transcript', 'delta', 'agents', 'made', 'live', 'error', 'pong', 'other', junk]) {
        const m = cleanMessage({ t, id: 's1', sessions: junk, shells: junk, info: junk, state: junk, page: junk, delta: junk, feed: junk, live: junk, build: junk }, 'h') as Any;
        if (m?.t === 'sessions') m.sessions.forEach(use);
        if (m?.t === 'transcript') m.page.items.map((i: Any) => i.id.length + i.k.length);
        if (m?.t === 'delta') m.delta.upsert.map((i: Any) => i.id.length);
        if (m?.t === 'agents') m.feed.agents.length + m.feed.workflows.length;
        if (m?.t === 'made') m.feed.media.length + m.feed.files.length;
        if (m?.t === 'live') m.live.prompt?.options.length;
      }
      expect(() => cleanMessage(junk, 'h')).not.toThrow();
      for (const k of Object.keys(session)) {
        const m = cleanMessage({ t: 'sessions', sessions: [{ ...session, [k]: junk }] }, 'h') as Any;
        m.sessions.forEach(use);
      }
      const l = cleanMessage({ t: 'live', id: 'x', live: { sid: 's', attach: junk, box: junk, prompt: { sig: 'x', options: junk, notes: junk, title: junk, body: junk }, footer: junk } }, 'h') as Any;
      expect([l.live.prompt.title.length >= 0, l.live.prompt.options.map((o: Any) => o.label.length).length >= 0, Array.isArray(l.live.prompt.notes)]).toEqual([true, true, true]);
      const h = cleanMessage({ t: 'host', info: { mem: junk, disk: junk, history: junk, sessions: junk, load: junk, name: junk, os: junk } }, 'h') as Any;
      expect([h.info.name.length > 0, (h.info.os ?? '').split(' ').length > 0, (h.info.history ?? []).every((x: Any) => x.cpu >= 0)]).toEqual([true, true, true]);
    }
  });

  it('leaves out rows that cannot be told apart from others, or have no name of their own', () => {
    const m = cleanMessage({ t: 'sessions', sessions: [session, { ...session, name: 'twin' }, { ...session, sid: '' }, { ...session, sid: 'constructor' }, { ...session, sid: 's2', name: ' a‮\n b ' }] }, 'h') as Any;
    expect(m.sessions.map((x: Any) => [x.sid, x.name])).toEqual([['s1', 'wave'], ['s2', 'a b']]);
    expect(['mac', 'constructor', '__proto__', 'toString', '', 7].map(usableId)).toEqual([true, false, false, false, false, false]);
  });
});
