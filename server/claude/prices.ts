// What the API asks for tokens, in dollars per million: input, output, read from the cache. Writing to the cache costs 1.25 times the input for
// five minutes and twice the input for an hour, for every model. From https://platform.claude.com/docs/en/about-claude/pricing on 2026-11-24.
// A model that is not here has no price, which is better than a wrong one.

import { baseModelId } from './models.ts';

type Price = readonly [input: number, output: number, cacheRead: number];
/** Tokens of one kind of message: how many of those written to the cache were for an hour. */
export interface Spent { input: number; output: number; cacheRead: number; cacheWrite: number; hour: number }
export interface How { fast?: boolean; long?: boolean /* a prompt of more than LONG_PROMPT tokens, what comes from the cache included */ }

export const LONG_PROMPT = 100_000;
const OPUS: Price = [5, 25, 0.5], OLD_OPUS: Price = [15, 75, 1.5], SONNET: Price = [3, 15, 0.3];
const PRICES = new Map<string, Price>(Object.entries({
  'claude-fable-5-2': [8, 40, 0.2], 'claude-mythos-5-2': [8, 40, 0.2], 'claude-fable-5-1': [10, 50, 0.25], 'claude-mythos-5-1': [10, 50, 0.25], 'claude-fable-5': [10, 50, 1], 'claude-mythos-5': [10, 50, 1],
  'claude-opus-5-5': [4, 20, 0.2], 'claude-opus-5': OPUS, 'claude-opus-4-8': OPUS, 'claude-opus-4-7': OPUS, 'claude-opus-4-6': OPUS, 'claude-opus-4-5': OPUS, 'claude-opus-4-1': OLD_OPUS, 'claude-opus-4-0': OLD_OPUS, 'claude-opus-4': OLD_OPUS,
  'claude-sonnet-5-5': [2, 10, 0.1], 'claude-sonnet-5': [2, 10, 0.2], 'claude-sonnet-4-6': SONNET, 'claude-sonnet-4-5': SONNET, 'claude-sonnet-4-0': SONNET, 'claude-sonnet-4': SONNET,
  'claude-haiku-5-5': [0.1, 0.5, 0.01], 'claude-haiku-4-5': [1, 5, 0.1],
} satisfies Record<string, Price>));
const LONG = new Map<string, Price>([['claude-haiku-5-5', [0.5, 2.5, 0.05]]]); // the others cost the same however long the prompt is
const FAST = new Map([['claude-fable-5-2', 2], ['claude-mythos-5-2', 2], ['claude-opus-5-5', 2], ['claude-opus-5', 2], ['claude-opus-4-8', 2]]); // times all of it, the cache too

/** In dollars, or undefined for a model without a price. */
export function priceOf(model: string, t: Spent, how: How = {}): number | undefined {
  const id = baseModelId(model), p = (how.long && LONG.get(id)) || PRICES.get(id), times = how.fast ? FAST.get(id) : 1;
  if (!p || !times) return undefined;
  const hour = Math.min(t.hour, t.cacheWrite);
  return (times * (t.input * p[0] + (t.cacheWrite - hour) * p[0] * 1.25 + hour * p[0] * 2 + t.cacheRead * p[2] + t.output * p[1])) / 1e6;
}
