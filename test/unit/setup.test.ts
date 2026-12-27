import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setupCommand, windowsCommand } from '../../client/src/lib/invite.ts';

const SETUP_HUB = 'https://deck.example';

const file = (n: string): string => fileURLToPath(new URL(`../../client/public/setup/${n}`, import.meta.url)), text = (n: string): string => readFileSync(file(n), 'utf8');

describe('the setup of a Windows PC', () => {
  it('is plain text that PowerShell and a pipe leave as it is', () => {
    for (const n of ['windows.ps1', 'wsl.sh']) { expect(/^[\n\x20-\x7e]*$/.test(text(n)), n).toBe(true); expect(text(n).endsWith('\n')).toBe(true); }
    expect(text('wsl.sh').startsWith('#!')).toBe(true); // what windows.ps1 looks for
  });
  it('is a script bash can read', () => { execFileSync('bash', ['-n', file('wsl.sh')]); });
  it('knows the same repository as the page', () => {
    expect(setupCommand({ code: 'AAAAABBBBB', hub: SETUP_HUB } as never)).toContain(/REPO="\$\{DECK_REPO:-([^}]+)\}"/.exec(text('wsl.sh'))![1]!);
    expect(windowsCommand('https://x.example')).toBe("$env:DECK_HUB='https://x.example'; irm https://x.example/setup/windows.ps1 | iex");
  });
  it('asks which hub, when it was not told', () => {
    let out = ''; try { execFileSync('bash', ['-c', text('wsl.sh').split('\n').filter(l => /^(set |say\(|die\(|HUB=|\[ -n "\$HUB")/.test(l)).join('\n')], { encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH } }); } catch (e) { out = String((e as { stderr: string }).stderr); }
    expect(out).toContain('Which hub?');
  });
});

/** A part of wsl.sh, with what it calls replaced, and without a terminal to ask on. */
async function run(from: string, to: string, o: { code?: string; hub?: string; stubs: Record<string, string>; files?: Record<string, string> }): Promise<{ status: number | null; out: string; calls: string }> {
  const s = text('wsl.sh'), head = s.split('\n').filter(l => /^(set |say\(|die\(|ask\()/.test(l)).join('\n'), at = s.indexOf(from), end = to ? s.indexOf(to, at) : s.length;
  expect(head.split('\n')).toHaveLength(4); expect(at).toBeGreaterThan(0); expect(end).toBeGreaterThan(at);
  const dir = mkdtempSync(join(tmpdir(), 'setup-'));
  try {
    for (const [n, body] of Object.entries(o.stubs)) writeFileSync(join(dir, n), `#!/bin/sh\nS='${dir}'\n${body}\n`, { mode: 0o755 });
    for (const [n, body] of Object.entries(o.files ?? {})) writeFileSync(join(dir, n), body);
    const script = `${head}\nHUB=${o.hub ?? SETUP_HUB}; CODE=${o.code ?? ''}; D=${dir}; REPO=repo; HOME=${dir}\n${s.slice(at, end)}`;
    const p = spawn('bash', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }); // a session of its own has no terminal
    let out = '';
    for (const x of [p.stdout, p.stderr]) x.on('data', d => { out += d; });
    const status = await new Promise<number | null>(done => p.on('close', done));
    return { status, out, calls: existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '' };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('the hub, when the setup is run again', () => {
  const node = `case "$2" in
  status) cat "$S/status" ;;
  join) echo "join $3 $4" >> "$S/calls"; if [ -f "$S/then" ]; then cp "$S/then" "$S/status"; exit 0; fi; echo 'The hub has this server already.' >&2; exit 1 ;;
  *) exec '${process.execPath}' "$@" ;;
esac`;
  const how = (status: string, url = SETUP_HUB, error?: string) => JSON.stringify({ running: true, hub: { status, url, id: 'pc', ...(error ? { error } : {}) } }, null, 1);
  const hub = (status: string, o: { code?: string; then?: string; hub?: string } = {}) => run('say "The hub"', '', { ...o, stubs: { node, sleep: '' }, files: { status, ...(o.then ? { then: o.then } : {}) } });
  const GONE = 'The hub does not know this server. Join it again.';
  it('leaves a machine that is connected alone', async () => {
    for (const h of [SETUP_HUB, SETUP_HUB.replace('https:', 'http:')]) { const r = await hub(how('online'), { hub: h }); expect([r.status, r.calls]).toEqual([0, '']); expect(r.out).toMatch(/joined before[\s\S]*Done\./); }
  });
  it('joins, with the code it was given', async () => {
    const r = await hub('{"hub":null}', { code: 'AAAAA-BBBBB', then: how('online') }); expect([r.status, r.calls]).toEqual([0, `join ${SETUP_HUB} AAAAA-BBBBB\n`]); expect(r.out).toContain('Done.');
  });
  it('joins again when the hub has forgotten it, or when it is on another one', async () => {
    for (const was of [how('refused', SETUP_HUB, GONE), how('online', 'https://other.example')]) {
      const r = await hub(was, { code: 'AAAAA-BBBBB', then: how('online') }); expect([r.status, r.calls]).toEqual([0, `join ${SETUP_HUB} AAAAA-BBBBB\n`]); expect(r.out).not.toContain('joined before');
      const none = await hub(was); expect([none.status, none.calls]).toEqual([1, '']); expect(none.out).toContain('no terminal'); expect(none.out).not.toContain('Done.');
    }
  });
  it('a code for a machine the hub still has changes nothing', async () => { const r = await hub(how('online'), { code: 'AAAAA-BBBBB' }); expect([r.status, r.calls.split('\n').length]).toEqual([0, 2]); expect(r.out).toContain('Done.'); });
  it('does not say Done while it is not connected', async () => {
    const r = await hub(how('connecting', SETUP_HUB, 'The hub is not running.')); expect([r.status, r.calls]).toEqual([1, '']); expect(r.out).toContain('The hub is not running.'); expect(r.out).not.toContain('Done.');
    const late = await hub(how('refused', SETUP_HUB, 'This server needs an update before the hub takes it.')); expect([late.status, late.calls]).toEqual([1, '']); expect(late.out).toContain('needs an update'); // a new code would not help
    const no = await hub('{"hub":null}', { code: 'AAAAA-BBBBB' }); expect(no.status).toBe(1); expect(no.out).not.toContain('Done.');
  });
});
