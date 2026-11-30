import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from '../config.js';
import type { DB } from '../db.js';
import { hashToken, randomId, uuid } from '../lib/crypto.js';

export type FileDirection = 'download' | 'upload';
export type FileState = 'waiting' | 'uploading' | 'ready' | 'expired' | 'deleted';

export interface FileRow {
  id: string;
  serverId: string;
  direction: FileDirection;
  name: string;
  mimeType: string;
  maxBytes: number;
  state: FileState;
  size: number | null;
  sha256: string | null;
  maxDownloads: number;
  downloads: number;
  connectionId: string | null;
  createdAt: number;
  expiresAt: number;
  uploadedAt: number | null;
  endedAt: number | null;
}

export type RpcErrorCode = 'too_large' | 'quota' | 'not_found' | 'expired' | 'invalid' | 'unsupported';

export class RpcError extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Thrown while storing a body. `status` is the HTTP status to answer with. */
export class StoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const mapFile = (r: any): FileRow => ({
  id: r.id,
  serverId: r.server_id,
  direction: r.direction,
  name: r.name,
  mimeType: r.mime_type,
  maxBytes: r.max_bytes,
  state: r.state,
  size: r.size,
  sha256: r.sha256,
  maxDownloads: r.max_downloads,
  downloads: r.downloads,
  connectionId: r.connection_id,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  uploadedAt: r.uploaded_at,
  endedAt: r.ended_at,
});

/** MIME types that a browser could execute or render as active content on the gateway origin. */
const ACTIVE_MIME = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/javascript|application\/javascript|application\/ecmascript|text\/xml|application\/xml|text\/xsl)\b/i;

export function safeMimeType(m: string): string {
  return ACTIVE_MIME.test(m) ? 'application/octet-stream' : m;
}

export function sanitizeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const n = name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').replace(/^\.+/, '_').trim().slice(0, 200);
  return n || 'file';
}

export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * Short-lived file slots that let an agent and an app exchange file bytes over plain HTTPS
 * instead of the MCP channel. Slots belong to one MCP server; the agent side is authorised by
 * a capability URL, the app side by its app token.
 */
export class FileRelay {
  private readonly cfg: Config['files'];
  private sweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DB,
    config: Config,
    private readonly onEvent: (type: string, serverId: string, message: string, data: unknown) => void,
  ) {
    this.cfg = config.files;
    if (this.cfg.enabled) {
      fs.mkdirSync(this.cfg.dir, { recursive: true, mode: 0o700 });
      this.sweeper = setInterval(() => this.sweep(), 30_000);
      this.sweeper.unref();
    }
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  /** Advertised to apps in the `welcome` frame. */
  welcomeInfo() {
    return { maxBytes: this.cfg.maxBytes, maxTtlSec: this.cfg.maxTtlSec, defaultTtlSec: this.cfg.defaultTtlSec };
  }

  private blobPath(id: string): string {
    // ids are server-generated UUIDs, never user input
    return path.join(this.cfg.dir, `${id}.bin`);
  }

  get(id: string): FileRow | null {
    const r = this.db.prepare('SELECT * FROM files WHERE id = ?').get(id);
    return r ? mapFile(r) : null;
  }

  getByCapability(cap: string): FileRow | null {
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(cap)) return null;
    const r = this.db.prepare('SELECT * FROM files WHERE cap_hash = ?').get(hashToken(cap));
    return r ? mapFile(r) : null;
  }

  listActive(serverId: string): FileRow[] {
    return this.db
      .prepare("SELECT * FROM files WHERE server_id = ? AND state IN ('waiting','uploading','ready') ORDER BY created_at DESC")
      .all(serverId)
      .map(mapFile);
  }

  /** Bytes reserved by live slots: the declared maximum until filled, then the actual size. */
  private reserved(serverId: string | null): number {
    const where = serverId ? 'AND server_id = ?' : '';
    const r: any = this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN state = 'ready' THEN size ELSE max_bytes END), 0) AS n FROM files
         WHERE state IN ('waiting','uploading','ready') ${where}`,
      )
      .get(...(serverId ? [serverId] : []));
    return r.n;
  }

  // ------------------------------------------------------------------ tunnel RPC
  create(
    serverId: string,
    connectionId: string,
    params: Record<string, unknown>,
    baseUrl: string,
  ): { fileId: string; appUrl: string; agentUrl: string; expiresAt: number } {
    const direction = params.direction;
    if (direction !== 'download' && direction !== 'upload') throw new RpcError('invalid', 'direction must be "download" or "upload"');
    if (typeof params.name !== 'string' || !params.name.trim()) throw new RpcError('invalid', 'name is required');
    const mime = typeof params.mimeType === 'string' && params.mimeType ? params.mimeType : 'application/octet-stream';
    if (!/^[\w.+-]+\/[\w.+-]+(\s*;\s*[\w.+-]+=[\w.+"-]+)*$/.test(mime) || mime.length > 200) throw new RpcError('invalid', 'invalid mimeType');
    const maxBytes = Number(params.maxBytes ?? this.cfg.maxBytes);
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new RpcError('invalid', 'maxBytes must be a positive integer');
    if (maxBytes > this.cfg.maxBytes) throw new RpcError('too_large', `maxBytes exceeds the gateway limit (${this.cfg.maxBytes})`);
    const ttlSec = Number(params.ttlSec ?? this.cfg.defaultTtlSec);
    if (!Number.isInteger(ttlSec) || ttlSec < 10 || ttlSec > this.cfg.maxTtlSec)
      throw new RpcError('invalid', `ttlSec must be an integer between 10 and ${this.cfg.maxTtlSec}`);
    const maxDownloads = Number(params.maxDownloads ?? 3);
    if (!Number.isInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 100)
      throw new RpcError('invalid', 'maxDownloads must be an integer between 1 and 100');
    if (this.reserved(serverId) + maxBytes > this.cfg.serverQuotaBytes) throw new RpcError('quota', 'file quota for this server is exhausted');
    if (this.reserved(null) + maxBytes > this.cfg.globalQuotaBytes) throw new RpcError('quota', 'gateway file storage is full');

    const id = uuid();
    const cap = randomId(24); // 192-bit capability token
    const now = Date.now();
    const expiresAt = now + ttlSec * 1000;
    const name = sanitizeFileName(params.name);
    this.db
      .prepare(
        `INSERT INTO files (id, server_id, direction, name, mime_type, max_bytes, cap_hash, state, max_downloads, connection_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)`,
      )
      .run(id, serverId, direction, name, mime, maxBytes, hashToken(cap), maxDownloads, connectionId, now, expiresAt);
    this.onEvent('file.created', serverId, `File slot created (${direction}): ${name}`, { fileId: id, direction, name, mimeType: mime, maxBytes, expiresAt });
    return { fileId: id, appUrl: `${baseUrl}/files/app/${id}`, agentUrl: `${baseUrl}/files/${cap}`, expiresAt };
  }

  status(serverId: string, fileId: unknown) {
    const f = typeof fileId === 'string' ? this.get(fileId) : null;
    if (!f || f.serverId !== serverId) throw new RpcError('not_found', 'file not found');
    const state = f.state === 'uploading' ? 'waiting' : f.state;
    return {
      state,
      direction: f.direction,
      name: f.name,
      mimeType: f.mimeType,
      expiresAt: f.expiresAt,
      ...(f.size != null ? { size: f.size, sha256: f.sha256, uploadedAt: f.uploadedAt } : {}),
      downloads: f.downloads,
      maxDownloads: f.maxDownloads,
    };
  }

  delete(serverId: string, fileId: unknown, actor = 'app'): boolean {
    const f = typeof fileId === 'string' ? this.get(fileId) : null;
    if (!f || f.serverId !== serverId) throw new RpcError('not_found', 'file not found');
    if (f.state === 'deleted' || f.state === 'expired') return false;
    this.end(f, 'deleted');
    this.onEvent('file.deleted', serverId, `File deleted by ${actor}: ${f.name}`, { fileId: f.id });
    return true;
  }

  handleRpc(serverId: string, connectionId: string, baseUrl: string, method: string, params: Record<string, unknown>): unknown {
    if (!this.cfg.enabled) throw new RpcError('unsupported', 'file relay is disabled on this gateway');
    switch (method) {
      case 'files.create':
        return this.create(serverId, connectionId, params, baseUrl);
      case 'files.status':
        return this.status(serverId, params.fileId);
      case 'files.delete':
        this.delete(serverId, params.fileId);
        return {};
      default:
        throw new RpcError('unsupported', `unknown method ${method}`);
    }
  }

  // ------------------------------------------------------------------ bytes
  /**
   * Streams a body into the slot. Claims the slot first so concurrent uploads cannot race,
   * enforces `maxBytes` while streaming, and computes the SHA-256.
   */
  async store(f: FileRow, body: Readable, declaredLength: number | null): Promise<{ size: number; sha256: string }> {
    if (declaredLength != null && declaredLength > f.maxBytes) throw new StoreError(413, 'too_large', `file exceeds ${f.maxBytes} bytes`);
    const claimed = this.db
      .prepare("UPDATE files SET state = 'uploading' WHERE id = ? AND state = 'waiting' AND expires_at > ?")
      .run(f.id, Date.now()).changes;
    if (!claimed) {
      const cur = this.get(f.id);
      if (cur && (cur.state === 'ready' || cur.state === 'uploading')) throw new StoreError(409, 'already_uploaded', 'file was already uploaded');
      throw new StoreError(404, 'not_found', 'not found');
    }
    const tmp = `${this.blobPath(f.id)}.part`;
    const hash = crypto.createHash('sha256');
    let size = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size > f.maxBytes) return cb(new StoreError(413, 'too_large', `file exceeds ${f.maxBytes} bytes`));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(body, limit, fs.createWriteStream(tmp, { mode: 0o600 }));
      fs.renameSync(tmp, this.blobPath(f.id));
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      this.db.prepare("UPDATE files SET state = 'waiting' WHERE id = ? AND state = 'uploading'").run(f.id);
      if (e instanceof StoreError) throw e;
      if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw new StoreError(413, 'too_large', `file exceeds ${f.maxBytes} bytes`);
      throw new StoreError(400, 'upload_failed', 'upload was interrupted');
    }
    const sha256 = hash.digest('hex');
    const now = Date.now();
    this.db.prepare("UPDATE files SET state = 'ready', size = ?, sha256 = ?, uploaded_at = ? WHERE id = ?").run(size, sha256, now, f.id);
    this.onEvent('file.uploaded', f.serverId, `File uploaded (${f.direction === 'download' ? 'by app' : 'by agent'}): ${f.name}`, {
      fileId: f.id,
      size,
      sha256,
    });
    return { size, sha256 };
  }

  /**
   * Opens a ready file for reading. Agent downloads are counted (and limited); the app's
   * read of an agent upload is not.
   */
  open(f: FileRow, countDownload: boolean): fs.ReadStream | null {
    if (f.state !== 'ready' || f.expiresAt <= Date.now()) return null;
    if (countDownload) {
      const ok = this.db
        .prepare("UPDATE files SET downloads = downloads + 1 WHERE id = ? AND state = 'ready' AND downloads < max_downloads")
        .run(f.id).changes;
      if (!ok) return null;
      this.onEvent('file.downloaded', f.serverId, `File downloaded by agent: ${f.name}`, { fileId: f.id, download: f.downloads + 1 });
    }
    const p = this.blobPath(f.id);
    return fs.existsSync(p) ? fs.createReadStream(p) : null;
  }

  private end(f: FileRow, state: 'expired' | 'deleted'): void {
    this.db.prepare('UPDATE files SET state = ?, ended_at = ? WHERE id = ?').run(state, Date.now(), f.id);
    fs.rmSync(this.blobPath(f.id), { force: true });
    fs.rmSync(`${this.blobPath(f.id)}.part`, { force: true });
  }

  /** Expires due slots, drops old rows and removes blobs that no longer belong to a live slot. */
  sweep(): void {
    const now = Date.now();
    const due = this.db
      .prepare("SELECT * FROM files WHERE state IN ('waiting','ready') AND expires_at <= ?")
      .all(now)
      .map(mapFile);
    for (const f of due) {
      this.end(f, 'expired');
      this.onEvent('file.expired', f.serverId, `File expired: ${f.name}`, { fileId: f.id, downloads: f.downloads });
    }
    this.db.prepare("DELETE FROM files WHERE state IN ('expired','deleted') AND ended_at < ?").run(now - 7 * 86_400_000);
    // Orphans: blobs of deleted servers (rows removed by cascade) or crashed uploads.
    const live = new Set(
      (this.db.prepare("SELECT id FROM files WHERE state IN ('waiting','uploading','ready')").all() as { id: string }[]).map((r) => r.id),
    );
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.cfg.dir);
    } catch {
      return;
    }
    for (const n of names) {
      const id = n.replace(/\.bin(\.part)?$/, '');
      if (!live.has(id)) fs.rmSync(path.join(this.cfg.dir, n), { force: true });
    }
  }

  stop(): void {
    if (this.sweeper) clearInterval(this.sweeper);
  }
}
