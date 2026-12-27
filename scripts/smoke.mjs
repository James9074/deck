#!/usr/bin/env node
// Boots a built release on a spare port with throwaway data, config and home, and checks that it would work if it were switched to.
//
//   node scripts/smoke.mjs [--release DIR] [--sha SHA]      default: the tree this file is in
//   --hub                                                   as a hub (docs/hub.md), which needs less: no shells, no launcher
//
// It never sees the person's token, sessions or ~/.claude, and never starts a real claude. Exit 0 when good; the reason on stderr and 1
// when not.
//
// The server it starts is the real thing, running as the person: for as long as it is up, its token is all that keeps another user of the
// machine from opening a shell on it. So the token is a new one every time.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOADER, SWITCH_CODE, askPtyd } from './launcher.mjs';

const sleep = t => new Promise(r => setTimeout(r, t));
const BOOT_MS = Number(process.env.DECK_SMOKE_BOOT_MS) || 20_000;

class Problem extends Error {}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function get(port, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: url, headers, agent: false, timeout: 5000 }, res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) }); });
    req.on('timeout', () => req.destroy(new Error('no answer in 5 s')));
    req.on('error', reject);
  });
}

const groups = new Set();
const killGroups = () => { for (const pid of groups) try { process.kill(-pid, 'SIGKILL'); } catch { /* empty */ } };
process.on('exit', killGroups);
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => process.exit(1));

/** Its own process group, so whatever it starts goes down with it. */
function start(file, env, cwd, args = []) {
  const child = spawn(process.execPath, [file, ...args], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (child.pid) groups.add(child.pid);
  const p = { child, out: '', ended: null };
  const take = d => { p.out = (p.out + d).slice(-8192); };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  const end = how => { p.ended ??= how; };
  child.once('error', e => end(e.message));
  // Ended once its last words are here as well, unless something it left behind keeps the pipe open.
  child.once('exit', (code, signal) => { const how = signal ?? `code ${code}`; child.once('close', () => end(how)); setTimeout(() => end(how), 1000).unref(); });
  p.tail = () => p.out.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('at ') && !/^Node\.js v/.test(l)).slice(-3).join(' | ').slice(-600);
  p.stop = async () => {
    if (!p.ended) { try { child.kill('SIGTERM'); } catch { /* gone */ } }
    for (let t = 0; t < 5000 && !p.ended; t += 50) await sleep(50);
    const clean = !!p.ended;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is empty */ }
    return clean;
  };
  return p;
}

/**
 * Every node will run this commit's launcher some day, from its next service start on, and a launcher that fails cannot be repaired by a
 * later release. So it has to show that it can start a release, switch to another and stop, the way the service runs it.
 */
async function tryLauncher(root, tmp, env, running) {
  const file = path.join(root, 'scripts/launcher.mjs');
  if (!fs.existsSync(file)) throw new Problem('scripts/launcher.mjs is missing');
  const data = path.join(tmp, 'l'), port = await freePort(), [a, b] = ['a', 'b'].map(c => c.repeat(40));
  for (const sha of [a, b]) {
    const d = path.join(data, 'releases', sha, 'dist/server');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), '{"type":"module"}');
    // Both end with whoever started them: a launcher that breaks must leave nothing behind.
    const common = `const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 100); process.on('SIGTERM', () => process.exit(0));`;
    fs.writeFileSync(path.join(d, 'ptyd.js'), common);
    fs.writeFileSync(path.join(d, 'main.js'), `import http from 'node:http'; ${common}
http.createServer((q, r) => { if (q.url === '/switch') process.exit(${SWITCH_CODE}); r.end(JSON.stringify({ ok: true, sha: process.env.DECK_RELEASE })); }).listen(Number(process.env.DECK_PORT), '127.0.0.1');\n`);
  }
  fs.writeFileSync(path.join(data, 'current'), a);
  fs.writeFileSync(path.join(data, 'launcher.mjs'), LOADER);
  fs.copyFileSync(file, path.join(data, 'launcher-current.mjs'));
  const timing = Object.entries({ POLL: 50, IDLE: 50, PROBE: 50, TRIAL: 300, BACKOFF: 100 }).map(([k, v]) => [`DECK_LAUNCHER_${k}_MS`, String(v)]);
  const p = start(path.join(data, 'launcher.mjs'), { ...env, ...Object.fromEntries(timing), DECK_DATA: data, DECK_PORT: String(port), DECK_NODE: process.execPath }, tmp, ['run']);
  running.push(p);
  const text = f => { try { return fs.readFileSync(path.join(data, f), 'utf8').trim(); } catch { return ''; } };
  const until = async (what, f) => {
    for (const end = Date.now() + BOOT_MS; !(await f()); await sleep(50)) {
      if (p.ended) throw new Problem(`the launcher ended (${p.ended}): ${p.tail()}`);
      if (Date.now() > end) throw new Problem(`the launcher did not ${what}: ${p.tail()}`);
    }
  };
  const serves = async sha => { try { return JSON.parse((await get(port, '/healthz')).body.toString('utf8')).sha === sha; } catch { return false; } };
  await until('start a release', () => serves(a));
  await until('start ptyd', () => { try { return JSON.parse(text('launcher.json')).ptyd?.pid > 0; } catch { return false; } });
  fs.writeFileSync(path.join(data, 'next'), b);
  await get(port, '/switch').catch(() => undefined); // it is gone before it can answer
  await until('switch to another release', () => serves(b));
  await until('find the new release good', () => text('current') === b && text('previous') === a);
  await p.stop();
  if (p.ended !== 'code 0') throw new Problem(`the launcher did not stop on SIGTERM (${p.ended ?? 'still running'}): ${p.tail()}`);
}

function readId(dist, wantSha, files) {
  let id;
  try { id = JSON.parse(fs.readFileSync(path.join(dist, 'build.json'), 'utf8')); } catch { throw new Problem('dist/build.json is missing'); }
  if (wantSha && id.sha !== wantSha) throw new Problem(`build.json says ${id.sha}, expected ${wantSha}`);
  for (const f of files) if (!fs.existsSync(path.join(dist, f))) throw new Problem(`dist/${f} is missing`);
  return id;
}

/** Resolves once the server answers /healthz as the build it should be. */
async function healthy(server, port, id) {
  let health = null, why = '';
  for (const until = Date.now() + BOOT_MS; Date.now() < until && !health;) {
    if (server.ended) throw new Problem(`the server ended (${server.ended}): ${server.tail()}`);
    try { const r = await get(port, '/healthz'); if (r.status === 200) health = JSON.parse(r.body.toString('utf8')); else why = `status ${r.status}`; } catch (e) { why = e.message; }
    if (!health) await sleep(100);
  }
  if (!health) throw new Problem(`no answer from /healthz in ${Math.round(BOOT_MS / 1000)} s (${why}): ${server.tail()}`);
  if (health.ok !== true) throw new Problem('/healthz is not ok');
  if (health.sha !== id.sha) throw new Problem(`/healthz says ${health.sha}, expected ${id.sha}`);
}

/** The page is there, knows its build, and everything it names loads. */
async function checkPage(port, id) {
  const page = await get(port, '/');
  const html = page.body.toString('utf8');
  if (page.status !== 200 || !/^text\/html/.test(page.headers['content-type'] ?? '')) throw new Problem(`/ answered ${page.status} ${page.headers['content-type'] ?? ''}`);
  if (id.client && !html.includes(id.client)) throw new Problem('the page does not carry its build id');
  const assets = [...html.matchAll(/(?:src|href)="(\/[^"#?]+\.(?:js|css|woff2))"/g)].map(m => m[1]);
  if (!assets.some(a => a.endsWith('.js'))) throw new Problem('the page loads no script');
  for (const a of assets) {
    const r = await get(port, a);
    if (r.status !== 200 || !r.body.length || /text\/html/.test(r.headers['content-type'] ?? '')) throw new Problem(`${a} answered ${r.status} ${r.headers['content-type'] ?? ''}`);
  }
}

/** A release that lets a stranger in must never go live. */
async function checkDoor(port, urls, sockets) {
  for (const u of urls) {
    const r = await get(port, u);
    if (r.status !== 401 && r.status !== 403) throw new Problem(`${u} answered ${r.status} without a sign-in`);
    const g = await get(port, u, { Authorization: `Bearer ${randomBytes(32).toString('base64url')}` });
    if (g.status < 400) throw new Problem(`${u} answered ${g.status} to a token that was made up`);
  }
  for (const [u, headers] of sockets) {
    const ws = await get(port, u, { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'c21va2Utc21va2Utc21vaw==', Origin: `http://127.0.0.1:${port}`, ...headers }).catch(() => ({ status: 0 }));
    if (ws.status === 101) throw new Problem(`a WebSocket opened at ${u} without a sign-in`);
  }
}

async function smokeHub(root, wantSha) {
  const dist = path.join(root, 'dist'), id = readId(dist, wantSha, ['server/main.js', 'client/index.html']);
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dk-')), port = await freePort(), token = randomBytes(32).toString('base64url');
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(tmp, 'h'), LANG: process.env.LANG ?? 'C.UTF-8', DECK_MODE: 'hub', DECK_PORT: String(port), DECK_BIND: '127.0.0.1',
    DECK_ORIGIN: `http://127.0.0.1:${port}`, DECK_DATA: path.join(tmp, 'd'), DECK_CONFIG: path.join(tmp, 'd/config'), DECK_TOKEN: token,
    DECK_CLAUDE_BIN: path.join(tmp, 'none'), DECK_UPDATE: 'off', // should it take itself for a node
    DECK_GITEA_URL: 'http://127.0.0.1:9', DECK_GITEA_CLIENT_ID: 'smoke', DECK_GITEA_CLIENT_SECRET: token, DECK_USERS: 'smoke',
  };
  const server = start(path.join(dist, 'server/main.js'), env, tmp);
  try {
    await healthy(server, port, id);
    await checkPage(port, id);
    await checkDoor(port, ['/api/hosts', '/api/hub/nodes', '/api/h/self/host', '/api/h/smoke/sessions'], [
      ['/ws/h/smoke', {}], ['/uplink', { Authorization: `Bearer ${randomBytes(32).toString('base64url')}`, 'X-Deck-Node': 'smoke', 'X-Deck-Protocol': '1', 'X-Deck-Access': randomBytes(32).toString('base64url') }],
    ]);
    const ask = async u => { const r = await get(port, u, { Authorization: `Bearer ${token}` }); return { status: r.status, body: JSON.parse(r.body.toString('utf8')) }; };
    const me = await ask('/api/me'), nodes = await ask('/api/hub/nodes'), self = await ask('/api/h/self/host');
    if (me.body.mode !== 'hub' || me.body.authed !== true || me.body.hosts.length) throw new Problem(`/api/me does not look like a hub's: ${JSON.stringify(me.body).slice(0, 200)}`);
    if (nodes.status !== 200 || nodes.body.length !== 0) throw new Problem(`/api/hub/nodes answered ${nodes.status}`);
    if (self.status !== 404) throw new Problem(`the hub answered ${self.status} as if it were a node`);
    const gitea = await get(port, '/api/login/gitea');
    if (gitea.status !== 302 || !gitea.headers.location?.startsWith('http://127.0.0.1:9/login/oauth/authorize?')) throw new Problem(`/api/login/gitea answered ${gitea.status}`);
    if (!(await server.stop())) throw new Problem('the server did not stop on SIGTERM within 5 s');
    console.log(`smoke ok ${id.sha} client ${id.client} hub`);
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function smoke(root, wantSha) {
  const dist = path.join(root, 'dist'), id = readId(dist, wantSha, ['server/main.js', 'server/ptyd.js', 'client/index.html']);

  // Short: the ptyd socket lives below it, and a Unix socket path has about 100 bytes.
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dk-'));
  const running = [];
  try {
    for (const d of ['d', 'c', 'h', 'cl']) fs.mkdirSync(path.join(tmp, d), { mode: 0o700 });
    const claude = path.join(tmp, 'claude');
    fs.writeFileSync(claude, '#!/bin/sh\ncase "$*" in *agents*) echo "[]";; *--version*) echo "0.0.0 (smoke)";; *) exit 1;; esac\n', { mode: 0o755 });
    const port = await freePort();
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(tmp, 'h'), TMPDIR: os.tmpdir(), LANG: process.env.LANG ?? 'C.UTF-8', SHELL: '/bin/sh', USER: process.env.USER ?? 'smoke',
      DECK_PORT: String(port), DECK_BIND: '127.0.0.1', DECK_HOST_ID: 'smoke',
      DECK_DATA: path.join(tmp, 'd'), DECK_CONFIG: path.join(tmp, 'c'), DECK_CLAUDE_DIR: path.join(tmp, 'cl'), DECK_CLAUDE_BIN: claude,
      DECK_UPDATE: 'off', DECK_RELEASE: String(id.sha),
    };

    // The native modules are the part of an install most likely to be wrong on one machine and right on another.
    let deps = {};
    try { deps = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies ?? {}; } catch { /* checked by the boot */ }
    const native = ['node-pty', 'sharp'].filter(n => n in deps);
    if (native.length) {
      const probe = path.join(root, 'dist/server/.smoke-probe.mjs');
      fs.writeFileSync(probe, `${native.map(n => `await import('${n}');`).join('\n')}
${native.includes('node-pty') ? "const pty = await import('node-pty'); const spawn = pty.spawn ?? pty.default.spawn; const p = spawn('/bin/sh', ['-c', 'exit 7'], {}); const r = await new Promise(d => p.onExit(d)); if (r.exitCode !== 7) throw new Error('a shell could not be started');" : ''}
process.exit(0);\n`);
      try {
        const p = start(probe, env, tmp);
        running.push(p);
        for (const until = Date.now() + BOOT_MS; Date.now() < until && !p.ended;) await sleep(50);
        if (p.ended !== 'code 0') throw new Problem(`native modules do not load (${p.ended ?? 'timed out'}): ${p.tail()}`);
      } finally { fs.rmSync(probe, { force: true }); }
    }

    // First, and up before the server starts: the server would otherwise start one of its own.
    const ptyd = start(path.join(dist, 'server/ptyd.js'), env, tmp);
    running.push(ptyd);
    const socket = path.join(tmp, 'd/ptyd/ptyd.sock');
    for (const until = Date.now() + BOOT_MS; !(await askPtyd(socket));) {
      if (ptyd.ended) throw new Problem(`ptyd ended (${ptyd.ended}): ${ptyd.tail()}`);
      if (Date.now() > until) throw new Problem(`ptyd does not answer: ${ptyd.tail()}`);
      await sleep(100);
    }
    const server = start(path.join(dist, 'server/main.js'), { ...env, DECK_TOKEN: randomBytes(32).toString('base64url') }, tmp);
    running.push(server);

    await healthy(server, port, id);
    if (ptyd.ended) throw new Problem(`ptyd ended (${ptyd.ended}): ${ptyd.tail()}`);
    await checkPage(port, id);
    await checkDoor(port, ['/api/hosts', '/api/h/smoke/sessions', '/api/h/smoke/fs/list?path=/', '/api/h/smoke/update'], [['/ws/h/smoke', {}]]);

    if (!(await server.stop())) console.error('warning: the server did not stop on SIGTERM within 5 s');

    await tryLauncher(root, tmp, env, running);
    console.log(`smoke ok ${id.sha} client ${id.client}`);
  } finally {
    await Promise.all(running.map(p => p.stop()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const root = path.resolve(opt('release') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
(argv.includes('--hub') ? smokeHub : smoke)(root, opt('sha')).then(() => process.exit(0), e => {
  console.error(`error: ${e instanceof Problem ? e.message : e?.stack ?? String(e)}`);
  process.exit(1);
});
