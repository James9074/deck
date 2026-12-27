#!/usr/bin/env node
// Builds the client and the server into one output directory and writes build.json.
//
//   node scripts/build.mjs                       this working copy, into dist/
//   node scripts/build.mjs --release --sha SHA   a release tree: install dependencies, build, drop the development ones
//   --out DIR                                    default dist
//
// The recipe travels with the release: an updater runs the copy of this file that came with the commit it is building. Nothing is
// imported from node_modules before the install step has run.
//
// Exit codes: 1 the build is broken, 69 the network was the problem, 74 the disk was full (both worth another try later).

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_NETWORK = 69;
export const EXIT_DISK = 74;

/** Packages whose own install scripts may run. Everyone else's are skipped: an update must not run code nobody reviewed. */
export const SCRIPTED = ['node-pty', 'sharp'];

const NETWORK = /\b(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|UND_ERR_\w*TIMEOUT)\b|npm error network|network (?:timeout|error)|\b50[234] (?:Bad Gateway|Service Unavailable|Gateway Time)/i;

/** What npm itself says it was short of. Anything else in its output may be quoted from a compiler, and that from a source file. */
export const npmTrouble = tail => (/^npm (?:error|ERR!) code (?:ENOSPC|EDQUOT)\s*$/m.test(tail) ? 'disk' : NETWORK.test(tail) ? 'network' : '');

/** Whether the disk, or the person's quota, was full. By error codes: a message may quote a source line that happens to say so. */
const diskFull = e => !!e && (['ENOSPC', 'EDQUOT'].includes(e.code) || diskFull(e.cause)
  || (Array.isArray(e.errors) && e.errors.some(x => diskFull(x) || (!x.location && /no space left on device|disk quota exceeded/i.test(String(x.text ?? '')))))); // esbuild: an error without a place in a source

const QUIET = ['--no-audit', '--no-fund', '--loglevel=error'];

/** The commands that turn an exported tree into an installed one, in order. `args` is decided when the step runs. */
export function installSteps(root, node = process.execPath) {
  const has = p => fs.existsSync(path.join(root, p));
  const scripted = () => SCRIPTED.filter(n => has(`node_modules/${n}/package.json`));
  return [
    { name: 'npm ci', cmd: 'npm', net: true, args: () => ['ci', '--ignore-scripts', '--include=dev', '--prefer-offline', ...QUIET] },
    { name: 'native modules', cmd: 'npm', net: true, args: () => (scripted().length ? ['rebuild', '--ignore-scripts=false', ...QUIET, ...scripted()] : null) },
    { name: 'postinstall', cmd: node, args: () => (has('scripts/postinstall.mjs') ? ['scripts/postinstall.mjs'] : null) },
  ];
}
const pruneStep = { name: 'prune', cmd: 'npm', args: () => ['prune', '--omit=dev', '--ignore-scripts', '--offline', ...QUIET] };

/** Runs a step with its output shown. */
function run(cmd, args, cwd, env) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const take = (d, to) => { to.write(d); tail = (tail + d).slice(-16384); };
    child.stdout.on('data', d => take(d, process.stdout));
    child.stderr.on('data', d => take(d, process.stderr));
    child.once('error', e => resolve({ code: 1, trouble: '', error: `${cmd}: ${e.message}` }));
    child.once('close', code => resolve({ code: code ?? 1, trouble: cmd === 'npm' ? npmTrouble(tail) : '' }));
  });
}

async function steps(list, root, env) {
  for (const s of list) {
    const args = s.args();
    if (!args) continue;
    console.log(`[step] ${s.name}`);
    const r = await run(s.cmd, args, root, env);
    if (r.code !== 0) {
      if (r.error) console.error(`error: ${r.error}`);
      console.error(`error: ${s.name} failed`);
      process.exit(r.trouble === 'disk' ? EXIT_DISK : s.net && r.trouble === 'network' ? EXIT_NETWORK : 1);
    }
  }
}

/**
 * Identifies what the browser runs. Two builds of the same client give the same id, so a release that only changes the server does not
 * ask anyone to refresh. Source maps are left out.
 */
export function clientHash(dir) {
  const files = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (!e.name.endsWith('.map')) files.push([path.relative(dir, f).split(path.sep).join('/'), f]);
    }
  };
  walk(dir);
  const h = createHash('sha256');
  for (const [name, f] of files.sort((a, b) => (a[0] < b[0] ? -1 : 1))) h.update(name).update('\0').update(createHash('sha256').update(fs.readFileSync(f)).digest());
  return h.digest('hex').slice(0, 16);
}

/**
 * The page has to know its own build to compare it with the server's hello (client/src/lib/deck.ts reads this). It goes into index.html,
 * which is never cached, and not into a chunk: a chunk whose content changed while its hashed name did not would stay stale in every
 * browser cache.
 */
export function stampIndex(html, id) {
  if (!/<head[^>]*>/i.test(html)) throw new Error('client index.html has no <head>');
  const content = JSON.stringify(id).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return html.replace(/<head[^>]*>/i, m => `${m}\n    <meta name="deck-build" content="${content}">`);
}

export function readProtocol(root) {
  const m = /export const PROTOCOL\s*=\s*(\d+)/.exec(fs.readFileSync(path.join(root, 'shared/types.ts'), 'utf8'));
  if (!m) throw new Error('PROTOCOL not found in shared/types.ts');
  return Number(m[1]);
}

function headSha(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', env });
  const head = git('rev-parse', 'HEAD');
  if (head.status !== 0) return 'local';
  return head.stdout.trim() + (git('status', '--porcelain').stdout?.trim() ? '-dirty' : '');
}

async function build(root, out, sha) {
  console.log('[step] client');
  const { build: vite } = await import('vite');
  await vite({ root: path.join(root, 'client'), configFile: path.join(root, 'vite.config.ts'), mode: 'production', logLevel: 'warn', build: { outDir: path.join(out, 'client'), emptyOutDir: true } });
  const id = { sha, builtAt: Date.now(), client: clientHash(path.join(out, 'client')), protocol: readProtocol(root) };
  const index = path.join(out, 'client/index.html');
  fs.writeFileSync(index, stampIndex(fs.readFileSync(index, 'utf8'), id));

  console.log('[step] server');
  fs.rmSync(path.join(out, 'server'), { recursive: true, force: true });
  const { build: esbuild } = await import('esbuild');
  await esbuild({
    absWorkingDir: root, outdir: path.join(out, 'server'),
    entryPoints: [{ in: 'server/main.ts', out: 'main' }, { in: 'server/ptyd/main.ts', out: 'ptyd' }],
    bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', sourcemap: true, logLevel: 'warning',
  });
  // Last, so a directory with a build.json is a finished build.
  fs.writeFileSync(path.join(out, 'build.json'), `${JSON.stringify(id)}\n`);
  console.log(JSON.stringify(id));
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const out = path.resolve(root, opt('out') ?? 'dist');
  const release = argv.includes('--release');
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` };
  delete env.NODE_ENV; // "production" would make npm leave out what the build needs
  for (const k of Object.keys(env)) if (/^npm_/i.test(k)) delete env[k];
  fs.rmSync(path.join(out, 'build.json'), { force: true });
  if (release) await steps(installSteps(root), root, env);
  await build(root, out, opt('sha') ?? headSha(root));
  if (release) await steps([pruneStep], root, env);
}

const invoked = () => { try { return fs.realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url); } catch { return false; } };
if (invoked()) {
  main().then(() => process.exit(0), e => {
    console.error(e?.stack ?? String(e));
    const first = e?.errors?.[0]; // esbuild and rolldown: the message itself only counts them
    const said = String(e?.message ?? e).replace(/\x1b\[[\d;]*m/g, '').split('\n').map(l => l.trim()).filter(l => l && !/^Build failed with \d+ error/.test(l))[0];
    console.error(`error: ${first?.text ? `${first.location ? `${first.location.file}:${first.location.line}: ` : ''}${first.text}` : said ?? 'build failed'}`);
    process.exit(diskFull(e) ? EXIT_DISK : 1);
  });
}
