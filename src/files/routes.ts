import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import type { Gateway } from '../gateway/gateway.js';
import { bearerToken, FailureLimiter } from '../lib/http.js';
import { StoreError, contentDisposition, safeMimeType, type FileRow } from './fileRelay.js';

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not_found' });

function declaredLength(req: FastifyRequest): number | null {
  const v = req.headers['content-length'];
  return v === undefined ? null : Number(v);
}

/**
 * File relay HTTP endpoints (public port):
 *   App   PUT /files/app/:fileId   fill a download slot      (Bearer app token)
 *   App   GET /files/app/:fileId   fetch an agent upload     (Bearer app token)
 *   Agent GET /files/:cap          download                  (capability URL)
 *   Agent PUT /files/:cap          upload raw body           (capability URL)
 *   Agent POST /files/:cap         upload multipart "file"   (capability URL)
 */
export async function registerFileRoutes(app: FastifyInstance, gw: Gateway): Promise<void> {
  const relay = gw.files;
  const misses = new FailureLimiter(60, 60_000);

  await app.register(async (scope) => {
    // Bodies are streamed to disk by the handlers, never buffered by Fastify.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, _payload, done) => done(null, undefined));
    await scope.register(multipart, {
      limits: { files: 1, fileSize: gw.config.files.maxBytes, fields: 5, parts: 6, fieldSize: 1024 },
    });

    const sendStored = (reply: FastifyReply, f: FileRow, r: { size: number; sha256: string }) =>
      reply.code(201).header('x-content-sha256', r.sha256).header('cache-control', 'no-store').send({ fileId: f.id, size: r.size, sha256: r.sha256 });

    const storeError = (reply: FastifyReply, e: unknown) => {
      if (e instanceof StoreError) return reply.code(e.status).header('connection', 'close').send({ error: e.code, message: e.message });
      throw e;
    };

    const streamFile = (reply: FastifyReply, f: FileRow, stream: NodeJS.ReadableStream) =>
      reply
        .code(200)
        .header('content-type', safeMimeType(f.mimeType))
        .header('content-length', String(f.size ?? ''))
        .header('content-disposition', contentDisposition(f.name))
        .header('x-content-sha256', f.sha256 ?? '')
        .header('cache-control', 'no-store')
        // Never let a browser render relayed content on the gateway origin.
        .header('content-security-policy', "default-src 'none'; sandbox")
        .send(stream);

    // ------------------------------------------------------------ app side
    const appFile = (req: FastifyRequest<{ Params: { fileId: string } }>): FileRow | null => {
      const token = bearerToken(req.headers.authorization);
      const auth = token ? gw.store.authenticateAppToken(token) : null;
      if (!auth || !auth.server.enabled) return null;
      const f = relay.get(req.params.fileId);
      // Files are bound to the server of the token that created them.
      return f && f.serverId === auth.server.id ? f : null;
    };

    scope.put<{ Params: { fileId: string } }>('/files/app/:fileId', async (req, reply) => {
      if (!relay.enabled) return notFound(reply);
      const f = appFile(req);
      if (!f) return reply.code(bearerToken(req.headers.authorization) ? 404 : 401).send({ error: 'not_found' });
      if (f.direction !== 'download') return reply.code(409).send({ error: 'wrong_direction', message: 'this slot is filled by the agent' });
      try {
        return sendStored(reply, f, await relay.store(f, req.raw, declaredLength(req)));
      } catch (e) {
        return storeError(reply, e);
      }
    });

    scope.get<{ Params: { fileId: string } }>('/files/app/:fileId', async (req, reply) => {
      if (!relay.enabled) return notFound(reply);
      const f = appFile(req);
      if (!f) return reply.code(bearerToken(req.headers.authorization) ? 404 : 401).send({ error: 'not_found' });
      if (f.direction !== 'upload') return reply.code(409).send({ error: 'wrong_direction', message: 'this slot is read by the agent' });
      if (f.state === 'waiting' || f.state === 'uploading') return reply.code(409).send({ error: 'not_ready', message: 'the agent has not uploaded the file yet' });
      const stream = relay.open(f, false);
      return stream ? streamFile(reply, f, stream) : notFound(reply);
    });

    // ------------------------------------------------------------ agent side (capability URL)
    const agentFile = (req: FastifyRequest<{ Params: { cap: string } }>, reply: FastifyReply): FileRow | null => {
      if (!relay.enabled || misses.blocked(req.ip)) {
        void notFound(reply);
        return null;
      }
      const f = relay.getByCapability(req.params.cap);
      if (!f || f.expiresAt <= Date.now() || !['waiting', 'uploading', 'ready'].includes(f.state)) {
        misses.fail(req.ip);
        void notFound(reply); // expired, used up and unknown all look the same
        return null;
      }
      const server = gw.serverConfig(f.serverId);
      if (!server?.enabled) {
        void notFound(reply);
        return null;
      }
      if (server.filesRequireApiKey) {
        const token = bearerToken(req.headers.authorization);
        const key = token ? gw.store.authenticateApiKey(token) : null;
        if (!key || !(key.allServers || key.serverIds.includes(server.id))) {
          void reply.code(401).header('www-authenticate', 'Bearer realm="mcp-gateway"').send({ error: 'unauthorized' });
          return null;
        }
      }
      return f;
    };

    scope.get<{ Params: { cap: string } }>('/files/:cap', async (req, reply) => {
      const f = agentFile(req, reply);
      if (!f) return reply;
      if (f.direction !== 'download') return notFound(reply);
      const stream = relay.open(f, true);
      if (!stream) return notFound(reply); // not uploaded yet or download limit reached
      return streamFile(reply, (relay.get(f.id) ?? f), stream);
    });

    scope.put<{ Params: { cap: string } }>('/files/:cap', async (req, reply) => {
      const f = agentFile(req, reply);
      if (!f) return reply;
      if (f.direction !== 'upload') return notFound(reply);
      try {
        return sendStored(reply, f, await relay.store(f, req.raw, declaredLength(req)));
      } catch (e) {
        return storeError(reply, e);
      }
    });

    scope.post<{ Params: { cap: string } }>('/files/:cap', async (req, reply) => {
      const f = agentFile(req, reply);
      if (!f) return reply;
      if (f.direction !== 'upload') return notFound(reply);
      if (!req.isMultipart()) return reply.code(415).send({ error: 'unsupported_media_type', message: 'use multipart/form-data with a "file" field, or PUT the raw body' });
      let part;
      try {
        part = await req.file();
      } catch {
        return reply.code(400).send({ error: 'invalid_multipart' });
      }
      if (!part || part.fieldname !== 'file') return reply.code(400).send({ error: 'invalid_request', message: 'missing "file" field' });
      try {
        return sendStored(reply, f, await relay.store(f, part.file, null));
      } catch (e) {
        return storeError(reply, e);
      }
    });
  });
}
