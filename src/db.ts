import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  // 1: initial schema
  `
  CREATE TABLE servers (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    request_timeout_ms INTEGER,
    wait_for_device_ms INTEGER,
    log_payloads INTEGER NOT NULL DEFAULT 1,
    max_logged_payload_bytes INTEGER NOT NULL DEFAULT 65536,
    server_info TEXT,
    capabilities TEXT,
    tools TEXT,
    tools_updated_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE app_tokens (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    last_ip TEXT,
    revoked_at INTEGER
  );
  CREATE INDEX app_tokens_server ON app_tokens(server_id);

  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    all_servers INTEGER NOT NULL DEFAULT 0,
    rate_limit_per_min INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    last_ip TEXT,
    revoked_at INTEGER
  );

  CREATE TABLE api_key_servers (
    api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    PRIMARY KEY (api_key_id, server_id)
  );

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );

  CREATE TABLE admin_sessions (
    id_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );

  CREATE TABLE traffic (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    server_id TEXT,
    session_id TEXT,
    api_key_id TEXT,
    connection_id TEXT,
    direction TEXT NOT NULL,          -- 'agent>app' | 'app>agent'
    kind TEXT NOT NULL,               -- 'request' | 'notification'
    method TEXT,
    tool TEXT,
    rpc_id TEXT,
    status TEXT NOT NULL,             -- ok | error | timeout | offline | cancelled | disconnected | sent
    error_code INTEGER,
    error_message TEXT,
    duration_ms INTEGER,
    request_body TEXT,
    response_body TEXT,
    request_bytes INTEGER,
    response_bytes INTEGER
  );
  CREATE INDEX traffic_ts ON traffic(ts);
  CREATE INDEX traffic_server_ts ON traffic(server_id, ts);
  CREATE INDEX traffic_session ON traffic(session_id);

  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,              -- info | warn | error
    type TEXT NOT NULL,               -- e.g. device.connected, auth.failed, audit.server.created
    server_id TEXT,
    actor TEXT,
    message TEXT NOT NULL,
    data TEXT
  );
  CREATE INDEX events_ts ON events(ts);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 2: file relay (capability-URL uploads/downloads between agents and apps)
  `
  ALTER TABLE servers ADD COLUMN files_require_api_key INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    direction TEXT NOT NULL,          -- download (app -> agent) | upload (agent -> app)
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    max_bytes INTEGER NOT NULL,
    cap_hash TEXT NOT NULL UNIQUE,    -- SHA-256 of the agent capability token
    state TEXT NOT NULL,              -- waiting | uploading | ready | expired | deleted
    size INTEGER,
    sha256 TEXT,
    max_downloads INTEGER NOT NULL,
    downloads INTEGER NOT NULL DEFAULT 0,
    connection_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    uploaded_at INTEGER,
    ended_at INTEGER
  );
  CREATE INDEX files_server ON files(server_id, state);
  CREATE INDEX files_expiry ON files(state, expires_at);
  `,
  // 3: answering agents while the app is offline (cached handshake/lists) and app presence
  `
  ALTER TABLE servers ADD COLUMN instructions TEXT;
  ALTER TABLE servers ADD COLUMN prompts TEXT;
  ALTER TABLE servers ADD COLUMN resources TEXT;
  ALTER TABLE servers ADD COLUMN resource_templates TEXT;
  ALTER TABLE servers ADD COLUMN last_connected_at INTEGER;
  ALTER TABLE servers ADD COLUMN last_disconnected_at INTEGER;
  ALTER TABLE servers ADD COLUMN last_disconnect_reason TEXT;
  `,
  // 4: per-server test console (App Review), off by default
  `
  ALTER TABLE servers ADD COLUMN test_console INTEGER NOT NULL DEFAULT 0;
  `,
];

/** Explains the most common deployment mistake: a data directory the process cannot write. */
export class DataDirError extends Error {}

function assertWritable(dataDir: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.accessSync(dataDir, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    const uid = typeof process.getuid === 'function' ? process.getuid() : '?';
    const gid = typeof process.getgid === 'function' ? process.getgid() : '?';
    let owner = 'unknown';
    try {
      const st = fs.statSync(dataDir);
      owner = `${st.uid}:${st.gid}`;
    } catch {
      /* missing */
    }
    throw new DataDirError(
      [
        `Data directory "${dataDir}" is not writable by this process (uid:gid ${uid}:${gid}; directory owner ${owner}).`,
        'This usually happens when a host folder (e.g. a NAS shared folder) is mounted at /data.',
        'Fix one of:',
        `  - run the container as the folder owner: set PUID=${owner.split(':')[0]} PGID=${owner.split(':')[1] ?? ''} (image starts as root and drops privileges), or --user ${owner}`,
        `  - give the folder to the container user on the host: sudo chown -R ${uid}:${gid} <host folder>`,
        '  - use a Docker named volume instead of a host folder',
      ].join('\n'),
    );
  }
}

export function openDatabase(dataDir: string): DB {
  assertWritable(dataDir);
  const db = new Database(path.join(dataDir, 'gateway.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

export function openMemoryDatabase(): DB {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
