import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/headless';
import type { ShellInfo } from '../../shared/types.ts';
import { api } from '../../client/src/lib/api.ts';
import * as L from '../../client/src/lib/layout.ts';
import { useDeck, type HostEntry } from '../../client/src/lib/store.ts';
import { closeShell, openShellSheet, restartShell, sheetTabs, startShell, toggleShellSheet, typedFor, useSheet } from '../../client/src/terminal/shells.ts';
import { BEHIND, TermLink, clampSize, type TermInfo, type TermOptions, type TermSink } from '../../client/src/terminal/link.ts';
import { dropScreen, keepScreen, lastScreen } from '../../client/src/terminal/screens.ts';
import { cleanTitle, clipboardKey, controlOf, editsLine, findUrls, lineKey, fontFor, keySequence, mention, newestImages, pace, pastedFiles, promptText, reservedKey, safeUrl, shellName } from '../../client/src/terminal/text.ts';

const { Terminal: Headless } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');

/* ------------------------------------------------------------------ fakes */

class Clock {
  t = 1000;
  private q: { at: number; fn: () => void; id: number }[] = [];
  private n = 0;
  now = () => this.t;
  setTimer = (fn: () => void, ms: number): unknown => { this.q.push({ at: this.t + ms, fn, id: ++this.n }); return this.n; };
  clearTimer = (id: unknown): void => { this.q = this.q.filter(x => x.id !== id); };
  get waiting(): number { return this.q.length; }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.q.filter(x => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      this.q = this.q.filter(x => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
}

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  sent: (string | Uint8Array)[] = [];
  closed?: number;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) { this.url = url; FakeSocket.all.push(this); }
  send(d: string | Uint8Array): void { this.sent.push(d); }
  close(code: number): void { this.closed = code; this.readyState = 3; }
  open(): this { this.readyState = 1; this.onopen?.(); return this; }
  bytes(b: Uint8Array | string): this { const u = typeof b === 'string' ? new TextEncoder().encode(b) : b; this.onmessage?.({ data: u.slice().buffer }); return this; }
  text(m: unknown): this { this.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) }); return this; }
  die(code = 1006): this { this.readyState = 3; this.onclose?.({ code, reason: '' }); return this; }
  get typed(): string { return this.sent.filter(x => typeof x !== 'string').map(x => new TextDecoder().decode(x as Uint8Array)).join(''); }
  get sizes(): { cols: number; rows: number }[] { return this.sent.filter(x => typeof x === 'string').map(x => JSON.parse(x as string)).filter(m => m.t === 'resize').map(({ cols, rows }) => ({ cols, rows })); }
}
const last = (): FakeSocket => FakeSocket.all.at(-1)!;

/** A terminal that draws only when told to, so what is still waiting to be drawn can be tested. */
class FakeTerm implements TermSink {
  shown = '';
  firsts = 0;
  sizes: string[] = [];
  auto = true;
  private q: (() => void)[] = [];
  write(data: Uint8Array, first: boolean, done: () => void): void {
    if (first) this.firsts++;
    const draw = () => {
      let s = new TextDecoder().decode(data);
      const cut = s.lastIndexOf('\x1bc');
      if (cut >= 0) { this.shown = ''; s = s.slice(cut + 2); }
      this.shown += s;
      done();
    };
    if (this.auto) draw(); else this.q.push(draw);
  }
  size(cols: number, rows: number): void { const f = () => { this.sizes.push(`${cols}x${rows}`); }; if (this.auto) f(); else this.q.push(f); }
  draw(n = Infinity): void { while (n-- > 0 && this.q.length) this.q.shift()!(); }
}

let clock: Clock, term: FakeTerm;
beforeEach(() => { FakeSocket.all = []; clock = new Clock(); term = new FakeTerm(); });
function make(o: Partial<TermOptions> = {}): TermLink {
  return new TermLink({
    url: 'ws://deck/ws/h/desktop/term/shell/abc', sink: term, ...o,
    deps: { make: u => new FakeSocket(u) as unknown as WebSocket, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: () => 0.5 },
  });
}
function live(o: Partial<TermOptions> = {}): TermLink { const l = make(o); l.resize(100, 30); l.start(); last().open().bytes('$ '); return l; }
const phases = (l: TermLink): string[] => { const out: string[] = []; l.subscribe((i: TermInfo) => { if (out.at(-1) !== i.phase) out.push(i.phase); }); return out; };

/* ------------------------------------------------------------------ socket */

describe('terminal socket', () => {
  it('connects with its size, then repaints from the first frame', () => {
    const l = make(), seen = phases(l);
    l.resize(100.7, 30);
    l.start();
    expect(last().url).toBe('ws://deck/ws/h/desktop/term/shell/abc?cols=100&rows=30');
    expect(last().binaryType).toBe('arraybuffer');
    last().open();
    expect(last().sizes).toEqual([{ cols: 100, rows: 30 }]);
    last().bytes('hello ').bytes('world');
    expect(term.shown).toBe('hello world');
    expect(term.firsts).toBe(1);
    expect(seen).toEqual(['idle', 'connecting', 'attaching', 'live']);
    l.start();
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('paints an empty first frame too', () => {
    const l = live();
    last().die(1012);
    clock.advance(400);
    last().open().bytes(new Uint8Array(0));
    expect(term.shown).toBe('');
    expect(l.info.phase).toBe('live');
  });

  it('keeps the last screen through a restart and shows nothing twice', () => {
    const l = live();
    last().bytes('make\r\nok\r\n$ ');
    const before = term.shown;
    last().die(1012);
    expect(l.info).toMatchObject({ phase: 'retrying', restarting: true, painted: true });
    expect(term.shown).toBe(before);
    clock.advance(260);
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    expect(term.shown).toBe(before);
    last().bytes('$ make\r\nok\r\n$ ');
    expect(term.shown).toBe('$ make\r\nok\r\n$ ');
    expect(l.info).toMatchObject({ phase: 'live', restarting: false, attempts: 0 });
  });

  it('clears in the stream, after output that is still waiting to be drawn', () => {
    const l = live();
    term.auto = false;
    last().bytes('old');
    last().die(1012);
    clock.advance(300);
    last().open().bytes('new');
    term.draw();
    expect(term.shown).toBe('new');
    expect(l.info.phase).toBe('live');
  });

  it('backs off after real losses, at most eight seconds apart, and starts over once live', () => {
    const l = live(), waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const n = FakeSocket.all.length, t = clock.t;
      last().die(1006);
      while (FakeSocket.all.length === n) clock.advance(10);
      waits.push(Math.round((clock.t - t) / 100) * 100);
    }
    expect(waits).toEqual([400, 800, 1600, 3200, 6400, 8000, 8000, 8000]);
    expect(l.info.attempts).toBe(8);
    last().open().bytes('x');
    expect(l.info.attempts).toBe(0);
  });

  it('keeps coming back quickly while the server restarts, then slows down', () => {
    live();
    last().die(1012);
    for (let i = 0; i < 10; i++) { clock.advance(260); last().die(1006); }
    expect(FakeSocket.all).toHaveLength(11);
    clock.advance(260);
    last().die(1006);
    const n = FakeSocket.all.length;
    clock.advance(2000);
    expect(FakeSocket.all.length).toBe(n);
  });

  it('connects at once when the network returns', () => {
    const l = live();
    for (let i = 0; i < 5; i++) { last().die(1006); clock.advance(9000); }
    last().die(1006);
    const n = FakeSocket.all.length;
    l.nudge();
    expect(FakeSocket.all).toHaveLength(n + 1);
    l.nudge(); // already connecting
    expect(FakeSocket.all).toHaveLength(n + 1);
  });

  it('does not trust a connection from before an outage', () => {
    const l = live(), first = last();
    clock.advance(5000);
    l.nudge(clock.t - 10_000); // opened after that
    expect(FakeSocket.all).toHaveLength(1);
    l.nudge(clock.t);
    expect(first.closed).toBe(1000);
    expect(l.info.phase).toBe('retrying');
    clock.advance(500);
    expect(FakeSocket.all).toHaveLength(2);
    first.bytes('late');
    expect(term.shown).toBe('$ ');
  });

  it('gives up on a socket that opens and stays silent', () => {
    const l = make();
    l.start();
    last().open();
    clock.advance(25_001);
    expect(last().closed).toBe(1000);
    expect(l.info).toMatchObject({ phase: 'retrying', painted: false, attempts: 1 });
  });

  it('detaches for good', () => {
    const l = live(), s = last();
    l.stop();
    expect(s.closed).toBe(1000);
    expect(s.onmessage).toBeNull();
    expect(l.info.phase).toBe('closed');
    l.nudge(); l.retry(); l.resize(10, 10);
    clock.advance(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(clock.waiting).toBe(0);
  });
});

describe('typing', () => {
  it('sends bytes as they are, whole characters and all, in pieces a server takes', () => {
    const l = live();
    expect(l.input('é 漢 🙂\r')).toBe(true);
    expect(l.input(Uint8Array.of(0x1b, 0x5b, 0x4d, 0xff))).toBe(true);
    expect(last().sent.at(-1)).toEqual(Uint8Array.of(0x1b, 0x5b, 0x4d, 0xff));
    expect(last().typed.startsWith('é 漢 🙂\r')).toBe(true);
    const n = last().sent.length;
    l.input('x'.repeat(200_000));
    const parts = last().sent.slice(n) as Uint8Array[];
    expect(parts.length).toBe(4);
    expect(parts.reduce((a, b) => a + b.length, 0)).toBe(200_000);
  });

  it('drops what is typed at a screen that is out of date, and says so', () => {
    const l = live();
    last().die(1012);
    expect(l.input('1')).toBe(false);
    expect(l.info.refused).toBe(true);
    clock.advance(300);
    last().open();
    expect(l.input('1')).toBe(false); // connected, but this is still the old screen
    last().bytes('Do you want to proceed?');
    expect(last().typed).toBe('');
    expect(l.info.refused).toBe(false);
    expect(l.input('2')).toBe(true);
    expect(last().typed).toBe('2');
  });

  it('lets a shell type ahead while it attaches, and a session not', () => {
    const shell = make({ typeAhead: true });
    shell.start();
    expect(shell.input('l')).toBe(false); // nothing to send it on yet
    last().open();
    expect(shell.input('ls')).toBe(true);
    expect(last().typed).toBe('ls');
    const session = make();
    session.start();
    last().open();
    expect(session.input('1')).toBe(false);
    expect(last().typed).toBe('');
  });

  it('never types into a program that ended', () => {
    const l = live();
    last().text({ t: 'exit', code: 0 });
    expect(l.input('x')).toBe(false);
    expect(l.info.refused).toBe(false);
  });
});

describe('while the connection is in doubt', () => {
  it('keeps what is typed, and sends it when the connection turns out to be there', () => {
    const l = make(); l.start(); last().open().bytes('screen');
    l.doubt(true);
    expect([l.input('a'), l.input('b'), last().typed]).toEqual([true, true, '']);
    l.doubt(false);
    expect(last().typed).toBe('ab');
    l.input('c');
    expect(last().typed).toBe('abc');
  });
  it('of a shell, also when it turns out to be dead: once, after the new screen', () => {
    const l = make({ typeAhead: true }); l.start(); const dead = last().open().bytes('screen'), before = clock.now() + 1;
    l.doubt(true);
    l.input('ls');
    clock.advance(3000);
    l.nudge(before); l.doubt(false);
    expect(FakeSocket.all).toHaveLength(2); // at once
    l.input(' -l');
    last().open().bytes('screen');
    expect([dead.typed, last().typed, l.info.phase]).toEqual(['', 'ls -l', 'live']);
    l.doubt(false);
    expect(last().typed).toBe('ls -l');
  });
  it('of a session that may be asking something, it says that it was not taken', () => {
    const l = make(); l.start(); last().open().bytes('screen'); const before = clock.now() + 1;
    l.doubt(true);
    l.input('1');
    clock.advance(3000);
    l.nudge(before); l.doubt(false);
    expect(l.info.refused).toBe(true);
    last().open().bytes('screen');
    expect(last().typed).toBe('');
  });
});

describe('ends and failures', () => {
  it('stays on the last screen after an exit, whatever the socket does next', () => {
    const l = live();
    last().bytes('bye').text({ t: 'exit', code: 3 });
    expect(l.info).toMatchObject({ phase: 'exited', code: 3 });
    last().die(1012);
    clock.advance(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(term.shown).toBe('$ bye');
    l.retry();
    expect(FakeSocket.all).toHaveLength(2);
    last().open().bytes('again');
    expect(l.info).toMatchObject({ phase: 'live', code: undefined });
    expect(term.shown).toBe('again');
  });

  it('reads an unknown exit code as null', () => {
    const l = live();
    last().text({ t: 'exit', code: null });
    expect(l.info.code).toBeNull();
  });

  it('stops at a refusal and keeps the reason', () => {
    const l = make();
    l.start();
    last().open().text({ t: 'error', message: 'This session is not running in the background.' });
    expect(l.info).toMatchObject({ phase: 'failed', message: 'This session is not running in the background.' });
    expect(last().closed).toBe(1000);
    clock.advance(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    l.retry();
    last().open().bytes('in');
    expect(l.info).toMatchObject({ phase: 'live', message: undefined });
  });

  it('is patient with a refusal right after a restart', () => {
    const l = live();
    last().die(1012);
    for (let i = 0; i < 4; i++) { clock.advance(8000); last().open().text({ t: 'error', message: 'The shell host is not running.' }); expect(l.info.phase).toBe('retrying'); }
    clock.advance(8000);
    last().open().bytes('$ ');
    expect(l.info.phase).toBe('live');
    last().die(1012);
    for (let i = 0; i < 5; i++) { clock.advance(9000); last().open().text({ t: 'error', message: 'gone' }); }
    expect(l.info).toMatchObject({ phase: 'failed', message: 'gone' });
    expect(term.shown).toBe('$ ');
  });

  it('never connects to a session that stopped, so it cannot be woken by looking', () => {
    let running = true;
    const l = live({ allowed: () => running });
    running = false;
    last().die(1012);
    clock.advance(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(l.info).toMatchObject({ phase: 'exited', barred: true, code: null });
    running = true;
    l.retry();
    expect(FakeSocket.all).toHaveLength(2);
    const dark = make({ allowed: () => false });
    dark.start();
    expect(FakeSocket.all).toHaveLength(2);
    expect(dark.info.barred).toBe(true);
  });

  it('ignores frames it does not understand', () => {
    const l = live();
    for (const bad of ['', '{', 'null', '[]', '{"t":"size"}', '{"t":"size","cols":"9","rows":1}', '{"t":"size","cols":0,"rows":99999}', '{"t":"nope"}']) last().text(bad);
    expect(l.info.phase).toBe('live');
    expect(term.sizes).toEqual([]);
  });
});

describe('size', () => {
  it('asks once per size and again on every new connection', () => {
    const l = live();
    l.resize(100, 30); l.resize(100, 30); l.resize(90, 30);
    expect(last().sizes).toEqual([{ cols: 100, rows: 30 }, { cols: 90, rows: 30 }]);
    last().die(1012);
    l.resize(80, 25);
    clock.advance(300);
    expect(last().url).toContain('?cols=80&rows=25');
    last().open();
    expect(last().sizes).toEqual([{ cols: 80, rows: 25 }]);
  });

  it('takes the size of another viewer, and takes its own back when asked', () => {
    const l = live();
    last().text({ t: 'size', cols: 100, rows: 30 });
    last().text({ t: 'size', cols: 60, rows: 20 });
    expect(term.sizes.at(-1)).toBe('60x20');
    expect(last().sizes).toHaveLength(1); // following is silent, or two viewers would fight
    l.resize(100, 30);
    expect(last().sizes).toHaveLength(2);
    l.resize(100, 30);
    expect(last().sizes).toHaveLength(2);
    last().text({ t: 'size', cols: 100, rows: 30 });
    l.resize(100, 30);
    expect(last().sizes).toHaveLength(2);
  });

  it('does not flap while it is being dragged', () => {
    const l = live();
    last().text({ t: 'size', cols: 100, rows: 30 });
    term.sizes = [];
    l.resize(99, 30); l.resize(95, 30); l.resize(90, 30);
    last().text({ t: 'size', cols: 99, rows: 30 }).text({ t: 'size', cols: 95, rows: 30 });
    expect(term.sizes).toEqual([]);
    last().text({ t: 'size', cols: 90, rows: 30 });
    expect(term.sizes).toEqual(['90x30']);
    last().text({ t: 'size', cols: 70, rows: 30 });
    expect(term.sizes.at(-1)).toBe('70x30');
  });

  it('applies a size in order with the output around it', () => {
    live();
    term.auto = false;
    last().bytes('a').text({ t: 'size', cols: 60, rows: 20 }).bytes('b');
    term.draw(1);
    expect(term.sizes).toEqual([]);
    term.draw(1);
    expect(term.sizes).toEqual(['60x20']);
    term.draw();
    expect(term.shown).toBe('$ ab');
  });

  it('stays within what the server takes', () => {
    expect(clampSize(5, 1)).toEqual({ cols: 20, rows: 5 });
    expect(clampSize(9999, 9999)).toEqual({ cols: 400, rows: 200 });
    expect(clampSize(NaN, -3)).toEqual({ cols: 20, rows: 5 });
  });
});

describe('a flood of output', () => {
  it('skips ahead with a fresh screen, and still gets Ctrl+C through', () => {
    const l = live();
    term.auto = false;
    const chunk = new Uint8Array(1 << 20).fill(0x79), flood = last();
    for (let i = 0; i < 5; i++) flood.bytes(chunk);
    expect(flood.closed).toBe(1000);
    expect(l.info.phase).toBe('live'); // nothing to report, the screen is still moving
    flood.bytes(chunk); // ignored
    expect(l.input('\x03')).toBe(true);
    expect(FakeSocket.all).toHaveLength(1);
    term.draw();
    expect(FakeSocket.all).toHaveLength(2);
    last().open();
    expect(l.info.phase).toBe('live');
    expect(last().typed).toBe('');
    last().bytes('yyy');
    expect(last().typed).toBe('\x03');
    term.draw();
    expect(term.shown).toBe('yyy');
    expect(BEHIND).toBeGreaterThan(1 << 20);
  });

  it('does not deliver held keys to a later screen when that connection fails', () => {
    const l = live();
    term.auto = false;
    const chunk = new Uint8Array(1 << 20);
    for (let i = 0; i < 5; i++) last().bytes(chunk);
    l.input('1');
    term.draw();
    last().die(1012);
    expect(l.info.phase).toBe('retrying');
    clock.advance(400);
    last().open().bytes('prompt');
    expect(last().typed).toBe('');
  });
});

describe('with a real screen model', () => {
  const text = (t: Terminal): string => { const b = t.buffer.active, out: string[] = []; for (let y = 0; y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? ''); return out.join('\n').trimEnd(); };
  const real = () => {
    const t = new Headless({ cols: 40, rows: 6, scrollback: 100, allowProposedApi: true });
    term.auto = true;
    const sink: TermSink = { write: (d, _f, done) => t.write(d, done), size: (c, r) => t.write('', () => t.resize(c, r)) };
    return { t, sink, settled: () => new Promise<void>(r => { t.write('', r); }) };
  };

  it('keeps characters split over frames, and shows each line once after a reconnect', async () => {
    const { t, sink, settled } = real(), l = live({ sink });
    const bytes = new TextEncoder().encode('naïve 漢字 🙂 ok');
    for (const b of bytes) last().bytes(Uint8Array.of(b));
    await settled();
    expect(text(t)).toBe('$ naïve 漢字 🙂 ok');
    for (let i = 0; i < 20; i++) last().bytes(`\r\nline ${i}`);
    last().die(1012);
    clock.advance(300);
    last().open().bytes(Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\r\n'));
    await settled();
    expect(text(t).split('\n').filter(x => x === 'line 7')).toHaveLength(1);
    expect(text(t).split('\n')).toHaveLength(20);
    expect(l.info.phase).toBe('live');
  });

  it('recovers when the old connection was cut inside a sequence or a character', async () => {
    for (const cut of ['\x1b]0;half a title', '\x1b[38;5;2', '\x1bPq half', '\x1b']) {
      const { t, sink, settled } = real();
      live({ sink });
      last().bytes(cut).die(1012);
      clock.advance(300);
      last().open().bytes('clean');
      await settled();
      expect(text(t)).toBe('clean');
    }
    const { t, sink, settled } = real();
    live({ sink });
    last().bytes(Uint8Array.of(0xf0, 0x9f, 0x99)).die(1012);
    clock.advance(300);
    last().open().bytes('clean');
    await settled();
    expect(text(t)).toBe('clean');
  });

  it('leaves no mode of the old program behind', async () => {
    const { t, sink, settled } = real();
    live({ sink });
    last().bytes('\x1b[?1049h\x1b[?1003h\x1b[?2004h\x1b[?1h');
    await settled();
    expect(t.modes).toMatchObject({ bracketedPasteMode: true, mouseTrackingMode: 'any', applicationCursorKeysMode: true });
    last().die(1012);
    clock.advance(300);
    last().open().bytes('$ ');
    await settled();
    expect(t.modes).toMatchObject({ bracketedPasteMode: false, mouseTrackingMode: 'none', applicationCursorKeysMode: false });
    expect(t.buffer.active.type).toBe('normal');
  });
});

/* ------------------------------------------------------------------- keys */

describe('keys', () => {
  const k = (o: Partial<KeyboardEvent>) => reservedKey({ key: '', code: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...o } as KeyboardEvent);
  it('gives up two keys and no others', () => {
    expect(k({ ctrlKey: true, code: 'Backquote', key: '`' })).toBe('shell');
    expect(k({ ctrlKey: true, shiftKey: true, code: 'Backquote', key: '~' })).toBe('swap');
    expect(k({ ctrlKey: true, code: 'IntlBackslash', key: '`' })).toBe('shell');
    expect(k({ code: 'Backquote', key: '`' })).toBeNull();
    expect(k({ ctrlKey: true, altKey: true, code: 'Backquote', key: '`' })).toBeNull();
    expect(k({ key: 'Escape', code: 'Escape' })).toBeNull();
    expect(k({ ctrlKey: true, key: 'c', code: 'KeyC' })).toBeNull();
    expect(k({ ctrlKey: true, key: 'k', code: 'KeyK' })).toBeNull();
  });
  it('sends arrows the way the program asked for them', () => {
    expect(keySequence('up')).toBe('\x1b[A');
    expect(keySequence('up', { app: true })).toBe('\x1bOA');
    expect(keySequence('left', { app: true, ctrl: true })).toBe('\x1b[1;5D');
    expect(keySequence('esc')).toBe('\x1b');
    expect(keySequence('tab')).toBe('\t');
    expect(keySequence('enter')).toBe('\r');
  });
  const key = (o: Partial<KeyboardEvent>) => ({ key: '', code: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...o } as KeyboardEvent);
  it('moves in a line the way each system does, with what every shell knows', () => {
    for (const mac of [false, true]) {
      expect([lineKey(key({ key: 'Home' }), mac), lineKey(key({ key: 'End' }), mac)]).toEqual(['\x01', '\x05']);
      for (const m of [{ ctrlKey: true }, { altKey: true }]) {
        expect([lineKey(key({ key: 'ArrowLeft', ...m }), mac), lineKey(key({ key: 'ArrowRight', ...m }), mac), lineKey(key({ key: 'Delete', ...m }), mac)]).toEqual(['\x1bb', '\x1bf', '\x1bd']);
      }
      expect(lineKey(key({ key: 'Backspace', altKey: true }), mac)).toBe('\x1b\x7f');
      for (const k of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
        expect(lineKey(key({ key: k }), mac) === undefined).toBe(k.startsWith('Arrow')); // plain arrows stay arrows
        expect(lineKey(key({ key: k, shiftKey: true }), mac)).toBeUndefined();
        expect(lineKey(key({ key: k, ctrlKey: true, altKey: true }), mac)).toBeUndefined(); // AltGr
      }
    }
    expect([lineKey(key({ key: 'ArrowLeft', metaKey: true }), true), lineKey(key({ key: 'ArrowRight', metaKey: true }), true), lineKey(key({ key: 'Backspace', metaKey: true }), true)]).toEqual(['\x01', '\x05', '\x15']);
    expect(lineKey(key({ key: 'ArrowLeft', metaKey: true }), false)).toBeUndefined();
    expect(lineKey(key({ key: 'Backspace', ctrlKey: true }), false)).toBe('\x17');
    expect([lineKey(key({ key: 'Backspace' }), false), lineKey(key({ key: 'a', ctrlKey: true }), false)]).toEqual([undefined, undefined]);
  });
  it('leaves a pager its own Home and End', async () => {
    const at = (s: string) => { const t = new Headless({ allowProposedApi: true, cols: 80, rows: 10 }); return new Promise<boolean>(done => t.write(s, () => done(editsLine({ alternate: t.buffer.active.type !== 'normal', app: t.modes.applicationCursorKeysMode, bracketed: t.modes.bracketedPasteMode })))); };
    // a shell, bash, a zsh with its keypad on; then less in a log on the same screen, and less on its own
    expect(await Promise.all([at(''), at('\x1b[?2004h$ '), at('\x1b[?1h\x1b[?2004h% '), at('\x1b[?2004h$ log\x1b[?2004l\x1b[?1h'), at('\x1b[?1049h\x1b[?1h')])).toEqual([true, true, true, false, false]);
  });
  it('copies and pastes on Windows and Linux as their terminals do, and leaves Ctrl to the program on a Mac', () => {
    const c = (o: Partial<KeyboardEvent>, selected = false, mac = false) => clipboardKey(key(o), mac, selected);
    expect([c({ ctrlKey: true, key: 'v', code: 'KeyV' }), c({ ctrlKey: true, shiftKey: true, key: 'V', code: 'KeyV' })]).toEqual(['paste', 'paste']);
    expect([c({ ctrlKey: true, key: 'c', code: 'KeyC' }), c({ ctrlKey: true, key: 'c', code: 'KeyC' }, true), c({ ctrlKey: true, shiftKey: true, key: 'C', code: 'KeyC' })]).toEqual([null, 'copy', 'copy']);
    expect(c({ ctrlKey: true, key: 'с', code: 'KeyC' }, true)).toBe('copy'); // another layout
    expect([c({ ctrlKey: true, key: 'k', code: 'KeyV' }), c({ ctrlKey: true, key: 'j', code: 'KeyC' }, true), c({ ctrlKey: true, key: '.', code: 'KeyV' })]).toEqual([null, null, null]); // Dvorak and Bépo: that is not V, and not C
    expect([c({ ctrlKey: true, key: 'v', code: 'Period' }), c({ ctrlKey: true, key: 'c', code: 'KeyI' }, true)]).toEqual(['paste', 'copy']);
    expect([c({ ctrlKey: true, key: 'v', code: 'KeyV' }, false, true), c({ ctrlKey: true, key: 'c', code: 'KeyC' }, true, true)]).toEqual([null, null]);
    expect([c({ ctrlKey: true, altKey: true, key: 'v', code: 'KeyV' }), c({ key: 'v', code: 'KeyV' })]).toEqual([null, null]);
  });
  it('makes control characters from the key after Ctrl', () => {
    expect(controlOf('c')).toBe('\x03');
    expect(controlOf('C')).toBe('\x03');
    expect(controlOf('r')).toBe('\x12');
    expect(controlOf('[')).toBe('\x1b');
    expect(controlOf(' ')).toBe('\x00');
    expect(controlOf('é')).toBeNull();
    expect(controlOf('1')).toBeNull();
    expect(controlOf('ab')).toBeNull();
  });
});

describe('links', () => {
  it('finds addresses and leaves the sentence around them alone', () => {
    expect(findUrls('see https://example.com/a, then (http://x.test/b_(c)) and "https://q.test/?a=1&b=2".').map(x => x.url))
      .toEqual(['https://example.com/a', 'http://x.test/b_(c)', 'https://q.test/?a=1&b=2']);
    const f = findUrls('go https://example.com/x.')[0]!;
    expect('go https://example.com/x.'.slice(f.start, f.end)).toBe('https://example.com/x');
  });
  it('opens http and https only', () => {
    expect(findUrls('javascript:alert(1) file:///etc/passwd ssh://x data:text/html,hi')).toEqual([]);
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' data:text/html,x', 'file:///etc/passwd', 'vbscript:x', 'blob:https://x/y', 'https://', 'not a url']) expect(safeUrl(bad)).toBeNull();
    expect(safeUrl('https://example.com')).toBe('https://example.com/');
    expect(safeUrl('HTTP://EXAMPLE.com/a')).toBe('http://example.com/a');
  });
  it('shows the address as the browser reads it, so a lookalike host cannot hide', () => {
    expect(safeUrl('https://exаmple.com/')).toMatch(/^https:\/\/xn--/); // Cyrillic а
  });
  it('stops at control characters', () => { expect(findUrls('https://a.test/b\u202ec')[0]!.url).toBe('https://a.test/b%E2%80%AEc'); expect(findUrls('https://a.test/b\u001b]0;x')[0]!.url).toBe('https://a.test/b'); });
});

describe('titles', () => {
  it('are one short line that cannot reorder or hide anything', () => {
    expect(cleanTitle('  npm\trun\ndev \x1b[31m')).toBe('npm run dev [31m');
    expect(cleanTitle('a\u202eb\u2066c\u200bd\ufeffe')).toBe('abcde');
    expect(cleanTitle('\x9b31mred')).toBe('31mred');
    expect(cleanTitle('x'.repeat(200))).toHaveLength(80);
    expect(Array.from(cleanTitle('🙂'.repeat(90)))).toHaveLength(80);
    expect(cleanTitle('\ud800broken')).toBe('broken');
    expect(cleanTitle(' \n ')).toBe('');
  });
});

describe('shell names', () => {
  it('are what the program says, else the folder', () => {
    expect(shellName({ title: 'npm run dev', cwd: '/home/p/dev/x' })).toBe('npm run dev');
    for (const t of ['zsh', '-zsh', '/bin/bash', 'fish', '']) expect(shellName({ title: t, cwd: '/home/p/dev/harbor' }, '/home/p')).toBe('harbor');
    expect(shellName({ title: 'zsh', cwd: '/home/p' }, '/home/p')).toBe('~');
    expect(shellName({ title: 'zsh', cwd: '/' }, '/home/p')).toBe('zsh');
    expect(shellName({ title: '\u202eevil\u001b]', cwd: '/' })).toBe('evil ]');
  });
});

describe('fitting', () => {
  it('shrinks the type until 80 columns fit, down to a floor', () => {
    const o = { minCols: 80, perPx: 0.6, base: 12.5, floor: 10 };
    expect(fontFor(800, o)).toBe(12.5);
    expect(fontFor(550, o)).toBe(11.25);
    expect(fontFor(340, o)).toBe(10);
    expect(fontFor(340, { ...o, minCols: 0 })).toBe(12.5);
    expect(fontFor(340, { ...o, perPx: 0 })).toBe(12.5);
    for (let w = 480; w < 700; w += 7) { const f = fontFor(w, o); if (f > o.floor) expect(80 * 0.6 * f).toBeLessThanOrEqual(w); }
  });
  it('runs at most every 80 ms and once at the end', () => {
    const c = new Clock(), at: number[] = [], p = pace(() => at.push(c.t), 80, c);
    for (let i = 0; i < 40; i++) { p.poke(); c.advance(16); }
    const end = c.t;
    c.advance(500);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(80);
    expect(at.at(-1)!).toBeGreaterThanOrEqual(end - 16);
    expect(at[0]).toBe(1000);
    const n = at.length;
    p.poke(); p.poke(); p.cancel();
    c.advance(500);
    expect(at.length).toBe(n + 1);
  });
});

describe('files and paste', () => {
  it('prefers files only when the text is just their names', () => {
    const f = [{ name: 'a.png' }, { name: 'b.png' }];
    expect(pastedFiles(f, '')).toEqual(f);
    expect(pastedFiles(f, 'a.png\nb.png')).toEqual(f);
    expect(pastedFiles([{ name: 'image.png' }], 'cells\tfrom a sheet')).toEqual([]);
    expect(pastedFiles([], 'x')).toEqual([]);
  });
  it('tells Claude about images by bracketed path, about files by mention, and quotes for a shell', () => {
    expect(mention('attach', '/up/my shot.png', 'image/png')).toBe('\x1b[200~/up/my shot.png\x1b[201~');
    expect(mention('attach', '/up/notes.pdf', 'application/pdf')).toBe('@/up/notes.pdf ');
    expect(mention('shell', "/up/it's here.png", 'image/png')).toBe("'/up/it'\\''s here.png' ");
    expect(mention('shell', '/up/a.png', 'image/png')).toBe('/up/a.png ');
    for (const bad of ['relative.png', '/up/a\r.png', '/up/\x1b[201~rm', '/up/a\u009b.png']) { expect(mention('attach', bad, 'image/png')).toBeNull(); expect(mention('shell', bad, 'image/png')).toBeNull(); }
  });
  it('never runs a command by putting it at the prompt', () => {
    expect(promptText('make\n', true)).toBe('make');
    expect(promptText('a\nb', true)).toBe('a\nb');
    expect(promptText('a\nb\r\n\n c \n', false)).toBe('a; b; c');
    expect(promptText('x\x1b[201~\rrm -rf /', false)).not.toMatch(/[\r\n\x1b]/);
    expect(promptText('x\x1b[201~\ny', true)).toBe('x[201~\ny');
  });
  it('shows the newest version of each image, newest last', () => {
    const m = (id: string, ts: number, path?: string, mime = 'image/png') => ({ id, ts, path, mime });
    const r = newestImages([m('1', 1, '/a.png'), m('2', 2, '/b.png'), m('3', 3, '/a.png'), m('4', 4), m('5', 5, '/c.txt', 'text/plain')], 2);
    expect(r.items.map(x => x.id)).toEqual(['2', '3', '4']);
    expect(r.shown.map(x => x.id)).toEqual(['3', '4']);
  });
});

describe('last screens', () => {
  it('remembers a dozen, newest first, and nothing huge', () => {
    for (let i = 0; i < 15; i++) keepScreen(`k${i}`, `s${i}`);
    expect(lastScreen('k2')).toBeUndefined();
    expect(lastScreen('k3')).toBe('s3');
    keepScreen('k14', 'x'.repeat(500_000));
    expect(lastScreen('k14')).toBeUndefined();
    dropScreen('k3');
    expect(lastScreen('k3')).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ sheet */

describe('the shell sheet', () => {
  const sh = (id: string, o: Partial<ShellInfo> = {}): ShellInfo => ({ id, host: 'desktop', cwd: '/home/p', title: 'zsh', startedAt: Number(id.replace(/\D/g, '')) || 1, alive: true, cols: 80, rows: 24, ...o });
  const host = (id: string, shells: ShellInfo[]): HostEntry => ({ id, name: id, self: id === 'desktop', link: { state: 'open', since: 0, restarting: false, attempts: 0 }, sessions: [], loaded: true, shells });
  let made: { host: string; cwd?: string }[], killed: string[];
  beforeEach(() => {
    made = []; killed = [];
    useDeck.setState({ hosts: [host('desktop', [sh('s1'), sh('s3', { cwd: '/home/p/harbor' })]), host('mac', [sh('s2', { host: 'mac' })])], tab: 'all', layouts: { all: L.leaf({ type: 'chat', host: 'desktop', sid: 'x' }, 'p1') }, focusBy: { all: 'p1' }, area: { w: 1100, h: 800 }, notices: [] });
    useSheet.setState({ open: false, share: null, active: null, starting: 0, error: null, closing: {}, typed: {}, focus: 0, quiet: true });
    vi.spyOn(api, 'createShell').mockImplementation(async (h, o) => { made.push({ host: h, cwd: o.cwd }); return sh(`n${90 + made.length}`, { host: h, cwd: o.cwd ?? '/home/p' }); });
    vi.spyOn(api, 'killShell').mockImplementation(async (_h, id) => { killed.push(id); return { ok: true }; });
  });
  const keys = (): string[] => sheetTabs(useDeck.getState(), useSheet.getState().closing).map(t => t.key);
  const tick = (): Promise<void> => new Promise(r => setTimeout(r, 0));

  it('has a tab for every shell on every host, oldest first, except those in a pane', () => {
    expect(keys()).toEqual(['desktop/s1', 'mac/s2', 'desktop/s3']);
    useDeck.setState({ layouts: { all: L.split('row', L.leaf({ type: 'shell', host: 'mac', id: 's2' }, 'p1'), L.leaf(null, 'p2')) } });
    expect(keys()).toEqual(['desktop/s1', 'desktop/s3']);
  });

  it('opens on the shell that was showing, and starts one only when there is none', async () => {
    useSheet.setState({ active: 'mac/s2' });
    toggleShellSheet({ host: 'desktop', cwd: '/x' });
    expect(useSheet.getState()).toMatchObject({ open: true, active: 'mac/s2', quiet: false });
    toggleShellSheet();
    expect(useSheet.getState().open).toBe(false);
    useDeck.setState({ hosts: [host('desktop', [])] });
    toggleShellSheet({ host: 'desktop', cwd: '/x' });
    await tick();
    expect(made).toEqual([{ host: 'desktop', cwd: '/x' }]);
    expect(keys()).toEqual(['desktop/n91']);
    expect(useSheet.getState().active).toBe('desktop/n91');
  });

  it('reuses a shell that already sits in the folder, but not for a command', async () => {
    openShellSheet({ host: 'desktop', cwd: '/home/p/harbor' });
    expect(useSheet.getState().active).toBe('desktop/s3');
    openShellSheet({ host: 'mac', cwd: '/home/p/harbor' });
    await tick();
    openShellSheet({ host: 'desktop', cwd: '/home/p/harbor', command: 'make' });
    openShellSheet({ host: 'desktop', cwd: '/home/p/harbor', command: 'make' }); // a double click
    await tick();
    expect(made).toEqual([{ host: 'mac', cwd: '/home/p/harbor' }, { host: 'desktop', cwd: '/home/p/harbor' }]);
    expect(typedFor('desktop/n92')).toEqual({ text: 'make', run: false });
  });

  it('says why a shell could not be started and can try the same again', async () => {
    vi.mocked(api.createShell).mockRejectedValueOnce(new Error('That folder isn\u2019t on desktop'));
    expect(await startShell({ host: 'desktop', cwd: '/nope', command: 'ls' })).toBeNull();
    expect(useSheet.getState()).toMatchObject({ starting: 0, error: { text: 'That folder isn\u2019t on desktop', again: { host: 'desktop', cwd: '/nope', command: 'ls' } } });
    await startShell(useSheet.getState().error!.again);
    expect(useSheet.getState().error).toBeNull();
    expect(typedFor('desktop/n91')?.text).toBe('ls');
  });

  it('moves to the neighbour when a shell is closed, and closes with the last one', async () => {
    useSheet.setState({ open: true, active: 'mac/s2' });
    await closeShell('mac', 's2');
    expect(killed).toEqual(['s2']);
    expect(useSheet.getState()).toMatchObject({ open: true, active: 'desktop/s3' });
    await closeShell('desktop', 's3');
    expect(useSheet.getState().active).toBe('desktop/s1');
    await closeShell('desktop', 's1');
    expect(useSheet.getState()).toMatchObject({ open: false, active: null });
    expect(keys()).toEqual([]);
  });

  it('brings a shell back that could not be closed', async () => {
    vi.mocked(api.killShell).mockRejectedValueOnce(new Error('offline'));
    expect(await closeShell('mac', 's2')).toBe(false);
    expect(keys()).toContain('mac/s2');
    expect(useDeck.getState().notices.at(-1)?.text).toBe('offline');
  });

  it('starts again in the same folder, in place of the one that ended', async () => {
    useSheet.setState({ open: true, active: 'desktop/s3' });
    const n = await restartShell('desktop', sh('s3', { cwd: '/home/p/harbor', alive: false, exitCode: 1 }));
    await tick();
    expect(n?.cwd).toBe('/home/p/harbor');
    expect(killed).toEqual(['s3']);
    expect(useSheet.getState().active).toBe('desktop/n91');
    expect(keys()).toEqual(['desktop/s1', 'mac/s2', 'desktop/n91']);
  });
});
