import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { FakeApp, connectAgent, hasAgentStream, sleep, startGateway, waitFor } from './helpers.js';
import type { Runtime } from '../src/app.js';

const GRACE_MS = 600;

let rt: Runtime;
let base: string;
let wsBase: string;

beforeAll(async () => {
  ({ rt, base, wsBase } = await startGateway({ reconnectGraceMs: GRACE_MS }));
  await sleep(GRACE_MS + 50); // past the post-startup grace period
});
afterAll(async () => {
  await rt.close();
});

function setup(slug: string, waitForDeviceMs: number | null = 5000) {
  const s = rt.store.createServer({ slug, name: `Server ${slug}`, waitForDeviceMs });
  return {
    serverId: s.id,
    appToken: rt.store.createAppToken(s.id, 'iPhone').token,
    key: rt.store.createApiKey({ label: `agent-${slug}`, allServers: false, serverIds: [s.id] }).token,
  };
}

async function callError(p: Promise<unknown>): Promise<McpError> {
  try {
    await p;
  } catch (e) {
    return e as McpError;
  }
  throw new Error('expected the call to fail');
}

describe('app offline', () => {
  it('never-connected app: minimal initialize, empty tools, immediate -32010 with a hint', async () => {
    const { key } = setup('never', 5000);
    const { client } = await connectAgent(base, 'never', key);
    expect(client.getServerVersion()?.name).toBe('Server never');
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
    expect((await client.listTools()).tools).toEqual([]);

    const started = Date.now();
    const err = await callError(client.callTool({ name: 'echo', arguments: {} }));
    expect(Date.now() - started).toBeLessThan(1000); // no waitForDeviceMs wait: the app is not reconnecting
    expect(err.code).toBe(-32010);
    expect(err.message).toMatch(/never connected/);
    const data = err.data as Record<string, unknown>;
    expect(data.lastConnectedAt).toBeNull();
    expect(data.hintKo).toMatch(/AI 에이전트 연결/);
    expect(await client.ping()).toEqual({});
    await client.close();
  });

  it('answers initialize and lists from the last app handshake, then picks the app up again with list_changed', async () => {
    const { key, appToken } = setup('cached', 5000);
    const app1 = new FakeApp(wsBase, appToken);
    await app1.connect();
    const online = await connectAgent(base, 'cached', key);
    await online.client.listTools(); // cached by the gateway
    await online.client.close();
    await app1.close();
    await sleep(GRACE_MS + 50); // the app is gone, not reconnecting

    // Claude Desktop starting while the app is off.
    const { client, transport } = await connectAgent(base, 'cached', key);
    expect(client.getServerVersion()?.name).toBe('fake-app');
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('echo');

    const started = Date.now();
    const err = await callError(client.callTool({ name: 'echo', arguments: {} }));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(err.code).toBe(-32010);
    const data = err.data as Record<string, string>;
    expect(Date.parse(data.lastConnectedAt!)).toBeGreaterThan(0);
    expect(data.lastDisconnectReason).toMatch(/code/);
    expect(err.message).toContain(data.lastConnectedAt);

    // The app comes back: the agent is told to re-fetch tools, and calls work without reconnecting.
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changed++);
    await waitFor(() => hasAgentStream(rt, transport.sessionId));
    const app2 = new FakeApp(wsBase, appToken);
    await app2.connect();
    await waitFor(() => changed > 0);
    const r = await client.callTool({ name: 'echo', arguments: { back: true } });
    expect((r.content as { text: string }[])[0]!.text).toBe('{"back":true}');
    expect(app2.initializeCount).toBe(1); // the client's initialize, replayed by the gateway
    await client.close();
    await app2.close();
  });

  it('sends list_changed to other sessions when the app returns a different tool list', async () => {
    const { key, appToken } = setup('update', null);
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const a = await connectAgent(base, 'update', key);
    const b = await connectAgent(base, 'update', key);
    await a.client.listTools();
    let changedA = 0;
    let changedB = 0;
    a.client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changedA++);
    b.client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changedB++);
    await waitFor(() => hasAgentStream(rt, b.transport.sessionId) && hasAgentStream(rt, a.transport.sessionId));
    changedA = changedB = 0; // ignore the reconnect announcement after hello

    await a.client.listTools(); // unchanged → nothing sent
    await sleep(100);
    expect(changedB).toBe(0);

    app.toolNames = ['echo', 'transport_edit'];
    expect((await a.client.listTools()).tools.map((t) => t.name)).toEqual(['echo', 'transport_edit']);
    await waitFor(() => changedB > 0);
    expect(changedA).toBe(0);
    expect(rt.store.getServerBySlug('update')!.tools!.length).toBe(2);
    await a.client.close();
    await b.client.close();
    await app.close();
  });

  it('waits briefly only while the app is reconnecting', async () => {
    const { key, appToken } = setup('blip', 3000);
    const app1 = new FakeApp(wsBase, appToken);
    await app1.connect();
    const { client } = await connectAgent(base, 'blip', key);
    await app1.close();
    await sleep(20);
    const pending = client.callTool({ name: 'echo', arguments: { n: 1 } });
    await sleep(300);
    const app2 = new FakeApp(wsBase, appToken);
    await app2.connect();
    const r = await pending;
    expect((r.content as { text: string }[])[0]!.text).toBe('{"n":1}');
    await client.close();
    await app2.close();
  });

  it('caps a legacy waitForDeviceMs of 120 s at 10 s', () => {
    const { serverId } = setup('legacy', null);
    rt.db.prepare('UPDATE servers SET wait_for_device_ms = 120000 WHERE id = ?').run(serverId);
    expect(rt.store.getServer(serverId)!.waitForDeviceMs).toBe(10_000);
  });
});
