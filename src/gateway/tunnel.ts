import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { Gateway } from './gateway.js';
import { DeviceConnection } from './deviceConnection.js';
import { TUNNEL_SUBPROTOCOL } from './protocol.js';
import { bearerToken, FailureLimiter, publicBaseUrl } from '../lib/http.js';

export const TUNNEL_PATH = '/tunnel';

function reject(socket: Duplex, status: number, text: string, extra = ''): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
  socket.destroy();
}

/**
 * Attaches the app tunnel endpoint (WebSocket upgrade on /tunnel) to an HTTP server.
 * The app authenticates with `Authorization: Bearer mgw_app_…` before the upgrade is accepted.
 */
export function attachTunnel(server: Server, gw: Gateway, resolveIp: (req: IncomingMessage) => string): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: gw.config.tunnelMaxPayloadBytes,
    perMessageDeflate: false, // avoids compression-based side channels and memory amplification
    handleProtocols: (protocols) => (protocols.has(TUNNEL_SUBPROTOCOL) ? TUNNEL_SUBPROTOCOL : false),
  });
  const failures = new FailureLimiter(20, 60_000);

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== TUNNEL_PATH) return reject(socket, 404, 'Not Found');
    const ip = resolveIp(req);
    if (failures.blocked(ip)) return reject(socket, 429, 'Too Many Requests', 'Retry-After: 60\r\n');

    const token = bearerToken(req.headers.authorization);
    const auth = token ? gw.store.authenticateAppToken(token) : null;
    if (!auth) {
      failures.fail(ip);
      gw.logEvent('warn', 'auth.app_failed', null, `App tunnel authentication failed from ${ip}`, {
        reason: token ? 'invalid token' : 'missing token',
      });
      return reject(socket, 401, 'Unauthorized');
    }
    if (!auth.server.enabled) return reject(socket, 403, 'Forbidden');

    wss.handleUpgrade(req, socket, head, (ws) => {
      gw.store.touchAppToken(auth.token.id, ip);
      const proto = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';
      const baseUrl = publicBaseUrl(gw.config, { headers: req.headers, protocol: proto });
      const conn = new DeviceConnection(ws, auth.server.id, auth.token.id, auth.token.label, ip, baseUrl, gw, 20_000);
      gw.addConnection(conn);
    });
  });
  return wss;
}
