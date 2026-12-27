import { describe, expect, it } from 'vitest';
import { Attachment, TIMING } from '../../server/claude/attach.ts';
import type { PtyLike } from '../../server/claude/attach.ts';

const until = async (what: string, ok: () => unknown): Promise<void> => {
  for (const end = Date.now() + 5000; !ok();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 10)); }
};

class Client implements PtyLike {
  killed = false;
  private cbs: ((d: string) => void)[] = [];
  onData(cb: (d: string) => void): void { this.cbs.push(cb); }
  onExit(): void { /* this one hangs on: it does not end when it is told to */ }
  write(): void {}
  resize(): void {}
  kill(): void { this.killed = true; }
  say(d: string): void { for (const cb of this.cbs) cb(d); }
}

function make(maxRestarts = 3): { a: Attachment; clients: Client[]; warned: unknown[]; breakable(): void } {
  const clients: Client[] = [], warned: unknown[] = [];
  const log = { info() {}, warn: (...x: unknown[]) => { warned.push(x[1]); }, error() {}, debug() {} };
  const a = new Attachment('s1', {
    log: log as never, target: () => Promise.resolve({ shortId: 'abc', cwd: '/' }), onUpdate() {}, max: 4,
    spawn: () => { const c = new Client(); clients.push(c); return c; }, timing: { ...TIMING, backoffMs: 5, backoffMaxMs: 10, maxRestarts },
  });
  a.subs = 1;
  const breakable = (): void => {
    (a as unknown as { term: { parser: { registerCsiHandler(id: { final: string }, f: () => boolean): void } } }).term.parser.registerCsiHandler({ final: 'z' }, () => { throw new Error('thrown'); });
  };
  return { a, clients, warned, breakable };
}

describe('a screen that can no longer be drawn', () => {
  it('is replaced by a new client with an empty one', async () => {
    const { a, clients, warned, breakable } = make();
    expect(await a.start()).toBe(true);
    breakable();
    clients[0]!.say('what was there\x1b[zlost');
    await until('the next client', () => clients.length === 2);
    expect([clients[0]!.killed, a.alive, (warned[0] as Error).message]).toEqual([true, true, 'thrown']);
    clients[0]!.say('from the old one');
    clients[1]!.say('new');
    expect(await a.excerpt()).toBe('new');
    a.drop('stop');
  });
  it('is given up when that does not help', async () => {
    const { a, clients, breakable } = make(2);
    await a.start();
    for (let i = 0; i < 3; i++) {
      await until('a client', () => clients.length === i + 1 && a.alive);
      breakable();
      clients[i]!.say('\x1b[z');
      await until('it is noticed', () => clients[i]!.killed);
    }
    await until('the end', () => a.phase === 'failed');
    expect([clients.length, a.error, a.alive]).toEqual([3, 'The screen of this session could not be drawn.', false]);
    a.drop('stop');
  });
});
