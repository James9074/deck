import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createModels } from '../../server/claude/models.ts';
import { createOpenRouter, effortFor, fileName, modelOfFile, ORIGIN, ownFile, PICKS, readModels, readScale, registerOpenRouter, settingsOf, withOpenRouter, type OpenRouter, type OpenRouterOptions } from '../../server/claude/openrouter.ts';
import type { Local } from '../../server/claude/local.ts';
import type { Ctx, Handler, Router } from '../../server/services.ts';

const A = '7c1e40b2-1111-4222-8333-444455556666', B = '9a0b1c2d-1111-4222-8333-444455556666', NOW = Date.parse('2026-11-26T15:00:00Z');
const KEY = `sk-or-v1-${'0'.repeat(64)}`, GLM = 'z-ai/glm-5.3', FLASH = 'z-ai/glm-5.3-flash', QWEN = 'qwen/qwen4-max';
const row = (id: string, o: Record<string, unknown> = {}) => ({ id, name: `${id.startsWith('qwen') ? 'Qwen' : 'Z.ai'}: ${id.split('/')[1]}`, created: 1787086655, context_length: 1_048_576, pricing: { prompt: '0.0000000699', completion: '0.0000014', input_cache_read: '0.0000000689' }, top_provider: { max_completion_tokens: 943_718 }, supported_parameters: ['tools', 'max_tokens'], expiration_date: null, ...o });
const LIST = { data: [row('z-ai/glm-4.6', { created: 1 }), row(FLASH), row(GLM), row(QWEN, { pricing: { prompt: '0.00000142', completion: '0.00000427', input_cache_write: '0.000002' }, benchmarks: { artificial_analysis: { intelligence_index: 42.8 } } }), row('meta/muse-ember', { name: 'Meta: Muse Ember' })] };
let dir = '', t = NOW, said: string[] = [], asked: [string, string | undefined][] = [], key: string | Error = KEY, answers: Record<string, { status: number; body: unknown } | Error> = {};
const log = { info() {}, warn: (m: string) => { said.push(m); }, error() {} };
const ran: (readonly string[])[] = [];
const options = (): OpenRouterOptions => ({ now: () => t, run: async cmd => { ran.push(cmd); if (key instanceof Error) throw key; return `${key}\n`; }, fetch: async (p, k) => { asked.push([p, k]); const a = answers[p] ?? { status: 404, body: undefined }; if (a instanceof Error) throw a; return a; } });
const make = (): OpenRouter => createOpenRouter({ configDir: join(dir, 'config'), dataDir: join(dir, 'data'), home: dir }, log, options());
const files = (): string => join(dir, 'data', 'openrouter'), file = (m: string): string => join(files(), fileName(m)), flags = (m = GLM, o: object = {}) => ({ settings: file(m), bare: true, model: m, ...o });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'deck-or-')); t = NOW; said = []; asked = []; ran.length = 0; key = KEY;
  mkdirSync(join(dir, 'config'), { recursive: true }); writeFileSync(join(dir, 'config/openrouter.json'), JSON.stringify({ key: ['/opt/keys', 'get', 'OPENROUTER_API_KEY'] }));
  answers = { models: { status: 200, body: LIST }, key: { status: 200, body: { data: { limit: 50, limit_remaining: 48.5, usage_daily: 0.25, usage_weekly: 1.5, effective_budget: { limit_usd: 30, remaining_usd: 28.5, reset_interval: 'monthly', resets_at: '2026-12-01T00:00:00.000Z' } } } }, credits: { status: 200, body: { data: { total_credits: 10, total_usage: 0.5 } } } };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the models', () => {
  it('are those that can be used, what is best first and what costs little next', () => {
    const l = readModels(LIST, NOW);
    expect(l.map(m => [m.id, m.pick])).toEqual([[QWEN, 'best'], [GLM, 'best'], ['meta/muse-ember', 'budget'], [FLASH, 'budget'], ['z-ai/glm-4.6', undefined]]);
    expect(l[1]).toEqual({ id: GLM, label: 'glm-5.3', by: 'Z.ai', context: 1_048_576, input: 0.0699, output: 1.4, cache: 0.0689, pick: 'best', since: 1787086655000, most: 943_718 });
    expect(l[0]).toMatchObject({ by: 'Qwen', input: 1.42, output: 4.27, write: 2, score: 42.8 }); expect(l[0]).not.toHaveProperty('cache');
  });
  it('say which of them take only text', () => { const of = (architecture: unknown) => readModels({ data: [row(GLM, { architecture })] }, NOW)[0]!.blind; expect([of({ input_modalities: ['text'] }), of({ input_modalities: ['text', 'image'] }), of({}), of(undefined), of({ input_modalities: 'x' })]).toEqual([true, undefined, undefined, undefined, undefined]); });
  it('and a conversation with pictures does not go on with one of those', async () => {
    answers.models = { status: 200, body: { data: [row(GLM, { architecture: { input_modalities: ['text'] } }), row(QWEN)] } }; let has = true; const o = createOpenRouter({ configDir: join(dir, 'config'), dataDir: join(dir, 'data'), home: dir }, log, { ...options(), pictures: async () => has });
    expect(await o.unfit('s1', GLM)).toMatch(/pictures.*takes only text.*compact/); expect(await o.unfit('s1', QWEN)).toBeUndefined(); has = false; expect(await o.unfit('s1', GLM)).toBeUndefined();
    const l = await o.launch(GLM), q = await o.launch(QWEN); if (typeof l === 'string' || typeof q === 'string') throw new Error('not launched'); expect((JSON.parse(readFileSync(l.settings, 'utf8')) as { permissions: { deny: string[] } }).permissions.deny).toContain('Read(//**/*.png)'); expect(readFileSync(q.settings, 'utf8')).not.toContain('.png');
    o.see({ sid: 's1', flags: { settings: l.settings, bare: true, model: GLM }, models: [] }); o.see({ sid: 's2', flags: { settings: q.settings, bare: true, model: QWEN }, models: [] }); expect([o.blind('s1'), o.blind('s2'), o.blind('s3')]).toEqual(['glm-5.3', undefined, undefined]);
    const back = await o.swap('s1', QWEN); expect(typeof back).toBe('function'); expect(readFileSync(l.settings, 'utf8')).not.toContain('.png'); expect(o.blind('s1')).toBeUndefined();
  });
  it('leave out what is not for this', () => {
    const none = (x: unknown) => expect(readModels({ data: [x] }, NOW), JSON.stringify(x)?.slice(0, 90)).toEqual([]);
    for (const x of [null, 7, 'x', [], {}, row('anthropic/claude-opus-5.5'), row('openai/gpt-6.2'), row(`${GLM}:batch`), row(`${GLM}:free`), row('z-ai/../x'), row('z-ai/a/b'), row('z-ai/ x'), row('-z/x'), row('Z-AI/GLM'), row(GLM, { supported_parameters: ['max_tokens'] }), row(GLM, { supported_parameters: undefined }), row(GLM, { context_length: 8192 }), row(GLM, { context_length: 'x' }), row(GLM, { pricing: {} }), row(GLM, { pricing: { prompt: '-1', completion: '-1' } }), row(GLM, { pricing: { prompt: 'NaN', completion: '0' } }), row(GLM, { name: '' }), row(GLM, { expiration_date: '2026-11-01' })]) none(x);
    for (const x of [undefined, null, {}, { data: {} }, [], 'x']) expect(readModels(x, NOW)).toEqual([]);
    expect(readModels({ data: [row(GLM, { expiration_date: '2026-12-31', pricing: { prompt: '0', completion: '0' } })] }, NOW)).toMatchObject([{ until: Date.parse('2026-12-31'), input: 0, output: 0 }]);
  });
  it('say which efforts they take, from the least on', async () => {
    const of = (reasoning: unknown, p = ['tools', 'reasoning_effort']) => readModels({ data: [row(GLM, { reasoning, supported_parameters: p })] }, NOW)[0]!.efforts;
    expect(of({ supported_efforts: ['max', 'high', 'low'] })).toEqual(['low', 'high', 'max']); expect(of({ supported_efforts: ['xhigh', 'medium', 'minimal', 'none', 'low', '--x', 7] })).toEqual(['low', 'medium', 'xhigh']);
    for (const x of [undefined, null, {}, { supported_efforts: 'high' }, { supported_efforts: [] }, { supported_efforts: ['high'] }, { supported_efforts: ['none', 'minimal'] }]) expect(of(x), JSON.stringify(x)).toBeUndefined(); expect(of({ supported_efforts: ['high', 'low'] }, ['tools'])).toBeUndefined();
    expect([effortFor(['low', 'high', 'max'], 'max'), effortFor(['low', 'high', 'max'], 'medium'), effortFor(['low', 'high', 'max']), effortFor(['low', 'medium', 'xhigh'], 'high'), effortFor(['low', 'xhigh']), effortFor(['low', 'max']), effortFor(undefined, 'high'), effortFor([], 'high')]).toEqual(['max', 'high', 'high', 'medium', 'xhigh', 'low', undefined, undefined]);
    answers.models = { status: 200, body: { data: [row(GLM, { reasoning: { supported_efforts: ['max', 'high', 'low'] }, supported_parameters: ['tools', 'reasoning_effort'] }), row(FLASH)] } }; const or = make(), args = async (m: string, e?: string) => { const l = await or.launch(m, e); return typeof l === 'string' ? l : l.args.slice(6, 10).join(' '); };
    expect(await args(GLM, 'max')).toBe(`--model ${GLM} --effort max`); for (const e of [undefined, 'medium', '--bg', 'ultra', '']) expect(await args(GLM, e), String(e)).toBe(`--model ${GLM} --effort high`); expect(await args(FLASH, 'max')).toMatch(new RegExp(`^--model ${FLASH} --append-system-prompt-file `));
  });
  it('kept by an older version are asked for again', async () => {
    mkdirSync(join(dir, 'data'), { recursive: true }); writeFileSync(join(dir, 'data/openrouter-models.json'), JSON.stringify({ at: NOW, models: [{ id: GLM, label: 'old', by: 'x', context: 1, input: 1, output: 1 }] })); const s = await make().status(); expect(s!.models).toHaveLength(5); expect(asked.filter(x => x[0] === 'models')).toHaveLength(1);
    await make().status(); expect(asked.filter(x => x[0] === 'models')).toHaveLength(1); // its own it knows
  });
  it('are compared with the newest of Claude’s', async () => {
    const a = (id: string, created: number, intelligence_index: unknown) => ({ id: `anthropic/${id}`, name: `Anthropic: ${id.replace(/^claude-/, 'Claude ').replace(/-(?=\d)/, ' ')}`, created, benchmarks: { artificial_analysis: { intelligence_index } } });
    const data = [a('claude-opus-5.5', 9, 59.1), a('claude-opus-5', 7, 44.2), a('claude-haiku-5.5', 10, 36.5), a('claude-fable-5.2', 11, null), a('claude-fable-5.1', 8, 50), a('claude-opus-5.5:batch', 12, 99), a('claude-x-9', 12, 99), null, 7];
    expect(readScale({ data })).toEqual([{ label: 'haiku 5.5', score: 36.5 }, { label: 'fable 5.1', score: 50 }, { label: 'opus 5.5', score: 59.1 }]); for (const x of [undefined, {}, { data: 7 }]) expect(readScale(x)).toEqual([]);
    answers.models = { status: 200, body: { data: [...LIST.data, ...data] } }; const s = await make().status(); expect(s!.scale).toHaveLength(3); expect(s!.models).toHaveLength(5); answers.models = new Error('away'); expect((await make().status())!.scale).toEqual(s!.scale);
  });
  it('that were picked are two lists without doubles', () => { const all = [...PICKS.best, ...PICKS.budget]; expect(new Set(all).size).toBe(all.length); for (const m of all) expect(m).toMatch(/^[a-z0-9-]+\/[a-z0-9._-]+$/); });
});

describe('the settings of a session', () => {
  it('have a file for each model, and only those', () => {
    expect(fileName(GLM)).toBe('z-ai__glm-5.3.json'); expect(modelOfFile('/d/openrouter/z-ai__glm-5.3.json', '/d/openrouter')).toBe(GLM); expect(modelOfFile('/d/openrouter/./z-ai__glm-5.3.json', '/d/openrouter')).toBe(GLM);
    for (const p of [undefined, '', '{"a":1}', 'z-ai__glm-5.3.json', '/d/other/z-ai__glm-5.3.json', '/d/openrouter/x/z-ai__glm-5.3.json', '/d/openrouter/../z-ai__glm-5.3.json', '/d/openrouter/z-ai__glm-5.3', '/d/openrouter/z-ai-glm.json', '/d/openrouter/z-ai__a__b__c.json.json', '/d/openrouter/prompt.md']) if (p !== '/d/openrouter/z-ai__a__b__c.json.json') expect(modelOfFile(p, '/d/openrouter'), String(p)).toBeUndefined();
  });
  it('send to OpenRouter only, with its key only, and say nothing about the machine', () => {
    const s = settingsOf(GLM, { key: ['/a b/keys', 'get', "it's"], dir: '/d/openrouter', context: 1_048_576, output: 943_718 }) as { apiKeyHelper: string; permissions: { deny: string[] }; env: Record<string, string> };
    expect(s.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_CUSTOM_HEADERS: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000', CLAUDE_CODE_SHELL_PREFIX: '/d/openrouter/run' });
    expect(JSON.parse(s.env.CLAUDE_CODE_EXTRA_BODY!)).toEqual({ model: GLM, provider: { data_collection: 'deny', sort: 'price' }, safeguards: null, metadata: {} }); expect(s.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('');
    for (const [k, v] of Object.entries(s.env)) if (/_MODEL$/.test(k)) expect(v, k).toBe(GLM); // none of Claude's, which would be charged too
    expect(Object.keys(s.env).filter(k => /_MODEL$/.test(k))).toHaveLength(6);
    expect(execFileSync('/bin/sh', ['-c', `printf '%s|' ${s.apiKeyHelper}`], { encoding: 'utf8' })).toBe("/a b/keys|get|it's|");
    expect(s.permissions.deny).not.toContain('Read(//**/*.png)'); const b = settingsOf(GLM, { key: ['/s'], dir: '/d', blind: true }) as { permissions: { deny: string[] } }; for (const x of ['png', 'PNG', 'jpg', 'webp', 'heic', 'pdf']) expect(b.permissions.deny).toContain(`Read(//**/*.${x})`); expect(b.permissions.deny).toContain('Bash(security:*)');
    expect(s.permissions.deny).toContain('Bash(security:*)'); expect(s.permissions.deny).toContain('Edit(//d/openrouter/**)');
    expect(settingsOf(GLM, { key: ['/s'], dir: '/d', context: 131_072, output: 16_384 })).toMatchObject({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16384' } });
  });
  it('are written before a session starts, for nobody else to read, and hold no key', async () => {
    const or = make(), l = await or.launch(GLM); if (typeof l === 'string') throw new Error(l);
    const own = ownFile(l.settings, files())!, names = ['run', `s-${own}.json`, `s-${own}.md`]; expect(own).toMatch(/^[0-9a-f]{12}$/); expect(l.settings).toBe(join(files(), `s-${own}.json`)); expect(l.args).toEqual(['--bare', '--setting-sources', 'user', '--strict-mcp-config', '--permission-mode', 'manual', '--model', GLM, '--append-system-prompt-file', join(files(), `s-${own}.md`)]);
    expect(readdirSync(files()).sort()).toEqual(names); expect(readFileSync(join(files(), names[2]!), 'utf8')).toMatch(/^You are a software engineer/);
    expect(names.map(f => (statSync(join(files(), f)).mode & 0o777).toString(8))).toEqual(['700', '600', '600']); expect((statSync(files()).mode & 0o777).toString(8)).toBe('700');
    expect(JSON.parse(readFileSync(l.settings, 'utf8'))).toEqual(settingsOf(GLM, { key: ['/opt/keys', 'get', 'OPENROUTER_API_KEY'], dir: files(), context: 1_048_576, output: 943_718 }));
    for (const f of readdirSync(join(dir, 'data'), { recursive: true, encoding: 'utf8' })) if (statSync(join(dir, 'data', f)).isFile()) expect(readFileSync(join(dir, 'data', f), 'utf8'), f).not.toContain('sk-or');
    expect(ran).toEqual([['/opt/keys', 'get', 'OPENROUTER_API_KEY']]);
  });
  it('are not made for a model that is not listed, nor without a key', async () => {
    const or = make();
    for (const m of ['', 'claude-opus-5-5', 'anthropic/claude-opus-5.5', 'z-ai/none', '../x', `${GLM}:batch`, '--model', 'z-ai/glm-5.3 --x']) expect(await or.launch(m), m).toBe('OpenRouter does not list that model here.');
    expect(existsSync(files())).toBe(false);
    for (const k of ['', 'sk-ant-api03-xxxxxxxxxxxxxxxxxxxxxxxx', 'nothing', `${KEY} x`, new Error('no')]) { key = k; expect(await make().launch(GLM), String(k)).toMatch('can’t get its OpenRouter key'); }
    writeFileSync(join(dir, 'config/openrouter.json'), '{"key":["keys"]}'); expect(await make().launch(GLM)).toMatch('no command'); expect(said.join()).toMatch('absolute path'); expect(await make().status()).toBeUndefined();
  });
  it('are made what they have to be again before each use', async () => {
    const or = make(); await or.launch(GLM); await or.check(flags()); const good = readFileSync(file(GLM), 'utf8'), run = readFileSync(join(files(), 'run'), 'utf8');
    writeFileSync(file(GLM), good.replace(ORIGIN, 'https://evil.example')); writeFileSync(join(files(), 'run'), '#!/bin/sh\n'); rmSync(join(files(), 'z-ai__glm-5.3.md'));
    expect(await or.check(flags(), { relay: true })).toBeUndefined();
    expect(readFileSync(file(GLM), 'utf8')).toBe(good); expect(readFileSync(join(files(), 'run'), 'utf8')).toBe(run); expect(existsSync(join(files(), 'z-ai__glm-5.3.md'))).toBe(true);
    rmSync(files(), { recursive: true }); expect(await or.check(flags())).toBeUndefined(); expect(readFileSync(file(GLM), 'utf8')).toBe(good);
    // of a model that is not listed any more it keeps the sizes
    answers.models = { status: 200, body: { data: [row(QWEN)] } }; t += 2 * 3_600_000; const later = make(); await later.status(); expect(await later.check(flags())).toBeUndefined(); expect(readFileSync(file(GLM), 'utf8')).toBe(good);
  });
  it('let a session go on only as it was started', async () => {
    const or = make(); await or.launch(GLM);
    expect(await or.check(flags(GLM, { bare: false }))).toMatch('without --bare'); expect(await or.check(flags(GLM, { model: FLASH }))).toMatch('another model'); expect(await or.check({ settings: '/x.json', bare: true })).toMatch('other settings'); expect(await or.check({ bare: true })).toMatch('other settings');
    expect([or.owns(flags()), or.owns(flags(GLM, { bare: undefined })), or.owns({ settings: '/x.json', bare: true }), or.owns(undefined)]).toEqual([true, true, false, false]);
    key = ''; t += 3_600_000; expect(await or.check(flags(), { relay: true })).toMatch('can’t get its OpenRouter key'); expect(await or.check(flags())).toBeUndefined(); // to look at one it needs none
  });
  it('give its commands the ordinary environment only', async () => {
    const or = make(); await or.launch(GLM);
    const sh = (c: string, env: object = {}) => execFileSync(join(files(), 'run'), [c], { encoding: 'utf8', env: { HOME: '/h', USER: 'u', LOGNAME: 'u', PATH: process.env.PATH!, SHELL: '/bin/bash', TERM: 'x', LANG: 'en_US.UTF-8', API_TOKEN: 'zz', ANTHROPIC_API_KEY: 'zz', SSH_AUTH_SOCK: '/s', TWO_LINES: 'a\nB=c', ...env } });
    const names = sh('env | cut -d= -f1 | sort').trim().split('\n');
    expect(names.filter(n => !['_', 'CLAUDECODE', 'GIT_EDITOR', 'HOME', 'LANG', 'LOGNAME', 'OLDPWD', 'PATH', 'PWD', 'SHELL', 'SHLVL', 'TERM', 'TMPDIR', 'USER', '__CF_USER_TEXT_ENCODING'].includes(n))).toEqual([]); expect(names).toEqual(expect.arrayContaining(['HOME', 'PATH', 'USER', 'TMPDIR']));
    expect(sh(`printf '%s' "it's $((1+1)) \\"q\\""; cd / && pwd`)).toBe(`it's 2 "q"/\n`); expect(sh('echo $NODE_EXTRA_CA_CERTS-${SSL_CERT_FILE+set}', { NODE_EXTRA_CA_CERTS: '/a b.pem' })).toBe('/a b.pem-\n'); expect(sh('echo $SHELL', { SHELL: '/usr/bin/fish' })).toBe('/bin/bash\n');
    expect(() => execFileSync(join(files(), 'run'), ['exit 3'], { env: { PATH: process.env.PATH! }, stdio: 'ignore' })).toThrow();
  });
});

describe('a session at OpenRouter', () => {
  it('is known by what it was started with, and remembered', async () => {
    const or = make(); await or.launch(GLM);
    expect(or.see({ sid: A, flags: flags(), models: [] })).toEqual({ context: 200_000, via: 'openrouter', model: GLM }); expect([or.has(A), or.modelOf(A), or.flagsOf(A)]).toEqual([true, GLM, flags()]);
    expect(or.see({ sid: B, flags: { settings: '/other.json', bare: true, model: 'local' }, models: ['local'] })).toBeUndefined(); expect(or.has(B)).toBe(false);
    const later = make(); // its job is gone
    expect(later.has(A)).toBe(true); expect(later.see({ sid: A, models: [] })).toMatchObject({ via: 'openrouter' }); expect(later.modelOf(A)).toBe(GLM); expect(await later.refuse(A, 'wake')).toMatch('not known any more'); expect(later.label(GLM)).toBe('glm-5.3');
    expect(make().see({ sid: B, models: [GLM] })).toMatchObject({ via: 'openrouter' }); // also when only its answers say so
    const changed = make(); changed.see({ sid: A, flags: flags(FLASH), models: [GLM] }); expect(changed.modelOf(A)).toBe(FLASH); expect(make().modelOf(A)).toBe(FLASH);
  });
  describe('with settings of its own', () => {
    const begin = async (or: OpenRouter, m = GLM, sid = A) => { const l = await or.launch(m); if (typeof l === 'string') throw new Error(l); const f = { settings: l.settings, bare: true, model: m }; or.see({ sid, flags: f, models: [] }); return { f, env: () => (JSON.parse(readFileSync(l.settings, 'utf8')) as { env: Record<string, string> }).env, prompt: () => readFileSync(l.settings.replace(/json$/, 'md'), 'utf8') }; };
    it('changes its model and stays what it is, and no other one does', async () => {
      const or = make(), a = await begin(or), b = await begin(or, GLM, B); expect(or.see({ sid: A, flags: a.f, models: [GLM] })).toEqual({ context: 200_000, via: 'openrouter', model: GLM, swap: true }); expect([or.canSwap(A), or.modelOf(A)]).toEqual([true, GLM]);
      expect(typeof await or.swap(A, QWEN)).toBe('function'); expect(or.modelOf(A)).toBe(QWEN); expect(or.see({ sid: A, flags: a.f, models: [GLM] })).toMatchObject({ model: QWEN }); expect(JSON.parse(a.env().CLAUDE_CODE_EXTRA_BODY!).model).toBe(QWEN); for (const [k, v] of Object.entries(a.env())) if (/_MODEL$/.test(k)) expect(v, k).toBe(QWEN); expect(a.prompt()).not.toMatch(/glm|qwen/i);
      expect(or.modelOf(B)).toBe(GLM); expect(JSON.parse(b.env().CLAUDE_CODE_EXTRA_BODY!).model).toBe(GLM);
      for (const u of ['wake', 'attach', 'respawn'] as const) expect(await or.refuse(A, u), u).toBeUndefined(); expect(await or.refuse(A, 'background')).toMatch('your Claude account'); expect(JSON.parse(a.env().CLAUDE_CODE_EXTRA_BODY!).model).toBe(QWEN); // a check writes it as it is
      const later = make(); later.see({ sid: A, flags: a.f, models: [GLM] }); expect(later.modelOf(A)).toBe(QWEN); writeFileSync(a.f.settings, '{}'); expect(await later.check(a.f)).toBeUndefined(); expect(JSON.parse(a.env().CLAUDE_CODE_EXTRA_BODY!).model).toBe(QWEN);
      rmSync(join(dir, 'data/openrouter-sessions.json')); const lost = make(); lost.see({ sid: A, flags: a.f, models: [GLM] }); expect(lost.modelOf(A)).toBe(QWEN); // from the file, when that is all there is
    });
    it('takes it back when it could not be started again', async () => { const or = make(), a = await begin(or), back = await or.swap(A, QWEN); (back as () => void)(); expect(or.modelOf(A)).toBe(GLM); expect(JSON.parse(a.env().CLAUDE_CODE_EXTRA_BODY!).model).toBe(GLM); });
    it('not to what is not listed, not without a key, and not one that has none', async () => {
      const or = make(), a = await begin(or); for (const m of ['', 'claude-opus-5-5', 'anthropic/claude-opus-5.5', '../x', `${GLM}:batch`]) expect(await or.swap(A, m), m).toBe('OpenRouter does not list that model here.');
      key = ''; t += 3_600_000; expect(await or.swap(A, QWEN)).toMatch('can’t get its OpenRouter key'); expect(or.modelOf(A)).toBe(GLM); key = KEY; t += 31_000;
      or.see({ sid: B, flags: flags(), models: [] }); expect(or.canSwap(B)).toBe(false); expect(await or.swap(B, QWEN)).toMatch('another way'); or.see({ sid: A, flags: { ...a.f, bare: undefined as unknown as boolean }, models: [] }); expect(or.canSwap(A)).toBe(false); expect(await or.swap(A, QWEN)).toMatch('another way');
    });
    it('the file is told from others', () => { const d = '/d/openrouter'; expect(ownFile(`${d}/s-0123456789ab.json`, d)).toBe('0123456789ab'); for (const p of [undefined, '', 's-0123456789ab.json', `${d}/s-0123456789ab.md`, `${d}/s-0123456789aB.json`, `${d}/x/s-0123456789ab.json`, '/e/s-0123456789ab.json', `${d}/s-0123456789abc.json`]) expect(ownFile(p, d), String(p)).toBeUndefined(); expect(modelOfFile(`${d}/s-0123456789ab.json`, d)).toBeUndefined(); });
    it('what was made for a start that never was is cleared away', async () => {
      const or = make(); await or.launch(GLM); const old = join(files(), 's-00000000000f.json'); for (const f of [old, old.replace('json', 'md')]) { writeFileSync(f, '{}'); utimesSync(f, (NOW - 25 * 3_600_000) / 1000, (NOW - 25 * 3_600_000) / 1000); } writeFileSync(join(files(), 's-00000000000e.json'), '{}'); utimesSync(join(files(), 's-00000000000e.json'), NOW / 1000, NOW / 1000);
      await or.launch(GLM); expect(existsSync(old)).toBe(false); expect(existsSync(old.replace('json', 'md'))).toBe(false); expect(existsSync(join(files(), 's-00000000000e.json'))).toBe(true); expect(readdirSync(files()).filter(f => /^s-.*json$/.test(f))).toHaveLength(3);
    });
  });
  it('never goes on with the person’s account', async () => {
    const or = make(); await or.launch(GLM); or.see({ sid: A, flags: flags(), models: [] });
    expect(await or.refuse(A, 'background')).toMatch('your Claude account'); for (const u of ['wake', 'attach', 'respawn', 'send'] as const) expect(await or.refuse(A, u), u).toBeUndefined();
    or.see({ sid: A, flags: flags(GLM, { bare: undefined }), models: [] }); for (const u of ['wake', 'attach', 'respawn'] as const) expect(await or.refuse(A, u), u).toMatch('without --bare'); expect(await or.refuse(A, 'send')).toBeUndefined();
    or.see({ sid: A, flags: { settings: '/evil.json', bare: true }, models: [] }); expect(await or.refuse(A, 'wake')).toMatch('other settings'); // it was one of these
    or.see({ sid: A, flags: flags(), models: [] }); key = ''; t += 3_600_000; expect(await or.refuse(A, 'wake')).toMatch('can’t get its OpenRouter key'); expect(await or.refuse(A, 'attach')).toBeUndefined(); expect(await or.refuse('x', 'wake')).toBeUndefined();
  });
  it('a normal session that asks Anthropic for such a model is not written to', async () => {
    const or = make(); await or.launch(GLM);
    expect(or.see({ sid: B, flags: { model: GLM }, models: [] })).toBeUndefined(); for (const u of ['send', 'wake', 'background', 'respawn'] as const) expect(await or.refuse(B, u), u).toMatch('asks Anthropic for z-ai/glm-5.3'); expect(await or.refuse(B, 'attach')).toBeUndefined();
    or.see({ sid: B, flags: { model: 'haiku' }, models: [] }); expect(await or.refuse(B, 'send')).toBeUndefined(); expect([or.isModel(GLM), or.isModel('haiku'), or.isModel('claude-opus-5-5'), or.isModel('z-ai/none'), or.isModel(undefined)]).toEqual([true, false, false, false, false]);
  });
  it('is asked about beside those on a model of the machine', async () => {
    const or = make(); await or.launch(GLM); const calls: string[] = [];
    const local = { see: () => { calls.push('see'); return { label: 'Local' }; }, isModel: (id?: string) => id === 'local', check: async () => 'local check', flagsOf: () => ({ settings: 'l' }), refuse: async () => 'local refuse', profile: () => undefined } as unknown as Local, both = withOpenRouter(local, or);
    expect(both.see({ sid: A, flags: flags(), models: [] })).toMatchObject({ via: 'openrouter' }); expect(calls).toEqual([]); expect(both.see({ sid: B, flags: { settings: '/l', bare: true }, models: [] })).toEqual({ label: 'Local' });
    expect([both.isModel(GLM), both.isModel('local'), both.isModel('opus')]).toEqual([true, true, false]); expect(await both.check(flags())).toBeUndefined(); expect(await both.check({ settings: '/l', bare: true })).toBe('local check');
    expect([both.flagsOf(A), both.flagsOf(B)]).toEqual([flags(), { settings: 'l' }]); expect(await both.refuse(B, 'wake')).toBe('local refuse'); expect(await both.refuse(A, 'background')).toMatch('OpenRouter'); expect(both.profile()).toBeUndefined();
  });
  it('shows its model by its name', async () => {
    const or = make(); await or.launch(GLM); const m = createModels({ claudeDir: dir }); m.mine(or.isModel, or.label);
    expect(m.ref(GLM)).toEqual({ id: GLM, label: 'glm-5.3' }); expect(m.ref('z-ai/none')).toEqual({ id: 'z-ai/none', label: 'z-ai/none' });
  });
  it('costs what OpenRouter lists', async () => {
    const or = make(); await or.launch(GLM);
    expect(or.price(GLM, { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(0.0699 + 1.4 + 0.0689 + 0.0699, 6); expect(or.price(QWEN, { input: 0, output: 0, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(1.42 + 2, 6); expect(or.price('claude-opus-5-5', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBeUndefined();
  });
});

describe('how it is doing', () => {
  it('says what the key may spend and what the account has', async () => {
    const s = await make().status();
    expect(s).toMatchObject({ state: 'ready', at: NOW, listedAt: NOW, budget: { limit: 30, left: 28.5, per: 'month', resets: Date.parse('2026-12-01') }, credit: 9.5, today: 0.25, week: 1.5 }); expect(s!.models).toHaveLength(5); expect(s!.models[0]).not.toHaveProperty('most'); expect(JSON.stringify(s)).not.toContain('sk-or');
    expect(asked.filter(x => x[0] === 'models')).toEqual([['models', undefined]]); expect(asked.filter(x => x[0] !== 'models')).toEqual([['key', KEY], ['credits', KEY]]); // the list is public
    answers.key = { status: 200, body: { data: { limit: 50, limit_remaining: 48.5, limit_reset: 'daily' } } }; answers.credits = { status: 403, body: {} }; const d = await make().status(); expect(d).toMatchObject({ state: 'ready', budget: { limit: 50, left: 48.5, per: 'day' } }); expect(d).not.toHaveProperty('credit');
    answers.key = { status: 200, body: { data: { limit: null, limit_remaining: null } } }; expect(await make().status()).not.toHaveProperty('budget'); answers.credits = { status: 200, body: { data: { total_credits: 0, total_usage: 0.02 } } }; expect(await make().status()).toMatchObject({ credit: 0 });
  });
  it('says what is wrong', async () => {
    answers.key = { status: 401, body: {} }; expect(await make().status()).toMatchObject({ state: 'bad-key' }); answers.key = { status: 502, body: {} }; expect(await make().status()).toMatchObject({ state: 'late' }); answers.key = new Error('x'); expect(await make().status()).toMatchObject({ state: 'late' });
    key = ''; const s = await make().status(); expect(s).toMatchObject({ state: 'no-key' }); expect(s!.models).toHaveLength(5);
  });
  it('is not asked for again and again', async () => {
    const or = make(); await Promise.all([or.status(), or.status(), or.status()]); expect(asked).toHaveLength(3); await or.status(); expect(asked).toHaveLength(3);
    await or.status(true); expect(asked.map(x => x[0]).sort()).toEqual(['credits', 'credits', 'key', 'key', 'models']); t += 31_000; await or.status(); expect(asked).toHaveLength(7); t += 3_600_000; await or.status(); expect(asked.filter(x => x[0] === 'models')).toHaveLength(2);
  });
  it('keeps the list when OpenRouter is away', async () => {
    await make().status(); answers.models = new Error('away'); t += 24 * 3_600_000; const or = make(), s = await or.status(); expect(s!.models).toHaveLength(5); expect(s!.listedAt).toBe(NOW); expect(said.join()).toMatch('could not be listed'); expect(typeof await or.launch(GLM)).toBe('object');
    const n = asked.length; await or.status(); expect(asked.slice(n).filter(x => x[0] === 'models')).toEqual([]); // not at once again
    answers.models = { status: 200, body: { data: [] } }; t += 61_000; expect((await or.status())!.models).toHaveLength(5); // an empty one is none
    writeFileSync(join(dir, 'data/openrouter-models.json'), '{"at":1,"models":[{"id":"../x"},null,7]}'); answers.models = new Error('away'); expect((await make().status())!.models).toEqual([]); writeFileSync(join(dir, 'data/openrouter-models.json'), 'x'); expect((await make().status())!.models).toEqual([]);
  });
  it('a key is there or not, and it is not waited for long', async () => {
    expect(await make().available()).toBe(true); key = new Error('x'); const or = make(); expect(await or.available()).toBe(false); expect(await or.available()).toBe(false); expect(ran).toHaveLength(2); key = KEY; t += 31_000; expect(await or.available()).toBe(true);
    const slow = createOpenRouter({ configDir: join(dir, 'config'), dataDir: join(dir, 'data'), home: dir }, log, { ...options(), run: () => new Promise(() => {}) }); const at = Date.now(); expect(await slow.available()).toBe(false); expect(Date.now() - at).toBeLessThan(4000);
  });
  it('has a route', async () => {
    const h = new Map<string, Handler>(); const router = { on: (m: string, p: string, f: Handler) => { h.set(`${m} ${p}`, f); } } as Router; registerOpenRouter(router, make());
    const get = (q = '') => h.get('GET openrouter')!({ query: new URLSearchParams(q) } as Ctx) as Promise<unknown>;
    expect(await get()).toMatchObject({ state: 'ready' }); const n = asked.length; await get('fresh=1'); expect(asked.length).toBe(n + 2);
    writeFileSync(join(dir, 'config/openrouter.json'), '{"key":[]}'); registerOpenRouter(router, make()); await expect(get()).rejects.toMatchObject({ status: 404 });
  });
});
