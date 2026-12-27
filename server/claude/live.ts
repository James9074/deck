// Live sessions: what is on the screen, and typing into it.
//
// The rule behind everything here: look, type, look again, and press Enter only when the screen shows exactly what should be sent,
// in the mode it should be sent in. A wrong guess could send a command as a message, run a message as a command, or approve a
// permission prompt. When something does not match, nothing is submitted and the person is told what is where.

import { randomBytes } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isMainThread } from 'node:worker_threads';
import { pidAlive } from '../alive.ts';
import { composerMode, isLongPaste, safePath, sanitizePaste, sanitizeTyped, shellQuote } from '../../shared/composer.ts';
import type {
  AnswerRequest, AnswerResult, Item, LivePrompt, LiveState, Segment, SendError, SendRequest, SendResult, SessionSummary, WakeResult,
} from '../../shared/types.ts';
import { createOnce } from '../once.ts';
import type { Once } from '../once.ts';
import { HttpError } from '../services.ts';
import { spawnPty } from '../term.ts';
import type { Config, HistoryService, LiveService, Log, RegistryService, Router, Services, TermHandle, Unsub } from '../services.ts';
import { TIMING, createAttachManager, sleep } from './attach.ts';
import type { AttachTiming, Attachment, PtyLike, Target } from './attach.ts';
import { isMenu } from './choose.ts';
import { childEnv, resolveBin } from './env.ts';
import { brings, goOnDigit, question } from './trust.ts';
import { boxHolds, isUnstable, squash } from './tui.ts';
import type { Screen, ScreenBox } from './tui.ts';

export interface LiveTiming extends AttachTiming {
  readyMs: number; // a new attachment shows its first screen
  wakeMs: number; // a session that was started again shows up in the list
  settleMs: number; // two looks this far apart must agree
  settleFreshMs: number; // the same, right after attaching
  freshMs: number;
  stashMs: number;
  echoMs: number; // typed text appears in the box
  lateMs: number; // and this long while nothing in it has moved: on a busy machine Claude reads what was typed seconds later
  glyphMs: number;
  menuMs: number;
  imageMs: number;
  imageTextMs: number; // a path that shows as text may still turn into an image
  enterGapMs: number; // Enter is a write of its own, at least this long after the last key
  enterFreshMs: number; // Enter should follow the last key within this time
  enterMaxMs: number; // and must within this
  acceptMs: number;
  recordMs: number; // a message that has left the box shows up in the record, also where the disk is slow
  queueMs: number;
  nowMs: number;
  takeMs: number; // Claude takes what is queued when it is told to: it moves commands to the background first
  answerMs: number;
  interruptMs: number;
  emitMs: number;
  halfMs: number; // a frame that is drawn in parts is whole again within this
  otherMs: number; // an unrecognized prompt must stay this long before it is shown
  unknownMs: number;
}

export const LIVE_TIMING: LiveTiming = {
  ...TIMING,
  readyMs: 20_000, wakeMs: 6000, settleMs: 80, settleFreshMs: 500, freshMs: 2500, stashMs: 2500, echoMs: 2500, lateMs: 30_000, glyphMs: 2500, menuMs: 2500, imageMs: 6000, imageTextMs: 1500,
  // Claude Code holds back permission prompts for about 1.2 s after a key (measured). Enter inside that window cannot answer one.
  enterGapMs: 60, enterFreshMs: 600, enterMaxMs: 1000, acceptMs: 6000, recordMs: 12_000, queueMs: 900, nowMs: 3000, takeMs: 10_000 /* up to 4.5 s measured */, answerMs: 4000, interruptMs: 3000, emitMs: 100, halfMs: 250, otherMs: 600, unknownMs: 4000,
};

/** Input over 800 characters that arrives at once is turned into "[Pasted text]" (measured), so typing comes in pieces. */
const CHUNK = 320;
const MAX_TYPED = 30_000; // about 100 pieces, each looked at
const PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~';
const STASH = '\x13', SEND_NOW = '\x18\x13', BACKSPACE = '\x7f', KILL_LINE = '\x15', ENTER = '\r', ESC = '\x1b', DOWN = '\x1b[B';

export interface LiveOptions {
  spawn?: (t: Target, cols: number, rows: number) => PtyLike;
  timing?: Partial<LiveTiming>;
  maxWarm?: number;
  /** Asked each time an attachment falls idle; wins over timing.idleMs. */
  idleMs?: () => number;
  /** Why a session may not be written to, woken or attached to (local.ts). */
  refuse?: (sid: string, use: 'attach' | 'send' | 'wake') => Promise<string | undefined>;
  blind?: (sid: string) => string | undefined; // the model it runs on, when that takes only text
}

type Failure = Extract<SendResult, { ok: false }>;

/** What the box shows, with its white space. */
const keyOf = (s: Screen | undefined): string => (s?.box ? `${s.box.mode}\0${s.box.draft}\0${s.box.rows.length}\0${s.box.hiddenAbove}` : '');
/** Another box than `was`. A screen without its box says nothing: it is half a frame. */
const moved = (s: Screen | undefined, was: string): boolean => !!s?.box && keyOf(s) !== was;
/** These words are in the box, alone or among others. */
const inIt = (box: ScreenBox, text: string): boolean => {
  const want = squash(text);
  return want !== '' && (box.content.includes(want) || (box.hiddenAbove > 0 && box.content !== '' && (want.endsWith(box.content) || box.content.endsWith(want.slice(-120)))));
};

/** Stops a send: nothing was submitted, or it is not certain. */
class Stop extends Error {
  readonly result: Failure;
  constructor(error: SendError, message: string, prompt?: LivePrompt, certain?: false) { super(message); this.result = { ok: false, error, message, ...(prompt ? { prompt } : {}), ...(certain === false ? { certain } : {}) }; }
}

/* --------------------------------------------------------------- what to do */

export type Step =
  | { k: 'type'; text: string }
  | { k: 'paste'; text: string }
  | { k: 'image'; path: string; n: number }
  | { k: 'ref'; n: number }
  | { k: 'command'; name: string };

/** Pieces for separate writes. Never a single character: alone, a digit, "!" or "?" is a key. */
export function chunks(text: string, max = CHUNK): string[] {
  const chars = [...text], out: string[] = [];
  let cur = '';
  for (const ch of chars) {
    if (cur && cur.length + ch.length > max) { out.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) out.push(cur);
  const last = out.at(-1), prev = out.at(-2);
  if (last && prev && [...last].length === 1) {
    const p = [...prev];
    out.splice(-2, 2, p.slice(0, -1).join(''), p.at(-1)! + last);
  }
  return out;
}

/**
 * Marks that only change the direction of text. People paste them without knowing (contacts, chats, Windows paths) and the TUI does not
 * take them: it shows the text without the mark and then ignores Enter (measured). So they are left out of what is typed.
 */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const typed = (text: string): string => sanitizeTyped(text).replace(DIRECTION, '');
/** A path that can be typed. Without one of its characters it would name another file. */
const typedPath = (path: string): string | null => (typed(path) === path ? safePath(path) : null);

export const mention = (path: string): string | null => {
  if (!typedPath(path)) return null;
  if (!/[\s"'()]/.test(path)) return `@${path} `;
  return path.includes('"') ? null : `@"${path}" `;
};

/** Turn the segments into steps. Throws Stop for what cannot be sent. */
export function planMessage(segments: readonly Segment[]): Step[] {
  const steps: Step[] = [];
  const type = (text: string): void => {
    if (!text) return;
    const last = steps.at(-1);
    if (last?.k === 'type') last.text += text; else steps.push({ k: 'type', text });
  };
  for (const s of segments) {
    if (s.t === 'text') type(typed(s.text));
    else if (s.t === 'paste') { if (isLongPaste(s.text)) { const text = sanitizePaste(s.text); if (text) steps.push({ k: 'paste', text }); } else type(typed(s.text)); }
    else if (s.t === 'imageRef') steps.push({ k: 'ref', n: s.n });
    else if (s.t === 'image') {
      const path = safePath(s.path);
      if (!path) throw new Stop('paste-failed', 'An image has an unusable path.');
      steps.push({ k: 'image', path, n: s.n });
    } else {
      const m = mention(s.path);
      if (!typedPath(s.path)) throw new Stop('paste-failed', 'A file has an unusable path.');
      const last = steps.at(-1);
      const space = !last || (last.k === 'type' && /\s$/.test(last.text)) ? '' : ' ';
      type(space + (m ?? `${s.path} `));
    }
  }
  if (!steps.length || steps.every(s => s.k === 'type' && !s.text.trim())) throw new Stop('not-accepted', 'There is nothing to send.');
  if (steps.some(s => s.k === 'type' && s.text.length > MAX_TYPED)) throw new Stop('not-accepted', 'This is too long to type. Paste it or attach it as a file.');

  const first = steps[0]!;
  if (first.k === 'type') {
    first.text = first.text.replace(/^[\s\n]+/, '');
    if (!first.text) { steps.shift(); return planMessageStart(steps); }
  }
  return planMessageStart(steps);
}

function planMessageStart(steps: Step[]): Step[] {
  const first = steps[0]!;
  if (first.k === 'type') {
    if (composerMode(first.text) === 'command') {
      const name = /^\S+/.exec(first.text)![0];
      if (name === '/') throw new Stop('not-accepted', 'Type a command after the slash.');
      if (/^\/(exit|quit)$/.test(name)) throw new Stop('not-accepted', `${name} only detaches a terminal; the session would go on. Use Stop to end it.`);
      const rest = first.text.slice(name.length);
      return [{ k: 'command', name }, ...(rest ? [{ k: 'type', text: rest } as Step] : []), ...steps.slice(1)];
    }
    // "!" would start shell mode. A lone character is a key ("?" opens the help, "1" may answer a question on the screen).
    if (first.text.startsWith('!') || [...first.text].length === 1) first.text = ` ${first.text}`;
  } else if (first.k === 'paste' && first.text.startsWith('!')) steps.unshift({ k: 'type', text: ' ' });
  return steps;
}

/** The command line for shell mode, on one line of typing. */
export function planShell(segments: readonly Segment[]): string {
  let cmd = '';
  for (const s of segments) {
    if (s.t === 'text' || s.t === 'paste') cmd += typed(s.text);
    else if (s.t === 'image' || s.t === 'file') {
      const path = typedPath(s.path);
      if (!path) throw new Stop('paste-failed', 'A file has an unusable path.');
      cmd += (cmd && !/\s$/.test(cmd) ? ' ' : '') + shellQuote(path) + ' ';
    }
  }
  cmd = cmd.trim();
  if (!cmd) throw new Stop('not-accepted', 'There is no command to run.');
  return cmd;
}

/** A trailing word that can open a menu, or a backslash, which turns Enter into a new line. */
const needsSpace = (text: string): boolean => text.endsWith('\\') || /(^|\s)[@#/:~$&]\S*$/.test(text.replace(/\[(?:Image|Pasted ?text) ?#[^\]]*\]$/, ''));

/* ------------------------------------------------------------------ service */

/**
 * What a failed send typed and could not take back. `was`: the box before it was typed; `moved`: it has been another one since, so Claude has
 * read it. `enter`: Enter was pressed; 'unread' while the box is the one it was pressed on (`key`), else nobody knows what came of it.
 * `draft`: what was stashed for it, which comes back when it is sent. `pid`: the Claude that had it.
 */
interface Owed { text: string; mode: ScreenBox['mode']; was: string; moved: boolean; asked?: true; // a question came after it was typed
  epoch: number; at: number; since: number; enter?: 'unread' | 'maybe'; key: string; draft?: string; pid?: number }
interface Track {
  sid: string;
  subs: Set<(s: LiveState) => void>;
  json: string;
  emitTimer: NodeJS.Timeout | undefined;
  emittedAt: number;
  // prompt
  hash: string | undefined;
  epoch: number;
  gen: number;
  answered: number | undefined; // the generation a key was sent to; it is never answered again
  answering: boolean; // and the screen has not shown yet what came of it
  since: number;
  shown: LivePrompt | undefined;
  lastSeen: number;
  unknownSince: number;
  excerpt: string;
  // the last whole frame
  box: ScreenBox | undefined;
  busyAt: number;
  // sending
  chain: Promise<unknown>;
  turns: number;
  owed: Owed | undefined; // what a failed send typed and could not take back
  menu: { at: number; epoch: number; pid?: number } | undefined; // Enter was written for a menu of Claude's, and nobody has seen it go
  driving: boolean; closing: boolean;
  // numbering: it restarts with the process
  highest: number | undefined;
  pid: number | undefined;
  counting: boolean;
}

export function createLive(config: Config, log: Log, registry: RegistryService, history: HistoryService, o: LiveOptions = {}): LiveService {
  const T: LiveTiming = { ...LIVE_TIMING, ...o.timing };
  if (o.idleMs) Object.defineProperty(T, 'idleMs', { get: o.idleMs });
  const tracks = new Map<string, Track>(), refuse = o.refuse, blind = o.blind;
  const boot = randomBytes(3).toString('hex');
  let inFlight = 0, generations = 0, stopped = false;

  const manager = createAttachManager({ log, spawn: o.spawn ?? ((t, cols, rows) => spawnAttach(config, t, cols, rows)), timing: T, max: o.maxWarm ?? 12, onUpdate, target });

  /* ---- sessions */

  const canAttach = (s: SessionSummary | undefined): s is SessionSummary & { shortId: string } =>
    !!s && s.kind === 'background' && s.attachable && s.state !== 'stopped' && /^[0-9a-f]{8}$/.test(s.shortId ?? '');

  /** A background session without a process. Attaching starts it again under the same id, so only a message that someone sends to it does. */
  const dark = (s: SessionSummary | undefined): s is SessionSummary & { shortId: string } => !!s && s.kind === 'background' && !s.attachable && s.pid === undefined && /^[0-9a-f]{8}$/.test(s.shortId ?? '');
  const waking = new Set<string>();

  /** Asked right before every start: attaching to a stopped session would start it again. */
  async function target(sid: string): Promise<Target | string | null> {
    const wake = waking.has(sid);
    if (!wake && !canAttach(registry.get(sid))) return null;
    await registry.refresh();
    const s = registry.get(sid), on = canAttach(s) && (s.pid === undefined || running(s.pid));
    if (!s?.shortId || !(on || (wake && dark(s)))) return null;
    return await refuse?.(sid, on ? 'attach' : 'wake') ?? { shortId: s.shortId, cwd: s.cwd };
  }

  function track(sid: string): Track {
    let t = tracks.get(sid);
    if (!t) {
      t = {
        sid, subs: new Set(), json: '', emitTimer: undefined, emittedAt: 0, hash: undefined, epoch: 0, gen: 0, answered: undefined, answering: false, since: 0, shown: undefined, lastSeen: 0,
        unknownSince: 0, excerpt: '', box: undefined, busyAt: 0, owed: undefined, menu: undefined, driving: false, closing: false, chain: Promise.resolve(), turns: 0, highest: undefined, pid: undefined, counting: false,
      };
      tracks.set(sid, t);
    }
    return t;
  }

  /** Nothing is kept of a session that left the list, once nobody uses it. */
  function forgetGone(sid: string): void {
    const a = manager.get(sid);
    if (registry.get(sid) || a?.used || a?.alive || tracks.get(sid)?.turns) return;
    manager.forget(sid);
    tracks.delete(sid);
  }

  const offRegistry = registry.onChange(() => {
    for (const t of tracks.values()) {
      const a = manager.get(t.sid), s = registry.get(t.sid), ok = canAttach(s);
      if (s?.pid !== undefined) { if (t.pid !== undefined && t.pid !== s.pid) t.highest = 0; t.pid = s.pid; }
      if (ok && t.subs.size && a && !a.alive && !a.evicted && a.phase === 'off') void manager.ensure(a);
      else if (!ok && a?.alive && a.ops === 0 && !waking.has(t.sid)) void leave(a);
      if (t.subs.size) onUpdate(t.sid); // behind a draft only the list knows whether Claude is busy
      forgetGone(t.sid);
    }
  });

  const leaving = new Set<string>();
  /** The list says the session ended. Ask once more: one failed poll must not close a terminal. */
  async function leave(a: Attachment): Promise<void> {
    if (leaving.has(a.sid)) return;
    leaving.add(a.sid);
    try {
      await registry.refresh();
      if (!canAttach(registry.get(a.sid)) && a.alive && a.ops === 0 && !waking.has(a.sid)) a.drop('gone', 'This session is not running in the background any more.');
      forgetGone(a.sid);
    } catch { /* asked again on the next change */ } finally { leaving.delete(a.sid); }
  }

  /* ---- state */

  function state(sid: string): LiveState {
    const a = manager.get(sid), t = tracks.get(sid);
    if (!a) return { sid, attach: 'off', viewers: 0 };
    const s = a.alive ? a.screen : undefined;
    const st: LiveState = { sid, attach: a.phase, viewers: a.viewers.size };
    if (a.error) st.error = a.error;
    const box = s && t && halfDrawn(t, s) ? t.box : s?.box;
    if (box) st.box = { mode: box.mode, draft: draftText(box) };
    if (t?.shown && a.alive) st.prompt = t.shown;
    if (a.modelName) st.modelName = a.modelName;
    if (a.footer) st.footer = a.footer;
    if (s && !st.prompt) st.busy = isBusy(sid, s) || (!!t && Date.now() - t.busyAt < T.halfMs);
    if (t?.highest !== undefined) st.nextPasteNumber = t.highest + 1;
    return st;
  }

  /** With a draft in the box the footer does not say "esc to interrupt", and while text streams there is no spinner either. */
  const isBusy = (sid: string, s: Screen): boolean => s.busy || s.queued || (!!s.box && !s.box.empty && registry.get(sid)?.state === 'working');

  /**
   * The screen is read between two writes of the client, so it can be half a frame: without its box, or without the line that says Claude
   * is busy. What the last whole one said holds for a moment.
   */
  const halfDrawn = (t: Track, s: Screen): boolean => !s.box && !s.prompt && s.view !== 'agents' && Date.now() - t.unknownSince < T.halfMs;

  function onUpdate(sid: string): void {
    const t = track(sid), a = manager.get(sid), s = a?.alive ? a.screen : undefined, now = Date.now();
    if (a) notePrompt(t, a);
    if (a && s && !s.prompt) {
      if (isBusy(sid, s)) t.busyAt = now;
      if (halfDrawn(t, s) || (t.busyAt !== now && now - t.busyAt < T.halfMs)) later(a, T.halfMs);
    }
    if (t.owed) {
      if (moved(s, t.owed.was) || (t.owed.asked && s?.box && !s.prompt)) t.owed.moved = true; // keys are read in order: what closed the question was read after this
      if (s?.prompt) t.owed.asked = true;
      if (t.owed.enter && (s?.prompt || moved(s, t.owed.key))) t.owed.enter = 'maybe'; // a question may have been the one to read it
    }
    if (t.menu && !t.driving && !t.closing && s?.prompt && a && isMenu(s, a.lines())) {
      t.closing = true;
      void using<{ ok: boolean }>(sid, async r => { await closeMenu(r.a); return { ok: true }; }, () => ({ ok: false })).catch(e => log.error('live: a menu could not be closed', e)).finally(() => { t.closing = false; });
    }
    if (a?.screen && a.screen.maxNumber > (t.highest ?? 0) && a.screen.maxNumber < 100_000) t.highest = a.screen.maxNumber;
    if (t.emitTimer || !t.subs.size) return;
    const due = t.emittedAt + T.emitMs - Date.now();
    t.emitTimer = setTimeout(() => { t.emitTimer = undefined; emit(t); }, Math.max(0, due));
  }

  function emit(t: Track): void {
    t.emittedAt = Date.now();
    const s = state(t.sid), json = JSON.stringify(s);
    if (json === t.json) return;
    t.json = json;
    for (const cb of [...t.subs]) { try { cb(s); } catch (e) { log.error('live: a subscriber failed', e); } }
  }

  /**
   * Give every appearance of a prompt its own signature, so an answer to one can never reach an identical one after it. An appearance ends
   * with any other screen, however short, and with an answer: whatever is there after that has to be read and answered again.
   */
  function notePrompt(t: Track, a: Attachment): void {
    const s = a.alive ? a.screen : undefined, now = Date.now();
    if (!s) { t.hash = t.box = undefined; if (!a.alive) { t.shown = undefined; t.unknownSince = 0; } return; }
    if (s.box || s.prompt) t.box = s.box;
    if (s.prompt) {
      t.unknownSince = 0;
      const used = t.answered === t.gen && !t.answering;
      if (t.hash !== s.prompt.sig || t.epoch !== a.epoch || used) { t.hash = s.prompt.sig; t.epoch = a.epoch; t.gen = ++generations; t.since = now; }
      t.lastSeen = now;
      if (s.prompt.kind === 'other' && (t.driving /* our own menu */ || now - t.since < T.otherMs)) { later(a, T.otherMs); if (t.shown && t.shown.sig !== sigOf(t)) t.shown = undefined; return; }
      t.shown = { ...s.prompt, sig: sigOf(t) };
      return;
    }
    t.hash = undefined;
    if (s.box) { t.shown = undefined; t.unknownSince = 0; return; }
    // Neither a box nor a prompt: in between two screens, or something new. The card stays for a moment; it cannot be answered.
    if (t.shown && now - t.lastSeen > T.otherMs) t.shown = undefined;
    t.unknownSince ||= now;
    if (a.phase !== 'ready' && a.phase !== 'starting') return;
    if (s.view !== 'unknown' || now - t.unknownSince < T.unknownMs) { later(a, T.unknownMs); return; }
    void a.excerpt().then(x => { if (x !== t.excerpt && t.unknownSince) { t.excerpt = x; onUpdate(t.sid); } });
    t.shown = { sig: `screen.${boot}.${t.gen}`, kind: 'other', title: 'The session shows a screen the deck cannot read', body: t.excerpt, notes: [], options: [], needsTerminal: true };
  }
  const sigOf = (t: Track): string => `${t.hash}.${boot}${t.gen}`;
  const pending = new Map<Attachment, { at: number; timer: NodeJS.Timeout }>();
  /** Look again by then. The soonest counts: that look asks for the next one. */
  function later(a: Attachment, ms: number): void {
    const at = Date.now() + ms + 20, known = pending.get(a);
    if (known && known.at <= at) return;
    clearTimeout(known?.timer);
    const timer = setTimeout(() => { pending.delete(a); if (a.alive) void a.look(); }, ms + 20);
    timer.unref();
    pending.set(a, { at, timer });
  }

  /** The prompt on a screen just read, with the signature the browser knows it by. */
  function promptOf(a: Attachment, s: Screen): LivePrompt | undefined {
    if (!s.prompt) return undefined;
    const t = track(a.sid);
    return { ...s.prompt, sig: t.hash === s.prompt.sig && t.epoch === a.epoch ? sigOf(t) : '' };
  }

  /* ---- numbering */

  /** The last [Image #N] or [Pasted text #N] in the person's messages. */
  async function countNumbers(t: Track): Promise<void> {
    if (t.counting || t.highest !== undefined) return;
    t.counting = true;
    try {
      let before: string | undefined;
      for (let i = 0; i < 8; i++) {
        const page = await history.page({ sid: t.sid }, { before, limit: 200 });
        const max = lastNumber(page.items);
        if (max || !page.hasEarlier || !page.earlierCursor) { t.highest = Math.max(t.highest ?? 0, max); break; }
        before = page.earlierCursor;
      }
      onUpdate(t.sid);
    } catch { /* no transcript yet: the number is read from the screen instead */ }
    t.counting = false;
  }

  /* ---- one thing at a time per session */

  function inTurn<R>(sid: string, fn: () => Promise<R>): Promise<R> {
    const t = track(sid);
    t.turns++;
    const run = t.chain.then(async () => {
      inFlight++;
      try { return await fn(); } finally { inFlight--; t.turns--; forgetGone(sid); }
    });
    t.chain = run.catch(() => undefined);
    return run;
  }

  type Ready = { a: Attachment; s: Screen };
  type Wake = { trust: boolean };
  type NotReady = { error: 'not-attachable' | 'attach-failed' | 'gone' | 'refused'; message: string };

  /** An attachment that shows this session for certain, and a screen that holds still. */
  async function ready(sid: string, wake?: Wake): Promise<Ready | NotReady> {
    const on = async (r: Ready | NotReady): Promise<Ready | NotReady> => ('error' in r || !wake ? r : goOn(r, wake));
    if (!wake || !dark(registry.get(sid))) return on(await readyNow(sid, false));
    const why = await refuse?.(sid, 'wake');
    if (why) return { error: 'refused', message: why };
    waking.add(sid);
    try {
      const r = await on(await readyNow(sid, true));
      if ('error' in r) return r;
      // the list has to see it run, or the next look at it would close the attachment again
      for (const until = Date.now() + T.wakeMs; !canAttach(registry.get(sid)) && Date.now() < until;) { await registry.refresh(); if (!canAttach(registry.get(sid))) await sleep(T.pollMs * 4); }
      return await on(await readyNow(sid, true)); // by now something else may be on the screen
    } finally { waking.delete(sid); }
  }
  /**
   * What Claude asks before it goes on with a session, answered by the message that is sent to it: the question about the folder, when the request
   * says so and the message wakes it (trust.ts), and whether an old, large conversation is to be summed up first. It goes on as it is. Nothing else.
   */
  async function goOn(r: Ready, wake: Wake): Promise<Ready | NotReady> {
    const { a } = r, of = registry.get(a.sid), cwd = of?.startCwd ?? of?.cwd, at = wake.trust && waking.has(a.sid) && cwd ? await realpath(cwd).catch(() => undefined) : undefined;
    const folder = at && !await brings(at, config.home) ? at : undefined;
    const key = (x: Screen | undefined): string | undefined => {
      if (!x?.prompt) return undefined;
      const q = folder ? question(a.lines(), folder) : undefined;
      return q === 'yes' ? ENTER : q === 'no' ? DOWN : goOnDigit(x.prompt);
    };
    for (let i = 0; i < 6 && r.s.prompt; i++) {
      const k = key(r.s);
      if (k === undefined) { if (waking.has(a.sid)) log.info('live: a session that was woken asks something', { kind: r.s.prompt.kind, title: r.s.prompt.title.slice(0, 80) }); return r; }
      await sleep(T.otherMs); // it takes no key in the moment it is drawn; and it has to hold still
      const now = await a.look();
      if (now && key(now) === k) {
        const what = k === ENTER || k === DOWN ? 'its folder' : 'its conversation', before = promptState(now);
        if (k !== DOWN) log.info(`live: a question about ${what} was answered by a message`);
        a.write(k);
        if (!await a.waitFor(x => key(x) !== k || promptState(x) !== before, T.answerMs)) return r; // no second key: it would reach something else
      }
      const next = await readyNow(a.sid, waking.has(a.sid));
      if ('error' in next || next.a !== a) return next;
      r = next;
    }
    return r;
  }

  async function readyNow(sid: string, wake: boolean): Promise<Ready | NotReady> {
    const s = registry.get(sid);
    if (!s) return { error: 'gone', message: 'This session does not exist any more.' };
    if (!canAttach(s) && !wake) return { error: 'not-attachable', message: s.kind === 'interactive' ? 'This session runs in its own terminal. Continue it in the background to write to it.' : 'This session is not running. Resume it first.' };
    const a = manager.for(sid);
    if (a.alive && a.mayHaveLeft) await a.restart('it may show something else');
    if (!await manager.ensure(a)) {
      return a.phase === 'off' ? { error: 'not-attachable', message: a.error ?? 'This session is not running in the background.' } : { error: 'attach-failed', message: a.error ?? 'The session could not be attached to.' };
    }
    let seen: Screen | undefined;
    for (const until = Date.now() + T.readyMs * (wake ? 4 : 1) /* a long conversation takes a while to be read */; !seen && Date.now() < until && (a.alive || a.phase === 'starting');) {
      const first = await a.waitFor(x => !!x.box || !!x.prompt || a.phase === 'failed', until - Date.now());
      if (a.phase === 'failed') break;
      if (first) seen = await settled(a, first); else await sleep(T.pollMs); // it may be starting again
      if (seen && a.mayHaveLeft) { seen = undefined; await a.restart('it may show something else'); } // noticed just now
    }
    if (!seen) {
      if (!wake && !canAttach(registry.get(sid))) return { error: 'gone', message: 'This session ended.' };
      return { error: 'attach-failed', message: a.error ?? 'The session did not show its input box.' };
    }
    return { a, s: seen };
  }

  async function settled(a: Attachment, first: Screen): Promise<Screen | undefined> {
    let prev = first;
    const until = Date.now() + T.readyMs;
    while (Date.now() < until) {
      await sleep(prev.prompt?.kind === 'other' ? Math.max(T.otherMs, T.settleMs) : a.readyFor < T.freshMs ? T.settleFreshMs : T.settleMs);
      const s = await a.look();
      if (!s) return undefined;
      if ((s.box && prev.box && s.box.content === prev.box.content && s.box.mode === prev.box.mode) || (s.prompt && prev.prompt?.sig === s.prompt.sig)) return s;
      prev = s;
    }
    return undefined;
  }

  /** Like waitFor, for what is not there any more: in half a frame it would not be either. */
  async function twice(a: Attachment, want: (s: Screen) => boolean, ms: number): Promise<Screen | undefined> {
    for (const until = Date.now() + ms; await a.waitFor(want, until - Date.now());) {
      await sleep(T.pollMs);
      const s = await a.look();
      if (s && want(s)) return s;
    }
    return undefined;
  }

  async function using<R extends { ok: boolean }>(sid: string, fn: (r: Ready) => Promise<R>, no: (n: NotReady) => R, wake?: Wake): Promise<R> {
    return inTurn(sid, async () => {
      if (stopped) return no({ error: 'attach-failed', message: 'The deck is restarting.' });
      const held = manager.for(sid); // counts as used from here, so it is not dropped while being attached
      held.begin();
      try {
        const r = await ready(sid, wake);
        return 'error' in r ? no(r) : await r.a.exclusive(() => fn(r));
      } finally { held.end(); }
    });
  }

  /* ---- send */

  async function send(sid: string, r: SendRequest, o: { wake?: boolean } = {}): Promise<SendResult> {
    let steps: Step[] = [], cmd = '';
    const why = await refuse?.(sid, 'send');
    if (why) return { ok: false, error: 'refused', message: why };
    if (r.now && r.mode === 'message' && !r.segments.length) return flushQueue(sid);
    try {
      if (r.mode === 'shell') cmd = planShell(r.segments); else steps = planMessage(r.segments);
      if (registry.get(sid)?.local && steps.some(s => s.k === 'command' && NOT_LOCAL.test(s.name))) return { ok: false, error: 'refused', message: `That is about your Claude account and its models. ${registry.get(sid)?.via ? 'An OpenRouter' : 'A local'} session does not do it.` };
      const only = steps.some(s => s.k === 'image' || s.k === 'ref') ? blind?.(sid) : undefined;
      if (only) return { ok: false, error: 'refused', message: `${only} takes only text. With a picture in the conversation it could not answer any more. Take the picture out, or choose another model.` };
      for (const s of steps) if (s.k === 'image' && !await isFile(s.path)) throw new Stop('paste-failed', 'An attached image does not exist on this machine any more.');
    } catch (e) { if (e instanceof Stop) return e.result; throw e; }
    return using<SendResult>(sid, async ready => {
      try { return await deliver(ready, r, steps, cmd); } catch (e) {
        if (e instanceof Stop) return e.result;
        throw e;
      }
    }, n => ({ ok: false, error: n.error, message: n.message }), o.wake === false ? undefined : { trust: r.trust === true });
  }

  /**
   * `shownAt`: when the box last showed what had been typed, which is when Claude had read it; `lag`: how long that took, when it is known.
   * `start`, `last`: the box before anything was typed, and as it was last looked at. `pressed`, `key`: when Enter was, and on which box.
   */
  interface Typing {
    a: Attachment; mode: ScreenBox['mode']; expected: string; stashed: boolean; draft?: string; numbers: Record<number, number>; command?: string;
    shownAt: number; lag: number | undefined; start: string; last: string; pressed?: number; key: string; epoch: number; pid: number | undefined;
  }
  const typing = (a: Attachment, o: Partial<Typing> = {}): Typing => ({ a, mode: 'message', expected: '', stashed: false, numbers: {}, shownAt: 0, lag: undefined, start: '', last: '', key: '', epoch: a.epoch, pid: registry.get(a.sid)?.pid, ...o });
  /** The Claude and the connection it was typed into: a daemon that gives up on a stuck one starts another, and that one's box is empty. */
  const same = (w: Typing): boolean => w.a.epoch === w.epoch && (w.pid === undefined || running(w.pid));
  const replaced = (w: Typing): Stop => new Stop('not-accepted', w.pressed === undefined ? 'Claude was started again while the message was being typed. Nothing was sent.' : 'Claude was started again right after Enter. Check whether the message arrived.', undefined, w.pressed === undefined ? undefined : false);

  /** The request says what an earlier one had typed. Numbers of images and pastes are Claude's: with those it counts as the same. */
  const sameWords = (owed: string, r: SendRequest, steps: readonly Step[], cmd: string): boolean => {
    if (r.mode === 'shell') return squash(owed) === squash(cmd);
    if (/\[(?:Image|Pasted ?text) ?#/.test(owed)) return steps.some(x => x.k === 'image' || x.k === 'paste');
    return squash(owed) === squash(steps.map(x => (x.k === 'type' || x.k === 'paste' ? x.text : x.k === 'command' ? x.name : '')).join(''));
  };

  async function deliver({ a, s }: Ready, r: SendRequest, steps: Step[], cmd: string): Promise<SendResult> {
    const now = await settle(a, s, owed => sameWords(owed, r, steps, cmd));
    if (now === 'sent') return { ok: true, queued: false, numbers: {} };
    const before = await emptyBox(a, now);
    const w = typing(a, { stashed: before.stashedNow, start: before.key, last: before.key, ...(before.draft !== undefined ? { draft: before.draft } : {}) });
    const watch = watchTranscript(a.sid);
    try {
      if (r.mode === 'shell') await typeShell(w, cmd); else for (const step of steps) await doStep(w, step);
      return await submit(w, r, watch, before.busy);
    } catch (e) {
      if (!(e instanceof Stop) || !w.expected) throw e;
      const back = await takeBack(w, e, watch);
      // Enter may have been read at the last moment: then the record has it, and saying that nothing was sent would send it twice.
      if (w.pressed && a.alive && (watch.hit() || await a.waitFor(() => watch.hit() !== undefined, back.result.certain === false ? T.recordMs : T.nowMs))) { track(a.sid).owed = undefined; return { ok: true, queued: false, numbers: w.numbers }; }
      throw back;
    } finally { watch.stop(); }
  }

  const perhaps = (): Stop => new Stop('not-accepted', 'It is not certain whether the message arrived. Check before sending it again.', undefined, false);

  /**
   * What was typed goes out of the box again, so a second try starts with an empty one. What cannot be taken back is remembered: the next
   * send deals with it first. While Enter is unread a key behind it would meet what comes after: the draft it brings back.
   */
  async function takeBack(w: Typing, e: Stop, watch: Watch): Promise<Stop> {
    const { a } = w, said = left(w), text = w.expected;
    if (!a.alive || watch.hit()) return e;
    const still = (): boolean => w.pressed !== undefined && !a.screen?.prompt && !moved(a.screen, w.key), unread = still();
    const owe = (enter?: Owed['enter']): void => {
      track(a.sid).owed = {
        text, mode: w.mode, was: w.start, moved: w.shownAt > 0 || moved(a.screen, w.start), epoch: w.epoch, ...(w.pid !== undefined ? { pid: w.pid } : {}), at: Date.now(), since: w.pressed ?? Date.now(), key: w.key,
        ...(enter ? { enter } : {}), ...(w.draft !== undefined ? { draft: w.draft } : {}), ...(a.screen?.prompt ? { asked: true as const } : {}),
      };
    };
    if (!same(w)) { if (w.pressed !== undefined) owe('maybe'); return replaced(w); } // that box is gone
    const unheard = (): Stop => { owe('unread'); return new Stop('not-accepted', 'Claude has not reacted to Enter yet, so the message may still arrive. Check before sending it again.', undefined, false); };
    if (unread && a.stashed !== false) return unheard();
    if (await rollback(w, text, { patience: unread ? T.lateMs / 3 : T.lateMs }).catch(() => false)) {
      if (!unread) return new Stop(e.result.error, e.message.replace(said, '').trim(), e.result.prompt);
      owe('maybe'); // it was the Enter that emptied it, or this
      return perhaps();
    }
    if (unread && still()) return unheard();
    owe(w.pressed === undefined ? undefined : 'maybe');
    return w.pressed !== undefined && !(a.screen?.box && inIt(a.screen.box, text)) && e.result.certain !== false ? perhaps() : e;
  }

  const OWED_MS = 10 * 60_000;
  /** A send before this one left something: on its way still, or in the box. 'sent': it arrived after all, and this is the same one again. */
  async function settle(a: Attachment, s: Screen, again: (text: string) => boolean): Promise<Screen | 'sent'> {
    const t = track(a.sid), o = t.owed;
    if (!o || Date.now() - o.at > OWED_MS) { t.owed = undefined; return s; }
    if (s.prompt) return s; // answered first
    if (o.pid !== undefined && !running(o.pid)) { // what it had not written down is gone with it
      const had = !!o.enter && await recorded(a.sid, o, 0);
      t.owed = undefined;
      return had && again(o.text) ? 'sent' : s;
    }
    const key = o.epoch !== a.epoch ? undefined : o.enter === 'unread' ? o.key : o.moved ? undefined : o.was;
    for (const until = Date.now() + T.lateMs; key !== undefined && !moved(s, key);) {
      const x = await a.waitFor(y => !!y.prompt || moved(y, key), until - Date.now());
      if (!x) throw new Stop('not-accepted', 'Claude has not reacted since the last message was typed. That one may still arrive, so nothing more was typed.');
      if (x.prompt) throw blocked(a, x);
      s = await settled(a, x) ?? x;
      if (s.prompt) throw blocked(a, s);
    }
    const box = s.box;
    if (o.enter) {
      const out = !box || box.empty || !inIt(box, o.text) || (o.draft !== undefined && box.content === o.draft);
      if (await recorded(a.sid, o, out && again(o.text) ? T.recordMs : 0)) { t.owed = undefined; return again(o.text) ? 'sent' : s; }
      if (out) { t.owed = undefined; if (again(o.text)) throw perhaps(); return s; }
    }
    if (!box || box.empty || (o.draft !== undefined && o.draft !== squash(o.text) && box.content === o.draft)) { t.owed = undefined; return s; }
    const whole = [1, 2, 3].map(n => o.text.repeat(n)).find(x => box.mode === o.mode && boxHolds(box, x));
    if ((whole !== undefined || leftover(box, o)) && await rollback(typing(a, { mode: box.mode, expected: whole ?? o.text }), whole ?? o.text, { ours: true })) { t.owed = undefined; return await a.look() ?? s; }
    const now = a.screen?.box ?? box;
    if (inIt(now, o.text) || leftover(now, o)) throw new Stop('box-busy', 'An earlier message is still in the session\'s input box. Open the terminal to send or clear it.');
    t.owed = undefined;
    return await a.look() ?? s;
  }

  /** What is in the box is the beginning of it: the rest was cleared, or has not been read. A few letters could be anybody's. */
  function leftover(box: ScreenBox, o: Owed): boolean {
    if (box.mode !== 'message' || o.mode !== 'message' || box.empty || box.hiddenBelow > 0) return false;
    const want = squash(o.text);
    if (box.hiddenAbove > 0) return box.content.length >= 40 && want.includes(box.content);
    if (!want.startsWith(box.content)) return false;
    let end = 0;
    return box.content.length >= 40 || o.text.split('\n').some(l => { end += squash(l).length; return end === box.content.length; });
  }

  /** The record has it. */
  async function recorded(sid: string, o: Owed, ms: number): Promise<boolean> {
    for (const until = Date.now() + ms;; await sleep(Math.min(500, T.nowMs / 2))) {
      const p = await history.page({ sid }, { limit: 60 }).catch(() => undefined);
      if (p?.items.some(i => inRecord(i, o.mode === 'shell' ? { cmd: o.text } : { text: o.text }, o.since))) return true;
      if (Date.now() >= until) return false;
    }
  }

  /** Stash what is in the box. There is one stash: a second one would overwrite the first, so then the send is refused. */
  async function emptyBox(a: Attachment, s: Screen): Promise<{ stashedNow: boolean; busy: boolean; key: string; draft?: string }> {
    if (s.prompt) throw blocked(a, s);
    let box = s.box!, stashedNow = false, busy = isBusy(a.sid, s) || s.held, key = keyOf(s), draft: string | undefined;
    if (!box.empty) {
      if (a.stashed !== false) {
        throw new Stop('box-busy', a.stashed
          ? 'The session\'s input box holds a draft and another draft is already stashed. Open the terminal to send or clear one of them.'
          : 'The session\'s input box holds a draft and it cannot be told whether another one is stashed. Open the terminal to clear it.');
      }
      draft = box.content;
      a.write(STASH);
      const after = await soon(a, x => !!x.prompt || !!x.box?.empty, T.stashMs, key);
      if (after?.prompt) throw blocked(a, after);
      if (!after?.box) throw new Stop('box-busy', 'The draft in the session\'s input box could not be put aside. Nothing was sent.');
      box = after.box;
      key = keyOf(after);
      stashedNow = true;
      busy ||= after.busy;
    }
    if (box.mode === 'shell') {
      a.write(BACKSPACE);
      const after = await soon(a, x => !!x.prompt || (x.box?.mode === 'message' && x.box.empty), T.glyphMs, key);
      if (after?.prompt) throw blocked(a, after);
      if (!after) throw new Stop('box-busy', 'The session\'s input box is in shell mode and could not be switched back. Nothing was sent.');
      key = keyOf(after);
    }
    return { stashedNow, busy, key, ...(draft !== undefined ? { draft } : {}) };
  }

  const blocked = (a: Attachment, s: Screen): Stop => new Stop('blocked', 'The session is waiting for an answer. Answer it first.', promptOf(a, s));

  const left = (w: Typing): string => `What was typed is still in the session's input box.${w.stashed ? ' The draft from before is stashed: Ctrl+S in the empty box brings it back.' : ''}`;

  /** waitFor, and on for as long as nothing in the box has moved since before it was typed: until then Claude has not read it. */
  async function soon(a: Attachment, want: (s: Screen) => boolean, ms: number, was: string, late = T.lateMs): Promise<Screen | undefined> {
    const s = await a.waitFor(want, ms);
    if (s || moved(a.screen, was)) return s;
    return await a.waitFor(x => want(x) || moved(x, was), late) && a.waitFor(want, ms);
  }

  /** Wait until the box shows what was typed. `was`: the box before that. */
  async function echo(w: Typing, was?: string): Promise<Screen> {
    const good = (x: Screen): boolean => !!x.prompt || (!!x.box && x.box.mode === w.mode && boxHolds(x.box, w.expected)), at = Date.now();
    const s = await (was === undefined ? w.a.waitFor(good, T.echoMs) : soon(w.a, good, T.echoMs, was));
    if (s && was !== undefined) { w.shownAt = Date.now(); w.lag = w.shownAt - at; }
    if (s?.box) w.last = keyOf(s);
    if (s?.prompt) throw new Stop('blocked', `The session asked something while the message was being typed. Nothing was sent. ${left(w)}`, promptOf(w.a, s));
    if (s) return s;
    const now = w.a.screen;
    if (now?.box && now.box.mode !== w.mode) throw new Stop('not-accepted', `The input box changed to ${now.box.mode === 'shell' ? 'shell' : 'message'} mode while typing. Nothing was sent. ${left(w)}`);
    throw new Stop('not-accepted', w.a.alive ? `The input box does not show what was typed. Nothing was sent. ${left(w)}` : 'The session ended while the message was being typed.');
  }

  async function type(w: Typing, text: string): Promise<void> {
    if ([...text].length === 1 && !/[.,;:!?)\]}'"]/.test(text)) text = ` ${text}`; // a lone letter, digit or line break is a key
    for (const c of chunks(text)) {
      const was = w.last;
      w.a.write(c);
      w.expected += c;
      if (c.trim()) await echo(w, was); else await sleep(T.pollMs);
    }
  }

  async function doStep(w: Typing, step: Step): Promise<void> {
    const { a } = w;
    if (step.k === 'type') return type(w, step.text);
    if (step.k === 'ref') return type(w, `[Image #${w.numbers[step.n] ?? step.n}]`);
    if (step.k === 'command') return typeCommand(w, step.name);

    const had = new Set((await echo(w)).box!.placeholders.map(p => p.n));
    const fresh = (s: Screen, kind: 'image' | 'paste'): number | undefined => s.box?.placeholders.find(p => p.kind === kind && !had.has(p.n))?.n;

    const was = w.last;
    w.lag = undefined; // how long a paste takes says nothing about a key
    if (step.k === 'paste') {
      a.write(PASTE_START + step.text + PASTE_END);
      const inline = w.expected + step.text;
      const s = await soon(a, x => !!x.prompt || fresh(x, 'paste') !== undefined || (!!x.box && boxHolds(x.box, inline)), T.imageMs + step.text.length / 20, was);
      w.shownAt = Date.now();
      if (s?.prompt) throw new Stop('blocked', `The session asked something while the message was being typed. Nothing was sent. ${left(w)}`, promptOf(a, s));
      const n = s && fresh(s, 'paste');
      if (!s) throw new Stop('paste-failed', `The pasted text did not show up. Nothing was sent. ${left(w)}`);
      if (n === undefined) w.expected = inline;
      else { w.expected += placeholderText(s.box!, n, step.text); noteNumber(a.sid, n); }
      await echo(w);
      return;
    }

    a.write(PASTE_START + step.path + PASTE_END);
    const asText = (x: Screen): boolean => !!x.box && boxHolds(x.box, w.expected + step.path);
    let s = await soon(a, x => !!x.prompt || fresh(x, 'image') !== undefined || asText(x), T.imageMs, was);
    w.shownAt = Date.now();
    if (s && asText(s)) s = await a.waitFor(x => !!x.prompt || fresh(x, 'image') !== undefined, T.imageTextMs); // the path itself: not an image
    if (s?.prompt) throw new Stop('blocked', `The session asked something while an image was being attached. Nothing was sent. ${left(w)}`, promptOf(a, s));
    const n = s && fresh(s, 'image');
    if (n === undefined) {
      const clean = await rollback(w, w.expected + step.path);
      throw new Stop('paste-failed', `The session did not accept an image (${step.path.split('/').at(-1)}). Nothing was sent.${clean ? '' : ` ${left(w)}`}`);
    }
    w.numbers[step.n] = n;
    w.expected += `[Image #${n}]`;
    noteNumber(a.sid, n);
    await echo(w);
  }

  const noteNumber = (sid: string, n: number): void => { track(sid).highest = n; };

  /** A command is typed alone first: the entry the menu highlights is what Enter would run. */
  async function typeCommand(w: Typing, name: string): Promise<void> {
    const was = w.last;
    w.a.write(name);
    w.expected += name;
    w.command = name;
    await echo(w, was);
    const s = await onCommand(w, name);
    if (s?.prompt) throw new Stop('blocked', `The session asked something while the command was being typed. Nothing was sent. ${left(w)}`, promptOf(w.a, s));
    if (s) return;
    const other = w.a.screen?.menu?.find(e => e.current)?.text;
    const clean = await rollback(w, name);
    throw new Stop('not-accepted', `${name} is not a command in this session${other ? ` (the closest is ${other.split(' ')[0]})` : ''}. Nothing was sent.${clean ? '' : ` ${left(w)}`}`);
  }

  const onCommand = (w: Typing, name: string): Promise<Screen | undefined> =>
    w.a.waitFor(x => !!x.prompt || !!x.menu?.some(e => e.current && isCommand(e.text, name)), T.menuMs);

  async function typeShell(w: Typing, cmd: string): Promise<void> {
    const { a } = w;
    a.write('!');
    const s = await soon(a, x => !!x.prompt || (x.box?.mode === 'shell' && x.box.empty), T.glyphMs, w.last);
    if (s?.prompt) throw blocked(a, s);
    if (!s) {
      const clean = await rollback(w, '!');
      throw new Stop('not-accepted', `The input box did not switch to shell mode, so the command was not typed.${clean ? '' : ` ${left(w)}`}`);
    }
    w.mode = 'shell';
    w.last = keyOf(s);
    await type(w, [...cmd].length === 1 ? `${cmd} ` : cmd);
  }

  /**
   * Take back text we know is exactly ours, and bring back the draft that was stashed for it. One line per key, looking after each:
   * repeated Ctrl+U is coalesced. Gives up rather than touch anything else. `ours`: the caller knows that what is in the box is ours.
   */
  async function rollback(w: Typing, mine: string, o: { ours?: boolean; patience?: number } = {}): Promise<boolean> {
    const { a } = w, want = squash(mine);
    let s = await a.look();
    if (!s?.box || (!o.ours && !boxHolds(s.box, mine))) return false;
    const lines = Math.max(12, mine.split('\n').length + s.box.rows.length + s.box.hiddenAbove);
    for (let i = 0; i < lines && s?.box && !s.box.empty; i++) {
      const was: string = keyOf(s), before: number = s.box.content.length;
      a.write(KILL_LINE);
      s = await soon(a, x => !!x.prompt || moved(x, was), T.echoMs, was, o.patience);
      if (!s?.box || s.prompt) return false;
      // Something else in it: a draft that came back, or the person's own words.
      const b: ScreenBox = s.box;
      if (!b.empty && !(b.hiddenAbove === 0 ? want.startsWith(b.content) : want.includes(b.content)) && !(isUnstable(want) && b.content.length < before)) return false;
    }
    if (!s?.box?.empty) return false;
    if (s.box.mode === 'shell') {
      a.write(BACKSPACE);
      if (!(await a.waitFor(x => x.box?.mode === 'message' && x.box.empty, T.glyphMs))) return false;
    }
    if (w.stashed && a.stashed !== false) { a.write(STASH); await a.waitFor(x => !!x.box && !x.box.empty, T.stashMs); }
    w.expected = ''; // nothing of it is there any more
    return true;
  }

  async function submit(w: Typing, r: SendRequest, watch: Watch, wasBusy: boolean): Promise<SendResult> {
    const { a } = w;
    const commandOnly = w.command !== undefined && w.expected === w.command;
    const menuOpen = (s: Screen): boolean => !!s.menu?.some(e => e.current && !(commandOnly && isCommand(e.text, w.expected)));
    const space = async (): Promise<Screen> => { a.write(' '); w.expected += ' '; await sleep(T.pollMs); return echo(w); };
    /** While Claude works, or something it started does, a question can open. */
    const canAsk = (): boolean => { const x = registry.get(a.sid); return wasBusy || (!!a.screen && isBusy(a.sid, a.screen)) || x?.state === 'working' || (x?.agents?.running ?? 0) > 0 || (x?.workflows?.running ?? 0) > 0; };
    /** How long a key takes to be read just now: one is typed and taken back, each seen. */
    const probe = async (): Promise<void> => {
      for (const k of ['.', BACKSPACE]) {
        const was = w.last;
        w.expected = k === '.' ? `${w.expected}.` : w.expected.slice(0, -1);
        a.write(k);
        await echo(w, was);
      }
      if (commandOnly && !(await onCommand(w, w.expected))?.menu) throw new Stop('not-accepted', `The command menu closed, so it is not certain what Enter would run. Nothing was sent. ${left(w)}`);
    };

    let s = await echo(w);
    if (!commandOnly && (needsSpace(w.expected) || menuOpen(s))) {
      s = await space();
      if (menuOpen(s)) s = await a.waitFor(x => !!x.prompt || !menuOpen(x), T.menuMs) ?? s;
    }
    // A question is held back for about a second after a key that was read: one that showed. Enter itself takes as long as that one to be read.
    const read = (): number => Math.max(a.lastWrite, w.shownAt);
    const late = (): number => (canAsk() ? (w.lag === undefined ? Infinity : Date.now() - w.shownAt + w.lag) : Date.now() - read());
    for (let i = 0; ; i++) {
      if (canAsk() ? late() > T.enterMaxMs : Date.now() - read() > T.enterFreshMs) {
        if (canAsk()) await probe();
        else if (!commandOnly) await space();
        else {
          a.write(' ');
          await sleep(T.pollMs);
          a.write(BACKSPACE);
          if (!(await onCommand(w, w.expected))?.menu) throw new Stop('not-accepted', `The command menu closed, so it is not certain what Enter would run. Nothing was sent. ${left(w)}`);
        }
      }
      // Read together with the key before it, Enter would be a line break. Where reading takes long, so does the gap, unless that key was seen.
      await sleep(Math.max(0, a.lastWrite + Math.max(T.enterGapMs, w.shownAt >= a.lastWrite ? 0 : Math.min(w.lag ?? 0, T.enterFreshMs)) - Date.now()));
      s = await echo(w); // the last look before Enter
      if (late() <= T.enterMaxMs) break;
      if (i === 3) throw new Stop('not-accepted', `The session reacts too slowly for a safe Enter: a question could open first. Nothing was sent. ${left(w)}`);
    }
    if (menuOpen(s)) throw new Stop('not-accepted', `A menu is open in the session, so Enter would pick from it. Nothing was sent. ${left(w)}`);

    const sentAt = Date.now();
    watch.expect(w.mode === 'shell' ? { cmd: w.expected } : { text: w.expected }, sentAt);
    let was = keyOf(s), again = 0, pressedAt = sentAt;
    w.pressed = sentAt;
    w.key = was;
    const hadStash = a.stashed === true;
    /** It has left the box, or what was stashed has come back, which only a sent message does. */
    const out = (y: Screen): boolean => !!y.box && (gone(y.box, w) || (hadStash && a.stashed === false) || (w.draft !== undefined && w.draft !== squash(w.expected) && y.box.content === w.draft));
    a.write(ENTER);

    const queuedBefore = s.queued;
    let queued = false, taken = false, modal = false;
    for (let until = sentAt + T.acceptMs; !taken && (Date.now() < until || (!moved(a.screen, was) && a.alive && !a.screen?.prompt && Date.now() < sentAt + T.lateMs));) {
      const x = await a.waitFor(y => out(y) || moved(y, was) || (y.queued && !queuedBefore) || watch.hit() !== undefined || (commandOnly && !!y.prompt), T.pollMs);
      if (watch.hit()) taken = true;
      else if (a.alive && !same(w)) throw replaced(w);
      else if (x && out(x)) {
        await sleep(T.pollMs); // not just a screen half drawn
        const now = await a.look();
        if (!same(w)) throw replaced(w);
        taken = now?.box ? out(now) : !now || !!now.prompt;
      }
      else if (x && moved(x, was) && holdsStill(x.box!, w)) { // the same words and a line break: it was read together with something before it
        const readAt = Date.now();
        await sleep(Math.max(T.enterGapMs, T.settleMs));
        const now = await a.look();
        if (watch.hit()) taken = true;
        else if (now?.box && !now.prompt && !out(now) && holdsStill(now.box, w) && keyOf(now) === keyOf(x)) {
          if (again++ >= 2 || commandOnly || (canAsk() && Date.now() - readAt + (readAt - pressedAt) > T.enterMaxMs)) break;
          was = w.key = keyOf(now);
          until = Math.max(until, Date.now() + T.acceptMs);
          pressedAt = Date.now();
          a.write(ENTER);
        }
      }
      else if (x?.queued && !queuedBefore) taken = true;
      else if (x?.prompt && commandOnly) taken = modal = true;
      else if (!a.alive) throw new Stop('gone', 'The session ended right after Enter. Check whether the message arrived.', undefined, false);
    }
    // This process can be the one that stood still: then the time is over before anybody has looked.
    if (!taken && a.alive && same(w)) taken = !!(await twice(a, y => out(y) || watch.hit() !== undefined, T.halfMs)) && same(w);
    if (!taken && a.screen?.prompt) throw new Stop('not-accepted', 'A question opened right after Enter, so it is not certain that the message arrived. Check before sending it again.', undefined, false);
    if (!taken) throw new Stop('not-accepted', `The session did not take the message. ${left(w)}`);

    if (wasBusy && !modal) {
      const x = await a.waitFor(y => y.queued || watch.hit()?.queued === true, T.queueMs);
      queued = !!x?.queued || watch.hit()?.queued === true;
      if (queued && r.now) queued = await sendNow(a) !== 'sent';
    }
    onUpdate(a.sid);
    return { ok: true, queued, numbers: w.numbers };
  }

  const holdsStill = (box: ScreenBox, w: Typing): boolean => box.mode === w.mode && boxHolds(box, w.expected);
  const gone = (box: ScreenBox, w: Typing): boolean => box.empty || box.mode !== w.mode || (!holdsStill(box, w) && !inIt(box, w.expected));

  /** "Send now" for what is already queued: nothing is typed. */
  function flushQueue(sid: string): Promise<SendResult> {
    return using<SendResult>(sid, async ({ a, s }) => {
      if (s.prompt) return blocked(a, s).result;
      if (!s.queued) return { ok: false, error: 'not-accepted', message: 'Nothing is queued in this session.' };
      const done = await sendNow(a);
      if (done === 'sent') return { ok: true, queued: false, numbers: {} };
      if (done === 'draft') return { ok: false, error: 'box-busy', message: 'The session\'s input box holds a draft that would be sent along. Open the terminal to send or clear it.' };
      return done === 'told' ? { ok: true, queued: true, numbers: {} } : { ok: false, error: 'not-accepted', message: 'The queued message was not sent yet. It is still queued.' };
    }, n => ({ ok: false, error: n.error, message: n.message }));
  }

  /** The keys also submit what is in the box (measured), so a draft is put aside first and brought back after. 'told': Claude takes it when it can, as it does while it compacts. */
  async function sendNow(a: Attachment): Promise<'sent' | 'told' | 'draft' | 'stuck'> {
    let s = await a.waitFor(x => !!x.box, T.halfMs), stashed = false;
    if (!s?.box) return 'stuck';
    if (!s.queued) return 'sent'; // taken meanwhile
    if (!s.box.empty) {
      if (a.stashed !== false) return 'draft';
      a.write(STASH);
      s = await a.waitFor(x => !!x.prompt || !!x.box?.empty, T.stashMs);
      if (!s?.box?.empty) return 'draft';
      stashed = true;
    }
    s = await a.look();
    const told = !!s?.queued && !!s.box?.empty;
    if (told) a.write(SEND_NOW);
    s = await twice(a, x => !x.queued && !!x.box, told ? T.takeMs : T.nowMs);
    if (stashed && s?.box?.empty && a.stashed !== false) { a.write(STASH); await a.waitFor(x => !!x.box && !x.box.empty, T.stashMs); }
    return s ? 'sent' : told ? 'told' : 'stuck';
  }

  /* ---- transcript as a second witness */

  type Seen = { queued?: boolean };
  interface Watch { expect(what: { text?: string; cmd?: string }, since: number): void; hit(): Seen | undefined; stop(): void }

  function inRecord(i: Item, want: { text?: string; cmd?: string }, since: number): boolean {
    if (i.ts < since - 3000) return false;
    if (want.cmd !== undefined) return i.k === 'shell' && squash(i.cmd) === squash(want.cmd);
    if (i.k !== 'user') return false;
    const mine = bare(want.text!); // a pasted block has a number here and a name of Claude's there
    return mine ? bare(i.text).startsWith(mine.slice(0, 60)) : squash(want.text!) !== '' && (!!i.pasted?.length || PASTED.test(i.text));
  }
  function watchTranscript(sid: string): Watch {
    let want: { text?: string; cmd?: string } | undefined, since = 0, seen: Seen | undefined, done = false, unsub: Unsub | undefined;
    const match = (i: Item): boolean => !!want && inRecord(i, want, since);
    try {
      void Promise.resolve(history.subscribe({ sid }, d => {
        for (const i of d.upsert) if (match(i)) seen = { queued: i.k === 'user' ? i.queued : undefined };
      })).then(x => { if (done) x.unsub(); else unsub = x.unsub; }, () => undefined);
    } catch { /* the screen has to do */ }
    return { expect(what, t) { want = what; since = t; }, hit: () => seen, stop() { done = true; unsub?.(); } };
  }

  /* ---- answer */

  async function answer(sid: string, r: AnswerRequest): Promise<AnswerResult> {
    return using<AnswerResult>(sid, async ({ a, s }) => {
      const refuse = (message: string, x: Screen | undefined): AnswerResult => {
        const prompt = x && promptOf(a, x);
        return prompt ? { ok: false, error: 'changed', message, prompt } : { ok: false, error: 'changed', message };
      };
      const check = (x: Screen | undefined): string | undefined => {
        const p = x && promptOf(a, x);
        if (!p) return 'Nothing is being asked any more.';
        if (p.sig === '' || p.sig !== r.sig || track(sid).answered === track(sid).gen) return 'The question has changed. Read it again before answering.';
        if (p.needsTerminal) return 'This has to be answered in the terminal.';
        const opt = /^[1-9]$/.test(r.digit) ? p.options.find(v => v.digit === r.digit) : undefined;
        if (!opt || oneSpace(opt.label) !== oneSpace(r.label)) return 'The choices have changed. Read them again before answering.';
        if (registry.get(sid)?.local && AUTO.test(opt.label)) return `Auto mode asks a model of Claude. It is not for ${registry.get(sid)?.via ? 'an OpenRouter' : 'a local'} session.`;
        return undefined;
      };
      const wrong = check(s);
      if (wrong) return refuse(wrong, s);
      const last = await a.look(); // immediately before the key
      const late = check(last);
      if (late) return refuse(late, last);
      const before = promptState(last!), t = track(sid);
      t.answered = t.gen; // whatever comes of it, a second key would reach something else
      t.answering = true;
      let after: Screen | undefined;
      try {
        a.write(r.digit);
        after = await a.waitFor(x => promptState(x) !== before, T.answerMs);
      } finally {
        t.answering = false;
        onUpdate(sid);
      }
      if (!after) return refuse('The session still asks the same. Either it did not react or it asks once more: read it before answering again.', a.screen);
      // The prompt went away just before the key arrived: it is now a character in the input box.
      if (after.box && after.box.draft === r.digit && after.box.mode === 'message') {
        a.write(BACKSPACE);
        await a.waitFor(x => !!x.box?.empty, T.echoMs);
        return refuse('Nothing is being asked any more.', after);
      }
      return { ok: true };
    }, n => ({ ok: false, error: n.error === 'gone' ? 'gone' : 'attach-failed', message: n.message }));
  }
  const promptState = (s: Screen): string => JSON.stringify([s.prompt?.sig, s.prompt?.options.find(v => v.current)?.digit, s.prompt?.needsTerminal, !!s.prompt]);

  /* ---- menus */

  /** A menu the deck had asked for, which came after it had given up on it. It would stand in the way of every message. Nobody closes one a person opened. */
  async function closeMenu(a: Attachment): Promise<void> {
    const t = track(a.sid), m = t.menu, ours = (x: Screen): boolean => isMenu(x, a.lines());
    if (!m) return;
    if ((m.pid !== undefined ? !running(m.pid) : m.epoch !== a.epoch) || Date.now() - m.at > OWED_MS || a.lastTyped > m.at) { t.menu = undefined; return; }
    if (!await a.waitFor(ours, T.pollMs)) return;
    await sleep(T.halfMs);
    for (let ms = a.escWait(); ms > 0; ms = a.escWait()) await sleep(ms);
    const s = await a.look();
    if (!s || !ours(s)) return;
    t.menu = undefined;
    a.write(ESC);
    await a.waitFor(x => !!x.box || (!!x.prompt && !ours(x)), T.lateMs);
  }

  /* ---- interrupt */

  async function interrupt(sid: string): Promise<{ ok: boolean; message?: string }> {
    return using<{ ok: boolean; message?: string }>(sid, async ({ a }) => {
      const s = await a.waitFor(x => !!x.prompt || (!!x.box && isBusy(sid, x)), T.halfMs) ?? await a.waitFor(x => !!x.box || !!x.prompt, T.halfMs);
      if (s?.prompt) return { ok: false, message: 'The session is waiting for an answer. Answer it instead.' };
      if (!s?.box) return { ok: false, message: 'The session shows something else right now.' };
      if (!isBusy(sid, s)) return { ok: false, message: 'Nothing is running.' };
      if (a.escWait() > 0) return { ok: false, message: 'It was interrupted a moment ago.' }; // two Escapes open the rewind menu
      a.write(ESC);
      if (await twice(a, x => !x.busy && !x.queued && (!!x.box || !!x.prompt), T.interruptMs)) return { ok: true };
      if (s.queued && a.screen && !a.screen.queued) return { ok: true, message: 'Interrupted. The queued message is next.' };
      return { ok: false, message: 'Escape was sent, but the session is still working.' };
    }, n => ({ ok: false, message: n.message }));
  }

  /* ---- service */

  return {
    state,
    drive(sid, fn, no) {
      return using(sid, async ({ a, s }) => {
        const t = track(sid);
        t.driving = true;
        registry.menu?.(sid, 5 * 60_000);
        try {
          await closeMenu(a);
          try { await settle(a, await a.look() ?? s, () => false); } catch (e) { if (e instanceof Stop) return no(e.message); throw e; }
          const w = typing(a);
          const r = await fn({
            look: () => a.look(), waitFor: (want, ms) => a.waitFor(want, ms), rows: () => a.lines(), write: d => a.write(d), busy: x => isBusy(sid, x),
            mayAsk: x => { const y = registry.get(sid); return x.held || isBusy(sid, x) || y?.state === 'working' || (y?.agents?.running ?? 0) > 0 || (y?.workflows?.running ?? 0) > 0; },
            async escape(still) {
              for (let ms = a.escWait(); ms > 0; ms = a.escWait()) await sleep(ms);
              const x = await a.look();
              if (!x || !still(x)) return false;
              a.write(ESC);
              return true;
            },
            menu: on => { t.menu = on ? { at: Date.now(), epoch: a.epoch, ...(w.pid !== undefined ? { pid: w.pid } : {}) } : undefined; },
            type: text => { w.start = keyOf(a.screen); w.expected = text; a.write(text); },
            async takeBack(entered = false) {
              if (!same(w)) return false; // that box is gone
              const mine = w.expected, shown = moved(a.screen, w.start);
              if (!entered && shown && await rollback(typing(a, { expected: mine }), mine, { ours: true, patience: T.lateMs }).catch(() => false)) return true;
              t.owed = { text: mine, mode: 'message', was: w.start, moved: shown || moved(a.screen, w.start), epoch: w.epoch, ...(w.pid !== undefined ? { pid: w.pid } : {}), at: Date.now(), since: Date.now(), key: keyOf(a.screen), ...(entered ? { enter: 'unread' as const } : {}), ...(a.screen?.prompt ? { asked: true as const } : {}) };
              return false;
            },
          });
          return r.ok && !same(w) ? no('Claude was started again meanwhile. Look at what it runs with now.') : r;
        } finally { t.driving = false; registry.menu?.(sid, t.menu ? 0 : 4000 /* until Claude's own files say that it has gone */); onUpdate(sid); }
      }, n => no(n.message));
    },
    subscribe(sid, cb) {
      const t = track(sid), a = manager.for(sid);
      t.subs.add(cb);
      t.pid ??= registry.get(sid)?.pid;
      a.subs++;
      a.touch();
      t.json = ''; // the new subscriber gets the next state even when nothing changed
      if (canAttach(registry.get(sid))) { void manager.ensure(a); void countNumbers(t); }
      onUpdate(sid);
      let on = true;
      return () => {
        if (!on) return;
        on = false;
        t.subs.delete(cb);
        a.subs--;
        a.touch();
        if (!t.subs.size) { clearTimeout(t.emitTimer); t.emitTimer = undefined; }
        forgetGone(sid);
      };
    },
    send,
    wake: (sid, o) => using<WakeResult>(sid, async ({ s }) => (s.prompt ? { ok: false, error: 'blocked', message: 'Claude asks something first.' } : { ok: true }), n => ({ ok: false, error: n.error, message: n.message }), o),
    answer,
    interrupt,
    async openTerminal(sid, cols, rows): Promise<TermHandle> {
      const s = registry.get(sid);
      if (!s) throw new HttpError(404, 'gone', 'This session does not exist any more.');
      if (!canAttach(s)) throw new HttpError(409, 'not-attachable', s.kind === 'interactive' ? 'This session runs in its own terminal, so it can only be watched here.' : 'This session is not running. Resume it first.');
      return manager.openTerminal(manager.for(sid), cols, rows);
    },
    busy: () => inFlight > 0,
    async stop() {
      stopped = true;
      offRegistry();
      const until = Date.now() + 2000;
      while (inFlight > 0 && Date.now() < until) await sleep(50);
      for (const t of tracks.values()) clearTimeout(t.emitTimer);
      manager.stop();
    },
  };
}

/* ------------------------------------------------------------------ helpers */

const oneSpace = (s: string): string => s.replace(/\s+/g, ' ').trim();

const isFile = (path: string): Promise<boolean> => stat(path).then(s => s.isFile(), () => false);

const draftText = (b: ScreenBox): string => {
  const more = (n: number, where: string): string => `… ${n} more ${n === 1 ? 'line' : 'lines'} ${where}`;
  return [b.hiddenAbove ? more(b.hiddenAbove, 'above') : '', b.draft, b.hiddenBelow ? more(b.hiddenBelow, 'below') : ''].filter(Boolean).join('\n');
};

/** "/compact" or, for an alias, "/exit (quit)". */
export const isCommand = (entry: string, name: string): boolean => {
  const m = /^(\/\S+)(?: \((.*)\))?$/.exec(entry.trim());
  return !!m && (m[1] === name || !!m[2]?.split(/,\s*/).some(x => `/${x.replace(/^\//, '')}` === name));
};

const placeholderText = (box: ScreenBox, n: number, text: string): string => {
  const m = new RegExp(`\\[Pastedtext#${n}(?:\\+\\d+lines?)?\\]`).exec(box.content);
  return m?.[0] ?? `[Pasted text #${n} +${text.split('\n').length - 1} lines]`;
};

/** The highest number in the newest message that has one; 0 without any. */
export function lastNumber(items: readonly Item[]): number {
  for (const i of [...items].reverse()) {
    if (i.k !== 'user') continue;
    const max = Math.max(0, ...[...i.text.matchAll(/\[(?:Image|Pasted text) #(\d{1,5})\b/g)].map(m => Number(m[1])));
    if (max) return max;
  }
  return 0;
}

const running = pidAlive;
/** In a session on a model of this machine: what would ask Claude's account, and the mode in which a model of Claude decides. */
const NOT_LOCAL = /^\/(?:model|effort|fast|login|logout|config|settings|upgrade)$/i, AUTO = /\bauto(?: |-)?mode\b/i;
const PASTED = /\[Pasted ?text ?#[^\]\n]*\]/;
const bare = (s: string): string => squash(s.replace(new RegExp(PASTED, 'g'), ''));

function spawnAttach(config: Config, t: Target, cols: number, rows: number): PtyLike {
  const env = childEnv(process.env, { home: config.home, tty: true });
  const p = spawnPty(resolveBin(config.claudeBin, env.PATH), ['attach', t.shortId], { name: 'xterm-256color', cols, rows, cwd: config.home, env }, alone());
  return {
    onData: cb => p.pty.onData(cb), onExit: cb => p.pty.onExit(cb), kill: () => p.pty.kill(),
    write: d => { if (p.isOpen()) p.pty.write(d); }, resize: (c, r) => { if (p.isOpen()) p.pty.resize(c, r); },
  };
}

/** Nothing else in this process makes a kqueue right now: name lookups do, on a thread of their own, and so can other threads. */
const alone = (): boolean => isMainThread && !process.getActiveResourcesInfo().some(r => /AddrInfo|NameInfo/.test(r));

/* ------------------------------------------------------------------- routes */

const SID = /^[\w-]{1,80}$/;
const MAX_SEND = 8 * 1024 * 1024, MAX_TEXT = 2 * 1024 * 1024, MAX_SEGMENTS = 400;

export function readSendRequest(v: unknown): SendRequest {
  const bad = (message: string): HttpError => new HttpError(400, 'bad-request', message);
  const r = v as Partial<SendRequest> | null;
  if (!r || typeof r !== 'object' || (r.mode !== 'message' && r.mode !== 'shell') || !Array.isArray(r.segments)) throw bad('The message is not valid.');
  if (r.segments.length > MAX_SEGMENTS) throw bad('The message has too many parts.');
  let size = 0;
  const segments = r.segments.map((s: unknown): Segment => {
    const x = s as Record<string, unknown> | null;
    const text = x?.text, path = x?.path, n = x?.n;
    const num = typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 1_000_000;
    if ((x?.t === 'text' || x?.t === 'paste') && typeof text === 'string') { size += text.length; return { t: x.t, text }; }
    if (x?.t === 'image' && typeof path === 'string' && num) return { t: 'image', path, n };
    if (x?.t === 'imageRef' && num) return { t: 'imageRef', n };
    if (x?.t === 'file' && typeof path === 'string') return { t: 'file', path };
    throw bad('The message has a part that is not valid.');
  });
  if (size > MAX_TEXT) throw bad('The message is too long.');
  return { mode: r.mode, segments, clientId: typeof r.clientId === 'string' ? r.clientId.slice(0, 100) : '', ...(r.now === true ? { now: true } : {}), ...(r.trust === true ? { trust: true } : {}) };
}

export function readAnswerRequest(v: unknown): AnswerRequest {
  const r = v as Partial<AnswerRequest> | null;
  if (!r || typeof r.sig !== 'string' || typeof r.digit !== 'string' || typeof r.label !== 'string' || !/^\d{1,2}$/.test(r.digit)) throw new HttpError(400, 'bad-request', 'The answer is not valid.');
  return { sig: r.sig, digit: r.digit, label: r.label };
}

export function registerLive(router: Router, { live, once = createOnce() }: Services & { once?: Once }): void {
  const sidOf = (sid: string | undefined): string => {
    if (!sid || !SID.test(sid)) throw new HttpError(400, 'bad-request', 'The session id is not valid.');
    return sid;
  };
  router.on('POST', 'sessions/:sid/send', async c => {
    const sid = sidOf(c.params.sid), r = readSendRequest(await c.json(MAX_SEND)), send = (): Promise<SendResult> => live.send(sid, r);
    // "Send now" types nothing, and may be asked for again for the same message when it did not work.
    return r.now && !r.segments.length ? once.run('now', r.clientId, send, x => x.ok && !x.queued) : once.run('send', r.clientId, send);
  });
  router.on('POST', 'sessions/:sid/answer', async c => live.answer(sidOf(c.params.sid), readAnswerRequest(await c.json())));
  router.on('POST', 'sessions/:sid/interrupt', c => live.interrupt(sidOf(c.params.sid)));
  router.on('POST', 'sessions/:sid/wake', async c => { const sid = sidOf(c.params.sid), o = await c.json<{ trust?: unknown } | null>(); if (!live.wake) throw new HttpError(501, 'not-here', 'This server cannot do that.'); return live.wake(sid, { trust: o?.trust === true }); });
}
