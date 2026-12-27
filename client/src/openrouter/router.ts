// The models at OpenRouter: what a server offers and what they cost, asked for while something shows it. And how to find one. Only the server
// has the key, and asks OpenRouter.

import { useEffect } from 'react';
import { create } from 'zustand';
import type { RouterModel, RouterStatus } from '@shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { dollars, time } from '../lib/format.ts';

/* ------------------------------------------------------------ what is known */

export interface Known { status?: RouterStatus; none?: true /* no key is set up there */; error?: string; at: number; asking?: true }
const FRESH = 60_000;
export const useRouters = create<{ by: Record<string, Known> }>(() => ({ by: {} }));
const put = (host: string, k: Known): void => useRouters.setState(s => ({ by: { ...s.by, [host]: k } }));

const asking = new Map<string, Promise<void>>();
export function askRouter(host: string, fresh = false): Promise<void> {
  let p = asking.get(host);
  if (!p) {
    const was = useRouters.getState().by[host];
    put(host, { ...was, at: was?.at ?? 0, asking: true });
    asking.set(host, p = api.openrouter(host, fresh).then(status => { put(host, { status, at: Date.now() }); remember(status); }, (e: unknown) => {
      if (e instanceof ApiError && e.status === 404) put(host, { none: true, at: Date.now() });
      else put(host, { ...(was?.status ? { status: was.status } : {}), error: (e as Error).message.replace(/\.$/, ''), at: Date.now() });
    }).finally(() => { asking.delete(host); }));
  }
  return p;
}
/** Looked at again each time something begins to show it, once it is a minute old. */
export function useRouter(host: string, on: boolean): Known | undefined {
  const known = useRouters(s => (on ? s.by[host] : undefined));
  useEffect(() => { if (on && host && Date.now() - (useRouters.getState().by[host]?.at ?? 0) > FRESH) void askRouter(host); }, [host, on]);
  return known;
}

/* --------------------------------------------------------------- in words */

/** Dollars for a million tokens: "$1.43", "$0.07", "$0.004", "Free". */
export const price = (n: number): string => (n === 0 ? 'Free' : n >= 0.01 ? `$${n.toFixed(2)}` : `$${Number(n.toPrecision(1))}`);
export const prices = (m: Pick<RouterModel, 'input' | 'output'>): string => (m.input === 0 && m.output === 0 ? 'Free' : `${price(m.input)} in, ${price(m.output)} out`);
/** One request as they are in a session: what is new, what is read again from the cache, what comes back. Measured over 192 requests. */
const STEP = { input: 2000, cache: 80_000, output: 500 };
/** What a hundred of them cost. The cache is most of it, so a low price of new input alone says little. */
export const hundred = (m: Pick<RouterModel, 'input' | 'output' | 'cache'>): number => (STEP.input * m.input + STEP.cache * (m.cache ?? m.input) + STEP.output * m.output) / 1e4;
export const HUNDRED = 'A hundred requests in a session with 80k tokens of conversation, nearly all of it read from the cache. By list price: what you pay can be more';
export const per100 = (m: Pick<RouterModel, 'input' | 'output' | 'cache'>): string => { const n = hundred(m); return n === 0 ? 'Free' : price(Math.max(n, 0.001)); };
/** "$0.07 / $0.004 / $0.50" */
export const three = (m: Pick<RouterModel, 'input' | 'output' | 'cache'>): string => [m.input, m.cache ?? m.input, m.output].map(price).join(' / ');
/** How much it can read at once: "1M", "262k". */
export const room = (n: number): string => (n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : `${Math.round(n / 1000)}k`);
const USED = 200_000; // a session uses no more of it (server/claude/openrouter.ts)
export const roomTip = (n: number): string => `${room(n)} tokens of context${n > USED ? `. A session uses up to ${room(USED)} of it` : ''}`;
const DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
/** What is worth a word about it beside its price. */
export const about = (m: RouterModel): string => [m.blind ? 'text only' : '', m.until ? `until ${DAY.format(m.until)}` : ''].filter(Boolean).join(', ');

const PER = { day: 'today', week: 'this week', month: 'this month', total: 'on the key' };
export interface Money { text: string; bad?: true /* it stops work, or soon will */ }
/** The account runs dry before the key's own limit is reached: that is what is left, whatever the limit says. */
const onCredit = (s: RouterStatus): boolean => s.credit !== undefined && (!s.budget || s.credit < s.budget.left);
/** What may still be spent. Nothing while that is not known. */
export function money(s: RouterStatus | undefined): Money | undefined {
  if (!s || s.state !== 'ready') return undefined;
  const b = s.budget;
  if (b && b.left <= 0) return { text: b.per === 'total' ? 'The key has spent its limit' : `The key has spent its limit ${PER[b.per]}${b.resets ? `. New on ${DAY.format(b.resets)}` : ''}`, bad: true };
  if (s.credit !== undefined && s.credit < 0.05) return { text: 'The OpenRouter account has no credit. It refuses most models until some is added', bad: true };
  if (onCredit(s)) return { text: `${dollars(s.credit!)} credit left` };
  return b && { text: `${dollars(b.left)} of ${dollars(b.limit)} left ${PER[b.per]}` };
}
/** The same key on every server: whichever has said last what was spent with it. */
export function spending(by: Record<string, Known>): { week: string; left: string; tip: string; bad?: true } | undefined {
  const s = Object.values(by).flatMap(k => (k.status?.state === 'ready' && k.status.week !== undefined ? [k.status] : [])).sort((a, b) => b.at - a.at)[0], m = money(s);
  return s && { week: dollars(s.week!), left: m?.bad ? (s.budget && s.budget.left <= 0 ? 'Limit spent' : 'No credit') : onCredit(s) ? `${dollars(s.credit!)} left` : s.budget ? `${dollars(s.budget.left)} left` : '', tip: `What the key spent this week, by OpenRouter${m ? `. ${m.text}` : ''}`, ...(m?.bad ? { bad: true as const } : {}) };
}
const newestOf = (by: Record<string, Known>): RouterStatus | undefined => Object.values(by).flatMap(k => (k.status?.state === 'ready' ? [k.status] : [])).sort((a, b) => b.at - a.at)[0];
/* what was said last, so that the bar is there when the page opens */
const LAST = 'deck.router.v1', WEEK = 7 * 86_400_000;
function remember(s: RouterStatus): void {
  if (s.state !== 'ready') return;
  const { state, at, budget, credit, today, week } = s;
  try { localStorage.setItem(LAST, JSON.stringify({ state, at, budget, credit, today, week })); } catch { /* private window */ }
}
export function remembered(now = Date.now()): RouterStatus | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(LAST) ?? 'null') as RouterStatus | null, b = v?.budget;
    if (!v || v.state !== 'ready' || typeof v.at !== 'number' || now - v.at > WEEK || (v.week !== undefined && typeof v.week !== 'number') || (b && (typeof b.limit !== 'number' || typeof b.left !== 'number'))) return undefined;
    return { ...v, models: [] };
  } catch { return undefined; }
}
/** What is known of the account: the newest, else the last one said, unless no server has a key any more. */
export const account = (by: Record<string, Known>, last: RouterStatus | undefined): RouterStatus | undefined => newestOf(by) ?? (Object.values(by).some(k => k.none) && !Object.values(by).some(k => k.asking || k.status) ? undefined : last);
/** OpenRouter's own week begins on Monday 0:00 UTC, so what was used last week counts by its sessions. */
export const isUsed = (s: RouterStatus, sessions: readonly { via?: string; updatedAt: number }[], now: number): boolean => (s.week ?? 0) > 0 || sessions.some(x => x.via === 'openrouter' && now - x.updatedAt < WEEK);

export interface Meter { pct?: number /* none: there is no limit to measure by */; text: string; tone: '' | 'low' | 'bad'; tip: string }
const short = (n: number): string => (n < 9.995 ? dollars(n) : `$${Math.round(n)}`);
/** The bar beside the week: what was spent of what may be. Without a limit, what was spent this week. */
export function meterOf(s: RouterStatus): Meter {
  const b = s.budget, m = money(s), spent = b ? Math.max(0, b.limit - b.left) : s.week ?? 0, left = b ? Math.max(0, Math.min(b.left, s.credit ?? Infinity)) : undefined, pct = left === undefined ? undefined : spent + left > 0 ? Math.min(100, Math.round((spent / (spent + left)) * 100)) : 100;
  const tip = ['OpenRouter', b ? `${dollars(spent)}${onCredit(s) ? '' : ` of ${dollars(b.limit)}`} spent ${PER[b.per]}` : '', s.week !== undefined && b?.per !== 'week' ? `${dollars(s.week)} this week` : '', onCredit(s) && !m?.bad ? m!.text : ''].filter(Boolean).join(', ');
  return { ...(pct !== undefined ? { pct } : {}), text: m?.bad ? 'Spent' : short(spent), tone: m?.bad ? 'bad' : (pct ?? 0) >= 80 ? 'low' : '', tip: m?.bad ? `${tip}. ${m.text}` : tip };
}
/** The first that has a key, once it is a minute old. */
export async function askAny(hosts: readonly string[], fresh = false): Promise<void> {
  for (const h of hosts) {
    const k = useRouters.getState().by[h];
    if (k?.none) continue;
    if (fresh || !k || Date.now() - k.at > FRESH) await askRouter(h, fresh);
    if (useRouters.getState().by[h]?.status?.state === 'ready') return;
  }
}

/** Why it does not work, or may not. */
export function trouble(k: Known | undefined): string | undefined {
  if (!k) return undefined;
  if (k.none) return 'This server has no OpenRouter key';
  switch (k.status?.state) {
    case 'no-key': return 'This server can’t get its OpenRouter key';
    case 'bad-key': return 'OpenRouter doesn’t accept the key';
    case 'late': return 'OpenRouter doesn’t answer';
    default: return k.error;
  }
}
export const listedText = (s: RouterStatus | undefined, now = Date.now()): string => `Small: new / cached / out per million tokens, OpenRouter’s list${s?.listedAt && now - s.listedAt > 60_000 ? ` of ${now - s.listedAt < 12 * 3_600_000 ? time(s.listedAt) : DAY.format(s.listedAt)}` : ''}`;

/** What the scores are worth: Claude's own beside them. */
export const scaleText = (s: RouterStatus | undefined): string => (s?.scale?.length ? `Score by Artificial Analysis. Claude’s: ${s.scale.map(x => `${x.label} (${Math.round(x.score)})`).join(', ')}` : '');

/* ----------------------------------------------------------------- finding */

export interface Group { name: string; models: RouterModel[] }
const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9.]+/g, '');
/** The words of what was typed: a space or a slash parts them, so a pasted name of a model is found too. */
export const wordsOf = (q: string): string[] => q.toLowerCase().split(/[\s/,]+/).map(squash).filter(Boolean);
const KINDS: Record<string, (m: RouterModel) => boolean> = { best: m => m.pick === 'best', budget: m => m.pick === 'budget', cheap: m => m.pick === 'budget', free: m => m.input === 0 && m.output === 0 };

/** With nothing typed what was picked, then the rest; else what fits, best first. */
export function groupsFor(q: string, models: readonly RouterModel[]): Group[] {
  const words = wordsOf(q), some = (name: string, l: RouterModel[]): Group[] => (l.length ? [{ name, models: l }] : []);
  if (!words.length) return [...some('Best', models.filter(m => m.pick === 'best')), ...some('Budget', models.filter(m => m.pick === 'budget')), ...some('More GLM and Qwen', models.filter(m => !m.pick))];
  const whole = squash(q);
  const score = (m: RouterModel): number => {
    const slug = squash(m.id), name = squash(m.label), own = squash(m.id.split('/')[1] ?? ''), by = squash(m.by), hay = `${slug} ${name} ${by}`;
    if (!words.every(w => hay.includes(w) || KINDS[w]?.(m))) return 0;
    if (slug === whole || name === whole || own === whole) return 6;
    if (name.startsWith(whole) || own.startsWith(whole) || slug.startsWith(whole)) return 5;
    return name.includes(whole) || slug.includes(whole) ? 4 : 3;
  };
  const found = models.map((m, i) => ({ m, i, s: score(m) })).filter(x => x.s).sort((a, b) => b.s - a.s || a.i - b.i).map(x => x.m); // the list's own order between equals: picked ones first
  return some(`${found.length} ${found.length === 1 ? 'model' : 'models'}`, found);
}

/** A text in parts, every second of which is what was typed. */
export function marks(text: string, q: string): string[] {
  const words = [...new Set(q.toLowerCase().split(/[\s,]+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!words.length) return [text];
  return text.split(new RegExp(`(${words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'i'));
}

/** As the server takes it (effortFor in server/claude/openrouter.ts). */
export const effortOf = (m: RouterModel | undefined, want: string | undefined): string => (!m?.efforts ? '' : want && m.efforts.includes(want) ? want : ['high', 'medium', 'xhigh', 'low', 'max'].find(e => m.efforts!.includes(e)) ?? '');
const FIRST = 'meta/muse-ember';
/** What a new session begins with: what was chosen last, as long as there is that. */
export const chosenOf = (models: readonly RouterModel[], last: string | undefined): RouterModel | undefined => models.find(m => m.id === last) ?? models.find(m => m.id === FIRST) ?? models[0];
