// Permission mode, effort, model and Remote Control of a running session, changed the way a person would in its terminal. Only ever for this session: in the
// pickers Enter would make the choice the default for every new one, `s` does not (measured). The menus open while
// Claude works as well, and the turn goes on. So a question can come at any moment, and every key means something to it: Enter and shift+tab
// say Yes, Escape says No, and without a menu Escape stops the turn. Hence, here as in sending:
// - What is on the screen counts, once it holds still. What is not there proves nothing: half a frame has neither a menu nor a box.
// - Nothing is written behind a key that is not read yet. Keys are read many seconds late on a busy machine, then all at once.
// - Escape only while one of our menus is on the screen; Enter and shift+tab, while something may ask, only right after text in the box was
//   seen to be read quickly: with that Claude holds questions back for 1.5 s (measured).
// - What cannot be taken back is remembered (live.ts): the next message or change deals with it first, and a menu that comes late is closed.

import { HttpError, type Router, type Services } from '../services.ts';
import type { Screen } from './tui.ts';

const LATE = 30_000, HALF_MS = 300, OTHER_MS = 700, REMOTE_MS = 10_000;
/** Enter is safe when that is how long text takes to be read: a question is held back for longer. */
const SAFE_MS = 900;
const UNREAD = 'Claude has not read it yet. Look again in a moment.', ASKS = 'Claude is waiting for an answer. Answer it first.';
const SLOW = 'Claude works and reacts too slowly right now: a question could open first. Change this when it is done.';
const UP = '\x1b[A', DOWN = '\x1b[B', LEFT = '\x1b[D', RIGHT = '\x1b[C', SHIFT_TAB = '\x1b[Z';
export const CHOOSABLE_MODES = ['manual', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const;
export type Mode = (typeof CHOOSABLE_MODES)[number];

/** What a session that is attached to can be asked and told; nothing else types meanwhile. */
export interface Driver {
  look(): Promise<Screen | undefined>;
  waitFor(want: (s: Screen) => boolean, ms: number): Promise<Screen | undefined>;
  rows(): string[];
  /** A key. */
  write(data: string): void;
  /** Text into the empty box. */
  type(text: string): void;
  /** Takes that text back. False: it is remembered, and the next message or change deals with it first. `entered`: Enter was written behind it, and it is not certain what read that. */
  takeBack(entered?: boolean): Promise<boolean>;
  /** A menu may open from here on; or it has gone, or goes with the key that was written. One that shows when nobody waits for it any more is closed. */
  menu(mayOpen: boolean): void;
  /** Once another Escape is safe (two of them in quick succession open the rewind menu), and when `still` holds then. */
  escape(still: (s: Screen) => boolean): Promise<boolean>;
  busy(s: Screen): boolean;
  /** It works, or agents of it do: any of them may ask something at any moment. */
  mayAsk(s: Screen): boolean;
}
export type Chosen = { ok: true; now: string; sid?: string /* it goes on as that one */; goes?: true /* at once */ } | { ok: false; message: string; ask?: true /* it is done when asked again with `sure` */ };
const no = (message: string): Chosen => ({ ok: false, message });

export function modeOf(footer: string | undefined): Mode | undefined {
  const f = (footer ?? '').toLowerCase();
  return /bypass permissions on/.test(f) ? 'bypassPermissions' : /auto mode on/.test(f) ? 'auto' : /plan mode on/.test(f) ? 'plan' : /accept edits on/.test(f) ? 'acceptEdits' : /manual mode on/.test(f) ? 'manual' : undefined;
}

/** The modal's own rows, and whether it can be left without saving. */
function modal(rows: readonly string[], title: RegExp): string[] | undefined {
  const top = rows.findLastIndex(r => /^▔{10,}/.test(r));
  if (top < 0) return undefined;
  const own = rows.slice(top + 1);
  return own.slice(0, 3).some(r => title.test(r)) && own.some(r => /\b(?:s|enter) to use this session only\b/i.test(r) /* Enter: max is never saved */) && own.some(r => /\besc to cancel\b/i.test(r) /* small letters since 2.1.346 */) ? own : undefined;
}

export interface ModelRow { n: number; label: string; here: boolean; current: boolean }
/** "  ❯ 5.  Haiku 5.5 ✔            Fastest for quick answers" */
export function modelRows(rows: readonly string[]): ModelRow[] | undefined {
  const own = modal(rows, /^\s+Select model\s*$/);
  if (!own) return undefined;
  const out: ModelRow[] = [];
  for (const r of own) {
    const m = /^\s*(❯)?\s*(\d{1,2})\.\s+(\S.*)$/.exec(r);
    if (!m) continue;
    const label = m[3]!.split(/\s{2,}/)[0]!;
    out.push({ n: Number(m[2]), label: label.replace(/\s*✔\s*$/, '').trim(), here: !!m[1], current: /✔/.test(label) });
  }
  return out.length >= 2 && out.filter(x => x.here).length <= 1 ? out : undefined;
}

/** The label the ▲ stands over. */
export function effortRow(rows: readonly string[]): { labels: string[]; at: string } | undefined {
  const own = modal(rows, /^\s+Effort\s*$/);
  const i = own?.findIndex(r => /^\s*─*▲─*(?:\s|$)/.test(r)) ?? -1;
  if (!own || i < 0 || !own[i + 1]) return undefined;
  const x = own[i]!.indexOf('▲'), labels = [...own[i + 1]!.matchAll(/[a-z]+/g)].filter(m => ['low', 'medium', 'high', 'xhigh', 'max'].includes(m[0])).map(m => ({ label: m[0], mid: m.index + (m[0].length - 1) / 2 }));
  if (labels.length < 2) return undefined;
  // low starts under the left end and max ends under the right end of the line, so the nearest one is meant
  const at = labels.reduce((a, b) => (Math.abs(b.mid - x) < Math.abs(a.mid - x) ? b : a));
  return { labels: labels.map(l => l.label), at: at.label };
}

/** What the screen says for certain. `none`: neither a box nor a prompt, so half a frame, or something unknown. `other`: a prompt, maybe only half of one. */
type Kind = 'box' | 'menu' | 'switch' | 'asks' | 'other' | 'none';
const ALL: readonly Kind[] = ['box', 'menu', 'switch', 'asks', 'other'];
/** "Switch model?": what was read so far is kept for the model and effort it was read with, and has to be read again for another one. */
function question(s: Screen): { yes: string } | undefined {
  const p = s.prompt, yes = p && /^(?:Switch|Change) (?:the )?(?:model|effort)\b.*\?$/i.test(p.title ?? '') ? p.options.find(o => /^Yes\b/.test(o.label) && !o.isNo) : undefined;
  return yes && { yes: yes.digit };
}
/** One of the menus. They have no input box, and are read as a prompt with their title. The one about Remote Control can turn it off: what Claude asks before it is first turned on is another, and for a person. */
export const isMenu = (s: Screen, rows: readonly string[]): boolean => !s.box && rows.some(r => /^▔{10,}/.test(r)) && (/^(?:Effort|Select model)$/.test(s.prompt?.title ?? '') || (s.prompt?.title === 'Remote Control' && rows.some(r => /^\s+(?:❯ )?Disconnect this session\b/.test(r))));
function kindOf(d: Driver, s: Screen): Kind {
  if (!s.prompt) return s.box ? 'box' : 'none';
  return isMenu(s, d.rows()) ? 'menu' : question(s) ? 'switch' : ['permission', 'question', 'plan'].includes(s.prompt.kind) ? 'asks' : 'other';
}
/** One of these, holding still. */
async function shows(d: Driver, want: readonly Kind[], ms: number): Promise<{ k: Kind; s: Screen } | undefined> {
  for (const until = Date.now() + ms; ;) {
    const s = await d.waitFor(x => want.includes(kindOf(d, x)), Math.max(0, until - Date.now()));
    if (!s) return undefined;
    const k = kindOf(d, s);
    if (want.includes(k) && !await d.waitFor(x => kindOf(d, x) !== k, k === 'other' ? OTHER_MS : HALF_MS)) {
      const now = await d.look();
      if (now && kindOf(d, now) === k) return { k, s: now };
    }
    if (Date.now() >= until) return undefined;
  }
}
const asked = (d: Driver) => (x: Screen): boolean => kindOf(d, x) === 'asks';

async function freeBox(d: Driver): Promise<{ why: string } | { s: Screen }> {
  const r = await shows(d, ALL, 3000);
  if (!r) return { why: 'The session shows something else right now.' };
  if (r.k !== 'box' || r.s.held) return { why: ASKS };
  if (!r.s.box!.empty || r.s.box!.mode !== 'message') return { why: 'There is a draft in the session’s own input box. Send or clear it first.' };
  return { s: r.s };
}
/**
 * Text is in the box, all of it, and the next key may be one that answers questions. What took too long to be read is taken back and typed
 * again: a Claude that slept is awake by then.
 */
async function typed(d: Driver, text: string, there: (x: Screen) => boolean): Promise<{ why: string } | { s: Screen }> {
  const got = (x: Screen): boolean => there(x) || !!x.prompt;
  for (let i = 0; ; i++) {
    const at = Date.now();
    d.type(text);
    const s = await d.waitFor(got, 2500) ?? (await d.waitFor(x => !!x.prompt || (!!x.box && !x.box.empty), LATE) ? await d.waitFor(got, 2500) : undefined), ms = Date.now() - at;
    if (!s || s.prompt) { const back = await d.takeBack(); return { why: s ? ASKS : back ? 'The session did not take the command.' : UNREAD }; }
    if (text.startsWith('/') && s.menu?.length && !s.menu.some(m => m.current && m.text.startsWith(text.split(' ')[0]!))) { await d.takeBack(); return { why: `This Claude Code has no ${text.split(' ')[0]}.` }; }
    if (!s.held && (ms <= SAFE_MS || !d.mayAsk(s))) return { s };
    if (!await d.takeBack() || s.held) return { why: s.held ? ASKS : SLOW };
    if (i === 2) return { why: SLOW };
  }
}
/** Opens a menu. `there`: it can be read. */
async function open(d: Driver, command: string, there: () => boolean): Promise<string | undefined> {
  const f = await freeBox(d);
  if ('why' in f) return f.why;
  const t = await typed(d, command, x => x.box?.content.trim() === command);
  if ('why' in t) return t.why;
  const works = d.mayAsk(t.s), asks = asked(d);
  d.menu(true);
  d.write('\r');
  if (!await d.waitFor(x => there() || asks(x) || (!!x.box && x.box.content.trim() !== command), LATE)) { await d.takeBack(true); return UNREAD; }
  const s = await d.waitFor(x => there() || asks(x), 5000);
  if (s && there()) return undefined;
  if (s) { await d.takeBack(true); return ASKS; }
  await leave(d);
  return works ? 'Claude did not open its menu while it works. Change this when it is done.' : 'Claude did not open its menu.';
}
/** One key in a menu, until it is read: the menu has moved. Says why it did not. */
async function step(d: Driver, key: string, moved: () => boolean): Promise<string | undefined> {
  d.write(key);
  const s = await d.waitFor(x => moved() || ['box', 'asks'].includes(kindOf(d, x)), LATE);
  return !s ? UNREAD : moved() ? undefined : kindOf(d, s) === 'asks' ? ASKS : 'The menu was closed meanwhile. Nothing was changed.';
}
/** `s`, and what comes of it. */
async function pick(d: Driver, now: string, sure: boolean): Promise<Chosen> {
  d.menu(false);
  d.write('s');
  const r = await shows(d, ['box', 'switch', 'asks', 'other'], LATE);
  if (!r) return no(UNREAD);
  if (r.k === 'other') return no('Claude asks something before it changes this. Answer it in the session.');
  if (r.k !== 'switch') return { ok: true, now }; // Claude may ask something of its own as soon as the menu has gone
  if (!sure) {
    if (!await leave(d)) return no(UNREAD);
    return { ok: false, ask: true, message: 'Claude reads the whole conversation again for this. The next answer is slower and uses more tokens.' };
  }
  d.write(question(r.s)!.yes);
  const end = await shows(d, ['box', 'menu', 'asks', 'other'], LATE);
  if (end?.k === 'box' || end?.k === 'asks') return { ok: true, now };
  if (end?.k === 'menu') await leave(d);
  return no(!end ? UNREAD : end.k === 'menu' ? 'Claude did not take it. Use the session’s terminal.' : 'Claude asks something before it changes this. Answer it in the session.');
}
/** Out of our menus, and only them: a question would be answered with No, and a turn stopped. False: Escape is not read yet. */
async function leave(d: Driver): Promise<boolean> {
  for (let i = 0; i < 2; i++) { // the question, and the menu behind it
    const r = await shows(d, ALL, 1000);
    if (r?.k !== 'menu' && r?.k !== 'switch') return true;
    if (!await d.escape(x => kindOf(d, x) === r.k)) continue;
    d.menu(false); // it goes with that, whenever it is read
    const next = await shows(d, ALL.filter(k => k !== r.k), LATE);
    if (!next) return false;
    if (next.k === 'menu') d.menu(true);
  }
  return true;
}
/** Read from the menu, as soon as it is drawn whole. */
async function fromMenu<T>(d: Driver, f: () => T | undefined): Promise<T | undefined> {
  const s = await d.waitFor(x => f() !== undefined || ['box', 'asks'].includes(kindOf(d, x)), 3000);
  return s && f();
}

/** "manual mode", as the line under the box says it. */
const modeText = (footer: string | undefined): string | undefined => /([a-z][a-z' -]*?) on\b/i.exec(footer ?? '')?.[1]?.trim().toLowerCase();
/** Round the modes with shift+tab, which the line under the box shows one by one. Any of them may be on the way, also one the deck does not offer. */
export async function chooseMode(d: Driver, want: Mode): Promise<Chosen> {
  const first = await shows(d, ALL, 3000);
  if (!first) return no('The session shows something else right now.');
  if (first.k !== 'box' || first.s.held) return no(ASKS);
  const known = (x: Screen): boolean => !!x.box && !x.prompt && modeText(x.footer) !== undefined, seen = new Set<string>();
  const begin = known(first.s) ? first.s : await d.waitFor(known, 3000);
  if (!begin) return no('The session does not show its mode right now.');
  let s: Screen = begin;
  for (let i = 0; i < 8; i++) {
    const at = modeText(s.footer)!, stop = (why: string): Chosen => no(i ? `${why} Look at its mode then: it may be on the way to the one you chose.` : why);
    if (modeOf(s.footer) === want) return { ok: true, now: want };
    if (seen.has(at)) return no('This session does not offer that mode.'); // once round, so it is where it began
    seen.add(at);
    // To a plan and to an edit shift+tab says Yes. With text in the box neither opens for a moment.
    const dot = s.held || d.mayAsk(s);
    if (dot) {
      if (!s.box!.empty || s.box!.mode !== 'message') return stop('There is a draft in the session’s own input box. Send or clear it first.');
      const t = await typed(d, '.', x => x.box?.content === '.');
      if ('why' in t) return stop(t.why);
    }
    d.write(SHIFT_TAB);
    const next = await d.waitFor(x => !!x.prompt || (known(x) && modeText(x.footer) !== at), LATE);
    const back = !dot || await d.takeBack(!next || !!next.prompt);
    if (!next) return stop(UNREAD);
    const on = 'Claude is waiting for an answer. Answer it, and look at its mode then: it may be on the way to the one you chose.';
    if (next.prompt) return no(on);
    const now = back ? await d.waitFor(x => !!x.prompt || (known(x) && (!dot || x.box!.empty)), 3000) : undefined;
    if (!now || now.prompt) return no(now ? on : `${UNREAD} Its mode may be on the way to the one you chose.`);
    s = now;
  }
  return no('This session does not offer that mode.');
}

/** Without questions from here on. What is being asked gets a Yes, as it would have from now on; only what is asked with a plain Yes. */
export async function chooseRip(d: Driver): Promise<Chosen> {
  for (let i = 0; i < 8; i++) {
    const at = await shows(d, ALL, 3000);
    if (at?.k === 'asks') {
      const p = at.s.prompt!, yes = p.kind === 'permission' && !p.needsTerminal ? p.options.find(o => o.label.trim() === 'Yes' && /^[1-9]$/.test(o.digit)) : undefined;
      if (!yes) return no('Claude asks something that is more than a Yes. Answer it first.');
      d.write(yes.digit);
      if (!await d.waitFor(x => !!x.box || (!!x.prompt && x.prompt.sig !== p.sig), LATE)) return no(UNREAD);
      continue;
    }
    const r = await chooseMode(d, 'bypassPermissions');
    if (r.ok || !await d.waitFor(asked(d), OTHER_MS)) return r; // else it was asked on the way
  }
  return no(ASKS);
}

export async function chooseEffort(d: Driver, want: string, sure = false): Promise<Chosen> {
  const why = await open(d, '/effort', () => !!effortRow(d.rows()));
  if (why) return no(why);
  for (let i = 0; i < 8; i++) {
    const e = await fromMenu(d, () => effortRow(d.rows()));
    if (!e) break;
    if (!e.labels.includes(want)) { await leave(d); return no('This model does not offer that effort.'); }
    if (e.at === want) return pick(d, want, sure);
    const stuck = await step(d, e.labels.indexOf(e.at) < e.labels.indexOf(want) ? RIGHT : LEFT, () => { const n = effortRow(d.rows()); return !!n && n.at !== e.at; });
    if (stuck) return no(stuck);
  }
  await leave(d);
  return no('The effort could not be changed here. Use the session’s terminal.');
}

/** What is above the message box. */
const above = (rows: readonly string[]): readonly string[] => { const rules = rows.flatMap((r, i) => (/^─{10,}/.test(r) ? [i] : [])), top = rules.at(-2); return top === undefined ? rows : rows.slice(0, top); };
/** What a command says under itself, when that is the last thing said. */
function saidTo(rows: readonly string[], command: string): string | undefined {
  const up = above(rows), i = up.findLastIndex(r => /^[❯⏺●!] ?\S/.test(r)), next = i < 0 || up[i]!.trimEnd() !== `❯ ${command}` ? undefined : up.slice(i + 1).find(r => r.trim());
  return next && /^\s*⎿\s+(\S.*)$/.exec(next)?.[1]?.trim();
}
/** Ultracode is a switch of its own, for this session, at any effort. */
export const ultraSaid = (rows: readonly string[], want: string): string | undefined => saidTo(rows, `/effort ultracode ${want}`);
/** While Claude works the answer is a note at the right, in the row over the message box, and it is gone after a moment. */
export function ultraNote(rows: readonly string[], want: string): string | undefined {
  const last = above(rows).at(-1)?.trim() ?? '';
  return new RegExp(`^Ultracode ${want}\\b`).test(last) ? last : undefined;
}
export async function chooseUltracode(d: Driver, want: 'on' | 'off'): Promise<Chosen> {
  const f = await freeBox(d);
  if ('why' in f) return no(f.why);
  const command = `/effort ultracode ${want}`, asks = asked(d);
  const t = await typed(d, command, x => x.box?.draft.trim() === command); // with its spaces: `content` has none
  if ('why' in t) return no(t.why);
  const before = above(d.rows()).join('\n'), working = d.busy(t.s);
  d.menu(true);
  d.write('\r');
  const s = await d.waitFor(x => asks(x) || (!!x.box && x.box.draft.trim() !== command), LATE);
  if (!s || asks(s)) { await d.takeBack(true); return no(s ? ASKS : UNREAD); }
  const said = (): string | undefined => (working ? ultraNote(d.rows(), want) : undefined) ?? (working || above(d.rows()).join('\n') !== before ? ultraSaid(d.rows(), want) : undefined);
  await d.waitFor(x => !!x.box && !x.prompt && x.box.empty && said() !== undefined, 6000);
  const note = said();
  if (note && new RegExp(`^Ultracode ${want}\\b`).test(note)) { d.menu(false); return { ok: true, now: want }; }
  await leave(d);
  return no(note ? note.slice(0, 240) : working ? 'The session did not say whether it changed. Look again when Claude is done.' : 'The session did not say whether it changed. Use its terminal.');
}

/**
 * Remote Control, on. The command does that within a second, while Claude works as well, and no model is asked (measured). When it is on already,
 * or being connected, the same command opens a menu, which is left as it is. `on`: Claude's own file says that it is.
 */
export async function chooseRemote(d: Driver, on: () => boolean): Promise<Chosen> {
  const yes: Chosen = { ok: true, now: 'on' }, command = '/remote-control', first = 'Claude asks something before it turns this on. Answer it in the session.', menu = (x: Screen): boolean => isMenu(x, d.rows());
  if (on()) return yes;
  const f = await freeBox(d);
  if ('why' in f) return no(f.why);
  const t = await typed(d, command, x => x.box?.draft.trim() === command);
  if ('why' in t) return no(t.why);
  if (on()) { await d.takeBack(); return yes; } // meanwhile
  d.menu(true);
  d.write('\r');
  const s = await d.waitFor(x => !!x.prompt || (!!x.box && x.box.draft.trim() !== command), LATE), at = s?.prompt ? (await shows(d, ALL, 3000))?.k : s && 'box';
  if (!at || at === 'asks') { await d.takeBack(true); return no(at ? ASKS : UNREAD); }
  if (at === 'other') { d.menu(false); return no(first); }
  await d.waitFor(x => on() || menu(x), REMOTE_MS);
  const late = await d.waitFor(menu, OTHER_MS); // it was on when the command was read, whatever was known here, or it was being connected
  if (late && !await leave(d)) return no(UNREAD);
  d.menu(false);
  if (on() || (late && await d.waitFor(on, 3000))) return yes;
  if (late) return no('Remote Control is not connected yet. Look again in a moment.');
  const left = await shows(d, ALL, 1000);
  return no(left?.k === 'other' ? first : saidTo(d.rows(), command)?.slice(0, 240) ?? 'Claude did not turn it on. Use the session’s terminal.');
}

/** `want`: an alias such as "haiku", or a name as the menu shows it. */
export async function chooseModel(d: Driver, want: string, sure = false): Promise<Chosen> {
  const why = await open(d, '/model', () => !!modelRows(d.rows()));
  if (why) return no(why);
  const fits = (l: string): boolean => { const a = l.toLowerCase(), b = want.toLowerCase(); return a === b || a.startsWith(`${b} `) || (b === 'default' && a.startsWith('default')); };
  const whole = (): ModelRow[] | undefined => { const r = modelRows(d.rows()); return r?.some(x => x.here) ? r : undefined; };
  for (let i = 0; i < 24; i++) {
    const rows = await fromMenu(d, whole);
    if (!rows) break;
    const t = rows.find(r => fits(r.label)), here = rows.findIndex(r => r.here);
    if (!t) { await leave(d); return no('Claude’s menu does not list that model. Use the session’s terminal.'); }
    if (t.here) return pick(d, t.label, sure);
    const stuck = await step(d, here > rows.indexOf(t) ? UP : DOWN, () => { const n = whole(); return !!n && n.findIndex(r => r.here) !== here; });
    if (stuck) return no(stuck);
  }
  await leave(d);
  return no('The model could not be changed here. Use the session’s terminal.');
}

export function registerChoose(router: Router, s: Pick<Services, 'registry' | 'live'> & Partial<Pick<Services, 'spawn'>>): void {
  router.on('POST', 'sessions/:sid/choose', async ctx => {
    const x = s.registry.get(ctx.params.sid!);
    if (!x) throw new HttpError(404, 'no-session', 'There is no such session here.');
    const r = await ctx.json<{ mode?: unknown; effort?: unknown; model?: unknown; ultracode?: unknown; remote?: unknown; sure?: unknown }>(), sure = r.sure === true;
    const asked = (['mode', 'effort', 'model', 'ultracode', 'remote'] as const).filter(k => r[k] !== undefined), k = asked[0], v = k && r[k];
    if (asked.length !== 1 || typeof v !== 'string' || !(x.via && k === 'model' ? /^[a-z0-9][\w./-]{0,119}$/ : /^[A-Za-z0-9][\w. ()-]{0,59}$/).test(v) || (k === 'mode' && !(CHOOSABLE_MODES as readonly string[]).includes(v)) || (k === 'ultracode' && v !== 'on' && v !== 'off') || (k === 'remote' && v !== 'on')) throw new HttpError(400, 'bad-request', 'Choose one of mode, effort or model.');
    const a = x.via ? 'an OpenRouter session' : 'a local session', other = !!x.via && k === 'model';
    if (x.local && !other && !(x.via && k === 'effort') && (k !== 'mode' || v === 'auto')) throw new HttpError(409, 'local', k === 'mode' ? `Auto mode asks a model of Claude. It is not for ${a}.` : `That is Claude’s. ${a.replace(/^a/, 'A')} has its own model.`);
    const again = async (to?: { model: string }): Promise<{ sid?: string; goes?: true }> => {
      const r = await s.spawn?.again?.(x.sid, to);
      if (!r) throw new HttpError(501, 'not-here', 'This server cannot do that.');
      if (!r.ok) throw new HttpError(409, r.accept ? 'accept' : 'not-chosen', r.message);
      return { ...(r.sid ? { sid: r.sid } : {}), ...(r.goes ? { goes: true as const } : {}) };
    };
    if (other) {
      if (x.kind !== 'background') throw new HttpError(409, 'terminal', x.kind === 'interactive' ? 'It runs in a terminal. Change it there.' : 'It has ended.');
      if (!sure && (x.state === 'working' || x.state === 'needs')) throw new HttpError(409, 'ask', x.canSwap ? 'It is started again on that model and told to go on. What it is doing now is stopped.' : 'It goes on as a new session on that model, with the whole conversation, and what this one is doing now is stopped.');
      const r = await again({ model: v });
      if (x.canSwap && r.goes) void s.live.send(x.sid, { mode: 'message', segments: [{ t: 'text', text: 'Go on where you were.' }] } as Parameters<typeof s.live.send>[1], { wake: true }).catch(() => undefined);
      return { ok: true, now: v, ...r };
    }
    const rip = k === 'mode' && v === 'bypassPermissions';
    if (rip && !x.local) throw new HttpError(400, 'bad-request', 'That is only for a local session.');
    if (rip && !x.canRip && x.kind === 'background') {
      if (!sure) throw new HttpError(409, 'ask', 'This session was started without that mode. It goes on as a new session that has it, with the whole conversation, and this one is stopped.');
      return { ok: true, now: v, ...await again() };
    }
    if (x.kind !== 'background') throw new HttpError(409, 'terminal', x.kind === 'interactive' ? 'It runs in a terminal. Change it there.' : 'It has ended.');
    if (!s.live.drive) throw new HttpError(501, 'not-here', 'This server cannot do that.');
    const done = await s.live.drive<Chosen>(x.sid, d => (rip ? chooseRip(d) : k === 'mode' ? chooseMode(d, v as Mode) : k === 'ultracode' ? chooseUltracode(d, v as 'on' | 'off') : k === 'remote' ? chooseRemote(d, () => s.registry.get(x.sid)?.remote === true) : k === 'effort' ? chooseEffort(d, v, sure || !!x.via /* what it asks is about Claude's own cache */) : chooseModel(d, v, sure)), no);
    if (!done.ok) throw new HttpError(409, done.ask ? 'ask' : 'not-chosen', done.message);
    if (k === 'mode') s.registry.annotate(x.sid, { permissionMode: v === 'manual' ? 'default' : v });
    if (k === 'effort') s.registry.annotate(x.sid, { effort: v });
    if (k === 'ultracode') s.registry.annotate(x.sid, { ultracode: v === 'on' });
    return done;
  });
}
