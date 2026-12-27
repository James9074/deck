// Starting, stopping, restarting, removing and backgrounding sessions, all through the public `claude` command.
// Nothing here goes through a shell. Claude's question about a folder is answered only for a request that says so (trust.ts); else the folder
// is reported, and the person answers Claude in a terminal.

import { spawn as spawnProcess } from 'node:child_process';
import { mkdir, open, readFile, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { sanitizePaste } from '../../shared/composer.ts';
import type { ModelRef, Ms, SessionSummary, SpawnOptions, SpawnRequest, SpawnResult } from '../../shared/types.ts';
import { asBefore } from '../heap.ts';
import { createOnce } from '../once.ts';
import type { Once } from '../once.ts';
import { HttpError } from '../services.ts';
import type { Config, Log, RegistryService, Router, Services, SpawnService } from '../services.ts';
import { childEnv, resolveBin } from './env.ts';
import { againArgs, BACKEND, LOCAL_ENV, localArgs, WARNING, type Local, type Started } from './local.ts';
import { baseModelId } from './models.ts';
import { OPENROUTER, ROUTER_LABEL, type OpenRouter } from './openrouter.ts';
import { createAsk, type Ask } from './trust.ts';

export interface RunResult { code: number | null; stdout: string; stderr: string; error?: string }
export type Run = (args: string[], o: { cwd: string; timeoutMs: number; env?: Record<string, string> /* in place of what could lead elsewhere */ }) => Promise<RunResult>;

export interface SpawnServiceOptions { local?: Pick<Local, 'isModel' | 'refuse' | 'profile' | 'check' | 'flagsOf'>; router?: Pick<OpenRouter, 'available' | 'launch' | 'modelOf' | 'canSwap' | 'swap' | 'unfit'>; copied?: (from: string, to: string) => unknown; quick?: (sid: string, text: string) => boolean /* on the front page now */; run?: Run; ask?: Ask; resolveMs?: number; resolveTries?: number; defaults?: () => SpawnOptions['defaults'] }

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const PERMISSION_MODES = [
  { id: 'manual', label: 'Manual' }, { id: 'acceptEdits', label: 'Accept edits' }, { id: 'plan', label: 'Plan' }, { id: 'auto', label: 'Auto' },
  { id: 'dontAsk', label: "Don't ask" }, { id: 'bypassPermissions', label: 'Bypass permissions' },
];
const ALIASES: ModelRef[] = ['opus', 'sonnet', 'haiku', 'fable'].map(id => ({ id, label: id[0]!.toUpperCase() + id.slice(1) }));

const SHORT_ID = /^[0-9a-f]{8}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const WORD = /^[A-Za-z0-9][\w.:@/[\]-]{0,119}$/; // model, effort, mode, agent: never a flag
const MAX_PROMPT = 100_000; // bytes; Linux allows 128 KiB for one argument
const MAX_DIRS = 60, MAX_MODELS = 24;
const UNTRUSTED = /not trusted/i, HOME_ASKS = /home directory is trusted one session at a time/i, SAVED = /Your message is saved and will be delivered/;

/* ----------------------------------------------------------------- service */

export function createSpawn(config: Config, log: Log, registry: RegistryService, o: SpawnServiceOptions = {}): SpawnService {
  const run = o.run ?? runClaude(config), ask = o.ask ?? createAsk(config, saysStarted);
  const cwdCache = new Map<string, { key: string; cwd: string | undefined }>();
  const acting = new Set<string>();
  // Where sessions start unless another folder is picked. Not the home folder, which Claude asks about at each start.
  const first = config.startDir ?? join(config.home, 'dev');

  async function options(): Promise<SpawnOptions> {
    const hasKey = o.router?.available().catch(() => false);
    const used = new Map<string, Ms>();
    const add = (path: string, t: Ms): void => {
      const p = workFolder(path);
      if (p && !isScratch(p, config.home) && t >= (used.get(p) ?? 0)) used.set(p, t);
    };
    for (const s of registry.list()) add(s.cwd, s.updatedAt);
    await Promise.all((await projectFiles(config.claudeDir)).map(async f => {
      const key = `${f.mtime}:${f.size}`, known = cwdCache.get(f.path);
      const cwd = known?.key === key ? known.cwd : await cwdOf(f.path, f.size).catch(() => undefined);
      if (known?.key !== key) cwdCache.set(f.path, { key, cwd });
      if (cwd) add(cwd, f.mtime);
    }));
    const trust = await readTrust(join(dirname(config.claudeDir), '.claude.json'));
    const sorted = [...used].sort((a, b) => b[1] - a[1]).slice(0, MAX_DIRS * 2);
    const dirs = await Promise.all(sorted.map(async ([path, lastUsed]) => ((await isDir(path)) ? { path, display: display(path, config.home), trusted: await trusted(path, trust), lastUsed } : undefined)));
    const here = o.local?.profile();
    return {
      ...(await isDir(first) ? { start: first } : {}),
      ...(await hasKey ? { openrouter: { id: OPENROUTER, label: ROUTER_LABEL } } : {}),
      ...(here?.args.length ? { local: { id: BACKEND, label: here.label, ...(here.cwd ? { cwd: here.cwd, cwdDisplay: display(here.cwd, config.home) } : {}) } } : {}),
      dirs: dirs.filter(d => d !== undefined).slice(0, MAX_DIRS).map(d => { const { trusted: t, ...rest } = d; return t === undefined ? rest : { ...rest, trusted: t }; }),
      models: offered().slice(0, MAX_MODELS), efforts: EFFORTS, permissionModes: PERMISSION_MODES,
      ...(o.defaults ? { defaults: o.defaults() } : {}),
    };
  }

  const ownModel = (id: string): boolean => !!o.local?.isModel(id);
  const offered = (): ModelRef[] => withDefault(models(registry.list(), ownModel), o.defaults?.()?.model, ownModel);

  async function start(args: string[], cwd: string, trust: boolean, env?: Record<string, string>): Promise<RunResult> {
    const how = { cwd, timeoutMs: 60_000, ...(env ? { env } : {}) }, out = await run(args, how);
    if (!trust || out.code === 0 || !UNTRUSTED.test(failure(out))) return out;
    const rest = args.indexOf('--'), unsaid = rest >= 0 && SAVED.test(failure(out)) ? args.slice(0, rest) : args; // it has the message already, and would get it twice
    const asked = await ask(unsaid, { ...how, cwd: askedIn(out, cwd) }).catch(() => null);
    log.info(asked ? 'Claude was told that a folder is trusted' : 'Claude has a question about a folder that only the person can answer');
    return asked ?? out;
  }

  /**
   * Claude trusts the home folder for one start at a time, and asks about a session's folder only in a terminal that is in it. That is the one the session
   * was started in. It may be in another by now, such as a worktree; of these only the home folder is asked about again.
   */
  const askedIn = (out: RunResult, cwd: string): string => (HOME_ASKS.test(failure(out)) ? config.home : cwd);
  const folderOf = async (cwd: string): Promise<string> => (isAbsolute(cwd) && await isDir(cwd) ? cwd : config.home);

  const respawn = async (s: SessionSummary, trust: boolean): Promise<RunResult> => start(['respawn', s.shortId!], await folderOf(s.startCwd ?? s.cwd), trust);

  async function spawn(asked: SpawnRequest): Promise<SpawnResult> {
    const r = asked.quick === undefined ? asked : withSettings(asked);
    let cwd = folder(r.cwd, config.home);
    if (r.quick !== undefined && cwd === first) await mkdir(first).catch(() => undefined); // made when something is first asked there, and not before
    if (r.quick !== undefined && (!cwd || !await isDir(cwd))) cwd = config.home;
    if (!cwd || !await isDir(cwd)) return { ok: false, error: 'bad-cwd', message: 'That folder does not exist.' };
    const here = r.backend === undefined ? undefined : await ownStart(r);
    const args = here ?? spawnArgs(r);
    if (typeof args === 'string') return { ok: false, error: 'failed', message: args };
    if (!here && r.model && !offered().some(m => baseModelId(m.id) === baseModelId(r.model!))) return { ok: false, error: 'failed', message: ownModel(r.model) ? `${r.model} is a model of this machine: Anthropic does not know it, and would get what you wrote.` : `This server does not offer the model ${r.model}.` };
    let out = await start(args, cwd, r.trust === true, here ? LOCAL_ENV : undefined);
    if (here && out.code !== 0 && WARNING.test(failure(out))) { // it was never accepted here: without that mode, then
      const plain = await ownStart(r, false);
      if (typeof plain !== 'string') out = await start(plain, cwd, r.trust === true, LOCAL_ENV);
    }
    const id = shortIdFrom(out.stdout);
    if (out.code !== 0 || !id) {
      const why = failure(out);
      if (UNTRUSTED.test(why)) return { ok: false, error: 'untrusted', message: why };
      log.warn(`spawn failed with code ${out.code}`);
      return { ok: false, error: 'failed', message: why };
    }
    const sid = await resolveSid(id);
    return sid ? { ok: true, shortId: id, sid, ...(r.quick !== undefined && o.quick?.(sid, r.quick) ? { quick: true as const } : {}) } : { ok: true, shortId: id };
  }

  function withSettings(r: SpawnRequest): SpawnRequest {
    const d = o.defaults?.();
    return { ...r, model: r.model ?? (d?.model || undefined), effort: r.effort ?? (d?.effort || undefined), permissionMode: r.permissionMode ?? (d?.permissionMode || undefined) };
  }

  /** Its arguments, or why there are none. Of the request only the name and the prompt count, and at OpenRouter the model. */
  async function ownStart(r: SpawnRequest, rip = true): Promise<string[] | string> {
    const name = cleanName(r.name), prompt = sanitizePaste(r.prompt ?? '').trim();
    if (Buffer.byteLength(prompt) > MAX_PROMPT) return TOO_LONG;
    if (r.backend === OPENROUTER) {
      const at = o.router ? await o.router.launch(r.model ?? '', r.effort) : 'This server has no OpenRouter key.';
      return typeof at === 'string' ? at : localArgs(at, { ...(name ? { name } : {}), prompt, rip });
    }
    const p = r.backend === BACKEND ? o.local?.profile() : undefined;
    if (!p?.args.length) return 'This server has no local model to start a session with.';
    const model = p.args[p.args.indexOf('--model') + 1], why = await o.local!.check({ settings: p.settings, bare: p.args.includes('--bare'), ...(p.args.includes('--model') ? { model } : {}) }, { relay: true });
    return why ? `A local session cannot be started safely. ${why}` : localArgs(p, { ...(name ? { name } : {}), prompt, rip });
  }

  const ACCEPT = 'Claude wants its warning about that mode accepted once on this machine. Run `claude --dangerously-skip-permissions` in a terminal there, accept, and choose it again';
  async function again(sid: string, to: { model?: string } = {}): Promise<{ ok: true; sid?: string; shortId: string; goes?: true } | { ok: false; message: string; accept?: true }> {
    if (acting.has(sid)) return { ok: false, message: 'Something is already being done with this session.' };
    acting.add(sid);
    try {
      await registry.refresh().catch(() => undefined);
      const s = registry.get(sid), f = o.local?.flagsOf(sid), there = s?.via === OPENROUTER, kind = there ? ROUTER_LABEL : 'local';
      if (!s?.local || s.kind !== 'background' || !UUID.test(sid) || !SHORT_ID.test(s.shortId ?? '')) return { ok: false, message: `Only ${there ? 'an OpenRouter' : 'a local'} session in the background can do that.` };
      const unfit = to.model !== undefined && there ? await o.router?.unfit(sid, to.model) : undefined;
      if (unfit) return { ok: false, message: unfit };
      if (to.model !== undefined && there && o.router?.canSwap(sid)) { // where it is: its settings say another model, and it is started again
        const back = await o.router.swap(sid, to.model);
        if (typeof back === 'string') return { ok: false, message: back };
        if (s.attachable) {
          const out = await respawn(s, true);
          if (out.code !== 0) { back(); return { ok: false, message: failure(out) }; }
        }
        await registry.refresh().catch(() => undefined);
        log.info('an OpenRouter session changed its model');
        return { ok: true, shortId: s.shortId!, sid, ...(s.attachable && (s.state === 'working' || s.state === 'needs') ? { goes: true as const } : {}) };
      }
      const p: Started | string | undefined = there ? await o.router?.launch(to.model ?? o.router.modelOf(sid) ?? '', s.effort) : o.local?.profile();
      if (typeof p === 'string') return { ok: false, message: p };
      if (!p?.args.length || !f?.bare || (!there && f.settings !== p.settings) || (to.model !== undefined && !there)) return { ok: false, message: `It was started in another way. Start a new ${kind} session.` };
      const why = await o.local!.check({ ...f }, { relay: true });
      if (why) return { ok: false, message: `This ${kind} session cannot go on safely. ${why}` };
      const as = to.model === undefined ? {} : { mode: s.permissionMode === 'bypassPermissions' && s.canRip ? 'bypassPermissions' : 'manual', rip: !!s.canRip };
      if (!isAbsolute(s.cwd) || !await isDir(s.cwd)) return { ok: false, message: `The folder of this session does not exist any more: ${s.cwdDisplay}` };
      const goes = s.state === 'working' || s.state === 'needs', out = await start(againArgs(p, sid, cleanName(s.name), goes ? 'Go on where you were.' : '', as), s.cwd, true, LOCAL_ENV), id = shortIdFrom(out.stdout);
      if (out.code !== 0 || !id) { const text = failure(out); return WARNING.test(text) ? { ok: false, message: ACCEPT, accept: true } : { ok: false, message: text }; }
      const now = await resolveSid(id);
      if (now && now !== sid) { o.copied?.(sid, now); registry.annotate(now, {}); }
      if (id !== s.shortId) await start(['stop', s.shortId!], config.home, false); // it would go on asking
      await registry.refresh().catch(() => undefined);
      log.info(`a ${kind} session goes on as a new one${to.model === undefined ? ' that asks nothing' : ' on another model'}`);
      return { ok: true, shortId: id, ...(now ? { sid: now } : {}), ...(goes ? { goes: true as const } : {}) };
    } finally { acting.delete(sid); }
  }

  /** First the copy that stops there: print mode takes the place, and is asked for a command of its own only, with no key at all. Then that goes on in the background. */
  async function fork(sid: string, answer: string, name: string): Promise<{ ok: true; sid?: string; shortId: string } | { ok: false; message: string }> {
    const s = registry.get(sid), there = s?.via === OPENROUTER;
    if (!s || !UUID.test(sid) || !UUID.test(answer)) return { ok: false, message: 'This session cannot be forked.' };
    if (!isAbsolute(s.cwd) || !await isDir(s.cwd)) return { ok: false, message: `The folder of this session does not exist any more: ${s.cwdDisplay}` };
    const called = cleanName(name) || 'fork', of = !s.local ? undefined : there ? await o.router?.launch(o.router.modelOf(sid) ?? '', s.effort) : o.local?.profile();
    if (typeof of === 'string') return { ok: false, message: of };
    if (s.local && !of?.args.length) return { ok: false, message: 'This server has no model to go on with.' };
    if (of && !there) { const why = await o.local!.check({ settings: of.settings, bare: true }, { relay: true }); if (why) return { ok: false, message: `A local session cannot be started safely. ${why}` }; }
    const model = of?.args[of.args.indexOf('--model') + 1] ?? (s.model && WORD.test(s.model.id) ? s.model.id : undefined);
    const cut = await run(['-p', '--bare', '--setting-sources', '', '--strict-mcp-config', ...(of ? ['--settings', of.settings] : []), ...(model ? ['--model', model] : []), '--resume', sid, '--fork-session', '--resume-session-at', answer, '--output-format', 'json', '--', `/rename ${called}`], { cwd: s.cwd, timeoutMs: 120_000, env: LOCAL_ENV });
    let made: string | undefined;
    try { const j = JSON.parse(cut.stdout) as { session_id?: unknown; is_error?: unknown }; if (j.is_error !== true && typeof j.session_id === 'string' && UUID.test(j.session_id) && j.session_id !== sid) made = j.session_id; } catch { /* it says why */ }
    if (cut.code !== 0 || !made) { log.warn(`a fork was not made (code ${cut.code})`); return { ok: false, message: /no message found|not found/i.test(failure(cut)) ? 'Claude Code can’t go back to there. What came before a summary is no longer in its reach.' : failure(cut) }; }
    const mode = s.permissionMode === 'default' ? 'manual' : s.permissionMode, effort = s.effort && EFFORTS.includes(s.effort) ? s.effort : undefined;
    const go = of ? againArgs(of, made, called, '', { mode: s.permissionMode === 'bypassPermissions' && s.canRip ? 'bypassPermissions' : 'manual', rip: !!s.canRip })
      : ['--bg', '--resume', made, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...(mode && mode !== 'bypassPermissions' && WORD.test(mode) ? ['--permission-mode', mode] : []), '--name', called];
    const out = await start(go, s.cwd, true, of ? LOCAL_ENV : undefined), id = shortIdFrom(out.stdout);
    if (out.code !== 0 || !id) return { ok: false, message: failure(out) };
    const to = await resolveSid(id);
    log.info('a session was forked');
    return { ok: true, shortId: id, ...(to ? { sid: to } : {}) };
  }

  async function resume(sid: string, r: { cwd: string; name: string; prompt: string; model?: string; effort?: string; mode?: string; copy?: boolean; flags: boolean; trust: boolean }): Promise<{ ok: true; sid?: string; shortId: string } | { ok: false; message: string; error?: 'untrusted' }> {
    if (!UUID.test(sid) || !isAbsolute(r.cwd) || !await isDir(r.cwd)) return { ok: false, message: 'This session cannot go on there.' };
    if (acting.has(sid)) return { ok: false, message: 'Something is already being done with this session.' };
    acting.add(sid);
    try {
      const mode = r.mode === 'default' ? 'manual' : r.mode, prompt = sanitizePaste(r.prompt).trim(), name = cleanName(r.name);
      const args = (m: string | undefined): string[] => ['--bg', '--resume', sid, ...(r.copy ? ['--fork-session'] : []),
        ...(r.flags || r.copy ? [...(r.model && WORD.test(r.model) ? ['--model', r.model] : []), ...(r.effort && EFFORTS.includes(r.effort) ? ['--effort', r.effort] : []), ...(m && WORD.test(m) ? ['--permission-mode', m] : []), ...(name ? ['--name', name] : [])] : []), ...(prompt ? ['--', prompt] : [])];
      let out = await start(args(mode), r.cwd, r.trust);
      if (out.code !== 0 && mode === 'bypassPermissions' && (r.flags || r.copy) && !UNTRUSTED.test(failure(out))) out = await start(args(undefined), r.cwd, r.trust); // it was never accepted here
      const id = shortIdFrom(out.stdout);
      if (out.code !== 0 || !id) { const message = failure(out); return { ok: false, message, ...(UNTRUSTED.test(message) ? { error: 'untrusted' as const } : {}) }; }
      if (!r.copy && id !== sid.slice(0, 8)) { // a copy that nobody asked for
        await start(['stop', id], config.home, false); await start(['rm', id], config.home, false);
        return { ok: false, message: 'Claude Code would only start a copy of it there. Is it still running on that machine?' };
      }
      const to = r.copy ? await resolveSid(id) : sid;
      await registry.refresh().catch(() => undefined);
      log.info('a session that was moved here goes on');
      return { ok: true, shortId: id, ...(to ? { sid: to } : {}) };
    } finally { acting.delete(sid); }
  }
  const trusts = async (cwd: string): Promise<boolean | undefined> => trusted(cwd, await readTrust(join(dirname(config.claudeDir), '.claude.json')));

  async function resolveSid(shortId: string): Promise<string | undefined> {
    for (let i = 0; i < (o.resolveTries ?? 12); i++) {
      if (i) await new Promise(r => setTimeout(r, o.resolveMs ?? 300));
      const listing = registry.refresh().catch(() => undefined); // on a busy machine this takes long, and what Claude wrote down is there already
      try {
        const sid = (JSON.parse(await readFile(join(config.claudeDir, 'jobs', shortId, 'state.json'), 'utf8')) as { sessionId?: unknown }).sessionId;
        if (typeof sid === 'string' && UUID.test(sid)) return sid;
      } catch { /* not written yet */ }
      await listing;
      const s = registry.list().find(x => x.shortId === shortId);
      if (s) return s.sid;
    }
    return undefined;
  }

  async function act(sid: string, action: 'stop' | 'respawn' | 'background' | 'remove', how: { trust?: boolean } = {}): Promise<{ ok: boolean; message?: string; error?: 'untrusted'; folder?: string }> {
    if (acting.has(sid)) return { ok: false, message: 'Something is already being done with this session.' };
    acting.add(sid);
    try {
      // Of a session that runs, the command starts a copy. The list may not have seen yet that it was woken.
      if (action === 'background') await registry.refresh().catch(() => undefined);
      const s = registry.get(sid);
      if (!s) return { ok: false, message: 'This session does not exist any more.' };
      const why = action === 'background' || action === 'respawn' ? await o.local?.refuse(sid, action) : undefined;
      if (why) return { ok: false, message: why };
      let args: string[];
      if (action === 'background') {
        if (!UUID.test(sid)) return { ok: false, message: 'This session cannot be resumed.' };
        if (s.kind === 'background' && s.attachable) return { ok: false, message: 'This session already runs in the background.' };
        args = ['--bg', '--resume', sid];
      } else {
        if (!s.shortId || !SHORT_ID.test(s.shortId)) return { ok: false, message: 'Only background sessions can be managed from here.' };
        args = [{ stop: 'stop', respawn: 'respawn', remove: 'rm' }[action], s.shortId];
      }
      const cwd = await folderOf(s.cwd);
      if (action === 'background' && cwd !== s.cwd) return { ok: false, message: `The folder of this session does not exist any more: ${s.cwdDisplay}` };
      const starts = action === 'background' || action === 'respawn';
      const out = action === 'respawn' ? await respawn(s, how.trust === true) : await start(args, cwd, starts && how.trust === true);
      await registry.refresh().catch(() => undefined);
      if (out.code !== 0) { const message = failure(out); return { ok: false, message, ...(starts && UNTRUSTED.test(message) ? { error: 'untrusted', folder: askedIn(out, action === 'respawn' ? await folderOf(s.startCwd ?? s.cwd) : cwd) } : {}) }; }
      const note = action === 'background' ? clean(out.stdout).split('\n').find(l => /\bcopy\b/i.test(l))?.trim() : undefined;
      const copy = note && /\b[0-9a-f]{8}\b/.exec(note)?.[0];
      if (copy && o.copied) void resolveSid(copy).then(to => { if (to && to !== sid) { o.copied!(sid, to); registry.annotate(to, {}); } }, () => undefined);
      return note ? { ok: true, message: note.slice(0, 300) } : { ok: true };
    } finally { acting.delete(sid); }
  }

  return { options, spawn, act, again, fork, resume, trusts };
}

/* --------------------------------------------------------------- arguments */

const TOO_LONG = 'The first message is too long. Start the session with a short one and send the rest after.';
const cleanName = (n: string | undefined): string => (n ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/^[\s-]+/, '').trim().slice(0, 80);
/** The argument list, or why there is none. The prompt is one element after `--`, so nothing in it can be an option. */
export function spawnArgs(r: SpawnRequest): string[] | string {
  const args = ['--bg'];
  if (r.worktree) args.push('--worktree'); // before another option: its name is optional and must not swallow the prompt
  for (const [flag, value, what] of [['--model', r.model, 'model'], ['--effort', r.effort, 'effort'], ['--permission-mode', r.permissionMode, 'permission mode'], ['--agent', r.agent, 'agent']] as const) {
    if (!value) continue;
    if (!WORD.test(value)) return `The ${what} is not valid.`;
    args.push(flag, value);
  }
  if (r.ultracode === true) args.push('--settings', '{"ultracode":true}');
  const name = cleanName(r.name);
  if (name) args.push('--name', name);
  const prompt = sanitizePaste(r.prompt ?? '').trim();
  if (Buffer.byteLength(prompt) > MAX_PROMPT) return TOO_LONG;
  if (prompt) args.push('--', prompt);
  return args;
}

const clean = (s: string): string => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\r/g, '');

export function shortIdFrom(stdout: string): string | undefined {
  const t = clean(stdout);
  return (/\bbackgrounded\b[^\n]*?\b([0-9a-f]{8})\b/.exec(t) ?? /\bclaude attach ([0-9a-f]{8})\b/.exec(t))?.[1];
}

/** Whether what a command printed in a terminal says that the session runs. */
export const saysStarted = (text: string, args: readonly string[]): boolean => (args[0] === 'respawn' ? /^restarted [0-9a-f]{8}\b/m.test(clean(text)) : shortIdFrom(text) !== undefined);

function failure(out: RunResult): string {
  const text = clean(`${out.stderr}\n${out.stdout}`).split('\n').map(l => l.trim()).filter(Boolean).join('\n');
  const trust = /[^\n]*not trusted[^\n]*/i.exec(text);
  return (trust?.[0] ?? text ?? '').slice(0, 500) || out.error || `\`claude\` ended with code ${out.code}.`;
}

/* ----------------------------------------------------------------- process */

const TOLD_MS = 1500;
/** Without whatever says where Claude's requests go or with which key, when something else is to be said. */
export const withEnv = (env: Record<string, string>, over: Record<string, string> | undefined): Record<string, string> => (over ? { ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^(?:CLAUDE|ANTHROPIC)/.test(k))), ...over } : env);
function runClaude(config: Config): Run {
  return (args, o) => new Promise(resolve => {
    const env = withEnv(childEnv(process.env, { home: config.home }), o.env);
    const child = asBefore(() => spawnProcess(resolveBin(config.claudeBin, env.PATH), args, { cwd: o.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false }));
    let stdout = '', stderr = '', done = false;
    const finish = (r: RunResult): void => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ code: null, stdout, stderr, error: '`claude` did not answer in time.' }); }, o.timeoutMs);
    const cap = (s: string, d: Buffer): string => (s.length < 64 * 1024 ? s + d.toString('utf8') : s);
    let told: NodeJS.Timeout | undefined;
    child.stdout.on('data', (d: Buffer) => {
      stdout = cap(stdout, d);
      if (!told && args[0] === '--bg' && shortIdFrom(stdout)) told = setTimeout(() => finish({ code: 0, stdout, stderr }), TOLD_MS); // it has started; on a busy machine the command itself may take long to end
    });
    child.stderr.on('data', (d: Buffer) => { stderr = cap(stderr, d); });
    child.on('error', (e: NodeJS.ErrnoException) => finish({ code: null, stdout, stderr, error: e.code === 'ENOENT' ? `\`${config.claudeBin}\` was not found on this machine.` : e.message }));
    // A started session may keep the pipes open, so the exit of the command itself ends the wait.
    child.on('exit', code => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish({ code, stdout, stderr }); }, 60));
  });
}

/* ----------------------------------------------------------------- folders */

const isDir = (p: string): Promise<boolean> => stat(p).then(s => s.isDirectory(), () => false);

function folder(path: string, home: string): string | undefined {
  if (typeof path !== 'string' || /[\u0000-\u001f\u007f]/.test(path)) return undefined;
  const p = path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;
  return isAbsolute(p) ? trimSlash(normalize(p)) : undefined;
}
const trimSlash = (p: string): string => (p.length > 1 && p.endsWith(sep) ? p.slice(0, -1) : p);

/** Work in a session's worktree counts as work in its repository. */
function workFolder(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  return trimSlash(path.split(`${sep}.claude${sep}worktrees${sep}`)[0]!);
}
const isScratch = (p: string, home: string): boolean => p === sep || (!p.startsWith(home + sep) && /^(\/private)?\/(tmp|var\/folders)(\/|$)/.test(p));
const display = (p: string, home: string): string => (p === home ? '~' : p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);

/** The newest transcript of every project folder. */
async function projectFiles(claudeDir: string): Promise<{ path: string; mtime: Ms; size: number }[]> {
  const root = join(claudeDir, 'projects');
  const slugs = await readdir(root, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(slugs.filter(d => d.isDirectory()).slice(0, 2000).map(async d => {
    const dir = join(root, d.name);
    const files = (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.jsonl'));
    let best: { path: string; mtime: Ms; size: number } | undefined;
    for (const f of files) {
      const s = await stat(join(dir, f)).catch(() => undefined);
      if (s?.isFile() && (!best || s.mtimeMs > best.mtime)) best = { path: join(dir, f), mtime: s.mtimeMs, size: s.size };
    }
    return best;
  }));
  return found.filter(f => f !== undefined).sort((a, b) => b.mtime - a.mtime).slice(0, 200);
}

/** The cwd in a transcript: the last one near its end, else the first one near its start. Reads 128 KiB at most. */
async function cwdOf(file: string, size: number): Promise<string | undefined> {
  const CHUNK = 64 * 1024;
  const h = await open(file, 'r');
  try {
    const read = async (from: number): Promise<string[]> => {
      const b = Buffer.alloc(Math.min(CHUNK, size - from));
      const { bytesRead } = await h.read(b, 0, b.length, from);
      const lines = b.subarray(0, bytesRead).toString('utf8').split('\n');
      if (from > 0) lines.shift();
      return lines;
    };
    const pick = (lines: string[]): string | undefined => {
      for (const l of lines) {
        if (!l.includes('"cwd"')) continue;
        try { const v = (JSON.parse(l) as { cwd?: unknown }).cwd; if (typeof v === 'string' && isAbsolute(v)) return v; } catch { /* cut off */ }
      }
      return undefined;
    };
    return pick((await read(Math.max(0, size - CHUNK))).reverse()) ?? (size > CHUNK ? pick(await read(0)) : undefined);
  } finally { await h.close(); }
}

/* ------------------------------------------------------------------- trust */

/**
 * `projects[path].hasTrustDialogAccepted` from ~/.claude.json, and nothing else: the file also holds the account. Everything that
 * is not on the way to that field is skipped over without being turned into a value.
 */
export function parseTrust(json: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  let i = 0;
  const fail = (): never => { throw new Error('not valid'); };
  const ws = (): void => { while (i < json.length && /\s/.test(json[i]!)) i++; };
  const skipString = (): void => {
    if (json[i] !== '"') fail();
    for (i++; i < json.length; i++) {
      if (json[i] === '\\') i++;
      else if (json[i] === '"') { i++; return; }
    }
    fail();
  };
  const key = (): string => { const from = i; skipString(); return JSON.parse(json.slice(from, i)) as string; };
  const skip = (): void => {
    ws();
    const c = json[i];
    if (c === '"') { skipString(); return; }
    if (c === '{' || c === '[') {
      let depth = 0;
      for (; i < json.length; i++) {
        const d = json[i];
        if (d === '"') { skipString(); i--; } else if (d === '{' || d === '[') depth++;
        else if ((d === '}' || d === ']') && --depth === 0) { i++; return; }
      }
      fail();
    }
    while (i < json.length && !/[,}\]\s]/.test(json[i]!)) i++;
  };
  /** Walk one object, handing each key to `on`, which must consume the value. */
  const object = (on: (k: string) => void): void => {
    ws();
    if (json[i] !== '{') { skip(); return; }
    i++;
    for (;;) {
      ws();
      if (json[i] === '}') { i++; return; }
      const k = key();
      ws();
      if (json[i] !== ':') fail();
      i++;
      ws();
      on(k);
      ws();
      if (json[i] === ',') i++; else if (json[i] !== '}') fail();
    }
  };
  try {
    object(k => {
      if (k !== 'projects') { skip(); return; }
      object(path => object(field => {
        if (field === 'hasTrustDialogAccepted') { if (json.startsWith('true', i)) out.set(path, true); else if (json.startsWith('false', i)) out.set(path, false); }
        skip();
      }));
    });
  } catch { /* what was read so far */ }
  return out;
}

const readTrust = (file: string): Promise<Map<string, boolean>> => readFile(file, 'utf8').then(parseTrust, () => new Map<string, boolean>());

/** Trust belongs to a git root and covers the folders inside it, but not a repository nested in them. */
async function trusted(path: string, trust: Map<string, boolean>): Promise<boolean | undefined> {
  if (trust.get(path) === true) return true;
  const isRepo = (p: string): Promise<boolean> => stat(join(p, '.git')).then(() => true, () => false);
  let p = path, above = false;
  for (;;) {
    if (trust.get(p) === true) { above = true; break; }
    if (await isRepo(p)) return false;
    const up = dirname(p);
    if (up === p) break;
    p = up;
  }
  if (!above) return false;
  return (await isRepo(p)) ? true : undefined; // a trusted plain folder further up: not known whether it counts here
}

/* ------------------------------------------------------------------ models */

/** The default counts also when no session in the list uses it any more. */
const withDefault = (all: ModelRef[], id: string | undefined, not: (id: string) => boolean): ModelRef[] => (id && WORD.test(id) && !not(id) && !all.some(m => m.id === id) ? [...all, { id, label: id }] : all);

/**
 * The aliases, then everything that answered here. A model that was only asked for may not exist, and one of this machine (local.ts) would be
 * asked of Anthropic.
 */
export function models(sessions: readonly SessionSummary[], not: (id: string) => boolean = () => false): ModelRef[] {
  const seen = new Map<string, ModelRef>();
  for (const s of [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (s.local) continue;
    const answered = s.models ?? [], now = s.model && answered.some(m => m.id === s.model!.id) ? [s.model] : [];
    for (const m of [...now, ...answered]) if (WORD.test(m.id) && !seen.has(m.id) && !not(m.id)) seen.set(m.id, m);
  }
  return [...ALIASES, ...[...seen.values()].filter(m => !ALIASES.some(a => a.id === m.id))];
}

/* ------------------------------------------------------------------ routes */

export function readSpawnRequest(v: unknown): SpawnRequest {
  const r = v as Record<string, unknown> | null;
  const str = (k: string): string | undefined => { const x = r?.[k]; return typeof x === 'string' && x !== '' ? x : undefined; };
  if (!r || typeof r !== 'object' || typeof r.cwd !== 'string') throw new HttpError(400, 'bad-request', 'The request is not valid.');
  return {
    cwd: r.cwd, prompt: str('prompt') ?? '', name: str('name'), model: str('model'), effort: str('effort'), permissionMode: str('permissionMode'), agent: str('agent'), ...(str('backend') ? { backend: str('backend') } : {}),
    ...(r.worktree === true ? { worktree: true } : {}), ...(r.ultracode === true ? { ultracode: true } : {}), ...(r.trust === true ? { trust: true } : {}), ...(str('quick') ? { quick: str('quick') } : {}),
  };
}

export function registerSpawn(router: Router, { spawn, once = createOnce() }: Services & { once?: Once }): void {
  router.on('GET', 'spawn/options', () => spawn.options());
  router.on('POST', 'spawn', async c => {
    const body = await c.json<{ clientId?: unknown } | null>(), r = readSpawnRequest(body);
    return once.run('spawn', body?.clientId, () => spawn.spawn(r));
  });
  for (const action of ['stop', 'respawn', 'background', 'remove'] as const) {
    router.on('POST', `sessions/:sid/${action}`, c => {
      const sid = c.params.sid ?? '';
      if (!/^[\w-]{1,80}$/.test(sid)) throw new HttpError(400, 'bad-request', 'The session id is not valid.');
      if (action === 'stop' || action === 'remove') return spawn.act(sid, action);
      return c.json<{ trust?: unknown } | null>().catch(() => null).then(b => spawn.act(sid, action, b?.trust === true ? { trust: true } : {}));
    });
  }
}
