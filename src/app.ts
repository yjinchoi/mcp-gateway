import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Config } from './config.js';
import type { DB } from './db.js';
import { Store } from './store.js';
import { LiveBus, LogWriter } from './logging.js';
import { Gateway } from './gateway/gateway.js';
import { registerMcpEndpoint } from './gateway/mcpHttp.js';
import { registerFileRoutes } from './files/routes.js';
import { registerConsoleRoutes } from './console/routes.js';
import { attachTunnel } from './gateway/tunnel.js';
import { AdminAuth } from './admin/auth.js';
import { registerAdminRoutes } from './admin/routes.js';

export interface Runtime {
  cfg: Config;
  db: DB;
  store: Store;
  bus: LiveBus;
  log: LogWriter;
  gw: Gateway;
  auth: AdminAuth;
  publicApp: FastifyInstance;
  adminApp: FastifyInstance | null;
  close(): Promise<void>;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(app: FastifyInstance, cfg: Config): void {
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('cross-origin-resource-policy', 'same-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', CSP);
    if (cfg.cookieSecure === true) reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (req.url.startsWith('/api/') || req.url.startsWith('/mcp/') || req.url.startsWith('/files/')) reply.header('cache-control', 'no-store');
    return payload;
  });
}

function makeApp(cfg: Config): FastifyInstance {
  return Fastify<import('node:http').Server>({
    logger: {
      level: cfg.logLevel,
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    },
    // Trust exactly one hop (the reverse proxy in front of us): client IP = right-most X-Forwarded-For entry.
    trustProxy: cfg.trustProxy ? (_addr: string, hop: number) => hop < 1 : false,
    bodyLimit: cfg.mcpBodyLimitBytes,
    logController: new LogController({ disableRequestLogging: cfg.logLevel !== 'debug' }),
    return503OnClosing: true,
  });
}

/** IP of the client for raw upgrade requests, consistent with Fastify's `trustProxy: 1`. */
function ipResolver(cfg: Config) {
  return (req: IncomingMessage): string => {
    if (cfg.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      const list = (Array.isArray(xff) ? xff.join(',') : (xff ?? '')).split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length) return list[list.length - 1]!;
    }
    return req.socket.remoteAddress ?? 'unknown';
  };
}

function registerAdmin(app: FastifyInstance, rt: Omit<Runtime, 'publicApp' | 'adminApp' | 'close'>): void {
  app.register(cookie);
  app.addHook('preHandler', rt.auth.guard);
  app.register(async (scope) => {
    rt.auth.register(scope);
    registerAdminRoutes(scope, { cfg: rt.cfg, store: rt.store, gw: rt.gw, log: rt.log, bus: rt.bus, auth: rt.auth });
  });

  const index = path.join(rt.cfg.webDir, 'index.html');
  if (fs.existsSync(index)) {
    app.register(fastifyStatic, { root: rt.cfg.webDir, wildcard: true, index: false, maxAge: '1h' });
    const sendIndex = (_req: unknown, reply: import('fastify').FastifyReply) =>
      reply.header('cache-control', 'no-cache').type('text/html').send(fs.createReadStream(index));
    app.get('/', sendIndex);
    app.setNotFoundHandler((req, reply) => {
      const p = req.url.split('?')[0]!;
      if (req.method === 'GET' && !p.startsWith('/api/') && !p.startsWith('/mcp/') && !path.extname(p)) return sendIndex(req, reply);
      return reply.code(404).send({ error: 'not_found' });
    });
  } else {
    app.get('/', async (_req, reply) => reply.type('text/plain').send('MCP Gateway admin UI is not built (web/dist missing).'));
  }
}

export async function createRuntime(cfg: Config, db: DB): Promise<Runtime> {
  const store = new Store(db);
  const bus = new LiveBus();
  const log = new LogWriter(db, bus, { retentionDays: cfg.logRetentionDays, maxRows: cfg.logMaxRows });
  const gw = new Gateway(cfg, store, log, bus);
  const auth = new AdminAuth(cfg, store, gw);
  const base = { cfg, db, store, bus, log, gw, auth };

  const publicApp = makeApp(cfg);
  securityHeaders(publicApp, cfg);
  publicApp.get('/healthz', async () => ({ ok: true }));
  // Some MCP clients send `Content-Type: application/json` with an empty body (e.g. on DELETE).
  // Accept that instead of failing with 400, while keeping Fastify's safe JSON parsing.
  const defaultJson = publicApp.getDefaultJsonParser('error', 'error');
  publicApp.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    return defaultJson(req, text, done);
  });
  registerMcpEndpoint(publicApp, gw);
  registerConsoleRoutes(publicApp, gw);
  await registerFileRoutes(publicApp, gw);

  let adminApp: FastifyInstance | null = null;
  if (cfg.adminPort) {
    adminApp = makeApp(cfg);
    securityHeaders(adminApp, cfg);
    registerAdmin(adminApp, base);
  } else {
    registerAdmin(publicApp, base);
  }

  await publicApp.ready();
  attachTunnel(publicApp.server, gw, ipResolver(cfg));
  if (adminApp) {
    await adminApp.ready();
    adminApp.server.on('upgrade', (_req, socket) => socket.destroy());
  }

  const housekeeping = setInterval(() => {
    try {
      log.prune();
      auth.pruneSessions();
    } catch (e) {
      publicApp.log.error({ err: e }, 'housekeeping failed');
    }
  }, 3_600_000);
  housekeeping.unref();
  const flusher = setInterval(() => log.flush(), 2000);
  flusher.unref();

  return {
    ...base,
    publicApp,
    adminApp,
    async close() {
      clearInterval(housekeeping);
      clearInterval(flusher);
      await gw.shutdown();
      await publicApp.close();
      if (adminApp) await adminApp.close();
      log.flush();
    },
  };
}
