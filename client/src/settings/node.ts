// One server's settings: loading, saving, and what was last known of a server that cannot be reached now.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NodeInfo, NodeSettings } from '@shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { hostOf, useDeck } from '../lib/store.ts';
import type { Mark } from './controls.tsx';

/* ------------------------------------------------------------- what it is */

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const words = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const opt = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function tidySettings(v: unknown): NodeSettings {
  const o = obj(v), s = obj(o.spawn);
  return {
    name: str(o.name), autoUpdate: o.autoUpdate === true, shell: str(o.shell), attachIdleSec: num(o.attachIdleSec, 90), versionsMb: num(o.versionsMb, 1000), uploadsDays: num(o.uploadsDays, 30), allowedHosts: words(o.allowedHosts),
    spawn: { model: opt(s.model), effort: opt(s.effort), permissionMode: opt(s.permissionMode), worktree: s.worktree === true },
  };
}
/** What a server answered, or what was kept of it, in the shape the page needs. Servers are updated one at a time, so parts may be missing. */
export function tidyNode(v: unknown): NodeInfo | null {
  const o = obj(v), a = obj(o.about), b = obj(a.build), h = obj(a.hub), t = obj(o.storage);
  if (!o.settings || !o.about) return null;
  return {
    settings: tidySettings(o.settings), defaults: tidySettings(o.defaults ?? o.settings),
    about: {
      hostId: str(a.hostId), build: { sha: str(b.sha), builtAt: num(b.builtAt), client: str(b.client), protocol: num(b.protocol), ...(b.dev ? { dev: true } : {}) }, bind: words(a.bind), port: num(a.port), dataDir: str(a.dataDir), configDir: str(a.configDir),
      claudeDir: str(a.claudeDir), claudeBin: str(a.claudeBin), cliVersion: opt(a.cliVersion), node: str(a.node), platform: str(a.platform), pid: num(a.pid), startedAt: num(a.startedAt), remote: opt(a.remote), launcher: a.launcher === true,
      ...(str(h.url) ? { hub: { url: str(h.url), status: (['online', 'connecting', 'refused'] as const).find(x => x === h.status) ?? 'off', error: opt(h.error) } } : {}),
    },
    storage: { versions: num(t.versions), thumbs: num(t.thumbs), uploads: num(t.uploads), releases: num(t.releases), total: num(t.total) },
    restartNeeded: words(o.restartNeeded), locked: words(o.locked),
  };
}

type Joined = NonNullable<NodeInfo['about']['hub']>;
export const hubName = (url: string): string => { try { return new URL(url).host; } catch { return url; } };
export const HUB_STATE: Record<Joined['status'], string> = { online: 'Connected', connecting: 'Connecting', refused: 'Turned away', off: 'Not connected' };

/* ------------------------------------------------- held by the environment */

/** Where the server reads each setting from when it is not its own to change (server/config.ts). */
const ENV: Record<string, string> = {
  name: 'DECK_HOST_NAME', allowedHosts: 'DECK_ALLOWED_HOSTS', autoUpdate: 'DECK_UPDATE', shell: 'DECK_SHELL', token: 'DECK_TOKEN', bind: 'DECK_BIND', port: 'DECK_PORT',
};
/** The variable that holds a setting, or null when it is free. The server lists the setting, or the variable itself. */
export function lockedBy(locked: readonly string[], key: string): string | null {
  for (const x of locked) {
    const env = /\bDECK_[A-Z_]+\b/.exec(x)?.[0], name = x.replace(/\W*\bDECK_[A-Z_]+\b\W*/, '').trim();
    if (name === key || (name && (key.startsWith(`${name}.`)))) return env ?? ENV[name] ?? 'an environment variable';
    if (!name && env && ENV[key] === env) return env;
  }
  return null;
}
export const lockNote = (locked: readonly string[], key: string): string | undefined => { const e = lockedBy(locked, key); return e ? `Held by ${e} on that machine. Change it there` : undefined; };

/** 90 seconds, 5 minutes, 1 hour */
export function plainTime(sec: number): string {
  const say = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
  if (sec < 120 && sec % 60) return say(sec, 'second');
  if (sec < 3600) return sec % 60 ? `${say(Math.floor(sec / 60), 'minute')} ${say(sec % 60, 'second')}` : say(sec / 60, 'minute');
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return m ? `${say(h, 'hour')} ${say(m, 'minute')}` : say(h, 'hour');
}
export const listensOn = (bind: readonly string[], port: number): string[] => bind.map(b => (b.includes(':') && !b.startsWith('[') ? `[${b}]:${port}` : `${b}:${port}`));

/* -------------------------------------------------------------- last known */

const KEY = 'deck.nodes.v1';
export interface Known { at: number; info: NodeInfo }
export function parseKnown(raw: string | null, host: string): Known | null {
  if (!raw) return null;
  try {
    const k = obj(obj(JSON.parse(raw))[host]), info = tidyNode(k.info);
    return info && num(k.at) > 0 ? { at: num(k.at), info } : null;
  } catch { return null; }
}
const readKnown = (host: string): Known | null => { try { return parseKnown(localStorage.getItem(KEY), host); } catch { return null; } };
function keep(host: string, info: NodeInfo): void {
  try { localStorage.setItem(KEY, JSON.stringify({ ...obj(JSON.parse(localStorage.getItem(KEY) ?? '{}')), [host]: { at: Date.now(), info } })); } catch { /* private window */ }
}

/* -------------------------------------------------------------------- live */

/** What is sent: null puts a setting back to the server's default, and a part (`spawn.model`, `allowedHosts.add`) leaves the rest to other browsers. */
type Sent = Record<string, unknown>;
export interface Node {
  info: NodeInfo | null; // with changes that are on their way, or that the server turned down and you may want to correct
  at: number; // when it was read; 0: never
  fresh: boolean; // the server has answered since this was opened: only then is there something to change
  named: boolean; // its name was chosen on this page
  error: string; // why it could not be read
  loading: boolean;
  marks: Record<string, Mark>;
  /** `patch` shows at once. What is sent instead, if not all of it. */
  save(key: string, patch: Partial<NodeSettings>, sent?: Sent): void;
  /** Anything else the server does that answers with its settings. */
  run(key: string, what: () => Promise<NodeInfo>): void;
  reload(): Promise<NodeInfo | null>;
}

const GONE_MS = 2500;

export function useNode(host: string, online: boolean): Node {
  const [st, set] = useState<{ info: NodeInfo | null; at: number; fresh: boolean; error: string; loading: boolean }>(() => { const k = readKnown(host); return { info: k?.info ?? null, at: k?.at ?? 0, fresh: false, error: '', loading: online }; });
  const [marks, setMarks] = useState<Record<string, Mark>>({});
  const [over, setOver] = useState<Partial<NodeSettings>>({}), [named, setNamed] = useState(false);
  const alive = useRef(true), chain = useRef<Promise<unknown>>(Promise.resolve()), waiting = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const took = useCallback((raw: unknown, renamed = false): NodeInfo => {
    const info = tidyNode(raw);
    if (!info) throw new ApiError(200, 'bad-answer', 'That server has no settings to show. Update it first');
    keep(host, info);
    const name = info.settings.name, d = useDeck.getState(), h = hostOf(d, host);
    if (name && h && h.name !== name && (renamed || h.self || h.info?.named)) d.patchHost(host, { name }); // the host tab. A name nobody chose may be another there
    if (alive.current) set({ info, at: Date.now(), fresh: true, error: '', loading: false });
    return info;
  }, [host]);

  const reload = useCallback(async (): Promise<NodeInfo | null> => {
    try { return took(await api.settings(host)); } catch (e) {
      const text = e instanceof ApiError && e.status === 404 ? 'That server has no settings to show. Update it first' : (e as Error).message;
      if (alive.current) set(s => ({ ...s, error: text, loading: false }));
      return null;
    }
  }, [host, took]);
  const build = useDeck(s => hostOf(s, host)?.build?.sha), auto = useDeck(s => hostOf(s, host)?.update?.auto), link = useDeck(s => hostOf(s, host)?.link.since);
  useEffect(() => { if (online) void reload(); }, [online, reload, build, auto, link]); // again when it comes back, was updated, or auto update was switched elsewhere

  const mark = useCallback((key: string, m: Mark | null) => { if (alive.current) setMarks(o => { const n = { ...o }; if (m) n[key] = m; else delete n[key]; return n; }); }, []);
  const go = useCallback((key: string, what: () => Promise<NodeInfo>, fail: (e: unknown) => void, done: () => void, renames = false) => {
    mark(key, { s: 'busy' });
    waiting.current++;
    chain.current = chain.current.then(async () => {
      try {
        took(await what(), renames);
        const ok: Mark = { s: 'ok' };
        mark(key, ok);
        done();
        setTimeout(() => { if (alive.current) setMarks(o => { if (o[key] !== ok) return o; const n = { ...o }; delete n[key]; return n; }); }, GONE_MS);
      } catch (e) { fail(e); }
      waiting.current--;
    });
  }, [mark, took]);

  const save = useCallback((key: string, patch: Partial<NodeSettings>, sent: Sent = patch) => {
    setOver(o => ({ ...o, ...patch }));
    if ('name' in patch) setNamed(sent.name !== null);
    const send = (v: Sent): Promise<NodeInfo> => api.saveSettings(host, v);
    const all = (): Promise<NodeInfo> => send(sent).catch((e: unknown) => { if (sent !== patch && e instanceof ApiError && e.status === 400 && e.message.startsWith('There is no setting')) return send(patch); throw e; }); // a server that takes no parts yet
    const clear = () => { if (alive.current) setOver(o => { const n: Raw = { ...o }; for (const k of Object.keys(patch)) if (n[k] === (patch as Raw)[k]) delete n[k]; return n as Partial<NodeSettings>; }); };
    go(key, all, e => {
      const field = e instanceof ApiError && e.field ? e.field : key, text = (e as Error).message;
      mark(key, null);
      mark(field, { s: 'bad', text });
      const typed = Object.values(patch).every(v => typeof v === 'string' || typeof v === 'number' || Array.isArray(v));
      if (!(e instanceof ApiError) || e.status !== 400 || !typed) clear(); // a switch goes back; words stay, to be corrected
      if (!alive.current) useDeck.getState().notify({ tone: 'bad', text: `Not saved: ${text}` });
    }, clear, 'name' in patch);
  }, [host, go, mark]);
  const run = useCallback((key: string, what: () => Promise<NodeInfo>) => go(key, what, e => mark(key, { s: 'bad', text: (e as Error).message }), () => {}), [go, mark]);

  const info = useMemo(() => (st.info ? { ...st.info, settings: { ...st.info.settings, ...over } } : null), [st.info, over]);
  return useMemo(() => ({ info, at: st.at, fresh: st.fresh, named, error: st.error, loading: st.loading, marks, save, run, reload }), [info, st, named, marks, save, run, reload]);
}
