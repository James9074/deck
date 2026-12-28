import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss, { type Root } from 'postcss';
import { build, preprocessCSS, resolveConfig } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';
import { scaleCss, scaleValue, type Place } from '../../scripts/scale-css.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)), DIR = join(ROOT, 'client/src/styles'), CONFIG = join(ROOT, 'vite.config.ts');
const files = readdirSync(DIR).filter(f => f.endsWith('.css')).sort();
const source = (f: string): string => readFileSync(join(DIR, f), 'utf8');
const run = (css: string, from = join(DIR, 'x.css')): string => postcss([scaleCss()]).process(css, { from }).css;
const on = (value: string, p: Partial<Place> & { prop: string }): string => scaleValue(value, p);

/** What was written, from what it became. */
const undo = (v: string): string => v
  .replace(/max\((?:16px|var\(--field\)), (calc\([-+\d.e]+px \* var\(--u\)(?: \* var\(--k-\w+\))*\))\)/g, '$1')
  .replace(/calc\(([-+\d.e]+px) \* var\(--u\)(?: \* var\(--k-\w+\))*\)/g, '$1');

interface Line { at: string; prop: string; value: string }
/** Every declaration with everything around it. */
function lines(root: Root): Line[] {
  const out: Line[] = [];
  root.walkDecls(d => {
    const around: string[] = [];
    for (let x = d.parent as { type: string; parent?: unknown; selector?: string; name?: string; params?: string } | undefined; x && x.type !== 'root'; x = x.parent as typeof x) around.unshift(x.type === 'rule' ? x.selector!.replace(/\s+/g, ' ') : `@${x.name} ${x.params}`);
    out.push({ at: around.join(' { '), prop: d.prop, value: d.value.replace(/\s+/g, ' ') });
  });
  return out;
}

describe('one value', () => {
  it('scales lengths wherever they stand', () => {
    expect(on('14px', { prop: 'padding' })).toBe('calc(14px * var(--u))');
    expect(on('9px 8px 9px 22px', { prop: 'padding' })).toBe('calc(9px * var(--u)) calc(8px * var(--u)) calc(9px * var(--u)) calc(22px * var(--u))');
    expect(on('-8px', { prop: 'inset' })).toBe('calc(-8px * var(--u))');
    expect(on('-14px -6px -10px', { prop: 'inset' })).toBe('calc(-14px * var(--u)) calc(-6px * var(--u)) calc(-10px * var(--u))');
    expect(on('.5em 2.5px', { prop: 'padding' })).toBe('.5em calc(2.5px * var(--u))');
    expect(on('max(0px, min((100cqw - 700px) / 2, 100cqw - 1144px))', { prop: 'margin-left' })).toBe('max(0px, min((100cqw - calc(700px * var(--u))) / 2, 100cqw - calc(1144px * var(--u))))');
    expect(on('clamp(120px, 40%, 300px)', { prop: 'width' })).toBe('clamp(calc(120px * var(--u)), 40%, calc(300px * var(--u)))');
    expect(on('calc(100% + 6px)', { prop: 'bottom' })).toBe('calc(100% + calc(6px * var(--u)))');
    expect(on('16px minmax(0, 1fr) auto', { prop: 'grid-template-columns' })).toBe('calc(16px * var(--u)) minmax(0, 1fr) auto');
    expect(on('fit-content(var(--field-max, 160px)) / minmax(0, 1fr)', { prop: 'grid-template' })).toBe('fit-content(var(--field-max, calc(160px * var(--u)))) / minmax(0, 1fr)');
    expect(on('48px', { prop: '--top' })).toBe('calc(48px * var(--u))');
    expect(on('translate(14px, 12px)', { prop: 'transform' })).toBe('translate(calc(14px * var(--u)), calc(12px * var(--u)))');
    expect(on('1 0 44px', { prop: 'flex' })).toBe('1 0 calc(44px * var(--u))');
  });
  it('leaves hairlines, edges, zero and what is not a length', () => {
    for (const [prop, v] of [
      ['border', '1px solid var(--line)'], ['border', '3px solid red'], ['border-left', '3px solid var(--line)'], ['border-block', '1px solid red'], ['outline', '2px solid var(--accent)'], ['outline-offset', '-2px'], ['border-width', '2px 3px'],
      ['height', '1px'], ['box-shadow', 'inset 0 0 0 1.5px var(--accent)'], ['width', '1.5px'], ['margin', '0px'], ['padding', '0 auto'], ['color', '#12px34'], ['background', "url('/a/8px.png')"], ['background', 'url(/x-20px.svg)'],
      ['--safe-t', 'env(safe-area-inset-top, 20px)'], ['content', "'20px'"], ['grid-area', 'a20px'], ['width', 'var(--w-20px)'], ['margin', '/* 20px */ 0'], ['line-height', '1.45'],
    ] as const) expect(on(v, { prop }), `${prop}: ${v}`).toBe(v);
    expect(on('4px solid red', { prop: 'border' })).toBe('calc(4px * var(--u)) solid red');
    expect(on('3px', { prop: 'border-radius' })).toBe('calc(3px * var(--u))');
    expect(on('2px', { prop: 'height' })).toBe('calc(2px * var(--u))');
    expect(on('max(14px, calc(var(--kb, 0px) + 8px))', { prop: 'padding' })).toBe('max(calc(14px * var(--u)), calc(var(--kb, 0px) + calc(8px * var(--u))))');
  });
  it('gives conversation and code a size of their own', () => {
    expect(on('14px/1.45 var(--ui)', { prop: 'font', selector: 'body' })).toBe('calc(14px * var(--u) * var(--k-type))/1.45 var(--ui)');
    expect(on('400 16px/1.62 var(--read)', { prop: 'font', selector: '.md.say' })).toBe('400 calc(16px * var(--u) * var(--k-type) * var(--k-chat))/1.62 var(--read)');
    expect(on('400 15px/1.6 var(--read)', { prop: 'font', selector: '.i-words .md' })).toContain('var(--k-chat)');
    expect(on('12.5px/19.5px var(--mono)', { prop: 'font', selector: '.fv-code' })).toBe('calc(12.5px * var(--u) * var(--k-type) * var(--k-code))/calc(19.5px * var(--u) * var(--k-type) * var(--k-code)) var(--mono)');
    for (const selector of ['.md.say', '.cx-u', '.cf', '.md-table th']) expect(on('15px', { prop: 'font-size', selector }), selector).toContain('var(--k-chat)');
    for (const selector of ['.cx-u-more', '.cx-ut', '.cfs', '.md-more', '.cx-pc h3']) expect(on('13px', { prop: 'font-size', selector }), selector).toBe('calc(13px * var(--u) * var(--k-type))');
    expect(on('13px/1.55 var(--mono)', { prop: 'font', selector: '.cx-u' })).not.toContain('--k-chat'); // code by its face
    expect(on('18px', { prop: 'width', selector: '.md.say' })).toBe('calc(18px * var(--u))');
  });
  it('never takes a field on a phone below 16 px', () => {
    const css = run('@media (pointer: coarse) { .cf { font-size: 16px; } .bang { padding: 16px; font-size: 13px; } }\n@media (max-width: 719px) { .x { font-size: 16px; } }\n.x { font-size: 16px; }\n.tm .xterm .xterm-helper-textarea { font-size: 16px; }');
    expect(css).toBe('@media (pointer: coarse) { .cf { font-size: max(var(--field), calc(16px * var(--u) * var(--k-type) * var(--k-chat))); } .bang { padding: calc(16px * var(--u)); font-size: calc(13px * var(--u) * var(--k-type) * var(--k-chat)); } }\n@media (max-width: 719px) { .x { font-size: max(16px, calc(16px * var(--u) * var(--k-type))); } }\n.x { font-size: calc(16px * var(--u) * var(--k-type)); }\n.tm .xterm .xterm-helper-textarea { font-size: max(16px, calc(16px * var(--u) * var(--k-type))); }');
  });
  it('holds whatever a field’s own rule says', () => {
    for (const selector of ['.login input', 'textarea.ask', '.txt.mono', '.cf', '.find-in input', '.a, .b > select']) expect(on('13px', { prop: 'font-size', selector }), selector).toMatch(/^max\(var\(--field\), calc\(13px \* var\(--u\)/);
    expect(on('16px/24px var(--ui)', { prop: 'font', selector: '.spawn textarea.ask' })).toBe('max(var(--field), calc(16px * var(--u) * var(--k-type)))/calc(24px * var(--u) * var(--k-type)) var(--ui)');
    for (const selector of ['.find-in', '.inputs', '.txt-x', '.cfs', '.x-input']) expect(on('13px', { prop: 'font-size', selector }), selector).not.toContain('--field');
    expect(on('44px', { prop: 'height', selector: '.login input' })).toBe('calc(44px * var(--u))');
  });
  it('leaves other people’s stylesheets alone', () => {
    const css = '.xterm { padding: 20px; }';
    expect(run(css, join(ROOT, 'node_modules/@xterm/xterm/css/xterm.css'))).toBe(css);
  });
});

describe.each(files)('%s', f => {
  const before = postcss.parse(source(f)), after = postcss.parse(run(source(f), join(DIR, f)));
  it('loses nothing', () => {
    const a = lines(before), b = lines(after);
    expect(b.length).toBe(a.length);
    expect(b.map(x => [x.at, x.prop])).toEqual(a.map(x => [x.at, x.prop])); // selectors, media and container conditions included
    expect(b.map(x => undo(x.value))).toEqual(a.map(x => x.value));
  });
  it('leaves no length behind, and scales none twice', () => {
    for (const x of lines(after)) {
      const rest = x.value.replace(/max\((?:16px|var\(--field\)), calc\(/g, 'calc(').replace(/calc\([-+\d.]+px \* var\(--u\)/g, '').replace(/(?:url|env)\([^)]*\)/g, '');
      for (const m of rest.matchAll(/([-+]?[\d.]+)px/g)) expect(Math.abs(Number(m[1])), `${f}: ${x.at} ${x.prop}: ${x.value}`).toBeLessThanOrEqual(/^(?:border|outline)/.test(x.prop) ? 3 : 1.5);
      expect(x.value, `${f}: ${x.at} ${x.prop}`).not.toMatch(/calc\(\s*calc\([-+\d.]+px \* var\(--u\)[^)]*\)\s*\* var\(--u\)/);
      let depth = 0;
      for (const c of x.value) { if (c === '(') depth++; if (c === ')') depth--; expect(depth, x.value).toBeGreaterThanOrEqual(0); }
      expect(depth, x.value).toBe(0);
    }
  });
  it('is the same the second time', () => {
    const once = run(source(f), join(DIR, f));
    expect(run(once, join(DIR, f))).toBe(once);
  });
});

describe('through vite', () => {
  let dev: Line[], built: Line[], small: Root;
  const plain = (l: Line[]): string[] => l.filter(x => !x.at.startsWith('@font-face')).map(x => `${x.at} | ${x.prop}: ${x.value}`);
  beforeAll(async () => {
    const serve = await resolveConfig({ configFile: CONFIG, root: join(ROOT, 'client'), logLevel: 'silent' }, 'serve');
    dev = [];
    for (const f of files) dev.push(...lines(postcss.parse((await preprocessCSS(source(f), join(DIR, f), serve)).code)));
    const all = 'virtual:all-css';
    const one = async (cssMinify: boolean): Promise<Root> => {
      const out = await build({
        configFile: CONFIG, root: join(ROOT, 'client'), logLevel: 'silent', publicDir: false,
        plugins: [{ name: 'all-css', resolveId: id => (id === all ? `\0${all}` : null), load: id => (id === `\0${all}` ? files.map(f => `import ${JSON.stringify(join(DIR, f))};`).join('\n') : null) }],
        build: { write: false, cssMinify, sourcemap: false, cssCodeSplit: false, rollupOptions: { input: all, external: [/^\/(fonts|icons)\//] } },
      });
      const chunks = (Array.isArray(out) ? out : [out]).flatMap(o => ('output' in o ? o.output : []));
      const css = chunks.filter(o => o.type === 'asset' && o.fileName.endsWith('.css')).map(o => String((o as { source: string | Uint8Array }).source)).join('\n');
      return postcss.parse(css);
    };
    built = lines(await one(false));
    small = await one(true);
  }, 60_000);

  it('says the same in development and in a build', () => {
    expect(dev.length).toBeGreaterThan(1500);
    expect(plain(built).sort()).toEqual(plain(dev).sort());
  });
  it('is scaled in development', () => {
    expect(plain(dev)).toContain('body | font: calc(14px * var(--u) * var(--k-type))/1.45 var(--ui)');
  });
  it('survives being made small', () => {
    let n = 0;
    small.walkDecls(d => {
      n += d.value.split('var(--u)').length - 1;
      const at = d.parent as { selector?: string };
      if (d.prop === 'stroke-width') return; // a plain number in the source
      expect(scaleValue(d.value, { prop: d.prop, selector: at.selector }), `${at.selector} ${d.prop}`).toBe(d.value);
    });
    const want = dev.reduce((m, x) => m + x.value.split('var(--u)').length - 1, 0);
    expect(n).toBeGreaterThan(want * 0.95); // declarations that the same rule overrides may go
  });
});
