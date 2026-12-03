import { useState } from 'react';
import { type AppToken, type FilesInfo, type Server, del, get, patch, post } from '../api';
import type { AppCtx } from '../App';
import { useLive } from '../live';
import { Link, useRouter } from '../router';
import { Badge, Button, Card, Confirm, CopyField, Empty, ErrorText, Field, Modal, OnlineDot, Toggle } from '../components/ui';
import { MetricsPanel } from './Dashboard';
import { fmtAgo, fmtBytes, fmtTime, useInterval, useLoad } from '../util';

type Detail = Server & { tokens: AppToken[] };

export function swiftSnippet(tunnelUrl: string, token: string) {
  return `import MCPGatewayKit

let server = MCPServer(name: "MyApp", version: "1.0")
server.addTool(
    name: "get_notes",
    description: "Returns the user's recent notes",
    inputSchema: .object(["type": "object", "properties": .object([:])])
) { args in
    .text("…")
}

let gateway = GatewayClient(
    url: URL(string: "${tunnelUrl}")!,
    token: "${token}",   // store in the Keychain, not in source
    server: server
)
gateway.start()`;
}

export function ServerDetailPage({ ctx, id }: { ctx: AppCtx; id: string }) {
  const live = useLive();
  const { navigate, query } = useRouter();
  const d = useLoad(() => get<Detail>(`/api/servers/${id}`), [id]);
  const [tab, setTab] = useState<'overview' | 'tokens' | 'tools' | 'files' | 'settings' | 'metrics'>(query.get('new') ? 'tokens' : 'overview');
  const [newToken, setNewToken] = useState<AppToken | null>(null);
  const [tokenLabel, setTokenLabel] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | { title: string; message: string; label: string; run: () => Promise<void> }>(null);

  if (d.error) return <ErrorText error={d.error} />;
  if (!d.data) return <div className="boot">불러오는 중…</div>;
  const s = d.data;
  const conns = live.status.connections.filter((c) => c.serverId === s.id);
  const sessions = live.status.sessions.filter((x) => x.serverId === s.id);
  const mcpUrl = ctx.info.mcpUrlTemplate.replace('{slug}', s.slug);

  return (
    <div className="page">
      <div className="crumbs">
        <Link to="/servers">MCP 서버</Link> / {s.name}
      </div>
      <div className="page-head">
        <h1>
          <OnlineDot online={conns.length > 0} /> {s.name} {!s.enabled && <Badge>비활성</Badge>}
        </h1>
      </div>
      <div className="tabs" role="tablist">
        {(
          [
            ['overview', '개요'],
            ['tokens', `앱 토큰 (${s.tokens.filter((t) => !t.revokedAt).length})`],
            ['tools', `도구 (${s.tools?.length ?? 0})`],
            ['files', '파일 중계'],
            ['metrics', '지표'],
            ['settings', '설정'],
          ] as const
        ).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <>
          <Card title="접속 정보">
            <Field label="Agent용 MCP URL (Streamable HTTP)">
              <CopyField value={mcpUrl} />
            </Field>
            {s.testConsole && (
              <Field label="시험 콘솔 URL (API 키로 로그인)">
                <CopyField value={ctx.info.consoleUrlTemplate.replace('{slug}', s.slug)} />
              </Field>
            )}
            <Field label="앱 터널 URL (WebSocket)">
              <CopyField value={ctx.info.tunnelUrl} />
            </Field>
            <p className="muted small">
              Agent는 <Link to="/keys">Agent API 키</Link>를 <code>Authorization: Bearer …</code> 헤더로 보냅니다. 앱은 이 서버의 앱 토큰으로 인증합니다.
            </p>
            {s.serverInfo && (
              <p className="small">
                앱 MCP 서버: <b>{s.serverInfo.name}</b> {s.serverInfo.version} · 기능: {Object.keys(s.capabilities ?? {}).join(', ') || '—'}
              </p>
            )}
          </Card>
          <Card title={`앱 연결 (${conns.length})`}>
            {conns.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>연결</th>
                      <th>앱 / 기기</th>
                      <th>토큰</th>
                      <th>IP</th>
                      <th>연결 시각</th>
                      <th>마지막 신호</th>
                      <th className="num">세션</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {conns.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <code>{c.id}</code>
                        </td>
                        <td>
                          {[c.info.app?.name, c.info.app?.version].filter(Boolean).join(' ') || '—'}
                          <div className="muted small">{[c.info.device?.model, c.info.device?.system].filter(Boolean).join(' · ')}</div>
                        </td>
                        <td>{c.tokenLabel}</td>
                        <td>{c.ip}</td>
                        <td>{fmtTime(c.connectedAt)}</td>
                        <td>{fmtAgo(c.lastSeenAt)}</td>
                        <td className="num">{c.sessions}</td>
                        <td>
                          <Button
                            small
                            variant="ghost"
                            onClick={() =>
                              setConfirm({
                                title: '앱 연결 끊기',
                                message: '앱이 다시 접속하면 세션은 자동으로 이어집니다. 처리 중인 요청은 실패합니다.',
                                label: '연결 끊기',
                                run: () => post(`/api/connections/${c.id}/disconnect`),
                              })
                            }
                          >
                            끊기
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>앱이 연결되어 있지 않습니다. 이 상태에서 들어온 Agent 요청은 「앱 오프라인」 오류를 받습니다.</Empty>
            )}
          </Card>
          <Card title={`Agent 세션 (${sessions.length})`}>
            {sessions.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Agent</th>
                      <th>API 키</th>
                      <th>IP</th>
                      <th>시작</th>
                      <th>마지막 활동</th>
                      <th className="num">요청</th>
                      <th className="num">처리 중</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((x) => (
                      <tr key={x.id}>
                        <td>
                          {x.clientInfo?.name ?? '—'} {x.clientInfo?.version}
                          <div className="muted small">
                            <Link to={`/traffic?sessionId=${encodeURIComponent(x.id)}`}>로그 보기</Link> · {x.protocolVersion}
                          </div>
                        </td>
                        <td>{x.apiKeyLabel}</td>
                        <td>{x.ip}</td>
                        <td>{fmtTime(x.createdAt)}</td>
                        <td>{fmtAgo(x.lastActivityAt)}</td>
                        <td className="num">{x.requestCount}</td>
                        <td className="num">{x.pending}</td>
                        <td>
                          <Button
                            small
                            variant="ghost"
                            onClick={() =>
                              setConfirm({
                                title: '세션 종료',
                                message: 'Agent는 다시 initialize 해야 합니다.',
                                label: '종료',
                                run: () => del(`/api/sessions/${encodeURIComponent(x.id)}`),
                              })
                            }
                          >
                            종료
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty>열린 Agent 세션이 없습니다.</Empty>
            )}
          </Card>
        </>
      )}

      {tab === 'tokens' && (
        <Card
          title="앱 토큰"
          actions={
            <Button variant="primary" small onClick={() => setTokenLabel('')}>
              + 토큰 발급
            </Button>
          }
        >
          <p className="muted small">
            앱이 Gateway에 터널을 열 때 쓰는 비밀 값입니다. 기기(또는 앱 설치)마다 따로 발급하면 하나만 폐기할 수 있습니다. 발급 직후 한 번만 표시되며, Gateway에는 해시만 저장됩니다.
          </p>
          {s.tokens.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>이름</th>
                    <th>접두어</th>
                    <th>발급</th>
                    <th>마지막 사용</th>
                    <th>상태</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {s.tokens.map((t) => (
                    <tr key={t.id} className={t.revokedAt ? 'dim' : ''}>
                      <td>{t.label}</td>
                      <td>
                        <code>{t.prefix}…</code>
                      </td>
                      <td>{fmtTime(t.createdAt)}</td>
                      <td>
                        {fmtAgo(t.lastUsedAt)} {t.lastIp && <span className="muted small">({t.lastIp})</span>}
                      </td>
                      <td>{t.revokedAt ? <Badge tone="bad">폐기됨</Badge> : <Badge tone="ok">사용 중</Badge>}</td>
                      <td>
                        {!t.revokedAt && (
                          <Button
                            small
                            variant="ghost"
                            onClick={() =>
                              setConfirm({
                                title: '앱 토큰 폐기',
                                message: `"${t.label}" 토큰을 폐기하면 이 토큰으로 연결된 앱은 즉시 끊기고 다시 접속할 수 없습니다.`,
                                label: '폐기',
                                run: () => del(`/api/servers/${s.id}/tokens/${t.id}`),
                              })
                            }
                          >
                            폐기
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>발급된 토큰이 없습니다. 앱을 연결하려면 토큰을 발급하세요.</Empty>
          )}
        </Card>
      )}

      {tab === 'tools' && (
        <Card title="도구" actions={s.toolsUpdatedAt && <span className="muted small">{fmtTime(s.toolsUpdatedAt)} 기준 (마지막 tools/list 응답)</span>}>
          {s.tools?.length ? (
            <ul className="tools">
              {s.tools.map((t) => (
                <li key={t.name}>
                  <details>
                    <summary>
                      <code>{t.name}</code> {t.title && <span>· {t.title}</span>}
                      {t.description && <div className="muted small">{t.description}</div>}
                    </summary>
                    <pre className="json">{JSON.stringify(t.inputSchema, null, 2)}</pre>
                  </details>
                </li>
              ))}
            </ul>
          ) : (
            <Empty>아직 알려진 도구가 없습니다. Agent가 tools/list 를 호출하면 여기에 표시됩니다.</Empty>
          )}
        </Card>
      )}

      {tab === 'files' && <FilesPanel serverId={s.id} />}

      {tab === 'metrics' && <MetricsPanel serverId={s.id} />}

      {tab === 'settings' && (
        <SettingsForm
          server={s}
          ctx={ctx}
          onSaved={() => void d.reload()}
          onDelete={() =>
            setConfirm({
              title: '서버 삭제',
              message: `"${s.name}" 서버와 앱 토큰을 모두 삭제합니다. 연결된 앱과 세션은 즉시 끊깁니다. 로그는 보존 기간까지 남습니다.`,
              label: '삭제',
              run: async () => {
                await del(`/api/servers/${s.id}`);
                navigate('/servers');
              },
            })
          }
        />
      )}

      {tokenLabel !== null && (
        <Modal title="앱 토큰 발급" onClose={() => setTokenLabel(null)}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const t = await post<AppToken>(`/api/servers/${s.id}/tokens`, { label: tokenLabel });
              setTokenLabel(null);
              setNewToken(t);
              void d.reload();
            }}
          >
            <Field label="이름" hint="예: 홍길동 iPhone 16, TestFlight 빌드">
              <input value={tokenLabel} onChange={(e) => setTokenLabel(e.target.value)} required maxLength={100} autoFocus />
            </Field>
            <div className="form-actions">
              <Button type="button" onClick={() => setTokenLabel(null)}>
                취소
              </Button>
              <Button variant="primary" type="submit">
                발급
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {newToken && (
        <Modal title="앱 토큰이 발급되었습니다" onClose={() => setNewToken(null)} wide>
          <div className="alert alert-warn">이 토큰은 지금 한 번만 표시됩니다. 안전한 곳에 복사해 두세요.</div>
          <Field label="토큰">
            <CopyField value={newToken.token!} secret />
          </Field>
          <Field label="Swift (MCPGatewayKit) 예시">
            <CopyField multiline value={swiftSnippet(ctx.info.tunnelUrl, newToken.token!)} />
          </Field>
          <div className="form-actions">
            <Button variant="primary" onClick={() => setNewToken(null)}>
              확인
            </Button>
          </div>
        </Modal>
      )}
      {confirm && (
        <Confirm
          title={confirm.title}
          message={confirm.message}
          confirmLabel={confirm.label}
          danger
          onConfirm={async () => {
            await confirm.run();
            void d.reload();
          }}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );
}

function SettingsForm({ server, ctx, onSaved, onDelete }: { server: Server; ctx: AppCtx; onSaved: () => void; onDelete: () => void }) {
  const [f, setF] = useState({
    name: server.name,
    slug: server.slug,
    description: server.description,
    enabled: server.enabled,
    requestTimeoutSec: server.requestTimeoutMs == null ? '' : String(server.requestTimeoutMs / 1000),
    waitForDeviceSec: server.waitForDeviceMs == null ? '' : String(server.waitForDeviceMs / 1000),
    logPayloads: server.logPayloads,
    filesRequireApiKey: server.filesRequireApiKey,
    testConsole: server.testConsole,
    maxLoggedKb: String(Math.round(server.maxLoggedPayloadBytes / 1024)),
  });
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const set = (k: keyof typeof f, v: string | boolean) => {
    setF({ ...f, [k]: v });
    setSaved(false);
  };
  const def = ctx.info.defaults;
  return (
    <>
      <Card title="설정">
        <form
          className="form-grid"
          onSubmit={async (e) => {
            e.preventDefault();
            setErr(null);
            try {
              await patch(`/api/servers/${server.id}`, {
                name: f.name,
                slug: f.slug,
                description: f.description,
                enabled: f.enabled,
                requestTimeoutMs: f.requestTimeoutSec === '' ? null : Math.round(Number(f.requestTimeoutSec) * 1000),
                waitForDeviceMs: f.waitForDeviceSec === '' ? null : Math.round(Number(f.waitForDeviceSec) * 1000),
                logPayloads: f.logPayloads,
                filesRequireApiKey: f.filesRequireApiKey,
                testConsole: f.testConsole,
                maxLoggedPayloadBytes: Math.round(Number(f.maxLoggedKb) * 1024),
              });
              setSaved(true);
              onSaved();
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
        >
          <Field label="이름">
            <input value={f.name} onChange={(e) => set('name', e.target.value)} required maxLength={100} />
          </Field>
          <Field label="경로(slug)" hint="바꾸면 Agent 설정의 URL도 바꿔야 합니다.">
            <input value={f.slug} onChange={(e) => set('slug', e.target.value)} required pattern="[a-z0-9](?:[a-z0-9-]*[a-z0-9])?" />
          </Field>
          <Field label="설명">
            <textarea value={f.description} onChange={(e) => set('description', e.target.value)} rows={2} maxLength={2000} />
          </Field>
          <Field label="요청 시간 한도(초)" hint={`비우면 기본값 ${def.requestTimeoutMs / 1000}초. 앱이 이 시간 안에 답하지 않으면 Agent에 오류를 돌려줍니다.`}>
            <input type="number" min={1} max={1800} step="any" value={f.requestTimeoutSec} onChange={(e) => set('requestTimeoutSec', e.target.value)} />
          </Field>
          <Field
            label="재접속 대기(초, 최대 10)"
            hint={`비우면 기본값 ${def.waitForDeviceMs / 1000}초. 앱이 방금(15초 안에) 끊겨 재접속 중일 때만 요청이 이만큼 기다립니다. 앱이 꺼져 있으면 기다리지 않고 바로 -32010(마지막 연결 시각 · 재연결 안내)을 돌려주고, initialize · 도구 목록은 앱이 마지막으로 보낸 값으로 답합니다.`}
          >
            <input type="number" min={0} max={10} step="any" value={f.waitForDeviceSec} onChange={(e) => set('waitForDeviceSec', e.target.value)} />
          </Field>
          <Field label="로그에 남길 본문 최대 크기(KB)">
            <input type="number" min={0} max={4096} value={f.maxLoggedKb} onChange={(e) => set('maxLoggedKb', e.target.value)} />
          </Field>
          <Toggle checked={f.enabled} onChange={(v) => set('enabled', v)} label="활성화 (끄면 앱·Agent 연결을 모두 끊고 새 연결을 거부)" />
          <Toggle
            checked={f.logPayloads}
            onChange={(v) => set('logPayloads', v)}
            label="요청·응답 본문 기록 (끄면 메서드·상태·시간만 기록. 개인정보를 다루는 앱이면 끄는 것을 권장)"
          />
          <Toggle
            checked={f.filesRequireApiKey}
            onChange={(v) => set('filesRequireApiKey', v)}
            label="파일 중계 URL에도 Agent API 키 요구 (끄면 URL만 알면 받을 수 있음 — curl·WebFetch 호환)"
          />
          <Toggle
            checked={f.testConsole}
            onChange={(v) => set('testConsole', v)}
            label="시험 콘솔(Test console) 공개 — /console/<slug> 페이지에서 이 서버의 API 키로 로그인해 AI 없이 도구를 호출합니다(App Review용). 운영 서버에서는 끄세요."
          />
          <ErrorText error={err} />
          <div className="form-actions">
            {saved && <span className="muted">저장했습니다.</span>}
            <Button variant="primary" type="submit">
              저장
            </Button>
          </div>
        </form>
      </Card>
      <Card title="위험 구역">
        <div className="danger-row">
          <span>서버를 삭제하면 앱 토큰과 연결이 모두 사라집니다.</span>
          <Button variant="danger" onClick={onDelete}>
            서버 삭제
          </Button>
        </div>
      </Card>
    </>
  );
}

const FILE_STATE: Record<string, string> = { waiting: '업로드 대기', uploading: '업로드 중', ready: '준비됨', expired: '만료', deleted: '삭제됨' };

function FilesPanel({ serverId }: { serverId: string }) {
  const d = useLoad(() => get<FilesInfo>(`/api/servers/${serverId}/files`), [serverId]);
  useInterval(() => void d.reload(), 10_000);
  const [removing, setRemoving] = useState<string | null>(null);
  if (d.error) return <ErrorText error={d.error} />;
  if (!d.data) return null;
  if (!d.data.enabled) return <Card><Empty>이 Gateway에서는 파일 중계가 꺼져 있습니다 (FILES_ENABLED=false).</Empty></Card>;
  const l = d.data.limits!;
  const used = d.data.items.reduce((a, f) => a + (f.state === 'ready' ? (f.size ?? 0) : f.maxBytes), 0);
  return (
    <Card title="진행 중인 파일">
      <p className="muted small">
        앱이 만든 1회용 업로드·다운로드 슬롯입니다. 파일당 최대 {fmtBytes(l.maxBytes)}, 기본 {Math.round(l.defaultTtlSec / 60)}분 후 만료(최대{' '}
        {Math.round(l.maxTtlSec / 60)}분). 이 서버 사용량 {fmtBytes(used)} / {fmtBytes(l.serverQuotaBytes)}.
      </p>
      {d.data.items.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>이름</th>
                <th>방향</th>
                <th>상태</th>
                <th className="num">크기</th>
                <th className="num">다운로드</th>
                <th>만료</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.data.items.map((f) => (
                <tr key={f.id}>
                  <td>
                    {f.name}
                    <div className="muted small">{f.mimeType}</div>
                  </td>
                  <td className="small">{f.direction === 'download' ? '앱 → Agent' : 'Agent → 앱'}</td>
                  <td>
                    <Badge tone={f.state === 'ready' ? 'ok' : 'muted'}>{FILE_STATE[f.state] ?? f.state}</Badge>
                  </td>
                  <td className="num">{f.size != null ? fmtBytes(f.size) : `≤ ${fmtBytes(f.maxBytes)}`}</td>
                  <td className="num">{f.direction === 'download' ? `${f.downloads} / ${f.maxDownloads}` : '—'}</td>
                  <td>{fmtTime(f.expiresAt)}</td>
                  <td>
                    <Button small variant="ghost" onClick={() => setRemoving(f.id)}>
                      삭제
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>진행 중인 파일이 없습니다.</Empty>
      )}
      {removing && (
        <Confirm
          title="파일 삭제"
          message="이 파일과 업로드·다운로드 URL을 바로 무효로 만듭니다."
          confirmLabel="삭제"
          danger
          onConfirm={async () => {
            await del(`/api/servers/${serverId}/files/${removing}`);
            void d.reload();
          }}
          onClose={() => setRemoving(null)}
        />
      )}
    </Card>
  );
}
