import { describe, expect, it } from 'vitest';
import type { SentFile, SentFiles } from '../../shared/types.ts';
import { gather } from '../../client/src/dialogs/DownloadsDialog.tsx';

const f = (path: string, ts: number): SentFile => ({ path, ts, bytes: 1, sid: 's', itemId: 't', name: 'n', listed: true });
const by = new Map<string, SentFiles>([['desktop', { files: [f('/w/a.pdf', 5), f('/w/b.PNG', 2)] }], ['mac', { files: [f('/w/a.pdf', 4), f('/w/c.svg', 3)] }], ['left', { files: [f('/w/z.zip', 9)] }]]);
const names = (kind: 'all' | 'files' | 'pictures'): string[] => gather(by, ['desktop', 'mac', 'new'], kind).map(x => `${x.host}${x.path}`);

describe('downloads', () => {
  it('are of all machines together, the newest first, without one that was removed', () => expect(names('all')).toEqual(['desktop/w/a.pdf', 'mac/w/a.pdf', 'mac/w/c.svg', 'desktop/w/b.PNG']));
  it('are pictures, or not', () => { expect(names('pictures')).toEqual(['mac/w/c.svg', 'desktop/w/b.PNG']); expect(names('files')).toEqual(['desktop/w/a.pdf', 'mac/w/a.pdf']); });
});
