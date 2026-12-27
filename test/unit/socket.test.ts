import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostSocket, termUrl } from '../../client/src/lib/socket.ts';

class FakeWs {
  static all: FakeWs[] = [];
  readyState = 0; sent: any[] = []; onopen?: () => void; onmessage?: (e: any) => void; onclose?: (e: any) => void; onerror?: () => void;
  constructor() { FakeWs.all.push(this); }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  open() { this.readyState = 1; this.onopen?.(); }
  msg(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
}
const last = () => FakeWs.all[FakeWs.all.length - 1]!;
const make = () => { const s = new HostSocket('h', 'ws://x/ws/h/h', { make: () => new FakeWs() as any }); s.start(); return s; };

beforeEach(() => { vi.useFakeTimers(); FakeWs.all = []; vi.spyOn(Math, 'random').mockReturnValue(0.5); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('subscriptions', () => {
  it('shares one server subscription and gives late joiners the latest state', () => {
    const s = make(); last().open();
    const a = vi.fn(), b = vi.fn();
    s.subscribe({ c: 'sessions' }, a);
    last().msg({ t: 'sessions', sessions: [] });
    s.subscribe({ c: 'sessions' }, b);
    expect(last().sent.filter(m => m.t === 'sub')).toHaveLength(1);
    expect(b).toHaveBeenCalledTimes(1);
  });
  it('replays transcript deltas after the page for a late joiner', () => {
    const s = make(); last().open();
    s.subscribe({ c: 'transcript', sid: 'x' }, () => {});
    const id = last().sent.find(m => m.t === 'sub').id;
    last().msg({ t: 'transcript', id, page: { items: [] } }); last().msg({ t: 'delta', id, delta: { rev: 2 } });
    const got: string[] = [];
    s.subscribe({ c: 'transcript', sid: 'x' }, m => got.push(m.t));
    expect(got).toEqual(['transcript', 'delta']);
  });
  it('lingers before unsubscribing, so moving a pane does not resubscribe', () => {
    const s = make(); last().open();
    const off = s.subscribe({ c: 'live', sid: 'x' }, () => {}); off();
    s.subscribe({ c: 'live', sid: 'x' }, () => {});
    vi.advanceTimersByTime(3000);
    expect(last().sent.some(m => m.t === 'unsub')).toBe(false);
  });
  it('unsubscribes once nobody listens', () => {
    const s = make(); last().open();
    s.subscribe({ c: 'live', sid: 'x' }, () => {})();
    vi.advanceTimersByTime(3000);
    expect(last().sent.filter(m => m.t === 'unsub')).toHaveLength(1);
  });
});

describe('nobody looks', () => {
  const kinds = (ws: FakeWs, t: string) => ws.sent.filter(m => m.t === t);
  it('only what is kept goes on coming, and all of it again afterwards', () => {
    const s = make(); last().open();
    s.subscribe({ c: 'sessions' }, () => {}); s.subscribe({ c: 'host' }, () => {}); s.subscribe({ c: 'transcript', sid: 'x' }, () => {});
    s.rest(c => c.c === 'sessions'); s.rest(() => false);
    expect(kinds(last(), 'unsub')).toHaveLength(2);
    last().sent.length = 0; vi.advanceTimersByTime(10_000); expect(kinds(last(), 'ping')).toHaveLength(1); // something is still wanted: it is asked whether it is there
    s.wake();
    expect(kinds(last(), 'sub').map(m => m.ch.c).sort()).toEqual(['host', 'transcript']);
  });
  it('with nothing kept the connection is left alone, and asked at once afterwards', () => {
    const s = make(); last().open(); s.subscribe({ c: 'sessions' }, () => {});
    s.rest(() => false); last().sent.length = 0;
    vi.advanceTimersByTime(120_000); expect(last().sent).toEqual([]); expect(s.info.state).toBe('open');
    s.wake(); expect(kinds(last(), 'sub')).toHaveLength(1); expect(kinds(last(), 'ping')).toHaveLength(1);
  });
  it('one that ended meanwhile waits, and then has as long as any other', () => {
    const s = make(); last().open(); s.subscribe({ c: 'sessions' }, () => {});
    s.rest(() => false); last().close(1006); vi.advanceTimersByTime(60_000); expect(FakeWs.all).toHaveLength(1);
    const now = Date.now(); s.wake(); expect(FakeWs.all).toHaveLength(2); expect(s.info.since).toBe(now);
    last().open(); expect(kinds(last(), 'sub')).toHaveLength(1);
  });
  it('what is asked for meanwhile comes afterwards', () => {
    const s = make(); last().open(); s.rest(() => false); s.subscribe({ c: 'shells' }, () => {});
    expect(kinds(last(), 'sub')).toHaveLength(0); s.wake(); expect(kinds(last(), 'sub')).toHaveLength(1);
  });
});

describe('reconnecting', () => {
  it('comes back fast after a planned restart and replays subscriptions', () => {
    const s = make(); last().open();
    s.subscribe({ c: 'sessions' }, () => {});
    last().close(1012);
    expect(s.info).toMatchObject({ state: 'retrying', restarting: true });
    vi.advanceTimersByTime(630);
    expect(FakeWs.all).toHaveLength(2);
    last().open();
    expect(last().sent.filter(m => m.t === 'sub')).toHaveLength(1);
    expect(s.info).toMatchObject({ state: 'open', restarting: false, attempts: 0 });
  });
  it('tries often while a restart may take that long, and not so often that the browser holds it back', () => {
    const s = make(); last().open();
    last().close(1012);
    const tries = (ms: number): number => { const n = FakeWs.all.length; for (let t = 0; t < ms; t += 10) { vi.advanceTimersByTime(10); if (last().readyState === 0) last().close(1006); } return FakeWs.all.length - n; };
    const first = tries(10_000); expect(first).toBeGreaterThan(8); expect(first).toBeLessThan(14);
    const next = tries(18_000); expect(next).toBeGreaterThan(6); // no more than two seconds apart
    expect(s.info.restarting).toBe(true);
    tries(6000); expect(s.info.restarting).toBe(false); expect(tries(60_000)).toBeLessThan(8); // it is away
  });
  it('does not wait long for one that hangs while it restarts', () => {
    const s = make(); last().open(); last().close(1012);
    vi.advanceTimersByTime(630); expect(FakeWs.all).toHaveLength(2);
    vi.advanceTimersByTime(3000 + 630); expect(FakeWs.all).toHaveLength(3);
    last().open(); expect(s.info.state).toBe('open');
    last().close(1006); vi.advanceTimersByTime(5000); expect(FakeWs.all).toHaveLength(4); // otherwise it may be the line that is slow
  });
  it('keeps the time it went down across retries, so the notice threshold is honest', () => {
    const s = make(); last().open();
    vi.advanceTimersByTime(1000);
    last().close(1006); const since = s.info.since;
    vi.advanceTimersByTime(500); last().close(1006); vi.advanceTimersByTime(1500); last().close(1006);
    expect(s.info.since).toBe(since);
  });
  it('backs off when the server is really gone, and nudge retries at once', () => {
    const s = make(); last().open(); last().close(1006);
    for (let i = 0; i < 8; i++) { vi.advanceTimersByTime(20_000); last().close(1006); }
    const n = FakeWs.all.length; vi.advanceTimersByTime(5_000);
    expect(FakeWs.all.length).toBe(n);
    s.nudge(); expect(FakeWs.all.length).toBe(n + 1);
  });
  it('drops a silent connection', () => {
    make(); last().open(); const w = last();
    vi.advanceTimersByTime(70_000);
    expect(w.readyState).toBe(3);
  });
  it('finds out within seconds after a wake that the connection is dead, and does not wait for the browser to say so', () => {
    const s = make(); last().open(); const dead = last(), states: string[] = [];
    dead.close = () => { dead.readyState = 2; }; // the goodbye is never answered
    vi.advanceTimersByTime(5000);
    s.onLink(i => states.push(`${i.state}${i.checking ? '?' : ''}`));
    s.nudge();
    expect(dead.sent.at(-1)).toMatchObject({ t: 'ping' });
    vi.advanceTimersByTime(2900);
    expect(FakeWs.all).toHaveLength(1);
    vi.advanceTimersByTime(200);
    expect(FakeWs.all).toHaveLength(2); // at once, and the old one has nothing to say any more
    dead.msg({ t: 'sessions', sessions: [] }); dead.onclose?.({ code: 1006 });
    last().open();
    expect(states.filter((x, i) => x !== states[i - 1])).toEqual(['open', 'open?', 'retrying', 'open']);
    expect(s.info).toMatchObject({ state: 'open', attempts: 0, checking: false });
  });
  it('what was on its way before a sleep is no answer, and what comes meanwhile gives a slow line its time', () => {
    const s = make(); last().open(); const w = last();
    s.nudge();
    vi.advanceTimersByTime(2000);
    w.msg({ t: 'shells', shells: [] });
    vi.advanceTimersByTime(2500);
    expect(FakeWs.all).toHaveLength(1);
    w.msg({ t: 'pong', at: w.sent.at(-1).at });
    expect(s.info).toMatchObject({ state: 'open', checking: false });
    vi.advanceTimersByTime(5600);
    w.msg({ t: 'pong', at: w.sent.at(-1).at }); // at once, to the usual question
    expect(FakeWs.all).toHaveLength(1);
    s.nudge();
    w.msg({ t: 'shells', shells: [] });
    vi.advanceTimersByTime(3100);
    expect(FakeWs.all).toHaveLength(2);
  });
  it('gives a line with a long round trip as long as it needs', () => {
    const s = make(); last().open(); const w = last();
    vi.advanceTimersByTime(10_000);
    const ping = w.sent.at(-1);
    vi.advanceTimersByTime(2400);
    w.msg({ t: 'pong', at: ping.at });
    s.nudge();
    vi.advanceTimersByTime(7000);
    expect(FakeWs.all).toHaveLength(1);
    vi.advanceTimersByTime(300);
    expect(FakeWs.all).toHaveLength(2);
  });
  it('leaves an attempt that is under way alone, however often it is told to hurry, until it has had its time', () => {
    const s = make(); last().open(); last().close(1006);
    vi.advanceTimersByTime(500);
    expect(FakeWs.all).toHaveLength(2);
    for (let i = 0; i < 5; i++) { vi.advanceTimersByTime(2500); s.nudge(); }
    expect(FakeWs.all).toHaveLength(2);
    vi.advanceTimersByTime(4000);
    expect([FakeWs.all[1]!.readyState, FakeWs.all.length]).toEqual([3, 3]);
  });
  it('finds a silent one within half a minute, with a tab in the background too', () => {
    const s = make(); last().open(); const w = last();
    vi.advanceTimersByTime(30_100);
    expect(w.readyState).toBe(3);
    last().open(); // and now with slow timers: the answer is there before they are
    for (let i = 0; i < 5; i++) { vi.advanceTimersByTime(10_000); const x = last(); x.msg({ t: 'pong', at: x.sent.at(-1).at }); vi.setSystemTime(Date.now() + 60_000); }
    expect(FakeWs.all).toHaveLength(2);
    expect(s.info.state).toBe('open');
  });
  it('does not reconnect after stop', () => {
    const s = make(); last().open(); s.stop(); vi.advanceTimersByTime(60_000);
    expect(FakeWs.all).toHaveLength(1);
  });
});

it('reports the server build on every hello', () => {
  const s = make(); last().open(); const seen: string[] = [];
  s.onHello(b => seen.push(b.sha));
  last().msg({ t: 'hello', host: 'h', name: 'H', build: { sha: 'a' }, now: 1 });
  last().close(1012); vi.advanceTimersByTime(630); last().open();
  last().msg({ t: 'hello', host: 'h', name: 'H', build: { sha: 'b' }, now: 1 });
  expect(seen).toEqual(['a', 'b']);
});
it('ignores junk', () => { make(); last().open(); expect(() => last().onmessage?.({ data: '{nope' })).not.toThrow(); });
it('a listener that cannot cope with a message keeps it from nobody else', () => {
  const s = make(); last().open();
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {}), b = vi.fn(), boom = () => { throw new Error('boom'); };
  s.subscribe({ c: 'shells' }, boom); s.subscribe({ c: 'shells' }, b);
  last().msg({ t: 'shells', shells: [] });
  expect(() => s.subscribe({ c: 'shells' }, boom)).not.toThrow();
  expect(b).toHaveBeenCalledTimes(1);
  expect(quiet).toHaveBeenCalledTimes(2);
});
it('hands on nothing that is not what it should be, and says whose it is', () => {
  const s = make(); last().open(); const got: unknown[] = [];
  s.subscribe({ c: 'sessions' }, m => got.push(m));
  for (const sessions of [null, undefined, {}, 'x', 7]) last().msg({ t: 'sessions', sessions });
  expect(got).toEqual([]);
  last().msg({ t: 'sessions', sessions: [null, 5, { sid: 'a', host: 'mac', name: 'old build job' }] });
  expect(got).toMatchObject([{ t: 'sessions', sessions: [{ sid: 'a', host: 'h', name: 'old build job', state: 'stopped' }] }]);
});
it('builds terminal urls', () => { expect(termUrl('a b', 'shell', 'x/y', { protocol: 'https:', host: 'd' })).toBe('wss://d/ws/h/a%20b/term/shell/x%2Fy'); });
