// Model names: what to call a model, and how large its context is.
//
// Nothing here knows version numbers. Names come from the catalog Claude Code keeps in `<claude>/cache/model-catalog`; one that is not in it
// is called by what its id says.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelRef } from '../../shared/types.ts';

export interface Catalog {
  released: Map<string, { label: string; window?: number; order: number }>; // by base id
  listed: Map<string, string>; // labels by base id, of what only the account's own list has
  windows: Map<string, number>; // by base id, from any of the lists: the published one is not always there
}

export interface Models {
  /** A model as recorded, or undefined for "<synthetic>" and other things that are not models. */
  ref(id: string | null | undefined, marketingName?: string): ModelRef | undefined;
  /** A `model` attachment names the model it is about; later refs to the same id use that name. */
  note(id: string | undefined, marketingName: string | undefined): void;
  /** Context size in tokens. `recorded` may carry a "[1m]" suffix. */
  window(recorded: string | null | undefined): number;
  /** A session on it was seen this full. What no list knows is as large for all of them then. */
  reached(recorded: string | null | undefined, tokens: number): void;
  /** What only a relay on this machine answers as: its own name. */
  mine(is: (id: string) => boolean, label?: (id: string) => string | undefined): void;
  /** Models for a picker, in the order the catalog lists them. */
  list(): ModelRef[];
}

const DEFAULT_WINDOW = 200_000, LONG_WINDOW = 1_000_000;

/** The id without what providers, dates and options add: "us.anthropic.claude-haiku-4-5-20251001-v1:0" is "claude-haiku-4-5". */
export function baseModelId(raw: string): string {
  return raw.trim().toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^.*\//, '')
    .replace(/^(?:[a-z-]+\.)?anthropic\./, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/[@-]\d{8}$/, '')
    .replace(/-latest$/, '');
}

/** As recorded, without the "[1m]" option (the same model with a larger window). */
const recorded = new Map<string, string>(); // asked for every record of every transcript
export function recordedModelId(raw: string): string {
  const known = recorded.get(raw);
  if (known !== undefined) return known;
  const id = raw.trim().replace(/\[[^\]]*\]$/, '');
  if (raw.length <= 200) { if (recorded.size > 500) recorded.clear(); recorded.set(raw, id); }
  return id;
}

const isLong = (raw: string): boolean => /\[1m\]$/i.test(raw.trim());

/** Family and version of an id in either grammar; undefined when it is neither. */
export function parseModelId(raw: string): { family: string; version: string } | undefined {
  const id = baseModelId(raw);
  const now = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/.exec(id);
  if (now) return { family: now[1]!, version: [now[2], now[3], now[4]].filter(Boolean).join('.') };
  const bare = /^claude-([a-z]+)$/.exec(id);
  if (bare) return { family: bare[1]!, version: '' };
  const old = /^claude-(\d)(?:-(\d))?-([a-z]+)$/.exec(id); // claude-3-5-sonnet
  if (old) return { family: old[3]!, version: [old[1], old[2]].filter(Boolean).join('.') };
  const older = /^claude-(instant|\d)(?:[-.](\d+))?(?:[-.](\d+))?$/.exec(id);
  if (older) return { family: older[1] === 'instant' ? 'instant' : 'claude', version: [older[1] === 'instant' ? undefined : older[1], older[2]].filter(Boolean).join('.') };
  return undefined;
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
export const cleanLabel = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s*\([^)]*context[^)]*\)\s*$/i, '').trim().slice(0, 60);

/** "claude-opus-5-5" is "Opus 5.5". Undefined when the id has neither grammar. */
export function labelFromId(raw: string): string | undefined {
  const p = parseModelId(raw);
  if (!p) return undefined;
  return p.version ? `${cap(p.family)} ${p.version}` : cap(p.family);
}

interface Row { id: string; label: string; window?: number }
const rowsOf = (models: unknown): Row[] => {
  if (!Array.isArray(models)) return [];
  const out: Row[] = [];
  for (const m of models as Record<string, unknown>[]) {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string') continue;
    const runtime = m.runtime as { max_input_tokens?: unknown } | undefined;
    const max = typeof runtime?.max_input_tokens === 'number' ? runtime.max_input_tokens : undefined;
    out.push({ id: m.id, label: typeof m.name === 'string' && m.name ? cleanLabel(m.name) : labelFromId(m.id) ?? m.id, window: max });
  }
  return out;
};

/** Merge the published documents and the account's own lists. Both arrive as parsed JSON, newest first. */
export function readCatalog(published: unknown[], accounts: unknown[]): Catalog {
  const released: Catalog['released'] = new Map(), listed: Catalog['listed'] = new Map(), windows: Catalog['windows'] = new Map();
  const sized = (r: Row): void => { const id = baseModelId(r.id); if (r.window && !windows.has(id)) windows.set(id, r.window); };
  for (const doc of published as Record<string, any>[]) {
    const surfaces = doc?.document?.surfaces;
    if (!surfaces || typeof surfaces !== 'object') continue;
    for (const [, s] of Object.entries(surfaces as Record<string, any>).sort(([a], [b]) => Number(b === 'cc') - Number(a === 'cc'))) { // Claude Code's own names first
      for (const cfg of Array.isArray(s?.model_selector_config) ? s.model_selector_config : []) {
        for (const r of rowsOf(cfg?.models)) {
          const id = baseModelId(r.id), known = released.get(id);
          sized(r);
          if (!known) released.set(id, { label: r.label, window: r.window, order: released.size });
          else if (known.window === undefined) known.window = r.window;
        }
      }
    }
  }
  for (const a of accounts as Record<string, any>[]) {
    for (const r of rowsOf(a?.catalog?.config?.models)) {
      const id = baseModelId(r.id), known = released.get(id);
      sized(r);
      if (!known) { if (!listed.has(id)) listed.set(id, r.label); }
      else if (known.window === undefined) known.window = r.window;
    }
  }
  return { released, listed, windows };
}

export interface ModelsConfig { claudeDir: string }

export function createModels(config: ModelsConfig, o: { now?: () => number; recheckMs?: number } = {}): Models {
  const now = o.now ?? Date.now, recheckMs = o.recheckMs ?? 60_000;
  const dir = join(config.claudeDir, 'cache', 'model-catalog');
  const named = new Map<string, string>(); // base id -> marketing name
  const refs = new Map<string, ModelRef>(); // by recorded id
  const learned = new Set<string>(); // base ids seen with more than the usual window
  let catalog = readCatalog([], []), stamp = '', checkedAt = -Infinity, own: (id: string) => boolean = () => false, ownLabel: (id: string) => string | undefined = () => undefined;

  function fresh(): Catalog {
    const t = now();
    if (t - checkedAt < recheckMs) return catalog;
    checkedAt = t;
    try {
      const files = readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
        const st = statSync(join(dir, f));
        return { f, size: st.size, m: st.mtimeMs };
      }).filter(x => x.size < 8 << 20).sort((a, b) => b.m - a.m);
      const s = files.map(x => `${x.f}:${x.size}:${x.m}`).join('|');
      if (s === stamp) return catalog;
      stamp = s;
      const load = (x: { f: string }): unknown => { try { return JSON.parse(readFileSync(join(dir, x.f), 'utf8')); } catch { return null; } };
      catalog = readCatalog(files.filter(x => x.f.startsWith('published-')).map(load), files.filter(x => !x.f.startsWith('published-')).map(load));
      refs.clear();
    } catch { /* no catalog on this host */ }
    return catalog;
  }

  function labelOf(c: Catalog, raw: string, base: string): string {
    return named.get(base) ?? c.released.get(base)?.label ?? c.listed.get(base) ?? labelFromId(base) ?? cleanLabel(recordedModelId(raw));
  }

  return {
    ref(id, marketingName) {
      if (typeof id !== 'string') return undefined;
      const raw = recordedModelId(id);
      if (!raw || raw.startsWith('<') || raw.length > 200) return undefined;
      if (own(raw)) return { id: raw, label: ownLabel(raw) ?? raw.slice(0, 60) };
      const c = fresh(), base = baseModelId(raw);
      if (marketingName) this.note(id, marketingName);
      const hit = refs.get(raw);
      if (hit) return hit;
      const ref: ModelRef = { id: raw, label: labelOf(c, raw, base) || raw.slice(0, 60) };
      if (refs.size > 500) refs.clear();
      refs.set(raw, ref);
      return ref;
    },
    note(id, marketingName) {
      if (!id || !marketingName) return;
      const base = baseModelId(id), name = cleanLabel(marketingName);
      if (!name || named.get(base) === name) return;
      if (named.size > 200) named.clear();
      named.set(base, name);
      refs.clear();
    },
    window(recorded) {
      if (!recorded) return DEFAULT_WINDOW;
      const c = fresh(), base = baseModelId(recorded);
      const w = c.windows.get(base);
      if (isLong(recorded)) return Math.max(LONG_WINDOW, w ?? 0);
      return w ?? (learned.has(base) ? LONG_WINDOW : DEFAULT_WINDOW);
    },
    reached(recorded, tokens) {
      if (!recorded || isLong(recorded) || tokens <= DEFAULT_WINDOW) return;
      if (learned.size > 200) learned.clear();
      learned.add(baseModelId(recorded));
    },
    mine(is, label) { own = is; if (label) ownLabel = label; },
    list() {
      const c = fresh();
      return [...c.released].sort((a, b) => a[1].order - b[1].order).map(([id]) => this.ref(id)).filter((m): m is ModelRef => m !== undefined);
    },
  };
}

/* One table per claude folder, so that every module calls a model by the same name. */
const shared = new Map<string, Models>();
export function modelsFor(config: ModelsConfig): Models {
  let m = shared.get(config.claudeDir);
  if (!m) { m = createModels(config); shared.set(config.claudeDir, m); }
  return m;
}
