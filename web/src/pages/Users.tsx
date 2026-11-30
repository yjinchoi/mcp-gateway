import { useState } from 'react';
import { type User, del, get, post } from '../api';
import type { AppCtx } from '../App';
import { Badge, Button, Card, Confirm, ErrorText, Field, Modal } from '../components/ui';
import { ChangePasswordForm } from './Login';
import { fmtAgo, fmtTime, useLoad } from '../util';

export function UsersPage({ ctx }: { ctx: AppCtx }) {
  const users = useLoad(() => get<User[]>('/api/users'), []);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<User | null>(null);
  const [pwDone, setPwDone] = useState(false);
  return (
    <div className="page">
      <div className="page-head">
        <h1>관리자</h1>
        <Button variant="primary" onClick={() => setAdding(true)}>
          + 관리자 추가
        </Button>
      </div>
      <ErrorText error={users.error} />
      <Card>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>사용자</th>
                <th>생성</th>
                <th>마지막 로그인</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {users.data?.map((u) => (
                <tr key={u.id}>
                  <td>
                    {u.username} {u.id === ctx.user.id && <Badge tone="info">나</Badge>} {u.mustChangePassword && <Badge tone="warn">비밀번호 변경 필요</Badge>}
                  </td>
                  <td>{fmtTime(u.createdAt)}</td>
                  <td>{fmtAgo(u.lastLoginAt)}</td>
                  <td>
                    {u.id !== ctx.user.id && (
                      <Button small variant="ghost" onClick={() => setRemoving(u)}>
                        삭제
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="내 비밀번호 변경">
        {pwDone ? <p>비밀번호를 바꿨습니다. 다른 기기의 로그인은 모두 해제되었습니다.</p> : <ChangePasswordForm onDone={() => setPwDone(true)} />}
      </Card>
      <Card title="비밀번호를 잊었을 때">
        <p className="muted small">
          서버에서 <code>docker compose exec gateway node dist/cli/resetPassword.js &lt;사용자&gt;</code> 를 실행하면 임시 비밀번호가 발급됩니다.
        </p>
      </Card>
      {adding && (
        <AddUser
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            void users.reload();
          }}
        />
      )}
      {removing && (
        <Confirm
          title="관리자 삭제"
          message={`"${removing.username}" 계정을 삭제합니다.`}
          confirmLabel="삭제"
          danger
          onConfirm={async () => {
            await del(`/api/users/${removing.id}`);
            void users.reload();
          }}
          onClose={() => setRemoving(null)}
        />
      )}
    </div>
  );
}

function AddUser({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [username, setU] = useState('');
  const [password, setP] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title="관리자 추가" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await post('/api/users', { username, password });
            onDone();
          } catch (e) {
            setErr((e as Error).message);
          }
        }}
      >
        <Field label="사용자 이름">
          <input value={username} onChange={(e) => setU(e.target.value)} required pattern="[A-Za-z0-9._@-]+" minLength={2} maxLength={64} autoFocus />
        </Field>
        <Field label="임시 비밀번호" hint="12자 이상. 첫 로그인 때 본인이 바꾸게 됩니다.">
          <input type="password" autoComplete="new-password" value={password} onChange={(e) => setP(e.target.value)} required minLength={12} />
        </Field>
        <ErrorText error={err} />
        <div className="form-actions">
          <Button type="button" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" type="submit">
            추가
          </Button>
        </div>
      </form>
    </Modal>
  );
}
