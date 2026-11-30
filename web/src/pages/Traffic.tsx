import { useEffect, useRef, useState } from 'react';
import { type ApiKey, type Server, type Traffic, get, qs } from '../api';
import type { AppCtx } from '../App';
import { useLive } from '../live';
import { useRouter } from '../router';
import { Button, Card, CopyField, Empty, ErrorText, Field, Modal, StatusBadge, Toggle } from '../components/ui';
import { STATUS_LABEL, fmtBytes, fmtMs, fmtTime, prettyJson, useLoad } from '../util';

type Filters = {
  serverId: string;
  status: string;
  kind: string;
  method: string;
  sessionId: string;
  apiKeyId: string;
  q: string;
};

const FILTER_KEYS: (keyof Filters)[] = ['serverId', 'status', 'kind', 'method', 'sessionId', 'apiKeyId', 'q'];

export function TrafficPage(_: { ctx: AppCtx }) {
  const { query, navigate } = useRouter();
  const live = useLive();
  const initial = Object.fromEntries(FILTER_KEYS.map((k) => [k, query.get(k) ?? ''])) as unknown as Filters;
  const [f, setF] = useState<Filters>(initial);
  const [applied, setApplied] = useState<Filters>(initial);
  const [items, setItems] = useState<Traffic[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [sel, setSel] = useState<number | null>(null);
  const servers = useLoad(() => get<Server[]>('/api/servers'), []);
  const keys = useLoad(() => get<ApiKey[]>('/api/keys'), []);
  const appliedRef = useRef(applied);
  appliedRef.current = applied;

  const load = async (before?: number) => {
    try {
      const r = await get<{ items: Traffic[]; nextBefore: number | null }>(`/api/traffic${qs({ ...applied, before, limit: 100 })}`);
      setItems(before ? (cur) => [...cur, ...r.items] : r.items);
      setNext(r.nextBefore);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  useEffect(() => {
    void load();
    navigate(`/traffic${qs(applied)}`, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied]);

  // Live tail: new rows are fetched as they are written (the live feed carries summaries without ids).
  useEffect(() => {
    if (!follow) return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = live.onTraffic((row) => {
      const a = appliedRef.current;
      if (a.serverId && row.serverId !== a.serverId) return;
      if (a.sessionId && row.sessionId !== a.sessionId) return;
      t ??= setTimeout(() => {
        t = null;
        void get<{ items: Traffic[] }>(`/api/traffic${qs({ ...appliedRef.current, limit: 50 })}`).then((r) =>
          setItems((cur) => {
            const top = cur[0]?.id ?? 0;
            return [...r.items.filter((x) => (x.id ?? 0) > top), ...cur].slice(0, 1000);
          }),
        );
      }, 600);
    });
    return () => {
      off();
      if (t) clearTimeout(t);
    };
  }, [follow, live]);

  const sname = (id: string | null) => servers.data?.find((s) => s.id === id)?.name ?? (id ? id.slice(0, 8) : '—');
  const kname = (id: string | null) => keys.data?.find((k) => k.id === id)?.label ?? (id ? id.slice(0, 8) : '—');
  const set = (k: keyof Filters, v: string) => setF({ ...f, [k]: v });

  return (
    <div className="page">
      <div className="page-head">
        <h1>요청 로그</h1>
        <div className="row-actions">
          <Toggle checked={follow} onChange={setFollow} label="실시간" />
          <a className="btn btn-default" href={`/api/traffic/export${qs({ ...applied })}`}>
            내보내기 (NDJSON)
          </a>
        </div>
      </div>
      <form
        className="filters"
        onSubmit={(e) => {
          e.preventDefault();
          setApplied(f);
        }}
      >
        <select value={f.serverId} onChange={(e) => setApplied({ ...f, serverId: e.target.value })} aria-label="서버">
          <option value="">모든 서버</option>
          {servers.data?.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select value={f.status} onChange={(e) => setApplied({ ...f, status: e.target.value })} aria-label="상태">
          <option value="">모든 상태</option>
          {Object.entries(STATUS_LABEL).map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <select value={f.kind} onChange={(e) => setApplied({ ...f, kind: e.target.value })} aria-label="종류">
          <option value="">요청·알림</option>
          <option value="request">요청</option>
          <option value="notification">알림</option>
        </select>
        <input placeholder="메서드 (예: tools/call)" value={f.method} onChange={(e) => set('method', e.target.value)} />
        <input placeholder="검색 (본문·도구·오류)" value={f.q} onChange={(e) => set('q', e.target.value)} />
        <Button type="submit">적용</Button>
        {FILTER_KEYS.some((k) => applied[k]) && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              const empty = Object.fromEntries(FILTER_KEYS.map((k) => [k, ''])) as unknown as Filters;
              setF(empty);
              setApplied(empty);
            }}
          >
            필터 초기화
          </Button>
        )}
      </form>
      {(applied.sessionId || applied.apiKeyId) && (
        <p className="muted small">
          {applied.sessionId && <>세션 <code>{applied.sessionId}</code> </>}
          {applied.apiKeyId && <>API 키 <b>{kname(applied.apiKeyId)}</b></>} 로 거른 결과입니다.
        </p>
      )}
      <ErrorText error={err} />
      <Card>
        {items.length ? (
          <div className="table-wrap">
            <table className="log">
              <thead>
                <tr>
                  <th>시각</th>
                  <th>서버</th>
                  <th>방향</th>
                  <th>메서드</th>
                  <th>상태</th>
                  <th className="num">시간</th>
                  <th className="num">크기</th>
                  <th>Agent 키</th>
                </tr>
              </thead>
              <tbody>
                {items.map((t) => (
                  <tr key={t.id} className="clickable" onClick={() => setSel(t.id!)}>
                    <td className="nowrap">{fmtTime(t.ts)}</td>
                    <td>{sname(t.serverId)}</td>
                    <td className="small muted nowrap">{t.direction === 'agent>app' ? 'Agent → 앱' : '앱 → Agent'}</td>
                    <td>
                      <code>{t.method}</code>
                      {t.tool && <span className="muted"> · {t.tool}</span>}
                      {t.errorMessage && <div className="small err-text">{t.errorMessage}</div>}
                    </td>
                    <td>{t.kind === 'notification' ? <span className="muted small">알림</span> : <StatusBadge status={t.status} />}</td>
                    <td className="num">{fmtMs(t.durationMs)}</td>
                    <td className="num small">{fmtBytes((t.requestBytes ?? 0) + (t.responseBytes ?? 0))}</td>
                    <td className="small">{kname(t.apiKeyId)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>기록된 요청이 없습니다.</Empty>
        )}
        {next && (
          <div className="more">
            <Button onClick={() => void load(next)}>더 보기</Button>
          </div>
        )}
      </Card>
      {sel != null && (
        <TrafficDetail
          id={sel}
          serverName={sname}
          keyName={kname}
          onClose={() => setSel(null)}
          onFilterSession={(sid) => {
            setSel(null);
            const nf = { ...f, sessionId: sid };
            setF(nf);
            setApplied(nf);
          }}
        />
      )}
    </div>
  );
}

function TrafficDetail({
  id,
  onClose,
  serverName,
  keyName,
  onFilterSession,
}: {
  id: number;
  onClose: () => void;
  serverName: (id: string | null) => string;
  keyName: (id: string | null) => string;
  onFilterSession: (sid: string) => void;
}) {
  const d = useLoad(() => get<Traffic>(`/api/traffic/${id}`), [id]);
  const t = d.data;
  return (
    <Modal title="요청 상세" onClose={onClose} wide>
      <ErrorText error={d.error} />
      {t && (
        <>
          <dl className="kv">
            <dt>시각</dt>
            <dd>{new Date(t.ts).toLocaleString('ko-KR', { hour12: false })}</dd>
            <dt>서버</dt>
            <dd>{serverName(t.serverId)}</dd>
            <dt>방향</dt>
            <dd>{t.direction === 'agent>app' ? 'Agent → 앱' : '앱 → Agent'}</dd>
            <dt>메서드</dt>
            <dd>
              <code>{t.method}</code> {t.tool && <>· {t.tool}</>} {t.rpcId && <span className="muted">(id {t.rpcId})</span>}
            </dd>
            <dt>상태</dt>
            <dd>
              {t.kind === 'notification' ? '알림' : <StatusBadge status={t.status} />} {t.errorCode != null && <code>{t.errorCode}</code>} {t.errorMessage}
            </dd>
            <dt>소요 시간</dt>
            <dd>{fmtMs(t.durationMs)}</dd>
            <dt>Agent 키</dt>
            <dd>{keyName(t.apiKeyId)}</dd>
            <dt>세션</dt>
            <dd>
              {t.sessionId ? (
                <button className="link-btn" onClick={() => onFilterSession(t.sessionId!)}>
                  {t.sessionId}
                </button>
              ) : (
                '—'
              )}
            </dd>
            <dt>앱 연결</dt>
            <dd>
              <code>{t.connectionId ?? '—'}</code>
            </dd>
          </dl>
          <Field label={`요청 본문 (${fmtBytes(t.requestBytes)})`}>
            {t.requestBody ? <CopyField multiline value={prettyJson(t.requestBody)} /> : <span className="muted">기록하지 않음</span>}
          </Field>
          {t.kind === 'request' && (
            <Field label={`응답 본문 (${fmtBytes(t.responseBytes)})`}>
              {t.responseBody ? <CopyField multiline value={prettyJson(t.responseBody)} /> : <span className="muted">없음 또는 기록하지 않음</span>}
            </Field>
          )}
        </>
      )}
    </Modal>
  );
}
