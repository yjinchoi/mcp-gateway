import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type Config } from '../src/config.js';
import { openMemoryDatabase } from '../src/db.js';
import { createRuntime, type Runtime } from '../src/app.js';

export async function startGateway(overrides: Partial<Config> = {}, listenPort = 0): Promise<{ rt: Runtime; base: string; wsBase: string }> {
  const base0 = loadConfig();
  const cfg: Config = {
    ...base0,
    port: 0,
    host: '127.0.0.1',
    adminPort: null,
    cookieSecure: false,
    logLevel: 'warn',
    defaultWaitForDeviceMs: 0,
    webDir: '/nonexistent',
    ...overrides,
    files: { ...base0.files, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'mgw-files-')), ...overrides.files },
  };
  const rt = await createRuntime(cfg, openMemoryDatabase());
  await rt.publicApp.listen({ host: '127.0.0.1', port: listenPort });
  const port = (rt.publicApp.server.address() as AddressInfo).port;
  return { rt, base: `http://127.0.0.1:${port}`, wsBase: `ws://127.0.0.1:${port}` };
}

type Json = Record<string, any>;

/**
 * A minimal fake "iPhone app": an MCP server living behind the tunnel.
 * Tools: echo, slow (never answers), progress (sends 2 progress notifications), ask (sampling round-trip), fail.
 */
export class FakeApp {
  ws!: WebSocket;
  frames: Json[] = [];
  sessions = new Set<string>();
  initializeCount = 0;
  /** Tools returned by tools/list; change it to simulate an app update. */
  toolNames = ['echo', 'slow', 'progress', 'ask', 'fail'];
  /** Extra inputSchema properties for `echo` (simulates a schema change under the same name). */
  echoProps: Json = {};
  /** Extra tools (name → handler returning a tools/call result), listed after the built-in ones. */
  extraTools: Record<string, (args: Json) => Json> = {};
  /** `agent.label` of every `open` frame for an agent session. */
  openLabels: string[] = [];
  /** Tunnel sessions the gateway opened for its own tool check (not agent sessions). */
  checkSessions = new Set<string>();
  /** tools/list calls from the gateway's tool check. */
  toolChecks = 0;
  /** `hold` calls the app is still working on (key: session|id). Like the real app, a second request with an in-flight id is rejected. */
  held = new Map<string, { session: string; id: unknown }>();
  /** Requests the app rejected as `Duplicate request id in flight`. */
  duplicateRejects = 0;
  /** `requestId`s of notifications/cancelled the app received. */
  cancelled: unknown[] = [];
  /** Ids of every tools/call the app received. */
  callIds: unknown[] = [];
  private waiting = new Map<string, (m: Json) => void>();
  private seq = 0;

  constructor(
    private readonly wsBase: string,
    private readonly token: string,
  ) {}

  connect(): Promise<Json> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${this.wsBase}/tunnel`, 'mcp-gateway.v1', { headers: { authorization: `Bearer ${this.token}` } });
      this.ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      this.ws.on('error', reject);
      this.ws.on('message', (data) => {
        const f = JSON.parse(data.toString()) as Json;
        this.frames.push(f);
        if (f.type === 'welcome') {
          this.send({ type: 'hello', app: { name: 'FakeApp', version: '1.0' }, device: { model: 'iPhone', system: 'iOS 27' } });
          resolve(f);
        } else this.onFrame(f);
      });
    });
  }

  send(f: Json) {
    this.ws.send(JSON.stringify(f));
  }

  private rpcSeq = 0;
  /** Sends a gateway control call and resolves with the rpc_result / rpc_error frame. */
  rpc(method: string, params: Json = {}): Promise<Json> {
    const id = `r${++this.rpcSeq}`;
    return new Promise((resolve) => {
      const on = (data: WebSocket.RawData) => {
        const f = JSON.parse(data.toString()) as Json;
        if ((f.type === 'rpc_result' || f.type === 'rpc_error') && f.id === id) {
          this.ws.off('message', on);
          resolve(f);
        }
      };
      this.ws.on('message', on);
      this.send({ type: 'rpc', id, method, params });
    });
  }

  close(): Promise<void> {
    return new Promise((r) => {
      if (this.ws.readyState === WebSocket.CLOSED) return r();
      this.ws.once('close', () => r());
      this.ws.terminate();
    });
  }

  /** Answers every held `hold` call (late responses, possibly for requests the gateway gave up on). */
  releaseHeld(text = 'held-done') {
    for (const { session, id } of this.held.values()) this.reply(session, id, { content: [{ type: 'text', text }] });
    this.held.clear();
  }

  private reply(session: string, id: unknown, result: Json) {
    this.send({ type: 'message', session, message: { jsonrpc: '2.0', id, result } });
  }

  private onFrame(f: Json) {
    if (f.type === 'open') {
      const check = f.agent?.label === 'MCP Gateway (tool check)';
      (check ? this.checkSessions : this.sessions).add(f.session);
      if (!check) this.openLabels.push(f.agent?.label);
    }
    if (f.type === 'close') this.sessions.delete(f.session);
    if (f.type !== 'message') return;
    const m = f.message as Json;
    const s = f.session as string;
    const check = this.checkSessions.has(s);
    if (m.id !== undefined && ('result' in m || 'error' in m)) {
      this.waiting.get(String(m.id))?.(m);
      return;
    }
    if (m.id === undefined) {
      if (m.method === 'notifications/cancelled') {
        this.cancelled.push(m.params?.requestId);
        this.held.delete(`${s}|${typeof m.params?.requestId}:${m.params?.requestId}`);
      }
      return; // notification
    }
    const inflightKey = `${s}|${typeof m.id}:${m.id}`;
    if (this.held.has(inflightKey)) {
      this.duplicateRejects++;
      return this.send({ type: 'message', session: s, message: { jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'Duplicate request id in flight' } } });
    }
    switch (m.method) {
      case 'initialize':
        if (!check) this.initializeCount++;
        return this.reply(s, m.id, {
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-app', version: '1.0.0' },
        });
      case 'ping':
        return this.reply(s, m.id, {});
      case 'tools/list':
        if (check) this.toolChecks++;
        return this.reply(s, m.id, {
          tools: [...this.toolNames, ...Object.keys(this.extraTools)].map((name) => ({
            name,
            inputSchema: { type: 'object', ...(name === 'echo' ? { properties: this.echoProps } : {}) },
          })),
        });
      case 'tools/call': {
        const name = m.params.name;
        this.callIds.push(m.id);
        if (name === 'hold') {
          this.held.set(inflightKey, { session: s, id: m.id });
          return;
        }
        const extra = this.extraTools[name];
        if (extra) return this.reply(s, m.id, extra(m.params.arguments ?? {}));
        if (name === 'echo') return this.reply(s, m.id, { content: [{ type: 'text', text: JSON.stringify(m.params.arguments) }] });
        if (name === 'slow') return;
        if (name === 'fail') return this.reply(s, m.id, { content: [{ type: 'text', text: 'nope' }], isError: true });
        if (name === 'progress') {
          const token = m.params._meta?.progressToken;
          for (const p of [1, 2]) this.send({ type: 'message', session: s, message: { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: p, total: 2 } } });
          return this.reply(s, m.id, { content: [{ type: 'text', text: 'done' }] });
        }
        if (name === 'ask') {
          const rid = `app-${++this.seq}`;
          this.waiting.set(rid, (res) => {
            this.waiting.delete(rid);
            this.reply(s, m.id, { content: [{ type: 'text', text: `agent said: ${res.result?.content?.text}` }] });
          });
          this.send({
            type: 'message',
            session: s,
            relatedRequestId: m.id,
            message: { jsonrpc: '2.0', id: rid, method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: 10 } },
          });
          return;
        }
        return this.send({ type: 'message', session: s, message: { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } } });
      }
      default:
        return this.send({ type: 'message', session: s, message: { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } } });
    }
  }
}

export async function connectAgent(base: string, slug: string, key: string, capabilities: Json = {}) {
  const client = new Client({ name: 'test-agent', version: '1.0.0' }, { capabilities });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/${slug}`), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
  });
  await client.connect(transport);
  return { client, transport };
}

/** True once the agent has its standalone GET stream open (where list_changed is delivered). */
export function hasAgentStream(rt: Runtime, mcpSessionId: string | undefined): boolean {
  const t = rt.gw.getSession(mcpSessionId ?? '')?.transport as any;
  return !!t?._webStandardTransport?._streamMapping?.has('_GET_stream');
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => T | undefined | null | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(20);
  }
}
