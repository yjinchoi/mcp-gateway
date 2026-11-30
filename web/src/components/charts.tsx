import { useEffect, useRef, useState } from 'react';
import { fmtMs, fmtNum } from '../util';

export interface Point {
  t: number;
  requests: number;
  errors: number;
  avgMs: number | null;
}

/** Fills missing buckets so the time axis is continuous. */
export function fillSeries(series: Point[], since: number, bucketMs: number): Point[] {
  const map = new Map(series.map((p) => [p.t, p]));
  const out: Point[] = [];
  const start = Math.floor(since / bucketMs) * bucketMs;
  for (let t = start; t <= Date.now(); t += bucketMs) out.push(map.get(t) ?? { t, requests: 0, errors: 0, avgMs: null });
  return out;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.floor(e!.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const timeLabel = (t: number, bucketMs: number) => {
  const d = new Date(t);
  return bucketMs >= 3 * 3_600_000
    ? `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}시`
    : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const H = 200;
const PAD = { l: 44, r: 12, t: 12, b: 26 };

/** Stacked columns: successful requests + errors per time bucket. */
export function RequestsChart({ data, bucketMs }: { data: Point[]; bucketMs: number }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const max = niceMax(Math.max(0, ...data.map((d) => d.requests)));
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const band = iw / Math.max(1, data.length);
  const bw = Math.max(1, Math.min(24, band - 2));
  const y = (v: number) => PAD.t + ih - (v / max) * ih;
  const ticks = [0, max / 2, max];
  const labelEvery = Math.ceil(data.length / Math.max(2, Math.floor(iw / 70)));
  const h = hover != null ? data[hover] : null;

  return (
    <div className="chart" ref={ref}>
      <div className="legend" aria-hidden="true">
        <span>
          <i className="sw sw-ok" /> 성공
        </span>
        <span>
          <i className="sw sw-err" /> 오류·시간 초과
        </span>
      </div>
      <svg width={W} height={H} role="img" aria-label="시간대별 요청 수" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line className="grid" x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} />
            <text className="axis" x={PAD.l - 6} y={y(t) + 4} textAnchor="end">
              {fmtNum(t)}
            </text>
          </g>
        ))}
        {data.map((d, i) => {
          const x = PAD.l + i * band + (band - bw) / 2;
          const ok = d.requests - d.errors;
          const okH = (ok / max) * ih;
          const errH = (d.errors / max) * ih;
          const r = Math.min(4, bw / 2);
          return (
            <g key={d.t}>
              {ok > 0 && <path className="bar-ok" d={topRounded(x, y(ok), bw, okH, d.errors > 0 ? 0 : r)} />}
              {d.errors > 0 && <path className="bar-err" d={topRounded(x, y(d.requests), bw, Math.max(1, errH - (ok > 0 ? 2 : 0)), r)} />}
              {i % labelEvery === 0 && (
                <text className="axis" x={x + bw / 2} y={H - 8} textAnchor="middle">
                  {timeLabel(d.t, bucketMs)}
                </text>
              )}
              <rect x={PAD.l + i * band} y={PAD.t} width={band} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} />
            </g>
          );
        })}
        {hover != null && <line className="cross" x1={PAD.l + hover * band + band / 2} x2={PAD.l + hover * band + band / 2} y1={PAD.t} y2={PAD.t + ih} />}
      </svg>
      {h && (
        <div className="tip" style={{ left: Math.min(W - 160, PAD.l + hover! * band + band / 2 + 8) }}>
          <div className="tip-title">{timeLabel(h.t, bucketMs)}</div>
          <div>
            <i className="sw sw-ok" /> 성공 <b>{fmtNum(h.requests - h.errors)}</b>
          </div>
          <div>
            <i className="sw sw-err" /> 오류 <b>{fmtNum(h.errors)}</b>
          </div>
        </div>
      )}
    </div>
  );
}

function topRounded(x: number, y: number, w: number, h: number, r: number): string {
  if (h <= 0) return '';
  r = Math.min(r, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** Average latency per bucket, single series line with crosshair. */
export function LatencyChart({ data, bucketMs }: { data: Point[]; bucketMs: number }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const vals = data.map((d) => d.avgMs);
  const max = niceMax(Math.max(10, ...vals.filter((v): v is number => v != null)));
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const step = iw / Math.max(1, data.length - 1);
  const x = (i: number) => PAD.l + i * step;
  const y = (v: number) => PAD.t + ih - (v / max) * ih;
  // Break the line at empty buckets instead of interpolating.
  let d = '';
  let pen = false;
  vals.forEach((v, i) => {
    if (v == null) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(i)},${y(v)}`;
    pen = true;
  });
  const ticks = [0, max / 2, max];
  const labelEvery = Math.ceil(data.length / Math.max(2, Math.floor(iw / 70)));
  const h = hover != null ? data[hover] : null;
  return (
    <div className="chart" ref={ref}>
      <svg
        width={W}
        height={H}
        role="img"
        aria-label="시간대별 평균 응답 시간"
        onMouseMove={(e) => {
          const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const i = Math.round((e.clientX - rect.left - PAD.l) / step);
          setHover(i >= 0 && i < data.length ? i : null);
        }}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line className="grid" x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} />
            <text className="axis" x={PAD.l - 6} y={y(t) + 4} textAnchor="end">
              {fmtMs(Math.round(t))}
            </text>
          </g>
        ))}
        {data.map(
          (p, i) =>
            i % labelEvery === 0 && (
              <text key={p.t} className="axis" x={x(i)} y={H - 8} textAnchor="middle">
                {timeLabel(p.t, bucketMs)}
              </text>
            ),
        )}
        <path className="line" d={d} />
        {vals.map((v, i) =>
          // Isolated points (no neighbour on either side) would be invisible as a line.
          v != null && vals[i - 1] == null && vals[i + 1] == null ? <circle key={i} className="marker" cx={x(i)} cy={y(v)} r={4} /> : null,
        )}
        {hover != null && (
          <>
            <line className="cross" x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={PAD.t + ih} />
            {vals[hover] != null && <circle className="marker" cx={x(hover)} cy={y(vals[hover]!)} r={4.5} />}
          </>
        )}
      </svg>
      {h && (
        <div className="tip" style={{ left: Math.min(W - 160, x(hover!) + 8) }}>
          <div className="tip-title">{timeLabel(h.t, bucketMs)}</div>
          <div>
            평균 응답 <b>{fmtMs(h.avgMs)}</b>
          </div>
          <div>
            요청 <b>{fmtNum(h.requests)}</b>
          </div>
        </div>
      )}
    </div>
  );
}
