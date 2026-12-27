import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, closeSync, cpSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Item, MediaRef, SourceRef, TranscriptDelta, TranscriptPage } from '../../shared/types.ts';
import type { Config, Log, MediaService } from '../../server/services.ts';
import { createHistory, findLines, type HistoryModule, type HistoryOptions } from '../../server/claude/history.ts';
import { createMedia, type MediaModule } from '../../server/claude/media.ts';
import { extraOf, type AgentsModule, type LiveProc, type Liveness, type MadeModule, type Rec } from '../../server/claude/transcript.ts';

const FIX = fileURLToPath(new URL('../fixtures/claude', import.meta.url));
for (const f of readdirSync(FIX, { recursive: true, encoding: 'utf8' })) utimesSync(path.join(FIX, f), 1_760_000_000, 1_760_000_000); // fresh from git they look as if somebody was just writing them
const BIG = '5e11ab1e-0000-4000-8000-00000000000a';
const SID = 'aaaaaaaa-0000-4000-8000-000000000001';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAE0lEQVR42mOQizpBEmIY1UALDQAzrqABPSpRRgAAAABJRU5ErkJggg==';

let dir: string;
const stops: { stop(): unknown }[] = [];
const problems: string[] = [];
const log: Log = { info() {}, warn: (m, e) => { problems.push(`${m} ${String((e as Error)?.stack ?? e ?? '')}`); }, error: (m, e) => { problems.push(`${m} ${String((e as Error)?.stack ?? e ?? '')}`); } };
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'history-')); problems.length = 0; });
afterEach(async () => { for (const s of stops.splice(0)) await s.stop(); rmSync(dir, { recursive: true, force: true }); expect(problems).toEqual([]); });

const sleep = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error('it did not happen'); await sleep(5); }
}

/* ------------------------------------------------------------------ stand-ins */

const media = {
  block: (o: { file: string; offset: number; length: number; index: number; mime: string; name: string; ts: number; source: SourceRef; itemId?: string; how: MediaRef['how']; bytes?: number }): MediaRef =>
    ({ id: `${o.offset}:${o.index}`, origin: 'block', name: o.name, mime: o.mime, bytes: o.bytes, ts: o.ts, source: o.source, itemId: o.itemId, how: o.how }),
  file: (o: { path: string; ts: number; source: SourceRef; itemId?: string; how: MediaRef['how'] }): MediaRef =>
    ({ id: `f:${o.path}`, origin: 'file', name: path.basename(o.path), path: o.path, mime: 'image/png', ts: o.ts, source: o.source, itemId: o.itemId, how: o.how }),
  isImagePath: (p: string): boolean => /\.(png|svg)$/.test(p),
  measure: async (r: MediaRef): Promise<MediaRef> => { r.w = 5; r.h = 6; return r; },
} as unknown as MediaService;

class FakeLive implements Liveness {
  procs = new Map<string, LiveProc>();
  private subs = new Map<string, Set<(p: LiveProc | undefined) => void>>();
  set(sid: string, p: Partial<LiveProc> | undefined): void {
    if (p) this.procs.set(sid, { sid, pid: 1, kind: 'bg', status: 'busy', ...p }); else this.procs.delete(sid);
    for (const cb of this.subs.get(sid) ?? []) cb(this.procs.get(sid));
  }
  get(sid: string): LiveProc | undefined { return this.procs.get(sid); }
  async fresh(sid: string): Promise<LiveProc | undefined> { return this.procs.get(sid); }
  onChange(sid: string, cb: (p: LiveProc | undefined) => void): () => void { const s = this.subs.get(sid) ?? new Set(); this.subs.set(sid, s); s.add(cb); return () => { s.delete(cb); }; }
  stop(): void {}
}
const noAgents: AgentsModule = { feed: async sid => ({ sid, rev: 0, agents: [], workflows: [] }), subscribe: () => () => {} };
const noMade: MadeModule = { feed: async sid => ({ sid, rev: 0, media: [], files: [] }), subscribe: () => () => {} };
const config = (claudeDir: string): Config => ({ claudeDir, home: '/home/ada', dataDir: path.join(dir, 'data') } as unknown as Config);
function make(claudeDir = dir, o: HistoryOptions & { media?: MediaService } = {}): { h: HistoryModule; live: FakeLive } {
  const live = new FakeLive();
  const h = createHistory(config(claudeDir), log, o.media ?? media, { liveness: live, makeAgents: () => noAgents, makeMade: () => noMade, ...o });
  stops.push(h);
  return { h, live };
}

/** What a browser holds: the same rules as the client. */
class Client {
  items: Item[] = []; rev = -1; deltas: TranscriptDelta[] = []; unsub = (): void => {}; hasEarlier = false; cursor: string | undefined;
  waiting: TranscriptDelta[] | undefined; // when set, changes wait here, as they do in a browser until it paints
  private constructor(private readonly h: HistoryModule, private readonly src: SourceRef) {}
  static async open(h: HistoryModule, src: SourceRef): Promise<Client> {
    const c = new Client(h, src);
    const early: TranscriptDelta[] = [];
    let ready = false;
    const r = await h.subscribe(src, d => { const copy = JSON.parse(JSON.stringify(d)) as TranscriptDelta; if (ready) c.apply(copy); else early.push(copy); });
    c.load(r.page); ready = true;
    for (const d of early) c.apply(d);
    c.unsub = r.unsub;
    return c;
  }
  load(p: TranscriptPage): void { this.items = plain(p.items); this.rev = p.rev; this.hasEarlier = p.hasEarlier; this.cursor = p.earlierCursor; }
  async earlier(): Promise<void> {
    const p = plain(await this.h.page(this.src, { before: this.cursor!, limit: 200 })), have = new Set(this.items.map(x => x.id));
    this.items = [...p.items.filter(x => !have.has(x.id)), ...this.items]; this.hasEarlier = p.hasEarlier; this.cursor = p.earlierCursor;
  }
  paint(): void { const all = this.waiting ?? []; this.waiting = undefined; for (const d of all) this.apply(d); }
  async toStart(): Promise<void> { while (this.hasEarlier) await this.earlier(); }
  apply(d: TranscriptDelta): void {
    if (this.waiting) { this.waiting.push(d); return; }
    if (d.rev <= this.rev) throw new Error('rev went back');
    this.rev = d.rev; this.deltas.push(d);
    const at = new Map(this.items.map((x, i) => [x.id, i]));
    for (const u of d.upsert) { const i = at.get(u.id); if (i === undefined) { at.set(u.id, this.items.length); this.items.push(u); } else this.items[i] = u; }
    if (d.remove?.length) { const gone = new Set(d.remove); this.items = this.items.filter(x => !gone.has(x.id)); }
  }
}

/* ------------------------------------------------------------------- records */

let n = 0;
const rec = (type: string, more: Rec): Rec => ({ parentUuid: n ? `u${n}` : null, isSidechain: false, type, uuid: `u${++n}`, timestamp: new Date(1_760_000_000_000 + n * 1000).toISOString(), cwd: '/w', ...more });
const me = (text: unknown, more: Rec = {}): Rec => rec('user', { promptId: 'p', message: { role: 'user', content: text }, origin: { kind: 'human' }, promptSource: 'typed', ...more });
const ans = (b: Rec, more: Rec = {}, id = `msg_${n}`): Rec => { const r = rec('assistant', {}); return { parentUuid: r.parentUuid, isSidechain: false, message: { model: 'claude-opus-5-5', id, type: 'message', role: 'assistant', content: [b], stop_reason: null }, type: 'assistant', uuid: r.uuid, timestamp: r.timestamp, cwd: '/w', ...more }; };
const says = (text: string): Rec => ans({ type: 'text', text });
const calls = (id: string, name: string, input: Rec): Rec => ans({ type: 'tool_use', id, name, input }, {}, `msg_${id}`);
const gets = (id: string, content: unknown, r?: unknown, more: Rec = {}): Rec => rec('user', { promptId: 'p', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, ...(more.is_error ? { is_error: true } : {}) }] }, ...(r === undefined ? {} : { toolUseResult: r }) });
const end = (ms = 5): Rec => rec('system', { subtype: 'turn_duration', durationMs: ms });
const jsonl = (...r: Rec[]): string => r.map(x => JSON.stringify(x) + '\n').join('');
beforeEach(() => { n = 0; });

const file = (sid = SID, slug = '-w'): string => { const f = path.join(dir, 'projects', slug, `${sid}.jsonl`); mkdirSync(path.dirname(f), { recursive: true }); return f; };
const texts = (items: readonly Item[]): string[] => items.map(i => (i.k === 'user' ? `me ${i.text}` : i.k === 'say' ? `say ${i.md}` : i.k === 'tool' ? `${i.title} ${i.status}` : i.k === 'event' ? i.text : i.k));
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A long conversation: `turns` turns of `steps` calls, with images and noise in between. */
function longTranscript(f: string, turns: number, steps: number, pad = 400): void {
  const fd = openSync(f, 'w');
  for (let t = 0; t < turns; t++) {
    let out = jsonl(me(`Question ${t}`), says(`Looking at ${t}`));
    for (let s = 0; s < steps; s++) {
      const id = `toolu_${t}_${s}`;
      out += s % 7 === 3
        ? jsonl(calls(id, 'Read', { file_path: `/w/pic${t}.png` }), gets(id, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]))
        : jsonl(calls(id, 'Bash', { command: `make step-${s}`, description: 'x' }), gets(id, `output of ${t} ${s} `.repeat(pad / 10), { stdout: `output of ${t} ${s} `.repeat(pad / 10), stderr: '', interrupted: false }));
      if (s % 5 === 0) out += JSON.stringify({ type: 'api-request-blob', hash: 'x', message: { role: 'user', content: 'A '.repeat(pad) } }) + '\n';
    }
    out += jsonl(says(`Answer ${t}`), end());
    writeSync(fd, out);
  }
  closeSync(fd);
}

/* --------------------------------------------------------------------- pages */

describe('pages', () => {
  it('end to end they are the whole transcript, each item once and in order', async () => {
    const f = file();
    longTranscript(f, 60, 23);
    const { h } = make();
    const whole = plain(await h.deps.parseSource({ sid: SID }));
    expect(whole.length).toBe(60 * (23 + 4));
    for (const limit of [10, 37, 200, 1000]) {
      let p = await h.page({ sid: SID }, { limit });
      let all = plain(p.items), pages = 1;
      expect(p.items.length).toBeLessThanOrEqual(limit * 2);
      while (p.hasEarlier) { p = await h.page({ sid: SID }, { limit, before: p.earlierCursor! }); all = [...plain(p.items), ...all]; pages++; expect(p.items.length).toBeGreaterThan(0); }
      expect(p.earlierCursor).toBeUndefined();
      expect(all.map(i => i.id)).toEqual(whole.map(i => i.id));
      expect(all).toEqual(whole);
      expect(pages).toBeGreaterThan(1);
    }
  });

  it('start at a prompt when one is near', async () => {
    longTranscript(file(), 80, 4);
    const { h } = make();
    const p = await h.page({ sid: SID }, { limit: 50 });
    expect(p.items[0]!.k).toBe('user');
    expect((await h.page({ sid: SID }, { limit: 50, before: p.earlierCursor! })).items[0]!.k).toBe('user');
  });

  it('are the same on every reload, and another server agrees', async () => {
    longTranscript(file(), 30, 10);
    const a = make().h, b = make().h;
    const p = plain(await a.page({ sid: SID })), q = plain(await a.page({ sid: SID })), r = plain(await b.page({ sid: SID }));
    expect(q).toEqual(p);
    expect(r).toEqual(p);
    expect((await b.page({ sid: SID }, { before: p.earlierCursor! })).items).toEqual((await a.page({ sid: SID }, { before: p.earlierCursor! })).items);
  });

  it('know what came after them: results, notices, retries', async () => {
    const note = (id: string, status: string): Rec => ({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(1_760_000_000_000 + n * 1000).toISOString(), content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>s</summary></task-notification>` });
    const filler = (k: number): Rec[] => Array.from({ length: k }, (_, i) => [me(`f${i}`), says('y'.repeat(300)), end()]).flat();
    const bg = [calls('bg', 'Bash', { command: 'serve', run_in_background: true }), gets('bg', 'Command running in background with ID: bsh1', { stdout: '', stderr: '', backgroundTaskId: 'bsh1' })];
    const bg2 = [calls('bg2', 'Bash', { command: 'serve2', run_in_background: true }), gets('bg2', 'Command running in background with ID: bsh2', { stdout: '', stderr: '', backgroundTaskId: 'bsh2' })];
    const root = me('old way', { parentUuid: 'fork' });
    writeFileSync(file(), jsonl(me('start'), ...bg, ...bg2, end(), root, says('went wrong'), ...filler(4), me('new way', { parentUuid: 'fork' }), ...filler(120), note('bsh1', 'failed'), calls('stop', 'TaskStop', { task_id: 'bsh2' }), gets('stop', 'ok', { task_id: 'bsh2' }), ...filler(60)));
    const { h, live } = make();
    live.set(SID, { status: 'idle' });
    let p = await h.page({ sid: SID }, { limit: 60 });
    let all = plain(p.items);
    while (p.hasEarlier) { p = await h.page({ sid: SID }, { limit: 60, before: p.earlierCursor! }); all = [...plain(p.items), ...all]; }
    expect(texts(all).slice(0, 5)).toEqual(['me start', 'Ran serve error', 'Ran serve2 interrupted', 'turn', 'me new way']);
    expect(texts(all)).not.toContain('say went wrong');
    // A border in the middle of a call: its result is on the other side.
    const f = readFileSync(file(), 'utf8').split('\n'), at = f.findIndex(l => l.includes('"id":"bg"')), offset = f.slice(0, at + 1).join('\n').length + 1;
    expect(texts((await h.page({ sid: SID }, { limit: 10, before: `p0.${offset}` })).items)).toEqual(['me start', 'Ran serve error']);
  });

  it('have the messages that wait, also when more is asked for than is kept', async () => {
    writeFileSync(file(), jsonl(me('go'), ...Array.from({ length: 420 }, (_, i) => says(`s${i}`)), { type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: 'and then' }));
    const { h, live } = make();
    live.set(SID, {});
    for (const limit of [20, 200, 700]) expect((await h.page({ sid: SID }, { limit })).items.at(-1)).toMatchObject({ text: 'and then', queued: true });
    expect((await h.page({ sid: SID }, { limit: 700 })).items).toHaveLength(422);
  });

  it('have the last record of a transcript that ends without a line feed, once', async () => {
    const last = { ...says('the end'), uuid: 'the-end' };
    writeFileSync(file(), jsonl(me('go'), says('on it')) + JSON.stringify(last));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    expect(texts(c.items)).toEqual(['me go', 'say on it', 'say the end']);
    expect(await make().h.item({ sid: SID }, 'the-end')).toMatchObject({ output: 'the end' });
    expect(texts(await h.deps.parseSource({ sid: SID }))).toEqual(texts(c.items));
    appendFileSync(file(), '\n' + jsonl(me('more')));
    await until(() => texts(c.items).join() === 'me go,say on it,say the end,me more');
    expect(texts((await h.page({ sid: SID })).items)).toEqual(texts(c.items));
    writeFileSync(file('bbbbbbbb-0000-4000-8000-000000000002'), jsonl(me('go')) + JSON.stringify(says('quiet')));
    utimesSync(file('bbbbbbbb-0000-4000-8000-000000000002'), new Date(), new Date(Date.now() - 60_000));
    const seen: string[] = [];
    const off = h.deps.onItems({ sid: 'bbbbbbbb-0000-4000-8000-000000000002' }, items => { seen.push(...texts(items)); });
    await until(() => seen.join() === 'me go,say quiet');
    off();
  });

  it('a person who quotes a notice ends nothing', async () => {
    const quote = '<task-notification><task-id>bsh1</task-id><tool-use-id>toolu_bg</tool-use-id><status>failed</status></task-notification> why do I see this?';
    writeFileSync(file(), jsonl(me('start'), calls('toolu_bg', 'Bash', { command: 'serve', run_in_background: true }), gets('toolu_bg', 'Command running in background with ID: bsh1', { stdout: '', stderr: '', backgroundTaskId: 'bsh1' }), says('up'),
      ...Array.from({ length: 300 }, (_, i) => says(`s${i}`)), me(quote), rec('attachment', { attachment: { type: 'queued_command', prompt: quote, commandMode: 'prompt', origin: { kind: 'human' } } }), says('because')));
    const { h, live } = make();
    live.set(SID, { status: 'idle' });
    const c = await Client.open(h, { sid: SID });
    await c.toStart();
    expect(texts(c.items).slice(0, 3)).toEqual(['me start', 'Ran serve running', 'say up']);
    expect(texts(c.items).filter(t => t === `me ${quote}`)).toHaveLength(2);
    expect((await h.item({ sid: SID }, 'toolu_bg'))!.item).toMatchObject({ status: 'running' });
  });

  it('say so when there is nothing, or the place is unknown', async () => {
    const { h } = make();
    expect(await h.page({ sid: 'nope' })).toEqual({ source: { sid: 'nope' }, items: [], hasEarlier: false, rev: 0 });
    expect((await h.page({ sid: SID }, { before: 'p0.99' })).items).toEqual([]);
    writeFileSync(file(), jsonl(me('a'), says('b')));
    await expect(h.page({ sid: SID }, { before: '../../x' })).rejects.toMatchObject({ status: 400, code: 'bad-cursor' });
    expect((await h.page({ sid: SID }, { before: 'p9.5' })).items.length).toBe(2); // there were more files once: the end of what there is
    expect((await h.page({ sid: SID }, { before: 'p0.999999999' })).items.length).toBe(2);
    expect((await h.page({ sid: SID }, { before: 'p0.0' })).items).toEqual([]);
    expect((await h.page({ sid: SID, agentId: 'nobody' })).items).toEqual([]);
  });

  it('a 60 MB transcript with pictures opens fast and small', async () => {
    const f = file(), fd = openSync(f, 'w'), big = 'QUJD'.repeat(90_000);
    for (let i = 0; i < 40; i++) {
      writeSync(fd, jsonl(me(`Q${i}`)));
      for (let k = 0; k < 4; k++) { const id = `t${i}_${k}`; writeSync(fd, jsonl(calls(id, 'Read', { file_path: `/w/${id}.png` }), gets(id, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.slice(0, 96) + big } }], { type: 'image', file: { base64: big, type: 'image/png' } }))); }
      for (let k = 0; k < 20; k++) { const id = `b${i}_${k}`; writeSync(fd, jsonl(calls(id, 'Bash', { command: 'x' }), gets(id, 'word '.repeat(1200), { stdout: 'word '.repeat(1200), stderr: '' }))); }
      writeSync(fd, jsonl(says('done'), end()));
    }
    closeSync(fd);
    expect(statSync(f).size).toBeGreaterThan(60 << 20);
    const { h } = make();
    await h.deps.paths.source({ sid: SID });
    globalThis.gc?.();
    const before = process.memoryUsage();
    let best = Infinity, peak = 0;
    for (let i = 0; i < 4; i++) {
      const one = make().h;
      const t = performance.now();
      const p = await one.page({ sid: SID });
      best = Math.min(best, performance.now() - t);
      const m = process.memoryUsage();
      peak = Math.max(peak, m.heapUsed + m.external - before.heapUsed - before.external);
      expect(p.items.length).toBeGreaterThan(30);
      expect(p.hasEarlier).toBe(true);
      expect(JSON.stringify(p).length).toBeLessThan(1 << 20);
      expect(JSON.stringify(p)).not.toContain('QUJDQUJDQUJD');
      const read = p.items.find(x => x.k === 'tool' && x.tool === 'Read');
      expect(read?.k === 'tool' && read.media[0]).toMatchObject({ w: 16, h: 8, bytes: expect.any(Number) });
    }
    expect(best).toBeLessThan(600); // 50 to 70 ms when the machine is free
    expect(peak).toBeLessThan(120 << 20); // four pages, not collected
  });

  it('a 30 MB line is one item', async () => {
    const f = file();
    writeFileSync(f, jsonl(me('a'), calls('toolu_huge', 'Bash', { command: 'x' })));
    const r = gets('toolu_huge', 'MARK');
    const [head, tail] = JSON.stringify(r).split('MARK') as [string, string];
    appendFileSync(f, head);
    for (let i = 0; i < 30; i++) appendFileSync(f, 'lorem ipsum dolor sit amet, '.repeat(37_450));
    appendFileSync(f, tail + '\n' + jsonl(says('after')));
    const { h } = make();
    const p = await h.page({ sid: SID });
    expect(texts(p.items)).toEqual(['me a', 'Ran x ok', 'say after']);
    const d = await h.item({ sid: SID }, 'toolu_huge');
    expect(d!.output.length).toBeGreaterThan(1_900_000);
    expect(d!.output.length).toBeLessThanOrEqual(2 << 20);
    expect(d!.outputTruncated).toBe(true);
    const c = await Client.open(h, { sid: SID });
    appendFileSync(f, jsonl(says('more')));
    await until(() => texts(c.items).at(-1) === 'say more');
  });
});

/* --------------------------------------------------------------------- live */

describe('live changes', () => {
  it('a client that only got changes holds what a fresh page says', async () => {
    const f = file(), g = path.join(dir, 'source.jsonl');
    longTranscript(g, 24, 9);
    const all = readFileSync(g), start = Math.floor(all.length * 0.3);
    writeFileSync(f, all.subarray(0, start)); // ends in the middle of a line
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    let seed = 3;
    const rand = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let at = start; at < all.length;) { const k = Math.max(1, Math.floor(rand() ** 4 * all.length * 0.1)); appendFileSync(f, all.subarray(at, at + k)); at += k; if (rand() < 0.5) await sleep(rand() * 20); }
    await until(() => c.items.at(-1)?.k === 'turn' && texts(c.items).filter(t => t === 'say Answer 23').length === 1);
    const fresh = plain((await make().h.page({ sid: SID }, { limit: 1000 })).items), from = fresh.findIndex(i => i.id === c.items[0]!.id);
    const whole = plain(await h.deps.parseSource({ sid: SID }));
    expect(c.items).toEqual(whole.slice(whole.findIndex(i => i.id === c.items[0]!.id)));
    if (from >= 0) expect(c.items).toEqual(fresh.slice(from)); else expect(c.items.slice(-fresh.length)).toEqual(fresh);
    expect(c.deltas.every(d => d.source.sid === SID)).toBe(true);
  });

  it('arrives soon after the line is written', async () => {
    writeFileSync(file(), jsonl(me('a')));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    const took: number[] = [];
    for (let i = 0; i < 15; i++) { const t = performance.now(); appendFileSync(file(), jsonl(says(`s${i}`))); await until(() => texts(c.items).at(-1) === `say s${i}`); took.push(performance.now() - t); }
    expect(took.sort((a, b) => a - b)[7]).toBeLessThan(200);
  });

  it('fills a call in place, and only says what changed', async () => {
    writeFileSync(file(), jsonl(me('a'), calls('t', 'Bash', { command: 'make' })));
    const { h, live } = make();
    live.set(SID, {});
    const c = await Client.open(h, { sid: SID });
    expect(texts(c.items)).toEqual(['me a', 'Ran make running']);
    appendFileSync(file(), jsonl(gets('t', 'ok', { stdout: 'ok', stderr: '' })));
    await until(() => texts(c.items)[1] === 'Ran make ok');
    expect(c.deltas).toHaveLength(1);
    expect(c.deltas[0]!.upsert.map(i => i.id)).toEqual(['t']);
  });

  it('running ends with the process, waiting shows while a prompt is open', async () => {
    writeFileSync(file(), jsonl(me('a'), calls('t', 'Bash', { command: 'make' }), rec('user', { message: { content: '<bash-input>top</bash-input>' } })));
    appendFileSync(file(), jsonl(calls('t2', 'Bash', { command: 'ls' })));
    const { h, live } = make();
    live.set(SID, {});
    const c = await Client.open(h, { sid: SID });
    const st = (): string[] => c.items.map(i => (i.k === 'tool' ? i.status : i.k === 'shell' ? String(i.running) : i.k));
    expect(st()).toEqual(['user', 'interrupted', 'true', 'running']);
    live.set(SID, { status: 'waiting', waitingFor: 'permission prompt' });
    expect(st()).toEqual(['user', 'interrupted', 'true', 'waiting']);
    live.set(SID, { status: 'busy' });
    expect(st().at(-1)).toBe('running');
    live.set(SID, undefined);
    expect(st()).toEqual(['user', 'interrupted', 'false', 'interrupted']);
    live.set(SID, { procStart: Date.now() + 1e9 }); // resumed: another process, which is not running that call
    expect(st().at(-1)).toBe('interrupted');
  });

  it('without a session file, a transcript that just grew counts as live', async () => {
    writeFileSync(file(), jsonl(me('a'), calls('t', 'Bash', { command: 'make' })));
    expect(texts((await make().h.page({ sid: SID })).items).at(-1)).toBe('Ran make running');
  });

  it('queued messages appear once', async () => {
    const q = (operation: string, content?: string, more: Rec = {}): Rec => ({ type: 'queue-operation', operation, timestamp: new Date().toISOString(), ...(content ? { content } : {}), ...more });
    writeFileSync(file(), jsonl(me('a'), calls('t', 'Bash', { command: 'make' })));
    const { h, live } = make();
    live.set(SID, {});
    const c = await Client.open(h, { sid: SID });
    const users = (): string[] => c.items.flatMap(i => (i.k === 'user' ? [`${i.text}${i.queued ? '?' : ''}`] : []));
    appendFileSync(file(), jsonl(q('enqueue', 'b'), q('enqueue', 'c')));
    await until(() => users().join() === 'a,b?,c?');
    expect(texts((await h.page({ sid: SID })).items).slice(-2)).toEqual(['me b', 'me c']);
    appendFileSync(file(), jsonl(gets('t', 'ok'), q('remove', 'b', { reason: 'absorbed_mid_turn' }), rec('attachment', { attachment: { type: 'queued_command', prompt: 'b', commandMode: 'prompt', origin: { kind: 'human' } } })));
    await until(() => users().join() === 'a,c?,b');
    appendFileSync(file(), jsonl(says('ok'), end(), q('dequeue'), me('c', { promptSource: 'queued' })));
    await until(() => users().join() === 'a,b,c');
    appendFileSync(file(), jsonl(q('enqueue', 'check the backups'), q('dequeue'), me('check the backups', { isMeta: true, promptSource: 'system', turnOrigin: 'scheduled' }))); // a scheduled task: it is not the person's, and waits no more
    await until(() => users().join() === 'a,b,c');
    await new Promise(f => setTimeout(f, 150)); expect(users().join()).toBe('a,b,c');
    appendFileSync(file(), jsonl(q('enqueue', 'd')));
    await until(() => users().join() === 'a,b,c,d?');
    live.set(SID, undefined);
    expect(users().join()).toBe('a,b,c');
    expect(c.items.map(i => i.id)).toEqual([...new Set(c.items.map(i => i.id))]);
  });

  it('truncation and replacement start over for everyone who looks', async () => {
    const f = file();
    writeFileSync(f, jsonl(me('one'), says('two'), says('three')));
    const { h } = make();
    const a = await Client.open(h, { sid: SID }), b = await Client.open(h, { sid: SID });
    truncateSync(f, 0);
    n = 100;
    appendFileSync(f, jsonl(me('new one')));
    for (const c of [a, b]) await until(() => texts(c.items).join() === 'me new one');
    writeFileSync(`${f}.x`, jsonl(me('other'), says('file')));
    renameSync(`${f}.x`, f);
    for (const c of [a, b]) await until(() => texts(c.items).join() === 'me other,say file');
    appendFileSync(f, jsonl(says('goes on')));
    for (const c of [a, b]) await until(() => texts(c.items).join() === 'me other,say file,say goes on');
    expect(texts((await h.page({ sid: SID })).items)).toEqual(texts(a.items));
    unlinkSync(f);
    for (const c of [a, b]) await until(() => c.items.length === 0);
    writeFileSync(f, jsonl(me('back')));
    for (const c of [a, b]) await until(() => texts(c.items).join() === 'me back');
  });

  const talk = (from: number, to: number): string => { n = from * 2; return jsonl(...Array.from({ length: to - from }, (_, i) => (i + from) % 20 === 0 ? me(`q${i + from}`) : says(`s${i + from}`))); };
  /** The same file again, under its name, with something else in it. */
  const swap = (text: string): void => { writeFileSync(`${file()}.x`, text); renameSync(`${file()}.x`, file()); };
  const settled = async (h: HistoryModule, c: Client): Promise<void> => {
    const want = texts(await h.deps.parseSource({ sid: SID })), last = want.at(-1);
    await until(() => texts(c.items).at(-1) === last);
    await sleep(60);
    await c.toStart();
    expect(texts(c.items)).toEqual(want);
    expect(new Set(c.items.map(i => i.id)).size).toBe(c.items.length);
    appendFileSync(file(), jsonl(says('goes on')));
    await until(() => texts(c.items).at(-1) === 'say goes on');
    expect(texts(c.items)).toEqual([...want, 'say goes on']);
  };

  it('a reset takes nothing away that still exists: what came live', async () => {
    writeFileSync(file(), talk(0, 20));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    for (let at = 20; at < 700; at += 170) { appendFileSync(file(), talk(at, at + 170)); await until(() => c.items.length >= at + 170); }
    swap(talk(0, 702));
    await settled(h, c);
  });

  it('a reset takes nothing away that still exists: what was scrolled back to, all of it or some', async () => {
    for (const pages of [0, 1, 3, 99]) {
      writeFileSync(file(), talk(0, 1300));
      const { h } = make();
      const c = await Client.open(h, { sid: SID });
      for (let i = 0; i < pages && c.hasEarlier; i++) await c.earlier();
      appendFileSync(file(), talk(1300, 1800));
      await until(() => texts(c.items).at(-1) === 'say s1799');
      const had = c.items.length;
      swap(talk(0, 1802));
      await until(() => texts(c.items).at(-1) === 'say s1801');
      expect(c.items.length).toBeGreaterThanOrEqual(had + 2);
      await settled(h, c);
      h.stop();
    }
  });

  it('a reset takes away what is gone, also what only the reader still held', async () => {
    for (const pages of [0, 2]) {
      writeFileSync(file(), talk(0, pages ? 1300 : 20));
      const { h } = make(dir, { listMax: 300 });
      const c = await Client.open(h, { sid: SID });
      for (let i = 0; i < pages; i++) await c.earlier();
      const was = c.items.length;
      for (let at = 1300; at < 2600; at += 260) { const now = c.items.length; appendFileSync(file(), talk(at, at + 260)); await until(() => c.items.length >= now + 260); }
      expect(c.items.length).toBeGreaterThan(was + 1200);
      truncateSync(file(), Buffer.byteLength(talk(0, 10)));
      await until(() => c.items.length <= 10);
      await settled(h, c);
      h.stop();
    }
  });

  it('an earlier page asked for from a place that a reset moved ends where what the reader holds starts', async () => {
    writeFileSync(file(), talk(0, 1300));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    swap(talk(0, 500));
    await until(() => texts(c.items).at(-1) === 'say s499');
    c.waiting = [];
    appendFileSync(file(), talk(500, 1400)); // past that place
    await c.earlier();
    await until(() => c.waiting!.length > 0);
    c.paint();
    await settled(h, c);
  });

  it('a reset to something else shows that and nothing else', async () => {
    writeFileSync(file(), talk(0, 900));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    await c.earlier();
    swap(talk(5000, 5700));
    await settled(h, c);
  });

  it('a longer copy of the session in another folder is the session, for those who look too', async () => {
    writeFileSync(file(SID, '-home-a'), talk(0, 20));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    appendFileSync(file(SID, '-home-a'), talk(20, 700));
    await until(() => c.items.length === 700);
    writeFileSync(file(SID, '-home-a--claude-worktrees-b'), talk(0, 702));
    await until(() => texts(c.items).at(-1) === 'say s701');
    await sleep(100);
    await c.toStart();
    expect(texts(c.items)).toEqual(texts(await h.deps.parseSource({ sid: SID })));
    expect(c.items).toHaveLength(702);
  });

  it('a transcript rewritten in place is noticed, also right after it was opened', async () => {
    for (const pad of [7, 60, 333]) {
      const lines = (k: string, count: number): string => { n = 0; return jsonl(me(k), ...Array.from({ length: count }, (_, i) => says(`${k}${i} ${'x'.repeat(pad)}`))); };
      for (const [k, count] of [['new', 120], ['odd', 40]] as const) { // longer, and just as long
        writeFileSync(file(), lines('old', 40));
        const { h } = make();
        const c = await Client.open(h, { sid: SID });
        writeFileSync(file(), lines(k, count));
        const want = [`me ${k}`, ...Array.from({ length: count }, (_, i) => `say ${k}${i} ${'x'.repeat(pad)}`)];
        await until(() => texts(c.items).at(-1) === want.at(-1));
        await until(() => texts(c.items).join() === want.join(), 2000);
        expect(texts((await h.page({ sid: SID })).items)).toEqual(want);
        h.stop();
      }
    }
  });

  it('what was left running on an earlier page ends there too, for who looks at it', async () => {
    const bg = (k: string): Rec[] => [calls(`bg${k}`, 'Bash', { command: `serve ${k}`, run_in_background: true }), gets(`bg${k}`, `Command running in background with ID: bsh${k}`, { stdout: '', stderr: '', backgroundTaskId: `bsh${k}` })];
    const notice = (k: string, status: string): string => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: `<task-notification><task-id>bsh${k}</task-id><tool-use-id>bg${k}</tool-use-id><status>${status}</status><summary>s</summary></task-notification>` }) + '\n';
    writeFileSync(file(), jsonl(me('go'), ...bg('1'), ...bg('2'), ...bg('3'), ...bg('4'), says('up'), end()) + talk(1000, 1800));
    const { h, live } = make(dir, { lateMs: 120 });
    live.set(SID, { status: 'idle' });
    const c = await Client.open(h, { sid: SID }), other = await Client.open(h, { sid: SID });
    await c.toStart();
    const st = (): string => c.items.slice(1, 5).map(i => (i.k === 'tool' ? i.status : i.k)).join();
    expect(st()).toBe('running,running,running,running');
    const count = c.items.length;
    appendFileSync(file(), notice('1', 'completed') + notice('2', 'failed')); // held back until the page has surely arrived
    await until(() => st() === 'ok,error,running,running');
    n = 9000;
    appendFileSync(file(), jsonl(calls('stop', 'TaskStop', { task_id: 'bsh3' }), gets('stop', 'stopped', { task_id: 'bsh3' })));
    await until(() => st() === 'ok,error,interrupted,running');
    live.set(SID, undefined);
    await until(() => st() === 'ok,error,interrupted,interrupted');
    expect(c.items).toHaveLength(count + 1); // TaskStop itself
    expect(c.items.slice(0, 7).map(i => i.k)).toEqual(['user', 'tool', 'tool', 'tool', 'tool', 'say', 'turn']);
    expect(other.items.some(i => i.id.startsWith('bg'))).toBe(false); // nothing arrives for a page nobody asked for
  });

  it('commands an agent left behind end as the main thread says', async () => {
    const sub = path.join(dir, 'projects', '-w', SID, 'subagents');
    mkdirSync(sub, { recursive: true });
    const bg = (k: string): Rec[] => [calls(`toolu_bg${k}`, 'Bash', { command: `make ${k}`, run_in_background: true }), gets(`toolu_bg${k}`, `Command running in background with ID: bshell${k}`)].map(r => ({ ...r, isSidechain: true }));
    const notice = (k: string, status: string): Rec => ({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: `<task-notification><task-id>bshell${k}</task-id><tool-use-id>toolu_bg${k}</tool-use-id><status>${status}</status><summary>s</summary></task-notification>` });
    writeFileSync(file(), jsonl(me('a'), notice('1', 'completed')));
    writeFileSync(path.join(sub, 'agent-a1.jsonl'), jsonl({ ...me('task'), isSidechain: true, origin: undefined }, ...bg('1'), ...bg('2'), { ...plain(says('done')), isSidechain: true, message: { ...says('done').message, stop_reason: 'end_turn' } }));
    const src = { sid: SID, agentId: 'a1' };
    const { h, live } = make();
    live.set(SID, {});
    expect(texts((await h.page(src)).items).slice(1, 3)).toEqual(['Ran make 1 ok', 'Ran make 2 interrupted']); // a command ends with its agent unless a notice says otherwise
    expect(texts(await h.deps.parseSource(src)).slice(1, 3)).toEqual(['Ran make 1 ok', 'Ran make 2 interrupted']);
    expect((await make().h.item(src, 'toolu_bg1'))!.item).toMatchObject({ status: 'ok' });
    const c = await Client.open(h, src);
    expect(texts(c.items).slice(1, 3)).toEqual(['Ran make 1 ok', 'Ran make 2 interrupted']);
    appendFileSync(file(), jsonl(says('meanwhile'), notice('2', 'failed')));
    await until(() => texts(c.items)[2] === 'Ran make 2 error');
    expect(texts((await h.page(src)).items).slice(1, 3)).toEqual(['Ran make 1 ok', 'Ran make 2 error']);
  });

  it('a transcript that does not exist yet', async () => {
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    expect(c.items).toEqual([]);
    writeFileSync(file(), jsonl(me('hello')));
    await until(() => texts(c.items).join() === 'me hello');
    appendFileSync(file(), jsonl(says('hi')));
    await until(() => texts(c.items).join() === 'me hello,say hi');
  });

  it('a session whose folder moved is one session, also while it moves', async () => {
    writeFileSync(file(SID, '-home-a'), jsonl(me('first'), says('from a')));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    writeFileSync(file(SID, '-home-a--claude-worktrees-b'), jsonl(me('second'), says('from b')));
    await until(() => c.items.length === 4);
    appendFileSync(file(SID, '-home-a--claude-worktrees-b'), jsonl(says('more b')));
    await until(() => c.items.length === 5);
    const want = ['me first', 'say from a', 'me second', 'say from b', 'say more b'];
    expect(texts(c.items)).toEqual(want);
    expect(texts((await make().h.page({ sid: SID })).items)).toEqual(want);
    const p = await make().h.page({ sid: SID }, { limit: 10 });
    expect(p.hasEarlier).toBe(false);
  });

  it('both files of a resumed workflow agent are one thread', async () => {
    const { h } = make(FIX);
    const p = await h.page({ sid: BIG, agentId: 'a0000000000d0e004' });
    expect(texts(p.items).slice(-2)).toEqual(['Ran ls out ok', 'say Still fine.']);
    expect(p.items.length).toBeGreaterThan(4);
    expect(new Set(p.items.map(i => i.id)).size).toBe(p.items.length);
  });

  it('a long stay does not grow without end, and late results still find their call', async () => {
    const f = file();
    writeFileSync(f, jsonl(me('go'), calls('bg', 'Bash', { command: 'serve', run_in_background: true }), gets('bg', 'Command running in background with ID: bsh1', { stdout: '', stderr: '', backgroundTaskId: 'bsh1' })));
    const { h, live } = make(dir, { listMax: 100 });
    live.set(SID, {});
    const c = await Client.open(h, { sid: SID });
    for (let i = 0; i < 8; i++) appendFileSync(f, jsonl(...Array.from({ length: 50 }, (_, k) => says(`${i}.${k}`))));
    await until(() => texts(c.items).at(-1) === 'say 7.49');
    expect(c.items).toHaveLength(402);
    appendFileSync(f, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: '<task-notification><task-id>bsh1</task-id><status>completed</status></task-notification>' }) + '\n');
    await until(() => c.items.some(i => i.id === 'bg' && i.k === 'tool' && i.status === 'ok'));
    expect(c.items[1]!.id).toBe('bg');
    const late = await Client.open(h, { sid: SID });
    expect(late.items.length).toBeLessThan(150);
    let p = await h.page({ sid: SID }, { limit: 1000 });
    expect(p.items).toHaveLength(402);
    p = await h.page({ sid: SID });
    const e = await h.page({ sid: SID }, { before: p.earlierCursor!, limit: 1000 });
    expect([...plain(e.items), ...plain(p.items)].map(i => i.id)).toEqual(c.items.map(i => i.id));
  });

  it('an agent: its own feed says whether it still runs, and which agent a call started', async () => {
    const sub = path.join(dir, 'projects', '-w', SID, 'subagents');
    mkdirSync(sub, { recursive: true });
    writeFileSync(file(), jsonl(me('a'), calls('toolu_a', 'Agent', { description: 'Look', prompt: 'p' })));
    writeFileSync(path.join(sub, 'agent-a1.jsonl'), jsonl({ ...me('task'), isSidechain: true, origin: undefined }, { ...calls('t', 'Bash', { command: 'x' }), isSidechain: true }));
    let tell = (_s: 'running' | 'done'): void => {};
    const agents: AgentsModule = {
      feed: noAgents.feed,
      subscribe(sid, cb) {
        tell = s => cb({ sid, rev: 1, workflows: [], agents: [{ id: 'a1', sid, kind: 'subagent', label: 'Look', itemId: 'toolu_a', depth: 1, status: s, toolCalls: 1, line: '', made: { images: 0, files: 0 } }] });
        tell('running');
        return () => {};
      },
    };
    const { h, live } = make(dir, { makeAgents: () => agents });
    live.set(SID, {});
    const main = await Client.open(h, { sid: SID });
    expect(main.items.find(i => i.id === 'toolu_a')).toMatchObject({ status: 'running', agentId: 'a1' });
    const agent = await Client.open(h, { sid: SID, agentId: 'a1' });
    expect(texts(agent.items)).toEqual(['me task', 'Ran x running']);
    tell('done');
    expect(texts(agent.items)).toEqual(['me task', 'Ran x interrupted']);
  });

  it('sizes of images on disk come with the page, or right after it', async () => {
    writeFileSync(file(), jsonl(me('a'), calls('s', 'SendUserFile', { files: ['/w/a.png'] }), gets('s', 'sent', { attachments: [{ path: '/w/a.png', isImage: true }] })));
    const { h } = make();
    expect((await h.page({ sid: SID })).items[1]).toMatchObject({ media: [{ origin: 'file', w: 5, h: 6 }] });
    const c = await Client.open(h, { sid: SID });
    appendFileSync(file(), jsonl(calls('s2', 'SendUserFile', { files: ['/w/b.png'] }), gets('s2', 'sent', { attachments: [{ path: '/w/b.png', isImage: true }] })));
    await until(() => { const i = c.items.find(x => x.id === 's2'); return i?.k === 'tool' && i.media[0]?.w === 5; });
  });

  it('a prompt that goes far back takes everything in between with it', async () => {
    const f = file(), long = (k: string, count = 150): Rec[] => Array.from({ length: count }, (_, i) => says(`${k}${i} ${'word '.repeat(700)}`));
    writeFileSync(f, jsonl(me('kept'), end(), me('first try', { parentUuid: 'root' }), ...long('a', 400), end(), me('and more'), ...long('b'), end(), me('second try', { parentUuid: 'root' }), says('better'), end()));
    const { h } = make();
    const c = await Client.open(h, { sid: SID });
    expect(c.items.length).toBeGreaterThan(150);
    await until(() => c.items.length === 3, 15_000);
    expect(texts(c.items)).toEqual(['me second try', 'say better', 'turn']);
    const first = await h.page({ sid: SID });
    const rest = first.hasEarlier ? await h.page({ sid: SID }, { before: first.earlierCursor! }) : undefined;
    expect(texts([...(rest?.items ?? []), ...first.items])).toEqual(['me kept', 'turn', 'me second try', 'say better', 'turn']);
  }, 30_000);

  it('a message that has waited since before the page is on it', async () => {
    writeFileSync(file(), jsonl(me('go'), says('on it'), { type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: 'when you are done' }, ...Array.from({ length: 320 }, (_, i) => says(`s${i}`))));
    const { h, live } = make();
    live.set(SID, {});
    const c = await Client.open(h, { sid: SID });
    expect(c.items.length).toBeLessThan(320);
    expect(c.items.at(-1)).toMatchObject({ text: 'when you are done', queued: true });
    const p = await h.page({ sid: SID });
    expect(p.hasEarlier).toBe(true);
    expect(texts((await h.page({ sid: SID }, { before: p.earlierCursor!, limit: 1000 })).items).slice(0, 3)).toEqual(['me go', 'say on it', 'say s0']);
    appendFileSync(file(), jsonl(end(), { type: 'queue-operation', operation: 'dequeue', timestamp: new Date().toISOString() }, me('when you are done', { promptSource: 'queued' })));
    await until(() => texts(c.items).filter(t => t === 'me when you are done').length === 1 && c.items.at(-1)!.k === 'user' && !(c.items.at(-1) as { queued?: boolean }).queued);
  });

  it('many sources opened at once are all answered, and all live', async () => {
    const sids = Array.from({ length: 30 }, (_, i) => `bbbbbbbb-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`);
    for (const s of sids) writeFileSync(file(s), jsonl(me(s)));
    const { h } = make(dir, { idleMs: 1 });
    const pages = sids.map(s => h.page({ sid: s }));
    const clients = await Promise.all(sids.map(s => Client.open(h, { sid: s })));
    expect((await Promise.all(pages)).every((p, i) => texts(p.items).join() === `me ${sids[i]}`)).toBe(true);
    for (const s of sids) appendFileSync(file(s), jsonl(says('x')));
    await until(() => clients.every(c => c.items.length === 2));
    for (const c of clients) c.unsub();
  });

  it('ids that are not plain go nowhere', async () => {
    const { h } = make(FIX);
    for (const bad of ['../x', 'a/b', '', '.', 'a\0b', 'x'.repeat(200)]) {
      expect((await h.page({ sid: bad })).items).toEqual([]);
      expect((await h.page({ sid: BIG, agentId: bad })).items).toEqual([]);
      expect(await h.item({ sid: bad }, 'toolu_fx_big')).toBeNull();
    }
  });

  it('shares one reading between those who look, and lets go of it', async () => {
    writeFileSync(file(), jsonl(me('a')));
    const { h } = make(dir, { idleMs: 30 });
    const a = await Client.open(h, { sid: SID }), b = await Client.open(h, { sid: SID });
    appendFileSync(file(), jsonl(says('b')));
    await until(() => a.items.length === 2 && b.items.length === 2);
    a.unsub(); a.unsub();
    appendFileSync(file(), jsonl(says('c')));
    await until(() => b.items.length === 3);
    expect(a.items).toHaveLength(2);
    b.unsub();
    await sleep(120);
    appendFileSync(file(), jsonl(says('d')));
    await sleep(150);
    expect(b.items).toHaveLength(3);
    const again = await Client.open(h, { sid: SID });
    expect(texts(again.items)).toEqual(['me a', 'say b', 'say c', 'say d']);
    h.stop();
    await expect(h.subscribe({ sid: SID }, () => {})).rejects.toMatchObject({ status: 503 });
  });
});

/* --------------------------------------------------------------------- items */

const talkAfter = (): string => jsonl(...Array.from({ length: 40 }, (_, i) => says(`later ${i}`)));

describe('one item in full', () => {
  let h: HistoryModule;
  const get = async (id: string, agentId?: string) => (await h.item({ sid: BIG, ...(agentId ? { agentId } : {}) }, id))!;
  beforeEach(() => { h = make(FIX).h; });

  it('a call: the whole input, and stdout with stderr', async () => {
    const d = await get('toolu_fx_bash_edit');
    expect(d.input).toEqual({ command: expect.stringContaining('export const OFFSET = 3;'), description: 'Add the offset and run the tests' });
    expect(d).toMatchObject({ output: '# pass 14\n# fail 0', outputTruncated: false, item: { k: 'tool', status: 'ok', diff: { add: 2 } } });
    expect((await get('toolu_fx_test_fail')).output).toContain('ReferenceError: OFFSET is not defined');
    expect((await get('toolu_fx_running'))).toMatchObject({ input: { command: 'npm run build:print' }, output: '', item: { status: 'interrupted' } });
  });
  it('output that was kept beside the transcript', async () => {
    const d = await get('toolu_fx_big'), kept = readFileSync(path.join(FIX, 'projects', '-home-ada-tidepool', BIG, 'tool-results', 'bq1big000.txt'), 'utf8');
    expect(d).toMatchObject({ output: kept, outputTruncated: false });
    const gone = await get('toolu_fx_big_gone');
    expect(gone.output).toContain('station 000 ok');
    expect(gone.outputTruncated).toBe(true);
    expect(gone.output).not.toContain('persisted-output');
  });
  it('an image result has no data in it', async () => {
    const d = await get('toolu_fx_read_img');
    expect(JSON.stringify(d)).not.toContain('iVBORw0KGgo');
    expect(d.item).toMatchObject({ media: [{ origin: 'block', w: 16 }] });
  });
  it('messages, pasted text, shell, questions, events', async () => {
    const items = (await h.page({ sid: BIG }, { limit: 1000 })).items;
    const find = (f: (i: Item) => boolean): string => items.find(f)!.id;
    expect(await get(find(i => i.k === 'user' && i.text.startsWith('Use these')))).toMatchObject({ input: { pasted: [{ id: '25cb', text: 'station,high\npier,3.1\nbuoy,2.8' }] } });
    expect(await get(find(i => i.k === 'user' && i.text === 'Use this shade'))).toMatchObject({ input: { text: 'Use this shade' }, item: { media: [{ how: 'pasted' }] } });
    expect(await get(find(i => i.k === 'shell'))).toMatchObject({ input: { command: 'ls out && ls nope' }, output: 'spinner.gif\ntide-chart.png\nwave.png\nls: nope: No such file or directory' });
    expect(await get('toolu_fx_ask2')).toMatchObject({ item: { k: 'question', answers: { 'Which extras do you want?': 'Moon phase, Wind' } } });
    expect((await get(find(i => i.k === 'say'))).output).toBe('I’ll read the chart code and find every caller.');
    const compact = await get(find(i => i.k === 'event' && i.event === 'compact'));
    expect(compact.output.length).toBeGreaterThan(20);
    expect(compact.output).not.toBe((compact.item as { text: string }).text);
    expect((await get(find(i => i.k === 'event' && i.text === 'Draw the pier icon reported back'))).output).toBe('The pier icon is at out/pier.png. It is 10 x 10 px.');
    expect((await get(find(i => i.k === 'event' && i.event === 'command'))).output).toBe('Set model to Madeup for this session');
    expect((await get(find(i => i.k === 'event' && i.event === 'model')))).toMatchObject({ item: { event: 'model' } });
  });
  it('says what the page says, whether it is open or not', async () => {
    const told = (i: Item): unknown => ({ ...plain(i), ...(i.k === 'tool' ? { outputHead: '', inputHead: '', arg: '', outputLines: 0, truncated: 0, diff: 0 } : {}) });
    for (const agentId of [undefined, 'a000000000000fa02']) {
      const src = { sid: BIG, ...(agentId ? { agentId } : {}) }, page = (await h.page(src, { limit: 1000 })).items, closed = make(FIX).h;
      expect(page.length).toBeGreaterThan(5);
      for (const it of page.filter(i => i.k !== 'todo' && !/^(?:mode|model|next|q|at):/.test(i.id))) {
        expect(told((await h.item(src, it.id))!.item)).toEqual(told(it));
        expect(told((await closed.item(src, it.id))!.item)).toEqual(told(it));
      }
    }
  });
  it('knows what came shortly before and after, also in a transcript nobody has open', async () => {
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
    const no = rec('user', { uuid: 'said-no', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
    const pasted = me([{ type: 'text', text: 'like [Image #1]' }, img], { imagePasteIds: [1], uuid: 'pasted-1' });
    const taken = rec('attachment', { uuid: 'queued-1', attachment: { type: 'queued_command', prompt: 'and this', commandMode: 'prompt', origin: { kind: 'human' } } });
    const enq = { type: 'queue-operation', operation: 'enqueue', timestamp: new Date(1_760_000_300_000).toISOString(), content: 'and this' }, deq = { ...enq, operation: 'remove', reason: 'absorbed_mid_turn', timestamp: new Date(1_760_000_500_000).toISOString() };
    mkdirSync(path.join(dir, 'tasks', SID), { recursive: true });
    writeFileSync(path.join(dir, 'tasks', SID, '7.json'), JSON.stringify({ id: '7', subject: 'Draw it', status: 'completed' }));
    writeFileSync(file(), jsonl(me('go'), calls('toolu_w', 'Write', { file_path: '/w/a', content: 'x' }), gets('toolu_w', "The user doesn't want to proceed with this tool use.", 'User rejected tool use', { is_error: true }), no,
      pasted, rec('attachment', { attachment: { type: 'total_tokens_reminder' } }), rec('user', { isMeta: true, message: { role: 'user', content: [{ type: 'text', text: '[Image: source: /w/shade.png]' }] } }), calls('toolu_t', 'TaskUpdate', { taskId: '7', status: 'completed' }), gets('toolu_t', 'ok', { success: true, taskId: '7', statusChange: { from: 'pending', to: 'completed' } }),
      calls('toolu_a', 'Agent', { description: 'Look around', prompt: 'p' }), gets('toolu_a', 'Async agent launched', { isAsync: true, status: 'async_launched', agentId: 'ag1' }), enq, deq, taken,
      rec('user', { isMeta: true, uuid: 'report-1', message: { role: 'user', content: 'x' }, origin: { kind: 'peer', from: 'ag1', senderTaskId: 'ag1', body: 'All good', handback: true } }), says('ok')) + talkAfter());
    const page = (await make().h.page({ sid: SID }, { limit: 1000 })).items, mine = make().h;
    const both = async (id: string): Promise<Item> => { const want = page.find(i => i.id === id)!, got = (await mine.item({ sid: SID }, id))!.item; expect(got.ts).toBe(want.ts); return got; };
    expect(await both(String(no.uuid))).toMatchObject({ text: 'You said no' });
    expect(await both('toolu_t')).toMatchObject({ title: 'Finished: Draw it' });
    expect(await both(String(pasted.uuid))).toMatchObject({ media: [{ path: '/w/shade.png' }] });
    expect((await both(String(taken.uuid))).ts).toBe(1_760_000_500_000);
    expect(await both('report-1')).toMatchObject({ text: 'Look around reported back' });
  });
  it('what only a reader of it all knows, it knows while there is one', async () => {
    const report = rec('user', { isMeta: true, uuid: 'report-1', message: { role: 'user', content: 'x' }, origin: { kind: 'peer', from: 'ag1', senderTaskId: 'ag1', body: 'All good', handback: true } });
    writeFileSync(file(), jsonl(me('go'), calls('toolu_a', 'Agent', { description: 'Look around', prompt: 'p' }), gets('toolu_a', 'Async agent launched', { isAsync: true, status: 'async_launched', agentId: 'ag1' }), ...Array.from({ length: 30 }, () => says('word '.repeat(2000))), report));
    const mine = make().h;
    expect((await mine.item({ sid: SID }, 'report-1'))!.item).toMatchObject({ text: 'An agent reported back' });
    const c = await Client.open(mine, { sid: SID });
    expect(await mine.item({ sid: SID }, 'report-1')).toMatchObject({ item: { text: 'Look around reported back' }, output: 'All good' });
    expect(texts(c.items).at(-1)).toBe('Look around reported back');
  });
  it('the words given to a slash command, and text that looks like data', async () => {
    const args = Array.from({ length: 30 }, (_, i) => `line ${i} ${'word '.repeat(12)}`).join('\n').trim(), slash = (a: string, uuid: string): Rec => rec('user', { uuid, message: { role: 'user', content: `<command-message>card</command-message>\n<command-name>/card</command-name>\n<command-args>${a}</command-args>` } });
    const long = slash(args, 'long-command'), short = slash('draw a star', 'short-command'), dump = `${'='.repeat(1100)}\n${Array.from({ length: 4000 }, (_, i) => `row ${i}`).join('\n')}`;
    writeFileSync(file(), jsonl(long, rec('user', { parentUuid: 'long-command', message: { role: 'user', content: '<local-command-stdout>noted</local-command-stdout>' } }), says('ok'), short, says('ok'), calls('toolu_d', 'Bash', { command: 'dump' }), gets('toolu_d', dump, { stdout: dump, stderr: '' })));
    const mine = make().h, page = (await mine.page({ sid: SID })).items;
    expect(texts(page).slice(0, 2)).toEqual([`me /card ${args}`, '/card\nnoted']);
    expect(await mine.item({ sid: SID }, page[0]!.id)).toMatchObject({ input: { text: `/card ${args}` } });
    expect(await mine.item({ sid: SID }, page[1]!.id)).toMatchObject({ input: { command: '/card', args }, output: 'noted' });
    expect(await mine.item({ sid: SID }, String(short.uuid))).toMatchObject({ item: { text: '/card draw a star' }, input: { command: '/card', args: 'draw a star' } });
    expect(page.find(i => i.id === 'toolu_d')).toMatchObject({ outputLines: 4001 });
    expect(await mine.item({ sid: SID }, 'toolu_d')).toMatchObject({ output: dump, outputTruncated: false });
  });
  it('what ended later ended here too', async () => {
    expect((await get('toolu_fx_bgbash')).item).toMatchObject({ status: 'ok', durMs: 45000 });
    expect((await get('toolu_fx_agent_bg')).item).toMatchObject({ status: 'ok' });
  });
  it('in agents, and not at all', async () => {
    expect((await get('toolu_fx_bg_edit', 'a000000000000fa02')).item).toMatchObject({ title: 'Edited pier.svg' });
    expect(await h.item({ sid: BIG }, 'toolu_fx_bg_edit')).toBeNull();
    expect(await h.item({ sid: BIG }, 'nothing-like-it')).toBeNull();
    expect(await h.item({ sid: BIG }, 'x'.repeat(5000))).toBeNull();
    expect(await h.item({ sid: 'nope' }, 'toolu_fx_big')).toBeNull();
  });
  it('a background command that still runs shows its output so far', async () => {
    const uid = process.getuid?.() ?? 0, tasks = path.join(`/tmp/claude-${uid}`, '-history-test', SID, 'tasks');
    mkdirSync(tasks, { recursive: true });
    try {
      writeFileSync(path.join(tasks, 'bhtest1.output'), 'listening on 3000\n');
      writeFileSync(file(), jsonl(me('go'), calls('toolu_bg', 'Bash', { command: 'serve', run_in_background: true }), gets('toolu_bg', 'Command running in background with ID: bhtest1', { stdout: '', stderr: '', backgroundTaskId: 'bhtest1' })));
      const { h: mine, live } = make();
      live.set(SID, {});
      expect(await mine.item({ sid: SID }, 'toolu_bg')).toMatchObject({ output: 'listening on 3000\n', item: { status: 'running' } });
    } finally { rmSync(path.join(`/tmp/claude-${uid}`, '-history-test'), { recursive: true, force: true }); }
  });
  it('large output is cut at 2 MB, large diffs are whole', async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n');
    writeFileSync(file(), jsonl(me('go'), calls('toolu_w', 'Write', { file_path: '/w/a.txt', content: lines }), gets('toolu_w', 'File created successfully at: /w/a.txt', { type: 'create', filePath: '/w/a.txt', content: lines, structuredPatch: [] }),
      calls('toolu_o', 'Bash', { command: 'yes' }), gets('toolu_o', 'x', { stdout: 'ñandú '.repeat(600_000), stderr: '' })));
    const { h: mine } = make();
    const w = await mine.item({ sid: SID }, 'toolu_w');
    expect(w!.item.k === 'tool' && w!.item.diff!.hunks[0]!.lines.length).toBe(3000);
    const o = await mine.item({ sid: SID }, 'toolu_o');
    expect(Buffer.byteLength(o!.output)).toBeLessThanOrEqual((2 << 20) + 3);
    expect(Buffer.byteLength(o!.output)).toBeGreaterThan((2 << 20) - 64);
    expect(o!.outputTruncated).toBe(true);
  });
  it('lines are found wherever they lie', async () => {
    const f = path.join(dir, 'x.jsonl');
    const pad = (k: number): string => 'p'.repeat(k);
    const lines = ['{"a":"NEEDLE-1"}', pad(524_280) + 'NEEDLE-2', pad(3), 'NEEDLE-1 NEEDLE-1', pad(1_200_000), `${pad(700_000)}NEEDLE-1${pad(900_000)}`, 'NEEDLE-1'];
    writeFileSync(f, lines.join('\n'));
    const start = (i: number): number => lines.slice(0, i).reduce((s, l) => s + l.length + 1, 0);
    expect(await findLines(f, 'NEEDLE-1', 40)).toEqual([0, 3, 5, 6].map(start));
    expect(await findLines(f, 'NEEDLE-2', 40)).toEqual([start(1)]);
    expect(await findLines(f, 'NEEDLE-1', 2)).toEqual([0, start(3)]);
    expect(await findLines(f, 'absent', 2)).toEqual([]);
    expect(await findLines(path.join(dir, 'none'), 'x', 2)).toEqual([]);
  });
});

/* ---------------------------------------------------------------- for feeds */

describe('for feeds', () => {
  it('items come in batches, then live, with what they add up to', async () => {
    const f = file();
    longTranscript(f, 20, 10);
    const { h, live } = make();
    live.set(SID, {});
    const got = new Map<string, Item>();
    let caught = 0, resets = 0, calls_ = 0, last: unknown, withExtra = 0;
    const off = h.deps.onItems({ sid: SID }, (items, info, o) => {
      if (o.reset) { resets++; got.clear(); }
      for (const i of items) { got.set(i.id, plain(i)); if (extraOf(i)?.output) withExtra++; }
      calls_ = info.toolCalls; last = info.lastText;
      if (o.caughtUp) caught++;
    });
    await until(() => caught > 0);
    const whole = plain(await h.deps.parseSource({ sid: SID }));
    expect([...got.keys()]).toEqual(whole.map(i => i.id));
    expect([...got.values()]).toEqual(whole);
    expect({ calls_, last }).toEqual({ calls_: 200, last: 'Answer 19' });
    expect(withExtra).toBeGreaterThan(100);
    appendFileSync(f, jsonl(me('x'), calls('toolu_new', 'Bash', { command: 'sleep 1' })));
    await until(() => (got.get('toolu_new') as { status?: string } | undefined)?.status === 'running');
    live.set(SID, undefined);
    await until(() => (got.get('toolu_new') as { status?: string }).status === 'interrupted');
    appendFileSync(f, jsonl(gets('toolu_new', 'late', { stdout: 'late', stderr: '' })));
    await until(() => (got.get('toolu_new') as { status?: string }).status === 'ok');
    writeFileSync(`${f}.n`, jsonl(me('fresh')));
    renameSync(`${f}.n`, f);
    await until(() => resets === 1 && got.size === 1);
    off();
    appendFileSync(f, jsonl(says('unheard')));
    await sleep(150);
    expect(got.size).toBe(1);
  });

  it('sources without files answer at once, and later when they have some', async () => {
    const { h } = make();
    const seen: string[] = [];
    let caught = false;
    const off = h.deps.onItems({ sid: SID, agentId: 'a1' }, (items, _i, o) => { caught = o.caughtUp; for (const i of items) seen.push(i.k === 'user' ? i.text : i.k); });
    await until(() => caught);
    expect(seen).toEqual([]);
    const sub = path.join(dir, 'projects', '-w', SID, 'subagents');
    mkdirSync(path.join(sub, 'workflows', 'wf_1-1'), { recursive: true });
    writeFileSync(path.join(sub, 'workflows', 'wf_1-1', 'agent-a1.jsonl'), jsonl({ ...me('task'), isSidechain: true }));
    await until(() => seen.join() === 'task');
    writeFileSync(path.join(sub, 'agent-a1.jsonl'), jsonl({ ...me('resumed'), isSidechain: true }));
    await until(() => seen.join() === 'task,resumed');
    off();
  });

  it('a hundred agents at once, for little', async () => {
    const run = path.join(dir, 'projects', '-w', SID, 'subagents', 'workflows', 'wf_1-1');
    mkdirSync(run, { recursive: true });
    for (let a = 0; a < 100; a++) longTranscript(path.join(run, `agent-a${a}.jsonl`), 1, 40, 600);
    const { h } = make();
    const ready = new Set<string>();
    let items = 0;
    const offs = Array.from({ length: 100 }, (_, a) => h.deps.onItems({ sid: SID, agentId: `a${a}` }, (batch, _i, o) => { items += batch.length; if (o.caughtUp) ready.add(`a${a}`); }));
    await until(() => ready.size === 100, 20_000);
    expect(items).toBe(100 * 44);
    await sleep(300);
    const c0 = process.cpuUsage(), t0 = performance.now();
    await sleep(2500);
    const u = process.cpuUsage(c0);
    expect((u.user + u.system) / 1000 / (performance.now() - t0)).toBeLessThan(0.08);
    const before = items;
    appendFileSync(path.join(run, 'agent-a57.jsonl'), jsonl(says('x')));
    await until(() => items === before + 1);
    for (const o of offs) o();
  });
});

/* ------------------------------------------------------------- put together */

describe('with the real parts', () => {
  it('agents, what was made, activity, and the picture behind a ref', async () => {
    const claudeDir = path.join(dir, 'claude');
    cpSync(FIX, claudeDir, { recursive: true });
    const real: MediaModule = createMedia({ dataDir: path.join(dir, 'data') }, log);
    stops.push(real);
    const live = new FakeLive();
    live.set(BIG, { status: 'busy', jobId: '5e11ab1e' });
    const h = createHistory(config(claudeDir), log, real, { liveness: live });
    stops.unshift(h);
    const feed = await h.agents(BIG);
    expect(feed.agents.length).toBeGreaterThanOrEqual(9);
    expect(feed.workflows.map(w => w.id).sort()).toEqual(['wf_11fe0000-002', 'wf_d0e10000-001', 'wf_dead0000-003']);
    const page = await h.page({ sid: BIG }, { limit: 1000 });
    const ids = new Set(page.items.map(i => i.id));
    expect(feed.agents.filter(a => a.itemId && a.depth === 1).every(a => ids.has(a.itemId!) || a.kind === 'workflow')).toBe(true);
    const made = await h.made(BIG);
    expect(made.files.map(f => f.display)).toContain('src/chart.js');
    expect(Array.isArray(await h.activity(BIG))).toBe(true);

    const read = page.items.find(i => i.id === 'toolu_fx_read_img')!, shade = page.items.find(i => i.k === 'user' && i.text === 'Use this shade')!;
    for (const it of [read, shade]) {
      const ref = (it.k === 'tool' || it.k === 'user') && it.media[0];
      if (!ref) throw new Error('no picture');
      const original = await real.original(ref.id);
      expect(original?.mime).toBe('image/png');
      expect(original!.data.length).toBe(ref.bytes);
    }
    const off = h.subscribeAgents(BIG, () => {}), off2 = h.subscribeMade(BIG, () => {});
    off(); off2();
  });
});
