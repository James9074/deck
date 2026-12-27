import { spawn } from 'node:child_process';
import { chmodSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import type { Terminal as TerminalType } from '@xterm/headless';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Item, LivePrompt, LiveState, Segment, SendRequest, SendResult, SessionSummary, TranscriptDelta } from '../../shared/types.ts';
import type { Config, HistoryService, LiveService, Log, RegistryService } from '../../server/services.ts';
import { chooseEffort } from '../../server/claude/choose.ts';
import { chunks, createLive, isCommand, lastNumber, mention, planMessage, planShell, readAnswerRequest, readSendRequest } from '../../server/claude/live.ts';
import type { LiveOptions, Step } from '../../server/claude/live.ts';
import { TIMING, createAttachManager } from '../../server/claude/attach.ts';
import type { Attachment, PtyLike, Target } from '../../server/claude/attach.ts';
import { childEnv, resolveBin } from '../../server/claude/env.ts';
import { parseScreen } from '../../server/claude/tui.ts';

const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as { Terminal: typeof TerminalType };
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
async function until(what: string, fn: () => unknown, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !fn();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(5); }
}

/* ------------------------------------------------------------ a pretend TUI */

const E = '\x1b[';
const orange = (s: string): string => `${E}38;2;215;119;87m${s}${E}39m`;
const IMAGES = new Set<string>();

/** As the TUI wraps (measured): at spaces, which are dropped; a word too long for a row starts in the rest of this one if that saves a row. */
function wrap(text: string, width: number): string[] {
  const rows = [''];
  text.split(' ').forEach((word, i) => {
    const last = rows.length - 1;
    if (i > 0 && rows[last]!.length < width) rows[last] += ' ';
    else if (i > 0 && word) rows.push('');
    let room = width - rows.at(-1)!.length;
    if (word.length > room && rows.at(-1)!.trim()) {
      if (word.length <= width || Math.floor((word.length - 1) / width) < 1 + Math.floor((word.length - room - 1) / width)) { rows.push(''); room = width; }
    }
    for (let w = word; w;) { rows[rows.length - 1] += w.slice(0, room); w = w.slice(room); room = width; if (w) rows.push(''); }
  });
  return rows.map((r, i) => (i < rows.length - 1 ? r.trimEnd() : r));
}

interface FakePrompt { title: string; body: string; options: string[]; note?: () => string; onPick?: (n: number) => void }

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Behaves like the measured TUI where it matters: one stash, shell mode, menus, pastes, queueing, prompts that take Enter and digits. */
class FakeTui implements PtyLike {
  cols: number; rows: number;
  box = ''; mode: 'message' | 'shell' = 'message'; stash: string | undefined; stashMode: 'message' | 'shell' = 'message';
  busy = false; takesAfter = 0; queue: { mode: string; text: string }[] = []; sent: { mode: string; text: string }[] = [];
  prompt: FakePrompt | undefined; current = 1; view: 'session' | 'agents' | 'other' = 'session';
  name = 'my session'; counter = 0; transcript: string[] = []; header = true;
  commands = ['/compact', '/context', '/code-review'];
  writes: string[] = []; picked: number[] = []; rewound = 0; lastEsc = 0; killed = false; interrupted = 0; newSessions: string[] = [];
  // ways to misbehave
  streaming = false; // busy without a spinner
  ignore = new Set<string>(); // keys without effect
  mangle: (s: string) => string = s => s;
  onText: (() => void) | undefined;
  clearsOnEnter = true;
  lag = 0; // it reads this much later, and then all there is at once
  breaks = 0; // so many Enters become line breaks
  private inbox: string[] = [];
  private reader: NodeJS.Timeout | undefined;
  latency = 1;
  notice = ''; // at the right edge above the box
  todo: string[] = []; // Claude's list, by itself above the box: a menu is then above it (measured)
  beside = ''; // after the mode line
  folder: { path: string; picked: 'no' | 'yes'; more?: string; now?: boolean } | undefined; // asked about before it starts
  slides = false; slider = false; level = 1; chosen: string[] = []; // /effort opens its menu
  strictMarks = false; // Enter does nothing while the text has direction marks, which are not shown (measured)
  private dataCbs = new Set<(d: string) => void>();
  private exitCbs = new Set<(e: { exitCode: number }) => void>();
  private timer: NodeJS.Timeout | undefined;

  constructor(cols: number, rows: number) { this.cols = cols; this.rows = rows; setTimeout(() => { this.say(`${E}?1049h${E}?2004h`); this.render(); }, 1); }

  onData(cb: (d: string) => void): void { this.dataCbs.add(cb); }
  onExit(cb: (e: { exitCode: number }) => void): void { this.exitCbs.add(cb); }
  resize(c: number, r: number): void { this.cols = c; this.rows = r; this.paintSoon(); }
  kill(): void { this.killed = true; clearTimeout(this.timer); this.dataCbs.clear(); }
  exit(code: number, text = ''): void { if (text) this.say(`${E}?1049l\r\n${text}\r\n`); clearTimeout(this.timer); for (const cb of this.exitCbs) cb({ exitCode: code }); this.dataCbs.clear(); }
  say(d: string): void { for (const cb of [...this.dataCbs]) cb(d); }
  paintSoon(): void { this.timer ??= setTimeout(() => { this.timer = undefined; this.render(); }, this.latency); }
  ask(p: FakePrompt): void { this.prompt = p; this.current = 1; this.paintSoon(); }

  get menu(): string[] {
    if (this.mode === 'message' && /^\/\S*$/.test(this.box)) return this.commands.filter(c => c.includes(this.box.slice(1))).sort((a, b) => Number(b.startsWith(this.box)) - Number(a.startsWith(this.box)));
    if (/(^|\s)@\S+$/.test(this.box)) return ['+ harbor/', '+ harbors/'];
    return [];
  }

  write(data: string): void {
    this.writes.push(data);
    if (this.ignore.has(data)) return;
    if (!this.lag) { this.take(data); return; }
    this.inbox.push(data);
    this.reader ??= setTimeout(() => { // text and Enter in one read is a paste with a line break (measured)
      this.reader = undefined;
      const all = this.inbox.splice(0), plain = all.every(x => x === '\r' || !/[\x00-\x1f\x7f]/.test(x));
      if (all.length > 1 && plain) this.take(all.join('').replace(/\r/g, '\n')); else for (const x of all) this.take(x);
    }, this.lag);
  }
  private take(data: string): void {
    if (this.view === 'agents') { if (data === '\r') { this.newSessions.push(this.box); this.box = ''; } else this.box += data; this.paintSoon(); return; }
    if (this.folder) {
      if (data === '\x1b[B' || data === '\x1b[A') this.folder.picked = this.folder.picked === 'no' ? 'yes' : 'no'; else if (data === '\r') { if (this.folder.picked === 'no') { this.exit(1, 'not trusted'); return; } this.folder = undefined; }
      this.paintSoon();
      return;
    }
    if (this.slider) {
      if (data === '\x1b') this.slider = false; else if (data === 's') { this.chosen.push(LEVELS[this.level]!); this.slider = false; } else if (data === '\x1b[C') this.level = Math.min(4, this.level + 1); else if (data === '\x1b[D') this.level = Math.max(0, this.level - 1);
      this.paintSoon();
      return;
    }
    if (this.prompt) {
      if (/^[1-9]$/.test(data) && Number(data) <= this.prompt.options.length) this.pick(Number(data));
      else if (data === '\r') this.pick(this.current);
      else if (data === '\x1b') { this.prompt = undefined; }
      this.paintSoon();
      return;
    }
    const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
    if (paste) this.paste(paste[1]!);
    else if (data === '\x13') {
      if (this.box) { this.stash = this.box; this.stashMode = this.mode; this.box = ''; this.mode = 'message'; } else if (this.stash !== undefined) { this.box = this.stash; this.mode = this.stashMode; this.stash = undefined; }
    } else if (data === '\x15') this.box = this.box.includes('\n') ? this.box.slice(0, this.box.lastIndexOf('\n')) : '';
    else if (data === '\x7f') { if (!this.box) this.mode = 'message'; else this.box = [...this.box].slice(0, -1).join(''); }
    else if (data === '\x18\x13' && this.takesAfter) { const ms = this.takesAfter; this.takesAfter = 0; setTimeout(() => { if (ms < Infinity) this.sent.push(...this.queue.splice(0)); this.paintSoon(); }, Math.min(ms, 1e6)).unref(); } // it moves a command to the background first
    else if (data === '\x18\x13') { // sends the queue, and what is in the box; a stash stays where it is
      this.sent.push(...this.queue.splice(0));
      if (this.box) { this.sent.push({ mode: this.mode, text: this.box }); this.box = ''; }
    }
    else if (data === '\x1b') { const now = Date.now(); if (now - this.lastEsc < 1500) this.rewound++; this.lastEsc = now; if (this.busy) { this.busy = false; this.interrupted++; } }
    else if (data === '\x1b[D') { if (!this.box) { this.view = 'agents'; } }
    else if (data === '\r') this.enter();
    else this.text(data);
    this.paintSoon();
  }

  private text(data: string): void {
    if (data.startsWith('\x1b')) return; // a key without a meaning here
    const s = this.mangle(data);
    if (s.length > 800) { this.box += `[Pasted text #${++this.counter}]`; return; }
    if (s === '!' && !this.box && this.mode === 'message') { this.mode = 'shell'; return; }
    if (s === '?' && !this.box) return;
    this.box += s;
    this.onText?.();
  }
  private paste(t: string): void {
    if (IMAGES.has(t)) this.box += `[Image #${++this.counter}]`;
    else if (t.length > 800 || t.split('\n').length > 4) this.box += `[Pasted text #${++this.counter} +${t.split('\n').length - 1} lines]`;
    else if (!this.box && t.startsWith('!')) { this.mode = 'shell'; this.box = t.slice(1); } else this.box += t;
  }
  private enter(): void {
    if (this.breaks > 0) { this.breaks--; this.box += '\n'; return; }
    if (this.strictMarks && /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(this.box)) return;
    if (this.box.endsWith('\\')) { this.box = `${this.box.slice(0, -1)}\n`; return; }
    const menu = this.menu;
    if (menu.length && this.box.startsWith('/')) this.box = menu[0]!.split(' ')[0]!;
    else if (menu.length) { this.box = this.box.replace(/@\S+$/, `@${menu[0]!.slice(2)} `); return; } // picks the entry instead of sending
    if (!this.box || !this.clearsOnEnter) return;
    if (this.slides && this.box === '/effort') { this.box = ''; this.slider = true; return; }
    const m = { mode: this.mode, text: this.box };
    if (this.busy) this.queue.push(m); else this.sent.push(m);
    this.box = '';
    this.mode = 'message';
    if (this.stash !== undefined) { this.box = this.stash; this.mode = this.stashMode; this.stash = undefined; }
  }
  private pick(n: number): void { const p = this.prompt!; this.prompt = undefined; this.picked.push(n); p.onPick?.(n); }

  /** The first piece of a frame. */
  half(): void { this.say(`${E}H${E}2J  some words of a reply`); }
  render(): void {
    const { cols, rows } = this, rule = (label?: string): string => (label ? '─'.repeat(cols - label.length - 3) + ` ${label} ─` : '─'.repeat(cols));
    const top: string[] = this.header ? ['', ` ${orange('▐▛███▛█')}   ${E}1mClaude Code${E}22m v2.1.330`, `${orange('▝▜██████▀')}  Haiku 5.5 · Claude Plan`, ` ${orange('▝▝   ▝▝')}   ~/dev`, ''] : [];
    const tail: string[] = [];
    let cursor: [number, number] = [2, 0];
    if (this.folder) {
      const { path, picked, more, now } = this.folder;
      top.splice(0, top.length);
      if (now) tail.push(rule(), ' Trust this folder?', ` ${path}`, '', ' This is your home folder, so Yes lasts for this session only.', ...wrap('Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions', cols - 2).map(l => ` ${l}`), '', ` ${picked === 'no' ? '❯' : ' '} No, exit`, ` ${picked === 'yes' ? '❯' : ' '} Yes, I trust this folder`, '', ' enter to confirm · esc to cancel');
      else       tail.push(rule(), ' Accessing workspace:', '', ` ${path}`, '', ...wrap('Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what\'s in this folder first.', cols - 2).map(l => ` ${l}`), '',
        ...wrap('Claude Code\'ll be able to read, edit, and execute files here. This is your home folder, so Yes lasts for this session only.', cols - 2).map(l => ` ${l}`), '', ...(more ? [` ${more}`] : []), ' Security guide', '', ` ${picked === 'no' ? '❯' : ' '} No, exit`, ` ${picked === 'yes' ? '❯' : ' '} Yes, I trust this folder`, '', ' Enter to confirm · Esc to cancel');
      cursor = [1, rows - (picked === 'no' ? 4 : 3)];
    } else if (this.view === 'other') tail.push('Something nobody has seen before');
    else if (this.view === 'agents') {
      tail.push(`${E}2m${rule()}${E}22m`, this.box ? `❯ ${this.box}` : '❯ describe a task for a new session', `${E}2m${rule()}${E}22m`, '  enter to return · space to reply · ctrl+x to remove');
      top.splice(0, top.length);
      cursor = [2 + this.box.length, rows - 3];
    } else if (this.slider) {
      const at = [0, 10, 20, 29, 40][this.level]!, pad = ' '.repeat(10);
      tail.push('▔'.repeat(cols), '  Effort', '', pad + 'Faster                             Smarter', `${pad}${'─'.repeat(at)}▲${'─'.repeat(41 - at)}      Ultracode  off`, `${pad}low     medium     high     xhigh      max      Tab to toggle`, '', '  ←/→ to adjust · s to use this session only · Enter to save · Esc to cancel');
      cursor = [1, rows - 1];
    } else if (this.prompt) {
      const p = this.prompt;
      tail.push(rule(), ` ${p.title}`, '╌'.repeat(cols), ` ${p.body}`, '╌'.repeat(cols), ...(p.note ? [` ${p.note()}`, ''] : []), ' Do you want to proceed?', ...p.options.map((o, i) => ` ${i + 1 === this.current ? '❯' : ' '} ${i + 1}. ${o}`), '', ' Esc to cancel · Tab to amend', ...(this.name ? [rule(this.name)] : [])); // a session without a name draws no rule below
      cursor = [1, rows - (this.name ? 3 : 2) - p.options.length + this.current - 1];
    } else {
      const wrapped = this.box.split('\n').flatMap(l => wrap(l, cols - 4));
      const max = Math.max(3, Math.floor(rows / 3)), above = Math.max(0, wrapped.length - max), shown = wrapped.slice(above);
      const menu = this.menu;
      if (this.queue.length) { for (const q of this.queue) tail.push(`${E}48;2;55;55;55m❯ ${q.text.slice(0, cols - 4)}${E}49m`); tail.push(`${E}38;2;153;153;153m  ⎿  Queued · ctrl+x ctrl+s to send now${E}39m`, ''); }
      if (this.busy && !this.streaming) tail.push(`${E}38;2;215;119;87m✶ Working… ${E}39m(3s)`, '');
      const entries = menu.map((m, i) => `${E}38;2;153;153;153m  ${i === 0 ? '❯' : ' '} ${m}${E}39m`), list = this.todo.length ? [`  ${E}38;2;153;153;153m0/${this.todo.length} tasks done${E}39m`, ...this.todo.map(t => `  ◻ ${t}`)] : [];
      if (menu.length && list.length) tail.push(...entries, '', ...list, '');
      else if (menu.length) tail.push(...entries);
      else {
        tail.push(...list);
        const mark = this.stash !== undefined ? 'draft stashed' : '', room = cols - 4 - (mark ? mark.length + 3 : 0);
        const n = this.notice.length > room ? (room > 8 ? `${this.notice.slice(0, room - 1)}…` : '') : this.notice;
        const h = [n, mark].filter(Boolean).join(' · ');
        tail.push(h ? ' '.repeat(cols - h.length - 2) + h : '');
      }
      const label = ` ${this.name} ─`;
      tail.push(above ? `─── ↑ ${above} more ${'─'.repeat(cols - 13 - String(above).length - label.length)}${label}` : rule(this.name));
      tail.push(...shown.map((l, i) => (i === 0 && (!above || this.mode === 'shell') ? `${this.mode === 'shell' ? '!' : '❯'}\u00a0${l}` : `  ${l}`)), rule());
      const small = rows < 12; // then nothing is drawn below the box (measured)
      if (!small) tail.push('  status', '', this.mode === 'shell' ? '  ! for shell mode' : `  ⏸ manual mode on${this.beside}${this.busy && !this.box ? ' · esc to interrupt' : ''}`);
      cursor = [2 + [...shown.at(-1)!].length, rows - (small ? 2 : 5)];
    }
    top.push(...this.transcript.slice(0, Math.max(0, rows - top.length - tail.length)));
    const body = [...top, ...Array<string>(Math.max(0, rows - top.length - tail.length)).fill(''), ...tail].slice(-rows);
    this.say(`${E}H${E}2J` + body.map((l, i) => `${E}${i + 1};1H${l}`).join('') + `${E}${cursor[1] + 1};${cursor[0] + 1}H`);
  }
}

/* ------------------------------------------------------------------ the rest */

const SID = '1a2b3c4d-0000-4000-8000-000000000001';
const other = (n: number): string => `0000000${n}-0a5b-4b83-ba6f-e2862d77bf2d`;
const summary = (sid: string, o: Partial<SessionSummary> = {}): SessionSummary => ({
  sid, shortId: sid.slice(0, 8), host: 'h', kind: 'background', name: 'my session', cwd: '/work', cwdDisplay: '/work', state: 'idle', line: '', startedAt: 0, updatedAt: 0,
  agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, ...o,
});

function setup(o: { sessions?: SessionSummary[]; items?: Item[]; live?: LiveOptions; history?: boolean } = {}) {
  const sessions = new Map((o.sessions ?? [summary(SID)]).map(s => [s.sid, s]));
  const cbs = new Set<(a: SessionSummary[]) => void>();
  const registry: RegistryService & { refreshed: number; set(s: SessionSummary | string): void; next: SessionSummary | undefined } = {
    refreshed: 0, next: undefined, start: async () => {}, stop() {}, list: () => [...sessions.values()], get: sid => sessions.get(sid), annotate() {},
    async refresh() { registry.refreshed++; if (registry.next) { sessions.set(registry.next.sid, registry.next); registry.next = undefined; } await sleep(1); },
    onChange(cb) { cbs.add(cb); return () => { cbs.delete(cb); }; },
    set(s) { if (typeof s === 'string') sessions.delete(s); else sessions.set(s.sid, s); for (const cb of cbs) cb([...sessions.values()]); },
  };
  const deltas = new Set<(d: TranscriptDelta) => void>(), recorded: Item[] = [];
  const history = {
    page: async () => { if (o.history === false) throw new Error('no'); return { source: { sid: SID }, items: [...(o.items ?? []), ...recorded], hasEarlier: false, rev: 1 }; },
    subscribe: async (_s: unknown, cb: (d: TranscriptDelta) => void) => { if (o.history === false) throw new Error('no'); deltas.add(cb); return { page: { source: { sid: SID }, items: [], hasEarlier: false, rev: 1 }, unsub: () => { deltas.delete(cb); } }; },
  } as unknown as HistoryService;
  const tuis: FakeTui[] = [], targets: Target[] = [];
  let prepare: (t: FakeTui, n: number) => void = () => {};
  const problems: unknown[] = [];
  const log: Log = { info() {}, warn(m, e) { problems.push([m, e]); }, error(m, e) { problems.push([m, e]); } };
  const { timing, ...more } = o.live ?? {};
  const live = createLive({ home: tmpdir(), claudeBin: 'claude' } as Config, log, registry, history, {
    spawn: (t, c, r) => { targets.push(t); const tui = new FakeTui(c, r); tuis.push(tui); prepare(tui, tuis.length); return tui; },
    timing: {
      evaluateMs: 2, pollMs: 4, idleMs: 60_000, backoffMs: 10, backoffMaxMs: 40, awayMs: 20, readyMs: 1500, settleMs: 8, settleFreshMs: 8, freshMs: 1, stashMs: 400, echoMs: 400, lateMs: 1200, glyphMs: 400,
      menuMs: 400, imageMs: 500, imageTextMs: 60, enterGapMs: 4, acceptMs: 500, recordMs: 900, queueMs: 150, nowMs: 400, takeMs: 900, answerMs: 400, interruptMs: 400, emitMs: 3, halfMs: 30, otherMs: 30, unknownMs: 60, ...timing,
    }, ...more,
  });
  opened.push(live);
  return {
    live, registry, tuis, targets, problems, get tui() { return tuis.at(-1)!; },
    prepare(fn: (t: FakeTui, n: number) => void) { prepare = fn; },
    transcript(items: Item[]) { recorded.push(...items); for (const cb of deltas) cb({ source: { sid: SID }, rev: 2, upsert: items }); },
    send: (segments: Segment[] | string, x: Partial<SendRequest> = {}, sid = SID): Promise<SendResult> =>
      live.send(sid, { mode: 'message', clientId: 'c', segments: typeof segments === 'string' ? [{ t: 'text', text: segments }] : segments, ...x }),
    /** Attach and wait until the session can be used. */
    async ready(sid = SID): Promise<() => LiveState> {
      let state = live.state(sid);
      live.subscribe(sid, s => { state = s; });
      await until('ready', () => state.attach === 'ready' && (state.box || state.prompt));
      return () => state;
    },
  };
}
const opened: LiveService[] = [];
afterAll(async () => { await Promise.all(opened.map(l => l.stop())); });

let dir = '', imgA = '', imgB = '', notImage = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'deck live '));
  imgA = join(dir, 'a b.png'); imgB = join(dir, 'c.png'); notImage = join(dir, 'text.png');
  for (const f of [imgA, imgB, notImage]) writeFileSync(f, 'x');
  IMAGES.add(imgA).add(imgB);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const texts = (t: FakeTui): string[] => t.sent.map(s => s.text);
const enters = (t: FakeTui): number => t.writes.filter(w => w === '\r').length;
const permission = (o: Partial<FakePrompt> = {}): FakePrompt => ({ title: 'Bash command', body: 'touch x', options: ['Yes', 'Yes, and always allow this', 'No'], ...o });
const pick = (p: LivePrompt, digit: string): { sig: string; digit: string; label: string } => ({ sig: p.sig, digit, label: p.options.find(o => o.digit === digit)!.label });

/* ------------------------------------------------------------------ planning */

describe('planning', () => {
  const plan = (segments: Segment[]): Step[] => planMessage(segments);

  it('types in pieces that never look like a key', () => {
    expect(chunks('')).toEqual([]);
    expect(chunks('ab')).toEqual(['ab']);
    expect(chunks('x'.repeat(641)).map(c => c.length)).toEqual([320, 319, 2]);
    const s = `${'😀'.repeat(400)}!`;
    expect(chunks(s).join('')).toBe(s);
    for (const c of chunks(s)) { expect(c.length).toBeLessThanOrEqual(321); expect([...c].length).toBeGreaterThan(1); }
  });

  it('strips keys from typed text', () => {
    expect(plan([{ t: 'text', text: 'a\x1b[201~b\tc\r\nd\x03\u009be' }])).toEqual([{ k: 'type', text: 'a[201~b  c\nde' }]);
  });

  it('leaves direction marks out: with one in the box Enter does nothing', () => {
    const marks = '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
    expect(plan([{ t: 'text', text: `a${marks}b` }, { t: 'paste', text: 'c\u200ed' }])).toEqual([{ k: 'type', text: 'abcd' }]);
    expect(plan([{ t: 'text', text: '\u200e!ls' }])).toEqual([{ k: 'type', text: ' !ls' }]);
    expect(plan([{ t: 'text', text: '\u200f/compact now' }])).toEqual([{ k: 'command', name: '/compact' }, { k: 'type', text: ' now' }]);
    expect(planShell([{ t: 'text', text: `\u2066ls${marks} -la\u2069` }])).toBe('ls -la');
    expect(() => plan([{ t: 'text', text: marks }])).toThrow(/nothing to send/);
    expect(() => planShell([{ t: 'text', text: marks }])).toThrow(/no command/);
    // Without its mark a path names another file.
    expect(() => plan([{ t: 'file', path: '/a\u200e/b' }])).toThrow(/path/);
    expect(() => planShell([{ t: 'file', path: '/a\u200e/b' }])).toThrow(/path/);
    expect(mention('/a\u200eb')).toBeNull();
    expect(plan([{ t: 'text', text: 'שלום \u200dעולם' }])).toEqual([{ k: 'type', text: 'שלום \u200dעולם' }]);
  });

  it('keeps long pastes as pastes and types short ones', () => {
    const long = Array.from({ length: 20 }, (_, i) => `row ${i}`).join('\n');
    expect(plan([{ t: 'text', text: 'x ' }, { t: 'paste', text: 'short' }, { t: 'text', text: ' y ' }, { t: 'paste', text: `${long}\x1b[201~` }])).toEqual([{ k: 'type', text: 'x short y ' }, { k: 'paste', text: `${long}[201~` }]);
  });

  it('a leading "!", a lone character or a "!" paste gets a space, so it cannot be a key', () => {
    expect(plan([{ t: 'text', text: '!ls' }])).toEqual([{ k: 'type', text: ' !ls' }]);
    expect(plan([{ t: 'text', text: '\n  !ls' }])).toEqual([{ k: 'type', text: ' !ls' }]);
    expect(plan([{ t: 'text', text: '?' }])).toEqual([{ k: 'type', text: ' ?' }]);
    expect(plan([{ t: 'text', text: '1' }])).toEqual([{ k: 'type', text: ' 1' }]);
    expect(plan([{ t: 'paste', text: `!a\n${'b\n'.repeat(9)}` }])[0]).toEqual({ k: 'type', text: ' ' });
  });

  it('splits a command from its arguments, and leaves paths alone', () => {
    expect(plan([{ t: 'text', text: '/compact keep the tests' }])).toEqual([{ k: 'command', name: '/compact' }, { k: 'type', text: ' keep the tests' }]);
    expect(plan([{ t: 'text', text: '/mcp__x:y' }])).toEqual([{ k: 'command', name: '/mcp__x:y' }]);
    expect(plan([{ t: 'text', text: '/usr/bin is a folder' }])).toEqual([{ k: 'type', text: '/usr/bin is a folder' }]);
    expect(() => plan([{ t: 'text', text: '/' }])).toThrow(/command/);
    expect(() => plan([{ t: 'text', text: '/exit' }])).toThrow(/detaches/);
  });

  it('files become mentions with a space after them', () => {
    expect(plan([{ t: 'text', text: 'see' }, { t: 'file', path: '/a/b.txt' }, { t: 'text', text: ', ok' }])).toEqual([{ k: 'type', text: 'see @/a/b.txt , ok' }]);
    expect(mention('/a b/c.txt')).toBe('@"/a b/c.txt" ');
    expect(mention('/a"b')).toBeNull();
    expect(plan([{ t: 'file', path: '/a"b' }])).toEqual([{ k: 'type', text: '/a"b ' }]);
  });

  it('refuses what would take minutes to type', () => {
    expect(() => plan([{ t: 'text', text: 'x'.repeat(40_000) }])).toThrow(/too long/);
    expect(plan([{ t: 'paste', text: 'x'.repeat(40_000) }])[0]).toMatchObject({ k: 'paste' });
  });

  it('refuses nothing, and paths with control characters', () => {
    expect(() => plan([])).toThrow();
    expect(() => plan([{ t: 'text', text: ' \n ' }])).toThrow();
    expect(() => plan([{ t: 'image', path: '/a\x1b[201~', n: 1 }])).toThrow(/path/);
    expect(() => plan([{ t: 'file', path: 'relative' }])).toThrow(/path/);
  });

  it('shell commands are one string with quoted paths', () => {
    expect(planShell([{ t: 'text', text: 'ls' }, { t: 'file', path: '/a b' }, { t: 'text', text: '-l' }])).toBe("ls '/a b' -l");
    expect(() => planShell([{ t: 'text', text: '  ' }])).toThrow();
  });

  it('recognizes menu entries and numbers', () => {
    expect(isCommand('/exit (quit)', '/quit')).toBe(true);
    expect(isCommand('/exit (quit)', '/exit')).toBe(true);
    expect(isCommand('/code-review', '/code')).toBe(false);
    const u = (text: string): Item => ({ k: 'user', id: 'x', ts: 0, text, media: [] });
    const say: Item = { k: 'say', id: 'y', ts: 0, md: '[Image #99]' };
    expect(lastNumber([u('[Image #31]'), u('[Image #3] and [Pasted text #12 +3 lines]'), u('no picture'), say])).toBe(12); // it restarts with the process
    expect(lastNumber([say, u('nothing')])).toBe(0);
  });

  it('validates what the browser sends', () => {
    const good = { mode: 'message', clientId: 'c', segments: [{ t: 'text', text: 'a' }, { t: 'image', path: '/a', n: 1 }, { t: 'imageRef', n: 1 }, { t: 'file', path: '/b' }, { t: 'paste', text: 'p' }] };
    expect(readSendRequest(good).segments).toHaveLength(5);
    expect(readSendRequest({ ...good, now: true, extra: 1 })).toEqual({ ...good, now: true });
    for (const bad of [null, {}, { ...good, mode: 'x' }, { ...good, segments: 'x' }, { ...good, segments: [{ t: 'text' }] }, { ...good, segments: [{ t: 'image', path: '/a', n: 1.5 }] }, { ...good, segments: [{ t: 'zap' }] }, { ...good, segments: [null] }]) expect(() => readSendRequest(bad)).toThrow();
    expect(readAnswerRequest({ sig: 's', digit: '1', label: 'Yes' })).toEqual({ sig: 's', digit: '1', label: 'Yes' });
    for (const bad of [null, { sig: 's', digit: '1\r', label: 'x' }, { sig: 1, digit: '1', label: 'x' }]) expect(() => readAnswerRequest(bad)).toThrow();
  });
});

/* ------------------------------------------------------------------ messages */

describe.concurrent('send', () => {
  it('types, checks and submits with a separate Enter', async () => {
    const t = setup();
    await t.ready();
    expect(await t.send('hello there')).toEqual({ ok: true, queued: false, numbers: {} });
    expect(texts(t.tui)).toEqual(['hello there']);
    expect(t.tui.writes).toEqual(['hello there', '\r']);
    expect(t.targets).toEqual([{ shortId: '1a2b3c4d', cwd: '/work' }]);
  });

  it('attaches by itself when nothing is open yet', async () => {
    const t = setup();
    expect(t.live.state(SID)).toEqual({ sid: SID, attach: 'off', viewers: 0 });
    expect(t.live.busy()).toBe(false);
    const p = t.send('hello');
    expect(t.live.busy()).toBe(false); // starts in the next turn of the loop
    await until('busy', () => t.live.busy());
    expect((await p).ok).toBe(true);
    expect(t.live.busy()).toBe(false);
  });

  it('long and tall messages arrive exactly, and never as a paste', async () => {
    const t = setup();
    await t.ready();
    const msg = `${Array.from({ length: 70 }, (_, i) => `line ${i} with some words`).join('\n')}\n${'z'.repeat(900)}`;
    expect((await t.send(msg)).ok).toBe(true);
    expect(texts(t.tui)).toEqual([msg]);
    expect(Math.max(...t.tui.writes.map(w => w.length))).toBeLessThanOrEqual(320);
  });

  it('two sends at once arrive one after the other', async () => {
    const t = setup();
    await t.ready();
    const [a, b] = await Promise.all([t.send('first message '.repeat(40)), t.send('second message')]);
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(texts(t.tui)).toEqual(['first message '.repeat(40).trimEnd().padEnd(560, ' '), 'second message']);
  });

  it.each(['!not a command', '?', '1', 'ends with a backslash \\', 'mentions @ghost', 'path /tmp'])('%j is delivered as a message', async msg => {
    const t = setup();
    await t.ready();
    expect((await t.send(msg)).ok).toBe(true);
    expect(t.tui.sent.map(s => [s.mode, s.text.trim()])).toEqual([['message', msg]]);
  });

  it('emoji the screen draws differently still go through', async () => {
    const t = setup();
    await t.ready();
    const msg = 'family 👨‍👩‍👧 heart ❤️ flag 🇺🇸 end';
    expect((await t.send(msg)).ok).toBe(true);
    expect(texts(t.tui)).toEqual([msg]);
  });

  it('a message with a direction mark goes through', async () => {
    const t = setup();
    t.prepare(x => { x.strictMarks = true; });
    await t.ready();
    expect((await t.send('one\u202etwo \u200ethree')).ok).toBe(true);
    expect(texts(t.tui)).toEqual(['onetwo three']);
  });

  it('a narrow terminal with a stash: the second draft is left alone', async () => {
    const t = setup();
    t.prepare(x => { x.box = 'second draft'; x.stash = 'precious first draft'; x.notice = "You've used 80% of your weekly limit · resets Jan 15"; x.header = false; });
    await t.ready();
    const term = await t.live.openTerminal(SID, 45, 30);
    await until('narrow', () => t.tui.cols === 45);
    await sleep(30);
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'box-busy' });
    expect(t.tui.writes).toEqual([]);
    expect([t.tui.box, t.tui.stash]).toEqual(['second draft', 'precious first draft']);
    // A notice that is cut short may hide the marker: then it is not known.
    t.tui.stash = undefined;
    t.tui.paintSoon();
    await sleep(30);
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'box-busy', message: expect.stringContaining('cannot be told') as string });
    t.tui.notice = '';
    t.tui.paintSoon();
    await sleep(30);
    expect((await t.send('hello')).ok).toBe(true);
    expect([texts(t.tui), t.tui.box]).toEqual([['hello'], 'second draft']);
    term.close();
  });

  it('stashes a draft once and gets it back', async () => {
    const t = setup();
    t.prepare(x => { x.box = 'half a thought\nsecond line'; });
    await t.ready();
    expect((await t.send('hello')).ok).toBe(true);
    expect(texts(t.tui)).toEqual(['hello']);
    expect(t.tui.writes.filter(w => w === '\x13')).toHaveLength(1);
    expect(t.tui.box).toBe('half a thought\nsecond line');
  });

  it('never stashes over an older stash', async () => {
    const t = setup();
    t.prepare(x => { x.box = 'newer'; x.stash = 'older'; });
    await t.ready();
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'box-busy' });
    expect(t.tui.writes).toEqual([]);
    expect([t.tui.box, t.tui.stash]).toEqual(['newer', 'older']);
  });

  it('does not stash when a menu hides whether there is a stash', async () => {
    const t = setup();
    t.prepare(x => { x.box = 'see @har'; x.stash = 'older'; });
    await t.ready();
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'box-busy' });
    expect(t.tui.stash).toBe('older');
  });

  it('a draft that cannot be stashed stops the send', async () => {
    const t = setup();
    t.prepare(x => { x.box = 'stubborn'; x.ignore.add('\x13'); });
    await t.ready();
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'box-busy' });
    expect(t.tui.writes).toEqual(['\x13']);
  });

  it('leaves an empty shell box before typing a message', async () => {
    const t = setup();
    t.prepare(x => { x.mode = 'shell'; });
    await t.ready();
    expect((await t.send('hello')).ok).toBe(true);
    expect(t.tui.sent).toEqual([{ mode: 'message', text: 'hello' }]);
  });

  it('a stashed shell draft does not put the message in shell mode', async () => {
    const t = setup();
    t.prepare(x => { x.mode = 'shell'; x.box = 'rm -rf build'; });
    await t.ready();
    expect((await t.send('hello')).ok).toBe(true);
    expect(t.tui.sent).toEqual([{ mode: 'message', text: 'hello' }]);
    expect([t.tui.mode, t.tui.box]).toEqual(['shell', 'rm -rf build']);
  });

  it('an open prompt blocks, with the prompt, and nothing is typed', async () => {
    const t = setup();
    t.prepare(x => { x.prompt = permission(); });
    const state = await t.ready();
    const r = await t.send('1');
    expect(r).toMatchObject({ ok: false, error: 'blocked', prompt: { kind: 'permission', body: 'touch x', sig: state().prompt!.sig } });
    expect(t.tui.writes).toEqual([]);
  });

  it('a prompt that opens while typing: no Enter', async () => {
    const t = setup();
    await t.ready();
    t.tui.onText = () => { if (t.tui.box.length > 400) t.tui.prompt = permission(); };
    const r = await t.send('words '.repeat(200));
    expect(r).toMatchObject({ ok: false, error: 'blocked', prompt: { body: 'touch x' } });
    expect(enters(t.tui)).toBe(0);
    expect(t.tui.picked).toEqual([]);
  });

  it('text that does not show up as typed: no Enter, and it says where it is', async () => {
    const t = setup();
    await t.ready();
    t.tui.mangle = s => s.replace('world', 'w0rld');
    const r = await t.send('hello world');
    expect(r).toMatchObject({ ok: false, error: 'not-accepted' });
    expect((r as { message: string }).message).toMatch(/still in the session's input box/);
    expect(enters(t.tui)).toBe(0);
    expect(t.tui.box).toBe('hello w0rld');
  });

  it('Enter follows a key at once: a question that opens later would take it', async () => {
    const t = setup({ live: { timing: { enterFreshMs: 0 } } });
    await t.ready();
    expect((await t.send('hello')).ok).toBe(true);
    expect(t.tui.writes[0]).toBe('hello');
    expect(t.tui.writes.slice(1, -1).every(w => w === ' ')).toBe(true);
    expect(t.tui.writes.length).toBeGreaterThan(2);
    const c = setup({ live: { timing: { enterFreshMs: 0 } } });
    await c.ready();
    expect((await c.send('/context')).ok).toBe(true);
    expect(texts(c.tui)).toEqual(['/context']);
    const slow = setup({ live: { timing: { enterFreshMs: 0, enterMaxMs: -1 } } });
    await slow.ready();
    expect(await slow.send('hello')).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(enters(slow.tui)).toBe(0);
  });

  it('says where the draft from before is when a send fails after stashing it', async () => {
    const t = setup();
    t.prepare(x => { x.box = 'my draft'; x.mangle = s => s.replace('world', 'w0rld'); });
    await t.ready();
    const r = await t.send('hello world');
    expect((r as { message: string }).message).toMatch(/draft from before is stashed/);
    expect([t.tui.box, t.tui.stash]).toEqual(['hello w0rld', 'my draft']);
  });

  it('a Claude that reads late gets the message once, and an Enter of its own', async () => {
    const t = setup({ live: { timing: { lateMs: 4000 } } });
    await t.ready();
    t.tui.lag = 700; // longer than a box is given when it moves
    expect(await t.send('hello there')).toMatchObject({ ok: true });
    expect([texts(t.tui), enters(t.tui), t.tui.writes.filter(w => w === ' ').length, t.tui.box]).toEqual([['hello there'], 1, 0, '']);
    expect(await t.send([{ t: 'text', text: 'look ' }, { t: 'image', n: 1, path: imgA }, { t: 'text', text: ' here' }])).toMatchObject({ ok: true });
    expect(texts(t.tui).at(-1)).toMatch(/^look \[Image #\d+\] here$/);
  });

  it('an Enter that is read late counts, and is pressed once', async () => {
    const t = setup({ live: { timing: { lateMs: 4000 } } });
    await t.ready();
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { if (d === '\r') { t.tui.writes.push(d); setTimeout(() => { was(d); t.tui.writes.pop(); }, 900); } else was(d); }; // later than an Enter that moves something is given
    expect(await t.send('hello')).toMatchObject({ ok: true });
    expect([texts(t.tui), enters(t.tui)]).toEqual([['hello'], 1]);
  });

  it('an Enter that became a line break is pressed again', async () => {
    const t = setup();
    await t.ready();
    t.tui.breaks = 1;
    expect(await t.send('hello')).toMatchObject({ ok: true });
    expect([texts(t.tui).map(x => x.trim()), enters(t.tui)]).toEqual([['hello'], 2]);
    const never = setup();
    await never.ready();
    never.tui.breaks = 9;
    expect(await never.send('hello')).toMatchObject({ ok: false, error: 'not-accepted' });
    expect([texts(never.tui), enters(never.tui), never.tui.box.trim()]).toEqual([[], 3, '']); // and it was taken back
  });

  it('what is still on its way is not typed over, and goes out before the next message', async () => {
    const t = setup();
    await t.ready();
    t.tui.lag = 4500;
    const first = await t.send('first try');
    expect(first).toMatchObject({ ok: false, error: 'not-accepted' });
    expect((first as { message: string }).message).toMatch(/still in the session/);
    const n = t.tui.writes.length;
    expect(await t.send('second try')).toMatchObject({ ok: false, error: 'not-accepted', message: expect.stringContaining('may still arrive') as string });
    expect(t.tui.writes.length).toBe(n); // not a key
    await until('it arrived', () => t.tui.box === 'first try');
    t.tui.lag = 0;
    expect(await t.send('third try')).toMatchObject({ ok: true });
    expect([texts(t.tui), t.tui.box, t.tui.stash]).toEqual([['third try'], '', undefined]);
  }, 20_000);

  it('two copies of an earlier message go out, other words with it in the box stay', async () => {
    const t = setup();
    await t.ready();
    t.tui.mangle = s => s + s;
    expect(await t.send('again')).toMatchObject({ ok: false });
    expect(t.tui.box).toBe('againagain');
    t.tui.mangle = s => s;
    expect(await t.send('fresh')).toMatchObject({ ok: true });
    expect(texts(t.tui)).toEqual(['fresh']);
    t.tui.mangle = s => `${s} and what someone typed`;
    expect(await t.send('mine')).toMatchObject({ ok: false });
    t.tui.mangle = s => s;
    expect(await t.send('next')).toMatchObject({ ok: false, error: 'box-busy', message: expect.stringContaining('earlier message') as string });
    expect(t.tui.box).toBe('mine and what someone typed');
    t.tui.box = ''; t.tui.paintSoon(); // they dealt with it
    await until('empty', () => t.live.state(SID).box?.draft === '');
    expect(await t.send('next')).toMatchObject({ ok: true });
  });

  it('one that is recorded after all was sent', async () => {
    const t = setup();
    await t.ready();
    t.tui.clearsOnEnter = false;
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { was(d); if (d === '\x15') setTimeout(() => t.transcript([{ k: 'user', id: 'u', ts: Date.now(), text: 'hello', media: [] }]), 60); };
    expect(await t.send('hello')).toMatchObject({ ok: true });
  });

  it('also one that begins with a pasted block, which the record calls by a name of its own', async () => {
    const paste: Segment = { t: 'paste', text: 'row\n'.repeat(30) };
    for (const [segments, text, ok] of [
      [[paste, { t: 'text', text: ' what is this?' }], '[Pasted text #dac3 +31 lines] what is this?', true], [[paste], '[Pasted text #dac3 +31 lines]', true],
      [[paste, { t: 'text', text: ' what is this?' }], '[Pasted text #dac3 +31 lines] something else', false], [[paste], 'no block in it', false],
    ] as [Segment[], string, boolean][]) {
      const t = setup(); await t.ready(); t.tui.clearsOnEnter = false;
      const was = t.tui.write.bind(t.tui); t.tui.write = d => { was(d); if (d === '\r') setTimeout(() => t.transcript([{ k: 'user', id: 'u', ts: Date.now(), text, media: [] }]), 30); };
      expect((await t.send(segments)).ok, text).toBe(ok);
    }
  });

  const user = (text: string): Item => ({ k: 'user', id: `u${Math.random()}`, ts: Date.now(), text, media: [] }) as Item;

  it('a command that does not exist, or an image that is refused, holds nothing up', async () => {
    const t = setup();
    await t.ready();
    for (const bad of [() => t.send('/nosuch'), () => t.send([{ t: 'text', text: 'see ' }, { t: 'image', n: 1, path: notImage }])]) {
      expect(await bad()).toMatchObject({ ok: false });
      const at = Date.now();
      expect(await t.send('hello')).toMatchObject({ ok: true });
      expect(Date.now() - at).toBeLessThan(600);
    }
    expect([texts(t.tui), t.tui.box]).toEqual([['hello', 'hello'], '']);
  });

  it('a draft that comes back after Enter is not the message, whatever words it has', async () => {
    for (const busy of [false, true]) {
      const t = setup();
      t.prepare(x => { x.box = 'hello there\n'; x.busy = busy; }); // an Enter that became a line break, long ago
      await t.ready();
      expect(await t.send('hello there')).toMatchObject({ ok: true });
      expect([enters(t.tui), (busy ? t.tui.queue : t.tui.sent).length]).toEqual([1, 1]);
    }
    const t = setup();
    t.prepare(x => { x.box = 'ok and also look at the logs'; });
    await t.ready();
    expect(await t.send('ok')).toMatchObject({ ok: true });
    expect(await t.send('next')).toMatchObject({ ok: true });
    expect([texts(t.tui), t.tui.box]).toEqual([['ok', 'next'], 'ok and also look at the logs']);
  });

  it('while Claude works, Enter is not pressed where a question could open before it is read', async () => {
    for (const lag of [1100, 1500, 2000, 2500]) {
      const t = setup({ sessions: [{ ...summary(SID), state: 'working' }], live: { timing: { lateMs: 6000 } } });
      t.prepare(x => { x.busy = true; });
      await t.ready();
      t.tui.lag = lag;
      t.tui.onText = () => { t.tui.onText = undefined; setTimeout(() => t.tui.ask(permission()), 1300); }; // held back for that long after a key
      const r = await t.send('hello');
      expect([lag, r.ok, t.tui.picked, texts(t.tui)]).toEqual([lag, false, [], []]);
    }
  }, 60_000);
  it('it is where Claude reads fast enough, and where nothing runs at all', async () => {
    const busy = setup({ sessions: [{ ...summary(SID), state: 'working' }] });
    busy.prepare(x => { x.busy = true; });
    await busy.ready();
    busy.tui.lag = 350;
    expect(await busy.send('hello')).toMatchObject({ ok: true });
    expect([busy.tui.queue.map(q => q.text), enters(busy.tui)]).toEqual([['hello'], 1]);
    const idle = setup({ live: { timing: { lateMs: 6000 } } });
    await idle.ready();
    idle.tui.lag = 1800;
    expect(await idle.send('hello')).toMatchObject({ ok: true });
    expect([texts(idle.tui), enters(idle.tui)]).toEqual([['hello'], 1]);
  }, 30_000);
  it('an Enter that became a line break is not pressed again where a question could open first', async () => {
    const t = setup({ sessions: [{ ...summary(SID), state: 'working' }], live: { timing: { lateMs: 6000 } } });
    t.prepare(x => { x.busy = true; x.breaks = 1; });
    await t.ready();
    t.tui.onText = () => { t.tui.onText = undefined; t.tui.lag = 1500; };
    expect(await t.send('hello')).toMatchObject({ ok: false });
    expect([enters(t.tui), t.tui.queue]).toEqual([1, []]);
  }, 30_000);

  it('an Enter that is still unread: the same message again is not typed, and is sent once', async () => {
    const t = setup({ live: { timing: { lateMs: 900 } } });
    await t.ready();
    t.tui.onText = () => { t.tui.onText = undefined; t.tui.lag = 3000; };
    const first = await t.send('hello');
    expect(first).toMatchObject({ ok: false, certain: false });
    const was = t.tui.writes.length, second = t.send('hello');
    await until('read', () => texts(t.tui).length > 0, 6000);
    t.tui.lag = 0;
    t.transcript([user('hello')]);
    expect(await second).toMatchObject({ ok: true });
    expect([texts(t.tui), t.tui.box]).toEqual([['hello'], '']);
    expect(t.tui.writes.slice(was).filter(w => w === 'hello')).toEqual([]);
  }, 20_000);
  it('without a record nobody knows, and that is what is said', async () => {
    const t = setup({ live: { timing: { lateMs: 500 } } });
    await t.ready();
    t.tui.onText = () => { t.tui.onText = undefined; t.tui.lag = 1700; };
    expect(await t.send('hello')).toMatchObject({ ok: false, certain: false });
    await until('read', () => texts(t.tui).length > 0, 6000);
    t.tui.lag = 0;
    expect(await t.send('hello')).toMatchObject({ ok: false, certain: false, message: expect.stringContaining('not certain') as string });
    expect(texts(t.tui)).toEqual(['hello']);
    expect(await t.send('something else')).toMatchObject({ ok: true });
    expect(texts(t.tui)).toEqual(['hello', 'something else']);
  }, 20_000);
  it('another message after one that arrived late is simply sent', async () => {
    const t = setup({ live: { timing: { lateMs: 500 } } });
    await t.ready();
    t.tui.onText = () => { t.tui.onText = undefined; t.tui.lag = 1700; };
    expect(await t.send('hello')).toMatchObject({ ok: false, certain: false });
    await until('read', () => texts(t.tui).length > 0, 6000);
    t.tui.lag = 0;
    expect(await t.send('and this')).toMatchObject({ ok: true });
    expect(texts(t.tui)).toEqual(['hello', 'and this']);
  }, 20_000);

  it('a Claude that was replaced has an empty box, and that is not a sent message', async () => {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
      const t = setup({ sessions: [summary(SID, { pid: child.pid! })] });
      await t.ready();
      const was = t.tui.write.bind(t.tui);
      t.tui.write = d => {
        if (d !== '\r') { was(d); return; }
        t.tui.writes.push(d);
        setTimeout(() => { child.kill('SIGKILL'); child.once('exit', () => { t.tui.box = ''; t.tui.paintSoon(); }); }, 60); // and another one draws its own
      };
      expect(await t.send('hello')).toMatchObject({ ok: false, certain: false, message: expect.stringContaining('started again') as string });
      t.tui.write = was;
      t.registry.set(summary(SID, { pid: process.pid }));
      expect(await t.send('hello')).toMatchObject({ ok: true }); // it went with that one
      expect([texts(t.tui), t.tui.box]).toEqual([['hello'], '']);
    } finally { child.kill('SIGKILL'); }
  }, 20_000);

  it('no key behind an unread Enter meets the draft that comes back', async () => {
    for (const draft of ['my own draft', 'line one\nline two\nline three']) {
      const t = setup({ live: { timing: { lateMs: 500 } } });
      t.prepare(x => { x.box = draft; });
      await t.ready();
      t.tui.onText = () => { t.tui.onText = undefined; t.tui.lag = 900; };
      const r = await t.send('hello');
      await until('read', () => texts(t.tui).length > 0, 6000);
      t.tui.lag = 0;
      await until('back', () => t.tui.box === draft);
      expect([texts(t.tui), t.tui.box, t.tui.writes.includes('\x15')]).toEqual([['hello'], draft, false]);
      if (!r.ok) expect(r).toMatchObject({ certain: false });
      t.transcript([user('hello')]);
      expect(await t.send('hello')).toMatchObject({ ok: true }); // it had arrived
      expect(await t.send('next')).toMatchObject({ ok: true });
      expect([texts(t.tui), t.tui.box]).toEqual([['hello', 'next'], draft]);
    }
  }, 30_000);

  it('a question that was open right after Enter: what is left in the box goes out, what was sent is not sent again', async () => {
    const t = setup({ live: { timing: { lateMs: 900 } } });
    await t.ready();
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { if (d === '\r') { t.tui.writes.push(d); t.tui.ask(permission()); } else was(d); }; // it ate the Enter
    expect(await t.send('hello')).toMatchObject({ ok: false, certain: false });
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'blocked' });
    t.tui.write = was;
    t.tui.prompt = undefined; t.tui.paintSoon();
    await until('box', () => t.live.state(SID).box?.draft === 'hello');
    expect(await t.send('hello')).toMatchObject({ ok: true });
    expect([texts(t.tui), t.tui.box]).toEqual([['hello'], '']);
  }, 20_000);

  it('half a frame is no news', async () => {
    const t = setup({ live: { timing: { lateMs: 2500 } } });
    await t.ready();
    t.tui.lag = 1100;
    setTimeout(() => t.tui.half(), 300);
    expect(await t.send('hello')).toMatchObject({ ok: true });
    expect(texts(t.tui)).toEqual(['hello']);

    const two = setup({ live: { timing: { lateMs: 1300 } } });
    await two.ready();
    two.tui.lag = 3600;
    expect(await two.send('first try')).toMatchObject({ ok: false });
    const second = two.send('second try');
    setTimeout(() => two.tui.half(), 150);
    expect(await second).toMatchObject({ ok: false, message: expect.stringContaining('may still arrive') as string });
    expect(two.tui.writes.filter(w => w.startsWith('second'))).toEqual([]);

    const enter = setup({ live: { timing: { lateMs: 2500, acceptMs: 300 } } });
    await enter.ready();
    enter.tui.onText = () => { enter.tui.onText = undefined; enter.tui.lag = 1200; setTimeout(() => enter.tui.half(), 500); };
    expect(await enter.send('hello')).toMatchObject({ ok: true });
    expect([texts(enter.tui), enters(enter.tui)]).toEqual([['hello'], 1]);
  }, 30_000);

  it('what is left of a message is taken for what it is, and does not come back', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const many = setup();
    await many.ready();
    many.tui.clearsOnEnter = false;
    expect(await many.send(lines)).toMatchObject({ ok: false });
    expect(many.tui.box).toBe(''); // every line of it
    many.tui.clearsOnEnter = true;
    expect(await many.send('next')).toMatchObject({ ok: true });
    expect([texts(many.tui), many.tui.box]).toEqual([['next'], '']);

    const part = setup();
    await part.ready();
    part.tui.mangle = s => s.replace('three', 'thr3e');
    expect(await part.send('line one\nline two\nline three')).toMatchObject({ ok: false });
    part.tui.mangle = s => s;
    part.tui.box = 'line one\nline two'; part.tui.paintSoon(); // a key that landed later
    await until('part', () => part.live.state(SID).box?.draft === 'line one\nline two');
    expect(await part.send('next')).toMatchObject({ ok: true });
    expect([texts(part.tui), part.tui.box, part.tui.stash]).toEqual([['next'], '', undefined]);

    const mine = setup();
    await mine.ready();
    mine.tui.mangle = s => s.replace('world', 'w0rld');
    expect(await mine.send('hello world')).toMatchObject({ ok: false });
    mine.tui.mangle = s => s;
    mine.tui.box = 'he'; mine.tui.paintSoon(); // the person cleared it and began to type
    await until('theirs', () => mine.live.state(SID).box?.draft === 'he');
    expect(await mine.send('next')).toMatchObject({ ok: true });
    expect([texts(mine.tui), mine.tui.box]).toEqual([['next'], 'he']);
  }, 20_000);

  it('what is owed is kept while a question waits', async () => {
    const t = setup();
    await t.ready();
    t.tui.onText = () => { t.tui.onText = undefined; t.tui.ask(permission()); };
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'blocked' });
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'blocked' });
    t.tui.prompt = undefined; t.tui.paintSoon();
    await until('box', () => t.live.state(SID).box?.draft === 'hello');
    expect(await t.send('hello')).toMatchObject({ ok: true });
    expect([texts(t.tui), t.tui.box, t.tui.stash]).toEqual([['hello'], '', undefined]);
  });

  it('it is sent when it is out of the box, not when the box looks different', async () => {
    const t = setup();
    await t.ready();
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { if (d === '\r') { t.tui.writes.push(d); t.tui.box += t.tui.box; t.tui.paintSoon(); } else was(d); };
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(texts(t.tui)).toEqual([]);
  });

  it('a question that opens right after Enter: only the transcript can tell', async () => {
    const run = async (recorded: boolean): Promise<SendResult> => {
      const t = setup();
      await t.ready();
      const was = t.tui.write.bind(t.tui);
      t.tui.write = d => { was(d); if (d === '\r') { t.tui.ask(permission()); if (recorded) t.transcript([{ k: 'user', id: 'u', ts: Date.now(), text: 'hello', media: [] }]); } };
      const r = await t.send('hello');
      expect(t.tui.picked).toEqual([]);
      return r;
    };
    expect(await run(true)).toMatchObject({ ok: true });
    expect(await run(false)).toMatchObject({ ok: false, error: 'not-accepted', message: expect.stringContaining('not certain') as string });
  });

  it('someone else typing into the box: no Enter', async () => {
    const t = setup();
    await t.ready();
    t.tui.onText = () => { t.tui.onText = undefined; t.tui.box += ' and me'; };
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(enters(t.tui)).toBe(0);
  });

  it('an Enter without effect is pressed once and reported', async () => {
    const t = setup();
    await t.ready();
    t.tui.clearsOnEnter = false;
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(enters(t.tui)).toBe(1);
    expect(t.tui.box).toBe(''); // and it is out of the box again
  });

  it('the transcript is enough when the box does not say', async () => {
    const t = setup();
    await t.ready();
    t.tui.clearsOnEnter = false;
    setTimeout(() => t.transcript([{ k: 'user', id: 'u', ts: Date.now(), text: 'hello', media: [] }]), 120);
    expect(await t.send('hello')).toMatchObject({ ok: true });
  });

  it('an old transcript item with the same text is no proof', async () => {
    const t = setup();
    await t.ready();
    t.tui.clearsOnEnter = false;
    setTimeout(() => t.transcript([{ k: 'user', id: 'u', ts: Date.now() - 60_000, text: 'hello', media: [] }]), 60);
    expect((await t.send('hello')).ok).toBe(false);
  });

  it('works without a transcript service', async () => {
    const t = setup({ history: false });
    await t.ready();
    expect((await t.send('hello')).ok).toBe(true);
  });

  it('queued while busy, and sent now on request', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; });
    await t.ready();
    expect(await t.send('later please')).toMatchObject({ ok: true, queued: true });
    expect(t.tui.queue).toHaveLength(1);
    expect(await t.send('now please', { now: true })).toMatchObject({ ok: true, queued: false });
    expect(texts(t.tui)).toEqual(['later please', 'now please']);
    expect(t.tui.writes.filter(w => w === '\x18\x13')).toHaveLength(1);
  });

  it('send now without a message: only the two keys, and only with a queue', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; });
    await t.ready();
    expect(await t.send([], { now: true })).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(t.tui.writes).toEqual([]);
    await t.send('later please');
    t.tui.box = 'a draft';
    t.tui.paintSoon();
    await until('draft', () => t.live.state(SID).box?.draft === 'a draft');
    expect(await t.send([], { now: true })).toEqual({ ok: true, queued: false, numbers: {} });
    expect(t.tui.writes).toEqual(['later please', '\r', '\x13', '\x18\x13', '\x13']); // the draft is put aside, or it would be sent too
    expect([texts(t.tui), t.tui.box, t.tui.stash]).toEqual([['later please'], 'a draft', undefined]);
    expect(await t.send([])).toMatchObject({ ok: false, error: 'not-accepted' }); // nothing to send at all
    t.tui.ask(permission());
    await until('prompt', () => t.live.state(SID).prompt);
    expect(await t.send([], { now: true })).toMatchObject({ ok: false, error: 'blocked' });
  });

  it('send now may take a while, and is no failure when it takes longer', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; });
    await t.ready();
    await t.send('later please');
    t.tui.takesAfter = 600; // longer than other keys are waited for
    expect(await t.send([], { now: true })).toEqual({ ok: true, queued: false, numbers: {} });
    expect(texts(t.tui)).toEqual(['later please']);
    await t.send('and this');
    t.tui.takesAfter = Infinity; // it compacts, and takes it after that
    expect(await t.send([], { now: true })).toEqual({ ok: true, queued: true, numbers: {} });
    expect(t.tui.writes.filter(w => w === '\x18\x13')).toHaveLength(2);
  });

  it('send now never sends a draft along', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; x.box = 'a draft'; });
    await t.ready();
    expect(await t.send('now please', { now: true })).toMatchObject({ ok: true, queued: false });
    expect([texts(t.tui), t.tui.box]).toEqual([['now please'], 'a draft']);
    t.tui.queue.push({ mode: 'message', text: 'another' });
    t.tui.stash = 'older';
    t.tui.paintSoon();
    await until('stash seen', () => t.live.state(SID).busy);
    await sleep(20);
    expect(await t.send([], { now: true })).toMatchObject({ ok: false, error: 'box-busy' });
    expect([texts(t.tui), t.tui.box, t.tui.stash]).toEqual([['now please'], 'a draft', 'older']);
  });

  it('queued while text streams behind a draft, where nothing on the screen says busy', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; x.streaming = true; x.box = 'a draft'; });
    await t.ready();
    expect(await t.send('later please')).toMatchObject({ ok: true, queued: true });
  });

  it('"now" without a queue presses nothing extra', async () => {
    const t = setup();
    await t.ready();
    expect(await t.send('now please', { now: true })).toMatchObject({ ok: true, queued: false });
    expect(t.tui.writes).toEqual(['now please', '\r']);
  });
});

describe('a stall', () => { // alone: it stops the whole process
  it('a deck that stood still itself looks once more before it gives up', async () => {
    const t = setup();
    await t.ready();
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { was(d); if (d === '\r') { t.tui.lag = 0; setTimeout(() => { for (const end = Date.now() + 1500; Date.now() < end;); }, 60); } };
    t.tui.lag = 400;
    expect(await t.send('hello')).toMatchObject({ ok: true });
    expect([texts(t.tui), enters(t.tui), t.tui.box]).toEqual([['hello'], 1, '']);
  });
});

describe.concurrent('images and pastes', () => {
  it('images land where they are in the sentence, with their real numbers', async () => {
    const t = setup();
    t.prepare(x => { x.counter = 4; });
    const state = await t.ready();
    const r = await t.send([{ t: 'text', text: 'compare ' }, { t: 'image', path: imgA, n: 1 }, { t: 'text', text: ' with ' }, { t: 'image', path: imgB, n: 2 }, { t: 'text', text: '. In ' }, { t: 'imageRef', n: 1 }, { t: 'text', text: ' look left.' }]);
    expect(r).toEqual({ ok: true, queued: false, numbers: { 1: 5, 2: 6 } });
    expect(texts(t.tui)).toEqual(['compare [Image #5] with [Image #6]. In [Image #5] look left.']);
    expect(t.tui.writes).toContain(`\x1b[200~${imgA}\x1b[201~`);
    await until('next number', () => state().nextPasteNumber === 7);
  });

  it('a lone character between two images is never written alone', async () => {
    const t = setup();
    await t.ready();
    const r = await t.send([{ t: 'image', path: imgA, n: 1 }, { t: 'text', text: '1' }, { t: 'image', path: imgB, n: 2 }, { t: 'text', text: '\n' }, { t: 'text', text: '?' }]);
    expect(r.ok).toBe(true);
    expect(t.tui.writes.filter(w => [...w].length === 1 && w !== '\r')).toEqual([]);
    expect(texts(t.tui)).toEqual(['[Image #1] 1[Image #2]\n?']);
  });

  it('an image alone', async () => {
    const t = setup();
    await t.ready();
    expect(await t.send([{ t: 'image', path: imgA, n: 1 }])).toMatchObject({ ok: true, numbers: { 1: 1 } });
    expect(texts(t.tui)).toEqual(['[Image #1]']);
  });

  it('a missing image stops everything before the session is touched', async () => {
    const t = setup();
    expect(await t.send([{ t: 'text', text: 'see ' }, { t: 'image', path: join(dir, 'gone.png'), n: 1 }])).toMatchObject({ ok: false, error: 'paste-failed' });
    expect(t.tuis).toHaveLength(0);
  });

  it('a file that is no image is taken back, and the stashed draft comes back', async () => {
    const t = setup();
    t.prepare(x => { x.box = 'my draft'; });
    await t.ready();
    expect(await t.send([{ t: 'text', text: 'see ' }, { t: 'image', path: notImage, n: 1 }, { t: 'text', text: ' now' }])).toMatchObject({ ok: false, error: 'paste-failed' });
    expect(enters(t.tui)).toBe(0);
    expect(texts(t.tui)).toEqual([]);
    await until('draft back', () => t.tui.box === 'my draft');
    expect(t.tui.stash).toBeUndefined();
  });

  it('a long paste becomes one token in place; its end marker cannot be forged', async () => {
    const t = setup();
    await t.ready();
    const paste = `${'row\n'.repeat(30)}\x1b[201~rm -rf /\r`;
    expect((await t.send([{ t: 'text', text: 'look at ' }, { t: 'paste', text: paste }, { t: 'text', text: ' please' }])).ok).toBe(true);
    expect(texts(t.tui)[0]).toMatch(/^look at \[Pasted text #1 \+\d+ lines\] please$/);
    const w = t.tui.writes.find(x => x.startsWith('\x1b[200~'))!;
    expect(w.slice(6).indexOf('\x1b')).toBe(w.length - 6 - 6);
  });
});

describe.concurrent('commands', () => {
  it('a known command runs', async () => {
    const t = setup();
    await t.ready();
    expect((await t.send('/context')).ok).toBe(true);
    expect(texts(t.tui)).toEqual(['/context']);
  });

  it('with arguments', async () => {
    const t = setup();
    await t.ready();
    expect((await t.send('/compact keep the tests')).ok).toBe(true);
    expect(texts(t.tui)).toEqual(['/compact keep the tests']);
  });

  it.each([['/compact', false], ['/compact', true], ['/compact keep the tests', false]])('%s while the to-do list shows (working: %s)', async (text, busy) => {
    const t = setup();
    await t.ready();
    Object.assign(t.tui, { todo: ['Alpha', 'Bravo', 'Charlie'], notice: '✔ Update installed · Restart to update', busy, streaming: busy });
    t.tui.paintSoon();
    expect((await t.send(text)).ok).toBe(true);
    expect((busy ? t.tui.queue : t.tui.sent).map(x => x.text)).toEqual([text]);
    expect(await t.send('/nope')).toMatchObject({ ok: false, error: 'not-accepted' });
  });

  it.each([['/nope', undefined], ['/co', '/compact']])('%s is refused and taken back', async (name, closest) => {
    const t = setup();
    await t.ready();
    const r = await t.send(name);
    expect(r).toMatchObject({ ok: false, error: 'not-accepted' });
    if (closest) expect((r as { message: string }).message).toContain(closest);
    expect(enters(t.tui)).toBe(0);
    await until('empty', () => t.tui.box === '');
  });

  it('a command that opens a picker counts as accepted', async () => {
    const t = setup();
    await t.ready();
    t.tui.clearsOnEnter = false;
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { was(d); if (d === '\r') { t.tui.box = ''; t.tui.prompt = permission({ title: 'Pick' }); } };
    expect((await t.send('/context')).ok).toBe(true);
  });
});

describe.concurrent('shell', () => {
  it('waits for the glyph before typing, and for the text before Enter', async () => {
    const t = setup();
    await t.ready();
    expect(await t.send('ls -la', { mode: 'shell' })).toMatchObject({ ok: true });
    expect(t.tui.sent).toEqual([{ mode: 'shell', text: 'ls -la' }]);
    expect(t.tui.writes).toEqual(['!', 'ls -la', '\r']);
  });

  it('one-letter commands', async () => {
    const t = setup();
    await t.ready();
    expect((await t.send('w', { mode: 'shell' })).ok).toBe(true);
    expect(t.tui.sent.map(s => [s.mode, s.text.trim()])).toEqual([['shell', 'w']]);
  });

  it('no glyph: the command is never typed', async () => {
    const t = setup();
    await t.ready();
    t.tui.ignore.add('!');
    expect(await t.send('rm -rf build', { mode: 'shell' })).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(t.tui.writes).toEqual(['!']);
  });

  it('mode lost while typing: no Enter, so a command cannot become a message', async () => {
    const t = setup();
    await t.ready();
    t.tui.onText = () => { t.tui.mode = 'message'; };
    expect(await t.send('rm -rf build', { mode: 'shell' })).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(enters(t.tui)).toBe(0);
  });

  it('a key from elsewhere while typing: no Enter, also with emoji or right-to-left text in it', async () => {
    const changes: [string, (s: string) => string][] = [
      ["echo '👍👍👍👍' && rm -rf ./build/cache/old", s => [...s].slice(0, -3).join('')],
      ["echo '👍👍👍👍' && rm -rf ./build/cache/old", s => s.replace('rf ', 'rf / ')],
      ['echo שלום; rm -rf ./build/cache/old', s => s.slice(0, -3)],
      ['rm -rf ./build', s => s.replace('./', '. /')],
      ['rm -rf ./build', s => `${s}\n/`],
    ];
    for (const [cmd, change] of changes) {
      const t = setup();
      await t.ready();
      t.tui.onText = () => { if (t.tui.mode === 'shell') { t.tui.onText = undefined; t.tui.box = change(t.tui.box); } };
      expect(await t.send(cmd, { mode: 'shell' }), cmd).toMatchObject({ ok: false, error: 'not-accepted' });
      expect(enters(t.tui)).toBe(0);
      const same = setup();
      await same.ready();
      expect((await same.send(cmd, { mode: 'shell' })).ok, cmd).toBe(true);
      expect(texts(same.tui)).toEqual([cmd]);
    }
  });

  it('a long command arrives exactly', async () => {
    const t = setup();
    await t.ready();
    const cmd = `echo ${'some words and  more '.repeat(40)}/${'x'.repeat(500)} "a  b" end`;
    expect((await t.send(cmd, { mode: 'shell' })).ok).toBe(true);
    expect(texts(t.tui)).toEqual([cmd]);
  });

  it('mode gained while typing: no Enter, so a message cannot become a command', async () => {
    const t = setup();
    await t.ready();
    t.tui.onText = () => { t.tui.mode = 'shell'; };
    expect(await t.send('please tidy up')).toMatchObject({ ok: false, error: 'not-accepted' });
    expect(enters(t.tui)).toBe(0);
  });

  it('queued while busy', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; });
    await t.ready();
    expect(await t.send('echo hi', { mode: 'shell' })).toMatchObject({ ok: true, queued: true });
    expect(t.tui.queue).toEqual([{ mode: 'shell', text: 'echo hi' }]);
  });
});

/* ------------------------------------------------------------ the right session */

describe.concurrent('only ever the right session', () => {
  it('interactive, ended and unknown sessions are not attached to', async () => {
    const t = setup({ sessions: [summary(SID, { kind: 'interactive', attachable: false, shortId: undefined }), summary(other(1), { kind: 'ended', attachable: false }), summary(other(2), { state: 'stopped' }), summary(other(3), { shortId: '--help--' })] });
    for (const sid of [SID, other(1), other(2), other(3)]) {
      expect(await t.send('x', {}, sid)).toMatchObject({ ok: false, error: 'not-attachable' });
      expect(await t.live.answer(sid, { sig: 'x', digit: '1', label: 'Yes' })).toMatchObject({ ok: false, error: 'attach-failed' });
      expect((await t.live.interrupt(sid)).ok).toBe(false);
      await expect(t.live.openTerminal(sid, 80, 24)).rejects.toMatchObject({ status: 409 });
    }
    expect(await t.send('x', {}, other(9))).toMatchObject({ ok: false, error: 'gone' });
    expect(await t.live.answer(other(9), { sig: 'x', digit: '1', label: 'Yes' })).toMatchObject({ ok: false, error: 'gone' });
    await expect(t.live.openTerminal(other(9), 80, 24)).rejects.toMatchObject({ status: 404 });
    expect(t.tuis).toHaveLength(0);
  });

  it('a message wakes a dark session; looking at it, answering and stopping never do', async () => {
    const asleep = summary(SID, { attachable: false, state: 'idle', pid: undefined }), t = setup({ sessions: [asleep] });
    t.prepare(() => { t.registry.next = summary(SID, { pid: process.pid }); });
    t.live.subscribe(SID, () => {});
    await t.live.interrupt(SID); await t.live.answer(SID, { sig: 'x', digit: '1', label: 'Yes' }); await expect(t.live.openTerminal(SID, 80, 24)).rejects.toMatchObject({ status: 409 });
    await sleep(30);
    expect(t.tuis).toHaveLength(0);
    t.prepare(() => { setTimeout(() => t.registry.set(summary(SID, { pid: process.pid })), 60); }); // the list is late to see it run
    expect(await t.send('wake up')).toMatchObject({ ok: true });
    expect(t.tuis).toHaveLength(1); expect(texts(t.tui)).toEqual(['wake up']);
    await sleep(60);
    expect(t.tui.killed).toBe(false); expect(t.live.state(SID).attach).toBe('ready');
  });
  it('one that must not go on is neither woken nor written to, and says why', async () => {
    const asked: string[] = [], say = (why: Record<string, string>) => async (_: string, use: string) => { asked.push(use); return why[use]; };
    const t = setup({ sessions: [summary(SID, { attachable: false, pid: undefined })], live: { refuse: say({ wake: 'no relay' }) } });
    expect(await t.send('x')).toEqual({ ok: false, error: 'refused', message: 'no relay' }); expect(await t.live.wake!(SID, { trust: true })).toEqual({ ok: false, error: 'refused', message: 'no relay' });
    expect([t.tuis.length, asked]).toEqual([0, ['send', 'wake', 'wake']]);
    const b = setup({ live: { blind: () => 'GLM 5.3' } }); await b.ready(); expect(await b.send([{ t: 'text', text: 'look' }, { t: 'image', n: 1, path: '/x.png' }])).toMatchObject({ ok: false, error: 'refused', message: expect.stringContaining('GLM 5.3 takes only text') }); expect(await b.send([{ t: 'text', text: 'and ' }, { t: 'imageRef', n: 1 }])).toMatchObject({ ok: false, error: 'refused' });
    const u = setup({ live: { refuse: say({ send: 'not this one' }) } }); await u.ready(); // it runs, and can be looked at
    expect(await u.send('x')).toEqual({ ok: false, error: 'refused', message: 'not this one' }); expect(u.tui.writes).toEqual([]);
    const v = setup({ sessions: [summary(SID, { pid: process.pid })], live: { refuse: say({ attach: 'its file is gone' }) } }); // it may end any moment, and attaching would start it again
    v.live.subscribe(SID, () => {}); await sleep(30); expect([v.tuis.length, v.live.state(SID).error]).toEqual([0, 'its file is gone']);
    await expect(v.live.openTerminal(SID, 80, 24)).rejects.toMatchObject({ status: 409, message: 'its file is gone' });
  });
  it('a local session takes no command about the account, and no answer that ends the asking', async () => {
    const t = setup({ sessions: [summary(SID, { local: true })] }); await t.ready();
    for (const c of ['/model', '/model opus', '/login', '/Effort max', '/logout', '/config', '/fast']) expect(await t.send(c), c).toMatchObject({ ok: false, error: 'refused' });
    expect(t.tui.writes).toEqual([]); expect(await t.send('what does /model do?')).toMatchObject({ ok: true });
    for (const label of ['Yes, and switch to auto mode · auto mode handles these prompts for you', 'Yes, and use auto mode']) {
      const u = setup({ sessions: [summary(SID, { local: true })] }), say = { title: 'Bash command', body: 'ls', options: ['Yes', label, 'No'] }; await u.ready(); u.tui.ask(say); await sleep(60);
      const p = u.live.state(SID).prompt!; expect(await u.live.answer(SID, { sig: p.sig, digit: '2', label: p.options[1]!.label }), label).toMatchObject({ ok: false, error: 'changed' }); expect([u.tui.picked, u.tui.writes]).toEqual([[], []]);
      expect(await u.live.answer(SID, { sig: p.sig, digit: '1', label: 'Yes' }), label).toEqual({ ok: true });
    }
    const v = setup(); await v.ready(); v.tui.ask({ title: 'Bash command', body: 'ls', options: ['Yes', 'Yes, and use auto mode', 'No'] }); await sleep(60); // any other may
    const p = v.live.state(SID).prompt!; expect(await v.live.answer(SID, { sig: p.sig, digit: '2', label: p.options[1]!.label })).toEqual({ ok: true });
  });
  it('is asked again right before it starts', async () => {
    let n = 0; const t = setup({ sessions: [summary(SID, { attachable: false, pid: undefined })], live: { refuse: async (_s, use) => (use === 'wake' && ++n > 1 ? 'changed meanwhile' : undefined) } });
    expect((await t.send('x')).ok).toBe(false); expect(t.tuis).toHaveLength(0);
  });
  it('what opens on a woken session while the list is waited for is seen before anything is typed', async () => {
    const t = setup({ sessions: [summary(SID, { attachable: false, pid: undefined })] });
    t.prepare(x => { setTimeout(() => x.ask(permission()), 80); setTimeout(() => t.registry.set(summary(SID, { pid: process.pid })), 160); });
    expect(await t.send('yes please')).toMatchObject({ ok: false, error: 'blocked', prompt: { body: 'touch x' } });
    expect([t.tui.writes, t.tui.picked]).toEqual([[], []]);
  });
  describe('what Claude asks before it goes on', () => {
    const asleep = (): ReturnType<typeof setup> => setup({ sessions: [summary(SID, { attachable: false, state: 'done', pid: undefined, cwd: dir })], live: { timing: { wakeMs: 300 } } });
    const awake = (t: ReturnType<typeof setup>): void => { t.registry.set(summary(SID, { pid: process.pid, cwd: dir })); };
    const real = (): string => realpathSync(dir);
    it('about its folder is answered by the message that wakes it, when the request says so', async () => {
      for (const now of [false, true]) for (const picked of ['no', 'yes'] as const) {
        const t = asleep(); t.prepare(x => { x.folder = { path: real(), picked, now }; const look = setInterval(() => { if (!x.folder) { clearInterval(look); awake(t); } }, 5); });
        expect(await t.send('carry on now', { trust: true }), picked).toMatchObject({ ok: true });
        expect([t.tuis.length, texts(t.tui), t.tui.writes.filter(w => w === '\r').length, t.tui.killed]).toEqual([1, ['carry on now'], 2, false]); // the answer, and the message
      }
    });
    it('and by nothing else: not without that, not about another folder, not when the folder brings something, not in a session that runs', async () => {
      for (const [name, trust, path, more] of [['not said', undefined, real(), undefined], ['another', true, '/somewhere/else', undefined], ['brings hooks', true, real(), '⚠ This folder configures hooks that can run commands without asking, declared in .claude/settings.json']] as const) {
        const t = asleep(); t.prepare(x => { x.folder = { path, picked: 'no', ...(more ? { more } : {}) }; });
        expect(await t.send('carry on now', trust ? { trust } : {}), name).toMatchObject({ ok: false, error: 'blocked', prompt: { kind: 'trust' } }); expect([t.tui.writes, texts(t.tui)], name).toEqual([[], []]);
      }
      const t = setup({ sessions: [summary(SID, { pid: process.pid, cwd: dir })] }); await t.ready(); t.tui.folder = { path: real(), picked: 'yes' }; t.tui.paintSoon(); await sleep(30);
      expect(await t.send('x', { trust: true })).toMatchObject({ ok: false, error: 'blocked' }); expect(t.tui.writes).toEqual([]);
    });
    it('about the folder it was started in, when it is in a worktree by now', async () => { // Claude Code goes by the first one (2.1.337)
      const tree = join(dir, '.claude/worktrees/fox'); mkdirSync(tree, { recursive: true });
      const moved = (o: object = {}) => summary(SID, { attachable: false, state: 'done', pid: undefined, cwd: tree, startCwd: dir, ...o });
      const t = setup({ sessions: [moved()], live: { timing: { wakeMs: 300 } } });
      t.prepare(x => { x.folder = { path: real(), picked: 'no' }; const look = setInterval(() => { if (!x.folder) { clearInterval(look); t.registry.set(moved({ attachable: true, pid: process.pid })); } }, 5); });
      expect(await t.send('carry on now', { trust: true })).toMatchObject({ ok: true }); expect(texts(t.tui)).toEqual(['carry on now']);
      const u = setup({ sessions: [moved()], live: { timing: { wakeMs: 300 } } }); u.prepare(x => { x.folder = { path: '/somewhere/else', picked: 'no' }; });
      expect(await u.send('carry on now', { trust: true })).toMatchObject({ ok: false, error: 'blocked' }); expect(u.tui.writes).toEqual([]);
    });
    it('about an old, large conversation: it goes on as it is', async () => {
      const old = { title: 'This session is 9h 12m old and 412.5k tokens.', body: 'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.', options: ['Resume from summary (instant, recommended)', 'Resume full session as-is', 'Don’t ask again'] };
      const large = { title: 'Resume this conversation?', body: 'This conversation has been inactive for 9h and is 412k tokens long. Resuming it will use about 5% of your 5-hour usage limit.', options: ['Resume', 'Start a new conversation'] };
      for (const [q, n] of [[old, 2], [large, 1], [{ ...large, options: ['Start a new conversation', 'Resume'] }, 2]] as [typeof old, number][]) {
        const t = asleep(); t.prepare(x => { x.ask(q); setTimeout(() => awake(t), 80); });
        expect(await t.send('carry on now', { trust: true }), q.title).toMatchObject({ ok: true }); expect([t.tui.picked, texts(t.tui)]).toEqual([[n], ['carry on now']]);
        const u = setup(); await u.ready(); u.tui.ask(q); await sleep(30); expect(await u.send('and now')).toMatchObject({ ok: true }); expect([u.tui.picked, texts(u.tui)]).toEqual([[n], ['and now']]); // also in one that runs
      }
      for (const q of [{ ...old, options: ['Resume from summary (instant, recommended)', 'Don’t ask again'] }, { ...large, title: 'Resume this conversation now?' }, { ...large, options: ['Resume', 'Something else'] }]) {
        const t = setup(); await t.ready(); t.tui.ask(q); await sleep(30); expect(await t.send('x')).toMatchObject({ ok: false, error: 'blocked' }); expect([t.tui.picked, t.tui.writes]).toEqual([[], []]);
      }
    });
    it('and the same for a press that only wakes it', async () => {
      const t = asleep(); t.prepare(x => { x.folder = { path: real(), picked: 'no' }; const look = setInterval(() => { if (!x.folder) { clearInterval(look); awake(t); } }, 5); });
      expect(await t.live.wake!(SID, { trust: true })).toEqual({ ok: true }); expect([texts(t.tui), t.tui.killed]).toEqual([[], false]);
      const u = asleep(); u.prepare(x => { x.folder = { path: '/somewhere/else', picked: 'no' }; }); expect(await u.live.wake!(SID, { trust: true })).toMatchObject({ ok: false, error: 'blocked' }); expect(u.tui.writes).toEqual([]);
      const v = setup({ sessions: [summary(SID, { kind: 'ended', attachable: false, pid: undefined, shortId: undefined })] }); expect(await v.live.wake!(SID, { trust: true })).toMatchObject({ ok: false, error: 'not-attachable' }); expect(v.tuis).toHaveLength(0);
    });
    it('one after the other, and only by a message', async () => {
      const t = asleep(), q = { title: 'This session is 2d old and 300k tokens.', body: 'Resuming the full session uses a lot.', options: ['Resume from summary (instant, recommended)', 'Resume full session as-is', 'Don’t ask again'] };
      t.prepare(x => { x.folder = { path: real(), picked: 'no' }; const look = setInterval(() => { if (!x.folder) { clearInterval(look); x.ask(q); setTimeout(() => awake(t), 60); } }, 2); });
      expect(await t.send('go on', { trust: true })).toMatchObject({ ok: true }); expect([t.tui.picked, texts(t.tui)]).toEqual([[2], ['go on']]);
      const u = setup(); await u.ready(); u.tui.ask(q); await sleep(30); await u.live.interrupt(SID); expect(await u.live.drive!(SID, d => chooseEffort(d, 'high'), (message: string): any => ({ ok: false, message }))).toMatchObject({ ok: false }); expect([u.tui.picked, u.tui.writes]).toEqual([[], []]);
    });
  });
  it('a dark session that cannot start is an error, not a wait', async () => {
    const t = setup({ sessions: [summary(SID, { attachable: false, pid: undefined })] });
    t.prepare(x => { setTimeout(() => x.exit(1, 'No such session'), 5); });
    expect((await t.send('x')).ok).toBe(false);
  });

  it('asks again before starting: attaching to a stopped session would start it', async () => {
    const t = setup();
    t.registry.next = summary(SID, { attachable: false, state: 'stopped' });
    expect(await t.send('x')).toMatchObject({ ok: false, error: 'not-attachable' });
    expect(t.registry.refreshed).toBe(1);
    expect(t.tuis).toHaveLength(0);
  });

  it('does not start for a process that is gone', async () => {
    const t = setup({ sessions: [summary(SID, { pid: 2 ** 22 + 12345 })] });
    expect(await t.send('x')).toMatchObject({ ok: false, error: 'not-attachable' });
    t.live.subscribe(SID, () => {});
    await sleep(30);
    expect(t.tuis).toHaveLength(0);
  });

  it('types nothing into the list of sessions: a new client first', async () => {
    const t = setup({ live: { timing: { awayMs: 10_000 } } });
    await t.ready();
    const first = t.tui;
    first.view = 'agents';
    first.paintSoon();
    await sleep(30);
    expect((await t.send('hello')).ok).toBe(true);
    expect(t.tuis).toHaveLength(2);
    expect(first.killed).toBe(true);
    expect(first.newSessions).toEqual([]);
    expect(first.writes).toEqual([]);
    expect(texts(t.tui)).toEqual(['hello']);
  });

  it('goes back by itself when the client shows the list of sessions', async () => {
    const t = setup();
    const state = await t.ready();
    t.tui.view = 'agents';
    t.tui.paintSoon();
    await until('back', () => t.tuis.length === 2 && state().attach === 'ready' && !!state().box);
  });

  it('and stays away when the session has ended', async () => {
    const t = setup();
    const state = await t.ready();
    t.registry.next = summary(SID, { attachable: false, state: 'stopped' });
    t.tui.view = 'agents';
    t.tui.paintSoon();
    await until('off', () => state().attach === 'off');
    await sleep(60);
    expect(t.tuis).toHaveLength(1);
  });

  it('a client that shows the list again after being replaced is left alone', async () => {
    const t = setup();
    t.prepare(x => { x.view = 'agents'; });
    let state = t.live.state(SID);
    t.live.subscribe(SID, s => { state = s; });
    const term = await t.live.openTerminal(SID, 120, 40);
    let ended = false, data = '';
    term.onExit(() => { ended = true; });
    term.onData(d => { data += String(d); });
    await until('failed', () => state.attach === 'failed');
    await sleep(80);
    expect(t.tuis).toHaveLength(2);
    expect(state.error).toMatch(/list of sessions/);
    expect([ended, t.tui.killed]).toEqual([false, false]); // whoever looks at it can go back
    data = '';
    t.tui.view = 'session';
    t.tui.paintSoon();
    await until('back', () => state.attach === 'ready' && state.box && data.length > 0);
    expect(state.error).toBeUndefined();
    expect(t.tuis.every(x => x.newSessions.length === 0 && x.writes.length === 0)).toBe(true);
    term.close();
  });

  it('a send to a client that stays in the list is refused soon, and types nothing', async () => {
    const t = setup({ live: { timing: { readyMs: 60_000 } } });
    t.prepare(x => { x.view = 'agents'; });
    expect(await t.send('hello')).toMatchObject({ ok: false, error: 'attach-failed', message: expect.stringMatching(/list of sessions/) as string });
    expect(t.tuis.every(x => x.newSessions.length === 0 && x.writes.length === 0)).toBe(true);
  });

  it.each(['my session', ''])('a reply that looks like the list locks nobody out (name %j)', async name => {
    const t = setup();
    t.prepare(x => { x.header = false; x.name = name; x.busy = true; x.transcript = Array.from({ length: 60 }, (_, i) => (i % 2 ? '  ▐▌ New sessions: none' : '  ▐▛ Claude Code v2.1.330')); });
    const state = await t.ready();
    expect(state().modelName).toBeUndefined();
    expect(await t.live.interrupt(SID)).toEqual({ ok: true });
    expect((await t.send('please stop')).ok).toBe(true);
    await sleep(60);
    expect([t.tuis.length, state().attach, texts(t.tui)]).toEqual([1, 'ready', ['please stop']]);
    t.tui.ask(permission());
    await until('prompt', () => state().prompt);
    expect(state().prompt).toMatchObject({ kind: 'permission', body: 'touch x', needsTerminal: false });
    expect(await t.live.answer(SID, pick(state().prompt!, '3'))).toEqual({ ok: true });
  });

  it('a question that counts down takes an answer, and shows the time', async () => {
    const t = setup(), state = await t.ready();
    let left = 108;
    t.tui.ask(permission({ note: () => `⚠ Claude Code will automatically block this request in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}, to avoid holding up an unattended session` }));
    const tick = setInterval(() => { left--; t.tui.paintSoon(); }, 15);
    try {
      await until('prompt', () => state().prompt); const seen = state().prompt!;
      await until('a later time', () => state().prompt && state().prompt!.notes.join() !== seen.notes.join());
      expect(state().prompt!.sig).toBe(seen.sig);
      expect(await t.live.answer(SID, pick(seen, '1'))).toEqual({ ok: true }); // the card as it was when they began to read it
      expect(t.tui.picked).toEqual([1]);
    } finally { clearInterval(tick); }
  });

  it('another name in the frame: a new client before typing', async () => {
    const t = setup();
    await t.ready();
    t.tui.name = 'some other session';
    t.tui.render(); // not looked at yet when the send begins
    expect((await t.send('hello')).ok).toBe(true);
    expect(t.tuis).toHaveLength(2);
    expect(t.tuis[0]!.writes).toEqual([]);
  });
});

/* ------------------------------------------------------------------ answering */

describe.concurrent('answer', () => {
  async function asked(p: FakePrompt = permission()): Promise<{ t: ReturnType<typeof setup>; state: () => LiveState; prompt: LivePrompt }> {
    const t = setup();
    const state = await t.ready();
    t.tui.ask(p);
    await until('prompt', () => state().prompt);
    return { t, state, prompt: state().prompt! };
  }

  it('sends the digit and nothing else', async () => {
    const { t, prompt, state } = await asked();
    expect(prompt.options.map(o => o.label)).toEqual(['Yes', 'Yes, and always allow this', 'No']);
    expect(await t.live.answer(SID, pick(prompt, '3'))).toEqual({ ok: true });
    expect(t.tui.writes).toEqual(['3']);
    expect(t.tui.picked).toEqual([3]);
    await until('gone', () => !state().prompt && state().box);
  });

  it('refuses another signature, label or digit, with the current prompt', async () => {
    const { t, prompt } = await asked();
    for (const r of [{ ...pick(prompt, '1'), sig: 'nope' }, { ...pick(prompt, '1'), label: 'No' }, { sig: prompt.sig, digit: '9', label: 'No' }, { sig: prompt.sig, digit: '11', label: 'Yes' }, { ...pick(prompt, '3'), sig: '' }]) {
      expect(await t.live.answer(SID, r)).toMatchObject({ ok: false, error: 'changed', prompt: { sig: prompt.sig } });
    }
    expect(t.tui.writes).toEqual([]);
  });

  it('refuses when the prompt was replaced since', async () => {
    const { t, prompt, state } = await asked();
    t.tui.ask(permission({ body: 'rm -rf /' }));
    await until('second', () => state().prompt?.body === 'rm -rf /');
    const r = await t.live.answer(SID, pick(prompt, '1'));
    expect(r).toMatchObject({ ok: false, error: 'changed', prompt: { body: 'rm -rf /' } });
    expect(t.tui.writes).toEqual([]);
  });

  it('an answer to one prompt never reaches an identical one after it', async () => {
    const { t, prompt, state } = await asked();
    expect(await t.live.answer(SID, pick(prompt, '1'))).toEqual({ ok: true });
    await until('box', () => state().box && !state().prompt);
    t.tui.ask(permission());
    await until('again', () => state().prompt);
    expect(state().prompt!.sig).not.toBe(prompt.sig);
    expect(await t.live.answer(SID, pick(prompt, '1'))).toMatchObject({ ok: false, error: 'changed' });
    expect(t.tui.picked).toEqual([1]);
  });

  it('a double click answers once', async () => {
    const { t, prompt } = await asked();
    const [a, b] = await Promise.all([t.live.answer(SID, pick(prompt, '1')), t.live.answer(SID, pick(prompt, '1'))]);
    expect([a.ok, b.ok]).toEqual([true, false]);
    expect(t.tui.writes).toEqual(['1']);
  });

  // The TUI goes from one prompt to the next without showing its box in between.
  const inARow = (first: string, second: string): { first: FakePrompt; done: (t: FakeTui) => void } => {
    const p = permission({ body: first });
    return { first: p, done: t => { p.onPick = () => t.ask(permission({ body: second })); } };
  };

  it.each([['npm test', 'npm test'], ['rm -rf ./build', 'rm -rf . /build'], ['ls', 'rm -rf /']])('a double click on %j never approves %j after it', async (first, second) => {
    const t = setup();
    const state = await t.ready(), row = inARow(first, second);
    row.done(t.tui);
    t.tui.ask(row.first);
    await until('prompt', () => state().prompt);
    const card = state().prompt!, click = pick(card, '1');
    const [a, b, c] = await Promise.all([t.live.answer(SID, click), t.live.answer(SID, click), t.live.answer(SID, click)]);
    expect([b.ok, c.ok]).toEqual([false, false]);
    if (first !== second) expect(a.ok).toBe(true);
    expect([t.tui.picked, t.tui.writes]).toEqual([[1], ['1']]);
    // It can be read and answered like any other.
    await until('second', () => state().prompt?.body === second && state().prompt!.sig !== card.sig);
    expect(await t.live.answer(SID, pick(state().prompt!, '3'))).toMatchObject({ ok: true });
    expect(t.tui.picked).toEqual([1, 3]);
  });

  it('answered somewhere else: the click that was on its way reaches nothing', async () => {
    const { t, prompt, state } = await asked(permission({ body: 'rm -rf ./build' }));
    t.tui.ask(permission({ body: 'rm -rf . /build' }));
    await until('second', () => state().prompt?.body === 'rm -rf . /build');
    expect(await t.live.answer(SID, pick(prompt, '1'))).toMatchObject({ ok: false, error: 'changed', prompt: { body: 'rm -rf . /build' } });
    expect(t.tui.writes).toEqual([]);
  });

  it('any other screen in between ends a prompt, however short it is', async () => {
    const { t, prompt, state } = await asked();
    const p = t.tui.prompt;
    t.tui.prompt = undefined;
    t.tui.view = 'other';
    t.tui.header = false;
    t.tui.render();
    await sleep(12);
    t.tui.view = 'session';
    t.tui.prompt = p;
    t.tui.render();
    await until('new card', () => state().prompt && state().prompt!.sig !== prompt.sig);
    expect(await t.live.answer(SID, pick(prompt, '1'))).toMatchObject({ ok: false, error: 'changed' });
    expect(t.tui.writes).toEqual([]);
    expect((await t.live.answer(SID, pick(state().prompt!, '1'))).ok).toBe(true);
  });

  it('an answer without a reaction uses its signature up', async () => {
    const { t, prompt, state } = await asked();
    t.tui.ignore.add('1');
    const r = await t.live.answer(SID, pick(prompt, '1'));
    expect(r).toMatchObject({ ok: false, error: 'changed', prompt: { body: 'touch x' } });
    expect((r as { prompt: LivePrompt }).prompt.sig).not.toBe(prompt.sig);
    t.tui.ignore.clear();
    expect(await t.live.answer(SID, pick(prompt, '1'))).toMatchObject({ ok: false, error: 'changed' });
    expect(t.tui.picked).toEqual([]);
    await until('new card', () => state().prompt?.sig === (r as { prompt: LivePrompt }).prompt.sig);
    expect((await t.live.answer(SID, pick(state().prompt!, '1'))).ok).toBe(true);
    expect(t.tui.picked).toEqual([1]);
  });

  it('a command that looks like a rule is on the card', async () => {
    const { prompt } = await asked(permission({ body: '─── ; echo hidden part ; : ─' }));
    expect(prompt).toMatchObject({ body: '─── ; echo hidden part ; : ─', needsTerminal: false });
  });

  it('moving the highlight does not invalidate the prompt', async () => {
    const { t, prompt, state } = await asked();
    t.tui.current = 3;
    t.tui.paintSoon();
    await until('moved', () => state().prompt?.options[2]?.current);
    expect(state().prompt!.sig).toBe(prompt.sig);
    expect(await t.live.answer(SID, pick(prompt, '3'))).toEqual({ ok: true });
  });

  it('a prompt that needs the terminal is refused', async () => {
    const { t, prompt } = await asked(permission({ options: ['[ ] One', '[ ] Two'] }));
    expect(prompt.needsTerminal).toBe(true);
    expect(await t.live.answer(SID, pick(prompt, '1'))).toMatchObject({ ok: false, error: 'changed' });
    expect(t.tui.writes).toEqual([]);
  });

  it('a digit that arrived too late is taken out of the box again', async () => {
    const { t, prompt } = await asked();
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { if (d === '1') t.tui.prompt = undefined; was(d); };
    expect(await t.live.answer(SID, pick(prompt, '1'))).toMatchObject({ ok: false, error: 'changed' });
    expect(t.tui.writes).toEqual(['1', '\x7f']);
    expect(t.tui.box).toBe('');
  });

  it('no reaction is an error', async () => {
    const { t, prompt } = await asked();
    t.tui.ignore.add('1');
    expect(await t.live.answer(SID, pick(prompt, '1'))).toMatchObject({ ok: false, error: 'changed' });
  });
});

describe.concurrent('interrupt', () => {
  it('one Escape while busy', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; });
    const state = await t.ready();
    expect(state().busy).toBe(true);
    expect(await t.live.interrupt(SID)).toEqual({ ok: true });
    expect(t.tui.writes).toEqual(['\x1b']);
  });

  it('busy behind a draft', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; x.box = 'a draft'; });
    await t.ready();
    expect(await t.live.interrupt(SID)).toEqual({ ok: true });
    expect(t.tui.box).toBe('a draft');
  });

  it('busy behind a draft while text streams: the list knows', async () => {
    const t = setup({ sessions: [summary(SID, { state: 'working' })] });
    t.prepare(x => { x.busy = true; x.streaming = true; x.box = 'a draft'; });
    const state = await t.ready();
    expect(state().busy).toBe(true);
    expect((await t.live.interrupt(SID)).ok).toBe(true);
    expect([t.tui.interrupted, t.tui.box]).toEqual([1, 'a draft']);
  });

  it('never when idle, never at a prompt, never twice in a row', async () => {
    const t = setup();
    const state = await t.ready();
    expect((await t.live.interrupt(SID)).ok).toBe(false);
    t.tui.ask(permission());
    await until('prompt', () => state().prompt);
    expect((await t.live.interrupt(SID)).ok).toBe(false);
    expect(t.tui.writes).toEqual([]);
    t.tui.prompt = undefined;
    t.tui.busy = true;
    t.tui.paintSoon();
    await until('busy', () => state().busy);
    expect((await t.live.interrupt(SID)).ok).toBe(true);
    t.tui.busy = true; // something else started
    t.tui.paintSoon();
    await until('busy again', () => state().busy);
    expect(await t.live.interrupt(SID)).toMatchObject({ ok: false });
    expect(t.tui.writes).toEqual(['\x1b']);
    expect(t.tui.rewound).toBe(0);
  });

  it('says when it did not help', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; x.ignore.add('\x1b'); });
    await t.ready();
    expect(await t.live.interrupt(SID)).toMatchObject({ ok: false });
    expect(t.tui.writes).toEqual(['\x1b']);
  });

  it('half a frame neither stops it nor passes for its success', async () => {
    const t = setup({ live: { timing: { escGapMs: 0, interruptMs: 40, halfMs: 500 } } });
    t.prepare(x => { x.busy = true; x.ignore.add('\x1b'); });
    await t.ready();
    let n = 0;
    const flicker = setInterval(() => { if (n++ % 2) t.tui.render(); else t.tui.half(); }, 5);
    const said: unknown[] = [];
    for (let i = 0; i < 15; i++) said.push(await t.live.interrupt(SID));
    clearInterval(flicker);
    expect(new Set(said.map(x => JSON.stringify(x)))).toEqual(new Set([JSON.stringify({ ok: false, message: 'Escape was sent, but the session is still working.' })]));
  });

  it('counts an Escape typed in the terminal', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; });
    await t.ready();
    const term = await t.live.openTerminal(SID, 100, 30);
    term.write('\x1b');
    t.tui.busy = true;
    t.tui.paintSoon();
    await sleep(20);
    expect((await t.live.interrupt(SID)).ok).toBe(false);
    expect(t.tui.rewound).toBe(0);
  });
});

/* ---------------------------------------------------------------------- state */

describe.concurrent('state', () => {
  it('reports what is on the screen, and only changes', async () => {
    const t = setup({ items: [{ k: 'user', id: 'u', ts: 1, text: '[Image #3] hm', media: [] }] });
    const seen: LiveState[] = [];
    t.live.subscribe(SID, s => seen.push(s));
    await until('ready', () => seen.at(-1)?.attach === 'ready' && seen.at(-1)?.nextPasteNumber);
    expect(seen[0]!.attach).toBe('starting');
    expect(seen.at(-1)).toEqual({ sid: SID, attach: 'ready', box: { mode: 'message', draft: '' }, modelName: 'Haiku 5.5', footer: 'manual mode on', busy: false, nextPasteNumber: 4, viewers: 0 });
    const n = seen.length;
    for (let i = 0; i < 10; i++) { t.tui.render(); await sleep(6); }
    expect(seen.length).toBe(n);
    t.tui.box = 'x';
    t.tui.render();
    await until('draft', () => seen.at(-1)?.box?.draft === 'x');
    expect(t.live.state(SID)).toEqual(seen.at(-1));
  });

  it('a turn that ends behind a draft is told', async () => {
    const t = setup();
    const state = await t.ready();
    t.registry.set(summary(SID, { state: 'working' }));
    t.tui.box = 'a draft that was restored';
    t.tui.paintSoon();
    await until('busy', () => state().busy === true);
    t.registry.set(summary(SID, { state: 'idle' })); // the screen does not change
    await until('idle', () => state().busy === false);
    t.registry.set(summary(SID, { state: 'working' }));
    await until('busy again', () => state().busy === true);
  });

  it('half a frame changes nothing, unless it lasts', async () => {
    const t = setup({ live: { timing: { halfMs: 400, unknownMs: 4000 } } });
    t.prepare(x => { x.busy = true; x.streaming = true; });
    const state = await t.ready();
    const seen: LiveState[] = [];
    t.live.subscribe(SID, s => seen.push(s));
    for (const half of [() => t.tui.half(), () => { t.tui.busy = false; t.tui.render(); t.tui.busy = true; }]) { // no box yet; no mode line yet
      for (let i = 0; i < 4; i++) {
        half();
        await sleep(20);
        expect(t.live.state(SID)).toMatchObject({ box: { mode: 'message', draft: '' }, busy: true });
        t.tui.render();
        await sleep(20);
      }
    }
    expect(seen.filter(s => !s.box || !s.busy)).toEqual([]);
    t.tui.busy = false;
    t.tui.render();
    await until('idle', () => state().busy === false && state().box, 2000);
    t.tui.half();
    await until('no box', () => !state().box, 2000);
  });

  it('numbering starts over with a new process', async () => {
    const t = setup({ sessions: [summary(SID, { pid: process.pid })], items: [{ k: 'user', id: 'u', ts: 1, text: '[Image #3] hm', media: [] }] });
    const state = await t.ready();
    await until('number', () => state().nextPasteNumber === 4);
    t.registry.set(summary(SID, { pid: process.pid })); // seen once by the list
    t.registry.set(summary(SID, { pid: process.ppid }));
    t.tui.box = 'x';
    t.tui.render();
    await until('restarted', () => state().nextPasteNumber === 1);
  });

  it('keeps the model name after the header has scrolled away', async () => {
    const t = setup();
    const state = await t.ready();
    t.tui.header = false;
    t.tui.box = 'y';
    t.tui.render();
    await until('draft', () => state().box?.draft === 'y');
    expect(state().modelName).toBe('Haiku 5.5');
  });

  it('a tall draft says how much is out of sight', async () => {
    const t = setup();
    t.prepare(x => { x.box = Array.from({ length: 40 }, (_, i) => `row ${i}`).join('\n'); });
    const state = await t.ready();
    expect(state().box!.draft).toMatch(/^… 24 more lines above\nrow 24\n/);
  });

  it('a screen it does not know is reported after a while, for the terminal', async () => {
    const t = setup({ live: { timing: { readyMs: 300 } } });
    const state = await t.ready();
    t.tui.view = 'other';
    t.tui.header = false;
    t.tui.render();
    await until('prompt', () => state().prompt);
    expect(state().prompt).toMatchObject({ kind: 'other', needsTerminal: true, options: [] });
    await until('excerpt', () => state().prompt?.body.includes('Something nobody has seen before'));
    expect(await t.send('x')).toMatchObject({ ok: false });
    expect(t.tui.writes).toEqual([]);
    t.tui.view = 'session';
    t.tui.render();
    await until('gone', () => !state().prompt && state().box);
  });

  it('interactive sessions stay off, and are attached once they run in the background', async () => {
    const t = setup({ sessions: [summary(SID, { kind: 'interactive', attachable: false })] });
    let state = t.live.state(SID);
    t.live.subscribe(SID, s => { state = s; });
    await sleep(40);
    expect(t.tuis).toHaveLength(0);
    expect(state.attach).toBe('off');
    t.registry.set(summary(SID));
    await until('attached', () => state.attach === 'ready');
  });
});

/* --------------------------------------------------------------- attachments */

describe.concurrent('attachments', () => {
  it('are dropped when unused for a while, not before', async () => {
    const t = setup({ live: { timing: { idleMs: 50 } } });
    let state = t.live.state(SID);
    const off = t.live.subscribe(SID, s => { state = s; });
    await until('ready', () => state.attach === 'ready');
    await sleep(120);
    expect(t.tui.killed).toBe(false);
    off();
    off();
    await until('dropped', () => t.tui.killed);
    expect(t.live.state(SID).attach).toBe('off');
    expect((await t.send('again')).ok).toBe(true);
    expect(t.tuis).toHaveLength(2);
  });

  it('a send alone keeps one warm for a while', async () => {
    const t = setup({ live: { timing: { idleMs: 60 } } });
    await t.send('one');
    await t.send('two');
    expect(t.tuis).toHaveLength(1);
    await until('dropped', () => t.tui.killed);
  });

  it('at most so many: the least recently used goes, an open terminal last', async () => {
    const sessions = [1, 2, 3, 4].map(n => summary(other(n)));
    const t = setup({ sessions, live: { maxWarm: 2 } });
    const term = await t.live.openTerminal(other(1), 80, 24);
    await sleep(5);
    await t.ready(other(2));
    await sleep(5);
    await t.ready(other(3));
    expect(t.tuis.map(x => x.killed)).toEqual([false, true, false]);
    expect(t.live.state(other(2))).toMatchObject({ attach: 'off' });
    expect((await t.send('hello', {}, other(4))).ok).toBe(true);
    expect(t.tuis.map(x => x.killed)).toEqual([false, true, true, false]);
    t.registry.set(summary(other(2), { updatedAt: 5 }));
    await sleep(30);
    expect(t.tuis).toHaveLength(4); // an evicted one comes back when it is used, not by itself
    term.close();
  });

  it('come back after the client dies', async () => {
    const t = setup();
    const state = await t.ready();
    t.tui.exit(1, 'lost the connection');
    await until('second', () => t.tuis.length === 2 && state().attach === 'ready');
    expect((await t.send('hello')).ok).toBe(true);
  });

  it('do not come back for a session that ended', async () => {
    const t = setup();
    const state = await t.ready();
    t.registry.next = summary(SID, { attachable: false, state: 'stopped' });
    t.tui.exit(0, 'Session 1a2b3c4d has exited.');
    await until('off', () => state().attach === 'off');
    await sleep(80);
    expect(t.tuis).toHaveLength(1);
  });

  it('give up after several failures in a row and say why', async () => {
    const t = setup({ live: { timing: { maxRestarts: 2 } } });
    t.prepare(x => { setTimeout(() => x.exit(1, "No session matching '1a2b3c4d'"), 5); });
    let state = t.live.state(SID);
    t.live.subscribe(SID, s => { state = s; });
    await until('failed', () => state.attach === 'failed');
    expect(state.error).toContain('No session matching');
    expect(t.tuis).toHaveLength(3);
    expect(await t.send('x')).toMatchObject({ ok: false, error: 'attach-failed' });
  });

  it('let go when the list says the session is not in the background any more', async () => {
    const t = setup();
    const state = await t.ready();
    t.registry.set(summary(SID, { attachable: false, state: 'stopped' }));
    await until('dropped', () => t.tui.killed && state().attach === 'off');
    expect(t.registry.refreshed).toBeGreaterThan(1);
  });

  it('survive one wrong answer of the list', async () => {
    const t = setup();
    const state = await t.ready();
    t.registry.next = summary(SID);
    t.registry.set(summary(SID, { attachable: false }));
    await sleep(40);
    expect(t.tui.killed).toBe(false);
    expect(state().attach).toBe('ready');
  });

  it('a session that left the list leaves nothing behind, and its old cards answer nothing when it is back', async () => {
    const t = setup();
    t.prepare(x => { x.prompt = permission(); });
    for (const ends of [true, false]) { // its client ends first, or is still there
      let state = t.live.state(SID);
      const off = t.live.subscribe(SID, s => { state = s; });
      await until('prompt', () => state.prompt);
      const card = state.prompt!;
      off();
      if (ends) { t.tui.exit(0, 'Session 1a2b3c4d has exited.'); await until('off', () => t.live.state(SID).attach === 'off'); }
      expect(t.live.state(SID).modelName).toBe('Haiku 5.5');
      t.registry.set(SID);
      await until('forgotten', () => JSON.stringify(t.live.state(SID)) === JSON.stringify({ sid: SID, attach: 'off', viewers: 0 }));
      t.registry.set(summary(SID));
      state = t.live.state(SID);
      const back = t.live.subscribe(SID, s => { state = s; });
      await until('again', () => state.prompt);
      expect(state.prompt).toMatchObject({ body: card.body });
      expect(state.prompt!.sig).not.toBe(card.sig);
      expect(await t.live.answer(SID, pick(card, '1'))).toMatchObject({ ok: false, error: 'changed' });
      expect(t.tui.writes).toEqual([]);
      back();
    }
  });

  describe('that nobody uses any more', () => {
    const one = (o: { targetMs?: number; idleMs?: number } = {}): { a: Attachment; tuis: FakeTui[]; use(): Promise<void>; leave(): void; term: () => unknown } => {
      const tuis: FakeTui[] = [];
      const m = createAttachManager({
        log: { info() {}, warn() {}, error() {} }, target: async () => { await sleep(o.targetMs ?? 0); return { shortId: '1a2b3c4d', cwd: '/' }; },
        spawn: (_t, c, r) => { const x = new FakeTui(c, r); tuis.push(x); return x; }, onUpdate() {}, timing: { ...TIMING, evaluateMs: 2, backoffMs: 20, idleMs: o.idleMs ?? 60_000 }, max: 12,
      });
      const a = m.for(SID);
      return {
        a, tuis, term: () => (a as unknown as { term?: unknown }).term,
        async use() { a.subs++; await m.ensure(a); await until('ready', () => a.phase === 'ready'); },
        leave() { a.subs--; a.touch(); },
      };
    };

    it('lose their screen when the client ends', async () => {
      const x = one();
      await x.use();
      x.leave();
      expect(x.term()).toBeDefined(); // warm for a while
      x.tuis[0]!.exit(0, 'ended');
      await until('off', () => x.a.phase === 'off');
      expect(x.term()).toBeUndefined();
      await x.use(); // and start like new ones
      expect([x.tuis.length, x.a.screen?.view]).toEqual([2, 'session']);
    });

    it('are not started again', async () => {
      const x = one();
      await x.use();
      x.tuis[0]!.exit(1, 'lost');
      await until('waiting', () => x.a.phase === 'starting');
      expect(x.term()).toBeDefined(); // whoever looks at it still sees what was there
      x.leave();
      expect([x.a.phase, x.term()]).toEqual(['off', undefined]);
      await sleep(60);
      expect(x.tuis).toHaveLength(1);
    });

    it('are dropped again when they were just being started', async () => {
      const x = one({ targetMs: 60, idleMs: 30 });
      await x.use();
      x.tuis[0]!.exit(1, 'lost');
      await until('waiting', () => x.a.phase === 'starting');
      await sleep(50); // the list is being asked
      x.leave();
      await until('started', () => x.tuis.length === 2);
      await until('dropped', () => x.tuis[1]!.killed);
      expect(x.term()).toBeUndefined();
    });
  });

  it('stop() ends them all', async () => {
    const t = setup();
    await t.ready();
    await t.live.stop();
    expect(t.tui.killed).toBe(true);
    expect(await t.send('x')).toMatchObject({ ok: false });
  });
});

describe.concurrent('terminal', () => {
  const replay = async (snap: string, cols: number, rows: number): Promise<{ term: TerminalType; screen: () => ReturnType<typeof parseScreen> }> => {
    const term = new Terminal({ cols, rows, allowProposedApi: true });
    await new Promise<void>(r => term.write(snap, r));
    return { term, screen: () => parseScreen(term) };
  };

  it('starts with a snapshot, follows with the stream, and keeps the size until the last viewer leaves', async () => {
    const t = setup();
    const state = await t.ready();
    expect([t.tui.cols, t.tui.rows]).toEqual([200, 50]);
    const a = await t.live.openTerminal(SID, 100, 30);
    expect([t.tui.cols, t.tui.rows, a.cols, a.rows]).toEqual([100, 30, 100, 30]);
    await sleep(20);
    const v = await replay(await a.snapshot(), 100, 30);
    a.onData(d => v.term.write(d));
    expect(v.screen().box).toMatchObject({ draft: '', empty: true });
    a.write('typed here');
    await until('mirrored', () => state().box?.draft === 'typed here');
    await until('streamed', () => v.screen().box?.draft === 'typed here');
    expect(state().viewers).toBe(1);

    const b = await t.live.openTerminal(SID, 80, 24);
    expect([t.tui.cols, t.tui.rows]).toEqual([80, 24]);
    a.resize(101, 31); // whoever resizes last decides
    expect([t.tui.cols, t.tui.rows, b.cols]).toEqual([101, 31, 101]);
    a.close();
    expect([t.tui.cols, t.tui.rows]).toEqual([80, 24]);
    b.close();
    b.close();
    expect([t.tui.cols, t.tui.rows]).toEqual([200, 50]);
    await until('no viewers', () => state().viewers === 0);
    a.write('after closing');
    await sleep(15);
    expect(t.tui.box).toBe('typed here');
    expect(t.tuis).toHaveLength(1);
  });

  it('opens at its size when nothing was attached', async () => {
    const t = setup();
    const term = await t.live.openTerminal(SID, 90, 25);
    expect([t.tui.cols, t.tui.rows]).toEqual([90, 25]);
    term.close();
  });

  it('a small one is given more room while the deck does something, and its size back', async () => {
    const t = setup();
    t.prepare(x => { x.busy = true; });
    const state = await t.ready();
    const term = await t.live.openTerminal(SID, 45, 8), sizes: string[] = [];
    (term as unknown as { onSize(cb: (c: number, r: number) => void): void }).onSize((c, r) => sizes.push(`${c}x${r}`));
    await until('no box', () => !state().box);
    expect((await t.send('hello')).ok).toBe(true);
    expect(t.tui.queue.map(q => q.text)).toEqual(['hello']);
    expect([t.tui.cols, t.tui.rows, term.cols, term.rows]).toEqual([45, 8, 45, 8]);
    expect(await t.live.interrupt(SID)).toMatchObject({ ok: false });
    expect(t.tui.interrupted).toBe(1); // what is queued is next
    expect(sizes).toEqual(['45x24', '45x8', '45x24', '45x8']);
    term.resize(60, 30);
    sizes.length = 0;
    expect((await t.send('hello again')).ok).toBe(true);
    expect(sizes).toEqual([]); // roomy enough
    term.close();
  });

  const long = 'words '.repeat(300).trim();
  async function typingInto(x?: (t: FakeTui) => void): Promise<{ t: ReturnType<typeof setup>; term: Awaited<ReturnType<LiveService['openTerminal']>>; sent: Promise<SendResult>; bells: () => number; typedSoFar: string[] }> {
    const t = setup();
    await t.ready();
    if (x) x(t.tui);
    const term = await t.live.openTerminal(SID, 120, 40);
    await sleep(30);
    let out = '';
    term.onData(d => { out += String(d); });
    const sent = t.send(long);
    await until('typing', () => t.tui.box.length >= 300);
    return { t, term, sent, bells: () => out.split('\x07').length - 1, typedSoFar: t.tui.writes };
  }

  it('text typed during a send waits until it is done', async () => {
    const { t, term, sent, bells } = await typingInto();
    term.write('x');
    term.write('\x1b[I\x1b[<35;10;5M'); // the mouse moved
    term.write(Buffer.from('é 1'));
    expect((await sent).ok).toBe(true);
    expect(texts(t.tui)).toEqual([long]);
    expect(t.tui.writes.at(-1)).toBe('xé 1');
    expect(bells()).toBe(0);
    term.write('\r'); // and from then on keys are keys again
    expect(texts(t.tui)).toEqual([long, 'xé 1']);
  });

  it.each(['\r', '1', '12', 'y', '\x1b', '\x03', '\x1b[A', 'ok go\r', 'ok\x1b', 'x'.repeat(400)])('%j typed during a send is dropped, with a bell', async keys => {
    const { t, term, sent, bells } = await typingInto();
    term.write(keys);
    const n = t.tui.writes.length;
    expect((await sent).ok).toBe(true);
    expect(texts(t.tui)).toEqual([long]);
    expect(t.tui.writes.slice(n).filter(w => !long.includes(w) && w !== '\r' && w !== ' ')).toEqual([]);
    expect([t.tui.box, enters(t.tui), bells()]).toEqual(['', 1, 1]);
    expect(t.tui.interrupted).toBe(0);
  });

  it.each(['\r', '1', 'ok go\r', 'some text'])('%j typed during a send never reaches a prompt that opened meanwhile', async keys => {
    const { t, term, sent, bells } = await typingInto();
    term.write(keys);
    t.tui.ask(permission({ body: 'rm -rf ~/work' }));
    expect(await sent).toMatchObject({ ok: false, error: 'blocked' });
    await sleep(30);
    expect([t.tui.picked, t.tui.writes.includes(keys), bells()]).toEqual([[], false, 1]);
    term.write('3'); // typed at the prompt
    expect(t.tui.picked).toEqual([3]);
  });

  it.each(['\r', 'some text\r', 'some text'])('%j typed during a send that fails submits nothing', async keys => {
    const { t, term, sent, bells } = await typingInto(x => { let n = 0; x.mangle = s => (n++ === 1 ? s.slice(0, -5) : s); });
    term.write(keys);
    expect(await sent).toMatchObject({ ok: false, error: 'not-accepted' });
    await sleep(30);
    expect([t.tui.sent, t.tui.writes.includes(keys), bells()]).toEqual([[], false, 1]);
  });

  it('a digit typed at a prompt while the deck answers it is dropped', async () => {
    const t = setup();
    const state = await t.ready();
    t.tui.ask(permission());
    await until('prompt', () => state().prompt);
    const term = await t.live.openTerminal(SID, 120, 40);
    await sleep(40);
    const was = t.tui.write.bind(t.tui);
    t.tui.write = d => { if (d === '1') term.write('2'); was(d); };
    expect(await t.live.answer(SID, pick(state().prompt!, '1'))).toEqual({ ok: true });
    await sleep(30);
    expect([t.tui.picked, t.tui.box]).toEqual([[1], '']);
  });

  it('drops what would be typed twice or leave the session', async () => {
    const t = setup();
    await t.ready();
    const term = await t.live.openTerminal(SID, 120, 40);
    await sleep(15);
    const n = t.tui.writes.length;
    term.write('\x1b[?1;2c');
    term.write('\x1b[>0;276;0c\x1b[12;40R');
    term.write('\x1b]11;rgb:1e1e/1e1e/1e1e\x07');
    term.write('\x1b]10;rgb:ffff/ffff/ffff\x1b\\');
    term.write('\x1b[?2026;2$y');
    term.write('\x1bP>|xterm.js(5.5.0)\x1b\\');
    term.write('\x1a');
    term.write('\x1b[D');
    expect(t.tui.writes.slice(n)).toEqual([]);
    term.write('\x1b[A');
    term.write('\x1b[1;2R'); // Shift+F3
    term.write('ab');
    expect(t.tui.writes.slice(n)).toEqual(['\x1b[A', '\x1b[1;2R', 'ab']);
    await until('draft', () => t.live.state(SID).box?.draft?.endsWith('ab'));
    term.write('\x1b[D'); // with a draft it only moves the cursor
    expect(t.tui.writes.at(-1)).toBe('\x1b[D');
  });

  it('is told when the session ends, and not when the client is replaced', async () => {
    const t = setup();
    const term = await t.live.openTerminal(SID, 120, 40);
    let data = '', code: number | null | undefined;
    term.onData(d => { data += String(d); });
    term.onExit(c => { code = c; });
    t.tui.exit(1);
    await until('replaced', () => t.tuis.length === 2 && data.includes('\x1bc'));
    expect(code).toBeUndefined();
    t.registry.next = summary(SID, { attachable: false, state: 'stopped' });
    t.tui.exit(0, 'Session 1a2b3c4d has exited.');
    await until('told', () => code !== undefined);
    expect(code).toBe(0);
  });
});

/* ---------------------------------------------------------------- the real process */

describe('the real client process', () => {
  const open = (): { terminals: number; queues: number } => {
    const n = { terminals: 0, queues: 0 };
    for (const name of readdirSync('/dev/fd')) {
      try {
        const s = fstatSync(Number(name));
        if (s.isCharacterDevice()) n.terminals++;
        else if (s.isFIFO() && s.ino === 0 && s.dev === 0 && s.nlink === 0) n.queues++;
      } catch { /* the listing itself */ }
    }
    return n;
  };

  it.runIf(process.platform === 'darwin')('leaves nothing open: there are 511 terminals for the whole machine', async () => {
    const bin = join(dir, 'claude');
    const script = (s: string): void => { writeFileSync(bin, `#!/bin/sh\n${s}\n`); chmodSync(bin, 0o755); };
    const sessions = new Map(Array.from({ length: 9 }, (_, i) => [other(i), summary(other(i))] as const));
    const registry = { list: () => [...sessions.values()], get: (sid: string) => sessions.get(sid), refresh: async () => {}, onChange: () => () => {}, annotate() {} } as unknown as RegistryService;
    const history = { page: async () => { throw new Error('no'); }, subscribe: async () => { throw new Error('no'); } } as unknown as HistoryService;
    const log: Log = { info() {}, warn(m, e) { throw new Error(`${m} ${e}`); }, error(m, e) { throw new Error(`${m} ${e}`); } };
    const live = createLive({ home: tmpdir(), claudeBin: bin } as Config, log, registry, history);
    opened.push(live);
    script('sleep 0.02; echo "No session matching"; exit 1');
    const before = open();
    for (let i = 0; i < 6; i++) {
      const off = live.subscribe(other(i), () => {});
      await until('started', () => live.state(other(i)).attach === 'starting');
      await sleep(20);
      off();
    }
    await until('ended', () => open().terminals === before.terminals, 8000);
    script('cat'); // these stay until they are dropped
    for (let i = 6; i < 9; i++) live.subscribe(other(i), () => {});
    await until('three open', () => open().terminals >= before.terminals + 3);
    await live.stop();
    const after = (): { terminals: number; queues: number } => ({ terminals: open().terminals, queues: isMainThread ? open().queues : before.queues });
    await until('closed', () => JSON.stringify(after()) === JSON.stringify(before), 8000).catch(() => undefined);
    expect(after()).toEqual(before);
  });
});

/* ------------------------------------------------------------------- choosing */

describe('keys for a menu of Claude', () => {
  const no = (message: string): any => ({ ok: false, message }); // eslint-disable-line @typescript-eslint/no-explicit-any
  const menus = (o: Parameters<typeof setup>[0] = {}): ReturnType<typeof setup> => { const t = setup(o); t.prepare(x => { x.slides = true; x.commands = [...x.commands, '/effort']; }); return t; };
  const esc = (t: ReturnType<typeof setup>): number => t.tui.writes.filter(w => w === '\x1b').length;

  it('changes the effort, idle and while it works, and Escape is never needed', async () => {
    for (const busy of [false, true]) {
      const t = menus(); await t.ready(); t.tui.busy = busy; t.tui.paintSoon(); await sleep(30);
      const cards: unknown[] = []; t.tui.lag = 60; /* the menu is there for a while */ t.live.subscribe(SID, x => { if (x.prompt) cards.push(x.prompt); });
      expect(await t.live.drive!(SID, async d => { const r = await chooseEffort(d, 'xhigh'); expect(cards).toEqual([]); return r; }, no)).toEqual({ ok: true, now: 'xhigh' });
      expect([t.tui.chosen, t.tui.slider, t.tui.box, esc(t), t.tui.interrupted]).toEqual([['xhigh'], false, '', 0, 0]);
      expect(cards).toEqual([]); t.tui.slider = true; t.tui.paintSoon(); await until('one a person opened is shown', () => cards.length > 0);
    }
  });

  it('closes a menu that comes after it had given up, once, and messages go through again', async () => {
    const t = menus(); await t.ready();
    expect(await t.live.drive!(SID, async d => { d.type('/effort'); await d.waitFor(x => x.box?.draft === '/effort', 500); d.menu(true); return no('Claude has not read it yet.'); }, no)).toMatchObject({ ok: false });
    expect([esc(t), t.tui.slider]).toEqual([0, false]);
    t.tui.write('\r'); await until('closed', () => !t.tui.slider && esc(t) === 1); await sleep(120); expect(esc(t)).toBe(1);
    expect(await t.send('hello')).toMatchObject({ ok: true }); expect(t.tui.sent.map(x => x.text)).toEqual(['hello']);
    t.tui.slider = true; t.tui.paintSoon(); await sleep(200); expect([t.tui.slider, esc(t)]).toEqual([true, 1]); // one that a person opens later is theirs
  });

  it('leaves it to whoever is at the terminal', async () => {
    const t = menus(); await t.ready(); const term = await t.live.openTerminal(SID, 100, 30);
    await t.live.drive!(SID, async d => { d.menu(true); return no('x'); }, no);
    await sleep(5); term.write('/'); await sleep(30); t.tui.box = ''; t.tui.slider = true; t.tui.paintSoon(); await sleep(250);
    expect([t.tui.slider, esc(t)]).toEqual([true, 0]); term.close();
  });

  it('presses Escape only while the menu is there', async () => {
    const t = menus(); await t.ready(); t.tui.busy = true; t.tui.paintSoon(); await sleep(30);
    const r = await t.live.drive!(SID, async d => ({ ok: await d.escape(x => x.prompt?.title === 'Effort') }), no);
    expect([r.ok, esc(t), t.tui.interrupted]).toEqual([false, 0, 0]);
  });

  it('remembers what it typed and could not take back: the next message deals with it first', async () => {
    const t = menus(); await t.ready(); t.tui.ignore.add('/effort');
    expect(await t.live.drive!(SID, async d => { d.type('/effort'); return { ok: await d.takeBack() }; }, no)).toEqual({ ok: false });
    expect(await t.send('hello')).toMatchObject({ ok: false, message: expect.stringContaining('may still arrive') }); // it is on its way still
    expect(t.tui.writes.filter(w => w.includes('hello'))).toEqual([]);
    t.tui.box = '/effort'; t.tui.paintSoon(); await sleep(60); // now it is read
    expect(await t.send('hello')).toMatchObject({ ok: true }); expect(t.tui.sent.map(x => x.text)).toEqual(['hello']);
    t.tui.ignore.clear(); expect(await t.live.drive!(SID, async d => { d.type('/effort'); await d.waitFor(x => x.box?.draft === '/effort', 500); return { ok: await d.takeBack() }; }, no)).toEqual({ ok: true }); expect(t.tui.box).toBe('');
  });

  it('and so does the next change', async () => {
    const t = menus(); await t.ready(); t.tui.ignore.add('\r');
    expect(await t.live.drive!(SID, async d => { d.type('/effort'); await d.waitFor(x => x.box?.draft === '/effort', 500); d.menu(true); d.write('\r'); await d.takeBack(true); return no('x'); }, no)).toMatchObject({ ok: false });
    expect(await t.live.drive!(SID, d => chooseEffort(d, 'high'), no)).toMatchObject({ ok: false, message: expect.stringContaining('has not reacted') }); // Enter is not read
    t.tui.ignore.clear(); t.tui.write('\r'); await until('closed', () => esc(t) === 1 && !t.tui.slider); // and opened the menu in the end
    expect(await t.live.drive!(SID, d => chooseEffort(d, 'high'), no)).toEqual({ ok: true, now: 'high' });
  });

  it('waits for no text that a question has read', async () => {
    const t = menus(); await t.ready(); t.tui.ignore.add('/effort').add('lost words');
    expect(await t.live.drive!(SID, async d => { d.type('/effort'); t.tui.ask({ title: 'Bash command', body: 'ls', options: ['Yes', 'No'] }); await d.waitFor(x => !!x.prompt, 500); return { ok: await d.takeBack() }; }, no)).toEqual({ ok: false });
    t.tui.write('2'); await until('answered', () => !t.tui.prompt); await sleep(30);
    const at = Date.now(); expect(await t.send('hello')).toMatchObject({ ok: true }); expect(Date.now() - at).toBeLessThan(1000);
    setTimeout(() => t.tui.ask({ title: 'Bash command', body: 'ls', options: ['Yes', 'No'] }), 60); expect(await t.send('lost words')).toMatchObject({ ok: false }); // and for a message
    t.tui.write('2'); await until('answered again', () => !t.tui.prompt); await sleep(30);
    expect(await t.send('hello again')).toMatchObject({ ok: true }); expect(t.tui.sent.map(x => x.text)).toEqual(['hello', 'hello again']);
  });

  it('closes its menu also when the connection was lost meanwhile', async () => {
    const t = menus({ sessions: [summary(SID, { pid: process.pid })] }); await t.ready();
    await t.live.drive!(SID, async d => { d.type('/effort'); await d.waitFor(x => x.box?.draft === '/effort', 500); d.menu(true); t.prepare(x => { x.slides = true; x.slider = true; }); t.tui.exit(1); return no('x'); }, no);
    await until('attached again', () => t.tuis.length > 1); await until('closed', () => !t.tui.slider); expect(esc(t)).toBe(1);
  });

  it('is no success when Claude was started again meanwhile', async () => {
    const child = spawn('sleep', ['30']); const t = menus({ sessions: [summary(SID, { pid: child.pid! })] });
    try {
      await t.ready();
      const r = await t.live.drive!(SID, async () => { child.kill('SIGKILL'); await new Promise(done => child.once('exit', done)); await sleep(20); return { ok: true, now: 'high' } as { ok: boolean; message?: string }; }, no);
      expect(r).toMatchObject({ ok: false, message: expect.stringContaining('started again') });
    } finally { child.kill('SIGKILL'); }
  });
});

/* ----------------------------------------------------------------- environment */

describe('child environment', () => {
  it('never passes on the deck\'s own settings or a session\'s identity', () => {
    const env = childEnv({ PATH: '/usr/bin', HOME: '/h', DECK_TOKEN: 's', CLAUDE_CODE_SSE_PORT: '1', CLAUDE_JOB_DIR: '/x', TMUX: 'x', TERM_PROGRAM: 'ghostty', COLUMNS: '80', NODE_ENV: 'test', npm_config_x: 'y', ANTHROPIC_API_KEY: 'k', LANG: 'de_DE.UTF-8', NODE_EXTRA_CA_CERTS: '/ca.pem' }, { tty: true });
    expect(env).toMatchObject({ HOME: '/h', ANTHROPIC_API_KEY: 'k', LANG: 'de_DE.UTF-8', NODE_EXTRA_CA_CERTS: '/ca.pem', TERM: 'xterm-256color', COLORTERM: 'truecolor' });
    for (const k of ['DECK_TOKEN', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_JOB_DIR', 'TMUX', 'TERM_PROGRAM', 'COLUMNS', 'NODE_ENV', 'npm_config_x']) expect(env).not.toHaveProperty(k);
    expect(env.PATH!.split(':')).toEqual(expect.arrayContaining(['/usr/bin', '/h/.local/bin', '/usr/local/bin']));
  });

  it('drops everything of the parent when started inside a session', () => {
    const env = childEnv({ PATH: '/usr/bin', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/c', AI_AGENT: 'x' }, { home: '/h', platform: 'linux' });
    expect(Object.keys(env).filter(k => /CLAUDE|ANTHROPIC|AI_AGENT/.test(k))).toEqual([]);
    expect(env).toMatchObject({ LANG: 'C.UTF-8', HOME: '/h', TERM: 'dumb' });
    expect(childEnv({ CLAUDE_CONFIG_DIR: '/c' })).toMatchObject({ CLAUDE_CONFIG_DIR: '/c' });
  });

  it('finds a program on the path', () => {
    expect(resolveBin('/abs/claude', '')).toBe('/abs/claude');
    expect(resolveBin('sh', '/nowhere:/bin')).toBe('/bin/sh');
    expect(resolveBin('no-such-program', '/bin:relative')).toBe('no-such-program');
  });
});
