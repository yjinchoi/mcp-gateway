import type { Config } from '../config.js';
import type { Store, ServerRow } from '../store.js';
import type { LiveBus, LogWriter, Direction, TrafficStatus } from '../logging.js';
import { createRedactor, serializeForLog } from '../lib/redact.js';
import type { AgentSession } from './agentSession.js';
import type { DeviceConnection, DeviceConnectionHandlers } from './deviceConnection.js';
import type { JsonRpcMessage, JsonRpcNotification, JsonRpcRequest, RpcId } from './protocol.js';
import { APP_OFFLINE_HINT, GatewayErrors, isErrorResponse } from './protocol.js';
import type { CachedList } from '../store.js';
import { createHash } from 'node:crypto';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { randomId } from '../lib/crypto.js';

interface Presence {
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  lastDisconnectReason: string | null;
}

export interface OfflineErrorBody {
  code: number;
  message: string;
  data: {
    lastConnectedAt: string | null;
    lastDisconnectedAt: string | null;
    lastDisconnectReason: string | null;
    hint: string;
    hintKo: string;
  };
}

const iso = (t: number | null) => (t == null ? null : new Date(t).toISOString());
/** JSON with object keys sorted, so key order never counts as a change. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
const itemKey = (x: unknown) => String((x as { name?: unknown; uri?: unknown; uriTemplate?: unknown })?.name ?? (x as { uri?: unknown })?.uri ?? (x as { uriTemplate?: unknown })?.uriTemplate ?? '');
/**
 * Hash of a tools/prompts/resources list over the *whole* items (inputSchema, description,
 * annotations…), not just names: clients that diff names only would miss a schema change.
 * Item order and key order are ignored.
 */
export function listHash(items: unknown): string {
  const list = Array.isArray(items) ? [...items].sort((a, b) => itemKey(a).localeCompare(itemKey(b))) : items;
  return createHash('sha256').update(JSON.stringify(canonical(list ?? null))).digest('hex');
}

/** Agent label of the gateway's own short session that reads the tool list after the app connects. */
export const TOOL_CHECK_AGENT_LABEL = 'MCP Gateway (tool check)';
import { FileRelay, RpcError } from '../files/fileRelay.js';

/** Central registry of app tunnels and agent sessions, plus logging helpers. */
export class Gateway implements DeviceConnectionHandlers {
  private readonly connections = new Map<string, DeviceConnection>();
  private readonly sessionsByMcpId = new Map<string, AgentSession>();
  private readonly sessionsByTunnelId = new Map<string, AgentSession>();
  private readonly waiters = new Map<string, Set<(c: DeviceConnection) => void>>();
  private readonly serverCache = new Map<string, ServerRow | null>();
  private readonly redact: (v: unknown) => unknown;
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private reaper: NodeJS.Timeout;
  private readonly presence = new Map<string, Presence>();
  private readonly startedAt = Date.now();
  /** Tunnel sessions of in-flight tool checks → handler for the app's messages. */
  private readonly probes = new Map<string, (m: JsonRpcMessage) => void>();
  readonly files: FileRelay;

  constructor(
    readonly config: Config,
    readonly store: Store,
    readonly log: LogWriter,
    readonly bus: LiveBus,
  ) {
    this.redact = createRedactor(config.redactKeys);
    this.files = new FileRelay(store.db, config, (type, serverId, message, data) => this.logEvent('info', type, serverId, message, data));
    this.reaper = setInterval(() => this.reapIdleSessions(), 60_000);
    this.reaper.unref();
  }

  // ------------------------------------------------------------------ servers
  serverConfig(id: string): ServerRow | null {
    if (!this.serverCache.has(id)) this.serverCache.set(id, this.store.getServer(id));
    return this.serverCache.get(id) ?? null;
  }

  /** Must be called after a server is changed or deleted. Enforces disable/delete immediately. */
  invalidateServer(id: string): void {
    this.serverCache.delete(id);
    const s = this.serverConfig(id);
    if (!s || !s.enabled) {
      const reason = s ? 'server disabled' : 'server deleted';
      for (const sess of this.listSessions().filter((x) => x.serverId === id)) void sess.transport.close();
      for (const c of this.listConnections().filter((x) => x.serverId === id)) c.close(4403, reason);
    }
    this.publishStatus();
  }

  // ------------------------------------------------------------------ connections
  addConnection(conn: DeviceConnection): void {
    this.connections.set(conn.id, conn);
    const server = this.serverConfig(conn.serverId);
    conn.send({
      type: 'welcome',
      protocol: 1,
      connectionId: conn.id,
      server: { id: conn.serverId, slug: server?.slug ?? '', name: server?.name ?? '' },
      heartbeatSec: 20,
      features: this.files.enabled ? ['files'] : [],
      ...(this.files.enabled ? { files: this.files.welcomeInfo() } : {}),
    });
    this.logEvent('info', 'app.connected', conn.serverId, `App connected (${conn.tokenLabel}) from ${conn.ip}`, {
      connectionId: conn.id,
      tokenId: conn.tokenId,
    });
    this.setPresence(conn.serverId, { lastConnectedAt: conn.connectedAt });
    this.store.markServerConnected(conn.serverId, conn.connectedAt);
    // `hello` is optional: announce the app anyway if it does not identify itself soon.
    setTimeout(() => void this.announceApp(conn), 2000).unref();
    const ws = this.waiters.get(conn.serverId);
    if (ws) {
      this.waiters.delete(conn.serverId);
      for (const w of ws) w(conn);
    }
    this.publishStatus();
  }

  listConnections(): DeviceConnection[] {
    return [...this.connections.values()];
  }

  getConnection(id: string): DeviceConnection | undefined {
    return this.connections.get(id);
  }

  /** The most recently connected open tunnel for a server. */
  pickConnection(serverId: string): DeviceConnection | null {
    let best: DeviceConnection | null = null;
    for (const c of this.connections.values())
      if (c.serverId === serverId && c.isOpen && (!best || c.connectedAt > best.connectedAt)) best = c;
    return best;
  }

  waitForConnection(serverId: string, ms: number): Promise<DeviceConnection | null> {
    const now = this.pickConnection(serverId);
    if (now || ms <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      const set = this.waiters.get(serverId) ?? new Set();
      this.waiters.set(serverId, set);
      const done = (c: DeviceConnection | null) => {
        clearTimeout(t);
        set.delete(done);
        resolve(c);
      };
      const t = setTimeout(() => done(null), ms);
      set.add(done);
    });
  }

  // ------------------------------------------------------------------ presence
  private getPresence(serverId: string): Presence {
    let p = this.presence.get(serverId);
    if (!p) {
      const row = this.store.getServer(serverId);
      p = {
        lastConnectedAt: row?.lastConnectedAt ?? null,
        lastDisconnectedAt: row?.lastDisconnectedAt ?? null,
        lastDisconnectReason: row?.lastDisconnectReason ?? null,
      };
      this.presence.set(serverId, p);
    }
    return p;
  }

  private setPresence(serverId: string, patch: Partial<Presence>): void {
    Object.assign(this.getPresence(serverId), patch);
  }

  /**
   * How long a request should wait for the app. Zero unless the app is *reconnecting*: it
   * dropped (or the gateway restarted) within `reconnectGraceMs`. Then at most `waitForDeviceMs`.
   */
  connectionWaitMs(serverId: string): number {
    const p = this.getPresence(serverId);
    const since = Math.max(p.lastDisconnectedAt ?? 0, this.startedAt);
    if (Date.now() - since > this.config.reconnectGraceMs) return 0;
    const cfg = this.serverConfig(serverId);
    return Math.min(cfg?.waitForDeviceMs ?? this.config.defaultWaitForDeviceMs, 10_000);
  }

  /** `-32010` with when the app was last seen and how to bring it back. */
  offlineError(serverId: string): OfflineErrorBody {
    const p = this.getPresence(serverId);
    // Connected but never saw a disconnect: the gateway went down while the app was connected.
    const reason =
      p.lastConnectedAt && (!p.lastDisconnectedAt || p.lastDisconnectedAt < p.lastConnectedAt) ? 'gateway restarted' : p.lastDisconnectReason;
    const last = p.lastConnectedAt ? `last connected ${iso(p.lastConnectedAt)}` : 'the app has never connected';
    return {
      code: GatewayErrors.APP_OFFLINE.code,
      message: `${GatewayErrors.APP_OFFLINE.message} (${last}). ${APP_OFFLINE_HINT.en}`,
      data: {
        lastConnectedAt: iso(p.lastConnectedAt),
        lastDisconnectedAt: iso(p.lastDisconnectedAt),
        lastDisconnectReason: reason ?? null,
        hint: APP_OFFLINE_HINT.en,
        hintKo: APP_OFFLINE_HINT.ko,
      },
    };
  }

  // ------------------------------------------------------------------ cached lists / list_changed
  /**
   * Stores a list the app returned. Returns true (and, unless `notify` is false, tells every open
   * session of the server to re-fetch) when it differs from the cached list — including a schema
   * change under an unchanged tool name.
   */
  saveList(serverId: string, list: CachedList, items: unknown[], notify = true): boolean {
    const row = this.store.getServer(serverId);
    if (!row) return false;
    const before = row[list];
    this.store.saveServerList(serverId, list, items);
    if (before == null || listHash(before) === listHash(items)) return false;
    this.logEvent('info', 'app.list_changed', serverId, `The app's ${list} list changed`, {
      list,
      before: listHash(before).slice(0, 12),
      after: listHash(items).slice(0, 12),
    });
    if (notify) this.notifyListChanged(serverId, [list === 'resourceTemplates' ? 'resources' : list]);
    return true;
  }

  /** Sends `notifications/<kind>/list_changed` to every initialized agent session of a server. */
  notifyListChanged(serverId: string, kinds: ('tools' | 'prompts' | 'resources')[]): void {
    for (const s of this.listSessions())
      if (s.serverId === serverId) for (const k of new Set(kinds)) s.notifyAgent(`notifications/${k}/list_changed`);
  }

  /**
   * Once per connection: read the app's current tool list (so the cache — and its hash — is fresh
   * before anyone asks), then tell the server's agent sessions that the app came back.
   */
  private async announceApp(conn: DeviceConnection): Promise<void> {
    if (conn.announced || !conn.isOpen) return;
    conn.announced = true;
    let changed = false;
    try {
      changed = await this.checkTools(conn);
    } catch (e) {
      this.logEvent('warn', 'app.tools_check_failed', conn.serverId, `Could not read the app's tool list: ${(e as Error).message}`, {
        connectionId: conn.id,
      });
    }
    if (!conn.isOpen) return;
    const caps = (this.store.getServer(conn.serverId)?.capabilities ?? {}) as Record<string, unknown>;
    const kinds: ('tools' | 'prompts' | 'resources')[] = ['tools'];
    if (caps.prompts) kinds.push('prompts');
    if (caps.resources) kinds.push('resources');
    this.notifyListChanged(conn.serverId, kinds);
    this.logEvent('info', 'app.announced', conn.serverId, `Sent list_changed to agent sessions (tools ${changed ? 'changed' : 'unchanged'})`, {
      connectionId: conn.id,
      toolsChanged: changed,
    });
  }

  /**
   * Opens a short gateway-owned tunnel session (open → initialize → initialized → tools/list →
   * close) and stores the handshake and tool list. Returns whether the tool list changed.
   */
  private async checkTools(conn: DeviceConnection): Promise<boolean> {
    const session = `gw-check-${randomId(8)}`;
    const waiting = new Map<RpcId, (m: JsonRpcMessage) => void>();
    this.probes.set(session, (m) => {
      if ('id' in m && m.id !== null && ('result' in m || 'error' in m)) waiting.get(m.id)?.(m);
      else if ('id' in m && 'method' in m) {
        // The app asked the agent something (sampling, roots…): there is no agent here.
        conn.send({ type: 'message', session, message: { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not available during the gateway tool check' } } });
      }
    });
    const call = (id: string, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const t = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`${method} timed out`));
        }, 10_000);
        t.unref();
        waiting.set(id, (m) => {
          clearTimeout(t);
          waiting.delete(id);
          if (isErrorResponse(m)) reject(new Error(`${method}: ${m.error.message}`));
          else resolve((m as { result: Record<string, unknown> }).result);
        });
        if (!conn.send({ type: 'message', session, message: { jsonrpc: '2.0', id, method, params } })) reject(new Error('connection closed'));
      });
    conn.sessions.add(session);
    conn.send({ type: 'open', session, agent: { label: TOOL_CHECK_AGENT_LABEL } });
    try {
      const init = await call(`${session}-init`, 'initialize', {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'mcp-gateway', version: '1' },
      });
      this.store.saveServerHandshake(conn.serverId, init.serverInfo, init.capabilities, init.instructions);
      conn.send({ type: 'message', session, message: { jsonrpc: '2.0', method: 'notifications/initialized' } });
      if (!(init.capabilities as Record<string, unknown> | undefined)?.tools) return false;
      const res = await call(`${session}-tools`, 'tools/list', {});
      if (!Array.isArray(res.tools) || res.nextCursor) return false;
      return this.saveList(conn.serverId, 'tools', res.tools, false);
    } finally {
      this.probes.delete(session);
      if (conn.sessions.delete(session)) conn.send({ type: 'close', session, reason: 'tool check done' });
    }
  }

  disconnectToken(tokenId: string, reason: string): void {
    for (const c of this.connections.values()) if (c.tokenId === tokenId) c.close(4401, reason);
  }

  // DeviceConnectionHandlers
  onMessage(conn: DeviceConnection, session: string, message: JsonRpcMessage, rel?: RpcId): void {
    const probe = this.probes.get(session);
    if (probe) return probe(message);
    this.sessionsByTunnelId.get(session)?.fromApp(conn, message, rel);
  }

  onSessionClose(conn: DeviceConnection, session: string): void {
    this.sessionsByTunnelId.get(session)?.onAppClosed(conn);
  }

  onHello(conn: DeviceConnection): void {
    this.logEvent('info', 'app.hello', conn.serverId, `App identified: ${describeDevice(conn)}`, {
      connectionId: conn.id,
      ...conn.info,
    });
    void this.announceApp(conn);
    this.publishStatus();
  }

  onClose(conn: DeviceConnection, code: number, reason: string): void {
    this.connections.delete(conn.id);
    for (const tid of conn.sessions) this.sessionsByTunnelId.get(tid)?.onConnectionLost(conn);
    conn.sessions.clear();
    const at = Date.now();
    const why = `code ${code}${reason ? `: ${reason}` : ''}`;
    this.setPresence(conn.serverId, { lastDisconnectedAt: at, lastDisconnectReason: why });
    try {
      this.store.markServerDisconnected(conn.serverId, at, why);
    } catch {
      /* database already closed during shutdown */
    }
    this.logEvent('info', 'app.disconnected', conn.serverId, `App disconnected (code ${code}${reason ? `: ${reason}` : ''})`, {
      connectionId: conn.id,
      durationMs: Date.now() - conn.connectedAt,
    });
    this.publishStatus();
  }

  onProtocolError(conn: DeviceConnection, message: string): void {
    conn.send({ type: 'error', code: 'protocol_error', message });
    this.logEvent('warn', 'app.protocol_error', conn.serverId, `Tunnel protocol error: ${message}`, { connectionId: conn.id });
  }

  onRpc(conn: DeviceConnection, id: string | number, method: string, params: Record<string, unknown>): void {
    try {
      const result = this.files.handleRpc(conn.serverId, conn.id, conn.baseUrl, method, params);
      conn.send({ type: 'rpc_result', id, result });
    } catch (e) {
      const err = e instanceof RpcError ? { code: e.code, message: e.message } : { code: 'invalid', message: 'internal error' };
      conn.send({ type: 'rpc_error', id, error: err });
    }
  }

  // ------------------------------------------------------------------ sessions
  registerSession(s: AgentSession, mcpSessionId: string): void {
    s.mcpSessionId = mcpSessionId;
    this.sessionsByMcpId.set(mcpSessionId, s);
    this.sessionsByTunnelId.set(s.tunnelId, s);
    this.logEvent('info', 'session.opened', s.serverId, `Agent session opened (${s.agentLabel === s.apiKey.label ? s.apiKey.label : `${s.agentLabel}, key ${s.apiKey.label}`})`, {
      session: mcpSessionId,
      apiKeyId: s.apiKey.id,
      ip: s.ip,
    });
    this.publishStatus();
  }

  getSession(mcpSessionId: string): AgentSession | undefined {
    return this.sessionsByMcpId.get(mcpSessionId);
  }

  listSessions(): AgentSession[] {
    return [...this.sessionsByMcpId.values()];
  }

  bindSession(_s: AgentSession, _conn: DeviceConnection): void {
    this.publishStatus();
  }

  unbindSession(_s: AgentSession): void {
    this.publishStatus();
  }

  removeSession(s: AgentSession, reason: string): void {
    if (s.mcpSessionId) this.sessionsByMcpId.delete(s.mcpSessionId);
    this.sessionsByTunnelId.delete(s.tunnelId);
    if (s.mcpSessionId)
      this.logEvent('info', 'session.closed', s.serverId, `Agent session closed: ${reason}`, {
        session: s.mcpSessionId,
        requests: s.requestCount,
      });
    this.publishStatus();
  }

  closeSessionsForApiKey(apiKeyId: string): void {
    for (const s of this.listSessions()) if (s.apiKey.id === apiKeyId) void s.transport.close();
  }

  private reapIdleSessions(): void {
    const cutoff = Date.now() - this.config.sessionIdleTimeoutMs;
    for (const s of this.listSessions()) if (s.lastActivityAt < cutoff && s.pendingCount === 0) void s.transport.close();
    for (const [k, b] of this.buckets) if (Date.now() - b.at > 120_000) this.buckets.delete(k);
  }

  // ------------------------------------------------------------------ rate limiting
  /** Token bucket per API key. Returns true if the request may proceed. */
  allowRequest(keyId: string, perMin: number | null): boolean {
    const limit = perMin ?? this.config.defaultRateLimitPerMin;
    if (!limit) return true;
    const now = Date.now();
    const b = this.buckets.get(keyId) ?? { tokens: limit, at: now };
    b.tokens = Math.min(limit, b.tokens + ((now - b.at) / 60_000) * limit);
    b.at = now;
    this.buckets.set(keyId, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // ------------------------------------------------------------------ logging
  private body(serverId: string, value: unknown): { text: string | null; bytes: number | null } {
    const cfg = this.serverConfig(serverId);
    const raw = JSON.stringify(value) ?? '';
    const bytes = Buffer.byteLength(raw);
    if (cfg && !cfg.logPayloads) return { text: null, bytes };
    const s = serializeForLog(this.redact(value), cfg?.maxLoggedPayloadBytes ?? 65536);
    return { text: s.text, bytes };
  }

  logRequest(
    s: AgentSession,
    direction: Direction,
    req: JsonRpcRequest,
    res: JsonRpcMessage | null,
    startedAt: number,
    status: TrafficStatus,
    connectionId: string | null = s.connectionId,
  ): void {
    const rq = this.body(s.serverId, req);
    const rs = res ? this.body(s.serverId, res) : { text: null, bytes: null };
    const err = res && isErrorResponse(res) ? res.error : null;
    const toolName = req.method === 'tools/call' && typeof req.params?.name === 'string' ? req.params.name : null;
    this.log.traffic({
      ts: startedAt,
      serverId: s.serverId,
      sessionId: s.mcpSessionId,
      apiKeyId: s.apiKey.id,
      connectionId,
      direction,
      kind: 'request',
      method: req.method,
      tool: toolName,
      rpcId: String(req.id),
      status: status === 'ok' && isToolError(res) ? 'error' : status,
      errorCode: err?.code ?? null,
      errorMessage: err?.message?.slice(0, 500) ?? (isToolError(res) ? 'tool returned isError' : null),
      durationMs: Date.now() - startedAt,
      requestBody: rq.text,
      responseBody: rs.text,
      requestBytes: rq.bytes,
      responseBytes: rs.bytes,
    });
  }

  logNotification(s: AgentSession, direction: Direction, n: JsonRpcNotification): void {
    // Progress/log notifications can be very chatty; they are still recorded but bodies are capped by server settings.
    const b = this.body(s.serverId, n);
    this.log.traffic({
      ts: Date.now(),
      serverId: s.serverId,
      sessionId: s.mcpSessionId,
      apiKeyId: s.apiKey.id,
      connectionId: s.connectionId,
      direction,
      kind: 'notification',
      method: n.method,
      tool: null,
      rpcId: null,
      status: 'sent',
      errorCode: null,
      errorMessage: null,
      durationMs: null,
      requestBody: b.text,
      responseBody: null,
      requestBytes: b.bytes,
      responseBytes: null,
    });
  }

  logEvent(level: 'info' | 'warn' | 'error', type: string, serverId: string | null, message: string, data?: unknown, actor?: string): void {
    this.log.event({ ts: Date.now(), level, type, serverId, message, data, actor });
  }

  // ------------------------------------------------------------------ status
  status() {
    return {
      connections: this.listConnections().map((c) => ({
        id: c.id,
        serverId: c.serverId,
        tokenId: c.tokenId,
        tokenLabel: c.tokenLabel,
        ip: c.ip,
        connectedAt: c.connectedAt,
        lastSeenAt: c.lastSeenAt,
        sessions: c.sessions.size,
        framesIn: c.framesIn,
        framesOut: c.framesOut,
        info: c.info,
      })),
      sessions: this.listSessions().map((s) => s.snapshot()),
    };
  }

  private statusTimer: NodeJS.Timeout | null = null;
  private publishStatus(): void {
    // Coalesce bursts of changes.
    this.statusTimer ??= setTimeout(() => {
      this.statusTimer = null;
      this.bus.publish('status', this.status());
    }, 200);
  }

  async shutdown(): Promise<void> {
    clearInterval(this.reaper);
    this.files.stop();
    for (const s of this.listSessions()) await s.transport.close().catch(() => undefined);
    for (const c of this.listConnections()) c.close(1001, 'gateway shutting down');
  }
}

function isToolError(res: JsonRpcMessage | null): boolean {
  return !!res && 'result' in res && (res.result as { isError?: unknown })?.isError === true;
}

export function describeDevice(c: DeviceConnection): string {
  const a = c.info.app;
  const d = c.info.device;
  return [a?.name, a?.version && `v${a.version}`, d?.model, d?.system].filter(Boolean).join(' · ') || 'unknown app';
}
