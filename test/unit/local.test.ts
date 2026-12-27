import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { againArgs, createLocal, localArgs, parseProfile, readStatus, registerLocal, relayOrigin, type Local, type LocalFlags, type LocalProfile } from '../../server/claude/local.ts';
import type { Ctx, Handler, Router } from '../../server/services.ts';

const A = '7c1e40b2-1111-4222-8333-444455556666', B = '9a0b1c2d-1111-4222-8333-444455556666', C = '0d0e0f10-1111-4222-8333-444455556666';
let bodies: unknown[] = [], swapping: ((r: { status: number; body: string }) => void) | undefined, onSwap: ((r: NonNullable<typeof swapping>) => void) | undefined;
let dir = '', settings = '', relay: Server, port = 0, asked: IncomingMessage[] = [], warned: string[] = [], reply: { status: number; body: string } | 'never' = { status: 200, body: '' };
const log = { info() {}, warn: (m: string) => { warned.push(m); }, error() {} };
const GOOD = (over: object = {}, env: Record<string, unknown> = {}) => ({ apiKeyHelper: '/bin/echo none', env: { ANTHROPIC_API_KEY: 'dummy', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '32768', ...env }, ...over });
const put = (v: unknown): void => writeFileSync(settings, typeof v === 'string' ? v : JSON.stringify(v));
const profile = (over: object = {}): void => { mkdirSync(join(dir, 'config'), { recursive: true }); writeFileSync(join(dir, 'config/local.json'), JSON.stringify({ label: 'Local', settings, relay: `http://127.0.0.1:${port}`, context: 32768, names: ['local', 'qwen3.8-27b', 'glm-4.7-flash'], ...over })); };
const make = (): Local => createLocal({ configDir: join(dir, 'config'), dataDir: join(dir, 'data'), home: dir }, log, { relayMs: 150, recheckMs: 0 });
const flags = (o: Partial<LocalFlags> = {}): LocalFlags => ({ settings, bare: true, model: 'local', ...o });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deck-local-')); settings = join(dir, 'local-llm-settings.json'); asked = []; warned = []; reply = { status: 200, body: '{"chosen":"qwen3.8-27b","loaded":{"qwen3.8-27b":32768},"in_flight":0,"swapping":false,"gpu_job":null,"last":"started","error":null}' };
  bodies = []; swapping = undefined;
  relay = createServer((req, res) => { asked.push(req); if (req.method === 'POST') { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { bodies.push([req.url!, b, req.headers['x-local-model'], req.headers.origin]); swapping = r => { res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(r.body); }; onSwap?.(swapping); }); return; } if (reply !== 'never') { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(reply.body); } });
  await new Promise<void>(r => { relay.listen(0, '127.0.0.1', r); });
  port = (relay.address() as AddressInfo).port; put(GOOD());
});
afterEach(async () => { relay.closeAllConnections(); await new Promise(r => { relay.close(r); }); rmSync(dir, { recursive: true, force: true }); });

describe('the profile of a machine', () => {
  it('names a settings file, a relay on this machine and a size', () => {
    expect(parseProfile({ settings: '~/x/../local/settings.json', relay: 'http://127.0.0.1:12340/', context: 32768, names: ['local'] }, '/home/a')).toEqual({ label: 'Local', settings: '/home/a/local/settings.json', relay: 'http://127.0.0.1:12340', context: 32768, names: ['local'], args: [], models: [] });
    for (const [what, v] of [['is not an object', []], ['settings', { settings: 'x.json' }], ['settings', { settings: '/a\u0000b' }], ['relay', { settings: '/a', relay: 'https://127.0.0.1:1' }], ['context', { settings: '/a', relay: 'http://127.0.0.1:1', context: '32768' }], ['names', { settings: '/a', relay: 'http://127.0.0.1:1', context: 32768, names: ['claude-opus-5-5'] }], ['names', { settings: '/a', relay: 'http://127.0.0.1:1', context: 32768, names: ['opus'] }]] as const) expect(parseProfile(v, '/h'), what).toMatch(what);
  });
  const ARGS = ['--bare', '--tools', 'Bash,Read', '--permission-mode', 'manual', '--strict-mcp-config', '--mcp-config', '/h/mcp.json', '--disable-slash-commands', '--model', 'local', '--system-prompt-file', '/h/p.txt'];
  const MODELS = [{ id: 'qwen', name: 'qwen3.8-27b', label: 'Qwen3.8 27B' }, { id: 'glm', name: 'glm-4.7-flash', label: 'GLM 4.7 Flash', note: 'Less reliable' }];
  const full = (o: object = {}) => parseProfile({ settings: '/h/s.json', relay: 'http://127.0.0.1:1', context: 32768, names: ['local'], args: ARGS, cwd: '~/work', models: MODELS, ...o }, '/home/a');
  it('names what a session is always started with', () => {
    expect(full()).toMatchObject({ args: ARGS, cwd: '/home/a/work', names: ['local', 'qwen3.8-27b', 'glm-4.7-flash'], models: MODELS });
    expect(localArgs(full() as LocalProfile, { name: 'n', prompt: '--dangerously-skip-permissions' })).toEqual(['--bg', ...ARGS, '--settings', '/h/s.json', '--name', 'n', '--', '--dangerously-skip-permissions']);
    expect(localArgs(full() as LocalProfile, { prompt: '' })).toEqual(['--bg', ...ARGS, '--settings', '/h/s.json']); expect(localArgs(full() as LocalProfile, { prompt: 'x', rip: true })).toEqual(['--bg', ...ARGS, '--allow-dangerously-skip-permissions', '--settings', '/h/s.json', '--', 'x']);
    expect(againArgs({ ...full() as LocalProfile, args: ['--bare', '--permission-mode', 'manual', '--model', 'manual'] }, A, '')).toEqual(['--bg', '--resume', A, '--bare', '--permission-mode', 'bypassPermissions', '--model', 'manual', '--allow-dangerously-skip-permissions', '--settings', '/h/s.json']);
  });
  it('gives no permission, and goes nowhere else', () => {
    const args = (f: (a: string[]) => string[]) => full({ args: f([...ARGS]) });
    for (const x of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--allowed-tools', '--settings', '--resume', '--bg', '--name', '--', 'prompt', '--add-dir', '--fallback-model', '__proto__', 'constructor']) expect(args(a => [...a, x, 'y']), x).toMatch(/^"args" has "[^"]*", which a local session is not started with$/);
    expect(args(a => a.filter(x => x !== '--bare'))).toBe('"args" does not have --bare');
    for (const m of ['auto', 'bypassPermissions', 'dontAsk', 'acceptEdits', '']) expect(args(a => a.map(x => (x === 'manual' ? m : x))), m).toMatch(/permission-mode/);
    expect(args(a => a.map(x => (x === 'local' ? 'claude-opus-5-5' : x)))).toMatch('a model of Claude'); expect(args(a => a.map(x => (x === 'local' ? 'opus' : x)))).toMatch('a model of Claude');
    expect(args(a => [...a, '--tools', 'Bash'])).toMatch('twice'); expect(args(a => [...a, '--disallowed-tools'])).toMatch('no value'); expect(args(a => ['--tools', ...a])).toMatch('no value');
    expect(full({ start: ['~/bin/relay', 'start'] })).toMatchObject({ start: ['/home/a/bin/relay', 'start'] }); for (const start of [['relay'], [], ['/x', 'a\nb'], ['/x', ''], 'x', Array(9).fill('/x')]) expect(full({ start }), JSON.stringify(start)).toMatch('"start"');
    expect(full({ cwd: 'work' })).toMatch('"cwd"'); expect(full({ models: [{ id: 'x', name: 'claude-x' }] })).toMatch('a model of Claude'); expect(full({ models: [{ id: '../x', name: 'y' }, null, { id: 'z' }] })).toMatchObject({ models: [] });
  });
  it('knows this machine from others', () => {
    expect(['http://127.0.0.1:12340', 'http://localhost:1/v1', 'http://[::1]:80/'].map(relayOrigin)).toEqual(['http://127.0.0.1:12340', 'http://localhost:1', undefined /* its own port is not said */]);
    for (const x of ['https://127.0.0.1:1', 'http://127.0.0.1', 'http://192.168.1.9:12340', 'http://127.0.0.1.evil.example:1', 'http://localhost.evil:1', 'http://a:b@127.0.0.1:1', 'http://127.0.0.1@evil.example:1', 'https://api.anthropic.com', '', undefined, 7]) expect(relayOrigin(x), String(x)).toBeUndefined();
  });
  it('that makes no sense is not used, and said once', () => {
    profile({ relay: 'http://10.0.0.1:12340' }); const l = make();
    expect(l.profile()).toBeUndefined(); l.profile(); expect(warned).toHaveLength(1);
    profile(); expect(l.profile()).toMatchObject({ context: 32768 });
    rmSync(join(dir, 'config/local.json')); expect(l.profile()).toBeUndefined();
  });
});

describe('a local session', () => {
  it('is known by its settings file: the one of the profile, or any with --bare', () => {
    const l = make();
    expect(l.see({ sid: A, flags: flags(), models: [] })).toEqual({ context: 32768 }); // from the file itself
    expect(l.see({ sid: B, flags: flags({ bare: undefined }), models: [] })).toBeUndefined(); // a file of settings is nothing special by itself
    for (const x of ['{"ultracode":true}', ' {"a":1}', undefined, 'relative.json']) expect(l.see({ sid: C, flags: flags({ settings: x, model: undefined }), models: [] }), String(x)).toBeUndefined();
    profile({ context: 8192 }); expect(l.see({ sid: B, flags: flags({ bare: undefined }), models: [] })).toEqual({ context: 8192, label: 'Local' });
  });
  it('is remembered, with what answered in it, also by the next server', () => {
    const l = make(); l.see({ sid: A, flags: flags({ model: 'qwen3.8-27b' }), models: ['local', 'claude-opus-5-5', 'opus', '<synthetic>'] });
    expect(['qwen3.8-27b', 'local', 'local[1m]', 'claude-opus-5-5', 'opus', '<synthetic>', 'other', undefined].map(l.isModel)).toEqual([true, true, true, false, false, false, false, false]);
    expect(JSON.parse(readFileSync(join(dir, 'data/local-sessions.json'), 'utf8'))).toEqual({ sids: [A], models: ['local', 'qwen3.8-27b'] });
    const next = make(); expect(next.isModel('qwen3.8-27b')).toBe(true);
    expect(next.see({ sid: A, models: [] })).toEqual({}); // its job is gone
    expect(next.see({ sid: B, models: ['qwen3.8-27b'] })).toEqual({}); // answered by one
    expect(next.see({ sid: C, models: ['claude-opus-5-5'] })).toBeUndefined();
  });
  it('is not remembered twice, and the list does not grow without end', () => {
    const l = make(), p = join(dir, 'data/local-sessions.json');
    for (let i = 0; i < 520; i++) l.see({ sid: `s${i}`, flags: flags(), models: ['local'] });
    expect(JSON.parse(readFileSync(p, 'utf8')).sids).toHaveLength(500); writeFileSync(p, 'x'); l.see({ sid: 's519', flags: flags(), models: ['local'] }); expect(readFileSync(p, 'utf8')).toBe('x');
  });
});

describe('what it would start with', () => {
  it('is good when the file leads to the relay and nowhere else', async () => {
    const l = make(); expect(await l.check(flags())).toBeUndefined(); expect(asked).toEqual([]); // the relay is only asked when it counts
    profile(); expect(await l.check(flags(), { relay: true })).toBeUndefined();
    expect(asked.map(r => [r.method, r.url, r.headers.host, r.headers.origin, r.headers.authorization, r.headers['sec-fetch-mode']])).toEqual([['GET', '/local/status', `127.0.0.1:${port}`, undefined, undefined, undefined]]);
  });
  it('is refused for anything else, and says why', async () => {
    const l = make(), no = async (v: unknown, f = flags()): Promise<string | undefined> => { if (v !== undefined) put(v); return l.check(f); };
    expect(await no(undefined, flags({ settings: undefined }))).toMatch('without a settings file');
    expect(await no(undefined, flags({ settings: '{"env":{}}' }))).toMatch('without a settings file');
    expect(await no(undefined, flags({ bare: undefined }))).toMatch('without --bare');
    expect(await no('{ not json')).toBe('Its settings file cannot be read: ~/local-llm-settings.json');
    expect(await no('[]')).toMatch('does not send its requests to the local relay'); expect(await no({ apiKeyHelper: 'x' })).toMatch('does not send its requests');
    for (const url of ['https://api.anthropic.com', '', undefined, 'http://192.168.1.9:12340']) expect(await no(GOOD({}, { ANTHROPIC_BASE_URL: url })), String(url)).toMatch('does not send its requests');
    for (const v of [undefined, '', '  ']) expect(await no(GOOD({}, { ANTHROPIC_API_KEY: v, ANTHROPIC_AUTH_TOKEN: 'dummy' })), String(v)).toMatch('no ANTHROPIC_API_KEY of its own'); // neither a helper nor a token keeps the daemon's out
    expect(await no(GOOD({}, { ANTHROPIC_API_KEY: 'sk-ant-api03-x' }))).toMatch('holds a real key'); expect(await no(GOOD({ apiKeyHelper: undefined }))).toBeUndefined();
    for (const k of ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY']) for (const v of [undefined, '0', '', 'false']) expect(await no(GOOD({}, { [k]: v })), `${k} ${v}`).toMatch('other connections');
    put(GOOD()); profile({ relay: 'http://127.0.0.1:9' }); expect(await l.check(flags())).toMatch('does not send its requests'); // to another than the one of the profile
    rmSync(settings); expect(await l.check(flags())).toBe('Its settings file is gone: ~/local-llm-settings.json');
    mkdirSync(settings); expect(await l.check(flags())).toMatch('is not a settings file');
  });
  it('is refused while the relay does not answer, or something else does', async () => {
    profile(); const l = make(), ask = () => l.check(flags(), { relay: true });
    for (const r of [{ status: 503, body: '{}' }, { status: 200, body: 'hello' }, { status: 200, body: '{"chosen":""}' }]) { reply = r; expect(await ask()).toMatch('Something else'); }
    reply = 'never'; expect(await ask()).toMatch('did not answer');
    relay.closeAllConnections(); await new Promise(r => { relay.close(r); });
    expect(await ask()).toBe(`The local relay is not running (127.0.0.1:${port}).`);
    await new Promise<void>(r => { relay.listen(0, '127.0.0.1', r); });
  });
});

describe('how it is doing', () => {
  const P = parseProfile({ settings: '/h/s.json', relay: 'http://127.0.0.1:1', context: 32768, models: [{ id: 'qwen', name: 'qwen3.8-27b', label: 'Qwen3.8 27B' }, { id: 'glm', name: 'glm-4.7-flash', label: 'GLM 4.7 Flash', note: 'Less reliable' }] }, '/h') as LocalProfile;
  const s = (o: object) => readStatus({ chosen: 'qwen3.8-27b', loaded: { 'qwen3.8-27b': 32768 }, in_flight: 0, swapping: false, gpu_job: null, last: 'started', error: null, ...o }, P, 5);
  it('is what the relay says, in words of the deck', () => {
    expect(s({})).toEqual({ label: 'Local', state: 'ready', at: 5, models: [{ id: 'qwen', label: 'Qwen3.8 27B' }, { id: 'glm', label: 'GLM 4.7 Flash', note: 'Less reliable' }], chosen: 'qwen', chosenLabel: 'Qwen3.8 27B' });
    expect(s({ loaded: {} }).state).toBe('unloaded'); expect(s({ swapping: true, in_flight: 2 })).toMatchObject({ state: 'loading', inFlight: 2 });
    expect(s({ gpu_job: 'train-7' })).toMatchObject({ state: 'ready', job: 'train-7' }); expect(s({ gpu_job: 'train-7', loaded: {} })).toMatchObject({ state: 'job', job: 'train-7' });
    expect(s({ loaded: {}, error: 'The model server did not answer' })).toMatchObject({ state: 'no-server', says: 'The model server did not answer' });
    expect(s({ chosen: 'other\u0007 one' })).toMatchObject({ chosen: 'other one', chosenLabel: 'other one', state: 'unloaded' }); expect(s({ chosen: 'toString' }).state).toBe('unloaded');
    for (const x of [null, [], 'x', { chosen: 7, loaded: 'x', gpu_job: {}, in_flight: -1, error: 5 }]) expect(readStatus(x, P, 5)).toMatchObject({ state: 'unloaded' });
  });
  it('is asked once for everyone, and says when nobody answers', async () => {
    const get = async (l: Local): Promise<unknown> => { const routes = new Map<string, Handler>(); registerLocal({ on: (m: string, p: string, h: Handler) => { routes.set(`${m} ${p}`, h); } } as unknown as Router, l); return routes.get('GET local')!({} as Ctx); };
    let t = 1_000_000; const l = createLocal({ configDir: join(dir, 'config'), dataDir: join(dir, 'data'), home: dir }, log, { recheckMs: 0, statusMs: 150, now: () => t });
    await expect(get(l)).rejects.toMatchObject({ status: 404 }); expect(asked).toEqual([]);
    profile({ models: [{ id: 'qwen', name: 'qwen3.8-27b', label: 'Qwen' }] });
    const [a, b] = await Promise.all([get(l), get(l)]); expect(a).toEqual(b); expect(a).toMatchObject({ state: 'ready', chosen: 'qwen' }); await get(l); expect(asked).toHaveLength(1);
    t += 3000; reply = 'never'; expect(await get(l)).toMatchObject({ state: 'late' });
    t += 3000; reply = { status: 404, body: 'x' }; expect(await get(l)).toMatchObject({ state: 'no-relay', says: 'Something else answers at its address' });
    t += 3000; profile({ relay: 'http://127.0.0.1:9' }); expect(await get(l)).toMatchObject({ state: 'no-relay' });
  });
});

describe('another model', () => {
  const two = { models: [{ id: 'qwen', name: 'qwen3.8-27b', label: 'Qwen' }, { id: 'glm', name: 'glm-4.7-flash', label: 'GLM' }] };
  let t = 1_000_000; const made = (): Local => createLocal({ configDir: join(dir, 'config'), dataDir: join(dir, 'data'), home: dir }, log, { recheckMs: 0, statusMs: 300, relayMs: 300, soonMs: 80, swapMs: 600, startMs: 600, pollMs: 60, now: () => (t += 3000) });
  const routes = (l: Local) => { const r = new Map<string, Handler>(); registerLocal({ on: (m: string, p: string, h: Handler) => { r.set(`${m} ${p}`, h); } } as unknown as Router, l); return (k: string, body?: unknown) => r.get(k)!({ json: async () => body } as unknown as Ctx); };
  afterEach(() => { onSwap = undefined; });
  it('is asked of the relay by the server, by its id alone', async () => {
    profile(two); const call = routes(made()); onSwap = r => r({ status: 200, body: '{"chosen":"glm-4.7-flash","was":"qwen3.8-27b"}' });
    reply = { status: 200, body: '{"chosen":"glm-4.7-flash","loaded":{"glm-4.7-flash":32768}}' };
    expect(await call('POST local/swap', { model: 'glm', url: 'http://evil', headers: { a: 1 } })).toMatchObject({ state: 'ready', chosen: 'glm' });
    expect(bodies).toEqual([['/local/swap', '{"model":"glm"}', '1', undefined]]);
    for (const b of [{ model: 'other' }, { model: 'qwen3.8-27b' }]) await expect(call('POST local/swap', b), JSON.stringify(b)).rejects.toMatchObject({ status: 409 });
    for (const b of [null, {}, { model: 7 }, { model: '../x' }, { model: 'a b' }]) await expect(call('POST local/swap', b), JSON.stringify(b)).rejects.toMatchObject({ status: 400 });
    expect(bodies).toHaveLength(1);
  });
  it('that is refused is refused at once, and says why', async () => {
    profile(two); const call = routes(made());
    for (const [status, body, why] of [[503, '{"error":"GPU job 7 is running or queued; the model cannot be loaded now","chosen":"qwen3.8-27b"}', 'GPU job 7 is running or queued; the model cannot be loaded now'], [503, '{"error":{"message":"busy"}}', 'busy'], [400, 'x', 'The relay refused it (400).']] as const) { onSwap = r => r({ status, body }); await expect(call('POST local/swap', { model: 'glm' }), body).rejects.toMatchObject({ status: 409, message: `GLM was not loaded. ${why}`.replace('GLM was not loaded. ', '') }); expect(await call('GET local')).not.toHaveProperty('failed'); }
  });
  it('takes a while: the status says so, a second one waits its turn, and what fails late is told', async () => {
    profile(two); const call = routes(made());
    expect(await call('POST local/swap', { model: 'glm' })).toMatchObject({ state: 'loading', to: 'GLM', chosen: 'qwen' });
    expect(await call('POST local/swap', { model: 'glm' })).toMatchObject({ state: 'loading' }); await expect(call('POST local/swap', { model: 'qwen' })).rejects.toMatchObject({ status: 409, message: 'GLM is being loaded. Wait until it is done.' });
    expect(bodies).toHaveLength(1); swapping!({ status: 503, body: '{"error":"a reply took longer than 300 s"}' }); await new Promise(r => setTimeout(r, 40));
    expect(await call('GET local')).toMatchObject({ state: 'ready', failed: 'GLM was not loaded. a reply took longer than 300 s' });
    expect(await call('POST local/swap', { model: 'glm' })).not.toHaveProperty('failed'); await new Promise(r => setTimeout(r, 700)); // nobody answers at all
    expect(await call('GET local')).toMatchObject({ failed: 'GLM was not loaded. It took too long.' });
  });
  it('the relay is started by the one command of the profile, and has to answer', async () => {
    const run = (body: string): string => { const p = join(dir, 'relay.sh'); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; }, mark = join(dir, 'ran');
    profile(two); await expect(routes(made())('POST local/start')).rejects.toMatchObject({ status: 409, message: 'This machine has no command for that.' });
    const p = run(`echo "$1 $# $ANTHROPIC_X" >> ${mark}`); profile({ ...two, start: [p, 'start'] }); process.env.ANTHROPIC_X = 'k';
    const inside = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT'].map(k => [k, process.env[k]] as const); for (const [k] of inside) delete process.env[k]; // as a service has it
    try {
      const l = made(), call = routes(l); expect(await call('GET local')).toMatchObject({ canStart: true });
      expect(await call('POST local/start')).toMatchObject({ state: 'ready' }); expect(existsSync(mark)).toBe(false); // it runs already
      relay.closeAllConnections(); await new Promise(r => { relay.close(r); });
      await expect(call('POST local/start')).rejects.toMatchObject({ status: 409, message: 'It was started, and does not answer yet.' }); expect(readFileSync(mark, 'utf8')).toBe('start 1 \n');
      await Promise.all([l.startRelay(), l.startRelay()]); expect(readFileSync(mark, 'utf8')).toBe('start 1 \nstart 1 \n'); // one at a time
      run('echo "relay FAILED, see the log"'); expect(await l.startRelay()).toBe('relay FAILED, see the log');
      run('echo no such thing >&2; exit 3'); expect(await l.startRelay()).toBe('no such thing');
      profile({ ...two, start: [join(dir, 'nothing')] }); expect(await l.startRelay()).toBe('~/nothing is not there.');
      run('sleep 6'); profile({ ...two, start: [p] }); const from = Date.now(); expect(await l.startRelay()).toBe('It was started, and does not answer yet.'); expect(Date.now() - from).toBeLessThan(5000); // one that stays in front does not hold the deck
      profile({ ...two, start: [run(`${process.execPath} -e "require('http').createServer((q, r) => r.end(JSON.stringify({ chosen: 'qwen3.8-27b' }))).listen(${port}, '127.0.0.1'); setTimeout(() => process.exit(), 4000)" >/dev/null 2>&1 &`)] }); expect(await l.startRelay()).toBeUndefined();
    } finally { delete process.env.ANTHROPIC_X; for (const [k, v] of inside) if (v !== undefined) process.env[k] = v; relay = createServer(); await new Promise<void>(r => { relay.listen(0, '127.0.0.1', r); }); }
  }, 30_000);
});

describe('the deck', () => {
  it('wakes one only when that is safe', async () => {
    profile(); const l = make(); l.see({ sid: A, flags: flags(), models: ['local'] });
    for (const use of ['attach', 'send', 'wake', 'respawn'] as const) expect(await l.refuse(A, use), use).toBeUndefined();
    put(GOOD({}, { ANTHROPIC_BASE_URL: undefined }));
    for (const use of ['attach', 'wake', 'respawn'] as const) expect(await l.refuse(A, use), use).toMatch('cannot go on safely. ~/local-llm-settings.json does not send');
    expect(await l.refuse(A, 'send')).toBeUndefined(); // it runs, with what it was started with
    put(GOOD()); reply = { status: 503, body: '' }; expect(await l.refuse(A, 'wake')).toMatch('Something else'); expect(await l.refuse(A, 'attach')).toBeUndefined(); // looking at one that runs needs no relay
    expect(await l.refuse(A, 'background')).toMatch('would run on your Claude account');
  });
  it('wakes none whose start nobody knows any more', async () => {
    const l = make(); l.see({ sid: A, flags: flags(), models: ['local'] });
    const next = make(); for (const use of ['wake', 'attach', 'respawn'] as const) expect(await next.refuse(A, use), use).toMatch('not known any more'); // before its first look at the list
    next.see({ sid: A, models: ['local'] }); expect(await next.refuse(A, 'wake')).toMatch('not known any more'); expect(await next.refuse(A, 'background')).toMatch('Claude account');
    next.see({ sid: A, flags: flags(), models: ['local'] }); expect(await next.refuse(A, 'wake')).toBeUndefined();
  });
  it('sends nothing to a session that asks Anthropic for a model of this machine', async () => {
    const l = make(); l.see({ sid: A, flags: flags({ model: 'qwen3.8-27b' }), models: ['qwen3.8-27b'] });
    expect(l.see({ sid: B, flags: { model: 'qwen3.8-27b' }, models: [] })).toBeUndefined();
    for (const use of ['send', 'wake', 'respawn', 'background'] as const) expect(await l.refuse(B, use), use).toMatch('asks Anthropic for qwen3.8-27b');
    expect(await l.refuse(B, 'attach')).toBeUndefined();
    l.see({ sid: B, flags: { model: 'opus' }, models: [] }); expect(await l.refuse(B, 'send')).toBeUndefined();
  });
  it('leaves every other session alone', async () => { const l = make(); l.see({ sid: C, flags: { model: 'claude-opus-5-5' }, models: ['claude-opus-5-5'] }); for (const use of ['attach', 'send', 'wake', 'respawn', 'background'] as const) { expect(await l.refuse(C, use), use).toBeUndefined(); expect(await l.refuse('unheard-of', use), use).toBeUndefined(); } });
});
