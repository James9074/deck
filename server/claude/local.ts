// Sessions on a model of this machine: Claude Code started with a settings file of its own that sends its requests to a relay here, and
// nowhere else. They must never go on with the person's Claude account, so before the deck starts or wakes one it looks at what it would
// start with. It can only guard its own ways: `claude attach` typed in a shell, or Claude's daemon by itself, do not ask it (--bare is what
// protects there: with it Claude reads no login).
//
//   <config>/local.json, written by whoever set the relay up. docs/local.md says what is in it. Nothing of it comes from a browser.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { isAbsolute, join, normalize } from 'node:path';
import type { LocalModel, LocalState, LocalStatus } from '../../shared/types.ts';
import { HttpError, type Config, type Log, type Router } from '../services.ts';
import { childEnv } from './env.ts';

export const BACKEND = 'local';
export interface LocalProfile {
  label: string; settings: string; relay: string /* its origin */; context: number; names: string[] /* the models it answers as */;
  args: string[] /* what it is always started with */; cwd?: string; models: (LocalModel & { name: string /* as the relay calls it */ })[];
  start?: string[] /* the one command that starts its relay */;
}
/** What every session of a kind is started with. */
export type Started = Pick<LocalProfile, 'args' | 'settings'>;
/** What a session was started with, as Claude's daemon keeps it. */
export interface LocalFlags { settings?: string; bare?: boolean; model?: string }
export type LocalUse = 'attach' | 'send' | 'wake' | 'respawn' | 'background';

export interface Local {
  profile(): LocalProfile | undefined;
  /** Asked for every session of the list. Says what is special about one that runs here. */
  see(s: { sid: string; flags?: LocalFlags; models: readonly string[] /* that answered in it */ }): { context?: number; label?: string; via?: 'openrouter'; model?: string /* it is on now, whoever answered last */; swap?: true } | undefined;
  /** A name that only a relay here answers to. */
  isModel(id: string | undefined): boolean;
  /** Why this may not be done with a session; undefined when it may. */
  refuse(sid: string, use: LocalUse): Promise<string | undefined>;
  /** What a local session was started with, when that is known. */
  flagsOf(sid: string): LocalFlags | undefined;
  /** Why a session may not be started with this. */
  check(f: LocalFlags, o?: { relay?: boolean }): Promise<string | undefined>;
  /** How the relay is doing; a moment old at most. Undefined without a profile. */
  status(): Promise<LocalStatus | undefined>;
  /** Another model, for every local session here. Says why not; what takes long goes on, and the status says how. */
  swap(id: string): Promise<string | undefined>;
  /** Starts the relay, by the one command the profile has for it. Says why not. */
  startRelay(): Promise<string | undefined>;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']), MAX_FILE = 256 << 10, RECHECK_MS = 5000, KEEP = 500;
const CLAUDES = /claude|^(?:opus|sonnet|haiku|fable|mythos|default|best|opusplan)(?:\[|$)/i, NAME = /^[A-Za-z0-9][\w.:@/-]{0,119}$/;
const asObject = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const word = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
function pathOf(v: unknown, home: string): string | undefined {
  const s = word(v), p = s?.startsWith('~/') ? join(home, s.slice(2)) : s;
  return p && isAbsolute(p) && !/[\u0000-\u001f\u007f]/.test(p) ? normalize(p) : undefined;
}
/** http, this machine, a port: anything else is not a relay here. */
export function relayOrigin(v: unknown): string | undefined {
  let u: URL;
  try { u = new URL(word(v) ?? ''); } catch { return undefined; }
  return u.protocol === 'http:' && LOOPBACK.has(u.hostname) && u.port && !u.username && !u.password ? u.origin : undefined;
}
/** A name that could be one of Claude's is never taken for one of this machine's. */
const ownName = (id: string | undefined): id is string => id !== undefined && NAME.test(id) && !CLAUDES.test(id);
const bareName = (id: string): string => id.trim().replace(/\[[^\]]*\]$/, '');

/** What a local session may be started with, and how many values each takes. Nothing that gives a permission, and nothing that says where it goes. */
const FLAGS: Record<string, 0 | 1> = { '--bare': 0, '--strict-mcp-config': 0, '--disable-slash-commands': 0, '--tools': 1, '--permission-mode': 1, '--mcp-config': 1, '--model': 1, '--system-prompt-file': 1, '--append-system-prompt-file': 1, '--disallowed-tools': 1, '--disallowedTools': 1 };
const ASKING = new Set(['manual', 'default', 'plan']);
/** What is wrong with these arguments. */
function wrongArgs(args: readonly string[]): string | undefined {
  const has = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!, n = Object.hasOwn(FLAGS, a) ? FLAGS[a] : undefined;
    if (n === undefined || has.has(a)) return `has ${JSON.stringify(a.slice(0, 40))}${n === undefined ? ', which a local session is not started with' : ' twice'}`;
    const v = n ? args[++i] : '';
    if (v === undefined || (n && (!v.trim() || v.startsWith('-')))) return `has no value for ${a}`;
    has.set(a, v);
  }
  if (!has.has('--bare')) return 'does not have --bare';
  if (!ASKING.has(has.get('--permission-mode') ?? '')) return 'does not have --permission-mode manual';
  return has.has('--model') && !ownName(has.get('--model')) ? 'asks for a model of Claude' : undefined;
}
const ID = /^[a-z0-9][\w.-]{0,39}$/i;
const text = (v: unknown, max: number): string | undefined => word(v)?.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, max);

/** The profile, or what is wrong with it. */
export function parseProfile(v: unknown, home: string): LocalProfile | string {
  const r = asObject(v), settings = pathOf(r?.settings, home), relay = relayOrigin(r?.relay), context = r?.context;
  if (!r) return 'it is not an object';
  if (!settings) return '"settings" is not an absolute path';
  if (!relay) return '"relay" is not an address of this machine such as http://127.0.0.1:12340';
  if (typeof context !== 'number' || !Number.isInteger(context) || context < 1024 || context > 10_000_000) return '"context" is not a number of tokens';
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const models = (Array.isArray(r.models) ? r.models : []).map(asObject).flatMap((m): LocalProfile['models'] => {
    const id = word(m?.id), name = word(m?.name), note = text(m?.note, 60);
    return id && name && ID.test(id) ? [{ id, name, label: text(m?.label, 40) ?? name, ...(note ? { note } : {}) }] : [];
  });
  const names = [...new Set([...strings(r.names), ...models.map(m => m.name)])], args = strings(r.args), bad = args.length ? wrongArgs(args) : undefined, cwd = r.cwd === undefined ? undefined : pathOf(r.cwd, home);
  if (names.some(n => !ownName(n))) return '"names" or "models" has one that could be a model of Claude';
  if (bad) return `"args" ${bad}`;
  if (r.cwd !== undefined && !cwd) return '"cwd" is not an absolute path';
  const start = strings(r.start), first = start.length ? pathOf(start[0], home) : undefined;
  if (r.start !== undefined && (!first || start.length > 8 || start.some(x => !x || /[\u0000-\u001f\u007f]/.test(x)))) return '"start" is not a command with an absolute path';
  return { label: text(r.label, 40) ?? 'Local', settings, relay, context, names, args, models, ...(cwd ? { cwd } : {}), ...(first ? { start: [first, ...start.slice(1)] } : {}) };
}

/** The mode without questions can then be chosen in the session; it begins with the one that asks. Claude takes it only where its warning was accepted once. */
const RIP = '--allow-dangerously-skip-permissions';
export const WARNING = /requires accepting the disclaimer first/i;
/** The same, as a copy of a session with its conversation. Options make it a copy (measured 2.1.332). It asks nothing, unless it is to begin in another mode. */
export const againArgs = (p: Started, sid: string, name: string, prompt = '', o: { mode?: string; rip?: boolean } = {}): string[] => ['--bg', '--resume', sid, ...p.args.map((a, i) => (p.args[i - 1] === '--permission-mode' ? o.mode ?? 'bypassPermissions' : a)), ...(o.rip === false ? [] : [RIP]), '--settings', p.settings, ...(name ? ['--name', name] : []), ...(prompt ? ['--', prompt] : [])];
/** The whole command of a local session. The prompt is one element after `--`, and only these two come from a browser. */
export const localArgs = (p: Started, o: { name?: string; prompt: string; rip?: boolean }): string[] => ['--bg', ...p.args, ...(o.rip ? [RIP] : []), '--settings', p.settings, ...(o.name ? ['--name', o.name] : []), ...(o.prompt ? ['--', o.prompt] : [])];
/** For the command that starts it: its settings say the same to the session itself. */
export const LOCAL_ENV: Record<string, string> = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1' };

/** What the relay says about itself. */
export function readStatus(v: unknown, p: LocalProfile, at: number): LocalStatus {
  const r = asObject(v), name = text(r?.chosen, 80), mine = p.models.find(m => m.name === name), loaded = asObject(r?.loaded), job = text(r?.gpu_job, 60), says = text(r?.error, 200);
  const here = !!name && !!loaded && Object.hasOwn(loaded, name), state: LocalState = r?.swapping === true ? 'loading' : here ? 'ready' : says ? 'no-server' : job ? 'job' : 'unloaded';
  return {
    label: p.label, state, at, models: p.models.map(({ name: _, ...m }) => m), ...(name ? { chosen: mine?.id ?? name, chosenLabel: mine?.label ?? name } : {}),
    ...(job ? { job } : {}), ...(typeof r?.in_flight === 'number' && r.in_flight > 0 ? { inFlight: Math.floor(r.in_flight) } : {}), ...(says ? { says } : {}),
  };
}

export interface LocalOptions { now?: () => number; relayMs?: number; recheckMs?: number; statusMs?: number /* the relay asks the model server first, which may take this long to say nothing */; soonMs?: number /* a change that is refused is refused at once */; swapMs?: number /* it waits for the replies in progress */; startMs?: number; pollMs?: number }

export function createLocal(config: Pick<Config, 'configDir' | 'dataDir' | 'home'>, log: Log, o: LocalOptions = {}): Local {
  const now = o.now ?? Date.now, recheck = o.recheckMs ?? RECHECK_MS, file = join(config.configDir, 'local.json'), memory = join(config.dataDir, 'local-sessions.json');
  const tilde = (p: string): string => (p.startsWith(`${config.home}/`) ? `~${p.slice(config.home.length)}` : p);
  const filePath = (f: LocalFlags | undefined): string | undefined => (f?.settings && !f.settings.trimStart().startsWith('{') ? pathOf(f.settings, config.home) : undefined);

  let profile: LocalProfile | undefined, stamp = '', lookedAt = -Infinity;
  function current(): LocalProfile | undefined {
    if (now() - lookedAt < recheck) return profile;
    lookedAt = now();
    let text = '';
    try {
      const st = statSync(file), s = `${st.size}:${st.mtimeMs}:${st.ino}`;
      if (s === stamp) return profile;
      stamp = s;
      text = st.size < MAX_FILE ? readFileSync(file, 'utf8') : '';
    } catch { stamp = ''; return profile = undefined; }
    let p: LocalProfile | string;
    try { p = parseProfile(JSON.parse(text), config.home); } catch { p = 'it cannot be read'; }
    if (typeof p === 'string') log.warn(`local: ${file} is not used: ${p}`);
    return profile = typeof p === 'string' ? undefined : p;
  }

  /* What ran here once: also when Claude has forgotten how a session was started, it must not go on as any other. */
  const sids = new Set<string>(), models = new Set<string>();
  try {
    const k = asObject(JSON.parse(readFileSync(memory, 'utf8')));
    for (const s of Array.isArray(k?.sids) ? k.sids : []) if (typeof s === 'string') sids.add(s);
    for (const m of Array.isArray(k?.models) ? k.models : []) if (typeof m === 'string' && ownName(m)) models.add(m);
  } catch { /* nothing yet */ }
  function save(): void {
    for (const s of [...sids].slice(0, Math.max(0, sids.size - KEEP))) sids.delete(s);
    try {
      mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(`${memory}.tmp`, JSON.stringify({ sids: [...sids], models: [...models].slice(-KEEP) }), { mode: 0o600 });
      renameSync(`${memory}.tmp`, memory);
    } catch (e) { log.warn('local: what runs here could not be remembered', e); }
  }
  const isModel = (id: string | undefined): boolean => { const m = id === undefined ? undefined : bareName(id); return ownName(m) && (models.has(m) || !!current()?.names.includes(m)); };

  /** The size of its context as its settings file has it, a moment old at most. */
  const sizes = new Map<string, { at: number; context?: number }>();
  function contextOf(path: string | undefined): number | undefined {
    const p = current();
    if (p && (path === undefined || path === p.settings)) return p.context;
    if (path === undefined) return undefined;
    const hit = sizes.get(path);
    if (hit && now() - hit.at < recheck) return hit.context;
    let n = NaN;
    try { if (statSync(path).size < MAX_FILE) n = Number(asObject(asObject(JSON.parse(readFileSync(path, 'utf8')))?.env)?.CLAUDE_CODE_MAX_CONTEXT_TOKENS); } catch { /* gone, or broken */ }
    const context = Number.isInteger(n) && n >= 1024 ? n : undefined;
    if (sizes.size > 50) sizes.clear();
    sizes.set(path, { at: now(), ...(context ? { context } : {}) });
    return context;
  }

  const seen = new Map<string, LocalFlags | undefined>(), trapped = new Map<string, string>();

  /** Asks the relay itself, as nobody else would: no browser's headers, no proxy, no redirect. */
  type Said = { code: number; body?: Record<string, unknown> } | 'late' | 'down';
  const relaySays = (origin: string, ms: number, post?: Record<string, string>): Promise<Said> => new Promise(resolve => {
    const u = new URL(post ? '/local/swap' : '/local/status', origin), sent = post && JSON.stringify(post), timer = setTimeout(() => req.destroy(new Error('late')), ms);
    const done = (x: Said): void => { clearTimeout(timer); resolve(x); };
    const req = request({ host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port, path: u.pathname, method: post ? 'POST' : 'GET', agent: false, headers: { accept: 'application/json', ...(sent ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(sent)), 'x-local-model': '1' } : {}) } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { if (body.length < 64 << 10) body += d; });
      res.on('end', () => { let v: unknown; try { v = JSON.parse(body); } catch { /* something else */ } const b = asObject(v); done({ code: res.statusCode ?? 0, ...(b ? { body: b } : {}) }); });
      res.on('error', () => done('late'));
    });
    req.on('error', e => done(e.message === 'late' ? 'late' : 'down'));
    req.end(sent);
  });
  async function relayAnswers(origin: string, strict: boolean): Promise<string | undefined> {
    const at = new URL(origin).host, r = await relaySays(origin, o.relayMs ?? 2500);
    if (r === 'late') return `The local relay at ${at} did not answer.`;
    if (r === 'down') return `The local relay is not running (${at}).`;
    return !strict || (r.code === 200 && word(r.body?.chosen)) ? undefined : `Something else than the local relay answers at ${at}.`;
  }
  let last: LocalStatus | undefined, asking: Promise<LocalStatus> | undefined, swapping: { to: string; label: string } | undefined, failed: string | undefined, starting: Promise<string | undefined> | undefined;
  async function status(): Promise<LocalStatus | undefined> {
    const p = current();
    if (!p) return last = undefined;
    /** What is under way from here, beside what the relay says. */
    const dressed = (s: LocalStatus): LocalStatus => ({ ...s, ...(swapping ? { state: s.state === 'no-relay' || s.state === 'late' ? s.state : 'loading' as const, to: swapping.label } : {}), ...(failed ? { failed } : {}), ...(p.start ? { canStart: true as const } : {}) });
    if (last && now() - last.at < 2000) return dressed(last);
    return dressed(await (asking ??= (async (): Promise<LocalStatus> => {
      const r = await relaySays(p.relay, o.statusMs ?? 13_000), none = (state: LocalState): LocalStatus => ({ ...readStatus({}, p, now()), state });
      return last = r === 'late' ? none('late') : r === 'down' ? none('no-relay') : r.code === 200 && r.body ? readStatus(r.body, p, now()) : { ...none('no-relay'), says: 'Something else answers at its address' };
    })().finally(() => { asking = undefined; })));
  }
  async function swap(id: string): Promise<string | undefined> {
    const p = current(), m = p?.models.find(x => x.id === id);
    if (!p || !m) return 'This machine has no such model.';
    if (swapping) return swapping.to === id ? undefined : `${swapping.label} is being loaded. Wait until it is done.`;
    swapping = { to: id, label: m.label }; failed = undefined;
    const done = relaySays(p.relay, o.swapMs ?? 600_000, { model: id }).then(r => {
      const why = r === 'down' ? 'The relay to the model is not running.' : r === 'late' ? 'It took too long.' : r.code === 200 ? undefined : text(r.body?.error, 200) ?? text(asObject(r.body?.error)?.message, 200) ?? `The relay refused it (${r.code}).`;
      swapping = undefined; last = undefined; failed = why && `${m.label} was not loaded. ${why}`;
      log.info(`local: another model was asked for${why ? ', and refused' : ''}`);
      return why;
    });
    let timer: NodeJS.Timeout | undefined;
    const why = await Promise.race([done, new Promise<undefined>(r => { timer = setTimeout(() => r(undefined), o.soonMs ?? 2500); })]);
    clearTimeout(timer);
    if (why) failed = undefined; // it is said right now
    return why;
  }
  function startRelay(): Promise<string | undefined> {
    const p = current(), cmd = p?.start;
    if (!p || !cmd) return Promise.resolve('This machine has no command for that.');
    return starting ??= (async (): Promise<string | undefined> => {
      if (await relayAnswers(p.relay, true) === undefined) return undefined;
      const env = Object.fromEntries(Object.entries(childEnv(process.env, { home: config.home })).filter(([k]) => !/^(?:CLAUDE|ANTHROPIC)/.test(k)));
      let itsWord: string | undefined; // the command's last one
      const why = await new Promise<string | undefined>(resolve => {
        const c = spawn(cmd[0]!, cmd.slice(1), { cwd: config.home, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }); // its own group: it outlives this server
        let said = '', over = false;
        const end = (x: string | undefined): void => { if (over) return; over = true; clearTimeout(timer); c.stdout?.destroy(); c.stderr?.destroy(); c.unref(); resolve(x); };
        const timer = setTimeout(() => end(undefined), o.startMs ?? 15_000); // one that stays in the foreground: whether it answers counts
        for (const x of [c.stdout, c.stderr]) x?.setEncoding('utf8').on('data', (d: string) => { if (said.length < 4096) said += d; });
        c.on('error', e => end((e as NodeJS.ErrnoException).code === 'ENOENT' ? `${tilde(cmd[0]!)} is not there.` : 'Its command could not be run.'));
        c.on('exit', code => { itsWord = text(said.trim().split('\n').at(-1), 200); end(code === 0 ? undefined : itsWord ?? `Its command ended with code ${code}.`); });
      });
      log.info(`local: the relay was started${why ? ', and that failed' : ''}`);
      last = undefined;
      if (why) return why;
      for (let i = 0; i < 10; i++) { if (await relayAnswers(p.relay, true) === undefined) return undefined; await new Promise(r => setTimeout(r, o.pollMs ?? 300)); }
      return itsWord && /fail|error/i.test(itsWord) ? itsWord : 'It was started, and does not answer yet.'; // its exit code need not say so
    })().finally(() => { starting = undefined; });
  }

  async function check(f: LocalFlags, how: { relay?: boolean } = {}): Promise<string | undefined> {
    const path = filePath(f), p = current();
    if (!path) return 'It was started without a settings file of its own.';
    if (!f.bare) return 'It was started without --bare, so it could use your Claude account.';
    const where = tilde(path);
    let all: Record<string, unknown> | undefined;
    try {
      const st = await stat(path);
      if (!st.isFile() || st.size > MAX_FILE) return `${where} is not a settings file.`;
      all = asObject(JSON.parse(await readFile(path, 'utf8')));
    } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? `Its settings file is gone: ${where}` : `Its settings file cannot be read: ${where}`; }
    const env = asObject(all?.env), relay = relayOrigin(env?.ANTHROPIC_BASE_URL);
    if (!relay || (p && path === p.settings && relay !== p.relay)) return `${where} does not send its requests to the local relay.`;
    // Without one, --bare sends the key that Claude's daemon was started with, also beside a helper or a token (measured 2.1.332).
    const own = word(env?.ANTHROPIC_API_KEY);
    if (!own) return `${where} has no ANTHROPIC_API_KEY of its own, so a real one could be sent instead.`;
    if (/^sk-ant-/i.test(own)) return `${where} holds a real key. It needs a word that is none.`;
    const on = (k: string): boolean => /^(?:1|true|yes|on)$/i.test(String(env?.[k] ?? ''));
    if (!on('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC') || !on('DISABLE_TELEMETRY')) return `${where} does not turn off Claude’s other connections.`;
    return how.relay ? relayAnswers(relay, !!p && relay === p.relay) : undefined;
  }

  return {
    profile: current, isModel, check, status, swap, startRelay, flagsOf: sid => seen.get(sid),
    see({ sid, flags, models: answered }) {
      const path = filePath(flags), own = path !== undefined && (!!flags?.bare || path === current()?.settings);
      if (!own && !sids.has(sid) && !answered.some(isModel)) {
        seen.delete(sid);
        if (isModel(flags?.model)) trapped.set(sid, flags!.model!); else trapped.delete(sid);
        return undefined;
      }
      trapped.delete(sid);
      seen.set(sid, flags);
      const news = [...answered, ...(own && flags?.model ? [flags.model] : [])].map(bareName).filter(m => ownName(m) && !models.has(m));
      if (news.length || !sids.has(sid)) { for (const m of news) models.add(m); sids.add(sid); save(); }
      const context = contextOf(path), label = current()?.label;
      return { ...(context ? { context } : {}), ...(label ? { label } : {}) };
    },
    async refuse(sid, use) {
      const asks = trapped.get(sid);
      if (asks && use !== 'attach') return `This session asks Anthropic for ${asks}, which is a model of this machine. Start a Local session instead.`;
      if (!seen.has(sid) && !sids.has(sid)) return undefined;
      if (use === 'background') return 'This session ran on the local model. Continued like this it would run on your Claude account, so the deck does not do that.';
      if (use === 'send') return undefined; // while it runs; a message that wakes it is asked about as that
      const flags = seen.get(sid), why = flags ? await check(flags, { relay: use !== 'attach' }) : 'How it was started is not known any more.';
      return why && `This local session cannot go on safely. ${why}`;
    },
  };
}

export function registerLocal(router: Router, local: Pick<Local, 'status' | 'swap' | 'startRelay'>): void {
  const now = async (): Promise<LocalStatus> => {
    const s = await local.status();
    if (!s) throw new HttpError(404, 'no-local', 'No model of this machine is set up here.');
    return s;
  };
  const did = async (why: string | undefined): Promise<LocalStatus> => { if (why) throw new HttpError(409, 'not-done', why); return now(); };
  router.on('GET', 'local', now);
  router.on('POST', 'local/swap', async c => {
    const id = (await c.json<{ model?: unknown } | null>())?.model;
    if (typeof id !== 'string' || !ID.test(id)) throw new HttpError(400, 'bad-request', 'The model is not valid.');
    await now();
    return did(await local.swap(id));
  });
  router.on('POST', 'local/start', async () => { await now(); return did(await local.startRelay()); });
}
