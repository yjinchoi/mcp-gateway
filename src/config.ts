import path from 'node:path';

/** Runtime configuration, read once from environment variables. */
export interface Config {
  host: string;
  port: number;
  /** When set (and different from `port`), the admin UI/API is served only on this port. */
  adminPort: number | null;
  adminHost: string;
  dataDir: string;
  /** Public base URL (e.g. https://gw.example.com) used to render connection URLs in the UI. */
  publicUrl: string | null;
  trustProxy: boolean;
  /** Origins allowed to call the MCP endpoint from a browser. Requests with any other Origin header are rejected. */
  mcpAllowedOrigins: string[];
  /**
   * Secure flag on the admin cookie. 'auto' (default) uses a Secure, __Host- prefixed cookie when the
   * admin page is served over HTTPS and a plain cookie on http:// (e.g. a NAS on the LAN).
   */
  cookieSecure: boolean | 'auto';
  adminSessionTtlHours: number;
  initialAdminUsername: string;
  initialAdminPassword: string | null;
  logRetentionDays: number;
  logMaxRows: number;
  defaultRequestTimeoutMs: number;
  defaultWaitForDeviceMs: number;
  /** An app that disconnected (or a gateway that started) less than this long ago counts as "reconnecting". */
  reconnectGraceMs: number;
  sessionIdleTimeoutMs: number;
  mcpBodyLimitBytes: number;
  tunnelMaxPayloadBytes: number;
  defaultRateLimitPerMin: number;
  redactKeys: string[];
  logLevel: string;
  webDir: string;
  files: {
    enabled: boolean;
    dir: string;
    maxBytes: number;
    defaultTtlSec: number;
    maxTtlSec: number;
    serverQuotaBytes: number;
    globalQuotaBytes: number;
  };
}

function int(name: string, def: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) throw new Error(`Invalid value for ${name}: ${raw}`);
  return Math.floor(n);
}

function bool(name: string, def: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

/**
 * "auto" (or empty) means "not set". Container UIs such as Synology Container Manager refuse
 * empty environment values, so the image ships "auto" placeholders instead.
 */
function unlessAuto(v: string | undefined): string | undefined {
  const t = v?.trim();
  return !t || t.toLowerCase() === 'auto' ? undefined : t;
}

function list(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(): Config {
  const port = int('PORT', 8080, 1);
  const adminPortRaw = int('ADMIN_PORT', 0);
  const publicUrl = unlessAuto(process.env.PUBLIC_URL)?.replace(/\/+$/, '') || null;
  return {
    host: process.env.HOST || '0.0.0.0',
    port,
    adminPort: adminPortRaw && adminPortRaw !== port ? adminPortRaw : null,
    adminHost: process.env.ADMIN_HOST || process.env.HOST || '0.0.0.0',
    dataDir: path.resolve(process.env.DATA_DIR || './data'),
    publicUrl,
    trustProxy: bool('TRUST_PROXY', false),
    mcpAllowedOrigins: list('MCP_ALLOWED_ORIGINS'),
    cookieSecure: (() => {
      const v = (process.env.COOKIE_SECURE ?? '').trim().toLowerCase();
      if (v === '' || v === 'auto') return 'auto' as const;
      return ['1', 'true', 'yes', 'on'].includes(v);
    })(),
    adminSessionTtlHours: int('ADMIN_SESSION_TTL_HOURS', 12, 1),
    initialAdminUsername: unlessAuto(process.env.ADMIN_USERNAME) || 'admin',
    initialAdminPassword: unlessAuto(process.env.ADMIN_PASSWORD) || null,
    logRetentionDays: int('LOG_RETENTION_DAYS', 14, 1),
    logMaxRows: int('LOG_MAX_ROWS', 500_000, 1000),
    defaultRequestTimeoutMs: int('REQUEST_TIMEOUT_MS', 60_000, 1000),
    // Only used while the app is reconnecting (see reconnectGraceMs); capped at 10 s.
    defaultWaitForDeviceMs: Math.min(int('WAIT_FOR_DEVICE_MS', 10_000, 0), 10_000),
    reconnectGraceMs: int('RECONNECT_GRACE_MS', 15_000, 0),
    sessionIdleTimeoutMs: int('SESSION_IDLE_TIMEOUT_MS', 60 * 60_000, 60_000),
    mcpBodyLimitBytes: int('MCP_BODY_LIMIT_BYTES', 4 * 1024 * 1024, 1024),
    tunnelMaxPayloadBytes: int('TUNNEL_MAX_PAYLOAD_BYTES', 16 * 1024 * 1024, 1024),
    defaultRateLimitPerMin: int('DEFAULT_RATE_LIMIT_PER_MIN', 600, 0),
    redactKeys: list('LOG_REDACT_KEYS'),
    logLevel: process.env.LOG_LEVEL || 'info',
    webDir: path.resolve(process.env.WEB_DIR || './web/dist'),
    files: {
      enabled: bool('FILES_ENABLED', true),
      dir: path.join(path.resolve(process.env.DATA_DIR || './data'), 'files'),
      maxBytes: int('FILES_MAX_BYTES', 50 * 1024 * 1024, 1),
      defaultTtlSec: int('FILES_DEFAULT_TTL_SEC', 900, 10),
      maxTtlSec: int('FILES_MAX_TTL_SEC', 3600, 10),
      serverQuotaBytes: int('FILES_SERVER_QUOTA_BYTES', 200 * 1024 * 1024, 1),
      globalQuotaBytes: int('FILES_GLOBAL_QUOTA_BYTES', 1024 * 1024 * 1024, 1),
    },
  };
}
