// One full shell, wherever it is shown: in the sheet or in a pane of its own.

import { memo, useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { ShellInfo } from '@shared/types.ts';
import { useCoarse, useFiles, usePhone, useStickyCtrl } from './hooks.ts';
import { KeyRow } from './KeyRow.tsx';
import type { TermInfo } from './link.ts';
import { closeShell, restartShell, shellKey, typedDone, typedFor, useSheet } from './shells.ts';
import { mention, promptText, type SpecialKey } from './text.ts';
import { XTerm, type XTermHandle } from './XTerm.tsx';

export interface ShellTermProps {
  host: string;
  hostName: string;
  shell: ShellInfo;
  ref?: Ref<XTermHandle>;
  autoFocus?: boolean;
  onRestart?(s: ShellInfo): void; // a new shell took its place
  onClosed?(): void;
}

export const ShellTerm = memo(function ShellTerm({ host, hostName, shell, ref, autoFocus, onRestart, onClosed }: ShellTermProps) {
  const key = shellKey(host, shell.id);
  const term = useRef<XTermHandle | null>(null);
  useImperativeHandle(ref, () => term.current!, []);
  const phone = usePhone(), coarse = useCoarse();
  const [info, setInfo] = useState<Pick<TermInfo, 'phase' | 'code'>>({ phase: 'idle' });
  const onInfo = useCallback((i: TermInfo) => setInfo(x => (x.phase === i.phase && x.code === i.code ? x : { phase: i.phase, code: i.code })), []);
  const { ctrl, toggle, take } = useStickyCtrl();
  const [again, setAgain] = useState(false);
  const { busy, add } = useFiles(host, r => { const s = mention('shell', r.path, r.mime); return s !== null && !!term.current?.input(s); });

  const typed = useSheet(s => s.typed[key]);
  useEffect(() => {
    if (!typed || info.phase !== 'live') return;
    let off = false;
    void term.current?.ready(8000).then(({ ok, bracketed }) => {
      const t = typedFor(key);
      if (off || !ok || !t) return;
      typedDone(key);
      term.current?.paste(promptText(t.text, bracketed));
      if (t.run) term.current?.input('\r');
      term.current?.focus();
    });
    return () => { off = true; };
  }, [typed, info.phase, key]);

  const ended = !shell.alive || info.phase === 'exited';
  const code = info.phase === 'exited' && typeof info.code === 'number' ? info.code : shell.exitCode;
  const restart = async () => {
    setAgain(true);
    const s = await restartShell(host, shell);
    if (s) onRestart?.(s);
    setAgain(false);
  };
  const onKey = useCallback((k: SpecialKey) => term.current?.key(k, take()), [take]);
  const onText = useCallback((s: string) => { take(); term.current?.input(s); }, [take]);

  return (
    <div className="tm-shell">
      <XTerm ref={term} kind="shell" host={host} id={shell.id} label={`Shell on ${hostName}`} phone={phone} autoFocus={autoFocus}
        ctrl={ctrl} onCtrlUsed={take} onFiles={add} onInfo={onInfo}>
        {busy > 0 && <div className="tm-chip" role="status">Uploading {busy}</div>}
        {ended && (
          <div className="tm-bar" role="status">
            <span>{code === undefined ? 'Ended' : `Ended with code ${code}`}</span>
            <button className="btn" disabled={again} onClick={() => void restart()}>Start again</button>
            <button className="btn" onClick={() => void closeShell(host, shell.id).then(ok => { if (ok) onClosed?.(); })}>Close shell</button>
          </div>
        )}
      </XTerm>
      {coarse && !ended && <KeyRow ctrl={ctrl} onCtrl={toggle} onKey={onKey} onText={onText} />}
    </div>
  );
});
