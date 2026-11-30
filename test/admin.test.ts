import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { startGateway } from './helpers.js';
import type { Runtime } from '../src/app.js';

let rt: Runtime;
let base: string;
let initialPassword: string;

beforeAll(async () => {
  ({ rt, base } = await startGateway());
  initialPassword = (await rt.auth.bootstrap())!;
});
afterAll(async () => {
  await rt.close();
});

class Session {
  cookie = '';
  csrf = '';
  async req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { ...extra };
    if (this.cookie) headers.cookie = this.cookie;
    if (this.csrf) headers['x-csrf-token'] = this.csrf;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0]!;
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: r.status, json, headers: r.headers };
  }
  async login(username: string, password: string) {
    const r = await this.req('POST', '/api/auth/login', { username, password });
    if (r.status === 200) this.csrf = r.json.csrfToken;
    return r;
  }
}

describe('admin API', () => {
  it('requires authentication', async () => {
    const s = new Session();
    expect((await s.req('GET', '/api/servers')).status).toBe(401);
  });

  it('forces a password change after bootstrap and enforces CSRF', async () => {
    const s = new Session();
    expect((await s.login('admin', 'wrong-password')).status).toBe(401);
    const r = await s.login('admin', initialPassword);
    expect(r.status).toBe(200);
    expect(r.json.user.mustChangePassword).toBe(true);
    expect(s.cookie).toMatch(/^mgw_session=/);
    expect((await s.req('GET', '/api/servers')).json.error).toBe('password_change_required');

    // CSRF token required for unsafe methods
    const csrf = s.csrf;
    s.csrf = '';
    expect((await s.req('POST', '/api/auth/password', { currentPassword: initialPassword, newPassword: 'a-much-longer-password' })).status).toBe(403);
    s.csrf = csrf;
    // Cross-origin request blocked even with a valid token
    expect(
      (await s.req('POST', '/api/auth/password', { currentPassword: initialPassword, newPassword: 'a-much-longer-password' }, { origin: 'https://evil.example' }))
        .status,
    ).toBe(403);
    expect((await s.req('POST', '/api/auth/password', { currentPassword: initialPassword, newPassword: 'short' })).status).toBe(400);
    expect((await s.req('POST', '/api/auth/password', { currentPassword: initialPassword, newPassword: 'a-much-longer-password' })).status).toBe(200);
    expect((await s.req('GET', '/api/servers')).status).toBe(200);
  });

  it('manages servers, tokens and keys; secrets are shown once and never listed', async () => {
    const s = new Session();
    expect((await s.login('admin', 'a-much-longer-password')).status).toBe(200);
    expect((await s.req('POST', '/api/servers', { slug: 'Bad Slug', name: 'x' })).status).toBe(400);
    const created = await s.req('POST', '/api/servers', { slug: 'photos', name: 'Photos' });
    expect(created.status).toBe(201);
    expect((await s.req('POST', '/api/servers', { slug: 'photos', name: 'dup' })).status).toBe(409);
    const id = created.json.id;

    const tok = await s.req('POST', `/api/servers/${id}/tokens`, { label: 'My iPhone' });
    expect(tok.json.token).toMatch(/^mgw_app_/);
    const detail = await s.req('GET', `/api/servers/${id}`);
    expect(JSON.stringify(detail.json)).not.toContain(tok.json.token);
    expect(detail.json.tokens[0].prefix).toBe(tok.json.token.slice(0, 14));

    const key = await s.req('POST', '/api/keys', { label: 'Claude', serverIds: [id] });
    expect(key.json.token).toMatch(/^mgw_key_/);
    const keys = await s.req('GET', '/api/keys');
    expect(JSON.stringify(keys.json)).not.toContain(key.json.token);
    expect(keys.json[0].serverIds).toEqual([id]);
    expect((await s.req('POST', `/api/keys/${key.json.id}/revoke`, {})).status).toBe(200);
    expect(rt.store.authenticateApiKey(key.json.token)).toBeNull();

    // Audit trail
    const ev = await s.req('GET', '/api/events?type=audit');
    expect(ev.json.items.map((e: any) => e.type)).toEqual(
      expect.arrayContaining(['audit.server.created', 'audit.app_token.created', 'audit.api_key.created', 'audit.api_key.revoked']),
    );
    expect((await s.req('GET', '/api/metrics?range=24h')).status).toBe(200);
    expect((await s.req('GET', '/api/traffic?limit=10')).status).toBe(200);

    expect((await s.req('DELETE', `/api/servers/${id}`)).status).toBe(200);
    expect(rt.store.getServer(id)).toBeNull();
  });

  it('locks out after repeated failed logins', async () => {
    const s = new Session();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await s.login('admin', `bad-${i}`)).status;
    expect(last).toBe(429);
  });

  it('explains instead of silently failing when a Secure cookie is used over plain HTTP', async () => {
    const g = await startGateway({ cookieSecure: true });
    try {
      await g.rt.auth.bootstrap();
      const login = (pageHost: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const u = new URL(`${g.base}/api/auth/login`);
          const req = http.request(
            { host: u.hostname, port: u.port, path: u.pathname, method: 'POST',
              headers: { host: pageHost, origin: `http://${pageHost}`, 'content-type': 'application/json' } },
            (res) => {
              let b = '';
              res.on('data', (c) => (b += c));
              res.on('end', () => resolve({ status: res.statusCode!, body: b }));
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify({ username: 'admin', password: 'x' }));
        });
      // Page opened as http://192.168.0.10:8081 → explained error
      const r = await login('192.168.0.10:8081');
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body).error).toBe('insecure_transport');
      // http://localhost (e.g. an SSH tunnel) is fine: browsers accept Secure cookies there
      expect((await login('localhost:8081')).status).toBe(401);
    } finally {
      await g.rt.close();
    }
  });

  it('picks the cookie flavour from the page scheme when COOKIE_SECURE=auto', async () => {
    const g = await startGateway({ cookieSecure: 'auto', initialAdminPassword: 'auto-cookie-password' });
    try {
      await g.rt.auth.bootstrap();
      const u = new URL(g.base);
      const call = (method: string, p: string, headers: Record<string, string>, body?: string) =>
        new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
          const req = http.request({ host: u.hostname, port: u.port, path: p, method, headers }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers }));
          });
          req.on('error', reject);
          req.end(body);
        });
      const body = JSON.stringify({ username: 'admin', password: 'auto-cookie-password' });
      // http:// page on the LAN → plain cookie that the browser will keep and send back
      const lan = await call('POST', '/api/auth/login', { host: '192.168.0.10:8081', origin: 'http://192.168.0.10:8081', 'content-type': 'application/json' }, body);
      expect(lan.status).toBe(200);
      const lanCookie = String(lan.headers['set-cookie']);
      expect(lanCookie).toMatch(/^mgw_session=/);
      expect(lanCookie).not.toMatch(/Secure/);
      const me = await call('GET', '/api/auth/me', { host: '192.168.0.10:8081', cookie: lanCookie.split(';')[0]! });
      expect(me.status).toBe(200);
      // https page (e.g. behind Tailscale Serve) → __Host- Secure cookie
      const tls = await call('POST', '/api/auth/login', { host: 'gw.example.ts.net:8443', origin: 'https://gw.example.ts.net:8443', 'content-type': 'application/json' }, body);
      expect(tls.status).toBe(200);
      expect(String(tls.headers['set-cookie'])).toMatch(/^__Host-mgw_session=.*Secure/);
    } finally {
      await g.rt.close();
    }
  });

  it('sets security headers', async () => {
    const r = await new Session().req('GET', '/api/health');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('cache-control')).toBe('no-store');
  });
});
