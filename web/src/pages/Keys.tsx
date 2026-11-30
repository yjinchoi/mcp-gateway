import { useState } from 'react';
import { type ApiKey, type Server, del, get, patch, post } from '../api';
import type { AppCtx } from '../App';
import { Badge, Button, Card, Confirm, CopyField, Empty, ErrorText, Field, Modal, Toggle } from '../components/ui';
import { fmtAgo, fmtTime, useLoad } from '../util';
import { Link } from '../router';

function agentSnippets(ctx: AppCtx, key: ApiKey, servers: Server[]) {
  const targets = key.allServers ? servers : servers.filter((s) => key.serverIds.includes(s.id));
  const first = targets[0];
  const url = first ? ctx.info.mcpUrlTemplate.replace('{slug}', first.slug) : ctx.info.mcpUrlTemplate;
  const name = first?.slug ?? 'my-iphone-app';
  return {
    claudeCode: `claude mcp add --transport http ${name} ${url} \\\n  --header "Authorization: Bearer ${key.token}"`,
    json: JSON.stringify(
      {
        mcpServers: Object.fromEntries(
          (targets.length ? targets : [{ slug: name }]).map((s) => [
            s.slug,
            { type: 'http', url: ctx.info.mcpUrlTemplate.replace('{slug}', s.slug), headers: { Authorization: `Bearer ${key.token}` } },
          ]),
        ),
      },
      null,
      2,
    ),
    curl: `curl -sS ${url} \\\n  -H "Authorization: Bearer ${key.token}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'`,
  };
}

export function KeysPage({ ctx }: { ctx: AppCtx }) {
  const keys = useLoad(() => get<ApiKey[]>('/api/keys'), []);
  const servers = useLoad(() => get<Server[]>('/api/servers'), []);
  const [editing, setEditing] = useState<ApiKey | 'new' | null>(null);
  const [created, setCreated] = useState<ApiKey | null>(null);
  const [confirm, setConfirm] = useState<null | { title: string; message: string; label: string; run: () => Promise<unknown> }>(null);
  const sv = servers.data ?? [];
  const name = (id: string) => sv.find((s) => s.id === id)?.name ?? '(삭제됨)';

  return (
    <div className="page">
      <div className="page-head">
        <h1>Agent API 키</h1>
        <Button variant="primary" onClick={() => setEditing('new')}>
          + 키 발급
        </Button>
      </div>
      <p className="muted">
        AI Agent가 Gateway의 MCP 엔드포인트에 접속할 때 쓰는 키입니다. 키마다 접근할 수 있는 서버를 정하고, 분당 요청 한도와 만료일을 둘 수 있습니다.
      </p>
      <ErrorText error={keys.error} />
      <Card>
        {keys.data?.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>이름</th>
                  <th>접두어</th>
                  <th>접근 서버</th>
                  <th>한도</th>
                  <th>만료</th>
                  <th>마지막 사용</th>
                  <th>상태</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {keys.data.map((k) => {
                  const expired = k.expiresAt != null && k.expiresAt <= Date.now();
                  return (
                    <tr key={k.id} className={k.revokedAt || expired ? 'dim' : ''}>
                      <td>
                        {k.label}
                        <div className="muted small">
                          <Link to={`/traffic?apiKeyId=${k.id}`}>로그</Link>
                        </div>
                      </td>
                      <td>
                        <code>{k.prefix}…</code>
                      </td>
                      <td className="small">{k.allServers ? <Badge tone="info">모든 서버</Badge> : k.serverIds.map(name).join(', ') || '—'}</td>
                      <td>{k.rateLimitPerMin == null ? `기본 ${ctx.info.defaults.rateLimitPerMin}/분` : k.rateLimitPerMin === 0 ? '무제한' : `${k.rateLimitPerMin}/분`}</td>
                      <td>{k.expiresAt ? fmtTime(k.expiresAt) : '없음'}</td>
                      <td>
                        {fmtAgo(k.lastUsedAt)} {k.lastIp && <span className="muted small">({k.lastIp})</span>}
                      </td>
                      <td>
                        {k.revokedAt ? <Badge tone="bad">폐기됨</Badge> : expired ? <Badge tone="warn">만료됨</Badge> : <Badge tone="ok">사용 중</Badge>}
                      </td>
                      <td className="row-actions">
                        {!k.revokedAt && (
                          <>
                            <Button small variant="ghost" onClick={() => setEditing(k)}>
                              편집
                            </Button>
                            <Button
                              small
                              variant="ghost"
                              onClick={() =>
                                setConfirm({
                                  title: '키 폐기',
                                  message: `"${k.label}" 키를 폐기하면 이 키로 열린 세션이 즉시 끊기고 다시 쓸 수 없습니다.`,
                                  label: '폐기',
                                  run: () => post(`/api/keys/${k.id}/revoke`),
                                })
                              }
                            >
                              폐기
                            </Button>
                          </>
                        )}
                        {k.revokedAt && (
                          <Button
                            small
                            variant="ghost"
                            onClick={() =>
                              setConfirm({ title: '키 삭제', message: `"${k.label}" 키 기록을 삭제합니다.`, label: '삭제', run: () => del(`/api/keys/${k.id}`) })
                            }
                          >
                            삭제
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>{keys.loading ? '불러오는 중…' : '발급된 키가 없습니다.'}</Empty>
        )}
      </Card>

      {editing && (
        <KeyModal
          servers={sv}
          initial={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(k) => {
            setEditing(null);
            if (k.token) setCreated(k);
            void keys.reload();
          }}
        />
      )}
      {created && (
        <Modal title="API 키가 발급되었습니다" onClose={() => setCreated(null)} wide>
          <div className="alert alert-warn">이 키는 지금 한 번만 표시됩니다. Agent 설정에 바로 넣거나 비밀 저장소에 보관하세요.</div>
          <Field label="API 키">
            <CopyField value={created.token!} secret />
          </Field>
          {(() => {
            const sn = agentSnippets(ctx, created, sv);
            return (
              <>
                <Field label="Claude Code">
                  <CopyField multiline value={sn.claudeCode} />
                </Field>
                <Field label="MCP 클라이언트 설정 (JSON, Streamable HTTP)">
                  <CopyField multiline value={sn.json} />
                </Field>
                <Field label="curl로 확인">
                  <CopyField multiline value={sn.curl} />
                </Field>
              </>
            );
          })()}
          <div className="form-actions">
            <Button variant="primary" onClick={() => setCreated(null)}>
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
            void keys.reload();
          }}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );
}

function KeyModal({ servers, initial, onClose, onSaved }: { servers: Server[]; initial: ApiKey | null; onClose: () => void; onSaved: (k: ApiKey) => void }) {
  const [label, setLabel] = useState(initial?.label ?? '');
  const [allServers, setAll] = useState(initial?.allServers ?? false);
  const [ids, setIds] = useState<string[]>(initial?.serverIds ?? []);
  const [rate, setRate] = useState(initial?.rateLimitPerMin == null ? '' : String(initial.rateLimitPerMin));
  const [expires, setExpires] = useState(initial?.expiresAt ? new Date(initial.expiresAt).toISOString().slice(0, 10) : '');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={initial ? 'API 키 편집' : 'API 키 발급'} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setErr(null);
          const body = {
            label,
            allServers,
            serverIds: ids,
            rateLimitPerMin: rate === '' ? null : Number(rate),
            expiresAt: expires ? new Date(`${expires}T23:59:59`).getTime() : null,
          };
          try {
            onSaved(initial ? await patch<ApiKey>(`/api/keys/${initial.id}`, body) : await post<ApiKey>('/api/keys', body));
          } catch (e) {
            setErr((e as Error).message);
          }
        }}
      >
        <Field label="이름" hint="예: Claude Desktop – 개발용">
          <input value={label} onChange={(e) => setLabel(e.target.value)} required maxLength={100} autoFocus />
        </Field>
        <Toggle checked={allServers} onChange={setAll} label="모든 서버에 접근 허용 (앞으로 추가될 서버 포함)" />
        {!allServers && (
          <fieldset className="checks">
            <legend>접근할 서버</legend>
            {servers.length ? (
              servers.map((s) => (
                <label key={s.id}>
                  <input
                    type="checkbox"
                    checked={ids.includes(s.id)}
                    onChange={(e) => setIds(e.target.checked ? [...ids, s.id] : ids.filter((x) => x !== s.id))}
                  />{' '}
                  {s.name} <code className="muted">/mcp/{s.slug}</code>
                </label>
              ))
            ) : (
              <span className="muted">먼저 MCP 서버를 추가하세요.</span>
            )}
          </fieldset>
        )}
        <Field label="분당 요청 한도" hint="비우면 Gateway 기본값, 0은 무제한">
          <input type="number" min={0} max={100000} value={rate} onChange={(e) => setRate(e.target.value)} />
        </Field>
        <Field label="만료일 (선택)">
          <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
        </Field>
        <ErrorText error={err} />
        <div className="form-actions">
          <Button type="button" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" type="submit">
            {initial ? '저장' : '발급'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
