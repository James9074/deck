// Add a server: a code, the command to run on the machine, and the moment it is there.

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Dialog } from '../dialogs/Dialog.tsx';
import { leave } from '../dialogs/leave.ts';
import { AUTO, arrival, clock, codeText, ensureInvite, isLive, joinCommand, newInvite, setupCommand, useInvite, windowsCommand, type Invite } from '../lib/invite.ts';
import { copyText } from '../lib/markdown.tsx';
import { isOnline, useDeck, type HostEntry } from '../lib/store.ts';
import { Icon, StateIcon } from '../ui/Icon.tsx';
import '../styles/hub.css';

/** `host`: one that is here already joins again. */
export function AddServer({ host, onClose }: { host?: string; onClose: () => void }) {
  const { at: any, busy, error, renewed } = useInvite(), at = any?.again === host ? any : null, come = useDeck(s => arrival(at, s.hosts));
  const name = useDeck(s => s.hosts.find(h => h.id === host)?.name), title = host ? `Join ${name ?? host} again` : 'Add a server';
  const [, tick] = useState(0), now = Date.now();
  useEffect(() => ensureInvite(host), [host]);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 500); return () => clearInterval(t); }, []);
  const over = !!at && !come && !isLive(at, now), done = over && renewed >= AUTO;
  useEffect(() => { // a page left open does not hand out codes all night
    if (!over || done) return;
    const go = () => { if (document.visibilityState === 'visible') void newInvite(true, host); };
    go();
    document.addEventListener('visibilitychange', go);
    return () => document.removeEventListener('visibilitychange', go);
  }, [over, done]);
  return (
    <Dialog label={title} title={title} className="add" onClose={onClose}>
      {come ? <Come h={come} /> : (
        <>
          <div className="mb scroll">
            <p className="lead">{host ? 'Run one command on that machine. It gets a new key, keeps its tab and its name, and whoever used the old key is cut off.' : 'Run one command on the machine. It connects to this hub by itself, so nothing has to be opened on its network.'}</p>
            {error ? <div className="trust bad" role="alert"><p>{error}</p><button type="button" className="btn" disabled={busy} onClick={() => void newInvite(false, host)}>Try again</button></div>
              : <Code at={at} busy={busy} over={done} renewed={renewed} now={now} onNew={() => void newInvite(false, host)} />}
            <Way title={host ? 'On that machine' : 'A machine that has the deck'} text={at && joinCommand(at)} off={over} first />
            {!host && <Way title="A new machine" text={at && setupCommand(at)} off={over}>Needs Node 22.12 or newer, git, tar and claude. On Linux also python3, make and g++. <code>install</code> prints the command that starts the deck: run that one too.</Way>}
            {!host && <Way title="A Windows PC" text={windowsCommand(at?.hub || location.origin)} off={false}>In PowerShell, on a PC with Ubuntu in WSL. The deck runs in Ubuntu, where Claude has the PC’s GPU. It asks for the code at the end. If the browser there warns about this page, that PC has to trust your hub’s certificate first.</Way>}
          </div>
          <p className="add-f" role="status">{at && !over ? <><StateIcon state="working" title="" />Waiting for the machine</> : error ? 'There is no code yet' : done ? 'Nothing is waiting: the code has run out' : 'Making a code'}</p>
        </>
      )}
    </Dialog>
  );
}

function Code({ at, busy, over, renewed, now, onNew }: { at: Invite | null; busy: boolean; over: boolean; renewed: number; now: number; onNew: () => void }) {
  const left = at ? at.until - now : 0;
  return (
    <div className={`add-c${over ? ' over' : ''}`}>
      <output className="add-n" aria-label="Code">{at ? codeText(at.code) : <i />}</output>
      <div className="add-t">
        {over ? <span>This code has run out.</span>
          : <span>{renewed > 0 && 'The last code ran out, this is a new one. '}Good once, for another <b className={`num${at && left < 60_000 ? ' soon' : ''}`} role="timer" aria-live="off">{at ? clock(left) : '10:00'}</b></span>}
        <button type="button" className={`btn${over ? ' pri' : ''}`} disabled={busy} onClick={onNew}>New code</button>
      </div>
    </div>
  );
}

function Way({ title, text, off, first, children }: { title: string; text: string | null; off: boolean; first?: boolean; children?: ReactNode }) {
  const [said, say] = useState('Copy');
  useEffect(() => { if (said === 'Copy') return; const t = setTimeout(() => say('Copy'), 2000); return () => clearTimeout(t); }, [said]);
  return (
    <section className="add-w" aria-label={title}>
      <h3>{title}</h3>
      {children && <p className="fine">{children}</p>}
      <div className={`add-cmd${off ? ' off' : ''}`}>
        <pre className="scroll" tabIndex={0} aria-label={`Command: ${title}`}>{text?.split('\n').map(line => <div key={line}>{line.split(' ').map((w, i) => <Fragment key={i}>{i > 0 && ' '}<span>{w}</span></Fragment>)}</div>)}</pre>
        <button type="button" className="btn" disabled={!text || off} {...(first ? { 'data-first': true } : {})} aria-label={`Copy the command: ${title}`} onClick={() => void copyText(text!).then(ok => say(ok ? 'Copied' : 'Select it'))}>
          <Icon name={said === 'Copied' ? 'check' : 'copy'} size={15} /><span aria-live="polite">{said}</span>
        </button>
      </div>
    </section>
  );
}

const LATE_MS = 20_000;
/** It is here, or has at least used its code. */
function Come({ h }: { h: HostEntry }) {
  const on = isOnline(h), [late, setLate] = useState(false);
  useEffect(() => { setLate(false); if (on) return; const t = setTimeout(() => setLate(true), LATE_MS); return () => clearTimeout(t); }, [on, h.id]);
  const what = [h.info?.os, h.info?.cores ? `${h.info.cores} cores` : ''].filter(Boolean).join(', ');
  return (
    <div className="mb scroll add-y">
      <span className={`add-ok${on ? ' on' : ''}`}>{on ? <Icon name="check" size={30} /> : <StateIcon state="working" title="" />}</span>
      <div role="status">
        <h3>{on ? `${h.name} is connected` : `${h.name} has joined`}</h3>
        <p className="lead">{on ? what || 'It has a tab of its own now' : h.node?.problem ?? (late ? 'It has not connected yet. Is the deck running there? On a new machine, run the command that install printed.' : 'Waiting for it to connect')}</p>
      </div>
      <div className="set-btns">
        <button type="button" className="btn pri" data-first onClick={() => leave(() => useDeck.getState().setTab(h.id))}>Open {h.name}</button>
        <button type="button" className="btn" onClick={() => void newInvite()}>Add another</button>
      </div>
    </div>
  );
}
