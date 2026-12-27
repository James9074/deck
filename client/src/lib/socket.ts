// One JSON socket per host, with ref-counted subscriptions that survive reconnects. Server restarts (close code 1012) are routine,
// as every update is one: reconnect fast and quietly, and replay every subscription.
//
// A connection that died while the machine slept or changed networks looks open and takes in whatever is sent. So it is asked now and then,
// and at once after a wake, and one that does not answer is let go of without waiting for its end: the browser takes a minute over that.

import type { BuildId, Channel, ClientMsg, ServerMsg } from '@shared/types.ts';
import { cleanMessage } from './clean.ts';

export type LinkState = 'connecting' | 'open' | 'retrying' | 'closed';
/** `checking`: it may be gone, and is being asked. */
export interface LinkInfo { state: LinkState; since: number; restarting: boolean; attempts: number; checking?: boolean }

type Payload = Exclude<ServerMsg, { t: 'hello' } | { t: 'pong' }>;
export type Handler = (m: Payload) => void;
interface Sub { id: string; ch: Channel; key: string; handlers: Set<Handler>; last: Payload[] }

export interface SocketDeps { make?: (url: string) => WebSocket; now?: () => number; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout }

const PING_MS = 10_000, ANSWER_MS = 20_000; // a slow line may be busy with something large
const CHECK_MS = 3000, CHECK_MOST_MS = 10_000; // after a wake, or three times the last round trip
const OPEN_MS = 15_000, REOPEN_MS = 3000; // while it restarts: Chromium opens one at a time, so one that hangs at a hub that has just left holds up all the others
// After a dozen that failed, all of a page's together, Chromium holds new connections back for seconds (measured): so not many tries, rather than quick ones.
const SOON = [500, 500, 500, 700, 800, 1000, 1200, 1500], RESTART_MS = 30_000;

export class HostSocket {
  readonly host: string;
  info: LinkInfo;
  build?: BuildId;
  private ws?: WebSocket;
  private subs = new Map<string, Sub>();
  private byId = new Map<string, Sub>();
  private timer?: ReturnType<typeof setTimeout>; // the next attempt, or the end of this one
  private pingTimer?: ReturnType<typeof setTimeout>;
  private answerTimer?: ReturnType<typeof setTimeout>;
  private patience = 0; // how long the answer may take; 0: nothing has been asked
  private asked = 0;
  private trip = 0;
  private n = 0;
  private stopped = false;
  private resting: ((ch: Channel) => boolean) | null = null; // nobody looks: what is still wanted
  private listeners = new Set<(i: LinkInfo) => void>();
  private helloListeners = new Set<(b: BuildId, host: string) => void>();
  private d: Required<SocketDeps>;
  private url: string;

  constructor(host: string, url: string, deps: SocketDeps = {}) {
    this.host = host;
    this.url = url;
    this.d = {
      make: deps.make ?? (u => new WebSocket(u)), now: deps.now ?? Date.now,
      setTimer: deps.setTimer ?? ((f: any, ms?: number) => setTimeout(f, ms)) as any, clearTimer: deps.clearTimer ?? ((t: any) => clearTimeout(t)) as any,
    };
    this.info = { state: 'connecting', since: this.d.now(), restarting: false, attempts: 0 };
  }

  start(): void { this.stopped = false; this.connect(); }
  stop(): void { this.stopped = true; this.drop(1000); this.d.clearTimer(this.timer as any); this.set({ state: 'closed', checking: false }); }
  /** The machine woke up, the network changed, or the tab is looked at again: make sure, and do not wait. An attempt under way has its own deadline. */
  nudge(): void {
    if (this.stopped) return;
    if (this.info.state === 'open') {
      this.set({ checking: true });
      this.ask(Math.min(CHECK_MOST_MS, Math.max(CHECK_MS, 3 * this.trip)));
    } else if (!this.ws) { this.d.clearTimer(this.timer as any); this.connect(); }
  }
  /** Nobody looks: only what `keep` says goes on coming. With nothing left to come, the connection is left alone too. */
  rest(keep: (ch: Channel) => boolean): void {
    if (this.stopped || this.resting) return;
    this.resting = keep;
    for (const s of this.subs.values()) if (!keep(s.ch)) this.send({ t: 'unsub', id: s.id });
    if ([...this.subs.values()].some(s => keep(s.ch))) return;
    this.d.clearTimer(this.pingTimer as any);
    this.expect(0);
  }
  /** Looked at again: everything as it is now. A connection that ended meanwhile has as long to come back as any other. */
  wake(): void {
    const keep = this.resting;
    this.resting = null;
    if (keep && this.info.state === 'open') {
      for (const s of this.subs.values()) if (!keep(s.ch)) { s.last = []; this.send({ t: 'sub', id: s.id, ch: s.ch }); }
      this.schedulePing();
    } else if (keep && this.info.state !== 'closed') { this.info = { ...this.info, since: this.d.now() }; this.set({}); }
    this.nudge();
  }
  onLink(cb: (i: LinkInfo) => void): () => void { this.listeners.add(cb); cb(this.info); return () => { this.listeners.delete(cb); }; }
  onHello(cb: (b: BuildId, host: string) => void): () => void { this.helloListeners.add(cb); if (this.build) cb(this.build, this.host); return () => { this.helloListeners.delete(cb); }; }

  /** Subscribing twice to the same channel shares one server subscription; late joiners get the latest state at once. */
  subscribe(ch: Channel, cb: Handler): () => void {
    const key = JSON.stringify(ch);
    let s = this.subs.get(key);
    if (!s) {
      s = { id: `s${++this.n}`, ch, key, handlers: new Set(), last: [] };
      this.subs.set(key, s); this.byId.set(s.id, s);
      if (this.resting?.(ch) !== false) this.send({ t: 'sub', id: s.id, ch });
    } else for (const m of s.last) told(cb, m);
    s.handlers.add(cb);
    return () => {
      const x = this.subs.get(key);
      if (!x || !x.handlers.delete(cb) || x.handlers.size) return;
      // linger briefly: moving a pane unsubscribes and resubscribes within a frame or two
      this.d.setTimer((() => { if (this.subs.get(key) === x && !x.handlers.size) { this.subs.delete(key); this.byId.delete(x.id); this.send({ t: 'unsub', id: x.id }); } }) as any, 1500);
    };
  }

  private connect(): void {
    this.set({ state: this.info.attempts ? 'retrying' : 'connecting' });
    let ws: WebSocket;
    try { ws = this.d.make(this.url); } catch { this.retry(false); return; }
    this.ws = ws;
    ws.onopen = () => {
      this.d.clearTimer(this.timer as any);
      this.set({ state: 'open', restarting: false, attempts: 0 });
      for (const s of this.subs.values()) { s.last = []; if (this.resting?.(s.ch) !== false) this.send({ t: 'sub', id: s.id, ch: s.ch }); }
      this.schedulePing();
    };
    ws.onmessage = ev => { this.expect(this.patience); this.receive(String(ev.data)); };
    ws.onclose = ev => { this.drop(); this.retry(ev.code === 1012); };
    ws.onerror = () => {};
    this.timer = this.d.setTimer((() => { this.drop(4000); this.retry(false); }) as any, this.info.restarting && this.d.now() - this.info.since < 10_000 ? REOPEN_MS : OPEN_MS) as any;
  }
  /** Nothing that comes of it counts any more. */
  private drop(code?: number): void {
    const ws = this.ws;
    this.ws = undefined;
    for (const t of [this.timer, this.pingTimer]) this.d.clearTimer(t as any);
    this.expect(0);
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    if (code !== undefined) try { ws.close(code); } catch { /* it is closing */ }
  }
  private retry(restarting: boolean, now = false): void {
    if (this.stopped) return;
    const attempts = this.info.attempts + 1;
    this.set({ state: 'retrying', restarting: restarting || (this.info.restarting && this.d.now() - this.info.since < RESTART_MS), attempts, checking: false });
    if (now) { this.connect(); return; }
    if (this.resting && ![...this.subs.values()].some(s => this.resting!(s.ch))) return; // it can wait
    const base = this.info.restarting ? SOON[attempts - 1] ?? 2000 : Math.min(15_000, 400 * 2 ** Math.min(attempts - 1, 6));
    this.timer = this.d.setTimer((() => this.connect()) as any, base * (0.75 + Math.random() * 0.5)) as any;
  }
  private schedulePing(): void {
    this.d.clearTimer(this.pingTimer as any);
    this.pingTimer = this.d.setTimer((() => { this.ask(ANSWER_MS); this.schedulePing(); }) as any, PING_MS) as any;
  }
  /** An answer within `ms`, or it is gone. A tab in the background has slow timers, so it is not the clock that decides. */
  private ask(ms: number): void {
    if (this.patience && ms >= this.patience) return; // it has been asked, and has its time
    this.asked = this.d.now();
    this.expect(ms);
    this.send({ t: 'ping', at: this.asked });
  }
  /** Whatever comes gives it as long again: on a slow line the answer waits behind it. It is no answer, as it may have been on its way for long. */
  private expect(ms: number): void {
    this.d.clearTimer(this.answerTimer as any);
    this.patience = ms;
    if (ms) this.answerTimer = this.d.setTimer((() => { this.drop(4000); this.retry(false, true); }) as any, ms) as any;
  }
  private send(m: ClientMsg): void { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m)); }
  private set(p: Partial<LinkInfo>): void {
    const state = p.state ?? this.info.state, was = this.info.state;
    const down = (s: LinkState) => s !== 'open';
    this.info = { ...this.info, ...p, since: down(state) && down(was) ? this.info.since : state === was ? this.info.since : this.d.now() };
    for (const l of [...this.listeners]) l(this.info);
  }
  private receive(raw: string): void {
    let m: ServerMsg | null;
    try { m = cleanMessage(JSON.parse(raw), this.host); } catch { return; }
    if (!m) return;
    if (m.t === 'pong') {
      if (m.at !== this.asked || !this.patience) return;
      this.trip = Math.max(0, Math.min(CHECK_MOST_MS, this.d.now() - m.at));
      this.expect(0);
      if (this.info.checking) this.set({ checking: false });
      return;
    }
    if (m.t === 'hello') { this.build = m.build; for (const l of [...this.helloListeners]) l(m.build, this.host); return; }
    if ('id' in m && m.id) { const s = this.byId.get(m.id); if (s) this.deliver(s, m); return; }
    for (const s of this.subs.values()) if (s.ch.c === m.t) this.deliver(s, m);
  }
  private deliver(s: Sub, m: Payload): void {
    // what a late joiner needs: the latest snapshot, plus transcript deltas since the page
    if (m.t === 'delta') { s.last.push(m); if (s.last.length > 400) s.last.splice(1, s.last.length - 400); }
    else if (m.t !== 'error') s.last = [m];
    for (const h of [...s.handlers]) told(h, m);
  }
}
/** One that cannot cope with a message keeps it from nobody else. */
function told(h: Handler, m: Payload): void { try { h(m); } catch (e) { console.error(e); } }

export const socketUrl = (host: string, loc: Pick<Location, 'protocol' | 'host'> = location): string => `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/ws/h/${encodeURIComponent(host)}`;
export const termUrl = (host: string, kind: 'attach' | 'shell', id: string, loc: Pick<Location, 'protocol' | 'host'> = location): string => `${socketUrl(host, loc)}/term/${kind}/${encodeURIComponent(id)}`;
