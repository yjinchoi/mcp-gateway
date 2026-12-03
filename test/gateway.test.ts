import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { FakeApp, connectAgent, startGateway, waitFor, sleep } from './helpers.js';
import type { Runtime } from '../src/app.js';

let rt: Runtime;
let base: string;
let wsBase: string;
let serverId: string;
let appToken: string;
let key: string;
let otherKey: string;

beforeAll(async () => {
  ({ rt, base, wsBase } = await startGateway());
  const s = rt.store.createServer({ slug: 'notes', name: 'Notes App', requestTimeoutMs: 1500 });
  serverId = s.id;
  rt.store.createServer({ slug: 'other', name: 'Other' });
  appToken = rt.store.createAppToken(s.id, 'test iPhone').token;
  key = rt.store.createApiKey({ label: 'agent', allServers: false, serverIds: [s.id] }).token;
  otherKey = rt.store.createApiKey({ label: 'other agent', allServers: false, serverIds: [rt.store.getServerBySlug('other')!.id] }).token;
});

afterAll(async () => {
  await rt.close();
});

describe('MCP relay', () => {
  it('rejects agents without a valid, scoped key', async () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } };
    const post = (auth?: string, slug = 'notes') =>
      fetch(`${base}/mcp/${slug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify(init),
      });
    expect((await post()).status).toBe(401);
    expect((await post('Bearer mgw_key_bogus')).status).toBe(401);
    expect((await post(`Bearer ${otherKey}`)).status).toBe(401); // key not scoped to "notes"
    expect((await post(`Bearer ${key}`, 'does-not-exist')).status).toBe(401); // no slug enumeration
    const r = await fetch(`${base}/mcp/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', authorization: `Bearer ${key}` },
      body: JSON.stringify(init),
    });
    expect(r.status).toBe(403);
  });

  it('rejects app tunnels without a valid token', async () => {
    await expect(new FakeApp(wsBase, 'mgw_app_wrong').connect()).rejects.toThrow('401');
  });

  it('initializes without the app but fails tool calls at once with -32010', async () => {
    const { client } = await connectAgent(base, 'notes', key);
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(/not connected/);
    await client.close();
  });

  it('relays initialize, tools/list and tools/call to the app', async () => {
    const app = new FakeApp(wsBase, appToken);
    const welcome = await app.connect();
    expect(welcome.server.slug).toBe('notes');
    const { client, transport } = await connectAgent(base, 'notes', key);
    expect(client.getServerVersion()?.name).toBe('fake-app');
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain('echo');
    const res = await client.callTool({ name: 'echo', arguments: { hello: 'world', password: 'hunter2' } });
    expect((res.content as { text: string }[])[0]!.text).toBe('{"hello":"world","password":"hunter2"}');

    // Logged, with secrets redacted and tool name extracted.
    rt.log.flush();
    const row = rt.db.prepare("SELECT * FROM traffic WHERE tool = 'echo' AND connection_id IS NOT NULL").get() as Record<string, unknown>;
    expect(row.status).toBe('ok');
    expect(row.request_body).toContain('[REDACTED]');
    expect(row.request_body).not.toContain('hunter2');
    // Handshake + tool cache persisted for the UI.
    expect(rt.store.getServer(serverId)!.tools!.length).toBe(5);

    await transport.terminateSession();
    await client.close();
    await waitFor(() => app.sessions.size === 0);
    await app.close();
  });

  it('marks tool results with isError as errors in the log', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client } = await connectAgent(base, 'notes', key);
    const r = await client.callTool({ name: 'fail', arguments: {} });
    expect(r.isError).toBe(true);
    rt.log.flush();
    const row = rt.db.prepare("SELECT status FROM traffic WHERE tool = 'fail'").get() as { status: string };
    expect(row.status).toBe('error');
    await client.close();
    await app.close();
  });

  it('times out requests the app never answers and cancels them on the app', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client } = await connectAgent(base, 'notes', key);
    await expect(client.callTool({ name: 'slow', arguments: {} })).rejects.toThrow(/Timed out waiting for the app/);
    await waitFor(() => app.frames.some((f) => f.message?.method === 'notifications/cancelled'));
    await client.close();
    await app.close();
  });

  it('forwards progress notifications and app→agent requests (sampling)', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client } = await connectAgent(base, 'notes', key, { sampling: {} });
    const progress: number[] = [];
    const r = await client.callTool({ name: 'progress', arguments: {} }, undefined, { onprogress: (p) => progress.push(p.progress) });
    expect((r.content as { text: string }[])[0]!.text).toBe('done');
    expect(progress).toEqual([1, 2]);

    client.setRequestHandler(CreateMessageRequestSchema, async () => ({
      role: 'assistant',
      model: 'test',
      content: { type: 'text', text: 'pong' },
    }));
    const r2 = await client.callTool({ name: 'ask', arguments: {} });
    expect((r2.content as { text: string }[])[0]!.text).toBe('agent said: pong');
    await client.close();
    await app.close();
  });

  it('keeps the agent session alive across an app reconnect (initialize replay)', async () => {
    const app1 = new FakeApp(wsBase, appToken);
    await app1.connect();
    const { client } = await connectAgent(base, 'notes', key);
    await client.callTool({ name: 'echo', arguments: { n: 1 } });
    await app1.close();
    await sleep(50);

    const app2 = new FakeApp(wsBase, appToken);
    await app2.connect();
    const r = await client.callTool({ name: 'echo', arguments: { n: 2 } });
    expect((r.content as { text: string }[])[0]!.text).toBe('{"n":2}');
    expect(app2.initializeCount).toBe(1); // replayed by the gateway
    expect(app2.frames.some((f) => f.message?.method === 'notifications/initialized' && !app2.checkSessions.has(f.session))).toBe(true);
    await client.close();
    await app2.close();
  });

  it('fails in-flight requests when the app disconnects', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client } = await connectAgent(base, 'notes', key);
    const pending = client.callTool({ name: 'slow', arguments: {} });
    await waitFor(() => app.frames.some((f) => f.message?.params?.name === 'slow'));
    await app.close();
    await expect(pending).rejects.toThrow(/disconnected before responding/);
    await client.close();
  });

  it('does not let another key use an existing session id', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client, transport } = await connectAgent(base, 'notes', key);
    const sid = transport.sessionId!;
    const otherAllKey = rt.store.createApiKey({ label: 'all', allServers: true, serverIds: [] }).token;
    const r = await fetch(`${base}/mcp/notes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${otherAllKey}`,
        'mcp-session-id': sid,
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    expect(r.status).toBe(404);
    await client.close();
    await app.close();
  });

  it('disconnects apps and sessions when a server is disabled, and tokens on revoke', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client } = await connectAgent(base, 'notes', key);
    rt.store.updateServer(serverId, { enabled: false });
    rt.gw.invalidateServer(serverId);
    await waitFor(() => app.ws.readyState === app.ws.CLOSED);
    await waitFor(() => rt.gw.listSessions().length === 0);
    await expect(new FakeApp(wsBase, appToken).connect()).rejects.toThrow('403');
    rt.store.updateServer(serverId, { enabled: true });
    rt.gw.invalidateServer(serverId);
    await client.close().catch(() => undefined);

    const t = rt.store.createAppToken(serverId, 'temp');
    const app2 = new FakeApp(wsBase, t.token);
    await app2.connect();
    rt.store.revokeAppToken(serverId, t.row.id);
    rt.gw.disconnectToken(t.row.id, 'revoked');
    await waitFor(() => app2.ws.readyState === app2.ws.CLOSED);
    await expect(new FakeApp(wsBase, t.token).connect()).rejects.toThrow('401');
  });

  it('isolates concurrent sessions that use the same JSON-RPC ids', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const a = await connectAgent(base, 'notes', key);
    const b = await connectAgent(base, 'notes', key);
    const [ra, rb] = await Promise.all([
      a.client.callTool({ name: 'echo', arguments: { who: 'a' } }),
      b.client.callTool({ name: 'echo', arguments: { who: 'b' } }),
    ]);
    expect((ra.content as { text: string }[])[0]!.text).toBe('{"who":"a"}');
    expect((rb.content as { text: string }[])[0]!.text).toBe('{"who":"b"}');
    await a.client.close();
    await b.client.close();
    await app.close();
  });

  it('ends the agent session when the app sends close, and reports unknown sessions', async () => {
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client, transport } = await connectAgent(base, 'notes', key);
    const sid = [...app.sessions][0]!;
    app.send({ type: 'close', session: sid });
    await waitFor(() => !rt.gw.getSession(transport.sessionId!));
    await expect(client.listTools()).rejects.toThrow();
    app.send({ type: 'message', session: 'nope', message: { jsonrpc: '2.0', method: 'x' } });
    await waitFor(() => app.frames.some((f) => f.type === 'error' && /unknown session/.test(f.message)));
    app.ws.send('not json');
    await waitFor(() => app.frames.some((f) => f.type === 'error' && /not valid JSON/.test(f.message)));
    expect(app.ws.readyState).toBe(app.ws.OPEN);
    await client.close().catch(() => undefined);
    await app.close();
  });

  it('enforces the per-key rate limit', async () => {
    const limited = rt.store.createApiKey({ label: 'limited', allServers: true, serverIds: [], rateLimitPerMin: 2 }).token;
    const post = () =>
      fetch(`${base}/mcp/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${limited}` },
        body: '{}',
      });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await post()).status);
    expect(codes[2]).toBe(429);
  });
});
