import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { FakeApp, startGateway, waitFor } from './helpers.js';
import type { Runtime } from '../src/app.js';

let rt: Runtime;
let base: string;
let wsBase: string;
let key: string;
let app: FakeApp;

/** Drives tools/mcp-stdio-bridge.mjs over stdin/stdout like Claude Desktop does. */
class Bridge {
  proc: ChildProcessWithoutNullStreams;
  msgs: Record<string, any>[] = [];
  private buf = '';
  constructor(url: string, apiKey: string) {
    this.proc = spawn(process.execPath, [path.resolve('tools/mcp-stdio-bridge.mjs'), url], {
      env: { ...process.env, MCP_GATEWAY_KEY: apiKey },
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
});
