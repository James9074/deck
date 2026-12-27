// Three hours of CPU, and of the GPU where there is one, over one thin band per session. One time axis for all of it, so what the machine did
// and who was busy line up.
// Working is a solid band, waiting for you a hollow one: the shapes differ, not only the colors.

import { memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { ActivitySpan, HostSample, SessionState } from '@shared/types.ts';
import { pct, time } from '../lib/format.ts';
import { useUnit } from '../lib/prefs.ts';
import { StateIcon } from '../ui/Icon.tsx';
import { HOURS, MIN, clip, nearest, segments, stateAt, stats, ticks } from './hostData.ts';

export interface Band { sid: string; name: string; state: SessionState; spans: readonly ActivitySpan[]; loading?: boolean }
const D = { H: 148, GPU: 128, TOP: 10, BOTTOM: 22, GUT: 40, ROW: 28, RIGHT: 6 }; // in design pixels
const useSizes = () => { const u = useUnit(); return { u, H: D.H * u, GPU: D.GPU * u, TOP: D.TOP * u, BOTTOM: D.BOTTOM * u, GUT: D.GUT * u, ROW: D.ROW * u, RIGHT: D.RIGHT * u }; };
type Of = (s: HostSample) => number | undefined;
const CPU: Of = s => s.cpu, GPU: Of = s => s.gpu, VRAM: Of = s => s.vram;

export function HostChart({ samples, bands, now, onMoment }: { samples: readonly HostSample[]; bands: readonly Band[]; now: number; onMoment: (sid: string, t: number) => void }) {
  const { u, H, GPU: H2, TOP, BOTTOM, GUT, RIGHT } = useSizes(), gpu = useMemo(() => samples.some(s => s.gpu !== undefined || s.vram !== undefined), [samples]);
  const box = useRef<HTMLDivElement>(null), plot = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current!, m = () => setW(el.clientWidth);
    m();
    const ro = new ResizeObserver(m);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const narrow = w < 560 * u, labels = narrow ? 0 : Math.min(176 * u, Math.round(w * 0.24)); // band names sit left of the plot, or above their band
  const left = Math.max(GUT, labels), pw = Math.max(40, w - left - RIGHT);
  const to = Math.ceil(now / (MIN / 4)) * (MIN / 4), from = to - HOURS * 60 * MIN;
  const x = (t: number) => ((t - from) / (to - from)) * pw;
  const y = (v: number, h = H) => TOP + (1 - Math.min(100, Math.max(0, v)) / 100) * (h - TOP - BOTTOM);
  const at = hover === null ? null : Math.min(to, Math.max(from, hover));
  const sample = at === null ? undefined : nearest(samples, at);
  const shownAt = sample?.t ?? at;
  const s = useMemo(() => stats(samples), [samples]);
  const start = samples[0]?.t;

  const timeAt = (clientX: number) => { const r = plot.current!.getBoundingClientRect(); return from + ((clientX - r.left) / Math.max(1, r.width)) * (to - from); };
  const move = (e: PointerEvent) => { const t = timeAt(e.clientX); setHover(t < from - MIN || t > to + MIN ? null : t); };
  const keys = (e: KeyboardEvent) => {
    const d = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (d) { e.preventDefault(); setHover(h => Math.min(to, Math.max(from, (h ?? to) + d * MIN * (e.shiftKey ? 15 : 1)))); }
    else if (e.key === 'Home') { e.preventDefault(); setHover(from); } else if (e.key === 'End') { e.preventDefault(); setHover(to); }
    else if (e.key === 'Escape' && hover !== null) { e.preventDefault(); e.stopPropagation(); setHover(null); }
  };
  const busyThen = at === null ? [] : bands.flatMap(b => { const st = stateAt(b.spans, shownAt ?? at); return st ? [{ sid: b.sid, name: b.name, st }] : []; });
  const said = at === null ? '' : `${time(shownAt ?? at)}, ${sample ? [`CPU ${pct(sample.cpu)}`, sample.gpu === undefined ? '' : `GPU ${pct(sample.gpu)}`, sample.vram === undefined ? '' : `video memory ${pct(sample.vram)}`].filter(Boolean).join(', ') : 'no reading'}${busyThen.length ? `, ${busyThen.map(b => `${b.name} ${b.st === 'working' ? 'working' : 'waiting for you'}`).join(', ')}` : ''}`;
  const tip = at === null || w === 0 ? null : { x: left + x(shownAt ?? at), right: x(shownAt ?? at) > pw * 0.62 };

  return (
    <div className="hc" ref={box}>
      <div className="hc-in" tabIndex={0} role="group" aria-roledescription="chart" aria-label={chartLabel(s, samples)} onKeyDown={keys} onPointerMove={move} onPointerDown={move} onPointerLeave={e => { if (e.pointerType === 'mouse') setHover(null); }} onBlur={() => setHover(null)}>
        {w > 0 && (
          <>
            <svg className="hc-svg" width={w} height={H} aria-hidden="true">
              <g transform={`translate(${left} 0)`}>
                {[0, 50, 100].map(v => <g key={v}><line x1={0} x2={pw} y1={y(v)} y2={y(v)} className="hc-grid" /><text x={-8 * u} y={y(v) + 4 * u} textAnchor="end" className="hc-t">{v}%</text></g>)}
                {ticks(from, to, pw < 420 * u ? 60 : 30).map(t => <text key={t} x={x(t)} y={H - 5 * u} textAnchor={x(t) < 24 * u ? 'start' : x(t) > pw - 24 * u ? 'end' : 'middle'} className="hc-t">{time(t)}</text>)}
                {gpu && !narrow && <text x={-left} y={y(50) + 4 * u} className="hc-t">CPU</text>}
                <Line samples={samples} from={from} to={to} pw={pw} h={H} of={CPU} area />
                {s.now && at === null && <circle cx={x(s.now.t)} cy={y(s.now.cpu)} r={4} className="hc-dot" />}
                {sample && <circle cx={x(sample.t)} cy={y(sample.cpu)} r={4} className="hc-dot" />}
              </g>
            </svg>
            {gpu && (
              <svg className="hc-svg" width={w} height={H2} aria-hidden="true">
                <g transform={`translate(${left} 0)`}>
                  {[0, 50, 100].map(v => <g key={v}><line x1={0} x2={pw} y1={y(v, H2)} y2={y(v, H2)} className="hc-grid" /><text x={-8 * u} y={y(v, H2) + 4 * u} textAnchor="end" className="hc-t">{v}%</text></g>)}
                  <text x={narrow ? 4 * u : -left} y={narrow ? y(100, H2) - 2 * u : y(50, H2) + 4 * u} className="hc-t">GPU</text>
                  <Line samples={samples} from={from} to={to} pw={pw} h={H2} of={VRAM} dashed />
                  <Line samples={samples} from={from} to={to} pw={pw} h={H2} of={GPU} area />
                  {sample?.gpu !== undefined && <circle cx={x(sample.t)} cy={y(sample.gpu, H2)} r={4} className="hc-dot" />}
                  {sample?.vram !== undefined && <circle cx={x(sample.t)} cy={y(sample.vram, H2)} r={3.5} className="hc-dot v" />}
                </g>
              </svg>
            )}
            <div className="hc-plot" ref={plot} style={{ left, width: pw }} aria-hidden="true" />
            <div className={`hc-bands${narrow ? ' stack' : ''}`}>
              {bands.map(b => <BandRow key={b.sid} b={b} left={left} pw={pw} from={from} to={to} narrow={narrow} onMoment={onMoment} timeAt={timeAt} />)}
            </div>
            {at !== null && <div className="hc-cross" style={{ left: left + x(shownAt ?? at), top: TOP, bottom: 0 }} aria-hidden="true" />}
            {tip && (
              <div className={`hc-tip${tip.right ? ' flip' : ''}`} style={tip.right ? { right: w - tip.x + 10 } : { left: tip.x + 10 }} aria-hidden="true">
                <div className="num"><b>{sample ? pct(sample.cpu) : 'No reading'}</b> {sample && 'CPU'}<span>{time(shownAt ?? at!)}</span></div>
                {sample?.gpu !== undefined && <div className="num"><b>{pct(sample.gpu)}</b> GPU{sample.vram !== undefined && <span>{pct(sample.vram)} video memory</span>}</div>}
                {busyThen.slice(0, 5).map(b => <div key={b.sid}><i className={b.st} /><span className="ellipsis">{b.name}</span><small>{b.st === 'working' ? 'Working' : 'Needs you'}</small></div>)}
                {busyThen.length > 5 && <div><small>{busyThen.length - 5} more</small></div>}
              </div>
            )}
          </>
        )}
      </div>
      <p className="sr" aria-live="polite">{said}</p>
      <div className="hc-key"><span><i className="cpu" />{gpu ? 'CPU, GPU' : 'CPU'}</span>{samples.some(s => s.vram !== undefined) && <span><i className="vram" />Video memory</span>}{bands.length > 0 && <><span><i className="working" />Working</span><span><i className="waiting" />Needs you</span></>}{start !== undefined && start > from + 5 * MIN && <span className="hc-since">History starts {time(start)}</span>}</div>
    </div>
  );
}

const Line = memo(function Line({ samples, from, to, pw, h, of, area, dashed }: { samples: readonly HostSample[]; from: number; to: number; pw: number; h: number; of: Of; area?: boolean; dashed?: boolean }) {
  const { TOP, BOTTOM } = useSizes();
  const x = (t: number) => Math.round(((t - from) / (to - from)) * pw * 10) / 10, y = (v: number) => Math.round((TOP + (1 - Math.min(100, Math.max(0, v)) / 100) * (h - TOP - BOTTOM)) * 10) / 10;
  return (
    <>
      {segments(samples.filter(s => s.t >= from && s.t <= to && of(s) !== undefined)).map(run => {
        const pts = run.map(p => `${x(p.t)} ${y(of(p)!)}`).join('L'), a = run[0]!, b = run.at(-1)!;
        if (run.length === 1) return <circle key={a.t} cx={x(a.t)} cy={y(of(a)!)} r={1.5} className={dashed ? 'hc-one v' : 'hc-one'} />;
        return <g key={a.t}>{area && <path d={`M${x(a.t)} ${y(0)}L${pts}L${x(b.t)} ${y(0)}Z`} className="hc-area" />}<path d={`M${pts}`} className={dashed ? 'hc-line v' : 'hc-line'} /></g>;
      })}
    </>
  );
});

const BandRow = memo(function BandRow({ b, left, pw, from, to, narrow, onMoment, timeAt }: { b: Band; left: number; pw: number; from: number; to: number; narrow: boolean; onMoment: (sid: string, t: number) => void; timeAt: (x: number) => number }) {
  const { u, ROW } = useSizes();
  const perPx = (to - from) / pw;
  const spans = clip(b.spans, from, to, perPx * 1.5), width = (s: ActivitySpan) => Math.max(2, ((s.end - s.start) / (to - from)) * pw);
  return (
    <div className="hc-band" style={{ minHeight: ROW }}>
      <button type="button" className="hc-name" style={narrow ? undefined : { width: left - 12 * u }} title={`Open ${b.name}`} onClick={() => onMoment(b.sid, 0)}><StateIcon state={b.state} /><span className="ellipsis">{b.name}</span></button>
      <div className="hc-row" style={{ marginLeft: narrow ? left : 12 * u, width: pw }} role="presentation" onClick={e => { const t = timeAt(e.clientX); if (stateAt(clip(b.spans, from, to, perPx * 8), t)) onMoment(b.sid, t); }}>
        <svg width={pw} height={12} aria-hidden="true">
          <line x1={0} x2={pw} y1={6} y2={6} className="hc-base" />
          {spans.map(s => s.state === 'working'
            ? <rect key={`${s.start}w`} x={((s.start - from) / (to - from)) * pw} y={2} width={width(s)} height={8} rx={Math.min(2, width(s) / 2)} className="hc-work" />
            : <rect key={`${s.start}n`} x={((s.start - from) / (to - from)) * pw + 0.75} y={2.75} width={Math.max(1.5, width(s) - 1.5)} height={6.5} rx={Math.min(2, width(s) / 2)} className="hc-wait" />)}
        </svg>
      </div>
    </div>
  );
});

const chartLabel = (s: ReturnType<typeof stats>, samples: readonly HostSample[]): string => (samples.length && s.now && s.peak
  ? `CPU, last ${HOURS} hours. Now ${pct(s.now.cpu)}, average ${pct(s.avg)}, highest ${pct(s.peak.cpu)} at ${time(s.peak.t)}. Arrow keys read it minute by minute.` : `CPU, last ${HOURS} hours. No readings yet.`);
