// The last screen of terminals that were open a moment ago, so one that opens again is never blank while it attaches.
// Memory only: a screen can hold anything, and it has no business on disk.

const MAX = 12, MAX_CHARS = 400_000;
const kept = new Map<string, string>();

export const screenKey = (kind: string, host: string, id: string): string => `${kind}/${host}/${id}`;

export function keepScreen(key: string, data: string): void {
  kept.delete(key);
  if (!data || data.length > MAX_CHARS) return;
  kept.set(key, data);
  while (kept.size > MAX) kept.delete(kept.keys().next().value!);
}
export const lastScreen = (key: string): string | undefined => kept.get(key);
export const dropScreen = (key: string): void => { kept.delete(key); };
