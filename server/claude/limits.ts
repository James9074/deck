// How much of the plan is used, as Claude Code itself reports it (`/usage` in print mode: no model is asked, about 4 s, measured). The deck
// never reads the sign-in. One answer is kept for a few minutes and shared by everyone who looks.

import { execFile } from 'node:child_process';
import type { Ms, UsageLimit, UsageLimits } from '../../shared/types.ts';
import type { Config, Log, Router } from '../services.ts';
import { childEnv, resolveBin } from './env.ts';

export const FRESH_MS = 180_000, AGAIN_MS = 30_000; // after a failure
/** "Current week (all models): 40% used · day 3 of 7 · resets Dec 5 at 3am (Europe/Berlin)": what stands between the parts changes (2.1.336 added the day). */
const LINE = /^Current (.{1,60}?): (\d{1,3})% used((?: · [^·\n]{1,80}){0,6})\s*$/, RESETS = / · resets (.{1,60}?) \(([A-Za-z_+\-/0-9]{1,60})\)(?= ·|$)/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "Nov 28 at 3am" or "3:30pm" in a time zone, as a moment. The next such one, since limits reset in the future. */
export function resetTime(text: string, zone: string, now: Ms): Ms | undefined {
  const m = /^(?:([A-Za-z]{3})[a-z]* (\d{1,2})(?:,? (\d{4}))?(?: at |, ))?(\d{1,2})(?::(\d{2}))? ?(am|pm)$/i.exec(text.trim());
  if (!m) return undefined;
  let fmt: Intl.DateTimeFormat;
  try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); } catch { return undefined; }
  const wall = (t: Ms): number => { const p = Object.fromEntries(fmt.formatToParts(t).map(x => [x.type, Number(x.value)])); return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second); };
  const at = (w: number): Ms => { let t = w; for (let i = 0; i < 3; i++) t += w - wall(t); return t; };
  const here = new Date(wall(now)), hour = (Number(m[4]) % 12) + (/pm/i.test(m[6]!) ? 12 : 0), min = Number(m[5] ?? 0);
  if (!m[1]) { const today = at(Date.UTC(here.getUTCFullYear(), here.getUTCMonth(), here.getUTCDate(), hour, min)); return today > now ? today : at(Date.UTC(here.getUTCFullYear(), here.getUTCMonth(), here.getUTCDate() + 1, hour, min)); }
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return undefined;
  const year = m[3] ? Number(m[3]) : here.getUTCFullYear(), t = at(Date.UTC(year, month, Number(m[2]), hour, min));
  return m[3] || t > now - 86_400_000 ? t : at(Date.UTC(year + 1, month, Number(m[2]), hour, min));
}
const title = (s: string): string => (s === 'session' ? '5 hours' : s.replace(/^week \(all models\)$/, 'Weekly, all models').replace(/^week \((.+)\)$/, 'Weekly, $1'));

export function parseUsage(report: string, now: Ms): UsageLimit[] {
  const out: UsageLimit[] = [];
  for (const line of report.split('\n')) {
    const m = LINE.exec(line.trimEnd());
    if (!m || out.length >= 20) continue;
    const r = RESETS.exec(m[3]!), at = r ? resetTime(r[1]!, r[2]!, now) : undefined;
    out.push({ id: m[1]!, name: title(m[1]!), pct: Math.min(100, Number(m[2])), ...(r ? { resets: r[1] } : {}), ...(at !== undefined ? { resetsAt: at } : {}) });
  }
  return out;
}

export interface LimitsOptions { run?: () => Promise<string>; now?: () => Ms }
export interface Limits { get(fresh?: boolean): Promise<UsageLimits> }

export function createLimits(config: Pick<Config, 'claudeBin' | 'home'>, log: Log, o: LimitsOptions = {}): Limits {
  const now = o.now ?? Date.now;
  let last: UsageLimits | undefined, tried = 0, asked: Promise<UsageLimits> | undefined;
  const run = o.run ?? ((): Promise<string> => new Promise((done, fail) => {
    const env = childEnv(process.env, { home: config.home });
    for (const k of Object.keys(env)) if (/^(?:CLAUDE|ANTHROPIC)/.test(k) || k === 'AI_AGENT') delete env[k]; // another way to sign in would be asked instead, and has no limits
    execFile(resolveBin(config.claudeBin, env.PATH), ['-p', '/usage', '--no-session-persistence', '--output-format', 'json'], { env, cwd: config.home, timeout: 45_000, maxBuffer: 4 << 20, encoding: 'utf8' }, (e, out) => {
      try { const r = JSON.parse(out.slice(out.indexOf('{'))) as { result?: unknown }; if (typeof r.result === 'string') { done(r.result); return; } } catch { /* below */ }
      fail(e ?? new Error('not the report'));
    });
  }));
  async function ask(): Promise<UsageLimits> {
    try {
      const report = (await run()).slice(0, 20_000), limits = parseUsage(report, now());
      last = { at: now(), limits, report, ...(limits.length ? {} : { error: 'Claude Code reports no limits for this sign-in.' }) };
    } catch (e) {
      log.warn('the usage report could not be read', { code: (e as NodeJS.ErrnoException).code });
      // what was read before is as old as it is
      last = { at: last?.limits.length ? last.at : now(), limits: last?.limits ?? [], report: last?.report ?? '', ...(last?.limits.length ? { stale: true } : {}), error: 'Claude Code did not report its usage.' };
    }
    tried = now();
    return last;
  }
  return {
    get(fresh) {
      const age = last ? now() - tried : Infinity;
      if (last && age < (last.error && !last.limits.length ? AGAIN_MS : fresh ? 5000 : FRESH_MS)) return Promise.resolve(last);
      return asked ??= ask().finally(() => { asked = undefined; });
    },
  };
}
export function registerLimits(router: Router, limits: Limits): void {
  router.on('GET', 'limits', ctx => limits.get(ctx.query.get('fresh') === '1'));
}
