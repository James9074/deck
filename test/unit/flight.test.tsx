import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentSummary, TokenSum, WorkflowSummary } from '../../shared/types.ts';
import { neighbors } from '../../client/src/chat/AgentBar.tsx';
import { isBehind, merged } from '../../client/src/lib/feeds.ts';
import { flightLine, flightOf, progressOf, quietFor, shortCommand, waitsFor } from '../../client/src/chat/flight.ts';
import { commandsOf, flip, InFlight, useFolds } from '../../client/src/chat/InFlight.tsx';
import { setOpen } from '../../client/src/chat/Tasks.tsx';
import { addAsk, askOf, moveAsk, NEW } from '../../client/src/dialogs/ask.ts';
import { draftOf, resetDrafts, writeDraft, type DraftAttachment } from '../../client/src/lib/drafts.ts';
import { PAGE, pageOf, type Row } from '../../client/src/usage/UsageView.tsx';

const ag = (id: string, o: Partial<AgentSummary> = {}): AgentSummary => ({ id, sid: 's', kind: 'subagent', label: `agent ${id}`, depth: 1, status: 'running', toolCalls: 0, line: '', made: { images: 0, files: 0 }, startedAt: 100, ...o });
const wf = (id: string, o: Partial<WorkflowSummary> = {}): WorkflowSummary => ({ id, sid: 's', name: `flow ${id}`, status: 'running', startedAt: 50, phases: [], agentIds: [], totals: { agents: 3, running: 2, done: 1, failed: 0 }, logs: [], ...o });
const cmd = (id: string) => ({ id, title: 'Ran x', cmd: 'x', since: 1 });

describe('in flight', () => {
  it('is what runs: workflows with their agents, other agents, commands', () => {
    expect(flightOf({ agents: [ag('a', { status: 'done' })], workflows: [wf('w', { status: 'done' })], commands: [] })).toBeNull();
    const f = flightOf({ agents: [ag('a', { workflowId: 'w' }), ag('b', { workflowId: 'w', status: 'queued' }), ag('c'), ag('d', { workflowId: 'gone' }), ag('e', { status: 'failed' })], workflows: [wf('w'), wf('gone', { status: 'stopped' })], commands: [cmd('k')] })!;
    expect([f.flows.map(x => [x.w.id, x.agents.map(a => a.id), x.all.map(a => a.id)]), f.agents.map(a => a.id), f.commands.map(c => c.id)]).toEqual([[['w', ['a'], ['a', 'b']]], ['c', 'd'], ['k']]);
    expect(flightLine(f)).toEqual({ active: 3, label: '3 active', tail: '', rest: ['flow w', '2 subagents', '1 command'] });
    expect(flightLine(flightOf({ agents: [], workflows: [], commands: [cmd('a'), cmd('b')] })!)).toEqual({ active: 0, label: '2 commands', tail: ' running', rest: [] });
    expect(flightOf({ agents: [], workflows: [], commands: undefined })).toBeNull(); // an older server
  });
  it('leaves what agents at work run to them, and counts it neither', () => {
    const c = (id: string, agentId?: string) => ({ ...cmd(id), ...(agentId ? { agentId } : {}) });
    const f = flightOf({ agents: [ag('a', { workflowId: 'w' }), ag('e', { workflowId: 'w', status: 'done' }), ag('b'), ag('o', { workflowId: 'gone', status: 'done' }), ag('z', { status: 'done' })], workflows: [wf('w'), wf('gone', { status: 'done' })], commands: [c('own'), c('child', 'a'), c('left', 'e'), c('sub', 'b'), c('old', 'o'), c('rest', 'z'), c('far', 'nobody')] })!;
    expect(f.commands.map(x => x.id)).toEqual(['own', 'old', 'rest', 'far']); // what one that has ended left running shows: nobody else does
    expect(flightLine(f).rest).toEqual(['flow w', '1 subagent', '4 commands']);
  });
  it('knows how far a workflow has come', () => {
    const of = (agents: AgentSummary[], totals = { agents: 4, running: 1, done: 2, failed: 1 }) => progressOf(flightOf({ agents, workflows: [wf('w', { totals })] })!.flows[0]!);
    const four = [ag('a', { workflowId: 'w', status: 'done' }), ag('b', { workflowId: 'w', status: 'done' }), ag('c', { workflowId: 'w', status: 'failed' }), ag('d', { workflowId: 'w' })];
    expect(of(four)).toEqual({ done: 2, failed: 1, running: 1, of: 4 });
    expect(of([...four, ag('x', { workflowId: 'w', status: 'stopped' })])).toEqual({ done: 2, failed: 1, running: 1, of: 4 }); // the one that was tried again
    expect(of(four.slice(3))).toEqual({ done: 2, failed: 1, running: 1, of: 4 }); // only those that moved last are here
    expect(of([], { agents: 0, running: 0, done: 0, failed: 0 })).toEqual({ done: 0, failed: 0, running: 0, of: 0 });
  });
  it('knows the phases of a workflow, who is in them, and which one it is in', () => {
    const phases = [{ title: 'Core', agentIds: ['a', 'b'] }, { title: 'Sound', agentIds: ['c', 'd', 'x'] }, { title: 'Gate', agentIds: [] }];
    const of = (agents: AgentSummary[]) => flightOf({ agents, workflows: [wf('w', { phases })] })!;
    const f = of([ag('a', { workflowId: 'w', status: 'done' }), ag('b', { workflowId: 'w' }), ag('c', { workflowId: 'w' }), ag('d', { workflowId: 'w', status: 'failed' })]);
    expect(f.flows[0]!.phases.map(p => [p.title, p.agents.length, p.done, p.running, p.failed])).toEqual([['Core', 2, 1, 1, 0], ['Sound', 2, 0, 1, 1], ['Gate', 0, 0, 0, 0]]);
    expect(f.flows[0]!.at).toEqual({ n: 2, of: 3, title: 'Sound' }); expect(flightLine(f).rest).toEqual(['flow w 2/3']);
    const tried = of([ag('a', { workflowId: 'w', status: 'stopped' }), ag('b', { workflowId: 'w', status: 'done' })]).flows[0]!.phases[0]!; expect([tried.agents.length, tried.done]).toEqual([1, 1]); // the one that was tried again
    expect(of([ag('a', { workflowId: 'w', status: 'done' })]).flows[0]!.at).toEqual({ n: 1, of: 3, title: 'Core' }); // between two steps
    expect(of([]).flows[0]!.at).toEqual({ n: 1, of: 3, title: 'Core' });
    expect(flightOf({ agents: [], workflows: [wf('w')] })!.flows[0]!.at).toBeUndefined();
  });
  it('shows subagents on one line each, and commands folded', () => {
    const html = renderToStaticMarkup(<InFlight list="h/x" f={flightOf({ agents: [ag('a', { line: 'Ran grep' })], workflows: [], commands: [cmd('own'), { ...cmd('sub'), cmd: 'until grep', agentId: 'a' }] })!} />);
    expect([...html.matchAll(/aria-expanded="(\w+)".*?ifl-tag.*?<\/svg><span>(\w+)/g)].map(m => [m[2], m[1]])).toEqual([['subagents', 'true'], ['commands', 'false']]);
    expect([html.includes('agent a'), html.includes('Ran grep'), html.includes('1 running'), html.includes('until grep'), html.includes('class="ifl-c"')]).toEqual([true, true, true, false, false]);
  });
  it('keeps commands folded until someone unfolds them, and folds them again when the list is closed', () => {
    const open = (key: string): boolean => !!useFolds.getState().flipped[commandsOf(key)], agents = 'h/a agents';
    setOpen('h/a', 'flight'); setOpen('h/b', 'flight'); expect(open('h/a')).toBe(false);
    flip(commandsOf('h/a')); flip(commandsOf('h/b')); flip(agents); expect([open('h/a'), open('h/b')]).toEqual([true, true]);
    setOpen('h/a', ''); expect([open('h/a'), open('h/b'), useFolds.getState().flipped[agents]]).toEqual([false, true, true]); // the others stay as they are
    setOpen('h/a', 'flight'); expect(open('h/a')).toBe(false);
  });
  it('says what a command is about', () => {
    for (const [c, short] of [
      ['node wasm/build.mjs release | tail -1; npx tsc -p .', 'node wasm/build.mjs release'],
      ['npx tsc -p tsconfig.test.json --noEmit | grep -i "mixer\\|release"; cp src/audio/lfo.ts x', 'npx tsc -p tsconfig.test.json --noEmit'],
      ["cd /Users/ada/dev/synth/; cat > scratch/latency-check/trace.mjs <<'EOF'\nimport x from 'y'\nEOF", 'cat > scratch/latency-check/trace.mjs'],
      ["cat > /Users/ada/dev/synth/scratch/filters/sweep.test.ts <<EOF\nx", 'cat > …/filters/sweep.test.ts'],
      ['cd /Users/ada/dev/synth; rm -f scratch/old/{a*,b*}; npm run check', 'npm run check'],
      ['cd /Users/ada/dev/synth; (tools/limit.sh npm run check:package -- core > scratch/core/check.txt 2>&1); sed x', 'tools/limit.sh npm run check:package -- core'],
      ['J=/Users/ada/.claude/projects/x/y; until grep -q done "$J" 2>/dev/null; do sleep 5; done', 'until grep -q done "$J"'],
      ['A=1 B="x y" make -j4 all', 'make -j4 all'],
      ['ok=0; while [ $ok -lt 10 ]; do b=$(python3 -I x.py); done', 'python3 -I x.py'],
      ['log=/private/tmp/x/serve.log\nfor i in 1 2; do\n  make serve PORT=$i\ndone', 'make serve PORT=$i'],
      ['for t in low high; do (OUT=a-$t.txt RATE=$t tools/limit.sh npx vitest run x); done', 'tools/limit.sh npx vitest run x'],
      ["tools/limit.sh sh -c 'A=1 npx vitest run a\n npx vitest run b' | tail", "tools/limit.sh sh -c 'A=1 npx vitest run a npx vitest run b'"],
      ['for c in a b\ndo\n  (npx vitest run $c) &\ndone; wait', 'npx vitest run $c'], ['npm start &> x.log', 'npm start'], ['make 2>&1 | tail', 'make'],
      ['T=$(pass show x); A=$(f "$(g)") ; node y.mjs', 'node y.mjs'], ['end=$((SECONDS+1200)); sleep 4', 'sleep 4'],
      ["cat > /tmp/run.sh <<'EOF'\nset -e\nnpm run stress\nEOF\nbash /tmp/run.sh > /tmp/run.log 2>&1", 'bash /tmp/run.sh'], ['cat > out/cfg.json <<EOF\n{"a":1}\nEOF\ndocker compose up', 'docker compose up'], ["python3 - <<'PY'\nx=1\nPY", 'python3 -'],
      ['sqlite3 app.db "delete from runs where ts > 100" > out.txt 2>&1', 'sqlite3 app.db "delete from runs where ts > 100"'], ['grep x <<< "a b" && make', 'grep x <<< "a b"'], ["node -e 'a > b' 2>/dev/null", "node -e 'a > b'"],
      ['[ -f "$J" ] && node x.mjs', 'node x.mjs'], ['make \\\n  -j4 all', 'make -j4 all'],
      ['# wait\n\npython3 -I /Users/ada/.claude/jobs/abcdef01/tmp/parts/join.py list', 'python3 -I …/parts/join.py list'],
      ['echo "a; b && c"', 'echo "a; b && c"'], ['sleep 60', 'sleep 60'], ['', ''],
    ] as const) expect(shortCommand(c), c).toBe(short);
    expect(shortCommand(`run ${'x'.repeat(500)}`)).toHaveLength(120);
  });
  it('is what Claude waits for when it has finished itself', () => {
    const one = flightOf({ agents: [ag('a', { workflowId: 'w' })], workflows: [wf('w')], commands: [cmd('k')] });
    expect(waitsFor('working', true, one)).toEqual({ text: 'Waiting for flow w', to: { k: 'workflow', workflowId: 'w' }, since: 50 });
    expect(waitsFor('working', true, flightOf({ agents: [ag('a')], workflows: [] }))).toEqual({ text: 'Waiting for agent a', to: { k: 'agent', agentId: 'a' }, since: 100 });
    expect(waitsFor('working', true, flightOf({ agents: [ag('a'), ag('b')], workflows: [wf('w')] }))).toEqual({ text: 'Waiting for 1 workflow and 2 agents', to: { k: 'agents' }, since: 50 });
    for (const x of [waitsFor('working', false, one), waitsFor('idle', true, one), waitsFor('needs', true, one), waitsFor('working', true, null), waitsFor('working', true, flightOf({ agents: [], workflows: [], commands: [cmd('k')] }))]) expect(x).toBeUndefined();
  });
  it('an agent is quiet after two minutes', () => { expect([quietFor({ updatedAt: 0 }, 119_000), quietFor({ updatedAt: 0 }, 300_000), quietFor({}, 9e9)]).toEqual([0, 300_000, 0]); });
});

describe('usage, in pages', () => {
  const sum = (input: number): TokenSum => ({ input, output: 1, cacheRead: 2, cacheWrite: 0, messages: 1 }), row = (sid: string, name: string, n: number): Row => ({ host: 'h', sid, name, listed: !!name, sum: sum(n) });
  const rows = [...Array.from({ length: 11 }, (_, i) => row(`s${i}`, `S${i}`, 100 + i)), ...Array.from({ length: 30 }, (_, i) => row(`g${i}`, '', i))];
  it('keeps those that are not in the list any more apart, with their sum', () => {
    const a = pageOf(rows, { gone: false, page: 0 });
    expect([a.rows.length, a.of, a.pages, a.rows[0]!.name, a.gone.n, a.gone.sum.input]).toEqual([PAGE, 11, 2, 'S10', 30, 435]);
    expect(pageOf(rows, { gone: false, page: 1 }).rows.map(r => r.name)).toEqual(['S2', 'S1', 'S0']);
    const all = pageOf(rows, { gone: true, page: 5 });
    expect([all.of, all.pages, all.rows.length, all.from, all.gone.n]).toEqual([41, 6, 1, 40, 30]);
  });
  it('stays on a page there is', () => { expect(pageOf(rows, { gone: false, page: 9 }).page).toBe(1); expect(pageOf([], { gone: false, page: 3 })).toMatchObject({ rows: [], pages: 1, page: 0, gone: { n: 0 } }); });
});

describe('what a new session is asked', () => {
  const pic = (n: number, o: Partial<DraftAttachment> = {}): DraftAttachment => ({ n, kind: 'image', name: 'a.png', status: 'ready', key: `k${n}`, path: `/up/a${n}.png`, ...o });
  const paste = (n: number, text: string): DraftAttachment => ({ n, kind: 'paste', name: 'Pasted text', status: 'ready', key: `p${n}`, text });
  it('goes with the command when it is words, and follows it when there is a picture', () => {
    expect(askOf({ text: ' Fix it\n', attachments: [] })).toEqual({ empty: false, prompt: 'Fix it' });
    const a = paste(1, 'line one\nline two'), token = `[Pasted text #1 +1 lines]`;
    expect(askOf({ text: `Look: ${token}`, attachments: [a] }).prompt).toBe('Look: line one\nline two');
    expect(askOf({ text: `Look: ${token}`, attachments: [paste(1, 'a\nb\nc\nd\ne\nf')] })).toEqual({ empty: false }); // a long one is sent as a paste, after the start
    expect(askOf({ text: 'See [Image #1]', attachments: [pic(1)] })).toEqual({ empty: false });
    expect(askOf({ text: 'See [Image #1]', attachments: [] }).prompt).toBe('See [Image #1]'); // only words
    expect(askOf({ text: 'x'.repeat(100_001), attachments: [] })).toEqual({ empty: false });
  });
  it('waits for what is missing', () => {
    expect(askOf({ text: '  ', attachments: [] }).empty).toBe(true);
    expect(askOf({ text: 'See [Image #1]', attachments: [pic(1, { status: 'uploading', path: undefined })] }).problem).toMatch(/uploading/);
    expect(askOf({ text: '!ls', attachments: [] }).problem).toMatch(/message/);
  });
  it('comes along to another server, but for pictures', () => {
    resetDrafts();
    writeDraft('a', NEW, { text: 'Fix it', attachments: [], caret: 3 });
    expect(moveAsk('a', 'b')).toBe(false); expect([draftOf('a', NEW).text, draftOf('b', NEW).text]).toEqual(['', 'Fix it']);
    writeDraft('b', NEW, { text: 'Fix [Image #1] it', attachments: [pic(1)], caret: 0 });
    expect(moveAsk('b', 'c')).toBe(true); expect([draftOf('b', NEW).text, draftOf('c', NEW).text, draftOf('c', NEW).attachments]).toEqual(['Fix [Image #1] it', 'Fix it', []]);
    writeDraft('c', NEW, { text: 'Fix it well', attachments: [], caret: 0 });
    expect(moveAsk('c', 'b')).toBe(false); expect(draftOf('b', NEW).attachments).toHaveLength(1); // what it had there is not lost
  });
  it('takes what was shared, once', () => {
    resetDrafts(); addAsk('a', ' https://x.example '); addAsk('a', 'https://x.example'); addAsk('a', 'More');
    expect(draftOf('a', NEW).text).toBe('https://x.example\n\nMore');
  });
});

describe('the neighbors of an agent', () => {
  it('are those of its run in order, or the agents beside it', () => {
    const w = wf('w', { phases: [{ title: 'A', agentIds: ['c', 'a'] }, { title: 'B', agentIds: ['b'] }] }), all = [ag('a', { workflowId: 'w', startedAt: 1 }), ag('b', { workflowId: 'w', startedAt: 2 }), ag('c', { workflowId: 'w', startedAt: 3 }), ag('d', { workflowId: 'w', startedAt: 4, status: 'queued' }), ag('x', { startedAt: 1 }), ag('y', { startedAt: 2 }), ag('z', { startedAt: 3, parentAgentId: 'x' })];
    expect([neighbors(all, w, 'c'), neighbors(all, w, 'a'), neighbors(all, w, 'b')]).toEqual([{ prev: undefined, next: 'a' }, { prev: 'c', next: 'b' }, { prev: 'a', next: undefined }]);
    expect([neighbors(all, undefined, 'x'), neighbors(all, undefined, 'y'), neighbors(all, undefined, 'z'), neighbors(all, undefined, 'gone')]).toEqual([{ prev: undefined, next: 'y' }, { prev: 'x', next: undefined }, { prev: undefined, next: undefined }, {}]);
  });
});

describe('older agents', () => {
  const m = <T extends { id: string }>(...xs: T[]): Map<string, T> => new Map(xs.map(x => [x.id, x])), feed = (agents: AgentSummary[], workflows: WorkflowSummary[], older?: { agents: number; workflows: number }) => ({ sid: 's', rev: 1, agents, workflows, ...(older ? { older } : {}) });
  it('that ran when they were asked for have ended since, and keep their place', () => {
    expect(merged(m(ag('a'), ag('b', { status: 'failed' }), ag('c')), [ag('c'), ag('d')]).map(a => [a.id, a.status])).toEqual([['a', 'done'], ['b', 'failed'], ['c', 'running'], ['d', 'running']]);
  });
  it('are asked for again when something has left the feed since', () => {
    const done = (id: string) => ag(id, { status: 'done' }), o = { agents: m(done('a'), done('b')), workflows: m(wf('w', { status: 'done' })) };
    expect(isBehind(feed([done('b')], [], { agents: 1, workflows: 1 }), o)).toBe(false); // a and w are known
    expect(isBehind(feed([done('c')], [], { agents: 3, workflows: 1 }), o)).toBe(true); // one came and went
    expect(isBehind(feed([done('b')], [], { agents: 1, workflows: 2 }), o)).toBe(true);
    expect(isBehind(feed([done('b')], [], { agents: 1, workflows: 1 }), { ...o, agents: m(ag('a'), done('b')) })).toBe(true); // it ran then, and nobody knows how it ended
    expect(isBehind(feed([done('b')], []), { agents: m(ag('a')), workflows: m() })).toBe(false); // the feed has everything
  });
});
