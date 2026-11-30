import { EventEmitter } from 'node:events';
import type { DB } from './db.js';

export type Direction = 'agent>app' | 'app>agent';
export type TrafficStatus = 'ok' | 'error' | 'timeout' | 'offline' | 'cancelled' | 'disconnected' | 'sent' | 'rejected';

export interface TrafficRecord {
  ts: number;
  serverId: string | null;
  sessionId: string | null;
  apiKeyId: string | null;
  connectionId: string | null;
  direction: Direction;
  kind: 'request' | 'notification';
  method: string | null;
  tool: string | null;
  rpcId: string | null;
  status: TrafficStatus;
  errorCode: number | null;
  errorMessage: string | null;
  durationMs: number | null;
  requestBody: string | null;
  responseBody: string | null;
  requestBytes: number | null;
  responseBytes: number | null;
}

export interface EventRecord {
  ts: number;
  level: 'info' | 'warn' | 'error';
  type: string;
  serverId?: string | null;
  actor?: string | null;
  message: string;
  data?: unknown;
}

/** In-process pub/sub used to push live updates to the admin UI. */
export class LiveBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(1000);
  }
  publish(channel: 'traffic' | 'event' | 'status', payload: unknown): void {
    this.emit('message', { channel, payload });
  }
}

/** Buffers log rows and writes them to SQLite in small transactions to keep the hot path cheap. */
export class LogWriter {
  private trafficQueue: TrafficRecord[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly insertTraffic;
  private readonly insertEvent;

  constructor(
    private readonly db: DB,
    private readonly bus: LiveBus,
    private readonly opts: { retentionDays: number; maxRows: number },
  ) {
    this.insertTraffic = db.prepare(
      `INSERT INTO traffic (ts, server_id, session_id, api_key_id, connection_id, direction, kind, method, tool, rpc_id,
        status, error_code, error_message, duration_ms, request_body, response_body, request_bytes, response_bytes)
       VALUES (@ts, @serverId, @sessionId, @apiKeyId, @connectionId, @direction, @kind, @method, @tool, @rpcId,
        @status, @errorCode, @errorMessage, @durationMs, @requestBody, @responseBody, @requestBytes, @responseBytes)`,
    );
    this.insertEvent = db.prepare(
      'INSERT INTO events (ts, level, type, server_id, actor, message, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
  }

  traffic(rec: TrafficRecord): void {
    this.trafficQueue.push(rec);
    // Live feed omits bodies; the UI fetches details on demand.
    const { requestBody: _rq, responseBody: _rs, ...summary } = rec;
    this.bus.publish('traffic', summary);
    if (this.trafficQueue.length >= 200) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), 250);
  }

  event(rec: EventRecord): void {
    const info = this.insertEvent.run(
      rec.ts,
      rec.level,
      rec.type,
      rec.serverId ?? null,
      rec.actor ?? null,
      rec.message,
      rec.data === undefined ? null : JSON.stringify(rec.data),
    );
    this.bus.publish('event', { id: Number(info.lastInsertRowid), ...rec });
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.trafficQueue.length) return;
    const batch = this.trafficQueue;
    this.trafficQueue = [];
    this.db.transaction(() => {
      for (const r of batch) this.insertTraffic.run(r);
    })();
  }

  /** Deletes rows older than the retention window and caps the table size. */
  prune(): { traffic: number; events: number } {
    this.flush();
    const cutoff = Date.now() - this.opts.retentionDays * 86_400_000;
    const t = this.db.prepare('DELETE FROM traffic WHERE ts < ?').run(cutoff).changes;
    const e = this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff).changes;
    const over = this.db
      .prepare('DELETE FROM traffic WHERE id <= (SELECT id FROM traffic ORDER BY id DESC LIMIT 1 OFFSET ?)')
      .run(this.opts.maxRows).changes;
    return { traffic: t + over, events: e };
  }
}
