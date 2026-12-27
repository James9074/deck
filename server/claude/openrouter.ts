// Sessions on a model at OpenRouter: Claude Code with a settings file that the deck writes, which sends its requests there with a key that this
// machine takes from where it keeps its secrets. Never with the person's Claude account or key, and without what Claude Code would otherwise say
// about the machine. The key is never in a file, in an argument or in a browser. docs/openrouter.md says what was measured.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { shellQuote } from '../../shared/composer.ts';
import type { Ms, RouterModel, RouterStatus } from '../../shared/types.ts';
import { HttpError, type Config, type Log, type Router } from '../services.ts';
import { childEnv, resolveBin } from './env.ts';
import type { Local, LocalFlags, LocalUse } from './local.ts';

export const OPENROUTER = 'openrouter', ROUTER_LABEL = 'OpenRouter', ORIGIN = 'https://openrouter.ai/api';

/* ------------------------------------------------------------------ models */

/** The makers whose models are offered, and from others what is worth its price. First what is best, then what costs little. */
const MAKERS = new Set(['z-ai', 'qwen']);
export const PICKS: Record<'best' | 'budget', readonly string[]> = {
  best: ['qwen/qwen4-max', 'z-ai/glm-5.3', 'z-ai/glm-5.3-prime', 'qwen/qwen3.8-max-prime', 'qwen/qwen3.8-max-0902', 'z-ai/glm-5.3-flashx', 'z-ai/glm-5.2', 'qwen/qwen3.7-plus'],
  budget: ['meta/muse-ember', 'deepseek/deepseek-v4.1-flash-1017', 'qwen/qwen3.8-flash', 'z-ai/glm-5.3-flash', 'xiaomi/mimo-v2.6-flash', 'tencent/hy4-flash', 'qwen/qwen3.7-flash', 'qwen/qwen3-coder-next', 'qwen/qwen3.8-27b'],
};
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9][a-z0-9._-]{0,79}$/; // a variant (":batch", ":free") is another thing
const MIN_CONTEXT = 64_000, MAX_CONTEXT = 200_000 /* a whole million in every request would cost, and is compacted before */, MAX_OUTPUT = 32_000;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The one that is asked for, if the model has it; else as near to high as it can. */
export const effortFor = (has: readonly string[] | undefined, want?: string): string | undefined => (!has?.length ? undefined : want && has.includes(want) ? want : ['high', 'medium', 'xhigh', 'low', 'max'].find(e => has.includes(e)));
type Kept = RouterModel & { most?: number /* tokens in one answer */ };

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const numOf = (v: unknown): number | undefined => { const n = typeof v === 'string' && v.trim() ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined; };
const words = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, max) || undefined : undefined);
/** Dollars per million tokens, without what a float adds. */
const perMillion = (v: unknown): number | undefined => { const n = numOf(v); return n === undefined ? undefined : Math.round(n * 1e6 * 1e4) / 1e4; };

/** What OpenRouter lists, as far as Claude Code can use it: with tools, a price, and room for a conversation. */
export function readModels(v: unknown, now: Ms): Kept[] {
  const out: Kept[] = [], data = obj(v)?.data;
  for (const x of Array.isArray(data) ? data : []) {
    const m = obj(x), id = m?.id, name = words(m?.name, 80), p = obj(m?.pricing), input = perMillion(p?.prompt), output = perMillion(p?.completion), context = numOf(m?.context_length);
    if (!m || typeof id !== 'string' || !SLUG.test(id) || !name || input === undefined || output === undefined || !context || context < MIN_CONTEXT) continue;
    const maker = id.split('/')[0]!, pick = PICKS.best.includes(id) ? 'best' as const : PICKS.budget.includes(id) ? 'budget' as const : undefined;
    if (!pick && !MAKERS.has(maker)) continue;
    if (!Array.isArray(m.supported_parameters) || !m.supported_parameters.includes('tools')) continue;
    const gone = typeof m.expiration_date === 'string' ? Date.parse(m.expiration_date) : NaN;
    if (gone <= now) continue;
    const takes = obj(m.architecture)?.input_modalities, blind = Array.isArray(takes) && !takes.includes('image');
    const at = name.indexOf(': '), cache = perMillion(p?.input_cache_read), write = perMillion(p?.input_cache_write), score = numOf(obj(obj(m.benchmarks)?.artificial_analysis)?.intelligence_index), most = numOf(obj(m.top_provider)?.max_completion_tokens), can = obj(m.reasoning)?.supported_efforts, efforts = m.supported_parameters.includes('reasoning_effort') && Array.isArray(can) ? EFFORTS.filter(e => can.includes(e)) : [];
    out.push({
      id, label: at > 0 ? name.slice(at + 2) : name, by: at > 0 ? name.slice(0, at) : maker, context, input, output,
      ...(blind ? { blind: true as const } : {}), ...(cache ? { cache } : {}), ...(write ? { write } : {}), ...(pick ? { pick } : {}), ...(score ? { score } : {}), ...(efforts.length > 1 ? { efforts } : {}), ...(numOf(m.created) ? { since: numOf(m.created)! * 1000 } : {}), ...(Number.isFinite(gone) ? { until: gone } : {}), ...(most ? { most } : {}),
    });
  }
  const rank = (m: Kept): number => (m.pick ? (m.pick === 'best' ? 0 : 100) + PICKS[m.pick].indexOf(m.id) : 1000);
  return out.sort((a, b) => rank(a) - rank(b) || (b.since ?? 0) - (a.since ?? 0) || (a.id < b.id ? -1 : 1));
}

/** The score of the newest of each of Claude's families, the lowest first: what the others are compared with. */
export function readScale(v: unknown): NonNullable<RouterStatus['scale']> {
  const newest = new Map<string, { label: string; score: number; at: number }>(), data = obj(v)?.data;
  for (const x of Array.isArray(data) ? data : []) {
    const m = obj(x), family = /^anthropic\/claude-(fable|opus|sonnet|haiku)-[\d.]+$/.exec(String(m?.id))?.[1], label = words(m?.name, 80)?.replace(/^.*?: /, '').replace(/^Claude /, ''), score = numOf(obj(obj(m?.benchmarks)?.artificial_analysis)?.intelligence_index), at = numOf(m?.created) ?? 0;
    if (family && label && score && at >= (newest.get(family)?.at ?? 0)) newest.set(family, { label, score, at });
  }
  return [...newest.values()].sort((a, b) => a.score - b.score).map(({ label, score }) => ({ label, score }));
}

/* ---------------------------------------------------------------- settings */

/** A file of its own for each session, so that its model can be changed and it stays the same session. */
const OWN = /^s-([0-9a-f]{12})\.json$/;
export const ownFile = (path: string | undefined, dir: string): string | undefined => (path && isAbsolute(path) && dirname(normalize(path)) === dir ? OWN.exec(basename(path))?.[1] : undefined);
/** Before that there was one for each model, named so that the model can be told from it. Sessions with one go on. */
export const fileName = (model: string): string => `${model.replace('/', '__')}.json`;
export function modelOfFile(path: string | undefined, dir: string): string | undefined {
  if (!path || !isAbsolute(path) || dirname(normalize(path)) !== dir) return undefined;
  const m = basename(path).replace(/\.json$/, '').replace('__', '/');
  return SLUG.test(m) && fileName(m) === basename(path) ? m : undefined;
}

export interface How { key: readonly string[] /* the command that prints it */; dir: string /* of these files */; context?: number; output?: number; blind?: boolean }
/** One picture in a conversation, and every request of a model that takes only text is refused from then on. A rule holds in every mode, Bypass too. */
const PICTURES = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'avif', 'pdf'].flatMap(x => [`Read(//**/*.${x})`, `Read(//**/*.${x.toUpperCase()})`]);
/** Everything it may know and everywhere it may go. Measured with 2.1.332: each line here is there because without it something else happens. */
export function settingsOf(model: string, h: How): Record<string, unknown> {
  return {
    apiKeyHelper: h.key.map(x => shellQuote(x)).join(' '),
    permissions: { deny: ['Bash(security:*)', 'Bash(pass:*)', 'Bash(op:*)', 'Bash(gh auth:*)', 'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.config/gh/**)', 'Read(~/.netrc)', 'Read(~/.claude.json)', `Edit(/${h.dir}/**)`, ...(h.blind ? PICTURES : [])] },
    env: {
      ANTHROPIC_BASE_URL: ORIGIN,
      ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_CUSTOM_HEADERS: '', // else what Claude's daemon was started with is sent beside the key
      CLAUDE_CODE_USE_BEDROCK: '', CLAUDE_CODE_USE_VERTEX: '', CLAUDE_CODE_USE_FOUNDRY: '',
      ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_FABLE_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(Math.min(h.context ?? MIN_CONTEXT, MAX_CONTEXT)), CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(Math.min(h.output ?? MAX_OUTPUT, MAX_OUTPUT)), CLAUDE_CODE_EFFORT_LEVEL: '' /* it would win over the one that is chosen */,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      CLAUDE_CODE_EXTRA_BODY: JSON.stringify({ model /* wins over the one it was started for */, provider: { data_collection: 'deny', sort: 'price' }, safeguards: null, metadata: {} }), // providers that keep nothing, the cheapest first; no permission rules, no id of this machine
      CLAUDE_CODE_API_KEY_HELPER_TTL_MS: '86400000', CLAUDE_CODE_SHELL_PREFIX: join(h.dir, 'run'),
    },
  };
}
/** Commands get the ordinary environment only: the usual one holds the keys of other things. */
const RUN = `#!/bin/sh
# Written by the deck. A command of a session at OpenRouter, without what the environment holds beyond the ordinary.
case "$SHELL" in */zsh|*/bash) s=$SHELL ;; *) s=/bin/bash ;; esac
exec /usr/bin/env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" PATH="$PATH" SHELL="$s" LANG="\${LANG:-C.UTF-8}" TERM="\${TERM:-dumb}" TMPDIR="\${TMPDIR:-/tmp}" \${NODE_EXTRA_CA_CERTS:+"NODE_EXTRA_CA_CERTS=$NODE_EXTRA_CA_CERTS"} \${SSL_CERT_FILE:+"SSL_CERT_FILE=$SSL_CERT_FILE"} CLAUDECODE=1 GIT_EDITOR=true "$s" -c "$*"
`;
/** Without the name of the model: Claude Code keeps the prompt a session began with, and the model may be another by then. */
const PROMPT = `You are a software engineer who works in a terminal on the user's machine. You are reached through OpenRouter. You are not Claude; Claude Code is only the program you work in, and this conversation may have begun on another model.

- Look before you act: list and read what is there. If the folder has a CLAUDE.md or an AGENTS.md, read it first and follow it.
- Read a file before you change it. Change it with Edit, and make new files with Edit too, or with Bash.
- Run what you wrote, and fix what fails, before you say that it works. Say plainly what you did not check.
- Do only what was asked. Ask before anything that cannot be undone, and before anything that others would see.
- Never print, read or send keys, tokens or passwords.
- Answer in short Markdown.
`;

/* ----------------------------------------------------------------- service */

export interface OpenRouter {
  /** Whether this machine has a key. A moment old at most, and never waited for long. */
  available(): Promise<boolean>;
  status(fresh?: boolean): Promise<RouterStatus | undefined>;
  /** What a session on that model is started with, or why it is not. */
  launch(model: string, effort?: string): Promise<{ args: string[]; settings: string } | string>;
  /** Whether it is one of these, by what it was started with. */
  owns(f: LocalFlags | undefined): boolean;
  has(sid: string): boolean;
  see: Local['see']; isModel: Local['isModel']; check: Local['check']; flagsOf: Local['flagsOf']; refuse(sid: string, use: LocalUse): Promise<string | undefined>;
  modelOf(sid: string): string | undefined;
  /** It has settings of its own, so its model can be changed where it is. */
  canSwap(sid: string): boolean;
  /** From its next start on. Says why not, or how to take it back. */
  swap(sid: string, model: string): Promise<string | (() => void)>;
  label(id: string): string | undefined;
  /** In dollars, by OpenRouter's list. */
  /** Its model takes only text: that model's name. */
  blind(sid: string): string | undefined;
  /** Why a conversation can not go on with a model, if it can not. */
  unfit(sid: string, model: string): Promise<string | undefined>;
  price(id: string, t: { input: number; output: number; cacheRead: number; cacheWrite: number }): number | undefined;
  stop(): void;
}
export interface OpenRouterOptions {
  now?: () => Ms;
  run?: (cmd: readonly string[]) => Promise<string>; // what a command prints
  fetch?: (path: string, key?: string) => Promise<{ status: number; body: unknown }>;
  pictures?: (sid: string) => Promise<boolean>; // whether its conversation has some
}

const LIST = 3 /* of what is kept of a model */, HOUR = 3_600_000, KEY = /^sk-or-[A-Za-z0-9_-]{16,300}$/, KEEP = 500, MAX_LIST = 24 << 20;
const PER: Record<string, NonNullable<RouterStatus['budget']>['per']> = { daily: 'day', weekly: 'week', monthly: 'month' };

export function createOpenRouter(config: Pick<Config, 'configDir' | 'dataDir' | 'home'>, log: Log, o: OpenRouterOptions = {}): OpenRouter {
  const now = o.now ?? Date.now, dir = normalize(join(config.dataDir, 'openrouter')), memory = join(config.dataDir, 'openrouter-sessions.json'), listFile = join(config.dataDir, 'openrouter-models.json');

  /* the key: taken anew when it is needed, and held for a moment */
  function command(): string[] | undefined {
    try {
      const own = obj(JSON.parse(readFileSync(join(config.configDir, 'openrouter.json'), 'utf8')))?.key;
      if (Array.isArray(own) && own.length && own.length <= 8 && own.every((x): x is string => typeof x === 'string' && !!x && !/[\u0000-\u001f\u007f]/.test(x)) && isAbsolute(own[0]!)) return own;
      if (own !== undefined) { log.warn('openrouter: "key" in openrouter.json is not a command with an absolute path'); return undefined; }
    } catch { /* not offered, then */ }
    return undefined;
  }
  const run = o.run ?? ((cmd: readonly string[]): Promise<string> => new Promise((resolve, reject) => {
    execFile(cmd[0]!, cmd.slice(1), { env: childEnv(process.env, { home: config.home }), timeout: 10_000, maxBuffer: 64 << 10, encoding: 'utf8' }, (e, out) => { if (e) reject(new Error('it did not print a key')); else resolve(out); }); // never with what it said
  }));
  let held: { key: string; at: Ms } | undefined, missed = -Infinity, taking: Promise<string | undefined> | undefined;
  function take(fresh = false): Promise<string | undefined> {
    if (held && !fresh && now() - held.at < HOUR / 6) return Promise.resolve(held.key);
    if (!fresh && now() - missed < 30_000) return Promise.resolve(undefined);
    return taking ??= (async () => {
      const cmd = command();
      let key: string | undefined;
      if (cmd) try { key = (await run(cmd)).trim(); } catch { /* none */ }
      held = key && KEY.test(key) ? { key, at: now() } : undefined;
      if (!held) missed = now(); else setTimeout(() => { if (held && now() - held.at >= HOUR / 6) held = undefined; }, HOUR / 6).unref();
      return held?.key;
    })().finally(() => { taking = undefined; });
  }

  /* what OpenRouter says */
  const ask = o.fetch ?? (async (path: string, key?: string): Promise<{ status: number; body: unknown }> => {
    const r = await fetch(`${ORIGIN}/v1/${path}`, { headers: { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, redirect: 'error', signal: AbortSignal.timeout(12_000) });
    const text = await r.text();
    let body: unknown; try { body = text.length < MAX_LIST ? JSON.parse(text) : undefined; } catch { /* something else */ }
    return { status: r.status, body };
  });
  let models: Kept[] = [], scale: ReturnType<typeof readScale> = [], listed = 0, tried = -Infinity, listing: Promise<void> | undefined;
  try { const k = obj(JSON.parse(readFileSync(listFile, 'utf8'))); if (Array.isArray(k?.models) && typeof k.at === 'number') { models = (k.models as unknown[]).filter((m): m is Kept => SLUG.test(String(obj(m)?.id)) && typeof obj(m)?.input === 'number' && typeof obj(m)?.output === 'number' && typeof obj(m)?.context === 'number'); listed = k.v === LIST ? k.at : 0; scale = (Array.isArray(k.scale) ? k.scale : []).flatMap(x => { const l = words(obj(x)?.label, 40), n = numOf(obj(x)?.score); return l && n ? [{ label: l, score: n }] : []; }); } } catch { /* asked for */ }
  const put = (file: string, v: string, mode = 0o600): void => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(`${file}.tmp`, v, { mode }); chmodSync(`${file}.tmp`, mode); renameSync(`${file}.tmp`, file); };
  function list(): Promise<void> {
    if (now() - listed < HOUR || (models.length && now() - tried < 60_000)) return Promise.resolve();
    tried = now();
    return listing ??= (async () => {
      const r = await ask('models').catch(() => undefined), got = r?.status === 200 ? readModels(r.body, now()) : [];
      if (!got.length) { log.warn('openrouter: its models could not be listed'); return; }
      models = got; scale = readScale(r!.body); listed = now();
      try { put(listFile, JSON.stringify({ v: LIST, at: listed, models, scale })); } catch (e) { log.warn('openrouter: the list of models was not saved', e); }
    })().finally(() => { listing = undefined; });
  }
  const find = (id: string): Kept | undefined => models.find(m => m.id === id);

  /* what ran here once */
  const sids = new Map<string, string>(), known = new Map<string, string>(), files = new Map<string, string>(); // session -> model, model -> its name, settings of one session -> model
  try {
    const k = obj(JSON.parse(readFileSync(memory, 'utf8')));
    for (const [s, m] of Object.entries(obj(k?.sids) ?? {})) if (typeof m === 'string') sids.set(s, m);
    for (const [m, l] of Object.entries(obj(k?.models) ?? {})) if (SLUG.test(m) && typeof l === 'string') known.set(m, l);
    for (const [f, m] of Object.entries(obj(k?.files) ?? {})) if (/^[0-9a-f]{12}$/.test(f) && typeof m === 'string' && SLUG.test(m)) files.set(f, m);
  } catch { /* nothing yet */ }
  function save(): void {
    for (const s of [...sids.keys()].slice(0, Math.max(0, sids.size - KEEP))) sids.delete(s);
    try { put(memory, JSON.stringify({ sids: Object.fromEntries(sids), models: Object.fromEntries([...known].slice(-KEEP)), files: Object.fromEntries([...files].slice(-2 * KEEP)) })); } catch (e) { log.warn('openrouter: what runs there could not be remembered', e); }
  }
  const isModel = (id: string | undefined): boolean => id !== undefined && SLUG.test(id.trim()) && (known.has(id.trim()) || !!find(id.trim()));
  const label = (id: string): string | undefined => find(id)?.label ?? known.get(id);

  /* its files */
  const pathOf = (model: string, own: string | undefined): string => join(dir, own ? `s-${own}.json` : fileName(model)), promptOfFile = (path: string): string => path.replace(/json$/, 'md');
  function write(model: string, own: string | undefined): string | undefined {
    const key = command(), m = find(model), path = pathOf(model, own);
    if (!key) return 'This machine has no command that prints an OpenRouter key.';
    let context = m?.context, output = m?.most, blind = m?.blind === true;
    if (!m) try { const was = obj(JSON.parse(readFileSync(path, 'utf8'))), e = obj(was?.env), deny = obj(was?.permissions)?.deny; blind = Array.isArray(deny) && deny.includes(PICTURES[0]); context = numOf(e?.CLAUDE_CODE_MAX_CONTEXT_TOKENS); output = numOf(e?.CLAUDE_CODE_MAX_OUTPUT_TOKENS); } catch { /* the least, then */ }
    try {
      for (const [file, text, mode] of [[path, `${JSON.stringify(settingsOf(model, { key, dir, ...(context ? { context } : {}), ...(output ? { output } : {}), ...(blind ? { blind } : {}) }), null, 1)}\n`, 0o600], [join(dir, 'run'), RUN, 0o700], [promptOfFile(path), PROMPT, 0o600]] as const) {
        let same = false;
        try { same = readFileSync(file, 'utf8') === text && (statSync(file).mode & 0o777) === mode; } catch { /* not there */ }
        if (!same) put(file, text, mode);
      }
    } catch { return 'Its settings could not be written.'; }
    return undefined;
  }
  const fileIn = (f: LocalFlags | undefined): string | undefined => (f?.settings && !f.settings.trimStart().startsWith('{') ? ownFile(f.settings, dir) : undefined);
  function modelIn(f: LocalFlags | undefined): string | undefined {
    const own = fileIn(f);
    if (!own) return f?.settings && !f.settings.trimStart().startsWith('{') ? modelOfFile(f.settings, dir) : undefined;
    if (!files.has(own)) try { const m = obj(obj(JSON.parse(readFileSync(pathOf('', own), 'utf8')))?.env)?.ANTHROPIC_MODEL; if (typeof m === 'string' && SLUG.test(m)) { files.set(own, m); save(); } } catch { /* it has to be told anew */ }
    return files.get(own);
  }
  /** What was made for a start that never was. */
  function tidy(): void {
    try { for (const f of readdirSync(dir)) { const own = /^s-([0-9a-f]{12})\.(?:json|md)$/.exec(f)?.[1]; if (own && !files.has(own) && now() - statSync(join(dir, f)).mtimeMs > 24 * HOUR) rmSync(join(dir, f), { force: true }); } } catch { /* nothing there yet */ }
  }
  const NO_KEY = 'This machine can’t get its OpenRouter key right now.';
  /** The file is made anew before each use, so that it is what it has to be. */
  async function check(f: LocalFlags, how: { relay?: boolean } = {}): Promise<string | undefined> {
    const m = modelIn(f);
    if (!m) return 'It was started with other settings.';
    if (!f.bare) return 'It was started without --bare, so it could use your Claude account.';
    if (!fileIn(f) && f.model !== undefined && f.model !== m) return 'It was started for another model than its settings are for.';
    const why = write(m, fileIn(f));
    return why ?? (how.relay && !await take() ? NO_KEY : undefined);
  }

  const seen = new Map<string, LocalFlags | undefined>(), trapped = new Map<string, string>();
  let kept: { at: Ms; s: Omit<RouterStatus, 'models' | 'listedAt' | 'scale'> } | undefined, looking: Promise<Omit<RouterStatus, 'models' | 'listedAt' | 'scale'>> | undefined;
  const look = (): Promise<Omit<RouterStatus, 'models' | 'listedAt' | 'scale'>> => looking ??= (async () => {
    const key = await take(true), at = now();
    if (!key) return { state: 'no-key' as const, at };
    const [k, c] = await Promise.all(['key', 'credits'].map(p => ask(p, key).catch(() => undefined)));
    if (!k || k.status >= 500) return { state: 'late' as const, at };
    if (k.status !== 200) return { state: 'bad-key' as const, at };
    const d = obj(obj(k.body)?.data), b = obj(d?.effective_budget), limit = numOf(b?.limit_usd) ?? numOf(d?.limit), left = numOf(b?.remaining_usd) ?? numOf(d?.limit_remaining), resets = typeof b?.resets_at === 'string' ? Date.parse(b.resets_at) : NaN, per = PER[String(b?.reset_interval ?? d?.limit_reset)] ?? 'total';
    const credits = c?.status === 200 ? obj(obj(c.body)?.data) : undefined, bought = numOf(credits?.total_credits), used = numOf(credits?.total_usage), today = numOf(d?.usage_daily), week = numOf(d?.usage_weekly);
    return { state: 'ready' as const, at, ...(limit !== undefined && left !== undefined ? { budget: { limit, left, per, ...(Number.isFinite(resets) ? { resets } : {}) } } : {}), ...(bought !== undefined && used !== undefined ? { credit: Math.max(0, Math.round((bought - used) * 1e4) / 1e4) } : {}), ...(today !== undefined ? { today } : {}), ...(week !== undefined ? { week } : {}) };
  })().then(s => { kept = { at: now(), s }; return s; }).finally(() => { looking = undefined; });

  return {
    isModel, check, label, flagsOf: sid => seen.get(sid), has: sid => seen.has(sid) || sids.has(sid) || trapped.has(sid), owns: f => fileIn(f) !== undefined || modelIn(f) !== undefined,
    modelOf: sid => modelIn(seen.get(sid)) ?? sids.get(sid), stop() { held = undefined; },
    async available() {
      const got = take().then(k => !!k);
      let timer: NodeJS.Timeout | undefined;
      const soon = new Promise<boolean>(r => { timer = setTimeout(() => r(!!held), 2500); });
      try { return await Promise.race([got, soon]); } finally { clearTimeout(timer); }
    },
    async status(fresh = false) {
      if (!command()) return undefined;
      const [s] = await Promise.all([!fresh && kept && now() - kept.at < 30_000 ? kept.s : look(), list()]);
      return { ...s, models: models.map(({ most: _, ...m }) => m), ...(listed ? { listedAt: listed } : {}), ...(scale.length ? { scale } : {}) };
    },
    async launch(model, effort) {
      if (!models.length) await list();
      if (!SLUG.test(model) || !find(model)) return 'OpenRouter does not list that model here.';
      const own = randomBytes(6).toString('hex'), why = write(model, own), path = pathOf(model, own);
      if (why) return why;
      if (!await take()) return NO_KEY;
      files.set(own, model); save(); tidy();
      const at = effortFor(find(model)!.efforts, effort);
      return { args: ['--bare', '--setting-sources', 'user', '--strict-mcp-config', '--permission-mode', 'manual', '--model', model, ...(at ? ['--effort', at] : []), '--append-system-prompt-file', promptOfFile(path)], settings: path };
    },
    canSwap: sid => !!seen.get(sid)?.bare && fileIn(seen.get(sid)) !== undefined,
    async swap(sid, model) {
      const own = fileIn(seen.get(sid)), was = own && modelIn(seen.get(sid)), mine = sids.get(sid);
      if (!own || !seen.get(sid)?.bare) return 'It was started in another way.';
      if (!models.length) await list();
      if (!SLUG.test(model) || !find(model)) return 'OpenRouter does not list that model here.';
      if (!await take()) return NO_KEY;
      const set = (m: string): string | undefined => { const why = write(m, own); if (!why) { files.set(own, m); sids.set(sid, m); known.set(m, label(m) ?? m); save(); } return why; };
      return set(model) ?? ((): void => { if (was) set(was); if (mine) sids.set(sid, mine); });
    },
    see({ sid, flags, models: answered }) {
      const m = modelIn(flags), mine = m !== undefined;
      if (!mine && !sids.has(sid) && !answered.some(isModel)) {
        seen.delete(sid);
        if (isModel(flags?.model)) trapped.set(sid, flags!.model!); else trapped.delete(sid);
        return undefined;
      }
      trapped.delete(sid);
      seen.set(sid, flags);
      const was = sids.get(sid), is = m ?? was ?? answered.find(isModel)!.trim(), news = [is, ...answered].filter(x => SLUG.test(x) && known.get(x) !== (label(x) ?? x));
      if (was !== is || news.length) { for (const x of news) known.set(x, label(x) ?? x); sids.delete(sid); sids.set(sid, is); save(); }
      return { context: Math.min(find(is)?.context ?? MAX_CONTEXT, MAX_CONTEXT), via: OPENROUTER, model: is, ...(fileIn(flags) && flags?.bare ? { swap: true as const } : {}) };
    },
    async refuse(sid, use) {
      const asks = trapped.get(sid);
      if (asks && use !== 'attach') return `This session asks Anthropic for ${asks}, which is a model at OpenRouter. Start an OpenRouter session instead.`;
      if (!seen.has(sid) && !sids.has(sid)) return undefined;
      if (use === 'background') return 'This session ran at OpenRouter. Continued like this it would run on your Claude account, so the deck does not do that.';
      if (use === 'send') return undefined;
      const flags = seen.get(sid), why = flags ? await check(flags, { relay: use !== 'attach' }) : 'How it was started is not known any more.';
      return why && `This OpenRouter session cannot go on safely. ${why}`;
    },
    blind(sid) { const m = find(modelIn(seen.get(sid)) ?? sids.get(sid) ?? ''); return m?.blind ? m.label : undefined; },
    async unfit(sid, model) {
      if (!models.length) await list();
      const m = find(model);
      if (!m?.blind || !await o.pictures?.(sid).catch(() => false)) return undefined;
      return `There are pictures in this conversation, and ${m.label} takes only text: every request would fail. Send /compact first, which leaves them out, or choose another model.`;
    },
    price(id, t) {
      const m = find(id);
      return m && (t.input * m.input + t.output * m.output + t.cacheRead * (m.cache ?? m.input) + t.cacheWrite * (m.write ?? m.input)) / 1e6;
    },
  };
}

/** Both kinds of session that do not run with the person's account, as one. */
export function withOpenRouter(local: Local, or: OpenRouter): Local {
  return {
    ...local,
    see: x => or.see(x) ?? local.see(x),
    isModel: id => or.isModel(id) || local.isModel(id),
    check: (f, how) => (or.owns(f) ? or.check(f, how) : local.check(f, how)),
    flagsOf: sid => (or.has(sid) ? or.flagsOf(sid) : local.flagsOf(sid)),
    refuse: (sid, use) => (or.has(sid) ? or.refuse(sid, use) : local.refuse(sid, use)),
  };
}

export function registerOpenRouter(router: Router, or: Pick<OpenRouter, 'status'>): void {
  router.on('GET', 'openrouter', async c => {
    const s = await or.status(c.query.get('fresh') === '1');
    if (!s) throw new HttpError(404, 'no-openrouter', 'No OpenRouter key is set up here.');
    return s;
  });
}
