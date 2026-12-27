import { beforeEach, describe, expect, it, vi } from 'vitest';
import { adoptIds, joined } from '../../client/src/lib/adopt.ts';
import { encodeTarget, parseHash } from '../../client/src/lib/inspect.ts';
import { aliases, parsePlace, present } from '../../client/src/lib/nav.ts';
import * as L from '../../client/src/lib/layout.ts';
import { useDeck } from '../../client/src/lib/store.ts';

let kept: Record<string, string>;
beforeEach(() => {
  aliases.clear(); kept = {};
  const api: Record<string, unknown> = { getItem: (x: string) => kept[x] ?? null, setItem: (x: string, v: string) => { kept[x] = v; }, removeItem: (x: string) => { delete kept[x]; } };
  vi.stubGlobal('localStorage', new Proxy({}, { ownKeys: () => Object.keys(kept), getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }), get: (_t, k) => api[k as string] }));
});

describe('a server with a new id', () => {
  it('changes ids, and no words that happen to look the same', () => {
    const draft = JSON.stringify({ v: 1, at: 1, text: 'mac/x needs a title', shell: ['mac'], was: ['mac'] });
    kept = {
      'deck.ui.v1': JSON.stringify({ tab: 'all', layouts: { all: L.split('row', L.leaf({ type: 'file', host: 'mac', path: 'mac' }, 'p1'), L.leaf({ type: 'shell', host: 'desktop', id: 'mac' }, 'p2'), 0.5, 's') }, seen: { 'mac/s1': 5, 'macs/s': 1 } }),
      'deck.spawn.v1': JSON.stringify({ host: 'mac', draft: 'mac', name: 'mac/x', byHost: { mac: { cwd: 'mac', model: 'mac' } } }),
      'deck.shell.v1': '{"open":false,"share":null,"active":"mac/1"}', 'deck.nodes.v1': '{"mac":{"at":1,"info":{"about":{"hostId":"mac"}}}}', 'deck.draft.v1:mac/s1': draft,
    };
    adoptIds([{ id: 'mini', was: ['mac'] }, { id: 'desktop' }]);
    const ui = JSON.parse(kept['deck.ui.v1']!);
    expect(ui.layouts.all.a.content).toEqual({ type: 'file', host: 'mini', path: 'mac' });
    expect(ui.layouts.all.b.content).toEqual({ type: 'shell', host: 'desktop', id: 'mac' });
    expect(ui.seen).toEqual({ 'mini/s1': 5, 'macs/s': 1 });
    expect(JSON.parse(kept['deck.spawn.v1']!)).toEqual({ host: 'mini', draft: 'mac', name: 'mac/x', byHost: { mini: { cwd: 'mac', model: 'mac' } } });
    expect(JSON.parse(kept['deck.shell.v1']!).active).toBe('mini/1');
    expect(Object.keys(JSON.parse(kept['deck.nodes.v1']!))).toEqual(['mini']);
    expect(kept['deck.draft.v1:mini/s1']).toBe(draft);
  });
  it('never loses a draft to one that is there already', () => {
    const hour = { v: 1, at: 50, text: 'an hour of typing', files: [{ n: 1 }], pending: [{ id: 'p1' }], shell: ['make'] };
    kept = { 'deck.draft.v1:mini/s1': JSON.stringify({ v: 1, at: 90, text: '', files: [], pending: [{ id: 'p2' }], shell: ['ls'] }), 'deck.draft.v1:mac/s1': JSON.stringify(hour) };
    adoptIds([{ id: 'mini', was: ['mac'] }]);
    expect(Object.keys(kept)).toEqual(['deck.draft.v1:mini/s1']);
    expect(JSON.parse(kept['deck.draft.v1:mini/s1']!)).toEqual({ ...hour, at: 90, pending: [{ id: 'p2' }, { id: 'p1' }], shell: ['ls', 'make'] });
  });
  it('keeps both when both hold words', () => {
    const two = { 'deck.draft.v1:mini/s1': '{"v":1,"at":9,"text":"the new one"}', 'deck.draft.v1:mac/s1': '{"v":1,"at":8,"text":"the old one"}' };
    kept = { ...two };
    adoptIds([{ id: 'mini', was: ['mac'] }]);
    expect(kept).toEqual(two);
    expect(joined(two['deck.draft.v1:mini/s1'], two['deck.draft.v1:mini/s1'])).toContain('the new one');
    delete kept['deck.draft.v1:mini/s1']; // sent
    adoptIds([{ id: 'mini', was: ['mac'] }]);
    expect(kept).toEqual({ 'deck.draft.v1:mini/s1': two['deck.draft.v1:mac/s1'] });
  });
  it('takes panes, drafts and links along', () => {
    kept = { 'deck.ui.v1': JSON.stringify({ tab: 'mac', layouts: { mac: L.leaf({ type: 'chat', host: 'mac', sid: 's1' }, 'p1') }, focusBy: { mac: 'p1' }, seen: { 'mac/s1': 7 } }), 'deck.draft.v1:mac/s1': '{"text":"half a thought on mac"}', other: '"mac"' };
    adoptIds([{ id: 'mini', was: ['mac'] }, { id: 'desktop' }]);
    expect(useDeck.getState()).toMatchObject({ tab: 'mini', layouts: { mini: { content: { host: 'mini', sid: 's1' } } }, focusBy: { mini: 'p1' }, seen: { 'mini/s1': 7 } });
    expect(kept['deck.draft.v1:mini/s1']).toBe('{"text":"half a thought on mac"}');
    expect(kept['deck.draft.v1:mac/s1']).toBeUndefined();
    expect(kept.other).toBe('"mac"');
    expect(parsePlace('#/(mac/s1,desktop/s2)&tab=mac')).toMatchObject({ tab: 'mini', layout: { a: { content: { host: 'mini' } }, b: { content: { host: 'desktop' } } } });
  });
  it('does nothing without one, or when another server has that id now', () => {
    kept = { 'deck.ui.v1': '{"tab":"mac"}' };
    adoptIds([{ id: 'mini' }]);
    adoptIds([{ id: 'mini', was: ['mac'] }, { id: 'mac' }]);
    expect(kept['deck.ui.v1']).toBe('{"tab":"mac"}');
  });
  it('a detail and an address follow it, and what is not there opens under all', () => {
    adoptIds([{ id: 'mini', was: ['mac'] }]);
    expect(parseHash(`#i=${encodeURIComponent(['p1', 'mac', 's1', encodeTarget({ k: 'agents' })].join('~'))}`)).toMatchObject({ host: 'mini', sid: 's1' });
    expect([...present]).toEqual(['mini']);
  });
});
