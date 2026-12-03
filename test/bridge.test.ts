import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FakeApp, startGateway, waitFor } from './helpers.js';
import { hashToken } from '../src/lib/crypto.js';
import type { Runtime } from '../src/app.js';

let rt: Runtime;
let base: string;
let wsBase: string;
let key: string;
let app: FakeApp;
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgw-bridge-cache-'));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}
const INIT = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-sim', version: '1' } };

/** Drives tools/mcp-stdio-bridge.mjs over stdin/stdout like Claude Desktop does. */
class Bridge {
  proc: ChildProcessWithoutNullStreams;
  msgs: Record<string, any>[] = [];
  private buf = '';
  constructor(url: string, apiKey: string, env: Record<string, string> = {}) {
    this.proc = spawn(process.execPath, [path.resolve('tools/mcp-stdio-bridge.mjs'), url], {
      env: { ...process.env, MCP_GATEWAY_KEY: apiKey, MCP_BRIDGE_CACHE_DIR: cacheDir, ...env },
    });
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (line.trim()) this.msgs.push(JSON.parse(line));
      }
    });
  }
  send(m: unknown) {
    this.proc.stdin.write(JSON.stringify(m) + '\n');
  }
  async request(id: number, method: string, params: Record<string, unknown> = {}) {
    this.send({ jsonrpc: '2.0', id, method, params });
    return waitFor(() => this.msgs.find((m) => m.id === id), 10_000);
  }
  close() {
    this.proc.stdin.end();
    return new Promise((r) => this.proc.on('exit', r));
  }
}

beforeAll(async () => {
  ({ rt, base, wsBase } = await startGateway());
  const s = rt.store.createServer({ slug: 'bridge', name: 'Bridge' });
  key = rt.store.createApiKey({ label: 'desktop', allServers: false, serverIds: [s.id] }).token;
  app = new FakeApp(wsBase, rt.store.createAppToken(s.id, 'x').token);
  await app.connect();
});
afterAll(async () => {
  await app.close();
  await rt.close();
});

describe('mcp-stdio-bridge (Claude Desktop path)', () => {
  it('relays initialize, tools, progress and app→agent sampling over stdio', async () => {
    const b = new Bridge(`${base}/mcp/bridge`, key);
    const init = await b.request(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: { sampling: {} }, clientInfo: { name: 'desktop-sim', version: '1' } });
    expect(init.result.serverInfo.name).toBe('fake-app');
    b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const tools = await b.request(1, 'tools/list');
    expect(tools.result.tools.map((t: any) => t.name)).toContain('echo');
    const echo = await b.request(2, 'tools/call', { name: 'echo', arguments: { a: 1 } });
    expect(echo.result.content[0].text).toBe('{"a":1}');

    const prog = await b.request(3, 'tools/call', { name: 'progress', arguments: {}, _meta: { progressToken: 'p3' } });
    expect(prog.result.content[0].text).toBe('done');
    expect(b.msgs.filter((m) => m.method === 'notifications/progress').length).toBe(2);

    // The app asks the agent for a sampling result while handling the tool call.
    b.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ask', arguments: {} } });
    const samplingReq = await waitFor(() => b.msgs.find((m) => m.method === 'sampling/createMessage'), 10_000);
    b.send({ jsonrpc: '2.0', id: samplingReq.id, result: { role: 'assistant', model: 'x', content: { type: 'text', text: 'pong' } } });
    const ask = await waitFor(() => b.msgs.find((m) => m.id === 4), 10_000);
    expect(ask.result.content[0].text).toBe('agent said: pong');
    await b.close();
    // The bridge ends its gateway session on exit (DELETE).
    await waitFor(() => rt.gw.listSessions().length === 0);
  });

  it('accepts DELETE with an empty JSON body (Content-Type set by some clients)', async () => {
    const b = new Bridge(`${base}/mcp/bridge`, key);
    await b.request(0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    const sid = rt.gw.listSessions()[0]!.mcpSessionId!;
    const r = await fetch(`${base}/mcp/bridge`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' },
    });
    expect(r.status).toBe(200);
    await b.close();
  });

  it('re-initializes transparently when the gateway dropped the session', async () => {
    const b = new Bridge(`${base}/mcp/bridge`, key);
    await b.request(0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-sim', version: '1' } });
    b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await b.request(1, 'tools/list');
    for (const s of rt.gw.listSessions()) await s.transport.close(); // e.g. idle expiry or admin terminate
    const r = await b.request(2, 'tools/call', { name: 'echo', arguments: { again: true } });
    expect(r.result.content[0].text).toBe('{"again":true}');
    await b.close();
  });

  it('reports a clear error for a wrong key', async () => {
    const b = new Bridge(`${base}/mcp/bridge`, 'mgw_key_wrong');
    const r = await b.request(0, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    expect(r.error.message).toMatch(/Unauthorized|401/);
    await b.close();
  });

  it('passes -32010 through with the reconnect hint when the app is not connected', async () => {
    const s = rt.store.createServer({ slug: 'bridge-offline', name: 'Offline' });
    const k = rt.store.createApiKey({ label: 'd', allServers: false, serverIds: [s.id] }).token;
    const b = new Bridge(`${base}/mcp/bridge-offline`, k);
    const init = await b.request(0, 'initialize', INIT);
    expect(init.result.capabilities.tools.listChanged).toBe(true); // the gateway answers without the app
    b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const r = await b.request(1, 'tools/call', { name: 'echo', arguments: {} });
    expect(r.error.code).toBe(-32010);
    expect(r.error.message).toMatch(/never connected/);
    expect(r.error.message).toMatch(/휴대폰에서 앱을 열어/);
    expect(r.error.data.hintKo).toBeTruthy();
    await b.close();
  });

  it('starts while the gateway is down, then picks it up and announces list_changed', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/mcp/later`;
    const token = 'mgw_key_bridge_test_later_0123456789';
    const env = { MCP_BRIDGE_RETRY_MS: '50', MCP_BRIDGE_INIT_ATTEMPTS: '2' };

    const b = new Bridge(url, token, env);
    const started = Date.now();
    const init = await b.request(0, 'initialize', INIT);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(init.result.serverInfo.name).toBe('mcp-gateway-bridge'); // nothing cached yet: minimal handshake
    expect(init.result.capabilities.tools.listChanged).toBe(true);
    b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect((await b.request(1, 'tools/list')).result.tools).toEqual([]);
    expect((await b.request(2, 'tools/call', { name: 'echo', arguments: {} })).error.message).toMatch(/unreachable/);

    // The gateway comes up on that address with the app connected.
    const g = await startGateway({}, port);
    const s = g.rt.store.createServer({ slug: 'later', name: 'Later' });
    const k = g.rt.store.createApiKey({ label: 'desktop', allServers: false, serverIds: [s.id] });
    g.rt.db.prepare('UPDATE api_keys SET key_hash = ? WHERE id = ?').run(hashToken(token), k.row.id);
    const app2 = new FakeApp(g.wsBase, g.rt.store.createAppToken(s.id, 'x').token);
    await app2.connect();

    await waitFor(() => b.msgs.some((m) => m.method === 'notifications/tools/list_changed'), 10_000);
    const tools = await b.request(3, 'tools/list');
    expect(tools.result.tools.map((t: any) => t.name)).toContain('echo');
    const echo = await b.request(4, 'tools/call', { name: 'echo', arguments: { up: 1 } });
    expect(echo.result.content[0].text).toBe('{"up":1}');
    await b.close();
    await app2.close();
    await g.rt.close();

    // Gateway down again: a new bridge starts from the cached handshake and tool list.
    const b2 = new Bridge(url, token, env);
    const init2 = await b2.request(0, 'initialize', INIT);
    expect(init2.result.serverInfo.name).toBe('fake-app');
    b2.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect((await b2.request(1, 'tools/list')).result.tools.map((t: any) => t.name)).toContain('echo');
    await b2.close();
  }, 30_000);
});
