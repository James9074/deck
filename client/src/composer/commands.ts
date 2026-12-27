// Slash commands of a folder, from GET commands?cwd=. Asked for on the first "/", kept for a minute.

import { useEffect, useState } from 'react';
import type { CommandInfo } from '@shared/types.ts';

interface Kept { at: number; list: CommandInfo[] }
const kept = new Map<string, Kept>();
const asked = new Map<string, Promise<CommandInfo[]>>();
const FRESH_MS = 60_000;

const valid = (c: any): c is CommandInfo => c && typeof c.name === 'string' && /^[\w][\w:.-]*$/.test(c.name) && typeof c.description === 'string';

export function commands(host: string, cwd: string): Promise<CommandInfo[]> {
  const key = `${host}\n${cwd}`, have = kept.get(key);
  if (have && Date.now() - have.at < FRESH_MS) return Promise.resolve(have.list);
  let p = asked.get(key);
  if (!p) {
    p = fetch(`/api/h/${encodeURIComponent(host)}/commands?cwd=${encodeURIComponent(cwd)}`, { credentials: 'same-origin' })
      .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then((v: unknown) => { const list = Array.isArray(v) ? v.filter(valid) : []; kept.set(key, { at: Date.now(), list }); return list; })
      .catch(() => have?.list ?? [])
      .finally(() => asked.delete(key));
    asked.set(key, p);
  }
  return p;
}

const NO_COMMANDS: CommandInfo[] = [];
export function useCommands(host: string, cwd: string, on: boolean): { list: CommandInfo[]; loaded: boolean } {
  const key = `${host}\n${cwd}`;
  const [, bump] = useState(0);
  useEffect(() => {
    if (!on) return;
    let live = true;
    void commands(host, cwd).then(() => { if (live) bump(n => n + 1); });
    return () => { live = false; };
  }, [host, cwd, on]);
  const k = kept.get(key);
  return { list: on ? k?.list ?? NO_COMMANDS : NO_COMMANDS, loaded: !!k };
}
