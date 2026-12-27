// What sessions have cost in tokens, from `message.usage` in their transcripts. A message is written as several records that repeat the same
// usage, so each message id counts once, with the largest numbers seen. Files only grow: only what is new is read, and what was counted is
// kept on disk, because all transcripts together are hundreds of megabytes.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ModelRef, Ms, SessionSummary, SessionTokens, TokenList, TokenSum } from '../../shared/types.ts';
import { LONG_PROMPT, priceOf, type Spent } from './prices.ts';
import { HttpError, type Config, type Log, type Router } from '../services.ts';

const CHUNK = 1 << 20, KEEP_IDS = 64, MAX_LINE = 8 << 20, VERSION = 2, IDLE_MS = 15_000;
const SID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NEEDLE = Buffer.from('"usage":{');

type Nums = [input: number, output: number, cacheRead: number, cacheWrite: number, messages: number, hour: number /* of cacheWrite, kept for an hour: it costs more */];
interface FileCount { size: number; mtimeMs: number; end: number; days: Record<string, Record<string, Nums>> /* day -> kind -> sums */; tail: [id: string, day: string, kind: string, n: Nums][] }
const zero = (): Nums => [0, 0, 0, 0, 0, 0];
const add = (to: Nums, n: Nums, sign = 1): Nums => { for (let i = 0; i < 6; i++) to[i] = to[i]! + sign * n[i]!; return to; };
/** Messages that are priced alike: "model", and then what makes them dearer. The price itself is not kept, so that a new one needs no new count. */
const kindOf = (model: string, n: Nums, fast: boolean): string => `${model}${n[0] + n[2] + n[3] > LONG_PROMPT ? ' long' : ''}${fast ? ' fast' : ''}`;
const modelOf = (kind: string): string => kind.split(' ', 1)[0]!;
interface Sum { n: Nums; usd: number; priced: number /* messages */; free: number /* of a model of this machine: nothing to pay, and no price that is missing */ }
const none = (): Sum => ({ n: zero(), usd: 0, priced: 0, free: 0 });
type Price = (id: string, t: Spent) => number | undefined;
function plus(to: Sum, kind: string, n: Nums, own: boolean, other?: Price): void {
  add(to.n, n);
  if (own) { to.free += n[4]; return; }
  const spent: Spent = { input: n[0], output: n[1], cacheRead: n[2], cacheWrite: n[3], hour: n[5] }, usd = other?.(modelOf(kind), spent) ?? priceOf(modelOf(kind), spent, { long: kind.includes(' long'), fast: kind.includes(' fast') });
  if (usd !== undefined) { to.usd += usd; to.priced += n[4]; }
}
const sum = ({ n, usd, priced, free }: Sum): TokenSum => ({ input: n[0], output: n[1], cacheRead: n[2], cacheWrite: n[3], messages: n[4], ...(priced && { usd: Math.round(usd * 1e4) / 1e4 }), ...(priced + free < n[4] && { unpriced: n[4] - priced - free }) });
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
export const dayOf = (t: Ms): string => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function take(f: FileCount, line: Buffer): void {
  if (line.length > MAX_LINE || !line.includes(NEEDLE)) return;
  let r: { type?: unknown; timestamp?: unknown; message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> } };
  try { r = JSON.parse(line.toString('utf8')) as typeof r; } catch { return; }
  const m = r.message, u = m?.usage;
  if (r.type !== 'assistant' || !u || typeof u !== 'object' || typeof m.id !== 'string' || typeof m.model !== 'string' || m.model === '<synthetic>') return;
  const n: Nums = [count(u.input_tokens), count(u.output_tokens), count(u.cache_read_input_tokens), count(u.cache_creation_input_tokens), 1, count((u.cache_creation as { ephemeral_1h_input_tokens?: unknown } | null | undefined)?.ephemeral_1h_input_tokens)];
  const at = f.tail.findIndex(x => x[0] === m.id), model = m.model.replace(/\s/g, '').slice(0, 120), fast = u.speed === 'fast';
  if (at >= 0) { // the same message again
    const old = f.tail[at]!, more = old[3].map((x, i) => Math.max(x, n[i]!)) as Nums;
    const day = f.days[old[1]]!, was = add(day[old[2]]!, old[3], -1);
    if (!was[4]) delete day[old[2]];
    old[2] = kindOf(modelOf(old[2]), more, fast || old[2].includes(' fast')); old[3] = more;
    add(day[old[2]] ??= zero(), more);
    return;
  }
  const t = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN, day = dayOf(Number.isFinite(t) ? t : f.mtimeMs);
  const kind = kindOf(model, n, fast);
  add((f.days[day] ??= {})[kind] ??= zero(), n);
  f.tail.push([m.id, day, kind, n]);
  if (f.tail.length > KEEP_IDS) f.tail.shift();
}

export interface Tokens { session(sid: string): Promise<SessionTokens>; list(days: number, sessions: readonly SessionSummary[]): Promise<TokenList>; stop(): void }
export interface TokensOptions { now?: () => Ms; model?: (id: string) => ModelRef | undefined; own?: (id: string) => boolean /* a model of this machine */; price?: Price /* of what is not Anthropic's */ }

export function createTokens(config: Pick<Config, 'claudeDir' | 'dataDir'>, log: Log, o: TokensOptions = {}): Tokens {
  const own = o.own ?? ((): boolean => false), now = o.now ?? Date.now, projects = path.join(config.claudeDir, 'projects'), keepFile = path.join(config.dataDir, 'tokens.json');
  const files = new Map<string, FileCount>(), where = new Map<string, Set<string>>() /* its folders: a session that changes its directory leaves files in more than one */, jobs = new Map<string, Promise<FileCount | undefined>>();
  let dirty = false, timer: NodeJS.Timeout | undefined, looked = 0, lastList = 0;
  try {
    const k = JSON.parse(readFileSync(keepFile, 'utf8')) as { v?: number; files?: Record<string, FileCount> };
    if (k.v === VERSION) for (const [p, f] of Object.entries(k.files ?? {})) if (f && typeof f.end === 'number' && f.days && Array.isArray(f.tail)) files.set(p, f);
  } catch { /* counted again */ }
  const save = (): void => {
    if (!dirty) return;
    dirty = false;
    try { writeFileSync(`${keepFile}.tmp`, JSON.stringify({ v: VERSION, files: Object.fromEntries(files) }), { mode: 0o600 }); renameSync(`${keepFile}.tmp`, keepFile); } catch (e) { log.warn('token counts were not saved', e); }
  };

  function read(p: string): Promise<FileCount | undefined> {
    let j = jobs.get(p);
    if (!j) jobs.set(p, j = readNow(p).finally(() => jobs.delete(p)));
    return j;
  }
  async function readNow(p: string): Promise<FileCount | undefined> {
    const st = await fsp.stat(p).catch(() => null);
    if (!st?.isFile()) { files.delete(p); return undefined; }
    let f = files.get(p);
    if (f && f.size === st.size && f.mtimeMs === st.mtimeMs) return f;
    if (!f || st.size < f.end) f = { size: 0, mtimeMs: 0, end: 0, days: {}, tail: [] };
    const h = await fsp.open(p, 'r').catch(() => null);
    if (!h) return f;
    try {
      f.mtimeMs = st.mtimeMs;
      let rest: Buffer = Buffer.alloc(0), at = f.end, skip = false;
      for (;;) {
        const b = Buffer.allocUnsafe(CHUNK), { bytesRead } = await h.read(b, 0, CHUNK, at);
        if (!bytesRead) break;
        at += bytesRead;
        let d = rest.length ? Buffer.concat([rest, b.subarray(0, bytesRead)]) : b.subarray(0, bytesRead), nl: number;
        while ((nl = d.indexOf(10)) >= 0) {
          if (!skip) take(f, d.subarray(0, nl));
          skip = false;
          f.end += nl + 1;
          d = d.subarray(nl + 1);
        }
        if (d.length > MAX_LINE) { f.end += d.length; skip = true; rest = Buffer.alloc(0); } else rest = Buffer.from(d); // a line nobody needs
        await new Promise(r => setImmediate(r)); // other requests go first
      }
      f.size = st.size;
      files.set(p, f);
      dirty = true;
      timer ??= setTimeout(() => { timer = undefined; save(); }, IDLE_MS);
      timer.unref();
    } finally { await h.close(); }
    return f;
  }

  /** Every main transcript, by session. Looked for again when one is missing, at most every few seconds. */
  async function find(): Promise<void> {
    looked = now();
    for (const d of await fsp.readdir(projects, { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory()) continue;
      for (const n of await fsp.readdir(path.join(projects, d.name)).catch(() => [] as string[])) {
        const sid = n.replace(/\.jsonl$/, '');
        if (!SID.test(sid)) continue;
        if (!where.has(sid)) where.set(sid, new Set());
        where.get(sid)!.add(path.join(projects, d.name));
      }
    }
  }
  async function under(dir: string, out: string[], depth = 0): Promise<string[]> {
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (out.length >= 5000) break;
      if (e.isDirectory() && depth < 4) await under(path.join(dir, e.name), out, depth + 1);
      else if (e.isFile() && /^agent-.*\.jsonl$/.test(e.name)) out.push(path.join(dir, e.name));
    }
    return out;
  }
  async function parts(sid: string): Promise<{ mains: FileCount[]; agents: FileCount[] } | undefined> {
    if (!SID.test(sid)) return undefined;
    if (!where.has(sid) && now() - looked > 5000) await find();
    const dirs = where.get(sid);
    if (!dirs) return undefined;
    const mains: FileCount[] = [], agents: FileCount[] = [];
    for (const d of dirs) {
      const m = await read(path.join(d, `${sid}.jsonl`));
      if (m) mains.push(m);
      for (const a of await under(path.join(d, sid, 'subagents'), [])) { const f = await read(a); if (f) agents.push(f); }
    }
    return mains.length || agents.length ? { mains, agents } : undefined;
  }
  const all = (f: FileCount | undefined, from: string, each: (day: string, kind: string, n: Nums) => void): void => { for (const [day, ms] of Object.entries(f?.days ?? {})) if (day >= from) for (const [m, n] of Object.entries(ms)) each(day, m, n); };

  return {
    async session(sid) {
      const x = await parts(sid);
      if (!x) throw new HttpError(404, 'no-transcript', 'There is no conversation to count here.');
      const total = none(), main = none(), agents = none(), models = new Map<string, Sum>(), days = new Map<string, Sum>();
      const one = (f: FileCount | undefined, into: Sum): void => all(f, '', (day, kind, n) => {
        const m = modelOf(kind);
        if (!models.has(m)) models.set(m, none());
        if (!days.has(day)) days.set(day, none());
        for (const to of [total, into, models.get(m)!, days.get(day)!]) plus(to, kind, n, own(m), o.price);
      });
      for (const f of x.mains) one(f, main);
      for (const f of x.agents) one(f, agents);
      const weight = ({ n }: Sum): number => n[0] + n[1] + n[3];
      return {
        sid, at: now(), total: sum(total), main: sum(main), agents: sum(agents), agentCount: x.agents.length,
        models: [...models].sort((a, b) => weight(b[1]) - weight(a[1])).map(([id, n]) => ({ model: o.model?.(id) ?? { id, label: id }, sum: sum(n) })),
        days: [...days].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 60).map(([day, n]) => ({ day, sum: sum(n) })),
      };
    },
    async list(days, sessions) {
      const from = dayOf(now() - (days - 1) * 86_400_000), known = new Map(sessions.map(s => [s.sid, s]));
      if (now() - lastList > 5000) { await find(); lastList = now(); }
      const total = none(), rows: TokenList['sessions'] = [];
      for (const [sid, dirs] of where) {
        let last = 0; // an agent's word is always followed by one in the main thread
        for (const d of dirs) last = Math.max(last, (await fsp.stat(path.join(d, `${sid}.jsonl`)).catch(() => null))?.mtimeMs ?? 0);
        if (dayOf(last) < from) continue;
        const x = await parts(sid), mine = none();
        for (const f of [...(x?.mains ?? []), ...(x?.agents ?? [])]) all(f, from, (_d, kind, v) => { const free = own(modelOf(kind)); plus(mine, kind, v, free, o.price); plus(total, kind, v, free, o.price); });
        if (!mine.n[4]) continue;
        rows.push({ sid, name: known.get(sid)?.name ?? '', listed: known.has(sid), sum: sum(mine) });
      }
      const weight = (s: TokenSum): number => s.input + s.output + s.cacheWrite;
      rows.sort((a, b) => weight(b.sum) - weight(a.sum));
      return { days, at: now(), total: sum(total), sessions: rows.slice(0, 100) };
    },
    stop() { clearTimeout(timer); timer = undefined; save(); },
  };
}

export function registerTokens(router: Router, tokens: Tokens, sessions: () => readonly SessionSummary[]): void {
  router.on('GET', 'sessions/:sid/tokens', ctx => tokens.session(ctx.params.sid!));
  router.on('GET', 'tokens', ctx => { const d = Number(ctx.query.get('days') ?? 7); return tokens.list(d === 1 || d === 30 ? d : 7, sessions()); });
}
