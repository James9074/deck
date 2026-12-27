// x asks whether the session in the focused pane goes to the archive; Enter is yes (dialogs/ArchiveDialog.tsx).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveNote } from '../../client/src/dialogs/ArchiveDialog.tsx';
import { closeOverlay, useOverlay } from '../../client/src/app/overlays.ts';
import { installKeys, SHORTCUTS } from '../../client/src/lib/keys.ts';
import { useDeck } from '../../client/src/lib/store.ts';

describe('x', () => {
  const was = useDeck.getState(), el = (field: string) => ({ closest: (q: string) => (field && q.includes(field) ? {} : null) });
  let down: (e: object) => void, stop: () => void, stopped = 0;
  const press = (o: object = {}, field = '') => { down({ key: 'x', target: el(field), preventDefault: () => { stopped++; }, ...o }); return useOverlay.getState().at; };
  const pane = (content: object | null) => useDeck.setState({ focused: () => ({ id: 'l1', content }) as any });
  beforeEach(() => {
    vi.stubGlobal('document', { activeElement: null });
    vi.stubGlobal('addEventListener', (_: string, f: (e: object) => void) => { down = f; });
    vi.stubGlobal('removeEventListener', () => undefined);
    useDeck.setState({ hosts: [{ id: 'mac', sessions: [{ host: 'mac', sid: 's1', name: 'one', state: 'done' }] }] as any });
    pane({ type: 'chat', host: 'mac', sid: 's1' });
    stopped = 0;
    stop = installKeys();
  });
  afterEach(() => { stop(); closeOverlay(); useDeck.setState(was, true); vi.unstubAllGlobals(); });

  it('asks about the session in the focused pane, also in its terminal view', () => {
    expect(press()).toEqual({ k: 'archive', host: 'mac', sid: 's1' });
    expect(stopped).toBe(1);
    closeOverlay();
    pane({ type: 'term', host: 'mac', sid: 's1' });
    expect(press()).toMatchObject({ k: 'archive', sid: 's1' });
  });
  it('is a letter in a field or a terminal, and with a modifier it is not this', () => {
    for (const f of ['textarea', 'input', '.xterm']) expect(press({}, f), f).toBe(null);
    for (const m of ['metaKey', 'ctrlKey', 'altKey']) expect(press({ [m]: true }), m).toBe(null);
    expect(stopped).toBe(0);
  });
  it('asks nothing where there is no session, nor over a dialog', () => {
    for (const c of [null, { type: 'shell', host: 'mac', id: 'a' }, { type: 'chat', host: 'mac', sid: 'gone' }]) { pane(c); expect(press()).toBe(null); }
    pane({ type: 'chat', host: 'mac', sid: 's1' });
    useOverlay.setState({ at: { k: 'keys' } });
    expect(press()).toEqual({ k: 'keys' });
  });
  it('is in the list of keys', () => { expect(SHORTCUTS.filter(([k]) => k === 'x')).toHaveLength(1); });
});

describe('what it says', () => {
  it('is true of the session as it is', () => {
    expect(archiveNote({ state: 'done' }, false)).toBe('It leaves the list. You find it under Archived.');
    expect(archiveNote({ state: 'working' }, false)).toMatch(/goes on working/);
    expect(archiveNote({ state: 'needs' }, false)).toMatch(/once it has it/); // isArchived in the store
    expect(archiveNote({ state: 'working' }, true)).toBe('It goes back to the list.');
  });
});
