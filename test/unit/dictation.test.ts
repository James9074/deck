import { deaf, deafText, micName } from '../../client/src/voice/deaf.ts';
import { beforeAll, describe, expect, it } from 'vitest';
import { byName, namesIn, namesOf, ownNames, soundOf, tidy } from '../../shared/voice.ts';

describe('what was dictated', () => {
  it('is without the sounds between the words', () => {
    for (const [a, b] of [
      ['Um, so I want the, ah, the deck to show it.', 'So I want the deck to show it.'], ['Uh run the tests', 'Run the tests'], ['I want, uh, the blue one, hmm, please.', 'I want the blue one please.'], ['Stop. Um. Now go on.', 'Stop. Now go on.'],
      ['It is done, um.', 'It is done.'], ['The, uh, the The Band', 'The The Band'], ['so um um um yes', 'so yes'], ['Erm. Yes.', 'Yes.'], ['um', ''], ['', ''],
    ] as const) expect(tidy(a), a).toBe(b);
  });
  it('and nothing else of it is changed', () => { for (const s of ['Open the ER, not the HM.', 'Uh-huh, that is an umbrella.', 'Ahem.', 'a ha', 'The error is "um" in um.ts', 'I, I mean the other one', 'go go go']) expect(tidy(s)).toBe(s === 'The error is "um" in um.ts' ? 'The error is in um.ts' : s); });
  it('is no command', () => { expect(tidy('!rm -rf')).toBe('rm -rf'); expect(tidy('/compact now')).toBe('compact now'); expect(tidy('# heading')).toBe('heading'); });
});

describe('the names', () => {
  it('are what one would not guess, the recent ones first', () => {
    const l = namesIn(['The old one was Jenkins, and it ran on Debian.', 'Push to Gitea and then to Caddy. The `ChatStream.tsx` file in `client/src/chat/marks.ts` uses vitestConfig on node22.', 'Ask about Muse Ember, not GLM-5.3. See https://x.y/Nothing and run npm ci.', 'Push to Gitea again, then Grafana.']);
    for (const n of ['Gitea', 'Caddy', 'ChatStream.tsx', 'marks.ts', 'vitestConfig', 'node22', 'Muse Ember', 'Grafana', 'Jenkins']) expect(l, n).toContain(n); for (const n of ['Push', 'The', 'See', 'Nothing', 'npm', 'Ask']) expect(l, n).not.toContain(n); expect(l.indexOf('Gitea')).toBeLessThan(l.indexOf('Jenkins')); expect(namesIn([])).toEqual([]); expect(namesIn(Array.from({ length: 90 }, (_, i) => `see FileName${i}x`))).toHaveLength(40); for (const n of ['API', 'sign_string', 'Nov', '4f2a9c1d8']) expect(namesIn([`it is ${n}, and \`${n}\` again in ${n}`]), n).toEqual([]);
    expect(namesIn([{ text: 'we use Alpha here', w: 1 }, { text: 'we use Beta here', w: 1 }, { text: 'and Gamma there', w: 1 }, { text: 'we use Alpha', w: 5 }])[0]).toBe('Alpha'); expect(namesOf([['A', 'B'], ['C', 'A'], ['D']])).toEqual(['A', 'C', 'D', 'B']); expect(namesOf([])).toEqual([]);
  });
  it('and a person’s own', () => { expect(ownNames(' Gitea, Caddy \n\n Muse  Ember\nGitea')).toEqual(['Gitea', 'Caddy', 'Muse Ember']); expect(ownNames('')).toEqual([]); expect(ownNames('x'.repeat(99))[0]).toHaveLength(60); });
});

describe('the microphone', () => {
  type Tap = { port: { postMessage(m: { pcm?: ArrayBuffer; rms?: number; end?: true }): void; onmessage?: (e: { data: unknown }) => void }; process(i: Float32Array[][]): boolean };
  let make!: (rate: number) => { tap: Tap; out: { pcm?: ArrayBuffer; rms?: number; end?: true }[] };
  beforeAll(async () => {
    const g = globalThis as Record<string, unknown>; let C!: new () => Tap;
    g.AudioWorkletProcessor = class { port = { postMessage() { /**/ } }; }; g.registerProcessor = (_n: string, c: typeof C) => { C = c; }; g.sampleRate = 48_000;
    await import('../../client/public/voice-tap.js' as string);
    make = rate => { g.sampleRate = rate; const tap = new C(), out: { pcm?: ArrayBuffer }[] = []; tap.port.postMessage = m => { out.push(m); }; return { tap, out }; };
  });
  const tone = (rate: number, hz: number, secs: number): Float32Array => Float32Array.from({ length: rate * secs }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate));
  const run = (rate: number, hz: number, secs = 1): { pcm: Int16Array; rms: number } => { const { tap, out } = make(rate), a = tone(rate, hz, secs); for (let i = 0; i + 128 <= a.length; i += 128) tap.process([[a.subarray(i, i + 128)]]); tap.port.onmessage!({ data: 'end' }); const parts = out.filter(o => o.pcm).map(o => new Int16Array(o.pcm!)), n = parts.reduce((s, p) => s + p.length, 0), pcm = new Int16Array(n); let i = 0; for (const p of parts) { pcm.set(p, i); i += p.length; } expect(out.at(-1)).toEqual({ end: true }); const mid = pcm.subarray(2000, n - 2000); return { pcm, rms: Math.sqrt(mid.reduce((s, v) => s + (v / 32767) ** 2, 0) / mid.length) }; };
  it('is 16 kHz whatever it has, and a tone stays a tone', () => { for (const rate of [16_000, 24_000, 44_100, 48_000, 96_000]) { const { pcm, rms } = run(rate, 1000); expect(Math.abs(pcm.length - 16_000), String(rate)).toBeLessThan(60); expect(rms, String(rate)).toBeCloseTo(0.5 / Math.SQRT2, 1); let ups = 0; for (let i = 2001; i < pcm.length - 2000; i++) if (pcm[i - 1]! < 0 && pcm[i]! >= 0) ups++; expect(Math.abs(ups / ((pcm.length - 4000) / 16_000) - 1000), String(rate)).toBeLessThan(12); } });
  it('nothing above 8 kHz folds back', () => { expect(run(48_000, 11_000).rms).toBeLessThan(0.01); expect(run(44_100, 13_000).rms).toBeLessThan(0.01); expect(run(48_000, 6000).rms).toBeGreaterThan(0.3); });
  it('mixes two channels, and waits without any', () => { const { tap, out } = make(48_000); expect(tap.process([])).toBe(true); expect(tap.process([[]])).toBe(true); const a = tone(48_000, 500, 1), b = a.map(v => -v); for (let i = 0; i + 128 <= a.length; i += 128) tap.process([[a.subarray(i, i + 128), b.subarray(i, i + 128)]]); expect(Math.max(...out.map(o => o.rms ?? 0))).toBeLessThan(0.001); tap.port.onmessage!({ data: 'end' }); expect(tap.process([[a.subarray(0, 128)]])).toBe(false); });
});

describe('a microphone that is not heard', () => {
  const now = 100_000, ok = { came: now, alive: now, heard: now, muted: false };
  it('says why, the plainest reason first', () => {
    expect(deaf(ok, now)).toBeUndefined();
    expect(deaf({ ...ok, heard: now - 3900 }, now)).toBeUndefined(); // somebody thinks
    expect(deaf({ ...ok, heard: now - 4100 }, now)).toBe('quiet');
    expect(deaf({ ...ok, alive: now - 2100, heard: now - 2100 }, now)).toBe('nothing');
    expect(deaf({ ...ok, came: now - 2100, alive: now - 2100, heard: now - 2100 }, now)).toBe('stopped');
    expect(deaf({ ...ok, heard: now - 1300, muted: true }, now)).toBe('muted');
    expect(deaf({ ...ok, muted: true }, now)).toBeUndefined(); // it is heard, whatever the system says
  });
  it('names the device without its numbers', () => {
    expect(micName('USB Camera Microphone (1234:abcd)')).toBe('USB Camera Microphone');
    expect(micName('Default - MacBook Pro Microphone (Built-in)')).toBe('MacBook Pro Microphone (Built-in)');
    expect(micName('')).toBe('the microphone');
    for (const d of ['muted', 'nothing', 'quiet'] as const) expect(deafText(d, 'Mic X')).toContain('Mic X');
    expect(deafText('nothing', 'Mic X')).toContain('camera');
  });
});

describe('names by their sound', () => {
  const own = ['Gitea', 'Caddy', 'Grafana', 'Postgres', 'atlas-map', 'Traefik', 'TypeScript'], as = (s: string) => byName(s, own);
  it('puts in what sounds just like one', () => {
    for (const [a, b] of [['such as graph anna, Git T, and Postgres.', 'such as Grafana, Gitea, and Postgres.'], ['Push it to Jidia, then', 'Push it to Gitea, then'], ['such as graph Anna, Jitya, and', 'such as Grafana, Gitea, and'], ['put the chart in graph anna, and check Trefik and AtlasMap on Postgres.', 'put the chart in Grafana, and check Traefik and atlas-map on Postgres.'], ['check tree fic and atlas map on postgres', 'check Traefik and atlas-map on Postgres'], ['restart kaddy.', 'restart Caddy.'], ['(type script)', '(TypeScript)']] as [string, string][]) expect(as(a)).toBe(b);
  });
  it('leaves what is not one', () => {
    for (const s of ['It is a graph anna drew.', 'the traffic is high', 'get a candy', 'it is joined to this', 'Gitea, Caddy and atlas-map', 'the graph box', '', 'a b c']) expect(as(s), s).toBe(s);
    expect(byName('graph anna,', [])).toBe('graph anna,');
    expect(soundOf('Grafana')).toBe(soundOf('graph anna'));
    expect(soundOf('traffic')).not.toBe(soundOf('Traefik'));
  });
});
