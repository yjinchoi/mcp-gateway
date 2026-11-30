import { useCallback, useEffect, useState } from 'react';
import { type Info, type User, get, post, setCsrf, setUnauthorizedHandler } from './api';
import { LiveProvider, useLive } from './live';
import { Link, match, useRouter } from './router';
import { LoginPage, ChangePasswordPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { ServersPage } from './pages/Servers';
import { ServerDetailPage } from './pages/ServerDetail';
import { KeysPage } from './pages/Keys';
import { TrafficPage } from './pages/Traffic';
import { EventsPage } from './pages/Events';
import { UsersPage } from './pages/Users';

export interface AppCtx {
  user: User;
  info: Info;
}

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [info, setInfo] = useState<Info | null>(null);

  const load = useCallback(async () => {
    try {
      const me = await get<{ user: User; csrfToken: string }>('/api/auth/me');
      setCsrf(me.csrfToken);
      setUser(me.user);
    } catch {
      setUser(null);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    void load();
  }, [load]);

  useEffect(() => {
    if (user && !user.mustChangePassword) get<Info>('/api/info').then(setInfo, () => undefined);
  }, [user]);

  if (user === undefined) return <div className="boot">불러오는 중…</div>;
  if (user === null)
    return (
      <LoginPage
        onLogin={(u, csrf) => {
          setCsrf(csrf);
          setUser(u);
        }}
      />
    );
  if (user.mustChangePassword) return <ChangePasswordPage forced onDone={load} />;
  if (!info) return <div className="boot">불러오는 중…</div>;
  return (
    <LiveProvider>
      <Shell ctx={{ user, info }} onLogout={() => setUser(null)} />
    </LiveProvider>
  );
}

const NAV = [
  { to: '/', label: '대시보드', icon: '◧' },
  { to: '/servers', label: 'MCP 서버', icon: '▤' },
  { to: '/keys', label: 'Agent API 키', icon: '⚿' },
  { to: '/traffic', label: '요청 로그', icon: '≡' },
  { to: '/events', label: '이벤트·감사', icon: '◷' },
  { to: '/users', label: '관리자', icon: '◉' },
];

function Shell({ ctx, onLogout }: { ctx: AppCtx; onLogout: () => void }) {
  const { path } = useRouter();
  const live = useLive();
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => setNavOpen(false), [path]);

  let page: React.ReactNode;
  let m: Record<string, string> | null;
  if (path === '/') page = <DashboardPage ctx={ctx} />;
  else if (path === '/servers') page = <ServersPage ctx={ctx} />;
  else if ((m = match('/servers/:id', path))) page = <ServerDetailPage ctx={ctx} id={m.id!} />;
  else if (path === '/keys') page = <KeysPage ctx={ctx} />;
  else if (path === '/traffic') page = <TrafficPage ctx={ctx} />;
  else if (path === '/events') page = <EventsPage ctx={ctx} />;
  else if (path === '/users') page = <UsersPage ctx={ctx} />;
  else page = <div className="empty">페이지를 찾을 수 없습니다.</div>;

  const active = (to: string) => (to === '/' ? path === '/' : path.startsWith(to));
  return (
    <div className="shell">
      <aside className={`side${navOpen ? ' open' : ''}`}>
        <div className="brand">
          <img src="/favicon.svg" alt="" width={24} height={24} />
          <span>MCP Gateway</span>
        </div>
        <nav>
          {NAV.map((n) => (
            <Link key={n.to} to={n.to} className={`nav-item${active(n.to) ? ' active' : ''}`}>
              <span className="nav-icon" aria-hidden="true">
                {n.icon}
              </span>
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="side-foot">
          <div className="live-state">
            <span className={`dot ${live.connected ? 'dot-on' : 'dot-off'}`} /> {live.connected ? '실시간 연결됨' : '실시간 재연결 중'}
          </div>
          <div className="who">
            {ctx.user.username}
            <button
              className="link-btn"
              onClick={async () => {
                await post('/api/auth/logout').catch(() => undefined);
                onLogout();
              }}
            >
              로그아웃
            </button>
          </div>
          <div className="ver">v{ctx.info.version}</div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <button className="icon-btn menu-btn" aria-label="메뉴" onClick={() => setNavOpen(!navOpen)}>
            ☰
          </button>
          <span className="topbar-title">MCP Gateway</span>
        </header>
        <main className="content">
          {!ctx.info.publicUrlConfigured && (
            <div className="alert alert-warn banner" role="status">
              <b>PUBLIC_URL 이 설정되지 않았습니다.</b> 지금은 요청 주소로 접속 URL을 추측해 <code>{ctx.info.publicUrl}</code> 로 표시합니다. HTTPS 프록시(Tailscale Serve·역방향 프록시) 뒤에서는
              앱 터널·MCP·파일 중계 URL이 틀릴 수 있으니, 컨테이너 환경 변수에 <code>PUBLIC_URL=https://외부주소</code> 를 넣고 다시 시작하세요.
            </div>
          )}
          {page}
        </main>
      </div>
    </div>
  );
}
