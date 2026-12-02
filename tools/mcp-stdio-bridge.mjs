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
 * a background GET stream for server-initiated messages; transparent re-initialize when the
 * gateway reports the session as gone (HTTP 404); DELETE of the session on exit.
 * Requires Node.js 18+. Logs go to stderr.
 */
import readline from 'node:readline';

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
  if (Array.isArray(msg)) msg.forEach(deliver);
  else {
    if (msg && msg.id === initRequest?.id && msg.result?.protocolVersion) protocolVersion = msg.result.protocolVersion;
    out(msg);
  }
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
    throw new Error(detail);
  }
  if (type.includes('text/event-stream')) await readSse(res.body, deliver);
  else if (type.includes('json')) deliver(await res.json());
}

/** Replays the client's initialize (+ initialized) to obtain a fresh session, swallowing the reply. */
async function reinitialize() {
  sessionId = null;
  protocolVersion = null;
  stopGetStream();
  const req = { ...initRequest, id: `bridge-reinit-${Date.now()}` };
  const res = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(req) });
  const sid = res.headers.get('mcp-session-id');
  if (!res.ok || !sid) throw new Error(`re-initialize failed: HTTP ${res.status}`);
  sessionId = sid;
  const type = res.headers.get('content-type') || '';
  const take = (m) => {
    if (m?.result?.protocolVersion) protocolVersion = m.result.protocolVersion;
  };
  if (type.includes('text/event-stream')) await readSse(res.body, take);
  else take(await res.json());
  if (initializedSent) await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { replay: true });
  startGetStream();
}

function stopGetStream() {
  getStream?.abort();
  getStream = null;
}

/** Long-lived GET stream for server-initiated requests/notifications (sampling, list_changed, …). */
function startGetStream() {
  if (getStream || !sessionId || closing) return;
  const ctrl = new AbortController();
  getStream = ctrl;
  (async () => {
    let delay = 1000;
    while (!ctrl.signal.aborted && !closing) {
      try {
        const res = await fetch(url, { method: 'GET', headers: headers({ accept: 'text/event-stream', 'content-type': undefined }), signal: ctrl.signal });
        if (res.status === 405) return; // server does not offer a standalone stream
        if (res.ok && res.body) {
          delay = 1000;
          await readSse(res.body, deliver);
        } else if (res.status === 404) return; // session gone; the next POST re-initializes
      } catch {
        if (ctrl.signal.aborted) return;
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  })();
}

async function handle(msg) {
  if (msg?.method === 'initialize') initRequest = msg;
  try {
    await post(msg);
    if (msg?.method === 'notifications/initialized') {
      initializedSent = true;
      startGetStream();
    }
  } catch (e) {
    log(`request failed: ${e.message}`);
    if (msg && msg.id !== undefined && msg.method)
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
