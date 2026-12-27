// A fake deck: the whole contract with invented data, for building and testing the UI without Claude.
//   npx tsx test/fake/server.ts --port 7640      token: fake     flags: --quiet (no live changes)  --empty  --slow
//   --front: some things were asked on the front page already; what is asked there with `fail` in it does not start
//   POST /api/h/<host>/fake { status?, needs? }   takes a host away or brings it back, makes a session wait for you
// As a hub: --hub (with --empty nobody has joined)   --no-gitea  --no-token  --gitea denied|expired|failed  --code-sec 600
//   POST /api/hub/join { code, id, name }         as a machine does it: it has joined, and connects a moment later
//   POST /api/fake/hub { join?: { id, name, late? }, node?: id, status?, problem?, down?: ms, build?: string, codes?: 0 }   the same without a code; goes or comes back; the hub itself is away; it was updated
// A server that has joined one: --joined online|connecting|refused|off
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { WebSocketServer, type WebSocket } from 'ws';
import { enough, fold, termsOf } from '../../shared/search.ts';
import type {
  AgentSummary, AgentsFeed, DirListing, FileContent, FileTouch, HostInfo, HubInvite, HubNode, Item, LivePrompt, LiveState, LocalStatus, MadeFeed, MediaRef, ModelRef, NodeInfo, NodeSettings, ServerMsg,
  SessionSummary, ShellInfo, TaskCount, TaskItem, TranscriptPage, UpdateState, WorkflowSummary, RouterModel, RouterStatus } from '../../shared/types.ts';

const arg = (n: string, d = '') => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1] ?? ''; };
const flag = (n: string) => process.argv.includes(`--${n}`);
/* --local: macbook runs a model of its own; POST /api/h/macbook/fake { local: {…} } changes how it is doing */
const LOCAL_REF: ModelRef = { id: 'local', label: 'Local' };
/* --router: macbook and desktop have a key for OpenRouter; POST /api/h/macbook/fake { router: {…} } changes how that is doing */
const ROUTER: RouterModel[] = JSON.parse(readFileSync(new URL('./openrouter.json', import.meta.url), 'utf8')), refOf = (id: string): ModelRef => ({ id, label: ROUTER.find(m => m.id === id)?.label ?? id });
let routerIs: RouterStatus = { state: 'ready', at: 0, models: ROUTER, listedAt: Date.now() - 40 * 60_000, scale: [{ label: 'Haiku 5.5', score: 36.5 }, { label: 'Sonnet 5.5', score: 54.7 }, { label: 'Opus 5.5', score: 59.1 }, { label: 'Fable 5.2', score: 64.8 }], budget: { limit: 30, left: 21.6, per: 'month', resets: Date.parse('2027-01-01T00:00:00Z') }, credit: 44.1, today: 0.92, week: 3.05 };
const LOCAL_MODELS = [{ id: 'qwen', label: 'Qwen3.8 27B' }, { id: 'glm', label: 'GLM 4.7 Flash', note: 'Less reliable' }];
let localIs: LocalStatus = { label: 'Local', state: 'ready', at: 0, models: LOCAL_MODELS, chosen: 'qwen', chosenLabel: 'Qwen3.8 27B' };
const PORT = Number(arg('port', '7640')), QUIET = flag('quiet'), EMPTY = flag('empty'), SLOW = flag('slow'), HUB = flag('hub'), SELF = HUB ? '' : 'desktop';
const NOW = () => Date.now(), M = 60_000, T0 = NOW();

const fakemodel: ModelRef = { id: 'fakemodel', label: 'fakemodel' }, opus: ModelRef = { id: 'claude-opus-5-5', label: 'Opus 5.5' }, sonnet: ModelRef = { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }, haiku: ModelRef = { id: 'claude-haiku-5-5', label: 'Haiku 5.5' };
const build = { sha: 'fa4e0000deadbeef', builtAt: T0, client: 'fake', protocol: 1, dev: true };

/* ------------------------------------------------------------------ images */
const svg: Record<string, [number, number, string]> = {
  map: [320, 240, `<rect width="320" height="240" fill="#68b15a"/>${Array.from({ length: 1200 }, (_, i) => { const x = i % 40, y = Math.floor(i / 40), v = Math.sin(x / 5.3) + Math.cos(y / 4.1) + Math.sin((x + y) / 6.7); const c = v < -0.9 ? '#20508c' : v < -0.5 ? '#3f86bd' : v < -0.3 ? '#e3c98b' : v > 1.3 ? '#7d8a78' : v > 0.6 ? '#347a4a' : '#68b15a'; return `<rect x="${x * 8}" y="${y * 8}" width="8" height="8" fill="${c}"/>`; }).join('')}<rect x="120" y="110" width="18" height="18" fill="#b3463a" stroke="#2a1d17"/><rect x="150" y="122" width="18" height="18" fill="#4b5fa8" stroke="#2a1d17"/>`],
  spectro: [960, 420, `<rect width="960" height="420" fill="#0a0e26"/>${Array.from({ length: 22 }, (_, k) => `<path d="M0 ${416 - k * 3}C300 ${400 - k * 12} 600 ${330 - k * 15} 700 ${300 - k * 14}S900 ${380 - k * 9} 960 ${390 - k * 8}" stroke="${k % 8 === 0 ? '#d6d854' : k % 2 ? '#22908c' : '#68be6e'}" stroke-width="${k % 8 === 0 ? 3 : 1.5}" fill="none"/>`).join('')}`],
  pads: [800, 520, `<rect width="800" height="520" fill="#d7dee3"/>${Array.from({ length: 12 }, (_, i) => `<rect x="${200 + (i % 4) * 100}" y="${110 + Math.floor(i / 4) * 100}" width="84" height="84" rx="18" fill="${i % 4 === 3 ? ['#e0764a', '#e6b34d', '#59a99a'][Math.floor(i / 4)] : '#f2f5f6'}" stroke="#2c3842" stroke-width="3"/>`).join('')}`],
  chart: [768, 1024, `<rect width="768" height="1024" fill="#f1f4f6"/><rect width="768" height="90" fill="#1d3140"/><rect x="28" y="120" width="712" height="500" rx="20" fill="#fff"/><path d="M28 470C100 460 130 230 206 230S310 480 384 480 480 270 556 270 660 450 740 440V600a20 20 0 0 1 -20 20H48a20 20 0 0 1 -20 -20Z" fill="#cfe3ee"/><path d="M28 470C100 460 130 230 206 230S310 480 384 480 480 270 556 270 660 450 740 440" stroke="#1f6fd1" stroke-width="8" fill="none"/><path d="M28 230H740M28 480H740" stroke="#9fb0ba" stroke-width="2" stroke-dasharray="8 8"/><circle cx="206" cy="230" r="11" fill="#1f6fd1"/><circle cx="384" cy="480" r="11" fill="#1f6fd1"/><circle cx="556" cy="270" r="11" fill="#1f6fd1"/><rect x="28" y="650" width="712" height="172" rx="20" fill="#fff"/><rect x="530" y="684" width="224" height="108" fill="none" stroke="#e0392b" stroke-width="4" stroke-dasharray="10 8"/>`],
  fold: [1300, 700, `<rect width="1300" height="700" fill="#fff"/><g stroke="#b03228" stroke-width="3"><rect x="90" y="60" width="1120" height="580" rx="26" fill="#f3ead6"/><path d="M560 560L592 250H708L740 560Z" fill="#fff"/><path d="M600 250V190H700V250ZM590 190L650 130 710 190Z" fill="#bfdad9"/><path d="M900 210h220v60h-220zM900 470h220v60h-220z" fill="#fff"/></g><g stroke="#285c5a" stroke-width="3"><circle cx="330" cy="340" r="150" fill="#bfdad9"/><path d="M330 340L460 265A150 150 0 0 1 460 415Z" fill="#f6dc8a"/><circle cx="330" cy="340" r="18" fill="#fff"/><path d="M650 60V130M650 560V640M585 320H715M574 430H726M900 240H1120M900 500H1120" fill="none" stroke-dasharray="16 10"/></g>`],
  card: [1100, 1000, `<defs><radialGradient id="g" cx="50%" cy="42%" r="75%"><stop offset="0" stop-color="#e2e0da"/><stop offset="1" stop-color="#aba9a2"/></radialGradient><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#12304e"/><stop offset="1" stop-color="#4a7f9e"/></linearGradient><filter id="b"><feGaussianBlur stdDeviation="22"/></filter></defs><rect width="1100" height="1000" fill="url(#g)"/><ellipse cx="550" cy="860" rx="470" ry="60" fill="#00000055" filter="url(#b)"/><path d="M120 300L550 220V760L120 860Z" fill="url(#s)"/><path d="M980 300L550 220V760L980 860Z" fill="url(#s)"/><path d="M980 300L550 220V760L980 860Z" fill="#0b2036" opacity="0.28"/>${Array.from({ length: 26 }, (_, i) => `<circle cx="${160 + (i * 137) % 780}" cy="${330 + (i * 71) % 260}" r="${2 + i % 3}" fill="#f4f1e4"/>`).join('')}<path d="M550 334L140 262V430Z" fill="#f6dc8a" opacity="0.5"/><path d="M120 740Q330 640 550 690Q780 640 980 740V860L550 760L120 860Z" fill="#eef3f5"/><path d="M250 610L300 740H200ZM340 640L378 730H302ZM820 600L874 745H766Z" fill="#2f6b52"/><path d="M490 725L515 362H585L610 725Z" fill="#f7f2ea"/><path d="M509 450H591L597 530H503ZM498 610H602L608 690H492Z" fill="#c4503f"/><rect x="522" y="308" width="56" height="50" fill="#f6dc8a" stroke="#2a3b47" stroke-width="5"/><path d="M508 310L550 260 592 310Z" fill="#b03a2e"/><rect x="502" y="356" width="96" height="12" fill="#2a3b47"/><path d="M534 725v-46a16 16 0 0 1 32 0v46z" fill="#2a3b47"/><path d="M700 380q18 -20 36 0q18 -20 36 0M640 450q12 -14 24 0q12 -14 24 0" fill="none" stroke="#f4f1e4" stroke-width="5" stroke-linecap="round"/>`],
  phone: [390, 844, `<rect width="390" height="844" fill="#eef2f4"/><rect width="390" height="56" fill="#1d3140"/>${Array.from({ length: 9 }, (_, i) => `<rect x="16" y="${76 + i * 84}" width="358" height="68" rx="12" fill="#fff"/><rect x="30" y="${96 + i * 84}" width="${180 + (i * 37) % 120}" height="10" rx="5" fill="#9fb0ba"/>`).join('')}`],
  page: [390, 2000, `<rect width="390" height="2000" fill="#f6f4ee"/>${Array.from({ length: 48 }, (_, i) => `<rect x="20" y="${20 + i * 41}" width="${220 + (i * 53) % 130}" height="14" rx="7" fill="#b9b2a0"/>`).join('')}`],
  sprite: [32, 32, Array.from({ length: 256 }, (_, i) => (i * 7919) % 5 ? '' : `<rect x="${(i % 16) * 2}" y="${Math.floor(i / 16) * 2}" width="2" height="2" fill="hsl(${(i * 37) % 360} 60% 50%)"/>`).join('')],
};
const cache = new Map<string, Buffer>();
async function png(id: string): Promise<Buffer> {
  const [name, hue = '0'] = id.split('.'), [w, h, body] = svg[name!] ?? svg.map!;
  if (!cache.has(id)) cache.set(id, await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${body}</svg>`)).modulate({ hue: Number(hue) }).png().toBuffer());
  return cache.get(id)!;
}
const uploads = new Map<string, { data: Buffer; mime: string; name: string }>();
function media(id: string, name: string, how: MediaRef['how'], ts: number, sid: string, agentId?: string, itemId?: string, path?: string): MediaRef {
  const [w, h] = svg[id.split('.')[0]!] ?? svg.map!;
  return { id, origin: path ? 'file' : 'block', name, path, mime: 'image/png', bytes: 14_000 + w * 20, w, h, ts, source: { sid, agentId }, itemId, how, exists: true };
}

/* ------------------------------------------------------------------- items */
let n = 0; const id = (p = 'i') => `${p}${++n}`;
const say = (ts: number, md: string, model = opus): Item => ({ k: 'say', id: id(), ts, md, model });
const user = (ts: number, text: string, m: MediaRef[] = []): Item => ({ k: 'user', id: id(), ts, text, media: m });
type ToolOpts = Partial<Extract<Item, { k: 'tool' }>>;
const tool = (ts: number, name: string, a: string, out: string, o: ToolOpts = {}): Item => ({ k: 'tool', id: o.id ?? id(), ts, tool: name, title: o.title ?? `${{ Read: 'Read', Edit: 'Edited', Write: 'Wrote', Bash: 'Ran', Grep: 'Searched for' }[name] ?? name} ${a.split('/').pop()}`, arg: a, status: 'ok', durMs: 900, inputHead: a, outputHead: out, outputLines: out.split('\n').length, truncated: false, media: [], files: name === 'Bash' ? [] : [a], ...o });

const diff = (path: string, add: number, del: number) => ({ path, display: path.replace(/^.*\/(src|app|web)\//, '$1/'), add, del, hunks: [{ oldStart: 41, newStart: 41, lines: [' void blend_row(uint8_t *out, size_t n) {', '   for (size_t i = 0; i < n; i++) {', '-    uint8_t s = 0;', '-    for (int v = 0; v < LAYERS; v++)', '-      s += layer_next(&layers[v]);', '-    out[i] = s;', '+    int32_t s = 0;', '+    for (int v = 0; v < LAYERS; v++)', '+      s += layer_next(&layers[v]);', '+    // Eight layers of fog overflow a byte. Clamp, never wrap.', '+    if (s > 255) s = 255;', '+    if (s < 0) s = 0;', '+    out[i] = (uint8_t)s;', '   }'] }] });

const COAST = '7c1e40b2-1111-4222-8333-444455556666', BERTHS = 'b37a09e4-1111-4222-8333-444455556666', BRASS = '2f8c61d0-1111-4222-8333-444455556666', AUDIT = 'c95e7b13-1111-4222-8333-444455556666', BIG = 'bb00bb00-1111-4222-8333-444455556666';
const D = '/home/ada/dev/atlas-map';
const items: Record<string, Item[]> = {}, agents: Record<string, AgentSummary[]> = {}, flows: Record<string, WorkflowSummary[]> = {};

items[COAST] = (() => {
  const t = T0 - 34 * M, pic = media('map', 'coast-z12.png', 'written', t + 29 * M, COAST, 'ag-tiles', undefined, `${D}/renders/coast-z12.png`);
  return [
    user(t, 'Redraw the coast at zoom 12. The fog first, then the harbor. Stop if the pack goes past 1 MB.\n\nMatch the road in [Image #1].', [media('map.90', 'road-ref.png', 'pasted', t, COAST)]),
    say(t + 4000, 'Zoom 12 is four pieces of work. I’ll fix the **fog** on this branch and hand the other three to agents in their own worktrees.'),
    tool(t + 9000, 'Read', `${D}/docs/DESIGN.md`, '412 lines', { durMs: 200 }), tool(t + 10_000, 'Read', `${D}/src/render/blend.c`, '96 lines', { durMs: 100 }),
    tool(t + 11_000, 'Grep', 'blend_row', 'src/main.c:88\nsrc/render/blend.c:12', { durMs: 300, files: [] }),
    tool(t + 14_000, 'Bash', 'make pack-size', '  tiles    fonts    index      sum  filename\n 812416    14208     2048   828672  coast-z12.pack\n\npack  828672 / 1048576 bytes  (79.0%)', { durMs: 18_400 }),
    say(t + 7 * M, 'The black specks in the fog are `uint8_t` overflow. Eight layers at full strength sum past 255 and wrap. I’m summing in 32 bits and clamping on the way out.\n\n```c\nif (s > 255) s = 255;\nif (s < 0) s = 0;\n```'),
    tool(t + 8 * M, 'Edit', `${D}/src/render/blend.c`, 'Updated', { diff: diff(`${D}/src/render/blend.c`, 7, 4), durMs: 120 }),
    { k: 'event', id: id(), ts: t + 13 * M, event: 'model', text: 'Sonnet 5.5 answered from here', model: sonnet },
    say(t + 13 * M, 'Opus 5.5 was overloaded for one turn. Tests for the clamp are in.', sonnet),
    { k: 'event', id: id(), ts: t + 14 * M, event: 'model', text: 'Opus 5.5 answered from here', model: opus },
    tool(t + 15 * M, 'Agent', 'Fog tests', '', { title: 'Fog tests', agentId: 'ag-tests', files: [], durMs: 190_000 }), tool(t + 15 * M + 1, 'Agent', 'Coastline tiles', '', { title: 'Coastline tiles', agentId: 'ag-tiles', files: [], status: 'running' }),
    tool(t + 15 * M + 2, 'Agent', 'Harbor sheets', '', { title: 'Harbor sheets', agentId: 'ag-harbor', files: [], status: 'running' }), tool(t + 15 * M + 3, 'Agent', 'Label fonts', '', { title: 'Label fonts', agentId: 'ag-fonts', files: [], status: 'error', error: 'only 22 of 30 label sizes fit' }),
    { k: 'todo', id: id(), ts: t + 16 * M, items: [{ text: 'Fog', state: 'done' }, { text: 'Harbor sheets', state: 'doing' }, { text: 'Label fonts', state: 'todo' }] },
    tool(t + 17 * M, 'Workflow', 'Zoom 12 coast', '', { title: 'Zoom 12 coast', workflowId: 'wf_coast', files: [], status: 'running' }),
    tool(t + 29 * M, 'Bash', 'python3 tools/render_map.py --out renders/coast-z12.png', 'wrote renders/coast-z12.png', { durMs: 4100, media: [pic] }),
    say(t + 30 * M, 'The pack is at 79 percent with the new coast in, which leaves about 215 KB for the harbor and the labels. The harbor needs roughly 40 KB. The label fonts are the ones to watch.'),
    tool(T0 - 47_000, 'Bash', 'make -j4 tiles', '', { status: 'running', durMs: undefined }),
  ];
})();
items[BERTHS] = [user(T0 - 16 * M, 'Booking a berth takes half a minute since this morning. Find out why before you change anything.'), tool(T0 - 15 * M, 'Bash', "docker logs harbor --since 5m | grep -c 'berths changed'", '5703', { durMs: 1100 }), tool(T0 - 15 * M + 1, 'Read', '/home/ada/dev/harbor/app/berths.py', '204 lines'), say(T0 - 13 * M, 'It is the page itself. `free_berths()` tells every open tab that something changed, each time it is read, so one reader wakes nine others and they all read again.\n\n| | Before | After |\n|---|---:|---:|\n| Page load | 28.6 s | 0.3 s |\n| Notices a minute | 1,140 | 0 |'), tool(T0 - 12 * M, 'Edit', '/home/ada/dev/harbor/app/berths.py', 'Updated', { diff: diff('/home/ada/dev/harbor/app/berths.py', 3, 1) }), { k: 'shell', id: id(), ts: T0 - 10 * M, cmd: 'git status -sb', stdout: '## fix/quiet-reads\n M app/berths.py\n', stderr: '', running: false, truncated: false }, say(T0 - 4 * M, 'Tests pass: 164 of 164. Ready to push.'), tool(T0 - 4 * M + 1, 'Bash', 'git push -u origin fix/quiet-reads', '', { status: 'waiting', durMs: undefined })];
items[BRASS] = [user(T0 - 25 * M, 'The brass patch turns into a kazoo above C5. Fix it and show me the spectrum.'), tool(T0 - 24 * M, 'Read', '/Users/ada/dev/synth/src/voices/brass.ts', '318 lines'), tool(T0 - 23 * M, 'Bash', 'node tools/render.js --patch brass --sweep C2..C7', 'wrote renders/brass-sweep.png', { durMs: 9100, media: [media('spectro', 'brass-sweep.png', 'written', T0 - 23 * M, BRASS, undefined, undefined, '/Users/ada/dev/synth/renders/brass-sweep.png')] }), say(T0 - 19 * M, 'Above C5 the upper harmonics fold back. The oscillator draws a perfect sawtooth, so everything past 24 kHz lands in the middle of the note and buzzes. Each octave now has a wavetable of its own, with only the harmonics that fit.')];
items[AUDIT] = [user(T0 - 10 * M, 'Add the tide chart to the tablet layout and run the audit.'), tool(T0 - 9 * M, 'Edit', '/home/ada/dev/tidepool/web/chart.css', 'Updated', { diff: diff('/home/ada/dev/tidepool/web/chart.css', 12, 3) }), tool(T0 - 8 * M, 'Bash', 'node tools/layout-audit.js http://localhost:8080/?demo=1', 'phone 390x844 ok\ntablet 768x1024 FAIL\n  .tide-stats escapes .card by 14px', { status: 'error', error: 'exit 1', durMs: 22_600, media: [media('chart', 'chart-768.png', 'written', T0 - 8 * M, AUDIT, undefined, undefined, '/home/ada/dev/tidepool/shots/chart-768.png')] }), say(T0 - 7 * M, 'One finding, on the upright tablet only: the box with the next low water sticks out of its card.', sonnet), tool(T0 - 12_000, 'Bash', 'node tools/layout-audit.js http://localhost:8080/?demo=1', '', { status: 'running', durMs: undefined })];
items[BIG] = Array.from({ length: 900 }, (_, i) => (i % 9 === 0 ? user(T0 - 90_000_000 + i * 60_000, `Question ${i / 9 + 1}: what about sheet ${i}?`) : i % 3 === 0 ? say(T0 - 90_000_000 + i * 60_000, `Answer ${i}. ${'Plain words about the sheet, and why it is so. '.repeat(1 + (i % 5))}`) : tool(T0 - 90_000_000 + i * 60_000, ['Read', 'Edit', 'Bash'][i % 3]!, `${D}/sheets/sheet${i}.ts`, 'ok'))) as Item[];

// what another session and an agent said, and pictures under Claude's own numbers (it counts through the whole session)
const letters: Record<string, string> = {};
const letter = (ts: number, from: NonNullable<Extract<Item, { k: 'event' }>['from']>, first: string, whole: string): Item => { const i = id('letter'); letters[i] = whole; return { k: 'event', id: i, ts, event: 'message', text: first, from }; };
const POPUP = '6d04fa82-1111-4222-8333-444455556666';
items[POPUP] = (() => {
  const t = T0 - 26 * M, dir = '/Users/ada/dev/holiday-cards', shot = (name: string, what: string, at: number) => media(what, name, 'written', at, POPUP, undefined, undefined, `${dir}/out/${name}`);
  return [
    user(t, 'Make a pop-up card with a lighthouse: it folds flat, and the light turns when the card opens.'),
    tool(t + M, 'Write', `${dir}/fold.py`, 'ok'), tool(t + 2 * M, 'Bash', 'python3 fold.py', 'ok', { durMs: 30_000, media: [shot('fold.png', 'fold', t + 2 * M)] }),
    say(t + 3 * M, 'The wheel for the light is where it should be, but the thin-paper check found a real flaw: the glue tab at the upper right is 4 mm short and would peel. Making it longer.'),
    tool(t + 4 * M, 'Write', `${dir}/fold2.py`, 'ok'), tool(t + 5 * M, 'Bash', 'python3 fold2.py', 'ok', { durMs: 19_000, media: [shot('fold-2.png', 'fold.40', t + 5 * M)] }),
    { k: 'event', id: id(), ts: t + 8 * M, event: 'note', text: 'Dynamic workflow "Fold the card on paper three ways and look for corners that stick out" completed' } as Item,
    say(t + 9 * M, 'It folds flat all three ways. One more thing came out of it: the string pulls the wheel past the stop when the card is opened quickly, so I moved the slot by 3 mm. Drawing it from three sides to check the printed faces.'),
    tool(t + 10 * M, 'Bash', 'blender -b card.blend -a', 'ok', { durMs: 340_000, media: [shot('front.png', 'card', t + 14 * M), shot('dusk.png', 'card.30', t + 15 * M), shot('dawn.png', 'card.330', t + 16 * M)] }),
    say(t + 17 * M, 'The light sweeps over the snow as it should. Three small fixes are left: a gull sits on the fold, the door is one shade too dark, and the string shows from behind. Then the sheet for the printer.'),
    tool(T0 - 4 * M, 'Bash', 'node sheet.mjs --paper a4 --bleed 3', '', { status: 'running', durMs: undefined }),
  ];
})();
const MIX = 'c4c4c4c4-1111-4222-8333-444455556666';
const ROUTED = '0b0e0000-1111-4222-8333-444455556666', ROUTED_WORKS = '0b0e0001-1111-4222-8333-444455556666';
const LOCAL = '10ca1000-1111-4222-8333-444455556666', LOCAL_ASKS = '10ca1001-1111-4222-8333-444455556666';
items['old-notes'] = [user(T0 - 40 * 86_400_000, 'Write down what we know about the sample bank format.'), say(T0 - 40 * 86_400_000 + M, 'A sample bank begins with a header of 24 bytes. The parser reads the magic first.')];
if (flag('router')) { // turns as Claude Code records them, so that they can be forked from
  const id = (n: number) => `f0${String(n).padStart(6, '0')}-1111-4222-8333-444455556666`, long = 'Now take the whole recording, every message of it, and tell me for each message type what its payload means, how long it is, and which of the fields change between two turns of a knob.';
  items[ROUTED] = [['user', 'What does the header of this sample bank say?'], ['say', 'It begins with a **24-byte header**: a magic of `TIDE`, a version, the size of the header and of the payload, then channels, bits and rate.'], ['turn', ''], ['user', long], ['say', 'There are four types. `0x01` is a note, `0x02` a knob, `0x10` a heartbeat, and `0x7f` the end of a song.'], ['turn', ''], ['user', 'ok'], ['say', 'All twelve checks pass.'], ['turn', '']].map(([k, t], n) => ({ id: id(n), ts: T0 - (60 - n * 5) * M, k, ...(k === 'user' ? { text: t, media: [] } : k === 'say' ? { md: t } : { durMs: 42_000 }) }) as unknown as Item);
}
items[MIX] = (() => {
  const t = T0 - 90 * M, dir = '/Users/ada/dev/holiday-cards/mix', shot = (name: string, what: string, at: number, how: MediaRef['how'] = 'written') => media(what, name, how, at, MIX, undefined, undefined, `${dir}/${name}`);
  const step = (at: number, cmd: string, ...m: MediaRef[]) => tool(at, 'Bash', cmd, 'ok', { durMs: 8000, media: m });
  return [
    user(t, 'Everything that can stand beside a picture.'),
    step(t + M, 'python3 tall.py', shot('chart-768.png', 'chart', t + M)),
    say(t + 2 * M, 'A tall one. Then a list:\n\n- the first point, which is long enough to wrap when there is a picture beside it, and then some\n- the second\n  1. inner one\n  2. inner two\n\n> A quote that goes on for a while, so that it takes two lines beside the picture and shows where its rule is.\n\n### And a heading\n\nWords after the heading.', fakemodel),
    step(t + 3 * M, 'node code.mjs', shot('spectrum.png', 'spectro', t + 3 * M)),
    say(t + 4 * M, 'Code beside a wide one:\n\n```ts\nexport const cardsOn = (sheet: Sheet, cards: readonly Card[], most = 3, bleed = 4.5): Card[] => cards.slice(0, most); // a long line that scrolls\nconst x = 1;\n```\n\nand a table:\n\n| Name | Before | After | A longer heading |\n|---|---|---|---|\n| Page load | 28.6 s | 0.3 s | and words that need room in the table |\n| Notices a minute | 1,140 | 0 | more |\n\n---\n\nAfter the rule.', fakemodel),
    step(t + 5 * M, 'sprite.py', shot('sprite.png', 'sprite', t + 5 * M)),
    say(t + 6 * M, 'A tiny one.', fakemodel),
    step(t + 7 * M, 'again.py', shot('sprite2.png', 'sprite.40', t + 7 * M)),
    step(t + 8 * M, 'and again.py', shot('pads.png', 'pads', t + 8 * M)),
    { k: 'event', id: id(), ts: t + 8.5 * M, event: 'compact', text: 'Conversation compacted' } as Item,
    say(t + 9 * M, 'After a compaction.', fakemodel),
    step(t + 10 * M, 'one.py', shot('a.png', 'map.10', t + 10 * M), shot('b.png', 'map.90', t + 10 * M)),
    user(t + 11 * M, 'A question right after a picture, with no words from Claude in between.'),
    say(t + 12 * M, 'An answer. ' + 'It has some length to it, as answers do. '.repeat(12), fakemodel),
    step(t + 13 * M, 'read.py', shot('c.png', 'map.200', t + 13 * M, 'read')),
    say(t + 14 * M, 'One that was only read.', fakemodel),
    step(t + 15 * M, 'wide.py', shot('w1.png', 'spectro', t + 15 * M), shot('w2.png', 'spectro.50', t + 15 * M), shot('w3.png', 'spectro.90', t + 15 * M)),
    say(t + 16 * M, 'Three wide ones: as many as fit.', fakemodel),
  ];
})();
/** A row of pictures at the end, of shapes that are not usual (--rows). */
const ROWS: [string, string[]][] = [['phones', ['phone', 'phone.60']], ['pages', ['page', 'page.60', 'page.120']], ['sprites', ['sprite', 'sprite.90', 'sprite.200']], ['twice', ['map', 'map.120']]];
for (const [i, [name, whats]] of ROWS.entries()) {
  const sid = `c5c5c5c5-1111-4222-8333-44445555000${i}`, t = T0 - 90 * M, at = `/Users/ada/dev/rows/${name}`;
  items[sid] = [user(t, `A row of ${name}.`), tool(t + M, 'Bash', 'node render.mjs', 'ok', { durMs: 8000, media: whats.map((w, k) => (name === 'twice' ? { ...media('map', 'one.png', 'written', t + k * M, sid, undefined, undefined, `${at}/one.png`), id: 'map' } : media(w, `${name}-${k + 1}.png`, 'written', t + k * 1000, sid, undefined, undefined, `${at}/${k}.png`))) }), say(t + 3 * M, 'That is the row.')];
}
/** Files sent to the person (--sent): pictures, videos, other files, one that is gone, one that is no video at all, and one that did not go through. */
const CLIP = readFileSync(new URL('./clip.mp4', import.meta.url));
const SENT = 'c6c6c6c6-1111-4222-8333-444455550000';
items[SENT] = (() => {
  const t = T0 - 80 * M, dir = '/home/ada/dev/holiday-cards/out', img = (name: string, what: string, at: number) => media(what, name, 'sent', at, SENT, undefined, undefined, `${dir}/${name}`);
  const send = (at: number, caption: string | undefined, pics: MediaRef[], files: [string, number][], o: ToolOpts = {}): Item => { const paths = [...pics.map(p => p.path!), ...files.map(f => `${dir}/${f[0]}`)]; return tool(at, 'SendUserFile', caption ?? '', `${paths.length} files delivered to user.`, { title: `Sent ${paths.length} files`, files: paths, media: pics, sent: { ...(caption ? { caption } : {}), files: [...pics.map(p => ({ path: p.path!, bytes: p.bytes })), ...files.map(f => ({ path: `${dir}/${f[0]}`, bytes: f[1] }))] }, ...o }); };
  return [
    user(t, 'Make the lighthouse card into something I can print and fold at home.'),
    say(t + M, 'I’ll put it on one sheet, mark the folds, and make a small test strip first.'),
    tool(t + 2 * M, 'Bash', 'python3 sheet.py', 'ok', { durMs: 41_000 }), tool(t + 3 * M, 'Read', `${dir}/how-to-fold.png`, 'ok', { media: [{ ...img('how-to-fold.png', 'fold', t + 3 * M), how: 'read' }] }),
    send(t + 4 * M, 'The lighthouse card. Print page 1, the test strip, first.', [img('how-to-fold.png', 'fold', t + 4 * M)], [['lighthouse-card.eps', 1_310_720]]),
    say(t + 5 * M, 'Page 1 is one strip with two folds. If your printer keeps the marks on both sides, print page 2.'), { k: 'turn', id: id(), ts: t + 5 * M, durMs: 300_000 },
    user(t + 10 * M, 'It folds. Now the flat ones, please.'),
    send(t + 12 * M, 'The snowy pier with a **deep blue** sky behind it, in three shapes.', [img('pier-front.png', 'card', t + 12 * M), img('pier-sheet.png', 'spectro.200', t + 12 * M), img('pier-tall.png', 'chart', t + 12 * M)], [['holiday-cards-snowy-pier-with-a-deep-blue-sky.eps', 388_410]]),
    tool(t + 13 * M, 'Bash', 'zip -r all.zip out', 'ok', { durMs: 900 }),
    send(t + 14 * M, undefined, [], [['notes.md', 2100], ['all.zip', 8_200_000], ['gone.eps', 120_000]]),
    say(t + 15 * M, 'The notes, everything in one archive, and the first version.'), { k: 'turn', id: id(), ts: t + 15 * M, durMs: 300_000 },
    user(t + 20 * M, 'All the sizes as single files, please.'),
    tool(t + 21 * M, 'SendUserFile', 'All sizes', 'File not found', { title: 'Sent 2 files', status: 'error', error: 'File not found', files: [] }),
    send(t + 22 * M, 'All sizes.', [], Array.from({ length: 11 }, (_, i) => [`card-${(i + 5) * 10}mm.eps`, 90_000 + i * 7000] as [string, number])),
    send(t + 23 * M, 'And what each of them looks like.', Array.from({ length: 8 }, (_, i) => img(`card-${(i + 5) * 10}mm.png`, i % 3 ? `map.${i * 40}` : 'phone', t + 23 * M)), []),
    { k: 'turn', id: id(), ts: t + 23 * M, durMs: 200_000 }, user(t + 30 * M, 'Can I see the light turn?'),
    send(t + 31 * M, 'Both takes, and the files the first one was made of.', [], [['take-a-with-the-slow-sweep-at-the-end.mp4', 24_118_272], ['take-b.mp4', 21_004_500], ['broken.mp4', 5200], ['gone.mov', 88_000], ['frames.zip', 9000]]),
    send(t + 32 * M, 'The light, **real time**, no sound.', [], [['light.mp4', 24_118_272]]),
    say(t + 33 * M, 'The sweep is still a little fast.'),
  ];
})();
const asked = (ts: number, sid: string, from: number, hues: number[], text: string): Item => user(ts, text, hues.map((h, i) => media(`map.${h}`, `Image ${from + i}`, 'pasted', ts, sid)));
items[BIG]!.push(
  asked(T0 - 8 * 60 * M, BIG, 12, [40, 160], 'Compare [Image #12] with [Image #13]. The first is yours, [Image #13] is the printed one. It should look like [Image #3].'),
  say(T0 - 8 * 60 * M + 20_000, 'The shore in Image #12 is two tiles off. [Image #13] has it right, so I’ll copy that.\n\n- **Image #12**: the old render\n- `Image #13` stays as code, and Image #99 is not here\n\n> Image #13 wins. See [Image #12](https://example.com/a) for why.'),
  letter(T0 - 8 * 60 * M + 40_000, { name: 'tablet-tide-chart', pid: 4242 }, 'The soundings are in, and the fourth column is the odd one.', '## Soundings\n\nThe soundings are in, and the fourth column is the odd one.\n\n| Column | Meters |\n|---|---|\n| 2 | -18 |\n| 4 | -6 |\n\n1. Move the bank 4 m to the east\n2. Keep `shore.ts` as it is\n\n```ts\nconst shift = -4;\n```\n\n<script>alert(1)</script> is only text.'),
  letter(T0 - 8 * 60 * M + 50_000, { name: 'slow-berth-pages', pid: 4242 }, 'It was not your tiles: every read sends a notice, so each reader wakes all the others, and what you saw is the third round of it.', '<cross-session-message from="uds:/tmp/x.sock" from-name="slow-berth-pages" from-mode="auto">\nIt was not your tiles: every read sends a notice, so each reader wakes all the others, and what you saw is the third round of it.\n\nNothing to do on your side.\n</cross-session-message>'),
  letter(T0 - 8 * 60 * M + 60_000, { name: 'a-session-that-is-gone', pid: 999 }, 'Done here.', 'Done here.'),
);
items[COAST]!.splice(-1, 0, letter(T0 - 3 * M, { name: '', agentId: 'ag-tiles' }, 'Two seams are left on the harbor.', 'Two seams are left on the harbor. Both are at the **west** edge.'));

const ag = (sid: string, aid: string, label: string, status: AgentSummary['status'], line: string, o: Partial<AgentSummary> = {}): AgentSummary => ({ id: aid, sid, kind: 'subagent', label, type: 'general-purpose', depth: 1, status, model: opus, startedAt: T0 - 19 * M, endedAt: status === 'running' ? undefined : T0 - 12 * M, updatedAt: T0 - 60_000, toolCalls: 18, tokens: 48_000, line, made: { images: 0, files: 1 }, ...o });
agents[COAST] = [
  ag(COAST, 'ag-tests', 'Fog tests', 'done', '31 assertions pass'), ag(COAST, 'ag-tiles', 'Coastline tiles', 'running', 'Write renders/coast-z12.png', { made: { images: 3, files: 4 }, latestMedia: media('map', 'coast-z12.png', 'written', T0 - 5 * M, COAST, 'ag-tiles', undefined, `${D}/renders/coast-z12.png`) }),
  ag(COAST, 'ag-harbor', 'Harbor sheets', 'running', 'Sheet 3 of 5'), ag(COAST, 'ag-fonts', 'Label fonts', 'failed', 'Out of room', { error: 'only 22 of 30 label sizes fit' }), ag(COAST, 'ag-nest', 'Palette check', 'running', 'Comparing swatches', { parentAgentId: 'ag-tiles', depth: 2, model: haiku }),
  ...Array.from({ length: 24 }, (_, i) => ag(COAST, `wa-${i}`, ['dunes', 'cliffs', 'reef', 'cave', 'harbor', 'mill', 'road', 'marsh'][i % 8]! + `-${i}`, i === 5 ? 'failed' : i < 12 ? 'done' : i < 18 ? 'running' : 'queued', i === 5 ? 'ValueError: sheet full' : i < 12 ? 'Rendered 320 × 240' : i < 18 ? 'Drawing tiles' : 'Waiting', { kind: 'workflow', workflowId: 'wf_coast', phase: i < 16 ? 'Draw' : 'Check', startedAt: i < 18 ? T0 - (20 - i) * M : undefined, made: { images: i < 14 ? (i % 4) + 1 : 0, files: 1 }, latestMedia: i < 14 ? media(`map.${i * 25}`, `tile-${i}.png`, 'written', T0 - (14 - i) * M, COAST, `wa-${i}`) : undefined, error: i === 5 ? 'ValueError: sheet full at 76 KB' : undefined })),
];
flows[COAST] = [{ id: 'wf_coast', sid: COAST, itemId: items[COAST]!.find(x => x.k === 'tool' && x.workflowId)?.id, name: 'Zoom 12 coast', summary: 'Draw and check every tile at zoom 12', status: 'running', startedAt: T0 - 17 * M, phases: [{ title: 'Draw', detail: 'one agent per area', agentIds: Array.from({ length: 16 }, (_, i) => `wa-${i}`) }, { title: 'Check', detail: 'look at seams and palette', agentIds: Array.from({ length: 8 }, (_, i) => `wa-${i + 16}`) }, { title: 'Pack', agentIds: [] }], agentIds: Array.from({ length: 24 }, (_, i) => `wa-${i}`), totals: { agents: 24, running: 6, done: 11, failed: 1, tokens: 1_100_000, toolCalls: 412 }, logs: ['16 areas to draw', 'cave: retrying with a smaller palette'] }];
const WAITS = '83be25f7-2222-4222-8333-444455556666'; // Claude has finished, the workflow it started has not
items[WAITS] = [user(T0 - 10 * M, 'Which parts are done, and what is left?'), say(T0 - 9 * M, 'The oscillators and the noise source are done. The filter is on its second try, and the envelopes and the chorus are being built. When all three pass, I start on the panel.'), { k: 'turn', id: 'turn-waits', ts: T0 - 9 * M + 2000, durMs: 62_000 } as Item];
agents[WAITS] = ['ladder filter, try 2', 'envelope curves', 'stereo chorus'].map((label, i) => ag(WAITS, `wt-${i}`, label, 'running', ['Reading the test report', 'Ran npx vitest run envelope', 'Waiting for a build'][i]!, { kind: 'workflow', workflowId: 'wf_synth', phase: i ? 'Voices' : 'Sources', startedAt: T0 - 33 * M, updatedAt: T0 - (i === 2 ? 4 : 0) * M, tokens: [318_000, 455_000, 81_000][i] }));
agents[WAITS].push(...['oscillators', 'noise source', 'ladder filter'].map((label, i) => ag(WAITS, `wd-${i}`, label, i === 2 ? 'failed' : 'done', i === 2 ? 'It howls at full resonance' : 'Built and checked', { kind: 'workflow', workflowId: 'wf_synth', phase: 'Sources', startedAt: T0 - 70 * M, updatedAt: T0 - 40 * M, ...(i === 2 ? { error: '2 of 9 checks failed' } : {}) })), ag(WAITS, 'sub-trace', 'Follow a note from key to speaker', 'running', 'Read src/midi/router.ts', { startedAt: T0 - 7 * M, updatedAt: T0, tokens: 107_000 }));
flows[WAITS] = [{ id: 'wf_synth', sid: WAITS, name: 'synth-parts', summary: 'Build the parts that are left', status: 'running', startedAt: T0 - 33 * M, phases: [{ title: 'Sources', agentIds: ['wd-0', 'wd-1', 'wd-2', 'wt-0'] }, { title: 'Voices', agentIds: ['wt-1', 'wt-2'] }, { title: 'Mix and listen', agentIds: [] }], agentIds: ['wd-0', 'wd-1', 'wd-2', 'wt-0', 'wt-1', 'wt-2'], totals: { agents: 6, running: 3, done: 2, failed: 1, tokens: 1_100_000, toolCalls: 90 }, logs: [] }];
if (process.argv.includes('--flows')) for (const [i, name] of ['preset-names', 'knob-drawings', 'manual-in-dutch', 'four-demo-songs', 'latency'].entries()) { // more of them than the list has room for
  const w = `wf_more${i}`, ids = [0, 1, 2, 3].map(j => `wm-${i}-${j}`);
  agents[WAITS].push(...ids.map((id, j) => ag(WAITS, id, `${name} ${j + 1}`, j < 2 ? 'done' : 'running', 'Reading the plan', { kind: 'workflow', workflowId: w, phase: 'Build', startedAt: T0 - (30 - i) * M, updatedAt: T0, tokens: 90_000 })));
  flows[WAITS].push({ id: w, sid: WAITS, name, summary: name, status: 'running', startedAt: T0 - (30 - i) * M, phases: [{ title: 'Build', agentIds: ids }, { title: 'Check', agentIds: [] }], agentIds: ids, totals: { agents: 4, running: 2, done: 2, failed: 0, tokens: 360_000, toolCalls: 20 }, logs: [] });
}
for (const a of agents[COAST]!) {
  const key = `${COAST}/${a.id}`, t = a.startedAt ?? T0;
  items[key] = [user(t, `Your task: ${a.label}. Work in your own worktree. Report what you made and anything that failed.`), say(t + 5000, 'I’ll read the palette first.'), ...Array.from({ length: 9 }, (_, i) => tool(t + 10_000 + i * 20_000, ['Read', 'Bash', 'Edit', 'Bash'][i % 4]!, `${D}/tiles/${a.label}-${i}.py`, `step ${i}\nok`, { durMs: 800 + i * 700, media: i === 3 || i === 7 ? [media(`map.${(i * 40) % 360}`, `${a.label}-${i}.png`, i === 3 ? 'read' : 'written', t + 10_000 + i * 20_000, COAST, a.id)] : [], diff: i % 4 === 2 ? diff(`${D}/tiles/${a.label}.py`, 4, 2) : undefined })), ...(a.status === 'failed' ? [tool(t + 240_000, 'Bash', 'python3 tools/pack.py --sheet 5', 'Traceback (most recent call last):\n  File "tools/pack.py", line 88\nValueError: sheet full at 76 KB', { status: 'error', error: a.error, durMs: 9000 }), say(t + 250_000, 'I couldn’t finish: the sheet is full at 76 KB and eight of them don’t fit.')] : a.status === 'done' ? [say(t + 260_000, `Done. ${a.line}. Files are in \`tiles/${a.label}\`.`)] : [tool(T0 - 8000, 'Bash', 'python3 render.py', '', { status: 'running', durMs: undefined })])];
}
const prompt: LivePrompt = { sig: 'p1', kind: 'permission', title: 'Bash command', body: 'git push -u origin fix/quiet-reads', notes: ['Pushes 1 commit to a new branch.'], options: [{ digit: '1', label: 'Yes', current: true }, { digit: '2', label: 'Yes, and don’t ask again for git push', current: false }, { digit: '3', label: 'Yes, and switch to auto mode', current: false }, { digit: '4', label: 'No', current: false, isNo: true }], needsTerminal: false };
const question: LivePrompt = { sig: 'q1', kind: 'question', title: 'Filter', body: 'Which filter should new patches start with?', notes: [], options: [{ digit: '1', label: 'Ladder', current: true }, { digit: '2', label: 'State variable', current: false }, { digit: '3', label: 'None', current: false }], needsTerminal: false };
const prompts: Record<string, LivePrompt | undefined> = { ...(flag('local') ? { [LOCAL_ASKS]: { ...prompt, sig: 'pl', body: 'ls -la ~/local-llm/work', notes: ['Lists the folder.'], options: [{ digit: '1', label: 'Yes', current: true }, { digit: '2', label: 'Yes, and don’t ask again for ls', current: false }, { digit: '3', label: 'Yes, and switch to auto mode · auto mode handles these prompts for you', current: false }, { digit: '4', label: 'No', current: false }] } } : {}), [BERTHS]: prompt, [BRASS]: question };

const S = (o: Partial<SessionSummary> & { sid: string; host: string; name: string }): SessionSummary => ({ shortId: o.sid.slice(0, 8), kind: 'background', cwd: (o.cwdDisplay ?? `~/dev/${o.name}`).replace('~', o.host === 'macbook' ? '/Users/ada' : '/home/ada'), cwdDisplay: `~/dev/${o.name}`, branch: 'main', state: 'idle', line: 'Waiting for you', model: opus, models: [opus], effort: 'high', permissionMode: 'auto', startedAt: T0 - 6 * 60 * M, updatedAt: T0 - 60 * M, contextPct: 45, contextTokens: 90_000, agents: { running: 0, failed: 0, total: 0 }, workflows: { running: 0, total: 0 }, made: { images: 0, files: 0 }, queued: 0, attachable: true, pid: 4242, version: '2.1.330', ...o });
const ANSWER = 'Yes. Low water is at **3:42 PM**, 0.3 m above the chart, and the sandbar stays dry until about 5:10.';
const ASKED: [string, string, SessionSummary['state'], string, number, string, string][] = [ // what, what it came to, how it stands, the line, minutes ago, sid, what it ran
  ['Is it low tide at the pier this afternoon?', ANSWER, 'done', 'Low water is at 3:42 PM', 12, 'a5c00001-1', 'node ~/dev/tidepool/cli.js pier --today'],
  ['Print the storm chart as a poster', 'Which size? A3, or A2 in two halves?', 'needs', 'A3, or A2 in two halves?', 4, 'a5c00002-1', 'lpstat -p -d'],
  ['What is filling the disk on Desktop?', '', 'working', 'Running du on /home', 1, 'a5c00003-1', 'du -xh --max-depth=2 /home | sort -h | tail'],
  ['When does the last ferry go on New Year’s Day?', 'At 17:40, two hours earlier than usual.', 'done', 'At 17:40, two hours earlier than usual', 190, 'a5c00004-1', 'grep -A4 "Jan 1" ~/dev/harbor/data/ferries.txt'],
  ['Sort the gull recordings by how loud they are', 'All twenty are sorted. Two were only wind, so they are in `gulls/wind`.', 'done', 'All twenty are sorted', 26 * 60, 'a5c00005-1', 'python3 loudness.py gulls/*.wav'],
  ['How many tiles would Iceland take at zoom 12?', 'About 11,200, or 160 MB as webp.', 'done', 'About 11,200, or 160 MB as webp', 5 * 24 * 60, 'a5c00006-1', 'python3 -c "import math"'],
];
if (flag('front')) for (const [text, said, state, , ago, sid, cmd] of ASKED) {
  items[sid] = [user(T0 - ago * M, text), ...(said ? [tool(T0 - ago * M + 4000, 'Bash', cmd, 'ok', { durMs: 900 }), say(T0 - ago * M + 9000, said)] : [tool(T0 - ago * M + 4000, 'Bash', cmd, 'running')])];
  if (sid === 'a5c00001-1') items[sid]!.push(user(T0 - (ago - 1) * M, 'Enough time to walk to the lighthouse and back?'), say(T0 - (ago - 1) * M + 5000, 'Just about. It is 2 km each way, so turn around by 4:20:\n\n| Where | Arrive | Dry until |\n|---|---|---|\n| Sandbar | 3:50 PM | 5:10 PM |\n| Lighthouse | 4:15 PM | 4:55 PM |\n\nThe last stretch is never quite dry. Bring boots.'));
  if (state === 'needs') prompts[sid] = { ...question, sig: `f${sid}`, title: 'Size', body: 'A3, or A2 in two halves?', options: [{ digit: '1', label: 'A3', current: true }, { digit: '2', label: 'A2 in two halves', current: false }] };
}
let sessions: SessionSummary[] = EMPTY ? [] : [
  ...(flag('front') ? ASKED.map(([text, , state, line, ago, sid]) => S({ sid, host: 'desktop', name: text.split(/\s+/).slice(0, 4).join('-').toLowerCase().replace(/[^\w-]/g, ''), cwd: '/home/ada/dev', cwdDisplay: '~/dev', branch: undefined, state, line, startedAt: T0 - ago * M, updatedAt: T0 - (ago - 1) * M, saidAt: T0 - (ago - 1) * M, quick: { text, at: T0 - ago * M }, ...(sid === 'a5c00005-1' ? { quick: { text, at: T0 - ago * M, kept: true as const }, name: 'gull-recordings' } : {}), ...(state === 'needs' ? { needs: { kind: 'question' as const, summary: line } } : {}) })) : []),
  S({ sid: COAST, host: 'desktop', name: 'redraw-the-coast', version: '2.1.327', cwd: D, cwdDisplay: '~/dev/atlas-map', branch: 'zoom-12', state: 'working', line: 'Drawing tiles, 2 agents running', models: [opus, sonnet], effort: 'xhigh', updatedAt: T0 - 2000, contextPct: 41, contextTokens: 82_400, agents: { running: 8, failed: 2, total: 29 }, workflows: { running: 1, total: 1 }, made: { images: 23, files: 7 }, tasks: { done: 4, total: 9, now: 'Drawing the harbor, sheet 3 of 5', doing: true, rev: '1' } }),
  S({ sid: BERTHS, host: 'desktop', name: 'slow-berth-pages', cwdDisplay: '~/dev/harbor', branch: 'fix/quiet-reads', state: 'needs', line: 'Wants to run git push', needs: { kind: 'permission', summary: 'approve Bash: git push -u origin fix/quiet-reads' }, updatedAt: T0 - 4 * M, contextPct: 74, contextTokens: 148_900 }),
  S({ sid: AUDIT, host: 'desktop', name: 'tablet-tide-chart', cwdDisplay: '~/dev/tidepool', state: 'working', line: 'Running the layout audit', model: sonnet, models: [sonnet], updatedAt: T0 - 9000, contextPct: 86, contextTokens: 172_300, tasks: { done: 2, total: 5, now: 'Running the layout audit on a phone and a tablet', doing: true, rev: '1' } }),
  S({ sid: BIG, host: 'desktop', name: 'match-the-1911-chart-down-to-the-last-sandbar', cwdDisplay: '~/dev/atlas-map', state: 'idle', line: 'Answered a hundred questions', updatedAt: T0 - 8 * 60 * M }),
  S({ sid: '1fa3c6d8-1', host: 'desktop', name: 'nightly-backup', cwdDisplay: '~/dev/harbor', state: 'done', line: 'Opened PR #41', updatedAt: T0 - 3 * 60 * M, pid: undefined, attachable: false }),
  S({ sid: '9e60b47a-1', host: 'desktop', name: 'node-24', cwdDisplay: '~/dev/tidepool', state: 'failed', line: 'docker build failed: no space left on device', model: haiku, updatedAt: T0 - 4 * 60 * M }),
  S({ sid: BRASS, host: 'macbook', name: 'brass-above-c5', cwdDisplay: '~/dev/synth', branch: 'band-limit', state: 'needs', line: 'Which filter should new patches start with?', needs: { kind: 'question', summary: 'Which filter should new patches start with?', questions: [{ question: 'Which filter should new patches start with?', options: [{ label: 'Ladder', description: 'Warm, and thinner in the bass as it rings' }, { label: 'State variable', description: 'Clean, and keeps its bass' }, { label: 'None' }] }] }, updatedAt: T0 - 9 * M }),
  S({ sid: '4c7d12eb-1', host: 'macbook', name: 'typing-in-a-terminal', cwdDisplay: '~/dev/synth', kind: 'interactive', remote: false, shortId: undefined, state: 'working', line: 'Editing src/keys.ts', attachable: false, updatedAt: T0 - 5000 }),
  S({ sid: WAITS, host: 'macbook', name: 'synth-parts', cwdDisplay: '~/dev/synth', state: 'working', line: '5 of 18 parts passed', agents: { running: 4, failed: 1, total: 7 }, workflows: { running: 1, total: 1 }, updatedAt: T0 - 9 * M }),
  S({ sid: POPUP, host: 'macbook', name: 'lighthouse-card', remote: false, cwdDisplay: '~/dev/holiday-cards', state: 'working', line: 'Faces checked; laying out the sheet', effort: 'xhigh', contextPct: 91, contextTokens: 182_000, tasks: { done: 6, total: 10, now: 'Laying out the A4 sheet', doing: true, rev: '1' }, updatedAt: T0 - 3000 }),
  S({ sid: MIX, host: 'macbook', name: 'picture-mix', remote: true, cwdDisplay: '~/dev/holiday-cards', version: '2.1.327', state: 'idle', line: 'Everything beside a picture', model: fakemodel, models: [fakemodel], updatedAt: T0 - 74 * M }),
  ...(flag('router') ? [S({ sid: ROUTED, host: 'macbook', name: 'glm-parser', cwdDisplay: '~/dev/synth', state: 'idle', line: 'All twelve checks pass', local: true, via: 'openrouter', canRip: true, model: refOf('z-ai/glm-5.3'), models: [refOf('z-ai/glm-5.3')], permissionMode: 'default', effort: 'high', contextTokens: 41_200, contextPct: 21, contextSize: 200_000, updatedAt: T0 - 3 * M }), S({ sid: ROUTED_WORKS, host: 'macbook', name: 'qwen-docs', cwdDisplay: '~/dev/harbor', state: 'working', line: 'Reading the docs', local: true, via: 'openrouter', canRip: true, model: refOf('qwen/qwen4-max'), models: [refOf('qwen/qwen4-max')], permissionMode: 'bypassPermissions', contextTokens: 91_200, contextPct: 46, contextSize: 200_000, updatedAt: T0 - 1 * M })] : []),
  ...(flag('local') ? [S({ sid: LOCAL, host: 'macbook', name: 'local-qwen', cwdDisplay: '~/local-llm/work', state: 'idle', line: 'Counted the lines', local: true, model: LOCAL_REF, models: [LOCAL_REF], permissionMode: 'default', effort: 'high', contextTokens: 13_291, contextPct: 41, contextSize: 32_768, updatedAt: T0 - 2 * M }), S({ sid: LOCAL_ASKS, host: 'macbook', name: 'local-asks', cwdDisplay: '~/local-llm/work', state: 'needs', line: 'Wants to run ls', needs: { kind: 'permission', summary: 'approve Bash: ls' }, canRip: true, local: true, model: LOCAL_REF, models: [LOCAL_REF], permissionMode: 'default', effort: 'high', contextTokens: 13_291, contextPct: 41, contextSize: 32_768, updatedAt: T0 - 2 * M })] : []),
  ...(process.argv.includes('--sent') ? [S({ sid: SENT, host: 'desktop', name: 'cards-to-print', state: 'idle', line: 'Sent 8 files', cwdDisplay: '~/dev/holiday-cards' })] : []),
  ...(process.argv.includes('--rows') ? ROWS.map(([name], i) => S({ sid: `c5c5c5c5-1111-4222-8333-44445555000${i}`, host: 'macbook', name: `rows-${name}`, state: 'idle', line: `A row of ${name}`, updatedAt: T0 - 74 * M })) : []),
  S({ sid: 'f2085ad6-1', host: 'macbook', name: 'envelope-sizes', cwdDisplay: '~/dev/holiday-cards', state: 'idle', line: 'The square one needs its own envelope', updatedAt: T0 - 6 * 60 * M }),
  S({ sid: 'beef0000-1', host: 'desktop', name: 'zz-probe', state: 'working', line: 'A test that comes and goes', updatedAt: T0 - M }),
  S({ sid: 'feed0000-1', host: 'desktop', name: 'zoom-11', cwdDisplay: '~/dev/atlas-map', state: 'done', line: 'Zoom 11 is done', pid: undefined, attachable: false, contextTokens: 874_116, contextPct: 87, updatedAt: T0 - 10 * 60 * M }),
  S({ sid: 'dead0000-1', host: 'macbook', name: 'old-experiment', cwdDisplay: '~/dev/synth', state: 'stopped', line: 'Stopped', pid: undefined, attachable: false, updatedAt: T0 - 8 * 24 * 60 * M }),
];
const series = (base: number, wob: number) => { let v = base; return Array.from({ length: 180 }, (_, i) => ({ t: T0 - (180 - i) * 2000, cpu: (v = Math.max(4, Math.min(97, v + (Math.random() - 0.5) * wob + (base - v) * 0.15))), mem: 66 + Math.random() * 2 })); };
const hosts: HostInfo[] = [
  { id: 'desktop', name: 'Desktop', status: 'online', hostname: 'desktop', os: 'Ubuntu 24.04', platform: 'linux', cores: 16, load: [2.91, 2.44, 2.1], cpuPct: 58, mem: { used: 22.6 * 2 ** 30, total: 32 * 2 ** 30 }, disk: { used: 431e9, total: 500e9, mount: '/home' }, ...(process.argv.includes('--gpu') ? { gpus: [{ name: 'Intel Arc B580', pct: 29, mem: { used: 1340 * 2 ** 20, total: 12 * 2 ** 30 }, watts: 64, maxWatts: 190, driver: 'xe' }] } : {}), uptimeSec: 2_000_000, cliVersion: '2.1.330', latencyMs: 6, history: series(58, 20), home: '/home/ada', sessions: [{ sid: COAST, name: 'redraw-the-coast', cpu: 134, mem: 2.1 * 2 ** 30 }, { sid: AUDIT, name: 'tablet-tide-chart', cpu: 61, mem: 1.2 * 2 ** 30 }, { sid: BERTHS, name: 'slow-berth-pages', cpu: 0, mem: 0.6 * 2 ** 30 }] },
  ...(process.argv.includes('--gpu') ? [{ id: 'gaming', name: 'Gaming PC', status: 'online', hostname: 'gaming', os: 'Ubuntu 26.04', platform: 'linux', cores: 12, load: [2.8, 1, 0.4], cpuPct: 17, mem: { used: 6.8 * 2 ** 30, total: 31.2 * 2 ** 30 }, disk: { used: 740e9, total: 2000e9, mount: 'C:' }, gpus: [{ name: 'NVIDIA GeForce RTX 4070', pct: 62, mem: { used: 5240 * 2 ** 20, total: 12282 * 2 ** 20 }, temp: 57, watts: 131, maxWatts: 200, driver: '590.18' }], uptimeSec: 1500, cliVersion: '2.1.331', latencyMs: 3, history: [], sessions: [] } as HostInfo] : []),
  { id: 'macbook', name: 'macbook', status: 'online', hostname: 'macbook', os: 'macOS 26.3', platform: 'darwin', cores: 12, load: [3.4, 3.12, 2.8], cpuPct: 24, ...(process.argv.includes('--gpu') ? { gpus: [{ name: 'Apple M4 Pro', pct: 8 }] } : {}), mem: { used: 15.7 * 2 ** 30, total: 24 * 2 ** 30 }, disk: { used: 322e9, total: 494e9, mount: '/' }, uptimeSec: 480_000, cliVersion: '2.1.330', latencyMs: 1, history: series(24, 14), home: '/Users/ada', sessions: [{ sid: BRASS, name: 'brass-above-c5', cpu: 1, mem: 0.7 * 2 ** 30 }] },
  { id: 'mini', name: 'Mac mini', status: 'offline', lastSeen: T0 - 6 * 60 * M },
];
if (HUB && EMPTY) hosts.length = 0;
const shells: ShellInfo[] = [];
const upd: UpdateState = { current: build, auto: true, status: 'idle', lastCheck: T0, rolledBack: undefined };

/* ---------------------------------------------------------------- settings */
const upds: Record<string, UpdateState> = { desktop: { ...upd, available: { sha: 'c0a57a11ce', subject: 'Agents: rows keep their place while others start', at: T0 - 9 * M, commits: 3 } }, macbook: { ...upd, auto: false, rolledBack: { sha: '0ff5e7b0a7', reason: 'it did not answer within 20 s', at: T0 - 26 * 60 * M } } };
const updOf = (h: string): UpdateState => (upds[h] ??= { ...upd });
const base = (h: string): NodeSettings => ({ name: ({ desktop: 'Desktop', gaming: 'Gaming PC', mini: 'Mac mini' } as Record<string, string>)[h] ?? h, autoUpdate: true, spawn: { worktree: false }, shell: '', attachIdleSec: 90, versionsMb: 1024, uploadsDays: 30, allowedHosts: [] });
const nodes: Record<string, NodeInfo> = {};
const nodeOf = (h: string): NodeInfo => (nodes[h] ??= {
  settings: { ...base(h), autoUpdate: updOf(h).auto, ...(h === 'desktop' ? { spawn: { model: 'claude-opus-5-5', effort: 'high', worktree: false }, allowedHosts: ['deck.example', 'desktop.tail1234.ts.net'] } : { shell: '/bin/zsh' }) }, defaults: base(h),
  about: { hostId: h, build: { ...build, dev: undefined }, bind: h === 'desktop' ? ['127.0.0.1', '10.20.0.14', '::1'] : ['127.0.0.1'], port: 7433, dataDir: '/home/ada/.local/share/deck', configDir: '/home/ada/.config/deck', claudeDir: '/home/ada/.claude', claudeBin: '/home/ada/.local/bin/claude', cliVersion: '2.1.330', node: 'v24.11.0', platform: h === 'desktop' ? 'linux' : 'darwin', pid: 4182, startedAt: T0 - 27 * 60 * M, remote: 'https://git.example/ada/deck.git', launcher: h === 'desktop', ...(HUB || arg('joined') ? { hub: { url: 'https://deck.example', status: (arg('joined') || 'online') as 'online', ...(arg('joined') === 'refused' ? { error: 'The hub does not know this server any more. Join it again with a new code.' } : {}) } } : {}) },
  storage: { versions: 412_000_000, thumbs: 38_400_000, uploads: 96_100_000, releases: 611_000_000, total: 1_164_000_000 },
  restartNeeded: [], locked: h === 'macbook' ? ['name', 'shell', 'token'] : [],
});
/** What the real server refuses, in short (server/settings.ts). */
function refuse(k: string, v: unknown, n: NodeInfo): string {
  const whole = (lo: number, hi: number, unit: string): string => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? '' : `Use a whole number of ${unit} from ${lo} to ${hi}.`);
  if (n.locked.includes(k)) return `This is fixed by DECK_${k.toUpperCase()} on that machine.`;
  if (k === 'name') return String(v).trim() ? '' : 'The name cannot be empty.';
  if (k === 'shell') return !v || /^\/bin\//.test(String(v)) ? '' : String(v).startsWith('/') ? 'There is no such program on this machine.' : 'Use the full path of the program, such as /bin/zsh.';
  if (k === 'attachIdleSec') return whole(15, 3600, 'seconds');
  if (k === 'versionsMb') return whole(0, 10_000, 'megabytes');
  if (k === 'uploadsDays') return whole(1, 365, 'days');
  if (k === 'allowedHosts') { const bad = (v as string[]).find(x => /[:/ ]/.test(x)); return bad ? `"${bad}" is not a plain host name. Use one like deck.example, without http://, a port or a path.` : ''; }
  return k in n.settings ? '' : `There is no setting "${k}".`;
}

function made(sid: string): MadeFeed {
  const media_: MediaRef[] = [], files = new Map<string, FileTouch>();
  for (const [k, list] of Object.entries(items)) if (k === sid || k.startsWith(`${sid}/`)) {
    const agentId = k.includes('/') ? k.split('/')[1] : undefined;
    for (const it of list) {
      if (it.k === 'user') media_.push(...it.media);
      if (it.k !== 'tool') continue;
      media_.push(...it.media.map(m => ({ ...m, itemId: it.id })));
      for (const f of it.files) { if (!f.startsWith('/')) continue; const old = files.get(f); files.set(f, { path: f, display: f.replace(D + '/', ''), op: it.tool === 'Read' ? (old?.op ?? 'read') : it.tool === 'Write' ? 'create' : 'edit', add: (old?.add ?? 0) + (it.diff?.add ?? 0), del: (old?.del ?? 0) + (it.diff?.del ?? 0), count: (old?.count ?? 0) + 1, firstTs: old?.firstTs ?? it.ts, lastTs: it.ts, sources: [...(old?.sources ?? []), { sid, agentId }], itemIds: [...(old?.itemIds ?? []), it.id] }); }
    }
  }
  return { sid, rev: NOW(), media: media_.sort((a, b) => a.ts - b.ts), files: [...files.values()] };
}
const commands: Record<string, AgentsFeed['commands']> = { [AUDIT]: [{ id: 'audit', title: 'Ran node tools/layout-audit.js', cmd: 'node tools/layout-audit.js --all', since: T0 - 61_000 }], [COAST]: [{ id: items[COAST]!.find(x => x.k === 'tool')!.id, title: 'Ran npm run dev', cmd: 'npm run dev -- --port 5173', since: T0 - 48 * M }, { id: 'look', title: 'Ran tail', cmd: 'tail -f build.log', since: T0 - 3 * M }, { id: 'theirs', agentId: 'ag-harbor', title: 'Ran until', cmd: 'until grep -q DONE sheets.log; do sleep 5; done', since: T0 - 90_000 }], [WAITS]: [{ id: 'none', agentId: 'wt-1', title: 'Ran node wasm/build.mjs chorus', cmd: 'node wasm/build.mjs chorus | tail -1; npx tsc -p .', since: T0 - 4 * M }, { id: 'none2', title: 'Ran cat', cmd: 'L=/tmp/parts.log; cat $L; until grep -q done $L; do sleep 5; done', since: T0 - 2 * M }] };
const feed = (sid: string): AgentsFeed => ({ sid, rev: NOW(), agents: agents[sid] ?? [], workflows: flows[sid] ?? [], commands: commands[sid] ?? [] });
const FOOTER: Record<string, string> = { default: '⏸ manual mode on', acceptEdits: '⏵⏵ accept edits on', plan: '⏸ plan mode on', auto: '⏵⏵ auto mode on' };
const live = (sid: string): LiveState => { const s = sessions.find(x => x.sid === sid); return { sid, attach: s?.pid && s.kind === 'background' ? 'ready' : 'off', box: { mode: 'message', draft: '' }, prompt: prompts[sid], modelName: s?.model?.label, footer: FOOTER[s?.permissionMode ?? ''] ?? '', busy: s?.state === 'working' && sid !== WAITS, nextPasteNumber: 2, viewers: 1 }; };
const page = (key: string, before?: string, limit = 200): TranscriptPage => { const all = items[key] ?? [], end = before ? Math.max(0, all.findIndex(x => x.id === before)) : all.length, start = Math.max(0, end - limit); const [sid, agentId] = key.split('/'); return { source: { sid: sid!, agentId }, items: all.slice(start, end), hasEarlier: start > 0, earlierCursor: all[start]?.id, rev: 1 }; };

/* -------------------------------------------------------------------- http */
const J = (res: ServerResponse, v: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
const body = async (req: IncomingMessage) => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c); };
const TREE: Record<string, [string, 'dir' | 'file', string?][]> = { '': [['docs', 'dir'], ['renders', 'dir'], ['src', 'dir'], ['README.md', 'file'], ['Makefile', 'file', 'M']], docs: [['DESIGN.md', 'file'], ['PALETTE.md', 'file']], renders: [['coast-z12.png', 'file', '?'], ['old.png', 'file']], src: [['render', 'dir'], ['main.c', 'file']], 'src/render': [['blend.c', 'file', 'M'], ['blend.h', 'file'], ['layer.c', 'file']] };
let signedIn = false;

/* --------------------------------------------------------------------- hub */
const joined = new Map<string, { joinedAt: number; keyAt: number; problem?: string }>(hosts.map((h, i) => [h.id, { joinedAt: T0 - (9 - i) * 24 * 60 * M, keyAt: T0 - (9 - i) * 24 * 60 * M }]));
let invites: HubInvite[] = [], downUntil = 0, hubBuild = { ...build, dev: undefined as boolean | undefined };
const hubNodes = (): HubNode[] => hosts.map(h => ({ id: h.id, name: h.name, online: h.status === 'online', lastSeen: h.status === 'online' ? NOW() : h.lastSeen, version: build.sha, platform: h.platform, ...joined.get(h.id)! }));
const cut = (id: string, code = 4001) => { for (const c of [...clients]) if (c.host === id) c.ws.close(code); };
function go(h: HostInfo, status: HostInfo['status']) { h.status = status; if (status !== 'online') { h.lastSeen = NOW(); cut(h.id); } }
function join(id: string, name: string, late = 1500) {
  let h = hosts.find(x => x.id === id);
  if (!h) hosts.push(h = { ...hosts[0], id, name, hostname: id, status: 'offline', os: 'Ubuntu 24.04', platform: 'linux', cores: 8, cpuPct: 12, mem: { used: 5.2 * 2 ** 30, total: 16 * 2 ** 30 }, disk: { used: 88e9, total: 244e9, mount: '/' }, uptimeSec: 90_000, history: [], home: '/home/ada', sessions: [] });
  joined.set(id, { joinedAt: joined.get(id)?.joinedAt ?? NOW(), keyAt: NOW() });
  go(h, 'offline');
  if (late >= 0) setTimeout(() => go(h, 'online'), late);
}
async function hub(req: IncomingMessage, res: ServerResponse, p: string): Promise<unknown> {
  const b = req.method === 'POST' ? JSON.parse((await body(req)).toString() || '{}') : {}, one = /^\/api\/hub\/(nodes|invites)\/([^/]+)$/.exec(p), id = decodeURIComponent(one?.[2] ?? '');
  invites = invites.filter(i => i.expiresAt > NOW());
  if (p === '/api/hub/nodes' && req.method === 'POST') { const at = (h: HostInfo): number => (b.order as string[]).indexOf(h.id); hosts.sort((x, y) => at(x) - at(y)); }
  if (p === '/api/hub/nodes') return J(res, hubNodes());
  if (p === '/api/hub/invites') {
    if (invites.length >= 5) return J(res, { error: 'too-many', message: 'There are five codes already. Wait until one runs out.' }, 429);
    const code = Array.from(randomBytes(10), x => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[x % 32]).join('');
    invites.push({ code, madeAt: NOW(), expiresAt: NOW() + Number(arg('code-sec', '600')) * 1000, hub: 'https://deck.example' });
    return J(res, invites.at(-1));
  }
  if (one?.[1] === 'invites') { invites = invites.filter(i => i.code !== id); return J(res, { ok: true }); }
  const h = hosts.find(x => x.id === id);
  if (!h) return J(res, { error: 'not-found', message: 'There is no such server.' }, 404);
  if (req.method === 'DELETE') { hosts.splice(hosts.indexOf(h), 1); joined.delete(id); cut(id); } else { h.name = String(b.name); h.named = true; nodeOf(id).settings.name = h.name; all('host'); }
  return J(res, { ok: true });
}

/* Claude's own list, for one session */
const SUBJECTS = ['Read the renderer and the style sheet', 'Decide how many layers of fog fit', 'Sum the layers in 32 bits', 'Clamp at full white', 'Harbor, sheets 1 to 5', 'Coastline tiles: seams on the harbor and the northern docks, which were drawn before the new palette', 'Label fonts: only 22 of 30 sizes fit', 'Walk the whole coast in the browser, at every zoom', 'Write down which colors changed'];
const taskList: TaskItem[] = SUBJECTS.map((text, i): TaskItem => ({ id: String(i + 1), text, state: i < 4 ? 'done' : i === 4 ? 'doing' : 'todo', ...(i === 4 ? { now: 'Drawing the harbor, sheet 3 of 5' } : {}), ...(i === 6 || i === 4 ? { more: 'The pack may take 112 KB more.\n\nDrop the two largest label sizes first, they are used once each.' } : {}), ...(i === 7 ? { after: ['5', '7'] } : {}) }));
let taskRev = 1;
const taskCount = (): TaskCount => { const d = taskList.find(t => t.state === 'doing'), n = d ?? taskList.find(t => t.state === 'todo'); return { done: taskList.filter(t => t.state === 'done').length, total: taskList.length, ...(n ? { now: d?.now ?? n.text } : {}), ...(d ? { doing: true as const } : {}), rev: String(taskRev) }; };
function nextTask(): void { const d = taskList.find(t => t.state === 'doing'); if (d) d.state = 'done'; const n = taskList.find(t => t.state === 'todo'); if (n) n.state = 'doing'; taskRev++; patch(COAST, { tasks: taskCount() }); }

let lastNumber = 13; // of the pictures Claude has seen, in any session
/* mode, effort and model, for one session */
const nextModel: Record<string, ModelRef> = {};

/* ---- moving a session: what the machines and the hub say */
const moving = new Map<string, { at: number; b: Record<string, any>; again?: boolean }>(), askedAt = new Map<string, number>();
function moveNode(res: ServerResponse, host: string, sid: string, what: string): void {
  const x = sessions.find(s => s.sid === sid)!, home = '/Users/ada', D0 = `${home}/dev`;
  const repo = (path: string, o: object = {}) => ({ root: path, worktree: false, branch: 'main', remote: 'https://git.example/ada/x', changed: 0, ahead: 0, big: [], first: ['a1'], ...o });
  const item = (kind: 'repo' | 'path', path: string, o: object = {}) => ({ key: `${kind === 'repo' ? 'r' : 'p'}:${path}`, kind, path, display: path.replace(home, '~'), on: true, by: 'deck', bytes: 0, files: 0, ...o });
  if (what === 'plan') {
    const busy = x.state === 'working' ? 'It is working' : x.state === 'needs' ? 'It waits for your answer' : undefined;
    return J(res, {
      sid, name: x.name, cwd: `${D0}/synth`, cwdDisplay: '~/dev/synth', home, os: 'macOS 26.3', talk: { bytes: 4_200_000, files: 14 }, contextPct: x.contextPct, warmUntil: NOW() + 41 * 60_000, running: x.state === 'idle' ? ['npm run dev', 'tail -f build.log'] : [], ...(busy ? { busy } : {}), ...(x.local ? { blocked: 'It runs on a model of this machine. “Go on in a new session” takes its conversation along' } : {}),
      items: [
        item('repo', `${D0}/synth`, { why: 'Its folder', bytes: 38_400_000, files: 7, repo: repo(`${D0}/synth`, { branch: 'band-limit', changed: 7, ahead: 2, big: [{ path: 'recordings/night-in-the-harbor.wav', size: 812_000_000 }] }) }),
        item('path', `${home}/notes/brass`, { why: '3 files it wrote', bytes: 61_000, files: 12 }),
        item('path', `${D0}/synth/.env`, { why: 'Ignored by git', on: false, warn: 'secret', bytes: 220, files: 1 }),
        item('path', `${home}/.claude/jobs/${sid.slice(0, 8)}/tmp`, { why: 'Its scratch files', scratch: true, on: false, warn: 'large', bytes: 1_640_000_000, files: 9120, more: true, skipped: ['node_modules'] }),
      ],
    });
  }
  if (what === 'look') return J(res, [item('repo', `${D0}/synth`, { bytes: 38_400_000, repo: repo(`${D0}/synth`, { branch: 'band-limit', changed: 7, ahead: 2, big: [{ path: 'recordings/night-in-the-harbor.wav', size: 812_000_000 }] }) }), item('repo', `${D0}/sound-bank`, { bytes: 9_800_000, repo: repo(`${D0}/sound-bank`, { changed: 1 }) }), item('path', `${home}/notes/brass`, { bytes: 61_000, files: 12 }), item('path', `${home}/.claude/jobs/${sid.slice(0, 8)}/tmp`, { scratch: true, on: false, warn: 'large', bytes: 1_640_000_000, files: 9120 }), item('path', `${home}/recordings`, { on: false, warn: 'large', bytes: 2_100_000_000, files: 40 }), item('path', `${home}/old`, { on: false, warn: 'gone' })]);
  const t = askedAt.get(sid) ?? (askedAt.set(sid, NOW()), NOW());
  return J(res, NOW() - t < 2600 ? { state: 'working' } : { state: 'done', list: { bring: [{ path: `${D0}/synth`, why: 'the synth it works on' }, { path: `${D0}/sound-bank`, why: 'the brass patch plays its samples' }, { path: `${home}/old` }], leave: [{ path: `${home}/.claude/jobs/${sid.slice(0, 8)}/tmp`, why: 'built again by make' }], again: ['Emscripten 4.0', 'npm ci in tools/', 'Start `npm run dev` on port 5173'], ask: [{ question: 'Bring the raw recordings? Only the night in the harbor is used.', path: `${home}/recordings` }, { question: 'Which MIDI port is the keyboard on there?' }] } });
}
async function moves(req: IncomingMessage, res: ServerResponse, rest: string): Promise<void> {
  const b = req.method === 'POST' ? JSON.parse((await body(req)).toString() || '{}') as Record<string, any> : {}, to = hosts.find(h => h.id === b.to);
  if (rest === 'prepare') { await new Promise(r => setTimeout(r, 350)); return J(res, { home: '/home/ada', os: 'Ubuntu 26.04', cli: '2.1.332', free: b.to === 'gaming' ? 900_000_000 : 400e9, cwd: { path: b.cwd ?? '/home/ada/dev/synth', display: '~/dev/synth', exists: b.to === 'desktop', trusted: b.to === 'desktop' }, repos: Object.fromEntries((b.items as string[]).filter(k => k.startsWith('r:')).map(k => [k, { root: k.slice(2), state: b.to === 'desktop' ? 'same' : 'none', tips: [] }])) }); }
  if (rest === '') { const id = `move-${randomBytes(4).toString('hex')}`; moving.set(id, { at: NOW(), b }); return J(res, { id, phase: 'stopping', from: b.from, to: b.to, sid: b.sid, bytes: 0, total: 52_000_000, notes: [], at: NOW() }); }
  const [id, act] = rest.split('/'), m = moving.get(id!);
  void to;
  if (!m) return J(res, { error: 'gone', message: 'The hub does not know about that move. It may have restarted: look for the session on both machines.' }, 404);
  if (act === 'again') { m.again = true; m.at = NOW() - 5200; }
  if (act === 'cancel') { moving.delete(id!); return J(res, { id, phase: 'failed', from: m.b.from, to: m.b.to, sid: m.b.sid, bytes: 0, total: 52_000_000, notes: [], message: 'It was not moved.', at: NOW() }); }
  const t = NOW() - m.at, total = 52_000_000, base = { id, from: m.b.from, to: m.b.to, sid: m.b.sid, total, notes: [] as string[], at: NOW() };
  const how = flag('move-untrusted') && !m.again ? 'untrusted' : flag('move-fails') ? 'fails' : '';
  if (t < 900) return J(res, { ...base, phase: 'stopping', bytes: 0 });
  if (t < 3600) return J(res, { ...base, phase: 'copying', bytes: Math.round(total * (t - 900) / 2700) });
  if (how === 'fails') return J(res, { ...base, phase: 'failed', bytes: total, message: 'The disk there is full. It goes on here as it was.' });
  if (t < 4600) return J(res, { ...base, phase: 'placing', bytes: total });
  if (how === 'untrusted') return J(res, { ...base, phase: 'failed', untrusted: true, bytes: total, message: 'Claude asks on Desktop whether you trust this folder.' });
  if (t < 5800) return J(res, { ...base, phase: 'starting', bytes: total });
  const x = sessions.find(s => s.sid === m.b.sid && s.host === m.b.from);
  if (x && !m.b.keep) { sessions = sessions.map(s => (s === x ? { ...x, host: m.b.to, cwdDisplay: '~/dev/synth' } : s)); items[x.sid] = [...(items[x.sid] ?? []), { k: 'user', id: `${x.sid}-mv`, ts: NOW(), text: `<deck-move step="moved" from="macbook" to="desktop">\nThis is the deck. This session was moved.\n\nYour folder: /home/ada/dev/synth (was /Users/ada/dev/synth)\n</deck-move>`, media: [] }, { k: 'say', id: `${x.sid}-mv2`, ts: NOW(), md: 'Everything is here: the checkout on `band-limit` with its 7 uncommitted files, and the notes. Emscripten is not installed on Desktop.' }, { k: 'turn', id: `${x.sid}-mv3`, ts: NOW(), durMs: 4000 }] as Item[]; all('sessions'); }
  return J(res, { ...base, phase: 'done', bytes: total, newSid: m.b.sid, notes: ['/home/ada/notes/brass/plan.md was there already and is another one, so what came is beside it, named “(from macbook)”'] });
}

async function chooseRoute(res: ServerResponse, sid: string, b: { mode?: string; effort?: string; model?: string; ultracode?: string; remote?: string; sure?: boolean }): Promise<unknown> {
  const x = sessions.find(y => y.sid === sid), no = (message: string, status = 409) => J(res, { error: 'not-chosen', message }, status);
  if (!x) return J(res, { error: 'no-session', message: 'There is no such session here.' }, 404);
  if (x.kind !== 'background') return no(x.kind === 'interactive' ? 'It runs in a terminal. Change it there.' : 'It has ended.');
  if (x.via && b.model) {
    if (x.state === 'working' && !b.sure) return J(res, { error: 'ask', message: 'It goes on as a new session on that model, with the whole conversation, and what this one is doing now is stopped.' }, 409);
    if (b.model === 'qwen/qwen3.8-max-prime') return J(res, { error: 'not-chosen', message: 'This machine can’t get its OpenRouter key right now.' }, 409);
    await new Promise(r => setTimeout(r, 1200));
    const sid = `${randomBytes(4).toString('hex')}-copy`; items[sid] = items[x.sid] ?? []; sessions = [...sessions.map(y => (y.sid === x.sid ? { ...y, state: 'idle' as const, attachable: false } : y)), S({ ...x, sid, shortId: sid.slice(0, 8), model: refOf(b.model), models: [refOf(b.model)], state: 'idle', updatedAt: NOW() })]; all('sessions');
    return J(res, { ok: true, now: b.model, sid });
  }
  if (x.local && b.mode === 'bypassPermissions') {
    if (!x.canRip && !b.sure) return J(res, { error: 'ask', message: 'This session was started without that mode. It goes on as a new session that has it, with the whole conversation, and this one is stopped.' }, 409);
    if (!x.canRip && x.name === 'local-qwen') return J(res, { error: 'accept', message: 'Claude wants its warning about that mode accepted once on this machine. Run `claude --dangerously-skip-permissions` in a terminal there, accept, and choose it again' }, 409);
    await new Promise(r => setTimeout(r, 900)); delete prompts[sid]; patch(sid, { permissionMode: b.mode, canRip: true, state: 'working', needs: undefined, line: 'Going on' }); push(sid, 'live'); return J(res, { ok: true, now: b.mode });
  }
  if (prompts[sid]) return no('Claude is waiting for an answer. Answer it first.');
  if (b.remote) { await new Promise(r => setTimeout(r, 1200)); patch(sid, { remote: true }); return J(res, { ok: true, now: 'on' }); }
  if (x.state === 'working' && !b.mode) return no('Claude is working. Change this when it is done.');
  await new Promise(r => setTimeout(r, 1600));
  if (b.mode === 'plan' && x.name.startsWith('envelope')) return no('This session does not offer that mode.');
  if (b.effort === 'max' && /haiku/i.test(x.model?.id ?? '')) return no('This model does not offer that effort.');
  if (b.mode) { patch(sid, { permissionMode: b.mode === 'manual' ? 'default' : b.mode }); push(sid, 'live'); return J(res, { ok: true, now: b.mode }); }
  if (b.effort) { patch(sid, { effort: b.effort }); return J(res, { ok: true, now: b.effort }); }
  if (b.ultracode) { if (x.name.startsWith('nightly-')) return no('Ultracode is not available: dynamic workflows are off.'); patch(sid, { ultracode: b.ultracode === 'on' }); return J(res, { ok: true, now: b.ultracode }); }
  const w = String(b.model).toLowerCase(), m = [fakemodel, opus, { id: 'claude-fable-5-2', label: 'Fable 5.2' }, sonnet, haiku].find(y => y.label.toLowerCase() === w || y.label.toLowerCase().startsWith(`${w} `));
  if (w !== 'default' && !m) return no('Claude’s menu does not list that model. Use the session’s terminal.');
  if (!b.sure) return J(res, { error: 'ask', message: 'Claude reads the whole conversation again for this. The next answer is slower and uses more tokens.' }, 409);
  if (m) nextModel[sid] = m;
  return J(res, { ok: true, now: m?.label ?? 'Default (recommended)' });
}
/** /compact: the command, a while, then a smaller context. */
function compactNow(sid: string, text: string): void {
  const x = sessions.find(y => y.sid === sid)!, was = x.contextTokens ?? 90_000;
  add(sid, { k: 'event', id: id(), ts: NOW(), event: 'command', text });
  patch(sid, { state: 'working', line: 'Compacting', queued: 0 });
  setTimeout(() => { add(sid, { k: 'event', id: id(), ts: NOW(), event: 'compact', text: `You compacted the conversation, ${Math.round(was / 1000)}k to 19k tokens` }); patch(sid, { state: 'idle', line: 'Compacted', contextTokens: 19_200, contextPct: 10 }); }, 4000);
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', 'http://x'), p = u.pathname, q = u.searchParams;
  if (SLOW) await new Promise(r => setTimeout(r, 700));
  if (NOW() < downUntil && p !== '/api/fake/hub') { res.destroy(); return undefined; }
  if (p === '/healthz') return J(res, { ok: true, sha: build.sha });
  if (p === '/api/login') { const b = JSON.parse((await body(req)).toString() || '{}'); if (b.token !== 'fake') return J(res, { error: 'bad-token', message: 'That token isn’t right.' }, 401); signedIn = true; res.setHeader('set-cookie', 'deck=1; Path=/; HttpOnly; SameSite=Strict'); return J(res, { ok: true }); }
  if (HUB && p === '/api/login/gitea') { res.writeHead(302, { 'set-cookie': 'deckstate=1; Path=/; HttpOnly; SameSite=Lax', location: `/api/login/callback${arg('gitea') ? `?no=${arg('gitea')}` : ''}` }); return res.end(); }
  if (HUB && p === '/api/login/callback') { const no = q.get('no'); res.writeHead(302, no ? { location: `/#signin=${no}` } : { 'set-cookie': 'deck=1; Path=/; HttpOnly; SameSite=Strict', location: '/' }); return res.end(); }
  if (p === '/api/fake/tasks') { nextTask(); return J(res, taskCount()); }
  if (HUB && p === '/api/fake/hub') {
    const b = JSON.parse((await body(req)).toString() || '{}'), h = hosts.find(x => x.id === b.node);
    if (b.join) join(b.join.id, b.join.name ?? b.join.id, b.join.late);
    if (h && b.status) go(h, b.status);
    if (h && 'problem' in b) joined.get(h.id)!.problem = b.problem || undefined;
    if (b.down) { downUntil = NOW() + b.down; for (const c of [...clients]) c.ws.close(1012); }
    if (b.build) hubBuild = { ...hubBuild, client: b.build };
    if (b.codes === 0) invites = [];
    return J(res, { ok: true, codes: invites.map(i => i.code) });
  }
  if (HUB && p === '/api/hub/join') { const b = JSON.parse((await body(req)).toString() || '{}'), i = invites.findIndex(x => x.code === String(b.code).replace(/-/g, '') && x.expiresAt > NOW()); if (i < 0) return J(res, { error: 'bad-code', message: 'That code is not valid. Codes are good once, and for 10 minutes.' }, 403); invites.splice(i, 1); join(b.id, b.name); return J(res, { id: b.id, key: 'fake' }); }
  const authed = (!HUB && signedIn) || /deck=1/.test(req.headers.cookie ?? '') || flag('open');
  if (p === '/api/me') return J(res, { authed, host: SELF, ...(flag('voice') ? { voice: true } : {}), hosts: authed ? hosts.map(h => ({ id: h.id, name: h.name, self: h.id === SELF })) : [], build: HUB ? hubBuild : build, ...(HUB ? { mode: 'hub', signIn: { gitea: !flag('no-gitea'), token: !flag('no-token') } } : {}) });
  if (!authed) return J(res, { error: 'unauthorized', message: 'Sign in' }, 401);
  if (p === '/api/logout') { signedIn = false; res.setHeader('set-cookie', 'deck=; Path=/; Max-Age=0'); return J(res, { ok: true }); }
  if (p === '/api/hosts') return J(res, hosts);
  if (HUB && p.startsWith('/api/hub/')) return hub(req, res, p);
  if (HUB && p.startsWith('/api/move')) return moves(req, res, p.slice(10).replace(/^\//, ''));
  const ctl = /^\/api\/h\/([^/]+)\/fake$/.exec(p);
  if (ctl && req.method === 'POST') {
    const b = JSON.parse((await body(req)).toString() || '{}'), h = hosts.find(x => x.id === ctl[1]);
    if (h && b.status) go(h, b.status);
    if (b.router) routerIs = { ...routerIs, ...b.router };
    if (b.local) localIs = { ...localIs, job: undefined, says: undefined, inFlight: undefined, to: undefined, failed: undefined, canStart: true, ...b.local };
    if (b.needs) patch(b.needs, { state: 'needs', line: 'Wants to run make publish', needs: { kind: 'permission', summary: 'approve Bash: make publish' } });
    return J(res, { ok: true });
  }
  const m = /^\/api\/h\/([^/]+)\/(.*)$/.exec(p); if (!m) return J(res, { error: 'not-found', message: 'Not found' }, 404);
  const host = decodeURIComponent(m[1]!), rest = m[2]!;
  if (hosts.find(h => h.id === host)?.status !== 'online') return J(res, { error: 'offline', message: `${host} is offline` }, 502);
  const mv = /^sessions\/([^/]+)\/move\/(plan|look|list)$/.exec(rest);
  if (mv) return moveNode(res, host, mv[1]!, mv[2]!);
  if (/^sessions\/[^/]+\/fork$/.test(rest) && req.method === 'POST') {
    const from = rest.split('/')[1]!, b = JSON.parse((await body(req)).toString()) as { at?: string }, x = sessions.find(y => y.sid === from)!;
    await new Promise(r => setTimeout(r, 900));
    if (/nothing/.test(b.at ?? '')) return J(res, { error: 'nothing', message: 'There is no answer up to there.' }, 409);
    const sid = `${randomBytes(4).toString('hex')}-fork`, all_ = items[from] ?? [], end = b.at ? all_.findIndex(i => i.id === b.at) + 1 : all_.length;
    items[sid] = all_.slice(0, end || all_.length); sessions = [S({ ...x, sid, shortId: sid.slice(0, 8), name: `${x.name} (fork)`, state: 'idle', needs: undefined, updatedAt: NOW() }), ...sessions]; all('sessions');
    return J(res, { ok: true, sid, shortId: sid.slice(0, 8) });
  }
  if (rest === 'downloads') {
    const files = sessions.filter(x => x.host === host).flatMap(x => (items[x.sid] ?? []).flatMap(i => (i.k === 'tool' && i.sent ? i.sent.files.filter(f => !/\/gone\./.test(f.path)).map(f => ({ path: f.path, bytes: f.bytes ?? 0, ts: i.ts, sid: x.sid, itemId: i.id, name: x.name, listed: true })) : [])));
    return J(res, { files: files.sort((a, b) => b.ts - a.ts) });
  }
  if (rest === 'voice/names') return J(res, { names: ['Gitea', 'Tidepool', 'TideChart'] });
  if (rest === 'voice/clean') { const b = JSON.parse((await body(req)).toString()) as { text: string }; await new Promise(r => setTimeout(r, 1200)); return /fail/.test(b.text) && process.argv.includes('--cleanfails') ? J(res, { error: 'no-answer', message: 'Claude could not clean it up. Not signed in' }, 502) : J(res, { text: b.text.replace(/^So run/, 'Run').replace('After that look', 'Then look').replace('phone, it is', 'phone: it’s') }); }
  if (rest === 'search' || rest === 'search/around') {
    const b = JSON.parse((await body(req)).toString() || '{}') as { q?: string; sid?: string; id?: string; by?: string; since?: number; steps?: boolean };
    if (rest === 'search/around') b.steps = /^(?!s-)/.test(b.id ?? '') && (items[b.sid!] ?? []).some(i => i.id === b.id && i.k === 'tool');
    const said = (sid: string) => (items[sid] ?? []).flatMap(i => (i.k === 'user' ? [{ id: i.id, by: 'you', ts: i.ts, text: i.text }] : i.k === 'say' ? [{ id: i.id, by: 'claude', ts: i.ts, text: i.md }] : i.k === 'tool' && b.steps ? [{ id: i.id, by: 'step', ts: i.ts, text: `${i.title} ${i.arg} ${i.outputHead}` }] : []));
    if (rest === 'search/around') { const l = said(b.sid!), n = b.id === undefined ? l.length - 1 : [...said(b.sid!)].findIndex(x => x.id === b.id); return n < 0 ? J(res, { error: 'not-found', message: 'That is not there any more.' }, 404) : J(res, { name: sessions.find(x => x.sid === b.sid)?.name ?? 'Old notes', at: Math.min(3, n), parts: l.slice(Math.max(0, n - 3), n + 5) }); }
    await new Promise(r => setTimeout(r, 120));
    const terms = termsOf(b.q ?? ''), all_ = [...sessions.filter(x => x.host === host).map(x => ({ sid: x.sid, x })), ...(host === 'macbook' ? [{ sid: 'old-notes', x: undefined }] : [])];
    const hits = !enough(terms) ? [] : all_.filter(a => !b.sid || a.sid === b.sid).flatMap(({ sid, x }, i) => {
      const f = said(sid).filter(p => (!b.by || p.by === b.by) && (!b.since || p.ts >= b.since) && terms.every(t => fold(p.text).includes(t))).reverse();
      return f.length ? [{ sid, name: x?.name ?? 'Old notes on the parser', listed: !!x, ...(x?.archivedAt !== undefined ? { archived: true } : {}), updatedAt: x?.updatedAt ?? T0 - 40 * 86_400_000, cwdDisplay: x?.cwdDisplay ?? '~/dev/synth', count: f.length, score: 3 - i / 10, parts: f.slice(0, b.sid ? 120 : 3).map(p => ({ ...p, text: p.text.replace(/\s+/g, ' ').slice(0, 180) })) }] : [];
    });
    return J(res, { hits, total: hits.length });
  }
  const s = /^sessions\/([^/]+)\/(.+)$/.exec(rest);
  if (s) {
    const sid = decodeURIComponent(s[1]!), what = s[2]!, key = q.get('agent') ? `${sid}/${q.get('agent')}` : sid;
    if (what === 'transcript') return J(res, page(key, q.get('before') ?? undefined, Number(q.get('limit') ?? 200)));
    if (what.startsWith('items/')) { const it = (items[key] ?? Object.values(items).flat()).find(x => x.id === decodeURIComponent(what.slice(6))); return it ? J(res, { item: it, input: it.k === 'tool' ? { command: it.arg } : {}, output: letters[it.id] ?? (it.k === 'tool' ? it.outputHead + '\n' + Array.from({ length: 900 }, (_, i) => `line ${i + 1} of the full output`).join('\n') : ''), outputTruncated: false }) : J(res, { error: 'gone', message: 'No longer here' }, 404); }
    if (what === 'tokens') { const sum = (k: number) => ({ input: 4_200 * k, output: 61_000 * k, cacheRead: 8_400_000 * k, cacheWrite: 310_000 * k, messages: 140 * k, usd: 5.4 * k, ...(host === 'desktop' && k < 10 && { unpriced: 3 }) }), x = sessions.find(y => y.sid === sid)!; return J(res, { sid, at: NOW(), total: sum(3), main: sum(2), agents: sum(1), agentCount: x.agents.total, models: x.models?.map(m => ({ model: m, sum: sum(1) })) ?? [], days: [0, 1, 2].map(d => ({ day: new Date(T0 - d * 24 * 60 * M).toISOString().slice(0, 10), sum: sum(1) })) }); }
    if (what === 'choose') return chooseRoute(res, sid, JSON.parse((await body(req)).toString() || '{}'));
    if (what === 'agents') return J(res, feed(sid)); if (what === 'made') return J(res, made(sid));
    if (what === 'tasks') return J(res, { tasks: sid === COAST ? taskList : [] });
    if (what === 'changes') return J(res, sid === COAST ? [diff(`${D}/src/render/blend.c`, 7, 4), diff(`${D}/tiles/coastline.py`, 40, 12)] : sid === BERTHS ? [diff('/home/ada/dev/harbor/app/berths.py', 3, 1)] : []);
    if (what === 'activity') return J(res, [{ start: T0 - 150 * M, end: T0 - 118 * M, state: 'working' }, { start: T0 - 60 * M, end: T0 - 52 * M, state: 'waiting' }, { start: T0 - 34 * M, end: T0, state: 'working' }]);
    if (what === 'send') { const b = JSON.parse((await body(req)).toString()); const sess = sessions.find(x => x.sid === sid); if (prompts[sid]) return J(res, { ok: false, error: 'blocked', message: 'Claude is waiting for an answer.', prompt: prompts[sid] }); if (!sess?.attachable && sess?.kind !== 'background') return J(res, { ok: false, error: 'not-attachable', message: 'You can’t type into this session from here.' }); await new Promise(r => setTimeout(r, 400)); const numbers: Record<number, number> = {}, pasted: { id: string; lines: number; head: string }[] = []; const text = b.segments.map((x: any) => (x.t === 'text' ? x.text : x.t === 'image' ? ((numbers[x.n] = ++lastNumber), `[Image #${lastNumber}]`) : x.t === 'imageRef' ? `[Image #${(numbers[x.n] ?? x.n)}]` : x.t === 'file' ? `@${x.path}` : (pasted.push({ id: `p${pasted.length}a`, lines: x.text.split('\n').length, head: x.text.slice(0, 240) }), `\n\n[Pasted text #p${pasted.length - 1}a +${x.text.split('\n').length} lines]\n`))).join(''); const busy = sess!.state === 'working'; if (/^\/compact\b/.test(text)) { if (busy) patch(sid, { queued: 1 }); setTimeout(() => compactNow(sid, text), busy ? 5000 : 300); return J(res, { ok: true, queued: busy, numbers }); } setTimeout(() => { if (b.mode === 'shell') add(sid, { k: 'shell', id: id(), ts: NOW(), cmd: text, stdout: `fake output of ${text}\n`, stderr: '', running: false, truncated: false }); else add(sid, Object.assign(user(NOW(), text, b.segments.filter((x: any) => x.t === 'image').map((x: any) => ({ ...media('map.200', `Image ${numbers[x.n]}`, 'pasted', NOW(), sid), id: [...uploads.entries()].find(([, v]) => v.name === x.path.split('/').pop())?.[0] ?? 'map.200' }))), pasted.length ? { pasted } : {})); setTimeout(() => stream(sid, 'On it. I’ll read the relevant files first and tell you before I change anything.'), 800); }, busy ? 4000 : 500); return J(res, { ok: true, queued: busy, numbers }); }
    if (what === 'answer') { const b = JSON.parse((await body(req)).toString()), pr = prompts[sid]; if (!pr || pr.sig !== b.sig || !pr.options.some(o => o.digit === b.digit && o.label === b.label)) return J(res, { ok: false, error: 'changed', message: 'The options changed. Nothing was sent.', prompt: pr }); prompts[sid] = undefined; patch(sid, { state: 'working', line: b.label, needs: undefined }); push(sid, 'live'); setTimeout(() => stream(sid, `Going with “${b.label}”.`), 700); return J(res, { ok: true }); }
    if (what === 'wake') { if (process.argv.includes('--wakeasks')) return J(res, { ok: false, error: 'blocked', message: 'Claude asks something first.' }); await new Promise(r => setTimeout(r, Number(arg('wakems') || 4000))); patch(sid, { attachable: true, pid: 4343, state: 'idle', line: 'Waiting for you', updatedAt: NOW() }); return J(res, { ok: true }); }
    if (what === 'background' && sessions.find(x => x.sid === sid)?.kind === 'interactive') { // Claude asks about the folder; whoever is at the terminal says yes a while later
      const x = sessions.find(y => y.sid === sid)!, id = randomBytes(4).toString('hex');
      setTimeout(() => { items[`${id}-copy`] = [user(NOW(), 'Where were we?')]; sessions = [S({ sid: `${id}-copy`, host, name: `${x.name}-copy`, cwd: x.cwd, cwdDisplay: x.cwdDisplay, updatedAt: NOW() }), ...sessions]; all('sessions'); }, 7000);
      return J(res, { ok: false, error: 'untrusted', message: 'Workspace not trusted. The home directory is trusted one session at a time — start this from an interactive terminal there, or from a project directory.' });
    }
    if (what === 'quick') { const b = JSON.parse((await body(req)).toString()), q = sessions.find(y => y.sid === sid)?.quick; if (!q) return J(res, { error: 'no-session', message: 'That was not asked on the front page.' }, 404); const quick = { text: q.text, at: q.at, ...(b.kept ? { kept: true as const } : {}) }; patch(sid, { quick }); return J(res, { ok: true, quick }); }
    if (what === 'opened') { const openedAt = NOW(); patch(sid, { openedAt }); return J(res, { ok: true, openedAt }); }
    if (what === 'archive' || what === 'pin') { const b = JSON.parse((await body(req)).toString()); patch(sid, what === 'pin' ? { pinnedAt: b.pinned ? NOW() : undefined, ...(b.pinned ? { archivedAt: undefined } : {}) } : { archivedAt: b.archived ? NOW() : undefined, ...(b.archived ? { pinnedAt: undefined } : {}) }); return J(res, { ok: true }); }
    if (what === 'rename') { const b = JSON.parse((await body(req)).toString()), x = sessions.find(y => y.sid === sid)!, claudes = x.claudeName ?? x.name, name = String(b.name ?? '').trim() || claudes; patch(sid, { name, claudeName: name === claudes ? undefined : claudes }); return J(res, { ok: true, name }); }
    if (what === 'respawn') { await new Promise(f => setTimeout(f, 1500)); patch(sid, { state: 'idle', line: 'Waiting for you', version: hosts.find(h => h.id === host)?.cliVersion, pid: 4243 }); return J(res, { ok: true }); }
    if (what === 'interrupt') { patch(sid, { state: 'idle', line: 'Stopped by you' }); return J(res, { ok: true }); }
    return J(res, { ok: true });
  }
  if (rest === 'sessions') return J(res, sessions.filter(x => x.host === host));
  if (rest === 'local/swap' || rest === 'local/start') {
    const b = JSON.parse((await body(req)).toString() || '{}'), m = LOCAL_MODELS.find(x => x.id === b.model);
    if (localIs.job) return J(res, { error: 'not-done', message: `GPU job ${localIs.job} is running or queued; the model cannot be loaded now` }, 409);
    if (rest === 'local/start') { await new Promise(r => setTimeout(r, 900)); localIs = { ...localIs, state: 'ready' }; } else if (m) { localIs = { ...localIs, state: 'loading', to: m.label }; setTimeout(() => { localIs = { ...localIs, state: 'ready', to: undefined, chosen: m.id, chosenLabel: m.label }; }, 2500); }
    return J(res, { ...localIs, at: NOW() });
  }
  if (/^sessions\/[^/]+\/export$/.test(rest)) { res.writeHead(200, { 'content-type': 'text/markdown', 'content-disposition': 'attachment; filename="x.md"' }); return res.end('# A transcript\n'); }
  if (rest === 'openrouter') { await new Promise(r => setTimeout(r, Number(process.env.FAKE_ROUTER_MS ?? 250))); return flag('router') && host !== 'gaming' ? J(res, { ...routerIs, at: NOW() }) : J(res, { error: 'no-openrouter', message: 'No OpenRouter key is set up here.' }, 404); }
  if (rest === 'local') return flag('local') && host === 'macbook' ? J(res, { ...localIs, at: NOW() }) : J(res, { error: 'no-local', message: 'No model of this machine is set up here.' }, 404);
  if (rest === 'spawn/options') return J(res, { start: '/home/ada/dev', ...(flag('router') && host !== 'gaming' ? { openrouter: { id: 'openrouter', label: 'OpenRouter' } } : {}), ...(flag('local') && host === 'macbook' ? { local: { id: 'local', label: 'Local', cwd: '/home/ada/local-llm/work', cwdDisplay: '~/local-llm/work' } } : {}), dirs: ['atlas-map', 'harbor', 'tidepool', 'untrusted-thing'].map((d, i) => ({ path: `/home/ada/dev/${d}`, display: `~/dev/${d}`, trusted: i < 3, lastUsed: T0 - i * 60 * M })), models: [fakemodel, opus, { id: 'claude-fable-5-2', label: 'Fable 5.2' }, sonnet, haiku], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], permissionModes: [{ id: 'default', label: 'Ask' }, { id: 'acceptEdits', label: 'Accept edits' }, { id: 'auto', label: 'Auto' }, { id: 'plan', label: 'Plan' }] });
  if (rest === 'spawn') { const b = JSON.parse((await body(req)).toString()); if (/untrusted/.test(b.cwd)) return J(res, { ok: false, error: 'untrusted', message: `Workspace not trusted. Run \`claude\` in ${b.cwd} once and accept the trust prompt, then retry.` }); if (b.quick) { await new Promise(r => setTimeout(r, Number(arg('startms') || 1800))); if (/fail/.test(b.quick)) return J(res, { ok: false, error: 'failed', message: 'Claude could not be started: the disk is full.' }); } const sid = `${randomBytes(4).toString('hex')}-new`; items[sid] = b.prompt ? [user(NOW(), b.prompt)] : []; sessions = [S({ sid, host, name: b.name || b.prompt.split(/\s+/).slice(0, 3).join('-').toLowerCase(), cwd: b.cwd, cwdDisplay: b.cwd.replace('/home/ada', '~'), state: 'working', line: 'Starting up', updatedAt: NOW(), ...(b.quick ? { quick: { text: b.quick, at: NOW() }, name: b.quick.split(/\s+/).slice(0, 3).join('-').toLowerCase(), startedAt: NOW() } : {}), ...(b.backend === 'openrouter' ? { local: true as const, via: 'openrouter' as const, canRip: true as const, model: refOf(b.model), models: [refOf(b.model)], permissionMode: 'default', contextSize: 200_000 } : {}) }), ...sessions]; all('sessions'); setTimeout(() => stream(sid, b.quick ? ANSWER : 'Reading the repo before I plan anything.'), 900); return J(res, { ok: true, shortId: sid.slice(0, 8), sid, ...(b.quick ? { quick: true } : {}) }); }
  if (rest.startsWith('media/')) { const [, mid, th] = rest.split('/'), up = uploads.get(decodeURIComponent(mid!)); const buf = up ? up.data : await png(decodeURIComponent(mid!)); const out = th ? await sharp(buf, { animated: false }).resize({ width: Number(q.get('w') ?? 320), withoutEnlargement: true }).webp().toBuffer() : buf; res.writeHead(200, { 'content-type': th ? 'image/webp' : up?.mime ?? 'image/png', 'cache-control': 'private, max-age=3600' }); return res.end(out); }
  if (rest === 'fs/list') { const path = q.get('path') ?? D, rel = path.startsWith(D) ? path.slice(D.length + 1) : 'x', e = TREE[rel] ?? []; return J(res, { path, display: path.replace('/home/ada', '~'), parent: path.split('/').slice(0, -1).join('/') || '/', entries: e.map(([name, kind, git]) => ({ name, path: `${path}/${name}`, kind, git: git as any, bytes: kind === 'file' ? 4200 : undefined, mtime: T0 - 5 * M, media: /\.png$/.test(name), mime: /\.png$/.test(name) ? 'image/png' : undefined })), git: { branch: 'zoom-12', root: D, dirty: 3 } } satisfies DirListing); }
  if (rest === 'fs/read') { const path = q.get('path') ?? '', img = /\.png$/.test(path), md = /\.md$/.test(path); return J(res, { path, display: path.replace('/home/ada', '~'), kind: img ? 'image' : 'text', bytes: 2100, mtime: T0, mime: img ? 'image/png' : 'text/plain', lang: md ? 'markdown' : 'c', text: img ? undefined : md ? '# Atlas map\n\nA pixel map of a coast that is not there.\n\n- Twelve zooms, eight layers\n- The pack stays under 1 MB\n' : '#include "blend.h"\n\n#define LAYERS 8\n\nvoid blend_row(uint8_t *out, size_t n) {\n  for (size_t i = 0; i < n; i++) {\n    out[i] = 0;\n  }\n}\n', media: img ? media('map', path.split('/').pop()!, 'read', T0, COAST, undefined, undefined, path) : undefined } satisfies FileContent); }
  if (rest === 'fs/raw' && /\/gone\./.test(q.get('path') ?? '')) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(); }
  if (rest === 'fs/raw' && /\.mp4$/.test(q.get('path') ?? '')) {
    const b = /broken/.test(q.get('path')!) ? Buffer.alloc(5200, 'x') : CLIP, m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? ''), from = Number(m?.[1] ?? 0), to = Math.min(b.length - 1, Number(m?.[2] || b.length - 1));
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': to - from + 1, ...(m ? { 'content-range': `bytes ${from}-${to}/${b.length}` } : {}), ...(q.has('download') ? { 'content-disposition': 'attachment' } : {}) });
    return res.end(req.method === 'HEAD' ? undefined : b.subarray(from, to + 1));
  }
  if (rest === 'fs/raw' && /\.(eps|zip|md)$/.test(q.get('path') ?? '')) { const b = Buffer.alloc(48_200, 'x'); res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': b.length }); return res.end(req.method === 'HEAD' ? undefined : b); }
  if (rest === 'fs/raw' || rest === 'fs/thumb') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(await png('map')); }
  if (rest === 'fs/find') { const k = (q.get('q') ?? '').toLowerCase(); return J(res, ['src/render/blend.c', 'src/render/blend.h', 'src/render/layer.c', 'docs/DESIGN.md', 'README.md', 'src/main.c'].filter(x => x.toLowerCase().includes(k)).map(x => ({ path: `${D}/${x}`, display: x }))); }
  if (rest === 'commands') return J(res, [['compact', 'Free up context by summarizing the conversation so far'], ['context', 'See what is using the context window'], ['model', 'Change the model'], ['review', 'Review the current diff'], ['tides', 'Look up high and low water']].map(([name, description], i) => ({ name, description, source: i > 3 ? 'skill' : 'built-in' })));
  if (rest.startsWith('history')) return J(res, Array.from({ length: 180 }, (_, i) => ({ t: T0 - (180 - i) * M, cpu: 30 + 25 * Math.sin(i / 14) + Math.random() * 8, mem: 60 + 6 * Math.sin(i / 40), ...(host === 'gaming' || (host === 'desktop' && process.argv.includes('--gpu')) ? { gpu: i % 60 < 35 ? 88 + 8 * Math.sin(i) : 2, vram: i % 60 < 40 ? 38 + i % 60 : 8 } : {}) })));
  if (rest === 'uploads') { const name = decodeURIComponent(String(req.headers['x-file-name'] ?? 'file')), data = await body(req), mid = `up-${randomBytes(4).toString('hex')}`, mime = String(req.headers['content-type'] ?? 'application/octet-stream'); if (/fail/.test(name)) return J(res, { error: 'failed', message: 'Could not save the file' }, 500); const fname = `${mid}-${name}`; uploads.set(mid, { data, mime, name: fname }); return J(res, { path: `/home/ada/.local/share/deck/uploads/${fname}`, name, bytes: data.length, mime, media: mime.startsWith('image/') ? { ...media('map', name, 'pasted', NOW(), ''), id: mid, origin: 'upload' } : undefined }); }
  if (rest === 'shells' && req.method === 'POST') { const b = JSON.parse((await body(req)).toString()); const sh: ShellInfo = { id: randomBytes(4).toString('hex'), host, cwd: b.cwd ?? '/home/ada', title: 'zsh', startedAt: NOW(), alive: true, cols: b.cols, rows: b.rows }; shells.push(sh); all('shells'); return J(res, sh); }
  if (rest === 'shells') return J(res, shells.filter(x => x.host === host));
  if (rest.startsWith('shells/')) { const i = shells.findIndex(x => x.id === rest.slice(7)); if (i >= 0) shells.splice(i, 1); all('shells'); return J(res, { ok: true }); }
  if (rest === 'update') {
    const up = updOf(host);
    if (req.method === 'POST') { const { action } = JSON.parse((await body(req)).toString()); if (action === 'auto-on' || action === 'auto-off') { up.auto = action === 'auto-on'; nodeOf(host).settings.autoUpdate = up.auto; } if (action === 'check') up.lastCheck = NOW(); if (action === 'apply') { up.status = 'building'; setTimeout(() => { up.status = 'idle'; up.available = undefined; all('update'); }, 4000); } all('update'); }
    return J(res, up);
  }
  if (rest === 'settings' && req.method === 'POST') {
    const patch_ = JSON.parse((await body(req)).toString()) as Record<string, unknown>, n = nodeOf(host);
    for (const [k, v] of Object.entries(patch_)) { const message = refuse(k, v, n); if (message) return J(res, { error: 'invalid', message, field: k }, 400); }
    Object.assign(n.settings, patch_);
    if ('allowedHosts' in patch_ && !n.restartNeeded.includes('allowedHosts')) n.restartNeeded.push('allowedHosts');
    if ('autoUpdate' in patch_) { updOf(host).auto = !!patch_.autoUpdate; all('update'); }
    return J(res, n);
  }
  if (rest === 'settings') return J(res, nodeOf(host));
  if (rest === 'settings/clear') { const { what } = JSON.parse((await body(req)).toString()) as { what: 'versions' | 'thumbs' | 'uploads' }, st = nodeOf(host).storage; await new Promise(r => setTimeout(r, 300)); st.total -= st[what]; st[what] = 0; return J(res, nodeOf(host)); }
  if (rest === 'restart') {
    const n = nodeOf(host);
    if (!n.about.launcher) return J(res, { error: 'no-launcher', message: 'This server was not started by its launcher, so nothing would start it again. Restart it where it was started.' }, 409);
    J(res, { ok: true });
    const h = hosts.find(x => x.id === host)!, away = host !== SELF;
    if (away) h.status = 'offline';
    n.restartNeeded = []; n.about.pid += 7; n.about.startedAt = NOW();
    setTimeout(() => { for (const c of [...clients]) if (c.host === host) c.ws.close(1012); }, 100);
    if (away) setTimeout(() => { h.status = 'online'; }, 2500);
    return undefined;
  }
  if (rest === 'limits') { // the same account everywhere: one server read it before the week was reset and cannot read it now
    const old = host === 'desktop', at = old ? NOW() - 25 * M : NOW(), resetsAt = NOW() + 4 * 24 * 60 * M;
    return J(res, { at, report: 'Current week (all models)', limits: [{ id: 'week (all models)', name: 'Weekly, all models', pct: old ? 99 : 1, resetsAt }, { id: 'week (Fable)', name: 'Weekly, Fable', pct: 0, resetsAt }], ...(old ? { stale: true, error: 'Claude Code did not report its usage.' } : {}) });
  }
  if (rest === 'tokens') { const sum = (k: number) => ({ input: 4_200 * k, output: 61_000 * k, cacheRead: 8_400_000 * k, cacheWrite: 310_000 * k, messages: 140 * k, usd: 5.4 * k, ...(host === 'desktop' && k < 10 && { unpriced: 3 }) }), mine = sessions.filter(x => x.host === host); return J(res, { days: Number(q.get('days') ?? 7), at: NOW(), total: sum(60), sessions: [...mine.map((x, i) => ({ sid: x.sid, name: x.name, listed: true, sum: sum(40 / (i + 1)) })), ...Array.from({ length: Number(q.get('days')) > 1 ? 31 : 4 }, (_, i) => ({ sid: `${(0xabc000 + i * 37).toString(16)}00-0000-4000-8000-000000000000`, name: '', listed: false, sum: sum(0.3 / (i + 1)) }))] }); }
  if (rest === 'token/rotate') { if (host !== SELF) return J(res, { error: 'not-direct', message: 'You reach this server through another one, which signs in here with this token: a new one would cut that connection. Open this server under its own address and replace the token there.' }, 403); return J(res, { ok: true, token: randomBytes(32).toString('base64url') }); }
  return J(res, { error: 'not-found', message: `No fake for ${rest}` }, 404);
});

/* --------------------------------------------------------------- websocket */
interface Client { ws: WebSocket; host: string; subs: Map<string, any> }
const clients = new Set<Client>();
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => {
  if (flag('voice') && req.url === '/ws/voice') {
    new WebSocketServer({ noServer: true }).handleUpgrade(req, sock, head, ws => { // what is said comes in pieces, whatever is said; nothing for pure silence
      const said = 'Um, so run the whole test suite, fix whatever fails in TideChart, and push to Gitea without force. After that look at the legend on the phone, it is too close to the edge.'.split(' ');
      let n = 0, got = 0, final = 'whisper-small';
      ws.on('message', (d, bin) => {
        if (bin) { if ((d as Buffer).some(x => x !== 0)) got += (d as Buffer).length; const w = Math.min(said.length, Math.floor(got / 11_000)); if (w > n) { n = w; ws.send(JSON.stringify({ t: 'words', done: said.slice(0, Math.floor(n / 14) * 14).join(' '), now: said.slice(Math.floor(n / 14) * 14, n).join(' ').replace('Gitea', 'Jidia') })); } return; }
        const o = JSON.parse(d.toString()) as { t: string; final?: string };
        if (o.t === 'start') { final = o.final ?? final; if (process.argv.includes('--voicedown')) { ws.close(); return; } ws.send(JSON.stringify({ t: 'ready', final, engines: [{ id: 'parakeet', label: 'Parakeet', names: false }, { id: 'whisper-small', label: 'Whisper small', names: true }] })); }
        else if (o.t === 'stop') setTimeout(() => { const text = got ? said.slice(0, Math.max(n, 20)).join(' ') : ''; ws.send(JSON.stringify({ t: 'final', text: final === 'parakeet' ? text.replace('Gitea', 'Jidia') : text, engine: final, ms: 900, secs: got / 32_000 })); ws.close(); }, 900);
        else ws.close();
      });
    });
    return;
  }
  const p = new URL(req.url ?? '/', 'http://x').pathname, t = /^\/ws\/h\/([^/]+)\/term\/(attach|shell)\/([^/]+)$/.exec(p), m = /^\/ws\/h\/([^/]+)$/.exec(p), host = decodeURIComponent((t ?? m)?.[1] ?? '');
  if (NOW() < downUntil || hosts.find(h => h.id === host)?.status !== 'online') { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, ws => (t ? term(ws, t[2]!, decodeURIComponent(t[3]!)) : json(ws, host)));
});
function json(ws: WebSocket, host: string) {
  const c: Client = { ws, host, subs: new Map() }; clients.add(c); ws.on('close', () => clients.delete(c));
  tx(c, { t: 'hello', host, name: hosts.find(h => h.id === host)?.name ?? host, build, now: NOW() });
  ws.on('message', raw => { const x = JSON.parse(String(raw)); if (x.t === 'ping') tx(c, { t: 'pong', at: x.at }); if (x.t === 'unsub') c.subs.delete(x.id); if (x.t === 'sub') { c.subs.set(x.id, x.ch); first(c, x.id, x.ch); } });
}
const tx = (c: Client, m: ServerMsg) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(m)); };
function first(c: Client, sub: string, ch: any) {
  if (ch.c === 'sessions') tx(c, { t: 'sessions', sessions: sessions.filter(x => x.host === c.host) });
  if (ch.c === 'host') tx(c, { t: 'host', info: hosts.find(h => h.id === c.host)! });
  if (ch.c === 'shells') tx(c, { t: 'shells', shells: shells.filter(x => x.host === c.host) });
  if (ch.c === 'update') tx(c, { t: 'update', state: updOf(c.host) });
  if (ch.c === 'transcript') tx(c, { t: 'transcript', id: sub, page: page(ch.agentId ? `${ch.sid}/${ch.agentId}` : ch.sid) });
  if (ch.c === 'agents') tx(c, { t: 'agents', id: sub, feed: feed(ch.sid) });
  if (ch.c === 'made') tx(c, { t: 'made', id: sub, feed: made(ch.sid) });
  if (ch.c === 'live') tx(c, { t: 'live', id: sub, live: live(ch.sid) });
}
const all = (kind: string) => { for (const c of clients) for (const [sid, ch] of c.subs) if (ch.c === kind) first(c, sid, ch); };
const push = (sid: string, kind: string) => { for (const c of clients) for (const [s, ch] of c.subs) if (ch.c === kind && ch.sid === sid) first(c, s, ch); };
let rev = 1;
function delta(key: string, upsert: Item[]) { rev++; const [sid, agentId] = key.split('/'); for (const c of clients) for (const [s, ch] of c.subs) if (ch.c === 'transcript' && ch.sid === sid && (ch.agentId ?? undefined) === agentId) tx(c, { t: 'delta', id: s, delta: { source: { sid: sid!, agentId }, rev, upsert } }); }
function add(sid: string, it: Item) { (items[sid] ??= []).push(it); delta(sid, [it]); push(sid, 'made'); }
function patch(sid: string, p: Partial<SessionSummary>) { sessions = sessions.map(x => (x.sid === sid ? { ...x, ...p, updatedAt: NOW() } : x)); all('sessions'); }
function stream(sid: string, text: string) { if (nextModel[sid]) { patch(sid, { model: nextModel[sid], models: [nextModel[sid]!] }); delete nextModel[sid]; } const s = sessions.find(x => x.sid === sid); const it = say(NOW(), '', s?.model ?? opus) as Extract<Item, { k: 'say' }>; patch(sid, { state: 'working' }); let i = 0; const t = setInterval(() => { i += 5; it.md = text.slice(0, i); if (!items[sid]!.includes(it)) items[sid]!.push(it); delta(sid, [{ ...it }]); if (i >= text.length) { clearInterval(t); patch(sid, { state: 'idle', line: text.split('.')[0]! }); } }, 90); }

function term(ws: WebSocket, kind: string, tid: string) {
  const prompt = kind === 'shell' ? '\x1b[32mada@desktop\x1b[0m:\x1b[34m~/dev\x1b[0m$ ' : '';
  const snap = kind === 'shell' ? `\x1b[2J\x1b[H${prompt}` : `\x1b[2J\x1b[H\r\n \x1b[38;5;209m▐▛███▛█\x1b[0m   Claude Code v2.1.330\r\n\x1b[38;5;209m▝▜██████▀\x1b[0m  Opus 5.5 · Claude Plan\r\n\x1b[38;5;209m ▝▝   ▝▝\x1b[0m   ~/dev/atlas-map\r\n\r\n\x1b[2m❯\x1b[0m Redraw the coast at zoom 12.\r\n\r\n⏺ Zoom 12 is four pieces of work.\r\n\r\n────────────────────────────────────────\r\n❯ `;
  ws.send(JSON.stringify({ t: 'size', cols: 100, rows: 30 })); ws.send(Buffer.from(snap));
  let line = '';
  ws.on('message', (d, bin) => { if (!bin) return; for (const ch of d.toString()) { if (ch === '\r') { ws.send(Buffer.from(kind === 'shell' ? `\r\n${line ? `fake: ${line}\r\n` : ''}${prompt}` : '\r\n⏺ ok\r\n❯ ')); if (line === 'exit') { ws.send(JSON.stringify({ t: 'exit', code: 0 })); const s = shells.find(x => x.id === tid); if (s) { s.alive = false; s.exitCode = 0; all('shells'); } } line = ''; } else if (ch === '\x7f') { if (line) { line = line.slice(0, -1); ws.send(Buffer.from('\b \b')); } } else { line += ch; ws.send(Buffer.from(ch)); } } });
}

/* -------------------------------------------------------------------- life */
if (!QUIET && !EMPTY) {
  setInterval(() => { for (const h of hosts) if (h.status === 'online') { const base = h.id === 'desktop' ? 58 : 24; h.cpuPct = Math.max(3, Math.min(97, (h.cpuPct ?? base) + (Math.random() - 0.5) * 14 + (base - (h.cpuPct ?? base)) * 0.2)); h.history = [...(h.history ?? []).slice(1), { t: NOW(), cpu: h.cpuPct, mem: 67 }]; } all('host'); }, 2000);
  let k = 0;
  setInterval(() => { // the coast session makes things
    k++;
    const list = items[COAST]!, run = list.findLast(x => x.k === 'tool' && x.status === 'running' && x.tool === 'Bash') as Extract<Item, { k: 'tool' }> | undefined;
    if (k % 3 === 1 && run) { Object.assign(run, { status: 'ok', durMs: NOW() - run.ts, outputHead: 'ok', media: k % 2 ? [media(`map.${(k * 40) % 360}`, `render-${k}.png`, 'written', NOW(), COAST)] : [] }); delta(COAST, [{ ...run }]); push(COAST, 'made'); }
    else if (k % 3 === 2) add(COAST, tool(NOW(), 'Edit', `${D}/src/render/layer${k}.c`, 'Updated', { diff: diff(`${D}/src/render/layer${k}.c`, k, 2) }));
    else add(COAST, tool(NOW(), 'Bash', `python3 tools/render_map.py --seed ${k}`, '', { status: 'running', durMs: undefined }));
    const a = agents[COAST]![12 + (k % 6)]!; a.line = `Drawing tile ${k}`; a.updatedAt = NOW(); if (k % 2) { a.made.images++; a.latestMedia = media(`map.${(k * 55) % 360}`, `tile-live-${k}.png`, 'written', NOW(), COAST, a.id); } push(COAST, 'agents');
    const tiles = `${COAST}/ag-tiles`; // and one of its agents, for whoever follows it
    if (k % 2) add(tiles, tool(NOW(), 'Write', `${D}/renders/coast-${k}.png`, 'ok', { media: [media(`map.${(k * 70) % 360}`, `coast-${k}.png`, 'written', NOW(), COAST, 'ag-tiles')] })); else add(tiles, say(NOW(), `Tile ${k} is drawn and its seam lines up with the road. Next is the **harbor**, where two edges still differ by a shade.`));
    if (k % 7 === 0) stream(COAST, 'The tiles line up now. Checking the seams on the harbor next, then packing the labels again with fewer sizes.');
  }, 4000);
}
server.listen(PORT, '127.0.0.1', () => console.log(`fake deck on http://127.0.0.1:${PORT} (token: fake)`));
