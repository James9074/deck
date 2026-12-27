import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { cleanPrompt, kept, registerClean, type Ask } from '../../server/claude/clean.ts';
import { loadConfig } from '../../server/config.ts';
import { createVoice } from '../../server/voice.ts';
import type { Ctx, Handler, Log, Router } from '../../server/services.ts';

const said: string[] = [], log = { info() { /**/ }, warn: (m: string) => { said.push(m); }, error() { /**/ }, debug() { /**/ } } as unknown as Log;
const after: (() => void)[] = [];
afterEach(() => { for (const f of after.splice(0)) f(); said.length = 0; });
const listen = async (wss: WebSocketServer): Promise<number> => { if (!wss.address()) await new Promise(r => wss.once('listening', r)); after.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); }); return (wss.address() as AddressInfo).port; };
const service = async (on: (ws: WebSocket, headers: Record<string, unknown>) => void): Promise<number> => { const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }); wss.on('connection', (ws, req) => on(ws, { ...req.headers, path: req.url })); return listen(wss); };
/** A browser, joined to the voice of a server. */
const browser = async (port: number): Promise<{ ws: WebSocket; got: string[]; closed: Promise<void> }> => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }), v = createVoice({ url: `ws://127.0.0.1:${port}`, token: 'a-token-that-is-long' }, log); wss.on('connection', ws => v.attach(ws)); const p = await listen(wss);
  const ws = new WebSocket(`ws://127.0.0.1:${p}`), got: string[] = []; ws.on('message', (d, bin) => got.push(bin ? `bin ${(d as Buffer).length}` : d.toString())); const closed = new Promise<void>(r => ws.once('close', () => r())); await new Promise(r => ws.once('open', r)); return { ws, got, closed };
};

describe('the bridge', () => {
  it('passes both ways, with a token the browser never sees', async () => {
    const seen: unknown[] = []; let headers: Record<string, unknown> = {};
    const port = await service((ws, h) => { headers = h; ws.on('message', (d, bin) => { seen.push(bin ? (d as Buffer).length : JSON.parse(d.toString())); if (!bin && JSON.parse(d.toString()).t === 'stop') { ws.send('{"t":"final","text":"hi"}'); ws.close(); } }); });
    const b = await browser(port); b.ws.send('{"t":"start"}'); b.ws.send(Buffer.alloc(3200)); b.ws.send('{"t":"stop"}'); await b.closed;
    expect(seen).toEqual([{ t: 'start' }, 3200, { t: 'stop' }]); expect(b.got).toEqual(['{"t":"final","text":"hi"}']); expect(headers).toMatchObject({ authorization: 'Bearer a-token-that-is-long', path: '/ws' });
  });
  it('says when there is nobody, and when it is not known there', async () => {
    const b = await browser(1); await b.closed; expect(b.got).toEqual(['{"t":"error","message":"The speech service can’t be reached"}']); expect(said.join()).not.toContain('a-token');
    const http = createServer(); http.on('upgrade', (_q, s) => s.end('HTTP/1.1 401 Unauthorized\r\n\r\n')); await new Promise<void>(r => http.listen(0, '127.0.0.1', r)); after.push(() => http.close());
    const c = await browser((http.address() as AddressInfo).port); await c.closed; expect(c.got[0]).toContain('does not know this server');
  });
  it('ends on the one side when the other is gone', async () => {
    let up: WebSocket | undefined; const port = await service(ws => { up = ws; }); const b = await browser(port); await expect.poll(() => up).toBeDefined(); const gone = new Promise(r => up!.once('close', r)); b.ws.close(); await gone;
    const c = await browser(port); await expect.poll(() => up?.readyState === 1).toBe(true); up!.terminate(); await c.closed;
  });
});

describe('its settings', () => {
  const load = (env: Record<string, string>) => loadConfig({ DECK_TOKEN: 'x'.repeat(32), DECK_CONFIG: '/tmp/deck-none', DECK_DATA: '/tmp/deck-none', DECK_HOST_ID: 'a', ...env }, { home: '/tmp', hostname: () => 'h' }).voice;
  it('are an address and a token, both or none', () => {
    expect(load({})).toBeUndefined(); expect(load({ DECK_EARS_URL: 'wss://ears.example', DECK_EARS_TOKEN: 't'.repeat(20) })).toEqual({ url: 'wss://ears.example', token: 't'.repeat(20) }); expect(load({ DECK_EARS_URL: 'ws://127.0.0.1:9', DECK_EARS_TOKEN: 't'.repeat(20) })?.url).toBe('ws://127.0.0.1:9');
    for (const e of [{ DECK_EARS_URL: 'wss://ears.example' }, { DECK_EARS_TOKEN: 't'.repeat(20) }, { DECK_EARS_URL: 'wss://ears.example', DECK_EARS_TOKEN: 'short' }, ...['ws://ears.example', 'https://ears.example', 'wss://a:b@ears.example', 'wss://ears.example/x', 'nothing'].map(u => ({ DECK_EARS_URL: u, DECK_EARS_TOKEN: 't'.repeat(20) }))]) expect(() => load(e as Record<string, string>), JSON.stringify(e)).toThrow(/EARS/);
  });
});

describe('cleaning up', () => {
  const set = (ask: Ask) => { let h!: Handler; registerClean({ on: (_m: string, _p: string, x: Handler) => { h = x; } } as unknown as Router, { config: { home: '/', claudeDir: '/.claude', claudeBin: 'claude', dataDir: '/tmp' }, log, ask }); return (b: unknown) => h({ json: async () => b } as unknown as Ctx) as Promise<unknown>; };
  it('tells what it is about, and takes only the same text', async () => {
    const asked: string[][] = [], call = set(async (p, t) => { asked.push([p, t]); return '<dictation>\nPush to Gitea.\n</dictation>'; }); expect(await call({ text: ' um push to jidia ', names: ['Gitea', 'Gitea', 7, 'a\nb', 'x'.repeat(99)], about: 'the\ndeck' })).toEqual({ text: 'Push to Gitea.' });
    expect(asked[0]![1]).toBe('um push to jidia'); expect(asked[0]![0]).toContain(`Names: Gitea, a b, ${'x'.repeat(60)}\n`); expect(asked[0]![0]).toContain('It is about: the deck\n'); expect(cleanPrompt([], '')).not.toContain('Names:');
    await expect(set(async () => 'Sure! Here is a long explanation of what you asked me, with many words that nobody said, over and over again, and then some more of it')({ text: 'delete the branch' })).rejects.toMatchObject({ status: 502, code: 'odd' }); await expect(set(async () => '')({ text: 'delete the branch' })).rejects.toMatchObject({ code: 'odd' });
    await expect(set(async () => { throw new Error('not signed in'); })({ text: 'x' })).rejects.toMatchObject({ status: 502, message: expect.stringContaining('not signed in') }); for (const b of [null, {}, { text: '' }, { text: 5 }, { text: 'x'.repeat(12_001) }]) await expect(call(b)).rejects.toMatchObject({ status: 400 });
  });
  it('a few at a time', async () => { let go!: (s: string) => void; const wait = new Promise<string>(r => { go = r; }), call = set(() => wait); const a = call({ text: 'one' }), b = call({ text: 'two' }); await Promise.resolve(); await expect(call({ text: 'three' })).rejects.toMatchObject({ status: 409 }); go('one'); await Promise.all([a, b]); });
  it('knows its own', () => { expect(kept('one two three', 'One, two, three.')).toBe(true); expect(kept('um so i want uh the thing', 'I want the thing.')).toBe(true); expect(kept('yes', 'Yes.')).toBe(true); expect(kept('a b c d e f g h i j k l m n o p q r s t', 'a')).toBe(false); });
});
