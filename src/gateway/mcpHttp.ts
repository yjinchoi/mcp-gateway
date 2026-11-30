import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { AgentSession } from './agentSession.js';
import type { Gateway } from './gateway.js';
import { bearerToken, FailureLimiter } from '../lib/http.js';

const MAX_SESSIONS_PER_KEY = 100;

function rpcError(reply: FastifyReply, http: number, code: number, message: string, headers: Record<string, string> = {}) {
  reply.code(http).headers(headers).type('application/json').send({ jsonrpc: '2.0', id: null, error: { code, message } });
}

function isInitialize(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => typeof m === 'object' && m !== null && (m as { method?: unknown }).method === 'initialize');
}

/**
 * MCP Streamable HTTP endpoint for AI agents: POST/GET/DELETE /mcp/:slug
 * Agents authenticate with `Authorization: Bearer mgw_key_…`.
 */
export function registerMcpEndpoint(app: FastifyInstance, gw: Gateway): void {
  const failures = new FailureLimiter(20, 60_000);

  const handler = async (req: FastifyRequest<{ Params: { slug: string } }>, reply: FastifyReply) => {
    const ip = req.ip;

    // DNS-rebinding / browser CSRF protection: reject any browser Origin that is not explicitly allowed.
    const origin = req.headers.origin;
    if (origin && !gw.config.mcpAllowedOrigins.includes(origin)) {
      return rpcError(reply, 403, -32000, 'Origin not allowed');
    }

    if (failures.blocked(ip)) return rpcError(reply, 429, -32000, 'Too many failed authentication attempts', { 'Retry-After': '60' });

    const server = gw.store.getServerBySlug(req.params.slug);
    const token = bearerToken(req.headers.authorization);
    const key = token ? gw.store.authenticateApiKey(token) : null;
    const scoped = key && server && (key.allServers || key.serverIds.includes(server.id));
    if (!key || !scoped) {
      failures.fail(ip);
      gw.logEvent('warn', 'auth.agent_failed', server?.id ?? null, `Agent authentication failed from ${ip}`, {
        slug: req.params.slug.slice(0, 100),
        reason: !token ? 'missing token' : !key ? 'invalid key' : 'key not allowed for server',
      });
      // Same response for unknown server and bad key, so server slugs cannot be enumerated.
      return rpcError(reply, 401, -32001, 'Unauthorized', { 'WWW-Authenticate': 'Bearer realm="mcp-gateway"' });
    }
    if (!server.enabled) return rpcError(reply, 503, -32000, 'This MCP server is disabled');
    if (!gw.allowRequest(key.id, key.rateLimitPerMin)) {
      return rpcError(reply, 429, -32000, 'Rate limit exceeded', { 'Retry-After': '10' });
    }
    gw.store.touchApiKey(key.id, ip);

    const sid = req.headers['mcp-session-id'];
    let session: AgentSession | undefined;
    if (typeof sid === 'string' && sid) {
      session = gw.getSession(sid);
      // A session is bound to the server and the key that created it.
      if (!session || session.serverId !== server.id || session.apiKey.id !== key.id) {
        return rpcError(reply, 404, -32001, 'Session not found');
      }
    } else if (req.method === 'POST' && isInitialize(req.body)) {
      if (gw.listSessions().filter((s) => s.apiKey.id === key.id).length >= MAX_SESSIONS_PER_KEY) {
        return rpcError(reply, 429, -32000, 'Too many open sessions for this API key');
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => gw.registerSession(session!, id),
      });
      session = new AgentSession(gw, server.id, { id: key.id, label: key.label }, ip, transport);
    } else {
      return rpcError(reply, 400, -32000, 'Bad Request: missing Mcp-Session-Id (send initialize first)');
    }

    reply.hijack();
    // Reverse proxies such as nginx (incl. Synology DSM) must not buffer SSE streams.
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    try {
      await session.transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (e) {
      req.log.error({ err: e }, 'mcp transport error');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }));
      }
    }
  };

  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/mcp/:slug', handler });
}
