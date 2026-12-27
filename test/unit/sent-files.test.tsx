import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { look } from '../../client/src/chat/found.ts';
import { ChatContext } from '../../client/src/chat/ctx.ts';
import { SentFiles } from '../../client/src/chat/sent.tsx';
import type { ToolItem } from '../../client/src/lib/transcript.ts';

const sent = (...files: [string, number][]): ToolItem => ({ k: 'tool', id: 't', ts: 1, tool: 'SendUserFile', title: 'Sent', arg: '', status: 'ok', files: files.map(f => f[0]), media: [], sent: { files: files.map(([path, bytes]) => ({ path, bytes })) } }) as unknown as ToolItem;
const draw = (item: ToolItem): string => renderToStaticMarkup(<ChatContext.Provider value={{ host: 'desktop', sid: 's', leafId: 'l', open: () => {}, terminal: () => {}, openAgent: () => {} }}><SentFiles item={item} /></ChatContext.Provider>);

describe('what Claude sent', () => {
  it('a video has a frame to play in, and is downloaded by its own link', () => {
    const html = draw(sent(['/w/tide one.mp4', 26_755_857]));
    expect(html).toContain('class="cx-pic cx-vid"');
    expect(html).toContain('MP4, 27 MB');
    expect(html).toMatch(/<a class="cx-pic-get" href="\/api\/h\/desktop\/fs\/raw\?path=[^"]*tide%20one\.mp4&amp;download=1" download="tide one\.mp4"/);
    expect(html).not.toContain('cx-file');
    expect(html).not.toContain('<video'); // nothing is asked for before it is near
  });
  it('other files beside it keep their cards, each once', () => {
    const html = draw(sent(['/w/a.mp4', 10], ['/w/b.zip', 10], ['/w/c.webm', 10], ['/w/a.mp4', 10]));
    expect(html.match(/cx-pic cx-vid/g)).toHaveLength(2);
    expect(html.match(/class="cx-file"/g)).toHaveLength(1);
  });
});

describe('whether a file is still there', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const says = (status: number, type: string, size?: number) => { vi.stubGlobal('fetch', async () => new Response(null, { status, headers: { 'content-type': type, ...(size === undefined ? {} : { 'content-length': String(size) }) } })); return look('desktop', '/w/a.mp4'); };
  it('only its own server says that it is gone', async () => {
    expect(await says(200, 'video/mp4', 5)).toEqual({ gone: false, bytes: 5 });
    expect(await says(404, 'application/json; charset=utf-8')).toEqual({ gone: true });
    expect(await says(403, 'application/json; charset=utf-8')).toEqual({ gone: false });
    for (const [status, type] of [[404, 'text/plain; charset=utf-8'], [502, 'text/plain'], [503, 'application/json; charset=utf-8']] as const) expect(await says(status, type), `${status} ${type}`).toBeUndefined();
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
    expect(await look('desktop', '/w/a.mp4')).toBeUndefined();
  });
});
