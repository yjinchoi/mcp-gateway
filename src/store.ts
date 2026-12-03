import type { DB } from './db.js';
import { generateToken, hashToken, uuid } from './lib/crypto.js';

export interface ServerRow {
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
  /** Public test console page at /console/<slug> (API-key login). Off by default. */
  testConsole: boolean;
  serverInfo: unknown;
  capabilities: unknown;
  tools: unknown[] | null;
  toolsUpdatedAt: number | null;
  /** `instructions` from the app's last initialize result. */
  instructions: string | null;
  prompts: unknown[] | null;
  resources: unknown[] | null;
  resourceTemplates: unknown[] | null;
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  lastDisconnectReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AppTokenRow {
  id: string;
  serverId: string;
  label: string;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  lastIp: string | null;
  revokedAt: number | null;
}

export interface ApiKeyRow {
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
}

export interface UserRow {
  id: string;
  username: string;
  passwordHash: string;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}

/** Upper bound for waiting on an app that is reconnecting (see Gateway.connectionWaitMs). */
export const MAX_WAIT_FOR_DEVICE_MS = 10_000;

/** Lists the gateway caches so it can answer agents while the app is offline. */
export type CachedList = 'tools' | 'prompts' | 'resources' | 'resourceTemplates';

const json = (v: string | null): unknown => (v == null ? null : JSON.parse(v));

/* eslint-disable @typescript-eslint/no-explicit-any */
function mapServer(r: any): ServerRow {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    enabled: !!r.enabled,
    requestTimeoutMs: r.request_timeout_ms,
    // Older versions allowed up to 120 s; the wait now only covers a brief reconnect (≤ 10 s).
    waitForDeviceMs: r.wait_for_device_ms == null ? null : Math.min(r.wait_for_device_ms, MAX_WAIT_FOR_DEVICE_MS),
    logPayloads: !!r.log_payloads,
    maxLoggedPayloadBytes: r.max_logged_payload_bytes,
    filesRequireApiKey: !!r.files_require_api_key,
    testConsole: !!r.test_console,
    serverInfo: json(r.server_info),
    capabilities: json(r.capabilities),
    tools: json(r.tools) as unknown[] | null,
    toolsUpdatedAt: r.tools_updated_at,
    instructions: r.instructions ?? null,
    prompts: json(r.prompts) as unknown[] | null,
    resources: json(r.resources) as unknown[] | null,
    resourceTemplates: json(r.resource_templates) as unknown[] | null,
    lastConnectedAt: r.last_connected_at ?? null,
    lastDisconnectedAt: r.last_disconnected_at ?? null,
    lastDisconnectReason: r.last_disconnect_reason ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapAppToken(r: any): AppTokenRow {
  return {
    id: r.id,
    serverId: r.server_id,
    label: r.label,
    prefix: r.prefix,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    lastIp: r.last_ip,
    revokedAt: r.revoked_at,
  };
}

function mapUser(r: any): UserRow {
  return {
    id: r.id,
    username: r.username,
    passwordHash: r.password_hash,
    mustChangePassword: !!r.must_change_password,
    createdAt: r.created_at,
    lastLoginAt: r.last_login_at,
  };
}

export interface ServerInput {
  slug: string;
  name: string;
  description?: string;
  enabled?: boolean;
  requestTimeoutMs?: number | null;
  waitForDeviceMs?: number | null;
  logPayloads?: boolean;
  maxLoggedPayloadBytes?: number;
  filesRequireApiKey?: boolean;
  testConsole?: boolean;
}

export class Store {
  constructor(readonly db: DB) {}

  // ---------- servers ----------
  listServers(): ServerRow[] {
    return this.db.prepare('SELECT * FROM servers ORDER BY name COLLATE NOCASE').all().map(mapServer);
  }

  getServer(id: string): ServerRow | null {
    const r = this.db.prepare('SELECT * FROM servers WHERE id = ?').get(id);
    return r ? mapServer(r) : null;
  }

  getServerBySlug(slug: string): ServerRow | null {
    const r = this.db.prepare('SELECT * FROM servers WHERE slug = ?').get(slug);
    return r ? mapServer(r) : null;
  }

  createServer(input: ServerInput): ServerRow {
    const now = Date.now();
    const id = uuid();
    this.db
      .prepare(
        `INSERT INTO servers (id, slug, name, description, enabled, request_timeout_ms, wait_for_device_ms,
          log_payloads, max_logged_payload_bytes, files_require_api_key, test_console, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.slug,
        input.name,
        input.description ?? '',
        input.enabled === false ? 0 : 1,
        input.requestTimeoutMs ?? null,
        input.waitForDeviceMs ?? null,
        input.logPayloads === false ? 0 : 1,
        input.maxLoggedPayloadBytes ?? 65536,
        input.filesRequireApiKey ? 1 : 0,
        input.testConsole ? 1 : 0,
        now,
        now,
      );
    return this.getServer(id)!;
  }

  updateServer(id: string, patch: Partial<ServerInput>): ServerRow | null {
    const cols: Record<keyof ServerInput, string> = {
      slug: 'slug',
      name: 'name',
      description: 'description',
      enabled: 'enabled',
      requestTimeoutMs: 'request_timeout_ms',
      waitForDeviceMs: 'wait_for_device_ms',
      logPayloads: 'log_payloads',
      maxLoggedPayloadBytes: 'max_logged_payload_bytes',
      filesRequireApiKey: 'files_require_api_key',
      testConsole: 'test_console',
    };
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, col] of Object.entries(cols) as [keyof ServerInput, string][]) {
      if (patch[k] === undefined) continue;
      const v = patch[k];
      sets.push(`${col} = ?`);
      vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      vals.push(Date.now(), id);
      this.db.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    }
    return this.getServer(id);
  }

  deleteServer(id: string): boolean {
    return this.db.prepare('DELETE FROM servers WHERE id = ?').run(id).changes > 0;
  }

  saveServerHandshake(id: string, serverInfo: unknown, capabilities: unknown, instructions?: unknown): void {
    this.db
      .prepare('UPDATE servers SET server_info = ?, capabilities = ?, instructions = ? WHERE id = ?')
      .run(
        JSON.stringify(serverInfo ?? null),
        JSON.stringify(capabilities ?? null),
        typeof instructions === 'string' ? instructions : null,
        id,
      );
  }

  saveServerTools(id: string, tools: unknown[]): void {
    this.db
      .prepare('UPDATE servers SET tools = ?, tools_updated_at = ? WHERE id = ?')
      .run(JSON.stringify(tools), Date.now(), id);
  }

  saveServerList(id: string, list: CachedList, items: unknown[]): void {
    if (list === 'tools') return this.saveServerTools(id, items);
    const col = { prompts: 'prompts', resources: 'resources', resourceTemplates: 'resource_templates' }[list];
    this.db.prepare(`UPDATE servers SET ${col} = ? WHERE id = ?`).run(JSON.stringify(items), id);
  }

  markServerConnected(id: string, at: number): void {
    this.db.prepare('UPDATE servers SET last_connected_at = ? WHERE id = ?').run(at, id);
  }

  markServerDisconnected(id: string, at: number, reason: string): void {
    this.db
      .prepare('UPDATE servers SET last_disconnected_at = ?, last_disconnect_reason = ? WHERE id = ?')
      .run(at, reason.slice(0, 200), id);
  }

  // ---------- app tokens ----------
  listAppTokens(serverId: string): AppTokenRow[] {
    return this.db
      .prepare('SELECT * FROM app_tokens WHERE server_id = ? ORDER BY created_at DESC')
      .all(serverId)
      .map(mapAppToken);
  }

  createAppToken(serverId: string, label: string): { row: AppTokenRow; token: string } {
    const { token, hash, prefix } = generateToken('app');
    const id = uuid();
    this.db
      .prepare('INSERT INTO app_tokens (id, server_id, label, token_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, serverId, label, hash, prefix, Date.now());
    return { row: mapAppToken(this.db.prepare('SELECT * FROM app_tokens WHERE id = ?').get(id)), token };
  }

  revokeAppToken(serverId: string, tokenId: string): boolean {
    return (
      this.db
        .prepare('UPDATE app_tokens SET revoked_at = ? WHERE id = ? AND server_id = ? AND revoked_at IS NULL')
        .run(Date.now(), tokenId, serverId).changes > 0
    );
  }

  /** Resolves an app token to its (enabled or disabled) server. Revoked tokens never resolve. */
  authenticateAppToken(token: string): { token: AppTokenRow; server: ServerRow } | null {
    const r = this.db
      .prepare('SELECT * FROM app_tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(hashToken(token));
    if (!r) return null;
    const row = mapAppToken(r);
    const server = this.getServer(row.serverId);
    return server ? { token: row, server } : null;
  }

  touchAppToken(id: string, ip: string): void {
    this.db.prepare('UPDATE app_tokens SET last_used_at = ?, last_ip = ? WHERE id = ?').run(Date.now(), ip, id);
  }

  // ---------- api keys ----------
  private mapApiKey(r: any): ApiKeyRow {
    const serverIds = this.db
      .prepare('SELECT server_id FROM api_key_servers WHERE api_key_id = ?')
      .all(r.id)
      .map((x: any) => x.server_id as string);
    return {
      id: r.id,
      label: r.label,
      prefix: r.prefix,
      allServers: !!r.all_servers,
      serverIds,
      rateLimitPerMin: r.rate_limit_per_min,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      lastIp: r.last_ip,
      revokedAt: r.revoked_at,
    };
  }

  listApiKeys(): ApiKeyRow[] {
    return this.db
      .prepare('SELECT * FROM api_keys ORDER BY created_at DESC')
      .all()
      .map((r) => this.mapApiKey(r));
  }

  getApiKey(id: string): ApiKeyRow | null {
    const r = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
    return r ? this.mapApiKey(r) : null;
  }

  createApiKey(input: {
    label: string;
    allServers: boolean;
    serverIds: string[];
    rateLimitPerMin?: number | null;
    expiresAt?: number | null;
  }): { row: ApiKeyRow; token: string } {
    const { token, hash, prefix } = generateToken('agent');
    const id = uuid();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO api_keys (id, label, key_hash, prefix, all_servers, rate_limit_per_min, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.label,
          hash,
          prefix,
          input.allServers ? 1 : 0,
          input.rateLimitPerMin ?? null,
          input.expiresAt ?? null,
          Date.now(),
        );
      this.setApiKeyServers(id, input.serverIds);
    })();
    return { row: this.getApiKey(id)!, token };
  }

  updateApiKey(
    id: string,
    patch: { label?: string; allServers?: boolean; serverIds?: string[]; rateLimitPerMin?: number | null; expiresAt?: number | null },
  ): ApiKeyRow | null {
    this.db.transaction(() => {
      if (patch.label !== undefined) this.db.prepare('UPDATE api_keys SET label = ? WHERE id = ?').run(patch.label, id);
      if (patch.allServers !== undefined)
        this.db.prepare('UPDATE api_keys SET all_servers = ? WHERE id = ?').run(patch.allServers ? 1 : 0, id);
      if (patch.rateLimitPerMin !== undefined)
        this.db.prepare('UPDATE api_keys SET rate_limit_per_min = ? WHERE id = ?').run(patch.rateLimitPerMin, id);
      if (patch.expiresAt !== undefined)
        this.db.prepare('UPDATE api_keys SET expires_at = ? WHERE id = ?').run(patch.expiresAt, id);
      if (patch.serverIds !== undefined) this.setApiKeyServers(id, patch.serverIds);
    })();
    return this.getApiKey(id);
  }

  private setApiKeyServers(id: string, serverIds: string[]): void {
    this.db.prepare('DELETE FROM api_key_servers WHERE api_key_id = ?').run(id);
    const ins = this.db.prepare('INSERT OR IGNORE INTO api_key_servers (api_key_id, server_id) SELECT ?, id FROM servers WHERE id = ?');
    for (const sid of new Set(serverIds)) ins.run(id, sid);
  }

  revokeApiKey(id: string): boolean {
    return this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id).changes > 0;
  }

  deleteApiKey(id: string): boolean {
    return this.db.prepare('DELETE FROM api_keys WHERE id = ?').run(id).changes > 0;
  }

  /** Returns the key if valid (not revoked/expired). Scope must be checked by the caller. */
  authenticateApiKey(token: string): ApiKeyRow | null {
    const r: any = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(hashToken(token));
    if (!r || r.revoked_at != null) return null;
    if (r.expires_at != null && r.expires_at <= Date.now()) return null;
    return this.mapApiKey(r);
  }

  touchApiKey(id: string, ip: string): void {
    this.db.prepare('UPDATE api_keys SET last_used_at = ?, last_ip = ? WHERE id = ?').run(Date.now(), ip, id);
  }

  // ---------- users ----------
  countUsers(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as any).n;
  }

  listUsers(): UserRow[] {
    return this.db.prepare('SELECT * FROM users ORDER BY username').all().map(mapUser);
  }

  getUser(id: string): UserRow | null {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    return r ? mapUser(r) : null;
  }

  getUserByName(username: string): UserRow | null {
    const r = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    return r ? mapUser(r) : null;
  }

  createUser(username: string, passwordHash: string, mustChangePassword: boolean): UserRow {
    const id = uuid();
    this.db
      .prepare('INSERT INTO users (id, username, password_hash, must_change_password, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, username, passwordHash, mustChangePassword ? 1 : 0, Date.now());
    return this.getUser(id)!;
  }

  setUserPassword(id: string, passwordHash: string, mustChangePassword = false): void {
    this.db
      .prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?')
      .run(passwordHash, mustChangePassword ? 1 : 0, id);
  }

  touchUserLogin(id: string): void {
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), id);
  }

  deleteUser(id: string): boolean {
    return this.db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  }

  // ---------- settings ----------
  getSetting(key: string): string | null {
    const r: any = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return r ? r.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
}
