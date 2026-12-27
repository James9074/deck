import type {
  SearchAround, SearchRequest, SearchResult, ActivitySpan, AgentsFeed, AnswerRequest, AnswerResult, Diff, DirListing, FileContent, HostInfo, HubInvite, HubNode, ItemDetail, LocalStatus, RouterStatus, MadeFeed, Me, NodeInfo, NodeSettings, SendRequest,
  SendResult, ShellInfo, SourceRef, SpawnOptions, SpawnRequest, SpawnResult, TranscriptPage, UpdateState, UploadResult, SessionTokens, SentFiles, TokenList, UsageLimits, WakeResult,
} from '@shared/types.ts';
import type { ClaudeList, MoveItem, MovePlan, MoveRequest, MoveState, MoveThere } from '@shared/move.ts';
import { cleanShell, cleanShells, cleanTasks } from './clean.ts';

export class ApiError extends Error {
  status: number; code: string; field?: string; // field: which part of what was sent is wrong
  constructor(status: number, code: string, message: string, field?: string) { super(message); this.status = status; this.code = code; this.field = field; }
}

let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void): void => { onUnauthorized = fn; };

async function ask<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', signal,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'Can’t reach the deck');
  }
  if (res.status === 401 && path !== '/api/login') onUnauthorized();
  const text = await res.text().catch(() => { throw new ApiError(0, 'network', 'Can’t reach the deck'); });
  let data: any = undefined;
  try { data = text ? JSON.parse(text) : undefined; } catch { /* not json */ }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? 'http', data?.message ?? `Request failed (${res.status})`, typeof data?.field === 'string' ? data.field : undefined);
  return data as T;
}

/* ---- a server that is away for a moment */

let soonBack: (host: string) => boolean = () => false;
/** Whether a server is there, or was a moment ago. Then what it did not take is asked of it again, and nobody has to know. */
export const setSoonBack = (fn: (host: string) => boolean): void => { soonBack = fn; };

/** It was not done: the server restarts, or an update of the hub has two of them running and this was not the one the server is connected to. */
const refused = (x: ApiError): boolean => x.status === 503 && (x.code === 'host-offline' || x.code === 'host-busy' || (x.code === 'restarting' && !/all the same/.test(x.message)));
const AGAIN = [150, 300, 500, 800], againIn = (n: number): number => AGAIN[n] ?? 1000;

/** Once more after a moment, for `patience` at most: what was certainly not done, and what may be asked twice. */
export async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, patience = 8000): Promise<T> {
  const host = /^\/api\/h\/([^/]+)\//.exec(path)?.[1], t0 = performance.now();
  for (let n = 0; ; n++) {
    try { return await ask<T>(method, path, body, signal); } catch (x) {
      if (!host || !(x instanceof ApiError) || !(refused(x) || (method === 'GET' && noAnswer(x))) || signal?.aborted || performance.now() - t0 > patience || !soonBack(decodeURIComponent(host))) throw x;
      await pause(againIn(n));
      if (signal?.aborted) throw (signal.reason as Error | undefined)?.name === 'AbortError' ? signal.reason : x;
    }
  }
}

/** An answer that is kept and drawn has at least these lists (`''`: is one). A server that is broken spoils nothing but itself. */
const has = <T>(...lists: string[]) => (v: T): T => {
  if (v && typeof v === 'object' && lists.every(n => Array.isArray(n ? (v as Record<string, unknown>)[n] : v))) return v;
  throw new ApiError(502, 'odd', 'That server gave an answer that makes no sense');
};

/* ---- done once, however often it is sent */

const newId = (): string => (crypto.randomUUID ? crypto.randomUUID() : `m${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const pause = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms); });
/** A proxy says 404 and 502 in its own words while there is nothing behind it. */
const noAnswer = (e: ApiError): boolean => e.status === 0 || e.status === 504 || (e.status === 502 && e.code !== 'host-unauthorized') || (e.status === 503 && e.code !== 'host-offline' && e.code !== 'host-busy') || (e.status === 404 && e.code === 'http');
const BACK_MS = 45_000;

/** Whether the server that was asked is there again, and remembers everything it was asked since then. An older one does not. */
async function remembers(host: string, kind: string, id: string, since: () => number): Promise<boolean> {
  for (let wait = 400, t0 = performance.now(); performance.now() - t0 < BACK_MS; wait = Math.min(4000, wait * 2)) {
    await pause(wait);
    try {
      const r = await ask<{ known: boolean; up: number }>('GET', h(host, `once/${kind}/${id}`), undefined, AbortSignal.timeout(8000));
      return r?.known === true || r?.up > since() + 2000;
    } catch (x) { if (!(x instanceof ApiError) || !(noAnswer(x) || x.status === 503)) return false; }
  }
  return false;
}
/** What a lost answer said is found out by sending the same once more: the server does it only if it has not. */
async function once<T>(host: string, kind: 'send' | 'now' | 'spawn' | 'shell', id: string, rest: string, body: object): Promise<T> {
  const wall = Date.now(), run = performance.now(), since = (): number => Math.max(Date.now() - wall, performance.now() - run); // one of them may stand still while the machine sleeps
  let doubt = false; // it may have arrived
  for (let tries = 0, n = 0; ;) {
    try { return await ask<T>('POST', h(host, rest), body); } catch (x) {
      if (!(x instanceof ApiError)) throw x;
      if (refused(x)) {
        const more = performance.now() - run < (kind === 'now' ? 4000 : 25_000) && soonBack(host); // "now" is about this turn
        if (more && !doubt) { await pause(againIn(n++)); continue; }
        if (more && await remembers(host, kind, id, since)) continue; // it may be away because it started anew, and then it does not know what it did
        if (!doubt) throw x;
      } else if (!noAnswer(x)) throw x;
      else { doubt = true; if (tries++ < 4 && await remembers(host, kind, id, since)) continue; }
      throw new ApiError(x.status, 'unknown', /all the same/.test(x.message) ? x.message : `${x.message.replace(/\.$/, '')}. It may have arrived all the same: look before you send it again`);
    }
  }
}
/** Messages nobody knows the end of. The same words to the same session again are the same message. */
const unknown = new Map<string, { id: string; at: number }>();
async function send(host: string, sid: string, r: SendRequest): Promise<SendResult> {
  const rest = `sessions/${e(sid)}/send`;
  if (r.now && !r.segments.length) { const id = newId(); return once(host, 'now', id, rest, { ...r, clientId: id }); }
  const key = JSON.stringify([host, sid, r.mode, r.segments]), was = unknown.get(key), id = was && Date.now() - was.at < 10 * 60_000 ? was.id : r.clientId;
  unknown.delete(key);
  try { return await once<SendResult>(host, 'send', id, rest, { ...r, clientId: id }); } catch (x) {
    if ((x as ApiError).code === 'unknown') unknown.set(key, { id, at: Date.now() });
    throw x;
  }
}

const h = (host: string, rest: string): string => `/api/h/${encodeURIComponent(host)}/${rest}`;
const e = encodeURIComponent;
const q = (o: Record<string, string | number | undefined>): string => {
  const s = Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${e(String(v))}`).join('&');
  return s ? `?${s}` : '';
};

export const api = {
  me: () => call<Me>('GET', '/api/me', undefined, AbortSignal.timeout(15_000)).then(m => (m?.authed ? has<Me>('hosts')(m) : m)),
  login: (token: string) => call<{ ok: boolean }>('POST', '/api/login', { token }),
  logout: () => call<{ ok: boolean }>('POST', '/api/logout', {}),
  hosts: () => call<HostInfo[]>('GET', '/api/hosts').then(has('')),

  nodes: () => call<HubNode[]>('GET', '/api/hub/nodes', undefined, AbortSignal.timeout(10_000)).then(has('')),
  /** `id`: for one server that is there already, to join again. Else for one that is not. */
  invite: (id?: string) => call<HubInvite>('POST', '/api/hub/invites', id ? { id } : {}),
  cancelInvite: (code: string) => call<unknown>('DELETE', `/api/hub/invites/${e(code)}`),
  renameNode: (id: string, name: string) => call<unknown>('POST', `/api/hub/nodes/${e(id)}`, { name }),
  /** The ids of all servers, first to last. What the hub has then. */
  orderNodes: (order: string[]) => call<HubNode[]>('POST', '/api/hub/nodes', { order }).then(has('')),
  removeNode: (id: string) => call<unknown>('DELETE', `/api/hub/nodes/${e(id)}`),

  page: (host: string, s: SourceRef, o: { before?: string; limit?: number } = {}) => call<TranscriptPage>('GET', h(host, `sessions/${e(s.sid)}/transcript${q({ agent: s.agentId, ...o })}`)).then(has('items')),
  item: (host: string, s: SourceRef, id: string, signal?: AbortSignal) => call<ItemDetail>('GET', h(host, `sessions/${e(s.sid)}/items/${e(id)}${q({ agent: s.agentId })}`), undefined, signal),
  agents: (host: string, sid: string) => call<AgentsFeed>('GET', h(host, `sessions/${e(sid)}/agents`)).then(has('agents', 'workflows')),
  made: (host: string, sid: string) => call<MadeFeed>('GET', h(host, `sessions/${e(sid)}/made`)).then(has('media', 'files')),
  changes: (host: string, sid: string) => call<Diff[]>('GET', h(host, `sessions/${e(sid)}/changes`)).then(has('')),
  activity: (host: string, sid: string) => call<ActivitySpan[]>('GET', h(host, `sessions/${e(sid)}/activity`)).then(has('')),

  send,
  answer: (host: string, sid: string, r: AnswerRequest) => call<AnswerResult>('POST', h(host, `sessions/${e(sid)}/answer`), r),
  names: (host: string, sid?: string, signal?: AbortSignal) => call<{ names: string[] }>('POST', h(host, 'voice/names'), sid ? { sid } : {}, signal).then(has('names')),
  clean: (host: string, r: { text: string; names: string[]; about: string }) => call<{ text: string }>('POST', h(host, 'voice/clean'), r),
  search: (host: string, r: SearchRequest, signal?: AbortSignal) => call<SearchResult>('POST', h(host, 'search'), r, signal).then(has('hits')),
  downloads: (host: string, signal?: AbortSignal) => call<SentFiles>('GET', h(host, 'downloads'), undefined, signal).then(has('files')),
  searchAround: (host: string, sid: string, id: string | undefined, signal?: AbortSignal) => call<SearchAround>('POST', h(host, 'search/around'), { sid, id }, signal).then(has('parts')),
  fork: (host: string, sid: string, at?: string) => call<{ ok: true; sid?: string; shortId: string }>('POST', h(host, `sessions/${e(sid)}/fork`), at ? { at } : {}),
  movePlan: (host: string, sid: string, signal?: AbortSignal) => call<MovePlan>('GET', h(host, `sessions/${e(sid)}/move/plan`), undefined, signal).then(has('items', 'running')),
  moveLook: (host: string, sid: string, paths: string[]) => call<MoveItem[]>('POST', h(host, `sessions/${e(sid)}/move/look`), { paths }).then(has('')),
  moveList: (host: string, sid: string) => call<{ state: 'none' | 'working' | 'needs' | 'unread' | 'done'; asked?: string /* which question it is about */; list?: ClaudeList }>('GET', h(host, `sessions/${e(sid)}/move/list`)),
  movePrepare: (r: { from: string; sid: string; to: string; items: string[]; paths: string[]; cwd?: string }, signal?: AbortSignal) => call<MoveThere>('POST', '/api/move/prepare', r, signal),
  move: (r: MoveRequest) => call<MoveState>('POST', '/api/move', r),
  moveState: (id: string) => call<MoveState>('GET', `/api/move/${e(id)}`, undefined, AbortSignal.timeout(10_000)),
  moveAgain: (id: string) => call<MoveState>('POST', `/api/move/${e(id)}/again`, {}),
  moveCancel: (id: string) => call<MoveState>('POST', `/api/move/${e(id)}/cancel`, {}),
  exportUrl: (host: string, sid: string, format: 'jsonl' | 'md') => h(host, `sessions/${e(sid)}/export?format=${format}`),
  rename: (host: string, sid: string, name: string) => call<{ ok: boolean; name: string; pending?: boolean }>('POST', h(host, `sessions/${e(sid)}/rename`), { name }),
  limits: (host: string, fresh = false) => call<UsageLimits>('GET', h(host, `limits${fresh ? '?fresh=1' : ''}`)).then(has('limits')),
  tokens: (host: string, days: number) => call<TokenList>('GET', h(host, `tokens?days=${days}`)).then(has('sessions')),
  sessionTokens: (host: string, sid: string) => call<SessionTokens>('GET', h(host, `sessions/${e(sid)}/tokens`)).then(has('models', 'days')),
  tasks: (host: string, sid: string) => call<{ tasks: unknown }>('GET', h(host, `sessions/${e(sid)}/tasks`)).then(has('tasks')).then(r => cleanTasks(r.tasks)),
  archive: (host: string, sid: string, archived: boolean) => call<{ ok: boolean; archivedAt?: number }>('POST', h(host, `sessions/${e(sid)}/archive`), { archived }),
  quick: (host: string, sid: string, kept: boolean) => call<{ ok: boolean }>('POST', h(host, `sessions/${e(sid)}/quick`), { kept }),
  pin: (host: string, sid: string, pinned: boolean) => call<{ ok: boolean; pinnedAt?: number }>('POST', h(host, `sessions/${e(sid)}/pin`), { pinned }),
  opened: (host: string, sid: string) => call<{ ok: boolean; openedAt: number }>('POST', h(host, `sessions/${e(sid)}/opened`), {}),
  interrupt: (host: string, sid: string) => call<{ ok: boolean; message?: string }>('POST', h(host, `sessions/${e(sid)}/interrupt`), {}, undefined, 3000),
  wake: (host: string, sid: string) => call<WakeResult>('POST', h(host, `sessions/${e(sid)}/wake`), { trust: true }),
  act: (host: string, sid: string, action: 'stop' | 'respawn' | 'background' | 'remove', o: { trust?: boolean } = {}) => call<{ ok: boolean; message?: string; error?: 'untrusted'; folder?: string }>('POST', h(host, `sessions/${e(sid)}/${action}`), o),

  localSwap: (host: string, model: string) => call<LocalStatus>('POST', h(host, 'local/swap'), { model }).then(has('models')),
  localStart: (host: string) => call<LocalStatus>('POST', h(host, 'local/start'), {}).then(has('models')),
  local: (host: string) => call<LocalStatus>('GET', h(host, 'local')).then(has('models')),
  openrouter: (host: string, fresh = false) => call<RouterStatus>('GET', h(host, `openrouter${fresh ? '?fresh=1' : ''}`)).then(has('models')),
  spawnOptions: (host: string) => call<SpawnOptions>('GET', h(host, 'spawn/options')).then(has('dirs', 'models', 'efforts', 'permissionModes')),
  spawn: (host: string, r: SpawnRequest) => { const clientId = newId(); return once<SpawnResult>(host, 'spawn', clientId, 'spawn', { ...r, clientId }); },

  list: (host: string, path: string, signal?: AbortSignal) => call<DirListing>('GET', h(host, `fs/list${q({ path })}`), undefined, signal).then(has('entries')),
  read: (host: string, path: string, signal?: AbortSignal) => call<FileContent>('GET', h(host, `fs/read${q({ path })}`), undefined, signal),
  find: (host: string, root: string, query: string, signal?: AbortSignal) => call<{ path: string; display: string }[]>('GET', h(host, `fs/find${q({ root, q: query })}`), undefined, signal).then(has('')),

  shells: (host: string) => call<unknown>('GET', h(host, 'shells')).then(v => cleanShells(v, host) ?? []),
  createShell: async (host: string, o: { cwd?: string; cols: number; rows: number }): Promise<ShellInfo> => {
    const clientId = newId(), s = cleanShell(await once(host, 'shell', clientId, 'shells', { ...o, clientId }), host);
    if (!s) throw new ApiError(502, 'odd', 'That server gave an answer that makes no sense');
    return s;
  },
  killShell: (host: string, id: string) => call<{ ok: boolean }>('DELETE', h(host, `shells/${e(id)}`)),

  update: (host: string) => call<UpdateState>('GET', h(host, 'update')),
  updateAct: (host: string, action: 'check' | 'apply' | 'auto-on' | 'auto-off') => call<UpdateState>('POST', h(host, 'update'), { action }),

  settings: (host: string, signal?: AbortSignal) => call<NodeInfo>('GET', h(host, 'settings'), undefined, signal),
  saveSettings: (host: string, patch: Record<string, unknown>) => call<NodeInfo>('POST', h(host, 'settings'), patch),
  clearStored: (host: string, what: 'versions' | 'thumbs' | 'uploads') => call<NodeInfo>('POST', h(host, 'settings/clear'), { what }),
  restart: (host: string) => call<{ ok: boolean }>('POST', h(host, 'restart'), {}),
  rotateToken: (host: string) => call<{ ok: boolean; token: string }>('POST', h(host, 'token/rotate'), {}),
};

export const mediaUrl = (host: string, id: string): string => h(host, `media/${e(id)}`);
export const thumbUrl = (host: string, id: string, w = 320): string => h(host, `media/${e(id)}/thumb?w=${w}`);
export const rawUrl = (host: string, path: string): string => h(host, `fs/raw${q({ path })}`);
export const fileThumbUrl = (host: string, path: string, w = 320): string => h(host, `fs/thumb${q({ path, w })}`);

/* ---- uploads */

interface Sent { status: number; data: { error?: string; message?: string; have?: number; result?: UploadResult } & Partial<UploadResult> | undefined }
const STALL_MS = 20_000, ANSWER_MS = 150_000; // an image may have to be converted before there is an answer
/** fetch cannot report upload progress, so XHR. Status 0: nothing came back, or nothing moved any more. */
function put(url: string, body: Blob, headers: Record<string, string>, onProgress?: (loaded: number) => void, signal?: AbortSignal, stallMs = 0): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    let timer: ReturnType<typeof setTimeout> | undefined, stalled = false;
    const expect = (ms: number): void => { clearTimeout(timer); if (stallMs) timer = setTimeout(() => { stalled = true; x.abort(); }, ms); };
    const stop = (): void => x.abort();
    const end = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', stop); };
    x.open('POST', url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    x.upload.onprogress = ev => { expect(stallMs); onProgress?.(ev.loaded); };
    x.upload.onload = () => expect(ANSWER_MS);
    x.onload = () => { end(); let data: Sent['data']; try { data = JSON.parse(x.responseText); } catch { /* not json */ } if (x.status === 401) onUnauthorized(); resolve({ status: x.status, data }); };
    x.onerror = () => { end(); resolve({ status: 0, data: undefined }); };
    x.onabort = () => { end(); if (stalled) resolve({ status: 0, data: undefined }); else reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    if (signal?.aborted) { x.onabort(new ProgressEvent('abort')); return; }
    signal?.addEventListener('abort', stop);
    expect(stallMs);
    x.send(body);
  });
}
const failed = (r: Sent): ApiError => (r.status ? new ApiError(r.status, r.data?.error ?? 'http', r.data?.message ?? 'Upload failed') : new ApiError(0, 'network', 'Upload failed: can’t reach the deck'));

async function whole(host: string, file: Blob, name: string, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<UploadResult> {
  for (let n = 0, t0 = performance.now(); ; n++) {
    const r = await put(h(host, 'uploads'), file, { 'x-file-name': e(name), 'content-type': file.type || 'application/octet-stream' }, n => onProgress?.(file.size ? n / file.size : 1), signal);
    if (r.status >= 200 && r.status < 300 && r.data?.path) return r.data as UploadResult;
    if (!passing(r) || performance.now() - t0 > 25_000 || !soonBack(host)) throw failed(r); // twice there does no harm
    await pause(againIn(n));
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  }
}

const SMALL = 512 << 10, PIECE_LEAST = 64 << 10, PIECE_MOST = 4 << 20, PIECE_SEC = 8, GIVE_UP_MS = 10 * 60_000;
/** What can be tried again: nothing came back, or something on the way says that it is not there right now. */
const passing = (r: Sent): boolean => [0, 408, 425, 429, 502, 503, 504].includes(r.status) || (r.status === 404 && !r.data);

/**
 * A large file goes in pieces that take a few seconds each, so that neither a cut nor a limit on how long one request may take (a proxy's
 * minute) costs more than a piece. It goes on by itself where the server has got to.
 */
export async function upload(host: string, file: Blob, name: string, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<UploadResult> {
  if (file.size <= SMALL) return whole(host, file, name, onProgress, signal);
  const rest = `uploads/pieces/${newId()}`, headers = { 'x-file-name': e(name), 'content-type': 'application/octet-stream' };
  let at = 0, size = SMALL / 2, most = 0, moved = Date.now();
  const show = (n: number): void => { most = Math.max(most, Math.min(1, n / file.size)); onProgress?.(most); };
  for (let fails = 0; ;) {
    const t0 = performance.now(), from = at;
    const r = await put(h(host, `${rest}${q({ at, size: file.size })}`), file.slice(at, at + size), headers, n => show(from + n), signal, STALL_MS), { have, result } = r.data ?? {};
    if (r.status === 200 && result) { onProgress?.(1); return result; }
    if (r.status === 200 && typeof have === 'number' && have !== at) {
      if (have > at) { fails = 0; moved = Date.now(); size = Math.round(Math.min(PIECE_MOST, 2 * size, Math.max(PIECE_LEAST, (have - at) / (performance.now() - t0) * 1000 * PIECE_SEC))); }
      at = Math.max(0, Math.min(file.size, have));
      continue;
    }
    if ((r.status === 404 || r.status === 405) && r.data) return whole(host, file, name, onProgress, signal); // a server from before
    if (r.status !== 200 && !passing(r)) throw failed(r);
    if (Date.now() - moved > GIVE_UP_MS) throw failed(r);
    size = Math.max(PIECE_LEAST, size >> 2);
    await pause(Math.min(6000, 400 * 2 ** fails++));
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    try { const x = await ask<{ have: number }>('GET', h(host, rest), undefined, AbortSignal.timeout(8000)); if (typeof x?.have === 'number') at = Math.max(0, Math.min(file.size, x.have)); } catch { /* it is asked with the next piece */ }
  }
}
