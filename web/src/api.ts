export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

let csrfToken = '';
export const setCsrf = (t: string) => {
  csrfToken = t;
};

let onUnauthorized: () => void = () => undefined;
export const setUnauthorizedHandler = (f: () => void) => {
  onUnauthorized = f;
};

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-csrf-token'] = csrfToken;
  const r = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const text = await r.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!r.ok) {
    if (r.status === 401 && path !== '/api/auth/login') onUnauthorized();
    throw new ApiError(r.status, data?.error ?? 'error', data?.message ?? data?.error ?? `HTTP ${r.status}`);
  }
  return data as T;
}

export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b: unknown = {}) => api<T>('POST', p, b);
export const patch = <T = any>(p: string, b: unknown) => api<T>('PATCH', p, b);
export const del = <T = any>(p: string) => api<T>('DELETE', p);

export function qs(params: Record<string, unknown>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : '';
}

// ---- types mirrored from the server ----
export interface Server {
  id: string;
  slug: string;
  name: string;
  description: string;
  enabled: boolean;
  requestTimeoutMs: number | null;
  waitForDeviceMs: number | null;
  logPayloads: boolean;
  maxLoggedPayloadBytes: number;
  filesRequireApiKey: boolean;
  testConsole: boolean;
  serverInfo: { name?: string; version?: string } | null;
  capabilities: Record<string, unknown> | null;
  tools?: { name: string; title?: string; description?: string; inputSchema?: unknown }[] | null;
  toolCount?: number | null;
  toolsUpdatedAt: number | null;
  createdAt: number;
  updatedAt: number;
  online?: number;
  sessions?: number;
}
export interface AppToken {
  id: string;
  serverId: string;
  label: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  lastIp: string | null;
  revokedAt: number | null;
  token?: string;
}
export interface ApiKey {
  id: string;
  label: string;
  prefix: string;
  allServers: boolean;
  serverIds: string[];
  rateLimitPerMin: number | null;
  expiresAt: number | null;
  createdAt: number;
  lastUsedAt: number | null;
  lastIp: string | null;
  revokedAt: number | null;
  token?: string;
}
export interface Connection {
  id: string;
  serverId: string;
  tokenId: string;
  tokenLabel: string;
  ip: string;
  connectedAt: number;
  lastSeenAt: number;
  sessions: number;
  framesIn: number;
  framesOut: number;
  info: { app?: { name?: string; version?: string; bundleId?: string }; device?: { model?: string; system?: string } };
}
export interface Session {
  id: string;
  serverId: string;
  apiKeyId: string;
  apiKeyLabel: string;
  clientInfo: { name?: string; version?: string } | null;
  protocolVersion: string | null;
  connectionId: string | null;
  ip: string;
  createdAt: number;
  lastActivityAt: number;
  requestCount: number;
  pending: number;
}
export interface Status {
  connections: Connection[];
  sessions: Session[];
}
export interface Traffic {
  id?: number;
  ts: number;
  serverId: string | null;
  sessionId: string | null;
  apiKeyId: string | null;
  connectionId: string | null;
  direction: 'agent>app' | 'app>agent';
  kind: 'request' | 'notification';
  method: string | null;
  tool: string | null;
  rpcId: string | null;
  status: string;
  errorCode: number | null;
  errorMessage: string | null;
  durationMs: number | null;
  requestBytes: number | null;
  responseBytes: number | null;
  requestBody?: string | null;
  responseBody?: string | null;
}
export interface GwEvent {
  id: number;
  ts: number;
  level: 'info' | 'warn' | 'error';
  type: string;
  serverId: string | null;
  actor: string | null;
  message: string;
  data: unknown;
}
export interface User {
  id: string;
  username: string;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}
export interface Info {
  version: string;
  publicUrl: string;
  publicUrlConfigured: boolean;
  mcpUrlTemplate: string;
  consoleUrlTemplate: string;
  tunnelUrl: string;
  defaults: { requestTimeoutMs: number; waitForDeviceMs: number; rateLimitPerMin: number; logRetentionDays: number };
}
export interface RelayedFile {
  id: string;
  serverId: string;
  direction: 'download' | 'upload';
  name: string;
  mimeType: string;
  maxBytes: number;
  state: 'waiting' | 'uploading' | 'ready' | 'expired' | 'deleted';
  size: number | null;
  sha256: string | null;
  maxDownloads: number;
  downloads: number;
  createdAt: number;
  expiresAt: number;
  uploadedAt: number | null;
}
export interface FilesInfo {
  enabled: boolean;
  limits: { maxBytes: number; maxTtlSec: number; defaultTtlSec: number; serverQuotaBytes: number } | null;
  items: RelayedFile[];
}
