// Makes the deck's own stylesheets follow the interface size: every px length becomes calc(Npx * var(--u)) at build time, so the source
// stays readable and one variable moves the whole app. client/src/lib/prefs.ts sets the variables.
//
//   --u       lengths. Never below 1 on a touch screen: what a finger has to hit stays 44 px.
//   --k-type  fonts, on top of --u. Below 1 only on a touch screen, so a smaller interface there means smaller type.
//   --k-chat  fonts of the conversation and the message box
//   --k-code  fonts of code, diffs and command output. A terminal has a size of its own
//   --field   what a field's font never goes below: 16px on touch screens and phones, which zoom in on anything smaller; else 0
//
// Left alone: hairlines (1.5px and below), border and outline widths up to 3px, media and container conditions, url(), env(), strings.

import type { ChildNode, Container, Document, Plugin, Rule } from 'postcss';

const HAIRLINE = 1.5, EDGE = 3;
/** Widths that stay crisp: the line itself, and the offset that keeps an outline on it. */
const EDGES = /^(?:border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-width)?|outline(?:-width|-offset)?)$/;
/** What Claude and the person write, and the field it is written in. A block of code in it names the code face and goes by that. */
const CHAT = /\.md\.say(?![\w-])|\.md-table(?![\w-])|\.cx-u(?![\w-])|\.cf(?![\w-])|\.bang(?![\w-])|\.i-asked(?![\w-])|\.i-told(?![\w-])/;
/** Something to type in. */
const FIELD = /(?:^|[\s>+~,(])(?:input|textarea|select)(?![\w-])|\.txt(?![\w-])|\.cf(?![\w-])/;
/** Rules for touch say 16px for that same reason, also for what has to match a field next to it. */
const LEGIBLE = 16;
const TOUCH = /pointer:\s*coarse|max-width:\s*719px/;

export interface Place { prop: string; selector?: string; touch?: boolean }

const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iy;
const WORD = /-{0,2}[a-z_\u0080-￿][\w-]*|--[\w-]+/iy;
const HASH = /#[\w-]+/y;
const at = (re: RegExp, s: string, i: number): string | undefined => { re.lastIndex = i; return re.exec(s)?.[0]; };
/** Already scaled: `16px` in `calc(16px * var(--u))`, or the floor in `max(16px, calc(16px * var(--u)))`. */
const DONE = /\s*(?:\*\s*var\(\s*--u\s*\)|,\s*calc\(\s*[\d.]+px\s*\*\s*var\(\s*--u\s*\))/y;

/** One declaration's value with its lengths scaled. Scaling it again changes nothing. */
export function scaleValue(value: string, { prop, selector = '', touch = false }: Place): string {
  const p = prop.toLowerCase(), font = p === 'font' || p === 'font-size';
  const keep = EDGES.test(p) ? EDGE : HAIRLINE;
  const code = font && /var\(\s*--mono\b/.test(value), chat = font && !code && (/var\(\s*--read\b/.test(value) || CHAT.test(selector));
  const by = `var(--u)${font ? ' * var(--k-type)' : ''}${chat ? ' * var(--k-chat)' : ''}${code ? ' * var(--k-code)' : ''}`;
  const own = font && FIELD.test(selector), sized = font && (touch || selector.includes('.xterm-helper-textarea'));

  let out = '', i = 0, first = true, afterValue = false; // a sign right after a value is an operator, not part of a number
  while (i < value.length) {
    const c = value[i]!;
    if (c === '"' || c === "'") { // a string
      let j = i + 1;
      while (j < value.length && value[j] !== c) j += value[j] === '\\' ? 2 : 1;
      out += value.slice(i, j + 1); i = j + 1; afterValue = true;
      continue;
    }
    if (c === '/' && value[i + 1] === '*') { const j = value.indexOf('*/', i + 2), end = j < 0 ? value.length : j + 2; out += value.slice(i, end); i = end; continue; }
    const hash = c === '#' ? at(HASH, value, i) : undefined;
    if (hash) { out += hash; i += hash.length; afterValue = true; continue; }
    const num = !(afterValue && (c === '+' || c === '-')) ? at(NUMBER, value, i) : undefined;
    if (num) {
      const unit = at(WORD, value, i + num.length) ?? '', end = i + num.length + unit.length, n = Number(num);
      const scale = unit.toLowerCase() === 'px' && Math.abs(n) > keep && at(DONE, value, end) === undefined;
      const floor = !scale || !first ? '' : own ? 'var(--field)' : sized && n >= LEGIBLE ? `${LEGIBLE}px` : ''; // the size, not the line height after it
      out += !scale ? value.slice(i, end) : floor ? `max(${floor}, calc(${num}px * ${by}))` : `calc(${num}px * ${by})`;
      if (unit.toLowerCase() === 'px') first = false;
      i = end; afterValue = true;
      continue;
    }
    const word = at(WORD, value, i);
    if (word) {
      let end = i + word.length;
      if (value[end] === '(' && /^(?:url|env|src)$/i.test(word)) end = closing(value, end) + 1;
      out += value.slice(i, end); i = end; afterValue = value[end] !== '(';
      continue;
    }
    out += c; i++;
    afterValue = c === ')' || c === '%' || (c === ' ' ? false : afterValue && !/[(,*/+-]/.test(c));
  }
  return out;
}
function closing(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '"' || s[i] === "'") { const q = s[i]; i++; while (i < s.length && s[i] !== q) i += s[i] === '\\' ? 2 : 1; continue; }
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return s.length - 1;
}

/** Where a declaration is: the selector it belongs to, and whether it only counts on touch screens or phones. */
function placeOf(node: ChildNode): Pick<Place, 'selector' | 'touch'> {
  let selector: string | undefined, touch = false;
  for (let x: Container | Document | undefined = node.parent; x; x = x.parent as Container | Document | undefined) {
    if (x.type === 'rule') selector ??= (x as Rule).selector;
    else if (x.type === 'atrule' && (x as unknown as { name: string; params: string }).name === 'media' && TOUCH.test((x as unknown as { params: string }).params)) touch = true;
  }
  return { selector, touch };
}

export const ownCss = (file: string | undefined): boolean => !file || !/[\\/]node_modules[\\/]/.test(file);

export function scaleCss(): Plugin {
  return {
    postcssPlugin: 'scale-css',
    Once(root) {
      if (!ownCss(root.source?.input.file)) return;
      root.walkDecls(d => {
        if (!/px/i.test(d.value)) return;
        const next = scaleValue(d.value, { prop: d.prop, ...placeOf(d) });
        if (next !== d.value) d.value = next;
      });
    },
  };
}
