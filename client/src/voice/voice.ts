// Dictation into a message box: the microphone, the socket to the speech service, and what becomes of the words. They are put into the box, never sent.

import { create } from 'zustand';
import type { VoiceDown, VoiceEngine } from '@shared/types.ts';
import { byName, ownNames, tidy } from '@shared/voice.ts';
import { edit, editAround, fieldOf, touchFirst } from '../composer/edit.ts';
import { api } from '../lib/api.ts';
import { draftOf, keyOf, writeDraft } from '../lib/drafts.ts';
import { useDeck } from '../lib/store.ts';
import { deaf, deafText, micName, type Deaf, type Ear } from './deaf.ts';
import { aboutOf, askNames } from './names.ts';

export interface At { host: string; sid: string /* of the box; `new`: of New session */ }
export type Phase = 'starting' | 'listening' | 'writing' | 'failed';
export interface Hearing { at: At; phase: Phase; done: string; now: string; since: number; message?: string; deaf?: Deaf /* why nothing is heard */; mic?: string; how?: string /* how it is open */ }
export interface Dictated { at: At; spoken: string; text: string /* in the box now */; engine: string; engines: VoiceEngine[]; pcm: Int16Array; names: string[]; busy?: 'clean' | 'again'; message?: string; clean?: boolean /* by Haiku */ }

export const useVoice = create<{ on: Hearing | null; last: Dictated | null }>(() => ({ on: null, last: null }));
const set = (p: Partial<Hearing>): void => useVoice.setState(s => (s.on ? { on: { ...s.on, ...p } } : s));

/** How loud it is, 0 to 1, newest last. Written by the microphone, read by whoever draws. */
export const levels = new Float32Array(96);
const loud = (rms: number): number => Math.max(0, Math.min(1, (20 * Math.log10(rms + 1e-6) + 58) / 46)); // -58 to -12 dB

export const canListen = (): boolean => typeof window !== 'undefined' && isSecureContext && !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== 'undefined';
export const useCanDictate = (): boolean => useDeck(s => s.voice) && canListen();
export const sameBox = (a: At, b: At): boolean => a.host === b.host && a.sid === b.sid;

interface Run { ws: WebSocket; wait: ArrayBufferLike[]; mic?: MediaStream; src?: MediaStreamAudioSourceNode; again?: boolean /* opened a second time */; why?: string /* nothing was heard */; ear: Ear; audio?: AudioContext; tap?: AudioWorkletNode; pcm: Int16Array[]; names: string[]; engines: VoiceEngine[]; lock?: { release(): Promise<void> }; ended: boolean; told: boolean /* the service knows what it is about, and takes audio */; onTold?: () => void; timers: ReturnType<typeof setTimeout>[] }
let run: Run | undefined;
const KEEP_MS = 10 * 60_000, WRITE_MS = 60_000, LOOK_MS = 500;
let forget: ReturnType<typeof setTimeout> | undefined;

const wsUrl = (): string => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/voice`;
const buzz = (ms: number): void => { try { navigator.vibrate?.(ms); } catch { /* not here */ } };

function closeMic(r: Run): void {
  r.mic?.getTracks().forEach(t => t.stop());
  void r.audio?.close().catch(() => undefined);
  void r.lock?.release().catch(() => undefined);
  r.mic = undefined; r.src = undefined; r.audio = undefined; r.tap = undefined; r.lock = undefined;
}
function end(r: Run): void {
  if (r.ended) return;
  r.ended = true;
  for (const t of r.timers) clearTimeout(t);
  closeMic(r);
  try { r.ws.close(); } catch { /* was never open */ }
  if (run === r) run = undefined;
}
function fail(r: Run, message: string): void { if (r.ended) return; end(r); levels.fill(0); set({ phase: 'failed', message }); }

const WHY: Record<string, string> = { NotAllowedError: 'This browser may not use the microphone here. Allow it for this site', NotFoundError: 'There is no microphone', NotReadableError: 'Another program has the microphone', OverconstrainedError: 'There is no microphone that fits' };

/** Open the microphone into what listens, in place of the one that is open. */
async function hear(r: Run): Promise<void> {
  r.src?.disconnect(); r.mic?.getTracks().forEach(t => t.stop()); // first, so that the system lets go of it
  r.src = undefined; r.mic = undefined;
  const mic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const track = mic.getAudioTracks()[0];
  if (r.ended || !r.audio || !r.tap || !track) { mic.getTracks().forEach(t => t.stop()); return; }
  r.mic = mic;
  r.src = r.audio.createMediaStreamSource(mic); // held here: nothing else does
  r.src.connect(r.tap);
  const now = Date.now(), s = track.getSettings?.() ?? {};
  r.ear = { came: now, alive: now, heard: now, muted: track.muted };
  set({ mic: micName(track.label), how: [s.sampleRate ? `${s.sampleRate} Hz` : '', s.channelCount === 1 ? '1 channel' : s.channelCount ? `${s.channelCount} channels` : ''].filter(Boolean).join(', '), deaf: undefined });
  track.addEventListener('mute', () => { if (r.mic === mic) r.ear.muted = true; });
  track.addEventListener('unmute', () => { if (r.mic === mic) r.ear.muted = false; });
  track.addEventListener('ended', () => { if (!r.ended && r.mic === mic && useVoice.getState().on?.phase === 'listening') finish(); }); // unplugged, or a call came in
}

const named = (text: string): string => byName(text, ownNames(useDeck.getState().prefs.voiceWords));

export async function dictate(at: At): Promise<void> {
  if (run) cancel();
  levels.fill(0);
  const asked = askNames(at.host, at.sid), ws = new WebSocket(wsUrl());
  ws.binaryType = 'arraybuffer';
  const r: Run = run = { ws, wait: [], pcm: [], names: [], engines: [], ended: false, timers: [], told: false, ear: { came: 0, alive: 0, heard: 0, muted: false } };
  useVoice.setState({ on: { at, phase: 'starting', done: '', now: '', since: Date.now() } });

  void Promise.all([asked, new Promise<void>(f => { ws.onopen = () => f(); })]).then(([names]) => { // what is said meanwhile waits here
    if (r.ended) return;
    r.names = names;
    ws.send(JSON.stringify({ t: 'start', final: useDeck.getState().prefs.voice, names }));
    for (const b of r.wait.splice(0)) ws.send(b as ArrayBuffer);
    r.told = true;
    r.onTold?.();
  });
  ws.onmessage = e => {
    if (r.ended || typeof e.data !== 'string') return;
    let m: VoiceDown; try { m = JSON.parse(e.data) as VoiceDown; } catch { return; }
    if (m.t === 'ready') r.engines = m.engines;
    else if (m.t === 'words') { if (useVoice.getState().on?.phase === 'listening') set({ done: named(m.done), now: named(m.now), ...(m.done || m.now ? { deaf: undefined } : {}) }); }
    else if (m.t === 'error') fail(r, m.message);
    else if (m.t === 'final') { const text = tidy(m.text); end(r); finished(at, r, text, m.engine); }
  };
  ws.onerror = () => { /* close follows */ };
  ws.onclose = () => { if (!r.ended) fail(r, 'The speech service can’t be reached'); };

  try {
    const audio = r.audio = new AudioContext({ latencyHint: 'interactive' });
    await audio.audioWorklet.addModule('/voice-tap.js');
    await audio.resume();
    if (r.ended) { closeMic(r); return; }
    const tap = r.tap = new AudioWorkletNode(audio, 'voice-tap', { numberOfInputs: 1, numberOfOutputs: 0 });
    tap.port.onmessage = e => {
      const d = e.data as { pcm?: ArrayBuffer; rms?: number; peak?: number; end?: true };
      if (!d.pcm || r.ended) return;
      levels.copyWithin(0, 1); levels[levels.length - 1] = loud(d.rms ?? 0);
      const t = Date.now();
      r.ear.came = t;
      if ((d.peak ?? 0) > 0.00006) r.ear.alive = t; // echo cancellation makes a noise of its own, less than that
      if ((d.rms ?? 0) > 0.0006) r.ear.heard = t;
      r.pcm.push(new Int16Array(d.pcm.slice(0)));
      if (r.told && ws.readyState === WebSocket.OPEN) ws.send(d.pcm); else r.wait.push(d.pcm);
    };
    await hear(r);
    if (r.ended) return;
    let trying = false;
    r.timers.push(setInterval(() => {
      const on = useVoice.getState().on;
      if (trying || on?.phase !== 'listening' || !r.src) return;
      const d = deaf(r.ear, Date.now());
      if (d === 'stopped') void r.audio?.resume().catch(() => undefined);
      if (d === 'stopped' && !r.again) { // once
        trying = r.again = true;
        hear(r).catch((e: unknown) => fail(r, WHY[(e as Error).name] ?? `The microphone could not be used. ${(e as Error).message}`)).finally(() => { trying = false; });
        return;
      }
      if (on.deaf !== d && !on.done && !on.now) set({ deaf: d });
    }, LOOK_MS));
    set({ phase: 'listening', since: Date.now() });
    buzz(12);
    void (navigator as unknown as { wakeLock?: { request(k: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen').then(l => { if (r.ended || !r.mic) void l.release(); else r.lock = l; }, () => undefined);
  } catch (e) { fail(r, WHY[(e as Error).name] ?? `The microphone could not be used. ${(e as Error).message}`); }
}

/** No more speech: write it down. */
export function finish(): void {
  const r = run, on = useVoice.getState().on;
  if (!r || !on || on.phase === 'writing' || on.phase === 'failed') return;
  if (on.phase === 'starting') { cancel(); return; }
  if (on.deaf) r.why = deafText(on.deaf, on.mic ?? 'the microphone');
  set({ phase: 'writing', deaf: undefined });
  buzz(8);
  const close = (): void => {
    closeMic(r);
    if (r.ended) return;
    const stop = (): void => r.ws.send(JSON.stringify({ t: 'stop' }));
    if (r.told) stop(); else r.onTold = stop;
    r.timers.push(setTimeout(() => fail(r, 'The speech service did not answer'), WRITE_MS));
  };
  if (!r.tap) { close(); return; }
  const t = setTimeout(close, 250), was = r.tap.port.onmessage; // what is still in the microphone belongs to it
  r.tap.port.onmessage = e => { was?.call(r.tap!.port, e); if ((e.data as { end?: true }).end) { clearTimeout(t); close(); } };
  r.tap.port.postMessage('end');
}

export function cancel(): void {
  const r = run;
  if (r) { try { if (r.ws.readyState === WebSocket.OPEN) r.ws.send('{"t":"cancel"}'); } catch { /* gone */ } end(r); }
  levels.fill(0);
  useVoice.setState({ on: null });
}

/* ---------------------------------------------------------- what was said */

const pieceOf = (before: string, text: string, behind: string): string => `${before && !/[\s([{"'“‘]$/.test(before) ? ' ' : ''}${text}${behind && !/^[\s.,;:!?)\]}]/.test(behind) ? ' ' : ''}`;

function finished(at: At, r: Run, spoken: string, engine: string): void {
  levels.fill(0);
  const text = named(spoken);
  if (!text) { useVoice.setState({ on: { at, phase: 'failed', done: '', now: '', since: Date.now(), message: r.why ?? 'Nothing was heard' } }); return; }
  const key = keyOf(at.host, at.sid), f = fieldOf(key)?.el, d = draftOf(at.host, at.sid);
  if (f) { const a = f.selectionStart, b = f.selectionEnd; edit(f, a, b, pieceOf(f.value.slice(0, a), text, f.value.slice(b))); } else writeDraft(at.host, at.sid, { text: d.text + pieceOf(d.text, text, '') });
  const n = r.pcm.reduce((s, x) => s + x.length, 0), pcm = new Int16Array(n);
  let i = 0; for (const x of r.pcm) { pcm.set(x, i); i += x.length; }
  useVoice.setState({ on: null, last: { at, spoken, text, engine, engines: r.engines, pcm, names: r.names } });
  buzz(8);
  if (!touchFirst()) requestAnimationFrame(() => fieldOf(key)?.el.focus({ preventScroll: true })); // to read it over, and Enter sends it
  clearTimeout(forget);
  forget = setTimeout(() => useVoice.setState({ last: null }), KEEP_MS);
}
export const dropDictated = (): void => useVoice.setState({ last: null });

/** The words in the box, as other words. False: they were changed, or are gone. */
function replace(l: Dictated, text: string): boolean {
  const f = fieldOf(keyOf(l.at.host, l.at.sid))?.el, now = f?.value ?? draftOf(l.at.host, l.at.sid).text, i = now.indexOf(l.text);
  if (i < 0) return false;
  if (f) editAround(f, i, i + l.text.length, text); else writeDraft(l.at.host, l.at.sid, { text: now.slice(0, i) + text + now.slice(i + l.text.length) });
  return true;
}
const patch = (l: Dictated, p: Partial<Dictated>): void => useVoice.setState(s => (s.last && s.last.pcm === l.pcm ? { last: { ...s.last, ...p } } : s));
const nowOf = (l: Dictated): Dictated | null => { const s = useVoice.getState().last; return s && s.pcm === l.pcm ? s : null; };

/** As it was meant: by Haiku, on the machine of the session. */
export async function cleanUp(l: Dictated): Promise<void> {
  if (l.busy) return;
  patch(l, { busy: 'clean', message: undefined });
  try {
    const { text } = await api.clean(l.at.host, { text: l.text, names: l.names, about: aboutOf(l.at.host, l.at.sid) }), now = nowOf(l);
    if (now && text === now.text) patch(now, { busy: undefined, message: 'There was nothing to clean up' });
    else if (now && replace(now, text)) patch(now, { text, busy: undefined, clean: true }); else patch(l, { busy: undefined });
  } catch (e) { patch(l, { busy: undefined, message: (e as Error).message }); }
}
export function asSpoken(l: Dictated): void { if (replace(l, l.spoken)) patch(l, { text: l.spoken, message: undefined, clean: false }); }

/** The same recording, written down by another engine. */
export function again(l: Dictated, engine: string): void {
  if (l.busy) return;
  patch(l, { busy: 'again', message: undefined });
  const ws = new WebSocket(wsUrl()), t = setTimeout(() => { ws.close(); }, WRITE_MS);
  let got = false;
  ws.onopen = () => {
    ws.send(JSON.stringify({ t: 'start', final: engine, names: l.names, live: false }));
    for (let i = 0; i < l.pcm.length; i += 16_000) ws.send(l.pcm.slice(i, i + 16_000).buffer);
    ws.send('{"t":"stop"}');
  };
  ws.onmessage = e => {
    let m: VoiceDown; try { m = JSON.parse(String(e.data)) as VoiceDown; } catch { return; }
    if (m.t === 'error') { got = true; patch(l, { busy: undefined, message: m.message }); ws.close(); }
    if (m.t !== 'final') return;
    got = true;
    const spoken = tidy(m.text), text = named(spoken), now = nowOf(l);
    if (now && text && replace(now, text)) patch(now, { spoken, text, engine: m.engine, busy: undefined, clean: false }); else patch(l, { busy: undefined });
    ws.close();
  };
  ws.onclose = () => { clearTimeout(t); if (!got) patch(l, { busy: undefined, message: 'The speech service can’t be reached' }); };
}
