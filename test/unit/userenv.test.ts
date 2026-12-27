import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adoptUserEnv, shellEnvironment } from '../../server/userenv.ts';

let home = '';
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'deck-env-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
const said: unknown[] = [], log = { info() {}, warn: (...a: unknown[]) => { said.push(a); }, error() {} };
const base = (): NodeJS.ProcessEnv => ({ HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/bash' });

describe('the login shell', () => {
  it('tells what a profile exports, whatever else the profile does', async () => {
    writeFileSync(join(home, '.bash_profile'), 'echo hello; echo "noise=1"; export FROM_PROFILE="two\nlines"; export SECRET_X=s3; read -t 5 answer; echo bye\n');
    const v = await shellEnvironment('/bin/bash', base());
    expect(v).toMatchObject({ FROM_PROFILE: 'two\nlines', SECRET_X: 's3' });
    expect(v.noise).toBeUndefined();
  });
  it('does not wait for ever', async () => {
    writeFileSync(join(home, '.bash_profile'), 'sleep 30\n');
    await expect(shellEnvironment('/bin/bash', base(), 400)).rejects.toBeTruthy();
  });
});

describe('taking it over', () => {
  const take = async (vars: Record<string, string>, env: NodeJS.ProcessEnv = base()) => ({ added: await adoptUserEnv(env, log, { read: async () => vars }), env });
  it('adds what is missing and changes nothing that is there', async () => {
    const { added, env } = await take({ API_TOKEN: 't', HOME: '/else', EDITOR: 'vi', PATH: '/opt/x:/bin' }, { ...base(), EDITOR: 'nano' });
    expect(added).toEqual(['API_TOKEN']);
    expect(env).toMatchObject({ HOME: home, EDITOR: 'nano', API_TOKEN: 't', PATH: '/usr/bin:/bin:/opt/x' });
  });
  it('leaves out what belongs to one shell, and what would change how Claude signs in', async () => {
    const { added } = await take({ PWD: '/', SHLVL: '2', TERM: 'x', TERM_PROGRAM: 'y', TMUX: 'z', _: 'q', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 'k', CLAUDECODE: '1', NODE_OPTIONS: '--inspect', LD_PRELOAD: 'x', 'BASH_FUNC_x%%': '() { :; }', GOOD: '1' });
    expect(added).toEqual(['GOOD']);
  });
  it('goes on without it, and says no value', async () => {
    said.length = 0;
    expect(await adoptUserEnv(base(), log, { read: async () => { throw new Error('no'); } })).toEqual([]);
    expect(said).toHaveLength(1);
    expect(await adoptUserEnv({ ...base(), DECK_USERENV: 'off' }, log)).toEqual([]);
    expect(await adoptUserEnv({ ...base(), SHELL: '/usr/bin/fish' }, log)).toEqual([]);
  });
});
