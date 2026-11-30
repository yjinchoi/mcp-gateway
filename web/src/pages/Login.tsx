import { useState } from 'react';
import { type User, post } from '../api';
import { Button, ErrorText, Field } from '../components/ui';

export function LoginPage({ onLogin }: { onLogin: (u: User, csrf: string) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="auth-wrap">
      <form
        className="auth-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            const r = await post<{ user: User; csrfToken: string }>('/api/auth/login', { username, password });
            onLogin(r.user, r.csrfToken);
          } catch (e) {
            setErr((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="brand brand-lg">
          <img src="/favicon.svg" alt="" width={32} height={32} />
          <span>MCP Gateway</span>
        </div>
        <p className="muted">관리자 로그인</p>
        <Field label="사용자 이름">
          <input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />
        </Field>
        <Field label="비밀번호">
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        <ErrorText error={err} />
        <Button variant="primary" type="submit" disabled={busy} className="btn-block">
          {busy ? '확인 중…' : '로그인'}
        </Button>
      </form>
    </div>
  );
}

export function ChangePasswordForm({ onDone }: { onDone: () => void }) {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (next !== again) return setErr('새 비밀번호가 서로 다릅니다.');
        setBusy(true);
        setErr(null);
        try {
          await post('/api/auth/password', { currentPassword: cur, newPassword: next });
          onDone();
        } catch (e) {
          setErr((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="현재 비밀번호">
        <input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} required />
      </Field>
      <Field label="새 비밀번호" hint="12자 이상">
        <input type="password" autoComplete="new-password" minLength={12} value={next} onChange={(e) => setNext(e.target.value)} required />
      </Field>
      <Field label="새 비밀번호 확인">
        <input type="password" autoComplete="new-password" minLength={12} value={again} onChange={(e) => setAgain(e.target.value)} required />
      </Field>
      <ErrorText error={err} />
      <Button variant="primary" type="submit" disabled={busy}>
        비밀번호 변경
      </Button>
    </form>
  );
}

export function ChangePasswordPage({ forced, onDone }: { forced?: boolean; onDone: () => void }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <h1>비밀번호 변경</h1>
        {forced && <p className="muted">처음 로그인했거나 임시 비밀번호입니다. 계속하려면 새 비밀번호를 정하세요.</p>}
        <ChangePasswordForm onDone={onDone} />
      </div>
    </div>
  );
}
