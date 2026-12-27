// One terminal socket as a state machine. No DOM and no xterm in here, so it is tested with fakes.
//
// Binary frames are output, and the first one of every connection repaints the whole screen. Text frames carry size, exit and error.
// A connection that is lost leaves the last screen where it is; the next one clears and repaints in a single step, so nothing is ever
// shown twice and nothing goes blank in between.

export interface TermSize { cols: number; rows: number }

export type TermPhase =
  | 'idle' | 'connecting' | 'attaching' // socket open, no screen yet
  | 'live' | 'retrying'
  | 'exited' // the program ended; the last screen stays
  | 'failed' // the server said why, and trying again by itself is pointless
  | 'closed';

export interface TermInfo {
  phase: TermPhase;
  since: number; // when this phase of being live, or of not being live, began
  restarting: boolean; // the server said it is restarting
  attempts: number; // failed connections in a row
  painted: boolean; // a real screen has been drawn at least once
  refused: boolean; // something was typed that could not be delivered
  barred?: boolean; // not connected because `allowed` said no
  code?: number | null; // exit code, null when unknown
  message?: string; // the server's own words about a failure
}

export interface TermSink {
  /** Output, strictly in order. `done` runs once it has been drawn. `first` marks the repaint of a new connection. */
  write(data: Uint8Array, first: boolean, done: () => void): void;
  /** The size on the server, to apply after everything written so far. */
  size(cols: number, rows: number): void;
}

export interface TermDeps {
  make?: (url: string) => WebSocket;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  random?: () => number;
}

export interface TermOptions {
  url: string;
  sink: TermSink;
  /** Accept typing before the first screen. The server keeps it. Right for a shell, wrong for a session that may be asking something. */
  typeAhead?: boolean;
  /** Asked before every connection. Attaching to a session that stopped meanwhile would start it again. */
  allowed?(): boolean;
  /** Its server is away: no connection is tried until it is back. Each one that fails would make the server's own wait (lib/socket.ts). */
  away?(): boolean;
  deps?: TermDeps;
}

export const COLS = { min: 20, max: 400 } as const;
export const ROWS = { min: 5, max: 200 } as const;
export const clampSize = (cols: number, rows: number): TermSize => ({
  cols: Math.min(COLS.max, Math.max(COLS.min, Math.floor(cols) || COLS.min)),
  rows: Math.min(ROWS.max, Math.max(ROWS.min, Math.floor(rows) || ROWS.min)),
});

// CAN ends a sequence the old connection was cut off in, RIS clears the screen, the scrollback and every mode. Both travel inside the
// byte stream: a reset from outside would overtake output that is still waiting to be parsed, which would then show up twice.
const REPAINT = Uint8Array.of(0x18, 0x1b, 0x63);

const RESTARTING = 1012;
const CONNECT_MS = 12_000, ATTACH_MS = 25_000;
/** Bytes handed over but not drawn yet. Beyond the first, skip ahead with a fresh screen; below the second, go on. */
export const BEHIND = 4 << 20, CAUGHT_UP = 128 << 10;
const HELD_MAX = 4096, CHUNK = 64 << 10;

export class TermLink {
  info: TermInfo;
  private ws?: WebSocket;
  private want?: TermSize;
  private sentKey = '';
  private overruled = false; // another viewer asked for another size since
  private echoes: string[] = []; // sizes sent whose answer has not come yet
  private first = true;
  private openedAt = 0;
  private pending = 0;
  private skipping = false; // closed on purpose until the screen has caught up
  private catchingUp = false; // reconnecting after that, quietly
  private held: Uint8Array[] = [];
  private heldBytes = 0;
  private doubted = false; // it may be dead, and is being asked
  private keeping = false; // what is held outlives the connection
  private retryTimer: unknown;
  private guardTimer: unknown;
  private listeners = new Set<(i: TermInfo) => void>();
  private readonly o: TermOptions;
  private readonly d: Required<TermDeps>;
  private readonly enc = new TextEncoder();

  constructor(o: TermOptions) {
    this.o = o;
    this.d = {
      make: o.deps?.make ?? (u => new WebSocket(u)),
      now: o.deps?.now ?? Date.now,
      setTimer: o.deps?.setTimer ?? ((f, ms) => setTimeout(f, ms)),
      clearTimer: o.deps?.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>)),
      random: o.deps?.random ?? Math.random,
    };
    this.info = { phase: 'idle', since: this.d.now(), restarting: false, attempts: 0, painted: false, refused: false };
  }

  subscribe(cb: (i: TermInfo) => void): () => void { this.listeners.add(cb); cb(this.info); return () => { this.listeners.delete(cb); }; }

  start(): void { if (this.info.phase === 'idle') this.connect(); }

  /** Detach. The program keeps running, and the server gives a session its own size back when its last viewer leaves. */
  stop(): void {
    if (this.info.phase === 'closed') return;
    this.drop(1000);
    this.clearTimers();
    this.held = [];
    this.set({ phase: 'closed' });
  }

  /** The person asked: forget earlier failures and connect now. */
  retry(): void {
    if (this.info.phase === 'closed') return;
    this.drop(1000);
    this.skipping = this.catchingUp = false;
    this.set({ attempts: 0, message: undefined, code: undefined, refused: false, barred: false });
    this.connect();
  }

  /** The network is back, or the tab is visible again. With `before`, a connection older than that is not trusted any more. */
  nudge(before?: number): void {
    if (this.info.phase === 'retrying' && !this.ws) { this.connect(); return; }
    if (before !== undefined && this.ws && this.openedAt < before && (this.info.phase === 'live' || this.info.phase === 'attaching')) {
      this.drop(1000);
      this.lost(0);
      this.connect();
    }
  }

  /** Whether the connection is still there is being found out. What is typed until then is kept, and not given to one that may be dead. */
  doubt(on: boolean): void {
    this.doubted = on;
    if (!on && this.isOpen && this.info.phase === 'live' && !this.skipping && !this.catchingUp) this.flush();
  }

  /** Bytes for the program. False when they could not be delivered: typing at a screen that is out of date must not act on the real one. */
  input(data: string | Uint8Array): boolean {
    const bytes = typeof data === 'string' ? this.enc.encode(data) : data;
    if (!bytes.length) return true;
    if (this.skipping || this.catchingUp || this.keeping || (this.doubted && this.info.phase === 'live')) { // a short gap: the person sees live output, so Ctrl+C has to get through
      if (this.heldBytes + bytes.length > HELD_MAX) return false;
      this.held.push(bytes);
      this.heldBytes += bytes.length;
      return true;
    }
    if (this.isOpen && (this.info.phase === 'live' || (this.o.typeAhead && this.info.phase === 'attaching'))) { this.sendBytes(bytes); return true; }
    if (['connecting', 'attaching', 'retrying'].includes(this.info.phase) && !this.info.refused) this.set({ refused: true });
    return false;
  }

  /** Ask for a size. The viewer that asked last decides, so the same size is asked for again when another viewer has changed it. */
  resize(cols: number, rows: number): void {
    this.want = clampSize(cols, rows);
    this.sendSize();
  }

  /* -------------------------------------------------------------- connection */

  private get isOpen(): boolean { return this.ws?.readyState === 1; }

  private connect(): void {
    this.clearTimers();
    if (this.o.allowed && !this.o.allowed()) { this.skipping = this.catchingUp = false; this.set({ phase: 'exited', code: null, barred: true, refused: false }); return; }
    if (!this.catchingUp) this.set({ barred: false, phase: this.info.painted || this.info.attempts ? 'retrying' : 'connecting' });
    const q = this.want ? `?cols=${this.want.cols}&rows=${this.want.rows}` : '';
    let ws: WebSocket;
    try { ws = this.d.make(this.o.url + q); } catch { this.lost(0); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.first = true;
    this.sentKey = '';
    this.overruled = false;
    this.echoes = [];
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.openedAt = this.d.now();
      if (!this.catchingUp) this.set({ phase: 'attaching' });
      this.sendSize();
      this.guard(ATTACH_MS);
    };
    ws.onmessage = ev => {
      if (this.ws !== ws) return;
      if (typeof ev.data === 'string') this.control(ev.data); else this.output(new Uint8Array(ev.data as ArrayBuffer));
    };
    ws.onclose = ev => { if (this.ws === ws) { this.ws = undefined; this.lost(ev.code); } };
    ws.onerror = () => { /* close follows */ };
    this.guard(CONNECT_MS);
  }

  /** Nothing came of it in time. */
  private guard(ms: number): void {
    this.d.clearTimer(this.guardTimer);
    this.guardTimer = this.d.setTimer(() => { if (this.ws) { this.drop(1000); this.lost(0); } }, ms);
  }

  private lost(code: number): void {
    this.d.clearTimer(this.guardTimer);
    if (this.info.phase === 'exited' || this.info.phase === 'failed' || this.info.phase === 'closed') return;
    const attempts = this.info.attempts + 1;
    this.skipping = this.catchingUp = false;
    // A shell is at its prompt as it was. Typed at anything else, it was meant for a screen that is about to change: then it is said that it was not taken.
    this.keeping ||= !!this.o.typeAhead && this.doubted;
    const refused = !this.keeping && this.heldBytes > 0;
    if (!this.keeping) { this.held = []; this.heldBytes = 0; }
    const restarting = code === RESTARTING || (this.info.restarting && attempts < 12);
    this.set({ phase: 'retrying', attempts, restarting, ...(refused ? { refused } : {}) });
    const base = restarting ? 250 : Math.min(8000, 400 * 2 ** Math.min(attempts - 1, 5));
    this.retryIn(base * (0.75 + this.d.random() * 0.5));
  }
  private retryIn(ms: number): void { this.retryTimer = this.d.setTimer(() => { if (this.o.away?.()) this.retryIn(1000); else this.connect(); }, ms); }

  private drop(code: number): void {
    const ws = this.ws;
    this.ws = undefined;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(code); } catch { /* already gone */ } }
  }

  private clearTimers(): void { this.d.clearTimer(this.retryTimer); this.d.clearTimer(this.guardTimer); }

  /* ------------------------------------------------------------------ frames */

  private output(data: Uint8Array): void {
    const first = this.first;
    let bytes = data;
    if (first) {
      this.first = false;
      this.d.clearTimer(this.guardTimer);
      bytes = new Uint8Array(REPAINT.length + data.length);
      bytes.set(REPAINT);
      bytes.set(data, REPAINT.length);
    }
    const n = bytes.length;
    this.pending += n;
    this.o.sink.write(bytes, first, () => {
      this.pending -= n;
      if (this.skipping && this.pending < CAUGHT_UP) { this.skipping = false; this.catchingUp = true; this.connect(); }
    });
    if (first) {
      this.catchingUp = false;
      this.set({ phase: 'live', attempts: 0, restarting: false, painted: true, refused: false, message: undefined });
      this.keeping = false;
      this.flush();
    }
    // A program that prints faster than this browser can draw. Whatever was missed is in the next screen.
    if (this.pending > BEHIND && !this.skipping) { this.skipping = true; this.drop(1000); }
  }

  private control(raw: string): void {
    let m: { t?: unknown; cols?: unknown; rows?: unknown; code?: unknown; message?: unknown } | null;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'size' && Number.isInteger(m.cols) && Number.isInteger(m.rows)) this.serverSize(m.cols as number, m.rows as number);
    else if (m.t === 'exit') this.set({ phase: 'exited', code: typeof m.code === 'number' ? m.code : null, refused: false });
    else if (m.t === 'error') this.failed(typeof m.message === 'string' ? m.message : '');
  }

  private failed(message: string): void {
    this.drop(1000);
    this.set({ message });
    // Right after a restart the server may not know its sessions and shells yet.
    if (this.info.painted && this.info.attempts < 5) { this.lost(0); return; }
    this.clearTimers();
    this.set({ phase: 'failed' });
  }

  /* -------------------------------------------------------------------- size */

  private sendSize(): void {
    if (!this.want || !this.isOpen) return;
    const key = `${this.want.cols}x${this.want.rows}`;
    if (key === this.sentKey && !this.overruled) return;
    this.sentKey = key;
    this.overruled = false;
    this.echoes.push(key);
    if (this.echoes.length > 32) this.echoes.shift();
    this.ws!.send(JSON.stringify({ t: 'resize', cols: this.want.cols, rows: this.want.rows }));
  }

  private serverSize(cols: number, rows: number): void {
    if (cols < 1 || rows < 1 || cols > 1000 || rows > 1000) return;
    const key = `${cols}x${rows}`, i = this.echoes.lastIndexOf(key);
    if (i >= 0) {
      this.echoes.splice(0, i + 1);
      if (this.echoes.length) return; // an answer to an earlier step of the same drag
    }
    this.overruled = !!this.want && key !== `${this.want.cols}x${this.want.rows}`;
    this.o.sink.size(cols, rows);
  }

  private flush(): void {
    const held = this.held;
    this.held = []; this.heldBytes = 0;
    for (const b of held) this.sendBytes(b);
  }
  private sendBytes(b: Uint8Array): void { for (let at = 0; at < b.length; at += CHUNK) this.ws!.send(b.slice(at, at + CHUNK)); }

  private set(p: Partial<TermInfo>): void {
    const was = this.info.phase, next = { ...this.info, ...p };
    if ((next.phase === 'live') !== (was === 'live')) next.since = this.d.now();
    this.info = next;
    for (const l of [...this.listeners]) l(next);
  }
}
