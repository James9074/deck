// A large file in pieces. What stands in front of a hub may give a request one minute to arrive (Traefik does), and a line may be cut: that
// costs a piece then, and not the file. What has arrived is on disk, so it goes on where it was, also after a restart of this server.
//
//   POST uploads/pieces/:id?at=<where>&size=<all of it>   x-file-name, bytes   -> { have }, and with the last piece { have, result }
//   GET  uploads/pieces/:id                                                    -> { have }

import { createReadStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { UploadResult } from '../shared/types.ts';
import { createOnce } from './once.ts';
import { HttpError } from './services.ts';
import type { Log, Router, Services } from './services.ts';
import type { UploadsModule } from './uploads.ts';

const ID = /^[\w-]{16,64}$/;
const FILE_MOST = 64 << 20, PIECE_MOST = 8 << 20; // a file: as in uploads.ts
const KEEP_MS = 86_400_000;

export function registerPieces(router: Router, { config, uploads }: Pick<Services, 'config' | 'uploads'>, log: Log, o: { idleMs?: number } = {}): void {
  const dir = join(config.dataDir, 'pieces'), idleMs = o.idleMs ?? 60_000;
  const saved = createOnce(), taking = new Map<string, { req: IncomingMessage; over: Promise<unknown> }>();
  const idOf = (id: string | undefined): string => { if (!id || !ID.test(id)) throw new HttpError(400, 'bad-request', 'The upload is not valid.'); return id; };
  const partOf = (id: string): string => join(dir, `${id}.part`);
  const sizeOf = (id: string): Promise<number> => fsp.stat(partOf(id)).then(s => s.size, () => 0);
  const whole = (v: string | null): number => (v && /^\d{1,12}$/.test(v) ? Number(v) : NaN);
  const nameOf = (req: IncomingMessage): string => { const raw = String(req.headers['x-file-name'] ?? ''); try { return decodeURIComponent(raw); } catch { return raw; } };

  async function tidy(): Promise<void> {
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      const st = await fsp.stat(join(dir, f)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > KEEP_MS) await fsp.rm(join(dir, f), { force: true }).catch(() => undefined);
    }
  }

  /** What of the body is new is added to what there is. Cut off in the middle, it has got as far as it has got. */
  async function take(req: IncomingMessage, id: string, at: number, size: number): Promise<number> {
    let have = await sizeOf(id), skip = have - at;
    if (skip < 0) { req.resume(); return have; } // something was lost here: it is sent from there
    const idle = setTimeout(() => req.destroy(), idleMs);
    const fh = await fsp.open(partOf(id), 'a', 0o600);
    try {
      for await (const chunk of req as AsyncIterable<Buffer>) {
        idle.refresh();
        const fresh = chunk.subarray(Math.min(skip, chunk.length));
        skip = Math.max(0, skip - chunk.length);
        if (have + fresh.length > size) throw new HttpError(400, 'bad-request', 'That is more than the file is said to hold.');
        for (let off = 0; off < fresh.length;) off += (await fh.write(fresh, off, fresh.length - off)).bytesWritten;
        have += fresh.length;
      }
    } catch (e) {
      if (e instanceof HttpError || !req.destroyed || req.readableEnded) throw e;
      throw new HttpError(400, 'aborted', 'The upload was cut off.');
    } finally { clearTimeout(idle); await fh.close(); }
    return have;
  }

  router.on('GET', 'uploads/pieces/:id', async c => ({ have: await sizeOf(idOf(c.params.id)) }));

  router.on('POST', 'uploads/pieces/:id', async c => {
    const { req } = c, id = idOf(c.params.id), at = whole(c.query.get('at')), size = whole(c.query.get('size')), name = nameOf(req);
    const save = (): Promise<UploadResult> => saved.run('file', id, async () => {
      try { return await (uploads as UploadsModule).saveStream(name, createReadStream(partOf(id))); } finally { await fsp.rm(partOf(id), { force: true }).catch(() => undefined); }
    });
    if (saved.look('file', id).known) { req.resume(); return { have: size, result: await save() }; } // its answer was lost
    if (!(at >= 0 && size > 0 && at <= size)) throw new HttpError(400, 'bad-request', 'The upload is not valid.');
    if (size > FILE_MOST || Number(req.headers['content-length'] ?? 0) > PIECE_MOST) throw new HttpError(413, 'too-large', `Files can be up to ${FILE_MOST >> 20} MB`);
    for (let before = taking.get(id); before; before = taking.get(id)) { before.req.destroy(); await before.over; } // the one who sent it has given it up
    let done: () => void = () => undefined;
    const mine = { req, over: new Promise<void>(r => { done = r; }) };
    taking.set(id, mine);
    try {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      if (!at) void tidy().catch(() => log.warn('old pieces of uploads could not be removed'));
      const have = await take(req, id, at, size);
      return have < size ? { have } : { have, result: await save() };
    } finally { if (taking.get(id) === mine) taking.delete(id); done(); }
  });
}
