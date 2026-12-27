// This browser: how the deck looks and behaves here. Everything takes effect as it changes.

import { useState } from 'react';
import { KeyTables } from '../dialogs/KeysDialog.tsx';
import { hasTouch } from '../dialogs/Dialog.tsx';
import { PREFS, RANGES, type Density, type Face, type Motion, type Prefs, type Spacing } from '../lib/prefs.ts';
import { useDeck, type Theme } from '../lib/store.ts';
import { canListen } from '../voice/voice.ts';
import { SAMPLES, type Tone } from '../lib/tones.ts';
import { Field, Pick, Slider, Toggle } from './controls.tsx';
import { ability, askPermission, type Ability } from './notify.ts';
import { Preview } from './Preview.tsx';

export type BrowserSection = 'appearance' | 'text' | 'chat' | 'voice' | 'notifications' | 'keys';
export const BROWSER: readonly { id: BrowserSection; label: string }[] = [
  { id: 'appearance', label: 'Appearance' }, { id: 'text', label: 'Text' }, { id: 'chat', label: 'Chat' }, { id: 'voice', label: 'Voice' }, { id: 'notifications', label: 'Notifications' }, { id: 'keys', label: 'Keys' },
];

const SIDE = 288;
const OWN: Record<BrowserSection, readonly (keyof Prefs)[]> = { appearance: ['opens', 'scale', 'density', 'motion', 'light', 'dark', 'tests'], text: ['chat', 'face', 'spacing', 'code', 'term'], chat: ['rows', 'pictures', 'enter', 'focusBox', 'images', 'times'], voice: ['voice', 'voiceWords'], notifications: ['notify'], keys: [] };

/** Puts a section back to what it was when the deck was new here. Null when it already is. */
export function useReset(section: BrowserSection): (() => void) | null {
  const prefs = useDeck(s => s.prefs), plain = useDeck(s => s.theme === 'system' && s.sideW === SIDE);
  const keys = OWN[section];
  if (keys.every(k => prefs[k] === PREFS[k]) && (section !== 'appearance' || plain)) return null;
  return () => {
    const s = useDeck.getState();
    s.setPrefs(Object.fromEntries(keys.map(k => [k, PREFS[k]])));
    if (section === 'appearance') s.set({ theme: 'system', sideW: SIDE });
  };
}

const MAC = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
const MOD = MAC ? '⌘' : 'Ctrl+';

export function BrowserView({ section }: { section: BrowserSection }) {
  switch (section) {
    case 'appearance': return <Appearance />;
    case 'text': return <Text />;
    case 'chat': return <Chat />;
    case 'voice': return <VoicePart />;
    case 'notifications': return <Notifications />;
    case 'keys': return <Keys />;
  }
}

function Appearance() {
  const p = useDeck(s => s.prefs), set = useDeck(s => s.setPrefs), theme = useDeck(s => s.theme), side = useDeck(s => s.sideW);
  return (
    <>
      <Pick<Theme> label="Theme" value={theme} options={[{ v: 'system', label: 'As the system' }, { v: 'light', label: 'Light' }, { v: 'dark', label: 'Dark' }]} onPick={v => useDeck.setState({ theme: v })} />
      <Pick<Prefs['opens']> label="Opens on" value={p.opens} options={[{ v: 'all', label: 'All' }, { v: 'front', label: 'Front page' }, { v: 'last', label: 'Last tab' }]} onPick={opens => set({ opens })} />
      <Tones mode="light" value={p.light} onPick={light => set({ light })} />
      <Tones mode="dark" value={p.dark} onPick={dark => set({ dark })} />
      <Slider label="Interface size" hint={hasTouch() ? 'Below 100%, only the type gets smaller: buttons stay big enough to hit' : undefined} value={p.scale} range={RANGES.scale} unit="%" onChange={scale => set({ scale })} holds />
      <Pick<Density> label="Session list" hint={{ comfortable: 'Three lines for each session', compact: 'Two lines for each session', minimal: 'One line for each session' }[p.density]} value={p.density} options={[{ v: 'comfortable', label: 'Comfortable' }, { v: 'compact', label: 'Compact' }, { v: 'minimal', label: 'Minimal' }]} onPick={density => set({ density })} />
      <Pick<Prefs['router']> label="OpenRouter beside the week" hint={{ used: 'If it was used in the last seven days', always: 'Wherever a server has a key for it', never: 'Only in the panel that opens there' }[p.router]} value={p.router} options={[{ v: 'used', label: 'When used' }, { v: 'always', label: 'Always' }, { v: 'never', label: 'Never' }]} onPick={router => set({ router })} />
      <Field label="Sidebar width" hint="Drag its edge to change it">
        <div className="set-num"><span className="num">{side} px</span><button type="button" className="btn" disabled={side === SIDE} onClick={() => useDeck.setState({ sideW: SIDE, sideOpen: true })}>Reset width</button></div>
      </Field>
      <Pick<Motion> label="Motion" value={p.motion} options={[{ v: 'system', label: 'As the system' }, { v: 'reduce', label: 'Reduced' }, { v: 'full', label: 'Full' }]} onPick={motion => set({ motion })} />
      <Toggle label="Show test sessions" hint="Sessions whose name begins with zz- are left out of the list, for trying things" checked={p.tests} onChange={tests => set({ tests })} />
    </>
  );
}

/** The colors of the light or the dark look: a small picture of each. */
function Tones({ mode, value, onPick }: { mode: 'light' | 'dark'; value: Tone; onPick: (t: Tone) => void }) {
  return (
    <Field label={mode === 'light' ? 'Light colors' : 'Dark colors'}>
      <div className="set-tones" role="radiogroup" aria-label={mode === 'light' ? 'Light colors' : 'Dark colors'}>
        {SAMPLES[mode].map(s => (
          <button key={s.tone} type="button" role="radio" aria-checked={value === s.tone} className="set-tone" onClick={() => onPick(s.tone)}>
            <span className="set-tone-p" style={{ background: s.bg }} aria-hidden="true"><i style={{ background: s.pane }}><b style={{ background: s.ink }} /><b style={{ background: s.tint }} /><b style={{ background: s.accent }} /></i></span>
            <span>{s.name}</span>
          </button>
        ))}
      </div>
    </Field>
  );
}

function Text() {
  const p = useDeck(s => s.prefs), set = useDeck(s => s.setPrefs);
  return (
    <>
      <Preview />
      <Slider label="Chat text" value={p.chat} range={RANGES.chat} unit="%" onChange={chat => set({ chat })} />
      <Pick<Face> label="Chat typeface" value={p.face} options={[{ v: 'literata', label: <span className="set-face f-lit">Literata</span> }, { v: 'hanken', label: <span className="set-face f-han">Hanken Grotesk</span> }, { v: 'system', label: <span className="set-face f-sys">System</span> }]} onPick={face => set({ face })} />
      <Pick<Spacing> label="Line spacing" value={p.spacing} options={[{ v: 'tight', label: 'Tight' }, { v: 'normal', label: 'Normal' }, { v: 'airy', label: 'Airy' }]} onPick={spacing => set({ spacing })} />
      <Slider label="Code text" hint="Code, diffs and command output" value={p.code} range={RANGES.code} unit="%" onChange={code => set({ code })} />
      <Slider label="Terminal text" hint="The interface size leaves terminals alone" value={p.term} range={RANGES.term} unit=" px" onChange={term => set({ term })} />
    </>
  );
}

function Chat() {
  const p = useDeck(s => s.prefs), set = useDeck(s => s.setPrefs);
  return (
    <>
      <Pick<Prefs['rows']> label="Rows around a conversation" hint={{ auto: 'Compact where the window is low, as on a laptop; roomy on a large screen', compact: 'The status and what is in flight share a row, and the message box is one line until it needs more', roomy: 'The status, what is in flight and the message box each have their own rows' }[p.rows]} value={p.rows} options={[{ v: 'auto', label: 'Automatic' }, { v: 'compact', label: 'Compact' }, { v: 'roomy', label: 'Roomy' }]} onPick={rows => set({ rows })} />
      <Pick<Prefs['pictures']> label="Pictures in a conversation" hint={p.pictures === 'beside' ? 'The newest are large, side by side; earlier ones stand beside the text. In a narrow pane each is large' : 'Each over the whole width, one for each run'} value={p.pictures} options={[{ v: 'beside', label: 'Beside the text' }, { v: 'large', label: 'Large' }]} onPick={pictures => set({ pictures })} />
      <Pick<Prefs['enter']> label="Send a message with" hint={p.enter === 'send' ? 'Shift+Enter adds a line' : 'Enter adds a line'} note={hasTouch() ? 'On a touch keyboard, Return always adds a line' : undefined} value={p.enter} options={[{ v: 'send', label: 'Enter' }, { v: 'newline', label: `${MOD}Enter` }]} onPick={enter => set({ enter })} />
      <Toggle label="Put the caret in the message box when a session opens" hint={hasTouch() ? 'Never on a touch screen, where it would bring up the keyboard' : undefined} checked={p.focusBox} onChange={focusBox => set({ focusBox })} />
      <Pick label="Images on a line" hint="The newest. The rest are one click away" value={String(p.images)} options={['0', '1', '2', '3'].map(v => ({ v, label: v === '0' ? 'None' : v }))} onPick={v => set({ images: Number(v) })} />
      <Pick<Prefs['times']> label="Times under your messages" value={p.times} options={[{ v: 'last', label: 'Last of a few in a row' }, { v: 'all', label: 'Every message' }]} onPick={times => set({ times })} />
    </>
  );
}

function VoicePart() {
  const p = useDeck(s => s.prefs), set = useDeck(s => s.setPrefs), here = useDeck(s => s.voice);
  return (
    <>
      {(!here || !canListen()) && <p className="lead">{!here ? 'This server has no speech service, so there is no microphone in the message box' : 'This browser gives a page the microphone only over https, or on the machine itself'}</p>}
      <Pick<Prefs['voice']> label="Written down by" hint={p.voice === 'whisper-small' ? 'Knows the names of the session. Ready about two seconds after you stop' : 'Ready in half a second, and misses more names'} note="While you speak, Parakeet shows the words either way. After dictating you can try the other one on the same recording" value={p.voice} options={[{ v: 'whisper-small', label: 'Whisper' }, { v: 'parakeet', label: 'Parakeet' }]} onPick={voice => set({ voice })} />
      <Field label="Names it should know" hint="One on a line. The session’s own names, its files and your machines are known already">
        <textarea className="txt set-words" rows={5} maxLength={4000} spellCheck={false} aria-label="Names it should know" value={p.voiceWords} onChange={e => set({ voiceWords: e.target.value })} />
      </Field>
      <p className="lead">What you say is written down on your own machines and kept nowhere. “Clean up” asks Haiku, with your plan</p>
    </>
  );
}

const CANNOT: Partial<Record<Ability, string>> = {
  missing: 'This browser has no notifications',
  insecure: 'Browsers allow notifications only over https, or on the machine itself',
  denied: 'This browser blocks notifications from the deck. Allow them in its settings for this site, then switch this on',
};
function Notifications() {
  const on = useDeck(s => s.prefs.notify), set = useDeck(s => s.setPrefs);
  const [can, setCan] = useState<Ability>(ability);
  const change = async (v: boolean) => {
    if (!v) { set({ notify: false }); return; }
    const a = await askPermission();
    setCan(a);
    if (a === 'granted') set({ notify: true });
  };
  return <Toggle label="Tell me when a session needs me" hint="A desktop notification, only while this tab is hidden. Clicking it opens the session" note={CANNOT[can] ?? (can === 'ask' ? 'Your browser asks once when you switch this on' : undefined)} checked={on && can === 'granted'} disabled={can === 'missing' || can === 'insecure'} onChange={v => void change(v)} />;
}

function Keys() {
  return (
    <>
      <p className="set-lead">Letters work outside fields, terminals and dialogs. {MOD}=, {MOD}- and {MOD}0 stay your browser’s own zoom.</p>
      <div className="keys set-keys"><KeyTables /></div>
    </>
  );
}
