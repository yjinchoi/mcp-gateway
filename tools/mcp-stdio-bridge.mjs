#!/usr/bin/env node
/**
 * mcp-stdio-bridge — connects a stdio-only MCP client (e.g. Claude Desktop) to an MCP Gateway
 * endpoint over Streamable HTTP, sending the API key as a Bearer header. No dependencies.
 *
 *   MCP_GATEWAY_KEY=mgw_key_… node mcp-stdio-bridge.mjs https://<gateway>/mcp/<slug>
 *
 * Claude Desktop (claude_desktop_config.json):
 *   "flextrip": {
 *     "command": "/absolute/path/to/node",
 *     "args": ["/absolute/path/to/mcp-stdio-bridge.mjs", "https://<gateway>/mcp/<slug>"],
 *     "env": { "MCP_GATEWAY_KEY": "mgw_key_…" }
 *   }
 *
 * Behaviour: newline-delimited JSON-RPC on stdin/stdout; POST per message (JSON or SSE replies);
 * a background GET stream for server-initiated messages (reconnected when it drops); transparent
 * re-initialize when the gateway reports the session as gone (HTTP 404); DELETE of the session on exit.
 *
 * The bridge never lets a temporarily unreachable gateway fail the client's start-up: initialize is
 * retried with backoff and, if the gateway is still down, answered from the last handshake cached on
 * disk (or a minimal one). Tool lists are answered from that cache too, other requests fail with a
 * clear error, and once the gateway is back the client gets notifications/tools/list_changed.
 * `-32010` (app not connected) errors are passed through with a reconnect hint added.
 *
 * Optional environment: MCP_BRIDGE_CACHE_DIR (default ~/.cache/mcp-gateway-bridge),
 * MCP_BRIDGE_RETRY_MS (first retry delay, default 500), MCP_BRIDGE_INIT_ATTEMPTS (default 4),
 * MCP_BRIDGE_DEBUG=1.
 * Requires Node.js 18+. Logs go to stderr.
 */
import readline from 'node:readline';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const url = process.argv[2];
const key = process.env.MCP_GATEWAY_KEY || process.env.MCP_API_KEY;
if (!url || !/^https?:\/\//.test(url) || !key) {
  process.stderr.write('usage: MCP_GATEWAY_KEY=mgw_key_… node mcp-stdio-bridge.mjs https://<gateway>/mcp/<slug>\n');
  process.exit(2);
}

const log = (...a) => process.stderr.write(`[mcp-stdio-bridge] ${a.join(' ')}\n`);
if (!/\/mcp\/[^/]+\/?$/.test(new URL(url).pathname))
  log(`warning: ${url} does not look like an MCP Gateway server URL (https://<gateway>/mcp/<slug>)`);
const out = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

let sessionId = null;
let protocolVersion = null;
let initRequest = null; // replayed when the gateway forgets the session
let initializedSent = false;
let getStream = null;
let closing = false;
let online = false; // holds a gateway session
let connecting = null; // in-flight (re)initialize with the gateway
let reconnectLoop = null;
const pendingMethods = new Map(); // client request id -> method (to cache list replies)

const RETRY_MS = Math.max(10, Number(process.env.MCP_BRIDGE_RETRY_MS) || 500);
const INIT_ATTEMPTS = Math.max(1, Number(process.env.MCP_BRIDGE_INIT_ATTEMPTS) || 4);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OFFLINE_CODE = -32010;
const OFFLINE_HINT =
  'Open the app on your phone and keep the screen on; turn on Settings > AI agent connection. ' +
  '/ 휴대폰에서 앱을 열어 화면을 켜 두세요. 설정 > AI 에이전트 연결에서 연결을 켜세요.';

// ---------------------------------------------------------------- on-disk cache (per URL)
const LIST_FIELDS = { 'tools/list': 'tools', 'prompts/list': 'prompts', 'resources/list': 'resources', 'resources/templates/list': 'resourceTemplates' };
const cacheFile = (() => {
  const dir = process.env.MCP_BRIDGE_CACHE_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'mcp-gateway-bridge');
  return path.join(dir, `${crypto.createHash('sha256').update(url).digest('hex').slice(0, 16)}.json`);
})();
let cache = {};
try {
  cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {};
} catch {
  /* no cache yet */
}
function saveCache() {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cacheFile, JSON.stringify(cache), { mode: 0o600 });
  } catch (e) {
    if (process.env.MCP_BRIDGE_DEBUG) log(`cache not saved: ${e.message}`);
  }
}

/** Errors worth retrying: network failures, 5xx, 429. Auth/config problems (4xx) are not. */
class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
const transient = (e) => !(e instanceof HttpError) || e.status === 429 || e.status >= 500;

function withListChanged(caps) {
  const c = { ...(caps || {}) };
  c.tools = { ...(c.tools || {}), listChanged: true };
  for (const k of ['prompts', 'resources']) if (c[k] && typeof c[k] === 'object') c[k] = { ...c[k], listChanged: true };
  return c;
}

/** Tells the client to re-fetch lists (after the gateway came back or a stream gap). */
function announceListChanged() {
  if (!initializedSent) return;
  out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  const caps = cache.initialize?.capabilities || {};
  if (caps.prompts) out({ jsonrpc: '2.0', method: 'notifications/prompts/list_changed' });
  if (caps.resources) out({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
}

function headers(extra = {}) {
  const h = {
    authorization: `Bearer ${key}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    ...extra,
  };
  for (const [k, v] of Object.entries(h)) if (v === undefined) delete h[k];
  if (sessionId) h['mcp-session-id'] = sessionId;
  if (protocolVersion) h['mcp-protocol-version'] = protocolVersion;
  return h;
}

/** Reads an SSE body and calls onMessage for every JSON `data:` payload. */
async function readSse(body, onMessage) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const event = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = event
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) {
        try {
          onMessage(JSON.parse(data));
        } catch {
          /* ignore malformed event */
        }
      }
    }
  }
}

function deliver(msg) {
  if (Array.isArray(msg)) return msg.forEach(deliver);
  if (msg && msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
    const method = pendingMethods.get(msg.id);
    pendingMethods.delete(msg.id);
    const field = LIST_FIELDS[method];
    if (field && Array.isArray(msg.result?.[field]) && !msg.result.nextCursor) {
      cache.lists = { ...(cache.lists || {}), [method]: msg.result[field] };
      saveCache();
    }
    if (msg.error?.code === OFFLINE_CODE && !String(msg.error.message).includes('휴대폰')) {
      // The gateway's message already carries the English hint; add the Korean one (or both).
      const hint = msg.error.data?.hintKo ?? OFFLINE_HINT;
      msg = { ...msg, error: { ...msg.error, message: `${msg.error.message} / ${hint}` } };
    }
  }
  out(msg);
}

async function post(msg, { replay = false } = {}) {
  const res = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(msg) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;

  if (res.status === 404 && sessionId && !replay && msg?.method !== 'initialize') {
    log('session expired on the gateway; re-initializing');
    await reinitialize();
    return post(msg, { replay: true });
  }
  if (res.status === 202 || res.status === 204) return;
  const type = res.headers.get('content-type') || '';
  if (!res.ok) {
    // HTTP-level failures (401 bad key, 429 rate limit, 503 disabled…) carry a JSON-RPC error
    // with id null; hand it back on the caller's request id so the client sees it.
    let detail = `HTTP ${res.status}`;
    try {
      const body = type.includes('json') ? await res.json() : null;
      if (body?.error?.message) detail = `${body.error.message} (HTTP ${res.status})`;
    } catch {
      /* keep the status text */
    }
    throw new HttpError(detail, res.status);
  }
  if (type.includes('text/event-stream')) await readSse(res.body, deliver);
  else if (type.includes('json')) deliver(await res.json());
}

/**
 * Opens a gateway session with the client's initialize and returns the initialize result.
 * The client never sees this reply directly; it gets either it or a cached one from handle().
 */
async function openSession(req) {
  sessionId = null;
  protocolVersion = null;
  stopGetStream();
  const res = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(req), signal: AbortSignal.timeout(30_000) });
  const type = res.headers.get('content-type') || '';
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = type.includes('json') ? await res.json() : null;
      if (body?.error?.message) detail = `${body.error.message} (HTTP ${res.status})`;
    } catch {
      /* keep the status text */
    }
    throw new HttpError(detail, res.status);
  }
  let reply = null;
  const take = (m) => {
    if (Array.isArray(m)) return m.forEach(take);
    if (m?.id === req.id) reply = m;
    else deliver(m);
  };
  if (type.includes('text/event-stream')) await readSse(res.body, take);
  else take(await res.json());
  if (!reply) throw new Error('gateway sent no initialize reply');
  if (reply.error) throw new HttpError(reply.error.message, reply.error.code === -32001 ? 401 : 502);
  const sid = res.headers.get('mcp-session-id');
  if (!sid) throw new Error('gateway sent no session id');
  sessionId = sid;
  protocolVersion = reply.result?.protocolVersion ?? null;
  online = true;
  cache.initialize = { serverInfo: reply.result?.serverInfo, capabilities: reply.result?.capabilities, instructions: reply.result?.instructions };
  saveCache();
  if (initializedSent) {
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { replay: true });
    startGetStream();
  }
  return reply.result;
}

/** One shared attempt to (re)open the gateway session with the client's initialize. */
function connect() {
  connecting ??= openSession({ ...initRequest, id: `bridge-init-${Date.now()}` }).finally(() => {
    connecting = null;
  });
  return connecting;
}

/** Replays the client's initialize (+ initialized) to obtain a fresh session. */
async function reinitialize() {
  online = false;
  await connect();
  announceListChanged();
}

/** Lost the gateway: keep answering from the cache and retry in the background. */
function goOffline(why) {
  if (online) log(`gateway unavailable (${why}); retrying in the background`);
  online = false;
  sessionId = null;
  stopGetStream();
  reconnectLoop ??= (async () => {
    let delay = RETRY_MS;
    while (!online && !closing) {
      await sleep(delay);
      if (online || closing) break;
      try {
        await connect();
        log('gateway reachable again');
        announceListChanged();
        break;
      } catch (e) {
        if (!transient(e)) log(`reconnect failed: ${e.message}`);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  })().finally(() => {
    reconnectLoop = null;
  });
}

/** Replies the bridge can give without the gateway (cache), or null. */
function offlineReply(msg) {
  if (msg.method === 'ping') return {};
  const field = LIST_FIELDS[msg.method];
  if (field && !msg.params?.cursor) return { [field]: cache.lists?.[msg.method] ?? [] };
  return null;
}

function initializeResult(fromGateway) {
  const requested = initRequest?.params?.protocolVersion;
  const c = fromGateway ?? cache.initialize ?? {};
  return {
    protocolVersion: fromGateway?.protocolVersion ?? (typeof requested === 'string' ? requested : '2025-06-18'),
    capabilities: withListChanged(c.capabilities),
    serverInfo: c.serverInfo ?? { name: 'mcp-gateway-bridge', version: '0.0.0' },
    ...(c.instructions ? { instructions: c.instructions } : {}),
  };
}

function stopGetStream() {
  getStream?.abort();
  getStream = null;
}

/**
 * Long-lived GET stream for server-initiated requests/notifications (sampling, list_changed, …).
 * Reconnects when it drops; after a gap the client is told to re-fetch lists, since a
 * list_changed may have been missed.
 */
function startGetStream() {
  if (getStream || !sessionId || closing) return;
  const ctrl = new AbortController();
  getStream = ctrl;
  (async () => {
    let delay = RETRY_MS;
    let gap = false;
    while (!ctrl.signal.aborted && !closing) {
      try {
        const res = await fetch(url, { method: 'GET', headers: headers({ accept: 'text/event-stream', 'content-type': undefined }), signal: ctrl.signal });
        if (res.status === 405) return; // server does not offer a standalone stream
        if (res.status === 404) {
          // The gateway forgot the session (restart, idle expiry): open a new one.
          if (getStream === ctrl) getStream = null;
          reinitialize().catch((e) => goOffline(e.message));
          return;
        }
        if (res.ok && res.body) {
          delay = RETRY_MS;
          if (gap) announceListChanged();
          await readSse(res.body, deliver);
        }
      } catch {
        if (ctrl.signal.aborted) return;
      }
      gap = true;
      await sleep(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  })();
}

async function handleInitialize(msg) {
  initRequest = msg;
  let delay = RETRY_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await connect();
      return out({ jsonrpc: '2.0', id: msg.id, result: initializeResult(result) });
    } catch (e) {
      if (!transient(e)) {
        log(`initialize failed: ${e.message}`);
        return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `mcp-stdio-bridge: ${e.message}` } });
      }
      if (attempt >= INIT_ATTEMPTS) {
        log(`gateway unreachable (${e.message}); starting with the ${cache.initialize ? 'cached' : 'minimal'} handshake`);
        out({ jsonrpc: '2.0', id: msg.id, result: initializeResult(null) });
        return goOffline(e.message);
      }
      await sleep(delay);
      delay *= 2;
    }
  }
}

async function handle(msg) {
  if (msg?.method === 'initialize') return handleInitialize(msg);
  const isRequest = msg && msg.id !== undefined && typeof msg.method === 'string';
  if (msg?.method === 'notifications/initialized') {
    initializedSent = true;
    if (!online) return;
  }
  if (!online && initRequest) {
    // Try once right away (the gateway may be back), then fall back to the cache.
    try {
      await (connecting ?? connect());
      announceListChanged();
    } catch (e) {
      if (!transient(e)) log(`gateway rejected the bridge: ${e.message}`);
      goOffline(e.message);
      if (!isRequest) return;
      const result = offlineReply(msg);
      if (result) return out({ jsonrpc: '2.0', id: msg.id, result });
      return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `mcp-stdio-bridge: MCP Gateway unreachable (${e.message}); retrying in the background` } });
    }
  }
  if (isRequest) pendingMethods.set(msg.id, msg.method);
  try {
    await post(msg);
    if (msg?.method === 'notifications/initialized') startGetStream();
  } catch (e) {
    pendingMethods.delete(msg?.id);
    log(`request failed: ${e.message}`);
    if (transient(e) && !(e instanceof HttpError)) goOffline(e.message);
    if (!isRequest) return;
    const result = transient(e) && !(e instanceof HttpError) ? offlineReply(msg) : null;
    if (result) return out({ jsonrpc: '2.0', id: msg.id, result });
    out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `mcp-stdio-bridge: ${e.message}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    log('ignored a non-JSON line on stdin');
    return;
  }
  // Requests run concurrently; ordering of replies follows the server.
  void handle(msg);
});

async function shutdown() {
  if (closing) return;
  closing = true;
  stopGetStream();
  if (sessionId) {
    try {
      const res = await fetch(url, { method: 'DELETE', headers: headers({ 'content-type': undefined }), signal: AbortSignal.timeout(3000) });
      if (process.env.MCP_BRIDGE_DEBUG) log(`DELETE session -> HTTP ${res.status}`);
    } catch (e) {
      if (process.env.MCP_BRIDGE_DEBUG) log(`DELETE session failed: ${e.message}`);
    }
  }
  process.exit(0);
}
rl.on('close', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
