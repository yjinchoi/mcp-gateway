import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Gateway } from '../gateway/gateway.js';
import { describeDevice } from '../gateway/gateway.js';
import { createAgentAuth } from '../gateway/mcpHttp.js';

/**
 * Test console (App Review): a thin web client at /console/<slug> that logs in with the server's
 * API key and drives an ordinary MCP session on /mcp/<slug>. Only servers with `testConsole` on
 * have it; everything else answers 404. The page itself holds no secrets and the key never goes
 * into a URL: the browser keeps it in sessionStorage and sends it as `Authorization: Bearer`.
 */

/** Static files of the page (repo `console/`, copied next to `dist/` in the image). */
export const CONSOLE_DIR = fileURLToPath(new URL('../../console/', import.meta.url));

const ASSETS: Record<string, string> = {
  'console.js': 'text/javascript; charset=utf-8',
  'mcp-client.js': 'text/javascript; charset=utf-8',
  'console.css': 'text/css; charset=utf-8',
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function load(name: string): Buffer | null {
  try {
    return fs.readFileSync(path.join(CONSOLE_DIR, name));
  } catch {
    return null;
  }
}

export function registerConsoleRoutes(app: FastifyInstance, gw: Gateway): void {
  const files = new Map<string, Buffer>();
  for (const name of ['index.html', ...Object.keys(ASSETS)]) {
    const b = load(name);
    if (b) files.set(name, b);
  }
  const authenticate = createAgentAuth(gw);

  const consoleServer = (slug: string) => {
    const s = gw.store.getServerBySlug(slug);
    return s && s.enabled && s.testConsole ? s : null;
  };
  const notFound = (reply: FastifyReply) => reply.code(404).header('cache-control', 'no-store').type('text/plain').send('Not found');

  const page = async (req: FastifyRequest<{ Params: { slug: string } }>, reply: FastifyReply) => {
    const html = files.get('index.html');
    if (!consoleServer(req.params.slug) || !html) return notFound(reply);
    return reply
      .header('content-security-policy', CSP)
      .header('cache-control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(html);
  };
  app.get('/console/:slug', page);
  app.get('/console/:slug/', page);

  app.get<{ Params: { file: string } }>('/console-assets/:file', async (req, reply) => {
    const body = files.get(req.params.file);
    const type = ASSETS[req.params.file];
    if (!body || !type) return notFound(reply);
    return reply.header('cache-control', 'no-cache').type(type).send(body);
  });

  /**
   * Who am I / is the app there — the console's login check and status line. Same key checks as
   * the MCP endpoint (scope, rate limit, failure limiter). Tool calls do not go through here.
   */
  app.get<{ Params: { slug: string } }>('/console/:slug/status', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (!consoleServer(req.params.slug)) return notFound(reply);
    const auth = authenticate(req, reply, req.params.slug);
    if (!auth) return reply;
    const { server, key } = auth;
    const conn = gw.pickConnection(server.id);
    const row = gw.store.getServer(server.id);
    return {
      server: { slug: server.slug, name: server.name },
      key: { label: key.label },
      app: {
        connected: !!conn,
        connectedAt: conn ? new Date(conn.connectedAt).toISOString() : null,
        device: conn ? describeDevice(conn) : null,
        lastConnectedAt: row?.lastConnectedAt ? new Date(row.lastConnectedAt).toISOString() : null,
        lastDisconnectedAt: row?.lastDisconnectedAt ? new Date(row.lastDisconnectedAt).toISOString() : null,
      },
    };
  });
}
