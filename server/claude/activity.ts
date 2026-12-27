// When a session worked and when it waited for the person: spans for the band over the machine's CPU history.
//
// Work comes from the transcript: from the record that starts a turn to the `turn_duration` that ends it, or to the last record when
// nothing ended it. Waiting comes from questions in the transcript and, for background sessions, from `timeline.jsonl`.

import type { Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import type { ActivitySpan, Ms } from '../../shared/types.ts';
import { tsOf, type Rec, type TranscriptDeps } from './transcript.ts';

const GAP_MS = 5 * 60_000; // a turn with a longer silence before the next prompt ended at its last record
const JOIN_MS = 15_000;
const MAX_SPANS = 2000;

/** Turns of one transcript, record by record. */
export class TurnLog {
  readonly spans: ActivitySpan[] = [];
  readonly waits: ActivitySpan[] = [];
  open: { start: Ms; last: Ms } | undefined;
  lastTs = 0;
  private readonly asks = new Map<string, Ms>();

  add(r: Rec): void {
    const ts = tsOf(r.timestamp);
    if (!ts || r.isSidechain === true) return;
    switch (r.type) {
      case 'assistant': {
        const m = r.message as Rec | undefined;
        if (m?.model === '<synthetic>' && !this.open) return;
        this.busy(ts);
        for (const b of Array.isArray(m?.content) ? m.content as Rec[] : []) if (b?.type === 'tool_use' && (b.name === 'AskUserQuestion' || b.name === 'ExitPlanMode') && typeof b.id === 'string') this.asks.set(b.id, ts);
        break;
      }
      case 'user': this.user(r, ts); break;
      case 'system':
        if (r.subtype === 'turn_duration') {
          const ms = typeof r.durationMs === 'number' && r.durationMs > 0 ? r.durationMs : 0;
          if (this.open) this.close(Math.max(ts, this.open.start));
          else if (ms) this.push(this.spans, ts - ms, ts);
        }
        break;
      default: return;
    }
    if (ts > this.lastTs) this.lastTs = ts;
  }

  private user(r: Rec, ts: Ms): void {
    const c = r.message?.content;
    const blocks = Array.isArray(c) ? c as Rec[] : [];
    const results = blocks.filter(b => b?.type === 'tool_result');
    if (results.length) {
      for (const b of results) {
        const asked = this.asks.get(String(b.tool_use_id));
        if (asked === undefined) continue;
        this.asks.delete(String(b.tool_use_id));
        this.push(this.waits, asked, ts);
      }
      this.busy(ts);
      return;
    }
    const text = typeof c === 'string' ? c : String(blocks.find(b => b?.type === 'text')?.text ?? ''), human = r.origin?.kind === 'human'; // what was typed may begin like the harness
    if (!human && text.startsWith('[Request interrupted by user')) { if (this.open) this.close(ts); this.asks.clear(); return; }
    if (r.isMeta === true || r.isCompactSummary === true) return;
    if ((human ? /^\s*<command-(?:name|message)>[\s\S]*<\/command-name>/ : /^\s*<(?:local-command-|command-name|command-message|bash-stdout|bash-stderr)/).test(text)) return; // handled without Claude
    if (this.open && ts - this.open.last > GAP_MS) this.close(this.open.last); // it died, and this is a new start
    this.busy(ts);
  }

  private busy(ts: Ms): void {
    if (!this.open) this.open = { start: ts, last: ts };
    else if (ts > this.open.last) this.open.last = ts;
    else if (ts < this.open.start && this.open.start - ts < GAP_MS) this.open.start = ts;
  }
  private close(end: Ms): void {
    if (!this.open) return;
    this.push(this.spans, this.open.start, Math.max(end, this.open.last));
    this.open = undefined;
  }
  private push(to: ActivitySpan[], start: Ms, end: Ms): void {
    to.push({ start, end: Math.max(start, end), state: to === this.waits ? 'waiting' : 'working' });
    if (to.length > MAX_SPANS * 2) to.splice(0, to.length - MAX_SPANS);
  }

  /** All spans as of now. `status` is what the process says, undefined when there is none. */
  result(now: Ms, status: string | undefined): { working: ActivitySpan[]; waiting: ActivitySpan[] } {
    const working = [...this.spans], waiting = [...this.waits];
    if (this.open) working.push({ start: this.open.start, end: status && status !== 'idle' ? Math.max(now, this.open.last) : this.open.last, state: 'working' });
    if (status === 'waiting') for (const at of this.asks.values()) waiting.push({ start: at, end: now, state: 'waiting' });
    return { working, waiting };
  }
}

export interface TimelineRow { at: Ms; state: string }
export const parseTimelineRow = (r: Rec): TimelineRow | null => {
  const at = tsOf(r.at);
  return at && typeof r.state === 'string' ? { at, state: r.state } : null;
};

/** Spans a background session's timeline says. A row holds until the next one; the last one until now, when the session still runs. */
export function timelineSpans(rows: TimelineRow[], now: Ms, live: boolean): ActivitySpan[] {
  const out: ActivitySpan[] = [];
  const sorted = [...rows].sort((a, b) => a.at - b.at);
  sorted.forEach((r, i) => {
    const state = r.state === 'blocked' ? 'waiting' as const : r.state === 'working' ? 'working' as const : undefined;
    if (!state) return;
    const next = sorted[i + 1];
    const end = next ? next.at : live ? now : r.at;
    if (end > r.at) out.push({ start: r.at, end, state });
  });
  return out;
}

/** Sorted, without overlaps; nearby spans of one kind become one. */
export function mergeSpans(spans: ActivitySpan[], join = JOIN_MS): ActivitySpan[] {
  const out: ActivitySpan[] = [];
  for (const s of [...spans].filter(x => x.end >= x.start).sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = out.at(-1);
    if (last && last.state === s.state && s.start <= last.end + join) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** Work with the waiting cut out of it. */
export function combineSpans(working: ActivitySpan[], waiting: ActivitySpan[]): ActivitySpan[] {
  const waits = mergeSpans(waiting), out: ActivitySpan[] = [];
  let w = 0;
  for (const s of mergeSpans(working)) {
    let from = s.start;
    while (w < waits.length && waits[w]!.end <= s.start) w++;
    for (let i = w; i < waits.length && waits[i]!.start < s.end; i++) {
      if (waits[i]!.start > from) out.push({ start: from, end: waits[i]!.start, state: 'working' });
      from = Math.max(from, waits[i]!.end);
    }
    if (from < s.end || s.start === s.end) out.push({ start: from, end: s.end, state: 'working' });
  }
  const all = [...out, ...waits].sort((a, b) => a.start - b.start);
  return all.slice(-MAX_SPANS);
}

/* ------------------------------------------------------------------ module */

export interface ActivityModule { spans(sid: string): Promise<ActivitySpan[]> }
export type ActivityDeps = Pick<TranscriptDeps, 'paths' | 'live' | 'tail'> & { now?: () => number };

const want = (head: string): boolean => !head.startsWith('{"type":"') || /^\{"type":"(?:user|assistant|system)"/.test(head);

interface Seen { ino: number; size: number; end: number; log: TurnLog }

export function makeActivity(d: ActivityDeps): ActivityModule {
  const now = d.now ?? Date.now;
  const seen = new Map<string, Seen>();
  const running = new Map<string, Promise<ActivitySpan[]>>();
  const jobs = new Map<string, string | null>(); // sid -> job folder

  async function turns(file: string): Promise<TurnLog | undefined> {
    let st: Stats;
    try { st = await fsp.stat(file); } catch { seen.delete(file); return undefined; }
    let s = seen.get(file);
    if (!s || s.ino !== st.ino || st.size < s.end) {
      s = { ino: st.ino, size: 0, end: 0, log: new TurnLog() };
      if (seen.size > 200) seen.clear();
      seen.set(file, s);
    }
    if (st.size !== s.size) {
      const log = s.log;
      const r = await d.tail.read(file, { from: s.end, want, keep: 512, onRecord: x => { log.add(x.rec); } });
      s.end = Math.max(s.end, r.end); s.size = st.size;
    }
    return s.log;
  }

  async function jobDir(sid: string): Promise<string | null> {
    const known = jobs.get(sid);
    if (known !== undefined) return known;
    const root = path.join(d.paths.claudeDir, 'jobs');
    const has = async (id: string): Promise<boolean> => {
      try { return (JSON.parse(await fsp.readFile(path.join(root, id, 'state.json'), 'utf8')) as Rec).sessionId === sid; } catch { return false; }
    };
    const id = d.live.get(sid)?.jobId;
    let found: string | null = null;
    for (const c of [id, sid.slice(0, 8)]) if (c && /^[0-9a-f]{6,16}$/.test(c) && await has(c)) { found = path.join(root, c); break; }
    if (!found) for (const c of await fsp.readdir(root).catch(() => [] as string[])) if (/^[0-9a-f]{6,16}$/.test(c) && await has(c)) { found = path.join(root, c); break; }
    if (jobs.size > 500) jobs.clear();
    if (found) jobs.set(sid, found); // a session may become a background one later
    return found;
  }

  async function load(sid: string): Promise<ActivitySpan[]> {
    const files = await d.paths.session(sid);
    const proc = await d.live.fresh(sid);
    const working: ActivitySpan[] = [], waiting: ActivitySpan[] = [];
    let any = false;
    for (const f of files.main) {
      const log = await turns(f);
      if (!log?.lastTs) continue;
      any = true;
      const r = log.result(now(), proc ? proc.status ?? 'busy' : undefined);
      working.push(...r.working); waiting.push(...r.waiting);
    }
    const dir = await jobDir(sid);
    if (dir) {
      const rows: TimelineRow[] = [];
      for (const r of await d.tail.last(path.join(dir, 'timeline.jsonl'), 4000, { maxBytes: 4 << 20 })) { const row = parseTimelineRow(r.rec); if (row) rows.push(row); }
      for (const s of timelineSpans(rows, now(), proc !== undefined && proc.status === 'waiting')) if (s.state === 'waiting') waiting.push(s); else if (!any) working.push(s);
    }
    return combineSpans(working, waiting);
  }

  return {
    spans(sid) {
      const r = running.get(sid) ?? load(sid).finally(() => running.delete(sid));
      running.set(sid, r);
      return r;
    },
  };
}
