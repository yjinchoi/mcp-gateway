import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeApp, sleep, startGateway } from './helpers.js';
import type { Runtime } from '../src/app.js';
// The console's browser module (plain JS, no DOM) — the same code the page runs.
import { ACTIONS, ConsoleClient, HttpError, interpret, parseSse, sampleTripArgs, SAMPLE_TRIP } from '../console/mcp-client.js';

type Json = Record<string, any>;

let rt: Runtime;
let base: string;
let wsBase: string;

beforeAll(async () => {
  ({ rt, base, wsBase } = await startGateway({ reconnectGraceMs: 0 }));
});
afterAll(async () => {
  await rt.close();
});

function setup(slug: string, testConsole = true) {
  const s = rt.store.createServer({ slug, name: `Server ${slug}`, testConsole });
  return {
    serverId: s.id,
    appToken: rt.store.createAppToken(s.id, 'iPhone').token,
    key: rt.store.createApiKey({ label: `reviewer-${slug}`, allServers: false, serverIds: [s.id] }).token,
  };
}

const ok = (v: Json) => ({ content: [{ type: 'text', text: JSON.stringify(v) }], structuredContent: v });
const err = (code: string, message: string, extra: Json = {}) => {
  const v = { code, message, field: null, reason: null, ...extra };
  return { content: [{ type: 'text', text: JSON.stringify(v) }], structuredContent: v, isError: true };
};

/** A FlexTrip-like app: trips, places, undo and a read-only switch (write tools → ERR_READ_ONLY). */
function flexTrip(app: FakeApp) {
  const state = {
    readOnly: false,
    trips: [] as Json[],
    places: [] as Json[],
    history: [] as { label: string; undo: () => void }[],
    calls: [] as { name: string; args: Json }[],
  };
  const write = (name: string, fn: (a: Json) => Json) => (a: Json) => {
    state.calls.push({ name, args: a });
    if (state.readOnly) return err('ERR_READ_ONLY', 'FlexTrip is in read-only mode.', { reason: 'read_only' });
    return fn(a);
  };
  const read = (name: string, fn: (a: Json) => Json) => (a: Json) => {
    state.calls.push({ name, args: a });
    return fn(a);
  };
  app.extraTools = {
    app_info: read('app_info', () => ok({ app: 'FlexTrip', version: '1.2.0', readOnly: state.readOnly })),
    trips_list: read('trips_list', () =>
      ok({ items: state.trips.map((t) => ({ tripId: t.id, title: t.title, departureDate: t.departureDate, arrivalDate: t.arrivalDate })) }),
    ),
    trip_get: read('trip_get', (a) => {
      const t = state.trips.find((x) => x.id === a.tripId);
      return t ? ok({ trip: { tripId: t.id, title: t.title, departureDate: t.departureDate, arrivalDate: t.arrivalDate }, slots: [{}, {}, {}] }) : err('ERR_NOT_FOUND', 'no trip');
    }),
    places_edit: write('places_edit', (a) => {
      const same = state.places.find((p) => p.name === a.place?.name);
      if (same) return ok({ place: same, outcome: 'reused', txId: null });
      const p = { id: `place-${state.places.length + 1}`, name: a.place.name };
      state.places.push(p);
      state.history.push({ label: 'place.create', undo: () => state.places.splice(state.places.indexOf(p), 1) });
      return ok({ place: p, txId: `tx-${state.history.length}` });
    }),
    trip_edit: write('trip_edit', (a) => {
      if (a.action !== 'create') return err('ERR_VALIDATION', 'unsupported');
      const t = { id: `trip-${state.trips.length + 1}`, ...a };
      state.trips.unshift(t);
      state.history.push({ label: 'trip.create', undo: () => state.trips.splice(state.trips.indexOf(t), 1) });
      return ok({ trip: { tripId: t.id, title: t.title, departureDate: t.departureDate, arrivalDate: t.arrivalDate }, txId: `tx-${state.history.length}` });
    }),
    undo: write('undo', () => {
      const h = state.history.pop();
      if (!h) return err('ERR_NOTHING_TO_UNDO', 'nothing to undo');
      h.undo();
      return ok({ action: 'undo', command: h.label });
    }),
  };
  return state;
}

describe('test console page', () => {
  it('is served only for servers with the console on (404 otherwise), with a strict CSP', async () => {
    setup('console-on');
    setup('console-off', false);
    const s = setup('console-disabled');
    rt.store.updateServer(s.serverId, { enabled: false });
    rt.gw.invalidateServer(s.serverId);

    const on = await fetch(`${base}/console/console-on`);
    expect(on.status).toBe(200);
    expect(on.headers.get('content-type')).toMatch(/text\/html/);
    const csp = on.headers.get('content-security-policy')!;
    expect(csp).toMatch(/frame-ancestors 'none'/);
    expect(csp).toMatch(/script-src 'self'/);
    expect(csp).not.toMatch(/unsafe-inline/);
    expect(on.headers.get('x-frame-options')).toBe('DENY');
    expect(on.headers.get('cache-control')).toBe('no-store');
    const html = await on.text();
    expect(html).toContain('/console-assets/console.js');
    expect(html).not.toMatch(/mgw_key_[A-Za-z0-9]/);

    for (const slug of ['console-off', 'console-disabled', 'no-such-server']) {
      expect((await fetch(`${base}/console/${slug}`)).status).toBe(404);
      expect((await fetch(`${base}/console/${slug}/status`)).status).toBe(404);
    }

    for (const f of ['console.js', 'mcp-client.js', 'console.css']) expect((await fetch(`${base}/console-assets/${f}`)).status).toBe(200);
    expect((await fetch(`${base}/console-assets/..%2Fpackage.json`)).status).toBe(404);
  });

  it('logs in with the server API key only', async () => {
    const { key, appToken } = setup('console-login');
    const other = setup('console-other');
    const status = (k?: string) => new ConsoleClient({ base, slug: 'console-login', key: k ?? '' }).status();

    for (const bad of ['', 'mgw_key_wrong', other.key]) {
      const e = await status(bad).catch((x) => x);
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(401);
    }
    // The admin session cookie is not a login either.
    expect((await fetch(`${base}/console/console-login/status`, { headers: { cookie: 'mgw_session=x' } })).status).toBe(401);

    const s = await status(key);
    expect(s.server).toEqual({ slug: 'console-login', name: 'Server console-login' });
    expect(s.app.connected).toBe(false);
    expect(s.app.lastConnectedAt).toBeNull();

    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const s2 = await status(key);
    expect(s2.app.connected).toBe(true);
    expect(s2.app.device).toMatch(/FakeApp/);
    await app.close();
  });
});

describe('test console MCP session', () => {
  it('uses the normal MCP endpoint; the app sees the agent label "Test console"', async () => {
    const { key, appToken } = setup('console-mcp');
    const app = new FakeApp(wsBase, appToken);
    flexTrip(app);
    await app.connect();

    // A browser on the console page sends its own origin.
    const c = new ConsoleClient({ base, slug: 'console-mcp', key, headers: { origin: base } });
    const tools = await ACTIONS.tools(c);
    expect(interpret(tools.steps[0]!.response).ok).toBe(true);
    expect(tools.summary).toContain('trips_list');
    expect(app.openLabels).toContain('Test console');
    expect(rt.gw.listSessions().find((s) => s.mcpSessionId === c.sessionId)?.agentLabel).toBe('Test console');

    // A plain agent (no Origin) keeps the key label.
    const agent = new ConsoleClient({ base, slug: 'console-mcp', key });
    await agent.request('tools/list');
    expect(app.openLabels).toContain('reviewer-console-mcp');

    // The key never appears in a URL; requests are logged like any agent's.
    rt.log.flush();
    const rows = rt.db.prepare("SELECT method FROM traffic WHERE session_id = ? AND method = 'tools/list'").all(c.sessionId) as Json[];
    expect(rows.length).toBe(1);
    await c.close();
    await agent.close();
    await app.close();
  });

  it('rejects foreign origins and same-origin requests for servers without the console', async () => {
    const on = setup('console-origin');
    const off = setup('console-origin-off', false);
    const init = (slug: string, key: string, origin: string) =>
      new ConsoleClient({ base, slug, key, headers: { origin } }).connect().then(
        () => 200,
        (e: HttpError) => e.status,
      );
    expect(await init('console-origin', on.key, 'https://evil.example')).toBe(403);
    expect(await init('console-origin-off', off.key, base)).toBe(403);
    expect(await init('console-origin', on.key, base)).toBe(200);
    // The console still needs the key.
    expect(await init('console-origin', 'mgw_key_nope', base)).toBe(401);
  });

  it('buttons: app info, list trips, sample trip, show first trip, undo — against the app', async () => {
    const { key, appToken } = setup('console-buttons');
    const app = new FakeApp(wsBase, appToken);
    const state = flexTrip(app);
    await app.connect();
    const c = new ConsoleClient({ base, slug: 'console-buttons', key, headers: { origin: base } });

    const info = await ACTIONS.appInfo(c);
    expect(interpret(info.steps[0]!.response).ok).toBe(true);
    expect(info.summary).toContain('app: FlexTrip');

    const empty = await ACTIONS.firstTrip(c);
    expect(empty.empty).toBe(true);

    const today = new Date(2026, 11, 3);
    const sample = await ACTIONS.sample(c, today);
    expect(sample.steps.map((s: Json) => s.request.params.name)).toEqual(['places_edit', 'trip_edit']);
    expect(interpret(sample.steps[1].response).ok).toBe(true);
    expect(state.trips).toHaveLength(1);
    expect(state.trips[0]).toMatchObject({
      title: 'Review sample trip',
      departureDate: '2027-01-02',
      arrivalDate: '2027-01-04',
      departurePlaceId: 'place-1',
      arrivalPlaceId: 'place-1',
    });
    expect(sample.summary[0]).toBe('Review sample trip (2027-01-02 → 2027-01-04)');

    const list = await ACTIONS.trips(c);
    expect(list.summary).toEqual(['1 trips', 'Review sample trip (2027-01-02 → 2027-01-04)']);

    const first = await ACTIONS.firstTrip(c);
    expect(first.steps[1].request.params).toEqual({ name: 'trip_get', arguments: { tripId: 'trip-1' } });
    expect(first.summary).toContain('3 slots');

    // A second sample reuses the place.
    await ACTIONS.sample(c, today);
    expect(state.places).toHaveLength(1);
    expect(state.trips).toHaveLength(2);

    const undo = await ACTIONS.undo(c);
    expect(undo.summary).toEqual(['Undone: trip.create']);
    expect(state.trips).toHaveLength(1);

    // Advanced: any exposed tool with JSON arguments.
    expect(await c.toolNames()).toContain('trip_get');
    const adv = await c.callTool('trip_get', { tripId: 'nope' });
    expect(interpret(adv.response)).toMatchObject({ kind: 'toolError', code: 'ERR_NOT_FOUND' });
    expect(adv.ms).toBeGreaterThanOrEqual(0);

    await c.close();
    await app.close();
  });

  it('shows ERR_READ_ONLY for write buttons when the app is read-only', async () => {
    const { key, appToken } = setup('console-ro');
    const app = new FakeApp(wsBase, appToken);
    const state = flexTrip(app);
    state.readOnly = true;
    await app.connect();
    const c = new ConsoleClient({ base, slug: 'console-ro', key, headers: { origin: base } });

    const sample = await ACTIONS.sample(c);
    expect(sample.steps).toHaveLength(1); // stops after the refused place
    expect(interpret(sample.steps[0].response)).toMatchObject({ kind: 'readOnly', code: 'ERR_READ_ONLY', ok: false });
    const undo = await ACTIONS.undo(c);
    expect(interpret(undo.steps[0].response).kind).toBe('readOnly');
    expect(state.trips).toHaveLength(0);
    // Reading still works.
    expect(interpret((await ACTIONS.trips(c)).steps[0].response).ok).toBe(true);
    await c.close();
    await app.close();
  });

  it('shows -32010 (app offline) at once when the app is not connected', async () => {
    const { key } = setup('console-offline');
    const c = new ConsoleClient({ base, slug: 'console-offline', key, headers: { origin: base } });
    const started = Date.now();
    const r = await ACTIONS.trips(c);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(interpret(r.steps[0].response)).toMatchObject({ kind: 'offline', code: -32010 });
    await c.close();
  });

  it('re-initializes once when the session is gone', async () => {
    const { key, appToken } = setup('console-expire');
    const app = new FakeApp(wsBase, appToken);
    flexTrip(app);
    await app.connect();
    const c = new ConsoleClient({ base, slug: 'console-expire', key, headers: { origin: base } });
    await c.request('tools/list');
    const old = c.sessionId;
    await rt.gw.getSession(old!)!.transport.close();
    await sleep(50);
    const r = await ACTIONS.trips(c);
    expect(interpret(r.steps[0].response).ok).toBe(true);
    expect(c.sessionId).not.toBe(old);
    await c.close();
    await app.close();
  });
});

describe('console client helpers', () => {
  it('parses SSE bodies and builds the sample trip dates in local time', () => {
    expect(parseSse('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n: ping\n\n')).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
    const a = sampleTripArgs('p', new Date(2026, 1, 27)); // Feb 27 + 30 days = Mar 29
    expect(a).toMatchObject({ departureDate: '2026-03-29', arrivalDate: '2026-03-31', title: SAMPLE_TRIP.title });
  });
});
