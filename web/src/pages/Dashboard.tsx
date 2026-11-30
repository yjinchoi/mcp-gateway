import { useState } from 'react';
import { type Server, get, qs } from '../api';
import type { AppCtx } from '../App';
import { useLive } from '../live';
import { Link } from '../router';
import { Card, Empty, OnlineDot, Stat } from '../components/ui';
import { LatencyChart, RequestsChart, fillSeries, type Point } from '../components/charts';
import { fmtAgo, fmtMs, fmtNum, useInterval, useLoad } from '../util';

interface Metrics {
  range: string;
  bucketMs: number;
  since: number;
  totals: { requests: number; errors: number; avgMs: number | null; p50Ms: number | null; p95Ms: number | null; p99Ms: number | null };
  series: Point[];
  byStatus: { status: string; n: number }[];
  byMethod: { method: string; tool: string | null; requests: number; errors: number; avgMs: number; maxMs: number }[];
  byServer: { serverId: string; requests: number; errors: number; avgMs: number }[];
}

const RANGES = [
  ['1h', '1시간'],
  ['6h', '6시간'],
  ['24h', '24시간'],
  ['7d', '7일'],
] as const;

export function MetricsPanel({ serverId, servers }: { serverId?: string; servers?: Server[] }) {
  const [range, setRange] = useState<string>('1h');
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const m = useLoad(() => get<Metrics>(`/api/metrics${qs({ range, serverId })}`), [range, serverId]);
  useInterval(() => void m.reload(), 15_000);
  const d = m.data;
  const series = d ? fillSeries(d.series, d.since, d.bucketMs) : [];
  const errRate = d && d.totals.requests ? (d.totals.errors / d.totals.requests) * 100 : 0;
  const name = (id: string) => servers?.find((s) => s.id === id)?.name ?? id.slice(0, 8);

  return (
    <>
      <div className="filters">
        <div className="seg" role="group" aria-label="기간">
          {RANGES.map(([k, l]) => (
            <button key={k} className={range === k ? 'on' : ''} onClick={() => setRange(k)}>
              {l}
            </button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="보기">
          <button className={view === 'chart' ? 'on' : ''} onClick={() => setView('chart')}>
            차트
          </button>
          <button className={view === 'table' ? 'on' : ''} onClick={() => setView('table')}>
            표
          </button>
        </div>
      </div>
      <div className="stats">
        <Stat label="요청" value={d ? fmtNum(d.totals.requests) : '—'} />
        <Stat label="오류율" value={d ? `${errRate.toFixed(1)}%` : '—'} sub={d ? `${fmtNum(d.totals.errors)}건` : undefined} />
        <Stat label="평균 응답" value={fmtMs(d?.totals.avgMs)} />
        <Stat label="p95 응답" value={fmtMs(d?.totals.p95Ms)} sub={d ? `p99 ${fmtMs(d.totals.p99Ms)}` : undefined} />
      </div>
      {view === 'chart' ? (
        <div className="grid2">
          <Card title="요청 수">
            <RequestsChart data={series} bucketMs={d?.bucketMs ?? 60_000} />
          </Card>
          <Card title="평균 응답 시간">
            <LatencyChart data={series} bucketMs={d?.bucketMs ?? 60_000} />
          </Card>
        </div>
      ) : (
        <Card title="구간별 요청">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>시각</th>
                  <th className="num">요청</th>
                  <th className="num">오류</th>
                  <th className="num">평균 응답</th>
                </tr>
              </thead>
              <tbody>
                {series
                  .filter((p) => p.requests)
                  .reverse()
                  .map((p) => (
                    <tr key={p.t}>
                      <td>{new Date(p.t).toLocaleString('ko-KR', { hour12: false })}</td>
                      <td className="num">{fmtNum(p.requests)}</td>
                      <td className="num">{fmtNum(p.errors)}</td>
                      <td className="num">{fmtMs(p.avgMs)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      <div className="grid2">
        <Card title="메서드·도구별">
          {d && d.byMethod.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>메서드 / 도구</th>
                    <th className="num">요청</th>
                    <th className="num">오류</th>
                    <th className="num">평균</th>
                    <th className="num">최대</th>
                  </tr>
                </thead>
                <tbody>
                  {d.byMethod.map((r) => (
                    <tr key={`${r.method}/${r.tool}`}>
                      <td>
                        <code>{r.method}</code>
                        {r.tool && <span className="muted"> · {r.tool}</span>}
                      </td>
                      <td className="num">{fmtNum(r.requests)}</td>
                      <td className="num">{fmtNum(r.errors)}</td>
                      <td className="num">{fmtMs(r.avgMs)}</td>
                      <td className="num">{fmtMs(r.maxMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>이 기간에 요청이 없습니다.</Empty>
          )}
        </Card>
        {!serverId && (
          <Card title="서버별">
            {d && d.byServer.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>서버</th>
                      <th className="num">요청</th>
                      <th className="num">오류</th>
                      <th className="num">평균</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.byServer.map((r) => (
                      <tr key={r.serverId}>
                        <td>
                          <Link to={`/servers/${r.serverId}`}>{name(r.serverId)}</Link>
                        </td>
                        <td className="num">{fmtNum(r.requests)}</td>
                        <td className="num">{fmtNum(r.errors)}</td>
                        <td className="num">{fmtMs(r.avgMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>이 기간에 요청이 없습니다.</Empty>
            )}
          </Card>
        )}
      </div>
    </>
  );
}

export function DashboardPage(_: { ctx: AppCtx }) {
  const live = useLive();
  const servers = useLoad(() => get<Server[]>('/api/servers'), []);
  const list = servers.data ?? [];
  const onlineIds = new Set(live.status.connections.map((c) => c.serverId));
  return (
    <div className="page">
      <h1>대시보드</h1>
      <div className="stats">
        <Stat label="연결된 서버" value={`${list.filter((s) => onlineIds.has(s.id)).length} / ${list.length}`} />
        <Stat label="앱 연결" value={fmtNum(live.status.connections.length)} />
        <Stat label="Agent 세션" value={fmtNum(live.status.sessions.length)} />
        <Stat label="처리 중 요청" value={fmtNum(live.status.sessions.reduce((a, s) => a + s.pending, 0))} />
      </div>
      <Card title="MCP 서버 상태" actions={<Link to="/servers">전체 보기</Link>}>
        {list.length ? (
          <ul className="server-tiles">
            {list.map((s) => {
              const conns = live.status.connections.filter((c) => c.serverId === s.id);
              const sess = live.status.sessions.filter((x) => x.serverId === s.id);
              return (
                <li key={s.id}>
                  <Link to={`/servers/${s.id}`} className="server-tile">
                    <div className="tile-head">
                      <OnlineDot online={conns.length > 0} />
                      <b>{s.name}</b>
                      {!s.enabled && <span className="badge badge-muted">비활성</span>}
                    </div>
                    <div className="muted small">
                      /mcp/{s.slug} · 앱 {conns.length} · 세션 {sess.length}
                    </div>
                    <div className="muted small">
                      {conns[0] ? `마지막 신호 ${fmtAgo(conns[0].lastSeenAt)}` : '앱이 연결되어 있지 않습니다'}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <Empty>
            아직 서버가 없습니다. <Link to="/servers">MCP 서버</Link>에서 추가하세요.
          </Empty>
        )}
      </Card>
      <MetricsPanel servers={list} />
    </div>
  );
}
