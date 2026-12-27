// One machine: what it is doing now, the last three hours, and which sessions keep it busy.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ActivitySpan, HostInfo, HostSample } from '@shared/types.ts';
import { isOnline } from '../app/TopBar.tsx';
import { api } from '../lib/api.ts';
import { bytes, gb, gpuFacts, gpuName, pct, time, when } from '../lib/format.ts';
import { hostOf, isHere, useDeck, type HostEntry } from '../lib/store.ts';
import { StateIcon } from '../ui/Icon.tsx';
import { Dialog, Segments } from './Dialog.tsx';
import { HostChart, type Band } from './HostChart.tsx';
import { goMoment, goSession } from './go.ts';
import { HOURS, MIN, fetchHistory, upFor, withLive } from './hostData.ts';
import { useLocal } from '../local/local.ts';
import { LocalPart } from '../local/LocalPart.tsx';
import { RouterFacts } from '../openrouter/ModelPicker.tsx';

const MAX_BANDS = 12;

export function HostView({ host: want, onClose }: { host?: string; onClose: () => void }) {
  const hosts = useDeck(s => s.hosts);
  const [id, setId] = useState(() => want ?? (hosts.find(isOnline) ?? hosts[0])?.id ?? '');
  const h = hosts.find(x => x.id === id) ?? hosts[0];
  return (
    <Dialog label={h ? `Host ${h.name}` : 'Host'} title={h?.name ?? 'Host'} className="host" onClose={onClose} head={h?.info?.os ? <span className="mh-s ellipsis">{[h.info.hostname !== h.name ? h.info.hostname : '', h.info.os].filter(Boolean).join(', ')}</span> : undefined}>
      <div className="mb scroll" data-first tabIndex={-1}>
        {hosts.length > 1 && <Segments label="Host" value={h?.id ?? ''} options={hosts.map(x => ({ v: x.id, label: isHere(x) ? x.name : `${x.name} (offline)` }))} onPick={setId} />}
        {h ? <One key={h.id} h={h} /> : <p className="lead">No hosts yet.</p>}
      </div>
    </Dialog>
  );
}

function One({ h }: { h: HostEntry }) {
  const i = h.info, online = isHere(h);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t); }, []);
  if (!online && !i?.mem) return <p className="host-off" role="status">{offText(h)}</p>;
  return (
    <>
      {!online && <p className="host-off" role="status">{offText(h)}</p>}
      <Tiles i={i} />
      {online && <LocalModel host={h.id} />}
      {online && <RouterFacts host={h.id} />}
      <History h={h} now={now} online={online} />
      <Busiest h={h} />
      <Versions h={h} />
    </>
  );
}
const offText = (h: HostEntry): string => (h.info?.status === 'unauthorized' ? `Sign-in to ${h.name} failed` : h.link.state === 'connecting' ? 'Connecting' : h.info?.lastSeen ? `Offline since ${when(h.info.lastSeen)}` : `${h.name} is offline`);

function Tile({ label, value, of, v, sub, calm }: { label: string; value: string; of?: string; v?: number; sub?: string; calm?: boolean /* high is what it is for */ }) {
  return (
    <div className="tile">
      <span className="tile-l">{label}</span>
      <span className="tile-v num"><b>{value}</b>{of && <span>{of}</span>}</span>
      {v !== undefined && <span className="bar" role="meter" aria-label={label} aria-valuenow={Math.round(v)} aria-valuemin={0} aria-valuemax={100}><i className={v > 85 && !calm ? 'hot' : ''} style={{ width: `${Math.min(100, Math.max(0, v))}%` }} /></span>}
      {sub && <small className="num">{sub}</small>}
    </div>
  );
}
function Tiles({ i }: { i?: HostInfo }) {
  if (!i) return <div className="tiles" aria-busy="true"><div className="tile wait" /><div className="tile wait" /><div className="tile wait" /><div className="tile wait" /></div>;
  return (
    <div className={`tiles${i.gpus?.length ? ' tiles-gpu' : ''}`}>
      <Tile label="CPU" value={i.cpuPct === undefined ? '' : pct(i.cpuPct)} of={i.cores ? `of ${i.cores} cores` : undefined} v={i.cpuPct} />
      {i.mem && <Tile label="Memory" value={gb(i.mem.used, true)} of={`of ${gb(i.mem.total, true)} GB`} v={(i.mem.used / i.mem.total) * 100} />}
      {i.disk && <Tile label="Disk" value={gb(i.disk.used)} of={`of ${gb(i.disk.total)} GB`} v={(i.disk.used / i.disk.total) * 100} />}
      {i.load && <Tile label="Load" value={i.load[0].toFixed(2)} sub={`5 min ${i.load[1].toFixed(2)}, 15 min ${i.load[2].toFixed(2)}`} />}
      {i.gpus?.map((g, n) => { const of = i.gpus!.length > 1 ? ` ${n + 1}` : ''; return (
        <Fragment key={n}>
          <Tile label={`GPU${of}`} value={g.pct === undefined ? '' : pct(g.pct)} of={gpuName(g)} v={g.pct} calm sub={gpuFacts(g).join(', ') || undefined} />
          {g.mem && <Tile label={`Video memory${of}`} value={gb(g.mem.used, true)} of={`of ${gb(g.mem.total, true)} GB`} v={(g.mem.used / g.mem.total) * 100} />}
        </Fragment>
      ); })}
    </div>
  );
}

function History({ h, now, online }: { h: HostEntry; now: number; online: boolean }) {
  const [past, setPast] = useState<{ list: HostSample[]; error?: string } | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!online) return;
    const ac = new AbortController();
    const load = () => fetchHistory(h.id, ac.signal).then(list => setPast({ list }), e => { if (!ac.signal.aborted) setPast(p => ({ list: p?.list ?? [], error: (e as Error).message })); });
    void load();
    const t = setInterval(load, MIN);
    return () => { clearInterval(t); ac.abort(); };
  }, [h.id, online, tries]);

  // sessions that did anything in the window; the order is settled when the view opens, so rows hold still
  const live = useRef(h); live.current = h;
  const order = useMemo(() => live.current.sessions.filter(s => s.updatedAt > Date.now() - HOURS * 60 * MIN).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_BANDS).map(s => s.sid), [h.id, h.loaded]);
  const [spans, setSpans] = useState<ReadonlyMap<string, ActivitySpan[]>>(new Map());
  const minute = Math.floor(now / MIN);
  useEffect(() => {
    if (!online) return;
    let live = true;
    const queue = [...order];
    const work = async () => { for (let sid = queue.shift(); sid && live; sid = queue.shift()) { const id = sid; await api.activity(h.id, id).then(v => { if (live) setSpans(m => new Map(m).set(id, v)); }, () => { if (live) setSpans(m => (m.has(id) ? m : new Map(m).set(id, []))); }); } };
    void Promise.all([work(), work(), work()]);
    return () => { live = false; };
  }, [h.id, order, online, minute]);

  const bands = useMemo<Band[]>(() => order.flatMap(sid => { const s = h.sessions.find(x => x.sid === sid); return s ? [{ sid, name: s.name, state: s.state, spans: spans.get(sid) ?? [], loading: !spans.has(sid) }] : []; }), [order, spans, h.sessions]);
  const samples = useMemo(() => withLive(past?.list ?? [], h.info?.history ?? [], now), [past, h.info?.history, now]);
  const peak = samples.reduce<HostSample | undefined>((m, s) => (!m || s.cpu > m.cpu ? s : m), undefined);
  return (
    <section className="host-s">
      <h3>Last 3 hours{peak && <span className="num">Highest {pct(peak.cpu)} at {time(peak.t)}</span>}</h3>
      {samples.length > 0 ? <HostChart samples={samples} bands={bands} now={now} onMoment={(sid, t) => (t ? goMoment(h.id, sid, t) : goSession(h.id, sid))} />
        : past?.error ? <div className="trust bad" role="alert"><p>{past.error}</p><button type="button" className="btn" onClick={() => setTries(t => t + 1)}>Try again</button></div>
        : past || !online ? <p className="lead">No readings yet.</p> : <div className="hc wait" aria-busy="true" role="status" aria-label="Loading" />}
    </section>
  );
}

/** Nothing where none is set up, and nothing until that is known. */
function LocalModel({ host }: { host: string }) {
  return useLocal(host, true)?.status ? <section className="host-s"><h3>Local model</h3><LocalPart host={host} /></section> : null;
}

function Busiest({ h }: { h: HostEntry }) {
  const use = h.info?.sessions;
  // what the machine can feel: some CPU, or a real share of memory
  const rows = useMemo(() => [...(use ?? [])].filter(x => x.cpu >= 0.5 || x.mem > 50 * 2 ** 20).sort((a, b) => b.cpu - a.cpu || b.mem - a.mem).slice(0, 6), [use]);
  if (!use) return null;
  return (
    <section className="host-s">
      <h3>Busiest</h3>
      {rows.length === 0 ? <p className="lead">Nothing is using the machine.</p> : (
        <table className="ps num">
          <thead><tr><th scope="col">Session</th><th scope="col">CPU</th><th scope="col">Memory</th></tr></thead>
          <tbody>
            {rows.map(r => {
              const s = h.sessions.find(x => x.sid === r.sid);
              return (
                <tr key={r.sid}>
                  <td>{s ? <button type="button" className="ps-n" onClick={e => goSession(h.id, r.sid, e.shiftKey || e.metaKey ? 'beside' : 'focus')}><StateIcon state={s.state} /><span className="ellipsis">{s.name}</span>{s.model && <small>{s.model.label}</small>}</button> : <span className="ellipsis">{r.name}</span>}</td>
                  <td>{pct(r.cpu)}</td><td>{bytes(r.mem)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {rows.length > 0 && <p className="fine">100% is one full core.</p>}
    </section>
  );
}

function Versions({ h }: { h: HostEntry }) {
  const i = h.info, b = hostOf(useDeck.getState(), h.id)?.build;
  const rows: [string, string][] = [];
  if (i?.uptimeSec !== undefined) rows.push(['Machine', `Up ${upFor(i.uptimeSec)}`]);
  if (i?.cliVersion) rows.push(['Claude Code', i.cliVersion]);
  if (i?.gpus?.[0]?.driver) rows.push(['GPU driver', i.gpus[0].driver]);
  if (b) rows.push(['Deck', b.dev ? 'development' : `${b.sha.slice(0, 7)}, built ${when(b.builtAt)}`]);
  if (i?.disk?.mount) rows.push(['Disk at', i.disk.mount]);
  if (i?.latencyMs !== undefined && !h.self) rows.push(['Round trip', `${Math.round(i.latencyMs)} ms`]);
  if (!rows.length) return null;
  return <dl className="kv num">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}
