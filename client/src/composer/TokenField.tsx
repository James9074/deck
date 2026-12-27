// The message box: a plain textarea, with a layer behind it that tints the tokens. The textarea owns its text, so undo, IME, autocorrect
// and dictation work as everywhere else; the draft follows it.

import { memo, useEffect, useLayoutEffect, useMemo, useRef, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';
import { composerMode, findTokens, isLongPaste, tokenDeletion } from '@shared/composer.ts';
import { draftOf, keyOf, updateDraft, type Draft, type DraftAttachment } from '../lib/drafts.ts';
import { edit, editing, registerField, textareaInset } from './edit.ts';
import { clipKind, lead, onlyImage, shown } from './model.ts';
import { addFiles, addHtmlImage, addPaste } from './uploads.ts';

interface Props {
  host: string; sid: string; draft: Draft; label: string; placeholder: string; readOnly?: boolean; first?: boolean; enterKey?: 'go' | 'search' /* what a keyboard on the screen calls Enter */; describedBy?: string; listId?: string; activeId?: string;
  onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): void;
  onCaret(caret: number): void; // position in the text as shown
  onFocus?(): void; onBlur?(): void;
}

export const TokenField = memo(function TokenField(p: Props) {
  const { host, sid, draft } = p, key = keyOf(host, sid);
  const el = useRef<HTMLTextAreaElement>(null), layer = useRef<HTMLDivElement>(null);
  const composing = useRef(false), after = useRef<(() => void)[]>([]), rev = useRef(-1), down = useRef(false), want = useRef<number | null>(null);
  const cb = useRef(p); cb.current = p;
  const was = useRef(''); // the text before this input
  const shell = composerMode(draft.text) === 'shell';
  const value = shown(draft.text);

  const sync = () => { const t = el.current, l = layer.current; if (t && l) l.style.transform = t.scrollTop ? `translateY(${-t.scrollTop}px)` : ''; };
  const attachments = (): readonly DraftAttachment[] => draftOf(host, sid).attachments;

  /** A keyboard's own clipboard puts text in as if it was typed. What came in one piece and is as long as a long paste is one. */
  const inserted = (e: InputEvent): boolean => {
    const t = el.current!, before = was.current;
    was.current = t.value;
    if (editing() || e.isComposing || composing.current || !/^insert(Text|FromPaste|ReplacementText|CompositionText)$/.test(e.inputType) || composerMode(draftOf(host, sid).text) === 'shell') return false;
    const part = insertedPart(before, t.value, t.selectionStart);
    if (!part || !isLongPaste(part.text)) return false;
    take();
    t.setSelectionRange(part.start, part.start + part.text.length);
    addPaste(host, sid, part.text);
    return true;
  };

  /** The field changed: the draft follows. A leading "!" moves out of the text and into the mode. */
  const take = () => {
    const t = el.current!;
    const isShell = composerMode(draftOf(host, sid).text) === 'shell';
    let v = t.value, caret = t.selectionStart;
    want.current = null;
    if (!isShell && v.startsWith('!')) {
      if (composing.current) return; // not while the IME still owns the text
      t.setRangeText('', 0, 1, 'preserve');
      v = t.value; caret = Math.max(0, caret - 1);
      t.setSelectionRange(caret, caret);
      updateDraft(host, sid, () => ({ text: `!${v}`, caret: caret + 1 }));
    } else updateDraft(host, sid, () => ({ text: (isShell ? '!' : '') + v, caret: caret + (isShell ? 1 : 0) }));
    cb.current.onCaret(caret);
  };
  const enterShell = (rest: string, caret: number) => { updateDraft(host, sid, () => ({ text: `!${rest}`, caret: caret + 1 })); cb.current.onCaret(caret); };
  const leaveShell = () => { const v = el.current!.value; updateDraft(host, sid, () => ({ text: v.replace(/^!+/, ''), caret: 0 })); if (v.startsWith('!')) { el.current!.value = v.replace(/^!+/, ''); } cb.current.onCaret(0); };

  // text written from outside: a restored draft, a cleared one, an image added from the viewer
  useLayoutEffect(() => {
    if (rev.current === draft.rev) return;
    const first = rev.current === -1, t = el.current!;
    rev.current = draft.rev;
    if (!first && t.value === value) return;
    const at = Math.max(0, Math.min(value.length, draft.caret - lead(draft.text)));
    t.value = value; was.current = value;
    if (document.activeElement === t) t.setSelectionRange(at, at); else want.current = at; // Safari would take the focus for it
    if (first) t.scrollTop = t.scrollHeight;
    sync();
    cb.current.onCaret(at);
  }, [draft.rev, value, draft.caret, draft.text]);
  useLayoutEffect(sync);
  useLayoutEffect(() => { const t = el.current!; if (document.activeElement === t && t.scrollHeight > t.clientHeight + 1) { reveal(t, layer.current!); sync(); } }, [value]);

  useEffect(() => {
    const t = el.current!;
    const off = registerField(key, {
      el: t, composing: () => composing.current,
      whenIdle: fn => { if (composing.current) after.current.push(fn); else fn(); },
    });
    const before = (e: InputEvent) => {
      if (editing() || e.isComposing || composing.current) return;
      const a = t.selectionStart, b = t.selectionEnd, isShell = composerMode(draftOf(host, sid).text) === 'shell';
      if (e.inputType === 'insertText' && e.data === '!' && a === 0 && !isShell) { // the box turns blue on this keystroke
        e.preventDefault();
        if (b > 0) edit(t, 0, b, '');
        enterShell(t.value, 0);
        return;
      }
      const back = /^delete(Content|Word|SoftLine|HardLine)Backward$/.test(e.inputType), fwd = /^delete(Content|Word)Forward$/.test(e.inputType);
      if (back && isShell && a === 0 && b === 0) { e.preventDefault(); leaveShell(); return; }
      if (back || fwd || e.inputType === 'deleteByCut') {
        const cut = e.inputType === 'deleteByCut', r = tokenDeletion(t.value, a, b, fwd ? 'Delete' : 'Backspace', attachments());
        if (r && !cut && !/Line/.test(e.inputType)) { e.preventDefault(); edit(t, r[0], r[1], ''); return; }
        if (r && cut) t.setSelectionRange(r[0], r[1]);
        return;
      }
      if (e.inputType === 'insertText' && e.data && a !== b) { // typing over part of a token replaces all of it
        const r = tokenDeletion(t.value, a, b, 'Backspace', attachments());
        if (r) { e.preventDefault(); edit(t, r[0], r[1], e.data); }
      }
    };
    t.addEventListener('beforeinput', before);
    const up = () => { if (down.current) { down.current = false; snap(); } };
    addEventListener('pointerup', up); addEventListener('pointercancel', up);
    return () => { off(); t.removeEventListener('beforeinput', before); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); };
  }, [key]);

  /** The caret never rests inside a token. */
  const snap = (dir?: -1 | 1) => {
    const t = el.current;
    if (!t || composing.current || t.selectionStart !== t.selectionEnd) return;
    const c = t.selectionStart, k = findTokens(t.value, attachments()).find(x => x.attachment && c > x.start && c < x.end);
    if (k) { const to = dir === -1 ? k.start : dir === 1 ? k.end : c - k.start < k.end - c ? k.start : k.end; t.setSelectionRange(to, to); }
    moved();
  };
  const moved = () => {
    const t = el.current!;
    const d = draftOf(host, sid), c = t.selectionStart;
    if (d.caret !== c + lead(d.text)) updateDraft(host, sid, () => ({ caret: c + lead(d.text) }));
    cb.current.onCaret(c);
  };

  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const t = el.current!;
    if (e.key === 'Backspace' && shell && t.selectionStart === 0 && t.selectionEnd === 0 && !e.nativeEvent.isComposing) { e.preventDefault(); leaveShell(); return; }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && t.selectionStart === t.selectionEnd) {
      const c = t.selectionStart, right = e.key === 'ArrowRight', k = findTokens(t.value, attachments()).find(x => x.attachment && (right ? x.start === c : x.end === c));
      if (k) { e.preventDefault(); const to = right ? k.end : k.start; t.setSelectionRange(to, to); moved(); return; }
    }
    p.onKeyDown(e);
  };

  const paste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData, text = dt.getData('text/plain'), html = dt.getData('text/html');
    const files = [...dt.files];
    if (!files.length) for (const it of dt.items) if (it.kind === 'file') { const f = it.getAsFile(); if (f) files.push(f); }
    const t = el.current!;
    switch (clipKind({ files, text, html })) {
      case 'files': e.preventDefault(); addFiles(host, sid, named(files)); return;
      case 'image-html': { const img = onlyImage(html); if (img) { e.preventDefault(); void addHtmlImage(host, sid, img, s => edit(t, t.selectionStart, t.selectionEnd, s)); } return; }
      case 'text': break;
      default: return;
    }
    const isShell = composerMode(draftOf(host, sid).text) === 'shell';
    const a = t.selectionStart, b = t.selectionEnd, r = a === b ? null : tokenDeletion(t.value, a, b, 'Backspace', attachments());
    if (r) t.setSelectionRange(r[0], r[1]);
    if (!isShell && isLongPaste(text)) { e.preventDefault(); addPaste(host, sid, text); return; }
    if (!isShell && t.selectionStart === 0 && text.startsWith('!')) { e.preventDefault(); edit(t, 0, t.selectionEnd, ''); enterShell(t.value, 0); edit(t, 0, 0, text.slice(1)); }
  };

  const parts = useMemo(() => layerParts(value, draft.attachments), [value, draft.attachments]);
  return (
    <div className="cf" style={{ ['--ti' as string]: `${textareaInset()}px` }}>
      <div className="cf-l" aria-hidden="true"><div ref={layer}>{parts}{'​'}</div></div>
      <textarea ref={el} rows={1} defaultValue="" data-first={p.first || undefined} enterKeyHint={p.enterKey} aria-label={p.label} placeholder={p.placeholder} readOnly={p.readOnly} aria-describedby={p.describedBy} aria-autocomplete="list" aria-controls={p.listId} aria-activedescendant={p.activeId}
        autoComplete="off" autoCorrect={shell ? 'off' : 'on'} autoCapitalize={shell ? 'none' : 'sentences'} spellCheck={!shell} data-gramm="false"
        onInput={e => { if (!inserted(e.nativeEvent as InputEvent)) take(); was.current = el.current!.value; sync(); }} onScroll={sync} onPaste={paste} onKeyDown={keyDown}
        onKeyUp={e => { if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') snap(e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1); }}
        onPointerDown={() => { down.current = true; }} onSelect={() => { if (!down.current && want.current === null) moved(); }}
        onFocus={() => { const at = want.current; want.current = null; if (at !== null && !down.current) el.current!.setSelectionRange(at, at); p.onFocus?.(); }} onBlur={p.onBlur}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; take(); sync(); const q = after.current.splice(0); if (q.length) setTimeout(() => q.forEach(f => f())); }} />
    </div>
  );
});

/** What one input put in, when all it did was to put something in: it ends at the caret. */
export function insertedPart(before: string, now: string, caret: number): { start: number; text: string } | undefined {
  const tail = now.slice(caret);
  if (!before.endsWith(tail) || now.length <= before.length) return undefined;
  const head = before.slice(0, before.length - tail.length), all = now.slice(0, caret);
  return all.startsWith(head) ? { start: head.length, text: all.slice(head.length) } : undefined;
}

/** Keep the caret in view. The browser does it for typing, but not for text put in by code, nor after the field has grown. */
function reveal(t: HTMLTextAreaElement, layer: HTMLElement): void {
  if (t.selectionStart !== t.selectionEnd) return;
  let left = t.selectionEnd;
  const walk = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT), r = document.createRange();
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    if (left > n.length) { left -= n.length; continue; }
    r.setStart(n, left); r.setEnd(n, Math.min(n.length, left + 1));
    if (left === n.length) { const next = walk.nextNode() as Text | null; if (next) { r.setStart(next, 0); r.setEnd(next, Math.min(1, next.length)); } }
    const box = r.getClientRects()[0];
    if (!box) return;
    const y = box.top - layer.getBoundingClientRect().top;
    if (y < t.scrollTop + 2) t.scrollTop = Math.max(0, y - 2); else if (y + box.height > t.scrollTop + t.clientHeight - 2) t.scrollTop = y + box.height - t.clientHeight + 4;
    return;
  }
}

/** Clipboard pictures all arrive as image.png: give several of them names that differ. */
function named(files: File[]): File[] {
  const seen = new Map<string, number>();
  return files.map(f => {
    const n = (seen.get(f.name) ?? 0) + 1;
    seen.set(f.name, n);
    return n === 1 ? f : new File([f], f.name.replace(/(\.\w+)?$/, `-${n}$1`), { type: f.type });
  });
}

function layerParts(text: string, attachments: readonly DraftAttachment[]): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const t of findTokens(text, attachments)) {
    const a = t.attachment as DraftAttachment | undefined;
    if (!a) continue;
    out.push(text.slice(at, t.start), <mark key={t.start} className={`tk tk-${a.kind} is-${a.status}${a.status === 'uploading' ? ' guess' : ''}`}>{t.raw}</mark>);
    at = t.end;
  }
  out.push(text.slice(at));
  return out;
}
