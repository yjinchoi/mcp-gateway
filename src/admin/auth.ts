import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Store, UserRow } from '../store.js';
import type { Gateway } from '../gateway/gateway.js';
import { getDummyPasswordHash, hashPassword, hashToken, randomId, safeEqual, verifyPassword } from '../lib/crypto.js';
import { FailureLimiter } from '../lib/http.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: UserRow;
    adminSession?: { idHash: string; csrfToken: string };
  }
}

export const PASSWORD_MIN = 12;
export const passwordSchema = z.string().min(PASSWORD_MIN, `Password must be at least ${PASSWORD_MIN} characters`).max(256);

const SECURE_COOKIE = '__Host-mgw_session'; // __Host- pins the cookie to this exact origin (requires Secure, Path=/, no Domain)
const PLAIN_COOKIE = 'mgw_session';

/** Whether the admin page making this request is served over HTTPS. */
function requestIsHttps(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (origin) {
    try {
      return new URL(origin).protocol === 'https:';
    } catch {
      /* fall through */
    }
  }
  return req.protocol === 'https';
}

/** Decides the cookie flavour for a login: explicit COOKIE_SECURE wins, otherwise follow the page's scheme. */
export function useSecureCookie(cfg: Config, req: FastifyRequest): boolean {
  return cfg.cookieSecure === 'auto' ? requestIsHttps(req) : cfg.cookieSecure;
}


export class AdminAuth {
  private readonly ipFailures = new FailureLimiter(30, 15 * 60_000);
  private readonly userFailures = new FailureLimiter(10, 15 * 60_000);

  constructor(
    private readonly cfg: Config,
    private readonly store: Store,
    private readonly gw: Gateway,
  ) {}

  /** Creates the first admin account on an empty database. Returns the generated password if one was generated. */
  /**
   * Creates the first admin account on an empty database (ADMIN_USERNAME / ADMIN_PASSWORD).
   * Returns the generated one-time password when no usable ADMIN_PASSWORD was given.
   * `notice` receives operator-facing explanations (ignored or invalid settings).
   */
  async bootstrap(notice: (message: string) => void = () => undefined): Promise<string | null> {
    const envPassword = this.cfg.initialAdminPassword;
    if (this.store.countUsers() > 0) {
      if (envPassword)
        notice(
          'ADMIN_PASSWORD is ignored because admin accounts already exist (it is only used on an empty database). ' +
            'Change passwords in the admin UI or with `node dist/cli/resetPassword.js <user>`, and remove ADMIN_PASSWORD from the container settings.',
        );
      return null;
    }
    let username = this.cfg.initialAdminUsername.trim();
    if (!/^[A-Za-z0-9._@-]{2,64}$/.test(username)) {
      notice(`ADMIN_USERNAME "${username.slice(0, 64)}" is invalid (2-64 letters, digits or ._@-); using "admin".`);
      username = 'admin';
    }
    let usable = envPassword;
    if (usable && usable.length < PASSWORD_MIN) {
      notice(`ADMIN_PASSWORD is ignored: it must be at least ${PASSWORD_MIN} characters. A one-time password was generated instead.`);
      usable = null;
    }
    const generated = usable ? null : randomId(15);
    // A generated password must be changed on first login; a password supplied via env is the operator's choice.
    this.store.createUser(username, await hashPassword(usable ?? generated!), generated !== null);
    this.gw.logEvent('info', 'audit.user.bootstrap', null, `Initial admin user "${username}" created`);
    if (usable)
      notice(`Initial admin account "${username}" created with ADMIN_PASSWORD. You can now remove ADMIN_PASSWORD from the container settings.`);
    this.bootstrappedUsername = username;
    return generated;
  }

  /** Username actually used by the last bootstrap (after validation). */
  bootstrappedUsername: string | null = null;

  private createSession(req: FastifyRequest, reply: FastifyReply, user: UserRow): string {
    const sid = randomId(32);
    const csrf = randomId(24);
    const now = Date.now();
    const ttl = this.cfg.adminSessionTtlHours * 3_600_000;
    this.store.db
      .prepare(
        'INSERT INTO admin_sessions (id_hash, user_id, csrf_token, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(hashToken(sid), user.id, csrf, now, now + ttl, now, req.ip, (req.headers['user-agent'] ?? '').slice(0, 300));
    const secure = useSecureCookie(this.cfg, req);
    reply.setCookie(secure ? SECURE_COOKIE : PLAIN_COOKIE, sid, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.floor(ttl / 1000),
    });
    return csrf;
  }

  /** Resolves the session cookie. Sliding expiry is capped by the absolute TTL set at login. */
  resolve(req: FastifyRequest): void {
    // In 'auto' mode a browser may hold either flavour; only the configured one counts otherwise.
    const sid =
      this.cfg.cookieSecure === 'auto'
        ? (req.cookies[SECURE_COOKIE] ?? req.cookies[PLAIN_COOKIE])
        : req.cookies[this.cfg.cookieSecure ? SECURE_COOKIE : PLAIN_COOKIE];
    if (!sid) return;
    const idHash = hashToken(sid);
    const row = this.store.db.prepare('SELECT * FROM admin_sessions WHERE id_hash = ?').get(idHash) as
      | { user_id: string; csrf_token: string; expires_at: number; last_seen_at: number }
      | undefined;
    if (!row) return;
    const now = Date.now();
    const idleLimit = 2 * 3_600_000; // 2h idle timeout
    if (row.expires_at <= now || now - row.last_seen_at > idleLimit) {
      this.store.db.prepare('DELETE FROM admin_sessions WHERE id_hash = ?').run(idHash);
      return;
    }
    const user = this.store.getUser(row.user_id);
    if (!user) return;
    if (now - row.last_seen_at > 60_000) this.store.db.prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE id_hash = ?').run(now, idHash);
    req.user = user;
    req.adminSession = { idHash, csrfToken: row.csrf_token };
  }

  pruneSessions(): void {
    this.store.db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(Date.now());
  }

  register(app: FastifyInstance): void {
    const loginBody = z.object({ username: z.string().min(1).max(100), password: z.string().min(1).max(256) });

    app.post('/api/auth/login', async (req, reply) => {
      const parsed = loginBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
      const { username, password } = parsed.data;
      // A Secure cookie set for a page served over plain HTTP is silently dropped by the browser,
      // which looks like "login works but nothing else does". Detect it from the page's Origin.
      if (this.cfg.cookieSecure === true && insecureOrigin(req.headers.origin)) {
        return reply.code(400).send({
          error: 'insecure_transport',
          message:
            'HTTPS가 아닌 주소(http://)로 접속해 로그인 쿠키를 저장할 수 없습니다. HTTPS로 접속하거나, 내부망에서만 쓰는 경우 컨테이너 환경 변수에 COOKIE_SECURE=false 를 넣고 다시 시작하세요.',
        });
      }
      const ukey = username.toLowerCase();
      if (this.ipFailures.blocked(req.ip) || this.userFailures.blocked(ukey)) {
        return reply.code(429).header('Retry-After', '900').send({ error: 'too_many_attempts', message: 'Too many failed attempts. Try again later.' });
      }
      const user = this.store.getUserByName(username);
      const ok = await verifyPassword(password, user?.passwordHash ?? (await getDummyPasswordHash()));
      if (!user || !ok) {
        this.ipFailures.fail(req.ip);
        this.userFailures.fail(ukey);
        this.gw.logEvent('warn', 'auth.admin_failed', null, `Admin login failed for "${username.slice(0, 100)}" from ${req.ip}`);
        return reply.code(401).send({ error: 'invalid_credentials', message: 'Invalid username or password' });
      }
      this.userFailures.reset(ukey);
      this.store.touchUserLogin(user.id);
      const csrf = this.createSession(req, reply, user);
      this.gw.logEvent('info', 'auth.admin_login', null, `Admin "${user.username}" logged in from ${req.ip}`, undefined, user.username);
      return { user: publicUser(user), csrfToken: csrf };
    });

    app.post('/api/auth/logout', async (req, reply) => {
      if (req.adminSession) this.store.db.prepare('DELETE FROM admin_sessions WHERE id_hash = ?').run(req.adminSession.idHash);
      reply.clearCookie(SECURE_COOKIE, { path: '/', secure: true });
      reply.clearCookie(PLAIN_COOKIE, { path: '/' });
      return { ok: true };
    });

    app.get('/api/auth/me', async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });
      return { user: publicUser(req.user), csrfToken: req.adminSession!.csrfToken };
    });

    const pwBody = z.object({ currentPassword: z.string().min(1).max(256), newPassword: passwordSchema });
    app.post('/api/auth/password', async (req, reply) => {
      const user = req.user!;
      const parsed = pwBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', message: parsed.error.issues[0]?.message });
      if (!(await verifyPassword(parsed.data.currentPassword, user.passwordHash))) {
        return reply.code(400).send({ error: 'invalid_credentials', message: 'Current password is incorrect' });
      }
      if (parsed.data.currentPassword === parsed.data.newPassword) {
        return reply.code(400).send({ error: 'invalid_request', message: 'New password must differ from the current one' });
      }
      this.store.setUserPassword(user.id, await hashPassword(parsed.data.newPassword), false);
      // Invalidate every other session of this user.
      this.store.db.prepare('DELETE FROM admin_sessions WHERE user_id = ? AND id_hash != ?').run(user.id, req.adminSession!.idHash);
      this.gw.logEvent('info', 'audit.user.password_changed', null, `Admin "${user.username}" changed password`, undefined, user.username);
      return { ok: true };
    });
  }

  /** preHandler guarding /api/*: authentication, forced password change, CSRF and same-origin checks. */
  guard = async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split('?')[0]!;
    if (!path.startsWith('/api/')) return;
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);

    if (unsafe) {
      const origin = req.headers.origin;
      if (origin) {
        let host: string | null = null;
        try {
          host = new URL(origin).host;
        } catch {
          /* invalid */
        }
        const expected = req.headers['x-forwarded-host'] && this.cfg.trustProxy ? String(req.headers['x-forwarded-host']) : req.headers.host;
        if (host !== expected) return reply.code(403).send({ error: 'bad_origin' });
      }
    }

    if (path === '/api/auth/login' || path === '/api/health') return;
    this.resolve(req);
    if (!req.user) return reply.code(401).send({ error: 'unauthenticated' });

    if (unsafe) {
      const token = req.headers['x-csrf-token'];
      if (typeof token !== 'string' || !safeEqual(token, req.adminSession!.csrfToken)) {
        return reply.code(403).send({ error: 'csrf' });
      }
    }
    const allowedWhileMustChange = ['/api/auth/me', '/api/auth/password', '/api/auth/logout'];
    if (req.user.mustChangePassword && !allowedWhileMustChange.includes(path)) {
      return reply.code(403).send({ error: 'password_change_required' });
    }
  };
}

/** True for an http:// page origin other than loopback (browsers accept Secure cookies only on https or localhost). */
export function insecureOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export function publicUser(u: UserRow) {
  return { id: u.id, username: u.username, mustChangePassword: u.mustChangePassword, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt };
}
