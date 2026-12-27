// The machines that joined this hub (docs/hub.md): invites, keys, and the connections the machines open.
//
// What is kept of a key is its digest, so nodes.json lets nobody in. A key that cannot be written down is never given out, and one that is
// taken away counts for nothing from that moment, whatever the disk says.

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { HostInfo, HubInvite, HubNode } from '../shared/types.ts';
import { Limiter, RateLimited, sameSecret } from './auth.ts';
import { HOP_HEADER } from './peers.ts';
import type { Peers } from './peers.ts';
import { refuseUpgrade } from './router.ts';
import { HttpError } from './services.ts';
import type { Config, Log, Unsub } from './services.ts';
import { BYE, MAX_MESSAGE, PROTOCOL, hubEnd } from './tunnel.ts';
import type { HubLink, LinkOptions } from './tunnel.ts';

export interface HubNodes {
  /** In the order that was chosen: one that joins comes last. */
  list(): HubNode[];
  /** A code for a machine that is new here, or for the one that is named to join again. */
  invite(id?: string): HubInvite;
  cancel(code: string): void;
  rename(id: string, name: string): Promise<void>;
  remove(id: string): void;
  /** In this order from now on. Those that are not named come after, as they were. */
  order(ids: readonly string[]): void;
  /** `from`: who a wrong code counts against. Throws HttpError. */
  join(body: unknown, from: string): { id: string; key: string };
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  onChange(cb: () => void): Unsub;
  stop(): Promise<void>;
}
export interface HubNodesOptions {
  now?: () => number;
  link?: Pick<LinkOptions, 'pingMs' | 'deadMs'> & { maxStreams?: number };
  limit?: { max: number; windowMs: number }; limitAll?: { max: number; windowMs: number };
  /** How often one machine may connect. */
  limitUp?: { max: number; windowMs: number };
  /** When to try again to write down what could not be written. */
  retryMs?: number;
  /** When what is only worth knowing, such as when a machine was last seen, is written down. */
  soonMs?: number;
}

/** `key`: digest, hex. `wish`: a name given while it was away, which it has not heard about. */
interface Row { id: string; name: string; key: string; joinedAt: number; keyAt?: number; lastSeen?: number; version?: string; wish?: string }
interface Up { link: HubLink; access: string; detach: Unsub; seen: boolean; boot: string }
/** The processes that connected under one id. `gone`: whose place another has taken, and when. `out`: the ones that are turned away for it. */
interface Boots { gone: Map<string, number>; out: Set<string>; at: number }

const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/; // as in config.ts
const ACCESS = /^[\x21-\x7e]{24,200}$/, BUILD = /^[\w.-]{1,80}$/;
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford: nothing that looks like something else
const VALID_MS = 10 * 60_000, OPEN_MAX = 5;
const TELL_MS = 10_000, TWINS_MS = 10 * 60_000;

const digest = (s: string): string => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
/** One line, nothing that makes it read differently from what it is. */
const cleanName = (v: unknown): string => (typeof v === 'string' ? [...v.replace(/[\p{Cc}\p{Cs}\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, ' ').normalize('NFC').replace(/\s+/g, ' ').trim()].slice(0, 80).join('').trim() : '');
/** Every object has something under such a name, and a page that keeps things by id would find it. */
const usable = (id: string): boolean => ID.test(id) && id !== 'self' && !(id in Object.prototype);
const fold = (s: string): string => s.normalize('NFKC').toLowerCase();
/** As a person may type it. */
const cleanCode = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 60).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1') : '');

export function createHubNodes(config: Pick<Config, 'dataDir'> & { origin?: string }, log: Log, peers: Peers, o: HubNodesOptions = {}): HubNodes {
  const now = o.now ?? Date.now, file = join(config.dataDir, 'nodes.json');
  const rows = new Map<string, Row>(), up = new Map<string, Up>(), invites = new Map<string, { until: number; id?: string }>(), boots = new Map<string, Boots>();
  const outdated = new Set<string>(), listeners = new Set<() => void>(), told = new Map<string, number>();
  const perAddress = new Limiter(o.limit ?? { max: 10, windowMs: VALID_MS }, now), everyone = new Limiter(o.limitAll ?? { max: 100, windowMs: VALID_MS }, now);
  const connects = new Limiter(o.limitUp ?? { max: 10, windowMs: 60_000 }, now);
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_MESSAGE });
  let closing = false, locked = false, retry: NodeJS.Timeout | undefined, soon: NodeJS.Timeout | undefined;

  /** Two that read the same would have someone type into the wrong one. */
  const taken = (name: string, id: string): boolean => [...rows.values()].some(r => r.id !== id && fold(r.name) === fold(name));
  const distinct = (name: string, id: string): string => (taken(name, id) ? `${name} (${id})` : name);

  /* ---------------------------------------------------------------- nodes.json */

  function load(): void {
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') setAside(`cannot be read (${(e as NodeJS.ErrnoException).code})`);
      return;
    }
    let all: unknown;
    try { all = record(JSON.parse(text)).nodes; } catch { /* below */ }
    if (!Array.isArray(all)) { setAside('is damaged'); return; }
    let lost = 0;
    for (const v of all) {
      const r = record(v), id = String(r.id), key = String(r.key);
      if (!usable(id) || !/^[0-9a-f]{64}$/.test(key) || rows.has(id)) { lost++; continue; }
      rows.set(id, {
        id, key, name: distinct(cleanName(r.name) || id, id), joinedAt: num(r.joinedAt) ?? now(),
        ...(num(r.keyAt) ? { keyAt: num(r.keyAt)! } : {}), ...(num(r.lastSeen) ? { lastSeen: num(r.lastSeen)! } : {}), ...(typeof r.version === 'string' && BUILD.test(r.version) ? { version: r.version } : {}), ...(cleanName(r.wish) ? { wish: cleanName(r.wish) } : {}),
      });
    }
    if (lost) log.error(`nodes.json: ${lost} of ${all.length} entries make no sense and are left out`);
  }
  /** Someone may want to get something out of it. While it cannot be moved, nothing is written over it. */
  function setAside(why: string): void {
    const aside = `${file}.damaged-${now()}`;
    try { renameSync(file, aside); log.error(`nodes.json ${why}: every machine has to join again. It is kept as ${aside}`); } catch (e) {
      locked = true;
      log.error(`nodes.json ${why} and cannot be moved away, so no machine can join`, e);
    }
  }
  function save(): boolean {
    clearTimeout(retry); clearTimeout(soon);
    soon = undefined;
    const tmp = `${file}.tmp`;
    try {
      if (locked) throw new Error('the damaged file is in the way');
      const fd = openSync(tmp, 'w', 0o600);
      try { fchmodSync(fd, 0o600); writeSync(fd, JSON.stringify({ nodes: [...rows.values()] }, null, 1) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, file);
      return true;
    } catch (e) {
      log.error('nodes.json not saved', e);
      try { rmSync(tmp, { force: true }); } catch { /* as bad */ }
      if (!closing && !locked) { retry = setTimeout(save, o.retryMs ?? 30_000); retry.unref(); }
      return false;
    }
  }
  function saveSoon(): void { if (!soon && !closing) { soon = setTimeout(save, o.soonMs ?? 60_000); soon.unref(); } }
  const changed = (): void => { for (const cb of [...listeners]) cb(); };

  load();
  for (const r of rows.values()) peers.know(r);

  /* ------------------------------------------------------------------- uplinks */

  function refuse(socket: Duplex, status: number, why: string, id = ''): void {
    const key = `${status} ${id}`;
    if (now() - (told.get(key) ?? -Infinity) > 60_000) { // one that is refused comes back, and so does whoever tries keys
      if (told.size > 200) told.clear();
      told.set(key, now());
      log.warn(`uplink refused: ${why}`, id ? { node: id, status } : { status });
    }
    refuseUpgrade(socket, status);
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => { /* it left */ });
    if (closing) { refuseUpgrade(socket, 503); return; }
    const one = (name: string): string => { const v = req.headers[name]; return typeof v === 'string' ? v : ''; };
    const key = digest(/^bearer\s+(\S+)$/i.exec(one('authorization'))?.[1] ?? ''), id = one('x-deck-node'), access = one('x-deck-access'), protocol = Number(one('x-deck-protocol') || NaN);
    let row: Row | undefined;
    for (const r of rows.values()) if (same(r.key, key)) row = r;
    if (!row) { refuse(socket, 401, 'unknown key'); return; }
    if (row.id !== id) { if (rows.has(id) || peers.has(id)) refuse(socket, 409, 'the id of another machine', row.id); else refuse(socket, 401, 'unknown id', row.id); return; }
    if (!Number.isInteger(protocol) || !ACCESS.test(access)) { refuse(socket, 400, 'not a deck', id); return; }
    if (protocol < PROTOCOL) { if (!outdated.has(id)) { outdated.add(id); changed(); } refuse(socket, 426, 'it needs an update', id); return; }
    if (protocol > PROTOCOL) { refuse(socket, 503, 'it is newer than this hub', id); return; }
    if (connects.blocked(id)) { refuse(socket, 429, 'it connects again and again', id); return; }
    connects.hit(id);
    const version = one('x-deck-build'), boot = /^[\w-]{8,64}$/.test(one('x-deck-boot')) ? one('x-deck-boot') : '';
    if (!mayBe(id, boot)) { refuse(socket, 409, 'another machine uses its id and key', id); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      const old = up.get(id), link = hubEnd(ws, socket, {
        ...o.link,
        onOver() {
          mine.detach();
          if (up.get(id) !== mine) return; // another has taken its place
          up.delete(id);
          row.lastSeen = now();
          if (!closing && rows.get(id) === row) { saveSoon(); changed(); }
        },
        onEnd(code, reason) { log.info('node disconnected', { node: id, code, reason }); },
      });
      const mine: Up = { link, access, boot, seen: false, detach: peers.attach({ id, name: row.name, token: access, connect: link.connect, heard: () => link.heard, seen: info => heard(row, mine, info) }) };
      up.set(id, mine);
      old?.link.end(BYE.replaced, 'replaced');
      outdated.delete(id);
      row.lastSeen = now();
      if (BUILD.test(version)) row.version = version;
      log.info('node connected', { node: id, ...(row.version ? { version: row.version } : {}), ...(old ? { instead: true } : {}) });
      saveSoon();
      changed();
    });
  }

  /**
   * A machine that was copied has the same id and key as the one it was copied from, and the two would take each other's place for ever.
   * One whose place was taken and that comes back all the same is not the same process started again: it was there first, and it stays.
   */
  function mayBe(id: string, boot: string): boolean {
    const b: Boots = boots.get(id) ?? { gone: new Map(), out: new Set(), at: -Infinity }, other = up.get(id)?.boot;
    if (!boot) return true; // from before they said
    for (const [x, at] of b.gone) if (now() - at > TWINS_MS) b.gone.delete(x);
    if (b.out.has(boot)) {
      if (up.has(id) || now() - b.at < TWINS_MS) { b.at = now(); return false; }
      b.out.delete(boot); // nobody else has used it for long
    }
    if (other && other !== boot) {
      if (b.gone.has(boot)) { b.out.add(other); b.at = now(); log.warn('two machines use the id and key of one', { node: id }); } else b.gone.set(other, now());
    }
    boots.set(id, b);
    return true;
  }

  function heard(row: Row, mine: Up, info: HostInfo): void {
    if (rows.get(row.id) !== row) return;
    row.lastSeen = now();
    if (row.wish) { void tell(row, mine, row.wish).catch((e: unknown) => log.warn(`${row.id} did not take its new name`, e)).then(() => { if (!row.wish && !closing) save(); }); return; }
    const said = info.named ? cleanName(info.name) : '', name = said && distinct(said, row.id), renamed = !!name && name !== row.name, first = !mine.seen;
    mine.seen = true;
    if (renamed) { row.name = name; save(); peers.know({ id: row.id, name }); }
    if (first || renamed) changed();
  }

  /** The machine's own settings keep its name. Throws what it says against it. */
  async function tell(row: Row, mine: Up, name: string): Promise<void> {
    const body = JSON.stringify({ name });
    const { status, json } = await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const q = request({
        host: 'localhost', defaultPort: 80, path: '/api/h/self/settings', method: 'POST', createConnection: () => mine.link.connect(),
        headers: { authorization: `Bearer ${mine.access}`, [HOP_HEADER]: '1', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      });
      const timer = setTimeout(() => q.destroy(new Error('no answer')), TELL_MS);
      q.once('close', () => { clearTimeout(timer); reject(new Error('closed without an answer')); });
      q.on('error', reject);
      q.once('response', res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > 1 << 20) q.destroy(new Error('answer too large')); else chunks.push(c); });
        res.on('error', reject);
        res.once('end', () => { let v: unknown; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* none */ } resolve({ status: res.statusCode ?? 0, json: record(v) }); });
      });
      q.end(body);
    }).catch(() => { throw new HttpError(503, 'host-offline', `${row.name} does not answer.`); });
    if (status === 200) delete row.wish;
    else if (status === 400) { delete row.wish; throw new HttpError(400, 'invalid', typeof json.message === 'string' ? json.message.slice(0, 300) : 'That name cannot be used.'); } else throw new HttpError(502, 'host-error', typeof json.message === 'string' ? json.message.slice(0, 300) : `${row.name} did not take the name.`);
  }

  /* ------------------------------------------------------------------- joining */

  const must = (id: string): Row => { const r = rows.get(id); if (!r) throw new HttpError(404, 'unknown-host', 'There is no such host.'); return r; };
  function tidy(): void { for (const [code, i] of invites) if (i.until <= now()) invites.delete(code); }

  return {
    list() {
      const seen = new Map(peers.list().map(h => [h.id, h]));
      return [...rows.values()].map(r => {
        const h = seen.get(r.id), online = h?.status === 'online', last = online ? now() : Math.max(r.lastSeen ?? 0, h?.lastSeen ?? 0);
        const twins = boots.get(r.id)?.out.size && now() - boots.get(r.id)!.at < TWINS_MS;
        const problem = outdated.has(r.id) ? 'It needs an update before it can connect.' : twins ? 'Two machines use this id. Join one of them again.' : up.has(r.id) ? h?.error : undefined;
        return { id: r.id, name: r.name, joinedAt: r.joinedAt, keyAt: r.keyAt ?? r.joinedAt, online, ...(last ? { lastSeen: last } : {}), ...(r.version ? { version: r.version } : {}), ...(h?.platform ? { platform: h.platform } : {}), ...(problem ? { problem } : {}) };
      });
    },

    invite(id) {
      if (id !== undefined) must(id);
      tidy();
      while (invites.size >= OPEN_MAX) invites.delete(invites.keys().next().value!); // the oldest: a page that was closed cannot cancel its own
      const code = Array.from({ length: 10 }, () => LETTERS[randomInt(32)]).join(''), madeAt = now(), expiresAt = madeAt + VALID_MS;
      invites.set(code, { until: expiresAt, ...(id === undefined ? {} : { id }) });
      return { code: `${code.slice(0, 5)}-${code.slice(5)}`, madeAt, expiresAt, hub: config.origin ?? '' };
    },
    cancel(code) { invites.delete(cleanCode(code)); },

    join(body, from) {
      const b = record(body);
      if (closing) throw new HttpError(503, 'restarting', 'The hub is restarting. Try again in a moment.');
      tidy();
      const given = cleanCode(b.code);
      let code: string | undefined;
      for (const c of invites.keys()) if (sameSecret(c, given)) code = c;
      if (!code) { // the right one is let in whatever others try: nobody gets to it by trying
        const wait = Math.max(perAddress.blocked(from), everyone.blocked('*'));
        if (wait) throw new RateLimited(wait);
        perAddress.hit(from); everyone.hit('*');
        log.warn('wrong code for joining', { from });
        throw new HttpError(403, 'bad-code', 'That code is not right, or its time is up. Get a new one on the hub.');
      }
      const id = typeof b.id === 'string' ? b.id : '', old = rows.get(id), only = invites.get(code)!.id;
      if (!usable(id)) throw new HttpError(400, 'bad-id', 'This server has an id that cannot be used. Set DECK_HOST_ID to lowercase letters, digits, - and _.');
      if (!old && peers.has(id)) throw new HttpError(409, 'id-taken', `The hub has another server called "${id}". Set DECK_HOST_ID to something else.`);
      // A code says that one more machine may come. Taking the place of one that is here is another thing to want.
      if (only !== undefined && only !== id) throw new HttpError(409, 'other-server', 'That code is for another server.');
      if (only === undefined && old) throw new HttpError(409, 'known', 'The hub has this server already. To join it again, get a code for it there: open the menu of its tab and pick Join again.');
      const key = randomBytes(32).toString('base64url');
      const row: Row = { id, name: old?.name ?? distinct(cleanName(b.name) || id, id), key: digest(key), joinedAt: old?.joinedAt ?? now(), ...(old ? { keyAt: now() } : {}), ...(old?.lastSeen ? { lastSeen: old.lastSeen } : {}), ...(old?.wish ? { wish: old.wish } : {}) };
      rows.set(id, row);
      if (!save()) {
        clearTimeout(retry);
        if (old) rows.set(id, old); else rows.delete(id);
        throw new HttpError(507, 'not-saved', 'The hub could not write this down. Look at its disk and try again: the code is still good.');
      }
      invites.delete(code);
      perAddress.clear(from);
      log.info('node joined', { node: id, from, ...(old ? { again: true } : {}) });
      up.get(id)?.link.end(BYE.removed, 'joined again');
      outdated.delete(id); boots.delete(id); connects.clear(id);
      peers.know(row);
      changed();
      return { id, key };
    },

    async rename(id, raw) {
      const row = must(id), name = cleanName(raw), mine = up.get(id);
      if (!name) throw new HttpError(400, 'invalid', 'The name cannot be empty.');
      if (taken(name, id)) throw new HttpError(400, 'invalid', 'Another server is called that.');
      if (mine) await tell(row, mine, name); else row.wish = name;
      if (rows.get(id) !== row) return; // removed meanwhile
      row.name = name;
      save();
      peers.know({ id, name });
      changed();
    },

    remove(id) {
      must(id);
      rows.delete(id);
      outdated.delete(id); boots.delete(id); connects.clear(id);
      up.get(id)?.link.end(BYE.removed, 'removed');
      peers.forget(id);
      log.info('node removed', { node: id });
      const saved = save();
      changed();
      if (!saved) throw new HttpError(507, 'not-saved', 'It is gone for now, but the hub could not write that down. It may come back when the hub restarts.');
    },

    order(ids) {
      const was = [...rows.values()], put = (list: Iterable<Row>): void => { const all = [...list]; rows.clear(); for (const r of all) rows.set(r.id, r); };
      put(new Set([...ids.flatMap(id => rows.get(id) ?? []), ...was]));
      if (!save()) {
        put(was); // the next try, which may have more to write down, writes these
        throw new HttpError(507, 'not-saved', 'The hub could not write this down. Look at its disk and try again.');
      }
      peers.order([...rows.keys()]);
      changed();
    },

    upgrade,
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },

    async stop() {
      if (closing) return;
      closing = true;
      clearTimeout(retry);
      invites.clear();
      const any = up.size, unsaved = !!soon;
      clearTimeout(soon);
      for (const u of [...up.values()]) u.link.end(BYE.restarting, 'restarting');
      if (rows.size && (any || unsaved)) save(); // when they were last seen
      if (any) await new Promise(r => { setTimeout(r, 150); }); // let the goodbyes out
    },
  };
}
