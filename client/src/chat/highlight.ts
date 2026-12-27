// Code colors, loaded the first time a code block shows. A small set of languages, nothing detected: no language, no color.
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import makefile from 'highlight.js/lib/languages/makefile';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

for (const [name, lang] of Object.entries({ bash, c, cpp, css, diff, dockerfile, go, ini, javascript, json, makefile, python, rust, sql, swift, typescript, xml, yaml })) hljs.registerLanguage(name, lang);
hljs.registerAliases(['shell', 'console', 'shellsession', 'zsh', 'fish'], { languageName: 'bash' });
hljs.registerAliases(['jsonl', 'json5', 'jsonc'], { languageName: 'json' });
hljs.registerAliases(['scss', 'less'], { languageName: 'css' });

/** Escaped HTML with `hljs-` spans, or null when the language is not one of ours. The caller sanitizes it. */
export function highlight(text: string, lang: string): string | null {
  if (!hljs.getLanguage(lang)) return null;
  try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch { return null; }
}
