import { useState } from 'react';
import { type Server, get, post } from '../api';
import type { AppCtx } from '../App';
import { useLive } from '../live';
import { Link, useRouter } from '../router';
import { Button, Card, Empty, ErrorText, Field, Modal, OnlineDot } from '../components/ui';
import { fmtAgo, useLoad } from '../util';

function slugify(s: string) {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function ServersPage({ ctx }: { ctx: AppCtx }) {
  const live = useLive();
  const { navigate } = useRouter();
  const servers = useLoad(() => get<Server[]>('/api/servers'), []);
  const [creating, setCreating] = useState(false);
  return (
    <div className="page">
      <div className="page-head">
        <h1>MCP 서버</h1>
        <Button variant="primary" onClick={() => setCreating(true)}>
          + 서버 추가
        </Button>
      </div>
      <p className="muted">
        서버 하나는 아이폰 앱 하나(의 MCP 서버)에 대응합니다. Agent는 <code>{ctx.info.mcpUrlTemplate}</code> 로 접속하고, 앱은{' '}
        <code>{ctx.info.tunnelUrl}</code> 로 터널을 엽니다.
      </p>
      <ErrorText error={servers.error} />
      <Card>
        {servers.data?.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>상태</th>
                  <th>이름</th>
                  <th>경로</th>
                  <th className="num">앱 연결</th>
                  <th className="num">세션</th>
                  <th className="num">도구</th>
                  <th>앱 정보</th>
                </tr>
              </thead>
              <tbody>
                {servers.data.map((s) => {
                  const conns = live.status.connections.filter((c) => c.serverId === s.id);
                  return (
                    <tr key={s.id} className="clickable" onClick={() => navigate(`/servers/${s.id}`)}>
                      <td>
                        <OnlineDot online={conns.length > 0} /> {!s.enabled && <span className="badge badge-muted">비활성</span>}
                      </td>
                      <td>
                        <Link to={`/servers/${s.id}`}>{s.name}</Link>
                        {s.description && <div className="muted small">{s.description}</div>}
                      </td>
                      <td>
                        <code>/mcp/{s.slug}</code>
                      </td>
                      <td className="num">{conns.length}</td>
                      <td className="num">{live.status.sessions.filter((x) => x.serverId === s.id).length}</td>
                      <td className="num">{s.toolCount ?? '—'}</td>
                      <td className="small muted">
                        {s.serverInfo?.name ? `${s.serverInfo.name} ${s.serverInfo.version ?? ''}` : '—'}
                        {conns[0] && <div>신호 {fmtAgo(conns[0].lastSeenAt)}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>{servers.loading ? '불러오는 중…' : '등록된 MCP 서버가 없습니다.'}</Empty>
        )}
      </Card>
      {creating && (
        <CreateServerModal
          onClose={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            navigate(`/servers/${s.id}?new=1`);
          }}
        />
      )}
    </div>
  );
}

function CreateServerModal({ onClose, onCreated }: { onClose: () => void; onCreated: (s: Server) => void }) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="MCP 서버 추가" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            onCreated(await post<Server>('/api/servers', { name, slug, description }));
          } catch (e) {
            setErr((e as Error).message);
            setBusy(false);
          }
        }}
      >
        <Field label="이름">
          <input
            value={name}
            maxLength={100}
            required
            autoFocus
            onChange={(e) => {
              setName(e.target.value);
              if (!slugTouched) setSlug(slugify(e.target.value));
            }}
          />
        </Field>
        <Field label="경로(slug)" hint="영문 소문자·숫자·하이픈. Agent 접속 URL의 마지막 부분이 됩니다.">
          <input
            value={slug}
            required
            pattern="[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
            minLength={2}
            maxLength={64}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value);
            }}
          />
        </Field>
        <Field label="설명 (선택)">
          <textarea value={description} maxLength={2000} rows={2} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <ErrorText error={err} />
        <div className="form-actions">
          <Button type="button" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            추가
          </Button>
        </div>
      </form>
    </Modal>
  );
}
