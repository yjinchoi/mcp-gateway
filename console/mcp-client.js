// Test console: MCP client and predefined actions. No DOM here, so tests can import it in Node.
//
// The console is an ordinary MCP client: Streamable HTTP on /mcp/<slug> with
// `Authorization: Bearer <API key>` — the same path, key checks and logs as a real AI agent.

export const PROTOCOL_VERSION = '2025-06-18';
export const CLIENT_INFO = { name: 'mcp-gateway-test-console', version: '1.0.0' };

/** Fixed example for "Create a sample 3-day trip". */
export const SAMPLE_TRIP = {
  title: 'Review sample trip',
  place: { name: 'Paris', lat: 48.8566, lng: 2.3522 },
  startInDays: 30,
  days: 3,
};

export class HttpError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}${body?.error?.message ? `: ${body.error.message}` : ''}`);
    this.status = status;
    this.body = body;
  }
}

/** Parses an SSE body and returns the JSON-RPC messages it carried. */
export function parseSse(text) {
  const out = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      /* ignore non-JSON events */
    }
  }
  return out;
}

export class ConsoleClient {
  /**
   * @param {{ base?: string, slug: string, key: string, fetch?: typeof fetch, headers?: Record<string,string> }} opts
   * `base` defaults to the page origin; `headers` is for tests (e.g. the Origin a browser sends).
   */
  constructor({ base = '', slug, key, fetch: f = globalThis.fetch.bind(globalThis), headers = {} }) {
    this.base = base;
    this.slug = slug;
    this.key = key;
    this.fetch = f;
    this.extra = headers;
    this.sessionId = null;
    this.protocolVersion = null;
    this.seq = 0;
    this.tools = null;
  }

  get mcpUrl() {
    return `${this.base}/mcp/${encodeURIComponent(this.slug)}`;
  }

  headers(extra = {}) {
    const h = { authorization: `Bearer ${this.key}`, ...this.extra, ...extra };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) h['mcp-protocol-version'] = this.protocolVersion;
    return h;
  }

  /** Login check and app presence (GET /console/<slug>/status). */
  async status() {
    const res = await this.fetch(`${this.base}/console/${encodeURIComponent(this.slug)}/status`, { headers: this.headers(), cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new HttpError(res.status, body);
    return body;
  }

  async post(message) {
    const res = await this.fetch(this.mcpUrl, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' }),
      body: JSON.stringify(message),
      cache: 'no-store',
    });
    if (res.status === 202) return { res, messages: [] };
    const type = res.headers.get('content-type') ?? '';
    const text = await res.text();
    let messages = [];
    if (type.includes('text/event-stream')) messages = parseSse(text);
    else if (text) {
      try {
        const v = JSON.parse(text);
        messages = Array.isArray(v) ? v : [v];
      } catch {
        messages = [];
      }
    }
    return { res, messages };
  }

  async connect() {
    this.sessionId = null;
    this.protocolVersion = null;
    const id = `init-${++this.seq}`;
    const { res, messages } = await this.post({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    });
    const msg = messages.find((m) => m.id === id);
    if (!res.ok || !msg || msg.error) throw new HttpError(res.status, msg ?? messages[0] ?? null);
    this.sessionId = res.headers.get('mcp-session-id');
    this.protocolVersion = msg.result?.protocolVersion ?? PROTOCOL_VERSION;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return msg.result;
  }

  /**
   * Sends one JSON-RPC request (connecting first if needed) and returns
   * { request, response, ms }. `response` is the JSON-RPC response message.
   */
  async request(method, params = {}) {
    if (!this.sessionId) await this.connect();
    const request = { jsonrpc: '2.0', id: ++this.seq, method, params };
    const started = Date.now();
    let { res, messages } = await this.post(request);
    if (res.status === 404 && this.sessionId) {
      // Session expired (idle timeout, gateway restart): start a new one and retry once.
      await this.connect();
      ({ res, messages } = await this.post(request));
    }
    const response = messages.find((m) => m.id === request.id) ?? messages.find((m) => 'error' in m) ?? null;
    if (!response) throw new HttpError(res.status, null);
    if (method === 'tools/list' && Array.isArray(response.result?.tools)) this.tools = response.result.tools;
    return { request, response, ms: Date.now() - started };
  }

  callTool(name, args = {}) {
    return this.request('tools/call', { name, arguments: args });
  }

  /** Tool names the app exposes (tools/list, cached). */
  async toolNames() {
    if (!this.tools) await this.request('tools/list', {});
    return (this.tools ?? []).map((t) => t.name);
  }

  async close() {
    if (!this.sessionId) return;
    try {
      await this.fetch(this.mcpUrl, { method: 'DELETE', headers: this.headers() });
    } catch {
      /* best effort */
    }
    this.sessionId = null;
  }
}

/** structuredContent of a tool result, else the JSON in its first text block. */
export function toolPayload(response) {
  const r = response?.result;
  if (!r) return null;
  if (r.structuredContent && typeof r.structuredContent === 'object') return r.structuredContent;
  const text = Array.isArray(r.content) ? r.content.find((c) => c?.type === 'text')?.text : undefined;
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

/**
 * Classifies a JSON-RPC response for the result panel:
 * ok | readOnly (ERR_READ_ONLY) | offline (-32010) | toolError (isError) | rpcError.
 */
export function interpret(response) {
  if (!response) return { kind: 'rpcError', ok: false, code: null, message: 'No response' };
  if (response.error) {
    const { code, message } = response.error;
    return { kind: code === -32010 ? 'offline' : 'rpcError', ok: false, code, message };
  }
  const payload = toolPayload(response);
  if (response.result?.isError) {
    const code = typeof payload?.code === 'string' ? payload.code : null;
    const text = JSON.stringify(response.result);
    const readOnly = code === 'ERR_READ_ONLY' || text.includes('ERR_READ_ONLY');
    return { kind: readOnly ? 'readOnly' : 'toolError', ok: false, code: readOnly ? 'ERR_READ_ONLY' : code, message: payload?.message ?? payload?.text ?? '' };
  }
  return { kind: 'ok', ok: true, code: null, message: '' };
}

const pad = (n) => String(n).padStart(2, '0');
export function localDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** trip_edit create arguments for the sample trip (today + 30 days, 3 days). */
export function sampleTripArgs(placeId, today = new Date()) {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() + SAMPLE_TRIP.startInDays);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + SAMPLE_TRIP.days - 1);
  return {
    action: 'create',
    title: SAMPLE_TRIP.title,
    departureDate: localDate(start),
    arrivalDate: localDate(end),
    departurePlaceId: placeId,
    arrivalPlaceId: placeId,
    travelers: 2,
  };
}

/**
 * Predefined actions. Each returns { steps: [{ request, response, ms }], summary: string[] }.
 * The last step decides the status shown; any failing step stops the action.
 */
export const ACTIONS = {
  async tools(c) {
    const step = await c.request('tools/list', {});
    const tools = step.response.result?.tools ?? [];
    return { steps: [step], summary: [`${tools.length} tools`, ...tools.map((t) => t.name + (t.title ? ` — ${t.title}` : ''))] };
  },

  async appInfo(c) {
    const step = await c.callTool('app_info', {});
    return { steps: [step], summary: scalarSummary(toolPayload(step.response)) };
  },

  async trips(c) {
    const step = await c.callTool('trips_list', {});
    const items = toolPayload(step.response)?.items ?? [];
    return { steps: [step], summary: [`${items.length} trips`, ...items.map(tripLine)] };
  },

  async firstTrip(c) {
    const list = await c.callTool('trips_list', {});
    if (!interpret(list.response).ok) return { steps: [list], summary: [] };
    const first = (toolPayload(list.response)?.items ?? [])[0];
    if (!first) return { steps: [list], summary: ['No trips yet. Create the sample trip first.'], empty: true };
    const step = await c.callTool('trip_get', { tripId: first.tripId ?? first.id });
    const trip = toolPayload(step.response) ?? {};
    const t = trip.trip ?? trip;
    const slots = Array.isArray(trip.slots) ? trip.slots.length : Array.isArray(t.slots) ? t.slots.length : null;
    return {
      steps: [list, step],
      summary: [tripLine({ ...first, ...t }), ...(slots != null ? [`${slots} slots`] : [])],
    };
  },

  async sample(c, today = new Date()) {
    const place = await c.callTool('places_edit', {
      action: 'create',
      place: { ...SAMPLE_TRIP.place },
      onDuplicate: 'reuse',
    });
    const pr = interpret(place.response);
    const pp = toolPayload(place.response);
    const placeId = pr.ok ? (pp?.place?.id ?? pp?.placeId) : pr.code === 'ERR_ALREADY_EXISTS' ? pp?.params?.existing?.id : undefined;
    if (!placeId) return { steps: [place], summary: [] };
    const trip = await c.callTool('trip_edit', sampleTripArgs(placeId, today));
    const tp = toolPayload(trip.response);
    const t = tp?.trip ?? tp ?? {};
    return {
      steps: [place, trip],
      summary: interpret(trip.response).ok ? [tripLine({ title: SAMPLE_TRIP.title, ...t })] : [],
    };
  },

  async undo(c) {
    const step = await c.callTool('undo', { action: 'undo' });
    const p = toolPayload(step.response);
    return { steps: [step], summary: p?.command ? [`Undone: ${p.command}`] : [] };
  },
};

function tripLine(t) {
  const dates = t.departureDate ? ` (${t.departureDate}${t.arrivalDate ? ` → ${t.arrivalDate}` : ''})` : '';
  return `${t.title ?? '(untitled)'}${dates}`;
}

function scalarSummary(obj) {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj)
    .filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
    .slice(0, 12)
    .map(([k, v]) => `${k}: ${v}`);
}
