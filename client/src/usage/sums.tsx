// The columns of the token tables.

import type { TokenSum } from '@shared/types.ts';
import { dollars, tokens } from '../lib/format.ts';

export const fresh = (s: TokenSum): number => s.input + s.cacheWrite;

/** An older server says no price: those messages are not in the price either. */
export function addSum(to: TokenSum, s: TokenSum): void {
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'messages'] as const) to[k] += s[k];
  if (s.usd !== undefined) to.usd = (to.usd ?? 0) + s.usd;
  const left = s.unpriced ?? (s.usd === undefined ? s.messages : 0);
  if (left) to.unpriced = (to.unpriced ?? 0) + left;
}

/** "$12.30", with a plus when some of it has no price, or a dash when nothing has one. */
export const price = (s: TokenSum): string => (s.usd === undefined ? '–' : `${dollars(s.usd)}${s.unpriced ? '+' : ''}`);

export const Head = ({ of }: { of: string }) => (
  <div className="us-tr us-th" role="row">
    <span role="columnheader">{of}</span>
    <span role="columnheader" title="What was sent for the first time, and written to the cache">New in</span>
    <span role="columnheader">Out</span>
    <span role="columnheader" title="Read again from the cache, which costs a fraction">From cache</span>
    <span role="columnheader" title="What these tokens would cost on the Claude API. It is not what you pay. For a model at OpenRouter it is about what you paid.">API price</span>
  </div>
);

export const Sums = ({ s }: { s: TokenSum }) => (
  <>
    <span className="num">{tokens(fresh(s))}</span>
    <span className="num">{tokens(s.output)}</span>
    <span className="num us-q">{tokens(s.cacheRead)}</span>
    <span className="num" title={s.unpriced ? `Without ${s.unpriced.toLocaleString('en-US')} ${s.unpriced === 1 ? 'message' : 'messages'} from a model with no known price` : undefined}>{price(s)}</span>
  </>
);
