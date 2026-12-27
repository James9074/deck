// Configuration: environment, then files in the config dir.
//
//   DECK_BIND           address to listen on, or several separated by commas (127.0.0.1 is always added unless a wildcard is given)
//   DECK_PORT           7433
//   DECK_TOKEN          sign-in token; otherwise generated once into <config>/token
//   DECK_DATA           ~/.local/share/deck
//   DECK_CONFIG         ~/.config/deck
//   DECK_CLAUDE_DIR     ~/.claude
//   DECK_CLAUDE_BIN     claude
//   DECK_ALLOWED_HOSTS  extra names this node may be reached under, separated by commas
//   DECK_ORIGIN         the one address the deck is opened under in a browser, e.g. http://deck.localhost:7433. Other names then lead
//                              there, and signing in works nowhere else. Cookies ignore ports, so every server on the same host name is
//                              sent the sign-in cookie: give this a name that nothing else uses
//   DECK_TRUSTED_PROXIES  addresses or subnets of reverse proxies whose X-Forwarded-For is believed, separated by commas
//   DECK_HOST_ID        short id in urls; otherwise derived from the machine name once and kept in <data>/host-id
//   DECK_HOST_NAME      name shown to the person
//   DECK_START          where new sessions start unless another folder is picked; otherwise the first there is of ~/dev, ~/code, ~/projects, ~/src
//   DECK_CLIENT_DIR     built client
//   DECK_MODE           node, or hub: no sessions here, only the page, the sign-in and the machines that joined (docs/hub.md)
//   DECK_GITEA_URL, DECK_GITEA_CLIENT_ID, DECK_GITEA_CLIENT_SECRET, DECK_USERS
//                              hub: signing in with Gitea, for these logins (separated by commas). Needs DECK_ORIGIN
//   DECK_EARS_URL, DECK_EARS_TOKEN
//                              dictation: the speech service (docs/voice.md), e.g. wss://ears.example
//
// <config>/hosts.json, mode 0600. The same file may be copied to every node (a node skips its own entry):
//   { "hosts": [ { "id": "desktop", "name": "Desktop", "url": "http://desktop:7433", "token": "..." } ],
//     "allowedHosts": ["deck.example"] }

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { homedir, hostname } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBuild } from './build.ts';
import type { Config, PeerConfig } from './services.ts';

/** The configuration is unusable. The message is for the person and holds no secrets. */
export class ConfigError extends Error { override name = 'ConfigError'; }

export type Env = Record<string, string | undefined>;
export interface LoadOptions { home?: string; hostname?: () => string; onWarn?: (msg: string) => void }

export interface VoiceConfig { url: string /* without a path */; token: string }
export interface GiteaConfig { url: string; clientId: string; clientSecret: string; users: string[] /* lowercase */ }

/** What the config holds beyond the shared contract. */
export interface FullConfig extends Config {
  mode: 'node' | 'hub';
  /** http(s)://name[:port], when the deck has an address of its own. */
  origin?: string;
  trustedProxies: string[];
  gitea?: GiteaConfig;
  voice?: VoiceConfig;
}

export const MIN_TOKEN = 16;
const HOST_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const isLoopback = (b: string): boolean => b === 'localhost' || b === '::1' || /^127\./.test(b);
/** Where people keep their work. The first that is there; else the first of all, made when something is first asked in it. */
const START = ['dev', 'code', 'projects', 'src'];
const isDir = (p: string): boolean => statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
const isWildcard = (b: string): boolean => b === '0.0.0.0' || b === '::';

const list = (s: string | undefined): string[] => (s ?? '').split(',').map(x => x.trim()).filter(Boolean);
const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

/** The repo or release root, whether running from source (server/config.ts) or from the bundle (dist/server/main.js). */
export function packageRoot(here: string = dirname(fileURLToPath(import.meta.url))): string {
  return basename(here) === 'server' && basename(dirname(here)) === 'dist' ? resolve(here, '../..') : resolve(here, '..');
}

export function loadConfig(env: Env = process.env, o: LoadOptions = {}): FullConfig {
  const warn = o.onWarn ?? (() => {});
  const home = o.home ?? homedir();
  const dir = (v: string | undefined, dflt: string): string => {
    const p = v?.trim() || dflt;
    return p === '~' || p.startsWith('~/') ? join(home, p.slice(1)) : isAbsolute(p) ? p : resolve(p);
  };
  const mode = env.DECK_MODE?.trim() || 'node';
  if (mode !== 'node' && mode !== 'hub') throw new ConfigError(`DECK_MODE must be node or hub: ${mode}`);
  const dataDir = dir(env.DECK_DATA, join(home, '.local/share/deck'));
  const configDir = dir(env.DECK_CONFIG, join(home, '.config/deck'));
  for (const d of [dataDir, configDir]) mkdirSync(d, { recursive: true, mode: 0o700 });

  const rawPort = env.DECK_PORT?.trim() || '7433';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`DECK_PORT is not a port number: ${rawPort}`);

  const binds = list(env.DECK_BIND);
  if (!binds.length) binds.push('127.0.0.1');

  const token = env.DECK_TOKEN?.trim() || secretFile(join(configDir, 'token'), () => randomBytes(32).toString('base64url'), warn);
  if (token.length < MIN_TOKEN) {
    const msg = `The sign-in token is shorter than ${MIN_TOKEN} characters`;
    if (!binds.every(isLoopback)) throw new ConfigError(`${msg}, and DECK_BIND reaches beyond this machine. Use a longer one`);
    warn(msg);
  }

  const system = (o.hostname ?? hostname)().toLowerCase().replace(/\.$/, '');
  const short = system.split('.')[0] ?? system;
  const file = loadHosts(join(configDir, 'hosts.json'));
  const givenId = env.DECK_HOST_ID?.trim();
  // A hub is nobody's tab, and its machine name is that of a container.
  const { id: hostId, was: hostWas } = mode === 'hub' && !givenId ? { id: 'hub', was: [] } : loadHostId(givenId, dataDir, system);
  const own = file.hosts.find(h => h.id === hostId);

  const origin = parseOrigin(env.DECK_ORIGIN?.trim());
  const gitea = mode === 'hub' ? parseGitea(env, origin) : undefined;
  const trustedProxies = list(env.DECK_TRUSTED_PROXIES), voice = parseVoice(env);
  addressList(trustedProxies, p => { throw new ConfigError(`DECK_TRUSTED_PROXIES: ${p} is neither an address nor a subnet such as 10.0.0.0/8`); });

  const allowedHosts = uniq([
    'localhost', '127.0.0.1', '::1', system, short, `${short}.local`, ...(origin ? [new URL(origin).hostname] : []),
    ...binds.filter(b => !isWildcard(b)), ...list(env.DECK_ALLOWED_HOSTS), ...file.allowedHosts,
  ].map(normalizeName).filter((h): h is string => h !== null));

  return {
    mode, hostId, ...(hostWas.length ? { hostWas } : {}),
    hostName: env.DECK_HOST_NAME?.trim() || own?.name || (mode === 'hub' ? 'Hub' : machineName() || short || hostId),
    bind: binds.join(','), port, token, allowedHosts, dataDir, configDir, home,
    clientDir: dir(env.DECK_CLIENT_DIR, join(packageRoot(), 'dist/client')),
    startDir: dir(env.DECK_START, START.map(x => join(home, x)).find(isDir) ?? join(home, START[0]!)),
    claudeDir: dir(env.DECK_CLAUDE_DIR, join(home, '.claude')),
    claudeBin: env.DECK_CLAUDE_BIN?.trim() || findClaude(env, home),
    peers: file.hosts.filter(h => h.id !== hostId),
    build: readBuild(),
    trustedProxies, ...(origin ? { origin } : {}), ...(gitea ? { gitea } : {}), ...(voice ? { voice } : {}),
  };
}

function parseVoice(env: Env): VoiceConfig | undefined {
  const raw = env.DECK_EARS_URL?.trim(), token = env.DECK_EARS_TOKEN?.trim();
  if (!raw && !token) return undefined;
  let u: URL | undefined;
  try { u = new URL(raw ?? ''); } catch { /* below */ }
  // The token goes there, and so does what somebody says.
  if (!u || u.username || u.password || u.pathname !== '/' || u.search || u.hash || (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && isLoopback(u.hostname)))) throw new ConfigError('DECK_EARS_URL must be an address such as wss://ears.example and nothing more');
  if (!token || token.length < MIN_TOKEN) throw new ConfigError('DECK_EARS_URL needs DECK_EARS_TOKEN');
  return { url: u.origin === 'null' ? `${u.protocol}//${u.host}` : u.origin, token };
}

function parseOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let u: URL | undefined;
  try { u = new URL(raw); } catch { /* below */ }
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash || !normalizeName(u.hostname)) {
    throw new ConfigError(`DECK_ORIGIN must be an address such as http://deck.localhost:7433 and nothing more: ${raw}`);
  }
  return u.origin;
}

function parseGitea(env: Env, origin: string | undefined): GiteaConfig | undefined {
  const get = (name: string): string => env[`DECK_${name}`]?.trim() ?? '';
  const names = ['GITEA_URL', 'GITEA_CLIENT_ID', 'GITEA_CLIENT_SECRET', 'USERS'], missing = names.filter(n => !get(n));
  if (missing.length === names.length) return undefined;
  if (missing.length) throw new ConfigError(`Signing in with Gitea also needs ${missing.map(n => `DECK_${n}`).join(', ')}`);
  if (!origin) throw new ConfigError('Signing in with Gitea needs DECK_ORIGIN: that is where it sends the browser back to');
  let u: URL | undefined;
  try { u = new URL(get('GITEA_URL')); } catch { /* below */ }
  // The client secret goes there, and what comes back decides who gets in.
  if (!u || u.username || u.password || u.search || u.hash || (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname)))) {
    throw new ConfigError('DECK_GITEA_URL must be an address such as https://git.example');
  }
  const users = list(get('USERS')).map(x => x.toLowerCase()), odd = users.find(x => !/^[a-z0-9_][a-z0-9._-]*$/.test(x));
  if (!users.length || odd !== undefined) throw new ConfigError(`DECK_USERS must be Gitea logins separated by commas${odd === undefined ? '' : `: ${odd}`}`);
  return { url: u.origin + u.pathname.replace(/\/+$/, ''), clientId: get('GITEA_CLIENT_ID'), clientSecret: get('GITEA_CLIENT_SECRET'), users };
}

/** Addresses and subnets to look others up in. `bad` is told about entries that are neither. */
export function addressList(entries: string[], bad: (entry: string) => void = () => {}): BlockList {
  const out = new BlockList();
  for (const e of entries) {
    const [, address = '', bits] = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(e) ?? [], v = isIP(address), family = v === 6 ? 'ipv6' : 'ipv4';
    if (!v || Number(bits ?? 0) > (v === 6 ? 128 : 32)) { bad(e); continue; }
    if (bits === undefined) out.addAddress(address, family); else out.addSubnet(address, Number(bits), family);
  }
  return out;
}

/** Addresses to listen on. Loopback is always one of them so that the launcher's health check works. */
export function listenAddresses(bind: string): string[] {
  const binds = uniq(list(bind).map(b => (b === 'localhost' ? '127.0.0.1' : b)));
  if (binds.some(isWildcard)) return [binds.includes('::') ? '::' : '0.0.0.0'];
  return binds.some(isLoopback) ? binds : ['127.0.0.1', ...binds];
}

/** Lowercase host without brackets, port or trailing dot; null when it is not a plain host name or address. */
export function normalizeName(raw: string): string | null {
  let h = raw.trim().toLowerCase();
  const v6 = /^\[([0-9a-f:.]+)\](?::\d+)?$/.exec(h);
  if (v6) return isIP(v6[1]!) === 6 ? v6[1]! : null;
  if (isIP(h) === 6) return h;
  h = h.replace(/:\d+$/, '').replace(/\.$/, '');
  return /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(h) ? h : null;
}

/* ------------------------------------------------------------------ files */

/** Read a secret kept in a private file, creating it on first use. */
export function secretFile(file: string, create: () => string, warn: (msg: string) => void = () => {}): string {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const mode = statSync(file).mode & 0o777;
      if (mode & 0o077) { chmodSync(file, 0o600); warn(`${file} was open to other users (mode ${mode.toString(8)}); it is 600 now`); }
      const v = readFileSync(file, 'utf8').trim();
      if (!v) throw new ConfigError(`${file} is empty. Delete it to have a new one generated`);
      return v;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    try {
      const v = create();
      writeFileSync(file, v + '\n', { mode: 0o600, flag: 'wx' }); // wx: another process starting at the same moment must not end up with a different one
      return v;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new ConfigError(`${file} could not be created`);
}

/** <data>/host-id: the id, then any it had before, one to a line. Kept, because a laptop's host name changes with the network it is on, and
 *  the id is in urls and saved layouts. */
function loadHostId(given: string | undefined, dataDir: string, system: string): { id: string; was: string[] } {
  const file = join(dataDir, 'host-id');
  let kept: string[] = [];
  try { kept = readFileSync(file, 'utf8').split('\n').map(x => x.trim()).filter(x => HOST_ID.test(x) && x !== 'self').slice(0, 8); } catch { /* first run */ }
  if (given) {
    if (!HOST_ID.test(given) || given === 'self') throw new ConfigError(`DECK_HOST_ID must be lowercase letters, digits, - and _ (and not "self"): ${given}`);
    return { id: given, was: kept.filter(x => x !== given) };
  }
  if (kept[0]) return { id: kept[0], was: kept.slice(1).filter(x => x !== kept[0]) };
  const id = hostSlug(system);
  writeFileSync(file, id + '\n', { mode: 0o600 });
  return { id, was: [] };
}

export function hostSlug(name: string): string {
  const s = (name.toLowerCase().split('.')[0] ?? '').replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '');
  return !s || s === 'self' ? 'host' : s;
}

function machineName(): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try { return execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined; } catch { return undefined; }
}

interface HostsFile { hosts: PeerConfig[]; allowedHosts: string[] }

export function loadHosts(file: string): HostsFile {
  let text: string, mode: number;
  try { text = readFileSync(file, 'utf8'); mode = statSync(file).mode & 0o777; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { hosts: [], allowedHosts: [] };
    throw new ConfigError(`${file} could not be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ConfigError(`${file} is not valid JSON`); }
  const top = (Array.isArray(raw) ? { hosts: raw } : raw) as Record<string, unknown> | null;
  if (!top || typeof top !== 'object') throw new ConfigError(`${file} must hold an object or a list`);
  const entries = top.hosts ?? [];
  if (!Array.isArray(entries)) throw new ConfigError(`${file}: "hosts" must be a list`);
  if (mode & 0o077 && entries.some(h => !!(h as Partial<PeerConfig> | null)?.token)) throw new ConfigError(`${file} holds tokens and other users can read it (mode ${mode.toString(8)}). Run: chmod 600 ${file}`);
  const hosts = entries.map((h, i) => parsePeer(h, `${file}: host ${i + 1}`));
  const twice = hosts.find((h, i) => hosts.findIndex(x => x.id === h.id) !== i);
  if (twice) throw new ConfigError(`${file}: the id "${twice.id}" is used twice`);
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim()) : []);
  return { hosts, allowedHosts: strings(top.allowedHosts) };
}

function parsePeer(v: unknown, where: string): PeerConfig {
  const h = (v ?? {}) as Record<string, unknown>;
  const id = typeof h.id === 'string' ? h.id.trim() : '';
  if (!HOST_ID.test(id) || id === 'self') throw new ConfigError(`${where} needs an "id" of lowercase letters, digits, - and _ (and not "self")`);
  const token = typeof h.token === 'string' ? h.token.trim() : '';
  if (token && !/^[\x21-\x7e]+$/.test(token)) throw new ConfigError(`${where} ("${id}") has a token with characters that cannot be sent`);
  let url: URL;
  try { url = new URL(String(h.url ?? '')); } catch { throw new ConfigError(`${where} ("${id}") needs a "url" such as http://machine:7433`); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new ConfigError(`${where} ("${id}"): the url must be http(s)://machine:port and nothing more`);
  return { id, name: typeof h.name === 'string' && h.name.trim() ? h.name.trim().slice(0, 80) : id, url: url.origin, token };
}

/** Under launchd or systemd PATH is minimal and usually lacks the installer's directory. */
function findClaude(env: Env, home: string): string {
  const runnable = (p: string): boolean => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
  if ((env.PATH ?? '').split(delimiter).some(d => d && runnable(join(d, 'claude')))) return 'claude';
  return [join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', join(home, '.claude/local/claude')].find(runnable) ?? 'claude';
}
