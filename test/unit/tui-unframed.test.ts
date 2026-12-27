// A session without a name draws no rule under its prompt. Read without that in mind, the card is the whole screen, and Claude's
// blinking status dot changes its signature several times a second, so that no option can be pressed.
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { Terminal as TerminalType } from '@xterm/headless';
import { parseScreen } from '../../server/claude/tui.ts';

const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as { Terminal: typeof TerminalType };
async function screen(rows: string[], cols = 200): Promise<ReturnType<typeof parseScreen>> {
  const t = new Terminal({ cols, rows: 50, allowProposedApi: true });
  const at = rows.findIndex(x => /^ ❯ 1\./.test(x)); // Claude keeps the cursor on the highlighted option
  await new Promise<void>(r => t.write(rows.map((x, i) => `\x1b[${i + 1};1H${x}`).join('') + `\x1b[${at + 1};2H`, r));
  const s = parseScreen(t); t.dispose(); return s;
}
const DIM = (s: string): string => `\x1b[2m${s}\x1b[22m`;
const W = 186; // narrower than the screen: another viewer sized the session
const prompt = (dot: string, o: { top?: boolean; command?: string[] } = {}) => [
  '', ' ▐▛███▛█   Claude Code v2.1.330', '▝▜██████▀  Opus 5.5 with xhigh effort · Claude Plan', ' ▝▝   ▝▝   ~/dev', '', '', '❯ Why is it not starting?', '',
  "⏺ I'll check the settings.", '', `${dot} Running 3 shell commands…`, '  ⎿  $ tool --version; grep -n "mode" ~/.rc', '', '',
  o.top === false ? '' : '─'.repeat(W), ' Bash command', ' Check the version', '╌'.repeat(W), ...(o.command ?? [` ${DIM('│')} tool --version; grep -n "mode" ~/.rc`]), '╌'.repeat(W), ' This command requires approval', '',
  ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and allow tool --version commands', '   3. No', '', ' Esc to cancel · Tab to amend',
];

describe('a prompt with no rule below it', () => {
  it('starts at the rule above it', async () => {
    const p = (await screen(prompt('⏺'))).prompt!;
    expect(p).toMatchObject({ kind: 'permission', title: 'Bash command', body: 'tool --version; grep -n "mode" ~/.rc', needsTerminal: false });
    expect(p.notes).toEqual(['Check the version', 'This command requires approval']);
    expect(p.options.map(x => x.label)).toEqual(['Yes', 'Yes, and allow tool --version commands', 'No']);
  });
  it('keeps its signature while the status dot blinks', async () => {
    const sigs = await Promise.all(['⏺', ' ', '●', '·', '✢'].map(async d => (await screen(prompt(d))).prompt!.sig));
    expect(new Set(sigs).size).toBe(1);
  });
  it('is never offered as buttons when its top is not on the screen', async () => {
    expect((await screen(prompt('⏺', { top: false }))).prompt).toMatchObject({ needsTerminal: true, title: '' });
  });
  it('shows a rule drawn inside the command as part of the command', async () => {
    const p = (await screen(prompt('⏺', { command: [` ${DIM('│')} echo hi`, ` ${DIM('│')} ${'─'.repeat(40)}`, ` ${DIM('│')} rm -rf /tmp/x`] }))).prompt!;
    expect(p.title).toBe('Bash command');
    expect(p.body).toContain('rm -rf /tmp/x');
    expect(p.body).toContain('echo hi');
  });
  it('still reads the startup trust question, which has no conversation above it', async () => {
    const p = (await screen([' Accessing workspace:', '', ' /home/person/dev/x', '', ' Quick safety check: is this a project you trust?', '', ' ❯ 1. Yes, I trust this folder', '   2. No, exit', '', ' Enter to confirm · Esc to cancel'])).prompt!;
    expect(p).toMatchObject({ kind: 'trust', needsTerminal: true });
  });
});
