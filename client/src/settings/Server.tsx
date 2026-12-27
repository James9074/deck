// One server. What it holds is its own, so every browser that opens it sees the same; a server that cannot be reached shows what was
// last known of it, and nothing can be changed.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { NodeInfo, NodeSettings, SpawnOptions, UpdateState } from '@shared/types.ts';
import { isOnline } from '../app/TopBar.tsx';
import { upFor } from '../dialogs/hostData.ts';
import { MODE_LABEL } from '../dialogs/spawn.ts';
import type { Choice } from '../dialogs/Dialog.tsx';
import { api } from '../lib/api.ts';
import { reloadGuards } from '../lib/deck.ts';
import { bytes, when } from '../lib/format.ts';
import { copyText } from '../lib/markdown.tsx';
import { isHere, useDeck, type HostEntry } from '../lib/store.ts';
import { Icon } from '../ui/Icon.tsx';
import { Field, ListField, NumberField, Pick, Sure, TextField, Toggle } from './controls.tsx';
import { HUB_STATE, hubName, listensOn, lockNote, lockedBy, plainTime, useNode, type Node } from './node.ts';

export function stateOf(h: HostEntry): { text: string; bad?: boolean } {
  if (h.link.restarting && !isHere(h)) return { text: 'Restarting' };
  if (h.info?.status === 'unauthorized') return { text: 'Sign-in failed', bad: true };
  if (isHere(h)) return { text: h.update?.status === 'building' || h.update?.status === 'restarting' ? 'Updating' : h.update?.available ? 'Update ready' : 'Online' };
  return { text: h.link.state === 'connecting' && !h.info ? 'Connecting' : 'Offline' };
}

export function ServerView({ h, narrow }: { h: HostEntry; narrow: boolean }) {
  const online = isHere(h), node = useNode(h.id, online), st = stateOf(h);
  const { info } = node;
  return (
    <>
      <div className={`set-h${narrow ? ' bare' : ''}`}><h3>{h.name}</h3><span className={`set-st${st.bad ? ' bad' : ''}`}>{info && online && !node.fresh && !node.error ? 'Loading' : st.text}</span></div>
      {!online && !h.link.restarting && (
        <p className="set-off" role="status">
          {h.info?.status === 'unauthorized' ? `Sign-in to ${h.name} failed.` : h.info?.lastSeen ? `${h.name} is offline since ${when(h.info.lastSeen)}.` : `${h.name} is offline.`}
          {h.node?.problem && ` ${h.node.problem}`}
          {info ? ` These are the last known values, as of ${when(node.at)}. They can be changed when it is back.` : ' Its settings show here once it has been reached.'}
        </p>
      )}
      {online && node.error && <div className="trust bad set-gap" role="alert"><p>{node.error}</p><button type="button" className="btn" onClick={() => void node.reload()}>Try again</button></div>}
      {!info && online && node.loading && !node.error && <div className="set-wait" role="status" aria-label="Loading"><i /><i /><i /><i /></div>}
      {info && <fieldset className="set-all" disabled={!online} inert={online && !node.fresh}><Parts h={h} node={node} info={info} online={online} /></fieldset>}
    </>
  );
}

function Parts({ h, node, info, online }: { h: HostEntry; node: Node; info: NodeInfo; online: boolean }) {
  const s = info.settings, { marks, save } = node;
  const note = (key: string): string | undefined => lockNote(info.locked, key) ?? (info.restartNeeded.includes(key) || info.restartNeeded.includes(key.split('.')[0]!) ? 'Takes effect after a restart' : undefined);
  const held = (key: string): boolean => lockedBy(info.locked, key) !== null;
  const names = {
    values: s.allowedHosts,
    onAdd: (v: string[]) => save('allowedHosts', { allowedHosts: [...s.allowedHosts, ...v] }, { 'allowedHosts.add': v }),
    onRemove: (v: string) => save('allowedHosts', { allowedHosts: s.allowedHosts.filter(x => x !== v) }, { 'allowedHosts.remove': [v] }),
  };
  return (
    <>
      <Group title="General" reset={resetFor(node, info, ['name'])}>
        <TextField label="Name" hint="Shown on the host tab" value={h.self || h.info?.named || node.named ? s.name : h.name} maxLength={80} disabled={held('name')} note={note('name')} mark={marks.name} onSave={v => save('name', { name: v })} />
        {info.about.hub && <Hub joined={info.about.hub} known={online} />}
      </Group>

      <Updates h={h} node={node} info={info} note={note('autoUpdate')} held={held('autoUpdate')} />

      <Spawn h={h} node={node} info={info} online={online} note={note} held={held} />

      <Group title="Shells" reset={resetFor(node, info, ['shell'])}>
        <TextField label="Shell program" hint="For new shells. Empty means the account’s login shell" mono value={s.shell ?? ''} placeholder="Login shell" disabled={held('shell')} note={note('shell')} mark={marks.shell} onSave={v => save('shell', { shell: v })} />
      </Group>

      <Storage h={h} node={node} info={info} note={note} held={held} />

      <Group title="Sessions" reset={resetFor(node, info, ['attachIdleSec'])}>
        <NumberField label="Unused attachments close after" hint={`Now ${plainTime(s.attachIdleSec)}. The session itself keeps running`} value={s.attachIdleSec} min={15} max={3600} unit="seconds" disabled={held('attachIdleSec')} note={note('attachIdleSec')} mark={marks.attachIdleSec} onSave={v => save('attachIdleSec', { attachIdleSec: v })} />
      </Group>

      <Group title="Security">
        <Field label="Listens on"><ul className="set-vals">{listensOn(info.about.bind, info.about.port).map(x => <li key={x}><code>{x}</code></li>)}</ul></Field>
        <ListField label="Names it answers to" hint="Besides localhost, the name of the machine and the addresses above" {...names} add="Add a name, like deck.example" disabled={held('allowedHosts')} note={note('allowedHosts')} mark={marks.allowedHosts} />
        <Token h={h} locked={lockedBy(info.locked, 'token')} />
      </Group>

      <About h={h} info={info} />
      <Restart h={h} node={node} info={info} />
    </>
  );
}

function Hub({ joined, known }: { joined: NonNullable<NodeInfo['about']['hub']>; known: boolean }) {
  const bad = known && joined.status === 'refused';
  return (
    <Field label="Hub" hint="It has a tab there too" note={known ? joined.error : undefined}>
      <span><code>{hubName(joined.url)}</code>{known && <span className={`set-hub${bad ? ' bad' : ''}`}>{HUB_STATE[joined.status]}</span>}</span>
    </Field>
  );
}

function Group({ title, reset, children }: { title?: string; reset?: (() => void) | null; children: ReactNode }) {
  return (
    <section className="set-s" aria-label={title}>
      {title && <div className="set-sh"><h4>{title}</h4>{reset && <button type="button" className="btn set-r" onClick={reset}>Reset</button>}</div>}
      {children}
    </section>
  );
}
/** Back to this server's own defaults. Null when it has them, or when there is nothing to change. */
function resetFor(node: Node, info: NodeInfo, keys: (keyof NodeSettings)[]): (() => void) | null {
  const off = keys.filter(k => lockedBy(info.locked, k) === null && JSON.stringify(info.settings[k]) !== JSON.stringify(info.defaults[k]));
  return off.length ? () => { for (const k of off) node.save(k === 'spawn' ? 'spawn.model' : k, { [k]: info.defaults[k] }, { [k]: null }); } : null;
}

/* ----------------------------------------------------------------- updates */

function updateText(u: UpdateState): string {
  switch (u.status) {
    case 'unavailable': return 'Not running from a release, so it does not update itself';
    case 'checking': return 'Checking';
    case 'building': return u.available ? `Building ${u.available.sha.slice(0, 7)}` : 'Building';
    case 'ready': return u.blockedBy ? `Ready. Waiting because ${u.blockedBy}` : 'Ready to switch over';
    case 'restarting': return 'Restarting';
    case 'failed': return u.error ? `Failed: ${u.error}` : 'Failed';
    default: return u.available ? `${u.available.sha.slice(0, 7)} is ready: ${u.available.subject}${u.available.commits > 1 ? `, and ${u.available.commits - 1} more` : ''}` : 'Up to date';
  }
}

function Updates({ h, node, info, note, held }: { h: HostEntry; node: Node; info: NodeInfo; note?: string; held: boolean }) {
  const u = h.update, b = info.about.build, [busy, setBusy] = useState(''), [error, setError] = useState('');
  const act = async (a: 'check' | 'apply') => {
    setBusy(a); setError('');
    try { const next = await api.updateAct(h.id, a); useDeck.getState().patchHost(h.id, { update: next }); } catch (e) { setError((e as Error).message); }
    setBusy('');
  };
  const can = !!u && u.status !== 'unavailable', at = !!u && ['checking', 'building', 'restarting'].includes(u.status);
  return (
    <Group title="Updates">
      <Field label="State" hint={u?.lastCheck && can ? `Checked ${when(u.lastCheck)}` : undefined} mark={error ? { s: 'bad', text: error } : undefined}>
        <div className="set-do"><span className={u?.status === 'failed' ? 'bad' : ''}>{u ? updateText(u) : 'Not known'}</span></div>
        {can && (
          <div className="set-btns">
            <button type="button" className="btn" disabled={at || !!busy} onClick={() => void act('check')}>{busy === 'check' || u.status === 'checking' ? 'Checking' : 'Check now'}</button>
            {u.available && <button type="button" className="btn pri" disabled={at || !!busy} onClick={() => void act('apply')}>{busy === 'apply' ? 'Starting' : 'Update now'}</button>}
          </div>
        )}
      </Field>
      <Field label="Version"><span className="num">{b.dev ? 'Development' : b.sha.slice(0, 7)}, built {when(b.builtAt)}</span></Field>
      <Toggle label="Update automatically" hint="New versions are built first, then switched to when nothing is being sent" checked={info.settings.autoUpdate} disabled={held} note={note} mark={node.marks.autoUpdate} onChange={v => node.save('autoUpdate', { autoUpdate: v })} />
      <Field label="Last rollback">{u?.rolledBack ? <span>{u.rolledBack.sha.slice(0, 7)}, {when(u.rolledBack.at)}: {u.rolledBack.reason}</span> : <span className="set-none">None</span>}</Field>
    </Group>
  );
}

/* ------------------------------------------------------------ new sessions */

const SHOWN = 8;
function Spawn({ h, node, info, online, note, held }: { h: HostEntry; node: Node; info: NodeInfo; online: boolean; note: (k: string) => string | undefined; held: (k: string) => boolean }) {
  const s = info.settings.spawn;
  const [o, setO] = useState<SpawnOptions | null>(null), [all, setAll] = useState(false);
  useEffect(() => { if (!online) return; let live = true; api.spawnOptions(h.id).then(v => { if (live) setO(v); }, () => { /* what is set still shows */ }); return () => { live = false; }; }, [h.id, online]);
  const put = (key: 'model' | 'effort' | 'permissionMode', v: string) => node.save(`spawn.${key}`, { spawn: { ...s, [key]: v || undefined } }, { [`spawn.${key}`]: v || null });
  const list = <T extends { v: string; label: ReactNode }>(have: T[], now: string | undefined, label: string): Choice<string>[] => [{ v: '', label: 'Default' }, ...have, ...(now && !have.some(x => x.v === now) ? [{ v: now, label }] : [])];
  const models = o?.models ?? [], shown = all || models.length <= SHOWN + 1 ? models : models.filter((m, i) => i < SHOWN || m.id === s.model);
  const off = held('spawn'), marks = node.marks, err = marks.spawn;
  return (
    <Group title="New sessions" reset={resetFor(node, info, ['spawn'])}>
      <Pick label="Model" hint="Until you choose something else yourself" value={s.model ?? ''} disabled={off} note={note('spawn')} mark={marks['spawn.model'] ?? err} options={list(shown.map(m => ({ v: m.id, label: m.label })), s.model, s.model ?? '')} onPick={v => put('model', v)} more={shown.length < models.length ? { label: `${models.length - shown.length} more`, run: () => setAll(true) } : undefined} />
      <Pick label="Effort" value={s.effort ?? ''} disabled={off} mark={marks['spawn.effort']} options={list((o?.efforts ?? []).map(x => ({ v: x, label: x })), s.effort, s.effort ?? '')} onPick={v => put('effort', v)} />
      <Pick label="Permissions" value={s.permissionMode ?? ''} disabled={off} mark={marks['spawn.permissionMode']} options={list((o?.permissionModes ?? []).map(m => ({ v: m.id, label: MODE_LABEL[m.id] ?? m.label })), s.permissionMode, MODE_LABEL[s.permissionMode ?? ''] ?? s.permissionMode ?? '')} onPick={v => put('permissionMode', v)} />
      <Pick label="Worktree" value={s.worktree ? 'new' : 'place'} disabled={off} mark={marks['spawn.worktree']} options={[{ v: 'new', label: 'New worktree' }, { v: 'place', label: 'Work in place' }]} onPick={v => node.save('spawn.worktree', { spawn: { ...s, worktree: v === 'new' } }, { 'spawn.worktree': v === 'new' })} />
    </Group>
  );
}

/* ----------------------------------------------------------------- storage */

function Storage({ h, node, info, note, held }: { h: HostEntry; node: Node; info: NodeInfo; note: (k: string) => string | undefined; held: (k: string) => boolean }) {
  const g = info.storage, s = info.settings, { marks, save, run } = node;
  const clear = (what: 'versions' | 'thumbs' | 'uploads') => run(`clear.${what}`, () => api.clearStored(h.id, what));
  const size = (label: string, hint: string, n: number, what?: 'versions' | 'thumbs' | 'uploads', sure = '') => (
    <Field label={label} hint={hint} mark={what && marks[`clear.${what}`]?.s !== 'ok' ? marks[`clear.${what}`] : undefined}>
      <div className="set-num"><span className="num set-size">{bytes(n)}</span>{what && <Sure label="Clear" sure={sure} disabled={n === 0} busy={marks[`clear.${what}`]?.s === 'busy' ? 'Clearing' : undefined} onGo={() => clear(what)} />}</div>
    </Field>
  );
  return (
    <Group title="Storage" reset={resetFor(node, info, ['versionsMb', 'uploadsDays'])}>
      {size('Image versions', 'Older copies of images that were written again', g.versions, 'versions', 'Delete the copies')}
      <NumberField label="Keep versions up to" value={s.versionsMb} min={0} max={10_000} unit="MB" disabled={held('versionsMb')} note={note('versionsMb')} mark={marks.versionsMb} onSave={v => save('versionsMb', { versionsMb: v })} />
      {size('Uploads', 'Files you attached. Those from the last hour stay', g.uploads, 'uploads', 'Delete the files')}
      <NumberField label="Keep uploads for" value={s.uploadsDays} min={1} max={365} unit={s.uploadsDays === 1 ? 'day' : 'days'} disabled={held('uploadsDays')} note={note('uploadsDays')} mark={marks.uploadsDays} onSave={v => save('uploadsDays', { uploadsDays: v })} />
      {size('Thumbnails', 'Made again when they are needed', g.thumbs, 'thumbs', 'Delete them')}
      {size('Releases', 'This version of the deck, and those kept to go back to', g.releases)}
      {size('In total', `In ${info.about.dataDir}`, g.total)}
    </Group>
  );
}

/* ---------------------------------------------------------------- security */

function Token({ h, locked }: { h: HostEntry; locked: string | null }) {
  const [st, set] = useState<{ s: 'idle' | 'asked' | 'busy' } | { s: 'done'; token: string }>({ s: 'idle' }), [error, setError] = useState(''), [copied, setCopied] = useState(false);
  const token = st.s === 'done' ? st.token : '';
  useEffect(() => { if (!token) return; const busy = () => true; reloadGuards.add(busy); return () => { reloadGuards.delete(busy); }; }, [token]); // it is not shown twice
  const go = async () => {
    set({ s: 'busy' }); setError('');
    try { set({ s: 'done', token: (await api.rotateToken(h.id)).token }); } catch (e) { setError((e as Error).message); set({ s: 'idle' }); }
  };
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { if (token) { field.current?.focus(); field.current?.select(); } }, [token]);
  const hub = useDeck(s => s.hub);
  const why = locked ? `Held by ${locked} on that machine. Change it there` : hub ? `The hub does not use it. Open ${h.name} under its own address to replace it` : !h.self ? `This page reaches ${h.name} through another server, which signs in there with that token. Open ${h.name} under its own address to replace it` : undefined;
  return (
    <Field label="Sign-in token" hint="Opens everything here: every session, shell and file" note={why} mark={error ? { s: 'bad', text: error } : undefined}>
      {st.s === 'idle' && <div className="set-btns"><button type="button" className="btn" disabled={!!why} onClick={() => set({ s: 'asked' })}>Make a new token</button></div>}
      {(st.s === 'asked' || st.s === 'busy') && (
        <div className="set-warn" role="alert">
          <p>The old token stops working at once. Every other browser is signed out, and other servers that reach this one need the new token in their hosts.json, and then a restart. This browser stays signed in.</p>
          <div className="set-btns"><button type="button" className="btn bad" disabled={st.s === 'busy'} onClick={() => void go()}>{st.s === 'busy' ? 'Making it' : 'Replace the token'}</button><button type="button" className="btn" disabled={st.s === 'busy'} onClick={() => set({ s: 'idle' })}>Cancel</button></div>
        </div>
      )}
      {st.s === 'done' && (
        <div className="set-warn new" role="status">
          <p>Copy it now. It is shown only this once.</p>
          <div className="set-token"><input ref={field} className="txt mono" readOnly value={st.token} aria-label="New token" onFocus={e => e.currentTarget.select()} /><button type="button" className="btn" onClick={() => void copyText(st.token).then(ok => { setCopied(ok); if (!ok) field.current?.select(); })}><Icon name={copied ? 'check' : 'copy'} size={15} />{copied ? 'Copied' : 'Copy'}</button></div>
          <div className="set-btns"><button type="button" className="btn" onClick={() => { set({ s: 'idle' }); setCopied(false); }}>I have it</button></div>
        </div>
      )}
    </Field>
  );
}

/* -------------------------------------------------------------- about, restart */

const PLATFORM: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
function About({ h, info }: { h: HostEntry; info: NodeInfo }) {
  const a = info.about, [now, setNow] = useState(() => Date.now()), online = isOnline(h);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const rows = useMemo<[string, string, boolean?][]>(() => [
    ['Server id', a.hostId, true],
    ['Version', a.build.dev ? 'Development' : a.build.sha, true],
    ['Claude Code', a.cliVersion ?? 'Not known'],
    ['Node', a.node], ['System', [h.info?.os ?? PLATFORM[a.platform] ?? a.platform].join('')],
    ['Process', `${a.pid}${a.launcher ? ', under its launcher' : ', started by hand'}`],
    ['Running', online ? `${upFor(Math.max(0, (now - a.startedAt) / 1000))}, since ${when(a.startedAt)}` : `Since ${when(a.startedAt)}, when last seen`],
    ['Data', a.dataDir, true], ['Settings', a.configDir, true], ['Claude’s files', a.claudeDir, true], ['Claude program', a.claudeBin, true],
    ...(a.remote ? [['Updates from', a.remote, true] as [string, string, boolean]] : []),
  ], [a, h.info?.os, now, online]);
  return <Group title="About"><dl className="set-dl num">{rows.filter(r => r[1]).map(([k, v, mono]) => <div key={k}><dt>{k}</dt><dd>{mono ? <code>{v}</code> : v}</dd></div>)}</dl></Group>;
}

function Restart({ h, node, info }: { h: HostEntry; node: Node; info: NodeInfo }) {
  const [st, set] = useState<'' | 'busy' | 'done' | 'late'>(''), [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const go = async () => {
    const was = `${info.about.pid}/${info.about.startedAt}`;
    set('busy'); setError('');
    try { await api.restart(h.id); } catch (e) { setError((e as Error).message); set(''); return; }
    for (const until = Date.now() + 60_000; Date.now() < until && alive.current;) {
      await new Promise(r => setTimeout(r, 800));
      const n = alive.current ? await api.settings(h.id).catch(() => null) : null;
      if (n && `${n.about.pid}/${n.about.startedAt}` !== was) { await node.reload(); if (alive.current) set('done'); return; }
    }
    if (alive.current) set('late');
  };
  return (
    <Group title="Restart">
      <Field label="Restart the server" hint="Sessions and shells keep running. Open pages reconnect by themselves" note={info.about.launcher ? undefined : 'It was not started by its launcher, so nothing would start it again. Restart it where it was started'} mark={error ? { s: 'bad', text: error } : st === 'late' ? { s: 'bad', text: 'It has not come back yet. Look at it on that machine' } : undefined}>
        <div className="set-btns"><button type="button" className="btn" disabled={!info.about.launcher || st === 'busy'} onClick={() => void go()}>{st === 'busy' ? 'Restarting' : 'Restart'}</button>{st === 'done' && <span className="set-ok" role="status"><Icon name="check" size={13} />Restarted</span>}</div>
      </Field>
    </Group>
  );
}
