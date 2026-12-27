// What was dictated, as text: without the sounds between the words. And the names a conversation is about, which the engine is told.

const FILL = /^(?:u+m+|u+h+|u+hm+|e+r+m*|a+h+|h+m+|m+hm*|m{2,})$/;
const coreOf = (t: string): string => t.replace(/^[("'“‘]+|[.,!?;:…)"'”’—-]+$/g, '');
const filler = (t: string): boolean => { const c = coreOf(t); return FILL.test(c.toLowerCase()) && (c.length < 2 || c !== c.toUpperCase()); }; // ER and HM are something else

/** Without um and uh, and without what was begun twice around them. Nothing else is changed. */
export function tidy(text: string): string {
  const out: string[] = [];
  let up = false, gap = false; // the next word begins a sentence; something was left out before it
  for (const t of text.trim().split(/\s+/).filter(Boolean)) {
    if (filler(t)) {
      const last = out.length - 1, end = /[.!?…]+$/.exec(t)?.[0];
      if (!out.length || /[.!?…]$/.test(out[last]!)) up = up || /^[("'“‘]*[A-Z]/.test(t); // it had the capital
      else if (end) out[last] = out[last]!.replace(/[,;:]$/, '') + end;
      gap = true;
      continue;
    }
    const last = out.length - 1;
    if (gap && last >= 0 && !/[.!?…]$/.test(out[last]!)) {
      if (coreOf(out[last]!).toLowerCase() === coreOf(t).toLowerCase()) { if (/^[A-Z]/.test(out[last]!) && !/^[A-Z]/.test(t)) up = true; out.pop(); } // the, uh, the
      else out[last] = out[last]!.replace(/,$/, '');
    }
    out.push(up ? t.replace(/^([("'“‘]*)([a-z])/, (_m, a: string, b: string) => a + b.toUpperCase()) : t);
    up = gap = false;
  }
  return out.join(' ').replace(/^[!/#]+\s*/, ''); // a message that begins with these is something else than words
}

const PLAIN = new Set('The This That These Those There Then They What When Where Which Who Why How And But For With From Into Your You Not Now Yes All Any Are Can Could Did Does Done Each Every First Have Here His Its Just Last Let Like Make Many More Most Much Next Only Other Our Out Over Please Same See She Should Some Still Such Sure Take Than Thanks Their Them Through Two Under Until Use Was Were Will Would One Let’s Don’t It’s I’m I’ll Good Great Great Also After Before Because Being Both'.split(' '));
const MONTH = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|January|February|March|April|June|July|August|September|October|November|December|Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/;
/** Not a name one would say, or one that every engine knows: an address, code, a number, API and the like. */
const NOT = /^(?:https?:|www\.)|[<>{}=;_@]|^\d+(?:[.,:]\d+)*$|^[A-Z]{2,5}s?$|^[a-f0-9]{7,}$/;

export interface Said { text: string; w: number /* what the person wrote themself is what they say */ }
/** Names in some texts, the most useful first: in how many of them, how recent (they are in order), and how little one would guess them. */
export function namesIn(texts: readonly (string | Said)[], most = 40): string[] {
  const score = new Map<string, number>();
  texts.forEach((x, i) => {
    const { text, w } = typeof x === 'string' ? { text: x, w: 1 } : x, near = w * (1 + (2 * (i + 1)) / texts.length), t = text.slice(0, 6000), here = new Map<string, number>();
    const add = (raw: string, v: number): void => { const n = raw.trim().replace(/^[./~]+(?=\w)|[.,:;!?)]+$/g, ''); if (n.length >= 3 && n.length <= 28 && !NOT.test(n) && !MONTH.test(n) && /[A-Za-z]{2}/.test(n)) here.set(n, Math.max(here.get(n) ?? 0, v)); };
    for (const m of t.matchAll(/`([^`\n]{3,40})`/g)) if (!/\s/.test(m[1]!) && !/[(){}|$*[\]]/.test(m[1]!)) add(m[1]!.replace(/^.*\//, ''), /^[a-z][a-z0-9-]*$/.test(m[1]!) ? 0.7 : 0.9);
    const plain = t.replace(/```[\s\S]*?```/g, ' ').replace(/https?:\/\/\S+/g, ' ');
    for (const m of plain.matchAll(/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g)) add(m[0], m[0].length > 18 ? 0.5 : 1); // ChatStream, vitestConfig
    for (const m of plain.matchAll(/\b[\w-]{2,30}\.(?:tsx?|jsx?|mjs|cjs|py|md|json|css|html|sh|c|h|cpp|rs|go|toml|ya?ml|service)\b/g)) add(m[0], 0.8);
    for (const m of plain.matchAll(/\b[A-Za-z]{2,}[-_]?\d+(?:\.\d+)*[A-Za-z]*\b/g)) add(m[0], 0.9); // node22, GLM5.3
    for (const m of plain.matchAll(/(?<=[a-z,] )[A-Z][a-zA-Z]{2,20}(?: [A-Z][a-zA-Z0-9.]{1,20})?\b/g)) if (!PLAIN.has(m[0].split(' ')[0]!)) add(m[0], 1.6); // Gitea, Atlas Map: not at the start of a sentence
    for (const [n, v] of here) score.set(n, (score.get(n) ?? 0) + v * near);
  });
  return [...score].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, most).map(([n]) => n);
}

/** Of several conversations, the recent first: what stands out in each, so that one of them does not fill it all. */
export function namesOf(each: readonly (readonly string[])[], most = 30): string[] {
  const score = new Map<string, number>();
  each.forEach((l, i) => l.forEach((n, k) => score.set(n, (score.get(n) ?? 0) + (l.length - k) / l.length / (1 + i * 0.2))));
  return [...score].sort((a, b) => b[1] - a[1]).slice(0, most).map(([n]) => n);
}

/** A person's own list: one on a line, or with commas. */
export const ownNames = (s: string): string[] => [...new Set(s.split(/[\n,]/).map(x => x.replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean))].slice(0, 80);

const LETTER: Record<string, string> = { b: 'bi', c: 'si', d: 'ti', e: 'i', g: 'ji', p: 'pi', t: 'ti', v: 'vi', z: 'si' };
/** How it sounds, roughly: two that sound alike give the same. */
export function soundOf(words: string): string {
  return words.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(w => LETTER[w] ?? w).join('')
    .replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k').replace(/g(?=[eiy])/g, 'j').replace(/x/g, 'ks').replace(/z/g, 's').replace(/y/g, 'i').replace(/ae/g, 'e')
    .replace(/(.)\1+/g, '$1').replace(/([aeiou])d(?=[aeiou])/g, '$1t') // Jidia
    .replace(/[aeiou]+/g, v => (/^[ei]/.test(v) ? 'i' : v[0]!)).replace(/(.)\1+/g, '$1');
}
const GOES_ON = /^(?:and|or|but|then|to|so|on|for|is|was|with|from|at|as|too|now|please|because|after|before|first|again|instead)$/i;
/** With the person's own names where something sounds just like one: "graph anna" is Grafana, "Git T" is Gitea. Two words only where nothing of theirs goes on. */
export function byName(text: string, names: readonly string[]): string {
  const keys = new Map<string, string>();
  for (const n of names) { const k = soundOf(n); if (k.length >= 4 && !keys.has(k)) keys.set(k, n); }
  if (!keys.size) return text;
  const at = [...text.matchAll(/\S+/g)].map(m => { const w = m[0], a = /^[("'“‘[]*/.exec(w)![0].length, e = /[.,!?;:…)"'”’\]]*$/.exec(w)![0].length; return { i: m.index + a, j: m.index + w.length - e, w: w.slice(a, w.length - e), open: a > 0, shut: e > 0 }; });
  let out = '', from = 0;
  for (let x = 0; x < at.length; x++) {
    for (let n = Math.min(3, at.length - x); n >= 1; n--) {
      const g = at.slice(x, x + n), last = g[n - 1]!, next = at[x + n];
      if (g.some((w, k) => !w.w || (k < n - 1 && w.shut) || (k > 0 && w.open))) continue;
      const said = g.map(w => w.w).join(' '), name = keys.get(soundOf(said));
      if (!name) continue;
      if (said === name || (n === 1 && said.toLowerCase() === name.toLowerCase() && said !== said.toLowerCase())) { x += n - 1; break; }
      if (n > 1 && !last.shut && next && !GOES_ON.test(next.w)) continue;
      out += text.slice(from, g[0]!.i) + name; from = last.j; x += n - 1;
      break;
    }
  }
  return out + text.slice(from);
}
