import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../client/src', import.meta.url));
const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.css')).sort();

describe('names in the stylesheets', () => {
  it('belong to one of them: every sheet counts on every page', () => {
    const of = new Map<string, Set<string>>();
    for (const f of files) postcss.parse(readFileSync(join(SRC, f), 'utf8')).walkRules(r => { for (const s of r.selectors) { const c = /^\.([\w-]+)$/.exec(s.trim())?.[1]; if (c) of.set(c, (of.get(c) ?? new Set()).add(f)); } });
    expect(of.size).toBeGreaterThan(400);
    expect([...of].filter(([, fs]) => fs.size > 1).map(([c, fs]) => `${c}: ${[...fs].join(', ')}`)).toEqual([]);
  });
});
