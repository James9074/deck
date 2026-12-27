import { describe, expect, it } from 'vitest';
import { movesFocus } from '../../client/src/lib/kbd.ts';

const at = (field: boolean) => ({ closest: () => (field ? {} : null) }) as unknown as EventTarget;
const key = (k: string, o: object = {}, field = false) => movesFocus({ key: k, metaKey: false, ctrlKey: false, altKey: false, target: at(field), ...o });

describe('focus rings', () => {
  it('come with moving by keyboard', () => { for (const k of ['Tab', 'ArrowDown', 'j', 'w']) expect(key(k), k).toBe(true); });
  it('do not come with Esc, Enter, shortcuts or other letters', () => { for (const k of ['Escape', 'Enter', ' ', 'f', 'i', ',']) expect(key(k), k).toBe(false); expect(key('k', { metaKey: true })).toBe(false); expect(key('Tab', { ctrlKey: true })).toBe(false); });
  it('do not come with typing; Tab leaves a field', () => { expect(key('j', {}, true)).toBe(false); expect(key('ArrowLeft', {}, true)).toBe(false); expect(key('Tab', {}, true)).toBe(true); });
});
