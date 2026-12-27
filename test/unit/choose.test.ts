import { afterEach, describe, expect, it, vi } from 'vitest';
import { chooseEffort, chooseMode, chooseModel, chooseRemote, chooseRip, chooseUltracode, effortRow, isMenu, ultraSaid, modelRows, modeOf, registerChoose, ultraNote, type Driver } from '../../server/claude/choose.ts';
import type { Screen } from '../../server/claude/tui.ts';

const TOP = '▔'.repeat(60);
const MODELS = ['Default (recommended)', 'Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5'], EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'], MODES = ['manual mode on', 'accept edits on', 'plan mode on', 'auto mode on'];
const SLIDER = '──────────▲───────────────────────────────', LABELS = 'low     medium     high     xhigh      max', STOPS = [0, 10, 20, 29, 40];

/** The parts of the TUI that matter here, as measured on 2.1.330. */
class Fake implements Driver {
  box = ''; modal: 'model' | 'effort' | null = null; here = 4; effort = 1; checked = 4; mode = 0; modes = MODES; prompt = false; working = false; typed: string[] = [];
  saved: string[] = []; session: string[] = []; escapes = 0; frozen = false; noMenu = false; wrongMenu = false; asks = ''; asked = false; digits = true; pending = '';
  rows(): string[] {
    if (this.modal === 'model') return ['❯ hello', TOP, '  Select model', '  Your pick is the default for new sessions.', '', ...MODELS.map((m, i) => `  ${i === this.here ? '❯' : ' '} ${i + 1}.  ${(m + (i === this.checked ? ' ✔' : '')).padEnd(26)}What it is for`), '    ▸   More models', '', '  ◐ Medium effort (default) ←/→ to adjust', '  s to use this session only · Enter to save · Esc to cancel'];
    if (this.modal === 'effort') { const x = STOPS[this.effort]!, p = ' '.repeat(34); return [TOP, '  Effort', '', p + 'Faster                             Smarter', p + '─'.repeat(x) + '▲' + '─'.repeat(SLIDER.length - x - 1) + '      Ultracode  off', p + LABELS + '      Tab to toggle', '', this.effort === 4 ? '  ←/→ to adjust · Enter to use this session only · Esc to cancel' : '  ←/→ to adjust · s to use this session only · Enter to save · Esc to cancel']; }
    return ['❯ 1. Not a menu', 'Select model'];
  }
  /** As parseScreen reads it: a menu is a prompt with its title, and without the message box nothing says that it works. */
  screen(): Screen { return { view: 'session', cols: 200, busy: this.working && !this.asked && !this.prompt && !this.modal && !this.permission, queued: false, stashed: false, held: this.held, maxNumber: 0, footer: this.modes[this.mode], ...(this.permission ? { prompt: { sig: `p${this.saved.length}`, kind: 'permission', title: 'Bash command', options: [{ digit: '1', label: 'Yes', current: true }] } } : this.asked ? { prompt: { kind: 'other', title: this.asks, options: [{ digit: '1', label: `Yes, switch to ${this.pending}`, current: true }, { digit: '2', label: 'No, go back', current: false, isNo: true }] } } : this.prompt ? { prompt: { kind: 'other', title: '', options: [] } } : this.modal ? { prompt: { kind: 'other', title: this.modal === 'effort' ? 'Effort' : 'Select model', options: [] } } : { box: { mode: 'message', content: this.box, draft: this.box, empty: !this.box }, menu: this.box.startsWith('/') ? [{ text: this.wrongMenu ? '/other' : this.box, current: true }] : undefined }) } as unknown as Screen; }
  async look() { return this.screen(); }
  async waitFor(want: (s: Screen) => boolean, _ms = 0): Promise<Screen | undefined> { return want(this.screen()) ? this.screen() : undefined; }
  busy(s: Screen) { return s.busy; }
  mayAsk(_: Screen) { return this.working; }
  async escape(still: (s: Screen) => boolean) { if (!still(this.screen())) return false; this.esc(); return true; }
  esc() { this.press('<esc>'); }
  /** As live.ts does it: line by line with Ctrl+U, each seen, and what cannot be taken back is remembered. */
  owed = ''; late_ = false; mine = ''; held = false;
  type(t: string) { this.mine = t; this.write(t); }
  menu(on: boolean) { this.late_ = on; }
  async takeBack(entered = false) {
    const box = (await this.look()).box;
    if (!entered && box && !box.empty) { this.write('\x15'); if ((await this.waitFor(x => !!x.prompt || !!x.box?.empty, 30_000))?.box?.empty) return true; }
    this.owed = this.mine;
    return false;
  }
  /** `after`: something that happens when this key is read. */
  permission = false; stopped = false; denied = false; after: Record<string, () => void> = {};
  press(d: string): void {
    if (d === '<esc>') { this.escapes++; if (this.permission) { this.denied = true; this.permission = false; this.stopped = true; } else if (this.asked) this.asked = false; else if (this.modal) this.modal = null; else if (this.working) this.stopped = true; }
    else this.key(d);
    this.after[d]?.();
  }
  write(d: string): void { this.typed.push(d); this.press(d); }
  key(d: string): void {
    if (this.permission) { if (d === '\r' || d === '1' || d === '\x1b[Z') { this.permission = false; this.saved.push('YES'); } return; }
    if (this.asked) { if ((d === '1' && this.digits) || d === '\r') { this.asked = false; this.modal = null; this.session.push(this.pending); } return; }
    if (d === '\x1b[Z') { if (!this.frozen) this.mode = (this.mode + 1) % this.modes.length; return; }
    if (this.modal) {
      if (this.frozen) return;
      if (d === '\x1b[A') this.here = Math.max(0, this.here - 1); if (d === '\x1b[B') this.here = Math.min(MODELS.length - 1, this.here + 1);
      if (d === '\x1b[C') this.effort = Math.min(4, this.effort + 1); if (d === '\x1b[D') this.effort = Math.max(0, this.effort - 1);
      if (d === 's' && this.asks) { this.asked = true; this.pending = this.modal === 'model' ? MODELS[this.here]! : EFFORTS[this.effort]!; return; }
      if (d === 's' || d === '\r') { (d === 's' ? this.session : this.saved).push(this.modal === 'model' ? MODELS[this.here]! : EFFORTS[this.effort]!); this.modal = null; }
      return;
    }
    if (d === '\r') { if (!this.noMenu && this.box === '/model') this.modal = 'model'; if (!this.noMenu && this.box === '/effort') this.modal = 'effort'; this.box = ''; return; }
    if (d === '\x15') { this.box = ''; return; }
    this.box += d;
  }
}
const fake = (o: Partial<Fake> = {}): Fake => Object.assign(new Fake(), o);

describe('reading the menus', () => {
  it('finds every model, the highlighted and the current one', () => { const f = fake({ modal: 'model', here: 1 }); expect(modelRows(f.rows())).toEqual(MODELS.map((label, i) => ({ n: i + 1, label, here: i === 1, current: i === 4 }))); });
  it('knows both by their keys in small letters too', () => { // since 2.1.346
    const small = (rows: string[]): string[] => rows.map(r => (/ to (?:save|cancel)\b/.test(r) ? r.toLowerCase() : r));
    expect(modelRows(small(fake({ modal: 'model', here: 1 }).rows()))).toHaveLength(MODELS.length);
    for (let i = 0; i < 5; i++) expect(effortRow(small(fake({ modal: 'effort', effort: i }).rows()))).toEqual({ labels: EFFORTS, at: EFFORTS[i] });
  });
  it('finds what the marker stands over, at every stop', () => { for (let i = 0; i < 5; i++) expect(effortRow(fake({ modal: 'effort', effort: i }).rows())).toEqual({ labels: EFFORTS, at: EFFORTS[i] }); });
  it('sees no menu in a conversation that talks about one', () => { expect(modelRows(['  Select model', '  ❯ 1. Yes', '    2. No', '  s to use this session only', 'Esc to cancel'])).toBeUndefined(); expect(modelRows([TOP, '  Select model', '  ❯ 1. A', '    2. B', '  Enter to save · Esc to cancel'])).toBeUndefined(); expect(effortRow(['  Effort', '▲', 'low max'])).toBeUndefined(); });
  it('knows the modes', () => { expect(MODES.map(modeOf)).toEqual(['manual', 'acceptEdits', 'plan', 'auto']); expect(modeOf('⏵⏵ bypass permissions on (shift+tab to cycle)')).toBe('bypassPermissions'); expect(modeOf('something on')).toBeUndefined(); expect(modeOf(undefined)).toBeUndefined(); });
});

describe('choosing', () => {
  it('a model, for this session only', async () => {
    for (const [want, label] of [['opus', 'Opus 5.5'], ['Sonnet 5.5', 'Sonnet 5.5'], ['default', 'Default (recommended)'], ['haiku', 'Haiku 5.5']]) { const f = fake({ here: 2 }); expect(await chooseModel(f, want!)).toEqual({ ok: true, now: label }); expect([f.session, f.saved, f.escapes]).toEqual([[label], [], 0]); }
  });
  it('an effort, for this session only', async () => { for (const e of EFFORTS) for (const from of [0, 2, 4]) { const f = fake({ effort: from }); expect(await chooseEffort(f, e)).toEqual({ ok: true, now: e }); expect([f.session, f.saved]).toEqual([[e], []]); } });
  it('a mode, and goes round once at most', async () => {
    for (const m of ['manual', 'acceptEdits', 'plan', 'auto'] as const) { const f = fake({ mode: 2 }); expect(await chooseMode(f, m)).toEqual({ ok: true, now: m }); expect(f.typed.length).toBeLessThanOrEqual(3); }
    const f = fake({ modes: MODES.slice(0, 3) }); expect(await chooseMode(f, 'auto')).toMatchObject({ ok: false }); expect(f.typed.length).toBeLessThanOrEqual(3);
  });
  it('never presses Enter in a menu, whatever happens', async () => {
    for (const o of [{ frozen: true }, { here: 0 }, {}]) { const f = fake(o); await chooseModel(f, 'nothing like it'); const g = fake(o); await chooseEffort(g, 'ultra'); const h = fake(o); await chooseModel(h, 'opus'); expect([f.saved, g.saved, h.saved]).toEqual([[], [], []]); expect(f.typed.filter(x => x === '\r')).toHaveLength(1); }
  });
  it('leaves a menu it cannot use with one Escape', async () => { const f = fake(); expect(await chooseModel(f, 'gpt')).toMatchObject({ ok: false, message: expect.stringContaining('does not list') }); expect([f.escapes, f.modal, f.session]).toEqual([1, null, []]); });
  it('works while Claude works, and never stops it', async () => {
    const e = fake({ working: true }); expect(await chooseEffort(e, 'xhigh')).toEqual({ ok: true, now: 'xhigh' }); expect([e.session, e.saved, e.escapes]).toEqual([['xhigh'], [], 0]);
    const m = fake({ working: true }); expect(await chooseModel(m, 'opus')).toEqual({ ok: true, now: 'Opus 5.5' }); expect([m.session, m.saved, m.escapes]).toEqual([['Opus 5.5'], [], 0]);
    const none = fake({ working: true, noMenu: true }); expect(await chooseEffort(none, 'high')).toMatchObject({ ok: false, message: expect.stringContaining('while it works') }); expect(none.escapes).toBe(0);
    const not = fake({ working: true }); expect(await chooseModel(not, 'gpt')).toMatchObject({ ok: false }); expect([not.escapes, not.modal]).toEqual([1, null]); // the menu is there: that Escape is its own
    const ask = fake({ working: true, asks: 'Switch model?' }); expect(await chooseModel(ask, 'opus')).toMatchObject({ ok: false, ask: true }); expect([ask.session, ask.modal]).toEqual([[], null]);
  });
  it('leaves a question that comes meanwhile alone, and says what was changed', async () => {
    for (const [name, run] of [['effort', (f: Fake) => chooseEffort(f, 'xhigh')], ['model', (f: Fake) => chooseModel(f, 'opus')]] as const) {
      const s = fake({ working: true }); s.after.s = () => { s.permission = true; }; // the question was held back by the menu
      expect(await run(s), name).toMatchObject({ ok: true }); expect([s.session.length, s.escapes, s.denied, s.saved]).toEqual([1, 0, false, []]);
      const e = fake({ working: true, noMenu: true }); e.after['\r'] = () => { e.permission = true; }; // in place of the menu
      expect(await run(e), name).toMatchObject({ ok: false }); expect([e.escapes, e.denied, e.stopped, e.saved]).toEqual([0, false, false, []]);
      const g = fake({ working: true }); g.after['\r'] = () => { g.modal = null; g.permission = true; }; // and after it opened
      expect(await run(g), name).toMatchObject({ ok: false }); expect([g.escapes, g.denied, g.saved]).toEqual([0, false, []]);
    }
  });
  it('does not start while Claude asks, or something is typed', async () => {
    for (const o of [{ prompt: true }, { box: 'half a thought' }, { working: true, box: 'half a thought' }]) { const f = fake(o); expect(await chooseModel(f, 'opus')).toMatchObject({ ok: false }); expect(f.typed).toEqual([]); }
    const m = fake({ working: true }); expect(await chooseMode(m, 'plan')).toMatchObject({ ok: true }); expect(await chooseMode(fake({ prompt: true }), 'plan')).toMatchObject({ ok: false });
  });
  it('takes back a command that this Claude does not know', async () => { const f = fake({ wrongMenu: true }); expect(await chooseEffort(f, 'high')).toMatchObject({ ok: false }); expect([f.box, f.typed.includes('\r')]).toEqual(['', false]); });
  it('says when the menu does not come', async () => { const f = fake({ noMenu: true }); expect(await chooseEffort(f, 'high')).toMatchObject({ ok: false, message: expect.stringContaining('menu') }); });
});

/** A busy machine: keys are read `late` ms after they were written, all in order. Claude may want to ask: it holds that back for 1.5 s after the text in the box changed, and behind a menu. */
class Slow extends Fake {
  late = 0; only = ''; queue: { at: number; key: string }[] = []; ready = 0; t0 = Date.now(); wants = 0; starts = 0; edited = 0; torn: [number, number][] = []; odd = false;
  private tick(t: number) {
    if (this.starts && t - this.t0 >= this.starts) { this.working = true; this.starts = 0; }
    if (this.wants && this.working && !this.modal && !this.asked && t >= Math.max(this.t0 + this.wants, this.edited + 1500)) { this.permission = true; this.wants = 0; }
  }
  private read() {
    for (let k = this.queue[0]; k && k.at <= Date.now(); k = this.queue[0]) { this.queue.shift(); this.tick(k.at); const was = this.box; super.press(k.key); if (this.box !== was) this.edited = k.at; }
    this.tick(Date.now());
  }
  private send(key: string) { this.ready = Math.max(this.ready, Date.now() + (!this.only || this.only === key ? this.late : 20)); this.queue.push({ at: this.ready, key }); }
  get half(): boolean { const t = Date.now() - this.t0; return this.torn.some(([a, b]) => t >= a && t < b); }
  override rows() { return this.half ? ['half of a frame'] : super.rows(); }
  override screen(): Screen {
    const x = super.screen();
    if (this.half && this.odd && (this.modal || this.asked)) return { view: 'session', cols: 200, busy: false, queued: false, stashed: false, held: false, maxNumber: 0, prompt: { kind: 'other', title: 'low medium high xhigh max Tab to toggle', options: [] } } as unknown as Screen; // the ▔ is gone already, the last row is not (seen)
    if (this.half) return { view: 'unknown', cols: 200, busy: false, queued: false, stashed: false, held: false, maxNumber: 0 } as unknown as Screen;
    return { ...x, held: !!x.box && !!this.wants && this.working && Date.now() >= this.t0 + this.wants };
  }
  override write(d: string) { this.typed.push(d); this.send(d); }
  override esc() { this.typed.push('<esc>'); this.send('<esc>'); }
  override async look() { this.read(); return this.screen(); }
  override async waitFor(want: (s: Screen) => boolean, ms = 0) { for (const until = Date.now() + ms; ;) { this.read(); const s = this.screen(); if (want(s)) return s; if (Date.now() >= until) return undefined; vi.setSystemTime(Date.now() + 50); } }
  settle() { vi.setSystemTime(Date.now() + 120_000); this.read(); }
}
const slow = (o: Partial<Slow>): Slow => { vi.useFakeTimers({ toFake: ['Date'] }); return Object.assign(new Slow(), o); };
describe('on a machine where Claude reads keys late', () => {
  afterEach(() => { vi.useRealTimers(); });
  const clean = (f: Slow) => { f.settle(); return [f.stopped, f.denied, f.modal, f.box, f.saved]; };
  it('waits, and leaves nothing behind it', async () => {
    for (const working of [false, true]) for (const only of ['\r', 's', '\x1b[C']) for (const late of [4000, 7000, 20_000]) {
      const f = slow({ working, only, late }), r = await chooseEffort(f, 'xhigh');
      expect([r, f.session], `${only} ${late}`).toEqual([{ ok: true, now: 'xhigh' }, ['xhigh']]);
      expect(clean(f), `${only} ${late}`).toEqual([false, false, null, '', []]); vi.useRealTimers();
    }
  });
  it('gives up without a key behind one that is not read', async () => {
    for (const working of [false, true]) for (const only of ['\r', 's', '\x1b[C', '/effort']) {
      const f = slow({ working, only, late: 45_000 }), r = await chooseEffort(f, 'xhigh'), keys = f.typed.length; expect(r, only).toMatchObject({ ok: false, message: expect.stringContaining('not read it yet') }); expect(f.typed.filter(x => x === '<esc>')).toEqual([]);
      f.settle(); expect([f.typed.length, f.stopped, f.denied, f.saved], only).toEqual([keys, false, false, []]);
      expect([!!f.modal, !!f.box], only).toEqual([only === '\r' || only === '\x1b[C', only === '/effort']); // what it leaves, it has said so
      expect([f.late_, !!f.owed], only).toEqual([only === '\r' || only === '\x1b[C', only === '\r' || only === '/effort']); vi.useRealTimers();
    }
  });
  it('presses no Enter when a question could open first, and takes the command back', async () => {
    const f = slow({ working: true, only: '/effort', late: 4000 }); expect(await chooseEffort(f, 'xhigh')).toMatchObject({ ok: false, message: expect.stringContaining('too slowly') }); expect(f.typed).not.toContain('\r'); expect(clean(f)).toEqual([false, false, null, '', []]); vi.useRealTimers();
    const idle = slow({ only: '/effort', late: 4000 }); expect(await chooseEffort(idle, 'xhigh')).toEqual({ ok: true, now: 'xhigh' }); expect(clean(idle)).toEqual([false, false, null, '', []]);
  });
  it('waits for the answer about reading everything again', async () => {
    const no = slow({ working: true, asks: 'Switch model?', only: '<esc>', late: 9000 }); expect(await chooseModel(no, 'opus')).toMatchObject({ ok: false, ask: true }); expect([clean(no), no.session]).toEqual([[false, false, null, '', []], []]); vi.useRealTimers();
    const yes = slow({ working: true, asks: 'Switch model?', only: '1', late: 9000 }); expect(await chooseModel(yes, 'opus', true)).toEqual({ ok: true, now: 'Opus 5.5' }); expect([clean(yes), yes.session, yes.typed.filter(x => x === '\r').length]).toEqual([[false, false, null, '', []], ['Opus 5.5'], 1]);
  });
});

const RUNS: [string, (f: Fake) => Promise<{ ok: boolean; message?: string }>, (f: Fake) => boolean][] = [
  ['effort', f => chooseEffort(f, 'xhigh'), f => f.session.join() === 'xhigh'], ['model', f => chooseModel(f, 'opus'), f => f.session.join() === 'Opus 5.5'], ['model, sure', f => chooseModel(f, 'opus', true), f => f.session.join() === 'Opus 5.5'],
  ['mode', f => chooseMode(f, 'plan'), f => f.modes[f.mode] === 'plan mode on'], ['mode, far', f => chooseMode(f, 'auto'), f => f.modes[f.mode] === 'auto mode on'],
];
describe('a question that comes at any moment', () => {
  afterEach(() => { vi.useRealTimers(); });
  const safe = (f: Slow, name: string, r: { ok: boolean; message?: string }, done: boolean) => {
    f.settle();
    expect([f.saved, f.denied, f.stopped], name).toEqual([[], false, false]); // nobody answered it, stopped the turn, or made a default
    if (r.ok) expect(done, `${name} says it is done`).toBe(true); else if (!/not read it yet|asks something|waiting for an answer/i.test(r.message ?? '')) expect(f.session, `${name}: ${r.message}`).toEqual([]);
    expect(!!f.modal && !f.late_, `${name} leaves a menu`).toBe(false); expect(!!f.box && !f.owed, `${name} leaves text`).toBe(false);
  };
  it('is answered by no key, however late keys are read', async () => {
    let done = 0, held = 0;
    for (const [name, run, is] of RUNS) for (const late of [0, 50, 300, 700, 850, 950, 1200, 1600, 2500, 4000, 9000]) for (let wants = 1; wants < 12_000; wants += late < 900 ? 90 : 350) {
      const f = slow({ working: true, late, wants, asks: name.includes('sure') ? 'Switch model?' : '' }), r = await run(f); f.settle();
      safe(f, `${name} late ${late} wants ${wants}`, r, is(f)); if (r.ok) done++; else held++; vi.useRealTimers();
    }
    expect([done > 500, held > 500]).toEqual([true, true]); // both happen
  });
  it('nor when the turn begins by itself meanwhile', async () => {
    for (const [name, run, is] of RUNS) for (const late of [0, 50, 300, 700]) for (let starts = 1; starts < 4000; starts += 110) for (const after of /^mode(?:,|$)/.test(name) ? [1000, 1600, 3000] : [1, 400, 1600]) { // before it asks there is an answer of the model; the mode key has no text in the box then
      const f = slow({ late, starts, wants: starts + after, asks: name.includes('sure') ? 'Switch model?' : '' }), r = await run(f); f.settle(); safe(f, `${name} late ${late} starts ${starts} wants +${after}`, r, is(f)); vi.useRealTimers();
    }
    const f = slow({ only: '/effort', late: 4000, starts: 1000, wants: 5500 }); expect(await chooseEffort(f, 'xhigh')).toMatchObject({ ok: false }); expect(f.typed).not.toContain('\r'); // asked again when the command shows, not only before
  });
  it('half a frame proves nothing', async () => {
    for (const [name, run, is] of RUNS) for (const only of ['s', '\r', '\x1b[Z', '1', '<esc>']) for (const late of [2500, 8000]) for (let from = 0; from < 6000; from += 210) {
      const f = slow({ working: true, only, late, torn: [[from, from + 150]], wants: ['s', '1', '<esc>'].includes(only) ? 900 : 0 /* a stall that begins between the text and Enter is the one thing left, as in sending */, asks: name.startsWith('model') ? 'Switch model?' : '' }), r = await run(f); f.settle(); safe(f, `${name} ${JSON.stringify(only)} late ${late} torn ${from}`, r, is(f) || (r as { ask?: true }).ask === true); if (!f.wants && !f.permission) expect(r.ok || (r as { ask?: true }).ask, `${name} ${JSON.stringify(only)} late ${late} torn ${from}: ${r.message}`).toBe(true); vi.useRealTimers();
    }
  });
  it('nor does half a frame that reads like a prompt', async () => {
    for (const [name, run, is] of RUNS.slice(0, 3)) for (const late of [0, 2500]) for (let from = 0; from < 6000; from += 45) {
      const f = slow({ only: 's', late, odd: true, torn: [[from, from + 150]], asks: name.includes('sure') ? 'Switch model?' : '' }), r = await run(f); f.settle(); expect([r.ok, is(f)], `${name} late ${late} torn ${from}: ${r.message}`).toEqual([true, true]); safe(f, name, r, is(f)); vi.useRealTimers();
    }
  });
  it('a question that is held back at that moment is not typed over', async () => {
    for (const run of [(f: Fake) => chooseEffort(f, 'xhigh'), (f: Fake) => chooseMode(f, 'plan'), (f: Fake) => chooseUltracode(f, 'on')]) {
      const f = fake({ working: true }); f.after['/effort'] = f.after['.'] = f.after['/effort ultracode on'] = () => { f.held = true; };
      expect(await run(f)).toMatchObject({ ok: false, message: expect.stringContaining('waiting for an answer') }); expect([f.typed.slice(1), f.box]).toEqual([['\x15'], '']);
    }
  });
  it('a menu that turns into a question gets no key', async () => {
    for (const [name, run] of RUNS.slice(0, 3)) for (let n = 1; n < 14; n++) {
      const f = fake({ working: true, effort: 4, here: 4 }); let looks = 0; const rows = f.rows.bind(f);
      f.rows = () => { if (f.modal && ++looks === n) { f.modal = null; f.permission = true; } return rows(); };
      const r = await run(f); expect([f.escapes, f.denied, f.saved, f.stopped], `${name} ${n}`).toEqual([0, false, [], false]); if (f.permission && !f.typed.includes('s')) expect(r.ok, `${name} ${n}`).toBe(false);
    }
  });
});

describe('round the modes', () => {
  afterEach(() => { vi.useRealTimers(); });
  const ALL = ['manual mode on', 'accept edits on', 'plan mode on', 'bypass permissions on', 'auto mode on'];
  it('passes through any of them, and stops in none on the way', async () => {
    for (const modes of [ALL, MODES]) for (const working of [false, true]) for (let mode = 0; mode < modes.length; mode++) for (const want of ['manual', 'acceptEdits', 'plan', 'auto'] as const) {
      const f = fake({ modes, mode, working }); expect(await chooseMode(f, want), `${modes[mode]} -> ${want}`).toEqual({ ok: true, now: want }); expect([modeOf(f.modes[f.mode]), f.box]).toEqual([want, '']);
    }
    const f = fake({ modes: ['manual mode on', 'plan mode on', 'bypass permissions on'], mode: 1 }); expect(await chooseMode(f, 'auto')).toMatchObject({ ok: false, message: expect.stringContaining('does not offer') }); expect(f.mode).toBe(1); // once round, and back where it began
  });
  it('types nothing while nothing can ask, and only what holds questions back when something can', async () => {
    const idle = fake(); await chooseMode(idle, 'plan'); expect(idle.typed).toEqual(['\x1b[Z', '\x1b[Z']);
    const busy = fake({ working: true }); await chooseMode(busy, 'plan'); expect(busy.typed).toEqual(['.', '\x1b[Z', '\x15', '.', '\x1b[Z', '\x15']);
    const draft = fake({ working: true, box: 'half a thought' }); expect(await chooseMode(draft, 'plan')).toMatchObject({ ok: false, message: expect.stringContaining('draft') }); expect([draft.typed, draft.box]).toEqual([[], 'half a thought']);
    const own = fake({ box: 'half a thought' }); expect(await chooseMode(own, 'plan')).toMatchObject({ ok: true }); expect(own.box).toBe('half a thought');
  });
  it('waits for a key that is read late, and says so when it is not', async () => {
    for (const late of [3000, 8000, 20_000]) { const f = slow({ late }); expect(await chooseMode(f, 'plan')).toEqual({ ok: true, now: 'plan' }); f.settle(); expect(f.modes[f.mode]).toBe('plan mode on'); vi.useRealTimers(); }
    const f = slow({ late: 45_000 }); expect(await chooseMode(f, 'plan')).toMatchObject({ ok: false, message: expect.stringContaining('not read it yet') }); expect(f.typed).toHaveLength(1);
  });
  it('does not begin while a question is held back', async () => { const f = fake({ working: true, held: true }); expect(await chooseMode(f, 'plan')).toMatchObject({ ok: false }); expect(await chooseEffort(f, 'high')).toMatchObject({ ok: false }); expect(f.typed).toEqual([]); });
});

describe('without questions from here on', () => {
  const ALL = ['manual mode on', 'accept edits on', 'plan mode on', 'bypass permissions on', 'auto mode on'];
  it('is the mode of that name, idle and while it works', async () => {
    for (const working of [false, true]) for (let mode = 0; mode < ALL.length; mode++) { const f = fake({ modes: ALL, mode, working }); expect(await chooseRip(f), ALL[mode]).toEqual({ ok: true, now: 'bypassPermissions' }); expect([f.modes[f.mode], f.box, f.saved]).toEqual(['bypass permissions on', '', []]); }
    const none = fake({ modes: MODES }); expect(await chooseRip(none)).toMatchObject({ ok: false, message: expect.stringContaining('does not offer') });
  });
  it('says Yes to what is asked, also when more is asked on the way, and then changes it', async () => {
    const f = fake({ modes: ALL, working: true, permission: true }); expect(await chooseRip(f)).toEqual({ ok: true, now: 'bypassPermissions' }); expect([f.saved, f.typed[0], f.permission]).toEqual([['YES'], '1', false]);
    const g = fake({ modes: ALL, working: true, permission: true }); let n = 0; g.after['1'] = () => { if (++n < 3) g.permission = true; }; expect(await chooseRip(g)).toEqual({ ok: true, now: 'bypassPermissions' }); expect(g.saved).toEqual(['YES', 'YES', 'YES']);
    const h = fake({ modes: ALL, working: true, permission: true }); h.after['1'] = () => { h.permission = true; }; expect(await chooseRip(h)).toMatchObject({ ok: false }); expect(h.saved.length).toBeLessThanOrEqual(8); // it does not go on for ever
  });
  it('and to what opens at any moment while it changes it', async () => {
    for (let n = 1; n < 24; n++) { const f = fake({ modes: ALL }), was = f.screen.bind(f); let looks = 0; f.screen = () => { if (++looks === n) f.permission = true; return was(); }; expect(await chooseRip(f), `look ${n}`).toEqual({ ok: true, now: 'bypassPermissions' }); expect(f.modes[f.mode], `look ${n}`).toBe('bypass permissions on'); expect(f.saved.length, `look ${n}`).toBeLessThanOrEqual(1); }
  });
  it('answers nothing that is more than a Yes', async () => {
    for (const p of [{ kind: 'question', options: [{ digit: '1', label: 'Yes' }] }, { kind: 'plan', options: [{ digit: '1', label: 'Yes' }] }, { kind: 'permission', options: [{ digit: '1', label: 'Yes, and delete' }] }, { kind: 'permission', needsTerminal: true, options: [{ digit: '1', label: 'Yes' }] }, { kind: 'permission', options: [] }]) {
      const f = fake({ modes: ALL }), was = f.screen.bind(f); f.screen = () => ({ ...was(), box: undefined, prompt: { sig: 's', title: 'x', body: '', notes: [], needsTerminal: false, ...p } } as never);
      expect(await chooseRip(f), JSON.stringify(p)).toMatchObject({ ok: false }); expect(f.typed).toEqual([]);
    }
  });
});

describe('when the whole conversation has to be read again', () => {
  it('goes back, and says what it would cost', async () => {
    const f = fake({ asks: 'Switch model?' });
    expect(await chooseModel(f, 'opus')).toMatchObject({ ok: false, ask: true, message: expect.stringContaining('whole conversation') });
    expect([f.session, f.saved, f.modal, f.asked, f.escapes]).toEqual([[], [], null, false, 2]);
  });
  it('is answered when it is meant, with the digit, and never with Enter behind it', async () => {
    const f = fake({ asks: 'Switch model?' }), g = fake({ asks: 'Switch effort?' });
    expect([await chooseModel(f, 'opus', true), await chooseEffort(g, 'high', true)]).toEqual([{ ok: true, now: 'Opus 5.5' }, { ok: true, now: 'high' }]);
    expect([f.session, f.saved, g.session, g.saved]).toEqual([['Opus 5.5'], [], ['high'], []]);
    const deaf = fake({ asks: 'Switch model?', digits: false }); expect(await chooseModel(deaf, 'opus', true)).toMatchObject({ ok: false }); expect([deaf.session, deaf.saved, deaf.typed.filter(x => x === '\r').length]).toEqual([[], [], 1]);
  });
  it('answers no other question', async () => {
    const f = fake({ asks: 'Delete everything?' });
    expect(await chooseModel(f, 'opus', true)).toMatchObject({ ok: false, message: expect.stringContaining('asks something') });
    expect([f.session, f.typed.at(-1), f.asked]).toEqual([[], 's', true]);
  });
});

describe('the route', () => {
  it('a local session has its modes that ask, and nothing of Claude’s', async () => {
    let h: any, driven = 0; registerChoose({ on: (_m: string, _p: string, f: any) => { h = f; } } as any, { registry: { get: () => ({ sid: 's1', kind: 'background', local: true }), annotate() {} }, live: { drive: async () => { driven++; return { ok: true, now: 'plan' }; } } } as any);
    const call = (b: unknown) => h({ params: { sid: 's1' }, json: async () => b });
    for (const b of [{ model: 'Opus' }, { effort: 'high' }, { ultracode: 'on' }, { mode: 'auto' }]) await expect(call(b), JSON.stringify(b)).rejects.toMatchObject({ status: 409, code: 'local' });
    expect(driven).toBe(0); await call({ mode: 'plan' }); await call({ mode: 'manual' }); expect(driven).toBe(2);
  });
  it('a local session may go on without questions: itself, or as a new one when it was started without that', async () => {
    const make = (x: object, again?: unknown) => { let h: any, driven = 0, made = 0; registerChoose({ on: (_m: string, _p: string, f: any) => { h = f; } } as any, { registry: { get: () => ({ sid: 's1', kind: 'background', ...x }), annotate() {} }, live: { drive: async () => { driven++; return { ok: true, now: 'bypassPermissions' }; } }, spawn: { again: async () => { made++; return again; } } } as any); return { call: (b: object) => h({ params: { sid: 's1' }, json: async () => ({ mode: 'bypassPermissions', ...b }) }), n: () => [driven, made] }; };
    const own = make({ local: true, canRip: true }); expect(await own.call({})).toMatchObject({ ok: true }); expect(own.n()).toEqual([1, 0]);
    const old = make({ local: true }, { ok: true, sid: 's2', shortId: 'abcdef01', goes: true }); await expect(old.call({})).rejects.toMatchObject({ status: 409, code: 'ask', message: expect.stringContaining('new session') }); expect(old.n()).toEqual([0, 0]);
    expect(await old.call({ sure: true })).toEqual({ ok: true, now: 'bypassPermissions', sid: 's2', goes: true }); expect(old.n()).toEqual([0, 1]);
    await expect(make({ local: true }, { ok: false, message: 'accept it', accept: true }).call({ sure: true })).rejects.toMatchObject({ status: 409, code: 'accept' }); await expect(make({ local: true }, { ok: false, message: 'no relay' }).call({ sure: true })).rejects.toMatchObject({ status: 409, code: 'not-chosen', message: 'no relay' });
    const claude = make({ canRip: true }); await expect(claude.call({ sure: true })).rejects.toMatchObject({ status: 400 }); expect(claude.n()).toEqual([0, 0]); // one of Claude's has auto mode
  });
  it('one at OpenRouter goes on as a new one on another model', async () => {
    const make = (x: object, again: unknown = { ok: true, sid: 's2', shortId: 'abcdef01' }) => { let h: any; const made: unknown[] = []; registerChoose({ on: (_m: string, _p: string, f: any) => { h = f; } } as any, { registry: { get: () => ({ sid: 's1', kind: 'background', state: 'idle', local: true, via: 'openrouter', ...x }), annotate() {} }, live: { drive: async () => { made.push('driven'); return { ok: true }; } }, spawn: { again: async (...a: unknown[]) => { made.push(a); return again; } } } as any); return { call: (b: object) => h({ params: { sid: 's1' }, json: async () => b }), made }; };
    const a = make({}); expect(await a.call({ model: 'qwen/qwen4-max' })).toEqual({ ok: true, now: 'qwen/qwen4-max', sid: 's2' }); expect(a.made).toEqual([['s1', { model: 'qwen/qwen4-max' }]]);
    for (const state of ['working', 'needs']) { const b = make({ state }); await expect(b.call({ model: 'qwen/qwen4-max' }), state).rejects.toMatchObject({ status: 409, code: 'ask' }); expect(b.made).toEqual([]); expect(await b.call({ model: 'qwen/qwen4-max', sure: true })).toMatchObject({ sid: 's2' }); }
    for (const model of ['../x', '--bg', 'a b/c', 'Z/x;y', '', 'x'.repeat(130), 7]) { const b = make({}); await expect(b.call({ model }), String(model)).rejects.toMatchObject({ status: 400 }); expect(b.made).toEqual([]); }
    await expect(make({}, { ok: false, message: 'not listed' }).call({ model: 'z-ai/none' })).rejects.toMatchObject({ status: 409, code: 'not-chosen', message: 'not listed' }); await expect(make({ kind: 'ended' }).call({ model: 'qwen/qwen4-max' })).rejects.toMatchObject({ status: 409, code: 'terminal' });
    const sent: unknown[] = [], swap = (state: string, goes: boolean) => { let h: any; registerChoose({ on: (_m: string, _p: string, f: any) => { h = f; } } as any, { registry: { get: () => ({ sid: 's1', kind: 'background', state, local: true, via: 'openrouter', canSwap: true }), annotate() {} }, live: { send: async (...a: unknown[]) => { sent.push(a); return { ok: true }; } }, spawn: { again: async () => ({ ok: true, sid: 's1', shortId: 'a', ...(goes ? { goes: true } : {}) }) } } as any); return (b: object) => h({ params: { sid: 's1' }, json: async () => b }); };
    expect(await swap('idle', false)({ model: 'qwen/qwen4-max' })).toEqual({ ok: true, now: 'qwen/qwen4-max', sid: 's1' }); expect(sent).toEqual([]); await expect(swap('working', true)({ model: 'qwen/qwen4-max' })).rejects.toMatchObject({ code: 'ask', message: expect.stringContaining('started again') }); expect(await swap('working', true)({ model: 'qwen/qwen4-max', sure: true })).toMatchObject({ sid: 's1', goes: true }); expect(sent).toEqual([['s1', { mode: 'message', segments: [{ t: 'text', text: 'Go on where you were.' }] }, { wake: true }]]);
    const e = make({}); expect(await e.call({ effort: 'max' })).toMatchObject({ ok: true }); expect(e.made).toEqual(['driven']); // in the session itself
    const c = make({}); for (const b of [{ ultracode: 'on' }]) await expect(c.call(b)).rejects.toMatchObject({ status: 409, code: 'local', message: expect.stringContaining('An OpenRouter session') }); await expect(c.call({ mode: 'auto' })).rejects.toMatchObject({ message: expect.stringContaining('for an OpenRouter session') }); expect(c.made).toEqual([]);
    const local = make({ via: undefined }); await expect(local.call({ model: 'qwen' })).rejects.toMatchObject({ status: 409, code: 'local', message: expect.stringContaining('A local session') }); await expect(local.call({ model: 'qwen/qwen4-max' })).rejects.toMatchObject({ status: 400 }); const claude = make({ via: undefined, local: undefined }); await expect(claude.call({ model: 'qwen/qwen4-max' })).rejects.toMatchObject({ status: 400 }); expect([local.made, claude.made]).toEqual([[], []]);
  });
  const setup = (kind = 'background', done: unknown = { ok: true, now: 'high' }) => { let h: any; const notes: unknown[] = []; registerChoose({ on: (_m: string, _p: string, f: any) => { h = f; } } as any, { registry: { get: (s: string) => (s === 's1' ? { sid: 's1', kind } : undefined), annotate: (...a: unknown[]) => { notes.push(a); } }, live: { drive: async () => done } } as any); return { notes, call: (b: unknown, sid = 's1') => h({ params: { sid }, json: async () => b }) }; };
  it('takes one known thing at a time', async () => {
    const t = setup(); expect(await t.call({ effort: 'high' })).toEqual({ ok: true, now: 'high' }); expect(t.notes).toEqual([['s1', { effort: 'high' }]]);
    for (const b of [{}, { mode: 'bypassPermissions' }, { effort: 'high', model: 'opus' }, { model: 'a\rb' }, { model: '/exit' }, { effort: 5 }]) await expect(t.call(b), JSON.stringify(b)).rejects.toMatchObject({ status: 400 });
    await expect(t.call({ effort: 'low' }, 'nope')).rejects.toMatchObject({ status: 404 });
  });
  it('takes ultracode on and off and nothing else', async () => {
    const t = setup(); await expect(t.call({ ultracode: 'maybe' })).rejects.toMatchObject({ status: 400 }); await expect(t.call({ ultracode: true })).rejects.toMatchObject({ status: 400 });
    expect(t.notes).toEqual([]); await t.call({ ultracode: 'on' }); await t.call({ ultracode: 'off' }); expect(t.notes).toEqual([['s1', { ultracode: true }], ['s1', { ultracode: false }]]);
  });
  it('takes Remote Control on and nothing else, and not for a local session', async () => {
    const t = setup('background', { ok: true, now: 'on' }); expect(await t.call({ remote: 'on' })).toEqual({ ok: true, now: 'on' });
    for (const remote of ['off', true, '']) await expect(t.call({ remote }), String(remote)).rejects.toMatchObject({ status: 400 });
    await expect(t.call({ remote: 'on', effort: 'low' })).rejects.toMatchObject({ status: 400 }); await expect(setup('interactive').call({ remote: 'on' })).rejects.toMatchObject({ status: 409, code: 'terminal' });
    let h: any; registerChoose({ on: (_m: string, _p: string, f: any) => { h = f; } } as any, { registry: { get: () => ({ sid: 's1', kind: 'background', local: true }) }, live: { drive: async () => { throw new Error('driven'); } } } as any);
    await expect(h({ params: { sid: 's1' }, json: async () => ({ remote: 'on' }) })).rejects.toMatchObject({ status: 409, code: 'local' });
  });
  it('refuses terminals, and passes on why not', async () => { await expect(setup('interactive').call({ effort: 'low' })).rejects.toMatchObject({ status: 409, code: 'terminal' }); await expect(setup('background', { ok: false, message: 'Claude is working.' }).call({ model: 'opus' })).rejects.toThrow('Claude is working.'); await expect(setup('background', { ok: false, ask: true, message: 'Again?' }).call({ model: 'opus' })).rejects.toMatchObject({ status: 409, code: 'ask' }); });
});

describe('Remote Control', () => {
  const BOX = '─'.repeat(40), MENU = [TOP, '  Remote Control', '', '  This session is available in the Claude mobile app and at https://claude.ai/code/x.', '', '    Disconnect this session', '    Show QR code   Scan with your phone to open this session', '  ❯ Continue', '', '  ↑/↓ to navigate · Enter to select · Esc to close'];
  const ASK = [TOP, '  Remote Control', '', '  Turn it on?', '', '  ❯ Yes', '    No', '', '  Enter to select · Esc to close'];
  /** A session that takes `/remote-control` the way Claude Code 2.1.337 does. `was`: it is on, and the deck does not know yet. */
  const session = (o: { was?: boolean; says?: string; asks?: boolean; draft?: string; dead?: boolean; knows?: (n: number) => boolean } = {}) => {
    const typed: string[] = [], lines = ['⏺ hi']; let box = o.draft ?? '', on = false, modal: string[] | null = null, late = false, n = 0;
    const screen = () => (modal ? { prompt: { kind: 'other', title: 'Remote Control', options: [] } } : { box: { content: box, draft: box, empty: !box, mode: 'message' } }) as any;
    const d: Driver = {
      look: async () => screen(), rows: () => (modal ? [...lines, ...modal] : [...lines, BOX, `❯ ${box}`, BOX]), busy: () => false, mayAsk: () => false, type: x => { d.write(x); }, menu: v => { late = v; },
      escape: async still => { if (!still(screen())) return false; typed.push('<esc>'); modal = null; return true; }, takeBack: async () => { box = ''; typed.push('back'); return true; },
      waitFor: async want => { for (let i = 0; i < 4; i++) { const s = screen(); if (want(s)) return s; await Promise.resolve(); } return undefined; },
      write: x => {
        typed.push(x);
        if (x !== '\r') { box += x; return; }
        box = '';
        if (o.was) modal = MENU; else if (o.asks) modal = ASK; else if (o.says) lines.push('❯ /remote-control', `  ⎿  ${o.says}`); else if (!o.dead) { on = true; lines.push('❯ /remote-control', '  /remote-control is active · Continue here'); }
      },
    };
    return { d, typed, on: () => (o.knows ? o.knows(n++) : on), late: () => late, open: () => !!modal };
  };
  it('is turned on by its command, and the session’s own file says so', async () => {
    const a = session(); expect(await chooseRemote(a.d, a.on)).toEqual({ ok: true, now: 'on' }); expect(a.typed).toEqual(['/remote-control', '\r']); expect(a.late()).toBe(false);
    expect(await chooseRemote(a.d, a.on)).toEqual({ ok: true, now: 'on' }); expect(a.typed).toHaveLength(2); // it is on: the command would open a menu that can turn it off
  });
  it('leaves the menu of one that was on already, and turns nothing off', async () => {
    for (const from of [2, 3, 4]) { const a = session({ was: true, knows: n => n >= from }); expect(await chooseRemote(a.d, a.on), String(from)).toEqual({ ok: true, now: 'on' }); expect(a.typed).toEqual(['/remote-control', '\r', '<esc>']); expect(a.open()).toBe(false); } // whenever the list says so
    const b = session({ was: true, knows: n => n >= 1 }); expect(await chooseRemote(b.d, b.on)).toEqual({ ok: true, now: 'on' }); expect(b.typed).toEqual(['/remote-control', 'back']); // while it was typed
    const c = session({ was: true }); expect(await chooseRemote(c.d, c.on)).toEqual({ ok: false, message: expect.stringContaining('not connected yet') }); expect(c.typed).toEqual(['/remote-control', '\r', '<esc>']); // the menu is there while it connects, too
  });
  it('leaves to a person what Claude asks first', async () => { const a = session({ asks: true }); expect(await chooseRemote(a.d, a.on)).toEqual({ ok: false, message: expect.stringContaining('Answer it in the session') }); expect(a.typed).toEqual(['/remote-control', '\r']); });
  it('says why it is still off', async () => {
    const a = session({ says: 'Remote Control needs a claude.ai sign-in.' }); expect(await chooseRemote(a.d, a.on)).toEqual({ ok: false, message: 'Remote Control needs a claude.ai sign-in.' });
    const b = session({ dead: true }); expect(await chooseRemote(b.d, b.on)).toMatchObject({ ok: false, message: expect.stringContaining('did not turn it on') });
    const c = session({ draft: 'my own words' }); expect((await chooseRemote(c.d, c.on)).ok).toBe(false); expect(c.typed).toEqual([]);
  });
  it('knows its menu from a question with the same title', () => { const s = { prompt: { title: 'Remote Control' } } as any; expect([isMenu(s, MENU), isMenu(s, ASK), isMenu({ ...s, box: {} }, MENU)]).toEqual([true, false, false]); });
});

describe('ultracode', () => {
  const BOX = '─'.repeat(40);
  /** A session that takes `/effort ultracode …` the way Claude Code 2.1.330 does, or answers something else. */
  const session = (o: { says?: (want: string) => string | undefined; working?: boolean; draft?: string; deaf?: boolean; menu?: string; was?: string[] } = {}) => {
    const lines: string[] = [...(o.was ?? ['⏺ hi'])], typed: string[] = []; let box = o.draft ?? '';
    const screen = () => ({ box: { content: box.replace(/\s+/g, ''), draft: box, empty: !box, mode: 'message' }, ...(o.menu && box.startsWith('/') ? { menu: [{ current: true, text: o.menu }] } : {}) }) as any;
    const d: Driver = {
      look: async () => screen(), rows: () => [...lines, BOX, `❯ ${box}`, BOX], busy: () => !!o.working, mayAsk: () => !!o.working, escape: async () => { typed.push('<esc>'); return true; }, menu: () => {}, type: x => { d.write(x); }, takeBack: async () => { if (!box) return false; box = ''; typed.push('back'); return true; },
      waitFor: async want => { for (let i = 0; i < 4; i++) { const s = screen(); if (want(s)) return s; await Promise.resolve(); } return undefined; },
      write: x => { typed.push(x); if (x === '\x7f') { box = box.slice(0, -1); return; } if (x === '\r') { const w = /^\/effort ultracode (on|off)$/.exec(box)?.[1]; const say = w && (o.says ?? (y => `Ultracode ${y}${y === 'on' ? ' (this session only): dynamic workflows on every task' : ''}. Effort stays medium.`))(w); if (w) lines.push('', `❯ ${box}     `, ...(say ? [`  ⎿  ${say}`] : [])); box = ''; return; } if (!o.deaf) box += x; },
    };
    return { d, typed, lines };
  };
  it('is switched by its command, and the session says so', async () => {
    const a = session(); expect(await chooseUltracode(a.d, 'on')).toEqual({ ok: true, now: 'on' }); expect(a.typed).toEqual(['/effort ultracode on', '\r']);
    expect(await chooseUltracode(a.d, 'off')).toEqual({ ok: true, now: 'off' }); expect(await chooseUltracode(a.d, 'on')).toEqual({ ok: true, now: 'on' });
  });
  it('says what the session said when it did not', async () => {
    const no = session({ says: () => 'Ultracode is not available: dynamic workflows are off.' });
    expect(await chooseUltracode(no.d, 'on')).toEqual({ ok: false, message: 'Ultracode is not available: dynamic workflows are off.' });
    const mute = session({ says: () => undefined, was: ['❯ /effort ultracode on', '  ⎿  Ultracode on (this session only)', '❯ and now?', '⏺ fine'] }); // an earlier answer is not this one
    expect(await chooseUltracode(mute.d, 'on')).toMatchObject({ ok: false, message: expect.stringContaining('did not say') });
  });
  it('takes no old answer, no words of the conversation and no refusal for a success', async () => {
    const echo = ['❯ /effort ultracode on', '  ⎿  Ultracode on (this session only): dynamic workflows on every task.'];
    const refused = session({ says: () => 'Invalid argument: ultracode on. Valid options are: low, medium, high' }); expect(await chooseUltracode(refused.d, 'on')).toEqual({ ok: false, message: 'Invalid argument: ultracode on. Valid options are: low, medium, high' });
    const slow = session({ was: echo, says: () => undefined }); slow.d.write = (w => (x: string) => { if (x === '\r') { const n = slow.lines.length; w(x); slow.lines.length = n; } else w(x); })(slow.d.write); // the box is empty, and nothing new was drawn
    expect(await chooseUltracode(slow.d, 'on')).toMatchObject({ ok: false, message: expect.stringContaining('did not say') });
    const told = session({ was: ['⏺ Type this:', '', '  ❯ /effort ultracode on', '    ⎿  Ultracode on'], says: () => undefined }); expect((await chooseUltracode(told.d, 'on')).ok).toBe(false);
    const again = session({ was: echo }); expect(await chooseUltracode(again.d, 'on')).toEqual({ ok: true, now: 'on' }); // said once more
  });
  it('is switched while Claude works, where the answer is a note over the box', async () => {
    const a = session({ working: true }); let note = ''; const rows = a.d.rows.bind(a.d), write = a.d.write.bind(a.d);
    a.d.rows = () => { const r = rows(), i = r.indexOf(BOX); return note ? [...r.slice(0, i), `                    ${note}`, ...r.slice(i)] : r; };
    a.d.write = x => { if (x === '\r') { const n = a.lines.length; write(x); a.lines.length = n; note = 'Ultracode on (this session only): dynamic workflows on every task. Effort stays'; } else write(x); };
    expect(await chooseUltracode(a.d, 'on')).toEqual({ ok: true, now: 'on' }); expect(a.typed).toEqual(['/effort ultracode on', '\r']);
    const b = session({ working: true, says: () => undefined }); expect(await chooseUltracode(b.d, 'on')).toMatchObject({ ok: false, message: expect.stringContaining('did not say') }); expect(b.typed).not.toContain('<esc>');
    expect([ultraNote(['⏺ x', '   Ultracode off. Effort stays high.', BOX, '❯', BOX], 'on'), ultraNote(['⏺ x', '   Ultracode off. Effort stays high.', BOX, '❯', BOX], 'off'), ultraNote(['⏺ Ultracode on', '', BOX, '❯', BOX], 'on')]).toEqual([undefined, 'Ultracode off. Effort stays high.', undefined]);
  });
  it('types nothing over a draft, and takes back what went nowhere', async () => {
    for (const o of [{ draft: 'my own words' }, { working: true, draft: 'my own words' }]) { const s = session(o); expect((await chooseUltracode(s.d, 'on')).ok).toBe(false); expect(s.typed).toEqual([]); }
    const deaf = session({ deaf: true }); expect((await chooseUltracode(deaf.d, 'on')).ok).toBe(false); expect(deaf.typed).not.toContain('\r');
    const other = session({ menu: '/exit' }); expect(await chooseUltracode(other.d, 'on')).toMatchObject({ ok: false, message: expect.stringContaining('/effort') }); expect(other.typed).not.toContain('\r');
  });
  it('reads only the answer to the last command', () => {
    expect(ultraSaid(['❯ /effort ultracode on', '  ⎿  Ultracode on', '', '❯ /effort ultracode off   ', '  ⎿  Ultracode off. Effort stays high.', '❯ '], 'off')).toBe('Ultracode off. Effort stays high.');
    expect(ultraSaid(['❯ /effort ultracode on'], 'on')).toBeUndefined(); expect(ultraSaid(['⏺ I ran /effort ultracode on', '  ⎿  Ultracode on'], 'on')).toBeUndefined();
  });
});
