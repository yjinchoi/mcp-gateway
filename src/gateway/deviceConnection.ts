import type { WebSocket, RawData } from 'ws';
import { randomId } from '../lib/crypto.js';
import { AppFrameSchema, type GatewayFrame, type JsonRpcMessage, isJsonRpcMessage, type RpcId } from './protocol.js';

export interface DeviceInfo {
  app?: { name?: string; version?: string; bundleId?: string };
  device?: { model?: string; system?: string };
}

export interface DeviceConnectionHandlers {
  onMessage(conn: DeviceConnection, session: string, message: JsonRpcMessage, relatedRequestId?: RpcId): void;
  onSessionClose(conn: DeviceConnection, session: string): void;
  onHello(conn: DeviceConnection): void;
  onClose(conn: DeviceConnection, code: number, reason: string): void;
  onProtocolError(conn: DeviceConnection, message: string): void;
  onRpc(conn: DeviceConnection, id: string | number, method: string, params: Record<string, unknown>): void;
}

/** One WebSocket tunnel from an app instance. */
export class DeviceConnection {
  readonly id = randomId(9);
  readonly connectedAt = Date.now();
  info: DeviceInfo = {};
  lastSeenAt = Date.now();
  framesIn = 0;
  framesOut = 0;
  closed = false;
  /** list_changed was already sent to agent sessions for this connection. */
  announced = false;
  /** Sessions currently opened on this connection. */
  readonly sessions = new Set<string>();
  private alive = true;
  private heartbeat: NodeJS.Timeout;

  constructor(
    readonly ws: WebSocket,
    readonly serverId: string,
    readonly tokenId: string,
    readonly tokenLabel: string,
    readonly ip: string,
    /** External base URL the app used to reach the gateway (for URLs handed back to it). */
    readonly baseUrl: string,
    private readonly handlers: DeviceConnectionHandlers,
    heartbeatMs: number,
  ) {
    ws.on('message', (data, isBinary) => this.onRaw(data, isBinary));
    ws.on('pong', () => {
      this.alive = true;
      this.lastSeenAt = Date.now();
    });
    ws.on('close', (code, reason) => this.finish(code, reason.toString('utf8')));
    ws.on('error', () => {
      /* 'close' follows */
    });
    // Liveness: iOS URLSessionWebSocketTask answers pings automatically.
    this.heartbeat = setInterval(() => {
      if (!this.alive) {
        ws.terminate();
        return;
      }
      this.alive = false;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }, heartbeatMs);
    this.heartbeat.unref();
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === this.ws.OPEN;
  }

  send(frame: GatewayFrame): boolean {
    if (!this.isOpen) return false;
    this.framesOut++;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    try {
      this.ws.close(code, reason.slice(0, 120));
    } catch {
      this.ws.terminate();
    }
    // Force-close if the peer does not complete the closing handshake.
    setTimeout(() => this.ws.terminate(), 3000).unref();
  }

  private onRaw(data: RawData, isBinary: boolean): void {
    this.lastSeenAt = Date.now();
    this.alive = true;
    this.framesIn++;
    if (isBinary) return this.handlers.onProtocolError(this, 'binary frames are not supported');
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return this.handlers.onProtocolError(this, 'frame is not valid JSON');
    }
    const frame = AppFrameSchema.safeParse(parsed);
    if (!frame.success) return this.handlers.onProtocolError(this, 'unknown or malformed frame');
    const f = frame.data;
    switch (f.type) {
      case 'hello':
        this.info = { app: f.app, device: f.device };
        this.handlers.onHello(this);
        break;
      case 'message':
        if (!isJsonRpcMessage(f.message)) return this.handlers.onProtocolError(this, 'message is not a JSON-RPC 2.0 message');
        if (!this.sessions.has(f.session)) return this.handlers.onProtocolError(this, `unknown session ${f.session}`);
        this.handlers.onMessage(this, f.session, f.message, f.relatedRequestId);
        break;
      case 'close':
        if (this.sessions.has(f.session)) this.handlers.onSessionClose(this, f.session);
        break;
      case 'rpc':
        this.handlers.onRpc(this, f.id, f.method, f.params ?? {});
        break;
    }
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.handlers.onClose(this, code, reason);
  }
}
