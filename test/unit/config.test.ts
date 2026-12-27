// What a hub is told. The rest of the configuration is in auth.test.ts.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../server/config.ts';
import type { FullConfig } from '../../server/config.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-config-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const TOKEN = 'a-long-enough-test-token-0123456789';
const load = (env: Record<string, string> = {}): FullConfig => loadConfig({ PATH: '', ...env }, { home: dir, hostname: () => '3f2a91c0b7d4' });
const HUB = { DECK_MODE: 'hub', DECK_ORIGIN: 'https://claude.example', DECK_BIND: '0.0.0.0', DECK_PORT: '8080', DECK_TOKEN: TOKEN };
const GITEA = { DECK_GITEA_URL: 'https://git.example/', DECK_GITEA_CLIENT_ID: 'id-1', DECK_GITEA_CLIENT_SECRET: 'secret-1', DECK_USERS: 'Ada, other-admin ,' };

describe('modes', () => {
  it('is a node unless it is told to be a hub', () => {
    expect([load().mode, load({ DECK_MODE: 'node' }).mode, load({ DECK_MODE: ' hub ' }).mode]).toEqual(['node', 'node', 'hub']);
    for (const v of ['Hub', 'proxy', 'nodes']) expect(() => load({ DECK_MODE: v }), v).toThrow(ConfigError);
  });

  it('a hub has an id of its own that a new container does not change, and nothing is written for it', () => {
    const c = load(HUB);
    expect(c).toMatchObject({ mode: 'hub', hostId: 'hub', hostName: 'Hub', port: 8080, bind: '0.0.0.0', origin: 'https://claude.example', token: TOKEN, peers: [] });
    expect(existsSync(join(c.dataDir, 'host-id'))).toBe(false);
    expect(c.allowedHosts).toContain('claude.example');
    expect(load({ ...HUB, DECK_HOST_ID: 'attic', DECK_HOST_NAME: 'Attic' })).toMatchObject({ hostId: 'attic', hostName: 'Attic' });
    expect(() => load({ ...HUB, DECK_HOST_ID: 'self' })).toThrow(ConfigError);
    expect(load()).toMatchObject({ hostId: '3f2a91c0b7d4' });
  });

  it('a hub with a token somebody could guess does not start', () => {
    expect(() => load({ ...HUB, DECK_TOKEN: 'short' })).toThrow(/shorter than 16/);
  });
});

describe('signing in with Gitea', () => {
  it('is read in hub mode only', () => {
    expect(load({ ...HUB, ...GITEA }).gitea).toEqual({ url: 'https://git.example', clientId: 'id-1', clientSecret: 'secret-1', users: ['ada', 'other-admin'] });
    expect(load({ ...HUB, ...GITEA, DECK_GITEA_URL: 'https://git.example/gitea//' }).gitea?.url).toBe('https://git.example/gitea');
    expect([load(HUB).gitea, load(GITEA).gitea]).toEqual([undefined, undefined]);
  });

  it('is all there, or says what is missing and shows no secret', () => {
    for (const k of Object.keys(GITEA)) expect(() => load({ ...HUB, ...GITEA, [k]: ' ' }), k).toThrow(new RegExp(`also needs ${k}$`));
    expect(() => load({ ...HUB, DECK_USERS: 'ada' })).toThrow('also needs DECK_GITEA_URL, DECK_GITEA_CLIENT_ID, DECK_GITEA_CLIENT_SECRET');
    expect(() => load({ ...HUB, ...GITEA, DECK_ORIGIN: '' })).toThrow(/needs DECK_ORIGIN/);
    const bad: Record<string, string>[] = [
      ...['git.example', 'ftp://git.example', 'http://git.example', 'https://u:p@git.example', 'https://git.example?x', 'https://git.example/#x'].map(v => ({ DECK_GITEA_URL: v })),
      ...[',', ' , ', 'ada bond', 'ada;evil', '*', 'ada,@evil'].map(v => ({ DECK_USERS: v })),
    ];
    for (const env of bad) {
      const e = (() => { try { load({ ...HUB, ...GITEA, ...env }); } catch (x) { return x as Error; } return undefined; })();
      expect([env, e instanceof ConfigError, e?.message.includes('secret-1')]).toEqual([env, true, false]);
    }
    expect(load({ ...HUB, ...GITEA, DECK_GITEA_URL: 'http://127.0.0.1:3000' }).gitea?.url).toBe('http://127.0.0.1:3000'); // for trying it out
  });
});
