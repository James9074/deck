// Changing the field's text from code without losing undo, and finding the field of a session.

let busy = 0;
/** True while `edit` is at work, so listeners do not take it for typing. */
export const editing = (): boolean => busy > 0;

/**
 * Replace a range. Goes through the editing command when the field has focus, so Cmd+Z takes it back; by range otherwise.
 * Leaves the caret after the new text, or where `sel` says.
 */
export function edit(el: HTMLTextAreaElement, start: number, end: number, piece: string, sel?: readonly [number, number]): void {
  const text = piece.replace(/\r\n?/g, '\n');
  if (start === end && !text) { if (sel) el.setSelectionRange(sel[0], sel[1]); return; }
  busy++;
  try {
    const want = el.value.slice(0, start) + text + el.value.slice(end);
    if (el.ownerDocument.activeElement === el) {
      el.setSelectionRange(start, end);
      try { if (text) document.execCommand('insertText', false, text); else document.execCommand('delete'); } catch { /* not supported here */ }
    }
    if (el.value !== want) { // no focus, or the command is not available: exact, but not undoable
      el.value = want;
      el.setSelectionRange(start + text.length, start + text.length);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (sel) el.setSelectionRange(sel[0], sel[1]);
  } finally { busy--; }
}

/** Replace a range somewhere else in the text while the person keeps typing where they are. */
export function editAround(el: HTMLTextAreaElement, start: number, end: number, text: string): void {
  const delta = text.length - (end - start), move = (p: number): number => (p <= start ? p : p >= end ? p + delta : start + text.length);
  const sel: [number, number] = [move(el.selectionStart), move(el.selectionEnd)], top = el.scrollTop;
  edit(el, start, end, text, sel);
  el.scrollTop = top;
}

/* ------------------------------------------------------------- the fields */

/** A mounted field. `composing` is true during IME input, when the text must not be touched. */
export interface FieldHandle { el: HTMLTextAreaElement; composing(): boolean; whenIdle(fn: () => void): void }
const fields = new Map<string, FieldHandle>();
export function registerField(key: string, f: FieldHandle): () => void {
  fields.set(key, f);
  return () => { if (fields.get(key) === f) fields.delete(key); };
}
export const fieldOf = (key: string): FieldHandle | undefined => fields.get(key);

/** Put the caret in a session's message box. False when it has none on screen. */
export function focusComposer(host: string, sid: string): boolean {
  const el = fields.get(`${host}/${sid}`)?.el;
  if (!el || !el.getClientRects().length) return false;
  el.focus({ preventScroll: true });
  return true;
}

/* ------------------------------------------------------------ measurement */

let inner: number | undefined;
/**
 * iOS pads the text inside a textarea by a few pixels that no style can remove. The highlight layer has to match, so measure it once:
 * how much wider than its text must a field be before the text fits on one line?
 */
export function textareaInset(): number {
  if (inner !== undefined) return inner;
  inner = 0;
  if (typeof document === 'undefined') return 0;
  const css = 'position:fixed;left:-9999px;top:0;visibility:hidden;margin:0;border:0;padding:0;font:16px/20px monospace;letter-spacing:0;white-space:pre-wrap;overflow-wrap:anywhere;';
  const ruler = document.createElement('span'), box = document.createElement('textarea');
  ruler.style.cssText = `${css}white-space:pre;`;
  ruler.textContent = '0'.repeat(40);
  box.style.cssText = `${css}height:20px;min-height:0;overflow:hidden;resize:none;box-sizing:content-box;`;
  box.rows = 1; box.value = '0'.repeat(40); box.tabIndex = -1; box.setAttribute('aria-hidden', 'true');
  document.body.append(ruler, box);
  const w = Math.ceil(ruler.getBoundingClientRect().width);
  for (let extra = 0; extra <= 16; extra++) {
    box.style.width = `${w + extra}px`;
    if (box.scrollHeight < 30) { inner = extra <= 1 ? 0 : extra / 2; break; }
  }
  ruler.remove(); box.remove();
  return inner;
}

export { touchFirst } from '../lib/touch.ts';
