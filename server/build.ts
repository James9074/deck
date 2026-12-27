// What this process was built from. scripts/build.mjs writes dist/build.json; without one this is a working copy (dev mode).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROTOCOL } from '../shared/types.ts';
import type { BuildId } from '../shared/types.ts';

/** dist/build.json next to dist/server/main.js; from source (server/build.ts) the same step lands where no such file exists. */
export const BUILD_FILE = fileURLToPath(new URL('../build.json', import.meta.url));

export function readBuild(file: string = BUILD_FILE): BuildId {
  try {
    const b = JSON.parse(readFileSync(file, 'utf8')) as Partial<BuildId>;
    if (typeof b.sha === 'string' && b.sha && typeof b.client === 'string') {
      // The protocol compiled in is the one this server speaks, whatever the file says.
      return { sha: b.sha, builtAt: Number(b.builtAt) || 0, client: b.client, protocol: PROTOCOL };
    }
  } catch { /* not built */ }
  return { sha: 'dev', builtAt: Date.now(), client: 'dev', protocol: PROTOCOL, dev: true };
}
