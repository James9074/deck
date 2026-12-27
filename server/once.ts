// What a request with an id of its own came to. A browser sends a request again by itself when a connection it has used before breaks before
// the answer, and the page asks again when the hub was away: what was asked for is done once, and each request gets what came of it.

import type { Router } from './services.ts';

export interface Once {
  /** `kind` and `id` name the request; without a usable id it is simply done. `keep`: whether the result stands for the same request later. */
  run<T>(kind: string, id: unknown, work: () => Promise<T>, keep?: (r: T) => boolean): Promise<T>;
  /** Whether it was asked for, and for how many ms this process has been remembering. */
  look(kind: string, id: string): { known: boolean; up: number };
}

const ID = /^[\w-]{8,100}$/;

export function createOnce(o: { keepMs?: number; most?: number } = {}): Once {
  const keepMs = o.keepMs ?? 10 * 60_000, most = o.most ?? 2000, since = performance.now();
  const all = new Map<string, { result: Promise<unknown>; until: number }>(); // oldest first; Infinity while it is being done
  function tidy(): void {
    const t = performance.now();
    for (const [k, x] of all) {
      if (x.until > t && all.size <= most) return;
      if (x.until !== Infinity) all.delete(k);
    }
  }
  return {
    run(kind, id, work, keep) {
      if (typeof id !== 'string' || !ID.test(id)) return work();
      const key = `${kind} ${id}`, had = all.get(key);
      if (had && had.until > performance.now()) return had.result as ReturnType<typeof work>;
      tidy();
      const result = (async () => work())(), entry = { result, until: Infinity };
      all.delete(key);
      all.set(key, entry);
      const stays = (): void => { entry.until = performance.now() + keepMs; };
      result.then(r => { if (keep && !keep(r)) { if (all.get(key) === entry) all.delete(key); } else stays(); }, stays);
      return result;
    },
    look(kind, id) {
      const x = all.get(`${kind} ${id}`);
      return { known: !!x && x.until > performance.now(), up: Math.round(performance.now() - since) };
    },
  };
}

/** A page that does not know what became of a request asks here before it sends it again. An older server has no such route. */
export function registerOnce(router: Router, once: Once): void {
  router.on('GET', 'once/:kind/:id', c => once.look(c.params.kind ?? '', c.params.id ?? ''));
}
