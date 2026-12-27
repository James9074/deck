#!/usr/bin/env node
// Runs the deck: starts ptyd and the current release's server, restarts them, switches releases and goes back when one is bad.
// One file, no dependencies, so it can be copied into <data> and outlive every release. See docs/updates.md.
//
//   launcher.mjs [run]             run in the foreground (what launchd and systemd start)
//   launcher.mjs install [--build] first release, copy of this file, service file (run it from a checkout)
//   launcher.mjs status            what is running
//   launcher.mjs rollback [sha]    go back to the previous release, or to one that is still on disk
//   launcher.mjs env               which node, claude and PATH would be used
//   launcher.mjs join HUB CODE     make this machine a tab on a hub (docs/hub.md); the code comes from the hub's page
//   launcher.mjs leave             and no longer
//
// Files in <data>: current, previous, next (from the updater), wanted (from a person), all holding release names; trial.json,
// rollback.json, launcher.json, launcher.lock, releases/<sha>/, logs/. And launcher.mjs, launcher-*: see LOADER.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

export const VERSION = 1;
/** The server's way of saying "start the release named in <data>/next". */
export const SWITCH_CODE = 75;
/** PTYD_EXIT.alreadyRunning in server/ptyd/protocol.ts. */
const PTYD_ALREADY_RUNNING = 3;

const ms = (name, dflt) => { const n = Number(process.env[`DECK_LAUNCHER_${name}`]); return Number.isFinite(n) && n > 0 ? n : dflt; };
const T = {
  poll: ms('POLL_MS', 250), // how often to look at a server that is new or on trial
  idle: ms('IDLE_MS', 1000), // at one that has settled
  health: ms('HEALTH_MS', 20_000), // a new release must answer /healthz within this
  probe: ms('PROBE_MS', 1000), // how often one on trial is asked again
  answer: ms('ANSWER_MS', 2000), // how long an answer may take
  silent: ms('SILENT_MS', 20_000), // one on trial that has answered nothing for this long is bad
  trial: ms('TRIAL_MS', 60_000), // how long it has to answer, in one piece, to be good; the second crash before that is one too many
  watch: ms('WATCH_MS', 10_000), // how often a settled server is asked
  wedged: ms('WEDGED_MS', 60_000), // a settled server that has answered nothing for this long is started again
  backoff: ms('BACKOFF_MS', 500),
  backoffMax: ms('BACKOFF_MAX_MS', 30_000),
  steady: ms('STEADY_MS', 60_000), // this long without a crash resets the backoff
  stop: ms('STOP_MS', 10_000), // between SIGTERM and SIGKILL
  ptydStop: ms('PTYD_STOP_MS', 2000), // how long to wait for a ptyd without shells to end
};
const LOG_MAX = 8 * 1024 * 1024;
const MAX_TRIAL_BOOTS = 3;
const SELF = fileURLToPath(import.meta.url);

/**
 * <data>/launcher.mjs, the file the service starts. A release may bring a new launcher, and a launcher that does not come up could not be
 * repaired by any release after it. So the one the service names never changes by itself; it runs launcher-current.mjs and goes back to
 * launcher-previous.mjs when that one fails. Commands by hand go through it too. It relies on nothing but start() below.
 */
export const LOADER = `#!/usr/bin/env node
// Written by "launcher.mjs install" and left alone by updates. Runs launcher-current.mjs, which a release may replace. One that does not
// come up twice in a row, or does not load, gives way to launcher-previous.mjs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
const at = name => new URL('./launcher-' + name, import.meta.url);
const read = name => { try { return fs.readFileSync(at(name), 'utf8'); } catch { return ''; } };
const back = why => {
  console.error('launcher: ' + why + '; going back to the one before it');
  try {
    const refused = createHash('sha256').update(read('current.mjs')).digest('hex');
    fs.renameSync(at('previous.mjs'), at('current.mjs'));
    fs.rmSync(at('trial'), { force: true });
    fs.writeFileSync(at('refused'), refused);
  } catch (e) { console.error('launcher: ' + e.message); }
};
if (process.argv[2] === 'run' && fs.existsSync(at('trial')) && read('previous.mjs')) {
  const starts = Number(read('trial')) || 0;
  if (starts >= 2) back('the new launcher did not come up');
  else try { fs.writeFileSync(at('trial'), String(starts + 1)); } catch (e) { console.error('launcher: ' + e.message); }
}
const load = async again => {
  const m = await import(at('current.mjs').href + again);
  if (typeof m.start !== 'function') throw new Error('launcher-current.mjs has no start()');
  return m;
};
let m;
try { m = await load(''); } catch (e) {
  if (!read('previous.mjs')) throw e;
  console.error(e);
  back('the new launcher does not load');
  m = await load('?again');
}
m.start();
`;
const sha256 = text => createHash('sha256').update(text).digest('hex');

const sleep = t => new Promise(r => setTimeout(r, t));
const say = (msg, extra) => console.log(`${new Date().toISOString()} launcher: ${msg}${extra ? ` ${JSON.stringify(extra)}` : ''}`);

/* ------------------------------------------------------------------- files */

const readText = f => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const isExec = f => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
const rm = f => { try { fs.rmSync(f, { force: true }); } catch { /* it is only a marker */ } };

/** Replace a file so that a power cut leaves the old content or the new, never half of it. */
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, typeof data === 'string' ? data : `${JSON.stringify(data, null, 1)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { rm(tmp); throw e; }
}

/** A disk that is full must not take the service down: state files are best effort once something is running. */
function tryWrite(file, data) {
  try { writeAtomic(file, data); return true; } catch (e) { say(`cannot write ${path.basename(file)}: ${e.message}`); return false; }
}

const RELEASE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/; // a name, never a path

/* --------------------------------------------------------------- processes */

// On Linux an ended process whose parent never asks about it still answers (server/alive.ts).
const alive = pid => {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
  if (process.platform !== 'linux') return true;
  try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return !/^[ZXx]/.test(s.slice(s.lastIndexOf(')') + 2)); } catch (e) { return e.code !== 'ENOENT'; }
};

/** When a process started, as an opaque string. Together with the pid it survives pid reuse. */
export function procStart(pid) {
  try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] ?? ''; } catch { /* not Linux, or gone */ }
  const r = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' } });
  return r.status === 0 ? r.stdout.trim() : '';
}
const same = rec => !!rec && alive(rec.pid) && (!rec.start || procStart(rec.pid) === rec.start);

async function kill(pid, isGone, graceMs = T.stop) {
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  for (let t = 0; t < graceMs; t += 50) { if (isGone()) return; await sleep(50); }
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  for (let t = 0; t < 2000 && !isGone(); t += 50) await sleep(50);
}

/** Take the single instance lock. Returns null when it is ours, else the record of whoever holds it. */
export function takeLock(file, me = { pid: process.pid, start: procStart(process.pid), at: Date.now() }) {
  for (let i = 0; i < 5; i++) {
    try { fs.writeFileSync(file, JSON.stringify(me), { flag: 'wx', mode: 0o600 }); return null; } catch (e) {
      // A full or read-only disk is no reason to keep the deck down: it may be how the person gets to clean up.
      if (e.code !== 'EEXIST') { say(`cannot write the lock: ${e.message}`); return null; }
    }
    const held = readJson(file);
    if (!held) { // being written this instant, or left empty by a crash
      let age = 0;
      try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { continue; }
      if (age < 2000) { spawnSync('/bin/sleep', ['0.2']); continue; }
    } else if (held.pid === me.pid || same(held)) return held.pid === me.pid ? null : held;
    const aside = `${file}.stale.${process.pid}`;
    try { fs.renameSync(file, aside); } catch { continue; }
    const moved = readJson(aside);
    if (moved && same(moved)) { // someone took it between the check and the rename: give it back
      try { fs.linkSync(aside, file); } catch { /* already retaken */ }
      rm(aside);
      return moved;
    }
    rm(aside);
  }
  return readJson(file) ?? { pid: 0 };
}

/* ------------------------------------------------------------- environment */

/** KEY=VALUE lines, # comments, optional quotes and "export". */
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

const which = (name, dirs) => dirs.map(d => path.join(d, name)).find(isExec) ?? '';

/**
 * launchd and systemd start services with a bare PATH, so the usual places are added. The person's own PATH (recorded in the service
 * file at install time) and DECK_PATH come first.
 */
export function searchDirs(env, home, exists = d => fs.existsSync(d)) {
  const wanted = [
    ...(env.DECK_PATH ?? '').split(':'), ...(env.PATH ?? '').split(':'),
    path.join(home, '.local/bin'), path.join(home, 'bin'), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin',
    path.join(home, '.volta/bin'), path.join(home, '.bun/bin'), path.join(home, '.npm-global/bin'), path.join(home, '.cargo/bin'),
    '/home/linuxbrew/.linuxbrew/bin', '/snap/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ];
  return [...new Set(wanted)].filter(d => path.isAbsolute(d) && exists(d));
}

/**
 * The path node was started by is preferred over the resolved one: Homebrew's /opt/homebrew/bin/node survives an upgrade, while the
 * Cellar path it points to is deleted under a running launcher.
 */
export function findNode(env, dirs, argv0 = process.argv0, execPath = process.execPath) {
  const ok = f => f && path.isAbsolute(f) && isExec(f);
  return [env.DECK_NODE, argv0, which('node', dirs.filter(d => { try { return fs.realpathSync(path.join(d, 'node')) === fs.realpathSync(execPath); } catch { return false; } })), execPath, which('node', dirs)].find(ok) ?? '';
}

export function findClaude(env, dirs, home) {
  const set = env.DECK_CLAUDE_BIN;
  if (set) return path.isAbsolute(set) ? set : which(set, dirs) || set;
  return which('claude', [...dirs, path.join(home, '.claude/local')]);
}

/** What ptyd and the server are started with. */
export function childEnv(base, home) {
  const env = { ...base };
  // Started from inside a Claude session (someone trying things out): that session's variables must not reach new sessions.
  if (env.CLAUDECODE || env.AI_AGENT) for (const k of Object.keys(env)) if (/^(CLAUDECODE|CLAUDE_|ANTHROPIC|AI_AGENT)/.test(k)) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('DECK_LAUNCHER_')) delete env[k];
  const dirs = searchDirs(env, home);
  const node = findNode(env, dirs), claude = findClaude(env, dirs, home);
  if (node && !which('node', dirs)) dirs.push(path.dirname(node));
  env.PATH = dirs.join(':');
  env.HOME ??= home;
  env.LANG ??= process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'; // services start without one, and the TUI draws with UTF-8
  if (node) env.DECK_NODE = node;
  if (claude) env.DECK_CLAUDE_BIN = claude;
  return { env, node, claude };
}

export function locate(env = process.env, args = {}) {
  const home = env.HOME || os.homedir();
  const data = path.resolve(args.data ?? env.DECK_DATA ?? path.join(home, '.local/share/deck'));
  const config = path.resolve(env.DECK_CONFIG ?? path.join(home, '.config/deck'));
  return { home, data, config };
}

/** The server always listens on loopback as well as on whatever else DECK_BIND names (server/config.ts). */
export function healthTarget(env) {
  const binds = (env.DECK_BIND ?? '').split(',').map(b => b.trim());
  const host = binds.includes('::') ? '::1' : binds.find(b => b === '::1' || /^127\./.test(b)) ?? '127.0.0.1';
  return { host, port: Number(env.DECK_PORT) || 7433 };
}

/** Asking failed on this side: that says nothing about the server. */
const OURS = new Set(['EMFILE', 'ENFILE', 'EADDRNOTAVAIL', 'ENOBUFS', 'ENOMEM']);

/** '' when the server is well, else what is wrong; null when it could not be asked. */
function checkHealth({ host, port }, sha) {
  return new Promise(resolve => {
    const req = http.get({ host, port, path: '/healthz', agent: false }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (body.length < 4096) body += d; });
      res.on('error', e => done(e.message));
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(body); } catch { /* not ours */ }
        if (res.statusCode !== 200 || !j?.ok) done(`answered ${res.statusCode}`);
        else if (j.sha && j.sha !== sha) done(`a different release (${String(j.sha).slice(0, 12)}) answers on port ${port}`);
        else done('');
      });
    });
    const done = v => { clearTimeout(late); resolve(v); req.destroy(); };
    const late = setTimeout(() => done(`no answer in ${T.answer / 1000} s`), T.answer);
    req.on('error', e => done(OURS.has(e.code) ? null : e.message || e.code || 'no connection'));
  });
}

/** The pid of whoever answers on ptyd's socket, or 0. Frame layout and hello are the stable part of server/ptyd/protocol.ts. */
export function askPtyd(socket, timeoutMs = 2000) {
  return new Promise(resolve => {
    const hello = Buffer.from(JSON.stringify({ t: 'hello', magic: 'deck-ptyd', v: 1, min: 1 }));
    const head = Buffer.alloc(5);
    head[0] = 1;
    head.writeUInt32BE(hello.length, 1);
    const c = net.connect(socket);
    let got = Buffer.alloc(0);
    const done = pid => { clearTimeout(late); c.destroy(); resolve(pid); };
    const late = setTimeout(() => done(0), timeoutMs);
    c.on('error', () => done(0));
    c.on('close', () => done(0));
    c.on('connect', () => c.write(Buffer.concat([head, hello])));
    c.on('data', d => {
      got = Buffer.concat([got, d]);
      if (got.length < 5 || got.length < 5 + got.readUInt32BE(1)) return;
      try { const m = JSON.parse(got.subarray(5, 5 + got.readUInt32BE(1)).toString('utf8')); done(m.t === 'hello' && Number.isInteger(m.pid) && m.pid > 1 ? m.pid : 0); } catch { done(0); }
    });
  });
}

/* ---------------------------------------------------------------- launcher */

class Launcher {
  constructor({ home, data, config }) {
    this.home = home; this.data = data; this.config = config;
    const names = ['current', 'previous', 'next', 'wanted', 'trial.json', 'rollback.json', 'launcher.json', 'launcher.lock', 'launcher.mjs', 'launcher-current.mjs', 'launcher-previous.mjs', 'launcher-trial', 'launcher-refused'];
    this.f = Object.fromEntries(names.map(n => [n, path.join(data, n)]));
    this.stopping = false;
    this.run = null; // the server
    this.ptyd = null;
    this.trial = null;
    this.reached = ''; // where a server has answered since this launcher started
    this.settledSelf = false; // the trial of this launcher itself is over, or is another file's by now
    this.status = { pid: process.pid, start: procStart(process.pid), version: VERSION, startedAt: Date.now(), server: null, ptyd: null };
  }

  dir(sha) { return path.join(this.data, 'releases', sha); }
  valid(sha) { return !!sha && RELEASE.test(sha) && isFile(path.join(this.dir(sha), 'dist/server/main.js')); }
  save() { tryWrite(this.f['launcher.json'], this.status); }
  baseEnv() { return { ...parseEnvFile(readText(path.join(this.config, 'env'))), ...process.env }; }

  /** The release to run at boot. `current` wins; a damaged one falls back to the previous, then to the newest on disk. */
  bootRelease() {
    for (const n of ['current', 'previous']) { const s = readText(this.f[n]); if (this.valid(s)) return s; }
    let names = [];
    try { names = fs.readdirSync(path.join(this.data, 'releases')); } catch { /* nothing installed */ }
    const at = s => fs.statSync(path.join(this.dir(s), 'dist/server/main.js')).mtimeMs;
    return names.filter(s => this.valid(s)).sort((a, b) => at(b) - at(a))[0] ?? '';
  }

  log(name) {
    const file = path.join(this.data, 'logs', `${name}.log`);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX) { fs.copyFileSync(file, `${file}.1`); fs.truncateSync(file, 0); }
      const fd = fs.openSync(file, 'a', 0o600);
      return { file, fd, from: fs.fstatSync(fd).size };
    } catch (e) { say(`cannot open ${name}.log: ${e.message}`); return { file, fd: 'ignore', from: 0 }; }
  }

  async main() {
    fs.mkdirSync(path.join(this.data, 'logs'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.data, 'releases'), { recursive: true, mode: 0o700 });
    const held = takeLock(this.f['launcher.lock']);
    if (held) { say(`already running for ${this.data} (pid ${held.pid})`); this.uncountStart(); return 3; }
    process.on('exit', () => { if (readJson(this.f['launcher.lock'])?.pid === process.pid) rm(this.f['launcher.lock']); });
    for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => void this.stop(s));
    for (const s of [process.stdout, process.stderr]) s.on('error', () => { /* whoever started this has gone; the children have their own logs */ });
    const tick = setInterval(() => this.trimLogs(), 600_000);
    tick.unref();

    const before = readJson(this.f['launcher.json']);
    // A launcher that died (power cut, kill -9) leaves its server holding the port, and ptyd holding the shells.
    if (same(before?.server)) { say(`stopping a server left by an earlier launcher (pid ${before.server.pid})`); await kill(before.server.pid, () => !alive(before.server.pid)); }
    if (same(before?.ptyd)) { say(`keeping ptyd (pid ${before.ptyd.pid}) and its shells`); this.adopt(before.ptyd); }
    this.save();
    await this.supervise();
    return 0;
  }

  /* ------------------------------------------------------------- the server */

  async supervise() {
    let sha = this.resume();
    let fails = 0, switches = 0;
    while (!this.stopping) {
      if (!sha) {
        say(`no release in ${path.join(this.data, 'releases')}; run "launcher.mjs install" from a checkout`);
        sha = await this.pause(T.backoffMax, '') || this.bootRelease();
        continue;
      }
      this.ensurePtyd(sha);
      const run = this.startServer(sha);
      if (!run) { sha = await this.pause(Math.min(T.backoffMax, T.backoff * 2 ** fails++), sha) || sha; continue; }
      const end = await this.watch(run);
      this.status.server = null;
      if (this.stopping) break;

      // Merges come in bursts: a release still on trial that has behaved so far is the better one to fall back to first.
      const next = this.moveOn(sha, undefined, this.trial && run.healthy && !end.unhealthy && !this.trial.crashes ? sha : '');
      if (next) { sha = next; fails = 0; continue; }
      if (run.up >= T.steady) { fails = 0; switches = 0; }
      if (end.code === SWITCH_CODE && ++switches <= 3) { say('restarting on request'); continue; } // nothing newer: just start again
      const why = end.unhealthy ?? this.crashText(run, end);
      say(`server ${sha.slice(0, 12)} ${why}`);

      if (this.trial) {
        this.trial.crashes++;
        if (end.unhealthy || this.trial.crashes >= 2) {
          const back = this.rollback(end.unhealthy ?? `crashed twice before it had run for a minute: ${why}`);
          if (back) { sha = back; fails = 0; continue; }
        }
        if (this.trial) tryWrite(this.f['trial.json'], this.trial);
      }
      const asked = await this.pause(Math.min(T.backoffMax, T.backoff * 2 ** fails++), sha);
      if (asked) { sha = asked; fails = 0; } else if (!this.trial && !this.valid(sha)) sha = this.bootRelease();
    }
    await this.stopped;
  }

  /** Where to start: what a person asked for, a release that was ready when the power went, an unfinished trial, or the current one. */
  resume() {
    const t = readJson(this.f['trial.json']), unfinished = !!t && this.valid(t.sha);
    const boot = unfinished ? t.sha : this.bootRelease();
    const to = this.moveOn(boot, unfinished ? t.from ?? '' : boot);
    if (to) return to;
    if (unfinished) {
      this.trial = { sha: t.sha, from: t.from ?? '', via: t.via ?? '', at: t.at ?? Date.now(), crashes: t.crashes ?? 0, boots: (t.boots ?? 1) + 1 };
      if (this.trial.boots > MAX_TRIAL_BOOTS) {
        const back = this.rollback('the launcher was restarted three times before it ran for a minute');
        if (back) return back;
      }
      tryWrite(this.f['trial.json'], this.trial);
      return this.trial ? this.trial.sha : t.sha;
    }
    rm(this.f['trial.json']);
    if (boot && readText(this.f.current) !== boot) tryWrite(this.f.current, boot);
    return boot;
  }

  /**
   * Leaves a release whose server has ended for one that is waiting; returns that one, or ''. What a person asked for and what the updater
   * has ready are separate files, so that neither can undo the other: the person's goes first and cancels the updater's. A file is removed
   * only once it has been acted on, so that a power cut loses nothing.
   */
  moveOn(running, from = this.trial ? this.trial.from : running, via = '') {
    const wanted = readText(this.f.wanted), ready = readText(this.f.next);
    for (const n of [wanted, ready]) if (n && !this.valid(n)) say(`asked for ${n.slice(0, 80)}, which is not a release; ignored`);
    const asked = this.valid(wanted), to = asked ? wanted : ready, go = to !== running && this.valid(to);
    if (go) this.beginTrial(to, from, asked ? '' : via);
    for (const n of ['wanted', 'next']) rm(this.f[n]);
    return go ? to : '';
  }

  /** `from` is the last release that proved itself. `via` is a newer one that was on trial and doing well. */
  beginTrial(sha, from, via = '') {
    say(`switching to ${sha.slice(0, 12)}`, { from: (via || from).slice(0, 12) });
    this.trial = { sha, from: from === sha ? '' : from, via: via === sha ? '' : via, at: Date.now(), crashes: 0, boots: 1 };
    tryWrite(this.f['trial.json'], this.trial);
    return sha;
  }

  confirm() {
    const t = this.trial;
    this.trial = null;
    if (t.from && t.from !== t.sha) tryWrite(this.f.previous, t.from);
    tryWrite(this.f.current, t.sha);
    const r = readJson(this.f['rollback.json']);
    if (r && !r.resolvedAt && r.to !== t.sha) tryWrite(this.f['rollback.json'], { ...r, resolvedAt: Date.now() });
    rm(this.f['trial.json']); // last: cut short before this, it is simply confirmed again
    say(`${t.sha.slice(0, 12)} is good`);
    this.refreshSelf(t.sha);
  }

  /** Returns the release to go back to, or '' when there is none and the only choice is to keep trying. */
  rollback(reason) {
    const t = this.trial, current = readText(this.f.current);
    const proven = this.valid(t.from) ? t.from : this.valid(current) && current !== t.sha ? current : '';
    const via = this.valid(t.via) && t.via !== proven ? t.via : '';
    const to = via || proven;
    if (!to) { say(`${t.sha.slice(0, 12)} ${reason}; there is no earlier release to go back to`); return ''; }
    recordRollback(this.f['rollback.json'], { sha: t.sha, to, reason, at: Date.now() });
    rm(this.f.next);
    say(`rolling back to ${to.slice(0, 12)}: ${reason}`);
    if (via) return this.beginTrial(via, proven);
    this.trial = null;
    rm(this.f['trial.json']);
    tryWrite(this.f.current, to);
    return to;
  }

  startServer(sha) {
    const { env, node, claude } = childEnv(this.baseEnv(), this.home);
    if (!node) { say('node not found; set DECK_NODE'); return null; }
    if (!claude) say('claude not found on PATH; set DECK_CLAUDE_BIN or DECK_PATH');
    const log = this.log('server');
    const child = spawn(node, ['--enable-source-maps', path.join(this.dir(sha), 'dist/server/main.js')], {
      cwd: this.home, stdio: ['ignore', log.fd, log.fd],
      env: { ...env, DECK_DATA: this.data, DECK_CONFIG: this.config, DECK_LAUNCHER: String(process.pid), DECK_RELEASE: sha },
    });
    if (typeof log.fd === 'number') fs.closeSync(log.fd);
    const run = { sha, child, log, target: healthTarget(env), end: null, wake: null, healthy: false, up: 0, good: 0, silent: 0, unasked: 0, misses: 0 };
    const ended = end => { run.end ??= end; run.wake?.(); };
    child.once('error', e => ended({ error: e.message }));
    child.once('exit', (code, signal) => ended({ code, signal }));
    // Not a race with a promise that lasts as long as the server: every round of that would stay in memory.
    run.tick = t => new Promise(resolve => {
      if (run.end) { resolve(); return; }
      const timer = setTimeout(() => run.wake(), t);
      run.wake = () => { clearTimeout(timer); run.wake = null; resolve(); };
    });
    this.run = run;
    if (child.pid) this.status.server = { sha, pid: child.pid, start: procStart(child.pid), startedAt: Date.now() };
    this.save();
    say(`server ${sha.slice(0, 12)} started`, { pid: child.pid, trial: !!this.trial });
    return run;
  }

  /** Until it exits or has to be ended: it does not answer, or a person wants another release. */
  async watch(run) {
    const where = `${run.target.host}:${run.target.port}`, url = `http://${where}/healthz`;
    const end = async how => { await kill(run.child.pid, () => !!run.end); return { ...run.end, ...how }; };
    for (let last = Date.now(), warned = false; ;) {
      await run.tick(run.healthy && !this.trial ? T.idle : T.poll);
      // Time is counted in rounds, so a laptop that sleeps through the trial does not fail it.
      const now = Date.now(), dt = Math.min(now - last, 4000);
      last = now;
      for (const k of ['up', 'silent', 'unasked']) run[k] += dt;
      if (run.healthy) run.good += dt;
      if (run.end) return run.end;

      const wanted = readText(this.f.wanted);
      if (wanted && !this.stopping) {
        if (wanted === run.sha || !this.valid(wanted)) rm(this.f.wanted);
        else { say(`${wanted.slice(0, 12)} is asked for`); return end({}); } // a server that hangs cannot be asked to leave, so this is not left to it
      }

      if (run.healthy && run.unasked < (this.trial || run.misses ? T.probe : T.watch)) continue;
      run.unasked = 0;
      const problem = await checkHealth(run.target, run.sha);
      if (run.end || problem === null) continue;
      if (!problem) {
        run.silent = run.misses = 0;
        this.reached = where;
        if (!run.healthy) { run.healthy = true; say(`server ${run.sha.slice(0, 12)} is healthy`); if (this.status.server) { this.status.server.healthy = true; this.save(); } }
        if (run.good < T.trial) continue;
        this.settleSelf();
        if (this.trial) this.confirm();
        continue;
      }
      run.misses++;
      if (run.healthy) {
        if (run.misses >= 3 && run.silent >= (this.trial ? T.silent : T.wedged)) return end({ unhealthy: `stopped answering ${url} (${problem})` });
      } else if (this.trial) {
        if (run.up >= T.health) return end({ unhealthy: `did not answer ${url} within ${Math.round(T.health / 1000)} s (${problem})` });
      } else if (run.up >= T.wedged) {
        // Only where a server has answered before. Otherwise it may be the address that is wrong, and the server fine.
        if (this.reached === where) return end({ unhealthy: `does not answer ${url} (${problem})` });
        if (!warned) { warned = true; say(`server has not answered /healthz yet: ${problem}`); }
      }
    }
  }

  crashText(run, end) {
    if (end.error) return `could not be started: ${end.error}`;
    const how = end.signal ? `was killed by ${end.signal}` : `exited with code ${end.code}`;
    const line = errorLine(run.log.file, run.log.from);
    return line ? `${how} (${line})` : how;
  }

  /* --------------------------------------------------- the launcher's own file */

  /** Only the copy in <data>, started through the loader, looks after itself. */
  ownsSelf() { try { return fs.realpathSync(SELF) === fs.realpathSync(this.f['launcher-current.mjs']); } catch { return false; } }

  /** A confirmed release may bring a newer launcher. It is used the next time the service starts, and on trial then: see LOADER. */
  refreshSelf(sha) {
    if (!this.ownsSelf()) return;
    const mine = this.f['launcher-current.mjs'], theirs = path.join(this.dir(sha), 'scripts/launcher.mjs');
    try {
      if (!isFile(theirs)) return;
      const text = fs.readFileSync(theirs, 'utf8'), old = fs.readFileSync(mine, 'utf8');
      if (text === old) return;
      if (sha256(text) === readText(this.f['launcher-refused'])) { say('the launcher of this release did not come up before; keeping this one'); return; }
      const r = spawnSync(process.execPath, [theirs, '--version'], { encoding: 'utf8', timeout: 10_000 });
      if (r.status !== 0 || !/^\d+$/.test(r.stdout.trim())) { say('the new launcher does not run; keeping this one'); return; }
      this.settledSelf = true;
      // One that is still on trial itself is not something to go back to.
      if (!isFile(this.f['launcher-trial'])) writeAtomic(this.f['launcher-previous.mjs'], old);
      writeAtomic(this.f['launcher-trial'], '0');
      writeAtomic(mine, text);
      say('launcher file updated; it takes effect the next time the service starts');
    } catch (e) { say(`could not refresh the launcher: ${e.message}`); }
  }

  /** This launcher came up and its server has answered for a while. */
  settleSelf() {
    if (this.settledSelf) return;
    this.settledSelf = true;
    if (this.ownsSelf()) rm(this.f['launcher-trial']);
  }

  /** This start is no sign of trouble with it. */
  uncountStart() {
    const starts = Number(readText(this.f['launcher-trial']));
    if (starts > 0 && !this.settledSelf && this.ownsSelf()) tryWrite(this.f['launcher-trial'], String(starts - 1));
  }

  /* ------------------------------------------------------------------- ptyd */

  /** ptyd holds the shells. It is started once and then left alone, whatever happens to the server. */
  ensurePtyd(sha) {
    if (this.ptyd || this.stopping) return;
    const file = path.join(this.dir(sha), 'dist/server/ptyd.js');
    if (!isFile(file)) return;
    const { env, node } = childEnv(this.baseEnv(), this.home);
    if (!node) return;
    delete env.DECK_TOKEN; // shells live here, and on Linux anyone in one can read how it was started
    const log = this.log('ptyd');
    // Its own session: neither Ctrl-C in a terminal nor launchd's process group cleanup may take the shells down.
    const child = spawn(node, ['--enable-source-maps', file, '--data', this.data], {
      cwd: this.home, detached: true, stdio: ['ignore', log.fd, log.fd],
      env: { ...env, DECK_DATA: this.data, DECK_CONFIG: this.config, DECK_RELEASE: sha },
    });
    if (typeof log.fd === 'number') fs.closeSync(log.fd);
    const p = { child, pid: child.pid, gone: false, startedAt: Date.now() };
    this.ptyd = p;
    this.status.ptyd = child.pid ? { sha, pid: child.pid, start: procStart(child.pid), startedAt: p.startedAt } : null;
    this.save();
    say(`ptyd started from ${sha.slice(0, 12)}`, { pid: child.pid });
    const ended = (how, code) => {
      if (p.gone) return;
      p.gone = true;
      const line = code ? errorLine(log.file, log.from) : '';
      this.ptydGone(line ? `${how} (${line})` : how, Date.now() - p.startedAt, code === PTYD_ALREADY_RUNNING);
    };
    child.once('error', e => ended(e.message, 1));
    child.once('exit', (code, signal) => ended(signal ? `killed by ${signal}` : `exited with code ${code}`, code ?? 1));
  }

  /** The server started one itself while ours was down. Follow that one. */
  async adoptOther(sha) {
    const pid = await askPtyd(path.join(this.data, 'ptyd/ptyd.sock'));
    if (!pid || this.ptyd || this.stopping) return false;
    this.adopt({ sha, pid, start: procStart(pid), startedAt: Date.now() });
    this.save();
    say(`following the ptyd that holds the socket (pid ${pid})`);
    return true;
  }

  adopt(rec) {
    const p = { pid: rec.pid, gone: false, startedAt: rec.startedAt ?? Date.now() };
    this.ptyd = p;
    this.status.ptyd = rec;
    p.timer = setInterval(() => {
      if (alive(p.pid)) return;
      clearInterval(p.timer);
      p.gone = true;
      this.ptydGone('ended', Date.now() - p.startedAt);
    }, 1000);
    p.timer.unref();
  }

  /** Back as soon as possible, from the release that is running now. This is also how a new ptyd takes over an empty old one. */
  ptydGone(how, upMs, another = false) {
    this.ptyd = null;
    this.status.ptyd = null;
    if (this.stopping) return;
    this.save();
    this.ptydFails = upMs < T.steady ? (this.ptydFails ?? 0) + 1 : 0;
    const wait = Math.min(T.backoffMax, T.backoff * 2 ** Math.max(0, this.ptydFails - 1));
    if (!another) say(`ptyd ${how}; starting it again in ${wait} ms`);
    const again = () => { if (this.run && !this.stopping) this.ensurePtyd(this.run.sha); };
    if (another && this.run) void this.adoptOther(this.run.sha).then(ok => { if (!ok) setTimeout(again, wait); });
    else setTimeout(again, wait);
  }

  /* --------------------------------------------------------------- shutdown */

  /** Waits, unless a person asks for something. Returns the release to go on with when it is not `sha`, else ''. */
  async pause(t, sha) {
    const until = Date.now() + t;
    while (!this.stopping && !readText(this.f.wanted) && Date.now() < until) await sleep(Math.min(100, until - Date.now()));
    return this.stopping ? '' : this.moveOn(sha);
  }

  /**
   * SIGTERM goes to both children. ptyd decides for itself: without shells it ends, with shells it stays, and the next launcher finds it
   * through launcher.json. So restarting the service never costs a shell either.
   */
  stop(signal) {
    this.stopped ??= (async () => {
      this.stopping = true;
      say(`${signal}: stopping`);
      const run = this.run, p = this.ptyd;
      const ptydGone = () => !p || p.gone || !alive(p.pid);
      if (!ptydGone()) try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone */ }
      if (run && !run.end) await kill(run.child.pid, () => !!run.end);
      for (let t = 0; t < T.ptydStop && !ptydGone(); t += 50) await sleep(50);
      if (!ptydGone()) say(`ptyd (pid ${p.pid}) has shells and stays`);
      this.status.server = null;
      if (ptydGone()) this.status.ptyd = null;
      this.save();
      if (this.trial) tryWrite(this.f['trial.json'], { ...this.trial, boots: this.trial.boots - 1 }); // asked to stop: no sign of trouble
      this.uncountStart();
      rm(this.f['launcher.lock']);
      process.exit(0);
    })();
    return this.stopped;
  }

  trimLogs() {
    for (const n of ['server', 'ptyd', 'launcher']) {
      const f = path.join(this.data, 'logs', `${n}.log`);
      try { if (fs.statSync(f).size > LOG_MAX) { fs.copyFileSync(f, `${f}.1`); fs.truncateSync(f, 0); } } catch { /* not there */ }
    }
  }
}

/** The line of a crash log that says most: the error, not the stack or node's banner. */
export function errorLine(file, from) {
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, start = Math.max(from > size ? 0 : from, size - 8192), buf = Buffer.alloc(Math.max(0, size - start));
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
  const lines = text.split('\n').map(l => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(l => l && !l.startsWith('at ') && !/^Node\.js v/.test(l) && !/^[\^~}\]]+$/.test(l));
  const telling = lines.filter(l => /\b[A-Z]\w*Error\b|\berror\b|EADDRINUSE|ENOENT|ENOSPC|cannot /i.test(l));
  return (telling.at(-1) ?? lines.at(-1) ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 240);
}

function recordRollback(file, rec) {
  const old = readJson(file);
  const earlier = old?.sha ? [{ sha: old.sha, to: old.to, reason: old.reason, at: old.at }, ...(old.earlier ?? [])] : [];
  tryWrite(file, { ...rec, earlier: earlier.filter(e => e.sha !== rec.sha).slice(0, 20) });
}

/* ---------------------------------------------------------------- commands */

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) { args._.push(argv[i]); continue; }
    args[m[1]] = m[2] ?? (argv[i + 1] && !argv[i + 1].startsWith('--') && ['data', 'remote', 'service-dir'].includes(m[1]) ? argv[++i] : true);
  }
  return args;
}

function status(at) {
  const s = readJson(path.join(at.data, 'launcher.json'));
  const running = same(s);
  console.log(JSON.stringify({
    running, launcher: running ? s.pid : null, data: at.data, server: running ? s.server : null, ptyd: same(s?.ptyd) ? s.ptyd : null,
    current: readText(path.join(at.data, 'current')) || null, previous: readText(path.join(at.data, 'previous')) || null,
    trial: readJson(path.join(at.data, 'trial.json')), rollback: readJson(path.join(at.data, 'rollback.json')), hub: hubState(at),
  }, null, 1));
  return running ? 0 : 1;
}

/* --------------------------------------------------------------------- hub */

/** What hub.json says and how the server is doing with it. Never the key. */
function hubState(at) {
  const j = readJson(path.join(at.config, 'hub.json')), u = readJson(path.join(at.data, 'uplink.json'));
  if (!j?.url) return null;
  const known = u && u.hub === j.url && alive(u.pid);
  return { url: j.url, id: j.id, status: known ? u.status : 'off', ...(known && u.error ? { error: u.error } : {}), ...(known && u.since ? { since: new Date(u.since).toISOString() } : {}) };
}

/** As the server does it (loadHostId in server/config.ts): a machine may join before its server has ever run. */
function hostId(at, env) {
  const given = env.DECK_HOST_ID?.trim(), ok = v => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(v) && v !== 'self';
  if (given) { if (!ok(given)) throw new Error(`DECK_HOST_ID cannot be used: ${given}`); return given; }
  const file = path.join(at.data, 'host-id'), kept = readText(file).split('\n').map(x => x.trim()).find(ok);
  if (kept) return kept;
  const slug = os.hostname().toLowerCase().split('.')[0].replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '');
  const id = !slug || slug === 'self' ? 'host' : slug;
  fs.mkdirSync(at.data, { recursive: true, mode: 0o700 });
  writeAtomic(file, `${id}\n`);
  return id;
}
function hostName(at, env) {
  const named = env.DECK_HOST_NAME?.trim() || readJson(path.join(at.config, 'settings.json'))?.name;
  if (typeof named === 'string' && named.trim()) return named.trim().slice(0, 200);
  const r = process.platform === 'darwin' ? spawnSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 1500 }) : null;
  return (r?.status === 0 && r.stdout.trim()) || os.hostname().split('.')[0];
}

/** What this machine trusts beyond Node's own list, as in server/uplink.ts; the env file is read by the service, not by a shell. */
function systemCa(env) {
  const ca = tls.getCACertificates ? [...tls.getCACertificates('default'), ...tls.getCACertificates('system')] : [...tls.rootCertificates];
  for (const f of [env.NODE_EXTRA_CA_CERTS, env.SSL_CERT_FILE, '/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt']) if (f) { const pem = readText(f); if (pem) ca.push(pem); }
  return ca;
}

function post(url, body, ca) {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }, ...(ca ? { ca } : {}),
    }, res => {
      let got = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (got.length < 65_536) got += d; });
      res.on('error', reject);
      res.on('end', () => { let json = null; try { json = JSON.parse(got); } catch { /* not a deck */ } resolve({ status: res.statusCode, json, location: res.headers.location }); });
    });
    const late = setTimeout(() => req.destroy(Object.assign(new Error('no answer'), { code: 'ETIMEDOUT' })), 15_000);
    req.on('close', () => clearTimeout(late));
    req.on('error', reject);
    req.end(text);
  });
}

async function join(at, hub, code) {
  if (!hub || !code) { console.error('Usage: launcher.mjs join <hub> <code>, with the code from the page of the hub'); return 2; }
  let url = null;
  try { url = new URL('/api/hub/join', /^\w+:\/\//.test(hub) ? hub : `https://${hub}`); } catch { /* below */ }
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) { console.error(`That is not the address of a hub: ${hub}`); return 2; }
  const env = { ...parseEnvFile(readText(path.join(at.config, 'env'))), ...process.env }, file = path.join(at.config, 'hub.json');
  const id = hostId(at, env), name = hostName(at, env), before = readJson(file), was = hubState(at)?.since;

  let r = null, ca, why = '';
  for (let tries = 0; tries < 4; tries++) {
    try { r = await post(url, { code, id, name }, ca); } catch (e) {
      const untrusted = /CERT|SELF_SIGNED|UNABLE_TO_/.test(e.code ?? '');
      if (untrusted && !ca) { ca = systemCa(env); continue; }
      why = untrusted ? `This machine does not trust the certificate of the hub (${e.code}). Set NODE_EXTRA_CA_CERTS in ${path.join(at.config, 'env')} to a file with the root it is signed by.`
        : e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN' ? `${url.hostname} cannot be found on this network.` : `${url.host} does not answer (${e.code ?? e.message}).`;
      break;
    }
    let to = null;
    try { to = r.status >= 300 && r.status < 400 ? new URL(r.location, url) : null; } catch { /* nowhere */ }
    if (to?.protocol !== 'https:' || to.hostname !== url.hostname || to.origin === url.origin) break;
    url = new URL('/api/hub/join', to.origin); r = null;
  }
  if (!r) { console.error(why || `${url.host} leads somewhere else.`); return 1; }
  const { key } = r.json ?? {};
  if (r.status !== 200 || r.json?.id !== id || typeof key !== 'string' || key.length < 20) {
    console.error(r.status !== 200 && typeof r.json?.message === 'string' ? r.json.message.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300) : `There is no hub at ${url.origin}.`);
    return 1;
  }
  fs.mkdirSync(at.config, { recursive: true, mode: 0o700 });
  writeAtomic(file, { url: url.origin, id, key });
  if (before?.url && before.url !== url.origin) console.log(`This machine was on ${before.url} before. Remove it there.`);
  console.log(`Joined ${url.origin} as ${id} (${name}).`);
  if (url.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(url.hostname)) console.log('Anyone on the network between here and the hub can read along: use https.');

  // The running server sees the file by itself.
  const launched = same(readJson(path.join(at.data, 'launcher.json'))), since = Date.now();
  let now = null;
  for (const until = since + ms('JOIN_MS', launched ? 20_000 : 3000); Date.now() < until && now?.status !== 'online' && now?.status !== 'refused'; await sleep(100)) {
    const u = hubState(at);
    if (u && u.status !== 'off' && u.since && u.since !== was) now = u; // how it was before says nothing
  }
  if (now?.status === 'online') console.log('Connected.');
  else if (now) console.log(`Not connected yet. ${now.error ?? 'It goes on trying.'}`);
  else console.log(launched ? `Not connected yet. ${path.join(at.data, 'logs/server.log')} says why.` : 'It connects when the deck runs here.');
  return 0;
}

function leave(at) {
  const j = readJson(path.join(at.config, 'hub.json'));
  if (!isFile(path.join(at.config, 'hub.json'))) { console.log('This machine is on no hub.'); return 0; }
  fs.rmSync(path.join(at.config, 'hub.json'));
  console.log(`Left ${j?.url ?? 'the hub'}. Its tab there stays, greyed, until it is removed on the hub.`);
  return 0;
}

/** By hand. The release left behind is pinned, so the updater does not put it straight back. */
async function rollbackByHand(at, want) {
  const l = new Launcher(at);
  const s = readJson(l.f['launcher.json']);
  const trial = readJson(l.f['trial.json']);
  const from = s?.server?.sha ?? trial?.sha ?? readText(l.f.current), to = want ?? (trial?.sha === from && trial.from ? trial.from : readText(l.f.previous));
  if (!to || to === from || !l.valid(to)) { console.error(`No release to go back to${to ? `: ${to}` : ''}.`); return 1; }
  recordRollback(l.f['rollback.json'], { sha: from, to, reason: 'rolled back by hand', at: Date.now() });
  return switchByHand(l, to);
}

/** Asks the running launcher, which ends a server that does not react the hard way, and waits for it to have happened. */
async function switchByHand(l, to) {
  writeAtomic(l.f.wanted, to);
  if (!same(readJson(l.f['launcher.json']))) { console.log(`Going to ${to} the next time the service starts.`); return 0; }
  for (const until = Date.now() + T.stop + 15_000; Date.now() < until; await sleep(50)) {
    const { server } = readJson(l.f['launcher.json']) ?? {};
    if (server?.sha === to && same(server)) { console.log(`Going to ${to}. It is starting now (pid ${server.pid}).`); return 0; }
  }
  console.error(`The launcher has not switched to ${to} yet. Its log says why.`);
  return 1;
}

const xml = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function renderService(template, values, escape = s => s) {
  return template.replace(/@([A-Z_]+)@/g, (raw, k) => (k in values ? escape(values[k]) : raw));
}

async function install(at, args) {
  const root = path.resolve(path.dirname(SELF), '..');
  if (!isFile(path.join(root, 'scripts/build.mjs'))) { console.error('Run this from a checkout: node scripts/launcher.mjs install'); return 2; }
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const dirs = searchDirs(env, at.home), node = findNode(env, dirs), claude = findClaude(env, dirs, at.home);
  const v = execFileSync(node, ['-p', 'process.versions.node'], { encoding: 'utf8' }).trim(), [major, minor] = v.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 12)) { console.error(`Deck needs Node 22.12 or newer. This is ${v} (${node})`); return 2; }
  const l = new Launcher(at);
  for (const d of ['logs', 'releases']) fs.mkdirSync(path.join(at.data, d), { recursive: true, mode: 0o700 });

  let remote = typeof args.remote === 'string' ? args.remote : env.DECK_REMOTE ?? '';
  if (!remote) try { remote = git('remote', 'get-url', 'origin'); } catch { /* none: the deck runs, without updates */ }
  if (remote) writeAtomic(path.join(at.data, 'remote'), `${remote}\n`);

  const had = l.bootRelease(), sha = git('rev-parse', 'HEAD');
  if ((!had || args.build) && !l.valid(sha)) {
    const tmp = path.join(at.data, 'releases', `.build-${sha}-${process.pid}`), tar = `${tmp}.tar`;
    // The same small environment the updater builds in: none of the shell's tokens.
    const small = Object.fromEntries(Object.entries(env).filter(([k]) => /^(HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TMPDIR|TZ|SSL_CERT_\w+|NODE_EXTRA_CA_CERTS|XDG_\w+|DEVELOPER_DIR|(HTTPS?|NO|ALL)_PROXY)$/i.test(k)));
    const step = (what, cmd, a) => { console.log(`> ${what}`); execFileSync(cmd, a, { cwd: tmp, env: { ...small, PATH: [path.dirname(node), ...dirs].join(':') }, stdio: ['ignore', 'inherit', 'inherit'] }); };
    fs.mkdirSync(tmp, { recursive: true });
    try {
      git('archive', '--format=tar', '-o', tar, sha);
      step('export', 'tar', ['-xf', tar, '-C', tmp]);
      rm(tar);
      step('build', node, ['scripts/build.mjs', '--release', '--sha', sha]);
      step('smoke test', node, ['scripts/smoke.mjs', '--sha', sha]);
      fs.renameSync(tmp, l.dir(sha));
    } finally { rm(tar); fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  if (!had) writeAtomic(l.f.current, sha);

  const launcher = l.f['launcher.mjs'];
  writeAtomic(l.f['launcher-current.mjs'], fs.readFileSync(SELF, 'utf8'));
  writeAtomic(launcher, LOADER);
  for (const n of ['launcher-trial', 'launcher-refused']) rm(l.f[n]); // whoever runs this is there to see whether it works
  const mac = process.platform === 'darwin';
  const name = mac ? 'deck.plist' : 'deck.service';
  const dir = typeof args['service-dir'] === 'string' ? path.resolve(args['service-dir']) : mac ? path.join(at.home, 'Library/LaunchAgents') : path.join(at.home, '.config/systemd/user');
  const template = fs.readFileSync(path.join(root, 'deploy', mac ? 'launchd.plist.template' : 'deck.service.template'), 'utf8');
  const values = { NODE: node, LAUNCHER: launcher, DATA: at.data, CONFIG: at.config, HOME: at.home, PATH: env.PATH ?? '', LOG: path.join(at.data, 'logs/launcher.log') };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, renderService(template, values, mac ? xml : s => s.replace(/%/g, '%%')), { mode: 0o644 });
  console.log(`\nRelease ${had && !args.build ? had : sha}\nnode    ${node}\nclaude  ${claude || 'not found: set DECK_CLAUDE_BIN in ' + path.join(at.config, 'env')}\nremote  ${remote.replace(/\/\/[^/@\s]+@/, '//') || 'none: updates are off'}\nservice ${file}\n`);
  if (had && args.build) {
    const s = readJson(l.f['launcher.json']);
    const now = same(s) && s.server ? s.server.sha : readJson(l.f['trial.json'])?.sha ?? had;
    if (now !== sha) return switchByHand(l, sha);
    rm(l.f.wanted);
  }
  console.log('Start it with');
  console.log(mac
    ? `  launchctl bootstrap gui/$(id -u) ${file}`
    : '  systemctl --user daemon-reload && systemctl --user enable --now deck\n  loginctl enable-linger   # keep it running when you are logged out');
  return 0;
}

async function cli() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) { console.log(VERSION); return 0; }
  const at = locate(process.env, args);
  switch (args._[0] ?? 'run') {
    case 'run': return new Launcher(at).main();
    case 'install': return install(at, args);
    case 'status': return status(at);
    case 'rollback': return rollbackByHand(at, args._[1]);
    case 'join': return join(at, args._[1], args._.slice(2).join(''));
    case 'leave': return leave(at);
    case 'env': {
      const { env, node, claude } = childEnv({ ...parseEnvFile(readText(path.join(at.config, 'env'))), ...process.env }, at.home);
      console.log(JSON.stringify({ node, claude, PATH: env.PATH, data: at.data, config: at.config }, null, 1));
      return node && claude ? 0 : 1;
    }
    default: console.error('Usage: launcher.mjs [run|install [--build]|status|rollback [sha]|join <hub> <code>|leave|env] [--data DIR]'); return 2;
  }
}

/** What the loader calls. */
export function start() {
  cli().then(code => process.exit(code), e => { console.error(e?.stack ?? String(e)); process.exit(1); });
}

const invoked = () => { try { return fs.realpathSync(process.argv[1] ?? '') === SELF; } catch { return false; } };
if (invoked()) start();
