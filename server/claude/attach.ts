// One PTY per background session running `claude attach <id>`, with a headless terminal that always knows what is on its screen.
//
// Two things make this more than a process wrapper:
// - `claude attach` on a stopped session starts it again. So an attachment is only ever (re)started after asking the registry.
// - The attach client can leave its session: Left on an empty box, or the session ending, shows the list of sessions, whose input
//   box starts new ones. An attachment that may have left is replaced before anything is typed into it by the server.

import { createRequire } from 'node:module';
import { StringDecoder } from 'node:string_decoder';
import type { SerializeAddon } from '@xterm/addon-serialize';
import type { Terminal } from '@xterm/headless';
import { HttpError } from '../services.ts';
import type { Log, TermHandle, Unsub } from '../services.ts';
import { guardTerminal } from '../term.ts';
import { parseScreen } from './tui.ts';
import type { Screen } from './tui.ts';

const load = createRequire(import.meta.url);

export interface PtyLike {
  onData(cb: (data: string) => void): unknown;
  onExit(cb: (e: { exitCode: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface Target { shortId: string; cwd: string }

export interface AttachTiming {
  evaluateMs: number; // least time between two looks at the screen
  pollMs: number; // how often a wait looks again without new output
  idleMs: number; // unused attachments are dropped after this
  backoffMs: number; // first restart delay, doubling
  backoffMaxMs: number;
  steadyMs: number; // alive this long counts as a success
  maxRestarts: number; // in a row, none of them living long enough
  escGapMs: number; // two Escapes closer than this open the rewind menu
  awayMs: number; // time the list of sessions must be showing before the attachment is replaced
}
export const TIMING: AttachTiming = {
  evaluateMs: 60, pollMs: 40, idleMs: 90_000, backoffMs: 1000, backoffMaxMs: 30_000, steadyMs: 20_000, maxRestarts: 6, escGapMs: 1500, awayMs: 400,
};

/** The daemon's own default, so that a hidden attachment does not resize a session nobody else looks at. */
export const COLS = 200, ROWS = 50;
/** In less room the TUI leaves out what it draws below its box, and by that the box is told from a prompt. */
const LEAST_COLS = 40, LEAST_ROWS = 24;
const RESET = '\x1bc';
const BELL = '\x07';
const SCROLLBACK = 1000;
const HELD_INPUT = 320; // more than a person types during a send; the TUI turns over 800 at once into a paste

export interface AttachDeps {
  log: Log;
  /** Fresh answer from the registry; null, or why, when the session may not be attached to now. */
  target(sid: string): Promise<Target | string | null>;
  spawn(t: Target, cols: number, rows: number): PtyLike;
  onUpdate(sid: string): void;
  timing: AttachTiming;
  max: number;
}

export type Phase = 'off' | 'starting' | 'ready' | 'failed';

/* ---------------------------------------------------------- viewer plumbing */

// Answers a terminal sends by itself. The headless terminal already answers; a second answer would arrive as typing.
const REPORTS = new RegExp([
  '\\x1b\\[[?>=][\\d;]*c', '\\x1b\\[\\?[\\d;]*[Rn]', '\\x1b\\[(?!1;\\d+R)\\d+;\\d+R', '\\x1b\\[0n', '\\x1b\\[\\??[\\d;]+\\$y', '\\x1b\\[\\?\\d*u',
  '\\x1bP[^\\x1b]*\\x1b\\\\', '\\x1b\\](?:4;\\d+|1[0-2]);rgb:[0-9a-fA-F/]+(?:\\x07|\\x1b\\\\)',
].join('|'), 'g');
const LEFT = /\x1b(?:\[|O)D/;
// Ctrl+Z would leave the session for a shell that is not there.
const cleanInput = (s: string): string => s.replace(REPORTS, '').replace(/\x1a/g, '');
// What a terminal sends when the mouse moves or the window gets the focus. Nobody typed it.
const AUTOMATIC = /\x1b\[[IO]|\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3}/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

class Viewer {
  readonly data = new Set<(d: string) => void>();
  readonly exit = new Set<(code: number | null) => void>();
  readonly size = new Set<(cols: number, rows: number) => void>();
  readonly decoder = new StringDecoder('utf8');
  cols: number;
  rows: number;
  constructor(cols: number, rows: number) { this.cols = cols; this.rows = rows; }
}

const clamp = (n: number, lo: number, hi: number, dflt: number): number => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : dflt);
export const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/* --------------------------------------------------------------- attachment */

export class Attachment {
  readonly sid: string;
  phase: Phase = 'off';
  error: string | undefined;
  screen: Screen | undefined;
  lastUsed = Date.now();
  lastEsc = 0;
  lastWrite = 0;
  lastTyped = 0; // by a person, in a terminal
  /** Increases whenever a new PTY starts; nothing seen before it counts any more. */
  epoch = 0;
  cols = COLS;
  rows = ROWS;
  modelName: string | undefined;
  footer: string | undefined;
  /** Last reading of "draft stashed". A menu can hide the marker, so it is kept. Undefined: not seen yet. */
  stashed: boolean | undefined;
  subs = 0;
  ops = 0;
  readonly viewers = new Set<Viewer>();

  private readonly d: AttachDeps;
  private term: Terminal | undefined;
  private ser: SerializeAddon | undefined;
  private pty: PtyLike | undefined;
  private starting: Promise<boolean> | undefined;
  private startedAt = 0;
  private readyAt = 0;
  private restarts = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private evalTimer: NodeJS.Timeout | undefined;
  private evalAt = 0;
  private awaySince = 0;
  private awayRestarts = 0;
  private suspect = false;
  private label: string | undefined;
  private locked = 0;
  /** What viewers typed while the server was typing. */
  private held = '';
  private heldAt: { epoch: number; mode: string } | undefined;
  private heldLost = false;
  private readonly waiters = new Set<() => void>();
  private readonly flushes = new Set<() => void>();
  private closed = false;
  /** Dropped to make room: stays off until it is used again. */
  evicted = false;

  constructor(sid: string, d: AttachDeps) { this.sid = sid; this.d = d; }

  get alive(): boolean { return this.pty !== undefined; }
  get used(): boolean { return this.subs > 0 || this.ops > 0 || this.viewers.size > 0; }
  /** Milliseconds since the client first showed the session. Screens right after that may be half drawn. */
  get readyFor(): number { return this.readyAt ? Date.now() - this.readyAt : 0; }
  get mayHaveLeft(): boolean { return this.suspect || this.screen?.view === 'agents'; }

  /* ---- life */

  /** Start if needed. False when the session cannot be attached to; `error` says why. */
  start(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.pty) return Promise.resolve(true);
    this.starting ??= this.open().finally(() => { this.starting = undefined; if (!this.used) this.touch(); });
    return this.starting;
  }

  private async open(): Promise<boolean> {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.evicted = false;
    this.setPhase('starting');
    let t: Target | string | null = null;
    try { t = await this.d.target(this.sid); } catch (e) { this.d.log.warn('attach: the session list could not be read', e); }
    if (this.closed) return false;
    if (!t || typeof t === 'string') { this.setPhase('off', t ?? 'This session is not running in the background.'); return false; }
    try { this.launch(t); } catch (e) {
      this.d.log.warn('attach: the process could not be started', e);
      this.setPhase('failed', `\`claude attach\` could not be started: ${(e as Error).message}`);
      return false;
    }
    return true;
  }

  private launch(t: Target): void {
    const { Terminal: Headless } = load('@xterm/headless') as typeof import('@xterm/headless');
    const { SerializeAddon: Serializer } = load('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize');
    const size = this.wantedSize();
    this.cols = size.cols;
    this.rows = size.rows;
    const term = new Headless({ cols: this.cols, rows: this.rows, scrollback: SCROLLBACK, allowProposedApi: true });
    const ser = new Serializer();
    term.loadAddon(ser as unknown as Parameters<Terminal['loadAddon']>[0]);
    const pty = this.d.spawn(t, this.cols, this.rows);
    guardTerminal(term, { onBroken: e => { if (this.pty === pty) this.broken(e); } });
    this.term?.dispose();
    Object.assign(this, { term, ser, pty });
    this.epoch++;
    this.startedAt = Date.now();
    this.readyAt = 0;
    this.screen = undefined;
    this.suspect = false;
    this.awaySince = 0;
    this.label = undefined;
    this.stashed = undefined;
    if (this.epoch > 1) this.emit(RESET);
    term.onData(d => { if (this.pty === pty) pty.write(d); }); // answers to the program's questions
    pty.onData(d => {
      if (this.pty !== pty) return;
      term.write(d);
      this.emit(d);
      this.scheduleEvaluate();
    });
    pty.onExit(e => { if (this.pty === pty) void this.onExit(e.exitCode); });
  }

  /** Nothing more is drawn on it. The next client starts on an empty screen, later and later when that does not help. */
  private broken(why: Error): void {
    const pty = this.pty;
    this.d.log.warn('attach: the screen could not be drawn', why);
    void this.onExit(-1, 'The screen of this session could not be drawn.');
    try { pty?.kill(); } catch { /* already gone */ }
  }

  private async onExit(code: number, why?: string): Promise<void> {
    const pty = this.pty, text = why ?? await this.text();
    if (this.pty !== pty) return; // dropped or replaced meanwhile
    this.pty = undefined;
    const lived = Date.now() - this.startedAt;
    const last = text.split('\n').map(l => l.trim()).filter(Boolean).slice(-1)[0] ?? '';
    this.screen = undefined;
    if (lived > this.d.timing.steadyMs) this.restarts = 0;
    this.wake();
    if (this.closed) return;
    if (!this.used) { this.clear(); this.setPhase('off'); return; }
    if (this.restarts >= this.d.timing.maxRestarts) { this.finish('failed', last || `\`claude attach\` ended (${code}).`, code); return; }
    const delay = Math.min(this.d.timing.backoffMaxMs, this.d.timing.backoffMs * 2 ** this.restarts++);
    this.setPhase('starting', last ? last.slice(0, 300) : undefined);
    this.restartTimer = setTimeout(() => {
      void this.start().then(ok => { if (!ok && this.phase !== 'ready') this.finish(this.phase, this.error, code); });
    }, delay);
  }

  private finish(phase: Phase, error: string | undefined, code: number | null): void {
    this.setPhase(phase, error);
    for (const v of [...this.viewers]) for (const cb of [...v.exit]) cb(code);
  }

  /** A new client for the same session, for when this one may be showing something else. */
  async restart(why: string): Promise<boolean> {
    this.d.log.info(`attach: restarting (${why})`);
    this.kill();
    return this.start();
  }

  private kill(): void {
    const pty = this.pty;
    this.pty = undefined;
    this.screen = undefined;
    clearTimeout(this.restartTimer);
    clearTimeout(this.evalTimer);
    this.restartTimer = this.evalTimer = undefined;
    try { pty?.kill(); } catch { /* already gone */ }
    for (const f of [...this.flushes]) f();
    this.wake();
  }

  /** Let go of the client. The session itself keeps running. */
  drop(reason: 'idle' | 'evicted' | 'gone' | 'stop', message?: string): void {
    if (reason === 'evicted') this.evicted = true;
    if (reason === 'stop') this.closed = true;
    clearTimeout(this.idleTimer);
    this.kill();
    this.restarts = 0;
    this.finish('off', message, null);
    this.clear();
  }

  /** Nobody looks at what an ended client left, or waits for the next one. A headless terminal is half a megabyte. */
  private clear(): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    for (const f of [...this.flushes]) f();
    this.term?.dispose();
    this.term = this.ser = undefined;
  }

  private setPhase(p: Phase, error?: string): void {
    this.phase = p;
    this.error = error;
    this.d.onUpdate(this.sid);
  }

  touch(): void {
    this.lastUsed = Date.now();
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.used) return;
    if (this.alive) {
      this.idleTimer = setTimeout(() => { if (!this.used) this.drop('idle'); }, this.d.timing.idleMs);
      this.idleTimer.unref?.();
    } else if (!this.starting) {
      this.clear();
      if (this.phase === 'starting') this.setPhase('off');
    }
  }

  /** Around everything the server does here. */
  begin(): void { this.ops++; this.touch(); this.applySize(); }
  end(): void { this.ops--; this.applySize(); this.touch(); }

  /* ---- screen */

  private scheduleEvaluate(): void {
    if (this.evalTimer) return;
    const due = this.evalAt + this.d.timing.evaluateMs - Date.now();
    this.evalTimer = setTimeout(() => { this.evalTimer = undefined; void this.look(); }, Math.max(0, due));
  }

  /** What is on the screen now, everything received so far included. Undefined without a live client. */
  look(): Promise<Screen | undefined> {
    const term = this.term, epoch = this.epoch;
    if (!term || !this.pty) return Promise.resolve(undefined);
    return this.onceDrawn(term, () => (this.epoch === epoch && this.pty ? this.note(parseScreen(term)) : undefined));
  }

  /** Run `fn` the moment everything received so far is on the screen and nothing later is. Undefined when the client was dropped first. */
  private onceDrawn<T>(term: Terminal, fn: () => T): Promise<T | undefined> {
    return new Promise(resolve => {
      const give = (v: T | undefined): void => { this.flushes.delete(drop); resolve(v); };
      const drop = (): void => give(undefined);
      this.flushes.add(drop);
      term.write('', () => {
        if (!this.flushes.has(drop)) return;
        try { give(fn()); } catch (e) { this.d.log.error('attach: the screen could not be read', e); give(undefined); }
      });
    });
  }

  private note(s: Screen): Screen {
    this.screen = s;
    this.evalAt = Date.now();
    if (s.modelName) this.modelName = s.modelName;
    if (s.footer) this.footer = s.footer;
    if (s.box && !s.menu && !s.held) this.stashed = s.stashed;
    else if (s.stashed) this.stashed = true;
    if (s.view === 'session' && s.label !== undefined) {
      // A different name may only mean it was renamed. A new client shows the right session for certain.
      if (this.label !== undefined && !sameLabel(this.label, s.label)) this.suspect = true;
      this.label = s.label;
    }
    if (s.view === 'agents') this.noteAway(); else this.awaySince = 0;
    if (s.box || s.prompt) {
      if (this.phase !== 'ready') { this.phase = 'ready'; this.error = undefined; }
      this.readyAt ||= Date.now();
      if (this.readyFor > this.d.timing.steadyMs) this.restarts = this.awayRestarts = 0;
    }
    this.d.onUpdate(this.sid);
    this.wake();
    return s;
  }

  /** The client is replaced once. If a new one shows the same, it stays for whoever looks at it; nothing is typed into it. */
  private noteAway(): void {
    this.suspect = true;
    const now = Date.now();
    this.awaySince ||= now;
    if (now - this.awaySince < this.d.timing.awayMs) { this.scheduleLater(); return; }
    if (this.awayRestarts > 0) {
      if (this.phase !== 'failed') this.setPhase('failed', 'The client shows the list of sessions instead of this one.');
      return;
    }
    this.awayRestarts++;
    this.awaySince = 0;
    void this.restart('the client left the session').then(ok => { if (!ok) this.finish(this.phase, this.error, null); });
  }
  private scheduleLater(): void { setTimeout(() => { void this.look(); }, this.d.timing.awayMs).unref?.(); }

  private wake(): void { for (const w of [...this.waiters]) w(); }

  /** What is on the screen, row by row. */
  lines(): string[] {
    const b = this.term?.buffer.active, out: string[] = [];
    for (let i = 0; b && i < this.rows; i++) out.push((b.getLine(b.viewportY + i)?.translateToString(true) ?? '').replace(/\u00a0/g, ' '));
    return out;
  }

  private change(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = (): void => { clearTimeout(t); this.waiters.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  /** Look until `want` holds. Undefined when it did not in time, or the client ended. */
  async waitFor(want: (s: Screen) => boolean, ms: number): Promise<Screen | undefined> {
    const until = Date.now() + ms, epoch = this.epoch;
    for (;;) {
      const s = await this.look();
      if (s && want(s)) return s;
      if (this.epoch !== epoch || !this.pty || Date.now() >= until) return undefined;
      await this.change(Math.min(this.d.timing.pollMs, Math.max(1, until - Date.now())));
    }
  }

  /** The visible rows as text, to read what a client that ended had to say. */
  private text(): Promise<string> {
    const term = this.term;
    if (!term) return Promise.resolve('');
    return this.onceDrawn(term, () => {
      const b = term.buffer.active, rows: string[] = [];
      for (let y = 0; y < term.rows; y++) rows.push(b.getLine(b.baseY + y)?.translateToString(true) ?? '');
      return rows.join('\n').trim();
    }).then(t => t ?? '');
  }

  /** The visible rows, for a screen the parser does not know. */
  excerpt(lines = 12): Promise<string> { return this.text().then(t => t.split('\n').filter(l => l.trim()).slice(-lines).join('\n')); }

  /* ---- input */

  /** Keys typed by the server. */
  write(data: string): void {
    if (!this.pty) return;
    this.lastWrite = Date.now();
    if (data.endsWith('\x1b')) this.lastEsc = Date.now();
    this.pty.write(data);
  }

  /** Milliseconds until another Escape is safe. */
  escWait(): number { return Math.max(0, this.lastEsc + this.d.timing.escGapMs - Date.now()); }

  /** Keys from viewers wait until `fn` is done, so they cannot land in the middle of a message. */
  async exclusive<T extends { ok: boolean }>(fn: () => Promise<T>): Promise<T> {
    this.locked++;
    let ok = false;
    try {
      const r = await fn();
      ok = r.ok;
      return r;
    } finally {
      if (this.locked === 1) await this.release(ok);
      this.locked--;
    }
  }

  /**
   * Only text is kept, and only while the input box shows. Enter, Escape, a digit or Ctrl+C was meant for what the person saw then: it
   * could submit half a message, or answer a question that has opened since.
   */
  private hold(data: string): void {
    const box = this.screen?.prompt ? undefined : this.screen?.box, text = data.replace(AUTOMATIC, '');
    if (!text) return;
    this.heldAt ??= box && { epoch: this.epoch, mode: box.mode };
    if (!box || this.heldAt?.epoch !== this.epoch || this.heldAt.mode !== box.mode || CONTROL.test(text) || this.held.length + text.length > HELD_INPUT) this.heldLost = true;
    else this.held += text;
  }

  /** Let the held text go where it was typed, or say with a bell that it was dropped. */
  private async release(ok: boolean): Promise<void> {
    if (!this.held && !this.heldLost) return;
    const s = ok && !this.heldLost ? await this.look() : undefined;
    const text = this.held, at = this.heldAt, lost = this.heldLost;
    this.held = '';
    this.heldAt = undefined;
    this.heldLost = false;
    const same = !lost && s?.box && !s.prompt && !s.held && !this.mayHaveLeft && at?.epoch === this.epoch && at.mode === s.box.mode;
    // A question can still open before the text arrives. Several characters at once, not all digits, are no key to it.
    if (same && [...text].length > 1 && /[^\d\s]/.test(text)) { this.lastUsed = Date.now(); this.pty?.write(text); } else this.emit(BELL);
  }

  private viewerInput(data: string): void {
    if (!this.pty || !data) return;
    if (data.replace(AUTOMATIC, '')) this.lastTyped = Date.now();
    if (this.locked) { this.hold(data); return; }
    if (LEFT.test(data)) {
      const box = this.screen?.box;
      if (box?.empty && /^\x1b(?:\[|O)D$/.test(data)) return; // would leave for the list of sessions
      if (box ? box.empty : !this.screen?.prompt) this.suspect = true;
    }
    if (/\x1b$/.test(data)) this.lastEsc = Date.now();
    this.lastUsed = Date.now();
    this.pty.write(data);
  }

  /* ---- viewers */

  private wantedSize(): { cols: number; rows: number } {
    const v = [...this.viewers].at(-1);
    if (!v) return { cols: COLS, rows: ROWS };
    return this.ops ? { cols: Math.max(v.cols, LEAST_COLS), rows: Math.max(v.rows, LEAST_ROWS) } : { cols: v.cols, rows: v.rows };
  }

  private applySize(): void {
    const { cols, rows } = this.wantedSize();
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    this.term?.resize(cols, rows);
    try { this.pty?.resize(cols, rows); } catch { /* it just ended */ }
    for (const v of this.viewers) for (const cb of v.size) cb(cols, rows);
    this.scheduleEvaluate();
  }

  private emit(d: string): void { for (const v of this.viewers) for (const cb of v.data) cb(d); }

  async openTerminal(cols: number, rows: number): Promise<TermHandle> {
    const v = new Viewer(clamp(cols, 20, 400, COLS), clamp(rows, 5, 200, ROWS));
    this.viewers.add(v);
    this.touch();
    this.applySize();
    if (!await this.start()) {
      this.viewers.delete(v);
      this.touch();
      throw new HttpError(409, 'not-attachable', this.error ?? 'This session cannot be opened in a terminal.');
    }
    this.d.onUpdate(this.sid);
    const self = this;
    let open = true;
    const handle: TermHandle & { onSize(cb: (cols: number, rows: number) => void): Unsub } = {
      get cols() { return self.cols; },
      get rows() { return self.rows; },
      snapshot: () => self.snapshot(),
      onData(cb) { v.data.add(cb); return () => { v.data.delete(cb); }; },
      onExit(cb) { v.exit.add(cb); return () => { v.exit.delete(cb); }; },
      onSize(cb) { v.size.add(cb); return () => { v.size.delete(cb); }; },
      write(data) { if (open) self.viewerInput(cleanInput(typeof data === 'string' ? data : v.decoder.write(Buffer.from(data)))); },
      resize(c, r) {
        if (!open) return;
        v.cols = clamp(c, 20, 400, v.cols);
        v.rows = clamp(r, 5, 200, v.rows);
        self.viewers.delete(v); // the one that resized last decides
        self.viewers.add(v);
        self.applySize();
      },
      close() {
        if (!open) return;
        open = false;
        self.viewers.delete(v);
        v.data.clear();
        v.exit.clear();
        v.size.clear();
        self.applySize();
        self.touch();
        self.d.onUpdate(self.sid);
      },
    };
    return handle;
  }

  private snapshot(): Promise<string> {
    const term = this.term, ser = this.ser;
    if (!term || !ser) return Promise.resolve(RESET);
    return this.onceDrawn(term, () => {
      try {
        const core = (term as unknown as { _core?: { coreService?: { isCursorHidden?: boolean }; coreMouseService?: { activeEncoding?: string } } })._core;
        // The addon leaves the pen set from the normal screen, then draws the alternate screen as if it were clear.
        let body = ser.serialize({ scrollback: 400 }).replace('\x1b[?1049h\x1b[H', '\x1b[0m$&');
        if (core?.coreMouseService?.activeEncoding === 'SGR') body += '\x1b[?1006h';
        return `${RESET}${body}${core?.coreService?.isCursorHidden ? '\x1b[?25l' : '\x1b[?25h'}`;
      } catch { return RESET; }
    }).then(s => s ?? RESET);
  }
}

const sameLabel = (a: string, b: string): boolean => {
  if (a === b) return true;
  const cut = (s: string): string => s.replace(/(…|\.\.\.)$/, '');
  return (a !== cut(a) || b !== cut(b)) && (cut(a).startsWith(cut(b)) || cut(b).startsWith(cut(a))); // shortened to fit
};

/* ------------------------------------------------------------------ manager */

export interface AttachManager {
  get(sid: string): Attachment | undefined;
  /** The attachment of a session, created when there is none. It is not started yet. */
  for(sid: string): Attachment;
  ensure(a: Attachment): Promise<boolean>;
  openTerminal(a: Attachment, cols: number, rows: number): Promise<TermHandle>;
  forget(sid: string): void;
  stop(): void;
}

export function createAttachManager(d: AttachDeps): AttachManager {
  const byId = new Map<string, Attachment>();

  /** Least recently used first; one that is being typed into is never dropped, an open terminal only as a last resort. */
  function makeRoom(keep: Attachment): void {
    const live = [...byId.values()].filter(a => a !== keep && a.alive);
    const rank = (a: Attachment): number => (a.viewers.size ? 2 : a.subs ? 1 : 0);
    const order = live.filter(a => a.ops === 0).sort((a, b) => rank(a) - rank(b) || a.lastUsed - b.lastUsed);
    let n = live.length;
    while (n >= d.max && order.length) { order.shift()!.drop('evicted', 'Detached to make room for other sessions.'); n--; }
  }

  return {
    get: sid => byId.get(sid),
    for(sid) {
      let a = byId.get(sid);
      if (!a) { a = new Attachment(sid, d); byId.set(sid, a); }
      return a;
    },
    async ensure(a) {
      if (!a.alive) makeRoom(a);
      const ok = await a.start();
      a.touch();
      return ok;
    },
    openTerminal(a, cols, rows) {
      if (!a.alive) makeRoom(a);
      return a.openTerminal(cols, rows);
    },
    forget(sid) {
      const a = byId.get(sid);
      if (a && !a.used) { a.drop('gone'); byId.delete(sid); }
    },
    stop() { for (const a of byId.values()) a.drop('stop'); byId.clear(); },
  };
}
