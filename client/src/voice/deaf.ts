// Why a microphone that is open and allowed is not heard. Silence of a person is quiet, but never nothing at all.

export type Deaf = 'muted' | 'stopped' | 'nothing' | 'quiet';
export interface Ear {
  came: number; // when sound came last, whatever it was
  alive: number; // when there was anything but silence
  heard: number; // when it was loud enough to be somebody
  muted: boolean; // the system says so
}
export const AFTER = { muted: 1200, stopped: 2000, nothing: 2000, quiet: 4000 };

export function deaf(e: Ear, now: number): Deaf | undefined {
  if (e.muted && now - e.heard > AFTER.muted) return 'muted';
  if (now - e.came > AFTER.stopped) return 'stopped';
  if (now - e.alive > AFTER.nothing) return 'nothing';
  return now - e.heard > AFTER.quiet ? 'quiet' : undefined;
}

/** A device as one would say it: without its numbers. */
export const micName = (label: string): string => label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').replace(/^(?:Default|Communications) - /, '').trim() || 'the microphone';

export function deafText(d: Deaf, mic: string): string {
  if (d === 'muted') return `${mic} is muted by the system or by its own button`;
  if (d === 'stopped') return 'The browser gives no sound. Cancel, and try once more';
  if (d === 'nothing') return `${mic} is open, but nothing at all comes from it. Is it muted, or held by another program? If it belongs to a webcam, turn the camera on. Plugging it in again can help`;
  return `Only very quiet sound from ${mic}`;
}
