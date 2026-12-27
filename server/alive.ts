// Whether a process runs. On Linux one that has ended stays in the table until its parent asks about it, and in a container without an
// init nobody ever does: to kill(pid, 0) it is there for ever.

import { readFileSync } from 'node:fs';

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  return process.platform !== 'linux' || !ended(pid);
}
/** Its state comes after the name, which may hold anything, parentheses too. */
function ended(pid: number): boolean {
  try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); return /^[ZXx]/.test(s.slice(s.lastIndexOf(')') + 2)); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; }
}
