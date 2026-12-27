// What a server says about itself, reduced to what this page can show. A server that is broken, or means harm, can spoil its own part of the
// page and nothing else: whose it is is decided by the connection it came through, and an entry that makes no sense is left out.

import type { BuildId, GpuInfo, HostInfo, HostSample, LivePrompt, LiveState, ModelRef, Needs, Quick, ServerMsg, SessionSummary, ShellInfo, TaskCount, TaskItem, UpdateState } from '@shared/types.ts';

type Any = Record<string, unknown>;
const obj = (v: unknown): Any | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Any : undefined);
const arr = (v: unknown): Any[] => (Array.isArray(v) ? v.filter(x => obj(x)) : []) as Any[];
const str = (v: unknown, or = ''): string => (typeof v === 'string' ? v : or);
const opt = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown, or = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : or);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
/** One line, and nothing that makes it read differently from what it is. */
const line = (v: unknown, or: string): string => str(v).replace(/[\p{Cc}\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || or;
function known<T extends object>(o: T): T { for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k]; return o; }

const STATES = new Set<unknown>(['needs', 'working', 'idle', 'done', 'failed', 'stopped']), KINDS = new Set<unknown>(['background', 'interactive', 'ended']);
const STATUS = new Set<unknown>(['online', 'offline', 'unauthorized']), UPDATES = new Set<unknown>(['idle', 'checking', 'building', 'ready', 'restarting', 'failed', 'unavailable']);

/** An id that every object has something under would be found where nothing is. */
export const usableId = (id: unknown): id is string => typeof id === 'string' && id !== '' && !(id in Object.prototype);

const model = (v: unknown): ModelRef | undefined => { const m = obj(v); return m && typeof m.id === 'string' ? { id: m.id, label: str(m.label, m.id) } : undefined; };
function needs(v: unknown): Needs | undefined {
  const n = obj(v);
  if (!n) return undefined;
  const questions = arr(n.questions).filter(q => typeof q.question === 'string').map(q => known({
    question: str(q.question), header: opt(q.header), multiSelect: q.multiSelect === true || undefined,
    options: arr(q.options).filter(o => typeof o.label === 'string').map(o => known({ label: str(o.label), description: opt(o.description) })),
  }));
  return { kind: n.kind === 'permission' || n.kind === 'question' ? n.kind : 'input', summary: str(n.summary), ...(questions.length ? { questions } : {}) };
}

const quick = (v: unknown): Quick | undefined => { const q = obj(v); return q && typeof q.text === 'string' && optNum(q.at) !== undefined ? { text: q.text, at: num(q.at), ...(q.kept === true ? { kept: true as const } : {}) } : undefined; };
function taskCount(v: unknown): TaskCount | undefined {
  const t = obj(v);
  return t && num(t.total) > 0 ? known<TaskCount>({ done: Math.min(num(t.done), num(t.total)), total: num(t.total), now: opt(t.now), doing: t.doing === true || undefined, rev: str(t.rev) }) : undefined;
}
export const cleanTasks = (v: unknown): TaskItem[] => arr(v).filter(x => usableId(x.id) && typeof x.text === 'string').map(x => known<TaskItem>({
  id: x.id as string, text: str(x.text), state: x.state === 'doing' || x.state === 'done' ? x.state : 'todo', more: opt(x.more), now: opt(x.now), by: opt(x.by), after: Array.isArray(x.after) ? x.after.filter(a => typeof a === 'string') : undefined,
}));

/** Null when it is no list at all: then what is known stays. */
export function cleanSessions(v: unknown, host: string): SessionSummary[] | null {
  if (!Array.isArray(v)) return null;
  const seen = new Set<unknown>();
  return arr(v).filter(x => usableId(x.sid) && !seen.has(x.sid) && seen.add(x.sid)).map(x => {
    const agents = obj(x.agents) ?? {}, workflows = obj(x.workflows) ?? {}, made = obj(x.made) ?? {};
    return known<SessionSummary>({
      ...(x as unknown as SessionSummary), host, sid: x.sid as string, shortId: opt(x.shortId),
      kind: KINDS.has(x.kind) ? x.kind as SessionSummary['kind'] : 'ended', state: STATES.has(x.state) ? x.state as SessionSummary['state'] : 'stopped',
      name: line(x.name, 'Session'), claudeName: typeof x.claudeName === 'string' && x.claudeName ? line(x.claudeName, 'Session') : undefined, cwd: str(x.cwd), startCwd: opt(x.startCwd), cwdDisplay: str(x.cwdDisplay, str(x.cwd)), branch: opt(x.branch), line: str(x.line),
      model: model(x.model), models: Array.isArray(x.models) ? x.models.map(model).filter(m => m !== undefined) : undefined, needs: needs(x.needs), effort: opt(x.effort), ultracode: x.ultracode === true || undefined, permissionMode: opt(x.permissionMode),
      startedAt: num(x.startedAt), updatedAt: num(x.updatedAt), saidAt: optNum(x.saidAt), contextPct: optNum(x.contextPct), contextTokens: optNum(x.contextTokens), contextSize: optNum(x.contextSize), via: x.via === 'openrouter' && x.local === true ? 'openrouter' : undefined, canSwap: x.canSwap === true || undefined, local: x.local === true || undefined, canRip: x.canRip === true || undefined,
      agents: { running: num(agents.running), failed: num(agents.failed), total: num(agents.total) }, workflows: { running: num(workflows.running), total: num(workflows.total) }, made: { images: num(made.images), files: num(made.files) },
      queued: num(x.queued), tasks: taskCount(x.tasks), quick: quick(x.quick), attachable: x.attachable === true, archivedAt: optNum(x.archivedAt), pinnedAt: optNum(x.pinnedAt), openedAt: optNum(x.openedAt), pid: optNum(x.pid), version: opt(x.version),
    });
  });
}

export function cleanShell(v: unknown, host: string): ShellInfo | null {
  const x = obj(v);
  if (!x || !usableId(x.id)) return null;
  return known<ShellInfo>({ id: x.id, host, cwd: str(x.cwd), title: str(x.title), startedAt: num(x.startedAt), alive: x.alive === true, exitCode: optNum(x.exitCode), cols: num(x.cols, 80), rows: num(x.rows, 24) });
}
export const cleanShells = (v: unknown, host: string): ShellInfo[] | null => (Array.isArray(v) ? v.map(x => cleanShell(x, host)).filter(x => x !== null) : null);

export function cleanHost(v: unknown, id: string): HostInfo | null {
  const h = obj(v);
  if (!h) return null;
  const mem = obj(h.mem), disk = obj(h.disk);
  return known<HostInfo>({
    ...(h as unknown as HostInfo), id, name: line(h.name, id), named: h.named === true || undefined, status: STATUS.has(h.status) ? h.status as HostInfo['status'] : 'online', lastSeen: optNum(h.lastSeen), error: opt(h.error),
    hostname: opt(h.hostname), os: opt(h.os), platform: opt(h.platform), cores: optNum(h.cores), load: Array.isArray(h.load) && h.load.length === 3 ? h.load.map(x => num(x)) as [number, number, number] : undefined,
    cpuPct: optNum(h.cpuPct), uptimeSec: optNum(h.uptimeSec), cliVersion: opt(h.cliVersion), latencyMs: optNum(h.latencyMs), home: opt(h.home),
    mem: mem && num(mem.total) > 0 ? { used: num(mem.used), total: num(mem.total) } : undefined,
    disk: disk && num(disk.total) > 0 ? { used: num(disk.used), total: num(disk.total), mount: str(disk.mount, '/') } : undefined,
    gpus: Array.isArray(h.gpus) ? arr(h.gpus).slice(0, 8).map(g => { const m = obj(g.mem); return known<GpuInfo>({ name: line(g.name, 'GPU'), pct: optNum(g.pct), mem: m && num(m.total) > 0 ? { used: num(m.used), total: num(m.total) } : undefined, temp: optNum(g.temp), watts: optNum(g.watts), maxWatts: optNum(g.maxWatts), driver: opt(g.driver) }); }) : undefined,
    history: Array.isArray(h.history) ? arr(h.history).map(x => known<HostSample>({ t: num(x.t), cpu: num(x.cpu), mem: num(x.mem), gpu: optNum(x.gpu), vram: optNum(x.vram) })) : undefined,
    sessions: Array.isArray(h.sessions) ? arr(h.sessions).map(x => ({ sid: str(x.sid), name: str(x.name), cpu: num(x.cpu), mem: num(x.mem) })) : undefined,
  });
}

export function cleanBuild(v: unknown): BuildId | null {
  const b = obj(v);
  return b && typeof b.sha === 'string' ? { sha: b.sha, builtAt: num(b.builtAt), client: str(b.client), protocol: num(b.protocol), ...(b.dev === true ? { dev: true } : {}) } : null;
}

export function cleanUpdate(v: unknown): UpdateState | null {
  const u = obj(v), current = cleanBuild(u?.current), a = obj(u?.available), r = obj(u?.rolledBack);
  return !u || !current ? null : known<UpdateState>({
    current, auto: u.auto === true, status: UPDATES.has(u.status) ? u.status as UpdateState['status'] : 'unavailable', error: opt(u.error), lastCheck: optNum(u.lastCheck), blockedBy: opt(u.blockedBy),
    available: a && typeof a.sha === 'string' ? { sha: a.sha, subject: str(a.subject), at: num(a.at), commits: num(a.commits) } : undefined,
    rolledBack: r && typeof r.sha === 'string' ? { sha: r.sha, reason: str(r.reason), at: num(r.at) } : undefined,
  });
}

function cleanLive(v: unknown): LiveState | null {
  const l = obj(v), box = obj(l?.box), p = obj(l?.prompt);
  if (!l || typeof l.sid !== 'string') return null;
  const prompt = p && typeof p.sig === 'string' ? {
    ...(p as unknown as LivePrompt), title: str(p.title), body: str(p.body), notes: Array.isArray(p.notes) ? p.notes.filter(n => typeof n === 'string') : [], needsTerminal: p.needsTerminal === true,
    options: arr(p.options).filter(o => typeof o.digit === 'string').map(o => ({ ...(o as unknown as LivePrompt['options'][number]), label: str(o.label) })),
  } : undefined;
  return known<LiveState>({
    ...(l as unknown as LiveState), attach: str(l.attach, 'off') as LiveState['attach'], error: opt(l.error), box: box ? { mode: box.mode === 'shell' ? 'shell' : 'message', draft: str(box.draft) } : undefined, prompt,
    modelName: opt(l.modelName), footer: opt(l.footer), nextPasteNumber: optNum(l.nextPasteNumber), viewers: num(l.viewers),
  });
}
const items = (v: unknown): Any[] => arr(v).filter(x => typeof x.id === 'string' && typeof x.k === 'string');

/** One message of a server's socket, or null when there is nothing in it to go by. */
export function cleanMessage(v: unknown, host: string): ServerMsg | null {
  const m = obj(v);
  switch (m?.t) {
    case 'hello': { const build = cleanBuild(m.build); return build && { t: 'hello', host, name: line(m.name, host), build, now: num(m.now) }; }
    case 'pong': return { t: 'pong', at: num(m.at) };
    case 'sessions': { const sessions = cleanSessions(m.sessions, host); return sessions && { t: 'sessions', sessions }; }
    case 'shells': { const shells = cleanShells(m.shells, host); return shells && { t: 'shells', shells }; }
    case 'host': { const info = cleanHost(m.info, host); return info && { t: 'host', info }; }
    case 'update': { const state = cleanUpdate(m.state); return state && { t: 'update', state }; }
    case 'error': return known<ServerMsg>({ t: 'error', id: opt(m.id), message: str(m.message) });
  }
  if (!m || typeof m.id !== 'string') return null;
  const id = m.id, page = obj(m.page), delta = obj(m.delta), feed = obj(m.feed);
  if (m.t === 'transcript' && page) return { t: 'transcript', id, page: { ...page, items: items(page.items), hasEarlier: page.hasEarlier === true, rev: num(page.rev) } } as unknown as ServerMsg;
  if (m.t === 'delta' && delta) return { t: 'delta', id, delta: { ...delta, rev: num(delta.rev), upsert: items(delta.upsert), ...(Array.isArray(delta.remove) ? { remove: delta.remove.filter(x => typeof x === 'string') } : {}) } } as unknown as ServerMsg;
  if (m.t === 'agents' && feed) return { t: 'agents', id, feed: { ...feed, agents: arr(feed.agents), workflows: arr(feed.workflows), commands: arr(feed.commands) } } as unknown as ServerMsg;
  if (m.t === 'made' && feed) return { t: 'made', id, feed: { ...feed, media: arr(feed.media), files: arr(feed.files) } } as unknown as ServerMsg;
  if (m.t === 'live') { const live = cleanLive(m.live); return live && { t: 'live', id, live }; }
  return null;
}
