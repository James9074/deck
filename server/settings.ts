// Settings of this server that a person changes from the browser, and what belongs beside them: how much the data directory holds,
// clearing parts of it, restarting, and replacing the sign-in token.
//
//   <config>/settings.json, mode 0600. It holds only what was changed; everything else follows the configuration. Keys this version does
//   not know stay in it. A file that cannot be parsed is moved aside.
//
// An environment variable always wins, and its field is then locked. docs/settings.md says how each setting reaches its module.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import type { NodeInfo, NodeSettings } from '../shared/types.ts';
import { Limiter, RateLimited } from './auth.ts';
import type { Identity } from './auth.ts';
import { listenAddresses, normalizeName } from './config.ts';
import { HOP_HEADER } from './peers.ts';
import { HttpError } from './services.ts';
import type { Config, Log, Router, Services, SettingsService, Unsub, UpdateService } from './services.ts';
import { SWITCH_CODE } from './update.ts';

export type SettingKey = keyof NodeSettings;
export type Clearable = 'versions' | 'thumbs' | 'uploads';
/** null puts a setting back to its default. One part of `spawn` (`spawn.model`) and names of a list (`allowedHosts.add`, `.remove`) can be sent
 * alone, so that two browsers at once do not undo each other. */
export type SettingsPatch = { [K in SettingKey]?: NodeSettings[K] | null } & { [K in `spawn.${keyof NodeSettings['spawn']}`]?: string | boolean | null } & { [K in `allowedHosts.${'add' | 'remove'}`]?: string[] };

/** What replacing the token needs from auth.ts. */
export interface TokenHolder {
  identify(req: IncomingMessage): Identity | null;
  /** From here on only these two count: every cookie, every bearer and every socket is over, except the caller's browser. Returns its new Set-Cookie. */
  replace(req: IncomingMessage, who: Identity, secrets: { token: string; cookieKey: string }): string;
}

export interface SettingsTuning {
  storageTtlMs: number; // how long measured sizes are good for
  storageWaitMs: number; // how long an answer waits for them
  maxEntries: number; // files and folders looked at for one measurement
  uploadsKeepMs: number; // uploads younger than this are never cleared
  minUptimeMs: number; // a server this young is not restarted
  trialMs: number; // the same while the launcher is still watching a new release
  leaveMs: number; // a restart waits this long for its own answer to get out
  rotations: { max: number; windowMs: number };
}
export const TUNING: SettingsTuning = {
  storageTtlMs: 60_000, storageWaitMs: 3000, maxEntries: 500_000, uploadsKeepMs: 3_600_000, minUptimeMs: 10_000, trialMs: 60_000, leaveMs: 1000,
  rotations: { max: 3, windowMs: 3_600_000 },
};

/** Looked at when they are needed, so a hook may be filled in after the settings exist: auth is created later than the services. */
export interface SettingsHooks {
  /** Read once, when the settings are created. */
  env?: NodeJS.ProcessEnv;
  auth?: TokenHolder;
  /** DECK_TOKEN was set. By the time the services exist it is gone from the environment. */
  tokenFromEnv?: boolean;
  /** Why the configuration, as it is on disk now, could not be loaded by the next start. */
  preflight?: () => string | undefined;
  /** What a restart would cut off, in words. It must not count the request that asks for the restart. */
  busy?: () => string | false;
  /** The files are gone: forget what is remembered about them. */
  cleared?: (what: Clearable) => unknown;
  /** Settings the server looks at only when it starts. */
  atStart?: readonly SettingKey[];
  /** Leave with this code. Default: set process.exitCode and raise SIGTERM, which main.ts turns into an orderly shutdown. */
  exit?: (code: number) => void;
  underLauncher?: () => boolean;
  /** The hub this server joined, and how the connection is doing. */
  hub?: () => NodeInfo['about']['hub'];
  now?: () => number;
  startedAt?: number;
  tuning?: Partial<SettingsTuning>;
}

export interface SettingsModule extends SettingsService {
  /** `info(false)` answers with the sizes measured last. */
  info(wait?: boolean): Promise<NodeInfo>;
  /** Whether it was set here or in the environment, rather than left at its default. */
  chosen(key: SettingKey): boolean;
  /** `via`: the request this came with, so that it cannot take away the name it was sent to. */
  set(patch: SettingsPatch, via?: IncomingMessage): Promise<NodeInfo>;
  clear(what: Clearable): Promise<NodeInfo>;
  /** Throws why not. Otherwise it happens within a second, or as soon as what is returned is called. */
  restart(): () => void;
  /** Throws why not. `cookie` is the caller's new Set-Cookie value; nothing else may keep either of the two. */
  rotate(req: IncomingMessage): Promise<{ token: string; cookie: string }>;
  /** The services it asks; registerSettings does this. */
  connect(s: Partial<Pick<Services, 'live' | 'uploads' | 'host' | 'update'>>): void;
  /** Call after the update service has started: from then on both have the same idea of automatic updates. */
  start(): void;
  stop(): Promise<void>;
}

export type SettingsConfig = Pick<Config, 'hostId' | 'hostName' | 'bind' | 'port' | 'token' | 'allowedHosts' | 'dataDir' | 'configDir' | 'claudeDir' | 'claudeBin' | 'build'>;

/* -------------------------------------------------------------- validation */

/** A value that cannot be used, in words for the person. */
export class InvalidSetting extends HttpError {
  field: string;
  constructor(field: string, message: string) { super(400, 'invalid', message); this.field = field; }
}

// Controls, lone surrogates, line separators, and marks that make a name read differently from what it is.
const CONTROL = /[\p{Cc}\p{Cs}\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u;
const WORD = /^[A-Za-z0-9][\w.:@/[\]-]{0,119}$/; // the same as in claude/spawn.ts: never a flag
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?)*$/;

const quoted = (v: string): string => `"${[...v.replace(/[\p{Cc}\p{Cs}\p{Cf}]/gu, ' ')].slice(0, 60).join('')}"`;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function text(v: unknown, field: string, what: string, max: number): string {
  if (typeof v !== 'string') throw new InvalidSetting(field, `${what} must be text.`);
  if (CONTROL.test(v)) throw new InvalidSetting(field, `${what} cannot contain control characters.`);
  const s = v.normalize('NFC').trim();
  if (!s) throw new InvalidSetting(field, `${what} cannot be empty.`);
  if ([...s].length > max) throw new InvalidSetting(field, `${what} can have ${max} characters at most.`);
  return s;
}
function items<T>(v: unknown, field: string, what: string, max: number, one: (x: unknown, n: number) => T, key: (x: T) => unknown = x => x): T[] {
  if (!Array.isArray(v)) throw new InvalidSetting(field, `${what} must be a list.`);
  if (v.length > max) throw new InvalidSetting(field, `${what} can have ${max} entries at most.`);
  const out = new Map<unknown, T>();
  for (const [i, x] of v.entries()) { const t = one(x, i + 1); if (!out.has(key(t))) out.set(key(t), t); }
  return [...out.values()];
}
function flag(v: unknown, field: string, what: string): boolean {
  if (typeof v !== 'boolean') throw new InvalidSetting(field, `${what} must be on or off.`);
  return v;
}
function whole(v: unknown, field: string, min: number, max: number, unit: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new InvalidSetting(field, `Use a whole number of ${unit} from ${min} to ${max}.`);
  return v;
}
function hostName(x: unknown, n: number): string {
  const field = 'allowedHosts';
  const raw = text(x, field, `Name ${n}`, 300), name = raw.toLowerCase().replace(/\.$/, '');
  if (!HOST_NAME.test(name) || normalizeName(name) !== name) throw new InvalidSetting(field, `${quoted(raw)} is not a plain host name. Use one like deck.example, without http://, a port or a path.`);
  return name;
}
const SPAWN = { model: 'The model', effort: 'The effort', permissionMode: 'The permission mode' } as const;
function spawnDefaults(v: unknown): NodeSettings['spawn'] {
  if (!isRecord(v)) throw new InvalidSetting('spawn', 'The defaults for new sessions must be an object.');
  const out: NodeSettings['spawn'] = { worktree: v.worktree === undefined || v.worktree === null ? false : flag(v.worktree, 'spawn.worktree', 'Worktree') };
  for (const k of Object.keys(SPAWN) as (keyof typeof SPAWN)[]) {
    const x = v[k];
    if (x === undefined || x === null || x === '') continue; // no default: claude decides
    const s = text(x, `spawn.${k}`, SPAWN[k], 120);
    if (!WORD.test(s)) throw new InvalidSetting(`spawn.${k}`, `${SPAWN[k]} must be a single word that does not start with a dash.`);
    out[k] = s;
  }
  return out;
}
function program(v: unknown): string {
  if (typeof v !== 'string') throw new InvalidSetting('shell', 'The shell must be text.');
  if (CONTROL.test(v)) throw new InvalidSetting('shell', 'The shell cannot contain control characters.');
  const p = v.trim();
  if (!p) return ''; // the account's login shell
  if (p.length > 1024) throw new InvalidSetting('shell', 'That path is too long.');
  if (!path.isAbsolute(p)) throw new InvalidSetting('shell', 'Use the full path of the program, such as /bin/zsh.');
  return p;
}

const PARSE: { [K in SettingKey]-?: (v: unknown) => NonNullable<NodeSettings[K]> } = {
  name: v => text(v, 'name', 'The name', 80),
  autoUpdate: v => flag(v, 'autoUpdate', 'Automatic updates'),
  spawn: spawnDefaults,
  shell: program,
  attachIdleSec: v => whole(v, 'attachIdleSec', 15, 3600, 'seconds'),
  versionsMb: v => whole(v, 'versionsMb', 0, 10_000, 'megabytes'),
  uploadsDays: v => whole(v, 'uploadsDays', 1, 365, 'days'),
  allowedHosts: v => items(v, 'allowedHosts', 'The list of names', 50, hostName),
};
export const SETTING_KEYS = Object.keys(PARSE) as SettingKey[];
const SPAWN_KEYS = new Set<string>([...Object.keys(SPAWN), 'worktree']);

/** Asked when it is set. Later on the program may be missing for a while, and the login shell is used meanwhile. */
async function runnable(file: string): Promise<void> {
  const st = await fsp.stat(file).catch(() => null);
  if (!st) throw new InvalidSetting('shell', 'There is no such program on this machine.');
  if (!st.isFile()) throw new InvalidSetting('shell', st.isDirectory() ? 'That is a folder, not a program.' : 'That is not a program.');
  try { await fsp.access(file, fs.constants.X_OK); } catch { throw new InvalidSetting('shell', 'That file cannot be run.'); }
}

/* ------------------------------------------------------------------- files */

const MAX_FILE = 1 << 20;
const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? 'error';
const readLine = (f: string): string => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const isLink = (f: string): boolean => { try { return fs.lstatSync(f).isSymbolicLink(); } catch { return false; } };
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function freeze<T>(v: T): T {
  if (v && typeof v === 'object') { for (const x of Object.values(v)) freeze(x); Object.freeze(v); }
  return v;
}

/** A private file next to `file`, written through to the disk. Rename it into place, or remove it. */
async function writeBeside(file: string, data: string): Promise<string> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fsp.open(tmp, 'wx', 0o600);
    try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => undefined); throw e; }
  return tmp;
}

/** Where updates come from, without a name, password or key in it. */
export function plainRemote(raw: string): string | undefined {
  const r = raw.trim();
  if (!r || CONTROL.test(r)) return undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(r)?.[1];
  if (!scheme) return r.slice(0, 300); // a path, or user@host:path, which has no room for a password
  try {
    const u = new URL(r);
    return `${u.protocol}//${/^ssh$/i.test(scheme) && u.username && !u.password ? `${u.username}@` : ''}${u.host}${u.pathname}`.slice(0, 300);
  } catch { return `${scheme}://`; }
}

/* ----------------------------------------------------------------- storage */

type Sizes = NodeInfo['storage'];
const PLACES: Record<Clearable | 'releases', string[]> = { versions: ['versions'], thumbs: ['cache', 'thumbs'], uploads: ['uploads'], releases: ['releases'] };
const CLEARABLE = ['versions', 'thumbs', 'uploads'] as const satisfies readonly Clearable[];
const BATCH = 16;

interface Budget { left: number; off: () => boolean }

/** Bytes in the regular files below a folder. A link is neither followed nor counted, and neither is a folder that is one. */
async function bytesIn(dir: string, b: Budget, skip: ReadonlySet<string> = new Set()): Promise<number> {
  let bytes = 0, batch: string[] = [];
  const flush = async (): Promise<void> => {
    const sizes = await Promise.all(batch.map(f => fsp.lstat(f).then(s => (s.isFile() ? s.size : 0), () => 0)));
    batch = [];
    for (const n of sizes) bytes += n;
  };
  const todo = [dir];
  for (let d = todo.pop(); d !== undefined; d = todo.pop()) {
    if (!await fsp.lstat(d).then(s => s.isDirectory(), () => false)) continue;
    let entries;
    try { entries = await fsp.opendir(d, { bufferSize: 128 }); } catch { continue; }
    try {
      for await (const e of entries) {
        if (b.left-- <= 0 || b.off()) { todo.length = 0; break; }
        const p = path.join(d, e.name);
        if (skip.has(p)) continue;
        if (e.isDirectory()) todo.push(p); else if (e.isFile()) batch.push(p);
        if (batch.length >= BATCH) await flush();
      }
    } catch { /* it went away while it was being read */ }
  }
  await flush();
  return bytes;
}

/** The folder of that part as a real path, or null when there is none. A link on the way there leads out of the data directory, so it is refused. */
async function ownFolder(dataDir: string, what: keyof typeof PLACES): Promise<string | null> {
  let dir = await fsp.realpath(dataDir);
  for (const part of PLACES[what]) {
    dir = path.join(dir, part);
    const st = await fsp.lstat(dir).catch((e: unknown) => { if (codeOf(e) === 'ENOENT') return null; throw e; });
    if (!st) return null;
    if (!st.isDirectory()) throw new HttpError(409, 'linked', `${dir} is not a folder of its own, so it is not cleared from here.`);
  }
  return dir;
}

interface Removed { files: number; failed: number }

/** Deletes regular files below `dir`, which is a real path. Links are left alone, folders stay: something may be about to write into one. */
async function removeIn(dir: string, keep: (name: string, st: Stats) => boolean, out: Removed, depth = 0): Promise<void> {
  if (depth > 8 || await fsp.realpath(dir).catch(() => '') !== dir) return; // replaced by a link since it was looked at
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name), st = await fsp.lstat(p).catch(() => null);
    if (st?.isDirectory()) await removeIn(p, keep, out, depth + 1);
    else if (st?.isFile() && !keep(e.name, st)) await fsp.unlink(p).then(() => { out.files++; }, e2 => { if (codeOf(e2) !== 'ENOENT') out.failed++; });
  }
}

/* ----------------------------------------------------------------- service */

/**
 * The name lives in the config, which the modules that show it read each time. The config itself is created before any setting is known.
 */
export function applyToConfig(config: Pick<Config, 'hostName'>, settings: SettingsService): Unsub {
  const put = (s: NodeSettings): void => { config.hostName = s.name; };
  put(settings.get());
  return settings.onChange(put);
}

export function createSettings(config: SettingsConfig, log: Log, hooks: SettingsHooks = {}): SettingsModule {
  const t: SettingsTuning = { ...TUNING, ...hooks.tuning };
  const env = { ...(hooks.env ?? process.env) };
  const now = (): number => (hooks.now ?? Date.now)();
  const startedAt = hooks.startedAt ?? Date.now() - Math.round(process.uptime() * 1000);
  const file = path.join(config.configDir, 'settings.json');
  const base = { name: config.hostName }; // applyToConfig changes it later

  let connected: Parameters<SettingsModule['connect']>[0] = {}, update: UpdateService | undefined, unfollow: Unsub | undefined;
  const listeners = new Set<(s: NodeSettings) => void>();

  /* ------------------------------------------------------------- locked */

  const locks = new Map<string, string>(); // field -> variable
  const fixed: Partial<NodeSettings> = {};
  function lock<K extends SettingKey>(key: K, variable: string, value: NodeSettings[K] | undefined): void {
    if (value !== undefined) { locks.set(key, variable); fixed[key] = value; }
  }
  lock('name', 'DECK_HOST_NAME', env.DECK_HOST_NAME?.trim() ? base.name : undefined);
  lock('autoUpdate', 'DECK_UPDATE', env.DECK_UPDATE === 'off' ? false : undefined);
  lock('shell', 'DECK_SHELL', env.DECK_SHELL?.trim() || undefined);
  const tokenFixed = (): boolean => hooks.tokenFromEnv ?? !!env.DECK_TOKEN?.trim();

  /* --------------------------------------------------------------- values */

  /** As they would be without the file. */
  const defaults: NodeSettings = freeze(structuredClone({
    name: base.name, autoUpdate: true, spawn: { worktree: false }, shell: '',
    attachIdleSec: 90, versionsMb: 1024, uploadsDays: 30, allowedHosts: [], ...fixed,
  }));
  /** Until automatic updates are chosen here, the update service remembers them. */
  const compute = (): NodeSettings => freeze(structuredClone({ ...defaults, ...(update ? { autoUpdate: update.state().auto } : {}), ...stored, ...fixed }));

  let known: Record<string, unknown> = {}; // the file as it was last
  let kept = ''; // the damaged one that was put aside

  /** The file as it is now. Throws when it is there and cannot be read. */
  function read(): Record<string, unknown> {
    let raw: string, id: string;
    try {
      const st = fs.statSync(file);
      id = `${st.mtimeMs} ${st.size}`;
      if (st.isFile() && st.mode & 0o077) fs.chmodSync(file, 0o600);
      raw = st.size > MAX_FILE ? '' : fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return {};
      throw e;
    }
    try {
      const v: unknown = JSON.parse(raw.replace(/^\ufeff/, ''));
      if (isRecord(v)) return v;
    } catch { /* below */ }
    if (id === kept) return { ...known };
    kept = id;
    const aside = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, aside); // it stays until a good one takes its place: a write that fails must not leave none
    log.warn(`settings.json was damaged. It is kept as ${path.basename(aside)}`);
    return { ...known };
  }

  /** Fields that cannot be used are left out here and stay in the file until they are set again. */
  function pick(raw: Record<string, unknown>): Partial<NodeSettings> {
    const out: Record<string, unknown> = {}, bad: string[] = [];
    for (const k of SETTING_KEYS) {
      if (!Object.hasOwn(raw, k) || raw[k] === null) continue;
      try { out[k] = PARSE[k](raw[k]); } catch { bad.push(k); }
    }
    if (bad.length) log.warn('settings.json has values that cannot be used; their defaults are', { fields: bad });
    return out as Partial<NodeSettings>;
  }

  let stored: Partial<NodeSettings> = {};
  try { stored = pick(known = read()); } catch (e) { log.warn('settings.json could not be read, the defaults are used', codeOf(e)); }
  let current = compute();
  const atBoot = current;

  /** Take over `stored` and tell everyone, if anything came of it. */
  function refresh(): void {
    const next = compute();
    if (same(next, current)) return;
    const fields = SETTING_KEYS.filter(k => !same(next[k], current[k]));
    current = next;
    log.info('settings changed', { fields });
    for (const cb of [...listeners]) { try { cb(current); } catch (e) { log.error('settings listener failed', e); } }
  }

  /** The file is read again first, so that what somebody else wrote into it meanwhile is kept, and counts. */
  async function save(change: Partial<Record<SettingKey, unknown>>): Promise<void> {
    let raw: Record<string, unknown>;
    try {
      raw = { ...read() };
      for (const [k, v] of Object.entries(change) as [SettingKey, unknown][]) {
        if (v === null) { delete raw[k]; continue; }
        const was = raw[k], own = k === 'spawn' && isRecord(was) ? Object.fromEntries(Object.entries(was).filter(([x]) => !SPAWN_KEYS.has(x))) : undefined;
        raw[k] = own ? { ...own, ...v as object } : v;
      }
      const to = isLink(file) ? await fsp.realpath(file) : file, tmp = await writeBeside(to, `${JSON.stringify(raw, null, 2)}\n`);
      try { await fsp.rename(tmp, to); } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => undefined); throw e; }
    } catch (e) {
      log.error('settings not saved', codeOf(e));
      throw new HttpError(/ENOSPC|EDQUOT/.test(codeOf(e)) ? 507 : 500, 'not-saved', /ENOSPC|EDQUOT/.test(codeOf(e)) ? 'The disk is full. Nothing was changed.' : `The settings could not be saved (${codeOf(e)}). Nothing was changed.`);
    }
    stored = pick(known = raw);
    refresh();
  }

  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => { const p = queue.then(work); queue = p.catch(() => undefined); return p; };

  /** The parts that came alone, put into what is in force now, an edit of the file by hand included. */
  function assemble(patch: Record<string, unknown>): Record<string, unknown> {
    const out = Object.create(null) as Record<string, unknown>;
    if (Object.keys(patch).some(k => k.includes('.'))) try { stored = pick(known = read()); refresh(); } catch { /* saving says so */ }
    for (const [k, v] of Object.entries(patch)) {
      const [key, part, more] = k.split('.');
      if (part === undefined || more !== undefined) { out[k] = v; continue; }
      if (key === 'spawn' && SPAWN_KEYS.has(part)) out.spawn = { ...(isRecord(out.spawn) ? out.spawn : current.spawn), [part]: v };
      else if (key === 'allowedHosts' && (part === 'add' || part === 'remove')) {
        const names = part === 'add' ? PARSE[key](v) : items(v, key, 'The list of names', 50, String), fold = (x: string): string => x.toLowerCase(), gone = new Set(names.map(fold)), now = (out[key] as string[] | undefined) ?? current[key];
        out[key] = part === 'remove' ? now.filter(x => !gone.has(fold(x))) : [...now, ...names];
      } else out[k] = v;
    }
    return out;
  }

  async function apply(sent: unknown, via?: IncomingMessage): Promise<void> {
    if (!isRecord(sent)) throw new HttpError(400, 'bad-request', 'Expected an object with settings.');
    const change: Partial<Record<SettingKey, unknown>> = {}, patch = assemble(sent);
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.hasOwn(PARSE, k)) throw new InvalidSetting([...k].slice(0, 60).join(''), `There is no setting ${quoted(k)}.`);
      const key = k as SettingKey;
      if (v === undefined || same(v, current[key])) continue; // sent back as it was, along with what was changed
      if (locks.has(key)) {
        if (v === null) continue;
        throw new InvalidSetting(key, `This is fixed by ${locks.get(key)} on that machine.`);
      }
      if (key === 'spawn' && isRecord(v)) {
        const odd = Object.keys(v).find(x => !SPAWN_KEYS.has(x));
        if (odd !== undefined) throw new InvalidSetting('spawn', `There is no default ${quoted(odd)} for new sessions.`);
      }
      const value = v === null ? null : PARSE[key](key === 'spawn' && isRecord(v) && v.worktree === undefined ? { ...v, worktree: current.spawn.worktree } : v);
      if (key === 'shell' && value && value !== current.shell) await runnable(value as string);
      change[key] = value;
    }
    if (change.allowedHosts !== undefined) keepName((change.allowedHosts ?? []) as string[], via);
    if (!Object.keys(change).length) return;
    await save(change);
    if (change.autoUpdate === undefined || !update) return;
    const auto = change.autoUpdate === null ? defaults.autoUpdate : current.autoUpdate;
    if (update.state().auto !== auto) await update.act(auto ? 'auto-on' : 'auto-off'); // which comes back to follow()
  }

  /** Nobody takes away the name they are using to do so. For a request from another deck that is the name it finds this one under. */
  function keepName(next: string[], via: IncomingMessage | undefined): void {
    const h = via?.headers.host ? normalizeName(via.headers.host) : null;
    if (!h || next.includes(h) || config.allowedHosts.includes(h) || !current.allowedHosts.includes(h)) return;
    if (isIP(h) && h === (via?.socket.localAddress ?? '').replace(/^::ffff:(?=\d+\.)/i, '')) return; // always allowed, see auth.ts
    throw new InvalidSetting('allowedHosts', `This page reaches the server as ${quoted(h)}. Open it under another name to take this one out.`);
  }

  /** Someone used the switch of the update service itself. */
  function follow(): void {
    if (locks.has('autoUpdate') || !update) return;
    const auto = update.state().auto;
    if (auto === current.autoUpdate) return;
    if (stored.autoUpdate === undefined) { refresh(); return; }
    stored = { ...stored, autoUpdate: auto }; // whether or not it can be written down
    refresh();
    void inTurn(() => save({ autoUpdate: current.autoUpdate })).catch(() => undefined); // logged there
  }

  /* -------------------------------------------------------------- storage */

  const releaseSizes = new Map<string, { id: string; bytes: number }>(); // a finished release never changes
  let sizes: Sizes | undefined, sizedAt = 0, measuring: Promise<void> | undefined, generation = 0, stopped = false;
  let partial: Sizes = { versions: 0, thumbs: 0, uploads: 0, releases: 0, total: 0 };

  async function releasesSize(root: string, b: Budget): Promise<number> {
    let bytes = 0;
    const names = await fsp.readdir(root).catch(() => [] as string[]);
    for (const n of releaseSizes.keys()) if (!names.includes(n)) releaseSizes.delete(n);
    for (const n of names) {
      const p = path.join(root, n), st = await fsp.lstat(p).catch(() => null);
      if (!st?.isDirectory()) { bytes += st?.isFile() ? st.size : 0; continue; }
      const id = `${st.ino}:${st.mtimeMs}`, before = releaseSizes.get(n);
      if (before?.id === id) { bytes += before.bytes; continue; }
      const size = await bytesIn(p, b);
      bytes += size;
      if (/^[0-9a-f]{40,64}$/.test(n) && b.left > 0 && !b.off()) releaseSizes.set(n, { id, bytes: size });
    }
    return bytes;
  }

  async function measure(mine: number): Promise<void> {
    const began = now(), b: Budget = { left: t.maxEntries, off: () => stopped || mine !== generation };
    const out: Sizes = { versions: 0, thumbs: 0, uploads: 0, releases: 0, total: 0 };
    const add = (k: keyof Sizes, n: number): void => { if (k !== 'total') out[k] = n; out.total += n; if (!b.off()) partial = { ...out }; };
    const root = await fsp.realpath(config.dataDir), own = (what: keyof typeof PLACES): Promise<string | null> => ownFolder(root, what).catch(() => null);
    for (const what of CLEARABLE) { const dir = await own(what); if (dir) add(what, await bytesIn(dir, b)); }
    add('total', await bytesIn(root, b, new Set(Object.values(PLACES).map(p => path.join(root, ...p)))));
    const releases = await own('releases');
    if (releases) add('releases', await releasesSize(releases, b)); // tens of thousands of files, so they come last
    if (b.off()) return;
    sizes = out;
    sizedAt = began; // what came after that may have been missed
  }

  /** Measured in small steps between other work. Whoever asks waits a moment for it and is then given what there is. */
  async function storage(wait: boolean): Promise<Sizes> {
    if (!sizes || now() - sizedAt >= t.storageTtlMs || now() < sizedAt) {
      const run: Promise<void> = measuring ??= measure(generation).catch((e: unknown) => { log.warn('the data directory could not be measured', codeOf(e)); }).finally(() => { if (measuring === run) measuring = undefined; });
      if (wait || !sizes) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([run, new Promise<void>(r => { timer = setTimeout(r, t.storageWaitMs); })]);
        clearTimeout(timer);
      }
    }
    return { ...sizes ?? partial };
  }
  function forgetSizes(): void { generation++; measuring = undefined; sizes = undefined; partial = { versions: 0, thumbs: 0, uploads: 0, releases: 0, total: 0 }; }

  /* ---------------------------------------------------------------- clear */

  async function remove(what: Clearable): Promise<void> {
    const dir = await ownFolder(config.dataDir, what);
    if (!dir) return;
    const young = (st: Stats): boolean => st.mtimeMs > now() - t.uploadsKeepMs;
    const keep = (name: string, st: Stats): boolean => young(st) && (what === 'uploads' || /\.(?:tmp|part)$/.test(name)); // being written
    const out: Removed = { files: 0, failed: 0 };
    await removeIn(dir, keep, out);
    log.info(`cleared ${what}`, { files: out.files, ...(out.failed ? { failed: out.failed } : {}) });
    try { await hooks.cleared?.(what); } catch (e) { log.error(`clearing ${what}: its module failed`, e); }
    if (out.failed) throw new HttpError(500, 'not-cleared', `${out.failed} file${out.failed === 1 ? '' : 's'} could not be deleted.`);
  }

  /* -------------------------------------------------------------- restart */

  const launcher = Number(env.DECK_LAUNCHER); // compared with the parent: the variable may have been inherited, or the launcher be gone
  const underLauncher = (): boolean => (hooks.underLauncher ? hooks.underLauncher() : Number.isInteger(launcher) && launcher > 1 && process.ppid === launcher);
  const exit = hooks.exit ?? ((code: number) => {
    process.exitCode = code;
    process.kill(process.pid, 'SIGTERM');
    setTimeout(() => process.exit(code), 10_000);
  });
  let leaving = false;

  function restart(): () => void {
    const no = (code: string, message: string): never => { throw new HttpError(409, code, message); };
    if (!underLauncher()) no('no-launcher', 'This server was not started by its launcher, so nothing would start it again. Restart it where it was started.');
    if (leaving) no('restarting', 'It is already restarting.');
    const busy = connected.live?.busy() ? 'a message is being sent' : connected.uploads?.busy() ? 'a file is being uploaded' : hooks.busy?.() || false;
    if (busy) no('busy', `Not now: ${busy}. Try again in a moment.`);
    if (connected.update?.state().status === 'restarting' || readLine(path.join(config.dataDir, 'next'))) no('updating', 'A new version is about to be started anyway.');
    // The launcher allows three quick ones in a row. The next counts as a crash, and a release that is still on trial is left over two of those.
    const min = fs.existsSync(path.join(config.dataDir, 'trial.json')) ? t.trialMs : t.minUptimeMs, left = startedAt + min - now();
    if (left > 0) no('just-started', `It has only just started. Try again in ${Math.ceil(left / 1000)} s.`);
    const trouble = hooks.preflight?.();
    if (trouble) no('bad-config', `Not now: it would not come back. ${trouble}`);
    leaving = true;
    let gone = false;
    const leave = (): void => {
      if (gone) return;
      gone = true;
      log.info('restarting: asked for in the settings');
      exit(SWITCH_CODE); // nothing newer is waiting, so the launcher starts the same release again
    };
    setTimeout(leave, t.leaveMs);
    return leave;
  }

  /* ---------------------------------------------------------------- token */

  const rotations = new Limiter(t.rotations, now);
  let rotating = false;

  async function rotate(req: IncomingMessage): Promise<{ token: string; cookie: string }> {
    const auth = hooks.auth;
    if (!auth) throw new HttpError(501, 'unavailable', 'Replacing the token is not part of this build.');
    // Another deck signs in here with this very token. It would lock itself out, and nobody there meant to.
    const direct = req.headers.authorization === undefined && req.headers[HOP_HEADER] === undefined, who = direct ? auth.identify(req) : null;
    if (who?.via !== 'cookie') throw new HttpError(403, 'not-direct', 'You reach this server through another one, which signs in here with this token: a new one would cut that connection. Open this server under its own address and replace the token there.');
    if (tokenFixed()) throw new HttpError(409, 'locked', 'The token is set by DECK_TOKEN on that machine. Change it there and restart the server.');
    const files = { token: path.join(config.configDir, 'token'), key: path.join(config.configDir, 'cookie.key') };
    if (isLink(files.token) || isLink(files.key)) throw new HttpError(409, 'locked', 'The token is kept somewhere else and only linked from here. Change it there and restart the server.');
    if (readLine(files.token) !== config.token) throw new HttpError(409, 'locked', `This server was not started with the token in ${files.token}. Restart it first.`);
    const wait = rotations.blocked('*');
    if (wait) throw new RateLimited(wait);
    if (rotating) throw new HttpError(409, 'busy', 'The token is just being replaced.');
    rotating = true;
    rotations.hit('*');
    const token = randomBytes(32).toString('base64url'), cookieKey = randomBytes(32).toString('base64url');
    const tmp: string[] = [];
    try {
      tmp.push(await writeBeside(files.key, `${cookieKey}\n`), await writeBeside(files.token, `${token}\n`)); // whatever goes wrong, goes wrong here
      // In one go with the switch in memory. Should the second one fail, the old token goes on being right, here and after a restart.
      fs.renameSync(tmp[0]!, files.key);
      fs.renameSync(tmp[1]!, files.token);
    } catch (e) {
      for (const f of tmp) fs.rmSync(f, { force: true });
      log.error('the sign-in token was not replaced', codeOf(e));
      throw new HttpError(500, 'not-saved', `The new token could not be saved (${codeOf(e)}). The old one still counts.`);
    } finally { rotating = false; }
    const cookie = auth.replace(req, who, { token, cookieKey });
    log.info('the sign-in token was replaced; every other browser and deck is signed out');
    return { token, cookie };
  }

  /* ----------------------------------------------------------------- info */

  async function info(wait = true): Promise<NodeInfo> {
    const cliVersion = connected.host?.info().cliVersion;
    const remote = plainRemote(env.DECK_REMOTE?.trim() || readLine(path.join(config.dataDir, 'remote')));
    const held = await storage(wait), hub = hooks.hub?.();
    return {
      settings: structuredClone(current), defaults: structuredClone(defaults),
      about: {
        hostId: config.hostId, build: config.build, bind: listenAddresses(config.bind), port: config.port,
        dataDir: config.dataDir, configDir: config.configDir, claudeDir: config.claudeDir, claudeBin: config.claudeBin, ...(cliVersion ? { cliVersion } : {}),
        node: process.version, platform: process.platform, pid: process.pid, startedAt, ...(remote ? { remote } : {}), launcher: underLauncher(), ...(hub ? { hub } : {}),
      },
      storage: held,
      restartNeeded: (hooks.atStart ?? []).filter(k => !same(current[k], atBoot[k])),
      locked: [...locks.keys(), ...(tokenFixed() ? ['token'] : [])],
    };
  }

  return {
    get: () => current,
    chosen: key => locks.has(key) || stored[key] !== undefined,
    info,
    async set(patch, via) { await inTurn(() => apply(patch, via)); return info(false); },
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    async clear(what) {
      await inTurn(async () => { try { await remove(what); } finally { forgetSizes(); } });
      return info();
    },
    restart,
    rotate,
    connect(s) { connected = s; },
    start() {
      update = connected.update;
      if (!update || unfollow) return;
      unfollow = update.onChange(follow);
      // What was chosen here counts. With nothing chosen, the update service's own memory does.
      if (locks.has('autoUpdate') || stored.autoUpdate === undefined) refresh();
      else if (update.state().auto !== stored.autoUpdate) void update.act(stored.autoUpdate ? 'auto-on' : 'auto-off').catch((e: unknown) => log.warn('automatic updates could not be switched', e));
    },
    async stop() {
      stopped = true;
      unfollow?.();
      await queue;
    },
  };
}

/* ------------------------------------------------------------------ routes */

export function registerSettings(router: Router, services: Partial<Pick<Services, 'live' | 'uploads' | 'host' | 'update'>> & { settings: SettingsModule }): void {
  const { settings } = services;
  settings.connect(services);

  router.on('GET', 'settings', () => settings.info());

  router.on('POST', 'settings', async ctx => {
    try { return await settings.set(await ctx.json<SettingsPatch>(64 * 1024), ctx.req); } catch (e) {
      if (!(e instanceof InvalidSetting)) throw e;
      ctx.send(e.status, { error: e.code, message: e.message, field: e.field });
      return undefined;
    }
  });

  router.on('POST', 'settings/clear', async ctx => {
    const b = await ctx.json<{ what?: unknown } | null>(1024), what = CLEARABLE.find(w => w === b?.what);
    if (!what) throw new HttpError(400, 'bad-request', `what must be one of ${CLEARABLE.join(', ')}.`);
    return settings.clear(what);
  });

  router.on('POST', 'restart', ctx => {
    const leave = settings.restart();
    ctx.res.once('close', leave); // the answer is out, or nobody waits for it any more
    return { ok: true };
  });

  router.on('POST', 'token/rotate', async ctx => {
    const { token, cookie } = await settings.rotate(ctx.req);
    ctx.send(200, { ok: true, token }, { 'Set-Cookie': cookie, 'Cache-Control': 'no-store' });
  });
}
