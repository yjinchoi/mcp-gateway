import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { randomId } from '../lib/crypto.js';
import type { DeviceConnection } from './deviceConnection.js';
import {
  CACHED_LIST_METHODS,
  GatewayErrors,
  idKey,
  isCachedListMethod,
  isErrorResponse,
  isNotification,
  isRequest,
  isResponse,
  type JsonRpcError,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type RpcId,
} from './protocol.js';
import type { Gateway } from './gateway.js';

interface PendingRequest {
  /** The agent's request, with the agent's own id (used for logs and the response). */
  request: JsonRpcRequest;
  /** Id this request carries on the tunnel. The agent's id unless that id is still busy at the app. */
  wireId: RpcId;
  startedAt: number;
  connection: DeviceConnection | null;
  timer: NodeJS.Timeout;
  progressToken?: string | number;
}

interface PendingAppRequest {
  request: JsonRpcRequest;
  startedAt: number;
}

export class OfflineError extends Error {}

type Caps = Record<string, unknown>;

/** Advertise list_changed so agents re-fetch lists after the app reconnects or updates. */
export function withListChanged(capabilities: unknown): Caps {
  const caps: Caps = { ...((capabilities as Caps) ?? {}) };
  caps.tools = { ...((caps.tools as Caps) ?? {}), listChanged: true };
  for (const k of ['prompts', 'resources'])
    if (caps[k] && typeof caps[k] === 'object') caps[k] = { ...(caps[k] as Caps), listChanged: true };
  return caps;
}

/**
 * One MCP session between an AI agent (over Streamable HTTP) and an app (over the tunnel).
 *
 * The gateway is a transparent JSON-RPC relay. Its only protocol-level intervention is
 * *session resume*: if the app's tunnel drops and comes back, the gateway replays the
 * agent's original `initialize` (+ `notifications/initialized`) on the new tunnel so the
 * agent's session survives app restarts, backgrounding and network changes.
 *
 * While no app is connected the gateway answers `initialize`, `ping` and the list methods
 * itself from what the app last returned (so clients such as Claude Desktop do not mark the
 * server as failed), fails everything else at once with `-32010`, and sends `list_changed`
 * when the app comes back.
 */
export class AgentSession {
  /** Id used inside the tunnel. Deliberately different from the agent-visible Mcp-Session-Id. */
  readonly tunnelId = randomId(12);
  mcpSessionId: string | null = null;
  readonly createdAt = Date.now();
  lastActivityAt = Date.now();
  closed = false;
  requestCount = 0;
  protocolVersion: string | null = null;
  clientInfo: { name?: string; version?: string } | null = null;

  private connection: DeviceConnection | null = null;
  private openedOn: DeviceConnection | null = null;
  private connecting: Promise<DeviceConnection> | null = null;
  private initRequest: JsonRpcRequest | null = null;
  private initCompleted = false;
  private initializedNotified = false;
  /** Agent requests waiting for the app, by tunnel (wire) id key. */
  private readonly pending = new Map<string, PendingRequest>();
  /** Agent id key → wire id key of the pending request that currently owns that agent id. */
  private readonly byAgentId = new Map<string, string>();
  /**
   * Wire id keys the gateway stopped waiting for (timed out, cancelled, superseded) while the app
   * may still be working on them. Their late responses are dropped and the ids are not reused.
   */
  private readonly abandoned = new Set<string>();
  private readonly appPending = new Map<string, PendingAppRequest>();
  private readonly progress = new Map<string, RpcId>();
  private readonly internal = new Map<string, (m: JsonRpcMessage) => void>();

  constructor(
    private readonly gw: Gateway,
    readonly serverId: string,
    readonly apiKey: { id: string; label: string },
    readonly ip: string,
    readonly transport: StreamableHTTPServerTransport,
    /** Label the app sees for this agent (`open` frame); the API key label unless set. */
    readonly agentLabel: string = apiKey.label,
  ) {
    transport.onmessage = (m) => void this.fromAgent(m as JsonRpcMessage);
    transport.onerror = () => {
      /* protocol errors are answered by the SDK; nothing to do */
    };
    transport.onclose = () => this.dispose('agent closed the session');
  }

  get connectionId(): string | null {
    return this.connection?.id ?? null;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  // ------------------------------------------------------------------ agent → app
  private async fromAgent(msg: JsonRpcMessage): Promise<void> {
    if (this.closed) return;
    this.lastActivityAt = Date.now();

    if (isRequest(msg)) {
      this.requestCount++;
      const cfg = this.gw.serverConfig(this.serverId);
      const timeoutMs = cfg?.requestTimeoutMs ?? this.gw.config.defaultRequestTimeoutMs;
      const agentKey = idKey(msg.id);
      // A client that resumes a session with its stored Mcp-Session-Id may count ids from 0 again
      // while an older request with the same id is still pending. The newest request wins: the old
      // one is abandoned (its HTTP stream is already re-bound to the new request by the transport).
      const prev = this.byAgentId.get(agentKey);
      if (prev) this.supersede(prev);
      const wireId: RpcId = this.pending.has(agentKey) || this.abandoned.has(agentKey) ? `gw-${randomId(8)}` : msg.id;
      const key = idKey(wireId);
      const p: PendingRequest = {
        request: msg,
        wireId,
        startedAt: Date.now(),
        connection: null,
        timer: setTimeout(() => this.onTimeout(key), timeoutMs),
      };
      const pt = (msg.params?._meta as Record<string, unknown> | undefined)?.progressToken;
      if (typeof pt === 'string' || typeof pt === 'number') {
        p.progressToken = pt;
        this.progress.set(String(pt), msg.id);
      }
      this.pending.set(key, p);
      this.byAgentId.set(agentKey, key);
      if (msg.method === 'initialize') {
        this.initRequest = msg;
        const params = msg.params ?? {};
        this.protocolVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
        this.clientInfo = (params.clientInfo as { name?: string; version?: string }) ?? null;
      }
      if (!this.appAvailable() && this.answerOffline(key, msg)) return;
      let conn: DeviceConnection;
      try {
        conn = await this.ensureConnection(msg.method === 'initialize');
      } catch (e) {
        if (e instanceof OfflineError) this.failPending(key, this.gw.offlineError(this.serverId), 'offline');
        else this.failPending(key, GatewayErrors.RESUME_FAILED, 'error');
        if (msg.method === 'initialize') this.closeSoon();
        return;
      }
      if (this.pending.get(key) !== p) return; // timed out / cancelled / superseded while waiting for the app
      p.connection = conn;
      conn.send({ type: 'message', session: this.tunnelId, message: wireId === msg.id ? msg : { ...msg, id: wireId } });
      return;
    }

    if (isNotification(msg)) {
      if (msg.method === 'notifications/initialized') this.initializedNotified = true;
      let out: JsonRpcMessage = msg;
      if (msg.method === 'notifications/cancelled') {
        const rid = msg.params?.requestId;
        const wireKey = typeof rid === 'string' || typeof rid === 'number' ? this.byAgentId.get(idKey(rid)) : undefined;
        const p = wireKey ? this.pending.get(wireKey) : undefined;
        if (!wireKey || !p) return; // unknown or finished request: nothing to cancel at the app
        if (p.wireId !== rid) out = { ...msg, params: { ...msg.params, requestId: p.wireId } };
        if (p.connection) this.abandoned.add(wireKey);
        this.finishPending(wireKey, null, 'cancelled');
      }
      this.gw.logNotification(this, 'agent>app', msg);
      const conn = this.connection?.isOpen ? this.connection : null;
      if (conn && this.openedOn === conn) conn.send({ type: 'message', session: this.tunnelId, message: out });
      return;
    }

    if (isResponse(msg)) {
      // Response to a request the app sent to the agent (sampling, elicitation, roots/list, ping).
      const key = idKey(msg.id);
      const p = this.appPending.get(key);
      if (!p) return;
      this.appPending.delete(key);
      this.gw.logRequest(this, 'app>agent', p.request, msg, p.startedAt, isErrorResponse(msg) ? 'error' : 'ok');
      const conn = this.connection?.isOpen ? this.connection : null;
      conn?.send({ type: 'message', session: this.tunnelId, message: msg });
    }
  }

  /** An app tunnel is open right now (no waiting). */
  private appAvailable(): boolean {
    return !!(this.connection?.isOpen || this.gw.pickConnection(this.serverId));
  }

  /**
   * Answers what can be answered without the app: initialize (from the last handshake), ping and
   * first pages of tools/prompts/resources lists (from the cache). Returns false otherwise.
   */
  private answerOffline(key: string, msg: JsonRpcRequest): boolean {
    const row = this.gw.store.getServer(this.serverId);
    let result: Record<string, unknown>;
    if (msg.method === 'initialize') {
      const requested = msg.params?.protocolVersion;
      result = {
        protocolVersion: typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
        capabilities: withListChanged(row?.capabilities),
        serverInfo: row?.serverInfo ?? { name: row?.name || row?.slug || 'mcp-gateway', version: '0.0.0' },
        ...(row?.instructions ? { instructions: row.instructions } : {}),
      };
      this.initCompleted = true; // the real handshake is replayed when the app connects
    } else if (msg.method === 'ping') {
      result = {};
    } else if (isCachedListMethod(msg.method) && !msg.params?.cursor) {
      const { list, key: field } = CACHED_LIST_METHODS[msg.method];
      result = { [field]: row?.[list] ?? [] };
    } else return false;
    this.finishPending(key, { jsonrpc: '2.0', id: msg.id, result }, 'ok');
    return true;
  }

  /** Server-initiated notification on the agent's standalone (GET) stream. */
  notifyAgent(method: string): void {
    if (this.closed || !this.initCompleted || !this.mcpSessionId) return;
    const n = { jsonrpc: '2.0' as const, method };
    this.gw.logNotification(this, 'app>agent', n);
    void this.toAgent(n);
  }

  /**
   * Returns an open tunnel with this session opened on it, (re)opening and replaying
   * the initialize handshake when the session moved to a new connection.
   */
  private ensureConnection(isInitialize: boolean): Promise<DeviceConnection> {
    if (this.connection?.isOpen && this.openedOn === this.connection) return Promise.resolve(this.connection);
    this.connecting ??= (async () => {
      const conn = await this.gw.waitForConnection(this.serverId, this.gw.connectionWaitMs(this.serverId));
      if (!conn) throw new OfflineError('app offline');
      if (this.closed) throw new Error('session closed');
      this.attach(conn);
      const resuming = !isInitialize && this.initCompleted && this.initRequest;
      if (resuming) {
        try {
          await this.replayInitialize(conn);
        } catch (e) {
          this.detach(conn, 'resume failed');
          this.gw.logEvent('warn', 'session.resume_failed', this.serverId, `Session resume failed: ${(e as Error).message}`, {
            session: this.mcpSessionId,
          });
          throw e;
        }
      }
      return conn;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private attach(conn: DeviceConnection): void {
    this.connection = conn;
    this.openedOn = conn;
    conn.sessions.add(this.tunnelId);
    this.gw.bindSession(this, conn);
    conn.send({ type: 'open', session: this.tunnelId, agent: { label: this.agentLabel } });
  }

  private detach(conn: DeviceConnection, reason: string): void {
    if (conn.isOpen && conn.sessions.has(this.tunnelId)) conn.send({ type: 'close', session: this.tunnelId, reason });
    conn.sessions.delete(this.tunnelId);
    this.gw.unbindSession(this);
    if (this.connection === conn) this.connection = null;
    if (this.openedOn === conn) this.openedOn = null;
  }

  private async replayInitialize(conn: DeviceConnection): Promise<void> {
    const id = `gw-resume-${randomId(6)}`;
    const req: JsonRpcRequest = { ...this.initRequest!, id };
    const started = Date.now();
    const res = await new Promise<JsonRpcMessage>((resolve, reject) => {
      const t = setTimeout(() => {
        this.internal.delete(idKey(id));
        reject(new Error('resume timed out'));
      }, Math.min(this.gw.config.defaultRequestTimeoutMs, 15_000));
      this.internal.set(idKey(id), (m) => {
        clearTimeout(t);
        resolve(m);
      });
      conn.send({ type: 'message', session: this.tunnelId, message: req });
    });
    if (isErrorResponse(res)) throw new Error('app rejected re-initialize');
    if (this.initializedNotified)
      conn.send({ type: 'message', session: this.tunnelId, message: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    this.gw.logEvent('info', 'session.resumed', this.serverId, `Session resumed on connection ${conn.id}`, {
      session: this.mcpSessionId,
      ms: Date.now() - started,
    });
  }

  // ------------------------------------------------------------------ app → agent
  fromApp(conn: DeviceConnection, msg: JsonRpcMessage, relatedRequestId?: RpcId): void {
    if (this.closed || conn !== this.connection) return;
    this.lastActivityAt = Date.now();

    if (isResponse(msg)) {
      if (msg.id === null) return;
      const key = idKey(msg.id);
      const internal = this.internal.get(key);
      if (internal) {
        this.internal.delete(key);
        internal(msg);
        return;
      }
      if (this.abandoned.delete(key)) return; // late response for a request the gateway gave up on
      const p = this.pending.get(key);
      if (!p) return;
      const method = p.request.method;
      if (method === 'initialize' && !isErrorResponse(msg)) {
        this.initCompleted = true;
        const r = (msg as { result: Record<string, unknown> }).result;
        this.gw.store.saveServerHandshake(this.serverId, r.serverInfo, r.capabilities, r.instructions);
        r.capabilities = withListChanged(r.capabilities);
      } else if (isCachedListMethod(method) && !isErrorResponse(msg) && !p.request.params?.cursor) {
        const { list, key: field } = CACHED_LIST_METHODS[method];
        const items = (msg as { result: Record<string, unknown> }).result[field];
        // Only single-page lists are cached; a paginated list cannot be served whole offline.
        if (Array.isArray(items) && !(msg as { result: Record<string, unknown> }).result.nextCursor)
          this.gw.saveList(this.serverId, list, items);
      }
      this.finishPending(key, msg, isErrorResponse(msg) ? 'error' : 'ok');
      if (p.request.method === 'initialize' && isErrorResponse(msg)) this.closeSoon();
      return;
    }

    // relatedRequestId is a wire id: map it back to the agent's id. Messages about a request the
    // gateway gave up on must not reach the agent's stream for that id (it may belong to a newer request).
    let related: RpcId | undefined;
    if (relatedRequestId !== undefined) {
      const k = idKey(relatedRequestId);
      if (this.abandoned.has(k)) {
        if (isNotification(msg)) return;
      } else related = this.pending.get(k)?.request.id ?? relatedRequestId;
    }

    if (isRequest(msg)) {
      this.appPending.set(idKey(msg.id), { request: msg, startedAt: Date.now() });
      void this.toAgent(msg, related);
      return;
    }

    if (isNotification(msg)) {
      let rel = related;
      if (rel === undefined && msg.method === 'notifications/progress') {
        const pt = msg.params?.progressToken;
        if (pt !== undefined) rel = this.progress.get(String(pt));
      }
      this.gw.logNotification(this, 'app>agent', msg);
      void this.toAgent(msg, rel);
    }
  }

  private async toAgent(msg: JsonRpcMessage, relatedRequestId?: RpcId): Promise<void> {
    try {
      await this.transport.send(msg as JSONRPCMessage, relatedRequestId === undefined ? undefined : { relatedRequestId });
    } catch {
      // The agent's stream for that request is gone; nothing else we can do.
    }
  }

  // ------------------------------------------------------------------ lifecycle
  private finishPending(key: string, response: JsonRpcMessage | null, status: 'ok' | 'error' | 'timeout' | 'offline' | 'cancelled' | 'disconnected'): void {
    const p = this.pending.get(key);
    if (!p) return;
    this.pending.delete(key);
    clearTimeout(p.timer);
    const agentKey = idKey(p.request.id);
    if (this.byAgentId.get(agentKey) === key) this.byAgentId.delete(agentKey);
    if (p.progressToken !== undefined && this.progress.get(String(p.progressToken)) === p.request.id) this.progress.delete(String(p.progressToken));
    if (response && 'id' in response && response.id !== p.request.id) response = { ...response, id: p.request.id } as JsonRpcMessage;
    this.gw.logRequest(this, 'agent>app', p.request, response, p.startedAt, status, p.connection?.id ?? this.connection?.id ?? null);
    if (response && status !== 'cancelled') void this.toAgent(response);
  }

  /**
   * A new agent request reused the id of this still-pending one. Stop waiting for the old one,
   * tell the app to stop working on it, and drop whatever it still sends for it.
   */
  private supersede(key: string): void {
    const p = this.pending.get(key);
    if (!p) return;
    if (p.connection) {
      this.abandoned.add(key);
      p.connection.send({
        type: 'message',
        session: this.tunnelId,
        message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: p.wireId, reason: 'superseded by a new request with the same id' } },
      });
    }
    this.finishPending(key, null, 'cancelled');
  }

  private failPending(key: string, err: { code: number; message: string; data?: unknown }, status: 'timeout' | 'offline' | 'disconnected' | 'error'): void {
    const p = this.pending.get(key);
    if (!p) return;
    const response: JsonRpcError = { jsonrpc: '2.0', id: p.request.id, error: { code: err.code, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) } };
    this.finishPending(key, response, status);
  }

  private onTimeout(key: string): void {
    const p = this.pending.get(key);
    if (!p) return;
    this.failPending(key, GatewayErrors.TIMEOUT, 'timeout');
    // Tell the app to stop working on it.
    if (p.connection) this.abandoned.add(key);
    p.connection?.send({
      type: 'message',
      session: this.tunnelId,
      message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: p.wireId, reason: 'gateway timeout' } },
    });
  }

  /** Called when the tunnel this session lives on goes away. The session itself survives. */
  onConnectionLost(conn: DeviceConnection): void {
    if (this.connection !== conn) return;
    this.connection = null;
    for (const [key, p] of [...this.pending]) {
      if (p.connection === conn) this.failPending(key, GatewayErrors.APP_DISCONNECTED, 'disconnected');
    }
    this.appPending.clear();
    this.abandoned.clear(); // the app forgot them with the connection
    for (const [key, resolve] of this.internal) {
      this.internal.delete(key);
      resolve({ jsonrpc: '2.0', id: null, error: { code: GatewayErrors.APP_DISCONNECTED.code, message: 'disconnected' } });
    }
  }

  /** The app closed the session on its side; end the agent session too. */
  onAppClosed(conn: DeviceConnection): void {
    conn.sessions.delete(this.tunnelId); // don't echo a close frame back
    void this.transport.close();
    this.dispose('app closed the session');
  }

  private closeSoon(): void {
    setTimeout(() => void this.transport.close(), 1000).unref();
  }

  dispose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const key of [...this.pending.keys()]) this.failPending(key, GatewayErrors.SESSION_CLOSED, 'disconnected');
    if (this.connection) this.detach(this.connection, reason);
    this.connection = null;
    this.gw.removeSession(this, reason);
  }

  snapshot() {
    return {
      id: this.mcpSessionId,
      serverId: this.serverId,
      apiKeyId: this.apiKey.id,
      apiKeyLabel: this.apiKey.label,
      agentLabel: this.agentLabel,
      clientInfo: this.clientInfo,
      protocolVersion: this.protocolVersion,
      connectionId: this.connection?.id ?? null,
      ip: this.ip,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      requestCount: this.requestCount,
      pending: this.pending.size,
    };
  }
}
