import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { baseModelId, createModels, labelFromId, modelsFor, parseModelId, readCatalog } from '../../server/claude/models.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'models-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const catalogDir = (): string => { const d = join(dir, 'cache', 'model-catalog'); mkdirSync(d, { recursive: true }); return d; };
const published = (models: object[], fetchedAt = 1000): string => JSON.stringify({ version: 2, fetchedAt, document: { surfaces: { chat: { model_selector_config: [{ id: 'chat', models }] }, cc: { model_selector_config: [{ id: 'cc', models }] } } } });
const account = (models: object[], fetchedAt = 1000): string => JSON.stringify({ version: 2, fetchedAt, catalog: { surface: 'cc', config: { id: 'cc', models } } });
const put = (name: string, text: string): void => writeFileSync(join(catalogDir(), name), text);
const make = (o: { now?: () => number } = {}): ReturnType<typeof createModels> => createModels({ claudeDir: dir }, { ...o, recheckMs: 0 });

describe('ids', () => {
  it('drops dates, options and what providers add', () => {
    for (const [raw, base] of [
      ['claude-opus-5-5', 'claude-opus-5-5'], ['claude-opus-5[1m]', 'claude-opus-5'], ['claude-haiku-4-5-20251001', 'claude-haiku-4-5'],
      ['us.anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5'], ['claude-sonnet-5@20270101', 'claude-sonnet-5'],
      ['anthropic/claude-opus-5-5', 'claude-opus-5-5'], ['claude-3-5-sonnet-20241022', 'claude-3-5-sonnet'], ['claude-3-5-haiku-latest', 'claude-3-5-haiku'],
    ]) expect(baseModelId(raw!)).toBe(base);
  });
  it('reads both grammars', () => {
    expect(parseModelId('claude-opus-5-5')).toEqual({ family: 'opus', version: '5.5' });
    expect(parseModelId('claude-3-5-sonnet-20241022')).toEqual({ family: 'sonnet', version: '3.5' });
    expect(parseModelId('fakemodel')).toBeUndefined();
  });
  it('labels without knowing versions', () => {
    expect(labelFromId('claude-opus-5-5')).toBe('Opus 5.5');
    expect(labelFromId('claude-newfamily-12-3')).toBe('Newfamily 12.3');
    expect(labelFromId('claude-3-opus-20240229')).toBe('Opus 3');
    expect(labelFromId('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
  });
});

describe('without a catalog', () => {
  it('an id says what to call it, whatever the family and the version', () => {
    const m = make();
    expect(['claude-sonnet-9', 'claude-haiku-7-1-20300101', 'claude-3-5-sonnet-20241022', 'claude-fakemodel-1'].map(id => m.ref(id)?.label)).toEqual(['Sonnet 9', 'Haiku 7.1', 'Sonnet 3.5', 'Fakemodel 1']);
    expect(m.ref('claude-opus-5-5')).toEqual({ id: 'claude-opus-5-5', label: 'Opus 5.5' });
  });
  it('one that says nothing keeps its recorded name', () => {
    const m = make();
    for (const id of ['fakemodel', 'claude-madeup-beta']) expect(m.ref(id)).toEqual({ id, label: id });
  });
  it('ignores what is not a model', () => {
    const m = make();
    for (const id of ['<synthetic>', '', undefined, null]) expect(m.ref(id)).toBeUndefined();
  });
});

describe('with a catalog', () => {
  it('takes names from it, and from the account’s own list what only that has', () => {
    put('published-x.json', published([{ id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-newfamily-1', name: 'New Family 1' }]));
    put('acct-cc.json', account([{ id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-madeup', name: 'Madeup' }, { id: 'claude-opus-99', name: 'Opus Ninety-Nine' }]));
    const m = make();
    expect(m.ref('claude-newfamily-1')).toEqual({ id: 'claude-newfamily-1', label: 'New Family 1' });
    expect(m.ref('claude-newfamily-2')).toEqual({ id: 'claude-newfamily-2', label: 'Newfamily 2' }); // in neither
    expect(m.ref('claude-madeup')).toEqual({ id: 'claude-madeup', label: 'Madeup' });
    expect(m.ref('claude-opus-99')).toEqual({ id: 'claude-opus-99', label: 'Opus Ninety-Nine' });
    expect(m.list().map(x => x.label)).toEqual(['Opus 5.5', 'New Family 1']);
  });
  it('is read again when it changes, and survives a half written file', () => {
    let t = 0;
    put('published-x.json', published([{ id: 'claude-opus-5-5', name: 'Opus 5.5' }]));
    const m = make({ now: () => t });
    expect(m.ref('fakemodel')?.label).toBe('fakemodel');
    t += 1000;
    put('published-y.json', published([{ id: 'fakemodel', name: 'Fakemodel 1' }]));
    expect(m.ref('fakemodel')).toEqual({ id: 'fakemodel', label: 'Fakemodel 1' });
    t += 1000;
    put('published-y.json', '{"document":');
    expect(m.ref('claude-opus-5-5')?.label).toBe('Opus 5.5');
  });
  it('the context window comes from it, from the suffix, or is 200,000', () => {
    put('published-x.json', published([{ id: 'claude-opus-5-5', name: 'Opus 5.5', runtime: { max_input_tokens: 500_000 } }, { id: 'claude-haiku-5', name: 'Haiku 5' }]));
    const m = make();
    expect(m.window('claude-opus-5-5')).toBe(500_000);
    expect(m.window('claude-opus-5-5[1m]')).toBe(1_000_000);
    expect(m.window('claude-haiku-5')).toBe(200_000);
    expect(m.window(undefined)).toBe(200_000);
  });

  it('the account’s own list says how large a model is, also when the published one is not there', () => {
    const own = { fetchedAt: 5, catalog: { config: { models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', runtime: { max_input_tokens: 1_000_000 } }, { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', runtime: { max_input_tokens: 200_000 } }] } } };
    const alone = readCatalog([{ version: 1, sources: {} }], [own]); // a published list without models
    expect([alone.windows.get('claude-opus-5-5'), alone.windows.get('claude-haiku-4-5'), alone.released.size, alone.listed.size]).toEqual([1_000_000, 200_000, 0, 2]);
    const both = readCatalog([{ fetchedAt: 9, document: { surfaces: { cc: { model_selector_config: [{ models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', runtime: { max_input_tokens: 500_000 } }] }] } } } }], [own]);
    expect([both.windows.get('claude-opus-5-5'), both.windows.get('claude-haiku-4-5')]).toEqual([500_000, 200_000]); // the published one first
  });

  it('what no list knows is as large as a session on it was seen', () => {
    const m = createModels({ claudeDir: '/nowhere' });
    m.reached('claude-fakemodel-1', 150_000); expect(m.window('claude-fakemodel-1')).toBe(200_000);
    m.reached('claude-fakemodel-1', 200_001); expect([m.window('claude-fakemodel-1'), m.window('claude-other-1')]).toEqual([1_000_000, 200_000]);
  });
});

describe('names', () => {
  it('a marketing name wins over the id, also for later refs', () => {
    const m = make();
    expect(m.ref('claude-opus-5[1m]', 'Opus 5 (1M context)')).toEqual({ id: 'claude-opus-5', label: 'Opus 5' });
    expect(m.ref('fakemodel', 'Fakemodel\u001b[31m')?.label).toBe('Fakemodel [31m');
    expect(m.ref('fakemodel')).toEqual({ id: 'fakemodel', label: 'Fakemodel [31m' });
    m.note('claude-opus-5-5', 'Opus Five and a Half');
    expect(m.ref('claude-opus-5-5')?.label).toBe('Opus Five and a Half');
  });
  it('every module of one server shares one table', () => {
    const c = { claudeDir: dir };
    expect(modelsFor(c)).toBe(modelsFor({ ...c }));
    expect(modelsFor(c)).not.toBe(modelsFor({ claudeDir: join(dir, 'other') }));
  });
});
