import { useEffect, useState } from 'react';
import { type GwEvent, type Server, get, qs } from '../api';
import type { AppCtx } from '../App';
import { useLive } from '../live';
import { Badge, Button, Card, Empty, ErrorText } from '../components/ui';
import { fmtTime, useLoad } from '../util';

const TYPES = [
  ['', '모든 이벤트'],
  ['audit', '감사 (관리 작업)'],
  ['auth', '인증'],
  ['app', '앱 연결'],
  ['session', 'Agent 세션'],
] as const;

export function EventsPage(_: { ctx: AppCtx }) {
  const live = useLive();
  const [type, setType] = useState('');
  const [level, setLevel] = useState('');
  const [items, setItems] = useState<GwEvent[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const servers = useLoad(() => get<Server[]>('/api/servers'), []);

  const load = async (before?: number) => {
    try {
      const r = await get<{ items: GwEvent[]; nextBefore: number | null }>(`/api/events${qs({ type, level, before })}`);
      setItems(before ? (c) => [...c, ...r.items] : r.items);
      setNext(r.nextBefore);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, level]);
  useEffect(
    () =>
      live.onEvent((e) => {
        if ((type && !e.type.startsWith(type)) || (level && e.level !== level)) return;
        setItems((c) => [e, ...c].slice(0, 1000));
      }),
    [live, type, level],
  );
  const sname = (id: string | null) => (id ? (servers.data?.find((s) => s.id === id)?.name ?? id.slice(0, 8)) : '—');

  return (
    <div className="page">
      <h1>이벤트·감사 로그</h1>
      <div className="filters">
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="종류">
          {TYPES.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <select value={level} onChange={(e) => setLevel(e.target.value)} aria-label="수준">
          <option value="">모든 수준</option>
          <option value="info">정보</option>
          <option value="warn">경고</option>
          <option value="error">오류</option>
        </select>
      </div>
      <ErrorText error={err} />
      <Card>
        {items.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>시각</th>
                  <th>수준</th>
                  <th>종류</th>
                  <th>서버</th>
                  <th>내용</th>
                  <th>수행자</th>
                </tr>
              </thead>
              <tbody>
                {items.map((e, i) => (
                  <tr key={e.id ?? `l${i}`}>
                    <td className="nowrap">{fmtTime(e.ts)}</td>
                    <td>
                      <Badge tone={e.level === 'info' ? 'muted' : e.level === 'warn' ? 'warn' : 'bad'}>
                        {e.level === 'info' ? '정보' : e.level === 'warn' ? '▲ 경고' : '✕ 오류'}
                      </Badge>
                    </td>
                    <td>
                      <code className="small">{e.type}</code>
                    </td>
                    <td>{sname(e.serverId)}</td>
                    <td>
                      {e.message}
                      {e.data != null && (
                        <details>
                          <summary className="small muted">세부</summary>
                          <pre className="json">{JSON.stringify(e.data, null, 2)}</pre>
                        </details>
                      )}
                    </td>
                    <td>{e.actor ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>이벤트가 없습니다.</Empty>
        )}
        {next && (
          <div className="more">
            <Button onClick={() => void load(next)}>더 보기</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
