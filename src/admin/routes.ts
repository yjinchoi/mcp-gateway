import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import { MAX_WAIT_FOR_DEVICE_MS, type Store } from '../store.js';
import type { Gateway } from '../gateway/gateway.js';
import type { LiveBus, LogWriter } from '../logging.js';
import { hashPassword } from '../lib/crypto.js';
import { type AdminAuth, passwordSchema, publicUser } from './auth.js';
import { TUNNEL_PATH } from '../gateway/tunnel.js';

const APP_VERSION = (() => {
  try {
    const p = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../package.json');
    return (JSON.parse(fs.readFileSync(p, 'utf8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
})();

const slugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Slug must be lowercase letters, digits and dashes');

const serverBody = z.object({
  slug: slugSchema,
  name: z.string().trim().min(1).max(100),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  requestTimeoutMs: z.number().int().min(1000).max(30 * 60_000).nullable().optional(),
  waitForDeviceMs: z.number().int().min(0).max(MAX_WAIT_FOR_DEVICE_MS).nullable().optional(),
  logPayloads: z.boolean().optional(),
  maxLoggedPayloadBytes: z.number().int().min(0).max(4 * 1024 * 1024).optional(),
  filesRequireApiKey: z.boolean().optional(),
  testConsole: z.boolean().optional(),
});

const keyBody = z.object({
  label: z.string().trim().min(1).max(100),
  allServers: z.boolean().default(false),
  serverIds: z.array(z.string().max(64)).max(500).default([]),
  rateLimitPerMin: z.number().int().min(0).max(100_000).nullable().optional(),
  expiresAt: z.number().int().positive().nullable().optional(),
});

function bad(reply: FastifyReply, err: z.ZodError) {
  const i = err.issues[0];
  return reply.code(400).send({ error: 'invalid_request', message: i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request' });
}

export function registerAdminRoutes(
  app: FastifyInstance,
  deps: { cfg: Config; store: Store; gw: Gateway; log: LogWriter; bus: LiveBus; auth: AdminAuth },
): void {
  const { cfg, store, gw, log, bus, auth } = deps;
  const actor = (req: FastifyRequest) => req.user?.username ?? 'unknown';
  const audit = (req: FastifyRequest, type: string, serverId: string | null, message: string, data?: unknown) =>
    gw.logEvent('info', `audit.${type}`, serverId, message, data, actor(req));

  const publicBase = (req: FastifyRequest) => {
    if (cfg.publicUrl) return cfg.publicUrl;
    const proto = cfg.trustProxy ? String(req.headers['x-forwarded-proto'] ?? req.protocol) : req.protocol;
    return `${proto}://${req.headers.host}`;
  };

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/info', async (req) => {
    const base = publicBase(req);
    return {
      version: APP_VERSION,
      publicUrl: base,
      publicUrlConfigured: !!cfg.publicUrl,
      mcpUrlTemplate: `${base}/mcp/{slug}`,
      consoleUrlTemplate: `${base}/console/{slug}`,
      tunnelUrl: `${base.replace(/^http/, 'ws')}${TUNNEL_PATH}`,
      defaults: {
        requestTimeoutMs: cfg.defaultRequestTimeoutMs,
        waitForDeviceMs: cfg.defaultWaitForDeviceMs,
        rateLimitPerMin: cfg.defaultRateLimitPerMin,
        logRetentionDays: cfg.logRetentionDays,
      },
    };
  });

  // ---------------------------------------------------------------- servers
  app.get('/api/servers', async () => {
    const status = gw.status();
    return store.listServers().map((s) => ({
      ...s,
      tools: undefined,
      prompts: undefined,
      resources: undefined,
      resourceTemplates: undefined,
      instructions: undefined,
      toolCount: s.tools?.length ?? null,
      online: status.connections.filter((c) => c.serverId === s.id).length,
      sessions: status.sessions.filter((x) => x.serverId === s.id).length,
    }));
  });

  app.post('/api/servers', async (req, reply) => {
    const p = serverBody.safeParse(req.body);
    if (!p.success) return bad(reply, p.error);
    if (store.getServerBySlug(p.data.slug)) return reply.code(409).send({ error: 'conflict', message: 'Slug already in use' });
    const s = store.createServer(p.data);
    audit(req, 'server.created', s.id, `Server "${s.name}" (${s.slug}) created`);
    return reply.code(201).send(s);
  });

  app.get<{ Params: { id: string } }>('/api/servers/:id', async (req, reply) => {
    const s = store.getServer(req.params.id);
    if (!s) return reply.code(404).send({ error: 'not_found' });
    const status = gw.status();
    return {
      ...s,
      connections: status.connections.filter((c) => c.serverId === s.id),
      sessions: status.sessions.filter((x) => x.serverId === s.id),
      tokens: store.listAppTokens(s.id),
    };
  });

  app.patch<{ Params: { id: string } }>('/api/servers/:id', async (req, reply) => {
    const p = serverBody.partial().safeParse(req.body);
    if (!p.success) return bad(reply, p.error);
    const cur = store.getServer(req.params.id);
    if (!cur) return reply.code(404).send({ error: 'not_found' });
    if (p.data.slug && p.data.slug !== cur.slug && store.getServerBySlug(p.data.slug))
      return reply.code(409).send({ error: 'conflict', message: 'Slug already in use' });
    const s = store.updateServer(cur.id, p.data)!;
    gw.invalidateServer(s.id);
    audit(req, 'server.updated', s.id, `Server "${s.name}" updated`, { fields: Object.keys(p.data) });
    return s;
  });

  app.delete<{ Params: { id: string } }>('/api/servers/:id', async (req, reply) => {
    const s = store.getServer(req.params.id);
    if (!s) return reply.code(404).send({ error: 'not_found' });
    store.deleteServer(s.id);
    gw.invalidateServer(s.id);
    audit(req, 'server.deleted', s.id, `Server "${s.name}" (${s.slug}) deleted`);
    return { ok: true };
  });

  // ---------------------------------------------------------------- relayed files
  app.get<{ Params: { id: string } }>('/api/servers/:id/files', async (req, reply) => {
    if (!store.getServer(req.params.id)) return reply.code(404).send({ error: 'not_found' });
    return {
      enabled: gw.files.enabled,
      limits: gw.files.enabled ? { ...gw.files.welcomeInfo(), serverQuotaBytes: cfg.files.serverQuotaBytes } : null,
      items: gw.files.listActive(req.params.id),
    };
  });

  app.delete<{ Params: { id: string; fileId: string } }>('/api/servers/:id/files/:fileId', async (req, reply) => {
    try {
      gw.files.delete(req.params.id, req.params.fileId, `admin ${actor(req)}`);
    } catch {
      return reply.code(404).send({ error: 'not_found' });
    }
    audit(req, 'file.deleted', req.params.id, 'Relayed file deleted by admin', { fileId: req.params.fileId });
    return { ok: true };
  });

  // ---------------------------------------------------------------- app tokens
  app.post<{ Params: { id: string } }>('/api/servers/:id/tokens', async (req, reply) => {
    const p = z.object({ label: z.string().trim().min(1).max(100) }).safeParse(req.body);
    if (!p.success) return bad(reply, p.error);
    const s = store.getServer(req.params.id);
    if (!s) return reply.code(404).send({ error: 'not_found' });
    const { row, token } = store.createAppToken(s.id, p.data.label);
    audit(req, 'app_token.created', s.id, `App token "${row.label}" created for "${s.name}"`, { tokenId: row.id });
    return reply.code(201).send({ ...row, token });
  });

  app.delete<{ Params: { id: string; tokenId: string } }>('/api/servers/:id/tokens/:tokenId', async (req, reply) => {
    if (!store.revokeAppToken(req.params.id, req.params.tokenId)) return reply.code(404).send({ error: 'not_found' });
    gw.disconnectToken(req.params.tokenId, 'token revoked');
    audit(req, 'app_token.revoked', req.params.id, 'App token revoked', { tokenId: req.params.tokenId });
    return { ok: true };
  });

  // ---------------------------------------------------------------- api keys
  app.get('/api/keys', async () => store.listApiKeys());

  app.post('/api/keys', async (req, reply) => {
    const p = keyBody.safeParse(req.body);
    if (!p.success) return bad(reply, p.error);
    if (!p.data.allServers && p.data.serverIds.length === 0)
      return reply.code(400).send({ error: 'invalid_request', message: 'Select at least one server or allow all servers' });
    const { row, token } = store.createApiKey(p.data);
    audit(req, 'api_key.created', null, `API key "${row.label}" created`, { keyId: row.id, allServers: row.allServers, serverIds: row.serverIds });
    return reply.code(201).send({ ...row, token });
  });

  app.patch<{ Params: { id: string } }>('/api/keys/:id', async (req, reply) => {
    const p = keyBody.partial().safeParse(req.body);
    if (!p.success) return bad(reply, p.error);
    if (!store.getApiKey(req.params.id)) return reply.code(404).send({ error: 'not_found' });
    const row = store.updateApiKey(req.params.id, p.data)!;
    // Scope may have shrunk: drop sessions that are no longer allowed.
    for (const s of gw.listSessions())
      if (s.apiKey.id === row.id && !row.allServers && !row.serverIds.includes(s.serverId)) void s.transport.close();
    audit(req, 'api_key.updated', null, `API key "${row.label}" updated`, { keyId: row.id, fields: Object.keys(p.data) });
    return row;
  });

  app.post<{ Params: { id: string } }>('/api/keys/:id/revoke', async (req, reply) => {
    if (!store.revokeApiKey(req.params.id)) return reply.code(404).send({ error: 'not_found' });
    gw.closeSessionsForApiKey(req.params.id);
    audit(req, 'api_key.revoked', null, 'API key revoked', { keyId: req.params.id });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/keys/:id', async (req, reply) => {
    if (!store.deleteApiKey(req.params.id)) return reply.code(404).send({ error: 'not_found' });
    gw.closeSessionsForApiKey(req.params.id);
    audit(req, 'api_key.deleted', null, 'API key deleted', { keyId: req.params.id });
    return { ok: true };
  });

  // ---------------------------------------------------------------- users
  app.get('/api/users', async () => store.listUsers().map(publicUser));

  app.post('/api/users', async (req, reply) => {
    const p = z
      .object({ username: z.string().trim().min(2).max(64).regex(/^[A-Za-z0-9._@-]+$/), password: passwordSchema })
      .safeParse(req.body);
    if (!p.success) return bad(reply, p.error);
    if (store.getUserByName(p.data.username)) return reply.code(409).send({ error: 'conflict', message: 'Username already exists' });
    // New users must choose their own password on first login.
    const u = store.createUser(p.data.username, await hashPassword(p.data.password), true);
    audit(req, 'user.created', null, `Admin user "${u.username}" created`);
    return reply.code(201).send(publicUser(u));
  });

  app.delete<{ Params: { id: string } }>('/api/users/:id', async (req, reply) => {
    if (req.params.id === req.user!.id) return reply.code(400).send({ error: 'invalid_request', message: 'You cannot delete yourself' });
    const u = store.getUser(req.params.id);
    if (!u) return reply.code(404).send({ error: 'not_found' });
    store.deleteUser(u.id);
    audit(req, 'user.deleted', null, `Admin user "${u.username}" deleted`);
    return { ok: true };
  });

  // ---------------------------------------------------------------- live status / control
  app.get('/api/status', async () => gw.status());

  app.post<{ Params: { id: string } }>('/api/connections/:id/disconnect', async (req, reply) => {
    const c = gw.getConnection(req.params.id);
    if (!c) return reply.code(404).send({ error: 'not_found' });
    c.close(4000, 'disconnected by administrator');
    audit(req, 'connection.disconnected', c.serverId, `App connection ${c.id} disconnected by admin`);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    const s = gw.getSession(req.params.id);
    if (!s) return reply.code(404).send({ error: 'not_found' });
    await s.transport.close();
    audit(req, 'session.terminated', s.serverId, `Agent session terminated by admin`, { session: req.params.id });
    return { ok: true };
  });

  // ---------------------------------------------------------------- traffic logs
  const trafficQuery = z.object({
    serverId: z.string().max(64).optional(),
    sessionId: z.string().max(128).optional(),
    apiKeyId: z.string().max(64).optional(),
    method: z.string().max(200).optional(),
    tool: z.string().max(200).optional(),
    status: z.string().max(20).optional(),
    direction: z.enum(['agent>app', 'app>agent']).optional(),
    kind: z.enum(['request', 'notification']).optional(),
    q: z.string().max(200).optional(),
    since: z.coerce.number().int().optional(),
    until: z.coerce.number().int().optional(),
    before: z.coerce.number().int().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  });

  function trafficWhere(q: z.infer<typeof trafficQuery>): { sql: string; args: unknown[] } {
    const w: string[] = [];
    const a: unknown[] = [];
    const eq = (col: string, v: unknown) => {
      if (v !== undefined && v !== '') {
        w.push(`${col} = ?`);
        a.push(v);
      }
    };
    eq('server_id', q.serverId);
    eq('session_id', q.sessionId);
    eq('api_key_id', q.apiKeyId);
    eq('method', q.method);
    eq('tool', q.tool);
    eq('status', q.status);
    eq('direction', q.direction);
    eq('kind', q.kind);
    if (q.since) (w.push('ts >= ?'), a.push(q.since));
    if (q.until) (w.push('ts <= ?'), a.push(q.until));
    if (q.before) (w.push('id < ?'), a.push(q.before));
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      w.push("(method LIKE ? ESCAPE '\\' OR tool LIKE ? ESCAPE '\\' OR error_message LIKE ? ESCAPE '\\' OR request_body LIKE ? ESCAPE '\\' OR response_body LIKE ? ESCAPE '\\')");
      a.push(like, like, like, like, like);
    }
    return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', args: a };
  }

  const SUMMARY_COLS =
    'id, ts, server_id AS serverId, session_id AS sessionId, api_key_id AS apiKeyId, connection_id AS connectionId, direction, kind, method, tool, rpc_id AS rpcId, status, error_code AS errorCode, error_message AS errorMessage, duration_ms AS durationMs, request_bytes AS requestBytes, response_bytes AS responseBytes';

  app.get('/api/traffic', async (req, reply) => {
    const p = trafficQuery.safeParse(req.query);
    if (!p.success) return bad(reply, p.error);
    log.flush();
    const { sql, args } = trafficWhere(p.data);
    const rows = store.db.prepare(`SELECT ${SUMMARY_COLS} FROM traffic ${sql} ORDER BY id DESC LIMIT ?`).all(...args, p.data.limit);
    return { items: rows, nextBefore: rows.length === p.data.limit ? (rows.at(-1) as { id: number }).id : null };
  });

  app.get('/api/traffic/export', async (req, reply) => {
    const p = trafficQuery.extend({ limit: z.coerce.number().int().min(1).max(50_000).default(10_000) }).safeParse(req.query);
    if (!p.success) return bad(reply, p.error);
    log.flush();
    const { sql, args } = trafficWhere(p.data);
    const stmt = store.db.prepare(`SELECT ${SUMMARY_COLS}, request_body AS requestBody, response_body AS responseBody FROM traffic ${sql} ORDER BY id DESC LIMIT ?`);
    audit(req, 'traffic.exported', p.data.serverId ?? null, 'Traffic log exported');
    reply.header('content-type', 'application/x-ndjson; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="mcp-traffic-${Date.now()}.ndjson"`);
    const lines: string[] = [];
    for (const r of stmt.iterate(...args, p.data.limit)) lines.push(JSON.stringify(r));
    return lines.join('\n') + '\n';
  });

  app.get<{ Params: { id: string } }>('/api/traffic/:id', async (req, reply) => {
    log.flush();
    const r = store.db
      .prepare(`SELECT ${SUMMARY_COLS}, request_body AS requestBody, response_body AS responseBody FROM traffic WHERE id = ?`)
      .get(Number(req.params.id));
    if (!r) return reply.code(404).send({ error: 'not_found' });
    return r;
  });

  app.get('/api/events', async (req, reply) => {
    const p = z
      .object({
        serverId: z.string().max(64).optional(),
        type: z.string().max(100).optional(),
        level: z.enum(['info', 'warn', 'error']).optional(),
        before: z.coerce.number().int().optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .safeParse(req.query);
    if (!p.success) return bad(reply, p.error);
    const w: string[] = [];
    const a: unknown[] = [];
    if (p.data.serverId) (w.push('server_id = ?'), a.push(p.data.serverId));
    if (p.data.type) (w.push('type LIKE ?'), a.push(`${p.data.type.replace(/[%_]/g, '')}%`));
    if (p.data.level) (w.push('level = ?'), a.push(p.data.level));
    if (p.data.before) (w.push('id < ?'), a.push(p.data.before));
    const rows = store.db
      .prepare(
        `SELECT id, ts, level, type, server_id AS serverId, actor, message, data FROM events ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      )
      .all(...a, p.data.limit)
      .map((r) => {
        const row = r as { id: number; data: string | null };
        return { ...row, data: row.data ? (JSON.parse(row.data) as unknown) : null };
      });
    return { items: rows, nextBefore: rows.length === p.data.limit ? (rows.at(-1) as { id: number }).id : null };
  });

  // ---------------------------------------------------------------- metrics
  app.get('/api/metrics', async (req, reply) => {
    const p = z
      .object({ serverId: z.string().max(64).optional(), range: z.enum(['1h', '6h', '24h', '7d']).default('1h') })
      .safeParse(req.query);
    if (!p.success) return bad(reply, p.error);
    log.flush();
    const spans = { '1h': [3_600_000, 60_000], '6h': [21_600_000, 300_000], '24h': [86_400_000, 900_000], '7d': [604_800_000, 3 * 3_600_000] } as const;
    const [span, bucket] = spans[p.data.range];
    const since = Date.now() - span;
    const sf = p.data.serverId ? 'AND server_id = ?' : '';
    const args = p.data.serverId ? [since, p.data.serverId] : [since];
    const base = `FROM traffic WHERE kind = 'request' AND direction = 'agent>app' AND ts >= ? ${sf}`;

    const series = store.db
      .prepare(
        `SELECT (ts / ${bucket}) * ${bucket} AS t, COUNT(*) AS requests, SUM(status != 'ok') AS errors, CAST(AVG(duration_ms) AS INTEGER) AS avgMs ${base} GROUP BY t ORDER BY t`,
      )
      .all(...args);
    const totals = store.db
      .prepare(`SELECT COUNT(*) AS requests, COALESCE(SUM(status != 'ok'), 0) AS errors, CAST(AVG(duration_ms) AS INTEGER) AS avgMs ${base}`)
      .get(...args) as { requests: number; errors: number; avgMs: number | null };
    const byStatus = store.db.prepare(`SELECT status, COUNT(*) AS n ${base} GROUP BY status ORDER BY n DESC`).all(...args);
    const byMethod = store.db
      .prepare(
        `SELECT method, tool, COUNT(*) AS requests, SUM(status != 'ok') AS errors, CAST(AVG(duration_ms) AS INTEGER) AS avgMs, MAX(duration_ms) AS maxMs ${base} GROUP BY method, tool ORDER BY requests DESC LIMIT 25`,
      )
      .all(...args);
    const byServer = store.db
      .prepare(
        `SELECT server_id AS serverId, COUNT(*) AS requests, SUM(status != 'ok') AS errors, CAST(AVG(duration_ms) AS INTEGER) AS avgMs ${base} GROUP BY server_id ORDER BY requests DESC`,
      )
      .all(...args);
    // Percentiles from a bounded sample of the most recent requests.
    const durations = (
      store.db.prepare(`SELECT duration_ms AS d ${base} AND duration_ms IS NOT NULL ORDER BY id DESC LIMIT 20000`).all(...args) as { d: number }[]
    )
      .map((r) => r.d)
      .sort((a, b) => a - b);
    const pct = (q: number) => (durations.length ? durations[Math.min(durations.length - 1, Math.floor(q * durations.length))]! : null);
    return {
      range: p.data.range,
      bucketMs: bucket,
      since,
      totals: { ...totals, p50Ms: pct(0.5), p95Ms: pct(0.95), p99Ms: pct(0.99) },
      series,
      byStatus,
      byMethod,
      byServer,
    };
  });

  // ---------------------------------------------------------------- live feed (SSE)
  app.get('/api/live', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('status', gw.status());
    const onMsg = (m: { channel: string; payload: unknown }) => send(m.channel, m.payload);
    bus.on('message', onMsg);
    const ka = setInterval(() => res.write(': ka\n\n'), 15_000);
    // Re-validate the admin session periodically so logout/expiry ends the stream.
    const recheck = setInterval(() => {
      const r = { cookies: req.cookies, headers: req.headers, user: undefined } as unknown as FastifyRequest;
      auth.resolve(r);
      if (!r.user) res.end();
    }, 60_000);
    req.raw.on('close', () => {
      clearInterval(ka);
      clearInterval(recheck);
      bus.off('message', onMsg);
    });
  });

}
